import {
  LANE_SHARE_PRESET_NAMES,
  laneSharePresetLabel,
  laneSharePresetRights,
  laneShareRightsForHost,
  laneShareRiskLevel,
  parseLaneShareRights,
  type LaneShareCaller,
  type LaneShareCliTyping,
  type LaneSharePresetName,
  type LaneShareRights,
  type LaneShareRiskLevel,
} from "../../../../desktop/src/shared/laneShareRights";
import type { LaneShareRightsStore } from "../../../../desktop/src/main/services/lanes/laneShareRightsStore";
import type {
  LaneShareApproveResult,
  LaneShareCreateLinkResult,
  LaneShareEvent,
  LaneShareGiverRequestView,
  LaneShareLaneSettings,
  LaneShareLinksResult,
  LaneShareLinkView,
  LaneShareRequestsResult,
} from "../../../../desktop/src/shared/types/laneShare";
import { markFeatureFound } from "../../../../desktop/src/main/services/onboarding/featureFound";
import { BRAND } from "../../../../desktop/src/shared/brand";

/**
 * The owner's share links and requests on the machine that holds the lane
 * (`linksContract.ts` in the account directory). Part of the `lane_share`
 * domain: `links`, `createLink`, `revokeLink`, `listRequests`,
 * `approveRequest`, `denyRequest`, `laneSettings`, `setLaneSettings`.
 *
 * The host stays the only authority over rights:
 *   - an approve runs here; this machine computes and stores the rights the
 *     moment the directory names the new grant (as a create does);
 *   - a one-use link's rights are stored here when the link is made, and a
 *     grant claimed through it gets exactly those (`adoptLinkRights`, on the
 *     next grant read; a grant whose link this machine never made gets none).
 *
 * Reads (`links`, `listRequests`, `laneSettings`) are open to agents; every
 * write is person-only, so no agent can let anyone in.
 */

const LINK_ID = /^lk_[0-9a-f]{32}$/;
const REQUEST_ID = /^lr_[0-9a-f]{32}$/;
/** How often the open requests are read while this machine has shares or links: a knock shows within seconds. */
export const LANE_SHARE_REQUEST_POLL_MS = 15_000;
/** How often they are read when it has no shares and no live links. */
export const LANE_SHARE_REQUEST_IDLE_POLL_MS = 10 * 60_000;
/** The first read after start: soon, so a lane's live links are known before the idle pace sets in. */
export const LANE_SHARE_REQUEST_FIRST_POLL_MS = 20_000;
/** A request older than this when first seen is not announced again (a restart). */
const ANNOUNCE_WINDOW_MS = 15 * 60_000;

type HostLinksError = (code: string, message: string) => Error;

export type LaneShareHostLinksDeps = {
  request: (method: "GET" | "POST" | "PATCH" | "PUT", path: string, body?: Record<string, unknown>) => Promise<unknown>;
  store: LaneShareRightsStore;
  getMachineKey: () => string;
  getRepoKey: () => string | null;
  ownsRepoKey: (key: unknown) => boolean;
  getProjectLabel: () => string | null;
  getLaneLabel: (laneId: string) => string | null;
  /** Throws unless the lane can be shared here (active worktree lane). */
  assertShareableLane: (laneId: string) => void;
  /** Rights as this machine enforces them, with the high-risk rule (`checkedRights`). */
  checkRights: (rights: unknown, confirmHighRisk: unknown, caller: LaneShareCaller) => { rights: LaneShareRights; risk: { level: LaneShareRiskLevel; reasons: string[] } };
  cliTyping: LaneShareCliTyping;
  /** The person's saved default privacy for a new share. */
  defaultPrivacy: () => LaneShareRights["privacy"];
  /**
   * The model a preset that starts chats (Collaborate) allows: this
   * computer's default model when usable, else its first usable one. [] when
   * none is, and the guest then cannot start chats until the owner picks one.
   */
  defaultModels?: () => Promise<string[]>;
  applyRights: (grantId: string) => void;
  refresh: () => void;
  onEvent?: (event: LaneShareEvent) => void;
  /** A new request for a lane of this machine: the phone's push and the desktop's toast. */
  notifyRequest?: (request: LaneShareGiverRequestView) => void;
  fail: HostLinksError;
  now: () => number;
  logger?: { info(event: string, fields?: Record<string, unknown>): void; warn(event: string, fields?: Record<string, unknown>): void };
};

