-- Fast same-IP signup burst queries and durable burst holds that survive 7-day IP pruning.
create index if not exists idx_cloud_signup_ips_ip_time on cloud_signup_ips (ip_hash, signed_up_at);
create table if not exists cloud_signup_burst_holds (
  user_id text primary key,
  held_at integer not null
);
