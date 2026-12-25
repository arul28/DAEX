// Resolve a navigation target against the OTHER connected machines.
//
// A lane, chat or commit link is openable on this window whenever any machine
// in the cross-machine union holds it: Work lists every machine's chats, Lanes
// selects a lane by `?laneId&machineId`, and History reads a lane's commits from
// its own machine. The navigation dispatcher asks here before it falls back to
// the "cannot find" modal.

import type { LaneSummary, OpenProjectBinding } from "../../shared/types";
import type { CloudMachinesResult } from "../../shared/adeCloud";
import type { CloudSavedChatList, CloudSavedChatRow, CloudSavedChatsListArgs } from "../../shared/cloudSavedChats";
import type { AdeAccountMachinesResult } from "../../shared/types/account";
import type { MachineConnectOptions, MachineConnectResult } from "../../shared/machineAddress";
import type { RemoteRuntimeConnectionSnapshot } from "../../shared/types/remoteRuntime";
import { normalizeGitRemoteIdentity } from "../../shared/crossMachineHandoff";
import { laneComputersOf, type LaneComputerSource } from "../../shared/laneComputer";
import { rootAppStoreApi } from "../state/appStore";
import { navigateToAppTarget } from "./openExternal";
import { isAdeAvailable } from "./adeAvailability";
import { isNativeSubagentCopy, savedChatsMachineKey } from "../../shared/cloudSavedChats";
import { savedChatLocationForSession, subscribeSavedChatLocations } from "../state/cloudSavedChats";
import { accountReadStamp, isAccountReadCurrent, onAccountScopeChange } from "../state/accountScopedStorage";
import { subscribeCloudMachinesSnapshot, watchedCloudMachines } from "../components/remoteTargets/useCloudMachines";
import { sameMachineKey } from "../../shared/machineAddress";
import { adeCloudLaneComputersNow, cloudLaneIndexFresh, noteCloudLaneMachines, subscribeAdeCloudLaneComputers } from "../state/adeCloudLaneIndex";
import { sameRepositoryNow } from "../state/accountProjectListStore";
import {
  buildAllMachineLanes,
  connectionOnline,
  createLaneMachineRouter,
} from "../state/laneMachineRouting";

/** How long a link waits for the other machines to report before it gives up. */
export const OTHER_MACHINES_LOOKUP_MS = 3_000;

/** Cap on parallel background connects when a deeplink has no exact machineKey match. */
const MAX_FALLBACK_ONLINE_CLOUD_CONNECTS = 3;
/** Matches `cloudSavedChatsSync.ts` page size; follow cursors until exhausted (with cycle guard). */
const SAVED_CHAT_LOOKUP_PAGE_LIMIT = 500;
const SAVED_CHAT_LOOKUP_MAX_PAGES = 200;

async function findSavedChatById(
  listSaved: (args: CloudSavedChatsListArgs) => Promise<CloudSavedChatList | null>,
  query: { chatId: string; machineKey?: string | null; projectKey?: string | null; signal?: AbortSignal },
): Promise<CloudSavedChatRow | null> {
  let cursor: string | null = null;
  const seenCursors = new Set<string>();
  for (let page = 0; page < SAVED_CHAT_LOOKUP_MAX_PAGES; page += 1) {
    if (query.signal?.aborted) return null;
    const args: CloudSavedChatsListArgs = {
      ...(query.machineKey ? { machineKey: query.machineKey } : {}),
      ...(query.projectKey ? { projectKey: query.projectKey } : {}),
      limit: SAVED_CHAT_LOOKUP_PAGE_LIMIT,
      ...(cursor ? { cursor } : {}),
    };
    const listed = await listSaved(args);
    if (query.signal?.aborted || !listed) return null;
    // A provider's own subagent is no chat of its own: every list skips it, and so does a link to it.
    const match = listed.chats?.find((entry) => entry.chatId === query.chatId && !isNativeSubagentCopy(entry)) ?? null;
    if (match) return match;
    if (!listed.nextCursor || seenCursors.has(listed.nextCursor)) return null;
    seenCursors.add(listed.nextCursor);
    cursor = listed.nextCursor;
  }
  return null;
}

/**
 * Look up a session's saved copy directly (paginated), used as a fallback when
 * live lookup on a connected machine still does not find an archived/resting chat.
 * When `accountMachineKey` is provided and misses (e.g. a moved lane whose copy
 * is saved under its new or former computer key), retries related moved/former
 * keys and finally falls back to `repoOrigin` when available.
 */
