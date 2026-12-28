import { parseJsonAuthStatus } from "../ai/authDetector";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { codedError } from "../../../shared/codedError";
import type { AuthTerminalFrame, AuthTerminalProvider, AuthTerminalRequest, PtyCreateArgs, PtyCreateResult } from "../../../shared/types";
import { spawnLoginPty, stopLoginPty, type LoginPty } from "../shared/cliLoginPty";
import { codexTerminalConfigHome, refreshClaudeTerminalLogin, refreshCodexTerminalLogin } from "../providerAccounts/machineProviderLoginRunner";
import { codexLoginInKeyring } from "../ai/codexKeyringAuth";
import { probeSavedCodexLogin } from "../ai/providerConnectionStatus";
import { readNativeCodexAccount } from "../usage/providerAccountIdentity";
import { requirePinnedProviderCli } from "./pinnedProviderCli";

const prefix = "auth-pty-";
const newAuthTerminalId = () => prefix + randomUUID();
const maxTerminals = 6;
const bufferLimit = 128 * 1024;
const CODEX_STRIPPED_ENV_KEY = /^(?:OPENAI_API_KEY|CODEX_API_KEY|OPENAI_BASE_URL|OPENAI_ORG_ID|OPENAI_PROJECT_ID|CODEX_HOME)$/i;

/**
 * Stage `codex login --device-auth` in a private temporary CODEX_HOME so
 * starting or abandoning the sign-in flow cannot delete or revoke an existing
 * working `auth.json` on the real home before the user approves the login.
 */
function prepareCodexStagingHome(realHome: string): string {
  const stagingHome = fs.mkdtempSync(path.join(os.tmpdir(), "daex-codex-login-"));
  try {
    fs.chmodSync(stagingHome, 0o700);
  } catch {
    // Best-effort on platforms without POSIX mode bits.
  }
  let rawConfig = "";
  try {
    rawConfig = fs.readFileSync(path.join(realHome, "config.toml"), "utf8");
  } catch {
    // Missing config.toml is normal on a fresh home.
  }
  const stripped = rawConfig.replace(/^[ \t]*cli_auth_credentials_store[ \t]*=[^\r\n]*(\r?\n|$)/gm, "");
  const nextConfig = `cli_auth_credentials_store = "file"\n${stripped}`;
  fs.writeFileSync(path.join(stagingHome, "config.toml"), nextConfig, { encoding: "utf8", mode: 0o600 });
  return stagingHome;
}

