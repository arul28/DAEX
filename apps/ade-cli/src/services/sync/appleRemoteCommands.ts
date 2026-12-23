import type { SyncRemoteCommandAction, SyncRemoteCommandPolicy } from "../../../../desktop/src/shared/types/sync";
import { expoPreviewId, isAppleLaneDeviceOrigin, newestExpoServer, type AppleLaneDeviceOrigin } from "../../../../desktop/src/shared/types/iosSimulator";
import { isAllowedAdeAction } from "../../../../desktop/src/main/services/adeActions/actionPolicy";
import { externalChatContext } from "../../../../desktop/src/main/services/chat/externalChats";
import { markFeatureFound } from "../../../../desktop/src/main/services/onboarding/featureFound";
import {
  parseForeignCallerSessionId,
  remoteAgentHolderLabel,
} from "../../../../desktop/src/shared/runtimeClientNames";
import {
  clampAppleMaxLongEdge,
  parseApplePreferredCodec,
} from "../../../../desktop/src/shared/appleDeviceSettings";
import { getSharedExpoMetroTunnelHost } from "./expoMetroTunnelHost";

/**
 * `apple.*` remote commands — the Apple device environment, as a phone or a
 * hosted web tab reaches it.
 *
 * The rules this file encodes, rather than the plumbing:
 *
 * - **Ownership is checked here, not in the service.** `tap`/`type`/`drag` on
 *   the service are unguarded by design: an agent's own tool call is already
 *   scoped to its chat. A remote viewer is not, so a web client driving a lane
 *   another chat claimed must be refused with the ordinary cooperative error
 *   rather than silently stealing the device.
 * - **Input is a person's.** `apple.input` is `controllerAllowed` and not
 *   `viewerAllowed`: the owner's phone and a hosted web tab are interactive
 *   controllers and may drive a device nobody claimed; a desktop pairing may
 *   not. Every gesture here comes from someone looking at the screen, so it is
 *   stamped `source: "user"` and never starts an agent's auto-recording.
 * - **A stream ticket is a viewer's, control of its socket is not.** Touch and
 *   hinge messages may come over the video socket, past this file. The relay
 *   takes them only while `apple.controlGrant` holds for that viewer, and that
 *   command passes the same checks as `apple.input`: controller only, the claim,
 *   and the lane's own device. The relay checks the last two again per message.
 * - **Status carries no secret.** The stream address and token exist only
 *   inside `apple.streamTicket`, which mints a fresh single-use pair per
 *   viewer. `apple.status` is polled into transcripts and must stay printable.
 */

/** The slice of the simulator service these commands need. */
export type AppleDeviceRemoteService = {
  getStatus(args: { laneId?: string | null }): Promise<unknown>;
  /** The claiming chat, from memory: the guard reads it on every gesture. */
  getControlOwner(args: { laneId?: string | null }): string | null;
  /** The lane's own device (its claim), never a fallback to another booted one. */
  getClaimedDevice(args: { laneId?: string | null }): string | null;
  startStream(args: {
    laneId?: string | null;
    chatSessionId?: string | null;
    bitrateKbps?: number | null;
    profile?: "local" | "remote" | null;
    preferredCodec?: "h264" | "hevc" | null;
    maxLongEdge?: number | null;
  }): Promise<unknown>;
  /** Whether the lane's shared capture runs now. Absent from runtimes that predate it. */
  getStreamStatus?(args: { laneId?: string | null }): { running: boolean };
  stopStream(args: { laneId?: string | null }): Promise<unknown>;
  tap(args: {
    deviceUdid?: string | null;
    laneId?: string | null;
    chatSessionId?: string | null;
    x: number;
    y: number;
    source?: "user" | "agent";
  }): Promise<unknown>;
  typeText(args: {
    deviceUdid?: string | null;
    laneId?: string | null;
    chatSessionId?: string | null;
    text: string;
    source?: "user" | "agent";
  }): Promise<unknown>;
  /** A press held at one point. Absent from runtimes that predate it. */
  longPress?(args: {
    deviceUdid?: string | null;
    laneId?: string | null;
    chatSessionId?: string | null;
    x: number;
    y: number;
    durationMs?: number | null;
    source?: "user" | "agent";
  }): Promise<unknown>;
  /** A live finger's phase. Absent from runtimes that predate live touch. */
  touch?(args: {
    laneId?: string | null;
    deviceUdid?: string | null;
    chatSessionId?: string | null;
    source?: "user" | "agent";
    phase: "begin" | "move" | "end";
    x: number;
    y: number;
    second?: { x: number; y: number };
  }): Promise<unknown>;
  drag(args: {
    deviceUdid?: string | null;
    laneId?: string | null;
    chatSessionId?: string | null;
    source?: "user" | "agent";
    startX: number;
    startY: number;
    endX: number;
    endY: number;
    durationMs?: number | null;
  }): Promise<unknown>;
  scroll(args: {
    deviceUdid?: string | null;
    laneId?: string | null;
    chatSessionId?: string | null;
    source?: "user" | "agent";
    direction: string;
    amount?: number | null;
    anchorX?: number | null;
    anchorY?: number | null;
  }): Promise<unknown>;
  tapElement(args: {
    laneId?: string | null;
    deviceUdid?: string | null;
    chatSessionId?: string | null;
    ref?: string;
    label?: string;
    noRecord?: boolean | null;
  }): Promise<unknown>;
  openUrl(args: {
    deviceUdid?: string | null;
    laneId?: string | null;
    chatSessionId?: string | null;
    url: string;
    source?: "user" | "agent";
  }): Promise<unknown>;
  deviceCreate(args: { laneId: string; from?: string | null; runtime?: string | null; deviceType?: string | null; name?: string | null }): Promise<unknown>;
  deviceAttach(args: { laneId: string; simulator: string }): Promise<unknown>;
  deviceList(args: { laneId?: string | null; installed?: boolean; disk?: boolean; runtimes?: boolean }): Promise<unknown>;
  recordStart(args: { laneId?: string | null; chatSessionId?: string | null; label?: string | null }): Promise<unknown>;
  recordStop(args: { laneId?: string | null; chatSessionId?: string | null; keep?: boolean }): Promise<unknown>;
  recordList(args: { laneId?: string | null }): Promise<unknown>;
  /** The lane's running Metro servers (no link). Absent from runtimes that predate the phone request. */
  expoPreviewStatus?(args: { laneId?: string | null }): Promise<{ servers: RunningExpoServer[] }>;
  /** Publishes the lane's running preview for the person's phone; the result never carries the link. */
  expoSendToPhone?(args: { laneId: string; previewId?: string | null }): Promise<unknown>;
} & Record<string, unknown>;

