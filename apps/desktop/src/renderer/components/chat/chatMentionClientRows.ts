/**
 * The @-menu rows a window builds itself, with no brain to ask.
 *
 * A chat's menu normally comes from the chat's own machine
 * (`listMentionSuggestions` by its pin). An ADE Cloud chat whose computer
 * rests answers nothing, and a read must never wake it. So the window builds
 * the rows from the menu the computer saved before it rested (every kind it
 * lists awake, `cloudMentionSnapshot.ts`) and the account's machines (an
 * account read, no pin). A computer that saved none (an older ADE) falls back
 * to its saved chats, lanes and PRs (its Work slice). While the computer is
 * awake, its answer comes first and the account's machines fill only a kind
 * it left empty.
 */

import { accountMachineMentionSuggestion } from "../../../shared/accountMachineSnapshot";
import { cloudMentionSnapshotRows, type CloudMentionSnapshot } from "../../../shared/cloudMentionSnapshot";
import {
  chatMentionTitle,
  isMentionablePr,
  laneMentionSuggestion,
  mentionEpoch,
  mentionFirstLine,
  parseChatMentionKindFilter,
  prMentionSuggestion,
  rankChatMentionMenu,
} from "../../../shared/chatMentions";
import { chatToolProvider, isChatToolType } from "../../../shared/sessionSpawnNesting";
import type { ChatMentionSuggestion } from "../../../shared/types/chatMentions";
import { fetchAccountMachines } from "../../lib/account";
import type { CrossMachineMachineLanes } from "../../state/appStore";
import { adeCloudLaneIndexKnown, isAdeCloudComputer, machineLabelForMachine } from "../../state/adeCloudLaneIndex";
import { laneDisplayName, sessionLaneDisplayName } from "../../../shared/laneDisplayName";
import { BRAND } from "../../../shared/brand";
import { isCloudMacInstanceId } from "../../../shared/cloudMac";
import { botsSnapshot, ensureBotsLoaded } from "../../state/botsStore";

const isFallbackCloudMentionHost = (name: string | null | undefined): boolean => {
  const trimmed = name?.trim() ?? "";
  return trimmed === BRAND.CLOUD_NAME
    || isCloudMacInstanceId(trimmed)
    || (!adeCloudLaneIndexKnown() && /^[a-z0-9]{10}$/.test(trimmed));
};

/** How long one menu query waits for a cold machine read before it answers without it. */
const MACHINE_MENU_WAIT_MS = 800;
/** After a failed read, the menu asks again only after this (each keystroke would wait again). */
const MACHINE_FAILURE_PAUSE_MS = 5_000;

let machineReadFailedAt = 0;

/**
 * The account's machines as menu rows, from the window's shared list
 * (`fetchAccountMachines`, kept 15 s, dropped on an account change). A cold
 * read waits at most `MACHINE_MENU_WAIT_MS`; it goes on and fills the cache
 * for the next query. `localMachineKey` is the chat's own machine, labeled
 * "this machine".
 */
async function accountMachineMentionRows(localMachineKey: string | null): Promise<ChatMentionSuggestion[]> {
  if (Date.now() - machineReadFailedAt < MACHINE_FAILURE_PAUSE_MS) return [];
  const read = fetchAccountMachines().then((result) => {
    if (result.state === "ok") return result.machines;
    machineReadFailedAt = Date.now();
    if (result.state !== "signed_out") console.warn("[chat] account machines read for the @ menu failed", result.state, result.message ?? "");
    return null;
  });
  let timer: ReturnType<typeof setTimeout> | null = null;
  const machines = await Promise.race([
    read,
    new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), MACHINE_MENU_WAIT_MS);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
  if (!machines) return [];
  const nowMs = Date.now();
  // Per-lane DAEX Cloud computers are private to their lanes; never surface
  // them as individual machines in the `@` mention menu.
  return machines
    .filter((machine) => !isAdeCloudComputer({ machineKey: machine.machineKey, hostname: machine.name }) && !isFallbackCloudMentionHost(machine.name))
    .map((machine) => accountMachineMentionSuggestion(machine, { activityItems: null, localMachineKey, nowMs }));
}

/**
 * The account's scouts as menu rows, from the window's scouts store (account
 * data, no pin, no extra read). Built the way the brain builds them
 * (`chatMentionService.buildBotCandidates`); they fill the menu when the chat's
 * machine left the kind empty (a resting computer, an older brain).
 */
