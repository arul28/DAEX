/* ──────────────────────────────────────────────────────────────────────────
   DEVICES AND WHERE THEY COME FROM.

   A device is something an agent drives and watches: an iPhone simulator, an
   Android emulator, a screen (Mac, Windows or Linux Desktop), an app under
   App Control. Its source is where it runs: here (this machine), another
   machine on the account, or ADE Cloud (a cloud iPhone, reserved: none is on
   any account yet). A device id is `<kind>@<source>`: `ios@here`,
   `android@Windows PC`, `screen@build-box`, later `ios@cloud`.

   `ade devices` lists ids, `ade devices use <id>` keeps a chat's choice per
   kind (in the chat's own persisted state, see agentChatService), and the
   device commands follow that choice the way `--machine` does.
   See docs/features/sync-and-multi-device/devices-and-machines.md.
   ────────────────────────────────────────────────────────────────────────── */

import { remoteMachineHostPlatform } from "../machineIdentity";
import { BRAND } from "../brand";
import { PRODUCT_NAME_PATTERN } from "../brandNames";
import { CLOUD_TIER_IDS, cloudRunnerSizeId, cloudShapeOfSizeId, cloudSizeIdOf, type CloudSizeId } from "../cloudTiers";

export const DEVICE_KINDS = ["ios", "android", "screen", "app"] as const;
export type DeviceKind = (typeof DEVICE_KINDS)[number];

export type DeviceSource =
  | { kind: "here" }
  | { kind: "machine"; machine: string }
  | { kind: "cloud" };

export type DeviceId = { kind: DeviceKind; source: DeviceSource };

/** The `ade` command that drives each kind. */
export const DEVICE_KIND_COMMAND: Readonly<Record<DeviceKind, string>> = {
  ios: "apple",
  android: "android",
  screen: "screen",
  app: "app-control",
};

/** What each kind is called in prose. */
export const DEVICE_KIND_NOUN: Readonly<Record<DeviceKind, string>> = {
  ios: "iPhone simulator",
  android: "Android emulator",
  screen: "screen",
  app: "App Control",
};

/** The source word for this machine, and for ADE Cloud. */
export const DEVICE_SOURCE_HERE = "here";
export const DEVICE_SOURCE_CLOUD = "cloud";

export const ADE_CLOUD_IPHONE_UNAVAILABLE = `${BRAND.CLOUD_NAME} iPhone is not on this account yet.`;

/** What a machine whose ADE predates the cloud iPhone (before 1.2.131) says instead. */
export const ADE_CLOUD_IPHONE_NEEDS_UPDATE = `The ${BRAND.NAME} on this machine is too old for the ${BRAND.CLOUD_NAME} iPhone. Update ${BRAND.NAME} there, then try again.`;

const CLOUD_PHONE_UNSUPPORTED_ANSWER = new RegExp(String.raw`Domain ['"]cloud_phone['"] is unavailable|Action ['"]cloud_phone\.[^'"]+['"] is not (?:callable|exposed)|Action ['"]cloudPhone\.[^'"]+['"] is unavailable on the connected ${PRODUCT_NAME_PATTERN} host|Update ${PRODUCT_NAME_PATTERN} on that computer to see the ${PRODUCT_NAME_PATTERN} Cloud iPhone`, "i");

/**
 * The brain has no `cloud_phone` domain: an ADE from before the cloud iPhone.
 * Every newer brain registers the domain, so this answer never means the
 * account lacks access.
 */
export function isCloudPhoneMissingAnswer(reason: string): boolean {
  // The last two are ADE Web's answers for a host without the cloudPhone commands.
  return CLOUD_PHONE_UNSUPPORTED_ANSWER.test(reason);
}

export function isDeviceKind(value: unknown): value is DeviceKind {
  return typeof value === "string" && (DEVICE_KINDS as readonly string[]).includes(value);
}

/**
 * Whether a machine on this platform can run the kind. The platform is read by
 * {@link remoteMachineHostPlatform} (a Node platform or the account
 * directory's spelling); an unknown one says yes, and the machine answers for
 * itself.
 */
