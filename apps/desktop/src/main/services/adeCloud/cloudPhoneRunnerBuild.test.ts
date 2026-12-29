/**
 * A simulator build on a build runner uses credits before any phone exists:
 * nothing goes up before the person says yes, one yes covers the build and
 * the phone of the same command, and the status shows the build as it runs.
 * The account server and the approval card are faked at their boundaries.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudPhoneCallRequest, CloudPhoneStart, CloudPhoneState } from "../../../../../account-directory/src/cloud/contract";
import type { CloudProvider } from "./cloudProvider";
import type { AdeRuntime } from "../../../../../ade-cli/src/bootstrap";

const JOB = "44444444-4444-4444-8444-444444444444";
const fakes = vi.hoisted(() => ({ client: null as unknown, approve: null as unknown }));

vi.mock("./cloudAccess", async (original) => ({
  ...(await original<typeof import("./cloudAccess")>()),
  getCloudProvider: async () => fakes.client,
  cloudNoProviderSentence: async () => null,
}));
vi.mock("./cloudAgentActions", async (original) => ({
  ...(await original<typeof import("./cloudAgentActions")>()),
  buildCloudAgentActionsBundle: () => ({ actions: {}, approvePhoneStart: (args: unknown) => (fakes.approve as (value: unknown) => Promise<void>)(args) }),
}));

const { disposeCloudPhoneService, getAdeActionDomainServices } = await import("../adeActions/registry");
const { createCloudPhoneService } = await import("./cloudPhoneService");
const { CloudPhoneError } = await import("./cloudPhoneDriver");

describe("simulator builds on a build runner", () => {
  let root = "";
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-runner-build-"));
    fs.mkdirSync(path.join(root, "App.xcodeproj"), { recursive: true });
    fs.writeFileSync(path.join(root, "App.xcodeproj", "project.pbxproj"), "// !$*UTF8*$!\n{}\n");
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    fs.rmSync(root, { recursive: true, force: true });
  });

  /** An account whose builds run on runners. `onStatusRead` runs at each `build.status`, while the build is under way. */
  function accountServer(onStatusRead: (reads: number) => Promise<string> = async () => "success") {
    let live: CloudPhoneStart["phone"] | null = null;
    let reads = 0;
    const calls: CloudPhoneCallRequest[] = [];
    const starts: unknown[] = [];
    const json = (body: unknown) => ({ status: 200, type: "application/json", body: Buffer.from(JSON.stringify(body)) });
    const client = {
      account: "account-1",
      async phoneState(): Promise<CloudPhoneState> {
        return { access: "on", minutes: { included: 100, used: 0, left: 100 }, phone: live, toolchains: [{ xcode: "27.2", sdk: "iOS 27.2", buildsBeforePhone: true, lacks: [] }] };
      },
      async phoneStart(input: unknown): Promise<CloudPhoneStart> {
        starts.push(input);
        live = { id: "phone-1", state: "ready", device: "iphone", readyAt: Date.now(), queueUntil: null, endReason: null, stopNotice: null, provider: "revyl" };
        return { phone: live, reused: false, token: { token: "", expiresAt: Date.now() + 3_600_000 }, minutes: { included: 100, used: 0, left: 100 }, apiBase: "", provider: "revyl" };
      },
      async phoneStop() {
        const stopped = Boolean(live);
        live = null;
        return { stopped };
      },
      async phoneCall(input: CloudPhoneCallRequest) {
        calls.push(input);
        if (input.action === "build.upload_url") return json({ upload_url: "https://uploads.example/put", upload_fields: { key: "k" } });
        if (input.action === "build.start") return json({ build_job_id: JOB, ade_build_id: "build:claim-1" });
        if (input.action === "build.cancel") return json({ cancelled: true });
        if (input.action === "build.logs") return json({ events: [], has_more_before: false });
        if (input.action === "build.status") return json({ status: await onStatusRead(++reads), version_id: "version-1", steps: [{ index: 1, type: "run", status: "running" }] });
        return json({ success: true, bundle_id: "com.example.demo" });
      },
    } as unknown as CloudProvider;
    return { client, calls, starts, actions: () => calls.map(({ action }) => action) };
  }
  const uploads = (async () => new Response(null, { status: 204 })) as unknown as typeof fetch;

  /** The `cloud_phone` domain as an agent's call reaches it, with this answer to the approval card. */
  function agentPhone(client: CloudProvider, approve: () => Promise<void>) {
    fakes.client = client;
    fakes.approve = approve;
    vi.stubGlobal("fetch", uploads);
    const runtime = {
      projectRoot: root, db: null, logger: { debug() {}, info() {}, warn() {}, error() {} },
      agentChatService: { getPermissionCeiling: () => "full-auto", getSessionOrchestrationParentId: () => null },
    } as unknown as AdeRuntime;
    return getAdeActionDomainServices(runtime).cloud_phone as unknown as ReturnType<typeof createCloudPhoneService>;
  }
  const agentArgs = () => ({ root, approval: { by: "agent", chatSessionId: "chat-1" } }) as never;

  it("a No to an agent's build uploads nothing and starts nothing", async () => {
    const server = accountServer();
    const approve = vi.fn(async () => { throw new CloudPhoneError("No.", "declined"); });
    const phone = agentPhone(server.client, approve);
    try {
      await expect(phone.build(agentArgs())).rejects.toMatchObject({ code: "declined" });
      expect(approve).toHaveBeenCalledTimes(1);
      expect(server.actions()).toEqual([]);
    } finally {
      disposeCloudPhoneService();
    }
  });

  it("one yes covers a launch's build and its phone, but no later build, also while that phone runs", async () => {
    const server = accountServer();
    const approve = vi.fn(async (_args?: unknown) => undefined);
    const phone = agentPhone(server.client, approve);
    try {
      await phone.launch(agentArgs());
      expect(server.calls.find(({ action }) => action === "build.start")).toMatchObject({ buildCredits: true, chatId: "chat-1" });
      expect(server.starts).toHaveLength(1);
      expect(approve).toHaveBeenCalledTimes(1);

      // The next command's build is charged beside the phone that runs, so it asks again.
      fs.writeFileSync(path.join(root, "App.swift"), "let step = 2\n");
      await phone.build(agentArgs());
      expect(approve).toHaveBeenCalledTimes(2);
      expect(approve).toHaveBeenLastCalledWith(expect.objectContaining({ build: true }));

      // And with that phone gone.
      await phone.stop(agentArgs());
      fs.writeFileSync(path.join(root, "App.swift"), "let step = 3\n");
      await phone.build(agentArgs());
      expect(approve).toHaveBeenCalledTimes(3);
    } finally {
      disposeCloudPhoneService();
    }
  }, 30_000);

  it("a Stop before the build starts ends it: nothing goes up", async () => {
    const server = accountServer();
    const service = createCloudPhoneService({ provider: async () => server.client, whyNoProvider: async () => null, fetch: uploads });
    try {
      const building = service.build({ root });
      const stopping = service.stop({});
      await expect(building).rejects.toMatchObject({ code: "phone_stopped" });
      await stopping;
      expect(server.actions()).toEqual([]);
    } finally {
      service.dispose();
    }
  }, 30_000);

  it("shows the build in the status before any phone exists, says each change, and Stop cancels it", async () => {
    const seen: unknown[] = [];
    const service: ReturnType<typeof createCloudPhoneService> = createCloudPhoneService({
      provider: async () => server.client, whyNoProvider: async () => null, fetch: uploads,
    });
    const server = accountServer(async () => {
      seen.push(await service.getStatus({}));
      await expect(service.stop({})).resolves.toMatchObject({ stopped: true });
      return "running";
    });
    const events: Array<string | undefined> = [];
    const off = service.onStatusChanged((slot) => events.push(slot));
    try {
      await expect(service.build({ root })).rejects.toMatchObject({ code: "phone_stopped" });
      expect(seen[0]).toMatchObject({ phone: null, build: { id: "build:claim-1", tool: "app_run", line: "Building on the cloud Mac" } });
      expect(server.calls.find(({ action }) => action === "build.cancel")?.body).toEqual({ job: JOB });
      expect(server.starts).toEqual([]);
      expect((await service.getStatus({})).build ?? null).toBeNull();
      // The upload, the build, and its end.
      expect(events.length).toBeGreaterThanOrEqual(3);
    } finally {
      off();
      service.dispose();
    }
  }, 30_000);
});
