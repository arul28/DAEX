-- DAEX Upstream monthly free cloud credits (100 credits / month, separate from
-- the account's regular monthly plan credits, keyed by the account's monthly
-- period_start so each period reset starts fresh automatically).
create table if not exists cloud_upstream_credits (
  user_id text not null,
  period_start integer not null,
  used_milli integer not null default 0,
  overflow_milli integer not null default 0,
  updated_at integer not null,
  primary key (user_id, period_start)
);
