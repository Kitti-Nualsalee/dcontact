-- #1201 Flow round 1 (ADR-042): flows a tenant admin designs, their versions, one run per piece of work,
-- and the binding of a chat entry point (web chat widget, LINE Official Account) to a flow.
-- A NULL flow_id on an entry point keeps today's behaviour: the work goes straight to the entry's queue.

CREATE TABLE flows (
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  family text NOT NULL,
  published_version_id uuid,
  revision integer NOT NULL DEFAULT 1,
  created_by_user_id uuid NOT NULL,
  updated_by_user_id uuid NOT NULL,
  created_at timestamptz(3) NOT NULL DEFAULT now(),
  updated_at timestamptz(3) NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT flows_name_check CHECK (char_length(btrim(name)) BETWEEN 1 AND 80),
  CONSTRAINT flows_description_check CHECK (char_length(description) <= 500),
  CONSTRAINT flows_family_check CHECK (family IN ('CHAT', 'VOICE'))
);
CREATE UNIQUE INDEX flows_name_key ON flows(tenant_id, lower(btrim(name)));

CREATE TABLE flow_versions (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  flow_id uuid NOT NULL,
  version integer NOT NULL,
  status text NOT NULL,
  document jsonb NOT NULL,
  -- set when the version is published: the runtime reads only this
  compiled jsonb,
  compiler_version integer,
  note text NOT NULL DEFAULT '',
  created_by_user_id uuid NOT NULL,
  updated_by_user_id uuid NOT NULL,
  published_by_user_id uuid,
  published_at timestamptz(3),
  created_at timestamptz(3) NOT NULL DEFAULT now(),
  updated_at timestamptz(3) NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, flow_id) REFERENCES flows(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT flow_versions_version_key UNIQUE (tenant_id, flow_id, version),
  CONSTRAINT flow_versions_status_check CHECK (status IN ('DRAFT', 'PUBLISHED', 'ARCHIVED')),
  CONSTRAINT flow_versions_note_check CHECK (char_length(note) <= 500),
  -- a version that was ever published keeps what the runtime ran
  CONSTRAINT flow_versions_compiled_check CHECK (
    (status = 'DRAFT') = (compiled IS NULL)
    AND (compiled IS NULL) = (compiler_version IS NULL)
    AND (compiled IS NULL) = (published_at IS NULL)
    AND (compiled IS NULL) = (published_by_user_id IS NULL))
);
-- at most one draft and one published version per flow
CREATE UNIQUE INDEX flow_versions_one_draft ON flow_versions(tenant_id, flow_id) WHERE status = 'DRAFT';
CREATE UNIQUE INDEX flow_versions_one_published ON flow_versions(tenant_id, flow_id) WHERE status = 'PUBLISHED';

ALTER TABLE flows ADD CONSTRAINT flows_published_version_fkey
  FOREIGN KEY (tenant_id, published_version_id) REFERENCES flow_versions(tenant_id, id) ON DELETE RESTRICT;

