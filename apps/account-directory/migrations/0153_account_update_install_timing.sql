-- When a downloaded update installs, one choice for every computer of an account
-- (`PUT /updates/install-timing`). Its own table: a row in `account_update_tracks`
-- means the person picked a track, and picking a timing must not pick one.
-- Additive only: apply before the Worker that reads it.
create table if not exists account_update_install_timing (
  user_id text not null primary key,
  install_timing text not null check (install_timing in ('when-idle', 'when-ready', 'manual')),
  updated_at integer not null
);
