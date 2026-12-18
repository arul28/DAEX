import { create } from "zustand";
import type { LaneShareGuestState } from "../../../../shared/laneShareRights";
import type { LaneShareReceivedEntry, LaneShareRequestView } from "../../../../shared/types/laneShare";
import { parseCodedErrorMessage } from "../../../../shared/codedError";
import { LANE_SHARE_GRANT_ID_PATTERN, LANE_SHARING_UNAVAILABLE } from "../../../../shared/laneShareDirectory";
import { LANE_SHARE_ERROR_TEXT, LANE_SHARE_PRESET_LABELS, laneShareRightsPreset, sameLaneShareRights } from "../laneShareModel";
import { logRendererDebugEvent } from "../../../lib/debugLog";
import { fetchAccountStatus, subscribeAccountStatus } from "../../../lib/account";
import { navigateToAppTarget } from "../../../lib/openExternal";
import { READABLE_TOAST_DURATION_MS, showToast } from "../../app/toast/toastStore";
import { laneShareGuestPath } from "./laneShareGuestRoute";
import {
  LaneShareGuestConnection,
  type LaneShareGuestConnectionState,
  type LaneShareGuestSession,
} from "./laneShareGuestConnection";

/**
 * The guest's side of lane sharing in this window: the shares given to this
 * account (one directory read), and one guest connection for each shared lane
 * the user opened. Nothing here touches a project store or database: the
 * connections are kept apart from the owner's own machines.
 *
 * Load cost: the received list is read once when a surface that shows it
 * mounts (the Work shelf, Settings, the shared lane page), and again only on
 * a user action or after 5 minutes. A directory without lane sharing is
 * asked again only on Try again (or the next app start). A connection opens
 * only when the user opens a shared lane or expands it in the Work shelf.
 *
 * Everything here belongs to one account. A sign-out or another account
 * clears it all: connections close, and a read still on its way is dropped.
 */

export type LaneShareGuestProblem = { code: string | null; message: string };

type GuestStore = {
  /** The account the received list was read for (undefined: read before the account was known). */
  receivedFor: string | null | undefined;
  received: LaneShareReceivedEntry[] | null;
  receivedStatus: "idle" | "loading" | "ready" | "error";
  receivedProblem: LaneShareGuestProblem | null;
  pendingInvitesUnavailable: boolean;
  receivedAt: number;
  connections: Record<string, LaneShareGuestConnectionState>;
  sessions: Record<string, LaneShareGuestSession[]>;
  guestStates: Record<string, LaneShareGuestState | null>;
  /** A notice for one share ("Access changed", a dropped send). */
  notices: Record<string, LaneShareGuestProblem | null>;
  /** The shared lane (and session) shown in the Work view area, if any. */
  workSelection: { grantId: string; sessionId: string | null } | null;
  /**
   * The shares open as a tab of their own in the top bar (`/shared?grant=…`):
   * a share of a repository no open project tab holds. Grant ids, in order.
   */
  openTabs: string[];
  /**
   * This account's own asks to join a lane (share links) that wait for the
   * owner (`GET /lane-shares/requests?mine=1`, pending joins only), newest
   * first. Shown in Settings › Sharing and the `/shared` rail as "Waiting".
   */
  outgoingRequests: LaneShareRequestView[];
};

const EMPTY_GUEST_STORE: GuestStore = {
  receivedFor: undefined,
  received: null,
  receivedStatus: "idle",
  receivedProblem: null,
  pendingInvitesUnavailable: false,
  receivedAt: 0,
  connections: {},
  sessions: {},
  guestStates: {},
  notices: {},
  workSelection: null,
  openTabs: [],
  outgoingRequests: [],
};

/** This window's share tabs across a reload (sessionStorage: one window, until it closes). */
const SHARE_TABS_STORAGE_KEY = "daex.laneShareTabs.v1";
const MAX_SHARE_TABS = 20;

function readStoredShareTabs(): string[] {
  try {
    const parsed: unknown = JSON.parse(window.sessionStorage.getItem(SHARE_TABS_STORAGE_KEY) ?? "[]");
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const id of parsed) {
      if (typeof id !== "string" || !LANE_SHARE_GRANT_ID_PATTERN.test(id) || seen.has(id)) continue;
      seen.add(id);
      out.push(id);
      if (out.length >= MAX_SHARE_TABS) break;
    }
    return out;
  } catch {
    return [];
  }
}

