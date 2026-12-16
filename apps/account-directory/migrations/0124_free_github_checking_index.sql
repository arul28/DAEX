-- Accounts waiting on a GitHub age check (`free_github_hold` 'github_checking'),
-- for the cron that settles a few of them every ten minutes
-- (src/cloud/freePlanGithub.ts `retryGithubChecks`). A partial index: only the
-- waiting accounts are in it, so a tick with none reads nothing.
create index if not exists idx_cloud_accounts_github_checking
  on cloud_accounts (updated_at) where free_github_hold = 'github_checking';
