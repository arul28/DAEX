import React, { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import type { Icon as PhosphorIcon } from "@phosphor-icons/react";
import {
  ArrowLeft,
  Bell,
  ChartBar,
  ChatCircle,
  ClockCounterClockwise,
  Cloud,
  Desktop,
  DeviceMobile,
  FolderSimple,
  GearSix,
  GitBranch,
  Globe,
  HardDrives,
  Keyboard,
  LinkSimple,
  MagnifyingGlass,
  MapPin,
  Palette,
  Password,
  PuzzlePiece,
  ShareNetwork,
  Sparkle,
  UsersThree,
  Waveform,
  Wrench,
  X,
} from "@phosphor-icons/react";
import { buildDeeplink } from "../../../shared/deeplinks";
import { copyTextToClipboard } from "../../lib/launchPromptClipboard";
import { showToast } from "../app/toast/toastStore";
import { ContextMenu, type ContextMenuEntry } from "../ui/ContextMenu";
import { HelpMenu } from "../onboarding/HelpMenu";
import { projectRouteKey, settingsReturnRoute } from "../app/projectSidebar/settingsReturnRoute";
import { useAppStore } from "../../state/appStore";
import {
  SETTINGS_GROUPS,
  isMachineSettingsTab,
  searchSettingsEntries,
  settingsTabLabel,
  type SettingEntry,
  type SettingsTab,
  type SettingsTabId,
} from "./settingsManifest";
import { SettingsRowIcon, type SettingsTone } from "./primitives/SettingsRows";
import { AccountAvatar } from "../account/AccountAvatar";
import { useGithubAccountApp } from "../../lib/useGithubAccountApp";
import { accountSessionShortLabel, accountSessionState, useAccountStatus } from "../../lib/account";
import { useStreamerMode } from "../../lib/streamerMode";
import { THIS_MACHINE_ID } from "../../../shared/machineIdentity";
import "./settingsSidebar.css";

const TAB_ICONS: Record<SettingsTabId, PhosphorIcon> = {
  general: GearSix,
  "ade-cloud": Cloud,
  "ade-mcp": ShareNetwork,
  stats: ChartBar,
  notifications: Bell,
  appearance: Palette,
  keyboard: Keyboard,
  chat: ChatCircle,
  voice: Waveform,
  agents: Sparkle,
  integrations: PuzzlePiece,
  passwords: Password,
  browser: Globe,
  projects: FolderSimple,
  location: MapPin,
  "lanes-git": GitBranch,
  sharing: UsersThree,
  deleted: ClockCounterClockwise,
  machines: Desktop,
  storage: HardDrives,
  simulators: DeviceMobile,
  apple: DeviceMobile,
  android: DeviceMobile,
  advanced: Wrench,
};

/** Each page's colour, from the tones settings rows already use, so a page is found by shape and colour. */
export const TAB_TONES: Record<SettingsTabId, SettingsTone> = {
  general: "slate",
  "ade-cloud": "blue",
  "ade-mcp": "violet",
  stats: "orange",
  notifications: "red",
  appearance: "pink",
  keyboard: "slate",
  chat: "green",
  voice: "teal",
  agents: "violet",
  integrations: "amber",
  passwords: "amber",
  browser: "teal",
  projects: "blue",
  location: "blue",
  "lanes-git": "green",
  sharing: "teal",
  deleted: "slate",
  machines: "blue",
  storage: "teal",
  simulators: "pink",
  apple: "slate",
  android: "green",
  advanced: "slate",
};

/** Tour targets kept stable across page moves. */
const TOUR_IDS: Partial<Record<SettingsTabId, string>> = {
  agents: "backgroundJobs",
  "lanes-git": "laneTemplates",
};

const MAX_RESULTS = 30;

/** Up and Down move through the rows; from the search box, Down enters them. Shared with Scout Settings' rail. */
export function moveSettingsNavFocus(event: React.KeyboardEvent<HTMLElement>): void {
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
  const stops = [...event.currentTarget.querySelectorAll<HTMLElement>("input, [data-settings-nav-row]")];
  const index = stops.indexOf(document.activeElement as HTMLElement);
  const next = stops[index + (event.key === "ArrowDown" ? 1 : -1)];
  if (index < 0 || !next) return;
  event.preventDefault();
  next.focus();
}

/**
 * The settings sidebar: the way back, a search over every setting, and the
 * pages. Typing swaps the pages for the settings that match.
 */
export function SettingsSidebar({
  tabs,
  activeTab,
  standalone,
  hasProjectSidebar,
  onOpen,
}: {
  tabs: readonly SettingsTab[];
  activeTab: SettingsTabId;
  /** Standalone Settings carries its own Back on the page. */
  standalone: boolean;
  /** The project sidebar's footer already has Help. */
  hasProjectSidebar: boolean;
  /** `machineId: null` opens the page on every computer. */
  onOpen: (tab: SettingsTabId, anchor?: string, machineId?: string | null) => void;
}) {
  const navigate = useNavigate();
  // The same key the project sidebar uses to remember where you were.
  const routeKey = useAppStore((s) => projectRouteKey(s.projectBinding?.key, s.project?.rootPath));
  const [query, setQuery] = useState("");
  const search = useDeferredValue(query).trim();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const navRef = useRef<HTMLElement | null>(null);
  const searching = search.length > 0;
  // A link can open a page whose row is further down the list.
  useEffect(() => {
    navRef.current?.querySelector("[aria-current]")?.scrollIntoView?.({ block: "nearest" });
  }, [activeTab, searching]);
  // `tabs` changes when what this client can reach does (a project opens,
  // DAEX Cloud turns on), so results follow it.
  const results = useMemo(
    () => (search
      ? searchSettingsEntries(search).filter((entry) => tabs.some((tab) => tab.id === entry.tab)).slice(0, MAX_RESULTS)
      : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [search, tabs],
  );
  // Providers and Your computers open on every computer, whichever machine's
  // page is open. A card on a computer's own page opens this computer's.
  const openEntry = (entry: SettingEntry) => onOpen(
    entry.tab,
    entry.anchor,
    entry.onMachinePage ? THIS_MACHINE_ID : entry.tab === "agents" || entry.tab === "machines" ? null : undefined,
  );

  const [pageMenu, setPageMenu] = useState<{ x: number; y: number; tab: SettingsTab } | null>(null);
  const openPageMenu = (event: React.MouseEvent, tab: SettingsTab) => {
    event.preventDefault();
    setPageMenu({ x: event.clientX, y: event.clientY, tab });
  };
  const closePageMenu = useCallback(() => setPageMenu(null), []);

  // A page that opens from another one lights its parent's row.
  const activeRow = tabs.find((tab) => tab.id === activeTab)?.parent ?? activeTab;
  const rows = tabs.filter((tab) => !tab.parent);

  return (
    <div className="ade-settings-nav" onKeyDown={moveSettingsNavFocus}>
      <div className="ade-settings-nav-top">
        {standalone ? null : (
          <button
            type="button"
            className="ade-settings-nav-back"
            title="Back to where you were"
            onClick={() => navigate(settingsReturnRoute(routeKey))}
          >
            <ArrowLeft size={14} />
            Back
          </button>
        )}
        {hasProjectSidebar ? null : <HelpMenu className="ade-settings-nav-help" iconSize={14} />}
      </div>
      <label className="ade-settings-nav-search">
        <MagnifyingGlass size={14} aria-hidden />
        <input
          ref={inputRef}
          type="text"
          value={query}
          placeholder="Search settings"
          aria-label="Search settings"
          spellCheck={false}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape" && query) {
              event.stopPropagation();
              setQuery("");
            }
            if (event.key === "Enter" && results[0]) openEntry(results[0]);
          }}
        />
        {query ? (
          <button type="button" aria-label="Clear search" onClick={() => { setQuery(""); inputRef.current?.focus(); }}>
            <X size={12} />
          </button>
        ) : null}
      </label>

      <nav ref={navRef} aria-label="Settings sections" data-ph-unmask="" className="ade-settings-nav-list">
        {search ? (
          results.length > 0 ? results.map((entry) => (
            <button
              key={entry.id}
              type="button"
              data-settings-nav-row=""
              className="ade-settings-nav-result"
              onClick={() => openEntry(entry)}
            >
              <span>{entry.label}</span>
              <small>{settingsTabLabel(entry.tab)}</small>
            </button>
          )) : <p className="ade-settings-nav-empty">No settings found</p>
        ) : SETTINGS_GROUPS.map((group) => {
          const groupRows = rows.filter((tab) => tab.group === group.id);
          // A group with nothing reachable in it is not drawn (the hosted web
          // client drops whole pages whose writes have nowhere to land).
          if (groupRows.length === 0) return null;
          return (
            <div key={group.id} className="ade-settings-nav-group" role="group" aria-label={group.label ?? undefined}>
              {group.label ? <h2>{group.label}</h2> : null}
              {groupRows.map((tab) => {
                if (tab.id === "general") return <AccountRow key={tab.id} selected={activeRow === tab.id} label={tab.label} onOpen={() => onOpen(tab.id)} onContextMenu={(event) => openPageMenu(event, tab)} />;
                const Icon = TAB_ICONS[tab.id];
                const selected = tab.id === activeRow;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    data-settings-nav-row=""
                    data-tour={`settings.${TOUR_IDS[tab.id] ?? tab.id}`}
                    aria-current={selected ? "page" : undefined}
                    className="ade-settings-nav-row"
                    // Providers and Your computers open on every computer.
                    onClick={() => onOpen(tab.id, undefined, isMachineSettingsTab(tab.id) ? null : undefined)}
                    onContextMenu={(event) => openPageMenu(event, tab)}
                  >
                    <SettingsRowIcon icon={<Icon size={14} weight="bold" />} tone={TAB_TONES[tab.id]} />
                    <span>{tab.label}</span>
                  </button>
                );
              })}
            </div>
          );
        })}
      </nav>
      {pageMenu ? (
        <ContextMenu
          menu={pageMenu}
          entries={settingsPageMenu(pageMenu.tab)}
          onClose={closePageMenu}
          label={pageMenu.tab.label}
          portal
        />
      ) : null}
    </div>
  );
}

