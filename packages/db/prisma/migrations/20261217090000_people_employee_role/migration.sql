-- #1164 (ADR-040): the EMPLOYEE user type uses Phone only and is not an Agent.
-- Add it to UserRole and let People invite, disable/enable and move such users like the other roles.

ALTER TYPE "UserRole" ADD VALUE IF NOT EXISTS 'EMPLOYEE';

ALTER TABLE tenant_user_lifecycles DROP CONSTRAINT tenant_user_lifecycles_creation_role_check,
  ADD CONSTRAINT tenant_user_lifecycles_creation_role_check CHECK(creation_role IN ('AGENT','SUPERVISOR','ADMIN','EMPLOYEE'));
ALTER TABLE tenant_people_disables DROP CONSTRAINT tenant_people_disables_role_check,
  ADD CONSTRAINT tenant_people_disables_role_check CHECK(role IN ('AGENT','SUPERVISOR','ADMIN','EMPLOYEE'));
ALTER TABLE tenant_people_account_changes DROP CONSTRAINT tenant_people_account_changes_role_check,
  ADD CONSTRAINT tenant_people_account_changes_role_check CHECK(role IN ('AGENT','SUPERVISOR','ADMIN','EMPLOYEE'));

CREATE OR REPLACE FUNCTION dc_people_disable_snapshot(scope uuid,target uuid,issuer_value text,client_value text,slug_value text)
RETURNS jsonb LANGUAGE sql STABLE SET search_path=pg_catalog,public AS $$
  WITH eligible AS (
    SELECT person.id,person.keycloak_id,person.role,person.team_id,person.is_active,person.config_revision,
      lifecycle.revision AS status_revision,lifecycle.account_state,lifecycle.activation_state,lifecycle.provisioning_state,lifecycle.operation_id,
      binding.revision AS binding_revision
    FROM public.users person
    LEFT JOIN public.tenant_user_lifecycles lifecycle ON lifecycle.tenant_id=person.tenant_id AND lifecycle.user_id=person.id
    LEFT JOIN public.tenant_people_operations operation ON operation.tenant_id=lifecycle.tenant_id
      AND operation.id=lifecycle.operation_id AND operation.target_user_id=person.id
    LEFT JOIN public.tenant_voice_identity_bindings binding ON binding.tenant_id=person.tenant_id AND binding.user_id=person.id
      AND binding.subject_id=person.keycloak_id::text AND binding.identity_class='TENANT_USER' AND binding.is_active
      AND binding.issuer=issuer_value AND binding.client_id=client_value AND binding.tenant_slug=slug_value
    WHERE person.tenant_id=scope AND scope=nullif(current_setting('app.tenant_id',true),'')::uuid
      AND person.keycloak_id IS NOT NULL AND person.role::text IN ('AGENT','SUPERVISOR','ADMIN','EMPLOYEE')
      AND ((lifecycle.provisioning_state='PROVISIONED' AND lifecycle.account_state IN ('ACTIVE','PENDING_ACTIVATION')
        AND lifecycle.verified_identity_id=person.keycloak_id AND operation.state='SUCCEEDED' AND operation.step='VERIFY_PROVISIONED')
        OR (lifecycle.user_id IS NULL AND binding.user_id IS NOT NULL))
  )
  SELECT jsonb_build_object('target',to_jsonb(person),'admins',coalesce((
    SELECT jsonb_agg(to_jsonb(admin) ORDER BY admin.id) FROM eligible admin
    WHERE admin.role='ADMIN' AND admin.is_active
      AND (admin.binding_revision IS NOT NULL
        OR EXISTS(SELECT 1 FROM public.dc_people_configuration_authority(scope,admin.id,issuer_value,client_value,slug_value)))
      AND (admin.status_revision IS NULL OR (admin.account_state='ACTIVE' AND admin.activation_state='ACTIVATED'))
  ),'[]'::jsonb)) FROM eligible person WHERE person.id=target
$$;