export async function lookupSavedCopyForSession(
  query: { sessionId: string; accountMachineKey?: string | null; repoOrigin?: string | null; signal?: AbortSignal },
  listSaved?: (args: CloudSavedChatsListArgs) => Promise<CloudSavedChatList | null>,
): Promise<{ sessionId: string; laneId: string | null; machineKey: string | null; row: CloudSavedChatRow } | null> {
  const fetcher = listSaved
    ?? ((args: CloudSavedChatsListArgs) => window.ade?.cloud?.savedChats?.list?.(args).catch(() => null) ?? Promise.resolve(null));
  const explicitKey = query.accountMachineKey?.trim() || null;
  const repoKey = normalizeGitRemoteIdentity(query.repoOrigin ?? null);
  let row: CloudSavedChatRow | null = null;
  if (explicitKey) {
    for (const candidateKey of relatedMachineKeysFor(explicitKey)) {
      if (query.signal?.aborted) return null;
      row = await findSavedChatById(fetcher, {
        chatId: query.sessionId,
        machineKey: candidateKey,
        signal: query.signal,
      });
      if (row) break;
    }
    if (!row && repoKey && !query.signal?.aborted) {
      row = await findSavedChatById(fetcher, {
        chatId: query.sessionId,
        projectKey: repoKey,
        signal: query.signal,
      });
    }
  } else {
    row = await findSavedChatById(fetcher, {
      chatId: query.sessionId,
      ...(repoKey ? { projectKey: repoKey } : {}),
      signal: query.signal,
    });
  }
  if (!row) return null;
  return { sessionId: query.sessionId, laneId: row.laneId ?? null, machineKey: row.machineKey?.trim() || explicitKey, row };
}

export type ConnectOnlineTargetArgs = {
  sessionId?: string | null;
  laneId?: string | null;
  accountMachineKey?: string | null;
  repoOrigin?: string | null;
  signal?: AbortSignal;
};

export type ConnectOnlineTargetResult =
  | { kind: "connected"; machineKeys: string[]; targetIds: string[] }
  | { kind: "saved-copy"; sessionId: string; laneId: string | null; savedRow?: CloudSavedChatRow }
  | { kind: "none" };

export type ConnectOnlineTargetDeps = {
  getConnectionSnapshot?: () => Promise<RemoteRuntimeConnectionSnapshot | null>;
  listCloudMachines?: () => Promise<CloudMachinesResult | null>;
  listAccountMachines?: () => Promise<AdeAccountMachinesResult | null>;
  listSavedChats?: (args: CloudSavedChatsListArgs) => Promise<CloudSavedChatList | null>;
  connectMachine?: (machineKey: string, options?: MachineConnectOptions) => Promise<MachineConnectResult>;
  matchesRepo?: (left: string | null | undefined, right: string | null | undefined) => boolean;
};

/**
 * When a deeplink misses local + already-connected machines, check whether its
 * session/lane lives on an **online-but-unconnected** account/cloud machine and
 * background-pair/connect it so the union can find it instead of failing with
 * the "cannot find" (`foreign`) modal.
 *
 * CRITICAL INVARIANT: NEVER wakes a sleeping/stopped cloud computer. If a
 * session's saved copy points to a sleeping cloud computer, returns
 * `{ kind: "saved-copy" }` so the caller opens it calmly without waking.
 */
