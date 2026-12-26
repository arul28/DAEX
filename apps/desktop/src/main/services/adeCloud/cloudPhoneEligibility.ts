import {
  CLOUD_PHONE_DEFAULT_SLOT,
  CLOUD_PHONE_RECENT_SHOWN,
  cloudPhoneAbilitiesOf,
  normalizeCloudPhoneSlot,
  type CloudPhoneAbility,
  type CloudPhoneToolchain,
} from "../../../../../account-directory/src/cloud/contract";
import {
  CLOUD_PHONE_IDLE_SECONDS,
  CLOUD_PHONE_MAX_MINUTES,
  cloudPhoneIdleSecondsOf,
  type CloudPhoneStatusView,
} from "../../../shared/cloudPhone";
import type { MobilePlanIntent, AppleAppStack } from "../../../shared/applePlan";
import type { ApplePlanPrefsStore, EvaluatedSpendConsent } from "../apple/applePlanPrefs";
import type { CloudAccountStatus } from "./cloudAccountStatus";

/**
 * Ability-based Cloud iPhone eligibility, authoritative daily UTC usage,
 * daily spend-cap enforcement, and per-slot provenance helpers.
 *
 * Designed as pure, typed facts and functions consumed by `applePlanRuntime.ts`,
 * `registry.ts` (session start & extend enforcement), and Wave 2's `applePlanResolver.ts`.
 */

export type CloudPhoneCapabilityVerdict =
  | { eligible: true; reason: "ok" }
  | {
      eligible: false;
      reason:
        | "unavailable"
        | "out_of_credits"
        | "busy"
        | "human_hold"
        | "plan_required"
        | "unknown_plan"
        | "lacks_ability"
        | "toolchain_gap"
        | "unsupported_stack";
      missingAbility?: CloudPhoneAbility;
    };

export type CloudPhoneActiveSessionFact = {
  phoneId: string;
  slot: string;
  state: string;
  device: string;
  holderChatSessionId: string | null;
  /** True when this brain knows the chat that started or last drove this session. */
  knownHolder: boolean;
  /** True when a live phone exists with no known holder on this brain (started elsewhere / pre-restart). */
  unknownProvenance: boolean;
  /** True when a known different chat holds this slot (or headless call sees a known chat holding it). */
  busyByOther: boolean;
  idleSeconds: number;
};

export type CloudPhoneEligibilityFacts = {
  available: boolean;
  slot: string;
  planRulesId: "free" | "paid" | null;
  creditsLeft: number | null;
  extraCreditsEnabled: boolean;
  ratePerMin: number | null;
  rateLabel: string | null;
  /** Authoritative idle timeout in seconds (live phone's value when running, else default). */
  idleSeconds: number;
  /** Authoritative total Cloud iPhone usage today UTC in minutes, or null if unknown/truncated. */
  usedMinutesTodayUtc: number | null;
  abilities: readonly CloudPhoneAbility[];
  /** Reachable abilities for this slot (live phone's abilities when running, else next start's abilities + `onRequest`). */
  reachableAbilities: readonly CloudPhoneAbility[];
  lacks: readonly CloudPhoneAbility[];
  toolchains: readonly CloudPhoneToolchain[];
  activeSession: CloudPhoneActiveSessionFact | null;
  humanHoldActive: boolean;
  reason: string | null;
  /** Separated capability verdicts grounded in live abilities, toolchains, and plan rules (H7). */
  capabilities: {
    /** Expo Go over live reverse tunnel (supported on both NoMac and Revyl, Free & Paid). */
    expoGoPreview: CloudPhoneCapabilityVerdict;
    /** Ordinary SwiftUI / Xcode simulator compilation (Kind A — supported on Free & Paid via NoMac). */
    nativeCompile: CloudPhoneCapabilityVerdict;
    /** Metal shader compilation (requires a toolchain without a `metal` gap; paid fallback if Free lacks it). */
    nativeMetalCompile: CloudPhoneCapabilityVerdict;
    /** Expo native prebuild + Xcode compilation (requires build runner without `expo` gap; Paid plan only). */
    expoCompile: CloudPhoneCapabilityVerdict;
    /** XCTest suites for native Xcode projects (supported on Free & Paid when `tests` ability is available). */
    xcTest: CloudPhoneCapabilityVerdict;
    /** Signed App Store / TestFlight cloud release (0 phone minutes, Paid plan only). */
    signedRelease: CloudPhoneCapabilityVerdict;
    /** Unsigned ARM64 `.ipa` runner build for AppDrop / local install (0 phone minutes, Free & Paid). */
    unsignedIpa: CloudPhoneCapabilityVerdict;
  };
  /** Live debug & control capabilities derived directly from `abilities`. */
  debugTools: {
    tunnel: boolean;
    storekit: boolean;
    tests: boolean;
    network: boolean;
    a11yAudit: boolean;
    a11ySettings: boolean;
    deviceState: boolean;
  };
};

