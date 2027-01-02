import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomInt } from "node:crypto";
import fs from "node:fs";
import { readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { captureProblem } from "../../../../shared/sentry/capture";
import { standaloneNativeHelperCandidates } from "../../native/nativeHelperPaths";
import { CopilotError } from "./copilotErrors";

/**
 * The screen control two native processes.
 *
 * The brake watches the hand. The stage draws and posts input, and asks the
 * brake's shared latch before every event. They stop each other without DAEX:
 * nothing here, and no model, is on the path from a hand to the stop.
 */

type Json = Record<string, unknown>;
export type CopilotNativeEvent = Json & { type: string };
export type CopilotReply = Json & { ok: boolean; code?: string };

export interface CopilotNative {
  /** A private folder for this session's screenshots. */
  readonly folder: string;
  brake(command: Json & { type: string }): void;
  stage(command: Json & { type: string }): void;
  /** One stage command with an answer. */
  ask(command: Json & { type: string }, timeoutMs?: number): Promise<CopilotReply>;
  dispose(): void;
}

export type CopilotNativeHandlers = {
  onEvent(event: CopilotNativeEvent): void;
  /** A process ended, so the brake or the gate is gone. */
  onLost(): void;
};
export type StartCopilotNative = (handlers: CopilotNativeHandlers) => Promise<CopilotNative>;

const BRAKE_FLAG = "--copilot-brake-v1";
const STAGE_FLAG = "--copilot-stage-v1";
/** A process that did not quit by then is ended. Long enough for the red border to fade. */
const QUIT_GRACE_MS = 1_500;

/**
 * An older helper ignores a flag it does not know and starts its normal work,
 * so a candidate is read for the flag and never started to find out.
 */
async function findHelper(name: string, flag: string): Promise<string> {
  const binaryName = process.platform === "win32" ? `${name}.exe` : name;
  const candidates: string[] = [];
  if (process.resourcesPath) candidates.push(path.join(process.resourcesPath, "native", binaryName));
  let folder = typeof __dirname === "string" ? __dirname : path.dirname(fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 7; depth++) {
    candidates.push(path.join(folder, "resources", "native", binaryName), path.join(folder, "apps", "desktop", "resources", "native", binaryName));
    folder = path.dirname(folder);
  }
  // The app's signed copy first: the person gave the macOS grants to it.
  candidates.push(...standaloneNativeHelperCandidates({ binaryName, prefer: "app" }));
  for (const candidate of new Set(candidates)) {
    const binary = await readFile(candidate).catch(() => null);
    if (binary?.includes(flag)) return candidate;
  }
  throw new CopilotError("copilot_helper_missing", "The DAEX app on this computer does not have the screen control helper. Ask the person to install or update the DAEX app.");
}

const BRAKE_PROBLEMS: Record<string, () => CopilotError> = {
  input_monitoring_required: () => new CopilotError(
    "copilot_permission_needed",
    "macOS does not let DAEX see the person's hand yet, so nothing can stop screen control. Ask them to turn on DAEX in System Settings > Privacy & Security > Input Monitoring, then start again.",
  ),
};

const RETRYABLE_CLEANUP_ERRORS = new Set(["EPERM", "EBUSY", "EACCES", "ENOTEMPTY"]);

function reportCleanupFailure(code: string, attempts: number): void {
  // Native filesystem errors include the person's private screenshot path.
  try {
    captureProblem("Screen control helper cleanup failed", {
      level: "warning", handled: true,
      fingerprint: ["cua", "copilot", "native-cleanup", code],
      tags: { code, platform: process.platform },
      extra: { attempts },
    });
  } catch {
    // A reporting failure must not interrupt shutdown.
  }
}

async function removeSessionFolder(folder: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await rm(folder, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT") return;
      if (!code || !RETRYABLE_CLEANUP_ERRORS.has(code)) return reportCleanupFailure("other", attempt);
      if (attempt >= 5) return reportCleanupFailure(code, attempt);
      // A scanner can still hold a handle briefly after both children exit.
      await new Promise<void>((resolve) => setTimeout(resolve, 50 * 2 ** (attempt - 1)).unref());
    }
  }
}

