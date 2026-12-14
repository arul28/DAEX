import fs from "node:fs";
import path from "node:path";
import { compareUpdateVersions } from "../../../shared/updateVersions";
import { readUpdateBlockMessage, UPDATE_BLOCK_REFUSED_KIND } from "../../../shared/updateBlock";
import { writeFileAtomicAsync } from "../state/durableFile";

/**
 * `<ADE home>/runtime/update-blocked.json`, written by this app when an update
 * another computer asked for stops after the answer went back ("downloading"
 * or "installing"). The brain reads the same file (`hostUpdateFacts.ts`) and
 * sends it in `runtimeInfo.lastUpdateBlock`, so the asking computer stops
 * waiting with the real reason. The Windows installer writes this file too
 * (`ade-update-holders.ps1`), with the processes that held its files and no
 * `kind`.
 */
export type UpdateBlockReportWriter = {
  /** Writes a refusal for `targetVersion`. Never rejects. */
  write(report: { targetVersion: string | null; message: string }): Promise<void>;
  /** Removes the report: a new remote install starts. Never rejects. */
  clear(): Promise<void>;
  /** Removes a refusal for a version this app now runs (or passed). Never rejects. */
  clearIfLanded(currentVersion: string): Promise<void>;
};

export function createUpdateBlockReportWriter(args: {
  runtimeDir: string;
  logger: { warn(event: string, meta: Record<string, unknown>): void };
  now?: () => number;
}): UpdateBlockReportWriter {
  const filePath = path.join(args.runtimeDir, "update-blocked.json");
  const now = args.now ?? Date.now;
  const warn = (step: string, error: unknown) => {
    args.logger.warn("autoUpdate.update_block_report_failed", {
      step,
      code: (error as NodeJS.ErrnoException)?.code ?? null,
    });
  };
  // One file, one writer at a time: a clear never lands after a newer write.
  let queue: Promise<void> = Promise.resolve();
  const serial = (step: () => Promise<void>): Promise<void> => {
    queue = queue.then(step, step);
    return queue;
  };
  const clear = () => serial(async () => {
    try {
      await fs.promises.rm(filePath, { force: true });
    } catch (error) {
      warn("clear", error);
    }
  });
  return {
    write({ targetVersion, message }) {
      // Stamped when it stopped, not when an earlier file step lets it through.
      const report = {
        at: new Date(now()).toISOString(),
        kind: UPDATE_BLOCK_REFUSED_KIND,
        targetVersion: targetVersion?.trim() || null,
        message: readUpdateBlockMessage(message) ?? "The update stopped.",
        holders: [],
      };
      return serial(async () => {
        try {
          await fs.promises.mkdir(args.runtimeDir, { recursive: true });
          // Retries a rename the brain's read holds up on Windows.
          await writeFileAtomicAsync(filePath, JSON.stringify(report));
        } catch (error) {
          warn("write", error);
        }
      });
    },
    clear,
    async clearIfLanded(currentVersion) {
      let raw: unknown;
      try {
        raw = JSON.parse((await fs.promises.readFile(filePath, "utf8")).replace(/^\uFEFF/, ""));
      } catch (error) {
        // No report is the usual case. A broken one is left to the installer
        // and the brain, which both skip it.
        if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") warn("read", error);
        return;
      }
      if (!raw || typeof raw !== "object") return;
      const record = raw as Record<string, unknown>;
      // The installer's own report stays: the next launch reads it.
      if (record.kind !== UPDATE_BLOCK_REFUSED_KIND) return;
      const target = typeof record.targetVersion === "string" ? record.targetVersion.trim() : "";
      if (target && compareUpdateVersions(currentVersion, target) < 0) return;
      await clear();
    },
  };
}