export function deviceKindRunsOnPlatform(kind: DeviceKind, platform: string | null | undefined): boolean {
  if (kind !== "ios") return true;
  const host = remoteMachineHostPlatform(platform);
  return host === null || host === "darwin";
}

export type DeviceIdParse = { ok: true; id: DeviceId } | { ok: false; error: string };

/**
 * `<kind>@<source>`. The kind is one of `ios`, `android`, `screen`, `app`
 * (any case); the source is `here`, `cloud`, or a machine's name or key
 * (everything after the first `@`, so a name may hold one).
 */
export function parseDeviceId(text: string): DeviceIdParse {
  const value = text.trim();
  const at = value.indexOf("@");
  const usage = `A device id is <kind>@<source>: ${DEVICE_KINDS.join(", ")} @ here, a machine's name, or cloud (e.g. "ios@MacBook Pro").`;
  if (at <= 0) return { ok: false, error: `"${value}" is not a device id. ${usage}` };
  const kind = value.slice(0, at).trim().toLowerCase();
  const source = value.slice(at + 1).trim();
  if (!isDeviceKind(kind)) return { ok: false, error: `"${kind}" is not a device kind. ${usage}` };
  if (!source) return { ok: false, error: `"${value}" names no source. ${usage}` };
  const word = source.toLowerCase();
  if (word === DEVICE_SOURCE_HERE) return { ok: true, id: { kind, source: { kind: "here" } } };
  if (word === DEVICE_SOURCE_CLOUD) return { ok: true, id: { kind, source: { kind: "cloud" } } };
  return { ok: true, id: { kind, source: { kind: "machine", machine: source } } };
}

/**
 * How a device id names a machine: its name, or its key when the name is a
 * source word (`here`, `cloud`), which {@link parseDeviceId} would read as
 * this machine or ADE Cloud.
 */
export function deviceIdMachineSource(machine: { name: string; key: string }): string {
  const word = machine.name.trim().toLowerCase();
  return word === DEVICE_SOURCE_HERE || word === DEVICE_SOURCE_CLOUD ? machine.key : machine.name;
}

export function formatDeviceId(id: DeviceId): string {
  const source = id.source.kind === "machine" ? id.source.machine : id.source.kind === "here" ? DEVICE_SOURCE_HERE : DEVICE_SOURCE_CLOUD;
  return `${id.kind}@${source}`;
}

/** `ade devices` subcommands, by the words that name them. */
const DEVICES_SUBCOMMANDS: Readonly<Record<string, "list" | "use" | "current" | "ask">> = {
  list: "list",
  ls: "list",
  use: "use",
  current: "current",
  ask: "ask",
};

export type DevicesSubcommand = {
  /** The subcommand: `list` when no word names one; null when the first word is not one. */
  sub: "list" | "use" | "current" | "ask" | null;
  /** The first word as typed (lower case), or null. */
  first: string | null;
  /** The words after the subcommand (all of them for a list with no `list` word). */
  rest: string[];
  /** `--kind`'s value, or null. */
  kind: string | null;
  /** `--os`'s value for `@cloud` runner selection (`linux` or `mac`), or null. */
  os: string | null;
  /** `--size`'s value for `@cloud` runner selection (`auto`, `small`, `medium`, `large`, `xlarge`), or null. */
  size: string | null;
  /** `--why`'s text for `ask`, or null. */
  why: string | null;
  /** `--change` on `ask`: the saved pick can't do it. */
  change: boolean;
  /** A person-directed retry on the current personal computer. */
  retry: boolean;
  /** `--recommend`'s place for `ask`, or null: the one the card highlights. */
  recommend: string | null;
  /** Every other flag, as typed. */
  otherFlags: string[];
};

/**
 * The words of `ade devices …` after the command word: the subcommand, its
 * other words and `--kind` / `--os` / `--size`. The CLI and ADE MCP's command
 * check both read it, so they never disagree on what a call does.
 */
