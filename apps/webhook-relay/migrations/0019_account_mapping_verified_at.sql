-- Track when account-mapped GitHub repository and Linear organization reads
-- were last re-attested against a live provider token, so offboarded users lose
-- webhook access within a bounded TTL instead of retaining it indefinitely.
alter table github_app_repositories add column account_verified_at text;
alter table linear_organizations add column account_verified_at text;
