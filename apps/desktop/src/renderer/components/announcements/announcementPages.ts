import { lazy, type ComponentType, type LazyExoticComponent } from "react";
import { adeFreeModelById } from "../../../shared/adeFreeModels";
import { BRAND } from "../../../shared/brand";
import type { WhatsNewCataloguePageId } from "../../../shared/types/productAnalytics";
import { cloudAccountNow } from "../../state/cloudAccountStore";
import { isMacRuntimeTarget } from "../../lib/platform";
import { scoutTextsOffered } from "./scoutTextsOffer";

/**
 * The "What's new" catalogue: one entry per feature page. Add an entry when a
 * feature lands, remove it whenever. Nothing here is tied to a release; the
 * pages in the catalogue when a version is cut ship with it.
 *
 * Who sees what (`announcementSeen.ts`):
 * - a page shows by itself for 21 days after its `added` date, then only in
 *   Help › What's new;
 * - a computer never shows the same page twice, wherever it showed first;
 * - once per update, at most 2 of the pages it brought, newest first: after
 *   an update the person installed (with the release notes as an "And more"
 *   page), or after an automatic one at a quiet moment inside a project, within
 *   the shared unasked budget (`unaskedBudget.ts`). An update without new pages
 *   opens nothing in a project. Pages left over stay in Help › What's new.
 *
 * Pages load lazily, so an entry costs nothing until it is shown. A showing
 * that opens by itself waits for its first page's code (`load`): the page's
 * entrance is timed from when it mounts, and after an update it also waits
 * for the logo to land, so a page still loading left the window empty.
 */

export type AnnouncementPageProps = {
  /** Close the whole "What's new" modal (a button that goes somewhere calls this first). */
  close: () => void;
};

export type AnnouncementPageDef = {
  /** Stable id; never reuse one for a different page. From the closed list analytics takes, so every page is counted. */
  id: WhatsNewCataloguePageId;
  /** The day the page was added (YYYY-MM-DD), not the day its feature merged. */
  added: string;
  /** Names the page for assistive tech and the page dots. */
  title: string;
  /** True for features that exist only in the desktop app (never shown or synced as seen by ADE Web). */
  desktopOnly?: boolean;
  /**
   * Whether this account on this computer can use it (default: yes). Null
   * while that is not known yet: the page does not show, but keeps its chance
   * to (`announcementSeen.ts`). Asked each time, never kept.
   */
  available?: () => boolean | null;
  Page: LazyExoticComponent<ComponentType<AnnouncementPageProps>>;
  /** Fetches the page's code ahead of showing it; `Page` then renders without waiting. */
  load: () => Promise<unknown>;
};

type PageModule = { default: ComponentType<AnnouncementPageProps> };

/** One fetch shared by `load` and `Page`, so a page loaded ahead is not fetched again. */
function lazyPage(importPage: () => Promise<PageModule>): Pick<AnnouncementPageDef, "Page" | "load"> {
  let loading: Promise<PageModule> | null = null;
  const load = () => {
    // A failed fetch ahead of time is not kept, so `Page` tries once more when it renders.
    loading ??= importPage().catch((error: unknown) => {
      loading = null;
      throw error;
    });
    return loading;
  };
  return { Page: lazy(load), load };
}

/**
 * Whether this Mac's screen has a notch, as main last said (`notch.onStatus`
 * hands a new listener the last push at once). Main says so when a window
 * loads, if it knows, and when the helper measures the screen. Unknown on a
 * Mac until then (a MacBook whose helper has not run): the page shows there.
 */
let notchSupported: boolean | null = null;
let notchWatched = false;
function notchPageAvailable(): boolean {
  if (!notchWatched) {
    notchWatched = true;
    window.ade?.notch?.onStatus((status) => {
      notchSupported = status.support.supported;
    });
  }
  if (!window.ade?.notch) return false;
  return notchSupported ?? isMacRuntimeTarget();
}

/** The account may pick GPT-6 Luna as a DAEX Free Model: every plan has it, where the server offers it. */
function freeClaudeAndGptOffered(): boolean | null {
  const account = cloudAccountNow();
  if (!account) return null;
  const state = account.freeModels;
  return state?.available === true && state.modelIds.some((id) => adeFreeModelById(id)?.alias === "gpt-6-luna");
}

/**
 * Retired ids, never to be reused: a stored "seen" mark for one stays in the
 * account's seen map and matches no page, so it does nothing.
 * - `daex-rename` (the rename page, removed 2026-12-02).
 * - `cto-v2`, `chats-every-machine`, `phone-pull-requests` (replaced 2026-12-03).
 * - `ade-cloud` (now `daex-cloud`), `integrations-page` (now `agent-tools`),
 *   `manage-provider-accounts`, `custom-harnesses` and `backup-models` (now
 *   `bring-your-own`), `wallpapers` (removed) (all 2026-12-09).
 * - `faster-everywhere` and `ready-lanes` (now `even-faster`), `project-page`
 *   (now `start-from-home`), `cloud-iphone`, `phone-simulator-stream` and
 *   `iphone-duo` (now `iphone-apps`), `subagents-any-model` (now
 *   `agents-together`), `ade-beta` (now `updates-on-their-own`), `issues` (now
 *   `issue-to-pr`), `media-comments`, `side-chats` and `open-any-file` (now
 *   `ways-to-chat`), `windows-desktop` (now `own-screen`), `music` (removed)
 *   (all 2026-12-14).
 * - `even-faster` (now `ademark`), `cloud-mac` (now `daex-cloud`),
 *   `free-models` (now `free-gpt-models`), `start-from-home`,
 *   `updates-on-their-own`, `agent-cards` and `usage-at-a-glance` (removed)
 *   (all 2026-12-18).
 * - `ways-to-chat` (now `everyday-things`, 2026-12-26).
 * - `free-gpt-models` (now `claude-gpt-free`, 2026-12-27).
 */