export type CloudPhoneEligibilityInputOptions = {
  slot?: string | null;
  chatSessionId?: string | null;
  humanHoldActive?: boolean;
  nowMs?: number;
};

/**
 * Computes today's UTC Cloud iPhone usage in minutes.
 *
 * Prefers the server's authoritative `usageTodayUtc` (which sums ALL account sessions
 * overlapping today UTC without truncation). Falls back to `recent` for older servers,
 * failing closed (`null`) when `recent` hit its 10-entry cap within today UTC.
 */
export function measureAuthoritativeCloudIphoneMinutesTodayUtc(
  phoneStatus: CloudPhoneStatusView | null,
  nowMs: number = Date.now(),
): number | null {
  if (!phoneStatus) return null;
  const authoritative = phoneStatus.usageTodayUtc;
  if (
    authoritative
    && typeof authoritative.minutes === "number"
    && Number.isFinite(authoritative.minutes)
    && authoritative.minutes >= 0
  ) {
    return Math.round(authoritative.minutes * 10) / 10;
  }
  const recent = phoneStatus.recent;
  if (!Array.isArray(recent)) {
    // Older server without `recent`: only safe to return 0 when period usage is literally 0.
    return phoneStatus.minutes?.used === 0 ? 0 : null;
  }
  const startOfUtcDayMs = Date.UTC(
    new Date(nowMs).getUTCFullYear(),
    new Date(nowMs).getUTCMonth(),
    new Date(nowMs).getUTCDate(),
  );

  // If `recent` hit its cap (10 entries, newest first) and even the oldest entry overlaps today UTC,
  // earlier sessions from today may have been truncated — fail closed!
  if (recent.length >= CLOUD_PHONE_RECENT_SHOWN) {
    const oldest = recent[recent.length - 1];
    if (!oldest) return null;
    const oldestStartedMs = typeof oldest.startedAt === "number" ? oldest.startedAt : Number.NaN;
    const oldestEndedMs = typeof oldest.endedAt === "number" ? oldest.endedAt : null;
    if (
      !Number.isFinite(oldestStartedMs)
      || oldestStartedMs >= startOfUtcDayMs
      || oldestEndedMs === null
      || oldestEndedMs >= startOfUtcDayMs
    ) {
      return null;
    }
  }

  let totalSeconds = 0;
  for (const rec of recent) {
    if (!rec || typeof rec !== "object") continue;
    const startedMs = typeof rec.startedAt === "number" ? rec.startedAt : Number.NaN;
    if (!Number.isFinite(startedMs)) continue;
    const endedMs = typeof rec.endedAt === "number" && Number.isFinite(rec.endedAt) ? rec.endedAt : null;
    const overlapsToday = startedMs >= startOfUtcDayMs || endedMs === null || endedMs >= startOfUtcDayMs;
    if (!overlapsToday) continue;

    const rawSeconds = typeof rec.seconds === "number" && Number.isFinite(rec.seconds) && rec.seconds > 0
      ? rec.seconds
      : typeof rec.minutes === "number" && Number.isFinite(rec.minutes) && rec.minutes > 0
        ? rec.minutes * 60
        : 0;
    if (rawSeconds <= 0) continue;
    if (startedMs < startOfUtcDayMs) {
      // Session crossed UTC midnight: count only today's elapsed portion, bounded by total billed seconds.
      const effectiveEndMs = endedMs ?? nowMs;
      const todayOverlapSeconds = Math.max(0, Math.round((effectiveEndMs - startOfUtcDayMs) / 1000));
      totalSeconds += Math.min(rawSeconds, todayOverlapSeconds);
    } else {
      totalSeconds += rawSeconds;
    }
  }
  return Math.round((totalSeconds / 60) * 10) / 10;
}

