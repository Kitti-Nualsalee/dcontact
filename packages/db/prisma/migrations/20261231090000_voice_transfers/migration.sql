-- T1a (#1267, ADR-043): the tables and values a call transfer needs. Nothing writes them yet, so every call behaves
-- as before. The old unique key of a call stays until the code that looks a call up by its UUID has changed (T1b).
BEGIN;

-- ───────────────────────────── one piece of work per Agent ─────────────────────────────

-- The work this one was transferred from. Work is handed on at most once, so a call is a chain, never a tree.
ALTER TABLE interactions ADD COLUMN transferred_from_interaction_id uuid,
  ADD CONSTRAINT interactions_transferred_from_fkey
    FOREIGN KEY (tenant_id, transferred_from_interaction_id) REFERENCES interactions (tenant_id, id),
  ADD CONSTRAINT interactions_transferred_from_check CHECK (transferred_from_interaction_id <> id);
CREATE UNIQUE INDEX interactions_transferred_from_key
  ON interactions (tenant_id, transferred_from_interaction_id) WHERE transferred_from_interaction_id IS NOT NULL;

-- As in 20261024120000, and: only the managed runtime links work to the work before it, when it creates it.
CREATE OR REPLACE FUNCTION dc_voice_managed_interaction_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_user<>'dcontact_app' THEN
    IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
  END IF;
  IF TG_OP='INSERT' THEN
    IF (NEW.transferred_from_interaction_id IS NOT NULL
        OR (NEW.channel='VOICE' AND EXISTS(SELECT 1 FROM queues WHERE tenant_id=NEW.tenant_id AND id=NEW.queue_id AND voice_config_version=1)))
      AND current_setting('app.voice_managed_runtime',true) IS DISTINCT FROM '1'
    THEN RAISE EXCEPTION 'VOICE_CONFIG_V1_REQUIRED' USING ERRCODE='23514'; END IF;
    RETURN NEW;
  END IF;
  IF TG_OP='UPDATE' AND NEW.transferred_from_interaction_id IS DISTINCT FROM OLD.transferred_from_interaction_id
  THEN RAISE EXCEPTION 'MANAGED_RUNTIME_IMMUTABLE' USING ERRCODE='23514'; END IF;
  IF EXISTS(SELECT 1 FROM voice_managed_calls WHERE tenant_id=OLD.tenant_id AND interaction_id=OLD.id) THEN
    IF TG_OP='DELETE' THEN RAISE EXCEPTION 'VOICE_CONFIG_V1_REQUIRED' USING ERRCODE='23514'; END IF;
    IF (NEW.state IS DISTINCT FROM OLD.state AND NOT (OLD.state='WRAPUP' AND NEW.state='COMPLETED'))
      OR NEW.agent_id IS DISTINCT FROM OLD.agent_id OR NEW.queue_id IS DISTINCT FROM OLD.queue_id
      OR NEW.offer_expires_at IS DISTINCT FROM OLD.offer_expires_at OR NEW.external_id IS DISTINCT FROM OLD.external_id
    THEN
      IF current_setting('app.voice_managed_runtime',true) IS DISTINCT FROM '1' THEN
        RAISE EXCEPTION 'VOICE_CONFIG_V1_REQUIRED' USING ERRCODE='23514'; END IF;
    END IF;
  END IF;
  -- for a DELETE this is NULL, as before: the application's DELETE of other work is skipped
  RETURN NEW;
END $$;

-- ───────────────────────────── segments of a call ─────────────────────────────

-- segment: 1 = the call as it came in, then one more per transfer. flow_phase TRANSFERRED = a later segment: the
-- caller is answered and hears the waiting sound (as QUEUED), waits for the limit of the queue and may move once to
-- its backup queue (as a call outside a flow).
ALTER TABLE voice_managed_calls ADD COLUMN segment integer NOT NULL DEFAULT 1;
ALTER TABLE voice_managed_calls DROP CONSTRAINT voice_managed_calls_check;
ALTER TABLE voice_managed_calls
  ADD CONSTRAINT voice_managed_calls_segment_check
    CHECK (segment >= 1 AND (segment > 1) = (flow_phase IS NOT DISTINCT FROM 'TRANSFERRED')),
  ADD CONSTRAINT voice_managed_calls_check CHECK (CASE
    WHEN flow_phase IS NULL THEN queue_audio IS NULL AND preanswer_deadline > first_queue_entered_at
      AND preanswer_deadline <= first_queue_entered_at + interval '3 minutes'
      AND (overflow_from_queue_id IS NULL OR kind = 'INBOUND')
    WHEN flow_phase = 'TRANSFERRED' THEN kind = 'INBOUND' AND preanswer_deadline > first_queue_entered_at
      AND preanswer_deadline <= first_queue_entered_at + interval '3 minutes'
    ELSE flow_phase IN ('FLOW', 'QUEUED') AND kind = 'INBOUND' AND overflow_from_queue_id IS NULL
      AND preanswer_deadline > first_queue_entered_at
      AND preanswer_deadline <= first_queue_entered_at + interval '1 hour' END);

-- These two replace voice_managed_calls_tenant_id_telephony_node_id_call_uuid_key in T1b.
CREATE UNIQUE INDEX voice_managed_calls_segment_key
  ON voice_managed_calls (tenant_id, telephony_node_id, call_uuid, segment);
CREATE UNIQUE INDEX voice_managed_calls_live_key
  ON voice_managed_calls (tenant_id, telephony_node_id, call_uuid) WHERE terminal_reason IS NULL;

ALTER TABLE voice_managed_calls DROP CONSTRAINT voice_managed_calls_terminal_reason_check;
ALTER TABLE voice_managed_calls ADD CONSTRAINT voice_managed_calls_terminal_reason_check
  CHECK (terminal_reason IN ('PREANSWER_DEADLINE_EXCEEDED', 'CALLER_CANCELLED', 'AGENT_HANGUP', 'CALLER_HANGUP',
    'CALLBACK_NOT_ANSWERED', 'FLOW_ENDED', 'FLOW_FAILED', 'FLOW_TIME_LIMIT', 'QUEUE_WAIT_EXCEEDED', 'QUEUE_CLOSED',
    'TRANSFERRED'));

-- ───────────────────────────── transfers ─────────────────────────────

-- One request to transfer a call, and where it stands (the state table in docs/plans/call-transfer.md, section 3).
CREATE TABLE voice_transfers (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  -- chosen by the requester, so a repeated request is the same one
  id uuid NOT NULL,
  from_interaction_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('QUEUE', 'CONSULT')),
  requested_by_agent_id uuid NOT NULL,
  target_queue_id uuid,
  target_agent_id uuid,
  status text NOT NULL DEFAULT 'REQUESTED' CHECK (status IN ('REQUESTED', 'RINGING', 'TALKING', 'COMPLETING',
    'RETURNING', 'COMPLETED', 'RETURNED', 'FAILED', 'AGENT_LEFT', 'CUSTOMER_LEFT')),
  -- why the customer went back to the first Agent, or why nothing happened
  reason text CHECK (reason IN ('TARGET_NOT_READY', 'HOLD_FAILED', 'NO_ANSWER', 'AGENT_CANCELLED', 'CONSULT_HANGUP',
    'HOLD_LIMIT', 'BRIDGE_FAILED')),
  -- personal data: read only by the writer and by the Agent who gets the new work
  note text CHECK (char_length(note) BETWEEN 1 AND 1000),
  -- FreeSWITCH confirmed that the customer stays when the Agent leaves; starts the limit of the hold
  customer_held_at timestamptz,
  -- the leg of the second Agent, who owns no work until the transfer completes
  consult_extension text,
  consult_leg_uuid uuid UNIQUE,
  consult_expires_at timestamptz,
  -- the work that took the customer over: in the target, or back in the queue when the first Agent left
  new_interaction_id uuid,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  ended_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, from_interaction_id) REFERENCES voice_managed_calls (tenant_id, interaction_id),
  FOREIGN KEY (tenant_id, new_interaction_id) REFERENCES voice_managed_calls (tenant_id, interaction_id),
  FOREIGN KEY (tenant_id, requested_by_agent_id) REFERENCES users (tenant_id, id),
  FOREIGN KEY (tenant_id, target_agent_id) REFERENCES users (tenant_id, id),
  FOREIGN KEY (tenant_id, target_queue_id) REFERENCES queues (tenant_id, id),
  CONSTRAINT voice_transfers_target_check CHECK (CASE kind
    WHEN 'QUEUE' THEN target_queue_id IS NOT NULL AND target_agent_id IS NULL AND consult_extension IS NULL
      AND consult_leg_uuid IS NULL AND consult_expires_at IS NULL
      AND status NOT IN ('RINGING', 'TALKING', 'COMPLETING', 'RETURNING', 'RETURNED')
    ELSE target_agent_id IS NOT NULL AND target_queue_id IS NULL AND target_agent_id <> requested_by_agent_id END),
  CONSTRAINT voice_transfers_leg_check CHECK (
    (consult_leg_uuid IS NULL) = (consult_extension IS NULL)
    AND (consult_leg_uuid IS NULL) = (consult_expires_at IS NULL)
    AND (status NOT IN ('RINGING', 'TALKING', 'COMPLETING') OR consult_leg_uuid IS NOT NULL)),
  -- while the customer is with nobody, we know it is held; written with the step that the hold makes possible, so a
  -- request whose hold failed half way can still end as FAILED
  CONSTRAINT voice_transfers_held_check CHECK (
    (status NOT IN ('RINGING', 'TALKING', 'COMPLETING', 'RETURNING', 'COMPLETED', 'RETURNED')
      OR customer_held_at IS NOT NULL)
    AND (status NOT IN ('REQUESTED', 'FAILED') OR customer_held_at IS NULL)
    AND (kind <> 'QUEUE' OR status <> 'AGENT_LEFT' OR customer_held_at IS NULL)),
  CONSTRAINT voice_transfers_reason_status_check CHECK (CASE
    WHEN status = 'FAILED' THEN reason IS NOT NULL AND reason IN ('TARGET_NOT_READY', 'HOLD_FAILED')
    WHEN status IN ('RETURNING', 'RETURNED') THEN reason IS NOT NULL
      AND reason NOT IN ('TARGET_NOT_READY', 'HOLD_FAILED')
    WHEN status IN ('AGENT_LEFT', 'CUSTOMER_LEFT') THEN reason IS NULL
      OR reason NOT IN ('TARGET_NOT_READY', 'HOLD_FAILED')
    ELSE reason IS NULL END),
  -- a held customer whose Agent left waits in new work; one who was not held left with the Agent
  CONSTRAINT voice_transfers_new_work_check CHECK (
    (new_interaction_id IS NOT NULL)
      = (status = 'COMPLETED' OR (status = 'AGENT_LEFT' AND customer_held_at IS NOT NULL))
    AND new_interaction_id IS DISTINCT FROM from_interaction_id),
  CONSTRAINT voice_transfers_ended_check CHECK (
    (ended_at IS NOT NULL) = (status IN ('COMPLETED', 'RETURNED', 'FAILED', 'AGENT_LEFT', 'CUSTOMER_LEFT')))
);
-- one open request per piece of work; a second Agent is held by one request at a time, until the first goes back
CREATE UNIQUE INDEX voice_transfers_open_work_key ON voice_transfers (tenant_id, from_interaction_id)
  WHERE ended_at IS NULL;
