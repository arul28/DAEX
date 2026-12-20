// ---------------------------------------------------------------------------
// Official Zero-Proxy Warm CUA Motor Cortex Clients.
//
// Each client keeps ONE lightweight, tool-free, zero-chat-history official
// provider process warm for the duration of a voice/CUA session (zero
// CLIProxyAPI, zero OAuth token borrowing, zero chat-transcript pollution):
//
//   - ClaudeWarmMotorClient      (`claude -p --input-format stream-json --tools=`)
//   - CodexWarmMotorClient       (`codex app-server`, `gpt-6.1-terra` low)
//   - AntigravityWarmMotorClient (`agy acp`, `gemini-4-hydrogen-low`)
//   - OpenCodeWarmMotorClient    (`opencode serve` warm local HTTP API)
//
// All clients speak the same strict JSON contract -> `{ name, args }` so
// `fastCuaLoop.ts` executes ANY provider through the exact same native
// `copilot.batch`, anti-lie post-condition verifier, and Goal Verifier!
// ---------------------------------------------------------------------------

import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import {
  claudeBackgroundUtilityEnv,
  claudeBackgroundUtilityFlags,
  codexStandardSpeedFlags,
} from "../../../../shared/backgroundUtilityModel";
import type { CuaMotorCatalogEntry, CuaMotorProviderId } from "./cuaMotorPolicy";

export type CuaMotorToolCall = {
  name: string;
  args: Record<string, unknown>;
};

export type CuaMotorTurnInput = {
  systemInstruction: string;
  prompt: string;
  /** Path to image file (when SoM overlay wasn't added); warm Codex writes annotated JPEG to a temp file when needed. */
  imagePath: string;
  imageBase64: string;
  imageMimeType: string;
  /** Mode hint: `"plan"` emits run_batch/finish JSON; `"verify"` emits verdict JSON. */
  mode?: "plan" | "verify";
  signal?: AbortSignal;
  /** Optional per-turn timeout override in milliseconds. */
  timeoutMs?: number;
};

export type CuaMotorTurnResult = {
  functionCalls: CuaMotorToolCall[];
  text: string;
  ms: number;
  model: string;
  provider: CuaMotorProviderId;
  /** Monotonic per-client request identifier for trace correlation. */
  requestId?: string;
  /** Monotonic child process generation that served this response. */
  childGen?: number;
};

export interface CuaMotorClient {
  readonly id: string;
  readonly provider: CuaMotorProviderId;
  readonly model: string;
  readonly label: string;
  warmUp(): Promise<void>;
  planTurn(input: CuaMotorTurnInput): Promise<CuaMotorTurnResult>;
  dispose(): void;
  /** Optional factory for an isolated verifier client that shares no stream history with the planner. */
  createVerifierClient?(): CuaMotorClient;
}

export type ClaudeResultEvent = {
  type?: string;
  result?: string;
  is_error?: boolean;
  [key: string]: unknown;
};

export type ClaudeWarmMotorClientOptions = {
  claudeBin?: string;
  binPath?: string;
  spawnArgs?: string[];
  env?: NodeJS.ProcessEnv;
  turnTimeoutMs?: number;
  warmUpTimeoutMs?: number;
  /** Route `mode === "verify"` turns through an isolated sibling warm process (default true). */
  separateVerifierClient?: boolean;
};

export type CodexWarmMotorClientOptions = {
  codexBin?: string;
  binPath?: string;
  spawnArgs?: string[];
  env?: NodeJS.ProcessEnv;
  turnTimeoutMs?: number;
  rpcTimeoutMs?: number;
};

export type AntigravityWarmMotorClientOptions = {
  agyBin?: string;
  binPath?: string;
  spawnArgs?: string[];
  env?: NodeJS.ProcessEnv;
  turnTimeoutMs?: number;
  rpcTimeoutMs?: number;
};

export type OpenCodeWarmMotorClientOptions = {
  opencodeBin?: string;
  binPath?: string;
  port?: number;
  baseUrl?: string;
  spawnArgs?: string[];
  env?: NodeJS.ProcessEnv;
  turnTimeoutMs?: number;
  healthTimeoutMs?: number;
};

const PLAN_JSON_CONTRACT = [
  "",
  "OUTPUT FORMAT — STRICT RAW JSON ONLY (NO markdown fences, NO prose, NO shell/file tools):",
  "Return ONE JSON object matching ONE of:",
  '1) {"tool":"run_batch","steps":[{"op":"open"|"new_window"|"focus"|"tile"|"minimize"|"unfullscreen"|"close"|"quit"|"navigate"|"switch_tab"|"click"|"double_click"|"right_click"|"hover"|"type"|"press"|"scroll"|"drag"|"ring"|"arrow"|"ripple"|"say"|"clear"|"wait"|"settle"|"look"|"copy_screenshot", ...}],"scope":"auto"|"window"|"display","look_window_id":<int?>,"remaining_subgoals":[...],"done":<bool>,"summary":"..."}',
  '2) {"tool":"zoom","box_2d":[ymin,xmin,ymax,xmax],"reason":"..."} — instant 2x Retina crop of a dense/tiny region in the current screenshot (~20ms, zero OS capture) when small UI text (e.g. Ableton/Figma/IDE) is hard to read.',
  '3) {"tool":"inspect_history","query":"<keywords e.g. github sentry oauth>","limit":20,"browser":"all"|"Safari"|"Chrome"} — fast read-only macOS Safari/Chrome History search (~20ms) to check OAuth redirects, prior visits, or sign-in methods without disturbing the screen.',
  '4) {"tool":"ask_confirm","prompt":"<short question e.g. Send this message to CFO in Grok Bot?>","pendingSteps":[...],"summary":"..."} — pause cleanly AFTER drafting an external message/email/post or before an irreversible action so the user can say "yes/send it" or click Confirm.',
  '5) {"tool":"ask_scout","question":"<short factual question for the Scout\'s long-term memory/archive/tools>"} — optional; ONLY when a specific fact is missing from your Scout brief.',
  '6) {"tool":"handoff_scout","instruction":"<real engineering/DAEX task for the Scout\'s main thread>","includeScreenContext":true} — optional; ONLY for real engineering, git/repo, lane, PR, Linear, or MCP work that belongs in your main thread rather than clicking on screen.',
  '7) {"tool":"finish","ok":<bool>,"summary":"..."}',
  "Allowed step fields: op, windowId, app, placement, url, newTab, index (1-based for switch_tab), target ({ref}|{text}|{x,y} in 0..1000), box_2d ([ymin,xmin,ymax,xmax] — also used by copy_screenshot), points ([{x,y},...] for drag), button, count, text, key, modifiers (cmd/shift/option/control), dx, dy, label, tone, width, height, ms, timeoutMs, scope, saveToDesktop, filename.",
].join("\n");

const VERIFY_JSON_CONTRACT = [
  "",
  "OUTPUT FORMAT — STRICT RAW JSON ONLY (NO markdown fences, NO prose):",
  'Return ONE JSON object: {"tool":"verdict","complete":<bool>,"missing":["..."],"impossible":<bool>,"summary":"..."}',
].join("\n");

