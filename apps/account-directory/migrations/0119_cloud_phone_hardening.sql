-- Hardening pass for multi-slot cloud phones, atomic billing/extensions, durable deletion & start recovery.
alter table cloud_accounts add column phone_allowance_gen integer not null default 0;
alter table cloud_phones add column provider_seen_at integer;
alter table cloud_phones add column extend_claim integer;
alter table cloud_phones add column extend_version integer not null default 0;
alter table cloud_phones add column pending_extend_minutes integer;
alter table cloud_phones add column pending_extend_key text;
alter table cloud_phones add column pending_extend_base_max integer;
alter table cloud_phones add column pending_extend_target_max integer;
alter table cloud_phones add column pending_extend_target_stop integer;
alter table cloud_phones add column stopping_at integer;
alter table cloud_phones add column requested_stop_at integer;
alter table cloud_phone_slots add column nomac_label text;

create index if not exists idx_cloud_phone_slots_nomac_label
  on cloud_phone_slots (nomac_label)
  where nomac_label is not null;

-- Durable NoMac label deletion obligations for starts that raced account deletion.
create table if not exists cloud_phone_label_deletes (
  label text primary key,
  created_at integer not null,
  retain_until integer not null default 0,
  attempts integer not null default 0,
  next_attempt_at integer not null default 0
);

create index if not exists idx_cloud_phone_label_deletes_next
  on cloud_phone_label_deletes (next_attempt_at, created_at);

-- Durable per-slot start reservations written before provider dispatch and cleared atomically with savePhone.
create table if not exists cloud_phone_start_reservations (
  user_id text not null,
  slot text not null,
  provider text not null,
  device text,
  idempotency_key text not null,
  label text,
  provider_phone_id text,
  requested_minutes integer,
  rate_milli integer,
  deleted_tombstone integer not null default 0,
  attempts integer not null default 0,
  next_attempt_at integer not null default 0,
  claim_token text,
  claim_until integer,
  created_at integer not null,
  updated_at integer not null,
  primary key (user_id, slot)
);

create index if not exists idx_cloud_phone_start_reservations_updated
  on cloud_phone_start_reservations (next_attempt_at, created_at);

-- Serializes account-level Revyl StoreKit mutations against concurrent slot starts.
create table if not exists cloud_phone_storekit_locks (
  user_id text primary key,
  lock_token text not null,
  locked_until integer not null
);
