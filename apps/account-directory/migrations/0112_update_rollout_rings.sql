-- App-agnostic staged rollout rings, account-wide update tracks, instant kill switch
-- (release revocations + rollout halts), fleet running_version heartbeat column, and
-- DAEX Cloud per-computer DB health/compat metadata (side table; cloud_computers is at
-- D1's 99-column ceiling).
--
-- Additive only: apply this migration before deploying the Worker that reads/writes it.

create table if not exists update_rings (
  app_id text not null default 'daex',
  track text not null check (track in ('stable', 'beta')),
  ring_name text not null,
  platform text not null,
  target_version text not null,
  manifest_yml text,
  manifest_json text,
  updated_at integer not null,
  primary key (app_id, track, ring_name, platform)
);

create index if not exists idx_update_rings_app_target
  on update_rings (app_id, target_version);

create table if not exists account_update_rings (
  app_id text not null default 'daex',
  user_id text not null,
  ring_name text not null,
  assigned_at integer not null,
  note text,
  primary key (app_id, user_id)
);

create index if not exists idx_account_update_rings_app_ring
  on account_update_rings (app_id, ring_name);

create table if not exists account_update_tracks (
  user_id text not null primary key,
  track text not null check (track in ('stable', 'beta')),
  updated_at integer not null
);

create table if not exists revoked_releases (
  app_id text not null default 'daex',
  version text not null,
  platform text not null default '*',
  reason text,
  revoked_at integer not null,
  primary key (app_id, version, platform)
);

create table if not exists rollout_halts (
  app_id text not null default 'daex',
  track text not null check (track in ('stable', 'beta', '*')),
  ring_name text not null default '*',
  halted integer not null default 1 check (halted in (0, 1)),
  reason text,
  updated_at integer not null,
  primary key (app_id, track, ring_name)
);

create table if not exists cloud_computer_update_meta (
  instance_id text not null primary key,
  db_compat_level integer,
  previous_db_compat_level integer,
  last_boot_db_healthy integer,
  last_boot_health_error text,
  last_boot_update_started_at integer,
  in_flight_started_at integer,
  updated_at integer not null
);

alter table machines add column running_version text;
