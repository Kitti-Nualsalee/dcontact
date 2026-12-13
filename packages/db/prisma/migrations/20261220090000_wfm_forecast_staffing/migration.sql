-- #1222 WFM W4 round one: interval statistics, history imports, special days, forecasts and staffing
-- requirements (docs/plans/workforce-management-full.md §5.1, §6.2, §8; docs/workforce-management.md §4–§6).
-- Forecasts read `wfm_interval_stats` only, never `interactions` (ADR-008 item 6); the channel is data, and its
-- class (immediate, concurrent, deferrable) picks the staffing formula (ADR-008 item 7).
BEGIN;

-- ───────────────────────────── interval statistics ─────────────────────────────

-- One history import (one CSV chunk) for a planning group: who, how many rows, and the first rows that failed
CREATE TABLE wfm_history_imports (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  group_id uuid NOT NULL,
  uploaded_by_user_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  status text NOT NULL CHECK (status IN ('COMPLETED', 'REJECTED')),
  row_count integer NOT NULL CHECK (row_count >= 0),
  accepted_count integer NOT NULL CHECK (accepted_count >= 0),
  -- rows for an interval the system already measured itself (ACTUAL wins)
  skipped_count integer NOT NULL CHECK (skipped_count >= 0),
  error_count integer NOT NULL CHECK (error_count >= 0),
  -- at most the first 50: [{ line, field, code }] — never the row's content
  errors jsonb NOT NULL DEFAULT '[]'::jsonb,
  first_interval timestamptz,
  last_interval timestamptz,
  CONSTRAINT wfm_history_imports_tenant_id_id_key UNIQUE (tenant_id, id),
  CONSTRAINT wfm_history_imports_counts CHECK (accepted_count + skipped_count + error_count <= row_count),
  CONSTRAINT wfm_history_imports_group_fk FOREIGN KEY (tenant_id, group_id)
    REFERENCES wfm_planning_groups(tenant_id, id),
  CONSTRAINT wfm_history_imports_user_fk FOREIGN KEY (tenant_id, uploaded_by_user_id) REFERENCES users(tenant_id, id)
);
CREATE INDEX wfm_history_imports_group_idx ON wfm_history_imports (tenant_id, group_id, created_at DESC);

-- What happened in each 15 minutes, per planning group and channel. ACTUAL rows are rolled up by the WFM service
-- from the work of the group's queues and replace whatever was there; IMPORT rows come from a history file and
-- never overwrite an ACTUAL one. The table is small: 96 rows per group, channel and day.
CREATE TABLE wfm_interval_stats (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  group_id uuid NOT NULL,
  channel text NOT NULL CHECK (channel IN ('VOICE', 'WEBCHAT', 'LINE', 'FACEBOOK', 'WHATSAPP', 'EMAIL')),
  interval_start timestamptz NOT NULL CHECK (extract(epoch FROM interval_start)::bigint % 900 = 0),
  offered integer NOT NULL CHECK (offered >= 0),
  handled integer NOT NULL CHECK (handled >= 0),
  abandoned integer NOT NULL CHECK (abandoned >= 0),
  answered_in_sl integer NOT NULL DEFAULT 0 CHECK (answered_in_sl >= 0),
  aht_sec integer NOT NULL DEFAULT 0 CHECK (aht_sec BETWEEN 0 AND 86400),
  acw_sec integer NOT NULL DEFAULT 0 CHECK (acw_sec BETWEEN 0 AND 86400),
  concurrency_avg numeric(5, 2) CHECK (concurrency_avg >= 0),
  source text NOT NULL CHECK (source IN ('ACTUAL', 'IMPORT')),
  import_id uuid,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, group_id, channel, interval_start),
  CONSTRAINT wfm_interval_stats_counts CHECK (handled + abandoned <= offered AND answered_in_sl <= handled),
  CONSTRAINT wfm_interval_stats_import CHECK ((source = 'IMPORT') = (import_id IS NOT NULL)),
  CONSTRAINT wfm_interval_stats_group_fk FOREIGN KEY (tenant_id, group_id)
    REFERENCES wfm_planning_groups(tenant_id, id),
  CONSTRAINT wfm_interval_stats_import_fk FOREIGN KEY (tenant_id, import_id)
    REFERENCES wfm_history_imports(tenant_id, id)
);
CREATE INDEX wfm_interval_stats_group_time_idx ON wfm_interval_stats (tenant_id, group_id, interval_start);

