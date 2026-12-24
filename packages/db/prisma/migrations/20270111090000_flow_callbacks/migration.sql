-- #1372 6c a voice flow books a callback the caller asked for (origin FLOW)
-- The team of the chosen queue dials it from its callback list as it dials agent callbacks (#1061); the caller's
-- own call is the source work, the caller's number the identity, and no one wrote it, so there is no author.
BEGIN;

ALTER TABLE ob_callbacks DROP CONSTRAINT ob_callbacks_origin_check;
ALTER TABLE ob_callbacks ADD CONSTRAINT ob_callbacks_origin_check
  CHECK (origin IN ('JOURNEY', 'AGENT', 'FLOW'));

ALTER TABLE ob_callbacks ADD CONSTRAINT ob_callbacks_flow_fields CHECK (
  origin <> 'FLOW'
  OR (source_interaction_id IS NOT NULL AND identity_id IS NOT NULL AND created_by_user_id IS NULL)
);

-- One open callback per customer, whoever booked it
DROP INDEX ob_callbacks_agent_open_per_contact;
CREATE UNIQUE INDEX ob_callbacks_agent_open_per_contact ON ob_callbacks (tenant_id, contact_id)
  WHERE origin IN ('AGENT', 'FLOW') AND state IN ('SCHEDULED', 'ORIGINATING');
DROP INDEX ob_callbacks_agent_due_idx;
CREATE INDEX ob_callbacks_agent_due_idx ON ob_callbacks (tenant_id, state, requested_for)
  WHERE origin IN ('AGENT', 'FLOW');

COMMIT;
