-- The 30-day undo of a deleted cloud lane (src/cloud/deletedLanes.ts), and
-- the computer of an archived lane that goes once it rests with everything
-- saved (src/cloud/laneArchive.ts). Apply before the Worker that reads it.
-- Additive, but for the last two updates, which remove stored file names. The Worker before this one keeps working
-- with it: it reads and writes none of what is new here.

-- A lane the person deleted while DAEX held a saved copy of its work: what a
-- restore needs to list it again as a lane without a computer. Nothing here
-- says what the work is; that stays sealed on its copies.
create table if not exists cloud_deleted_lanes (
  user_id text not null,
  lane_id text not null,
  lane_name text not null,
  project_origin text,
  branch_ref text,
  type text not null,
  cpu integer not null,
  memory_gb integer not null,
  former_instance_id text not null,
  former_machine_key text,
  deleted_at integer not null,
  -- Its copies are being removed for good since then: no restore takes it any more. Together with
  -- deleted_at it says which delete is being finished; the lane deleted again is another one.
  removing_at integer,
  primary key (user_id, lane_id)
);
-- The minute cron's look for lanes past their 30 days, and for removals that stopped part way.
create index if not exists cloud_deleted_lanes_at on cloud_deleted_lanes (deleted_at);
create index if not exists cloud_deleted_lanes_removing on cloud_deleted_lanes (removing_at) where removing_at is not null;

-- The deleted lane a saved copy is kept for: no list and no computer reads it
-- then. Null: a lane that is still there.
alter table cloud_lane_backups add column deleted_lane_id text;
create index if not exists cloud_lane_backups_deleted on cloud_lane_backups (user_id, deleted_lane_id) where deleted_lane_id is not null;

-- A computer whose lane is archived. `report_id`: the backup report its brain
-- said that all is saved with, so the computer may go; '' before that. For a
-- computer that a chat borrowed, `lane_id` is '' and `report_id` is the chat,
-- which is archived or (`asked` 3) deleted. Beside `cloud_computers`, which is at D1's column limit.
create table if not exists cloud_lane_archives (
  instance_id text primary key,
  user_id text not null,
  lane_id text not null,
  report_id text not null,
  archived_at integer not null,
  -- 1 and 2: what the person did while the computer slept and its brain hasn't heard of yet, archived the lane (1) or
  -- unarchived it (2). 3: the chat that borrowed the computer is deleted, so it is saved and goes.
  asked integer not null default 0,
  -- When the minute cron may try again to free it.
  next_at integer not null
);
create index if not exists cloud_lane_archives_next on cloud_lane_archives (next_at);
create index if not exists cloud_lane_archives_user on cloud_lane_archives (user_id);

-- What the last backup report of a computer said beside the state on its row (`cloud_computers` is at D1's column
-- limit). It holds for that report only: a newer one on the row makes it stale. An older DAEX writes none.
create table if not exists cloud_computer_saves (
  instance_id text primary key,
  user_id text not null,
  report_id text not null,
  -- 1: the chats, their history and the CLI and shell copies are saved too, not only the code.
  all_saved integer not null default 0,
  -- 1: the files git ignores are in the saved copies.
  ignored_saved integer not null default 0,
  -- JSON: the lanes on the computer that are not archived, main folders left out. Null: not known.
  lanes_in_use text
);
create index if not exists cloud_computer_saves_user on cloud_computer_saves (user_id);

-- "Delete without a copy", as a person answered it for this computer after their screen named what is lost
-- (`recordDeleteAnswer` in src/cloud/deleteGate.ts). It counts for the one delete that began at `answered_at`.
create table if not exists cloud_delete_answers (
  instance_id text primary key,
  user_id text not null,
  who text,
  answered_at integer not null
);
create index if not exists cloud_delete_answers_user on cloud_delete_answers (user_id);

-- The person archived the lane: its row is listed with the archived lanes.
alter table cloud_lanes_without_computer add column archived_at integer;

-- The names of files git ignores that computers sent so far. From here on the row says only how many there are
-- (`ignoredFilesOf` in src/cloud/idleCleanup.ts): a name can say what the work is.
-- The Worker before this one can still write names until it is replaced: the new one's cron takes those out
-- (`scrubIgnoredNames` there), so nothing has to run after the deploy.
update cloud_computers set ignored_files_json = json_remove(
  json_set(ignored_files_json,
    '$.more', coalesce(json_extract(ignored_files_json, '$.more'), 0) + coalesce(json_array_length(ignored_files_json, '$.paths'), 0),
    '$.paths', json('[]')),
  '$.copied')
where json_valid(ignored_files_json) and json_type(ignored_files_json) = 'object';
update cloud_computers set ignored_files_json = null where ignored_files_json is not null and not json_valid(ignored_files_json);
