/**
 * Where a person's device picks are kept, and which one covers a chat
 * (`shared/devicePicks.ts`).
 *
 * Root-first: the conversation the person talks to governs its helpers, so
 * resolution checks chat picks from root down, then lane picks from the root
 * chat's lane down (matching where `save` writes), then project, then
 * everywhere. Only a person writes: every save comes from a card answer, the
 * Change panel or Settings, never from an agent's call.
 */
import type { ApplePlanPrefSlot, ApplePlanWriterKind } from "../../../shared/applePlan";
import { ACCOUNT_SCOPE_ALL } from "../../../shared/accountSettingsScope";
import type { AccountSettingsWriteOptions } from "../../../shared/types/accountSettings";
import type { DeviceDefaultSetArgs } from "../../../shared/deviceDefaults";
import {
  DEVICE_PLACE_HERE,
  devicePickSettingKey,
  legacyDevicePickSettingKey,
  machinePlace,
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

/** Settings records a preference without starting the recent-approval grace period. */
const NO_APPROVAL = new Date(0).toISOString();

type DefaultScope = DeviceDefaultSetArgs["scope"];

export type DevicePickAccount = {
  accountSettings: {
    get(scope: string, key: string): unknown;
    deletedKeys(scope: string): Array<{ key: string }>;
    set(scope: string, key: string, value: unknown, options?: AccountSettingsWriteOptions): boolean;
    remove(scope: string, key: string, options?: AccountSettingsWriteOptions): boolean;
  } | null;
  accountUserId: () => string | null;
  repoScope: () => string | null;
};

// Project runtimes sharing an account store also share its Everywhere slot.
const pendingDefaults = new WeakMap<object, Map<string, symbol>>();

type DevicePickStoreDeps = DevicePickAccount & {
  projectId: string;
  prefs: Pick<ReturnType<typeof createApplePlanPrefsStore>, "getPreferences" | "setPreference" | "clearPreference">;
  /** The project has a database to keep lane and project picks in. */
  hasProjectStore: boolean;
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
    return entry ? {
      place: entry.value,
      label: entry.label ?? entry.value,
      price: entry.updatedBy === "settings" ? null : entry.price ?? null,
      at: entry.updatedBy === "settings" ? NO_APPROVAL : entry.updatedAt,
    } : null;
  };

  const settings = deps.accountSettings;
  const owner = settings ?? deps;
  const pending = pendingDefaults.get(owner) ?? new Map<string, symbol>();
  pendingDefaults.set(owner, pending);

  const address = (kind: DevicePickKind, scope: DefaultScope) => {
    const userId = deps.accountUserId();
    const accountScope = userId ? (scope === "project" ? deps.repoScope() : ACCOUNT_SCOPE_ALL) : null;
    return { userId, accountScope, scope, kind, key: devicePickSettingKey(kind) };
  };
  type Address = ReturnType<typeof address>;
  const slotId = ({ userId, accountScope, scope, kind }: Address) =>
    JSON.stringify([userId, accountScope, accountScope ? null : deps.projectId, scope, kind]);

  const readDefault = ({ accountScope, scope, key, kind }: Address): DevicePick | null => {
    const row = accountScope ? settings?.get(accountScope, key) : undefined;
    if (row !== undefined) return readDevicePick(row);
    const legacy = scope === "project"
      ? (deps.hasProjectStore ? saved(null, kind) : null)
      : (accountScope ? readDevicePick(settings?.get(accountScope, legacyDevicePickSettingKey(kind))) : null);
    // Consult tombstones only when a legacy pick could reappear after a remote clear.
    if (legacy && accountScope && settings?.deletedKeys(accountScope).some((entry) => entry.key === key)) return null;
    return legacy;
  };

  const defaults = (kind: DevicePickKind) => ({
    project: readDefault(address(kind, "project")),
    everywhere: readDefault(address(kind, "everywhere")),
  });

  const writeDefault = (slot: Address, pick: DevicePick | null, writer: ApplePlanWriterKind, expectedValue?: unknown) => {
    const { accountScope, userId, scope, key, kind } = slot;
    pending.delete(slotId(slot));
    if (accountScope && userId) {
      if (!settings) throw new Error("Account settings are unavailable.");
      if (pick?.place === DEVICE_PLACE_HERE) throw new Error("This computer has no account key yet.");
      const options = { expectedAccountUserId: userId, expectedValue };
      const ok = pick ? settings.set(accountScope, key, pick, options) : settings.remove(accountScope, key, options);
      if (!ok) throw new Error("Couldn’t save the device pick to your account.");
      return;
    }
    if (scope === "everywhere") throw new Error("Account settings are unavailable.");
    if (!deps.hasProjectStore) throw new Error("Project settings are unavailable.");
    const pref = { projectId: deps.projectId, laneId: null, slot: PICK_SLOT[kind] };
    if (pick) deps.prefs.setPreference({ ...pref, value: pick.place, label: pick.label, price: pick.price }, { writer });
    else deps.prefs.clearPreference(pref, { writer });
  };

  /** Capture the owner before discovery. A later Settings edit or card answer wins. */
  const setDefault = async (
    kind: DevicePickKind, scope: DefaultScope,
    prepare: () => Promise<Pick<DevicePick, "place" | "label"> | null>,
  ) => {
    const slot = address(kind, scope);
    const id = slotId(slot);
    const before = slot.accountScope ? settings?.get(slot.accountScope, slot.key) ?? null : undefined;
    const token = Symbol();
    pending.set(id, token);
    try {
      const choice = await prepare();
      if (pending.get(id) !== token || slotId(address(kind, scope)) !== id) {
        throw new Error("The account or device choice changed. Refresh Settings and try again.");
      }
      writeDefault(slot, choice && { place: choice.place, label: choice.label, at: NO_APPROVAL }, "settings", before);
    } finally {
      if (pending.get(id) === token) pending.delete(id);
    }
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
    }
    return asRead(readDefault(address(kind, "project")), "project")
      ?? asRead(readDefault(address(kind, "everywhere")), "everywhere");
  };

  /** The scopes a pick from this chat can reach, nearest first. */
  const scopesFor = ({ chatSessionId, laneId }: Omit<DevicePickTarget, "kind">): DevicePickScope[] => {
    const chain = chainOf(chatSessionId);
    const root = chain.at(-1) ?? null;
    const canSaveChat = Boolean(root && (deps.chats.canSavePick ? deps.chats.canSavePick(root) : true));
    const lanes = lanesOf(chain, laneId);
    const signedIn = Boolean(settings && deps.accountUserId());
    return [
      ...(canSaveChat ? ["chat" as const] : []),
      ...(deps.hasProjectStore && lanes.length ? ["lane" as const] : []),
      ...(deps.hasProjectStore || (signedIn && deps.repoScope()) ? ["project" as const] : []),
      ...(signedIn ? ["everywhere" as const] : []),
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
    writer: Exclude<ApplePlanWriterKind, "settings">,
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
    if (scope === "everywhere" && !reach.includes("everywhere")) throw new Error("Account settings are unavailable.");
    const to = reach.includes(scope) ? scope : reach.find((entry) => entry === "project" || entry === "chat") ?? reach[0];
    if (!to) {
      throw new Error("Nowhere to save this pick.");
    }

    if (to === "chat") {
      if (!root) throw new Error("Pick it from a chat.");
      for (const id of chain) if (id !== root && deps.chats.pickOf(id, kind)) deps.chats.savePick(id, kind, null);
      deps.chats.savePick(root, kind, kept);
      return { ...kept, place: pick.place, scope: to };
    }
    const prefs = { projectId: deps.projectId, slot: PICK_SLOT[kind] };
    const value = { value: kept.place, label: kept.label, price: kept.price ?? null };
    if (to === "lane") deps.prefs.setPreference({ ...prefs, laneId: lane, ...value }, { writer });
    if (to === "project") writeDefault(address(kind, "project"), kept, writer);
    if (to === "everywhere") {
      const project = address(kind, "project");
      writeDefault(address(kind, "everywhere"), kept, writer);
      // A card moves this chat to the new choice. Clear the repository slot
      // even if only another checkout has a legacy project preference.
      if (project.accountScope || deps.hasProjectStore) writeDefault(project, null, writer);
    }
    if (!options.keepChat) {
      for (const id of chain) if (deps.chats.pickOf(id, kind)) deps.chats.savePick(id, kind, null);
    }
    if (deps.hasProjectStore && to !== "lane") {
      for (const id of lanes) if (saved(id, kind)) deps.prefs.clearPreference({ ...prefs, laneId: id }, { writer });
    }
    return { ...kept, place: pick.place, scope: to };
  };

  return { resolve, save, defaults, setDefault, scopesFor, rootOf, selfKey: deps.selfKey };
}

export type DevicePickStore = ReturnType<typeof createDevicePickStore>;
