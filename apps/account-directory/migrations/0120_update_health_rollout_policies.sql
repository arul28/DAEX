-- Traffic Cop update health check-ins, auto-brake and staged auto-promotion
-- (app-agnostic, `src/updates/healthReports.ts` and `src/updates/rolloutGuard.ts`).
--
-- update_health_reports: one row per machine per (app, track, version,
-- platform). `machine_hash` is SHA-256 over (app, account, machine key), made
-- by the server; no raw machine key, hostname or path is stored.
-- `account_hash` (SHA-256 of app and account) lets the auto-brake count
-- distinct accounts and caps how many rows one account touches an hour. A
-- machine that crash-loops still counts once. A failure (`rolled_back` /
-- `failed`) sticks over a later `healthy`, which only sets `recovered = 1`, so a bad
-- release is never masked by a retry. `ring_name` is the account's ring when
-- it reported (read on the server, never from the client). `in_audience` = 1
-- when that ring (or `default`, when the ring pins nothing for the platform)
-- serves the version as its full-update pin or layer offer (or, when neither
-- pins the platform, the upstream feed serves it); only those rows
-- drive the auto-brake and promotion, so nobody can report on a release they
-- were never offered. Once 1 it stays 1. `failure_reason` is a closed slug.
-- Rows past 30 days are pruned by the minute cron.
--
-- update_rollout_policies: per (app, track) switches and thresholds. No row
-- means the defaults below: observe-only (nothing is revoked or promoted;
-- the owner sees `would_trip` / `ready_to_promote`).
--
-- update_auto_brakes: ledger of each auto-brake revocation (and of an owner
-- revocation the brake would have made), kept at the current failing-account
-- count while revoked, so a version the owner unrevoked is not revoked again
-- unless a new account fails. Pruned with the check-ins after 30 days.
--
-- Additive only: apply this migration before deploying the Worker that reads it.

create table if not exists update_health_reports (
  app_id text not null default 'daex',
  track text not null check (track in ('stable', 'beta')),
  version text not null,
  platform text not null,
  machine_hash text not null,
  account_hash text not null,
  ring_name text not null default 'default',
  in_audience integer not null default 0 check (in_audience in (0, 1)),
  update_kind text not null check (update_kind in ('full', 'layer_fast', 'layer_renderer_only')),
  shell_version text,
  outcome text not null check (outcome in ('healthy', 'rolled_back', 'failed')),
  failure_reason text,
  recovered integer not null default 0 check (recovered in (0, 1)),
  reported_at integer not null,
  updated_at integer not null,
  primary key (app_id, track, version, platform, machine_hash)
);

create index if not exists idx_update_health_reports_updated
  on update_health_reports (updated_at);

create index if not exists idx_update_health_reports_account
  on update_health_reports (app_id, account_hash, updated_at);

create table if not exists update_rollout_policies (
  app_id text not null default 'daex',
  track text not null check (track in ('stable', 'beta')),
  auto_brake_enabled integer not null default 0 check (auto_brake_enabled in (0, 1)),
  auto_promote_enabled integer not null default 0 check (auto_promote_enabled in (0, 1)),
  brake_min_failures integer not null default 2,
  brake_failure_rate real not null default 0.1,
  brake_founder_single_failure integer not null default 0 check (brake_founder_single_failure in (0, 1)),
  founder_min_healthy integer not null default 2,
  founder_min_soak_ms integer not null default 7200000,
  friends_min_healthy integer not null default 5,
  friends_min_soak_ms integer not null default 21600000,
  updated_at integer not null,
  primary key (app_id, track)
);

create table if not exists update_auto_brakes (
  app_id text not null default 'daex',
  track text not null check (track in ('stable', 'beta')),
  version text not null,
  platform text not null,
  failed_count integer not null,
  total_count integer not null,
  reason text not null,
  braked_at integer not null,
  primary key (app_id, track, version, platform)
);
