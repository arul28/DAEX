/**
 * The ADE Cloud iPhone's shared names: the actions of the `cloud_phone`
 * domain (`cloudPhoneService`), the models and their screens, and the shapes
 * the tools pane reads. See docs/features/apple-device/ade-cloud-iphone.md.
 */

import {
  CLOUD_PHONE_DEVICES,
  isCloudPhoneDevice,
  type CloudPhoneAbility,
  type CloudPhoneDevice,
  type CloudPhoneFold,
  type CloudPhoneProviderChoice,
  type CloudPhoneState,
  type CloudPhoneView,
} from "../../../account-directory/src/cloud/contract";

/** `CloudPhoneView` is `cloud_phone.view`: a link that shows the live phone, for this account only. */
export { CLOUD_PHONE_DEVICES, isCloudPhoneDevice, type CloudPhoneAbility, type CloudPhoneDevice, type CloudPhoneView };
export {
  CLOUD_PHONE_DEFAULT_SLOT,
  CLOUD_PHONE_FOLDS,
  CLOUD_PHONE_PROVIDER_FOLDS,
  CLOUD_PHONE_SLOT_PATTERN,
  normalizeCloudPhoneSlot,
  type CloudPhoneFold,
} from "../../../account-directory/src/cloud/contract";
/** A tester's pick of who runs their phones (`POST /cloud/phone/provider`): account-level, never a pin. */
export { CLOUD_PHONE_PROVIDER_CHOICES, type CloudPhoneProviderChoice, type CloudPhoneProviderChoiceAnswer } from "../../../account-directory/src/cloud/contract";

/** Whether a value is a tester's provider pick (`auto`, `nomac` or `revyl`). */
export function isCloudPhoneProviderChoice(value: unknown): value is CloudPhoneProviderChoice {
  return value === "auto" || value === "nomac" || value === "revyl";
}

/**
 * The actions that spend the account's credits: each starts the phone when it
 * isn't running, and `build` (a compile check with no phone) runs a build at the
 * phone's price. The RPC server stamps who is asking on them and
 * the phone asks the person before an agent starts one (`cloudPhoneAgentGuard`).
 */
export const CLOUD_PHONE_SPEND_ACTIONS = [
  "start",
  "look",
  "act",
  "screenshot",
  "launch",
  "installApp",
  "control",
  "logs",
  "record",
  "runTests",
  "perf",
  "networkRequests",
  "a11yAudit",
  "a11ySettings",
  "deviceState",
  "tunnelStart",
  "expoPreview",
  "build",
] as const;

/**
 * Builds for a real iPhone (`release`, a signed App Store build sent to App
 * Store Connect; `buildUnsignedIpa`, an install link's app) and any build's log
 * (`buildLog`): no credits are spent, so agents use them without the spending
 * guard. Signed releases and install links share a monthly allowance.
 */
export const CLOUD_PHONE_BUILD_ACTIONS = ["release", "buildUnsignedIpa", "buildLog"] as const;

/** What an agent may call on a cloud iPhone; `getStatus().capabilities` reports it. */
export const CLOUD_PHONE_AGENT_ACTIONS = ["getStatus", "stop", "extend", "tunnelStatus", "tunnelStop", "expoStatus", "expoStop", ...CLOUD_PHONE_SPEND_ACTIONS, ...CLOUD_PHONE_BUILD_ACTIONS] as const;

/**
 * A view link drives the phone from a window, and `keepAlive` is the pane's
 * "still here" (one cheap call that resets NoMac's idle clock, never a start):
 * the person's, never an agent's.
 */
export const CLOUD_PHONE_USER_ONLY_ACTIONS = ["view", "keepAlive"] as const;

/**
 * A phone with no tool call and no person's input stops after this (NoMac
 * counts watching as idle). 2 minutes: an idle phone bills every minute, and
 * an agent's phone stops sooner still, after its turn (`agentTurnEnded`).
 * Revyl (testers only) refuses less than 5 minutes, so its phones idle 5.
 */
