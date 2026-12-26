import React from "react";
import { BRAND } from "../../../../shared/brand";
import type { OpenProjectBinding } from "../../../../shared/types";
import type { MaintenanceRunReport, StorageCleanupTarget } from "../../../../shared/types/storage";
import { isAdeAvailable } from "../../../lib/adeAvailability";
import { useStableBinding } from "../../../state/laneMachineRouting";
import { showToast, type ToastTone } from "../../app/toast/toastStore";
import type { HealthData } from "../health/useHealthData";
import { useLaneReclaim } from "../lanes/useLaneReclaim";
import { StorageCleanupDialog, type SafeCleanupPlanConfig } from "./StorageCleanupDialog";
import { buildSafeCleanupPlan, maintenanceOutcome } from "./storageView";
import { useStorageBytes } from "./useStorageBytes";

/** One storage result at a time: a new outcome replaces the last in place. */
const STORAGE_TOAST_ID = "settings-storage-result";

export type CleanupRequest = { title: string; intro: string; targets: StorageCleanupTarget[] };

const EMPTY_TARGETS: StorageCleanupTarget[] = [];

function getRunMaintenanceNow(): ((pin: OpenProjectBinding) => Promise<MaintenanceRunReport>) | undefined {
  const fn = window.ade?.storage?.runMaintenanceNow;
  return isAdeAvailable(fn) ? fn : undefined;
}

function getCompressNow(): ((pin: OpenProjectBinding) => Promise<{ filesCompressed: number; savedBytes: number }>) | undefined {
  const fn = window.ade?.storage?.compressNow;
  return isAdeAvailable(fn) ? fn : undefined;
}

/**
 * Everything Disk space can do on the machine shown (`pin`): clear what is
 * safe, remove picked files, free up a lane, compress old history. `dialogs`
 * goes on the page once.
 */
export function useStorageActions(data: HealthData, pin: OpenProjectBinding | null) {
  const { bytes: storageBytes, platform } = useStorageBytes();
  const { snapshot, laneIdByKey } = data.storage;
  const { loadStorage, loadDiagnostics } = data;
  const [cleanup, setCleanup] = React.useState<CleanupRequest | null>(null);
  const [safeOpen, setSafeOpen] = React.useState(false);
  const [compressing, setCompressing] = React.useState(false);

  // A rebuilt pin is the same machine: held by its key.
  const machine = useStableBinding(pin);
  const runMaintenanceBridge = React.useMemo(() => getRunMaintenanceNow(), []);
  const runMaintenanceNow = React.useMemo<(() => Promise<MaintenanceRunReport>) | undefined>(
    () => (runMaintenanceBridge && machine ? () => runMaintenanceBridge(machine) : undefined),
    [machine, runMaintenanceBridge],
  );
  const compressNow = React.useMemo(() => getCompressNow(), []);

  const notify = React.useCallback((message: string, tone: ToastTone = "success") => {
    showToast({ id: STORAGE_TOAST_ID, title: message, tone, durationMs: 4500 });
  }, []);

  const refresh = React.useCallback(() => {
    void loadStorage({ force: true, silent: true });
    void loadDiagnostics();
  }, [loadDiagnostics, loadStorage]);

  const plan = React.useMemo(
    () => (snapshot ? buildSafeCleanupPlan(snapshot, laneIdByKey, { maintenance: Boolean(runMaintenanceNow) }) : null),
    [snapshot, laneIdByKey, runMaintenanceNow],
  );

  const safeConfig = React.useMemo<SafeCleanupPlanConfig | null>(() => {
    if (!plan) return null;
    return {
      alsoRuns: plan.alsoRuns,
      keeps: plan.keeps,
      confirmLabel: "Clear safely",
      ...(runMaintenanceNow
        ? {
            runMaintenance: runMaintenanceNow,
            // The run finishes in the background, often after the dialog
            // closed: its result is a toast, and the page re-reads what it freed.
            onMaintenanceDone: (report: MaintenanceRunReport) => {
              const outcome = maintenanceOutcome(report, platform);
              notify(outcome.message, outcome.failed ? "warning" : "success");
              refresh();
            },
            onMaintenanceFailed: ({ stillRunning }) => {
              notify(
                stillRunning
                  ? `${BRAND.NAME}'s tidy-up is taking a while; it may still finish in the background`
                  : `${BRAND.NAME}'s tidy-up didn't finish; it runs again on its own every day`,
                "warning",
              );
              refresh();
            },
          }
        : {}),
    };
  }, [notify, plan, platform, refresh, runMaintenanceNow]);

  const compress = compressNow && machine
    ? async () => {
        setCompressing(true);
        try {
          const result = await compressNow(machine);
          notify(result.filesCompressed > 0
            ? `Compressed ${result.filesCompressed} ${result.filesCompressed === 1 ? "file" : "files"}, saved ${storageBytes(result.savedBytes)}`
            : "Nothing was ready to compress");
          refresh();
        } catch (err) {
          notify(err instanceof Error ? err.message : "Could not compress history", "error");
        } finally {
          setCompressing(false);
        }
      }
    : null;

  const reclaim = useLaneReclaim(machine, refresh, { alreadyArchived: true });

  const dialogs = (
    <>
      <StorageCleanupDialog
        open={cleanup != null}
        title={cleanup?.title ?? ""}
        intro={cleanup?.intro}
        targets={cleanup?.targets ?? EMPTY_TARGETS}
        onClose={() => setCleanup(null)}
        onCleaned={refresh}
      />
      {safeConfig && plan ? (
        <StorageCleanupDialog
          open={safeOpen}
          title="Clear safely"
          intro={`${BRAND.NAME} removes files it can make again or no longer needs, then tidies its own data.`}
          targets={plan.fsTargets}
          plan={safeConfig}
          onClose={() => setSafeOpen(false)}
          onCleaned={refresh}
        />
      ) : null}
      {reclaim.dialog}
    </>
  );

  return {
    plan,
    canClear: Boolean(plan && (plan.fsTargets.length > 0 || runMaintenanceNow)),
    openClear: () => {
      setSafeOpen(true);
      // The preview measures now; re-measure the page too, so its button
      // catches up with the size the preview shows.
      void loadStorage({ force: true, silent: true });
    },
    request: setCleanup,
    freeUpLane: (laneId: string) => void reclaim.open(laneId),
    compress,
    compressing,
    dialogs,
  };
}
