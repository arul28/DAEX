import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { createMacDesktopInput, type MacDesktopInputDeps } from "./macDesktopInput";
import { buildMacDesktopDomainService, type MacDesktopActionRuntime } from "./macDesktopActionDomain";
import type { MacDesktopObservation } from "../../../shared/types/macDesktop";
import {
  createMacDesktopObservations,
  MAC_DESKTOP_OBSERVATION_CACHE_DIR,
  MAC_DESKTOP_OBSERVATION_RETENTION,
} from "./macDesktopObservations";
import { resolveProjectAdeDir } from "../../../shared/adeDirNames";
import { createMacDesktopRecording, type MacDesktopRecordingDeps } from "./macDesktopRecording";
// Windows needs Developer Mode or admin rights for a directory symlink, but
// not for a junction. Node reads a junction as a symlink, as ADE sees one.
const DIRECTORY_LINK_TYPE = process.platform === "win32" ? "junction" : "dir";


function makeRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "ade-mac-desktop-obs-"));
}

function observation(id: string, elementCount = 2): MacDesktopObservation {
  return {
    id,
    laneId: "lane-1",
    capturedAt: new Date(0).toISOString(),
    screenshotPath: "/tmp/does-not-exist.png",
    mapPath: null,
    display: { width: 2560, height: 1440, scale: 2 },
    windows: [],
    elements: Array.from({ length: elementCount }, (_, index) => ({
      index,
      handle: `${id}:e:${index}`,
      role: "AXButton",
      subrole: null,
      title: `Button ${index}`,
      label: null,
      value: null,
      identifier: null,
      help: null,
      enabled: true,
      focused: false,
      actions: ["AXPress"],
      frame: { x: 0, y: 0, width: 10, height: 10 },
      center: { x: 5, y: 5 },
      windowId: 1,
      pid: 10,
      parentIndex: null,
    })),
    elementCount,
    truncated: false,
    caption: null,
  };
}

it("files a recording once, under the caption its stop names, also when another stop had already ended it", async () => {
  const root = makeRoot();
  const clip = path.join(root, "clip.mp4");
  const engine = {
    id: "chromium",
    canRead: () => true,
    analyze: async () => ({ version: 1, width: 640, height: 480, durationSeconds: 1, frames: [{ t: 0, changed: 1 }] }),
    render: async ({ output }: { output: string }) => {
      fs.writeFileSync(output, "demo");
      return { bytes: 4, durationSeconds: 1, frames: 1 };
    },
  };
  const titles: Array<string | null | undefined> = [];
  const recording = createMacDesktopRecording({
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    now: () => Date.now(),
    isDarwin: false,
    seatPlatform: "linux",
    emit: () => {},
    observations: createMacDesktopObservations({
      projectRoot: root,
      ingestArtifacts: (request) => {
        titles.push(...request.inputs.map((input) => input.title));
        return { artifacts: [{ id: `proof-${titles.length}` }], links: [] } as never;
      },
    }),
    ensureProvider: async () => ({
      startRecording: async () => ({}),
      stopRecording: async () => {
        fs.writeFileSync(clip, "video");
        return { filePath: clip, durationMs: 1_000 };
      },
    }),
    demoEngines: { engines: () => [engine] },
    activeProvider: () => null,
    requireDisplay: () => {},
    assertPermission: () => {},
    recordingNotRunning: () => new Error("not running"),
  } as unknown as MacDesktopRecordingDeps);

  await recording.startRecording({ laneId: "lane-1", chatSessionId: "chat-1" });
  const [, second, third] = await Promise.all([
    recording.stopRecording({ laneId: "lane-1" }),
    recording.stopRecording({ laneId: "lane-1", caption: "Saved dialog" }),
    recording.stopRecording({ laneId: "lane-1", caption: "Saved dialog again" }),
  ]);
  expect(second).toMatchObject({ caption: "Saved dialog", proofArtifactId: "proof-1" });
  expect(third.proofArtifactId).toBe("proof-1");

  await recording.startRecording({ laneId: "lane-1", caption: "Before", chatSessionId: "chat-1" });
  await expect(recording.stopRecording({ laneId: "lane-1", caption: "After" })).resolves.toMatchObject({ caption: "After" });
  expect(titles).toEqual(["Saved dialog", "After"]);
});

