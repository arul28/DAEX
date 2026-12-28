/* ──────────────────────────────────────────────────────────────────────────
   WHERE DEVICE WORK RUNS: the person's pick.

   One pick per kind of work (iPhone, Android, Mac apps), made only by a
   person: on the "Where should iPhone work run?" card, on the small line's
   Change panel, or typed in the chat while the card is open. A pick is kept
   for a chat, a lane, a project or everywhere; the nearest one wins, and a
   helper follows the chat that started it. The brain holds every agent to it
   (`services/devicePicks`).

   Zero Node or Electron imports: main, renderer, shared and `ade-cli` read
   the same rules.
   ────────────────────────────────────────────────────────────────────────── */

import { BRAND } from "./brand";

export const DEVICE_PICK_KINDS = ["ios", "android", "mac"] as const;
export type DevicePickKind = (typeof DEVICE_PICK_KINDS)[number];

/** The account setting that keeps a kind's "Everywhere" pick. Only a person writes it. */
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

/** Testing a Mac app is usually a one-off, so its pick stays in the chat unless the person says more. */
export function defaultDevicePickScope(kind: DevicePickKind, hasLane: boolean): DevicePickScope {
  if (kind === "mac") return "chat";
  return hasLane ? "lane" : "project";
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
  /** ISO time of the pick. */
  at: string;
};

export type ResolvedDevicePick = DevicePick & { scope: DevicePickScope };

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
    if (pick) out[kind] = pick;
  }
  return Object.keys(out).length ? out : undefined;
}

