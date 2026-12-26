import React from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { ArrowClockwise, CheckCircle, CircleNotch, DeviceMobile, DeviceTablet, Hammer, Stack, Watch } from "@phosphor-icons/react";
import type { OpenProjectBinding } from "../../../../shared/types";
import type {
  AppleRuntimeDeleteResult,
  AppleRuntimeEntry,
  AppleRuntimeInventory,
  AppleRuntimeSimulatorDisposition,
  XcodeDerivedDataEntry,
} from "../../../../shared/types/iosSimulator";
import { formatStorageBytes, pluralCount } from "../../../../shared/formatting";
import { confirmDialog } from "../../ui/dialog";
import { Banner } from "../../ui/notice";
import { showToast } from "../../app/toast/toastStore";
import { openExternalUrl } from "../../../lib/openExternal";
import { confirmRemoval, XCODE_APP_STORE_URL } from "../../apple/AppleRuntimesSection";
import { readRuntimesUntilGone, showRuntimeRemoval } from "../../apple/appleStorageNotices";
import { ModernRow, ModernRows, ModernSection, SettingsLead, SettingsMore, SettingsMoreRow, SettingsSelect } from "../primitives";
import { SkyWindow } from "../art/SettingsSky";
import { AppleDevState } from "../art/DevToolsArt";
import { captureError } from "../../../../shared/sentry/capture";
import { useSettingsProjectPin } from "../ProjectCopyScope";
import { appleSimulatorModelChoices } from "../../../../shared/appleRuntimeVersions";
import { DevToolsSpaceBar, readyTotal, type SpaceSegment } from "./DevToolsSpaceBar";
import { DevToolRow, DevToolsEmpty, DevToolsListSection, LIST_PREVIEW, ListSkeleton, PartError, RowAction, ShowAll, SizeCell, useDevToolHues } from "./devToolsList";
import { captureDevToolsCleanup } from "./devToolsAnalytics";
import { devToolsSizes, type DevToolsPartSize, type DevToolsStorage, type SimulatorRow } from "./useDevToolsStorage";
import { BRAND } from "../../../../shared/brand";

/**
 * Settings › iPhone simulators, the machine's half: the Xcode it has, what
 * simulators, runtimes and Xcode's build data cost on its disk, and the safe
 * way to remove each. Every call carries `pin`, the machine the page is on.
 * One row is the project's own: Default simulator (the `sim_model` plan
 * preference, synced with the project), read and saved through this
 * repository's copy on that machine (`useSettingsProjectPin()`).
 *
 * Deleting is always the person's, confirmed by name and size; the brain
 * refuses a delete that was not confirmed, and refuses one an agent asks for.
 */

const GROUP = "Apple Development";
/** Build data untouched this long is offered as one cleanup. */
const STALE_BUILD_DATA_DAYS = 30;

function daysSince(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : Math.max(0, Math.floor((Date.now() - ms) / 86_400_000));
}

/** "Used today", "Used 12 days ago", "Used 3 months ago". */
function usedWhen(iso: string | null | undefined): string | null {
  const days = daysSince(iso);
  if (days == null) return null;
  if (days === 0) return "Used today";
  if (days === 1) return "Used yesterday";
  if (days < 60) return `Used ${days} days ago`;
  return `Used ${Math.round(days / 30)} months ago`;
}

/** `/Users/ada/code/x` → `~/code/x`: the home folder says nothing a person needs. */
function homeRelative(path: string | null): string | null {
  return path ? path.replace(/^\/Users\/[^/]+(?=\/|$)/, "~") : null;
}

const formatMac = (value: number) => formatStorageBytes(value, "mac");

/** All, some or none of a batch removed. */
function cleanupOutcome(done: number, failed: number): "completed" | "partial" | "failed" {
  if (!failed) return "completed";
  return done ? "partial" : "failed";
}

