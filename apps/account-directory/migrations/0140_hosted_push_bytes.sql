-- Transfer volume is independent of the repository's stored size.
alter table daex_hosted_usage_days add column push_bytes integer not null default 0;
