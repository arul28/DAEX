import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockApp } = vi.hoisted(() => ({
  mockApp: { isPackaged: true },
}));

vi.mock("electron", () => ({
  app: mockApp,
  BrowserWindow: { fromWebContents: () => ({ isDestroyed: () => false }) },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
}));

import {
  adeRendererSenderState,
  isTrustedAdeRendererSender,
  isTrustedAdeRendererUrl,
} from "./trustedRendererSender";

const DAEX_RENDERER = "daex-ui://app/index.html#/work";
const LEGACY_FILE_RENDERER_MAC = "file:///Applications/ADE.app/Contents/Resources/app.asar/dist/renderer/index.html#/work";
const LEGACY_FILE_RENDERER_WIN = "file:///C:/Users/ada/AppData/Local/Programs/ADE/resources/app.asar/dist/renderer/index.html";

type Frame = { url: string } | null;

function eventFor(frame: Frame | "disposed", opts: { contentsUrl?: string; destroyed?: boolean } = {}) {
  const senderFrame = frame === "disposed"
    ? Object.defineProperty({}, "url", {
        get() {
          throw new Error("Render frame was disposed before WebFrameMain could be accessed");
        },
      })
    : frame;
  return {
    sender: {
      isDestroyed: () => opts.destroyed === true,
      getURL: () => opts.contentsUrl ?? DAEX_RENDERER,
    },
    senderFrame,
  } as any;
}

describe("adeRendererSenderState", () => {
  beforeEach(() => {
    delete process.env.VITE_DEV_SERVER_URL;
    mockApp.isPackaged = true;
  });

  // The gate in front of every DAEX-only IPC channel: only "trusted" runs the handler.
  it.each([
    ["DAEX's packaged daex-ui://app renderer frame in a live window", () => eventFor({ url: DAEX_RENDERER }), "trusted"],
    ["DAEX's packaged daex-ui://app root URL", () => eventFor({ url: "daex-ui://app/" }), "trusted"],
    ["no frame, the window's contents are DAEX's renderer", () => eventFor(null), "trusted"],
    // A frame disposed under the call must never borrow the window's URL and pass.
    ["a frame whose URL read throws (disposed)", () => eventFor("disposed"), "gone"],
    ["a frame with no page yet", () => eventFor({ url: "" }), "gone"],
    ["a destroyed WebContents", () => eventFor({ url: DAEX_RENDERER }, { destroyed: true }), "gone"],
    // Legacy file:// suffix check is strictly dropped in packaged builds.
    ["legacy macOS file:// renderer URL", () => eventFor({ url: LEGACY_FILE_RENDERER_MAC }), "untrusted"],
    ["legacy Windows file:// renderer URL", () => eventFor({ url: LEGACY_FILE_RENDERER_WIN }), "untrusted"],
    ["a hostile daex-ui://evil host", () => eventFor({ url: "daex-ui://evil/index.html" }), "untrusted"],
    ["a daex-ui host with userinfo", () => eventFor({ url: "daex-ui://user@app/index.html" }), "untrusted"],
    ["a daex-ui host lookalike", () => eventFor({ url: "daex-ui://app.evil.example/index.html" }), "untrusted"],
    ["the isolated one-time migration page", () => eventFor({ url: "daex-ui://app/origin-migrate.html" }), "untrusted"],
    ["the isolated one-time migration page with double slash", () => eventFor({ url: "daex-ui://app//origin-migrate.html" }), "untrusted"],
    ["the isolated scene frame helper page", () => eventFor({ url: "daex-ui://app/scene-frame.html" }), "untrusted"],
    ["localhost in a packaged build", () => eventFor({ url: "http://localhost:5173/#/work" }), "untrusted"],
    ["a foreign page in DAEX's window", () => eventFor({ url: "https://example.com/" }), "untrusted"],
    ["a foreign subframe whose window is DAEX's", () => eventFor({ url: "https://example.com/" }, { contentsUrl: DAEX_RENDERER }), "untrusted"],
  ])("%s", (_name, makeEvent, expected) => {
    const event = makeEvent();
    expect(adeRendererSenderState(event)).toBe(expected);
    expect(isTrustedAdeRendererSender(event)).toBe(expected === "trusted");
  });

  it("keeps VITE_DEV_SERVER_URL and unpackaged localhost:5173 trusted in development", () => {
    mockApp.isPackaged = false;
    expect(isTrustedAdeRendererUrl("http://localhost:5173/#/work")).toBe(true);
    expect(isTrustedAdeRendererUrl("http://localhost:5174/#/work")).toBe(false);
    expect(isTrustedAdeRendererUrl(LEGACY_FILE_RENDERER_MAC)).toBe(false);

    process.env.VITE_DEV_SERVER_URL = "http://127.0.0.1:5173";
    expect(isTrustedAdeRendererUrl("http://127.0.0.1:5173/work")).toBe(true);
    expect(isTrustedAdeRendererUrl("http://localhost:5173/work")).toBe(false);
    expect(isTrustedAdeRendererUrl(DAEX_RENDERER)).toBe(false);
  });
});
