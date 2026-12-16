-- AM2.2 (#1259): what a queue asks of its Agents after the work: a time limit, and a note to start from.
-- Queues without a value keep today's behaviour: no limit, an empty note.
ALTER TABLE queue_disposition_settings
  ADD COLUMN wrapup_limit_sec integer,
  ADD COLUMN note_template text,
  ADD CONSTRAINT queue_disposition_settings_wrapup_limit_check
    CHECK (wrapup_limit_sec IS NULL OR wrapup_limit_sec BETWEEN 15 AND 1800),
  ADD CONSTRAINT queue_disposition_settings_note_template_check
    CHECK (note_template IS NULL OR char_length(note_template) BETWEEN 1 AND 1000),
  -- work closed by the limit is recorded with the default disposition when the Agent chose none
  ADD CONSTRAINT queue_disposition_settings_limit_needs_default
    CHECK (wrapup_limit_sec IS NULL OR default_disposition_id IS NOT NULL);

-- Work the limit closed may have no note; everything an Agent saves still needs one.
ALTER TABLE interaction_wrapup_results
  ADD COLUMN auto_closed boolean NOT NULL DEFAULT false,
  DROP CONSTRAINT interaction_wrapup_results_note_check,
  ADD CONSTRAINT interaction_wrapup_results_note_check
    CHECK (char_length(note) <= 2000 AND (auto_closed OR char_length(note) >= 1));

-- calls waiting for their wrap-up, read every few seconds
CREATE INDEX interactions_wrapup_idx ON interactions (tenant_id, ended_at) WHERE state = 'WRAPUP';
