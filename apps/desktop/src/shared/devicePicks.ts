/* ──────────────────────────────────────────────────────────────────────────
   WHERE DEVICE WORK RUNS: the person's pick.

   One pick per kind of work (iPhone, Android, Mac apps), made only by a
   person on the "Where should iPhone work run?" card, the Change panel or
   the device picker. A pick is kept for a chat, a lane, a project or
   everywhere. The nearest one wins, and a helper follows the chat that
   started it. The brain holds every agent to it (`services/devicePicks`).

   Zero Node or Electron imports: main, renderer, shared and `ade-cli` read
   the same rules.
   ────────────────────────────────────────────────────────────────────────── */

import { BRAND } from "./brand";

export const DEVICE_PICK_KINDS = ["ios", "android", "mac"] as const;
export type DevicePickKind = (typeof DEVICE_PICK_KINDS)[number];

export function devicePickSettingKey(kind: DevicePickKind): string {
  return `device-pick:${kind}`;
}

export function isDevicePickKind(value: unknown): value is DevicePickKind {
  return typeof value === "string" && (DEVICE_PICK_KINDS as readonly string[]).includes(value);
}

/** What each kind is called at the start of a sentence: "iPhone work runs on …". */
export const DEVICE_PICK_NOUN: Readonly<Record<DevicePickKind, string>> = {
  ios: "iPhone work",
  android: "Android work",
  mac: "Mac app work",
};

export const DEVICE_PICK_QUESTION: Readonly<Record<DevicePickKind, string>> = {
  ios: "Where should iPhone work run?",
  android: "Where should Android work run?",
  mac: "Where should Mac app work run?",
};

/** Nearest first: a chat's pick wins over its lane's, and so on. */
const DEVICE_PICK_SCOPES = ["chat", "lane", "project", "everywhere"] as const;
export type DevicePickScope = (typeof DEVICE_PICK_SCOPES)[number];

export function isDevicePickScope(value: unknown): value is DevicePickScope {
  return typeof value === "string" && (DEVICE_PICK_SCOPES as readonly string[]).includes(value);
}

export const DEVICE_PICK_SCOPE_LABEL: Readonly<Record<DevicePickScope, string>> = {
  chat: "This chat",
  lane: "This lane",
  project: "This project",
  everywhere: "Everywhere",
};

/** How far a pick reaches as a sentence fragment: "for this lane", "everywhere". */
export const DEVICE_PICK_SCOPE_PHRASE: Readonly<Record<DevicePickScope, string>> = {
  chat: "for this chat",
  lane: "for this lane",
  project: "for this project",
  everywhere: "everywhere",
};

/** How the small line says whose pick it is. */
export const DEVICE_PICK_SCOPE_LINE: Readonly<Record<DevicePickScope, string>> = {
  chat: "your pick for this chat",
  lane: "your pick for this lane",
  project: "your pick for this project",
  everywhere: "your pick everywhere",
};

/** A routine approval belongs to the conversation that asked for it. */
export function defaultDevicePickScope(): DevicePickScope {
  return "chat";
}

/**
 * A place device work can run, the same for every kind:
 * `here` (the computer this chat runs on), `machine:<key>` (another of the
 * person's computers), `cloud-iphone`, `cloud-mac` and `cloud-linux` (this
 * chat's own borrowed cloud computer), and `expo-go-phone`.
 */
export type DevicePlaceId = string;
export const DEVICE_PLACE_HERE = "here";
export const DEVICE_PLACE_CLOUD_IPHONE = "cloud-iphone";
export const DEVICE_PLACE_CLOUD_MAC = "cloud-mac";
export const DEVICE_PLACE_CLOUD_LINUX = "cloud-linux";
export const DEVICE_PLACE_EXPO_GO = "expo-go-phone";

/** The cloud places, as every card and line names them. */
export const CLOUD_PLACE_LABEL: Readonly<Record<string, string>> = {
  [DEVICE_PLACE_CLOUD_IPHONE]: `${BRAND.CLOUD_NAME} iPhone`,
  [DEVICE_PLACE_CLOUD_MAC]: `${BRAND.CLOUD_NAME} Mac`,
  [DEVICE_PLACE_CLOUD_LINUX]: `${BRAND.CLOUD_NAME} computer`,
};

export function machinePlace(machineKey: string): DevicePlaceId {
  return `machine:${machineKey.trim()}`;
}

export function placeMachineKey(place: DevicePlaceId): string | null {
  return place.startsWith("machine:") ? place.slice("machine:".length) || null : null;
}

/**
 * A saved or named place in one spelling. Older picks say `local-mac`,
 * `peer-mac:<key>` or `cloud-mac:<key>` (one lane's cloud Mac, now the chat's
 * own `cloud-mac`); this computer's own key is `here`.
 * A pick saved as `local-mac` with no key names whichever computer saved it,
 * so it reads as `here` only.
 */