export const CLOUD_PHONE_IDLE_SECONDS = 120;
export const CLOUD_PHONE_IDLE_MINUTES = CLOUD_PHONE_IDLE_SECONDS / 60;
/** Each provider's idle stop: Revyl refuses less than 5 minutes. The server names a live phone's (`idleSeconds`). */
export const CLOUD_PHONE_PROVIDER_IDLE_SECONDS = { nomac: CLOUD_PHONE_IDLE_SECONDS, revyl: 300 } as const;
/** A phone's idle stop in seconds: the server's word for it, else NoMac's (a server from before it named one). */
export function cloudPhoneIdleSecondsOf(phone: { idleSeconds?: number | null } | null | undefined): number {
  const seconds = phone?.idleSeconds;
  return typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0 ? seconds : CLOUD_PHONE_IDLE_SECONDS;
}
/** The same, in whole minutes, for sentences. */
export function cloudPhoneIdleMinutesOf(phone: { idleSeconds?: number | null } | null | undefined): number {
  return Math.max(1, Math.round(cloudPhoneIdleSecondsOf(phone) / 60));
}
/** The longest one phone runs initially; a new one starts after (its workspace stays). */
export const CLOUD_PHONE_MAX_MINUTES = 120;
/** The longest an actively extended phone runs (8 hours). */
export const CLOUD_PHONE_EXTENDED_MAX_MINUTES = 480;
/** Maximum single extension increment accepted by `POST /cloud/phone/extend` (2h base + 6h = 8h). */
export const CLOUD_PHONE_EXTEND_INCREMENT_MAX_MINUTES = 360;

/** Each model: its screen in points (input and `look` coordinates), its simulator name, its label. */
export const CLOUD_PHONE_MODELS: Readonly<Record<CloudPhoneDevice, { points: { width: number; height: number }; deviceTypeName: string; label: string }>> = {
  iphone: { points: { width: 402, height: 874 }, deviceTypeName: "iPhone 17 Pro", label: "iPhone 17 Pro" },
  "iphone-pro-max": { points: { width: 440, height: 956 }, deviceTypeName: "iPhone 17 Pro Max", label: "iPhone 17 Pro Max" },
  // Boots closed, on its outer screen; folded open the inner screen is landscape-wide (`daex apple fold`).
  "iphone-duo": { points: { width: 466, height: 678 }, deviceTypeName: "iPhone Duo", label: "iPhone Duo" },
  ipad: { points: { width: 834, height: 1210 }, deviceTypeName: "iPad Pro 11-inch (M5)", label: "iPad Pro 11-inch" },
};

/** A phone's device as NoMac names it, or the iPhone for one this build doesn't know. */
export function cloudPhoneDeviceOf(value: unknown): CloudPhoneDevice {
  return isCloudPhoneDevice(value) ? value : "iphone";
}

/**
 * How long one phone call may take, end to end, so the caller never gives up
 * while the brain still works: a build may wait 6 minutes for a free phone,
 * upload and unpack for up to 10, then build for up to 35 (`JOB_WAIT_MS` in
 * the NoMac driver; a cold Release build runs past 15). The CLI and the RPC
 * timeout table read these.
 */
export const CLOUD_PHONE_BUILD_TIMEOUT_MS = 52 * 60_000;
/** Any other phone call, which may first wait up to 6 minutes for a free phone. */
export const CLOUD_PHONE_CALL_TIMEOUT_MS = 7 * 60_000;

/** The action that needs an ability, where one does (`runTests`: `tests`). */
export function cloudPhoneActionAbility(action: string): CloudPhoneAbility | undefined {
  if (action === "tunnelStart" || action === "expoPreview") return "tunnel";
  if (action === "runTests") return "tests";
  if (action === "perf") return "perf";
  if (action === "networkRequests") return "network";
  if (action === "a11yAudit") return "a11yAudit";
  if (action === "a11ySettings") return "a11ySettings";
  if (action === "deviceState") return "deviceState";
  return undefined;
}

