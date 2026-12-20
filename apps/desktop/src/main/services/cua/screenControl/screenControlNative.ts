import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomInt } from "node:crypto";
import fs from "node:fs";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { standaloneNativeHelperCandidates } from "../../native/nativeHelperPaths";
import { ScreenControlError } from "./screenControlErrors";

/**
 * The screen control two native processes.
 *
 * The brake watches the hand. The stage draws and posts input, and asks the
 * brake's shared latch before every event. They stop each other without DAEX:
 * nothing here, and no model, is on the path from a hand to the stop.
 */

type Json = Record<string, unknown>;
export type ScreenControlNativeEvent = Json & { type: string };
export type ScreenControlReply = Json & { ok: boolean; code?: string };

export interface ScreenControlNative {
  /** A private folder for this session's screenshots. */
  readonly folder: string;
  /** Resolved native stage helper path & SHA-256 fingerprint for build provenance. */
  readonly stagePath?: string;
  readonly stageSha256?: string;
  readonly brakePath?: string;
  brake(command: Json & { type: string }): void;
  stage(command: Json & { type: string }): void;
  /** One stage command with an answer. */
  ask(command: Json & { type: string }, timeoutMs?: number): Promise<ScreenControlReply>;
  dispose(): void;
}

export type ScreenControlNativeHandlers = {
  onEvent(event: ScreenControlNativeEvent): void;
  /** A process ended, so the brake or the gate is gone. */
  onLost(): void;
};
export type StartScreenControlNative = (handlers: ScreenControlNativeHandlers) => Promise<ScreenControlNative>;

const BRAKE_FLAG = "--screen-control-brake-v1";
const STAGE_FLAG = "--screen-control-stage-v1";
/** A process that did not quit by then is ended. Long enough for the red border to fade. */
const QUIT_GRACE_MS = 1_500;

/**
 * An older helper ignores a flag it does not know and starts its normal work,
 * so a candidate is read for the flag and never started to find out.
 */
async function findHelper(name: string, flag: string): Promise<string> {
  const binaryName = process.platform === "win32" ? `${name}.exe` : name;
  const candidates: string[] = [];
  if (flag === STAGE_FLAG && process.env.DAEX_SCREEN_CONTROL_STAGE_HELPER) {
    candidates.push(process.env.DAEX_SCREEN_CONTROL_STAGE_HELPER);
  }
  if (process.resourcesPath) candidates.push(path.join(process.resourcesPath, "native", binaryName));
  candidates.push(path.join(process.cwd(), "apps", "desktop", "resources", "native", binaryName));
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
  throw new ScreenControlError("screen_control_helper_missing", "The DAEX app on this computer does not have the screen control helper. Ask the person to install or update the DAEX app.");
}

const BRAKE_PROBLEMS: Record<string, () => ScreenControlError> = {
  input_monitoring_required: () => new ScreenControlError(
    "screen_control_permission_needed",
    "macOS does not let DAEX see the person's hand yet, so nothing can stop screen control. Ask them to turn on DAEX in System Settings > Privacy & Security > Input Monitoring, then start again.",
  ),
};

export const startScreenControlNative: StartScreenControlNative = async (handlers) => {
  const windows = process.platform === "win32";
  const brakePath = await findHelper("ade-capture-helper", BRAKE_FLAG);
  const stagePath = windows ? brakePath : await findHelper("ade-notch-helper", STAGE_FLAG);
  const stageSha256 = await readFile(stagePath)
    .then((buf) => createHash("sha256").update(buf).digest("hex").slice(0, 16))
    .catch(() => undefined);
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "daex-screen-control-"));
  const latchPath = path.join(folder, "latch");
  fs.writeFileSync(latchPath, Buffer.alloc(8), { mode: 0o600, flag: "wx" });
  const tag = randomInt(1, 2 ** 47);

  let ended = false;
  let nextId = 0;
  const waiting = new Map<string, (reply: ScreenControlReply) => void>();
  const children: ChildProcessWithoutNullStreams[] = [];

  const dispose = (): void => {
    if (ended) return;
    ended = true;
    for (const answer of [...waiting.values()]) answer({ ok: false, code: "not_started" });
    for (const child of children) {
      if (!child.stdin.destroyed) child.stdin.end();
      const timer = setTimeout(() => {
        if (child.exitCode == null && child.signalCode == null) child.kill("SIGKILL");
      }, QUIT_GRACE_MS);
      timer.unref();
      child.once("close", () => clearTimeout(timer));
    }
    fs.rmSync(folder, { recursive: true, force: true });
  };

  const launch = (binary: string, flag: string, onEvent: (event: ScreenControlNativeEvent) => void) => {
    const child = spawn(binary, [flag], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    children.push(child);
    child.stderr.resume();
    child.stdin.on("error", () => undefined);
    const lost = () => {
      if (ended) return;
      dispose();
      handlers.onLost();
    };
    child.once("error", lost);
    child.once("close", lost);
    readline.createInterface({ input: child.stdout }).on("line", (line) => {
      let event: unknown;
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }
      if (!ended && event && typeof event === "object" && typeof (event as Json).type === "string") onEvent(event as ScreenControlNativeEvent);
    });
    return {
      child,
      send: (command: Json) => {
        if (!child.stdin.destroyed) child.stdin.write(`${JSON.stringify(command)}\n`);
      },
    };
  };

  let armable: (event: ScreenControlNativeEvent | null) => void = () => undefined;
  const ready = new Promise<ScreenControlNativeEvent | null>((resolve) => {
    armable = resolve;
  });
  const brake = launch(brakePath, BRAKE_FLAG, (event) => (event.type === "brake_ready" ? armable(event) : handlers.onEvent(event)));
  const stage = launch(stagePath, STAGE_FLAG, (event) => {
    if (event.type === "result") waiting.get(String(event.id))?.(event as unknown as ScreenControlReply);
    else handlers.onEvent(event);
  });

  const ask: ScreenControlNative["ask"] = (command, timeoutMs = 10_000) => new Promise((resolve) => {
    if (ended) return resolve({ ok: false, code: "not_started" });
    const id = `q${(nextId += 1)}`;
    const finish = (reply: ScreenControlReply) => {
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
  brake.child.once("close", () => armable(null));
  const answer = await ready;
  clearTimeout(timer);
  if (ended || answer?.armable !== true || !brake.child.pid) {
    dispose();
    throw (typeof answer?.reason === "string" ? BRAKE_PROBLEMS[answer.reason]?.() : undefined)
      ?? new ScreenControlError("screen_control_native_failed", "The hand brake did not start, so screen control did not start either.");
  }
  stage.send({ type: "start", tag, latchPath, brakePid: brake.child.pid });
  const screens = await ask({ type: "displays" });
  if (!screens.ok) {
    dispose();
    throw new ScreenControlError("screen_control_native_failed", "The screen control drawing process did not answer.");
  }
  return { folder, stagePath, stageSha256, brakePath, brake: brake.send, stage: stage.send, ask, dispose };
};
