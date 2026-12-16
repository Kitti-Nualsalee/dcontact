-- AM2.1: each managed voice queue sets how calls are offered and how long callers wait.
-- Every default is the value that was fixed until now, so a queue nobody edits behaves the same.

ALTER TABLE queues ADD COLUMN sla_target_pct integer NOT NULL DEFAULT 80;
ALTER TABLE queues ADD CONSTRAINT queues_sla_target_pct_check CHECK (sla_target_pct BETWEEN 1 AND 100);

DO $$ DECLARE name text; BEGIN
  FOR name IN SELECT conname FROM pg_constraint WHERE conrelid='voice_managed_queue_policies'::regclass AND contype='c'
    AND pg_get_constraintdef(oid) ~ '(offer_timeout_sec|max_total_preanswer_sec|terminal_action)' LOOP
    EXECUTE format('ALTER TABLE voice_managed_queue_policies DROP CONSTRAINT %I', name);
  END LOOP;
END $$;
ALTER TABLE voice_managed_queue_policies
  ADD COLUMN no_answer_rest_sec integer NOT NULL DEFAULT 0,
  ADD COLUMN overflow_queue_id uuid,
  ADD CONSTRAINT voice_managed_queue_policies_offer_timeout_check CHECK (offer_timeout_sec BETWEEN 10 AND 60),
  ADD CONSTRAINT voice_managed_queue_policies_max_wait_check
    CHECK (max_total_preanswer_sec BETWEEN 15 AND 180 AND max_total_preanswer_sec >= offer_timeout_sec),
  ADD CONSTRAINT voice_managed_queue_policies_rest_check CHECK (no_answer_rest_sec BETWEEN 0 AND 600),
  ADD CONSTRAINT voice_managed_queue_policies_terminal_check CHECK (
    (terminal_action = 'HANGUP' AND overflow_queue_id IS NULL)
    OR (terminal_action = 'OVERFLOW_QUEUE' AND overflow_queue_id IS NOT NULL AND overflow_queue_id <> queue_id)),
  ADD CONSTRAINT voice_managed_queue_policies_overflow_fkey
    FOREIGN KEY (tenant_id, overflow_queue_id) REFERENCES queues (tenant_id, id);
CREATE INDEX voice_managed_queue_policies_overflow_idx ON voice_managed_queue_policies (tenant_id, overflow_queue_id)
  WHERE overflow_queue_id IS NOT NULL;

-- The app changes a policy only inside an Admin's QUEUE_UPDATE command on that queue, like the queue itself.
CREATE FUNCTION dc_voice_queue_policy_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_user <> 'dcontact_app' THEN RETURN NEW; END IF;
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.queue_id IS DISTINCT FROM OLD.queue_id
    OR NEW.version IS DISTINCT FROM OLD.version OR NEW.skip_timed_out_agent IS DISTINCT FROM OLD.skip_timed_out_agent
    OR NOT EXISTS (
      SELECT 1 FROM voice_config_commands c JOIN users u ON u.tenant_id=c.tenant_id AND u.id=c.actor_user_id
      WHERE c.tenant_id=NEW.tenant_id AND c.resource_id=NEW.queue_id AND c.action='QUEUE_UPDATE'
        AND c.command_kind='CONFIG_UPDATE' AND u.role='ADMIN' AND u.is_active
        AND c.command_id=nullif(current_setting('app.voice_config_command',true),'')::uuid
        AND NOT EXISTS (SELECT 1 FROM voice_config_command_receipts r
          WHERE r.tenant_id=c.tenant_id AND r.command_id=c.command_id))
  THEN RAISE EXCEPTION 'VOICE_CONFIG_V1_REQUIRED' USING ERRCODE='23514'; END IF;
  IF NEW.overflow_queue_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM queues WHERE tenant_id=NEW.tenant_id
    AND id=NEW.overflow_queue_id AND voice_config_version=1 AND 'VOICE'=ANY(channels))
  THEN RAISE EXCEPTION 'REFERENCE_SCOPE_MISMATCH' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER voice_queue_policy_guard BEFORE UPDATE ON voice_managed_queue_policies
  FOR EACH ROW EXECUTE FUNCTION dc_voice_queue_policy_guard();

