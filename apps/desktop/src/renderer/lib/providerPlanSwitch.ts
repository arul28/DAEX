import { useSyncExternalStore } from "react";
import { isPlanProvider, PLAN_PROVIDERS, planAccountProvider, providerPlanMainId, providerPlanRow, savedPlanRuns, type PlanAccount, type PlanProvider, type ProviderPlanRow } from "../../shared/providerPlans";
import { accountReadStamp, accountScope, isAccountReadCurrent, onAccountScope } from "../state/accountScopedStorage";
import { isWebClientMode } from "./webClientMode";

/**
 * Whether Claude or ChatGPT subscriptions run in Cloud Chat for this account,
 * whether a sign-in is saved for every Cloud computer, and the accounts added
 * beside it (`providerPlans.ts`). The account server decides, per provider.
 * Until it answers, and from a server that does not send the row, the screens
 * show the CLI-only rule.
 */
export type ProviderPlanState = {
  enabled: boolean; saved: boolean; known: boolean;
  /** Codex: the ChatGPT email of the main account, and whether ChatGPT ended its sign-in. */
  name?: string; needsSignIn?: boolean;
  accounts: readonly PlanAccount[];
};

const UNKNOWN: ProviderPlanState = { enabled: false, saved: false, known: false, accounts: [] };
const ALL_UNKNOWN: Readonly<Record<PlanProvider, ProviderPlanState>> = { claude: UNKNOWN, codex: UNKNOWN };
let states = ALL_UNKNOWN;
let scope: string | null | undefined;
let read = 0;
let scopeWatching = false;
const listeners = new Set<() => void>();

function set(next: typeof states): void {
  // A provider whose row did not change keeps its object, so its screens stay still.
  const merged = { ...states };
  for (const provider of PLAN_PROVIDERS) if (JSON.stringify(next[provider]) !== JSON.stringify(states[provider])) merged[provider] = next[provider];
  if (PLAN_PROVIDERS.every((provider) => merged[provider] === states[provider])) return;
  states = merged;
  for (const listener of listeners) listener();
}

function stateOf(rows: readonly ProviderPlanRow[], provider: PlanProvider): ProviderPlanState {
  const row = providerPlanRow(rows, provider);
  return {
    enabled: row?.enabled === true, saved: row?.saved === true, known: true,
    ...(row?.name ? { name: row.name } : {}), ...(row?.needsSignIn ? { needsSignIn: true } : {}),
    accounts: row?.accounts ?? [],
  };
}

/** Takes the rows of any sign-in list, so a save or removal shows at once. */
export function noteProviderPlans(rows: readonly ProviderPlanRow[] | null | undefined): void {
  if (!rows) return;
  read++;
  set({ claude: stateOf(rows, "claude"), codex: stateOf(rows, "codex") });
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

/**
 * The saved account that signs in this account of a Cloud computer: the main
 * one for the computer's own account, or the added one with the same id. Null
 * for an account someone made on that computer.
 */
export function planAccountIdFor(provider: string | null | undefined, instanceId: string | null | undefined): string | null {
  if (!isPlanProvider(provider)) return null;
  if (!instanceId || instanceId === provider) return providerPlanMainId(provider);
  return planAccountProvider(instanceId) === provider ? instanceId : null;
}

/** For code outside a component. */
export function providerPlanOnNow(provider: string | null | undefined): boolean {
  return isPlanProvider(provider) && states[provider].enabled;
}

/** Whether this provider's saved subscription can start a Cloud chat now. */
export function savedPlanNow(provider: string | null | undefined): boolean {
  return isPlanProvider(provider) && savedPlanRuns(states[provider]);
}

/** The account a chat moves to when the person says "use my subscription": a saved one that works, else the computer's own. */
export function planConnection(provider: PlanProvider): { harness: PlanProvider; id: `account:${string}`; source: "claude" | "chatgpt" } {
  const state = states[provider];
  const added = state.saved && !state.needsSignIn ? undefined : state.accounts.find((account) => !account.needsSignIn);
  return { harness: provider, id: `account:${added?.id ?? provider}`, source: provider === "claude" ? "claude" : "chatgpt" };
}

const RETRY_MS = 3_000;
const RETRY_MAX_MS = 60_000;
let retryIn = RETRY_MS;
let retry: number | undefined;

const load = () => {
  window.clearTimeout(retry);
  void refreshProviderPlans().catch((error: unknown) => {
    console.warn("[provider-plans] switch read failed", error);
  }).finally(() => {
    window.clearTimeout(retry);
    // Until one read lands, every screen shows the CLI-only rule.
    if (!scope || !stop || states.claude.known) {
      retryIn = RETRY_MS;
      return;
    }
    retry = window.setTimeout(load, retryIn);
    retryIn = Math.min(retryIn * 2, RETRY_MAX_MS);
  });
};

function applyAccountScope(next: string | null | undefined): void {
  if (scope === next) return;
  scope = next;
  read++;
  retryIn = RETRY_MS;
  window.clearTimeout(retry);
  set(ALL_UNKNOWN);
  if (next && listeners.size > 0) load();
}

function ensureScopeWatch(): void {
  if (scopeWatching || typeof window === "undefined") return;
  scopeWatching = true;
  applyAccountScope(accountScope());
  onAccountScope((next) => applyAccountScope(next));
}

// Every open chat reads this, so they share one set of window listeners.
let stop: (() => void) | null = null;
function subscribe(listener: () => void): () => void {
  ensureScopeWatch();
  listeners.add(listener);
  if (!stop) {
    window.addEventListener("focus", load);
    const off = window.ade?.cloud?.onCloudSignInChanged?.(load);
    if (scope && !states.claude.known) load();
    stop = () => {
      window.clearTimeout(retry);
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

/** Both providers, for a list that shows more than one. */
export function useProviderPlans(): Readonly<Record<PlanProvider, ProviderPlanState>> {
  ensureScopeWatch();
  return useSyncExternalStore(subscribe, () => states, () => ALL_UNKNOWN);
}

/** One provider. Anything but Claude and Codex has no plan switch. */
export function useProviderPlan(provider: string | null | undefined): ProviderPlanState {
  const all = useProviderPlans();
  return isPlanProvider(provider) ? all[provider] : UNKNOWN;
}
