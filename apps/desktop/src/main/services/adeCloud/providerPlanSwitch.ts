import { PLAN_PROVIDERS, providerPlanRow, type PlanAccount, type PlanProvider, type ProviderPlanRow } from "../../../shared/providerPlans";
import { isAdeCloudComputer } from "./cloudComputerRules";

/**
 * Whether this Cloud computer may run a Claude or ChatGPT subscription in Chat
 * and use the sign-in saved for it. The account server decides
 * (`providerPlans.ts`). Until one read lands both are off, which is the
 * CLI-only rule. A read that fails keeps the last answer, so a short outage
 * does not stop a chat that was working.
 */
type ReadSignIns = () => Promise<{ signIns: readonly ProviderPlanRow[]; unknown?: boolean } | null | undefined>;
/** What is saved for one provider now. Empty while its switch is off. */
export type SavedPlans = { main: PlanAccount | null; accounts: readonly PlanAccount[] };
type PlansChanged = (provider: PlanProvider, saved: SavedPlans) => unknown;

const FRESH_MS = 30_000;
const READ_TIMEOUT_MS = 8_000;
/** After a read that failed, a start goes on with the last answer for this long instead of waiting again. */
const RETRY_MS = 20_000;

let reader: ReadSignIns | null = null;
let onPlans: PlansChanged | null = null;
const enabled = new Set<PlanProvider>();
let readAt = 0;
let failedAt = 0;
let inFlight: Promise<void> | null = null;
/** The last answer on its way into place, per provider: one provider's start never waits for the other's. */
const applying = new Map<PlanProvider, Promise<unknown>>();

export function setProviderPlanReader(next: ReadSignIns | null, plansChanged: PlansChanged | null = null): void {
  reader = next;
  onPlans = plansChanged;
  enabled.clear();
  readAt = 0;
  failedAt = 0;
  inFlight = null;
  applying.clear();
}

/** The last answer. Call `refreshProviderPlan` first wherever a start can wait. */
export function providerPlanOn(provider: PlanProvider): boolean {
  return enabled.has(provider) && isAdeCloudComputer();
}

/** True once at least one authoritative plan-switch read has landed on this computer. */
export function providerPlanReadKnown(): boolean {
  return readAt > 0 && isAdeCloudComputer();
}

/** True until a read says off: a warm start made now could miss the saved sign-in. */
export function providerPlanMayBeOn(provider: PlanProvider): boolean {
  return reader !== null && (readAt === 0 || enabled.has(provider)) && isAdeCloudComputer();
}

export async function refreshProviderPlan(provider: PlanProvider, onError?: (error: unknown) => void, maxAgeMs = FRESH_MS): Promise<boolean> {
  if (!reader || !isAdeCloudComputer()) return false;
  const report = onError ?? ((error: unknown) =>
    console.warn(`[provider_plan] read failed, the last answer stays: ${error instanceof Error ? error.message : String(error)}`));
  const now = Date.now();
  if ((readAt && now - readAt < maxAgeMs) || (maxAgeMs > 0 && now - failedAt < RETRY_MS)) {
    await applying.get(provider);
    return providerPlanOn(provider);
  }
  const read = reader;
  inFlight ??= (async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const answer = await Promise.race([
        read(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("The provider plan read timed out.")), READ_TIMEOUT_MS);
        }),
      ]);
      if (!answer || read !== reader) return;
      for (const each of PLAN_PROVIDERS) {
        const row = providerPlanRow(answer.signIns, each);
        const on = row?.enabled === true;
        if (on) enabled.add(each);
        else enabled.delete(each);
        // A list that could not be read in full says nothing about what is saved.
        if (on && answer.unknown) continue;
        const saved: SavedPlans = {
          main: on && row.saved ? { id: row.id, name: row.name ?? "", savedAt: row.savedAt ?? null, ...(row.needsSignIn ? { needsSignIn: true } : {}) } : null,
          accounts: on ? row.accounts ?? [] : [],
        };
        // One at a time, oldest first, so a later answer always has the last word.
        applying.set(each, Promise.resolve(applying.get(each)).then(() => onPlans?.(each, saved)).catch(report));
      }
      readAt = Date.now();
      failedAt = 0;
    } catch (error) {
      failedAt = Date.now();
      report(error);
    } finally {
      clearTimeout(timer);
      if (read === reader) inFlight = null;
    }
  })();
  await inFlight;
  // A start that waited for the read finds the sign-in in place.
  await applying.get(provider);
  return providerPlanOn(provider);
}