function pruneShareTabs(
  openTabs: readonly string[],
  shares: readonly LaneShareReceivedEntry[],
  pendingInvitesUnavailable: boolean,
): string[] {
  const byId = new Map(shares.map((entry) => [entry.grantId, entry]));
  return openTabs.filter((id) => {
    const entry = byId.get(id);
    if (!entry) return pendingInvitesUnavailable;
    return entry.state === "active" || entry.state === "pending";
  });
}

function writeStoredShareTabs(tabs: readonly string[]): void {
  try {
    if (tabs.length === 0) window.sessionStorage.removeItem(SHARE_TABS_STORAGE_KEY);
    else window.sessionStorage.setItem(SHARE_TABS_STORAGE_KEY, JSON.stringify(tabs));
  } catch {
    // Storage unavailable: the tabs last until the window reloads.
  }
}

export const useLaneShareGuestStore = create<GuestStore>(() => ({ ...EMPTY_GUEST_STORE, openTabs: readStoredShareTabs() }));

/**
 * The lane's name as the guest should see it: the host's current name once a
 * connection read it (a rename follows), else the label from share time.
 */
export function useLaneShareGuestLaneName(entry: Pick<LaneShareReceivedEntry, "grantId" | "laneLabel">): string | null {
  const live = useLaneShareGuestStore((state) => state.guestStates[entry.grantId]?.lane?.name ?? null);
  return live || entry.laneLabel || null;
}

const RECEIVED_TTL_MS = 5 * 60_000;
/** After a failed read, mounts wait this long (doubling to the TTL) before they ask again. */
const RECEIVED_RETRY_MS = 15_000;
let receivedInFlight: Promise<void> | null = null;
let receivedFailures = 0;
/** `account` undefined: opened before the account was known; the first status adopts it. */
type LiveConnection = { connection: LaneShareGuestConnection; dispose: () => void; users: number; account: string | null | undefined };
const liveConnections = new Map<string, LiveConnection>();

/** The signed-in account's user id; undefined until the first status arrives. */
let boundAccount: string | null | undefined;
/** Moves on each account change: a read started for an earlier account is dropped. */
let accountEpoch = 0;
let accountWatch: (() => void) | null = null;

function accountOf(status: { signedIn: boolean; userId: string | null }): string | null {
  return status.signedIn ? status.userId?.trim() || null : null;
}

/** Closes every guest connection and clears the store: the account changed. */
function clearForAccountChange(): void {
  accountEpoch += 1;
  outgoingMutationSeq += 1;
  receivedInFlight = null;
  outgoingInFlight = null;
  withdrawingRequestIds.clear();
  awaitingApprovedGrants.clear();
  stopOutgoingPoll();
  stopApprovedGrantRetry();
  receivedFailures = 0;
  for (const live of liveConnections.values()) live.dispose();
  liveConnections.clear();
  useLaneShareGuestStore.setState({ ...EMPTY_GUEST_STORE });
  writeStoredShareTabs([]);
}

/** Current account epoch: callers capture this before an async ask so late replies from a prior account are dropped. */
export function currentLaneShareAccountEpoch(): number {
  watchAccount();
  return accountEpoch;
}

/** Starts, once, the watch that clears everything on a sign-out or another account. */
function watchAccount(): void {
  if (accountWatch) return;
  const onStatus = (status: { signedIn: boolean; userId: string | null }) => {
    const next = accountOf(status);
    if (boundAccount === undefined) {
      // The first status: what was opened before it is this account's.
      for (const live of liveConnections.values()) live.account ??= next;
      if (useLaneShareGuestStore.getState().receivedFor === undefined) useLaneShareGuestStore.setState({ receivedFor: next });
    } else if (next !== boundAccount) {
      clearForAccountChange();
    }
    boundAccount = next;
  };
  accountWatch = subscribeAccountStatus(onStatus);
  void fetchAccountStatus().then(onStatus).catch(() => undefined);
}

/** A plain reason for a failed guest call. */
export function laneShareGuestProblem(error: unknown): LaneShareGuestProblem {
  const parsed = parseCodedErrorMessage(error);
  const code = parsed.code ?? null;
  if (code === "signed_out" || code === "unauthorized") return { code: "signed_out", message: LANE_SHARE_ERROR_TEXT.signed_out! };
  if (code && LANE_SHARE_ERROR_TEXT[code]) return { code, message: LANE_SHARE_ERROR_TEXT[code]! };
  // Guest only. The directory answers the same 404 for no grant and a grant of another
  // account (an invite sent to another email address, too).
  if (code === "not_found") {
    return { code, message: "This share is not for this account. If the invite went to another email address, sign in with that account." };
  }
  if (code === "self_invite") return { code, message: "This is your own share. Open it from Shared by me." };
  return { code, message: parsed.message || "Something went wrong with this shared lane." };
}

