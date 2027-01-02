import { useEffect, useSyncExternalStore } from "react";
import { providerPlanRow, type PlanAccount } from "../../shared/cloudClaude";
import { accountReadStamp, isAccountReadCurrent, useAccountScope } from "../state/accountScopedStorage";
import { isWebClientMode } from "./webClientMode";

/**
 * Whether Claude subscriptions run in Cloud Chat for this account, whether its
 * setup token is saved, and the Claude accounts added beside it. The account server decides. Until it answers, and
 * from a server that does not send the row, the screens show the CLI-only rule.
 */
export type ProviderPlanState = { enabled: boolean; saved: boolean; known: boolean; accounts: readonly PlanAccount[] };

const UNKNOWN: ProviderPlanState = { enabled: false, saved: false, known: false, accounts: [] };
let state = UNKNOWN;
let scope: string | null | undefined;
let read = 0;
const listeners = new Set<() => void>();

function set(next: ProviderPlanState): void {
  if (JSON.stringify(next) === JSON.stringify(state)) return;
  state = next;
  for (const listener of listeners) listener();
}

/** Takes the row of any sign-in list, so a save or removal shows at once. */
export function noteProviderPlans(
  rows: readonly { id: string; enabled?: boolean; saved?: boolean; accounts?: readonly PlanAccount[] }[] | null | undefined,
): void {
  if (!rows) return;
  read++;
  const row = providerPlanRow(rows, "claude");
  set({ enabled: row?.enabled === true, saved: row?.saved === true, known: true, accounts: row?.accounts ?? [] });
}

/** A failed read keeps the last answer. */
export async function refreshProviderPlans(): Promise<void> {
  const mine = ++read;
  const stamp = accountReadStamp();
  const rows = isWebClientMode()
    ? await window.ade.cloudLaunches?.signIns?.().then((answer) => (answer && !answer.unknown ? answer.signIns : null))
    : await window.ade.cloud?.providerKeys?.();
  if (mine === read && isAccountReadCurrent(stamp)) noteProviderPlans(rows);
}

/** For code outside a component. */
export function providerPlanOnNow("claude"): boolean {
  return state.enabled;
}

const load = () => {
  void refreshProviderPlans().catch((error: unknown) => {
    console.warn("[cloud-claude] switch read failed", error);
  });
};

// Every open chat reads this, so they share one set of window listeners.
let stop: (() => void) | null = null;
function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (!stop) {
    window.addEventListener("focus", load);
    const off = window.ade?.cloud?.onCloudSignInChanged?.(load);
    stop = () => {
      window.removeEventListener("focus", load);
      off?.();
    };
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size) return;
    stop?.();
    stop = null;
  };
}

export function useProviderPlan("claude"): ProviderPlanState {
  const account = useAccountScope();
  useEffect(() => {
    if (scope === account) return;
    scope = account;
    read++;
    set(UNKNOWN);
    if (account) load();
  }, [account]);
  return useSyncExternalStore(subscribe, () => state, () => UNKNOWN);
}