CREATE UNIQUE INDEX voice_transfers_open_agent_key ON voice_transfers (tenant_id, target_agent_id)
  WHERE target_agent_id IS NOT NULL AND status IN ('REQUESTED', 'RINGING', 'TALKING', 'COMPLETING');
CREATE INDEX voice_transfers_work_idx ON voice_transfers (tenant_id, from_interaction_id, created_at);
CREATE UNIQUE INDEX voice_transfers_new_work_key ON voice_transfers (tenant_id, new_interaction_id)
  WHERE new_interaction_id IS NOT NULL;

-- The requests are written by the managed runtime only, follow the state table, and never change once ended.
CREATE FUNCTION dc_voice_transfer_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- a note may be erased at any time, by anyone who may write the column; nothing else changes with it
  IF TG_OP='UPDATE' AND NEW.note IS NULL AND OLD.note IS NOT NULL
    AND to_jsonb(NEW)-'note'=to_jsonb(OLD)-'note' THEN RETURN NEW; END IF;
  IF current_user='dcontact_app' AND current_setting('app.voice_managed_runtime',true) IS DISTINCT FROM '1'
  THEN RAISE EXCEPTION 'VOICE_CONFIG_V1_REQUIRED' USING ERRCODE='23514'; END IF;
  IF TG_OP='INSERT' THEN
    IF NEW.status NOT IN ('REQUESTED','FAILED')
    THEN RAISE EXCEPTION 'VOICE_TRANSFER_TRANSITION' USING ERRCODE='23514'; END IF;
  ELSE
    IF OLD.ended_at IS NOT NULL
      OR (to_jsonb(NEW)-ARRAY['status','reason','customer_held_at','consult_extension','consult_leg_uuid',
        'consult_expires_at','new_interaction_id','updated_at','ended_at']) IS DISTINCT FROM
        (to_jsonb(OLD)-ARRAY['status','reason','customer_held_at','consult_extension','consult_leg_uuid',
        'consult_expires_at','new_interaction_id','updated_at','ended_at'])
      OR (OLD.reason IS NOT NULL AND NEW.reason IS DISTINCT FROM OLD.reason)
      OR (OLD.customer_held_at IS NOT NULL AND NEW.customer_held_at IS DISTINCT FROM OLD.customer_held_at)
      OR (OLD.consult_leg_uuid IS NOT NULL AND (NEW.consult_leg_uuid,NEW.consult_extension,NEW.consult_expires_at)
        IS DISTINCT FROM (OLD.consult_leg_uuid,OLD.consult_extension,OLD.consult_expires_at))
    THEN RAISE EXCEPTION 'VOICE_TRANSFER_IMMUTABLE' USING ERRCODE='23514'; END IF;
    IF NEW.status<>OLD.status AND NOT (CASE OLD.status
      WHEN 'REQUESTED' THEN NEW.status IN ('FAILED','AGENT_LEFT','CUSTOMER_LEFT')
        OR (NEW.kind='QUEUE' AND NEW.status='COMPLETED') OR (NEW.kind='CONSULT' AND NEW.status='RINGING')
      WHEN 'RINGING' THEN NEW.status IN ('TALKING','RETURNING','AGENT_LEFT','CUSTOMER_LEFT')
      WHEN 'TALKING' THEN NEW.status IN ('COMPLETING','RETURNING','CUSTOMER_LEFT')
      WHEN 'COMPLETING' THEN NEW.status IN ('COMPLETED','RETURNING','AGENT_LEFT','CUSTOMER_LEFT')
      WHEN 'RETURNING' THEN NEW.status IN ('RETURNED','AGENT_LEFT','CUSTOMER_LEFT')
      ELSE false END)
    THEN RAISE EXCEPTION 'VOICE_TRANSFER_TRANSITION' USING ERRCODE='23514'; END IF;
  END IF;
  IF NEW.new_interaction_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM interactions
    WHERE tenant_id=NEW.tenant_id AND id=NEW.new_interaction_id
      AND transferred_from_interaction_id=NEW.from_interaction_id)
  THEN RAISE EXCEPTION 'VOICE_TRANSFER_WORK_MISMATCH' USING ERRCODE='23514'; END IF;
  NEW.updated_at:=clock_timestamp();
  NEW.ended_at:=CASE WHEN NEW.status IN ('COMPLETED','RETURNED','FAILED','AGENT_LEFT','CUSTOMER_LEFT')
    THEN clock_timestamp() END;
  RETURN NEW;
