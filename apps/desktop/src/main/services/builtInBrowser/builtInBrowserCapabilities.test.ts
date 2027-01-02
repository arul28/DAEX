import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { symlinksSupported } from "../../../test/symlinks";
import type { BuiltInBrowserNetworkLogEntry } from "../../../shared/types";
import { readTextSource } from "./builtInBrowserCdpPage";
import { createBuiltInBrowserRecordingViewport } from "./builtInBrowserRecordingViewport";
import type { BrowserTabState } from "./builtInBrowserService";
import {
  resolveBuiltInBrowserEmulation,
} from "../../../shared/builtInBrowserEmulation";
import {
  BUILT_IN_BROWSER_MAX_CONSOLE_LOG_LIMIT,
  BUILT_IN_BROWSER_MAX_CONSOLE_MESSAGE_CHARS,
  BUILT_IN_BROWSER_REDACTED_HEADER_VALUE,
  buildBuiltInBrowserHar,
  builtInBrowserUploadRoots,
  createBuiltInBrowserNetworkLog,
  filterBuiltInBrowserConsoleLog,
  filterBuiltInBrowserNetworkLog,
  normalizeBuiltInBrowserHeaders,
  normalizeConsoleLogLimit,
  redactBuiltInBrowserConsoleMessage,
  redactBuiltInBrowserUrl,
  resolveBuiltInBrowserUploadPaths,
  snapshotBuiltInBrowserDownloadFileIdentity,
} from "./builtInBrowserCapabilities";

function networkEntry(
  overrides: Partial<BuiltInBrowserNetworkLogEntry> = {},
): BuiltInBrowserNetworkLogEntry {
  return {
    id: "req-1",
    method: "GET",
    url: "https://example.test/api?page=2&q=hi",
    status: 200,
    statusText: "OK",
    mimeType: "application/json",
    resourceType: "XHR",
    protocol: "h2",
    fromCache: false,
    requestHeaders: [{ name: "Accept", value: "application/json", redacted: false }],
    responseHeaders: [{ name: "Content-Type", value: "application/json", redacted: false }],
    requestBodySize: null,
    responseBodySize: 128,
    responseHeaderSize: 64,
    timings: {
      startedAt: "2026-09-07T10:00:00.000Z",
      endedAt: "2026-09-07T10:00:00.250Z",
      durationMs: 250,
      waitMs: 200,
      receiveMs: 50,
    },
    error: null,
    ...overrides,
  };
}

describe("built-in browser emulation presets", () => {
  it("resolves preset ids and human labels to the same metrics", () => {
    const byId = resolveBuiltInBrowserEmulation({ preset: "iphone-17-pro" });
    const byLabel = resolveBuiltInBrowserEmulation({ preset: "iPhone 17 Pro" });
    expect(byId).toEqual(byLabel);
    expect(byId).toMatchObject({
      presetId: "iphone-17-pro",
      width: 402,
      height: 874,
      deviceScaleFactor: 3,
      mobile: true,
      hasTouch: true,
    });
    expect(byId?.userAgent).toContain("iPhone");
  });

  it("treats desktop, off and null as clearing the override", () => {
    expect(resolveBuiltInBrowserEmulation({ preset: "desktop" })).toBeNull();
    expect(resolveBuiltInBrowserEmulation({ preset: "off" })).toBeNull();
    expect(resolveBuiltInBrowserEmulation({ preset: null })).toBeNull();
    expect(resolveBuiltInBrowserEmulation({})).toBeNull();
  });

  it("rejects an unknown preset instead of silently staying on desktop", () => {
    expect(() => resolveBuiltInBrowserEmulation({ preset: "iphone-99" }))
      .toThrow(/Unknown browser device preset/);
  });

  it("builds a clamped responsive preset from a custom size", () => {
    const custom = resolveBuiltInBrowserEmulation({
      width: 900,
      height: 40,
      deviceScaleFactor: 99,
      mobile: true,
    });
    expect(custom).toMatchObject({
      presetId: "responsive",
      width: 900,
      height: 64,
      deviceScaleFactor: 5,
      mobile: true,
      hasTouch: true,
    });
    expect(custom?.label).toBe("900×64");
  });

  it("requires both dimensions for a custom size", () => {
    expect(() => resolveBuiltInBrowserEmulation({ width: 900 }))
      .toThrow(/both width and height/);
  });
});