function cleanLaneId(value: unknown, fail: HostLinksError): string {
  const laneId = typeof value === "string" ? value.trim() : "";
  if (!laneId) throw fail("invalid_args", "Choose a lane.");
  return laneId;
}

/** A read names a lane of this computer (active or archived), so a wrong id is refused rather than read as "none". */
function knownLaneId(value: unknown, store: LaneShareRightsStore, fail: HostLinksError): string {
  const laneId = cleanLaneId(value, fail);
  if (store.laneState(laneId) === "missing") {
    throw fail("not_found", "No lane with that id on this computer. Use the lane id from `daex lanes list`.");
  }
  return laneId;
}

function cleanPreset(value: unknown, fallback: LaneSharePresetName | null, fail: HostLinksError): LaneSharePresetName {
  if (value === undefined || value === null) {
    if (fallback) return fallback;
    throw fail("invalid_args", "Choose an access level.");
  }
  if (typeof value === "string" && (LANE_SHARE_PRESET_NAMES as readonly string[]).includes(value)) return value as LaneSharePresetName;
  throw fail("invalid_args", "That access level isn't one DAEX offers.");
}

function requirePerson(caller: LaneShareCaller, fail: HostLinksError): void {
  if (caller !== "person") throw fail("person_only", `Only a person in the ${BRAND.NAME} app can do this.`);
}

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

function linkOf(value: unknown): LaneShareLinkView | null {
  const record = asRecord(value);
  return typeof record.id === "string" && LINK_ID.test(record.id) ? record as unknown as LaneShareLinkView : null;
}

function requestsOf(value: unknown): LaneShareGiverRequestView[] {
  const list = asRecord(value).requests;
  return Array.isArray(list)
    ? list.filter((entry): entry is LaneShareGiverRequestView => typeof asRecord(entry).id === "string" && REQUEST_ID.test(asRecord(entry).id as string))
    : [];
}

