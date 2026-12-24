-- DAEX Upstream's own GitHub sign-in (`UPSTREAM_GITHUB_APP` in
-- src/githubApp/grants.ts, routes in src/cloud/upstreamGithubAccount.ts): the
-- person's GitHub account for pull requests to projects they are no member of.
--
-- The same rows, seals and one-writer rule as the DAEX GitHub App's tables
-- (0031, 0121, 0128), which the same code reads and writes. They are separate
-- tables, because an account can have both and neither may answer for the other.
create table if not exists upstream_github_grants (
  user_id text primary key,
  github_user_id integer not null,
  github_login text not null,
  access_token_sealed text not null,
  access_token_sha256 text not null,
  access_expires_at integer not null,
  refresh_token_sealed text,
  refresh_expires_at integer,
  origin text not null check (origin = 'web_flow'),
  state text not null check (state in ('active', 'needs_reauth')),
  state_reason text,
  generation integer not null,
  lease_id text,
  lease_until integer,
  refresh_not_before integer,
  refresh_failures integer not null default 0,
  last_rejected_check_at integer,
  created_at integer not null,
  updated_at integer not null
);

create index if not exists upstream_github_grants_refresh_due on upstream_github_grants(state, refresh_expires_at);

create table if not exists upstream_github_sign_ins (
  id text primary key,
  state_hash text not null unique,
  user_id text not null,
  code_verifier_sealed text not null,
  client_kind text not null check (client_kind in ('desktop', 'web')),
  return_to text,
  redirect_uri text not null,
  status text not null check (status in ('pending', 'exchanging', 'confirming', 'done', 'failed', 'expired')),
  result_code text,
  github_login text,
  github_user_id integer,
  tokens_sealed text,
  confirm_hash text,
  created_at integer not null,
  expires_at integer not null,
  connect_mode text not null check (connect_mode = 'oauth_reauth'),
  setup_action text,
  flow_kind text not null default 'connect' check (flow_kind = 'connect')
);

create index if not exists upstream_github_sign_ins_user on upstream_github_sign_ins(user_id, created_at);
create index if not exists upstream_github_sign_ins_created on upstream_github_sign_ins(created_at);
