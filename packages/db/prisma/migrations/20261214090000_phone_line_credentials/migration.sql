-- #1112 Phone step 3 (ADR-040, owner chose option B on 10 December 2026): a D-Phone of a user with `phone.use` holds
-- the user's Phone line while it is online, without a work-session lease, so a Phone number rings even when
-- Workspace is closed and for users who are not Agents.
-- - one SIP identity per device (`p` + the device id without dashes), never the extension: the extension stays the
--   lease-bound identity of customer work (E1.10), so a Phone line device can never take a customer call
-- - the password is new on every issue; the directory accepts it only while the device is connected and not revoked
-- - revoked by UPDATE, never deleted

CREATE TABLE phone_line_credentials (
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  device_id uuid NOT NULL,
  user_id uuid NOT NULL,
  sip_username text NOT NULL,
  sip_domain text NOT NULL,
  telephony_node_id text NOT NULL,
  a1_hash text NOT NULL,
  issued_at timestamptz(3) NOT NULL,
  revoked_at timestamptz(3),
  PRIMARY KEY (tenant_id, device_id),
  CONSTRAINT phone_line_credentials_device_fkey FOREIGN KEY (tenant_id, device_id)
    REFERENCES agent_voice_devices(tenant_id, id),
  CONSTRAINT phone_line_credentials_user_fkey FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id),
  CONSTRAINT phone_line_credentials_values_check CHECK (
    sip_username ~ '^p[0-9a-f]{32}$'
    AND length(sip_domain) BETWEEN 1 AND 253
    AND sip_domain ~ '^[A-Za-z0-9.-]+$'
    AND length(telephony_node_id) BETWEEN 1 AND 128
    AND a1_hash ~ '^[0-9a-f]{32}$'
    AND (revoked_at IS NULL OR revoked_at >= issued_at))
);
CREATE UNIQUE INDEX phone_line_credentials_username_key ON phone_line_credentials (sip_domain, sip_username);
CREATE INDEX phone_line_credentials_user_idx ON phone_line_credentials (tenant_id, user_id);

ALTER TABLE phone_line_credentials ENABLE ROW LEVEL SECURITY;
ALTER TABLE phone_line_credentials FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON phone_line_credentials
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

DO $$ BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'dcontact_app') THEN
    GRANT SELECT, INSERT, UPDATE ON phone_line_credentials TO dcontact_app;
    REVOKE DELETE ON phone_line_credentials FROM dcontact_app;
  END IF;
END $$;
