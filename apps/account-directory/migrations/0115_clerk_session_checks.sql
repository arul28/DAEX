-- When the minute cron next asks Clerk about a Clerk session that a kept
-- device grant was made through (`checkGrantSessions`, `machineGrants.ts`).
-- The webhook is the fast path; this read makes the outcome the same when a
-- delivery never arrives. A row is added when a grant with a session is kept
-- and deleted once Clerk reports the session in a final state or its grants
-- are gone. Additive only.
create table if not exists clerk_session_checks (
  user_id text not null,
  clerk_session_id text not null,
  next_check_at integer,
  last_status text,
  checked_at integer,
  primary key (user_id, clerk_session_id)
);

create index if not exists idx_clerk_session_checks_next
  on clerk_session_checks (next_check_at)
  where next_check_at is not null;

-- Grants kept before this table existed are asked about on the first ticks.
insert into clerk_session_checks (user_id, clerk_session_id, next_check_at)
select distinct user_id, clerk_session_id, 0
  from machine_grants
 where clerk_session_id is not null
on conflict (user_id, clerk_session_id) do nothing;
