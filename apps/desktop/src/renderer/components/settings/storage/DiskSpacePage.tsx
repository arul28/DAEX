import React from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { ArrowClockwise, Broom, CaretDown } from "@phosphor-icons/react";
import { BRAND } from "../../../../shared/brand";
import { pluralCount } from "../../../../shared/formatting";
import { resolveLaneCleanupPolicy } from "../../../../shared/laneCleanup";
import type { StorageCategoryId, StorageItem, StorageVolumeRootKind } from "../../../../shared/types/storage";
import { relativeWhen } from "../../../lib/format";
import { isMacRuntimeTarget } from "../../../lib/platform";
import { useCurrentProject } from "../../../lib/useCurrentProject";
import { Banner } from "../../ui/notice";
import { AndroidRecordingsWarning } from "../AndroidRecordingsWarning";
import { AppleRecordingsWarning } from "../AppleRecordingsWarning";
import { devToolsSizes, useDevToolsStorage, type DevToolsPartSize } from "../devices/useDevToolsStorage";
import { HealthCleanupHistory, HealthCleanupRules } from "../health/HealthCleanups";
import { useHealthData, type HealthData } from "../health/useHealthData";
import { useSettingsMachines } from "../machines/settingsMachinesContext";
import { SettingsLead, SettingsMore, SettingsMoreRow, SettingsSegmented } from "../primitives";
import { requestRemoveCopy, retryProjectList } from "../projects/projectEntries";
import { decodeSettingsHash } from "../settingsHash";
import { useSettingsMachineScope } from "../SettingsMachineScope";
import { resolveSettingsHash, settingsRouteFor } from "../settingsManifest";
import { SpaceFolder } from "./SpaceFolder";
import {
  ActiveLaneDetails,
  BackupDetails,
  CacheDetails,
  ClearableLaneDetails,
  DatabaseDetails,
  HistoryDetails,
  ItemRow,
  ProofDetails,
  ProviderHistoryDetails,
} from "./storageDetails";
import { formatShare, freeSpaceLevel, groupLaneItems, journalEntries } from "./storageView";
import { useProjectSpace, type ProjectSpace } from "./useProjectSpace";
import { useStorageActions } from "./useStorageActions";
import { StoragePlatformContext, useStorageBytes } from "./useStorageBytes";
import "../machineSettings.css";
import "../health/health.css";
import "../lanes/lanes.css";
import "./diskSpace.css";

type Scope = "project" | "projects" | "computer";

const SCOPES = [
  { value: "project", label: "This project" },
  { value: "projects", label: "All projects" },
  { value: "computer", label: "Whole computer" },
] as const satisfies ReadonlyArray<{ value: Scope; label: string }>;

/** One line of the list, and its sheet in the folder. */
type SpaceRow = {
  key: string;
  label: string;
  hue: string;
  /** For the order and the sums; null until it is known. */
  bytes: number | null;
  /** As it prints: a size, "Measuring…" or "Couldn't measure". */
  size: string;
  /** Under the name in the top, when the line is open. */
  about: string;
  action?: React.ReactNode;
  details?: React.ReactNode;
};

type SpaceView = {
  fact: React.ReactNode;
  sub: React.ReactNode;
  action?: React.ReactNode;
  rows: SpaceRow[];
  /** The card a link to these lines scrolls to. */
  anchor?: string;
  /** Lines drawn before "Show N more". */
  max?: number;
  after?: React.ReactNode;
  empty?: string;
};

const HUE = {
  lanes: "#4aa8e0",
  clearable: "#e0a44a",
  chats: "#8b7bf0",
  proof: "#d071b8",
  caches: "#43b3a0",
  database: "#8a8f9c",
} as const;
const HUES = Object.values(HUE);

/** A link to a setting that lives in one of the lines. */
const LINKED_ROWS: Readonly<Record<string, { scope: Scope; row: string | null }>> = {
  "storage.usage": { scope: "project", row: null },
  "storage.chat-history": { scope: "project", row: "chats" },
  "storage.deleted-lane-chats": { scope: "project", row: "chats" },
  "storage.provider-history": { scope: "computer", row: "history" },
  "storage.dev-tools": { scope: "computer", row: null },
};

