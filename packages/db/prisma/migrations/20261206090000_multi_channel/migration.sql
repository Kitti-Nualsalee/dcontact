-- #1095 Several channels per tenant: more than one web chat widget and more than one LINE Official Account,
-- each with a name and an optional icon. The Agent's chat limit is the Agent's, shared by every chat channel,
-- so it moves from the widget to a tenant setting. The old webchat_widgets.max_chats_per_agent column stays
-- (nothing reads it any more) so this migration drops no data.

DROP INDEX webchat_widgets_one_per_tenant;
DROP INDEX line_channels_one_per_tenant;

ALTER TABLE webchat_widgets
  ADD COLUMN display_name text,
  ADD COLUMN icon bytea,
  ADD COLUMN icon_mime text,
  ADD COLUMN icon_updated_at timestamptz(3);
UPDATE webchat_widgets SET display_name = 'Web Chat';
ALTER TABLE webchat_widgets
  ALTER COLUMN display_name SET DEFAULT 'Web Chat',
  ALTER COLUMN display_name SET NOT NULL,
  ADD CONSTRAINT webchat_widgets_display_name_check CHECK (char_length(display_name) BETWEEN 1 AND 60),
  ADD CONSTRAINT webchat_widgets_icon_check CHECK (
    (icon IS NULL) = (icon_mime IS NULL) AND (icon IS NULL) = (icon_updated_at IS NULL)
    AND (icon IS NULL OR (octet_length(icon) <= 65536
      AND icon_mime IN ('image/png', 'image/jpeg', 'image/webp'))));

ALTER TABLE line_channels
  ADD COLUMN display_name text,
  ADD COLUMN icon bytea,
  ADD COLUMN icon_mime text,
  ADD COLUMN icon_updated_at timestamptz(3);
UPDATE line_channels SET display_name = COALESCE(NULLIF(left(btrim(bot_name), 60), ''), 'LINE');
ALTER TABLE line_channels
  ALTER COLUMN display_name SET DEFAULT 'LINE',
  ALTER COLUMN display_name SET NOT NULL,
  ADD CONSTRAINT line_channels_display_name_check CHECK (char_length(display_name) BETWEEN 1 AND 60),
  ADD CONSTRAINT line_channels_icon_check CHECK (
    (icon IS NULL) = (icon_mime IS NULL) AND (icon IS NULL) = (icon_updated_at IS NULL)
    AND (icon IS NULL OR (octet_length(icon) <= 65536
      AND icon_mime IN ('image/png', 'image/jpeg', 'image/webp'))));

-- The same LINE Channel ID is one Official Account: it may be added once per tenant. Rows saved before the
-- Admin typed an ID have an empty one and are left out.
CREATE UNIQUE INDEX line_channels_line_channel_id_key
  ON line_channels(tenant_id, line_channel_id) WHERE line_channel_id <> '';

-- A bot (the destination of a webhook) is one Official Account: a second row with the same bot would answer
-- the same webhooks twice.
CREATE UNIQUE INDEX line_channels_bot_user_id_key
  ON line_channels(tenant_id, bot_user_id) WHERE bot_user_id IS NOT NULL;

-- Chat settings shared by every chat channel of the tenant.
CREATE TABLE tenant_chat_settings (
  tenant_id uuid NOT NULL PRIMARY KEY REFERENCES tenants(id) ON DELETE RESTRICT,
  max_chats_per_agent integer NOT NULL DEFAULT 3,
  revision integer NOT NULL DEFAULT 1,
  updated_by_user_id uuid,
  updated_at timestamptz(3) NOT NULL DEFAULT now(),
  CONSTRAINT tenant_chat_settings_capacity_check CHECK (max_chats_per_agent BETWEEN 1 AND 10)
);
-- The value the tenant already had on its widget.
INSERT INTO tenant_chat_settings (tenant_id, max_chats_per_agent)
  SELECT DISTINCT ON (tenant_id) tenant_id, max_chats_per_agent
  FROM webchat_widgets ORDER BY tenant_id, created_at, id;

-- Who changed the setting. Append-only for the application role.
CREATE TABLE tenant_chat_settings_audit_events (
  id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  actor_user_id uuid NOT NULL,
  action text NOT NULL CHECK (action IN ('CREATED', 'UPDATED')),
  changed_keys text[] NOT NULL DEFAULT '{}',
  before jsonb,
  after jsonb NOT NULL,
  correlation_id text NOT NULL,
  occurred_at timestamptz(3) NOT NULL DEFAULT now()
);
CREATE INDEX tenant_chat_settings_audit_events_tenant_idx
  ON tenant_chat_settings_audit_events(tenant_id, occurred_at DESC);

-- Row level security, as for the LINE tables: forced, and an unset tenant sees nothing.
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['tenant_chat_settings', 'tenant_chat_settings_audit_events'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid) WITH CHECK (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid)',
      t);
  END LOOP;
END $$;

DO $$ BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'dcontact_app') THEN
    GRANT SELECT, INSERT, UPDATE ON tenant_chat_settings TO dcontact_app;
    GRANT SELECT, INSERT ON tenant_chat_settings_audit_events TO dcontact_app;
  END IF;
END $$;
