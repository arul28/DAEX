import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadSdkWorkerModule } from "./sdkWorkerLoader";

describe("loadSdkWorkerModule", () => {
  const originalGetBuiltinModule = (process as NodeJS.Process & { getBuiltinModule?: unknown }).getBuiltinModule;

  afterEach(() => {
    vi.restoreAllMocks();
    Object.defineProperty(process, "getBuiltinModule", {
      value: originalGetBuiltinModule,
      configurable: true,
      writable: true,
    });
  });

  it("loads and executes a worker bundle from node:sea assets when running in SEA mode", async () => {
    Object.defineProperty(process, "getBuiltinModule", {
      value: (id: string) =>
        id === "node:sea"
          ? {
              isSea: () => true,
              getAsset: (key: string) =>
                key === "droidSdkWorker.cjs"
                  ? "exports.workerLoaded = true; exports.echo = (v) => `sea:${v}`;"
                  : null,
            }
          : undefined,
      configurable: true,
      writable: true,
    });

    const mod = (await loadSdkWorkerModule("droid")) as {
      workerLoaded?: boolean;
      echo?: (v: string) => string;
    };
    expect(mod.workerLoaded).toBe(true);
    expect(mod.echo?.("ok")).toBe("sea:ok");
  });

  it("resolves dynamic SDK imports from the standalone runtime outside the binary directory", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "daex-worker-"));
    try {
      const sdk = path.join(root, "node_modules", "fixture-sdk");
      fs.mkdirSync(sdk, { recursive: true });
      fs.writeFileSync(path.join(sdk, "package.json"), JSON.stringify({ exports: "./sdk.mjs" }));
      fs.writeFileSync(path.join(sdk, "sdk.mjs"), "export const version = 42;");
      vi.stubEnv("ADE_RESOLVED_RUNTIME_ROOT", root);
      Object.defineProperty(process, "getBuiltinModule", {
        value: (id: string) => id === "node:sea" ? {
          isSea: () => true,
          getAsset: () => 'module.exports = import("fixture-sdk").then(sdk => sdk.version);',
        } : originalGetBuiltinModule?.(id),
        configurable: true,
        writable: true,
      });

      await expect(loadSdkWorkerModule("cursor")).resolves.toBe(42);
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("throws a clear error when running in SEA mode and the worker asset is missing", async () => {
    Object.defineProperty(process, "getBuiltinModule", {
      value: (id: string) =>
        id === "node:sea"
          ? {
              isSea: () => true,
              getAsset: () => null,
            }
          : undefined,
      configurable: true,
      writable: true,
    });

    await expect(loadSdkWorkerModule("pi")).rejects.toThrow(/Missing SEA asset 'piSdkWorker\.cjs'/);
  });
});
