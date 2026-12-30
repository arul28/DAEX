/**
 * What the settings registry can reach in THIS renderer.
 *
 * The registry itself (tabs, entries, aliases, routes) lives in
 * `shared/settingsManifest.ts` so the CLI and the brain read the same data;
 * this file re-exports it and adds the parts that depend on where the
 * renderer runs: the platform, the hosted web client, and standalone Settings.
 * Every existing `from "./settingsManifest"` import keeps working.
 */

import {
  SETTINGS_ENTRIES,
  SETTINGS_TABS,
  claudeMachineParam as sharedClaudeMachineParam,
  settingsEntryPath as sharedSettingsEntryPath,
  settingsRouteFor as sharedSettingsRouteFor,
  isAdeCloudSettingEntry,
  settingsEntryById,
  type SettingEntry,
  type SettingWebScope,
  type SettingsTab,
  type SettingsTabId,
  settingsLinkTab,
  type SettingsLink,
} from "../../../shared/settingsManifest";
import { ADE_CLOUD_SIGNED_OUT_SENTENCE } from "../../../shared/adeCloudMachine";
import { adeCloudEnabled } from "../../state/cloudAccess";
import { isAdeCloudComputer } from "../../state/adeCloudLaneIndex";
import { isMacPlatform } from "../../lib/platform";
import { isWebClientMode } from "../../lib/webClientMode";
import { BRAND } from "../../../shared/brand";
import { GROK_BUILD_CLOUD_VISIBLE } from "../../../shared/grokBuildCloud";
import { searchSettings } from "../../../shared/settingsSearch";

export * from "../../../shared/settingsManifest";

// Include the live account index when resolving both incoming links and in-app routes.
export const claudeMachineParam = (id: string) => sharedClaudeMachineParam(id, isAdeCloudComputer);
export const settingsEntryPath = (entry: SettingEntry, machineId?: string) => sharedSettingsEntryPath(entry, machineId, isAdeCloudComputer);
export const settingsRouteFor = (entryId: string, machineId?: string) => sharedSettingsRouteFor(entryId, machineId, isAdeCloudComputer);

/**
 * Whether a setting is reachable from the renderer we are running in. Every
 * setting but a web-only one is reachable on the desktop; the web client drops
 * the ones whose writes have nowhere to land. Nav, search, and the palette all read this, so
 * a hidden setting is hidden everywhere at once rather than only in the nav.
 *
 * `resolveSettingsTab` and `resolveSettingsHash` deliberately do not: a URL
 * that names a hidden setting still resolves, and the settings shell decides
 * where to land it.
 */
export function isSettingAvailable(entry: SettingEntry): boolean {
  if (entry.macOnly && !isMacPlatform()) return false;
  if (!GROK_BUILD_CLOUD_VISIBLE && entry.id === "agents.provider.cursor") return false;
  // ADE Cloud's settings hide until the account server says ADE Cloud is on.
  if (isAdeCloudSettingEntry(entry) && !adeCloudEnabled()) return false;
  if (!isWebClientMode()) {
    // Standalone Settings, opened from the new-project screen with no project:
    // a project-scoped setting has nowhere to write, so it is hidden here as
    // it is on the web client with no bound machine.
    if (standaloneSettingsResolver?.() ?? false) {
      return entry.webOnly !== true && entry.needsProject !== true && entry.scope !== "account-repo" && entry.scope !== "machine-repo";
    }
    return entry.webOnly !== true;
  }
  if ((entry.id === "agents.accounts" || entry.id === "agents.provider.claude" || entry.id === "agents.provider.codex" || entry.id === "agents.provider.antigravity" || entry.id === "agents.provider.copilot" || entry.id === "agents.provider.opencode") && webProjectResolver?.().accountProviders) return true;
  if (entry.web === "hidden") return false;
  if (webCardNeedsProject(entry) && !hasWebMachineBinding()) return false;
  // A machine-scoped setting writes to the machine the active project tab is
  // bound to. With no tab open there is no such machine, so the control would
  // be a write with nowhere to land — the same reason `hidden` exists.
  if (entry.webNeedsGithubRepo && !webProjectResolver?.().githubRepo) return false;
  return entry.web !== "machine" || hasWebMachineBinding();
}

