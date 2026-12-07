-- Per-repo warm snapshots on Agent 37, strictly scoped to each account.
-- Server resolves (user_id, repo_key, setup_fingerprint, instance_type, region, channel)
-- to an opaque server-generated snapshot_name; clients never supply a template name.
create table if not exists cloud_repo_snapshots (
  id text primary key,
  user_id text not null,
  repo_key text not null,
  setup_fingerprint text not null default '',
  instance_type text not null,
  region text not null default '',
  snapshot_name text not null unique,
  snapshot_id text,
  revision integer not null default 0,
  base_template_version text not null,
  channel text not null default 'stable',
  commit_sha text,
  lockfile_fingerprint text,
  disk_gb integer not null,
  size_bytes integer,
  status text not null,
  source_instance_id text,
  fork_instance_id text,
  build_job_id text,
  error text,
  last_used_at integer not null,
  created_at integer not null,
  updated_at integer not null,
  unique (user_id, repo_key, setup_fingerprint, instance_type, region, channel)
);

create index if not exists idx_cloud_repo_snapshots_user
  on cloud_repo_snapshots (user_id, last_used_at desc);

create index if not exists idx_cloud_repo_snapshots_status
  on cloud_repo_snapshots (status, updated_at);

create index if not exists idx_cloud_repo_snapshots_stale
  on cloud_repo_snapshots (status, last_used_at);

create index if not exists idx_cloud_repo_snapshots_fork
  on cloud_repo_snapshots (fork_instance_id)
  where fork_instance_id is not null;

-- Launch-level snapshot metadata (used/eligible/buildQueued) for the first-launch notice.
alter table cloud_launches add column snapshot_info_json text;
