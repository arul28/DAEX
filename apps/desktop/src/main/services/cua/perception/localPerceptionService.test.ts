import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { decode } from "jpeg-js";
import { PNG } from "pngjs";
import { expect, it } from "vitest";
import { LocalPerceptionService, mapCropPointToOriginal } from "./localPerceptionService";

it("keeps concurrent frame pixels paired with their original click coordinates across JPEG padding", async () => {
  const service = new LocalPerceptionService();
  try {
    // The left and right edges contain distinct targets. Interchanging
    // replies or treating the padding as content would click the wrong one.
    const width = 720, height = 40;
    const png = new PNG({ width, height });
    const rgba = png.data.fill(255);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const offset = (y * width + x) * 4;
        rgba[offset + 1] = 0;
        rgba[offset + (x < width / 2 ? 2 : 0)] = 0;
      }
    }
    // A transparent band inside the image must blend onto white, not black.
    rgba.fill(0, 16 * width * 4, 24 * width * 4);
    const [left, right] = await Promise.all([
      service.cropZoomRegion({ rgba, width, height }, 0, 0),
      service.cropZoomRegion(PNG.sync.write(png), width, height),
    ]);
    for (const [index, crop] of [left, right].entries()) {
      const image = decode(crop.jpegBuffer);
      const channel = (y: number, c: number) => image.data[(y * image.width + image.width / 2) * 4 + c];
      const top = Array.from({ length: image.height }, (_, y) => y).find(y => channel(y, 1) < 128)!;
      expect(top).toBeGreaterThan(0);
      expect(channel(top + 10, index * 2)).toBeGreaterThan(220);
      expect(channel(top + 10, 2 - index * 2)).toBeLessThan(35);
      expect(channel(image.height / 2, 1)).toBeGreaterThan(235);
      const quarter = (image.height - 2 * top) / 4;
      const point = mapCropPointToOriginal(crop, 0.5, (top + quarter) / image.height);
      expect(point.x).toBe(index === 0 ? 180 : 540);
      expect(Math.abs(point.y - 10)).toBeLessThan(0.5);
    }
  } finally {
    service.dispose();
  }
});

it("confirms a canvas repaint with the default-only CommonJS codec shipped by the CLI", async () => {
  const plugin = "../../../../../../../scripts/build/lazyCommonJs";
  const { lazyCommonJs } = await import(plugin);
  const outdir = mkdtempSync(join(tmpdir(), "perception-cjs-"));
  let service: LocalPerceptionService | undefined;
  try {
    const bundle = await build({
      entryPoints: { perception: join(__dirname, "localPerceptionService.ts") },
      platform: "node", format: "cjs", bundle: true, minify: true, target: "node22",
      outdir, outExtension: { ".js": ".cjs" }, write: false, metafile: true,
      plugins: [lazyCommonJs(["perception"], /localPerceptionService$/)],
    });
    for (const file of bundle.outputFiles) writeFileSync(file.path, file.contents);
    // The portable image worker resolves installed codecs beside the CLI.
    symlinkSync(resolve("node_modules"), join(outdir, "node_modules"), "junction");
    const bundled: { localPerceptionService: LocalPerceptionService } = require(join(outdir, "perception.cjs"));
    service = bundled.localPerceptionService;
    const png = new PNG({ width: 280, height: 280 });
    png.data.fill(255);
    const before = PNG.sync.write(png);
    for (let y = 120; y < 160; y++) {
      for (let x = 120; x < 160; x++) png.data[4 * (y * png.width + x)] = 0;
    }
    const after = PNG.sync.write(png);
    expect(await service.compareTarget(before, after, 40, 40)).toBe("stable");
    expect(await service.compareTarget(before, after, 140, 140)).toBe("changed");
  } finally {
    service?.dispose();
    rmSync(outdir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
