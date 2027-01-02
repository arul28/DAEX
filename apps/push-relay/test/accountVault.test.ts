import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { handleAccountVaultRoute, handleDirectoryLinearLeasePublish, MAX_ITEMS_PER_READ } from "../src/accountVault";
import { assertDirectoryProvenance } from "../src/attention";
import { WHERE_AS_BEFORE_KEY } from "../../account-directory/src/whereScope";
import { parseStoredApiConnection } from "../../desktop/src/shared/apiConnections";
import type { AttentionRelayEnv } from "../src/attentionShared";
import { d1Over, migratedDb, migrationFiles } from "../../worker-common/test/sqliteD1";
import { sqliteD1 } from "./sqliteD1";

/**
 * The vault stores credentials sealed with a key this Worker holds — platform
 * encryption, not end-to-end. So the properties worth pinning are: the value
 * round-trips, what lands in D1 is never the plaintext, a key that cannot open
 * a row says so rather than reporting the row as missing, and one account never
 * sees another's.
 */

// 32 bytes, base64. The Worker refuses anything else rather than hashing it,
// so a misconfigured secret is loud instead of silently weak.
const TEST_KEY = btoa("0123456789abcdef0123456789abcdef");

const USER = "user_ada";
const OTHER_USER = "user_grace";

