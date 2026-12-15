import { spawn } from "node:child_process";
import type { BootedDevice } from "./androidDeviceShell";
import { parseAndroidCliLayout, type ParsedUiTree } from "./androidUiTree";
import { UI_TREE_DEX } from "./uiTreeDex";

// Only the device shell interprets this constant. Keep the adb pipe open for
// the lifetime of the reader. EOF releases UiAutomation even if the host dies.
const LAUNCH = [
  "set -e",
  "dir=$(mktemp -d /data/local/tmp/daex-ui.XXXXXX)",
  'trap \'rm -f "$dir/tree.dex"; rmdir "$dir"\' EXIT',
  `echo '${UI_TREE_DEX}' | base64 -d > "$dir/tree.dex"`,
  'chmod 400 "$dir/tree.dex"',
  'CLASSPATH="$dir/tree.dex" app_process / UiTree "$dir/tree.dex"',
].join("; ");

function openReader(device: BootedDevice, signal: AbortSignal, closed: () => void) {
  const child = spawn(device.adbPath, ["-s", device.serial, "shell", "-T", LAUNCH], {
    windowsHide: true, stdio: "pipe",
  });
  let pending: ((value: ParsedUiTree | null) => void) | undefined;
  let stopped = false;
  let buffer = "";
  let timer: NodeJS.Timeout | undefined;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    signal.removeEventListener("abort", stop);
    clearTimeout(timer);
    child.stdin.end();
    if (child.exitCode === null) child.kill();
    pending?.(null);
    closed();
  };
  signal.addEventListener("abort", stop, { once: true });
  child.on("error", stop);
  child.once("close", stop);
  child.stdin.on("error", stop);
  child.stderr.resume();
  child.stdout.on("error", stop);
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    buffer += chunk;
    if (buffer.length > 16 * 1024 * 1024 || !pending) return stop();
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
      stop();
    }
  });
  // Serialize requests. A fresh read after input must never join an earlier
  // read, and a timeout must retire the pipe before any late reply arrives.
  let tail: Promise<ParsedUiTree | null> = Promise.resolve(null);
  let first = true;
  return {
    stop,
    read() {
      tail = tail.then(() => new Promise<ParsedUiTree | null>((resolve) => {
        if (stopped || signal.aborted) return resolve(null);
        clearTimeout(timer);
        pending = resolve;
        timer = setTimeout(stop, first ? 2_000 : 750);
        first = false;
        child.stdin.write("T");
      }));
      return tail;
    },
  };
}

export function createAndroidUiReaders(signal: AbortSignal) {
  const readers = new Map<string, { serial: string; reader: ReturnType<typeof openReader> }>();
  const retryAfter = new Map<string, number>();
  const release = (laneId: string) => {
    readers.get(laneId)?.reader.stop();
    retryAfter.delete(laneId);
  };
  return {
    release,
    clear() {
      for (const lane of readers.keys()) release(lane);
      retryAfter.clear();
    },
    async read(laneId: string, device: BootedDevice) {
      if (signal.aborted || Date.now() < (retryAfter.get(laneId) ?? 0)) return null;
      let entry = readers.get(laneId);
      if (entry?.serial !== device.serial) {
        release(laneId);
        const reader = openReader(device, signal, () => readers.delete(laneId));
        entry = { reader, serial: device.serial };
        readers.set(laneId, entry);
      }
      const tree = await entry.reader.read();
      if (!tree) retryAfter.set(laneId, Date.now() + 30_000);
      return tree;
    },
  };
}