export async function connectOnlineUnconnectedMachinesForTarget(
  target: ConnectOnlineTargetArgs,
  deps: ConnectOnlineTargetDeps = {},
): Promise<ConnectOnlineTargetResult> {
  const connectMachine = deps.connectMachine ?? window.ade?.machines?.connect;
  if (!deps.connectMachine && !isAdeAvailable(connectMachine)) return { kind: "none" };
  if (!connectMachine) return { kind: "none" };

  const getSnapshot = deps.getConnectionSnapshot
    ?? (() => window.ade?.remoteRuntime?.getConnectionSnapshot?.().catch(() => null) ?? Promise.resolve(null));
  const listCloud = deps.listCloudMachines
    ?? (() => window.ade?.cloud?.listMachines?.().catch(() => null) ?? Promise.resolve(null));
  const listAccount = deps.listAccountMachines
    ?? (() => window.ade?.account?.listMachines?.().catch(() => null) ?? Promise.resolve(null));
  const listSaved = deps.listSavedChats
    ?? ((args: CloudSavedChatsListArgs) => window.ade?.cloud?.savedChats?.list?.(args).catch(() => null) ?? Promise.resolve(null));
  const matchesRepo = deps.matchesRepo ?? sameRepositoryNow;

  const readAccount = accountReadStamp();
  const stale = (): boolean => Boolean(target.signal?.aborted || !isAccountReadCurrent(readAccount));
  if (stale()) return { kind: "none" };

  const snapshot = await getSnapshot();
  if (stale()) return { kind: "none" };
  const connectedKeys = new Set<string>();
  const connectedTargetIdByKey = new Map<string, string>();
  for (const conn of snapshot?.connections ?? []) {
    if (!connectionOnline(conn)) continue;
    const keys = [
      conn.target.pairedMachine?.machineKey?.trim() || null,
      savedChatsMachineKey(conn.target.id),
      conn.target.id?.trim() || null,
    ];
    for (const key of keys) {
      if (!key) continue;
      const lower = key.toLowerCase();
      connectedKeys.add(lower);
      if (conn.target.id) connectedTargetIdByKey.set(lower, conn.target.id);
    }
  }

  const explicitKey = target.accountMachineKey?.trim() || null;
  const targetSessionId = target.sessionId?.trim() || null;
  const targetLaneId = target.laneId?.trim() || null;
  const repoKey = normalizeGitRemoteIdentity(target.repoOrigin ?? null);

  // Read cloud machines once (prefer fresh index ONLY when it already knows our
  // exact target; on an exact-target miss refresh so newly created lanes/boxes
  // are never hidden by the 10-minute cache).
  type CloudBoxEntry = { machineKey: string; state: string; laneId: string | null; projectOrigin: string | null };
  const cloudByKey = new Map<string, CloudBoxEntry>();
  const seedFromIndex = !deps.listCloudMachines && cloudLaneIndexFresh();
  if (seedFromIndex) {
    for (const c of adeCloudLaneComputersNow()) {
      const k = c.machineKey?.trim();
      if (!k) continue;
      cloudByKey.set(k.toLowerCase(), {
        machineKey: k,
        state: c.state,
        laneId: c.laneId ?? null,
        projectOrigin: c.projectOrigin ?? null,
      });
    }
  }
  const hasExplicitInIndex = !explicitKey || cloudByKey.has(explicitKey.toLowerCase());
  const hasLaneInIndex = !targetLaneId || [...cloudByKey.values()].some((box) =>
    box.laneId === targetLaneId
    && (!repoKey || (Boolean(box.projectOrigin) && matchesRepo(box.projectOrigin, repoKey))),
  );
  const needLiveCloudFetch = !seedFromIndex || cloudByKey.size === 0 || !hasExplicitInIndex || !hasLaneInIndex;
  const cloudResult = needLiveCloudFetch ? await listCloud() : null;
  if (stale()) return { kind: "none" };
  if (cloudResult?.state === "ok") {
    // Guard against web responses with `computersUnread: true` returning `[]`, which must never overwrite a valid lane index.
    if (!deps.listCloudMachines && !cloudResult.computersUnread) {
      noteCloudLaneMachines(cloudResult.machines);
    }
    cloudByKey.clear();
    // Apply `laneComputersOf` scoped to the target repository when known so duplicate
    // lane IDs in another repository can never displace the matching repo's box.
    const allMachines = cloudResult.machines as readonly LaneComputerSource[];
    const repoScopedMachines = repoKey
      ? allMachines.filter((m) => !m.lane || (Boolean(m.lane.projectOrigin) && matchesRepo(m.lane.projectOrigin, repoKey)))
      : allMachines;
    const selectedLaneComputers = laneComputersOf(repoScopedMachines);
    for (const c of selectedLaneComputers) {
      const k = c.machineKey?.trim();
      if (!k) continue;
      cloudByKey.set(k.toLowerCase(), {
        machineKey: k,
        state: c.state,
        laneId: c.laneId ?? null,
        projectOrigin: c.projectOrigin ?? null,
      });
    }
    // Retain non-lane cloud computers (and explicit-key state) by machineKey ONLY,
    // never reintroducing `laneId` on machines that `laneComputersOf` rejected during a move.
    for (const m of allMachines) {
      const k = m.machineKey?.trim();
      if (!k) continue;
      const lower = k.toLowerCase();
      if (cloudByKey.has(lower)) continue;
      cloudByKey.set(lower, {
        machineKey: k,
        state: m.state,
        laneId: null,
        projectOrigin: null,
      });
    }
  }

  const candidateKeys: string[] = [];
  const pushCandidate = (rawKey: string | null | undefined) => {
    const key = rawKey?.trim();
    if (!key) return;
    const lower = key.toLowerCase();
    if (connectedKeys.has(lower)) return;
    if (candidateKeys.some((existing) => existing.toLowerCase() === lower)) return;
    candidateKeys.push(key);
  };

  let savedMatch: { machineKey: string; laneId: string | null; row: CloudSavedChatRow } | null = null;
  let checkedSavedChats = false;

  const trySavedCopyRecovery = async (): Promise<ConnectOnlineTargetResult> => {
    if (!targetSessionId || stale()) return { kind: "none" };
    if (savedMatch) {
      return {
        kind: "saved-copy",
        sessionId: targetSessionId,
        laneId: savedMatch.laneId ?? targetLaneId,
        savedRow: savedMatch.row,
      };
    }
    if (checkedSavedChats) return { kind: "none" };
    checkedSavedChats = true;
    const hit = await lookupSavedCopyForSession(
      {
        sessionId: targetSessionId,
        accountMachineKey: explicitKey,
        repoOrigin: repoKey,
        signal: target.signal,
      },
      listSaved,
    );
    if (stale()) return { kind: "none" };
    if (hit) {
      return { kind: "saved-copy", sessionId: targetSessionId, laneId: hit.row.laneId ?? targetLaneId, savedRow: hit.row };
    }
    return { kind: "none" };
  };

  // 1. Explicit ownership machine key on the link is AUTHORITATIVE:
  // never widen to other machines sharing a laneId or repository.
  if (explicitKey) {
    const explicitCloud = cloudByKey.get(explicitKey.toLowerCase());
    if (explicitCloud && explicitCloud.state !== "running") {
      return await trySavedCopyRecovery();
    }
    if (connectedKeys.has(explicitKey.toLowerCase())) {
      const targetId = connectedTargetIdByKey.get(explicitKey.toLowerCase()) ?? null;
      // Explicit owner is already connected! When its targetId differs from its
      // account machine key, return `{ kind: "connected", targetIds: [targetId] }`
      // so the caller checks that exact live connection first (and falls back to
      // saved-copy recovery if the live connection does not list the session).
      if (targetId && !sameMachineKey(targetId, explicitKey)) {
        return { kind: "connected", machineKeys: [explicitKey], targetIds: [targetId] };
      }
      return await trySavedCopyRecovery();
    }
    pushCandidate(explicitKey);
  } else {
    // 2. Direct laneId match against already-running cloud lane computers,
    // scoped to the repository when known so duplicate lane IDs in other repos never match.
    if (targetLaneId) {
      for (const box of cloudByKey.values()) {
        if (box.state !== "running" || box.laneId !== targetLaneId) continue;
        if (repoKey && (!box.projectOrigin || !matchesRepo(box.projectOrigin, repoKey))) continue;
        pushCandidate(box.machineKey);
      }
    }

    // 3. Zero-wake paginated saved chats lookup for the sessionId (finds exact machineKey even without ownership).
    if (targetSessionId && candidateKeys.length === 0) {
      checkedSavedChats = true;
      const row = await findSavedChatById(listSaved, {
        chatId: targetSessionId,
        ...(repoKey ? { projectKey: repoKey } : {}),
        signal: target.signal,
      });
      if (stale()) return { kind: "none" };
      if (row?.machineKey?.trim()) {
        savedMatch = { machineKey: row.machineKey.trim(), laneId: row.laneId ?? null, row };
        const cloudBox = cloudByKey.get(savedMatch.machineKey.toLowerCase());
        if (cloudBox && cloudBox.state !== "running") {
          // Cloud computer is asleep/stopped: never wake silently; open from saved copy.
          return {
            kind: "saved-copy",
            sessionId: targetSessionId,
            laneId: savedMatch.laneId ?? targetLaneId,
            savedRow: row,
          };
        }
        pushCandidate(savedMatch.machineKey);
      }
    }

    // 4. Fallback: running cloud lane computers matching this repository.
    if (candidateKeys.length === 0 && repoKey) {
      for (const box of cloudByKey.values()) {
        if (box.state !== "running") continue;
        if (box.projectOrigin && matchesRepo(box.projectOrigin, repoKey)) {
          pushCandidate(box.machineKey);
          if (candidateKeys.length >= MAX_FALLBACK_ONLINE_CLOUD_CONNECTS) break;
        }
      }
    }
  }

  if (candidateKeys.length === 0) {
    return await trySavedCopyRecovery();
  }

  // Verify non-cloud candidates are actually online in the account directory
  // before dialing, and NEVER dial a sleeping/stopped cloud computer.
  let onlineAccountKeys: Set<string> | null = null;
  const isOnlineAccountMachine = async (key: string): Promise<boolean> => {
    if (onlineAccountKeys === null) {
      const listed = await listAccount();
      if (stale()) return false;
      onlineAccountKeys = new Set(
        listed?.state === "ok"
          ? listed.machines.filter((m) => m.online).map((m) => m.machineKey.trim().toLowerCase())
          : [],
      );
    }
    return onlineAccountKeys.has(key.toLowerCase());
  };

  const toConnect: string[] = [];
  for (const key of candidateKeys) {
    if (stale()) return { kind: "none" };
    const cloudBox = cloudByKey.get(key.toLowerCase());
    if (cloudBox) {
      if (cloudBox.state === "running") toConnect.push(key);
      continue;
    }
    if (await isOnlineAccountMachine(key)) {
      toConnect.push(key);
    }
  }

  if (stale()) return { kind: "none" };
  if (toConnect.length === 0) {
    return await trySavedCopyRecovery();
  }

  // Always pass `{ background: true }` so main's machineConnector NEVER wakes a sleeping cloud box.
  const results = await Promise.all(
    toConnect.map((key) =>
      connectMachine(key, { background: true })
        .then((res) => (res?.ok
          ? { key, targetId: res.address?.kind === "remote" ? res.address.targetId : null }
          : null))
        .catch(() => null),
    ),
  );
  const connected = results.filter((entry): entry is { key: string; targetId: string | null } => Boolean(entry));
  if (connected.length > 0) {
    return {
      kind: "connected",
      machineKeys: connected.map((entry) => entry.key),
      targetIds: connected.map((entry) => entry.targetId).filter((id): id is string => Boolean(id)),
    };
  }
  return await trySavedCopyRecovery();
}

