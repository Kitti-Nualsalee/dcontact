-- AM2.3: a managed voice queue may follow a business-hours schedule. Without one, as every queue is until an
-- Admin chooses, it takes calls at any time. closed_action says what a call meets that arrives outside the hours.
ALTER TABLE voice_managed_queue_policies
  ADD COLUMN business_hours_id uuid,
  ADD COLUMN closed_action text NOT NULL DEFAULT 'HANGUP',
  ADD COLUMN closed_queue_id uuid,
  ADD CONSTRAINT voice_managed_queue_policies_hours_fkey
    FOREIGN KEY (tenant_id, business_hours_id) REFERENCES business_hours (tenant_id, id),
  ADD CONSTRAINT voice_managed_queue_policies_closed_queue_fkey
    FOREIGN KEY (tenant_id, closed_queue_id) REFERENCES queues (tenant_id, id),
  ADD CONSTRAINT voice_managed_queue_policies_closed_check CHECK (
    (closed_action = 'HANGUP' AND closed_queue_id IS NULL)
    OR (closed_action = 'OVERFLOW_QUEUE' AND closed_queue_id IS NOT NULL AND closed_queue_id <> queue_id
      AND business_hours_id IS NOT NULL));
CREATE INDEX voice_managed_queue_policies_hours_idx ON voice_managed_queue_policies (tenant_id, business_hours_id)
  WHERE business_hours_id IS NOT NULL;
CREATE INDEX voice_managed_queue_policies_closed_queue_idx ON voice_managed_queue_policies (tenant_id, closed_queue_id)
  WHERE closed_queue_id IS NOT NULL;

-- the queue for closed hours follows the rule of the backup queue: a managed voice queue of the same tenant
DO $$ DECLARE original text; definition text; BEGIN
  SELECT pg_get_functiondef('dc_voice_queue_policy_guard()'::regprocedure) INTO original;
  definition := replace(original, '  RETURN NEW;
END $function$', '  IF NEW.closed_queue_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM queues WHERE tenant_id=NEW.tenant_id
    AND id=NEW.closed_queue_id AND voice_config_version=1 AND ''VOICE''=ANY(channels))
  THEN RAISE EXCEPTION ''REFERENCE_SCOPE_MISMATCH'' USING ERRCODE=''23514''; END IF;
  RETURN NEW;
END $function$');
  IF definition = original THEN RAISE EXCEPTION 'QUEUE_HOURS_GUARD_BASELINE_MISMATCH'; END IF;
  EXECUTE definition;
END $$;

ALTER TABLE voice_managed_calls DROP CONSTRAINT voice_managed_calls_terminal_reason_check;
ALTER TABLE voice_managed_calls ADD CONSTRAINT voice_managed_calls_terminal_reason_check
  CHECK (terminal_reason IN ('PREANSWER_DEADLINE_EXCEEDED', 'CALLER_CANCELLED', 'AGENT_HANGUP', 'CALLER_HANGUP',
    'CALLBACK_NOT_ANSWERED', 'FLOW_ENDED', 'FLOW_FAILED', 'FLOW_TIME_LIMIT', 'QUEUE_WAIT_EXCEEDED', 'QUEUE_CLOSED'));