export const ANNOUNCEMENT_PAGES: readonly AnnouncementPageDef[] = [
  {
    id: "leads",
    added: "2026-12-26",
    title: "Leads",
    ...lazyPage(() => import("./pages/LeadsAnnouncement")),
  },
  {
    id: "text-your-scout",
    added: "2026-12-26",
    title: `Text your ${BRAND.BOT_NOUN}`,
    available: scoutTextsOffered,
    ...lazyPage(() => import("./pages/TextYourScoutAnnouncement")),
  },
  {
    id: "claude-gpt-free",
    added: "2026-12-26",
    title: "Claude and GPT for free",
    available: freeClaudeAndGptOffered,
    ...lazyPage(() => import("./pages/ClaudeGptFreeAnnouncement")),
  },
  {
    id: "everyday-things",
    added: "2026-12-26",
    title: "Small things, every day",
    ...lazyPage(() => import("./pages/EverydayThingsAnnouncement")),
  },
  {
    id: "daex-voice",
    added: "2026-12-18",
    title: "Talk to your agents",
    ...lazyPage(() => import("./pages/DaexVoiceAnnouncement")),
  },
  {
    id: "screen-control",
    added: "2026-12-18",
    title: "Help on your screen",
    desktopOnly: true,
    ...lazyPage(() => import("./pages/ScreenControlAnnouncement")),
  },
  {
    id: "ademark",
    added: "2026-12-18",
    title: "Faster and lighter",
    ...lazyPage(() => import("./pages/AdemarkAnnouncement")),
  },
  {
    id: "iphone-apps",
    added: "2026-12-14",
    title: "Build and ship iPhone apps",
    ...lazyPage(() => import("./pages/IphoneAppsAnnouncement")),
  },
  {
    id: "agents-together",
    added: "2026-12-14",
    title: "Agents that work together",
    ...lazyPage(() => import("./pages/AgentsTogetherAnnouncement")),
  },
  {
    id: "share-a-lane",
    added: "2026-12-14",
    title: "Share a lane",
    ...lazyPage(() => import("./pages/ShareLaneAnnouncement")),
  },
  {
    id: "issue-to-pr",
    added: "2026-12-14",
    title: "From issue to merged PR",
    ...lazyPage(() => import("./pages/IssueToPrAnnouncement")),
  },
  {
    id: "own-screen",
    added: "2026-12-14",
    title: "Every agent gets its own screen",
    desktopOnly: true,
    ...lazyPage(() => import("./pages/OwnScreenAnnouncement")),
  },
  {
    id: "daex-cloud",
    added: "2026-12-09",
    title: "Unlimited Linux for your agents",
    ...lazyPage(() => import("./pages/DaexCloudAnnouncement")),
  },
  {
    id: "agent-tools",
    added: "2026-12-09",
    title: "Even more tools",
    ...lazyPage(() => import("./pages/AgentToolsAnnouncement")),
  },
  {
    id: "bring-your-own",
    added: "2026-12-09",
    title: "Bring your own subscriptions",
    ...lazyPage(() => import("./pages/BringYourOwnAnnouncement")),
  },
  {
    id: "notch",
    added: "2026-12-09",
    title: "Agents in the notch",
    desktopOnly: true,
    available: notchPageAvailable,
    ...lazyPage(() => import("./pages/NotchAnnouncement")),
  },
  {
    id: "scouts",
    added: "2026-12-03",
    title: BRAND.BOTS_NAME,
    ...lazyPage(() => import("./pages/ScoutsAnnouncement")),
  },
  {
    id: "across-computers",
    added: "2026-12-03",
    title: "One chat, every computer",
    ...lazyPage(() => import("./pages/AcrossComputersAnnouncement")),
  },
  {
    id: "passwords",
    added: "2026-12-03",
    title: "Passwords & Secrets",
    ...lazyPage(() => import("./pages/PasswordsAnnouncement")),
  },
  {
    id: "daex-mcp",
    added: "2026-12-03",
    title: `${BRAND.NAME} MCP`,
    desktopOnly: true,
    ...lazyPage(() => import("./pages/DaexMcpAnnouncement")),
  },
  {
    id: "phone-app",
    added: "2026-12-03",
    title: "The iPhone app",
    ...lazyPage(() => import("./pages/PhoneAppAnnouncement")),
  },
];

