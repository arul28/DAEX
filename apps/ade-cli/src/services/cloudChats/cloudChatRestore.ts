/**
 * Fork-continue (CONTRACTS §8): a person sent a message to a chat whose
 * ADE Cloud computer is gone. The server started a launch for the same lane
 * with `continueChat`, and this new computer restores the chat:
 *
 * 1. reads the FULL saved transcript (every part, oldest to newest);
 * 2. reads the fork capsule saved at rest, when there is one;
 * 3. makes the chat here with the SAME chat id
 *    (`agentChatService.restoreSavedCloudChat`): the capsule gives the
 *    provider its own history, else the next turn replays the transcript;
 * 4. moves the saved copy to this computer's machine key
 *    (`POST /cloud/chats/:old/:chat/move`), so the chat lists once;
 * 5. lets this computer's uploader go on from the saved copy's last part.
 *
 * The caller then sends the person's message to the chat.
 *
 * A CLI row has no saved chat, only a session copy and (Claude Code, Codex)
 * a CLI capsule. It restores as a CLI with the same id
 * (`agentChatService.restoreSavedCloudCli`), which types the message itself.
 */

import { reportBrainServiceProblem } from "../../sentry/brainServiceProblem";
import { gunzipSync } from "node:zlib";
import { runWithConcurrency } from "../../../../desktop/src/shared/concurrency";
import type { SessionLeadConfig } from "../../../../desktop/src/shared/lead";
import type { SessionWorkGroup } from "../../../../desktop/src/shared/workGroups";
import { readCliSessionRoute, type CliSessionRoute } from "../../../../desktop/src/shared/cliSessionRoute";
import type { CloudCapsuleManifest, CloudChatRow, CloudSessionRow } from "../../../../account-directory/src/cloud/contract";
import { CLOUD_CAPSULE_MAX_BYTES } from "../../../../account-directory/src/cloud/contract";
import { CloudApiError, type CloudApiClient } from "../../../../desktop/src/shared/cloudApiClient";
import type { AgentChatCrossMachineHandoffCapsule, AgentChatEventEnvelope } from "../../../../desktop/src/shared/types";
import { BRAND } from "../../../../desktop/src/shared/brand";
import { decodeConnectionRoute, isConnectionRoute, isOpenCodeConnectionModel, savedOpenCodeConnection } from "../../../../desktop/src/shared/connectionRoute";
import { cloudConsoleSelection, sameConsoleSelection, CLOUD_CONNECTION_MISMATCH } from "../../../../desktop/src/shared/cloudConnectionRoute";
import type { ConnectionSelection } from "../../../../desktop/src/shared/connectionPreferences";
import { isNativeSubagentCopy } from "../../../../desktop/src/shared/cloudSavedChats";
import { getModelById, resolveModelAlias, resolveProviderGroupForModel } from "../../../../desktop/src/shared/modelRegistry";

type Logger = {
  info: (event: string, meta?: Record<string, unknown>) => void;
  warn: (event: string, meta?: Record<string, unknown>) => void;
};

/** The most saved transcript text read for one restore; a longer chat keeps its newest part. */
const MAX_TRANSCRIPT_CHARS = 64 * 1024 * 1024;
/** A capsule unpacks to at most this much JSON. */
const MAX_CAPSULE_JSON_BYTES = 96 * 1024 * 1024;
const PAGE_LIMIT = 50;

type SavedConsoleRoute = { openCodeSelection?: ConnectionSelection; connectionKeyVersion?: string };
export type SavedChatRoute = SavedConsoleRoute & { presetId?: string; credentialId?: string; claudeAccount?: string; requiresLocalKey?: true; inheritedUnattended?: true };

/** Older runtimes accept extra arguments but only check the global OpenCode
 * login. Require an explicit plan acknowledgement before moving saved data. */
export function requireConsolePreflight(route: SavedConsoleRoute | undefined, model: string | null | undefined,
  checked: void | SavedConsoleRoute): void {
  if (!route?.openCodeSelection) return;
  const choice = cloudConsoleSelection(route.openCodeSelection, route.connectionKeyVersion, model ?? "");
  if (!checked || !sameConsoleSelection(choice, checked.openCodeSelection) || checked.connectionKeyVersion !== choice.keyVersion) {
    throw new Error("This computer couldn't verify the saved OpenCode Console plan. Update DAEX before restoring this chat.");
  }
}

/** An older host may silently ignore the revision. Require the verified
 * registry ID and revision before moving a copy or releasing a computer. */
export function requireSavedChatPreflight(route: SavedChatRoute, model: string,
  checked: void | (SavedConsoleRoute & { modelId?: string })): void {
  if (route.openCodeSelection) return requireConsolePreflight(route, model, checked);
  if (route.connectionKeyVersion === undefined && (route.presetId || !isOpenCodeConnectionModel(model))) return;
  const pin = savedOpenCodeConnection(model, route.connectionKeyVersion);
  if (!pin || route.presetId || route.credentialId || route.requiresLocalKey || !checked || checked.openCodeSelection
    || checked.modelId !== model || checked.connectionKeyVersion !== pin.connectionKeyVersion) {
    throw new Error(CLOUD_CONNECTION_MISMATCH);
  }
}

