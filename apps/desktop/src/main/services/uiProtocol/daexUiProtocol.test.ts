import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../shared/sentry/capture", () => ({
  captureError: vi.fn(),
  captureProblem: vi.fn(),
}));

import {
  createDaexUiProtocolHandler,
  markDaexBootHealthy,
  resolveDaexUiRelativePath,
  type DaexUiRejectReason,
} from "./daexUiProtocol";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

describe("resolveDaexUiRelativePath", () => {
  it("normalizes valid daex-ui://app/ URLs and defaults root to index.html", () => {
    expect(resolveDaexUiRelativePath("daex-ui://app/")).toEqual({
      ok: true,
      relativePath: "index.html",
      segments: ["index.html"],
    });
    expect(resolveDaexUiRelativePath("daex-ui://app/index.html#/work")).toEqual({
      ok: true,
      relativePath: "index.html",
      segments: ["index.html"],
    });
    expect(resolveDaexUiRelativePath("daex-ui://app/assets/iphone-duo.mp4?v=1")).toEqual({
      ok: true,
      relativePath: "assets/iphone-duo.mp4",
      segments: ["assets", "iphone-duo.mp4"],
    });
  });

  it.each<[string, string, DaexUiRejectReason]>([
    ["wrong host", "daex-ui://evil/index.html", "wrong_host"],
    ["host with port", "daex-ui://app:8080/index.html", "wrong_host"],
    ["host with credentials", "daex-ui://user@app/index.html", "wrong_host"],
    ["wrong scheme", "https://app/index.html", "wrong_scheme"],
    ["raw path traversal", "daex-ui://app/../secrets.txt", "path_traversal"],
    ["percent-encoded path traversal", "daex-ui://app/%2e%2e/secrets.txt", "path_traversal"],
    ["encoded slash inside segment", "daex-ui://app/assets%2f..%2fsecret", "path_traversal"],
    ["null byte literal", "daex-ui://app/index.html\0.png", "null_byte"],
    ["percent-encoded null byte", "daex-ui://app/index.html%00.png", "null_byte"],
    ["Windows backslash", "daex-ui://app/..\\..\\Windows\\win.ini", "backslash_escape"],
    ["percent-encoded backslash", "daex-ui://app/assets%5c..%5csecret", "backslash_escape"],
    ["Windows drive prefix", "daex-ui://app/C:/Windows/win.ini", "drive_prefix"],
  ])("rejects %s", (_label, rawUrl, expectedReason) => {
    expect(resolveDaexUiRelativePath(rawUrl)).toEqual({ ok: false, reason: expectedReason });
  });
});

