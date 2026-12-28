import { createHash } from "node:crypto";
import fs from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { isCodedError } from "../../../../desktop/src/shared/codedError";
import path from "node:path";
import type { WorkspaceBinding } from "../../../../desktop/src/shared/types/workspaceSync";
import { defaultAdeHome } from "../../../../desktop/src/main/services/remoteWork/remoteWorkCopyService";
import { createRemoteWorkspacePeer } from "../../../../desktop/src/main/services/remoteWork/workspaceRelay";
import { createLocalWorkspacePeer, createWorkspaceSession } from "../../../../desktop/src/main/services/remoteWork/workspaceSession";
import type { AgentMachineBridge, MachineCallRequest } from "./agentMachineBridge";
import { readWorkspaceGrants } from "./workspaceGrants";
import { remoteActionResult } from "./agentRemoteRpc";

type Bridge = Pick<AgentMachineBridge, "call">;
type Context = {
  bridge: Bridge;
  call: Pick<MachineCallRequest, "machine" | "scope" | "caller" | "timeoutMs">;
  setup: boolean;
  setupKey?: string;
  root: string;
  adeHome?: string;
  owner: string;
  remoteWork: Record<string, unknown>;
  valid: () => boolean;
  warn: (message: string) => void;
};

const digest = (parts: string[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
export function sourceWorkspaceId(owner: string, root: string): string {
  return digest([owner, fs.realpathSync.native(root)]);
}
const sessions = new WeakMap<Bridge, Map<string, ReturnType<typeof start>>>();
const IDLE_MS = 30 * 60_000;

// The caller's brain owns the watchers. CLI sockets are short lived and several
// can use the same checkout at once. Never keep a socket's notifier or grant.
function start(initial: Context, id: string, key: string, forget: () => void) {
  const { root, bridge } = initial;
  const { head, branch, fetchRef } = initial.remoteWork;
  const home = initial.adeHome ?? defaultAdeHome();
  const readPolicy = () => readWorkspaceGrants(home, initial.owner, initial.call.machine);
  const policy = readPolicy();
  const grants = JSON.stringify(policy);
  function checkGrants() {
    if (JSON.stringify(readPolicy()) !== grants) {
      throw Object.assign(new Error("Workspace permissions changed. Reopen the workspace to continue."), { code: "grants_changed" });
    }
  }
  const binding: WorkspaceBinding = {
    id,
    setupKey: initial.setupKey,
    policy,
    kind: typeof head === "string" && /^[0-9a-f]{40,64}$/i.test(head) ? "git" : "folder",
    ...(typeof head === "string" ? { head } : {}),
    ...(typeof branch === "string" ? { branch } : {}),
    ...(typeof fetchRef === "string" ? { fetchRef } : {}),
  };
  let active = initial;
  const actors = new Map([[initial.call.caller.chatSessionId, initial]]);
  const terminals = new Map<string, string | null>();
  const hasOwner = () => {
    if (active.valid()) return true;
    for (const [id, context] of actors) {
      if (context.valid()) {
        active = context;
        return true;
      }
      actors.delete(id);
    }
    return false;
  };
  let lastUsed = Date.now();
  let closed = false;
  let session: ReturnType<typeof createWorkspaceSession> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> | undefined;
  let dirty = false;
  let backoff = 1000;
  let nextPoll = 0;
  let retry = 0;

  const request = async (payload: Record<string, unknown>) => {
    if (closed || !hasOwner()) throw new Error("This session no longer owns the workspace.");
    // Stop an in-progress upload if a grant is revoked during transfer.
    if (policy && (payload.type === "stage" || payload.type === "apply")) checkGrants();
    const { machine, scope, caller, timeoutMs } = active.call;
    const answer = await bridge.call({
      machine, scope, caller, timeoutMs, wake: false,
      method: "ade/actions/call",
      params: { name: "work_copy_file", arguments: { op: "workspace", binding, request: payload } },
    });
    if (answer.machine.machineKey !== machine) throw new Error("The workspace target changed during transfer.");
    const result = remoteActionResult(answer.result);
    // A quiet long-lived server still owns its watcher. Polls never wake
    // the machine or count as paid activity.
    if (payload.type === "scan" && result?.activeShell === true) lastUsed = Date.now();
    return result;
  };
  async function openWorkspace() {
    const deadline = Date.now() + 10 * 60_000;
    for (;;) {
      try {
        return await request({ type: "open" });
      } catch (error) {
        if (!isCodedError(error, "work_copy_preparing") || Date.now() >= deadline) throw error;
        await delay(2000);
      }
    }
  }
  const close = () => {
    if (closed) return;
    closed = true;
    if (timer) clearTimeout(timer);
    session?.close();
    actors.clear();
    terminals.clear();
    forget();
  };
  const arm = (delay: number) => {
    if (closed) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      if (preparation) return arm(1000);
      if (Date.now() - lastUsed >= IDLE_MS || !hasOwner()) return close();
      void sync(dirty && !retry && Date.now() < nextPoll).catch((error: unknown) => {
        if (isCodedError(error, "workspace_git_busy")) return arm(1000);
        if (isCodedError(error, "grants_changed")) return close();
        if (++retry === 1) active.warn(String(error));
        if (retry >= 5 && terminals.size === 0) return close();
        arm(Math.min(30_000, 1000 * 2 ** Math.min(retry, 5)));
      });
    }, delay);
    timer.unref?.();
  };
  const sync = (watcher = false, fresh = false): Promise<void> => {
    if (running) return running;
    if (timer) clearTimeout(timer);
    dirty = false;
    const reconcile = async () => {
      checkGrants();
      if (!session) {
        const opened = await openWorkspace();
        if (!opened || (opened.kind !== "git" && opened.kind !== "folder") || typeof opened.fresh !== "boolean") {
          throw new Error("The other computer didn't open a workspace. Update DAEX on both computers.");
        }
        binding.kind = opened.kind;
        // Only a verified borrowed runner can reattach across machine keys.
        // A fresh installation has a new record, so it cannot inherit old deletes.
        if (typeof opened.lineage !== "string" || !/^[a-f0-9]{64}$/.test(opened.lineage)) {
          throw new Error("The other computer did not identify the workspace copy. Update DAEX before syncing.");
        }
        binding.lineage = opened.lineage;
        const history = digest([initial.setup ? id : key, opened.lineage]);
        const stateDir = path.join(initial.adeHome ?? defaultAdeHome(), "remote-work", "sources", history);
        const local = createLocalWorkspacePeer({
          root, stateDir, policy,
          onDirty: () => {
            dirty = true;
            if (!running) arm(60);
          },
        });
        session = createWorkspaceSession({
          local, remote: createRemoteWorkspacePeer(request), stateDir, policy, fresh: opened.fresh,
        });
      }
      if (watcher && !fresh && await session.consumeLocalEcho()) return;
      const result = await session.sync(fresh ? { fresh: true } : undefined);
      retry = 0;
      if (result.conflicts.length) {
        throw new Error(`Both computers changed ${result.conflicts.slice(0, 5).join(", ")}. Kept local files and saved runner changes in ${result.conflictDir}. Review both versions, set "resolve" to "local" or "runner" in the matching JSON file, then sync again.`);
      }
      if (result.sent || result.received) {
        lastUsed = Date.now();
        backoff = 1000;
      } else {
        backoff = Math.min(15_000, backoff * 2);
      }
      nextPoll = Date.now() + backoff;
    };
    running = reconcile().catch(async (error) => {
      if (!isCodedError(error, "workspace_not_open") || closed) throw error;
      session?.close();
      session = undefined;
      delete binding.lineage;
      await reconcile();
    }).finally(() => {
      running = undefined;
      arm(dirty ? 60 : retry ? Math.min(30_000, 1000 * 2 ** retry) : Math.max(0, nextPoll - Date.now()));
    });
    return running;
  };

  let preparation: Promise<void> | undefined;
  return {
    binding,
    close,
    machine: initial.call.machine,
    terminals,
    grantsCurrent: () => JSON.stringify(readPolicy()) === grants,
    async prepare(context: Context, setup: boolean) {
      active = context;
      actors.set(context.call.caller.chatSessionId, context);
      lastUsed = Date.now();
      while (preparation) {
        await preparation.catch(() => undefined);
      }
      if (closed) throw new Error("This session no longer owns the workspace.");
      binding.setupKey = context.setupKey;
      preparation = (async () => {
        // An edit may have arrived since a background scan started.
        if (running) await running;
        await sync(false, true);
        if (setup && binding.kind === "git") {
          const result = await request({ type: "setup" });
          if (result?.state === "failed") throw new Error(String(result.error ?? "Runner setup failed."));
        }
      })().catch((error) => {
        if (!session || terminals.size === 0 || isCodedError(error, "grants_changed")) close();
        throw error;
      }).finally(() => { preparation = undefined; });
      return preparation;
    },
    flush: async () => {
      if (closed) return;
      if (running) await running;
      await sync(false, true);
    },
  };
}

