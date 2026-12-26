import "../../scripts/check-test-temp.mjs";
import path from "node:path";
import { defineConfig } from "vitest/config";
import { BaseSequencer } from "vitest/node";
import { createDurationShardSequencer } from "../../scripts/ci/test-shards.mjs";
import { windowsScaledTimeout } from "./vitest.timeouts";

// These tests do real file, SQLite and socket work, and a busy CI runner can be
// several times slower than a Mac, so the 5 s default times out on tests that
// pass. The same limit as the desktop package. Assertion failures still fail.
const timeoutMs = windowsScaledTimeout(20_000);

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.{ts,tsx}"],
    setupFiles: ["src/test/setup.ts"],
    testTimeout: timeoutMs,
    hookTimeout: timeoutMs,
    // `--shard=N/M` splits the files by their recorded durations instead of
    // by a hash of their paths.
    sequence: {
      sequencer: createDurationShardSequencer(BaseSequencer, {
        durationsFile: path.resolve(__dirname, "vitest.durations.json"),
        // The recorded durations leave out import and setup time; this
        // adds a small fixed cost for each file.
        perFileMs: 300,
      }),
    },
    coverage: {
      provider: "v8",
      reporter: ["text", "lcov"],
      include: ["src/**/*.{ts,tsx}"],
      exclude: ["src/**/*.test.{ts,tsx}", "src/**/*.d.ts", "src/test/**"],
    },
  }
});
