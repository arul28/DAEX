import { parseConnectionChange, type ConnectionSelection, type ConnectionTarget } from "./connectionPreferences";
import { encodeConnectionRoute, validConnectionModel } from "./connectionRoute";
import { decodeOpenCodeRegistryId, encodeOpenCodeRegistryId } from "./opencodeProviders";
import { nativeKeyProvider } from "./types/apiCredentials";

export type MentionConnection = ConnectionTarget & ConnectionSelection & { modelId: string };
export type MentionModelRefReason = "other-machine" | "not-signed-in";

/** Non-secret machine snapshot carried by an unbound cross-machine model chip. */
export type MentionModelRefMachine = {
  /** Account machineKey (or DAEX_CLOUD_WHERE_KEY for DAEX Cloud), when known. */
  machineKey?: string;
  /** Display name (e.g. "MacBook Pro", "DAEX Cloud"). */
  name: string;
  /** Online/offline snapshot at mention time (never wakes offline machines). */
  online: boolean;
};

/**
 * Unbound model reference for a model not directly launchable on this computer
 * (either authed on other connected DAEX machine(s) or not signed in yet).
 * Carries no account id, key id, or keyVersion and can never forge local billing.
 */
export type MentionModelRef = {
  reason: MentionModelRefReason;
  /** Harness / chat provider id (e.g. "claude", "codex", "cursor", "opencode"). */
  harness: string;
  /** Exact underlying model id (e.g. "anthropic/claude-opus-5"). */
  modelId: string;
  /** Connected machines that have this model; empty for "not-signed-in". */
  machines?: MentionModelRefMachine[];
};

