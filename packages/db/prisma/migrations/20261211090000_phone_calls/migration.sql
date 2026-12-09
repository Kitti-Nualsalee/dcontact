-- #1112 Phone step 1 (ADR-040): one row per Phone call request. The API writes it after Contact Governance allows
-- the number; Telephony claims it once and rings the user's device, then bridges to the number.
-- - (tenant_id, user_id, client_request_id) is unique: a resent request gets the same call
-- - decision_id is unique: an ALLOW decision places at most one call
-- - no customer interaction, queue or Cus360 link (ADR-040 section 1)
CREATE TABLE phone_calls (
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  id uuid NOT NULL,
  user_id uuid NOT NULL,
  client_request_id text NOT NULL,
  decision_id uuid NOT NULL,
  -- canonical E.164 of the dialled number, as authorized
  destination text NOT NULL,
  -- the user's SIP extension at request time; the device that rings first
  extension text NOT NULL,
  status text NOT NULL DEFAULT 'PENDING',
  telephony_node_id text,
  device_leg_uuid uuid NOT NULL,
  remote_leg_uuid uuid NOT NULL,
  failure_reason text,
  expires_at timestamptz(3) NOT NULL,
  created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  dispatched_at timestamptz(3),
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT phone_calls_request_key UNIQUE (tenant_id, user_id, client_request_id),
  CONSTRAINT phone_calls_decision_key UNIQUE (tenant_id, decision_id),
  CONSTRAINT phone_calls_user_fkey FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id),
  CONSTRAINT phone_calls_decision_fkey FOREIGN KEY (tenant_id, decision_id) REFERENCES cg_decision_logs(tenant_id, id),
  CONSTRAINT phone_calls_request_check CHECK (client_request_id ~ '^[A-Za-z0-9_-]{8,64}$'),
  CONSTRAINT phone_calls_destination_check CHECK (destination ~ '^\+[1-9][0-9]{7,14}$'),
  CONSTRAINT phone_calls_extension_check CHECK (extension ~ '^[0-9]{4,6}$'),
  CONSTRAINT phone_calls_status_check CHECK (status IN ('PENDING', 'DIALING', 'FAILED')),
  CONSTRAINT phone_calls_dispatch_check CHECK (status = 'PENDING' OR dispatched_at IS NOT NULL),
  CONSTRAINT phone_calls_failure_check CHECK ((status = 'FAILED') = (failure_reason IS NOT NULL))
);
CREATE INDEX phone_calls_pending_idx ON phone_calls (tenant_id, created_at) WHERE status = 'PENDING';
CREATE INDEX phone_calls_user_idx ON phone_calls (tenant_id, user_id, created_at DESC);

ALTER TABLE phone_calls ENABLE ROW LEVEL SECURITY;
ALTER TABLE phone_calls FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON phone_calls
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

DO $$ BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'dcontact_app') THEN
    REVOKE ALL ON phone_calls FROM dcontact_app;
    GRANT SELECT, INSERT ON phone_calls TO dcontact_app;
    GRANT UPDATE (status, telephony_node_id, failure_reason, dispatched_at) ON phone_calls TO dcontact_app;
  END IF;
END $$;
