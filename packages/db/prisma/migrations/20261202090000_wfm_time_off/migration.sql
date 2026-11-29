-- #1080 WFM W2 round one: time off. Agents ask, their team's Supervisor or an Admin decides. An approved request
-- is a hard rule for scheduling: a shift on it is reported and blocks publishing (docs/workforce-management.md §10).
-- Dates and times are the agent's wall clock; they are read in each site's time zone when a schedule is checked.
BEGIN;

-- Types a tenant adds on top of the built-in set (ANNUAL, SICK, PERSONAL, UNPAID); no quota in round one
CREATE TABLE wfm_time_off_types (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  code text NOT NULL CHECK (code ~ '^[A-Z][A-Z0-9_]{1,31}$'),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  is_paid boolean NOT NULL,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT wfm_time_off_types_tenant_id_code_key UNIQUE (tenant_id, code)
);

CREATE TABLE wfm_time_off_requests (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  user_id uuid NOT NULL,
  type_code text NOT NULL CHECK (type_code ~ '^[A-Z][A-Z0-9_]{1,31}$'),
  start_date date NOT NULL,
  end_date date NOT NULL,
  -- both set: part of a single day, wall clock
  start_local text CHECK (start_local ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  end_local text CHECK (end_local ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  note text CHECK (note IS NULL OR char_length(note) <= 500),
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED')),
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  decided_by_user_id uuid,
  decided_at timestamptz,
  decision_note text CHECK (decision_note IS NULL OR char_length(decision_note) <= 500),
  cancelled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT wfm_time_off_requests_tenant_id_id_key UNIQUE (tenant_id, id),
  CONSTRAINT wfm_time_off_requests_range CHECK (end_date >= start_date AND end_date - start_date <= 60),
  CONSTRAINT wfm_time_off_requests_partial CHECK (
    (start_local IS NULL AND end_local IS NULL)
    OR (start_local IS NOT NULL AND end_local IS NOT NULL AND start_date = end_date AND end_local > start_local)
  ),
  -- a decision keeps who decided even after the requester cancels an approved request
  CONSTRAINT wfm_time_off_requests_decided CHECK (
    status NOT IN ('APPROVED', 'REJECTED') OR (decided_at IS NOT NULL AND decided_by_user_id IS NOT NULL)
  ),
  CONSTRAINT wfm_time_off_requests_pending CHECK (
    status <> 'PENDING' OR (decided_at IS NULL AND decided_by_user_id IS NULL)
  ),
  CONSTRAINT wfm_time_off_requests_cancelled CHECK ((status = 'CANCELLED') = (cancelled_at IS NOT NULL)),
  CONSTRAINT wfm_time_off_requests_user_fk FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id),
  CONSTRAINT wfm_time_off_requests_decider_fk FOREIGN KEY (tenant_id, decided_by_user_id)
    REFERENCES users(tenant_id, id)
);
CREATE INDEX wfm_time_off_requests_user_idx ON wfm_time_off_requests (tenant_id, user_id, start_date);
CREATE INDEX wfm_time_off_requests_status_idx ON wfm_time_off_requests (tenant_id, status, start_date);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['wfm_time_off_types', 'wfm_time_off_requests']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid) WITH CHECK (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid)',
      t
    );
  END LOOP;
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'dcontact_app') THEN
    GRANT SELECT, INSERT, UPDATE ON wfm_time_off_types, wfm_time_off_requests TO dcontact_app;
    REVOKE DELETE ON wfm_time_off_types, wfm_time_off_requests FROM dcontact_app;
  END IF;
END $$;

COMMIT;
