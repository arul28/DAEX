-- Link device sign-in OAuth grants to the Clerk session that approved them so
-- session cleanup can revoke the matching grant and mark the device signed out.
-- Additive only: apply before the Worker that reads these columns.
alter table device_authorizations add column clerk_session_id text;
alter table machine_grants add column clerk_session_id text;

create index if not exists idx_machine_grants_user_session
  on machine_grants (user_id, clerk_session_id)
  where clerk_session_id is not null;

create index if not exists idx_device_authorizations_session
  on device_authorizations (clerk_session_id)
  where clerk_session_id is not null;
