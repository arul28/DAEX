import { readDevicePickCardInfo, type DevicePickCardInfo } from "./devicePicks";
import type { PendingInputRequest } from "./types/chat";
import type { MachineMemoryStressLevel } from "./types/machineStats";
import type { MachineHealthSnapshot, PeerHealthProbeResult } from "./machineChecksTrust";

/**
 * Shared contract for DAEX's deterministic Apple / Mobile capability resolver
 * (`daex apple plan <intent> [--ask]`), its synced human-only preference &
 * spend-consent store, and its non-technical user-only question card.
 *
 * Zero Node or Electron imports so main, renderer, shared, and `ade-cli` all
 * read the same types and metadata parsers.
 */

export const MOBILE_PLAN_SCHEMA_VERSION = 1 as const;
export const MOBILE_PLAN_VALIDITY_MS = 5 * 60_000;

export const MOBILE_PLAN_INTENTS = ["preview", "my-iphone", "share", "ship", "test"] as const;
export type MobilePlanIntent = (typeof MOBILE_PLAN_INTENTS)[number];

export function isMobilePlanIntent(value: unknown): value is MobilePlanIntent {
  return typeof value === "string" && (MOBILE_PLAN_INTENTS as readonly string[]).includes(value);
}

export const APPLE_PLAN_PREF_SLOTS = [
  "sim_target",
  "build_host",
  "phone_delivery",
  "share_channel",
  "release_host",
  /** No longer read or written (the agent names the app). Kept so rows older builds saved stay valid. */
  "target_app",
  "physical_iphone_udid",
  "apple_team_id",
  /**
   * The simulator model this project's new lane devices start as: a
   * CoreSimulator device type identifier, its label the model's name.
   * Project scope only.
   */
  "sim_model",
  /** Where Android and Mac app work runs (`shared/devicePicks.ts`), beside `sim_target`. */
  "android_target",
  "mac_target",
] as const;
export type ApplePlanPrefSlot = (typeof APPLE_PLAN_PREF_SLOTS)[number];

export function isApplePlanPrefSlot(value: unknown): value is ApplePlanPrefSlot {
  return typeof value === "string" && (APPLE_PLAN_PREF_SLOTS as readonly string[]).includes(value);
}

export const APPLE_SPEND_CONSENT_RESOURCES = ["cloud_iphone", "cloud_mac"] as const;
export type AppleSpendConsentResource = (typeof APPLE_SPEND_CONSENT_RESOURCES)[number];

export function isAppleSpendConsentResource(value: unknown): value is AppleSpendConsentResource {
  return typeof value === "string" && (APPLE_SPEND_CONSENT_RESOURCES as readonly string[]).includes(value);
}

export type ApplePlanPrefScope = "lane" | "project";
export type ApplePlanPrefSource = "chat-override" | "lane-default" | "project-default" | "account-default" | "resolver-default";
/** Who saved a preference: always a person (a card, the device picker, or Settings). */
export type ApplePlanWriterKind = "plan-ask-card" | "question-card" | "device-picker" | "settings";

export type ApplePlanPreference = {
  projectId: string;
  laneId: string | null;
  slot: ApplePlanPrefSlot;
  value: string;
  label: string | null;
  /**
   * The price the person saw when they chose "Use this next time" on a paid
   * option (`applePlanPriceKey`). A remembered paid choice is reused only
   * while its price is the same; null for a free one.
   */
  price?: string | null;
  updatedAt: string;
  updatedBy: ApplePlanWriterKind;
};

/** Saved preferences by slot, for one scope (a lane or the project). */
export type ApplePlanPrefDefaults = Partial<Record<ApplePlanPrefSlot, ApplePlanPreference>>;

/** What `getPlanPreferences` answers (brain action and remote command). */
export type ApplePlanPreferencesResult = {
  laneDefaults: ApplePlanPrefDefaults;
  projectDefaults: ApplePlanPrefDefaults;
  resolved: Partial<Record<ApplePlanPrefSlot, { value: string; source: ApplePlanPrefSource; label: string | null; price?: string | null; at?: string | null }>>;
  /** The slots this brain knows. Absent from an older brain, which may not store a newer slot. */
  slots?: ApplePlanPrefSlot[];
};

export type AppleSpendConsent = {
  projectId: string;
  laneId: string | null;
  resource: AppleSpendConsentResource;
  capMinutesPerDay: number;
  expiresAt: string | null;
  createdAt: string;
  updatedAt: string;
  grantedBy: ApplePlanWriterKind;
};

export type AppleHostReadiness =
  | "ready"
  | "no-runtime"
  | "license-unaccepted"
  | "first-launch-needed"
  | "xcode-select->CLT"
  | "xcode-too-old"
  | "windows"
  | "linux"
  | "cloud-linux"
  | "cloud-mac";

