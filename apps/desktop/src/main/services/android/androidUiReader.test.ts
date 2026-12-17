import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { recordCuaFallback } from "../analytics/cuaProductAnalytics";
import { createAndroidUiReaders } from "./androidUiReader";
import { detectAndroidWebDiagnostics, matchElements } from "./androidUiTree";
import { hashAndroidRawFrame } from "./androidScreenshot";
import { parseAndroidEditableFocus } from "./androidInput";
import { buildAndroidDomainService } from "./androidActionDomain";
import type { AndroidUiElement } from "../../../shared/types/androidEmulator";

vi.mock("../analytics/cuaProductAnalytics", () => ({ recordCuaFallback: vi.fn() }));
vi.mock("node:child_process", async (original) => ({
  ...await original<typeof import("node:child_process")>(),
  spawn: () => child,
}));

const child = Object.assign(new EventEmitter(), {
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
});
