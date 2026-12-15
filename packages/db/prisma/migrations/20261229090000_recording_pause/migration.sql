-- AM2.4 (#1259): pausing the recording of a call is confirmed by telephony, not only asked for.
-- pause_intervals says what the Agent asked for; capture_state is PENDING from each
-- request until FreeSWITCH accepts it. capture_request numbers the requests, so an answer to an earlier
-- one is never taken for this one. The audit trail has the request (PAUSED) and the proof (PAUSE_CONFIRMED).
BEGIN;

ALTER TABLE recordings ADD COLUMN capture_state text NOT NULL DEFAULT 'RECORDING'
  CONSTRAINT recordings_capture_state_check CHECK (capture_state IN ('RECORDING','PENDING','PAUSED')),
  ADD COLUMN capture_request integer NOT NULL DEFAULT 0;

ALTER TYPE "RecordingAuditAction" ADD VALUE IF NOT EXISTS 'PAUSE_CONFIRMED';
ALTER TYPE "RecordingAuditAction" ADD VALUE IF NOT EXISTS 'RESUME_CONFIRMED';

DO $$ DECLARE original text; definition text; BEGIN
  SELECT pg_get_functiondef('dc_voice_routing_update_guard()'::regprocedure) INTO original;
  definition:=replace(original,
    '''recording_enabled'',''transcription_mode'',',
    '''recording_enabled'',''recording_pause_resume_enabled'',''transcription_mode'',');
  IF definition=original THEN RAISE EXCEPTION 'RECORDING_PAUSE_UPDATE_GUARD_BASELINE_MISMATCH'; END IF;
  EXECUTE definition;
END $$;

COMMIT;
