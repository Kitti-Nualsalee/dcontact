-- #1214 (AM1): closures of business hours and an audit of every change to a schedule or a closure set.
-- A schedule that has no closure set behaves as before; nothing here changes an existing tenant.

CREATE TABLE business_closure_sets (
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  name text NOT NULL,
  created_at timestamptz(3) NOT NULL DEFAULT now(),
  updated_at timestamptz(3) NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT business_closure_sets_name_check CHECK (char_length(btrim(name)) BETWEEN 1 AND 80)
);
CREATE UNIQUE INDEX business_closure_sets_name_key ON business_closure_sets(tenant_id, lower(btrim(name)));

-- One closure, in the local time of the schedule that reads it.
-- Without times it closes whole business days start_date..end_date; with times it closes the local
-- interval from start_date start_time up to end_date end_time.
CREATE TABLE business_closures (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  set_id uuid NOT NULL,
  name text NOT NULL,
  start_date date NOT NULL,
  end_date date NOT NULL,
  start_time text,
  end_time text,
  recurs_yearly boolean NOT NULL DEFAULT false,
  created_at timestamptz(3) NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, set_id) REFERENCES business_closure_sets(tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT business_closures_name_check CHECK (char_length(btrim(name)) BETWEEN 1 AND 80),
  CONSTRAINT business_closures_dates_check CHECK (end_date >= start_date),
  -- a yearly closure is read by month and day only, so it must be shorter than a year
  CONSTRAINT business_closures_yearly_check CHECK (
    NOT recurs_yearly OR end_date < (start_date + interval '1 year')::date),
  CONSTRAINT business_closures_times_check CHECK (
    (start_time IS NULL AND end_time IS NULL)
    OR (
      -- both times or neither: a NULL on one side would otherwise let the check pass
      start_time IS NOT NULL AND end_time IS NOT NULL
      AND start_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
      AND end_time ~ '^(([01][0-9]|2[0-3]):[0-5][0-9]|24:00)$'
      AND (end_date > start_date OR end_time > start_time)))
);
CREATE INDEX business_closures_set_idx ON business_closures(tenant_id, set_id, start_date);

ALTER TABLE business_hours ADD COLUMN closure_set_id uuid;
ALTER TABLE business_hours ADD CONSTRAINT business_hours_closure_set_fkey
  FOREIGN KEY (tenant_id, closure_set_id) REFERENCES business_closure_sets(tenant_id, id) ON DELETE RESTRICT;
CREATE INDEX business_hours_closure_set_idx ON business_hours(tenant_id, closure_set_id);

CREATE TABLE business_hours_audit_events (
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  actor_user_id uuid NOT NULL,
  action text NOT NULL,
  target_type text NOT NULL,
  target_id uuid NOT NULL,
  before jsonb,
  after jsonb,
  correlation_id text NOT NULL,
  occurred_at timestamptz(3) NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT business_hours_audit_events_action_check CHECK (action IN (
    'SCHEDULE_CREATED', 'SCHEDULE_UPDATED', 'SCHEDULE_DELETED',
    'CLOSURE_SET_CREATED', 'CLOSURE_SET_UPDATED', 'CLOSURE_SET_DELETED')),
  CONSTRAINT business_hours_audit_events_target_check CHECK (target_type IN ('SCHEDULE', 'CLOSURE_SET'))
);
CREATE INDEX business_hours_audit_events_tenant_idx
  ON business_hours_audit_events(tenant_id, occurred_at DESC);

-- Row level security: forced, and an unset tenant sees nothing.
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['business_closure_sets', 'business_closures', 'business_hours_audit_events'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid) WITH CHECK (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid)',
      t);
  END LOOP;
END $$;

DO $$ BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'dcontact_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON business_closure_sets, business_closures TO dcontact_app;
    -- the audit is append-only
    GRANT SELECT, INSERT ON business_hours_audit_events TO dcontact_app;
  END IF;
END $$;
