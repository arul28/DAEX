-- DAEX Free Models' daily allowance (`src/cloud/freeModelsBar.ts`): one bar
-- per account and UTC day, in place of a limit on the paid fallback alone.
-- Additive only: apply this migration first, then deploy the Worker. An older
-- Worker never reads these.

-- The allowance a call on DAEX's own key may use, held from before it goes
-- until it ends, one row per call. `cloud_free_model_spend.micros` is money
-- spent only, so the bar a person sees moves once per call, by its real cost.
-- A hold nobody settled (the Worker died, a plain call's answer was lost)
-- counts as spent after 15 minutes. `stopped_at`: the answer ended without its
-- cost (the person stopped it), and the minute cron settles the hold from the
-- upstream's record of `generation_id`. Pruned with the day's spend; an
-- account's rows go with the account.
create table if not exists cloud_free_model_holds (
  id text primary key,
  day text not null,
  user_id text not null,
  micros integer not null,
  created_at integer not null,
  alias text,
  generation_id text,
  stopped_at integer
);
create index if not exists cloud_free_model_holds_account on cloud_free_model_holds (user_id, day);
create index if not exists cloud_free_model_holds_stopped on cloud_free_model_holds (stopped_at) where stopped_at is not null;

-- What the day's calls on Gravity took off the bar, in micros: a share
-- (`free_models_gravity_weight_pct`) of what their tokens would have cost.
-- Never money DAEX paid.
alter table cloud_free_model_spend add column gravity_micros integer not null default 0;
