import * as capture from "../../../shared/sentry/capture";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, vi, afterEach } from "vitest";
import { EXPO_SKILLS_COMMIT, EXPO_FRAMEWORK_SKILLS } from "../expo/expoProjectSkills";
import { createTestDirectoryLink } from "../../../test/symlinks";
import {
  __testSetIosSimulatorHelperFactory,
  __testSetIosSimulatorProcessHooks,
  createIosSimulatorService,
  detectIosWebDiagnostics,
  IosSimulatorOwnedBySessionError,
  isEditableIosElement,
} from "./iosSimulatorService";
import type { SimHelperClient } from "./simHelperClient";
import { createAppleStreamRelayForService } from "./appleStreamRelayForService";
import {
  IOS_SIMULATOR_LANE_NOT_RESOLVED_CODE,
  IOS_SIMULATOR_OUT_PATH_OUTSIDE_ROOT_CODE,
  IOS_SIMULATOR_OWNED_BY_OTHER_SESSION_CODE,
} from "../../../shared/types/iosSimulator";
import type { IosSimulatorEventPayload } from "../../../shared/types";
import type { Logger } from "../logging/logger";

// Simulate the Apple helper on any OS. Temp roots still use the host's real
// path grammar even when a test sets process.platform to "darwin".
vi.mock("../shared/pathCompare", async (importOriginal) => {
  const real = await importOriginal<typeof import("../shared/pathCompare")>();
  const host = process.platform;
  return {
    ...real,
    isPathInside: (...[file, root, platform = host]: Parameters<typeof real.isPathInside>) =>
      real.isPathInside(file, root, platform),
  };
});

const noopLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

const simulatorDevicesJson = JSON.stringify({
  devices: {
    "com.apple.CoreSimulator.SimRuntime.iOS-26-3": [
      {
        name: "iPhone 17 Pro",
        udid: "device-1",
        state: "Booted",
        isAvailable: true,
        deviceTypeIdentifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro",
      },
      {
        name: "iPhone 17",
        udid: "device-2",
        state: "Shutdown",
        isAvailable: true,
        deviceTypeIdentifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-17",
      },
    ],
  },
});

function writeMinimalXcodeProject(
  projectRoot: string,
  projectName: string,
  options: { targetName?: string; productName?: string; schemeName?: string } = {},
): string {
  const targetName = options.targetName ?? projectName;
  const productName = options.productName ?? targetName;
  const targetId = "PROXTARGET00000000000001";
  const projectPath = path.join(projectRoot, `${projectName}.xcodeproj`);
  fs.mkdirSync(projectPath, { recursive: true });
  fs.writeFileSync(path.join(projectPath, "project.pbxproj"), `// !$*UTF8*$!
{
	objects = {
/* Begin PBXGroup section */
		PROXGROUP0000000000000001 /* Products */ = {
			isa = PBXGroup;
			name = Products;
		};
/* End PBXGroup section */
/* Begin PBXNativeTarget section */
		${targetId} /* ${targetName} */ = {
			isa = PBXNativeTarget;
			buildConfigurationList = PROXCONFIG00000000000001 /* Build configuration list for PBXNativeTarget "${targetName}" */;
			buildPhases = ();
			buildRules = ();
			dependencies = ();
			name = ${targetName};
			productName = ${productName};
			productReference = PROXPRODUCT0000000000001 /* ${productName}.app */;
			productType = "com.apple.product-type.application";
		};
		PROXTESTS000000000000001 /* ${targetName}Tests */ = {
			isa = PBXNativeTarget;
			name = ${targetName}Tests;
			productName = ${targetName}Tests;
			productType = "com.apple.product-type.bundle.unit-test";
		};
/* End PBXNativeTarget section */
	};
}
`);
  if (options.schemeName) {
    const schemeDir = path.join(projectPath, "xcshareddata", "xcschemes");
    fs.mkdirSync(schemeDir, { recursive: true });
    fs.writeFileSync(path.join(schemeDir, `${options.schemeName}.xcscheme`), `<?xml version="1.0" encoding="UTF-8"?>
<Scheme version="1.7">
  <BuildAction>
    <BuildActionEntries>
      <BuildActionEntry buildForTesting="YES" buildForRunning="YES" buildForProfiling="YES" buildForArchiving="YES" buildForAnalyzing="YES">
        <BuildableReference BuildableIdentifier="primary" BlueprintIdentifier="${targetId}" BuildableName="${productName}.app" BlueprintName="${targetName}" ReferencedContainer="container:${projectName}.xcodeproj">
        </BuildableReference>
      </BuildActionEntry>
    </BuildActionEntries>
  </BuildAction>
</Scheme>
`);
  }
  return projectPath;
}

/** A Mac whose only answer is its list of simulators. */
const deviceListRun = (devicesJson: string) => vi.fn(async (command: string, commandArgs: string[]) => ({
  stdout: command === "xcrun" && commandArgs.join(" ") === "simctl list devices available --json" ? devicesJson : "",
  stderr: "",
}));

/**
 * A fake vendored helper.
 *
 * The real one is a Swift binary that talks to CoreSimulator and needs a booted
 * simulator, so every service test that touches input, the accessibility tree
 * or the live view stands this up instead and asserts on the NDJSON commands it
 * received — which is the actual contract between ADE and the helper.
 */