type RunningExpoServer = { projectDir: string; startedAt: string; pid: number; port: number };

/** The slice of `appleStreamRelay` these commands need. */
export type AppleStreamTicketIssuer = {
  issue(args: {
    laneId: string;
    codec?: string | null;
    preferredCodec?: "h264" | "hevc" | null;
    maxLongEdge?: number | null;
    width?: number | null;
    height?: number | null;
    pointWidth?: number | null;
    pointHeight?: number | null;
    /** The asking device, as the host knows it. Never from the payload. */
    peerId?: string | null;
    /** The encoder this ticket's own `startStream` brought up. */
    startedProfile?: "local" | "remote" | null;
  }): {
    url: string | null;
    path: string;
    token: string;
    ticket: string;
    codec: string | null;
    width: number | null;
    height: number | null;
    pointWidth: number | null;
    pointHeight: number | null;
    viewerId?: string;
    expiresAt: string;
  };
  /** Effective remote codec for this lane, avoiding HEVC stomp when H.264 viewers are attached. */
  resolveRemoteCodec?(laneId: string, requestedCodec?: "h264" | "hevc" | null): "h264" | "hevc";
  /** Live input on the stream socket. Absent from relays that predate it. */
  liveInputAvailable?(): boolean;
  controlAllowed?(args: { laneId: string; deviceUdid: string; chatSessionId: string | null }): boolean;
  grantControl?(args: {
    viewerId: string;
    laneId: string;
    deviceUdid: string;
    chatSessionId?: string | null;
    peerId?: string | null;
  }): { ok: true; expiresInMs: number };
  revokeControl?(args: { viewerId: string; laneId: string; peerId?: string | null }): { ok: true; expiresInMs: number };
};

export const APPLE_OWNED_BY_OTHER_SESSION_CODE = "APPLE_OWNED_BY_OTHER_SESSION" as const;
export const APPLE_NO_LANE_DEVICE_CODE = "APPLE_NO_LANE_DEVICE" as const;

/**
 * `apple.invoke` methods that put input on the screen. Like `apple.input`,
 * they drive only the lane's own device.
 */
const APPLE_INVOKE_INPUT_METHODS: ReadonlySet<string> = new Set([
  "tap",
  "longPress",
  "typeText",
  "drag",
  "swipe",
  "scroll",
  "pressButton",
  "rotate",
  // A phone mirroring its own hinge folds the lane's device, never another.
  "setPosture",
  "selectPoint",
  "tapElement",
  "fillElement",
  "openUrl",
]);

export class AppleOwnedByOtherSessionError extends Error {
  readonly code = APPLE_OWNED_BY_OTHER_SESSION_CODE;
  readonly currentChatSessionId: string | null;

  constructor(owner: string | null) {
    super(
      `${APPLE_OWNED_BY_OTHER_SESSION_CODE}: the device is owned by chat session ${owner ?? "unknown"}. Watch it instead, or take it over from the owning chat.`,
    );
    this.name = "AppleOwnedByOtherSessionError";
    this.currentChatSessionId = owner;
  }
}