describe("built-in browser network log", () => {
  it("redacts credential-bearing header values but keeps the names", () => {
    const headers = normalizeBuiltInBrowserHeaders({
      Authorization: "Bearer super-secret",
      cookie: "session=abc",
      "Set-Cookie": "session=abc; HttpOnly",
      "Proxy-Authorization": "Basic zzz",
      Accept: "text/html",
    });
    expect(headers).toEqual([
      { name: "Authorization", value: BUILT_IN_BROWSER_REDACTED_HEADER_VALUE, redacted: true },
      { name: "cookie", value: BUILT_IN_BROWSER_REDACTED_HEADER_VALUE, redacted: true },
      { name: "Set-Cookie", value: BUILT_IN_BROWSER_REDACTED_HEADER_VALUE, redacted: true },
      { name: "Proxy-Authorization", value: BUILT_IN_BROWSER_REDACTED_HEADER_VALUE, redacted: true },
      { name: "Accept", value: "text/html", redacted: false },
    ]);
    expect(JSON.stringify(headers)).not.toContain("super-secret");
    expect(JSON.stringify(headers)).not.toContain("session=abc");
  });

  it("keeps a bounded ring and counts what fell off", () => {
    const log = createBuiltInBrowserNetworkLog(3);
    for (let index = 0; index < 5; index += 1) {
      log.push(networkEntry({ id: `req-${index}` }));
    }
    expect(log.size).toBe(3);
    expect(log.droppedCount).toBe(2);
    expect(log.list().map((entry) => entry.id)).toEqual(["req-2", "req-3", "req-4"]);
  });

  it("upserts an in-flight entry in place rather than duplicating it", () => {
    const log = createBuiltInBrowserNetworkLog(10);
    log.upsert(networkEntry({ id: "req-a", status: null }));
    log.upsert(networkEntry({ id: "req-a", status: 404 }));
    expect(log.size).toBe(1);
    expect(log.find("req-a")?.status).toBe(404);
  });

  it("filters by substring and by failure", () => {
    const entries = [
      networkEntry({ id: "ok", url: "https://example.test/ok", status: 200 }),
      networkEntry({ id: "bad", url: "https://example.test/bad", status: 500 }),
      networkEntry({ id: "err", url: "https://other.test/x", status: null, error: "net::ERR" }),
    ];
    expect(filterBuiltInBrowserNetworkLog(entries, { failedOnly: true }).map((e) => e.id))
      .toEqual(["bad", "err"]);
    expect(filterBuiltInBrowserNetworkLog(entries, { filter: "other.test" }).map((e) => e.id))
      .toEqual(["err"]);
    expect(filterBuiltInBrowserNetworkLog(entries, {})).toHaveLength(3);
  });
});

describe("built-in browser HAR export", () => {
  it("emits a HAR 1.2 log whose entries carry redacted headers and timings", () => {
    const har = buildBuiltInBrowserHar({
      entries: [
        networkEntry({
          requestHeaders: [
            { name: "Cookie", value: BUILT_IN_BROWSER_REDACTED_HEADER_VALUE, redacted: true },
          ],
        }),
      ],
      pageUrl: "https://example.test/",
      pageTitle: "Example",
      creatorVersion: "1.2.3",
      exportedAt: "2026-09-07T10:01:00.000Z",
    });
    expect(har.log.version).toBe("1.2");
    expect(har.log.creator).toEqual({ name: "DAEX built-in browser", version: "1.2.3" });
    expect(har.log.pages).toHaveLength(1);
    expect(har.log.pages[0]).toMatchObject({ id: "page_1", title: "Example" });
    const entry = har.log.entries[0] as Record<string, Record<string, unknown>>;
    expect(entry.pageref).toBe("page_1");
    expect(entry.time).toBe(250);
    expect(entry.request).toMatchObject({ method: "GET", httpVersion: "h2" });
    expect(entry.request.queryString).toEqual([
      { name: "page", value: "2" },
      { name: "q", value: "hi" },
    ]);
    expect(entry.request.headers).toEqual([
      { name: "Cookie", value: BUILT_IN_BROWSER_REDACTED_HEADER_VALUE },
    ]);
    expect(entry.response).toMatchObject({ status: 200, statusText: "OK" });
    expect(entry.timings).toEqual({ send: 0, wait: 200, receive: 50 });
  });

  it("degrades unknown sizes and timings to HAR's -1 sentinel", () => {
    const har = buildBuiltInBrowserHar({
      entries: [
        networkEntry({
          status: null,
          statusText: null,
          protocol: null,
          mimeType: null,
          responseBodySize: null,
          responseHeaderSize: null,
          timings: {
            startedAt: "2026-09-07T10:00:00.000Z",
            endedAt: null,
            durationMs: null,
            waitMs: null,
            receiveMs: null,
          },
          error: "net::ERR_FAILED",
        }),
      ],
      pageUrl: null,
      pageTitle: null,
      creatorVersion: "0.0.0",
      exportedAt: "2026-09-07T10:01:00.000Z",
    });
    const entry = har.log.entries[0] as Record<string, unknown>;
    expect(entry.time).toBe(-1);
    expect(entry.timings).toEqual({ send: 0, wait: -1, receive: -1 });
    expect(entry.comment).toBe("error: net::ERR_FAILED");
    expect((entry.response as Record<string, unknown>).status).toBe(0);
  });
});

