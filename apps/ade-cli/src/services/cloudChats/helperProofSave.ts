import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { CLOUD_CHAT_PROOF_MAX_PER_CHAT } from "../../../../account-directory/src/cloud/contract";
import { externalChatContext } from "../../../../desktop/src/main/services/chat/externalChats";
import type { ComputerUseArtifactBrokerService } from "../../../../desktop/src/main/services/computerUse/computerUseArtifactBrokerService";
import type { AdeDb } from "../../../../desktop/src/main/services/state/kvDb";
import { writeFileAtomic } from "../../../../desktop/src/main/services/state/durableFile";
import type { ProofFfmpeg } from "./cloudProofSave";
import { CloudApiError, type CloudApiClient } from "../../../../desktop/src/shared/cloudApiClient";
import { parseForeignCallerSessionId } from "../../../../desktop/src/shared/runtimeClientNames";

type Dependencies = {
  db: Pick<AdeDb, "all">;
  projectId: string;
  transcripts: string;
  broker: Pick<ComputerUseArtifactBrokerService, "listArtifacts" | "resolveArtifactFilePath">;
  parentOf: (id: string) => string | null;
  account: () => string | null;
  client: (account: string) => Pick<CloudApiClient, "savedChatProofList" | "putHelperProof"> | null;
  logger: { warn: (event: string, meta: Record<string, unknown>) => void };
};

/**
 * A personal computer doesn't save its chats to Cloud. When a helper here
 * answers a Cloud chat, only the helper can read its original pictures.
 * File the cited pictures directly with that parent's existing saved copy.
 * Nothing here opens a connection to the parent or starts its computer.
 */
export async function saveHelperProof(deps: Dependencies, id: string, active: () => boolean,
  tools?: () => Promise<ProofFfmpeg | null>): Promise<"done" | "retry" | "absent" | "waiting"> {
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) return "done";
  const parent = deps.parentOf(id);
  const chatId = parseForeignCallerSessionId(parent)?.chatSessionId;
  if (!parent || !chatId) return "done";
  const machineKey = externalChatContext(parent)?.machineKey;
  if (!machineKey) return "retry";
  const account = deps.account();
  const api = account && deps.client(account);
  if (!api) return "retry";
  const current = () => active() && account === deps.account() && deps.parentOf(id) === parent
    && externalChatContext(parent)?.machineKey === machineKey;
  const owner = { kind: "chat_session" as const, id };
  if (!deps.broker.listArtifacts({ owner, limit: 1 }).length) return "done";
  // Keep the media stack off the normal project boot and chat completion paths.
  const { chatCitedProofIds, findProofFfmpeg, proofPictureFor, proofSourceOf } = await import("./cloudProofSave");
  if (!current()) return "retry";
  const destination = await api.savedChatProofList(machineKey, chatId);
  // A personal parent has no saved copy. A new Cloud chat may still be saving its first part.
  if (!destination) return "absent";
  if (!destination.copy) return "waiting";
  if (!current()) return "retry";
  const ids = await chatCitedProofIds(path.join(deps.transcripts, `${id}.jsonl`));
  if (!ids || !current()) return "retry";
  const saved = new Set(destination.artifactIds);
  let ffmpeg: ReturnType<typeof findProofFfmpeg> | undefined;
  let pending = false;
  for (const artifactId of ids.reverse()) {
    if (saved.size >= CLOUD_CHAT_PROOF_MAX_PER_CHAT) break;
    if (saved.has(artifactId)) continue;
    if (!current()) return "retry";
    // A link in model output isn't permission to upload another chat's file.
    const artifact = deps.broker.listArtifacts({ owner, artifactId, limit: 1 })[0];
    if (!artifact) continue;
    const filePath = deps.broker.resolveArtifactFilePath(artifact);
    if (!filePath) continue;
    const source = proofSourceOf(artifact, filePath);
    // A video still on the parent would offer to wake the wrong computer for playback.
    if (source !== "image") continue;
    const picture = await proofPictureFor({
      source, filePath, ffmpeg: await (ffmpeg ??= (tools ?? findProofFfmpeg)().catch(() => null)), timeoutMs: 30_000,
    });
    if (picture === "pending") { pending = true; continue; }
    if (!picture) continue;
    if (!current()) return "retry";
    if (!deps.broker.listArtifacts({ owner, artifactId, limit: 1 }).length) continue;
    try {
      await api.putHelperProof(destination.machineKey, chatId, artifactId, destination.copy, picture.bytes, picture.contentType);
    } catch (error) {
      if (error instanceof CloudApiError && (error.code === "proof_too_large" || error.code === "proof_unsupported")) continue;
      throw error;
    }
    saved.add(artifactId);
  }
  return pending ? "retry" : "done";
}