describe("account vault", () => {
  let env: AttentionRelayEnv & { VAULT_ENCRYPTION_KEY?: string };
  let raw: ReturnType<typeof sqliteD1>["native"];

  beforeEach(() => {
    const { DB, native } = sqliteD1();
    raw = native;
    env = { DB, VAULT_ENCRYPTION_KEY: TEST_KEY } as never;
  });

  async function call(
    method: string,
    pathname: string,
    body?: unknown,
    userId = USER,
    headers: Record<string, string> = {},
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const url = new URL(`https://relay.test${pathname}`);
    const request = new Request(url, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const route = url.pathname.split("/").filter(Boolean).slice(2);
    const response = await handleAccountVaultRoute(request, env, url, userId, route);
    if (!response) return { status: 404, body: {} };
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  }

  const put = (items: unknown[], userId = USER) =>
    call("PUT", "/attention/account/vault", { items, deviceId: "device-1" }, userId);

  const sealed = (over: Record<string, unknown> = {}) => ({
    scope: "all",
    kind: "provider_key",
    key: "anthropic",
    value: "sk-live-abc123",
    ...over,
  });

  it("keeps connection preferences account-wide and only syncs validated selection metadata", async () => {
    const ref = { scope: "all", kind: "integration", key: "connection-preferences-v1" };
    const target = { machineKey: "laptop", harness: "codex", disabled: ["key:openai:default"], preferred: [] };
    const preferences = { version: 1, targets: [target] };
    const value = JSON.stringify(preferences);
    for (const invalid of [
      { scope: "repo:example/project" }, { where: { mode: "only", machines: ["laptop"] } }, { where: null }, { ifRevision: undefined },
      { value: "bad json" }, { value: JSON.stringify({ version: 2, targets: [] }) },
      { value: JSON.stringify({ version: 1, targets: [target, target] }) },
    ]) {
      expect((await put([{ ...ref, value, ifRevision: "absent", ...invalid }])).status).toBe(400);
    }
    expect((await put([{ ...ref, ifRevision: "absent", value: JSON.stringify({ ...preferences, key: "discard-me" }) }])).body.written).toBe(1);
    for (const change of [{ machine: "laptop", on: false }, { where: { mode: "only", machines: [] } }]) {
      expect((await call("PUT", "/attention/account/vault/where", { items: [ref], ...change })).status).toBe(400);
    }
    const read = await call("GET", "/attention/account/vault?scope=all", undefined, USER, {
      "x-ade-machine-key": "laptop", "x-ade-machine-kept-separate": "1", "x-ade-vault-where": "1",
    });
    expect(read.body.items).toMatchObject([ref]);
    const [item] = read.body.items as { value: string }[];
    expect(JSON.parse(item!.value)).toEqual(preferences);
  });

  it("seals scoped drafts in a versioned envelope, retaining editor, scope and revision contracts", async () => {
    const base = "/attention/account/vault";
    const where = { mode: "only", machines: ["mac"] };
    const record = {
      id: crypto.randomUUID(), name: "Work", baseUrl: "https://api.openai.com/v1", format: "responses",
      harnesses: ["codex"], headers: [], key: "synthetic-scoped-key", models: ["test-model"], where,
    };
    const ref = { scope: "all", kind: "integration", key: "api-connection/" + record.id };
    const save = (value: unknown, ifRevision: unknown = "absent") => put([{ ...ref, where, ifRevision, value: JSON.stringify(value) }]);
    const read = async (machine: string) => (await call("GET", base + "/item?" + new URLSearchParams(ref), undefined, USER, {
      "x-ade-machine-key": machine, "x-ade-vault-where": "1",
    })).body.item as { value: string | null; updatedAt: string };
    const admin = async (query = "") => {
      const url = new URL("https://relay.test" + base + "/api-connections" + query);
      const response = await handleAccountVaultRoute(new Request(url), env, url, USER, ["vault", "api-connections"], true);
      expect(response?.status).toBe(200);
      return response!.json();
    };
    const sealedRow = () => raw.prepare("select ciphertext, updated_at, where_scope from account_vault_items where item_key = ?")
      .get(ref.key) as { ciphertext: string; updated_at: string; where_scope: string };

    // A flat write from an earlier directory must be wrapped before encryption,
    // independently of the compatibility projection used by the sync endpoint.
    expect((await save(record)).body.written).toBe(1);
    const sealed = sealedRow();
    const key = await crypto.subtle.importKey("raw", Uint8Array.from(atob(TEST_KEY), c => c.charCodeAt(0)),
      "AES-GCM", false, ["encrypt", "decrypt"]);
    const bytes = new TextEncoder();
    const additionalData = bytes.encode(["ade.account.vault.v2", USER, ref.scope, ref.kind, ref.key].join("\n"));
    const [, nonce, ciphertext] = sealed.ciphertext.split(".");
    const opened = await crypto.subtle.decrypt({
      name: "AES-GCM", iv: Uint8Array.from(atob(nonce!), c => c.charCodeAt(0)), additionalData,
    }, key, Uint8Array.from(atob(ciphertext!), c => c.charCodeAt(0)));
    const value = new TextDecoder().decode(opened);
    expect(JSON.parse(value)).toEqual({ version: 2, connection: record });
    expect(parseStoredApiConnection(value)).toEqual(record);
    expect(await read("mac")).toMatchObject({ value, where, updatedAt: sealed.updated_at });
    expect(await read("pc")).toMatchObject({ value: null, withheld: true });
    const list = await admin();
    expect(list).toMatchObject({ connections: [{ id: record.id, harnesses: record.harnesses, where, revision: sealed.updated_at }] });
    expect(JSON.stringify(list)).not.toContain(record.key);
    expect(await admin("?id=" + record.id)).toEqual({ record, revision: sealed.updated_at });
    expect(await admin("?cloud=1")).toEqual({ connections: [] });
    expect(sealedRow()).toEqual(sealed);

    // Simulate an already-saved flat scoped row. Fresh sync protects older
    // parsers without rewriting that row or revoking its pinned revision.
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const flat = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData }, key, bytes.encode(JSON.stringify(record)));
    const original = "v2." + btoa(String.fromCharCode(...iv)) + "." + btoa(String.fromCharCode(...new Uint8Array(flat)));
    raw.prepare("update account_vault_items set ciphertext = ? where item_key = ?").run(original, ref.key);
    expect(await read("mac")).toMatchObject({ value, updatedAt: sealed.updated_at });
    expect(await admin("?id=" + record.id)).toEqual({ record, revision: sealed.updated_at });
    expect(sealedRow()).toEqual({ ...sealed, ciphertext: original });

    const renamed = { ...record, name: "Renamed" };
    expect((await save({ version: 2, connection: renamed }, sealed.updated_at)).body.written).toBe(1);
    const updated = await read("mac");
    expect(updated.updatedAt).not.toBe(sealed.updated_at);
    expect(parseStoredApiConnection(updated.value!)).toEqual(renamed);
    expect(await admin("?id=" + record.id)).toEqual({ record: renamed, revision: updated.updatedAt });
    expect((await save(record, sealed.updated_at)).body).toMatchObject({ written: 0, results: [{ status: "stale" }] });
    expect(await read("mac")).toEqual(updated);
  });

  it("rejects unknown, incomplete and mixed connection envelopes and preserves unscoped payload bytes", async () => {
    const where = { mode: "everywhere", machines: [] };
    const legacy = {
      id: crypto.randomUUID(), name: "Legacy", baseUrl: "https://api.example.com/v1", format: "chat",
      headers: [], key: "synthetic-open-code-key", models: ["model"], where,
    };
    const ref = { scope: "all", kind: "integration", key: "api-connection/" + legacy.id, ifRevision: "absent", where };
    const connection = { ...legacy, harnesses: [] };
    for (const invalid of [
      { version: 3, connection }, { version: "2", connection }, { version: 2, connection: null }, { connection },
      { version: 2, connection: legacy }, { version: 2, connection: { ...connection, version: 3 } },
      { version: 2, connection: { ...connection, harnesses: ["pi"] } },
      { ...legacy, version: 2, connection }, { ...legacy, version: 99 }, { ...legacy, connection },
    ]) {
      const value = JSON.stringify(invalid);
      expect(parseStoredApiConnection(value)).toBeNull();
      expect((await put([{ ...ref, value }])).status).toBe(400);
    }
    const value = JSON.stringify(legacy, null, 2);
    expect((await put([{ ...ref, value }])).body.written).toBe(1);
    expect((await call("GET", "/attention/account/vault?scope=all")).body.items).toMatchObject([{ value }]);
    expect(parseStoredApiConnection(value)).toEqual(legacy);
  });

  it("keeps Console keys and ordinary keys distinct across direct vault writes", async () => {
    const where = { mode: "everywhere", machines: [] };
    const record = {
      id: crypto.randomUUID(), name: "Console", baseUrl: "https://opencode.ai/inference/openai/v1",
      format: "chat", openCodeConsole: true, harnesses: ["opencode"], headers: [], key: "synthetic-console-key",
      models: ["opencode/opencode/paid-model"], where,
    };
    const save = (patch: object, ifRevision: unknown = "absent", id = record.id) => put([{
      scope: "all", kind: "integration", key: "api-connection/" + id, where, ifRevision,
      value: JSON.stringify({ ...record, id, ...patch }),
    }]);
    for (const invalid of [
      { key: "" }, { headers: [{ name: "x-tenant", value: "extra" }] }, { harnesses: undefined },
      { harnesses: ["opencode", "codex"] }, { models: ["opencode/opencode/big-pickle"] },
      { nativeKeyRef: { provider: "openai", credentialId: "default", revision: "a".repeat(64) } },
    ]) expect((await save(invalid)).status).toBe(400);
    const saved = await save({});
    expect(saved.body.written).toBe(1);
    expect((await save({ openCodeConsole: undefined }, saved.body.updatedAt)).status).toBe(409);
    const genericId = crypto.randomUUID();
    const generic = await save({ openCodeConsole: undefined }, "absent", genericId);
    expect(generic.body.written).toBe(1);
    expect((await save({ openCodeConsole: undefined }, null, genericId)).status).toBe(400);
    expect((await save({ openCodeConsole: undefined, harnesses: undefined }, generic.body.updatedAt, genericId)).status).toBe(409);
    expect((await save({}, generic.body.updatedAt, genericId)).status).toBe(409);
    expect((await save({ key: "replacement" }, saved.body.updatedAt)).body.written).toBe(1);
    expect((await save({ key: "stale" }, saved.body.updatedAt)).status).toBe(409);
  });

  it("checks direct Console preferences against the selected plan, scope and current key, including promotion from a tab", async () => {
    const where = { mode: "only", machines: ["mac"] };
    const id = crypto.randomUUID();
    const connection = (id: string, marked: boolean, ifRevision: unknown = "absent") => put([{
      scope: "all", kind: "integration", key: "api-connection/" + id, where, ifRevision,
      value: JSON.stringify({
        id, name: "Work", format: "chat", baseUrl: "https://opencode.ai/inference/openai/v1", where,
        openCodeConsole: marked || undefined, key: "synthetic-key", headers: [], harnesses: ["opencode"],
        models: ["opencode/opencode-go/vendor%2Fpaid-model"],
      }),
    }]);
    const saved = await connection(id, true);
    const genericId = crypto.randomUUID();
    const generic = await connection(genericId, false);
    const choice = { id: "api:" + id, source: "opencode-go", keyVersion: saved.body.updatedAt };
    const target = { machineKey: "mac", harness: "opencode", disabled: [], preferred: [choice] };
    const preferences = (patch: object, ifRevision: unknown = "absent") => put([{
      scope: "all", kind: "integration", key: "connection-preferences-v1", ifRevision,
      value: JSON.stringify({ version: 1, targets: [{ ...target, ...patch }] }),
    }]);
    for (const invalid of [
      { preferred: [{ ...choice, source: "opencode" }] },
      { preferred: [{ ...choice, source: "custom:" + id }] },
      { preferred: [{ ...choice, id: "api:" + genericId, keyVersion: generic.body.updatedAt }] },
      { defaultSelection: { ...choice, keyVersion: "old" } },
      { defaultSelection: choice, machineKey: "__ade_cloud__" },
      { defaultSelection: choice, disabled: [choice.id] },
    ]) expect((await preferences(invalid)).body).toMatchObject({ written: 0, results: [{ status: "stale" }] });

    const tab = await preferences({});
    expect(tab.body.written).toBe(1);
    expect((await connection(id, true, choice.keyVersion)).body.written).toBe(1);
    expect((await preferences({ defaultSelection: choice }, tab.body.updatedAt)).body.written).toBe(0);
    // An unchanged stale tab must not block disabling its key or clearing it later.
    expect((await preferences({ disabled: [choice.id] }, tab.body.updatedAt)).body.written).toBe(1);
    expect((await preferences({ preferred: [] }, tab.body.updatedAt)).body.written).toBe(0);
  });

  it.each(["anthropic", "openai", "antigravity-gemini", "copilot"])("withholds %s on separate machines and advances the revision only on replacement", async provider => {
    const key = sealed({ key: provider, kind: "provider_api_key", where: { mode: "everywhere", machines: [] } });
    expect((await put([key])).status).toBe(200);
    const read = async (separate: boolean) => (await call("GET", "/attention/account/vault/item?scope=all&kind=provider_api_key&key=" + provider,
      undefined, USER, { "x-ade-machine-key": "laptop", "x-ade-vault-where": "1", "x-ade-machine-kept-separate": separate ? "1" : "0" })).body.item;
    const first = await read(false) as { keyRevision: string };
    expect(first).toMatchObject({ value: key.value, keyRevision: expect.any(String) });
    expect(await read(true)).toMatchObject({ value: null, withheld: true, keyRevision: first.keyRevision });
    const targeted = await call("PUT", "/attention/account/vault/where", {
      items: [{ scope: key.scope, kind: "provider_api_key", key: key.key }],
      where: { mode: "only", machines: ["laptop"] },
    });
    expect(targeted.status).toBe(200);
    expect(await read(true)).toMatchObject({ value: key.value, keyRevision: first.keyRevision });
    await put([{ ...key, value: "new-key" }]);
    expect(await read(false)).not.toMatchObject({ keyRevision: first.keyRevision });
  });

  it.each(["cloud-claude-setup-v1", "cloud-claude-setup-v1.claude-cloud-ab12cd34"])("withholds the Claude Cloud setup credential on personal computers and other accounts (%s)", async (key) => {
    const entry = sealed({ kind: "integration", key, value: "test-cloud-subscription" });
    expect((await put([entry])).status).toBe(200);
    const read = async (kind: string, user = USER) => (await call("GET", "/attention/account/vault", undefined, user, {
      "x-ade-machine-key": "computer", "x-ade-vault-where": "1", "x-ade-machine-kind": kind,
    })).body.items;
    expect(await read("personal")).toEqual([expect.objectContaining({ withheld: true, value: null })]);
    expect(await read("cloud", OTHER_USER)).toEqual([]);
    expect(await read("cloud")).toEqual([expect.objectContaining(entry)]);
    expect((await call("DELETE", "/attention/account/vault/all/integration/" + entry.key)).body.deleted).toBe(true);
    expect(JSON.stringify(await read("cloud"))).not.toContain(entry.value);
  });

  it("limits legacy Copilot slots to Cloud and respects narrower scopes", async () => {
    const integration = sealed({ kind: "integration", key: "cloud-key-copilot", value: JSON.stringify({ v: 1, token: "cloud-pat" }) });
    const dedicated = sealed({ kind: "provider_api_key", key: "copilot#ade-cloud" });
    const shared = sealed({ kind: "provider_api_key", key: "copilot", value: "new-pat" });
    expect((await put([integration, dedicated, shared])).status).toBe(200);
    const read = async (cloud: boolean) => (await call("GET", "/attention/account/vault", undefined, USER, {
      "x-ade-machine-key": "laptop", "x-ade-vault-where": "1", "x-ade-machine-kind": cloud ? "cloud" : "personal",
    })).body.items;
    const hidden = { value: null, withheld: true, where: { mode: "only", machines: ["__ade_cloud__"] } };
    expect(await read(false)).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: integration.key, ...hidden }),
      expect.objectContaining({ key: dedicated.key, ...hidden }),
      expect.objectContaining(shared),
    ]));
    expect(await read(true)).toEqual(expect.arrayContaining([integration, dedicated, shared].map(row => expect.objectContaining(row))));
    await put([{ ...shared, value: "cloud-pat" }]);
    expect(await read(false)).toContainEqual(expect.objectContaining({ key: shared.key, ...hidden }));
    await put([{ ...shared, value: "cloud-pat", where: { mode: "everywhere", machines: [] } }]);
    expect(await read(false)).toContainEqual(expect.objectContaining({ key: shared.key, value: "cloud-pat" }));
    await put([{ ...dedicated, where: { mode: "only", machines: [] } }]);
    expect(await read(true)).toContainEqual(expect.objectContaining({ key: dedicated.key, withheld: true, value: null }));
  });

  it.each(["where", "put"])("publishes an inherited Copilot scope change to incremental readers via %s", async mode => {
    const legacy = sealed({ kind: "integration", key: "cloud-key-copilot", value: JSON.stringify({ v: 1, token: "cloud-pat" }) });
    const primary = sealed({ kind: "provider_api_key", key: "copilot", value: "cloud-pat" });
    await put([legacy, primary]);
    // A previous Worker stamped the Cloud row ahead of the primary.
    raw.exec(`update account_vault_items set updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', updated_at, '+1 second')
      where item_key = 'cloud-key-copilot'`);
    const read = async (cursor?: unknown) => (await call("GET",
      "/attention/account/vault" + (cursor ? "?since=" + encodeURIComponent(String(cursor)) : ""), undefined, USER,
      { "x-ade-vault-where": "1", "x-ade-machine-kind": "cloud" })).body;
    const initial = await read();
    expect(initial.items).toContainEqual(expect.objectContaining(primary));
    expect(initial.cursor).toBeTruthy();
    const where = { mode: "only", machines: [] };
    const edit = mode === "where"
      ? await call("PUT", "/attention/account/vault/where", { items: [legacy], machine: "__ade_cloud__", on: false })
      : await put([{ ...legacy, where }]);
    expect(edit.status).toBe(200);
    const delta = await read(initial.cursor);
    expect(delta.items).toContainEqual(expect.objectContaining({ key: primary.key, where, value: null, withheld: true }));
    expect(delta.items).toEqual((await read()).items);
    await call("PUT", "/attention/account/vault/where", { items: [legacy], machine: "__ade_cloud__", on: true });
    expect((await read(delta.cursor)).items).toContainEqual(expect.objectContaining(primary));
  });

  it.each(["mirror", "distinct", "scoped"])("retires only a proven Copilot mirror on rotation and deletion (%s)", async kind => {
    const legacy = sealed({ kind: "integration", key: "cloud-key-copilot", value: JSON.stringify({ v: 1, token: "old-pat" }) });
    const primary = sealed({ kind: "provider_api_key", key: "copilot", value: kind === "distinct" ? "personal" : "old-pat",
      ...(kind === "scoped" ? { where: { mode: "everywhere", machines: [] } } : {}) });
    expect((await put([legacy, primary])).status).toBe(200);
    const replacement = { ...legacy, value: JSON.stringify({ v: 1, token: "new-pat" }) };
    const cloud = { "x-ade-vault-where": "1", "x-ade-machine-kind": "cloud" };
    const read = async () => (await call("GET", "/attention/account/vault", undefined, USER, cloud)).body.items;
    await call("PUT", "/attention/account/vault", {
      deviceId: "other", items: [{ ...replacement, ifRevision: "2020-01-01T00:00:00.000Z" }],
    });
    expect(await read()).toContainEqual(expect.objectContaining(primary));
    expect((await put([replacement])).status).toBe(200);
    expect(await read()).toContainEqual(expect.objectContaining(replacement));
    const expected = expect.objectContaining(kind === "mirror" ? { key: primary.key, deleted: true, value: null } : primary);
    expect(await read()).toContainEqual(expected);
    expect((await call("DELETE", "/attention/account/vault/all/integration/cloud-key-copilot")).body.deleted).toBe(true);
    expect(await read()).toContainEqual(expected);
  });

  it.each(["mirror", "distinct", "scoped"])("removes only the legacy unscoped Copilot mirror on Cloud deletion (%s)", async kind => {
    const legacy = sealed({ kind: "integration", key: "cloud-key-copilot", value: JSON.stringify({ v: 1, token: "cloud-pat" }) });
    const primary = sealed({ kind: "provider_api_key", key: "copilot", value: kind === "distinct" ? "personal" : "cloud-pat",
      ...(kind === "scoped" ? { where: { mode: "everywhere", machines: [] } } : {}) });
    expect((await put([legacy, primary])).status).toBe(200);
    const remove = "/attention/account/vault/all/integration/cloud-key-copilot";
    const cloud = { "x-ade-vault-where": "1", "x-ade-machine-kind": "cloud" };
    const read = async () => (await call("GET", "/attention/account/vault", undefined, USER, cloud)).body.items;
    expect((await call("DELETE", remove + "?ifRevision=2020-01-01T00:00:00.000Z")).status).toBe(409);
    expect(await read()).toContainEqual(expect.objectContaining(primary));
    expect((await call("DELETE", remove)).body.deleted).toBe(true);
    expect((await call("DELETE", remove)).status).toBe(200);
    expect(await read()).toContainEqual(expect.objectContaining({ key: legacy.key, deleted: true, value: null }));
    expect(await read()).toContainEqual(expect.objectContaining(kind === "mirror"
      ? { key: primary.key, deleted: true, value: null } : primary));
  });

  it("round-trips a credential", async () => {
    expect((await put([sealed()])).body).toMatchObject({ ok: true, written: 1 });

    const read = await call("GET", "/attention/account/vault");
    expect(read.body.items).toMatchObject([
      { scope: "all", kind: "provider_key", key: "anthropic", value: "sk-live-abc123" },
    ]);
  });

  // The property the whole design exists for: a database dump alone reveals
  // nothing. If this ever fails, the vault is a plaintext table.
  it("never stores the plaintext", async () => {
    await put([sealed({ value: "sk-live-UNIQUEMARKER" })]);

    const stored = raw
      .prepare("select ciphertext from account_vault_items")
      .all() as Array<{ ciphertext: string }>;
    expect(stored).toHaveLength(1);
    expect(stored[0]!.ciphertext).not.toContain("UNIQUEMARKER");
    expect(stored[0]!.ciphertext.startsWith("v2.")).toBe(true);
  });

  it("gives two identical values different stored bytes", async () => {
    await put([sealed({ key: "a" }), sealed({ key: "b" })]);

    const stored = raw
      .prepare("select ciphertext from account_vault_items")
      .all() as Array<{ ciphertext: string }>;
    expect(stored[0]!.ciphertext).not.toBe(stored[1]!.ciphertext);
  });

  // A caller offering pre-sealed bytes assumes an encryption model this Worker
  // does not implement, and storing them would produce a row nothing can open.
  it("refuses an item that supplies its own ciphertext", async () => {
    const result = await put([{ ...sealed(), ciphertext: "v1.AAAA.BBBB" }]);
    expect(result.status).toBe(400);
  });

  // A rotated or wrong key must look like "ADE cannot read this", never like
  // "you never saved it" — otherwise a client overwrites a credential that is
  // still perfectly good on another machine.
  it("reports an unopenable row rather than hiding it", async () => {
    await put([sealed()]);
    env.VAULT_ENCRYPTION_KEY = btoa("ffffffffffffffffffffffffffffffff");

    const read = await call("GET", "/attention/account/vault");
    expect(read.body.items).toMatchObject([{ key: "anthropic", value: null }]);
  });

  // A vault that silently stored plaintext because a secret was missing is
  // worse than one that refuses, because nobody finds out until it matters.
  it("refuses to work at all when no key is configured", async () => {
    delete env.VAULT_ENCRYPTION_KEY;

    expect((await put([sealed()])).status).toBe(503);
    expect((await call("GET", "/attention/account/vault")).status).toBe(503);
  });

  it("refuses a key that is not 32 bytes", async () => {
    env.VAULT_ENCRYPTION_KEY = btoa("too-short");
    expect((await put([sealed()])).status).toBe(503);
  });

  it("refuses a credential kind it does not know how to own", async () => {
    expect((await put([sealed({ kind: "ssh_key" })])).status).toBe(400);
    expect((await put([sealed({ kind: "" })])).status).toBe(400);
  });

  it("accepts the account credential kinds ADE actually stores", async () => {
    for (const kind of ["secret", "provider_key", "integration", "provider_api_key", "linear_refresh_token", "project_secret", "provider_login"]) {
      expect((await put([sealed({ kind, key: `k-${kind}` })])).status, kind).toBe(200);
    }
    const read = await call("GET", "/attention/account/vault");
    expect(read.body.items).toHaveLength(7);
  });

  it("round-trips a project secret kind", async () => {
    expect((await put([sealed({ kind: "project_secret", key: "DATABASE_URL", value: "postgres://local" })])).body)
      .toMatchObject({ ok: true, written: 1 });

    const read = await call("GET", "/attention/account/vault");
    expect(read.body.items).toMatchObject([
      { scope: "all", kind: "project_secret", key: "DATABASE_URL", value: "postgres://local" },
    ]);
  });

  it("never returns another account's credentials", async () => {
    await put([sealed({ value: "mine" })], USER);
    await put([sealed({ value: "theirs" })], OTHER_USER);

    const mine = await call("GET", "/attention/account/vault", undefined, USER);
    expect(mine.body.items).toMatchObject([{ value: "mine" }]);
  });

  // Same kind, same key, different scope: a repo-scoped Linear token and an
  // account-wide one are two credentials, not one.
  it("keeps the same key in two scopes apart", async () => {
    await put([
      sealed({ kind: "integration", key: "linear", scope: "all", value: "account-wide" }),
      sealed({
        kind: "integration",
        key: "linear",
        scope: "repo:github.com/arul28/ade",
        value: "repo-scoped",
      }),
    ]);

    const read = await call("GET", "/attention/account/vault");
    expect(read.body.items).toHaveLength(2);
  });

  it("keeps the same key under two kinds apart", async () => {
    await put([
      sealed({ kind: "secret", key: "shared-name", value: "a-secret" }),
      sealed({ kind: "provider_key", key: "shared-name", value: "a-key" }),
    ]);

    expect((await call("GET", "/attention/account/vault")).body.items).toHaveLength(2);
  });

  it("replaces a credential in place rather than accumulating versions", async () => {
    await put([sealed({ value: "old" })]);
    await put([sealed({ value: "new" })]);

    const read = await call("GET", "/attention/account/vault");
    expect(read.body.items).toMatchObject([{ value: "new" }]);
  });

  // Revoking has to work from anywhere, including a machine the user no longer
  // has. A vault you can only add to is not a vault.
  it("deletes a credential and stays idempotent", async () => {
    await put([sealed()]);

    const first = await call("DELETE", "/attention/account/vault/all/provider_key/anthropic");
    expect(first.body).toMatchObject({ ok: true, deleted: true });
    const again = await call("DELETE", "/attention/account/vault/all/provider_key/anthropic");
    expect(again.body).toMatchObject({ ok: true, deleted: false });
    expect((await call("GET", "/attention/account/vault")).body.items).toEqual([
      expect.objectContaining({ key: "anthropic", deleted: true, value: null }),
    ]);
  });

  it("rejects the whole batch when one item is bad, writing nothing", async () => {
    const result = await put([sealed(), sealed({ kind: "ssh_key", key: "other" })]);
    expect(result.status).toBe(400);
    expect((await call("GET", "/attention/account/vault")).body.items).toHaveLength(0);
  });

  // The MCP servers registry keeps a server's secrets under
  // `mcp/<server>/<env|header|oauth>/<name>`. One such key used to fail every
  // batch it rode in, which stopped a machine's whole vault from syncing.
  it("stores, reads and deletes the MCP registry's slash-separated keys", async () => {
    const keys = ["mcp/openrouter/oauth/token", "mcp/my-server_2/env/-API_KEY", "mcp/x/header/Authorization"];
    expect((await put(keys.map((key) => sealed({ kind: "secret", key })))).body)
      .toMatchObject({ ok: true, written: 3 });
    const read = await call("GET", "/attention/account/vault");
    expect((read.body.items as Array<{ key: string }>).map((item) => item.key).sort()).toEqual([...keys].sort());

    const removed = await call("DELETE", `/attention/account/vault/all/secret/${encodeURIComponent(keys[0]!)}`);
    expect(removed.body).toMatchObject({ ok: true, deleted: true });
    // A proxy that decoded the `%2F` on the way still names the same key.
    const decoded = await call("DELETE", `/attention/account/vault/all/secret/${keys[1]}`);
    expect(decoded.body).toMatchObject({ ok: true, deleted: true });
  });

  it.each([
    ["a parent segment", "mcp/../token"],
    ["a dot segment", "mcp/./token"],
    ["an empty segment", "mcp//token"],
    ["a leading slash", "/mcp/token"],
    ["a trailing slash", "mcp/token/"],
    ["a control character", "mcp/to\u0001ken"],
    ["a space", "mcp/my token"],
  ])("refuses a key with %s", async (_label, key) => {
    expect((await put([sealed({ kind: "secret", key })])).status).toBe(400);
    expect((await call("DELETE", `/attention/account/vault/all/secret/${encodeURIComponent(key)}`)).status).toBe(400);
  });

  // A client that asks for per-item answers gets them: one refused or stale
  // item no longer holds back the rest, and it learns which one and why. A
  // write older than the stored row (an eight-day-old queued Linear token
  // after another machine rotated it) comes back with that row to adopt.
  it("permanently rejects uploads of retired sign-ins from older clients while allowing Codex API keys", async () => {
    const items = [
      sealed({ kind: "provider_login", key: "claude-pass/0123456789ab" }),
      sealed({ kind: "provider_login", key: "claude/0123456789ab.default" }),
      sealed({ kind: "integration", key: "cloud-claude-token" }),
      sealed({ kind: "integration", key: "claude" }),
      sealed({ kind: "provider_login", key: "antigravity/0123456789ab.personal" }),
      sealed({ kind: "provider_login", key: "codex/0123456789ab.base" }),
      sealed({ kind: "provider_login", key: "codex/0123456789ab/x.work" }),
      sealed({ kind: "provider_login", key: "proxy/0123456789ab.base" }),
      sealed({ kind: "provider_login", key: "opencode/0123456789ab.base", refreshOwner: "dev-1" }),
    ];
    expect((await put(items)).status).toBe(400);
    const response = await call("PUT", "/attention/account/vault", { items, itemResults: true, sentAt: new Date().toISOString() });
    expect(response.body).toMatchObject({
      written: 0,
      results: [
        { status: "rejected", reason: expect.stringContaining("retired") },
        { status: "rejected", reason: expect.stringContaining("retired") },
        { status: "rejected", reason: expect.stringContaining("retired") },
        { status: "rejected", reason: expect.stringContaining("retired") },
        { status: "rejected", reason: expect.stringContaining("Antigravity") },
        { status: "rejected", reason: expect.stringContaining("no longer shared") },
        { status: "rejected", reason: expect.stringContaining("no longer shared") },
        { status: "rejected", reason: expect.stringContaining("retired") },
        { status: "rejected", reason: expect.stringContaining("OpenCode") },
      ],
    });
    expect((await call("GET", "/attention/account/vault")).body.items).toEqual([]);
    // Saved OpenAI API keys for Codex remain accepted.
    const apiKeyItem = sealed({ kind: "integration", key: "cloud-key-codex", value: JSON.stringify({ v: 1, token: "sk-live-test", savedAt: 1 }) });
    expect((await put([
      apiKeyItem,
      sealed({ kind: "provider_api_key", key: "opencode" }),
      sealed({ kind: "integration", key: "opencode/0123456789ab.base" }),
      sealed({ kind: "provider_login", key: "pi/0123456789ab.opencode" }),
    ])).status).toBe(200);
  });

  it("answers each item on its own when asked, writing the good ones", async () => {
    await put([sealed({ kind: "linear_refresh_token", key: "default", value: "rotated", refreshOwner: "device-1" })]);
    const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60_000).toISOString();
    const result = await call("PUT", "/attention/account/vault", {
      itemResults: true,
      sentAt: new Date().toISOString(),
      deviceId: "device-old",
      items: [
        sealed(),
        sealed({ kind: "ssh_key", key: "other" }),
        sealed({ key: "big", value: "x".repeat(10_000) }),
        sealed({ kind: "linear_refresh_token", key: "default", value: "eight-days-old", writtenAt: eightDaysAgo }),
        // A provider sign-in is a whole login file, so its kind alone has room for 16,000.
        sealed({ kind: "provider_login", key: "codex", value: "y".repeat(16_000) }),
        sealed({ kind: "provider_login", key: "too-big", value: "y".repeat(16_001) }),
      ],
    });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      ok: true,
      written: 2,
      results: [
        { status: "written" },
        { status: "rejected", reason: "unknown kind" },
        { status: "rejected", reason: "value too large" },
        { status: "stale", current: { key: "default", value: "rotated", refreshOwner: "device-1" } },
        { status: "written" },
        { status: "rejected", reason: "value too large" },
      ],
    });
    const items = (await call("GET", "/attention/account/vault")).body.items as Array<{ key: string; value: string }>;
    expect(items.map((item) => [item.key, item.value.length]).sort()).toEqual([["anthropic", expect.any(Number)], ["codex", 16_000], ["default", "rotated".length]]);
  });

  describe("a write made before the stored row", () => {
    const at = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();
    const DAY = 24 * 60 * 60_000;

    // Wins: made after the stored row; made just now on a machine whose clock
    // runs a day slow (corrected by its own `sentAt`); or made while this same
    // device's earlier write was still in flight.
    it.each([
      { label: "made after the stored row", writtenAt: () => at(60_000), sentAt: () => at(60_000), deviceId: "device-old" },
      { label: "made just now on a day-slow clock", writtenAt: () => at(-DAY), sentAt: () => at(-DAY), deviceId: "device-old" },
      { label: "made by the device that wrote the stored row", writtenAt: () => at(-DAY), sentAt: () => at(0), deviceId: "device-1" },
      {
        label: "made by the device that deleted the stored row",
        writtenAt: () => at(-DAY),
        sentAt: () => at(0),
        deviceId: "device-1",
        deletedFirst: true,
      },
    ])("is written when $label", async ({ writtenAt, sentAt, deviceId, deletedFirst }) => {
      await put([sealed({ value: "stored" })]);
      if (deletedFirst) await call("DELETE", "/attention/account/vault/all/provider_key/anthropic?deviceId=device-1");
      raw.exec(`update account_vault_items set updated_at = '${at(-60_000)}'`);
      const result = await call("PUT", "/attention/account/vault", {
        itemResults: true, sentAt: sentAt(), deviceId, items: [sealed({ value: "mine", writtenAt: writtenAt() })],
      });
      expect(result.body).toMatchObject({ ok: true, written: 1, results: [{ status: "written" }] });
      expect((await call("GET", "/attention/account/vault")).body.items).toMatchObject([{ value: "mine" }]);
    });

    it.each([
      { label: "an older delete from another device", writtenAt: -DAY, deviceId: "device-old", deleted: false },
      { label: "a newer delete", writtenAt: 1_000, deviceId: "device-old", deleted: true },
      { label: "an older delete from the device that wrote it", writtenAt: -DAY, deviceId: "device-1", deleted: true },
    ])("answers $label against the stored row", async ({ writtenAt, deviceId, deleted }) => {
      await put([sealed({ value: "kept" })]);
      const result = await call(
        "DELETE",
        `/attention/account/vault/all/provider_key/anthropic?writtenAt=${encodeURIComponent(at(writtenAt))}`
          + `&sentAt=${encodeURIComponent(at(0))}&deviceId=${deviceId}`,
      );
      if (deleted) {
        expect(result.body).toMatchObject({ ok: true, deleted: true });
      } else {
        expect(result.status).toBe(409);
        expect(result.body).toMatchObject({ code: "stale", current: { key: "anthropic", value: "kept" } });
      }
      expect((await call("GET", "/attention/account/vault")).body.items)
        .toMatchObject([deleted ? { deleted: true, value: null } : { value: "kept" }]);
    });
  });

  it("bounds the value", async () => {
    expect((await put([sealed({ value: "x".repeat(10_000) })])).status).toBe(400);
    expect((await put([sealed({ value: "" })])).status).toBe(400);
  });

  // Nothing rotating is stored yet, but the column is what lets one join later
  // without repeating the two-machines-one-refresh-token bug.
  it("records which machine may refresh a rotating credential", async () => {
    await put([sealed({ kind: "integration", key: "linear", refreshOwner: "machine-abc" })]);

    const read = await call("GET", "/attention/account/vault");
    expect(read.body.items).toMatchObject([{ refreshOwner: "machine-abc" }]);
  });

  it("leaves refreshOwner null for a credential that never rotates", async () => {
    await put([sealed()]);
    expect((await call("GET", "/attention/account/vault")).body.items)
      .toMatchObject([{ refreshOwner: null }]);
  });

  // Same page-boundary bug as settings, one column wider: the vault's tiebreak
  // has to include `item_kind` because the primary key does.
  it("walks every item exactly once when a whole page shares one updated_at", async () => {
    const stamp = "2031-05-05T05:05:05.000Z";
    const total = MAX_ITEMS_PER_READ + 5;
    const insert = raw.prepare(`
      insert into account_vault_items(
        user_id, scope_key, item_kind, item_key, ciphertext, updated_at,
        writer_device_id, refresh_owner
      ) values (?, 'all', 'secret', ?, 'v1.unreadable.unreadable', ?, 'device-1', null)
    `);
    for (let index = 0; index < total; index += 1) {
      insert.run(...([USER, `bulk.${String(index).padStart(5, "0")}`, stamp] as never[]));
    }

    const seen: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 10; page += 1) {
      const suffix: string = cursor ? `?since=${cursor}` : "";
      const read = await call("GET", `/attention/account/vault${suffix}`);
      for (const item of read.body.items as Array<Record<string, unknown>>) {
        seen.push(item.key as string);
      }
      cursor = read.body.cursor as string | null;
      if (!read.body.truncated) break;
    }

    expect(seen).toHaveLength(total);
    expect(new Set(seen).size).toBe(total);
  });

  it("still accepts a legacy bare-timestamp cursor", async () => {
    await put([sealed()]);
    const legacy = new Date().toISOString();
    raw.exec("update account_vault_items set updated_at = '2000-01-01T00:00:00.000Z'");
    const read = await call(
      "GET",
      `/attention/account/vault?since=${encodeURIComponent(legacy)}`,
    );
    expect(read.body.items).toHaveLength(0);
  });

  // The keys list exists so status views never open a credential: no value
  // may ride on it, and it shows only the caller's live rows of one scope.
  it("lists keys without values, and reads one named item", async () => {
    await put([
      sealed(),
      sealed({ kind: "provider_login", key: "grok/a", value: "login-blob" }),
      sealed({ key: "openai", value: "sk-gone" }),
      sealed({ scope: "repo:github.com/o/r", key: "repo-only", value: "sk-repo" }),
    ]);
    await put([sealed({ key: "other-account", value: "sk-other" })], OTHER_USER);
    await call("DELETE", "/attention/account/vault/all/provider_key/openai?deviceId=device-1");

    const keys = await call("GET", "/attention/account/vault/keys?scope=all");
    expect(keys.body.items).toEqual([
      { scope: "all", kind: "provider_key", key: "anthropic", updatedAt: expect.any(String) },
      { scope: "all", kind: "provider_login", key: "grok/a", updatedAt: expect.any(String) },
    ]);
    expect(JSON.stringify(keys.body)).not.toMatch(/sk-|login-blob/);
    const logins = await call("GET", "/attention/account/vault/keys?scope=all&kind=provider_login");
    expect(logins.body.items).toEqual([expect.objectContaining({ key: "grok/a" })]);

    const one = await call("GET", "/attention/account/vault/item?scope=all&kind=provider_key&key=anthropic");
    expect(one.body.item).toMatchObject({ key: "anthropic", value: "sk-live-abc123" });
    const missing = await call("GET", "/attention/account/vault/item?scope=all&kind=provider_key&key=other-account");
    expect(missing).toEqual({ status: 200, body: { ok: true, item: null } });
  });

  it("hides old OpenCode login copies from status and refuses to move or end them", async () => {
    const key = "opencode/0123456789ab.base";
    const ref = { scope: "all", kind: "provider_login", key };
    // An existing row predates the write guard. Reads must never open it.
    const prior = migratedDb(migrationFiles(path.join(__dirname, "../migrations")))();
    env = { ...env, DB: d1Over(prior).DB } as never;
    prior.prepare(`
      insert into account_vault_items(user_id, scope_key, item_kind, item_key, ciphertext, updated_at, deleted)
      values (?, 'all', 'provider_login', ?, 'v2.AAAA.BBBB', ?, 0)
    `).run(USER, key, new Date().toISOString());
    const decrypt = vi.spyOn(crypto.subtle, "decrypt");
    try {
      for (const change of [{ machine: "cloud", on: true }, { end: true }]) {
        expect((await call("PUT", "/attention/account/vault/where", { items: [ref], ...change })).status).toBe(400);
      }
      expect((await call("GET", "/attention/account/vault/keys?scope=all")).body.items).toEqual([]);
      const named = await call("GET", `/attention/account/vault/item?scope=all&kind=provider_login&key=${encodeURIComponent(key)}`);
      expect(named.body.item).toMatchObject({ key, value: null });
      const { items } = (await call("GET", "/attention/account/vault")).body;
      expect(items).toMatchObject([{ key, value: null }]);
      expect(items).not.toHaveProperty("0.deleted");
      expect(items).not.toHaveProperty("0.withheld");
      expect(decrypt).not.toHaveBeenCalled();
    } finally {
      decrypt.mockRestore();
      prior.close();
    }
  });

  it.each(["antigravity", "codex"])("redacts retired %s logins without telling released desktops to sign out", async (provider) => {
    const key = `${provider}/0123456789ab.base`;
    const ref = { scope: "all", kind: "provider_login", key };
    // Simulate a post-0019 row (live tombstone-safe record with empty ciphertext).
    raw.prepare(`
      insert into account_vault_items(
        user_id, scope_key, item_kind, item_key, ciphertext, updated_at, writer_device_id, refresh_owner, deleted
      ) values (?, 'all', 'provider_login', ?, '', ?, 'dev-1', null, 0)
    `).run(USER, key, new Date().toISOString());
    const read = async (machine: string) => (await call("GET", "/attention/account/vault", undefined, USER,
      { "x-ade-machine-key": machine, "x-ade-vault-where": "1" })).body.items;
    const named = await call("GET", `/attention/account/vault/item?scope=all&kind=provider_login&key=${encodeURIComponent(key)}`);
    expect(named.body.item).toMatchObject({ key, value: null });
    expect(named.body.item).not.toHaveProperty("withheld");
    expect((await call("PUT", "/attention/account/vault/where", { items: [ref], machine: "laptop", on: false })).status).toBe(200);
    expect(await read("laptop")).toMatchObject([{ key, value: null, withheld: true }]);
    const allowed = await read("desktop");
    expect(allowed).toMatchObject([{ key, value: null }]);
    expect(allowed).not.toHaveProperty("0.withheld");
    expect((await call("DELETE", `/attention/account/vault/all/provider_login/${encodeURIComponent(key)}`)).status).toBe(200);
  });

  // The account directory's cron publishes a Linear grant it renewed, with the
  // directory secret and no account token. It may only replace the item that
  // still holds the refresh token the directory spent (linearRenewal.ts).
  it("replaces a Linear item over the directory lease route only while it holds the spent refresh token", async () => {
    const scope = "repo:github.com/o/r";
    const linear = (refreshToken: string) => JSON.stringify({ v: 1, authMode: "oauth", token: `a-${refreshToken}`, refreshToken, expiresAt: null, clientId: "c" });
    const lease = async (body: Record<string, unknown>, headers: Record<string, string> = { "x-ade-directory-auth": "directory-secret" }, userId = USER) => {
      const url = new URL(`https://relay.test/directory/accounts/${userId}/vault/linear-lease`);
      const response = await handleDirectoryLinearLeasePublish(
        new Request(url, { method: "PUT", headers, body: JSON.stringify({ scope, refreshOwner: "ade-cloud-directory", ...body }) }),
        { ...env, DIRECTORY_AUTH_SECRET: "directory-secret" } as never,
        url,
        assertDirectoryProvenance as never,
        async (_env, clerkUserId) => [clerkUserId],
      );
      return { status: response!.status, body: await response!.json() as Record<string, unknown> };
    };
    const value = async (userId = USER) =>
      ((await call("GET", `/attention/account/vault/item?scope=${scope}&kind=integration&key=linear`, undefined, userId)).body.item as { value: string; refreshOwner: string | null } | null);

    await put([sealed({ scope, kind: "integration", key: "linear", value: linear("r0") })]);
    await put([sealed({ scope, kind: "integration", key: "linear", value: linear("r0") })], OTHER_USER);

    expect((await lease({ spentRefreshToken: "r0", value: linear("r1") }, {})).status).toBe(403);
    expect((await lease({ spentRefreshToken: "r0", value: linear("r1") }, { "x-ade-directory-auth": "directory-secret", origin: "https://app.ade-app.dev" })).status).toBe(403);
    expect((await lease({ spentRefreshToken: "r0", value: linear("r1"), scope: "all" })).status).toBe(400);
    // Not the spent token: a new sign-in is never overwritten.
    expect((await lease({ spentRefreshToken: "r-other", value: linear("r1") })).body).toEqual({ ok: true, written: 0 });
    expect(JSON.parse((await value())!.value).refreshToken).toBe("r0");

    expect((await lease({ spentRefreshToken: "r0", value: linear("r1") })).body).toEqual({ ok: true, written: 1 });
    expect(await value()).toMatchObject({ refreshOwner: "ade-cloud-directory" });
    expect(JSON.parse((await value())!.value).refreshToken).toBe("r1");
    expect(JSON.parse((await value(OTHER_USER))!.value).refreshToken).toBe("r0");
    // Once replaced, the same publish finds nothing to replace.
    expect((await lease({ spentRefreshToken: "r0", value: linear("r2") })).body).toEqual({ ok: true, written: 0 });
    await call("DELETE", `/attention/account/vault/${encodeURIComponent(scope)}/integration/linear?deviceId=device-1`);
    expect((await lease({ spentRefreshToken: "r1", value: linear("r3") })).body).toEqual({ ok: true, written: 0 });
  });

  it("refuses the item and keys reads from a browser", async () => {
    await put([sealed()]);
    for (const pathname of [
      "/attention/account/vault/item?scope=all&kind=provider_key&key=anthropic",
      "/attention/account/vault/keys?scope=all",
    ]) {
      const url = new URL(`https://relay.test${pathname}`);
      const response = await handleAccountVaultRoute(
        new Request(url, { headers: { origin: "https://app.ade-app.dev" } }),
        env,
        url,
        USER,
        url.pathname.split("/").filter(Boolean).slice(2),
      );
      expect(response?.status).toBe(403);
      expect(await response?.text()).not.toContain("sk-live");
    }
  });

  it("hands a sign-in's value only to the computers it is for, on every route that answers a value", async () => {
    const login = { scope: "all", kind: "provider_login", key: "cursor/aaaaaaaaaaaa.base", value: "login-UNIQUEMARKER" };
    const ref = { scope: login.scope, kind: login.kind, key: login.key };
    const from = (machine: string, headers: Record<string, string> = {}) => ({ "x-ade-machine-key": machine, "x-ade-vault-where": "1", ...headers });
    const path = `/attention/account/vault/all/provider_login/${encodeURIComponent(login.key)}`;
    /** Every answer that can hold the value, as `headers` gets it. */
    const answers = async (headers: Record<string, string>): Promise<string[]> => {
      const stale = { ...login, value: "other", ifRevision: "absent" };
      return (await Promise.all([
        call("GET", "/attention/account/vault", undefined, USER, headers),
        call("GET", `/attention/account/vault/item?scope=all&kind=provider_login&key=${encodeURIComponent(login.key)}`, undefined, USER, headers),
        call("PUT", "/attention/account/vault", { items: [stale], itemResults: true, deviceId: "other-device" }, USER, headers),
        call("DELETE", `${path}?ifRevision=absent`, undefined, USER, headers),
      ])).map((answer) => JSON.stringify(answer.body));
    };
    const gets = async (headers: Record<string, string>): Promise<boolean> => {
      const found = (await answers(headers)).map((answer) => answer.includes("UNIQUEMARKER"));
      expect(new Set(found).size).toBe(1);
      return found[0]!;
    };
    const set = (body: Record<string, unknown>) => call("PUT", "/attention/account/vault/where", { items: [ref], ...body });

    await put([login]);
    expect([await gets(from("laptop")), await gets({})]).toEqual([true, true]);

    await set({ machine: "laptop", on: false });
    expect([await gets(from("laptop")), await gets(from("desktop")), await gets(from("new-computer"))]).toEqual([false, true, true]);
    // The app that knows the where hears "not for you"; one that does not hears a removal, never a damaged value.
    expect((await call("GET", "/attention/account/vault", undefined, USER, from("laptop"))).body.items)
      .toMatchObject([{ value: null, withheld: true, where: { mode: "except", machines: [WHERE_AS_BEFORE_KEY, "laptop"] } }]);
    expect((await call("GET", "/attention/account/vault", undefined, USER, { "x-ade-machine-key": "laptop" })).body.items)
      .toMatchObject([{ value: null, deleted: true }]);

    // The owner's next renewal (an ordinary write) does not widen it, from an older app either.
    await put([{ ...login, value: "renewed-UNIQUEMARKER" }]);
    expect(await gets(from("laptop"))).toBe(false);

    // DAEX Cloud is one place, whatever computer of it asks.
    await set({ machine: "__ade_cloud__", on: false });
    expect([await gets(from("cloud-1", { "x-ade-machine-kind": "cloud" })), await gets(from("desktop"))]).toEqual([false, true]);

    await set({ machine: "laptop", on: true });
    expect(await gets(from("laptop"))).toBe(true);

    // Signed out everywhere: nothing left to hand out, and every computer that returns hears why.
    await set({ end: true });
    expect((await call("GET", "/attention/account/vault", undefined, USER, from("desktop"))).body.items)
      .toMatchObject([{ value: null, deleted: true, where: { mode: "only", machines: [] } }]);
    expect(raw.prepare("select ciphertext from account_vault_items").all()).toEqual([{ ciphertext: "" }]);

    // A sign-in made again at the same key starts over, whoever writes it.
    await put([login]);
    expect(await gets(from("laptop"))).toBe(true);
  });

  it("changes every copy of an account together, or none while another writer keeps winning one of them", async () => {
    const copies = ["aaaaaaaaaaaa", "bbbbbbbbbbbb"].map((origin) => ({ scope: "all", kind: "provider_login", key: `cursor/${origin}.base`, value: origin }));
    await put(copies);
    const real = env.DB;
    const turnOff = async (races: number) => {
      env.DB = {
        prepare: (sql: string) => {
          if (sql.includes("set where_scope") && races-- > 0) {
            raw.prepare("update account_vault_items set updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', updated_at, '+0.001 seconds') where item_key = 'cursor/bbbbbbbbbbbb.base'").run();
          }
          return real.prepare(sql);
        },
      } as unknown as typeof real;
      const answer = await call("PUT", "/attention/account/vault/where", {
        items: copies.map(({ scope, kind, key }) => ({ scope, kind, key })), machine: "laptop", on: false,
      });
      env.DB = real;
      const changed = raw.prepare("select where_scope from account_vault_items").all().filter((row) => (row as { where_scope: unknown }).where_scope != null);
      return [answer.status, changed.length];
    };
    expect(await turnOff(99)).toEqual([409, 0]);
    expect(await turnOff(1)).toEqual([200, 2]);
  });

  it("enforces full where scopes on MCP secrets and withholds them from excluded computers and DAEX Cloud", async () => {
    const token = {
      scope: "all",
      kind: "secret",
      key: "mcp/HIGGSFIELD/oauth/token",
      value: "MCPSECRET-TOK",
      refreshOwner: "mac-air-device",
    };
    const header = { scope: "all", kind: "secret", key: "mcp/HIGGSFIELD/header/X-Key", value: "MCPSECRET-HDR" };
    const refs = [token, header].map(({ scope, kind, key }) => ({ scope, kind, key }));
    const from = (machine: string, extra: Record<string, string> = {}) => ({
      "x-ade-machine-key": machine,
      "x-ade-vault-where": "1",
      ...extra,
    });
    const hasSecret = async (headers: Record<string, string>): Promise<boolean> =>
      JSON.stringify((await call("GET", "/attention/account/vault", undefined, USER, headers)).body).includes("MCPSECRET");

    await put([token, header]);
    expect([
      await hasSecret(from("mac-pro")),
      await hasSecret(from("mac-air")),
      await hasSecret(from("cloud-1", { "x-ade-machine-kind": "cloud" })),
    ]).toEqual([true, true, true]);

    // Restrict MCP credentials to mac-pro only: mac-air and DAEX Cloud never receive the values.
    const restrict = await call("PUT", "/attention/account/vault/where", {
      items: refs,
      where: { mode: "only", machines: ["mac-pro"] },
    });
    expect(restrict.status).toBe(200);
    expect([
      await hasSecret(from("mac-pro")),
      await hasSecret(from("mac-air")),
      await hasSecret(from("cloud-1", { "x-ade-machine-kind": "cloud" })),
    ]).toEqual([true, false, false]);
    const withheldView = (await call("GET", "/attention/account/vault", undefined, USER, from("mac-air"))).body.items;
    expect(withheldView).toMatchObject([
      { key: "mcp/HIGGSFIELD/header/X-Key", value: null, withheld: true, where: { mode: "only", machines: ["mac-pro"] } },
      { key: "mcp/HIGGSFIELD/oauth/token", value: null, withheld: true, refreshOwner: "released", where: { mode: "only", machines: ["mac-pro"] } },
    ]);

    // A new account with the same service has its own immutable slot. It
    // starts on Cloud and can be narrowed without changing the older login.
    const personal = { ...header, key: "mcp/_c585a3a5-01c1-4598-877d-6dc5accaccec/header/X-Key", value: "SECOND" };
    await put([personal]);
    const cloud = from("cloud-1", { "x-ade-machine-kind": "cloud" });
    const readCloud = async () => (await call("GET", "/attention/account/vault", undefined, USER, cloud)).body.items;
    expect(await readCloud()).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: personal.key, value: "SECOND" }),
      expect.objectContaining({ key: header.key, value: null, withheld: true }),
    ]));
    expect((await call("PUT", "/attention/account/vault/where", {
      items: [{ scope: personal.scope, kind: personal.kind, key: personal.key }],
      where: { mode: "except", machines: ["__ade_cloud__"] },
    })).status).toBe(200);
    expect(await readCloud()).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: personal.key, value: null, withheld: true }),
    ]));

    // Non-MCP secrets and `end: true` on MCP/integration rows are rejected; integration rows accept `where`.
    expect((await call("PUT", "/attention/account/vault/where", {
      items: [{ scope: "all", kind: "secret", key: "other/secret" }],
      where: { mode: "only", machines: ["mac-pro"] },
    })).status).toBe(400);
    expect((await call("PUT", "/attention/account/vault/where", { items: refs, end: true })).status).toBe(400);
    await put([
      { scope: "all", kind: "integration", key: "appstore", value: "asc-primary" },
    ]);
    const ascRefs = [
      { scope: "all", kind: "integration", key: "appstore" },
      { scope: "all", kind: "integration", key: "appstore_teams" },
    ];
    expect((await call("PUT", "/attention/account/vault/where", {
      items: ascRefs,
      where: { mode: "only", machines: ["mac-pro"] },
    })).status).toBe(200);
    // Inserting `appstore_teams` without `where` while `appstore` is restricted inherits `appstore`'s `where` atomically.
    await put([
      { scope: "all", kind: "integration", key: "appstore_teams", value: "x".repeat(40_000) },
    ]);
    const macAirAsc = (await call("GET", "/attention/account/vault", undefined, USER, from("mac-air"))).body.items as Array<Record<string, unknown>>;
    expect(macAirAsc.find((item) => item.key === "appstore_teams")).toMatchObject({
      value: null,
      withheld: true,
      where: { mode: "only", machines: ["mac-pro"] },
    });
    const tooLargeAsc = await put([
      { scope: "all", kind: "integration", key: "appstore_teams", value: "x".repeat(64_001) },
    ]);
    expect(tooLargeAsc.status).toBe(400);
    expect(tooLargeAsc.body).toMatchObject({ ok: false, reason: "value too large" });
    expect((await call("PUT", "/attention/account/vault/where", { items: ascRefs, end: true })).status).toBe(400);

    // Clearing the restriction (`where: null`) makes them available everywhere again.
    expect((await call("PUT", "/attention/account/vault/where", { items: refs, where: null })).status).toBe(200);
    expect([
      await hasSecret(from("mac-air")),
      await hasSecret(from("cloud-1", { "x-ade-machine-kind": "cloud" })),
    ]).toEqual([true, true]);
  });

  it("migration 0019 purges retired OAuth ciphertext while keeping active keys/logins and avoiding Codex/Antigravity sign-out tombstones", async () => {
    const migrationsDir = path.join(__dirname, "../migrations");
    const allMigrations = migrationFiles(migrationsDir);
    const purgeSqlPath = allMigrations.find((file) => file.endsWith("0019_purge_retired_provider_logins.sql"));
    expect(purgeSqlPath).toBeTruthy();
    const pre0019Db = migratedDb(allMigrations.filter((file) => file !== purgeSqlPath))();
    const priorStamp = "2026-10-01T00:00:00.000Z";
    const insertRow = pre0019Db.prepare(`
      insert into account_vault_items(
        user_id, scope_key, item_kind, item_key, ciphertext, updated_at,
        writer_device_id, refresh_owner, deleted, where_scope, where_at
      ) values (?, 'all', ?, ?, ?, ?, 'dev-1', ?, 0, ?, ?)
    `);
    const retiredTombstoned: Array<[string, string]> = [
      ["provider_login", "claude/0123456789ab.default"],
      ["provider_login", "claude-pass/0123456789ab"],
      ["provider_login", "cloud-claude-token"],
      ["provider_login", "claude"],
      ["provider_login", "proxy/0123456789ab.base"],
      ["integration", "claude-pass/0123456789ab"],
      ["integration", "cloud-claude-token"],
      ["integration", "claude"],
    ];
    const retiredRedactedInPlace: Array<[string, string]> = [
      ["provider_login", "codex/0123456789ab.base"],
      ["provider_login", "codex/0123456789ab/x.work"],
      ["provider_login", "antigravity/0123456789ab.personal"],
    ];
    const preserved: Array<[string, string]> = [
      ["provider_api_key", "openai"],
      ["provider_api_key", "anthropic"],
      // OpenCode retirement must not purge or tombstone the legacy record.
      ["provider_login", "opencode/0123456789ab.base"],
      ["integration", "cloud-key-codex"],
      ["integration", "api-connection/conn_1"],
      ["integration", "linear"],
      ["provider_login", "cursor/0123456789ab.base"],
      ["provider_login", "grok/0123456789ab.base"],
    ];
    for (const [kind, key] of [...retiredTombstoned, ...retiredRedactedInPlace, ...preserved]) {
      insertRow.run(USER, kind, key, `v2.sealed.${key}`, priorStamp, "dev-1", '{"mode":"only","machines":["mac-1"]}', priorStamp);
    }

    // Even before 0019 runs, the new Worker must redact unpurged retired rows without decrypting ciphertext.
    const unpurgedEnv = { DB: d1Over(pre0019Db).DB, VAULT_ENCRYPTION_KEY: TEST_KEY } as never;
    for (const key of ["proxy/0123456789ab.base", "claude-pass/0123456789ab", "codex/0123456789ab.base", "antigravity/0123456789ab.personal"]) {
      const preUrl = new URL(`https://relay.test/attention/account/vault/item?scope=all&kind=provider_login&key=${encodeURIComponent(key)}`);
      const preRes = await handleAccountVaultRoute(new Request(preUrl), unpurgedEnv, preUrl, USER, ["vault", "item"]);
      expect(preRes?.status).toBe(200);
      expect(await preRes?.json()).toMatchObject({ ok: true, item: { key, value: null } });
    }

    pre0019Db.exec(fs.readFileSync(purgeSqlPath!, "utf8"));

    // Simulate an old Worker writing a fresh proxy row in the rollout gap between 0019 and trigger install.
    insertRow.run(USER, "provider_login", "proxy/gap999999999.base", "v2.sealed.gap", "2026-10-02T00:00:00.000Z", "dev-1", null, null);
    const triggersPath = path.join(__dirname, "../schema/attention_triggers.sql");
    pre0019Db.exec(fs.readFileSync(triggersPath, "utf8"));

    const selectRow = pre0019Db.prepare(
      "select ciphertext, deleted, refresh_owner, where_scope, where_at, updated_at from account_vault_items where user_id = ? and item_kind = ? and item_key = ?",
    );
    expect(selectRow.get(USER, "provider_login", "proxy/gap999999999.base")).toMatchObject({
      deleted: 1,
      ciphertext: "",
      refresh_owner: null,
    });
    // Once triggers are installed, neither an old Worker INSERT nor a same-device UPDATE can restore retired ciphertext.
    expect(() =>
      insertRow.run(USER, "provider_login", "proxy/post-trigger.base", "v2.sealed.late", "2026-10-03T00:00:00.000Z", "dev-1", null, null),
    ).toThrow(/retired provider login rejected/);
    expect(() =>
      pre0019Db
        .prepare("update account_vault_items set deleted = 0, ciphertext = 'v2.sealed.revived' where user_id = ? and item_key = ?")
        .run(USER, "proxy/0123456789ab.base"),
    ).toThrow(/retired provider login rejected/);
    for (const [kind, key] of retiredTombstoned) {
      const row = selectRow.get(USER, kind, key) as Record<string, unknown>;
      expect(row).toMatchObject({ deleted: 1, ciphertext: "", refresh_owner: null, where_scope: null, where_at: null });
      expect(String(row.updated_at) > priorStamp).toBe(true);
    }
    for (const [kind, key] of retiredRedactedInPlace) {
      const row = selectRow.get(USER, kind, key) as Record<string, unknown>;
      expect(row).toMatchObject({
        deleted: 0,
        ciphertext: "",
        refresh_owner: null,
        where_scope: '{"mode":"only","machines":["mac-1"]}',
        updated_at: priorStamp,
      });
    }
    for (const [kind, key] of preserved) {
      const row = selectRow.get(USER, kind, key) as Record<string, unknown>;
      expect(row).toMatchObject({
        deleted: 0,
        ciphertext: `v2.sealed.${key}`,
        refresh_owner: "dev-1",
        where_scope: '{"mode":"only","machines":["mac-1"]}',
        updated_at: priorStamp,
      });
    }

    // Reading the migrated DB over the vault route must succeed with value: null on wiped rows without trying to decrypt empty ciphertext.
    const migratedEnv = { DB: d1Over(pre0019Db).DB, VAULT_ENCRYPTION_KEY: TEST_KEY } as never;
    const itemUrl = new URL(`https://relay.test/attention/account/vault/item?scope=all&kind=provider_login&key=${encodeURIComponent("codex/0123456789ab.base")}`);
    const itemRes = await handleAccountVaultRoute(
      new Request(itemUrl, { headers: { "x-ade-machine-key": "mac-1", "x-ade-vault-where": "1" } }),
      migratedEnv,
      itemUrl,
      USER,
      ["vault", "item"],
    );
    expect(itemRes?.status).toBe(200);
    expect(await itemRes?.json()).toMatchObject({ ok: true, item: { key: "codex/0123456789ab.base", value: null } });
  });

  it("does not answer routes that are not its own", async () => {
    const url = new URL("https://relay.test/attention/account/settings");
    const response = await handleAccountVaultRoute(
      new Request(url),
      env,
      url,
      USER,
      ["settings"],
    );
    expect(response).toBeNull();
  });
});