describe("built-in browser upload roots", () => {
  let sandbox = "";
  let projectRoot = "";
  let observationRoot = "";

  beforeAll(() => {
    sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ade-upload-")));
    projectRoot = path.join(sandbox, "project");
    observationRoot = path.join(projectRoot, ".ade", "cache", "browser-observations");
    fs.mkdirSync(path.join(projectRoot, ".ade", "tmp"), { recursive: true });
    fs.mkdirSync(observationRoot, { recursive: true });
    fs.mkdirSync(path.join(sandbox, "secrets"), { recursive: true });
    fs.mkdirSync(path.join(sandbox, "ostmp"), { recursive: true });
    fs.writeFileSync(path.join(projectRoot, "shot.png"), "shot");
    fs.writeFileSync(path.join(projectRoot, ".ade", "tmp", "a.txt"), "a");
    fs.writeFileSync(path.join(observationRoot, "obs.json"), "{}");
    fs.writeFileSync(path.join(sandbox, "secrets", "id_ed25519"), "PRIVATE KEY");
  });

  afterAll(() => {
    if (sandbox) fs.rmSync(sandbox, { recursive: true, force: true });
  });

  // A private stand-in for `os.tmpdir()`: the real one contains the sandbox, so
  // using it would make every "outside the roots" case accidentally allowed.
  const roots = (): string[] => builtInBrowserUploadRoots({
    projectRoot,
    observationRoot,
    tmpDir: path.join(sandbox, "ostmp"),
  });

  it("accepts worktree, ADE scratch and observation-cache paths", () => {
    expect(resolveBuiltInBrowserUploadPaths([path.join(projectRoot, "shot.png")], roots()))
      .toEqual([path.join(projectRoot, "shot.png")]);
    expect(resolveBuiltInBrowserUploadPaths([path.join(projectRoot, ".ade", "tmp", "a.txt")], roots()))
      .toEqual([path.join(projectRoot, ".ade", "tmp", "a.txt")]);
    expect(resolveBuiltInBrowserUploadPaths([path.join(observationRoot, "obs.json")], roots()))
      .toEqual([path.join(observationRoot, "obs.json")]);
  });

  it("accepts a path that does not exist yet, leaving readability to the caller", () => {
    expect(resolveBuiltInBrowserUploadPaths([path.join(projectRoot, "later.png")], roots()))
      .toEqual([path.join(projectRoot, "later.png")]);
  });

  it("rejects paths outside every allowed root, including traversal escapes", () => {
    expect(() => resolveBuiltInBrowserUploadPaths([path.join(sandbox, "secrets", "id_ed25519")], roots()))
      .toThrow(/outside the allowed roots/);
    expect(() => resolveBuiltInBrowserUploadPaths([`${projectRoot}/../secrets/id_ed25519`], roots()))
      .toThrow(/outside the allowed roots/);
  });

  // Regression: a symlink an agent can write inside the project root used to
  // pass the lexical containment check and upload its target to the page.
  it.skipIf(!symlinksSupported)("rejects a symlink inside an allowed root that points outside it", () => {
    const link = path.join(projectRoot, ".ade", "tmp", "report.txt");
    fs.symlinkSync(path.join(sandbox, "secrets", "id_ed25519"), link);
    try {
      expect(() => resolveBuiltInBrowserUploadPaths([link], roots()))
        .toThrow(/outside the allowed roots/);
    } finally {
      fs.rmSync(link, { force: true });
    }
  });

  it("rejects empty lists, blank entries and null bytes", () => {
    expect(() => resolveBuiltInBrowserUploadPaths([], roots())).toThrow(/at least one file path/);
    expect(() => resolveBuiltInBrowserUploadPaths(["  "], roots())).toThrow(/non-empty strings/);
    expect(() => resolveBuiltInBrowserUploadPaths([`${projectRoot}/a\0b`], roots()))
      .toThrow(/null bytes/);
  });

  it("refuses everything when no root is configured", () => {
    expect(() => resolveBuiltInBrowserUploadPaths([path.join(projectRoot, "a.png")], []))
      .toThrow(/no allowed file root/);
  });

  it("allows an exact completed download outside roots only while its file identity matches", () => {
    const dlDir = path.join(sandbox, "downloads");
    fs.mkdirSync(dlDir, { recursive: true });
    const downloaded = path.join(dlDir, "export.csv");
    fs.writeFileSync(downloaded, "id,name\n1,ada\n");
    const identity = snapshotBuiltInBrowserDownloadFileIdentity(downloaded);
    expect(identity).not.toBeNull();
    const allow = identity ? [identity] : [];

    expect(resolveBuiltInBrowserUploadPaths([downloaded], roots(), allow))
      .toEqual([fs.realpathSync(downloaded)]);

    // Replacing the file contents invalidates completion-time identity.
    fs.writeFileSync(downloaded, "id,name\n1,tampered-longer-payload\n");
    expect(() => resolveBuiltInBrowserUploadPaths([downloaded], roots(), allow))
      .toThrow(/outside the allowed roots/);

    if (symlinksSupported) {
      fs.rmSync(downloaded, { force: true });
      fs.symlinkSync(path.join(sandbox, "secrets", "id_ed25519"), downloaded);
      expect(() => resolveBuiltInBrowserUploadPaths([downloaded], roots(), allow))
        .toThrow(/outside the allowed roots/);
    }
  });
});

