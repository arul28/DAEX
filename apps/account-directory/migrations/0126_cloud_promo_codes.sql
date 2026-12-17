-- Promo codes for DAEX Cloud credits, one per ad theme (src/cloud/promoCodes.ts;
-- README "Referrals and the free plan"). Additive only: apply this migration
-- before deploying the Worker.

-- The codes. `code` is upper case with no spaces or dashes, 4 to 24 letters and
-- digits, and never the shape of a friend's invite code (eight characters of
-- the invite alphabet), so one box takes both. `milli` is in thousandths of a
-- Small-hour, like `cloud_earned_hours`: 30000 shows as 300 credits.
-- `enabled` 0 stops new uses at once; `max_uses` null means no cap. Both are
-- changed with `scripts/cloud-owner.mjs promo`, with no deploy.
create table if not exists cloud_promo_codes (
  code text primary key,
  milli integer not null check (milli > 0),
  enabled integer not null default 1,
  max_uses integer check (max_uses is null or max_uses >= 0),
  created_at integer not null,
  updated_at integer not null
);

-- Who used which code. One row per account, never changed to another code: the
-- primary key holds under two requests at once, and each insert also checks
-- `cloud_referrals` (and the referral's insert checks this table), so an
-- account has a friend's invite or a promo code, never both.
-- `milli` is the amount promised when the code was accepted.
-- `state`: 'pending' until the account first uses DAEX Cloud, then 'paid' or
-- 'refused' (`reason` says why). `pay_token` names the one request that paid.
create table if not exists cloud_promo_redemptions (
  user_id text primary key,
  code text not null,
  milli integer not null,
  state text not null default 'pending',
  reason text,
  redeemed_at integer not null,
  decided_at integer,
  pay_token text
);
create index if not exists idx_cloud_promo_redemptions_code on cloud_promo_redemptions (code, state);

-- Computers (the HMAC of `cloud_account_computers`) of an account whose promo
-- code paid, seen before or after: each pays for one account. Kept when the account is
-- deleted, re-keyed to its hash, so making it again doesn't pay again.
create table if not exists cloud_promo_computers (
  computer_hash text primary key,
  user_id text not null,
  claimed_at integer not null
);
create index if not exists idx_cloud_promo_computers_user on cloud_promo_computers (user_id);

insert or ignore into cloud_promo_codes (code, milli, enabled, max_uses, created_at, updated_at) values
  ('SHIPIOS', 30000, 1, null, 1797379200000, 1797379200000),
  ('CLOUDMAC', 30000, 1, null, 1797379200000, 1797379200000),
  ('FREECLOUD', 10000, 1, null, 1797379200000, 1797379200000),
  ('ALLFREE', 10000, 1, null, 1797379200000, 1797379200000);
