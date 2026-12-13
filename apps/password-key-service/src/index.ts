/**
 * The Passwords key service.
 *
 * Every ADE account with Passwords on has one random vault key (the "DEK")
 * that seals its items on the person's devices and cloud lanes. ade-push-relay
 * stores that key only wrapped, and only this Worker can wrap or unwrap it:
 *
 *   KEK(account) = HKDF-SHA256(PASSWORD_KEK_MASTER, salt, info = accountId)
 *   wrapped      = nonce || AES-256-GCM(KEK, DEK, aad = "ade.passwords.dek\n" + accountId)
 *
 * So the relay's database and secrets open nothing alone, and one account's
 * wrapped key is useless for any other account. This Worker stores nothing
 * and logs no key material; deciding *who* may get a key (a signed-in device,
 * a cloud computer with the toggle on) is the relay's job, which has the
 * account session. This Worker only trusts the relay, by a shared secret on
 * every call over a service binding, and has no public address.
 *
 * Endpoints (POST, JSON):
 *   /v1/create  { accountId }             -> { dek, wrappedDek }
 *   /v1/unwrap  { accountId, wrappedDek } -> { dek }
 * Keys travel base64. Any failure is a short code, never a reason that could
 * help someone probe it.
 */

export type KeyServiceEnv = {
  PASSWORD_KEK_MASTER?: string;
  /** Optional comma-separated list of previous 32-byte base64 master keys for zero-downtime rotation on `/v1/unwrap` & `/v1/rewrap`. */
  PASSWORD_KEK_MASTER_PREVIOUS?: string;
  KEY_SERVICE_AUTH_SECRET?: string;
};

const KEK_SALT = new TextEncoder().encode("ade.passwords.kek.v1");
const DEK_AAD_PREFIX = "ade.passwords.dek\n";
const AUTH_HEADER = "x-ade-key-service-auth";
const ACCOUNT_ID_PATTERN = /^[A-Za-z0-9_\-:.]{1,128}$/;
const MAX_KEY_SERVICE_BODY_BYTES = 4 * 1024;

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function fromBase64(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

const refuse = (status: number, code: string) => json(status, { error: code });

/** Constant-time string comparison, so the auth check leaks no prefix length. */
function sameSecret(a: string, b: string): boolean {
  const left = new TextEncoder().encode(a);
  const right = new TextEncoder().encode(b);
  let diff = left.length ^ right.length;
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    diff |= (left[i] ?? 0) ^ (right[i] ?? 0);
  }
  return diff === 0;
}

async function deriveAccountKek(rawMaster: string, accountId: string): Promise<CryptoKey | null> {
  const trimmed = rawMaster.trim();
  if (!trimmed) return null;
  let master: Uint8Array<ArrayBuffer>;
  try {
    master = fromBase64(trimmed);
  } catch {
    return null;
  }
  // A short or malformed master is a misconfiguration, not something to stretch.
  if (master.length !== 32) return null;
  const base = await crypto.subtle.importKey("raw", master, "HKDF", false, ["deriveKey"]);
  return await crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: KEK_SALT, info: new TextEncoder().encode(accountId) },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

async function accountKeks(env: KeyServiceEnv, accountId: string): Promise<{ primary: CryptoKey; fallbacks: CryptoKey[] } | null> {
  const primaryRaw = env.PASSWORD_KEK_MASTER?.trim();
  if (!primaryRaw) return null;
  const primary = await deriveAccountKek(primaryRaw, accountId);
  if (!primary) return null;
  const fallbacks: CryptoKey[] = [];
  const prevRaw = env.PASSWORD_KEK_MASTER_PREVIOUS?.trim();
  if (prevRaw) {
    for (const candidate of prevRaw.split(/[\s,]+/).filter(Boolean)) {
      const derived = await deriveAccountKek(candidate, accountId);
      if (derived) fallbacks.push(derived);
    }
  }
  return { primary, fallbacks };
}

function aadFor(accountId: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(`${DEK_AAD_PREFIX}${accountId}`);
}

async function wrap(kek: CryptoKey, accountId: string, dek: Uint8Array<ArrayBuffer>): Promise<string> {
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce, additionalData: aadFor(accountId) }, kek, dek),
  );
  const out = new Uint8Array(nonce.length + sealed.length);
  out.set(nonce, 0);
  out.set(sealed, nonce.length);
  return toBase64(out);
}

