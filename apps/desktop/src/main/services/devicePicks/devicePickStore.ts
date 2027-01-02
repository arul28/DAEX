/**
 * Where a person's device picks are kept, and which one covers a chat
 * (`shared/devicePicks.ts`).
 *
 * Root-first: the conversation the person talks to governs its helpers, so
 * resolution checks chat picks from root down, then lane picks from the root
 * chat's lane down (matching where `save` writes), then project, then
 * everywhere. Only a person writes: every save comes from a card answer, the
 * Change panel or the person's own message, never from an agent's call.
 */
import type { ApplePlanPrefSlot, ApplePlanWriterKind } from "../../../shared/applePlan";
import {
  DEVICE_PLACE_HERE,
  machinePlace,
  placeMachineKey,
  sameDevicePlace,
  normalizeDevicePlace,
  readDevicePick,
  type DevicePick,
  type DevicePickKind,
  type DevicePickScope,
  type ResolvedDevicePick,
} from "../../../shared/devicePicks";
import type { createApplePlanPrefsStore } from "../apple/applePlanPrefs";

/** `sim_target` is older than the other kinds: a "Use this next time" saved before counts as the iPhone pick. */
const PICK_SLOT: Readonly<Record<DevicePickKind, ApplePlanPrefSlot>> = {
  ios: "sim_target",
  android: "android_target",
  mac: "mac_target",
};

/** A helper of a helper of a helper: far past any real chain, and it ends a broken loop. */
const MAX_CHAIN = 8;

type DevicePickStoreDeps = {
  projectId: string;
  prefs: Pick<ReturnType<typeof createApplePlanPrefsStore>, "getPreferences" | "setPreference" | "clearPreference">;
  /** The project has a database to keep lane and project picks in. */
  hasProjectStore: boolean;
  /** The account-wide picks; null when signed-in settings aren't available. */
  everywhere: { read(kind: DevicePickKind): unknown; write(kind: DevicePickKind, pick: DevicePick | null): void } | null;
  chats: {
    parentOf(chatSessionId: string): string | null;
    laneOf(chatSessionId: string): string | null;
    pickOf(chatSessionId: string, kind: DevicePickKind): DevicePick | null;
    /** False for tracked CLI sessions or remote chats that cannot store a chat-scoped pick here. */
    canSavePick?: (chatSessionId: string) => boolean;
    /** Throws when this brain doesn't hold the chat. */
    savePick(chatSessionId: string, kind: DevicePickKind, pick: DevicePick | null): void;
  };
  /** This computer's account key, so a pick kept past it names it. */
  selfKey: () => string | null;
};

export type DevicePickTarget = { kind: DevicePickKind; chatSessionId: string | null; laneId: string | null };

