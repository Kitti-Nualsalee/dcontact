-- #1248: a managed voice number may start a published voice flow before its queue (ADR-042 section 11).
-- Every existing row keeps its meaning: no number has a flow and no call has a flow phase until one is bound.

-- The number keeps its own queue: it takes the calls of a flow that failed, and all calls while flows are off.
ALTER TABLE voice_destinations ADD COLUMN flow_id uuid;
ALTER TABLE voice_destinations ADD CONSTRAINT voice_destinations_flow_fkey
  FOREIGN KEY (tenant_id, flow_id) REFERENCES flows (tenant_id, id) ON DELETE RESTRICT;
ALTER TABLE voice_destinations ADD CONSTRAINT voice_destinations_flow_direct_check
  CHECK (flow_id IS NULL OR entry_mode = 'DIRECT_QUEUE');
CREATE INDEX voice_destinations_flow_idx ON voice_destinations (tenant_id, flow_id) WHERE flow_id IS NOT NULL;

ALTER TABLE flow_runs DROP CONSTRAINT flow_runs_entry_kind_check;
ALTER TABLE flow_runs ADD CONSTRAINT flow_runs_entry_kind_check
  CHECK (entry_kind IN ('WEBCHAT_WIDGET', 'LINE_CHANNEL', 'VOICE_DESTINATION'));

-- flow_phase: NULL = the call never entered a flow (it waits unanswered, 60 seconds in all);
-- FLOW = the call was answered and the flow holds it; QUEUED = the flow handed it to a queue.
-- For a flow call `first_queue_entered_at` and `preanswer_deadline` are the start and the limit of the phase it
-- is in. queue_audio holds the files the caller hears while waiting and when the wait ends.
ALTER TABLE voice_managed_calls ADD COLUMN flow_phase text;
ALTER TABLE voice_managed_calls ADD COLUMN queue_audio jsonb;
ALTER TABLE voice_managed_calls DROP CONSTRAINT voice_managed_calls_check;
ALTER TABLE voice_managed_calls ADD CONSTRAINT voice_managed_calls_check CHECK (CASE
  WHEN flow_phase IS NULL THEN queue_audio IS NULL
    AND preanswer_deadline = first_queue_entered_at + interval '60 seconds'
  ELSE flow_phase IN ('FLOW', 'QUEUED') AND kind = 'INBOUND'
    AND preanswer_deadline > first_queue_entered_at
    AND preanswer_deadline <= first_queue_entered_at + interval '1 hour' END);

ALTER TABLE voice_managed_calls DROP CONSTRAINT voice_managed_calls_terminal_reason_check;
ALTER TABLE voice_managed_calls ADD CONSTRAINT voice_managed_calls_terminal_reason_check
  CHECK (terminal_reason IN ('PREANSWER_DEADLINE_EXCEEDED', 'CALLER_CANCELLED', 'AGENT_HANGUP', 'CALLER_HANGUP',
    'CALLBACK_NOT_ANSWERED', 'FLOW_ENDED', 'FLOW_FAILED', 'FLOW_TIME_LIMIT', 'QUEUE_WAIT_EXCEEDED'));

-- The wait of a call stays immutable, except once: when its flow hands it to a queue.
CREATE OR REPLACE FUNCTION dc_voice_managed_durable_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME='voice_managed_calls' THEN
  IF (
    NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.interaction_id IS DISTINCT FROM OLD.interaction_id
    OR NEW.telephony_node_id IS DISTINCT FROM OLD.telephony_node_id OR NEW.call_uuid IS DISTINCT FROM OLD.call_uuid
    OR ((NEW.first_queue_entered_at IS DISTINCT FROM OLD.first_queue_entered_at
        OR NEW.preanswer_deadline IS DISTINCT FROM OLD.preanswer_deadline
        OR NEW.flow_phase IS DISTINCT FROM OLD.flow_phase OR NEW.queue_audio IS DISTINCT FROM OLD.queue_audio)
      AND NOT (OLD.flow_phase IS NOT DISTINCT FROM 'FLOW' AND NEW.flow_phase IS NOT DISTINCT FROM 'QUEUED'))
    OR (OLD.terminal_reason IS NOT NULL AND NEW.terminal_reason IS DISTINCT FROM OLD.terminal_reason)
  ) THEN RAISE EXCEPTION 'MANAGED_RUNTIME_IMMUTABLE' USING ERRCODE='23514'; END IF;
  END IF;
  IF TG_TABLE_NAME='voice_managed_commands' AND
    (to_jsonb(NEW)-ARRAY['status','attempts','last_error','confirmed_at']) IS DISTINCT FROM
    (to_jsonb(OLD)-ARRAY['status','attempts','last_error','confirmed_at'])
  THEN RAISE EXCEPTION 'MANAGED_RUNTIME_IMMUTABLE' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END $$;

-- A call in a flow has no queue yet, so its wrap-up policy cannot come from one. The flow hands it only to
-- managed v1 queues whose policy is VOICE_NOTE_V1.
DO $$ DECLARE definition text; original text; BEGIN
  SELECT pg_get_functiondef('stamp_voice_wrapup_policy()'::regprocedure) INTO original;
  definition := replace(original,
    'ELSIF NEW.channel IN (''WEBCHAT'', ''LINE'') THEN',
    'ELSIF NEW.channel IN (''WEBCHAT'', ''LINE'') OR (NEW.channel = ''VOICE'' AND NEW.direction = ''INBOUND''
       AND NEW.queue_id IS NULL AND NEW.metadata->>''source'' = ''VOICE_FLOW'') THEN');
  IF definition = original THEN RAISE EXCEPTION 'WRAPUP_POLICY_BASELINE_MISMATCH'; END IF;
  EXECUTE definition;
  -- Work a flow finished itself has no wrap-up result; a voice call can now be such work too.
  SELECT pg_get_functiondef('check_voice_wrapup_result()'::regprocedure) INTO original;
  definition := replace(original,
    'AND NOT (interaction_row.channel IN (''WEBCHAT'', ''LINE'')',
    'AND NOT (interaction_row.channel IN (''WEBCHAT'', ''LINE'', ''VOICE'')');
  IF definition = original THEN RAISE EXCEPTION 'WRAPUP_RESULT_BASELINE_MISMATCH'; END IF;
  EXECUTE definition;
END $$;