/**
 * Settings › Disk space: what takes room, for this project, every project or
 * the whole computer, and the way to clear each part. Every read and removal
 * goes to the computer the page shows (`useSettingsMachineScope().pin`).
 */
export function DiskSpacePage() {
  const { pin, isThisMachine } = useSettingsMachineScope();
  const data = useHealthData(pin, isThisMachine, { storage: true });
  return (
    // Sizes print in the units of the machine measured.
    <StoragePlatformContext.Provider value={data.storage.snapshot?.platform}>
      <DiskSpaceBody data={data} />
    </StoragePlatformContext.Provider>
  );
}

function DiskSpaceBody({ data }: { data: HealthData }) {
  const navigate = useNavigate();
  const { hash, key: visit } = useLocation();
  const linkedId = hash ? resolveSettingsHash(decodeSettingsHash(hash))?.id : undefined;
  const linked = linkedId ? LINKED_ROWS[linkedId] : undefined;
  const [scope, setScope] = React.useState<Scope>(linked?.scope ?? "project");
  const [open, setOpen] = React.useState<string | null>(linked?.row ?? null);
  // `visit`: the same link again opens a line the person closed.
  React.useEffect(() => {
    if (!linked) return;
    setScope(linked.scope);
    setOpen(linked.row);
  }, [linked, visit]);

  const { snapshot, loading, error } = data.storage;
  const { platform } = useStorageBytes();
  const { isThisMachine, machineId, pin } = useSettingsMachineScope();
  const actions = useStorageActions(data, pin);
  const project = useProjectView(data, actions, () => navigate(settingsRouteFor("lanes-git.lanes")));
  const space = useProjectSpace(machineId, isThisMachine, scope !== "project");
  const projects = useProjectsView(space);
  const computer = useComputerView(data, actions, space, platform, scope === "computer", () => {
    setScope("projects");
    setOpen(null);
  });
  const view = scope === "project" ? project : scope === "projects" ? projects : computer;

  const runs = React.useMemo(() => journalEntries(snapshot?.extras, 30), [snapshot]);
  const level = snapshot ? freeSpaceLevel(snapshot.volume.freeBytes, snapshot.volume.totalBytes) : undefined;
  const paused = data.storage.pressureState === "critical" || data.storage.pressureState === "exhausted";

  return (
    <div className="ade-settings-stack" id="storage" data-settings-anchor="storage">
      <div className="ade-sp">
        <SettingsSegmented
          value={scope}
          options={SCOPES}
          ariaLabel="What to look at"
          onChange={(next) => {
            setScope(next);
            setOpen(null);
          }}
        />
        {error && !snapshot ? (
          <Banner
            layout="inline"
            model={{
              id: "health-storage-error",
              tone: "error",
              title: `${BRAND.NAME} couldn't measure the disk`,
              actions: [{ label: "Try again", onClick: () => void data.loadStorage({ force: true }) }],
              detail: error,
              report: { surface: "health_storage", technicalDetail: error },
            }}
          />
        ) : (
          <>
            {paused || level === "crit" ? (
              <Banner
                layout="inline"
                model={{
                  id: "disk-space-low",
                  tone: "warning",
                  title: "This drive is almost full",
                  detail: paused ? `${BRAND.NAME} pauses heavy work until there is more room.` : undefined,
                }}
              />
            ) : null}
            <SpaceTop view={view} waiting={!snapshot && loading} open={open} onOpen={setOpen} />
          </>
        )}
      </div>
      {view?.after}
      <SettingsMore>
        <SettingsMoreRow
          title="Clean up by itself"
          value={rulesWord(data)}
          entryIds={["storage.lane-rules", "storage.archived-lanes", "storage.lane-build-output"]}
        >
          <HealthCleanupRules data={data} onOpenArchive={() => navigate(settingsRouteFor("archive.items"))} />
        </SettingsMoreRow>
        <SettingsMoreRow
          title="Past cleanups"
          value={!snapshot ? "" : runs.length === 0 ? "None yet" : `${runs.length}, last ${relativeWhen(runs[0]!.finishedAt || runs[0]!.startedAt)}`}
          entryIds={["storage.cleanups"]}
        >
          <HealthCleanupHistory data={data} />
        </SettingsMoreRow>
      </SettingsMore>
      {actions.dialogs}
    </div>
  );
}