function bridge() {
  return window.ade?.laneShareGuest ?? null;
}

/**
 * Reads the shares given to this account. Shared by every caller; `force`
 * skips the 5 minute cache. When the directory has no lane sharing, only
 * `retry` (a Try again) asks it again.
 */
/**
 * Grants a host closed as ended. The host closes a guest before it tells the
 * directory, so a list read in that gap still says active; the host's word
 * wins until the directory agrees.
 */
const hostEndedGrants = new Set<string>();

/**
 * `fromDirectory`: a fresh directory read, whose closed state confirms the
 * host and retires its override. A local pass over the shown list (where an
 * earlier override already wrote "ended") confirms nothing.
 */
function withHostEnded(shares: LaneShareReceivedEntry[], fromDirectory: boolean): LaneShareReceivedEntry[] {
  if (hostEndedGrants.size === 0) return shares;
  return shares.map((row) => {
    if (!hostEndedGrants.has(row.grantId)) return row;
    if (row.state !== "active") {
      if (fromDirectory) hostEndedGrants.delete(row.grantId);
      return row;
    }
    return { ...row, state: "ended" };
  });
}

export async function loadLaneShareReceived(options: { force?: boolean; retry?: boolean } = {}): Promise<void> {
  watchAccount();
  const account = boundAccount;
  // No account change can pass during the read (the epoch drops it), so a
  // read started before the first status belongs to the account it brought.
  const readFor = () => (account === undefined ? boundAccount : account);
  const state = useLaneShareGuestStore.getState();
  // A list read for another account is no cache of this one.
  if (state.receivedFor !== account) options = { ...options, force: true };
  if (!options.retry && state.receivedProblem?.code === LANE_SHARING_UNAVAILABLE) return;
  if (!options.force && state.receivedStatus === "ready" && Date.now() - state.receivedAt < RECEIVED_TTL_MS) return;
  // A failed read is cached too: a mount does not ask again until its backoff ends.
  if (!options.force && !options.retry && state.receivedStatus === "error") {
    const backoff = Math.min(RECEIVED_TTL_MS, RECEIVED_RETRY_MS * 2 ** Math.max(0, receivedFailures - 1));
    if (Date.now() - state.receivedAt < backoff) return;
  }
  if (receivedInFlight) return await receivedInFlight;
  const api = bridge();
  if (!api) {
    useLaneShareGuestStore.setState({ receivedFor: readFor(), receivedStatus: "ready", received: [], receivedAt: Date.now() });
    return;
  }
  useLaneShareGuestStore.setState({ receivedStatus: state.received ? state.receivedStatus : "loading" });
  const epoch = accountEpoch;
  // The account's own waiting asks are read beside the list (their own call: a
  // failure there leaves the received list alone).
  void loadLaneShareOutgoing();
  const read = (async () => {
    try {
      const result = await api.listReceived();
      if (epoch !== accountEpoch) return;
      receivedFailures = 0;
      const shares = withHostEnded(result.shares, true);
      const currentTabs = useLaneShareGuestStore.getState().openTabs;
      const prunedTabs = pruneShareTabs(currentTabs, shares, result.pendingInvitesUnavailable);
      const tabsChanged = prunedTabs.length !== currentTabs.length;
      useLaneShareGuestStore.setState({
        receivedFor: readFor(),
        received: shares,
        pendingInvitesUnavailable: result.pendingInvitesUnavailable,
        receivedStatus: "ready",
        receivedProblem: null,
        receivedAt: Date.now(),
        ...(tabsChanged ? { openTabs: prunedTabs } : {}),
      });
      if (tabsChanged) writeStoredShareTabs(prunedTabs);
    } catch (error) {
      if (epoch !== accountEpoch) return;
      receivedFailures += 1;
      useLaneShareGuestStore.setState({ receivedFor: readFor(), receivedStatus: "error", receivedProblem: laneShareGuestProblem(error), receivedAt: Date.now() });
    } finally {
      // A read of an earlier account no longer owns the slot (the change cleared it).
      if (epoch === accountEpoch) receivedInFlight = null;
    }
  })();
  receivedInFlight = read;
  return await read;
}

// ── My own asks (outgoing requests) ───────────────────────────────────────