END $$;
CREATE TRIGGER voice_transfers_guard BEFORE INSERT OR UPDATE ON voice_transfers
  FOR EACH ROW EXECUTE FUNCTION dc_voice_transfer_guard();

-- ───────────────────────────── commands ─────────────────────────────

-- transfer.hold: keep the customer when the Agent leaves, and play the waiting sound
-- consult.create / consult.bridge: ring the second Agent, then join the two Agents
-- transfer.bridge: join the customer to one Agent, the second or, going back, the first
-- leg.hangup: end one leg; call.hangup ends the customer too and must not follow a transfer
ALTER TABLE voice_managed_commands ADD COLUMN transfer_id uuid,
  ADD CONSTRAINT voice_managed_commands_transfer_fkey
    FOREIGN KEY (tenant_id, transfer_id) REFERENCES voice_transfers (tenant_id, id);
ALTER TABLE voice_managed_commands DROP CONSTRAINT voice_managed_commands_command_type_check;
ALTER TABLE voice_managed_commands
  ADD CONSTRAINT voice_managed_commands_command_type_check CHECK (command_type IN ('offer.create', 'call.bridge',
    'call.hangup', 'offer.cancel', 'callback.originate', 'transfer.hold', 'consult.create', 'consult.bridge',
    'transfer.bridge', 'leg.hangup')),
  ADD CONSTRAINT voice_managed_commands_transfer_check CHECK ((transfer_id IS NOT NULL) =
    (command_type IN ('transfer.hold', 'consult.create', 'consult.bridge', 'transfer.bridge', 'leg.hangup')));

