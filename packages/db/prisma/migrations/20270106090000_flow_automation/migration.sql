-- #1331 Flow round 4: automation participants (bots, AI agents) and outside endpoints (ADR-042 §10).

-- An automation participant writes to the conversation as itself (ADR-042 §10).
ALTER TYPE "SenderType" ADD VALUE IF NOT EXISTS 'BOT';

-- Registered outside endpoints a flow may call: the BOT node's participants and the API node.
-- The HMAC secret is sealed by the API (AES-256-GCM bound to tenant and row) and never returned.
CREATE TABLE flow_connections (
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  name text NOT NULL,
  base_url text NOT NULL,
  secret_sealed text,
  secret_hint text,
  timeout_ms integer NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  revision integer NOT NULL DEFAULT 1,
  created_at timestamptz(3) NOT NULL DEFAULT now(),
  updated_at timestamptz(3) NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT flow_connections_name_check CHECK (char_length(btrim(name)) BETWEEN 1 AND 80),
  CONSTRAINT flow_connections_url_check CHECK (
    char_length(base_url) <= 500 AND base_url ~ '^https?://[^/?#\s]+(/[^?#\s]*)?$'),
  CONSTRAINT flow_connections_timeout_check CHECK (timeout_ms BETWEEN 200 AND 60000),
  CONSTRAINT flow_connections_secret_check CHECK ((secret_sealed IS NULL) = (secret_hint IS NULL))
);
CREATE UNIQUE INDEX flow_connections_name_key ON flow_connections(tenant_id, lower(btrim(name)));

