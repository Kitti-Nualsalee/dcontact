-- #1158 U2 (ADR-041): tenant-level flag `ui.shell.v3` uses the existing flag table (no row = off)
ALTER TABLE "tenant_ui_flags" DROP CONSTRAINT "tenant_ui_flags_values_check";
ALTER TABLE "tenant_ui_flags" ADD CONSTRAINT "tenant_ui_flags_values_check" CHECK (
  "flag_key" IN ('ui.shell.v2', 'ui.shell.v3', 'workSession.lease.enforced', 'dphone.embed.enabled')
  AND length(btrim("reason")) BETWEEN 3 AND 500
);
ALTER TABLE "tenant_ui_flag_audit_events" DROP CONSTRAINT "tenant_ui_flag_audit_events_values_check";
ALTER TABLE "tenant_ui_flag_audit_events" ADD CONSTRAINT "tenant_ui_flag_audit_events_values_check" CHECK (
  "flag_key" IN ('ui.shell.v2', 'ui.shell.v3', 'workSession.lease.enforced', 'dphone.embed.enabled')
  AND length(btrim("reason")) BETWEEN 3 AND 500
);
