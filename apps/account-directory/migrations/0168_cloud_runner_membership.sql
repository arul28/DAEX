-- Verified Pricing v3 membership for a shared (lane-owned) runner
-- (`src/cloud/runnerMembership.ts`).
--
-- The account lane index knows which lanes live on which machine, but not
-- which local chat/CLI session belongs to a lane. The authenticated owning
-- brain registers that requester membership here, scoped to the account and
-- its machine key, with an expiry. The server never reads a lane id from a
-- proof request: it resolves the lane through this row, checks the runner's
-- current generation/ownership and that the session is not a Cloud chat.
--
-- Additive only: apply before the Worker that reads it.
create table if not exists cloud_runner_memberships (
  user_id text not null,
  chat_id text not null,
  lane_id text not null,
  machine_key text not null,
  kind text not null default 'chat' check (kind in ('chat', 'cli')),
  created_at integer not null,
  updated_at integer not null,
  expires_at integer not null,
  primary key (user_id, chat_id)
);
create index if not exists cloud_runner_memberships_lane on cloud_runner_memberships (user_id, lane_id, expires_at);
create index if not exists cloud_runner_memberships_machine on cloud_runner_memberships (user_id, machine_key);
create index if not exists cloud_runner_memberships_expiry on cloud_runner_memberships (expires_at);
