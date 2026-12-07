-- Targeted partial/expression indexes for account-directory cloud hot paths:
-- 1) `lower(machine_key)` lookups in `savedChatComputers`, `machineWipes`, `chatMessages`, `directory`, and `store`.
-- Kept non-partial because SQLite does not deduce `machine_key is not null` from `lower(machine_key) = lower(?)`.
create index if not exists idx_cloud_computers_user_machine_key
  on cloud_computers (user_id, lower(machine_key));

-- 2) Per-lane newest computer lookup in `lastLaneSizeIds` and lane-existence checks.
create index if not exists idx_cloud_computers_user_lane
  on cloud_computers (user_id, lane_id, created_at desc)
  where lane_id is not null;

-- 3) Fork-restore moved chat lookup in `movedRow` (`chats.ts`).
create index if not exists idx_cloud_chat_copies_forked_from
  on cloud_chat_copies (user_id, forked_from_machine_key, forked_from_chat_id)
  where forked_from_machine_key is not null;
