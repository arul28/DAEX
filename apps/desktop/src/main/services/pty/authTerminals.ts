import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import os from "node:os";
import { promisify } from "node:util";
import { codedError } from "../../../shared/codedError";
import type { AuthTerminalFrame, AuthTerminalRequest, PtyCreateArgs, PtyCreateResult } from "../../../shared/types";
import { spawnLoginPty, stopLoginPty, type LoginPty } from "../shared/cliLoginPty";
import { refreshClaudeTerminalLogin } from "../providerAccounts/machineProviderLoginRunner";
import { requirePinnedProviderCli } from "./pinnedProviderCli";

const prefix = "auth-pty-";
export const newAuthTerminalId = () => prefix + randomUUID();
const maxTerminals = 6;
const bufferLimit = 128 * 1024;

export function denyAuthTerminal(target: unknown): void {
  const ids = target as Record<string, unknown> | null;
  if ([target, ids?.terminalId, ids?.ptyId, ids?.sessionId, ids?.chatSessionId].some(id => typeof id === "string" && id.trim().startsWith(prefix))) {
    throw codedError("Only the sign-in window can use this terminal.", "auth_terminal_forbidden");
  }
}

type PrivateTerminal = {
  pty: LoginPty;
  startedAt: number;
  output: string;
  offset: number;
  exitCode: number | null;
  expiry: NodeJS.Timeout;
  verify: () => Promise<{ verified: boolean; email: string | null }>;
};

/**
 * Intentionally separate from the session map, the terminal event bus and
 * transcript mirrors. Only the sheet that holds the random id pulls bytes.
 */
export function createAuthTerminals(clamp: (cols: number, rows: number) => { cols: number; rows: number }) {
  const terminals = new Map<string, PrivateTerminal>();
  const dispose = (id: string) => {
    const entry = terminals.get(id);
    if (!entry) return;
    terminals.delete(id);
    clearTimeout(entry.expiry);
    entry.output = "";
    if (entry.exitCode === null) stopLoginPty(entry.pty);
  };

  async function create(args: PtyCreateArgs): Promise<PtyCreateResult> {
    const cli = await requirePinnedProviderCli("claude");
    // Check after resolving the binary, with no await before the map insertion.
    if (terminals.size >= maxTerminals) {
      throw codedError("Close another sign-in window before starting a new one.", "auth_terminal_limit");
    }
    const env: NodeJS.ProcessEnv = { ...process.env, ...cli.env };
    if (args.env?.CLAUDE_CONFIG_DIR) env.CLAUDE_CONFIG_DIR = args.env.CLAUDE_CONFIG_DIR;
    // Do not let an inherited key or an old subscription satisfy a new login.
    delete env.ANTHROPIC_API_KEY;
    delete env.ANTHROPIC_AUTH_TOKEN;
    delete env.CLAUDE_CODE_OAUTH_TOKEN;
    const ptyId = newAuthTerminalId();
    const pty = spawnLoginPty(cli.command, ["auth", "login"], env, clamp(args.cols, args.rows));
    let observedSignedOut = false;
    const entry: PrivateTerminal = {
      pty, startedAt: Date.now(), output: "", offset: 0, exitCode: null,
      expiry: setTimeout(() => dispose(ptyId), 15 * 60_000),
      async verify() {
        const { stdout } = await promisify(execFile)(cli.command, ["auth", "status", "--json"], {
          cwd: os.homedir(), env, timeout: 8_000, windowsHide: true,
        }).catch((error: { stdout?: string }) => ({ stdout: error.stdout ?? "" }));
        let status: { loggedIn?: unknown; email?: unknown } | null;
        try {
          status = JSON.parse(stdout);
        } catch {
          // A partial status write must not drop the terminal frame or end the login.
          return { verified: false, email: null };
        }
        if (status?.loggedIn === false) observedSignedOut = true;
        const verified = status?.loggedIn === true && (entry.exitCode === 0 || (entry.exitCode === null && observedSignedOut));
        if (verified && terminals.has(ptyId)) {
          await refreshClaudeTerminalLogin(args.env?.CLAUDE_CONFIG_DIR).catch(() => {});
        }
        return { verified, email: verified && typeof status?.email === "string" ? status.email : null };
      },
    };
    entry.expiry.unref();
    terminals.set(ptyId, entry);
    pty.onData(data => {
      entry.output = (entry.output + data).slice(-bufferLimit);
      entry.offset += data.length;
    });
    pty.onExit(({ exitCode }) => { entry.exitCode = exitCode; });
    try {
      await pty.started;
      return { ptyId, sessionId: ptyId, pid: null };
    } catch (error) {
      dispose(ptyId);
      throw error;
    }
  }

  async function exchange(request: AuthTerminalRequest): Promise<AuthTerminalFrame> {
    if (!request || typeof request !== "object" || typeof request.ptyId !== "string") {
      throw codedError("A sign-in terminal id is required.", "invalid_argument");
    }
    const entry = terminals.get(request.ptyId);
    if (request.dispose === true) dispose(request.ptyId);
    if (!entry || request.dispose === true) return { output: "", offset: 0, exitCode: -1 };
    if (entry.exitCode === null) {
      if (request.cols && request.rows) {
        const size = clamp(request.cols, request.rows);
        entry.pty.resize(size.cols, size.rows);
      }
      if (typeof request.data === "string" && request.data) entry.pty.write(request.data);
    }
    const status = request.verify === true ? await entry.verify() : undefined;
    const start = Math.max(0, (request.offset ?? entry.offset) - entry.offset + entry.output.length);
    return { output: entry.output.slice(start), offset: entry.offset, exitCode: entry.exitCode, ...status };
  }

  return {
    create,
    exchange,
    // Exit frames stay readable until disposal. Only live login processes
    // keep the machine awake, and only their start times leave this map.
    activeStarts: () => [...terminals.values()].filter(entry => entry.exitCode === null).map(entry => entry.startedAt),
    disposeAll: () => { for (const id of terminals.keys()) dispose(id); },
  };
}
