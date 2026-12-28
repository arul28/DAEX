import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { OpenProjectBinding } from "../../../shared/types";
import type {
  AndroidSdkInstallState,
  AndroidSystemImageEntry,
  AndroidSystemImageInventory,
} from "../../../shared/types/androidEmulator";
import { showToast } from "../app/toast/toastStore";
import { logRendererDebugEvent } from "../../lib/debugLog";
import { isWebClientMode } from "../../lib/webClientMode";
import { describeAndroidError, type AndroidErrorDescription } from "./androidDeviceState";
import { formatAndroidBytes } from "../../../shared/androidFormat";

/**
 * The picker's System images section: the list from the lane's machine, an
 * install on the machine's one SDK install job, and a removal.
 *
 * It reads only while the section is open. Progress arrives as
 * `android.sdk.install` events; while an install runs, a state read every few
 * seconds covers a lost event (as the setup card does). Every call takes the
 * pin, so a lane on another machine lists and changes that machine's images.
 */

const RUNNING_STATE_READ_MS = 3_000;

type ImageJob = { jobId: string; id: string; name: string };

// A read may race newer progress. Only a finish for that same running job can supersede it.
function canApplySnapshot(
  before: AndroidSdkInstallState | null,
  current: AndroidSdkInstallState | null,
  next: AndroidSdkInstallState,
) {
  return before === current || (current?.state === "running" && next.state !== "idle"
    && next.state !== "running" && next.jobId === current.jobId);
}

export type AndroidSystemImages = {
  inventory: AndroidSystemImageInventory | null;
  loading: boolean;
  /** The last read failure. */
  error: AndroidErrorDescription | null;
  /** The last install, cancel or remove refusal. */
  actionError: AndroidErrorDescription | null;
  install: AndroidSdkInstallState;
  /** The image the running install is for. */
  installingId: string | null;
  /** The image an install or a removal is being sent for. */
  sending: string | null;
  refresh: () => void;
  startInstall: (entry: AndroidSystemImageEntry, acceptedLicenseIds: string[]) => Promise<boolean>;
  cancelInstall: () => void;
  remove: (entry: AndroidSystemImageEntry, confirmedInUse: boolean) => Promise<void>;
  clearActionError: () => void;
};

