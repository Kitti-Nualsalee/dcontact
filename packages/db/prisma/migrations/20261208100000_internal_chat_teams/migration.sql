CREATE TABLE ic_team_messages (
  tenant_id uuid NOT NULL,
  team_id uuid NOT NULL,
  sender_id uuid NOT NULL,
  client_message_id uuid NOT NULL,
  body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 4000),
  created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, sender_id, client_message_id),
  FOREIGN KEY (tenant_id, sender_id) REFERENCES users (tenant_id, id),
  FOREIGN KEY (tenant_id, team_id) REFERENCES teams (tenant_id, id)
);

CREATE INDEX ic_team_message_history ON ic_team_messages
  (tenant_id, team_id, created_at DESC, sender_id DESC, client_message_id DESC);

ALTER TABLE ic_team_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE ic_team_messages FORCE ROW LEVEL SECURITY;

CREATE POLICY ic_team_member ON ic_team_messages AS RESTRICTIVE USING (
  tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
  AND EXISTS (
    SELECT 1 FROM users u
    JOIN teams t ON t.tenant_id = u.tenant_id AND t.id = u.team_id AND t.is_active
    WHERE u.tenant_id = ic_team_messages.tenant_id AND u.team_id = ic_team_messages.team_id
      AND u.id = nullif(current_setting('app.chat_user_id', true), '')::uuid AND u.is_active
  )
);
CREATE POLICY ic_team_read ON ic_team_messages FOR SELECT USING (true);
CREATE POLICY ic_team_send ON ic_team_messages FOR INSERT WITH CHECK (
  sender_id = nullif(current_setting('app.chat_user_id', true), '')::uuid
);

CREATE TABLE ic_message_reads (
  tenant_id uuid NOT NULL,
  user_id uuid NOT NULL,
  team_message boolean NOT NULL,
  sender_id uuid NOT NULL,
  client_message_id uuid NOT NULL,
  PRIMARY KEY (tenant_id, user_id, team_message, sender_id, client_message_id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users (tenant_id, id)
);

ALTER TABLE ic_message_reads ENABLE ROW LEVEL SECURITY;
ALTER TABLE ic_message_reads FORCE ROW LEVEL SECURITY;

CREATE POLICY ic_message_read_owner ON ic_message_reads USING (
  tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
  AND user_id = nullif(current_setting('app.chat_user_id', true), '')::uuid
);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'dcontact_app') THEN
    GRANT SELECT, INSERT ON ic_team_messages, ic_message_reads TO dcontact_app;
  END IF;
END $$;
