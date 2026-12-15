-- #1248: voice prompt files a tenant uploads for its voice flows (ADR-042 §11).
-- The row describes the file; the audio is in object storage under `<tenant_id>/<id>.wav` and never changes
-- once stored, so a copy kept by a telephony node stays valid. New table only: no existing tenant changes.

CREATE TABLE prompt_assets (
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  name text NOT NULL,
  language text NOT NULL,
  duration_ms integer NOT NULL,
  size_bytes integer NOT NULL,
  sha256 text NOT NULL,
  created_by_user_id uuid NOT NULL,
  updated_by_user_id uuid NOT NULL,
  created_at timestamptz(3) NOT NULL DEFAULT now(),
  updated_at timestamptz(3) NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT prompt_assets_name_check CHECK (char_length(btrim(name)) BETWEEN 1 AND 80),
  CONSTRAINT prompt_assets_language_check CHECK (language IN ('th', 'en')),
  CONSTRAINT prompt_assets_size_check CHECK (duration_ms > 0 AND size_bytes > 0),
  CONSTRAINT prompt_assets_sha256_check CHECK (sha256 ~ '^[0-9a-f]{64}$')
);
-- the same sentence in two languages may share a name
CREATE UNIQUE INDEX prompt_assets_name_key ON prompt_assets(tenant_id, language, lower(btrim(name)));

CREATE TABLE prompt_asset_audit_events (
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  actor_user_id uuid NOT NULL,
  action text NOT NULL,
  prompt_asset_id uuid NOT NULL,
  before jsonb,
  after jsonb,
  correlation_id text NOT NULL,
  occurred_at timestamptz(3) NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT prompt_asset_audit_events_action_check CHECK (action IN ('UPLOADED', 'RENAMED', 'DELETED'))
);
CREATE INDEX prompt_asset_audit_events_tenant_idx
  ON prompt_asset_audit_events(tenant_id, occurred_at DESC);

-- Row level security: forced, and an unset tenant sees nothing.
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['prompt_assets', 'prompt_asset_audit_events'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid) WITH CHECK (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid)',
      t);
  END LOOP;
END $$;

DO $$ BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'dcontact_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON prompt_assets TO dcontact_app;
    -- the audit is append-only
    GRANT SELECT, INSERT ON prompt_asset_audit_events TO dcontact_app;
  END IF;
END $$;
