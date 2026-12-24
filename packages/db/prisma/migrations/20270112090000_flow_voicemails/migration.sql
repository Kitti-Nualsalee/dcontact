-- #1372 6c a message a caller leaves in a voice flow (VOICEMAIL step)
-- Kept apart from `recordings`: that row is the one recording of the conversation with an Agent and QM reads it.
-- ADR-042 §11 records nothing while a call is in its flow; a message the caller chose to leave is the one exception.
-- The message travels with a callback (origin FLOW) for the team of the queue: an Agent listens, then calls back.
BEGIN;

CREATE TABLE voice_voicemails (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  interaction_id uuid NOT NULL,
  queue_id uuid NOT NULL,
  callback_id uuid,
  -- the node whose FreeSWITCH writes the file; it uploads it to object storage
  telephony_node_id text NOT NULL,
  telephony_path text NOT NULL,
  storage_key text NOT NULL CHECK (storage_key LIKE 'voicemails/%'),
  -- PROMPTING: the caller hears the prompt and the tone; RECORDING: the caller may be speaking;
  -- KEPT: handed to the team; DISCARDED: nothing worth keeping
  state text NOT NULL DEFAULT 'PROMPTING' CHECK (state IN ('PROMPTING', 'RECORDING', 'KEPT', 'DISCARDED')),
  -- the engine's token of the step, so a late event of an earlier step is not taken for this one
  token text NOT NULL,
  duration_sec integer CHECK (duration_sec IS NULL OR duration_sec >= 0),
  -- when FreeSWITCH started writing the file
  started_at timestamptz,
  ended_at timestamptz,
  archived_at timestamptz,
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT voice_voicemails_kept_fields CHECK (
    state <> 'KEPT'
    OR (callback_id IS NOT NULL AND started_at IS NOT NULL AND ended_at IS NOT NULL AND duration_sec IS NOT NULL)
  )
);
CREATE UNIQUE INDEX voice_voicemails_tenant_id_key ON voice_voicemails (tenant_id, id);
ALTER TABLE voice_voicemails ADD CONSTRAINT voice_voicemails_interaction_fk
  FOREIGN KEY (tenant_id, interaction_id) REFERENCES interactions(tenant_id, id);
ALTER TABLE voice_voicemails ADD CONSTRAINT voice_voicemails_queue_fk
  FOREIGN KEY (tenant_id, queue_id) REFERENCES queues(tenant_id, id);
ALTER TABLE voice_voicemails ADD CONSTRAINT voice_voicemails_callback_fk
  FOREIGN KEY (tenant_id, callback_id) REFERENCES ob_callbacks(tenant_id, id);
CREATE INDEX voice_voicemails_interaction_idx ON voice_voicemails (tenant_id, interaction_id);
CREATE INDEX voice_voicemails_callback_idx ON voice_voicemails (tenant_id, callback_id)
  WHERE callback_id IS NOT NULL;
-- what a telephony node still has to upload (kept) or remove from its volume (discarded after recording)
CREATE INDEX voice_voicemails_upload_idx ON voice_voicemails (telephony_node_id, ended_at)
  WHERE state IN ('KEPT', 'DISCARDED') AND started_at IS NOT NULL
    AND archived_at IS NULL AND deleted_at IS NULL;

ALTER TABLE voice_voicemails ENABLE ROW LEVEL SECURITY;
ALTER TABLE voice_voicemails FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON voice_voicemails
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
DO $$ BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'dcontact_app') THEN
    GRANT SELECT, INSERT, UPDATE ON voice_voicemails TO dcontact_app;
    REVOKE DELETE ON voice_voicemails FROM dcontact_app;
  END IF;
END $$;

COMMIT;
