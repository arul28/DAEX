-- When texting was set up, the same time the account's `bots.texting` setting
-- carries (`at`): it names one setup, so a text written for the last one is told
-- from the next one's. Null for a row set up before this.
-- Additive only: apply this migration first, then deploy the Worker.
alter table scout_texts add column set_up_at integer;
