import { Check, ExclamationMark, X } from "@phosphor-icons/react";
import { BRAND } from "../../../../shared/brand";
import { machineScopePin } from "../../../../shared/machineScope";
import { THIS_MACHINE_NAME } from "../../../../shared/machineIdentity";
import { useBrainRepair } from "../../../hooks/useBrainRepair";
import { formatBytes } from "../../../lib/format";
import { resourceUsageDetails } from "../../../lib/resourcePressure";
import { adeWordmarkSrc } from "../../ui/AdeWordmark";
import { MachineMemoryPanel } from "../../machineStress/MachineMemoryPanel";
import { AdeCliLine } from "../AdeCliSection";
import { BackgroundServiceRow } from "../BackgroundServiceSection";
import { SkyWindow } from "../art/SettingsSky";
import { BrainRepairButton } from "../BrainRepairButton";
import { DatabaseCopiesLine } from "../DatabaseCopiesSection";
import { DiagnosticsSharingLine } from "../DiagnosticsSharingSection";
import { ResetAdeRow } from "../ResetAdeSection";
import { useHealthData } from "../health/useHealthData";
import { ModernRows, SettingsLead, SettingsMoreRow } from "../primitives";
import { formatDurationMs, responseHealth, serviceMemory } from "../storage/storageView";
import { typicalResponseMs, useServiceResponse } from "./useServiceResponse";

/** Above this a small request feels slow. */
const SLOW_MS = 400;
const DIAGNOSTICS = { diagnostics: true } as const;

/**
 * Settings → Repair & reset: how this computer's background service answers
 * right now, the button that repairs it, and the few tools for when something
 * is wrong. Always this computer: every read here is plain IPC.
 */
export function RepairPage() {
  const { readings, recheck } = useServiceResponse();
  const typical = typicalResponseMs(readings);
  const last = readings[readings.length - 1] ?? null;
  const data = useHealthData(null, true, DIAGNOSTICS);
  const repair = useBrainRepair(() => {
    recheck();
    void data.loadDiagnostics();
  });
  const day = responseHealth(data.diagnostics.runtimeHealth);
  const state = last == null ? "reading" : last.ms == null ? "silent" : typical != null && typical > SLOW_MS ? "slow" : "ok";
  const today = day == null ? null
    : day.slow === 0 && !day.failed ? "No slow or failed answers in the last day."
      : `In the last day, ${day.slow} ${day.slow === 1 ? "answer was" : "answers were"} slow${day.p95Ms != null ? ` (up to about ${formatDurationMs(day.p95Ms)})` : ""}${day.failed ? ` and ${day.failed} failed` : ""}.`;
  return (
    <div className="ade-settings-stack">
      <div id="diagnostics" data-settings-anchor="diagnostics">
        <SettingsLead
          window={<SkyWindow><DaexState state={state} /></SkyWindow>}
          fact={{
            reading: "Checking…",
            ok: `${BRAND.NAME} is healthy`,
            slow: `${BRAND.NAME} answers slowly`,
            silent: `${BRAND.NAME}'s service doesn't answer`,
          }[state]}
          sub={[
            typical != null && state !== "silent" ? `Answers in ${formatDurationMs(typical)}.` : state === "silent" ? "Repair restarts it. Your chats and lanes stay." : null,
            today,
          ].filter(Boolean).join(" ")}
          action={repair.available ? <BrainRepairButton repair={repair} height={30} /> : (
            <button type="button" className="ade-modern-btn" disabled title={`This build of ${BRAND.NAME} can't repair the service.`}>Repair</button>
          )}
        />
      </div>

      <ModernRows>
        <MemoryLine {...data.diagnostics} />
        <BackgroundServiceRow />
        <AdeCliLine />
        <DiagnosticsSharingLine />
        <DatabaseCopiesLine />
      </ModernRows>

      <ModernRows>
        <ResetAdeRow />
      </ModernRows>
    </div>
  );
}

/** DAEX's own icon, with how it is doing on its corner. */
function DaexState({ state }: { state: "reading" | "ok" | "slow" | "silent" }) {
  return (
    <span className="ade-daex-art" aria-hidden>
      <img src={adeWordmarkSrc("dark")} alt="" draggable={false} />
      {state === "reading" ? null : (
        <span className="ade-art-badge" data-state={state === "ok" ? "ok" : state === "slow" ? "warn" : "crit"}>
          {state === "ok" ? <Check size={18} weight="bold" /> : state === "slow" ? <ExclamationMark size={18} weight="bold" /> : <X size={17} weight="bold" />}
        </span>
      )}
    </span>
  );
}

/** What uses this computer's memory, closed with DAEX's own share on it. */
function MemoryLine({ usage, usageReady }: ReturnType<typeof useHealthData>["diagnostics"]) {
  const own = serviceMemory(usage);
  const total = typeof usage?.totalMemoryMB === "number" && usage.totalMemoryMB > 0 ? usage.totalMemoryMB * 1024 * 1024 : null;
  return (
    <SettingsMoreRow
      title="Memory"
      value={own ? `${BRAND.NAME} uses ${formatBytes(own.bytes)}${total ? ` of ${formatBytes(total)}` : ""}` : usageReady ? null : "…"}
      entryIds={["machines.memory"]}
      anchor="memory"
    >
      <MachineMemoryPanel pin={machineScopePin({ kind: "this", name: THIS_MACHINE_NAME })} machineName={THIS_MACHINE_NAME} />
      {usage ? resourceUsageDetails(usage).map((detail) => <p key={detail} className="ade-modern-muted">{detail}</p>) : null}
    </SettingsMoreRow>
  );
}
