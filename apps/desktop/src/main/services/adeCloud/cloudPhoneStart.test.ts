import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PNG } from "pngjs";
import type { CloudPhoneCallRequest, CloudPhoneStart, CloudPhoneState } from "../../../../../account-directory/src/cloud/contract";
import { CloudProviderError, type CloudProvider } from "./cloudProvider";
import { CloudPhoneError, type CloudPhoneHeld } from "./cloudPhoneDriver";
import { createPhoneArtifacts } from "./cloudPhoneArtifacts";
import { createNomacDriver } from "./cloudPhoneNomacDriver";
import { createRevylDriver, uprightScreenshot } from "./cloudPhoneRevylDriver";
import { createCloudPhoneService, detectProjectBundleId } from "./cloudPhoneService";
import * as phonePack from "./cloudPhonePack";
import { createCloudServerProvider } from "./cloudServerProvider";

const JOB = "33333333-3333-4333-8333-333333333333";

describe("DAEX Cloud iPhone starts and cancellation", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  /** A Simulator `.app` folder on disk, as `ade apple install --app` takes. */
  function simulatorApp(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-cloud-phone-test-"));
    dirs.push(dir);
    const app = path.join(dir, "Demo.app");
    fs.mkdirSync(app);
    fs.writeFileSync(path.join(app, "Info.plist"), "<plist><dict><key>CFBundleIdentifier</key><string>com.example.demo</string><key>CFBundleSupportedPlatforms</key><array><string>iPhoneSimulator</string></array></dict></plist>");
    return app;
  }

  /**
   * The account server: builds run before the phone; the build's step passes,
   * then packing its app fails. `alreadyRunning`: a phone was up before, so a
   * start answers it (`reused`) rather than making one.
   */
  function accountServer({ alreadyRunning }: { alreadyRunning: boolean }) {
    let live: CloudPhoneStart["phone"] | null = null;
    let statusReads = 0;
    const stops: number[] = [];
    const json = (body: unknown) => ({ status: 200, type: "application/json", body: Buffer.from(JSON.stringify(body)) });
    const phone: CloudPhoneStart["phone"] = { id: "phone-1", state: "ready", device: "iphone", readyAt: Date.now(), queueUntil: null, endReason: null, stopNotice: null, provider: "revyl" };
    const client = {
      account: "account-1",
      async phoneState(): Promise<CloudPhoneState> {
        return {
          access: "on",
          minutes: { included: 100, used: 0, left: 100 },
          phone: live,
          toolchains: [{ xcode: "27.2", sdk: "iOS 27.2", buildsBeforePhone: true, lacks: [] }],
        };
      },
      async phoneStart(): Promise<CloudPhoneStart> {
        live = phone;
        return { phone, reused: alreadyRunning, token: { token: "", expiresAt: Date.now() + 3_600_000 }, minutes: { included: 100, used: 0, left: 100 }, apiBase: "", provider: "revyl" };
      },
      async phoneStop(input?: { phoneId?: string }) {
        // The server stops only the phone named, when it is the live one.
        if (input?.phoneId && input.phoneId !== live?.id) return { stopped: false };
        stops.push(Date.now());
        live = null;
        return { stopped: true };
      },
      async phoneCall(input: CloudPhoneCallRequest) {
        if (input.action === "build.upload_url") return json({ upload_url: "https://uploads.example/put", upload_fields: { key: "k" } });
        if (input.action === "build.start") return json({ build_job_id: JOB });
        if (input.action === "build.logs") return json({ events: [{ message: "error: packing the app failed" }], has_more_before: false });
        if (input.action === "build.status") {
          statusReads += 1;
          const steps = [{ index: 1, type: "run", status: "success" }];
          return json(statusReads === 1 ? { status: "running", steps } : { status: "failed", error: "Upload application archive failed with exit code 1", steps });
        }
        return { status: 404, type: "application/json", body: Buffer.from("{}") };
      },
    } as unknown as CloudProvider;
    return { client, stops };
  }

  it.each([
    ["runTests", undefined],
    ["runTests", "ios-b"],
    ["launch", "ios-b"],
  ] as const)("Stop during %s packing on slot %s cancels before approval, even with no live phone", async (action, slot) => {
    const { client } = accountServer({ alreadyRunning: false });
    const start = vi.spyOn(client, "phoneStart");
    const gate = vi.fn(async () => { throw new Error("unexpected approval"); });
    const service = createCloudPhoneService({ provider: async () => client, whyNoProvider: async () => null, fetch: async () => { throw new Error("unexpected upload"); } });
    const packing = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-phone-pack-"));
    dirs.push(root);
    const file = path.join(root, "project.tar");
    const plan = vi.spyOn(phonePack, "planProject").mockResolvedValueOnce({
      expo: false, sub: undefined,
      pack: async () => {
        packing.resolve();
        await resume.promise;
        fs.writeFileSync(file, "");
        return { file, size: 0, count: 0, sub: undefined, expo: false, lockfiles: [], fingerprint: "same", sha256: "" };
      },
    });
    try {
      const args = { root, slot, approval: { by: "agent", chatSessionId: "caller" } };
      const command = service.withStartApproval(gate, () => service[action](args));
      await packing.promise;
      client.phoneStop = async () => ({ stopped: false });
      await expect(service.stop(args)).resolves.toMatchObject({ stopped: false });
      resume.resolve();
      await expect(command).rejects.toMatchObject({ code: "phone_stopped" });
      expect(gate).not.toHaveBeenCalled();
      expect(start).not.toHaveBeenCalled();
      expect(fs.existsSync(file)).toBe(false);
      await service.start({ slot });
      expect(start).toHaveBeenCalledTimes(1);
    } finally {
      plan.mockRestore();
      service.dispose();
    }
  });

  it("Stop during app lookup prevents both early boot and the install's normal start", async () => {
    const { client } = accountServer({ alreadyRunning: false });
    const start = vi.spyOn(client, "phoneStart");
    const service = createCloudPhoneService({ provider: async () => client, whyNoProvider: async () => null });
    const gate = vi.fn(async () => { throw new Error("unexpected approval"); });
    const calls: string[] = [];
    client.phoneCall = async (input) => {
      calls.push(input.action);
      await service.stop();
      return { status: 200, type: "application/json", body: Buffer.from(JSON.stringify({ version_id: JOB })) };
    };
    await expect(service.withStartApproval(gate, () => service.installApp({ appPath: simulatorApp() })))
      .rejects.toMatchObject({ code: "phone_stopped" });
    expect(calls).toEqual(["build.app_version"]);
    expect(gate).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    service.dispose();
  });

  it("releases a late approval without starting and leaves other slots alone", async () => {
    const { client } = accountServer({ alreadyRunning: false });
    const start = vi.spyOn(client, "phoneStart");
    const service = createCloudPhoneService({ provider: async () => client, whyNoProvider: async () => null });
    const asked = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<void>();
    const approval = { release: vi.fn(), started: vi.fn() };
    const pending = service.withStartApproval(async () => {
      asked.resolve();
      await answer.promise;
      return approval;
    }, () => service.start({ slot: "a" }));
    await asked.promise;
    await service.stop({ slot: "a" });
    await service.start({ slot: "b" });
    answer.resolve();
    await expect(pending).rejects.toMatchObject({ code: "phone_stopped" });
    expect(approval.release).toHaveBeenCalledTimes(1);
    expect(approval.started).not.toHaveBeenCalled();
    expect(start).toHaveBeenCalledTimes(1);
    expect(start.mock.calls[0]?.[0].slot).toBe("b");
    service.dispose();
  });

  it("does not retry a busy start after Stop and lets the next start use the slot", async () => {
    vi.useFakeTimers();
    const { client } = accountServer({ alreadyRunning: false });
    const start = vi.spyOn(client, "phoneStart").mockRejectedValueOnce(new CloudProviderError("Busy", "phone_starting", 409));
    const service = createCloudPhoneService({ provider: async () => client, whyNoProvider: async () => null });
    try {
      const pending = service.start({}).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(0);
      expect(start).toHaveBeenCalledTimes(1);
      await service.stop();
      const next = service.start({}).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await pending).toMatchObject({ code: "phone_stopped" });
      expect(await next).toMatchObject({ phone: { id: "phone-1" } });
      expect(start).toHaveBeenCalledTimes(2);
    } finally {
      service.dispose();
      vi.useRealTimers();
    }
  });

  it("does not send a phone start when stopped during provider authentication", async () => {
    const reading = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const sent: string[] = [];
    const client = createCloudServerProvider({
      account: "account-1", baseUrl: () => "https://test.invalid",
      accessToken: vi.fn(async () => "test").mockImplementationOnce(async () => {
        reading.resolve();
        await resume.promise;
        return "test";
      }),
      fetch: async (_url, init) => {
        sent.push(init?.method ?? "");
        return Response.json({ stopped: false });
      },
    });
    const service = createCloudPhoneService({ provider: async () => client, whyNoProvider: async () => null });
    const pending = service.start({});
    await reading.promise;
    await service.stop();
    resume.resolve();
    await expect(pending).rejects.toMatchObject({ code: "phone_stopped" });
    expect(sent).toEqual(["DELETE"]);
    service.dispose();
  });

  it.each([
    { name: "the phone its own start made is stopped, and the answer says so", alreadyRunning: false, stops: 1, said: /stopped at once/ },
    { name: "a phone that was already running keeps running", alreadyRunning: true, stops: 0, said: null },
  ])("$name", async ({ alreadyRunning, stops, said }) => {
    const server = accountServer({ alreadyRunning });
    const service = createCloudPhoneService({
      provider: async () => server.client,
      whyNoProvider: async () => null,
      fetch: (async () => new Response(null, { status: 204 })) as unknown as typeof fetch,
    });

    const answer = await service.installApp({ appPath: simulatorApp() });

    expect(answer.failed).toBe(true);
    expect(server.stops).toHaveLength(stops);
    if (said) expect(answer.text).toMatch(said);
    else expect(answer.text).not.toMatch(/no phone minutes|stopped at once/);
  }, 30_000);

  it("uses adaptive 120s turn-end auto-stop when user is focused and emits onStatusChanged on lifecycle transitions", async () => {
    const server = accountServer({ alreadyRunning: false });
    const service = createCloudPhoneService({ provider: async () => server.client, whyNoProvider: async () => null });
    const events: Array<string | undefined> = [];
    const unsubscribe = service.onStatusChanged((slot) => events.push(slot));
    try {
      await service.start({ approval: { by: "agent", chatSessionId: "chat-focused" } } as Parameters<typeof service.start>[0]);
      expect(events.length).toBeGreaterThanOrEqual(2);
      service.setUserFocused(true);
      vi.useFakeTimers();
      service.agentTurnEnded("chat-focused");
      await vi.advanceTimersByTimeAsync(60_000);
      expect(server.stops).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(61_000);
      expect(server.stops).toHaveLength(1);
    } finally {
      unsubscribe();
      vi.useRealTimers();
      service.dispose();
    }
  });

  it("allows open-Duo landscape orientation, preserves portrait-shaped Duo landscape screenshots, and uses proxy.health for keepAlive", async () => {
    const calledActions: string[] = [];
    const png = new PNG({ width: 20, height: 30 });
    png.data.fill(200);
    const portraitPng = PNG.sync.write(png);
    const driver = createRevylDriver({
      fetcher: (async () => new Response(null, { status: 204 })) as typeof fetch,
      touched: () => {},
      client: async () => ({
        account: "acct-duo",
        phoneCall: async (req: CloudPhoneCallRequest) => {
          calledActions.push(req.action);
          if (req.action === "proxy.set_orientation") return { status: 200, type: "application/json", body: Buffer.from(JSON.stringify({ success: true })) };
          if (req.action === "proxy.health") return { status: 200, type: "application/json", body: Buffer.from(JSON.stringify({ screen_width: 669, screen_height: 951 })) };
          if (req.action === "proxy.screenshot") return { status: 200, type: "image/png", body: portraitPng };
          return { status: 200, type: "application/json", body: Buffer.from(JSON.stringify({ ok: true })) };
        },
      }) as unknown as CloudProvider,
    });
    const phone: CloudPhoneHeld = {
      provider: "revyl", phoneId: "rev-duo-1", renewBy: Date.now() + 60_000, device: "iphone-duo", fold: "open",
      minutes: { included: 60, used: 0, left: 60 }, checkedAt: Date.now(), account: "acct-duo", points: { width: 951, height: 669 },
    };
    expect((await driver.control(phone, { action: "orientation", value: "landscape" })).failed).toBe(false);
    expect(phone.rotated).toBe(true);
    expect(phone.panel).toBeUndefined();
    expect((await driver.screenshot(phone)).bytes.equals(portraitPng)).toBe(true);
    expect(await driver.keepAlive(phone)).toBe("alive");
    expect(calledActions).toContain("proxy.health");
    expect(calledActions).not.toContain("proxy.hierarchy");
    const decoded = PNG.sync.read(uprightScreenshot(portraitPng, true));
    expect([decoded.width, decoded.height]).toEqual([30, 20]);
  });

  it("re-arms pending turn-end timers on focus/blur/viewer activity and re-checks isUserActive at expiry", async () => {
    vi.useFakeTimers();
    let userActive = false;
    const server = accountServer({ alreadyRunning: false });
    const service = createCloudPhoneService({
      provider: async () => server.client,
      whyNoProvider: async () => null,
      isUserActive: () => userActive,
    });
    try {
      // Case 1: Start unfocused (30s timer), then focus at 20s -> extends to 120s from turnEndedAt.
      await service.start({ approval: { by: "agent", chatSessionId: "chat-a" } } as Parameters<typeof service.start>[0]);
      service.agentTurnEnded("chat-a");
      await vi.advanceTimersByTimeAsync(20_000);
      expect(server.stops).toHaveLength(0);
      service.setUserFocused(true);
      await vi.advanceTimersByTimeAsync(25_000); // 45s total: would have stopped at 30s if not re-armed!
      expect(server.stops).toHaveLength(0);
      // Now blur at 45s: 45s >= 30s from turnEndedAt, so shortening to 30s triggers immediate stop!
      service.setUserFocused(false);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(server.stops).toHaveLength(1);

      // Case 2: Start focused (120s timer), blur at 10s -> shortens to 30s from turnEndedAt (stops at 30s).
      service.setUserFocused(true);
      await service.start({ approval: { by: "agent", chatSessionId: "chat-b" } } as Parameters<typeof service.start>[0]);
      service.agentTurnEnded("chat-b");
      await vi.advanceTimersByTimeAsync(10_000);
      service.setUserFocused(false);
      await vi.advanceTimersByTimeAsync(19_000); // 29s total
      expect(server.stops).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(2_000); // 31s total
      expect(server.stops).toHaveLength(2);

      // Case 3: Dynamic `isUserActive` turning true right before 30s expiry extends timer to 120s.
      await service.start({ approval: { by: "agent", chatSessionId: "chat-c" } } as Parameters<typeof service.start>[0]);
      service.agentTurnEnded("chat-c");
      await vi.advanceTimersByTimeAsync(25_000);
      userActive = true;
      await vi.advanceTimersByTimeAsync(10_000); // 35s total: re-checked at expiry and extended to 120s!
      expect(server.stops).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(90_000); // 125s total
      expect(server.stops).toHaveLength(3);
    } finally {
      vi.useRealTimers();
      service.dispose();
    }
  });

  it("skips phoneState on brand-new start() but refreshes minutes and summary when already held", async () => {
    let minutesLeft = 100;
    let stateCalls = 0;
    const phone: CloudPhoneStart["phone"] = {
      id: "phone-1", state: "ready", device: "iphone", readyAt: Date.now(), queueUntil: null, endReason: null, stopNotice: null, provider: "revyl",
    };
    const client = {
      account: "account-1",
      async phoneState(): Promise<CloudPhoneState> {
        stateCalls += 1;
        return {
          access: "on",
          minutes: { included: 100, used: 100 - minutesLeft, left: minutesLeft },
          phone: { ...phone, stopNotice: "10 minutes left" },
          toolchains: [{ xcode: "27.2", sdk: "iOS 27.2", buildsBeforePhone: true, lacks: [] }],
        };
      },
      async phoneStart(): Promise<CloudPhoneStart> {
        return {
          phone,
          reused: false,
          token: { token: "", expiresAt: Date.now() + 3_600_000 },
          minutes: { included: 100, used: 0, left: 100 },
          apiBase: "",
          provider: "revyl",
        };
      },
      async phoneCall() {
        return { status: 200, type: "application/json", body: Buffer.from(JSON.stringify({ ok: true })) };
      },
    } as unknown as CloudProvider;
    const service = createCloudPhoneService({ provider: async () => client, whyNoProvider: async () => null });
    try {
      const first = await service.start({});
      // Revyl's waitUntilReady reads phoneState once; brand-new start() skips a second redundant phoneState call.
      expect(stateCalls).toBe(1);
      expect(first.minutes.left).toBe(100);

      minutesLeft = 42;
      const second = await service.start({});
      // Already-held start() MUST refresh minutes and summary via phoneState.
      expect(stateCalls).toBe(2);
      expect(second.minutes.left).toBe(42);
      expect(second.phone?.stopNotice).toBe("10 minutes left");
    } finally {
      service.dispose();
    }
  });

  it("detectProjectBundleId strips comments and rejects computed/ambiguous dynamic Expo configs", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-bundle-id-"));
    dirs.push(dir);
    const writeConfig = (content: string) => fs.writeFileSync(path.join(dir, "app.config.ts"), content);

    // Commented-out old IDs must be ignored while the single literal wins.
    writeConfig(`
      // bundleIdentifier: "com.commented.old"
      /* bundleIdentifier: "com.block.old" */
      export default {
        expo: {
          ios: {
            bundleIdentifier: "com.example.real",
          },
        },
      };
    `);
    expect(detectProjectBundleId(dir)).toBe("com.example.real");

    // Computed / env / fallback / ternary / template / concatenation / duplicate assignments must return undefined.
    const invalidConfigs = [
      `// bundleIdentifier: "com.only.comment"`,
      `export default { ios: { bundleIdentifier: process.env.BUNDLE_ID ?? "com.example.app" } };`,
      `export default { ios: { bundleIdentifier: "com.example.app" || fallback } };`,
      `export default { ios: { bundleIdentifier: isDev ? "com.example.dev" : "com.example.prod" } };`,
      `export default { ios: { bundleIdentifier: \`com.example.\${env}\` } };`,
      `export default { ios: { bundleIdentifier: "com.example.app" + suffix } };`,
      `export default { ios: { bundleIdentifier: "com.example.a" }, other: { bundleIdentifier: "com.example.b" } };`,
    ];
    for (const cfg of invalidConfigs) {
      writeConfig(cfg);
      expect(detectProjectBundleId(dir)).toBeUndefined();
    }
  });

  function nomacFixture(
    respond: (url: string) => Promise<Response>,
    logger?: { info?(event: string, meta?: Record<string, unknown>): void; warn?(event: string, meta?: Record<string, unknown>): void },
  ) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-nomac-busy-"));
    dirs.push(dir);
    const file = path.join(dir, "project.tar.gz");
    fs.writeFileSync(file, "packed");
    const packed = { file, size: 6, sha256: "a".repeat(64) };
    const phone: CloudPhoneHeld = {
      phoneId: "phone-1", provider: "nomac", token: "token", apiBase: "https://nomac.example",
      renewBy: Date.now() + 3_600_000, device: "iphone", checkedAt: Date.now(), account: "account-1",
      minutes: { included: 100, used: 0, left: 100 }, points: null,
    };
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/sync/upload")) return Response.json({ upload_url: "https://upload.example/put" });
      if (url === "https://upload.example/put") return new Response(null);
      if (url.endsWith("/sync/fetch")) {
        const root = `/work/${JSON.parse(String(init?.body)).name}`;
        return Response.json({ state: "done", root, app: `${root}/Demo.app` });
      }
      return respond(url);
    };
    const driver = createNomacDriver({ fetcher, logger, touched: () => undefined, client: async () => { throw new Error("unused"); } });
    return { driver, phone, packed, build: () => driver.run(phone, { project: packed, name: "demo" }) };
  }

  const reply = (text: string) => Response.json({ result: { content: [{ type: "text", text }] } });
  const busy = () => Response.json({ error: "phone_busy" }, { status: 429 });

  it.each([
    { operation: "build", queued: false },
    { operation: "build", queued: true },
    { operation: "install", queued: false },
    { operation: "launch", queued: false },
    { operation: "open_url", queued: false },
  ])("does not retry a busy $operation after a stop (replacement queued: $queued)", async ({ operation, queued }) => {
    let attempts = 0;
    let closed = false;
    const check = () => { if (closed) throw new CloudPhoneError("Preview closed", "phone_stopped"); };
    const { driver, phone, packed, build } = nomacFixture(async (url) => {
      if (!url.endsWith(operation === "build" ? "/tools/app_run" : "/tools/app_control")) throw new Error(url);
      return ++attempts === 1 ? busy() : reply("Done.");
    });
    const start = () => {
      if (operation === "build") return build();
      if (operation !== "install") return driver.control(phone, { action: operation, app: "com.example.demo", value: "demo://app" }, { check });
      return driver.install(phone, { app: {
        pack: async () => packed, packZip: async () => { throw new Error("unused"); },
        digest: async () => null, packedDigest: async () => null, packedTarDigest: async () => null,
        bundleName: "Demo.app", bundleId: null, stillWanted: check,
      } });
    };
    vi.useFakeTimers();
    try {
      const result = start().catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(500);
      expect(attempts).toBe(1);
      const replacement = queued ? build().catch((error: unknown) => error) : null;
      await vi.advanceTimersByTimeAsync(100);
      closed = true;
      const stopping = operation === "build" ? driver.cancelRunningJob!(phone) : null;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(attempts).toBe(1);
      expect(await result).toMatchObject({ code: operation === "build" ? "job_cancelled" : "phone_stopped" });
      if (replacement) expect(await replacement).toMatchObject({ code: "job_cancelled" });
      if (stopping) expect(await stopping).toBe(false);
      if (queued) {
        expect(await build()).toMatchObject({ failed: false });
        expect(attempts).toBe(2);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["artifact", "registered app"])("does not install a preview closed during account lookup (%s)", async (source) => {
    const phone: CloudPhoneHeld = {
      phoneId: "phone-1", provider: "revyl", device: "iphone", account: "account-1", points: null,
      minutes: { included: 100, used: 0, left: 100 }, checkedAt: Date.now(), renewBy: Date.now() + 3_600_000,
    };
    let closed = false;
    const check = () => { if (closed) throw new CloudPhoneError("Preview closed", "phone_stopped"); };
    const calls: string[] = [];
    const client = {
      account: phone.account,
      phoneCall: async ({ action }: CloudPhoneCallRequest) => {
        calls.push(action);
        return { status: 200, type: "application/json", body: Buffer.from(JSON.stringify({ version_id: "version-1" })) };
      },
    } as unknown as CloudProvider;
    const ctx = {
      touched: () => undefined, fetcher: fetch,
      client: async () => {
        if (source === "artifact" || calls.includes("build.app_version")) closed = true;
        return client;
      },
    };
    const unused = async () => { throw new Error("Already registered"); };
    const result = source === "artifact"
      ? createPhoneArtifacts(ctx).install(phone, { kind: "simulator", versionId: "version-1" }, check)
      : createRevylDriver(ctx).install(phone, { app: {
        digest: async () => "a".repeat(64), pack: unused, packZip: unused, packedDigest: unused, packedTarDigest: unused,
        bundleName: "Demo.app", bundleId: null, stillWanted: check,
      } });
    await expect(result).rejects.toMatchObject({ code: "phone_stopped" });
    expect(calls).toEqual(source === "artifact" ? [] : ["build.app_version"]);
  });

  it.each(["artifact", "launch", "tap"])("blocks a preview closed during token refresh (%s)", async (action) => {
    const phone: CloudPhoneHeld = {
      phoneId: "phone-1", provider: "revyl", device: "iphone", account: "account-1", points: null,
      minutes: { included: 100, used: 0, left: 100 }, checkedAt: Date.now(), renewBy: Date.now() + 3_600_000,
    };
    const sent = vi.fn(async () => Response.json({}));
    let closed = false;
    const check = () => { if (closed) throw new CloudPhoneError("Preview closed", "phone_stopped"); };
    const client = createCloudServerProvider({
      account: "account-1", baseUrl: () => "https://test.invalid", fetch: sent,
      accessToken: async () => { closed = true; return "test"; },
    });
    const ctx = { client: async () => client, touched: () => undefined, fetcher: sent };
    const driver = createRevylDriver(ctx);
    const request = action === "artifact"
      ? createPhoneArtifacts(ctx).install(phone, { kind: "simulator", versionId: "version-1" }, check)
      : action === "launch"
        ? driver.control(phone, { action, app: "com.example.demo", skipSettle: true }, { check })
        : driver.act(phone, ["tap @20,40"], { check });
    await expect(request).rejects.toMatchObject({ code: "phone_stopped" });
    expect(sent).not.toHaveBeenCalled();
  });

  it("never asks the service to replay a superseded build after a delayed 401", async () => {
    const first = Promise.withResolvers<Response>();
    const sent = Promise.withResolvers<void>();
    let attempts = 0;
    const { build } = nomacFixture(async (url) => {
      if (!url.endsWith("/tools/app_run")) throw new Error(url);
      sent.resolve();
      return ++attempts === 1 ? first.promise : reply("Done.");
    });
    const old = build();
    await sent.promise;
    const replacement = build();
    first.resolve(new Response(null, { status: 401 }));
    await expect(old).rejects.toMatchObject({ code: "job_cancelled" });
    expect(await replacement).toMatchObject({ failed: false });
    expect(attempts).toBe(2);
  });

  it.each([
    { label: "state failed", body: { state: "failed", result: { content: [{ type: "text", text: "Compile failed" }] } } },
    { label: "state failed with stale hint", body: { state: "failed", result: { content: [{ type: "text", text: "Call job_status again" }] } } },
    { label: "legacy isError output", body: { result: { isError: true, content: [{ type: "text", text: "Compile failed" }] } } },
  ])("frees the slot after a terminal build failure without asking to cancel it ($label)", async ({ body }) => {
    let submissions = 0;
    let cancels = 0;
    const { build } = nomacFixture(async (url) => {
      if (url.endsWith("/tools/app_run")) return ++submissions === 1 ? reply('Next: job_status {job_id: "job-1"}') : reply("Done.");
      if (url.endsWith("/tools/job_status")) return Response.json(body);
      if (url.endsWith("/tools/job_cancel")) cancels += 1;
      throw new Error(url);
    });
    expect(await build()).toMatchObject({ failed: true });
    expect(cancels).toBe(0);
    expect(await build()).toMatchObject({ failed: false });
  });

  it.each([
    { result: { isError: true, status: "error", content: [] } },
    { state: "error", result: { content: [] } },
    { job: { state: "running" }, result: { status: "ERROR", content: [] } },
  ])("retains the job after a failed original poll and refused cancel (%j)", async (status) => {
    let submissions = 0;
    const { build } = nomacFixture(async (url) => {
      if (url.endsWith("/sessions/phone-1")) return Response.json({ session: { state: "ready" } });
      if (url.endsWith("/tools/app_run")) return ++submissions === 1 ? reply('Next: job_status {job_id: "job-1"}') : reply("Done.");
      if (url.endsWith("/tools/job_status")) return Response.json(status);
      if (url.endsWith("/tools/job_cancel")) return reply("Job not cancelled.");
      throw new Error(url);
    });
    expect(await build()).toMatchObject({ failed: true });
    await expect(build()).rejects.toMatchObject({ code: "build_busy" });
    expect(submissions).toBe(1);
  });

  it.each(["refused", "empty", "negative", "readback throw"])("keeps a build tracked after a refused cancel and an unreadable status (%s)", async (receipt) => {
    const status = Promise.withResolvers<Response>();
    const running = Promise.withResolvers<void>();
    const warnings: string[] = [];
    let cancels = 0;
    let submissions = 0;
    const refused = () => Response.json({ result: { isError: true, status: "error", content: [] } });
    const { driver, phone, build } = nomacFixture(async (url) => {
      if (url.endsWith("/sessions/phone-1")) return Response.json({ session: { state: "ready" } });
      if (url.endsWith("/tools/app_run")) {
        if (++submissions > 1) return reply("Done.");
        return reply('Next: job_status {job_id: "job-1"}');
      }
      if (url.endsWith("/tools/job_status")) {
        if (cancels) return refused();
        running.resolve();
        return status.promise;
      }
      if (url.endsWith("/tools/job_cancel")) {
        if (++cancels === 1) {
          if (receipt === "readback throw") return Response.json({ state: "running", id: "cancel-fail" }, { status: 202 });
          if (receipt === "negative") return reply("Job not cancelled.");
          return receipt === "refused" ? refused() : Response.json({ result: { content: [] } });
        }
        return Response.json({ state: "running", id: "cancel" }, { status: 202 });
      }
      if (url.endsWith("/calls/cancel-fail")) throw new Error("readback disconnected");
      if (url.endsWith("/calls/cancel")) return Response.json({ state: "cancelled", result: { status: "cancelled", content: [{ type: "text", text: "Job job-1 cancelled." }] } });
      throw new Error(url);
    }, { warn: (event) => { warnings.push(event); } });
    vi.useFakeTimers();
    try {
      const result = build().catch((error: unknown) => error);
      await running.promise;
      const blocked = build().catch((error: unknown) => error);
      if (receipt === "readback throw") await vi.advanceTimersByTimeAsync(1_000);
      expect(await blocked).toMatchObject({ code: "build_busy" });
      expect(submissions).toBe(1);
      if (receipt === "readback throw") expect(warnings).toContain("cloud_phone.job_cancel_failed");
      const retry = driver.cancelRunningJob!(phone);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await retry).toBe(true);
      status.resolve(reply("Cancelled."));
      expect(await result).toMatchObject({ code: "job_cancelled" });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { scenario: "on time", latency: 999, taps: 1 },
    { scenario: "late reply", latency: 1_001, taps: 0 },
    { scenario: "late look error", latency: 1_001, taps: 0 },
    { scenario: "deadline during polling", latency: 500, taps: 0 },
    { scenario: "busy phone", latency: 0, taps: 0 },
    { scenario: "reconnect", latency: 600, taps: 0 },
    { scenario: "slow reconnect", latency: 600, taps: 0 },
    { scenario: "shared reconnect", latency: 0, taps: 1 },
    { scenario: "expired reconnect keeps shared phone", latency: 0, taps: 1 },
    { scenario: "slow failure diagnosis", latency: 100, taps: 0 },
    { scenario: "lost after tap", latency: 100, taps: 1 },
    { scenario: "stop during look", latency: 100, taps: 0 },
    { scenario: "stop during tap retry", latency: 100, taps: 1 },
  ])("only taps after an exact wait succeeds within its deadline ($scenario)", async ({ latency, taps, scenario }) => {
    const phone: CloudPhoneStart["phone"] = { id: "phone-1", state: "ready", device: "iphone", readyAt: Date.now(), queueUntil: null, endReason: null, stopNotice: null, provider: "nomac" };
    const minutes = { included: 100, used: 0, left: 100 };
    const resume = Promise.withResolvers<void>();
    const warnings: string[] = [];
    let starts = 0;
    let sessionReads = 0;
    const client = {
      account: "account-1",
      phoneState: async () => {
        if (scenario === "slow reconnect" && looks) await resume.promise;
        return { access: "on", minutes, phone };
      },
      phoneStart: async () => {
        starts += 1;
        if (scenario === "shared reconnect" && starts === 2) await resume.promise;
        return { phone, reused: true, token: { token: "token", expiresAt: Date.now() + 3_600_000 }, minutes, apiBase: "https://nomac.example" };
      },
      phoneStop: async () => ({ stopped: true }),
    } as unknown as CloudProvider;
    let looks = 0;
    let actions = 0;
    let stopping: Promise<unknown> | undefined;
    vi.useFakeTimers();
    const service = createCloudPhoneService({
      provider: async () => client, whyNoProvider: async () => null,
      logger: { warn: (event) => { warnings.push(event); } },
      fetch: async (input) => {
        if (String(input).endsWith("/tools/ui_look")) {
          looks += 1;
          vi.setSystemTime(Date.now() + latency);
          if (scenario === "stop during look") stopping = service.stop({});
          if (scenario === "busy phone" && looks === 1) return busy();
          if (scenario === "slow failure diagnosis" || scenario === "late look error") return new Response(null, { status: 503 });
          if ((scenario.endsWith("reconnect") || scenario === "expired reconnect keeps shared phone" || scenario === "lost after tap") && looks === 1) return new Response(null, { status: 401 });
          if (scenario === "deadline during polling" && looks === 1) return reply('text "Loading" @20,40');
          return reply('button "Ready" @20,40');
        }
        if (String(input).endsWith("/tools/ui_act")) {
          actions += 1;
          if (scenario === "stop during tap retry" && actions === 1) {
            stopping = service.stop({});
            return busy();
          }
          return reply("Tapped.");
        }
        if (scenario === "expired reconnect keeps shared phone" && looks && ++sessionReads === 1) {
          await resume.promise;
        }
        if (scenario === "slow failure diagnosis" && looks) await resume.promise;
        return Response.json({ session: { state: "ready" } });
      },
    });
    try {
      const steps = ['wait "Ready" 1 exact', 'tap "Ready"'];
      if (scenario === "lost after tap") steps.unshift('tap "First"');
      const result = service.act({ steps }).catch((error: unknown) => error);
      if (scenario === "shared reconnect") {
        await vi.advanceTimersByTimeAsync(0);
        expect(starts).toBe(2);
        const longer = service.act({ steps: ['wait "Ready" 10 exact', 'tap "Ready"'] }).catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(1_001);
        resume.resolve();
        await vi.advanceTimersByTimeAsync(0);
        expect(await result).toMatchObject({ failed: true });
        expect(await longer).toMatchObject({ failed: false });
        expect([looks, actions]).toEqual([2, taps]);
        return;
      }
      if (scenario === "expired reconnect keeps shared phone") {
        await vi.advanceTimersByTimeAsync(0);
        expect(starts).toBe(2);
        // A second caller accepts the same reused phone while the first reconnect's readiness read is pending.
        const second = service.act({ steps: ['tap "Ready"'] });
        await vi.advanceTimersByTimeAsync(1_001);
        expect(await result).toMatchObject({ failed: true });
        resume.resolve();
        await vi.advanceTimersByTimeAsync(0);
        expect(await second).toMatchObject({ failed: false });
        // The reused phone stays held (no third phoneStart needed).
        expect(await service.look({})).toMatchObject({ failed: false });
        expect(starts).toBe(2);
        expect(actions).toBe(taps);
        return;
      }
      await vi.advanceTimersByTimeAsync(1_000);
      if (scenario === "slow failure diagnosis") {
        expect(await Promise.race([result, Promise.resolve("still waiting")])).toMatchObject({ code: "http_503" });
        expect(actions).toBe(0);
        return;
      }
      if (scenario === "slow reconnect") {
        expect(await Promise.race([result, Promise.resolve("still waiting")])).toMatchObject({ failed: true });
        resume.resolve();
        await vi.advanceTimersByTimeAsync(0);
        expect(starts).toBe(1);
      }
      await stopping;
      if (scenario.startsWith("stop during")) expect(await result).toMatchObject({ code: "phone_stopped" });
      else if (scenario === "lost after tap") expect(await result).toMatchObject({ code: "phone_ended" });
      else expect(await result).toMatchObject({ failed: taps === 0 });
      if (scenario === "late look error") expect(warnings).toContain("cloud_phone.exact_wait_look_failed");
      if (scenario === "late reply") expect(warnings).not.toContain("cloud_phone.exact_wait_look_failed");
      expect([looks, actions]).toEqual([scenario === "reconnect" ? 2 : 1, taps]);
    } finally {
      resume.resolve();
      service.dispose();
      vi.useRealTimers();
    }
  });

  it("leaves Revyl panel dimensions uncached when a landscape health probe expires before a later tap", async () => {
    const phone: CloudPhoneHeld = {
      phoneId: "revyl-1", provider: "revyl", device: "iphone", account: "account-1", points: null,
      minutes: { included: 100, used: 0, left: 100 }, checkedAt: Date.now(), renewBy: Date.now() + 3_600_000,
    };
    const calls: CloudPhoneCallRequest[] = [];
    const client = {
      account: phone.account,
      phoneCall: async (req: CloudPhoneCallRequest) => {
        calls.push(req);
        if (req.action === "proxy.set_orientation") return { status: 200, type: "application/json", body: Buffer.from(JSON.stringify({ success: true })) };
        if (req.action === "proxy.health") return { status: 200, type: "application/json", body: Buffer.from(JSON.stringify({ screen_width: 400, screen_height: 800 })) };
        if (req.action === "proxy.hierarchy") return { status: 200, type: "application/json", body: Buffer.from(JSON.stringify({ type: "Application", frame: { x: 0, y: 0, width: 800, height: 400 }, children: [] })) };
        if (req.action === "proxy.tap") return { status: 200, type: "application/json", body: Buffer.from(JSON.stringify({ success: true })) };
        throw new Error(req.action);
      },
    } as unknown as CloudProvider;
    const driver = createRevylDriver({ client: async () => client, touched: () => undefined, fetcher: fetch });
    expect((await driver.control(phone, { action: "orientation", value: "landscape" })).failed).toBe(false);
    expect(phone.panel).toBeUndefined();
    await expect(driver.look(phone, {}, { deadlineMs: Date.now() - 1 })).rejects.toMatchObject({ code: "install_timeout" });
    expect(phone.panel).toBeUndefined();
    expect((await driver.act(phone, ["tap @100,50"])).failed).toBe(false);
    expect(phone.panel).toEqual({ width: 400, height: 800 });
    const tap = calls.find((req) => req.action === "proxy.tap");
    expect(tap?.body).toEqual({ x: 350, y: 100 });
  });

  it("validates NoMac git/delta prefetch after boot, throttles buildProgress broadcasts, and reports planned source bytes when tar is skipped", async () => {
    vi.useFakeTimers();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-nomac-prefetch-"));
    dirs.push(root);
    fs.mkdirSync(path.join(root, "App.xcodeproj"), { recursive: true });
    fs.writeFileSync(path.join(root, "App.xcodeproj", "project.pbxproj"), "// !$*UTF8*$!\n{}\n");
    const appSwift = path.join(root, "App.swift");
    fs.writeFileSync(appSwift, "let step = 1\n");
    execFileSync("git", ["init", "-q"], { cwd: root });
    execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: root });
    execFileSync("git", ["config", "user.name", "T"], { cwd: root });
    execFileSync("git", ["remote", "add", "origin", "https://github.com/example/demo.git"], { cwd: root });
    execFileSync("git", ["add", "-A"], { cwd: root });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: root });
    const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
    execFileSync("git", ["update-ref", "refs/remotes/origin/main", sha], { cwd: root });

    const bootGate = Promise.withResolvers<void>();
    const bootStarted = Promise.withResolvers<void>();
    let syncGitCalled = false;
    let manifestEntries: Array<{ path: string; sha256: string }> = [];
    let jobPolls = 0;

    const phone: CloudPhoneStart["phone"] = {
      id: "nomac-1", state: "ready", device: "iphone", readyAt: Date.now(), queueUntil: null, endReason: null, stopNotice: null, provider: "nomac",
    };
    const client = {
      account: "account-1",
      async phoneState(): Promise<CloudPhoneState> {
        return {
          access: "on",
          minutes: { included: 100, used: 0, left: 100 },
          phone: null,
          toolchains: [{ xcode: "27.2", sdk: "iOS 27.2", buildsBeforePhone: false, lacks: [] }],
        };
      },
      async phoneStart(): Promise<CloudPhoneStart> {
        bootStarted.resolve();
        await bootGate.promise;
        return {
          phone,
          reused: false,
          token: { token: "tok", expiresAt: Date.now() + 3_600_000 },
          minutes: { included: 100, used: 0, left: 100 },
          apiBase: "https://nomac.test",
          provider: "nomac",
        };
      },
      async phoneStop() {
        return { stopped: true };
      },
    } as unknown as CloudProvider;

    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : null;
      if (url.endsWith("/sessions/nomac-1") && (!init?.method || init.method === "GET")) {
        return Response.json({ session: { state: "ready" } });
      }
      if (url.endsWith("/sync/git")) {
        syncGitCalled = true;
        return Response.json({ root: "/ws/demo" });
      }
      if (url.endsWith("/sync") && body?.op === "manifest") {
        manifestEntries = body.entries as Array<{ path: string; sha256: string }>;
        return Response.json({ missing: [] });
      }
      if (url.endsWith("/sync") && body?.op === "place") {
        return Response.json({ state: "done", root: "/ws/demo" });
      }
      if (url.endsWith("/tools/app_run")) {
        return Response.json({ result: { content: [{ type: "text", text: "Building...\njob_status job_id: job-1" }] } });
      }
      if (url.endsWith("/tools/job_status")) {
        jobPolls += 1;
        if (jobPolls === 1) return Response.json({ result: { content: [{ type: "text", text: "Compiling A\njob_status job_id: job-1" }] } });
        if (jobPolls === 2) return Response.json({ result: { content: [{ type: "text", text: "Compiling A\njob_status job_id: job-1" }] } });
        if (jobPolls === 3) return Response.json({ result: { content: [{ type: "text", text: "Compiling B\njob_status job_id: job-1" }] } });
        return Response.json({ result: { content: [{ type: "text", text: "App launched OK" }] } });
      }
      return Response.json({}, { status: 404 });
    }) as typeof fetch;

    const service = createCloudPhoneService({ provider: async () => client, whyNoProvider: async () => null, fetch: fetcher });
    const statusEvents: Array<string | undefined> = [];
    const off = service.onStatusChanged((slot) => statusEvents.push(slot));
    try {
      const launching = service.launch({ root });
      await bootStarted.promise;
      // Mutate repo during phone boot: invalidates prefetched clean git remote AND prefetched delta snapshot!
      fs.writeFileSync(appSwift, "let step = 2 // edited mid-boot\n");
      bootGate.resolve();
      // Drive fake timers for job_status poll sleeps.
      for (let i = 0; i < 6; i += 1) {
        await vi.advanceTimersByTimeAsync(1_500);
      }
      const result = await launching;

      // Stale git prefetch was rejected (no /sync/git call); fresh delta manifest carried the mid-boot edit!
      expect(syncGitCalled).toBe(false);
      const freshPlan = await phonePack.prepareNomacDeltaSync(root);
      const expectedSwiftHash = freshPlan.entries.find((e) => e.path === "App.swift")?.sha256;
      expect(manifestEntries.find((e) => e.path === "App.swift")?.sha256).toBe(expectedSwiftHash);

      // Lazy tar was skipped (delta sync had missing: []), so `bytes` reports planned total source bytes (> 0), not 0!
      expect(result.failed).toBe(false);
      expect(result.bytes).toBeGreaterThan(0);
      expect(result.files).toBe(2);
      // Duplicate "Compiling A" poll was deduped (events: hold, announceStart, buildStart, Compiling A, Compiling B, buildEnd <= 6).
      expect(statusEvents.length).toBeLessThanOrEqual(6);
    } finally {
      off();
      vi.useRealTimers();
      service.dispose();
    }
  });
});