/** What `loadLaneShareOutgoing` hands a link dialog watching one of its asks. */
export type LaneShareRequestAnswer = {
  request: LaneShareRequestView;
  now: LaneShareRequestView | null;
  grantId: string | null;
};

/** How often waiting asks are read again, only while one waits and the window shows. */
const OUTGOING_POLL_MS = 15_000;
/** Retry cadence when an ask transitions to approved before its grant is readable. */
const APPROVED_GRANT_RETRY_MS = 2_000;
const MAX_APPROVED_GRANT_RETRIES = 10;
let outgoingInFlight: Promise<void> | null = null;
let outgoingTimer: number | null = null;
/** Bumped on every local outgoing-request mutation so older `myRequests()` snapshots cannot clobber it. */
let outgoingMutationSeq = 0;
/** Requests currently being withdrawn so an in-flight `myRequests()` poll cannot flash them back into Waiting. */
const withdrawingRequestIds = new Set<string>();
/** Approved asks whose grant was not readable yet on the first read: retried briefly until resolved. */
const awaitingApprovedGrants = new Map<string, { request: LaneShareRequestView; now: LaneShareRequestView; attempts: number }>();
let approvedGrantTimer: number | null = null;
/** Asks a link dialog is watching itself: on answer, the dialog handles it instead of a toast. */
const dialogWatchedRequests = new Map<string, (answer: LaneShareRequestAnswer) => void>();

function resolveApprovedGrantId(
  request: Pick<LaneShareRequestView, "laneId" | "repoKey">,
  now: LaneShareRequestView | null,
  received: readonly LaneShareReceivedEntry[],
): string | null {
  return now?.resultGrantId
    ?? received.find((entry) => entry.state === "active" && entry.laneId === request.laneId && (request.repoKey == null || entry.repoKey === request.repoKey))?.grantId
    ?? null;
}

function stopApprovedGrantRetry(): void {
  if (approvedGrantTimer === null) return;
  window.clearTimeout(approvedGrantTimer);
  approvedGrantTimer = null;
}

function scheduleApprovedGrantRetry(): void {
  if (typeof window === "undefined") return;
  if (awaitingApprovedGrants.size === 0) {
    stopApprovedGrantRetry();
    return;
  }
  if (approvedGrantTimer !== null) return;
  const epoch = accountEpoch;
  approvedGrantTimer = window.setTimeout(() => {
    approvedGrantTimer = null;
    if (epoch !== accountEpoch) return;
    void retryAwaitingApprovedGrants(epoch);
  }, APPROVED_GRANT_RETRY_MS);
}

function trackAwaitingApprovedGrant(request: LaneShareRequestView, now: LaneShareRequestView): void {
  const existing = awaitingApprovedGrants.get(request.id);
  if (existing) {
    existing.now = now;
  } else {
    awaitingApprovedGrants.set(request.id, { request, now, attempts: 0 });
  }
  scheduleApprovedGrantRetry();
}

async function retryAwaitingApprovedGrants(epoch: number): Promise<void> {
  if (epoch !== accountEpoch || awaitingApprovedGrants.size === 0) return;
  const api = bridge();
  if (!api) return;
  await loadLaneShareReceived({ force: true });
  if (epoch !== accountEpoch || awaitingApprovedGrants.size === 0) return;
  const all = typeof api.myRequests === "function"
    ? await api.myRequests().catch(() => null)
    : null;
  if (epoch !== accountEpoch || awaitingApprovedGrants.size === 0) return;
  const received = useLaneShareGuestStore.getState().received ?? [];
  for (const [id, pending] of [...awaitingApprovedGrants.entries()]) {
    if (!awaitingApprovedGrants.has(id)) continue;
    const latest = all?.find((candidate) => candidate.id === id) ?? pending.now;
    const grantId = resolveApprovedGrantId(pending.request, latest, received);
    if (grantId) {
      awaitingApprovedGrants.delete(id);
      const watcher = dialogWatchedRequests.get(id);
      if (watcher) watcher({ request: pending.request, now: latest, grantId });
      else toastApproved(pending.request, grantId);
      continue;
    }
    pending.now = latest;
    pending.attempts += 1;
    if (pending.attempts >= MAX_APPROVED_GRANT_RETRIES) {
      awaitingApprovedGrants.delete(id);
    }
  }
  if (epoch === accountEpoch && awaitingApprovedGrants.size > 0) scheduleApprovedGrantRetry();
}

function onOutgoingVisibility(): void {
  if (typeof document !== "undefined" && document.visibilityState === "visible") void loadLaneShareOutgoing();
}

