import { parseConnectionChange, type ConnectionSelection, type ConnectionTarget } from "./connectionPreferences";
import { encodeConnectionRoute, validConnectionModel } from "./connectionRoute";
import { decodeOpenCodeRegistryId, encodeOpenCodeRegistryId } from "./opencodeProviders";
import { nativeKeyProvider } from "./types/apiCredentials";
import { DAEX_CLOUD_WHERE_KEY } from "./whereScope";

type MentionConnection = ConnectionTarget & ConnectionSelection & { modelId: string };
const prefix = "pick.v1.";
const suffix = ".end"; // A final '-' in base64url would be parsed as trailing prose.

export function isMentionConnection(id: string): boolean {
  return id.startsWith("pick.");
}

// Reuse the chip's model field so old readers see an unknown model, never the
// same model on an unrelated account. Only stable, non-secret ids go in text.
export function encodeMentionConnection(input: MentionConnection): string | null {
  const { machineKey, harness, source, id, keyVersion, modelId } = input;
  const change = parseConnectionChange({ kind: "default", machineKey, harness, forNewChats: false,
    selection: { source, id, keyVersion } });
  if (!change || !validConnectionModelId(input) || (id.startsWith("account:") ? keyVersion !== undefined : !keyVersion)) return null;
  const bytes = new TextEncoder().encode(JSON.stringify([machineKey, harness, source, id, keyVersion ?? null, modelId]));
  return prefix + btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "") + suffix;
}

function validConnectionModelId({ harness, source, id, modelId }: MentionConnection): boolean {
  if (typeof modelId !== "string" || !modelId || modelId.length > 512 || modelId.trim() !== modelId || /[\p{Cc}]/u.test(modelId)) return false;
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
  if (!token.startsWith(prefix) || !token.endsWith(suffix) || token.length > 4096) return null;
  try {
    const body = token.slice(prefix.length, -suffix.length).replace(/-/g, "+").replace(/_/g, "/");
    const bytes = Uint8Array.from(atob(body), char => char.charCodeAt(0));
    const [machineKey, harness, source, id, version, modelId] = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    const input = { machineKey, harness, source, id, ...(version === null ? {} : { keyVersion: version }), modelId };
    return encodeMentionConnection(input) === token ? input : null;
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
  // A chip is never a Cloud key confirmation. An agent cannot opt a chat into
  // native Cloud billing or use a personal subscription in Cloud Chat.
  if (pick.machineKey === DAEX_CLOUD_WHERE_KEY && (id.startsWith("key:") || harness === "claude" || harness === "codex")) return null;
  if (id.startsWith("key:")) return { credentialId: "default", connectionKeyVersion: keyVersion };
  if (harness === "antigravity" || harness === "copilot") return { disableAutomaticApiKey: true };
  return { instanceId: id.slice("account:".length), disableAutomaticApiKey: true };
}
