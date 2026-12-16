-- What the free plan's scheduled re-checks read. Additive only: apply before
-- the Worker that reads it; an older Worker never does.

-- Accounts waiting on a GitHub age check (`free_github_hold` 'github_checking'),
-- for the cron that settles a few of them every ten minutes
-- (src/cloud/freePlanGithub.ts `retryGithubChecks`). A partial index: only the
-- waiting accounts are in it, so a tick with none reads nothing.
create index if not exists idx_cloud_accounts_github_checking
  on cloud_accounts (updated_at) where free_github_hold = 'github_checking';

-- The GitHub accounts made since the 30-day cutoff, for the rule that proves an
-- age from the order of GitHub's ids (`githubIdProvenOldEnough`).
create index if not exists idx_github_account_ages_created
  on github_account_ages (github_created_at, github_user_id);

-- When the free plan's card page opened, apart from a plan's Checkout
-- (`checkout_at`): the Stripe backstop looks at these after the paid ones, and
-- not at all once a card unlocked the account (src/cloud/stripeBackstop.ts).
alter table cloud_stripe_backstop add column card_checkout_at integer;
create index if not exists cloud_stripe_backstop_card_checkout
  on cloud_stripe_backstop (card_checkout_at) where card_checkout_at is not null;