describe("built-in browser url redaction", () => {
  it("redacts credential-bearing query values and leaves the rest alone", () => {
    const redacted = new URL(
      redactBuiltInBrowserUrl("https://app.test/auth/callback?code=abc123&state=xyz&next=/home"),
    );
    expect(redacted.searchParams.get("code")).toBe(BUILT_IN_BROWSER_REDACTED_HEADER_VALUE);
    expect(redacted.searchParams.get("state")).toBe(BUILT_IN_BROWSER_REDACTED_HEADER_VALUE);
    expect(redacted.searchParams.get("next")).toBe("/home");
    expect(redactBuiltInBrowserUrl("https://app.test/api?page=2")).toBe("https://app.test/api?page=2");
    expect(redactBuiltInBrowserUrl("about:blank")).toBe("about:blank");
    expect(redactBuiltInBrowserUrl("not a url?token=secret")).toBe("not a url?token=secret");
  });
});

describe("built-in browser HAR query redaction", () => {
  it("replaces credential query values in the exported HAR", () => {
    const har = buildBuiltInBrowserHar({
      entries: [networkEntry({ url: "https://app.test/cb?code=abc123&page=2" })],
      pageUrl: "https://app.test/cb",
      pageTitle: "Callback",
      creatorVersion: "1.2.3",
      exportedAt: "2026-01-01T00:00:00.000Z",
    });
    const entry = har.log.entries[0] as { request: { queryString: Array<{ name: string; value: string }> } };
    expect(entry.request.queryString).toEqual([
      { name: "code", value: BUILT_IN_BROWSER_REDACTED_HEADER_VALUE },
      { name: "page", value: "2" },
    ]);
  });
});

