import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CloudPhoneCallRequest, CloudPhoneStart, CloudPhoneState } from "../../../../../account-directory/src/cloud/contract";
import { CloudProviderError, type CloudProvider } from "./cloudProvider";
import { createCloudPhoneService, createLazyCloudPhoneApp } from "./cloudPhoneService";
import { CloudPhoneError, type CloudPhoneHeld } from "./cloudPhoneDriver";
import { createNomacDriver, isNomacJobStillRunning, pageManifestEntries } from "./cloudPhoneNomacDriver";
import { createRevylDriver } from "./cloudPhoneRevylDriver";

const JOB = "33333333-3333-4333-8333-333333333333";

/**
 * A Simulator `.app` registered as a build with no runner goes up as the
 * `.zip` Revyl registers, in parts when the server answers a multipart
 * session (Expo Go is about 160 MB zipped): each part PUT from its own byte
 * range, then completed with every part's ETag in order. A part that fails
 * would send the app through a 150 s runner instead, so the whole exchange is
 * held here. The account server and S3 are faked at their network boundary.
 */
describe("ADE Cloud iPhone: an app registered in parts", () => {
  it("puts every byte once, in parts no larger than the server's, completes them in order, and registers from that session", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-cloud-phone-parts-"));
    const app = path.join(dir, "Demo.app");
    fs.mkdirSync(app);
    fs.writeFileSync(path.join(app, "Info.plist"), "<plist><dict><key>CFBundleIdentifier</key><string>com.example.demo</string><key>CFBundleSupportedPlatforms</key><array><string>iPhoneSimulator</string></array></dict></plist>");
    fs.writeFileSync(path.join(app, "Demo"), Buffer.concat([Buffer.from([0xcf, 0xfa, 0xed, 0xfe]), randomBytes(20_000)]));
    const PART = 4096;
    const actions: Array<{ action: string; body: Record<string, unknown> }> = [];
    const puts: Array<{ part: number; bytes: number }> = [];
    let completed = "";
    const json = (status: number, body: unknown) => ({ status, type: "application/json", body: Buffer.from(JSON.stringify(body)) });
    const client = {
      account: "account-1",
      async phoneState(): Promise<CloudPhoneState> {
        return { access: "on", minutes: { included: 100, used: 0, left: 100 }, phone: null, toolchains: [{ xcode: "27.2", sdk: "iOS 27.2", buildsBeforePhone: true, lacks: [] }] };
      },
      async phoneStart(): Promise<CloudPhoneStart> {
        throw new Error("no phone in this test");
      },
      async phoneCall(input: CloudPhoneCallRequest) {
        const body = (input.body ?? {}) as Record<string, unknown>;
        actions.push({ action: input.action, body });
        if (input.action === "build.app_version") return json(200, { version_id: null });
        if (input.action === "build.app_upload") {
          const parts = Math.ceil(Number(body.file_size) / PART);
          return json(200, { upload_id: JOB, part_size: PART, parts: Array.from({ length: parts }, (_, index) => ({ part_number: index + 1, upload_url: `https://s3.example/part/${index + 1}` })), complete_url: "https://s3.example/complete", abort_url: "https://s3.example/abort" });
        }
        if (input.action === "build.app_register") return json(200, { version_id: "version-1", bundle_id: "com.example.demo" });
        return json(404, {});
      },
    } as unknown as CloudProvider;
    const s3 = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const part = /\/part\/(\d+)$/.exec(url);
      if (part && init?.method === "PUT") {
        puts.push({ part: Number(part[1]), bytes: (init.body as Blob).size });
        return new Response(null, { status: 200, headers: { etag: `"tag-${part[1]}"` } });
      }
      if (url.endsWith("/complete")) {
        completed = String(init?.body);
        return new Response("<CompleteMultipartUploadResult><ETag>x</ETag></CompleteMultipartUploadResult>", { status: 200 });
      }
      return new Response(null, { status: 404 });
    }) as unknown as typeof fetch;
    const service = createCloudPhoneService({ provider: async () => client, whyNoProvider: async () => null, fetch: s3 });

    // The person refuses the phone that was to start while the app was registered: the install never asks again.
    const gate = vi.fn(async () => { throw new CloudPhoneError("No.", "declined"); });
    await expect(service.withStartApproval(gate, () => service.installApp({ appPath: app })).finally(() => fs.rmSync(dir, { recursive: true, force: true }))).rejects.toMatchObject({ code: "declined" });
    expect(gate).toHaveBeenCalledTimes(1);

    const size = Number(actions.find(({ action }) => action === "build.app_upload")?.body.file_size);
    const parts = Math.ceil(size / PART);
    expect(parts).toBeGreaterThan(1);
    expect(puts.map(({ part }) => part).sort((a, b) => a - b)).toEqual(Array.from({ length: parts }, (_, index) => index + 1));
    expect(puts.reduce((sum, { bytes }) => sum + bytes, 0)).toBe(size);
    expect(puts.every(({ bytes }) => bytes <= PART)).toBe(true);
    expect(completed).toBe(`<CompleteMultipartUpload>${Array.from({ length: parts }, (_, index) => `<Part><PartNumber>${index + 1}</PartNumber><ETag>&quot;tag-${index + 1}&quot;</ETag></Part>`).join("")}</CompleteMultipartUpload>`);
    expect(actions.find(({ action }) => action === "build.app_register")?.body).toEqual({ digest: actions[0]!.body.digest, upload_id: JOB });
    // Registered: never handed back through a runner.
    expect(actions.some(({ action }) => action === "build.upload_url")).toBe(false);
  }, 30_000);
});

/**
 * The phone's provider is never named to the person or the agent, but what the
 * phone read from the person's own app is theirs and reaches the agent as it
 * is, even a label that is a provider's name. The account server is faked at
 * its network boundary.
 */
describe("ADE Cloud iPhone: the person's app text is never rewritten", () => {
  it("a screen label of the person's app keeps the provider's word; the provider's own refusal loses its name", async () => {
    const phone: CloudPhoneStart["phone"] = { id: "phone-1", state: "ready", device: "iphone", readyAt: Date.now(), queueUntil: null, endReason: null, stopNotice: null, provider: "revyl" };
    let refuse = false;
    const json = (status: number, body: unknown) => ({ status, type: "application/json", body: Buffer.from(JSON.stringify(body)) });
    const client = {
      account: "account-1",
      async phoneState(): Promise<CloudPhoneState> {
        return { access: "on", minutes: { included: 100, used: 0, left: 100 }, phone };
      },
      async phoneStart(): Promise<CloudPhoneStart> {
        return { phone, reused: true, token: { token: "", expiresAt: Date.now() + 3_600_000 }, minutes: { included: 100, used: 0, left: 100 }, apiBase: "", provider: "revyl" };
      },
      async phoneCall(input: CloudPhoneCallRequest) {
        if (input.action !== "proxy.hierarchy") return json(404, {});
        if (refuse) return json(409, { error: { code: "busy", message: "Revyl's device is busy with another session" } });
        return json(200, {
          AXLabel: "Probe", type: "Application", frame: { x: 0, y: 0, width: 390, height: 844 },
          children: [{ type: "StaticText", AXLabel: "Provider", AXValue: "nomac", frame: { x: 20, y: 100, width: 200, height: 40 } }],
        });
      },
    } as unknown as CloudProvider;
    const service = createCloudPhoneService({
      provider: async () => client,
      whyNoProvider: async () => null,
      fetch: (async () => new Response(null, { status: 204 })) as unknown as typeof fetch,
    });

    expect((await service.look({})).text).toContain("nomac");
    refuse = true;
    const refused = await service.look({}).then(() => null, (error: unknown) => error as Error);
    expect(refused?.message).toMatch(/busy/);
    expect(refused?.message).not.toMatch(/revyl/i);
  });
});

/**
 * Pricing v3: a chat's messages give the account's cloud iPhone the ad price
 * only while the brain names that chat as the phone's holder
 * (`getStatus.chatSessionId`). The chat whose agent started the phone holds it
 * from the start, not only after its next phone command.
 */
describe("ADE Cloud iPhone: the chat that holds the phone", () => {
  it("is the chat that started it", async () => {
    let live: CloudPhoneStart["phone"] | null = null;
    const phone: CloudPhoneStart["phone"] = { id: "phone-1", state: "ready", device: "iphone", readyAt: Date.now(), queueUntil: null, endReason: null, stopNotice: null, provider: "revyl" };
    const client = {
      account: "account-1",
      async phoneState(): Promise<CloudPhoneState> {
        return { access: "on", minutes: { included: 100, used: 0, left: 100 }, phone: live };
      },
      async phoneStart(): Promise<CloudPhoneStart> {
        live = phone;
        return { phone, reused: false, token: { token: "", expiresAt: Date.now() + 3_600_000 }, minutes: { included: 100, used: 0, left: 100 }, apiBase: "", provider: "revyl" };
      },
    } as unknown as CloudProvider;
    const service = createCloudPhoneService({
      provider: async () => client,
      whyNoProvider: async () => null,
      fetch: (async () => new Response(null, { status: 204 })) as unknown as typeof fetch,
    });

    await service.start({ approval: { chatSessionId: "chat-a" } } as Parameters<typeof service.start>[0]);

    expect((await service.getStatus()).chatSessionId).toBe("chat-a");
  });
});

/**
 * The account server keeps which chat drove which phone: the brain reports a
 * pair until the server took it (a failed report goes again with the chat's
 * next call, a taken one never again), and reads the server's count, its own
 * only while the server holds none of the chat's phones (a report still on
 * its way). The account server is faked at its network boundary.
 */
