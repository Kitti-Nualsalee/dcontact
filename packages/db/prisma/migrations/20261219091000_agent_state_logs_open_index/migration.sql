-- #1202 the live board asks every few seconds who is signed in right now: the open rows of agent_state_logs.
-- Without this partial index that is a scan of the whole, ever-growing table per tenant per tick.
CREATE INDEX IF NOT EXISTS agent_state_logs_open_idx
  ON agent_state_logs (tenant_id, user_id)
  WHERE ended_at IS NULL;