/** The rules in a few words, for their closed line. Empty until they are read. */
function rulesWord(data: HealthData): string {
  if (!data.storage.policyReady) return "";
  const own = Object.fromEntries(Object.entries(data.storage.policy).filter(([, value]) => value != null));
  const policy = resolveLaneCleanupPolicy({ ...data.storage.effectivePolicy, ...own });
  if (policy.archiveIdleAfterDays > 0) return `Archives unused lanes after ${pluralCount(policy.archiveIdleAfterDays, "day", "days")}`;
  if (policy.cleanBuildOutputAfterDays > 0) return `Removes build output after ${pluralCount(policy.cleanBuildOutputAfterDays, "day", "days")}`;
  return policy.freeUpSpaceAfterDays > 0 || policy.deleteArchivedAfterDays > 0 ? "On" : "Off";
}

/** The folder, the fact beside it, and the lines. An open line lifts its sheet and takes over the fact. */
function SpaceTop({ view, waiting, open, onOpen }: {
  view: SpaceView | null;
  waiting: boolean;
  open: string | null;
  onOpen: (key: string | null) => void;
}) {
  const [showAll, setShowAll] = React.useState(false);
  const rows = view?.rows ?? [];
  const max = view?.max ?? rows.length;
  // A line someone opened stays on the page when its size moves it down.
  const shown = showAll || rows.length <= max + 1 ? rows : rows.filter((row, index) => index < max || row.key === open);
  const selected = rows.find((row) => row.key === open) ?? null;
  const toggle = (key: string) => onOpen(key === open ? null : key);
  return (
    <>
      <SettingsLead
        beside
        tone="accent"
        art={<SpaceFolder sheets={rows} selected={open} onSelect={toggle} />}
        fact={waiting || !view ? "Measuring…" : selected ? `${selected.label}: ${selected.size}` : view.fact}
        sub={waiting || !view ? `${BRAND.NAME} adds up what is on this drive.` : selected ? selected.about : view.sub}
        action={waiting || !view ? undefined : selected ? selected.action : view.action}
      />
      {rows.length > 0 ? (
        <div className="ade-modern-rows" id={view?.anchor} data-settings-anchor={view?.anchor}>
          {shown.map((row) => (
            <div key={row.key} className="ade-more-row" data-open={row.key === open ? "true" : undefined}>
              <button type="button" className="ade-more-head" aria-expanded={row.key === open} onClick={() => toggle(row.key)}>
                <i className="ade-sp-swatch" style={{ background: row.hue }} aria-hidden />
                <span className="ade-more-name">{row.label}</span>
                <span className="ade-more-value ade-sp-size">{row.size}</span>
                <CaretDown size={12} weight="bold" className="ade-more-caret" aria-hidden />
              </button>
              {row.key === open && row.details ? <div className="ade-more-body">{row.details}</div> : null}
            </div>
          ))}
          {shown.length < rows.length ? (
            <button type="button" className="ade-sp-all" onClick={() => setShowAll(true)}>Show {rows.length - shown.length} more</button>
          ) : null}
        </div>
      ) : view?.empty && !waiting ? <p className="ade-modern-muted">{view.empty}</p> : null}
    </>
  );
}

type Actions = ReturnType<typeof useStorageActions>;

function CheckAgain({ busy, label = "Check again", onClick }: { busy: boolean; label?: string; onClick: () => void }) {
  return (
    <button type="button" className="ade-modern-btn" data-variant="ghost" disabled={busy} onClick={onClick}>
      <ArrowClockwise size={13} className={busy ? "animate-spin" : undefined} />
      {label}
    </button>
  );
}

