-- A cloud computer that runs but lost its DAEX sign-in (`src/cloud/computerSignIn.ts`).
--
-- `signed_out_at`: when the server found it signed out. It counts until the
-- computer checks in again (`machines.last_seen_at`).
--
-- The `join` columns and `state`: a new sign-in a person asked for. They have
-- the names of `cloud_launches`' own, because one route reads both
-- (`handleLaunchJoin`). They stay out of `cloud_launches`: a launch that never
-- joins deletes its computer, and this computer holds a person's work.
--
-- Its own table because `cloud_computers` is at D1's 99-column cap
-- (`test/verifyDeploymentConfig.test.ts`).
-- Additive only: apply before the Worker that reads it.
create table if not exists cloud_computer_sign_ins (
  instance_id text primary key,
  user_id text not null,
  signed_out_at integer,
  sign_in_id text,
  state text,
  join_hash text,
  join_expires_at integer,
  join_used_at integer,
  join_rejoins integer not null default 0,
  join_user_code text,
  approval_url text,
  created_at integer not null,
  updated_at integer not null
);

create unique index if not exists cloud_computer_sign_ins_id on cloud_computer_sign_ins (sign_in_id) where sign_in_id is not null;
create index if not exists cloud_computer_sign_ins_user on cloud_computer_sign_ins (user_id);
