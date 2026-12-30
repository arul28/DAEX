/**
 * The settings registry — single source of truth for the settings page nav,
 * the Cmd-K palette, legacy route resolution, settings chips in a chat, and
 * `ade settings find`.
 *
 * Before this existed, each of those read from its own hand-maintained list
 * and they drifted. It lives in `shared/` so the CLI and the brain read the
 * same entries as the settings page. What the RENDERER can reach (web client,
 * platform, standalone settings) is decided in
 * `renderer/components/settings/settingsManifest.ts`, which re-exports this.
 *
 * Adding a setting here makes it navigable, searchable, and deep-linkable at
 * once. `settingsManifest.test.ts` asserts the anchors and aliases stay live.
 */

import { MCP_CATALOGUE_SETTINGS_INDEX } from "./mcpCatalogueIndex";
import { PROVIDER_DISPLAY_NAME } from "./providers";

/**
 * The scope vocabulary lives in `shared/types/settingsScope.ts`.
 * `shared/accountSettingsScope.ts` decides which key a setting files under in
 * the account store and needs `SettingScope` to do it.
 */
import { type SettingScope, type SettingWebScope } from "./types/settingsScope";
import { BRAND } from "./brand";
import { machineIdOfSlot, THIS_MACHINE_ID } from "./machineIdentity";
import { ADE_CLOUD_MACHINE_ID } from "./adeCloudMachine";
import { savedChatsMachineKey } from "./cloudSavedChats";
import { SETTINGS_PROJECT_PARAM } from "./settingsLinkParams";

export { SETTINGS_PROJECT_PARAM };
export type { SettingScope, SettingWebScope } from "./types/settingsScope";

export const SETTINGS_TAB_IDS = [
  // Settings opens here: the account, what needs attention, and updates. It
  // took in the Account page; `?tab=account` aliases here.
  "general",
  // The one list of computers; a computer opens its own settings.
  "machines",
  // The account's plan, hours, disk, cloud lanes and the sign-ins they use.
  // Its entries keep their `integrations.ade-cloud*` ids for old links.
  "ade-cloud",
  "appearance",
  "notifications",
  "keyboard",
  "stats",
  "chat",
  "voice",
  "agents",
  // GitHub, Linear, Jira, connected apps and the MCP servers.
  "integrations",
  "ade-mcp",
  // The account's vault: logins, codes, passkeys and secrets.
  "passwords",
  "browser",
  // Every project on the account. The open one opens `location`, its own page.
  "projects",
  "location",
  // The id `lanes-git` stays, so every link ever shipped to it still lands.
  "lanes-git",
  "sharing",
  "deleted",
  // `?tab=storage` was Health's id; it lands here.
  "storage",
  // What recordings and the phone panes show, for both kinds at once. The
  // devices themselves are its two sub-pages.
  "simulators",
  "apple",
  "android",
  "advanced",
] as const;

export type SettingsTabId = (typeof SETTINGS_TAB_IDS)[number];

/**
 * The sidebar, top to bottom. A setting goes on the page about the THING it
 * changes, never on a page chosen by where its value is stored:
 *
 *  - your name on top: the account and updates for every computer
 *  - **Your computers**: anything that belongs to one computer
 *  - **You**: how DAEX looks and reaches you
 *  - **Agents**: how agents talk, what runs them and what they may use
 *  - **Projects**: your projects, their lanes and their disk space
 *  - **More**: rarely opened
 *
 * `docs/features/onboarding-and-settings/settings-map.md` has the one-line
 * rule for each page. Read it before you add a setting.
 */
export type SettingsGroupId = "top" | "you" | "agents" | "projects" | "more";

export type SettingsTab = {
  id: SettingsTabId;
  label: string;
  /**
   * One line under the tab title. Optional, and deliberately absent on pages
   * whose own contents already say what they are — a caption that restates the
   * title is scaffolding, not information.
   */
  description?: string;
  /** What else people call the page, for `daex settings find`. Its label is searched too. */
  keywords?: readonly string[];
  group: SettingsGroupId;
  /**
   * The page this one opens from. It has no sidebar row of its own, Back goes
   * to the parent, and it stays a real tab, so its links never change.
   */
  parent?: SettingsTabId;
};

export type SettingsGroup = {
  id: SettingsGroupId;
  /** Null draws the rows with no heading. */
  label: string | null;
};

/** Render order. */
export const SETTINGS_GROUPS: readonly SettingsGroup[] = [
  { id: "top", label: null },
  { id: "you", label: "You" },
  { id: "agents", label: "Agents" },
  { id: "projects", label: "Projects" },
  { id: "more", label: "More" },
] as const;

/**
 * Pages about one machine that another machine can be picked for, with
 * `?machine=<id>`: Providers and the simulator pages (their pickers) and Your
 * computers (a computer's own page).
 * Absent means This computer.
 */
export const MACHINE_SETTINGS_TAB_IDS: readonly SettingsTabId[] = ["agents", "simulators", "android", "apple", "machines"];

export function isMachineSettingsTab(tab: SettingsTabId): boolean {
  return MACHINE_SETTINGS_TAB_IDS.includes(tab);
}

/**
 * The open project's pages. Each reads one copy of the project, picked on the
 * page (the tab's copy by default), and names the computer it is on. They
 * never follow the Settings machine picker.
 */
export const PROJECT_SETTINGS_TAB_IDS: readonly SettingsTabId[] = ["lanes-git", "deleted", "storage", "location"];

export function isProjectSettingsTab(tab: SettingsTabId): boolean {
  return PROJECT_SETTINGS_TAB_IDS.includes(tab);
}

/**
 * Project pages that read every online copy of the project at once, in one
 * list (Deleted & Archived), so they pick no one copy and show no picker.
 */
export const EVERY_COPY_SETTINGS_TAB_IDS: readonly SettingsTabId[] = ["deleted"];

export function isEveryCopySettingsTab(tab: SettingsTabId): boolean {
  return EVERY_COPY_SETTINGS_TAB_IDS.includes(tab);
}

/**
 * Pages read on This computer and only it: its screen (Appearance), its
 * browser, its keys, its service (Repair & reset) and the top page. Another
 * computer's own settings are on its page under Your computers.
 */
export const THIS_COMPUTER_ONLY_TAB_IDS: readonly SettingsTabId[] = ["general", "appearance", "browser", "keyboard", "advanced"];

export function isThisComputerOnlyTab(tab: SettingsTabId): boolean {
  return THIS_COMPUTER_ONLY_TAB_IDS.includes(tab);
}

/**
 * You pages that follow no machine at all: the account's own data, read
 * through this desktop's brain. They show no "settings for <remote>" banner.
 */
export const ACCOUNT_ONLY_TAB_IDS: readonly SettingsTabId[] = ["ade-mcp", "ade-cloud", "sharing", "projects", "integrations", "passwords"];

export function isAccountOnlyTab(tab: SettingsTabId): boolean {
  return ACCOUNT_ONLY_TAB_IDS.includes(tab);
}

/**
 * A page where most settings follow the account (Chat, Notifications), so a
 * "settings for <remote>" banner would claim the opposite of the truth. The
 * few machine cards on such a page name their own machine.
 */
export function isMostlyAccountTab(tab: SettingsTabId): boolean {
  let account = 0;
  let machine = 0;
  for (const entry of SETTINGS_ENTRIES) {
    if (entry.tab !== tab) continue;
    if (entry.scope === "account" || entry.scope === "account-repo") account += 1;
    else machine += 1;
  }
  return account > machine;
}

/** A page that follows the picked machine (`?machine=`): Providers and Machines. */
export function isMachineSelectableSettingsTab(tab: SettingsTabId): boolean {
  return isMachineSettingsTab(tab);
}

export const SETTINGS_TABS: readonly SettingsTab[] = [
  // The sidebar draws this row as the person's picture and name.
  { id: "general", label: "Account & updates", keywords: ["account", "general", "profile"], group: "top" },
  { id: "machines", label: "Your computers", keywords: ["computers", "machines", "devices", "my computers"], group: "top" },
  // Shown only to an account DAEX Cloud lets in: every entry on it is a DAEX
  // Cloud entry, and those exist only with access (`isSettingAvailable`).
  { id: "ade-cloud", label: `${BRAND.CLOUD_NAME}`, description: "Your plan, cloud computers and lanes, and the sign-ins they use.", keywords: ["cloud"], group: "top" },

  { id: "appearance", label: "Appearance", description: `How ${BRAND.NAME} looks.`, keywords: ["look", "looks", "display"], group: "you" },
  { id: "notifications", label: "Notifications", description: `What ${BRAND.NAME} tells you, where, and when it stays quiet.`, keywords: ["alerts"], group: "you" },
  { id: "keyboard", label: "Keyboard", description: "Shortcuts, Quick slots and screen capture.", keywords: ["shortcuts", "keyboard shortcuts", "hotkeys", "keybindings"], group: "you" },
  { id: "stats", label: "Usage", description: "What you use and spend, and the most agents may spend.", keywords: ["usage", "spend", "stats", "statistics"], group: "you" },

  { id: "chat", label: "Chat", description: "How chats look, and what helps while you type.", group: "agents" },
  { id: "voice", label: "Voice", description: "Talk to agents, or type with your voice.", group: "agents" },
  { id: "agents", label: "Providers", keywords: ["providers", "ai providers", "ai tools"], group: "agents" },
  { id: "integrations", label: "Integrations", description: `Apps and services your ${BRAND.NAME} agents can use.`, group: "agents" },
  // One MCP server for the account: one URL reaches every computer you
  // include. The id stays `ade-mcp`, so old links still land here.
  { id: "ade-mcp", label: `${BRAND.NAME} MCP`, description: `Let AI apps like claude.ai, ChatGPT and Cursor use ${BRAND.NAME} on your computers.`, keywords: ["daex mcp"], group: "agents" },
  { id: "passwords", label: "Passwords & Secrets", description: "Agents use these but never see them. They follow your account.", keywords: ["passwords", "secrets", "vault"], group: "agents" },
  { id: "browser", label: "Browser", description: `Where links open, and how agents use the ${BRAND.NAME} browser.`, group: "agents" },

  { id: "projects", label: "Your projects", description: "Manage each project’s connections and copies on your computers.", keywords: ["projects", "my projects"], group: "projects" },
  { id: "location", label: "This project", description: "Its name, where it lives, and anything that needs fixing there.", keywords: ["project settings", "project page"], group: "projects", parent: "projects" },
  { id: "lanes-git", label: "Lanes & pull requests", description: "How new lanes start, what goes on a pull request, and your lanes.", keywords: ["lanes", "pull requests", "git"], group: "projects" },
  { id: "sharing", label: "Sharing", description: "Who can open your lanes, and lanes shared with you.", group: "projects" },
  { id: "deleted", label: "Deleted & Archived", description: "Lanes and chats to bring back, from every computer.", keywords: ["deleted", "archived", "archive", "trash"], group: "projects" },
  { id: "storage", label: "Disk space", keywords: ["disk", "storage", "space"], group: "projects" },

  { id: "simulators", label: "Simulators", description: "What recordings and the phone panes show.", keywords: ["emulators"], group: "more" },
  { id: "apple", label: "iPhone simulators", description: "Where iPhone and Mac app work runs, and Xcode and simulators on each Mac.", keywords: ["ios", "ios simulator", "xcode"], group: "more", parent: "simulators" },
  { id: "android", label: "Android emulators", description: "Where Android work runs, and the Android SDK and emulators on each computer.", keywords: ["android", "android sdk"], group: "more", parent: "simulators" },
  { id: "advanced", label: "Repair & reset", description: `The service behind ${BRAND.NAME}, the ${BRAND.CLI} command, reports and reset.`, keywords: ["repair", "reset", "advanced", "troubleshooting"], group: "more" },
] as const;

/**
 * Where Settings opens, and where an unrecognised `?tab=` lands.
 *
 * Named rather than positional. It used to be `tabs[0]`, so reordering the
 * sidebar silently moved the default landing page — the kind of change that is
 * invisible in review and obvious to a user who opens Settings every day.
 */
export const DEFAULT_SETTINGS_TAB: SettingsTabId = "general";

/**
 * Where `/account` lands inside a project. The standalone account page is
 * kept for surfaces with no project (welcome, projectless chats).
 */
export const ACCOUNT_SETTINGS_ROUTE = "/settings?tab=general";

export type SettingEntry = {
  /** Stable dotted id, `<tab>.<slug>`. Used by tests and telemetry, not URLs. */
  id: string;
  /** Human label — what the palette shows and what the card is titled. */
  label: string;
  /** Extra search terms. The label is always matched; don't repeat its words. */
  keywords: string[];
  tab: SettingsTabId;
  /** DOM id of the card, so `?tab=<tab>#<anchor>` lands on it. */
  anchor: string;
  scope: SettingScope;
  /** How the setting behaves in the hosted web client. */
  web: SettingWebScope;
  /** Group heading the card sits under, within its tab. */
  group: string;
  /**
   * Only the hosted web client renders this card. The desktop reaches the same
   * controls another way (provider accounts live on each provider's page), so
   * its nav, search and palette must not offer an anchor it never draws.
   */
  webOnly?: true;
  /** Read and saved through an open project, so it has no card in Settings with none open. */
  needsProject?: true;
  /** On the web, the card shows only for an open project with a GitHub repository. */
  webNeedsGithubRepo?: true;
  /** Only macOS has this capability; elsewhere nav, search and the palette never offer it. */
  macOnly?: true;
  /** On a computer's own page (Your computers › one computer), so a link needs a computer: this one unless it names another. */
  onMachinePage?: true;
};