export function createLaneShareHostLinks(deps: LaneShareHostLinksDeps) {
  const { fail } = deps;
  /** Lanes with a link or request seen this session: the request poll runs faster while any exists. */
  const knownLanes = new Set<string>();
  const announced = new Set<string>();
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  /** When the scheduled read runs (epoch ms), so a sooner one is never pushed back. */
  let pollDueAt = 0;
  /** The open request ids of the last read, so one answered elsewhere (another device, an invite) also refreshes the lists. */
  let lastOpen = new Set<string>();
  let pollInFlight: Promise<LaneShareGiverRequestView[]> | null = null;
  let stopped = false;
  /**
   * Approvals run one at a time on this computer: a second answer to the same
   * request (the phone and the desktop at once) then finds it already
   * answered before it changes any rights here.
   */
  let approvals: Promise<unknown> = Promise.resolve();

  /** Rights of a preset as this machine enforces them, with the owner's default privacy. */
  const presetRights = async (preset: LaneSharePresetName, endsAt: number | null | undefined): Promise<LaneShareRights> => {
    const base = laneSharePresetRights(preset);
    const models = base.run.startChats && base.run.models.length === 0 && deps.defaultModels
      ? await deps.defaultModels().catch((error: unknown) => {
          deps.logger?.warn("lane_share.default_models_failed", { error: error instanceof Error ? error.message : String(error) });
          return [];
        })
      : base.run.models;
    const rights: LaneShareRights = {
      ...base,
      run: { ...base.run, models: [...models] },
      privacy: deps.defaultPrivacy(),
      limits: { ...base.limits, ...(endsAt !== undefined ? { endsAt } : {}) },
    };
    return laneShareRightsForHost(rights, deps.cliTyping);
  };

  const machineKey = (): string => {
    const key = deps.getMachineKey().trim();
    if (!key) throw fail("unavailable", "This computer has no machine key yet.");
    return key;
  };

  const ownRequests = async (): Promise<LaneShareGiverRequestView[]> => {
    const body = await deps.request("GET", `/lane-shares/requests?machineKey=${encodeURIComponent(machineKey())}`);
    // A lane with a live link keeps the watch at the busy pace, also after a restart.
    const linkLaneIds = asRecord(body).linkLaneIds;
    if (Array.isArray(linkLaneIds)) {
      for (const laneId of linkLaneIds) if (typeof laneId === "string" && deps.store.laneState(laneId) !== "missing") knownLanes.add(laneId);
    }
    return requestsOf(body).filter((request) => deps.ownsRepoKey(request.repoKey));
  };

  const emit = (event: LaneShareEvent): void => {
    try {
      deps.onEvent?.(event);
    } catch {
      // A listener failure never fails the write.
    }
  };

  /**
   * Reads the open requests. Coalesced so overlapping timer/panel reads share
   * one roundtrip and cannot overwrite `lastOpen` out of order. Any change to
   * the open set (a new ask, or one answered elsewhere) tells the lists to
   * refresh; a new ask is pushed to the phone and the desktop once, unless it
   * is older than a restart's window.
   */
  const poll = (): Promise<LaneShareGiverRequestView[]> => {
    if (pollInFlight) return pollInFlight;
    const run = (async () => {
      const requests = await ownRequests();
      const fresh = requests.filter((request) => !announced.has(request.id));
      const open = new Set(requests.map((request) => request.id));
      const gone = [...lastOpen].filter((id) => !open.has(id));
      lastOpen = open;
      for (const request of requests) {
        // Another computer's wake ask (its lane's computer is asleep) is
        // announced and answered here, but does not set this computer's pace.
        if (deps.store.laneState(request.laneId) !== "missing") knownLanes.add(request.laneId);
        announced.add(request.id);
      }
      if (fresh.length || gone.length) {
        emit({
          type: "lane_share_requests_changed",
          laneId: fresh.length === 1 && !gone.length ? fresh[0]!.laneId : null,
          requestIds: [...fresh.map((request) => request.id), ...gone],
        });
      }
      const announce = fresh.filter((request) => deps.now() - request.createdAt < ANNOUNCE_WINDOW_MS);
      if (announce.length) {
        for (const request of announce) {
          try {
            deps.notifyRequest?.(request);
          } catch (error) {
            deps.logger?.warn("lane_share.request_notify_failed", { error: error instanceof Error ? error.message : String(error) });
          }
        }
      }
      return requests;
    })().finally(() => {
      if (pollInFlight === run) pollInFlight = null;
    });
    pollInFlight = run;
    return run;
  };

  const schedule = (delayMs?: number): void => {
    if (stopped) return;
    const busy = knownLanes.size > 0 || deps.store.list().length > 0;
    const delay = delayMs ?? (busy ? LANE_SHARE_REQUEST_POLL_MS : LANE_SHARE_REQUEST_IDLE_POLL_MS);
    pollDueAt = deps.now() + delay;
    pollTimer = setTimeout(() => {
      pollTimer = null;
      void poll()
        .catch((error: unknown) => {
          // Signed out, offline or a directory without links: the next tick reads again.
          deps.logger?.info("lane_share.request_poll_failed", { code: (error as { code?: unknown })?.code ?? null });
        })
        .finally(() => {
          // A fast read scheduled while this one ran stays.
          if (!pollTimer) schedule();
        });
    }, delay);
    pollTimer.unref?.();
  };

  /**
   * A lane just got a live link: the next read comes at the busy pace, not
   * after the rest of an idle wait (up to 10 minutes before the first knock showed).
   * A read already due sooner stays as it is.
   */
  const rescheduleFast = (): void => {
    if (stopped) return;
    if (pollTimer) {
      if (pollDueAt <= deps.now() + LANE_SHARE_REQUEST_POLL_MS) return;
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    schedule(LANE_SHARE_REQUEST_POLL_MS);
  };

  /** One approve (`approveRequest` queues them). */
  const approveOne = async (
    args: { requestId: unknown; rights?: unknown; preset?: unknown; endsAt?: unknown; confirmHighRisk?: unknown },
    caller: LaneShareCaller,
  ): Promise<LaneShareApproveResult> => {
    const requestId = typeof args.requestId === "string" && REQUEST_ID.test(args.requestId) ? args.requestId : null;
    if (!requestId) throw fail("invalid_args", "That request id is not valid.");
    const request = (await ownRequests()).find((entry) => entry.id === requestId);
    if (!request) throw fail("not_found", "That request was already answered, or it isn't for a lane of this computer.");
    const endsAt = args.endsAt === undefined
      ? undefined
      : args.endsAt === null ? null
        : typeof args.endsAt === "number" && Number.isSafeInteger(args.endsAt) && args.endsAt > deps.now() ? args.endsAt : false;
    if (endsAt === false) throw fail("invalid_args", "The end date must be in the future.");

    if (request.kind === "wake") {
      const body = asRecord(await deps.request("POST", `/lane-shares/requests/${requestId}/approve`, { machineKey: machineKey() }));
      lastOpen.delete(requestId);
      emit({ type: "lane_share_requests_changed", laneId: request.laneId, requestIds: [requestId] });
      return { request: { ...request, ...asRecord(body.request) } as LaneShareGiverRequestView, grantId: null, risk: null, wake: typeof body.wake === "string" ? body.wake : null };
    }

    // Another checkout of the same repo can list this request: not_found lets the caller try the one holding the lane.
    if (deps.store.laneState(request.laneId) === "missing") throw fail("not_found", "That lane isn't in this project.");
    deps.assertShareableLane(request.laneId);
    const current = request.kind === "upgrade" && request.grantId ? deps.store.get(request.grantId) : null;
    if (request.kind === "upgrade" && !current) {
      throw fail("not_found", "This computer holds no access for that guest. Change their access from Share instead.");
    }
    const asked = args.rights !== undefined && args.rights !== null
      ? parseLaneShareRights(args.rights)
      : await (async () => {
          const preset = cleanPreset(args.preset, request.wantedPreset ?? "watch", fail);
          const next = await presetRights(preset, endsAt === undefined ? current?.rights.limits.endsAt ?? null : endsAt);
          // An upgrade keeps the guest's privacy switches.
          return current ? { ...next, privacy: current.rights.privacy } : next;
        })();
    const withEnd = endsAt !== undefined ? { ...asked, limits: { ...asked.limits, endsAt } } : asked;
    const { rights, risk } = deps.checkRights(withEnd, args.confirmHighRisk, caller);

    if (request.kind === "upgrade" && current) {
      // Local first: the guest's next action already sees the new rights.
      deps.store.updateRights(current.grantId, rights);
      deps.applyRights(current.grantId);
    }
    let body: Record<string, unknown>;
    try {
      body = asRecord(await deps.request("POST", `/lane-shares/requests/${requestId}/approve`, {
        machineKey: machineKey(),
        preset: laneSharePresetLabel(rights),
        risk: risk.level,
        ...(endsAt !== undefined ? { endsAt } : {}),
      }));
    } catch (error) {
      // Not approved (answered elsewhere, expired, offline): the guest goes back to what they had.
      // Only while the rights are still the ones this approve wrote: a change
      // made in Share meanwhile stays.
      const now = request.kind === "upgrade" && current ? deps.store.get(current.grantId) : null;
      if (current && now && JSON.stringify(now.rights) === JSON.stringify(rights)) {
        deps.store.updateRights(current.grantId, current.rights);
        deps.applyRights(current.grantId);
        deps.logger?.warn("lane_share.upgrade_rolled_back", { code: (error as { code?: unknown })?.code ?? null });
      }
      throw error;
    }
    const grant = asRecord(body.grant);
    const grantId = typeof grant.id === "string" ? grant.id : null;
    if (request.kind === "join") {
      if (!grantId) throw fail("unavailable", "The account directory answer could not be read.");
      deps.store.put({ grantId, laneId: request.laneId, receiverEmail: request.requesterEmail, rights, createdBy: "person" });
      deps.applyRights(grantId);
    }
    deps.logger?.info("lane_share.request_approved", { kind: request.kind, risk: risk.level });
    deps.refresh();
    lastOpen.delete(requestId);
    emit({ type: "lane_share_changed", grantId, laneId: request.laneId });
    emit({ type: "lane_share_requests_changed", laneId: request.laneId, requestIds: [requestId] });
    return { request: { ...request, ...asRecord(body.request) } as LaneShareGiverRequestView, grantId, risk, wake: null };
  };

  const startRequestWatch = (): void => {
    if (pollTimer || stopped) return;
    schedule(LANE_SHARE_REQUEST_FIRST_POLL_MS);
  };

  return {
    /** Starts the request watch (phone push and desktop toast). Idempotent. */
    startRequestWatch,

    stopRequestWatch(): void {
      stopped = true;
      if (pollTimer) clearTimeout(pollTimer);
      pollTimer = null;
    },

    /**
     * After each good grant read: a grant claimed through a one-use link this
     * machine made gets that link's rights, once.
     */
    adoptLinkGrants(grants: ReadonlyArray<{ id: string; laneId: string; state: string; linkId?: string | null }>): void {
      for (const grant of grants) {
        if (grant.state !== "active" || !grant.linkId) continue;
        const record = deps.store.adoptLinkRights({ linkId: grant.linkId, grantId: grant.id, laneId: grant.laneId });
        if (!record) continue;
        deps.logger?.info("lane_share.link_rights_adopted", { grantId: grant.id });
        deps.applyRights(grant.id);
        emit({ type: "lane_share_changed", grantId: grant.id, laneId: grant.laneId });
      }
    },

    /** The lane's knock link and live one-use links. */
    async links(args: { laneId: unknown }): Promise<LaneShareLinksResult> {
      const laneId = knownLaneId(args.laneId, deps.store, fail);
      const body = asRecord(await deps.request("GET", `/lane-shares/links?laneId=${encodeURIComponent(laneId)}`));
      const once = Array.isArray(body.once) ? body.once.map(linkOf).filter((link): link is LaneShareLinkView => Boolean(link)) : [];
      const knock = linkOf(body.knock);
      if (knock || once.length) {
        knownLanes.add(laneId);
        rescheduleFast();
      }
      return { knock, once };
    },

    /**
     * A knock link (made once per lane; `reset` replaces it) or a one-use
     * link. A one-use link's rights are stored here first thing after the
     * directory names it.
     */
    async createLink(
      args: { laneId: unknown; kind: unknown; preset?: unknown; endsAt?: unknown; reset?: unknown },
      caller: LaneShareCaller,
    ): Promise<LaneShareCreateLinkResult> {
      requirePerson(caller, fail);
      const laneId = cleanLaneId(args.laneId, fail);
      const kind = args.kind === "once" ? "once" : args.kind === "knock" ? "knock" : null;
      if (!kind) throw fail("invalid_args", "Choose a link kind.");
      deps.assertShareableLane(laneId);
      const preset = cleanPreset(args.preset, "watch", fail);
      const endsAt = args.endsAt === undefined || args.endsAt === null
        ? null
        : typeof args.endsAt === "number" && Number.isSafeInteger(args.endsAt) && args.endsAt > deps.now() ? args.endsAt : undefined;
      if (endsAt === undefined) throw fail("invalid_args", "The end date must be in the future.");
      const repoKey = deps.getRepoKey();
      if (!repoKey) throw fail("no_repo_key", "This project can't be shared: it needs a Git remote.");
      const rights = await presetRights(preset, endsAt);
      const risk = laneShareRiskLevel(rights);
      const body = asRecord(await deps.request("POST", "/lane-shares/links", {
        kind,
        repoKey,
        machineKey: machineKey(),
        laneId,
        projectLabel: deps.getProjectLabel(),
        laneLabel: deps.getLaneLabel(laneId),
        preset: laneSharePresetLabel(rights),
        risk: risk.level,
        ...(kind === "once" ? { endsAt } : {}),
        ...(args.reset === true ? { reset: true } : {}),
      }));
      const link = linkOf(body.link);
      const url = typeof body.url === "string" ? body.url : null;
      if (!link || !url) throw fail("unavailable", "The account directory answer could not be read.");
      if (kind === "once") deps.store.putLinkRights({ linkId: link.id, laneId, rights });
      knownLanes.add(laneId);
      deps.logger?.info("lane_share.link_created", { kind, reset: args.reset === true });
      markFeatureFound("share-lane");
      rescheduleFast();
      return { link, url };
    },

    async revokeLink(args: { linkId: unknown }, caller: LaneShareCaller): Promise<{ link: LaneShareLinkView | null }> {
      requirePerson(caller, fail);
      const linkId = typeof args.linkId === "string" && LINK_ID.test(args.linkId) ? args.linkId : null;
      if (!linkId) throw fail("invalid_args", "That link id is not valid.");
      // The directory first: a failed revoke leaves the link claimable, and
      // its claim still finds the rights here. A link already claimed keeps
      // them too, for the grant it made (`adoptLinkRights`).
      const body = asRecord(await deps.request("POST", `/lane-shares/links/${encodeURIComponent(linkId)}/revoke`));
      const link = linkOf(body.link);
      if (!link?.claimedAt) deps.store.deleteLinkRights(linkId);
      return { link };
    },

    /** Open requests for this computer's lanes, or for one lane (`laneId`). */
    async listRequests(args: { laneId?: unknown } = {}): Promise<LaneShareRequestsResult> {
      const laneId = args.laneId === undefined || args.laneId === null ? null : knownLaneId(args.laneId, deps.store, fail);
      const requests = await poll();
      return { requests: laneId ? requests.filter((request) => request.laneId === laneId) : requests };
    },

    /**
     * Approve a request. A join stores the rights (given, or the asked
     * preset's) for the new grant; an upgrade changes the guest's rights here
     * first (and back again when the directory refuses), then the
     * directory's label; a wake asks the cloud to wake the lane's computer.
     * Its lane is often on another computer of the owner (the one asleep):
     * the directory lists wake asks to every one of them, and any may answer.
     */
    async approveRequest(
      args: { requestId: unknown; rights?: unknown; preset?: unknown; endsAt?: unknown; confirmHighRisk?: unknown },
      caller: LaneShareCaller,
    ): Promise<LaneShareApproveResult> {
      requirePerson(caller, fail);
      const run = approvals.then(() => approveOne(args, caller), () => approveOne(args, caller));
      approvals = run.catch(() => undefined);
      return run;
    },

    async denyRequest(args: { requestId: unknown }, caller: LaneShareCaller): Promise<{ requestId: string }> {
      requirePerson(caller, fail);
      const requestId = typeof args.requestId === "string" && REQUEST_ID.test(args.requestId) ? args.requestId : null;
      if (!requestId) throw fail("invalid_args", "That request id is not valid.");
      await deps.request("POST", `/lane-shares/requests/${requestId}/deny`);
      lastOpen.delete(requestId);
      emit({ type: "lane_share_requests_changed", laneId: null, requestIds: [requestId] });
      return { requestId };
    },

    async laneSettings(args: { laneId: unknown }): Promise<LaneShareLaneSettings> {
      const laneId = knownLaneId(args.laneId, deps.store, fail);
      return asRecord(await deps.request("GET", `/lane-shares/lanes/${encodeURIComponent(laneId)}/settings`)) as unknown as LaneShareLaneSettings;
    },

    async setLaneSettings(args: { laneId: unknown; guestWake: unknown; guestWakeMinutes?: unknown }, caller: LaneShareCaller): Promise<LaneShareLaneSettings> {
      requirePerson(caller, fail);
      const laneId = knownLaneId(args.laneId, deps.store, fail);
      if (typeof args.guestWake !== "boolean") throw fail("invalid_args", "Say whether guests may wake the computer.");
      const minutes = args.guestWakeMinutes === undefined ? undefined : Number(args.guestWakeMinutes);
      if (minutes !== undefined && (!Number.isSafeInteger(minutes) || minutes < 15 || minutes > 720)) {
        throw fail("invalid_args", "Pick between 15 minutes and 12 hours.");
      }
      const body = await deps.request("PUT", `/lane-shares/lanes/${encodeURIComponent(laneId)}/settings`, {
        guestWake: args.guestWake,
        ...(minutes !== undefined ? { guestWakeMinutes: minutes } : {}),
      });
      emit({ type: "lane_share_changed", grantId: null, laneId });
      return asRecord(body) as unknown as LaneShareLaneSettings;
    },
  };
}
