CREATE TABLE ic_attachments (
  tenant_id uuid NOT NULL REFERENCES tenants (id),
  id uuid NOT NULL,
  uploader_id uuid NOT NULL,
  team_message boolean NOT NULL,
  scope_id uuid NOT NULL,
  message_id uuid,
  file_name text NOT NULL,
  content_type text NOT NULL,
  size_bytes int NOT NULL CHECK (size_bytes BETWEEN 1 AND 20000000),
  sha256 text NOT NULL,
  state text NOT NULL CHECK (state IN ('UPLOADING', 'PENDING_SCAN', 'READY', 'REJECTED')),
  scan_attempts int NOT NULL DEFAULT 0,
  scan_after timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP + INTERVAL '1 day',
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, uploader_id) REFERENCES users (tenant_id, id)
);

CREATE INDEX ic_attachments_messages ON ic_attachments
  (tenant_id, team_message, scope_id, uploader_id, message_id);
CREATE INDEX ic_attachments_expiry ON ic_attachments (tenant_id, expires_at);

CREATE TABLE ic_attachment_audit (
  tenant_id uuid NOT NULL REFERENCES tenants (id),
  id uuid NOT NULL,
  actor_id uuid NOT NULL,
  attachment_id uuid NOT NULL,
  action text NOT NULL CHECK (action IN ('UPLOAD', 'DOWNLOAD')),
  request_ip text,
  created_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (tenant_id, id)
);

ALTER TABLE ic_attachments ENABLE ROW LEVEL SECURITY;
ALTER TABLE ic_attachments FORCE ROW LEVEL SECURITY;
CREATE POLICY ic_attachment_tenant ON ic_attachments AS RESTRICTIVE USING (
  tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
);
CREATE POLICY ic_attachment_read ON ic_attachments FOR SELECT USING (
  current_setting('app.chat_maintenance', true) = 'on'
  OR (
    expires_at > CURRENT_TIMESTAMP
    AND (
      (message_id IS NULL AND uploader_id = nullif(current_setting('app.chat_user_id', true), '')::uuid)
      OR (
        team_message AND EXISTS (
          SELECT 1 FROM ic_team_messages m WHERE m.tenant_id = ic_attachments.tenant_id AND m.team_id = ic_attachments.scope_id
            AND m.sender_id = ic_attachments.uploader_id AND m.client_message_id = ic_attachments.message_id
        )
      ) OR (
        NOT team_message AND EXISTS (
          SELECT 1 FROM ic_direct_messages m WHERE m.tenant_id = ic_attachments.tenant_id AND m.recipient_id = ic_attachments.scope_id
            AND m.sender_id = ic_attachments.uploader_id AND m.client_message_id = ic_attachments.message_id
        )
      )
    )
  )
);
CREATE POLICY ic_attachment_insert ON ic_attachments FOR INSERT WITH CHECK (
  uploader_id = nullif(current_setting('app.chat_user_id', true), '')::uuid AND message_id IS NULL AND state = 'UPLOADING'
);
CREATE POLICY ic_attachment_update ON ic_attachments FOR UPDATE USING (
  current_setting('app.chat_maintenance', true) = 'on'
  OR (uploader_id = nullif(current_setting('app.chat_user_id', true), '')::uuid AND message_id IS NULL
      AND expires_at > CURRENT_TIMESTAMP)
) WITH CHECK (
  current_setting('app.chat_maintenance', true) = 'on'
  OR uploader_id = nullif(current_setting('app.chat_user_id', true), '')::uuid
);
-- Only the scan job decides READY or REJECTED, and a file's bytes are fixed once uploaded
CREATE FUNCTION ic_attachment_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('app.chat_maintenance', true) IS DISTINCT FROM 'on' AND (
    (NEW.state IS DISTINCT FROM OLD.state AND NEW.state NOT IN ('UPLOADING', 'PENDING_SCAN'))
    OR (OLD.state <> 'UPLOADING' AND (NEW.sha256 IS DISTINCT FROM OLD.sha256
        OR NEW.size_bytes IS DISTINCT FROM OLD.size_bytes))
  ) THEN
    RAISE EXCEPTION 'ic_attachments state is set by the scan job' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER ic_attachment_guard BEFORE UPDATE ON ic_attachments
  FOR EACH ROW EXECUTE FUNCTION ic_attachment_guard();
