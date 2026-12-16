-- T1b (#1267, ADR-043): one call may now have several segments. voice_managed_calls_segment_key and
-- voice_managed_calls_live_key (20261231090000) keep one row per segment and one that has not ended.
-- The code that looks a call up by its UUID takes the last segment; nothing creates a second one yet.
ALTER TABLE voice_managed_calls DROP CONSTRAINT voice_managed_calls_tenant_id_telephony_node_id_call_uuid_key;
