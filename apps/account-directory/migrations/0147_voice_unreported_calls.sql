-- DAEX Voice calls that never sent `POST /voice/usage` (`src/daexVoice.ts`).
-- When a call's $0.25 hold expires with no report, the cron counts the hold as
-- spend and keeps the amount here, so a late report replaces it instead of
-- adding to it.
--
-- `grounded_searches`: Google searches the voice ran. Google bills each one, so
-- they are part of `estimated_cost_micros` and named in the owner's cost report.
--
-- Additive only: apply this migration before deploying the Worker that reads it.
alter table voice_sessions add column provisional_cost_micros integer not null default 0;
alter table voice_usage_days add column grounded_searches integer not null default 0;