function stopOutgoingPoll(): void {
  if (outgoingTimer === null) return;
  window.clearInterval(outgoingTimer);
  outgoingTimer = null;
  document.removeEventListener("visibilitychange", onOutgoingVisibility);
}

/** Polls only while an ask waits: nothing runs for an account with none. */
function syncOutgoingPoll(): void {
  if (typeof window === "undefined") return;
  const waiting = useLaneShareGuestStore.getState().outgoingRequests.length > 0;
  if (!waiting) {
    stopOutgoingPoll();
    return;
  }
  if (outgoingTimer !== null) return;
  outgoingTimer = window.setInterval(() => {
    if (document.visibilityState === "visible") void loadLaneShareOutgoing();
  }, OUTGOING_POLL_MS);
  document.addEventListener("visibilitychange", onOutgoingVisibility);
}

function pendingJoins(requests: readonly LaneShareRequestView[]): LaneShareRequestView[] {
  return requests.filter((request) => request.kind === "join" && request.state === "pending");
}

function toastApproved(request: LaneShareRequestView, grantId: string): void {
  const owner = request.giverLabel?.trim() || "The owner";
  const lane = request.laneLabel?.trim() || "their lane";
  showToast({
    id: `lane-share-approved:${request.id}`,
    tone: "success",
    title: `${owner} let you into ${lane}`,
    report: false,
    replayMask: { title: true },
    durationMs: READABLE_TOAST_DURATION_MS,
    actions: [{
      label: "Open",
      onClick: () => {
        openLaneShareTab(grantId);
        navigateToAppTarget({ kind: "route", route: laneShareGuestPath(grantId) });
      },
    }],
  });
}

/** A waiting ask ended without letting me in (a no, or it ran out): said once, quietly. */
function toastNoLongerPending(request: LaneShareRequestView, now: LaneShareRequestView | null): void {
  const owner = request.giverLabel?.trim() || null;
  const lane = request.laneLabel?.trim() || "the lane";
  const denied = now?.state === "denied";
  showToast({
    id: `lane-share-not-pending:${request.id}`,
    tone: "info",
    title: denied && owner ? `${owner} didn't approve your request` : `Your request to join ${lane} is no longer pending`,
    message: denied ? `You asked to join ${lane}. You can ask again later.` : now?.state === "expired" ? "It expired before the owner answered." : undefined,
    report: false,
    replayMask: { title: true, message: true },
  });
}

/**
 * Reads this account's own asks. An ask that was waiting and now says
 * approved (or vanished while an active share of its lane appeared) raises
 * "<Owner> let you into <Lane>" with Open. One that ended without access
 * (denied, expired, gone) says so once, instead of just leaving the list.
 */
export async function loadLaneShareOutgoing(): Promise<void> {
  const api = bridge();
  if (!api || typeof api.myRequests !== "function") return;
  if (outgoingInFlight) return await outgoingInFlight;
  const epoch = accountEpoch;
  const mutationSeq = outgoingMutationSeq;
  const read = (async () => {
    let mutatedDuringFetch = false;
    try {
      const all = await api.myRequests();
      if (epoch !== accountEpoch) return;
      if (mutationSeq !== outgoingMutationSeq) {
        mutatedDuringFetch = true;
        return;
      }
      const before = useLaneShareGuestStore.getState().outgoingRequests;
      const waiting = pendingJoins(all).filter((request) => !withdrawingRequestIds.has(request.id));
      const stillWaiting = new Set(waiting.map((request) => request.id));
      const answered = before.filter((request) => !stillWaiting.has(request.id));
      useLaneShareGuestStore.setState({ outgoingRequests: waiting });
      syncOutgoingPoll();
      if (answered.length === 0) return;
      // Something was answered: the received list changed on the directory.
      await loadLaneShareReceived({ force: true });
      if (epoch !== accountEpoch) return;
      const received = useLaneShareGuestStore.getState().received ?? [];
      for (const request of answered) {
        const now = all.find((candidate) => candidate.id === request.id) ?? null;
        // Withdrawn (here, or on another device): the person did that themselves.
        if (now?.state === "withdrawn") {
          if (awaitingApprovedGrants.delete(request.id) && awaitingApprovedGrants.size === 0) stopApprovedGrantRetry();
          dialogWatchedRequests.get(request.id)?.({ request, now, grantId: null });
          continue;
        }
        const grantId = now && now.state !== "approved"
          ? null
          : resolveApprovedGrantId(request, now, received);
        if (now?.state === "approved" && !grantId) {
          // Approved before resultGrantId / received is readable: keep retrying briefly
          // so either the watching dialog or the approval toast resolves the grant.
          trackAwaitingApprovedGrant(request, now);
        }
        const watcher = dialogWatchedRequests.get(request.id);
        if (watcher) {
          watcher({ request, now, grantId });
          continue;
        }
        if (grantId) toastApproved(request, grantId);
        else if (now?.state !== "approved") toastNoLongerPending(request, now);
      }
    } catch (error) {
      logRendererDebugEvent("lane_share.guest_my_requests_failed", { error: error instanceof Error ? error.message : String(error) });
    } finally {
      if (epoch === accountEpoch) outgoingInFlight = null;
      if (mutatedDuringFetch && epoch === accountEpoch) void loadLaneShareOutgoing();
    }
  })();
  outgoingInFlight = read;
  return await read;
}

