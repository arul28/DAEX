/**
 * What the personal-mesh work (lane `8fbb5263` and its stack) adds to a
 * machine's page: its load and what it can run (`machine_stats.get`, read by
 * that machine's own brain through the page's pin), how often new work should
 * go to it (the placement preference, kept in the account). Each renders
 * nothing until a real source answers — no placeholders, no invented values.
 * The copies of other machines' work it holds are `MachineWorkCopies.tsx`.
 */
import { useState, type ReactNode } from "react";
import {
  AppleLogo,
  ArrowClockwise,
  BatteryHigh,
  Coffee,
  GitBranch,
  Key,
} from "@phosphor-icons/react";
import type { OpenProjectBinding } from "../../../../shared/types";
import type { MachinePlacementPreference, MachineStats } from "../../../../shared/types/machineStats";
import { THIS_MACHINE_ID } from "../../../../shared/machineIdentity";
import { formatBytes, relativeWhen } from "../../../lib/format";
import { formatStorageBytes } from "../../../../shared/formatting";
import { useMachinePlacementPreferences } from "../../../state/machinePlacement";
import { useMachineChecksAllowed } from "../../../state/machineChecks";
import { useMachineStatsMap } from "../../../state/machineStats";
import { showToast } from "../../app/toast/toastStore";
import { ModernRow, SettingsSelect, SettingsToggle } from "../primitives";
import { freeSpaceLevel } from "../storage/storageView";
import { plainErrorText } from "../../../lib/plainError";
import { BRAND } from "../../../../shared/brand";

/** Amber at 20% left, red at 5%: the one headroom rule every meter uses. */
export function headroomLevel(percentLeft: number): "warn" | "crit" | undefined {
  if (percentLeft <= 5) return "crit";
  if (percentLeft <= 20) return "warn";
  return undefined;
}

export function Meter({ percent, level, label }: { percent: number; level: "warn" | "crit" | undefined; label: string }) {
  const clamped = Math.max(0, Math.min(100, percent));
  return (
    <div className="kit-meter" data-level={level} role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(clamped)}>
      <span style={{ width: `${clamped}%` }} />
    </div>
  );
}

function Tile({ label, value, sub, meter }: { label: string; value: ReactNode; sub?: ReactNode; meter?: ReactNode }) {
  return (
    <div className="ade-mx-stat">
      <span className="kit-eyebrow">{label}</span>
      <span className="ade-mx-stat-value kit-num">{value}</span>
      {meter ?? <span className="ade-mx-stat-gap" aria-hidden />}
      {sub ? <span className="ade-mx-stat-sub">{sub}</span> : null}
    </div>
  );
}

function StatRow({ icon, title, value, control }: { icon: ReactNode; title: string; value?: ReactNode; control?: ReactNode }) {
  return (
    <div className="ade-mx-srow">
      <span className="ade-mx-srow-icon" aria-hidden>{icon}</span>
      <span className="ade-mx-srow-text">
        <span className="ade-mx-srow-title">{title}</span>
        {value != null && value !== "" ? <span className="ade-mx-srow-value">{value}</span> : null}
      </span>
      <span className="ade-mx-srow-control">{control}</span>
    </div>
  );
}

/** "On power", "On battery · 54%", "Plugged in · 100%"; null when unknown. */
export function powerWords(power: MachineStats["power"]): string | null {
  if (!power) return null;
  if (!power.hasBattery) return "Always on power";
  const percent = power.batteryPercent != null ? ` · ${power.batteryPercent}%` : "";
  return power.onBattery ? `On battery${percent}` : `Plugged in${percent}`;
}

/**
 * "Right now" and "What it can run" on a machine's page: CPU over a short
 * sample, memory free, disk, builds running, power and sleep; Xcode and its
 * simulators, the CLIs signed in there (never a token), and the work copies
 * it keeps. Read when the page opens and on Refresh; nothing polls.
 */
