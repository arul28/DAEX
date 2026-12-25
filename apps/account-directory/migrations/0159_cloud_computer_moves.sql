-- `cloud_computer_moves`: which new computer took the place of an old one in a
-- size change (`src/cloud/moves.ts`). `cloud_computers.moving_from` says it only
-- while the move runs, and a chat's saved copy names the old computer until the
-- chat has new work, so nothing else tells where such a chat lives now
-- (`chatsOnLiveComputers` in `src/cloud/runnerComputers.ts`). One row per try: a
-- move that failed leaves one too, to a computer that is deleted.
-- Additive only: apply this migration first, then deploy the Worker.
create table if not exists cloud_computer_moves (
  source_instance_id text not null,
  target_instance_id text not null,
  user_id text not null,
  created_at integer not null,
  primary key (source_instance_id, target_instance_id)
);
create index if not exists cloud_computer_moves_user on cloud_computer_moves (user_id);
create index if not exists cloud_computer_moves_target on cloud_computer_moves (target_instance_id);

-- The moves that run now.
insert or ignore into cloud_computer_moves (source_instance_id, target_instance_id, user_id, created_at)
select moving_from, instance_id, user_id, created_at from cloud_computers
where moving_from is not null and instance_id not like 'pending:%';

-- The moves before this table that a saved copy still needs: the lane's computer that was there when the old one went.
insert or ignore into cloud_computer_moves (source_instance_id, target_instance_id, user_id, created_at)
select d.instance_id, o.instance_id, k.user_id, d.created_at
from cloud_delete_log d
join (
  select user_id, instance_id, lane_id from cloud_chat_copies
  union
  select user_id, instance_id, lane_id from cloud_session_copies
) k on k.instance_id = d.instance_id
join cloud_computers o on o.user_id = k.user_id and o.lane_id = k.lane_id
  and o.deleted_at is null and o.created_at < d.created_at and o.instance_id <> d.instance_id
where d.reason = 'moved';
