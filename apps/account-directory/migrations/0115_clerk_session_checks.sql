-- When the minute cron next asks Clerk about a Clerk session that a kept
-- device grant was made through (`machineGrants.ts`). The webhook is the fast
-- path; this read makes the outcome the same when a delivery never arrives.
-- `next_check_at` null: Clerk reported the session in a final state; it is
-- never asked about again. Additive only.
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
