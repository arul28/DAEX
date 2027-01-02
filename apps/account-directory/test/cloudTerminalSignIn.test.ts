import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encodeConnectionRoute } from "../../desktop/src/shared/connectionRoute";
import { encodeMentionConnection } from "../../desktop/src/shared/mentionConnection";
import { connectionPreferencesVaultKey, OPEN_CODE_CONSOLE_BASE_URL } from "../../desktop/src/shared/apiConnections";
import { encodeOpenCodeRegistryId } from "../../desktop/src/shared/opencodeProviders";
import { hasSavedCloudSignInKey } from "../src/cloud/accountSignIns";
import { CLOUD_CLI_CLAIM_HEADER, CLOUD_LAUNCH_SIGN_IN_INTERRUPTED, CLOUD_LAUNCH_SIGN_IN_TIMED_OUT, CLOUD_SIGN_IN_CODE_RETRY, CLOUD_SIGN_IN_END_GRACE_MS, CLOUD_SIGN_IN_WAIT_MS, LEGACY_CLOUD_LAUNCH_SIGN_IN_TIMED_OUT, type CloudLaunchRecord } from "../src/cloud/contract";
import { SIGN_IN_ENDED_FREE_NOTE } from "../src/cloud/signInWait";
import { failUnjoinedLaunches } from "../src/cloud/launches";
import { createCloudProvider } from "../src/cloud/provider";
import { buildCloudHarness, INSTANCE, MINUTE, NOW, OWNER, seedAccount, seedComputer, type Harness } from "./cloudAccountHarness";
import { mintToken } from "./jwks";

