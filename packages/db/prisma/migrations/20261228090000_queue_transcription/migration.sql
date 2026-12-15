-- AM2.4 (#1259): an Admin may have the calls of a managed queue transcribed. Auto QM stays off.
-- Additive: changes the definition of two functions only. MANUAL is refused, because nothing asks for a single call yet.
BEGIN;

DO $$ DECLARE original text; definition text; BEGIN
  SELECT pg_get_functiondef('dc_voice_managed_activation_check(uuid,jsonb,text)'::regprocedure) INTO original;
  definition:=replace(original,
    'AND NOT auto_qm_enabled AND transcription_mode=''OFF''',
    'AND NOT auto_qm_enabled AND transcription_mode<>''MANUAL''');
  IF definition=original THEN RAISE EXCEPTION 'QUEUE_TRANSCRIPTION_ACTIVATION_BASELINE_MISMATCH'; END IF;
  EXECUTE definition;

  SELECT pg_get_functiondef('dc_voice_routing_update_guard()'::regprocedure) INTO original;
  definition:=replace(original,
    '''name'',''is_active'',''recording_enabled'',',
    '''name'',''is_active'',''recording_enabled'',''transcription_mode'',''transcription_language'',');
  IF definition=original THEN RAISE EXCEPTION 'QUEUE_TRANSCRIPTION_UPDATE_GUARD_BASELINE_MISMATCH'; END IF;
  EXECUTE definition;
END $$;

COMMIT;
