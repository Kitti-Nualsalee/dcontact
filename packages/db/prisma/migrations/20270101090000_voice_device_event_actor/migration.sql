-- An Admin can revoke a D-Phone of another user (ADR-039 item 4), so the audit names who did it.
-- NULL = the user of the device, or the system; rows written before this column stay NULL.
ALTER TABLE agent_voice_device_events ADD COLUMN actor_user_id uuid;
ALTER TABLE agent_voice_device_events ADD CONSTRAINT agent_voice_device_events_actor_fkey
  FOREIGN KEY (tenant_id, actor_user_id) REFERENCES users(tenant_id, id) ON DELETE RESTRICT;
