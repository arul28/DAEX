import React from "react";
import { adeCloudBinding } from "../../shared/adeCloud/binding";
import { normalizeGitRemoteIdentity } from "../../shared/crossMachineHandoff";
import { cloudLaneLifeAvailable } from "../components/cloudLane/cloudLaneActions";
import { originUrlForBinding } from "../components/lanes/laneMachines";
import { ipcErrorMessage } from "../lib/format";
import { useAppStore } from "./appStore";
import { useAdeCloudEnabled } from "./cloudAccess";
import type { CopyRead } from "./everyCopyRead";

/**
 * DAEX Cloud's part of a list that `useEveryCopyRead` reads from every computer
 * (Deleted & Archived): the open project's cloud lanes whose computer is asleep
 * or gone, from the account, with nothing woken. Its pin is the DAEX Cloud
 * binding, which reaches no computer: an action on one of its rows is the
 * account's (`isAdeCloudBinding`). Null while DAEX Cloud is off, for a project
 * with no remote, and until the first answer when there is nothing to show.
 */
export function useCloudCopyRead<T>(read: (origin: string) => Promise<T>): { cloud: CopyRead<T> | null; reload: () => void } {
  const enabled = useAdeCloudEnabled();
  const binding = useAppStore((state) => state.projectBinding);
  const origin = enabled && cloudLaneLifeAvailable() ? normalizeGitRemoteIdentity(originUrlForBinding(binding)) : null;
  const [answer, setAnswer] = React.useState<{ origin: string; value: T | null; error: string | null } | null>(null);
  const seq = React.useRef(0);
  const readRef = React.useRef(read);
  readRef.current = read;

  const reload = React.useCallback(() => {
    const current = ++seq.current;
    if (!origin) return;
    readRef.current(origin).then(
      (value) => {
        if (seq.current === current) setAnswer({ origin, value, error: null });
      },
      // A failed read again keeps the rows it had.
      (error: unknown) => {
        if (seq.current === current) setAnswer((prev) => ({ origin, value: prev?.origin === origin ? prev.value : null, error: ipcErrorMessage(error) || "Something went wrong." }));
      },
    );
  }, [origin]);
  React.useEffect(() => {
    reload();
    return () => { seq.current += 1; };
  }, [reload]);

  const pin = React.useMemo(() => (origin ? adeCloudBinding({ accountProjectId: origin, displayName: origin, gitOriginUrl: origin }) : null), [origin]);
  const cloud = React.useMemo(
    () => (pin && answer && answer.origin === origin ? { pin, machineName: pin.runtimeName, value: answer.value, error: answer.error, done: true } : null),
    [answer, origin, pin],
  );
  return { cloud, reload };
}
