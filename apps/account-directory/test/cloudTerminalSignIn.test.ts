import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hasSavedCloudSignInKey } from "../src/cloud/accountSignIns";
import { CLOUD_LAUNCH_SIGN_IN_TIMED_OUT, CLOUD_SIGN_IN_CODE_RETRY, CLOUD_SIGN_IN_END_GRACE_MS, CLOUD_SIGN_IN_WAIT_MS } from "../src/cloud/contract";
import { SIGN_IN_ENDED_FREE_NOTE } from "../src/cloud/signInWait";
import { buildCloudHarness, MINUTE, NOW, OWNER, seedAccount, type Harness } from "./cloudAccountHarness";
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
  function cloudKeyFixture(vendor: string, enabled: boolean, rejected = false, keyVersion = version) {
    Object.assign(harness.env, {
      PUSH_RELAY_URL: "https://relay.test",
      ACTIVITY_RELAY: { fetch: async (input: RequestInfo | URL) => {
        const url = new URL(String(input));
        const kind = url.searchParams.get("kind");
        const key = url.searchParams.get("key");
        const value = key === vendor ? "test-key" : key === "native-key-summary-" + vendor
          ? JSON.stringify({ keyVersion, useForCloudChats: enabled, rejectedAt: rejected ? "2026-11-01T00:00:00.000Z" : null }) : null;
        return Response.json({ ok: true, item: value ? { scope: "all", kind, key, value } : null });
      } },
    });
  }

  it("rejects subscription CLI workers for automations and their descendants before provisioning", async () => {
    const launchId = "1c8d3e5f-0b62-4e1f-9d2b-4a7c3e0f8b21";
    for (const source of [
      { madeBy: { kind: "agent", agent: "automation" } },
      { madeBy: { kind: "agent", agent: "chat" }, launch: { ...launch, provider: "codex", modelId: "gpt-5.5", cli: { inheritedUnattended: true } } },
    ]) {
      const response = await harness.send(OWNER, "POST", "/cloud/launches", { ...request, launchId, ...source });
      expect(await response.json()).toMatchObject({ error: { code: "key_required" } });
    }
    expect(harness.rows("select * from cloud_launches where launch_id = ?", launchId)).toHaveLength(0);
  });

  it.each(["claude", "codex", "antigravity"])("checks %s key consent before allocating a computer", async provider => {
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

  it.each(["same", "replacement", "legacy", "rejected", "unconfirmed", "cli-same", "cli-replacement"])("only retries the original Cloud key after setup fails (%s)", async scenario => {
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

  it.each(["claude", "codex", "antigravity"] as const)("checks the %s key and preserves explicit billing on a waiting chat switch", async provider => {
    const chatId = "1c8d3e5f-0b62-4e1f-9d2b-4a7c3e0f8b21";
    const chatPath = "/cloud/launches/" + chatId;
    const made = { id: "chatbox0001", status: "running", type: "default", metadata: {}, resources: { cpu: 2, memory: 4, disk: 4 } };
    harness.net.instances.set(made.id, made);
    harness.net.once.push({ match: /^POST .*\/instances$/, reply: harness.net.reply(made, 201) });
    const start = await harness.send(OWNER, "POST", "/cloud/launches", {
      launchId: chatId, kind: "chat", sizeId: "medium",
      project: { origin: "https://github.com/Acme/Widgets.git" },
      lane: { id: "6e2f9b4d-3c5a-4f7b-8d8e-2a1c4b6f9d32", name: "Chat test" },
      chat: { provider: "cursor", modelId: "cursor/composer-2", permissions: "default", prompt: "Hi" },
    });
    expect(start.status).toBe(201);
    const waiting = await harness.send(OWNER, "PUT", chatPath + "/stages", {
      state: "waiting_for_sign_in",
      signIn: { provider: "cursor", kind: "api_key", expiresAt: clock + CLOUD_SIGN_IN_WAIT_MS },
      stages: [{ id: "sign_in", status: "running", detail: "Cursor" }],
    });
    expect(waiting.status).toBe(200);
    const choice = { provider, modelId: provider === "codex" ? "gpt-5.4" : provider === "antigravity" ? "gemini-3.1-pro" : "claude-opus-5" };
    const change = (explicit = false, expectedCloudKeyVersion?: string) => harness.send(OWNER, "POST", chatPath + "/model",
      { ...choice, ...(explicit ? { credentialId: "default", expectedCloudKeyVersion } : {}) });
    if (provider !== "antigravity") expect((await change()).status).toBe(400);
    const vendor = provider === "codex" ? "openai" : provider === "antigravity" ? "antigravity-gemini" : "anthropic";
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
    if (provider !== "antigravity") expect((await change()).status).toBe(400);
    expect((await change(true, "vault:" + "a".repeat(64))).status).toBe(400);
    const switched = await change(true, "vault:" + keyRevision);
    expect(switched.status).toBe(200);
    expect(await switched.json()).toMatchObject({ request: { chat: { ...choice, credentialId: "default", cloudKeyVersion: "vault:" + keyRevision } } });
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
});
