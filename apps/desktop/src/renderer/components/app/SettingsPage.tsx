import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { ArrowLeft } from "@phosphor-icons/react";
import { RemoteSettingsBanner } from "../settings/RemoteContextBadge";
import { ADE_CLOUD_PLACE_ID, PROVIDER_COMPUTER_PARAM, ProvidersPlaceProvider, openProviderOn, SettingsMachineScopeProvider, type ProvidersPlace } from "../settings/SettingsMachineScope";
import { useSettingsMachinePage } from "../settings/SettingsMachinesNav";
import { SettingsMachinesContext, settingsMachineNames, type ProviderPageLink, type SettingsMachinesValue } from "../settings/machines/settingsMachinesContext";
import { settingsProviderLabel } from "../settings/providers/providerLabels";
import { BRAND } from "../../../shared/brand";
import { MachinePicker, reachableMachines } from "../settings/ProvidersMachinePicker";
import { useProjectMachines, type ProjectMachine } from "../../state/projectMachines";
import { SettingsHeaderSlotContext, SettingsPageHeaderContext, type SettingsPageHeaderOverride } from "../settings/primitives/SettingsHeaderActions";
import { SettingsSidebar, TAB_TONES } from "../settings/SettingsSidebar";
import { SettingsSky } from "../settings/art/SettingsSky";
import { useAdeCloudEnabled } from "../../state/cloudAccess";
import { isAdeCloudComputer } from "../../state/adeCloudLaneIndex";
import { chatSettingsMachineId } from "../chat/chatDeeplinks";
import {
  availableSettingsTabs,
  claudeMachineParam,
  resolveSettingsHash,
  resolveSettingsLink,
  resolveSettingsTab,
  clearWebProjectResolver,
  setWebProjectResolver,
  setStandaloneSettingsResolver,
  clearStandaloneSettingsResolver,
  type SettingsTabId,
  DEFAULT_SETTINGS_TAB,
  SETTINGS_LINK_PARAM,
  SETTINGS_PROJECT_PARAM,
  isAccountOnlyTab,
  isMachineSelectableSettingsTab,
  isMachineSettingsTab,
  isMostlyAccountTab,
  isProjectSettingsTab,
  isThisComputerOnlyTab,
  legacyTabAnchor,
  settingsEntryById,
  settingsRouteFor,
  settingsTabForRoute,
} from "../settings/settingsManifest";
import { isWebClientMode } from "../../lib/webClientMode";
import { useAppStore } from "../../state/appStore";
import { THIS_MACHINE_ID } from "../../../shared/machineIdentity";
import { COLORS } from "../lanes/laneDesignTokens";
import { ProjectSidebarSlot, useHasProjectSidebar } from "./projectSidebar/ProjectSidebarSlot";
import { lastSettingsRoute, projectRouteKey, rememberSettingsRoute } from "./projectSidebar/settingsReturnRoute";
import {
  STANDALONE_TAB_IDS,
  TabContent,
  decodeSettingsHash,
  openIntegrationFromUrl,
  providerIdFromHash,
  settingsTabPickerKind,
} from "../settings/settingsTabContent";
import { isIntegrationId } from "../settings/integrations/integrationBrand";
import { useSettingsLinkNotice, type SettingsLinkMachine } from "../settings/useSettingsLinkNotice";
import { useWebProject } from "../settings/useWebProject";
import { useSettingsPageMenu } from "../settings/useSettingsPageMenu";
import { SETTINGS_FLASH_MS, keepCardInViewWhileSettling } from "../../lib/settingsAnchorLanding";

/**
 * The settings shell. Tabs, ordering, deep links, and search all resolve
 * through `settingsManifest.ts` — this file renders, it does not decide.
 *
 * Sections mount per tab; a section that isn't on the active tab isn't
 * rendered. Several of them (Providers, Storage, Usage) open IPC on mount, so
 * rendering every tab at once would make opening settings expensive.
 */

/**
 * Pages of rows keep one reading measure at every window width. The rest use
 * the wide column: tables, card grids, or a preview beside the choices.
 */
const NARROW_TABS: ReadonlySet<SettingsTabId> = new Set<SettingsTabId>([
  "general",
  "machines",
  "notifications",
  "voice",
  "ade-mcp",
  "projects",
  "location",
  "lanes-git",
  "sharing",
  "storage",
  "browser",
  "simulators",
  "apple",
  "android",
  "advanced",
]);

/**
 * Tabs whose manifest description adds something the title and rows do not.
 * Every other tab lets its title and rows speak for themselves.
 */
const TABS_WITH_CAPTION: ReadonlySet<SettingsTabId> = new Set<SettingsTabId>([
  "integrations",
  "ade-mcp",
  "passwords",
  "deleted",
]);

/** The params of one provider's page (`ProviderPageLink`, and the Custom providers link). */
const PROVIDER_PAGE_PARAMS = ["provider", "harnesses", "from", "add", "account", "back", PROVIDER_COMPUTER_PARAM] as const;