export function modelProvider(modelId: string | null | undefined, presetId?: string | null) {
  if (isConnectionRoute(presetId)) {
    const direct = decodeConnectionRoute(presetId);
    if (!direct || direct.model !== modelId) throw new Error(CLOUD_CONNECTION_MISMATCH);
    return direct.harness;
  }
  const model = modelId && (getModelById(modelId) ?? resolveModelAlias(modelId));
  return model ? resolveProviderGroupForModel(model) : null;
}

export type CloudChatRestoreDeps = {
  api: CloudApiClient;
  /** The ADE Cloud computer that restores; null on the person's own machine (a kept lane moved to it). */
  instanceId: string | null;
  /** This computer's machine key: the saved copy moves here. */
  machineKey: string;
  logger: Logger;
  preflightChat?: (modelId: string, route: SavedChatRoute) => Promise<void | (SavedConsoleRoute & { modelId?: string })>;
  preflightCli?: (tool: string, route: CliSessionRoute | undefined, capsule: AgentChatCrossMachineHandoffCapsule | null) => Promise<void | SavedConsoleRoute>;
  restore: (args: SavedConsoleRoute & {
    credentialId?: string;
    presetId?: string;
    inheritedUnattended?: true;
    sessionId: string;
    laneId: string;
    modelId: string;
    title: string | null;
    /** The group its saved copy has; null: none. Undefined: the copy doesn't say, so the capsule's. */
    workGroup?: SessionWorkGroup | null;
    /** The Lead role its saved copy has; null or undefined: none that is known. */
    lead?: SessionLeadConfig | null;
    /** When the chat first started, and its status note: it keeps its place and its line in the lists. */
    startedAt?: string | null;
    statusNote?: string | null;
    /** The chat it was started by, and whether it reports there. */
    parentChatId?: string | null;
    spawnKind?: string | null;
    reportingTakenOver?: boolean;
    envelopes: AgentChatEventEnvelope[];
    capsule: AgentChatCrossMachineHandoffCapsule | null;
    olderPartLeftOut?: boolean;
  }) => Promise<{ sessionId: string; restoredWith: "capsule" | "replay" | "earlier" }>;
  /** Lets this computer's uploader go on from `seq` (`adoptRestoredCloudChat`). */
  adopt: (sessionId: string, seq: number, laneId: string | null, copy?: { workGroup?: SessionWorkGroup | null; lead?: SessionLeadConfig | null }) => Promise<boolean>;
  /** Holds back the chat's uploads until `adopt` (`holdRestoringCloudChat`). */
  hold: (sessionId: string) => void;
  /** Ends the hold after a failed restore (`releaseRestoringCloudChat`). */
  release: (sessionId: string) => void;
  /** Restores a CLI row and types the message into it; left out, a CLI row can't continue. */
  restoreCli?: (args: {
    cliRoute?: CliSessionRoute;
    sessionId: string;
    laneId: string;
    toolType: string;
    title: string | null;
    workGroup?: SessionWorkGroup | null;
    startedAt?: string | null;
    statusNote?: string | null;
    parentChatId?: string | null;
    spawnKind?: string | null;
    capsule: AgentChatCrossMachineHandoffCapsule | null;
    prompt: string;
    clientMessageId: string;
  }) => Promise<{ sessionId: string; restoredWith: "capsule" | "fresh" | "earlier" }>;
};

export type CloudChatRestoreResult = {
  sessionId: string;
  restoredWith: "capsule" | "replay" | "earlier" | "fresh";
  /** A CLI restore typed the person's message already; the caller sends nothing. */
  promptSent: boolean;
  /** The saved copy is under this computer's machine key now. */
  moved: boolean;
  /** The saved transcript was longer than one restore reads: its oldest part is not in the chat here. */
  olderPartLeftOut: boolean;
};

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** A saved copy moves to this machine's key: a cloud computer names itself; the person's own machine names none. */
const moveRequest = (deps: Pick<CloudChatRestoreDeps, "machineKey" | "instanceId">) => ({
  toMachineKey: deps.machineKey,
  ...(deps.instanceId ? { instanceId: deps.instanceId } : {}),
});

/** The chat events in saved transcript text (JSON lines); a line that is not one is left out. */
export function parseSavedTranscript(texts: readonly string[]): AgentChatEventEnvelope[] {
  const out: AgentChatEventEnvelope[] = [];
  for (const text of texts) {
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (!parsed || typeof parsed !== "object") continue;
      const envelope = parsed as Partial<AgentChatEventEnvelope>;
      const event = envelope.event as { type?: unknown } | undefined;
      if (!event || typeof event !== "object" || typeof event.type !== "string") continue;
      out.push({
        ...(envelope as AgentChatEventEnvelope),
        timestamp: typeof envelope.timestamp === "string" ? envelope.timestamp : new Date(0).toISOString(),
      });
    }
  }
  return out;
}

/**
 * Where a chat stood when its capsule was made: its newest turn event (a
 * message sent, or a turn that ended) in ADE's own transcript. The rest save
 * writes it beside the capsule (`transcriptEnd`). Null fields: the chat had
 * no turn yet.
 */
export type CapsuleTranscriptEnd = { at: string | null; sequence: number | null };

const TURN_EVENTS: ReadonlySet<string> = new Set(["user_message", "done"]);