export type AppleRequesterSurfaceKind =
  | "desktop-host"
  | "desktop-remote"
  | "web"
  | "mobile"
  | "headless";

export type AppleAppStack =
  | "expo-go-compatible"
  | "native-expo"
  | "swiftui-xcode"
  | "bare-rn"
  | "capacitor"
  | "flutter"
  | "monorepo-multi-target"
  | "other";

export type ApplePlatformTarget = "ios" | "ipados" | "watchos" | "tvos" | "visionos" | "macos";

export type ApplePlanPeerMac = {
  machineKey: string;
  name: string;
  online: boolean;
  isCloudMac: boolean;
  wakeable: boolean;
  sleeping: boolean;
  asleepPersonalMac: boolean;
  holdsLaneSim: boolean;
  hasWarmWorkCopy: boolean;
  hasWarmDerivedData: boolean;
  xcodeVersion: string | null;
  xcodeMeetsProject: boolean;
  sameLan: boolean;
  pluggedInDesktop: boolean;
  daexVersion: string | null;
  ratePerMin: number | null;
  billingNote: string | null;
  rankScore: number;
  /** True ONLY when Cloud verification succeeded and proved this peer is a non-Cloud local Mac. */
  verifiedOwn?: boolean;
  /** False when the account settings cache has not hydrated yet (fail-closed: never defaults ON). */
  checksLoaded?: boolean;
  /** Whether automatic simulator checks are enabled for this computer (default true unless user turned it off). */
  checksAllowed?: boolean;
  /** True when the user explicitly saved `machine.checks-allowed.<key>`. */
  checksAllowedExplicit?: boolean;
  /** Timestamp (ms) of the stored `machine.checks-allowed.<key>` row, when explicit. */
  checksUpdatedAtMs?: number | null;
  /** Compact live load snapshot read from this peer's brain (`machine.health`), when available. */
  health?: MachineHealthSnapshot | null;
  /** Discriminated live health probe outcome distinguishing older peers (`unsupported`) from failed probes (`unavailable`). */
  healthProbe?: PeerHealthProbeResult | null;
};

export type ApplePlanCloudIphoneKindA = "ok" | "busy" | "out-of-credits" | "unavailable";
/** `plan-refused` and `allowance-used`: from an older machine only; every plan has every simulator build now. */
export type ApplePlanCloudIphoneKindB = "ok" | "plan-refused" | "allowance-used" | "unavailable";

export type ApplePlanAppCapabilities = {
  push: boolean;
  iap: boolean;
  appGroups: boolean;
  widgets: boolean;
  icloud: boolean;
};

export type ApplePlanPhysicalIphone = {
  udid: string;
  name: string;
  osVersion: string | null;
  /** "iPhone 16 Pro", to tell two phones with one name apart. */
  model?: string | null;
  transport: "usb" | "wifi" | "unknown";
  paired: boolean;
  developerModeEnabled: boolean | null;
  readiness?: "ready" | "locked" | "developer_mode_off" | "untrusted" | "ddi_unavailable" | "wifi_unreachable" | "disconnected";
  readinessMessage?: string | null;
};