function fakeSimHelper(overrides: {
  onSend?: (command: Record<string, unknown>) => Record<string, unknown> | Promise<Record<string, unknown>>;
  /** The live helper's pid, read on every call so a test can "restart" it. */
  pid?: () => number | null;
  /** The capabilities the `ready` line carried. Before `waitUntilReady` answers, there are none. */
  capabilities?: string[];
} = {}): { client: SimHelperClient; sent: Array<Record<string, unknown>>; emit: (event: { type: string } & Record<string, unknown>) => void } {
  const sent: Array<Record<string, unknown>> = [];
  const listeners = new Set<(event: { type: string } & Record<string, unknown>) => void>();
  let ready = false;
  const client: SimHelperClient = {
    binaryPath: "/tmp/ade-sim-helper",
    send: async (command) => {
      sent.push(command);
      if (overrides.onSend) return overrides.onSend(command);
      if (command.type === "capture-start") {
        return {
          type: "capture-started",
          udid: command.udid,
          url: "http://127.0.0.1:45301/ios-simulator-video",
          token: "a".repeat(64),
          pointWidth: 393,
          pointHeight: 852,
          pixelWidth: 1179,
          pixelHeight: 2556,
          scale: 3,
        };
      }
      if (command.type === "screenshot") {
        return { path: command.path, width: 1179, height: 2556 };
      }
      return {};
    },
    onEvent: (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    sendGesture: (gesture) => gesture((command) => client.send(command)),
    post: (command) => {
      sent.push(command);
      return true;
    },
    isReady: () => true,
    waitUntilReady: async () => {
      ready = true;
      return true;
    },
    ...(overrides.capabilities
      ? { hasCapability: (name: string) => ready && overrides.capabilities!.includes(name) }
      : {}),
    pid: overrides.pid ?? (() => 4321),
    protocolVersion: () => 1,
    refusedProtocol: () => null,
    exists: () => true,
    dispose: () => { listeners.clear(); },
  };
  return {
    client,
    sent,
    emit: (event) => { for (const listener of [...listeners]) listener(event); },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("iosSimulatorService single-owner lock contract", () => {
  it("can claim an active simulator drawer session for a lane without relaunching it", async () => {
    const platformSpy = vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    const events: IosSimulatorEventPayload[] = [];
    const runMock = vi.fn(async (command: string, commandArgs: string[]) => {
      if (command === "xcrun" && commandArgs.join(" ") === "simctl list devices available --json") {
        return { stdout: simulatorDevicesJson, stderr: "" };
      }
      if (command === "xcrun" && commandArgs[1] === "bootstatus") return { stdout: "", stderr: "" };
      if (command === "xcrun" && commandArgs[1] === "listapps") {
        return {
          stdout: `"com.example.app" = {\n  CFBundleDisplayName = "Example";\n};\n`,
          stderr: "",
        };
      }
      if (command === "xcrun" && commandArgs[1] === "launch") return { stdout: "com.example.app: 123\n", stderr: "" };
      return { stdout: "", stderr: "" };
    });
    const restoreHooks = __testSetIosSimulatorProcessHooks({
      run: runMock,
      commandExists: () => true,
    });
    const service = createIosSimulatorService({
      projectRoot: os.tmpdir(),
      logger: noopLogger,
      // Every lane here resolves to the same root: this test is about claiming,
      // not about build roots, but a named lane must always resolve to
      // something or the launch is rejected outright.
      resolveLaneWorktreePath: () => os.tmpdir(),
      onEvent: (payload) => events.push(payload),
    });

    try {
      await service.launch({
        bundleId: "com.example.app",
        build: false,
        laneId: "lane-old",
        chatSessionId: "chat-1",
      });

      const claimed = await service.claim({ laneId: "lane-1", chatSessionId: "chat-1" });

      expect(claimed.activeSession).toMatchObject({
        laneId: "lane-1",
        chatSessionId: "chat-1",
        bundleId: "com.example.app",
        claimedAt: expect.any(String),
      });
      expect(runMock.mock.calls.filter(([command, commandArgs]) => (
        command === "xcrun" && commandArgs[1] === "launch"
      ))).toHaveLength(1);
      expect(events.findLast((event) => event.type === "session-updated")).toMatchObject({
        session: {
          laneId: "lane-1",
          chatSessionId: "chat-1",
          claimedAt: expect.any(String),
        },
      });
    } finally {
      service.dispose();
      restoreHooks();
      platformSpy.mockRestore();
    }
  });

  // Claim rewrites `activeSession.chatSessionId`, so before this guard it was
  // the cheapest eviction path there is: a foreign chat ran
  // `ade ios-sim claim --lane <anything>` (the CLI defaults the chat id to its
  // own $ADE_CHAT_SESSION_ID), became the owner, and a plain `shutdown` was then
  // accepted — no --force, no impersonation, past every other ownership check.
  it("refuses a claim from another chat unless the caller says it means to take over", async () => {
    const platformSpy = vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    const runMock = vi.fn(async (command: string, commandArgs: string[]) => {
      if (command === "xcrun" && commandArgs.join(" ") === "simctl list devices available --json") {
        return { stdout: simulatorDevicesJson, stderr: "" };
      }
      if (command === "xcrun" && commandArgs[1] === "bootstatus") return { stdout: "", stderr: "" };
      if (command === "xcrun" && commandArgs[1] === "listapps") {
        return {
          stdout: `"com.example.app" = {\n  CFBundleDisplayName = "Example";\n};\n`,
          stderr: "",
        };
      }
      if (command === "xcrun" && commandArgs[1] === "launch") return { stdout: "com.example.app: 123\n", stderr: "" };
      return { stdout: "", stderr: "" };
    });
    const restoreHooks = __testSetIosSimulatorProcessHooks({
      run: runMock,
      commandExists: () => true,
    });
    const service = createIosSimulatorService({
      projectRoot: os.tmpdir(),
      logger: noopLogger,
      resolveLaneWorktreePath: () => os.tmpdir(),
      onEvent: () => {},
    });

    try {
      await service.launch({
        bundleId: "com.example.app",
        build: false,
        laneId: "lane-owner",
        chatSessionId: "chat-owner",
      });

      // Sessions are keyed by lane, so a thief naming the owner's lane hits the
      // guard. Naming a DIFFERENT lane used to be described here as "no longer
      // a theft at all: that lane has no session" — that was wrong, and the
      // test below is the one that proves it. The lane bucket is empty; the
      // SIMULATOR is not.
      await expect(service.claim({ laneId: "lane-owner", chatSessionId: "chat-thief" }))
        .rejects.toMatchObject({ code: IOS_SIMULATOR_OWNED_BY_OTHER_SESSION_CODE });
      expect((await service.getStatus({ laneId: "lane-owner" })).activeSession).toMatchObject({
        laneId: "lane-owner",
        chatSessionId: "chat-owner",
      });

      // Naming no chat id is not a takeover: it re-attributes the lane and
      // leaves the owning chat exactly where it was, so an agent tagging a
      // running session with its lane still works.
      const relabelled = await service.claim({ laneId: "lane-other", chatSessionId: "chat-owner" });
      expect(relabelled.activeSession).toMatchObject({
        laneId: "lane-other",
        chatSessionId: "chat-owner",
      });

      // Stated intent gets through, the same way it does for `shutdown`.
      const taken = await service.claim({ laneId: "lane-other", chatSessionId: "chat-thief", ignoreOwnership: true });
      expect(taken.activeSession).toMatchObject({ chatSessionId: "chat-thief" });
    } finally {
      service.dispose();
      restoreHooks();
      platformSpy.mockRestore();
    }
  });

  it("prevents another chat from launching an owned simulator without force", async () => {
    /*
     * Found by a test agent that was asked to try it.
     *
     * `shutdown` and `claim` refused it correctly. `launch` did not: the guard
     * reads `runtime.activeSession`, a runtime is per lane, so naming a lane
     * with no session found no owner and went on to drive the same physical
     * simulator — the running app's pid changed underneath its owner.
     *
     * Ownership belongs to the device. One Mac, one simulator, one holder.
     */
    const platformSpy = vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    const runMock = vi.fn(async (command: string, commandArgs: string[]) => {
      if (command === "xcrun" && commandArgs.join(" ") === "simctl list devices available --json") {
        return { stdout: simulatorDevicesJson, stderr: "" };
      }
      if (command === "xcrun" && commandArgs[1] === "bootstatus") return { stdout: "", stderr: "" };
      if (command === "xcrun" && commandArgs[1] === "listapps") {
        return {
          stdout: `"com.example.app" = {\n  CFBundleDisplayName = "Example";\n};\n`,
          stderr: "",
        };
      }
      if (command === "xcrun" && commandArgs[1] === "launch") return { stdout: "com.example.app: 123\n", stderr: "" };
      return { stdout: "", stderr: "" };
    });
    const restoreHooks = __testSetIosSimulatorProcessHooks({
      run: runMock,
      commandExists: () => true,
    });
    const service = createIosSimulatorService({
      projectRoot: os.tmpdir(),
      logger: noopLogger,
      resolveLaneWorktreePath: () => os.tmpdir(),
      onEvent: () => {},
    });

    try {
      const owned = await service.launch({
        bundleId: "com.example.app",
        build: false,
        laneId: "lane-owner",
        chatSessionId: "chat-owner",
      });
      const ownedUdid = (await service.getStatus({ laneId: "lane-owner" })).activeSession?.deviceUdid ?? null;
      expect(ownedUdid).toBeTruthy();
      void owned;

      await expect(service.launch({
        bundleId: "com.example.app",
        build: false,
        laneId: "lane-thief",
        chatSessionId: "chat-thief",
        deviceUdid: ownedUdid,
      })).rejects.toMatchObject({ code: IOS_SIMULATOR_OWNED_BY_OTHER_SESSION_CODE });

      // The owner still holds it, and nothing was half-taken.
      expect((await service.getStatus({ laneId: "lane-owner" })).activeSession).toMatchObject({
        chatSessionId: "chat-owner",
      });

      // Stated intent still gets through, as everywhere else.
      const forced = await service.launch({
        bundleId: "com.example.app",
        build: false,
        laneId: "lane-thief",
        chatSessionId: "chat-thief",
        deviceUdid: ownedUdid,
        force: true,
      });
      void forced;
      expect((await service.getStatus({ laneId: "lane-thief" })).activeSession).toMatchObject({
        chatSessionId: "chat-thief",
      });
    } finally {
      service.dispose();
      restoreHooks();
      platformSpy.mockRestore();
    }
  });
});

describe("iosSimulatorService shutdown contract", () => {
  it("shutdown emits session-released with previousSession=null when nothing is active and reports released=false", async () => {
    const platformSpy = vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    const events: Array<{ type: string }> = [];
    const service = createIosSimulatorService({
      projectRoot: os.tmpdir(),
      logger: noopLogger,
      onEvent: (payload) => {
        events.push(payload);
      },
    });
    try {
      const result = await service.shutdown();
      expect(result.released).toBe(false);
      expect(result.previousSession).toBeNull();
      expect(events.find((e) => e.type === "session-released")).toBeUndefined();
    } finally {
      service.dispose();
      platformSpy.mockRestore();
    }
  });

  it("refuses a shutdown from anyone but the owning chat unless forced", async () => {
    const platformSpy = vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    const projectRoot = fs.mkdtempSync(`${os.tmpdir()}/ade-ios-shutdown-owner-`);
    writeMinimalXcodeProject(projectRoot, "Prox");
    const { run } = simulatorRunMock();
    const restoreHooks = __testSetIosSimulatorProcessHooks({ run, commandExists: () => true });
    const service = createIosSimulatorService({ projectRoot, logger: noopLogger });
    const launchAsChatA = () => service.launch({
      projectRoot,
      build: true,
      chatSessionId: "chat-A",
      laneId: "lane-A",
      force: true,
    });

    try {
      await launchAsChatA();

      // Chat B running its own skill step (`ade ios-sim shutdown`) must not be
      // able to kill chat A's session mid-verification.
      const deniedOther = await service.shutdown({ chatSessionId: "chat-B" })
        .then(() => null, (error: unknown) => error as Error);
      expect(deniedOther).toBeInstanceOf(IosSimulatorOwnedBySessionError);
      expect(deniedOther?.message).toContain(IOS_SIMULATOR_OWNED_BY_OTHER_SESSION_CODE);
      expect(deniedOther?.message).toContain("chat-A");
      expect(deniedOther?.message).toContain("lane-A");
      // Refused before any teardown: the owner's session is untouched.
      expect((await service.getStatus()).activeSession).toMatchObject({ chatSessionId: "chat-A" });

      // An anonymous caller names no chat, so it cannot be the owner either.
      // Same rule `launch` applies, so the two commands agree.
      const deniedAnon = await service.shutdown()
        .then(() => null, (error: unknown) => error as Error);
      expect(deniedAnon).toBeInstanceOf(IosSimulatorOwnedBySessionError);
      expect((await service.getStatus()).activeSession).toMatchObject({ chatSessionId: "chat-A" });

      // The owner stops its own session without ceremony.
      expect(await service.shutdown({ chatSessionId: "chat-A" })).toMatchObject({ released: true });
      expect((await service.getStatus()).activeSession).toBeNull();

      // --force stays the documented escape hatch, for a named other chat...
      await launchAsChatA();
      expect(await service.shutdown({ chatSessionId: "chat-B", force: true })).toMatchObject({ released: true });
      expect((await service.getStatus()).activeSession).toBeNull();

      // ...and for an anonymous caller.
      await launchAsChatA();
      expect(await service.shutdown({ force: true })).toMatchObject({ released: true });
      expect((await service.getStatus()).activeSession).toBeNull();

      // `ignoreOwnership` is the lane-scoped drawer's intent: stop whatever this
      // lane is running, said in its own name. It steps around the guard without
      // asking for anything else `force` does, so a caller that only needs the
      // bypass no longer has to impersonate the owner to get it.
      await launchAsChatA();
      expect(await service.shutdown({ chatSessionId: "chat-B", ignoreOwnership: true }))
        .toMatchObject({ released: true, previousSession: { chatSessionId: "chat-A" } });
      expect((await service.getStatus()).activeSession).toBeNull();

      // A person freeing the device from the session they SAW: if it changed
      // hands meanwhile, nothing is released and the new holder keeps it.
      await launchAsChatA();
      expect(await service.shutdown({ ignoreOwnership: true, expectedChatSessionId: "remote:device-x:chat-X" }))
        .toMatchObject({ released: false, previousSession: { chatSessionId: "chat-A" } });
      expect((await service.getStatus()).activeSession).toMatchObject({ chatSessionId: "chat-A" });
      expect(await service.shutdown({ ignoreOwnership: true, expectedChatSessionId: "chat-A" }))
        .toMatchObject({ released: true, previousSession: { chatSessionId: "chat-A" } });
      expect((await service.getStatus()).activeSession).toBeNull();
    } finally {
      service.dispose();
      fs.rmSync(projectRoot, { recursive: true, force: true });
      restoreHooks();
      platformSpy.mockRestore();
    }
  });
});

describe("iosSimulatorService Simulator.app launch visibility", () => {

  it("releases both contacts on the original device before replacing a live pinch", async () => {
    const platformSpy = vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    const helper = fakeSimHelper();
    const restoreHelper = __testSetIosSimulatorHelperFactory(() => helper.client);
    const service = createIosSimulatorService({ projectRoot: os.tmpdir(), logger: noopLogger });
    try {
      const first = { laneId: "pinch", deviceUdid: "device-1", x: 20, y: 40 };
      await service.touch({ ...first, phase: "begin" });
      await service.touch({ ...first, phase: "move", second: { x: 50, y: 52 } });
      await service.touch({ ...first, phase: "move", second: { x: 85, y: 70 } });
      const next = { ...first, deviceUdid: "device-2" };
      await service.touch({ ...next, phase: "begin" });
      await service.touch({ ...next, phase: "end" });
      const contacts = helper.sent.filter(entry => entry.type === "touch" || entry.type === "multi-touch");
      expect(contacts.map(entry => [entry.type, entry.phase, entry.udid])).toEqual([
        ["touch", "begin", "device-1"],
        ["multi-touch", "move", "device-1"],
        ["multi-touch", "move", "device-1"],
        ["multi-touch", "end", "device-1"],
        ["touch", "begin", "device-2"],
        ["touch", "end", "device-2"],
      ]);
      expect(contacts[3]).toMatchObject({ x1: 20, y1: 40, x2: 85, y2: 70, space: "frame" });
    } finally {
      service.dispose();
      restoreHelper();
      platformSpy.mockRestore();
    }
  });

  it("hands the stream address out on start and redacts it from every status read", async () => {
    // `getStreamStatus` is on the action allowlist with no ownership guard, so
    // `ade actions run ios_simulator.getStreamStatus --json` prints whatever it
    // returns into a durable agent transcript. The shape is useful there; the
    // token is the stream's only authorization and must not be.
    const platformSpy = vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    const runMock = deviceListRun(simulatorDevicesJson);
    const restoreHooks = __testSetIosSimulatorProcessHooks({ run: runMock, commandExists: () => true });
    const helper = fakeSimHelper();
    const restoreHelper = __testSetIosSimulatorHelperFactory(() => helper.client);
    const service = createIosSimulatorService({ projectRoot: os.tmpdir(), logger: noopLogger });

    try {
      const started = await service.startStream({ deviceUdid: "device-1", fps: 30, scaleFactor: 0.5 });
      expect(started.backend).toBe("helper-h264");
      // The helper is the one that captures, and it is told in its own units.
      expect(helper.sent.at(-1)).toMatchObject({ type: "capture-start", udid: "device-1", fps: 30, scale: 0.5 });
      // The call that creates the stream is the one caller that needs to read
      // it, so it gets the whole address.
      expect(started.transport?.token).toBe("a".repeat(64));
      expect(started.transport?.url).toBe("http://127.0.0.1:45301/ios-simulator-video");
      expect(started.transport?.port).toBe(45301);
      expect(started.transport?.width).toBe(1179);
      expect(started.streamUrl).toBe(started.transport?.url);

      const read = service.getStreamStatus();
      expect(read.backend).toBe("helper-h264");
      expect(read.transport?.token).toBeNull();
      expect(read.transport?.url).toBeNull();
      // A reader that only had `streamUrl` redacted would still be handed the
      // address, so both go.
      expect(read.streamUrl).toBeNull();
      expect(JSON.stringify(read)).not.toContain(started.transport?.token ?? "never");
      // The shape a reader actually wants survives.
      expect(read.transport?.port).toBe(started.transport?.port);
    } finally {
      service.dispose();
      restoreHelper();
      restoreHooks();
      platformSpy.mockRestore();
    }
  });

  it("keeps one lane's stream out of another lane's", async () => {
    // Sessions and streams are per-lane now. A project-wide stream meant
    // `stream-stop` on one lane killed the other lane's picture.
    const platformSpy = vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    const { run } = simulatorRunMock();
    const restoreHooks = __testSetIosSimulatorProcessHooks({ run, commandExists: () => true });
    const helper = fakeSimHelper();
    const restoreHelper = __testSetIosSimulatorHelperFactory(() => helper.client);
    const service = createIosSimulatorService({
      projectRoot: os.tmpdir(),
      logger: noopLogger,
      resolveLaneWorktreePath: () => os.tmpdir(),
    });

    try {
      await service.startStream({ deviceUdid: "device-1", laneId: "lane-a" });
      // device-2 is Shutdown in this fixture, so lane-b's start is an explicit one.
      await service.startStream({ deviceUdid: "device-2", laneId: "lane-b", boot: true });

      expect(service.getStreamStatus({ laneId: "lane-a" }).running).toBe(true);
      expect(service.getStreamStatus({ laneId: "lane-b" }).deviceUdid).toBe("device-2");

      await service.stopStream({ laneId: "lane-a" });
      expect(service.getStreamStatus({ laneId: "lane-a" }).running).toBe(false);
      // The other lane is untouched — the whole point of keying by lane.
      expect(service.getStreamStatus({ laneId: "lane-b" }).running).toBe(true);

      // Nor does a chat in no lane stop lane-b's view, or look for an element on lane-b's phone.
      expect((await service.shutdown({ chatSessionId: "chat-c" })).released).toBe(false);
      expect(service.getStreamStatus({ laneId: "lane-b" }).running).toBe(true);
      await service.findElement({ chatSessionId: "chat-c", query: { text: "Save" } });
      expect(new Set(helper.sent.filter(({ type }) => type === "ax-describe").map(({ udid }) => udid))).toEqual(new Set(["device-1"]));
    } finally {
      service.dispose();
      restoreHelper();
      restoreHooks();
      platformSpy.mockRestore();
    }
  });
});

function encodeTargetId(parts: string[]): string {
  return Buffer.from(parts.join("|")).toString("base64url");
}

function simulatorRunMock(options: {
  projectName?: string;
  bundleId?: string;
  installedApps?: string;
  onBuild?: (commandArgs: string[], runOptions?: { cwd?: string }) => Promise<void> | void;
} = {}) {
  const projectName = options.projectName ?? "Prox";
  const bundleId = options.bundleId ?? "com.prox.app";
  const builds: Array<{ args: string[]; cwd: string | undefined }> = [];
  const run = vi.fn(async (command: string, commandArgs: string[], runOptions?: { cwd?: string }) => {
    if (command === "ps") return { stdout: "", stderr: "" };
    if (command === "sh") return { stdout: "", stderr: "" };
    if (command === "xcodebuild" && commandArgs[0] === "-version") {
      return { stdout: "Xcode 26.3\nBuild version 17C52\n", stderr: "" };
    }
    if (command === "xcodebuild") {
      builds.push({ args: commandArgs, cwd: runOptions?.cwd });
      await options.onBuild?.(commandArgs, runOptions);
      const derivedDataPath = commandArgs[commandArgs.indexOf("-derivedDataPath") + 1];
      const appPath = path.join(derivedDataPath, "Build", "Products", "Debug-iphonesimulator", `${projectName}.app`);
      fs.mkdirSync(appPath, { recursive: true });
      fs.writeFileSync(path.join(appPath, "Info.plist"), "<plist />");
      return { stdout: "", stderr: "" };
    }
    if (command === "xcrun" && commandArgs.join(" ") === "simctl list devices available --json") {
      return { stdout: simulatorDevicesJson, stderr: "" };
    }
    if (command === "xcrun" && commandArgs[1] === "listapps") {
      return { stdout: options.installedApps ?? "", stderr: "" };
    }
    if (command === "xcrun" && commandArgs[1] === "io") {
      const outPath = commandArgs[commandArgs.length - 1];
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, "not-a-real-png");
      return { stdout: "", stderr: "" };
    }
    if (command === "/usr/libexec/PlistBuddy" && commandArgs[1]?.includes("CFBundleIdentifier")) {
      return { stdout: `${bundleId}\n`, stderr: "" };
    }
    if (command === "/usr/libexec/PlistBuddy" && commandArgs[1]?.includes("CFBundleDisplayName")) {
      return { stdout: `${projectName}\n`, stderr: "" };
    }
    return { stdout: "", stderr: "" };
  });
  return { run, builds };
}

describe("iosSimulatorService lane-correct build root", () => {

  it("confines agent Expo skills and share previews to the requested folder in the lane", async () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "apple-agent-root-"));
    const lane = path.join(projectRoot, "lane");
    const app = path.join(lane, "mobile");
    const skills = path.join(app, ".daex", "skills");
    const service = createIosSimulatorService({ projectRoot, logger: noopLogger, resolveLaneWorktreePath: () => lane });
    const scope = { laneId: "lane", agentCaller: true, projectRoot: "mobile" };
    try {
      fs.mkdirSync(skills, { recursive: true });
      fs.writeFileSync(path.join(app, ".git"), "gitdir: missing");
      fs.writeFileSync(path.join(app, "package.json"), JSON.stringify({ dependencies: { expo: "^54.0.0" } }));
      for (const name of EXPO_FRAMEWORK_SKILLS) fs.mkdirSync(path.join(skills, name));
      fs.writeFileSync(path.join(skills, ".daex-expo-skills.json"), JSON.stringify({ commit: EXPO_SKILLS_COMMIT, skills: [] }));
      expect((await service.expoSkillsSync(scope)).skillsDir).toBe(fs.realpathSync(skills));
      expect(fs.existsSync(path.join(lane, ".daex"))).toBe(false);
      const preview = await service.shareApp({ ...scope, dryRun: true, preferCloud: true, updateLink: "abcdef#private" });
      expect(preview).toMatchObject({
        dryRun: true,
        ipaSource: "build",
        linkAction: "update",
        existingShareUrl: expect.stringContaining("/d/abcdef"),
        build: { buildsOn: "cloud", appDir: "." },
      });
      expect(JSON.stringify(preview)).not.toContain("private");
      createTestDirectoryLink(projectRoot, path.join(lane, "outside"));
      for (const escaped of ["../../", "../outside"]) {
        await expect(service.installApp({ ...scope, appBundlePath: escaped })).rejects.toThrow(/workspace root/i);
        await expect(service.launch({ ...scope, projectPath: escaped })).rejects.toThrow(/workspace root/i);
      }
      for (const projectRoot of ["..", "outside", "..\\outside"]) {
        await expect(service.expoSkillsSync({ ...scope, projectRoot })).rejects.toThrow();
        await expect(service.shareApp({ ...scope, projectRoot, dryRun: true })).rejects.toThrow();
      }
    } finally {
      service.dispose();
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it("refuses to fall back to the primary checkout when a named lane does not resolve", async () => {
    const platformSpy = vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-ios-lane-unresolved-"));
    writeMinimalXcodeProject(projectRoot, "Prox");
    const { run, builds } = simulatorRunMock();
    const restoreHooks = __testSetIosSimulatorProcessHooks({ run, commandExists: () => true });
    const service = createIosSimulatorService({
      projectRoot,
      logger: noopLogger,
      resolveLaneWorktreePath: (laneId) => (laneId === "lane-known" ? projectRoot : null),
    });

    try {
      // Silently building `projectRoot` here is the whole bug: the agent asked
      // for lane-ghost's tree and would have been told its unrelated code built
      // and launched fine.
      const error = await service.launch({ laneId: "lane-ghost", build: true })
        .then(() => null, (rejection: unknown) => rejection as Error);
      expect(error?.message).toContain(IOS_SIMULATOR_LANE_NOT_RESOLVED_CODE);
      expect(error?.message).toContain("lane-ghost");
      expect(error?.message).toContain("--project-root");
      expect(builds).toHaveLength(0);

      // An explicit root is the documented escape hatch and outranks the lane,
      // so it still works even when the lane itself is unresolvable.
      const rescued = await service.launch({ laneId: "lane-ghost", projectRoot, scheme: "Prox", build: true });
      expect(rescued.buildRoot).toBe(projectRoot);
      expect(builds[0]?.cwd).toBe(projectRoot);

      // A peer receives the selected folder relative to its own checkout.
      const mobile = path.join(projectRoot, "mobile");
      writeMinimalXcodeProject(mobile, "Nested");
      const nested = await service.launch({ laneId: "lane-known", projectPath: "mobile/", build: true });
      expect(nested.buildRoot).toBe(fs.realpathSync(mobile));
      expect(builds[1]?.cwd).toBe(fs.realpathSync(mobile));
      await expect(service.launch({ laneId: "lane-known", projectPath: "../", build: true })).rejects.toThrow();
      expect(builds).toHaveLength(2);
      writeMinimalXcodeProject(projectRoot, "Second", { schemeName: "Prox" });
      await expect(service.launch({ projectRoot, scheme: "Prox", build: true })).rejects.toThrow(/--project/);
      expect(builds).toHaveLength(2);
    } finally {
      service.dispose();
      fs.rmSync(projectRoot, { recursive: true, force: true });
      restoreHooks();
      platformSpy.mockRestore();
    }
  });
});

describe("iosSimulatorService target provenance", () => {
  it("rejects a built target id whose app bundle lives under a different root", async () => {
    const platformSpy = vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    const projectRoot = fs.mkdtempSync(`${os.tmpdir()}/ade-ios-target-root-`);
    writeMinimalXcodeProject(projectRoot, "Prox");
    const { run } = simulatorRunMock();
    const restoreHooks = __testSetIosSimulatorProcessHooks({ run, commandExists: () => true });
    const service = createIosSimulatorService({ projectRoot, logger: noopLogger });

    try {
      await expect(service.launch({
        projectRoot,
        targetId: encodeTargetId(["built", path.join(os.tmpdir(), "somewhere-else", "Prox.app"), "com.prox.app"]),
      })).rejects.toThrow(/IOS_SIMULATOR_TARGET_ROOT_MISMATCH/);
    } finally {
      service.dispose();
      fs.rmSync(projectRoot, { recursive: true, force: true });
      restoreHooks();
      platformSpy.mockRestore();
    }
  });

  it("rejects a project target id that names no project under the build root", async () => {
    const platformSpy = vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    const projectRoot = fs.mkdtempSync(`${os.tmpdir()}/ade-ios-target-missing-`);
    writeMinimalXcodeProject(projectRoot, "Prox");
    const { run } = simulatorRunMock();
    const restoreHooks = __testSetIosSimulatorProcessHooks({ run, commandExists: () => true });
    const service = createIosSimulatorService({ projectRoot, logger: noopLogger });

    try {
      await expect(service.launch({
        projectRoot,
        targetId: encodeTargetId(["project", "apps/Other/Other.xcodeproj", "Other"]),
      })).rejects.toThrow(/IOS_SIMULATOR_TARGET_ROOT_MISMATCH/);
    } finally {
      service.dispose();
      fs.rmSync(projectRoot, { recursive: true, force: true });
      restoreHooks();
      platformSpy.mockRestore();
    }
  });

  it("refuses a --bundle-id that matches nothing instead of building a different app", async () => {
    const platformSpy = vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-ios-bundle-mismatch-"));
    writeMinimalXcodeProject(projectRoot, "Prox");
    const { run, builds } = simulatorRunMock();
    const restoreHooks = __testSetIosSimulatorProcessHooks({ run, commandExists: () => true });
    const service = createIosSimulatorService({ projectRoot, logger: noopLogger });

    try {
      // The unmatched bundle id used to fall through to the generic "first
      // project target" default: xcodebuild built Prox, simctl launched it, and
      // the caller "verified" an app it never named.
      const denied = await service.launch({ projectRoot, build: true, bundleId: "com.nobody.here" })
        .then(() => null, (error: unknown) => error as Error);
      expect(denied).toBeInstanceOf(Error);
      expect(denied?.message).toContain("com.nobody.here");
      expect(denied?.message).toContain(projectRoot);
      // The error has to name what IS buildable, or the caller cannot correct it.
      expect(denied?.message).toContain("Prox");
      // Nothing was compiled and nothing was installed or launched.
      expect(builds).toEqual([]);
      expect(run.mock.calls.some((call) => call[0] === "xcodebuild" && call[1]?.[0] !== "-version")).toBe(false);
      expect(run.mock.calls.some((call) => call[0] === "xcrun" && call[1]?.[1] === "launch")).toBe(false);
      expect((await service.getStatus()).activeSession).toBeNull();
    } finally {
      service.dispose();
      fs.rmSync(projectRoot, { recursive: true, force: true });
      restoreHooks();
      platformSpy.mockRestore();
    }
  });
});

describe("iosSimulatorService stale binary honesty", () => {
  const installedApps = `"com.example.app" = {\n  CFBundleDisplayName = "Example";\n};\n`;

  it("launches the installed bundle over a matching project only for an unqualified no-build launch", async () => {
    const platformSpy = vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-ios-installed-"));
    writeMinimalXcodeProject(path.join(projectRoot, "apps", "ios"), "ADE");
    const bundleId = "com.ade.ios";
    const { run, builds } = simulatorRunMock({ installedApps: installedApps.replace("com.example.app", bundleId) });
    const restoreHooks = __testSetIosSimulatorProcessHooks({ run, commandExists: () => true });
    const service = createIosSimulatorService({ projectRoot, logger: noopLogger });
    try {
      const input = { projectRoot, bundleId, build: false };
      await expect(service.launch({ ...input, configuration: "Release" })).rejects.toThrow(/Release has not been built/);
      await service.launch(input);
      const commands = run.mock.calls.map(([, argv]) => argv);
      expect(commands.some((argv) => argv[1] === "launch" && argv.includes(bundleId))).toBe(true);
      expect(commands.some((argv) => argv[1] === "install")).toBe(false);
      expect(builds).toHaveLength(0);
    } finally {
      service.dispose();
      fs.rmSync(projectRoot, { recursive: true, force: true });
      restoreHooks();
      platformSpy.mockRestore();
    }
  });

  it("refuses to silently launch a preinstalled app when nothing buildable was found", async () => {
    const platformSpy = vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    const projectRoot = fs.mkdtempSync(`${os.tmpdir()}/ade-ios-no-buildable-`);
    const { run } = simulatorRunMock({ installedApps });
    const restoreHooks = __testSetIosSimulatorProcessHooks({ run, commandExists: () => true });
    const service = createIosSimulatorService({ projectRoot, logger: noopLogger });

    try {
      await expect(service.launch({ projectRoot })).rejects.toThrow(/IOS_SIMULATOR_NO_BUILDABLE_TARGET/);
      await expect(service.launch({ projectRoot })).rejects.toThrow(/Example/);
    } finally {
      service.dispose();
      fs.rmSync(projectRoot, { recursive: true, force: true });
      restoreHooks();
      platformSpy.mockRestore();
    }
  });
});

describe("iosSimulatorService launch concurrency and ownership", () => {
  it("rejects a second launch while one is still running", async () => {
    const platformSpy = vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    const projectRoot = fs.mkdtempSync(`${os.tmpdir()}/ade-ios-concurrent-`);
    writeMinimalXcodeProject(projectRoot, "Prox");
    let markBuildStarted!: () => void;
    const buildStarted = new Promise<void>((resolve) => { markBuildStarted = resolve; });
    let releaseBuild!: () => void;
    const buildRelease = new Promise<void>((resolve) => { releaseBuild = resolve; });
    const { run } = simulatorRunMock({
      onBuild: async () => {
        markBuildStarted();
        await buildRelease;
      },
    });
    const restoreHooks = __testSetIosSimulatorProcessHooks({ run, commandExists: () => true });
    const service = createIosSimulatorService({ projectRoot, logger: noopLogger });

    try {
      const first = service.launch({ projectRoot, build: true });
      await buildStarted;
      await expect(service.launch({ projectRoot, build: true })).rejects.toThrow(/IOS_SIMULATOR_LAUNCH_IN_PROGRESS/);
      releaseBuild();
      await expect(first).resolves.toMatchObject({ bundleId: "com.prox.app" });
    } finally {
      releaseBuild();
      service.dispose();
      fs.rmSync(projectRoot, { recursive: true, force: true });
      restoreHooks();
      platformSpy.mockRestore();
    }
  });

  it("clears the launch lock on a force shutdown so the escape hatch actually works", async () => {
    const platformSpy = vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    const projectRoot = fs.mkdtempSync(`${os.tmpdir()}/ade-ios-force-unlock-`);
    writeMinimalXcodeProject(projectRoot, "Prox");
    let markBuildStarted!: () => void;
    const buildStarted = new Promise<void>((resolve) => { markBuildStarted = resolve; });
    let releaseBuild!: () => void;
    const buildRelease = new Promise<void>((resolve) => { releaseBuild = resolve; });
    let firstBuild = true;
    const { run } = simulatorRunMock({
      onBuild: async () => {
        if (!firstBuild) return;
        firstBuild = false;
        markBuildStarted();
        await buildRelease;
      },
    });
    const restoreHooks = __testSetIosSimulatorProcessHooks({ run, commandExists: () => true });
    const service = createIosSimulatorService({ projectRoot, logger: noopLogger });

    try {
      const wedged = service.launch({ projectRoot, build: true }).catch(() => null);
      await buildStarted;
      // `shutdown --force` is what every error message and doc points at for a
      // wedged launch. Before this it cleared the session but not the launch
      // lock, so the very next launch failed IOS_SIMULATOR_LAUNCH_IN_PROGRESS
      // with no way out short of restarting ADE.
      await service.shutdown({ force: true });
      await expect(service.launch({ projectRoot, build: true })).resolves.toMatchObject({
        bundleId: "com.prox.app",
      });
      releaseBuild();
      // The superseded launch must not publish its session over the new one.
      await wedged;
      expect((await service.getStatus()).activeSession).toMatchObject({ bundleId: "com.prox.app" });
    } finally {
      releaseBuild();
      service.dispose();
      fs.rmSync(projectRoot, { recursive: true, force: true });
      restoreHooks();
      platformSpy.mockRestore();
    }
  });

  it("transfers ownership on attach takeOver without a shutdown, and still guards plain attach", async () => {
    const platformSpy = vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    const projectRoot = fs.mkdtempSync(`${os.tmpdir()}/ade-ios-attach-takeover-`);
    writeMinimalXcodeProject(projectRoot, "Prox");
    const { run } = simulatorRunMock();
    const restoreHooks = __testSetIosSimulatorProcessHooks({ run, commandExists: () => true });
    const service = createIosSimulatorService({ projectRoot, logger: noopLogger });

    try {
      await service.launch({ projectRoot, build: true, laneId: "lane-A", chatSessionId: "chat-A" });
      // A different chat cannot attach without takeOver.
      expect(() => service.attachToChatSession("chat-B", "chat-B"))
        .toThrow(new RegExp(IOS_SIMULATOR_OWNED_BY_OTHER_SESSION_CODE));
      // takeOver adopts the running session in place: same session, new owner.
      const transferred = service.attachToChatSession("chat-B", "chat-B", { takeOver: true });
      expect(transferred).toMatchObject({ chatSessionId: "chat-B" });
      expect((await service.getStatus()).activeSession).toMatchObject({ chatSessionId: "chat-B" });
      // takeOver never applies to detach: a third chat still cannot free it.
      expect(() => service.attachToChatSession(null, "chat-C", { takeOver: true }))
        .toThrow(new RegExp(IOS_SIMULATOR_OWNED_BY_OTHER_SESSION_CODE));
      // takeOver adopts ownership for the CALLER only. chat-C handing the
      // simulator to chat-D is a transfer between two chats that neither owns
      // it nor is asked for, so it falls back to the normal owner guard.
      expect(() => service.attachToChatSession("chat-D", "chat-C", { takeOver: true }))
        .toThrow(new RegExp(IOS_SIMULATOR_OWNED_BY_OTHER_SESSION_CODE));
      expect((await service.getStatus()).activeSession).toMatchObject({ chatSessionId: "chat-B" });
    } finally {
      service.dispose();
      fs.rmSync(projectRoot, { recursive: true, force: true });
      restoreHooks();
      platformSpy.mockRestore();
    }
  });

  it("releases the session when the owning chat ends and ignores other chats", async () => {
    const platformSpy = vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    const projectRoot = fs.mkdtempSync(`${os.tmpdir()}/ade-ios-release-owner-`);
    writeMinimalXcodeProject(projectRoot, "Prox");
    const { run } = simulatorRunMock();
    const restoreHooks = __testSetIosSimulatorProcessHooks({ run, commandExists: () => true });
    const service = createIosSimulatorService({ projectRoot, logger: noopLogger });

    try {
      await service.launch({ projectRoot, build: true, laneId: "lane-A", chatSessionId: "chat-A" });
      expect(await service.releaseIfOwnedBy("chat-B")).toMatchObject({ released: false });
      expect((await service.getStatus()).activeSession).not.toBeNull();
      // A turn's end leaves the app up with no owner: still lane-A's, so no chat of another lane ends it.
      expect(await service.releaseIfOwnedBy("chat-A", { keepRunning: true })).toMatchObject({ released: true });
      expect(await service.shutdown({ chatSessionId: "chat-B" })).toMatchObject({ released: false });
      await service.launch({ projectRoot, build: true, laneId: "lane-A", chatSessionId: "chat-A" });
      expect(await service.releaseIfOwnedBy("chat-A")).toMatchObject({ released: true });
      expect((await service.getStatus()).activeSession).toBeNull();
    } finally {
      service.dispose();
      fs.rmSync(projectRoot, { recursive: true, force: true });
      restoreHooks();
      platformSpy.mockRestore();
    }
  });
});

describe("iosSimulatorService screenshots and platform guards", () => {

  it("refuses an --out that reaches outside the build root through a symlink", async () => {
    // The lexical containment check cannot see this: every segment sits under
    // the root, and the write still lands wherever the link points.
    const platformSpy = vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    const parent = fs.mkdtempSync(`${os.tmpdir()}/ade-ios-out-symlink-`);
    const projectRoot = path.join(parent, "repo");
    const outside = path.join(parent, "outside");
    fs.mkdirSync(projectRoot, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    createTestDirectoryLink(outside, path.join(projectRoot, "escape"));
    const { run } = simulatorRunMock();
    const restoreHooks = __testSetIosSimulatorProcessHooks({ run, commandExists: () => true });
    const service = createIosSimulatorService({ projectRoot, logger: noopLogger });

    try {
      await expect(service.screenshot({ projectRoot, outPath: "escape/shot.png" }))
        .rejects.toThrow(new RegExp(IOS_SIMULATOR_OUT_PATH_OUTSIDE_ROOT_CODE));
      expect(fs.existsSync(path.join(outside, "shot.png"))).toBe(false);

      // A build root that is itself reached through a symlink still works. This
      // is the normal case on macOS, where `/tmp` is a link to `/private/tmp`.
      const linkedRoot = path.join(parent, "linked-repo");
      createTestDirectoryLink(projectRoot, linkedRoot);
      const linkedService = createIosSimulatorService({ projectRoot: linkedRoot, logger: noopLogger });
      try {
        const shot = await linkedService.screenshot({ projectRoot: linkedRoot, outPath: "proof/shot.png" });
        expect(fs.existsSync(shot.filePath)).toBe(true);
      } finally {
        linkedService.dispose();
      }
    } finally {
      service.dispose();
      fs.rmSync(parent, { recursive: true, force: true });
      restoreHooks();
      platformSpy.mockRestore();
    }
  });

  it("keeps --out inside the build root", async () => {
    const platformSpy = vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    const parent = fs.mkdtempSync(`${os.tmpdir()}/ade-ios-out-containment-`);
    const projectRoot = path.join(parent, "repo");
    fs.mkdirSync(projectRoot, { recursive: true });
    const { run } = simulatorRunMock();
    const restoreHooks = __testSetIosSimulatorProcessHooks({ run, commandExists: () => true });
    const service = createIosSimulatorService({ projectRoot, logger: noopLogger });

    try {
      // `--out` arrives from agent tool calls and from the CLI, so a traversal
      // tail or a bare absolute path would let a screenshot overwrite anything
      // the ADE process can write.
      const escape = path.join(parent, "outside.png");
      await expect(service.screenshot({ projectRoot, outPath: "../outside.png" }))
        .rejects.toThrow(new RegExp(IOS_SIMULATOR_OUT_PATH_OUTSIDE_ROOT_CODE));
      expect(fs.existsSync(escape)).toBe(false);
      await expect(service.screenshot({ projectRoot, outPath: escape }))
        .rejects.toThrow(new RegExp(IOS_SIMULATOR_OUT_PATH_OUTSIDE_ROOT_CODE));
      expect(fs.existsSync(escape)).toBe(false);

      // An absolute path that genuinely is inside the root stays allowed.
      const inside = path.join(projectRoot, "proof", "shot.png");
      const captured = await service.screenshot({ projectRoot, outPath: inside });
      expect(captured.filePath).toBe(inside);
      expect(fs.existsSync(inside)).toBe(true);
    } finally {
      service.dispose();
      fs.rmSync(parent, { recursive: true, force: true });
      restoreHooks();
      platformSpy.mockRestore();
    }
  });

  it("delivers a point-space Photos swipe through the last move and compares frames around each input", async () => {
    const platform = vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-ios-gesture-"));
    const { run } = simulatorRunMock();
    const reset = __testSetIosSimulatorProcessHooks({ run, commandExists: () => true });
    let frame = 1;
    let failMove = false;
    const helper = fakeSimHelper({ onSend(command) {
      if (command.type === "ax-focused") return { supported: true, element: null };
      if (command.type === "input-frame") return { hash: String(frame) };
      if (command.phase === "move" && failMove) throw new Error("lost move");
      if (command.phase === "end") frame++;
      return {};
    } });
    const restore = __testSetIosSimulatorHelperFactory(() => helper.client);
    const service = createIosSimulatorService({ projectRoot, logger: noopLogger, resolveLaneWorktreePath: () => projectRoot });
    try {
      const device = { laneId: "lane-a", deviceUdid: "device-1" };
      const swipe = { ...device, startX: 330, startY: 430, endX: 70, endY: 430 };
      await expect(service.swipe(swipe)).resolves.toMatchObject({ effect: { changed: true } });
      const touches = helper.sent.filter((command) => command.type === "touch");
      expect(touches[0]).toMatchObject({ phase: "begin", x: 330, y: 430, space: "screen" });
      expect(touches.slice(1, -1).length).toBeGreaterThanOrEqual(10);
      expect(touches.at(-2)).toMatchObject({ phase: "move", x: 70, y: 430 });
      expect(touches.at(-1)).toMatchObject({ phase: "end", x: 70, y: 430 });
      await expect(service.tap({ ...device, x: 20, y: 50 })).resolves.toMatchObject({ effect: { changed: true } });
      await expect(service.pressKey({ ...device, key: "return" })).resolves.toMatchObject({ effect: { changed: false } });
      await expect(service.typeText({ ...device, text: "misdirected" })).rejects.toThrow(/focus/);
      expect(helper.sent.some((event) => event.type === "type")).toBe(false);
      failMove = true;
      await expect(service.swipe(swipe)).rejects.toThrow(/lost move/);
      expect(helper.sent.at(-1)).toMatchObject({ phase: "end" });
    } finally {
      service.dispose();
      restore();
      reset();
      platform.mockRestore();
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it("does not let one wedged control wedge every tap behind it", async () => {
    // The shape of the round-2 failure: the control queue is serial, and the
    // helper's own request timeout (30s) is LONGER than the desktop's action
    // timeout (25s) — so one command that never answered meant every later
    // tap sat behind it while its caller had already given up. The queue now
    // gives a control eight seconds and moves on.
    vi.useFakeTimers();
    const platformSpy = vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    const projectRoot = fs.mkdtempSync(`${os.tmpdir()}/ade-ios-tap-wedge-`);
    const { run } = simulatorRunMock();
    const restoreHooks = __testSetIosSimulatorProcessHooks({ run, commandExists: () => true });
    let wedge = true;
    const helper = fakeSimHelper({
      onSend: async (command) => {
        if (command.type === "touch" && wedge) return new Promise<Record<string, unknown>>(() => {});
        return {};
      },
    });
    const restoreHelper = __testSetIosSimulatorHelperFactory(() => helper.client);
    const service = createIosSimulatorService({
      projectRoot,
      logger: noopLogger,
      resolveLaneWorktreePath: () => projectRoot,
    });

    try {
      const stuck = service.tap({ deviceUdid: "device-1", x: 1, y: 1, laneId: "lane-a" });
      const stuckResult = expect(stuck).rejects.toThrow(/did not accept tap/);
      await vi.advanceTimersByTimeAsync(8_001);
      await stuckResult;

      // The queue moved on: the next tap is answered normally.
      wedge = false;
      const next = service.tap({ deviceUdid: "device-1", x: 2, y: 2, laneId: "lane-a" });
      await vi.advanceTimersByTimeAsync(10);
      await expect(next).resolves.toEqual({ ok: true });
    } finally {
      service.dispose();
      restoreHelper();
      fs.rmSync(projectRoot, { recursive: true, force: true });
      restoreHooks();
      platformSpy.mockRestore();
      vi.useRealTimers();
    }
  });
});

describe("iosSimulatorService device tool targeting", () => {
  const twoBootedIphonesJson = JSON.stringify({
    devices: {
      "com.apple.CoreSimulator.SimRuntime.iOS-26-3": [
        { name: "iPhone 17 Pro", udid: "device-1", state: "Booted", isAvailable: true },
        { name: "iPhone Air", udid: "device-2", state: "Booted", isAvailable: true },
      ],
    },
  });

  it("sends an implicit device tool to the open device session, not the first booted iPhone", async () => {
    // A chat that opens a device and never launches an app holds a device
    // session and no app session. Without the device session in the precedence
    // every appearance, location and log call fell through to "the first booted
    // iPhone", which is another simulator as soon as two are up.
    const platformSpy = vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    const runMock = deviceListRun(twoBootedIphonesJson);
    const restoreHooks = __testSetIosSimulatorProcessHooks({ run: runMock, commandExists: () => true });
    const service = createIosSimulatorService({ projectRoot: os.tmpdir(), logger: noopLogger });

    try {
      await service.openDevice({ deviceUdid: "device-2", chatSessionId: "chat-a", openWindow: false });
      await service.setAppearance({ appearance: "dark" });

      const simctlUiCalls = runMock.mock.calls
        .map(([, commandArgs]) => commandArgs)
        .filter((commandArgs) => commandArgs[0] === "simctl" && commandArgs[1] === "ui");
      expect(simctlUiCalls.length).toBeGreaterThan(0);
      expect(simctlUiCalls.every((commandArgs) => commandArgs[2] === "device-2")).toBe(true);
      expect(simctlUiCalls).toContainEqual(["simctl", "ui", "device-2", "appearance", "dark"]);

      // The same precedence a status read reports, so the drawer and the tools
      // never name different simulators.
      expect((await service.getStatus()).activeDevice?.udid).toBe("device-2");
    } finally {
      service.dispose();
      restoreHooks();
      platformSpy.mockRestore();
    }
  });

  it("resolves lane-less callers from their worktree before active lanes", async () => {
    // A shell with no ADE_LANE_ID — every OpenCode agent, because a shared
    // `opencode serve` cannot carry a per-chat environment — sends its
    // workspace as projectRoot and no lane id. The service read that path only as
    // the BUILD root, so lane-b's screenshot was filed against the busy lane-a.
    const platformSpy = vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    const runMock = deviceListRun(twoBootedIphonesJson);
    const restoreHooks = __testSetIosSimulatorProcessHooks({ run: runMock, commandExists: () => true });
    const laneRoots: Record<string, string> = {
      "lane-a": path.join(os.tmpdir(), "ade-lane-a"),
      "lane-b": path.join(os.tmpdir(), "ade-lane-b"),
    };
    const service = createIosSimulatorService({
      projectRoot: os.tmpdir(),
      logger: noopLogger,
      resolveLaneWorktreePath: (laneId) => laneRoots[laneId] ?? null,
      resolveLaneIdForPath: (absolutePath) =>
        Object.entries(laneRoots).find(([, root]) => absolutePath.startsWith(root))?.[0] ?? null,
    });

    try {
      // lane-a is the only lane with anything running.
      await service.openDevice({ laneId: "lane-a", deviceUdid: "device-2", chatSessionId: "chat-a", openWindow: false });

      // An anonymous call standing in lane-b's worktree is lane-b's.
      const status = await service.getStatus({ projectRoot: path.join(laneRoots["lane-b"]!, "apps", "ios") } as never);
      expect(status.laneId).toBe("lane-b");

      // A chat, or a folder in no lane, is somebody else: never the busy lane-a's simulator.
      expect((await service.getStatus({ chatSessionId: "chat-c" } as never)).laneId).toBeNull();
      expect((await service.getStatus({ projectRoot: path.join(os.tmpdir(), "elsewhere") } as never)).laneId).toBeNull();
      // Only a caller standing nowhere in particular reaches the one occupied lane.
      expect((await service.getStatus()).laneId).toBe("lane-a");
    } finally {
      service.dispose();
      restoreHooks();
      platformSpy.mockRestore();
    }
  });
});

describe("iosSimulatorService boot contract", () => {
  /** A `run` mock that keeps the installed device and runtime lists honest. */
  function bootAwareRun(options: { bootError?: string | null; onShutdown?: (udid: string) => void; onBoot?: (udid: string) => void } = {}) {
    const devices = [
      { name: "iPhone 17 Pro", udid: "device-1", state: "Booted", isAvailable: true, deviceTypeIdentifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro" },
      { name: "iPhone 17", udid: "device-2", state: "Shutdown", isAvailable: true, deviceTypeIdentifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-17" },
    ];
    const calls: string[] = [];
    let created = 0;
    const run = vi.fn(async (command: string, commandArgs: string[]) => {
      const joined = `${command} ${commandArgs.join(" ")}`;
      calls.push(joined);
      if (joined === "xcrun simctl list devices available --json") {
        return { stdout: JSON.stringify({ devices: { "com.apple.CoreSimulator.SimRuntime.iOS-26-3": devices } }), stderr: "" };
      }
      if (joined === "xcrun simctl list runtimes available --json") {
        return { stdout: JSON.stringify({ runtimes: [{
          identifier: "com.apple.CoreSimulator.SimRuntime.iOS-26-3",
          name: "iOS 26.3",
          version: "26.3",
          platform: "iOS",
          isAvailable: true,
          supportedDeviceTypes: [
            { identifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro", name: "iPhone 17 Pro", productFamily: "iPhone" },
            { identifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-17", name: "iPhone 17", productFamily: "iPhone" },
          ],
        }] }), stderr: "" };
      }
      if (command === "xcrun" && commandArgs[0] === "simctl" && commandArgs[1] === "create") {
        // The first device made is `device-created`; later ones are numbered.
        created += 1;
        const udid = created === 1 ? "device-created" : `device-created-${created}`;
        devices.push({ name: commandArgs[2] ?? "ADE · lane", udid, state: "Shutdown", isAvailable: true, deviceTypeIdentifier: commandArgs[3] ?? "com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro" });
        return { stdout: `${udid}\n`, stderr: "" };
      }
      if (command === "xcrun" && commandArgs[0] === "simctl" && commandArgs[1] === "shutdown") {
        options.onShutdown?.(commandArgs[2] ?? "");
        const target = devices.find((device) => device.udid === commandArgs[2]);
        if (target) target.state = "Shutdown";
      }
      if (command === "xcrun" && commandArgs[0] === "simctl" && commandArgs[1] === "boot") {
        if (options.bootError) throw new Error(options.bootError);
        const target = devices.find((device) => device.udid === commandArgs[2]);
        // What the real `simctl` answers for a device that is already up. A
        // caller holding a stale "Shutdown" read reaches this.
        if (target?.state === "Booted") throw new Error("Unable to boot device in current state: Booted");
        if (target) target.state = "Booted";
        options.onBoot?.(commandArgs[2] ?? "");
      }
      return { stdout: "", stderr: "" };
    });
    return { run, calls, devices };
  }

  function setup(options: {
    bootError?: string | null;
    captureError?: string | null;
    onShutdown?: (udid: string) => void;
    onBoot?: (udid: string) => void;
    helperPid?: () => number | null;
    helperCapabilities?: string[];
    /** Answer a helper command; `undefined` falls through to the fake's default answer. */
    helperAnswer?: (command: Record<string, unknown>) => Promise<Record<string, unknown>> | undefined;
  } = {}) {
    const platformSpy = vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    const { run, calls, devices } = bootAwareRun(options);
    const restoreHooks = __testSetIosSimulatorProcessHooks({ run, commandExists: () => true });
    const defaultHelper = fakeSimHelper();
    const helper = fakeSimHelper({
      ...(options.helperAnswer ? {
        onSend: (command: Record<string, unknown>) =>
          options.helperAnswer?.(command) ?? defaultHelper.client.send(command as never) as Promise<Record<string, unknown>>,
      } : {}),
      ...(options.captureError ? {
        onSend: (command: Record<string, unknown>) => {
          if (command.type === "capture-start") throw new Error(options.captureError ?? "capture failed");
          return {};
        },
      } : {}),
      ...(options.helperPid ? { pid: options.helperPid } : {}),
      ...(options.helperCapabilities ? { capabilities: options.helperCapabilities } : {}),
    });
    const restoreHelper = __testSetIosSimulatorHelperFactory(() => helper.client);
    const events: IosSimulatorEventPayload[] = [];
    const service = createIosSimulatorService({
      projectRoot: os.tmpdir(),
      logger: noopLogger,
      onEvent: (payload) => { events.push(payload); },
    });
    const phases = () => events.flatMap((event) => (event.type === "apple.device.state" ? [event.phase] : []));
    const dispose = () => {
      service.dispose();
      restoreHelper();
      restoreHooks();
      platformSpy.mockRestore();
    };
    return { service, calls, devices, helper, events, phases, dispose };
  }

  it("an explicit startStream (boot: true) boots a shut-down device and waits for bootstatus before opening the capture", async () => {
    const { service, calls, helper, dispose } = setup();
    try {
      const status = await service.startStream({ deviceUdid: "device-2", laneId: "lane-a", boot: true });
      expect(status.running).toBe(true);
      const bootAt = calls.indexOf("xcrun simctl boot device-2");
      const statusAt = calls.indexOf("xcrun simctl bootstatus device-2 -b");
      expect(bootAt).toBeGreaterThan(-1);
      expect(statusAt).toBeGreaterThan(bootAt);
      expect(helper.sent.some((command) => command.type === "capture-start" && command.udid === "device-2")).toBe(true);
    } finally {
      dispose();
    }
  });

  it("deviceDeleteInstalled refuses to delete without the owner's confirmation, and does not coach a way past it", async () => {
    // Deleting a simulator is not recoverable and is the user's call. The
    // refusal names where the user makes it; it must not name the flag, which
    // an agent would read as the next thing to pass.
    const { service, calls, dispose } = setup();
    try {
      const refusal = service.deviceDeleteInstalled({ udid: "device-2" } as never);
      await expect(refusal).rejects.toThrow(/user's call/);
      await expect(refusal).rejects.not.toThrow(/confirmedByUser/);
      expect(calls).not.toContain("xcrun simctl delete device-2");
    } finally {
      dispose();
    }
  });

  it("deviceDeleteInstalled stops an un-laned stream, the recording and the helper session before the delete", async () => {
    // A stream from an un-laned caller kept reading the deleted device, and
    // the helper kept its session for a device that no longer existed.
    let sentAtShutdown: string[] = [];
    const { service, calls, helper, dispose } = setup({
      onShutdown: () => { sentAtShutdown = helper.sent.map((command) => `${String(command.type)} ${String(command.udid ?? "")}`); },
    });
    try {
      await service.startStream({ deviceUdid: "device-2", boot: true });
      expect(service.getStreamStatus({}).running).toBe(true);

      await service.deviceDeleteInstalled({ udid: "device-2", confirmedByUser: true });

      expect(service.getStreamStatus({}).running).toBe(false);
      expect(sentAtShutdown).toEqual(expect.arrayContaining([
        "capture-stop device-2",
        "record-stop device-2",
        "device-reset device-2",
      ]));
      expect(calls.indexOf("xcrun simctl delete device-2")).toBeGreaterThan(calls.indexOf("xcrun simctl shutdown device-2"));
    } finally {
      dispose();
    }
  });

  it("deviceDeleteInstalled tears nothing down for a device a lane holds", async () => {
    const { service, helper, dispose } = setup();
    try {
      await service.deviceStart({ laneId: "lane-a", udid: "device-2" });
      const sentBefore = helper.sent.length;

      await expect(
        service.deviceDeleteInstalled({ udid: "device-2", confirmedByUser: true }),
      ).rejects.toThrow(/APPLE_DEVICE_OWNED_BY_LANE/);

      expect(service.getStreamStatus({ laneId: "lane-a" }).running).toBe(true);
      expect(helper.sent.slice(sentBefore)).toEqual([]);
    } finally {
      dispose();
    }
  });

  it("a chat on screen lists no simulators until its lane uses one", async () => {
    const { service, calls, dispose } = setup();
    try {
      const chat = { laneId: "lane-b", known: true };
      expect((await service.getStatus(chat)).activeDevice).toBeNull();
      expect((await service.deviceList(chat)).lane).toBeNull();
      expect(calls.filter((call) => call.startsWith("xcrun simctl list"))).toEqual([]);

      await service.deviceStart({ laneId: "lane-b", create: { runtime: "iOS 26.3", deviceType: "iPhone 17 Pro" } });
      expect((await service.getStatus(chat)).activeDevice).toMatchObject({ udid: "device-created", state: "Booted" });
      expect((await service.deviceList(chat)).installed.map((device) => device.udid)).toContain("device-created");
    } finally {
      dispose();
    }
  });

  it("deviceDetach returns a lane to the picker and leaves its created device installed and powered as-is", async () => {
    // The off card's "Choose another device" (owner decision D2): one click,
    // and it must never delete a simulator.
    const { service, calls, events, dispose } = setup();
    try {
      await service.deviceStart({ laneId: "lane-b", create: { runtime: "iOS 26.3", deviceType: "iPhone 17 Pro" } });

      const detached = await service.deviceDetach({ laneId: "lane-b" });

      expect(detached).toMatchObject({ udid: "device-created", origin: "created", laneId: "lane-b" });
      expect(calls).not.toContain("xcrun simctl delete device-created");
      expect(calls).not.toContain("xcrun simctl shutdown device-created");
      const list = await service.deviceList({ laneId: "lane-b" });
      expect(list.lane).toBeNull();
      expect(list.installed.map((device) => device.udid)).toContain("device-created");
      expect(service.getStreamStatus({ laneId: "lane-b" }).running).toBe(false);
      expect(events).toContainEqual(expect.objectContaining({
        type: "apple.device.state",
        laneId: "lane-b",
        udid: "device-created",
        phase: "released",
      }));
      // Nothing left to detach.
      await expect(service.deviceDetach({ laneId: "lane-b" })).resolves.toBeNull();

      // An agent's start does not hand the lane a new, empty device in place
      // of the one the user released: it is told where that device went.
      await expect(service.deviceStart({ laneId: "lane-b", agentCaller: true }))
        .rejects.toThrow(/APPLE_LANE_DEVICE_RELEASED.*device-created/);
      expect((await service.deviceList({ laneId: "lane-b" })).lane).toBeNull();
      // Naming the device takes it back.
      await service.deviceStart({ laneId: "lane-b", udid: "device-created", agentCaller: true });
      expect((await service.deviceList({ laneId: "lane-b" })).lane?.udid).toBe("device-created");
    } finally {
      dispose();
    }
  });

  it("refuses to detach or delete a device other than the one the caller named", async () => {
    // The tools-card menu reads a device, then acts on the LANE; a udid that no
    // longer matches means the lane's device changed under the read, and the
    // request must be refused rather than applied to the wrong device.
    const { service, calls, dispose } = setup();
    try {
      await service.deviceStart({ laneId: "lane-b", create: { runtime: "iOS 26.3", deviceType: "iPhone 17 Pro" } });

      await expect(service.deviceDetach({ laneId: "lane-b", udid: "some-other-udid" }))
        .rejects.toThrow(/APPLE_DEVICE_CHANGED/);
      // Still bound: the refusal changed nothing.
      expect((await service.deviceList({ laneId: "lane-b" })).lane?.udid).toBe("device-created");

      await expect(service.deviceDelete({ laneId: "lane-b", udid: "some-other-udid", ignoreOwnership: true }))
        .rejects.toThrow(/APPLE_DEVICE_CHANGED/);
      expect(calls).not.toContain("xcrun simctl delete device-created");
    } finally {
      dispose();
    }
  });

  it("deviceDeleteInstalled deletes when the owner confirmed that device", async () => {
    const { service, calls, dispose } = setup();
    try {
      await service.deviceDeleteInstalled({ udid: "device-2", confirmedByUser: true, laneId: "lane-a" });
      expect(calls).toContain("xcrun simctl delete device-2");
    } finally {
      dispose();
    }
  });

  it("an explicit startStream skips simctl boot for a device that is already booted", async () => {
    const { service, calls, dispose } = setup();
    try {
      await service.startStream({ deviceUdid: "device-1", laneId: "lane-a", boot: true });
      expect(calls).not.toContain("xcrun simctl boot device-1");
      expect(calls).toContain("xcrun simctl bootstatus device-1 -b");
    } finally {
      dispose();
    }
  });

  it("an explicit startStream tolerates simctl saying the device is already booted", async () => {
    const { service, dispose } = setup({ bootError: "Unable to boot device in current state: Booted" });
    try {
      const status = await service.startStream({ deviceUdid: "device-2", laneId: "lane-a", boot: true });
      expect(status.running).toBe(true);
    } finally {
      dispose();
    }
  });

  it("a viewer attaching to a device that is off gets APPLE_DEVICE_OFF and never boots it", async () => {
    // The owner's 2026-09-23 report: reopening the tools pane after ADE
    // restarted booted the simulator instead of showing "{name} is off."
    // Watching is not asking for power.
    const { service, calls, helper, dispose } = setup();
    try {
      await expect(service.startStream({ deviceUdid: "device-2", laneId: "lane-a", localViewer: true }))
        .rejects.toMatchObject({ code: "APPLE_DEVICE_OFF", message: expect.stringMatching(/^APPLE_DEVICE_OFF: iPhone 17 is off\./) });
      expect(calls).not.toContain("xcrun simctl boot device-2");
      expect(helper.sent.some((command) => command.type === "capture-start")).toBe(false);
      expect(service.getStreamStatus({ laneId: "lane-a" }).running).toBe(false);
    } finally {
      dispose();
    }
  });

  it("a viewer refused for an off device leaves the lane's other stream running", async () => {
    const { service, dispose } = setup();
    try {
      await service.startStream({ deviceUdid: "device-1", laneId: "lane-a" });
      await expect(service.startStream({ deviceUdid: "device-2", laneId: "lane-a" }))
        .rejects.toMatchObject({ code: "APPLE_DEVICE_OFF" });
      expect(service.getStreamStatus({ laneId: "lane-a" })).toMatchObject({ running: true, deviceUdid: "device-1" });
    } finally {
      dispose();
    }
  });

  it("clears stale stream state when its device powers off outside ADE", async () => {
    // A restart (or Xcode) powers the device off under a live status. The fast
    // path used to hand that capture's dead address to the next viewer.
    vi.useFakeTimers();
    const { service, calls, events, devices, helper, dispose } = setup();
    try {
      await service.deviceStart({ laneId: "lane-a", udid: "device-2" });
      expect(service.getStreamStatus({ laneId: "lane-a" }).running).toBe(true);
      const captures = helper.sent.filter((command) => command.type === "capture-start").length;
      // Powered off outside ADE: simctl now says Shutdown, and no event said so.
      devices.find((device) => device.udid === "device-2")!.state = "Shutdown";
      await vi.advanceTimersByTimeAsync(601); // past the device-list cache
      calls.length = 0;

      await expect(service.startStream({ laneId: "lane-a", localViewer: true }))
        .rejects.toMatchObject({ code: "APPLE_DEVICE_OFF" });

      expect(service.getStreamStatus({ laneId: "lane-a" }).running).toBe(false);
      expect(events.at(-1)).toMatchObject({ type: "stream-stopped" });
      expect(calls).not.toContain("xcrun simctl boot device-2");
      expect(helper.sent.filter((command) => command.type === "capture-start").length).toBe(captures);
    } finally {
      dispose();
      vi.useRealTimers();
    }
  });

  it("a remote viewer on an off device (relay openSource) is refused and nothing boots", async () => {
    // The phone and the web tab reach the service through the relay. Before,
    // `startStream` booted the device for them, so opening the viewer on a
    // phone powered the Mac's simulator on.
    const { service, calls, dispose } = setup();
    try {
      await service.deviceAttach({ laneId: "lane-a", simulator: "device-2" });
      const connect = vi.fn();
      const relay = createAppleStreamRelayForService({
        service,
        remoteBitrateKbpsCap: () => 1500,
        connect: connect as never,
      });
      const ticket = relay.issue({ laneId: "lane-a" });
      const closed: Array<[number | undefined, string | undefined]> = [];
      const socket = {
        send: vi.fn(),
        close: (code?: number, reason?: string) => { closed.push([code, reason]); },
        on: vi.fn(),
      };
      await relay.attach(socket, { ticket: ticket.ticket, token: ticket.token });
      expect(closed).toEqual([[1011, "stream unavailable"]]);
      expect(connect).not.toHaveBeenCalled();
      expect(calls).not.toContain("xcrun simctl boot device-2");
      relay.dispose();
    } finally {
      dispose();
    }
  });

  it("the Mac's last viewer leaving does not cut off a phone reading the same capture", async () => {
    // The owner's 2026-09-23 report: the floating player went away and its
    // lane-scoped stop ended the capture the phone was watching through the
    // relay. The phone kept going only because it reconnected.
    const { service, helper, dispose } = setup();
    try {
      await service.startStream({ deviceUdid: "device-1", laneId: "lane-a", localViewer: true });
      const upstreamClosed = vi.fn();
      const relay = createAppleStreamRelayForService({
        service,
        remoteBitrateKbpsCap: () => null,
        connect: (() => ({ onData: () => {}, onEnd: () => {}, close: upstreamClosed })) as never,
      });
      const ticket = relay.issue({ laneId: "lane-a" });
      const socketListeners = new Map<string, (...args: unknown[]) => void>();
      const socket = {
        send: vi.fn(),
        close: vi.fn(),
        on: (event: string, listener: (...args: unknown[]) => void) => { socketListeners.set(event, listener); },
      };
      expect(await relay.attach(socket as never, { ticket: ticket.ticket, token: ticket.token })).toBe(true);
      const captureStops = () => helper.sent.filter((command) => command.type === "capture-stop").length;

      // The desktop's last lease goes: the renderer's stop carries localViewer.
      await service.stopStream({ laneId: "lane-a", localViewer: true });
      expect(captureStops()).toBe(0);
      expect(service.getStreamStatus({ laneId: "lane-a" }).running).toBe(true);
      expect(service.hasLocalViewer("lane-a")).toBe(false);

      // The phone leaves too: now the relay, which took the stop over, stops it.
      socketListeners.get("close")?.();
      await vi.waitFor(() => expect(service.getStreamStatus({ laneId: "lane-a" }).running).toBe(false));
      expect(captureStops()).toBe(1);
      relay.dispose();

      // With no relay viewer at all, a local stop stops.
      await service.startStream({ deviceUdid: "device-1", laneId: "lane-a", localViewer: true });
      await service.stopStream({ laneId: "lane-a", localViewer: true });
      expect(captureStops()).toBe(2);
    } finally {
      dispose();
    }
  });

  it("the last phone leaving lifts its bitrate cap for the Mac that is still watching", async () => {
    // D11: the cap a remote viewer set stayed on the live encoder after it
    // left, so the Mac's own view ran at the phone's bitrate until a restart.
    const { service, helper, dispose } = setup();
    try {
      await service.startStream({ deviceUdid: "device-1", laneId: "lane-a", localViewer: true });
      const relay = createAppleStreamRelayForService({
        service,
        remoteBitrateKbpsCap: () => 1500,
        hasLocalViewer: (laneId) => service.hasLocalViewer(laneId),
        connect: (() => ({ onData: () => {}, onEnd: () => {}, close: () => {} })) as never,
      });
      const ticket = relay.issue({ laneId: "lane-a" });
      const socketListeners = new Map<string, (...args: unknown[]) => void>();
      const socket = {
        send: vi.fn(),
        close: vi.fn(),
        on: (event: string, listener: (...args: unknown[]) => void) => { socketListeners.set(event, listener); },
      };
      expect(await relay.attach(socket as never, { ticket: ticket.ticket, token: ticket.token })).toBe(true);
      expect(service.getStreamStatus({ laneId: "lane-a" }).bitrateKbps).toBe(1500);
      const sentBefore = helper.sent.length;

      socketListeners.get("close")?.();

      await vi.waitFor(() => expect(service.getStreamStatus({ laneId: "lane-a" }).bitrateKbps).toBeNull());
      const sentAfter = helper.sent.slice(sentBefore);
      expect(sentAfter).toEqual([expect.objectContaining({ type: "capture-start", udid: "device-1", bitrateKbps: 0 })]);
      // Lifted, not stopped: the Mac keeps watching the same capture.
      expect(service.getStreamStatus({ laneId: "lane-a" }).running).toBe(true);
      relay.dispose();
    } finally {
      dispose();
    }
  });

  it("gives the first phone after a helper start its own encoder, and stops only that one when it leaves", async () => {
    // Before the helper's `ready` line there are no capabilities, and the first
    // phone got the Mac's full size local capture, which nobody then stopped.
    const { service, helper, dispose } = setup({ helperCapabilities: ["streamProfiles", "hevc", "forceKeyframe"] });
    try {
      const phone = { deviceUdid: "device-1", laneId: "lane-a", profile: "remote", preferredCodec: "hevc", maxLongEdge: 1600 } as const;
      const started = await service.startStream(phone);
      expect(started.profile).toBe("remote");
      expect(helper.sent.filter((command) => command.type === "capture-start")).toEqual([
        expect.objectContaining({ udid: "device-1", profile: "remote", codec: "hevc", maxLongEdge: 1600 }),
      ]);

      await service.startStream({ deviceUdid: "device-1", laneId: "lane-a", localViewer: true });
      await service.stopStream({ laneId: "lane-a", profile: "remote" });
      expect(helper.sent.filter((command) => command.type === "capture-stop")).toEqual([
        expect.objectContaining({ udid: "device-1", profile: "remote" }),
      ]);
      expect(service.getStreamStatus({ laneId: "lane-a" }).running).toBe(true);

      // And the other way round: the phone's encoder outlives the Mac's.
      await service.startStream(phone);
      await service.stopStream({ laneId: "lane-a", profile: "local" });
      expect(helper.sent.at(-1)).toMatchObject({ type: "capture-stop", profile: "local" });
      expect(service.getStreamStatus({ laneId: "lane-a" }).running).toBe(false);
      await expect(service.requestStreamKeyframe({ laneId: "lane-a", profile: "remote" })).resolves.toEqual({ applied: false });
      expect(helper.sent.at(-1)).toMatchObject({ type: "force-keyframe", profile: "remote" });

      // Remote-only stopStream must still resolve remoteStream.deviceUdid before clearing it.
      await service.stopStream({ laneId: "lane-a" });
      expect(helper.sent.at(-1)).toMatchObject({ type: "capture-stop", udid: "device-1" });
      expect(service.getStreamStatus({ laneId: "lane-a", profile: "remote" }).running).toBe(false);
      // Capping a stopped remote profile must report stopped rather than falling through to local.
      const cappedStopped = await service.capLiveStream({ laneId: "lane-a", profile: "remote", bitrateKbps: 2000 });
      expect(cappedStopped?.running).toBe(false);
    } finally {
      dispose();
    }
  });

  it("compensates with capture-stop if remote stream stops while capLiveStream is in flight", async () => {
    const capGate: { finish: (() => void) | null } = { finish: null };
    const { service, helper, dispose } = setup({
      helperCapabilities: ["streamProfiles", "hevc"],
      helperAnswer: (command) => {
        if (command.type === "capture-start" && command.profile === "remote" && command.bitrateKbps === 1800) {
          return new Promise((resolve) => {
            capGate.finish = () => resolve({ type: "capture-started", url: "http://127.0.0.1:1/stream", token: "t" });
          });
        }
        return undefined;
      },
    });
    try {
      await service.startStream({
        deviceUdid: "device-1",
        laneId: "lane-a",
        profile: "remote",
        preferredCodec: "hevc",
        maxLongEdge: 1600,
        bitrateKbps: 4000,
      });
      const capping = service.capLiveStream({ laneId: "lane-a", profile: "remote", bitrateKbps: 1800 });
      await vi.waitFor(() => expect(capGate.finish).not.toBeNull());
      // Stop remote while capLiveStream's capture-start is still pending.
      await service.stopStream({ laneId: "lane-a", profile: "remote" });
      capGate.finish?.();
      const result = await capping;
      expect(result?.running).toBe(false);
      expect(helper.sent.filter((cmd) => cmd.type === "capture-stop" && cmd.profile === "remote")).toHaveLength(2);
    } finally {
      dispose();
    }
  });

  it("never leaves a live finger down: it lifts one that goes quiet, is replaced or is let go", async () => {
    const { service, helper, dispose } = setup({ helperCapabilities: ["streamProfiles", "liveHinge", "liveTouch"] });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const at = (x: number): [[number, number, number]] => [[0, x, 0.5]];
      const live = () => helper.sent.filter((command) => command.type === "touch-live").map(({ g, p, s }) => [g, p, s]);
      // Nothing goes to a helper that has not said it can take it.
      expect(service.sendLiveTouch("device-1", { g: 1, p: "begin", s: at(0.1) })).toBe(false);
      await service.startStream({ deviceUdid: "device-1", laneId: "lane-a", profile: "remote" });

      expect(service.sendLiveTouch("device-1", { g: 1, p: "begin", s: at(0.1) })).toBe(true);
      service.sendLiveTouch("device-1", { g: 1, p: "move", s: at(0.2) });
      await vi.advanceTimersByTimeAsync(3_999);
      expect(live()).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1);
      // No sample means "where the finger is": an old time would run backwards.
      expect(live().at(-1)).toEqual([1, "end", []]);
      expect(service.sendLiveTouch("device-1", { g: 1, p: "move", s: at(0.3) })).toBe(false);

      service.sendLiveTouch("device-1", { g: 2, p: "begin", s: at(0.4) });
      service.sendLiveTouch("device-1", { g: 3, p: "begin", s: at(0.5) });
      expect(live().slice(-3).map(([g, p]) => [g, p])).toEqual([[2, "begin"], [2, "end"], [3, "begin"]]);
      // The first viewer's late close must not lift the second one's finger.
      expect(service.releaseLiveTouch("device-1", 2)).toBe(false);
      expect(service.releaseLiveTouch("device-1", 3)).toBe(true);
      expect(live().at(-1)).toEqual([3, "end", []]);

      expect(service.sendLiveHinge("device-1", { angle: 0, orientation: "landscape-left" })).toBe(true);
      expect(helper.sent.at(-1)).toEqual({ type: "hinge-live", udid: "device-1", angle: 0, orientationValue: 4 });
    } finally {
      vi.useRealTimers();
      dispose();
    }
  });

  it("liftStreamBitrateCap leaves a cap in place while a remote viewer still watches, and sends nothing when there is none", async () => {
    const { service, helper, dispose } = setup();
    try {
      await service.startStream({ deviceUdid: "device-1", laneId: "lane-a", localViewer: true });
      const sentBefore = helper.sent.length;
      await service.liftStreamBitrateCap({ laneId: "lane-a" });
      expect(helper.sent.length).toBe(sentBefore);

      await service.startStream({ deviceUdid: "device-1", laneId: "lane-a", bitrateKbps: 1500 });
      service.setRemoteViewerProbe({ watching: () => true, adopt: () => {} });
      const sentWithCap = helper.sent.length;
      await service.liftStreamBitrateCap({ laneId: "lane-a" });
      expect(helper.sent.length).toBe(sentWithCap);
      expect(service.getStreamStatus({ laneId: "lane-a" }).bitrateKbps).toBe(1500);
    } finally {
      dispose();
    }
  });

  it("a phone that rejoins while the cap is being lifted keeps its cap", async () => {
    // L6: the lift cleared the cap only after the helper answered, so a rejoin
    // during that wait saw its own cap still recorded, sent nothing, and then
    // watched uncapped once the lift landed.
    const lift: { finish: (() => void) | null } = { finish: null };
    const { service, helper, dispose } = setup({
      helperAnswer: (command) => (command.type === "capture-start" && command.bitrateKbps === 0
        ? new Promise((resolve) => { lift.finish = () => resolve({ type: "capture-started" }); })
        : undefined),
    });
    try {
      await service.startStream({ deviceUdid: "device-1", laneId: "lane-a", localViewer: true });
      await service.startStream({ deviceUdid: "device-1", laneId: "lane-a", bitrateKbps: 1500 });
      const lifting = service.liftStreamBitrateCap({ laneId: "lane-a" });
      await vi.waitFor(() => expect(lift.finish).not.toBeNull());

      await service.startStream({ deviceUdid: "device-1", laneId: "lane-a", bitrateKbps: 1500 });
      lift.finish?.();
      await lifting;

      const caps = helper.sent
        .filter((command) => command.type === "capture-start")
        .map((command) => command.bitrateKbps ?? null);
      expect(caps.slice(-2)).toEqual([0, 1500]);
      expect(service.getStreamStatus({ laneId: "lane-a" }).bitrateKbps).toBe(1500);
    } finally {
      dispose();
    }
  });

  it("a viewer arriving while the device is booting waits for it instead of refusing or booting again", async () => {
    const { service, calls, devices, dispose } = setup();
    try {
      devices.find((device) => device.udid === "device-2")!.state = "Booting";
      const status = await service.startStream({ deviceUdid: "device-2", laneId: "lane-a" });
      expect(status.running).toBe(true);
      expect(calls).not.toContain("xcrun simctl boot device-2");
      expect(calls).toContain("xcrun simctl bootstatus device-2 -b");
    } finally {
      dispose();
    }
  });

  it("a takeover MOVES the device: the losing lane is released, not powered off", async () => {
    const { service, calls, events, dispose } = setup();
    try {
      // Lane A owns device-2 and is streaming it.
      await service.deviceStart({ laneId: "lane-a", udid: "device-2", chatSessionId: "chat-a" });
      expect(service.getStreamStatus({ laneId: "lane-a" }).running).toBe(true);

      // Lane B takes it over — the picker's "Take over…", behind its
      // confirmation, is exactly this call.
      const status = await service.deviceStart({ laneId: "lane-b", udid: "device-2", chatSessionId: "chat-b" });
      expect(status.deviceUdid).toBe("device-2");

      // Exactly one lane owns it. Before the move, both did — and either could
      // have powered it off or deleted it under the other.
      const mine = await service.deviceList({ laneId: "lane-b", installed: false });
      expect(mine.lane).toMatchObject({ udid: "device-2", laneId: "lane-b" });
      expect(mine.owners).toEqual([
        { udid: "device-2", laneId: "lane-b", laneName: null, origin: "attached", mine: true },
      ]);
      const theirs = await service.deviceList({ laneId: "lane-a", installed: false });
      expect(theirs.lane).toBeNull();

      // The losing lane's live view and session claim are gone.
      expect(service.getStreamStatus({ laneId: "lane-a" }).running).toBe(false);
      expect((await service.getStatus({ laneId: "lane-a" })).activeSession).toBeNull();
      expect(events).toContainEqual(expect.objectContaining({
        type: "apple.device.state",
        laneId: "lane-a",
        udid: "device-2",
        phase: "released",
      }));

      // The simulator itself keeps running: the lane taking it over is about to
      // stream the same device, and a takeover that hands over a powered-off
      // device is not a takeover.
      expect(calls).not.toContain("xcrun simctl shutdown device-2");
      expect(service.getStreamStatus({ laneId: "lane-b" }).running).toBe(true);
    } finally {
      dispose();
    }
  });

  it("deviceStop ends the device's recording before it powers the device off", async () => {
    // A recording outlived its device's power cycle on 2026-09-22, and every
    // later `record-start` on the device was refused until the helper was killed.
    let sentAtShutdown: string[] = [];
    const { service, calls, helper, dispose } = setup({
      onShutdown: () => { sentAtShutdown = helper.sent.map((command) => `${String(command.type)} ${String(command.udid ?? "")}`); },
    });
    try {
      await service.deviceStart({ laneId: "lane-a", udid: "device-2" });
      await service.recordStart({ laneId: "lane-a" });

      await service.deviceStop({ laneId: "lane-a" });

      expect(calls).toContain("xcrun simctl shutdown device-2");
      expect(sentAtShutdown).toContain("record-stop device-2");
    } finally {
      dispose();
    }
  });

  it("deviceStop resets the helper's session for the device before it powers it off", async () => {
    // 2026-09-23, live on a MacBook: a lane simulator was powered off and
    // booted again under a helper that stayed up, and every tap afterwards
    // answered ok in ~11 ms while the screen never changed. The helper's HID
    // client was bound to the old boot.
    let sentAtShutdown: string[] = [];
    const { service, calls, helper, dispose } = setup({
      onShutdown: () => { sentAtShutdown = helper.sent.map((command) => `${String(command.type)} ${String(command.udid ?? "")}`); },
    });
    try {
      await service.deviceStart({ laneId: "lane-a", udid: "device-2" });

      await service.deviceStop({ laneId: "lane-a" });

      expect(calls).toContain("xcrun simctl shutdown device-2");
      expect(sentAtShutdown).toContain("device-reset device-2");
    } finally {
      dispose();
    }
  });

  it("booting a device that was off resets its helper session; an already-booted device keeps it", async () => {
    let sentAtBoot: string[] | null = null;
    const { service, helper, dispose } = setup({
      onBoot: (udid) => {
        if (udid === "device-2") sentAtBoot = helper.sent.map((command) => `${String(command.type)} ${String(command.udid ?? "")}`);
      },
    });
    const resetsFor = (udid: string) => helper.sent.filter((command) => command.type === "device-reset" && command.udid === udid).length;
    try {
      // The helper is up and driving device-2 — the state the live bug began in.
      await service.deviceStart({ laneId: "lane-a", udid: "device-2" });
      await service.deviceStop({ laneId: "lane-a" });
      const resetsAfterStop = resetsFor("device-2");

      // The power cycle: device-2 boots again.
      await service.deviceStart({ laneId: "lane-a" });

      // One more reset, sent AFTER the boot (not before it) and before the
      // new capture, so the capture and every later tap get a fresh session.
      expect(resetsFor("device-2")).toBe(resetsAfterStop + 1);
      expect(sentAtBoot).not.toBeNull();
      const lastReset = helper.sent.map((command) => `${String(command.type)} ${String(command.udid ?? "")}`).lastIndexOf("device-reset device-2");
      expect(lastReset).toBeGreaterThanOrEqual(sentAtBoot!.length);
      const lastCapture = helper.sent.map((command) => `${String(command.type)} ${String(command.udid ?? "")}`).lastIndexOf("capture-start device-2");
      expect(lastCapture).toBeGreaterThan(lastReset);

      // device-1 was never off: its session is left alone.
      await service.startStream({ laneId: "lane-b", deviceUdid: "device-1" });
      expect(resetsFor("device-1")).toBe(0);
    } finally {
      dispose();
    }
  });

  it("a helper restart stops every lane's stream and the next startStream opens a fresh capture", async () => {
    // 2026-09-23, live: after the helper restarted, getStreamStatus still said
    // running with the dead pid and port, and startStream reused it, so every
    // viewer got a dead port until someone called stopStream.
    const { service, helper, events, dispose } = setup();
    const captureStarts = () => helper.sent.filter((command) => command.type === "capture-start").length;
    try {
      await service.startStream({ laneId: "lane-a", deviceUdid: "device-1", localViewer: true });
      expect(service.getStreamStatus({ laneId: "lane-a" })).toMatchObject({ running: true, helperPid: 4321 });
      expect(service.hasLocalViewer("lane-a")).toBe(true);
      expect(captureStarts()).toBe(1);

      const active = vi.spyOn(capture, "isSentryActive").mockReturnValue(true);
      const report = vi.spyOn(capture, "captureProblem").mockImplementation(() => {});
      try {
        helper.emit({ type: "helper-exited", hadPending: false, pid: 4321, code: null, signal: "SIGKILL" });
        expect(report.mock.calls.map(([, context]) => context?.fingerprint)).toEqual([["brain", "child_exit", "simulator_signal"]]);
      } finally {
        report.mockRestore();
        active.mockRestore();
      }

      expect(service.getStreamStatus({ laneId: "lane-a" })).toMatchObject({ running: false, helperPid: null });
      expect(service.hasLocalViewer("lane-a")).toBe(false);
      expect(events).toContainEqual(expect.objectContaining({
        type: "stream-stopped",
        status: expect.objectContaining({ deviceUdid: "device-1", running: false }),
      }));

      const restarted = await service.startStream({ laneId: "lane-a", deviceUdid: "device-1" });
      expect(restarted.running).toBe(true);
      expect(captureStarts()).toBe(2);
    } finally {
      dispose();
    }
  });

  it("starts a fresh stream when the recorded helper PID is stale", async () => {
    // The second guard: even if no exit event reached the service, a status
    // whose helperPid is not the live helper's points at a dead port.
    let livePid = 4321;
    const { service, helper, dispose } = setup({ helperPid: () => livePid });
    const captureStarts = () => helper.sent.filter((command) => command.type === "capture-start").length;
    try {
      await service.startStream({ laneId: "lane-a", deviceUdid: "device-1" });
      // Same helper: the fast path is still taken.
      await service.startStream({ laneId: "lane-a", deviceUdid: "device-1" });
      expect(captureStarts()).toBe(1);

      livePid = 9876;
      const status = await service.startStream({ laneId: "lane-a", deviceUdid: "device-1" });

      expect(captureStarts()).toBe(2);
      expect(status.helperPid).toBe(9876);
    } finally {
      dispose();
    }
  });

  it("a takeover ends the losing lane's recording", async () => {
    const { service, helper, dispose } = setup();
    try {
      await service.deviceStart({ laneId: "lane-a", udid: "device-2", chatSessionId: "chat-a" });
      await service.recordStart({ laneId: "lane-a", chatSessionId: "chat-a" });

      await service.deviceStart({ laneId: "lane-b", udid: "device-2", chatSessionId: "chat-b" });

      expect(helper.sent).toContainEqual({ type: "record-stop", udid: "device-2" });
    } finally {
      dispose();
    }
  });

  it("deleting a lane's created device powers it off once, through the power path", async () => {
    let sentAtShutdown: string[] = [];
    const { service, calls, helper, dispose } = setup({
      onShutdown: () => { sentAtShutdown = helper.sent.map((command) => `${String(command.type)} ${String(command.udid ?? "")}`); },
    });
    try {
      await service.deviceStart({ laneId: "lane-a", create: { runtime: "iOS 26.3", deviceType: "iPhone 17 Pro" } });
      calls.length = 0;

      const deleted = await service.deviceDelete({ laneId: "lane-a", ignoreOwnership: true });
      expect(deleted.deleted).toMatchObject({ udid: "device-created", extra: false });

      // One shutdown, not the power path's plus a raw one from the registry.
      expect(calls.filter((call) => call === "xcrun simctl shutdown device-created")).toHaveLength(1);
      // The helper was reset before the power went.
      expect(sentAtShutdown).toContain("device-reset device-created");
      const shutdownAt = calls.indexOf("xcrun simctl shutdown device-created");
      const deleteAt = calls.indexOf("xcrun simctl delete device-created");
      expect(deleteAt).toBeGreaterThan(shutdownAt);
      expect((await service.deviceList({ laneId: "lane-a", installed: false })).lane).toBeNull();
      // A second delete finds nothing, and names what it was asked for.
      expect(await service.deviceDelete({ laneId: "lane-a", ignoreOwnership: true })).toEqual({ deleted: null });
      expect(await service.deviceDelete({ laneId: "lane-a", udid: "device-created", ignoreOwnership: true }))
        .toEqual({ deleted: null, notFound: "device-created" });
    } finally {
      dispose();
    }
  });

  it("an agent drives its lane's extra device by --device, never another lane's, and lane-only verbs refuse it", async () => {
    const { service, calls, helper, dispose } = setup();
    try {
      const own = await service.deviceCreate({ laneId: "lane-a" });
      const extra = await service.deviceCreate({ laneId: "lane-a", deviceType: "iPhone 17", extra: true });
      const otherLanes = await service.deviceCreate({ laneId: "lane-b", extra: true });
      expect([own.udid, extra.udid, otherLanes.udid]).toEqual(["device-created", "device-created-2", "device-created-3"]);
      // An extra comes up booted; it is never the lane's own device.
      expect(extra.extra).toBe(true);
      expect(calls).toContain("xcrun simctl boot device-created-2");
      expect((await service.deviceList({ laneId: "lane-a", installed: false })).lane?.udid).toBe("device-created");

      // Named by udid or by name, input lands on the extra.
      await service.tap({ laneId: "lane-a", deviceUdid: extra.udid, x: 1, y: 1, agentCaller: true } as never);
      await service.tap({ laneId: "lane-a", deviceUdid: extra.name, x: 1, y: 1, agentCaller: true } as never);
      expect(helper.sent.filter((command) => command.type === "touch").map((command) => command.udid))
        .toEqual(["device-created-2", "device-created-2", "device-created-2", "device-created-2"]);
      // Another lane's extra is foreign.
      await expect(service.tap({ laneId: "lane-a", deviceUdid: otherLanes.udid, x: 1, y: 1, agentCaller: true } as never))
        .rejects.toThrow(/APPLE_DEVICE_NOT_LANE_OWNED/);
      // The lane's live view, stop and recordings stay on its own device.
      for (const refused of [
        () => service.startStream({ laneId: "lane-a", deviceUdid: extra.udid, agentCaller: true } as never),
        () => service.deviceStop({ laneId: "lane-a", udid: extra.udid, agentCaller: true } as never),
        () => service.recordStart({ laneId: "lane-a", deviceUdid: extra.udid, agentCaller: true } as never),
      ]) {
        await expect(refused()).rejects.toThrow(/APPLE_DEVICE_IS_EXTRA/);
      }
      expect(calls).not.toContain("xcrun simctl shutdown device-created-2");

      // device-delete --device deletes the extra and leaves the lane's own device.
      expect(await service.deviceDelete({ laneId: "lane-a", udid: extra.udid, ignoreOwnership: true }))
        .toEqual({ deleted: { udid: extra.udid, name: extra.name, extra: true } });
      expect(calls).toContain("xcrun simctl delete device-created-2");
      expect(calls).not.toContain("xcrun simctl delete device-created");
      const after = await service.deviceList({ laneId: "lane-a", installed: false });
      expect(after.lane?.udid).toBe("device-created");
      expect(after.extras).toEqual([]);
    } finally {
      dispose();
    }
  });

  // An open pane starts the live view again after every stop, so promote ends
  // it itself. Another chat's video is work: ending it would cut it short.
  it("device-promote ends the live view itself, and refuses while another chat records", async () => {
    const { service, helper, dispose } = setup();
    const sentStops = () => helper.sent.filter((command) => command.type === "record-stop");
    try {
      const own = await service.deviceCreate({ laneId: "lane-a" });
      const extra = await service.deviceCreate({ laneId: "lane-a", deviceType: "iPhone 17", extra: true });
      await service.deviceStart({ laneId: "lane-a", chatSessionId: "chat-a" });
      await service.recordStart({ laneId: "lane-a", chatSessionId: "chat-b" });
      const promote = () => service.devicePromote({ laneId: "lane-a", device: extra.udid, chatSessionId: "chat-a", agentCaller: true });

      await expect(promote()).rejects.toThrow(/APPLE_LANE_DEVICE_BUSY.*another chat's recording/);
      expect(sentStops()).toEqual([]);
      expect(service.getStreamStatus({ laneId: "lane-a" }).running).toBe(true);
      expect((await service.deviceList({ laneId: "lane-a", installed: false })).lane?.udid).toBe(own.udid);

      await service.recordStop({ laneId: "lane-a", chatSessionId: "chat-b" });
      expect(await promote()).toMatchObject({ device: { udid: extra.udid }, previous: { udid: own.udid }, previousKeptAs: "extra", stopped: ["the live view"] });
      expect(service.getStreamStatus({ laneId: "lane-a" }).running).toBe(false);
    } finally {
      dispose();
    }
  });

  it("an agent's deviceStart never takes a simulator its lane does not own", async () => {
    const { service, calls, phases, helper, dispose } = setup();
    try {
      // Before the lane has a device, driving verbs refuse instead of falling
      // back to the first booted iPhone (device-1), and a foreign udid is refused.
      await expect(service.tap({ laneId: "lane-f", x: 1, y: 1, agentCaller: true } as never))
        .rejects.toThrow(/no Apple device yet/);
      await expect(service.screenshot({ laneId: "lane-f", deviceUdid: "device-1", agentCaller: true } as never))
        .rejects.toThrow(/APPLE_DEVICE_NOT_LANE_OWNED: .*already running/);
      expect(helper.sent.filter((command) => command.type === "touch")).toEqual([]);
      // A device that another lane holds remains unavailable to this agent.
      await service.deviceStart({ laneId: "lane-a", udid: "device-2" });
      const phasesBeforeRefusals = phases();
      for (const refused of [
        () => service.deviceStart({ laneId: "lane-f", udid: "device-2", agentCaller: true }),
        () => service.deviceAttach({ laneId: "lane-f", simulator: "device-2", agentCaller: true }),
      ]) {
        await expect(refused()).rejects.toThrow(/APPLE_DEVICE_NOT_LANE_OWNED/);
      }
      expect((await service.deviceList({ laneId: "lane-f", installed: false })).lane).toBeNull();
      expect(phases()).toEqual(phasesBeforeRefusals);
      expect(calls).not.toContain("xcrun simctl boot device-1");

      // An agent may attach a named simulator that no lane holds, even if it
      // is already booted by an external tool such as xcodebuild.
      const attached = await service.deviceAttach({ laneId: "lane-g", simulator: "device-1", agentCaller: true });
      expect(attached).toMatchObject({ laneId: "lane-g", udid: "device-1", origin: "attached" });

      // With no device, the lane creates and boots its own empty simulator.
      const status = await service.deviceStart({ laneId: "lane-f", agentCaller: true });
      expect(status.deviceUdid).toBe("device-created");
      expect(calls.some((call) => call.startsWith("xcrun simctl create DAEX · lane-f "))).toBe(true);
      expect(calls.filter((call) => call.startsWith("xcrun simctl boot "))).toEqual(["xcrun simctl boot device-2", "xcrun simctl boot device-created"]);

      // Its own device, by udid, is fine.
      const again = await service.deviceStart({ laneId: "lane-f", udid: "device-created", agentCaller: true });
      expect(again.deviceUdid).toBe("device-created");

      // Once it has one, an agent's input lands on it and only on it.
      await service.tap({ laneId: "lane-f", x: 1, y: 1, agentCaller: true } as never);
      expect(helper.sent.filter((command) => command.type === "touch").map((command) => command.udid))
        .toEqual(["device-created", "device-created"]);
      await expect(service.tap({ laneId: "lane-f", deviceUdid: "device-1", x: 1, y: 1, agentCaller: true } as never))
        .rejects.toThrow(/APPLE_DEVICE_NOT_LANE_OWNED/);
      await expect(service.deviceStop({ laneId: "lane-f", udid: "device-1", agentCaller: true } as never))
        .rejects.toThrow(/APPLE_DEVICE_NOT_LANE_OWNED/);
      expect(calls).not.toContain("xcrun simctl shutdown device-1");
    } finally {
      dispose();
    }
  });
});

describe("expo skills for an agent naming a folder", () => {
  it("uses a standalone folder or the agent's own lane, never another lane of the project", async () => {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "daex-expo-skills-")));
    const project = path.join(base, "project");
    const ownLane = path.join(project, ".ade", "worktrees", "lane-own");
    const otherLane = path.join(project, ".ade", "worktrees", "lane-other");
    // Some test runners put TEMP inside a real DAEX worktree. End ancestor
    // discovery at the fixture boundary, preserving every path within it.
    const dirname = path.dirname;
    const boundary = vi.spyOn(path, "dirname").mockImplementation((p) => p === base ? base : dirname(p));
    const standalone = path.join(base, "standalone-app");
    for (const dir of [ownLane, otherLane, standalone]) fs.mkdirSync(dir, { recursive: true });
    const service = createIosSimulatorService({
      projectRoot: project,
      logger: noopLogger,
      resolveLaneWorktreePath: (laneId) => (laneId === "lane-own" ? ownLane : otherLane),
    });
    try {
      // Before: the folder was dropped for agents, so the lane root was checked instead.
      await expect(service.expoSkillsSync({ agentCaller: true, laneId: "lane-own", projectRoot: standalone }))
        .rejects.toThrow(new RegExp(`No Expo app in ${standalone.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
      await expect(service.expoSkillsSync({ agentCaller: true, laneId: "lane-own", projectRoot: otherLane }))
        .rejects.toThrow(/not your lane's worktree/);
      await expect(service.expoSkillsSync({ agentCaller: true, laneId: "lane-own", projectRoot: ownLane }))
        .rejects.toThrow(new RegExp(`No Expo app in ${ownLane.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    } finally {
      boundary.mockRestore();
      await service.dispose?.();
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("CUA engine fixes (O-12, O-14, O-15, L-08)", () => {
  it("routes swipe and touchPath to single-IPC native helper verbs, checks effects on scroll/longPress/pressButton/typeText, and enforces editable focus allowlist", async () => {
    const platform = vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-ios-cua-"));
    const { run } = simulatorRunMock();
    const reset = __testSetIosSimulatorProcessHooks({ run, commandExists: () => true });
    let frame = 1;
    let focusedResponse: Record<string, unknown> = {
      supported: true,
      element: { type: "Group", AXLabel: "Container", frame: { x: 0, y: 0, width: 390, height: 844 } },
    };
    const helper = fakeSimHelper({
      onSend(command) {
        if (command.type === "ax-focused") return focusedResponse;
        if (command.type === "input-frame") return { hash: String(frame) };
        if (command.type === "swipe") {
          frame += 1;
          return { swiped: true, points: 19, dispatchMs: 182, droppedMoves: 0, changed: true };
        }
        if (command.type === "touch-path") {
          frame += 1;
          return { points: 3, dispatchMs: 36, droppedMoves: 1, changed: true };
        }
        if (command.type === "scroll") {
          frame += 1;
          return command.checkEffect ? { scrolled: true, changed: true } : {};
        }
        if (command.type === "button" || command.type === "type") {
          frame += 1;
          return {};
        }
        if (command.type === "touch" && command.phase === "end") {
          frame += 1;
          return {};
        }
        return {};
      },
    });
    const restore = __testSetIosSimulatorHelperFactory(() => helper.client);
    const service = createIosSimulatorService({ projectRoot, logger: noopLogger, resolveLaneWorktreePath: () => projectRoot });
    try {
      const device = { laneId: "lane-a", deviceUdid: "device-1" };

      // Single-IPC native swipe + touchPath with timing & droppedMoves metadata.
      await expect(service.swipe({ ...device, startX: 300, startY: 400, endX: 60, endY: 400 }))
        .resolves.toMatchObject({ ok: true, action: "swipe", effect: { status: "observed", changed: true } });
      expect(helper.sent.some((cmd) => cmd.type === "swipe" && cmd.checkEffect === true)).toBe(true);

      await expect(service.touchPath({
        ...device,
        points: [{ x: 20, y: 30, atMs: 0 }, { x: 50, y: 60, atMs: 16 }, { x: 90, y: 100, atMs: 32 }],
      })).resolves.toMatchObject({ ok: true, action: "touch-path", points: 3, dispatchMs: 36, droppedMoves: 1, effect: { status: "observed", changed: true } });

      // Scroll, longPress, and pressButton report screen effect checks.
      await expect(service.scroll({ ...device, direction: "down", amount: 300 }))
        .resolves.toMatchObject({ ok: true, action: "scroll", effect: { status: "observed", changed: true } });
      await expect(service.longPress({ ...device, x: 50, y: 50, durationMs: 100 }))
        .resolves.toMatchObject({ ok: true, action: "long-press", effect: { status: "observed", changed: true } });
      await expect(service.pressButton({ ...device, name: "home" }))
        .resolves.toMatchObject({ ok: true, effect: { status: "observed", changed: true } });

      // Focus allowlist rejects non-editable container roles (Group/Cell/ScrollArea) that slipped past old denylist.
      await expect(service.typeText({ ...device, text: "nope" })).rejects.toThrow(/focus/);

      // Focus allowlist accepts SearchField and reports effect.
      focusedResponse = {
        supported: true,
        element: { type: "SearchField", AXLabel: "Search", frame: { x: 10, y: 10, width: 200, height: 40 } },
      };
      await expect(service.typeText({ ...device, text: "hello" }))
        .resolves.toMatchObject({ ok: true, focus: "field", effect: { status: "observed", changed: true } });

      // Unsupported focus check surfaces explicit warning instead of failing open silently.
      focusedResponse = { supported: false, element: null };
      await expect(service.typeText({ ...device, text: "warned" }))
        .resolves.toMatchObject({ ok: true, focus: "unsupported", warning: expect.stringMatching(/unsupported/i) });
    } finally {
      service.dispose();
      restore();
      reset();
      platform.mockRestore();
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it("reuses unchanged IOSurface screenshots, supports --no-screenshot AX-only snapshots, and exposes settle/watchFrame", async () => {
    const platform = vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-ios-fast-"));
    const { run } = simulatorRunMock();
    const reset = __testSetIosSimulatorProcessHooks({ run, commandExists: () => true });
    const minimalPng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    );
    let screenshotWrites = 0;
    const helper = fakeSimHelper({
      onSend(command) {
        if (command.type === "screenshot") {
          if (command.ifUnchangedHash === "h1" && command.ifUnchangedSeq === 1) {
            return { screenAligned: true, unchanged: true, path: command.path, width: 1, height: 1, frameSeq: 1, hash: "h1" };
          }
          screenshotWrites += 1;
          fs.writeFileSync(String(command.path), minimalPng);
          return { screenAligned: true, unchanged: false, path: command.path, width: 1, height: 1, frameSeq: 1, hash: "h1" };
        }
        if (command.type === "ax-describe") {
          return {
            tree: JSON.stringify([{ type: "Application", AXLabel: "Settings", frame: { x: 0, y: 0, width: 393, height: 852 }, children: [] }]),
            pointWidth: 393,
            pointHeight: 852,
            scale: 3,
            frameSeq: 1,
            frameHash: "h1",
          };
        }
        if (command.type === "settle") {
          return { settled: true, changed: true, frameSeq: 2, hash: "h2", elapsedMs: 96, changes: 2, quietMs: 120 };
        }
        if (command.type === "watch-frame") {
          return { changed: true, settled: true, frameSeq: 3, hash: "h3", elapsedMs: 44 };
        }
        return {};
      },
    });
    const restore = __testSetIosSimulatorHelperFactory(() => helper.client);
    const service = createIosSimulatorService({ projectRoot, logger: noopLogger, resolveLaneWorktreePath: () => projectRoot });
    try {
      const device = { laneId: "lane-a", deviceUdid: "device-1", projectRoot };
      // First screenshot uses IOSurface directly (zero `xcrun simctl io screenshot` calls).
      const shot1 = await service.screenshot({ ...device, proof: false });
      expect(shot1.frameSeq).toBe(1);
      expect(shot1.frameHash).toBe("h1");
      expect(shot1.unchanged).toBeUndefined();
      expect(screenshotWrites).toBe(1);
      expect(run.mock.calls.some(([, args]) => Array.isArray(args) && args.includes("screenshot"))).toBe(false);

      // Second screenshot on unchanged frame short-circuits PNG encoding and reuses the cached file.
      const shot2 = await service.screenshot({ ...device, proof: false });
      expect(shot2.unchanged).toBe(true);
      expect(shot2.filePath).toBe(shot1.filePath);
      expect(screenshotWrites).toBe(1);

      // AX-only snapshot (`includeScreenshot: false`) skips screenshot capture and returns frameSeq/frameHash.
      const snap = await service.getScreenSnapshot({ ...device, includeScreenshot: false });
      expect(snap.screenshot).toBeNull();
      expect(snap.screen).toEqual({ width: 393, height: 852, scale: 3 });
      expect(snap.frameSeq).toBe(1);
      expect(snap.frameHash).toBe("h1");

      // Event-driven settle & watchFrame pass through cleanly.
      await expect(service.settle({ ...device, quietMs: 120, timeoutMs: 2000, waitForChange: true }))
        .resolves.toMatchObject({ ok: true, settled: true, changed: true, frameSeq: 2, hash: "h2", elapsedMs: 96 });
      await expect(service.watchFrame({ ...device, sinceHash: "h2", timeoutMs: 2000, settleMs: 60 }))
        .resolves.toMatchObject({ ok: true, changed: true, settled: true, frameSeq: 3, hash: "h3", elapsedMs: 44 });
    } finally {
      service.dispose();
      restore();
      reset();
      platform.mockRestore();
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it("detects Safari error, loading_stalled, blank, and loaded webDiagnostics and enforces editable role allowlist", () => {
    const mk = (id: string, role: string, label: string | null, value: string | null = null, extra: Record<string, unknown> = {}) => ({
      id,
      source: "accessibility" as const,
      layer: "accessibility" as const,
      role,
      elementType: role,
      label,
      value,
      identifier: (extra.identifier as string | null) ?? null,
      frame: (extra.frame as { x: number; y: number; width: number; height: number }) ?? { x: 0, y: 100, width: 390, height: 600 },
      pixelFrame: { x: 0, y: 300, width: 1170, height: 1800 },
      componentId: null,
      sourceFile: null,
      sourceLine: null,
      metadata: (extra.metadata as Record<string, unknown>) ?? {},
    });

    // Network/DNS error
    expect(detectIosWebDiagnostics([
      mk("0", "Application", "Safari"),
      mk("0.1", "TextField", "Address", "https://bad.invalid", { identifier: "Address" }),
      mk("0.2", "StaticText", "Safari cannot open the page because the server cannot be found."),
    ])).toMatchObject({ state: "error", url: "https://bad.invalid" });

    // Stalled/loading (ProgressIndicator + Stop)
    expect(detectIosWebDiagnostics([
      mk("0", "Application", "Safari"),
      mk("0.1", "ProgressIndicator", null, "40%", { frame: { x: 0, y: 90, width: 200, height: 3 } }),
      mk("0.2", "Button", "Stop", null, { identifier: "StopButton" }),
    ])).toMatchObject({ state: "loading_stalled" });

    // Blank WebArea
    expect(detectIosWebDiagnostics([
      mk("0", "Application", "Safari"),
      mk("0.1", "WebArea", null, null, { frame: { x: 0, y: 100, width: 390, height: 650 } }),
    ])).toMatchObject({ state: "blank" });

    // Loaded WebArea
    expect(detectIosWebDiagnostics([
      mk("0", "Application", "Safari"),
      mk("0.1", "WebArea", null, null, { frame: { x: 0, y: 100, width: 390, height: 650 } }),
      mk("0.1.0", "Heading", "Example Domain", null, { frame: { x: 20, y: 140, width: 300, height: 40 } }),
    ])).toMatchObject({ state: "loaded" });

    // Strict editable allowlist
    expect(isEditableIosElement(mk("1", "Group", "Card"))).toBe(false);
    expect(isEditableIosElement(mk("2", "Cell", "Row"))).toBe(false);
    expect(isEditableIosElement(mk("3", "TextView", "Notes"))).toBe(true);
    expect(isEditableIosElement(mk("4", "Group", "Custom", null, { metadata: { editable: true } }))).toBe(true);
  });
});
