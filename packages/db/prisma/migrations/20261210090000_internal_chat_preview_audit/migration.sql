-- #1111: opening a chat file preview is audited apart from a download
ALTER TABLE ic_attachment_audit
  DROP CONSTRAINT ic_attachment_audit_action_check,
  ADD CONSTRAINT ic_attachment_audit_action_check CHECK (action IN ('UPLOAD', 'DOWNLOAD', 'PREVIEW'));
