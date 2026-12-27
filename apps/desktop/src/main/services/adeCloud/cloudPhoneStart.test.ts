import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CloudPhoneCallRequest, CloudPhoneStart, CloudPhoneState } from "../../../../../account-directory/src/cloud/contract";
import { CloudProviderError, type CloudProvider } from "./cloudProvider";
import { createCloudPhoneService } from "./cloudPhoneService";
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
});
