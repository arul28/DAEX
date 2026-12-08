-- Link device sign-in OAuth grants to the Clerk session that approved them so
-- session cleanup can revoke the matching grant and mark the device signed out.
-- Additive only: apply before the Worker that reads these columns and table.
alter table device_authorizations add column clerk_session_id text;
alter table machine_grants add column clerk_session_id text;

create index if not exists idx_machine_grants_user_session
  on machine_grants (user_id, clerk_session_id)
  where clerk_session_id is not null;

create index if not exists idx_device_authorizations_session
  on device_authorizations (clerk_session_id)
  where clerk_session_id is not null;

-- Short-lived tombstones for revoked Clerk sessions so a concurrent device
-- sign-in callback or redemption cannot slip past session cleanup.
create table if not exists revoked_sessions (
  user_id text not null,
  clerk_session_id text not null,
  revoked_at integer not null,
  primary key (user_id, clerk_session_id)
);

create index if not exists idx_revoked_sessions_revoked_at
  on revoked_sessions (revoked_at);

create index if not exists idx_revoked_sessions_session
  on revoked_sessions (clerk_session_id);

-- Pending push-relay sign-out notifications tracked independently of
-- `machine_grants` so Clerk grant revocation and relay retry never block or
-- erase each other.
create table if not exists pending_relay_sign_outs (
  user_id text not null,
  machine_key text not null,
  revoked_at integer not null,
  primary key (user_id, machine_key)
);

create index if not exists idx_pending_relay_sign_outs_revoked_at
  on pending_relay_sign_outs (revoked_at);
