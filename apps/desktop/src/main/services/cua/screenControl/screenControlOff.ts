import fs from "node:fs";
import { isBotId, type BotId } from "../../../../shared/types/bots";
import type { Logger } from "../../logging/logger";
import { writeTextAtomic } from "../../shared/utils";
import type { ScreenControlDeps } from "./screenControl";

/**
 * Keeps which Scouts the person turned off on this computer, over a restart.
 * One file in DAEX's own folder of this computer, not the project database:
 * that one syncs, and another computer must not turn a Scout on again here.
 *
 * A file that cannot be read turns every Scout off while this brain runs: the
 * person picks a mode to go on.
 */
export function createScreenControlOffFile(file: string, logger: Pick<Logger, "warn">): NonNullable<ScreenControlDeps["saved"]> {
  let known: Set<BotId> | null = null;
  /** The Scouts turned on since the file could not be read; null when it could. */
  let on: Set<BotId> | null = null;

  const read = (): Set<BotId> => {
    const off = new Set<BotId>();
    try {
      const saved = JSON.parse(fs.readFileSync(file, "utf8")) as { off?: unknown };
      if (!Array.isArray(saved?.off)) throw new Error("not a list");
      for (const id of saved.off) if (isBotId(id)) off.add(id);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        on ??= new Set();
        logger.warn("screen_control.off_unreadable", { error: String(error) });
      }
    }
    return off;
  };

  return {
    isOff: (botId) => (known ??= read()).has(botId) || (on != null && !on.has(botId)),
    setOff(botId, next) {
      // Each project's runtime, and the Scouts' own, has a store on this one
      // file, so a change goes into what the file says now.
      known = read();
      if (next) {
        known.add(botId);
        on?.delete(botId);
      } else {
        known.delete(botId);
        on?.add(botId);
      }
      try {
        writeTextAtomic(file, JSON.stringify({ off: [...known] }));
      } catch (error) {
        logger.warn("screen_control.off_not_saved", { error: String(error) });
      }
    },
  };
}