const prefix = "pick.v1.";
const refPrefix = "pick.ref.v1.";
const suffix = ".end"; // A final '-' in base64url would be parsed as trailing prose.
const MAX_MENTION_TOKEN_LENGTH = 4096;
const MAX_REF_MACHINES = 16;
const MAX_REF_MACHINE_NAME_LENGTH = 120;
const HARNESS_ID_RE = /^[a-z][a-z0-9_-]{0,63}$/;
const MACHINE_KEY_RE = /^[a-zA-Z0-9_][a-zA-Z0-9._:#-]{0,191}$/;
const FORBIDDEN_IDS = new Set(["__proto__", "constructor", "prototype"]);

export function isMentionConnection(id: string): boolean {
  return id.startsWith("pick.");
}

export function isBoundMentionConnection(id: string): boolean {
  return id.startsWith(prefix);
}

export function isMentionModelRef(id: string): boolean {
  return id.startsWith(refPrefix);
}

function encodeBase64Url(value: unknown): string {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeBase64UrlJson(body: string): unknown {
  const normalized = body.replace(/-/g, "+").replace(/_/g, "/");
  const bytes = Uint8Array.from(atob(normalized), char => char.charCodeAt(0));
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
}

function validRawModelId(modelId: unknown): modelId is string {
  return typeof modelId === "string"
    && modelId.length > 0
    && modelId.length <= 512
    && modelId.trim() === modelId
    && !/[\p{Cc}]/u.test(modelId)
    && !isMentionConnection(modelId);
}

// Reuse the chip's model field so old readers see an unknown model, never the
// same model on an unrelated account. Only stable, non-secret ids go in text.
export function encodeMentionConnection(input: MentionConnection): string | null {
  const { machineKey, harness, source, id, keyVersion, modelId } = input;
  const change = parseConnectionChange({ kind: "default", machineKey, harness, forNewChats: false,
    selection: { source, id, keyVersion } });
  if (!change || !validConnectionModelId(input) || (id.startsWith("account:") ? keyVersion !== undefined : !keyVersion)) return null;
  const token = prefix + encodeBase64Url([machineKey, harness, source, id, keyVersion ?? null, modelId]) + suffix;
  return token.length <= MAX_MENTION_TOKEN_LENGTH ? token : null;
}

function validConnectionModelId({ harness, source, id, modelId }: MentionConnection): boolean {
  if (!validRawModelId(modelId)) return false;
  if (harness === "opencode") {
    const decoded = decodeOpenCodeRegistryId(modelId);
    if (!decoded || encodeOpenCodeRegistryId(decoded.openCodeProviderId, decoded.openCodeModelId) !== modelId) return false;
    return decoded.openCodeProviderId === (id.startsWith("api:") && source !== "opencode" && source !== "opencode-go"
      ? "daex-" + id.slice(4) : source);
  }
  if (id.startsWith("api:")) return harness !== "antigravity" && validConnectionModel(modelId);
  if (id.startsWith("key:")) return harness !== "copilot" && nativeKeyProvider(harness) === source && id === `key:${source}:default`;
  if (harness === "antigravity") return id === "account:google";
  if (harness === "copilot") return id === "account:github";
  return true;
}

export function decodeMentionConnection(token: string): MentionConnection | null {
  if (!token.startsWith(prefix) || !token.endsWith(suffix) || token.length > MAX_MENTION_TOKEN_LENGTH) return null;
  try {
    const parsed = decodeBase64UrlJson(token.slice(prefix.length, -suffix.length));
    if (!Array.isArray(parsed) || parsed.length !== 6) return null;
    const [machineKey, harness, source, id, version, modelId] = parsed;
    const input = { machineKey, harness, source, id, ...(version === null ? {} : { keyVersion: version }), modelId } as MentionConnection;
    return encodeMentionConnection(input) === token ? input : null;
  } catch {
    return null;
  }
}

function validMachineKey(value: unknown): value is string {
  return typeof value === "string" && MACHINE_KEY_RE.test(value) && !FORBIDDEN_IDS.has(value);
}

function validMachineName(value: unknown): value is string {
  return typeof value === "string"
    && value.length > 0
    && value.length <= MAX_REF_MACHINE_NAME_LENGTH
    && value.trim() === value
    && !/[\p{Cc}]/u.test(value);
}

function validRefHarness(value: unknown): value is string {
  return typeof value === "string" && HARNESS_ID_RE.test(value) && !FORBIDDEN_IDS.has(value);
}

/**
 * Encode an unbound cross-machine or not-signed-in model mention token.
 * Shares the `pick.` prefix so older readers fail closed instead of guessing a
 * local payer or model. Identical wire representation in TypeScript and Swift.
 */
export function encodeMentionModelRef(input: MentionModelRef): string | null {
  if (!input || (input.reason !== "other-machine" && input.reason !== "not-signed-in")) return null;
  if (!validRefHarness(input.harness) || !validRawModelId(input.modelId)) return null;
  const rawMachines = input.machines ?? [];
  if (!Array.isArray(rawMachines)) return null;
  if (input.reason === "not-signed-in") {
    if (rawMachines.length !== 0) return null;
  } else {
    if (rawMachines.length === 0 || rawMachines.length > MAX_REF_MACHINES) return null;
  }
  const tuples: Array<[string, string, "online" | "offline"]> = [];
  for (const machine of rawMachines) {
    if (!machine || typeof machine !== "object") return null;
    const key = machine.machineKey === undefined ? "" : machine.machineKey;
    if (key !== "" && !validMachineKey(key)) return null;
    if (!validMachineName(machine.name) || typeof machine.online !== "boolean") return null;
    tuples.push([key, machine.name, machine.online ? "online" : "offline"]);
  }
  const token = refPrefix + encodeBase64Url([input.reason, input.harness, input.modelId, tuples]) + suffix;
  return token.length <= MAX_MENTION_TOKEN_LENGTH ? token : null;
}

export function decodeMentionModelRef(token: string): MentionModelRef | null {
  if (!token.startsWith(refPrefix) || !token.endsWith(suffix) || token.length > MAX_MENTION_TOKEN_LENGTH) return null;
  try {
    const parsed = decodeBase64UrlJson(token.slice(refPrefix.length, -suffix.length));
    if (!Array.isArray(parsed) || parsed.length !== 4) return null;
    const [reason, harness, modelId, rawMachines] = parsed;
    if (!Array.isArray(rawMachines)) return null;
    const machines: MentionModelRefMachine[] = [];
    for (const row of rawMachines) {
      if (!Array.isArray(row) || row.length !== 3) return null;
      const [key, name, status] = row;
      if (typeof key !== "string" || typeof name !== "string" || (status !== "online" && status !== "offline")) return null;
      machines.push({
        ...(key ? { machineKey: key } : {}),
        name,
        online: status === "online",
      });
    }
    const decoded: MentionModelRef = {
      reason: reason as MentionModelRefReason,
      harness: harness as string,
      modelId: modelId as string,
      ...(machines.length > 0 ? { machines } : {}),
    };
    return encodeMentionModelRef(decoded) === token ? decoded : null;
  } catch {
    return null;
  }
}

/** A mention describes a requested launch. The ordinary host admission checks
 * still decide whether this agent, key revision and machine can use it. */
export function mentionLaunchFields(pick: MentionConnection) {
  const { harness, source, id, keyVersion, modelId } = pick;
  if (harness === "opencode") {
    const selection = id.startsWith("account:") || source === "opencode" || source === "opencode-go";
    return {
      ...(selection ? { openCodeSelection: { id, source, keyVersion } } : {}),
      ...(keyVersion ? { connectionKeyVersion: keyVersion } : {}),
    };
  }
  if (id.startsWith("api:")) {
    try {
      return { presetId: encodeConnectionRoute({ harness, id: id.slice(4), revision: keyVersion!, model: modelId }) };
    } catch { return null; }
  }
  // Native API keys (local and explicit Cloud chips) pin their exact keyVersion;
  // host admission (`assertNewSessionConnection`) verifies enabled state, store
  // presence, rejection status, and exact revision before any launch proceeds.
  if (id.startsWith("key:")) return { credentialId: "default", connectionKeyVersion: keyVersion };
  if (harness === "antigravity" || harness === "copilot") return { disableAutomaticApiKey: true };
  return { instanceId: id.slice("account:".length), disableAutomaticApiKey: true };
}