function settingsPageMenu(tab: SettingsTab): ContextMenuEntry[] {
  return [{
    kind: "item",
    key: "link",
    label: "Copy link",
    icon: LinkSimple,
    onSelect: () => {
      void copyTextToClipboard(buildDeeplink({ kind: "settings", entryId: tab.id })).then((ok) => {
        showToast(ok ? { tone: "success", title: "Copied link" } : { tone: "error", title: "Couldn't copy link" });
      });
    },
  }];
}

/** The top page's row: the person, by picture and name. */
function AccountRow({ selected, label, onOpen, onContextMenu }: {
  selected: boolean;
  label: string;
  onOpen: () => void;
  onContextMenu: (event: React.MouseEvent) => void;
}) {
  const { status } = useAccountStatus();
  const github = useGithubAccountApp();
  const streamerMode = useStreamerMode();
  const name = !status.signedIn
    ? accountSessionShortLabel(accountSessionState(status))
    : streamerMode ? "Your account" : status.name?.trim() || status.email?.trim() || "Your account";
  return (
    <button
      type="button"
      data-settings-nav-row=""
      data-tour="settings.general"
      aria-current={selected ? "page" : undefined}
      className="ade-settings-nav-row ade-settings-nav-me"
      onClick={onOpen}
      onContextMenu={onContextMenu}
    >
      <AccountAvatar status={status} githubLogin={github.status?.githubLogin ?? null} githubConnected={github.connected} size={28} />
      <span className="ade-settings-nav-me-text">
        <b data-ph-mask="">{name}</b>
        <small>{label}</small>
      </span>
    </button>
  );
}
