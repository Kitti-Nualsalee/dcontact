-- #1086 Outbound round one: preview dialing from a team's campaign (ADR-011 item 6, docs/outbound-campaign.md O1).
-- Kept apart from ob_campaigns/ob_campaign_targets, which Journey (J2) admits into with their own lifecycle.
-- Calls go through the managed voice path of agent callbacks (#1061): internal numbers only until PSTN exists.
BEGIN;

CREATE TABLE ob_preview_campaigns (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  owner_team_id uuid NOT NULL,
  queue_id uuid NOT NULL,
  purpose text NOT NULL CHECK (purpose IN ('SERVICE', 'COLLECTION', 'MARKETING')),
  -- the calling window in the campaign's time zone: ISO weekdays 1 (Monday) to 7
  window_days smallint[] NOT NULL CHECK (cardinality(window_days) BETWEEN 1 AND 7 AND window_days <@ ARRAY[1,2,3,4,5,6,7]::smallint[]),
  window_from text NOT NULL CHECK (window_from ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  window_to text NOT NULL CHECK (window_to ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' AND window_to > window_from),
  timezone text NOT NULL CHECK (char_length(timezone) BETWEEN 1 AND 64 AND timezone !~ '^[+-]'),
  max_attempts smallint NOT NULL CHECK (max_attempts BETWEEN 1 AND 10),
  min_gap_minutes integer NOT NULL CHECK (min_gap_minutes BETWEEN 5 AND 10080),
  status text NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'RUNNING', 'PAUSED', 'COMPLETED')),
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_by_user_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT ob_preview_campaigns_tenant_id_id_key UNIQUE (tenant_id, id),
  CONSTRAINT ob_preview_campaigns_team_fk FOREIGN KEY (tenant_id, owner_team_id) REFERENCES teams(tenant_id, id),
  CONSTRAINT ob_preview_campaigns_queue_fk FOREIGN KEY (tenant_id, queue_id) REFERENCES queues(tenant_id, id),
  CONSTRAINT ob_preview_campaigns_creator_fk FOREIGN KEY (tenant_id, created_by_user_id) REFERENCES users(tenant_id, id)
);
CREATE INDEX ob_preview_campaigns_team_idx ON ob_preview_campaigns (tenant_id, owner_team_id, status);

-- One record per customer per campaign. HELD = an Agent has it on screen (one at a time); DIALING = the call is
-- being placed; CONNECTED = answered, waiting for the wrap-up; EXHAUSTED = no attempt left without a result
CREATE TABLE ob_preview_records (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  campaign_id uuid NOT NULL,
  contact_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'READY'
    CHECK (status IN ('READY', 'HELD', 'DIALING', 'CONNECTED', 'DONE', 'EXHAUSTED', 'SUPPRESSED')),
  attempts smallint NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at timestamptz,
  held_by_user_id uuid,
  held_until timestamptz,
  identity_id uuid,
  attempt_interaction_id uuid,
  attempt_reservation_id uuid,
  last_reason_code text,
  last_disposition text,
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT ob_preview_records_tenant_id_id_key UNIQUE (tenant_id, id),
  CONSTRAINT ob_preview_records_one_per_contact UNIQUE (tenant_id, campaign_id, contact_id),
  CONSTRAINT ob_preview_records_held CHECK (
    (status IN ('HELD', 'DIALING', 'CONNECTED')) = (held_by_user_id IS NOT NULL)
  ),
  CONSTRAINT ob_preview_records_campaign_fk FOREIGN KEY (tenant_id, campaign_id)
    REFERENCES ob_preview_campaigns(tenant_id, id),
  CONSTRAINT ob_preview_records_contact_fk FOREIGN KEY (tenant_id, contact_id) REFERENCES contacts(tenant_id, id),
  CONSTRAINT ob_preview_records_holder_fk FOREIGN KEY (tenant_id, held_by_user_id) REFERENCES users(tenant_id, id),
  CONSTRAINT ob_preview_records_identity_fk FOREIGN KEY (tenant_id, identity_id)
    REFERENCES contact_identities(tenant_id, id),
  CONSTRAINT ob_preview_records_interaction_fk FOREIGN KEY (tenant_id, attempt_interaction_id)
    REFERENCES interactions(tenant_id, id)
);
CREATE INDEX ob_preview_records_next_idx ON ob_preview_records (tenant_id, campaign_id, status, next_attempt_at);
-- an Agent holds one record at a time
CREATE UNIQUE INDEX ob_preview_records_one_held_per_agent ON ob_preview_records (tenant_id, held_by_user_id)
  WHERE status IN ('HELD', 'DIALING', 'CONNECTED');

-- Timeline of a record: no phone number, no customer name
CREATE TABLE ob_preview_events (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  record_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN (
    'ADDED', 'HELD', 'RELEASED', 'HOLD_EXPIRED', 'SKIPPED', 'DIAL_STARTED', 'DEFERRED', 'BLOCKED', 'REVIEW',
    'CONNECTED', 'NOT_CONNECTED', 'COMPLETED', 'RETRY_SCHEDULED', 'EXHAUSTED'
  )),
  actor_user_id uuid,
  reason_code text,
  interaction_id uuid,
  decision_id text,
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT ob_preview_events_record_fk FOREIGN KEY (tenant_id, record_id)
    REFERENCES ob_preview_records(tenant_id, id)
);
CREATE INDEX ob_preview_events_record_idx ON ob_preview_events (tenant_id, record_id, occurred_at, id);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['ob_preview_campaigns', 'ob_preview_records', 'ob_preview_events']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid) WITH CHECK (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid)',
      t
    );
  END LOOP;
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'dcontact_app') THEN
    GRANT SELECT, INSERT, UPDATE ON ob_preview_campaigns, ob_preview_records TO dcontact_app;
    GRANT SELECT, INSERT ON ob_preview_events TO dcontact_app;
    REVOKE DELETE ON ob_preview_campaigns, ob_preview_records FROM dcontact_app;
    REVOKE UPDATE, DELETE ON ob_preview_events FROM dcontact_app;
  END IF;
END $$;

-- A preview call records its result like an inbound call of the same queue (VOICE_NOTE_V1 when the queue uses it)
CREATE OR REPLACE FUNCTION stamp_voice_wrapup_policy() RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE queue_policy TEXT;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.voice_wrapup_policy IS DISTINCT FROM OLD.voice_wrapup_policy THEN
      RAISE EXCEPTION 'WRAPUP_POLICY_IMMUTABLE' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.channel = 'VOICE' AND NEW.queue_id IS NOT NULL
     AND (NEW.direction = 'INBOUND' OR NEW.metadata->>'source' IN ('AGENT_CALLBACK', 'OUTBOUND_PREVIEW')) THEN
    SELECT voice_wrapup_policy INTO queue_policy FROM queues
      WHERE tenant_id = NEW.tenant_id AND id = NEW.queue_id FOR SHARE;
    IF queue_policy = 'VOICE_NOTE_V1' THEN
      NEW.voice_wrapup_policy := 'VOICE_NOTE_V1';
    ELSE
      NEW.voice_wrapup_policy := 'LEGACY';
    END IF;
  ELSIF NEW.channel IN ('WEBCHAT', 'LINE') THEN
    NEW.voice_wrapup_policy := 'VOICE_NOTE_V1';
  ELSE
    NEW.voice_wrapup_policy := 'LEGACY';
  END IF;
  RETURN NEW;
END $$;

COMMIT;
