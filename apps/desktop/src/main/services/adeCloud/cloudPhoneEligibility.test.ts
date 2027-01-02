import { describe, expect, it } from "vitest";
import type { CloudPhoneStatusView } from "../../../shared/cloudPhone";
import type { CloudAccountStatus } from "./cloudAccountStatus";
import {
  computeCloudPhoneEligibility,
  evaluateCloudPhoneDailySpendCap,
  evaluateCloudPhoneOperationEligibility,
  measureAuthoritativeCloudIphoneMinutesTodayUtc,
} from "./cloudPhoneEligibility";
import type { ApplePlanPrefsStore } from "../apple/applePlanPrefs";

function makePhoneStatus(overrides: Partial<CloudPhoneStatusView> = {}): CloudPhoneStatusView {
  return {
    access: "on",
    supported: true,
    reason: null,
    minutes: { included: 60, used: 0, left: 60 },
    phone: null,
    abilities: ["tests", "uninstall", "storekit", "locale", "timezone", "statusBar", "launchEnv", "foldBook", "tunnel"],
    lacks: ["perf", "shake", "orientation", "pinch", "network", "a11yAudit", "a11ySettings", "deviceState"],
    capabilities: [],
    toolchains: [{ xcode: "27.2", sdk: "iOS 27.2", buildsBeforePhone: false, lacks: ["expo"] }],
    recent: [],
    ...overrides,
  };
}

function makeCloudStatus(rulesId: "free" | "paid" | null, creditsLeft = 100): CloudAccountStatus {
  return {
    plan: rulesId ? { rulesId } : null,
    hours: { left: creditsLeft, extraHours: { enabled: false } },
    credits: { iphonePerMinute: 5 },
    pricing: { iphone: { price: "5 credits/min" } },
  } as unknown as CloudAccountStatus;
}

/** The account server's toolchains: NoMac builds on the phone and lacks Expo, the build runners lack nothing. */
const BOTH_TOOLCHAINS = [
  { xcode: "27.2", sdk: "iOS 27.2", buildsBeforePhone: false, lacks: ["expo" as const] },
  { xcode: "27.2", sdk: "iOS 27.2", buildsBeforePhone: true, lacks: [] },
];

