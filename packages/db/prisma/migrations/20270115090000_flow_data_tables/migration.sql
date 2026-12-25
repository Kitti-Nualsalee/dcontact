-- #1372 6f: data tables a tenant keeps for its flows to look up by a key (a LOOKUP step).
-- A table is small (at most 1000 rows of 10 columns), so it is kept as one row: the hosts load it whole.
CREATE TABLE flow_data_tables (
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  -- [{key, label?, type}] besides the key column
  columns jsonb NOT NULL DEFAULT '[]'::jsonb,
  -- [[key, value...]] in the order of columns; the key as the Admin wrote it
  rows jsonb NOT NULL DEFAULT '[]'::jsonb,
  row_count integer NOT NULL DEFAULT 0,
  revision integer NOT NULL DEFAULT 1,
  created_by_user_id uuid NOT NULL,
  updated_by_user_id uuid NOT NULL,
  created_at timestamptz(3) NOT NULL DEFAULT now(),
  updated_at timestamptz(3) NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT flow_data_tables_name_check CHECK (char_length(btrim(name)) BETWEEN 1 AND 80),
  CONSTRAINT flow_data_tables_description_check CHECK (char_length(description) <= 500),
  CONSTRAINT flow_data_tables_columns_check CHECK (
    jsonb_typeof(columns) = 'array' AND jsonb_array_length(columns) <= 10),
  CONSTRAINT flow_data_tables_rows_check CHECK (
    jsonb_typeof(rows) = 'array' AND jsonb_array_length(rows) = row_count AND row_count <= 1000)
);
CREATE UNIQUE INDEX flow_data_tables_name_key ON flow_data_tables(tenant_id, lower(btrim(name)));

-- Who changed a table. The rows themselves are not kept here, only how many there were.
CREATE TABLE flow_data_table_audit_events (
  id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  table_id uuid NOT NULL,
  actor_user_id uuid NOT NULL,
  action text NOT NULL,
  before jsonb,
  after jsonb,
  correlation_id text NOT NULL,
  occurred_at timestamptz(3) NOT NULL DEFAULT now(),
  CONSTRAINT flow_data_table_audit_events_action_check CHECK (action IN ('CREATED', 'UPDATED', 'DELETED'))
);
CREATE INDEX flow_data_table_audit_events_tenant_idx
  ON flow_data_table_audit_events(tenant_id, occurred_at DESC);

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['flow_data_tables', 'flow_data_table_audit_events'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid) WITH CHECK (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid)',
      t);
  END LOOP;
END $$;

DO $$ BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'dcontact_app') THEN
    -- a table no flow uses may be deleted; the API checks that under a lock
    GRANT SELECT, INSERT, UPDATE, DELETE ON flow_data_tables TO dcontact_app;
    GRANT SELECT, INSERT ON flow_data_table_audit_events TO dcontact_app;
  END IF;
END $$;