export function MachineCapabilitiesArea({
  pin,
  reach,
  isThisMachine,
}: {
  pin: OpenProjectBinding | null;
  reach: boolean;
  isThisMachine: boolean;
}): ReactNode {
  // One id per machine, so another machine's page never shows this one's numbers while it loads.
  const requestId = pin?.key ?? "tab";
  const requests = reach ? [{ id: requestId, pin }] : [];
  const { stats, refresh } = useMachineStatsMap(requests, reach);
  const value = stats.get(requestId);
  if (!reach) return null;
  if (!value) {
    return (
      <div className="ade-mx-group-head" style={{ padding: "8px 0" }}>
        <span className="ade-modern-muted">Reading CPU, memory and signed-in tools…</span>
        <button type="button" className="ade-mx-group-action" onClick={refresh} title="Try again">
          <ArrowClockwise size={11} weight="bold" aria-hidden />
          Try again
        </button>
      </div>
    );
  }
  const busy = value.cpu.busyPercent;
  const memoryFreePct = value.memory.totalBytes > 0 ? (value.memory.availableBytes / value.memory.totalBytes) * 100 : 0;
  const builds = value.builds ?? [];
  const buildCount = builds.reduce((sum, build) => sum + build.count, 0);
  const signedIn = value.clis?.filter((cli) => cli.signedIn) ?? null;
  const power = powerWords(value.power);
  const where = isThisMachine ? "this computer" : "that computer";

  return (
    <>
      <section className="ade-mx-group">
        <div className="ade-mx-group-head">
          <h2 className="ade-mx-group-title">Right now</h2>
          <button type="button" className="ade-mx-group-action" onClick={refresh} title="Read again">
            <ArrowClockwise size={11} weight="bold" aria-hidden />
            {`Read ${relativeWhen(new Date(value.at).toISOString())}`}
          </button>
        </div>
        <div className="ade-mx-group-rows">
          <div className="ade-mx-stats">
            <Tile
              label="CPU"
              value={busy == null ? "—" : `${busy}%`}
              meter={busy == null ? undefined : <Meter percent={busy} level={headroomLevel(100 - busy)} label="CPU busy" />}
              sub={[`${value.cpu.cores} cores`, value.cpu.model].filter(Boolean).join(" · ")}
            />
            <Tile
              label="Memory free"
              value={formatBytes(value.memory.availableBytes)}
              meter={<Meter percent={memoryFreePct} level={headroomLevel(memoryFreePct)} label="Memory free" />}
              sub={`of ${formatBytes(value.memory.totalBytes)}`}
            />
            {/* This computer's page already has its Disk row. */}
            {value.disk && !isThisMachine ? (
              <Tile
                label="Disk free"
                value={formatStorageBytes(value.disk.freeBytes, value.platform)}
                meter={<Meter percent={(value.disk.freeBytes / value.disk.totalBytes) * 100} level={freeSpaceLevel(value.disk.freeBytes, value.disk.totalBytes)} label="Disk free" />}
                sub={`of ${formatStorageBytes(value.disk.totalBytes, value.platform)}`}
              />
            ) : null}
            <Tile
              label="Builds"
              value={value.builds == null ? "—" : String(buildCount)}
              sub={value.builds == null ? "Checking…" : buildCount === 0 ? "None running" : builds.map((build) => (build.count > 1 ? `${build.tool} ×${build.count}` : build.tool)).join(", ")}
            />
          </div>
          {power ? (
            <StatRow icon={<BatteryHigh size={14} />} title="Power" value={power} />
          ) : null}
          {value.sleep ? (
            <StatRow
              icon={<Coffee size={14} />}
              title="Sleep"
              value={value.sleep.lidClosedAwake
                ? `Kept awake by ${BRAND.NAME}, even with the lid closed`
                : value.sleep.keptAwake
                  ? `Kept awake by ${BRAND.NAME} while you're away`
                  : value.power?.hasBattery ? "Can sleep — work there stops when it does" : "Can sleep when idle"}
            />
          ) : null}
        </div>
      </section>

      <section className="ade-mx-group">
        <h2 className="ade-mx-group-title">What it can run</h2>
        <div className="ade-mx-group-rows">
          {value.platform === "darwin" ? (
            <StatRow
              icon={<AppleLogo size={14} />}
              title="Xcode"
              value={value.slowAt == null
                ? "Checking…"
                : value.xcode
                  ? `Xcode ${value.xcode.version} · ${value.xcode.simulators === 1 ? "1 simulator" : `${value.xcode.simulators} simulators`}${value.xcode.bootedSimulators > 0 ? ` · ${value.xcode.bootedSimulators} running` : ""}`
                  : `Not installed on ${where}`}
            />
          ) : null}
          <StatRow
            icon={<Key size={14} />}
            title="Signed in"
            value={signedIn == null
              ? "Checking…"
              : signedIn.length === 0
                ? "No developer CLIs signed in"
                : <span className="ade-mx-chips">{signedIn.map((cli) => <span key={cli.id} className="kit-tag" title={`${cli.id} is signed in on ${where}`}>{cli.label}</span>)}</span>}
          />
          <StatRow
            icon={<GitBranch size={14} />}
            title="Work copies"
            value={value.workCopies == null
              ? "Checking…"
              : value.workCopies.count === 0
                ? "None"
                : `${value.workCopies.count === 1 ? "1 copy" : `${value.workCopies.count} copies`}${value.workCopies.sizeBytes != null ? ` · ${formatBytes(value.workCopies.sizeBytes)}` : ""}`}
          />
        </div>
      </section>
    </>
  );
}

