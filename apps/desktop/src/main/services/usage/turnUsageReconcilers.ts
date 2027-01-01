import type { AdeTurnUsageAmendment, AdeTurnUsageRecord, AgentChatPlanUsage } from "../../../shared/types";
import type { Logger } from "../logging/logger";
import { evictOldestEntries, getErrorMessage } from "../shared/utils";
import { fetchFactorySessionCredits } from "./extraProviderQuota";
import { apiEquivalentTurnUsd, type TurnUsageLedger } from "./turnUsageLedger";

/**
 * Follow-ups that correct a ledger row after the turn ended, from a provider
 * record that is written some time after the turn: Factory's per-session credits. They run on timers, off the chat
 * path, and a failure only leaves the row as the turn wrote it.
 */

type Schedule = (run: () => void, delayMs: number) => void;

const defaultSchedule: Schedule = (run, delayMs) => {
  const timer = setTimeout(run, delayMs);
  timer.unref?.();
};

const MAX_FACTORY_SESSIONS = 1_024;
/** Factory writes a session's credits a moment after the Droid turn ends. */
const FACTORY_CREDITS_DELAY_MS = 15_000;

/** What the follow-ups remember between turns. One per ledger, so two ADE homes never share it. */
type ReconcilerState = {
  /** Factory credits each Droid session had used at its last known turn, by Droid session id. */
  factoryCreditTotals: Map<string, number>;
  /** The newest pending Factory read per Droid session; the next read waits for it. */
  factoryReads: Map<string, Promise<void>>;
};

let reconcilerStates = new WeakMap<object, ReconcilerState>();

function reconcilerState(ledger: object): ReconcilerState {
  let state = reconcilerStates.get(ledger);
  if (!state) {
    state = { factoryCreditTotals: new Map(), factoryReads: new Map() };
    reconcilerStates.set(ledger, state);
  }
  return state;
}

function mergePlanUsage(existing: AgentChatPlanUsage[] | null | undefined, next: AgentChatPlanUsage): AgentChatPlanUsage[] {
  return [...(existing ?? []).filter((entry) => entry.unit !== next.unit), next];
}

export type FactoryCreditsReconcileArgs = {
  ledger: Pick<TurnUsageLedger, "amend">;
  record: AdeTurnUsageRecord;
  /** Told after each correction this follow-up writes. */
  onAmended?: ((patch: AdeTurnUsageAmendment["patch"]) => void) | null;
  droidSessionId: string;
  logger?: Pick<Logger, "warn"> | null;
  fetchCredits?: (sessionId: string) => Promise<number | null>;
  schedule?: Schedule;
  delayMs?: number;
};

/**
 * Reads the Droid session's Factory credits after a Droid turn and writes the
 * running total onto the turn's row. When this brain saw the session's
 * previous total, the difference goes on the row as the turn's own
 * `factory_credit` plan usage. With no Factory key, the read returns at once.
 * One session's reads run one after another, so a slow earlier read can never
 * replace a newer total.
 */
export function scheduleFactoryCreditsReconcile(args: FactoryCreditsReconcileArgs): void {
  const sessionId = args.droidSessionId.trim();
  if (!sessionId) return;
  const schedule = args.schedule ?? defaultSchedule;
  const fetchCredits = args.fetchCredits ?? ((id: string) => fetchFactorySessionCredits(id));
  const state = reconcilerState(args.ledger);

  const read = async (): Promise<void> => {
    const total = await fetchCredits(sessionId);
    if (total == null) return;
    const previous = state.factoryCreditTotals.get(sessionId);
    state.factoryCreditTotals.delete(sessionId);
    state.factoryCreditTotals.set(sessionId, total);
    evictOldestEntries(state.factoryCreditTotals, MAX_FACTORY_SESSIONS);
    const patch: AdeTurnUsageAmendment["patch"] = { factoryCreditsSessionTotal: total };
    if (previous != null && total >= previous) {
      patch.planUsage = mergePlanUsage(args.record.planUsage, {
        unit: "factory_credit",
        amount: Math.round((total - previous) * 10_000) / 10_000,
      });
    }
    args.ledger.amend(args.record.key, "factory_sessions", patch);
    args.onAmended?.(patch);
  };

  schedule(() => {
    const earlier = state.factoryReads.get(sessionId) ?? Promise.resolve();
    const pending = earlier.then(read).catch((error) => {
      args.logger?.warn("usage.factory_credits_reconcile_failed", { error: getErrorMessage(error) });
    });
    state.factoryReads.set(sessionId, pending);
    void pending.finally(() => {
      if (state.factoryReads.get(sessionId) === pending) state.factoryReads.delete(sessionId);
    });
  }, args.delayMs ?? FACTORY_CREDITS_DELAY_MS);
}

/**
 * Starts every provider follow-up a settled turn needs. The chat service calls
 * this once per ledger row and names only the provider handles it holds.
 */
export function scheduleTurnUsageFollowUps(args: {
  /** The ledger itself, never a per-turn wrapper: the follow-ups keep their state per ledger object. */
  ledger: Pick<TurnUsageLedger, "amend" | "nextTurnStartAfter">;
  record: AdeTurnUsageRecord;
  /** Told after each correction a follow-up writes onto `record`. */
  onAmended?: ((patch: AdeTurnUsageAmendment["patch"]) => void) | null;
  droidSessionId?: string | null;
  logger?: Pick<Logger, "info" | "warn"> | null;
}): void {
  if (args.droidSessionId) {
    scheduleFactoryCreditsReconcile({
      ledger: args.ledger,
      record: args.record,
      onAmended: args.onAmended,
      droidSessionId: args.droidSessionId,
      logger: args.logger,
    });
  }
}

export const _testing = {
  resetReconcilerState(): void {
    reconcilerStates = new WeakMap();
  },
};
