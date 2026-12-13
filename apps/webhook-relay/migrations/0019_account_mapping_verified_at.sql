-- Track when account-mapped GitHub repository and Linear organization reads
-- were last re-attested against a live provider token, so offboarded users lose
-- webhook access within a bounded TTL instead of retaining it indefinitely.
alter table github_app_repositories add column account_verified_at text;
alter table linear_organizations add column account_verified_at text;

-- One-time backfill for existing mapped rows so active accounts get one bounded
-- grace window at rollout without ever falling back to webhook-refreshed timestamps.
update github_app_repositories
   set account_verified_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
 where account_id is not null and account_verified_at is null;
update linear_organizations
   set account_verified_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
 where account_id is not null and account_verified_at is null;
