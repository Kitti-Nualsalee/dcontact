-- #1372 6g: the answers to a SURVEY step of a flow (CSAT 1-5, ADR-012), and the questions nobody answered,
-- which count when a customer was last asked. Who was asked is kept as a keyed hash (HMAC with a secret kept
-- outside the database), never a number or a name.
CREATE TABLE flow_survey_responses (
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  interaction_id uuid NOT NULL,
  flow_id uuid NOT NULL,
  flow_version_id uuid NOT NULL,
  run_id uuid NOT NULL,
  node_id text NOT NULL,
  -- the subflow (and its version) the step is in; null when it is in the flow itself
  node_flow_id uuid,
  node_flow_version_id uuid,
  channel text NOT NULL,
  kind text NOT NULL,
  -- null: asked and not answered
  score smallint,
  scale smallint NOT NULL,
  -- the score on 0-100, so surveys of other scales compare (feedback-survey.md §3)
  score_normalized smallint,
  queue_id uuid,
  agent_id uuid,
  -- HMAC-SHA256 of the customer asked: the contact, else the caller's number or the chat thread; null when unknown
  contact_key text,
  asked_at timestamptz(3) NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, interaction_id) REFERENCES interactions(tenant_id, id),
  FOREIGN KEY (tenant_id, queue_id) REFERENCES queues(tenant_id, id),
  CONSTRAINT flow_survey_responses_subflow_check CHECK ((node_flow_id IS NULL) = (node_flow_version_id IS NULL)),
  CONSTRAINT flow_survey_responses_kind_check CHECK (kind = 'CSAT' AND scale = 5),
  CONSTRAINT flow_survey_responses_score_check CHECK (
    (score IS NULL AND score_normalized IS NULL)
    OR (score BETWEEN 1 AND scale AND score_normalized BETWEEN 0 AND 100))
);
CREATE INDEX flow_survey_responses_contact_idx
  ON flow_survey_responses(tenant_id, contact_key, asked_at DESC) WHERE contact_key IS NOT NULL;
CREATE INDEX flow_survey_responses_asked_idx ON flow_survey_responses(tenant_id, asked_at DESC);
CREATE INDEX flow_survey_responses_flow_idx ON flow_survey_responses(tenant_id, flow_id, asked_at DESC);
CREATE INDEX flow_survey_responses_interaction_idx ON flow_survey_responses(tenant_id, interaction_id);

ALTER TABLE flow_survey_responses ENABLE ROW LEVEL SECURITY;
ALTER TABLE flow_survey_responses FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON flow_survey_responses
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

DO $$ BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'dcontact_app') THEN
    -- an answer is kept as given
    GRANT SELECT, INSERT ON flow_survey_responses TO dcontact_app;
  END IF;
END $$;
