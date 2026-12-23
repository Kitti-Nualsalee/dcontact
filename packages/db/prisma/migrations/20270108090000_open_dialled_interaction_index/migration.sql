-- #1359: the sweeps of click-to-call read the outbound calls that are still open, every few seconds and per tenant.
-- Additive: a partial index over the few rows in those states
CREATE INDEX interactions_open_dialled_idx ON interactions (tenant_id)
  WHERE channel = 'VOICE' AND direction = 'OUTBOUND' AND state IN ('ASSIGNED', 'ACTIVE');