/** Saved-state `control` actions (`daex apple state save|restore|list|delete`); a brain from before them sent them to the phone as plain controls. */
export const CLOUD_PHONE_STATE_ACTIONS = ["save_state", "restore_state", "list_states", "delete_state"] as const;
/** A saved state's name, as NoMac takes it. */
export const CLOUD_PHONE_STATE_NAME = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * Every `control` action this brain knows. `getStatus().controlActions` lists
 * them, so a CLI can refuse one an older brain would send on as a plain
 * control after starting a phone. With no phone up, any other action is
 * refused before one starts (a live phone's provider may still take it).
 */
export const CLOUD_PHONE_CONTROL_ACTIONS = [
  "launch", "terminate", "uninstall", "open_url", "grant", "revoke", "reset_permissions", "location", "push",
  "appearance", "locale", "timezone", "text_size", "status_bar", "storekit", "shake", "orientation", "pinch", "fold",
  ...CLOUD_PHONE_STATE_ACTIONS,
] as const;

/** The `control` actions only some cloud iPhones do, and the ability each needs. */
const CONTROL_ABILITY = {
  uninstall: "uninstall",
  storekit: "storekit",
  locale: "locale",
  timezone: "timezone",
  status_bar: "statusBar",
  shake: "shake",
  orientation: "orientation",
  pinch: "pinch",
} as const satisfies Readonly<Record<string, CloudPhoneAbility>>;

/** The ability a `control` call needs, if any: a launch with a value passes it as env values (`launchEnv`); a Duo's half-open fold, `foldBook`. */
export function cloudPhoneControlAbility(action: string, value: unknown): CloudPhoneAbility | undefined {
  if (action === "fold") return typeof value === "string" && value.toLowerCase() === "book" ? "foldBook" : undefined;
  if (Object.hasOwn(CONTROL_ABILITY, action)) return CONTROL_ABILITY[action as keyof typeof CONTROL_ABILITY];
  return action === "launch" && value ? "launchEnv" : undefined;
}

/**
 * `cloud_phone.getStatus` as the tools pane and agents read it
 * (`cloudPhoneService`). It never names who runs the phone.
 */
export type CloudPhoneStatusView = Omit<CloudPhoneState, "phone"> & {
  phone: Omit<NonNullable<CloudPhoneState["phone"]>, "provider"> | null;
  /** Every action an agent may call on this device (without the ones that need an ability the phone lacks). */
  capabilities: readonly string[];
  /** The `control` actions this brain knows (`CLOUD_PHONE_CONTROL_ACTIONS`); an older brain leaves it out. */
  controlActions?: readonly string[];
  /** The abilities the phone (or with none running, a new one) doesn't have. */
  lacks?: readonly CloudPhoneAbility[];
  supported: boolean;
  /** One line for a person or agent when it can't be used. */
  reason: string | null;
  /**
   * With no phone running: why the newest one ended, as the server's code and
   * in words. Null while one runs, when none ran this period, and for a slot
   * other than the default one (the server's list names no slot).
   */
  lastEndReason?: string | null;
  lastStoppedWhy?: string | null;
  /**
   * When this brain last sent the live phone a tool call (ms), which resets
   * NoMac's idle clock; null when it sent none to this phone (another
   * machine's brain may have). The idle stop is due `CLOUD_PHONE_IDLE_SECONDS` after.
   */
  lastActivityAt?: number | null;
  /**
   * The build or test job this brain runs now, on the live phone or on a build
   * runner before any phone is up: how long it has run, its newest progress
   * line and its full log's link (2 hours), or null with none. `id`
   * (`build:<id>`): a runner build's own, which its chat's ad card names while
   * no phone is up. An older brain leaves it out.
   */
  build?: { tool: string; seconds: number; line: string | null; logLink: string | null; id?: string } | null;
  /**
   * Pricing v3: the chat that holds the live phone (the chat of this brain's
   * latest call to it), or null when none did or another brain drives it. An
   * older brain leaves it out: then no chat holds it, and it keeps the full
   * price there.
   */
  chatSessionId?: string | null;
  /**
   * For a chat's call: what the phones that chat drove used this period, the
   * server's own answer (`CloudPhoneState.chatUse`: every phone, the charged
   * seconds and those as minutes, one decimal; one phone two chats drove counts
   * for each). From a server before that, this brain's own count among the
   * period's newest phones the server lists (`CLOUD_PHONE_RECENT_SHOWN`):
   * `partial` when some of its phones are older than those, so the minutes are
   * a floor. Absent when the chat drove none.
   */
  chatUse?: { minutes: number; seconds: number; phones: number; partial?: boolean };
  /**
   * A live iPhone Duo's posture as this brain last folded it (`closed`: the
   * outer screen; `book` or `open`: the inner one). A Duo boots closed. Null
   * for any other model, and absent from an older brain. A fold made from
   * the viewer or another machine shows only after this brain's next fold.
   */
  fold?: CloudPhoneFold | null;
  /** Active daily Cloud iPhone spend cap in minutes/day (UTC) for this project/lane, when configured. */
  dailyCapMinutes?: number | null;
};

/** A cloud build's configuration: any the project defines (Debug, Release, its own), as a plain name a build command can carry. */
export const CLOUD_BUILD_CONFIGURATION = /^[A-Za-z][A-Za-z0-9_-]{0,40}$/;
/** An Xcode version a cloud build may ask for (`27.2`). */
export const CLOUD_XCODE_VERSION = /^\d{2}\.\d$/;
