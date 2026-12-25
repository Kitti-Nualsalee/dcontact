-- #1372 6d a voice flow hands the call to an outside number (TRANSFER step)
-- The router calls the number over the tenant's outside route (#1129) and joins the caller to it once it answers.
-- Then the call is no longer the flow's nor a queue's: the run ends as TRANSFERRED and the call as TRANSFERRED_OUT.
BEGIN;

CREATE TABLE voice_flow_transfers (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  interaction_id uuid NOT NULL,
  -- the engine's token of the step
  token text NOT NULL,
  -- the Admin's number (a branch, a partner), never the caller's
  number text NOT NULL CHECK (number ~ '^(0[1-9][0-9]{7,8}|\+[1-9][0-9]{7,14})$'),
  ring_sec integer NOT NULL CHECK (ring_sec BETWEEN 10 AND 60),
  -- PROMPTING: the prompt plays; DIALING: the number rings; ANSWERED: it answered and the caller is being joined;
  -- JOINED: the caller is with it; FAILED: not answered, busy, not allowed, or the caller left
  state text NOT NULL DEFAULT 'PROMPTING' CHECK (state IN ('PROMPTING', 'DIALING', 'ANSWERED', 'JOINED', 'FAILED')),
  reason text CHECK (reason IS NULL OR length(reason) <= 40),
  -- the uuid of the outside leg, made when it is dialled
  leg_uuid uuid UNIQUE,
  dialed_at timestamptz,
  answered_at timestamptz,
  ended_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT voice_flow_transfers_dialed_fields CHECK (
    state = 'PROMPTING' OR state = 'FAILED' OR (leg_uuid IS NOT NULL AND dialed_at IS NOT NULL)
  ),
  CONSTRAINT voice_flow_transfers_joined_fields CHECK (state <> 'JOINED' OR answered_at IS NOT NULL)
);
CREATE UNIQUE INDEX voice_flow_transfers_tenant_id_key ON voice_flow_transfers (tenant_id, id);
ALTER TABLE voice_flow_transfers ADD CONSTRAINT voice_flow_transfers_interaction_fkey
  FOREIGN KEY (tenant_id, interaction_id) REFERENCES interactions(tenant_id, id);
CREATE INDEX voice_flow_transfers_interaction_idx ON voice_flow_transfers (tenant_id, interaction_id);

ALTER TABLE voice_flow_transfers ENABLE ROW LEVEL SECURITY;
ALTER TABLE voice_flow_transfers FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON voice_flow_transfers
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
DO $$ BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'dcontact_app') THEN
    GRANT SELECT, INSERT, UPDATE ON voice_flow_transfers TO dcontact_app;
    REVOKE DELETE ON voice_flow_transfers FROM dcontact_app;
  END IF;
END $$;

-- A call a flow handed to an outside number never reached an Agent either: there is no wrap-up result to record
DO $$
DECLARE
  original text;
  definition text;
BEGIN
  SELECT pg_get_functiondef('check_voice_wrapup_result()'::regprocedure) INTO original;
  definition := replace(original,
    'AND interaction_row.metadata -> ''flow'' ->> ''resolvedBy'' = ''AUTOMATION'')',
    'AND interaction_row.metadata -> ''flow'' ->> ''resolvedBy'' IN (''AUTOMATION'', ''TRANSFER_OUT''))');
  IF definition = original THEN RAISE EXCEPTION 'WRAPUP_RESULT_BASELINE_MISMATCH'; END IF;
  EXECUTE definition;
END $$;

ALTER TABLE flow_runs DROP CONSTRAINT flow_runs_outcome_check;
ALTER TABLE flow_runs ADD CONSTRAINT flow_runs_outcome_check
  CHECK (outcome IS NULL OR outcome IN ('QUEUED', 'ENDED', 'TRANSFERRED', 'ABANDONED', 'FAILED'));

ALTER TABLE voice_managed_calls DROP CONSTRAINT voice_managed_calls_terminal_reason_check;
ALTER TABLE voice_managed_calls ADD CONSTRAINT voice_managed_calls_terminal_reason_check
  CHECK (terminal_reason IN ('PREANSWER_DEADLINE_EXCEEDED', 'CALLER_CANCELLED', 'AGENT_HANGUP', 'CALLER_HANGUP',
    'CALLBACK_NOT_ANSWERED', 'FLOW_ENDED', 'FLOW_FAILED', 'FLOW_TIME_LIMIT', 'QUEUE_WAIT_EXCEEDED', 'QUEUE_CLOSED',
    'TRANSFERRED', 'TRANSFERRED_OUT'));

COMMIT;
