-- #1112 Phone step 2 (ADR-040): what happened to a call, from the FreeSWITCH events of its two legs, and the
-- user's request to hang up. Rows are the user's Phone history and are deleted after 180 days (owner decision 3).
-- status: PENDING -> DIALING -> ANSWERED -> ENDED, or FAILED (never dialled or the originate failed)
-- - device_answered_at: the user's phone picked up, so the number is being called
-- - answered_at: the number picked up
-- - ended_by: who ended it, USER (the user's phone or the hang up command), REMOTE (the number) or SYSTEM
ALTER TABLE phone_calls
  ADD COLUMN device_answered_at timestamptz(3),
  ADD COLUMN answered_at timestamptz(3),
  ADD COLUMN ended_at timestamptz(3),
  ADD COLUMN hangup_cause text,
  ADD COLUMN ended_by text,
  ADD COLUMN hangup_requested_at timestamptz(3);

ALTER TABLE phone_calls DROP CONSTRAINT phone_calls_status_check;
ALTER TABLE phone_calls
  ADD CONSTRAINT phone_calls_status_check CHECK (status IN ('PENDING', 'DIALING', 'ANSWERED', 'ENDED', 'FAILED')),
  ADD CONSTRAINT phone_calls_answered_check CHECK (status <> 'ANSWERED' OR answered_at IS NOT NULL),
  ADD CONSTRAINT phone_calls_ended_check CHECK ((status = 'ENDED') = (ended_at IS NOT NULL)),
  ADD CONSTRAINT phone_calls_hangup_cause_check CHECK (hangup_cause IS NULL OR hangup_cause ~ '^[A-Z_]{1,64}$'),
  ADD CONSTRAINT phone_calls_ended_by_check CHECK (ended_by IS NULL OR ended_by IN ('USER', 'REMOTE', 'SYSTEM'));

-- calls still on the line, for hang up requests and the stale-call sweep
CREATE INDEX phone_calls_live_idx ON phone_calls (tenant_id, created_at) WHERE status IN ('DIALING', 'ANSWERED');

-- the application may delete only history past the 180-day retention (restrictive: combined with tenant_isolation)
CREATE POLICY phone_calls_retention_delete ON phone_calls AS RESTRICTIVE FOR DELETE
  USING (created_at < clock_timestamp() - interval '180 days');

DO $$ BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'dcontact_app') THEN
    GRANT UPDATE (device_answered_at, answered_at, ended_at, hangup_cause, ended_by, hangup_requested_at)
      ON phone_calls TO dcontact_app;
    -- the 180-day retention of Phone history
    GRANT DELETE ON phone_calls TO dcontact_app;
  END IF;
END $$;
