import type { PendingInputRequest } from "./types/chat";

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
  "target_app",
  "physical_iphone_udid",
  "apple_team_id",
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
export type ApplePlanPrefSource = "chat-override" | "lane-default" | "project-default" | "resolver-default";
export type ApplePlanWriterKind = "plan-ask-card" | "question-card" | "device-picker";

export type ApplePlanPreference = {
  projectId: string;
  laneId: string | null;
  slot: ApplePlanPrefSlot;
  value: string;
  label: string | null;
  updatedAt: string;
  updatedBy: ApplePlanWriterKind;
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
};

export type ApplePlanCloudIphoneKindA = "ok" | "busy" | "out-of-credits" | "unavailable";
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
  };
  preferences: {
    chatOverride: {
      ios: string | null;
    };
    laneDefaults: Partial<Record<ApplePlanPrefSlot, ApplePlanPreference>>;
    projectDefaults: Partial<Record<ApplePlanPrefSlot, ApplePlanPreference>>;
    resolved: Partial<Record<ApplePlanPrefSlot, { value: string; source: ApplePlanPrefSource }>>;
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
  source: "auto" | "saved-pref" | "user-card" | "headless-fallback";
  remembered?: boolean;
  spendConsentGranted?: boolean;
  /** The person confirmed this run's credit cost on the card. */
  creditsConfirmed?: boolean;
  declined?: boolean;
};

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

export type MobilePlan = {
  schemaVersion: typeof MOBILE_PLAN_SCHEMA_VERSION;
  planId: string;
  generatedAt: string;
  validUntil: string;
  intent: MobilePlanIntent;
  mode: "auto" | "ask" | "block";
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
  /** The card's note in plain words, when `why` carries agent-only detail. */
  cardNotice?: string | null;
};

export type MobilePlanAnswerWait = {
  state: "waiting" | "closed";
  /** When the open card stops taking answers. Null once it closed. */
  answerableUntil: string | null;
  message: string;
  /**
   * `waiting` only: the safe choice the agent may go ahead with while the
   * card stays open (`fallbackOptionId`: free, publishes nothing). Never a
   * paid one; null when there is none, and the agent waits for the person.
   */
  freeDefaultOptionId?: string | null;
};

export type ApplePlanRequestArgs = {
  intent: MobilePlanIntent;
  ask?: boolean;
  path?: string | null;
  laneId?: string | null;
  chatSessionId?: string | null;
  planId?: string | null;
  surface?: AppleRequesterSurfaceKind | null;
  timeoutMs?: number;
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

export const APPLE_PLAN_DEFAULT_SPEND_CAP_MIN_PER_DAY = 60;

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
  /** The outside account the badge names is already connected ("Apple account connected"). */
  outsideReady?: boolean;
  /** The account machine this option runs on, for its usual icon and color. */
  machineKey?: string;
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
};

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
      ...(opt.outsideReady === true ? { outsideReady: true } : {}),
      ...(typeof opt.machineKey === "string" && opt.machineKey.trim() ? { machineKey: opt.machineKey.trim() } : {}),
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
  const rememberScopeLabel = typeof entry.rememberScopeLabel === "string" && entry.rememberScopeLabel.trim()
    ? entry.rememberScopeLabel.trim()
    : "Remember for this workspace";
  const defaultSpendCapMinutes = typeof entry.defaultSpendCapMinutes === "number" && Number.isFinite(entry.defaultSpendCapMinutes) && entry.defaultSpendCapMinutes > 0
    ? Math.round(entry.defaultSpendCapMinutes)
    : APPLE_PLAN_DEFAULT_SPEND_CAP_MIN_PER_DAY;

  return {
    v: 1,
    planId,
    intent,
    question,
    ...(notice ? { notice } : {}),
    ...(explainer ? { explainer } : {}),
    ...(checklist.length ? { checklist } : {}),
    options,
    canRemember: entry.canRemember === true,
    rememberScopeLabel,
    defaultSpendCapMinutes,
  };
}
