-- #1372 6e (flow-engine.md §5.3, §10): a subflow is a flow other flows call; it is never bound to an entry point.
-- The kind is chosen when the flow is created and never changes, so a flow bound to an entry point stays callable
-- by it and a subflow called by other flows stays one.
ALTER TABLE flows ADD COLUMN kind text NOT NULL DEFAULT 'FLOW';
ALTER TABLE flows ADD CONSTRAINT flows_kind_check CHECK (kind IN ('FLOW', 'SUBFLOW'));

CREATE FUNCTION dc_flows_kind_fixed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.kind IS DISTINCT FROM OLD.kind THEN
    RAISE EXCEPTION 'FLOW_KIND_FIXED' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER flows_kind_fixed BEFORE UPDATE OF kind ON flows
  FOR EACH ROW EXECUTE FUNCTION dc_flows_kind_fixed();

-- a number is bound to a flow, never to a subflow
DO $$ DECLARE definition text; original text; BEGIN
  SELECT pg_get_functiondef('dc_voice_routing_update_guard()'::regprocedure) INTO original;
  definition := replace(original,
    'AND family=''VOICE'' AND published_version_id IS NOT NULL',
    'AND family=''VOICE'' AND kind=''FLOW'' AND published_version_id IS NOT NULL');
  IF definition = original THEN RAISE EXCEPTION 'VOICE_GUARD_BASELINE_MISMATCH'; END IF;
  EXECUTE definition;
END $$;
