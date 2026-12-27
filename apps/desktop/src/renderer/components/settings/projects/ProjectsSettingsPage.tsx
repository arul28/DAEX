import { useEffect, useMemo, useState, useSyncExternalStore, type CSSProperties } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { CaretRight, CircleNotch, Cloud, Folder, GitBranch, GithubLogo, LockSimple, MagnifyingGlass, X } from "@phosphor-icons/react";
import { BRAND } from "../../../../shared/brand";
import { accountRepoScopeKey } from "../../../../shared/accountSettingsScope";
import { sameRepository } from "../../../../shared/repositoryAliases";
import type { RepositoryCopy } from "../../../../shared/repositoryTab";
import { cachedAccountMachinesNow, onAccountMachinesRead } from "../../../lib/account";
import { isWebClientMode } from "../../../lib/webClientMode";
import { ipcErrorMessage } from "../../../lib/format";
import { rendererHostPlatform } from "../../../lib/platform";
import { matchesAllWords, searchWords } from "../../../lib/searchWords";
import type { RepositoryCopySources } from "../../../state/useRepositoryCopies";
import { MiddleTruncatedPath, welcomeDisplayPath, welcomeRelativeTime } from "../../projects/projectPathText";
import { MachineAvatar, PresenceDot, machineFormFactor, machinePlatform } from "../../remoteTargets/MachineIdentity";
import { formatMeasuredBytes } from "../storage/storageView";
import { originUrlForBinding } from "../../lanes/laneMachines";
import { useCurrentProject } from "../../../lib/useCurrentProject";
import { ImportAppsRow } from "../ImportAppsSection";
import { SETTINGS_PROJECT_PARAM, isSettingAvailable, settingsEntryById } from "../settingsManifest";
import { ModernRow, ModernRows, ModernSection, SettingsLead, SettingsMore, SettingsSubPageHeader } from "../primitives";
import { readCopySize, requestRemoveCopy, retryProjectList, useProjectEntries, type ProjectEntry } from "./projectEntries";
import { useProjectMcpSettings } from "../mcp/mcpProjectSettings";
import { ProjectConnections, projectConnectionSummary } from "./ProjectConnections";
import "./projectsSettings.css";

/**
 * Settings › Projects (You): every project on the account, and each one's
 * copies on every computer: where its folder is, which copy is main, when it
 * was last used, the space DAEX keeps for it there, and Remove.
 *
 * The list is the account's (no machine is asked to draw it). A copy's size
 * (its checkout folder, and what DAEX keeps for it) comes from that copy's
 * own machine, which measures it with the project closed. It is read only
 * while its row is open and its machine is online. A DAEX Cloud lane
 * computer is never read, so this page never wakes one. "Last used" is
 * what the machine itself reported (this computer's recents, a connected
 * machine's project list); an offline machine shows when the account last
 * saw the copy.
 */

