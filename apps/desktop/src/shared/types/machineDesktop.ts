/**
 * Machine Desktop: a private desktop on a machine, opened by the owner's own
 * paired controller device (phone, iPad, browser), with no project or lane.
 *
 * The host backs each session with the same private seat a lane screen uses
 * (a macOS virtual display, a Windows private child session, a Linux Xvfb
 * display), in a machine-scoped service of its own: no lane, chat, agent or
 * lane-share guest can reach it. The physical screen is a separate kind: one
 * real display or one app window of a Mac, shared only after a person at that
 * Mac turned it on (`daex machines share-screen on`), with a notice on the Mac
 * for as long as it is shared. No sync command can turn it on, and only the
 * owner's paired iPhone or iPad app may see or drive it (no web client yet).
 *
 * Wire: `machineDesktop.*` sync commands (runtime scope, no project), live
 * frames as the existing `macDesktop.streamRecord` / `macDesktop.streamEnded`
 * pushes keyed by the caller's subscription id. Contract notes:
 * `docs/features/sync-and-multi-device/machine-desktop.md`.
 */

export const MACHINE_DESKTOP_PROTOCOL_VERSION = 1 as const;

/** The sync commands, in one list so both ingresses and clients agree. */
export const MACHINE_DESKTOP_SYNC_ACTIONS = [
  "machineDesktop.capabilities",
  "machineDesktop.setup",
  "machineDesktop.targets",
  "machineDesktop.list",
  "machineDesktop.start",
  "machineDesktop.status",
  "machineDesktop.stop",
  "machineDesktop.open",
  "machineDesktop.windows",
  "machineDesktop.closeWindow",
  "machineDesktop.streamSubscribe",
  "machineDesktop.streamUnsubscribe",
  "machineDesktop.takeControl",
  "machineDesktop.returnControl",
  "machineDesktop.renewLease",
  "machineDesktop.input",
  "machineDesktop.fileBegin",
  "machineDesktop.fileChunk",
  "machineDesktop.fileCancel",
] as const;

export type MachineDesktopSyncAction = (typeof MACHINE_DESKTOP_SYNC_ACTIONS)[number];

export function isMachineDesktopSyncAction(action: string): action is MachineDesktopSyncAction {
  return (MACHINE_DESKTOP_SYNC_ACTIONS as readonly string[]).includes(action);
}

export type MachineDesktopKind = "private" | "physical";

export type MachineDesktopSessionState = "starting" | "running" | "stopping" | "ended";

export type MachineDesktopEndedReason =
  | "stopped" | "idle" | "display_lost" | "host_shutdown" | "error"
  /** Physical: turned off at the computer, or the permission lapsed. */
  | "revoked"
  /** Physical: the display was unplugged or the window closed. */
  | "target_lost";

export type MachineDesktopPhysicalTarget = { type: "display" | "window"; id: number };

/** `machineDesktop.targets`: what a physical session can show. Ids last until a reboot at most. */
export type MachineDesktopPhysicalTargets = {
  displays: Array<{ id: number; name: string; width: number; height: number; scale: number | null; primary: boolean }>;
  windows: Array<{ id: number; appName: string | null; title: string | null; width: number; height: number; displayId: number }>;
};

/** Whether this computer's own screen can be shared now. */
export type MachineDesktopPhysicalCapability = {
  supported: boolean;
  optInRequired: true;
  /** Can temporarily fit the primary display while a viewer is connected. */
  fitSupported?: true;
  /** The primary display accepts live changes and rotated fit limits. */
  liveFitSupported?: true;
  /** A person at the computer turned it on, and it has not lapsed. */
  enabled: boolean;
  /** That person also allowed input; false is view only. */
  control: boolean;
  /** When the permission lapses; null while it has no end (or is off). */
  expiresAt: string | null;
  targets: Array<MachineDesktopPhysicalTarget["type"]>;
  /** Only the grants needed for the authorized mode. Missing Accessibility still allows watching. */
  missingPermissions?: Array<"screenRecording" | "accessibility">;
  /** A paired phone may ask the Mac to show its native controls. The Mac decides the grant. */
  canRequestPermissions?: boolean;
  /** A macOS grant is missing at the computer. */
  setupRequired?: boolean;
  /** Why it cannot start now, for people. */
  reason?: string;
};

export const MACHINE_DESKTOP_INPUT_KINDS = [
  "click", "move", "scroll", "type", "press", "drag", "releaseInput",
  // A held press (a phone's drag over many events, or a modifier click).
  // Physical Mac displays negotiate liveDrag per stream. Other physical
  // targets use one atomic drag, as do older hosts.
  "mouseDown", "mouseUp",
] as const;

export type MachineDesktopInputKind = (typeof MACHINE_DESKTOP_INPUT_KINDS)[number];

/** Held presses require support on the selected target. */
export const MACHINE_DESKTOP_HELD_INPUT_KINDS = ["mouseDown", "mouseUp"] as const satisfies readonly MachineDesktopInputKind[];

export type MachineDesktopResolution = "1080p" | "1440p";

/**
 * `start {resolution: "fit", fit}`: a private desktop made at the viewer's own
 * size, in points (CSS points; a Mac's virtual display points, a Windows or
 * Linux desktop's pixels). Even whole numbers inside
 * {@link MACHINE_DESKTOP_FIT_LIMITS}, landscape or portrait. The size is fixed
 * when the desktop starts: turning the device never resizes a running one.
 * Each kind advertises fitSupported separately. On a physical display this
 * is a best-effort request while streaming, subject to local control consent.
 */
export type MachineDesktopFitSize = { width: number; height: number };

