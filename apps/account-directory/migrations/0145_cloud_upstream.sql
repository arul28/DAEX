-- DAEX Upstream (src/cloud/upstream.ts): people use their own AI plan on the
-- issues of open source projects that joined. Additive only: apply before the
-- Worker that reads it. The `upstream_feed_cache` table is not part of it.

-- Who sees Upstream while the `upstream` setting is `testers`, in the shape
-- and with the mechanism of the iPhone beta (`handleOwnerTesterList`).
create table if not exists cloud_upstream_testers (
  user_id text primary key,
  email text,
  added_at integer not null
);
create table if not exists cloud_upstream_testers_pending (
  email text primary key,
  added_at integer not null,
  checked_at integer
);

-- The projects the owner approved. `repo` is GitHub's own spelling of
-- `owner/name`; it is unique without regard to case. `github_id` is what was
-- approved: another repository that takes the name is not.
create table if not exists cloud_upstream_projects (
  repo text primary key collate nocase,
  github_id integer not null,
  added_at integer not null
);

-- What the server last read from GitHub's public API, already cut down to
-- what Upstream shows. `tried_at` is the last request, also a failed one, so
-- one caller asks at a time and a refused read waits.
create table if not exists cloud_upstream_github (
  key text primary key,
  etag text,
  body text,
  fetched_at integer,
  tried_at integer not null
);
create index if not exists idx_cloud_upstream_github_tried on cloud_upstream_github (tried_at);

-- One issue one person started, kept after its lane is gone.
create table if not exists cloud_upstream_tasks (
  user_id text not null,
  -- The launch that took the issue, and the lane it makes (one id for both).
  launch_id text not null,
  repo text not null collate nocase,
  issue_number integer not null,
  issue_title text not null,
  created_at integer not null,
  -- What the lane's computer published last: a pull request from a fork is found by its branch.
  branch text,
  pr_number integer,
  -- 'open', 'draft', 'merged' or 'closed'; null until GitHub was asked about it.
  pr_state text,
  pr_closed_at integer,
  primary key (user_id, launch_id)
);
create index if not exists idx_cloud_upstream_tasks_user on cloud_upstream_tasks (user_id, created_at desc);
create index if not exists idx_cloud_upstream_tasks_issue on cloud_upstream_tasks (repo, issue_number);
-- What holds an issue: work without an end, and what got merged lately.
create index if not exists idx_cloud_upstream_tasks_going on cloud_upstream_tasks (repo, issue_number) where pr_state is null or pr_state in ('open', 'draft');
create index if not exists idx_cloud_upstream_tasks_merged on cloud_upstream_tasks (pr_closed_at) where pr_state = 'merged';

-- The lane of a task: a person has few tasks and up to thousands of indexed lanes.
create index if not exists account_lane_index_lane on account_lane_index (user_id, lane_id);
