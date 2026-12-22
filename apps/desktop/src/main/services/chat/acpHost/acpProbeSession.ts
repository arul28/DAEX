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
 * A resume that works proves the sign-in as `session/new` does: agy 1.5.32
 * refuses both when signed out or with no API key, and accepts both offline or
 * with a wrong key. Only `session/new` may report signed out, though. A refused
 * resume carries the session id in agy's words, and its digits can look like
 * an HTTP status (`isAcpAuthError` matches "401"). So any refusal goes on to
 * `session/new`, which a signed-out agent refuses without saving anything.
 *
 * A timeout ends the probe and keeps the session: opening another would be the
 * blank conversation this avoids. An agent that exits during the resume ends
 * the probe too, but the session is given up, as `acpSession.ts` does for a
 * chat's, so the next probe opens one new session instead of crashing again.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { getMachineMainLogger } from "../../logging/machineLogger";
import { resolveAdeCacheFile } from "../../shared/adeCacheFile";
import { HELPER_RUN_FOLDERS } from "../../shared/helperRunFolders";
import { getErrorMessage } from "../../shared/utils";
import { withDeadline } from "../../shared/withTimeout";
import { writeFileAtomicAsync } from "../../state/durableFile";
import { AcpRequestTimeoutError, AcpRpcError, type AcpConnection } from "./acpConnection";
import type { AcpDialect } from "./acpHostTypes";
import { ACP_METHOD, hasAcpSessionCapability, type AcpAgentCapabilities } from "./acpProtocolTypes";

type ProbeSessionResult = Record<string, unknown> | null;

/** Session ids this process opened, for when the file cannot be written. */
const remembered = new Map<string, string>();
/** Sessions that took the agent down. Kept here too, for when the file cannot be written. */
const crashed = new Set<string>();
/** The `session/new` running now, per provider: a second probe waits and reuses its session. */
const opening = new Map<string, Promise<unknown>>();

/** With less time than this left, an answer would come too late to save the new session's id. */
const MIN_OPEN_MS = 1_000;

/** The folder of a probe's session: it belongs to no project, whichever one asked. */
export async function ensureAcpProbeCwd(): Promise<string> {
  const cwd = path.join(os.tmpdir(), HELPER_RUN_FOLDERS.acpModelProbe);
  await fs.promises.mkdir(cwd, { recursive: true });
  return cwd;
}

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
  } catch (error) {
    // Not written yet is the normal first run; a locked or broken file is not.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      getMachineMainLogger().warn("ai.acp_probe_session.read_failed", { error: getErrorMessage(error).slice(0, 300) });
    }
    return {};
  }
}

/**
 * Saves the provider's new probe session, or drops the one that crashed. A
 * probe can crash on a session after another already replaced it, so a drop
 * never touches a different id, one saved while it was writing included.
 */
async function updateStored(provider: string, change: { save: string } | { drop: string }): Promise<void> {
  if ("save" in change) remembered.set(provider, change.save);
  else if (remembered.get(provider) === change.drop) remembered.delete(provider);
  const current = remembered.get(provider);
  try {
    const file = storeFile();
    const { [provider]: stored, ...others } = await readStored();
    if ("drop" in change && stored !== change.drop) return;
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    await writeFileAtomicAsync(file, JSON.stringify(current ? { ...others, [provider]: current } : others), {
      shouldCommit: () => remembered.get(provider) === current,
    });
  } catch (error) {
    getMachineMainLogger().warn("ai.acp_probe_session.save_failed", { provider, error: getErrorMessage(error).slice(0, 300) });
  }
}

/**
 * Open the session a probe reads, within `timeoutMs` in all. Resolves to the
 * agent's `session/new` (or `session/resume`) answer with its `sessionId`, and
 * rejects as `connection.request` does.
 */
export async function openAcpProbeSession(args: {
  connection: Pick<AcpConnection, "request" | "readStartupTrace">;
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
  const cwd = await ensureAcpProbeCwd();
  const outOfTime = (): Error => new AcpRequestTimeoutError(ACP_METHOD.sessionNew, args.timeoutMs);
  const refused = new Set<string>();
  for (;;) {
    const running = opening.get(provider);
    if (running) await withDeadline(running.catch(() => undefined), left(), outOfTime);
    // This process's own session first: a file that can be read but not written
    // keeps naming a dead one, which would open a new session on every probe.
    const sessionId = [remembered.get(provider), (await readStored())[provider]]
      .find((id) => id !== undefined && !refused.has(id) && !crashed.has(id));
    if (sessionId) {
      try {
        const resumed = await connection.request<ProbeSessionResult>(
          ACP_METHOD.sessionResume,
          { sessionId, cwd, mcpServers: [] },
          { timeoutMs: left() },
        );
        return { ...resumed, sessionId };
      } catch (error) {
        if (!(error instanceof AcpRpcError)) {
          // An exit of its own, not DAEX closing the connection (a cancelled
          // sign-in), which rejects before the process has an exit to report.
          const { exitCode, exitSignal } = connection.readStartupTrace();
          if (exitCode !== null || exitSignal !== null) {
            crashed.add(sessionId);
            await updateStored(provider, { drop: sessionId });
            getMachineMainLogger().warn("ai.acp_probe_session.crashed", { provider, exitCode, exitSignal });
          }
          throw error;
        }
        refused.add(sessionId);
        continue;
      }
    }
    if (opening.has(provider)) continue;
    if (left() < MIN_OPEN_MS) throw outOfTime();
    const open = (async () => {
      const created = await connection.request<ProbeSessionResult>(
        ACP_METHOD.sessionNew,
        { cwd, mcpServers: [] },
        { timeoutMs: left() },
      );
      if (typeof created?.sessionId === "string" && created.sessionId) {
        await updateStored(provider, { save: created.sessionId });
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
