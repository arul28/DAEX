import fs from "node:fs";
import path from "node:path";
import type { UsageWindow } from "../../../shared/types";
import { stripAnsi } from "../../../shared/ansiStrip";
import { resolveDefaultAdeHome } from "../../../shared/adeDirNames";
import { stripInheritedProviderHomeEnv, stripParentClaudeSessionEnv } from "../../../shared/parentAgentEnv";
import { providerSelfUpdateEnv } from "../../../shared/pinnedToolSpawnEnv";
import { PROVIDER_INSTANCE_ENV_KEY } from "../../../shared/types/providerInstances";
import { resolveClaudeCodeExecutable } from "../ai/claudeCodeExecutable";
import { requireInstalledPinnedProviderExecutable } from "../ai/pinnedProviderTools";
import type { Logger } from "../logging/logger";
import { backgroundPtyReady, hostedPtySpawner, stopBackgroundPty } from "../pty/backgroundPty";
import { loadNodePty } from "../shared/lazyPackages";
import { ensureNodePtySpawnHelperExecutable } from "../pty/nodePtySpawnHelper";
import { userProcessEnv } from "../shared/hostRuntimeEnv";
import { resolveCliSpawnInvocation } from "../shared/processExecution";
import { computeResetsInMs } from "./providerQuotaParsers";

// The Claude CLI `/usage` probe: starts `claude` in a PTY, asks for `/usage`,
// and reads the session and weekly windows off its panel. The usage poller
// falls back to it only for a CLI without the get_usage control request.

/** Keep the base CLI's API/cloud configuration out of scoped subscription probes. */
export function claudeUsageEnv(configHome?: string): NodeJS.ProcessEnv {
  const env = userProcessEnv();
  stripParentClaudeSessionEnv(env);
  stripInheritedProviderHomeEnv(env);
  for (const key of Object.keys(env)) {
    if (/^(?:CLAUDECODE|CLAUDE_CODE_(?:OAUTH_TOKEN.*|SESSION_ACCESS_TOKEN))$/i.test(key)
      || (configHome && /^(?:CLAUDE_CODE_USE_.*|ANTHROPIC_(?:API_KEY|AUTH_TOKEN|BASE_URL))$/i.test(key))) {
      delete env[key];
    }
  }
  if (configHome) env[PROVIDER_INSTANCE_ENV_KEY.claude] = configHome;
  return { ...env, ...providerSelfUpdateEnv("claude") };
}

const CLAUDE_CLI_USAGE_TIMEOUT_MS = 16_000;
/** Output silence that means the CLI finished drawing a screen. */
const CLAUDE_CLI_QUIET_MS = 400;
const CLAUDE_CLI_TRUST_CONFIRM_DELAY_MS = 600;
/** `/usage` is typed again when a menu that opened in its way swallowed it. */
const CLAUDE_CLI_USAGE_RESEND_MS = 3_000;
const CLAUDE_CLI_USAGE_MAX_SENDS = 4;
/** After a `/usage` probe times out, that account's next probe waits 1, 2, 4… minutes, at most 30. */
const CLAUDE_CLI_PROBE_BACKOFF_BASE_MS = 60_000;
const CLAUDE_CLI_PROBE_BACKOFF_MAX_MS = 30 * 60_000;

function parseClaudeCliReset(raw: string | null, fallbackDurationMs: number, nowMs = Date.now()): string {
  if (!raw) return new Date(nowMs + fallbackDurationMs).toISOString();
  const cleaned = raw
    .replace(/^\s*resets?\s*(?:at\s*)?/i, "")
    .replace(/\([^)]*\)/g, "")
    .replace(/\bat\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();

  const timeOnly = cleaned.match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)$/i);
  if (timeOnly) {
    let hour = Number(timeOnly[1]);
    const minute = Number(timeOnly[2] ?? 0);
    const suffix = timeOnly[3]?.toLowerCase();
    if (suffix === "pm" && hour < 12) hour += 12;
    if (suffix === "am" && hour === 12) hour = 0;
    const next = new Date(nowMs);
    next.setHours(hour, minute, 0, 0);
    if (next.getTime() <= nowMs) next.setDate(next.getDate() + 1);
    return next.toISOString();
  }

  const hasYear = /\b\d{4}\b/.test(cleaned);
  const candidateText = hasYear ? cleaned : `${cleaned} ${new Date(nowMs).getFullYear()}`;
  let parsed = Date.parse(candidateText);
  if (Number.isFinite(parsed)) {
    if (!hasYear && parsed < nowMs - 86_400_000) {
      parsed = Date.parse(`${cleaned} ${new Date(nowMs).getFullYear() + 1}`);
    }
    if (Number.isFinite(parsed) && parsed > nowMs - 86_400_000) return new Date(parsed).toISOString();
  }
  return new Date(nowMs + fallbackDurationMs).toISOString();
}

