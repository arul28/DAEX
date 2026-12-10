/**
 * Sealed guest relay admission tokens (`wss://<relay>/connect/g1.<token>`).
 *
 * Kept byte-identical in `apps/account-directory/src/laneShares/guestRelayToken.ts`
 * and `apps/tunnel-relay/src/guestToken.ts` (enforced by
 * `scripts/check-worker-sentry-scrub.mjs`). Minted by `ade-account-directory`
 * (`POST /lane-shares/:id/connect`) and decrypted/verified at the Cloudflare
 * edge by `ade-tunnel-relay` before any Durable Object or host pipe is touched.
 * Uses AES-256-GCM derived from the shared `GUEST_RELAY_ADMISSION_SECRET` so
 * the token is authenticated, opaque (guests never learn `machineKey`),
 * short-lived (2-minute TTL: revoked guests cannot mint new tokens and lose
 * edge admission on expiry, while in-window tokens are still refused at host
 * ticket redemption), and compatible with `/connect/<segment>` allowlists.
 */

export const GUEST_RELAY_TOKEN_PREFIX = "g1.";
export const GUEST_RELAY_TOKEN_MAX_LENGTH = 256;
export const GUEST_RELAY_TOKEN_PATTERN = /^g1\.[A-Za-z0-9_-]{32,253}$/;
const GRANT_ID_PATTERN = /^ls_[0-9a-f]{32}$/;
const IV_BYTES = 12;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export type GuestRelayAdmissionPayload = {
  /** Host machine key to route to. */
  mk: string;
  /** Lane share grant id. */
  g: string;
  /** Expiry timestamp in epoch ms. */
  exp: number;
};

const keyCache = new Map<string, Promise<CryptoKey>>();

function deriveAesKey(secret: string): Promise<CryptoKey> {
  const cached = keyCache.get(secret);
  if (cached) return cached;
  const imported = (async () => {
    const hash = await crypto.subtle.digest("SHA-256", encoder.encode(`ade-guest-relay-v1:${secret}`));
    return crypto.subtle.importKey("raw", hash, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
  })().catch((error) => {
    if (keyCache.get(secret) === imported) keyCache.delete(secret);
    throw error;
  });
  if (keyCache.size >= 8) keyCache.clear();
  keyCache.set(secret, imported);
  return imported;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(text: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]+$/.test(text)) return null;
  const padded = text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (text.length % 4)) % 4);
  try {
    const binary = atob(padded);
    const out = new Uint8Array(new ArrayBuffer(binary.length));
    for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

export async function sealGuestRelayToken(
  secret: string,
  payload: GuestRelayAdmissionPayload,
): Promise<string> {
  const key = await deriveAesKey(secret);
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const plaintext = encoder.encode(JSON.stringify(payload));
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plaintext));
  const combined = new Uint8Array(iv.length + ciphertext.length);
  combined.set(iv, 0);
  combined.set(ciphertext, iv.length);
  return `${GUEST_RELAY_TOKEN_PREFIX}${toBase64Url(combined)}`;
}

export async function openGuestRelayToken(
  secret: string,
  token: string,
  nowMs: number = Date.now(),
): Promise<GuestRelayAdmissionPayload | null> {
  if (
    typeof token !== "string"
    || token.length > GUEST_RELAY_TOKEN_MAX_LENGTH
    || !token.startsWith(GUEST_RELAY_TOKEN_PREFIX)
  ) {
    return null;
  }
  const raw = fromBase64Url(token.slice(GUEST_RELAY_TOKEN_PREFIX.length));
  if (!raw || raw.length <= IV_BYTES + 16) return null;
  const iv = raw.subarray(0, IV_BYTES);
  const ciphertext = raw.subarray(IV_BYTES);
  let decrypted: ArrayBuffer;
  try {
    const key = await deriveAesKey(secret);
    decrypted = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ciphertext);
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoder.decode(decrypted));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (
    typeof record.mk !== "string"
    || typeof record.g !== "string"
    || !GRANT_ID_PATTERN.test(record.g)
    || typeof record.exp !== "number"
    || !Number.isFinite(record.exp)
    || record.exp <= nowMs
  ) {
    return null;
  }
  return { mk: record.mk, g: record.g, exp: record.exp };
}