describe("ADE Cloud iPhone: a chat's phones on the account server", () => {
  it("a report goes again until the server takes it, and a chat the server knows nothing of yet reads this brain's count", async () => {
    const phone: CloudPhoneStart["phone"] = { id: "phone-1", state: "ready", device: "iphone", readyAt: Date.now(), queueUntil: null, endReason: null, stopNotice: null, provider: "revyl" };
    const reports: string[] = [];
    let refuse = true;
    const client = {
      account: "account-1",
      async phoneState(input?: { chat?: string }): Promise<CloudPhoneState> {
        return {
          access: "on",
          minutes: { included: 100, used: 1, left: 99 },
          phone,
          recent: [{ id: "phone-1", startedAt: Date.now() - 41_000, endedAt: null, minutes: 1, seconds: 41, device: "iphone", ended: null }],
          // The server holds none of this chat's phones yet.
          ...(input?.chat ? { chatUse: { minutes: 0, seconds: 0, phones: 0 } } : {}),
        } as CloudPhoneState;
      },
      async phoneStart(): Promise<CloudPhoneStart> {
        return { phone, reused: true, token: { token: "", expiresAt: Date.now() + 3_600_000 }, minutes: { included: 100, used: 1, left: 99 }, apiBase: "", provider: "revyl" };
      },
      async phoneChat(input: { phoneId: string; chatId: string }): Promise<void> {
        reports.push(`${input.chatId}:${input.phoneId}`);
        if (refuse) throw new Error("the account server is busy");
      },
    } as unknown as CloudProvider;
    const service = createCloudPhoneService({
      provider: async () => client,
      whyNoProvider: async () => null,
      fetch: (async () => new Response(null, { status: 204 })) as unknown as typeof fetch,
    });
    const fromChat = { approval: { chatSessionId: "chat-a" } };

    await service.start(fromChat as Parameters<typeof service.start>[0]);
    await vi.waitFor(() => expect(reports).toEqual(["chat-a:phone-1"]));
    // The server took none of it: this brain's own count, from the seconds the server lists.
    expect((await service.getStatus(fromChat as Parameters<typeof service.getStatus>[0])).chatUse).toEqual({ minutes: 0.6, seconds: 41, phones: 1, partial: false });

    // The chat's next call reports it again; once taken, never again.
    refuse = false;
    await service.start(fromChat as Parameters<typeof service.start>[0]);
    await vi.waitFor(() => expect(reports).toHaveLength(2));
    await service.start(fromChat as Parameters<typeof service.start>[0]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(reports).toHaveLength(2);
  });
});

/**
 * A person's taps go straight to the phone's provider, so the cloud
 * computer's brain sees no use while someone works its phone. The brain's
 * keep-awake check (once a minute) asks the phone service, which holds the
 * computer awake only for a live phone it started, reads that phone at most
 * once a minute, and stops reading once the phone has ended or is gone. A
 * phone it cannot read counts only until the phone's time limit.
 */
describe("ADE Cloud iPhone: the phone keeps its cloud computer awake", () => {
  afterEach(() => { vi.useRealTimers(); });

  type Answer = "ready" | "ended" | "gone" | "unreadable";
  const MINUTE = 60_000;

  /** The account server at its client boundary: after the start, each state read answers the next of `answers`. */
  function phoneService(answers: Answer[]) {
    const phone: CloudPhoneStart["phone"] = { id: "phone-1", state: "ready", device: "iphone", readyAt: Date.now(), queueUntil: null, endReason: null, stopNotice: null, provider: "revyl" };
    let started = false;
    // The start's own reads see the phone ready; the checks' reads answer from `answers`.
    let checking = false;
    let reads = 0;
    let anyReads = 0;
    const client = {
      account: "account-1",
      async phoneState(): Promise<CloudPhoneState> {
        const minutes = { included: 100, used: 0, left: 100 };
        anyReads += 1;
        if (!started) return { access: "on", minutes, phone: null };
        if (!checking) return { access: "on", minutes, phone };
        reads += 1;
        const answer = answers[Math.min(reads, answers.length) - 1] ?? "ready";
        if (answer === "unreadable") throw new Error("account server unreachable");
        if (answer === "gone") return { access: "on", minutes, phone: null };
        return { access: "on", minutes, phone: answer === "ended" ? { ...phone, state: "ended", endReason: "idle" } : phone };
      },
      async phoneStart(): Promise<CloudPhoneStart> {
        started = true;
        return { phone, reused: false, token: { token: "", expiresAt: Date.now() + 3_600_000 }, minutes: { included: 100, used: 0, left: 100 }, apiBase: "", provider: "revyl" };
      },
    } as unknown as CloudProvider;
    const service = createCloudPhoneService({
      provider: async () => client,
      whyNoProvider: async () => null,
      fetch: (async () => new Response(null, { status: 204 })) as unknown as typeof fetch,
    });
    const start = async () => {
      await service.start({ approval: { chatSessionId: "chat-a" } } as Parameters<typeof service.start>[0]);
      checking = true;
    };
    return { service, phone, reads: () => reads, anyReads: () => anyReads, start };
  }

  it("with no live phone, a whole hour of checks answers no and reads nothing", async () => {
    vi.useFakeTimers();
    const { service, anyReads } = phoneService(["ready"]);
    const answers: boolean[] = [];
    for (let minute = 0; minute < 60; minute += 1) {
      answers.push(await service.keepsComputerAwake());
      await vi.advanceTimersByTimeAsync(MINUTE);
    }
    expect(answers.every((awake) => awake === false)).toBe(true);
    expect(anyReads()).toBe(0);
  });

  it.each([
    // [name, state reads after the start, minutes after ready of each check, the answers, the reads made]
    { name: "a ready phone holds it awake, read at most once a minute", answers: ["ready"], at: [0, 0.5, 1, 2], awake: [true, true, true, true], reads: 3 },
    { name: "an ended phone lets it sleep, and is never read again", answers: ["ended"], at: [0, 1, 2, 30], awake: [false, false, false, false], reads: 1 },
    { name: "a phone gone from the account lets it sleep, and is never read again", answers: ["gone"], at: [0, 1, 60], awake: [false, false, false], reads: 1 },
    { name: "a phone it can't read holds it only for the 5-minute unreadable grace", answers: ["unreadable"], at: [0, 3, 5.5, 10], awake: [true, true, false, false], reads: 4 },
    { name: "a phone that ends while held lets it sleep from then on", answers: ["ready", "ready", "ended"], at: [0, 1, 2, 3, 4], awake: [true, true, false, false, false], reads: 3 },
  ] as Array<{ name: string; answers: Answer[]; at: number[]; awake: boolean[]; reads: number }>)("$name", async ({ answers, at, awake, reads: expectedReads }) => {
    const { service, phone, reads, start } = phoneService(answers);
    await start();
    const seen: boolean[] = [];
    for (const minutes of at) seen.push(await service.keepsComputerAwake((phone.readyAt ?? 0) + minutes * MINUTE));
    expect(seen).toEqual(awake);
    expect(reads()).toBe(expectedReads);
  });

  it("re-checks the start approval gate when a held phone dies mid-command and retries on a fresh phone", async () => {
    let starts = 0;
    const phone: CloudPhoneStart["phone"] = { id: "phone-1", state: "ready", device: "iphone", readyAt: Date.now(), queueUntil: null, endReason: null, stopNotice: null, provider: "revyl" };
    const client = {
      account: "account-1",
      async phoneState(): Promise<CloudPhoneState> {
        return { access: "on", minutes: { included: 100, used: 0, left: 100 }, phone: starts > 0 ? phone : null, toolchains: [] };
      },
      async phoneStart(input?: { attach?: boolean }): Promise<CloudPhoneStart> {
        // The phone ended after the state read above: an attach gets no new one.
        if (input?.attach) throw new CloudProviderError("Your DAEX Cloud iPhone isn't running.", "phone_not_running", 409);
        starts += 1;
        return { phone: { ...phone, id: `phone-${starts}` }, reused: false, token: { token: "", expiresAt: Date.now() + 3_600_000 }, minutes: { included: 100, used: 0, left: 100 }, apiBase: "", provider: "revyl" };
      },
      async phoneCall(): Promise<{ status: number; type: string; body: Buffer }> {
        // Simulates the live phone vanishing mid-command (CloudPhoneGoneError → retry in withPhone).
        return { status: 409, type: "application/json", body: Buffer.from(JSON.stringify({ code: "phone_not_running" })) };
      },
    } as unknown as CloudProvider;
    const service = createCloudPhoneService({ provider: async () => client, whyNoProvider: async () => null, fetch: (async () => new Response(null, { status: 204 })) as unknown as typeof fetch });
    // First start succeeds without gate (e.g. person started it).
    await service.start({});
    expect(starts).toBe(1);

    // Agent runs a command that may start a phone: held phone dies (410), retry MUST consult gate and stop when declined.
    const gate = vi.fn(async ({ attach }: { attach?: boolean }) => attach ? null : Promise.reject(new Error("Start declined on retry")));
    await expect(service.withStartApproval(gate, () => service.control({ action: "appearance", value: "dark" }))).rejects.toThrow(/Start declined on retry/);
    expect(gate).toHaveBeenCalledTimes(1);
    // A command that only reads the phone never replaces the one that ended, whatever the state read still says, and asks nobody.
    await expect(service.withStartApproval(gate, () => service.look({}))).rejects.toMatchObject({ code: "phone_not_running", message: expect.stringContaining("No phone was started") });
    expect(starts).toBe(1);
  });

  it("retries once on a fresh phone when NoMac answers 'This phone is stopping' and marks phone_lacks expected", async () => {
    const { expectedErrorKind } = await import("../../../shared/expectedError");
    const { CloudPhoneError } = await import("./cloudPhoneDriver");
    expect(expectedErrorKind(new CloudPhoneError("missing ability", "phone_lacks"))).toBe("environment");

    let starts = 0;
    const phoneFor = (n: number): CloudPhoneStart["phone"] => ({
      id: `nomac-phone-${n}`, state: "ready", device: "iphone", readyAt: Date.now(), queueUntil: null, endReason: null, stopNotice: null, provider: "nomac",
    });
    const client = {
      account: "account-1",
      async phoneState(): Promise<CloudPhoneState> {
        return { access: "on", minutes: { included: 100, used: 0, left: 100 }, phone: starts > 0 ? phoneFor(starts) : null, toolchains: [] };
      },
      async phoneStart(input?: { attach?: boolean }): Promise<CloudPhoneStart> {
        const reused = input?.attach === true;
        if (!reused) starts += 1;
        const token = { token: `tok-${starts}`, expiresAt: Date.now() + 3_600_000 };
        return { phone: phoneFor(starts), reused, token, minutes: { included: 100, used: 0, left: 100 }, apiBase: "https://nomac.example/api/v1/simulator", provider: "nomac" };
      },
    } as unknown as CloudProvider;

    let toolCalls = 0;
    const fakeFetch = (async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith("/tools/app_control")) {
        toolCalls += 1;
        if (toolCalls === 1) {
          return new Response(JSON.stringify({ error: { code: "bad_request", message: "This phone is stopping" } }), { status: 400 });
        }
        return new Response(JSON.stringify({ result: { content: [{ type: "text", text: "Dark" }], isError: false } }), { status: 200 });
      }
      return new Response(JSON.stringify({ session: { state: "ready" } }), { status: 200 });
    }) as unknown as typeof fetch;

    const service = createCloudPhoneService({
      provider: async () => client,
      whyNoProvider: async () => null,
      fetch: fakeFetch,
    });
    await service.start({});
    const answer = await service.control({ action: "appearance", value: "dark" });
    expect(answer.text).toContain("Dark");
    expect(starts).toBe(2);
    expect(toolCalls).toBe(2);

    // Once a command is accepted and returns a job_id, "This phone is stopping" during job_status
    // must NOT replay the accepted command on a fresh phone (#27).
    let jobCalls = 0;
    let controlCalls = 0;
    const jobFetch = (async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith("/tools/app_control")) {
        controlCalls += 1;
        return new Response(JSON.stringify({
          result: { content: [{ type: "text", text: "Next: job_status {job_id: \"job-1\"}" }], isError: false },
        }), { status: 200 });
      }
      if (url.endsWith("/tools/job_status")) {
        jobCalls += 1;
        return new Response(JSON.stringify({ error: { code: "bad_request", message: "This phone is stopping" } }), { status: 400 });
      }
      return new Response(JSON.stringify({ session: { state: "ready" } }), { status: 200 });
    }) as unknown as typeof fetch;

    const jobService = createCloudPhoneService({
      provider: async () => client,
      whyNoProvider: async () => null,
      fetch: jobFetch,
    });
    await expect(jobService.control({ action: "launch", app: "dev.example.App" })).rejects.toMatchObject({ code: "phone_ended" });
    expect(starts).toBe(2);
    expect(controlCalls).toBe(1);
    expect(jobCalls).toBe(1);
  });

  it("never starts a phone again behind a stop that cut a command short, and answers phone_stopped", async () => {
    let starts = 0;
    let live = false;
    const phone: CloudPhoneStart["phone"] = { id: "phone-1", state: "ready", device: "iphone", readyAt: Date.now(), queueUntil: null, endReason: null, stopNotice: null, provider: "revyl" };
    let service!: ReturnType<typeof createCloudPhoneService>;
    const client = {
      account: "account-1",
      async phoneState(): Promise<CloudPhoneState> {
        return { access: "on", minutes: { included: 100, used: 0, left: 100 }, phone: live ? phone : null, toolchains: [] };
      },
      async phoneStart(): Promise<CloudPhoneStart> {
        starts += 1;
        live = true;
        return { phone: { ...phone, id: `phone-${starts}` }, reused: false, token: { token: "", expiresAt: Date.now() + 3_600_000 }, minutes: { included: 100, used: 0, left: 100 }, apiBase: "", provider: "revyl" };
      },
      async phoneStop() {
        live = false;
        return { stopped: true };
      },
      async phoneCall(): Promise<{ status: number; type: string; body: Buffer }> {
        // The person presses Stop while the command runs; the phone's call then fails as gone.
        await service.stop({});
        return { status: 409, type: "application/json", body: Buffer.from(JSON.stringify({ code: "phone_not_running" })) };
      },
    } as unknown as CloudProvider;
    service = createCloudPhoneService({
      provider: async () => client,
      whyNoProvider: async () => null,
      fetch: (async () => new Response(null, { status: 204 })) as unknown as typeof fetch,
    });
    await service.start({});
    const gate = vi.fn(async () => null);
    await expect(service.withStartApproval(gate, () => service.look({}))).rejects.toMatchObject({ code: "phone_stopped" });
    expect(gate).not.toHaveBeenCalled();
    expect(starts).toBe(1);
  });
});