-- When the service last rolled a queue's work up. Null = never: the group's next rollup reaches 13 weeks back.
-- `setQueues` rewrites the rows of a group, so a change of queues backfills the whole group again.
ALTER TABLE wfm_planning_group_queues ADD COLUMN rolled_up_at timestamptz;

-- ───────────────────────────── special days ─────────────────────────────

-- A day that does not look like the others (a holiday, a campaign): its history is left out of the averages and
-- its forecast is scaled. `group_id` null = every group of the tenant, on each group's own wall clock.
CREATE TABLE wfm_special_days (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  group_id uuid,
  date_local date NOT NULL,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  volume_factor numeric(5, 2) NOT NULL DEFAULT 1 CHECK (volume_factor BETWEEN 0 AND 10),
  aht_factor numeric(5, 2) NOT NULL DEFAULT 1 CHECK (aht_factor BETWEEN 0.1 AND 5),
  exclude_from_history boolean NOT NULL DEFAULT true,
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT wfm_special_days_group_fk FOREIGN KEY (tenant_id, group_id)
    REFERENCES wfm_planning_groups(tenant_id, id) ON DELETE CASCADE
);
-- one entry per day for a group, and one for "every group"
CREATE UNIQUE INDEX wfm_special_days_once ON wfm_special_days (
  tenant_id, COALESCE(group_id, '00000000-0000-0000-0000-000000000000'::uuid), date_local
);

-- ───────────────────────────── forecasts ─────────────────────────────

-- Targets a planner reuses, never deleted (service level, occupancy ceiling, shrinkage, chat and deferrable assumptions)
CREATE TABLE wfm_forecast_profiles (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  sl_target_pct integer NOT NULL DEFAULT 80 CHECK (sl_target_pct BETWEEN 1 AND 100),
  sl_threshold_sec integer NOT NULL DEFAULT 20 CHECK (sl_threshold_sec BETWEEN 1 AND 3600),
  max_occupancy_pct integer NOT NULL DEFAULT 85 CHECK (max_occupancy_pct BETWEEN 50 AND 100),
  shrinkage_pct integer NOT NULL DEFAULT 30 CHECK (shrinkage_pct BETWEEN 0 AND 90),
  -- null = the planning group's chat concurrency
  chat_concurrency integer CHECK (chat_concurrency BETWEEN 1 AND 20),
  -- how much slower each extra chat at the same time makes every chat (α in §6.2, in percent)
  chat_slowdown_pct integer NOT NULL DEFAULT 20 CHECK (chat_slowdown_pct BETWEEN 0 AND 100),
  deferrable_sla_hours integer NOT NULL DEFAULT 24 CHECK (deferrable_sla_hours BETWEEN 1 AND 168),
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT wfm_forecast_profiles_tenant_id_name_key UNIQUE (tenant_id, name)
);

-- A forecast of one planning group for 1–4 weeks from a start date (site wall clock). The targets are copied
-- from a profile when it is created so a later profile change does not move a forecast in use.
CREATE TABLE wfm_forecasts (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  group_id uuid NOT NULL,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  start_date date NOT NULL,
  weeks integer NOT NULL CHECK (weeks BETWEEN 1 AND 4),
  end_date date NOT NULL,
  channels text[] NOT NULL CHECK (cardinality(channels) BETWEEN 1 AND 6),
  history_weeks integer NOT NULL DEFAULT 8 CHECK (history_weeks BETWEEN 4 AND 13),
  -- what the last run found: the days of usable history behind it (0 = nothing, fill it by hand or import)
  history_days integer NOT NULL DEFAULT 0 CHECK (history_days >= 0),
  status text NOT NULL DEFAULT 'DRAFT'
    CHECK (status IN ('DRAFT', 'RUNNING', 'READY', 'IN_USE', 'ARCHIVED', 'FAILED')),
  sl_target_pct integer NOT NULL CHECK (sl_target_pct BETWEEN 1 AND 100),
  sl_threshold_sec integer NOT NULL CHECK (sl_threshold_sec BETWEEN 1 AND 3600),
  max_occupancy_pct integer NOT NULL CHECK (max_occupancy_pct BETWEEN 50 AND 100),
  shrinkage_pct integer NOT NULL CHECK (shrinkage_pct BETWEEN 0 AND 90),
  chat_concurrency integer NOT NULL CHECK (chat_concurrency BETWEEN 1 AND 20),
  chat_slowdown_pct integer NOT NULL CHECK (chat_slowdown_pct BETWEEN 0 AND 100),
  deferrable_sla_hours integer NOT NULL CHECK (deferrable_sla_hours BETWEEN 1 AND 168),
  profile_id uuid,
  created_by_user_id uuid NOT NULL,
  last_run_at timestamptz,
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT wfm_forecasts_tenant_id_id_key UNIQUE (tenant_id, id),
  CONSTRAINT wfm_forecasts_range CHECK (end_date = start_date + (weeks * 7 - 1)),
  CONSTRAINT wfm_forecasts_group_fk FOREIGN KEY (tenant_id, group_id) REFERENCES wfm_planning_groups(tenant_id, id),
  CONSTRAINT wfm_forecasts_user_fk FOREIGN KEY (tenant_id, created_by_user_id) REFERENCES users(tenant_id, id)
);
CREATE INDEX wfm_forecasts_group_idx ON wfm_forecasts (tenant_id, group_id, start_date DESC);

