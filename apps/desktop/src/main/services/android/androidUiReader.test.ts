import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { recordCuaFallback } from "../analytics/cuaProductAnalytics";
import { createAndroidUiReaders } from "./androidUiReader";
import { createAndroidUiSnapshots } from "./androidUiSnapshot";
import { detectAndroidWebDiagnostics, matchElements } from "./androidUiTree";
import { hashAndroidRawFrame } from "./androidScreenshot";
import { densifyAndroidTouchPath, parseAndroidEditableFocus } from "./androidInput";
import { buildAndroidDomainService } from "./androidActionDomain";
import type { AndroidUiElement } from "../../../shared/types/androidEmulator";

vi.mock("../analytics/cuaProductAnalytics", () => ({ recordCuaFallback: vi.fn() }));
vi.mock("node:child_process", async (original) => ({
  ...await original<typeof import("node:child_process")>(),
  spawn: () => child,
}));

let child = Object.assign(new EventEmitter(), {
  stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
});

it("keeps fresh reads separate and reports a killed Android reader without sending device output", async () => {
  const readers = createAndroidUiReaders(new AbortController().signal);
  const read = () => readers.read("lane", { adbPath: "adb", serial: "emulator-5554" });
  let requests = 0;
  child.stdin.on("data", (chunk) => {
    if (chunk.toString() !== "T") return;
    if (++requests === 1) {
      child.stdout.write('{"bounds":[0,0,100,200],"text":"Wi-Fi",');
      child.stdout.write('"checkable":true,"checked":false}\n');
    } else {
      child.stderr.write("Killed private-device-details");
      child.emit("close", 137);
    }
  });
  const [first, next] = await Promise.all([read(), read()]);
  expect(first?.elements).toMatchObject([{ text: "Wi-Fi", checked: false }]);
  expect(next).toBeNull();
  expect(recordCuaFallback).toHaveBeenCalledWith({ surface: "android", kind: "tree", reason: "cua_ui_reader_stderr" });
  await readers.clear();
});

function mkAndroidEl(overrides: Partial<AndroidUiElement>): AndroidUiElement {
  return {
    ref: "text:item",
    path: "0.0",
    resourceId: null,
    identifier: null,
    label: null,
    text: null,
    role: "TextView",
    className: "android.widget.TextView",
    packageName: "com.example.app",
    bounds: { x: 0, y: 100, width: 200, height: 60 },
    center: { x: 100, y: 130 },
    clickable: true,
    longClickable: false,
    scrollable: false,
    focusable: false,
    focused: false,
    enabled: true,
    checked: null,
    selected: false,
    password: false,
    ...overrides,
  };
}

it("ranks exact and word-boundary matches ahead of ambiguous substrings in Android matchElements", () => {
  const elements = [
    mkAndroidEl({ ref: "text:connected", text: "Connected" }),
    mkAndroidEl({ ref: "text:sign-in-google", text: "Sign in with Google" }),
    mkAndroidEl({ ref: "text:sign-in", text: "Sign in" }),
    mkAndroidEl({ ref: "text:on", text: "Wi-Fi On" }),
    mkAndroidEl({ ref: "label:workspace", label: "Workspace" }),
    mkAndroidEl({ ref: "label:work", label: "Work, 3 need you" }),
  ];

  // Exact match wins over longer substring.
  expect(matchElements(elements, { text: "Sign in" }).matches.map((e) => e.ref)).toEqual(["text:sign-in"]);
  // Word-boundary match excludes "Connected" when searching "On".
  expect(matchElements(elements, { text: "On" }).matches.map((e) => e.ref)).toEqual(["text:on"]);
  // Word-boundary label prefix matches "Work, 3 need you", never "Workspace".
  expect(matchElements(elements, { label: "Work" }).matches.map((e) => e.ref)).toEqual(["label:work"]);
});