describe("macDesktopObservations handles", () => {
  it("resolves a handle from a retained observation", () => {
    const store = createMacDesktopObservations({ projectRoot: makeRoot() });
    store.remember(observation("obs-abc"));
    const resolved = store.resolveHandle("lane-1", "obs-abc:e:1");
    expect(resolved.element.title).toBe("Button 1");
    expect(resolved.observation.id).toBe("obs-abc");
  });

  it("refuses a handle whose observation has aged out", () => {
    const store = createMacDesktopObservations({ projectRoot: makeRoot() });
    store.remember(observation("obs-old"));
    for (let index = 0; index < MAC_DESKTOP_OBSERVATION_RETENTION; index += 1) {
      store.remember(observation(`obs-${index}`));
    }
    expect(() => store.resolveHandle("lane-1", "obs-old:e:0")).toThrowError(/MAC_DESKTOP_HANDLE_EXPIRED|no longer holds/);
    try {
      store.resolveHandle("lane-1", "obs-old:e:0");
    } catch (error) {
      expect((error as { code?: string }).code).toBe("MAC_DESKTOP_HANDLE_EXPIRED");
    }
  });

  it("refuses an element index that is not in its observation", () => {
    const store = createMacDesktopObservations({ projectRoot: makeRoot() });
    store.remember(observation("obs-abc", 2));
    try {
      store.resolveHandle("lane-1", "obs-abc:e:9");
      throw new Error("expected a refusal");
    } catch (error) {
      expect((error as { code?: string }).code).toBe("MAC_DESKTOP_HANDLE_EXPIRED");
    }
  });

  it("refuses a string that is not a handle at all", () => {
    const store = createMacDesktopObservations({ projectRoot: makeRoot() });
    try {
      store.resolveHandle("lane-1", "the OK button");
      throw new Error("expected a refusal");
    } catch (error) {
      expect((error as { code?: string }).code).toBe("MAC_DESKTOP_HANDLE_EXPIRED");
    }
  });
});