/** A link dialog just asked: show it as waiting now, without another read. */
export function noteLaneShareOutgoingRequest(request: LaneShareRequestView, expectedEpoch?: number): void {
  if (request.kind !== "join" || request.state !== "pending") return;
  if (expectedEpoch !== undefined && expectedEpoch !== accountEpoch) return;
  outgoingMutationSeq += 1;
  useLaneShareGuestStore.setState((state) => ({
    outgoingRequests: [request, ...state.outgoingRequests.filter((entry) => entry.id !== request.id)],
  }));
  syncOutgoingPoll();
}

/** An ask the dialog saw answered (it opened the lane): no longer waiting, and no toast later. */
export function forgetLaneShareOutgoingRequest(requestId: string): void {
  if (awaitingApprovedGrants.delete(requestId) && awaitingApprovedGrants.size === 0) stopApprovedGrantRetry();
  const { outgoingRequests } = useLaneShareGuestStore.getState();
  if (!outgoingRequests.some((request) => request.id === requestId)) return;
  outgoingMutationSeq += 1;
  useLaneShareGuestStore.setState({ outgoingRequests: outgoingRequests.filter((request) => request.id !== requestId) });
  syncOutgoingPoll();
}

/** While a link dialog shows an ask, `loadLaneShareOutgoing` hands the answer to `onAnswered` instead of raising a toast. */
export function watchLaneShareRequestInDialog(
  requestId: string,
  onAnswered: (answer: LaneShareRequestAnswer) => void,
): () => void {
  dialogWatchedRequests.set(requestId, onAnswered);
  return () => {
    if (dialogWatchedRequests.get(requestId) === onAnswered) dialogWatchedRequests.delete(requestId);
  };
}

/** Withdraws one of my waiting asks. The row goes at once; it comes back if the call fails. Returns the server's final request view. */
export async function withdrawOutgoingRequest(requestId: string): Promise<LaneShareRequestView | null> {
  const api = bridge();
  if (!api) throw new Error("lane_share_unavailable: Lane sharing isn't available here.");
  const before = useLaneShareGuestStore.getState().outgoingRequests;
  const epoch = accountEpoch;
  outgoingMutationSeq += 1;
  withdrawingRequestIds.add(requestId);
  if (awaitingApprovedGrants.delete(requestId) && awaitingApprovedGrants.size === 0) stopApprovedGrantRetry();
  useLaneShareGuestStore.setState({ outgoingRequests: before.filter((request) => request.id !== requestId) });
  syncOutgoingPoll();
  try {
    const result = await api.withdrawRequest({ requestId });
    const updated = result?.request ?? null;
    if (epoch === accountEpoch) {
      withdrawingRequestIds.delete(requestId);
      // Bump again after server completion so an in-flight `myRequests()` poll
      // started between optimistic removal and completion cannot re-insert it.
      outgoingMutationSeq += 1;
      if (updated?.state === "approved") {
        await loadLaneShareReceived({ force: true });
      }
    }
    return updated;
  } catch (error) {
    if (epoch === accountEpoch) {
      withdrawingRequestIds.delete(requestId);
      const restored = before.find((request) => request.id === requestId);
      if (restored) noteLaneShareOutgoingRequest(restored, epoch);
    }
    throw error;
  }
}

