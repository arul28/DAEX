/**
 * Registry servers whose tools turned an agent away on this computer for a
 * missing sign-in: a server such as Product Hunt lets any client connect and
 * list its tools, then answers a tool call with 401 ("Connect your account").
 * The handshake alone reads that as connected, so the chat that saw the
 * refusal writes it here and Settings reads it, turning the server's state
 * into "Needs sign-in". A sign-in, or the server moving to another URL,
 * clears it.
 *
 * One small file in the machine's home, not the account: the chat (in the
 * brain) and Settings (in the desktop app) are different processes on the
 * same computer. It names servers and URLs only, never a header or token.
 */

import fs from "node:fs";
import path from "node:path";

import { sameMcpServerUrl } from "../../../shared/mcpRegistry";
import { writeTextAtomic } from "../shared/utils";

type TurnedAway = Record<string, { url: string; at: string }>;

function filePath(adeHome: string): string {
  return path.join(adeHome, "cache", "mcp-turned-away.json");
}

function read(adeHome: string): TurnedAway {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath(adeHome), "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: TurnedAway = {};
    for (const [name, entry] of Object.entries(parsed as Record<string, unknown>)) {
      const url = (entry as { url?: unknown } | null)?.url;
      const at = (entry as { at?: unknown } | null)?.at;
      if (typeof url === "string" && typeof at === "string") out[name] = { url, at };
    }
    return out;
  } catch {
    // No file yet (the usual case), or a torn one: nothing was turned away.
    return {};
  }
}

/** Was this server, at this URL, turned away here since its last sign-in? */
export function wasMcpTurnedAway(adeHome: string, server: string, url: string): boolean {
  const entry = read(adeHome)[server];
  return entry != null && sameMcpServerUrl(entry.url, url);
}

type Logger = { warn: (event: string, meta?: Record<string, unknown>) => void } | null | undefined;

/** Best-effort status, never worth failing a sign-in or a check for: a write that fails is logged. */
function write(adeHome: string, next: TurnedAway, server: string, logger: Logger): void {
  try {
    writeTextAtomic(filePath(adeHome), JSON.stringify(next));
  } catch (error) {
    logger?.warn("mcp_registry.turned_away_write_failed", { server, reason: error instanceof Error ? error.message : String(error) });
  }
}

export function noteMcpTurnedAway(adeHome: string, server: string, url: string, logger?: Logger): void {
  const current = read(adeHome);
  if (current[server] && sameMcpServerUrl(current[server].url, url)) return;
  write(adeHome, { ...current, [server]: { url, at: new Date().toISOString() } }, server, logger);
}

export function clearMcpTurnedAway(adeHome: string, server: string, logger?: Logger): void {
  const current = read(adeHome);
  if (!current[server]) return;
  delete current[server];
  write(adeHome, current, server, logger);
}