-- Volume and AHT per 15 minutes. `model_*` keep what the model said before a planner changed the value, so an
-- edit can be undone and accuracy reported against both.
CREATE TABLE wfm_forecast_intervals (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  forecast_id uuid NOT NULL,
  channel text NOT NULL CHECK (channel IN ('VOICE', 'WEBCHAT', 'LINE', 'FACEBOOK', 'WHATSAPP', 'EMAIL')),
  interval_start timestamptz NOT NULL CHECK (extract(epoch FROM interval_start)::bigint % 900 = 0),
  date_local date NOT NULL,
  volume numeric(10, 2) NOT NULL CHECK (volume >= 0),
  aht_sec integer NOT NULL CHECK (aht_sec BETWEEN 0 AND 86400),
  source text NOT NULL CHECK (source IN ('MODEL', 'MANUAL', 'IMPORT')),
  model_volume numeric(10, 2) CHECK (model_volume >= 0),
  model_aht_sec integer CHECK (model_aht_sec BETWEEN 0 AND 86400),
  PRIMARY KEY (tenant_id, forecast_id, channel, interval_start),
  CONSTRAINT wfm_forecast_intervals_forecast_fk FOREIGN KEY (tenant_id, forecast_id)
    REFERENCES wfm_forecasts(tenant_id, id) ON DELETE CASCADE
);

-- People needed per 15 minutes, rewritten with the intervals: on the floor (Erlang or the backlog formula) and to
-- schedule (÷ (1 − shrinkage)), with what that staffing is expected to deliver
CREATE TABLE wfm_staffing_requirements (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  forecast_id uuid NOT NULL,
  channel text NOT NULL CHECK (channel IN ('VOICE', 'WEBCHAT', 'LINE', 'FACEBOOK', 'WHATSAPP', 'EMAIL')),
  interval_start timestamptz NOT NULL CHECK (extract(epoch FROM interval_start)::bigint % 900 = 0),
  workload_erlangs numeric(10, 3) NOT NULL CHECK (workload_erlangs >= 0),
  on_floor integer NOT NULL CHECK (on_floor >= 0),
  scheduled integer NOT NULL CHECK (scheduled >= on_floor),
  expected_sl_pct numeric(5, 2) CHECK (expected_sl_pct BETWEEN 0 AND 100),
  expected_asa_sec numeric(10, 2) CHECK (expected_asa_sec >= 0),
  occupancy_pct numeric(5, 2) CHECK (occupancy_pct BETWEEN 0 AND 100),
  PRIMARY KEY (tenant_id, forecast_id, channel, interval_start),
  CONSTRAINT wfm_staffing_requirements_forecast_fk FOREIGN KEY (tenant_id, forecast_id)
    REFERENCES wfm_forecasts(tenant_id, id) ON DELETE CASCADE
);

-- ───────────────────────────── RLS and the application role ─────────────────────────────

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'wfm_history_imports', 'wfm_interval_stats', 'wfm_special_days', 'wfm_forecast_profiles', 'wfm_forecasts',
    'wfm_forecast_intervals', 'wfm_staffing_requirements'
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
    -- an import is a record of what was loaded: never changed or deleted
    GRANT SELECT, INSERT ON wfm_history_imports TO dcontact_app;
    -- statistics are upserted by the service and by imports; nothing deletes them in round one
    GRANT SELECT, INSERT, UPDATE ON wfm_interval_stats TO dcontact_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON wfm_special_days, wfm_forecast_intervals,
      wfm_staffing_requirements TO dcontact_app;
    -- profiles are kept and forecasts archived; neither is deleted
    GRANT SELECT, INSERT, UPDATE ON wfm_forecast_profiles, wfm_forecasts TO dcontact_app;
  END IF;
END $$;

COMMIT;