/** Everything DAEX keeps for the open project. */
function useProjectView(data: HealthData, actions: Actions, openLanes: () => void): SpaceView | null {
  const { bytes, measured } = useStorageBytes();
  const { pin } = useSettingsMachineScope();
  const { name } = useCurrentProject();
  const { snapshot, laneIdByKey, archivedAtByKey, refreshing } = data.storage;
  if (!snapshot) return null;
  const { categories, laneSizing } = snapshot;
  const find = (id: StorageCategoryId) => categories.find((category) => category.id === id);
  const lanes = find("lanes_worktrees");
  const history = find("chats_history");
  const database = find("database");
  const backups = find("recovery_backups");
  const total = snapshot.totalAdeBytes;
  const projectName = name?.trim() || "this project";

  const groups = groupLaneItems(lanes?.items ?? []);
  // A freed-up lane has no folder left: it is in Deleted & Archived, not on the disk.
  const archived = groups.archived.filter((item) => item.bytes > 0 || item.partial || item.reclaimState === "failed");
  const clearable = [...archived, ...groups.orphaned];
  const clearableBytes = clearable.reduce((sum, item) => sum + item.bytes, 0);
  const hiddenLanes = Math.max(0, (lanes?.itemCount ?? 0) - (lanes?.items.length ?? 0));
  const partial = (items: readonly StorageItem[]) => items.some((item) => item.partial);
  const row = (input: Omit<SpaceRow, "size" | "about" | "bytes"> & { bytes: number; partial?: boolean; about?: string }): SpaceRow => ({
    ...input,
    size: measured(input.bytes, input.partial),
    about: input.about ?? `${formatShare(input.bytes, total)} of what ${BRAND.NAME} keeps for ${projectName}`,
  });

  const cacheBytes = (find("caches")?.bytes ?? 0) + (find("build_release")?.bytes ?? 0);
  const proof = find("proof_attachments");
  const clearLabel = actions.plan && actions.plan.estimatedBytes > 0
    ? `Clear ${actions.plan.partial ? "at least " : ""}${bytes(actions.plan.estimatedBytes)}`
    : "Clear safely";
  const clear = actions.canClear ? (
    <button
      type="button"
      className="ade-modern-btn"
      data-tone="primary"
      title={`Removes files ${BRAND.NAME} can make again. It shows the list first.`}
      onClick={actions.openClear}
    >
      <Broom size={13} />
      {clearLabel}
    </button>
  ) : null;

  const rows: SpaceRow[] = [
    ...(lanes && lanes.bytes - clearableBytes > 0 || groups.active.length > 0 ? [row({
      key: "lanes",
      label: "Lanes in use",
      hue: HUE.lanes,
      bytes: Math.max(0, (lanes?.bytes ?? 0) - clearableBytes),
      partial: partial(groups.active),
      action: <button type="button" className="ade-modern-btn" onClick={openLanes}>Open your lanes</button>,
      details: <ActiveLaneDetails items={groups.active} hidden={hiddenLanes} />,
    })] : []),
    ...(clearable.length > 0 ? [row({
      key: "clearable",
      label: "Lanes you can clear",
      hue: HUE.clearable,
      bytes: clearableBytes,
      partial: partial(clearable),
      details: (
        <ClearableLaneDetails
          archived={archived}
          orphaned={groups.orphaned}
          laneIdByKey={laneIdByKey}
          archivedAtByKey={archivedAtByKey}
          onRequestCleanup={actions.request}
          onReclaim={actions.freeUpLane}
        />
      ),
    })] : []),
    row({
      key: "chats",
      label: "Chats and terminals",
      hue: HUE.chats,
      bytes: history?.bytes ?? 0,
      partial: history?.partial,
      action: actions.compress && (history?.compressibleBytes ?? 0) > 0 ? (
        <button type="button" className="ade-modern-btn" disabled={actions.compressing} onClick={() => void actions.compress?.()}>
          {actions.compressing ? "Compressing…" : `Compress ${bytes(history!.compressibleBytes!)}`}
        </button>
      ) : undefined,
      details: (
        <HistoryDetails
          category={history}
          compressing={actions.compressing}
          onCompress={actions.compress ? () => void actions.compress?.() : null}
          laneIdByKey={laneIdByKey}
          onRequestCleanup={actions.request}
        />
      ),
    }),
    ...(proof && (proof.bytes > 0 || proof.partial) ? [row({
      key: "proof",
      label: "Proof and attachments",
      hue: HUE.proof,
      bytes: proof.bytes,
      partial: proof.partial,
      details: (
        <ProofDetails categories={categories} laneIdByKey={laneIdByKey} onRequestCleanup={actions.request}>
          {/* Pinned reads, so both are right for whichever machine this page shows. */}
          <AppleRecordingsWarning projectRoot={snapshot.projectRoot} pin={pin} />
          <AndroidRecordingsWarning pin={pin} />
        </ProofDetails>
      ),
    })] : []),
    ...(cacheBytes > 0 ? [row({
      key: "caches",
      label: "Caches and build files",
      hue: HUE.caches,
      bytes: cacheBytes,
      partial: find("caches")?.partial || find("build_release")?.partial,
      action: clear,
      details: <CacheDetails categories={categories} laneIdByKey={laneIdByKey} onRequestCleanup={actions.request} />,
    })] : []),
    ...(database ? [row({
      key: "database",
      label: backups && backups.bytes > 0 ? "Database and backups" : "Database",
      hue: HUE.database,
      bytes: database.bytes + (backups?.bytes ?? 0),
      partial: database.partial,
      details: (
        <>
          <DatabaseDetails category={database} snapshot={snapshot} />
          <BackupDetails items={backups?.items ?? []} onRequestCleanup={actions.request} />
        </>
      ),
    })] : []),
  ];

  const measuring = Boolean(laneSizing?.running);
  return {
    fact: `${measured(total, snapshot.truncated)} for ${projectName}`,
    sub: [
      snapshot.volume.totalBytes > 0 ? `${bytes(snapshot.volume.freeBytes)} of ${bytes(snapshot.volume.totalBytes)} free on this drive.` : null,
      measuring && laneSizing && laneSizing.total > 0
        ? `Measuring lane ${Math.min(laneSizing.done + 1, laneSizing.total)} of ${laneSizing.total}…`
        : snapshot.truncated
          ? "≥ means at least that much: some folders are too big for one pass."
          : `Measured ${relativeWhen(snapshot.generatedAt)}.`,
    ].filter(Boolean).join(" "),
    action: (
      <>
        {clear}
        {/* Also measures lane folders in full, in the background. */}
        <CheckAgain busy={refreshing || measuring} onClick={() => void data.loadStorage({ force: true, measureLanes: true })} />
      </>
    ),
    rows,
  };
}