export function parseMotorJsonResponse(raw: string, mode: "plan" | "verify"): CuaMotorToolCall[] {
  const cleaned = String(raw || "").replace(/```(?:json)?/gi, "").replace(/```/g, "").trim();
  const tryParse = (s: string): Record<string, unknown> | null => {
    try {
      const parsed = JSON.parse(s);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  };
  let obj = tryParse(cleaned);
  if (!obj) {
    const a = cleaned.indexOf("{");
    const b = cleaned.lastIndexOf("}");
    if (a >= 0 && b > a) obj = tryParse(cleaned.slice(a, b + 1));
  }
  if (!obj) return [];

  if (mode === "verify") {
    return [{ name: "verdict", args: obj }];
  }

  const tool = typeof obj.tool === "string" ? obj.tool.trim().toLowerCase() : "";
  if (tool === "zoom" || tool === "zoom_region" || tool === "crop") {
    return [
      {
        name: "zoom",
        args: {
          box_2d: Array.isArray(obj.box_2d) ? obj.box_2d : undefined,
          reason: typeof obj.reason === "string" ? obj.reason : "Read tiny UI detail",
        },
      },
    ];
  }
  if (tool === "inspect_history" || tool === "browser_history") {
    return [
      {
        name: "inspect_history",
        args: {
          query: typeof obj.query === "string" ? obj.query : "",
          limit: typeof obj.limit === "number" ? obj.limit : 20,
          browser: typeof obj.browser === "string" ? obj.browser : "all",
        },
      },
    ];
  }
  if (tool === "ask_confirm" || tool === "confirm") {
    return [
      {
        name: "ask_confirm",
        args: {
          prompt: typeof obj.prompt === "string" && obj.prompt.trim() ? obj.prompt.trim() : "Confirm action?",
          pendingSteps: Array.isArray(obj.pendingSteps) ? obj.pendingSteps : Array.isArray(obj.steps) ? obj.steps : [],
          summary: typeof obj.summary === "string" && obj.summary.trim() ? obj.summary.trim() : (typeof obj.prompt === "string" ? obj.prompt : "Awaiting confirmation."),
        },
      },
    ];
  }
  if (tool === "ask_scout") {
    const question =
      typeof obj.question === "string" && obj.question.trim()
        ? obj.question.trim()
        : typeof obj.prompt === "string" && obj.prompt.trim()
          ? obj.prompt.trim()
          : "";
    if (!question) return [];
    return [{ name: "ask_scout", args: { question } }];
  }
  if (tool === "handoff_scout") {
    const instruction =
      typeof obj.instruction === "string" && obj.instruction.trim()
        ? obj.instruction.trim()
        : typeof obj.task === "string" && obj.task.trim()
          ? obj.task.trim()
          : typeof obj.prompt === "string" && obj.prompt.trim()
            ? obj.prompt.trim()
            : "";
    if (!instruction) return [];
    return [
      {
        name: "handoff_scout",
        args: {
          instruction,
          includeScreenContext: obj.includeScreenContext !== false,
        },
      },
    ];
  }
  if (tool === "finish" || (!Array.isArray(obj.steps) && typeof obj.ok === "boolean")) {
    return [
      {
        name: "finish",
        args: {
          ok: obj.ok !== false,
          summary: typeof obj.summary === "string" ? obj.summary : "Done.",
        },
      },
    ];
  }
  if (Array.isArray(obj.steps)) {
    return [{ name: "run_batch", args: obj }];
  }
  return [];
}

function resolveScratchDir(): string {
  const devScratch = "/Volumes/Dev/scratch/daex-cua-motor";
  try {
    if (fs.existsSync("/Volumes/Dev")) {
      fs.mkdirSync(devScratch, { recursive: true });
      return devScratch;
    }
  } catch {
    // fall back to os.tmpdir
  }
  const dir = path.join(os.tmpdir(), "daex-cua-motor");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function buildCombinedPrompt(input: CuaMotorTurnInput, includeSystem: boolean): string {
  const contract = input.mode === "verify" ? VERIFY_JSON_CONTRACT : PLAN_JSON_CONTRACT;
  return includeSystem
    ? `${input.systemInstruction}\n${contract}\n\n${input.prompt}`
    : `${contract}\n\n${input.prompt}`;
}

function terminateChildProcess(c: ChildProcess, graceMs = 300): void {
  try {
    c.stdin?.end();
  } catch {
    // ignore
  }
  const killTimer = setTimeout(() => {
    try {
      if (c.exitCode == null && c.signalCode == null) c.kill("SIGKILL");
    } catch {
      // ignore
    }
  }, graceMs);
  killTimer.unref?.();
}

function createCombinedAbortSignal(
  timeoutMs: number,
  callerSignal: AbortSignal | undefined,
  timeoutMessage: string,
): { signal: AbortSignal; didTimeout: () => boolean; cleanup: () => void } {
  let timedOut = false;
  const timeoutCtrl = new AbortController();
  const timer = setTimeout(() => {
    timedOut = true;
    timeoutCtrl.abort(new Error(timeoutMessage));
  }, timeoutMs);
  timer.unref?.();

  if (!callerSignal) {
    return {
      signal: timeoutCtrl.signal,
      didTimeout: () => timedOut,
      cleanup: () => clearTimeout(timer),
    };
  }

  if (typeof AbortSignal.any === "function") {
    const combined = AbortSignal.any([callerSignal, timeoutCtrl.signal]);
    return {
      signal: combined,
      didTimeout: () => timedOut,
      cleanup: () => clearTimeout(timer),
    };
  }

  const merged = new AbortController();
  const onCallerAbort = () => merged.abort(callerSignal.reason ?? new Error("aborted"));
  const onTimeoutAbort = () => merged.abort(timeoutCtrl.signal.reason ?? new Error(timeoutMessage));
  if (callerSignal.aborted) {
    clearTimeout(timer);
    merged.abort(callerSignal.reason ?? new Error("aborted"));
    return {
      signal: merged.signal,
      didTimeout: () => false,
      cleanup: () => {},
    };
  }
  callerSignal.addEventListener("abort", onCallerAbort, { once: true });
  timeoutCtrl.signal.addEventListener("abort", onTimeoutAbort, { once: true });
  return {
    signal: merged.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      callerSignal.removeEventListener("abort", onCallerAbort);
      timeoutCtrl.signal.removeEventListener("abort", onTimeoutAbort);
    },
  };
}

// ---------------------------------------------------------------------------
// 1. Official Claude Code Warm Stream-JSON Sidecar (`claude-haiku-5-5` / `sonnet`)
//    Zero proxy, zero hooks/MCP/CLAUDE.md, 2.3-3.2s warm per turn!
// ---------------------------------------------------------------------------
type ClaudeActiveWaiter = {
  requestId: string;
  childGen: number;
  resolve: (ev: ClaudeResultEvent) => void;
  reject: (err: Error) => void;
  cleanup: () => void;
};

export class ClaudeWarmMotorClient implements CuaMotorClient {
  readonly id: string;
  readonly provider: CuaMotorProviderId = "claude";
  readonly model: string;
  readonly label: string;
  private readonly entry: CuaMotorCatalogEntry;
  private readonly effort: string;
  private readonly binPath: string;
  private readonly spawnArgs?: string[];
  private readonly extraEnv?: NodeJS.ProcessEnv;
  private readonly turnTimeoutMs: number;
  private readonly warmUpTimeoutMs: number;
  private readonly separateVerifier: boolean;
  private child: ChildProcess | null = null;
  private rl: readline.Interface | null = null;
  private childGen = 0;
  private requestSeq = 0;
  private activeWaiter: ClaudeActiveWaiter | null = null;
  private verifierClient: ClaudeWarmMotorClient | null = null;
  private inFlight = false;
  private disposed = false;
  private started = false;
  private turnCount = 0;

  constructor(entry: CuaMotorCatalogEntry, binPathOrOpts: string | ClaudeWarmMotorClientOptions = "claude") {
    const opts: ClaudeWarmMotorClientOptions =
      typeof binPathOrOpts === "string" ? { binPath: binPathOrOpts } : binPathOrOpts ?? {};
    this.entry = entry;
    this.id = entry.id;
    this.model = entry.modelId;
    this.label = entry.label;
    this.effort = entry.effort ?? "low";
    this.binPath = opts.claudeBin ?? opts.binPath ?? "claude";
    this.spawnArgs = opts.spawnArgs;
    this.extraEnv = opts.env;
    this.turnTimeoutMs = opts.turnTimeoutMs ?? 35_000;
    this.warmUpTimeoutMs = opts.warmUpTimeoutMs ?? 25_000;
    this.separateVerifier = opts.separateVerifierClient !== false;
  }

  /** Creates a dedicated sibling warm client for verification so verifier prompts never pollute planner history. */
  createVerifierClient(): ClaudeWarmMotorClient {
    return new ClaudeWarmMotorClient(this.entry, {
      binPath: this.binPath,
      spawnArgs: this.spawnArgs,
      env: this.extraEnv,
      turnTimeoutMs: this.turnTimeoutMs,
      warmUpTimeoutMs: this.warmUpTimeoutMs,
      separateVerifierClient: false,
    });
  }

  private ensureProcess(): number {
    if (this.disposed) throw new Error("ClaudeWarmMotorClient disposed");
    if (this.child && this.child.exitCode == null && this.child.signalCode == null && !this.child.killed) {
      return this.childGen;
    }
    // Recycle after 18 turns or after any abort/error so stream never desyncs or bloats.
    const myGen = ++this.childGen;
    this.turnCount = 0;
    this.activeWaiter = null;
    this.inFlight = false;
    const cwd = resolveScratchDir();
    const args = this.spawnArgs ?? [
      "-p",
      "--verbose",
      "--model",
      this.model,
      "--effort",
      this.effort,
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--no-session-persistence",
      ...claudeBackgroundUtilityFlags(),
      "--mcp-config",
      '{"mcpServers":{}}',
    ];
    const child = spawn(this.binPath, args, {
      stdio: ["pipe", "pipe", "pipe"],
      cwd,
      env: { ...process.env, ...claudeBackgroundUtilityEnv(), DISABLE_AUTOUPDATER: "1", ...this.extraEnv },
      windowsHide: true,
    });
    child.stderr?.resume();
    child.once("error", (err) => {
      if (this.child === child && this.childGen === myGen) {
        this.killChild(myGen, `claude_motor_spawn_error:${err.message}`);
      }
    });
    child.stdin?.on("error", (err) => {
      if (this.child === child && this.childGen === myGen) {
        this.killChild(myGen, `claude_motor_stdin_error:${err.message}`);
      }
    });
    const rl = readline.createInterface({ input: child.stdout! });
    rl.on("line", (line) => {
      if (this.child !== child || this.childGen !== myGen) return;
      let ev: ClaudeResultEvent;
      try {
        const parsed: unknown = JSON.parse(line);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
        ev = parsed as ClaudeResultEvent;
      } catch {
        // Ignore truncated/corrupt or non-JSON diagnostic lines without crashing.
        return;
      }
      if (ev.type === "result") {
        // Strict request ownership: drop AND quarantine unsolicited/duplicate results
        // so a desynced stream can NEVER serve a later request.
        const w = this.activeWaiter;
        if (!w || w.childGen !== myGen || this.childGen !== myGen) {
          this.killChild(myGen, "unsolicited_result");
          return;
        }
        this.activeWaiter = null;
        w.cleanup();
        w.resolve(ev);
      }
    });
    child.once("close", (code, signal) => {
      if (this.child === child && this.childGen === myGen) {
        this.killChild(myGen, `claude_motor_closed:${signal ?? code ?? "eof"}`);
      }
    });
    this.child = child;
    this.rl = rl;
    this.started = true;
    return myGen;
  }

  private writeLine(child: ChildProcess, myGen: number, line: string): void {
    if (this.child !== child || this.childGen !== myGen) return;
    const stdin = child.stdin;
    if (!stdin || stdin.destroyed || !stdin.writable) {
      this.killChild(myGen, "claude_motor_stdin_closed");
      return;
    }
    try {
      stdin.write(line, (err) => {
        if (err && this.child === child && this.childGen === myGen) {
          this.killChild(myGen, `claude_motor_stdin_error:${err.message}`);
        }
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.killChild(myGen, `claude_motor_stdin_error:${msg}`);
    }
  }

  private nextResult(
    childGen: number,
    requestId: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<ClaudeResultEvent> {
    return new Promise((resolve, reject) => {
      if (this.childGen !== childGen || !this.child) {
        reject(new Error("claude_motor_stale_generation"));
        return;
      }
      let settled = false;
      const settleResolve = (ev: ClaudeResultEvent) => {
        if (settled) return;
        settled = true;
        resolve(ev);
      };
      const settleReject = (err: Error) => {
        if (settled) return;
        settled = true;
        reject(err);
      };
      const onAbort = () => {
        if (settled) return;
        // Strictly scoped to this request's childGen: an old request can NEVER kill a newer child.
        this.killChild(childGen, "aborted");
        if (!settled) {
          cleanup();
          settleReject(new Error("aborted"));
        }
      };
      const timer = setTimeout(() => {
        if (settled) return;
        this.killChild(childGen, "claude_motor_timeout");
        if (!settled) {
          cleanup();
          settleReject(new Error("claude_motor_timeout"));
        }
      }, timeoutMs);
      timer.unref?.();

      const waiter: ClaudeActiveWaiter = {
        requestId,
        childGen,
        resolve: settleResolve,
        reject: settleReject,
        cleanup: () => cleanup(),
      };
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        if (this.activeWaiter === waiter) this.activeWaiter = null;
      };

      this.activeWaiter = waiter;
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  async warmUp(): Promise<void> {
    if (this.disposed) throw new Error("ClaudeWarmMotorClient disposed");
    if (this.started && this.child && this.child.exitCode == null && this.child.signalCode == null && !this.child.killed) {
      return;
    }
    if (this.inFlight || this.activeWaiter) return;
    const myGen = this.ensureProcess();
    const child = this.child!;
    const requestId = `claude-warmup-${++this.requestSeq}`;
    this.inFlight = true;
    try {
      const resultPromise = this.nextResult(myGen, requestId, this.warmUpTimeoutMs);
      this.writeLine(
        child,
        myGen,
        `${JSON.stringify({ type: "user", message: { role: "user", content: 'Reply "ok".' } })}\n`,
      );
      await resultPromise;
    } catch {
      this.killChild(myGen, "warmup_failed");
    } finally {
      if (this.childGen === myGen) {
        this.inFlight = false;
      }
    }
  }

  async planTurn(input: CuaMotorTurnInput): Promise<CuaMotorTurnResult> {
    if (this.disposed) throw new Error("ClaudeWarmMotorClient disposed");
    if (input.signal?.aborted) throw new Error("aborted");

    const mode = input.mode ?? "plan";
    if (mode === "verify" && this.separateVerifier) {
      this.verifierClient ??= this.createVerifierClient();
      return this.verifierClient.planTurn(input);
    }

    // Strict single-flight invariant: if a prior turn (or warmup) is still in-flight or stream hit turn limit,
    // recycle the child cleanly so two turns can NEVER interleave or pop a stale reply!
    if (this.inFlight || this.activeWaiter || this.turnCount >= 28) {
      this.killChild(undefined, "superseded_or_recycled");
    }
    const myGen = this.ensureProcess();
    const child = this.child!;
    const requestId = `claude-req-${++this.requestSeq}`;
    const t0 = Date.now();
    const text = buildCombinedPrompt(input, this.turnCount === 0);
    const payload = {
      type: "user",
      message: {
        role: "user",
        content: [
          {
            type: "image",
            source: {
              type: "base64",
              media_type: input.imageMimeType || "image/jpeg",
              data: input.imageBase64,
            },
          },
          { type: "text", text },
        ],
      },
    };
    this.inFlight = true;
    try {
      const resultPromise = this.nextResult(myGen, requestId, input.timeoutMs ?? this.turnTimeoutMs, input.signal);
      this.writeLine(child, myGen, `${JSON.stringify(payload)}\n`);
      const ev = await resultPromise;
      const ms = Date.now() - t0;
      const raw = typeof ev.result === "string" ? ev.result : "";
      // ALWAYS treat is_error === true as an error, even if ev.result contains error text!
      if (ev.is_error === true) {
        this.killChild(myGen, "claude_motor_cli_error");
        const detail = raw ? `: ${raw.slice(0, 200)}` : "";
        throw new Error(`claude_motor_cli_error${detail}`);
      }
      if (this.childGen === myGen) {
        this.turnCount += 1;
      }
      return {
        functionCalls: parseMotorJsonResponse(raw, mode),
        text: raw,
        ms,
        model: this.model,
        provider: this.provider,
        requestId,
        childGen: myGen,
      };
    } finally {
      if (this.childGen === myGen) {
        this.inFlight = false;
      }
    }
  }

  private killChild(expectedGen?: number, reason = "child_recycled"): void {
    if (expectedGen != null && expectedGen !== this.childGen) return;
    const c = this.child;
    const rl = this.rl;
    const w = this.activeWaiter;
    this.child = null;
    this.rl = null;
    this.inFlight = false;
    this.activeWaiter = null;
    if (w) {
      w.cleanup();
      w.reject(new Error(reason));
    }
    try {
      rl?.close();
    } catch {
      // ignore
    }
    if (!c) return;
    terminateChildProcess(c, 300);
  }

  dispose(): void {
    this.disposed = true;
    this.killChild(undefined, "disposed");
    this.verifierClient?.dispose();
    this.verifierClient = null;
  }
}

// ---------------------------------------------------------------------------
// 2. Official Codex App-Server Warm Sidecar (`gpt-6.1-terra` low, 0px err!)
// ---------------------------------------------------------------------------
type CodexPendingRpc = {
  childGen: number;
  res: (v: unknown) => void;
  rej: (e: Error) => void;
  cleanup: () => void;
};

type CodexActiveTurn = {
  requestId: string;
  childGen: number;
  resolve: () => void;
  reject: (e: Error) => void;
  cleanup: () => void;
};

export class CodexWarmMotorClient implements CuaMotorClient {
  readonly id: string;
  readonly provider: CuaMotorProviderId = "codex";
  readonly model: string;
  readonly label: string;
  private readonly entry: CuaMotorCatalogEntry;
  private readonly effort: string;
  private readonly binPath: string;
  private readonly spawnArgs?: string[];
  private readonly extraEnv?: NodeJS.ProcessEnv;
  private readonly turnTimeoutMs: number;
  private readonly rpcTimeoutMs: number;
  private child: ChildProcess | null = null;
  private rl: readline.Interface | null = null;
  private childGen = 0;
  private requestSeq = 0;
  private inFlight = false;
  private pending = new Map<number, CodexPendingRpc>();
  private nextId = 1;
  private threadId: string | null = null;
  private activeTurn: CodexActiveTurn | null = null;
  private activeTurnId: string | null = null;
  private lastAgentText = "";
  private turnErr = "";
  private turnCount = 0;
  private disposed = false;

  constructor(entry: CuaMotorCatalogEntry, binPathOrOpts: string | CodexWarmMotorClientOptions = "codex") {
    const opts: CodexWarmMotorClientOptions =
      typeof binPathOrOpts === "string" ? { binPath: binPathOrOpts } : binPathOrOpts ?? {};
    this.entry = entry;
    this.id = entry.id;
    this.model = entry.modelId;
    this.label = entry.label;
    this.effort = entry.effort ?? "low";
    this.binPath = opts.codexBin ?? opts.binPath ?? "codex";
    this.spawnArgs = opts.spawnArgs;
    this.extraEnv = opts.env;
    this.turnTimeoutMs = opts.turnTimeoutMs ?? 35_000;
    this.rpcTimeoutMs = opts.rpcTimeoutMs ?? 20_000;
  }

  createVerifierClient(): CodexWarmMotorClient {
    return new CodexWarmMotorClient(this.entry, {
      binPath: this.binPath,
      spawnArgs: this.spawnArgs,
      env: this.extraEnv,
      turnTimeoutMs: this.turnTimeoutMs,
      rpcTimeoutMs: this.rpcTimeoutMs,
    });
  }

  private writeLine(child: ChildProcess, myGen: number, line: string): void {
    if (this.child !== child || this.childGen !== myGen) return;
    const stdin = child.stdin;
    if (!stdin || stdin.destroyed || !stdin.writable) {
      this.killChild(myGen, "codex_stdin_closed");
      return;
    }
    try {
      stdin.write(line, (err) => {
        if (err && this.child === child && this.childGen === myGen) {
          this.killChild(myGen, `codex_stdin_error:${err.message}`);
        }
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.killChild(myGen, `codex_stdin_error:${msg}`);
    }
  }

  private rpc(
    expectedGen: number,
    method: string,
    params: unknown,
    timeoutMs = this.rpcTimeoutMs,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      if (this.childGen !== expectedGen || !this.child || this.child.exitCode != null || this.child.signalCode != null) {
        reject(new Error("codex_not_running"));
        return;
      }
      const child = this.child;
      const id = this.nextId++;
      let settled = false;

      const onAbort = () => {
        if (settled) return;
        this.killChild(expectedGen, "aborted");
        if (!settled) {
          cleanup();
          settled = true;
          reject(new Error("aborted"));
        }
      };
      const timer = setTimeout(() => {
        if (settled) return;
        this.killChild(expectedGen, `codex_rpc_timeout:${method}`);
        if (!settled) {
          cleanup();
          settled = true;
          reject(new Error(`codex_rpc_timeout:${method}`));
        }
      }, timeoutMs);
      timer.unref?.();

      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        this.pending.delete(id);
      };

      this.pending.set(id, {
        childGen: expectedGen,
        res: (v) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve((v && typeof v === "object" ? v : {}) as Record<string, unknown>);
        },
        rej: (e) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(e);
        },
        cleanup,
      });

      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      this.writeLine(child, expectedGen, `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  private async ensureSession(signal?: AbortSignal): Promise<number> {
    if (this.disposed) throw new Error("CodexWarmMotorClient disposed");
    if (
      this.child &&
      this.child.exitCode == null &&
      this.child.signalCode == null &&
      !this.child.killed &&
      this.threadId &&
      this.turnCount < 28
    ) {
      return this.childGen;
    }
    this.killChild(undefined, "codex_session_recycle");
    const myGen = ++this.childGen;
    this.turnCount = 0;
    this.threadId = null;
    this.activeTurn = null;
    this.activeTurnId = null;
    const cwd = resolveScratchDir();
    const args = this.spawnArgs ?? [...codexStandardSpeedFlags(), "app-server"];
    const child = spawn(this.binPath, args, {
      stdio: ["pipe", "pipe", "pipe"],
      cwd,
      env: this.extraEnv ? { ...process.env, ...this.extraEnv } : process.env,
      windowsHide: true,
    });
    child.stderr?.resume();
    child.once("error", (err) => {
      if (this.child === child && this.childGen === myGen) {
        this.killChild(myGen, `codex_spawn_error:${err.message}`);
      }
    });
    child.stdin?.on("error", (err) => {
      if (this.child === child && this.childGen === myGen) {
        this.killChild(myGen, `codex_stdin_error:${err.message}`);
      }
    });
    const rl = readline.createInterface({ input: child.stdout! });
    rl.on("line", (line) => {
      if (this.child !== child || this.childGen !== myGen) return;
      let m: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(line);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
        m = parsed as Record<string, unknown>;
      } catch {
        if (line.trim().startsWith("{")) {
          this.killChild(myGen, "codex_corrupt_json");
        }
        return;
      }

      // JSON-RPC response frame (has id and no method): strictly enforce ID ownership.
      if ("id" in m && m.id != null && typeof m.method !== "string") {
        if (typeof m.id !== "number" || !this.pending.has(m.id)) {
          this.killChild(myGen, `codex_rpc_id_mismatch:${String(m.id)}`);
          return;
        }
        const p = this.pending.get(m.id)!;
        if (p.childGen !== myGen) {
          this.killChild(myGen, "codex_rpc_gen_mismatch");
          return;
        }
        this.pending.delete(m.id);
        if (m.error) {
          p.rej(new Error(String((m.error as { message?: string }).message ?? JSON.stringify(m.error))));
        } else {
          p.res(m.result);
        }
        return;
      }

      const params = m.params as Record<string, unknown> | undefined;
      if (m.method === "item/completed") {
        if (!this.activeTurn || this.activeTurn.childGen !== myGen) return;
        const item = params?.item as { type?: string; text?: string } | undefined;
        if (item?.type === "agentMessage" && typeof item.text === "string") {
          this.lastAgentText = item.text;
        }
      } else if (m.method === "item/agentMessage/delta" && typeof params?.delta === "string") {
        if (!this.activeTurn || this.activeTurn.childGen !== myGen) return;
        this.lastAgentText += params.delta;
      } else if (m.method === "turn/completed") {
        const active = this.activeTurn;
        if (!active || active.childGen !== myGen) {
          this.killChild(myGen, "codex_unsolicited_turn_completed");
          return;
        }
        const turn = params?.turn as { id?: string; status?: string; error?: { message?: string } } | undefined;
        if (this.activeTurnId && turn?.id && turn.id !== this.activeTurnId) {
          this.killChild(myGen, `codex_turn_id_mismatch:${turn.id}`);
          return;
        }
        if (turn?.status === "failed") {
          this.turnErr = turn.error?.message || "codex_turn_failed";
        }
        this.activeTurn = null;
        this.activeTurnId = null;
        active.cleanup();
        active.resolve();
      }
    });
    child.once("close", (code, signal) => {
      if (this.child === child && this.childGen === myGen) {
        this.killChild(myGen, `codex_closed:${signal ?? code ?? "eof"}`);
      }
    });
    this.child = child;
    this.rl = rl;

    await this.rpc(myGen, "initialize", { clientInfo: { name: "daex-cua-motor", version: "1.0" }, capabilities: {} }, this.rpcTimeoutMs, signal);
    const started = await this.rpc(
      myGen,
      "thread/start",
      {
        model: this.model,
        cwd,
        approvalPolicy: "never",
        sandbox: "read-only",
      },
      this.rpcTimeoutMs,
      signal,
    );
    if (this.childGen !== myGen) throw new Error("codex_stale_generation");
    const threadObj = started.thread as { id?: string } | undefined;
    this.threadId = String(threadObj?.id ?? started.threadId ?? "");
    if (!this.threadId) {
      this.killChild(myGen, "codex_no_thread_id");
      throw new Error("codex_no_thread_id");
    }
    return myGen;
  }

  async warmUp(): Promise<void> {
    if (this.inFlight || this.activeTurn || this.pending.size > 0) return;
    await this.ensureSession();
  }

  async planTurn(input: CuaMotorTurnInput): Promise<CuaMotorTurnResult> {
    if (this.disposed) throw new Error("CodexWarmMotorClient disposed");
    if (input.signal?.aborted) throw new Error("aborted");

    if (this.inFlight || this.activeTurn || this.pending.size > 0 || this.turnCount >= 28) {
      this.killChild(undefined, "superseded_or_recycled");
    }
    const myGen = await this.ensureSession(input.signal);
    const requestId = `codex-req-${++this.requestSeq}`;
    const mode = input.mode ?? "plan";
    const tmpImg = path.join(resolveScratchDir(), `codex-frame-${process.pid}-${Date.now()}-${this.requestSeq}.jpg`);
    fs.writeFileSync(tmpImg, Buffer.from(input.imageBase64, "base64"));
    const t0 = Date.now();
    this.inFlight = true;
    try {
      this.lastAgentText = "";
      this.turnErr = "";
      this.activeTurnId = null;

      const waitTurn = new Promise<void>((resolve, reject) => {
        if (this.childGen !== myGen || !this.child) {
          reject(new Error("codex_stale_generation"));
          return;
        }
        let settled = false;
        const onAbort = () => {
          if (settled) return;
          this.killChild(myGen, "aborted");
          if (!settled) {
            cleanup();
            settled = true;
            reject(new Error("aborted"));
          }
        };
        const tm = setTimeout(() => {
          if (settled) return;
          this.killChild(myGen, "codex_turn_timeout");
          if (!settled) {
            cleanup();
            settled = true;
            reject(new Error("codex_turn_timeout"));
          }
        }, input.timeoutMs ?? this.turnTimeoutMs);
        tm.unref?.();

        const turnWaiter: CodexActiveTurn = {
          requestId,
          childGen: myGen,
          resolve: () => {
            if (settled) return;
            settled = true;
            cleanup();
            resolve();
          },
          reject: (err) => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(err);
          },
          cleanup: () => cleanup(),
        };
        const cleanup = () => {
          clearTimeout(tm);
          input.signal?.removeEventListener("abort", onAbort);
          if (this.activeTurn === turnWaiter) this.activeTurn = null;
        };

        this.activeTurn = turnWaiter;
        if (input.signal?.aborted) {
          onAbort();
          return;
        }
        input.signal?.addEventListener("abort", onAbort, { once: true });
      });
      // Prevent unhandled rejection if turn/start RPC itself throws before await waitTurn.
      waitTurn.catch(() => {});

      const startedTurn = await this.rpc(
        myGen,
        "turn/start",
        {
          threadId: this.threadId,
          model: this.model,
          effort: this.effort,
          input: [
            { type: "localImage", path: tmpImg },
            { type: "text", text: buildCombinedPrompt(input, this.turnCount === 0) },
          ],
        },
        this.rpcTimeoutMs,
        input.signal,
      );
      const turnMeta = startedTurn.turn as { id?: string } | undefined;
      if (this.childGen === myGen && (typeof turnMeta?.id === "string" || typeof startedTurn.turnId === "string")) {
        this.activeTurnId = String(turnMeta?.id ?? startedTurn.turnId);
      }

      await waitTurn;
      if (this.childGen === myGen) {
        this.turnCount += 1;
      }
      const ms = Date.now() - t0;
      if (this.turnErr) throw new Error(this.turnErr);
      return {
        functionCalls: parseMotorJsonResponse(this.lastAgentText, mode),
        text: this.lastAgentText,
        ms,
        model: this.model,
        provider: this.provider,
        requestId,
        childGen: myGen,
      };
    } finally {
      fs.rmSync(tmpImg, { force: true });
      if (this.childGen === myGen) {
        this.inFlight = false;
      }
    }
  }

  private killChild(expectedGen?: number, reason = "codex_recycled"): void {
    if (expectedGen != null && expectedGen !== this.childGen) return;
    const c = this.child;
    const rl = this.rl;
    const turn = this.activeTurn;
    const pendingEntries = Array.from(this.pending.values());
    this.child = null;
    this.rl = null;
    this.threadId = null;
    this.inFlight = false;
    this.activeTurn = null;
    this.activeTurnId = null;
    this.pending.clear();

    const err = new Error(reason);
    for (const p of pendingEntries) {
      p.cleanup();
      p.rej(err);
    }
    if (turn) {
      turn.cleanup();
      turn.reject(err);
    }
    try {
      rl?.close();
    } catch {
      // ignore
    }
    if (!c) return;
    terminateChildProcess(c, 300);
  }

  dispose(): void {
    this.disposed = true;
    this.killChild(undefined, "disposed");
  }
}

// ---------------------------------------------------------------------------
// 3. Official Antigravity ACP Warm Sidecar (`agy acp`, `gemini-4-hydrogen-low`, 1.1s boot!)
// ---------------------------------------------------------------------------
type AgyPendingRpc = {
  childGen: number;
  res: (v: unknown) => void;
  rej: (e: Error) => void;
  cleanup: () => void;
};

export class AntigravityWarmMotorClient implements CuaMotorClient {
  readonly id: string;
  readonly provider: CuaMotorProviderId = "antigravity";
  readonly model: string;
  readonly label: string;
  private readonly entry: CuaMotorCatalogEntry;
  private readonly binPath: string;
  private readonly spawnArgs?: string[];
  private readonly extraEnv?: NodeJS.ProcessEnv;
  private readonly turnTimeoutMs: number;
  private readonly rpcTimeoutMs: number;
  private child: ChildProcess | null = null;
  private rl: readline.Interface | null = null;
  private childGen = 0;
  private requestSeq = 0;
  private inFlight = false;
  private pending = new Map<number, AgyPendingRpc>();
  private nextId = 1;
  private sessionId: string | null = null;
  private curText = "";
  private turnCount = 0;
  private disposed = false;

  constructor(entry: CuaMotorCatalogEntry, binPathOrOpts: string | AntigravityWarmMotorClientOptions = "agy") {
    const opts: AntigravityWarmMotorClientOptions =
      typeof binPathOrOpts === "string" ? { binPath: binPathOrOpts } : binPathOrOpts ?? {};
    this.entry = entry;
    this.id = entry.id;
    this.model = entry.modelId;
    this.label = entry.label;
    this.binPath = opts.agyBin ?? opts.binPath ?? "agy";
    this.spawnArgs = opts.spawnArgs;
    this.extraEnv = opts.env;
    this.turnTimeoutMs = opts.turnTimeoutMs ?? 35_000;
    this.rpcTimeoutMs = opts.rpcTimeoutMs ?? 20_000;
  }

  createVerifierClient(): AntigravityWarmMotorClient {
    return new AntigravityWarmMotorClient(this.entry, {
      binPath: this.binPath,
      spawnArgs: this.spawnArgs,
      env: this.extraEnv,
      turnTimeoutMs: this.turnTimeoutMs,
      rpcTimeoutMs: this.rpcTimeoutMs,
    });
  }

  private writeLine(child: ChildProcess, myGen: number, line: string): void {
    if (this.child !== child || this.childGen !== myGen) return;
    const stdin = child.stdin;
    if (!stdin || stdin.destroyed || !stdin.writable) {
      this.killChild(myGen, "agy_stdin_closed");
      return;
    }
    try {
      stdin.write(line, (err) => {
        if (err && this.child === child && this.childGen === myGen) {
          this.killChild(myGen, `agy_stdin_error:${err.message}`);
        }
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.killChild(myGen, `agy_stdin_error:${msg}`);
    }
  }

  private rpc(
    expectedGen: number,
    method: string,
    params: unknown,
    timeoutMs = this.turnTimeoutMs,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      if (this.childGen !== expectedGen || !this.child || this.child.exitCode != null || this.child.signalCode != null) {
        reject(new Error("agy_not_running"));
        return;
      }
      const child = this.child;
      const id = this.nextId++;
      let settled = false;

      const onAbort = () => {
        if (settled) return;
        this.killChild(expectedGen, "aborted");
        if (!settled) {
          cleanup();
          settled = true;
          reject(new Error("aborted"));
        }
      };
      const t = setTimeout(() => {
        if (settled) return;
        this.killChild(expectedGen, `agy_rpc_timeout:${method}`);
        if (!settled) {
          cleanup();
          settled = true;
          reject(new Error(`agy_rpc_timeout:${method}`));
        }
      }, timeoutMs);
      t.unref?.();

      const cleanup = () => {
        clearTimeout(t);
        signal?.removeEventListener("abort", onAbort);
        this.pending.delete(id);
      };

      this.pending.set(id, {
        childGen: expectedGen,
        res: (v) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve((v && typeof v === "object" ? v : {}) as Record<string, unknown>);
        },
        rej: (e) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(e);
        },
        cleanup,
      });

      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      this.writeLine(child, expectedGen, `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  private async ensureSession(signal?: AbortSignal): Promise<number> {
    if (this.disposed) throw new Error("AntigravityWarmMotorClient disposed");
    if (
      this.child &&
      this.child.exitCode == null &&
      this.child.signalCode == null &&
      !this.child.killed &&
      this.sessionId &&
      this.turnCount < 28
    ) {
      return this.childGen;
    }
    this.killChild(undefined, "agy_session_recycle");
    const myGen = ++this.childGen;
    this.turnCount = 0;
    this.sessionId = null;
    const cwd = resolveScratchDir();
    const args = this.spawnArgs ?? ["acp"];
    const child = spawn(this.binPath, args, {
      stdio: ["pipe", "pipe", "pipe"],
      cwd,
      env: this.extraEnv ? { ...process.env, ...this.extraEnv } : process.env,
      windowsHide: true,
    });
    child.stderr?.resume();
    child.once("error", (err) => {
      if (this.child === child && this.childGen === myGen) {
        this.killChild(myGen, `agy_spawn_error:${err.message}`);
      }
    });
    child.stdin?.on("error", (err) => {
      if (this.child === child && this.childGen === myGen) {
        this.killChild(myGen, `agy_stdin_error:${err.message}`);
      }
    });
    const rl = readline.createInterface({ input: child.stdout! });
    rl.on("line", (line) => {
      if (this.child !== child || this.childGen !== myGen) return;
      let m: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(line);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
        m = parsed as Record<string, unknown>;
      } catch {
        return;
      }
      if (typeof m.method === "string" && m.id != null) {
        // Refuse any tool permission request (pure read-only vision call)
        this.writeLine(
          child,
          myGen,
          `${JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { outcome: { outcome: "cancelled" } } })}\n`,
        );
        return;
      }
      if ("id" in m && m.id != null && typeof m.method !== "string") {
        if (typeof m.id !== "number" || !this.pending.has(m.id)) {
          this.killChild(myGen, `agy_rpc_id_mismatch:${String(m.id)}`);
          return;
        }
        const p = this.pending.get(m.id)!;
        if (p.childGen !== myGen) {
          this.killChild(myGen, "agy_rpc_gen_mismatch");
          return;
        }
        this.pending.delete(m.id);
        if (m.error) {
          p.rej(new Error(String((m.error as { message?: string }).message ?? JSON.stringify(m.error))));
        } else {
          p.res(m.result);
        }
        return;
      }
      if (m.method === "session/update") {
        const params = m.params as Record<string, unknown> | undefined;
        const u = (params?.update ?? params) as { sessionUpdate?: string; content?: { type?: string; text?: string } } | undefined;
        if (u?.sessionUpdate === "agent_message_chunk" && u.content?.type === "text" && typeof u.content.text === "string") {
          this.curText += u.content.text;
        }
      }
    });
    child.once("close", (code, signal) => {
      if (this.child === child && this.childGen === myGen) {
        this.killChild(myGen, `agy_closed:${signal ?? code ?? "eof"}`);
      }
    });
    this.child = child;
    this.rl = rl;

    await this.rpc(myGen, "initialize", { protocolVersion: 1, clientCapabilities: {} }, this.rpcTimeoutMs, signal);
    const created = await this.rpc(myGen, "session/new", { cwd, mcpServers: [] }, this.rpcTimeoutMs, signal);
    if (this.childGen !== myGen) throw new Error("agy_stale_generation");
    this.sessionId = typeof created.sessionId === "string" ? created.sessionId : null;
    if (!this.sessionId) {
      this.killChild(myGen, "agy_no_session_id");
      throw new Error("agy_no_session_id");
    }
    await this.rpc(myGen, "session/set_model", { sessionId: this.sessionId, modelId: this.model }, 10_000, signal)
      .catch(() =>
        this.childGen === myGen
          ? this.rpc(
              myGen,
              "session/set_config_option",
              { sessionId: this.sessionId, configId: "model", value: this.model },
              10_000,
              signal,
            )
          : undefined,
      )
      .catch(() => {});
    return myGen;
  }

  async warmUp(): Promise<void> {
    if (this.inFlight || this.pending.size > 0) return;
    await this.ensureSession();
  }

  async planTurn(input: CuaMotorTurnInput): Promise<CuaMotorTurnResult> {
    if (this.disposed) throw new Error("AntigravityWarmMotorClient disposed");
    if (input.signal?.aborted) throw new Error("aborted");

    if (this.inFlight || this.pending.size > 0 || this.turnCount >= 28) {
      this.killChild(undefined, "superseded_or_recycled");
    }
    const myGen = await this.ensureSession(input.signal);
    const requestId = `agy-req-${++this.requestSeq}`;
    const mode = input.mode ?? "plan";
    this.curText = "";
    const t0 = Date.now();
    this.inFlight = true;
    try {
      await this.rpc(
        myGen,
        "session/prompt",
        {
          sessionId: this.sessionId,
          prompt: [
            { type: "image", mimeType: input.imageMimeType || "image/jpeg", data: input.imageBase64 },
            { type: "text", text: buildCombinedPrompt(input, this.turnCount === 0) },
          ],
        },
        input.timeoutMs ?? this.turnTimeoutMs,
        input.signal,
      );
      if (this.childGen === myGen) {
        this.turnCount += 1;
      }
      const ms = Date.now() - t0;
      return {
        functionCalls: parseMotorJsonResponse(this.curText, mode),
        text: this.curText,
        ms,
        model: this.model,
        provider: this.provider,
        requestId,
        childGen: myGen,
      };
    } finally {
      if (this.childGen === myGen) {
        this.inFlight = false;
      }
    }
  }

  private killChild(expectedGen?: number, reason = "agy_recycled"): void {
    if (expectedGen != null && expectedGen !== this.childGen) return;
    const c = this.child;
    const rl = this.rl;
    const pendingEntries = Array.from(this.pending.values());
    this.child = null;
    this.rl = null;
    this.sessionId = null;
    this.inFlight = false;
    this.pending.clear();

    const err = new Error(reason);
    for (const p of pendingEntries) {
      p.cleanup();
      p.rej(err);
    }
    try {
      rl?.close();
    } catch {
      // ignore
    }
    if (!c) return;
    terminateChildProcess(c, 300);
  }

  dispose(): void {
    this.disposed = true;
    this.killChild(undefined, "disposed");
  }
}

// ---------------------------------------------------------------------------
// 4. Official OpenCode Warm Local Server Sidecar (`opencode serve` HTTP)
// ---------------------------------------------------------------------------
export class OpenCodeWarmMotorClient implements CuaMotorClient {
  readonly id: string;
  readonly provider: CuaMotorProviderId = "opencode";
  readonly model: string;
  readonly label: string;
  private readonly upstream: string;
  private readonly binPath: string;
  private readonly port: number;
  private readonly customBaseUrl?: string;
  private readonly spawnArgs?: string[];
  private readonly extraEnv?: NodeJS.ProcessEnv;
  private readonly turnTimeoutMs: number;
  private readonly healthTimeoutMs: number;
  private child: ChildProcess | null = null;
  private childGen = 0;
  private requestSeq = 0;
  private sessionId: string | null = null;
  private turnCount = 0;
  private disposed = false;

  constructor(
    entry: CuaMotorCatalogEntry,
    binPathOrOpts: string | OpenCodeWarmMotorClientOptions = "opencode",
    port = 18_849,
  ) {
    const opts: OpenCodeWarmMotorClientOptions =
      typeof binPathOrOpts === "string" ? { binPath: binPathOrOpts } : binPathOrOpts ?? {};
    this.id = entry.id;
    this.model = entry.modelId;
    this.label = entry.label;
    this.upstream = entry.openCodeUpstream ?? "opencode-go";
    this.binPath = opts.opencodeBin ?? opts.binPath ?? "opencode";
    this.port = opts.port ?? port;
    this.customBaseUrl = opts.baseUrl;
    this.spawnArgs = opts.spawnArgs;
    this.extraEnv = opts.env;
    this.turnTimeoutMs = opts.turnTimeoutMs ?? 45_000;
    this.healthTimeoutMs = opts.healthTimeoutMs ?? 15_000;
  }

  private get baseUrl(): string {
    return this.customBaseUrl ?? `http://127.0.0.1:${this.port}`;
  }

  private async ensureServer(signal?: AbortSignal): Promise<number> {
    if (this.disposed) throw new Error("OpenCodeWarmMotorClient disposed");
    const checkHealth = async () => {
      try {
        const combined = createCombinedAbortSignal(800, signal, "opencode_health_timeout");
        try {
          const r = await fetch(`${this.baseUrl}/global/health`, { signal: combined.signal });
          return r.ok;
        } finally {
          combined.cleanup();
        }
      } catch {
        return false;
      }
    };
    if (!(await checkHealth())) {
      if (this.customBaseUrl) {
        throw new Error("opencode_server_unhealthy");
      }
      const myGen = ++this.childGen;
      const cwd = resolveScratchDir();
      const args = this.spawnArgs ?? ["serve", "--port", String(this.port), "--hostname", "127.0.0.1"];
      const child = spawn(this.binPath, args, {
        stdio: ["ignore", "pipe", "pipe"],
        cwd,
        env: this.extraEnv ? { ...process.env, ...this.extraEnv } : process.env,
        windowsHide: true,
      });
      child.stdout?.resume();
      child.stderr?.resume();
      this.child = child;
      const deadline = Date.now() + this.healthTimeoutMs;
      while (Date.now() < deadline) {
        if (signal?.aborted) throw new Error("aborted");
        if (await checkHealth()) break;
        await new Promise((r) => setTimeout(r, 150));
      }
      if (!(await checkHealth())) throw new Error("opencode_server_unhealthy");
      if (this.childGen !== myGen) throw new Error("opencode_stale_generation");
    } else if (this.childGen === 0) {
      this.childGen = 1;
    }

    if (!this.sessionId || this.turnCount >= 16) {
      const combined = createCombinedAbortSignal(10_000, signal, "opencode_session_timeout");
      try {
        const res = await fetch(`${this.baseUrl}/session`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ title: `cua-motor-${this.model}` }),
          signal: combined.signal,
        });
        if (!res.ok) throw new Error(`opencode_session_http_${res.status}`);
        const body = (await res.json()) as { id?: string };
        this.sessionId = body.id ?? null;
        this.turnCount = 0;
        if (!this.sessionId) throw new Error("opencode_no_session_id");
      } finally {
        combined.cleanup();
      }
    }
    return this.childGen;
  }

  async warmUp(): Promise<void> {
    await this.ensureServer();
  }

  async planTurn(input: CuaMotorTurnInput): Promise<CuaMotorTurnResult> {
    if (this.disposed) throw new Error("OpenCodeWarmMotorClient disposed");
    if (input.signal?.aborted) throw new Error("aborted");

    const myGen = await this.ensureServer(input.signal);
    const requestId = `opencode-req-${++this.requestSeq}`;
    const mode = input.mode ?? "plan";
    const t0 = Date.now();
    const mime = input.imageMimeType || "image/jpeg";
    const timeoutMs = input.timeoutMs ?? this.turnTimeoutMs;
    const combined = createCombinedAbortSignal(timeoutMs, input.signal, "opencode_motor_timeout");
    try {
      const res = await fetch(`${this.baseUrl}/session/${this.sessionId}/message`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: { providerID: this.upstream, modelID: this.model },
          system: `${input.systemInstruction}\n${mode === "verify" ? VERIFY_JSON_CONTRACT : PLAN_JSON_CONTRACT}`,
          tools: {},
          parts: [
            { type: "file", mime, filename: "frame.jpg", url: `data:${mime};base64,${input.imageBase64}` },
            { type: "text", text: input.prompt },
          ],
        }),
        signal: combined.signal,
      });
      const ms = Date.now() - t0;
      if (!res.ok) throw new Error(`opencode_http_${res.status}`);
      const body = (await res.json()) as { parts?: Array<{ type?: string; text?: string }> };
      const text = (body.parts ?? [])
        .filter((p) => p.type === "text" && typeof p.text === "string")
        .map((p) => p.text!)
        .join("\n");
      this.turnCount += 1;
      return {
        functionCalls: parseMotorJsonResponse(text, mode),
        text,
        ms,
        model: `${this.upstream}/${this.model}`,
        provider: this.provider,
        requestId,
        childGen: myGen,
      };
    } catch (err) {
      if (combined.didTimeout()) {
        throw new Error("opencode_motor_timeout");
      }
      if (input.signal?.aborted) {
        throw new Error("aborted");
      }
      throw err;
    } finally {
      combined.cleanup();
    }
  }

  dispose(): void {
    this.disposed = true;
    const c = this.child;
    this.child = null;
    this.sessionId = null;
    if (!c) return;
    try {
      c.kill("SIGTERM");
    } catch {
      // ignore
    }
    const killTimer = setTimeout(() => {
      try {
        if (c.exitCode == null && c.signalCode == null) c.kill("SIGKILL");
      } catch {
        // ignore
      }
    }, 400);
    killTimer.unref?.();
  }
}

export { OpenCodeWarmMotorClient as OpenCodeMotorClient };

export function createCuaMotorClient(
  entry: CuaMotorCatalogEntry,
  bins?: Partial<Record<CuaMotorProviderId, string>>,
): CuaMotorClient | null {
  switch (entry.transport) {
    case "claude-stream-json":
      return new ClaudeWarmMotorClient(entry, bins?.claude ?? "claude");
    case "codex-app-server":
      return new CodexWarmMotorClient(entry, bins?.codex ?? "codex");
    case "agy-acp":
      return new AntigravityWarmMotorClient(entry, bins?.antigravity ?? "agy");
    case "opencode-http":
      return new OpenCodeWarmMotorClient(entry, bins?.opencode ?? "opencode");
    case "gemini-rest":
      return null; // Handled directly by fastCuaLoop's native Gemini REST path
  }
}
