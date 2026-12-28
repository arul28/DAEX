-- DAEX as a Gravity advertiser (src/cloud/gravityAdvertiser.ts): tracks
-- whether an account's second-day agent return (`ReturnedSecondDay`) has been
-- reported, so a later return is never counted twice, and keeps the latest
-- run time on pending pre-signup rows so a delayed sign-up webhook still
-- credits a qualifying second-day return. Additive only: apply this migration
-- first, then deploy the Worker.
alter table ad_attributions add column returned_second_day_at integer;
alter table ad_first_agent_runs add column last_ran_at integer;
