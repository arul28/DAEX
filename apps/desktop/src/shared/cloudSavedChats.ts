/**
 * Saved chats (ADE Cloud): the server's chat copy of a computer, read while the
 * computer can't answer. The shapes are the `/cloud/chats` routes' own.
 */

import {
  CLOUD_CHATS_ENDED_QUERY,
  CLOUD_NATIVE_SUBAGENT_SPAWN_KIND,
  cloudChatRowSettingsOf,
  cloudLaneColorOf,
  type CloudChatComputer,
  type CloudChatProofSource,
  type CloudChatRow,
  type CloudChatRowInput,
  type CloudChatRowSettings,
  type CloudChatTranscriptPage,
  type CloudComputerDeleteReason,
  type CloudSessionEdit,
  type CloudSessionEditResponse,
} from "../../../account-directory/src/cloud/contract";
import { bytesToBase64 } from "./base64";
import type { CloudSavedChatProof } from "./cloudApiClient";
import type { AgentChatSessionSummary } from "./types/chat";

export type { CloudChatComputer, CloudChatRowSettings, CloudComputerDeleteReason };
/**
 * The composer settings of a chat (from its summary), for its saved row: the
 * computer sends them with each part, and a client shows them while the
 * computer rests. Null when the chat has none.
 */
export { cloudChatRowSettingsOf };

/**
 * A lane color as a saved row or a launch carries it (`#rrggbb`, lower case),
 * or null. The computer sends its lane's color with each row; a client checks
 * it again before it paints with it.
 */
export { cloudLaneColorOf };

/**
 * A saved row's settings as summary fields, checked again: a client never
 * trusts a stored copy's shape. The check keeps known keys and short tokens
 * only, not each field's own union: a value this ADE does not know (a newer
 * computer's mode) reaches the composer, whose pickers show what they know.
 */
export function savedChatSettingsSummaryFields(row: Pick<CloudChatRow, "settings">): Partial<AgentChatSessionSummary> {
  return (cloudChatRowSettingsOf(row.settings) ?? {}) as Partial<AgentChatSessionSummary>;
}

/**
 * The machine id (and pin target id) a window gives a saved chat's computer
 * while it has no connection to it: the prefix, then the machine key. Main
 * resolves a pin with such a target id by that key (`machines/goneTargets.ts`).
 */
export const SAVED_CHATS_MACHINE_PREFIX = "cloud-saved:";

/**
 * The saved row status of a chat whose running turn ADE stopped because its
 * computer went to sleep, stopped or was deleted (`ade cloud prepare-stop`).
 * A client shows that chat as Stopped while the computer rests, as the turn
 * itself reads ("Stopped" in the chat), not Done.
 */
export const SAVED_CHAT_STOPPED_STATUS = "interrupted";

/**
 * The saved row status of a chat that waits on the person (an approval or a
 * question). Its computer sleeps meanwhile and keeps the card, so a client
 * shows the chat as Needs you, not Done.
 */
export const SAVED_CHAT_WAITING_STATUS = "waiting";

/** A saved row that is no chat of its own (`CLOUD_NATIVE_SUBAGENT_SPAWN_KIND`): every list and restore of chats skips it. */
export function isNativeSubagentCopy(row: Pick<CloudChatRow, "spawnKind">): boolean {
  return row.spawnKind === CLOUD_NATIVE_SUBAGENT_SPAWN_KIND;
}

/** The saved row id of one such subagent (the server's `[A-Za-z0-9._:-]{1,160}`). */
export function nativeSubagentCopyId(parentSessionId: string, agentId: string): string {
  const clean = (value: string) => value.replace(/[^A-Za-z0-9._-]/g, "-");
  return `${clean(parentSessionId)}:sub:${clean(agentId)}`.slice(0, 160);
}

/** The machine key a saved-chat machine id names, or null. */
export function savedChatsMachineKey(machineId: string | null | undefined): string | null {
  if (!machineId?.startsWith(SAVED_CHATS_MACHINE_PREFIX)) return null;
  return machineId.slice(SAVED_CHATS_MACHINE_PREFIX.length).trim() || null;
}