/**
 * Resolves live ability-based Cloud iPhone eligibility facts from server status + account status.
 *
 * Key invariants (Squad 4 H7 / H11):
 * - Ordinary SwiftUI / Xcode builds (`nativeCompile`) and XCTest (`xcTest`) work on Free AND Paid plans
 *   whenever the phone is available, has credits, is not held by another chat/human, and has the needed ability.
 * - Expo native compilation (`expoCompile`) and signed releases (`signedRelease`) require a confirmed `"paid"` plan
 *   (unknown subscription status `planRulesId === null` fails closed as `"unknown_plan"`, never treated as paid!).
 * - Unsigned ARM64 `.ipa` runner builds (`unsignedIpa`) spend 0 Cloud iPhone minutes and work on Free & Paid plans.
 * - Active session provenance distinguishes known holders from unknown-provenance sessions started elsewhere.
 */
export function computeCloudPhoneEligibility(
  phoneStatus: CloudPhoneStatusView | null,
  cloudStatus: CloudAccountStatus | null,
  options: CloudPhoneEligibilityInputOptions = {},
): CloudPhoneEligibilityFacts {
  const slot = normalizeCloudPhoneSlot(options.slot) ?? CLOUD_PHONE_DEFAULT_SLOT;
  const chatSessionId = options.chatSessionId ?? null;
  const humanHoldActive = options.humanHoldActive === true;
  const nowMs = options.nowMs ?? Date.now();

  const creditsLeft = cloudStatus?.hours ? cloudStatus.hours.left : (phoneStatus?.minutes?.left ?? null);
  const extraCreditsEnabled = cloudStatus?.hours?.extraHours?.enabled === true;
  const planRulesId = cloudStatus?.plan?.rulesId ?? null;
  const creditScale = cloudStatus?.pricing?.creditScale ?? 1;
  const rawRatePerMin = cloudStatus?.credits?.iphonePerMinute ?? null;
  const ratePerMin = typeof rawRatePerMin === "number" && Number.isFinite(rawRatePerMin)
    ? Math.round(rawRatePerMin * creditScale * 1000) / 1000
    : null;
  const rateLabel = cloudStatus?.iphone?.rate
    ?? cloudStatus?.pricing?.iphone?.price
    ?? (ratePerMin != null
      ? `${ratePerMin} credit${ratePerMin === 1 ? "" : "s"}/min`
      : null);

  const available = phoneStatus?.supported === true || phoneStatus?.access === "on";
  const abilities = phoneStatus?.abilities ? cloudPhoneAbilitiesOf(phoneStatus.abilities) : [];
  const onRequest = phoneStatus?.onRequest ? cloudPhoneAbilitiesOf(phoneStatus.onRequest) : [];
  const lacks = phoneStatus?.lacks ? cloudPhoneAbilitiesOf(phoneStatus.lacks) : [];
  const toolchains = Array.isArray(phoneStatus?.toolchains) ? phoneStatus.toolchains : [];

  const livePhone = phoneStatus?.phone && phoneStatus.phone.state !== "ended" ? phoneStatus.phone : null;
  const holderChat = phoneStatus?.chatSessionId ?? null;
  const busyByOther = Boolean(livePhone && holderChat && holderChat !== chatSessionId);
  const idleSeconds = livePhone ? cloudPhoneIdleSecondsOf(livePhone) : CLOUD_PHONE_IDLE_SECONDS;

  const activeSession: CloudPhoneActiveSessionFact | null = livePhone
    ? {
        phoneId: livePhone.id,
        slot: normalizeCloudPhoneSlot(livePhone.slot) ?? slot,
        state: livePhone.state,
        device: String(livePhone.device),
        holderChatSessionId: holderChat,
        knownHolder: Boolean(holderChat),
        unknownProvenance: !holderChat,
        busyByOther,
        idleSeconds,
      }
    : null;

  // Reachable abilities for this slot: when a phone is live, only the live phone's abilities;
  // when idle, the next start's abilities plus any on-request abilities allowed on this plan.
  const reachableAbilities = new Set<CloudPhoneAbility>(livePhone ? abilities : [...abilities, ...onRequest]);
  const hasAbility = (ability: CloudPhoneAbility): boolean => {
    if (abilities.length === 0 && lacks.length === 0) return available;
    if (reachableAbilities.has(ability)) return true;
    return available && !lacks.includes(ability) && abilities.length === 0;
  };

  const phoneMinutesLeft = phoneStatus?.minutes?.left ?? null;
  const phoneSessionGate = (): CloudPhoneCapabilityVerdict => {
    if (!available) return { eligible: false, reason: "unavailable" };
    if (humanHoldActive) return { eligible: false, reason: "human_hold" };
    if (
      !extraCreditsEnabled
      && ((creditsLeft !== null && creditsLeft <= 0) || (phoneMinutesLeft !== null && phoneMinutesLeft <= 0))
    ) {
      return { eligible: false, reason: "out_of_credits" };
    }
    if (busyByOther) return { eligible: false, reason: "busy" };
    return { eligible: true, reason: "ok" };
  };

  const basePhone = phoneSessionGate();

  const expoGoPreview: CloudPhoneCapabilityVerdict = !basePhone.eligible
    ? basePhone
    : !hasAbility("tunnel")
      ? { eligible: false, reason: "lacks_ability", missingAbility: "tunnel" }
      : { eligible: true, reason: "ok" };

  // Ordinary SwiftUI / Xcode builds run on NoMac (Free & Paid) as well as Revyl (Paid).
  const nativeCompile: CloudPhoneCapabilityVerdict = !basePhone.eligible
    ? basePhone
    : { eligible: true, reason: "ok" };

  // Metal builds succeed if any available toolchain does not lack `metal`.
  const allToolchainsLackMetal = toolchains.length > 0 && toolchains.every((tc) => tc.lacks?.includes("metal"));
  const nativeMetalCompile: CloudPhoneCapabilityVerdict = !basePhone.eligible
    ? basePhone
    : allToolchainsLackMetal
      ? planRulesId === "free"
        ? { eligible: false, reason: "plan_required" }
        : { eligible: false, reason: "toolchain_gap" }
      : { eligible: true, reason: "ok" };

  // Expo native compilation requires build runners (Paid plan only; fail closed when plan is unknown).
  const allToolchainsLackExpo = toolchains.length > 0 && toolchains.every((tc) => tc.lacks?.includes("expo"));
  const expoCompile: CloudPhoneCapabilityVerdict = !basePhone.eligible
    ? basePhone
    : planRulesId === "free"
      ? { eligible: false, reason: "plan_required" }
      : planRulesId !== "paid"
        ? { eligible: false, reason: "unknown_plan" }
        : allToolchainsLackExpo
          ? { eligible: false, reason: "toolchain_gap" }
          : { eligible: true, reason: "ok" };

  // XCTest runs on NoMac (Free & Paid) whenever `tests` ability is available on this slot/plan.
  const xcTest: CloudPhoneCapabilityVerdict = !basePhone.eligible
    ? basePhone
    : !hasAbility("tests")
      ? { eligible: false, reason: "lacks_ability", missingAbility: "tests" }
      : { eligible: true, reason: "ok" };

  // Signed App Store release runs on cloud build runners (0 phone minutes, Paid plan only; fail closed on unknown plan).
  const signedRelease: CloudPhoneCapabilityVerdict = !available
    ? { eligible: false, reason: "unavailable" }
    : planRulesId === "free"
      ? { eligible: false, reason: "plan_required" }
      : planRulesId !== "paid"
        ? { eligible: false, reason: "unknown_plan" }
        : { eligible: true, reason: "ok" };

  // Unsigned ARM64 `.ipa` runner spends 0 phone minutes and is available on Free & Paid plans.
  const unsignedIpa: CloudPhoneCapabilityVerdict = !available
    ? { eligible: false, reason: "unavailable" }
    : { eligible: true, reason: "ok" };

  return {
    available,
    slot,
    planRulesId,
    creditsLeft,
    extraCreditsEnabled,
    ratePerMin,
    rateLabel,
    idleSeconds,
    usedMinutesTodayUtc: measureAuthoritativeCloudIphoneMinutesTodayUtc(phoneStatus, nowMs),
    abilities,
    reachableAbilities: [...reachableAbilities],
    lacks,
    toolchains,
    activeSession,
    humanHoldActive,
    reason: phoneStatus?.reason ?? null,
    capabilities: {
      expoGoPreview,
      nativeCompile,
      nativeMetalCompile,
      expoCompile,
      xcTest,
      signedRelease,
      unsignedIpa,
    },
    debugTools: {
      tunnel: hasAbility("tunnel"),
      storekit: hasAbility("storekit"),
      tests: hasAbility("tests"),
      network: hasAbility("network"),
      a11yAudit: hasAbility("a11yAudit"),
      a11ySettings: hasAbility("a11ySettings"),
      deviceState: hasAbility("deviceState"),
    },
  };
}