export type MobilePlanFacts = {
  host: {
    ageMs?: number;
    stale?: boolean;
    readiness: AppleHostReadiness;
    platform: "darwin" | "win32" | "linux" | "unknown";
    isCloudHost: boolean;
    asleepCloudLinux: boolean;
    machineKey: string | null;
    machineName: string | null;
    xcodeVersion: string | null;
    iosSdkVersion: string | null;
    hasLaneSimulator: boolean;
    laneSimulatorUdid: string | null;
    detail: string | null;
    /** This machine's memory stress when planned; null when unread. */
    memoryStress?: MachineMemoryStressLevel | null;
    /** Whether Expo's CLI here is signed in (Expo Go on a real iPhone needs the same account); null when unknown. */
    expoAccount?: { signedIn: boolean; username: string | null } | null;
  };
  surface: {
    kind: AppleRequesterSurfaceKind;
    interactive: boolean;
    chatSessionId: string | null;
  };
  fleet: {
    ageMs: number;
    stale: boolean;
    peers: ApplePlanPeerMac[];
  };
  cloudIphone: {
    ageMs: number;
    stale: boolean;
    available: boolean;
    kindA: ApplePlanCloudIphoneKindA;
    kindB: ApplePlanCloudIphoneKindB;
    ratePerMin: number | null;
    rateLabel: string | null;
    creditsLeft: number | null;
    planRulesId: "free" | "paid" | null;
    slotHolder: {
      chatSessionId: string | null;
      machineName: string | null;
      active: boolean;
    } | null;
    humanHoldActive: boolean;
    reason: string | null;
  };
  /** A cloud Mac this chat can borrow. Null where none can be: a cloud computer's own chat, or an account with none on offer. */
  cloudMac?: { ratePerMin: number | null; rateLabel: string | null; outOfCredits: boolean; noRoom: boolean; ownRunning: boolean } | null;
  app: {
    root: string | null;
    stack: AppleAppStack;
    platformTargets: ApplePlatformTarget[];
    bundleIdentifier: string | null;
    expoSdkMajor: number | null;
    /** An Expo app's node_modules exist (here or in a workspace above it). Absent for other stacks. */
    dependenciesInstalled?: boolean;
    expoGoPhysical?: {
      compatible: boolean;
      projectSdk: number | null;
      appStoreSdk: number | null;
      offline: boolean;
      reason: string;
    };
    xcodeSource?: "project" | "xcodegen" | "package" | null;
    xcodeProjectPath?: string | null;
    xcodeScheme?: string | null;
    /** A `project.yml` stands beside the Xcode project, so the project is generated and may not be in git. */
    xcodeGenSpec?: boolean;
    /** Every Xcode project here failed to read (a merge conflict, say): nothing can be launched from it. */
    xcodeProjectUnreadable?: boolean;
    hasXCTestTarget?: boolean;
    jsTestRunners?: string[];
    dynamicConfigState: "none" | "introspected" | "unknown";
    capabilities: ApplePlanAppCapabilities;
    capabilityEvidence: string[];
    existingTooling: {
      easJson: boolean;
      matchfile: boolean;
    };
    candidateTargets: Array<{
      path: string;
      name: string;
      stack: AppleAppStack;
    }>;
    minXcodeVersion: string | null;
    reasons: string[];
    /**
     * Ship plans only: what the disk says about two release-blocking checks.
     * Null when it can't be told here (the release's own dry run decides).
     */
    release?: {
      exportComplianceDeclared: boolean | null;
      appIconPresent: boolean | null;
      /** The Developer Team ID the project signs with; null when it names none, absent when the disk can't tell. */
      developmentTeam?: string | null;
    };
  };
  asc: {
    connected: boolean;
    offHere: boolean;
    teamCount: number;
    boundTeamId: string | null;
    boundTeamName: string | null;
    defaultTeamId: string | null;
    defaultTeamName: string | null;
    role: string | null;
    multiTeamUnbound: boolean;
    teams?: Array<{ id: string; name: string | null }>;
    storage?: "device" | "account" | null;
    cloudAllowed?: boolean;
    /**
     * Ship plans only: is there an app record for this bundle ID in App Store
     * Connect (asked of Apple, read-only)? Absent when it wasn't asked.
     */
    appRecord?: "found" | "missing" | "unchecked" | "key-refused";
    /** The team `appRecord` was read for. */
    appRecordTeamId?: string | null;
    /** Several teams: each team's record, so each ship row is checked for the team it signs with. */
    appRecordByTeam?: Record<string, "found" | "missing" | "unchecked" | "key-refused">;
    /** Whether `daex asc web` may use this computer's own `asc` login. Only the person turns it on. */
    allowLocalAscLogin?: boolean;
    /**
     * Read only when the project names no team: the Developer Team ID Apple
     * has, by App Store Connect team. Asked each time, never saved.
     */
    developerTeams?: Record<string, { id: string; source: "certificate" | "app-id-prefix" }>;
    /** Bundle IDs that use App Groups in the project while Apple has it off for them. A warning, never a stop. */
    appGroupsOff?: string[];
  };
  preferences: {
    chatOverride: {
      ios: string | null;
    };
    laneDefaults: Partial<Record<ApplePlanPrefSlot, ApplePlanPreference>>;
    projectDefaults: Partial<Record<ApplePlanPrefSlot, ApplePlanPreference>>;
    resolved: Partial<Record<ApplePlanPrefSlot, { value: string; source: ApplePlanPrefSource; label?: string | null; price?: string | null; at?: string | null }>>;
    /** Why the person's pick can't be used as it is ("Mac Studio isn't available now (offline)."), or null. */
    offlineFallbackNotice: string | null;
  };
  physicalIphone: {
    ageMs?: number;
    stale?: boolean;
    hint?: string | null;
    available: boolean;
    devices: ApplePlanPhysicalIphone[];
    savedUdid: string | null;
  };
  spendConsent: {
    active: boolean;
    scope: ApplePlanPrefScope | null;
    resource: AppleSpendConsentResource | null;
    capMinutesPerDay: number | null;
    usedMinutesToday: number | null;
    withinCap: boolean;
    expiresAt: string | null;
    expired: boolean;
  };
};