export type OtherMachines = {
  /**
   * The id of another machine that holds the lane and can be addressed, or null.
   * With `machineId`, only that machine counts. With `allowedMachineIds`, only
   * connected machines matching one of those target IDs or account machine keys count.
   */
  machineIdForLane: (
    laneId: string,
    machineId?: string | null,
    allowedMachineIds?: readonly string[] | null,
  ) => string | null;
  /** True when another machine lists the chat (optionally constrained to `allowedMachineIds`). */
  hasSession: (sessionId: string, allowedMachineIds?: readonly string[] | null) => boolean;
  /** True when a LIVE connected machine (excluding `cloud-saved:` saved-copy entries) lists the chat. */
  hasLiveSession: (sessionId: string, allowedMachineIds?: readonly string[] | null) => boolean;
  /** True when `machineId` is the machine the project tab is bound to. */
  isActiveMachine: (machineId: string) => boolean;
};

/**
 * The other machines as the union holds them now. Reads the ROOT store: only it
 * carries `crossMachineLanesByMachineId`.
 */
export function readOtherMachines(
  activeBinding: OpenProjectBinding | null,
  activeLanes: readonly LaneSummary[],
): OtherMachines {
  const machinesRecord = rootAppStoreApi.getState().crossMachineLanesByMachineId ?? {};
  const all = buildAllMachineLanes({
    activeBinding,
    activeLanes,
    machines: machinesRecord,
  });
  const router = createLaneMachineRouter(all);
  const matchesAllowedMachines = (machineId: string, allowedMachineIds?: readonly string[] | null): boolean => {
    if (!allowedMachineIds || allowedMachineIds.length === 0) return true;
    const entry = machinesRecord[machineId];
    const candidates = [
      entry?.accountMachineKey,
      entry?.targetId,
      savedChatsMachineKey(machineId),
      machineId,
    ];
    return allowedMachineIds.some((allowed) => {
      const normalizedAllowed = savedChatsMachineKey(allowed) ?? allowed;
      return candidates.some((cand) => cand != null && sameMachineKey(cand, normalizedAllowed));
    });
  };
  return {
    machineIdForLane: (laneId, machineId, allowedMachineIds) => {
      if (allowedMachineIds && allowedMachineIds.length > 0 && !machineId) {
        for (const machine of all.machines) {
          if (machine.isActiveBinding) continue;
          if (!matchesAllowedMachines(machine.machineId, allowedMachineIds)) continue;
          const route = router.route(laneId, machine.machineId);
          if (route.kind === "pinned" && !route.machine.isActiveBinding) return route.machine.machineId;
        }
        return null;
      }
      const route = router.route(laneId, machineId);
      // `unroutable`: the machine is known but has no binding, so nothing on it
      // can be read. The tab's own machine routes as `pinned` too, but it is not
      // another machine: the caller already looked there.
      if (route.kind !== "pinned" || route.machine.isActiveBinding) return null;
      if (!matchesAllowedMachines(route.machine.machineId, allowedMachineIds)) return null;
      return route.machine.machineId;
    },
    hasSession: (sessionId, allowedMachineIds) => {
      for (const [machineId, sessions] of all.sessionsByMachineId.entries()) {
        if (!matchesAllowedMachines(machineId, allowedMachineIds)) continue;
        if (sessions.some((session) => session.id === sessionId)) return true;
      }
      return false;
    },
    hasLiveSession: (sessionId, allowedMachineIds) => {
      for (const [machineId, sessions] of all.sessionsByMachineId.entries()) {
        if (savedChatsMachineKey(machineId) != null) continue;
        if (!matchesAllowedMachines(machineId, allowedMachineIds)) continue;
        if (sessions.some((session) => session.id === sessionId)) return true;
      }
      return false;
    },
    isActiveMachine: (machineId) => router.machine(machineId)?.isActiveBinding === true,
  };
}

