-- Free-tier guardrails for DAEX Free Models and Free computers. Additive only:
-- apply before the Worker that reads it. The Worker before it names its columns
-- in every write to `cloud_free_model_meters`, so the new ones are safe there.

-- The no-ads guard (`freeModelsMeter.ts`): turns in a row whose card request
-- Gravity answered with no ad, back to 0 at any real ad. And DAEX's own money
-- spent with no card asked for, beside the meter's calls and tokens, with the
-- account's last card request, which covers the money of the half hour after it.
alter table cloud_free_model_meters add column no_fill_streak integer not null default 0;
alter table cloud_free_model_meters add column own_key_micros integer not null default 0;
alter table cloud_free_model_meters add column card_at integer;

-- The cap for every account together reads a day's holds, a running call's at
-- the most it can cost (`freeModelsBar.ts` `holdAllowance`). `checked_at`: when
-- the minute cron last asked what a stopped answer cost, so each gets its turn.
-- The default is the longest answer of the dearest model (32K tokens of Sol, 32
-- cents): for the holds already here, and those the Worker before it still
-- writes until the new one runs, which writes its own.
alter table cloud_free_model_holds add column most_micros integer not null default 320000;
alter table cloud_free_model_holds add column checked_at integer;
create index if not exists cloud_free_model_holds_day on cloud_free_model_holds (day);

-- The networks a Free account's own devices came from in the last week, as a
-- keyed hash of the address or its IPv6 /64 (`freeNetworks.ts`). It holds every
-- Free account, with GitHub or a card too; `cloud_unverified_ip_accounts` keeps
-- counting the accounts with neither for its own hourly and daily limits.
-- `counts`: 0 on a row copied from there (below), which makes no network crowded.
create table if not exists cloud_free_ip_accounts (
  ip_prefix_hash text not null,
  user_id text not null,
  seen_at integer not null,
  counts integer not null default 1,
  primary key (ip_prefix_hash, user_id)
);
create index if not exists cloud_free_ip_accounts_prefix_seen on cloud_free_ip_accounts (ip_prefix_hash, seen_at);
create index if not exists cloud_free_ip_accounts_user on cloud_free_ip_accounts (user_id, seen_at);
-- It starts with what the last week already noted, so an owner's block knows the
-- network of an account not seen since. Only what was noted before the account's
-- first cloud computer: a later one can be DAEX Cloud's own address, which many
-- accounts share, and its hash can't tell. Nor can it tell the one hash that
-- requests with no address all shared there, so these rows join no accounts.
insert or ignore into cloud_free_ip_accounts (ip_prefix_hash, user_id, seen_at, counts)
select ip_prefix_hash, user_id, created_at, 0 from cloud_unverified_ip_accounts noted
where not exists (select 1 from cloud_computers c where c.user_id = noted.user_id and c.created_at < noted.created_at);

-- A Free computer that only timers woke since someone last used it: `idle_since`
-- is its idle clock from before the first of those wakes, which the idle cleanup
-- reads in place of `last_awake_at` (`idleCleanup.ts`). The row goes when someone
-- uses the computer. Its own table: `cloud_computers` is at D1's column limit.
create table if not exists cloud_timer_idle (
  instance_id text not null primary key,
  user_id text not null,
  idle_since integer not null,
  woke_at integer
);
create index if not exists cloud_timer_idle_user on cloud_timer_idle (user_id);

-- What DAEX's own model key spent on the account's DAEX Free Models that day:
-- the fifth part of `cost_micros`, beside those of 0155 and the iPhone's.
alter table cloud_account_days add column model_cost_micros integer not null default 0;
