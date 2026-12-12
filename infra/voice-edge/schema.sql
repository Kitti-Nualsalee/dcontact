-- voice edge database that Kamailio reads (ADR-038)
-- separate from the app database (Prisma) because Kamailio reads across all tenants and bypasses the app RLS
-- in this round the operator enters data with SQL; a management page in Platform Console is later work
-- run as the database owner: psql -v ON_ERROR_STOP=1 -d <voice edge db> -f schema.sql
-- the read-only Kamailio role is created with grant-kamailio.sql

CREATE TABLE IF NOT EXISTS tenant_edge (
  tenant_domain text PRIMARY KEY CHECK (tenant_domain ~ '^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$'),
  max_channels integer NOT NULL CHECK (max_channels > 0),
  enabled boolean NOT NULL DEFAULT true
);
COMMENT ON TABLE tenant_edge IS 'tenant ที่ Kamailio รับสาย ระบุด้วย SIP domain เดียวกับ Tenant.sipDomain ของแอป'; -- allow-thai: persisted catalog comment

CREATE TABLE IF NOT EXISTS trunk (
  id text PRIMARY KEY CHECK (id ~ '^[a-z0-9-]{1,64}$'),
  name text NOT NULL,
  -- NULL = our shared trunk used by several tenants; a value = that tenant's trunk only
  tenant_domain text REFERENCES tenant_edge (tenant_domain),
  source_ip inet NOT NULL UNIQUE,
  host text NOT NULL CHECK (host ~ '^[A-Za-z0-9.:-]{1,253}$'),
  port integer NOT NULL DEFAULT 5060 CHECK (port BETWEEN 1 AND 65535),
  transport text NOT NULL DEFAULT 'udp' CHECK (transport IN ('udp', 'tcp')),
  enabled boolean NOT NULL DEFAULT true
);
COMMENT ON COLUMN trunk.source_ip IS 'IP ต้นทางของสายเข้า ใช้ระบุ trunk'; -- allow-thai: persisted catalog comment
COMMENT ON COLUMN trunk.host IS 'ปลายทางของสายออก'; -- allow-thai: persisted catalog comment

CREATE TABLE IF NOT EXISTS number (
  e164 text PRIMARY KEY CHECK (e164 ~ '^\+?[0-9]{3,20}$'),
  tenant_domain text NOT NULL REFERENCES tenant_edge (tenant_domain),
  trunk_id text NOT NULL REFERENCES trunk (id),
  -- an internal DID that FreeSWITCH parks for the Router (context pstn accepts 2000 direct queue and 2001 IVR)
  -- #1112: 3000-3999 is a Phone number; Telephony rings the user of that code in the app's phone_inbound_routes
  route_to text NOT NULL CHECK (route_to ~ '^[0-9]{3,10}$'),
  enabled boolean NOT NULL DEFAULT true
);
CREATE INDEX IF NOT EXISTS number_tenant_idx ON number (tenant_domain);

