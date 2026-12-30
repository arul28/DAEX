import os from "node:os";
import { spawn, type ChildProcess } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { stripInheritedProviderHomeEnv } from "../../../shared/parentAgentEnv";
import { userProcessEnv } from "../shared/hostRuntimeEnv";
import { resolveCodexExecutable } from "../ai/codexExecutable";
import { requireInstalledPinnedProviderExecutable } from "../ai/pinnedProviderTools";
import { CODEX_APP_SERVER_STARTUP_ARGS } from "../../../shared/pinnedToolSpawnEnv";
import { resolveCliSpawnInvocation, terminateProcessTree } from "../shared/processExecution";
import { offThreadSpawnEnabled, OffThreadChild, spawnOffThread, terminateOffThreadChildTree } from "../shared/offThreadSpawn";
import { PROVIDER_INSTANCE_ENV_KEY } from "../../../shared/types/providerInstances";
import { codexConfigHome } from "../shared/providerConfigHomes";
import { isRecord, safeJsonParse } from "../shared/utils";
import type { Logger } from "../logging/logger";

const CODEX_CLI_RPC_TIMEOUT_MS = 10_000;

function isBenignStdinCloseError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as { code?: unknown }).code;
  return code === "EPIPE" || code === "ERR_STREAM_DESTROYED";
}

/**
 * The app-server started and then exited non-zero.
 *
 * Distinguished from a spawn failure or a timeout because the quota poll
 * reports it with its own sentence — the CLI ran and refused, which is a
 * different fact for the user than "Codex could not be reached".
 */
export class CodexAppServerExitError extends Error {
  constructor(readonly exitCode: number | null) {
    super("codex CLI RPC exited with non-zero code");
    this.name = "CodexAppServerExitError";
  }
}

type CodexAppServerRpcRequest = {
  id: number;
  method: string;
  params?: unknown;
};

/**
 * Run one short-lived `codex app-server` and collect the JSON-RPC results.
 *
 * The quota meter and reset-credit claims share the same launch settings.
 * Use a read-only sandbox, never-ask approvals and a per-call environment
 * pointing `CODEX_HOME` at ONE account, and a hard timeout that kills the
 * process tree. `process.env` is never mutated; this poller shares a process
 * with every chat and PTY launch, and a mutation here would move their config
 * home too.
 *
 * Throws on a missing binary, a spawn failure, a non-zero exit, or the timeout.
 * Callers decide what an unavailable app-server means for them — a poll
 * degrades, a credit spend fails loudly.
 *
 * stdin stays open until every requested response id has arrived (or the
 * timeout kills the tree). The app-server aborts an in-flight request the
 * instant it sees stdin EOF, and a rate-limit read is a network round-trip —
 * closing stdin right after the write returned only the `initialize` reply and
 * silently dropped the read.
 */
/** What runCodexAppServerJsonRpc needs from a child; ChildProcess and OffThreadChild both fit. */
type CodexRpcChild = {
  stdout: { on(event: "data", listener: (chunk: Buffer) => void): unknown } | null;
  stderr: { on(event: "data", listener: (chunk: Buffer) => void): unknown } | null;
  stdin: {
    on(event: "error", listener: (error: Error) => void): unknown;
    write(text: string): boolean;
    end(): unknown;
  } | null;
  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: "close", listener: (code: number | null) => void): unknown;
};

