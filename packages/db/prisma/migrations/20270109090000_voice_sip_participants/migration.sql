-- #1365 Flow round 5: a voice bot reached over SIP (VOICE_SIP). Its start request and its report go
-- through the connection like EXTERNAL_HTTP; the call goes to dial_number on the tenant's outside route.
ALTER TABLE automation_participants ADD COLUMN dial_number text;

ALTER TABLE automation_participants DROP CONSTRAINT automation_participants_kind_check;
ALTER TABLE automation_participants ADD CONSTRAINT automation_participants_kind_check CHECK (
  (kind = 'SIMULATOR' AND script IS NOT NULL AND connection_id IS NULL AND dial_number IS NULL)
  OR (kind = 'EXTERNAL_HTTP' AND script IS NULL AND connection_id IS NOT NULL AND dial_number IS NULL)
  OR (kind = 'VOICE_SIP' AND script IS NULL AND connection_id IS NOT NULL
    -- the outside numbers of OUTBOUND_EXTERNAL_NUMBER (packages/shared/src/outbound-voice.ts)
    AND dial_number ~ '^(0[1-9][0-9]{7,8}|\+[1-9][0-9]{7,14})$'));

-- the call of a voice bot session: its leg on the line, when it was dialled, answered and ended, and the bot's answer kept for the
-- voice flow host, which runs in the telephony node and takes it on its next tick
ALTER TABLE automation_sessions
  ADD COLUMN voice_leg_uuid uuid,
  ADD COLUMN voice_dialed_at timestamptz(3),
  ADD COLUMN voice_answered_at timestamptz(3),
  ADD COLUMN voice_ended_at timestamptz(3),
  ADD COLUMN voice_answer jsonb;