export function devicesSubcommand(args: readonly string[]): DevicesSubcommand {
  const words: string[] = [];
  const otherFlags: string[] = [];
  let kind: string | null = null;
  let os: string | null = null;
  let size: string | null = null;
  let why: string | null = null;
  let recommend: string | null = null;
  let change = false;
  let retry = false;
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    if (token === "--retry") {
      retry = true;
    } else if (token === "--change") {
      change = true;
    } else if (token === "--why") {
      why = args[index + 1] ?? "";
      index += 1;
    } else if (token.startsWith("--why=")) {
      why = token.slice("--why=".length);
    } else if (token === "--recommend") {
      recommend = args[index + 1] ?? "";
      index += 1;
    } else if (token.startsWith("--recommend=")) {
      recommend = token.slice("--recommend=".length);
    } else if (token === "--kind") {
      kind = args[index + 1] ?? "";
      index += 1;
    } else if (token.startsWith("--kind=")) {
      kind = token.slice("--kind=".length);
    } else if (token === "--os") {
      const next = args[index + 1];
      if (next !== undefined && !next.startsWith("-")) {
        os = next;
        index += 1;
      } else {
        os = "";
      }
    } else if (token.startsWith("--os=")) {
      os = token.slice("--os=".length);
    } else if (token === "--size") {
      const next = args[index + 1];
      if (next !== undefined && !next.startsWith("-")) {
        size = next;
        index += 1;
      } else {
        size = "";
      }
    } else if (token.startsWith("--size=")) {
      size = token.slice("--size=".length);
    } else if (token.startsWith("-")) {
      otherFlags.push(token);
    } else {
      words.push(token);
    }
  }
  const first = words[0]?.toLowerCase() ?? null;
  if (first === null) return { sub: "list", first, rest: [], kind, os, size, why, change, retry, recommend, otherFlags };
  const sub = Object.hasOwn(DEVICES_SUBCOMMANDS, first) ? DEVICES_SUBCOMMANDS[first]! : null;
  return { sub, first, rest: words.slice(1), kind, os, size, why, change, retry, recommend, otherFlags };
}

export type CloudDeviceRunnerOs = "linux" | "mac";
export type CloudDeviceRunnerSize = CloudSizeId;

export type CloudRunnerSpecResult =
  | { ok: true; kind: "iphone" }
  | { ok: true; kind: "runner"; os: CloudDeviceRunnerOs; size: CloudDeviceRunnerSize | null }
  | { ok: false; error: string };

/**
 * Normalizes and validates one `<kind>@cloud [--os ...] [--size ...]` selection.
 * Shared across `daex devices use`, `--machine cloud`, and `@DAEX Cloud` mention
 * hints so every surface agrees on valid OS/size combinations.
 */
export function cloudRunnerSpecFor(
  kind: DeviceKind,
  rawOs: string | null | undefined,
  rawSize: string | null | undefined,
): CloudRunnerSpecResult {
  if (rawOs !== null && rawOs !== undefined && !rawOs.trim()) {
    return { ok: false, error: "--os takes linux or mac." };
  }
  const osNorm = rawOs?.trim().toLowerCase() || null;
  if (osNorm && osNorm !== "linux" && osNorm !== "mac") {
    return { ok: false, error: "--os takes linux or mac." };
  }
  if (rawSize !== null && rawSize !== undefined && !rawSize.trim()) {
    return { ok: false, error: `--size takes ${CLOUD_TIER_IDS.join(", ")}, or a Linux shape id.` };
  }
  const sizeRaw = rawSize?.trim().toLowerCase() || null;
  let explicitSize: CloudDeviceRunnerSize | null = null;
  if (sizeRaw && sizeRaw !== "auto") {
    explicitSize = cloudRunnerSizeId(sizeRaw);
    if (!explicitSize) {
      return { ok: false, error: `--size takes ${CLOUD_TIER_IDS.join(", ")}, or a Linux shape id.` };
    }
  }

  if (kind === "ios") {
    if (osNorm === "linux") {
      return { ok: false, error: `ios@cloud runs on the ${BRAND.CLOUD_NAME} iPhone or a ${BRAND.CLOUD_NAME} Mac (--os mac), not Linux.` };
    }
    if (osNorm === "mac") {
      if (explicitSize) {
        return { ok: false, error: `A ${BRAND.CLOUD_NAME} Mac has one size: leave out --size.` };
      }
      return { ok: true, kind: "runner", os: "mac", size: null };
    }
    if (explicitSize) {
      return { ok: false, error: `The ${BRAND.CLOUD_NAME} iPhone has one spec: leave out --size (or add --os mac for a ${BRAND.CLOUD_NAME} Mac).` };
    }
    return { ok: true, kind: "iphone" };
  }

  if (kind === "android") {
    if (osNorm === "mac") {
      return { ok: false, error: "android@cloud requires a Full Linux computer." };
    }
    if (explicitSize && cloudShapeOfSizeId(explicitSize).type !== "vm") {
      return { ok: false, error: "android@cloud needs a full Linux computer (--size large or xlarge; KVM isn't on Small or Medium)." };
    }
    return { ok: true, kind: "runner", os: "linux", size: explicitSize ?? "large" };
  }

  // `app` and `screen` support Linux (any tier) and Mac (fixed spec).
  const os: CloudDeviceRunnerOs = osNorm === "mac" ? "mac" : "linux";
  if (os === "mac") {
    if (explicitSize) {
      return { ok: false, error: `A ${BRAND.CLOUD_NAME} Mac has one size: leave out --size.` };
    }
    return { ok: true, kind: "runner", os: "mac", size: null };
  }
  return { ok: true, kind: "runner", os: "linux", size: explicitSize };
}