describe("Claude CLI launch sign-in", () => {
  const originalFetch = globalThis.fetch;
  const id = "0b7c2f4e-9a51-4d0e-8c1a-3f6b2d9e7a10";
  const path = "/cloud/launches/" + id;
  const launch = { kind: "cli", provider: "claude", modelId: "claude-sonnet-5", prompt: "Fix the login page." };
  const request = {
    launchId: id, kind: "lane", sizeId: "medium", project: { origin: "https://github.com/Acme/Widgets.git" },
    lane: { id: "5d1e8a3c-2b4f-4e6a-9c7d-1f0b3a5e8c21", name: "Fix the login page" }, launch,
  };
  let harness: Harness;
  let clock: number;
  beforeEach(async () => {
    const token = await mintToken({ sub: OWNER });
    clock = NOW;
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    harness = buildCloudHarness({ getToken: () => token, getClock: () => clock });
    Object.assign(harness.env, { CLERK_SECRET_KEY: "sk_test", CLOUD_LAUNCH_JOIN_KEY: "join-key-test", WEB_CLIENT_ORIGIN: "https://app.ade.test" });
    seedAccount(harness, OWNER);
    harness.insert("cloud_settings", { key: "template_version", value: "ade@3", updated_at: NOW });
    harness.exec("update cloud_accounts set plan = 'paid', paid_plan = 'plus', stripe_status = 'active', included_milli = 300000 where user_id = ?", OWNER);
    const start = await harness.send(OWNER, "POST", "/cloud/launches", request);
    expect(start.status).toBe(201);
    // A slow join must still leave the full sign-in window plus cleanup grace.
    clock += 12 * MINUTE;
    const waiting = await harness.send(OWNER, "PUT", path + "/stages", {
      state: "waiting_for_sign_in",
      signIn: { provider: "claude", kind: "terminal", providerInstanceId: "claude-2", jobId: "job-aaaaaaaa", url: "https://auth.example.test/device",
        userCode: "ABCD-1234", reason: "Private login output", needsPastedCode: true, expiresAt: clock + CLOUD_SIGN_IN_WAIT_MS },
      stages: [{ id: "clone", status: "running" }, { id: "sign_in", status: "running", detail: "Claude" }],
    });
    expect(waiting.status).toBe(200);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    globalThis.fetch = originalFetch;
  });

  const version = "a".repeat(32);
  const replacement = "b".repeat(32);
  function cloudKeyFixture(vendor: string, enabled: boolean, rejected = false, keyVersion = version, disabledFor?: string) {
    Object.assign(harness.env, {
      PUSH_RELAY_URL: "https://relay.test",
      ACTIVITY_RELAY: { fetch: async (input: RequestInfo | URL) => {
        const url = new URL(String(input));
        const kind = url.searchParams.get("kind");
        const key = url.searchParams.get("key");
        if (key === connectionPreferencesVaultKey && disabledFor) {
          const value = JSON.stringify({ version: 1, targets: [{
            machineKey: "__ade_cloud__", harness: disabledFor, disabled: [`key:${vendor}:default`], preferred: [],
          }] });
          return Response.json({ ok: true, item: { scope: "all", kind, key, value, updatedAt: new Date(clock).toISOString() } });
        }
        const value = key === vendor ? "test-key" : key === "native-key-summary-" + vendor
          ? JSON.stringify({ keyVersion, useForCloudChats: enabled, rejectedAt: rejected ? "2026-11-01T00:00:00.000Z" : null }) : null;
        return Response.json({ ok: true, item: value ? { scope: "all", kind, key, value } : null });
      } },
    });
  }

  it("keeps Claude setup separate from API keys and returns only status on save and removal", async () => {
    const route = "/cloud/sign-ins/claude-setup";
    const token = "sk-ant-oat01-" + "x".repeat(48);
    let items: Record<string, unknown>[] = [];
    Object.assign(harness.env, { PUSH_RELAY_URL: "https://relay.test", ACTIVITY_RELAY: {
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const { pathname } = new URL(String(input));
        if (pathname === "/attention/account/settings") return Response.json({ settings: [] });
        if (pathname === "/attention/account/vault/keys") return Response.json({}, { status: 404 });
        if (pathname === "/attention/account/vault" && init?.method === "PUT") items = JSON.parse(String(init.body)).items;
        if (pathname === "/attention/account/vault/all/integration/cloud-claude-setup-v1" && init?.method === "DELETE") items = [];
        return Response.json({ ok: true, items, truncated: false });
      },
    } });
    expect((await harness.send(OWNER, "PUT", route, { key: "not-an-oauth-token" })).status).toBe(400);
    expect(items).toHaveLength(0);
    const response = await harness.send(OWNER, "PUT", route, { key: token });
    expect(response.status).toBe(200);
    const body = await response.json() as { signIns: Record<string, unknown>[] };
    expect(JSON.stringify(body)).not.toContain(token);
    expect(body.signIns).toContainEqual(expect.objectContaining({ id: "claude-setup", enabled: true, saved: true, providers: [] }));
    expect(items).toMatchObject([{ kind: "integration", key: "cloud-claude-setup-v1", where: { mode: "only", machines: ["__ade_cloud__"] } }]);
    // Switched off: no new token, and the saved one can still be removed.
    Object.assign(harness.env, { CLOUD_CLAUDE_SUBSCRIPTION: "0" });
    expect((await harness.send(OWNER, "PUT", route, { key: token })).status).toBe(410);
    const listed = await (await harness.send(OWNER, "GET", "/cloud/sign-ins")).json() as { signIns: Record<string, unknown>[] };
    expect(listed.signIns).toContainEqual(expect.objectContaining({ id: "claude-setup", enabled: false, saved: true }));
    const removed = await harness.send(OWNER, "DELETE", route);
    expect(removed.status).toBe(200);
    expect(items).toHaveLength(0);
  });

  it("keeps added Claude accounts apart from the main one, Cloud-only and off with the switch", async () => {
    const token = (letter: string) => "sk-ant-oat01-" + letter.repeat(48);
    const route = (id: string) => "/cloud/sign-ins/" + id;
    const vault = new Map<string, Record<string, any>>();
    Object.assign(harness.env, { PUSH_RELAY_URL: "https://relay.test", ACTIVITY_RELAY: {
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const { pathname } = new URL(String(input));
        if (pathname === "/attention/account/settings") return Response.json({ settings: [] });
        if (pathname === "/attention/account/vault/keys") return Response.json({}, { status: 404 });
        const key = decodeURIComponent(pathname.split("/attention/account/vault/all/integration/")[1] ?? "");
        if (key && init?.method === "DELETE") vault.delete(key);
        if (key) return Response.json({ ok: true, item: vault.get(key) ?? null });
        if (init?.method === "PUT") for (const item of JSON.parse(String(init.body)).items) vault.set(item.key, item);
        return Response.json({ ok: true, items: [...vault.values()], truncated: false });
      },
    } });
    const send = async (method: string, id: string, body?: Record<string, unknown>) => {
      const response = await harness.send(OWNER, method, id ? route(id) : "/cloud/sign-ins", body);
      const text = await response.text();
      expect(text).not.toContain("sk-ant-oat01-");
      return { status: response.status, row: (JSON.parse(text).signIns ?? []).find((row: { id: string }) => row.id === "claude-setup") };
    };
    const work = "claude-cloud-ab12cd34";
    const workKey = "cloud-claude-setup-v1." + work;
    expect((await send("PUT", work, { key: token("a") })).status, "a new account needs a name").toBe(400);
    expect((await send("PUT", "claude-cloud-nope", { key: token("a"), name: "Work" })).status).toBe(404);
    expect(vault.size).toBe(0);
    const added = await send("PUT", work, { key: token("a"), name: "Work" });
    expect(added.row).toMatchObject({ saved: false, accounts: [{ id: work, name: "Work" }] });
    expect(vault.get(workKey)?.where).toEqual({ mode: "only", machines: ["__ade_cloud__"] });
    // A new token keeps the name.
    await send("PUT", work, { key: token("b") });
    expect(vault.get(workKey)?.value).toContain(token("b"));
    expect((await send("GET", "")).row.accounts).toMatchObject([{ id: work, name: "Work" }]);
    for (let n = 0; n < 8; n += 1) expect((await send("PUT", "claude-cloud-0000000" + n, { key: token("c"), name: "Extra " + n })).status).toBe(200);
    expect((await send("PUT", "claude-cloud-00000009", { key: token("c"), name: "Too many" })).status).toBe(400);
    expect((await send("PUT", work, { key: token("d") })).status, "the limit does not stop a replacement").toBe(200);
    Object.assign(harness.env, { CLOUD_CLAUDE_SUBSCRIPTION: "0" });
    expect((await send("PUT", work, { key: token("e") })).status).toBe(410);
    expect((await send("DELETE", work)).row.accounts).toHaveLength(8);
    expect(vault.has(workKey)).toBe(false);
  });

  it.each([
    ["claude", "claude-opus-5", "anthropic", "CLOUD_CLAUDE_SUBSCRIPTION"],
    ["codex", "gpt-5.5", "openai", "CLOUD_CODEX_SUBSCRIPTION"],
  ] as const)("admits a %s subscription in a Cloud chat while its switch is on, also for an automation", async (provider, modelId, vendor, flag) => {
    const body = {
      launchId: "1c8d3e5f-0b62-4e1f-9d2b-4a7c3e0f8b21", kind: "chat", sizeId: "medium", project: request.project,
      lane: { id: "6e2f9b4d-3c5a-4f7b-8d8e-2a1c4b6f9d32", name: "New chat" },
      chat: { provider, modelId, permissions: "default", prompt: "Hi" },
    };
    const start = (over = {}) => harness.send(OWNER, "POST", "/cloud/launches", { ...body, ...over });
    const automation = { madeBy: { kind: "agent", agent: "automation" } };
    cloudKeyFixture(vendor, false);
    // The other provider's switch says nothing about this one.
    Object.assign(harness.env, { CLOUD_CLAUDE_SUBSCRIPTION: undefined, CLOUD_CODEX_SUBSCRIPTION: undefined, [flag]: "0" });
    expect(await (await start()).json()).toMatchObject({ error: { code: "cli_only" } });
    expect(await (await start(automation)).json()).toMatchObject({ error: { code: "cli_only" } });
    Object.assign(harness.env, { CLOUD_CLAUDE_SUBSCRIPTION: "0", CLOUD_CODEX_SUBSCRIPTION: "0", [flag]: undefined });
    const made = { id: "subscribedbox01", status: "running", type: "default", metadata: {}, resources: { cpu: 2, memory: 4, disk: 4 } };
    harness.net.instances.set(made.id, made);
    harness.net.once.push({ match: /^POST .*\/instances$/, reply: harness.net.reply(made, 201) });
    expect((await start(automation)).status).toBe(201);
  });

  it("offers a plan only once the channel's promoted image meets its provider_plans floor, and turns back off on rollback", async () => {
    // The server goes live at the merge; new computers run the last release until promote-template.mjs --move promotes a newer build.
    harness.exec("delete from cloud_settings where key = 'provider_plans_ready_stable'");
    harness.exec("delete from cloud_settings where key = 'template_version'");
    for (const [key, value] of [["template_version_stable", "ade@60"], ["template_version_beta", "ade@70"]]) harness.insert("cloud_settings", { key, value, updated_at: NOW });
    cloudKeyFixture("anthropic", false);
    const offered = async () => ((await (await harness.send(OWNER, "GET", "/cloud/sign-ins")).json()) as { signIns: { id: string; enabled?: boolean }[] })
      .signIns.filter((row) => row.id === "claude-setup" || row.id === "codex-plan").map((row) => row.enabled);
    const start = () => harness.send(OWNER, "POST", "/cloud/launches", {
      launchId: "1c8d3e5f-0b62-4e1f-9d2b-4a7c3e0f8b21", kind: "chat", sizeId: "medium", project: request.project,
      lane: { id: "6e2f9b4d-3c5a-4f7b-8d8e-2a1c4b6f9d32", name: "New chat" },
      chat: { provider: "claude", modelId: "claude-opus-5", permissions: "default", prompt: "Hi" },
    });
    // A client /booted report (e.g. via ADE_MIN_VERSION) cannot flip the fleet-wide channel floor.
    seedComputer(harness, { template_version: "ade@60" });
    expect((await harness.send(OWNER, "POST", `/cloud/instances/${INSTANCE}/booted`, { adeVersion: "1.2.200", features: ["chat_queue", "provider_plans"] })).status).toBe(200);
    expect(await offered(), "boot reports never flip a channel before promotion").toEqual([false, false]);
    expect(await (await start()).json()).toMatchObject({ error: { code: "cli_only" } });

    // Beta promotion writes provider_plans_ready_beta = ade@70.
    harness.insert("cloud_settings", { key: "provider_plans_ready_beta", value: "ade@70", updated_at: NOW });
    expect(await offered(), "Beta promotion says nothing about a Stable account").toEqual([false, false]);
    harness.exec("insert or replace into account_update_tracks values (?, 'beta', ?)", OWNER, NOW);
    expect(await offered()).toEqual([true, true]);
    // Rolling Beta back to ade@69 below the ade@70 floor turns plans back off automatically.
    harness.exec("update cloud_settings set value = 'ade@69' where key = 'template_version_beta'");
    expect(await offered()).toEqual([false, false]);
    harness.exec("update cloud_settings set value = 'ade@71' where key = 'template_version_beta'");
    expect(await offered()).toEqual([true, true]);

    // Stable promotion turns plans on for Stable accounts; moving Stable back below its floor turns them off.
    harness.exec("update account_update_tracks set track = 'stable' where user_id = ?", OWNER);
    harness.insert("cloud_settings", { key: "provider_plans_ready_stable", value: "ade@61", updated_at: NOW });
    expect(await offered(), "Stable ade@60 is still below floor ade@61").toEqual([false, false]);
    harness.exec("update cloud_settings set value = 'ade@61' where key = 'template_version_stable'");
    expect(await offered()).toEqual([true, true]);
    // A Beta account follows Beta's floor, even while Stable is ready.
    harness.exec("update account_update_tracks set track = 'beta' where user_id = ?", OWNER);
    harness.exec("update cloud_settings set value = 'ade@69' where key = 'template_version_beta'");
    expect(await offered(), "Beta rolled back below ade@70 turns plans off for Beta accounts even when Stable is ready").toEqual([false, false]);
    harness.exec("update account_update_tracks set track = 'stable' where user_id = ?", OWNER);
    Object.assign(harness.env, { CLOUD_CLAUDE_SUBSCRIPTION: "0" });
    expect(await offered(), "the switch still wins").toEqual([false, true]);
  });

  it.each(["claude", "codex", "antigravity"])("with the plans off, checks %s key consent before allocating a computer", async provider => {
    // Plans off: both go back to the CLI-only rule.
    Object.assign(harness.env, { CLOUD_CLAUDE_SUBSCRIPTION: "0", CLOUD_CODEX_SUBSCRIPTION: "0" });
    const vendor = provider === "codex" ? "openai" : provider === "antigravity" ? "antigravity-gemini" : "anthropic";
    const launchId = "1c8d3e5f-0b62-4e1f-9d2b-4a7c3e0f8b21";
    const body = {
      launchId, kind: "chat", sizeId: "medium", project: request.project,
      lane: { id: "6e2f9b4d-3c5a-4f7b-8d8e-2a1c4b6f9d32", name: "New chat" },
      chat: { provider, modelId: provider === "codex" ? "gpt-5.5" : provider === "antigravity" ? "gemini-3.1-pro" : "claude-opus-5", permissions: "default", prompt: "Hi" },
    };
    const start = (over: Record<string, unknown> = {}) => harness.send(OWNER, "POST", "/cloud/launches", { ...body, ...over });
    if (provider !== "antigravity") {
      cloudKeyFixture(vendor, false);
      expect(await (await start()).json()).toMatchObject({ error: { code: "cli_only" } });
      cloudKeyFixture(vendor, true);
      expect(await (await start({ madeBy: { kind: "agent", agent: "chat" } })).json()).toMatchObject({ error: { code: "cli_only" } });
    }
    const explicit = { chat: { ...body.chat, credentialId: "default", expectedCloudKeyVersion: version } };
    cloudKeyFixture(vendor, true, false, version, provider);
    expect(await (await start(explicit)).json()).toMatchObject({ error: { code: "key_unavailable" } });
    cloudKeyFixture(vendor, false, false, replacement);
    expect(await (await start(explicit)).json()).toMatchObject({ error: { code: "key_unavailable" } });
    cloudKeyFixture(vendor, true, true);
    expect(await (await start(explicit)).json()).toMatchObject({ error: { code: "key_unavailable" } });
    expect(harness.rows("select * from cloud_launches where launch_id = ?", launchId)).toHaveLength(0);
    cloudKeyFixture(vendor, false);
    const made = { id: "explicitbox0001", status: "running", type: "default", metadata: {}, resources: { cpu: 2, memory: 4, disk: 4 } };
    harness.net.instances.set(made.id, made);
    harness.net.once.push({ match: /^POST .*\/instances$/, reply: harness.net.reply(made, 201) });
    expect((await start(explicit)).status).toBe(201);
  });

  it.each([
    ["claude", "anthropic", "claude-opus-5", true],
    ["codex", "openai", "gpt-5.5", true],
    ["grok", "xai", "xai/grok-4.7", true],
    ["antigravity", "antigravity-gemini", "gemini-3.1-pro", true],
    ["codex", "openai", "gpt-5.5", false],
    ["grok", "xai", "xai/grok-4.7", false],
    ["antigravity", "antigravity-gemini", "gemini-3.1-pro", false],
  ] as const)("rechecks the reviewed %s Settings key (%s, %s) on retry with boot confirmation %s", async (provider, vendor, modelId, confirmed) => {
    const launchId = "1c8d3e5f-0b62-4e1f-9d2b-4a7c3e0f8b21";
    const url = "/cloud/launches/" + launchId;
    const chat = { provider, modelId, expectedCloudKeyVersion: version, permissions: "default", prompt: "Hi" };
    const create = { provider, model: modelId, cloudKeyVersion: version };
    const nested = (over = {}) => ({ kind: "chat", chat: { create: { ...create, ...over } } });
    const start = (over = {}) => harness.send(OWNER, "POST", "/cloud/launches", {
      ...request, launchId, kind: "chat", chat, launch: nested(), ...over,
    });
    const unavailable = async (over = {}) => expect(await (await start(over)).json())
      .toMatchObject({ error: { code: "key_unavailable" } });
    // Grok has no per-harness connection preference. Its native key's
    // scope, consent, rejection and version are checked below.
    if (provider !== "grok") {
      cloudKeyFixture(vendor, true, false, version, provider);
      await unavailable();
    }
    cloudKeyFixture("absent", true);
    await unavailable();
    cloudKeyFixture(vendor, false);
    await unavailable();
    cloudKeyFixture(vendor, true, true);
    await unavailable();
    cloudKeyFixture(vendor, true, false, replacement);
    await unavailable();
    await unavailable({ launch: undefined });
    await unavailable({ chat: { ...chat, expectedCloudKeyVersion: undefined } });
    cloudKeyFixture(vendor, true);
    for (const conflict of [
      { cloudKeyVersion: replacement }, { credentialId: "default" }, { instanceId: provider }, { presetId: "saved" },
      { disableAutomaticApiKey: true }, { model: "different" }, { provider: "opencode" },
    ]) expect((await start({ launch: nested(conflict) })).status).toBe(400);
    for (const conflict of [
      { chat: { ...chat, credentialId: "default" } }, { chat: { ...chat, preferApiKey: true } },
      { madeBy: { kind: "agent", agent: "chat" } }, { launch: { ...nested(), parentGrant: {} } },
      { continueChat: { machineKey: "cloud-previous", chatId: "saved" } },
    ]) expect((await start(conflict)).status).toBe(400);
    expect(harness.rows("select * from cloud_launches where launch_id = ?", launchId)).toHaveLength(0);
    const made = { id: "settingsbox01", status: "running", type: "default", metadata: {}, resources: { cpu: 2, memory: 4, disk: 4 } };
    harness.net.instances.set(made.id, made);
    harness.net.once.push({ match: /^POST .*\/instances$/, reply: harness.net.reply(made, 201) });
    expect((await start()).status).toBe(201);
    const status = async () => (await harness.send(OWNER, "GET", url)).json();
    const saved = await status() as { request: { chat: Record<string, unknown> } };
    expect(saved.request.chat).toMatchObject({ provider, modelId, cloudKeyVersion: version, automaticCloudKey: true });
    expect(saved.request.chat).not.toHaveProperty("credentialId");
    expect(saved.request.chat).not.toHaveProperty("expectedCloudKeyVersion");
    if (confirmed) {
      expect((await harness.send(OWNER, "PUT", url + "/stages",
        { selectedKey: { provider, credentialId: "default", cloudKeyVersion: version } })).status).toBe(200);
    }
    expect((await harness.send(OWNER, "PUT", url + "/stages", { state: "failed", error: "Clone failed" })).status).toBe(200);
    cloudKeyFixture(vendor, false);
    await unavailable({ retry: true });
    expect(await status()).toMatchObject({ instanceId: made.id, state: "failed" });
    cloudKeyFixture(vendor, true, false, replacement);
    await unavailable({ retry: true });
    expect((await start({ retry: true, chat: { ...chat, expectedCloudKeyVersion: replacement },
      launch: nested({ cloudKeyVersion: replacement }) })).status).toBe(409);
    cloudKeyFixture(vendor, true);
    const next = { ...made, id: "settingsbox02" };
    harness.net.instances.set(next.id, next);
    harness.net.once.push({ match: /^POST .*\/instances$/, reply: harness.net.reply(next, 201) });
    expect((await start({ retry: true })).status).toBe(201);
    expect(await status()).toMatchObject({ instanceId: next.id, request: { chat: { automaticCloudKey: true, cloudKeyVersion: version } } });
  });

  it("checks the exact linked key and Cloud scope before provisioning or retrying a direct chat", async () => {
    const launchId = "1c8d3e5f-0b62-4e1f-9d2b-4a7c3e0f8b21";
    const url = "/cloud/launches/" + launchId;
    const model = "vendor/namespace/model:v1";
    const where = { mode: "everywhere", machines: [] };
    const nativeKeyRef = { provider: "openrouter", credentialId: "default", revision: "a".repeat(64) };
    const row = {
      id: "50cc47e6-7c15-45e1-aac9-27c28692c32a", revision: "2026-11-01T00:00:00.000Z", nativeKeyRef,
      baseUrl: "https://openrouter.ai/api/v1", format: "chat", models: [model], headerNames: [], where, harnesses: ["codex"],
    };
    const presetId = encodeConnectionRoute({ harness: "codex", id: row.id, revision: row.revision, model });
    const body = {
      launchId, kind: "chat", sizeId: "medium", project: request.project,
      lane: { id: "6e2f9b4d-3c5a-4f7b-8d8e-2a1c4b6f9d32", name: "Direct chat" },
      chat: { provider: "codex", modelId: model, permissions: "default", prompt: "Hi" },
      launch: { kind: "chat", chat: { create: { provider: "codex", model, presetId } } },
    };
    const start = (over = {}) => harness.send(OWNER, "POST", "/cloud/launches", { ...body, ...over });
    const source = { nativeKeyRef: { ...nativeKeyRef, revision: "b".repeat(64) }, where: { mode: "only", machines: ["local"] } };
    let disabled = false;
    Object.assign(harness.env, {
      PUSH_RELAY_URL: "https://relay.test",
      ACTIVITY_RELAY: { fetch: async (input: RequestInfo | URL) => {
        const relay = new URL(String(input));
        if (relay.pathname.endsWith("/api-connections") && !relay.search) {
          return Response.json({ connections: [row], nativeKeys: [source] });
        }
        const target = { machineKey: "__ade_cloud__", harness: "codex", preferred: [], disabled: ["api:" + row.id] };
        return Response.json({ item: disabled ? {
          ...Object.fromEntries(relay.searchParams), updatedAt: row.revision,
          value: JSON.stringify({ version: 1, targets: [target] }),
        } : null });
      } },
    });
    const refused = async () => expect(await (await start()).json()).toMatchObject({ error: { code: "key_unavailable" } });
    await refused();
    source.where = where;
    await refused();
    source.nativeKeyRef = nativeKeyRef;
    source.where = { mode: "only", machines: ["local"] };
    await refused();
    source.where = where;
    disabled = true;
    await refused();
    disabled = false;
    row.harnesses = ["opencode"];
    await refused();
    row.harnesses = ["codex"];
    expect((await start({ chat: { ...body.chat, credentialId: "default" } })).status).toBe(400);
    for (const conflict of [
      { connectionKeyVersion: row.revision }, { openCodeSelection: { source: "opencode" } },
      { cloudKeyVersion: "a".repeat(32) }, { instanceId: "codex" }, { model: "model:v1" },
      { presetId: presetId + "=" }, { presetId: " " + presetId }, { presetId: presetId.slice(0, -1) },
    ]) {
      const create = { ...body.launch.chat.create, ...conflict };
      expect((await start({ launch: { kind: "chat", chat: { create } } })).status).toBe(400);
    }
    expect((await start({ chat: { ...body.chat, modelId: "different" } })).status).toBe(400);
    expect(harness.rows("select * from cloud_launches where launch_id = ?", launchId)).toHaveLength(0);
    const made = { id: "directbox0001", status: "running", type: "default", metadata: {}, resources: { cpu: 2, memory: 4, disk: 4 } };
    harness.net.instances.set(made.id, made);
    harness.net.once.push({ match: /^POST .*\/instances$/, reply: harness.net.reply(made, 201) });
    expect((await start()).status).toBe(201);
    expect((await harness.send(OWNER, "GET", url)).status).toBe(409);
    const status = () => harness.send(OWNER, "GET", url + "?direct_connections=1");
    expect(await (await status()).json()).toMatchObject({ request: { launch: body.launch, disableAutomaticApiKey: true } });
    expect((await harness.send(OWNER, "GET", url + "/messages")).status).toBe(409);
    expect(await (await harness.send(OWNER, "GET", url + "/messages?direct_connections=1")).json()).toMatchObject({
      connection: { connectionPresetId: presetId, provider: "codex", modelId: model, targetKind: "chat" },
    });
    expect((await harness.send(OWNER, "PUT", url + "/stages", { state: "failed", error: "Clone failed" })).status).toBe(200);
    row.revision = "2026-11-02T00:00:00.000Z";
    expect(await (await start({ retry: true })).json()).toMatchObject({ error: { code: "key_unavailable" } });
    expect(await (await status()).json()).toMatchObject({ instanceId: made.id, state: "failed" });
  });

  it.each(["chat", "cli"])("binds a Console %s to the paid plan, model and consented revision even on retry", async kind => {
    const launchId = "1c8d3e5f-0b62-4e1f-9d2b-4a7c3e0f8b21";
    const url = "/cloud/launches/" + launchId;
    const zen = encodeOpenCodeRegistryId("opencode", "model-one");
    const go = encodeOpenCodeRegistryId("opencode-go", "model-one");
    const row = {
      id: "50cc47e6-7c15-45e1-aac9-27c28692c32a", revision: "2026-11-01T00:00:00.000Z",
      baseUrl: OPEN_CODE_CONSOLE_BASE_URL, format: "chat", models: [zen, go], headerNames: [], keyTail: "1234",
      where: { mode: "everywhere", machines: [] }, harnesses: ["opencode"], openCodeConsole: true,
    };
    Object.assign(harness.env, {
      PUSH_RELAY_URL: "https://relay.test",
      ACTIVITY_RELAY: { fetch: async (input: RequestInfo | URL) => Response.json(
        new URL(String(input)).pathname.endsWith("/api-connections") ? { connections: [row] } : { item: null },
      ) },
    });
    const selection = { id: "api:" + row.id, source: "opencode", keyVersion: row.revision };
    const body = (model = zen, overrides = {}) => {
      const controls = { model, openCodeSelection: selection, connectionKeyVersion: selection.keyVersion, ...overrides };
      const provider = "opencode";
      return {
        launchId, project: request.project, sizeId: "medium", lane: { id: "6e2f9b4d-3c5a-4f7b-8d8e-2a1c4b6f9d32", name: "Console" },
        ...(kind === "cli" ? { kind: "lane", launch: { kind, provider, modelId: model, cli: controls, prompt: "Hi" } } : {
          kind, chat: { provider, modelId: model, permissions: "default", prompt: "Hi" },
          launch: { kind, chat: { create: { provider, ...controls } } },
        }),
      };
    };
    const start = (value = {}) => harness.send(OWNER, "POST", "/cloud/launches", value);
    const goChoice = { openCodeSelection: { ...selection, source: "opencode-go" } };
    const unbound = { openCodeSelection: undefined, connectionKeyVersion: undefined };
    for (const invalid of [
      body(zen, unbound), body(go, unbound),
      body("opencode/glm-5", unbound), body("OpenCode-Go/beam-free", unbound),
      body("opencode/OpenCode-Go/beam-free", unbound), body("opencode/model-one"), body("opencode-go/model-one", goChoice),
      body(go), body(encodeOpenCodeRegistryId("opencode", "example-free")), body(zen, { credentialId: "default" }),
      body(zen, { connectionKeyVersion: "stale" }), body(zen, { openCodeSelection: { id: "account:local", source: "opencode" } }),
    ]) expect((await start(invalid)).status).toBe(400);
    row.openCodeConsole = false;
    expect((await start(body())).status).toBe(400);
    row.openCodeConsole = true;
    row.models = [go];
    expect((await start(body())).status).toBe(400);
    row.models = [zen, go];
    const made = { id: "consolebox001", status: "running", type: "default", metadata: {}, resources: { cpu: 2, memory: 4, disk: 4 } };
    harness.net.instances.set(made.id, made);
    harness.net.once.push({ match: /^POST .*\/instances$/, reply: harness.net.reply(made, 201) });
    expect((await start(body())).status).toBe(201);
    expect((await harness.send(OWNER, "GET", url)).status).toBe(409);
    const status = () => harness.send(OWNER, "GET", url + "?direct_connections=1");
    expect(await (await status()).json()).toMatchObject({ request: { launch: body().launch, disableAutomaticApiKey: true } });
    expect(await (await harness.send(OWNER, "GET", url + "/messages?direct_connections=1")).json()).toMatchObject({
      connection: { openCodeSelection: selection, connectionKeyVersion: selection.keyVersion, modelId: zen, targetKind: kind },
    });
    expect((await harness.send(OWNER, "PUT", url + "/stages", { state: "failed", error: "Clone failed" })).status).toBe(200);
    expect((await start({ ...body(go, goChoice), retry: true })).status).toBe(409);
    row.revision = "2026-11-02T00:00:00.000Z";
    expect(await (await start({ ...body(), retry: true })).json()).toMatchObject({ error: { code: "key_unavailable" } });
    expect(await (await status()).json()).toMatchObject({ instanceId: made.id, state: "failed" });
  });

  it.each(["same", "replacement", "legacy", "rejected", "unconfirmed", "cli-same", "cli-replacement", "cli-disabled"])("only retries the original Cloud key after setup fails (%s)", async scenario => {
    cloudKeyFixture("openai", true);
    const launchId = "1c8d3e5f-0b62-4e1f-9d2b-4a7c3e0f8b21";
    const url = "/cloud/launches/" + launchId;
    const cli = scenario.startsWith("cli-");
    const body = {
      launchId, kind: "chat", sizeId: "medium", project: request.project,
      lane: { id: "6e2f9b4d-3c5a-4f7b-8d8e-2a1c4b6f9d32", name: "Retry test" },
      ...(cli ? {
        kind: "lane", madeBy: { kind: "agent", agent: "automation" },
        launch: { kind: "cli", provider: "codex", modelId: "gpt-5.5", prompt: "Hi", cli: { credentialId: "default" } },
      } : { chat: { provider: "codex", modelId: "gpt-5.5", permissions: "default", prompt: "Hi", messageId: launchId } }),
    };
    for (const retry of [false, true]) {
      const made = { id: retry ? "retrybox0002" : "retrybox0001", status: "running", type: "default", metadata: {}, resources: { cpu: 2, memory: 4, disk: 4 } };
      harness.net.instances.set(made.id, made);
      harness.net.once.push({ match: /^POST .*\/instances$/, reply: harness.net.reply(made, 201) });
      if (retry && scenario.endsWith("replacement")) cloudKeyFixture("openai", false, false, replacement);
      if (retry && scenario === "cli-disabled") cloudKeyFixture("openai", true, false, version, "codex");
      if (retry && scenario === "rejected") cloudKeyFixture("openai", true, true);
      const response = await harness.send(OWNER, "POST", "/cloud/launches", { ...body, retry });
      if (retry && !scenario.endsWith("same")) {
        expect(await response.json()).toMatchObject({ error: { code: scenario === "unconfirmed" ? "cli_only" : "key_unavailable" } });
        // Resolving an unusable billing route must precede releasing the first computer.
        expect(await (await harness.send(OWNER, "GET", url)).json()).toMatchObject({ instanceId: "retrybox0001", state: "failed" });
        return;
      }
      expect(response.status).toBe(201);
      if (cli) {
        expect(await (await harness.send(OWNER, "GET", url)).json()).toMatchObject({ request: { cli: { cloudKeyVersion: version } } });
        if (!retry) expect((await harness.send(OWNER, "PUT", url + "/stages", { state: "failed", error: "Clone failed" })).status).toBe(200);
      } else if (retry) {
        const status = await harness.send(OWNER, "GET", url);
        expect(await status.json()).toMatchObject({ request: { disableAutomaticApiKey: true, chat: { credentialId: "default", cloudKeyVersion: version } } });
      } else {
        const confirm = (cloudKeyVersion: string) => harness.send(OWNER, "PUT", url + "/stages",
          { selectedKey: { provider: "codex", credentialId: "default", cloudKeyVersion } });
        expect((await confirm(replacement)).status).toBe(400);
        if (scenario !== "unconfirmed") expect((await confirm(version)).status).toBe(200);
        if (scenario === "legacy") {
          await harness.env.DB.prepare("update cloud_launches set request_json = json_remove(request_json, '$.chat.cloudKeyVersion') where launch_id = ?").bind(launchId).run();
        }
        expect((await harness.send(OWNER, "PUT", url + "/stages", { state: "failed", error: "Clone failed" })).status).toBe(200);
      }
    }
  });

  it.each(["host", "sweep", "legacy", "start-failed", "lost-reply"] as const)("only the retained computer can claim an unstarted subscription CLI once after sign-in stops (%s)", async how => {
    const instanceId = "madenew12345";
    const machineKey = "machine-1";
    const headers = { "x-ade-instance": instanceId, "x-ade-machine-key": machineKey };
    const read = async () => await (await harness.send(OWNER, "GET", path)).json() as CloudLaunchRecord;
    expect((await harness.send(OWNER, "POST", path + "/messages", { messageId: "followup", text: "Also check this." })).status).toBe(201);
    harness.exec("update cloud_computers set machine_key = ? where instance_id = ?", machineKey, instanceId);
    expect((await harness.send(OWNER, "POST", `/cloud/instances/${instanceId}/use`, {})).status).toBe(200);
    const stages = [{ id: "checkout", status: "done" }, { id: "agent", status: "pending" }];
    expect((await harness.send(OWNER, "PUT", path + "/stages", {
      state: "waiting_for_sign_in", stages: [...stages, { id: "sign_in", status: "running", detail: "Claude" }],
      signIn: { provider: "claude", kind: "terminal", providerInstanceId: "claude-2", expiresAt: clock + CLOUD_SIGN_IN_WAIT_MS },
    })).status).toBe(200);
    clock += how === "lost-reply" ? 2 * MINUTE : CLOUD_SIGN_IN_WAIT_MS + CLOUD_SIGN_IN_END_GRACE_MS + MINUTE;
    const stoppedSignIn = { state: "failed", error: how === "lost-reply" ? CLOUD_LAUNCH_SIGN_IN_INTERRUPTED : CLOUD_LAUNCH_SIGN_IN_TIMED_OUT, stages };
    if (how === "sweep") await failUnjoinedLaunches(harness.env, { provider: createCloudProvider("provider-key"), now: clock });
    else expect((await harness.send(OWNER, "PUT", path + "/stages", stoppedSignIn)).status).toBe(200);
    if (how === "legacy") {
      harness.exec("update cloud_launches set error = ?, request_json = json_remove(request_json, '$._cliSignInAccount') where launch_id = ?", LEGACY_CLOUD_LAUNCH_SIGN_IN_TIMED_OUT, id);
    }
    if (how === "host") {
      harness.insert("account_projects", { id: "ap_gadgets", user_id: OWNER, host: "github.com", repo_id: 42,
        repo_key: "repo:github.com/acme/gadgets", owner: "acme", name: "gadgets", added_at: NOW, change_seq: 1, updated_at: NOW });
      for (const repo of ["widgets", "gadgets"]) harness.insert("account_project_aliases", {
        user_id: OWNER, repo_key: "repo:github.com/acme/" + repo, project_id: "ap_gadgets", created_at: NOW,
      });
    }
    const stopped = await read();
    if (how === "host") expect(stopped.projectOrigin).toBe("github.com/acme/gadgets");
    const retainedCliSignIn = how === "legacy" ? { provider: "claude" } : { provider: "claude", providerInstanceId: "claude-2" };
    expect(stopped).toMatchObject({ state: "failed", sessionId: null, signIn: null, instanceId, machineKey, retainedCliSignIn });
    expect(await (await harness.send(OWNER, "GET", "/cloud/launches?active=1")).json())
      .toMatchObject({ launches: [{ launchId: id, retainedCliSignIn, machineKey }] });
    expect((await harness.send(OWNER, "POST", "/cloud/launches", { ...request, retry: true })).status).toBe(409);
    const args = { instanceId, laneId: request.lane.id, expectedUpdatedAt: stopped.updatedAt, expectedProjectOrigin: stopped.projectOrigin };
    const claim = (override = {}, who: Record<string, string> = headers) => harness.send(OWNER, "POST", path + "/resume-cli-sign-in?direct_connections=1", { ...args, ...override }, who);
    expect((await claim({}, { ...headers, "x-ade-machine-key": "other" })).status).toBe(409);
    expect((await claim({ expectedProjectOrigin: "github.com/acme/stale" })).status).toBe(409);
    expect((await claim({ laneId: id })).status).toBe(409);
    expect((await claim({ expectedUpdatedAt: stopped.updatedAt - 1 })).status).toBe(409);
    expect((await claim({ credentialId: "default" })).status).toBe(400);
    harness.exec("update cloud_computers set status = 'sleeping' where instance_id = ?", instanceId);
    expect((await read()).retainedCliSignIn).toEqual(retainedCliSignIn);
    expect((await claim()).status).toBe(409);
    harness.exec("update cloud_computers set status = 'running' where instance_id = ?", instanceId);
    clock += MINUTE;
    const ids = [crypto.randomUUID(), crypto.randomUUID()];
    const replies = await Promise.all(ids.map(claimId => claim({}, how === "lost-reply" ? { ...headers, [CLOUD_CLI_CLAIM_HEADER]: claimId } : headers)));
    expect(replies.map(reply => reply.status).sort()).toEqual([200, 409]);
    const resumed = await replies.find(reply => reply.ok)!.json() as CloudLaunchRecord;
    expect(resumed).toMatchObject({ state: "running", launchId: id, instanceId, projectOrigin: stopped.projectOrigin, request: stopped.request, cliSignInResumedAt: clock });
    expect(resumed.retainedCliSignIn).toBeUndefined();
    if (how === "lost-reply") {
      const winner = replies.findIndex(reply => reply.ok);
      const report = (cliSignInClaimId: string) => harness.send(OWNER, "PUT", path + "/stages", {
        state: "failed", laneId: args.laneId, error: "No reply", stages: [{ id: "agent", status: "failed" }],
        cliSignInResumedAt: 0, cliSignInClaimId,
      }, headers);
      expect(JSON.stringify(resumed)).not.toContain(ids[winner]);
      expect((await report(ids[1 - winner]!)).status).toBe(409);
      expect((await read()).state).toBe("running");
      expect((await report(ids[winner]!)).status).toBe(200);
      expect(await read()).toMatchObject({ state: "failed", sessionId: null });
      expect(harness.row("select state from cloud_launch_messages where launch_id = ? and seq = 1", id)).toEqual({ state: "failed" });
      expect((await claim()).status).toBe(409);
      return;
    }
    expect((await harness.send(OWNER, "PUT", path + "/stages", stoppedSignIn, headers)).status).toBe(409);
    const running = { state: "running", stages: [{ id: "agent", status: "running" }], cliSignInResumedAt: clock };
    expect((await harness.send(OWNER, "PUT", path + "/stages", running, headers)).status).toBe(200);
    if (how === "start-failed") {
      const failure = { ...running, state: "failed", stages: [{ id: "agent", status: "failed" }], error: "Account unavailable" };
      expect((await harness.send(OWNER, "PUT", path + "/stages", failure, headers)).status).toBe(200);
      expect(harness.row("select session_id, state, error from cloud_launch_messages where launch_id = ? and seq = 1", id))
        .toEqual({ state: "failed", session_id: null, error: failure.error });
      expect((await claim()).status).toBe(409);
      return;
    }
    const done = { state: "done", stages: [{ id: "agent", status: "done" }], sessionId: id, cliSignInResumedAt: clock };
    expect((await harness.send(OWNER, "PUT", path + "/stages", { ...done, sessionId: "wrong" }, headers)).status).toBe(409);
    expect((await harness.send(OWNER, "PUT", path + "/stages", done, headers)).status).toBe(200);
    expect(harness.row("select session_id, state from cloud_launch_messages where launch_id = ? and seq = 1", id)).toEqual({ state: "delivered", session_id: id });
    expect(harness.row("select session_id, state from cloud_launch_messages where launch_id = ? and seq = 2", id)).toEqual({ state: "failed", session_id: null });
    expect(harness.row("select sign_in_charged_at, sign_in_json from cloud_launches where launch_id = ?", id))
      .toEqual({ sign_in_charged_at: null, sign_in_json: null });
    expect((await claim()).status).toBe(409);
    expect((await read()).state).toBe("done");
  });

  it("keeps only recoverable CLI timeouts in Work after a day, until the original request expires", async () => {
    const instanceId = "madenew12345";
    harness.exec("update cloud_computers set machine_key = 'original' where instance_id = ?", instanceId);
    expect((await harness.send(OWNER, "POST", `/cloud/instances/${instanceId}/use`, {})).status).toBe(200);
    const failed = await harness.send(OWNER, "PUT", path + "/stages", {
      state: "failed", error: CLOUD_LAUNCH_SIGN_IN_TIMED_OUT, stages: [{ id: "agent", status: "pending" }],
    });
    const saved = await failed.json() as CloudLaunchRecord;
    const list = async () => await (await harness.send(OWNER, "GET", "/cloud/launches?active=1")).json();
    clock = saved.expiresAt - 1;
    expect(await list()).toMatchObject({ launches: [{ launchId: id, retainedCliSignIn: { provider: "claude" } }] });
    harness.exec("update cloud_launches set error = 'Setup failed' where launch_id = ?", id);
    expect(await list()).toEqual({ launches: [] });
    harness.exec("update cloud_launches set error = ? where launch_id = ?", CLOUD_LAUNCH_SIGN_IN_TIMED_OUT, id);
    harness.exec("update cloud_computers set deleted_at = ? where instance_id = ?", clock, instanceId);
    expect(await list()).toEqual({ launches: [] });
    harness.exec("update cloud_computers set deleted_at = null where instance_id = ?", instanceId);
    clock = saved.expiresAt;
    expect(await list()).toEqual({ launches: [] });
    expect(await (await harness.send(OWNER, "GET", path)).json()).not.toHaveProperty("retainedCliSignIn");
  });

  it("offers only an intact, never-started subscription, with the exact saved Codex account", async () => {
    const instanceId = "madenew12345";
    harness.exec("update cloud_computers set machine_key = 'original' where instance_id = ?", instanceId);
    expect((await harness.send(OWNER, "POST", `/cloud/instances/${instanceId}/use`, {})).status).toBe(200);
    const { request: original } = await (await harness.send(OWNER, "GET", path)).json() as CloudLaunchRecord;
    const codex = { ...original, cli: { ...original!.cli, provider: "codex", modelId: "gpt-5.5" },
      launch: { ...launch, provider: "codex", modelId: "gpt-5.5", cli: { instanceId: "codex-2" } } };
    for (const [saved, status, eligible] of [
      [codex, "pending", true],
      [codex, "running", false],
      [{ ...codex, madeBy: { kind: "automation" } }, "pending", false],
      [{ ...codex, launch: { ...codex.launch, cli: { credentialId: "default" } } }, "pending", false],
      [{ ...codex, launch: { ...codex.launch, cli: { presetId: "work" } } }, "pending", false],
      [{ ...codex, continueChat: { chatId: "saved" } }, "pending", false],
    ] as const) {
      harness.exec("update cloud_launches set state = 'failed', sign_in_json = null, error = ?, request_json = ?, stages_json = ? where launch_id = ?",
        LEGACY_CLOUD_LAUNCH_SIGN_IN_TIMED_OUT, JSON.stringify(saved), JSON.stringify([{ id: "agent", status }]), id);
      const read = await (await harness.send(OWNER, "GET", path)).json() as CloudLaunchRecord;
      expect(read.retainedCliSignIn).toEqual(eligible ? { provider: "codex", providerInstanceId: "codex-2" } : undefined);
    }
  });

  it("gives retries a fresh wait only while a daily slot remains", async () => {
    for (let attempt = 2; attempt <= 4; attempt++) {
      clock += MINUTE;
      expect((await harness.send(OWNER, "PUT", path + "/stages", { state: "failed", error: "Clone failed" })).status).toBe(200);
      // A provider never reuses a deleted computer's id.
      const made = { id: `retrybox000${attempt}`, status: "running", type: "default", metadata: {}, resources: { cpu: 2, memory: 4, disk: 4 } };
      harness.net.instances.set(made.id, made);
      harness.net.once.push({ match: /^POST .*\/instances$/, reply: harness.net.reply(made, 201) });
      const retry = await harness.send(OWNER, "POST", "/cloud/launches", { ...request, retry: true });
      expect(retry.status).toBe(201);
      clock += MINUTE;
      expect((await harness.send(OWNER, "PUT", path + "/stages", {
        state: "waiting_for_sign_in", signIn: { provider: "claude", kind: "terminal", expiresAt: clock + CLOUD_SIGN_IN_WAIT_MS },
        stages: [{ id: "sign_in", status: "running" }],
      })).status).toBe(200);
      expect(harness.row("select sign_in_free_opened_at from cloud_launches where launch_id = ?", id))
        .toMatchObject({ sign_in_free_opened_at: attempt <= 3 ? clock : null });
    }
  });

  it("keeps login data off the launch while clone is running", async () => {
    const read = await harness.send(OWNER, "GET", path);
    expect(await read.json()).toMatchObject({
      signIn: { kind: "terminal", providerInstanceId: "claude-2", url: null, jobId: null, userCode: null, reason: null, needsPastedCode: false, expiresAt: clock + 15 * MINUTE },
      stages: expect.arrayContaining([expect.objectContaining({ id: "clone", status: "running" })]),
    });
  });

  it("directs remote Claude and Codex link requests to the private terminal", async () => {
    const { instanceId } = await (await harness.send(OWNER, "GET", path)).json() as { instanceId: string };
    for (const provider of ["claude", "codex"] as const) {
      const reply = await harness.send(OWNER, "POST", `/cloud/instances/${instanceId}/sign-ins`, { provider });
      expect(reply.status).toBe(409);
      expect(await reply.json()).toMatchObject({ error: { code: "sign_in_elsewhere", message: expect.stringMatching(/terminal/i) } });
    }
  });

  it.each(["running", "verifying"])("forwards a %s Google sign-in status from the computer", async state => {
    const { instanceId } = await (await harness.send(OWNER, "GET", path)).json() as { instanceId: string };
    harness.exec("update cloud_computers set status = 'running' where instance_id = ?", instanceId);
    harness.net.instances.get(instanceId)!.status = "running";
    harness.net.hooks.exec = (_id, command) => command.includes("sign-in-status")
      ? { exit_code: 0, stdout: JSON.stringify({ state }) } : null;
    const status = await harness.send(OWNER, "GET", `/cloud/instances/${instanceId}/sign-ins/a_12345678`);
    expect(status.status).toBe(200);
    expect(await status.json()).toMatchObject({ jobId: "a_12345678", state });
    if (state === "running") {
      harness.net.hooks.exec = (_id, command) => command.includes("sign-in-code")
        ? { exit_code: 0, stdout: JSON.stringify({ state, verdict: "refused", needsPastedCode: true }) } : null;
      const refused = await harness.send(OWNER, "POST", `/cloud/instances/${instanceId}/sign-ins/a_12345678/code`, { code: "mistyped" });
      expect(await refused.json()).toMatchObject({ state, verdict: "refused", needsPastedCode: true, reason: CLOUD_SIGN_IN_CODE_RETRY });
    }
  });

  it("checks a child model's connection on a saved chat and on every launch claim across sign-in", async () => {
    const model = encodeMentionConnection({
      machineKey: "__ade_cloud__", harness: "codex", source: "openrouter",
      id: `api:${id}`, keyVersion: "r1", modelId: "vendor/Model",
    });
    expect(model).toBeTruthy();
    const message = { messageId: "followup", text: `Use (@model:${model}?effort=high&perm=plan).` };
    const { instanceId } = await (await harness.send(OWNER, "GET", path)).json() as { instanceId: string };
    harness.env.CLOUD_CHAT_MASTER_KEY = Buffer.alloc(32, 4).toString("base64");
    harness.exec("update cloud_computers set machine_key = 'mk-1', ade_version_at = ?, ade_features = 'chat_queue' where instance_id = ?", clock, instanceId);
    harness.insert("cloud_chat_copies", { user_id: OWNER, machine_key: "mk-1", chat_id: "chat-1", instance_id: instanceId, r2_key: "chats/x", updated_at: clock });
    const saved = "/cloud/chats/mk-1/chat-1/messages";
    const pending = path + "/messages";
    for (const url of [saved, pending]) {
      expect(await (await harness.send(OWNER, "POST", url, message)).json()).toMatchObject({ error: { code: "route_needs_computer" } });
    }
    expect(harness.rows("select message_id from cloud_chat_messages")).toEqual([]);
    harness.exec("update cloud_computers set ade_features = 'chat_queue,direct_connections' where instance_id = ?", instanceId);
    const queued = { ...message, messageId: "saved" };
    const reader = `/cloud/instances/${instanceId}/messages`;
    const claimId = "claim-aaaaaaaaaaaaaaaa";
    const current = { "x-ade-computer-features": "chat_queue,direct_connections" };
    expect((await harness.send(OWNER, "POST", saved, queued)).status).toBe(201);
    expect((await harness.send(OWNER, "POST", reader + "/saved/claim", { claimId }, current)).status).toBe(200);
    expect((await harness.send(OWNER, "PUT", reader + "/saved", {
      claimId, state: "waiting_for_sign_in", signIn: { provider: "codex", kind: "terminal" },
    })).status).toBe(200);
    // An older reader cannot inherit the claim. Its original owner can still finish it.
    expect((await harness.send(OWNER, "POST", reader + "/saved/claim", { claimId })).status).toBe(409);
    expect(await (await harness.send(OWNER, "GET", reader)).json()).toMatchObject({ messages: [] });
    expect(await (await harness.send(OWNER, "POST", saved, queued)).json()).toMatchObject({
      message: { ...queued, state: "waiting_for_sign_in" },
    });
    expect((await harness.send(OWNER, "POST", reader + "/saved/claim", { claimId }, current)).status).toBe(200);

    expect((await harness.send(OWNER, "POST", pending, message)).status).toBe(201);
    const modern = "?direct_connections=1";
    expect((await harness.send(OWNER, "GET", pending + "?codexTerminal=1")).status).toBe(409);
    expect(await (await harness.send(OWNER, "GET", pending + modern)).json()).toMatchObject({
      messages: expect.arrayContaining([expect.objectContaining(message)]),
    });
    harness.exec("update cloud_launches set session_id = 'started' where launch_id = ?", id);
    const claim = (query: string) => harness.send(OWNER, "POST", pending + "/followup/claim" + query, { claimId });
    expect((await claim("")).status).toBe(409);
    expect((await claim(modern)).status).toBe(200);
    expect((await claim("?direct_connections=0")).status).toBe(409);
    expect(await (await claim(modern)).json()).toMatchObject(message);

    // A computer can boot from the launch record without reading the queue.
    // The parent itself has no pinned connection, only the child in its prompt.
    for (const kind of ["cli", "chat"]) {
      const launchId = crypto.randomUUID();
      const url = "/cloud/launches/" + launchId;
      const target = kind === "cli" ? { launch: { ...launch, prompt: message.text } } : {
        kind: "chat", launch: { kind: "chat", chat: { create: { provider: "antigravity", model: "gemini-3.1-pro" } } },
        chat: { provider: "antigravity", modelId: "gemini-3.1-pro", permissions: "default", prompt: message.text },
      };
      expect((await harness.send(OWNER, "POST", "/cloud/launches", { ...request, launchId, ...target })).status).toBe(201);
      expect((await harness.send(OWNER, "GET", url)).status).toBe(409);
      expect(await (await harness.send(OWNER, "GET", url + modern)).json()).toMatchObject({
        request: { [kind]: { prompt: message.text } },
      });
    }
  });

  it("exposes the Antigravity link only to opted-in launch and queued-message clients", async () => {
    const signIn = {
      provider: "antigravity", kind: "url_paste", jobId: "a_12345678", signInId: "antigravity",
      url: "https://accounts.google.com/o/oauth2/auth", userCode: null, needsPastedCode: true, expiresAt: clock + CLOUD_SIGN_IN_WAIT_MS,
    };
    expect((await harness.send(OWNER, "PUT", path + "/stages", {
      state: "waiting_for_sign_in", signIn, stages: [{ id: "sign_in", status: "running" }],
    })).status).toBe(200);
    const legacy = { kind: "desktop", jobId: null, url: null, userCode: null, needsPastedCode: false, reason: expect.stringMatching(/Update DAEX/) };
    const modern = "?antigravityRemote=1";
    const old = "?codexTerminal=1";
    const { instanceId } = await (await harness.send(OWNER, "GET", path)).json() as { instanceId: string };
    harness.env.CLOUD_CHAT_MASTER_KEY = Buffer.alloc(32, 4).toString("base64");
    harness.exec("update cloud_computers set machine_key = 'mk-1' where instance_id = ?", instanceId);
    harness.insert("cloud_chat_copies", { user_id: OWNER, machine_key: "mk-1", chat_id: "chat-1", instance_id: instanceId, r2_key: "chats/x", updated_at: clock });
    const messages = "/cloud/chats/mk-1/chat-1/messages";
    expect((await harness.send(OWNER, "POST", messages, { messageId: "msg_google_000001", text: "Hi" })).status).toBe(201);
    harness.exec("update cloud_chat_messages set via_launch = 1, launch_id = ?, state = 'queued'", id);
    for (const query of [old, modern]) {
      const expected = query === modern ? signIn : legacy;
      expect(await (await harness.send(OWNER, "GET", path + query)).json()).toMatchObject({ signIn: expected });
      expect(await (await harness.send(OWNER, "POST", "/cloud/launches" + query, request)).json()).toMatchObject({ signIn: expected });
      expect(await (await harness.send(OWNER, "GET", messages + query)).json()).toMatchObject({ messages: [{ signIn: expected }] });
    }
  });

  it("treats Codex CLI sign-in waits as terminal for codexTerminal=1 clients and falls back to desktop for older clients", async () => {
    const waiting = await harness.send(OWNER, "PUT", path + "/stages", {
      state: "waiting_for_sign_in",
      signIn: {
        provider: "codex", kind: "device", providerInstanceId: "codex", jobId: "job-bbbbbbbb",
        url: "https://auth.openai.com/codex/device", userCode: "ABCD-12345",
        reason: "Private login output", needsPastedCode: false, expiresAt: clock + CLOUD_SIGN_IN_WAIT_MS,
      },
      stages: [{ id: "clone", status: "running" }, { id: "sign_in", status: "running", detail: "Codex" }],
    });
    expect(waiting.status).toBe(200);
    // Older client without ?codexTerminal=1 receives kind: "desktop" instead of a Claude terminal sheet.
    const legacyRead = await harness.send(OWNER, "GET", path);
    expect(await legacyRead.json()).toMatchObject({
      signIn: {
        provider: "codex", kind: "desktop", providerInstanceId: "codex", signInId: "codex",
        url: null, jobId: null, userCode: null, needsPastedCode: false,
        reason: "Update DAEX to sign in to Codex on DAEX Cloud, or add an OpenAI API key in Settings.",
      },
    });
    // Updated client sending ?codexTerminal=1 receives kind: "terminal".
    const modernRead = await harness.send(OWNER, "GET", path + "?codexTerminal=1");
    expect(await modernRead.clone().json()).toMatchObject({
      signIn: {
        provider: "codex", kind: "terminal", providerInstanceId: "codex", signInId: "codex",
        url: null, jobId: null, userCode: null, reason: null, needsPastedCode: false,
      },
    });
    // Repeated POST /cloud/launches applies the exact same client capability adapter.
    const legacyReplay = await harness.send(OWNER, "POST", "/cloud/launches", request);
    expect(legacyReplay.status).toBe(200);
    expect(await legacyReplay.json()).toMatchObject({
      signIn: { provider: "codex", kind: "desktop", signInId: "codex" },
    });
    const modernReplay = await harness.send(OWNER, "POST", "/cloud/launches?codexTerminal=1", request);
    expect(modernReplay.status).toBe(200);
    expect(await modernReplay.json()).toMatchObject({
      signIn: { provider: "codex", kind: "terminal", signInId: "codex" },
    });
    // A chat message that waits on this launch carries the same step, adapted the same way.
    harness.env.CLOUD_CHAT_MASTER_KEY = Buffer.alloc(32, 4).toString("base64");
    const { instanceId } = await modernRead.clone().json() as { instanceId: string };
    harness.exec("update cloud_computers set machine_key = 'mk-1' where instance_id = ?", instanceId);
    harness.insert("cloud_chat_copies", { user_id: OWNER, machine_key: "mk-1", chat_id: "chat-1", instance_id: instanceId, r2_key: "chats/x", updated_at: clock });
    const messages = "/cloud/chats/mk-1/chat-1/messages";
    expect((await harness.send(OWNER, "POST", messages, { messageId: "msg_codex_00000001", text: "Hi" })).status).toBe(201);
    harness.exec("update cloud_chat_messages set via_launch = 1, launch_id = ?, state = 'queued'", id);
    const kindOf = async (query: string) => ((await (await harness.send(OWNER, "GET", messages + query)).json()) as {
      messages: Array<{ signIn: { kind: string } | null }>;
    }).messages.map((message) => message.signIn?.kind);
    expect(await kindOf("")).toEqual(["desktop"]);
    expect(await kindOf("?codexTerminal=1")).toEqual(["terminal"]);
    clock += CLOUD_SIGN_IN_WAIT_MS;
    const ended = await harness.send(OWNER, "PUT", path + "/stages", { state: "failed", error: CLOUD_LAUNCH_SIGN_IN_TIMED_OUT });
    expect(ended.status).toBe(200);
    expect(await (await harness.send(OWNER, "GET", path + "?codexTerminal=1")).json()).toMatchObject({
      state: "failed", error: expect.stringMatching(/^Codex sign-in timed out after 15 minutes\./),
    });
  });

  it("recognizes API-store-only openai and openai#ade-cloud rows in GET /cloud/sign-ins", async () => {
    for (const key of ["openai", "openai#ade-cloud"]) {
      const vaultRow = { scope: "all", kind: "provider_api_key", key, value: "sk-openai-test", updatedAt: "2026-11-01T00:00:00.000Z" };
      Object.assign(harness.env, {
        PUSH_RELAY_URL: "https://relay.test",
        ACTIVITY_RELAY: {
          fetch: async (input: RequestInfo | URL) => {
            const url = new URL(String(input));
            if (url.pathname === "/attention/account/vault/keys") {
              return new Response(JSON.stringify({ ok: true, items: [{ scope: "all", kind: vaultRow.kind, key: vaultRow.key }] }), { status: 200 });
            }
            if (url.pathname === "/attention/account/vault/item"
              && url.searchParams.get("scope") === "all"
              && url.searchParams.get("kind") === vaultRow.kind
              && url.searchParams.get("key") === vaultRow.key) {
              return new Response(JSON.stringify({ ok: true, item: vaultRow }), { status: 200 });
            }
            if (url.pathname === "/attention/account/settings") {
              return new Response(JSON.stringify({ settings: [], truncated: false }), { status: 200 });
            }
            return new Response("{}", { status: 404 });
          },
        },
      });
      const response = await harness.send(OWNER, "GET", "/cloud/sign-ins");
      expect(response.status).toBe(200);
      const body = await response.json() as { signIns: Array<{ id: string; saved: boolean; savedAt: number | null }> };
      expect(body.signIns.find((entry) => entry.id === "codex")).toMatchObject({ id: "codex", saved: true, savedAt: null });
    }
  });

  function signInVault() {
    const store = new Map<string, { scope: string; kind: string; key: string; value: string; updatedAt: string }>();
    const rowId = (kind: string, key: string) => `${kind}:${key}`;
    Object.assign(harness.env, {
      PUSH_RELAY_URL: "https://relay.test",
      ACTIVITY_RELAY: {
        fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = new URL(String(input));
          const method = (init?.method ?? "GET").toUpperCase();
          if (method === "PUT" && url.pathname === "/attention/account/vault") {
            const results = [];
            for (const item of JSON.parse(String(init?.body)).items) {
              const name = rowId(item.kind, item.key);
              if (item.ifRevision && item.ifRevision !== store.get(name)?.updatedAt) {
                results.push({ status: "stale" });
              } else {
                store.set(name, { ...item, updatedAt: item.writtenAt });
                results.push({ status: "written" });
              }
            }
            return Response.json({ ok: true, results });
          }
          if (method === "GET" && url.pathname === "/attention/account/vault/keys") {
            const kind = url.searchParams.get("kind");
            const items = [...store.values()]
              .filter((row) => !kind || row.kind === kind)
              .map(({ value: _v, ...rest }) => rest);
            return new Response(JSON.stringify({ ok: true, items }), { status: 200 });
          }
          if (method === "GET" && url.pathname === "/attention/account/vault/item") {
            const kind = url.searchParams.get("kind") ?? "";
            const key = url.searchParams.get("key") ?? "";
            return new Response(JSON.stringify({ ok: true, item: store.get(rowId(kind, key)) ?? null }), { status: 200 });
          }
          if (method === "DELETE" && url.pathname.startsWith("/attention/account/vault/all/")) {
            const [, , , , , rawKind, rawKey] = url.pathname.split("/");
            store.delete(rowId(decodeURIComponent(rawKind ?? ""), decodeURIComponent(rawKey ?? "")));
            return new Response(JSON.stringify({ ok: true }), { status: 200 });
          }
          if (method === "GET" && url.pathname === "/attention/account/settings") {
            return new Response(JSON.stringify({ settings: [], truncated: false }), { status: 200 });
          }
          return new Response("{}", { status: 404 });
        },
      },
    });

    return { store, rowId };
  }

  it("mirrors and removes just the Cloud Gemini key without accepting a retired login", async () => {
    const { store, rowId } = signInVault();
    const path = "/cloud/sign-ins/antigravity";
    expect((await harness.send(OWNER, "PUT", path, { token: "retired-login" })).status).toBe(400);
    const response = await harness.send(OWNER, "PUT", path, { key: "test-gemini-key" });
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toContain("test-gemini-key");
    expect(JSON.parse(text).signIns).toContainEqual(expect.objectContaining({ id: "antigravity", saved: true }));
    const cloudRow = rowId("provider_api_key", "antigravity-gemini#ade-cloud");
    expect(store.get(cloudRow)?.value).toBe("test-gemini-key");
    const description = store.get(rowId("integration", "native-key-summary-antigravity-gemini#ade-cloud"))!;
    const prior = JSON.parse(description.value);
    description.value = JSON.stringify({ ...prior, rejectedAt: "2026-12-01", rejectedReason: "invalid" });
    expect(await hasSavedCloudSignInKey(harness.env, "Bearer test-token", "antigravity", true)).toBe(false);
    expect((await harness.send(OWNER, "PUT", path, { key: "replacement-key" })).status).toBe(200);
    const next = JSON.parse(store.get(rowId("integration", "native-key-summary-antigravity-gemini#ade-cloud"))!.value);
    expect(next).toMatchObject({ rejectedAt: null, rejectedReason: null });
    expect(next.keyVersion).not.toBe(prior.keyVersion);
    expect(store.get(cloudRow)?.value).toBe("replacement-key");
    expect(store.has(rowId("provider_api_key", "antigravity-gemini"))).toBe(false);
    expect(store.has(rowId("integration", "cloud-key-antigravity"))).toBe(true);
    expect((await harness.send(OWNER, "DELETE", path)).status).toBe(200);
    expect(store.size).toBe(0);
  });

  it("refuses a classic Copilot token before writing Cloud credentials", async () => {
    const { store } = signInVault();
    const response = await harness.send(OWNER, "PUT", "/cloud/sign-ins/copilot", { key: " GHP_classic " });
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("fine-grained");
    expect(store.size).toBe(0);
  });

  it.each([["codex", "openai"], ["antigravity", "antigravity-gemini"], ["copilot", "copilot"]] as const)(
    "checks a separate %s Cloud key independently of a rejected computer key", async (id, native) => {
      const { store, rowId } = signInVault();
      const updatedAt = "2026-12-01T00:00:00.000Z";
      const key = "native-key-summary-" + native;
      const value = JSON.stringify({ rejectedAt: updatedAt, useWhenSignedOut: false });
      store.set(rowId("provider_api_key", native), { scope: "all", kind: "provider_api_key", key: native, value: "computer-key", updatedAt });
      store.set(rowId("integration", key), { scope: "all", kind: "integration", key, value, updatedAt });
      expect(await hasSavedCloudSignInKey(harness.env, "Bearer test-token", id, true)).toBe(false);
      const response = await harness.send(OWNER, "PUT", "/cloud/sign-ins/" + id, { key: "separate-cloud-key" });
      expect(response.status).toBe(200);
      expect(JSON.parse(await response.text()).signIns).toContainEqual(expect.objectContaining({ id, eligibleForAutomaticUse: false, eligibleForExplicitUse: true, rejectedAt: null }));
      expect(store.get(rowId("integration", key))?.value).toBe(value);
      expect(await hasSavedCloudSignInKey(harness.env, "Bearer test-token", id)).toBe(false);
      expect(await hasSavedCloudSignInKey(harness.env, "Bearer test-token", id, true)).toBe(true);
      // Removing Cloud from the unified scope must also fence the
      // dedicated key and the integration fallback left by older clients.
      const primary = store.get(rowId("provider_api_key", native))!;
      Object.assign(primary, { withheld: true, value: null });
      const status = await harness.send(OWNER, "GET", "/cloud/sign-ins");
      expect(JSON.parse(await status.text()).signIns).toContainEqual(expect.objectContaining({
        id, saved: false, eligibleForAutomaticUse: false, eligibleForExplicitUse: false,
      }));
      expect(await hasSavedCloudSignInKey(harness.env, "Bearer test-token", id, true)).toBe(false);
      Object.assign(primary, { withheld: false, value: "computer-key" });
      expect(await hasSavedCloudSignInKey(harness.env, "Bearer test-token", id)).toBe(false);
      expect(await hasSavedCloudSignInKey(harness.env, "Bearer test-token", id, true)).toBe(true);
      const cloud = store.get(rowId("integration", key + "#ade-cloud"))!;
      cloud.value = JSON.stringify({ ...JSON.parse(cloud.value), useWhenSignedOut: false, useForCloudChats: true });
      expect(await hasSavedCloudSignInKey(harness.env, "Bearer test-token", id)).toBe(true);
      cloud.value = JSON.stringify({ ...JSON.parse(cloud.value), rejectedAt: updatedAt });
      expect(await hasSavedCloudSignInKey(harness.env, "Bearer test-token", id)).toBe(false);
      expect(await hasSavedCloudSignInKey(harness.env, "Bearer test-token", id, true)).toBe(false);
    },
  );

  it("replaces the original Cloud Codex mirror without retaining its rejected version", async () => {
    const { store, rowId } = signInVault();
    const url = "/cloud/sign-ins/codex";
    expect((await harness.send(OWNER, "PUT", url, { key: "original-codex" })).status).toBe(200);
    const name = rowId("integration", "native-key-summary-openai");
    const first = store.get(name)!;
    const prior = JSON.parse(first.value);
    first.value = JSON.stringify({ ...prior, rejectedAt: "2026-12-01" });
    expect(await hasSavedCloudSignInKey(harness.env, "Bearer test-token", "codex", true)).toBe(false);
    expect((await harness.send(OWNER, "PUT", url, { key: "replaced-codex" })).status).toBe(200);
    expect(store.get(rowId("provider_api_key", "openai"))?.value).toBe("replaced-codex");
    expect(JSON.parse(store.get(name)!.value).keyVersion).not.toBe(prior.keyVersion);
    expect(await hasSavedCloudSignInKey(harness.env, "Bearer test-token", "codex")).toBe(false);
    expect(await hasSavedCloudSignInKey(harness.env, "Bearer test-token", "codex", true)).toBe(true);
  });

  it.each(["mirror", "distinct", "scoped"])("removes the legacy Cloud Copilot PAT without removing a personal key (%s)", async kind => {
    const { store, rowId } = signInVault();
    const path = "/cloud/sign-ins/copilot";
    const stamp = { scope: "all", updatedAt: "2026-11-01T00:00:00.000Z" };
    const legacy = rowId("integration", "cloud-key-copilot");
    const primary = rowId("provider_api_key", "copilot");
    const personal = { ...stamp, kind: "provider_api_key", key: "copilot", value: kind === "distinct" ? "personal" : "cloud-pat",
      ...(kind === "scoped" ? { where: { mode: "everywhere", machines: [] } } : {}) };
    store.set(legacy, { ...stamp, kind: "integration", key: "cloud-key-copilot", value: JSON.stringify({ v: 1, token: "cloud-pat" }) });
    store.set(primary, personal);
    const removed = await harness.send(OWNER, "DELETE", path);
    expect(removed.status).toBe(200);
    expect(store.has(legacy)).toBe(false);
    if (kind === "mirror") {
      expect(store.has(primary)).toBe(false);
      expect(await removed.json()).toMatchObject({ signIns: expect.arrayContaining([expect.objectContaining({ id: "copilot", saved: false })]) });
      expect((await harness.send(OWNER, "DELETE", path)).status).toBe(200);
      expect(await hasSavedCloudSignInKey(harness.env, "Bearer test-token", "copilot", true)).toBe(false);
    } else {
      expect(store.get(primary)).toEqual(personal);
    }
  });

  it("handles DELETE /cloud/sign-ins/codex honestly across own-shared, cloud-mirrored, and empty vault states", async () => {
    const { store, rowId } = signInVault();
    // (a) API-store-only computer-shared `openai` key returns 409 and preserves `openai`.
    store.set(rowId("provider_api_key", "openai"), {
      scope: "all", kind: "provider_api_key", key: "openai", value: "sk-computer-shared", updatedAt: "2026-11-01T00:00:00.000Z",
    });
    const ownOnlyDelete = await harness.send(OWNER, "DELETE", "/cloud/sign-ins/codex");
    expect(ownOnlyDelete.status).toBe(409);
    expect(await ownOnlyDelete.json()).toMatchObject({ error: { code: "conflict", message: expect.stringMatching(/computer/i) } });
    expect(store.has(rowId("provider_api_key", "openai"))).toBe(true);

    // (b) Cloud-owned `openai#ade-cloud` removes cleanly with 200.
    store.clear();
    store.set(rowId("provider_api_key", "openai#ade-cloud"), {
      scope: "all", kind: "provider_api_key", key: "openai#ade-cloud", value: "sk-cloud-only", updatedAt: "2026-11-01T00:00:00.000Z",
    });
    const cloudDelete = await harness.send(OWNER, "DELETE", "/cloud/sign-ins/codex");
    expect(cloudDelete.status).toBe(200);
    const cloudBody = await cloudDelete.json() as { signIns: Array<{ id: string; saved: boolean }> };
    expect(cloudBody.signIns.find((entry) => entry.id === "codex")?.saved).toBe(false);
    expect(store.has(rowId("provider_api_key", "openai#ade-cloud"))).toBe(false);

    // (c) Empty DELETE stays idempotent 200.
    const emptyDelete = await harness.send(OWNER, "DELETE", "/cloud/sign-ins/codex");
    expect(emptyDelete.status).toBe(200);
    const emptyBody = await emptyDelete.json() as { signIns: Array<{ id: string; saved: boolean }> };
    expect(emptyBody.signIns.find((entry) => entry.id === "codex")?.saved).toBe(false);
  });

  it("hasSavedCloudSignInKey sends forCloud headers and returns false when a key is withheld from DAEX Cloud", async () => {
    const seenHeaders: Array<Record<string, string>> = [];
    Object.assign(harness.env, {
      PUSH_RELAY_URL: "https://relay.test",
      ACTIVITY_RELAY: {
        fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = new URL(String(input));
          const headers = new Headers(init?.headers);
          seenHeaders.push({
            machineKind: headers.get("x-ade-machine-kind") ?? "",
            vaultWhere: headers.get("x-ade-vault-where") ?? "",
          });
          if (url.pathname === "/attention/account/vault/item") {
            const kind = url.searchParams.get("kind") ?? "";
            const key = url.searchParams.get("key") ?? "";
            if (kind === "provider_api_key" && key === "anthropic") {
              return Response.json({ ok: true, item: { scope: "all", kind, key, value: "pay-as-you-go" } });
            }
            if (kind === "provider_api_key" && key === "openai") {
              return new Response(JSON.stringify({
                ok: true,
                item: { scope: "all", kind, key, value: null, withheld: true, updatedAt: "2026-11-01T00:00:00.000Z" },
              }), { status: 200 });
            }
            return new Response(JSON.stringify({ ok: true, item: null }), { status: 200 });
          }
          return new Response("{}", { status: 404 });
        },
      },
    });
    const saved = await hasSavedCloudSignInKey(harness.env, "Bearer test-token", "codex");
    expect(saved).toBe(false);
    expect(await hasSavedCloudSignInKey(harness.env, "Bearer test-token", "claude")).toBe(false);
    expect(await hasSavedCloudSignInKey(harness.env, "Bearer test-token", "claude", true)).toBe(true);
    expect(seenHeaders.length).toBeGreaterThanOrEqual(2);
    expect(seenHeaders.every((entry) => entry.machineKind === "cloud" && entry.vaultWhere === "1")).toBe(true);
  });

  it.each([
    ["grok", "xai", "xai/grok-4.7"],
    ["antigravity", "antigravity-gemini", "gemini-3.1-pro"],
  ] as const)("refuses retrying an unpinned unconfirmed %s automatic Cloud key instead of falling back to subscription sign-in", async (provider, vendor, modelId) => {
    const launchId = "2d9e4f6a-1c73-4f2a-8e3c-5b8d4f1a9c32";
    const url = "/cloud/launches/" + launchId;
    const body = {
      launchId, kind: "chat", sizeId: "medium", project: request.project,
      lane: { id: "6e2f9b4d-3c5a-4f7b-8d8e-2a1c4b6f9d32", name: "Unpinned retry" },
      chat: { provider, modelId, permissions: "default", prompt: "Hi", messageId: launchId },
    };
    cloudKeyFixture(vendor, true);
    const first = { id: "unpinned0001", status: "running", type: "default", metadata: {}, resources: { cpu: 2, memory: 4, disk: 4 } };
    harness.net.instances.set(first.id, first);
    harness.net.once.push({ match: /^POST .*\/instances$/, reply: harness.net.reply(first, 201) });
    expect((await harness.send(OWNER, "POST", "/cloud/launches", body)).status).toBe(201);
    expect((await (await harness.send(OWNER, "GET", url)).json())).toMatchObject({
      request: { chat: { provider, modelId, cloudKeyVersion: version } },
    });
    expect((await harness.send(OWNER, "PUT", url + "/stages", { state: "failed", error: "Clone failed" })).status).toBe(200);
    // Retry without boot confirmation (`selectedKey`) must fail closed rather than dropping the key and setting disableAutomaticApiKey.
    const retryResponse = await harness.send(OWNER, "POST", "/cloud/launches", { ...body, retry: true });
    expect(retryResponse.status).toBe(400);
    expect(await retryResponse.json()).toMatchObject({ error: { code: "key_unavailable" } });
    expect(await (await harness.send(OWNER, "GET", url)).json()).toMatchObject({ instanceId: first.id, state: "failed" });
    // A true subscription launch (no key bound on attempt 1) still retries cleanly on subscription.
    const subId = "3e0f5a7b-2d84-4a3b-9f4d-6c9e5a2b0d43";
    const subUrl = "/cloud/launches/" + subId;
    const subBody = { ...body, launchId: subId, chat: { ...body.chat, messageId: subId } };
    cloudKeyFixture(vendor, false);
    const subFirst = { id: "subretry0001", status: "running", type: "default", metadata: {}, resources: { cpu: 2, memory: 4, disk: 4 } };
    harness.net.instances.set(subFirst.id, subFirst);
    harness.net.once.push({ match: /^POST .*\/instances$/, reply: harness.net.reply(subFirst, 201) });
    expect((await harness.send(OWNER, "POST", "/cloud/launches", subBody)).status).toBe(201);
    expect((await harness.send(OWNER, "PUT", subUrl + "/stages", { state: "failed", error: "Clone failed" })).status).toBe(200);
    cloudKeyFixture(vendor, true);
    const subNext = { ...subFirst, id: "subretry0002" };
    harness.net.instances.set(subNext.id, subNext);
    harness.net.once.push({ match: /^POST .*\/instances$/, reply: harness.net.reply(subNext, 201) });
    expect((await harness.send(OWNER, "POST", "/cloud/launches", { ...subBody, retry: true })).status).toBe(201);
    const subStatus = await (await harness.send(OWNER, "GET", subUrl)).json() as { instanceId: string; request: { disableAutomaticApiKey?: boolean; chat: Record<string, unknown> } };
    expect(subStatus).toMatchObject({ instanceId: subNext.id, request: { disableAutomaticApiKey: true, chat: { provider, modelId } } });
    expect(subStatus.request.chat).not.toHaveProperty("cloudKeyVersion");
  });

  it.each(["claude", "codex", "antigravity", "grok"] as const)("checks the %s key and preserves explicit billing on a waiting chat switch", async provider => {
    Object.assign(harness.env, { CLOUD_CLAUDE_SUBSCRIPTION: "0", CLOUD_CODEX_SUBSCRIPTION: "0" });
    const chatId = "1c8d3e5f-0b62-4e1f-9d2b-4a7c3e0f8b21";
    const chatPath = "/cloud/launches/" + chatId;
    const made = { id: "chatbox0001", status: "running", type: "default", metadata: {}, resources: { cpu: 2, memory: 4, disk: 4 } };
    harness.net.instances.set(made.id, made);
    harness.net.once.push({ match: /^POST .*\/instances$/, reply: harness.net.reply(made, 201) });
    const start = await harness.send(OWNER, "POST", "/cloud/launches", {
      launchId: chatId, kind: "chat", sizeId: "medium",
      project: { origin: "https://github.com/Acme/Widgets.git" },
      lane: { id: "6e2f9b4d-3c5a-4f7b-8d8e-2a1c4b6f9d32", name: "Chat test" },
      chat: { provider: "grok", modelId: "grok/grok-4.7", permissions: "default", prompt: "Hi" },
    });
    expect(start.status).toBe(201);
    const waiting = await harness.send(OWNER, "PUT", chatPath + "/stages", {
      state: "waiting_for_sign_in",
      signIn: { provider: "grok", kind: "api_key", expiresAt: clock + CLOUD_SIGN_IN_WAIT_MS },
      stages: [{ id: "sign_in", status: "running", detail: "Grok Build" }],
    });
    expect(waiting.status).toBe(200);
    const choice = {
      provider,
      modelId: provider === "codex" ? "gpt-5.4" : provider === "antigravity" ? "gemini-3.1-pro" : provider === "grok" ? "grok/grok-4.7" : "claude-opus-5",
    };
    const change = (explicit = false, expectedCloudKeyVersion?: string) => harness.send(OWNER, "POST", chatPath + "/model",
      { ...choice, ...(explicit ? { credentialId: "default", expectedCloudKeyVersion } : {}) });
    if (provider !== "antigravity" && provider !== "grok") expect((await change()).status).toBe(400);
    const vendor = provider === "codex" ? "openai" : provider === "antigravity" ? "antigravity-gemini" : provider === "grok" ? "xai" : "anthropic";
    const rejectedAt = "2026-11-01T00:00:00.000Z";
    let keyRevision = "old";
    Object.assign(harness.env, {
      PUSH_RELAY_URL: "https://relay.test",
      ACTIVITY_RELAY: {
        fetch: async (input: RequestInfo | URL) => {
          const url = new URL(String(input));
          const kind = url.searchParams.get("kind");
          const key = url.searchParams.get("key");
          const value = key === vendor ? "test-key" : key === "native-key-summary-" + vendor
            ? JSON.stringify({ useWhenSignedOut: false, rejectedAt, keyRevision: "old" }) : null;
          return Response.json({ ok: true, item: value ? { scope: "all", kind, key, value, keyRevision } : null });
        },
      },
    });
    expect((await change(true)).status).toBe(400);
    keyRevision = "b".repeat(64);
    if (provider !== "antigravity" && provider !== "grok") expect((await change()).status).toBe(400);
    expect((await change(true, "vault:" + "a".repeat(64))).status).toBe(400);
    const switched = await change(true, "vault:" + keyRevision);
    expect(switched.status).toBe(200);
    expect(await switched.json()).toMatchObject({ request: { chat: { ...choice, credentialId: "default", cloudKeyVersion: "vault:" + keyRevision } } });
    // Switching back from explicit key to subscription on the same model must clear key billing fields instead of short-circuiting as a no-op.
    Object.assign(harness.env, { CLOUD_CLAUDE_SUBSCRIPTION: undefined, CLOUD_CODEX_SUBSCRIPTION: undefined });
    const backToSub = await change(false);
    expect(backToSub.status).toBe(200);
    const bodyAfter = await backToSub.json() as { request: { chat: Record<string, unknown> } };
    expect(bodyAfter.request.chat).toMatchObject(choice);
    expect(bodyAfter.request.chat).not.toHaveProperty("credentialId");
    expect(bodyAfter.request.chat).not.toHaveProperty("cloudKeyVersion");
    expect(bodyAfter.request.chat).not.toHaveProperty("automaticCloudKey");
  });

  it("switches Claude models on a lane CLI without ending its terminal wait", async () => {
    const reply = await harness.send(OWNER, "POST", path + "/model", { provider: "claude", modelId: "claude-opus-5" });
    expect(reply.status).toBe(200);
    expect(await reply.json()).toMatchObject({ request: { cli: { provider: "claude", modelId: "claude-opus-5", prompt: launch.prompt } } });
    const read = await harness.send(OWNER, "GET", path);
    expect(await read.json()).toMatchObject({ state: "waiting_for_sign_in", signIn: { kind: "terminal" } });
  });

  it("omits a sign-in billing receipt when the parallel clone fails", async () => {
    const failed = await harness.send(OWNER, "PUT", path + "/stages", {
      state: "failed", error: "Clone failed", stages: [{ id: "clone", status: "failed", error: "Clone failed" }],
    });
    expect(failed.status).toBe(200);
    const read = await harness.send(OWNER, "GET", path);
    expect(await read.json()).toMatchObject({ state: "failed", signIn: null, endNote: null });
  });

  it("keeps the original prompt and CLI session mode when switching providers", async () => {
    const switched = await harness.send(OWNER, "POST", path + "/model", { provider: "codex", modelId: "gpt-5" });
    expect(switched.status).toBe(200);
    expect(await switched.json()).toMatchObject({
      kind: "lane", request: { cli: { provider: "codex", prompt: launch.prompt, switchedFrom: { provider: "claude" } } },
    });
  });

  it("preserves the billing outcome when the computer reports a timeout", async () => {
    expect(harness.row("select free_wake_until from cloud_computers where instance_id = (select instance_id from cloud_launches where launch_id = ?)", id))
      .toMatchObject({ free_wake_until: clock + CLOUD_SIGN_IN_WAIT_MS + CLOUD_SIGN_IN_END_GRACE_MS });
    clock += CLOUD_SIGN_IN_WAIT_MS;
    const ended = await harness.send(OWNER, "PUT", path + "/stages", { state: "failed", error: CLOUD_LAUNCH_SIGN_IN_TIMED_OUT });
    expect(ended.status).toBe(200);
    const read = await harness.send(OWNER, "GET", path);
    expect(await read.json()).toMatchObject({ state: "failed", signIn: null, endNote: SIGN_IN_ENDED_FREE_NOTE });
  });

  it("fails the queued opening prompt on a primary checkout failure even if the computer row is absent", async () => {
    const { instanceId } = await (await harness.send(OWNER, "GET", path)).json() as { instanceId: string };
    harness.exec("update cloud_launches set lane_id = launch_id where launch_id = ?", id);
    harness.exec("delete from cloud_computers where instance_id = ?", instanceId);
    const ended = await harness.send(OWNER, "PUT", path + "/stages", {
      state: "failed",
      laneId: "6e2f9b4d-3c5a-4f7b-8d8e-2a1c4b6f9d32",
      error: CLOUD_LAUNCH_SIGN_IN_TIMED_OUT,
    });
    expect(ended.status).toBe(200);
    expect(harness.row("select state, error from cloud_launch_messages where launch_id = ? and seq = 1", id))
      .toMatchObject({ state: "failed", error: CLOUD_LAUNCH_SIGN_IN_TIMED_OUT });
  });
});