function connectionMatchesAllowedMachines(
  connection: RemoteRuntimeConnectionSnapshot["connections"][number],
  allowedMachineIds?: readonly string[] | null,
): boolean {
  if (!allowedMachineIds || allowedMachineIds.length === 0) return true;
  const candidates = [
    connection.target?.pairedMachine?.machineKey,
    savedChatsMachineKey(connection.target?.id),
    connection.target?.id,
  ];
  return allowedMachineIds.some((allowed) => {
    const normalizedAllowed = savedChatsMachineKey(allowed) ?? allowed;
    return candidates.some((cand) => cand != null && sameMachineKey(cand, normalizedAllowed));
  });
}

/**
 * Run `find` against the other machines. When it misses and a matching machine
 * is online, wait up to {@link OTHER_MACHINES_LOOKUP_MS} for the union to
 * report: it may not be loaded yet (no Work, Lanes or Files surface was open,
 * or the app just started). When `options.allowedMachineIds` is specified and
 * none of those allowed machines is currently online in the connection snapshot,
 * return `null` at 0 ms so callers can immediately auto-connect instead of
 * waiting 3 s for unrelated machines. `onWaitChange` brackets the wait so the
 * caller can keep the union sync running for its length.
 */
export async function findOnOtherMachines<T>(
  read: () => OtherMachines,
  find: (other: OtherMachines) => T | null,
  onWaitChange: (waiting: boolean) => void,
  options?: { allowedMachineIds?: readonly string[] | null },
): Promise<T | null> {
  const first = find(read());
  if (first != null) return first;
  const snapshot = await window.ade?.remoteRuntime?.getConnectionSnapshot?.().catch(() => null);
  const allowed = options?.allowedMachineIds;
  const hasRelevantOnlineConnection = snapshot?.connections?.some(
    (connection) => connectionOnline(connection) && connectionMatchesAllowedMachines(connection, allowed),
  );
  if (!hasRelevantOnlineConnection) return null;
  onWaitChange(true);
  try {
    return await new Promise<T | null>((resolve) => {
      let settled = false;
      let unsubscribe: (() => void) | null = null;
      const finish = (value: T | null) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        unsubscribe?.();
        resolve(value);
      };
      const timer = window.setTimeout(() => finish(find(read())), OTHER_MACHINES_LOOKUP_MS);
      unsubscribe = rootAppStoreApi.subscribe(() => {
        const found = find(read());
        if (found != null) finish(found);
      });
    });
  } finally {
    onWaitChange(false);
  }
}

