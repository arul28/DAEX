import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, ArrowsOutLineVertical, Broom } from "@phosphor-icons/react";
import { formatCloudGb, percentOf } from "../../../../shared/adeCloud";
import { BRAND } from "../../../../shared/brand";
import { cloudComputerRestartOf } from "../../../../shared/cloudComputerChange";
import { cloudMacPhaseOf } from "../../../../shared/cloudMac";
import { cloudSizeShortLabel } from "../../../../shared/cloudTiers";
import { laneDisplayName } from "../../../../shared/laneDisplayName";
import { isAdeAvailable } from "../../../lib/adeAvailability";
import { formatAgo } from "../../../lib/format";
import { CloudMachineHeroLive } from "../../cloudLane/machineCard/CloudMachineCard";
import { cloudLanePower, type CloudLanePower } from "../../cloudLane/cloudLaneStatus";
import { CloudCity, type CityItem } from "./CloudCity";
import type { DashLane } from "./cloudDashboardModel";

/*
 * Settings › DAEX Cloud's "What uses the disk" view of one lane: the machine
 * card's hero and inspector, the disk's parts as a city and a list, with
 * Clear caches and Grow disk. Read from the list and the computer's last
 * idle measure; it never wakes the computer.
 */

/** The hero's mark, from the machine the list read: an update reads "Updating…", a stop or a deletion under way is never a wake. */
function dashLanePower(lane: DashLane): CloudLanePower {
  const machine = lane.machine;
  if (lane.state === "updating") return "waking";
  if (!machine) return lane.state === "awake" ? "awake" : lane.state === "failed" ? "trouble" : "asleep";
  if (machine.state === "deleting") return "stopping";
  const macPhase = machine.os === "mac" ? cloudMacPhaseOf(machine.mac, machine.status) : null;
  return cloudLanePower({ state: machine.state, waking: false, resting: false, online: false, macPhase, unavailable: lane.unavailable != null });
}