/**
 * Evaluates whether a specific Apple planning operation can run on the DAEX Cloud iPhone,
 * separating ordinary SwiftUI compilation/XCTest (Kind A, Free + Paid) from Expo compilation
 * and signed releases (Paid only), and excluding Expo XCTest where the backend refuses it.
 */
export function evaluateCloudPhoneOperationEligibility(
  facts: CloudPhoneEligibilityFacts,
  op: {
    intent: MobilePlanIntent;
    appStack: AppleAppStack;
    needsMetal?: boolean;
    requiredAbilities?: readonly CloudPhoneAbility[];
  },
): CloudPhoneCapabilityVerdict {
  const isExpoStack = op.appStack === "expo-go-compatible" || op.appStack === "native-expo";
  let verdict: CloudPhoneCapabilityVerdict;

  if (op.intent === "ship") {
    verdict = facts.capabilities.signedRelease;
  } else if (op.intent === "test") {
    if (isExpoStack) {
      return { eligible: false, reason: "unsupported_stack" };
    }
    verdict = op.needsMetal && !facts.capabilities.nativeMetalCompile.eligible
      ? facts.capabilities.nativeMetalCompile
      : facts.capabilities.xcTest;
  } else if (op.intent === "preview") {
    if (op.appStack === "expo-go-compatible") {
      verdict = facts.capabilities.expoGoPreview;
    } else if (op.appStack === "native-expo") {
      verdict = facts.capabilities.expoCompile;
    } else if (op.needsMetal) {
      verdict = facts.capabilities.nativeMetalCompile;
    } else {
      verdict = facts.capabilities.nativeCompile;
    }
  } else {
    // `share` / `my-iphone`: unsigned IPA route is available on Free & Paid; signed release requires Paid.
    verdict = facts.capabilities.unsignedIpa;
  }

  if (!verdict.eligible) return verdict;

  if (op.requiredAbilities?.length) {
    const allowed = new Set<CloudPhoneAbility>(facts.reachableAbilities);
    for (const needed of op.requiredAbilities) {
      if (facts.reachableAbilities.length > 0 ? !allowed.has(needed) : facts.lacks.includes(needed)) {
        return { eligible: false, reason: "lacks_ability", missingAbility: needed };
      }
    }
  }

  return verdict;
}

