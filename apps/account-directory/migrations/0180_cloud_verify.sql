-- DAEX Verify (src/cloud/verify.ts): reviews of pull requests that run on the
-- account's own computer. Additive only: apply before the Worker that reads it.

-- A repository's settings. `repo_key` is `owner/name` in lower case.
-- `config_json` holds names of secrets, never a value.
create table if not exists cloud_verify_repos (
  user_id text not null,
  repo_key text not null,
  repo text not null,
  enabled integer not null default 0,
  config_json text not null,
  -- 'fresh', 'stale', 'boot_failed' or 'none'.
  snapshot_health text not null default 'none',
  snapshot_sha text,
  snapshot_detail text,
  snapshot_checked_at integer,
  snapshot_refreshed_at integer,
  -- When GitHub last said that the account can push here.
  access_checked_at integer not null default 0,
  created_at integer not null,
  updated_at integer not null,
  primary key (user_id, repo_key)
);
-- One account reviews a repository at a time: two would post the same bug twice.
create unique index if not exists idx_cloud_verify_repos_enabled on cloud_verify_repos (repo_key) where enabled = 1;

create table if not exists cloud_verify_runs (
  run_id text primary key,
  user_id text not null,
  repo_key text not null,
  repo text not null,
  pr_number integer not null,
  pr_title text not null,
  pr_closed integer not null default 0,
  author text,
  is_fork integer not null,
  head_sha text not null,
  base_sha text not null,
  head_ref text not null,
  base_ref text not null,
  trigger_kind text not null,
  -- 'queued', 'running', 'completed', 'failed', 'cancelled' or 'skipped'.
  status text not null,
  target_json text not null,
  steps_json text not null,
  chats_json text not null default '[]',
  rechecks_json text not null default '[]',
  publish_json text,
  -- The computer that took it.
  machine_key text,
  lane_id text,
  -- The path filters it read with, set when a computer takes it: after a change of these the next review reads everything.
  scope_json text,
  credits_milli integer not null default 0,
  -- What an hour costs, and what the whole time cap would: a live review holds that much of the month's cap.
  rate_milli integer not null default 0,
  reserved_milli integer not null default 0,
  error text,
  superseded_by text,
  -- Set while the review is being posted: two posts on one pull request at once would each miss what the other writes.
  publishing_at integer,
  created_at integer not null,
  started_at integer,
  ended_at integer,
  updated_at integer not null
);
-- GitHub sends a delivery again, and two events can name one commit: one live run each.
create unique index if not exists idx_cloud_verify_runs_live on cloud_verify_runs (user_id, repo_key, pr_number, head_sha) where status in ('queued', 'running');
create index if not exists idx_cloud_verify_runs_user on cloud_verify_runs (user_id, created_at desc);
create index if not exists idx_cloud_verify_runs_pull on cloud_verify_runs (user_id, repo_key, pr_number, created_at desc);

-- The newest that GitHub said about a pull request, reviewed or not: an event older than this came late.
create table if not exists cloud_verify_pulls (
  user_id text not null,
  repo_key text not null,
  pr_number integer not null,
  head_sha text not null,
  closed integer not null default 0,
  -- GitHub's own time of that change.
  changed_at integer not null,
  primary key (user_id, repo_key, pr_number)
);

create table if not exists cloud_verify_findings (
  run_id text not null,
  finding_id text not null,
  user_id text not null,
  repo_key text not null,
  pr_number integer not null,
  -- The worst first, as the computer sent them.
  place integer not null,
  tier text not null,
  severity text not null,
  finding_json text not null,
  thread_id text,
  -- 'intended_behavior', 'helpful' or null.
  feedback text,
  resolved_at integer,
  created_at integer not null,
  primary key (run_id, finding_id)
);
create index if not exists idx_cloud_verify_findings_pull on cloud_verify_findings (user_id, repo_key, pr_number, finding_id);

-- What Verify learned about a repository: the person reads, changes and deletes each.
create table if not exists cloud_verify_memory_rules (
  user_id text not null,
  repo_key text not null,
  rule_id text not null,
  text text not null,
  source_run_id text,
  source_finding_id text,
  created_at integer not null,
  primary key (user_id, repo_key, rule_id)
);
