-- #1202 WFM W3 round one: planning groups, activity categories and colours, the live adherence board (RTA)
-- and publish history (docs/plans/workforce-management-full.md §5.1, §10; ADR-008 appendix 2026-12-13).
-- Live state lives in Postgres (`wfm_rta_state`), not Redis: nothing new has to run on Solo.
BEGIN;

-- the exclusion constraint on PRIMARY membership below compares uuid columns with gist
CREATE EXTENSION IF NOT EXISTS btree_gist;

-- ───────────────────────────── planning groups (ADR-008 item 8) ─────────────────────────────

-- Agents inside a group are interchangeable for staffing; the group belongs to one site (its wall clock)
CREATE TABLE wfm_planning_groups (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  site_id uuid NOT NULL,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  color text NOT NULL CHECK (color ~ '^#[0-9a-f]{6}$'),
  default_shrinkage_pct integer NOT NULL DEFAULT 0 CHECK (default_shrinkage_pct BETWEEN 0 AND 90),
  chat_concurrency integer NOT NULL DEFAULT 1 CHECK (chat_concurrency BETWEEN 1 AND 20),
  is_active boolean NOT NULL DEFAULT true,
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT wfm_planning_groups_tenant_id_id_key UNIQUE (tenant_id, id),
  CONSTRAINT wfm_planning_groups_tenant_id_name_key UNIQUE (tenant_id, name),
  CONSTRAINT wfm_planning_groups_site_fk FOREIGN KEY (tenant_id, site_id) REFERENCES sites(tenant_id, id)
);

