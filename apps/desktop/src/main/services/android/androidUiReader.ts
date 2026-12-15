import { spawn } from "node:child_process";
import { recordCuaFallback } from "../analytics/cuaProductAnalytics";
import { terminateProcessTree } from "../shared/processExecution";
import type { BootedDevice } from "./androidDeviceShell";
import { parseAndroidCliLayout, type ParsedUiTree } from "./androidUiTree";
import { UI_TREE_DEX } from "./uiTreeDex";

// Only the device shell interprets this constant. Keep the adb pipe open for
// the lifetime of the reader. EOF releases UiAutomation even if the host dies.
const LAUNCH = [
  "set -e",
  "dir=$(mktemp -d /data/local/tmp/daex-ui.XXXXXX)",
  'trap \'rm -f "$dir/tree.dex"; rmdir "$dir"\' EXIT',
  "read -r dex",
  'echo "$dex" | base64 -d > "$dir/tree.dex"',
  'chmod 400 "$dir/tree.dex"',
  'CLASSPATH="$dir/tree.dex" app_process / UiTree "$dir/tree.dex"',
].join("; ");

function openReader(device: BootedDevice, signal: AbortSignal, closed: (failed: boolean) => void) {
  const child = spawn(device.adbPath, ["-s", device.serial, "shell", "-T", LAUNCH], {
    windowsHide: true, stdio: "pipe",
  });
  let pending: ((value: ParsedUiTree | null) => void) | undefined;
  let buffer = "";
  let timer: NodeJS.Timeout | undefined;
  let stopping = false;
  let failed = false;
  let reason = "cua_ui_reader_exit";
  let finish!: () => void;
  const done = new Promise<void>((resolve) => { finish = resolve; });
  // Q lets the device call disconnect() before the shell exits. A broken
  // pipe still has a hard deadline. Never fall back until adb has closed.
  const stop = () => {
    if (!stopping) {
      stopping = true;
      clearTimeout(timer);
      timer = setTimeout(() => terminateProcessTree(child), 500);
      child.stdin.end("Q");
    }
    return done;
  };
  const fail = () => {
    if (!stopping) failed = true;
    void stop();
  };
  signal.addEventListener("abort", stop, { once: true });
  child.on("error", fail);
  child.once("close", () => {
    signal.removeEventListener("abort", stop);
    clearTimeout(timer);
    const unexpected = failed || !stopping;
    if (unexpected && !signal.aborted) recordCuaFallback({ surface: "android", kind: "tree", reason });
    closed(unexpected);
    stopping = true;
    pending?.(null);
    finish();
  });
  child.stdin.on("error", fail);
  // Android may only report "Killed" here. Never log shell or screen text.
  child.stderr.on("error", fail).on("data", () => {
    if (!stopping) reason = "cua_ui_reader_stderr";
  });
  child.stdout.on("error", fail);
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    if (stopping) return;
    buffer += chunk;
    if (buffer.length > 16 * 1024 * 1024 || !pending) return fail();
    if (!buffer.includes("\n")) return;
    try {
      const tree = parseAndroidCliLayout(buffer);
      buffer = "";
      clearTimeout(timer);
      pending(tree);
      pending = undefined;
      // Do not hold the single instrumentation slot indefinitely when idle.
      timer = setTimeout(stop, 60_000);
      timer.unref();
    } catch {
      reason = "cua_ui_reader_invalid";
      fail();
    }
  });
  // Keep the payload off the command line, including on Windows.
  child.stdin.write(`${UI_TREE_DEX}\n`);
  // Queue each request separately. A fresh read after input must not join
  // an earlier read, nor can a late reply be delivered to a new request.
  let tail: Promise<ParsedUiTree | null> = Promise.resolve(null);
  return {
    stop,
    read() {
      tail = tail.then(async () => {
        if (stopping || signal.aborted) {
          await stop();
          return null;
        }
        return new Promise<ParsedUiTree | null>((resolve) => {
          clearTimeout(timer);
          pending = resolve;
          // Both connect and a root lookup during an activity transition
          // can take five seconds. Dropping the pipe early makes the slower
          // CLI fallback claim the only automation slot for subsequent reads.
          timer = setTimeout(() => {
            reason = "cua_ui_reader_timeout";
            fail();
          }, 6_000);
          child.stdin.write("T");
        });
      });
      return tail;
    },
  };
}

export function createAndroidUiReaders(signal: AbortSignal) {
  const readers = new Map<string, { serial: string; reader: ReturnType<typeof openReader> }>();
  const retryAfter = new Map<string, number>();
  const release = async (laneId: string) => {
    await readers.get(laneId)?.reader.stop();
    retryAfter.delete(laneId);
  };
  return {
    release,
    async clear() {
      await Promise.all(Array.from(readers.keys(), release));
      retryAfter.clear();
    },
    async read(laneId: string, device: BootedDevice) {
      let entry = readers.get(laneId);
      if (entry && entry.serial !== device.serial) {
        await release(laneId);
        entry = readers.get(laneId);
        if (entry && entry.serial !== device.serial) return null;
      }
      if (signal.aborted || Date.now() < (retryAfter.get(laneId) ?? 0)) return null;
      if (!entry) {
        const reader = openReader(device, signal, (failed) => {
          readers.delete(laneId);
          if (failed && !signal.aborted) retryAfter.set(laneId, Date.now() + 1_000);
        });
        entry = { reader, serial: device.serial };
        readers.set(laneId, entry);
      }
      return entry.reader.read();
    },
  };
}
