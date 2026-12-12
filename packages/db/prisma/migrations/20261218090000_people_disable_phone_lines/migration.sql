-- #1176: disabling an account revokes the user's Phone line credentials (ADR-040) and tells the worker which
-- registrations to drop, as the lease-bound agent_sip_credentials already are.
-- - the directory already refuses a disabled user; this ends the registrations that exist and the Phone calls in progress
-- - only while the disable operation is still open and the user is still disabled: the user row is read FOR SHARE, so
--   a compensation that re-enables the user (dc_people_record_disable, FOR UPDATE) waits or has already happened
-- - revoked by UPDATE, never deleted; calling it again revokes nothing new and returns the same rows

CREATE FUNCTION dc_people_disable_phone_lines(scope uuid,operation uuid)
RETURNS TABLE(sip_username text,sip_domain text,telephony_node_id text,extension text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE target uuid; target_extension text;
BEGIN
  PERFORM public.dc_people_activation_authorize(scope);
  SELECT account.id,account.extension INTO target,target_extension
    FROM public.tenant_people_disables accepted
    JOIN public.users account ON account.tenant_id=accepted.tenant_id AND account.id=accepted.user_id
    WHERE accepted.tenant_id=scope AND accepted.id=operation
      AND accepted.state IN ('QUEUED','WAITING_EXTERNAL','ACTION_REQUIRED') AND NOT account.is_active
    FOR SHARE OF account;
  IF target IS NULL THEN RETURN; END IF;
  -- issued_at comes from the API clock: never let revoked_at fall before it (phone_line_credentials_values_check)
  UPDATE public.phone_line_credentials credential
    SET revoked_at=greatest(clock_timestamp(),credential.issued_at)
    WHERE credential.tenant_id=scope AND credential.user_id=target AND credential.revoked_at IS NULL;
  RETURN QUERY SELECT credential.sip_username,credential.sip_domain,credential.telephony_node_id,target_extension
    FROM public.phone_line_credentials credential
    WHERE credential.tenant_id=scope AND credential.user_id=target
    ORDER BY credential.sip_username;
END $$;
REVOKE ALL ON FUNCTION dc_people_disable_phone_lines(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION dc_people_disable_phone_lines(uuid,uuid) TO dcontact_tenant_people_worker;
