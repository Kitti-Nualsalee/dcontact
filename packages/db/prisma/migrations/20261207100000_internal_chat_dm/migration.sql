CREATE TABLE ic_direct_messages (
  tenant_id uuid NOT NULL,
  sender_id uuid NOT NULL,
  recipient_id uuid NOT NULL,
  client_message_id uuid NOT NULL,
  body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 4000),
  created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, sender_id, client_message_id),
  FOREIGN KEY (tenant_id, sender_id) REFERENCES users (tenant_id, id),
  FOREIGN KEY (tenant_id, recipient_id) REFERENCES users (tenant_id, id),
  CHECK (sender_id <> recipient_id)
);

CREATE INDEX ic_dm_sender_history ON ic_direct_messages
  (tenant_id, sender_id, created_at DESC, client_message_id DESC);
CREATE INDEX ic_dm_recipient_history ON ic_direct_messages
  (tenant_id, recipient_id, created_at DESC, client_message_id DESC);

ALTER TABLE ic_direct_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE ic_direct_messages FORCE ROW LEVEL SECURITY;

CREATE POLICY ic_dm_participant_read ON ic_direct_messages FOR SELECT USING (
  tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
  AND nullif(current_setting('app.chat_user_id', true), '')::uuid IN (sender_id, recipient_id)
);
CREATE POLICY ic_dm_sender_insert ON ic_direct_messages FOR INSERT WITH CHECK (
  tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
  AND sender_id = nullif(current_setting('app.chat_user_id', true), '')::uuid
);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'dcontact_app') THEN
    GRANT SELECT, INSERT ON ic_direct_messages TO dcontact_app;
  END IF;
END $$;
