/**
 * The session a probe opens: a model list read or a sign-in check, which only
 * wants the answer to `session/new` and never sends a prompt.
 *
 * Antigravity saves every session it opens, and neither `session/close` nor
 * ending the process removes an empty one, so each probe left a blank
 * conversation in the person's history. A dialect with `probeReusesSession`
 * gets one saved probe session per DAEX install instead: `session/resume`
 * answers with the same models, options and `_meta` as `session/new` and adds
 * nothing (agy 1.5.32, also with several processes on the same session).
 *
 * Only `session/new` judges the sign-in. A refused resume says nothing a
 * caller may read: agy's words carry the session id, whose digits can look
 * like an HTTP status (`isAcpAuthError` matches "401"). So any refusal goes on
 * to `session/new`, which a signed-out agent refuses without saving anything.
 * A timeout or a dead process ends the probe: opening another session then
 * would be the blank conversation this avoids.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { getMachineMainLogger } from "../../logging/machineLogger";
import { resolveAdeCacheFile } from "../../shared/adeCacheFile";
import { writeFileAtomicAsync } from "../../state/durableFile";
import { AcpRequestTimeoutError, AcpRpcError, type AcpConnection } from "./acpConnection";
import type { AcpDialect } from "./acpHostTypes";
import { ACP_METHOD, hasAcpSessionCapability, type AcpAgentCapabilities } from "./acpProtocolTypes";

type ProbeSessionResult = Record<string, unknown> | null;

/** Session ids this process opened, for when the file cannot be written. */
const remembered = new Map<string, string>();
/** The `session/new` running now, per provider: a second probe waits and reuses its session. */
const opening = new Map<string, Promise<unknown>>();

function storeFile(): string {
  return resolveAdeCacheFile("acp-probe-sessions.json");
}

async function readStored(): Promise<Record<string, string>> {
  try {
    const parsed = JSON.parse(await fs.promises.readFile(storeFile(), "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1].length > 0),
    );
  } catch {
    return {};
  }
}

async function storeSession(provider: string, sessionId: string): Promise<void> {
  remembered.set(provider, sessionId);
  try {
    const file = storeFile();
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    await writeFileAtomicAsync(file, JSON.stringify({ ...(await readStored()), [provider]: sessionId }));
  } catch (error) {
    getMachineMainLogger().warn("ai.acp_probe_session.save_failed", {
      provider,
      error: (error instanceof Error ? error.message : String(error)).slice(0, 300),
    });
  }
}

/** Waits for another probe's `session/new`, whatever its outcome, up to `timeoutMs`. */
async function waitForOpening(running: Promise<unknown>, timeoutMs: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      running.catch(() => undefined),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new AcpRequestTimeoutError(ACP_METHOD.sessionNew, timeoutMs)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Open the session a probe reads, within `timeoutMs` in all. Resolves to the
 * agent's `session/new` (or `session/resume`) answer with its `sessionId`, and
 * rejects as `connection.request` does.
 */
export async function openAcpProbeSession(args: {
  connection: Pick<AcpConnection, "request">;
  dialect: Pick<AcpDialect, "providerId" | "probeReusesSession">;
  agentCapabilities: AcpAgentCapabilities | null | undefined;
  /** Working directory of a session that is not reused. */
  cwd: string;
  timeoutMs: number;
}): Promise<ProbeSessionResult> {
  const { connection, dialect } = args;
  const deadline = Date.now() + args.timeoutMs;
  const left = (): number => Math.max(1, deadline - Date.now());
  if (!dialect.probeReusesSession || !hasAcpSessionCapability(args.agentCapabilities, "resume")) {
    return connection.request<ProbeSessionResult>(
      ACP_METHOD.sessionNew,
      { cwd: args.cwd, mcpServers: [] },
      { timeoutMs: args.timeoutMs },
    );
  }

  const provider = dialect.providerId;
  // The saved session belongs to no project, whichever one asked first.
  const cwd = path.join(os.tmpdir(), "ade-acp-model-probe");
  await fs.promises.mkdir(cwd, { recursive: true });
  const refused = new Set<string>();
  for (;;) {
    const running = opening.get(provider);
    if (running) await waitForOpening(running, left());
    // This process's own session first: a file that can be read but not written
    // keeps naming a dead one, which would open a new session on every probe.
    const sessionId = [remembered.get(provider), (await readStored())[provider]]
      .find((id) => id !== undefined && !refused.has(id));
    if (sessionId) {
      try {
        const resumed = await connection.request<ProbeSessionResult>(
          ACP_METHOD.sessionResume,
          { sessionId, cwd, mcpServers: [] },
          { timeoutMs: left() },
        );
        return { ...resumed, sessionId };
      } catch (error) {
        if (!(error instanceof AcpRpcError)) throw error;
        refused.add(sessionId);
        continue;
      }
    }
    if (opening.has(provider)) continue;
    const open = (async () => {
      const created = await connection.request<ProbeSessionResult>(
        ACP_METHOD.sessionNew,
        { cwd, mcpServers: [] },
        { timeoutMs: left() },
      );
      if (typeof created?.sessionId === "string" && created.sessionId) {
        await storeSession(provider, created.sessionId);
        getMachineMainLogger().info("ai.acp_probe_session.opened", { provider, replaced: refused.size > 0 });
      }
      return created;
    })();
    opening.set(provider, open);
    try {
      return await open;
    } finally {
      opening.delete(provider);
    }
  }
}
