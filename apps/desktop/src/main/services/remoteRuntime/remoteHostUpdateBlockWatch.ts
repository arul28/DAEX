import type { RemoteRuntimeUpdateBlock } from "../../../shared/types/remoteRuntime";
import { sameUpdateBlock, updateRefusalMatches } from "../../../shared/updateBlock";

/**
 * The timers behind "hear at once when a machine stops an update this computer
 * sent". After the machine answered "downloading" or "installing", its app may
 * still stop the update (agents started, the download failed) and say why in
 * `runtimeInfo.lastUpdateBlock` (`updateBlockReport.ts` on that machine). A
 * connect reads that report, but a link that stays up never reconnects, so the
 * watch reads it again every few seconds. What a read is (on the open link
 * only, never a dial) and what a new report changes are the owner's calls.
 */
export type HostUpdateBlockWatchCallbacks = {
  /** The machine's report now, or undefined when it could not be read this time. */
  read(targetId: string): Promise<RemoteRuntimeUpdateBlock | null | undefined>;
  /** The report changed since the last read. */
  onBlock(targetId: string, block: RemoteRuntimeUpdateBlock | null): void;
  /** The update is over another way: the machine is gone or runs the target version. */
  isSettled(targetId: string, targetVersion: string | null): boolean;
  /** The report the connection holds now. */
  current(targetId: string): RemoteRuntimeUpdateBlock | null;
};

export type HostUpdateBlockWatchOptions = {
  forMs: number;
  /** When the request left this computer; a refusal written after it is its answer. */
  sentAtMs: number;
  targetVersion: string | null;
};

/** How often a machine landing an update this computer sent is asked for its report. */
export const HOST_UPDATE_BLOCK_POLL_MS = 4_000;

type Watch = { timer: NodeJS.Timeout | null };

export class HostUpdateBlockWatches {
  private readonly byTargetId = new Map<string, Watch>();

  constructor(private readonly callbacks: HostUpdateBlockWatchCallbacks) {}

  /**
   * Reads the machine's report until `forMs` passes, the machine says why it
   * stopped this update, or the update is over another way.
   */
  start(targetId: string, options: HostUpdateBlockWatchOptions): void {
    this.stop(targetId);
    const untilMs = Date.now() + options.forMs;
    const watch: Watch = { timer: null };
    this.byTargetId.set(targetId, watch);
    const current = () => this.byTargetId.get(targetId) === watch;
    const next = () => {
      if (!current()) return;
      watch.timer = setTimeout(() => void tick(), HOST_UPDATE_BLOCK_POLL_MS);
      watch.timer.unref?.();
    };
    const tick = async (): Promise<void> => {
      if (!current()) return;
      if (Date.now() >= untilMs || this.callbacks.isSettled(targetId, options.targetVersion)) {
        this.stop(targetId);
        return;
      }
      const block = await this.callbacks.read(targetId);
      if (!current()) return;
      if (block !== undefined) {
        if (!sameUpdateBlock(this.callbacks.current(targetId), block)) this.callbacks.onBlock(targetId, block);
        // The machine said why it stopped: the update cards have their answer.
        if (updateRefusalMatches(block, { startedAtMs: options.sentAtMs, targetVersion: options.targetVersion })) {
          this.stop(targetId);
          return;
        }
      }
      next();
    };
    next();
  }

  stop(targetId: string): void {
    const watch = this.byTargetId.get(targetId);
    if (!watch) return;
    this.byTargetId.delete(targetId);
    if (watch.timer) clearTimeout(watch.timer);
    watch.timer = null;
  }

  stopAll(): void {
    for (const targetId of [...this.byTargetId.keys()]) this.stop(targetId);
  }
}