-- ───────────────────────────── what stays immutable ─────────────────────────────

-- As in 20261225090000, and: the segment never changes, and a TRANSFERRED call may move once to a backup queue.
CREATE OR REPLACE FUNCTION dc_voice_managed_durable_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME='voice_managed_calls' THEN
  IF (
    NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.interaction_id IS DISTINCT FROM OLD.interaction_id
    OR NEW.telephony_node_id IS DISTINCT FROM OLD.telephony_node_id OR NEW.call_uuid IS DISTINCT FROM OLD.call_uuid
    OR NEW.segment IS DISTINCT FROM OLD.segment
    OR ((NEW.first_queue_entered_at IS DISTINCT FROM OLD.first_queue_entered_at
        OR NEW.preanswer_deadline IS DISTINCT FROM OLD.preanswer_deadline
        OR NEW.flow_phase IS DISTINCT FROM OLD.flow_phase OR NEW.queue_audio IS DISTINCT FROM OLD.queue_audio)
      AND NOT (OLD.flow_phase IS NOT DISTINCT FROM 'FLOW' AND NEW.flow_phase IS NOT DISTINCT FROM 'QUEUED')
      AND NOT (OLD.overflow_from_queue_id IS NULL AND NEW.overflow_from_queue_id IS NOT NULL
        AND NEW.flow_phase IS NOT DISTINCT FROM OLD.flow_phase
        AND (OLD.flow_phase IS NULL OR OLD.flow_phase='TRANSFERRED')))
    OR (OLD.overflow_from_queue_id IS NOT NULL AND NEW.overflow_from_queue_id IS DISTINCT FROM OLD.overflow_from_queue_id)
    OR (OLD.terminal_reason IS NOT NULL AND NEW.terminal_reason IS DISTINCT FROM OLD.terminal_reason)
  ) THEN RAISE EXCEPTION 'MANAGED_RUNTIME_IMMUTABLE' USING ERRCODE='23514'; END IF;
  END IF;
  IF TG_TABLE_NAME='voice_managed_commands' AND
    (to_jsonb(NEW)-ARRAY['status','attempts','last_error','confirmed_at']) IS DISTINCT FROM
    (to_jsonb(OLD)-ARRAY['status','attempts','last_error','confirmed_at'])
  THEN RAISE EXCEPTION 'MANAGED_RUNTIME_IMMUTABLE' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END $$;

-- ───────────────────────────── row level security ─────────────────────────────

ALTER TABLE voice_transfers ENABLE ROW LEVEL SECURITY;
ALTER TABLE voice_transfers FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON voice_transfers
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
DO $$ BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'dcontact_app') THEN
    REVOKE ALL ON voice_transfers FROM dcontact_app;
    GRANT SELECT, INSERT ON voice_transfers TO dcontact_app;
    GRANT UPDATE (status, reason, note, customer_held_at, consult_extension, consult_leg_uuid, consult_expires_at,
      new_interaction_id) ON voice_transfers TO dcontact_app;
  END IF;
END $$;

COMMIT;
