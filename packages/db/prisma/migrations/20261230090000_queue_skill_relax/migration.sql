-- AM2.6 (#1259): after a caller has waited, the queue accepts a lower level of the skills it requires.
-- 0 seconds = never, as until now. An Agent without the skill is still never offered the call.
ALTER TABLE voice_managed_queue_policies
  ADD COLUMN skill_relax_after_sec integer NOT NULL DEFAULT 0,
  ADD COLUMN skill_relax_by integer NOT NULL DEFAULT 1,
  ADD CONSTRAINT voice_managed_queue_policies_skill_relax_check
    CHECK (skill_relax_after_sec BETWEEN 0 AND 170 AND skill_relax_by BETWEEN 1 AND 4);
-- As in rls.sql: changed only inside an Admin's QUEUE_UPDATE command (voice_queue_policy_guard).
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='dcontact_app') THEN
    GRANT UPDATE (skill_relax_after_sec, skill_relax_by) ON voice_managed_queue_policies TO dcontact_app;
  END IF;
END $$;
