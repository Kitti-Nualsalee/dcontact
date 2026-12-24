-- #1372 6b (ADR-042 §7): a flow may wait with its call in a queue and take it back by the queue step's
-- `overflow` exit. The call then leaves the queue for its flow again (QUEUED → FLOW), only once its wait has run
-- out and without the waiting sound; its new limit starts at that moment. Every other change stays refused.
BEGIN;

CREATE OR REPLACE FUNCTION dc_voice_managed_durable_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME='voice_managed_calls' THEN
  IF (
    NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.interaction_id IS DISTINCT FROM OLD.interaction_id
    OR NEW.telephony_node_id IS DISTINCT FROM OLD.telephony_node_id OR NEW.call_uuid IS DISTINCT FROM OLD.call_uuid
    OR NEW.segment IS DISTINCT FROM OLD.segment
    OR ((NEW.first_queue_entered_at IS DISTINCT FROM OLD.first_queue_entered_at
        OR NEW.preanswer_deadline IS DISTINCT FROM OLD.preanswer_deadline
        OR NEW.flow_phase IS DISTINCT FROM OLD.flow_phase OR NEW.queue_audio IS DISTINCT FROM OLD.queue_audio)
      AND NOT (OLD.flow_phase IS NOT DISTINCT FROM 'FLOW' AND NEW.flow_phase IS NOT DISTINCT FROM 'QUEUED')
      AND NOT (OLD.flow_phase IS NOT DISTINCT FROM 'QUEUED' AND NEW.flow_phase IS NOT DISTINCT FROM 'FLOW'
        AND OLD.preanswer_deadline<=clock_timestamp() AND NEW.queue_audio IS NULL
        AND NEW.first_queue_entered_at>=OLD.preanswer_deadline)
      AND NOT (OLD.overflow_from_queue_id IS NULL AND NEW.overflow_from_queue_id IS NOT NULL
        AND NEW.flow_phase IS NOT DISTINCT FROM OLD.flow_phase
        AND (OLD.flow_phase IS NULL OR OLD.flow_phase='TRANSFERRED')))
    OR (OLD.overflow_from_queue_id IS NOT NULL AND NEW.overflow_from_queue_id IS DISTINCT FROM OLD.overflow_from_queue_id)
    OR (OLD.terminal_reason IS NOT NULL AND NEW.terminal_reason IS DISTINCT FROM OLD.terminal_reason)
  ) THEN RAISE EXCEPTION 'MANAGED_RUNTIME_IMMUTABLE' USING ERRCODE='23514'; END IF;
  END IF;
  IF TG_TABLE_NAME='voice_managed_commands' AND
    (to_jsonb(NEW)-ARRAY['status','attempts','last_error','confirmed_at']) IS DISTINCT FROM
    (to_jsonb(OLD)-ARRAY['status','attempts','last_error','confirmed_at'])
  THEN RAISE EXCEPTION 'MANAGED_RUNTIME_IMMUTABLE' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END $$;

COMMIT;
