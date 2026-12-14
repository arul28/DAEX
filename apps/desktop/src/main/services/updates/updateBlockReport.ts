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
  /**
   * Removes a refusal: a new remote install takes over. The installer's report
   * stays (its time already says it is older). Never rejects.
   */
  clear(): Promise<void>;
  /** Removes a refusal for the version this app now runs. Never rejects. */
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
  // One file, one step at a time: a read and the delete it decides never
  // straddle a newer write.
  let queue: Promise<void> = Promise.resolve();
  const serial = (step: () => Promise<void>): Promise<void> => {
    queue = queue.then(step, step);
    return queue;
  };
  /** The refusal in the file, or null for none, the installer's report, or a broken file. */
  const readRefusal = async (): Promise<{ targetVersion: string } | null> => {
    let raw: unknown;
    try {
      raw = JSON.parse((await fs.promises.readFile(filePath, "utf8")).replace(/^\uFEFF/, ""));
    } catch (error) {
      // No report is the usual case. A broken one is left to the installer
      // and the brain, which both skip it.
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") warn("read", error);
      return null;
    }
    if (!raw || typeof raw !== "object") return null;
    const record = raw as Record<string, unknown>;
    if (record.kind !== UPDATE_BLOCK_REFUSED_KIND) return null;
    return { targetVersion: typeof record.targetVersion === "string" ? record.targetVersion.trim() : "" };
  };
  const removeRefusal = async (landedOn?: string): Promise<void> => {
    const refusal = await readRefusal();
    if (!refusal) return;
    // A refusal for another version still speaks for that request: a switch to
    // an older track can be refused while a newer build runs.
    if (landedOn !== undefined && (!refusal.targetVersion || compareUpdateVersions(landedOn, refusal.targetVersion) !== 0)) return;
    try {
      await fs.promises.rm(filePath, { force: true });
    } catch (error) {
      warn("clear", error);
    }
  };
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
    clear: () => serial(() => removeRefusal()),
    clearIfLanded: (currentVersion) => serial(() => removeRefusal(currentVersion)),
  };
}
