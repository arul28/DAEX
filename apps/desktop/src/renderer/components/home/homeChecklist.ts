import { useCallback, useEffect, useMemo, useState } from "react";
import { HOME_CHECKLIST_STEPS, type HomeChecklistStep } from "../../../shared/types/productAnalytics";
import { getAiStatusCached } from "../../lib/aiDiscoveryCache";
import { readHasAccountKey } from "../../hooks/useConnectionPreferences";
import { accountReadStamp, isAccountReadCurrent } from "../../state/accountScopedStorage";
import { captureHomeChecklist } from "./homeAnalytics";
import { readCloudNothingSignedIn } from "./useCloudNothingSignedIn";

const STORAGE_KEY = "ade.home.checklist.v1";
/** A read that takes longer than this counts as "to do" for now; the step still ticks when it answers. */
const READ_WAIT_MS = 4_000;

/**
 * What this browser or computer keeps for one account: the ticked steps, and whether the list was closed.
 * `unread`: steps with no answer yet when the list began. One that turns out done was done before it.
 */
type StoredChecklist = { done: HomeChecklistStep[]; dismissed: boolean; unread?: HomeChecklistStep[] };

function readStored(key: string): StoredChecklist | null {
  try {
    const value = JSON.parse(window.localStorage.getItem(key) ?? "null") as { done?: unknown; dismissed?: unknown; unread?: unknown } | null;
    if (!value || !Array.isArray(value.done)) return null;
    const stepsOf = (list: unknown) => HOME_CHECKLIST_STEPS.filter((step) => Array.isArray(list) && list.includes(step));
    return { done: stepsOf(value.done), dismissed: value.dismissed === true, unread: stepsOf(value.unread) };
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

/** Whether this account's list began here and has no project yet; null when it never began here. */
export function homeChecklistAwaitsProject(userId: string): boolean | null {
  const stored = readStored(`${STORAGE_KEY}:${userId}`);
  // The list can be closed only beside a project.
  return stored ? !stored.dismissed && !stored.done.includes("project") : null;
}

/**
 * Runs `read` now, and again when the window is used again or `subscribe` says something changed.
 * `done` stays null while nothing could tell; `settled` once a read ended, whatever it said.
 */
function useStepRead(
  scope: string | null,
  read: (changed: boolean) => Promise<boolean | null>,
  subscribe?: (refresh: () => void) => (() => void) | undefined,
): { done: boolean | null; settled: boolean } {
  const [answer, setAnswer] = useState<{ scope: string; done: boolean | null } | null>(null);
  useEffect(() => {
    if (!scope) return undefined;
    let latest = 0;
    const refresh = (changed: boolean) => {
      const request = ++latest;
      const stamp = accountReadStamp();
      // A failed read says nothing: the step keeps what it had.
      void Promise.resolve(changed).then(read).catch(() => null).then((done) => {
        if (request !== latest || !isAccountReadCurrent(stamp)) return;
        setAnswer((last) => (done == null && last?.scope === scope ? last : { scope, done }));
      });
    };
    const again = () => refresh(false);
    again();
    window.addEventListener("focus", again);
    const unsubscribe = subscribe?.(() => refresh(true));
    return () => {
      latest = -1;
      window.removeEventListener("focus", again);
      unsubscribe?.();
    };
  }, [read, scope, subscribe]);
  const current = answer?.scope === scope ? answer : null;
  return { done: current?.done ?? null, settled: current != null };
}

/** An AI plan of the person's own: a sign-in (on their account on the web, on this computer on the desktop) or an API key. */
async function readOwnPlan(web: boolean, changed: boolean): Promise<boolean | null> {
  const [nothing, key] = await Promise.all([
    (web ? readCloudNothingSignedIn(changed) : getAiStatusCached({ projectRoot: null }).then((status) => status.freeModels?.nothingSignedIn ?? null))
      .catch(() => null),
    readHasAccountKey().catch(() => null),
  ]);
  if (nothing === false || key) return true;
  return nothing === true && key === false ? false : null;
}
const readWebPlan = (changed: boolean) => readOwnPlan(true, changed);
const readDesktopPlan = (changed: boolean) => readOwnPlan(false, changed);
const onPlanChange = (refresh: () => void) => {
  const offLogins = window.ade?.providerLogins?.onChanged?.(refresh);
  const offKeys = window.ade?.cloud?.onCloudSignInChanged?.(refresh);
  return () => {
    offLogins?.();
    offKeys?.();
  };
};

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

  const now: Record<HomeChecklistStep, boolean | null> = { project: hasProject, plan: plan.done, app: hasDesktopApp, phone: phone.done };
  const settled: Record<HomeChecklistStep, boolean> = {
    project: hasProject != null, plan: plan.settled, app: hasDesktopApp != null, phone: phone.settled,
  };
  const doneList = steps.filter((step) => stored?.done.includes(step) || now[step] === true);
  const doneKey = doneList.join();
  const ready = finished || waitedFor === key || steps.every((step) => doneList.includes(step) || settled[step]);
  const unreadKey = steps.filter((step) => !doneList.includes(step) && now[step] == null).join();

  useEffect(() => {
    if (!active || !ready) return;
    const done = HOME_CHECKLIST_STEPS.filter((step) => doneKey.split(",").includes(step));
    // What was done before the list first showed is no step of this person's here: it ticks without an event.
    const unread = HOME_CHECKLIST_STEPS.filter((step) => unreadKey.split(",").includes(step));
    if (!stored) {
      save({ done, dismissed: false, unread });
      return;
    }
    const before = stored.unread ?? [];
    const stillUnread = before.filter((step) => unread.includes(step));
    const fresh = done.filter((step) => !stored.done.includes(step));
    if (!fresh.length && stillUnread.length === before.length) return;
    for (const step of fresh) if (!before.includes(step)) captureHomeChecklist({ outcome: "completed", step });
    save({
      ...stored,
      done: HOME_CHECKLIST_STEPS.filter((step) => done.includes(step) || stored.done.includes(step)),
      unread: stillUnread,
    });
  }, [active, doneKey, ready, save, stored, unreadKey]);

  const done = useMemo(() => new Set(HOME_CHECKLIST_STEPS.filter((step) => doneKey.split(",").includes(step))), [doneKey]);
  const dismiss = useCallback(() => {
    captureHomeChecklist({ outcome: "dismissed" });
    save({ done: stored?.done ?? [], dismissed: true });
  }, [save, stored]);

  const stays = !emptyHome && stored != null && !stored.dismissed && !finished;
  return useMemo(() => ({ steps, done, ready, stays, dismiss }), [dismiss, done, ready, stays, steps]);
}