/** The newest turn event of `envelopes` (oldest first). */
export function transcriptEndOf(envelopes: readonly AgentChatEventEnvelope[]): CapsuleTranscriptEnd {
  for (let index = envelopes.length - 1; index >= 0; index -= 1) {
    const envelope = envelopes[index]!;
    if (!TURN_EVENTS.has(envelope.event.type)) continue;
    return { at: typeof envelope.timestamp === "string" ? envelope.timestamp : null, sequence: typeof envelope.sequence === "number" ? envelope.sequence : null };
  }
  return { at: null, sequence: null };
}

/**
 * True when the saved transcript has a turn the capsule does not: the
 * capsule was made before it (a later rest save could not replace it in
 * time, or its provider history could not be packed). Such a capsule would
 * resume the agent without the newer turns the chat shows, so the restore
 * replays the transcript instead. A capsule newer than the transcript (its
 * last parts did not upload) is kept: it has more, not less.
 */
export function capsuleOlderThanTranscript(end: CapsuleTranscriptEnd, envelopes: readonly AgentChatEventEnvelope[]): boolean {
  const saved = transcriptEndOf(envelopes);
  if (saved.at == null) return false;
  if (end.at == null) return true;
  const savedAt = Date.parse(saved.at);
  const endAt = Date.parse(end.at);
  if (!Number.isFinite(savedAt) || !Number.isFinite(endAt)) return saved.at !== end.at || (saved.sequence ?? 0) > (end.sequence ?? 0);
  if (savedAt !== endAt) return savedAt > endAt;
  return (saved.sequence ?? 0) > (end.sequence ?? 0);
}

/** Every part of the saved transcript, oldest first; null when the server has no such chat. */
async function readSavedTranscript(
  api: CloudApiClient,
  machineKey: string,
  chatId: string,
): Promise<{ chat: CloudChatRow; texts: string[]; olderPartLeftOut: boolean } | null> {
  const newestFirst: string[] = [];
  let chars = 0;
  let before: number | null = null;
  let chat: CloudChatRow | null = null;
  for (;;) {
    const page = await api.savedChat({ machineKey, chatId, before, limit: PAGE_LIMIT });
    if (!page) return chat ? { chat, texts: newestFirst.reverse(), olderPartLeftOut: false } : null;
    chat ??= page.chat;
    for (const part of page.parts) {
      if (chars + part.text.length > MAX_TRANSCRIPT_CHARS) {
        return { chat, texts: newestFirst.reverse(), olderPartLeftOut: true };
      }
      chars += part.text.length;
      newestFirst.push(part.text);
    }
    if (!page.hasMore || page.nextBefore == null) break;
    before = page.nextBefore;
  }
  return { chat: chat!, texts: newestFirst.reverse(), olderPartLeftOut: false };
}

/** A capsule as saved at rest, with where its chat stood then (left out by an older ADE). */
type SavedCapsule = {
  capsule: AgentChatCrossMachineHandoffCapsule;
  transcriptEnd: CapsuleTranscriptEnd | null;
  cliHistoryRevision?: string;
};

/** The capsule saved at rest; null when there is none or it cannot be read (the restore replays). */
export async function readCapsule(
  api: CloudApiClient,
  machineKey: string,
  chatId: string,
  logger: Logger,
  kind: "chat" | "cli" = "chat",
): Promise<SavedCapsule | null> {
  let manifest: CloudCapsuleManifest | null;
  try {
    manifest = await api.capsuleManifest(machineKey, chatId);
  } catch (error) {
    logger.warn("cloud.restore_capsule_read_failed", { chatId, error: errorText(error) });
    return null;
  }
  if (!manifest || manifest.sessionKind !== kind) return null;
  if (manifest.bytes <= 0 || manifest.bytes > CLOUD_CAPSULE_MAX_BYTES || manifest.parts <= 0) return null;
  // A failed fetch can be retried. Only report damage to bytes we actually received.
  let overLimit = false;
  let downloaded = false;
  try {
    const partNums = Array.from({ length: manifest.parts }, (_, i) => i + 1);
    const parts = new Array<Buffer>(manifest.parts);
    let total = 0;
    await runWithConcurrency(partNums, 4, async (part, index) => {
      const bytes = Buffer.from(await api.readCapsulePart(machineKey, chatId, part));
      total += bytes.byteLength;
      if (total > manifest.bytes) {
        overLimit = true;
        throw new Error("The capsule is longer than its manifest says.");
      }
      parts[index] = bytes;
    }, () => overLimit);
    downloaded = true;
    if (total !== manifest.bytes) throw new Error("The capsule is shorter than its manifest says.");
    const json = gunzipSync(Buffer.concat(parts), { maxOutputLength: MAX_CAPSULE_JSON_BYTES }).toString("utf8");
    const parsed = JSON.parse(json) as { v?: unknown; capsule?: AgentChatCrossMachineHandoffCapsule; transcriptEnd?: unknown; cliHistoryRevision?: unknown };
    const capsule = parsed?.v === 1 ? parsed.capsule : null;
    if (!capsule || capsule.version !== 1 || typeof capsule.source?.provider !== "string") return null;
    if (kind === "chat" ? !capsule.forkTransport : !capsule.cli) return null;
    const end = parsed.transcriptEnd as Partial<CapsuleTranscriptEnd> | null | undefined;
    const transcriptEnd = end && typeof end === "object"
      ? { at: typeof end.at === "string" ? end.at : null, sequence: typeof end.sequence === "number" ? end.sequence : null }
      : null;
    return { capsule, transcriptEnd, cliHistoryRevision: typeof parsed.cliHistoryRevision === "string" ? parsed.cliHistoryRevision : undefined };
  } catch (error) {
    if (overLimit || downloaded) reportBrainServiceProblem("cloud_restore", "capsule_corrupt");
    logger.warn("cloud.restore_capsule_unreadable", { chatId, error: errorText(error) });
    return null;
  }
}

