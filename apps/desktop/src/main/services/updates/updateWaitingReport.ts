import fs from "node:fs";
import path from "node:path";
import type { AutoUpdateSnapshot } from "../../../shared/types";
import { UPDATE_WAITING_REPORT_FILE } from "../../../shared/updateInstallTiming";
import { writeFileAtomicAsync } from "../state/durableFile";

/**
 * Writes `<ADE home>/runtime/update-waiting.json`: the downloaded update this
 * app has not installed yet, and why. The brain passes it on to the person's
 * other computers (`hostUpdateFacts.ts`), and only while `pid` runs, so a quit
 * or a crash leaves nothing to clean up.
 */
export function createUpdateWaitingReporter(args: {
  runtimeDir: string;
  logger: { warn(event: string, meta: Record<string, unknown>): void };
}): (snapshot: AutoUpdateSnapshot) => void {
  const filePath = path.join(args.runtimeDir, UPDATE_WAITING_REPORT_FILE);
  let written: string | null = null;
  let queue: Promise<void> = Promise.resolve();
  return (snapshot) => {
    const report = snapshot.status === "ready" && snapshot.version
      ? JSON.stringify({ version: snapshot.version, waitingFor: snapshot.waitingFor ?? null, pid: process.pid })
      : null;
    if (report === written) return;
    written = report;
    queue = queue.then(async () => {
      try {
        if (report === null) {
          await fs.promises.rm(filePath, { force: true });
          return;
        }
        await fs.promises.mkdir(args.runtimeDir, { recursive: true });
        await writeFileAtomicAsync(filePath, report);
      } catch (error) {
        args.logger.warn("autoUpdate.update_waiting_report_failed", {
          code: (error as NodeJS.ErrnoException)?.code ?? null,
        });
      }
    });
  };
}
