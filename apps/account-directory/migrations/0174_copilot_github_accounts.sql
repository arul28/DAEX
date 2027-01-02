-- Multi-account GitHub Copilot OAuth grants for DAEX (src/copilotGithub).
--
-- Supports both:
--  1. Dedicated zero-permission "DAEX for Copilot" GitHub App grants
--     (`source = 'copilot_app'`), allowing multiple GitHub accounts (e.g.
--     Personal + Work Enterprise) per DAEX user.
--  2. Seamless 1-click / automatic reuse of the user's existing
--     `DAEX for GitHub` connection (`source = 'github_app'`), where token
--     issuance delegates to `github_app_grants` (no duplicate token chain).
--
-- Each account carries an optional `where_json` (`WhereScope`); NULL means the
-- default "all computers + DAEX Cloud" (respecting `keptSeparate` machines).
create table if not exists copilot_github_grants (
  user_id text not null,
  github_user_id integer not null,
  github_login text not null,
  source text not null default 'copilot_app' check (source in ('copilot_app', 'github_app')),
  access_token_sealed text,
  access_token_sha256 text,
  access_expires_at integer,
  refresh_token_sealed text,
  refresh_expires_at integer,
  where_json text,
  state text not null default 'active' check (state in ('active', 'needs_reauth')),
  state_reason text,
  generation integer not null default 1,
  lease_id text,
  lease_until integer,
  refresh_not_before integer,
  refresh_failures integer not null default 0,
  last_rejected_check_at integer,
  created_at integer not null,
  updated_at integer not null,
  primary key (user_id, github_user_id)
);

create index if not exists copilot_github_grants_user on copilot_github_grants(user_id, updated_at);
create index if not exists copilot_github_grants_refresh_due
  on copilot_github_grants(source, state, refresh_expires_at);

-- Pending web OAuth sign-in rows for `DAEX for Copilot`.
create table if not exists copilot_github_sign_ins (
  id text primary key,
  state_hash text not null unique,
  user_id text not null,
  code_verifier_sealed text not null,
  client_kind text not null check (client_kind in ('desktop', 'web', 'ios', 'cli')),
  return_to text,
  redirect_uri text not null,
  status text not null check (status in ('pending', 'exchanging', 'confirming', 'done', 'failed', 'expired')),
  result_code text,
  github_login text,
  github_user_id integer,
  tokens_sealed text,
  confirm_hash text,
  created_at integer not null,
  expires_at integer not null
);

create index if not exists copilot_github_sign_ins_user on copilot_github_sign_ins(user_id, created_at);
create index if not exists copilot_github_sign_ins_created on copilot_github_sign_ins(created_at);

-- Account-level Copilot GitHub preference: tracks explicit opt-out of
-- automatic reuse of `DAEX for GitHub` so disconnecting it stays disconnected
-- without affecting the user's GitHub Git/PR integration.
create table if not exists copilot_github_preferences (
  user_id text primary key,
  reuse_github_opt_out integer not null default 0,
  default_cloud_github_user_id integer,
  updated_at integer not null
);
