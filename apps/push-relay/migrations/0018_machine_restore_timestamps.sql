-- Record explicit pairing-restore timestamps per (user_id, machine_key) so a
-- delayed directory sign-out upsert cannot re-block a machine that re-paired
-- after the sign-out was decided. Additive only.
create table if not exists attention_machine_restores (
  user_id text not null,
  machine_key text not null,
  restored_at text not null,
  primary key (user_id, machine_key)
);