/** The per-lane snapshot the phone and the web client render. */
export type AppleStatusPayload = {
  laneId: string;
  unavailable: string | null;
  device: {
    udid: string;
    name: string;
    modelName?: string | null;
    family: "iphone" | "ipad" | "watch";
    runtime: string | null;
    origin: AppleLaneDeviceOrigin | null;
    state: string | null;
  } | null;
  app: { bundleId: string | null; name: string | null; state: string | null } | null;
  stream: {
    running: boolean;
    codec: string | null;
    width: number | null;
    height: number | null;
    bitrateKbps: number | null;
    fps: number | null;
    lastError: string | null;
  };
  recording: { active: boolean; id: string | null; startedAt: string | null; mode: "auto" | "manual" | null } | null;
  /**
   * The device this lane itself holds, or null.
   *
   * `device` can be the host's fallback (any booted simulator) when the lane
   * holds none. The phone's simulator chip shows only when this names the same
   * udid, so it never offers another lane's device as this lane's.
   */
  laneDevice: { udid: string } | null;
  /**
   * The claiming chat.
   *
   * `chatTitle` is resolved by the host, not by the viewer: a phone enters the
   * tools sheet with a laneId and no chat roster, so without this the ownership
   * ribbon can only say "some chat in this lane". Null when the lookup fails or
   * the chat has no title yet — never a fabricated name.
   */
  owner: { chatSessionId: string | null; chatTitle: string | null } | null;
  /**
   * The service's own status, for a caller that renders the desktop column.
   *
   * Only when the caller asks (`full: true`): the raw status carries the whole
   * installed-simulator list, which the phone would pay for on cellular and
   * never read.
   */
  /**
   * Printable, secret-free Expo preview availability on this lane (actual URLs
   * come from controller-only `apple.previewLink`). `active`: the phone link is
   * published. `running`: a preview runs here, so the phone can ask for its
   * link (`apple.sendPreviewToPhone`) — older phones read only `active`.
   */
  expoPreview?: {
    active: boolean;
    running?: boolean;
    /** The running preview (`expoPreviewId`), which the phone names when it asks for it. */
    previewId?: string | null;
    sdkMajor: number | null;
    projectName: string | null;
    compatibleWithAppStoreExpoGo: boolean | null;
    mismatchReason: string | null;
  } | null;
  /** Printable, secret-free AppDrop share availability on this lane (actual URL comes from controller-only `apple.previewLink`). */
  appDropShare?: {
    available: boolean;
    appName: string | null;
    version: string | null;
    updatedAt: string;
  } | null;
  raw?: unknown;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function requireString(value: unknown, message: string): string {
  const trimmed = asString(value);
  if (!trimmed) throw new Error(message);
  return trimmed;
}

function requireFiniteNumber(value: unknown, field: string): number {
  const parsed = asNumber(value);
  if (parsed === null) throw new Error(`apple.input requires a finite ${field}.`);
  return parsed;
}

/** Turn a CoreSimulator deviceTypeIdentifier (`...SimDeviceType.iPhone-Duo`) into a concise label (`iPhone Duo`). */
function appleModelNameFromDeviceType(deviceType: string | null): string | null {
  if (!deviceType) return null;
  const tail = deviceType.includes("SimDeviceType.")
    ? deviceType.slice(deviceType.lastIndexOf("SimDeviceType.") + "SimDeviceType.".length)
    : deviceType;
  const cleaned = tail.replace(/-/g, " ").replace(/\s+/g, " ").trim();
  return cleaned || null;
}

/** iPad/Watch are named in the device type; everything else reads as iPhone. */
export function appleDeviceFamily(name: string | null): "iphone" | "ipad" | "watch" {
  const lower = (name ?? "").toLowerCase();
  if (lower.includes("ipad")) return "ipad";
  if (lower.includes("watch")) return "watch";
  return "iphone";
}

/**
 * Flatten `IosSimulatorStatus` into the wire shape.
 *
 * Deliberately a projection rather than a pass-through: the service's status
 * carries tool availability, preview capability, and a device list that a
 * viewer has no use for, and the phone parses this on a cellular link.
 */
export function buildAppleStatusPayload(
  laneId: string,
  status: unknown,
  /** The lane's newest running Expo preview, when one runs. */
  runningExpo: RunningExpoServer | null = null,
): AppleStatusPayload {
  const source = isRecord(status) ? status : {};
  const activeDevice = isRecord(source.activeDevice) ? source.activeDevice : null;
  const laneDevice = isRecord(source.laneDevice) ? source.laneDevice : null;
  const activeSession = isRecord(source.activeSession) ? source.activeSession : null;
  const deviceSession = isRecord(source.deviceSession) ? source.deviceSession : null;
  const stream = isRecord(source.stream) ? source.stream : {};
  const recording = isRecord(source.recording) ? source.recording : null;
  const udid = asString(activeDevice?.udid)
    ?? asString(laneDevice?.udid)
    ?? asString(activeSession?.deviceUdid)
    ?? asString(deviceSession?.deviceUdid);
  const name = asString(activeDevice?.name) ?? asString(laneDevice?.name);
  const modelName = appleModelNameFromDeviceType(
    asString(activeDevice?.deviceTypeIdentifier) ?? asString(laneDevice?.deviceType),
  );
  const origin = asString(laneDevice?.origin);
  // A chat can hold the device through either an app session or a bare device
  // session (`open-device`); an owner that only read `activeSession` reported a
  // device-session claim as unclaimed, which let any remote caller drive it.
  const ownerSessionId = asString(activeSession?.chatSessionId) ?? asString(deviceSession?.chatSessionId);
  const laneUdid = asString(laneDevice?.udid);
  return {
    laneId,
    unavailable: source.supported === false
      ? "This machine cannot run Apple simulators."
      : null,
    device: udid
      ? {
        udid,
        name: name ?? udid,
        ...(modelName ? { modelName } : {}),
        family: appleDeviceFamily(asString(laneDevice?.family) ?? modelName ?? name),
        runtime: asString(activeDevice?.runtime) ?? asString(laneDevice?.runtime),
        origin: isAppleLaneDeviceOrigin(origin) ? origin : null,
        state: asString(activeDevice?.state),
      }
      : null,
    app: activeSession
      ? {
        bundleId: asString(activeSession.bundleId),
        name: asString(activeSession.appName) ?? asString(activeSession.bundleId),
        state: asString(activeSession.state),
      }
      : null,
    stream: {
      running: stream.running === true,
      codec: asString(stream.codec),
      width: asNumber(stream.width),
      height: asNumber(stream.height),
      bitrateKbps: asNumber(stream.bitrateKbps),
      fps: asNumber(stream.fps),
      lastError: asString(stream.lastError),
    },
    recording: recording
      ? {
        active: recording.endedAt == null,
        id: asString(recording.id),
        startedAt: asString(recording.startedAt),
        mode: recording.mode === "manual" ? "manual" : recording.mode === "auto" ? "auto" : null,
      }
      : null,
    laneDevice: laneUdid ? { udid: laneUdid } : null,
    owner: ownerSessionId
      ? { chatSessionId: ownerSessionId, chatTitle: null }
      : null,
    expoPreview: expoPreviewAvailability(laneId, runningExpo),
    appDropShare: getSharedExpoMetroTunnelHost().getLaneAppDropShareStatus(laneId),
  };
}

/**
 * The phone link when it is published; else, with a preview running, enough
 * for the phone to offer "Open on this iPhone" (the SDK fit is checked when the
 * person asks, so a poll never reads package.json or the network).
 */
function expoPreviewAvailability(laneId: string, running: RunningExpoServer | null): AppleStatusPayload["expoPreview"] {
  const previewId = running ? expoPreviewId(running) : null;
  const host = getSharedExpoMetroTunnelHost();
  const published = host.getLanePreviewStatus(laneId);
  // A link still live for an older Metro is not this preview's: the phone
  // asks for the newest one rather than opening the old app.
  const target = published && running ? host.getLaneTunnelTarget(laneId) : null;
  const linkIsNewest = !running || (target !== null && target.port === running.port && (target.metroPid === null || target.metroPid === running.pid));
  if (published && linkIsNewest) return { ...published, running: running !== null, previewId };
  if (!running) return null;
  const projectName = running.projectDir.split(/[\\/]/).filter(Boolean).pop() ?? null;
  return { active: false, running: true, previewId, sdkMajor: null, projectName, compatibleWithAppStoreExpoGo: null, mismatchReason: null };
}

/** The lane's most recently started Metro; null when none runs or the runtime cannot say. */
async function newestRunningExpo(service: AppleDeviceRemoteService, laneId: string): Promise<RunningExpoServer | null> {
  if (typeof service.expoPreviewStatus !== "function") return null;
  try {
    return newestExpoServer((await service.expoPreviewStatus({ laneId })).servers);
  } catch {
    return null;
  }
}

/**
 * The cooperative guard, applied to a remote caller.
 *
 * An unclaimed device is drivable by anyone — that is what makes a web tab
 * useful before any chat has touched the lane. A claimed one answers only to
 * the chat that claimed it, and an anonymous remote caller is refused rather
 * than treated as the owner.
 */
export function assertAppleInputAllowed(
  owner: string | null,
  chatSessionId: string | null,
): void {
  if (!owner) return;
  if (chatSessionId && chatSessionId === owner) return;
  throw new AppleOwnedByOtherSessionError(owner);
}

/**
 * Methods a watcher may call on a device another chat owns.
 *
 * Everything else routed through `apple.invoke` goes through the cooperative
 * guard — including the ones that only *look* passive, like `startStream`,
 * which changes the encoder settings for every viewer.
 */
/**
 * Mutations that belong to the Mac, not a lane: Settings' cleanups. Each is
 * the person's (user-only at the policy, `confirmedByUser` where it deletes)
 * and guards itself (a lane's simulator is refused), so it needs no lane and
 * takes no device lock.
 */
const APPLE_MACHINE_MUTATIONS: ReadonlySet<string> = new Set([
  "derivedDataDelete",
  "deviceDeleteInstalled",
  "deviceCleanup",
  "runtimeDelete",
  "runtimePrune",
  "xcodeRunFirstLaunch",
]);

const APPLE_UNGUARDED_METHODS: ReadonlySet<string> = new Set([
  // Machine-wide reads: the Mac's simulator runtimes and Xcode's Duo model
  // belong to no lane.
  "runtimeList",
  "derivedDataList",
  "getDuoModel",
  "getStatus",
  "listDevices",
  "listPhysicalDevices",
  "expoCheckPhysicalCompat",
  "expoPreviewStatus",
  "shareCrashes",
  "listLaunchTargets",
  "getStreamStatus",
  "getDeviceSession",
  "getDeviceSettings",
  "getAppState",
  "getForegroundApp",
  "getEventLog",
  "getInspectorSnapshot",
  "getScreenSnapshot",
  "screenshot",
  "deviceList",
  "recordList",
  "findElement",
  "assertVisible",
  "resolvePreviewMatch",
  "listPreviewTargets",
  "getPreviewCapability",
]);

/** What the host knows about the asker, which a payload could only claim. */
export type AppleRemoteCommandContext = { peerId?: string | null };

export type AppleRemoteCommandHandler = (
  payload: Record<string, unknown>,
  context?: AppleRemoteCommandContext,
) => Promise<unknown>;

export type AppleRemoteCommandEntry = {
  action: SyncRemoteCommandAction;
  policy: SyncRemoteCommandPolicy;
  handler: AppleRemoteCommandHandler;
};

export function createAppleRemoteCommandHandlers(deps: {
  service: AppleDeviceRemoteService;
  streamRelay: AppleStreamTicketIssuer | null;
  /** `apple.remoteBitrateKbpsCap`, read at ticket time so a settings change lands. */
  remoteBitrateKbpsCap?: () => number | null;
  /** Names the claiming chat for the ownership ribbon. Optional and failure-safe. */
  resolveChatTitle?: (chatSessionId: string) => Promise<string | null>;
}): AppleRemoteCommandEntry[] {
  const { service, streamRelay } = deps;

  /**
   * Decorate the owner with a readable name.
   *
   * Never allowed to fail the status read: a chat lookup that throws during a
   * runtime restart must cost the ribbon its name, not the phone its whole
   * device card.
   *
   * Normalised through `asString` like every other string in this projection,
   * so a whitespace-only title arrives as null rather than as a name each
   * client has to re-trim. An untitled claim is the NORMAL state for the first
   * seconds of every chat — titles are written asynchronously — so the null
   * branch is the one that ships, and it has to mean the same thing on every
   * surface.
   */
  const withOwnerTitle = async (status: AppleStatusPayload): Promise<AppleStatusPayload> => {
    const chatSessionId = status.owner?.chatSessionId;
    if (!chatSessionId) return status;
    // An agent on another machine holds it (`ade apple … --machine`): there is
    // no chat here to name, so name the machine it is driving from.
    if (parseForeignCallerSessionId(chatSessionId)) {
      const chatTitle = remoteAgentHolderLabel(externalChatContext(chatSessionId)?.machineName);
      return { ...status, owner: { chatSessionId, chatTitle } };
    }
    if (!deps.resolveChatTitle) return status;
    try {
      const chatTitle = asString(await deps.resolveChatTitle(chatSessionId));
      return { ...status, owner: { chatSessionId, chatTitle } };
    } catch {
      return status;
    }
  };

  const laneOf = (payload: Record<string, unknown>, action: string): string =>
    requireString(payload.laneId, `${action} requires laneId.`);

  const guarded = (
    payload: Record<string, unknown>,
    action: string,
  ): { laneId: string; chatSessionId: string | null } => {
    const laneId = laneOf(payload, action);
    const chatSessionId = asString(payload.chatSessionId);
    // From memory, not a status read: this runs once per remote tap.
    assertAppleInputAllowed(asString(service.getControlOwner({ laneId })), chatSessionId);
    return { laneId, chatSessionId };
  };

  /**
   * The device remote input may touch: the lane's own, named explicitly so
   * the service never falls back to "the first booted iPhone", which can be
   * another lane's screen. A lane with no device gets no input.
   */
  const laneDeviceFor = (laneId: string): string => {
    const deviceUdid = asString(service.getClaimedDevice({ laneId }));
    if (!deviceUdid) {
      throw Object.assign(
        new Error(`${APPLE_NO_LANE_DEVICE_CODE}: this lane has no simulator of its own, so remote input has nothing to drive.`),
        { code: APPLE_NO_LANE_DEVICE_CODE },
      );
    }
    return deviceUdid;
  };

  return [
    {
      action: "apple.status" as SyncRemoteCommandAction,
      policy: { viewerAllowed: true },
      handler: async (payload) => {
        const laneId = laneOf(payload, "apple.status");
        const [raw, runningExpo] = await Promise.all([service.getStatus({ laneId }), newestRunningExpo(service, laneId)]);
        const status = await withOwnerTitle(buildAppleStatusPayload(laneId, raw, runningExpo));
        return payload.full === true ? { ...status, raw } : status;
      },
    },
    {
      // Controller-only: returns bearer-bearing ephemeral Expo Metro preview
      // URLs and private AppDrop install links when the phone user taps Open.
      action: "apple.previewLink" as SyncRemoteCommandAction,
      policy: { viewerAllowed: false, controllerAllowed: true },
      handler: async (payload) => {
        const laneId = laneOf(payload, "apple.previewLink");
        return getSharedExpoMetroTunnelHost().getLanePreviewLinks(laneId);
      },
    },
    {
      // The person tapped "Open on this iPhone": publish the lane's running
      // preview for their phone. Controller-only and never queued (a tap
      // replayed later would publish a link nobody is waiting for). No device
      // lock: it touches no simulator, so an agent driving one does not block
      // it. The result never carries the link; the phone fetches it through
      // `apple.previewLink` as it opens Expo Go.
      action: "apple.sendPreviewToPhone" as SyncRemoteCommandAction,
      policy: { viewerAllowed: false, controllerAllowed: true, queueable: false },
      handler: async (payload) => {
        const laneId = laneOf(payload, "apple.sendPreviewToPhone");
        if (typeof service.expoSendToPhone !== "function") {
          throw new Error("Opening a preview on your phone needs a newer version on the computer.");
        }
        return service.expoSendToPhone({ laneId, previewId: asString(payload.previewId) });
      },
    },
    {
      action: "apple.streamTicket" as SyncRemoteCommandAction,
      policy: { viewerAllowed: true },
      handler: async (payload, context) => {
        const laneId = laneOf(payload, "apple.streamTicket");
        if (!streamRelay) {
          throw new Error("The Apple device stream relay is not available in this runtime.");
        }
        // A remote viewer always gets the capped encode. Starting the capture
        // here rather than on attach means the ticket can carry the real
        // geometry, so the viewer sizes its canvas before the first frame.
        // No `boot`: a phone or web tab opening the viewer is WATCHING, and
        // watching never powers the Mac's simulator on. A device that is off
        // rejects with `APPLE_DEVICE_OFF`, which the viewer shows as
        // "{name} is off on your Mac."
        const preferredCodec = parseApplePreferredCodec(payload.preferredCodec);
        const effectiveCodec = streamRelay.resolveRemoteCodec?.(laneId, preferredCodec)
          ?? (preferredCodec ?? "h264");
        const maxLongEdge = clampAppleMaxLongEdge(payload.maxLongEdge);
        // Unknown reads as running: the relay then never stops a capture that
        // somebody else may have started.
        const wasRunning = service.getStreamStatus?.({ laneId }).running ?? true;
        const started = await service.startStream({
          laneId,
          chatSessionId: asString(payload.chatSessionId),
          bitrateKbps: deps.remoteBitrateKbpsCap?.() ?? null,
          profile: "remote",
          preferredCodec: effectiveCodec,
          ...(maxLongEdge != null ? { maxLongEdge } : {}),
        });
        const transport = isRecord(started) && isRecord(started.transport) ? started.transport : {};
        const startedProfile = isRecord(started) && started.profile === "remote"
          ? "remote"
          : wasRunning ? null : "local";
        const ticket = streamRelay.issue({
          laneId,
          codec: asString(transport.codec),
          preferredCodec: preferredCodec ?? "h264",
          ...(maxLongEdge != null ? { maxLongEdge } : {}),
          width: asNumber(transport.width),
          height: asNumber(transport.height),
          // Points per pixel is what turns a touch on the picture into a tap.
          pointWidth: asNumber(transport.pointWidth),
          pointHeight: asNumber(transport.pointHeight),
          peerId: context?.peerId ?? null,
          startedProfile,
        });
        // Says the viewer may send a live finger (`apple.input` kind `touch`)
        // rather than a tap or a drag replayed once the finger lifts.
        markFeatureFound("simulator-on-phone");
        return {
          ...ticket,
          liveTouch: typeof service.touch === "function",
          multiTouch: typeof service.touch === "function",
          // Says the socket can take touch and hinge messages, not that this
          // viewer may send them: that needs `apple.controlGrant`.
          liveInput: Boolean(ticket.viewerId && streamRelay.grantControl && streamRelay.liveInputAvailable?.()),
        };
      },
    },
    {
      // Lets one viewer's stream socket carry live input for a short time. The
      // policy and the two checks are `apple.input`'s own, because the grant
      // stands in for it. Never queued: a grant replayed later would open
      // control nobody asks for any more.
      action: "apple.controlGrant" as SyncRemoteCommandAction,
      policy: { viewerAllowed: false, controllerAllowed: true, queueable: false },
      handler: async (payload, context) => {
        const viewerId = requireString(payload.viewerId, "apple.controlGrant requires a viewerId.");
        const peerId = context?.peerId ?? null;
        if (!streamRelay?.grantControl || !streamRelay.revokeControl) {
          throw new Error("Live input is not available in this runtime.");
        }
        // Giving control back is always allowed, also when another chat has
        // claimed the device since.
        if (payload.revoke === true) {
          return streamRelay.revokeControl({ viewerId, laneId: laneOf(payload, "apple.controlGrant"), peerId });
        }
        const { laneId, chatSessionId } = guarded(payload, "apple.controlGrant");
        const deviceUdid = laneDeviceFor(laneId);
        const wanted = asString(payload.deviceUdid);
        if (wanted && wanted !== deviceUdid) {
          throw Object.assign(
            new Error(`${APPLE_NO_LANE_DEVICE_CODE}: that simulator is not this lane's own, so it cannot be controlled from here.`),
            { code: APPLE_NO_LANE_DEVICE_CODE },
          );
        }
        return streamRelay.grantControl({ viewerId, laneId, deviceUdid, chatSessionId, peerId });
      },
    },
    {
      action: "apple.input" as SyncRemoteCommandAction,
      policy: { viewerAllowed: false, controllerAllowed: true },
      handler: async (payload) => {
        const { laneId, chatSessionId } = guarded(payload, "apple.input");
        const deviceUdid = laneDeviceFor(laneId);
        const kind = requireString(payload.kind, "apple.input requires a kind.");
        switch (kind) {
          case "tap":
            await service.tap({
              laneId,
              deviceUdid,
              chatSessionId,
              source: "user",
              x: requireFiniteNumber(payload.x, "x"),
              y: requireFiniteNumber(payload.y, "y"),
            });
            return { ok: true };
          case "long-press": {
            // The web pane's held press (a viewer with live touch holds the
            // finger itself and never sends this).
            if (typeof service.longPress !== "function") {
              throw new Error("apple.input long-press is not available in this runtime.");
            }
            await service.longPress({
              laneId,
              deviceUdid,
              chatSessionId,
              source: "user",
              x: requireFiniteNumber(payload.x, "x"),
              y: requireFiniteNumber(payload.y, "y"),
              durationMs: asNumber(payload.durationMs),
            });
            return { ok: true };
          }
          case "touch": {
            if (typeof service.touch !== "function") {
              throw new Error("apple.input touch is not available in this runtime.");
            }
            const phase = requireString(payload.phase, "apple.input touch requires a phase.");
            if (phase !== "begin" && phase !== "move" && phase !== "end") {
              throw new Error("apple.input touch phase must be begin, move or end.");
            }
            await service.touch({
              laneId,
              deviceUdid,
              chatSessionId,
              source: "user",
              phase,
              ...(payload.x2 != null || payload.y2 != null ? {
                second: { x: requireFiniteNumber(payload.x2, "x2"), y: requireFiniteNumber(payload.y2, "y2") },
              } : {}),
              x: requireFiniteNumber(payload.x, "x"),
              y: requireFiniteNumber(payload.y, "y"),
            });
            return { ok: true };
          }
          case "type":
            await service.typeText({
              laneId,
              deviceUdid,
              chatSessionId,
              source: "user",
              text: requireString(payload.text, "apple.input type requires text."),
            });
            return { ok: true };
          case "drag":
            await service.drag({
              laneId,
              deviceUdid,
              chatSessionId,
              source: "user",
              startX: requireFiniteNumber(payload.startX, "startX"),
              startY: requireFiniteNumber(payload.startY, "startY"),
              endX: requireFiniteNumber(payload.endX, "endX"),
              endY: requireFiniteNumber(payload.endY, "endY"),
              durationMs: asNumber(payload.durationMs),
            });
            return { ok: true };
          case "scroll":
            await service.scroll({
              laneId,
              deviceUdid,
              chatSessionId,
              source: "user",
              direction: requireString(payload.direction, "apple.input scroll requires a direction."),
              amount: asNumber(payload.amount),
              anchorX: asNumber(payload.anchorX),
              anchorY: asNumber(payload.anchorY),
            });
            return { ok: true };
          case "tap-element":
            await service.tapElement({
              laneId,
              deviceUdid,
              chatSessionId,
              // The element tap takes no source: a person's tap never starts a recording.
              noRecord: true,
              ...(asString(payload.ref) ? { ref: asString(payload.ref)! } : {}),
              ...(asString(payload.label) ? { label: asString(payload.label)! } : {}),
            });
            return { ok: true };
          case "open-url":
            await service.openUrl({
              laneId,
              deviceUdid,
              chatSessionId,
              source: "user",
              url: requireString(payload.url, "apple.input open-url requires url."),
            });
            return { ok: true };
          default:
            throw new Error(`apple.input does not support '${kind}'.`);
        }
      },
    },
    {
      // The remaining `iosSimulator.*` surface, behind the SAME allowlist the
      // `ios_simulator` ADE action domain uses. One action rather than thirty
      // names on the wire: the web client renders the desktop column verbatim
      // and needs every button on it, while the allowlist — not this file — is
      // still the single place that says what a remote caller may reach.
      action: "apple.invoke" as SyncRemoteCommandAction,
      policy: { viewerAllowed: false, controllerAllowed: true },
      handler: async (payload) => {
        const method = requireString(payload.method, "apple.invoke requires a method.");
        if (!isAllowedAdeAction("ios_simulator", method)) {
          throw new Error(`apple.invoke does not allow '${method}'.`);
        }
        const call = (service as Record<string, unknown>)[method];
        if (typeof call !== "function") {
          throw new Error(`apple.invoke: '${method}' is not available in this runtime.`);
        }
        const invoke = call as (args: Record<string, unknown>) => Promise<unknown>;
        const chatSessionId = asString(payload.chatSessionId);
        // A guarded (mutating) method must name its lane. Without one it used to
        // run against whatever device was active, bypassing the cooperative chat
        // lock entirely; unguarded reads may still omit it.
        const guardedMethod = !APPLE_UNGUARDED_METHODS.has(method) && !(APPLE_MACHINE_MUTATIONS.has(method) && !asString(payload.laneId));
        const laneId = guardedMethod
          ? requireString(payload.laneId, `apple.invoke '${method}' requires laneId.`)
          : asString(payload.laneId);
        if (laneId && guardedMethod) {
          assertAppleInputAllowed(asString(service.getControlOwner({ laneId })), chatSessionId);
        }
        const methodArgs = isRecord(payload.args) ? payload.args : {};
        const inputDevice = laneId && APPLE_INVOKE_INPUT_METHODS.has(method) ? laneDeviceFor(laneId) : null;
        return invoke({
          ...methodArgs,
          // Released iPhones request a frozen inspect frame with proof:false.
          // They decode screenshot.dataUrl alongside the element list.
          ...(method === "getScreenSnapshot" && methodArgs.proof === false && methodArgs.includeDataUrl == null
            ? { includeDataUrl: true } : {}),
          ...(laneId ? { laneId } : {}),
          ...(inputDevice ? { deviceUdid: inputDevice } : {}),
          ...(chatSessionId ? { chatSessionId } : {}),
          // A person's call, set by this path and never read from the payload:
          // it never starts an agent's auto-recording.
          source: "user",
          noRecord: true,
        });
      },
    },
    {
      action: "apple.deviceList" as SyncRemoteCommandAction,
      policy: { viewerAllowed: true },
      handler: async (payload) => service.deviceList({
        laneId: asString(payload.laneId),
        installed: payload.installed !== false,
        // Opt-in, so the phone's list paints before the `du` and the web
        // picker reports disk the same way the desktop one does.
        disk: payload.disk === true,
        // The web picker's Create control needs the runtimes and the default.
        runtimes: payload.runtimes === true,
      }),
    },
    {
      action: "apple.deviceCreate" as SyncRemoteCommandAction,
      policy: { viewerAllowed: false, controllerAllowed: true },
      handler: async (payload) => service.deviceCreate({
        laneId: laneOf(payload, "apple.deviceCreate"),
        from: asString(payload.from),
        runtime: asString(payload.runtime),
        deviceType: asString(payload.deviceType),
        name: asString(payload.name),
      }),
    },
    {
      action: "apple.deviceAttach" as SyncRemoteCommandAction,
      policy: { viewerAllowed: false, controllerAllowed: true },
      handler: async (payload) => service.deviceAttach({
        laneId: laneOf(payload, "apple.deviceAttach"),
        simulator: requireString(payload.simulator, "apple.deviceAttach requires simulator."),
      }),
    },
    {
      action: "apple.recordList" as SyncRemoteCommandAction,
      policy: { viewerAllowed: true },
      handler: async (payload) => service.recordList({ laneId: laneOf(payload, "apple.recordList") }),
    },
    {
      action: "apple.recordStart" as SyncRemoteCommandAction,
      policy: { viewerAllowed: false, controllerAllowed: true },
      handler: async (payload) => {
        const { laneId, chatSessionId } = guarded(payload, "apple.recordStart");
        return service.recordStart({ laneId, chatSessionId, label: asString(payload.label) });
      },
    },
    {
      action: "apple.recordStop" as SyncRemoteCommandAction,
      policy: { viewerAllowed: false, controllerAllowed: true },
      handler: async (payload) => {
        const { laneId, chatSessionId } = guarded(payload, "apple.recordStop");
        return service.recordStop({ laneId, chatSessionId, keep: payload.keep !== false });
      },
    },
  ];
}

export const APPLE_REMOTE_COMMAND_ACTIONS = [
  "apple.status",
  "apple.previewLink",
  "apple.sendPreviewToPhone",
  "apple.streamTicket",
  "apple.controlGrant",
  "apple.input",
  "apple.invoke",
  "apple.deviceList",
  "apple.deviceCreate",
  "apple.deviceAttach",
  "apple.recordList",
  "apple.recordStart",
  "apple.recordStop",
] as const;
