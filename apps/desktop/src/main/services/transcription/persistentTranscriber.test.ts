import { expect, it } from "vitest";
import { createPersistentTranscriber } from "./persistentTranscriber";

it("releases pending model loads when a worker is replaced or the app quits", async () => {
  const worker = createPersistentTranscriber({
    logger: console,
    idleUnloadMs: 0,
    loadTimeoutMs: 60_000,
    failureCooldownMs: 0,
  });
  // Use a real executable, without a speech model. Both shutdowns happen
  // synchronously before any child can report readiness or exit.
  const config = { binaryPath: process.execPath, modelPath: "first.gguf", threads: 1 };
  const first = worker.ensureReady(config);
  const second = worker.ensureReady({ ...config, modelPath: "second.gguf" });
  worker.dispose();
  await expect(first).rejects.toMatchObject({ kind: "unavailable" });
  await expect(second).rejects.toMatchObject({ kind: "unavailable" });
});