describe("built-in browser console log redaction and bounds", () => {
  it("redacts bearer tokens, API keys, JWTs, and credential URLs while bounding message length and limits", () => {
    const fakeKey = `sk-proj-${"a".repeat(20)}`;
    const fakeJwt = `eyJ${"a".repeat(12)}.${"b".repeat(12)}.${"c".repeat(12)}`;
    const fakeBearer = `tok_${"z".repeat(20)}`;
    const raw = `Auth failed: Bearer ${fakeBearer} key=${fakeKey} jwt=${fakeJwt} {"access_token":"opaque-session-value"} url=https://user:pass@app.test/cb?code=secret99&page=1\nCookie: theme=dark; session=opaque-cookie-secret`;
    const redacted = redactBuiltInBrowserConsoleMessage(raw);
    expect(redacted).not.toContain(fakeBearer);
    expect(redacted).not.toContain(fakeKey);
    expect(redacted).not.toContain(fakeJwt);
    expect(redacted).not.toContain("opaque-session-value");
    expect(redacted).not.toContain("opaque-cookie-secret");
    expect(redacted).not.toContain("user:pass");
    expect(redacted).not.toContain("secret99");
    expect(redacted).toContain("page=1");

    const huge = "x".repeat(BUILT_IN_BROWSER_MAX_CONSOLE_MESSAGE_CHARS + 500);
    expect(redactBuiltInBrowserConsoleMessage(huge).length).toBe(BUILT_IN_BROWSER_MAX_CONSOLE_MESSAGE_CHARS);

    expect(normalizeConsoleLogLimit(undefined)).toBe(50);
    expect(normalizeConsoleLogLimit(9999)).toBe(BUILT_IN_BROWSER_MAX_CONSOLE_LOG_LIMIT);
    expect(normalizeConsoleLogLimit(0)).toBe(50);

    const entries = [
      { level: "info", message: "boot ok", sourceId: "https://app.test/a.js" },
      { level: "error", message: "TypeError: boom", sourceId: "https://app.test/b.js" },
      { level: "warning", message: "deprecated", sourceId: null },
    ];
    expect(filterBuiltInBrowserConsoleLog(entries, { errorsOnly: true })).toHaveLength(1);
    expect(filterBuiltInBrowserConsoleLog(entries, { level: "warn" })).toHaveLength(1);
    expect(filterBuiltInBrowserConsoleLog(entries, { level: "log" })).toHaveLength(1);
    expect(filterBuiltInBrowserConsoleLog(entries, { filter: "boom" })).toHaveLength(1);
  });
});

describe("recording viewport scale lock and modal text extraction", () => {
  type PageDom = { window: { document: Document; eval: (code: string) => unknown } };
  const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
    JSDOM: new (html: string, options: { runScripts: "outside-only"; url: string }) => PageDom;
  };

  it("locks recording viewport scale while recording is active so pane resizes do not shift scale mid-video", async () => {
    const sentScales: number[] = [];
    const tab = {
      id: "tab-rec",
      emulation: null,
      devToolsMode: null,
      handoff: null,
      recording: null as unknown,
      recordingStarting: true,
      debuggerHolds: new Set<string>(),
      webContents: {
        isDestroyed: () => false,
        debugger: { isAttached: () => true },
        invalidate: vi.fn(),
      },
    } as unknown as BrowserTabState;
    const viewport = createBuiltInBrowserRecordingViewport({
      tabs: () => [tab],
      reattachViews: vi.fn(),
      acquireDebuggerHold: async (t, owner) => { t.debuggerHolds.add(owner); },
      releaseDebuggerHold: (t, owner) => { t.debuggerHolds.delete(owner); },
      sendDebuggerCommand: async (_wc, method, params) => {
        if (method === "Emulation.setDeviceMetricsOverride" && typeof params?.scale === "number") {
          sentScales.push(params.scale);
        }
      },
      logger: () => null,
    });

    viewport.sync(tab, { width: 1280, height: 800 });
    await viewport.settle(tab);
    expect(sentScales).toEqual([1]);

    tab.recordingStarting = false;
    tab.recording = { id: "rec-1" } as unknown as BrowserTabState["recording"];
    viewport.sync(tab, { width: 640, height: 400 });
    await viewport.settle(tab);
    expect(sentScales).toEqual([1]);
    expect(viewport.inputScale(tab)).toBe(1);
  });

  it("appends visible open modal/dialog text in browser text even when <main> has >= 500 chars", () => {
    const longMain = "Main article content. ".repeat(40);
    const dom = new JSDOM(
      `<!doctype html><html><body>
        <main>${longMain}</main>
        <div role="dialog" aria-modal="true">Confirm deletion of project Alpha</div>
        <dialog open>Session expires in 2 minutes</dialog>
        <div role="dialog" style="display:none">Hidden modal text</div>
      </body></html>`,
      { runScripts: "outside-only", url: "https://app.test/" },
    );
    const res = dom.window.eval(readTextSource(null)) as { source: string; text: string };
    expect(res.source).toBe("main");
    expect(res.text).toContain("Main article content.");
    expect(res.text).toContain("Confirm deletion of project Alpha");
    expect(res.text).toContain("Session expires in 2 minutes");
    expect(res.text).not.toContain("Hidden modal text");
  });
});