CREATE POLICY ic_attachment_expiry ON ic_attachments FOR DELETE USING (
  current_setting('app.chat_maintenance', true) = 'on' AND expires_at <= CURRENT_TIMESTAMP
);

ALTER TABLE ic_attachment_audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE ic_attachment_audit FORCE ROW LEVEL SECURITY;
CREATE POLICY ic_audit_insert ON ic_attachment_audit FOR INSERT WITH CHECK (
  tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
  AND actor_id = nullif(current_setting('app.chat_user_id', true), '')::uuid
);
CREATE POLICY ic_audit_retention ON ic_attachment_audit USING (
  current_setting('app.chat_maintenance', true) = 'on'
  AND tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
  AND created_at < CURRENT_TIMESTAMP - INTERVAL '180 days'
);

ALTER TABLE ic_direct_messages DROP CONSTRAINT ic_direct_messages_body_check,
  ADD CHECK (char_length(body) <= 4000);
ALTER TABLE ic_team_messages DROP CONSTRAINT ic_team_messages_body_check,
  ADD CHECK (char_length(body) <= 4000);

CREATE POLICY ic_dm_age ON ic_direct_messages AS RESTRICTIVE FOR SELECT USING (
  created_at >= CURRENT_TIMESTAMP - INTERVAL '180 days' OR current_setting('app.chat_maintenance', true) = 'on'
);
CREATE POLICY ic_team_age ON ic_team_messages AS RESTRICTIVE FOR SELECT USING (
  created_at >= CURRENT_TIMESTAMP - INTERVAL '180 days' OR current_setting('app.chat_maintenance', true) = 'on'
);
CREATE POLICY ic_dm_maintenance_select ON ic_direct_messages FOR SELECT USING (
  tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
  AND current_setting('app.chat_maintenance', true) = 'on'
  AND created_at < CURRENT_TIMESTAMP - INTERVAL '180 days'
);
CREATE POLICY ic_dm_retention ON ic_direct_messages FOR DELETE USING (
  tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
  AND current_setting('app.chat_maintenance', true) = 'on'
  AND created_at < CURRENT_TIMESTAMP - INTERVAL '180 days'
);
DROP POLICY ic_team_member ON ic_team_messages;
CREATE POLICY ic_team_member ON ic_team_messages AS RESTRICTIVE USING (
  tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
  AND (
    (current_setting('app.chat_maintenance', true) = 'on' AND created_at < CURRENT_TIMESTAMP - INTERVAL '180 days')
    OR EXISTS (
      SELECT 1 FROM users u JOIN teams t ON t.tenant_id = u.tenant_id AND t.id = u.team_id AND t.is_active
      WHERE u.tenant_id = ic_team_messages.tenant_id AND u.team_id = ic_team_messages.team_id
        AND u.id = nullif(current_setting('app.chat_user_id', true), '')::uuid AND u.is_active
    )
  )
);
CREATE POLICY ic_team_retention ON ic_team_messages FOR DELETE USING (
  current_setting('app.chat_maintenance', true) = 'on'
  AND created_at < CURRENT_TIMESTAMP - INTERVAL '180 days'
);
CREATE POLICY ic_read_retention ON ic_message_reads USING (
  current_setting('app.chat_maintenance', true) = 'on'
  AND tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
);

GRANT SELECT, INSERT, UPDATE, DELETE ON ic_attachments TO dcontact_app;
GRANT INSERT, SELECT, DELETE ON ic_attachment_audit TO dcontact_app;
GRANT DELETE ON ic_direct_messages, ic_team_messages, ic_message_reads TO dcontact_app;