export type CloudChatRestoreArgs = SavedConsoleRoute & {
  credentialId?: string;
  /** Pinned by the account at message submission. Never use it to change the saved route. */
  connectionPresetId?: string;
  fromMachineKey: string;
  chatId: string;
  laneId: string;
  modelId: string | null;
  /** The person's message: a CLI restore types it itself. */
  prompt: string;
  clientMessageId: string;
  /** `cli`: the saved row is a CLI session copy, so no saved chat is read. */
  kind?: "chat" | "cli";
};

/** CLI screens cannot be replayed as chat transcripts. A partial save must
 * not turn a continuation into an older conversation or a fresh prompt. */
export function assertCliHistoryCurrent(session: CloudSessionRow | undefined, saved: SavedCapsule | null): void {
  const cli = saved?.capsule.cli;
  const tool = session?.toolType ?? cli?.toolType;
  if (tool !== "claude" && tool !== "codex" && !session?.cliHistoryRevision && !cli) return;
  if (!saved || cli?.continuation !== "resume" || !cli.conversation || cli.toolType !== tool) {
    throw new Error("The CLI’s saved conversation is unavailable. Retry the restore or start a new CLI.");
  }
  // Only a confirmed missing (pruned) screen permits a capsule-only restore.
  if (!session) return;
  // Older writers had no revision. Both timestamps come from the same computer.
  const current = session.cliHistoryRevision
    ? saved.cliHistoryRevision === session.cliHistoryRevision
    : Date.parse(saved.capsule.createdAt) >= Date.parse(session.lastActivityAt ?? "");
  if (!current) {
    throw new Error("The CLI’s saved conversation may be older than its screen. Retry the restore or review the saved screen and start a new CLI.");
  }
}

/**
 * A CLI row: the session copy names its CLI; a CLI capsule (Claude Code,
 * Codex) carries its conversation. Null when neither is saved.
 */