/** How long a chat that just moved to another machine is waited on before the window gives up following it. */
const FOLLOW_MOVED_CHAT_MS = 60_000;

type CrossMachineLanes = ReturnType<typeof rootAppStoreApi.getState>["crossMachineLanesByMachineId"];

function movedMachineKeysFor(ownerKey: string): string[] {
  const out: string[] = [];
  const add = (candidate: string | null | undefined) => {
    const trimmed = candidate?.trim();
    if (!trimmed) return;
    if (!out.some((existing) => sameMachineKey(existing, trimmed))) out.push(trimmed);
  };
  for (const computer of adeCloudLaneComputersNow()) {
    if (computer.machineKey && computer.formerMachineKeys?.some((former) => sameMachineKey(former, ownerKey))) {
      add(computer.machineKey);
    }
  }
  const cloud = watchedCloudMachines();
  if (cloud?.state === "ok" && !cloud.computersUnread) {
    for (const machine of cloud.machines) {
      if (machine.machineKey && machine.formerMachineKeys?.some((former) => sameMachineKey(former, ownerKey))) {
        add(machine.machineKey);
      }
    }
  }
  return out;
}

/**
 * Returns `[ownerKey]` followed by any moved-to computer keys (where `ownerKey`
 * is a former key) and any former keys replaced by `ownerKey` (for links naming
 * the new computer before it has saved its own copy).
 */
function relatedMachineKeysFor(ownerKey: string): string[] {
  const out: string[] = [ownerKey];
  const add = (candidate: string | null | undefined) => {
    const trimmed = candidate?.trim();
    if (!trimmed) return;
    if (!out.some((existing) => sameMachineKey(existing, trimmed))) out.push(trimmed);
  };
  for (const moved of movedMachineKeysFor(ownerKey)) add(moved);
  for (const computer of adeCloudLaneComputersNow()) {
    if (computer.machineKey && sameMachineKey(computer.machineKey, ownerKey)) {
      for (const former of computer.formerMachineKeys ?? []) add(former);
    }
  }
  const cloud = watchedCloudMachines();
  if (cloud?.state === "ok" && !cloud.computersUnread) {
    for (const machine of cloud.machines) {
      if (machine.machineKey && sameMachineKey(machine.machineKey, ownerKey)) {
        for (const former of machine.formerMachineKeys ?? []) add(former);
      }
    }
  }
  return out;
}