const PREFERENCE_OPTIONS: ReadonlyArray<{ value: MachinePlacementPreference; label: string; hint: string }> = [
  { value: "prefer", label: "Prefer", hint: "Gets new work first." },
  { value: "normal", label: "Normal", hint: "Shares new work with your other computers by how busy they are." },
  { value: "less-often", label: "Less often", hint: "Gets new work when the others are busy." },
  { value: "manual", label: "Manual only", hint: "Only when you pick it." },
];

/**
 * "New work": how often "Least loaded" sends new lanes and chats here.
 * Kept in the account under the machine's key, so every machine and the
 * phone read the same answer; changeable from any machine, online or not.
 */
export function MachinePreferenceRow({ machineKey, name }: { machineKey: string | null; name: string }): ReactNode {
  const { preferenceOf, setPreference } = useMachinePlacementPreferences();
  const [saving, setSaving] = useState(false);
  // This computer's key is read once at start; until then there is nothing to file it under.
  const known = Boolean(machineKey && machineKey !== THIS_MACHINE_ID);
  const preference = preferenceOf(known ? machineKey : null);
  const hint = PREFERENCE_OPTIONS.find((option) => option.value === preference)?.hint ?? null;
  return (
    <ModernRow
      title="New work goes here"
      hint={known ? hint : "Still identifying this computer…"}
      control={(
        <SettingsSelect
          ariaLabel={`How often new work goes to ${name}`}
          value={preference}
          options={PREFERENCE_OPTIONS.map(({ value, label }) => ({ value, label }))}
          disabled={!known || saving}
          onChange={(next) => {
            if (!machineKey) return;
            setSaving(true);
            void setPreference(machineKey, next)
              .then(({ synced }) => {
                // Saved here, but the phone and the other machines still read the old one.
                if (!synced) showToast({ tone: "warning", title: "Saved on this computer only", message: "Your other computers keep the old setting until you are signed in and online." });
              })
              .catch((error: unknown) => showToast({ tone: "error", title: "Couldn't save the setting", message: plainErrorText(error, `${BRAND.NAME} couldn't save the setting.`, name) }))
              .finally(() => setSaving(false));
          }}
        />
      )}
    />
  );
}

/**
 * "Let agents run checks here without asking" (`machine.checks-allowed.<key>`).
 * Default ON for your own local computers while they have comfortable memory/CPU
 * headroom; toggle OFF to always ask with a card first. Stays visible and dimmed
 * with reason for DAEX Cloud computers and signed-out accounts (`settings-map.md`).
 */
export function MachineChecksRow({
  machineKey,
  name,
  isCloud,
}: {
  machineKey: string | null;
  name: string;
  isCloud: boolean;
}): ReactNode {
  const { loaded, signedIn, failed, error, isAllowed, setAllowed } = useMachineChecksAllowed();
  const [saving, setSaving] = useState(false);
  const known = Boolean(machineKey && machineKey !== THIS_MACHINE_ID);
  const disabled = isCloud || !known || !loaded || !signedIn || failed || saving;
  const checked = !isCloud && known && loaded && signedIn && !failed && isAllowed(machineKey);
  const hint = isCloud
    ? `${BRAND.CLOUD_NAME} computers use credits, so agents always ask before running checks there.`
    : !known
      ? "Still identifying this computer…"
      : !loaded
        ? "Checking your account setting…"
        : !signedIn
          ? `Sign in to ${BRAND.NAME} to sync this across your computers.`
          : failed
            ? (error || "Couldn't load your account setting. Try again in a moment.")
            : checked
              ? "iPhone simulators and Android emulators from your other computers run here automatically while this computer has room. Still asks if it’s busy or low on memory."
              : "Always asks you with a card before agents on your other computers run simulators or emulators here.";
  return (
    <ModernRow
      anchor="checks-allowed"
      title="Let agents run checks here without asking"
      hint={hint}
      control={(
        <SettingsToggle
          checked={checked}
          disabled={disabled}
          label={`Let agents run checks on ${name} without asking`}
          onChange={(next) => {
            if (!machineKey || disabled) return;
            setSaving(true);
            void setAllowed(machineKey, next)
              .catch((error: unknown) => showToast({
                tone: "error",
                title: "Couldn't save the setting",
                message: plainErrorText(error, `${BRAND.NAME} couldn't save the setting.`, name),
              }))
              .finally(() => setSaving(false));
          }}
        />
      )}
    />
  );
}
