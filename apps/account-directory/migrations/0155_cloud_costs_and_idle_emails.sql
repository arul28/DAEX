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

-- What Agent 37 charged for one computer's disk that day (`GET /v1/usage`,
-- `disk_micros`), beside its awake time in `cost_micros`. Null until its bill is read.
alter table cloud_computer_days add column disk_cost_micros integer;

-- The account's largest single disk that day, beside the sum of them all
-- (`peak_gb`). Null for a day written before this.
alter table cloud_disk_days add column largest_gb integer;

-- What the provider stores for a repository's snapshots (`snapshotStorage.ts`):
-- every revision's bytes (each bills until the template is deleted, a failed
-- refresh's too), how many revisions have no size yet, and when it was read.
-- Null until the first read.
alter table cloud_repo_snapshots add column stored_bytes integer;
alter table cloud_repo_snapshots add column stored_unsized integer;
alter table cloud_repo_snapshots add column stored_read_at integer;

-- The idle cleanup's warning emails: `idle_emailed_at` is now the last one that
-- went out (a delete waits for it). One claimed and not out yet has a row here
-- (`cloud_computers` has no room for a column): the last try and how many so far.
create table if not exists cloud_idle_email_tries (
  instance_id text primary key,
  user_id text not null,
  tried_at integer not null,
  tries integer not null
);
create index if not exists cloud_idle_email_tries_user on cloud_idle_email_tries (user_id);
-- Until now a send that failed kept its time too. Those computers get their email again.
update cloud_computers set idle_emailed_at = null
where deleted_at is null and idle_emailed_at is not null and exists (
  select 1 from cloud_idle_cleanup_log l
  where l.instance_id = cloud_computers.instance_id and l.step = 'failed' and l.detail in ('email_warning', 'email_follow_up')
    and l.created_at = cloud_computers.idle_emailed_at
);
