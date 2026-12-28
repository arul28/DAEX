-- A retry reuses its launch id. Preserve today's uncharged waits across releases.
alter table cloud_launches add column prior_wait_day integer;
alter table cloud_launches add column prior_wait_count integer not null default 0;
create index if not exists idx_cloud_launches_prior_waits on cloud_launches (user_id, prior_wait_day) where prior_wait_day is not null;
