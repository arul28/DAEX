import type { AgentChatFileRef, DraftEntry } from "../shared/types";

/**
 * Made-up drafts for the browser preview, so the Drafts panel can be checked
 * with every row kind without a runtime:
 *
 * - `?mockDrafts`: plain drafts (with and without images), armed sends, a
 *   blocked and a missed send, finished sends, a guest draft, and a draft
 *   whose images live on another machine.
 * - `?mockDraftsSlow`: every draft call waits 1.5 s, to see the busy state.
 * - `?mockDraftsListError`: the list call fails, to see the error state.
 * - `?mockDrafts=one`: only the one-image draft, so a remote take empties the list.
 * - `?mockDraftsSaveError`: saving a new draft fails, to see a failed save.
 * - `?mockDraftsEditError`: saving an edit of a draft fails.
 * - `?mockDraftsEditConflict`: the first edit save finds that "another
 *   device" wrote the row just before it, and fails the way a version guard
 *   would.
 * - `?mockDraftsRemote=<seconds>`: that long after load, "another device"
 *   rewrites the plain draft about the price formatter and takes the
 *   one-image draft, then the window gets focus (which re-reads the list).
 */

function param(name: string): string | null {
  try {
    return new URLSearchParams(window.location.search).get(name);
  } catch {
    return null;
  }
}

function flag(name: string): boolean {
  return param(name) !== null;
}

