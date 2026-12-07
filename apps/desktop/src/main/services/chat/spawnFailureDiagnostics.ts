/**
 * What a parent chat reads when a subagent's turn fails.
 *
 * A bare "Turn failed." told the parent nothing, so it retried a child that
 * was out of quota, again and again. This module turns the child's real error
 * into a short headline and, for a usage limit or a sign-in failure, adds what
 * the account usage snapshot knows: when this account comes back, and whether
 * another account of the same provider has room, on this computer or only on
 * another machine. Every provider in the snapshot is read the same way.
 *
 * Pure: no I/O, no clock unless `nowMs` is left out.
 */
import { isUsageLimitFailureText } from "../../../shared/usageLimitResumePresentation";
import { providerDisplayName } from "../../../shared/pendingInputLabels";
import type { AgentChatEventEnvelope } from "../../../shared/types";
import type { ProviderInstance } from "../../../shared/types/providerInstances";
import type { UsageAccount, UsageSnapshot, UsageWindow, UsageWindowType } from "../../../shared/types/usage";

/** The headline's length cap; the full error stays in the child's transcript. */
const HEADLINE_MAX_CHARS = 200;
/** Alternatives listed per group, so a provider with many logins stays short. */
const MAX_ALTERNATES_LISTED = 3;
const MAX_MACHINES_LISTED = 3;

/** Failure kinds that mean "this login cannot run turns here". */
const AUTH_FAILURE_KINDS = new Set(["auth", "access", "signed_out"]);
/** Error categories (`errorInfo.category`) that are a sign-in failure. */
const AUTH_ERROR_CATEGORIES = new Set(["auth", "agent_cli_auth"]);

const WINDOW_LABELS: Record<UsageWindowType, string> = {
  five_hour: "5-hour",
  weekly: "weekly",
  monthly: "monthly",
  weekly_oauth_apps: "weekly apps",
  weekly_cowork: "weekly cowork",
};

/** Collapse whitespace and cap the length, cutting on a character boundary. */
function boundText(text: string | null | undefined, maxChars = HEADLINE_MAX_CHARS): string {
  const flat = (text ?? "").replace(/\s+/g, " ").trim();
  if (flat.length <= maxChars) return flat;
  return `${Array.from(flat).slice(0, maxChars - 1).join("").trimEnd()}…`;
}

/**
 * The failed turn's own error words, newest first: an `error` event for the
 * turn, else the first error with no turn id after the turn's last event.
 * The fallback for a report built after a restart, when the in-memory copy
 * of the turn's error is gone.
 */
export function latestTurnErrorMessage(
  history: readonly AgentChatEventEnvelope[],
  turnId: string | null | undefined,
): string | null {
  const wanted = turnId?.trim() || null;
  if (wanted) {
    for (let index = history.length - 1; index >= 0; index -= 1) {
      const event = history[index]?.event;
      if (event?.type !== "error" || event.turnId !== wanted) continue;
      const text = event.message?.trim() || event.detail?.trim();
      if (text) return text;
    }
  }
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const event = history[index]?.event;
    if (!event) continue;
    if (wanted) {
      const eventTurnId = "turnId" in event && typeof event.turnId === "string" ? event.turnId.trim() : "";
      if (eventTurnId && eventTurnId !== wanted) break;
      if ((event.type === "done" || event.type === "user_message") && (!eventTurnId || eventTurnId !== wanted)) break;
    }
    if (event.type !== "error") continue;
    if (wanted && event.turnId) continue;
    const text = event.message?.trim() || event.detail?.trim();
    if (text) return text;
  }
  return null;
}

export type SubagentFailureKindInput = {
  /** `turnFailureKind`'s closed kind for the turn (`permission`, `rate_limit`, …). */
  turnErrorKind?: string | null;
  /** The error's `errorInfo.category` (`auth`, `rate_limit`, `unknown`, …). */
  turnErrorCategory?: string | null;
  /** The turn's limit is only in its words (`turnUsageLimitByText`). */
  usageLimitByText?: boolean;
  /** A stored usage-limit resume names this turn. */
  usageLimitTurn?: boolean;
  failureMessage?: string | null;
};

