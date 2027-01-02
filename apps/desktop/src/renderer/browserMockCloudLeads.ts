import type { LaneSpec } from "./browserMockCloud";
import type { SessionLeadConfig } from "../shared/lead";
import { accountProject } from "./browserMockProjectFlows";

/**
 * `?mockCloud=leads`: a busy account for Settings › DAEX Cloud. Two Leads with
 * their lanes and a borrowed Mac, lanes of nobody's, a borrowed computer, a
 * scout's one, and one the idle cleanup warned about.
 */
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export const MOCK_LEAD_LANES: LaneSpec[] = [
  { id: "ld1a7c3x", lane: "checkout-relaunch", tier: "small", diskGb: 4, state: "running", lastActiveAgoMs: 0, createdAgoMs: 6 * DAY, usedMilli: 0 },
  { id: "ld2b8d4y", lane: "checkout-redesign", tier: "medium", diskGb: 8, state: "running", lastActiveAgoMs: 0, createdAgoMs: 5 * DAY, pr: "open", prNumber: 418, usedMilli: 186_000 },
  { id: "ld3c9e5z", lane: "apply-coupons-and-gift-cards-in-one-step-on-the-payment-page", tier: "medium", diskGb: 8, state: "asleep", lastActiveAgoMs: 5 * HOUR, createdAgoMs: 4 * DAY, unpushed: true, usedMilli: 94_000 },
  { id: "ld4d1f6w", lane: "payment-webhooks", tier: "large", diskGb: 12, state: "asleep", lastActiveAgoMs: 9 * HOUR, createdAgoMs: 4 * DAY, pr: "merged", prNumber: 402, usedMilli: 131_000 },
  { id: "ld5e2g7v", lane: "android-push", tier: "xlarge", diskGb: 10, state: "running", lastActiveAgoMs: 0, createdAgoMs: 3 * DAY, pr: "open", prNumber: 421, usedMilli: 240_000 },
  { id: "ld6f3h8u", lane: null, tier: "medium", diskGb: 20, state: "running", lastActiveAgoMs: 0, createdAgoMs: 2 * HOUR, runner: { chatId: "lead-chat-ios-build", mac: true }, usedMilli: 60_000 },
  { id: "ld7k2m9q", lane: "pricing-page", tier: "small", diskGb: 4, state: "asleep", lastActiveAgoMs: 8 * DAY, createdAgoMs: 14 * DAY, unpushed: true },
  { id: "ld8h5j1s", lane: "docs-site", tier: "small", diskGb: 3, state: "asleep", lastActiveAgoMs: 2 * DAY, createdAgoMs: 8 * DAY, pr: "merged", prNumber: 396, clean: true },
  { id: "ld9j6k2r", lane: null, tier: "medium", diskGb: 8, state: "asleep", lastActiveAgoMs: 26 * HOUR, createdAgoMs: 3 * DAY, runner: { chatId: "lead-chat-tax" } },
];

const lead = (color: string): SessionLeadConfig => ({
  v: 1,
  promotedAt: "2026-12-20T09:00:00.000Z",
  avatar: { definition: null, color, material: "flat" },
  quietBackgroundWakes: true,
  childReportMode: "on_milestone",
});

type ChatSpec = { chatId: string; machineKey: string; laneId: string; laneName: string; title: string; agoMs: number };

/** `&mockLeadChat=<session id>`: that chat of the preview is the checkout Lead, so its chat shows the cost line. */
const LEAD_CHAT = typeof window === "undefined" ? null : new URLSearchParams(window.location.search).get("mockLeadChat");
const CHECKOUT_LEAD = LEAD_CHAT || "lead-chat-checkout";

export function markMockLeadChat(sessions: { list: (...args: any[]) => Promise<any[]> }): void {
  if (!LEAD_CHAT) return;
  const list = sessions.list;
  sessions.list = async (...args) => (await list(...args)).map((row) => row.id === LEAD_CHAT ? { ...row, lead: lead("#8b5cf6") } : row);
}

/** The saved chats behind those lanes, with the Leads they work for. */
export function mockLeadChats<Row>(chat: (spec: ChatSpec) => Row): Row[] {
  const row = (id: string, laneName: string, title: string, agoMs: number, more: { lead?: SessionLeadConfig; parentChatId?: string } = {}) => {
    const spec = MOCK_LEAD_LANES.find((entry) => entry.lane === laneName);
    const machineKey = spec ? `mock-${spec.id}` : "mock-other-computer";
    return { ...chat({ chatId: id, machineKey, laneId: spec ? `lane-${spec.id}` : `lane-${id}`, laneName, title, agoMs }), parentKnown: true, ...(more.parentChatId ? { spawnKind: "subagent" as const } : {}), ...more };
  };
  return [
    row(CHECKOUT_LEAD, "checkout-relaunch", "Relaunch the checkout", 60_000, { lead: lead("#8b5cf6") }),
    row("lead-chat-redesign", "checkout-redesign", "Redesign the checkout page", 90_000, { parentChatId: CHECKOUT_LEAD }),
    row("lead-chat-coupons", "apply-coupons-and-gift-cards-in-one-step-on-the-payment-page", "Coupons and gift cards", 5 * HOUR, { parentChatId: CHECKOUT_LEAD }),
    row("lead-chat-webhooks", "payment-webhooks", "Payment webhooks", 9 * HOUR, { parentChatId: CHECKOUT_LEAD }),
    row("lead-chat-mobile", "mobile-lead", "Mobile release", 4 * 60_000, { lead: lead("#22c55e") }),
    row("lead-chat-push", "android-push", "Android push notifications", 2 * 60_000, { parentChatId: "lead-chat-mobile" }),
    row("lead-chat-ios-build", "ios-build", "Build the iOS app", 3 * 60_000, { parentChatId: "lead-chat-mobile" }),
    row("lead-chat-pricing", "pricing-page", "Pricing page copy", 8 * DAY),
    row("lead-chat-docs", "docs-site", "Docs site search", 2 * DAY),
    row("lead-chat-tax", "tax-report", "Check the tax report numbers", 26 * HOUR),
  ];
}

/** The account's list names the saved chats' repository, so their links open on it. */
export const mockLeadProjects = () => [
  accountProject("lead", { storageKind: "github", owner: "acme-labs", name: "browser-preview", displayName: "browser-preview" }),
];