/**
 * Cards that save to the account or the browser, but only show on the web with
 * a project open: the spend cap is one repository's, the simulators are a
 * computer's, and GitHub with no project is one card about the account.
 */
const WEB_PROJECT_CARDS: ReadonlySet<string> = new Set(["agents.budget", "integrations.github-mode", "integrations.github-issues-top-bar"]);

function webCardNeedsProject(entry: SettingEntry): boolean {
  return entry.tab === "simulators" || WEB_PROJECT_CARDS.has(entry.id);
}

/**
 * Whether Settings is open with no project — the new-project screen's own
 * Settings entry. Installing the resolver hides every project-scoped setting
 * from nav, search and the palette at once.
 */
let standaloneSettingsResolver: (() => boolean) | null = null;

export function setStandaloneSettingsResolver(resolve: () => boolean): void {
  standaloneSettingsResolver = resolve;
}

/**
 * Whether Settings is open with no project. A page that mixes this computer's
 * settings with ones saved in a project reads this to leave the project cards
 * out: with no project there is nothing to load them from or save them to.
 */
export function isStandaloneSettings(): boolean {
  return standaloneSettingsResolver?.() ?? false;
}

/** Uninstall a standalone resolver, but only if it is still the installed one. */
export function clearStandaloneSettingsResolver(resolve: () => boolean): void {
  if (standaloneSettingsResolver === resolve) standaloneSettingsResolver = null;
}

/**
 * The scope of a section, read off the settings it contains. A section is
 * `hidden` on web only when every setting in it is — this module is the one
 * place that decides, so nav, search, and the scope banner cannot disagree.
 *
 * Unreachable is broader than `hidden`: a machine-scoped setting is also
 * unreachable while no project tab is bound, because there is no machine for
 * its write to land on. `isSettingAvailable` owns that judgement.
 *
 * `entryIds` are manifest ids; an id that resolves to nothing contributes
 * nothing, and `null` means "nothing here to describe".
 */
export function sectionWebScope(entryIds: readonly string[]): SettingWebScope | null {
  const scopes = entryIds
    .map((id) => settingsEntryById(id))
    .filter((entry): entry is SettingEntry => entry != null)
    .map((entry): SettingWebScope => (isSettingAvailable(entry) ? entry.web : "hidden"));
  if (scopes.length === 0) return null;

  // Notifications is the mixed case: account-synced delivery rules alongside
  // one browser-local sound. The banner
  // describes where most of the section goes, not the loudest exception —
  // ties break toward the narrowest claim, which is why the ranking is ordered.
  const tally = new Map<SettingWebScope, number>();
  for (const scope of scopes) tally.set(scope, (tally.get(scope) ?? 0) + 1);
  if (tally.get("hidden") === scopes.length) return "hidden";

  // `machine` doubles as the initial value, so the ranking needs no non-null
  // assertion to read its own first element.
  let best: Exclude<SettingWebScope, "hidden"> = "machine";
  const NARROWEST_FIRST: Exclude<SettingWebScope, "hidden">[] = ["account", "browser"];
  for (const scope of NARROWEST_FIRST) {
    if ((tally.get(scope) ?? 0) > (tally.get(best) ?? 0)) best = scope;
  }
  return best;
}

/**
 * Whether the hosted client currently has a machine to write machine-scoped
 * settings to — i.e. whether a project tab is bound.
 *
 * A resolver rather than a flag: nav, search and the palette all ask
 * `isSettingAvailable` mid-render, so the answer has to be read at call time
 * from live app state instead of pushed here on a lifecycle event that may not
 * have run yet. The desktop never installs one, and never asks.
 */
let webProjectResolver: (() => WebProject) | null = null;

/**
 * The hosted client's open project: whether one is bound, and whether it has a
 * GitHub repository. `accountProviders`: Providers answers from the account
 * (`useAccountProvidersInSettings`), so it needs no project.
 */
export type WebProject = { bound: boolean; githubRepo: boolean; accountProviders: boolean };

export function setWebProjectResolver(resolve: (() => WebProject) | null): void {
  webProjectResolver = resolve;
}

