import { cloudClaudeRow } from "../../../shared/cloudClaude";
import { isAdeCloudComputer } from "./cloudComputerRules";

/**
 * Whether this Cloud computer may run a Claude subscription in Chat and use the
 * account's setup token. The account server decides (`cloudClaude.ts`). Until
 * one read lands it is off, which is the CLI-only rule. A read that fails keeps
 * the last answer, so a short outage does not stop a chat that was working.
 */
type ReadSignIns = () => Promise<{ signIns: readonly { id: string; enabled?: boolean }[] } | null | undefined>;

const FRESH_MS = 30_000;
const READ_TIMEOUT_MS = 8_000;

let reader: ReadSignIns | null = null;
let enabled = false;
let readAt = 0;
let inFlight: Promise<void> | null = null;

export function setCloudClaudeSwitchReader(next: ReadSignIns | null): void {
  reader = next;
  enabled = false;
  readAt = 0;
  inFlight = null;
}

/** The last answer. Call `refreshCloudClaudeSwitch` first wherever a start can wait. */
export function cloudClaudeOn(): boolean {
  return enabled && isAdeCloudComputer();
}

/** True until a read says off: a warm start made now could miss the setup token. */
export function cloudClaudeMayBeOn(): boolean {
  return reader !== null && (readAt === 0 || enabled) && isAdeCloudComputer();
}

export async function refreshCloudClaudeSwitch(onError?: (error: unknown) => void): Promise<boolean> {
  if (!reader || !isAdeCloudComputer()) return false;
  if (readAt && Date.now() - readAt < FRESH_MS) return cloudClaudeOn();
  const read = reader;
  inFlight ??= (async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const answer = await Promise.race([
        read(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("The Claude switch read timed out.")), READ_TIMEOUT_MS);
        }),
      ]);
      if (!answer || read !== reader) return;
      enabled = cloudClaudeRow(answer.signIns)?.enabled === true;
      readAt = Date.now();
    } catch (error) {
      onError?.(error);
    } finally {
      clearTimeout(timer);
      if (read === reader) inFlight = null;
    }
  })();
  await inFlight;
  return cloudClaudeOn();
}
