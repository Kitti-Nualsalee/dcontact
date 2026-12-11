-- #1112 (ADR-039 item 6): a Phone call wakes a D-Phone on a mobile that is in the background. The mobile hands its
-- FCM token to the Device Hub; Telephony sends a push to the user's sleeping mobiles before it rings the devices.
-- - one token per device, replaced on every report; null when the device has none (notifications turned off)
-- - signing out sends a null token first; a revoked device, or a token not reported for 30 days, is never pushed

ALTER TABLE agent_voice_devices
  ADD COLUMN push_token text,
  ADD COLUMN push_token_updated_at timestamptz(3),
  ADD CONSTRAINT agent_voice_devices_push_token_length CHECK (push_token IS NULL OR length(push_token) <= 4096);
