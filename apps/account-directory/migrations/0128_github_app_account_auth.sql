-- One-step "Continue with GitHub" account sign-in through the DAEX GitHub App:
-- installs & authorizes the App, creates or links the Clerk account (matching
-- by existing GitHub App grant or verified GitHub email), saves the grant, and
-- seals a single-use Clerk sign-in ticket that only the originating client
-- (holding `redeem_secret`) can redeem over HTTPS POST.

alter table github_app_sign_ins add column flow_kind text not null default 'connect'
  check (flow_kind in ('connect', 'account_auth'));
alter table github_app_sign_ins add column redeem_secret_hash text;
alter table github_app_sign_ins add column ticket_sealed text;
alter table github_app_sign_ins add column is_new_account integer;
alter table github_app_sign_ins add column signup_meta_json text;

-- Fast lookup of an existing DAEX account by its connected GitHub user id.
create index if not exists github_app_grants_github_user on github_app_grants(github_user_id);
