-- Disposable zero-token DAEX Cloud Verify runners (src/cloud/verifyCloudRunner.ts).
-- Kept strictly separate from `cloud_computers`: never hydrated with personal GitHub
-- tokens or the account vault, never counted toward the user's persistent computer
-- limit, and destroyed immediately on completion, cancellation, error, timeout, or sweep.
-- Additive only: apply before the Worker that reads it.

create table if not exists cloud_verify_runners (
  run_id text primary key,
  user_id text not null,
  repo_key text not null,
  repo text not null,
  instance_id text not null,
  -- 'linux' | 'full_vm' | 'mac'
  shape_kind text not null,
  -- 'default' | 'vm' | 'mac'
  instance_type text not null,
  size_id text not null,
  -- Shared scrubbed snapshot used to boot this box, or null on clean base template boot.
  snapshot_id text,
  snapshot_commit_sha text,
  snapshot_lockfile_fingerprint text,
  base_template_version text,
  channel text not null default 'stable',
  disk_gb integer not null default 4,
  -- 'provisioning' | 'booting' | 'running' | 'destroying' | 'destroyed' | 'failed'
  state text not null,
  -- Irreversible zero-token latch: 0 while on clean default branch before PR code touches disk;
  -- flipped atomically to 1 before any PR ref/SHA is fetched or checked out. Once 1, this
  -- instance is permanently ineligible for shared repo snapshot refresh.
  untrusted_code_seen integer not null default 0,
  -- 1 when an async sandbox review driver is live and monitored by the minute cron.
  async_driver integer not null default 0,
  -- SHA-256 of the single-run scoped callback token (never a Clerk session, never vault access).
  runner_token_hash text not null,
  -- Destroy coordination & hard wall-clock deadline enforced by the minute orphan reaper.
  destroy_requested_at integer,
  destroyed_at integer,
  expires_at integer not null,
  error text,
  created_at integer not null,
  updated_at integer not null
);

create index if not exists idx_cloud_verify_runners_live
  on cloud_verify_runners (state, expires_at) where destroyed_at is null;
create index if not exists idx_cloud_verify_runners_user
  on cloud_verify_runners (user_id, created_at desc);
create unique index if not exists idx_cloud_verify_runners_instance
  on cloud_verify_runners (instance_id);

-- Track disposable runner attachment, fallback origin, and monotonic credit settlement
-- into `cloud_accounts.used_milli` (idempotent across concurrent update/cancel/reap races).
alter table cloud_verify_runs add column runner_instance_id text;
alter table cloud_verify_runs add column fallback_to_cloud integer not null default 0;
alter table cloud_verify_runs add column billed_milli integer not null default 0;

-- Authoritative default branch from GitHub (`repository.default_branch`), enforcing clean-default-branch-only snapshot piggyback.
alter table cloud_verify_repos add column default_branch text;