export type CloudPhoneDailySpendCapResult = {
  /** Whether a non-expired daily spend-cap grant exists for this project/lane. */
  enforced: boolean;
  /** Whether the requested start or extension is allowed under the daily spend cap. */
  allowed: boolean;
  /** Configured daily cap in minutes (null if no active grant exists). */
  capMinutesPerDay: number | null;
  /** Authoritative minutes already used today UTC (null if unknown). */
  usedMinutesTodayUtc: number | null;
  /** Remaining daily minutes available today UTC (null if no cap or usage unknown). */
  remainingMinutesToday: number | null;
  /** Whole-minute ceiling to pass as `maxMinutes` when starting or extending (null if uncapped). */
  maxSessionMinutes: number | null;
  /** Human-readable refusal reason when `allowed === false`. */
  refusalReason: string | null;
  /** Underlying evaluated consent from `ApplePlanPrefsStore`. */
  evaluated: EvaluatedSpendConsent;
};

/**
 * Evaluates the project/lane's saved `cloud_iphone` daily spend cap (`apple_spend_consents`)
 * against authoritative today-UTC usage for both session starts and session extensions (H10).
 *
 * - If NO non-expired `cloud_iphone` spend cap grant is saved: `enforced = false, allowed = true`
 *   (ordinary session approval cards and account credit limits still apply).
 * - If a non-expired grant IS saved:
 *   - Unknown usage (`usedMinutesTodayUtc === null`) fails closed (`allowed = false`).
 *   - Exhausted cap (`usedMinutesTodayUtc >= capMinutesPerDay`) fails closed (`allowed = false`).
 *   - For extensions (`requestedMinutes`), requesting more than `remainingMinutesToday` fails closed.
 *   - When allowed, returns `maxSessionMinutes = Math.max(1, Math.min(CLOUD_PHONE_MAX_MINUTES, Math.floor(remainingMinutesToday)))`
 *     so the live phone's `stop_at` on the server is strictly bounded by the remaining daily cap!
 */