export function normalizeDevicePlace(raw: string | null | undefined, selfKey: string | null): DevicePlaceId | null {
  const value = raw?.trim() ?? "";
  if (!value) return null;
  const lower = value.toLowerCase();
  if (["here", "local", "local-mac", "ios@here", "android@here"].includes(lower)) return DEVICE_PLACE_HERE;
  if (["cloud", "ios@cloud", DEVICE_PLACE_CLOUD_IPHONE].includes(lower)) return DEVICE_PLACE_CLOUD_IPHONE;
  if (lower === DEVICE_PLACE_CLOUD_MAC || lower === DEVICE_PLACE_CLOUD_LINUX || lower === DEVICE_PLACE_EXPO_GO) return lower;
  if (lower.startsWith("cloud-mac:")) return DEVICE_PLACE_CLOUD_MAC;
  const key = value.replace(/^(?:peer-mac|machine):/i, "").trim();
  if (!key || key === value) return null;
  return selfKey && key.toLowerCase() === selfKey.toLowerCase() ? DEVICE_PLACE_HERE : machinePlace(key);
}

export function sameDevicePlace(a: DevicePlaceId, b: DevicePlaceId): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/** A person's pick, wherever it is kept. */
export type DevicePick = {
  /** {@link DevicePlaceId}; a pick kept past one computer names it by key, never `here`. */
  place: DevicePlaceId;
  /** The place's name when it was picked ("Mac Studio"). */
  label: string;
  /** What the person agreed to pay (`applePlanPriceKey`), for a paid place. */
  price?: string | null;
  /** Chat card answers permit checks on these personal hosts, without pinning future jobs. */
  chatPeers?: { place: string; label: string; at: string }[];
  /** ISO time of the pick. */
  at: string;
};

export type ResolvedDevicePick = DevicePick & {
  scope: DevicePickScope;
  /** Computed when reading a grant for its original kind. Never persisted. */
  currentAnswer?: boolean;
};

export function readDevicePick(value: unknown): DevicePick | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const place = typeof raw.place === "string" ? raw.place.trim() : "";
  if (!place) return null;
  return {
    place,
    label: typeof raw.label === "string" && raw.label.trim() ? raw.label.trim() : place,
    ...(typeof raw.price === "string" && raw.price.trim() ? { price: raw.price.trim() } : {}),
    at: typeof raw.at === "string" ? raw.at : new Date(0).toISOString(),
  };
}

export type ChatDevicePicks = Partial<Record<DevicePickKind, DevicePick>>;

/** A chat's stored picks read back: unknown kinds and broken entries are dropped. */
export function normalizeChatDevicePicks(value: unknown): ChatDevicePicks | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const out: ChatDevicePicks = {};
  for (const [kind, entry] of Object.entries(value as Record<string, unknown>)) {
    if (!isDevicePickKind(kind)) continue;
    const pick = readDevicePick(entry);
    if (!pick) continue;
    const peers = (entry as DevicePick).chatPeers;
    if (Array.isArray(peers) && kind !== "mac") {
      pick.chatPeers = [];
      for (const item of peers.slice(-32)) {
        const peer = readDevicePick(item);
        if (peer && !peer.price && placeMachineKey(peer.place) && Date.parse(peer.at) > 0) {
          pick.chatPeers.push({ place: peer.place, label: peer.label, at: peer.at });
        }
      }
    }
    out[kind] = pick;
  }
  return Object.keys(out).length ? out : undefined;
}

/** A person's No or briefly closed card, kept with the chat across restarts. */
export type DevicePickHold = {
  state: "no" | "closed";
  /** Epoch ms when a closed hold expires; null for No (until a new choice or retry). */
  until: number | null;
};

export type ChatDevicePickHolds = Partial<Record<DevicePickKind, DevicePickHold>>;

export function readDevicePickHold(value: unknown): DevicePickHold | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (raw.state !== "no" && raw.state !== "closed") return null;
  const until = raw.state === "no"
    ? null
    : typeof raw.until === "number" && Number.isFinite(raw.until)
      ? raw.until
      : null;
  if (raw.state === "closed" && until === null) return null;
  return { state: raw.state, until };
}

/** A chat's stored device-pick holds read back: unknown kinds and broken entries are dropped. */
export function normalizeChatDevicePickHolds(value: unknown): ChatDevicePickHolds | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const out: ChatDevicePickHolds = {};
  for (const [kind, entry] of Object.entries(value as Record<string, unknown>)) {
    if (!isDevicePickKind(kind)) continue;
    const hold = readDevicePickHold(entry);
    if (hold) out[kind] = hold;
  }
  return Object.keys(out).length ? out : undefined;
}

/** The words in a price key ("5 credits/min"), or null when it names no price. */
export function devicePickPriceWords(key: string | null | undefined): string | null {
  return key?.split("|").slice(2).join("|").trim() || null;
}