export const MACHINE_DESKTOP_FIT_LIMITS = {
  minWidth: 960,
  minHeight: 600,
  maxWidth: 1920,
  maxHeight: 1440,
} as const;

/** The folder in the computer user's home that a sent file goes to. */
export const MACHINE_DESKTOP_INBOX_FOLDER = "DAEX Inbox";
export const MACHINE_DESKTOP_FILE_MAX_BYTES = 8 * 1024 * 1024;
/** Small enough that input and frames pass between two chunks on a phone's uplink. */
export const MACHINE_DESKTOP_FILE_CHUNK_BYTES = 64 * 1024;

/** `machineDesktop.fileBegin {sessionId, controllerId, name, size}`. */
export type MachineDesktopFileBegin = { transferId: string; chunkBytes: number };

/**
 * `machineDesktop.fileChunk {sessionId, controllerId, transferId, offset, data}`:
 * base64, in order, each `chunkBytes` long but the last. The last chunk saves the
 * file and answers with the name and full path it got.
 */
export type MachineDesktopFileProgress = { received: number; saved?: { name: string; path: string } };

export type MachineDesktopControllerState = {
  held: boolean;
  /** The lease is held by the asking socket's own token. */
  byYou: boolean;
  label: string | null;
  expiresAt: string | null;
};

export type MachineDesktopSession = {
  /** `mdesk-<hex>`; opaque to clients. */
  sessionId: string;
  kind: MachineDesktopKind;
  label: string;
  platform: string;
  state: MachineDesktopSessionState;
  /** Session-local size in points; input coordinates are in this space. */
  display: { width: number; height: number; scale: number | null } | null;
  createdAt: string;
  /** Started from the asking device. */
  startedByYou: boolean;
  controller: MachineDesktopControllerState;
  /** Live stream subscriptions across every socket. */
  viewers: number;
  /** When the idle backstop stops it, while nobody watches or controls it. */
  idleExpiresAt: string | null;
  endedReason?: MachineDesktopEndedReason;
  error?: string | null;
  /** Physical only: what is shared. */
  target?: MachineDesktopPhysicalTarget & { name: string | null };
  /** Physical only: the person at the computer allowed no input. */
  viewOnly?: boolean;
  /** Physical only: the computer is locked, so it takes no input. */
  locked?: boolean;
  /** Physical only: current mode of a full display that supports live switching. */
  displayMode?: "virtual" | "shared";
};

export type MachineDesktopCapabilities = {
  version: typeof MACHINE_DESKTOP_PROTOCOL_VERSION;
  platform: string;
  private: {
    supported: boolean;
    reason?: string;
    setupRequired?: boolean;
    /** `start` takes `resolution: "fit"` here; absent: send a preset. */
    fitSupported?: true;
    /** The asking phone may send one file at a time to this computer while it has control. */
    sendFile?: { maxBytes: number; chunkBytes: number; folder: string };
  };
  /** For a caller that is not the owner's iPhone or iPad app: unsupported, with the reason. */
  physical: MachineDesktopPhysicalCapability;
  maxSessions: number;
  idleTimeoutMs: number;
  /** What a private desktop takes. A physical stream advertises liveDrag separately. */
  inputKinds: MachineDesktopInputKind[];
  sessions: MachineDesktopSession[];
};

export type MachineDesktopLease = {
  holderIsYou: boolean;
  label: string | null;
  expiresAt: string | null;
};

export type MachineDesktopWindowSummary = {
  id: number;
  appName: string | null;
  title: string | null;
};

/** Error codes a client branches on; the message is for people. */
export const MACHINE_DESKTOP_ERROR_CODES = {
  unsupported: "MACHINE_DESKTOP_UNSUPPORTED",
  setupRequired: "MACHINE_DESKTOP_SETUP_REQUIRED",
  seatBusy: "MACHINE_DESKTOP_SEAT_BUSY",
  sessionLimit: "MACHINE_DESKTOP_SESSION_LIMIT",
  sessionNotFound: "MACHINE_DESKTOP_SESSION_NOT_FOUND",
  physicalUnsupported: "MACHINE_DESKTOP_PHYSICAL_UNSUPPORTED",
  physicalNotAllowed: "MACHINE_DESKTOP_PHYSICAL_NOT_ALLOWED",
  targetNotFound: "MACHINE_DESKTOP_TARGET_NOT_FOUND",
  targetCovered: "MACHINE_DESKTOP_TARGET_COVERED",
  locked: "MACHINE_DESKTOP_LOCKED",
  leaseRequired: "MACHINE_DESKTOP_LEASE_REQUIRED",
  leaseHeld: "MACHINE_DESKTOP_LEASE_HELD",
  pointOutside: "MACHINE_DESKTOP_POINT_OUTSIDE",
  invalidArgs: "MACHINE_DESKTOP_INVALID_ARGS",
  /** `resolution: "fit"` on a computer that cannot size a desktop that way: start again with a preset. */
  fitUnsupported: "MACHINE_DESKTOP_FIT_UNSUPPORTED",
  fileUnsupported: "MACHINE_DESKTOP_FILE_UNSUPPORTED",
  fileTooLarge: "MACHINE_DESKTOP_FILE_TOO_LARGE",
  fileBusy: "MACHINE_DESKTOP_FILE_BUSY",
  /** The transfer ended or went out of order: begin again. */
  fileLost: "MACHINE_DESKTOP_FILE_LOST",
  /** The folder, a permission or the disk; the message says which. */
  fileNotSaved: "MACHINE_DESKTOP_FILE_NOT_SAVED",
  notController: "forbidden_command",
} as const;

/** `hello_ok.features.machineDesktop`. */
export type MachineDesktopFeatureFlag = { version: typeof MACHINE_DESKTOP_PROTOCOL_VERSION };
