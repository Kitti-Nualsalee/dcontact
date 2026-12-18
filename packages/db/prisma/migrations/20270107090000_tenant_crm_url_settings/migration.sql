-- #1340 (B1): the CRM page D-Phone desktop opens for an Agent's call. No row, or an empty template = off.
CREATE TABLE tenant_crm_url_settings (
  tenant_id uuid NOT NULL PRIMARY KEY REFERENCES tenants(id) ON DELETE RESTRICT,
  -- https URL with {phone}, {interactionId}, {queue}, {contactId}; validated by the API on save
  url_template text NOT NULL DEFAULT '',
  -- when D-Phone opens it: the Agent answered (default) or the call rings
  open_on text NOT NULL DEFAULT 'ANSWERED',
  revision integer NOT NULL DEFAULT 1,
  updated_by_user_id uuid,
  updated_at timestamptz(3) NOT NULL DEFAULT now(),
  CONSTRAINT tenant_crm_url_settings_open_on_check CHECK (open_on IN ('ANSWERED', 'RINGING')),
  CONSTRAINT tenant_crm_url_settings_template_length_check CHECK (char_length(url_template) <= 1024)
);

-- Who changed it. Append-only for the application role.
CREATE TABLE tenant_crm_url_audit_events (
  id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  actor_user_id uuid NOT NULL,
  changed_keys text[] NOT NULL DEFAULT '{}',
  before jsonb NOT NULL,
  after jsonb NOT NULL,
  correlation_id text NOT NULL,
  occurred_at timestamptz(3) NOT NULL DEFAULT now()
);
CREATE INDEX tenant_crm_url_audit_events_tenant_idx
  ON tenant_crm_url_audit_events(tenant_id, occurred_at DESC);

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['tenant_crm_url_settings', 'tenant_crm_url_audit_events'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid) WITH CHECK (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid)',
      t);
  END LOOP;
END $$;

DO $$ BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'dcontact_app') THEN
    GRANT SELECT, INSERT, UPDATE ON tenant_crm_url_settings TO dcontact_app;
    GRANT SELECT, INSERT ON tenant_crm_url_audit_events TO dcontact_app;
  END IF;
END $$;