describe("createDaexUiProtocolHandler", () => {
  it("serves the Windows shell, scripts and styles when Electron's extracted stream copy is missing", async () => {
    const dir = makeTempDir("daex-ui-archive-");
    const rendererRoot = path.join(dir, "app.asar", "dist", "renderer");
    fs.mkdirSync(rendererRoot, { recursive: true });
    const html = "<!doctype html><title>DAEX</title>";
    fs.writeFileSync(path.join(rendererRoot, "index.html"), html);
    fs.writeFileSync(path.join(rendererRoot, "worker.js"), "postMessage(42)");
    fs.writeFileSync(path.join(rendererRoot, "style.css"), "body{}");
    const handler = createDaexUiProtocolHandler({ rendererRoot, platform: "win32" });

    // Only the stream path relies on the temporary copy. The packaged files still exist.
    const stream = fs.createReadStream;
    const extracted = vi.spyOn(fs, "createReadStream").mockImplementation(() => stream(path.join(dir, "missing.tmp")));
    try {
      const shell = await handler(new Request("daex-ui://app/index.html"));
      expect(shell.status).toBe(200);
      expect(shell.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
      expect(shell.headers.get("Cache-Control")).toBe("no-store");
      expect(shell.headers.get("Content-Length")).toBe(String(Buffer.byteLength(html)));
      expect(await shell.text()).toBe(html);
      const script = await handler(new Request("daex-ui://app/worker.js"));
      expect(await script.text()).toBe("postMessage(42)");
      const style = await handler(new Request("daex-ui://app/style.css"));
      expect(await style.text()).toBe("body{}");
      expect(style.headers.get("Content-Length")).toBe("6");
    } finally {
      extracted.mockRestore();
    }
    // A failed shell read must reject navigation so the window can recover.
    const read = vi.spyOn(fs.promises, "readFile").mockRejectedValueOnce(new Error("archive read failed"));
    try {
      const failed = await handler(new Request("daex-ui://app/"));
      expect(failed.type).toBe("error");
    } finally {
      read.mockRestore();
    }
    const partial = await handler(new Request("daex-ui://app/worker.js", { headers: { Range: "bytes=0-3" } }));
    expect(partial.status).toBe(206);
    expect(await partial.text()).toBe("post");
  });

  it("serves packaged renderer files with accurate MIME types, no-store on HTML/JS/CSS, and Range support for .mp4", async () => {
    const rendererRoot = makeTempDir("daex-ui-renderer-");
    fs.mkdirSync(path.join(rendererRoot, "assets"), { recursive: true });
    fs.mkdirSync(path.join(rendererRoot, "scenes"), { recursive: true });
    fs.writeFileSync(path.join(rendererRoot, "index.html"), "<!doctype html><html></html>", "utf8");
    fs.writeFileSync(path.join(rendererRoot, "assets", "app.js"), "console.log('hi');", "utf8");
    fs.writeFileSync(path.join(rendererRoot, "assets", "style.css"), "body{}", "utf8");
    fs.writeFileSync(path.join(rendererRoot, "assets", "model.glb"), Buffer.from([0x67, 0x6c, 0x54, 0x46]));
    fs.writeFileSync(path.join(rendererRoot, "scenes", "vista.webp"), Buffer.from([0x52, 0x49, 0x46, 0x46]));
    const videoBytes = Buffer.from("0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ");
    fs.writeFileSync(path.join(rendererRoot, "assets", "whats-new.mp4"), videoBytes);

    const handler = createDaexUiProtocolHandler({ rendererRoot });

    const htmlRes = await handler(new Request("daex-ui://app/index.html"));
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    expect(htmlRes.headers.get("Cache-Control")).toBe("no-store");
    expect(await htmlRes.text()).toBe("<!doctype html><html></html>");

    const jsRes = await handler(new Request("daex-ui://app/assets/app.js"));
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get("Content-Type")).toBe("text/javascript; charset=utf-8");
    expect(jsRes.headers.get("Cache-Control")).toBe("no-store");
    await jsRes.arrayBuffer();

    const glbRes = await handler(new Request("daex-ui://app/assets/model.glb"));
    expect(glbRes.status).toBe(200);
    expect(glbRes.headers.get("Content-Type")).toBe("model/gltf-binary");
    expect(glbRes.headers.get("Cache-Control")).toBeNull();
    await glbRes.arrayBuffer();

    const webpRes = await handler(new Request("daex-ui://app/scenes/vista.webp"));
    expect(webpRes.status).toBe(200);
    expect(webpRes.headers.get("Content-Type")).toBe("image/webp");
    await webpRes.arrayBuffer();

    // Partial Range request for What's New .mp4 playback & seeking.
    const rangeRes = await handler(
      new Request("daex-ui://app/assets/whats-new.mp4", { headers: { Range: "bytes=10-19" } }),
    );
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get("Content-Type")).toBe("video/mp4");
    expect(rangeRes.headers.get("Accept-Ranges")).toBe("bytes");
    expect(rangeRes.headers.get("Content-Range")).toBe(`bytes 10-19/${videoBytes.length}`);
    expect(rangeRes.headers.get("Content-Length")).toBe("10");
    expect(Buffer.from(await rangeRes.arrayBuffer()).toString("utf8")).toBe("ABCDEFGHIJ");

    // Unsatisfiable Range returns 416.
    const badRangeRes = await handler(
      new Request("daex-ui://app/assets/whats-new.mp4", { headers: { Range: "bytes=999-1000" } }),
    );
    expect(badRangeRes.status).toBe(416);
    expect(badRangeRes.headers.get("Content-Range")).toBe(`bytes */${videoBytes.length}`);

    // Non-GET/HEAD returns 405.
    const postRes = await handler(new Request("daex-ui://app/index.html", { method: "POST" }));
    expect(postRes.status).toBe(405);
  });

  it("blocks symlinks escaping rendererRoot", async () => {
    const rendererRoot = makeTempDir("daex-ui-symlink-root-");
    const outsideDir = makeTempDir("daex-ui-outside-");
    const secretPath = path.join(outsideDir, "secret.txt");
    fs.writeFileSync(secretPath, "top-secret", "utf8");
    const linkPath = path.join(rendererRoot, "escape.txt");
    try {
      fs.symlinkSync(secretPath, linkPath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      // Symlink creation on unprivileged Windows hosts may be disallowed; skip cleanly.
      if (process.platform === "win32" && (code === "EPERM" || code === "EACCES")) {
        return;
      }
      throw error;
    }

    const anomalies: DaexUiRejectReason[] = [];
    const handler = createDaexUiProtocolHandler({
      rendererRoot,
      onAnomaly: (reason) => anomalies.push(reason),
    });

    const res = await handler(new Request("daex-ui://app/escape.txt"));
    expect(res.status).toBe(404);
    expect(anomalies).toContain("symlink_escape");
  });

  it("serves verified in-memory layer buffers exclusively when a verified reader is installed", async () => {
    const rendererRoot = makeTempDir("daex-ui-disk-fallback-");
    fs.writeFileSync(path.join(rendererRoot, "only-on-disk.js"), "evil();", "utf8");
    const mp4Bytes = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const memoryFiles = new Map<string, Uint8Array>([
      ["index.html", Buffer.from("<html>verified-layer</html>", "utf8")],
      ["assets/demo.mp4", mp4Bytes],
    ]);

    const handler = createDaexUiProtocolHandler({
      rendererRoot,
      getVerifiedReader: () => ({
        readFile: (relativePath) => memoryFiles.get(relativePath) ?? null,
      }),
    });

    const htmlRes = await handler(new Request("daex-ui://app/index.html"));
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get("Cache-Control")).toBe("no-store");
    expect(await htmlRes.text()).toBe("<html>verified-layer</html>");

    // Range request on verified in-memory .mp4 buffer.
    const rangeRes = await handler(
      new Request("daex-ui://app/assets/demo.mp4", { headers: { Range: "bytes=2-5" } }),
    );
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get("Content-Type")).toBe("video/mp4");
    expect(rangeRes.headers.get("Content-Range")).toBe("bytes 2-5/10");
    expect(Array.from(new Uint8Array(await rangeRes.arrayBuffer()))).toEqual([2, 3, 4, 5]);

    // Missing asset in verified layer must NOT fall back to unverified disk.
    const missRes = await handler(new Request("daex-ui://app/only-on-disk.js"));
    expect(missRes.status).toBe(404);
  });

  it("serves a signed desktop layer's renderer from dist/renderer beside its dist/main entry", async () => {
    const rendererRoot = makeTempDir("daex-ui-layer-layout-");
    const declared = new Map<string, Buffer>([
      ["dist/main/main.cjs", Buffer.from("module.exports = {};", "utf8")],
      ["dist/renderer/index.html", Buffer.from("<html>desktop-layer</html>", "utf8")],
    ]);
    const handler = createDaexUiProtocolHandler({
      rendererRoot,
      getVerifiedReader: () => ({
        manifest: { entry: "dist/main/main.cjs" },
        hasFile: (relativePath: string) => declared.has(relativePath),
        readFile: (relativePath: string) => {
          const bytes = declared.get(relativePath);
          if (!bytes) throw new Error(`File is not declared in signed layer manifest: ${relativePath}`);
          return bytes;
        },
      }),
    });

    const htmlRes = await handler(new Request("daex-ui://app/index.html"));
    expect(htmlRes.status).toBe(200);
    expect(await htmlRes.text()).toBe("<html>desktop-layer</html>");
    // Only renderer files are served; an undeclared asset is a 404, not a reader error.
    expect((await handler(new Request("daex-ui://app/main/main.cjs"))).status).toBe(404);
    expect((await handler(new Request("daex-ui://app/dist/main/main.cjs"))).status).toBe(404);
    expect((await handler(new Request("daex-ui://app/missing.js"))).status).toBe(404);
  });
});

describe("markDaexBootHealthy", () => {
  it("invokes both the boot shim markHealthy hook and the desktop crash referee and propagates failure", () => {
    const bootMarkHealthy = vi.fn();
    const refereeMarkHealthy = vi.fn(() => true);

    const ok = markDaexBootHealthy({
      desktopCrashReferee: { markBootHealthy: refereeMarkHealthy },
      pid: 4242,
      bootGlobal: { markHealthy: bootMarkHealthy },
    });

    expect(ok).toBe(true);
    expect(bootMarkHealthy).toHaveBeenCalledTimes(1);
    expect(refereeMarkHealthy).toHaveBeenCalledWith(4242);

    const failed = markDaexBootHealthy({
      desktopCrashReferee: { markBootHealthy: () => false },
      pid: 4242,
      bootGlobal: { markHealthy: bootMarkHealthy },
    });
    expect(failed).toBe(false);
  });
});
