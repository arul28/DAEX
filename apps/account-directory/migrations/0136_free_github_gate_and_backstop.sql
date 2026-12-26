-- Rolling 24-hour unverified-account spend tracker ($25 warn, $50 auto-tighten),
-- cf-connecting-ip /64 hashed per-IP rate limiting, and email/IP owner blocks.

-- Rolling hourly spend buckets across all unverified accounts (no GitHub claim, no card, free plan).
-- bucket_hour = floor(epoch_ms / 3600000).
create table if not exists cloud_unverified_spend_buckets (
  bucket_hour integer not null,
  -- compute | free_models | artifacts | revyl
  kind text not null,
  micros integer not null default 0,
  updated_at integer not null,
  primary key (bucket_hour, kind)
);

-- Per-account unverified spend in the last 24h (powers top-5 offenders in $25/$50 owner emails).
create table if not exists cloud_unverified_account_spend (
  bucket_hour integer not null,
  user_id text not null,
  micros integer not null default 0,
  primary key (bucket_hour, user_id)
);

create index if not exists cloud_unverified_account_spend_hour
  on cloud_unverified_account_spend(bucket_hour);

-- Hashed /32 (IPv4) or /64 (IPv6) prefix tracking for unverified accounts only.
-- Never populated from Clerk webhook IPs; populated exclusively from cf-connecting-ip.
create table if not exists cloud_unverified_ip_accounts (
  ip_prefix_hash text not null,
  user_id text not null,
  created_at integer not null,
  primary key (ip_prefix_hash, user_id)
);

create index if not exists cloud_unverified_ip_accounts_prefix_time
  on cloud_unverified_ip_accounts(ip_prefix_hash, created_at);

create table if not exists cloud_unverified_ip_windows (
  ip_prefix_hash text not null,
  window_hour integer not null,
  -- hosted_create | cloud_create | free_model_turn
  kind text not null,
  count integer not null default 0,
  primary key (ip_prefix_hash, window_hour, kind)
);

-- Extend owner block list so email-only accounts (no GitHub, no card) can be blocked by identity too.
alter table cloud_blocks add column email_hash text;
alter table cloud_blocks add column ip_prefix_hash text;

create index if not exists cloud_blocks_email_hash
  on cloud_blocks(email_hash) where email_hash is not null;

create index if not exists cloud_blocks_ip_prefix_hash
  on cloud_blocks(ip_prefix_hash) where ip_prefix_hash is not null;

-- High-water marks for cumulative provider counters (including an open compute stretch).
create table cloud_unverified_meters (
  user_id text not null, kind text not null, source text not null,
  micros integer not null, updated_at integer not null,
  primary key (user_id, kind, source)
);
create index cloud_unverified_meters_age on cloud_unverified_meters(updated_at);
create index cloud_unverified_ip_user on cloud_unverified_ip_accounts(user_id, created_at);
alter table cloud_accounts add column unverified_admitted_at integer;