/**
 * One clean kind for a failed child turn. A usage limit wins over everything
 * (its words also read as a rate limit or a 429); a sign-in failure is `auth`
 * whatever word the classifier filed it under; else the turn's closed kind,
 * else its category when it is known.
 */
export function resolveSubagentFailureKind(input: SubagentFailureKindInput): string | undefined {
  if (input.usageLimitTurn || input.usageLimitByText || isUsageLimitFailureText(input.failureMessage)) {
    return "usage_limit";
  }
  const kind = input.turnErrorKind?.trim() || null;
  // `turnFailureKind` deliberately refines a plan/credit refusal out of `"auth"`
  // because signing in again does not fix it. Keep that refinement.
  if (kind === "plan" || kind === "budget") return kind;
  const category = input.turnErrorCategory?.trim() || null;
  if (category && AUTH_ERROR_CATEGORIES.has(category)) return "auth";
  if (kind) return kind;
  if (category && category !== "unknown") return category;
  return undefined;
}

function isUsageLimitFailure(failureKind: string | null | undefined, failureMessage?: string | null): boolean {
  return failureKind === "usage_limit" || isUsageLimitFailureText(failureMessage);
}

function isAuthFailure(failureKind: string | null | undefined): boolean {
  return Boolean(failureKind && AUTH_FAILURE_KINDS.has(failureKind));
}

/** True when a failed child turn can benefit from a cross-account / cross-machine quota hint. */
export function needsCrossAccountFailureHint(failureKind: string | null | undefined, failureMessage?: string | null): boolean {
  return isUsageLimitFailure(failureKind, failureMessage) || isAuthFailure(failureKind);
}

/**
 * The summary's first line. A usage limit always reads as one to
 * `isUsageLimitFailureText`, so the parent's timeline folds it with the other
 * limit stops even when the provider's own words did not say "usage limit".
 */
export function subagentFailureHeadline(failureKind: string | null | undefined, failureMessage: string | null | undefined): string {
  const detail = boundText(failureMessage, HEADLINE_MAX_CHARS);
  if (isUsageLimitFailure(failureKind, failureMessage)) {
    if (!detail) return "Usage limit reached.";
    if (/^usage limit reached\b/i.test(detail)) return detail;
    return boundText(`Usage limit reached: ${detail}`, HEADLINE_MAX_CHARS);
  }
  if (detail) return detail;
  if (isAuthFailure(failureKind)) return "Turn failed: the provider account needs signing in again.";
  return "Turn failed.";
}

/** `2h 10m`, `45m`, `3d 4h`; never negative. */
function formatDuration(ms: number): string {
  const totalMinutes = Math.max(1, Math.round(ms / 60_000));
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const totalHours = Math.floor(totalMinutes / 60);
  if (totalHours < 48) {
    const minutes = totalMinutes % 60;
    return minutes ? `${totalHours}h ${minutes}m` : `${totalHours}h`;
  }
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  return hours ? `${days}d ${hours}h` : `${days}d`;
}

/** `in 2h 10m (2026-12-06 18:00 UTC)`: relative for reading, absolute for scheduling. */
function formatResetAt(resetAtMs: number, nowMs: number): string {
  const iso = new Date(resetAtMs).toISOString();
  return `in ${formatDuration(resetAtMs - nowMs)} (${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC)`;
}

type AccountRoom = {
  /** Lowest remaining percent across metered windows; 100 when every window is unlimited. */
  leftPercent: number;
  /** Windows at 100% that have not reset yet. */
  exhausted: Array<{ window: UsageWindow; resetAtMs: number | null }>;
  /** When every exhausted window has reset, if all their resets are known. */
  backAtMs: number | null;
  /** The fullest window with a reset still ahead, for a reading that lags the provider. */
  fullest: { window: UsageWindow; resetAtMs: number } | null;
};