/** Withdraws one of my waiting asks and reports the outcome as a toast. Returns true when settled. */
export async function withdrawOutgoingRequestWithToast(requestId: string): Promise<boolean> {
  try {
    const updated = await withdrawOutgoingRequest(requestId);
    if (updated?.state === "approved") {
      const received = useLaneShareGuestStore.getState().received ?? [];
      const grantId = resolveApprovedGrantId(updated, updated, received);
      if (grantId) toastApproved(updated, grantId);
      else {
        showToast({
          id: `lane-share-approved:${updated.id}`,
          tone: "info",
          title: "Already approved",
          message: "The owner approved this request before it could be withdrawn.",
          report: false,
          durationMs: READABLE_TOAST_DURATION_MS,
        });
      }
    } else if (updated && updated.state !== "withdrawn") {
      toastNoLongerPending(updated, updated);
    } else {
      showToast({ tone: "info", title: "Request withdrawn", report: false });
    }
    return true;
  } catch (error) {
    showToast({ tone: "error", title: "Couldn't withdraw the request", message: laneShareGuestProblem(error).message, report: false });
    return false;
  }
}

/** Shares that are in use: accepted and not ended. */
export function activeLaneShares(entries: readonly LaneShareReceivedEntry[] | null): LaneShareReceivedEntry[] {
  return (entries ?? []).filter((entry) => entry.state === "active");
}

function setNotice(grantId: string, notice: LaneShareGuestProblem | null): void {
  useLaneShareGuestStore.setState((state) => ({ notices: { ...state.notices, [grantId]: notice } }));
}

/** Shows a note on the share's page (the guest dismisses it). */
export function showLaneShareGuestNotice(grantId: string, notice: LaneShareGuestProblem): void {
  setNotice(grantId, notice);
}

export function clearLaneShareGuestNotice(grantId: string): void {
  setNotice(grantId, null);
}

/**
 * What the guest is told after the host let it back in, or null when nothing
 * it can see changed: same rights and same lane state.
 */
function laneShareAccessChangeNotice(
  before: LaneShareGuestState | null,
  after: LaneShareGuestState | null,
  giverLabel: string | null,
): string | null {
  if (!before || !after) return null;
  const owner = giverLabel ?? "The owner";
  if (before.state !== after.state) return after.state === "paused" ? `${owner} paused this lane.` : `${owner} opened this lane again.`;
  if (sameLaneShareRights(before.rights, after.rights)) return null;
  const preset = laneShareRightsPreset(after.rights);
  const level = preset === "custom" ? "custom access" : `${LANE_SHARE_PRESET_LABELS[preset]} access`;
  return `${owner} changed your access. You now have ${level}.`;
}

/**
 * Re-reads the guest's own rights, limits and who is present, from the host.
 * The host signals a change (`guestStateChanged`, no data); a slow timer of
 * an open view is the fallback. `withSessions` also re-reads the lane's
 * session list.
 */
export async function refreshLaneShareGuestState(grantId: string, options: { withSessions?: boolean } = {}): Promise<void> {
  const live = liveConnections.get(grantId);
  if (!live || live.connection.state.kind !== "connected") return;
  try {
    const guestState = await live.connection.getGuestState();
    if (liveConnections.get(grantId) !== live) return;
    useLaneShareGuestStore.setState((state) => ({ guestStates: { ...state.guestStates, [grantId]: guestState } }));
    if (options.withSessions) await live.connection.refreshSessions();
  } catch (error) {
    // The connection state shows why; the last state stays.
    logRendererDebugEvent("lane_share.guest_state_read_failed", { error: error instanceof Error ? error.message : String(error) });
  }
}

export function laneShareGuestConnection(grantId: string): LaneShareGuestConnection | null {
  const live = liveConnections.get(grantId);
  return live && live.account === boundAccount ? live.connection : null;
}

/**
 * Opens (or reuses) the guest connection of one share. Returns a release:
 * the connection closes when its last user releases it.
 */
