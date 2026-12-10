/**
 * Sealed guest relay admission tokens (`wss://<relay>/guest/<token>`).
 *
 * Mirrors `apps/tunnel-relay/src/guestToken.ts` (independent Cloudflare Worker
 * packages). Minted in `POST /lane-shares/:id/connect` when
 * `GUEST_RELAY_ADMISSION_SECRET` is configured so guests never learn the host's
 * raw `machineKey` and revoked/expired guests are rejected at the relay edge
 * before reaching any Durable Object or opening a host pipe.
 */

const TOKEN_PREFIX = "v1.";
const IV_BYTES = 12;
const encoder = new TextEncoder();

export type GuestRelayAdmissionPayload = {
  mk: string;
  g: string;
  exp: number;
};

const keyCache = new Map<string, Promise<CryptoKey>>();

function deriveAesKey(secret: string): Promise<CryptoKey> {
  const cached = keyCache.get(secret);
  if (cached) return cached;
  const imported = (async () => {
    const hash = await crypto.subtle.digest("SHA-256", encoder.encode(`ade-guest-relay-v1:${secret}`));
    return crypto.subtle.importKey("raw", hash, { name: "AES-GCM" }, false, ["encrypt"]);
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
  return `${TOKEN_PREFIX}${toBase64Url(combined)}`;
}