export function AppleToolsSection({
  storage,
  pin,
  machineName,
}: {
  storage: DevToolsStorage;
  pin: OpenProjectBinding | null;
  /** "this Mac" or the machine's name. */
  machineName: string;
}) {
  const location = useLocation();
  const navigate = useNavigate();
  const hues = useDevToolHues();
  const sizes = devToolsSizes(storage);
  // Navigating with a hash opens the matching `SettingsMoreRow`, scrolls to it,
  // and highlights it via SettingsPage's shared landing effect.
  const openAnchor = (anchor: string) => {
    navigate({ pathname: location.pathname, search: location.search, hash: `#${anchor}` }, { replace: true });
  };
  const segments: SpaceSegment[] = [
    { key: "simulators", label: "Simulators", size: sizes.simulators, hue: hues.simulators, onSelect: () => openAnchor("apple-simulators") },
    { key: "runtimes", label: "Runtimes", size: sizes.runtimes, hue: hues.runtimes, onSelect: () => openAnchor("apple-runtimes") },
    { key: "build", label: "Build data", size: sizes.buildData, hue: hues.buildData, onSelect: () => openAnchor("apple-build-data") },
  ];
  const total = readyTotal(segments);
  const measuring = segments.some((segment) => segment.size.state === "measuring");
  const freeBytes = storage.runtimes.data?.freeBytes ?? null;
  const xcode = storage.runtimes.data?.xcode ?? null;

  return (
    <>
      <XcodeLead storage={storage} pin={pin} machineName={machineName} total={total} />

      <ModernSection
        group={GROUP}
        anchor="apple-space"
        title="Disk space"
        hint="What simulators and Xcode builds keep on the disk, outside your projects. Build data and runtimes come back when they are needed; a deleted simulator takes its apps and data with it."
      >
        <div className="ade-dev-card">
          <DevToolsSpaceBar
            format={formatMac}
            segments={segments}
            headline={total != null
              ? <>Simulators and Xcode use <strong>{formatMac(total)}</strong> on {machineName}</>
              : measuring
                ? <>Measuring what simulators and Xcode use on {machineName}…</>
                : <>Some sizes on {machineName} couldn't be read. <button type="button" className="ade-dev-inline-link" onClick={storage.refreshApple}>Try again</button></>}
            footnote={freeBytes != null ? `${formatMac(freeBytes)} free on the disk` : undefined}
          />
        </div>
      </ModernSection>

      <DefaultSimulatorBlock storage={storage} machineName={machineName} />
      <SimulatorsBlock storage={storage} pin={pin} />

      <SettingsMore>
        <RuntimesMoreRow storage={storage} pin={pin} runtimeSize={sizes.runtimes} />
        <BuildDataMoreRow storage={storage} pin={pin} buildSize={sizes.buildData} />
        {xcode && (xcode.appPath || xcode.developerDir) ? <XcodeLocationsMoreRow xcode={xcode} /> : null}
      </SettingsMore>
    </>
  );
}

/* ── Xcode lead ──────────────────────────────────────────────────────── */

function XcodeLead({
  storage,
  pin,
  machineName,
  total,
}: {
  storage: DevToolsStorage;
  pin: OpenProjectBinding | null;
  machineName: string;
  total: number | null;
}) {
  const { data, loading, error } = storage.runtimes;
  const [settingUp, setSettingUp] = React.useState(false);

  const refreshButton = (
    <button
      type="button"
      className="ade-modern-btn"
      data-variant="ghost"
      disabled={loading}
      onClick={storage.refreshApple}
    >
      <ArrowClockwise size={13} className={loading ? "animate-spin" : undefined} />
      Check again
    </button>
  );

  if (loading && !data) {
    return (
      <div id="apple-xcode" data-settings-anchor="apple-xcode" className="ade-dev-lead-wrap">
        <SettingsLead
          tone="slate"
          window={<SkyWindow at="26% 42%"><AppleDevState state="loading" kind="xcode" /></SkyWindow>}
          fact="Checking Xcode…"
          sub={`On ${machineName}`}
        />
      </div>
    );
  }

  // simctl refuses without Xcode, so on a Mac with only the command line tools the read fails with an install hint.
  const missing = error != null && !data && /install xcode|xcode-select|simctl|xcrun/i.test(error);
  if (error && !data && !missing) {
    return (
      <div id="apple-xcode" data-settings-anchor="apple-xcode" className="ade-dev-lead-wrap">
        <SettingsLead
          tone="slate"
          window={<SkyWindow at="26% 42%"><AppleDevState state="warn" kind="xcode" /></SkyWindow>}
          fact="Couldn't read Xcode"
          sub={`On ${machineName} · ${error}`}
          action={(
            <button type="button" className="ade-modern-btn" onClick={storage.refreshApple}>
              Try again
            </button>
          )}
        />
      </div>
    );
  }

  const xcode = data?.xcode ?? null;
  if (missing || !xcode?.version) {
    return (
      <div id="apple-xcode" data-settings-anchor="apple-xcode" className="ade-dev-lead-wrap">
        <SettingsLead
          tone="slate"
          window={<SkyWindow at="26% 42%"><AppleDevState state="missing" kind="xcode" /></SkyWindow>}
          fact="Xcode isn't installed"
          sub="Simulators and iOS builds need it. It comes from the Mac App Store."
          action={(
            <>
              <button
                type="button"
                className="ade-modern-btn"
                data-tone="primary"
                onClick={() => openExternalUrl(XCODE_APP_STORE_URL)}
              >
                Get Xcode
              </button>
              {refreshButton}
            </>
          )}
        />
      </div>
    );
  }

  const runFirstLaunch = async () => {
    setSettingUp(true);
    try {
      await window.ade.iosSimulator.xcodeRunFirstLaunch({ confirmedByUser: true }, pin);
      showToast({ id: "apple-xcode-first-launch", tone: "success", title: "Xcode is set up" });
      storage.refreshApple();
    } catch (err) {
      showToast({ id: "apple-xcode-first-launch", tone: "error", title: "Couldn't finish Xcode's setup", message: err instanceof Error ? err.message : String(err) });
    } finally {
      setSettingUp(false);
    }
  };

  const latest = xcode.updateAvailable ? xcode.latest : null;
  const status = xcode.firstLaunchPending
    ? { tone: "warn", text: "Setup not finished" }
    : latest
      ? { tone: "info", text: `${latest.version} is out` }
      : { tone: "ok", text: "Up to date" };
  const artState = xcode.firstLaunchPending || latest ? "warn" : "ready";

  return (
    <div id="apple-xcode" data-settings-anchor="apple-xcode" className="ade-dev-lead-wrap">
      <SettingsLead
        tone="slate"
        window={<SkyWindow at="26% 42%"><AppleDevState state={artState} kind="xcode" /></SkyWindow>}
        fact={(
          <span className="ade-dev-lead-title">
            <span>Xcode {xcode.version}</span>
            {xcode.build ? <span className="ade-dev-xcode-build">{xcode.build}</span> : null}
            <span className="ade-dev-chip" data-tone={status.tone}>
              {status.tone === "ok" ? <CheckCircle size={11} weight="fill" aria-hidden /> : null}
              {status.text}
            </span>
          </span>
        )}
        sub={total != null ? `On ${machineName} · ${formatMac(total)} used` : `On ${machineName}`}
        action={(
          <>
            {xcode.firstLaunchPending ? (
              <button
                type="button"
                className="ade-modern-btn"
                data-tone="primary"
                disabled={settingUp}
                onClick={() => void runFirstLaunch()}
              >
                {settingUp ? <CircleNotch size={12} className="animate-spin" /> : null}
                Finish setup
              </button>
            ) : latest ? (
              <button
                type="button"
                className="ade-modern-btn"
                data-tone="primary"
                onClick={() => openExternalUrl(latest.url || XCODE_APP_STORE_URL)}
              >
                Get {latest.version}
              </button>
            ) : null}
            {refreshButton}
          </>
        )}
      />
    </div>
  );
}

/* ── Default simulator ───────────────────────────────────────────────── */

const AUTOMATIC_MODEL = "";

/**
 * The model this project's new lane simulators start as (the `sim_model`
 * plan preference, synced with the project). A project setting: hidden when
 * the page's machine has no copy of this project to answer it.
 */
function DefaultSimulatorBlock({ storage, machineName }: { storage: DevToolsStorage; machineName: string }) {
  const pin = useSettingsProjectPin();
  if (!pin) return null;
  return <DefaultSimulatorPicker storage={storage} machineName={machineName} pin={pin} />;
}

type SavedModel = { value: string; label: string | null } | null;

function DefaultSimulatorPicker({ storage, machineName, pin }: { storage: DevToolsStorage; machineName: string; pin: OpenProjectBinding }) {
  const api = window.ade.iosSimulator;
  // "loading", then the saved model (null is Automatic), or "hidden": a read
  // that failed, or a brain that answers nothing or does not know `sim_model`.
  // A wrong "Automatic" there could overwrite the saved model.
  const [read, setRead] = React.useState<{ state: "loading" } | { state: "hidden" } | { state: "ready"; saved: SavedModel }>({ state: "loading" });
  const [busy, setBusy] = React.useState(false);
  const pinRef = React.useRef(pin);
  pinRef.current = pin;
  const pinKey = pin.key;
  React.useEffect(() => {
    let cancelled = false;
    setRead({ state: "loading" });
    // A save in flight for the previous copy no longer owns this row.
    setBusy(false);
    api.getPlanPreferences(undefined, pinRef.current)
      .then((prefs) => {
        if (cancelled) return;
        if (!prefs?.slots?.includes("sim_model")) {
          setRead({ state: "hidden" });
          return;
        }
        const pref = prefs.projectDefaults?.sim_model;
        setRead({ state: "ready", saved: pref ? { value: pref.value, label: pref.label } : null });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        captureError(error, {
          tags: { feature: "settings", action: "apple_default_simulator_read" },
          fingerprint: ["settings", "apple_default_simulator_read"],
          level: "warning",
          handled: true,
        });
        setRead({ state: "hidden" });
      });
    return () => { cancelled = true; };
  }, [api, pinKey]);

  const runtimes = storage.runtimes.data?.runtimes ?? null;
  const models = React.useMemo(() => appleSimulatorModelChoices(runtimes ?? []), [runtimes]);
  if (read.state === "hidden") return null;
  const saved = read.state === "ready" ? read.saved : null;
  const missing = saved && runtimes && !models.some((model) => model.id === saved.value) ? saved : null;
  const options = [
    { value: AUTOMATIC_MODEL, label: "Automatic" },
    ...(missing ? [{ value: missing.value, label: `${missing.label ?? missing.value} (not installed on ${machineName})` }] : []),
    ...models.map((model) => ({ value: model.id, label: model.label })),
    // Not read yet: the saved model still shows as it was saved.
    ...(saved && !runtimes ? [{ value: saved.value, label: saved.label ?? saved.value }] : []),
  ];

  const choose = async (value: string) => {
    const model = models.find((entry) => entry.id === value) ?? null;
    if (value !== AUTOMATIC_MODEL && !model) return;
    // The page can move to another machine's copy while this saves; the answer is then not this row's.
    const key = pin.key;
    const current = () => pinRef.current.key === key;
    setBusy(true);
    try {
      if (model) {
        await api.setPlanPreference({ slot: "sim_model", value: model.id, label: model.label, laneId: null, writer: "settings" }, pin);
        if (current()) setRead({ state: "ready", saved: { value: model.id, label: model.label } });
      } else {
        await api.clearPlanPreference({ slot: "sim_model", laneId: null, writer: "settings" }, pin);
        if (current()) setRead({ state: "ready", saved: null });
      }
    } catch (err) {
      if (current()) showToast({ id: "apple-settings-default-sim", tone: "error", title: "Couldn't save the default simulator", message: err instanceof Error ? err.message : String(err) });
    } finally {
      if (current()) setBusy(false);
    }
  };

  return (
    <ModernSection group={GROUP} title="New simulators">
      <ModernRows>
        <ModernRow
          anchor="apple-default-simulator"
          title="Default simulator"
          hint="New simulators in this project start as this model. Automatic picks the last one used."
          control={(
            <SettingsSelect
              ariaLabel="Default simulator"
              value={saved?.value ?? AUTOMATIC_MODEL}
              options={options}
              disabled={busy || read.state === "loading"}
              onChange={(value) => void choose(value)}
            />
          )}
        />
      </ModernRows>
    </ModernSection>
  );
}

/* ── Simulators ──────────────────────────────────────────────────────── */

function familyGlyph(row: SimulatorRow) {
  if (row.sim.family === "ipad") return <DeviceTablet size={16} />;
  if (row.sim.family === "watch") return <Watch size={16} />;
  return <DeviceMobile size={16} />;
}

function SimulatorsBlock({ storage, pin }: { storage: DevToolsStorage; pin: OpenProjectBinding | null }) {
  const { data, loading, error, measuring } = storage.simulators;
  const [open, setOpen] = React.useState(false);
  const [busy, setBusy] = React.useState<string | null>(null);
  const rows = data ?? [];
  const leftovers = rows.filter((row) => row.ownership === "ade-orphan");

  const remove = async (row: SimulatorRow) => {
    const size = row.bytes != null ? formatMac(row.bytes) : null;
    const ok = await confirmDialog({
      title: `Delete ${row.sim.name}?`,
      message: `${row.sim.runtime}${size ? ` · ${size}` : ""}. Its apps and data go with it. You can make a new one any time.`,
      confirmLabel: size ? `Delete · free ${size}` : "Delete",
      destructive: true,
    });
    if (!ok) return;
    setBusy(row.sim.udid);
    try {
      await window.ade.iosSimulator.deviceDeleteInstalled({ udid: row.sim.udid, confirmedByUser: true }, pin);
      captureDevToolsCleanup("simulator_deleted", "completed", row.bytes);
      showToast({ id: "apple-settings-sim-delete", tone: "success", title: `Deleted ${row.sim.name}`, ...(size ? { message: `Freed ${size}.` } : {}) });
    } catch (err) {
      captureDevToolsCleanup("simulator_deleted", "failed");
      showToast({ id: "apple-settings-sim-delete", tone: "error", title: `Couldn't delete ${row.sim.name}`, message: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(null);
      storage.refreshApple();
    }
  };

  const cleanUp = async () => {
    const ok = await confirmDialog({
      title: `Clean up ${pluralCount(leftovers.length, "leftover simulator")}?`,
      message: `${BRAND.NAME} made these for lanes that are gone. Deleting them takes their apps and data.`,
      children: (
        <ul className="ade-dev-confirm-list">
          {leftovers.map((row) => <li key={row.sim.udid}>{row.sim.name}{row.bytes != null ? <span>{formatMac(row.bytes)}</span> : null}</li>)}
        </ul>
      ),
      confirmLabel: "Clean up",
      destructive: true,
    });
    if (!ok) return;
    setBusy("cleanup");
    // Exactly the simulators the dialog listed, by udid: one that turned into a leftover while it was open is not touched.
    let deleted = 0;
    let freed = 0;
    const failures: string[] = [];
    try {
      for (const row of leftovers) {
        try {
          await window.ade.iosSimulator.deviceDeleteInstalled({ udid: row.sim.udid, confirmedByUser: true }, pin);
          deleted += 1;
          freed += row.bytes ?? 0;
        } catch (err) {
          failures.push(`${row.sim.name}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      captureDevToolsCleanup("simulator_deleted", failures.length ? (deleted ? "partial" : "failed") : "completed", freed);
      showToast({
        id: "apple-settings-cleanup",
        tone: failures.length ? (deleted ? "warning" : "error") : "success",
        title: deleted ? `Deleted ${pluralCount(deleted, "leftover simulator")}` : "No simulators were deleted",
        ...(failures.length ? { message: failures[0] } : freed ? { message: `Freed ${formatMac(freed)}.` } : {}),
      });
    } finally {
      setBusy(null);
      storage.refreshApple();
    }
  };

  const shown = open ? rows : rows.slice(0, LIST_PREVIEW);
  return (
    <DevToolsListSection
      group={GROUP}
      anchor="apple-simulators"
      title="Simulators"
      count={data ? rows.length : null}
      hint={`Biggest first. A simulator a lane uses is deleted from that lane; ${BRAND.NAME} deletes the ones it made when their lane ends.`}
      actions={leftovers.length > 0 ? (
        <button type="button" className="ade-modern-btn" data-size="sm" disabled={busy != null} onClick={() => void cleanUp()}>
          {busy === "cleanup" ? <CircleNotch size={12} className="animate-spin" /> : null}
          Clean up {pluralCount(leftovers.length, "leftover")}
        </button>
      ) : undefined}
    >
      {error && !data ? <PartError id="apple-settings-sims" title="Couldn't read the simulators" error={error} onRetry={storage.refreshApple} /> : null}
      {loading && !data ? <ListSkeleton /> : null}
      {data && rows.length === 0 ? <DevToolsEmpty>No simulators on this Mac. Start one from a lane's Apple pane.</DevToolsEmpty> : null}
      {rows.length > 0 ? (
        <>
          <ul className="ade-dev-list" aria-label="Simulators">
            {shown.map((row) => (
              <DevToolRow
                key={row.sim.udid}
                glyph={familyGlyph(row)}
                title={row.sim.name}
                chips={row.sim.state.toLowerCase() === "booted" ? <span className="ade-dev-chip" data-tone="ok">Running</span> : null}
                sub={<>{row.sim.runtime}<span className="ade-dev-owner" data-owner={row.laneHeld ? "lane" : row.ownership ?? "yours"}>{row.owner}</span></>}
                size={<SizeCell value={row.bytes} measuring={measuring} format={formatMac} />}
                action={<RowAction label="Delete" ariaLabel={`Delete ${row.sim.name}`} busy={busy === row.sim.udid} disabled={busy != null} blockedWhy={row.deleteBlocked} onClick={() => void remove(row)} />}
              />
            ))}
          </ul>
          <ShowAll total={rows.length} open={open} onToggle={() => setOpen((value) => !value)} />
        </>
      ) : null}
    </DevToolsListSection>
  );
}

/* ── Simulator runtimes (More) ───────────────────────────────────────── */

function runtimeSub(entry: AppleRuntimeEntry): string {
  const simulators = entry.simulators.length ? pluralCount(entry.simulators.length, "simulator") : "No simulators";
  return [simulators, usedWhen(entry.lastUsedAt)].filter(Boolean).join(" · ");
}

function RuntimesMoreRow({
  storage,
  pin,
  runtimeSize,
}: {
  storage: DevToolsStorage;
  pin: OpenProjectBinding | null;
  runtimeSize: DevToolsPartSize;
}) {
  const { data, loading, error } = storage.runtimes;
  const [busy, setBusy] = React.useState(false);
  const runtimes = data?.runtimes ?? [];
  const leftovers = data?.leftovers ?? [];
  const replaceable = runtimes.filter((entry) => entry.superseded && entry.deletable && entry.id);
  const replaceableBytes = replaceable.reduce((sum, entry) => sum + (entry.sizeBytes ?? 0), 0);
  const leftoverBytes = leftovers.reduce((sum, entry) => sum + (entry.sizeBytes ?? 0), 0);
  const them = leftovers.length === 1 ? "it" : "them";

  // Exactly the runtimes the dialog listed, one by one: a runtime that became replaced while it was open is not touched.
  const removeEach = async (entries: AppleRuntimeEntry[], simulators: AppleRuntimeSimulatorDisposition): Promise<AppleRuntimeDeleteResult> => {
    const merged: AppleRuntimeDeleteResult = { deleted: [], moved: [], erased: [], errors: [] };
    for (const entry of entries) {
      if (!entry.id) continue;
      try {
        const one = await window.ade.iosSimulator.runtimeDelete({ id: entry.id, simulators, confirmedByUser: true }, pin);
        merged.deleted.push(...one.deleted);
        merged.moved.push(...one.moved);
        merged.erased.push(...one.erased);
        merged.errors.push(...one.errors);
      } catch (err) {
        merged.errors.push({ id: entry.id, udid: null, message: err instanceof Error ? err.message : String(err) });
      }
    }
    return merged;
  };

  const run = async (
    work: (disposition: AppleRuntimeSimulatorDisposition) => Promise<AppleRuntimeDeleteResult>,
    entries: AppleRuntimeEntry[],
    title: string,
  ) => {
    const disposition = await confirmRemoval({ title, entries, all: runtimes });
    if (!disposition) return;
    setBusy(true);
    try {
      const result = await work(disposition);
      showRuntimeRemoval(result);
      captureDevToolsCleanup("runtime_removed", cleanupOutcome(result.deleted.length, result.errors.length), result.deleted.reduce((sum, entry) => sum + (entry.sizeBytes ?? 0), 0));
      // CoreSimulator drops a removed runtime a moment later; read until it is gone.
      await readRuntimesUntilGone(result.deleted.map((entry) => entry.id), pin).catch(() => null);
    } catch (err) {
      captureDevToolsCleanup("runtime_removed", "failed");
      showToast({ id: "apple-runtime-remove", tone: "error", title: "The runtime was not removed", message: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
      storage.refreshApple();
    }
  };

  const sizeSummary = runtimeSize.state === "ready" && runtimeSize.bytes != null
    ? formatMac(runtimeSize.bytes)
    : runtimeSize.state === "measuring"
      ? "Measuring…"
      : null;
  const closedValue = loading && !data
    ? "Checking…"
    : error && !data
      ? "Couldn't read"
      : runtimes.length === 0
        ? "None"
        : [
            String(runtimes.length),
            sizeSummary,
            replaceable.length > 0 ? `${replaceable.length} replaced` : null,
          ].filter(Boolean).join(" · ");

  return (
    <SettingsMoreRow
      title="Simulator runtimes"
      value={closedValue}
      anchor="apple-runtimes"
      entryIds={["apple.runtimes"]}
    >
      <div className="ade-dev-more-stack">
        <div className="ade-dev-more-head">
          <p className="ade-dev-more-hint">
            The iOS versions simulators run. Removing one moves its simulators to a newer version, or erases them if you choose.
          </p>
          {replaceable.length > 0 ? (
            <div className="ade-dev-more-actions">
              <button
                type="button"
                className="ade-modern-btn"
                data-size="sm"
                disabled={busy}
                onClick={() => void run((simulators) => removeEach(replaceable, simulators), replaceable, `Remove ${pluralCount(replaceable.length, "replaced runtime")}?`)}
              >
                {busy ? <CircleNotch size={12} className="animate-spin" /> : null}
                Remove replaced{replaceableBytes ? ` · ${formatMac(replaceableBytes)}` : ""}
              </button>
            </div>
          ) : null}
        </div>
        {error && !data ? <PartError id="apple-settings-runtimes" title="Couldn't read the runtimes" error={error} onRetry={storage.refreshApple} /> : null}
        {loading && !data ? <ListSkeleton rows={2} /> : null}
        {data && runtimes.length === 0 ? <DevToolsEmpty>No simulator runtimes yet. A lane's Apple pane installs the one Xcode needs.</DevToolsEmpty> : null}
        {runtimes.length > 0 ? (
          <ul className="ade-dev-list" aria-label="Runtimes">
            {runtimes.map((entry) => {
              const id = entry.deletable ? entry.id : null;
              return (
                <DevToolRow
                  key={entry.runtimeIdentifier}
                  glyph={<Stack size={16} />}
                  title={entry.name}
                  chips={entry.newest ? <span className="ade-dev-chip">Newest</span> : entry.superseded ? <span className="ade-dev-chip" data-tone="muted">Replaced</span> : null}
                  sub={runtimeSub(entry)}
                  size={<SizeCell value={entry.sizeBytes} format={formatMac} />}
                  action={(
                    <RowAction
                      label="Remove"
                      ariaLabel={`Remove ${entry.name}`}
                      disabled={busy}
                      blockedWhy={id ? null : "macOS manages this runtime"}
                      onClick={() => {
                        if (id) void run((simulators) => window.ade.iosSimulator.runtimeDelete({ id, simulators, confirmedByUser: true }, pin), [entry], `Remove ${entry.name}?`);
                      }}
                    />
                  )}
                />
              );
            })}
          </ul>
        ) : null}
        {leftovers.length > 0 ? (
          <div className="ade-modern-note">
            <div className="ade-modern-note-body">
              {pluralCount(leftovers.length, "old runtime download is", "old runtime downloads are")} still on the disk
              {leftoverBytes ? ` (${formatMac(leftoverBytes)})` : ""}. macOS protects {them}: restart the Mac, then remove {them} in Xcode › Settings › Components.
            </div>
          </div>
        ) : null}
      </div>
    </SettingsMoreRow>
  );
}

/* ── Xcode build data (More) ─────────────────────────────────────────── */

function buildDataSub(entry: XcodeDerivedDataEntry): string {
  if (entry.kind === "module-cache") return "Shared by every project";
  return [usedWhen(entry.lastUsedAt), homeRelative(entry.workspacePath)].filter(Boolean).join(" · ");
}

function BuildDataMoreRow({
  storage,
  pin,
  buildSize,
}: {
  storage: DevToolsStorage;
  pin: OpenProjectBinding | null;
  buildSize: DevToolsPartSize;
}) {
  const { data, loading, error } = storage.buildData;
  const [open, setOpen] = React.useState(false);
  const [busy, setBusy] = React.useState<string | null>(null);
  // Biggest first, like every list on this page.
  const entries = React.useMemo(() => [...(data?.entries ?? [])].sort((a, b) => (b.sizeBytes ?? -1) - (a.sizeBytes ?? -1)), [data]);
  const blocked = data?.buildRunning === true;
  const blockedWhy = blocked ? "Quit Xcode and wait for builds to finish, then try again." : null;
  const stale = entries.filter((entry) => entry.kind === "project" && ((daysSince(entry.lastUsedAt) ?? 0) >= STALE_BUILD_DATA_DAYS || entry.workspaceMissing));
  const staleBytes = stale.reduce((sum, entry) => sum + (entry.sizeBytes ?? 0), 0);

  const remove = async (targets: XcodeDerivedDataEntry[], title: string, key: string) => {
    const freed = targets.reduce((sum, entry) => sum + (entry.sizeBytes ?? 0), 0);
    const ok = await confirmDialog({
      title,
      message: "Xcode builds it again the next time you build, so the first build after this is slower.",
      children: targets.length > 1 ? (
        <ul className="ade-dev-confirm-list">
          {targets.map((entry) => <li key={entry.path}>{entry.name}{entry.sizeBytes != null ? <span>{formatMac(entry.sizeBytes)}</span> : null}</li>)}
        </ul>
      ) : undefined,
      confirmLabel: freed ? `Delete · free ${formatMac(freed)}` : "Delete",
      destructive: true,
    });
    if (!ok) return;
    setBusy(key);
    try {
      const result = await window.ade.iosSimulator.derivedDataDelete({ paths: targets.map((entry) => entry.path), confirmedByUser: true }, pin);
      const failed = result.errors.length > 0;
      // A measure cut short counted only part; the sizes the confirm showed are the better number then.
      const shownBytes = targets.filter((entry) => result.deleted.some((done) => done.path === entry.path)).reduce((sum, entry) => sum + (entry.sizeBytes ?? 0), 0);
      const freedBytes = result.freedIsLowerBound ? Math.max(result.freedBytes, shownBytes) : result.freedBytes;
      captureDevToolsCleanup("build_data_deleted", cleanupOutcome(result.deleted.length, result.errors.length), freedBytes);
      const freedWords = `${result.freedIsLowerBound && shownBytes < result.freedBytes ? "at least " : ""}${formatMac(freedBytes)}`;
      showToast({
        id: "apple-settings-build-data",
        tone: failed ? (result.deleted.length ? "warning" : "error") : "success",
        title: failed && !result.deleted.length ? "Build data was not deleted" : `Freed ${freedWords}`,
        ...(failed ? { message: result.errors[0]!.message } : {}),
      });
    } catch (err) {
      captureDevToolsCleanup("build_data_deleted", "failed");
      showToast({ id: "apple-settings-build-data", tone: "error", title: "Build data was not deleted", message: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(null);
      storage.refreshApple();
    }
  };

  const sizeSummary = buildSize.state === "ready" && buildSize.bytes != null
    ? formatMac(buildSize.bytes)
    : buildSize.state === "measuring"
      ? "Measuring…"
      : null;
  const closedValue = blocked
    ? "Xcode open or building"
    : loading && !data
      ? "Checking…"
      : error && !data
        ? "Couldn't read"
        : !data?.exists || entries.length === 0
          ? "None"
          : [pluralCount(entries.length, "project"), sizeSummary].filter(Boolean).join(" · ");

  const shown = open ? entries : entries.slice(0, LIST_PREVIEW);
  return (
    <SettingsMoreRow
      title="Xcode build data"
      value={closedValue}
      anchor="apple-build-data"
      entryIds={["apple.build-data"]}
    >
      <div className="ade-dev-more-stack">
        <div className="ade-dev-more-head">
          <p className="ade-dev-more-hint">
            DerivedData: what Xcode keeps per project to build faster. Safe to delete; it is rebuilt.
          </p>
          {stale.length > 0 ? (
            <div className="ade-dev-more-actions">
              <button
                type="button"
                className="ade-modern-btn"
                data-size="sm"
                disabled={busy != null || blocked}
                title={blockedWhy ?? undefined}
                onClick={() => void remove(stale, `Delete build data for ${pluralCount(stale.length, "project")}?`, "stale")}
              >
                {busy === "stale" ? <CircleNotch size={12} className="animate-spin" /> : null}
                Delete unused{staleBytes ? ` · ${formatMac(staleBytes)}` : ""}
              </button>
            </div>
          ) : null}
        </div>
        {error && !data ? <PartError id="apple-settings-build-data-read" title="Couldn't read Xcode build data" error={error} onRetry={storage.refreshApple} /> : null}
        {loading && !data ? <ListSkeleton /> : null}
        {blocked ? (
          <Banner
            layout="inline"
            model={{ id: "apple-build-data-busy", tone: "warning", title: "Xcode is open or building", detail: "Build data can't be deleted while a build may be writing to it. Quit Xcode, then check again.", actions: [{ label: "Check again", onClick: storage.refreshApple }] }}
          />
        ) : null}
        {data && (!data.exists || entries.length === 0) ? <DevToolsEmpty>No build data. Xcode makes it the first time it builds a project.</DevToolsEmpty> : null}
        {entries.length > 0 ? (
          <>
            <ul className="ade-dev-list" aria-label="Xcode build data">
              {shown.map((entry) => (
                <DevToolRow
                  key={entry.path}
                  glyph={<Hammer size={16} />}
                  title={entry.name}
                  chips={entry.workspaceMissing ? <span className="ade-dev-chip" data-tone="muted">Project gone</span> : null}
                  sub={buildDataSub(entry)}
                  subTitle={entry.workspacePath ?? entry.path}
                  size={<SizeCell value={entry.sizeBytes} measuring={loading} format={formatMac} />}
                  action={<RowAction label="Delete" ariaLabel={`Delete build data: ${entry.name}`} busy={busy === entry.path} disabled={busy != null} blockedWhy={blockedWhy} onClick={() => void remove([entry], `Delete ${entry.name}'s build data?`, entry.path)} />}
                />
              ))}
            </ul>
            <ShowAll total={entries.length} open={open} onToggle={() => setOpen((value) => !value)} />
          </>
        ) : null}
      </div>
    </SettingsMoreRow>
  );
}

/* ── Xcode locations (More) ──────────────────────────────────────────── */

function XcodeLocationsMoreRow({ xcode }: { xcode: NonNullable<AppleRuntimeInventory["xcode"]> }) {
  return (
    <SettingsMoreRow
      title="Xcode locations"
      value={xcode.appPath ?? xcode.developerDir ?? undefined}
    >
      <dl className="ade-modern-facts">
        {xcode.appPath ? (
          <>
            <dt>App</dt>
            <dd className="ade-modern-path">{xcode.appPath}</dd>
          </>
        ) : null}
        {xcode.developerDir ? (
          <>
            <dt>Tools</dt>
            <dd className="ade-modern-path">{xcode.developerDir}</dd>
          </>
        ) : null}
      </dl>
    </SettingsMoreRow>
  );
}
