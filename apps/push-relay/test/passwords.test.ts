import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { handlePasswordsRoute, type PasswordsEnv } from "../src/passwords";
import { handleKeyServiceRequest } from "../../password-key-service/src/index";

// Vitest 0.34 resolves bare specifiers through Vite, which cannot see
// `node:sqlite`. `createRequire` loads the builtin directly.
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as {
  DatabaseSync: new (path: string) => {
    exec(sql: string): void;
    prepare(sql: string): {
      get(...values: never[]): unknown;
      all(...values: never[]): unknown[];
      run(...values: never[]): { changes?: number | bigint };
    };
  };
};

/**
 * What must hold for Passwords on the relay: an account only ever gets its own
 * vault key back (the same one every time, until a reset); a database dump
 * holds no key that opens anything; a write made on an old copy never silently
 * replaces a newer one; and a reset wipes the items under the old key.
 */
const MIGRATION = fs.readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "migrations", "0013_passwords.sql"),
  "utf8",
);

function createEnv(): { env: PasswordsEnv; raw: InstanceType<typeof DatabaseSync> } {
  const raw = new DatabaseSync(":memory:");
  raw.exec(MIGRATION);
  const prepare = (sql: string) => {
    let bound: unknown[] = [];
    const statement = {
      bind(...values: unknown[]) {
        bound = values;
        return statement;
      },
      async first<T>(): Promise<T | null> {
        return (raw.prepare(sql).get(...(bound as never[])) ?? null) as T | null;
      },
      async all<T>(): Promise<{ results: T[] }> {
        return { results: raw.prepare(sql).all(...(bound as never[])) as T[] };
      },
      async run() {
        const result = raw.prepare(sql).run(...(bound as never[]));
        return { success: true, meta: { changes: Number(result.changes ?? 0) } };
      },
    };
    return statement;
  };
  const db = {
    prepare,
    async batch(statements: Array<{ run(): Promise<unknown> }>) {
      const results = [];
      for (const statement of statements) results.push(await statement.run());
      return results;
    },
  } as unknown as D1Database;
  // The real key service, reached the way the service binding reaches it.
  const keyServiceEnv = { PASSWORD_KEK_MASTER: btoa("0123456789abcdef0123456789abcdef"), KEY_SERVICE_AUTH_SECRET: "shared" };
  const fetcher = {
    fetch: (input: string, init: RequestInit) => handleKeyServiceRequest(new Request(input, init), keyServiceEnv),
  } as unknown as Fetcher;
  return { env: { DB: db, PASSWORD_KEY_SERVICE: fetcher, KEY_SERVICE_AUTH_SECRET: "shared" } as PasswordsEnv, raw };
}

async function call(env: PasswordsEnv, userId: string, method: string, route: string, body?: unknown) {
  const url = new URL(`https://relay.test/attention/account/${route}`);
  const response = await handlePasswordsRoute(
    new Request(url, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }),
    env,
    url,
    userId,
    route.split("?")[0]!.split("/"),
  );
  if (!response) throw new Error("route not handled");
  return { status: response.status, body: (await response.json()) as Record<string, any> };
}

const releaseBody = { deviceId: "mac-studio", machineKind: "desktop" };

