-- #AM3: tenant-defined dispositions (wrap-up outcomes), the sets a queue offers, and the queue binding.
-- Every disposition maps to one outcome kind: the two codes the platform has always recorded
-- (CUSTOMER_ASSISTED, FOLLOW_UP_REQUIRED). `interaction_wrapup_results.disposition` and the
-- `interaction.outcome_recorded` event keep carrying the kind, so existing readers do not change.

CREATE TABLE dispositions (
  id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  code text NOT NULL CHECK (code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  name_th text NOT NULL CHECK (char_length(name_th) BETWEEN 1 AND 80),
  name_en text NOT NULL CHECK (char_length(name_en) BETWEEN 1 AND 80),
  category text CHECK (category IS NULL OR char_length(category) BETWEEN 1 AND 80),
  outcome_kind text NOT NULL CHECK (outcome_kind IN ('CUSTOMER_ASSISTED', 'FOLLOW_UP_REQUIRED')),
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz(3) NOT NULL DEFAULT now(),
  updated_at timestamptz(3) NOT NULL DEFAULT now(),
  CONSTRAINT dispositions_tenant_code_key UNIQUE (tenant_id, code),
  CONSTRAINT dispositions_tenant_id_id_key UNIQUE (tenant_id, id)
);

CREATE TABLE disposition_sets (
  id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  is_default boolean NOT NULL DEFAULT false,
  created_at timestamptz(3) NOT NULL DEFAULT now(),
  updated_at timestamptz(3) NOT NULL DEFAULT now(),
  CONSTRAINT disposition_sets_tenant_name_key UNIQUE (tenant_id, name),
  CONSTRAINT disposition_sets_tenant_id_id_key UNIQUE (tenant_id, id)
);
-- one default set per tenant: it is what a queue without its own binding offers
CREATE UNIQUE INDEX disposition_sets_one_default ON disposition_sets(tenant_id) WHERE is_default;

CREATE TABLE disposition_set_items (
  tenant_id uuid NOT NULL,
  set_id uuid NOT NULL,
  disposition_id uuid NOT NULL,
  position integer NOT NULL CHECK (position >= 0),
  PRIMARY KEY (set_id, disposition_id),
  CONSTRAINT disposition_set_items_set_fkey FOREIGN KEY (tenant_id, set_id)
    REFERENCES disposition_sets(tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT disposition_set_items_disposition_fkey FOREIGN KEY (tenant_id, disposition_id)
    REFERENCES dispositions(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT disposition_set_items_position_key UNIQUE (set_id, position)
);
CREATE INDEX disposition_set_items_disposition_idx ON disposition_set_items(tenant_id, disposition_id);

-- A queue without a row offers the tenant's default set, choice required, no default (today's behaviour).
CREATE TABLE queue_disposition_settings (
  queue_id uuid NOT NULL PRIMARY KEY,
  tenant_id uuid NOT NULL,
  set_id uuid,
  required boolean NOT NULL DEFAULT true,
  default_disposition_id uuid,
  updated_at timestamptz(3) NOT NULL DEFAULT now(),
  CONSTRAINT queue_disposition_settings_queue_fkey FOREIGN KEY (tenant_id, queue_id)
    REFERENCES queues(tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT queue_disposition_settings_set_fkey FOREIGN KEY (tenant_id, set_id)
    REFERENCES disposition_sets(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT queue_disposition_settings_default_fkey FOREIGN KEY (tenant_id, default_disposition_id)
    REFERENCES dispositions(tenant_id, id) ON DELETE RESTRICT,
  -- an optional choice falls back to the default, so it needs one
  CONSTRAINT queue_disposition_settings_optional_needs_default
    CHECK (required OR default_disposition_id IS NOT NULL)
);
CREATE INDEX queue_disposition_settings_set_idx ON queue_disposition_settings(tenant_id, set_id);

CREATE TABLE disposition_audit_events (
  id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  actor_user_id uuid NOT NULL,
  action text NOT NULL CHECK (action IN (
    'DISPOSITION_CREATED', 'DISPOSITION_UPDATED',
    'SET_CREATED', 'SET_UPDATED', 'SET_DELETED', 'SET_MADE_DEFAULT',
    'QUEUE_BINDING_SAVED')),
  target_id uuid NOT NULL,
  before jsonb,
  after jsonb,
  correlation_id text NOT NULL,
  occurred_at timestamptz(3) NOT NULL DEFAULT now()
);
CREATE INDEX disposition_audit_events_tenant_idx ON disposition_audit_events(tenant_id, occurred_at DESC);

-- The disposition the Agent chose, kept as it read when it was recorded: a later rename or disable does
-- not change history. NULL on results recorded before this change and on the legacy two-button path.
ALTER TABLE interaction_wrapup_results
  ADD COLUMN disposition_id uuid,
  ADD COLUMN disposition_code text,
  ADD COLUMN disposition_name_th text,
  ADD COLUMN disposition_name_en text,
  ADD CONSTRAINT interaction_wrapup_results_disposition_snapshot_check CHECK (
    (disposition_id IS NULL AND disposition_code IS NULL AND disposition_name_th IS NULL AND disposition_name_en IS NULL)
    OR (disposition_id IS NOT NULL AND disposition_code IS NOT NULL AND disposition_name_th IS NOT NULL AND disposition_name_en IS NOT NULL));

-- Every existing tenant starts with the two outcomes it has today, in one default set: nothing changes
-- for Agents until an Admin edits them. New tenants get the same rows the first time they are read.
INSERT INTO dispositions (tenant_id, code, name_th, name_en, outcome_kind)
SELECT t.id, d.code, d.name_th, d.name_en, d.code
FROM tenants t
CROSS JOIN (VALUES
  ('CUSTOMER_ASSISTED', 'ช่วยลูกค้าแล้ว', 'Customer assisted'),
  ('FOLLOW_UP_REQUIRED', 'ต้องติดตามต่อ', 'Follow-up required')
) AS d(code, name_th, name_en)
ON CONFLICT (tenant_id, code) DO NOTHING;

INSERT INTO disposition_sets (tenant_id, name, is_default)
SELECT t.id, 'Default', true FROM tenants t
ON CONFLICT (tenant_id, name) DO NOTHING;

INSERT INTO disposition_set_items (tenant_id, set_id, disposition_id, position)
SELECT s.tenant_id, s.id, d.id, CASE d.code WHEN 'CUSTOMER_ASSISTED' THEN 0 ELSE 1 END
FROM disposition_sets s
JOIN dispositions d ON d.tenant_id = s.tenant_id AND d.code IN ('CUSTOMER_ASSISTED', 'FOLLOW_UP_REQUIRED')
WHERE s.is_default
ON CONFLICT DO NOTHING;

-- Row level security comes after the backfill above, which runs for every tenant at once.
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['dispositions', 'disposition_sets', 'disposition_set_items',
                           'queue_disposition_settings', 'disposition_audit_events'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid) WITH CHECK (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid)',
      t);
  END LOOP;
END $$;

DO $$ BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'dcontact_app') THEN
    GRANT SELECT, INSERT, UPDATE ON dispositions, disposition_sets, queue_disposition_settings TO dcontact_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON disposition_set_items TO dcontact_app;
    GRANT DELETE ON disposition_sets TO dcontact_app;
    GRANT SELECT, INSERT ON disposition_audit_events TO dcontact_app;
  END IF;
END $$;