export type MobilePlanCost = {
  kind: "free" | "credits";
  label: string;
  /** No DAEX credits, but an account the person pays someone else for (Apple's developer membership). */
  outsideAccount?: boolean;
  ratePerMin?: number | null;
  requiresSpendConsent: boolean;
};

export type MobilePlanStep = {
  label: string;
  /** Portable command tokens (`["daex", "apple", ...]`) — never shell-concatenated strings. */
  argv: string[];
};

/** One pickable thing on a card: its id and the name the person sees. */
export type ApplePlanChoice = { id: string; label: string };
/** An Apple team a ship row signs with: its id and the name the person sees. */
export type ApplePlanTeam = ApplePlanChoice;

/**
 * An option's words for a card read on the iPhone it would install on (the
 * phone app): "Install on this iPhone", setup steps for the person holding it.
 * Each field replaces the desktop one; a missing field keeps it.
 */
export type ApplePlanOnPhone = {
  label?: string;
  subtitle?: string;
  needs?: string[];
  setup?: string[];
};

export type MobilePlanOption = {
  id: string;
  label: string;
  subtitle: string;
  recommended: boolean;
  cost: MobilePlanCost;
  caveats: string[];
  requires: string[];
  /** One plain line for the person on the card. Caveats and requires are for the agent. */
  cardNote?: string | null;
  /** "What you'll need", step by step, for the person: the setup the option asks of them. */
  needs?: string[];
  /** Roughly how long it takes, in the person's words ("About a minute"). */
  eta?: string | null;
  /** A public link, relay or TestFlight upload always needs an explicit choice. */
  publishes?: boolean;
  /**
   * Shown but not usable yet, with why in plain words ("Not connected",
   * "Offline"). Never chosen, saved or run while set; `setup` says how to fix it.
   */
  unavailable?: string | null;
  /** Step-by-step setup for an unavailable option, for the person. */
  setup?: string[];
  /** The account machine it runs on, for its usual icon and color. */
  machineKey?: string | null;
  /** When true, card shows an explicit unchecked opt-in to enable automatic checks on this local peer. */
  canAlwaysAllowChecks?: boolean;
  /** The outside account its cost names (Apple's) is already connected. */
  outsideReady?: boolean;
  /** The words for a card read on the phone itself (see ApplePlanOnPhone). */
  onPhone?: ApplePlanOnPhone;
  /** Ship with several Apple teams: the team this row signs with (see ApplePlanCardOption.team). */
  team?: ApplePlanTeam;
  /**
   * A ship card's fix for one readiness line ("Fix it for me"): picking it is
   * the person's consent for that one change, never an upload.
   */
  fixes?: string | null;
  /**
   * What else must stay the same for a late answer to mean the same thing
   * (the Apple team a release signs with, which a cloud release's command
   * doesn't name).
   */
  routeKey?: string | null;
  steps: MobilePlanStep[];
  prefWrite?: {
    slot: ApplePlanPrefSlot;
    value: string;
    label?: string | null;
    spendResource?: AppleSpendConsentResource | null;
  } | null;
};

export type MobilePlanChosen = {
  optionId: string;
  /** `saved-pref`: the person's remembered choice ("Use this next time"), reused without a card. */
  source: "auto" | "saved-pref" | "user-card" | "headless-fallback";
  remembered?: boolean;
  spendConsentGranted?: boolean;
  /** The person confirmed this run's credit cost on the card. */
  creditsConfirmed?: boolean;
  declined?: boolean;
  /** `user-card` reused: the person picked this on this chat's card minutes ago, so no second card. */
  recentPick?: boolean;
};

/**
 * The repository holds several apps and the request named none. Never a
 * question for the person: the agent knows its task, so it names the app with
 * `--path`. The plan's options are the apps, each with the command to run.
 */
export const APPLE_PLAN_SEVERAL_APPS = "several_apps" as const;

export type MobilePlanBlock = {
  code: string;
  message: string;
  nextSteps: string[];
};

export type MobilePlanStaleNotice = {
  code: "plan_stale";
  requestedPlanId: string;
  message: string;
};

/** What a TestFlight release builds, when the default scheme or the Release configuration is not the one. */
export type ApplePlanBuild = {
  scheme?: string;
  configuration?: string;
};