function swatch(label: string, from: string, to: string): AgentChatFileRef {
  const svg = `<svg xmlns='http://www.w3.org/2000/svg' width='640' height='420'>`
    + `<defs><linearGradient id='g' x1='0' y1='0' x2='1' y2='1'><stop offset='0' stop-color='${from}'/><stop offset='1' stop-color='${to}'/></linearGradient></defs>`
    + `<rect width='640' height='420' fill='url(#g)'/>`
    + `<rect x='40' y='40' width='560' height='54' rx='10' fill='rgba(0,0,0,0.28)'/>`
    + `<rect x='40' y='120' width='260' height='240' rx='14' fill='rgba(255,255,255,0.14)'/>`
    + `<rect x='330' y='120' width='270' height='110' rx='14' fill='rgba(255,255,255,0.10)'/>`
    + `<text x='60' y='76' font-family='-apple-system,sans-serif' font-size='22' fill='#fff'>${label}</text></svg>`;
  const url = `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
  return { type: "image-url", path: `${label.toLowerCase().replace(/\s+/g, "-")}.png`, url };
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

export function browserMockDraftsDelayMs(): number {
  return flag("mockDraftsSlow") ? 1500 : 0;
}

export function browserMockDraftsSaveFails(): boolean {
  return flag("mockDraftsSaveError");
}

export function browserMockDraftsEditFails(): boolean {
  return flag("mockDraftsEditError");
}

let editConflictUsed = false;
/** True once: the save should meet a write from another device. */
export function browserMockDraftsTakeEditConflict(): boolean {
  if (editConflictUsed || !flag("mockDraftsEditConflict")) return false;
  editConflictUsed = true;
  return true;
}

export function browserMockDraftsListFails(): boolean {
  return flag("mockDraftsListError");
}

export function browserMockSeedDrafts(): DraftEntry[] {
  const variant = param("mockDrafts");
  if (variant === null || variant === "empty") return [];
  const now = Date.now();
  const iso = (offset: number) => new Date(now + offset).toISOString();
  const images = [
    swatch("Checkout header", "#4f46e5", "#0ea5e9"),
    swatch("Cart drawer", "#be185d", "#f59e0b"),
    swatch("Empty state", "#047857", "#22d3ee"),
    swatch("Mobile nav", "#7c3aed", "#ec4899"),
    swatch("Order summary", "#1e3a8a", "#10b981"),
  ];
  const entries: DraftEntry[] = [
    {
      id: "mock-draft-images",
      text: "Match the checkout header and cart drawer to these mocks. Keep the spacing tokens; the empty state needs the new illustration.",
      attachments: images,
      attachmentCount: images.length,
      attachmentsAvailable: true,
      provider: "claude",
      modelId: "anthropic/claude-sonnet-5-5",
      createdAt: iso(-4 * MINUTE),
      kind: "draft",
      status: "draft",
    },
    {
      id: "mock-scheduled-soon",
      text: "Run the full test suite again and post the failures in this chat.",
      provider: "claude",
      modelId: "anthropic/claude-sonnet-5-5",
      createdAt: iso(-30 * MINUTE),
      kind: "scheduled",
      status: "scheduled",
      scheduledAt: iso(45 * MINUTE),
      deliveryPolicy: "wait",
      targetKind: "existing",
      targetSessionId: "mock-session-claude-1",
      permissionMode: "default",
    },
    {
      id: "mock-draft-plain",
      text: "Refactor the price formatter so it takes a currency code instead of reading the store locale.\n\nAdd a test for JPY (no minor units).",
      provider: "codex",
      modelId: "openai/gpt-6",
      createdAt: iso(-2 * HOUR),
      kind: "draft",
      status: "draft",
    },
    {
      id: "mock-needs-you",
      text: "Deploy the preview build and share the link.",
      provider: "claude",
      modelId: "anthropic/claude-sonnet-5-5",
      createdAt: iso(-5 * HOUR),
      kind: "scheduled",
      status: "blocked",
      scheduledAt: iso(-1 * HOUR),
      deliveryPolicy: "wait",
      targetKind: "existing",
      targetSessionId: "mock-session-gone",
      lastError: "The chat this send was aimed at is gone. Pick another chat.",
    },
    {
      id: "mock-draft-one-image",
      text: "",
      attachments: [images[3]!],
      attachmentCount: 1,
      attachmentsAvailable: true,
      provider: "claude",
      modelId: "anthropic/claude-sonnet-5-5",
      createdAt: iso(-26 * HOUR),
      kind: "draft",
      status: "draft",
    },
    {
      id: "mock-draft-elsewhere",
      text: "Compare these two screenshots from the iPad build.",
      attachments: [
        { type: "image", path: "/Users/someone/elsewhere/ipad-1.png" },
        { type: "image", path: "/Users/someone/elsewhere/ipad-2.png" },
      ],
      attachmentCount: 2,
      attachmentsAvailable: false,
      provider: "claude",
      modelId: "anthropic/claude-sonnet-5-5",
      createdAt: iso(-30 * HOUR),
      kind: "draft",
      status: "draft",
    },
    {
      id: "mock-scheduled-tomorrow",
      text: "Good morning. Summarize what changed on main overnight and list anything that touches checkout.",
      provider: "claude",
      modelId: "anthropic/claude-sonnet-5-5",
      createdAt: iso(-3 * HOUR),
      kind: "scheduled",
      status: "scheduled",
      scheduledAt: iso(20 * HOUR),
      deliveryPolicy: "grace",
      graceSeconds: 1800,
      targetKind: "new",
      targetLaneId: "lane-main",
    },
    {
      id: "mock-missed",
      text: "Ping the release checklist before the 5pm cut.",
      provider: "claude",
      modelId: "anthropic/claude-sonnet-5-5",
      createdAt: iso(-50 * HOUR),
      kind: "scheduled",
      status: "missed",
      scheduledAt: iso(-26 * HOUR),
      deliveryPolicy: "strict",
      targetKind: "existing",
      targetSessionId: "mock-session-claude-1",
      lastError: "This computer was asleep at 5:00 PM, and the send was set to go on time only.",
    },
    {
      id: "mock-guest",
      text: "Could you also check the coupon field on Safari?",
      author: { kind: "guest", userId: "mock-guest-sam", name: "Sam" },
      provider: null,
      modelId: null,
      createdAt: iso(-3 * 24 * HOUR),
      kind: "draft",
      status: "draft",
    },
    {
      id: "mock-sent",
      text: "Open a PR for the formatter change.",
      provider: "claude",
      modelId: "anthropic/claude-sonnet-5-5",
      createdAt: iso(-4 * 24 * HOUR),
      kind: "scheduled",
      status: "sent",
      scheduledAt: iso(-3 * 24 * HOUR),
      firedAt: iso(-3 * 24 * HOUR),
      targetKind: "existing",
      targetSessionId: "mock-session-claude-1",
    },
    {
      id: "mock-cancelled",
      text: "Rebase the lane on main after the freeze.",
      provider: "claude",
      modelId: "anthropic/claude-sonnet-5-5",
      createdAt: iso(-5 * 24 * HOUR),
      kind: "scheduled",
      status: "cancelled",
      scheduledAt: iso(-4 * 24 * HOUR),
      targetKind: "existing",
      targetSessionId: "mock-session-claude-1",
    },
  ];
  if (variant === "one") return entries.filter((entry) => entry.id === "mock-draft-one-image");
  if (variant === "many") {
    for (let index = 0; index < 9; index += 1) {
      entries.push({
        id: `mock-draft-extra-${index}`,
        text: `Follow-up idea ${index + 1}: tighten the ${["search", "filters", "cart", "header", "footer", "auth", "billing", "emails", "toasts"][index]} copy and check it on narrow screens.`,
        provider: "claude",
        modelId: "anthropic/claude-sonnet-5-5",
        createdAt: iso(-(6 + index) * 24 * HOUR),
        kind: "draft",
        status: "draft",
      });
    }
  }
  return entries;
}

/** Stand in for another device that edits one draft and takes another. */
export function scheduleBrowserMockDraftsRemoteChange(drafts: DraftEntry[]): void {
  const seconds = Number(param("mockDraftsRemote"));
  if (!Number.isFinite(seconds) || seconds <= 0) return;
  window.setTimeout(() => {
    const edited = drafts.findIndex((entry) => entry.id === "mock-draft-plain");
    if (edited >= 0) {
      drafts[edited] = {
        ...drafts[edited]!,
        text: "Refactor the price formatter (edited on the iPhone): take a currency code and a locale.",
        updatedAt: new Date().toISOString(),
      };
    }
    const taken = drafts.findIndex((entry) => entry.id === "mock-draft-one-image");
    if (taken >= 0) drafts.splice(taken, 1);
    window.dispatchEvent(new Event("focus"));
  }, seconds * 1000);
}

/**
 * Stand in for an account change: `?mockDraftsAccountSwitch=<seconds>` signs
 * the mock account out after that delay and back in 2 s later, so the page
 * ends signed in and nothing stays in local storage.
 */
export function scheduleBrowserMockAccountSwitch(): void {
  const seconds = Number(param("mockDraftsAccountSwitch"));
  if (!Number.isFinite(seconds) || seconds <= 0) return;
  const reread = () => {
    void import("./lib/account").then(({ fetchAccountStatus }) => fetchAccountStatus({ force: true }));
  };
  window.setTimeout(() => {
    window.localStorage.setItem("ade.mock.account", "out");
    reread();
    window.setTimeout(() => {
      window.localStorage.removeItem("ade.mock.account");
      reread();
    }, 2000);
  }, seconds * 1000);
}