describe("macDesktopObservations out paths", () => {
  it("resolves a relative path inside the lane worktree", async () => {
    const projectRoot = makeRoot();
    const worktree = path.join(projectRoot, "worktrees", "lane-1");
    fs.mkdirSync(worktree, { recursive: true });
    const store = createMacDesktopObservations({
      projectRoot,
      resolveLaneWorktreePath: () => worktree,
    });
    const resolved = await store.resolveOutPath({ laneId: "lane-1", out: "shots/login.png" });
    expect(resolved).toBe(path.join(worktree, "shots", "login.png"));
    expect(fs.existsSync(path.dirname(resolved))).toBe(true);
  });

  it("resolves an absolute path under the OS temp directory", async () => {
    // The proof skill tells agents to write `$TMPDIR/…`; both the lane worktree
    // and the temp dir are agent-owned scratch space. Refusing one of the two
    // made a documented command impossible.
    const projectRoot = makeRoot();
    const worktree = path.join(projectRoot, "worktrees", "lane-1");
    fs.mkdirSync(worktree, { recursive: true });
    const store = createMacDesktopObservations({
      projectRoot,
      resolveLaneWorktreePath: () => worktree,
    });
    const tempRoot = makeRoot();
    const out = path.join(tempRoot, "shots", "proof.png");
    const resolved = await store.resolveOutPath({ laneId: "lane-1", out });
    expect(resolved).toBe(path.resolve(out));
    expect(fs.existsSync(path.dirname(resolved))).toBe(true);

    // The same directory by its resolved spelling (`/var` → `/private/var` on
    // macOS) is the same root, not somewhere outside it.
    const realTemp = fs.realpathSync(tempRoot);
    const realOut = path.join(realTemp, "real-shots", "proof.png");
    const realResolved = await store.resolveOutPath({ laneId: "lane-1", out: realOut });
    expect(realResolved).toBe(path.resolve(realOut));
  });

  it("still refuses a symlink out of the temp directory", async () => {
    const projectRoot = makeRoot();
    const worktree = path.join(projectRoot, "worktrees", "lane-1");
    fs.mkdirSync(worktree, { recursive: true });
    // The target has to be outside BOTH allowed roots. A fresh directory under
    // the home dir is outside the temp dir; one under the project root is not,
    // because the test's project root itself lives in the temp dir.
    const outside = fs.mkdtempSync(path.join(os.homedir(), "ade-outside-"));
    const link = path.join(os.tmpdir(), `ade-out-link-${Date.now()}`);
    fs.symlinkSync(outside, link, DIRECTORY_LINK_TYPE);
    const store = createMacDesktopObservations({
      projectRoot,
      resolveLaneWorktreePath: () => worktree,
    });
    // The string is inside the temp root; the real directory is not.
    await expect(store.resolveOutPath({ laneId: "lane-1", out: path.join(link, "escape.png") }))
      .rejects.toMatchObject({ code: "MAC_DESKTOP_OUT_PATH_OUTSIDE_ROOT" });
    try { fs.unlinkSync(link); } catch { /* best effort */ }
    try { fs.rmSync(outside, { recursive: true, force: true }); } catch { /* best effort */ }
  });

  it("refuses a path that escapes the worktree", async () => {
    const projectRoot = makeRoot();
    const worktree = path.join(projectRoot, "worktrees", "lane-1");
    fs.mkdirSync(worktree, { recursive: true });
    const store = createMacDesktopObservations({
      projectRoot,
      resolveLaneWorktreePath: () => worktree,
    });
    // `../escape.png` lands in the temp dir (the test's project root lives
    // there), which is now an allowed root on purpose — see the two-root rule.
    // What must still be refused is anything outside both roots.
    for (const out of [
      path.join(os.homedir(), ".zshrc"),
      path.join(path.sep, "etc", "passwd"),
      path.join(worktree, "..", "..", "..", "..", "..", "..", "..", "..", "etc", "passwd"),
    ]) {
      let code: string | null = null;
      try {
        await store.resolveOutPath({ laneId: "lane-1", out });
      } catch (error) {
        code = (error as { code?: string }).code ?? null;
      }
      expect(code).toBe("MAC_DESKTOP_OUT_PATH_OUTSIDE_ROOT");
    }
    // Escaping the worktree but staying in the OS temp dir is the documented
    // exception, not a hole: both are agent-owned scratch space.
    await expect(store.resolveOutPath({ laneId: "lane-1", out: path.join("..", "escape.png") }))
      .resolves.toBe(path.join(projectRoot, "worktrees", "escape.png"));
  });

  it("refuses a symlink that points out of the worktree", async () => {
    const projectRoot = makeRoot();
    const worktree = path.join(projectRoot, "worktrees", "lane-1");
    // Outside BOTH allowed roots: a target under the project root is inside the
    // test's temp dir, which is now allowed on purpose.
    const outside = fs.mkdtempSync(path.join(os.homedir(), "ade-outside-"));
    fs.mkdirSync(worktree, { recursive: true });
    fs.symlinkSync(outside, path.join(worktree, "link"), DIRECTORY_LINK_TYPE);
    const store = createMacDesktopObservations({
      projectRoot,
      resolveLaneWorktreePath: () => worktree,
    });
    let code: string | null = null;
    try {
      await store.resolveOutPath({ laneId: "lane-1", out: path.join("link", "escape.png") });
    } catch (error) {
      code = (error as { code?: string }).code ?? null;
    }
    expect(code).toBe("MAC_DESKTOP_OUT_PATH_OUTSIDE_ROOT");
    try { fs.rmSync(outside, { recursive: true, force: true }); } catch { /* best effort */ }
  });

  // A file symlink needs Developer Mode on Windows, and Mac Desktop is macOS only.
  it.skipIf(process.platform === "win32")("refuses a leaf that is itself a symlink", async () => {
    const projectRoot = makeRoot();
    const worktree = path.join(projectRoot, "worktrees", "lane-1");
    const outside = path.join(projectRoot, "outside");
    fs.mkdirSync(worktree, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, "secret"), "x", "utf8");
    // Planted by anything that can write one file in the worktree. Every
    // directory on the way is inside the root, so only the leaf gives it away
    // — and the capture would otherwise be written straight through the link.
    fs.symlinkSync(path.join(outside, "secret"), path.join(worktree, "shot.png"));
    const store = createMacDesktopObservations({
      projectRoot,
      resolveLaneWorktreePath: () => worktree,
    });
    await expect(store.resolveOutPath({ laneId: "lane-1", out: "shot.png" })).rejects.toMatchObject({
      code: "MAC_DESKTOP_OUT_PATH_OUTSIDE_ROOT",
    });
  });

  it("refuses an empty path", async () => {
    const store = createMacDesktopObservations({ projectRoot: makeRoot() });
    await expect(store.resolveOutPath({ laneId: "lane-1", out: "   " })).rejects.toMatchObject({
      code: "MAC_DESKTOP_OUT_PATH_OUTSIDE_ROOT",
    });
  });
});

