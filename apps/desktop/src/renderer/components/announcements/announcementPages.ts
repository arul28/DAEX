import { lazy, type ComponentType, type LazyExoticComponent } from "react";
import { BRAND } from "../../../shared/brand";
import { cloudMacOfferOf } from "../../../shared/cloudMac";
import { cloudAccountNow } from "../../state/cloudAccountStore";
import { musicTabAvailable } from "../music/musicTab";
import { isMacRuntimeTarget } from "../../lib/platform";

/**
 * The "What's new" catalogue: one entry per feature page. Add an entry when a
 * feature lands, remove it whenever. Nothing here is tied to a release; the
 * pages in the catalogue when a version is cut ship with it.
 *
 * Who sees what (`announcementSeen.ts`):
 * - a page shows by itself for 21 days after its `added` date, then only in
 *   Help › What's new;
 * - a computer never shows the same page twice, wherever it showed first;
 * - at most 2 pages at a time, newest first: after an update (with the
 *   release notes as an "And more" page) or, at most once a week, inside a
 *   project, within the shared unasked budget (`unaskedBudget.ts`). Pages
 *   left over show on a later week.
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
  /** Stable id; never reuse one for a different page. */
  id: string;
  /** The day the page was added (YYYY-MM-DD), not the day its feature merged. */
  added: string;
  /** Names the page for assistive tech and the page dots. */
  title: string;
  /** True for features that exist only in the desktop app (never shown or synced as seen by ADE Web). */
  desktopOnly?: boolean;
  /** Whether this account on this computer can use it (default: yes). Asked each time, never kept. */
  available?: () => boolean;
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

/**
 * Retired ids, never to be reused: a stored "seen" mark for one stays in the
 * account's seen map and matches no page, so it does nothing.
 * - `daex-rename` (the rename page, removed 2026-12-02).
 * - `cto-v2`, `chats-every-machine`, `phone-pull-requests` (replaced 2026-12-03).
 * - `ade-cloud` (now `daex-cloud`), `integrations-page` (now `agent-tools`),
 *   `manage-provider-accounts`, `custom-harnesses` and `backup-models` (now
 *   `bring-your-own`), `wallpapers` (removed) (all 2026-12-09).
 */
export const ANNOUNCEMENT_PAGES: readonly AnnouncementPageDef[] = [
  {
    id: "faster-everywhere",
    added: "2026-12-09",
    title: "Faster everywhere",
    ...lazyPage(() => import("./pages/FasterAnnouncement")),
  },
  {
    id: "agent-cards",
    added: "2026-12-09",
    title: "One card for every ask",
    ...lazyPage(() => import("./pages/AgentCardsAnnouncement")),
  },
  {
    id: "daex-cloud",
    added: "2026-12-09",
    title: "Unlimited Linux for your agents",
    ...lazyPage(() => import("./pages/DaexCloudAnnouncement")),
  },
  {
    id: "ready-lanes",
    added: "2026-12-09",
    title: "Lanes ready in a blink",
    ...lazyPage(() => import("./pages/ReadyLanesAnnouncement")),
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
    id: "project-page",
    added: "2026-12-09",
    title: "Your project on one page",
    ...lazyPage(() => import("./pages/ProjectPageAnnouncement")),
  },
  {
    id: "usage-at-a-glance",
    added: "2026-12-09",
    title: "Every limit at a glance",
    ...lazyPage(() => import("./pages/UsageCockpitAnnouncement")),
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
    id: "cloud-mac",
    added: "2026-12-03",
    title: "Your own cloud Mac",
    available: () => cloudMacOfferOf(cloudAccountNow()) !== null,
    ...lazyPage(() => import("./pages/CloudMacAnnouncement")),
  },
  {
    id: "scouts",
    added: "2026-12-03",
    title: BRAND.BOTS_NAME,
    ...lazyPage(() => import("./pages/ScoutsAnnouncement")),
  },
  {
    id: "cloud-iphone",
    added: "2026-12-03",
    title: "An iPhone in the cloud",
    available: () => cloudAccountNow()?.phone?.access === "on",
    ...lazyPage(() => import("./pages/CloudIphoneAnnouncement")),
  },
  {
    id: "free-models",
    added: "2026-12-03",
    title: "Free models",
    available: () => cloudAccountNow()?.freeModels?.available === true,
    ...lazyPage(() => import("./pages/FreeModelsAnnouncement")),
  },
  {
    id: "across-computers",
    added: "2026-12-03",
    title: "One chat, every computer",
    ...lazyPage(() => import("./pages/AcrossComputersAnnouncement")),
  },
  {
    id: "subagents-any-model",
    added: "2026-12-03",
    title: "Subagents on every provider",
    ...lazyPage(() => import("./pages/SubagentsAnnouncement")),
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
  {
    id: "windows-desktop",
    added: "2026-12-03",
    title: "Agents use their own screen",
    desktopOnly: true,
    ...lazyPage(() => import("./pages/WindowsDesktopAnnouncement")),
  },
  {
    id: "media-comments",
    added: "2026-11-04",
    title: "Comments on screenshots and videos",
    ...lazyPage(() => import("./pages/MediaCommentsAnnouncement")),
  },
  {
    id: "ade-beta",
    added: "2026-11-04",
    title: BRAND.BETA_NAME,
    desktopOnly: true,
    ...lazyPage(() => import("./pages/BetaAnnouncement")),
  },
  {
    id: "side-chats",
    added: "2026-10-27",
    title: "Side chats",
    ...lazyPage(() => import("./pages/SideChatsAnnouncement")),
  },
  {
    id: "issues",
    added: "2026-10-27",
    title: "Jira, Linear and GitHub issues",
    ...lazyPage(() => import("./pages/IssuesAnnouncement")),
  },
  {
    id: "music",
    added: "2026-10-27",
    title: "Apple Music and Spotify",
    desktopOnly: true,
    available: musicTabAvailable,
    ...lazyPage(() => import("./pages/MusicAnnouncement")),
  },
  {
    id: "open-any-file",
    added: "2026-10-27",
    title: "Open any file",
    desktopOnly: true,
    ...lazyPage(() => import("./pages/OpenAnyFileAnnouncement")),
  },
  {
    id: "iphone-duo",
    added: "2026-10-21",
    title: "iPhone Duo in the simulator",
    desktopOnly: true,
    ...lazyPage(() => import("./pages/IphoneDuoAnnouncement")),
  },
  {
    id: "phone-simulator-stream",
    added: "2026-10-21",
    title: "The simulator on your iPhone",
    desktopOnly: true,
    ...lazyPage(() => import("./pages/PhoneSimulatorAnnouncement")),
  },
];

/** Page ids that belong exclusively to the desktop app. */
export const DESKTOP_ONLY_ANNOUNCEMENT_IDS: ReadonlySet<string> = new Set(
  ANNOUNCEMENT_PAGES.filter((page) => page.desktopOnly).map((page) => page.id),
);