describe("cloudPhoneEligibility (H7 / H10 / H11 contracts)", () => {
  it("gives a Free plan every compile, XCTest and release, and keeps XCTest off an Expo Go app", () => {
    const facts = computeCloudPhoneEligibility(makePhoneStatus({ freeSignedRelease: true, toolchains: BOTH_TOOLCHAINS }), makeCloudStatus("free", 30));

    expect(facts.capabilities.nativeCompile).toEqual({ eligible: true, reason: "ok" });
    expect(facts.capabilities.xcTest).toEqual({ eligible: true, reason: "ok" });
    expect(facts.capabilities.expoGoPreview).toEqual({ eligible: true, reason: "ok" });
    expect(facts.capabilities.unsignedIpa).toEqual({ eligible: true, reason: "ok" });
    expect(facts.capabilities.expoCompile).toEqual({ eligible: true, reason: "ok" });
    expect(facts.capabilities.signedRelease).toEqual({ eligible: true, reason: "ok" });

    expect(evaluateCloudPhoneOperationEligibility(facts, { intent: "preview", appStack: "swiftui-xcode" })).toEqual({ eligible: true, reason: "ok" });
    expect(evaluateCloudPhoneOperationEligibility(facts, { intent: "test", appStack: "swiftui-xcode" })).toEqual({ eligible: true, reason: "ok" });
    expect(evaluateCloudPhoneOperationEligibility(facts, { intent: "test", appStack: "expo-go-compatible" })).toEqual({ eligible: false, reason: "unsupported_stack" });
    expect(evaluateCloudPhoneOperationEligibility(facts, { intent: "preview", appStack: "native-expo" })).toEqual({ eligible: true, reason: "ok" });
    expect(evaluateCloudPhoneOperationEligibility(facts, { intent: "ship", appStack: "native-expo" })).toEqual({ eligible: true, reason: "ok" });
  });

  it("requires explicit server support for Free releases, independent of phone credits", () => {
    const release = (plan: "free" | "paid", status = makePhoneStatus()) =>
      computeCloudPhoneEligibility(status, makeCloudStatus(plan, 0)).capabilities.signedRelease;
    expect(release("free")).toEqual({ eligible: false, reason: "unavailable" });
    expect(release("paid").eligible).toBe(true);
    expect(release("free", makePhoneStatus({ freeSignedRelease: true })).eligible).toBe(true);
  });

  it("needs a known plan only for releases", () => {
    const facts = computeCloudPhoneEligibility(makePhoneStatus({ freeSignedRelease: true, toolchains: BOTH_TOOLCHAINS }), makeCloudStatus(null, 30));

    expect(facts.capabilities.nativeCompile).toEqual({ eligible: true, reason: "ok" });
    expect(facts.capabilities.expoCompile).toEqual({ eligible: true, reason: "ok" });
    expect(facts.capabilities.signedRelease).toEqual({ eligible: false, reason: "unknown_plan" });
  });

  it("prefers server-authoritative usageTodayUtc even when recent is truncated at 10 entries", () => {
    const now = Date.UTC(2026, 11, 12, 18, 0, 0);
    const tenToday = Array.from({ length: 10 }, (_, idx) => ({
      id: `p-${idx}`,
      startedAt: now - (idx + 1) * 60_000,
      endedAt: now - idx * 60_000,
      minutes: 1,
      seconds: 60,
      device: "iphone",
      ended: "stopped",
    }));

    // Older server without usageTodayUtc fails closed (null) when recent hits 10 entries today.
    expect(measureAuthoritativeCloudIphoneMinutesTodayUtc(makePhoneStatus({ recent: tenToday }), now)).toBeNull();

    // Modern server with usageTodayUtc returns exact total across >10 sessions.
    expect(measureAuthoritativeCloudIphoneMinutesTodayUtc(
      makePhoneStatus({ recent: tenToday, usageTodayUtc: { seconds: 750, minutes: 12.5 } }),
      now,
    )).toBe(12.5);
  });

  it("enforces daily spend cap on start and extend and fails closed when usage is unknown", () => {
    const makePrefs = (capMinutesPerDay: number | null, expired = false): Pick<ApplePlanPrefsStore, "getSpendConsent"> => ({
      getSpendConsent: ({ usedMinutesToday }) => {
        if (capMinutesPerDay === null) {
          return { active: false, consent: null, scope: null, expired: false, withinCap: false, usedMinutesToday: usedMinutesToday ?? null };
        }
        const known = typeof usedMinutesToday === "number" && Number.isFinite(usedMinutesToday);
        const withinCap = !expired && known && usedMinutesToday < capMinutesPerDay;
        return {
          active: withinCap,
          consent: {
            projectId: "p1",
            laneId: null,
            resource: "cloud_iphone",
            capMinutesPerDay,
            createdAt: "2026-12-01T00:00:00Z",
            updatedAt: "2026-12-01T00:00:00Z",
            expiresAt: expired ? "2026-12-02T00:00:00Z" : "2027-01-01T00:00:00Z",
            grantedBy: "plan-ask-card",
          },
          scope: "project",
          expired,
          withinCap,
          usedMinutesToday: known ? usedMinutesToday : null,
        };
      },
    });

    // Under cap: allowed with maxSessionMinutes clamped to remaining daily budget (15 - 5 = 10 min).
    const under = evaluateCloudPhoneDailySpendCap({
      prefs: makePrefs(15),
      projectId: "p1",
      laneId: null,
      phoneStatus: makePhoneStatus({ usageTodayUtc: { seconds: 300, minutes: 5, committedSeconds: 300 } }),
    });
    expect(under.enforced).toBe(true);
    expect(under.allowed).toBe(true);
    expect(under.maxSessionMinutes).toBe(10);

    // Sub-minute remainder (58s left of 15 min) cannot fund a 1-minute minimum session: refused.
    const subMinute = evaluateCloudPhoneDailySpendCap({
      prefs: makePrefs(15),
      projectId: "p1",
      laneId: null,
      phoneStatus: makePhoneStatus({ usageTodayUtc: { seconds: 842, minutes: 14, committedSeconds: 842 } }),
    });
    expect(subMinute.allowed).toBe(false);
    expect(subMinute.maxSessionMinutes).toBe(0);

    // Committed seconds from a live slot/reservation block a second slot even when elapsed seconds are low.
    const committedFull = evaluateCloudPhoneDailySpendCap({
      prefs: makePrefs(15),
      projectId: "p1",
      laneId: null,
      phoneStatus: makePhoneStatus({ usageTodayUtc: { seconds: 60, minutes: 1, committedSeconds: 900, slotRemainingSeconds: 0 } }),
    });
    expect(committedFull.allowed).toBe(false);
    expect(committedFull.maxSessionMinutes).toBe(0);

    // Reattaching to an already-capped live session on THIS slot does not double-count itself or shorten its deadline.
    const reattachCapped = evaluateCloudPhoneDailySpendCap({
      prefs: makePrefs(15),
      projectId: "p1",
      laneId: null,
      reusingLiveSlot: true,
      phoneStatus: makePhoneStatus({ usageTodayUtc: { seconds: 300, minutes: 5, committedSeconds: 900, slotRemainingSeconds: 600 } }),
    });
    expect(reattachCapped.allowed).toBe(true);
    expect(reattachCapped.maxSessionMinutes).toBeNull();

    // Reattaching to an uncapped 120-min live session under a 15-min cap tightens it to the remaining budget (10 min).
    const reattachUncapped = evaluateCloudPhoneDailySpendCap({
      prefs: makePrefs(15),
      projectId: "p1",
      laneId: null,
      reusingLiveSlot: true,
      phoneStatus: makePhoneStatus({ usageTodayUtc: { seconds: 300, minutes: 5, committedSeconds: 7200, slotRemainingSeconds: 6900 } }),
    });
    expect(reattachUncapped.allowed).toBe(true);
    expect(reattachUncapped.maxSessionMinutes).toBe(10);

    // Extension exceeding remaining budget is refused.
    const overExtend = evaluateCloudPhoneDailySpendCap({
      prefs: makePrefs(15),
      projectId: "p1",
      laneId: null,
      phoneStatus: makePhoneStatus({ usageTodayUtc: { seconds: 300, minutes: 5, committedSeconds: 300 } }),
      requestedMinutes: 15,
    });
    expect(overExtend.allowed).toBe(false);
    expect(overExtend.refusalReason).toContain("10 min remaining");

    // Cap exhausted: refused.
    const exhausted = evaluateCloudPhoneDailySpendCap({
      prefs: makePrefs(15),
      projectId: "p1",
      laneId: null,
      phoneStatus: makePhoneStatus({ usageTodayUtc: { seconds: 900, minutes: 15, committedSeconds: 900 } }),
    });
    expect(exhausted.allowed).toBe(false);
    expect(exhausted.maxSessionMinutes).toBe(0);

    // Older server without authoritative usageTodayUtc fails closed.
    const olderServer = evaluateCloudPhoneDailySpendCap({
      prefs: makePrefs(15),
      projectId: "p1",
      laneId: null,
      phoneStatus: makePhoneStatus({ recent: [] }),
    });
    expect(olderServer.allowed).toBe(false);

    // Unknown usage: fails closed.
    const unknown = evaluateCloudPhoneDailySpendCap({
      prefs: makePrefs(15),
      projectId: "p1",
      laneId: null,
      phoneStatus: null,
    });
    expect(unknown.allowed).toBe(false);
  });

  it("counts onRequest abilities when idle, and ignores an old server's Metal gap", () => {
    const idleOnRequest = makePhoneStatus({
      abilities: ["tunnel"],
      onRequest: ["tests"],
      lacks: ["perf"],
      toolchains: [{ xcode: "27.2", sdk: "iOS 27.2", buildsBeforePhone: false, lacks: ["metal", "expo"] }],
    });
    const facts = computeCloudPhoneEligibility(idleOnRequest, makeCloudStatus("free", 30));
    expect(facts.capabilities.xcTest).toEqual({ eligible: true, reason: "ok" });
    expect(evaluateCloudPhoneOperationEligibility(facts, { intent: "test", appStack: "swiftui-xcode" })).toEqual({ eligible: true, reason: "ok" });
  });

  it("reports slot provenance cleanly for unknown-provenance sessions vs known holders", () => {
    const unknownHolderStatus = makePhoneStatus({
      phone: { id: "p-ext", state: "ready", device: "iphone", readyAt: 1, queueUntil: null, endReason: null, stopNotice: null, slot: "slot-b", idleSeconds: 300 },
      chatSessionId: null,
    });
    const facts = computeCloudPhoneEligibility(unknownHolderStatus, makeCloudStatus("paid", 100), {
      slot: "slot-b",
      chatSessionId: "chat-1",
    });
    expect(facts.activeSession).toMatchObject({
      phoneId: "p-ext",
      slot: "slot-b",
      knownHolder: false,
      unknownProvenance: true,
      busyByOther: false,
      idleSeconds: 300,
    });
  });
});
