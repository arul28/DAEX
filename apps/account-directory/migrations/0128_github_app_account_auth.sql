-- One-step GitHub App sign-in (`POST /github/app/auth/start`, `POST /github/app/auth/redeem`):
-- extends `github_app_sign_ins` for anonymous account auth flows that verify both
-- the starter's `redeem_secret_hash` and the callback-delivered `confirm_hash`
-- before resolving/creating the Clerk account, saving the GitHub App grant, and
-- minting a single-use Clerk sign-in ticket in memory (never stored at rest).

alter table github_app_sign_ins add column flow_kind text not null default 'connect' check (flow_kind in ('connect', 'account_auth'));
alter table github_app_sign_ins add column redeem_secret_hash text;
alter table github_app_sign_ins add column signup_meta_json text;

create index if not exists github_app_grants_github_user on github_app_grants(github_user_id);