async function fileNonEmpty(filePath: string): Promise<boolean> {
  try {
    const stat = await fs.promises.stat(filePath);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

/** Atomically copy staged `auth.json` into `realHome` (same-dir rename avoids EXDEV). */
async function commitStagedCodexAuth(stagingHome: string, realHome: string): Promise<void> {
  const raw = await fs.promises.readFile(path.join(stagingHome, "auth.json"));
  await fs.promises.mkdir(realHome, { recursive: true, mode: 0o700 });
  const tmpPath = path.join(realHome, `.auth.json.daex-${randomUUID()}.tmp`);
  try {
    await fs.promises.writeFile(tmpPath, raw, { mode: 0o600 });
    await fs.promises.chmod(tmpPath, 0o600).catch(() => {});
    await fs.promises.rename(tmpPath, path.join(realHome, "auth.json"));
  } catch (error) {
    await fs.promises.rm(tmpPath, { force: true }).catch(() => {});
    throw error;
  }
}

export function denyAuthTerminal(target: unknown): void {
  const ids = target as Record<string, unknown> | null;
  if ([target, ids?.terminalId, ids?.ptyId, ids?.sessionId, ids?.chatSessionId].some(id => typeof id === "string" && id.trim().startsWith(prefix))) {
    throw codedError("Only the sign-in window can use this terminal.", "auth_terminal_forbidden");
  }
}

type PrivateTerminal = {
  pty: LoginPty;
  startedAt: number;
  lastInputSeq: number;
  output: string;
  offset: number;
  exitCode: number | null;
  expiry: NodeJS.Timeout;
  cleanup?: () => void;
  verify: () => Promise<{ verified: boolean; email: string | null }>;
};

/**
 * Intentionally separate from the session map, the terminal event bus and
 * transcript mirrors. Only the sheet that holds the random id pulls bytes.
 */
export function createAuthTerminals(clamp: (cols: number, rows: number) => { cols: number; rows: number }) {
  const terminals = new Map<string, PrivateTerminal>();
  const onExit = () => disposeAll({ sync: true });
  const dispose = (id: string, options?: { sync?: boolean }) => {
    const entry = terminals.get(id);
    if (!entry) return;
    terminals.delete(id);
    clearTimeout(entry.expiry);
    entry.output = "";
    if (!terminals.size) process.off("exit", onExit);
    if (entry.exitCode === null) stopLoginPty(entry.pty, options);
    entry.cleanup?.();
  };
  const disposeAll = (options?: { sync?: boolean }) => {
    for (const id of terminals.keys()) dispose(id, options);
  };

  async function create(args: PtyCreateArgs): Promise<PtyCreateResult> {
    const provider: AuthTerminalProvider = args.authProvider === "codex" ? "codex" : "claude";
    const cli = await requirePinnedProviderCli(provider);
    // Check after resolving the binary, with no await before the map insertion.
    if (terminals.size >= maxTerminals) {
      throw codedError("Close another sign-in window before starting a new one.", "auth_terminal_limit");
    }
    const env: NodeJS.ProcessEnv = { ...process.env, ...cli.env };
    let codexHome: string | undefined;
    let stagingHome: string | null = null;
    const cleanupStaging = () => {
      if (!stagingHome) return;
      const dir = stagingHome;
      stagingHome = null;
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup of the temporary staging directory.
      }
    };
    if (provider === "codex") {
      // Do not let an inherited API key or endpoint override satisfy a new subscription login.
      for (const key of Object.keys(env)) {
        if (CODEX_STRIPPED_ENV_KEY.test(key)) delete env[key];
      }
      codexHome = args.env?.CODEX_HOME?.trim() || codexTerminalConfigHome();
      if (!codexLoginInKeyring(codexHome)) {
        stagingHome = prepareCodexStagingHome(codexHome);
        env.CODEX_HOME = stagingHome;
      } else {
        env.CODEX_HOME = codexHome;
      }
      env.TERM = "xterm-256color";
      env.BROWSER = "true";
    } else {
      if (args.env?.CLAUDE_CONFIG_DIR) env.CLAUDE_CONFIG_DIR = args.env.CLAUDE_CONFIG_DIR;
      // Do not let an inherited key or an old subscription satisfy a new login.
      delete env.ANTHROPIC_API_KEY;
      delete env.ANTHROPIC_AUTH_TOKEN;
      delete env.CLAUDE_CODE_OAUTH_TOKEN;
      delete env.CLAUDE_CODE_USE_BEDROCK;
      delete env.CLAUDE_CODE_USE_VERTEX;
    }
    const ptyId = newAuthTerminalId();
    const loginArgs = provider === "codex"
      ? [...(cli.leadingArgs ?? []), "login", "--device-auth"]
      : [...(cli.leadingArgs ?? []), "auth", "login"];
    let pty: LoginPty;
    try {
      pty = spawnLoginPty(cli.command, loginArgs, env, clamp(args.cols, args.rows));
    } catch (error) {
      cleanupStaging();
      throw error;
    }
    let observedSignedOut = false;
    let probedInitialKeyring = false;
    let committed = false;
    let committedEmail: string | null = null;
    let verifying: ReturnType<PrivateTerminal["verify"]> | undefined;
    const entry: PrivateTerminal = {
      pty, startedAt: Date.now(), lastInputSeq: -1, output: "", offset: 0, exitCode: null,
      expiry: setTimeout(() => dispose(ptyId), 15 * 60_000),
      cleanup: cleanupStaging,
      verify() {
        return verifying ??= verify().finally(() => { verifying = undefined; });
      },
    };
    async function verify() {
      if (provider === "codex") {
        if (committed) {
          return { verified: terminals.has(ptyId), email: terminals.has(ptyId) ? committedEmail : null };
        }
        if (stagingHome) {
          const stagedAuth = path.join(stagingHome, "auth.json");
          if (!(await fileNonEmpty(stagedAuth))) {
            return { verified: false, email: null };
          }
          const account = await readNativeCodexAccount(stagingHome).catch(() => undefined);
          const verified = account?.type === "chatgpt" && terminals.has(ptyId)
            && (entry.exitCode === 0 || entry.exitCode === null);
          if (!verified) return { verified: false, email: null };
          await commitStagedCodexAuth(stagingHome, codexHome!);
          committed = true;
          committedEmail = typeof account.email === "string" ? account.email : null;
          cleanupStaging();
          await refreshCodexTerminalLogin(codexHome).catch(() => {});
          return { verified: true, email: committedEmail };
        }
        const probe = await probeSavedCodexLogin({ CODEX_HOME: codexHome! }, { fresh: true }).catch(() => "unreadable" as const);
        if (probe === "absent") {
          observedSignedOut = true;
          return { verified: false, email: null };
        }
        if (entry.exitCode !== 0 && !observedSignedOut && probedInitialKeyring) {
          return { verified: false, email: null };
        }
        probedInitialKeyring = true;
        const account = await readNativeCodexAccount(codexHome!).catch(() => undefined);
        if (account === null || (account !== undefined && account.type !== "chatgpt")) observedSignedOut = true;
        const verified = account?.type === "chatgpt" && terminals.has(ptyId)
          && (entry.exitCode === 0 || (entry.exitCode === null && observedSignedOut));
        if (verified) await refreshCodexTerminalLogin(codexHome).catch(() => {});
        const email = account?.email;
        return { verified, email: verified && typeof email === "string" ? email : null };
      }
      const { stdout } = await promisify(execFile)(cli.command, ["auth", "status", "--json"], {
        cwd: os.homedir(), env, timeout: 8_000, windowsHide: true,
      }).catch((error: { stdout?: string }) => ({ stdout: error.stdout ?? "" }));
      const status = parseJsonAuthStatus(stdout);
      if (status?.authenticated === false) observedSignedOut = true;
      const verified = status?.authenticated === true && terminals.has(ptyId)
        && (entry.exitCode === 0 || (entry.exitCode === null && observedSignedOut));
      if (verified) await refreshClaudeTerminalLogin(env.CLAUDE_CONFIG_DIR).catch(() => {});
      const email = status?.json.email;
      return { verified, email: verified && typeof email === "string" ? email : null };
    }
    if (!terminals.size) process.once("exit", onExit);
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
      if (typeof request.data === "string" && request.data) {
        const seq = request.inputSeq;
        if (seq !== undefined && (!Number.isSafeInteger(seq) || seq < 0)) {
          throw codedError("Invalid terminal input sequence.", "invalid_argument");
        }
        if (seq === undefined || seq > entry.lastInputSeq) {
          entry.pty.write(request.data);
          if (seq !== undefined) entry.lastInputSeq = seq;
        }
      }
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
    disposeAll,
  };
}