/** Every project folder on this computer. */
function useProjectsView(space: ReturnType<typeof useProjectSpace>): SpaceView | null {
  const { measured } = useStorageBytes();
  const { isThisMachine, machineName } = useSettingsMachineScope();
  const { projects, waiting, listState } = space;
  const where = isThisMachine ? "this computer" : machineName;
  if (listState === "signed_out") return { fact: "Sign in to see every project", sub: "The list of your projects is on your account.", rows: [] };
  if (listState === "failed") {
    return {
      fact: "Couldn't read your projects",
      sub: "The list of your projects is on your account.",
      action: <CheckAgain busy={false} label="Try again" onClick={retryProjectList} />,
      rows: [],
    };
  }
  if (!projects) return null;
  const total = projects.reduce((sum, project) => sum + projectBytes(project), 0);
  return {
    fact: projects.length === 0 ? "No project folders" : `${measured(total, waiting > 0 || projects.some(projectPartial))} in ${pluralCount(projects.length, "project", "projects")}`,
    sub: waiting > 0 ? `Measured ${projects.length - waiting} of ${projects.length} on ${where}…` : `Each project's folder, with its lanes and chats, on ${where}.`,
    action: projects.length > 0 ? <CheckAgain busy={waiting > 0} label={waiting > 0 ? "Measuring" : "Measure again"} onClick={space.refresh} /> : undefined,
    max: 8,
    rows: projects.map((project, index): SpaceRow => {
      const { state, copy, entry } = project;
      const ready = state.kind === "ready" ? state.size : null;
      return {
        key: project.key,
        label: entry.name,
        hue: HUES[index % HUES.length]!,
        bytes: ready ? projectBytes(project) : null,
        size: ready ? measured(projectBytes(project), projectPartial(project))
          : state.kind === "waiting" ? "Measuring…"
            : state.kind === "outdated" ? `Needs a newer ${BRAND.NAME}` : "Couldn't measure",
        about: ready
          ? `${measured(ready.repoBytes, ready.repoPartial)} in its folder, ${measured(ready.adeBytes, ready.adePartial)} in lanes and chats`
          : state.kind === "failed" ? state.message : `On ${where}`,
        details: (
          <div className="ade-st-items">
            <ItemRow
              label="Folder"
              size={ready ? measured(ready.repoBytes, ready.repoPartial) : ""}
              path={copy.rootPath}
              action={<button type="button" className="ade-modern-btn" data-size="sm" onClick={() => requestRemoveCopy(entry, copy)}>Remove…</button>}
            />
            {ready ? <ItemRow label="Lanes, chats and caches" size={measured(ready.adeBytes, ready.adePartial)} /> : null}
          </div>
        ),
      };
    }),
  };
}

