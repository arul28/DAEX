-- Purge encrypted ciphertext of retired subscription OAuth sign-ins from the account vault.
--
-- 1. Claude passes / legacy Claude sign-ins and retired subscription proxy logins:
--    Tombstone (`deleted = 1`), clear ciphertext and scope metadata, and advance `updated_at`
--    monotonically so synced clients clear any stale cached/applied copies. Neither Claude
--    nor Proxy is captured by `entryOfLocalLogin` on older desktops, so tombstoning them
--    cannot sign any user out of a local CLI login.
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

-- 2. Codex and Antigravity carried OAuth sign-ins:
--    Wipe ciphertext and `refresh_owner` without flipping `deleted = 1` on live rows.
--    Older un-updated desktops treat `deleted = 1` on a carried Codex/Antigravity row as
--    "signed out everywhere" and remove the user's local login. Keeping `deleted = 0` with
--    empty ciphertext removes all stored token bytes from D1 immediately; `accountVault.ts`
--    redacts `isRetiredLoginCopy` without decrypting `ciphertext`, and updated clients
--    tombstone their own legacy rows safely via `retireLegacyLoginRows`.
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