export type CloudSavedChatRowInput = CloudChatRowInput;
export type CloudSavedChatRow = CloudChatRow;
export type CloudSavedChatList = { chats: CloudSavedChatRow[]; nextCursor: string | null };
export type CloudSavedChatPage = CloudChatTranscriptPage;

/** `laneId`: an older computer or server ignores it and lists every lane's, so filter the answer too. */
export type CloudSavedChatsListArgs = { machineKey?: string | null; projectKey?: string | null; laneId?: string | null; limit?: number; cursor?: string | null };
export type CloudSavedChatReadArgs = { machineKey: string; chatId: string; before?: number | null; limit?: number };
/** `ended`: the chats end with these copies, so what they borrowed goes too. Left out by a move, whose chats go on elsewhere. */
export type CloudSavedChatDeleteArgs = { machineKey: string; chatId: string; ended?: boolean };
export type CloudSavedLaneDeleteArgs = { machineKey: string; laneId: string; ended?: boolean };
export type CloudSavedChatsSettleArgs = { machineKey: string; chatIds: string[]; settled: boolean };
/** A change to chats, CLIs or shells of a computer that is not awake; it does the same to its own at its next wake. */
export type CloudSavedSessionsEditArgs = { machineKey: string; sessionIds: string[]; edit: CloudSessionEdit };
export type { CloudSessionEdit, CloudSessionEditResponse };
export type CloudSavedChatsSettleResult = { ok: true; chatIds: string[]; settledAt: string | null };
/** One proof picture a saved chat cited, by the chat's own saved copy (`machineKey`, `chatId`). */
export type CloudSavedChatProofArgs = { machineKey: string; chatId: string; artifactId: string };
/**
 * A saved proof picture as a client shows it: a data URL of a WebP, PNG,
 * JPEG or GIF (its type from its bytes), and whether it is a picture or a
 * still of a video. Null from the bridge when nothing was saved.
 */
export type CloudSavedChatProofResult = { dataUrl: string; source: CloudChatProofSource };

/** A saved proof's bytes as the data URL a client shows (no Buffer: the web client builds it too). */
export function savedChatProofResultOf(proof: CloudSavedChatProof): CloudSavedChatProofResult {
  return { dataUrl: `data:${proof.mimeType};base64,${bytesToBase64(new Uint8Array(proof.bytes))}`, source: proof.source };
}

export function cloudSavedChatsUrl(base: string): string {
  return `${base.replace(/\/+$/, "")}/cloud/chats`;
}

export function cloudSavedChatUrl(base: string, machineKey: string, chatId: string): string {
  return `${cloudSavedChatsUrl(base)}/${encodeURIComponent(machineKey)}/${encodeURIComponent(chatId)}`;
}

export function cloudSavedChatPartUrl(base: string, machineKey: string, chatId: string, seq: number): string {
  return `${cloudSavedChatUrl(base, machineKey, chatId)}/parts/${seq}`;
}

export function cloudSavedChatLaneUrl(base: string, machineKey: string, laneId: string): string {
  return `${cloudSavedChatsUrl(base)}/${encodeURIComponent(machineKey)}/lanes/${encodeURIComponent(laneId)}`;
}

/** What a delete adds to its URL when the chats end with it. An older server ignores it. */
export function cloudChatsEndedSuffix(ended: boolean | undefined): string {
  return ended ? `?${CLOUD_CHATS_ENDED_QUERY}=1` : "";
}

/** `/edits`, and `/edits/applied` where a computer answers for the ones it has done. */
export function cloudSavedSessionEditsUrl(base: string, machineKey: string, step?: "applied"): string {
  return `${cloudSavedChatsUrl(base)}/${encodeURIComponent(machineKey)}/edits${step ? `/${step}` : ""}`;
}

export function cloudSavedChatsSettleUrl(base: string, machineKey: string): string {
  return `${cloudSavedChatsUrl(base)}/${encodeURIComponent(machineKey)}/settle`;
}