/**
 * Uninstall a resolver, but only if it is still the installed one.
 *
 * Two surfaces install a resolver (the settings page and the palette) and they
 * unmount in no fixed order, so an unconditional clear on unmount would tear
 * down a resolver the OTHER surface had since installed, leaving the manifest
 * answering `false` for a machine that is in fact bound.
 */
export function clearWebProjectResolver(resolve: () => WebProject): void {
  if (webProjectResolver === resolve) webProjectResolver = null;
}

export function hasWebMachineBinding(): boolean {
  return webProjectResolver?.().bound ?? false;
}

/** Whether any of these settings is reachable right now. */
export function sectionHasAvailableEntries(entryIds: readonly string[]): boolean {
  return entryIds.some((id) => {
    const entry = settingsEntryById(id);
    return entry != null && isSettingAvailable(entry);
  });
}

/** Every setting reachable in this renderer, in manifest order. */
export function availableSettingsEntries(): SettingEntry[] {
  return SETTINGS_ENTRIES.filter(isSettingAvailable);
}

/** Tabs with at least one reachable setting, in manifest order. */
export function availableSettingsTabs(): SettingsTab[] {
  return SETTINGS_TABS.filter((tab) => settingsEntriesForTab(tab.id).length > 0);
}

export function settingsEntriesForTab(tab: SettingsTabId): SettingEntry[] {
  return SETTINGS_ENTRIES.filter((entry) => entry.tab === tab && isSettingAvailable(entry));
}

/** Group names for a tab, in first-appearance order. */
export function settingsGroupsForTab(tab: SettingsTabId): string[] {
  const seen: string[] = [];
  for (const entry of settingsEntriesForTab(tab)) {
    if (!seen.includes(entry.group)) seen.push(entry.group);
  }
  return seen;
}

/** Matching reachable entries across every tab, best match first. The sidebar and Cmd-K (with `everyWord`) both use it. */
export function searchSettingsEntries(query: string, options: { limit?: number; everyWord?: boolean } = {}): SettingEntry[] {
  return searchSettings(query, { ...options, excluded: (entry) => !isSettingAvailable(entry) });
}

/**
 * Why a setting is out of reach in this renderer, in one line for a person, or
 * null when it is reachable. A settings chip in a chat shows this instead of a
 * click that lands on a page without the card.
 */
export function settingUnavailableReason(entry: SettingEntry): string | null {
  if (isSettingAvailable(entry)) return null;
  if (entry.macOnly && !isMacPlatform()) return "This setting is only on macOS.";
  if (isAdeCloudSettingEntry(entry) && !adeCloudEnabled()) return ADE_CLOUD_SIGNED_OUT_SENTENCE;
  if (entry.webOnly && !isWebClientMode()) return `This setting is only in the ${BRAND.NAME} web app.`;
  if (isWebClientMode()) {
    if (entry.web === "hidden") return `Open ${BRAND.NAME} on your computer to change this.`;
    if (entry.webNeedsGithubRepo && hasWebMachineBinding()) return "Open a project with a GitHub repository to change this.";
    return CONNECT_A_PROJECT_REASON;
  }
  return "Open a project to change this.";
}

/** The web app has no computer to write to. */
export const CONNECT_A_PROJECT_REASON = "Connect to a project to change this.";

/**
 * Why this window can't show what a settings link names (a card or a whole
 * page), or null when it can. A chat's chip, a link from outside and the web
 * app all ask here.
 */
export function settingsLinkUnavailableReason(link: SettingsLink, tabs: readonly SettingsTab[] = availableSettingsTabs()): string | null {
  const tab = settingsLinkTab(link);
  const pageOpen = tabs.some((candidate) => candidate.id === tab);
  if (link.kind === "page" && pageOpen) return null;
  const entry = link.kind === "card" ? link.entry : SETTINGS_ENTRIES.find((candidate) => candidate.tab === tab && !candidate.webOnly);
  // The page can be out of reach though its card is not: Settings with no project.
  return (entry ? settingUnavailableReason(entry) : null) ?? (pageOpen ? null : "Open a project to change this.");
}