function unionListsSession(
  machines: CrossMachineLanes,
  sessionId: string,
  ownerMachineKey?: string | null,
): boolean {
  const key = ownerMachineKey?.trim() || null;
  const acceptedKeys = key ? [key, ...movedMachineKeysFor(key)] : [];
  const movedLocation = key ? savedChatLocationForSession(sessionId) : null;
  const locationMatchesOwner = Boolean(
    movedLocation
    && acceptedKeys.some((candidate) =>
      sameMachineKey(movedLocation.readMachineKey, candidate)
      || sameMachineKey(movedLocation.machineKey, candidate),
    ),
  );
  if (locationMatchesOwner && movedLocation?.machineKey && !acceptedKeys.some((candidate) => sameMachineKey(candidate, movedLocation.machineKey))) {
    acceptedKeys.push(movedLocation.machineKey);
  }
  return Object.entries(machines ?? {}).some(([machineId, machine]) => {
    if (key) {
      const matchesMachine = (locationMatchesOwner && movedLocation?.machineId === machineId)
        || acceptedKeys.some((candidate) =>
          sameMachineKey(machine.accountMachineKey, candidate)
          || sameMachineKey(savedChatsMachineKey(machineId), candidate)
          || sameMachineKey(machine.targetId, candidate)
          || sameMachineKey(machineId, candidate),
        );
      if (!matchesMachine) return false;
    }
    return machine.sessions.some((session) => session.id === sessionId);
  });
}

/** How long a chat opened from its saved copy waits for that copy to list before it says so. */
export const SAVED_COPY_LOOKUP_MS = 15_000;
/** The union sync a wait mounts starts after a render: the account is asked once more then. */
const SAVED_COPY_READ_NUDGE_MS = 750;

/**
 * Resolves true once the union lists the chat (optionally constrained to
 * `ownerMachineKey`), false after {@link SAVED_COPY_LOOKUP_MS} (or immediately
 * if `signal` aborts or `shouldCancel` reports true). For a chat whose computer
 * can't answer (deleted, asleep or unreachable): only the account's saved copy
 * lists it, so the wait needs no online machine, and `requestRead` asks the
 * account for its saved chats again, past their 30 s wait. `onWaitChange`
 * brackets the wait so the caller keeps the union sync running for it.
 */
export async function waitForSavedCopyListing(
  sessionId: string,
  requestRead: () => void,
  onWaitChange: (waiting: boolean) => void,
  ownerMachineKey?: string | null | (() => string | null | undefined),
  shouldCancel?: () => boolean,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted || shouldCancel?.()) return false;
  const resolveOwner = (): string | null | undefined =>
    typeof ownerMachineKey === "function" ? ownerMachineKey() : ownerMachineKey;
  if (unionListsSession(rootAppStoreApi.getState().crossMachineLanesByMachineId, sessionId, resolveOwner())) return true;
  onWaitChange(true);
  requestRead();
  try {
    return await new Promise<boolean>((resolve) => {
      let settled = false;
      const unsubscribes: Array<() => void> = [];
      const finish = (found: boolean) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        window.clearTimeout(nudge);
        for (const unsub of unsubscribes) unsub();
        resolve(found);
      };
      const onAbort = () => finish(false);
      const check = () => {
        if (signal?.aborted || shouldCancel?.()) {
          finish(false);
          return;
        }
        if (unionListsSession(rootAppStoreApi.getState().crossMachineLanesByMachineId, sessionId, resolveOwner())) {
          finish(true);
        }
      };
      const timer = window.setTimeout(() => finish(false), SAVED_COPY_LOOKUP_MS);
      const nudge = window.setTimeout(() => {
        if (signal?.aborted || shouldCancel?.()) {
          finish(false);
          return;
        }
        requestRead();
      }, SAVED_COPY_READ_NUDGE_MS);
      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
        unsubscribes.push(() => signal.removeEventListener("abort", onAbort));
      }
      unsubscribes.push(
        rootAppStoreApi.subscribe(check),
        subscribeSavedChatLocations(check),
        subscribeAdeCloudLaneComputers(check),
        subscribeCloudMachinesSnapshot(check),
        onAccountScopeChange(check),
      );
      check();
    });
  } finally {
    onWaitChange(false);
  }
}

/**
 * Whether the machine `machineKey` lists the chat: through a connection to it
 * (`targetIds`, this window's saved connections to that machine), or, with
 * `savedCopy`, as its saved copy while it isn't connected
 * (`cloud-saved:<machine key>`).
 */
function machineListsSession(
  machines: CrossMachineLanes,
  sessionId: string,
  machineKey: string,
  targetIds: ReadonlySet<string>,
  savedCopy: boolean,
): boolean {
  return Object.entries(machines ?? {}).some(([machineId, machine]) =>
    ((savedCopy && sameMachineKey(savedChatsMachineKey(machineId), machineKey)) || (machine.targetId != null && targetIds.has(machine.targetId)))
    && machine.sessions.some((session) => session.id === sessionId));
}

/** The connections that list the chat. */
function targetsListingSession(machines: CrossMachineLanes, sessionId: string): string[] {
  return Object.values(machines ?? {}).flatMap((machine) =>
    machine.targetId != null && machine.sessions.some((session) => session.id === sessionId) ? [machine.targetId] : []);
}

