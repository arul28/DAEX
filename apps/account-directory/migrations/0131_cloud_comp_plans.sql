-- Owner-gifted real paid plans (`ownerAccounts.ts`): gives an account a real
-- Plus/Pro/Max plan everywhere (limits, monthly renewals, Revyl, App Store
-- builds, idle cleanup) stored separately from Stripe billing so Stripe
-- webhooks can never overwrite a gift, while subscribing via Stripe replaces
-- it cleanly.
alter table cloud_accounts add column comp_plan text;
alter table cloud_accounts add column comp_until integer;
alter table cloud_accounts add column comp_note text;
alter table cloud_accounts add column comp_granted_at integer;
create index if not exists idx_cloud_accounts_comp_plan on cloud_accounts (comp_plan) where comp_plan is not null;
create index if not exists idx_cloud_accounts_comp_until on cloud_accounts (comp_until) where comp_until is not null;