export function createDevicePickStore(deps: DevicePickStoreDeps) {
  /** The chat, then each chat that started it, up to the one the person talks to. */
  const chainOf = (chatSessionId: string | null): string[] => {
    const chain: string[] = [];
    for (let id = chatSessionId?.trim() || null; id && !chain.includes(id) && chain.length < MAX_CHAIN; id = deps.chats.parentOf(id)) chain.push(id);
    return chain;
  };

  const rootOf = (chatSessionId: string): string => chainOf(chatSessionId).at(-1) ?? chatSessionId;

  /** Root conversation's lane first, down to this chat/lane so helpers follow their parent conversation's lane pick. */
  const lanesOf = (chain: readonly string[], laneId: string | null): string[] => [...new Set(
    [...[...chain].reverse().map((id) => deps.chats.laneOf(id)), laneId?.trim() || null].filter((id): id is string => Boolean(id)),
  )];

  /** The pick as this computer reads it; one that names nothing it knows is no pick. */
  const asRead = (pick: DevicePick | null, scope: DevicePickScope): ResolvedDevicePick | null => {
    const place = pick ? normalizeDevicePlace(pick.place, deps.selfKey()) : null;
    return pick && place ? { ...pick, place, scope } : null;
  };

  const saved = (laneId: string | null, kind: DevicePickKind): DevicePick | null => {
    const prefs = deps.prefs.getPreferences({ projectId: deps.projectId, laneId });
    const entry = (laneId ? prefs.laneDefaults : prefs.projectDefaults)[PICK_SLOT[kind]];
    return entry ? { place: entry.value, label: entry.label ?? entry.value, price: entry.price ?? null, at: entry.updatedAt } : null;
  };

  const resolve = ({ kind, chatSessionId, laneId }: DevicePickTarget): ResolvedDevicePick | null => {
    const chain = chainOf(chatSessionId);
    for (const id of [...chain].reverse()) {
      const pick = asRead(deps.chats.pickOf(id, kind), "chat");
      if (pick) return pick;
    }
    if (deps.hasProjectStore) {
      for (const lane of lanesOf(chain, laneId)) {
        const pick = asRead(saved(lane, kind), "lane");
        if (pick) return pick;
      }
      const pick = asRead(saved(null, kind), "project");
      if (pick) return pick;
    }
    return asRead(readDevicePick(deps.everywhere?.read(kind)), "everywhere");
  };

  /** The scopes a pick from this chat can reach, nearest first. */
  const scopesFor = ({ chatSessionId, laneId }: Omit<DevicePickTarget, "kind">): DevicePickScope[] => {
    const chain = chainOf(chatSessionId);
    const root = chain.at(-1) ?? null;
    const canSaveChat = Boolean(root && (deps.chats.canSavePick ? deps.chats.canSavePick(root) : true));
    const lanes = lanesOf(chain, laneId);
    return [
      ...(canSaveChat ? ["chat" as const] : []),
      ...(deps.hasProjectStore && lanes.length ? ["lane" as const] : []),
      ...(deps.hasProjectStore ? ["project" as const] : []),
      ...(deps.everywhere ? ["everywhere" as const] : []),
    ];
  };

  /**
   * Saves the person's pick at `scope`, and drops the nearer ones that would
   * hide it from this chat. The pick lives on the chat the person talks to,
   * so its helpers all follow it. Answers where it was really kept.
   */
  const save = (
    target: DevicePickTarget,
    pick: Omit<DevicePick, "at">,
    scope: DevicePickScope,
    writer: ApplePlanWriterKind,
    options: { keepChat?: boolean; preservePickAt?: string } = {},
  ): ResolvedDevicePick => {
    const { kind, chatSessionId, laneId } = target;
    const self = deps.selfKey();
    // "Use next time" pins an existing choice to this chat. It is not a new
    // override of load checks for the current computer.
    const at = options.preservePickAt ?? new Date().toISOString();
    // Kept by name of the computer, never "here": the lane or the chat can be read on another one.
    const kept: DevicePick = { ...pick, place: pick.place === DEVICE_PLACE_HERE && self ? machinePlace(self) : pick.place, at };
    const chain = chainOf(chatSessionId);
    const root = chain.at(-1) ?? null;
    const lanes = lanesOf(chain, laneId);
    const lane = lanes[0] ?? null;
    const reach = scopesFor(target);
    if (scope === "chat" && !reach.includes("chat")) {
      throw new Error("This session can’t keep a chat-only pick.");
    }
    const to = reach.includes(scope) ? scope : reach.find((entry) => entry === "project" || entry === "chat") ?? reach[0];
    if (!to) {
      throw new Error("Nowhere to save this pick.");
    }

    if (to === "chat") {
      if (!root) throw new Error("Pick it from a chat.");
      for (const id of chain) if (id !== root && deps.chats.pickOf(id, kind)) deps.chats.savePick(id, kind, null);
      // Only a person answering a device card can add a peer. Never carry
      // these grants into project/account storage, an agent source or Mac control.
      if (writer === "plan-ask-card" && kind !== "mac") {
        const prior = deps.chats.pickOf(root, kind)?.chatPeers ?? [];
        kept.chatPeers = !pick.price && placeMachineKey(pick.place)
          ? [...prior.filter((peer) => !sameDevicePlace(peer.place, pick.place)),
            { place: pick.place, label: pick.label, at }].slice(-32)
          : prior;
      }
      deps.chats.savePick(root, kind, kept);
      return { ...kept, place: pick.place, scope: to };
    }
    const prefs = { projectId: deps.projectId, slot: PICK_SLOT[kind] };
    const value = { value: kept.place, label: kept.label, price: kept.price ?? null };
    if (to === "lane") deps.prefs.setPreference({ ...prefs, laneId: lane, ...value }, { writer });
    if (to === "project") deps.prefs.setPreference({ ...prefs, laneId: null, ...value }, { writer });
    if (to === "everywhere") deps.everywhere!.write(kind, kept);
    if (!options.keepChat) {
      for (const id of chain) if (deps.chats.pickOf(id, kind)) deps.chats.savePick(id, kind, null);
    }
    if (deps.hasProjectStore && to !== "lane") {
      for (const id of lanes) if (saved(id, kind)) deps.prefs.clearPreference({ ...prefs, laneId: id }, { writer });
      if (to === "everywhere" && saved(null, kind)) deps.prefs.clearPreference({ ...prefs, laneId: null }, { writer });
    }
    return { ...kept, place: pick.place, scope: to };
  };

  const approvedPeers = ({ chatSessionId, kind }: DevicePickTarget): ResolvedDevicePick[] => {
    if (!chatSessionId || kind === "mac") return [];
    const root = rootOf(chatSessionId);
    const peers = new Map<string, ResolvedDevicePick>();
    for (const source of ["ios", "android"] as const) {
      const answer = deps.chats.pickOf(root, source);
      for (const peer of answer?.chatPeers ?? []) {
        const key = placeMachineKey(peer.place)?.toLowerCase();
        if (!key || key === deps.selfKey()?.toLowerCase()) continue;
        const earlier = peers.get(key);
        const currentAnswer = source === kind && answer?.at === peer.at && sameDevicePlace(answer.place, peer.place);
        if (!earlier || currentAnswer || (!earlier.currentAnswer && earlier.at < peer.at)) {
          peers.set(key, { ...peer, scope: "chat", currentAnswer });
        }
      }
    }
    return [...peers.values()];
  };

  /** Clears any chat-scoped pick along this chat's chain (leaving lane/project/everywhere picks intact). */
  const clearChat = ({ kind, chatSessionId }: Pick<DevicePickTarget, "kind" | "chatSessionId">): void => {
    const chain = chainOf(chatSessionId);
    for (const id of chain) {
      if (!deps.chats.pickOf(id, kind)) continue;
      if (deps.chats.canSavePick && !deps.chats.canSavePick(id)) continue;
      deps.chats.savePick(id, kind, null);
    }
  };

  return { approvedPeers, clearChat, resolve, save, scopesFor, rootOf, selfKey: deps.selfKey };
}

export type DevicePickStore = ReturnType<typeof createDevicePickStore>;