-- SIMULATOR answers from its script in the API; EXTERNAL_HTTP is reached through a connection.
CREATE TABLE automation_participants (
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  name text NOT NULL,
  kind text NOT NULL,
  connection_id uuid,
  script jsonb,
  -- kinds of personal data removed from what is sent to an outside participant
  redact text[] NOT NULL DEFAULT ARRAY['PHONE', 'EMAIL', 'NATIONAL_ID', 'CARD'],
  -- sessions a month; NULL = no limit
  monthly_session_limit integer,
  enabled boolean NOT NULL DEFAULT true,
  revision integer NOT NULL DEFAULT 1,
  created_at timestamptz(3) NOT NULL DEFAULT now(),
  updated_at timestamptz(3) NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT automation_participants_connection_fkey
    FOREIGN KEY (tenant_id, connection_id) REFERENCES flow_connections(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT automation_participants_name_check CHECK (char_length(btrim(name)) BETWEEN 1 AND 80),
  CONSTRAINT automation_participants_kind_check CHECK (
    (kind = 'SIMULATOR' AND script IS NOT NULL AND connection_id IS NULL)
    OR (kind = 'EXTERNAL_HTTP' AND script IS NULL AND connection_id IS NOT NULL)),
  CONSTRAINT automation_participants_redact_check CHECK (
    redact <@ ARRAY['PHONE', 'EMAIL', 'NATIONAL_ID', 'CARD']),
  CONSTRAINT automation_participants_limit_check CHECK (
    monthly_session_limit IS NULL OR monthly_session_limit BETWEEN 1 AND 10000000)
);
CREATE UNIQUE INDEX automation_participants_name_key
  ON automation_participants(tenant_id, lower(btrim(name)));

-- One hand-over of a conversation to a participant. Its id is the sessionId sent out.
CREATE TABLE automation_sessions (
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  participant_id uuid NOT NULL,
  run_id uuid NOT NULL,
  interaction_id uuid NOT NULL,
  -- the flow engine's name for the session inside its run
  session_key text NOT NULL,
  status text NOT NULL DEFAULT 'OPEN',
  turns integer NOT NULL DEFAULT 0,
  handoff_reason text,
  started_at timestamptz(3) NOT NULL DEFAULT now(),
  ended_at timestamptz(3),
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT automation_sessions_participant_fkey
    FOREIGN KEY (tenant_id, participant_id) REFERENCES automation_participants(tenant_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT automation_sessions_status_check CHECK (
    status IN ('OPEN', 'RESOLVED', 'HANDOFF', 'FAILED', 'TIMEOUT', 'ENDED')),
  CONSTRAINT automation_sessions_ended_check CHECK ((status = 'OPEN') = (ended_at IS NULL))
);
CREATE UNIQUE INDEX automation_sessions_run_key ON automation_sessions(tenant_id, run_id, session_key);
-- the monthly count of a participant's sessions
CREATE INDEX automation_sessions_participant_idx
  ON automation_sessions(tenant_id, participant_id, started_at);

-- The outbox of requests a flow sends out. The flow writes a row in its transaction; a worker sends it
-- after the commit, outside any transaction, and gives the answer back to the flow in a new one.
-- `payload` holds what the customer said: it is cleared once the request is done.
CREATE TABLE flow_outbound_requests (
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  run_id uuid NOT NULL,
  interaction_id uuid NOT NULL,
  kind text NOT NULL,
  -- the flow's wait token; NULL for a request that needs no answer (a session's end)
  token text,
  session_id uuid,
  turn integer,
  participant_id uuid,
  connection_id uuid,
  payload jsonb,
  status text NOT NULL DEFAULT 'PENDING',
  attempts integer NOT NULL DEFAULT 0,
  locked_at timestamptz(3),
  locked_by text,
  -- HTTP status of the answer, or a code of ours when there was none
  result text,
  created_at timestamptz(3) NOT NULL DEFAULT now(),
  completed_at timestamptz(3),
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT flow_outbound_requests_kind_check CHECK (kind IN ('PARTICIPANT', 'HTTP')),
  CONSTRAINT flow_outbound_requests_status_check CHECK (
    status IN ('PENDING', 'SENDING', 'AWAITING_CALLBACK', 'DONE', 'FAILED')),
  CONSTRAINT flow_outbound_requests_target_check CHECK (
    (kind = 'PARTICIPANT' AND participant_id IS NOT NULL AND session_id IS NOT NULL AND turn IS NOT NULL)
    OR (kind = 'HTTP' AND connection_id IS NOT NULL AND token IS NOT NULL)),
  CONSTRAINT flow_outbound_requests_payload_check CHECK (
    (status IN ('DONE', 'FAILED')) = (payload IS NULL AND completed_at IS NOT NULL))
);
CREATE INDEX flow_outbound_requests_due_idx
  ON flow_outbound_requests(tenant_id, created_at) WHERE status IN ('PENDING', 'SENDING');
CREATE UNIQUE INDEX flow_outbound_requests_turn_key
  ON flow_outbound_requests(tenant_id, session_id, turn) WHERE session_id IS NOT NULL;

-- Who changed a connection or a participant. Append-only for the application role.
CREATE TABLE automation_audit_events (
  id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  target_kind text NOT NULL,
  target_id uuid NOT NULL,
  actor_user_id uuid NOT NULL,
  action text NOT NULL,
  -- settings before and after, never a secret
  before jsonb,
  after jsonb,
  correlation_id text NOT NULL,
  occurred_at timestamptz(3) NOT NULL DEFAULT now(),
  CONSTRAINT automation_audit_events_target_check CHECK (target_kind IN ('CONNECTION', 'PARTICIPANT')),
  CONSTRAINT automation_audit_events_action_check CHECK (
    action IN ('CREATED', 'UPDATED', 'SECRET_ROTATED'))
);
CREATE INDEX automation_audit_events_tenant_idx
  ON automation_audit_events(tenant_id, occurred_at DESC);

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['flow_connections', 'automation_participants', 'automation_sessions',
    'flow_outbound_requests', 'automation_audit_events'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid) WITH CHECK (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid)',
      t);
  END LOOP;
END $$;

DO $$ BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'dcontact_app') THEN
    -- settings are changed, never deleted: a flow version may still name them
    GRANT SELECT, INSERT, UPDATE ON flow_connections, automation_participants TO dcontact_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON automation_sessions, flow_outbound_requests TO dcontact_app;
    GRANT SELECT, INSERT ON automation_audit_events TO dcontact_app;
  END IF;
END $$;
