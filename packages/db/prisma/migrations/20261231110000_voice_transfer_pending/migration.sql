-- T2 (#1267): configuration of a queue or an Agent also waits for an open transfer and for the leg it leaves behind.
CREATE OR REPLACE FUNCTION dc_voice_managed_cleanup_pending(tid uuid,queue_ids uuid[] DEFAULT NULL,agent_ids uuid[] DEFAULT NULL)
RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT tid=nullif(current_setting('app.tenant_id',true),'')::uuid AND (EXISTS(
    SELECT 1 FROM voice_managed_commands cmd
    JOIN interactions i ON i.tenant_id=cmd.tenant_id AND i.id=cmd.interaction_id
    LEFT JOIN voice_managed_offers offer ON offer.tenant_id=cmd.tenant_id AND offer.id=cmd.offer_id
    WHERE cmd.tenant_id=tid AND cmd.status='PENDING' AND cmd.command_type IN ('offer.cancel','call.hangup','leg.hangup')
      AND (i.queue_id=ANY(queue_ids) OR offer.agent_id=ANY(agent_ids))
  ) OR EXISTS(
    SELECT 1 FROM voice_transfers t
    WHERE t.tenant_id=tid AND t.ended_at IS NULL
      AND (t.target_queue_id=ANY(queue_ids) OR t.requested_by_agent_id=ANY(agent_ids) OR t.target_agent_id=ANY(agent_ids))
  ))
$$;
