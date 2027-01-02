-- Ephemeral CLI location and last host-confirmed submit. No terminal content.
create table if not exists cloud_cli_activity (
  user_id text not null, instance_id text not null, session_id text not null,
  updated_at integer not null, submit_id text, submitted_at integer,
  primary key(user_id, session_id, instance_id)
);
create index if not exists cloud_cli_activity_age on cloud_cli_activity(updated_at);