export type MobilePlan = {
  /** Acknowledges the one-run request so a newer CLI can reject a legacy planner's saved choice. */
  targetPreference?: string;
  /** Acknowledges the requested build for the same reason: an older planner's step would upload the default one. */
  build?: ApplePlanBuild;
  schemaVersion: typeof MOBILE_PLAN_SCHEMA_VERSION;
  planId: string;
  generatedAt: string;
  validUntil: string;
  intent: MobilePlanIntent;
  /** Wait keeps a saved free peer selected, with no executable fallback. */
  mode: "auto" | "ask" | "block" | "wait";
  why: string;
  facts: MobilePlanFacts;
  options: MobilePlanOption[];
  chosen?: MobilePlanChosen | null;
  /** A non-publishing $0 route, or "stop". */
  fallbackOptionId: string;
  remember: {
    slot: ApplePlanPrefSlot | null;
    supportsLaneDefault: boolean;
    supportsSpendConsent: boolean;
    defaultScope: ApplePlanPrefScope;
  };
  block?: MobilePlanBlock | null;
  stale?: MobilePlanStaleNotice | null;
  /**
   * `--ask` ended without a pick. Never a refusal: `waiting` means the card is
   * still open and the same command returns the person's answer once they
   * pick; `closed` means the card closed unanswered and nothing ran.
   */
  answerWait?: MobilePlanAnswerWait | null;
  /** One plain sentence on what this is (the ship card: what TestFlight is). */
  explainer?: string | null;
  /** The card's "Simulator: <model> · Change" line (see ApplePlanSimulatorModel). */
  simulatorModel?: ApplePlanSimulatorModel;
  /** The app's folder (`admin-ios`, `customer/ios`) when the agent chose the app: the card says it, so the person sees which app they approve. */
  appName?: string;
  /**
   * A ship plan's release readiness, line by line. While any line is not ok,
   * nothing uploads: the card's Send stays off and an upload pick is refused.
   */
  checklist?: MobilePlanCheck[];
};

/** One release readiness line ("Your app isn't in App Store Connect yet."). */
export type MobilePlanCheck = {
  id: "account" | "bundle-id" | "signing-team" | "app-record" | "export-compliance" | "app-icon";
  label: string;
  ok: boolean;
  /** The option that fixes it, with the person's consent ("fix-bundle-id"). */
  fixOptionId?: string | null;
  fixLabel?: string | null;
};

/** True while a plan has a release readiness line that is not ok: no upload may run. */
export function applePlanHasBlockers(plan: Pick<MobilePlan, "checklist">): boolean {
  return (plan.checklist ?? []).some((check) => !check.ok);
}

/**
 * The price an option asks, as one comparable string. Stored with a
 * remembered paid choice: a different price is a different choice.
 */
export function applePlanPriceKey(cost: Pick<MobilePlanCost, "kind" | "label" | "ratePerMin" | "requiresSpendConsent">): string | null {
  if (cost.kind !== "credits" && !cost.requiresSpendConsent) return null;
  // No known rate: never the same price as anything, so it is never reused.
  if (typeof cost.ratePerMin !== "number" || !Number.isFinite(cost.ratePerMin)) return APPLE_PLAN_UNPRICED;
  return `${cost.kind}|${cost.ratePerMin}|${cost.label.trim()}`;
}

/** The price key of a paid option whose rate isn't known: a remembered choice is never reused at it. */
export const APPLE_PLAN_UNPRICED = "unpriced";

export type MobilePlanAnswerWait = {
  /**
   * `waiting`: the card is open and the choice is the person's. The agent
   * picks nothing, opens no other card and ends its turn with one short line;
   * the person's answer arrives as a message with the command to continue.
   * `closed`: the card closed without a pick (or a newer card replaced it).
   * `cooling`: a saved computer is busy. No card is open. Follow message for resumption.
   */
  state: "waiting" | "closed" | "cooling";
  /** When the open card stops taking answers. Null once it closed. */
  answerableUntil: string | null;
  message: string;
};

export const ASC_WEB_SESSION_NOTE = "The .p8 API key covers App Store Connect API access. Commands under `asc web` use a separate local Apple Account web session.";

export type ApplePlanRequestArgs = {
  /** A one-run preview/test preference. Never authorizes cloud spend. */
  targetPreference?: string;
  /** `ship` only: the scheme and the build configuration to archive. */
  build?: ApplePlanBuild;
  intent: MobilePlanIntent;
  ask?: boolean;
  path?: string | null;
  laneId?: string | null;
  chatSessionId?: string | null;
  planId?: string | null;
  surface?: AppleRequesterSurfaceKind | null;
  timeoutMs?: number;
  /** The person asked to change a remembered choice: show the card even though one is saved. */
  change?: boolean;
  /** What the agent wants it for, in its words: the card shows it. */
  why?: string | null;
};

/* ───────────────────── Non-Technical Question Card Contract ───────────────────── */

/**
 * User-only consent & routing card posted by `daex apple plan <intent> --ask`.
 * Registered in `isUserOnlyConsentCard` so agents and parent chats can never
 * answer it or persist saved preferences / spend consent on the person's behalf.
 */