async function unwrap(kek: CryptoKey, accountId: string, wrapped: string): Promise<Uint8Array | null> {
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    bytes = fromBase64(wrapped);
  } catch {
    return null;
  }
  if (bytes.length !== 12 + 32 + 16) return null;
  try {
    return new Uint8Array(
      await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: bytes.subarray(0, 12), additionalData: aadFor(accountId) },
        kek,
        bytes.subarray(12),
      ),
    );
  } catch {
    return null;
  }
}

async function readBody(
  request: Request,
): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; status: 400 | 413 }> {
  const rawLength = request.headers.get("content-length");
  if (rawLength !== null) {
    const parsedLength = Number(rawLength.trim());
    if (Number.isFinite(parsedLength) && parsedLength > MAX_KEY_SERVICE_BODY_BYTES) {
      return { ok: false, status: 413 };
    }
  }
  const stream = request.body;
  if (!stream) return { ok: false, status: 400 };
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > MAX_KEY_SERVICE_BODY_BYTES) {
        await reader.cancel().catch(() => {});
        return { ok: false, status: 413 };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, status: 400 };
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    const value = JSON.parse(new TextDecoder().decode(merged)) as unknown;
    return value && typeof value === "object" && !Array.isArray(value)
      ? { ok: true, body: value as Record<string, unknown> }
      : { ok: false, status: 400 };
  } catch {
    return { ok: false, status: 400 };
  }
}

async function unwrapWithKeyring(
  keks: { primary: CryptoKey; fallbacks: CryptoKey[] },
  accountId: string,
  wrapped: string,
): Promise<{ dek: Uint8Array<ArrayBuffer>; usedFallback: boolean } | null> {
  const fromPrimary = await unwrap(keks.primary, accountId, wrapped);
  if (fromPrimary) return { dek: fromPrimary as Uint8Array<ArrayBuffer>, usedFallback: false };
  for (const fallback of keks.fallbacks) {
    const fromFallback = await unwrap(fallback, accountId, wrapped);
    if (fromFallback) return { dek: fromFallback as Uint8Array<ArrayBuffer>, usedFallback: true };
  }
  return null;
}

export async function handleKeyServiceRequest(request: Request, env: KeyServiceEnv): Promise<Response> {
  const auth = env.KEY_SERVICE_AUTH_SECRET?.trim();
  if (!auth || !env.PASSWORD_KEK_MASTER?.trim()) return refuse(503, "unconfigured");
  if (!sameSecret(request.headers.get(AUTH_HEADER) ?? "", auth)) return refuse(401, "unauthorized");
  if (request.method !== "POST") return refuse(405, "method_not_allowed");

  const path = new URL(request.url).pathname;
  const parsedBody = await readBody(request);
  if (!parsedBody.ok) {
    return parsedBody.status === 413 ? refuse(413, "payload_too_large") : refuse(400, "bad_request");
  }
  const body = parsedBody.body;
  const accountId = typeof body.accountId === "string" ? body.accountId : "";
  if (!ACCOUNT_ID_PATTERN.test(accountId)) return refuse(400, "bad_account");
  const keks = await accountKeks(env, accountId);
  if (!keks) return refuse(503, "unconfigured");

  if (path === "/v1/create") {
    const dek = crypto.getRandomValues(new Uint8Array(32));
    return json(200, { dek: toBase64(dek), wrappedDek: await wrap(keks.primary, accountId, dek) });
  }
  if (path === "/v1/unwrap") {
    const wrapped = typeof body.wrappedDek === "string" ? body.wrappedDek : "";
    const opened = await unwrapWithKeyring(keks, accountId, wrapped);
    if (!opened) return refuse(422, "unwrap_failed");
    return json(200, { dek: toBase64(opened.dek) });
  }
  if (path === "/v1/rewrap") {
    const wrapped = typeof body.wrappedDek === "string" ? body.wrappedDek : "";
    const opened = await unwrapWithKeyring(keks, accountId, wrapped);
    if (!opened) return refuse(422, "unwrap_failed");
    return json(200, { wrappedDek: await wrap(keks.primary, accountId, opened.dek), rotated: opened.usedFallback });
  }
  return refuse(404, "not_found");
}

export default {
  fetch: (request: Request, env: KeyServiceEnv) => handleKeyServiceRequest(request, env),
};