export const startCopilotNative: StartCopilotNative = async (handlers) => {
  const windows = process.platform === "win32";
  const brakePath = await findHelper("ade-capture-helper", BRAKE_FLAG);
  const stagePath = windows ? brakePath : await findHelper("ade-notch-helper", STAGE_FLAG);
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "daex-copilot-"));
  const latchPath = path.join(folder, "latch");
  let ended = false;
  let nextId = 0;
  const waiting = new Map<string, (reply: CopilotReply) => void>();
  const children = new Set<ChildProcessWithoutNullStreams>();
  let armable: (event: CopilotNativeEvent | null) => void = () => undefined;
  let closeDeadline: ReturnType<typeof setTimeout> | undefined;

  const dispose = (): void => {
    if (ended) return;
    ended = true;
    armable(null);
    for (const answer of [...waiting.values()]) answer({ ok: false, code: "not_started" });
    if (!children.size) {
      void removeSessionFolder(folder);
      return;
    }
    // Both helpers map the same latch on Windows. Even if a helper closes
    // late, leave the directory in place until its last handle is released.
    closeDeadline = setTimeout(() => reportCleanupFailure("children_open", 0), QUIT_GRACE_MS + 1_000);
    closeDeadline.unref();
    for (const child of children) {
      const timer = setTimeout(() => {
        if (child.exitCode == null && child.signalCode == null && child.pid != null) {
          try { child.kill("SIGKILL"); } catch { reportCleanupFailure("kill_failed", 0); }
        }
      }, QUIT_GRACE_MS);
      timer.unref();
      child.once("close", () => clearTimeout(timer));
      try {
        if (!child.stdin.destroyed) child.stdin.end();
      } catch {
        reportCleanupFailure("stdin_failed", 0);
      }
    }
  };

  const launch = (binary: string, flag: string, onEvent: (event: CopilotNativeEvent) => void) => {
    const child = spawn(binary, [flag], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    children.add(child);
    child.stderr.resume();
    child.stdin.on("error", () => undefined);
    const lost = () => {
      if (ended) return;
      dispose();
      handlers.onLost();
    };
    const closed = () => {
      if (!children.delete(child)) return;
      if (!ended) lost();
      else if (!children.size) {
        clearTimeout(closeDeadline);
        void removeSessionFolder(folder);
      }
    };
    child.once("close", closed);
    child.on("error", () => {
      // Failed spawn has no process to wait for. Other errors do not prove exit.
      if (child.pid == null) closed();
      else lost();
    });
    readline.createInterface({ input: child.stdout }).on("line", (line) => {
      let event: unknown;
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }
      if (!ended && event && typeof event === "object" && typeof (event as Json).type === "string") onEvent(event as CopilotNativeEvent);
    });
    return {
      child,
      send: (command: Json) => {
        if (!child.stdin.destroyed) child.stdin.write(`${JSON.stringify(command)}\n`);
      },
    };
  };

  try {
    fs.writeFileSync(latchPath, Buffer.alloc(8), { mode: 0o600, flag: "wx" });
    const tag = randomInt(1, 2 ** 47);

    const ready = new Promise<CopilotNativeEvent | null>((resolve) => {
      armable = resolve;
    });
    const brake = launch(brakePath, BRAKE_FLAG, (event) => (event.type === "brake_ready" ? armable(event) : handlers.onEvent(event)));
    const stage = launch(stagePath, STAGE_FLAG, (event) => {
      if (event.type === "result") waiting.get(String(event.id))?.(event as unknown as CopilotReply);
      else handlers.onEvent(event);
    });

    const ask: CopilotNative["ask"] = (command, timeoutMs = 10_000) => new Promise((resolve) => {
      if (ended) return resolve({ ok: false, code: "not_started" });
      const id = `q${(nextId += 1)}`;
      const finish = (reply: CopilotReply) => {
        clearTimeout(timer);
        waiting.delete(id);
        resolve(reply);
      };
      const timer = setTimeout(() => finish({ ok: false, code: "timeout" }), timeoutMs);
      waiting.set(id, finish);
      stage.send({ ...command, id });
    });

    brake.send({ type: "start", tag, latchPath });
    const timer = setTimeout(() => armable(null), 10_000);
    const answer = await ready;
    clearTimeout(timer);
    if (ended || answer?.armable !== true || !brake.child.pid) {
      throw (typeof answer?.reason === "string" ? BRAKE_PROBLEMS[answer.reason]?.() : undefined)
        ?? new CopilotError("copilot_native_failed", "The hand brake did not start, so screen control did not start either.");
    }
    stage.send({ type: "start", tag, latchPath, brakePid: brake.child.pid });
    const screens = await ask({ type: "displays" });
    if (ended || !screens.ok) {
      throw new CopilotError("copilot_native_failed", "The screen control drawing process did not answer.");
    }
    return { folder, brake: brake.send, stage: stage.send, ask, dispose };
  } catch (error) {
    dispose();
    throw error;
  }
};
