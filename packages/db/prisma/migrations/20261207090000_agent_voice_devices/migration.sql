-- #1100 (ADR-039): external softphones ("voice devices") of an Agent, the active voice device of a
-- work-session lease and an append-only audit of device attach, switch, loss and commands.

CREATE TABLE agent_voice_devices (
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  id uuid NOT NULL,
  user_id uuid NOT NULL,
  kind text NOT NULL,
  label text NOT NULL,
  app_version text NOT NULL,
  capabilities text[] NOT NULL DEFAULT '{}',
  -- the last status the device reported: {sip, microphone, call, muted}
  status jsonb,
  -- set while one API instance holds the device socket; cleared on close or by the stale sweep
  connection_id uuid,
  connected_at timestamptz(3),
  last_seen_at timestamptz(3) NOT NULL,
  created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  revoked_at timestamptz(3),
  CONSTRAINT agent_voice_devices_pkey PRIMARY KEY (tenant_id, id),
  -- the owner must be a user of the same tenant
  CONSTRAINT agent_voice_devices_user_fkey
    FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT agent_voice_devices_values_check CHECK (
    kind IN ('desktop', 'mobile', 'chrome-extension', 'simulator')
    AND char_length(label) BETWEEN 1 AND 80
    AND char_length(app_version) BETWEEN 1 AND 32
    AND app_version ~ '^[0-9A-Za-z.+-]+$'
    AND cardinality(capabilities) <= 8
    AND (connection_id IS NULL) = (connected_at IS NULL)
    AND (revoked_at IS NULL OR connection_id IS NULL)
  )
);
CREATE UNIQUE INDEX agent_voice_devices_id_key ON agent_voice_devices (id);
CREATE INDEX agent_voice_devices_tenant_user_idx ON agent_voice_devices (tenant_id, user_id);
CREATE INDEX agent_voice_devices_connected_idx ON agent_voice_devices (last_seen_at)
  WHERE connection_id IS NOT NULL;

ALTER TABLE agent_work_session_leases ADD COLUMN voice_device_id uuid;
ALTER TABLE agent_work_session_leases ADD CONSTRAINT agent_work_session_leases_voice_device_fkey
  FOREIGN KEY (tenant_id, voice_device_id) REFERENCES agent_voice_devices(tenant_id, id) ON DELETE RESTRICT;

CREATE TABLE agent_voice_device_events (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  user_id uuid NOT NULL,
  device_id uuid NOT NULL,
  lease_id uuid,
  action text NOT NULL,
  command text,
  interaction_id uuid,
  correlation_id text NOT NULL,
  occurred_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT agent_voice_device_events_device_fkey
    FOREIGN KEY (tenant_id, device_id) REFERENCES agent_voice_devices(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT agent_voice_device_events_user_fkey
    FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT agent_voice_device_events_values_check CHECK (
    action IN ('REGISTERED', 'ATTACHED', 'SWITCHED', 'DETACHED', 'LOST', 'REVOKED', 'COMMAND_SENT')
    AND (command IS NULL) = (action <> 'COMMAND_SENT')
    AND (command IS NULL OR command IN ('accept', 'reject', 'hangup', 'mute', 'unmute'))
    AND char_length(correlation_id) BETWEEN 1 AND 128
  )
);
CREATE INDEX agent_voice_device_events_tenant_idx ON agent_voice_device_events (tenant_id, occurred_at);

ALTER TABLE agent_voice_devices ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_voice_devices FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON agent_voice_devices
  USING (tenant_id = current_setting('app.tenant_id', true)::uuid)
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true)::uuid);
ALTER TABLE agent_voice_device_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_voice_device_events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON agent_voice_device_events
  USING (tenant_id = current_setting('app.tenant_id', true)::uuid)
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true)::uuid);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'dcontact_app') THEN
    GRANT SELECT, INSERT, UPDATE ON agent_voice_devices TO dcontact_app;
    REVOKE DELETE ON agent_voice_devices FROM dcontact_app;
    GRANT SELECT, INSERT ON agent_voice_device_events TO dcontact_app;
    REVOKE UPDATE, DELETE ON agent_voice_device_events FROM dcontact_app;
  END IF;
END $$;
