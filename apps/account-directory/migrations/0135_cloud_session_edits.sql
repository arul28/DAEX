-- What a client did to a chat, CLI or shell of a DAEX Cloud computer that was
-- not awake: a delete, a new title, a pin, a snooze, and a CLI's settle. The
-- computer applies each one at its next wake and then clears it. A deleted
-- session is left out of every saved list from the moment it is marked.
-- Empty columns mean "no change"; 0 in `snoozed_until` is a wake, and 0 in
-- `settled_at` is an unsettle. `deleted_with` names the chat a subagent was
-- deleted with, so undoing that chat brings the subagent back too.
-- `applied_at` is set once the computer has done it: no undo takes it back then.
create table if not exists cloud_session_edits (
  user_id text not null,
  machine_key text not null,
  session_id text not null,
  title_sealed text,
  pinned integer,
  snoozed_until integer,
  settled_at integer,
  deleted_at integer,
  deleted_with text,
  applied_at integer,
  updated_at integer not null,
  primary key (user_id, machine_key, session_id)
);
create index if not exists idx_cloud_session_edits_updated on cloud_session_edits (updated_at);
-- The saved lists ask it of every row they read.
create index if not exists idx_cloud_session_edits_deleted on cloud_session_edits (user_id, session_id) where deleted_at is not null;
