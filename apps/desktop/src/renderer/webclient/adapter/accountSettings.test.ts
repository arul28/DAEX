import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ACCOUNT_SCOPE_ALL } from "../../../shared/accountSettingsScope";
import { PROVIDER_LOGINS_CLOUD_SETTING, saveCloudSignInSharingEnabled } from "../../../shared/providerLoginsCloudSetting";
import { CloudApiError } from "../../../shared/cloudApiClient";
import { BOTS_LIMIT_CODE, BOTS_LIMIT_SENTENCE } from "../../../main/services/bots/botRegistryWrites";
import type { BrowserAccountClient } from "../account/client";
import { createAccountSettingsNamespace } from "./accountSettings";
import { createWebBots } from "./bots";
import { EventBus } from "./infra/eventBus";

function makeAccountClient(initialLease = 1) {
  let currentLease = initialLease;
  const client = {
    getSnapshot: () => ({ userId: `user_${currentLease}` }),
    captureSessionLease: vi.fn(() => ({ generation: currentLease, userId: `user_${currentLease}` })),
    isSessionLeaseCurrent: vi.fn((lease: { generation: number; userId: string } | null) => (
      lease != null && lease.generation === currentLease
    )),
    getAccessToken: vi.fn(async () => `tok_${currentLease}`),
    advanceLease() {
      currentLease += 1;
    },
  };
  return client as unknown as BrowserAccountClient & { advanceLease: () => void };
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("webclient accountSettings adapter", () => {
  const fetchMock = vi.fn<Parameters<typeof fetch>, ReturnType<typeof fetch>>();

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("coalesces concurrent list() calls and serves repeated reads from the session-fenced cache", async () => {
    const client = makeAccountClient(1);
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, {
        ok: true,
        settings: [
          { scope: ACCOUNT_SCOPE_ALL, key: "theme", value: "dark", updatedAt: "2026-12-03T00:00:00Z" },
        ],
        truncated: false,
      }),
    );

    const ns = createAccountSettingsNamespace(undefined, client);
    const [a, b] = await Promise.all([
      ns.list({ scope: ACCOUNT_SCOPE_ALL }),
      ns.list({ scope: ACCOUNT_SCOPE_ALL }),
    ]);
    const c = await ns.list({ scope: ACCOUNT_SCOPE_ALL });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(a.ok && a.value.length).toBe(1);
    expect(b.ok && b.value.length).toBe(1);
    expect(c.ok && c.value[0]?.value).toBe("dark");

    // Advancing the session lease invalidates the cached read (account-owned cache fence).
    client.advanceLease();
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, {
        ok: true,
        settings: [
          { scope: ACCOUNT_SCOPE_ALL, key: "theme", value: "light", updatedAt: "2026-12-03T01:00:00Z" },
        ],
        truncated: false,
      }),
    );

    const d = await ns.list({ scope: ACCOUNT_SCOPE_ALL });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(d.ok && d.value[0]?.value).toBe("light");
  });

  it("keeps a fresh pre-write read ahead of the all-scope cache and a late scoped GET from another adapter", async () => {
    const client = makeAccountClient();
    const first = createAccountSettingsNamespace(undefined, client);
    const second = createAccountSettingsNamespace(undefined, client);
    const target = { scope: ACCOUNT_SCOPE_ALL, key: "providerLogins.cloud" };
    const page = (off: string[]) => jsonResponse(200, {
      settings: [{ ...target, value: { off }, updatedAt: "2026-12-03T00:00:00Z" }],
    });
    const late = Promise.withResolvers<Response>();
    fetchMock.mockReturnValueOnce(late.promise).mockResolvedValueOnce(page([])).mockResolvedValueOnce(page(["remote"]));
    const pending = first.get(target);
    await second.list();
    const latest = await second.get({ ...target, fresh: true });
    late.resolve(page([]));
    await pending;
    expect(latest).toEqual({ ok: true, value: { off: ["remote"] } });
    expect(await first.get(target)).toEqual({ ok: true, value: { off: ["remote"] } });
    expect(await first.list()).toMatchObject({ ok: true, value: [{ ...target, value: { off: ["remote"] } }] });
    expect(fetchMock).toHaveBeenCalledTimes(3);

    fetchMock.mockResolvedValueOnce(page(["newer"]));
    await second.list({ fresh: true });
    expect(await first.get(target)).toEqual({ ok: true, value: { off: ["newer"] } });

    fetchMock.mockImplementationOnce(async () => {
      client.advanceLease();
      return page(["previous"]);
    });
    expect(await first.get({ ...target, fresh: true })).toMatchObject({ ok: false, unavailable: true });
  });

  it("sees a remote Scout deletion on both refresh and edit even with a warm registry", async () => {
    const accountClient = makeAccountClient();
    const settings = createAccountSettingsNamespace(undefined, accountClient);
    const bots = createWebBots({ accountClient, settings, signedIn: () => true }, null);
    const id = "bot_aaaaaaaaaaaaaaaaaaaaaaaaaa";
    const createdAt = "2026-12-14T00:00:00Z";
    const record = {
      v: 1, id, kind: "bot", name: "Scanner", createdAt, createdBy: { kind: "person" },
      look: { animal: "fox", color: "orange" },
    } as const;
    const live = { scope: ACCOUNT_SCOPE_ALL, key: `bots.bot.${id}`, value: record, updatedAt: createdAt };
    const deleted = { ...live, key: `bots.deleted.${id}`, value: { v: 1, deletedAt: "2026-12-15T00:00:00Z" } };
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { settings: [live] }))
      .mockImplementation(async () => jsonResponse(200, { settings: [live, deleted] }));
    try {
      expect(await bots.namespace.list()).toMatchObject({ ok: true, value: { bots: [{ id }] } });
      const rename = await bots.namespace.registryWrite({ part: "bot", botId: id, value: { ...record, name: "New" } });
      expect(rename).toMatchObject({ ok: false, rejected: true, confirmedDeleted: true });
      expect(await bots.namespace.list()).toMatchObject({ ok: true, value: { bots: [] } });
      expect(fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual(["GET", "GET", "GET"]);
    } finally {
      bots.dispose();
    }
  });

  it("batches same-tick set() writes into one PUT with itemResults and preserves per-item 409 limit rejections", async () => {
    const client = makeAccountClient(1);
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, {
        ok: true,
        updatedAt: "2026-12-03T02:00:00Z",
        results: [
          { status: "ok", row: { scope: ACCOUNT_SCOPE_ALL, key: "theme", value: "dark", updatedAt: "2026-12-03T02:00:00Z" } },
          { status: "rejected", reason: BOTS_LIMIT_CODE },
        ],
      }),
    );

    const ns = createAccountSettingsNamespace(undefined, client);
    const onChanged = vi.fn();
    const unsub = ns.onChanged?.(onChanged);

    const [first, second] = await Promise.all([
      ns.set({ scope: ACCOUNT_SCOPE_ALL, key: "theme", value: "dark" }),
      ns.set({ scope: ACCOUNT_SCOPE_ALL, key: "bots.bot_extra", value: { name: "Extra" } }),
    ]);

    unsub?.();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0]!;
    expect(init?.method).toBe("PUT");
    const sent = JSON.parse(String(init?.body)) as { itemResults?: boolean; settings?: unknown[] };
    expect(sent.itemResults).toBe(true);
    expect(sent.settings).toHaveLength(2);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect("rejected" in second && second.rejected).toBe(true);
      expect(second.message).toBe(BOTS_LIMIT_SENTENCE);
    }
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it("does not extend cache TTL on local writes so remote changes still refresh after the TTL", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-03T02:00:00Z"));
      const client = makeAccountClient(1);
      fetchMock
        .mockResolvedValueOnce(
          jsonResponse(200, {
            settings: [{ scope: ACCOUNT_SCOPE_ALL, key: "theme", value: "dark", updatedAt: "2026-12-03T02:00:00Z" }],
          }),
        )
        .mockResolvedValueOnce(
          jsonResponse(200, {
            ok: true,
            updatedAt: "2026-12-03T02:00:10Z",
            results: [{ status: "ok", row: { scope: ACCOUNT_SCOPE_ALL, key: "theme", value: "light", updatedAt: "2026-12-03T02:00:10Z" } }],
          }),
        )
        .mockResolvedValueOnce(
          jsonResponse(200, {
            settings: [{ scope: ACCOUNT_SCOPE_ALL, key: "theme", value: "remote", updatedAt: "2026-12-03T02:00:16Z" }],
          }),
        );

      const ns = createAccountSettingsNamespace(undefined, client);
      await ns.list({ scope: ACCOUNT_SCOPE_ALL });

      // Local write 10 s later patches the row in place without resetting fetchedAtMs.
      vi.advanceTimersByTime(10_000);
      await ns.set({ scope: ACCOUNT_SCOPE_ALL, key: "theme", value: "light" });

      // Another 6 s later (16 s since initial GET, past the 15 s TTL), list() must re-fetch.
      vi.advanceTimersByTime(6_000);
      const refreshed = await ns.list({ scope: ACCOUNT_SCOPE_ALL });
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(refreshed.ok && refreshed.value[0]?.value).toBe("remote");
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not let an overlapping GET started during an in-flight PUT overwrite the newly saved cache", async () => {
    const client = makeAccountClient(1);
    let resolvePut!: (res: Response) => void;
    let resolveStaleGet!: (res: Response) => void;

    fetchMock
      .mockResolvedValueOnce(
        jsonResponse(200, {
          settings: [{ scope: ACCOUNT_SCOPE_ALL, key: "theme", value: "dark", updatedAt: "2026-12-03T02:00:00Z" }],
        }),
      )
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { resolvePut = resolve; }))
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { resolveStaleGet = resolve; }))
      .mockResolvedValueOnce(
        jsonResponse(200, {
          settings: [{ scope: ACCOUNT_SCOPE_ALL, key: "theme", value: "light", updatedAt: "2026-12-03T02:00:01Z" }],
        }),
      );

    const ns = createAccountSettingsNamespace(undefined, client);
    // Initial read seeds the cache with "dark".
    await ns.list({ scope: ACCOUNT_SCOPE_ALL });

    // Start PUT ("light") and wait until fetch #2 is actually in flight.
    const writePromise = ns.set({ scope: ACCOUNT_SCOPE_ALL, key: "theme", value: "light" });
    await vi.waitFor(() => {
      expect(typeof resolvePut).toBe("function");
    });

    // Start an overlapping GET for an uncached scope while PUT is still in flight.
    const overlappingGet = createAccountSettingsNamespace(undefined, client).list({ scope: "other" });
    await vi.waitFor(() => {
      expect(typeof resolveStaleGet).toBe("function");
    });

    // Finish PUT first (patches cache), then finish the stale GET afterwards.
    resolvePut(
      jsonResponse(200, {
        ok: true,
        updatedAt: "2026-12-03T02:00:01Z",
      }),
    );
    await writePromise;

    resolveStaleGet(
      jsonResponse(200, {
        settings: [{ scope: "other", key: "stale", value: "old", updatedAt: "2026-12-03T02:00:00Z" }],
      }),
    );
    await overlappingGet;

    // A subsequent read of "other" must NOT reuse the stale response that overlapped the in-flight PUT.
    const after = await ns.list({ scope: "other" });
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(after.ok).toBe(true);
    // And the patched "theme" row in ACCOUNT_SCOPE_ALL is intact.
    const allAfter = await ns.list({ scope: ACCOUNT_SCOPE_ALL });
    expect(allAfter.ok && allAfter.value.find((r) => r.key === "theme")?.value).toBe("light");
  });

  it("keeps warm account settings across projectChanged and re-notifies only after a failed or empty cache", async () => {
    const client = makeAccountClient(1);
    const events = new EventBus<{ projectChanged: unknown }>();
    const onChanged = vi.fn();

    fetchMock
      .mockResolvedValueOnce(new Response("boom", { status: 500 }))
      .mockResolvedValueOnce(
        jsonResponse(200, {
          ok: true,
          settings: [{ scope: "scope-b", key: "theme", value: "dark", updatedAt: "2026-12-03T02:00:00Z" }],
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse(200, {
          ok: true,
          settings: [{ scope: ACCOUNT_SCOPE_ALL, key: "theme", value: "dark", updatedAt: "2026-12-03T02:00:00Z" }],
        }),
      );

    const ns = createAccountSettingsNamespace(
      { commands: { hasAction: () => false } as never, events: events as never },
      client,
    );
    const off = ns.onChanged?.(onChanged);

    // One scope failing followed by a different scope succeeding must still notify on projectChanged so the failed scope recovers.
    const failed = await ns.list({ scope: "scope-a" });
    expect(failed.ok).toBe(false);
    const otherOk = await ns.list({ scope: "scope-b" });
    expect(otherOk.ok).toBe(true);
    events.emit("projectChanged", { id: "p-1" });
    expect(onChanged).toHaveBeenCalledTimes(1);

    // Warm cache with zero failed keys -> subsequent project switches must NOT wipe the account-wide cache or notify.
    const loaded = await ns.list({ scope: ACCOUNT_SCOPE_ALL });
    expect(loaded.ok).toBe(true);
    events.emit("projectChanged", { id: "p-2" });
    events.emit("projectChanged", { id: "p-3" });
    expect(onChanged).toHaveBeenCalledTimes(1);
    await ns.list({ scope: ACCOUNT_SCOPE_ALL });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    off?.();
  });

  it("refuses machine.checks-allowed.* writes targeting Cloud computers, wrong scope, or unverified hosts (H5)", async () => {
    const client = makeAccountClient(1);
    const ns = createAccountSettingsNamespace(undefined, client);
    // 1. Wrong scope rejected before touching push-relay.
    const wrongScope = await ns.set({ scope: "project:p1", key: "machine.checks-allowed.studio", value: { allowed: true } });
    expect(wrongScope.ok).toBe(false);
    // 2. Unverifiable Cloud API fails closed without writing to push-relay.
    const unverified = await ns.set({ scope: ACCOUNT_SCOPE_ALL, key: "machine.checks-allowed.studio", value: { allowed: true } });
    expect(unverified.ok).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();

    // 3. Verified Cloud computer is rejected; verified non-Cloud local computer succeeds.
    const verifiedClient = {
      ...client,
      loadMachines: vi.fn(async () => ({
        machines: [
          { machineKey: "local-studio", name: "Mac Studio", cloud: null },
          { machineKey: "cloud-box", name: "Cloud Mac", cloud: { state: "running" } },
        ],
      })),
      cloudApi: () => ({
        listComputers: vi.fn(async () => [{ machineKey: "cloud-box" }]),
      }),
    } as unknown as BrowserAccountClient;
    const verifiedNs = createAccountSettingsNamespace(undefined, verifiedClient);
    const cloudRefusal = await verifiedNs.set({
      scope: ACCOUNT_SCOPE_ALL,
      key: "machine.checks-allowed.cloud-box",
      value: { allowed: true, updatedAt: "2026-12-26T00:00:00Z" },
    });
    expect(cloudRefusal.ok).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();

    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, { ok: true, updatedAt: "2026-12-26T00:00:00Z" }),
    );
    const localOk = await verifiedNs.set({
      scope: ACCOUNT_SCOPE_ALL,
      key: "machine.checks-allowed.local-studio",
      value: { allowed: false, updatedAt: "2026-12-26T00:00:00Z" },
    });
    expect(localOk.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 4. H4: 403/404 on `/cloud/instances` must verify via `/cloud/bootstrap?instances=0`,
    // failing closed when bootstrap is null/404 and rejecting machines marked cloud in bootstrap.
    const bootstrap404Client = {
      ...client,
      loadMachines: vi.fn(async () => ({
        machines: [{ machineKey: "local-studio", name: "Mac Studio", cloud: null }],
      })),
      cloudApi: () => ({
        listComputers: vi.fn(async () => { throw new CloudApiError("forbidden", "no_access", 403); }),
        bootstrap: vi.fn(async () => null),
      }),
    } as unknown as BrowserAccountClient;
    const ns404 = createAccountSettingsNamespace(undefined, bootstrap404Client);
    const closedOnNullBootstrap = await ns404.set({
      scope: ACCOUNT_SCOPE_ALL,
      key: "machine.checks-allowed.local-studio",
      value: { allowed: true, updatedAt: "2026-12-26T00:00:00Z" },
    });
    expect(closedOnNullBootstrap.ok).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const bootstrapCloudClient = {
      ...client,
      loadMachines: vi.fn(async () => ({
        machines: [
          { machineKey: "local-studio", name: "Mac Studio", cloud: null },
          { machineKey: "blocked-cloud", name: "Blocked Box", cloud: null },
        ],
      })),
      cloudApi: () => ({
        listComputers: vi.fn(async () => { throw new CloudApiError("forbidden", "no_access", 403); }),
        bootstrap: vi.fn(async () => ({
          machines: {
            machines: [
              { machineKey: "local-studio", cloud: null },
              { machineKey: "blocked-cloud", cloud: { state: "stopped" } },
            ],
          },
        })),
      }),
    } as unknown as BrowserAccountClient;
    const nsBoot = createAccountSettingsNamespace(undefined, bootstrapCloudClient);
    const refusedCloudInBoot = await nsBoot.set({
      scope: ACCOUNT_SCOPE_ALL,
      key: "machine.checks-allowed.blocked-cloud",
      value: { allowed: true, updatedAt: "2026-12-26T00:00:00Z" },
    });
    expect(refusedCloudInBoot.ok).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, { ok: true, updatedAt: "2026-12-26T00:00:00Z" }),
    );
    const allowedLocalInBoot = await nsBoot.set({
      scope: ACCOUNT_SCOPE_ALL,
      key: "machine.checks-allowed.local-studio",
      value: { allowed: true, updatedAt: "2026-12-26T00:00:00Z" },
      expectedAccountUserId: "user_1",
    });
    expect(allowedLocalInBoot.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // 5. M4: Mismatched expectedAccountUserId or mid-batch account switch is rejected without writing to push-relay.
    const mismatchedOwner = await nsBoot.set({
      scope: ACCOUNT_SCOPE_ALL,
      key: "machine.checks-allowed.local-studio",
      value: { allowed: false, updatedAt: "2026-12-26T00:00:00Z" },
      expectedAccountUserId: "user_other",
    });
    expect(mismatchedOwner.ok).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const switchClient = makeAccountClient(1);
    const switchNs = createAccountSettingsNamespace(undefined, switchClient);
    const pendingSwitchWrite = switchNs.set({
      scope: ACCOUNT_SCOPE_ALL,
      key: "appearance.theme",
      value: "dark",
      expectedAccountUserId: "user_1",
    });
    // Switch account before the microtask batch flushes.
    switchClient.advanceLease();
    const switchedResult = await pendingSwitchWrite;
    expect(switchedResult.ok).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // 6. M4 (late DELETE): Account A's delayed DELETE response arriving after Account B signs in
    // must NOT delete Account B's cached explicit OFF setting or notify Account B listeners.
    const lateClient = makeAccountClient(1);
    const nsA = createAccountSettingsNamespace(undefined, lateClient);
    const nsB = createAccountSettingsNamespace(undefined, lateClient);
    const onChangedB = vi.fn();
    const offB = nsB.onChanged?.(onChangedB);
    let resolveDeleteA!: (res: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => { resolveDeleteA = resolve; }));
    const deleteA = nsA.remove!({
      scope: ACCOUNT_SCOPE_ALL,
      key: "appearance.theme",
      expectedAccountUserId: "user_1",
    });
    // Wait until Account A's DELETE fetch has been dispatched, then switch to Account B and populate B's cache.
    await vi.waitFor(() => expect(resolveDeleteA).toBeTypeOf("function"));
    lateClient.advanceLease();
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, {
        ok: true,
        settings: [{ scope: ACCOUNT_SCOPE_ALL, key: "appearance.theme", value: "light", updatedAt: "2026-12-26T00:00:00Z" }],
      }),
    );
    const beforeLateDelete = await nsB.get({ scope: ACCOUNT_SCOPE_ALL, key: "appearance.theme" });
    expect(beforeLateDelete).toEqual({ ok: true, value: "light" });
    // Now Account A's delayed 200 DELETE resolves: must return rejected and leave Account B's cached row intact.
    resolveDeleteA(jsonResponse(200, { ok: true }));
    expect((await deleteA).ok).toBe(false);
    expect(onChangedB).not.toHaveBeenCalled();
    const afterLateDelete = await nsB.get({ scope: ACCOUNT_SCOPE_ALL, key: "appearance.theme" });
    expect(afterLateDelete).toEqual({ ok: true, value: "light" });
    offB?.();
  });

  it("merges concurrent same-millisecond Cloud sharing writes via ifRevision CAS without clobbering exclusions", async () => {
    vi.useFakeTimers();
    try {
      const frozen = "2026-12-03T12:00:00.000Z";
      vi.setSystemTime(new Date(frozen));
      const client = makeAccountClient(1);
      const ns = createAccountSettingsNamespace(undefined, client);

      // Stateful relay enforcing exact ifRevision CAS + monotonic +1ms stamps in the same millisecond.
      let stored = {
        scope: ACCOUNT_SCOPE_ALL,
        key: PROVIDER_LOGINS_CLOUD_SETTING,
        value: { v: 1, enabled: true, inUse: { claude: "claude/main" }, off: [] as string[] },
        updatedAt: frozen,
        changedAt: frozen,
        writerDeviceId: "device-desktop",
      };
      let nextMs = 1;
      const advanceStamp = () => `2026-12-03T12:00:00.${String(nextMs++).padStart(3, "0")}Z`;
      let injectedConcurrentEdit = false;

      fetchMock.mockImplementation(async (_input, init) => {
        if (init?.method === "GET") {
          const snapshot = { ...stored, value: structuredClone(stored.value) };
          if (!injectedConcurrentEdit) {
            // Simulate another device saving an exclusion at the EXACT same millisecond after our pre-write GET.
            injectedConcurrentEdit = true;
            stored = {
              ...stored,
              value: { v: 1, enabled: true, inUse: { claude: "claude/main" }, off: ["claude/work"] },
              updatedAt: advanceStamp(),
              writerDeviceId: "device-other",
            };
          }
          return jsonResponse(200, { ok: true, settings: [snapshot], truncated: false });
        }
        const body = JSON.parse(String(init?.body)) as {
          itemResults?: boolean;
          settings: Array<{ scope: string; key: string; value: typeof stored.value; ifRevision?: string }>;
        };
        expect(body.itemResults).toBe(true);
        const results = body.settings.map((item) => {
          if (item.ifRevision !== undefined && item.ifRevision !== stored.updatedAt) {
            return { status: "stale", current: { ...stored, value: structuredClone(stored.value) } };
          }
          const stamp = advanceStamp();
          stored = { ...stored, value: structuredClone(item.value), updatedAt: stamp, writerDeviceId: "ade-web" };
          return { status: "written", updatedAt: stamp };
        });
        const written = results.filter((r) => r.status === "written").length;
        return jsonResponse(200, { ok: true, written, updatedAt: written > 0 ? stored.updatedAt : null, results });
      });

      const saved = await saveCloudSignInSharingEnabled(ns, false, "user_1");
      expect(saved).toEqual({
        ok: true,
        value: { v: 1, enabled: false, inUse: { claude: "claude/main" }, off: ["claude/work"] },
      });
      // Both our toggle AND the concurrent exclusion survived on server and in cache.
      expect(stored.value).toEqual({ v: 1, enabled: false, inUse: { claude: "claude/main" }, off: ["claude/work"] });
      expect(await ns.get({ scope: ACCOUNT_SCOPE_ALL, key: PROVIDER_LOGINS_CLOUD_SETTING })).toEqual({
        ok: true,
        value: { v: 1, enabled: false, inUse: { claude: "claude/main" }, off: ["claude/work"] },
      });

      // Two same-microtask conditional writes must NOT be coalesced; the second receives conflict + current.
      const revBefore = stored.updatedAt;
      const [win, lose] = await Promise.all([
        ns.set({ scope: ACCOUNT_SCOPE_ALL, key: PROVIDER_LOGINS_CLOUD_SETTING, value: { ...stored.value, enabled: true }, ifRevision: revBefore }),
        ns.set({ scope: ACCOUNT_SCOPE_ALL, key: PROVIDER_LOGINS_CLOUD_SETTING, value: { ...stored.value, enabled: false }, ifRevision: revBefore }),
      ]);
      expect(win.ok).toBe(true);
      expect(lose.ok).toBe(false);
      expect("rejected" in lose && lose.rejected && lose.conflict).toBe(true);
      expect("current" in lose ? lose.current?.value : null).toEqual({ ...stored.value, enabled: true });

      // A delayed conflict response carrying an older revision must NOT roll back a newer cached revision or notify subscribers.
      const onChangedStale = vi.fn();
      const offStale = ns.onChanged?.(onChangedStale);
      const olderRow = { ...stored, value: { v: 1, enabled: false, inUse: {}, off: ["old"] }, updatedAt: "2026-12-03T12:00:00.001Z" };
      fetchMock.mockResolvedValueOnce(jsonResponse(200, {
        ok: true,
        written: 0,
        updatedAt: null,
        results: [{ status: "stale", current: olderRow }],
      }));
      const delayedConflict = await ns.set({
        scope: ACCOUNT_SCOPE_ALL,
        key: PROVIDER_LOGINS_CLOUD_SETTING,
        value: { ...stored.value, enabled: false },
        ifRevision: "2026-12-03T12:00:00.000Z",
      });
      expect(delayedConflict).toMatchObject({ ok: false, rejected: true, conflict: true, current: olderRow });
      expect(onChangedStale).not.toHaveBeenCalled();
      expect(await ns.get({ scope: ACCOUNT_SCOPE_ALL, key: PROVIDER_LOGINS_CLOUD_SETTING })).toEqual({
        ok: true,
        value: { ...stored.value, enabled: true },
      });
      offStale?.();
    } finally {
      vi.useRealTimers();
    }
  });

  it("degrades gracefully when saveCloudSignInSharingEnabled talks to an older relay that ignores ifRevision", async () => {
    const client = makeAccountClient(1);
    const ns = createAccountSettingsNamespace(undefined, client);
    const initial = { v: 1, enabled: true, inUse: { openai: "openai/work" }, off: ["claude/personal"] };
    let putCount = 0;

    fetchMock.mockImplementation(async (_input, init) => {
      if (init?.method === "GET") {
        return jsonResponse(200, {
          ok: true,
          settings: [{ scope: ACCOUNT_SCOPE_ALL, key: PROVIDER_LOGINS_CLOUD_SETTING, value: initial, updatedAt: "2026-12-03T12:00:00.000Z" }],
          truncated: false,
        });
      }
      putCount += 1;
      const body = JSON.parse(String(init?.body)) as { settings: Array<{ ifRevision?: string }> };
      expect(body.settings[0]?.ifRevision).toBe("2026-12-03T12:00:00.000Z");
      // First call: older relay with itemResults ignoring ifRevision; second call: even older relay omitting results.
      return putCount === 1
        ? jsonResponse(200, { ok: true, written: 1, updatedAt: "2026-12-03T12:00:01.000Z", results: [{ status: "written" }] })
        : jsonResponse(200, { ok: true, written: 1, updatedAt: "2026-12-03T12:00:02.000Z" });
    });

    const first = await saveCloudSignInSharingEnabled(ns, false, "user_1");
    expect(first).toEqual({ ok: true, value: { ...initial, enabled: false } });
    const second = await saveCloudSignInSharingEnabled(ns, true, "user_1");
    expect(second).toEqual({ ok: true, value: { ...initial, enabled: true } });
    expect(putCount).toBe(2);

    // Overlapping write during a fresh read waits for the write instead of failing with `unavailable`.
    let resolveWrite!: (res: Response) => void;
    fetchMock.mockReset();
    fetchMock
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { resolveWrite = resolve; }))
      .mockResolvedValueOnce(jsonResponse(200, {
        ok: true,
        settings: [{ scope: ACCOUNT_SCOPE_ALL, key: PROVIDER_LOGINS_CLOUD_SETTING, value: { ...initial, enabled: true }, updatedAt: "2026-12-03T12:00:03.000Z" }],
        truncated: false,
      }));
    const overlappingWrite = ns.set({ scope: ACCOUNT_SCOPE_ALL, key: "bots.read.bot_1", value: { at: "2026-12-03T12:00:03.000Z" } });
    const freshRead = ns.list({ scope: ACCOUNT_SCOPE_ALL, fresh: true });
    // A non-fresh read joining that retrying fresh read must also succeed after the retry rather than returning `unavailable`.
    const joinedRead = ns.list({ scope: ACCOUNT_SCOPE_ALL });
    await vi.waitFor(() => expect(resolveWrite).toBeTypeOf("function"));
    resolveWrite(jsonResponse(200, { ok: true, updatedAt: "2026-12-03T12:00:03.000Z" }));
    expect((await overlappingWrite).ok).toBe(true);
    expect(await freshRead).toMatchObject({
      ok: true,
      value: [{ scope: ACCOUNT_SCOPE_ALL, key: PROVIDER_LOGINS_CLOUD_SETTING, value: { ...initial, enabled: true } }],
    });
    expect(await joinedRead).toMatchObject({
      ok: true,
      value: [{ scope: ACCOUNT_SCOPE_ALL, key: PROVIDER_LOGINS_CLOUD_SETTING, value: { ...initial, enabled: true } }],
    });

    // A fresh read superseded by a later GET that fails must keep its own valid 200 OK rows instead of discarding them.
    const resolveFirstGet = Promise.withResolvers<Response>();
    fetchMock.mockReset();
    fetchMock
      .mockReturnValueOnce(resolveFirstGet.promise)
      .mockResolvedValueOnce(new Response("err", { status: 500 }));
    const firstFresh = ns.list({ scope: ACCOUNT_SCOPE_ALL, fresh: true });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const failingSecondFresh = ns.list({ scope: ACCOUNT_SCOPE_ALL, fresh: true });
    expect((await failingSecondFresh).ok).toBe(false);
    resolveFirstGet.resolve(jsonResponse(200, {
      ok: true,
      settings: [{ scope: ACCOUNT_SCOPE_ALL, key: PROVIDER_LOGINS_CLOUD_SETTING, value: { ...initial, enabled: false }, updatedAt: "2026-12-03T12:00:03.500Z" }],
      truncated: false,
    }));
    expect(await firstFresh).toMatchObject({
      ok: true,
      value: [{ scope: ACCOUNT_SCOPE_ALL, key: PROVIDER_LOGINS_CLOUD_SETTING, value: { ...initial, enabled: false } }],
    });

    // A late PUT resolving after account switch must return rejected (accountChanged) and must not notify the new account.
    const switchClient = makeAccountClient(1);
    const nsA = createAccountSettingsNamespace(undefined, switchClient);
    const onChanged = vi.fn();
    const off = nsA.onChanged?.(onChanged);
    let resolveLatePut!: (res: Response) => void;
    fetchMock.mockReset();
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => { resolveLatePut = resolve; }));
    const putA = nsA.set({ scope: ACCOUNT_SCOPE_ALL, key: "appearance.theme", value: "dark" });
    await vi.waitFor(() => expect(resolveLatePut).toBeTypeOf("function"));
    switchClient.advanceLease();
    resolveLatePut(jsonResponse(200, { ok: true, updatedAt: "2026-12-03T12:00:04.000Z" }));
    expect(await putA).toMatchObject({ ok: false, rejected: true });
    expect(onChanged).not.toHaveBeenCalled();
    off?.();
  });
});