export const APPLE_PLAN_CARD_METADATA_KEY = "applePlanChoice" as const;
export const APPLE_PLAN_OPTION_QUESTION_ID = "apple_plan_option" as const;
export const APPLE_PLAN_REMEMBER_QUESTION_ID = "apple_plan_remember" as const;
export const APPLE_PLAN_SPEND_CAP_QUESTION_ID = "apple_plan_spend_cap" as const;
/**
 * The explicit payment answer a credit option needs (`confirm`). Saving a
 * device never authorizes spending: every credit run asks again.
 */
export const APPLE_PLAN_SPEND_CONFIRM_QUESTION_ID = "apple_plan_spend_confirm" as const;
export const APPLE_PLAN_SPEND_CONFIRM_VALUE = "confirm" as const;
/**
 * The simulator model a new lane device starts as (a CoreSimulator device type
 * identifier). Sent with a pick whose id is in `simulatorModel.optionIds`.
 */
export const APPLE_PLAN_SIM_MODEL_QUESTION_ID = "apple_plan_sim_model" as const;
/** At most this many models on the card's simulator line. */
export const APPLE_PLAN_SIM_MODEL_CHOICES_MAX = 40;

export const APPLE_PLAN_DEFAULT_SPEND_CAP_MIN_PER_DAY = 60;

/** The one line an agent ends its turn with while a plan card waits for the person. */
export const APPLE_PLAN_WAITING_LINE = "Waiting for your answer below";

export type ApplePlanCardOption = {
  id: string;
  label: string;
  subtitle: string;
  /** "What you'll need", step by step. Absent from an older brain. */
  needs?: string[];
  /** Roughly how long it takes ("About a minute"). Absent from an older brain. */
  eta?: string;
  costKind: "free" | "credits";
  costBadge: string;
  /** The badge names a paid outside account, not DAEX credits. Absent from an older brain. */
  costOutside?: boolean;
  recommended: boolean;
  requiresSpendConsent: boolean;
  /** Shown but not pickable yet, with why in plain words ("Not connected"). Absent from an older brain. */
  unavailable?: string;
  /** Step-by-step setup for an unavailable option, behind "Set it up". */
  setup?: string[];
  /**
   * Whether the outside account the badge names is connected ("Apple account
   * connected"). False means not yet: the button connects it. Absent from an
   * older brain, which keeps the option's own button.
   */
  outsideReady?: boolean;
  /** The words for a card read on the phone itself; desktop ignores it. */
  onPhone?: ApplePlanOnPhone;
  /**
   * Ship with several Apple teams: the team this row signs with. The card shows
   * one team's rows at a time under an "Apple team: <label> · Change" line.
   */
  team?: ApplePlanTeam;
  /** The account machine this option runs on, for its usual icon and color. */
  machineKey?: string;
  /** A checklist line's fix, not a place to run: the card shows it as that line's button. */
  fix?: boolean;
  /** Others can open what it makes (a link, a build): "Use this next time" never starts ticked. */
  publishes?: boolean;
  /** Where it runs, as a device pick names it (`shared/devicePicks.ts`), with the price a pick is kept at. */
  place?: string;
  priceKey?: string;
  /** When true, card shows an explicit unchecked opt-in to enable automatic checks on this local peer. */
  canAlwaysAllowChecks?: boolean;
  /** The computer's system ("win32", "linux"), for its icon. Absent: a Mac. */
  platform?: string;
};

/**
 * The card's "Simulator: <model> · Change" line: which model a NEW lane device
 * would be. Present only for a preview or test whose lane has no device yet.
 */
export type ApplePlanSimulatorModel = {
  /** The option ids the line belongs to: simulator routes that would make a NEW lane device. */
  optionIds: string[];
  /** The model a new device would be; null when this project has never had one chosen or used: the person picks first. */
  current: ApplePlanChoice | null;
  /** Models installed on the Mac that would run it, iPhones first then iPads, newest first; at most 40. */
  choices: ApplePlanChoice[];
};

/** One "Before you can send it" line on a ship card. */
export type ApplePlanCardCheck = {
  label: string;
  ok: boolean;
  /** An option id that fixes it ("Fix it for me"). */
  fixOptionId?: string;
  fixLabel?: string;
};

