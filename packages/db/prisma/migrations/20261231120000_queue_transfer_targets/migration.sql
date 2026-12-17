-- T6 (#1267): where the Agents of a managed queue may transfer its calls to. ALL, as until now, unless an Admin
-- chooses: LISTED = only the queues (or the Agents of the teams) in the list, NONE = this way is closed.
ALTER TABLE voice_managed_queue_policies
  ADD COLUMN transfer_queues text NOT NULL DEFAULT 'ALL',
  ADD COLUMN transfer_queue_ids uuid[] NOT NULL DEFAULT '{}',
  ADD COLUMN transfer_agents text NOT NULL DEFAULT 'ALL',
  ADD COLUMN transfer_team_ids uuid[] NOT NULL DEFAULT '{}',
  ADD CONSTRAINT voice_managed_queue_policies_transfer_queues_check CHECK (
    transfer_queues IN ('ALL', 'LISTED', 'NONE')
    AND (transfer_queues = 'LISTED') = (cardinality(transfer_queue_ids) > 0)
    AND cardinality(transfer_queue_ids) <= 200
    AND array_position(transfer_queue_ids, NULL) IS NULL
    AND queue_id <> ALL (transfer_queue_ids)),
  ADD CONSTRAINT voice_managed_queue_policies_transfer_agents_check CHECK (
    transfer_agents IN ('ALL', 'LISTED', 'NONE')
    AND (transfer_agents = 'LISTED') = (cardinality(transfer_team_ids) > 0)
    AND cardinality(transfer_team_ids) <= 200
    AND array_position(transfer_team_ids, NULL) IS NULL);

-- an array has no foreign key: the guard of the policy checks what is in it, as it does for the backup queue
DO $$ DECLARE original text; definition text; BEGIN
  SELECT pg_get_functiondef('dc_voice_queue_policy_guard()'::regprocedure) INTO original;
  definition := replace(original, '  RETURN NEW;
END $function$', '  IF EXISTS (SELECT 1 FROM unnest(NEW.transfer_queue_ids) target WHERE NOT EXISTS (SELECT 1 FROM queues
      WHERE tenant_id=NEW.tenant_id AND id=target AND voice_config_version=1 AND ''VOICE''=ANY(channels)))
    OR EXISTS (SELECT 1 FROM unnest(NEW.transfer_team_ids) target WHERE NOT EXISTS (SELECT 1 FROM teams
      WHERE tenant_id=NEW.tenant_id AND id=target))
  THEN RAISE EXCEPTION ''REFERENCE_SCOPE_MISMATCH'' USING ERRCODE=''23514''; END IF;
  RETURN NEW;
END $function$');
  IF definition = original THEN RAISE EXCEPTION 'QUEUE_TRANSFER_GUARD_BASELINE_MISMATCH'; END IF;
  EXECUTE definition;
END $$;

-- As in rls.sql: changed only inside an Admin's QUEUE_UPDATE command (voice_queue_policy_guard).
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='dcontact_app') THEN
    GRANT UPDATE (transfer_queues, transfer_queue_ids, transfer_agents, transfer_team_ids)
      ON voice_managed_queue_policies TO dcontact_app;
  END IF;
END $$;
