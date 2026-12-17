-- #1329 (AM4 item 2): the Admin may let Agents go Not Ready without choosing a reason. Default: a reason is required
ALTER TABLE tenant_agent_policies
  ADD COLUMN not_ready_reason_required boolean NOT NULL DEFAULT true;

-- the Not Ready the Agent asked for after the current work may then have no reason either
ALTER TABLE agent_after_work_states ALTER COLUMN reason_code DROP NOT NULL;