async function restoreCloudCli(deps: CloudChatRestoreDeps, args: CloudChatRestoreArgs): Promise<CloudChatRestoreResult | null> {
  const { api, logger, machineKey } = deps;
  if (!deps.restoreCli) return null;
  const keys = args.fromMachineKey === machineKey ? [machineKey] : [args.fromMachineKey, machineKey];
  let previousCapsule: SavedCapsule | null = null;
  for (const key of keys) {
    const readCopy = () => api.savedSession(key, args.chatId);
    const [copy, localCapsule] = await Promise.all([
      readCopy().catch(readCopy).catch((error: unknown) => {
        logger.warn("cloud.restore_copy_unreadable", { chatId: args.chatId, kind: "cli", error: errorText(error) });
        throw new Error("Couldn’t check the latest CLI history. Try restoring the CLI again.");
      }),
      readCapsule(api, key, args.chatId, logger, "cli"),
    ]);
    // A prior move rekeys the screen but leaves the old capsule behind.
    // Check the destination before treating a missing source screen as pruned.
    if (!copy && key !== machineKey) {
      previousCapsule = localCapsule;
      continue;
    }
    const foundCapsule = localCapsule ?? previousCapsule;
    const capsule = foundCapsule?.capsule ?? null;
    const toolType = (copy?.session.kind === "cli" ? copy.session.toolType : null) ?? capsule?.cli?.toolType ?? null;
    if (!toolType) continue;
    assertCliHistoryCurrent(copy?.session, foundCapsule);
    const saved = copy?.session.cliRoute === undefined ? undefined : readCliSessionRoute(copy.session.cliRoute);
    const launch = capsule?.cli?.launch;
    const presetId = saved?.presetId ?? launch?.presetId;
    const openCode = toolType === "opencode" || toolType === "opencode-orchestrated";
    if (saved?.requiresLocalKey) throw new Error(CLOUD_CONNECTION_MISMATCH);
    // Older screens can have lost both the model and the revision. A
    // prompt must never start a fresh OpenCode CLI on an unknown payer.
    const needsPin = openCode && !capsule && !saved?.credentialId && !presetId && args.prompt.trim().length > 0;
    if (!args.openCodeSelection && !saved?.openCodeSelection && (needsPin || saved?.connectionKeyVersion !== undefined
      || args.connectionKeyVersion !== undefined || (openCode && isOpenCodeConnectionModel(args.modelId)))) {
      if (!openCode || !saved?.connectionKeyVersion || capsule || args.connectionPresetId || args.credentialId
        || args.modelId !== saved.model || args.connectionKeyVersion !== saved.connectionKeyVersion
        || !deps.preflightCli) throw new Error(CLOUD_CONNECTION_MISMATCH);
      await deps.preflightCli(toolType, saved, null);
    } else if (args.openCodeSelection || saved?.openCodeSelection || args.connectionKeyVersion !== undefined) {
      if (!saved?.openCodeSelection || presetId || saved.credentialId || args.credentialId
        || args.connectionPresetId || toolType !== "opencode" || (args.modelId && saved.model !== args.modelId)
        || (args.connectionKeyVersion !== undefined && !args.openCodeSelection)
        || (args.openCodeSelection && (!sameConsoleSelection(args.openCodeSelection, saved.openCodeSelection)
          || args.connectionKeyVersion !== saved.connectionKeyVersion))) throw new Error(CLOUD_CONNECTION_MISMATCH);
      requireConsolePreflight(saved, saved.model, await deps.preflightCli?.(toolType, saved, capsule));
    }
    if (args.connectionPresetId || isConnectionRoute(presetId) || isConnectionRoute(launch?.presetId)) {
      const direct = decodeConnectionRoute(presetId);
      if (!direct || args.credentialId || args.connectionKeyVersion !== undefined || direct.harness === "copilot"
        || direct.harness !== capsule?.cli?.provider || (saved && saved.presetId !== presetId)
        || readCliSessionRoute(launch).presetId !== presetId
        || (args.connectionPresetId && args.connectionPresetId !== presetId)
        || (args.modelId && args.modelId !== direct.model)) throw new Error(CLOUD_CONNECTION_MISMATCH);
      if (!deps.preflightCli) throw new Error(CLOUD_CONNECTION_MISMATCH);
      await deps.preflightCli(toolType, saved, capsule);
    }
    const restored = await deps.restoreCli({
      cliRoute: saved,
      sessionId: args.chatId,
      laneId: args.laneId,
      toolType,
      title: copy?.session.title ?? capsule?.source.title ?? null,
      workGroup: copy?.session.workGroup,
      startedAt: copy?.session.startedAt,
      statusNote: copy?.session.statusNote,
      ...(copy
        ? { parentChatId: copy.session.parentChatId, spawnKind: copy.session.spawnKind }
        : { parentChatId: capsule?.source.orchestrationParentSessionId, spawnKind: capsule?.source.spawnKind }),
      capsule,
      prompt: args.prompt,
      clientMessageId: args.clientMessageId,
    });
    logger.info("cloud.chat_restored", { chatId: args.chatId, kind: "cli", restoredWith: restored.restoredWith });
    // The saved copy moves to this computer's key only now that the CLI runs here: until
    // then a send still finds the old address and joins this continue launch. Later sends
    // then reach this computer, not a new one. A capsule-only restore (its screen copy
    // was pruned) has no copy to move. The CLI already runs, so a failed move is logged
    // and the continue stands; a later send to the old address then starts another computer.
    let moved = false;
    if (copy && key !== machineKey) {
      moved = await api.moveSavedSession(key, args.chatId, moveRequest(deps)).then(() => true, (error: unknown) => {
        if (!deps.instanceId && error instanceof CloudApiError && error.status === 400 && error.code === "bad_request") {
          reportBrainServiceProblem("cloud_restore", "kept_chat_bad_request");
        }
        logger.warn("cloud.restore_move_failed", { chatId: args.chatId, kind: "cli", error: errorText(error) });
        return false;
      });
    }
    return { sessionId: restored.sessionId, restoredWith: restored.restoredWith, promptSent: true, moved, olderPartLeftOut: false };
  }
  return null;
}

/** The chats being restored now, by id. */
const restoring = new Map<string, { intent: string; result: Promise<CloudChatRestoreResult> }>();
/** The chats this process restored: a lane's list read before that must not restore one again over its new turns. */
const restoredHere = new Set<string>();

/** Resolves once no restore of the chat runs here, however it ended. */
export async function chatRestoreSettled(chatId: string): Promise<void> {
  await restoring.get(chatId)?.result.catch(() => undefined);
}

/**
 * Restores one chat or CLI here. A second call for a chat being restored (two
 * messages at once, or a message while its lane's chats come back) shares that
 * restore. A CLI restore types its caller's own message, so it is never shared.
 */
export async function restoreCloudChat(
  deps: CloudChatRestoreDeps,
  args: CloudChatRestoreArgs,
): Promise<CloudChatRestoreResult> {
  if (args.kind === "cli") return await restoreSaved(deps, args);
  // The address of the saved row changes mid-restore. Only share requests
  // that agree about the destination, model and billing, irrespective of address.
  const intent = JSON.stringify([deps.machineKey, args.laneId, args.modelId, args.credentialId, args.connectionPresetId,
    args.openCodeSelection, args.connectionKeyVersion]);
  const running = restoring.get(args.chatId);
  if (running) {
    if (running.intent !== intent) throw new Error("This chat is already being restored with different settings. Check the model and sign-in before sending again.");
    const shared = await running.result;
    if (!shared.promptSent) return shared;
  }
  const own = restoreSaved(deps, args).finally(() => {
    if (restoring.get(args.chatId)?.result === own) restoring.delete(args.chatId);
  });
  restoring.set(args.chatId, { intent, result: own });
  const result = await own;
  restoredHere.add(args.chatId);
  return result;
}

