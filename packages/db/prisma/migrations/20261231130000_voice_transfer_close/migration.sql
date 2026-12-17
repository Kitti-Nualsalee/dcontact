-- T7 (#1267): what a transfer leaves behind.

-- As in 20261231110000, and: the leg of an Agent who was asked before a transfer has no offer, so the command that
-- ends it names the Agent. Until that leg is gone the Agent cannot be reconfigured.
CREATE OR REPLACE FUNCTION dc_voice_managed_cleanup_pending(tid uuid,queue_ids uuid[] DEFAULT NULL,agent_ids uuid[] DEFAULT NULL)
RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT tid=nullif(current_setting('app.tenant_id',true),'')::uuid AND (EXISTS(
    SELECT 1 FROM voice_managed_commands cmd
    JOIN interactions i ON i.tenant_id=cmd.tenant_id AND i.id=cmd.interaction_id
    LEFT JOIN voice_managed_offers offer ON offer.tenant_id=cmd.tenant_id AND offer.id=cmd.offer_id
    WHERE cmd.tenant_id=tid AND cmd.status='PENDING' AND cmd.command_type IN ('offer.cancel','call.hangup','leg.hangup')
      AND (i.queue_id=ANY(queue_ids) OR offer.agent_id=ANY(agent_ids)
        OR (cmd.offer_id IS NULL AND cmd.payload->>'agentId'=ANY(agent_ids::text[])))
  ) OR EXISTS(
    SELECT 1 FROM voice_transfers t
    WHERE t.tenant_id=tid AND t.ended_at IS NULL
      AND (t.target_queue_id=ANY(queue_ids) OR t.requested_by_agent_id=ANY(agent_ids) OR t.target_agent_id=ANY(agent_ids))
  ))
$$;

-- The notes that are still to be erased when they expire (apps/api/src/transfer-notes.ts)
CREATE INDEX voice_transfers_note_idx ON voice_transfers (tenant_id, ended_at) WHERE note IS NOT NULL;