it("detects Chrome/WebView errors, masks top 6% status bar in raw frame hash, checks editable focus, and preserves not_checked/ok:false in action domain", async () => {
  // O-14: Android webDiagnostics
  expect(detectAndroidWebDiagnostics([
    mkAndroidEl({ packageName: "com.android.chrome", resourceId: "com.android.chrome:id/url_bar", text: "bad.invalid" }),
    mkAndroidEl({ packageName: "com.android.chrome", text: "This site can’t be reached (ERR_NAME_NOT_RESOLVED)" }),
  ], "com.android.chrome")).toMatchObject({ state: "error", url: "bad.invalid" });

  // O-13: Status-bar masking in raw screencap hash
  const w = 40;
  const h = 100;
  const header = Buffer.alloc(12);
  header.writeUInt32LE(w, 0);
  header.writeUInt32LE(h, 4);
  header.writeUInt32LE(1, 8);
  const pxA = Buffer.alloc(w * h * 4, 10);
  const pxB = Buffer.from(pxA);
  // Mutate top 6% rows (0..5) -> hash unchanged.
  for (let row = 0; row < 6; row += 1) pxB[row * w * 4] = 250;
  expect(hashAndroidRawFrame(Buffer.concat([header, pxA]))).toBe(hashAndroidRawFrame(Buffer.concat([header, pxB])));
  // Mutate content row 40 -> hash changes.
  pxB[40 * w * 4] = 200;
  expect(hashAndroidRawFrame(Buffer.concat([header, pxA]))).not.toBe(hashAndroidRawFrame(Buffer.concat([header, pxB])));

  // O-15: Android editable focus parser
  expect(parseAndroidEditableFocus("mInputShown=false mServedView=null inputType=0x0")).toBe("not_editable");
  expect(parseAndroidEditableFocus("mInputShown=true inputType=0x1")).toBe("editable");

  // N-04 & N-07: Android action domain returns not_checked when frame hash fails and preserves ok: false
  const domain = buildAndroidDomainService({
    androidEmulatorService: {
      inputFrameHash: async () => null,
      scroll: async () => undefined,
      fillElement: async () => ({
        ok: false,
        action: "fill",
        match: null,
        matchCount: 0,
        others: [],
        message: "not seen",
        waitedMs: null,
        typed: "not-seen",
      }),
    } as never,
  });
  expect(domain).not.toBeNull();
  const scrollRes = await domain!.scroll!({ laneId: "lane-1", direction: "down" }) as Record<string, unknown>;
  expect(scrollRes.effect).toMatchObject({ status: "not_checked", changed: false });
  const fillRes = await domain!.fillElement!({ laneId: "lane-1", query: { text: "Email" }, text: "abc" }) as Record<string, unknown>;
  expect(fillRes.ok).toBe(false);
  expect(fillRes.effect).toMatchObject({ status: "not_checked", changed: false });

  // Format mismatch (raw -> jpeg) must report not_checked instead of false observed.
  let probeIdx = 0;
  const switchDomain = buildAndroidDomainService({
    androidEmulatorService: {
      inputFrameHash: async () => (probeIdx++ === 0 ? "raw:aaa" : "jpeg:bbb"),
      tap: async () => undefined,
    } as never,
  });
  const switchRes = await switchDomain!.tap!({ laneId: "lane-1", x: 10, y: 10 }) as Record<string, unknown>;
  expect(switchRes.effect).toMatchObject({ status: "not_checked", changed: false });

  // Densify sparse touchPath waypoints into smooth 60Hz steps while preserving endpoints and cap.
  const dense = densifyAndroidTouchPath([
    { x: 100, y: 800, atMs: 0 },
    { x: 500, y: 400, atMs: 160 },
    { x: 900, y: 800, atMs: 320 },
  ], 16, 100);
  expect(dense.length).toBeGreaterThan(15);
  expect(dense[0]).toEqual({ x: 100, y: 800, atMs: 0 });
  expect(dense.at(-1)).toEqual({ x: 900, y: 800, atMs: 320 });
  expect(densifyAndroidTouchPath([{ x: 0, y: 0, atMs: 0 }, { x: 100, y: 100, atMs: 5_000 }], 16, 12).length).toBeLessThanOrEqual(12);

  // Action domain wiring: settle, getScreenSnapshot includeScreenshot, and scrollToElement alreadyVisible effect.
  const calls: Array<{ name: string; args: unknown }> = [];
  const wiredDomain = buildAndroidDomainService({
    androidEmulatorService: {
      inputFrameHash: async () => "scrcpy:same",
      getScreenSnapshot: async (args: unknown) => {
        calls.push({ name: "getScreenSnapshot", args });
        return { laneId: "lane-1", source: "ui-automation", capturedAt: "", durationMs: 0, cached: true, width: 1080, height: 2400, foregroundPackage: null, elements: [] };
      },
      settle: async (args: unknown) => {
        calls.push({ name: "settle", args });
        return { ok: true, laneId: "lane-1", settled: true, waitedMs: 300, quietForMs: 300, samples: 2, source: "scrcpy", frameSeq: 7, frameHash: "scrcpy:same" };
      },
      scrollToElement: async () => ({
        ok: true, action: "find", match: null, matchCount: 1, others: [], message: null, waitedMs: null, alreadyVisible: true, scrolledSteps: 0,
      }),
    } as never,
  });
  await wiredDomain!.getScreenSnapshot!({ laneId: "lane-1", includeScreenshot: false, fresh: false });
  const settledRes = await wiredDomain!.settle!({ laneId: "lane-1", quietMs: 250, timeoutMs: 2000 }) as Record<string, unknown>;
  const alreadyRes = await wiredDomain!.scrollToElement!({ laneId: "lane-1", query: { text: "System" }, direction: "down", maxSteps: 4 }) as Record<string, unknown>;
  expect(calls).toEqual([
    { name: "getScreenSnapshot", args: { laneId: "lane-1", fresh: false, includeScreenshot: false } },
    { name: "settle", args: { laneId: "lane-1", quietMs: 250, timeoutMs: 2000, pollMs: null } },
  ]);
  expect(settledRes).toMatchObject({ ok: true, settled: true, source: "scrcpy", frameSeq: 7 });
  expect(alreadyRes.effect).toMatchObject({ status: "observed", changed: false, reason: "element already in viewport" });
});

