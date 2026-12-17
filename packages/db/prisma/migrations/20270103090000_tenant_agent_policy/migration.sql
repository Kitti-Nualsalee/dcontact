-- #1325 (AM4): the work rules of every Agent of a tenant. No row = the defaults.
CREATE TABLE tenant_agent_policies (
  tenant_id uuid NOT NULL PRIMARY KEY REFERENCES tenants(id) ON DELETE RESTRICT,
  -- offers in a row an Agent may miss before the system sets them Not Ready; NULL = never
  missed_offer_limit integer,
  revision integer NOT NULL DEFAULT 1,
  updated_by_user_id uuid,
  updated_at timestamptz(3) NOT NULL DEFAULT now(),
  CONSTRAINT tenant_agent_policies_missed_offer_limit_check CHECK (missed_offer_limit BETWEEN 1 AND 10)
);

-- Who changed the rules. Append-only for the application role.
CREATE TABLE tenant_agent_policy_audit_events (
  id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  actor_user_id uuid NOT NULL,
  changed_keys text[] NOT NULL DEFAULT '{}',
  before jsonb NOT NULL,
  after jsonb NOT NULL,
  correlation_id text NOT NULL,
  occurred_at timestamptz(3) NOT NULL DEFAULT now()
);
CREATE INDEX tenant_agent_policy_audit_events_tenant_idx
  ON tenant_agent_policy_audit_events(tenant_id, occurred_at DESC);

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['tenant_agent_policies', 'tenant_agent_policy_audit_events'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid) WITH CHECK (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid)',
      t);
  END LOOP;
END $$;

DO $$ BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'dcontact_app') THEN
    GRANT SELECT, INSERT, UPDATE ON tenant_agent_policies TO dcontact_app;
    GRANT SELECT, INSERT ON tenant_agent_policy_audit_events TO dcontact_app;
  END IF;
END $$;