/** The rate in a price key (`credits|5|5 credits/min`), or null when it names none. */
function priceRate(key: string | null | undefined): number | null {
  const rate = Number(key?.split("|")[1]);
  return key && Number.isFinite(rate) ? rate : null;
}

/**
 * Whether the person's yes still covers this price. A lower price needs no
 * new yes; a higher or unknown one does. `now` null: the place is free.
 */
export function devicePickPriceHolds(agreed: string | null | undefined, now: string | null): boolean {
  if (now === null) return true;
  const was = priceRate(agreed);
  const is = priceRate(now);
  return was !== null && is !== null && is <= was;
}

/* ───────────────────────── What the card carries ───────────────────────── */

/** Added to the plan card's metadata (`ApplePlanCardMetadata.where`); an older app ignores it and draws its own card. */
export type DevicePickCardInfo = {
  kind: DevicePickKind;
  /** The chat that asks: a helper's own id and name when a helper asks. */
  askerChatId?: string;
  askerName?: string;
  /** True when a helper asks, not the chat the card is in. */
  helper?: boolean;
  /** What the agent wants it for, in its words. */
  reason?: string;
  /** Why DAEX asks again ("The price went up"). */
  notice?: string;
  scopes: DevicePickScope[];
  defaultScope: DevicePickScope;
};

export function readDevicePickCardInfo(value: unknown): DevicePickCardInfo | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (!isDevicePickKind(raw.kind)) return null;
  const text = (entry: unknown) => (typeof entry === "string" && entry.trim() ? entry.trim() : null);
  const scopes = Array.isArray(raw.scopes) ? raw.scopes.filter(isDevicePickScope) : [];
  if (!scopes.length) return null;
  const askerChatId = text(raw.askerChatId);
  const askerName = text(raw.askerName);
  const reason = text(raw.reason);
  const notice = text(raw.notice);
  return {
    kind: raw.kind,
    ...(askerChatId ? { askerChatId } : {}),
    ...(askerName ? { askerName } : {}),
    ...(raw.helper === true ? { helper: true } : {}),
    ...(reason ? { reason } : {}),
    ...(notice ? { notice } : {}),
    scopes: [...new Set(scopes)],
    defaultScope: isDevicePickScope(raw.defaultScope) && scopes.includes(raw.defaultScope) ? raw.defaultScope : scopes[0]!,
  };
}

/* ───────────────────────── The small line and its panel ───────────────────────── */

/** `AdeCardPayload.variant` of the small line. An older app shows its `fallbackText`. */
export const DEVICE_PICK_CARD_VARIANT = "device_pick" as const;

/**
 * One current line per kind of work in a chat. Change updates it in place; a
 * pick made anywhere else writes a new line where the person is reading, and
 * the old one becomes a record (`AdeCardDevicePick.past`).
 */
export function devicePickCardId(kind: DevicePickKind, at: number): string {
  return `device_pick:${kind}:${at.toString(36)}`;
}

/** One row of the Change panel. */
export type DevicePickPlace = {
  id: DevicePlaceId;
  label: string;
  subtitle: string;
  costKind: "free" | "credits";
  costBadge: string;
  requiresSpendConsent: boolean;
  /** The exact price a yes to this place covers; it goes back as `confirmedPrice`. */
  price?: string;
  recommended?: boolean;
  unavailable?: string;
  /** What makes an unavailable place ready. */
  setup?: string[];
  machineKey?: string;
  platform?: string;
};

/** `chat.getDevicePick` / `chat.setDevicePick` answer: everything the Change panel shows. */
export type DevicePickPanel = {
  sessionId: string;
  kind: DevicePickKind;
  question: string;
  current: { place: DevicePlaceId; label: string; scope: DevicePickScope | null } | null;
  places: DevicePickPlace[];
  scopes: DevicePickScope[];
  defaultScope: DevicePickScope;
};

export type DevicePickSetArgs = {
  sessionId: string;
  kind: DevicePickKind;
  place: DevicePlaceId;
  scope: DevicePickScope;
  /** `now`: this chat moves at once and its agent is told. `next`: this chat stays where it is, and what starts next follows the new pick. */
  when: "now" | "next";
  /** The price the person saw and pressed on (`DevicePickPlace.price`). A higher one now is not covered by it. */
  confirmedPrice?: string;
};

/** `chat.askDevicePick` (`daex devices ask`): an agent asks where one kind of work runs. */
export type DevicePickAskArgs = {
  sessionId: string;
  kind: DevicePickKind;
  /** The saved pick can't do this: ask for another one. Needs `why`. */
  change?: boolean;
  why?: string | null;
  /** The place the agent recommends, by name ("MacBook"), `here` or `cloud`: the card highlights it. The person still picks. */
  recommend?: string | null;
};
/** `waiting`: the card is open. `closed`: it was closed with no answer, or there is nothing to pick from. */
export type DevicePickAskResult = {
  state: "picked" | "waiting" | "no" | "closed";
  message: string;
  pick?: { place: DevicePlaceId; label: string; scope: DevicePickScope };
};