function parseClaudeCliWindow(
  text: string,
  label: RegExp,
  windowType: UsageWindow["windowType"],
  durationMs: number,
): UsageWindow | null {
  const match = label.exec(text);
  if (!match || match.index == null) return null;
  const tail = text.slice(match.index, match.index + 1_400);
  const boundary = tail.slice(1).search(/current\s+(?:session|week)/i);
  const block = boundary >= 0 ? tail.slice(0, boundary + 1) : tail;
  const percentMatch = block.match(/([0-9]{1,3}(?:\.[0-9]+)?)\s*%\s*(used|spent|consumed|left|remaining|available)?/i);
  if (!percentMatch) return null;
  const rawPercent = Math.max(0, Math.min(100, Number(percentMatch[1])));
  if (!Number.isFinite(rawPercent)) return null;
  const qualifier = percentMatch[2]?.toLowerCase();
  const percentUsed = qualifier === "used" || qualifier === "spent" || qualifier === "consumed"
    ? rawPercent
    : 100 - rawPercent;
  const resetMatch = block.match(/resets?\s*(?:at\s*)?([^\n\r]+)/i);
  const resetsAt = parseClaudeCliReset(resetMatch?.[0] ?? null, durationMs);
  return {
    provider: "claude",
    windowType,
    percentUsed,
    resetsAt,
    resetsInMs: computeResetsInMs(resetsAt),
    windowDurationMs: durationMs,
  };
}

/**
 * The CLI's output as plain text. Claude Code places words with cursor moves,
 * not spaces: a jump to a column (`CSI n G`, macOS and Linux), a move right
 * (`CSI n C`, ConPTY on Windows), a jump to a row (`CSI r;c H`). Read them as
 * a space or a line break, so "Current\x1b[10Gsession" is "Current session".
 */
