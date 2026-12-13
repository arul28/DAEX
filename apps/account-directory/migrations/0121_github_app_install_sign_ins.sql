-- GitHub's one-screen Install & Authorize (`/apps/<slug>/installations/new`)
-- for a first connect: a user token sees only repositories the App is
-- installed on, so the sign-in alone left new accounts with no repositories.
--
-- `connect_mode`: which page the sign-in opened. `install_and_auth` takes no
-- PKCE (GitHub's install page has no code_challenge), so its code is
-- exchanged without the verifier. Rows from before this are sign-ins.
-- `setup_action`: GitHub's `setup_action` on the way back (`install`,
-- `update`, or `request` when an organization's owners must approve).
alter table github_app_sign_ins add column connect_mode text not null default 'oauth_reauth'
  check (connect_mode in ('install_and_auth', 'oauth_reauth'));
alter table github_app_sign_ins add column setup_action text
  check (setup_action is null or setup_action in ('install', 'update', 'request'));
