-- #1073 WFM W1, round one: sites, labor rules, shift templates, hand-made schedules and published shifts
-- (ADR-008). Templates and draft assignments hold the site's wall clock only; UTC instants exist only in
-- wfm_shift_instances / wfm_shift_segments, written when a schedule is published.
BEGIN;

CREATE TABLE wfm_labor_rule_sets (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  rules jsonb NOT NULL CHECK (jsonb_typeof(rules) = 'object'),
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT wfm_labor_rule_sets_tenant_id_id_key UNIQUE (tenant_id, id),
  CONSTRAINT wfm_labor_rule_sets_tenant_id_name_key UNIQUE (tenant_id, name)
);

-- A site is a kernel entity (ADR-008 item 5): it carries the IANA timezone, never an offset
CREATE TABLE sites (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  timezone text NOT NULL CHECK (char_length(timezone) BETWEEN 1 AND 64 AND timezone !~ '^[+-]'),
  labor_rule_set_id uuid,
  is_active boolean NOT NULL DEFAULT true,
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT sites_tenant_id_id_key UNIQUE (tenant_id, id),
  CONSTRAINT sites_tenant_id_name_key UNIQUE (tenant_id, name),
  CONSTRAINT sites_labor_rule_set_fk FOREIGN KEY (tenant_id, labor_rule_set_id)
    REFERENCES wfm_labor_rule_sets(tenant_id, id)
);

-- Activity types a tenant adds on top of the built-in set (WORK, BREAK, LUNCH, TRAINING, MEETING, OFFLINE)
CREATE TABLE wfm_activity_types (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  code text NOT NULL CHECK (code ~ '^[A-Z][A-Z0-9_]{1,31}$'),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  is_paid boolean NOT NULL,
  is_productive boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT wfm_activity_types_tenant_id_code_key UNIQUE (tenant_id, code)
);

CREATE TABLE wfm_shift_templates (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  site_id uuid NOT NULL,
  code text NOT NULL CHECK (code ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,15}$'),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  start_local text NOT NULL CHECK (start_local ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  duration_min integer NOT NULL CHECK (duration_min BETWEEN 15 AND 1440),
  segments jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(segments) = 'array'),
  is_active boolean NOT NULL DEFAULT true,
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT wfm_shift_templates_tenant_id_id_key UNIQUE (tenant_id, id),
  CONSTRAINT wfm_shift_templates_tenant_site_code_key UNIQUE (tenant_id, site_id, code),
  CONSTRAINT wfm_shift_templates_site_fk FOREIGN KEY (tenant_id, site_id) REFERENCES sites(tenant_id, id)
);

-- A planning period of one site, at most four weeks. `version` moves on every change of the schedule or
-- its assignments; `published_version` is the version agents currently see.
CREATE TABLE wfm_schedules (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  site_id uuid NOT NULL,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  period_start date NOT NULL,
  period_end date NOT NULL,
  status text NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'PUBLISHED')),
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  published_version integer,
  published_at timestamptz,
  published_by_user_id uuid,
  created_by_user_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT wfm_schedules_tenant_id_id_key UNIQUE (tenant_id, id),
  CONSTRAINT wfm_schedules_period CHECK (period_end >= period_start AND period_end - period_start <= 27),
  CONSTRAINT wfm_schedules_published CHECK (
    (status = 'DRAFT' AND published_version IS NULL AND published_at IS NULL AND published_by_user_id IS NULL)
    OR (status = 'PUBLISHED' AND published_version IS NOT NULL AND published_at IS NOT NULL
        AND published_by_user_id IS NOT NULL)
  ),
  CONSTRAINT wfm_schedules_site_fk FOREIGN KEY (tenant_id, site_id) REFERENCES sites(tenant_id, id),
  CONSTRAINT wfm_schedules_creator_fk FOREIGN KEY (tenant_id, created_by_user_id) REFERENCES users(tenant_id, id),
  CONSTRAINT wfm_schedules_publisher_fk FOREIGN KEY (tenant_id, published_by_user_id) REFERENCES users(tenant_id, id)
);
CREATE INDEX wfm_schedules_site_period_idx ON wfm_schedules (tenant_id, site_id, period_start);

