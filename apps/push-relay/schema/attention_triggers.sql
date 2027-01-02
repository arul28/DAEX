-- Wrangler applies remote migrations through D1's query endpoint, whose
-- multi-statement parser cannot preserve trigger-body semicolons. This
-- idempotent sidecar is installed through D1's SQL file ingestion endpoint.
-- The count is of live leases, matching the app's pre-check: an expired row is
-- swept later and must not hold a slot against a new registration.
drop trigger if exists attention_devices_enforce_user_limit;

create trigger attention_devices_enforce_user_limit
before insert on attention_devices
when not exists (
  select 1
  from attention_devices
  where user_id = new.user_id and device_id = new.device_id
)
and (
  select count(*)
  from attention_devices
  where user_id = new.user_id
    and lease_expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
) >= 32
begin
  select raise(abort, 'attention account device limit reached');
end;

-- An expired row that renews becomes live again, so the same live-lease limit
-- applies. An already-live row may renew freely.
drop trigger if exists attention_devices_enforce_user_limit_update;

create trigger attention_devices_enforce_user_limit_update
before update of lease_expires_at on attention_devices
when old.lease_expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  and new.lease_expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
and (
  select count(*)
  from attention_devices
  where user_id = new.user_id
    and lease_expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
) >= 32
begin
  select raise(abort, 'attention account device limit reached');
end;

create trigger if not exists attention_device_ownership_reject_stale
before insert on attention_device_ownership
when exists (
  select 1
  from attention_device_ownership as current
  where (
    current.device_id = new.device_id
    or (
      new.apns_token is not null
      and current.apns_token = new.apns_token
    )
  )
  and (
    current.ownership_epoch > new.ownership_epoch
    or (
      current.ownership_epoch = new.ownership_epoch
      and current.user_id <> new.user_id
    )
  )
)
begin
  select raise(abort, 'stale attention device ownership');
end;

-- Enforce retired subscription OAuth write rejection at the D1 boundary so an
-- older Worker (during the deploy window between d1:migrate:remote and
-- wrangler-deploy.mjs, or during a rollback) cannot repopulate retired OAuth
-- ciphertext or revive retired Claude/Proxy tombstones.
drop trigger if exists account_vault_items_reject_retired_insert;

create trigger account_vault_items_reject_retired_insert
before insert on account_vault_items
when (
  (
    (
      new.item_kind = 'provider_login'
      and (
        substr(new.item_key, 1, 7) = 'claude/'
        or substr(new.item_key, 1, 12) = 'claude-pass/'
        or new.item_key = 'cloud-claude-token'
        or new.item_key = 'claude'
        or substr(new.item_key, 1, 6) = 'proxy/'
      )
    )
    or (
      new.item_kind = 'integration'
      and (
        substr(new.item_key, 1, 12) = 'claude-pass/'
        or new.item_key = 'cloud-claude-token'
        or new.item_key = 'claude'
      )
    )
  )
  and (new.deleted = 0 or new.ciphertext <> '')
)
or (
  new.item_kind = 'provider_login'
  and (
    substr(new.item_key, 1, 6) = 'codex/'
    or substr(new.item_key, 1, 9) = 'opencode/'
    or substr(new.item_key, 1, 12) = 'antigravity/'
  )
  and new.ciphertext <> ''
)
begin
  select raise(abort, 'retired provider login rejected');
end;

drop trigger if exists account_vault_items_reject_retired_update;

create trigger account_vault_items_reject_retired_update
before update on account_vault_items
when (
  (
    (
      new.item_kind = 'provider_login'
      and (
        substr(new.item_key, 1, 7) = 'claude/'
        or substr(new.item_key, 1, 12) = 'claude-pass/'
        or new.item_key = 'cloud-claude-token'
        or new.item_key = 'claude'
        or substr(new.item_key, 1, 6) = 'proxy/'
      )
    )
    or (
      new.item_kind = 'integration'
      and (
        substr(new.item_key, 1, 12) = 'claude-pass/'
        or new.item_key = 'cloud-claude-token'
        or new.item_key = 'claude'
      )
    )
  )
  and (new.deleted = 0 or new.ciphertext <> '')
)
or (
  new.item_kind = 'provider_login'
  and (
    substr(new.item_key, 1, 6) = 'codex/'
    or substr(new.item_key, 1, 9) = 'opencode/'
    or substr(new.item_key, 1, 12) = 'antigravity/'
  )
  and new.ciphertext <> ''
)
begin
  select raise(abort, 'retired provider login rejected');
end;

-- Idempotent post-trigger sweep: clears any retired row that could have been
-- written by a previous Worker in the brief window between 0019 and trigger
-- installation above. Once the triggers are active this matches zero rows.
update account_vault_items
set deleted = 1,
    ciphertext = '',
    refresh_owner = null,
    where_scope = null,
    where_at = null,
    updated_at = max(
      strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
      coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', updated_at, '+0.001 seconds'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    )
where (
  (item_kind = 'provider_login' and (
    substr(item_key, 1, 7) = 'claude/'
    or substr(item_key, 1, 12) = 'claude-pass/'
    or item_key = 'cloud-claude-token'
    or item_key = 'claude'
    or substr(item_key, 1, 6) = 'proxy/'
  ))
  or (item_kind = 'integration' and (
    substr(item_key, 1, 12) = 'claude-pass/'
    or item_key = 'cloud-claude-token'
    or item_key = 'claude'
  ))
)
and (
  deleted = 0
  or ciphertext <> ''
  or refresh_owner is not null
  or where_scope is not null
  or where_at is not null
);

update account_vault_items
set ciphertext = '',
    refresh_owner = null
where item_kind = 'provider_login'
  and (
    substr(item_key, 1, 6) = 'codex/'
    or substr(item_key, 1, 12) = 'antigravity/'
  )
  and (
    ciphertext <> ''
    or refresh_owner is not null
  );