describe("macDesktopObservations frames", () => {
  it("writes frames into the one root the Work tools mirror serves from", () => {
    const projectRoot = makeRoot();
    const store = createMacDesktopObservations({ projectRoot });
    const framePath = store.observationPath("lane/1", "1700000000-abc", "png");
    expect(framePath.startsWith(path.join(resolveProjectAdeDir(projectRoot), MAC_DESKTOP_OBSERVATION_CACHE_DIR))).toBe(true);
    expect(fs.existsSync(path.dirname(framePath))).toBe(true);
  });

  it("writes the sidecar that binds a frame to its lane", () => {
    const projectRoot = makeRoot();
    const store = createMacDesktopObservations({ projectRoot });
    const framePath = store.observationPath("lane-1", "frame", "png");
    fs.writeFileSync(framePath, "not-really-a-png");
    const sidecarPath = store.writeObservationSidecar({
      imagePath: framePath,
      laneId: "lane-1",
      capturedAt: "2026-01-01T00:00:00.000Z",
      caption: "click · Sign in",
    });
    expect(sidecarPath).toBe(framePath.replace(/\.png$/, ".json"));
    const parsed = JSON.parse(fs.readFileSync(sidecarPath!, "utf8"));
    expect(parsed).toMatchObject({
      filePath: framePath,
      ownerLaneId: "lane-1",
      capturedAt: "2026-01-01T00:00:00.000Z",
      title: "click · Sign in",
    });
  });

  it("deletes an evicted observation's bytes", () => {
    const projectRoot = makeRoot();
    const store = createMacDesktopObservations({ projectRoot });
    const framePath = store.observationPath("lane-1", "frame-0", "png");
    fs.writeFileSync(framePath, "bytes");
    store.writeObservationSidecar({ imagePath: framePath, laneId: "lane-1", capturedAt: "x" });
    store.remember({ ...observation("obs-0"), screenshotPath: framePath });
    for (let index = 1; index <= MAC_DESKTOP_OBSERVATION_RETENTION; index += 1) {
      store.remember(observation(`obs-${index}`));
    }
    expect(fs.existsSync(framePath)).toBe(false);
    expect(fs.existsSync(framePath.replace(/\.png$/, ".json"))).toBe(false);
  });
});

describe("macDesktopObservations proof", () => {
  it("owns a record by lane, chat, and the lane's primary pull request", async () => {
    const ingested: unknown[] = [];
    const store = createMacDesktopObservations({
      projectRoot: makeRoot(),
      resolvePrimaryPrUrl: () => "https://github.com/acme/app/pull/12",
      ingestArtifacts: (request) => {
        ingested.push(request);
        return { artifacts: [], links: [] };
      },
    });
    await store.ingestProof({
      laneId: "lane-1",
      chatSessionId: "chat-1",
      toolName: "desktop proof",
      title: "Login screen",
      caption: "after sign-in",
      filePath: "/tmp/frame.png",
      kind: "screenshot",
      provenance: { source: "ade-capture" },
    });
    expect(ingested).toHaveLength(1);
    expect(ingested[0]).toMatchObject({
      backend: { name: "ade-mac-desktop", style: "manual", toolName: "desktop proof" },
      // Passed through as given: the broker decides the checks from it.
      provenance: { source: "ade-capture" },
      owners: [
        { kind: "lane", id: "lane-1", relation: "attached_to" },
        { kind: "chat_session", id: "chat-1", relation: "attached_to" },
        { kind: "github_pr", id: "https://github.com/acme/app/pull/12", relation: "published_to" },
      ],
    });
  });

  it("files nothing when no broker is wired", async () => {
    const store = createMacDesktopObservations({ projectRoot: makeRoot() });
    await expect(store.ingestProof({
      laneId: "lane-1",
      toolName: "desktop proof",
      title: "x",
      filePath: "/tmp/frame.png",
      kind: "screenshot",
      provenance: { source: "ade-capture" },
    })).resolves.toBeNull();
  });
});