-- One run per piece of work. `state` is the interpreter state (@d-contact/flow-engine FlowRunState);
-- the columns beside it exist for the host's queries.
CREATE TABLE flow_runs (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  interaction_id uuid NOT NULL,
  flow_id uuid NOT NULL,
  flow_version_id uuid NOT NULL,
  entry_kind text NOT NULL,
  entry_id uuid NOT NULL,
  status text NOT NULL,
  outcome text,
  -- when the host must deliver a timer event (a prompt that times out)
  wake_at timestamptz(3),
  state jsonb NOT NULL,
  created_at timestamptz(3) NOT NULL DEFAULT now(),
  updated_at timestamptz(3) NOT NULL DEFAULT now(),
  ended_at timestamptz(3),
  PRIMARY KEY (tenant_id, id),
  -- the run and its work belong to the same tenant
  FOREIGN KEY (tenant_id, interaction_id) REFERENCES interactions(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, flow_id) REFERENCES flows(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, flow_version_id) REFERENCES flow_versions(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT flow_runs_interaction_key UNIQUE (tenant_id, interaction_id),
  CONSTRAINT flow_runs_entry_kind_check CHECK (entry_kind IN ('WEBCHAT_WIDGET', 'LINE_CHANNEL')),
  CONSTRAINT flow_runs_status_check CHECK (
    status IN ('RUNNING', 'WAITING', 'SUSPENDED', 'HANDED_OFF', 'ENDED', 'FAILED')),
  CONSTRAINT flow_runs_outcome_check CHECK (outcome IS NULL OR outcome IN ('QUEUED', 'ENDED', 'ABANDONED', 'FAILED')),
  CONSTRAINT flow_runs_ended_check CHECK (
    (status IN ('HANDED_OFF', 'ENDED', 'FAILED')) = (ended_at IS NOT NULL)
    AND (ended_at IS NULL OR wake_at IS NULL))
);
CREATE INDEX flow_runs_due_idx ON flow_runs(tenant_id, wake_at) WHERE wake_at IS NOT NULL;
CREATE INDEX flow_runs_flow_idx ON flow_runs(tenant_id, flow_id, created_at DESC);
CREATE INDEX flow_runs_ended_idx ON flow_runs(ended_at) WHERE ended_at IS NOT NULL;

-- Who created, saved, published and bound flows. Append-only for the application role.
CREATE TABLE flow_audit_events (
  id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  flow_id uuid NOT NULL,
  flow_version_id uuid,
  actor_user_id uuid NOT NULL,
  action text NOT NULL,
  detail jsonb NOT NULL DEFAULT '{}',
  correlation_id text NOT NULL,
  occurred_at timestamptz(3) NOT NULL DEFAULT now(),
  CONSTRAINT flow_audit_events_action_check CHECK (action IN (
    'CREATED', 'UPDATED', 'DRAFT_SAVED', 'DRAFT_CREATED', 'DRAFT_DISCARDED', 'PUBLISHED',
    'ENTRY_BOUND', 'ENTRY_UNBOUND'))
);
CREATE INDEX flow_audit_events_flow_idx ON flow_audit_events(tenant_id, flow_id, occurred_at DESC);

ALTER TABLE webchat_widgets ADD COLUMN flow_id uuid;
ALTER TABLE webchat_widgets ADD CONSTRAINT webchat_widgets_flow_fkey
  FOREIGN KEY (tenant_id, flow_id) REFERENCES flows(tenant_id, id) ON DELETE RESTRICT;
ALTER TABLE line_channels ADD COLUMN flow_id uuid;
ALTER TABLE line_channels ADD CONSTRAINT line_channels_flow_fkey
  FOREIGN KEY (tenant_id, flow_id) REFERENCES flows(tenant_id, id) ON DELETE RESTRICT;

-- Quick reply choices sent with a flow prompt: [{ "id": "...", "label": "..." }]. The body keeps the plain
-- text, so every reader that does not know quick replies (Agent, QM, export) still shows the prompt.
ALTER TABLE messages ADD COLUMN quick_replies jsonb;
ALTER TABLE messages ADD CONSTRAINT messages_quick_replies_check CHECK (
  quick_replies IS NULL OR (jsonb_typeof(quick_replies) = 'array' AND jsonb_array_length(quick_replies) BETWEEN 1 AND 13));

-- A web chat the flow finished itself (END node) closes with its own reason.
ALTER TABLE webchat_sessions DROP CONSTRAINT webchat_sessions_end_reason_check;
ALTER TABLE webchat_sessions ADD CONSTRAINT webchat_sessions_end_reason_check CHECK (end_reason IN
  ('CUSTOMER_ENDED', 'AGENT_ENDED', 'IDLE_TIMEOUT', 'CUSTOMER_LEFT', 'FLOW_ENDED'));

-- A chat the flow finished (COMPLETED, no Agent, resolved by automation) has no wrap-up result.
CREATE OR REPLACE FUNCTION check_voice_wrapup_result() RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE target_id UUID;
DECLARE target_tenant UUID;
DECLARE interaction_row interactions%ROWTYPE;
DECLARE result_row interaction_wrapup_results%ROWTYPE;
BEGIN
  IF TG_TABLE_NAME = 'interactions' THEN
    target_id := NEW.id;
    target_tenant := NEW.tenant_id;
  ELSE
    target_id := NEW.interaction_id;
    target_tenant := NEW.tenant_id;
  END IF;
  SELECT * INTO interaction_row FROM interactions WHERE id = target_id AND tenant_id = target_tenant;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO result_row FROM interaction_wrapup_results
    WHERE interaction_id = target_id AND tenant_id = target_tenant;
  IF FOUND THEN
    IF interaction_row.channel NOT IN ('VOICE', 'WEBCHAT', 'LINE')
      OR interaction_row.voice_wrapup_policy <> 'VOICE_NOTE_V1'
      OR interaction_row.state <> 'COMPLETED'
      OR interaction_row.agent_id IS DISTINCT FROM result_row.owner_agent_id
      OR interaction_row.wrap_up_code IS DISTINCT FROM result_row.disposition THEN
      RAISE EXCEPTION 'WRAPUP_RESULT_MISMATCH' USING ERRCODE = '23514';
    END IF;
  ELSIF interaction_row.voice_wrapup_policy = 'VOICE_NOTE_V1' AND interaction_row.state = 'COMPLETED'
    -- #1201 a chat a flow finished itself never reached an Agent: there is no result to record
    AND NOT (interaction_row.channel IN ('WEBCHAT', 'LINE')
      AND interaction_row.agent_id IS NULL
      AND interaction_row.wrap_up_code IS NULL
      AND interaction_row.metadata -> 'flow' ->> 'resolvedBy' = 'AUTOMATION') THEN
    RAISE EXCEPTION 'WRAPUP_V1_REQUIRED' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END $$;

-- Row level security: forced, and an unset tenant sees nothing.
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['flows', 'flow_versions', 'flow_runs', 'flow_audit_events'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid) WITH CHECK (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid)',
      t);
  END LOOP;
END $$;

DO $$ BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'dcontact_app') THEN
    GRANT SELECT, INSERT, UPDATE ON flows, flow_versions TO dcontact_app;
    -- a draft can be discarded; published and archived versions stay (the CHECK keeps them compiled)
    GRANT DELETE ON flow_versions TO dcontact_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON flow_runs TO dcontact_app;
    GRANT SELECT, INSERT ON flow_audit_events TO dcontact_app;
  END IF;
END $$;

-- Only a draft may be deleted through the application role.
CREATE POLICY flow_versions_delete_draft_only ON flow_versions AS RESTRICTIVE FOR DELETE
  USING (status = 'DRAFT');
-- Runs are deleted only after they ended 30 days ago (ADR-042 §2).
CREATE POLICY flow_runs_retention_delete ON flow_runs AS RESTRICTIVE FOR DELETE
  USING (ended_at IS NOT NULL AND ended_at < now() - interval '30 days');