function projectBytes({ state }: ProjectSpace): number {
  return state.kind === "ready" ? state.size.repoBytes + state.size.adeBytes : 0;
}
function projectPartial({ state }: ProjectSpace): boolean {
  return state.kind !== "ready" || state.size.repoPartial || state.size.adePartial;
}

const VOLUME_ROOT_LABEL: Record<StorageVolumeRootKind, string> = {
  project: "This project and its lanes",
  ade_home: `${BRAND.NAME}'s own folder`,
  temp: "Temporary files",
};

/** The drive as a whole: DAEX's projects, developer tools, and the rest. */
function useComputerView(
  data: HealthData,
  actions: Actions,
  space: ReturnType<typeof useProjectSpace>,
  platform: string | null | undefined,
  active: boolean,
  openProjects: () => void,
): SpaceView | null {
  const { bytes, measured } = useStorageBytes();
  const scope = useSettingsMachineScope();
  const { openMachine } = useSettingsMachines();
  // The snapshot names the measured machine's OS; an older brain does not, and then only this computer's own is known.
  const mac = platform ? platform === "darwin" : scope.isThisMachine && isMacRuntimeTarget();
  const tools = useDevToolsStorage({ pin: scope.pin, apple: active && mac, android: active, measure: active });
  const sizes = devToolsSizes(tools, active);
  const { snapshot, refreshing } = data.storage;
  if (!snapshot || !active) return null;
  const { volume } = snapshot;
  const volumes = snapshot.volumes ?? [];
  const where = scope.isThisMachine ? "this computer" : scope.machineName;

  const tool = (key: string, label: string, hue: string, count: number | null, noun: [string, string], part: DevToolsPartSize, page: "apple" | "android"): SpaceRow => ({
    key,
    label,
    hue,
    bytes: part.bytes,
    size: part.state === "ready" ? bytes(part.bytes ?? 0) : part.state === "failed" ? "Couldn't measure" : "Measuring…",
    about: count == null ? `On ${where}` : `${pluralCount(count, noun[0], noun[1])} on ${where}`,
    action: <button type="button" className="ade-modern-btn" onClick={() => openMachine(scope.machineId, page)}>Pick what to delete</button>,
  });
  const providers = snapshot.extras?.providerHistory ?? [];
  const copies = snapshot.extras?.deletedLaneProviderCopies ?? null;
  const projectsBytes = space.projects?.reduce((sum, project) => sum + projectBytes(project), 0) ?? null;
  const projectsPartial = space.projects == null || space.projects.some(projectPartial);
  const projectsSize = space.listState === "signed_out" ? "Sign in to see"
    : space.listState === "failed" ? "Couldn't measure"
      : projectsBytes == null || space.waiting > 0 ? "Measuring…" : measured(projectsBytes, projectsPartial);
  const known: SpaceRow[] = [
    {
      key: "projects",
      label: `${BRAND.NAME} projects`,
      hue: HUE.lanes,
      bytes: projectsBytes,
      size: projectsSize,
      about: space.projects ? `${pluralCount(space.projects.length, "project", "projects")} on ${where}` : `On ${where}`,
      action: <button type="button" className="ade-modern-btn" onClick={openProjects}>Show each project</button>,
    },
    ...(mac ? [
      tool("xcode", "Xcode build data", HUE.clearable, tools.buildData.data?.entries.length ?? null, ["folder", "folders"], sizes.buildData, "apple"),
      tool("simulators", "iOS simulators", HUE.proof, tools.simulators.data?.length ?? null, ["simulator", "simulators"], sizes.simulators, "apple"),
      tool("runtimes", "Simulator runtimes", HUE.caches, tools.runtimes.data ? tools.runtimes.data.runtimes.length + (tools.runtimes.data.leftovers?.length ?? 0) : null, ["runtime", "runtimes"], sizes.runtimes, "apple"),
    ] : []),
    tool("emulators", "Android emulators", "#6fae5b", tools.emulators.data?.length ?? null, ["emulator", "emulators"], sizes.emulators, "android"),
    ...(providers.length > 0 || copies ? [{
      key: "history",
      label: "History of your AI tools",
      hue: HUE.chats,
      bytes: providers.reduce((sum, entry) => sum + entry.bytes, 0),
      size: measured(providers.reduce((sum, entry) => sum + entry.bytes, 0), providers.some((entry) => entry.partial)),
      about: `What ${providers.map((entry) => entry.label).slice(0, 3).join(", ") || "they"} keep of every session`,
      details: <ProviderHistoryDetails entries={providers} copies={copies} onRequestCleanup={actions.request} />,
    }] : []),
  // Nothing installed is not a line.
  ].filter((row) => row.bytes !== 0);

  // Only honest with one drive and every part measured: a size on another drive is not part of this one.
  const settled = known.every((row) => row.bytes != null) && space.waiting === 0 && !projectsPartial;
  const used = volume.totalBytes - volume.freeBytes;
  const rest = used - known.reduce((sum, row) => sum + (row.bytes ?? 0), 0);
  const rows = settled && volumes.length <= 1 && volume.totalBytes > 0 && rest > 0 ? [...known, {
    key: "rest",
    label: "Everything else",
    hue: HUE.database,
    bytes: rest,
    size: bytes(rest),
    about: `Apps, files and the system. ${BRAND.NAME} does not look inside.`,
  }] : known;
  const purgeable = volume.purgeableBytes ?? 0;
  const measuring = known.some((row) => row.size === "Measuring…");
  return {
    fact: `${bytes(volume.freeBytes)} free`,
    sub: [
      volume.totalBytes > 0 ? `of ${bytes(volume.totalBytes)} on ${volumes.length > 1 ? "the project's drive" : where}.` : null,
      purgeable > 0 ? `About ${bytes(purgeable)} of it is space macOS clears when it needs to.` : null,
    ].filter(Boolean).join(" "),
    action: (
      <CheckAgain
        busy={refreshing || measuring}
        label={measuring ? "Measuring" : "Measure again"}
        onClick={() => {
          void data.loadStorage({ force: true, silent: true });
          tools.refresh();
          space.refresh();
        }}
      />
    ),
    rows,
    anchor: "storage-dev-tools",
    after: volumes.length > 1 ? (
      <section className="ade-ap-section" aria-label="Drives">
        <header className="ade-ap-head"><h2>Drives</h2></header>
        <div className="ade-st-items">
          {volumes.map((entry) => (
            <ItemRow
              key={entry.roots.map((root) => root.path).join("|")}
              label={entry.roots.map((root) => VOLUME_ROOT_LABEL[root.kind]).join(", ")}
              size={entry.totalBytes > 0 ? `${bytes(entry.freeBytes)} free of ${bytes(entry.totalBytes)}` : `${bytes(entry.freeBytes)} free`}
              path={entry.roots.map((root) => root.path).join(" · ")}
            />
          ))}
        </div>
      </section>
    ) : undefined,
  };
}