export type ApplePlanCardMetadata = {
  v: 1;
  planId: string;
  intent: MobilePlanIntent;
  question: string;
  /**
   * The same question, shorter, for a card too narrow to show `question` on
   * one line at the smallest heading size. Wide cards use `question` as is.
   */
  questionNarrow?: string;
  /** The app the agent chose, when the repository can hold more than one: a message the card sends names it. */
  appName?: string;
  /** Optional warm 1-line note, e.g. "Mac Studio is offline". */
  notice?: string | null;
  /** One plain sentence on what this is ("TestFlight is Apple's app for testing…"). */
  explainer?: string;
  /** What must be true first; the main button stays off while any line is not ok. */
  checklist?: ApplePlanCardCheck[];
  options: ApplePlanCardOption[];
  canRemember: boolean;
  rememberScopeLabel: string;
  defaultSpendCapMinutes: number;
  /**
   * A remembered choice used without asking: the chat shows this one line
   * ("Opening on DAEX Cloud iPhone · 5 credits/min") with a Change button.
   */
  receipt?: string;
  /** The "Simulator: <model> · Change" line. Absent from an older brain, and whenever it does not apply. */
  simulatorModel?: ApplePlanSimulatorModel;
  /**
   * "Where should iPhone work run?": who asks, why, and how far a pick can
   * reach. Absent from an older brain, and on cards about anything else.
   */
  where?: DevicePickCardInfo;
};

function cleanSteps(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const steps = value.filter((step): step is string => typeof step === "string" && step.trim().length > 0).map((step) => step.trim()).slice(0, 10);
  return steps.length ? steps : null;
}

/** A team or a simulator model: `{ id, label }`, both non-empty, or null. */
function readChoice(value: unknown): ApplePlanChoice | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { id, label } = value as { id?: unknown; label?: unknown };
  return typeof id === "string" && id.trim() && typeof label === "string" && label.trim()
    ? { id: id.trim(), label: label.trim() }
    : null;
}

/** The simulator line, or null when it is missing, malformed or names no option or model. */
export function readApplePlanSimulatorModel(value: unknown): ApplePlanSimulatorModel | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const optionIds = Array.isArray(raw.optionIds)
    ? [...new Set(raw.optionIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0).map((id) => id.trim()))]
    : [];
  const seen = new Set<string>();
  const choices: ApplePlanChoice[] = [];
  for (const item of Array.isArray(raw.choices) ? raw.choices : []) {
    const model = readChoice(item);
    if (!model || seen.has(model.id)) continue;
    seen.add(model.id);
    choices.push(model);
    if (choices.length >= APPLE_PLAN_SIM_MODEL_CHOICES_MAX) break;
  }
  const current = readChoice(raw.current);
  if (!optionIds.length || !choices.length) return null;
  return { optionIds, current: current && seen.has(current.id) ? current : null, choices };
}

function readOnPhone(value: unknown): ApplePlanOnPhone | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const label = typeof raw.label === "string" && raw.label.trim() ? raw.label.trim() : null;
  const subtitle = typeof raw.subtitle === "string" && raw.subtitle.trim() ? raw.subtitle.trim() : null;
  const needs = cleanSteps(raw.needs);
  const setup = cleanSteps(raw.setup);
  if (!label && !subtitle && !needs && !setup) return null;
  return { ...(label ? { label } : {}), ...(subtitle ? { subtitle } : {}), ...(needs ? { needs } : {}), ...(setup ? { setup } : {}) };
}

/**
 * The answers key a closed card's receipt carries when a newer card from the
 * same chat replaced it (one open plan card per chat).
 */
export const APPLE_PLAN_CLOSED_ANSWER_KEY = "__closed" as const;
export const APPLE_PLAN_REPLACED = "replaced" as const;