/**
 * A chat's chosen source for one kind, as its brain keeps it: another machine
 * (its key routes; its name is what the chat is shown), or DAEX Cloud
 * (`ios@cloud` for Cloud iPhone, or a borrowed cloud runner with optional
 * `os` and `size` for `app@cloud`, `screen@cloud`, `android@cloud`, and
 * `ios@cloud --os mac`). `here` is no entry.
 */
export type ChatDeviceSourceChoice =
  | {
    kind: "machine";
    machineKey: string;
    machineName: string;
    chosenAt: string;
  }
  | {
    kind: "cloud";
    os?: CloudDeviceRunnerOs;
    size?: CloudDeviceRunnerSize;
    chosenAt: string;
  };

export type ChatDeviceSources = Partial<Record<DeviceKind, ChatDeviceSourceChoice>>;

/** `chat.getDeviceSources` / `chat.setDeviceSource` answer. */
export type ChatDeviceSourcesResult = {
  sessionId: string;
  sources: ChatDeviceSources;
};

export type ChatSetDeviceSourceArgs = {
  sessionId: string;
  kind: DeviceKind;
  /** Recheck an existing personal route after a refusal. Never changes the source. */
  retry?: boolean;
  /** `here` clears the kind's choice; `cloud` targets DAEX Cloud (Cloud iPhone or a borrowed runner). */
  source:
    | { kind: "here" }
    | { kind: "machine"; machineKey: string; machineName: string }
    | { kind: "cloud"; os?: CloudDeviceRunnerOs; size?: CloudDeviceRunnerSize };
};

/** A stored record read back: unknown kinds and malformed entries are dropped. */
export function normalizeChatDeviceSources(value: unknown): ChatDeviceSources | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const out: ChatDeviceSources = {};
  for (const [kind, entry] of Object.entries(value as Record<string, unknown>)) {
    if (!isDeviceKind(kind) || !entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    if (record.kind === "cloud") {
      const os = record.os === "linux" || record.os === "mac" ? record.os : undefined;
      const size = os === "mac" ? null : cloudSizeIdOf(record.size);
      out[kind] = {
        kind: "cloud",
        ...(os ? { os } : {}),
        ...(size ? { size } : {}),
        chosenAt: typeof record.chosenAt === "string" ? record.chosenAt : new Date(0).toISOString(),
      };
      continue;
    }
    const machineKey = typeof record.machineKey === "string" ? record.machineKey.trim() : "";
    const machineName = typeof record.machineName === "string" ? record.machineName.trim() : "";
    if (record.kind !== "machine" || !machineKey) continue;
    out[kind] = {
      kind: "machine",
      machineKey,
      machineName: machineName || machineKey,
      chosenAt: typeof record.chosenAt === "string" ? record.chosenAt : new Date(0).toISOString(),
    };
  }
  return Object.keys(out).length ? out : undefined;
}