/** Null when there is no usable reading at all: no reading is not room. */
function accountRoom(windows: readonly UsageWindow[], nowMs: number): AccountRoom | null {
  if (windows.length === 0) return null;
  let usable = false;
  let leftPercent = 100;
  const exhausted: AccountRoom["exhausted"] = [];
  let fullest: AccountRoom["fullest"] = null;
  for (const window of windows) {
    if (window.unlimited) {
      usable = true;
      continue;
    }
    if (!Number.isFinite(window.percentUsed)) continue;
    usable = true;
    const parsedReset = Date.parse(window.resetsAt ?? "");
    const hasReset = Number.isFinite(parsedReset);
    const resetAtMs = hasReset && parsedReset > nowMs ? parsedReset : null;
    // A window whose reset already passed is empty again, whatever it said.
    const resetPassed = hasReset && resetAtMs === null;
    const used = resetPassed ? 0 : Math.min(100, Math.max(0, window.percentUsed));
    leftPercent = Math.min(leftPercent, 100 - used);
    if (used >= 100) exhausted.push({ window, resetAtMs });
    if (resetAtMs !== null && (!fullest || used > fullest.window.percentUsed)) {
      fullest = { window: { ...window, percentUsed: used }, resetAtMs };
    }
  }
  if (!usable) return null;
  const resets = exhausted.map((entry) => entry.resetAtMs);
  const backAtMs = exhausted.length > 0 && resets.every((ms): ms is number => ms !== null)
    ? Math.max(...resets)
    : null;
  return { leftPercent, exhausted, backAtMs, fullest };
}

function formatLeftPercent(leftPercent: number): string {
  if (leftPercent > 0 && leftPercent < 1) return "<1%";
  return `${Math.round(leftPercent)}%`;
}

function accountName(account: UsageAccount): string {
  return account.email?.trim() || account.label?.trim() || account.instanceId?.trim() || "an unnamed account";
}

function machinesOf(account: UsageAccount): string {
  const labels: string[] = [];
  for (const machine of account.machines ?? []) {
    const label = machine.label?.trim();
    if (label && !labels.includes(label)) labels.push(label);
  }
  const readingFrom = account.readingFrom?.label?.trim();
  if (labels.length === 0 && readingFrom) labels.push(readingFrom);
  if (labels.length === 0) return "another machine";
  const shown = labels.slice(0, MAX_MACHINES_LISTED).join(", ");
  return labels.length > MAX_MACHINES_LISTED ? `${shown} and ${labels.length - MAX_MACHINES_LISTED} more` : shown;
}

export type CrossAccountFailureHintArgs = {
  provider: string;
  /** The child's provider account (instance) id; the default instance's id is the provider slug. */
  currentInstanceId?: string | null;
  failureKind?: string | null;
  failureMessage?: string | null;
  snapshot?: Pick<UsageSnapshot, "windows" | "accounts"> | null;
  /** This machine's provider accounts, to skip copies of one login and broken logins. */
  instances?: readonly ProviderInstance[];
  nowMs?: number;
};

/**
 * Where the quota stands for a usage-limit or sign-in failure, as lines the
 * parent can act on. Null when the failure is neither, or the snapshot knows
 * nothing useful about the provider.
 */
