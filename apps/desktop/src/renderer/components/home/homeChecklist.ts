import { useCallback, useEffect, useMemo, useState } from "react";
import { HOME_CHECKLIST_STEPS, type HomeChecklistStep } from "../../../shared/types/productAnalytics";
import { getAiStatusCached } from "../../lib/aiDiscoveryCache";
import { accountReadStamp, isAccountReadCurrent } from "../../state/accountScopedStorage";
import { captureHomeChecklist } from "./homeAnalytics";
import { readCloudNothingSignedIn } from "./useCloudNothingSignedIn";

const STORAGE_KEY = "ade.home.checklist.v1";
/** A read that takes longer than this counts as "to do" for now; the step still ticks when it answers. */
const READ_WAIT_MS = 4_000;

/** What this browser or computer keeps for one account: the ticked steps, and whether the list was closed. */
type StoredChecklist = { done: HomeChecklistStep[]; dismissed: boolean };

function readStored(key: string): StoredChecklist | null {
  try {
    const value = JSON.parse(window.localStorage.getItem(key) ?? "null") as { done?: unknown; dismissed?: unknown } | null;
    if (!value || !Array.isArray(value.done)) return null;
    const done = value.done;
    return { done: HOME_CHECKLIST_STEPS.filter((step) => done.includes(step)), dismissed: value.dismissed === true };
  } catch {
    return null;
  }
}

function writeStored(key: string, value: StoredChecklist): void {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Only this window keeps it then.
  }
}

/** Runs `read` now, and again when the window is used again or `subscribe` says something changed. */
function useStepRead(
  scope: string | null,
  read: () => Promise<boolean | null>,
  subscribe?: (refresh: () => void) => (() => void) | undefined,
): boolean | null {
  const [answer, setAnswer] = useState<{ scope: string; done: boolean } | null>(null);
  useEffect(() => {
    if (!scope) return undefined;
    let latest = 0;
    const refresh = () => {
      const request = ++latest;
      const stamp = accountReadStamp();
      // A failed read says nothing: the step keeps what it had.
      void Promise.resolve().then(read).catch(() => null).then((done) => {
        if (request === latest && done != null && isAccountReadCurrent(stamp)) setAnswer({ scope, done });
      });
    };
    refresh();
    window.addEventListener("focus", refresh);
    const unsubscribe = subscribe?.(refresh);
    return () => {
      latest = -1;
      window.removeEventListener("focus", refresh);
      unsubscribe?.();
    };
  }, [read, scope, subscribe]);
  return answer?.scope === scope ? answer.done : null;
}

/** An AI sign-in or key of the person's own: on their account on the web, on this computer on the desktop. */
async function readOwnPlan(web: boolean): Promise<boolean | null> {
  const nothing = web ? await readCloudNothingSignedIn() : (await getAiStatusCached({ projectRoot: null })).freeModels?.nothingSignedIn;
  return nothing == null ? null : !nothing;
}
const readWebPlan = () => readOwnPlan(true);
const readDesktopPlan = () => readOwnPlan(false);
const onPlanChange = (refresh: () => void) => window.ade?.providerLogins?.onChanged?.(refresh);

/** A phone paired with this computer. */
async function readPhone(): Promise<boolean | null> {
  const devices = await window.ade?.sync?.listDevices?.();
  return devices ? devices.some((device) => device.deviceType === "phone") : null;
}
const onPhoneChange = (refresh: () => void) => window.ade?.sync?.onEvent?.((event) => {
  if (event.type === "sync-status" && event.snapshot.connectedPeers.some((peer) => peer.deviceType === "phone")) refresh();
});

export type HomeChecklist = {
  steps: readonly HomeChecklistStep[];
  done: ReadonlySet<HomeChecklistStep>;
  /** Every step was read (or took too long): before this, the list must not show steps as "to do". */
  ready: boolean;
  /** With projects on Home: the list still has a place there. */
  stays: boolean;
  dismiss: () => void;
};

/**
 * The new first page's "Get started" list. A step ticks from real state and then stays ticked. The list
 * begins on an empty Home, and stays after the first project until every step is done or it is closed.
 * `hasProject` and `hasDesktopApp` are null until the page knows.
 */
export function useHomeChecklist({ userId, web, emptyHome, hasProject, hasDesktopApp }: {
  /** Null for an account on the classic page: then nothing is read. */
  userId: string | null;
  web: boolean;
  emptyHome: boolean;
  hasProject: boolean | null;
  hasDesktopApp: boolean | null;
}): HomeChecklist {
  const key = userId ? `${STORAGE_KEY}:${userId}` : null;
  const [held, setHeld] = useState<{ key: string; value: StoredChecklist } | null>(null);
  const stored = useMemo(() => (!key ? null : held?.key === key ? held.value : readStored(key)), [held, key]);
  const save = useCallback((value: StoredChecklist) => {
    if (!key) return;
    writeStored(key, value);
    setHeld({ key, value });
  }, [key]);

  const steps = useMemo<HomeChecklistStep[]>(() => ["project", "plan", web ? "app" : "phone"], [web]);
  const finished = steps.every((step) => stored?.done.includes(step));
  const active = key != null && !finished && !(stored?.dismissed && !emptyHome) && (emptyHome || stored != null);
  const plan = useStepRead(active && !stored?.done.includes("plan") ? key : null, web ? readWebPlan : readDesktopPlan, onPlanChange);
  const phone = useStepRead(active && !web && !stored?.done.includes("phone") ? key : null, readPhone, onPhoneChange);

  const [waitedFor, setWaitedFor] = useState<string | null>(null);
  useEffect(() => {
    if (!active || !key) return undefined;
    const timer = window.setTimeout(() => setWaitedFor(key), READ_WAIT_MS);
    return () => window.clearTimeout(timer);
  }, [active, key]);

  const now: Record<HomeChecklistStep, boolean | null> = { project: hasProject, plan, app: hasDesktopApp, phone };
  const doneList = steps.filter((step) => stored?.done.includes(step) || now[step] === true);
  const doneKey = doneList.join();
  const ready = finished || waitedFor === key || steps.every((step) => doneList.includes(step) || now[step] != null);

  useEffect(() => {
    if (!active || !ready) return;
    const done = HOME_CHECKLIST_STEPS.filter((step) => doneKey.split(",").includes(step));
    // What was done before the list first showed is no step of this person's here: it ticks without an event.
    if (!stored) {
      save({ done, dismissed: false });
      return;
    }
    const fresh = done.filter((step) => !stored.done.includes(step));
    if (!fresh.length) return;
    for (const step of fresh) captureHomeChecklist({ outcome: "completed", step });
    save({ ...stored, done: HOME_CHECKLIST_STEPS.filter((step) => done.includes(step) || stored.done.includes(step)) });
  }, [active, doneKey, ready, save, stored]);

  const done = useMemo(() => new Set(HOME_CHECKLIST_STEPS.filter((step) => doneKey.split(",").includes(step))), [doneKey]);
  const dismiss = useCallback(() => {
    captureHomeChecklist({ outcome: "dismissed" });
    save({ done: stored?.done ?? [], dismissed: true });
  }, [save, stored]);

  const stays = !emptyHome && stored != null && !stored.dismissed && !finished;
  return useMemo(() => ({ steps, done, ready, stays, dismiss }), [dismiss, done, ready, stays, steps]);
}
