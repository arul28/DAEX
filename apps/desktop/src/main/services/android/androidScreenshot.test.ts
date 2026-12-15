import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PNG } from "pngjs";
import { expect, it, vi } from "vitest";
import { runAdb } from "./adb";
import { takeAndroidScreenshot } from "./androidScreenshot";

vi.mock("./adb", () => ({ runAdb: vi.fn() }));

it("keeps lossless captures independent when two emulators share a service and raw transfers fail", async () => {
  const root = mkdtempSync(join(tmpdir(), "android-png-"));
  const signal = new AbortController().signal;
  const attempts: string[] = [];
  const a = "emulator-5554", b = "emulator-5556";
  const png = (serial: string) => {
    const image = new PNG({ width: 2, height: 2 });
    image.data.fill(serial === a ? 128 : 255);
    return PNG.sync.write(image);
  };
  vi.mocked(runAdb).mockImplementation(async (_, args, options) => {
    const serial = options!.serial!;
    if (!args.includes("-p")) {
      attempts.push(serial);
      throw new Error("raw transfer timed out");
    }
    return { stdout: png(serial), stderr: "", exitCode: 0 };
  });
  try {
    for (const serial of [a, b, a, b]) {
      const shot = await takeAndroidScreenshot({
        signal, platform: process.platform, laneId: serial, laneRoot: () => root, dataDir: root,
        workCopy: false, preferJpeg: true, outPath: serial + ".png", now: () => new Date(),
        requireBooted: async () => ({ serial, adbPath: "adb" }),
      });
      expect(readFileSync(shot.path)).toEqual(png(serial));
    }
    expect(attempts).toEqual([a, b]);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