async function restoreSaved(deps: CloudChatRestoreDeps, args: CloudChatRestoreArgs): Promise<CloudChatRestoreResult> {
  const { api, logger, machineKey } = deps;
  if (args.kind === "cli") {
    const cli = await restoreCloudCli(deps, args);
    if (cli) return cli;
    throw new Error(`${BRAND.NAME} couldn't find this CLI's saved copy, so it can't continue it here.`);
  }
  // A restore that ran before moved the copy here already: read it from here.
  // Start reading the capsule from `from` concurrently with the transcript on the happy path.
  let from = args.fromMachineKey;
  const initialCapsulePromise = readCapsule(api, from, args.chatId, logger);
  let saved = await readSavedTranscript(api, from, args.chatId);
  if (!saved && from !== machineKey) {
    saved = await readSavedTranscript(api, machineKey, args.chatId);
    if (saved) from = machineKey;
  }
  if (!saved) {
    // Avoid unhandled rejection if the speculative capsule read errored (readCapsule already catches).
    void initialCapsulePromise;
    const cli = await restoreCloudCli(deps, args);
    if (cli) return cli;
    throw new Error(`${BRAND.NAME} couldn't find this chat's saved copy, so it can't continue it here.`);
  }
  // The capsule is under the key the copy is under, or (a restore that failed after the move) under the
  // key the copy moved from: the move kept it there (`keepCapsule`) until a restore succeeds.
  const forkedFrom = saved.chat.forkedFrom?.chatId === args.chatId ? saved.chat.forkedFrom.machineKey : null;
  let capsuleKey: string | null = from;
  let found = from === args.fromMachineKey
    ? await initialCapsulePromise
    : await readCapsule(api, from, args.chatId, logger);
  if (!found && forkedFrom && forkedFrom !== from) {
    found = forkedFrom === args.fromMachineKey
      ? await initialCapsulePromise
      : await readCapsule(api, forkedFrom, args.chatId, logger);
    capsuleKey = forkedFrom;
  }
  if (!found) capsuleKey = null;
  const envelopes = parseSavedTranscript(saved.texts);
  // A capsule made before the chat's newest turns would resume the agent without them: replay instead.
  const stale = found?.transcriptEnd != null && capsuleOlderThanTranscript(found.transcriptEnd, envelopes);
  if (stale) logger.info("cloud.restore_capsule_stale", { chatId: args.chatId });
  const current = found && !stale ? found.capsule : null;
  const { settings } = saved.chat;
  const rowNamesRoute = settings && ("credentialId" in settings || "presetId" in settings || settings.requiresLocalKey
    || settings.openCodeSelection || settings.connectionKeyVersion !== undefined);
  // A stale history cannot resume the provider thread. Its pinned payer
  // still matters for legacy rows that never saved their own route.
  const capsuleRoute = found?.capsule.route;
  const directId = rowNamesRoute ? settings?.presetId : capsuleRoute?.presetId;
  const direct = decodeConnectionRoute(directId);
  const consoleChoice = settings?.openCodeSelection;
  const pin = !consoleChoice && savedOpenCodeConnection(settings?.modelId, settings?.connectionKeyVersion, saved.chat.model);
  if (args.openCodeSelection || consoleChoice) {
    const model = settings?.modelId || saved.chat.model;
    if (!consoleChoice || !model || saved.chat.provider !== "opencode" || directId || settings?.credentialId
      || args.credentialId || args.connectionPresetId || !deps.preflightChat || (args.modelId && args.modelId !== model)
      || (args.connectionKeyVersion !== undefined && !args.openCodeSelection)
      || (args.openCodeSelection && (!sameConsoleSelection(consoleChoice, args.openCodeSelection)
        || args.connectionKeyVersion !== settings?.connectionKeyVersion))) throw new Error(CLOUD_CONNECTION_MISMATCH);
    cloudConsoleSelection(consoleChoice, settings?.connectionKeyVersion, model);
  } else if (args.connectionKeyVersion !== undefined || settings?.connectionKeyVersion !== undefined
    || (!isConnectionRoute(directId) && [args.modelId, settings?.modelId, saved.chat.model].some(isOpenCodeConnectionModel))) {
    if (!pin || saved.chat.provider !== "opencode" || directId || settings?.credentialId || settings?.requiresLocalKey
      || args.credentialId || args.connectionPresetId || args.modelId !== pin.modelId
      || args.connectionKeyVersion !== pin.connectionKeyVersion) throw new Error(CLOUD_CONNECTION_MISMATCH);
  }
  if (args.connectionPresetId || isConnectionRoute(directId)) {
    if (!direct || args.credentialId || !deps.preflightChat || settings?.connectionKeyVersion !== undefined
      || (args.connectionPresetId && args.connectionPresetId !== directId)
      || (!rowNamesRoute && (capsuleRoute?.dropped || capsuleRoute?.credentialId || capsuleRoute?.account))
      || (saved.chat.provider && saved.chat.provider !== direct.harness)
      || (args.modelId && args.modelId !== direct.model)
      || (settings?.modelId ?? saved.chat.model) !== direct.model) throw new Error(CLOUD_CONNECTION_MISMATCH);
  }
  const source = saved.chat.provider || modelProvider(settings?.modelId || saved.chat.model, directId) || current?.source.provider;
  // A continue may echo the provider's wire name. Prefer the saved registry id
  // in that case, but never let a capsule override a newly chosen model.
  const picked = args.modelId?.trim();
  const changedModel = !!picked && picked !== saved.chat.model && picked !== settings?.modelId;
  const original = !consoleChoice && !pin && current && current.source.provider === source && (!direct || current.route?.presetId === directId) ? current : null;
  const modelId = direct?.model ?? (changedModel ? picked : settings?.modelId || original?.target?.targetModelId || saved.chat.model);
  if (args.credentialId && !picked) throw new Error("Choose a model for the selected key before continuing.");
  if (!modelId) throw new Error(`${BRAND.NAME} can't tell which model this chat used, so it can't continue it here.`);
  const destination = consoleChoice || pin ? "opencode" : modelProvider(modelId, directId);
  const changedProvider = source && destination ? source !== destination : changedModel;
  if (changedProvider && !changedModel) throw new Error("The saved chat's provider changed. Choose a model before continuing.");
  const capsule = changedProvider ? null : original;
  // The default slot is provider-specific. Switching providers needs a fresh
  // route decision, even on replay when the old capsule is missing or stale.
  const portable = capsule?.route?.dropped ? null : capsule?.route;
  const savedRoute = rowNamesRoute ? settings : direct ? capsuleRoute : portable;
  const route: SavedChatRoute = args.credentialId ? { credentialId: args.credentialId } : changedProvider ? {} : {
    ...(consoleChoice ? { openCodeSelection: consoleChoice } : {}),
    ...(settings?.connectionKeyVersion ? { connectionKeyVersion: settings.connectionKeyVersion } : {}),
    ...(savedRoute?.presetId ? { presetId: savedRoute.presetId } : {}),
    ...(savedRoute?.credentialId ? { credentialId: savedRoute.credentialId } : {}),
    ...(settings?.claudeAccount ? { claudeAccount: settings.claudeAccount } : {}),
    ...(settings?.requiresLocalKey ? { requiresLocalKey: true } : {}),
  };
  // A stale transcript is unsafe to resume, but its origin still applies.
  if (settings?.inheritedUnattended === true || found?.capsule.source.inheritedUnattended === true) route.inheritedUnattended = true;
  if (route.requiresLocalKey || (route.credentialId && route.credentialId !== "default")) {
    throw new Error("This chat used a key saved only on its original computer. Choose a key or another model before continuing.");
  }
  if (route.credentialId && route.presetId) throw new Error("Select one sign-in for this chat before continuing.");
  const checked = await deps.preflightChat?.(modelId, route);
  requireSavedChatPreflight(route, modelId, checked);
  // The copy moves to this computer's key BEFORE any part of this chat uploads
  // here (CONTRACTS: moveSavedChat). A failed move stops the continue: a
  // restored chat would otherwise upload as a second copy of the same chat.
  // The capsule stays where it is through the move, so a restore that fails
  // after it still has the provider's history on the next try.
  let lastSeq = saved.chat.lastSeq;
  let moved = from === machineKey;
  if (!moved) {
    try {
      const answer = await api.moveSavedChat(from, args.chatId, { ...moveRequest(deps), keepCapsule: true });
      const movedSettings = answer.chat.settings;
      const movedPreset = movedSettings?.presetId;
      if (((direct || isConnectionRoute(movedPreset)) && movedPreset !== settings?.presetId)
        || !sameConsoleSelection(consoleChoice, movedSettings?.openCodeSelection)
        || movedSettings?.connectionKeyVersion !== route.connectionKeyVersion
        || (pin && (movedSettings?.presetId || movedSettings?.modelId !== pin.modelId
          || !savedOpenCodeConnection(pin.modelId, pin.connectionKeyVersion, answer.chat.model)))
        || ((direct || consoleChoice || pin) && (movedSettings?.requiresLocalKey || movedSettings?.credentialId
          || answer.chat.provider !== saved.chat.provider || (movedSettings?.modelId ?? answer.chat.model) !== modelId))) {
        throw new Error(CLOUD_CONNECTION_MISMATCH);
      }
      lastSeq = answer.chat.lastSeq;
      moved = answer.moved;
    } catch (error) {
      if (!deps.instanceId && error instanceof CloudApiError && error.status === 400 && error.code === "bad_request") {
        reportBrainServiceProblem("cloud_restore", "kept_chat_bad_request");
      }
      logger.warn("cloud.restore_move_failed", { chatId: args.chatId, error: errorText(error) });
      throw new Error(`${BRAND.NAME} couldn't move this chat's saved copy to this computer, so it can't continue it here. Try again.`);
    }
  }
  // No upload of this chat until the uploader continues from the moved copy's sequence.
  deps.hold(args.chatId);
  let restored: Awaited<ReturnType<CloudChatRestoreDeps["restore"]>>;
  try {
    restored = await deps.restore({
      ...route,
      sessionId: args.chatId,
      laneId: args.laneId,
      modelId,
      title: saved.chat.title ?? null,
      workGroup: saved.chat.workGroup,
      lead: saved.chat.lead,
      startedAt: saved.chat.startedAt,
      statusNote: saved.chat.statusNote,
      parentChatId: saved.chat.parentChatId,
      spawnKind: saved.chat.spawnKind,
      reportingTakenOver: saved.chat.reportingTakenOver,
      envelopes,
      capsule,
      olderPartLeftOut: saved.olderPartLeftOut,
    });
  } catch (error) {
    deps.release(args.chatId);
    throw error;
  }
  const { workGroup, lead } = saved.chat;
  if (!(await deps.adopt(restored.sessionId, lastSeq, args.laneId, { workGroup, lead }))) deps.release(args.chatId);
  // Used now (or older than the chat): a capsule left under another key goes. This machine's own stays,
  // as its rest save replaces it. Best effort: a capsule left behind goes with its lane or its chat.
  if (capsuleKey && capsuleKey !== machineKey) {
    await api.deleteCapsule(capsuleKey, args.chatId).catch((error: unknown) => {
      logger.warn("cloud.restore_capsule_delete_failed", { chatId: args.chatId, error: errorText(error) });
    });
  }
  logger.info("cloud.chat_restored", {
    chatId: args.chatId,
    restoredWith: restored.restoredWith,
    moved,
    events: envelopes.length,
    olderPartLeftOut: saved.olderPartLeftOut,
  });
  return { sessionId: restored.sessionId, restoredWith: restored.restoredWith, promptSent: false, moved, olderPartLeftOut: saved.olderPartLeftOut };
}

