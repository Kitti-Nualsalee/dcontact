-- #1176: disabling an account revokes the user's Phone line credentials (ADR-040) and tells the worker which
-- registrations to drop, as the lease-bound agent_sip_credentials already are.
-- - the directory already refuses a disabled user; this ends the registrations that exist and the Phone calls in progress
-- - revoked by UPDATE, never deleted; calling it again revokes nothing new and returns the same rows

CREATE FUNCTION dc_people_disable_phone_lines(scope uuid,operation uuid)
RETURNS TABLE(sip_username text,sip_domain text,telephony_node_id text,extension text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE target uuid;
BEGIN
  PERFORM public.dc_people_activation_authorize(scope);
  SELECT accepted.user_id INTO target FROM public.tenant_people_disables accepted
    WHERE accepted.tenant_id=scope AND accepted.id=operation;
  IF target IS NULL THEN RETURN; END IF;
  UPDATE public.phone_line_credentials credential SET revoked_at=clock_timestamp()
    WHERE credential.tenant_id=scope AND credential.user_id=target AND credential.revoked_at IS NULL;
  RETURN QUERY SELECT credential.sip_username,credential.sip_domain,credential.telephony_node_id,account.extension
    FROM public.phone_line_credentials credential
    JOIN public.users account ON account.tenant_id=credential.tenant_id AND account.id=credential.user_id
    WHERE credential.tenant_id=scope AND credential.user_id=target AND NOT account.is_active
    ORDER BY credential.sip_username;
END $$;
REVOKE ALL ON FUNCTION dc_people_disable_phone_lines(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION dc_people_disable_phone_lines(uuid,uuid) TO dcontact_tenant_people_worker;