describe("ADE Cloud iPhone: an agent's phone stops after its turn", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** A phone the chat `chat-1` started, with the provider's stop and view counted. */
  async function agentPhone(options: { personAt?: number } = {}) {
    let live = false;
    const stops: number[] = [];
    const phone: CloudPhoneStart["phone"] = { id: "phone-1", state: "ready", device: "iphone", readyAt: Date.now(), queueUntil: null, endReason: null, stopNotice: null, provider: "revyl" };
    // What the account's phone says once a person opened it through another computer.
    const statePhone = options.personAt === undefined ? phone : { ...phone, personAt: options.personAt };
    const client = {
      account: "account-1",
      async phoneState(): Promise<CloudPhoneState> {
        return { access: "on", minutes: { included: 100, used: 0, left: 100 }, phone: live ? statePhone : null, toolchains: [] };
      },
      async phoneStart(): Promise<CloudPhoneStart> {
        live = true;
        return { phone, reused: false, token: { token: "", expiresAt: Date.now() + 3_600_000 }, minutes: { included: 100, used: 0, left: 100 }, apiBase: "", provider: "revyl" };
      },
      async phoneStop(input?: { phoneId?: string }) {
        if (input?.phoneId && input.phoneId !== phone.id) return { stopped: false };
        stops.push(Date.now());
        live = false;
        return { stopped: true };
      },
      async phoneView() {
        return { url: "https://example.invalid/view", expiresAt: Date.now() + 3_600_000 };
      },
    } as unknown as CloudProvider;
    const service = createCloudPhoneService({
      provider: async () => client,
      whyNoProvider: async () => null,
      fetch: (async () => new Response(null, { status: 204 })) as unknown as typeof fetch,
    });
    await service.start({ approval: { by: "agent", chatSessionId: "chat-1" } } as unknown as Parameters<typeof service.start>[0]);
    return { service, stops };
  }

  it("stops it shortly after the turn ends when nobody opened its controls", async () => {
    const { service, stops } = await agentPhone();
    vi.useFakeTimers();
    service.agentTurnEnded("chat-1");
    await vi.advanceTimersByTimeAsync(31_000);
    expect(stops).toHaveLength(1);
  });

  it("keeps it for a turn that starts within the grace, for another chat's turn, and for a person at its controls", async () => {
    const chained = await agentPhone();
    vi.useFakeTimers();
    chained.service.agentTurnEnded("chat-1");
    await vi.advanceTimersByTimeAsync(10_000);
    chained.service.agentTurnStarted("chat-1");
    chained.service.agentTurnEnded("chat-2");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(chained.stops).toHaveLength(0);
    vi.useRealTimers();

    const watched = await agentPhone();
    await watched.service.view({ control: true });
    vi.useFakeTimers();
    watched.service.agentTurnEnded("chat-1");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(watched.stops).toHaveLength(0);
    vi.useRealTimers();

    // A person opened it through another computer: this brain never saw the
    // view, but the account's phone names a person, so it stays up.
    const elsewhere = await agentPhone({ personAt: Date.now() });
    vi.useFakeTimers();
    elsewhere.service.agentTurnEnded("chat-1");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(elsewhere.stops).toHaveLength(0);
    // And once known, a later turn's end does not even ask again.
    elsewhere.service.agentTurnEnded("chat-1");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(elsewhere.stops).toHaveLength(0);
  });
});

/**
 * Two chats share the account's phone, so two builds can reach it at the same
 * moment. A build left running untracked held the phone and the account's
 * build folder, and nothing could cancel it. At most one build runs per phone,
 * and every running build stays cancellable by a newer build or a stop.
 * NoMac is faked at its network boundary; each call answers when the test says.
 */
