-- #1248 (ADR-042): an Admin binds a number to a voice flow.
-- The flow of a number changes nothing about its queue or about Agents, and a call keeps the flow version it
-- started with, so this change does not wait until the queue is idle as other changes of a number do. It is
-- still refused unless an active Admin of the tenant is named and nothing else of the number changes.
DO $$ DECLARE definition text; original text; BEGIN
  SELECT pg_get_functiondef('dc_voice_routing_update_guard()'::regprocedure) INTO original;
  definition := replace(original,
    'SELECT * INTO command FROM voice_config_commands WHERE tenant_id=scope',
    'IF TG_TABLE_NAME=''voice_destinations'' AND TG_OP=''UPDATE''
      AND following->>''flow_id'' IS DISTINCT FROM previous->>''flow_id'' THEN
    IF scope IS DISTINCT FROM nullif(current_setting(''app.tenant_id'',true),'''')::uuid
      OR (following-ARRAY[''flow_id'',''config_revision'',''updated_at''])
        IS DISTINCT FROM (previous-ARRAY[''flow_id'',''config_revision'',''updated_at''])
      OR following->>''voice_config_version'' IS DISTINCT FROM ''1'' OR following->>''entry_mode''<>''DIRECT_QUEUE''
      OR NOT EXISTS(SELECT 1 FROM users WHERE tenant_id=scope AND role=''ADMIN'' AND is_active
        AND id=nullif(current_setting(''app.flow_binding_actor'',true),'''')::uuid)
      OR (following->>''flow_id'' IS NOT NULL AND NOT EXISTS(SELECT 1 FROM flows WHERE tenant_id=scope
        AND id=(following->>''flow_id'')::uuid AND family=''VOICE'' AND published_version_id IS NOT NULL))
    THEN RAISE EXCEPTION ''VOICE_CONFIG_V1_REQUIRED'' USING ERRCODE=''23514''; END IF;
    IF (following->>''config_revision'')::integer<>(previous->>''config_revision'')::integer+1 THEN
      RAISE EXCEPTION ''REVISION_CONFLICT'' USING ERRCODE=''23514''; END IF;
    RETURN NEW;
  END IF;
  SELECT * INTO command FROM voice_config_commands WHERE tenant_id=scope');
  IF definition = original THEN RAISE EXCEPTION 'VOICE_GUARD_BASELINE_MISMATCH'; END IF;
  -- a number outside managed voice configuration cannot be given a flow either
  original := definition;
  definition := replace(original,
    'managed:=previous->>''voice_config_version'' IS NOT NULL',
    'managed:=(TG_OP<>''DELETE'' AND following->>''flow_id'' IS DISTINCT FROM previous->>''flow_id'')
    OR previous->>''voice_config_version'' IS NOT NULL');
  IF definition = original THEN RAISE EXCEPTION 'VOICE_GUARD_BASELINE_MISMATCH'; END IF;
  EXECUTE definition;
END $$;