CREATE OR REPLACE FUNCTION dc_people_account_snapshot(scope uuid,target uuid,issuer_value text,client_value text,slug_value text)
RETURNS jsonb LANGUAGE sql STABLE SET search_path=pg_catalog,public AS $$
  SELECT to_jsonb(person) FROM (
    SELECT u.id,u.keycloak_id,u.role,u.team_id,u.is_active,u.config_revision,u.display_name,u.extension,
      l.revision AS status_revision,l.account_state,l.activation_state,
      b.revision AS binding_revision,
      (SELECT d.id FROM public.tenant_people_disables d WHERE d.tenant_id=u.tenant_id AND d.user_id=u.id AND d.state='SUCCEEDED'
        ORDER BY d.updated_at DESC,d.id LIMIT 1) AS disable_operation_id
    FROM public.users u
    LEFT JOIN public.tenant_user_lifecycles l ON l.tenant_id=u.tenant_id AND l.user_id=u.id
    LEFT JOIN public.tenant_people_operations o ON o.tenant_id=l.tenant_id AND o.id=l.operation_id AND o.target_user_id=u.id
    LEFT JOIN public.tenant_voice_identity_bindings b ON b.tenant_id=u.tenant_id AND b.user_id=u.id
      AND b.subject_id=u.keycloak_id::text AND b.identity_class='TENANT_USER' AND b.is_active
      AND b.issuer=issuer_value AND b.client_id=client_value AND b.tenant_slug=slug_value
    WHERE u.tenant_id=scope AND u.id=target AND scope=nullif(current_setting('app.tenant_id',true),'')::uuid
      AND u.keycloak_id IS NOT NULL AND u.role::text IN ('AGENT','SUPERVISOR','ADMIN','EMPLOYEE')
      AND ((l.provisioning_state='PROVISIONED' AND l.account_state IN ('ACTIVE','DISABLED') AND l.activation_state='ACTIVATED'
          AND l.verified_identity_id=u.keycloak_id AND o.state='SUCCEEDED' AND o.step='VERIFY_PROVISIONED')
        OR (l.user_id IS NULL AND b.user_id IS NOT NULL))
  ) person
$$;

CREATE OR REPLACE FUNCTION dc_people_apply_team_change(scope uuid, command uuid, new_team uuid, reason_text text,
  caller_issuer text, caller_client text, caller_slug text) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE accepted public.voice_config_commands%ROWTYPE; target public.users%ROWTYPE; lifecycle_state text;
  closure record; removed uuid[];
