-- #1327 (AM8): numbers whose calls a tenant refuses, and the exceptions to them.
CREATE TABLE inbound_block_rules (
  id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  -- NUMBER = the whole number; PREFIX = every number that starts with it
  kind text NOT NULL,
  -- E.164 with the plus; a prefix is its first digits
  value text NOT NULL,
  effect text NOT NULL,
  reason text NOT NULL,
  expires_at timestamptz(3),
  created_by_user_id uuid NOT NULL,
  created_at timestamptz(3) NOT NULL DEFAULT now(),
  -- calls this rule refused
  hit_count integer NOT NULL DEFAULT 0,
  last_hit_at timestamptz(3),
  CONSTRAINT inbound_block_rules_kind_check CHECK (kind IN ('NUMBER', 'PREFIX')),
  CONSTRAINT inbound_block_rules_effect_check CHECK (effect IN ('BLOCK', 'ALLOW')),
  CONSTRAINT inbound_block_rules_value_check CHECK (value ~ '^\+[1-9][0-9]{1,14}$'),
  CONSTRAINT inbound_block_rules_reason_check CHECK (char_length(reason) BETWEEN 1 AND 200)
);
CREATE UNIQUE INDEX inbound_block_rules_value_key ON inbound_block_rules(tenant_id, kind, value);

-- Who added or removed a rule. Append-only for the application role.
CREATE TABLE inbound_block_audit_events (
  id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  rule_id uuid NOT NULL,
  actor_user_id uuid NOT NULL,
  action text NOT NULL,
  before jsonb,
  after jsonb,
  correlation_id text NOT NULL,
  occurred_at timestamptz(3) NOT NULL DEFAULT now(),
  CONSTRAINT inbound_block_audit_events_action_check CHECK (action IN ('CREATED', 'DELETED'))
);
CREATE INDEX inbound_block_audit_events_tenant_idx
  ON inbound_block_audit_events(tenant_id, occurred_at DESC);

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['inbound_block_rules', 'inbound_block_audit_events'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid) WITH CHECK (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid)',
      t);
  END LOOP;
END $$;

DO $$ BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'dcontact_app') THEN
    GRANT SELECT, INSERT, DELETE ON inbound_block_rules TO dcontact_app;
    -- a rule is never edited; only its counter moves
    GRANT UPDATE (hit_count, last_hit_at) ON inbound_block_rules TO dcontact_app;
    GRANT SELECT, INSERT ON inbound_block_audit_events TO dcontact_app;
  END IF;
END $$;
