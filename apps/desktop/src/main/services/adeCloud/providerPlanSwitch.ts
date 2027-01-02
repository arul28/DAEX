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
type PlansChanged = (provider: PlanProvider, saved: SavedPlans) => void | Promise<void>;

const FRESH_MS = 30_000;
const READ_TIMEOUT_MS = 8_000;

let reader: ReadSignIns | null = null;
let onPlans: PlansChanged | null = null;
const enabled = new Set<PlanProvider>();
let readAt = 0;
let inFlight: Promise<void> | null = null;

export function setProviderPlanReader(next: ReadSignIns | null, plansChanged: PlansChanged | null = null): void {
  reader = next;
  onPlans = plansChanged;
  enabled.clear();
  readAt = 0;
  inFlight = null;
}

/** The last answer. Call `refreshProviderPlan` first wherever a start can wait. */
export function providerPlanOn(provider: PlanProvider): boolean {
  return enabled.has(provider) && isAdeCloudComputer();
}

/** True until a read says off: a warm start made now could miss the saved sign-in. */
export function providerPlanMayBeOn(provider: PlanProvider): boolean {
  return reader !== null && (readAt === 0 || enabled.has(provider)) && isAdeCloudComputer();
}

export async function refreshProviderPlan(provider: PlanProvider, onError?: (error: unknown) => void, maxAgeMs = FRESH_MS): Promise<boolean> {
  if (!reader || !isAdeCloudComputer()) return false;
  if (readAt && Date.now() - readAt < maxAgeMs) return providerPlanOn(provider);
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
      const applied: (void | Promise<void>)[] = [];
      for (const each of PLAN_PROVIDERS) {
        const row = providerPlanRow(answer.signIns, each);
        const on = row?.enabled === true;
        if (on) enabled.add(each);
        else enabled.delete(each);
        // A list that could not be read in full says nothing about what is saved.
        if (on && answer.unknown) continue;
        applied.push(onPlans?.(each, {
          main: on && row.saved ? { id: row.id, name: row.name ?? "", savedAt: row.savedAt ?? null, ...(row.needsSignIn ? { needsSignIn: true } : {}) } : null,
          accounts: on ? row.accounts ?? [] : [],
        }));
      }
      readAt = Date.now();
      // A start that waited for the read finds the sign-in in place.
      await Promise.all(applied);
    } catch (error) {
      onError?.(error);
    } finally {
      clearTimeout(timer);
      if (read === reader) inFlight = null;
    }
  })();
  await inFlight;
  return providerPlanOn(provider);
}