BEGIN
  IF scope IS DISTINCT FROM nullif(current_setting('app.tenant_id',true),'')::uuid
    OR NOT pg_has_role(session_user,'dcontact_app','MEMBER')
    OR EXISTS(SELECT 1 FROM pg_roles WHERE rolname=session_user AND (rolsuper OR rolbypassrls))
    THEN RAISE EXCEPTION 'PEOPLE_UPDATE_SCOPE_DENIED' USING ERRCODE='42501'; END IF;
  IF NOT pg_try_advisory_xact_lock(hashtextextended('dc:v1:voice-config:'||scope::text,0))
    OR NOT pg_try_advisory_xact_lock(hashtextextended('dc:v1:tenant-account:'||scope::text,0))
    THEN RAISE EXCEPTION 'CONFIG_BUSY' USING ERRCODE='55P03'; END IF;
  SELECT * INTO accepted FROM public.voice_config_commands WHERE tenant_id=scope AND command_id=command
    AND action='PEOPLE_TEAM_CHANGE' AND command_kind='PEOPLE_UPDATE';
  IF NOT FOUND
    OR EXISTS(SELECT 1 FROM public.voice_config_command_receipts WHERE tenant_id=scope AND command_id=command)
    OR NOT EXISTS(SELECT 1 FROM public.tenants WHERE id=scope AND lifecycle_status='ACTIVE')
    OR NOT EXISTS(SELECT 1 FROM public.users WHERE tenant_id=scope AND id=accepted.actor_user_id AND role='ADMIN' AND is_active)
    THEN RAISE EXCEPTION 'PEOPLE_UPDATE_SCOPE_DENIED' USING ERRCODE='42501'; END IF;
  IF reason_text IS NULL OR char_length(btrim(reason_text)) NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'VALIDATION_FAILED' USING ERRCODE='22023'; END IF;
  -- positive proof เดียวกับ directory/disable ตรวจซ้ำใต้ lock ไม่เชื่อ snapshot ที่ caller อ่านก่อนหน้า
  IF public.dc_people_disable_snapshot(scope,accepted.resource_id,caller_issuer,caller_client,caller_slug) IS NULL THEN
    RAISE EXCEPTION 'PEOPLE_UPDATE_SCOPE_DENIED' USING ERRCODE='42501'; END IF;
  SELECT * INTO target FROM public.users WHERE tenant_id=scope AND id=accepted.resource_id FOR UPDATE NOWAIT;
  IF NOT FOUND OR target.role NOT IN ('AGENT','SUPERVISOR','ADMIN','EMPLOYEE') THEN
    RAISE EXCEPTION 'REFERENCE_SCOPE_MISMATCH' USING ERRCODE='23514'; END IF;
  IF target.config_revision IS DISTINCT FROM accepted.expected_revision THEN
    RAISE EXCEPTION 'REVISION_CONFLICT' USING ERRCODE='23514'; END IF;
  IF target.team_id IS NOT DISTINCT FROM new_team
    OR NOT EXISTS(SELECT 1 FROM public.teams WHERE tenant_id=scope AND id=new_team AND is_active) THEN
    RAISE EXCEPTION 'REFERENCE_SCOPE_MISMATCH' USING ERRCODE='23514'; END IF;
  -- ย้ายได้เฉพาะบัญชีที่ใช้งานได้ หรือ B2 ที่จัดเตรียมแล้วและรอเปิดใช้งาน; บัญชีปิดแล้ว (รวม legacy) ไม่ย้าย
  SELECT account_state INTO lifecycle_state FROM public.tenant_user_lifecycles WHERE tenant_id=scope AND user_id=target.id;
  IF lifecycle_state IN ('PROVISIONING','DISABLING','DISABLED','ATTENTION_REQUIRED')
    OR (NOT target.is_active AND lifecycle_state IS DISTINCT FROM 'PENDING_ACTIVATION')
    OR EXISTS(SELECT 1 FROM public.tenant_people_disables WHERE tenant_id=scope AND user_id=target.id
      AND state IN ('QUEUED','WAITING_EXTERNAL','ACTION_REQUIRED'))
    OR EXISTS(SELECT 1 FROM public.tenant_people_operations WHERE tenant_id=scope AND target_user_id=target.id
      AND state NOT IN ('SUCCEEDED','REJECTED'))
    THEN RAISE EXCEPTION 'ACCOUNT_STATE_CONFLICT' USING ERRCODE='23514'; END IF;
  -- Agent ที่ยังเปิด Workspace (work session lease ยังไม่หมด) ต้องออกก่อน เพื่อไม่ให้รับสายทีมใหม่โดยหน้าจอไม่รู้ตัว
  IF target.role='AGENT' AND EXISTS(SELECT 1 FROM public.agent_work_session_leases WHERE tenant_id=scope
      AND user_id=target.id AND released_at IS NULL AND expires_at > (clock_timestamp() AT TIME ZONE 'UTC'))
    THEN RAISE EXCEPTION 'AGENT_SESSION_ACTIVE' USING ERRCODE='23514'; END IF;
  SELECT * INTO closure FROM public.dc_people_disable_closure(scope,target.id);
  IF NOT public.dc_people_disable_idle(scope,target.id)
    OR public.dc_people_disable_pending(scope,closure.queue_ids,closure.user_ids)
    OR EXISTS(SELECT 1 FROM public.interactions WHERE tenant_id=scope AND state IN ('QUEUED','ASSIGNED','ACTIVE','WRAPUP')
      AND (agent_id=target.id OR metadata->>'targetAgentId'=target.id::text OR metadata->>'target_agent_id'=target.id::text))
    THEN RAISE EXCEPTION 'CONFIG_BUSY' USING ERRCODE='55P03'; END IF;
  PERFORM 1 FROM public.queues WHERE tenant_id=scope AND id=ANY(closure.queue_ids) ORDER BY id FOR UPDATE NOWAIT;
  WITH gone AS (
    DELETE FROM public.agent_skills a USING public.skills s
      WHERE a.tenant_id=scope AND a.user_id=target.id AND s.tenant_id=a.tenant_id AND s.id=a.skill_id
        AND s.voice_config_version=1 AND s.team_id IS DISTINCT FROM new_team
      RETURNING a.skill_id)
  SELECT coalesce(array_agg(skill_id ORDER BY skill_id),ARRAY[]::uuid[]) INTO removed FROM gone;
  UPDATE public.users SET team_id=new_team,config_revision=config_revision+1
    WHERE tenant_id=scope AND id=target.id AND config_revision=accepted.expected_revision;
  IF NOT FOUND THEN RAISE EXCEPTION 'REVISION_CONFLICT' USING ERRCODE='23514'; END IF;
  INSERT INTO public.tenant_people_team_changes(tenant_id,command_id,user_id,actor_user_id,from_team_id,to_team_id,
    before_revision,removed_skill_ids,reason)
    VALUES(scope,command,target.id,accepted.actor_user_id,target.team_id,new_team,accepted.expected_revision,removed,btrim(reason_text));
  RETURN accepted.expected_revision+1;
END $$;
