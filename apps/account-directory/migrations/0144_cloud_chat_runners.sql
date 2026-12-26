-- Borrowed DAEX Cloud runners for local chats (`src/cloud/runnerComputers.ts`,
-- `src/cloud/launches.ts` `kind: "runner"`).
--
-- `cloud_chat_runners`: which chat owns a borrowed DAEX Cloud runner computer
-- (`instance_id`, the `cloud_computers` key). Kept in its own side table (just
-- like `cloud_bot_computers`) because `cloud_computers` is at D1's 99-column
-- cap (`test/verifyDeploymentConfig.test.ts`).
--
-- A borrowed runner counts toward the account's plan computer limit like any
-- other computer (no 1-per-account cap), supports both Linux (any tier) and
-- Mac, and lets Pricing v3 message proofs and reply ads in the owning local
-- chat cover the borrowed computer seamlessly.
--
-- `cloud_launches.runner_chat_id`: indexes in-flight runner launches per chat
-- so concurrent tool calls reuse one runner instead of duplicating.
-- Additive only: apply before the Worker that reads it.
create table if not exists cloud_chat_runners (
  instance_id text primary key,
  user_id text not null,
  chat_id text not null,
  project_origin text,
  created_at integer not null
);
alter table cloud_launches add column runner_chat_id text;

create index if not exists cloud_chat_runners_chat on cloud_chat_runners (user_id, chat_id);
create index if not exists cloud_launches_runner_chat on cloud_launches (user_id, runner_chat_id) where runner_chat_id is not null;
