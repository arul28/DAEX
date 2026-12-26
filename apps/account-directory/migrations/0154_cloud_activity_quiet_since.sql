-- Since when a computer's reports name no agent at work (`recordActivity`), null
-- while one works. A report alone can't say it: a computer with an agent CLI
-- open sends the same report again every ten minutes.
-- Additive only: apply this migration first, then deploy the Worker.
alter table cloud_computer_activity add column agents_quiet_since integer;
