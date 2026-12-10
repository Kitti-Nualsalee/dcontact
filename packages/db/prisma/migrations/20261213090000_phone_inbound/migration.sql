-- #1112 Phone step 3 (ADR-040 section 4): calls to a Phone number (DID) ring the user the number is assigned to.
-- - The voice edge maps the DID to the tenant and a route code 3000-3999 (infra/voice-edge `number.route_to`);
--   FreeSWITCH parks the call in the tenant's domain and Telephony looks the route code up here
-- - an inbound call is a `phone_calls` row with direction INBOUND: no Contact Governance decision (nobody chose the
--   number), no client request; `destination` is the caller's number, NULL when it is withheld or not a number
-- - still no customer interaction, queue or Cus360 link

CREATE TABLE phone_inbound_routes (
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  route_code text NOT NULL,
  user_id uuid NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  -- who set it and why: the platform operator assigns Phone numbers, like the outbound settings of #1129
  updated_by_subject text NOT NULL,
  reason text NOT NULL,
  updated_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, route_code),
  CONSTRAINT phone_inbound_routes_user_fkey FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id),
  CONSTRAINT phone_inbound_routes_code_check CHECK (route_code ~ '^3[0-9]{3}$'),
  CONSTRAINT phone_inbound_routes_reason_check CHECK (length(reason) BETWEEN 1 AND 500)
);
CREATE INDEX phone_inbound_routes_user_idx ON phone_inbound_routes (tenant_id, user_id);

ALTER TABLE phone_inbound_routes ENABLE ROW LEVEL SECURITY;
ALTER TABLE phone_inbound_routes FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON phone_inbound_routes
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE phone_calls
  ADD COLUMN direction text NOT NULL DEFAULT 'OUTBOUND',
  -- the route code an inbound call came in on
  ADD COLUMN route_code text,
  ALTER COLUMN client_request_id DROP NOT NULL,
  ALTER COLUMN decision_id DROP NOT NULL,
  ALTER COLUMN destination DROP NOT NULL,
  -- an inbound call to a user without a SIP extension is kept as missed
  ALTER COLUMN extension DROP NOT NULL;

ALTER TABLE phone_calls
  ADD CONSTRAINT phone_calls_direction_check CHECK (direction IN ('OUTBOUND', 'INBOUND')),
  -- an outbound call exists only for an allowed decision of one request of the user
  ADD CONSTRAINT phone_calls_outbound_check CHECK (
    direction <> 'OUTBOUND'
    OR (decision_id IS NOT NULL AND client_request_id IS NOT NULL AND destination IS NOT NULL
        AND extension IS NOT NULL AND route_code IS NULL)),
  ADD CONSTRAINT phone_calls_inbound_check CHECK (
    direction <> 'INBOUND'
    OR (decision_id IS NULL AND client_request_id IS NULL
        AND route_code IS NOT NULL AND route_code ~ '^3[0-9]{3}$'
        AND (extension IS NOT NULL OR status = 'FAILED')));

-- one inbound row per caller channel, so a repeated park event cannot ring the user twice
CREATE UNIQUE INDEX phone_calls_inbound_leg_key ON phone_calls (tenant_id, remote_leg_uuid)
  WHERE direction = 'INBOUND';

DO $$ BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'dcontact_app') THEN
    -- the application only reads the assignments; the operator writes them as the database owner
    REVOKE ALL ON phone_inbound_routes FROM dcontact_app;
    GRANT SELECT ON phone_inbound_routes TO dcontact_app;
  END IF;
END $$;