export function readApplePlanCard(
  request: Pick<PendingInputRequest, "providerMetadata"> | null | undefined,
): ApplePlanCardMetadata | null {
  const raw = request?.providerMetadata?.[APPLE_PLAN_CARD_METADATA_KEY];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const entry = raw as Record<string, unknown>;
  if (entry.v !== 1) return null;
  const planId = typeof entry.planId === "string" ? entry.planId.trim() : "";
  const intent = isMobilePlanIntent(entry.intent) ? entry.intent : null;
  const question = typeof entry.question === "string" ? entry.question.trim() : "";
  const questionNarrow = typeof entry.questionNarrow === "string" ? entry.questionNarrow.trim() : "";
  const appName = typeof entry.appName === "string" ? entry.appName.trim() : "";
  if (!planId || !intent || !question) return null;

  const rawOptions = Array.isArray(entry.options) ? entry.options : [];
  const options: ApplePlanCardOption[] = [];
  for (const item of rawOptions) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const opt = item as Record<string, unknown>;
    const id = typeof opt.id === "string" ? opt.id.trim() : "";
    const label = typeof opt.label === "string" ? opt.label.trim() : "";
    const subtitle = typeof opt.subtitle === "string" ? opt.subtitle.trim() : "";
    const costKind = opt.costKind === "credits" ? "credits" : opt.costKind === "free" ? "free" : null;
    const costBadge = typeof opt.costBadge === "string" ? opt.costBadge.trim() : "";
    const needs = Array.isArray(opt.needs)
      ? opt.needs.filter((step): step is string => typeof step === "string" && step.trim().length > 0).map((step) => step.trim()).slice(0, 8)
      : [];
    if (!id || !label || !costKind) continue;
    const onPhone = readOnPhone(opt.onPhone);
    const team = readChoice(opt.team);
    options.push({
      id,
      label,
      subtitle,
      ...(needs.length ? { needs } : {}),
      ...(typeof opt.eta === "string" && opt.eta.trim() ? { eta: opt.eta.trim() } : {}),
      ...(opt.costOutside === true ? { costOutside: true } : {}),
      costKind,
      costBadge: costBadge || (costKind === "free" ? "Free" : "Uses credits"),
      recommended: opt.recommended === true,
      requiresSpendConsent: opt.requiresSpendConsent === true,
      ...(typeof opt.unavailable === "string" && opt.unavailable.trim() ? { unavailable: opt.unavailable.trim() } : {}),
      ...(Array.isArray(opt.setup) && opt.setup.some((step) => typeof step === "string" && step.trim())
        ? { setup: opt.setup.filter((step): step is string => typeof step === "string" && step.trim().length > 0).map((step) => step.trim()).slice(0, 10) }
        : {}),
      ...(typeof opt.outsideReady === "boolean" ? { outsideReady: opt.outsideReady } : {}),
      ...(onPhone ? { onPhone } : {}),
      ...(team ? { team } : {}),
      ...(typeof opt.machineKey === "string" && opt.machineKey.trim() ? { machineKey: opt.machineKey.trim() } : {}),
      ...(opt.canAlwaysAllowChecks === true ? { canAlwaysAllowChecks: true } : {}),
      ...(opt.fix === true ? { fix: true } : {}),
      ...(opt.publishes === true ? { publishes: true } : {}),
      ...(typeof opt.place === "string" && opt.place.trim() ? { place: opt.place.trim() } : {}),
      ...(typeof opt.priceKey === "string" && opt.priceKey.trim() ? { priceKey: opt.priceKey.trim() } : {}),
      ...(typeof opt.platform === "string" && opt.platform.trim() ? { platform: opt.platform.trim() } : {}),
    });
  }
  if (options.length === 0) return null;

  const notice = typeof entry.notice === "string" && entry.notice.trim() ? entry.notice.trim() : null;
  const explainer = typeof entry.explainer === "string" && entry.explainer.trim() ? entry.explainer.trim() : null;
  const checklist: ApplePlanCardCheck[] = [];
  for (const item of Array.isArray(entry.checklist) ? entry.checklist.slice(0, 8) : []) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const check = item as Record<string, unknown>;
    const label = typeof check.label === "string" ? check.label.trim() : "";
    if (!label) continue;
    const fixOptionId = typeof check.fixOptionId === "string" && check.fixOptionId.trim() ? check.fixOptionId.trim() : null;
    const fixLabel = typeof check.fixLabel === "string" && check.fixLabel.trim() ? check.fixLabel.trim() : null;
    checklist.push({ label, ok: check.ok === true, ...(fixOptionId ? { fixOptionId } : {}), ...(fixLabel ? { fixLabel } : {}) });
  }
  const receipt = typeof entry.receipt === "string" && entry.receipt.trim() ? entry.receipt.trim() : null;
  const simulatorModel = readApplePlanSimulatorModel(entry.simulatorModel);
  const where = readDevicePickCardInfo(entry.where);
  const rememberScopeLabel = typeof entry.rememberScopeLabel === "string" && entry.rememberScopeLabel.trim()
    ? entry.rememberScopeLabel.trim()
    : "Use this next time";
  const defaultSpendCapMinutes = typeof entry.defaultSpendCapMinutes === "number" && Number.isFinite(entry.defaultSpendCapMinutes) && entry.defaultSpendCapMinutes > 0
    ? Math.round(entry.defaultSpendCapMinutes)
    : APPLE_PLAN_DEFAULT_SPEND_CAP_MIN_PER_DAY;

  return {
    v: 1,
    planId,
    intent,
    question,
    ...(questionNarrow ? { questionNarrow } : {}),
    ...(appName ? { appName } : {}),
    ...(notice ? { notice } : {}),
    ...(explainer ? { explainer } : {}),
    ...(checklist.length ? { checklist } : {}),
    options,
    canRemember: entry.canRemember === true,
    rememberScopeLabel,
    defaultSpendCapMinutes,
    ...(receipt ? { receipt } : {}),
    ...(simulatorModel ? { simulatorModel } : {}),
    ...(where ? { where } : {}),
  };
}