function botMentionRows(excludeSessionId: string | null): ChatMentionSuggestion[] {
  ensureBotsLoaded();
  const rows: ChatMentionSuggestion[] = [];
  for (const bot of botsSnapshot().byId.values()) {
    // A scout's own chat never suggests the scout itself.
    if (excludeSessionId && (bot.status?.sessionId === excludeSessionId || excludeSessionId === `bot-pending:${bot.id}`)) continue;
    const home = !bot.home ? null : bot.home.kind === "cloud" ? BRAND.CLOUD_NAME : bot.home.name?.trim() || null;
    const state = bot.status?.needsYou ? "needs you" : bot.status?.working ? "working" : "idle";
    rows.push({
      kind: "bot",
      id: bot.id,
      title: mentionFirstLine(bot.name) ?? bot.id,
      subtitle: [bot.project?.name ?? null, home, state].filter(Boolean).join(" · "),
      lastActivityAt: mentionEpoch(bot.status?.lastReplyAt ?? null) ?? mentionEpoch(bot.createdAt),
      // The whole look, so the menu draws the scout in its skin (`normalizeBotLook` reads it).
      bot: { look: bot.look, homeKind: bot.home?.kind ?? null },
    });
  }
  return rows;
}

function sliceChatMentions(
  entry: Pick<CrossMachineMachineLanes, "sessions" | "lanes">,
  excludeSessionId: string | null,
  machineLabel: string | null,
): { laneNames: Map<string, string>; chats: ChatMentionSuggestion[] } {
  const laneNames = new Map(entry.lanes.map((lane) => [lane.id, laneDisplayName(lane)]));
  const chats: ChatMentionSuggestion[] = [];
  for (const session of entry.sessions) {
    if (!isChatToolType(session.toolType) || session.archivedAt || session.id === excludeSessionId) continue;
    chats.push({
      kind: "chat",
      id: session.id,
      title: chatMentionTitle(session),
      // As the brain writes it: lane · [machine] · provider · status.
      subtitle: [
        laneNames.get(session.laneId) ?? sessionLaneDisplayName(session),
        machineLabel,
        chatToolProvider(session.toolType),
        session.status,
      ].filter(Boolean).join(" · "),
      lastActivityAt: mentionEpoch(session.lastActivityAt) ?? mentionEpoch(session.startedAt),
    });
  }
  return { laneNames, chats };
}

/**
 * A resting computer's chats, lanes and open PRs as its saved Work slice
 * shows them: the same ids its own menu gives, so a sent chip resolves on
 * the computer once it is awake. Terminals are left out (their processes do
 * not outlast a sleep).
 */
function restingMachineMentionRows(
  entry: Pick<CrossMachineMachineLanes, "sessions" | "lanes" | "prs">,
  excludeSessionId: string | null,
): ChatMentionSuggestion[][] {
  const { laneNames, chats } = sliceChatMentions(entry, excludeSessionId, null);
  const lanes = entry.lanes.filter((lane) => !lane.archivedAt).map(laneMentionSuggestion);
  const prs = entry.prs.filter(isMentionablePr).map((pr) => prMentionSuggestion(pr, laneNames.get(pr.laneId)));
  return [chats, lanes, prs];
}

/**
 * Chats from other machines (including DAEX Cloud — awake, asleep, or
 * saved-copy) in the active project's cross-machine union. Chat ids are
 * globally unique UUIDs (unlike lane ids, which can collide across machines),
 * so tagging them with their machine lets a person `@`-mention any cloud or
 * remote chat from any local chat without hunting for its session id.
 */
function crossMachineMentionRows(
  entries: readonly CrossMachineMachineLanes[],
  excludeSessionId: string | null,
): ChatMentionSuggestion[][] {
  const chats: ChatMentionSuggestion[] = [];
  for (const entry of entries) {
    const machineLabel = machineLabelForMachine({
      machineKey: entry.targetId ?? entry.machineId,
      targetId: entry.targetId ?? entry.machineId,
      hostname: entry.binding?.kind === "remote" ? entry.binding.hostname : null,
      name: entry.machineName,
    });
    const slice = sliceChatMentions(entry, excludeSessionId, machineLabel);
    chats.push(...slice.chats);
  }
  return chats.length ? [chats] : [];
}