function claudeCliScreenText(raw: string): string {
  return stripAnsi(
    raw
      .replace(/\x1b\[(\d*)C/g, (_match, count: string) => " ".repeat(Math.min(200, Number(count || 1))))
      .replace(/\x1b\[\d*G/g, " ")
      .replace(/\x1b\[\d*(?:;\d*)?[Hf]/g, "\n"),
  );
}

export function parseClaudeCliUsage(text: string): UsageWindow[] {
  return parseClaudeCliScreen(claudeCliScreenText(text));
}

function parseClaudeCliScreen(clean: string): UsageWindow[] {
  const panelStart = clean.toLowerCase().lastIndexOf("settings:");
  const panel = panelStart >= 0 ? clean.slice(panelStart) : clean;
  return [
    parseClaudeCliWindow(panel, /current\s+session/i, "five_hour", 5 * 60 * 60_000),
    parseClaudeCliWindow(panel, /current\s+week\s*\(all\s+models\)/i, "weekly", 7 * 24 * 60 * 60_000),
  ].filter((window): window is UsageWindow => window != null);
}

class ClaudeCliProbeTimeoutError extends Error {}

/** The probe running for each Claude config home ("" is the default home). */
const claudeCliProbesInFlight = new Map<string, Promise<string>>();
/** Accounts whose last probe timed out: no new probe until `untilMs`. */
const claudeCliProbeBackoff = new Map<string, { untilMs: number; failures: number }>();

/** A previous login's process and timeout cannot answer for the new login. */
export function resetClaudeCliProbeBackoff(configHome?: string): void {
  claudeCliProbeBackoff.delete(configHome ?? "");
  claudeCliProbesInFlight.delete(configHome ?? "");
}

/**
 * Reads `claude /usage` for one account. One probe runs per account at a time,
 * and after a probe times out (a hung or very slow CLI) the account's next
 * probes are skipped for a growing while, so a stuck CLI is not respawned on
 * every poll.
 */
export async function captureClaudeCliUsage(logger: Logger, configHome?: string, bypassBackoff = false): Promise<string> {
  const key = configHome ?? "";
  const inFlight = claudeCliProbesInFlight.get(key);
  if (inFlight) return await inFlight;
  const backoff = claudeCliProbeBackoff.get(key);
  if (!bypassBackoff && backoff && Date.now() < backoff.untilMs) {
    throw new Error(
      `Claude CLI /usage skipped: the last probe timed out; next try in ${Math.ceil((backoff.untilMs - Date.now()) / 1000)}s`,
    );
  }
  const probe: Promise<string> = runClaudeCliUsageProbe(logger, configHome).then(
    (output) => {
      if (claudeCliProbesInFlight.get(key) === probe) claudeCliProbeBackoff.delete(key);
      return output;
    },
    (error: unknown) => {
      if (error instanceof ClaudeCliProbeTimeoutError && claudeCliProbesInFlight.get(key) === probe) {
        const failures = (claudeCliProbeBackoff.get(key)?.failures ?? 0) + 1;
        const waitMs = Math.min(
          CLAUDE_CLI_PROBE_BACKOFF_MAX_MS,
          CLAUDE_CLI_PROBE_BACKOFF_BASE_MS * 2 ** Math.min(5, failures - 1),
        );
        claudeCliProbeBackoff.set(key, { untilMs: Date.now() + waitMs, failures });
        logger.warn("usage.claude_cli_probe_timeout", { failures, backoffMs: waitMs });
      }
      throw error;
    },
  ).finally(() => {
    if (claudeCliProbesInFlight.get(key) === probe) claudeCliProbesInFlight.delete(key);
  });
  claudeCliProbesInFlight.set(key, probe);
  return await probe;
}

/**
 * Starts the Claude CLI in a PTY, sends `/usage`, and returns what it printed.
 * The PTY runs in the supervised PTY host process (`hostedPtySpawner`), so a
 * slow ConPTY or a hung CLI costs this process only IPC; the timeout kills it.
 */
async function runClaudeCliUsageProbe(logger: Logger, configHome?: string): Promise<string> {
  const spawnHelperRepair = ensureNodePtySpawnHelperExecutable();
  if (spawnHelperRepair.status === "failed") {
    throw new Error(
      `node-pty spawn-helper (${spawnHelperRepair.path ?? "spawn-helper"}) is not executable: ${spawnHelperRepair.error}`,
    );
  }
  const nodePty = hostedPtySpawner(logger) ?? await loadNodePty();
  const resolved = requireInstalledPinnedProviderExecutable("claude", () => resolveClaudeCodeExecutable());
  const env = { ...claudeUsageEnv(configHome), TERM: "xterm-256color" };
  const invocation = resolveCliSpawnInvocation(resolved.path, [], env);
  const ptyArgs = invocation.windowsVerbatimArguments ? invocation.args.join(" ") : invocation.args;
  const cwd = path.join(resolveDefaultAdeHome(null), "cache", "claude-usage-probe");
  await fs.promises.mkdir(cwd, { recursive: true });

  return await new Promise<string>((resolve, reject) => {
    let output = "";
    let settled = false;
    let settleTimer: ReturnType<typeof setTimeout> | null = null;
    const answeredPrompts = new Set<string>();
    const terminal = nodePty.spawn(invocation.command, ptyArgs, {
      name: "xterm-256color",
      cols: 100,
      rows: 40,
      cwd,
      env,
    });
    let timeout: ReturnType<typeof setTimeout> | null = null;
    let keyTimer: ReturnType<typeof setInterval> | null = null;
    let exited = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      if (timeout) clearTimeout(timeout);
      if (keyTimer) clearInterval(keyTimer);
      if (settleTimer) clearTimeout(settleTimer);
      // A CLI that already exited has no tree left to end.
      if (!exited) stopBackgroundPty(terminal, { logger });
      if (error) reject(error);
      else resolve(output);
    };

    // Its default can be "No, exit", so Enter alone would quit. A key sent
    // while the menu is still drawing is lost or read as Esc ("Esc to cancel",
    // the CLI quits), and an Enter within 600 ms of Down still picks "No"
    // (both measured on Windows), so each key waits for the screen to go
    // quiet. The probe runs in DAEX's own empty cache folder.
    let trust: "none" | "seen" | "down" | "answered" = "none";
    let trustDownAt = 0;
    let trustAnsweredAt = 0;
    let latestScreen = "";
    let lastDataAt = 0;
    terminal.onData((chunk) => {
      lastDataAt = Date.now();
      if (output.length < 120_000) output += chunk.slice(0, 120_000 - output.length);
      // The latest screens only: the menus and the panel are the newest
      // output, and re-reading all 120 KB on every chunk costs this process.
      const clean = claudeCliScreenText(output.slice(-24_000));
      const lower = clean.toLowerCase();
      latestScreen = lower;
      // The folder-trust menu ("Quick safety check") is answered from the key
      // timer below once it has drawn and gone quiet.
      if (trust === "none" && lower.includes("yes, i trust this folder")) trust = "seen";
      const promptResponses = [
        ["do you trust the files in this folder?", "y\r"],
        ["ready to code here?", "\r"],
        ["press enter to continue", "\r"],
      ] as const;
      for (const [prompt, response] of promptResponses) {
        if (lower.includes(prompt) && !answeredPrompts.has(prompt)) {
          answeredPrompts.add(prompt);
          terminal.write(response);
        }
      }
      // The sign-in picker means this account has no login; stop before an
      // Enter picks a method and opens a browser sign-in.
      if (
        lower.includes("select login method")
        || (lower.includes("login") && (lower.includes("not signed in") || lower.includes("authentication required")))
      ) {
        finish(new Error("Claude CLI sign-in is required."));
        return;
      }
      if (parseClaudeCliScreen(clean).length > 0 && !settleTimer) {
        settleTimer = setTimeout(() => finish(), 700);
      }
    });

    // The CLI is running only once the PTY host has started it (at once for
    // an in-process PTY), so the deadline and the keystrokes start there: a
    // slow ConPTY start must not spend the probe's budget. The host's own
    // spawn deadline (15 s) bounds the wait for that start.
    const ready = backgroundPtyReady(terminal);
    ready.then(
      () => {
        if (settled) return;
        const readyAt = Date.now();
        const write = (keys: string) => {
          try {
            terminal.write(keys);
          } catch (error) {
            finish(error instanceof Error ? error : new Error(String(error)));
          }
        };
        timeout = setTimeout(() => {
          finish(new ClaudeCliProbeTimeoutError(`Claude CLI /usage timed out after ${CLAUDE_CLI_USAGE_TIMEOUT_MS}ms`));
        }, CLAUDE_CLI_USAGE_TIMEOUT_MS);
        timeout.unref?.();
        // `/usage` goes in once the CLI has drawn and gone idle at its prompt
        // (quiet, or 5 s after start), never into the trust menu or within 1 s
        // of answering it. Then Enter every 800 ms clears a
        // "continue" screen or takes a menu's default ("No, keep browser tools
        // off"); a menu like that swallows the `/usage` typed into it, so it is
        // typed again after 3 s without a reading.
        let usageSends = 0;
        let lastUsageAt = 0;
        let lastEnterAt = 0;
        keyTimer = setInterval(() => {
          if (settled || settleTimer) return;
          const now = Date.now();
          const quiet = lastDataAt > 0 && now - lastDataAt >= CLAUDE_CLI_QUIET_MS;
          if (trust === "seen") {
            if (!quiet) return;
            const pointer = latestScreen.slice(latestScreen.lastIndexOf("❯"));
            if (/^❯\s*no, exit/.test(pointer)) {
              trust = "down";
              trustDownAt = now;
              write("\x1b[B");
            } else {
              trust = "answered";
              trustAnsweredAt = now;
              write("\r");
            }
            return;
          }
          if (trust === "down") {
            const pointer = latestScreen.slice(latestScreen.lastIndexOf("❯"));
            // Enter once the redraw shows the pointer on "Yes", or after
            // 2.5 s if no redraw this probe can read came.
            const onYes = /^❯\s*yes, i trust/.test(pointer) || now - trustDownAt >= 2_500;
            if (!quiet || now - trustDownAt < CLAUDE_CLI_TRUST_CONFIRM_DELAY_MS || !onYes) return;
            trust = "answered";
            trustAnsweredAt = now;
            write("\r");
            return;
          }
          // No other key until the trust answer has landed: an Enter on the
          // menu picks "No, exit".
          if (trust === "answered" && now - trustAnsweredAt < 1_000) return;
          const idle = quiet || now - readyAt >= 5_000;
          let keys: string | null = null;
          if (usageSends === 0) {
            if (now - readyAt >= 500 && idle) keys = "/usage\r";
          } else if (usageSends < CLAUDE_CLI_USAGE_MAX_SENDS && now - lastUsageAt >= CLAUDE_CLI_USAGE_RESEND_MS && idle) {
            keys = "/usage\r";
          } else if (now - lastEnterAt >= 800) {
            keys = "\r";
          }
          if (!keys) return;
          if (keys === "\r") {
            lastEnterAt = now;
          } else {
            usageSends += 1;
            lastUsageAt = now;
            lastEnterAt = now;
          }
          write(keys);
        }, 100);
        keyTimer.unref?.();
      },
      (error: unknown) => {
        // A start that timed out in the host is a hung CLI start: it backs off like one.
        if ((error as NodeJS.ErrnoException | null)?.code === "ETIMEDOUT") {
          finish(new ClaudeCliProbeTimeoutError(`Claude CLI did not start: ${(error as Error).message}`));
          return;
        }
        finish(error instanceof Error ? error : new Error(String(error)));
      },
    );
    // A spawn the PTY host could not make also reports an exit; the spawn's
    // own error (handled above, so it settles first) says why.
    terminal.onExit(({ exitCode }) => {
      exited = true;
      void ready.then(
        () => {
          if (parseClaudeCliUsage(output).length > 0) finish();
          else finish(new Error(`Claude CLI exited before returning usage (${exitCode}).`));
        },
        () => {},
      );
    });
  });
}

/** Drops the in-flight probes and back-offs so a test starts clean. */
export function resetClaudeCliUsageProbesForTest(): void {
  claudeCliProbesInFlight.clear();
  claudeCliProbeBackoff.clear();
}