export function evaluateCloudPhoneDailySpendCap(input: {
  prefs: Pick<ApplePlanPrefsStore, "getSpendConsent">;
  projectId: string | null;
  laneId: string | null;
  phoneStatus: CloudPhoneStatusView | null;
  requestedMinutes?: number | null;
  /** True when reattaching/reusing an already-live session on this slot (must not double-count this slot's own committed seconds). */
  reusingLiveSlot?: boolean;
  /** Optional stricter daily cap ceiling (e.g., minimum of project and untrusted caller lane caps). */
  strictestCapMinutes?: number | null;
  nowMs?: number;
}): CloudPhoneDailySpendCapResult {
  const usedMinutesTodayUtc = measureAuthoritativeCloudIphoneMinutesTodayUtc(input.phoneStatus, input.nowMs ?? Date.now());
  const evaluated = input.prefs.getSpendConsent({
    projectId: input.projectId,
    laneId: input.laneId,
    resource: "cloud_iphone",
    usedMinutesToday: usedMinutesTodayUtc,
  });

  // No non-expired spend-cap consent configured for this project/lane.
  const baseCap = evaluated.consent && !evaluated.expired ? evaluated.consent.capMinutesPerDay : null;
  const overrideCap = typeof input.strictestCapMinutes === "number" && Number.isFinite(input.strictestCapMinutes) && input.strictestCapMinutes >= 1
    ? Math.floor(input.strictestCapMinutes)
    : null;
  const cap = baseCap !== null && overrideCap !== null
    ? Math.min(baseCap, overrideCap)
    : (baseCap ?? overrideCap);
  if (cap === null) {
    return {
      enforced: false,
      allowed: true,
      capMinutesPerDay: null,
      usedMinutesTodayUtc,
      remainingMinutesToday: null,
      maxSessionMinutes: null,
      refusalReason: null,
      evaluated,
    };
  }
  // Require authoritative server-reported `usageTodayUtc` when enforcing a daily spend cap so
  // older servers (which ignore `maxMinutes` and truncate `recent` at 10) always fail closed.
  const authoritative = input.phoneStatus?.usageTodayUtc;
  const hasAuthoritativeSeconds = Boolean(
    authoritative
    && typeof authoritative.seconds === "number"
    && Number.isFinite(authoritative.seconds)
    && authoritative.seconds >= 0,
  );
  if (!hasAuthoritativeSeconds || usedMinutesTodayUtc === null) {
    return {
      enforced: true,
      allowed: false,
      capMinutesPerDay: cap,
      usedMinutesTodayUtc,
      remainingMinutesToday: null,
      maxSessionMinutes: 0,
      refusalReason: `Your saved DAEX Cloud iPhone daily spend cap (${cap} min/day) could not be verified because authoritative today-UTC usage is unavailable. Clear or raise the cap in Apple Plan preferences, or start it manually.`,
      evaluated,
    };
  }

  const capSeconds = Math.floor(cap * 60);
  const usedSeconds = Math.max(0, Math.floor(authoritative!.seconds));
  const committedSeconds = typeof authoritative!.committedSeconds === "number"
    && Number.isFinite(authoritative!.committedSeconds)
    && authoritative!.committedSeconds >= usedSeconds
      ? Math.floor(authoritative!.committedSeconds)
      : usedSeconds;

  // Reattaching/reusing an already-live session on THIS slot: exclude this slot's own already-committed
  // remaining seconds so a capped session can reconnect cleanly without refusing itself or shortening its stop_at.
  if (input.reusingLiveSlot === true && input.requestedMinutes == null) {
    const slotRemainingSeconds = typeof authoritative!.slotRemainingSeconds === "number"
      && Number.isFinite(authoritative!.slotRemainingSeconds)
      && authoritative!.slotRemainingSeconds > 0
        ? Math.floor(authoritative!.slotRemainingSeconds)
        : 0;
    const otherCommittedSeconds = Math.max(usedSeconds, committedSeconds - slotRemainingSeconds);
    const allowedForSlotSeconds = Math.max(0, capSeconds - otherCommittedSeconds);
    const remainingTenths = Math.round((Math.max(0, capSeconds - committedSeconds) / 60) * 10) / 10;
    if (slotRemainingSeconds <= allowedForSlotSeconds) {
      // Live session already fits within the daily cap: allow reattach without shortening its deadline.
      return {
        enforced: true,
        allowed: true,
        capMinutesPerDay: cap,
        usedMinutesTodayUtc,
        remainingMinutesToday: remainingTenths,
        maxSessionMinutes: null,
        refusalReason: null,
        evaluated,
      };
    }
    if (allowedForSlotSeconds < 60) {
      return {
        enforced: true,
        allowed: false,
        capMinutesPerDay: cap,
        usedMinutesTodayUtc,
        remainingMinutesToday: 0,
        maxSessionMinutes: 0,
        refusalReason: `Today's DAEX Cloud iPhone daily spend cap (${cap} min/day) has been reached (${usedMinutesTodayUtc.toFixed(1)} min used today UTC). Increase or clear the cap in Apple Plan preferences, or start it manually.`,
        evaluated,
      };
    }
    // Live session's remaining time exceeds the daily cap (e.g., started uncapped): tighten down to remaining budget.
    return {
      enforced: true,
      allowed: true,
      capMinutesPerDay: cap,
      usedMinutesTodayUtc,
      remainingMinutesToday: Math.round((allowedForSlotSeconds / 60) * 10) / 10,
      maxSessionMinutes: Math.max(1, Math.min(CLOUD_PHONE_MAX_MINUTES, Math.floor(allowedForSlotSeconds / 60))),
      refusalReason: null,
      evaluated,
    };
  }

  const uncommittedSeconds = Math.max(0, capSeconds - committedSeconds);
  const remainingWholeMinutes = Math.floor(uncommittedSeconds / 60);
  const remainingTenths = Math.round((uncommittedSeconds / 60) * 10) / 10;

  if (uncommittedSeconds < 60) {
    return {
      enforced: true,
      allowed: false,
      capMinutesPerDay: cap,
      usedMinutesTodayUtc,
      remainingMinutesToday: remainingTenths,
      maxSessionMinutes: 0,
      refusalReason: `Today's DAEX Cloud iPhone daily spend cap (${cap} min/day) has been reached (${usedMinutesTodayUtc.toFixed(1)} min used; ${Math.round((committedSeconds / 60) * 10) / 10} min committed today UTC). Increase or clear the cap in Apple Plan preferences, or start it manually.`,
      evaluated,
    };
  }

  if (
    typeof input.requestedMinutes === "number"
    && Number.isFinite(input.requestedMinutes)
    && Math.ceil(input.requestedMinutes * 60) > uncommittedSeconds
  ) {
    return {
      enforced: true,
      allowed: false,
      capMinutesPerDay: cap,
      usedMinutesTodayUtc,
      remainingMinutesToday: remainingTenths,
      maxSessionMinutes: remainingWholeMinutes,
      refusalReason: `Extending by ${Math.round(input.requestedMinutes)} min would exceed today's DAEX Cloud iPhone daily spend cap (${cap} min/day; ${remainingWholeMinutes} min remaining today UTC). Pass --minutes ${remainingWholeMinutes} or raise the cap.`,
      evaluated,
    };
  }

  return {
    enforced: true,
    allowed: true,
    capMinutesPerDay: cap,
    usedMinutesTodayUtc,
    remainingMinutesToday: remainingTenths,
    maxSessionMinutes: Math.max(1, Math.min(CLOUD_PHONE_MAX_MINUTES, remainingWholeMinutes)),
    refusalReason: null,
    evaluated,
  };
}