/** A catalogue tile's anchor on the Integrations home: `#add-mcp-<entry id>`. */
const MCP_CATALOGUE_ANCHOR_PREFIX = "add-mcp-";

export function mcpCatalogueAnchor(entryId: string): string {
  return `${MCP_CATALOGUE_ANCHOR_PREFIX}${entryId}`;
}

/** The settings entry of a catalogue quick setup: `ade://settings/integrations.mcp-<id>`. */
export function mcpCatalogueSettingsEntryId(entryId: string): string {
  return `integrations.mcp-${entryId}`;
}

/** The catalogue entry id an anchor or hash names, or null. */
export function mcpCatalogueIdFromAnchor(anchorOrHash: string): string | null {
  const anchor = anchorOrHash.replace(/^#/, "");
  return anchor.startsWith(MCP_CATALOGUE_ANCHOR_PREFIX) ? anchor.slice(MCP_CATALOGUE_ANCHOR_PREFIX.length) || null : null;
}

/**
 * Every setting ADE exposes. Order within a tab is the render order.
 */
export const SETTINGS_ENTRIES: readonly SettingEntry[] = [
  // ── Account ──────────────────────────────────────────────────────────────
  {
    id: "account.profile",
    label: "Your account",
    keywords: ["profile", "sign in", "sign out", "log out", "email", "avatar", "identity", "account", "google", "apple", "which account"],
    tab: "general",
    anchor: "account-profile",
    scope: "account",
    web: "account",
    group: "Account",
  },
  {
    id: "account.sign-out",
    label: "Sign out of this computer",
    keywords: ["log out", "sign out", "leave", "switch account", "delete account", "remove account", "delete my account", "close account"],
    tab: "general",
    anchor: "account-sign-out",
    scope: "account",
    web: "account",
    group: "Account",
  },
  {
    id: "account.promo-code",
    label: "Promo code",
    keywords: ["promo", "coupon", "code", "gift", "invite code", "redeem", "credits", "invite a friend code"],
    tab: "general",
    anchor: "account-invite",
    scope: "account",
    web: "account",
    group: "Account",
  },
  // Desktop only: a browser can't read a computer's Tailscale or change its relay.
  {
    id: "account.privateNetwork",
    label: "Private network",
    keywords: ["tailscale", "tailnet", "magicdns", "https", "certificates", "relay", "ade relay", "turn off relay", "private", "network", "routes", "connection", "connect", "reach my computer", "vpn"],
    tab: "machines",
    anchor: "account-private-network",
    scope: "account",
    web: "hidden",
    group: "Connections",
  },


  // ── Sharing ──────────────────────────────────────────────────────────────
  // Desktop only: the owner's share actions are user-only runtime actions the
  // web client has no channel for.
  {
    id: "sharing.by-me",
    label: "Lanes you shared",
    keywords: ["share", "sharing", "guest", "invite", "revoke", "remove access", "stop sharing", "collaborate", "access", "people with access", "shared by me", "share a lane", "share my lane"],
    tab: "sharing",
    anchor: "sharing-by-me",
    scope: "account",
    web: "hidden",
    group: "Sharing",
  },
  {
    id: "sharing.with-me",
    label: "Lanes shared with you",
    keywords: ["share", "sharing", "guest", "leave", "invited", "accept", "decline", "shared with me"],
    tab: "sharing",
    anchor: "sharing-with-me",
    scope: "account",
    web: "hidden",
    group: "Sharing",
  },
  {
    id: "sharing.defaults",
    label: "Default access",
    keywords: ["share", "sharing", "rights", "default rights", "preset", "default", "watch", "comment", "suggest", "collaborate"],
    tab: "sharing",
    anchor: "sharing-defaults",
    scope: "account",
    web: "hidden",
    group: "Sharing",
  },

  // ── Projects ─────────────────────────────────────────────────────────────
  // The account's list; each copy's size is read from its own machine.
  {
    id: "projects.list",
    label: "Your projects",
    keywords: ["projects", "repositories", "repos", "copies", "computers", "folders", "where", "disk", "size", "space", "remove", "main copy", "last used", "project list", "remove project"],
    tab: "projects",
    anchor: "projects-list",
    scope: "account",
    web: "account",
    group: "Projects",
  },

  {
    id: "projects.connections",
    label: "Project connections",
    keywords: ["MCP", "accounts", "exceptions", "access", "project defaults", "only selected", "project connections", "computers", "credentials"],
    tab: "projects",
    anchor: "projects-connections",
    scope: "account",
    web: "account",
    group: "Projects",
  },

  // ── Connected apps (Composio + unified catalogue) ────────────────────────
  {
    id: "integrations.apps",
    label: "Connect apps",
    keywords: [
      "apps", "composio", "gmail", "google", "calendar", "drive", "slack", "discord",
      "instagram", "linkedin", "youtube", "outlook", "microsoft", "zoom", "hubspot",
      "salesforce", "trello", "messages", "contacts", "notes", "reminders", "mail", "location",
      "permissions", "read", "write", "delete", "where", "connector",
      "connect gmail",
    ],
    tab: "integrations",
    anchor: "connect-apps",
    scope: "account",
    web: "account",
    group: "Apps",
  },

  // ── MCP servers ──────────────────────────────────────────────────────────
  // Hidden on the hosted web client: a browser has no account-settings or
  // vault bridge, and the checks and the import read files on a computer.
  {
    id: "mcp.servers",
    label: "MCP servers",
    keywords: ["mcp", "model context protocol", "tools", "server", "stdio", "http", "sse", "context7", "registry", "header", "env", "secret", "token"],
    tab: "integrations",
    anchor: "mcp-servers",
    scope: "account",
    web: "hidden",
    group: "In your account",
  },
  {
    id: "mcp.found",
    label: "Import MCP servers from this computer",
    keywords: ["mcp", "import", "claude", "codex", "cursor", "opencode", "droid", "found", "config", "mcp.json", "config.toml"],
    tab: "integrations",
    anchor: "mcp-found",
    scope: "account",
    web: "hidden",
    group: "Found on this computer",
  },
  // One per quick setup on the Integrations home, so "posthog" finds PostHog.
  // Its tile carries the anchor; landing on it opens the server's add dialog
  // (or its row, once added). GitHub, Linear and Jira are their own entries.
  // Named only by brand: "mcp server" in 70 labels would bury MCP servers
  // itself in `ade settings find`.
  ...MCP_CATALOGUE_SETTINGS_INDEX.map(([id, name, publisher]): SettingEntry => ({
    id: mcpCatalogueSettingsEntryId(id),
    label: name,
    keywords: [publisher],
    tab: "integrations",
    anchor: mcpCatalogueAnchor(id),
    scope: "account",
    web: "hidden",
    group: "MCP servers",
  })),

  // ── General ──────────────────────────────────────────────────────────────
  // Settings opens here. Its cards read this computer over plain IPC and the
  // open project through the tab's binding, which a browser has neither of.
  // The ids keep `overview.` and `general.`: deeplinks and telemetry hold them.
  {
    id: "overview.attention",
    label: "Needs attention",
    keywords: ["problems", "issues", "fix", "health", "doctor", "broken", "warnings", "errors", "check"],
    tab: "general",
    anchor: "needs-attention",
    scope: "machine",
    web: "hidden",
    group: "Overview",
  },
  {
    id: "overview.glance",
    label: "At a glance",
    keywords: ["summary", "status", "version", "disk", "free space", "lanes", "usage", "sign in", "dashboard"],
    tab: "general",
    anchor: "at-a-glance",
    scope: "machine",
    web: "account",
    group: "Overview",
  },

  // ── General › ADE, and System → Advanced ─────────────────────────────────
  {
    id: "general.background-service",
    label: "Background service",
    keywords: ["background", "service", "brain", "stop", "quit", "agents", "login item", "daemon", "runtime"],
    tab: "advanced",
    anchor: "background-service",
    scope: "machine",
    // Stopping the service is a desktop action on this computer.
    web: "hidden",
    group: "Background service",
  },
  {
    id: "general.quit-confirmation",
    label: "Ask before quitting",
    keywords: ["quit", "close", "exit", "confirm", "background", "agents", "don't ask again", "stop asking to quit", "close app"],
    tab: "machines",
    onMachinePage: true,
    anchor: "quit-confirmation",
    scope: "machine",
    // The question is asked by the desktop app when it quits.
    web: "hidden",
    group: "This computer",
  },
  {
    id: "storage.diagnostics",
    label: "Service status",
    keywords: ["diagnostics", "debug", "health", "troubleshoot", "slow", "failed", "memory", "repair", "restart", "brain", "service"],
    tab: "advanced",
    anchor: "diagnostics",
    scope: "machine",
    web: "hidden",
    group: "Background service",
  },
  {
    id: "general.about",
    label: `${BRAND.NAME} version`,
    keywords: ["version", "build", "license", "logs", "support", "about", "about ade", "check for updates", "new version", "what version", "latest version", "up to date"],
    tab: "general",
    anchor: "about",
    scope: "machine",
    web: "hidden",
    group: "Version and updates",
  },
  {
    id: "general.update-track",
    label: "Update track",
    keywords: ["stable", "beta", "track", "channel", "prerelease", "switch", "builds", "switch to beta", "get beta", "leave beta", "early access", "nightly"],
    tab: "general",
    anchor: "update-track",
    scope: "account",
    // Switching installs a build on this computer.
    web: "hidden",
    group: "Version and updates",
  },
  {
    id: "general.auto-updates",
    label: "Install updates",
    keywords: ["update", "upgrade", "release", "channel", "version", "track", "stable", "beta", "update track", "auto update", "automatic updates", "update by itself", "when to update", "restart to update", "update now"],
    tab: "general",
    anchor: "auto-updates",
    scope: "account",
    web: "hidden",
    group: "Version and updates",
  },
  {
    id: "general.update-other-machines",
    label: "Updates on your computers",
    keywords: ["update", "upgrade", "version", "machines", "computers", "remote", "update all", "restart", "update all computers", "update my other computer", "update remotely"],
    tab: "machines",
    anchor: "update-other-machines",
    scope: "machine",
    // A browser cannot ask a machine to update itself.
    web: "hidden",
    group: "Your computers",
  },
  {
    id: "general.ade-cli",
    label: `${BRAND.NAME} command line`,
    keywords: ["cli", "terminal", "install", "path", "shell"],
    tab: "advanced",
    anchor: "ade-cli",
    scope: "machine",
    web: "hidden",
    group: "Command line",
  },
  {
    id: "general.diagnostics-sharing",
    // Not plain "Diagnostics": `storage.diagnostics` already owns that label,
    // and two identically named search hits pointing at different tabs is a
    // coin flip for whoever is looking for the report button.
    label: `Send a report to ${BRAND.NAME}`,
    keywords: ["diagnostics", "crash", "report", "report issue", "error", "send", "support"],
    tab: "advanced",
    anchor: "diagnostics-sharing",
    scope: "machine",
    // The report is built on this machine by the desktop app; a browser cannot build one.
    web: "hidden",
    group: "Privacy",
  },
  {
    id: "advanced.import-apps",
    label: "Import from another app",
    keywords: ["import", "migrate", "switch", "move", "transfer", "t3", "t3 code", "chats", "projects", "history"],
    tab: "projects",
    anchor: "import-apps",
    scope: "machine",
    // Reads another desktop app's files on this computer.
    web: "hidden",
    group: "Your projects",
  },
  {
    id: "advanced.database-copies",
    label: "Database copies",
    keywords: ["database", "backup", "copy", "snapshot", "restore", "go back", "downgrade", "previous version", "bak", "data"],
    tab: "advanced",
    anchor: "database-copies",
    scope: "machine",
    // Files on this computer, listed and deleted by the desktop app here.
    web: "hidden",
    group: "Database copies",
  },
  {
    id: "general.reset",
    label: `Reset or uninstall ${BRAND.NAME}`,
    keywords: ["reset", "uninstall", "remove", "wipe", "start over", "fresh install", "broken", "delete app", "remove app", "start again"],
    tab: "advanced",
    anchor: "reset-ade",
    scope: "machine",
    web: "hidden",
    group: "Reset",
  },

  // ── System → Machines ────────────────────────────────────────────────────
  {
    id: "machines.list",
    label: "Your computers",
    keywords: ["computers", "machines", "remote", "status", "version", "track", "disk", "service", "online", "offline", "mac studio", "windows", "rename computer", "forget computer", "remove computer", "add a computer", "pair", "reconnect", "lost laptop"],
    tab: "machines",
    anchor: "machines-list",
    scope: "account",
    // A browser has no list of machines of its own to show.
    web: "account",
    group: "Your computers",
  },
  {
    id: "machines.checks-allowed",
    label: "Let agents run checks here without asking",
    keywords: ["checks", "simulator", "emulator", "auto allow", "without asking", "agents using my mac", "agents use my computer", "stop agents", "trust", "peer", "other computer", "approval", "nag", "popups", "ios", "android"],
    tab: "machines",
    onMachinePage: true,
    anchor: "checks-allowed",
    scope: "account",
    // On a computer's own page, which the web app does not draw.
    web: "hidden",
    group: "Your computers",
  },
  {
    id: "machines.disk",
    label: "Free disk space on this computer",
    keywords: ["available storage", "local drive", "free space"],
    tab: "machines",
    onMachinePage: true,
    anchor: "machine-disk",
    scope: "machine",
    web: "hidden",
    group: "This computer",
  },
  {
    id: "machines.memory",
    label: "Memory",
    keywords: ["ram", "memory", "slow", "busy", "cpu", "what uses memory", "swap", "mac slow", "computer slow", "slow computer"],
    tab: "advanced",
    anchor: "memory",
    scope: "machine",
    web: "hidden",
    group: "Repair",
  },

  // ── Browser, Advanced, Keyboard ──────────────────────────────────────────────────────
  {
    id: "general.keep-awake",
    label: "Keep awake while agents work",
    keywords: ["sleep", "awake", "lid", "idle", "power", "battery", "caffeinate", "pmset", "asleep", "falls asleep", "stay awake", "goes to sleep", "screen off", "clamshell"],
    tab: "machines",
    onMachinePage: true,
    anchor: "keep-awake",
    scope: "machine",
    // A browser holds no power lock and cannot read the machine's sleep
    // settings, so the write would resolve against nothing.
    web: "hidden",
    group: "This computer",
  },
  {
    id: "behaviour.terminal-shell",
    label: "Terminal shell",
    keywords: ["shell", "terminal", "zsh", "bash", "fish", "powershell", "pwsh", "cmd", "git bash", "default shell", "default terminal shell"],
    tab: "machines",
    onMachinePage: true,
    anchor: "terminal-shell",
    scope: "machine",
    // On a computer's own page, which the web app does not draw.
    web: "hidden",
    group: "This computer",
  },
  {
    id: "general.capture-gesture",
    label: "Screen capture",
    keywords: ["screenshot", "capture", "screen", "gesture", "command", "ctrl", "window", "cto", "shortcut", "capture with a key gesture"],
    tab: "keyboard",
    anchor: "capture-gesture",
    scope: "machine",
    // A browser tab cannot watch the keyboard outside itself or read another
    // window's pixels, and the setting drives a native helper that only the
    // desktop main process can run.
    web: "hidden",
    group: "Screen capture",
  },
  {
    id: "general.link-open-mode",
    label: "Open links",
    keywords: ["browser", "external", "system browser", "in-app", "click", "url", "hyperlink"],
    tab: "browser",
    anchor: "link-open-mode",
    scope: "machine-repo",
    // The built-in browser is an Electron surface with a machine-local profile;
    // a hosted tab has neither, and its own browser already owns link handling.
    web: "hidden",
    group: "Links",
  },
  {
    id: "general.browser-agent-access",
    label: `Agents can use the ${BRAND.NAME} browser`,
    keywords: ["browser", "agent", "approve", "approval", "allow", "block", "lane", "chat", "permission", "consent", "signed in"],
    tab: "browser",
    anchor: "browser-agent-access",
    scope: "machine",
    // The ADE browser and its signed-in profile live in the desktop main
    // process; a hosted tab has neither.
    web: "hidden",
    group: `${BRAND.NAME} browser`,
  },
  {
    id: "general.browser-downloads",
    label: "Downloads go to",
    keywords: ["downloads", "save files", "folder", "directory", "download folder"],
    tab: "browser",
    anchor: "browser-download-folder",
    scope: "machine",
    web: "hidden",
    group: "Browser",
  },
  {
    id: "general.browser-search",
    label: "Search engine",
    keywords: ["google", "duckduckgo", "bing", "address bar", "search with"],
    tab: "browser",
    anchor: "browser-search-engine",
    scope: "machine",
    web: "hidden",
    group: "Browser",
  },
  {
    id: "general.browser-certificates",
    label: "Certificates you trust",
    keywords: ["certificate", "https", "self-signed", "ssl", "tls", "local site", "warning", "trusted certificates"],
    tab: "browser",
    anchor: "browser-trusted-certificates",
    scope: "machine",
    web: "hidden",
    group: "Browser",
  },
  {
    id: "general.browser-settings",
    label: "Tabs for each project",
    keywords: ["tabs", "tab limit", "how many tabs", "max tabs", "open tabs"],
    tab: "browser",
    anchor: "browser-tab-limit",
    scope: "machine",
    web: "hidden",
    group: "Browser",
  },
  {
    id: "general.browser-auto-grant",
    label: "Camera, microphone and location",
    keywords: ["camera", "microphone", "location", "geolocation", "permission", "auto", "approve", "site permissions", "agents and site permissions"],
    tab: "browser",
    anchor: "browser-auto-grant",
    scope: "machine",
    web: "hidden",
    group: `${BRAND.NAME} browser`,
  },

  // ── Project → Location ───────────────────────────────────────────────────
  {
    id: "location.project-name",
    label: "Project name",
    keywords: ["rename", "display name", "title"],
    tab: "location",
    anchor: "project-name",
    scope: "account-repo",
    web: "hidden",
    group: "Project",
  },
  {
    id: "location.copies",
    label: "Copies of this project",
    keywords: ["copies", "copy", "computers", "main copy", "remove copy", "folder"],
    tab: "location",
    anchor: "project-copies",
    scope: "account-repo",
    web: "hidden",
    group: "This project",
  },
  {
    id: "general.project-location",
    label: "Project location",
    keywords: ["move", "relocate", "drive", "disk", "external", "folder", "path", "space", "storage"],
    tab: "location",
    anchor: "project-location",
    scope: "machine",
    web: "hidden",
    group: "Location",
    // Moving needs macOS's copy and drive tools.
    macOnly: true,
  },

  {
    id: "storage.project-health",
    label: "Project checks",
    keywords: ["issues", "problems", "fix", "check", "moved", "paths", "doctor", "broken", "health", "dependencies", "venv", "trust", "git links"],
    tab: "location",
    anchor: "project-health",
    scope: "machine-repo",
    web: "hidden",
    group: "Checks",
  },

  // ── Appearance ───────────────────────────────────────────────────────────
  {
    id: "appearance.theme",
    label: "Theme",
    keywords: ["dark", "light", "dark mode", "light mode", "color", "accent", "import", "export", "vscode", "palette", "corners", "shadow", "backdrop", "scanlines", "serif", "monospace", "black", "night mode", "colors"],
    tab: "appearance",
    anchor: "theme",
    scope: "machine",
    web: "browser",
    group: "Theme",
  },
  {
    id: "appearance.background",
    label: "Background",
    keywords: ["wallpaper", "picture", "image", "photo", "scene", "shuffle", "gradient", "background"],
    tab: "appearance",
    anchor: "background",
    scope: "machine",
    web: "browser",
    group: "Background",
  },
  {
    id: "appearance.schedule",
    label: "Schedule",
    keywords: ["schedule", "time of day", "day", "night", "automatic", "dark at night", "light during the day", "switch"],
    tab: "appearance",
    anchor: "schedule",
    scope: "machine",
    web: "browser",
    group: "Background",
  },
  {
    id: "appearance.chat-font-size",
    label: "Text size",
    keywords: ["text size", "typography", "zoom", "bigger", "smaller", "chat font size", "chat text size", "font size"],
    tab: "chat",
    anchor: "chat-font-size",
    scope: "account",
    web: "browser",
    group: "Transcript",
  },
  {
    id: "appearance.transcript-density",
    label: "Space between messages",
    keywords: ["compact", "comfortable", "spacious", "spacing", "transcript density", "density"],
    tab: "chat",
    anchor: "transcript-density",
    scope: "account",
    web: "browser",
    group: "Transcript",
  },
  {
    id: "appearance.chat-tint",
    label: "Color of each agent",
    keywords: ["chat tint", "tint", "color", "colored mode", "runtime color"],
    tab: "chat",
    anchor: "chat-tint",
    scope: "account",
    web: "browser",
    group: "Transcript",
  },
  {
    id: "appearance.chat-bubble",
    label: "Your messages",
    keywords: ["bubble", "gradient", "solid", "color", "colour", "my messages", "message bubble", "my bubble"],
    tab: "chat",
    anchor: "chat-bubble-fill",
    scope: "account",
    web: "browser",
    group: "How chats look",
  },
  {
    id: "appearance.chat-corners",
    label: "Corners",
    keywords: ["radius", "rounded", "sharp", "soft", "geometry", "chat corners", "round corners"],
    tab: "chat",
    anchor: "chat-corners",
    scope: "account",
    web: "browser",
    group: "Transcript",
  },
  {
    id: "appearance.code-block-copy",
    label: "Copy button on code",
    keywords: ["copy", "snippet", "float", "top", "bottom", "code block copy button"],
    tab: "chat",
    anchor: "code-block-copy-position",
    scope: "account",
    web: "browser",
    group: "Transcript",
  },
  {
    id: "appearance.message-minimap",
    label: "Message minimap",
    keywords: ["minimap", "gutter", "tick", "jump", "navigate"],
    tab: "chat",
    anchor: "user-message-minimap",
    scope: "account",
    web: "browser",
    group: "Transcript",
  },
  {
    id: "appearance.drafts",
    label: "Drafts button",
    keywords: ["bookmark", "stash", "composer", "save prompt"],
    tab: "chat",
    anchor: "drafts-button",
    scope: "account",
    web: "browser",
    group: "Composer",
  },
  {
    id: "appearance.launch-prompt",
    label: "Copy each prompt I send",
    keywords: ["clipboard", "launch", "prompt", "new chat", "copy prompts to clipboard"],
    tab: "chat",
    anchor: "chat-launch-clipboard",
    scope: "account",
    web: "browser",
    group: "Composer",
  },
  {
    id: "appearance.prompt-history",
    label: "Remind me about a copied prompt",
    keywords: ["clipboard", "reminder", "copy reminder", "prompt history", "copied"],
    tab: "chat",
    anchor: "prompt-history",
    scope: "account",
    web: "browser",
    group: "How chats look",
  },
  {
    id: "appearance.new-chat-page",
    label: "New chat page",
    keywords: ["home", "empty chat", "greeting", "widgets", "start page", "prompt box", "layout", "blank page"],
    tab: "chat",
    anchor: "new-chat-page",
    scope: "machine",
    web: "browser",
    group: "New chats and the grid",
  },
  {
    id: "chat.fast-mode",
    label: "Fast mode",
    keywords: ["fast", "speed", "ultra", "ultrafast", "priority", "service tier", "spend", "cost", "account"],
    tab: "chat",
    anchor: "fast-mode",
    // One row in the account store, so every computer signed into this account
    // gets the same answer. Off by default.
    scope: "account",
    // The hosted web client has no account-settings store, but its chat adapter
    // carries this one row over the sync host (`chat.*FastModeEnabled`), so the
    // switch works there too.
    web: "account",
    group: "Speed & spend",
  },
  {
    id: "chat.send-with-enter",
    label: "Send with",
    keywords: ["enter", "return", "send", "new line", "composer", "shift enter", "send with enter", "cmd enter", "command enter", "ctrl enter"],
    tab: "chat",
    anchor: "send-with-enter",
    scope: "account",
    needsProject: true,
    web: "hidden",
    group: "Composer",
  },
  {
    id: "chat.prompt-suggestions",
    label: "Suggest my next message",
    keywords: ["suggest", "suggestion", "next prompt", "autocomplete", "tab", "follow up", "placeholder", "composer", "codex", "claude", "next prompt suggestions"],
    tab: "chat",
    anchor: "prompt-suggestions-codex",
    // The same in every project on every computer (an `ai.chat.*` row).
    scope: "account",
    needsProject: true,
    // The setting is the host's project configuration, which the hosted client cannot write.
    web: "hidden",
    group: "Composer",
  },
  {
    id: "chat.prompt-suggestions-claude",
    label: "Suggest my next message in Claude chats",
    keywords: ["suggest", "ghost text", "autocomplete", "claude", "next message", "next prompt suggestions in claude chats"],
    tab: "chat",
    anchor: "prompt-suggestions",
    scope: "account",
    web: "hidden",
    group: "While you type",
    needsProject: true,
  },
  {
    id: "keyboard.shortcuts",
    label: "Keyboard shortcuts",
    keywords: ["keyboard", "shortcut", "keybinding", "hotkey", "rebind", "chord", "key", "reset"],
    tab: "keyboard",
    anchor: "keyboard-shortcuts",
    // This computer's renderer storage (lib/keybindingStore.ts); the hosted client keeps its own in the browser.
    scope: "machine",
    web: "browser",
    group: "Shortcuts",
  },
  {
    id: "keyboard.quick-prompt",
    label: "Quick prompt",
    keywords: ["quick prompt", "global shortcut", "hotkey", "option space", "ctrl shift space", "floating", "new chat", "anywhere", "spotlight", "launcher"],
    tab: "keyboard",
    anchor: "quick-prompt",
    // A key for the whole computer, registered by this desktop's main process
    // and saved in its own state file. A browser tab cannot take a key outside itself.
    scope: "machine",
    web: "hidden",
    group: "Quick prompt",
  },
  {
    id: "keyboard.quick-slots",
    label: "Quick slots",
    keywords: ["keyboard", "shortcut", "chord", "slots", "leader", "one to nine", "composer", "actions"],
    tab: "keyboard",
    anchor: "quick-slots",
    // A renderer preference (localStorage), like the theme; it follows the browser profile.
    scope: "machine",
    web: "browser",
    group: "Quick slots",
  },
  {
    id: "keyboard.model-profiles",
    label: "Model profiles",
    keywords: ["model", "profile", "thinking", "effort", "quick slot", "preset", "composer"],
    tab: "keyboard",
    anchor: "model-profiles",
    scope: "machine",
    web: "browser",
    group: "Quick slots",
  },
  {
    id: "chat.smart-decisions",
    label: "Smart helper",
    keywords: ["jev", "opencode", "turn end", "question", "classifier", "bonus", "smart decisions", "ai helper"],
    tab: "chat",
    anchor: "smart-decisions",
    // The same in every project on every computer (an `ai.chat.*` row).
    scope: "account",
    needsProject: true,
    web: "hidden",
    group: "Agent behavior",
  },
  {
    id: "chat.smart-chat-status",
    label: "Tell when a chat waits on you",
    keywords: ["jev", "needs you", "question", "waiting", "cli", "status line", "turn end", "waiting on you"],
    tab: "chat",
    anchor: "smart-chat-status",
    // The same in every project on every computer (an `ai.chat.*` row).
    scope: "account",
    needsProject: true,
    web: "hidden",
    group: "Agent behavior",
  },
  {
    id: "chat.smart-plain-terminals",
    label: "Check plain terminals too",
    keywords: ["jev", "terminal", "shell", "waiting", "prompt", "privacy", "also check plain terminals"],
    tab: "chat",
    anchor: "smart-plain-terminals",
    // The same in every project on every computer (an `ai.chat.*` row).
    scope: "account",
    needsProject: true,
    web: "hidden",
    group: "Agent behavior",
  },
  {
    id: "chat.smart-settle-nudge",
    label: "Suggest settling finished chats",
    keywords: ["jev", "settle", "done", "finished", "idle", "settle finished chats"],
    tab: "chat",
    anchor: "smart-settle-nudge",
    // The same in every project on every computer (an `ai.chat.*` row).
    scope: "account",
    needsProject: true,
    web: "hidden",
    group: "Agent behavior",
  },
  {
    id: "chat.model-hint",
    label: "Suggest a model for a new chat",
    keywords: ["jev", "model hint", "effort", "suggest", "model", "opencode", "composer", "model and effort hint"],
    tab: "chat",
    anchor: "model-hint",
    // The same in every project on every computer (an `ai.chat.*` row).
    scope: "account",
    needsProject: true,
    web: "hidden",
    group: "Agent behavior",
  },
  {
    id: "chat.smart-palette",
    label: "Suggest a command in ⌘K",
    keywords: ["jev", "command palette", "cmd k", "suggested", "commands", "⌘k suggestions"],
    tab: "chat",
    anchor: "smart-palette",
    // The same in every project on every computer (an `ai.chat.*` row).
    scope: "account",
    needsProject: true,
    web: "hidden",
    group: "Agent behavior",
  },
  {
    id: "chat.smart-lane-emoji",
    label: "Pick an emoji for a new lane",
    keywords: ["jev", "emoji", "lane", "icon", "lane emoji"],
    tab: "chat",
    anchor: "smart-lane-emoji",
    // The same in every project on every computer (an `ai.chat.*` row).
    scope: "account",
    needsProject: true,
    web: "hidden",
    group: "Agent behavior",
  },
  {
    id: "chat.jev-zen-credit",
    label: "Use my OpenCode Zen credit",
    keywords: ["jev", "opencode", "zen", "sign in", "credit", "balance"],
    tab: "chat",
    anchor: "jev-zen-credit",
    // Stays on this computer: it spends this computer's own Zen sign-in.
    scope: "machine-repo",
    web: "hidden",
    group: "Agent behavior",
  },
  {
    id: "chat.agent-questions",
    label: "Let agents ask you questions",
    keywords: ["ask", "question", "approval", "permission", "claude", "codex"],
    tab: "chat",
    anchor: "agent-questions",
    // Follows the account per repository (an `ai.chat.*` row).
    scope: "account-repo",
    web: "hidden",
    group: "Agent behavior",
  },
  {
    id: "chat.pi-extensions",
    label: "Use your Pi extensions",
    keywords: ["pi", "extensions", "tools"],
    tab: "chat",
    anchor: "pi-extensions",
    // Follows the account per repository (an `ai.chat.*` row).
    scope: "account-repo",
    web: "hidden",
    group: "Agent behavior",
  },
  {
    id: "chat.claude-mods",
    label: "Show what Claude mods draw",
    keywords: ["mods", "plugins", "claude code", "band", "status line", "pane", "toast"],
    tab: "chat",
    anchor: "claude-mods",
    // The same in every project on every computer (an `ai.chat.*` row).
    scope: "account",
    needsProject: true,
    // The setting is the host's project configuration, which the hosted client cannot write.
    web: "hidden",
    group: "Agent behavior",
  },
  {
    id: "appearance.preview",
    label: "Chat preview",
    keywords: ["preview", "sample", "example", "what it looks like"],
    tab: "chat",
    anchor: "appearance-preview",
    scope: "account",
    web: "browser",
    group: "Preview",
  },
  {
    id: "appearance.interface-font",
    label: "Interface font",
    keywords: ["font", "typeface", "geist", "system", "sans", "typography"],
    tab: "appearance",
    anchor: "interface-font",
    scope: "machine",
    web: "browser",
    group: "Interface",
  },
  {
    id: "appearance.code-font",
    label: "Code font",
    keywords: ["font", "monospace", "mono", "code", "jetbrains", "geist mono"],
    tab: "appearance",
    anchor: "code-font",
    scope: "machine",
    web: "browser",
    group: "Interface",
  },
  {
    id: "appearance.zoom",
    label: "Zoom",
    keywords: ["bigger", "smaller", "scale", "size", "text size", "ui size", "font size", "bigger font", "text too small", "everything bigger", "larger text"],
    tab: "appearance",
    anchor: "zoom",
    scope: "machine",
    web: "browser",
    group: "Interface",
  },
  {
    id: "appearance.reduce-motion",
    label: "Reduce motion",
    keywords: ["animation", "motion", "transitions", "accessibility"],
    tab: "appearance",
    anchor: "reduce-motion",
    scope: "machine",
    web: "browser",
    group: "Interface",
  },
  {
    id: "appearance.streamer-mode",
    label: "Streamer mode",
    keywords: ["privacy", "share screen", "hide", "redact", "recording", "demo", "pairing code", "email"],
    tab: "appearance",
    anchor: "streamer-mode",
    scope: "machine",
    web: "browser",
    group: "Interface",
  },
  {
    id: "appearance.focus-grid-chats",
    label: "Focus grid",
    keywords: ["focus", "grid", "tiles", "columns", "layout", "work", "screen size", "focus grid chats per page", "chats per page"],
    tab: "chat",
    anchor: "focus-grid-chats",
    scope: "machine",
    web: "browser",
    group: "New chats and the grid",
  },
  {
    id: "appearance.terminal",
    label: "Terminal text",
    keywords: ["terminal", "font", "monospace", "size", "line height", "scrollback", "shell"],
    tab: "appearance",
    anchor: "terminal-text",
    scope: "machine",
    web: "browser",
    group: "Terminal",
  },
  {
    id: "appearance.apple-realistic-body",
    label: "Draw the phone around the screen (iPhone)",
    keywords: ["apple", "simulator", "ios", "3d", "body", "mesh", "apple.realisticBody", "realistic body"],
    tab: "simulators",
    anchor: "apple-realistic-body",
    scope: "machine",
    web: "browser",
    group: "Apple Development",
  },
  {
    id: "appearance.apple-tap-rings",
    label: "Show taps (iPhone)",
    keywords: ["apple", "simulator", "ios", "recording", "overlay", "tap", "apple.recordingOverlays.tapRings", "tap rings in recordings"],
    tab: "simulators",
    anchor: "apple-tap-rings",
    scope: "machine",
    web: "browser",
    group: "Apple Development",
  },
  {
    id: "appearance.apple-typed-badges",
    label: "Show typed text (iPhone)",
    keywords: ["apple", "simulator", "ios", "recording", "overlay", "badge", "keyboard", "apple.recordingOverlays.keyBadges", "typed text in recordings"],
    tab: "simulators",
    anchor: "apple-typed-badges",
    scope: "machine",
    web: "browser",
    group: "Apple Development",
  },
  {
    id: "apple.auto-record",
    label: "Record when an agent drives (iPhone)",
    keywords: ["apple", "simulator", "ios", "recording", "auto", "proof", "agent", "apple.autoRecordAgentInput", "record agent input"],
    tab: "simulators",
    anchor: "apple-auto-record",
    scope: "machine",
    web: "browser",
    group: "Apple Development",
  },
  {
    id: "appearance.apple-remote-bitrate",
    label: "Picture quality from another device (iPhone)",
    keywords: ["apple", "simulator", "ios", "stream", "bitrate", "kbit", "remote", "apple.remoteBitrateKbpsCap", "remote viewer bitrate cap", "quality"],
    tab: "simulators",
    anchor: "apple-remote-bitrate",
    scope: "machine",
    web: "browser",
    group: "Apple Development",
  },
  {
    id: "appearance.apple-recordings-warn",
    label: "Warn about big recordings (iPhone)",
    keywords: ["apple", "simulator", "ios", "recording", "storage", "disk", "warn", "apple.recordingsWarnBytes", "recordings storage warning"],
    tab: "simulators",
    anchor: "apple-recordings-warn",
    scope: "machine",
    web: "browser",
    group: "Apple Development",
  },
  {
    id: "apple.xcode",
    label: "Xcode",
    keywords: ["apple", "xcode", "version", "update", "xcode-select", "developer folder", "command line tools", "first launch"],
    tab: "apple",
    anchor: "apple-xcode",
    scope: "machine",
    web: "machine",
    group: "Apple Development",
  },
  {
    id: "apple.disk-space",
    label: "Simulator and Xcode disk space",
    keywords: ["apple", "disk", "space", "storage", "cleanup", "free", "simulator", "xcode", "gb"],
    tab: "apple",
    anchor: "apple-space",
    scope: "machine",
    web: "machine",
    group: "Apple Development",
  },
  {
    id: "apple.default-computer",
    label: "Default computer",
    keywords: ["apple", "ios", "iphone", "simulator", "mac", "windows", "cloud iphone", "default machine", "which computer", "where to run", "ask me", "automatic", "everywhere", "cloud"],
    tab: "apple",
    anchor: "apple-default-computer",
    // The project's or the account's choice, not this computer's.
    scope: "account-repo",
    web: "machine",
    group: "Apple Development",
  },
  {
    id: "apple.default-simulator",
    label: "Default simulator",
    keywords: ["apple", "ios", "iphone", "ipad", "simulator", "model", "device type", "default", "new simulator", "sim_model"],
    tab: "apple",
    anchor: "apple-default-simulator",
    // The project's own choice, synced with it (`sim_model`), not this computer's.
    scope: "account-repo",
    web: "machine",
    group: "Apple Development",
  },
  {
    id: "apple.default-mac-computer",
    label: "Default computer for Mac apps",
    keywords: ["mac app", "macos", "desktop app", "cloud mac", "default machine", "which computer", "where to run", "ask me", "automatic", "everywhere", "cloud"],
    tab: "apple",
    anchor: "mac-default-computer",
    // The project's or the account's choice, not this computer's.
    scope: "account-repo",
    web: "machine",
    group: "Apple Development",
  },
  {
    id: "apple.simulators",
    label: "Simulators",
    keywords: ["apple", "ios", "iphone", "ipad", "simulator", "simulators", "coresimulator", "delete", "leftover"],
    tab: "apple",
    anchor: "apple-simulators",
    scope: "machine",
    web: "machine",
    group: "Apple Development",
  },
  {
    id: "apple.runtimes",
    label: "Simulator runtimes",
    keywords: ["apple", "ios", "runtime", "runtimes", "simulator", "remove", "replaced"],
    tab: "apple",
    anchor: "apple-runtimes",
    scope: "machine",
    web: "machine",
    group: "Apple Development",
  },
  {
    id: "apple.build-data",
    label: "Xcode build data",
    keywords: ["apple", "xcode", "deriveddata", "derived data", "build", "cache", "cleanup", "delete"],
    tab: "apple",
    anchor: "apple-build-data",
    scope: "machine",
    web: "machine",
    group: "Apple Development",
  },
  {
    id: "android.sdk",
    label: "Android SDK",
    keywords: ["android", "emulator", "avd", "sdk", "install", "licence", "license", "android cli", "adb", "platform-tools", "system image"],
    tab: "android",
    anchor: "android-sdk",
    scope: "machine",
    // The web client gets Android in P2 (plan §6).
    web: "hidden",
    group: "Android devices",
  },
  {
    id: "android.default-computer",
    label: "Default computer",
    keywords: ["android", "emulator", "default machine", "which computer", "where to run", "ask me", "automatic", "everywhere", "cloud"],
    tab: "android",
    anchor: "android-default-computer",
    // The project's or the account's choice, not this computer's.
    scope: "account-repo",
    web: "machine",
    group: "Android devices",
  },
  {
    id: "android.emulators",
    label: "Emulators",
    keywords: ["android", "emulator", "emulators", "avd", "disk", "space", "delete", "storage"],
    tab: "android",
    anchor: "android-emulators",
    scope: "machine",
    web: "hidden",
    group: "Android devices",
  },
  {
    id: "android.realistic-body",
    label: "Draw the phone around the screen (Android)",
    keywords: ["android", "emulator", "3d", "body", "bare screen", "android.realisticBody", "realistic body"],
    tab: "simulators",
    anchor: "android-realistic-body",
    scope: "machine",
    // How the Android pane draws the device in this window, like Apple's.
    web: "browser",
    group: "Android Development",
  },
  {
    id: "android.tap-rings",
    label: "Show taps (Android)",
    keywords: ["android", "emulator", "recording", "overlay", "tap", "tapRings", "tap rings in recordings"],
    tab: "simulators",
    anchor: "android-tap-rings",
    scope: "machine",
    // Kept by the machine that runs the emulator, written through the runtime.
    web: "machine",
    group: "Recording overlays",
  },
  {
    id: "android.typed-badges",
    label: "Show typed text (Android)",
    keywords: ["android", "emulator", "recording", "overlay", "badge", "keyboard", "keyBadges", "typed text in recordings"],
    tab: "simulators",
    anchor: "android-typed-badges",
    scope: "machine",
    // Kept by the machine that runs the emulator, written through the runtime.
    web: "machine",
    group: "Recording overlays",
  },
  {
    id: "android.auto-record",
    label: "Record when an agent drives (Android)",
    keywords: ["android", "emulator", "recording", "auto", "auto-record", "no-record", "proof", "agent", "autoRecordAgentInput", "record agent input"],
    tab: "simulators",
    anchor: "android-auto-record",
    scope: "machine",
    // Kept by the machine that runs the emulator, written through the runtime.
    web: "machine",
    group: "Automatic recording",
  },
  {
    id: "android.remote-bitrate",
    label: "Picture quality from another device (Android)",
    keywords: ["android", "emulator", "stream", "bitrate", "kbit", "remote", "remoteBitrateKbpsCap", "remote viewer bitrate cap", "quality"],
    tab: "simulators",
    anchor: "android-remote-bitrate",
    scope: "machine",
    // Kept by the machine that runs the emulator, written through the runtime.
    web: "machine",
    group: "Remote streaming",
  },
  {
    id: "android.recordings-warn",
    label: "Warn about big recordings (Android)",
    keywords: ["android", "emulator", "recording", "storage", "disk", "warn", "recordingsWarnBytes", "recordings storage warning"],
    tab: "simulators",
    anchor: "android-recordings-warn",
    scope: "machine",
    // Kept by the machine that runs the emulator, written through the runtime.
    web: "machine",
    group: "Recordings storage",
  },

  // ── Agents & Models ──────────────────────────────────────────────────────
  {
    id: "agents.api-connections",
    label: "API connections",
    keywords: ["connect api provider", "openai-compatible", "openai compatible", "custom provider", "base url", "endpoint",
      "api key", "byok", "gemini", "anthropic", "azure openai", "ollama", "lm studio", "chat completions", "responses", "opencode"],
    tab: "agents",
    anchor: "api-connections",
    scope: "account",
    web: "account",
    group: "Connections",
  },
  {
    id: "agents.providers",
    label: "AI connections",
    // Provider accounts and stored API keys are PANELS on each provider's page,
    // not pages of their own, so they own no anchor and cannot be entries here
    // (anchors are unique per entry). Their words live on the page that leads
    // to both, because before this "accounts" and "api keys" matched nothing in
    // ⌘K and the only way in was already knowing which provider to open.
    keywords: [
      "providers", "provider", "api key", "api keys", "keys", "byok", "stored key", "token", "openrouter",
      "anthropic", "openai", "claude", "codex", "auth", "model",
      "account", "accounts", "provider accounts", "second account", "another account",
      "multiple accounts", "instance", "switch account", "default account", "smart balance",
      "endpoint", "base url", "custom provider",
      "default model", "add api key", "change model", "ai provider", "log in to claude", "subscription",
    ],
    tab: "agents",
    anchor: "ai-providers",
    scope: "machine",
    web: "hidden",
    group: "Connections",
  },
  // Web has an accounts index. Claude also has its own per-computer page.
  {
    id: "agents.accounts",
    label: "AI accounts",
    keywords: [
      "account", "accounts", "claude", "codex", "sign in", "login", "second account",
      "default account", "switch account", "smart balance",
    ],
    tab: "agents",
    anchor: "ai-accounts",
    scope: "machine",
    web: "machine",
    group: "Connections",
    webOnly: true,
  },
  // One entry per provider, so ⌘K, settings search, and deeplinks land on the
  // provider's own page rather than the top of the list. The keywords carry the
  // brand names a user actually types — "anthropic", "factory", "xai" — none of
  // which appear in the labels.
  {
    id: "agents.provider.claude",
    label: "Claude Code",
    keywords: ["anthropic", "claude", "provider", "sign in", "api key", "model", "permission", "account", "accounts", "instance"],
    tab: "agents",
    anchor: "ai-provider-claude",
    scope: "machine",
    web: "machine",
    group: "Connections",
  },
  {
    id: "agents.provider.codex",
    label: "Codex CLI",
    keywords: ["openai", "chatgpt", "codex", "provider", "sign in", "api key", "model", "permission", "account", "accounts", "instance"],
    tab: "agents",
    anchor: "ai-provider-codex",
    scope: "machine",
    web: "machine",
    group: "Connections",
  },
  {
    id: "agents.provider.cursor",
    label: "Cursor",
    keywords: ["cursor", "provider", "oauth", "sign in", "api key", "model", "permission"],
    tab: "agents",
    anchor: "ai-provider-cursor",
    scope: "machine",
    web: "hidden",
    group: "Connections",
  },
  {
    id: "agents.provider.droid",
    label: "Droid",
    keywords: ["factory", "droid", "provider", "sign in", "api key", "model", "permission"],
    tab: "agents",
    anchor: "ai-provider-droid",
    scope: "machine",
    web: "hidden",
    group: "Connections",
  },
  {
    id: "agents.provider.muse",
    label: PROVIDER_DISPLAY_NAME.muse,
    keywords: ["muse", "meta", "muse code", "spark", "provider", "sign in", "api key", "model", "permission"],
    tab: "agents",
    anchor: "ai-provider-muse",
    scope: "machine",
    web: "hidden",
    group: "Connections",
  },
  {
    id: "agents.provider.pi",
    label: "Pi",
    keywords: ["pi", "earendil", "provider", "sign in", "model", "permission"],
    tab: "agents",
    anchor: "ai-provider-pi",
    scope: "machine",
    web: "hidden",
    group: "Connections",
  },
  {
    id: "agents.provider.opencode",
    label: "OpenCode",
    keywords: [
      "opencode", "provider", "sign in", "api key", "model", "permission",
      // The vendors OpenCode is still the only route to. Qwen, Moonshot/Kimi,
      // xAI/Grok, and GitHub Copilot moved to their own entries below, where a
      // user typing the brand now lands on the provider's own page.
      "openrouter", "groq", "together", "deepseek", "mistral", "google", "gemini",
      "ollama", "lm studio",
    ],
    tab: "agents",
    anchor: "ai-provider-opencode",
    scope: "machine",
    web: "hidden",
    group: "Connections",
  },
  {
    id: "agents.provider.qwen",
    label: "Qwen Code",
    keywords: ["qwen", "alibaba", "qwen code", "acp", "provider", "sign in", "api key", "openai", "base url", "model", "permission"],
    tab: "agents",
    anchor: "ai-provider-qwen",
    scope: "machine",
    web: "hidden",
    group: "Connections",
  },
  {
    id: "agents.provider.kimi",
    label: "Kimi",
    keywords: ["kimi", "moonshot", "moonshotai", "kimi code", "acp", "provider", "sign in", "model", "permission"],
    tab: "agents",
    anchor: "ai-provider-kimi",
    scope: "machine",
    web: "hidden",
    group: "Connections",
  },
  {
    id: "agents.provider.grok",
    label: "Grok",
    keywords: ["grok", "xai", "x.ai", "acp", "provider", "sign in", "api key", "model", "permission"],
    tab: "agents",
    anchor: "ai-provider-grok",
    scope: "machine",
    web: "hidden",
    group: "Connections",
  },
  {
    id: "agents.provider.copilot",
    label: "GitHub Copilot",
    keywords: ["copilot", "github", "github copilot", "acp", "provider", "sign in", "model", "permission"],
    tab: "agents",
    anchor: "ai-provider-copilot",
    scope: "machine",
    web: "hidden",
    group: "Connections",
  },
  {
    id: "agents.provider.devin",
    label: "Devin",
    keywords: ["devin", "windsurf", "cognition", "acp", "provider", "sign in", "api key", "model"],
    tab: "agents",
    anchor: "ai-provider-devin",
    scope: "machine",
    web: "hidden",
    group: "Connections",
  },
  {
    id: "agents.provider.antigravity",
    label: "Antigravity",
    keywords: ["antigravity", "agy", "gemini", "google", "acp", "provider", "sign in", "api key", "model"],
    tab: "agents",
    anchor: "ai-provider-antigravity",
    scope: "machine",
    web: "machine",
    group: "Connections",
  },
  {
    // The id and anchor keep the old word: they are storage and deeplinks, and
    // renaming them would break every saved link. Only the label is copy.
    id: "agents.harnesses",
    label: "Agent presets",
    // "harness"/"harnesses"/"preset" stay as keywords: older docs and
    // screenshots used them, and someone may still search for them.
    // "body"/"brain" were internal shorthand that leaked into the wizard copy
    // and have been removed from it; searching for them should not teach a
    // vocabulary the product no longer speaks.
    keywords: ["custom", "custom provider", "harness", "harnesses", "preset", "model", "account", "profile", "combination", "subagent", "launch", "logo"],
    tab: "agents",
    anchor: "ai-harnesses",
    scope: "account",
    // A custom setup names a provider account and a stored key, both of which
    // are machine-local facts the hosted client cannot read or write.
    web: "hidden",
    group: "Connections",
  },
  {
    id: "agents.scheduled-work",
    label: "Pause all scheduled work",
    keywords: ["background work", "jobs", "cron", "wakeup", "loop", "schedule", "pause"],
    tab: "chat",
    anchor: "scheduled-work",
    // Pauses every project on every computer.
    scope: "account",
    needsProject: true,
    web: "hidden",
    group: "Scheduled work",
  },
  {
    id: "agents.budget",
    label: "Spend cap",
    keywords: ["budget", "cost", "limit", "dollars", "spend", "cap", "block", "warn", "spending limit", "spend limit", "limit spending", "max spend", "daily limit"],
    tab: "stats",
    anchor: "budget-cap",
    // The account's, per repository (`shared/spendCap.ts`); a folder with no
    // GitHub repository keeps this computer's cap.
    scope: "account-repo",
    web: "account",
    group: "Budget",
  },
  {
    id: "agents.dictation",
    label: "Dictation",
    keywords: ["voice input", "dictation", "microphone", "speech", "whisper", "transcribe", "pause music"],
    tab: "voice",
    anchor: "voice-input",
    scope: "account",
    web: "hidden",
    group: "Voice",
  },
  {
    id: "chat.continue-after-restart",
    label: "Continue chats after a restart",
    keywords: ["resume", "restart", "update", "crash", "reboot", "pick up", "continue", "auto resume", "chats after update"],
    tab: "machines",
    onMachinePage: true,
    // The same anchor it had under Notifications › Scheduled work, so links
    // made then still land: a `#hash` names the card and wins over `?tab=`.
    anchor: "continue-after-restart",
    // `~/.ade/continue-after-restart.json`: one value per machine, read by
    // that machine's brain when it decides a resume.
    scope: "machine",
    web: "hidden",
    group: "This computer",
  },
  {
    id: "chat.voice-conversations",
    label: "Voice calls",
    keywords: ["voice", "voice conversations", "daex voice", "gemini", "gemini live", "talk", "speak", "realtime", "codex voice", "api key", "engine", "sample", "personality", "call", "conversation"],
    tab: "voice",
    anchor: "voice-conversations",
    scope: "account",
    web: "account",
    group: "Voice",
  },

  // ── Lanes, Deleted & Archived, Disk space, Agents ───────────────────────
  // Project → Lanes holds the lanes and how new ones start; Project → Deleted
  // & archived what can be brought back; Project → Disk space the space and
  // cleanups; Project → Agents what agents keep about the project. Entry ids keep their old namespaces (`storage.*`,
  // `archive.*`, `lanes-git.pr-chat-transcripts`): deeplinks and telemetry
  // hold them.
  {
    id: "lanes-git.lanes",
    label: "Every lane",
    keywords: ["lanes", "stale", "merged", "done", "archive", "bulk", "clean up", "worktree", "dirty", "unpushed", "running", "your lanes", "lane list", "old lanes", "delete lanes", "archive lanes"],
    tab: "lanes-git",
    anchor: "lane-list",
    scope: "machine-repo",
    web: "hidden",
    group: "Lanes",
  },
  {
    id: "storage.usage",
    label: "What takes room",
    keywords: ["space", "size", "clean", "reclaim", "gb", "free", "disk", "storage", "usage", "clean up safely", "disk full", "free up space", "free up disk space", "disk space", "running out of space", "storage full", "what takes space", "folder size", "clear cache", "clear caches", "whole computer", "all projects"],
    tab: "storage",
    anchor: "storage",
    scope: "machine-repo",
    web: "hidden",
    group: "Storage",
  },
  {
    id: "storage.chat-history",
    label: "Chats and terminals on disk",
    keywords: ["compress", "gzip", "transcripts", "old chats", "archived chats", "settled chats", "cold storage", "shrink", "db compression", "history size", "chat history size", "compress chats", "chat & terminal history"],
    tab: "storage",
    anchor: "storage-chat-history",
    scope: "machine-repo",
    web: "hidden",
    group: "Storage",
  },
  {
    id: "storage.deleted-lane-chats",
    label: "Chats from deleted lanes",
    keywords: ["deleted chats", "leftover chats", "orphaned transcripts", "remove old chats", "where are my chats", "jsonl", "transcripts folder", "lost chats", "reminder"],
    tab: "storage",
    anchor: "storage-deleted-chats",
    scope: "machine-repo",
    web: "hidden",
    group: "Storage",
  },
  {
    id: "storage.provider-history",
    label: "History of your AI tools",
    keywords: ["claude sessions", "codex sessions", ".claude", ".codex", "opencode", "droid", "cursor", "copilot", "grok", "session files", "cleanupPeriodDays", "provider storage", "agent history size", "provider history"],
    tab: "storage",
    anchor: "storage-provider-history",
    scope: "machine-repo",
    web: "hidden",
    group: "Storage",
  },
  {
    id: "archive.items",
    label: "Archived lanes and chats",
    keywords: ["archive", "archived", "restore", "unarchive", "delete", "cleanup", "old", "lanes", "chats", "shells", "archived chats"],
    tab: "deleted",
    anchor: "archive",
    scope: "machine-repo",
    web: "machine",
    group: "Archive",
  },
  {
    id: "storage.recentlyDeleted",
    label: "Recently deleted",
    keywords: [
      "recently deleted chats", "deleted lanes", "restore lane", "saved work", "uncommitted",
      "deleted chats", "recently deleted", "recover chat", "restore chat", "undo delete", "undelete",
      "reopen chat", "trash", "bin", "recycle", "deleted", "lost chat", "chat history", "bring back",
      "undelete chat", "deleted by mistake", "get back",
    ],
    tab: "deleted",
    anchor: "recently-deleted",
    scope: "machine-repo",
    web: "machine",
    group: "Archive",
  },
  {
    id: "storage.cleanups",
    label: "Past cleanups",
    keywords: ["cleanup", "freed", "maintenance", "journal", "reclaimed", "storage doctor", "search index", "vacuum", "duplicate transcripts", "database size", "cleanup history"],
    tab: "storage",
    anchor: "storage-cleanups",
    scope: "machine-repo",
    web: "hidden",
    group: "Cleanups",
  },
  {
    id: "storage.dev-tools",
    label: "Xcode, simulators and emulators on disk",
    keywords: ["xcode", "deriveddata", "simulator", "runtime", "emulator", "avd", "android", "disk", "space", "developer tools", "outside this project", "whole computer"],
    tab: "storage",
    anchor: "storage-dev-tools",
    scope: "machine-repo",
    web: "hidden",
    group: "Storage",
  },
  {
    id: "storage.lane-rules",
    label: "Archive idle lanes",
    keywords: ["archive", "archive lanes automatically", "automatic cleanup", "auto archive", "idle", "inactivity", "cleanup", "rules", "worktree", "retention", "lane storage rules", "days", "never"],
    tab: "storage",
    anchor: "lane-storage-rules",
    scope: "machine-repo",
    web: "hidden",
    group: "Cleanups",
  },
  {
    id: "storage.archived-lanes",
    label: "Clean up archived lanes",
    keywords: ["archived lanes", "archived", "reclaim", "remove folder", "worktree", "delete after", "delete archived lanes", "auto delete", "local branch", "ask me", "automatically", "retention", "days", "free up space and delete archived lanes", "remove archived lanes"],
    tab: "storage",
    anchor: "archived-lanes",
    scope: "machine-repo",
    web: "hidden",
    group: "Cleanups",
  },
  {
    id: "storage.lane-build-output",
    label: "Remove build output from idle lanes",
    keywords: ["node_modules", "dist", "build", "target", ".next", "build output", "clean build output", "idle", "disk space", "free space", "cleanup", "reinstall"],
    tab: "storage",
    anchor: "lane-build-output",
    scope: "machine-repo",
    web: "hidden",
    group: "Cleanups",
  },
  {
    id: "storage.session-lifecycle",
    label: "Settle chats when a pull request merges",
    keywords: ["session lifecycle", "auto-settle", "auto settle", "settle", "settled", "chats", "session", "pr merges", "merged", "cleanup"],
    tab: "lanes-git",
    anchor: "session-lifecycle",
    scope: "machine",
    web: "hidden",
    group: "Pull requests",
  },
  {
    id: "lanes-git.release-settled",
    label: "Turn off what settled chats used",
    keywords: ["settle", "settled", "stop servers", "stop shells", "release", "memory", "simulators", "terminals", "finished chats"],
    tab: "lanes-git",
    anchor: "release-settled-chats",
    scope: "machine",
    web: "hidden",
    group: "Pull requests",
  },
  {
    id: "storage.project-files",
    label: "Project files",
    // DAEX-TRACKED-ADE: the `.ade` words find the page for a project that keeps `.ade/`.
    keywords: [".daex", ".daex folder", "daex folder", "fix .daex folder", ".ade", ".ade folder", "ade folder", "fix .ade folder", "folder", "repair", "session logs", "config", "local.yaml", "icon", "name", "repository", "root"],
    tab: "location",
    anchor: "project",
    scope: "machine-repo",
    web: "hidden",
    group: "Project files",
  },
  {
    id: "lanes-git.new-lane-start",
    label: "Start new lanes from",
    keywords: [
      "auto-create", "auto create", "new lane", "start", "base", "branch", "default branch", "main",
      "primary", "another branch", "develop", "on", "remote", "local", "fetch", "latest", "local copy",
      "uncommitted", "changes", "copy",
      "new lanes start from", "base branch",
    ],
    tab: "lanes-git",
    anchor: "new-lane-start",
    scope: "account-repo",
    web: "machine",
    group: "New lanes",
  },
  {
    id: "lanes-git.new-lane-branch-pattern",
    label: "Branch names",
    keywords: [
      "branch name", "branch naming", "branch prefix", "prefix", "daex/", "ade/", "pattern", "naming scheme",
      "naming convention", "user", "username", "slug", "feature/", "rename branch",
      "name of the branch", "name branches",
    ],
    tab: "lanes-git",
    anchor: "new-lane-branch-pattern",
    scope: "account-repo",
    web: "machine",
    group: "New lanes",
  },
  {
    id: "lanes-git.lane-templates",
    label: "Lane templates",
    keywords: ["template", "new lane template", "scaffold", "preset", "default lane", "setup", "install", "script", "auto-create"],
    tab: "lanes-git",
    anchor: "lane-templates",
    scope: "account-repo",
    web: "hidden",
    group: "New lanes",
  },
  {
    id: "lanes-git.pr-chat-transcripts",
    label: "Attach the chat to pull requests",
    keywords: ["pull request", "transcript", "attach", "review", "pr chat transcripts", "share chat on pr"],
    tab: "lanes-git",
    anchor: "pr-chat-transcripts",
    // Follows the account per repository (`projectConfigAccountLayer.ts`).
    scope: "account-repo",
    web: "machine",
    group: "Pull requests",
  },
  {
    id: "lanes-git.pr-deeplink-footer",
    label: `${BRAND.NAME} link on pull requests`,
    keywords: ["pull request", "pr", "open in daex", "open in ade", "footer", "deeplink", "link", "badge", "open in daex links on prs"],
    tab: "lanes-git",
    anchor: "pr-deeplink-footer",
    scope: "account",
    web: "machine",
    group: "Pull requests",
  },
  {
    id: "lanes-git.pr-check-interval",
    label: "Check pull requests every",
    keywords: ["pull request", "poll", "refresh", "interval", "github", "minutes"],
    tab: "lanes-git",
    anchor: "pr-check-interval",
    // Follows the account per repository (`projectConfigAccountLayer.ts`).
    scope: "account-repo",
    web: "machine",
    group: "Pull requests",
  },

  // ── Integrations ─────────────────────────────────────────────────────────
  {
    id: "integrations.github-reminders",
    label: "GitHub reminders",
    keywords: ["snooze", "dismiss", "reminders", "github", "show again"],
    tab: "integrations",
    anchor: "github-reminders",
    scope: "machine-repo",
    web: "browser",
    group: "GitHub",
    webNeedsGithubRepo: true,
  },
  {
    id: "integrations.github",
    label: "GitHub",
    keywords: ["git", "gh", "pr", "pull request", "push", "commit", "cloud", "daex cloud", "token", "pat", "app", "auth", "webhook", "github login", "sign in", "login", "connect", "connect github", "account"],
    tab: "integrations",
    anchor: "github-connection",
    scope: "machine",
    web: "account",
    group: "GitHub",
  },
  {
    id: "integrations.github-mode",
    label: `How ${BRAND.NAME} connects to GitHub`,
    keywords: ["github app", "token", "cli", "gh", "connect mode", "personal access token"],
    tab: "integrations",
    anchor: "github-connect-mode",
    scope: "machine",
    web: "account",
    group: "GitHub",
  },
  {
    id: "integrations.linear",
    label: "Linear",
    keywords: ["issue", "ticket", "oauth", "sync", "workflow", "sign in", "connect"],
    tab: "integrations",
    anchor: "linear-connection",
    scope: "account-repo",
    web: "account",
    group: "Linear",
  },
  {
    id: "integrations.jira",
    label: "Jira",
    keywords: ["issue", "ticket", "atlassian", "api token", "jira cloud", "sign in", "connect"],
    tab: "integrations",
    anchor: "jira-connection",
    scope: "account-repo",
    web: "account",
    group: "Jira",
  },
  {
    id: "integrations.appstore",
    label: "App Store Connect",
    keywords: ["apple", "app store", "asc", "testflight", "ios", "release", "signing", "p8", "api key", "issuer id", "key id", "expo"],
    tab: "integrations",
    anchor: "appstore-connection",
    scope: "account",
    web: "account",
    group: "App Store Connect",
  },
  {
    id: "integrations.ade-cloud",
    label: `${BRAND.CLOUD_NAME}`,
    keywords: [
      "cloud", "machine", "box", "vm", "linux", "sandbox", "ade cloud",
      // The machines themselves live in Your computers; the page header opens it.
      "sleep", "wake", "resize", "back up", "backup", "delete box", "hours", "credits", "plan", "extra hours", "extra credits", "billing", "suspended",
      // The code line is at the top of the page, under the plan.
      "promo code", "promo", "coupon", "redeem code", "bonus credits",
    ],
    tab: "ade-cloud",
    anchor: "cloud-connection",
    // The account's cloud machines. On the web the page reads them through a connected computer
    // and pays through the account server (`webclient/adapter/cloud.ts`).
    scope: "account",
    web: "account",
    group: `${BRAND.CLOUD_NAME}`,
  },
  {
    id: "integrations.ade-cloud-sign-ins",
    label: `Sign-ins on ${BRAND.CLOUD_NAME}`,
    keywords: ["sign in", "sign-in", "login", "api key", "token", "claude", "codex", "cursor", "droid", "grok", "copilot", "devin", "muse", "openrouter", "new machine", "cloud machine"],
    tab: "ade-cloud",
    anchor: "cloud-sign-ins",
    // The provider sign-ins ADE Cloud uses: one line and one off switch (Settings › Providers › ADE Cloud has the rest).
    scope: "account",
    web: "account",
    group: `${BRAND.CLOUD_NAME}`,
  },
  {
    id: "integrations.ade-cloud-spending",
    label: `${BRAND.CLOUD_NAME} lanes and computers`,
    keywords: ["machines", "computers", "cloud lanes", "disk", "free up space", "clear caches", "delete lane", "change size", "sleep", "awake", "idle"],
    tab: "ade-cloud",
    anchor: "cloud-lanes",
    // Every lane and every computer the account pays for, read from the server.
    scope: "account",
    web: "account",
    group: `${BRAND.CLOUD_NAME}`,
  },
  {
    id: "ade-cloud.plans",
    label: `${BRAND.CLOUD_NAME} plans and billing`,
    keywords: ["plan", "plans", "upgrade", "plus", "pro", "max", "free", "price", "billing", "extra hours", "extra credits", "credits", "manage billing", "subscription", "invoice", "cancel"],
    tab: "ade-cloud",
    anchor: "cloud-plan",
    // The plans side by side and extra hours; the account's Stripe subscription.
    scope: "account",
    web: "account",
    group: `${BRAND.CLOUD_NAME}`,
  },
  {
    id: "ade-cloud.invite",
    label: `Invite friends to ${BRAND.CLOUD_NAME}`,
    keywords: ["invite", "invite friends", "referral", "refer", "free hours", "free credits", "invite code", "earn hours", "earn credits", "invite a friend", "invite someone"],
    tab: "ade-cloud",
    anchor: "cloud-invite",
    // The account's invite link; the Work sidebar's invite pill lands here.
    scope: "account",
    web: "account",
    group: `${BRAND.CLOUD_NAME}`,
  },
  {
    id: "ade-cloud.sizes",
    label: `${BRAND.CLOUD_NAME} sizes`,
    keywords: ["size", "sizes", "small", "medium", "large", "x-large", "cpu", "memory", "ram", "disk", "docker", "android", "default size", "tier"],
    tab: "ade-cloud",
    anchor: "cloud-sizes",
    // The size new cloud lanes start on: an account setting.
    scope: "account",
    web: "account",
    group: `${BRAND.CLOUD_NAME}`,
  },
  {
    id: "integrations.ade-cloud-agent-limits",
    label: `Always allowed to start on ${BRAND.CLOUD_NAME}`,
    keywords: ["always allow", "always allowed", "standing approval", "agent", "full-auto", "automation", "ask me", "ask first", "new computer", "mac", "iphone"],
    tab: "ade-cloud",
    anchor: "cloud-agent-limits",
    // Who may start a cloud computer without asking, in the account vault. The id and anchor are in saved links.
    scope: "account",
    web: "account",
    group: `${BRAND.CLOUD_NAME}`,
  },
  {
    id: "integrations.jira-projects",
    label: "Jira projects for this project",
    keywords: ["jira", "project", "issue tracker", "binding", "default"],
    tab: "integrations",
    anchor: "jira-projects",
    scope: "account-repo",
    web: "machine",
    group: "Jira",
  },
  {
    id: "integrations.jira-top-bar",
    label: "Show Jira in the top bar",
    keywords: ["jira", "issues", "top bar", "header", "hide", "button"],
    tab: "integrations",
    anchor: "jira-top-bar",
    scope: "machine",
    web: "browser",
    group: "Jira",
  },
  {
    id: "integrations.linear-top-bar",
    label: "Show Linear in the top bar",
    keywords: ["linear", "issues", "top bar", "header", "hide", "button"],
    tab: "integrations",
    anchor: "linear-top-bar",
    scope: "machine",
    web: "browser",
    group: "Linear",
  },
  {
    id: "integrations.github-issues-top-bar",
    label: "Show GitHub issues in the top bar",
    keywords: ["github", "issues", "top bar", "header", "hide", "button", "count"],
    tab: "integrations",
    anchor: "github-issues-top-bar",
    scope: "machine",
    web: "browser",
    group: "GitHub",
  },
  // ── Notifications ───────────────────────────────────────────────────────
  {
    id: "notifications.events",
    label: "What notifies you",
    keywords: ["activity", "policy",
      "notification", "alert", "turn complete", "question", "ci", "check",
      "review", "conflict", "desktop", "phone", "push", "silent", "matrix",
      "per project", "per machine", "per phone", "project", "computer", "iphone",
      "message", "daex notify", "ade notify", "automation", "goal", "background service",
      "events", "which notifications", "too many notifications",
    ],
    tab: "notifications",
    anchor: "notification-events",
    scope: "account",
    web: "account",
    group: "Events",
  },
  {
    id: "notifications.pull-requests",
    label: "Pull request notifications",
    keywords: ["pull request", "pr", "ci", "review", "merge"],
    tab: "notifications",
    anchor: "pull-request-notifications",
    scope: "account",
    web: "account",
    group: "Events",
  },
  {
    id: "notifications.focus-suppression",
    label: `Quiet while you look at ${BRAND.NAME}`,
    keywords: ["focus", "quiet", "suppress", "do not disturb", "dnd", "mute", "quiet while focused"],
    tab: "notifications",
    anchor: "focus-suppression",
    scope: "account",
    web: "account",
    group: "Delivery",
  },
  {
    id: "notifications.quiet-hours",
    label: "Quiet hours",
    keywords: ["schedule", "night", "silent", "window", "sleep", "do not disturb", "dnd", "at night", "stop notifications at night", "evening", "weekend", "mute at night"],
    tab: "notifications",
    anchor: "quiet-hours",
    scope: "account",
    web: "account",
    group: "Delivery",
  },
  {
    id: "notifications.phone",
    label: "Send to my phone",
    keywords: ["ios", "mobile", "push", "apns", "device", "phone alerts", "phone notifications", "notify my phone", "iphone"],
    tab: "notifications",
    anchor: "phone-notifications",
    scope: "account",
    web: "account",
    group: "Delivery",
  },
  {
    id: "notifications.live-activities",
    label: "Running agents on my lock screen",
    keywords: ["lock screen", "dynamic island", "ios", "widget", "live activities"],
    tab: "notifications",
    anchor: "live-activities",
    scope: "account",
    web: "account",
    group: "Delivery",
  },
  {
    id: "notifications.escalation",
    label: "My phone gets it",
    keywords: ["delay", "desktop first", "handoff", "escalation", "escalate to phone", "phone delay"],
    tab: "notifications",
    anchor: "phone-escalation",
    scope: "account",
    web: "account",
    group: "Delivery",
  },
  {
    id: "notifications.completion-sound",
    label: "Sound when an agent finishes",
    keywords: ["sound", "audio", "chime", "bell", "volume", "done", "completion chime", "too loud", "quieter", "mute sound", "turn off sound", "noise"],
    tab: "notifications",
    anchor: "agent-completion-sound",
    scope: "account",
    web: "browser",
    group: "Sound",
  },
  {
    id: "notifications.notch",
    label: "Notch",
    keywords: ["notch", "peek", "macbook", "dynamic island", "banner", "quick prompt"],
    tab: "notifications",
    anchor: "notch",
    // This Mac's own screen, kept by its main process. A browser tab cannot draw there.
    scope: "machine",
    web: "hidden",
    group: "Notch",
  },

  // ── Activity ─────────────────────────────────────────────────────────────
  {
    id: "activity.sounds",
    label: "Sound when something needs you",
    keywords: ["sound", "audio", "cue", "chime", "attention", "activity sounds"],
    tab: "notifications",
    anchor: "activity-sounds",
    scope: "account",
    web: "account",
    group: "Sound",
  },
  {
    id: "activity.hide-details",
    label: "Hide what agents say",
    keywords: ["privacy", "redact", "private", "content", "summary", "preview", "hide previews"],
    tab: "notifications",
    anchor: "activity-hide-details",
    scope: "account",
    web: "account",
    group: "Privacy and badges",
  },
  {
    id: "activity.dock-badge",
    label: "Dock badge counts",
    keywords: ["dock", "app", "badge", "count", "this mac", "all machines", "account"],
    tab: "notifications",
    anchor: "activity-dock-badge",
    scope: "account",
    web: "hidden",
    group: "Privacy and badges",
  },
  {
    id: "activity.machines",
    label: "One project, computer or phone",
    keywords: ["activity", "notify", "machine", "mute", "silence", "mac", "device", "per-machine", "machines", "mute one computer"],
    tab: "notifications",
    anchor: "activity-machines",
    scope: "account",
    web: "account",
    group: "Machines",
  },

  // ── Passwords & Secrets ──────────────────────────────────────────────────
  // The account's vault. Scope `account`: it is the same on every computer.
  {
    id: "passwords.logins",
    label: "Saved logins",
    keywords: ["password", "login", "sign in", "site", "username", "vault", "credential", "authenticator", "2fa", "2fa code"],
    tab: "passwords",
    anchor: "passwords-logins",
    scope: "account",
    web: "hidden",
    group: "Passwords & Secrets",
  },
  {
    id: "passwords.secrets",
    label: "Saved secrets",
    keywords: ["secret", "secrets", "api key", "token", "env", ".env", "environment", "variable", "project", "vault", "credential", "keychain", "add secret", "env file"],
    tab: "passwords",
    anchor: "passwords-secrets",
    scope: "account",
    web: "hidden",
    group: "Passwords & Secrets",
  },
  {
    id: "passwords.activity",
    label: "Password activity",
    keywords: ["activity", "history", "used", "filled", "sign in", "audit"],
    tab: "passwords",
    anchor: "passwords-activity",
    scope: "account",
    web: "hidden",
    group: "Passwords & Secrets",
  },
  {
    id: "passwords.settings",
    label: "Vault settings",
    keywords: ["cloud", "turn off", "reset vault", "delete all", "stop using", "this computer"],
    tab: "passwords",
    anchor: "passwords-settings",
    scope: "account",
    web: "hidden",
    group: "Passwords & Secrets",
  },
  // The web client opens no vault: its Passwords page only says where to see
  // and change them (`WEB_PASSWORDS_SENTENCE`). This entry puts the page in
  // the web nav; the desktop never offers it.
  {
    id: "passwords.web",
    label: "Passwords & Secrets",
    keywords: ["password", "passwords", "secret", "secrets", "login", "vault", "api key", "token"],
    tab: "passwords",
    anchor: "passwords-web",
    scope: "account",
    web: "account",
    group: "Passwords & Secrets",
    webOnly: true,
  },

  // ── Stats ────────────────────────────────────────────────────────────────
  {
    id: "stats.usage",
    label: "Usage & spend",
    keywords: ["cost", "tokens", "pacing", "budget", "stats", "usage", "how much did i spend", "spent", "how much", "money", "weekly limit", "limits", "charts"],
    tab: "stats",
    anchor: "ade-usage",
    scope: "account",
    // The web reads every computer's usage through the account.
    web: "account",
    group: "Usage",
  },
  // ── ADE MCP: the account's one MCP server ────────────────────────────
  {
    id: "ade-mcp.server",
    label: `${BRAND.NAME} MCP: let AI apps use ${BRAND.NAME}`,
    keywords: ["mcp", "ade mcp", "remote", "server", "url", "address", "connector", "oauth", "relay", "ai apps", "turn on"],
    tab: "ade-mcp",
    anchor: "ade-mcp",
    scope: "account",
    // Granting an outside app your computers is done from a desktop, never
    // from a browser tab.
    web: "hidden",
    group: `${BRAND.NAME} MCP`,
  },
  {
    id: "ade-mcp.connect",
    label: `Connect an AI app to ${BRAND.NAME}`,
    keywords: ["mcp", "connect", "setup", "custom connector", "control from another app", "use daex from", "claude.ai", "chatgpt", "claude code", "codex", "grok", "grok bot", "cursor", "vs code", "copilot", "gemini", "perplexity", "le chat", "windsurf", "zed", "goose", "opencode", "amp", "factory", "raycast", "xai api", "openai api"],
    tab: "ade-mcp",
    anchor: "ade-mcp-connect",
    scope: "account",
    web: "hidden",
    group: `${BRAND.NAME} MCP`,
  },
  {
    id: "ade-mcp.computers",
    label: "AI apps can use it",
    keywords: ["mcp", "machines", "computers", "stop ai apps using my mac", "ai apps use my computer", "include", "leave out", "exclude", "online", "answering", "not answering", "offline"],
    tab: "machines",
    onMachinePage: true,
    anchor: "ade-mcp-computers",
    scope: "account",
    web: "hidden",
    group: "This computer",
  },
  {
    id: "ade-mcp.connections",
    label: "Connected AI apps and tokens",
    keywords: ["mcp", "token", "api key", "header", "bearer", "revoke", "disconnect", "read only", "read & write", "access", "apps"],
    tab: "ade-mcp",
    anchor: "ade-mcp-connections",
    scope: "account",
    web: "hidden",
    group: `${BRAND.NAME} MCP`,
  },
  {
    id: "ade-mcp.activity",
    label: "What AI apps did",
    keywords: ["activity", "log", "history", "calls", "audit", "used"],
    tab: "ade-mcp",
    anchor: "ade-mcp-activity",
    scope: "machine",
    web: "hidden",
    group: `${BRAND.NAME} MCP`,
  },
] as const;

/**
 * Legacy `?tab=` values → the tab that now owns them. Every id ADE has ever
 * shipped in a URL, a tour step, or a deeplink stays resolvable; dropping one
 * silently lands the user on the wrong page.
 */
export const LEGACY_TAB_ALIASES: Readonly<Record<string, SettingsTabId>> = {
  // Former top-level tabs.
  ai: "agents",
  providers: "agents",
  "background-jobs": "agents",
  automations: "agents",
  "lane-templates": "lanes-git",
  "ade-usage": "stats",
  usage: "stats",
  // Project → Secrets became part of Passwords & Secrets.
  secret: "passwords",
  secrets: "passwords",
  // Overview became General (Settings opens there), and Computer → ADE
  // service split in two: its version and updates are on General, the
  // service, the ade command, reports and reset on System → Advanced. A
  // `#hash` on an old link still lands on its own card.
  overview: "general",
  service: "advanced",
  // Health (once tab id `storage`, now Disk space's id) was split up
  // too: its space, cleanups and sessions are on Project → Disk space,
  // its lanes on Project → Lanes, its project checks on Project → Location,
  // its service on System → Advanced, and its summary is General.
  disk: "storage",
  space: "storage",
  cleanup: "storage",
  cleanups: "storage",
  health: "general",
  diagnostics: "advanced",
  // Archive and Recently deleted left Storage & cleanup for Deleted & Archived.
  archive: "deleted",
  archived: "deleted",
  "recently-deleted": "deleted",
  trash: "deleted",
  // Swept into General before; now each has a real home.
  workspace: "location",
  project: "location",
  "project-location": "location",
  context: "advanced",
  repair: "advanced",
  reset: "advanced",
  simulator: "simulators",
  emulators: "simulators",
  // MCP servers moved into Integrations.
  mcp: "integrations",
  "mcp-servers": "integrations",
  // Account became the top page; the computers have their own page.
  account: "general",
  profile: "general",
  sync: "machines",
  devices: "machines",
  "multi-device": "machines",
  github: "integrations",
  linear: "integrations",
  jira: "integrations",
  "computer-use": "browser",
  // Behaviour was split up: links and the browser to Browser, sleep and the
  // terminal shell to Advanced, screen capture to Keyboard.
  behavior: "browser",
  behaviour: "browser",
  // Project → Agents: the spend cap is on Usage, PR chat transcripts on Lanes.
  "project-agents": "stats",
  onboarding: "general",
  help: "general",
  tours: "general",
  home: "general",
  // The per-machine pages under Computer are gone: each machine is on
  // System → Machines, and its own settings open from there.
  computer: "machines",
  computers: "machines",
  "this-computer": "machines",
  "ade-service": "advanced",
  about: "general",
  updates: "general",
  lanes: "lanes-git",
  "session-lifecycle": "storage",
  // The Attention center became the Activity pane, and Activity's settings
  // joined Notifications on one page.
  attention: "notifications",
  activity: "notifications",
};

/**
 * Legacy `?tab=` values that named one card's page. With no `#hash` of its
 * own, such a link scrolls to that card on its new page instead of landing on
 * the top of it: `?tab=archive` opens Project → Deleted & Archived at the archive.
 */
export const LEGACY_TAB_ANCHORS: Readonly<Record<string, string>> = {
  // Project → Secrets is now the Secrets view of Passwords & Secrets.
  secret: "passwords-secrets",
  secrets: "passwords-secrets",
  storage: "storage",
  disk: "storage",
  space: "storage",
  archive: "archive",
  archived: "archive",
  "recently-deleted": "recently-deleted",
  trash: "recently-deleted",
  diagnostics: "diagnostics",
  "session-lifecycle": "session-lifecycle",
  "project-location": "project-location",
  "project-agents": "budget-cap",
  // One integration's page opens from its card.
  github: "github-connection",
  linear: "linear-connection",
  jira: "jira-connection",
  mcp: "mcp-servers",
  "mcp-servers": "mcp-servers",
};

/** A link can name anything (`constructor`): only the list's own keys count. */
function legacyName(names: Readonly<Record<string, string>>, key: string): string | null {
  return Object.prototype.hasOwnProperty.call(names, key) ? names[key]! : null;
}

export function legacyTabAnchor(value: string | null | undefined): string | null {
  const raw = value?.trim().toLowerCase() ?? "";
  return raw ? legacyName(LEGACY_TAB_ANCHORS, raw) : null;
}

/**
 * Legacy `#hash` values → the entry that now owns them, for hashes whose
 * anchor changed. Hashes that still match a live anchor need no entry here.
 */
export const LEGACY_HASH_ALIASES: Readonly<Record<string, string>> = {
  github: "integrations.github",
  linear: "integrations.linear",
  "ai-providers": "agents.providers",
  secrets: "passwords.secrets",
  diagnostics: "storage.diagnostics",
  "agent-completion-sound": "notifications.completion-sound",
  "voice-input": "agents.dictation",
  "chat-launch-clipboard": "appearance.launch-prompt",
  "github-connection": "integrations.github",
  "linear-connection": "integrations.linear",
  "pr-chat-transcripts": "lanes-git.pr-chat-transcripts",
  // `session-lifecycle` is still a live anchor (Lanes & pull requests).
  // Reset ADE lived inside the About card (#1410) before it got its own section.
  "about.reset": "general.reset",
  // The two install switches became one choice.
  "auto-updates-only-when-idle": "general.auto-updates",
  // The computers left the Account page for Your computers.
  "account-computers": "machines.list",
  "your-computers": "machines.list",
  // Overview's two cards became General.
  overview: "overview.attention",
  // Moved out of Notifications when Activity got its own tab.
  "attention-sounds": "activity.sounds",
  "hide-previews": "activity.hide-details",
  // Ready machines were removed (Cloud 5): a new lane gets its own computer. Their old link opens the lanes and computers.
  "cloud-ready": "integrations.ade-cloud-spending",
  // Legacy Browser settings anchor.
  "browser-settings": "general.browser-settings",
  // The card is not built yet (`BRING_YOUR_OWN_CLOUD_ENABLED`).
  "cloud-own-provider": "integrations.ade-cloud",
};

/** ADE Cloud's settings: they do not exist for an account not on its access list. */
export const ADE_CLOUD_SETTINGS_GROUP = `${BRAND.CLOUD_NAME}`;

export function isAdeCloudSettingEntry(entry: Pick<SettingEntry, "group">): boolean {
  return entry.group === ADE_CLOUD_SETTINGS_GROUP;
}

/** Entry ids in chips and `ade://settings/<id>` links that another entry took over. */
export const LEGACY_ENTRY_ALIASES: Readonly<Record<string, string>> = {
  "account.computers": "machines.list",
  // The card is not built yet (`BRING_YOUR_OWN_CLOUD_ENABLED`).
  "ade-cloud.own-provider": "integrations.ade-cloud",
};

// By lowercase id: a link's id arrives in lowercase, and two ids have capitals.
const ENTRIES_BY_ID = new Map(SETTINGS_ENTRIES.map((entry) => [entry.id.toLowerCase(), entry]));
const ENTRIES_BY_ANCHOR = new Map(SETTINGS_ENTRIES.map((entry) => [entry.anchor, entry]));

export function isSettingsTabId(value: string): value is SettingsTabId {
  return (SETTINGS_TAB_IDS as readonly string[]).includes(value);
}

export function settingsEntryById(id: string): SettingEntry | null {
  const raw = id.trim().toLowerCase();
  return ENTRIES_BY_ID.get(raw) ?? ENTRIES_BY_ID.get(legacyName(LEGACY_ENTRY_ALIASES, raw) ?? "") ?? null;
}

/**
 * Resolve any `?tab=` value — current or legacy — to a live tab.
 * Returns null for values we've never shipped, so the caller can fall back.
 */
export function resolveSettingsTab(value: string | null | undefined): SettingsTabId | null {
  const raw = value?.trim().toLowerCase() ?? "";
  if (!raw) return null;
  if (isSettingsTabId(raw)) return raw;
  return legacyName(LEGACY_TAB_ALIASES, raw) as SettingsTabId | null;
}

/**
 * Resolve a `#hash` to the entry that owns it, following legacy aliases.
 * Used to scroll to the right card even when the anchor has since moved.
 */
export function resolveSettingsHash(hash: string | null | undefined): SettingEntry | null {
  const raw = hash?.trim().replace(/^#/, "").toLowerCase() ?? "";
  if (!raw) return null;
  const direct = ENTRIES_BY_ANCHOR.get(raw);
  if (direct) return direct;
  const aliased = legacyName(LEGACY_HASH_ALIASES, raw);
  return aliased ? settingsEntryById(aliased) : null;
}

/** What `daex://settings/<id>` names: one card, or a whole page. */
export type SettingsLink =
  | { kind: "card"; entry: SettingEntry }
  | { kind: "page"; tab: SettingsTabId };

/**
 * Reads the `<id>` of a settings link. A card's id has a dot
 * (`appearance.theme`), a page's id has none (`appearance`), so the two never
 * meet. A page's older names open it too, and one that was a single card's
 * page (`archive`) opens that card. Null for an id this build does not have.
 */
export function resolveSettingsLink(id: string): SettingsLink | null {
  const card = settingsEntryById(id) ?? (resolveSettingsTab(id) && !isSettingsTabId(id.trim().toLowerCase()) ? resolveSettingsHash(legacyTabAnchor(id)) : null);
  if (card) return { kind: "card", entry: card };
  const tab = resolveSettingsTab(id);
  return tab ? { kind: "page", tab } : null;
}

export function settingsLinkTab(link: SettingsLink): SettingsTabId {
  return link.kind === "card" ? link.entry.tab : link.tab;
}

/** Where a link goes, as the sidebar names it: `Your projects`, `Notifications › Quiet hours`. */
export function settingsLinkLabelPath(link: SettingsLink, machineName?: string | null): string[] {
  if (link.kind === "card") return settingsEntryLabelPath(link.entry, machineName);
  const machine = isMachineSelectableSettingsTab(link.tab) ? machineName?.trim() : null;
  return ["Settings", settingsTabLabel(link.tab), ...(machine ? [machine] : [])];
}

/** The param that names the link itself, so Settings can say why it can't show it. */
export const SETTINGS_LINK_PARAM = "link";

/**
 * The `/settings` route a `daex://settings/<id>` link opens. Settings reads
 * the `link` param once: an id this build does not have, or a card this
 * window can't show, gets a short message instead of silence.
 */
export function settingsLinkRoute(target: { entryId: string; machineId?: string | null; projectId?: string | null }): `/${string}` {
  const id = target.entryId.trim().toLowerCase();
  const link = resolveSettingsLink(id);
  const path = link?.kind === "card"
    ? settingsEntryPath(link.entry, target.machineId ?? undefined)
    : link
      ? `/settings?tab=${link.tab}${target.machineId && isMachineSelectableSettingsTab(link.tab) ? `&machine=${encodeURIComponent(target.machineId)}` : ""}`
      : `/settings?tab=${DEFAULT_SETTINGS_TAB}`;
  const [query, hash] = path.split("#");
  const project = target.projectId && link && settingsLinkTab(link) === "projects" ? `&${SETTINGS_PROJECT_PARAM}=${encodeURIComponent(target.projectId)}` : "";
  return `${query}${project}&${SETTINGS_LINK_PARAM}=${encodeURIComponent(id)}${hash ? `#${hash}` : ""}` as `/${string}`;
}

/**
 * The tab a `/settings` route opens on, resolved the way `SettingsPage`
 * resolves it: a `#hash` names one card and wins over `?tab=`, and a missing or
 * unknown tab opens on `DEFAULT_SETTINGS_TAB`.
 */
export function settingsTabForRoute(route: string): SettingsTabId {
  const url = new URL(route, "http://settings.invalid");
  let hash = url.hash;
  try {
    hash = decodeURIComponent(hash);
  } catch {
    // A malformed escape is literal text, as it is on the settings page.
  }
  const linked = resolveSettingsHash(hash);
  if (linked) return linked.tab;
  return resolveSettingsTab(url.searchParams.get("tab")) ?? DEFAULT_SETTINGS_TAB;
}

/** The route a palette entry or deeplink should navigate to. */
/**
 * The scope for one card's anchor, or null when the anchor is not a manifest
 * entry.
 *
 * This is what makes the scope chip honest. It used to be hand-typed at each
 * call site, so the manifest's answer and the screen's answer were two
 * different facts that drifted — two shipping rows told the user "only this
 * computer" for settings that reached every machine they owned. One source
 * makes that class of defect unrepresentable rather than merely fixed.
 */
export function settingsScopeForAnchor(anchor: string): SettingScope | null {
  return ENTRIES_BY_ANCHOR.get(anchor)?.scope ?? null;
}

type CloudComputerTest = (machine: { targetId: string; machineKey: string }) => boolean;

/** Claude and Codex have one Cloud tab. Only the renderer knows which saved connections belong to it. */
export function claudeMachineParam(id: string, isCloudComputer?: CloudComputerTest): string {
  const slot = machineIdOfSlot(id);
  return slot === "cloud" || slot === "ade-cloud" || slot === ADE_CLOUD_MACHINE_ID
    || savedChatsMachineKey(slot) != null || isCloudComputer?.({ targetId: id, machineKey: id })
    ? "cloud" : id;
}

export function settingsEntryPath(entry: SettingEntry, machineId?: string, isCloudComputer?: CloudComputerTest): `/${string}` {
  // A card on a computer's own page needs a computer; the list has no such card.
  const id = machineId ?? (entry.onMachinePage ? THIS_MACHINE_ID : null);
  if ((entry.id === "agents.provider.claude" || entry.id === "agents.provider.codex" || entry.id === "agents.provider.antigravity") && id) {
    return `/settings?tab=agents&on=${encodeURIComponent(claudeMachineParam(id, isCloudComputer))}#${entry.anchor}`;
  }
  const machine = id && isMachineSelectableSettingsTab(entry.tab) ? `&machine=${encodeURIComponent(id)}` : "";
  return `/settings?tab=${entry.tab}${machine}#${entry.anchor}`;
}

/**
 * The route for a setting named by its manifest id — the form every in-app CTA
 * (banners, callouts, empty states) should use.
 *
 * Hand-written `/settings?tab=general#github-connection` strings were the bug
 * this replaces: when GitHub moved from General to Integrations, the tab in
 * those literals kept pointing at General while the anchor moved, so the
 * "Authorize" banner landed on General and scrolled nowhere. Deriving the whole
 * route from the manifest means a setting can never move out from under a CTA
 * again. Unknown ids fall back to the settings root rather than throwing.
 *
 * `machineId`: the computer a Computer page is about.
 */
export function settingsRouteFor(entryId: string, machineId?: string, isCloudComputer?: CloudComputerTest): `/${string}` {
  const entry = settingsEntryById(entryId);
  return entry ? settingsEntryPath(entry, machineId, isCloudComputer) : "/settings";
}

export function settingsTabLabel(tab: SettingsTabId): string {
  return SETTINGS_TABS.find((candidate) => candidate.id === tab)?.label ?? tab;
}

/**
 * Where a setting sits, as the sidebar names it: `Providers › Studio › AI
 * connections`, `Notifications › Quiet hours`. A card titled like its page is
 * named once. `machineName` shows only on a page that follows a machine.
 *
 * This is what a settings chip shows. It is read from the manifest, never from
 * an agent's text, so a chip cannot claim to be somewhere it is not.
 */
export function settingsEntryLabelPath(entry: SettingEntry, machineName?: string | null): string[] {
  const tabLabel = settingsTabLabel(entry.tab);
  const machine = machineName?.trim();
  return [
    tabLabel,
    ...(isMachineSelectableSettingsTab(entry.tab) && machine ? [machine] : []),
    ...(entry.label.trim().toLowerCase() !== tabLabel.toLowerCase() ? [entry.label] : []),
  ];
}

/** `settingsEntryLabelPath` as one line, the way chips, cards and `ade settings find` print it. */
export function settingsEntryLabel(entry: SettingEntry, machineName?: string | null): string {
  return settingsEntryLabelPath(entry, machineName).join(" › ");
}

/**
 * A Computer page that follows the picked machine, so a chip names and opens
 * the chat's machine. Appearance and Apple devices are only ever This
 * computer's (`THIS_COMPUTER_ONLY_TAB_IDS`).
 */
export function isComputerSettingsEntry(entry: SettingEntry): boolean {
  return isMachineSelectableSettingsTab(entry.tab);
}