/**
 * Connects this window to the account machine `machineKey`, so the union
 * starts reading it. A machine already connected is left alone, and a saved
 * one connects with its saved pairing: pairing again replaces the live
 * connection on that machine. Only a machine this window never saved is
 * paired. Best effort: this computer's own key, or a failure, only logs.
 */
async function connectAccountMachine(machineKey: string): Promise<void> {
  // Contract C2: a saved connection is reused, a new machine paired through the account.
  // The web client has no `machines` (its stand-in answers nothing).
  if (!isAdeAvailable(window.ade?.machines) || !isAdeAvailable(window.ade.machines.connect)) return;
  try {
    const result = await window.ade.machines.connect(machineKey);
    if (!result.ok) console.warn("[otherMachineNavigation] could not connect the machine the chat moved to", result.message);
  } catch (error) {
    console.warn("[otherMachineNavigation] could not connect the machine the chat moved to", error);
  }
}

/** This window's saved connections to the machine `machineKey`. */
async function savedTargetIdsOf(machineKey: string): Promise<Set<string>> {
  const targets = await window.ade.remoteRuntime.listTargets().catch(() => []);
  return new Set(targets.filter((target) => sameMachineKey(target.pairedMachine?.machineKey, machineKey)).map((target) => target.id));
}

/**
 * Opens the chat in Work once the machine `machineKey` lists it: after a send
 * reached that machine for the first time, or after the chat's lane moved
 * there. The chat keeps its id; only the machine that shows it changes, so
 * the old computer still listing it doesn't count.
 * `connect: false` (a lane move noticed while the person only looks) never
 * opens a connection, so a sleeping cloud computer stays asleep: its saved
 * copy lists the chat, and the person's next send reaches it. With a
 * connection opened, only the live machine's listing counts.
 */
export function followSessionToMachine(sessionId: string, machineKey: string | null, options?: { connect?: boolean }): () => void {
  return openWhenOtherMachineListsSession(sessionId, () => navigateToAppTarget({ kind: "work", sessionId }), machineKey, {
    ...options,
    onlyThatMachine: true,
  });
}

/**
 * Call `open` once another machine lists the chat. A chat that just moved
 * there is listed after the union's next read of that machine, which can be
 * well past {@link OTHER_MACHINES_LOOKUP_MS}. The union reads only connected
 * machines and saved copies, so a `machineKey` is paired and connected first
 * unless `connect` is false. With `onlyThatMachine`, only `machineKey`'s
 * listing counts (a lane move, where the old computer lists the same chat
 * id); without it any machine does (a handoff, whose new chat id exists only
 * on the destination, which may be reached by SSH or be this computer).
 * Gives up after a minute. Returns a cancel.
 */
export function openWhenOtherMachineListsSession(
  sessionId: string,
  open: () => void,
  machineKey?: string | null,
  options?: { connect?: boolean; onlyThatMachine?: boolean },
): () => void {
  let done = false;
  let unsubscribe: (() => void) | null = null;
  const key = machineKey?.trim() || null;
  const onlyOn = options?.onlyThatMachine ? key : null;
  const savedCopy = options?.connect === false;
  let targetIds: ReadonlySet<string> = new Set();
  // Connections already asked about: a new one listing the chat may be the
  // machine's, saved after the follow began (main pairs a moved lane's new
  // computer in the background).
  const asked = new Set<string>();
  let reading = false;
  // The store changes on every chat event; only a new machine list is read.
  let seen: CrossMachineLanes | undefined;
  const stop = () => {
    done = true;
    window.clearTimeout(timer);
    unsubscribe?.();
  };
  const refreshTargets = async () => {
    if (!onlyOn || reading) return;
    reading = true;
    try {
      targetIds = await savedTargetIdsOf(onlyOn);
    } finally {
      reading = false;
    }
    check(true);
  };
  const check = (force = false) => {
    if (done) return;
    const machines = rootAppStoreApi.getState().crossMachineLanesByMachineId;
    if (machines === seen && !force) return;
    seen = machines;
    if (!onlyOn) {
      if (!unionListsSession(machines, sessionId)) return;
    } else if (!machineListsSession(machines, sessionId, onlyOn, targetIds, savedCopy)) {
      const unseen = targetsListingSession(machines, sessionId).filter((id) => !asked.has(id) && !targetIds.has(id));
      if (unseen.length > 0 && !reading) {
        for (const id of unseen) asked.add(id);
        void refreshTargets();
      }
      return;
    }
    stop();
    open();
  };
  const timer = window.setTimeout(stop, FOLLOW_MOVED_CHAT_MS);
  unsubscribe = rootAppStoreApi.subscribe(() => check());
  if (onlyOn) for (const id of targetsListingSession(rootAppStoreApi.getState().crossMachineLanesByMachineId, sessionId)) asked.add(id);
  check();
  if (!done && key) {
    void (options?.connect === false ? refreshTargets() : connectAccountMachine(key).then(refreshTargets));
  }
  return stop;
}