/** Serialize conversions per project. A later turn supersedes any retry for that chat. */
export function createHelperProofSaver(deps: Dependencies & { cacheDir: string; flush: () => Promise<void> }) {
  const queue = new Map<string, { due: number; attempt: number; fresh: boolean }>();
  // Only short fingerprints of settled scans, never pictures, paths or account ids.
  const cache = path.join(deps.cacheDir, "helper-proof-scans.json");
  let scans: string[] | undefined;
  let generation = 0;
  let encoder: ProofFfmpeg | null = null;
  const tools = async () => encoder ??= await (await import("./cloudProofSave")).findProofFfmpeg();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  let running = false;
  let inFlight: string | null = null;
  const schedule = () => {
    if (disposed || running || !queue.size) return;
    clearTimeout(timer);
    const next = Math.min(...Array.from(queue.values(), ({ due }) => due));
    timer = setTimeout(() => void run(), Math.max(0, next - Date.now()));
    timer.unref?.();
  };
  const run = async () => {
    if (disposed || running) return;
    running = true;
    try {
      for (const [id, { due, attempt, fresh }] of queue) {
        if (disposed || due > Date.now()) continue;
        queue.delete(id);
        inFlight = id;
        const epoch = generation;
        const account = deps.account();
        if (!account || !/^[a-zA-Z0-9_-]+$/.test(id)) continue;
        const active = () => !disposed && generation === epoch && inFlight === id && !queue.has(id) && deps.account() === account;
        let retry = false;
        let waiting = false;
        try {
          const parent = deps.parentOf(id);
          if (!parent || !parseForeignCallerSessionId(parent)?.chatSessionId) continue;
          if (fresh && !attempt) await deps.flush();
          const { transcriptStamp } = await import("./cloudProofSave");
          if (!active()) continue;
          const stamp = transcriptStamp(path.join(deps.transcripts, `${id}.jsonl`));
          const mark = stamp?.mark;
          const key = createHash("sha256").update(JSON.stringify([account, id, parent, mark])).digest("hex");
          if (!scans) {
            try {
              const saved = JSON.parse(fs.readFileSync(cache, "utf8"));
              scans = Array.isArray(saved) ? saved.slice(-256) : [];
            } catch { scans = []; }
          }
          if (!fresh && mark && scans.includes(key)) continue;
          const outcome = await saveHelperProof(deps, id, active, tools);
          // The transcript timestamp survives restarts. Keep checking a recent
          // Cloud parent inside the clients' 75s window, even on startup.
          waiting = outcome === "waiting" && !!stamp && Date.now() - stamp.modifiedAt < 80 * 60_000;
          retry = outcome === "retry" || waiting || (outcome === "waiting" && !stamp);
          if (active() && mark && outcome === "done" && !scans.includes(key)) {
            scans = [...scans.slice(-255), key];
            writeFileAtomic(cache, JSON.stringify(scans));
          }
        } catch (error) {
          const code = error instanceof CloudApiError ? error.code : null;
          deps.logger.warn("cloud.helper_proof_save_failed", { sessionId: id, code: code ?? (error instanceof Error ? error.name : "unknown") });
          if (!active()) continue;
          if (code === "account_full") { queue.clear(); break; }
          retry = code !== "proof_limit";
        }
        const delay = waiting ? (attempt ? 45_000 : 15_000) : [15_000, 120_000, 900_000, 3_600_000][attempt];
        if (retry && delay && active()) queue.set(id, { due: Date.now() + delay, attempt: waiting ? 1 : attempt + 1, fresh });
      }
    } finally {
      inFlight = null;
      running = false;
      schedule();
    }
  };
  // On reconnect/start, use the existing lineage and ownership indexes. Avoid
  // enumerating project files or opening every local chat's transcript.
  const backfill = () => {
    if (disposed || !deps.account()) return;
    try {
      const rows = deps.db.all<{ id: string }>(`
        select sl.session_id as id from session_spawn_lineage sl
        join terminal_sessions s on s.id = sl.session_id
        where sl.orchestration_parent_session_id >= 'remote:' and sl.orchestration_parent_session_id < 'remote;'
          and sl.spawn_kind = 'subagent' and sl.is_hidden = 0
          and exists (select 1 from computer_use_artifact_links l
            where l.project_id = ? and l.owner_kind = 'chat_session' and l.owner_id = sl.session_id)
        order by s.started_at desc limit 50`, [deps.projectId]);
      for (const { id } of rows) {
        // A startup scan must not replace a new chat's longer retry window.
        if (inFlight !== id && !queue.has(id)) queue.set(id, { due: Date.now(), attempt: 0, fresh: false });
      }
      schedule();
    } catch {
      deps.logger.warn("cloud.helper_proof_backfill_failed", {});
    }
  };
  const startup = setTimeout(backfill, 15_000);
  startup.unref?.();
  return {
    backfill,
    reset() {
      generation++;
      inFlight = null;
      clearTimeout(timer);
      queue.clear();
    },
    noteChatDeleted(id: string) {
      if (inFlight === id) inFlight = null;
      queue.delete(id);
    },
    noteTurnEnded(id: string) {
      if (disposed) return;
      queue.set(id, { due: Date.now() + 3_000, attempt: 0, fresh: true });
      schedule();
    },
    dispose() {
      disposed = true;
      clearTimeout(timer);
      clearTimeout(startup);
      queue.clear();
    },
  };
}
