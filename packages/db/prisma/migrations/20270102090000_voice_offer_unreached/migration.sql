-- #1316: UNREACHED = FreeSWITCH could not reach the phone of the Agent, so it never rang. Unlike TIMED_OUT, the same
-- Agent is asked again for the same call once the phone is back.
ALTER TABLE voice_managed_offers DROP CONSTRAINT voice_managed_offers_outcome_check;
ALTER TABLE voice_managed_offers ADD CONSTRAINT voice_managed_offers_outcome_check
  CHECK (outcome IN ('PENDING', 'ANSWERED', 'TIMED_OUT', 'UNREACHED', 'CANCELLED', 'ENDED'));