/** A person's No or briefly closed card, kept with the chat across restarts. */
export type DevicePickHold = {
  state: "no" | "closed";
  /** Epoch ms when a closed hold expires; null for No (until a new choice or retry). */
  until: number | null;
  /** Explicitly asked to see a new card. Older saved choices stay suspended. */
  reopen?: true;
  /** Only the identities a person can name again. No price or recommendation. */
  choices?: { place: DevicePlaceId; label: string; paid: boolean }[];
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
  const choices = raw.state === "no" && Array.isArray(raw.choices) ? raw.choices.flatMap((choice: unknown) => {
    if (!choice || typeof choice !== "object") return [];
    const { place, label, paid } = choice as Record<string, unknown>;
    const id = typeof place === "string" ? normalizeDevicePlace(place, null) : null;
    if (!id || id === DEVICE_PLACE_HERE || typeof label !== "string" || !label.trim() || typeof paid !== "boolean") return [];
    return [{ place: id, label: label.trim(), paid }];
  }) : [];
  return { state: raw.state, until, ...(raw.state === "no" && raw.reopen === true ? { reopen: true } : {}), ...(choices.length ? { choices } : {}) };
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

/* ───────────────────────── Typed answers ───────────────────────── */

export type TypedPickOption = { id: string; label: string; recommended?: boolean; unavailable?: string; machineKey?: string; paid?: boolean };
type TypedPickAnswer = { optionId: string; scope: DevicePickScope | null };

const plain = (text: string): string => text.trim().toLowerCase().replace(/[’']/g, "");
const words = (text: string): string[] => plain(text).split(/[^a-z0-9]+/).filter(Boolean);

/** Edit distance up to `max`; two swapped letters are one edit. Past `max` the exact value doesn't matter. */
function within(a: string, b: string, max: number): boolean {
  if (Math.abs(a.length - b.length) > max) return false;
  const rows = [Array.from({ length: b.length + 1 }, (_, i) => i)];
  for (let i = 1; i <= a.length; i += 1) {
    const row = [i];
    for (let j = 1; j <= b.length; j += 1) {
      const same = a[i - 1] === b[j - 1] ? 0 : 1;
      let best = Math.min(rows[i - 1]![j]! + 1, row[j - 1]! + 1, rows[i - 1]![j - 1]! + same);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) best = Math.min(best, rows[i - 2]![j - 2]! + 1);
      row.push(best);
    }
    rows.push(row);
  }
  return rows[a.length]![b.length]! <= max;
}

const sameWord = (typed: string, name: string): boolean =>
  typed === name || (name.length >= 5 && typed.length >= 4 && within(typed, name, name.length >= 8 ? 2 : 1));

const wordSet = (list: string): ReadonlySet<string> => new Set(list.split(/\s+/).filter(Boolean));

/** Words every place shares, or that only say what the work is: they never tell two places apart. */
const PLAIN_WORDS = wordSet(`the my your our a an on in use run it this that ade ${BRAND.NAME.toLowerCase()}`);
/**
 * Everything else a message may say and still be only an answer about where
 * the work runs. One word past these and the place's own name, and the message
 * is about something else ("fix the phone input").
 */
const ANSWER_WORDS = wordSet(`
  yes yea yeah yep yup ya sure ok okay k fine good great sounds thanks thx ty please pls plz bro man dude
  i id ill im you u can could should would will want wanna need like said told approve approved go going ahead lets let us do does be is
  use using run running switch move put pick choose take keep stay stick start launch open build builds building test tests testing work works
  to at with for from of and then so just only now here time once one again always forward onwards on everything all any anything it them me
  chat lane project projects repo everywhere next cost costs credit credits spend spending price paid
  ios iphone iphones android app apps sim sims simulator simulators emulator emulators instead`);
/** Never read as a typo of one of the words above. */
const isAnswerWord = (word: string): boolean =>
  PLAIN_WORDS.has(word) || ANSWER_WORDS.has(word) || /^\d+$/.test(word)
  || [...ANSWER_WORDS].some((known) => (known.length >= 5
    ? word.length >= 5 && within(word, known, 1)
    // "jsut", "teh": a short word counts only with two letters swapped.
    : word.length === known.length && word !== known && [...word].sort().join("") === [...known].sort().join("") && within(word, known, 1)));

const YES = /^(?:yes|yea|yeah|yep|yup|ya|sure|ok|okay|k|go|go ahead|go for it|do it|sounds good|approved?|i approved? it|fine|please do|lets go)\b/;
/** "ok" and "sure" answer anything; a price needs a yes that can't be small talk. */
const YES_TO_A_PRICE = /^(?:yes|yea|yeah|yep|yup|ya|go|do it|approved?|i approved? it|please do|lets go)\b/;
const NEGATIVE = /\b(?:no|not|dont|do not|never|stop|cancel|instead of|without|nope|nah|wait|cant|cannot|isnt|wont|skip|ignore|later|hold|leave|maybe|unless|except|avoid|off)\b/;
/** Conditional or withheld-approval phrasing never counts as an unconditional pick or paid spend confirmation. */
const CONDITIONAL_OR_HOLD = /\b(?:if|provided|assuming|depending|pending|ask me|check with me|confirm|before you|for my approval|my approval|without my)\b/;

const HERE_WORDS = [["here"], ["locally"]];
/** The words that also name a place, by what kind of place it is. */
function placeWords(id: string): string[][] {
  if (id === DEVICE_PLACE_CLOUD_IPHONE) return [["cloud", "iphone"], ["cloud", "phone"], ["cloud", "sim"], ["cloud", "sims"], ["cloud", "simulator"], ["daex", "sim"], ["daex", "sims"], ["daex", "simulator"], ["daex", "iphone"], ["daex", "cloud"], ["cloud"]];
  if (id === DEVICE_PLACE_CLOUD_MAC) return [["cloud", "mac"], ["daex", "mac"], ["daex", "cloud"], ["cloud"]];
  if (id === DEVICE_PLACE_CLOUD_LINUX) return [["cloud", "computer"], ["cloud", "android"], ["cloud", "emulator"], ["daex", "cloud"], ["cloud"]];
  if (id === DEVICE_PLACE_HERE || id === "local-mac") return [...HERE_WORDS, ["this", "computer"], ["this", "mac"], ["this", "pc"]];
  if (id === DEVICE_PLACE_EXPO_GO) return [["expo", "go"], ["my", "phone"], ["my", "iphone"]];
  return [];
}

function typedScope(text: string): DevicePickScope | null {
  if (/\b(?:just (?:this )?once|only (?:this )?once|this (?:one )?time|for now|(?:in|for) this chat)\b/.test(text)) return "chat";
  if (/\b(?:(?:in|for) this lane)\b/.test(text)) return "lane";
  if (/\b(?:(?:in|for) this (?:project|repo))\b/.test(text)) return "project";
  if (/\b(?:everywhere|all (?:my )?projects)\b/.test(text)) return "everywhere";
  return null;
}

/** "use …", "switch to …": what an order to run the work somewhere starts with. */
const ORDERS = ["use", "using", "switch to", "move to", "move it to", "go with", "stick with", "stay on", "pick", "choose", "run on", "run it on", "do it on", "build on", "build it on", "test on", "test it on", "put it on"]
  .map((order) => order.split(" "));
const ORDERS_HERE = ["run", "run it", "do it", "keep it", "build it", "test it", "stay"].map((order) => order.split(" "));
/** What may stand before the order. "I use my Mac Studio" tells, it doesn't ask. */
const BEFORE_ORDER = wordSet("yes yea yeah yep yup ok okay sure please pls plz just then lets so bro and also you u can should go ahead want wanna to said told actually");
const AFTER_PLACE = wordSet("please pls plz and then instead now bro always from going everywhere because so everytime");
const AFTER_FOR = wordSet("this that now it everything all iphone ios android builds tests testing mac");

const ANY_COMPUTER = wordSet("mac pc computer laptop desktop");
/** The words of a place's name that tell it apart. "This Mac" has none, so all of it has to be said. */
function nameWords(label: string): string[] {
  const all = words(label);
  const own = all.filter((word) => !PLAIN_WORDS.has(word));
  return own.every((word) => ANY_COMPUTER.has(word)) ? all : own;
}

/** The clause orders the work to this place in so many words: "use my Mac Studio and fix the header". */
function ordersPlace(clause: readonly string[], option: TypedPickOption): boolean {
  const name = nameWords(option.label);
  // "Arul's Mac Studio" is also "my Mac Studio"; a place that costs credits is said in full.
  const short = option.paid ? [] : name.map((_, at) => name.slice(at));
  const label = words(option.label);
  const phrases = [label, name, ...short, ...placeWords(option.id)].filter((phrase) => phrase.length > 1);
  const startsAt = (at: number, phrase: readonly string[]) => phrase.every((word, i) => clause[at + i] !== undefined && sameWord(clause[at + i]!, word));
  const endsWell = (at: number) => at >= clause.length || AFTER_PLACE.has(clause[at]!)
    || (clause[at] === "for" && (AFTER_FOR.has(clause[at + 1] ?? "") || (clause[at + 1] === "the" && AFTER_FOR.has(clause[at + 2] ?? ""))))
    || (clause[at] === "in" && clause[at + 1] === "this");
  for (let at = 0; at < clause.length; at += 1) {
    if (at > 0 && !BEFORE_ORDER.has(clause[at - 1]!)) return false;
    for (const order of ORDERS) {
      if (!startsAt(at, order)) continue;
      let place = at + order.length;
      while (["the", "my", "your", "our", "a"].includes(clause[place] ?? "")) place += 1;
      // A single-word machine name such as MacBook must match exactly.
      if (!option.paid && option.machineKey && label.length === 1 && clause[place] === label[0] && endsWell(place + 1)) return true;
      if (phrases.some((phrase) => startsAt(place, phrase) && endsWell(place + phrase.length))) return true;
    }
    if (placeWords(option.id).includes(HERE_WORDS[0]!)
      && ORDERS_HERE.some((order) => startsAt(at, order) && HERE_WORDS.some(([word]) => clause[at + order.length] === word) && endsWell(at + order.length + 1))) return true;
  }
  return false;
}

// A quoted task object after an order is not a quoted instruction. Only
// disregard a short trailing object for free, explicitly named choices.
function withoutQuotedTask(message: string): string {
  return message.replace(/\s+and (?:then )?(?:fix|edit|update|rename|check|change|inspect) (?:the )?(?:"[\w .-]+"|“[\w .-]+”|`[\w .-]+`|'[\w .-]+')[.!]*\s*$/i,
    (task) => /\b(?:use|run|switch|choose|pick|test|mac|cloud|iphone|device|credits?|instead|or|and)\b/i.test(task.replace(/^\s+and\s+/i, ""))
      || NEGATIVE.test(plain(task)) || CONDITIONAL_OR_HOLD.test(plain(task)) ? task : "");
}

/** Limit fresh inventory reads after a No to plausible new orders. The
 * returned places must still pass the full, unambiguous name check. */
export function mayNameNewDevice(message: string): boolean {
  if (message.length > 2_000 || /[?？]/.test(message)) return false;
  const command = withoutQuotedTask(message);
  const text = plain(command);
  if (NEGATIVE.test(text) || CONDITIONAL_OR_HOLD.test(text)) return false;
  if (readTypedMachineOrder(command)) return true;
  // A new computer can have any name. Require an order outside the quotes,
  // then let readTypedDevicePick verify the actual label against the fleet.
  const request = text.replace(/^(?:(?:ok|okay|please|yes|lets|actually)[, ]+)+/, "");
  return ORDERS.some((order) => request.startsWith(order.join(" ") + " "))
    || ORDERS_HERE.some((order) => HERE_WORDS.some(([where]) => request.startsWith(order.join(" ") + " " + where)));
}

/**
 * The open card's answer in the person's own message, or null when the
 * message doesn't clearly give one. The chat goes on while the card is open,
 * so most messages are about something else. One counts only when it orders
 * the work to a place ("use my Mac Studio and fix the header"), or when it
 * says nothing but where ("mac studio pls", "yes go"). A question, a "no" or
 * words that fit two places never count, and a place that costs credits needs
 * its own name or a yes that can't be small talk.
 */
export function readTypedDevicePick(
  message: string, options: readonly TypedPickOption[], { requireName = false } = {},
): TypedPickAnswer | null {
  if (message.length > 2_000) return null;
  const command = withoutQuotedTask(message);
  const answer = readDeviceOrder(command, options, requireName || command !== message);
  if (command !== message && options.some((option) => option.id === answer?.optionId && option.paid)) return null;
  return answer;
}

function readDeviceOrder(message: string, options: readonly TypedPickOption[], requireName: boolean): TypedPickAnswer | null {
  const usable = options.filter((option) => !option.unavailable && option.id !== "check-again");
  // Formatting the name of a free computer is common. Only unwrap the
  // label itself, never a quoted command, price or recommendation.
  const quoted = message.match(/"[^"\n]+"|“[^”\n]+”|‘[^’\n]+’|`[^`\n]+`|(?<!\w)'[^'\n]+'/);
  if (quoted) {
    const name = quoted[0].slice(1, -1);
    const matches = usable.filter((option) => plain(option.label) === plain(name));
    if (matches.length !== 1 || matches[0]!.paid) return null;
    // Keep every destination in contention. Quoting one name must not
    // conceal a conflicting order or authorize a different place.
    const answer = matchDevicePick(message.replace(quoted[0], () => name), usable, requireName);
    return answer?.optionId === matches[0]!.id ? answer : null;
  }
  return matchDevicePick(message, usable, requireName);
}

function matchDevicePick(message: string, usable: readonly TypedPickOption[], requireName: boolean): TypedPickAnswer | null {
  const text = plain(message);
  if (!text || !usable.length || discussesDevicePick(message) || /[?？]/.test(text) || NEGATIVE.test(text) || CONDITIONAL_OR_HOLD.test(text)) return null;
  const scope = typedScope(text);
  // "use my @mac:<key>": the mention names the computer exactly.
  if (/@mac(?:hine)?:/.test(text)) {
    const key = readTypedMachineOrder(message);
    const hit = key ? usable.filter((option) => option.machineKey?.toLowerCase() === key) : [];
    if (hit.length !== 1) return null;
    const parts = text.split(/\b(?:and|but|or)\b|[.,;:!\n]+/).map(words);
    if (usable.some((option) => option !== hit[0]
      && parts.some((part) => ordersPlace(part, option) || ordersPlace(["use", ...part], option)))) return null;
    return { optionId: hit[0]!.id, scope };
  }
  const clauses = text.split(/[.,;:!\n]+/).map(words);
  const ordered = usable.filter((option) => clauses.some((clause) => ordersPlace(clause, option)));
  if (ordered.length === 1) {
    // In "use A for builds and B for tests" the verb applies to both.
    // An implied verb may veto a pick, never grant one.
    const parts = text.split(/\b(?:and|but|or)\b|[.,;:!\n]+/).map(words);
    if (parts.length > 1 && usable.some((option) => option !== ordered[0]
      && parts.some((part) => ordersPlace(part, option) || ordersPlace(["use", ...part], option)))) return null;
  }
  if (ordered.length) return ordered.length === 1 ? { optionId: ordered[0]!.id, scope } : null;
  // Long after a refusal, require an order (above) or an exact label.
  // A partial name or a bare yes cannot replace that refusal.
  if (requireName) {
    const exact = usable.filter((option) => plain(option.label) === text.replace(/[.!]+$/, ""));
    return exact.length === 1 ? { optionId: exact[0]!.id, scope } : null;
  }

  const typed = words(text);
  if (typed.length > 16) return null;
  const has = (word: string) => typed.some((entry) => sameWord(entry, word));
  // "here you go", "here is the log": not a place.
  const here = !/\bhere (?:you|u|is|are|we|it|the|a|go|goes|i)\b/.test(text);
  const scored = usable.map((option) => {
    const name = nameWords(option.label);
    const named = name.filter(has).length;
    // A part of a name counts only when that part isn't everyday words ("work" of "Work Laptop").
    const telling = name.some((word) => has(word) && !ANSWER_WORDS.has(word) && !PLAIN_WORDS.has(word));
    const said = placeWords(option.id).filter((set) => (here || !set.includes("here")) && set.every(has));
    // Every word of the name, or one of the ways people say it, beats a part of a name.
    const score = name.length && named === name.length ? 2 + name.length
      : said.length ? Math.max(...said.map((set) => 1 + set.length / 4)) : telling ? named / name.length : 0;
    const own = new Set([...name, ...said.flat()]);
    return { option, score, only: typed.every((word) => isAnswerWord(word) || [...own].some((entry) => sameWord(word, entry))) };
  }).filter((entry) => entry.score > 0);
  if (scored.length) {
    const [best, second] = scored.filter((entry) => entry.only).sort((a, b) => b.score - a.score);
    const clear = best && (!second || best.score > second.score) && (!best.option.paid || best.score >= 1);
    return clear ? { optionId: best.option.id, scope } : null;
  }
  // A plain yes answers a card that has one highlighted place.
  const picked = usable.filter((option) => option.recommended);
  const yes = picked.length === 1 && typed.length <= 8 && typed.every(isAnswerWord) && (picked[0]!.paid ? YES_TO_A_PRICE : YES).test(text);
  return yes ? { optionId: picked[0]!.id, scope } : null;
}

/** A message that is only a No, while a device card is open. */
export function isTypedNo(message: string): boolean {
  return /^(?:no|nope|nah|no thanks?|no thank you|not now|dont)[\s.!]*$/.test(plain(message));
}

/** Discussion of a prior choice isn't an answer, including when a quoted
 * instruction would be a complete answer on its own. Check before plain()
 * removes apostrophes and the order parser splits the message into clauses. */
function quotesDevicePick(message: string): boolean {
  return /(?:^|\s)>/.test(message)
    || /["“”‘`]|(?:^|\s)'[^'\n]+'/.test(message);
}

function discussesDevicePick(message: string): boolean {
  return quotesDevicePick(message)
    || /\b(?:said|told|says?|declined?|rejected?|refused?|didnt|wasnt|already asked)\b/.test(plain(message));
}

/** Reopening a card is distinct from resuming the work on a saved free computer. */
export function devicePickRetry(message: string, kind: DevicePickKind, elsewhere: boolean): "reopen" | "resume" | null {
  if (message.length > 2_000 || quotesDevicePick(message)) return null;
  const text = plain(message).replace(/^i said no[.!]+\s+/, "");
  if (NEGATIVE.test(text) || CONDITIONAL_OR_HOLD.test(text.replace(/\bask me again\b/g, ""))) return null;
  // Only the final request can override a refusal. Never cut an attribution
  // ("you said, ...") or condition away from the quoted instruction.
  const sentence = text.split(/[.!?？\n]+/).map((part) => part.trim()).filter(Boolean).at(-1) ?? "";
  const request = sentence.replace(/^(?:i (?:declined|refused|rejected)(?: earlier)?|i changed my mind),\s*/, "")
    .replace(/^(?:(?:please|go ahead and|can you|could you|ok|okay|yes|just|lets)[, ]+)+/, "");
  const card = request.match(/^(?:show|open|reopen) (?:me )?(?:the )?(?:(device|iphone|ios|android|mac) )?(picker|card|dialog)(?: again)?(?: please| now)?$/);
  if (card) {
    const device = card[1] === "iphone" ? "ios" : card[1];
    if (device && device !== "device" && device !== kind) return null;
    return device || (!elsewhere && card[2] === "picker") ? "reopen" : null;
  }
  if (elsewhere || discussesDevicePick(sentence)) return null;
  if (/^ask me again(?: please| now)?$/.test(request)) return "reopen";
  return /^(?:try again|retry)(?: please| now)?$/.test(request)
    || /^(?:run|build|test|do) (?:it|them|the tests|the app) (?:now|again)$/.test(request)
    || /^i asked you to run the tests, (?:can|could) you do it now$/.test(request) ? "resume" : null;
}

/**
 * "use my @mac:<key> from now on" with no card open: the one computer the
 * person told the agent to use, or null. A question or a "don't" never counts.
 */
export function readTypedMachineOrder(message: string): string | null {
  message = withoutQuotedTask(message);
  const text = plain(message);
  if (!text.includes("@mac") || discussesDevicePick(message) || /[?？]/.test(text) || NEGATIVE.test(text) || CONDITIONAL_OR_HOLD.test(text)) return null;
  const keys = new Set([...text.matchAll(/@mac(?:hine)?:([0-9a-f]{16,64})/g)].map((match) => match[1]!));
  if (keys.size !== 1) return null;
  return /\b(?:use|switch to|move to|(?:run|build|test|do)(?: \w+){0,4} on)\b(?:\s+\w+){0,3}\s*@mac(?:hine)?:/.test(text) ? [...keys][0]! : null;
}
