-- #1126: a callback or preview call may dial an outside number through Kamailio (ADR-038) as well as an internal one.
-- The shapes match the Dialer (EXTERNAL_DIALABLE) and the Router (MANAGED_CALLBACK_DESTINATION):
-- internal 1xxx, a Thai national number, or E.164 with +. Whether outside numbers are allowed is decided per
-- deployment (VOICE_EXTERNAL_DIALING); the table only keeps the value well formed.
ALTER TABLE voice_managed_calls DROP CONSTRAINT voice_managed_calls_callback_destination;
ALTER TABLE voice_managed_calls ADD CONSTRAINT voice_managed_calls_callback_destination CHECK (
  (kind = 'INBOUND' AND destination IS NULL)
  OR (kind = 'CALLBACK' AND destination ~ '^(1[0-9]{3}|0[1-9][0-9]{7,8}|\+[1-9][0-9]{7,14})$')
);