DO $$ DECLARE original text; definition text; BEGIN
  SELECT pg_get_functiondef('dc_voice_managed_activation_check(uuid,jsonb,text)'::regprocedure) INTO original;
  definition := replace(original,
    ' AND offer_timeout_sec=20 AND max_total_preanswer_sec=60 AND terminal_action=''HANGUP'' AND skip_timed_out_agent',
    ' AND skip_timed_out_agent');
  IF definition = original THEN RAISE EXCEPTION 'QUEUE_DISTRIBUTION_ACTIVATION_BASELINE_MISMATCH'; END IF;
  original := definition;
  definition := replace(original, ' AND routing_strategy=''LONGEST_AVAILABLE_IDLE''', '');
  IF definition = original THEN RAISE EXCEPTION 'QUEUE_DISTRIBUTION_ACTIVATION_BASELINE_MISMATCH'; END IF;
  EXECUTE definition;

  SELECT pg_get_functiondef('dc_voice_routing_update_guard()'::regprocedure) INTO original;
  definition := replace(original,
    'ARRAY[''name'',''is_active'',''recording_enabled'',''config_revision'']',
    'ARRAY[''name'',''is_active'',''recording_enabled'',''config_revision'',''routing_strategy'',''priority'',''sla_threshold_sec'',''sla_target_pct'']');
  IF definition = original THEN RAISE EXCEPTION 'QUEUE_DISTRIBUTION_UPDATE_BASELINE_MISMATCH'; END IF;
  EXECUTE definition;
END $$;

ALTER TABLE voice_managed_offers DROP CONSTRAINT voice_managed_offers_check;
ALTER TABLE voice_managed_offers ADD CONSTRAINT voice_managed_offers_check
  CHECK (expires_at > assigned_at AND expires_at <= assigned_at + interval '60 seconds');
-- who was offered last, and who has just missed a call
CREATE INDEX voice_managed_offers_agent_idx ON voice_managed_offers (tenant_id, agent_id, assigned_at);
-- whose last work ended longest ago, asked every second while a call waits
CREATE INDEX interactions_tenant_id_agent_id_ended_at_idx ON interactions (tenant_id, agent_id, ended_at);

-- A call waits for the limit of its queue, stored when it enters. overflow_from_queue_id: the queue whose limit
-- passed before the call moved, once, to the backup queue; the wait then starts again with that queue's limit.
ALTER TABLE voice_managed_calls ADD COLUMN overflow_from_queue_id uuid;
ALTER TABLE voice_managed_calls ADD CONSTRAINT voice_managed_calls_overflow_fkey
  FOREIGN KEY (tenant_id, overflow_from_queue_id) REFERENCES queues (tenant_id, id);
ALTER TABLE voice_managed_calls DROP CONSTRAINT voice_managed_calls_check;
ALTER TABLE voice_managed_calls ADD CONSTRAINT voice_managed_calls_check CHECK (CASE
  WHEN flow_phase IS NULL THEN queue_audio IS NULL
    AND preanswer_deadline > first_queue_entered_at
    AND preanswer_deadline <= first_queue_entered_at + interval '180 seconds'
    AND (overflow_from_queue_id IS NULL OR kind = 'INBOUND')
  ELSE flow_phase IN ('FLOW', 'QUEUED') AND kind = 'INBOUND' AND overflow_from_queue_id IS NULL
    AND preanswer_deadline > first_queue_entered_at
    AND preanswer_deadline <= first_queue_entered_at + interval '1 hour' END);

-- The wait of a call stays immutable, except once: when its flow hands it to a queue, or when it overflows.
DO $$ DECLARE original text; definition text; BEGIN
  SELECT pg_get_functiondef('dc_voice_managed_durable_guard()'::regprocedure) INTO original;
  definition := replace(original,
    'AND NOT (OLD.flow_phase IS NOT DISTINCT FROM ''FLOW'' AND NEW.flow_phase IS NOT DISTINCT FROM ''QUEUED''))',
    'AND NOT (OLD.flow_phase IS NOT DISTINCT FROM ''FLOW'' AND NEW.flow_phase IS NOT DISTINCT FROM ''QUEUED'')
      AND NOT (OLD.overflow_from_queue_id IS NULL AND NEW.overflow_from_queue_id IS NOT NULL
        AND NEW.flow_phase IS NULL AND OLD.flow_phase IS NULL))
    OR (OLD.overflow_from_queue_id IS NOT NULL AND NEW.overflow_from_queue_id IS DISTINCT FROM OLD.overflow_from_queue_id)');
  IF definition = original THEN RAISE EXCEPTION 'QUEUE_DISTRIBUTION_DURABLE_BASELINE_MISMATCH'; END IF;
  EXECUTE definition;
END $$;
