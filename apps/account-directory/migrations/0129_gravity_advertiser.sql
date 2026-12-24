-- DAEX as a Gravity advertiser (src/cloud/gravityAdvertiser.ts): the ad click
-- that brought an account, and the conversions DAEX reports to Gravity's
-- Conversions API. Additive only: apply this migration first, then deploy the
-- Worker. Nothing writes the first two tables for an account that neither
-- arrived from a Gravity ad nor signed up in the US or Canada with ad
-- measurement allowed (`organic`); the third holds only the time of a first
-- agent run, for 3 days. All are removed with the account (`accountErasure.ts`).

-- The Gravity ad click of an account's sign-up, as the web app passed it
-- (`unsafe_metadata.daex_gr`, re-checked in `gravityAttribution.ts`). One per
-- account, the first kept. `organic` 1: no ad click, but the web app marked the
-- sign-up for Gravity (`unsafe_metadata.daex_gm`: analytics on, no Global
-- Privacy Control, the US or Canada), so Gravity can match it to an ad the
-- person saw; `click_json` is then `{}`. `signup_ip` and `signup_user_agent` are the
-- sign-up's address and browser from Clerk, which Gravity expects with every event. `subscribed_at`: the first paid
-- plan was reported, so a later one is not. `first_agent_run_at`: the same for
-- the account's first agent run (`POST /cloud/first-agent-run`). Deleted 30 days after the click
-- (`runGravityAdvertiserCron`), past which Gravity attributes nothing.
create table if not exists ad_attributions (
  user_id text primary key,
  click_json text not null,
  organic integer not null default 0,
  visitor_id text,
  session_id text,
  client_context_json text,
  landing_url text,
  signup_ip text,
  signup_user_agent text,
  subscribed_at integer,
  first_agent_run_at integer,
  captured_at integer not null,
  created_at integer not null
);

create index if not exists idx_ad_attributions_captured
  on ad_attributions (captured_at);

-- Conversions waiting for (or past) their send. `event_key` is
-- `<event_name>:<event_id>`, so a second report of one conversion is a no-op.
-- `event_json` holds the event without the email, which is read from Clerk at
-- send time. A failed send is tried again inside Gravity's 48-hour dedupe
-- window, then given up. Rows are deleted 3 days after they were made.
create table if not exists ad_conversion_outbox (
  event_key text primary key,
  user_id text not null,
  event_json text not null,
  created_at integer not null,
  attempts integer not null default 0,
  next_attempt_at integer,
  sent_at integer,
  last_status text
);

create index if not exists idx_ad_conversion_outbox_due
  on ad_conversion_outbox (next_attempt_at)
  where next_attempt_at is not null;

create index if not exists idx_ad_conversion_outbox_user
  on ad_conversion_outbox (user_id);

create index if not exists idx_ad_conversion_outbox_created
  on ad_conversion_outbox (created_at);

-- An account's first agent run (`POST /cloud/first-agent-run`) that arrived
-- before its sign-up was recorded in `ad_attributions` (the sign-up webhook
-- came late or is being redelivered). Only the time; reported once the sign-up
-- lands (`signupAnalytics.ts`, and the cron), then deleted. Never sent on its
-- own; deleted after 3 days and with the account.
create table if not exists ad_first_agent_runs (
  user_id text primary key,
  ran_at integer not null
);

create index if not exists idx_ad_first_agent_runs_ran
  on ad_first_agent_runs (ran_at);