export function retainLaneShareGuestConnection(entry: Pick<LaneShareReceivedEntry, "grantId" | "laneId">): () => void {
  const api = bridge();
  if (!api || !entry.laneId) return () => undefined;
  watchAccount();
  const account = boundAccount;
  let live = liveConnections.get(entry.grantId);
  if (live && live.account !== account) {
    live.dispose();
    liveConnections.delete(entry.grantId);
    live = undefined;
  }
  if (!live) {
    const connection = new LaneShareGuestConnection({ grantId: entry.grantId, laneId: entry.laneId, directory: api });
    const offState = connection.on("state", (connectionState) => {
      useLaneShareGuestStore.setState((state) => ({ connections: { ...state.connections, [entry.grantId]: connectionState } }));
      if (connectionState.kind === "connected") void refreshLaneShareGuestState(entry.grantId);
      if (connectionState.kind === "stopped" && connectionState.reason === "ended") {
        hostEndedGrants.add(entry.grantId);
        useLaneShareGuestStore.setState((state) => ({ received: state.received ? withHostEnded(state.received, false) : state.received }));
      }
      if (connectionState.kind === "stopped" && connectionState.reason !== "paused") {
        // Ended, left or refused: the received list changed on the directory.
        // A paused lane is checked again by the connection itself.
        void loadLaneShareReceived({ force: true });
      }
    });
    const offSessions = connection.on("sessions", (list) => {
      useLaneShareGuestStore.setState((state) => ({ sessions: { ...state.sessions, [entry.grantId]: list } }));
    });
    // The host closed and let the guest back in. That happens for more than a
    // rights change (a sync restart, a failed check of its shares), so the
    // notice shows only when the rights or the lane's state really differ.
    const offAccess = connection.on("accessChanged", () => {
      const before = useLaneShareGuestStore.getState().guestStates[entry.grantId] ?? null;
      void refreshLaneShareGuestState(entry.grantId, { withSessions: true }).then(() => {
        const after = useLaneShareGuestStore.getState().guestStates[entry.grantId] ?? null;
        const giver = useLaneShareGuestStore.getState().received?.find((row) => row.grantId === entry.grantId)?.giverLabel ?? null;
        const notice = laneShareAccessChangeNotice(before, after, giver);
        if (notice) setNotice(entry.grantId, { code: "lane_share_rights_changed", message: notice });
      });
    });
    // Rights can change what the guest sees, so the session list is read again too.
    const offChanged = connection.on("guestStateChanged", () => {
      void refreshLaneShareGuestState(entry.grantId, { withSessions: true });
    });
    live = {
      connection,
      users: 0,
      account,
      dispose: () => {
        offState();
        offSessions();
        offAccess();
        offChanged();
        connection.stop();
      },
    };
    liveConnections.set(entry.grantId, live);
  }
  const held = live;
  held.users += 1;
  held.connection.start();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    // A connection an account change already closed is not this release's to count.
    const current = liveConnections.get(entry.grantId);
    if (current !== held) return;
    current.users -= 1;
    if (current.users > 0) return;
    current.dispose();
    liveConnections.delete(entry.grantId);
    useLaneShareGuestStore.setState((state) => {
      const { [entry.grantId]: _c, ...connections } = state.connections;
      return { connections };
    });
  };
}

export async function acceptLaneShare(grantId: string): Promise<LaneShareReceivedEntry> {
  const api = bridge();
  if (!api) throw new Error("lane_share_unavailable: Lane sharing isn't available here.");
  const { grant } = await api.accept({ grantId });
  await loadLaneShareReceived({ force: true });
  return grant;
}

export async function leaveLaneShare(grantId: string): Promise<void> {
  const api = bridge();
  if (!api) throw new Error("lane_share_unavailable: Lane sharing isn't available here.");
  await api.leave({ grantId });
  const live = liveConnections.get(grantId);
  if (live) {
    live.dispose();
    liveConnections.delete(grantId);
  }
  const selection = useLaneShareGuestStore.getState().workSelection;
  if (selection?.grantId === grantId) useLaneShareGuestStore.setState({ workSelection: null });
  closeLaneShareTab(grantId);
  await loadLaneShareReceived({ force: true });
}

export function selectLaneShareInWork(grantId: string, sessionId: string | null): void {
  useLaneShareGuestStore.setState({ workSelection: { grantId, sessionId } });
}

/** Puts a share's own tab in the top bar (no-op when it is there). */
export function openLaneShareTab(grantId: string): void {
  if (!LANE_SHARE_GRANT_ID_PATTERN.test(grantId)) return;
  const { openTabs } = useLaneShareGuestStore.getState();
  if (openTabs.includes(grantId)) return;
  const next = [...openTabs, grantId].slice(-MAX_SHARE_TABS);
  useLaneShareGuestStore.setState({ openTabs: next });
  writeStoredShareTabs(next);
}

/** Closes a share's own tab. The share itself stays (Leave ends it). */
export function closeLaneShareTab(grantId: string): void {
  const { openTabs } = useLaneShareGuestStore.getState();
  if (!openTabs.includes(grantId)) return;
  const next = openTabs.filter((id) => id !== grantId);
  useLaneShareGuestStore.setState({ openTabs: next });
  writeStoredShareTabs(next);
}

export function clearLaneShareWorkSelection(): void {
  if (useLaneShareGuestStore.getState().workSelection) useLaneShareGuestStore.setState({ workSelection: null });
}