it("waits on the selected window and blocking dialogs across the desktop action boundary", async () => {
  const target = { laneId: "lane-1", windowId: 42, timeoutMs: 0 };
  const orders = {
    windows: [{ id: 42, pid: 7, title: "Order A" }, { id: 43, pid: 8, title: "Order B" }],
    elements: [{ windowId: 42, value: "Pending" }, { windowId: 43, value: "Ready" }],
  };
  let snapshot: Record<string, unknown> = orders;
  const published: MacDesktopObservation[] = [];
  const deps = {
    platform: "darwin",
    now: Date.now,
    requireDisplay: () => observation("screen").display,
    ensureProvider: async () => ({
      // A native display-wide wait would find the other window.
      input: async () => ({ ok: true, stalledApps: ["Orders"] }),
      listWindows: async () => snapshot.windows,
      observe: async ({ windowId }: { windowId?: number }) => {
        if (windowId === 404) throw new Error("WINDOW_NOT_FOUND");
        return snapshot;
      },
    }),
    observations: { remember: (value: MacDesktopObservation) => published.push(value) },
    ownership: { touchDisplay() {}, reconcileWindows() {} },
    emit() {},
  } as unknown as MacDesktopInputDeps;
  const service = createMacDesktopInput(deps);
  const domain = buildMacDesktopDomainService({
    macDesktopService: { wait: service.wait, getStatus: async () => ({ supported: true }) },
  } as unknown as MacDesktopActionRuntime)!;
  const wait = (condition: Record<string, string>) => domain.wait({ ...target, ...condition });
  await expect(wait({ text: "Ready" })).resolves.toMatchObject({ ok: false });
  await expect(wait({ gone: "Ready" })).resolves.toMatchObject({ ok: true, matched: null });
  await expect(wait({ text: "pend" })).resolves.toMatchObject({ ok: true, matched: { windowId: 42 } });
  await expect(wait({ windowTitle: "Order B" })).resolves.toMatchObject({ ok: false });
  expect(published).toHaveLength(4);
  await expect(service.wait(target)).rejects.toThrow(/one of/);
  await expect(domain.wait({ ...target, windowId: 404, gone: "Ready" })).rejects.toThrow("WINDOW_NOT_FOUND");
  for (const dialog of [{ sheetOf: 42 }, { pid: 7, layer: 8 }]) {
    snapshot = {
      windows: [...orders.windows, { id: 44, ...dialog }, { id: 45, layer: 8, pid: 8 }],
      elements: [...orders.elements, { windowId: 44, title: "Saving" }, { windowId: 45, label: "Other" }],
    };
    await expect(wait({ text: "Saving" })).resolves.toMatchObject({ ok: true, matched: { windowId: 44 } });
    await expect(wait({ gone: "Saving" })).resolves.toMatchObject({ ok: false });
    await expect(wait({ text: "Other" })).resolves.toMatchObject({ ok: false });
  }
  for (const incomplete of [{ truncated: true }, { stalledApps: ["Orders"] }, { elements: [] }, { windows: [] },
    { warnings: ["An unreadable sheet"] }, { windows: [...orders.windows, { id: 44, sheetOf: 42 }] },
    { windows: [...orders.windows, { id: 46, bundleId: "com.apple.appkit.xpc.openAndSavePanelService" }] }]) {
    snapshot = { ...orders, ...incomplete };
    await expect(wait({ gone: "Ready" })).resolves.toMatchObject({ ok: false });
  }
  snapshot = orders;
  await expect(domain.wait({ laneId: target.laneId, gone: "Ready", timeoutMs: 0 })).resolves.toMatchObject({ ok: false });
  // The Linux helper can assign a label to the first overlapping X window
  // in one process. A non-overlapping label is still safe to use.
  deps.platform = "linux";
  const frame = { x: 0, y: 20, width: 500, height: 300 };
  snapshot = {
    display: { width: frame.width, height: frame.height, bounds: { x: 0, y: 0, width: 1920, height: 1080 } },
    windows: [{ id: 42, pid: 7, frame }, { id: 43, pid: 7, frame: { ...frame, x: 350 } }],
    elements: [{ windowId: 42, pid: 7, title: "Pending", center: { x: 420, y: 50 } },
      { windowId: 42, pid: 7, title: "Packed", center: { x: 40, y: 50 } }],
  };
  await expect(wait({ text: "Pending" })).resolves.toMatchObject({ ok: false });
  await expect(wait({ gone: "Ready" })).resolves.toMatchObject({ ok: false });
  await expect(wait({ text: "Packed" })).resolves.toMatchObject({ ok: true });
  snapshot.windows = [{ id: 42, pid: 7, frame }];
  await expect(wait({ gone: "Ready" })).resolves.toMatchObject({ ok: true });
  snapshot.windows = [{ id: 42, pid: 7, frame: { ...frame, x: -40 } }];
  await expect(wait({ gone: "Ready" })).resolves.toMatchObject({ ok: false });
});
