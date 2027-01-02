import { cloudClaudeRow, type CloudClaudeAccount } from "../../../shared/cloudClaude";
import { isAdeCloudComputer } from "./cloudComputerRules";

/**
 * Whether this Cloud computer may run a Claude subscription in Chat and use the
 * account's setup token. The account server decides (`cloudClaude.ts`). Until
 * one read lands it is off, which is the CLI-only rule. A read that fails keeps
 * the last answer, so a short outage does not stop a chat that was working.
 */
type ReadSignIns = () => Promise<{
  signIns: readonly { id: string; enabled?: boolean; saved?: boolean; accounts?: readonly CloudClaudeAccount[] }[];
  unknown?: boolean;
} | null | undefined>;
/** Which Claude accounts have a setup token now. None while the switch is off. */
type TokensChanged = (tokens: { main: boolean; accounts: readonly CloudClaudeAccount[] }) => void;

const FRESH_MS = 30_000;
const READ_TIMEOUT_MS = 8_000;

let reader: ReadSignIns | null = null;
let onTokens: TokensChanged | null = null;
let enabled = false;
let readAt = 0;
let inFlight: Promise<void> | null = null;

export function setCloudClaudeSwitchReader(next: ReadSignIns | null, tokensChanged: TokensChanged | null = null): void {
  reader = next;
  onTokens = tokensChanged;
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

export async function refreshCloudClaudeSwitch(onError?: (error: unknown) => void, maxAgeMs = FRESH_MS): Promise<boolean> {
  if (!reader || !isAdeCloudComputer()) return false;
  if (readAt && Date.now() - readAt < maxAgeMs) return cloudClaudeOn();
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
      const row = cloudClaudeRow(answer.signIns);
      enabled = row?.enabled === true;
      // An unreadable vault says nothing about which tokens are saved.
      if (!enabled || !answer.unknown) {
        onTokens?.({ main: enabled && row?.saved === true, accounts: enabled ? row?.accounts ?? [] : [] });
      }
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
