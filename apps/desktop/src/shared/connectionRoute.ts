import type { ConnectionHarness } from "./connectionPreferences";
import { decodeOpenCodeRegistryId, encodeOpenCodeRegistryId } from "./opencodeProviders";

/** A reference to an exact account connection, never a credential or endpoint. */
export type ConnectionRoute = {
  harness: ConnectionHarness;
  id: string;
  revision: string;
  model: string;
};

export type DirectConnectionRoute = ConnectionRoute & { harness: "claude" | "codex" | "copilot" };

export const apiConnectionId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

/** Either the short wire name or the full registry ID signals a saved
 * OpenCode key. Only a canonical registry ID with a revision can travel. */
export function isOpenCodeConnectionModel(model: unknown): boolean {
  if (typeof model !== "string") return false;
  const provider = model.trim().replace(/^opencode\//i, "").split("/", 1)[0];
  return !!provider?.startsWith("daex-") && apiConnectionId.test(provider.slice(5));
}

export function savedOpenCodeConnection(model: unknown, revision: unknown, wireModel?: unknown) {
  if (typeof model !== "string" || typeof revision !== "string" || !/^[A-Za-z0-9._:+/=~-]{1,256}$/.test(revision)) return null;
  const decoded = decodeOpenCodeRegistryId(model);
  if (!decoded || !isOpenCodeConnectionModel(model) || !validConnectionModel(decoded.openCodeModelId)
    || encodeOpenCodeRegistryId(decoded.openCodeProviderId, decoded.openCodeModelId) !== model) return null;
  if (isOpenCodeConnectionModel(wireModel) && wireModel !== model
    && wireModel !== decoded.openCodeProviderId + "/" + decoded.openCodeModelId) return null;
  return { modelId: model, connectionKeyVersion: revision };
}

export function connectionTextField(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length <= max && !/[\p{Cc}]/u.test(value);
}

export function validConnectionModel(id: unknown): id is string {
  if (!connectionTextField(id, 200) || !id || id.trim() !== id || ["__proto__", "constructor", "prototype"].includes(id)
    || /(^|\/)\.{1,2}(\/|$)|[?#\\]/.test(id)) return false;
  // Cloud launch accepts 300 ASCII characters including opencode/daex-<uuid>/.
  try { return encodeURIComponent(id).length <= 300 - "opencode/daex-".length - 36 - 1; }
  catch { return false; }
}

const PREFIX = "connection.";
const MAX_LENGTH = 512;

/** Reserve the entire namespace. Even a malformed route must not become a saved preset. */
export function isConnectionRoute(presetId?: string | null): boolean {
  return typeof presetId === "string" && presetId.trimStart().startsWith(PREFIX);
}

function field(value: string): string {
  return btoa(String.fromCharCode(...new TextEncoder().encode(value)))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function readField(value: string): string {
  const binary = atob(value.replace(/-/g, "+").replace(/_/g, "/"));
  const bytes = Uint8Array.from(binary, ch => ch.charCodeAt(0));
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

function directHarness(value: unknown): value is DirectConnectionRoute["harness"] {
  return value === "claude" || value === "codex" || value === "copilot";
}

/** Also used by iOS. Revision and raw model are independent unpadded base64url UTF-8 fields. */
export function encodeConnectionRoute({ harness, id, revision, model }: ConnectionRoute): string {
  if (!directHarness(harness) || typeof id !== "string" || !apiConnectionId.test(id)
    || typeof revision !== "string" || !/^[A-Za-z0-9_.:+-]{1,128}$/.test(revision)
    || !validConnectionModel(model)) {
    throw new Error("This API key or model choice is invalid. Choose it again.");
  }
  const route = `${PREFIX}${harness}.${id}.${field(revision)}.${field(model)}`;
  if (route.length > MAX_LENGTH) throw new Error("This API key or model choice is too long.");
  return route;
}

export function decodeConnectionRoute(presetId?: string | null): DirectConnectionRoute | null {
  if (!presetId || presetId.length > MAX_LENGTH || !isConnectionRoute(presetId)) return null;
  const parts = presetId.split(".");
  const [, harness, id, revision, model] = parts;
  if (parts.length !== 5 || !directHarness(harness) || !id || !revision || !model) return null;
  try {
    const route = { harness, id, revision: readField(revision), model: readField(model) };
    // Reject alternative spellings (padding, ignored whitespace, non-zero pad bits).
    return encodeConnectionRoute(route) === presetId ? route : null;
  } catch {
    return null;
  }
}