/**
 * The menu from the chat machine's own rows, fallback window rows, and
 * additive cross-machine rows. Fallback rows fill kinds the machine left empty
 * (all of them while the computer rests); additive rows (chats and lanes on
 * DAEX Cloud or other machines) always merge alongside local rows, deduplicated
 * by id with the chat's own machine winning. Ranked as the brain ranks.
 */
function mergeMentionRows(
  machineRows: ChatMentionSuggestion[],
  windowRows: ChatMentionSuggestion[][],
  rawQuery: string,
  additiveRows: ChatMentionSuggestion[][] = [],
): ChatMentionSuggestion[] {
  const answered = new Set(machineRows.map((row) => row.kind));
  const hasFill = windowRows.some((group) => group.some((row) => !answered.has(row.kind)));
  const hasExtra = additiveRows.some((group) => group.length > 0);
  if (!hasFill && !hasExtra) return machineRows;
  const byKind = new Map<string, ChatMentionSuggestion[]>();
  const seen = new Set<string>();
  const addRow = (row: ChatMentionSuggestion) => {
    const key = `${row.kind}:${row.id}`;
    if (seen.has(key)) return;
    seen.add(key);
    let list = byKind.get(row.kind);
    if (!list) {
      list = [];
      byKind.set(row.kind, list);
    }
    list.push(row);
  };
  for (const row of machineRows) addRow(row);
  for (const group of windowRows) {
    for (const row of group) {
      if (!answered.has(row.kind)) addRow(row);
    }
  }
  for (const group of additiveRows) {
    for (const row of group) addRow(row);
  }
  return rankChatMentionMenu([...byKind.values()], rawQuery);
}

/**
 * The chat's @-menu for one query. `away` is the Work slice of the chat's
 * ADE Cloud computer while it rests or is gone: then `machineRows` is never
 * called, since a read must not wake it. The account's machines join only
 * when the machine's answer has none and the query may show machines.
 */
export async function chatMentionMenu(args: {
  query: string;
  machineRows: () => Promise<ChatMentionSuggestion[]>;
  away: Pick<CrossMachineMachineLanes, "sessions" | "lanes" | "prs"> | null;
  /** Other machines' (including DAEX Cloud) project slices to merge into chats & lanes. */
  otherMachines?: readonly CrossMachineMachineLanes[];
  excludeSessionId: string | null;
  /** The chat's own machine, labeled "this machine". */
  localMachineKey: string | null;
  /**
   * While `away`: the menu the computer saved before it rested
   * (`cloudMentionSnapshot.ts`), so the rows are the ones it lists awake.
   * Null (none saved, an older computer) falls back to the Work slice.
   */
  restingSnapshot?: () => Promise<CloudMentionSnapshot | null>;
}): Promise<ChatMentionSuggestion[]> {
  const query = args.query.trim();
  const kind = parseChatMentionKindFilter(query).kind;
  // Started with the machine's read, so a fill never waits after it.
  const accountRead = kind == null || kind === "machine" ? accountMachineMentionRows(args.localMachineKey) : null;
  const saved = args.away && args.restingSnapshot ? await args.restingSnapshot().catch(() => null) : null;
  const bots = kind == null || kind === "bot" ? botMentionRows(args.excludeSessionId) : [];
  const additive = (kind == null || kind === "chat") && args.otherMachines?.length
    ? crossMachineMentionRows(args.otherMachines, args.excludeSessionId)
    : [];
  if (saved) {
    const rows = cloudMentionSnapshotRows(saved, { query, excludeSessionId: args.excludeSessionId, machines: accountRead ? await accountRead : [] });
    return bots.length || additive.some((list) => list.length > 0)
      ? mergeMentionRows(rows, [bots], query, additive)
      : rows;
  }
  const fromMachineRaw = args.away ? [] : await args.machineRows();
  const fromMachine = fromMachineRaw.filter(
    (row) => row.kind !== "machine" || (!isAdeCloudComputer({ machineKey: row.id, hostname: row.title }) && !isFallbackCloudMentionHost(row.title)),
  );
  const accountMachines = accountRead && !fromMachine.some((row) => row.kind === "machine") ? await accountRead : [];
  const windowRows = args.away
    ? [...restingMachineMentionRows(args.away, args.excludeSessionId), accountMachines, bots]
    : [accountMachines, bots];
  return mergeMentionRows(fromMachine, windowRows, query, additive);
}
