import { spawn, type ChildProcessByStdio } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { resolveTrustedWindowsTool } from "../../../../../../ade-cli/src/lib/trustedWindowsTools";
import { standaloneNativeHelperCandidates } from "../../native/nativeHelperPaths";
import { WINDOWS_OCR } from "./windowsOcr";

const MAC_MODE = "--local-perception-v1";

async function macHelper(override?: string): Promise<string | undefined> {
  const binaryName = "ade-capture-helper";
  const candidates: string[] = [];
  if (override) candidates.push(override);
  else {
    if (process.resourcesPath) candidates.push(path.join(process.resourcesPath, "native", binaryName));
    let dir = typeof __dirname === "string" ? __dirname : path.dirname(fileURLToPath(import.meta.url));
    for (let depth = 0; depth < 6; depth++) {
      candidates.push(path.join(dir, "resources", "native", binaryName));
      dir = path.dirname(dir);
    }
    candidates.push(...standaloneNativeHelperCandidates({ binaryName, prefer: "runtime" }));
  }
  // Pre-worker app installs ignore unknown flags and start a gesture monitor.
  // Never probe them by launching the executable.
  for (const candidate of candidates) {
    const binary = await readFile(candidate).catch(() => null);
    if (binary?.includes(MAC_MODE)) return candidate;
  }
}

export type Frame = { bytes: Uint8Array; width?: number; height?: number };
export type Region = { centerX: number; centerY: number; targetW: number; targetH: number };
type Command = { op: "probe" | "ocr" } | ({ op: "jpeg"; maxSide: number } & Partial<Region>);
type Worker = ChildProcessByStdio<Writable, Readable, null>;
type Reply = Record<string, unknown>;

export class PerceptionWorker {
  private worker?: Worker;
  private idle?: NodeJS.Timeout;
  private tail = Promise.resolve();
  private disposed = false;

  constructor(private readonly options: { helperPath?: string; timeoutMs?: number } = {}) {}

  dispose(): void {
    this.disposed = true;
    this.stop();
  }

  private stop(): void {
    clearTimeout(this.idle);
    this.worker?.kill("SIGKILL");
    this.worker = undefined;
  }

  private async start(): Promise<Worker | undefined> {
    let command: string | undefined;
    let args: string[];
    if (process.platform === "darwin") {
      command = await macHelper(this.options.helperPath);
      args = [MAC_MODE];
    } else if (process.platform === "win32") {
      command = resolveTrustedWindowsTool("powershell");
      args = ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(WINDOWS_OCR, "utf16le").toString("base64")];
    } else return;
    if (!command || this.disposed) return;
    const worker = spawn(command, args, { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
    this.worker = worker;
    const lost = () => {
      if (this.worker === worker) this.stop();
    };
    worker.on("error", lost);
    worker.stdin.on("error", lost);
    worker.stdout.on("error", lost);
    worker.once("close", lost);
    worker.unref();
    for (const pipe of [worker.stdin, worker.stdout]) {
      if ("unref" in pipe && typeof pipe.unref === "function") pipe.unref();
    }
    return worker;
  }

  // One in-flight request per process. After timeout the pipe is discarded
  // so the next caller cannot receive a late reply from the previous frame.
  send(command: Command, frame: Frame = { bytes: Buffer.alloc(0) }): Promise<Reply> {
    const result = this.tail.then(async () => {
      clearTimeout(this.idle);
      const worker = this.worker ?? await this.start();
      if (!worker || this.disposed) return { ok: false, reason: "unavailable" };
      return new Promise<Reply>((resolve) => {
        let output = "";
        const finish = (reply: Reply) => {
          clearTimeout(timeout);
          worker.removeListener("close", closed);
          worker.stdout.removeListener("data", data);
          if (this.worker === worker) this.idle = setTimeout(() => this.stop(), 300_000).unref();
          resolve(reply);
        };
        const closed = () => finish({ ok: false, reason: "unavailable" });
        const data = (chunk: string) => {
          output += chunk;
          if (output.length <= 8_000_000) {
            if (!output.includes("\n")) return;
            try {
              const reply = JSON.parse(output);
              if (typeof reply?.ok === "boolean") return finish(reply);
            } catch {
              // Malformed output can contain private text. Discard the pipe.
            }
          }
          this.stop();
          closed();
        };
        const timeout = setTimeout(() => {
          this.stop();
          finish({ ok: false, reason: "timeout" });
        }, this.options.timeoutMs ?? 5000);
        worker.once("close", closed);
        worker.stdout.setEncoding("utf8").on("data", data);
        const { bytes, width, height } = frame;
        worker.stdin.write(JSON.stringify({ ...command, width, height, byteCount: bytes.byteLength }) + "\n");
        if (bytes.byteLength) worker.stdin.write(bytes);
      });
    }).catch(() => ({ ok: false, reason: "unavailable" }));
    this.tail = result.then(() => {});
    return result;
  }
}