-- a number on a tenant's trunk must belong to the tenant that owns the trunk
CREATE OR REPLACE FUNCTION number_matches_trunk_tenant() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  owner text;
BEGIN
  -- FOR SHARE waits for (and then sees) a concurrent owner change of the trunk, so two writers cannot
  -- together bind a number to a trunk of another tenant (#1194 review)
  SELECT tenant_domain INTO owner FROM trunk WHERE id = NEW.trunk_id FOR SHARE;
  IF owner IS NOT NULL AND owner <> NEW.tenant_domain THEN
    RAISE EXCEPTION 'number % belongs to %, but trunk % belongs to %',
      NEW.e164, NEW.tenant_domain, NEW.trunk_id, owner;
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS number_matches_trunk_tenant ON number;
CREATE TRIGGER number_matches_trunk_tenant
  BEFORE INSERT OR UPDATE ON number
  FOR EACH ROW EXECUTE FUNCTION number_matches_trunk_tenant();

-- the owner of a trunk cannot be changed if a number of another tenant is bound to it
CREATE OR REPLACE FUNCTION trunk_owner_matches_numbers() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.tenant_domain IS NOT NULL AND EXISTS (
    SELECT 1 FROM number WHERE trunk_id = NEW.id AND tenant_domain <> NEW.tenant_domain
  ) THEN
    RAISE EXCEPTION 'trunk % has numbers of other tenants', NEW.id;
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trunk_owner_matches_numbers ON trunk;
CREATE TRIGGER trunk_owner_matches_numbers
  BEFORE UPDATE OF tenant_domain ON trunk
  FOR EACH ROW EXECUTE FUNCTION trunk_owner_matches_numbers();

-- #1194: the Platform Console manages trunks, numbers and tenant ceilings through the Platform API
-- (role voice_edge_platform from grant-platform.sql). Every row has a revision for optimistic concurrency and
-- every change is written to edge_change by a trigger, so a write by SQL is audited the same way.
ALTER TABLE trunk ADD COLUMN IF NOT EXISTS provider text NOT NULL DEFAULT '';
COMMENT ON COLUMN trunk.provider IS 'provider name shown to operators, for example the carrier that owns the trunk';
ALTER TABLE tenant_edge ADD COLUMN IF NOT EXISTS revision integer NOT NULL DEFAULT 1;
ALTER TABLE tenant_edge ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE trunk ADD COLUMN IF NOT EXISTS revision integer NOT NULL DEFAULT 1;
ALTER TABLE trunk ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE number ADD COLUMN IF NOT EXISTS revision integer NOT NULL DEFAULT 1;
ALTER TABLE number ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS number_trunk_idx ON number (trunk_id);

CREATE TABLE IF NOT EXISTS edge_change (
  id bigserial PRIMARY KEY,
  entity text NOT NULL CHECK (entity IN ('tenant_edge', 'trunk', 'number')),
  entity_key text NOT NULL,
  action text NOT NULL CHECK (action IN ('create', 'update', 'delete')),
  -- the operator's subject from the Platform API, or the database role for a change made by SQL
  actor text NOT NULL,
  reason text NOT NULL,
  before jsonb,
  after jsonb,
  occurred_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS edge_change_entity_idx ON edge_change (entity, entity_key, id DESC);
CREATE INDEX IF NOT EXISTS edge_change_recent_idx ON edge_change (id DESC);

-- bump the revision on every update; the Platform API updates WHERE revision = <the revision the operator saw>
CREATE OR REPLACE FUNCTION edge_bump_revision() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.revision := OLD.revision + 1;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

-- the actor and the reason come from transaction settings the Platform API sets (set_config(..., true));
-- SECURITY DEFINER so the writing role cannot insert, change or delete audit rows itself
CREATE OR REPLACE FUNCTION edge_audit() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  actor text := coalesce(nullif(current_setting('voice_edge.actor', true), ''), session_user::text);
  reason text := coalesce(nullif(current_setting('voice_edge.reason', true), ''), 'sql');
  key_name text := TG_ARGV[0];
  row_key text;
BEGIN
  -- only the edge tables themselves may write audit rows, not a temporary table of the same name
  IF TG_TABLE_SCHEMA <> 'public' OR TG_TABLE_NAME NOT IN ('tenant_edge', 'trunk', 'number') THEN
    RAISE EXCEPTION 'edge_audit is only for the voice edge tables';
  END IF;
  IF TG_OP = 'DELETE' THEN
    row_key := to_jsonb(OLD) ->> key_name;
  ELSE
    row_key := to_jsonb(NEW) ->> key_name;
  END IF;
  INSERT INTO edge_change (entity, entity_key, action, actor, reason, before, after)
  VALUES (
    TG_TABLE_NAME,
    row_key,
    CASE TG_OP WHEN 'INSERT' THEN 'create' WHEN 'UPDATE' THEN 'update' ELSE 'delete' END,
    actor,
    reason,
    CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE to_jsonb(OLD) END,
    CASE WHEN TG_OP = 'DELETE' THEN NULL ELSE to_jsonb(NEW) END
  );
  RETURN NULL;
END;
$$;
REVOKE EXECUTE ON FUNCTION edge_audit() FROM PUBLIC;
DO $$
DECLARE
  item record;
BEGIN
  FOR item IN SELECT * FROM (VALUES ('tenant_edge', 'tenant_domain'), ('trunk', 'id'), ('number', 'e164')) AS t(tbl, key) LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I', item.tbl || '_bump_revision', item.tbl);
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION edge_bump_revision()',
      item.tbl || '_bump_revision', item.tbl);
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I', item.tbl || '_audit', item.tbl);
    EXECUTE format(
      'CREATE TRIGGER %I AFTER INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION edge_audit(%L)',
      item.tbl || '_audit', item.tbl, item.key);
  END LOOP;
END;
$$;