/** `rows` in rounds, each chat after the chat it reports to: a child reports only to a parent that is here. */
export function parentsFirst<T extends { chatId: string; parentChatId?: string | null }>(rows: readonly T[]): T[][] {
  const rounds: T[][] = [];
  let left = [...rows];
  while (left.length) {
    const waiting = new Set(left.map((row) => row.chatId));
    const free = left.filter((row) => !row.parentChatId || !waiting.has(row.parentChatId));
    // Chats that name each other as parent: no order helps them.
    const round = free.length ? free : left;
    rounds.push(round);
    left = left.filter((row) => !round.includes(row));
  }
  return rounds;
}

/**
 * The first `max` of `rows`, each after the chats it reports to: a child that
 * came back in an earlier run than its parent would lose the link for good.
 */
export function firstWithParents<T extends { chatId: string; parentChatId?: string | null }>(rows: readonly T[], max: number): Set<T> {
  const byId = new Map(rows.map((row) => [row.chatId, row]));
  const kept = new Set<T>();
  for (const row of rows) {
    const line: T[] = [];
    for (let at: T | undefined = row; at && !kept.has(at) && !line.includes(at); at = byId.get(at.parentChatId ?? "")) line.unshift(at);
    for (const at of line) if (kept.size < max) kept.add(at);
  }
  return kept;
}

