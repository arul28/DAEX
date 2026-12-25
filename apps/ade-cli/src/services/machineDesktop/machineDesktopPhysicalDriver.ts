/**
 * One process of the desktop helper's physical-screen mode
 * (`ade-desktop-driver --physical-screen`, `PhysicalScreenMode.swift` or `physical.cpp`).
 *
 * Separate from the lane screens' driver client on purpose: another process,
 * another op list, no restart. When this process ends, sharing has ended. The
 * pictures come on an inherited pipe (fd 3), never on a loopback port another
 * program could read.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { Readable } from "node:stream";
import type { Logger } from "../../../../desktop/src/main/services/logging/logger";
import { physicalDriverBinary } from "../../../../desktop/src/main/services/shared/shareScreen";
import { physicalConsentPath, rememberPhysicalConsent } from "./machineDesktopPhysicalConsent";

const REQUEST_TIMEOUT_MS = 20_000;
/** How long a closed helper may take to lift buttons and leave before it is killed. */
const EXIT_GRACE_MS = 1_500;

export class PhysicalDriverError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "PhysicalDriverError";
    this.code = code;
  }
}

export type PhysicalDriverEvent = { event: string } & Record<string, unknown>;

export type PhysicalDriver = {
  /** Startup snapshot only. Query physical.hello again on an existing session. */
  initialHello?: Record<string, unknown>;
  canSetCursor?: boolean;
  liveDrag?: boolean;
  request(op: string, fields?: Record<string, unknown>): Promise<Record<string, unknown>>;
  onEvent(listener: (event: PhysicalDriverEvent) => void): void;
  onExit(listener: () => void): void;
  /** The framed H.264 records, as bytes. */
  onVideo(listener: (chunk: Buffer) => void): void;
  /** Resolves once the process is gone; kills it when it does not leave. */
  close(): Promise<void>;
};

export type PhysicalDriverEnv = {
  adeDir: string;
  logger: Pick<Logger, "info" | "warn">;
};

/**
 * ScreenCaptureKit's daemon tells its clients apart by executable path, and two
 * helpers on one path interrupt each other (see `macDesktopDriverClient.ts`),
 * so this mode runs from its own copy.
 */
function ownCopy(source: string, adeDir: string): string {
  const target = path.join(adeDir, "machine-desktop", "physical", path.basename(source));
  const from = fs.statSync(source);
  try {
    const current = fs.statSync(target);
    if (current.size === from.size && current.mtimeMs === from.mtimeMs) return target;
  } catch {
    // No copy yet.
  }
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const staging = `${target}.${process.pid}.tmp`;
  fs.copyFileSync(source, staging, fs.constants.COPYFILE_FICLONE);
  fs.chmodSync(staging, 0o700);
  fs.utimesSync(staging, from.atime, from.mtime);
  fs.renameSync(staging, target);
  return target;
}

/** Start the native screen helper only after preserving the local sharing decision. */
export async function startPhysicalDriver(env: PhysicalDriverEnv): Promise<PhysicalDriver> {
  const source = physicalDriverBinary();
  if (!source) throw new PhysicalDriverError("unsupported", "This computer has no screen sharing helper.");
  rememberPhysicalConsent(env.adeDir);
  const child = spawn(
    process.platform === "win32" ? source : ownCopy(source, env.adeDir),
    ["--physical-screen", "--consent-file", physicalConsentPath(env.adeDir)],
    { stdio: ["pipe", "pipe", "pipe", "pipe"], windowsHide: true },
  );
  const pending = new Map<string, { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  const events: Array<(event: PhysicalDriverEvent) => void> = [];
  const exits: Array<() => void> = [];
  const videos: Array<(chunk: Buffer) => void> = [];
  let nextId = 0;
  let exited = false;
  let buffer = "";

  let settleExit: () => void = () => {};
  const exitPromise = new Promise<void>((resolve) => { settleExit = resolve; });
  const onGone = (): void => {
    if (exited) return;
    exited = true;
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new PhysicalDriverError("exited", "Screen sharing ended."));
    }
    pending.clear();
    settleExit();
    for (const listener of exits) listener();
  };
  child.on("exit", onGone);
  child.on("error", (error) => {
    env.logger.warn("machine_desktop.physical_helper_failed", { error: error.message });
    onGone();
  });
  // A write after the process left is an EPIPE here, and `exit` already says it.
  child.stdin.on("error", () => {});
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    for (const line of chunk.split("\n")) {
      if (line.trim()) env.logger.info("machine_desktop.physical_helper", { line: line.slice(0, 500) });
    }
  });
  const video = child.stdio[3] as Readable;
  video.on("error", () => {});
  video.on("data", (chunk: Buffer) => { for (const listener of videos) listener(chunk); });

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (typeof message.event === "string") {
        for (const listener of events) listener(message as PhysicalDriverEvent);
        continue;
      }
      const entry = typeof message.id === "string" ? pending.get(message.id) : undefined;
      if (!entry) continue;
      pending.delete(message.id as string);
      clearTimeout(entry.timer);
      if (message.ok === true) {
        entry.resolve((message.result ?? {}) as Record<string, unknown>);
      } else {
        const error = (message.error ?? {}) as { code?: unknown; message?: unknown };
        entry.reject(new PhysicalDriverError(
          typeof error.code === "string" ? error.code : "internal_error",
          typeof error.message === "string" ? error.message : "Screen sharing failed.",
        ));
      }
    }
  });

  const driver: PhysicalDriver = {
    request(op, fields = {}) {
      if (exited) return Promise.reject(new PhysicalDriverError("exited", "Screen sharing ended."));
      const id = String(++nextId);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new PhysicalDriverError("timeout", "This computer did not answer in time."));
        }, REQUEST_TIMEOUT_MS);
        timer.unref?.();
        pending.set(id, { resolve, reject, timer });
        child.stdin.write(`${JSON.stringify({ ...fields, id, op })}\n`);
      });
    },
    onEvent(listener) { events.push(listener); },
    onExit(listener) { if (exited) listener(); else exits.push(listener); },
    onVideo(listener) { videos.push(listener); },
    async close() {
      if (exited) return;
      child.stdin.end();
      const kill = setTimeout(() => child.kill("SIGKILL"), EXIT_GRACE_MS);
      await exitPromise;
      clearTimeout(kill);
    },
  };
  try {
    // A helper from before this mode ignores the flag and would answer as the
    // lane driver: it does not know this op, so it is closed, not used.
    const hello = await driver.request("physical.hello");
    driver.canSetCursor = hello.canSetCursor === true;
    driver.liveDrag = hello.liveDrag === true;
    if (hello.protocol !== 1) throw new PhysicalDriverError("unknown_op", "protocol");
    driver.initialHello = hello;
  } catch (error) {
    await driver.close();
    if (error instanceof PhysicalDriverError && error.code === "unknown_op") {
      throw new PhysicalDriverError("unsupported", "This version of the desktop helper cannot share the screen. Update DAEX on this computer.");
    }
    throw error;
  }
  return driver;
}