export async function runCodexAppServerJsonRpc(args: {
  logger: Logger;
  configHome?: string;
  requests: readonly CodexAppServerRpcRequest[];
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<Map<number, { result?: Record<string, unknown>; error?: unknown }>> {
  const { logger, configHome, requests, signal } = args;
  signal?.throwIfAborted();
  const timeoutMs = args.timeoutMs ?? CODEX_CLI_RPC_TIMEOUT_MS;
  // ADE's pinned Codex when it is here. A usage read never downloads it.
  const codexPath = requireInstalledPinnedProviderExecutable("codex", () => resolveCodexExecutable()).path;
  const lines = [
    JSON.stringify({
      jsonrpc: "2.0",
      id: 0,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: { experimentalApi: true, elicitation: {} },
        clientInfo: {
          name: "ade-codex-rpc-client",
          title: "Codex",
          version: "0.47.0",
        },
      },
    }),
    JSON.stringify({ jsonrpc: "2.0", method: "initialized", params: {} }),
    ...requests.map((request) => JSON.stringify({
      jsonrpc: "2.0",
      id: request.id,
      method: request.method,
      params: request.params ?? {},
    })),
  ];
  const combined = `${lines.join("\n")}\n`;

  const env = userProcessEnv();
  stripInheritedProviderHomeEnv(env);
  if (configHome) {
    // Shell API settings are for the base account only. A second account
    // keeps its own credentials and endpoint, even after promotion.
    for (const key of Object.keys(env)) {
      if (/^(?:OPENAI_API_KEY|CODEX_API_KEY|OPENAI_BASE_URL|CODEX_HOME|OPENAI_ORG_ID|OPENAI_PROJECT_ID)$/i.test(key)) delete env[key];
    }
    env[PROVIDER_INSTANCE_ENV_KEY.codex] = configHome;
  } else {
    const codexHomeKey = Object.keys(env).find((key) => key.toLowerCase() === "codex_home");
    if (codexHomeKey && env[codexHomeKey]) {
      const resolved = codexConfigHome({ env: { CODEX_HOME: env[codexHomeKey] } });
      delete env[codexHomeKey];
      env[PROVIDER_INSTANCE_ENV_KEY.codex] = resolved;
    }
  }
  const invocation = resolveCliSpawnInvocation(
    codexPath,
    [...CODEX_APP_SERVER_STARTUP_ARGS, "-s", "read-only", "-a", "never", "app-server"],
    env,
  );

  const responses = new Map<number, { result?: Record<string, unknown>; error?: unknown }>();
  const exitCode = await new Promise<number | null>(
    (resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const finish = (callback: () => void) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", abort);
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        callback();
      };
      // On Windows a process start runs on the calling thread, and this one
      // (often during a project open) held the brain ~500 ms there, so both
      // native codex.exe and .cmd shims start on the off-thread spawner.
      const child: CodexRpcChild = offThreadSpawnEnabled()
        ? spawnOffThread(invocation.command, invocation.args, {
          env,
          cwd: os.homedir(),
          detached: process.platform !== "win32",
          windowsVerbatimArguments: invocation.windowsVerbatimArguments,
          keepStdinOpen: true,
        })
        : spawn(invocation.command, invocation.args, {
          stdio: ["pipe", "pipe", "pipe"],
          cwd: os.homedir(),
          detached: process.platform !== "win32",
          env,
          windowsVerbatimArguments: invocation.windowsVerbatimArguments,
          windowsHide: true,
        });

      const fail = (error: Error) => finish(() => {
        if (child instanceof OffThreadChild) terminateOffThreadChildTree(child, "SIGKILL");
        else terminateProcessTree(child as ChildProcess, "SIGKILL");
        reject(error);
      });
      const abort = () => fail(new Error("Codex quota probe aborted"));
      signal?.addEventListener("abort", abort, { once: true });
      const decoder = new StringDecoder("utf8");
      let received = 0;
      const maxStdout = 512_000;

      // Every requested response id must arrive before stdin closes. The
      // app-server interleaves notifications (configWarning,
      // remoteControl/status/changed, account/updated) between replies; they
      // carry no numeric id and are ignored here.
      const pendingResponseIds = new Set<number>(requests.map((request) => request.id));
      let stdinClosed = false;
      let stdoutCarry = "";
      const closeStdinOnceRepliesArrive = () => {
        if (stdinClosed || pendingResponseIds.size > 0) return;
        stdinClosed = true;
        try {
          child.stdin?.end();
        } catch (err) {
          if (!isBenignStdinCloseError(err)) fail(new Error("Codex stdin close failed"));
        }
      };
      const consumeStdoutLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed.length) return;
        const parsed = safeJsonParse<Record<string, unknown>>(trimmed, {});
        if (!isRecord(parsed) || typeof parsed.id !== "number" || !pendingResponseIds.has(parsed.id)) return;
        if (isRecord(parsed.result)) responses.set(parsed.id, { result: parsed.result });
        else if (parsed.error) responses.set(parsed.id, { error: parsed.error });
        else if (!("result" in parsed)) return;
        pendingResponseIds.delete(parsed.id);
      };
      child.stdout?.on("data", (chunk: Buffer) => {
        if (settled) return;
        received += chunk.length;
        if (received > maxStdout) return fail(new Error("Codex response exceeded limit"));
        stdoutCarry += decoder.write(chunk);
        const lines = stdoutCarry.split("\n");
        stdoutCarry = lines.pop() ?? "";
        for (const line of lines) consumeStdoutLine(line);
        closeStdinOnceRepliesArrive();
      });
      // Drain diagnostics without retaining or logging provider output.
      child.stderr?.on("data", () => {});
      timer = setTimeout(() => {
        logger.warn("usage.poll.codex_cli_rpc_timeout", { timeoutMs });
        fail(new Error("Codex CLI RPC timed out"));
      }, timeoutMs);
      timer.unref?.();

      child.on("error", (error) => {
        logger.warn("usage.poll.codex_cli_rpc_spawn_failed", {});
        fail(error);
      });
      child.on("close", (code) => {
        const tail = stdoutCarry + decoder.end();
        stdoutCarry = "";
        if (tail.trim()) consumeStdoutLine(tail);
        finish(() => resolve(code));
      });
      const stdinFailed = (error: unknown) => {
        if (settled || (stdinClosed && isBenignStdinCloseError(error))) return;
        logger.warn("usage.poll.codex_cli_rpc_stdin_failed", {});
        fail(new Error("Codex stdin write failed"));
      };
      child.stdin?.on("error", stdinFailed);
      try {
        child.stdin?.write(combined);
      } catch (error) {
        stdinFailed(error);
        return;
      }
      // With no requests there is nothing to wait for; otherwise the stdout
      // handler closes stdin once every reply is in.
      closeStdinOnceRepliesArrive();
    },
  );

  if (exitCode !== 0) {
    logger.warn("usage.poll.codex_cli_rpc_non_zero_exit", { exitCode });
    throw new CodexAppServerExitError(exitCode);
  }
  return responses;
}
