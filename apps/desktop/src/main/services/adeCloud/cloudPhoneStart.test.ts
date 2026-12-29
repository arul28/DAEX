import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PNG } from "pngjs";
import type { CloudPhoneCallRequest, CloudPhoneStart, CloudPhoneState } from "../../../../../account-directory/src/cloud/contract";
import { CloudProviderError, type CloudProvider } from "./cloudProvider";
import type { CloudPhoneHeld } from "./cloudPhoneDriver";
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
        return { file, size: 0, count: 0, sub: undefined, expo: false, metal: false, lockfiles: [], fingerprint: "same", sha256: "" };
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