/** Only the initiating session can consume its shell completion barrier.
 * A failed sync never retries the command. A later terminal read may retry
 * reconciliation if the previous reply or file transfer was interrupted. */
export async function flushFinishedWorkspaceShell(bridge: Bridge, machine: string, actor: string, terminalId: string) {
  for (const workspace of sessions.get(bridge)?.values() ?? []) {
    if (workspace.machine !== machine || workspace.terminals.get(terminalId) !== actor) continue;
    await workspace.flush();
    workspace.terminals.delete(terminalId);
    return;
  }
}

export function disposeSourceWorkspaces(bridge: Bridge): void {
  const pool = sessions.get(bridge);
  if (!pool) return;
  sessions.delete(bridge);
  for (const workspace of pool.values()) workspace.close();
}

export async function prepareSourceWorkspace(context: Context) {
  const { bridge, call, owner, remoteWork } = context;
  const root = fs.realpathSync.native(context.root);
  const id = sourceWorkspaceId(owner, root);
  const key = digest([call.machine, JSON.stringify(call.scope), id]);
  let pool = sessions.get(bridge);
  if (!pool) sessions.set(bridge, pool = new Map());
  let workspace = pool.get(key);
  if (remoteWork.sync === "discard") {
    throw new Error("A shared workspace cannot be reset while another command may still be using it. Resolve outstanding runner edits first.");
  }
  if (remoteWork.sync === "none") {
    // Existing copy only. The host must never bootstrap or reset on this path.
    return { binding: workspace?.binding ?? { id, kind: typeof remoteWork.head === "string" ? "git" : "folder" }, flush: undefined, trackShell: undefined };
  }
  if (workspace && !workspace.grantsCurrent()) {
    workspace.close();
    workspace = undefined;
  }
  if (!workspace) {
    workspace = start({ ...context, root }, id, key, () => pool.delete(key));
    pool.set(key, workspace);
  }
  await workspace.prepare(context, context.setup);
  const terminals = workspace.terminals;
  return {
    binding: workspace.binding,
    flush: workspace.flush,
    trackShell: (id: string) => {
      terminals.set(id, call.caller.chatSessionId);
      if (terminals.size > 1024) terminals.delete(terminals.keys().next().value!);
    },
  };
}
