import { isNativeSubagentCopy, type CloudSavedChatProofResult, type CloudSavedChatRow } from "../../shared/cloudSavedChats";
import { unwrapParentSessionId } from "../../shared/sessionSpawnNesting";
import { registerAccountOwnedCache } from "./accountOwnedCaches";
import { accountReadStamp, isAccountReadCurrent } from "./accountScopedStorage";
import { subscribeSavedProofReconnect } from "./savedChatProofCache";

/**
 * Proof a chat's helpers saved: the chats it started, and those they started,
 * on any DAEX Cloud computer. A Lead cites its helper's picture, which only
 * the helper's saved copy holds. Account reads only (`GET /cloud/chats`), so
 * no computer wakes and only the signed-in account's own chats are asked.
 */

/** The account's saved chats, newest first, read a page at a time and only as far as a citation needs. */
type SavedRows = { at: number; rows: CloudSavedChatRow[]; cursor: string | null; ended: boolean; reading: Promise<void> | null };
let saved: SavedRows | null = null;
const ROWS_KEPT_MS = 60_000;
const PAGE = 500;
const MAX_ROWS = 2_000;
/** Helpers asked for one proof. The server also looks in the newest chats of each one's project. */
const MAX_ASKED = 12;
const ASKED_AT_ONCE = 4;

registerAccountOwnedCache("cloud: saved chats of helpers", () => {
  saved = null;
});

subscribeSavedProofReconnect(() => {
  saved = null;
});

/** Reads the next page into `list`. Throws when the account can't be asked. */
function readMore(list: SavedRows): Promise<void> {
  list.reading ??= (async () => {
    const page = await window.ade?.cloud?.savedChats?.list?.({ limit: PAGE, ...(list.cursor ? { cursor: list.cursor } : {}) });
    if (!page) throw new Error("the saved chats can't be read right now");
    list.rows.push(...page.chats);
    list.ended = !page.nextCursor || page.nextCursor === list.cursor || list.rows.length >= MAX_ROWS;
    list.cursor = page.nextCursor;
  })().finally(() => {
    list.reading = null;
  });
  return list.reading;
}

/** The saved copies of every chat under `chatId`: the newest of each project first, then the rest. */
export function savedHelperCopies(chatId: string, rows: readonly CloudSavedChatRow[]): CloudSavedChatRow[] {
  const childrenOf = new Map<string, CloudSavedChatRow[]>();
  for (const row of rows) {
    const parent = unwrapParentSessionId(row.parentChatId);
    if (!parent) continue;
    const children = childrenOf.get(parent);
    if (children) children.push(row);
    else childrenOf.set(parent, [row]);
  }
  const seen = new Set([chatId]);
  const found: CloudSavedChatRow[] = [];
  for (const id of seen) {
    for (const row of childrenOf.get(id) ?? []) {
      // A chat that moved can have a copy under two computers: both are asked.
      seen.add(row.chatId);
      // A native subagent files its proof in its parent's chat.
      if (row.chatId !== chatId && !isNativeSubagentCopy(row)) found.push(row);
    }
  }
  found.sort((a, b) => b.updatedAt - a.updatedAt);
  const projects = new Set<string | null>();
  const first = found.filter((row) => !projects.has(row.projectKey) && projects.add(row.projectKey));
  return [...first, ...found.filter((row) => !first.includes(row))];
}

/** The picture (or a video's still) one of the chat's helpers saved; null when none did. Throws when the account can't say. */
export async function readHelperSavedProof(chatId: string, artifactId: string): Promise<CloudSavedChatProofResult | null> {
  const readProof = window.ade?.cloud?.savedChats?.readProof;
  if (!readProof) return null;
  const stamp = accountReadStamp();
  if (!saved || Date.now() - saved.at > ROWS_KEPT_MS) saved = { at: Date.now(), rows: [], cursor: null, ended: false, reading: null };
  const list = saved;
  const asked = new Set<CloudSavedChatRow>();
  for (;;) {
    if (!isAccountReadCurrent(stamp)) return null;
    if (list.rows.length === 0 && !list.ended) await readMore(list);
    if (!isAccountReadCurrent(stamp)) return null;
    const helpers = savedHelperCopies(chatId, list.rows).filter((row) => !asked.has(row)).slice(0, MAX_ASKED - asked.size);
    for (let from = 0; from < helpers.length;) {
      if (!isAccountReadCurrent(stamp)) return null;
      // The first alone: it nearly always answers, for its project's other chats too.
      const batch = helpers.slice(from, from + (asked.size === 0 ? 1 : ASKED_AT_ONCE));
      from += batch.length;
      for (const row of batch) asked.add(row);
      const answers = await Promise.all(batch.map((row) =>
        readProof({ machineKey: row.machineKey, chatId: row.chatId, artifactId })));
      if (!isAccountReadCurrent(stamp)) return null;
      const proof = answers.find((answer) => answer != null);
      if (proof) return proof;
    }
    if (list.ended || asked.size >= MAX_ASKED) return null;
    await readMore(list);
  }
}