function msOf(value: string | number | null | undefined): number | null {
  if (typeof value === "number") return Number.isFinite(value) && value > 0 ? value : null;
  const parsed = Date.parse(value ?? "");
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

/** When the copy's machine last opened it, as that machine reports it; else when the account last saw it. */
function lastUsedAt(copy: RepositoryCopy, sources: RepositoryCopySources): number | null {
  if (copy.isThisMachine) {
    const recent = sources.thisMachine?.localProjects.find((entry) => entry.kind !== "remote" && entry.rootPath === copy.rootPath);
    return msOf(recent?.lastOpenedAt) ?? copy.lastSeenAt;
  }
  const connection = copy.online ? sources.connections.find((entry) => entry.target.id === copy.machineId) : undefined;
  const row = connection?.projects?.find((entry) =>
    (copy.checkoutId != null && entry.projectId === copy.checkoutId) || entry.rootPath === copy.rootPath);
  return msOf(row?.lastOpenedAt) ?? copy.lastSeenAt;
}

function relative(ms: number | null): string | null {
  return ms ? welcomeRelativeTime(new Date(ms).toISOString()) : null;
}

/** The copy's computer; this computer by its account name too, when the account has one. */
function machineLabel(copy: RepositoryCopy, machineNames: Readonly<Record<string, string>> | undefined): string {
  if (!copy.isThisMachine) return copy.machineName;
  const named = (copy.machineKey ? machineNames?.[copy.machineKey]?.trim() : null) || copy.machineName.trim();
  return /^this computer$/i.test(named) ? named : `${named} (this computer)`;
}

type SizeState =
  | { kind: "reading" }
  | { kind: "ready"; text: string; title: string }
  | { kind: "outdated" }
  | { kind: "failed"; message: string };

/** "Repo 1.2 GB · DAEX 3.3 GB", or null from a machine whose DAEX is too old to measure a copy. */
async function readCopySizeText(copy: RepositoryCopy): Promise<{ text: string; title: string } | null> {
  const size = await readCopySize(copy);
  if (!size) return null;
  const repo = formatMeasuredBytes(size.repoBytes, size.repoPartial, size.platform);
  const ade = formatMeasuredBytes(size.adeBytes, size.adePartial, size.platform);
  return {
    text: `Repo ${repo} · ${BRAND.NAME} ${ade}`,
    title: `The checkout folder takes ${repo} (without its ${BRAND.NAME} folder). ${BRAND.NAME} keeps ${ade} for this project there: lanes, chats and caches.`,
  };
}

/**
 * The copy's size on its own machine (the checkout folder, and what DAEX
 * keeps for it), read once through the copy's pin when the row opens. That
 * machine keeps the answer a few minutes, so opening the row again does not
 * walk the folder again. Keyed on the pin's key, so a rebuilt pin does not
 * read again.
 */
function CopySize({ copy }: { copy: RepositoryCopy }) {
  const pin = copy.address;
  const pinKey = pin?.key ?? null;
  const [state, setState] = useState<SizeState>({ kind: "reading" });
  useEffect(() => {
    if (!pin) return undefined;
    let cancelled = false;
    setState({ kind: "reading" });
    readCopySizeText(copy).then(
      (size) => {
        if (!cancelled) setState(size ? { kind: "ready", ...size } : { kind: "outdated" });
      },
      (error: unknown) => {
        if (!cancelled) setState({ kind: "failed", message: ipcErrorMessage(error) || "No answer." });
      },
    );
    return () => {
      cancelled = true;
    };
    // The pin's key names the copy; the pin object can be rebuilt with the same key.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pinKey]);
  if (!pin) return null;
  if (state.kind === "reading") {
    return (
      <span className="ade-projects-size" data-state="reading">
        <CircleNotch size={11} className="animate-spin" aria-hidden />
        Measuring…
      </span>
    );
  }
  if (state.kind === "outdated") return <span className="ade-projects-size">Update {BRAND.NAME} on {copy.machineName} to see its size</span>;
  if (state.kind === "failed") return <span className="ade-projects-size" title={state.message}>Size not available</span>;
  return <span className="ade-projects-size" title={state.title}>{state.text}</span>;
}

/** Calibrated project emblem hues that read crisply in both dark and light themes. */
const PROJECT_ACCENT_PALETTE = [
  "#5e81f4",
  "#2bc4b4",
  "#8b7cf6",
  "#e08a49",
  "#3aa8e8",
  "#47c288",
] as const;

function projectAccentColor(key: string): string {
  let hash = 2166136261;
  for (let i = 0; i < key.length; i += 1) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return PROJECT_ACCENT_PALETTE[(hash >>> 0) % PROJECT_ACCENT_PALETTE.length]!;
}

function projectMonogram(name: string): string {
  const parts = name.trim().split(/[-_.\s/]+/).filter(Boolean);
  if (parts.length >= 2) return `${parts[0]![0]}${parts[1]![0]}`.toUpperCase();
  return (parts[0]?.slice(0, 1) || "?").toUpperCase();
}

function copyPlatformHint(
  copy: RepositoryCopy,
  sources: RepositoryCopySources,
  directory: ReturnType<typeof cachedAccountMachinesNow>,
) {
  const connection = sources.connections.find((c) => c.target.id === copy.machineId);
  const directoryEntry = copy.machineKey ? directory?.find((m) => m.machineKey === copy.machineKey) : undefined;
  return machinePlatform(
    copy.isThisMachine ? rendererHostPlatform() : null,
    directoryEntry?.platform,
    connection?.arch,
    copy.machineName,
  );
}

function CopyRow({
  entry,
  copy,
  sources,
  directory,
  webMode,
}: {
  entry: ProjectEntry;
  copy: RepositoryCopy;
  sources: RepositoryCopySources;
  directory: ReturnType<typeof cachedAccountMachinesNow>;
  webMode: boolean;
}) {
  const [measureSize, setMeasureSize] = useState(false);
  const lastUsed = relative(lastUsedAt(copy, sources));
  const seen = relative(copy.lastSeenAt);
  // Only a copy this client can reach is read or removed; DAEX Cloud lane computers are listed, never called.
  const reachable = copy.online && copy.address != null && !copy.isAdeCloud;
  let statusText: string;
  let presence: "online" | "offline" | "error" | null;
  if (copy.isAdeCloud) {
    presence = copy.online ? "online" : null;
    statusText = copy.online
      ? (seen ? `${BRAND.CLOUD_NAME} · ${seen}` : BRAND.CLOUD_NAME)
      : (seen ? `${BRAND.CLOUD_NAME} · Last seen ${seen}` : BRAND.CLOUD_NAME);
  } else if (!copy.online) {
    presence = "offline";
    statusText = seen ? `Offline · ${seen}` : "Offline";
  } else if (!copy.address) {
    presence = "error";
    statusText = "Folder missing";
  } else {
    presence = "online";
    statusText = lastUsed ? `Online · ${lastUsed}` : "Online";
  }
  const removable = reachable && !webMode;
  const platform = copyPlatformHint(copy, sources, directory);
  const formFactor = machineFormFactor({ name: copy.machineName });
  return (
    <div className="ade-projects-copy-row">
      {copy.isAdeCloud ? (
        <span className="ade-projects-cloud-glyph" aria-hidden>
          <Cloud size={17} weight="duotone" />
        </span>
      ) : (
        <span data-ph-mask="" style={{ display: "contents" }}>
          <MachineAvatar
            colorKey={copy.machineKey ?? copy.machineId}
            name={copy.machineName}
            platform={platform}
            formFactor={formFactor}
            size={34}
          />
        </span>
      )}
      <div className="ade-projects-copy-main" data-ph-mask="">
        <div className="ade-projects-copy-title">
          <span className="ade-projects-ellipsis" title={copy.machineName}>{machineLabel(copy, sources.machineNames)}</span>
          {copy.isMain ? <span className="kit-tag" data-tone="accent">Main folder</span> : null}
        </div>
        <div className="ade-projects-copy-sub">
          <code className="ade-projects-path">
            <MiddleTruncatedPath path={welcomeDisplayPath(copy.rootPath)} title={copy.rootPath} />
          </code>
          {reachable && !webMode && measureSize ? <CopySize copy={copy} /> : null}
        </div>
      </div>
      <div className="ade-projects-copy-end">
        <span className="ade-projects-copy-status" data-state={presence ?? "cloud"}>
          {presence ? <PresenceDot state={presence} /> : null}
          <span>{statusText}</span>
        </span>
        {removable ? (
          <div className="ade-projects-copy-actions">
            {!measureSize ? (
              <button
                type="button"
                className="ade-modern-btn"
                data-variant="ghost"
                data-size="sm"
                onClick={() => setMeasureSize(true)}
              >
                Check size
              </button>
            ) : null}
            <button
              type="button"
              className="ade-modern-btn"
              data-size="sm"
              onClick={() => requestRemoveCopy(entry, copy)}
            >
              Remove…
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
}

function ProjectIcon({ entry, size = "md" }: { entry: ProjectEntry; size?: "md" | "lg" }) {
  const accent = projectAccentColor(entry.project.repoKey || entry.project.id);
  const style = { "--project-accent": accent } as CSSProperties;
  if (entry.project.iconDataUrl) {
    return (
      <span className="ade-project-emblem" data-size={size} data-kind="image" data-ph-mask="" style={style} aria-hidden>
        <img src={entry.project.iconDataUrl} width={size === "lg" ? 26 : 22} height={size === "lg" ? 26 : 22} alt="" loading="lazy" />
      </span>
    );
  }
  return (
    <span className="ade-project-emblem" data-size={size} data-kind="monogram" data-ph-mask="" style={style} aria-hidden>
      <span className="ade-project-emblem-letter">{projectMonogram(entry.name)}</span>
    </span>
  );
}

function ProjectDetail({ entry, sources, webMode, settings, onBack, current }: {
  entry: ProjectEntry;
  sources: RepositoryCopySources;
  webMode: boolean;
  settings: ReturnType<typeof useProjectMcpSettings>;
  onBack: () => void;
  current: boolean;
}) {
  const navigate = useNavigate();
  const directory = useSyncExternalStore(onAccountMachinesRead, cachedAccountMachinesNow);
  const latest = relative(Math.max(0, ...entry.copies.map((copy) => lastUsedAt(copy, sources) ?? 0)));
  const { project } = entry;
  const overview = [
    project.storageKind === "github" ? `GitHub · ${entry.repository}` : entry.repository,
    project.defaultBranch, latest ? `Active ${latest}` : null,
  ].filter(Boolean).join(" · ");
  const subtitleNode = (
    <span className="ade-project-meta-strip">
      <span className="ade-project-meta-repo">
        {project.storageKind === "github" ? (
          <GithubLogo size={13} weight="fill" className="ade-project-meta-icon" aria-hidden />
        ) : project.storageKind === "daex" ? (
          <LockSimple size={12} weight="fill" className="ade-project-meta-icon" aria-hidden />
        ) : (
          <Folder size={12} weight="duotone" className="ade-project-meta-icon" aria-hidden />
        )}
        {project.storageKind === "github" && project.owner ? (
          <span className="ade-project-meta-name">
            <span className="ade-project-meta-owner">{project.owner}/</span>
            <span className="ade-project-meta-slug">{project.name}</span>
          </span>
        ) : (
          <span className="ade-project-meta-slug">{entry.repository}</span>
        )}
      </span>
      {project.defaultBranch ? (
        <span className="ade-project-meta-branch">
          <GitBranch size={11} weight="bold" aria-hidden />
          <span>{project.defaultBranch}</span>
        </span>
      ) : null}
      {latest ? <span className="ade-project-meta-active">Active {latest}</span> : null}
    </span>
  );
  return (
    <div className="ade-settings-stack ade-projects-detail-page">
      <SettingsSubPageHeader
        icon={<ProjectIcon entry={entry} size="lg" />}
        iconKey={entry.project.iconDataUrl ?? entry.project.id}
        title={entry.name}
        subtitle={overview || null}
        subtitleNode={subtitleNode}
        backLabel="Back to Your projects"
        onBack={onBack}
        actions={current ? (
          <button type="button" className="ade-modern-btn" onClick={() => navigate("/settings?tab=location")}>
            Project settings
          </button>
        ) : null}
      />
      <ProjectConnections entry={entry} settings={settings} sources={sources} webMode={webMode} />
      <ModernSection
        group="Computers and storage"
        anchor="projects-copies"
        title="Computers and storage"
        actions={entry.copies.length > 0 ? (
          <span className="ade-project-section-count">
            {entry.copies.length} {entry.copies.length === 1 ? "copy" : "copies"}
          </span>
        ) : undefined}
      >
        <ModernRows>
          {entry.copies.length ? entry.copies.map((copy) => (
            <CopyRow
              key={`${copy.machineId}\n${copy.rootPath}`}
              entry={entry}
              copy={copy}
              sources={sources}
              directory={directory}
              webMode={webMode}
            />
          )) : (
            <p className="ade-projects-copies-empty">No folders on your computers yet. Open the project from Home to add one.</p>
          )}
        </ModernRows>
      </ModernSection>
    </div>
  );
}

export function ProjectsSettingsPage() {
  const webMode = isWebClientMode();
  const { binding: openBinding, rootPath: openRootPath, name: openProject } = useCurrentProject();
  const navigate = useNavigate();
  const [query, setQuery] = useState("");
  const location = useLocation();
  const settings = useProjectMcpSettings();
  const { index } = settings;
  const selected = new URLSearchParams(location.search).get(SETTINGS_PROJECT_PARAM);
  const { state: listState, entries, sources, detail } = useProjectEntries(selected);
  const summaries = useMemo(() => {
    if (!entries || !index || detail) return null;
    return new Map(entries.map((entry) => [entry.project.id, projectConnectionSummary(entry, index)]));
  }, [detail, entries, index]);
  const selectProject = (id: string | null) => {
    const search = new URLSearchParams(location.search);
    if (id) search.set(SETTINGS_PROJECT_PARAM, id);
    else search.delete(SETTINGS_PROJECT_PARAM);
    navigate({ pathname: location.pathname, search: `?${search.toString()}` }, { replace: !id });
  };

  const words = searchWords(query);
  const shown = words.length === 0 ? entries ?? [] : (entries ?? []).filter((entry) => matchesAllWords(entry.text, words));

  const computerCount = useMemo(() => {
    if (!entries) return 0;
    const ids = new Set<string>();
    for (const entry of entries) {
      for (const copy of entry.copies) {
        if (!copy.isAdeCloud) ids.add(copy.machineId);
      }
    }
    return ids.size;
  }, [entries]);

  const canOpenLocation = Boolean(openProject && isSettingAvailable(settingsEntryById("location.project-name")!));
  const hasListSection = entries != null && entries.length > 0;

  const openProjectInList = useMemo(() => {
    if (!entries || !openProject) return null;
    const openRepoKey = accountRepoScopeKey(originUrlForBinding(openBinding));
    const projects = entries.map((entry) => entry.project);
    return entries.find((entry) => {
      if (openRepoKey && sameRepository(entry.project.repoKey, openRepoKey, projects)) return true;
      return entry.copies.some((copy) => {
        if (openBinding?.kind === "remote") {
          return copy.address?.kind === "remote" && copy.address.key === openBinding.key;
        }
        return Boolean(openRootPath && copy.isThisMachine && copy.rootPath === openRootPath);
      });
    });
  }, [entries, openBinding, openProject, openRootPath]);

  if (detail) {
    return <ProjectDetail key={JSON.stringify([settings.owner, detail.project.id, detail.project.repoKey])} entry={detail} sources={sources} webMode={webMode} settings={settings}
      current={canOpenLocation && openProjectInList?.project.id === detail.project.id} onBack={() => selectProject(null)} />;
  }

  if (selected && (listState === "reading" || listState === "ready")) {
    return (
      <div className="ade-settings-stack">
        <SettingsSubPageHeader title="Project" backLabel="Back to Your projects" onBack={() => selectProject(null)} />
        <p role="status">{listState === "reading" ? "Loading project…" : "This project is no longer in your account."}</p>
      </div>
    );
  }

  let leadFact: string;
  let leadSub: string | undefined;
  if (listState === "signed_out") {
    leadFact = "Sign in to see your projects";
    leadSub = "Your projects and their copies on each computer follow your account.";
  } else if (listState === "failed") {
    leadFact = "Couldn't read your projects";
    leadSub = openProject ? `Open now: ${openProject}.` : `${BRAND.NAME} couldn't reach your project list.`;
  } else if (!entries) {
    leadFact = "Reading your projects…";
    leadSub = openProject ? `Open now: ${openProject}.` : undefined;
  } else if (entries.length === 0) {
    leadFact = "No projects yet";
    leadSub = openProject
      ? `Open now: ${openProject} (not synced to your account). Add a project from Home to start working in lanes.`
      : "Add a project from Home to start working in lanes.";
  } else {
    leadFact = `${entries.length} ${entries.length === 1 ? "project" : "projects"}`;
    leadSub = [
      computerCount > 0 ? `Across ${computerCount} ${computerCount === 1 ? "computer" : "computers"}.` : null,
      openProject
        ? openProjectInList
          ? `Open now: ${openProject}.`
          : `Open now: ${openProject} (not synced to your account).`
        : null,
    ].filter(Boolean).join(" ") || undefined;
  }

  const leadAction = (canOpenLocation || listState === "failed") ? (
    <>
      {listState === "failed" ? (
        <button type="button" className="ade-modern-btn" onClick={retryProjectList}>
          Try again
        </button>
      ) : null}
      {canOpenLocation ? (
        <button type="button" className="ade-modern-btn" onClick={() => navigate("/settings?tab=location")} title={`Open ${openProject} settings`}>
          <span className="ade-projects-ellipsis">Open {openProject} settings</span>
        </button>
      ) : null}
    </>
  ) : undefined;

  return (
    <div className="ade-settings-stack" id="projects-connections" data-settings-anchor="projects-connections">
      <div
        className="ade-projects-lead"
        id={!hasListSection ? "projects-list" : undefined}
        data-settings-anchor={!hasListSection ? "projects-list" : undefined}
      >
        <SettingsLead tone="blue" fact={leadFact} sub={leadSub} action={leadAction} />
      </div>

      {hasListSection ? (
        <section
          id="projects-list"
          data-settings-anchor="projects-list"
          data-settings-group="Projects"
          className="ade-projects-page"
        >
          {entries && entries.length > 0 ? (
            <>
              <div className="ade-projects-search">
                <MagnifyingGlass size={13} className="ade-projects-search-icon" aria-hidden />
                <input
                  className="ade-modern-field"
                  type="text"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Escape" && query) {
                      event.stopPropagation();
                      setQuery("");
                    }
                  }}
                  placeholder="Search by name, repository, folder or computer"
                  aria-label="Search projects"
                  spellCheck={false}
                />
                {query.length > 0 ? (
                  <button
                    type="button"
                    className="ade-projects-search-clear"
                    aria-label="Clear search"
                    onClick={() => setQuery("")}
                  >
                    <X size={12} weight="bold" aria-hidden />
                  </button>
                ) : null}
              </div>
              {shown.length === 0 ? (
                <ModernRows>
                  <ModernRow
                    title={`Nothing matches “${query.trim()}”.`}
                    control={(
                      <button type="button" className="ade-modern-btn" data-variant="ghost" data-size="sm" onClick={() => setQuery("")}>
                        Clear search
                      </button>
                    )}
                  />
                </ModernRows>
              ) : (
                <ModernRows>
                  {shown.map((entry) => {
                    const summary = summaries?.get(entry.project.id);
                    const computers = new Set(entry.copies.map((copy) => copy.isAdeCloud ? "cloud" : copy.machineId)).size;
                    return (
                      <div className="ade-projects-row" key={entry.project.id}>
                        <button className="ade-projects-row-head" type="button" onClick={() => selectProject(entry.project.id)}>
                          <ProjectIcon entry={entry} />
                          <span className="ade-projects-row-text" data-ph-mask="">
                            <span className="ade-projects-row-name">{entry.name}</span>
                            <span className="ade-projects-row-repo">{entry.repository}</span>
                          </span>
                          <span className="ade-projects-row-count">{computers} {computers === 1 ? "computer" : "computers"}</span>
                          {summary ? (
                            <span className="ade-projects-row-summary">
                              <span>{summary.count} {summary.count === 1 ? "connection" : "connections"}</span>
                              <span className="ade-project-mcp-detail">{summary.label}</span>
                            </span>
                          ) : null}
                          <CaretRight size={12} weight="bold" className="ade-projects-caret" aria-hidden />
                        </button>
                      </div>
                    );
                  })}
                </ModernRows>
              )}
            </>
          ) : null}
        </section>
      ) : null}

      {isSettingAvailable(settingsEntryById("advanced.import-apps")!) ? (
        <SettingsMore>
          <ImportAppsRow />
        </SettingsMore>
      ) : null}
    </div>
  );
}
