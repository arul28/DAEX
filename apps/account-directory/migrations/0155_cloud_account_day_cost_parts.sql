-- The owner's daily report by what it paid for (`costReport.ts`): each
-- account-day's cost split into compute, disk and snapshots beside the iPhone's
-- (`phone_micros`, 0067). The four add up to `cost_micros`, which now counts snapshots.
alter table cloud_account_days add column compute_cost_micros integer not null default 0;
alter table cloud_account_days add column disk_cost_micros integer not null default 0;
-- Per-repo snapshots (0106) as they stood when the day was reported: the stored
-- bytes DAEX knows, what they cost that day, and how many have no size yet
-- (their cost is unknown, never 0).
alter table cloud_account_days add column snapshot_bytes integer not null default 0;
alter table cloud_account_days add column snapshot_cost_micros integer not null default 0;
alter table cloud_account_days add column snapshot_unknown_count integer not null default 0;
-- Linux computers the account had that day, asleep or not: standard (`default`) and full (`vm`).
alter table cloud_account_days add column container_count integer not null default 0;
alter table cloud_account_days add column vm_count integer not null default 0;

-- The days already reported, so this month's split adds up from its first day.
-- Their disk was counted at 3000 micros per GB a day ($0.09 a month); the rest of
-- a day's cost that isn't its iPhone is compute. No total changes.
update cloud_account_days set disk_cost_micros = max(0, min(
  cost_micros - phone_micros,
  3000 * coalesce((select d.peak_gb from cloud_disk_days d where d.user_id = cloud_account_days.user_id and d.day = cloud_account_days.day), 0)
));
update cloud_account_days set compute_cost_micros = cost_micros - phone_micros - disk_cost_micros;