it("caches ui-automation snapshots by live scrcpy frameSeq and auto-busts on frame change or invalidate", async () => {
  child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
  });
  let currentSeq = 10;
  let readerCalls = 0;
  const onData = (chunk: Buffer) => {
    const text = chunk.toString();
    if (text === "Q") {
      child.emit("close", 0);
      return;
    }
    if (text !== "T") return;
    readerCalls += 1;
    child.stdout.write(`{"bounds":[0,0,1080,2400],"text":"Item ${readerCalls}"}\n`);
  };
  child.stdin.on("data", onData);
  const snapshots = createAndroidUiSnapshots({
    isTesting: () => false,
    requireBooted: async () => ({ adbPath: "adb", serial: "emulator-5554" }),
    readFrameSeq: () => currentSeq,
    sdkRoot: async () => "/sdk",
    platform: "darwin",
    env: {},
    signal: new AbortController().signal,
    logger: null,
    now: () => new Date(),
  });
  try {
    const first = await snapshots.snapshot("lane-seq", { fresh: false });
    expect(first.cached).toBe(false);
    expect(first.frameSeq).toBe(10);
    expect(readerCalls).toBe(1);

    // Same frameSeq -> instant cache hit with zero extra device reads.
    const second = await snapshots.snapshot("lane-seq", { fresh: false });
    expect(second.cached).toBe(true);
    expect(second.frameSeq).toBe(10);
    expect(readerCalls).toBe(1);

    // Frame advanced -> automatic cache bust.
    currentSeq = 11;
    const third = await snapshots.snapshot("lane-seq", { fresh: false });
    expect(third.cached).toBe(false);
    expect(third.frameSeq).toBe(11);
    expect(readerCalls).toBe(2);

    // Explicit invalidate -> cache bust even at same frameSeq.
    snapshots.invalidate("lane-seq");
    const fourth = await snapshots.snapshot("lane-seq", { fresh: false });
    expect(fourth.cached).toBe(false);
    expect(readerCalls).toBe(3);

    // Mid-read frame change (seqBefore !== seqAfter) must NOT cache the in-flight tree.
    let midChange = true;
    const midListener = (chunk: Buffer) => {
      if (midChange && chunk.toString() === "T") {
        midChange = false;
        currentSeq = 12;
      }
    };
    child.stdin.prependListener("data", midListener);
    try {
      snapshots.invalidate("lane-seq");
      const fifth = await snapshots.snapshot("lane-seq", { fresh: false });
      expect(fifth.cached).toBe(false);
      expect(readerCalls).toBe(4);
      const sixth = await snapshots.snapshot("lane-seq", { fresh: false });
      expect(sixth.cached).toBe(false);
      expect(readerCalls).toBe(5);
    } finally {
      child.stdin.removeListener("data", midListener);
    }
  } finally {
    await snapshots.clear();
    child.stdin.removeListener("data", onData);
  }
});