export function formatCrossAccountFailureHint(args: CrossAccountFailureHintArgs): string | null {
  if (!needsCrossAccountFailureHint(args.failureKind, args.failureMessage)) return null;
  const usageLimit = isUsageLimitFailure(args.failureKind, args.failureMessage);
  const provider = args.provider.trim().toLowerCase();
  if (!provider || !args.snapshot) return null;
  const nowMs = args.nowMs ?? Date.now();
  const providerName = providerDisplayName(provider);
  const accounts = (args.snapshot.accounts ?? []).filter((account) => account.provider === provider);
  const windows = (args.snapshot.windows ?? []).filter((window) => window.provider === provider);
  const instances = (args.instances ?? []).filter((instance) => instance.provider === provider);
  const currentInstanceId = args.currentInstanceId?.trim() || null;

  const current = findCurrentAccount(provider, accounts, instances, currentInstanceId);
  // A window with no account id is "the one account this provider has here".
  const windowsFor = (account: UsageAccount | null): UsageWindow[] => windows.filter((window) => (
    account ? window.accountId === account.id || (!window.accountId && account === current) : !window.accountId
  ));

  const lines: string[] = [];
  const currentRoom = accountRoom(windowsFor(current), nowMs);
  if (usageLimit && currentRoom) {
    const who = current ? `This ${providerName} account (${accountName(current)})` : `This ${providerName} account`;
    // Name the exhausted window that determines `backAtMs` (the latest reset),
    // not an earlier-resetting window like 5-hour when weekly is also exhausted.
    const exhaustedEntry = currentRoom.backAtMs !== null
      ? currentRoom.exhausted.find((entry) => entry.resetAtMs === currentRoom.backAtMs) ?? currentRoom.exhausted[0]
      : currentRoom.exhausted[0];
    const exhaustedWindow = exhaustedEntry?.window;
    if (exhaustedWindow && currentRoom.backAtMs !== null) {
      lines.push(`${who} is at its ${WINDOW_LABELS[exhaustedWindow.windowType] ?? exhaustedWindow.windowType} limit; it resets ${formatResetAt(currentRoom.backAtMs, nowMs)}.`);
    } else if (exhaustedWindow) {
      lines.push(`${who} is at its ${WINDOW_LABELS[exhaustedWindow.windowType] ?? exhaustedWindow.windowType} limit.`);
    } else if (currentRoom.fullest) {
      // The provider refused before the reading caught up: say what it shows.
      const { window, resetAtMs } = currentRoom.fullest;
      lines.push(`${who} hit a limit; its fullest window (${WINDOW_LABELS[window.windowType] ?? window.windowType}, ${Math.round(window.percentUsed)}% used) resets ${formatResetAt(resetAtMs, nowMs)}.`);
    }
  }

  const currentEmail = current?.email?.trim().toLowerCase() || null;
  const instanceById = new Map(instances.map((instance) => [instance.id, instance]));
  const localWithRoom: Array<{ account: UsageAccount; room: AccountRoom }> = [];
  const remoteWithRoom: Array<{ account: UsageAccount; room: AccountRoom }> = [];
  let soonest: { account: UsageAccount; atMs: number } | null = null;
  let otherExhaustedWithoutReset = false;
  let otherAccountsWithReading = 0;
  let otherAccountsUnknown = 0;
  for (const account of accounts) {
    if (account === current || account.login === "signed_out") continue;
    // The same login under another account row is the same quota.
    if (currentEmail && account.email?.trim().toLowerCase() === currentEmail) continue;
    if (!account.notSignedInHere && account.instanceId) {
      const instance = instanceById.get(account.instanceId);
      if (instance && (!instance.signedIn || instance.sameLoginAs)) continue;
    }
    const room = accountRoom(windowsFor(account), nowMs);
    if (!room) {
      otherAccountsUnknown += 1;
      continue;
    }
    otherAccountsWithReading += 1;
    if (room.exhausted.length === 0 && room.leftPercent > 0) {
      (account.notSignedInHere ? remoteWithRoom : localWithRoom).push({ account, room });
    } else if (room.backAtMs != null) {
      if (!soonest || room.backAtMs < soonest.atMs) soonest = { account, atMs: room.backAtMs };
    } else {
      otherExhaustedWithoutReset = true;
    }
  }
  const byMostRoom = (a: { room: AccountRoom }, b: { room: AccountRoom }) => b.room.leftPercent - a.room.leftPercent;
  localWithRoom.sort(byMostRoom);
  remoteWithRoom.sort(byMostRoom);

  for (const { account, room } of localWithRoom.slice(0, MAX_ALTERNATES_LISTED)) {
    const instance = account.instanceId && account.instanceId !== account.email ? `, account id ${account.instanceId}` : "";
    lines.push(`Another ${providerName} account (${accountName(account)}, ${formatLeftPercent(room.leftPercent)} left${instance}) is signed in on this computer and has room.`);
  }
  for (const { account, room } of remoteWithRoom.slice(0, MAX_ALTERNATES_LISTED)) {
    lines.push(`Another ${providerName} account (${accountName(account)}, ${formatLeftPercent(room.leftPercent)} left) is signed in on ${machinesOf(account)} — not on this computer.`);
  }

  if (usageLimit && localWithRoom.length === 0 && remoteWithRoom.length === 0) {
    if (otherAccountsWithReading > 0 && otherAccountsUnknown === 0) {
      // Every other account has a reading and none has room. Only claim a
      // definite "soonest reset / retrying before then will fail" when every
      // exhausted account (including the current one) has a known reset.
      const currentBack = currentRoom?.backAtMs ?? null;
      const allResetsKnown = currentBack !== null && !otherExhaustedWithoutReset;
      let next: { label: string; atMs: number } | null = null;
      if (currentBack !== null && (!soonest || currentBack <= soonest.atMs)) {
        next = { label: current ? accountName(current) : "this account", atMs: currentBack };
      } else if (soonest) {
        next = { label: accountName(soonest.account), atMs: soonest.atMs };
      }
      if (next && allResetsKnown) {
        lines.push(`No other ${providerName} account has room; the soonest reset is ${formatResetAt(next.atMs, nowMs)} (${next.label}). Retrying before then will fail the same way.`);
      } else if (next) {
        lines.push(`No other ${providerName} account has room; the earliest known reset is ${formatResetAt(next.atMs, nowMs)} (${next.label}).`);
      } else {
        lines.push(`No other ${providerName} account has room. Retrying now will fail the same way.`);
      }
    } else if (otherAccountsUnknown > 0) {
      lines.push(
        otherAccountsWithReading > 0
          ? `Other polled ${providerName} accounts have no room; ${otherAccountsUnknown} other ${otherAccountsUnknown === 1 ? "account has" : "accounts have"} no usage reading yet.`
          : `Other ${providerName} ${otherAccountsUnknown === 1 ? "account has" : "accounts have"} no usage reading yet.`,
      );
    }
  }
  return lines.length > 0 ? lines.join("\n") : null;
}