/** The most chats one lane brings back to a new computer, and the list pages read to find them. */
const LANE_CHATS_MAX = 50;
const LANE_CHATS_MAX_PAGES = 10;

/**
 * Contract C3 for a lane that comes back on a new computer (a new computer
 * for a kept lane, or a send that continues one of its chats): its other
 * chats come back too. Their old computer is gone, so every surface lists
 * them under this computer; restored here with their own ids, they open and
 * take sends like any chat on it. Chats only: a CLI comes back when a send
 * continues it. One chat that can't be restored is logged and skipped.
 * Returns how many came back.
 */
export async function restoreLaneChats(
  deps: CloudChatRestoreDeps,
  args: { laneId: string; projectKey: string },
): Promise<number> {
  const { api, logger, machineKey } = deps;
  const newest = new Map<string, CloudChatRow>();
  let cursor: string | null = null;
  for (let page = 0; page < LANE_CHATS_MAX_PAGES; page += 1) {
    const listed = await api.savedChats({ projectKey: args.projectKey, limit: 500, cursor });
    for (const row of listed.chats) {
      // A subagent's saved transcript belongs to its parent chat: restored, it would be a chat nobody started.
      if (row.laneId !== args.laneId || isNativeSubagentCopy(row)) continue;
      const current = newest.get(row.chatId);
      if (!current || row.updatedAt > current.updatedAt) newest.set(row.chatId, row);
    }
    cursor = listed.nextCursor;
    if (!cursor) break;
  }
  // Only a chat whose newest copy is on a computer that is gone: one on a live computer stays there.
  const lost = [...newest.values()]
    .filter((row) => row.machineKey.toLowerCase() !== machineKey.toLowerCase() && row.computer?.state === "deleted")
    .sort((a, b) => b.updatedAt - a.updatedAt);
  const { restoreCli: _cliRestore, ...chatOnly } = deps;
  let restored = 0;
  for (const round of parentsFirst([...firstWithParents(lost, LANE_CHATS_MAX)])) await runWithConcurrency(round, 3, async (row) => {
    if (restoredHere.has(row.chatId)) return;
    try {
      await restoreCloudChat(chatOnly, {
        fromMachineKey: row.machineKey,
        chatId: row.chatId,
        laneId: args.laneId,
        modelId: row.settings?.connectionKeyVersion ? row.settings.modelId ?? row.model : null,
        ...(row.settings?.connectionKeyVersion ? { connectionKeyVersion: row.settings.connectionKeyVersion } : {}),
        ...(row.settings?.openCodeSelection ? { openCodeSelection: row.settings.openCodeSelection } : {}),
        prompt: "",
        clientMessageId: `restore-${row.chatId}`,
        kind: "chat",
      });
      restored += 1;
    } catch (error) {
      logger.warn("cloud.lane_chat_restore_failed", { chatId: row.chatId, error: errorText(error) });
    }
  });
  return restored;
}
