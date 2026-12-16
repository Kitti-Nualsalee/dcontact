-- T1b (#1267, ADR-043): one call may now have several segments. voice_managed_calls_segment_key and
-- voice_managed_calls_live_key (20261231090000) keep one row per segment and one that has not ended.
-- The code that looks a call up by its UUID takes the last segment; nothing creates a second one yet.
ALTER TABLE voice_managed_calls DROP CONSTRAINT voice_managed_calls_tenant_id_telephony_node_id_call_uuid_key;

-- Segments are numbered without gaps, and a new one needs the one before it. With one live row per call this makes the
-- highest segment the one that has not ended, which is what the lookup relies on.
CREATE FUNCTION dc_voice_managed_segment_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM voice_managed_calls
    WHERE tenant_id = NEW.tenant_id AND telephony_node_id = NEW.telephony_node_id
      AND call_uuid = NEW.call_uuid AND segment = NEW.segment - 1 AND terminal_reason IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'VOICE_CALL_SEGMENT_ORDER';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER voice_managed_calls_segment_guard BEFORE INSERT ON voice_managed_calls
  FOR EACH ROW WHEN (NEW.segment > 1) EXECUTE FUNCTION dc_voice_managed_segment_guard();