/**
 * The child's own account row: its instance's row, else the row with its
 * instance's email, else (only when no instance id was supplied) the sole
 * local row. When `currentInstanceId` is set and absent from the snapshot,
 * return null rather than misattributing the failure to another local account.
 */
function findCurrentAccount(
  provider: string,
  accounts: readonly UsageAccount[],
  instances: readonly ProviderInstance[],
  currentInstanceId: string | null,
): UsageAccount | null {
  if (currentInstanceId) {
    const byInstance = accounts.find((account) => (
      account.instanceId === currentInstanceId
      || account.id === `${provider}:${currentInstanceId}`
      || (
        !account.notSignedInHere
        && currentInstanceId === provider
        && !account.instanceId
        && (account.id === provider || account.id === `${provider}:local`)
      )
    ));
    if (byInstance) return byInstance;
    const email = instances.find((instance) => instance.id === currentInstanceId)?.account?.email?.trim().toLowerCase();
    if (email) {
      const byEmail = accounts.find((account) => !account.notSignedInHere && account.email?.trim().toLowerCase() === email);
      if (byEmail) return byEmail;
    }
    return null;
  }
  const local = accounts.filter((account) => !account.notSignedInHere);
  return local.length === 1 ? local[0] ?? null : null;
}

export type SubagentFailureSummaryArgs = CrossAccountFailureHintArgs;

/**
 * The failed child's report: the headline, then the quota hint when there is
 * one. The hint is best effort and never replaces the headline.
 */
export function buildSubagentFailureSummary(args: SubagentFailureSummaryArgs): string {
  const headline = subagentFailureHeadline(args.failureKind, args.failureMessage);
  let hint: string | null = null;
  try {
    hint = formatCrossAccountFailureHint(args);
  } catch {
    hint = null;
  }
  return hint ? `${headline}\n\n${hint}` : headline;
}
