-- Lane-owned borrowed runners (`src/cloud/runnerComputers.ts`,
-- `src/cloud/launches.ts` `kind: "runner"`).
--
-- A runner can now belong to a lane instead of one chat. `cloud_chat_runners.lane_id`
-- names that lane; `chat_id` stays the original requesting chat for older rows
-- and for the table's NOT NULL shape, never for ownership. `generation` bumps
-- when a move or replacement takes the workspace over, so an older computer
-- cannot publish onto the new generation.
--
-- `cloud_launches.runner_lane_id`: a runner launch claimed for a lane; null for
-- a legacy chat-owned runner (whose `runner_chat_id` still names the owner).
-- Additive only: apply before the Worker that reads it.
alter table cloud_chat_runners add column lane_id text;
alter table cloud_chat_runners add column generation integer not null default 1;
alter table cloud_launches add column runner_lane_id text;
-- Lane archive cleanup and lane-owned delete asks are scoped by lane (`laneArchive.ts`, `deleteAsks.ts`).
alter table cloud_lane_archives add column runner_lane_id text;
alter table cloud_delete_asks add column lane_id text;

create index if not exists cloud_chat_runners_lane on cloud_chat_runners (user_id, lane_id) where lane_id is not null;
create index if not exists cloud_launches_runner_lane on cloud_launches (user_id, runner_lane_id) where runner_lane_id is not null;
create index if not exists cloud_delete_asks_lane on cloud_delete_asks (user_id, lane_id) where lane_id is not null;
create index if not exists cloud_lane_archives_runner_lane on cloud_lane_archives (user_id, runner_lane_id) where runner_lane_id is not null;