/** What uses a lane's disk, as its computer last measured itself while awake. */
export function CloudLookInside({ lane, now, busy, onBack, onClear, onGrowDisk }: {
  lane: DashLane;
  now: number;
  busy: boolean;
  onBack: () => void;
  onClear: () => void;
  /** Opens the size dialog at its disk; null where Grow disk isn't offered. */
  onGrowDisk: (() => void) | null;
}) {
  const usage = lane.usage;
  const [selectedPart, setSelectedPart] = useState<string | null>(null);
  const items = useMemo<CityItem[]>(() => (usage?.items ?? []).map((part, index) => ({
    key: `${part.kind}:${index}`,
    name: part.label,
    sub: `${formatCloudGb(part.gb)}${part.clearable ? ", can clear" : ""}`,
    aria: `${part.label}, ${formatCloudGb(part.gb)}${part.clearable ? ", safe to clear" : ""}`,
    detail: [formatCloudGb(part.gb), ...(part.clearable ? ["Safe to clear"] : [])],
    size: part.gb,
    rank: 1,
    awake: lane.state === "awake",
    old: false,
  })), [usage, lane.state]);
  const clearableGb = (usage?.items ?? []).filter((part) => part.clearable).reduce((total, part) => total + part.gb, 0);
  const total = usage?.totalGb ?? 0;
  const capacity = lane.isMac ? lane.machine?.mac?.drive.sizeGb ?? 0 : lane.diskGb;
  const canClear = clearableGb > 0 && isAdeAvailable(window.ade.cloud?.clearCaches) && lane.state !== "failed";
  const backRef = useRef<HTMLButtonElement | null>(null);
  useLayoutEffect(() => {
    backRef.current?.focus({ preventScroll: true });
    backRef.current?.closest("section")?.scrollIntoView({ block: "start" });
  }, []);
  return (
    <div className="adecd-inside" role="region" aria-label={`Inside ${laneDisplayName(lane)}`}>
      <header className="adecd-inside-head">
        <button ref={backRef} type="button" className="kit-btn" onClick={onBack}><ArrowLeft size={16} /> All cloud computers</button>
        <h2 data-ph-mask=""><span>{lane.noLane ? "Computer" : "Lane"}</span>{laneDisplayName(lane)}</h2>
      </header>
      {/* The Dusk machine card's hero and inspector: what it is, its live CPU, memory and disk (read while this view shows; never a wake). */}
      {lane.instanceId ? (
        <CloudMachineHeroLive
          instanceId={lane.instanceId}
          os={lane.isMac ? "mac" : "linux"}
          power={dashLanePower(lane)}
          macPhase={lane.machine?.os === "mac" ? cloudMacPhaseOf(lane.machine.mac, lane.machine.status) : null}
          laneName={laneDisplayName(lane)}
          box={lane.machine}
          inspector
          storage={false}
          restart={lane.machine ? cloudComputerRestartOf(lane.machine) : null}
          unavailable={lane.unavailable != null}
          signedOut={lane.machine?.signedOut === true}
          deleting={lane.machine?.state === "deleting"}
        />
      ) : null}
      <div className="adecd-inside-top">
        <strong>What uses the disk</strong>
        <span className="adecd-grow" />
        <span className="adecd-hint">{usage ? `Measured ${formatAgo(usage.measuredAt, now)}` : "Not measured yet"}</span>
        {canClear ? (
          <button type="button" className="kit-btn" data-size="sm" disabled={busy} onClick={onClear}><Broom size={12} />{busy ? "Clearing…" : `Clear ${formatCloudGb(clearableGb)} of caches`}</button>
        ) : null}
        {onGrowDisk ? (
          <button type="button" className="kit-btn" data-size="sm" disabled={busy} onClick={onGrowDisk}><ArrowsOutLineVertical size={12} />Grow disk</button>
        ) : null}
      </div>
      {!lane.isMac && lane.diskGb > 0 ? (
        <p className="adecd-lead adecd-disk-size">
          <strong>{formatCloudGb(lane.diskGb)} allocated</strong>
          {lane.tier?.diskMaxGb != null ? ` · ${formatCloudGb(lane.tier.diskMaxGb)} maximum on ${cloudSizeShortLabel(lane.tier)}` : null}
          {canClear ? " · Clearing caches frees space without shrinking the disk." : null}
        </p>
      ) : null}
      {usage && items.length ? (
        <div className="adecd-inside-body">
          <div className="adecd-citycard adecd-inside-city">
            <CloudCity items={items} selectedKey={selectedPart} onSelect={setSelectedPart} label={`What uses the disk of ${laneDisplayName(lane)}`} compact stars={false} maxLabels={0} />
          </div>
          <ul className="adecd-parts">
            {usage.items.map((part, index) => (
              <li key={`${part.kind}:${index}`} data-selected={selectedPart === items[index]?.key || undefined}>
                <span>{part.label}{part.clearable ? <span className="kit-tag" data-tone="ok">Safe to clear</span> : null}</span>
                <span className="kit-meter"><span style={{ width: `${percentOf(part.gb, total)}%` }} /></span>
                <span className="kit-num">{formatCloudGb(part.gb)}</span>
              </li>
            ))}
            <li className="adecd-parts-total">
              {formatCloudGb(total)}{capacity > 0 ? ` of ${formatCloudGb(capacity)}` : ""} used when measured {formatAgo(usage.measuredAt, now)}
            </li>
          </ul>
        </div>
      ) : (
        <p className="adecd-empty">
          {usage
            ? `${laneDisplayName(lane)}'s files use ${formatCloudGb(total)}, too little to break down. Its computer measures again while it is awake and idle; ${BRAND.NAME} doesn't wake it to look.`
            : `${laneDisplayName(lane)}'s computer measures its disk while it is awake and idle, at most every few hours. Its first measure shows here then. ${BRAND.NAME} doesn't wake it to look.`}
        </p>
      )}
    </div>
  );
}
