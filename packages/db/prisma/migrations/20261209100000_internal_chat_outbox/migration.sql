CREATE TABLE ic_event_outbox (
  id uuid NOT NULL,
  tenant_id uuid NOT NULL REFERENCES tenants (id),
  audience text NOT NULL CHECK (audience IN ('user', 'team')),
  audience_id uuid NOT NULL,
  event_type text NOT NULL CHECK (event_type IN ('message.sent', 'message.read')),
  created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX ic_event_outbox_pending ON ic_event_outbox (tenant_id, created_at, id);

ALTER TABLE ic_event_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE ic_event_outbox FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON ic_event_outbox USING (
  tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
);

GRANT SELECT, INSERT, DELETE ON ic_event_outbox TO dcontact_app;

CREATE TABLE ic_event_inbox (
  consumer_group text NOT NULL,
  tenant_id uuid NOT NULL REFERENCES tenants (id),
  event_id text NOT NULL,
  completed_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (consumer_group, tenant_id, event_id)
);

CREATE INDEX ic_event_inbox_expiry ON ic_event_inbox (tenant_id, completed_at);

ALTER TABLE ic_event_inbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE ic_event_inbox FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON ic_event_inbox USING (
  tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
);

GRANT SELECT, INSERT, DELETE ON ic_event_inbox TO dcontact_app;
