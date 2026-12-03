-- #1129: outside-number dialing per tenant, set by the platform operator (ADR-038: the platform allocates numbers).
-- Replaces TELEPHONY_EXTERNAL_CALLER_IDS. No row = the tenant dials internal numbers only.
-- The app (Dialer, Telephony) reads its own row under tenant_isolation; only dcontact_platform writes, with
-- app.tenant_id set, like tenant_ui_flags (#452). Kamailio still checks the caller ID belongs to the tenant.
CREATE TABLE tenant_outbound_voice_settings (
  tenant_id uuid NOT NULL PRIMARY KEY REFERENCES tenants(id) ON DELETE RESTRICT,
  enabled boolean NOT NULL DEFAULT false,
  -- the number the customer sees; one of the tenant's numbers on the voice edge
  caller_id text,
  -- country calling codes the tenant may dial; a Thai national number (0...) counts as 66
  allowed_country_codes text[] NOT NULL DEFAULT '{66}',
  revision integer NOT NULL DEFAULT 1,
  updated_by_subject text NOT NULL,
  reason text NOT NULL,
  updated_at timestamptz(3) NOT NULL DEFAULT now(),
  CONSTRAINT tenant_outbound_voice_settings_caller_id_check
    CHECK (caller_id IS NULL OR caller_id ~ '^(0[1-9][0-9]{7,8}|\+[1-9][0-9]{7,14})$'),
  CONSTRAINT tenant_outbound_voice_settings_enabled_check CHECK (NOT enabled OR caller_id IS NOT NULL),
  CONSTRAINT tenant_outbound_voice_settings_countries_check CHECK (
    cardinality(allowed_country_codes) BETWEEN 1 AND 20
    AND array_to_string(allowed_country_codes, ',') ~ '^[1-9][0-9]{0,2}(,[1-9][0-9]{0,2})*$'
  ),
  CONSTRAINT tenant_outbound_voice_settings_reason_check CHECK (char_length(reason) BETWEEN 1 AND 500),
  CONSTRAINT tenant_outbound_voice_settings_revision_check CHECK (revision >= 1)
);

-- Every revision, append-only
CREATE TABLE tenant_outbound_voice_setting_audit_events (
  id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  revision integer NOT NULL,
  enabled boolean NOT NULL,
  caller_id text,
  allowed_country_codes text[] NOT NULL,
  actor_subject text NOT NULL,
  reason text NOT NULL,
  occurred_at timestamptz(3) NOT NULL DEFAULT now(),
  CONSTRAINT tenant_outbound_voice_setting_audit_events_revision_key UNIQUE (tenant_id, revision)
);

CREATE FUNCTION record_tenant_outbound_voice_setting() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.revision <> OLD.revision + 1 THEN
    RAISE EXCEPTION 'OUTBOUND_VOICE_REVISION_SKIPPED' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'INSERT' AND NEW.revision <> 1 THEN
    RAISE EXCEPTION 'OUTBOUND_VOICE_REVISION_SKIPPED' USING ERRCODE = '23514';
  END IF;
  INSERT INTO tenant_outbound_voice_setting_audit_events
    (tenant_id, revision, enabled, caller_id, allowed_country_codes, actor_subject, reason, occurred_at)
    VALUES (NEW.tenant_id, NEW.revision, NEW.enabled, NEW.caller_id, NEW.allowed_country_codes,
            NEW.updated_by_subject, NEW.reason, NEW.updated_at);
  RETURN NEW;
END $$;
CREATE TRIGGER tenant_outbound_voice_setting_audit
  AFTER INSERT OR UPDATE ON tenant_outbound_voice_settings
  FOR EACH ROW EXECUTE FUNCTION record_tenant_outbound_voice_setting();

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['tenant_outbound_voice_settings', 'tenant_outbound_voice_setting_audit_events'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid) WITH CHECK (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid)',
      t);
  END LOOP;
END $$;

DO $$ BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'dcontact_app') THEN
    REVOKE ALL ON tenant_outbound_voice_settings, tenant_outbound_voice_setting_audit_events FROM dcontact_app;
    GRANT SELECT ON tenant_outbound_voice_settings TO dcontact_app;
  END IF;
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'dcontact_platform') THEN
    GRANT SELECT, INSERT, UPDATE ON tenant_outbound_voice_settings TO dcontact_platform;
    GRANT SELECT, INSERT ON tenant_outbound_voice_setting_audit_events TO dcontact_platform;
  END IF;
END $$;