describe("ADE Cloud iPhone on NoMac: one build at a time per phone", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it("a second build waits for the first's job, cancels it, and only then runs; a stop cancels the second", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-nomac-driver-test-"));
    dirs.push(dir);
    const file = path.join(dir, "project.tar.gz");
    fs.writeFileSync(file, "packed");

    const events: string[] = [];
    // A build request that went out while an earlier build's job still ran.
    let overlaps = 0;
    const runAnswers: Array<(job: string) => void> = [];
    const cancelledJobs = new Set<string>();
    const statusWaiters = new Map<string, () => void>();
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    const toolText = (text: string) => json({ result: { content: [{ type: "text", text }] } });

    const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "PUT") return new Response(null, { status: 200 });
      const route = url.split("/sessions/phone-1")[1] ?? "";
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
      if (route === "/sync/upload") return json({ upload_url: "https://upload.example/put" });
      if (route === "/sync/fetch") return json({ state: "done", root: "/work/demo" });
      if (route === "/tools/app_run") {
        if (runAnswers.length > cancelledJobs.size) overlaps += 1;
        events.push("app_run");
        const job = await new Promise<string>((resolve) => runAnswers.push(resolve));
        return toolText(`Building.\nNext: job_status {job_id: "${job}"}`);
      }
      if (route === "/tools/job_status") {
        const job = String(body.job_id);
        // A running job's status waits (NoMac holds it up to 40 s) until the job is cancelled.
        if (!cancelledJobs.has(job)) await new Promise<void>((resolve) => statusWaiters.set(job, resolve));
        return toolText(`Job ${job} cancelled.`);
      }
      if (route === "/tools/job_cancel") {
        const job = String(body.job_id);
        events.push(`cancel ${job}`);
        cancelledJobs.add(job);
        statusWaiters.get(job)?.();
        return toolText("Cancelled.");
      }
      throw new Error(`unexpected call ${init?.method ?? "GET"} ${route}`);
    }) as typeof fetch;

    const driver = createNomacDriver({ fetcher, touched: () => undefined, client: async () => { throw new Error("unused"); } });
    const phone: CloudPhoneHeld = {
      phoneId: "phone-1",
      provider: "nomac",
      token: "token",
      apiBase: "https://nomac.example/api/v1/simulator",
      renewBy: Date.now() + 3_600_000,
      device: "iphone",
      minutes: { included: 100, used: 0, left: 100 },
      checkedAt: Date.now(),
      account: "account-1",
      points: null,
    };
    const input = { project: { file, size: 6, sha256: "a".repeat(64) }, name: "demo" };
    const until = async (done: () => boolean) => {
      for (let turn = 0; turn < 1_000 && !done(); turn += 1) await new Promise((resolve) => setImmediate(resolve));
      expect(done()).toBe(true);
    };

    const settle = async () => {
      for (let turn = 0; turn < 200; turn += 1) await new Promise((resolve) => setImmediate(resolve));
    };

    // The first build's request is out (no job id yet) when a second build starts: the second waits.
    const first = driver.run(phone, input);
    const firstSettled = first.then(() => "answered", (error: { code?: string }) => error.code ?? "failed");
    await until(() => runAnswers.length === 1);
    const second = driver.run(phone, input);
    await settle();
    expect(events).toEqual(["app_run"]);

    // The first names its job: the second cancels it before its own request goes out.
    runAnswers[0]!("job-1");
    await until(() => runAnswers.length === 2);
    expect(events).toEqual(["app_run", "cancel job-1", "app_run"]);
    expect(await firstSettled).toBe("job_cancelled");

    // The second, the one build now running, is what a stop cancels.
    runAnswers[1]!("job-2");
    await until(() => statusWaiters.has("job-2"));
    expect(await driver.cancelRunningJob!(phone)).toBe(true);
    await expect(second).rejects.toMatchObject({ code: "job_cancelled" });
    expect(events).toEqual(["app_run", "cancel job-1", "app_run", "cancel job-2"]);
    expect(overlaps).toBe(0);
  });

  it("unpacks each app archive in its own folder and installs only that archive's bundle", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-nomac-install-test-"));
    dirs.push(dir);
    const file = path.join(dir, "app.tar.gz");
    fs.writeFileSync(file, "packed");
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    const fetched: string[] = [];
    const installedPaths: unknown[] = [];
    let installs = 0;
    let answerFetch = (folder: string): { root: string; app: string; state?: string } => ({ root: `/work/${folder}`, app: `/work/${folder}/Demo.app` });
    let installedText = "Installed com.example.demo.";
    const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === "PUT") return new Response(null, { status: 200 });
      const route = String(input).split("/sessions/phone-1")[1] ?? "";
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
      if (route === "/sync/upload") return json({ upload_url: "https://upload.example/put" });
      if (route === "/sync/fetch") {
        fetched.push(String(body.name));
        return json({ state: "done", ...answerFetch(String(body.name)) });
      }
      if (route === "/tools/app_control") {
        installs += 1;
        installedPaths.push(body.app);
        return json({ result: { content: [{ type: "text", text: installedText }] } });
      }
      throw new Error(`unexpected call ${init?.method ?? "GET"} ${route}`);
    }) as typeof fetch;
    const driver = createNomacDriver({ fetcher, touched: () => undefined, client: async () => { throw new Error("unused"); } });
    const phone: CloudPhoneHeld = {
      phoneId: "phone-1", provider: "nomac", token: "token", apiBase: "https://nomac.example/api/v1/simulator",
      renewBy: Date.now() + 3_600_000, device: "iphone", minutes: { included: 100, used: 0, left: 100 }, checkedAt: Date.now(), account: "account-1", points: null,
    };
    // Each pack's archive differs (gzip stamps its time); the app's contents name its folder.
    let packs = 0;
    const appOf = (contents: string) => ({
      pack: async () => ({ file, size: 6, sha256: (packs += 1).toString(16).padStart(64, "0") }),
      packZip: async () => { throw new Error("unused"); },
      digest: async () => contents,
      packedDigest: async () => null,
      packedTarDigest: async () => contents,
      bundleName: "Demo.app",
      bundleId: "com.example.demo",
    });

    // Two builds never share a folder, so one's leftovers can't be the other's install; the same app packed
    // again goes back into its own folder rather than a new copy.
    expect((await driver.install(phone, { app: appOf("a".repeat(64)) })).bundleId).toBe("com.example.demo");
    await driver.install(phone, { app: appOf("b".repeat(64)) });
    await driver.install(phone, { app: appOf("a".repeat(64)) });
    // An app rebuilt between its lookup and its pack never unpacks into the folder its old contents name.
    await driver.install(phone, { app: { ...appOf("a".repeat(64)), packedTarDigest: async () => "b".repeat(64) } });
    expect(fetched).toEqual([`app-${"a".repeat(32)}`, `app-${"b".repeat(32)}`, `app-${"a".repeat(32)}`, `app-${"0".repeat(32)}`]);
    expect(installs).toBe(4);
    // A call stopped after its pack (an Expo preview closed while its contents were read) sends nothing.
    const stop = new Error("stopped");
    await expect(driver.install(phone, { app: { ...appOf("8".repeat(64)), stillWanted: () => { throw stop; } } })).rejects.toBe(stop);
    expect(fetched).toHaveLength(4);
    expect(installs).toBe(4);

    // A relative answer under this archive's folder is the same bundle; an id with "bundle" inside a word is still its id.
    answerFetch = (folder) => ({ root: `/work/${folder}`, app: "Demo.app" });
    installedText = "Installed com.bundlekit.demo.ios (com.bundlekit.demo.ios).";
    await driver.install(phone, { app: { ...appOf("e".repeat(64)), bundleId: "com.bundlekit.demo.ios" } });
    expect(installs).toBe(5);
    // A version in parentheses is not a bundle id.
    installedText = "Installed com.example.demo (v1.2.3).";
    await driver.install(phone, { app: appOf("f".repeat(64)) });
    expect(installs).toBe(6);
    // An id ending in `.app` is still an id: another app's is a failure, never hidden as a file name.
    installedText = "Installed com.example.app.";
    await expect(driver.install(phone, { app: appOf("9".repeat(64)) })).rejects.toMatchObject({ code: "fetch_failed" });
    expect(installs).toBe(7);
    installedText = "Installed com.example.demo.";

    // NoMac's live answers: `upload_<first 32 hex of sha-256(name)>`, absolute or workspace-relative.
    const uploadFolder = (folder: string) => `upload_${createHash("sha256").update(folder).digest("hex").slice(0, 32)}`;
    const shapes = [
      (folder: string) => ({ root: `/Volumes/nmw-x/src/${uploadFolder(folder)}`, app: `/Volumes/nmw-x/src/${uploadFolder(folder)}/Demo.app` }),
      (folder: string) => ({ root: `/Volumes/nmw-x/src/${uploadFolder(folder)}`, app: "./Demo.app" }),
      (folder: string) => ({ root: `/Volumes/nmw-x/src/${uploadFolder(folder)}/`, app: `/Volumes/nmw-x/src/${uploadFolder(folder)}/./Demo.app/` }),
      (folder: string) => ({ root: uploadFolder(folder), app: `${uploadFolder(folder)}/Demo.app` }),
      (folder: string) => ({ root: uploadFolder(folder), app: "Demo.app" }),
    ];
    installedPaths.length = 0;
    for (const shape of shapes) {
      answerFetch = shape;
      await driver.install(phone, { app: appOf("7".repeat(64)) });
    }
    const live = `/Volumes/nmw-x/src/${uploadFolder(`app-${"7".repeat(32)}`)}/Demo.app`;
    const liveRel = `${uploadFolder(`app-${"7".repeat(32)}`)}/Demo.app`;
    expect(installedPaths).toEqual([live, live, live, liveRel, liveRel]);
    expect(installs).toBe(12);

    // Out-of-folder, traversal, mismatched-root, or wrong-bundle answers are never installed.
    for (const answer of [
      () => ({ root: "/work/app", app: "/work/app/Demo.app" }),
      () => ({ root: "/work/app", app: "Demo.app" }),
      (folder: string) => ({ root: `/work/${folder}`, app: `/work/${folder}/../app/Demo.app` }),
      (folder: string) => ({ root: `/work/${folder}`, app: `/work/${folder}/Old.app` }),
      () => ({ root: `/src/${uploadFolder(`app-${"b".repeat(32)}`)}`, app: "Demo.app" }),
      (folder: string) => ({ root: `/src/${uploadFolder(folder)}`, app: `/src/${uploadFolder(folder)}/../${uploadFolder("app")}/Demo.app` }),
      (folder: string) => ({ root: `/src/${uploadFolder(folder)}`, app: `..\\${uploadFolder(folder)}\\Demo.app` }),
      (folder: string) => ({ root: `/src/${uploadFolder(folder)}`, app: `/old/${uploadFolder(folder)}/Demo.app` }),
      (folder: string) => ({ root: `/src/${uploadFolder(folder)}`, app: `/src/${uploadFolder(folder)}/Old.app` }),
      (folder: string) => ({ root: "", app: `/old/${uploadFolder(folder)}/Demo.app` }),
      (folder: string) => ({ root: `src/${uploadFolder(folder)}`, app: "Demo.app" }),
      (folder: string) => ({ root: uploadFolder(folder), app: `/${uploadFolder(folder)}/Demo.app` }),
      (folder: string) => ({ root: uploadFolder(folder), app: `other/Demo.app` }),
      (folder: string) => ({ root: `/src/${uploadFolder(folder)}`, app: `/src/${uploadFolder(folder)}\\Demo.app` }),
      (folder: string) => ({ root: `/src/${uploadFolder(folder)}`, app: `/src/${uploadFolder(folder)}/backup/Demo.app` }),
      (folder: string) => ({ state: "cancelled", root: `/src/${uploadFolder(folder)}`, app: `/src/${uploadFolder(folder)}/Demo.app` }),
    ]) {
      answerFetch = answer;
      await expect(driver.install(phone, { app: appOf("c".repeat(64)) })).rejects.toMatchObject({ code: "fetch_failed" });
    }
    expect(installs).toBe(12);

    // The phone installing another bundle id than the app's own is a failure, not a success.
    answerFetch = (folder) => ({ root: `/work/${folder}`, app: `/work/${folder}/Demo.app` });
    installedText = "Installed com.example.stale.";
    await expect(driver.install(phone, { app: appOf("d".repeat(64)) })).rejects.toMatchObject({ code: "fetch_failed" });
  });

  it("enforces v0.19.4 job_status terminal-stop discipline and never re-polls a finished job", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-nomac-term-"));
    const file = path.join(dir, "app.tar.gz");
    fs.writeFileSync(file, "source");
    let [jobStatusCalls, runs, busy] = [0, 0, false];

    const fetcher = (async (input: string | URL, init?: RequestInit) => {
      if (busy) return Response.json({ error: { code: "phone_busy" } }, { status: 429 });
      const url = String(input);
      if (url.endsWith("/sync/upload")) return Response.json({ upload_url: "https://upload.example/put", archive: "arch" });
      if (url === "https://upload.example/put") return new Response("", { status: 200 });
      if (url.endsWith("/sync/fetch")) return Response.json({ root: "/workspace/demo" });
      if (url.endsWith("/tools/app_run")) {
        // The second build ends within its call: the job that its log names, far above, is an old one.
        if ((runs += 1) === 2) return Response.json({ result: { status: "ok", content: [{ type: "text", text: `Next: job_status {job_id: "job-old"}${"\nCompiling".repeat(7)}\nBuild succeeded.` }] } });
        return Response.json({ // `done` is the call's own end: the build it hands over still runs.
          state: "done", result: { content: [{ type: "text", text: "Started build.\nNext: job_status {job_id: \"job-term-1\"}" }], isError: false },
        });
      }
      if (url.endsWith("/tools/job_status")) {
        jobStatusCalls += 1;
        if (jobStatusCalls === 1) return Response.json({ result: { content: [{ type: "text", text: "Job failed: retry 1\nlog: Next: job_status {job_id: \"job-other\"}\nCall job_status again or job_cancel." }], isError: false } });
        if (jobStatusCalls === 2) {
          return Response.json({
            state: "done", result: { content: [{ type: "text", text: "Test ADE is still building and running the tests of ADE on iPhone 17 Pro after 35 s: job job-term-1.\nNext: job_status {job_id: \"job-term-1\"}; it waits up to 40 s for the result.\nlog: Next: job_status {job_id: \"job-other\"}" }], isError: false },
          });
        }
        // Third call returns done with an output that names "job_cancel" and, in its last lines, another job:
        // must STILL be recognized as terminal and NEVER polled a fourth time!
        return Response.json({
          state: "done", result: { status: "ok", content: [{ type: "text", text: "note: job_cancel helper\n1\n2\n3\n4\n5\n6\ntest log: Next: job_status {job_id: \"job-other\"}\nBuild succeeded and launched." }], isError: false },
        });
      }
      throw new Error(`unexpected call ${init?.method ?? "GET"} ${url}`);
    }) as typeof fetch;

    const driver = createNomacDriver({ fetcher, touched: () => undefined, client: async () => { throw new Error("unused"); } });
    const phone: CloudPhoneHeld = {
      phoneId: "phone-term",
      provider: "nomac",
      token: "token",
      apiBase: "https://nomac.example/api/v1/simulator",
      renewBy: Date.now() + 3_600_000,
      device: "iphone",
      minutes: { included: 100, used: 0, left: 100 },
      checkedAt: Date.now(),
      account: "account-1",
      points: null,
    };
    const answer = await driver.run(phone, { project: { file, size: 6, sha256: "b".repeat(64) }, name: "demo" });
    expect(answer.failed).toBe(false);
    expect(answer.text).toContain("Build succeeded");
    expect((await driver.run(phone, { project: { file, size: 6, sha256: "b".repeat(64) }, name: "demo" })).failed).toBe(false);
    expect([runs, jobStatusCalls]).toEqual([2, 3]);
    busy = true; // All its calls in use: it is on, which a status question and a keep-alive say at once.
    expect([await driver.read(phone), await driver.keepAlive(phone)]).toEqual([{ state: "ready", busy: true }, "alive"]);
    // Structured terminal states and error answers are always terminal.
    expect(isNomacJobStillRunning(
      { status: 200, body: { state: "failed", result: { content: [{ type: "text", text: "Call job_status again" }] } } },
      { text: "Call job_status again", failed: false, images: [], links: [], stopNotice: null },
    )).toBe(false);
    expect(isNomacJobStillRunning(
      { status: 200, body: { result: { content: [{ type: "text", text: "Job already finished." }] } } },
      { text: "Job already finished.", failed: false, images: [], links: [], stopNotice: null },
    )).toBe(false);
  });

  it("holds concurrent multi-slot phones independently and stops only the requested slot", async () => {
    let account = "account-1";
    const startedSlots: string[] = [];
    const stoppedSlots: string[] = [];
    const liveBySlot = new Map<string, string>();
    const client = {
      get account() { return account; },
      async phoneState(input?: { slot?: string }): Promise<CloudPhoneState> {
        const slot = input?.slot ?? "default";
        const id = liveBySlot.get(slot);
        const phone = id ? { id, state: "ready" as const, device: "iphone" as const, readyAt: Date.now(), queueUntil: null, endReason: null, stopNotice: null, provider: "nomac" as const, slot } : null;
        return { access: "on", minutes: { included: 100, used: 0, left: 100 }, phone, toolchains: [] };
      },
      async phoneStart(input: { slot?: string }): Promise<CloudPhoneStart> {
        const slot = input.slot ?? "default";
        startedSlots.push(slot);
        const id = `phone-${slot}`;
        liveBySlot.set(slot, id);
        return {
          phone: { id, state: "ready", device: "iphone", readyAt: Date.now(), queueUntil: null, endReason: null, stopNotice: null, provider: "nomac", slot },
          reused: false,
          token: { token: `tok-${slot}`, expiresAt: Date.now() + 3_600_000 },
          minutes: { included: 100, used: 0, left: 100 },
          apiBase: "https://nomac.example/api/v1/simulator",
        };
      },
      async phoneStop(input?: { slot?: string }): Promise<{ stopped: boolean }> {
        const slot = input?.slot ?? "default";
        stoppedSlots.push(slot);
        return { stopped: liveBySlot.delete(slot) };
      },
    } as unknown as CloudProvider;

    const lookedPhones: string[] = [];
    const service = createCloudPhoneService({
      provider: async () => client,
      whyNoProvider: async () => null,
      fetch: (async (input: string | URL) => {
        const url = String(input);
        const match = /\/sessions\/([^/]+)\/tools\/ui_look$/.exec(url);
        if (match) {
          lookedPhones.push(match[1]!);
          return Response.json({ result: { content: [{ type: "text", text: `screen:${match[1]}` }], isError: false } });
        }
        return Response.json({ session: { state: "ready" } });
      }) as typeof fetch,
    });

    // Off: a command that only reads or drives a phone is refused, and never starts a paid one.
    await expect(service.look({ slot: "b" })).rejects.toMatchObject({ code: "phone_not_running" });
    for (const control of [{ action: "launch", app: "dev.example.App" }, { action: "list_states" }, { action: "storekit", value: "status" }]) await expect(service.control(control)).rejects.toMatchObject({ code: "phone_not_running" });
    expect(startedSlots).toEqual([]);
    await service.start({});
    await service.start({ slot: "b" });
    const a = await service.look({});
    const b = await service.look({ slot: "b" });
    expect(a.text).toContain("screen:phone-default");
    expect(b.text).toContain("screen:phone-b");
    expect(startedSlots).toEqual(["default", "b"]);

    // Stopping slot "b" leaves the default slot running and held.
    await service.stop({ slot: "b" });
    expect(stoppedSlots).toEqual(["b"]);
    const aAgain = await service.look({});
    expect(aAgain.text).toContain("screen:phone-default");
    expect(startedSlots).toEqual(["default", "b"]);
    expect(lookedPhones).toEqual(["phone-default", "phone-b", "phone-default"]);

    // The account changes at the gate, and the new one starts a phone: the old account's command never gets that phone.
    const gate = async () => { if (account === "account-1") { account = "account-2"; await service.start({ slot: "c" }); } return null; };
    await expect(service.withStartApproval(gate, () => service.control({ action: "appearance", value: "dark", slot: "c" }))).rejects.toMatchObject({ code: "no_account" });
    expect(startedSlots).toEqual(["default", "b", "c"]);
  });

  it.each([
    { scenario: "recovery", polls: 3, error: null },
    { scenario: "last call interval", polls: 1, error: null },
    { scenario: "failed stop during backoff", polls: 3, error: null, stopAt: 0 },
    { scenario: "failed stop while busy", polls: 3, error: null, stopAt: 1_000 },
    { scenario: "failed stop during call readback", polls: 3, error: null, stopAt: 2_000 },
    { scenario: "exhaustion", polls: 4, error: "outcome_unknown" },
    { scenario: "other 503", polls: 1, error: "service_unavailable" },
    { scenario: "stop during backoff", polls: 1, error: "job_cancelled" },
  ])("keeps the accepted test job and its status key through $scenario", async ({ scenario, polls, error, stopAt }) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-nomac-status-"));
    dirs.push(dir);
    const file = path.join(dir, "project.tar.gz");
    fs.writeFileSync(file, "packed");
    const phone: CloudPhoneHeld = {
      phoneId: "phone-1", provider: "nomac", token: "token", apiBase: "https://nomac.example",
      renewBy: Date.now() + 3_600_000, device: "iphone", checkedAt: Date.now(), account: "account-1",
      minutes: { included: 100, used: 0, left: 100 }, points: null,
    };
    const keys: Array<string | null> = [];
    const cancel = Promise.withResolvers<Response>();
    let deadline = 0;
    let readbacks = 0;
    const warnings: string[] = [];
    const reply = (text: string) => Response.json({ result: { content: [{ type: "text", text }] } });
    const accepted = () => reply('Next: job_status {job_id: "job-1"}');
    let submissions = 0;
    let cancels = 0;
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/sync/upload")) return Response.json({ upload_url: "https://upload.example/put" });
      if (url === "https://upload.example/put") return new Response(null);
      if (url.endsWith("/sync/fetch")) return Response.json({ state: "done", root: "/work/demo" });
      if (url.endsWith("/tools/tests_run")) {
        submissions += 1;
        if (scenario !== "last call interval") return accepted();
        deadline = Date.now() + 15 * 60_000;
        vi.setSystemTime(deadline - 400);
        return Response.json({ state: "running", id: "initial" });
      }
      if (url.endsWith("/tools/job_cancel")) {
        cancels += 1;
        return stopAt == null ? reply("Cancelled.") : cancel.promise;
      }
      if (url.endsWith("/calls/initial")) {
        expect(Date.now()).toBe(deadline);
        return accepted();
      }
      if (url.endsWith("/calls/call-1")) {
        readbacks += 1;
        return reply("All tests passed.");
      }
      if (!url.endsWith("/tools/job_status")) throw new Error(`Unexpected call ${url}`);
      expect(JSON.parse(String(init?.body))).toEqual({ job_id: "job-1" });
      keys.push(new Headers(init?.headers).get("idempotency-key"));
      if (scenario === "last call interval") return reply("All tests passed.");
      if (!error && keys.length === 2) return Response.json({ error: "phone_busy" }, { status: 429 });
      if (!error && keys.length === 3) return Response.json({ state: "running", id: "call-1" }, { status: 202 });
      const code = scenario === "other 503" ? "service_unavailable" : "outcome_unknown";
      return Response.json({ error: { code } }, { status: 503 });
    };
    const driver = createNomacDriver({
      fetcher, touched: () => undefined, client: async () => { throw new Error("unused"); },
      logger: { warn: (event) => warnings.push(event) },
    });
    vi.useFakeTimers();
    try {
      const result = driver.test!(phone, { project: { file, size: 6, sha256: "a".repeat(64) }, name: "demo" })
        .catch((failure: unknown) => failure);
      await vi.advanceTimersByTimeAsync(stopAt ?? 0);
      if (stopAt != null) {
        const stopping = driver.cancelRunningJob!(phone);
        await vi.advanceTimersByTimeAsync(1_000);
        expect([keys.length, readbacks]).toEqual([1 + stopAt / 1_000, 0]);
        cancel.resolve(new Response(null, { status: 503 }));
        expect(await stopping).toBe(false);
      }
      if (error === "job_cancelled") expect(await driver.cancelRunningJob!(phone)).toBe(true);
      await vi.advanceTimersByTimeAsync(10_000);
      if (error) expect(await result).toMatchObject({ name: "CloudPhoneError", code: error });
      else expect(await result).toMatchObject({ failed: false, text: "All tests passed." });
      expect([submissions, keys.length, cancels]).toEqual([1, polls, error || stopAt != null ? 1 : 0]);
      expect(keys[0]).toBeTruthy();
      expect(new Set(keys).size).toBe(1);
      if (error === "outcome_unknown") expect(warnings).toEqual(expect.arrayContaining(["cloud_phone.call_failed", "cloud_phone.job_abandoned"]));
    } finally {
      vi.useRealTimers();
    }
  });

  it("never replays a NoMac command on job_status 404 and marks failed terminal jobs as failed", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-nomac-job-term-"));
    dirs.push(dir);
    const file = path.join(dir, "proj.tar.gz");
    fs.writeFileSync(file, "tarbuf");
    let appRunCalls = 0;

    const fetcher = (async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith("/sync/upload")) return Response.json({ upload_url: "https://uploads.example/u1", archive: { sha256: "b".repeat(64) } });
      if (url === "https://uploads.example/u1") return new Response(null, { status: 200 });
      if (url.endsWith("/sync/fetch")) return Response.json({ state: "done", root: "/workspace/demo" });
      if (url.endsWith("/tools/app_run")) {
        appRunCalls += 1;
        return Response.json({ result: { content: [{ type: "text", text: 'Next: job_status {job_id: "job-404"}' }] } });
      }
      if (url.endsWith("/tools/job_status")) {
        return Response.json({ error: { code: "not_found", message: "Job not found" } }, { status: 404 });
      }
      return Response.json({ ok: true });
    }) as typeof fetch;

    const driver = createNomacDriver({ fetcher, touched: () => undefined, client: async () => { throw new Error("unused"); } });
    const phone: CloudPhoneHeld = {
      phoneId: "phone-no-replay",
      provider: "nomac",
      token: "token",
      apiBase: "https://nomac.example/api/v1/simulator",
      renewBy: Date.now() + 3_600_000,
      device: "iphone",
      minutes: { included: 100, used: 0, left: 100 },
      checkedAt: Date.now(),
      account: "account-1",
      points: null,
    };

    // 404 on job_status must throw a non-replayable CloudPhoneError (never CloudPhoneGoneError).
    await expect(driver.run(phone, { project: { file, size: 6, sha256: "b".repeat(64) }, name: "demo" }))
      .rejects.toMatchObject({ name: "CloudPhoneError", code: "not_found" });
    expect(appRunCalls).toBe(1);

    // Structured terminal failure state without result.isError must still produce failed: true.
    const failedFetcher = (async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith("/sync/upload")) return Response.json({ upload_url: "https://uploads.example/u2", archive: { sha256: "b".repeat(64) } });
      if (url === "https://uploads.example/u2") return new Response(null, { status: 200 });
      if (url.endsWith("/sync/fetch")) return Response.json({ state: "done", root: "/workspace/demo" });
      if (url.endsWith("/tools/app_run")) {
        return Response.json({ result: { content: [{ type: "text", text: 'Next: job_status {job_id: "job-fail"}' }] } });
      }
      if (url.endsWith("/tools/job_status")) {
        return Response.json({ state: "failed", result: { content: [{ type: "text", text: "Compile failed" }] } });
      }
      return Response.json({ ok: true });
    }) as typeof fetch;
    const failDriver = createNomacDriver({ fetcher: failedFetcher, touched: () => undefined, client: async () => { throw new Error("unused"); } });
    const failAnswer = await failDriver.run(phone, { project: { file, size: 6, sha256: "b".repeat(64) }, name: "demo" });
    expect(failAnswer.failed).toBe(true);
  });

  it("pages Unicode manifest entries by UTF-8 bytes within the configured request limit", () => {
    const entries = Array.from({ length: 950 }, (_, i) => ({
      path: `アプリ/画面/コンポーネント_${i}_日本語ファイル名.swift`,
      size: 1234,
      mtime_ms: 1_700_000_000_000,
      sha256: "a".repeat(64),
      kind: "file" as const,
    }));
    const pages = pageManifestEntries(entries, 192 * 1024);
    expect(pages.length).toBeGreaterThan(1);
    for (const page of pages) {
      const encoded = Buffer.byteLength(JSON.stringify({ op: "manifest", sync: "daex-0123456789abcdef", project: "prj_1234", page: 0, pages: pages.length, entries: page }), "utf8");
      expect(encoded).toBeLessThanOrEqual(192 * 1024);
    }
  });

  it("rejects StoreKit symlinks, malformed async install 202s, and invalid accessibility audit payloads on Revyl", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-revyl-hardening-"));
    dirs.push(dir);
    const secretFile = path.join(dir, "secret.txt");
    fs.writeFileSync(secretFile, "super-secret");
    const workspace = path.join(dir, "workspace");
    fs.mkdirSync(workspace, { recursive: true });
    const linkStorekit = path.join(workspace, "app.storekit");

    let callHandler: (req: CloudPhoneCallRequest) => { status: number; type: string | null; body: Buffer } = () => ({
      status: 200,
      type: "application/json",
      body: Buffer.from("{}"),
    });
    const driver = createRevylDriver({
      fetcher: (async () => new Response(null, { status: 200 })) as typeof fetch,
      touched: () => undefined,
      client: async () => ({
        account: "acct-1",
        phoneCall: async (req: CloudPhoneCallRequest) => callHandler(req),
      } as unknown as CloudProvider),
    });
    const phone: CloudPhoneHeld = {
      phoneId: "revyl-phone-1",
      provider: "revyl",
      renewBy: Date.now() + 3_600_000,
      device: "iphone",
      minutes: { included: 100, used: 0, left: 100 },
      checkedAt: Date.now(),
      account: "acct-1",
      points: null,
      slot: "slot-a",
    };

    // #3: Valid StoreKit file inside authorized root succeeds; symlink or outside path rejected before upload.
    const validStorekit = path.join(workspace, "Valid.storekit");
    fs.writeFileSync(validStorekit, JSON.stringify({ products: [] }));
    let uploadCalls = 0;
    callHandler = (req) => {
      uploadCalls += 1;
      if (req.action === "storekit.upload_url") {
        return {
          status: 200,
          type: "application/json",
          body: Buffer.from(JSON.stringify({
            upload_url: "https://upload.example/valid.storekit",
            file: { id: "22222222-2222-4222-8222-222222222222" },
          })),
        };
      }
      return { status: 200, type: "application/json", body: Buffer.from(JSON.stringify({ ok: true })) };
    };
    const skValid = await driver.control(phone, { action: "storekit", value: validStorekit, root: workspace });
    expect(skValid.failed).toBe(false);
    expect(uploadCalls).toBeGreaterThanOrEqual(2);

    uploadCalls = 0;
    const skOutside = await driver.control(phone, { action: "storekit", value: secretFile, root: workspace });
    expect(skOutside.failed).toBe(true);
    expect(uploadCalls).toBe(0);

    if (process.platform !== "win32") {
      fs.symlinkSync(secretFile, linkStorekit);
      const sk = await driver.control(phone, { action: "storekit", value: linkStorekit, root: workspace });
      expect(sk.failed).toBe(true);
      expect(sk.text).toMatch(/symbolic link/i);
      expect(uploadCalls).toBe(0);
    }

    // #20: Malformed 202 install_async (missing install_id) and failed body with bundle_id must report failure.
    for (const resp of [
      { status: 202, body: { status: "accepted" } },
      { status: 200, body: { status: "failed", bundle_id: "com.example.app", error: "install crashed" } },
    ]) {
      callHandler = () => ({
        status: resp.status,
        type: "application/json",
        body: Buffer.from(JSON.stringify(resp.body)),
      });
      const installed = await driver.installBuilt!(phone, { version: "11111111-1111-4111-8111-111111111111", seconds: 5 }, { launch: false });
      expect(installed.answer.failed).toBe(true);
    }

    // #26: Malformed JSON / success:false / missing status / missing findings / malformed finding item must fail a11yAudit.
    for (const payload of [
      "not-json",
      JSON.stringify({ success: false, error: "boom" }),
      JSON.stringify({}),
      JSON.stringify({ status: "audited" }),
      JSON.stringify({ status: "audited", findings: [null] }),
    ]) {
      callHandler = () => ({ status: 200, type: "application/json", body: Buffer.from(payload) });
      const audit = await driver.a11yAudit!(phone);
      expect(audit.failed).toBe(true);
    }
  });

  it("isolates projectWork per slot and reevaluates deferred turn-end shutdown when slot work finishes", async () => {
    try {
      const stoppedIds: string[] = [];
      const phonesBySlot = new Map<string, CloudPhoneStart["phone"]>([
        ["slot-a", { id: "phone-a", state: "ready", device: "iphone", readyAt: Date.now(), queueUntil: null, endReason: null, stopNotice: null, provider: "revyl", slot: "slot-a" }],
        ["slot-b", { id: "phone-b", state: "ready", device: "iphone", readyAt: Date.now(), queueUntil: null, endReason: null, stopNotice: null, provider: "revyl", slot: "slot-b" }],
      ]);
      const client = {
        account: "acct-slots",
        async phoneState(opts?: { slot?: string }): Promise<CloudPhoneState> {
          const phone = phonesBySlot.get(opts?.slot ?? "default") ?? null;
          return { access: "on", minutes: { included: 100, used: 0, left: 100 }, phone, toolchains: [{ xcode: "27.2", sdk: "iOS 27.2", buildsBeforePhone: true, lacks: [] }] };
        },
        async phoneStart(opts?: { slot?: string }): Promise<CloudPhoneStart> {
          const slot = opts?.slot ?? "default";
          const phone = phonesBySlot.get(slot)!;
          return { phone, reused: false, token: { token: "", expiresAt: Date.now() + 3_600_000 }, minutes: { included: 100, used: 0, left: 100 }, apiBase: "", provider: "revyl" };
        },
        async phoneStop(opts?: { phoneId?: string; slot?: string }) {
          if (opts?.phoneId) stoppedIds.push(opts.phoneId);
          if (opts?.slot) phonesBySlot.delete(opts.slot);
          return { stopped: true };
        },
        async phoneCall(): Promise<{ status: number; type: string; body: Buffer }> {
          return { status: 200, type: "application/json", body: Buffer.from(JSON.stringify({ ok: true })) };
        },
      } as unknown as CloudProvider;

      let finishSlotBWork!: () => void;
      const slotBWorkGate = new Promise<void>((resolve) => { finishSlotBWork = resolve; });
      let notifySlotBEntered!: () => void;
      const slotBEntered = new Promise<void>((resolve) => { notifySlotBEntered = resolve; });
      let notifyJoined!: () => void;
      const joined = new Promise<void>((resolve) => { notifyJoined = resolve; });

      const service = createCloudPhoneService({
        provider: async () => client,
        whyNoProvider: async () => null,
        fetch: (async () => new Response(JSON.stringify({ ok: true }), { status: 200 })) as typeof fetch,
        logger: { info: (event: string) => { if (event === "cloud_phone.same_work_joined") notifyJoined(); } },
      });

      await service.start({ slot: "slot-a", approval: { by: "agent", chatSessionId: "chat-same" } } as Parameters<typeof service.start>[0]);
      await service.start({ slot: "slot-b", approval: { by: "agent", chatSessionId: "chat-same" } } as Parameters<typeof service.start>[0]);

      // Hold slot-b inside withProjectWork via a launch call whose client.phoneCall waits on slotBWorkGate.
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-slot-work-"));
      dirs.push(dir);
      execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
      const proj = path.join(dir, "Demo.xcodeproj");
      fs.mkdirSync(proj, { recursive: true });
      fs.writeFileSync(path.join(proj, "project.pbxproj"), "// !$*UTF8*$!\n{}\n");
      const origCall = client.phoneCall!;
      let slotBCalls = 0;
      (client as unknown as { phoneCall: typeof origCall }).phoneCall = async (req) => {
        if (req.slot === "slot-b") {
          slotBCalls += 1;
          notifySlotBEntered();
          await slotBWorkGate;
          return { status: 400, type: "application/json", body: Buffer.from(JSON.stringify({ message: "done" })) };
        }
        return origCall(req);
      };

      let launchErr: unknown = null;
      const launchB = () => service.launch({ slot: "slot-b", root: dir, approval: { by: "agent", chatSessionId: "chat-same" } } as Parameters<typeof service.launch>[0]).catch((err) => {
        launchErr = err;
        notifySlotBEntered();
        return null;
      });
      const slotBLaunch = launchB();
      // Wait for real packing to reach phoneCall (which also verifies #22 passes req.slot === "slot-b").
      await slotBEntered;
      if (launchErr) throw launchErr;
      // The same launch again (its command was cut off, or run twice) waits for that one: nothing new is sent.
      const slotBAgain = launchB();
      await joined;
      expect(slotBCalls).toBe(1);

      // Now engage fake timers for deterministic turn-end shutdown checks.
      vi.useFakeTimers();

      // Same chat owns both slots: ending its turn starts slot-a's 30s timer and defers slot-b.
      // Finishing slot-b at 28s must NOT reset slot-a's existing countdown: slot-a stops at 30s, slot-b stops ~28s later.
      service.agentTurnEnded("chat-same");
      await vi.advanceTimersByTimeAsync(28_000);
      expect(stoppedIds).toEqual([]);
      finishSlotBWork();
      await slotBLaunch;
      await slotBAgain;
      expect(slotBCalls).toBe(1);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(stoppedIds).toEqual(["phone-a"]);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(stoppedIds).toEqual(["phone-a", "phone-b"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("Revyl control launch skips settledScreen hierarchy polling when skipSettle is true", async () => {
    const calledActions: string[] = [];
    const driver = createRevylDriver({
      fetcher: (async () => new Response(null, { status: 204 })) as typeof fetch,
      touched: () => {},
      client: async () => ({
        account: "acct",
        phoneCall: async (req: CloudPhoneCallRequest) => {
          calledActions.push(req.action);
          if (req.action === "proxy.launch") {
            return { status: 200, type: "application/json", body: Buffer.from(JSON.stringify({ success: true })) };
          }
          return { status: 200, type: "application/json", body: Buffer.from(JSON.stringify({ elements: [] })) };
        },
      }) as unknown as CloudProvider,
    });
    const phone: CloudPhoneHeld = {
      provider: "revyl",
      phoneId: "rev_1",
      renewBy: Date.now() + 60_000,
      device: "iphone",
      minutes: { included: 60, used: 0, left: 60 },
      checkedAt: Date.now(),
      account: "acct",
      points: null,
    };

    const answer = await driver.control(phone, { action: "launch", app: "host.exp.Exponent", args: ["--initialUrl", "exp://127.0.0.1:8081"], skipSettle: true });
    expect(answer.failed).toBe(false);
    expect(calledActions).toEqual(["proxy.launch"]);
  });

  it("per-slot isolation: stopping slot A does not abort slot B operations, and holders() reports every active slot", async () => {
    let releaseSlotAStop!: () => void;
    const slotAStopGate = new Promise<void>((resolve) => { releaseSlotAStop = resolve; });
    const phonesBySlot = new Map<string, CloudPhoneStart["phone"]>();
    const startTimes = new Map<string, number>();

    const client = {
      account: "acct-slot-iso",
      async phoneState(input?: { slot?: string }): Promise<CloudPhoneState> {
        const slot = input?.slot ?? "default";
        return {
          access: "on",
          minutes: { included: 100, used: 0, left: 100 },
          phone: phonesBySlot.get(slot) ?? null,
        };
      },
      async phoneStart(input?: { slot?: string; maxMinutes?: number }): Promise<CloudPhoneStart> {
        const slot = input?.slot ?? "default";
        if (input?.maxMinutes !== undefined) startTimes.set(slot, input.maxMinutes);
        const phone: CloudPhoneStart["phone"] = {
          id: `phone-${slot}`,
          state: "ready",
          device: "iphone",
          readyAt: Date.now(),
          queueUntil: null,
          endReason: null,
          stopNotice: null,
          provider: "revyl",
          slot,
          idleSeconds: 300,
        };
        phonesBySlot.set(slot, phone);
        return { phone, reused: false, token: { token: "", expiresAt: Date.now() + 3_600_000 }, minutes: { included: 100, used: 0, left: 100 }, apiBase: "", provider: "revyl" };
      },
      async phoneStop(input?: { slot?: string }) {
        const slot = input?.slot ?? "default";
        if (slot === "slot-a") await slotAStopGate;
        phonesBySlot.delete(slot);
        return { stopped: true };
      },
    } as unknown as CloudProvider;

    const service = createCloudPhoneService({
      provider: async () => client,
      whyNoProvider: async () => null,
      fetch: (async () => new Response(JSON.stringify({ ok: true }), { status: 200 })) as typeof fetch,
    });

    await service.withStartApproval(
      async () => ({ counted: () => {}, release: () => {}, maxMinutes: 12 }),
      () => service.start({ slot: "slot-a", approval: { by: "agent", chatSessionId: "chat-a" } } as Parameters<typeof service.start>[0]),
    );
    await service.start({ slot: "slot-b", approval: { by: "agent", chatSessionId: "chat-b" } } as Parameters<typeof service.start>[0]);

    // Spend-cap maxMinutes was forwarded to phoneStart on slot-a.
    expect(startTimes.get("slot-a")).toBe(12);
    // holders() returns both active slots, and holder(slot) scopes strictly.
    expect(service.holders().map((h) => [h.slot, h.chatSessionId]).sort()).toEqual([
      ["slot-a", "chat-a"],
      ["slot-b", "chat-b"],
    ]);
    expect(service.holder("slot-b")?.chatSessionId).toBe("chat-b");

    // Stopping slot-a (in-flight!) must NOT block or fail slot-b's expoPreview preflight with phone_stopped.
    const stoppingA = service.stop({ slot: "slot-a" });
    await expect(service.expoPreview({ slot: "slot-b", root: "/nonexistent-path-for-preflight" })).rejects.toMatchObject({ code: "bad_request" });
    // Meanwhile slot-a itself IS rejected with phone_stopped while stopping!
    await expect(service.expoPreview({ slot: "slot-a", root: os.tmpdir() })).rejects.toMatchObject({ code: "phone_stopped" });
    releaseSlotAStop();
    await stoppingA;
    service.dispose();
  });

  it("createLazyCloudPhoneApp avoids double-packing and removes temp .zip archives on cleanup", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-lazy-pack-"));
    dirs.push(dir);
    const zipFile = path.join(dir, "expo-go.zip");
    let tarCalls = 0;
    let zipCalls = 0;

    const lazy = createLazyCloudPhoneApp(path.join(dir, "ExpoGo.app"), {
      packAppImpl: async () => {
        tarCalls += 1;
        throw new Error("should not pack .tar.gz for Revyl");
      },
      packAppZipImpl: async () => {
        zipCalls += 1;
        fs.writeFileSync(zipFile, "zip-payload");
        return { file: zipFile, size: 11, sha256: "abc123" };
      },
      appDigestImpl: async () => "digest-expo-58",
    });

    // Revyl path reads digest and packs .zip only — never touches .tar.gz.
    expect(await lazy.app.digest()).toBe("digest-expo-58");
    const zipped = await lazy.app.packZip();
    expect(zipped.file).toBe(zipFile);
    expect(fs.existsSync(zipFile)).toBe(true);
    expect(await lazy.app.packedDigest()).toBe("digest-expo-58");
    expect(tarCalls).toBe(0);
    expect(zipCalls).toBe(1);

    await lazy.cleanup();
    expect(fs.existsSync(zipFile)).toBe(false);

    // A call stopped while it packed (an Expo preview closed mid-pack) goes no further, and the archive it
    // refused is still removed.
    const tarFile = path.join(dir, "expo-go.tar.gz");
    let wanted = true;
    const stopped = createLazyCloudPhoneApp(path.join(dir, "ExpoGo.app"), {
      stillWanted: () => {
        if (!wanted) throw new CloudPhoneError("The cloud iPhone tunnel stopped. Run the command again.", "phone_stopped");
      },
      packAppImpl: async () => {
        wanted = false;
        fs.writeFileSync(tarFile, "tar-payload");
        return { file: tarFile, size: 11, sha256: "def456" };
      },
    });
    await expect(stopped.app.pack()).rejects.toMatchObject({ code: "phone_stopped" });
    expect(fs.existsSync(tarFile)).toBe(true);
    await stopped.cleanup();
    expect(fs.existsSync(tarFile)).toBe(false);
  });

  it("cancels in-flight slot start on concurrent stop, rejects mismatched device on same slot, and respects allowAutoExtend", async () => {
    let releaseStart!: () => void;
    let markStartEntered!: () => void;
    let startGate = new Promise<void>((resolve) => { releaseStart = resolve; });
    let startEntered = new Promise<void>((resolve) => { markStartEntered = resolve; });
    const stoppedIds: string[] = [];
    const phonesBySlot = new Map<string, CloudPhoneStart["phone"]>();
    let extendCalls: Array<{ phoneId?: string; auto?: boolean }> = [];
    let guardCalls = 0;
    let allowExtend = false;
    let markGuardCalled!: () => void;
    let guardCalled = new Promise<void>((resolve) => { markGuardCalled = resolve; });
    let markExtendCalled!: () => void;
    const extendCalled = new Promise<void>((resolve) => { markExtendCalled = resolve; });

    const client = {
      account: "acct-race",
      async phoneState(input?: { slot?: string }): Promise<CloudPhoneState> {
        const slot = input?.slot ?? "default";
        return { access: "on", minutes: { included: 100, used: 0, left: 100 }, phone: phonesBySlot.get(slot) ?? null };
      },
      async phoneStart(input?: { slot?: string; device?: string }): Promise<CloudPhoneStart> {
        const slot = input?.slot ?? "default";
        if (slot === "slot-race" || slot === "slot-mismatch") {
          markStartEntered();
          await startGate;
        }
        // Start slot-ok / slot-allow near the 2-hour deadline so `maybeAutoExtend` actually invokes `allowAutoExtend`.
        const nearDeadline = slot === "slot-ok" || slot === "slot-allow";
        const phone: CloudPhoneStart["phone"] = {
          id: `phone-${slot}`,
          state: "ready",
          device: input?.device ?? "iphone",
          readyAt: nearDeadline ? Date.now() - 115 * 60_000 : Date.now(),
          queueUntil: null,
          endReason: null,
          stopNotice: null,
          provider: "revyl",
          slot,
          idleSeconds: 300,
        };
        phonesBySlot.set(slot, phone);
        return {
          phone,
          reused: false,
          token: { token: "", expiresAt: Date.now() + 3_600_000 },
          minutes: { included: 100, used: 0, left: 100 },
          apiBase: "",
          provider: "revyl",
        };
      },
      async phoneStop(input?: { phoneId?: string; slot?: string }) {
        if (input?.phoneId) stoppedIds.push(input.phoneId);
        if (input?.slot) phonesBySlot.delete(input.slot);
        return { stopped: true };
      },
      async phoneExtend(input?: { phoneId?: string; auto?: boolean }) {
        extendCalls.push({ phoneId: input?.phoneId, auto: input?.auto });
        markExtendCalled();
        return { phoneId: input?.phoneId ?? "phone-default", extendedMinutes: 60, maxEndAt: Date.now() + 7_200_000 };
      },
      async phoneCall() {
        return { status: 200, type: "application/json", body: Buffer.from(JSON.stringify({ elements: [] })) };
      },
    } as unknown as CloudProvider;

    const service = createCloudPhoneService({
      provider: async () => client,
      whyNoProvider: async () => null,
      allowAutoExtend: () => {
        guardCalls += 1;
        markGuardCalled();
        return allowExtend;
      },
    });

    // Race stop(slot-race) against an in-flight phoneStart: late-arriving phone must be stopped by exact ID.
    const starting = service.start({ slot: "slot-race", device: "iphone" });
    await startEntered;
    const stopPromise = service.stop({ slot: "slot-race" });
    releaseStart();
    await expect(starting).rejects.toMatchObject({ code: "phone_stopped" });
    await stopPromise;
    expect(stoppedIds).toContain("phone-slot-race");

    // Concurrent start on the same slot requesting a different device rejects with phone_running.
    startGate = new Promise<void>((resolve) => { releaseStart = resolve; });
    startEntered = new Promise<void>((resolve) => { markStartEntered = resolve; });
    const primary = service.start({ slot: "slot-mismatch", device: "iphone" });
    await startEntered;
    const mismatched = service.start({ slot: "slot-mismatch", device: "iphone-duo" });
    releaseStart();
    await primary;
    await expect(mismatched).rejects.toMatchObject({ code: "phone_running" });

    // Verify allowAutoExtend: false is actually reached near the deadline and suppresses phoneExtend.
    allowExtend = false;
    await service.start({ slot: "slot-ok", device: "iphone" });
    await service.look({ slot: "slot-ok" });
    await guardCalled;
    expect(guardCalls).toBe(1);
    expect(extendCalls).toEqual([]);

    // Control case: allowAutoExtend: true proceeds to call phoneExtend with auto: true.
    allowExtend = true;
    guardCalled = new Promise<void>((resolve) => { markGuardCalled = resolve; });
    await service.start({ slot: "slot-allow", device: "iphone" });
    await service.look({ slot: "slot-allow" });
    await extendCalled;
    expect(guardCalls).toBe(2);
    expect(extendCalls).toEqual([{ phoneId: "phone-slot-allow", auto: true }]);
    service.dispose();
  });
});