export function useAndroidSystemImages(pin: OpenProjectBinding | null, open: boolean): AndroidSystemImages {
  const api = window.ade?.androidEmulator ?? null;
  const pinRef = useRef(pin);
  pinRef.current = pin;
  const pinKey = pin?.key ?? null;
  const [inventory, setInventory] = useState<AndroidSystemImageInventory | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<AndroidErrorDescription | null>(null);
  const [actionError, setActionError] = useState<AndroidErrorDescription | null>(null);
  const [install, setInstall] = useState<AndroidSdkInstallState>({ state: "idle" });
  const [installingId, setInstallingId] = useState<string | null>(null);
  const [sending, setSending] = useState<string | null>(null);
  const readSeq = useRef(0);
  const installingRef = useRef<ImageJob | null>(null);
  const pending = useRef<Map<string, AndroidSdkInstallState> | null>(null);
  const latest = useRef<AndroidSdkInstallState | null>(null);
  const machine = useRef(0);

  // Invalidate even a round trip back to the same pin and clear the old machine before paint.
  useLayoutEffect(() => {
    setInventory(null);
    setLoading(false);
    setError(null);
    setActionError(null);
    setSending(null);
    setInstall({ state: "idle" });
    setInstallingId(null);
    return () => {
      machine.current++;
      readSeq.current++;
      latest.current = null;
      installingRef.current = null;
      pending.current = null;
    };
  }, [pinKey]);

  // The installer is shared with SDK setup and every window on this machine.
  // Only the install reply or an inventory snapshot can link an image to a job.
  const observe = useCallback((next: AndroidSdkInstallState, snapshot?: AndroidSystemImageInventory) => {
    const jobId = next.state === "idle" ? null : next.jobId;
    const previous = latest.current;
    if (next.state === "running" && previous && previous.state !== "idle"
      && previous.state !== "running" && previous.jobId === jobId) return;
    latest.current = next;
    setInstall(next);
    // A fresh poll can find a different job after a missed finish. Never transfer the label.
    if (installingRef.current?.jobId !== jobId) installingRef.current = null;
    if (next.state === "running") {
      if (!installingRef.current && snapshot?.installingId && !pending.current) {
        const id = snapshot.installingId;
        const name = snapshot.images.find((image) => image.id === id)?.name ?? id;
        installingRef.current = { jobId: next.jobId, id, name };
      }
      setInstallingId(installingRef.current?.id ?? null);
      return;
    }
    if (jobId) pending.current?.set(jobId, next);
    const job = installingRef.current;
    installingRef.current = null;
    setInstallingId(null);
    if (job && next.state === "done") {
      showToast({ id: "android-image-installed", tone: "success", title: `Installed ${job.name}`, message: "New devices can use it now." });
    } else if (job && next.state === "failed") {
      setActionError(describeAndroidError(`${next.error.code}: ${next.error.message}`));
    }
  }, []);

  const read = useCallback(async () => {
    if (!api) return;
    const seq = ++readSeq.current;
    const atRead = latest.current;
    setLoading(true);
    try {
      const next = await api.listSystemImages({}, pinRef.current);
      if (seq !== readSeq.current) return;
      setInventory(next);
      setError(null);
      const current = latest.current;
      if (canApplySnapshot(atRead, current, next.install)) {
        observe(next.install, next);
      } else if (current?.state === "running" && next.install.state === "running" && current.jobId === next.install.jobId) {
        // Progress can arrive before this machine's first inventory identifies the image.
        observe(current, next);
      }
    } catch (caught) {
      if (seq !== readSeq.current) return;
      setError(describeAndroidError(caught));
    } finally {
      if (seq === readSeq.current) setLoading(false);
    }
  }, [api, observe]);

  useEffect(() => {
    if (open) void read();
  }, [open, pinKey, read]);

  const settle = useCallback((next: AndroidSdkInstallState) => {
    observe(next);
    if (next.state !== "running") void read();
  }, [observe, read]);

  useEffect(() => {
    if (!api || !open) return undefined;
    const target = machine.current;
    return api.onEvent((event) => {
      if (target !== machine.current) return;
      if (event.type === "android.sdk.install") {
        const job = installingRef.current;
        if (!job || (event.install.state !== "idle" && event.install.jobId === job.jobId)) settle(event.install);
      } else if (event.type === "android.inventory.changed" && !installingRef.current) void read();
    }, pinRef.current);
    // Keyed on the machine, not the pin object.
  }, [api, open, pinKey, read, settle]);

  const runningJobId = install.state === "running" ? install.jobId : null;
  useEffect(() => {
    if (!api || !open || !runningJobId) return undefined;
    const target = machine.current;
    let cancelled = false;
    const timer = window.setInterval(() => {
      const atPoll = latest.current;
      void api.getSdkInstallState({}, pinRef.current).then((next) => {
        if (!cancelled && machine.current === target && canApplySnapshot(atPoll, latest.current, next)) settle(next);
      }).catch((caught: unknown) => {
        // The next event or read answers; keep the failure in the debug log.
        logRendererDebugEvent("android.system_image_install_state_failed", { error: caught instanceof Error ? caught.message : String(caught) });
      });
    }, RUNNING_STATE_READ_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [api, open, pinKey, runningJobId, settle]);

  const startInstall = useCallback(async (entry: AndroidSystemImageEntry, acceptedLicenseIds: string[]) => {
    if (!api || pending.current || pinKey !== (pinRef.current?.key ?? null)) return false;
    const target = machine.current;
    // A fast job can finish before its start reply identifies which completion belongs here.
    const early = new Map<string, AndroidSdkInstallState>();
    pending.current = early;
    setSending(entry.id);
    setActionError(null);
    try {
      const request = {
        id: entry.id,
        acceptedLicenseIds,
        ...(isWebClientMode() ? { acceptedLicense: true } : {}),
      };
      const next = await api.installSystemImage(request, pinRef.current);
      if (machine.current !== target) return false;
      if (next.state !== "idle") {
        installingRef.current = { jobId: next.jobId, id: entry.id, name: entry.name };
        settle(early.get(next.jobId) ?? next);
      }
      return true;
    } catch (caught) {
      if (machine.current === target) setActionError(describeAndroidError(caught));
      return false;
    } finally {
      if (machine.current === target) {
        pending.current = null;
        setSending(null);
      }
    }
  }, [api, pinKey, settle]);

  const cancelInstall = useCallback(() => {
    if (!api || pinKey !== (pinRef.current?.key ?? null)) return;
    const target = machine.current;
    const atCancel = latest.current;
    if (atCancel?.state !== "running" || atCancel.jobId !== runningJobId) return;
    void api.cancelSdkInstall({}, pinRef.current).then((next) => {
      if (machine.current === target && canApplySnapshot(atCancel, latest.current, next)) settle(next);
    }).catch((caught: unknown) => {
      if (machine.current === target && latest.current?.state === "running" && latest.current.jobId === runningJobId) {
        setActionError(describeAndroidError(caught));
      }
    });
  }, [api, pinKey, runningJobId, settle]);

  const remove = useCallback(async (entry: AndroidSystemImageEntry, confirmedInUse: boolean) => {
    if (!api || pinKey !== (pinRef.current?.key ?? null)) return;
    const target = machine.current;
    setSending(entry.id);
    setActionError(null);
    try {
      const result = await api.removeSystemImage({ id: entry.id, confirmedInUse }, pinRef.current);
      if (machine.current === target && result.removed) {
        const freed = result.freedBytes ? ` · ${formatAndroidBytes(result.freedBytes)} freed` : "";
        showToast({ id: "android-image-removed", tone: "success", title: `Removed ${entry.name}${freed}` });
      }
    } catch (caught) {
      if (machine.current === target) setActionError(describeAndroidError(caught));
    } finally {
      if (machine.current === target) {
        setSending(null);
        void read();
      }
    }
  }, [api, pinKey, read]);

  return {
    inventory,
    loading,
    error,
    actionError,
    install,
    installingId,
    sending,
    refresh: () => void read(),
    startInstall,
    cancelInstall,
    remove,
    clearActionError: () => setActionError(null),
  };
}
