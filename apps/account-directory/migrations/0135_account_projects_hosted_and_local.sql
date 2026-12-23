-- Generalized project identity (local-only, DAEX-hosted, GitHub, future hosts)
-- and Cloudflare Artifacts repository tracking + 1-hour proxy tokens.

alter table account_projects add column stable_id text;
alter table account_projects add column storage_kind text not null default 'github';
alter table account_projects add column visibility_min_client text not null default 'legacy';

-- Backfill stable_id from existing numeric GitHub repo_id so all readers can
-- rely on stable_id uniformly.
update account_projects
   set stable_id = cast(repo_id as text)
 where repo_id is not null and stable_id is null;

create unique index if not exists account_projects_stable_id
  on account_projects(user_id, host, stable_id)
  where stable_id is not null and merged_into is null;

create index if not exists account_projects_user_vis_seq
  on account_projects(user_id, visibility_min_client, change_seq);

-- Pinned aliases (such as the original DAEX-hosted address after Publish to GitHub)
-- are never evicted by trimAliases().
alter table account_project_aliases add column pinned integer not null default 0;

-- DAEX-hosted Cloudflare Artifacts repositories (one per DAEX-backed ap_... row).
create table if not exists daex_hosted_repos (
  project_id text primary key,
  user_id text not null,
  slug text not null unique,
  namespace text not null,
  region text not null default 'unrestricted',
  -- active | frozen_for_publish | published_locked | pending_delete | deleted
  state text not null default 'active',
  size_bytes integer not null default 0,
  last_push_at integer,
  last_known_main_oid text,
  previous_main_oid text,
  frozen_at integer,
  published_at integer,
  published_github_repo_id integer,
  published_github_repo_key text,
  delete_after_at integer,
  deleted_at integer,
  hard_locked_at integer,
  hard_lock_reason text,
  created_at integer not null,
  updated_at integer not null
);

create index if not exists daex_hosted_repos_user_state
  on daex_hosted_repos(user_id, state);

create index if not exists daex_hosted_repos_cleanup
  on daex_hosted_repos(state, delete_after_at)
  where state in ('published_locked', 'pending_delete') and delete_after_at is not null;

create index if not exists daex_hosted_repos_frozen
  on daex_hosted_repos(frozen_at)
  where state = 'frozen_for_publish';

-- Crash-safe Publish-to-GitHub move records.
create table if not exists daex_hosted_repo_publish_moves (
  move_id text primary key,
  project_id text not null,
  user_id text not null,
  -- checking | target_created | bulk_copied | frozen | final_copied | switched | aborted
  state text not null,
  target_owner text not null,
  target_name text not null,
  target_private integer not null default 1,
  target_github_repo_id integer,
  verified_refs_json text,
  computers_confirmed_json text not null default '[]',
  frozen_at integer,
  switched_at integer,
  created_at integer not null,
  updated_at integer not null
);

create index if not exists daex_hosted_repo_publish_moves_project
  on daex_hosted_repo_publish_moves(project_id, updated_at);

-- Short-lived (1 hour) project-scoped Git proxy tokens for git.ade-app.dev.
-- Only HMAC-SHA-256 hashes are stored; plaintext never touches D1.
create table if not exists daex_git_tokens (
  token_hash text primary key,
  user_id text not null,
  project_id text not null,
  slug text not null,
  machine_key text,
  -- read | write
  scope text not null,
  created_at integer not null,
  expires_at integer not null,
  revoked_at integer
);

create index if not exists daex_git_tokens_user_active
  on daex_git_tokens(user_id, revoked_at, expires_at);

create index if not exists daex_git_tokens_project_active
  on daex_git_tokens(project_id, revoked_at, expires_at);

create index if not exists daex_git_tokens_expires
  on daex_git_tokens(expires_at);

-- Daily Artifacts operations & storage accounting (for quotas & cost tracking).
create table if not exists daex_hosted_usage_days (
  day text not null,
  user_id text not null,
  ops_count integer not null default 0,
  repos_created integer not null default 0,
  token_mints integer not null default 0,
  peak_bytes integer not null default 0,
  updated_at integer not null,
  primary key (day, user_id)
);

create index if not exists daex_hosted_usage_days_day
  on daex_hosted_usage_days(day);

create unique index daex_publish_one_open on daex_hosted_repo_publish_moves(project_id)
  where state not in ('aborted', 'switched');
create index daex_git_tokens_mint_window on daex_git_tokens(user_id, created_at);

create index daex_publish_freezes on daex_hosted_repo_publish_moves(frozen_at) where state = 'frozen';
-- Only one launch may claim the primary checkout until its worker reports completion.
create unique index cloud_launch_primary on cloud_launches(user_id, project_origin)
  where state not in ('failed','cancelled','done') and json_valid(request_json)
    and json_extract(request_json, '$.checkoutMode') = 'primary';

-- A publish freeze must not race an already-authorized streaming push.
create table daex_hosted_pushes (
  lease_id text primary key, project_id text not null, user_id text not null, expires_at integer not null
);
create index daex_hosted_pushes_project on daex_hosted_pushes(project_id,expires_at);
create index daex_hosted_pushes_expiry on daex_hosted_pushes(expires_at);
