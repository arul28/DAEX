/**
 * Whether the code running now belongs to an `ipcMain.handle` call that is
 * still in flight, so `ipcCapture` reports it if it fails.
 *
 * A brain answering such a call leaves the report to the desktop, which knows
 * the IPC channel; a call main makes on its own (a focus reconcile, project
 * recovery, a handoff) is reported by the brain, because nothing else will.
 * Async work keeps the scope it was started in, so a poll or event pump a
 * handler starts would carry it forever; the scope ends when the handler does.
 */
import { AsyncLocalStorage } from "node:async_hooks";

/** The last foreground step entered by this particular invocation. */
export type CloudLaneProgress = {
  phase: "dispatch" | "access" | "provider" | "read_catalog" | "cancel_move_wait"
    | "copy_files" | "resolve_origin" | "pending_start" | "git_preflight" | "found_launch"
    | "brain" | "server_read" | "server_cancel" | "pipeline_wait" | "cleanup";
};

/** Last step entered by this caller, even when registration or connection is shared. */
export type SyncReadProgress = {
  method: "sync.checkReachability" | "sync.listDevices";
  phase: "dispatch" | "register" | "connect" | "request" | "service";
};

const scope = new AsyncLocalStorage<{ open: boolean; progress?: CloudLaneProgress; syncRead?: SyncReadProgress }>();

export function markSyncReadPhase(method: string, phase: SyncReadProgress["phase"]): void {
  const call = scope.getStore();
  if (call?.open && call.syncRead?.method === method) call.syncRead.phase = phase;
}

export function markCloudLanePhase(phase: CloudLaneProgress["phase"]): void {
  const call = scope.getStore();
  if (call?.open && call.progress) call.progress.phase = phase;
}

export async function runInCapturedIpcCall<T>(
  fn: () => T | Promise<T>,
  progress?: CloudLaneProgress,
  syncRead?: SyncReadProgress,
): Promise<T> {
  const call = { open: true, progress, syncRead };
  try {
    return await scope.run(call, fn);
  } finally {
    call.open = false;
  }
}

export function isInCapturedIpcCall(): boolean {
  return scope.getStore()?.open === true;
}

/**
 * The `ade/actions/call` param that tells the brain the desktop reports this
 * call's failure. Spread into the request; absent outside a captured IPC call.
 */
export function callerReportsFailureParam(): { callerReportsFailure?: true } {
  return isInCapturedIpcCall() ? { callerReportsFailure: true } : {};
}
