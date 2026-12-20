import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

import type { Logger } from "../logging/logger";
import { pngDimensions } from "../shared/imageDimensions";
import {
  createHeadlessScenePreviewer,
  resolveHeadlessChromiumBinary,
} from "./headlessScenePreviewRenderer";

const chromiumPath = resolveHeadlessChromiumBinary();
const silentLogger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
} as unknown as Logger;

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-headless-scene-test-"));

afterAll(() => {
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

function createPreviewer(overrides: { settleDeadlineMs?: number; hardDeadlineMs?: number } = {}) {
  const rendererDir = path.join(tempRoot, "renderer");
  fs.mkdirSync(rendererDir, { recursive: true });
  return createHeadlessScenePreviewer({
    appPath: rendererDir,
    rendererDir,
    logger: silentLogger,
    chromiumPath,
    tempRoot,
    ...overrides,
  });
}

function leftoverProfiles(): string[] {
  return fs.readdirSync(tempRoot).filter((name) => name.startsWith("ade-scene-preview-"));
}

describe.skipIf(!chromiumPath)("headlessScenePreviewRenderer", () => {
  it("renders a valid scene to a PNG and cleans up its temporary profile", async () => {
    const previewer = createPreviewer();
    try {
      const result = await previewer.render({
        source: '<!-- @scene title="KPI" -->\n<div style="padding:16px;font-size:20px;">42</div>',
        width: 520,
      });
      expect(result.title).toBe("KPI");
      expect(result.readyMs).not.toBeNull();
      expect(result.settledMs).not.toBeNull();
      expect(result.screenshotBase64).toBeTruthy();
      const dims = pngDimensions(Buffer.from(result.screenshotBase64!, "base64"));
      expect(dims?.width).toBe(520);
      expect(dims?.height).toBeGreaterThan(0);
      expect(result.problems.filter((p) => p.kind === "error" || p.kind === "policy")).toHaveLength(0);
      expect(leftoverProfiles()).toHaveLength(0);
    } finally {
      previewer.dispose();
    }
  }, 30_000);

  it("blocks fetch, Image, and WebSocket exfiltration attempts with zero server hits and records a policy problem", async () => {
    let hits = 0;
    const server = http.createServer((_req, res) => {
      hits += 1;
      res.writeHead(200);
      res.end("leaked");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const previewer = createPreviewer();
    try {
      const result = await previewer.render({
        source: `<!-- @scene title="Exfil" -->
<div id="out">attempting</div>
<script>
  try { fetch("http://127.0.0.1:${port}/fetch"); } catch (e) {}
  try { const img = new Image(); img.src = "http://127.0.0.1:${port}/img.png"; } catch (e) {}
  try { new WebSocket("ws://127.0.0.1:${port}/ws"); } catch (e) {}
</script>`,
      });
      expect(hits).toBe(0);
      expect(result.problems.some((problem) => problem.kind === "policy")).toBe(true);
      expect(leftoverProfiles()).toHaveLength(0);
    } finally {
      previewer.dispose();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 30_000);

  it("terminates an endless-loop scene at the hard deadline and removes its temp profile", async () => {
    const previewer = createPreviewer({ settleDeadlineMs: 5_000, hardDeadlineMs: 2_500 });
    try {
      const result = await previewer.render({
        source: '<!-- @scene title="Hang" -->\n<script>while (true) {}</script>',
      });
      expect(result.screenshotBase64).toBeNull();
      expect(result.problems.some((problem) => problem.kind === "timeout")).toBe(true);
      expect(leftoverProfiles()).toHaveLength(0);
    } finally {
      previewer.dispose();
    }
  }, 20_000);

  it("handles 5 sequential renders cleanly without leaking temp profiles", async () => {
    const previewer = createPreviewer();
    try {
      for (let i = 0; i < 5; i += 1) {
        const result = await previewer.render({
          source: `<!-- @scene title="Seq ${i}" -->\n<div style="padding:12px;">Item ${i}</div>`,
          width: 480,
        });
        expect(result.screenshotBase64).toBeTruthy();
        expect(result.readyMs).not.toBeNull();
      }
      expect(leftoverProfiles()).toHaveLength(0);
    } finally {
      previewer.dispose();
    }
  }, 60_000);
});