-- A queue belongs to at most one group: the primary key says so
CREATE TABLE wfm_planning_group_queues (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  group_id uuid NOT NULL,
  queue_id uuid NOT NULL,
  PRIMARY KEY (tenant_id, queue_id),
  CONSTRAINT wfm_planning_group_queues_group_fk FOREIGN KEY (tenant_id, group_id)
    REFERENCES wfm_planning_groups(tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT wfm_planning_group_queues_queue_fk FOREIGN KEY (tenant_id, queue_id)
    REFERENCES queues(tenant_id, id)
);
CREATE INDEX wfm_planning_group_queues_group_idx ON wfm_planning_group_queues (tenant_id, group_id);

-- Membership over a period; an agent has one PRIMARY group at any time (the exclusion constraint), any number
-- of SECONDARY ones. `end_date` null = open ended.
CREATE TABLE wfm_planning_group_members (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  group_id uuid NOT NULL,
  user_id uuid NOT NULL,
  role text NOT NULL CHECK (role IN ('PRIMARY', 'SECONDARY')),
  start_date date NOT NULL,
  end_date date,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT wfm_planning_group_members_range CHECK (end_date IS NULL OR end_date >= start_date),
  CONSTRAINT wfm_planning_group_members_once UNIQUE (tenant_id, group_id, user_id, start_date),
  CONSTRAINT wfm_planning_group_members_group_fk FOREIGN KEY (tenant_id, group_id)
    REFERENCES wfm_planning_groups(tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT wfm_planning_group_members_user_fk FOREIGN KEY (tenant_id, user_id)
    REFERENCES users(tenant_id, id),
  CONSTRAINT wfm_planning_group_members_one_primary EXCLUDE USING gist (
    tenant_id WITH =,
    user_id WITH =,
    daterange(start_date, end_date, '[]') WITH &&
  ) WHERE (role = 'PRIMARY')
);
CREATE INDEX wfm_planning_group_members_user_idx ON wfm_planning_group_members (tenant_id, user_id, start_date);

-- Opening hours per weekday (0 = Sunday) in the site's wall clock; a weekday without a row is closed
CREATE TABLE wfm_planning_group_hours (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  group_id uuid NOT NULL,
  weekday integer NOT NULL CHECK (weekday BETWEEN 0 AND 6),
  open_local text NOT NULL CHECK (open_local ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  close_local text NOT NULL CHECK (close_local ~ '^(([01][0-9]|2[0-3]):[0-5][0-9]|24:00)$'),
  PRIMARY KEY (tenant_id, group_id, weekday),
  CONSTRAINT wfm_planning_group_hours_order CHECK (close_local > open_local),
  CONSTRAINT wfm_planning_group_hours_group_fk FOREIGN KEY (tenant_id, group_id)
    REFERENCES wfm_planning_groups(tenant_id, id) ON DELETE CASCADE
);

-- ───────────────────────────── activity categories and colours ─────────────────────────────

-- The category decides how staffing counts an activity and how the board colours it; the built-in set keeps
-- its category and colour in code (apps/wfm wfm-rules), a tenant's own types carry theirs here.
ALTER TABLE wfm_activity_types
  ADD COLUMN category text NOT NULL DEFAULT 'NON_PRODUCTIVE'
    CHECK (category IN ('PRODUCTIVE', 'NON_PRODUCTIVE', 'BREAK', 'MEAL', 'OUT_OF_OFFICE', 'EXCEPTION')),
  ADD COLUMN color text CHECK (color ~ '^#[0-9a-f]{6}$'),
  ADD COLUMN counts_adherence boolean NOT NULL DEFAULT true,
  ADD COLUMN agent_editable boolean NOT NULL DEFAULT false,
  ADD COLUMN payroll_code text CHECK (char_length(payroll_code) BETWEEN 1 AND 32),
  ADD COLUMN version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  ADD COLUMN updated_at timestamptz NOT NULL DEFAULT clock_timestamp();
UPDATE wfm_activity_types SET category = 'PRODUCTIVE' WHERE is_productive;

-- ───────────────────────────── adherence settings and exceptions (W3) ─────────────────────────────

-- When the board raises an alert, and the colour thresholds every screen shows next to the number (§8)
ALTER TABLE wfm_adherence_settings
  ADD COLUMN alert_sec integer NOT NULL DEFAULT 600 CHECK (alert_sec BETWEEN 60 AND 14400),
  ADD COLUMN good_pct integer NOT NULL DEFAULT 90 CHECK (good_pct BETWEEN 1 AND 100),
  ADD COLUMN fair_pct integer NOT NULL DEFAULT 80 CHECK (fair_pct BETWEEN 0 AND 100),
  ADD COLUMN daily_target_pct integer NOT NULL DEFAULT 90 CHECK (daily_target_pct BETWEEN 1 AND 100),
  ADD CONSTRAINT wfm_adherence_settings_thresholds CHECK (fair_pct < good_pct);

-- An exception now has a life of its own: the Supervisor excuses it (an outage, a meeting that was not on
-- the schedule) or confirms it, and an excused span is no longer out of adherence anywhere. A Supervisor can
-- also record one by hand for today, before the day is computed, so the row no longer hangs off the daily row.
ALTER TABLE wfm_adherence_exceptions
  DROP CONSTRAINT wfm_adherence_exceptions_day_fk,
  ADD COLUMN status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'EXCUSED', 'CONFIRMED')),
  ADD COLUMN source text NOT NULL DEFAULT 'COMPUTED' CHECK (source IN ('COMPUTED', 'MANUAL')),
  ADD COLUMN reason text CHECK (char_length(reason) BETWEEN 1 AND 200),
  ADD COLUMN decided_by_user_id uuid,
  ADD COLUMN decided_at timestamptz,
  ADD CONSTRAINT wfm_adherence_exceptions_decision CHECK (
    (status = 'OPEN' AND decided_by_user_id IS NULL AND decided_at IS NULL)
    OR (status <> 'OPEN' AND decided_by_user_id IS NOT NULL AND decided_at IS NOT NULL)
  ),
  ADD CONSTRAINT wfm_adherence_exceptions_user_fk FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id),
  ADD CONSTRAINT wfm_adherence_exceptions_site_fk FOREIGN KEY (tenant_id, site_id) REFERENCES sites(tenant_id, id),
  ADD CONSTRAINT wfm_adherence_exceptions_decider_fk FOREIGN KEY (tenant_id, decided_by_user_id)
    REFERENCES users(tenant_id, id),
  -- a recomputed day finds the row of a stretch again by where it starts
  ADD CONSTRAINT wfm_adherence_exceptions_start_key UNIQUE (tenant_id, user_id, start_utc);
CREATE INDEX wfm_adherence_exceptions_status_idx ON wfm_adherence_exceptions (tenant_id, status, date_local);

-- ───────────────────────────── live board (RTA) ─────────────────────────────