describe("passwords relay routes", () => {
  it("gives an account the same vault key every time, never another account's, and stores it only wrapped", async () => {
    const { env, raw } = createEnv();
    const first = await call(env, "user_a", "POST", "passwords/key", releaseBody);
    const again = await call(env, "user_a", "POST", "passwords/key", { deviceId: "cloud-1", machineKind: "cloud" });
    const other = await call(env, "user_b", "POST", "passwords/key", releaseBody);
    expect(first.status).toBe(200);
    expect(again.body.dek).toBe(first.body.dek);
    expect(again.body.epoch).toBe(1);
    expect(other.body.dek).not.toBe(first.body.dek);
    // Nothing in the database is the key itself.
    const dump = JSON.stringify(raw.prepare("select * from password_keys").all());
    expect(dump).not.toContain(first.body.dek);
    // Every release is on the record.
    const releases = await call(env, "user_a", "GET", "passwords/releases");
    expect(releases.body.releases.map((r: { machineKind: string }) => r.machineKind).sort()).toEqual(["cloud", "desktop"]);
  });

  it("refuses a write made on an old copy instead of overwriting the newer row", async () => {
    const { env } = createEnv();
    const created = await call(env, "user_a", "PUT", "passwords/items", { items: [{ id: "item_00000001", ciphertext: "v1", ifRevision: "absent" }] });
    const revision1 = created.body.results[0].revision;
    expect(created.body.results[0].status).toBe("ok");
    // Device A edits from revision 1.
    const edit = await call(env, "user_a", "PUT", "passwords/items", { items: [{ id: "item_00000001", ciphertext: "v2-from-a", ifRevision: revision1 }] });
    expect(edit.body.results[0].status).toBe("ok");
    // Device B still holds revision 1: refused, and told the stored revision.
    const stale = await call(env, "user_a", "PUT", "passwords/items", { items: [{ id: "item_00000001", ciphertext: "v2-from-b", ifRevision: revision1 }] });
    expect(stale.body.results[0].status).toBe("stale");
    expect(stale.body.results[0].revision).toBe(edit.body.results[0].revision);
    const read = await call(env, "user_a", "GET", "passwords/items");
    expect(read.body.items).toEqual([expect.objectContaining({ id: "item_00000001", ciphertext: "v2-from-a", deleted: false })]);
    // Another account sees none of it.
    expect((await call(env, "user_b", "GET", "passwords/items")).body.items).toEqual([]);
  });

  it("reset starts a new key epoch and turns every old item into a tombstone", async () => {
    const { env } = createEnv();
    const sealed = (epoch: number) => JSON.stringify({ v: 1, epoch, iv: "aXY=", tag: "dGFn", ct: "Y3Q=" });
    const before = await call(env, "user_a", "POST", "passwords/key", releaseBody);
    const first = await call(env, "user_a", "PUT", "passwords/items", { items: [{ id: "item_00000001", ciphertext: sealed(1), ifRevision: "absent" }] });
    expect(first.body.results[0].status).toBe("ok");
    expect((await call(env, "user_a", "POST", "passwords/reset", releaseBody)).status).toBe(400);
    const reset = await call(env, "user_a", "POST", "passwords/reset", { ...releaseBody, confirm: "reset" });
    expect(reset.body.epoch).toBe(2);
    expect(reset.body.dek).not.toBe(before.body.dek);
    expect((await call(env, "user_a", "POST", "passwords/key", releaseBody)).body.dek).toBe(reset.body.dek);
    const read = await call(env, "user_a", "GET", "passwords/items");
    expect(read.body.items).toEqual([expect.objectContaining({ id: "item_00000001", ciphertext: null, deleted: true })]);
    expect(read.body.epoch).toBe(2);
    // A computer that has not heard of the reset still seals under epoch 1:
    // refused (it would be unreadable everywhere else), and told the epoch.
    const late = await call(env, "user_a", "PUT", "passwords/items", { items: [
      { id: "item_00000002", ciphertext: sealed(1), ifRevision: "absent" },
      { id: "item_00000003", ciphertext: sealed(2), ifRevision: "absent" },
    ] });
    expect(late.body.results.map((r: { status: string }) => r.status)).toEqual(["stale_key", "ok"]);
    const after = await call(env, "user_a", "GET", "passwords/items");
    expect(after.body.items.map((r: { id: string }) => r.id).sort()).toEqual(["item_00000001", "item_00000003"]);
  });

  it("serializes concurrent resets to strictly increasing epochs and matches the winning DEK", async () => {
    const { env } = createEnv();
    await call(env, "user_a", "POST", "passwords/key", releaseBody);
    const [resetA, resetB] = await Promise.all([
      call(env, "user_a", "POST", "passwords/reset", { deviceId: "dev-a", machineKind: "desktop", confirm: "reset" }),
      call(env, "user_a", "POST", "passwords/reset", { deviceId: "dev-b", machineKind: "phone", confirm: "reset" }),
    ]);
    expect(resetA.status).toBe(200);
    expect(resetB.status).toBe(200);
    const finalKey = await call(env, "user_a", "POST", "passwords/key", releaseBody);
    expect(finalKey.body.epoch).toBe(3);
    // Neither caller can hold a wrong DEK labeled with the winning epoch.
    if (resetA.body.epoch === finalKey.body.epoch) expect(resetA.body.dek).toBe(finalKey.body.dek);
    if (resetB.body.epoch === finalKey.body.epoch) expect(resetB.body.dek).toBe(finalKey.body.dek);
    expect(resetA.body.epoch === resetB.body.epoch ? resetA.body.dek === resetB.body.dek : true).toBe(true);
  });

  it("enforces the 5,000-item live cap while allowing updates and delete-and-add batches at the cap", async () => {
    const { env, raw } = createEnv();
    raw.exec("begin");
    const insert = raw.prepare(
      "insert into password_items(user_id, item_id, ciphertext, updated_at, writer_device_id, deleted) values (?, ?, ?, ?, ?, 0)",
    );
    for (let i = 0; i < 5_000; i += 1) {
      insert.run("user_a" as never, `seed_${String(i).padStart(4, "0")}` as never, "ct" as never, "2026-01-01T00:00:00.000Z" as never, "dev-1" as never);
    }
    raw.exec("commit");

    // Adding a 5,001st live item fails with 429.
    const overCap = await call(env, "user_a", "PUT", "passwords/items", {
      items: [{ id: "overflow_0001", ciphertext: "ct-new", ifRevision: "absent" }],
    });
    expect(overCap.status).toBe(429);
    expect(overCap.body.code).toBe("password_limit_reached");

    // Updating an existing live item at the cap succeeds.
    const updateAtCap = await call(env, "user_a", "PUT", "passwords/items", {
      items: [{ id: "seed_0000", ciphertext: "ct-updated" }],
    });
    expect(updateAtCap.status).toBe(200);
    expect(updateAtCap.body.results).toEqual([expect.objectContaining({ id: "seed_0000", status: "ok" })]);

    // A single delete-and-add batch (even with the add listed before the delete) succeeds at the cap.
    const rotate = await call(env, "user_a", "PUT", "passwords/items", {
      items: [
        { id: "rotated_0001", ciphertext: "ct-rotated", ifRevision: "absent" },
        { id: "seed_0000", deleted: true },
      ],
    });
    expect(rotate.status).toBe(200);
    expect(rotate.body.results).toEqual([
      expect.objectContaining({ id: "rotated_0001", status: "ok" }),
      expect.objectContaining({ id: "seed_0000", status: "ok" }),
    ]);

    // If a delete in a delete-and-add batch fails its `ifRevision` check at the
    // cap, report `stale` only for the delete and omit the cap-refused insert
    // (with `limitReached: true`) so clients keep the new password queued instead
    // of dropping it as `stale`.
    const staleRotate = await call(env, "user_a", "PUT", "passwords/items", {
      items: [
        { id: "queued_0001", ciphertext: "ct-queued", ifRevision: "absent" },
        { id: "seed_0001", deleted: true, ifRevision: "1999-01-01T00:00:00.000Z" },
      ],
    });
    expect(staleRotate.status).toBe(200);
    expect(staleRotate.body.limitReached).toBe(true);
    expect(staleRotate.body.results).toEqual([
      expect.objectContaining({ id: "seed_0001", status: "stale" }),
    ]);

    const liveCount = (raw.prepare("select count(*) as n from password_items where user_id = ? and deleted = 0").get("user_a" as never) as { n: number }).n;
    expect(liveCount).toBe(5_000);
  });
});
