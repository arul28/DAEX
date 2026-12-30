import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const migrationsDirectory = path.join(import.meta.dirname, "..", "migrations");
const triggersPath = path.join(
  import.meta.dirname,
  "..",
  "schema",
  "attention_triggers.sql",
);
const migrationNames = fs
  .readdirSync(migrationsDirectory)
  .filter((name) => name.endsWith(".sql"))
  .sort();

const database = new DatabaseSync(":memory:");

function expectSqliteError(callback, expectedMessage) {
  try {
    callback();
  } catch (error) {
    if (error instanceof Error && error.message.includes(expectedMessage)) {
      return;
    }
    throw error;
  }
  throw new Error(`Expected SQLite error containing "${expectedMessage}"`);
}

try {
  for (const migrationName of migrationNames) {
    const sql = fs.readFileSync(
      path.join(migrationsDirectory, migrationName),
      "utf8",
    );
    if (/\bcreate\s+trigger\b/iu.test(sql)) {
      throw new Error(
        `${migrationName} contains a trigger that D1's remote migration query cannot parse`,
      );
    }
    database.exec(sql);
  }

  database.exec(fs.readFileSync(triggersPath, "utf8"));

  const triggerNames = database
    .prepare(
      "select name from sqlite_master where type = 'trigger' order by name",
    )
    .all()
    .map(({ name }) => name);

  const expectedTriggerNames = [
    "account_vault_items_reject_retired_insert",
    "account_vault_items_reject_retired_update",
    "attention_device_ownership_reject_stale",
    "attention_devices_enforce_user_limit",
    "attention_devices_enforce_user_limit_update",
  ];
  if (JSON.stringify(triggerNames) !== JSON.stringify(expectedTriggerNames)) {
    throw new Error(
      `Unexpected D1 triggers after schema install: ${triggerNames.join(", ")}`,
    );
  }

  const insertDevice = database.prepare(`
    insert into attention_devices(
      user_id, device_id, bundle_id, aps_environment, preferences_json,
      registered_at, updated_at, lease_expires_at
    ) values (?, ?, 'com.ade.ios', 'production', '{}', ?, ?, ?)
  `);
  const timestamp = "2026-07-28T00:00:00.000Z";
  const liveLease = "2099-01-01T00:00:00.000Z";
  for (let index = 0; index < 32; index += 1) {
    insertDevice.run(
      "user-limit",
      `device-${index}`,
      timestamp,
      timestamp,
      liveLease,
    );
  }
  expectSqliteError(
    () =>
      insertDevice.run(
        "user-limit",
        "device-over-limit",
        timestamp,
        timestamp,
        liveLease,
      ),
    "attention account device limit reached",
  );

  // A renewal of an expired row takes a live slot; two at the cap cannot both renew.
  for (let index = 0; index < 31; index += 1) {
    insertDevice.run("user-renew", `live-${index}`, timestamp, timestamp, liveLease);
  }
  insertDevice.run("user-renew", "expired-a", timestamp, timestamp, timestamp);
  insertDevice.run("user-renew", "expired-b", timestamp, timestamp, timestamp);
  const renewDevice = database.prepare(
    "update attention_devices set lease_expires_at = ? where user_id = ? and device_id = ?",
  );
  renewDevice.run(liveLease, "user-renew", "expired-a");
  expectSqliteError(
    () => renewDevice.run(liveLease, "user-renew", "expired-b"),
    "attention account device limit reached",
  );

  const insertOwnership = database.prepare(`
    insert into attention_device_ownership(
      device_id, user_id, ownership_epoch, apns_token, active, updated_at
    ) values (?, ?, ?, ?, 1, ?)
  `);
  insertOwnership.run("owned-device", "current-user", 2, "owned-token", timestamp);
  expectSqliteError(
    () =>
      insertOwnership.run(
        "owned-device",
        "stale-user",
        2,
        "new-token",
        timestamp,
      ),
    "stale attention device ownership",
  );

  const insertVault = database.prepare(`
    insert into account_vault_items(
      user_id, scope_key, item_kind, item_key, ciphertext, updated_at, deleted
    ) values ('u1', 'all', ?, ?, ?, ?, ?)
  `);
  for (const [kind, key] of [
    ["provider_login", "proxy/0123456789ab.base"],
    ["provider_login", "claude/0123456789ab.default"],
    ["provider_login", "claude-pass/0123456789ab"],
    ["integration", "cloud-claude-token"],
    ["provider_login", "codex/0123456789ab.base"],
    ["provider_login", "opencode/0123456789ab.base"],
    ["provider_login", "antigravity/0123456789ab.personal"],
  ]) {
    expectSqliteError(
      () => insertVault.run(kind, key, "v2.sealed", timestamp, 0),
      "retired provider login rejected",
    );
  }
  // Tombstones for Claude/Proxy and empty-ciphertext rows for Codex/Antigravity are allowed;
  // reviving a tombstoned proxy row or writing non-empty ciphertext on update is rejected.
  insertVault.run("provider_login", "proxy/0123456789ab.base", "", timestamp, 1);
  insertVault.run("provider_login", "codex/0123456789ab.base", "", timestamp, 0);
  expectSqliteError(
    () =>
      database
        .prepare("update account_vault_items set deleted = 0, ciphertext = 'v2.sealed' where item_key = 'proxy/0123456789ab.base'")
        .run(),
    "retired provider login rejected",
  );
  expectSqliteError(
    () =>
      database
        .prepare("update account_vault_items set ciphertext = 'v2.sealed' where item_key = 'codex/0123456789ab.base'")
        .run(),
    "retired provider login rejected",
  );
  database
    .prepare("update account_vault_items set deleted = 1, ciphertext = '' where item_key = 'codex/0123456789ab.base'")
    .run();
  insertVault.run("provider_login", "opencode/0123456789ab.base", "", timestamp, 0);
  expectSqliteError(
    () => database.prepare("update account_vault_items set ciphertext = 'v2.sealed' where item_key = 'opencode/0123456789ab.base'").run(),
    "retired provider login rejected",
  );
  insertVault.run("provider_api_key", "opencode", "v2.sealed", timestamp, 0);
  insertVault.run("provider_login", "pi/0123456789ab.opencode", "v2.sealed", timestamp, 0);
  insertVault.run("provider_login", "grok/0123456789ab.base", "v2.sealed", timestamp, 0);
  insertVault.run("integration", "cloud-key-codex", "v2.sealed", timestamp, 0);

  console.log(
    `Validated ${migrationNames.length} remote-safe D1 migrations and ${triggerNames.length} enforced triggers`,
  );
} finally {
  database.close();
}