export function SettingsPage({
  active = true,
  standalone = false,
  onClose,
}: { active?: boolean; standalone?: boolean; onClose?: () => void } = {}) {
  const location = useLocation();
  const navigate = useNavigate();
  // Read-only: every write to the settings URL goes through `navigate` so the
  // hash survives alongside the search params.
  const [searchParams] = useSearchParams();
  const tabParam = searchParams.get("tab");
  // Machines pages exist once per machine; `?machine=<id>` picks which. Absent
  // means This computer. The hosted web client has no "This computer", so it
  // keeps the single bound-machine view it always had.
  const requestedMachine = searchParams.get("machine");
  const openProvider = searchParams.get("provider")?.trim() || providerIdFromHash(location.hash);
  const onComputer = searchParams.get(PROVIDER_COMPUTER_PARAM);
  const requestedComputer = onComputer ?? requestedMachine;
  const providerComputer = openProvider === "claude" && requestedComputer ? claudeMachineParam(requestedComputer) : requestedComputer;
  const legacyCloudClaude = openProvider === "claude" && (tabParam === "cloud" || tabParam === "ade-cloud"
    || (providerComputer === "cloud" && (onComputer !== "cloud" || requestedMachine != null || tabParam !== "agents")));
  const machineParam = legacyCloudClaude ? null : requestedMachine;
  const linksLaneRow = searchParams.has("lane");
  const machinesEnabled = !isWebClientMode();
  // Machine-level settings are for the person's own computers; ADE Cloud has its own place.
  const webClaude = !machinesEnabled && openProvider === "claude";
  const { machines: projectMachines, thisMachineDeviceName, settled: machinesSettled, listed: machinesListed } = useProjectMachines(active && (machinesEnabled || webClaude), { ownOnly: true });
  // The web client has no local computer. Its own computers are all remote targets.
  const machines = useMemo(() => webClaude ? projectMachines.filter((machine) => !machine.isThisMachine) : projectMachines, [projectMachines, webClaude]);
  const linkedEntryId = location.hash ? resolveSettingsHash(decodeSettingsHash(location.hash))?.id ?? null : null;
  const linkedToMachinePage = !machineParam && linkedEntryId != null && settingsEntryById(linkedEntryId)?.onMachinePage === true;
  // Machine-scoped settings write to the machine the active project tab is
  // bound to, so on web they exist only while one is open. The manifest is what
  // nav, search and the palette all consult, and it has no store of its own —
  // it reads this binding through the resolver, refreshed here because this is
  // the surface that re-renders when the binding changes.
  const { bound: machineBound, githubRepo, accountProviders, repoReading, resolver } = useWebProject(active);
  const activeRouteKey = useAppStore((state) => projectRouteKey(state.projectBinding?.key, state.project?.rootPath));
  // Installed during render ONLY while this SettingsPage is active, so a
  // parked project's SettingsPage never overwrites the front tab's resolver.
  if (active) setWebProjectResolver(resolver);
  useEffect(() => {
    if (!active) {
      clearWebProjectResolver(resolver);
      return undefined;
    }
    setWebProjectResolver(resolver);
    return () => clearWebProjectResolver(resolver);
  }, [active, resolver]);
  const standaloneResolverRef = useRef<() => boolean>(() => true);
  if (standalone && active) setStandaloneSettingsResolver(standaloneResolverRef.current);
  useEffect(() => {
    if (!standalone || !active) {
      clearStandaloneSettingsResolver(standaloneResolverRef.current);
      return undefined;
    }
    const installed = standaloneResolverRef.current;
    setStandaloneSettingsResolver(installed);
    return () => clearStandaloneSettingsResolver(installed);
  }, [active, standalone]);
  // Tabs the web client cannot serve still resolve — a deeplink or palette
  // entry naming one should land somewhere real rather than on an empty page,
  // so it falls through to the first tab this renderer does serve.
  // ADE Cloud's settings exist only with access (`isSettingAvailable`), so a
  // tab of only those is in the list once the yes arrives, never before.
  const cloudEnabled = useAdeCloudEnabled();
  const tabs = useMemo(
    () => {
      const all = availableSettingsTabs();
      // With no project open its pages have nothing to show.
      return standalone ? all.filter((tab) => (STANDALONE_TAB_IDS.has(tab.id) || (tab.id === "agents" && accountProviders)) && !isProjectSettingsTab(tab.id)) : all;
    },
    // `machineBound`, `githubRepo` and `cloudEnabled` are read by the manifest's resolvers,
    // not here: the list has to be recomputed when they change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [machineBound, githubRepo, accountProviders, standalone, cloudEnabled],
  );
  const linkMachineId = searchParams.has(SETTINGS_LINK_PARAM) ? providerComputer : null;
  let linkMachine: SettingsLinkMachine = "here";
  if (linkMachineId && !(openProvider === "claude" && linkMachineId === "cloud") && linkMachineId !== THIS_MACHINE_ID && linkMachineId !== ADE_CLOUD_PLACE_ID && !isAdeCloudComputer({ targetId: linkMachineId })) {
    if (!machinesEnabled && !webClaude) linkMachine = !machineBound || linkMachineId === chatSettingsMachineId({ pin: null }) ? "here" : "other";
    else if (!machines.some((machine) => machine.machineId === linkMachineId)) linkMachine = machinesSettled ? "gone" : "reading";
  }
  // Wait for the repository before a link says that the project has none.
  const link = repoReading ? resolveSettingsLink(searchParams.get(SETTINGS_LINK_PARAM) ?? "") : null;
  if (linkMachine === "here" && link?.kind === "card" && link.entry.webNeedsGithubRepo) linkMachine = "reading";
  useSettingsLinkNotice(active, tabs, linkMachine);
  const pageMenu = useSettingsPageMenu();
  // Explicit, so reordering the sidebar cannot move where Settings opens.
  const defaultTab = tabs.some((tab) => tab.id === DEFAULT_SETTINGS_TAB)
    ? DEFAULT_SETTINGS_TAB
    : tabs[0]?.id ?? DEFAULT_SETTINGS_TAB;
  // A `#hash` names one specific setting, so it is strictly more precise than
  // the `?tab=` next to it. When the two disagree — an older link that still
  // says `?tab=general#github-connection` after GitHub moved to Integrations —
  // follow the hash, which is the tab that actually contains the card we were
  // asked to show. Without this the URL lands on the named tab and the scroll
  // effect below silently no-ops, which is exactly how the GitHub App banner
  // used to dump people on General.
  const decodedHash = location.hash ? decodeSettingsHash(location.hash) : "";
  // `?tab=machines&machine=<id>#memory` targets that computer's own memory panel,
  // not this computer's Repair & reset page (where bare `#memory` lives).
  const machineMemoryLink = resolveSettingsTab(tabParam) === "machines"
    && Boolean(machineParam)
    && decodedHash === "memory";
  const hashEntryTab = useMemo(() => {
    if (!decodedHash) return null;
    return resolveSettingsHash(decodedHash)?.tab ?? null;
  }, [decodedHash]);
  const requestedTab = legacyCloudClaude ? "agents" : machineMemoryLink ? "machines" : (hashEntryTab ?? resolveSettingsTab(tabParam));
  const resolvedTab = requestedTab && tabs.some((tab) => tab.id === requestedTab)
    ? requestedTab
    : requestedTab
      ? defaultTab
      : null;

  const isBareSettingsUrl = !location.search && !location.hash;
  const rememberedRoute = useMemo(() => {
    if (!isBareSettingsUrl) return null;
    const saved = lastSettingsRoute(activeRouteKey);
    if (!saved) return null;
    const savedTab = settingsTabForRoute(saved);
    return tabs.some((tab) => tab.id === savedTab) ? saved : null;
  }, [activeRouteKey, isBareSettingsUrl, tabs]);
  const rememberedTab = rememberedRoute ? settingsTabForRoute(rememberedRoute) : null;

  const [section, setSection] = useState<SettingsTabId>(resolvedTab ?? rememberedTab ?? defaultTab);
  // The machine the open page is about. Providers and Machines follow
  // `?machine=`; This computer's own pages (General, Appearance, Browser,
  // Apple devices, Advanced) are always This computer, whatever it says.
  // One provider's page is about every computer, and its scope is This
  // computer's: a `?machine=` on it (an older link) is the computer its
  // Details show, rewritten to `?on=` below, never the page's own machine.
  // DAEX Cloud's page of a provider is a page of its own.
  const pageMachineParam = section === "agents" && openProvider && machineParam !== ADE_CLOUD_PLACE_ID ? null : machineParam;
  const selectedMachine: ProjectMachine | null = machinesEnabled
    ? (machines.find((machine) => machine.machineId === (pageMachineParam ?? THIS_MACHINE_ID)) ?? machines[0] ?? null)
    : null;
  const thisMachine = machines.find((machine) => machine.machineId === THIS_MACHINE_ID) ?? null;
  const pageMachine: ProjectMachine | null = isThisComputerOnlyTab(section)
    ? (thisMachine ?? selectedMachine)
    : selectedMachine;
  const contentRef = useRef<HTMLDivElement | null>(null);
  const [headerSlot, setHeaderSlot] = useState<HTMLElement | null>(null);
  const [headerOverride, setHeaderOverride] = useState<SettingsPageHeaderOverride | null>(null);

  // Opening bare `/settings` restores the last Settings page + sub-page the
  // person visited, unless a deeplink or caller asked for a specific target.
  useEffect(() => {
    if (!active || !isBareSettingsUrl || !rememberedRoute) return;
    if (rememberedTab && rememberedTab !== section) setSection(rememberedTab);
    navigate(rememberedRoute, { replace: true });
  }, [active, isBareSettingsUrl, navigate, rememberedRoute, rememberedTab, section]);

  // Remember every Settings page + sub-page while active so leaving Settings
  // and returning from anywhere lands on the exact same page. Never let bare
  // `/settings` overwrite an existing remembered route while async tabs (e.g.
  // DAEX Cloud) or standalone filters are resolving.
  useEffect(() => {
    if (!active || location.pathname !== "/settings") return;
    if (isBareSettingsUrl && (rememberedRoute || lastSettingsRoute(activeRouteKey))) return;
    const route = isBareSettingsUrl
      ? `/settings?tab=${encodeURIComponent(section)}`
      : `${location.pathname}${location.search}${location.hash}`;
    rememberSettingsRoute(route, activeRouteKey);
  }, [active, activeRouteKey, isBareSettingsUrl, location.hash, location.pathname, location.search, rememberedRoute, section]);

  // Follow ?tab= when it changes underneath us (deeplinks, palette, tours).
  useEffect(() => {
    if (!active) return;
    if (resolvedTab && resolvedTab !== section) setSection(resolvedTab);
  }, [active, resolvedTab, section]);

  // Rewrite a legacy ?tab= to its canonical id, so the URL a user copies out
  // of the address bar is the one we would have generated. A page this window
  // can't show yet (DAEX Cloud before the sign-in is read) keeps its own id, so
  // it opens when it can.
  useEffect(() => {
    if (!active) return;
    if (legacyCloudClaude || !tabParam || !requestedTab || tabParam === requestedTab) return;
    const nextParams = new URLSearchParams(searchParams);
    nextParams.set("tab", requestedTab);
    // A legacy tab that was one card's page (`?tab=archive`) lands on that
    // card on its new page, unless the link already names a card.
    const legacyAnchor = location.hash ? null : legacyTabAnchor(tabParam);
    // Navigate rather than setSearchParams: the latter drops the hash, which
    // would throw away the very anchor that selected this tab and leave the
    // scroll effect below with nothing to scroll to.
    navigate(
      { pathname: location.pathname, search: `?${nextParams.toString()}`, hash: legacyAnchor ? `#${legacyAnchor}` : location.hash },
      { replace: true },
    );
  }, [active, legacyCloudClaude, location.hash, location.pathname, navigate, requestedTab, searchParams, tabParam]);

  // A card on a computer's own page, linked without a computer (`#keep-awake`): this one.
  useEffect(() => {
    if (!active || !linkedToMachinePage || section !== "machines") return;
    const nextParams = new URLSearchParams(searchParams);
    nextParams.set("tab", "machines");
    nextParams.set("machine", THIS_MACHINE_ID);
    navigate({ pathname: location.pathname, search: `?${nextParams.toString()}`, hash: location.hash }, { replace: true });
  }, [active, linkedToMachinePage, location.hash, location.pathname, navigate, searchParams, section]);

  // Claude signs in per computer. Older Cloud links, including ones without a tab, open its provider settings.
  useEffect(() => {
    if (active && legacyCloudClaude) navigate(settingsRouteFor("agents.provider.claude", "cloud"), { replace: true });
  }, [active, legacyCloudClaude, navigate]);

  // ADE Cloud was an Integrations page (`?integration=cloud`); it is its own tab now. Kept for old links from outside the app.
  useEffect(() => {
    if (!active) return;
    if (searchParams.get("integration")?.trim().toLowerCase() !== "cloud") return;
    const nextParams = new URLSearchParams(searchParams);
    nextParams.set("tab", "ade-cloud");
    nextParams.delete("integration");
    navigate({ pathname: location.pathname, search: `?${nextParams.toString()}`, hash: location.hash }, { replace: true });
  }, [active, location.hash, location.pathname, navigate, searchParams]);

  // `?integration=github|linear|jira|cli` with no tab predates the manifest.
  // GitHub, Linear and Jira are the Integrations tab's own sub-pages now, so
  // their links only gain the tab; the CLI moved to its own setting.
  useEffect(() => {
    if (!active || tabParam) return;
    const integration = searchParams.get("integration")?.trim().toLowerCase() ?? "";
    if (isIntegrationId(integration)) {
      const nextParams = new URLSearchParams(searchParams);
      nextParams.set("tab", "integrations");
      navigate({ pathname: location.pathname, search: `?${nextParams.toString()}`, hash: location.hash }, { replace: true });
      return;
    }
    if (integration !== "cli") return;
    const entry = resolveSettingsHash("ade-cli");
    const nextParams = new URLSearchParams(searchParams);
    nextParams.set("tab", entry?.tab ?? "integrations");
    nextParams.delete("integration");
    navigate(
      {
        pathname: location.pathname,
        search: `?${nextParams.toString()}`,
        hash: entry ? `#${entry.anchor}` : "",
      },
      { replace: true },
    );
  }, [active, location.hash, location.pathname, navigate, searchParams, tabParam]);

  // `machineId`: a machine for Providers or Machines; null clears it (the
  // sidebar opens both on every computer);
  // undefined keeps whatever the URL has.
  const navigateToTab = useCallback((next: SettingsTabId, hash?: string, machineId?: string | null, page?: ProviderPageLink) => {
    const nextParams = new URLSearchParams(searchParams);
    nextParams.set("tab", next);
    // A provider's page belongs to the link that opened it.
    for (const name of PROVIDER_PAGE_PARAMS) nextParams.delete(name);
    if (page?.provider) nextParams.set("provider", page.provider);
    if (page?.addAccount) nextParams.set("add", "1");
    if (page?.back) nextParams.set("back", page.back);
    // So does one integration's page; a setting on one opens it by its hash.
    nextParams.delete("integration");
    nextParams.delete("mcpServer");
    // What a link asked for ends with the link.
    nextParams.delete(SETTINGS_LINK_PARAM);
    nextParams.delete(SETTINGS_PROJECT_PARAM);
    // The machine travels with Machines pages only. Account and Project pages
    // have no machine, and a stale one in the URL would mislead the next link.
    // Appearance describes this computer's own screen, so it never carries one.
    let targetMachine = isMachineSelectableSettingsTab(next)
      ? (machineId === undefined ? nextParams.get("machine") : machineId)
      : null;
    // One provider's page is every computer's: the machine is the one its
    // Details show, and Back returns to what opened it. DAEX Cloud's page of
    // a provider keeps its machine.
    if (next === "agents" && page?.provider && machineId !== ADE_CLOUD_PLACE_ID) {
      if (machineId) openProviderOn(nextParams, machineId, page.from ?? "machine");
      else if (page.from) nextParams.set("from", page.from);
      targetMachine = null;
    } else if (page?.from) {
      nextParams.set("from", page.from);
    }
    // On Machines and Providers, This computer's own page needs its id;
    // elsewhere it is the default and stays out of the URL.
    // ADE Cloud is a place of Providers only, not a machine of any other page.
    if (targetMachine === ADE_CLOUD_PLACE_ID && next !== "agents") nextParams.delete("machine");
    else if (targetMachine && (next === "machines" || next === "agents" || targetMachine !== THIS_MACHINE_ID)) nextParams.set("machine", targetMachine);
    else nextParams.delete("machine");
    React.startTransition(() => {
      setSection(next);
      navigate(
        { pathname: location.pathname, search: `?${nextParams.toString()}`, hash: hash ? `#${hash}` : "" },
        { replace: true },
      );
    });
  }, [location.pathname, navigate, searchParams]);

  // Scroll a hash target into view once its tab is mounted. Resolving through
  // the manifest means a hash whose anchor has since moved still lands.
  useEffect(() => {
    if (!active || !location.hash) return;
    const entry = resolveSettingsHash(decodeSettingsHash(location.hash));
    const entryMatchesSection = entry != null && (entry.tab === section || (machineMemoryLink && section === "machines"));
    if (!entry || !entryMatchesSection) return;
    // A provider's page is the whole view: it opens at the top (the effect
    // below), not scrolled to its own anchor under the title.
    if (openProvider && entry.anchor === `ai-provider-${openProvider}`) return;
    let flashTimer: ReturnType<typeof setTimeout> | null = null;
    let stopSettling: (() => void) | null = null;
    let observer: MutationObserver | null = null;
    let giveUpTimer: ReturnType<typeof setTimeout> | null = null;
    const stopWaiting = () => {
      observer?.disconnect();
      observer = null;
      if (giveUpTimer) clearTimeout(giveUpTimer);
      giveUpTimer = null;
    };
    const land = (card: HTMLElement) => {
      card.scrollIntoView({ block: "start", behavior: "smooth" });
      // Scrolling to a card is not the same as pointing at it. On a page of
      // near-identical rows the user still has to find which one the search
      // meant, and on a short page nothing scrolls at all, so the result looks
      // like it did nothing. The highlight answers both, and it stays long
      // enough to be found after the scroll.
      // A link to a whole page has nothing to pick out: a ring around all of it only looks broken.
      if (!card.hasAttribute("data-settings-whole-page")) {
        card.classList.add("ade-settings-flash");
        flashTimer = setTimeout(() => card.classList.remove("ade-settings-flash"), SETTINGS_FLASH_MS);
      }
      // A link to one lane's row (`?lane=`) scrolls to the row instead (the DAEX Cloud page).
      if (!linksLaneRow) stopSettling = keepCardInViewWhileSettling(card, contentRef.current);
    };
    const frame = window.requestAnimationFrame(() => {
      const card = document.getElementById(entry.anchor);
      if (card) {
        land(card);
        return;
      }
      // A card shown only after its data loads (the provider sign-ins) is not
      // there yet: wait a few seconds for it to appear.
      const root = contentRef.current;
      if (!root) return;
      observer = new MutationObserver(() => {
        const late = document.getElementById(entry.anchor);
        if (!late) return;
        stopWaiting();
        land(late);
      });
      observer.observe(root, { childList: true, subtree: true });
      giveUpTimer = setTimeout(stopWaiting, 5_000);
    });
    return () => {
      window.cancelAnimationFrame(frame);
      stopWaiting();
      if (flashTimer) clearTimeout(flashTimer);
      document.querySelectorAll(".ade-settings-flash").forEach((card) => card.classList.remove("ade-settings-flash"));
      stopSettling?.();
    };
  }, [active, section, location.hash, location.key, openProvider, linksLaneRow, machineMemoryLink]);

  // A new tab, or a provider's page (on any machine or on ADE Cloud), opens at
  // the top, not wherever the last view was scrolled — unless the URL hash
  // targets a specific section on this tab (which scrolls directly there).
  useEffect(() => {
    const hashEntry = location.hash ? resolveSettingsHash(decodeSettingsHash(location.hash)) : null;
    if (hashEntry && (hashEntry.tab === section || (machineMemoryLink && section === "machines"))) return;
    contentRef.current?.scrollTo({ top: 0 });
  }, [section, openProvider, location.hash, machineMemoryLink]);

  // Providers with no machine is about every computer; `?machine=` is one
  // computer's own tools, and `?machine=ade-cloud` is ADE Cloud's. A machine
  // this window doesn't know is never shown as another one. One provider's
  // page is about every computer whatever `?machine=` says (`pageMachineParam`).
  const adeCloudPlace = section === "agents" && machinesEnabled && cloudEnabled && pageMachineParam === ADE_CLOUD_PLACE_ID;
  const machineNamed = pageMachineParam != null && machines.some((machine) => machine.machineId === pageMachineParam);
  const oneMachine = machines.every((machine) => machine.isThisMachine);
  const providersPlace: ProvidersPlace = section !== "agents" || !machinesEnabled
    ? "only"
    : adeCloudPlace
      ? "ade-cloud"
      : oneMachine ? "only" : machineNamed ? "computer" : "everywhere";
  // The machines are still being read: the page waits for the one it names,
  // and for the first list, so "one computer" is never a guess.
  const cloudClaude = openProvider === "claude" && (legacyCloudClaude || providerComputer === "cloud");
  const machinePending = !cloudClaude && (webClaude
    ? !machinesListed
    : machinesEnabled && !adeCloudPlace && isMachineSelectableSettingsTab(section)
      && ((section === "agents" && oneMachine && !machinesListed)
        || (!machinesSettled && pageMachineParam != null && pageMachineParam !== ADE_CLOUD_PLACE_ID && !machineNamed)));

  // An older link to one computer's page of a provider (`?machine=Y&provider=X`,
  // from other screens and saved routes) opens the provider's one page with Y
  // picked, and Back goes where that computer's page went back to. DAEX
  // Cloud's page of a provider stays its own. A link that names This computer
  // with no other computer to go back from (the top bar's, the chat's) goes
  // back to the Providers list.
  useEffect(() => {
    if (!active || section !== "agents" || !openProvider || !machineParam || machineParam === ADE_CLOUD_PLACE_ID || !providerComputer) return;
    // "One computer" before the first list is a guess: Back would lose the computer's page.
    if (machinesEnabled && oneMachine && !machinesListed) return;
    const next = new URLSearchParams(searchParams);
    const from = next.get("from");
    const backToMachine = from !== "provider" && (!oneMachine || machineParam !== THIS_MACHINE_ID);
    openProviderOn(next, providerComputer, from === "tools" ? "tools" : backToMachine ? "machine" : null);
    navigate({ pathname: location.pathname, search: `?${next.toString()}`, hash: location.hash }, { replace: true });
  }, [active, location.hash, location.pathname, machineParam, machinesEnabled, machinesListed, navigate, oneMachine, openProvider, providerComputer, searchParams, section]);

  const hasProjectSidebar = useHasProjectSidebar();

  // The machine a page acts on, as the section components see it: the picked
  // machine for Providers and a machine's own page, This computer for its own
  // pages, and the machine that owns the open project (the tab's binding) for
  // a Project page. The rest (Account, Chat…) have none.
  const projectMachine = machines.find((machine) => machine.isActiveBinding) ?? null;
  const scopeMachine = isMachineSettingsTab(section) || isThisComputerOnlyTab(section)
    ? pageMachine
    : isProjectSettingsTab(section) ? projectMachine : null;
  const pageScope = useSettingsMachinePage(scopeMachine);
  // These pages name their machine themselves (Providers, a machine's page,
  // This computer's pages), so the remote banner stands down.
  const namesOwnMachine = isMachineSettingsTab(section) || isThisComputerOnlyTab(section);

  const activeTab = tabs.find((tab) => tab.id === section)
    ?? tabs.find((tab) => tab.id === defaultTab)
    ?? tabs[0];
  // A provider detail (or Harnesses) is a sub-view of the Providers tab. The
  // shell header owns the back affordance so it sits on the title row rather
  // than floating below it.
  // One machine's page on Machines is a sub-view too: Back returns to the list.
  const machineDetailOpen = section === "machines" && machineNamed;
  const openProjectDetail = section === "projects" && Boolean(searchParams.get(SETTINGS_PROJECT_PARAM));
  const openIntegration = section === "integrations" ? openIntegrationFromUrl(searchParams, location.hash) : null;
  const subViewOpen = Boolean(openProvider)
    || activeTab.parent != null
    || searchParams.get("harnesses") === "1"
    || machineDetailOpen
    || openProjectDetail
    || openIntegration != null
    || providersPlace === "computer"
    || providersPlace === "ade-cloud";
  const closeSubView = () => {
    if (headerOverride?.onBack) {
      headerOverride.onBack();
      return;
    }
    if (activeTab.parent && !openProvider) {
      navigateToTab(activeTab.parent);
      return;
    }
    const next = new URLSearchParams(searchParams);
    for (const name of PROVIDER_PAGE_PARAMS) next.delete(name);
    if (section === "machines") next.delete("machine");
    if (openProjectDetail) next.delete(SETTINGS_PROJECT_PARAM);
    if (openIntegration != null) {
      next.delete("integration");
      next.delete("mcpServer");
    }
    const from = searchParams.get("from");
    const picked = searchParams.get(PROVIDER_COMPUTER_PARAM);
    if (providersPlace === "ade-cloud" && openProvider) {
      // DAEX Cloud's page of a provider: back to the provider's own page that
      // opened it, else to DAEX Cloud's list.
      if (from === "provider") {
        // Exactly the page that opened it: its computer, and where its own Back goes.
        const back = searchParams.get("back");
        if (back) {
          navigate({ pathname: location.pathname, search: `?${back}`, hash: "" }, { replace: true });
          return;
        }
        next.set("provider", openProvider);
        next.delete("machine");
      }
    } else if (section === "agents" && openProvider) {
      // One provider's page goes back to what opened it: a computer's list of
      // AI tools, a computer's page, or the Providers list.
      next.delete("machine");
      if (from === "tools" && picked) {
        next.set("machine", picked);
      } else if (from === "machine" && picked) {
        next.set("tab", "machines");
        next.set("machine", picked);
        setSection("machines");
      }
    } else if (providersPlace === "computer") {
      // One computer's AI tools go back to that computer's page.
      next.set("tab", "machines");
      setSection("machines");
    } else if (providersPlace === "ade-cloud") {
      next.delete("machine");
    }
    const search = next.toString();
    navigate({ pathname: location.pathname, search: search ? `?${search}` : "", hash: "" }, { replace: true });
  };
  // The simulator pages name their machine in the title.
  // How the tab reaches a machine (`settingsTabPickerKind`).
  const titlePickerKind = settingsTabPickerKind(section);
  const titlePicker = (section === "simulators" || section === "android" || section === "apple") && machinesEnabled && !standalone
    && reachableMachines(machines, titlePickerKind).length > 1;
  // The pages about computers use the machines this page already reads.
  const machinesValue = useMemo<SettingsMachinesValue>(() => ({
    machines,
    thisMachineName: thisMachineDeviceName,
    machineNames: settingsMachineNames(machines, thisMachineDeviceName),
    openMachine: (machineId, tab = "machines", page) => navigateToTab(tab, undefined, machineId, page),
    openTab: (tab, anchor) => {
      const resolved = resolveSettingsTab(tab);
      if (resolved) navigateToTab(resolved, anchor);
    },
  }), [machines, thisMachineDeviceName, navigateToTab]);
  const sidebar = (
    <SettingsSidebar
      tabs={tabs}
      // A computer's AI tools are part of that computer's page.
      activeTab={providersPlace === "computer" ? "machines" : section}
      standalone={standalone}
      hasProjectSidebar={hasProjectSidebar}
      onOpen={navigateToTab}
    />
  );
  const pageTitle = activeTab.label;
  const dynamicSubtitle = headerOverride?.subtitle || null;
  const dynamicSubtitleNode = headerOverride?.subtitleNode ?? null;
  const pageSubtitle = dynamicSubtitle
    ?? (!subViewOpen && TABS_WITH_CAPTION.has(section) ? activeTab.description : null);

  return (
    <div style={{ display: "flex", height: "100%", overflow: "hidden" }}>
      {hasProjectSidebar ? (
        // Inside a project the pages are listed in the project sidebar.
        <ProjectSidebarSlot active={active}>{sidebar}</ProjectSidebarSlot>
      ) : (
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            width: 232,
            flexShrink: 0,
            background: "var(--shell-sidebar-bg)",
            borderRight: "1px solid var(--shell-sidebar-border)",
          }}
        >
          {sidebar}
        </div>
      )}

      {/* scrollPaddingTop: a setting that search opens stops below the heading of its group, not against the top bar. */}
      <div ref={contentRef} style={{ position: "relative", isolation: "isolate", flex: 1, overflow: "auto", scrollPaddingTop: 88, background: COLORS.pageBg, padding: 24 }}>
        <SettingsSky tone={TAB_TONES[section]} />
        {pageMenu.menu}
        {/* The remote banner contrasts a remote machine against this desktop.
            A browser has no "this one", and every section already states its
            own scope, so web gets the per-section lines instead. */}
        {/* Computer pages name their own machine below; the remote banner is
            for You and Project pages, which follow the tab's binding. Account-
            only pages follow no binding, so they get none; nor do pages whose
            settings mostly follow the account (Chat), where it would mislead. */}
        {isWebClientMode() || namesOwnMachine || isAccountOnlyTab(section) || isMostlyAccountTab(section)
          ? null
          : <RemoteSettingsBanner />}

        <div className="ade-settings-page--column" data-measure={NARROW_TABS.has(section) ? "narrow" : undefined}>
        {/* The top page's banner is its title; screen readers still get one.
            Standalone Settings keeps the Back button visible so the user is never trapped. */}
        <header
          className={section === "general" && !(standalone && onClose) ? "sr-only" : "ade-settings-page-header"}
          style={{ marginBottom: section === "general" ? 12 : 20 }}
          data-ph-unmask=""
        >
          {/* One fixed title row on every page: back, title and what the page
              switches between share a 32px line, so the title sits at the same
              height whichever page is open. Its one-line description goes under it. */}
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 16,
              flexWrap: "wrap",
              rowGap: 8,
              minHeight: 32,
            }}
          >
            <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: 4, rowGap: 6, minWidth: 0, maxWidth: "100%" }}>
              {/* One back arrow: inside a sub-page it returns to the parent;
                  only from a top-level standalone page does it leave Settings. */}
              {subViewOpen ? (
                <button
                  type="button"
                  aria-label={headerOverride?.backLabel ?? "Back"}
                  onClick={closeSubView}
                  style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", width: 28, height: 28, border: "none", background: "transparent", color: COLORS.textMuted, cursor: "pointer", flexShrink: 0, marginLeft: -6 }}
                >
                  <ArrowLeft size={18} weight="bold" />
                </button>
              ) : standalone && onClose ? (
                <button
                  type="button"
                  aria-label="Back to Home"
                  onClick={onClose}
                  style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", gap: 6, height: 28, padding: "0 8px 0 4px", marginRight: 6, border: "none", background: "transparent", color: COLORS.textMuted, cursor: "pointer", flexShrink: 0, marginLeft: -6, fontSize: 13, fontWeight: 500 }}
                >
                  <ArrowLeft size={16} weight="bold" />
                  <span>Back to Home</span>
                </button>
              ) : null}
              {headerOverride?.icon ? <span className="ade-settings-page-title-icon">{headerOverride.icon}</span> : null}
              <h1
                className={section === "general" ? "sr-only" : "ade-settings-page-title"}
                // A page with no sidebar row of its own has the row's menu here.
                onContextMenu={activeTab.parent ? (event) => pageMenu.open(event, activeTab) : undefined}
              >
                {headerOverride?.title ? (
                  <span data-ph-mask="">{headerOverride.title}</span>
                ) : machineDetailOpen && pageMachine
                  ? <span data-ph-mask="">{machinesValue.machineNames.get(pageMachine.machineId) ?? pageMachine.machineName}</span>
                  : providersPlace === "computer" && pageMachine
                  ? (
                    <>
                      {(openProvider ? settingsProviderLabel(openProvider) : null) ?? "AI tools"} on{" "}
                      <span data-ph-mask="">{pageMachine.isThisMachine ? "this computer" : machinesValue.machineNames.get(pageMachine.machineId) ?? pageMachine.machineName}</span>
                    </>
                  )
                  : providersPlace === "ade-cloud"
                    ? `${(openProvider ? settingsProviderLabel(openProvider) : null) ?? activeTab.label} on ${BRAND.CLOUD_NAME}`
                    : section === "agents" && openProvider
                      ? (settingsProviderLabel(openProvider) ?? pageTitle)
                      : titlePicker ? `${pageTitle} on` : pageTitle}
              </h1>
              {headerOverride?.badge ? <span className="kit-tag" style={{ marginLeft: 6 }}>{headerOverride.badge}</span> : null}
              {titlePicker ? (
                <span style={{ marginLeft: 4, minWidth: 0, maxWidth: "100%" }} data-ph-mask="">
                  <MachinePicker
                    variant="title"
                    kind={titlePickerKind}
                    machines={machines}
                    selectedId={pageMachine?.machineId ?? THIS_MACHINE_ID}
                    thisMachineName={thisMachineDeviceName}
                    onPick={(machineId) => navigateToTab(section, undefined, machineId)}
                  />
                </span>
              ) : null}
            </div>

            {/* A page's own controls (a scope switch, a check button) sit here. */}
            <div ref={setHeaderSlot} className="ade-settings-page-actions" />
          </div>
          {dynamicSubtitleNode ? (
            <div
              className="ade-settings-page-subtitle"
              title={dynamicSubtitle ?? undefined}
              data-ph-mask=""
            >
              {dynamicSubtitleNode}
            </div>
          ) : pageSubtitle ? (
            <p
              className="ade-settings-page-subtitle"
              title={pageSubtitle}
              data-ph-mask={dynamicSubtitle ? "" : undefined}
            >
              {pageSubtitle}
            </p>
          ) : null}
        </header>

        <SettingsPageHeaderContext.Provider value={setHeaderOverride}>
        <SettingsHeaderSlotContext.Provider value={headerSlot}>
        <SettingsMachinesContext.Provider value={machinesValue}>
        <div style={{ display: "flex", flexDirection: "column", gap: 32 }}>
          {machinePending ? null : pageScope ? (
            // Keyed by machine so nothing one machine loaded can linger into,
            // or be saved onto, the next machine's page.
            <SettingsMachineScopeProvider key={pageScope.machineId} scope={pageScope}>
              <ProvidersPlaceProvider place={providersPlace}>
                <React.Suspense fallback={<div className="h-32 w-full animate-pulse rounded-lg bg-muted/20" />}>
                  <TabContent tab={section} machine={pageScope} standalone={standalone} />
                </React.Suspense>
              </ProvidersPlaceProvider>
            </SettingsMachineScopeProvider>
          ) : (
            <React.Suspense fallback={<div className="h-32 w-full animate-pulse rounded-lg bg-muted/20" />}>
              <TabContent tab={section} machine={null} standalone={standalone} />
            </React.Suspense>
          )}
        </div>
        </SettingsMachinesContext.Provider>
        </SettingsHeaderSlotContext.Provider>
        </SettingsPageHeaderContext.Provider>
        </div>
      </div>
    </div>
  );
}