-- The working copy of a schedule: one shift per agent per site-local date, wall clock only. The shape of the
-- shift is copied from the template so a later template edit does not move shifts already planned.
CREATE TABLE wfm_shift_assignments (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  schedule_id uuid NOT NULL,
  user_id uuid NOT NULL,
  date_local date NOT NULL,
  template_id uuid,
  template_code text NOT NULL,
  start_local text NOT NULL CHECK (start_local ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  duration_min integer NOT NULL CHECK (duration_min BETWEEN 15 AND 1440),
  segments jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(segments) = 'array'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT wfm_shift_assignments_one_per_day UNIQUE (tenant_id, schedule_id, user_id, date_local),
  CONSTRAINT wfm_shift_assignments_schedule_fk FOREIGN KEY (tenant_id, schedule_id)
    REFERENCES wfm_schedules(tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT wfm_shift_assignments_user_fk FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id),
  CONSTRAINT wfm_shift_assignments_template_fk FOREIGN KEY (tenant_id, template_id)
    REFERENCES wfm_shift_templates(tenant_id, id)
);
CREATE INDEX wfm_shift_assignments_user_idx ON wfm_shift_assignments (tenant_id, user_id, date_local);

-- Published shifts: who works when, as UTC instants plus the site-local date. Rewritten by each publish.
CREATE TABLE wfm_shift_instances (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  schedule_id uuid NOT NULL,
  site_id uuid NOT NULL,
  user_id uuid NOT NULL,
  date_local date NOT NULL,
  start_utc timestamptz NOT NULL,
  end_utc timestamptz NOT NULL,
  template_id uuid,
  template_code text NOT NULL,
  CONSTRAINT wfm_shift_instances_tenant_id_id_key UNIQUE (tenant_id, id),
  CONSTRAINT wfm_shift_instances_range CHECK (end_utc > start_utc),
  CONSTRAINT wfm_shift_instances_schedule_fk FOREIGN KEY (tenant_id, schedule_id)
    REFERENCES wfm_schedules(tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT wfm_shift_instances_site_fk FOREIGN KEY (tenant_id, site_id) REFERENCES sites(tenant_id, id),
  CONSTRAINT wfm_shift_instances_user_fk FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id)
);
CREATE INDEX wfm_shift_instances_user_idx ON wfm_shift_instances (tenant_id, user_id, start_utc);
CREATE INDEX wfm_shift_instances_schedule_idx ON wfm_shift_instances (tenant_id, schedule_id);

CREATE TABLE wfm_shift_segments (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  instance_id uuid NOT NULL,
  activity_code text NOT NULL,
  start_utc timestamptz NOT NULL,
  end_utc timestamptz NOT NULL,
  CONSTRAINT wfm_shift_segments_range CHECK (end_utc > start_utc),
  CONSTRAINT wfm_shift_segments_instance_fk FOREIGN KEY (tenant_id, instance_id)
    REFERENCES wfm_shift_instances(tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX wfm_shift_segments_instance_idx ON wfm_shift_segments (tenant_id, instance_id, start_utc);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'wfm_labor_rule_sets', 'sites', 'wfm_activity_types', 'wfm_shift_templates', 'wfm_schedules',
    'wfm_shift_assignments', 'wfm_shift_instances', 'wfm_shift_segments'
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
    GRANT SELECT, INSERT, UPDATE ON wfm_labor_rule_sets, sites, wfm_activity_types, wfm_shift_templates,
      wfm_schedules TO dcontact_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON wfm_shift_assignments, wfm_shift_instances, wfm_shift_segments
      TO dcontact_app;
  END IF;
END $$;

COMMIT;
