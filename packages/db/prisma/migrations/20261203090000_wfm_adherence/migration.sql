-- #1080 WFM W2 round two: daily adherence and conformance (docs/workforce-management.md §8). Computed by the WFM
-- service (`apps/wfm` main) from agent_state_logs against published shifts, per site-local date; no Redis/Kafka
-- (ADR-030 forbids them on UAT; owner 29 Nov 2026: daily summary first, real-time board later).
BEGIN;

-- Grace period and exception threshold per tenant (§8.3); no row = the defaults in code
CREATE TABLE wfm_adherence_settings (
  tenant_id uuid PRIMARY KEY REFERENCES tenants(id),
  grace_sec integer NOT NULL CHECK (grace_sec BETWEEN 0 AND 3600),
  exception_min_sec integer NOT NULL CHECK (exception_min_sec BETWEEN 60 AND 14400),
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- Which Not Ready reason counts as which planned activity (§8.1); a BREAK reason with no row counts as any rest
CREATE TABLE wfm_state_activity_map (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  reason_code text NOT NULL CHECK (char_length(reason_code) BETWEEN 1 AND 64),
  activity_code text NOT NULL CHECK (activity_code ~ '^[A-Z][A-Z0-9_]{1,31}$'),
  CONSTRAINT wfm_state_activity_map_reason_key UNIQUE (tenant_id, reason_code)
);

-- One row per agent, site-local date and site: rewritten whenever the day is computed again
CREATE TABLE wfm_adherence_daily (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  user_id uuid NOT NULL,
  site_id uuid NOT NULL,
  date_local date NOT NULL,
  scheduled_sec integer NOT NULL CHECK (scheduled_sec >= 0),
  adherent_sec integer NOT NULL CHECK (adherent_sec >= 0 AND adherent_sec <= scheduled_sec),
  worked_sec integer NOT NULL CHECK (worked_sec >= 0),
  exception_count integer NOT NULL DEFAULT 0 CHECK (exception_count >= 0),
  computed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, user_id, site_id, date_local),
  CONSTRAINT wfm_adherence_daily_user_fk FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id),
  CONSTRAINT wfm_adherence_daily_site_fk FOREIGN KEY (tenant_id, site_id) REFERENCES sites(tenant_id, id)
);
CREATE INDEX wfm_adherence_daily_date_idx ON wfm_adherence_daily (tenant_id, date_local);

-- Stretches out of adherence longer than the threshold, for the person and their Supervisor to look at
CREATE TABLE wfm_adherence_exceptions (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  user_id uuid NOT NULL,
  site_id uuid NOT NULL,
  date_local date NOT NULL,
  start_utc timestamptz NOT NULL,
  end_utc timestamptz NOT NULL,
  expected_activity text NOT NULL,
  actual_state text,
  CONSTRAINT wfm_adherence_exceptions_range CHECK (end_utc > start_utc),
  CONSTRAINT wfm_adherence_exceptions_day_fk FOREIGN KEY (tenant_id, user_id, site_id, date_local)
    REFERENCES wfm_adherence_daily(tenant_id, user_id, site_id, date_local) ON DELETE CASCADE
);
CREATE INDEX wfm_adherence_exceptions_day_idx
  ON wfm_adherence_exceptions (tenant_id, user_id, date_local, start_utc);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'wfm_adherence_settings', 'wfm_state_activity_map', 'wfm_adherence_daily', 'wfm_adherence_exceptions'
  ]
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid) WITH CHECK (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid)',
      t
    );
  END LOOP;
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'dcontact_app') THEN
    GRANT SELECT, INSERT, UPDATE ON wfm_adherence_settings TO dcontact_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON wfm_state_activity_map, wfm_adherence_daily, wfm_adherence_exceptions
      TO dcontact_app;
    REVOKE DELETE ON wfm_adherence_settings FROM dcontact_app;
  END IF;
END $$;

COMMIT;
