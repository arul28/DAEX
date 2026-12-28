-- DAEX as a Gravity advertiser (src/cloud/gravityAdvertiser.ts): tracks
-- whether an account's second-day agent return (`ReturnedSecondDay`) has been
-- reported, so a later return is never counted twice. Additive only: apply
-- this migration first, then deploy the Worker.
alter table ad_attributions add column returned_second_day_at integer;