-- One row per agent, rewritten by the WFM service every tick: what they are doing, what the schedule says,
-- since when they have been out of adherence, and today's seconds so far (the same formula as the daily rows)
CREATE TABLE wfm_rta_state (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  user_id uuid NOT NULL,
  state text CHECK (state IN ('OFFLINE', 'AVAILABLE', 'RESERVED', 'BUSY', 'ACW', 'BREAK')),
  state_since timestamptz,
  reason_code text,
  site_id uuid,
  date_local date,
  shift_start_utc timestamptz,
  shift_end_utc timestamptz,
  scheduled_activity text,
  in_adherence boolean NOT NULL,
  out_since timestamptz,
  scheduled_sec_today integer NOT NULL DEFAULT 0 CHECK (scheduled_sec_today >= 0),
  adherent_sec_today integer NOT NULL DEFAULT 0 CHECK (adherent_sec_today >= 0),
  computed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, user_id),
  CONSTRAINT wfm_rta_state_user_fk FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id),
  CONSTRAINT wfm_rta_state_site_fk FOREIGN KEY (tenant_id, site_id) REFERENCES sites(tenant_id, id),
  CONSTRAINT wfm_rta_state_out CHECK (in_adherence = (out_since IS NULL))
);
CREATE INDEX wfm_rta_state_out_idx ON wfm_rta_state (tenant_id, in_adherence, out_since);

-- One alert per stretch out of adherence that passed alert_sec (the key makes "once" true at the database)
CREATE TABLE wfm_rta_alerts (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  user_id uuid NOT NULL,
  out_since timestamptz NOT NULL,
  alerted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expected_activity text NOT NULL,
  actual_state text,
  acknowledged_by_user_id uuid,
  acknowledged_at timestamptz,
  CONSTRAINT wfm_rta_alerts_once UNIQUE (tenant_id, user_id, out_since),
  CONSTRAINT wfm_rta_alerts_user_fk FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id),
  CONSTRAINT wfm_rta_alerts_ack_fk FOREIGN KEY (tenant_id, acknowledged_by_user_id) REFERENCES users(tenant_id, id),
  CONSTRAINT wfm_rta_alerts_ack CHECK ((acknowledged_by_user_id IS NULL) = (acknowledged_at IS NULL))
);
CREATE INDEX wfm_rta_alerts_open_idx ON wfm_rta_alerts (tenant_id, acknowledged_at, alerted_at DESC);

-- ───────────────────────────── publish history ─────────────────────────────

-- Who published which version of a schedule, how many shifts it had and how many changed from the last publish
CREATE TABLE wfm_publish_history (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  schedule_id uuid NOT NULL,
  version integer NOT NULL CHECK (version >= 1),
  published_by_user_id uuid NOT NULL,
  published_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  shift_count integer NOT NULL CHECK (shift_count >= 0),
  changed_count integer NOT NULL CHECK (changed_count >= 0),
  CONSTRAINT wfm_publish_history_schedule_fk FOREIGN KEY (tenant_id, schedule_id)
    REFERENCES wfm_schedules(tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT wfm_publish_history_user_fk FOREIGN KEY (tenant_id, published_by_user_id) REFERENCES users(tenant_id, id)
);
CREATE INDEX wfm_publish_history_schedule_idx ON wfm_publish_history (tenant_id, schedule_id, published_at DESC);

-- ───────────────────────────── RLS and the application role ─────────────────────────────

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'wfm_planning_groups', 'wfm_planning_group_queues', 'wfm_planning_group_members', 'wfm_planning_group_hours',
    'wfm_rta_state', 'wfm_rta_alerts', 'wfm_publish_history'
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
    -- a group is switched off, never deleted; its queues, members and hours come and go
    GRANT SELECT, INSERT, UPDATE ON wfm_planning_groups TO dcontact_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON wfm_planning_group_queues, wfm_planning_group_members,
      wfm_planning_group_hours, wfm_rta_state TO dcontact_app;
    -- alerts are acknowledged, never deleted; publish history is append-only
    GRANT SELECT, INSERT, UPDATE ON wfm_rta_alerts TO dcontact_app;
    GRANT SELECT, INSERT ON wfm_publish_history TO dcontact_app;
  END IF;
END $$;

COMMIT;
