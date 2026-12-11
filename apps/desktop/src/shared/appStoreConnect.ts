import type { WhereScope } from "./whereScope";

/**
 * App Store Connect: one team API key (`.p8`) for the whole DAEX account.
 *
 * The key lives in the account vault at one fixed place, and every reader
 * uses these coordinates: the brain's `app_store_connect` domain (Settings,
 * the connect card), `daex asc` on each computer, and the cloud release
 * builder on the account service, which signs zero-Mac builds with the same
 * key. The value shape is a contract with that builder: change it only with it.
 *
 * Which computers receive the key is the vault item's own computer scope
 * (`where`). A computer it is not for gets no value, so `daex asc` there
 * stops with a pointer to Settings and never downloads `asc`.
 */

export const APP_STORE_CONNECT_VAULT_SCOPE = "all" as const;
export const APP_STORE_CONNECT_VAULT_KIND = "integration" as const;
export const APP_STORE_CONNECT_VAULT_KEY = "appstore" as const;

/**
 * Where a signed-out computer keeps the key: its own encrypted credential
 * file, never synced. Signing in and connecting again moves it to the account.
 */
export const APP_STORE_CONNECT_DEVICE_KEY = "app-store-connect" as const;

/** The stored JSON value (vault item and device file alike). */
export type AppStoreConnectVaultCredential = {
  /** 10-character Apple Key ID, e.g. "9A8B7C6D5E". */
  keyId: string;
  /** The team's Issuer ID (a UUID). */
  issuerId: string;
  /** The whole `.p8` file, PKCS#8 PEM text. */
  privateKeyPem: string;
  /** A label for the key: the file name stem, when the person picked a file. */
  keyName?: string | null;
  /** ISO time of the last check that Apple accepted the key. */
  verifiedAt?: string;
};

/** Where the person makes the key: Users and Access › Integrations › App Store Connect API. */
export const APP_STORE_CONNECT_KEYS_URL = "https://appstoreconnect.apple.com/access/integrations/api";

/** A `.p8` is about 260 bytes; anything this large is not one. */
export const APP_STORE_CONNECT_PEM_MAX_BYTES = 8 * 1024;

const KEY_ID_PATTERN = /^[A-Z0-9]{10}$/;
const ISSUER_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// Built from parts so secret scanners never read the code as a key.
const PEM_LABEL = ["PRIVATE", "KEY"].join(" ");
const PEM_BEGIN = `-----BEGIN ${PEM_LABEL}-----`;
const PEM_END = `-----END ${PEM_LABEL}-----`;

export type AppStoreConnectInputCheck<T> = { ok: true; value: T } | { ok: false; error: string };

/** "9a8b7c6d5e " → "9A8B7C6D5E". Apple shows Key IDs in capitals. */
export function normalizeAppStoreConnectKeyId(raw: string): AppStoreConnectInputCheck<string> {
  const value = raw.trim().toUpperCase();
  if (!value) return { ok: false, error: "Enter the Key ID." };
  if (!KEY_ID_PATTERN.test(value)) {
    return { ok: false, error: "A Key ID is 10 letters and numbers, like 9A8B7C6D5E. Copy it from the key's row in App Store Connect." };
  }
  return { ok: true, value };
}

/** Issuer IDs are UUIDs; Apple shows them in lower case. */
export function normalizeAppStoreConnectIssuerId(raw: string): AppStoreConnectInputCheck<string> {
  const value = raw.trim().toLowerCase();
  if (!value) return { ok: false, error: "Enter the Issuer ID." };
  if (!ISSUER_ID_PATTERN.test(value)) {
    return { ok: false, error: "The Issuer ID is a UUID, like 69a6de7f-…-5b8c7c11a4d1. It is above the keys list in App Store Connect." };
  }
  return { ok: true, value };
}

/**
 * The `.p8` text, checked and made canonical: Windows line endings and stray
 * spaces removed, one base64 body between Apple's PKCS#8 markers. Says what
 * the file is when it is a certificate, a `.p12` or another kind of key.
 */
export function normalizeAppStoreConnectPem(raw: string): AppStoreConnectInputCheck<string> {
  if (raw.length > APP_STORE_CONNECT_PEM_MAX_BYTES) {
    return { ok: false, error: "This file is too large to be an App Store Connect key. Pick the AuthKey_….p8 file." };
  }
  const text = raw.replace(/^﻿/, "").replace(/\r\n?/g, "\n").trim();
  if (!text) return { ok: false, error: "Pick or paste the .p8 key file." };
  // A .p12 or .cer opened as text is binary noise.
  if (/[\u0000-\u0008\u000E-\u001F]/.test(text)) {
    return { ok: false, error: "This is not a .p8 key. A .p12 or .cer file is a certificate; pick the AuthKey_….p8 file you downloaded." };
  }
  if (text.includes("BEGIN CERTIFICATE")) {
    return { ok: false, error: "This is a certificate, not an API key. Pick the AuthKey_….p8 file you downloaded." };
  }
  if (text.includes("BEGIN ENCRYPTED PRIVATE KEY")) {
    return { ok: false, error: "This key has a password. Apple's .p8 keys do not; download the key from App Store Connect again." };
  }
  if (/BEGIN (?:RSA|EC|OPENSSH|DSA) PRIVATE KEY/.test(text)) {
    return { ok: false, error: "This is a different kind of private key. Pick the AuthKey_….p8 file from App Store Connect." };
  }
  const begin = text.indexOf(PEM_BEGIN);
  const end = text.indexOf(PEM_END);
  if (begin < 0 || end < begin) {
    return { ok: false, error: `This is not a .p8 key. It should start with ${PEM_BEGIN}.` };
  }
  const body = text.slice(begin + PEM_BEGIN.length, end).replace(/\s+/g, "");
  // Apple's EC P-256 PKCS#8 key is 138 bytes (184 base64 characters); one
  // without the public key is shorter. Allow room both ways.
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(body) || body.length < 80 || body.length > 400) {
    return { ok: false, error: "This .p8 key looks damaged or cut short. Download it again, or paste the whole file." };
  }
  const lines = body.match(/.{1,64}/g) ?? [];
  return { ok: true, value: `${PEM_BEGIN}\n${lines.join("\n")}\n${PEM_END}\n` };
}

/** "AuthKey_9A8B7C6D5E.p8" (any folder, any case) → "9A8B7C6D5E"; null for any other name. */
export function keyIdFromAuthKeyFileName(fileName: string | null | undefined): string | null {
  const base = (fileName ?? "").split(/[\\/]/).pop() ?? "";
  const match = /^AuthKey_([A-Za-z0-9]{10})(?: ?\(\d+\))?\.p8$/i.exec(base.trim());
  return match ? match[1]!.toUpperCase() : null;
}

/** The name a picked file gives the key: its name without `.p8`. */
export function keyNameFromFileName(fileName: string | null | undefined): string | null {
  const base = ((fileName ?? "").split(/[\\/]/).pop() ?? "").trim().replace(/\.p8$/i, "");
  return base ? base.slice(0, 80) : null;
}

export type AppStoreConnectConnectArgs = {
  keyId: string;
  issuerId: string;
  privateKeyPem: string;
  keyName?: string | null;
};

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/**
 * Every field checked before `asc` runs, so a typo fails at once and names
 * the field. Takes whatever a caller sent (an IPC or sync payload) and reads
 * each field once.
 */
export function checkAppStoreConnectInput(raw: unknown): AppStoreConnectInputCheck<AppStoreConnectVaultCredential> {
  const args = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const keyId = normalizeAppStoreConnectKeyId(text(args.keyId));
  if (!keyId.ok) return keyId;
  const issuerId = normalizeAppStoreConnectIssuerId(text(args.issuerId));
  if (!issuerId.ok) return issuerId;
  const pem = normalizeAppStoreConnectPem(text(args.privateKeyPem));
  if (!pem.ok) return pem;
  const keyName = text(args.keyName).trim().slice(0, 80) || null;
  return { ok: true, value: { keyId: keyId.value, issuerId: issuerId.value, privateKeyPem: pem.value, keyName } };
}

/** A file the person picked or dropped, as the browser gives it. */
export type PickedKeyFile = { name: string; size: number; text(): Promise<string> };

/**
 * The `.p8` text of a picked or dropped file, with the Key ID its
 * `AuthKey_<KEYID>.p8` name carries and the name to show for the key. Read on
 * the person's computer; refuses a file too large to be a key before reading.
 */
export async function readAppStoreConnectKeyFile(file: PickedKeyFile): Promise<
  { ok: true; pem: string; keyId: string | null; keyName: string | null } | { ok: false; error: string }
> {
  if (file.size > APP_STORE_CONNECT_PEM_MAX_BYTES) {
    return { ok: false, error: `${file.name} is too large to be a key file. Pick the AuthKey_….p8 file.` };
  }
  try {
    return { ok: true, pem: await file.text(), keyId: keyIdFromAuthKeyFileName(file.name), keyName: keyNameFromFileName(file.name) };
  } catch {
    return { ok: false, error: `Could not read ${file.name}. Pick it again, or paste its text.` };
  }
}

export function encodeAppStoreConnectCredential(credential: AppStoreConnectVaultCredential): string {
  return JSON.stringify({
    keyId: credential.keyId,
    issuerId: credential.issuerId,
    privateKeyPem: credential.privateKeyPem,
    keyName: credential.keyName ?? null,
    ...(credential.verifiedAt ? { verifiedAt: credential.verifiedAt } : {}),
  });
}

/** The stored value, or null for anything that is not a whole credential. */
export function decodeAppStoreConnectCredential(raw: string | null | undefined): AppStoreConnectVaultCredential | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const keyId = typeof record.keyId === "string" ? record.keyId.trim() : "";
  const issuerId = typeof record.issuerId === "string" ? record.issuerId.trim() : "";
  const privateKeyPem = typeof record.privateKeyPem === "string" ? record.privateKeyPem : "";
  if (!keyId || !issuerId || !privateKeyPem.includes(PEM_BEGIN)) return null;
  return {
    keyId,
    issuerId,
    privateKeyPem,
    keyName: typeof record.keyName === "string" && record.keyName.trim() ? record.keyName.trim() : null,
    ...(typeof record.verifiedAt === "string" && record.verifiedAt ? { verifiedAt: record.verifiedAt } : {}),
  };
}

/** What Settings, the phone and `daex integrations status` show. Never the key. */
export type AppStoreConnectStatus = {
  connected: boolean;
  keyId: string | null;
  issuerId: string | null;
  keyName: string | null;
  verifiedAt: string | null;
  /** "account": in the vault, for the computers `where` names. "device": this computer only. */
  storage: "account" | "device" | null;
  /** Why a new key would stay on this computer; null when it reaches the account. */
  storageNote: string | null;
  /** The account has a key, but it is not for this computer. */
  offHere: boolean;
  /** Which computers get the key; null is all of them. */
  where: WhereScope | null;
  /** Whether this runtime can change `where` (signed in, vault reachable). */
  canChooseComputers: boolean;
};

/** Why Apple (or the network) refused a check, in words the card and Settings show. */
export type AppStoreConnectCheckFailure = {
  kind: "rejected" | "forbidden" | "network" | "timeout" | "invalid" | "unavailable";
  message: string;
};

export function emptyAppStoreConnectStatus(overrides: Partial<AppStoreConnectStatus> = {}): AppStoreConnectStatus {
  return {
    connected: false,
    keyId: null,
    issuerId: null,
    keyName: null,
    verifiedAt: null,
    storage: null,
    storageNote: null,
    offHere: false,
    where: null,
    canChooseComputers: false,
    ...overrides,
  };
}

/** The sentence every surface shows when the account's key is kept off this computer. */
export const APP_STORE_CONNECT_OFF_HERE =
  "App Store Connect is connected to your account, but turned off on this computer. Turn it on in Settings › Integrations › App Store Connect (Computers).";

/**
 * How long a Connect or Verify may take end to end: the first one on a
 * computer downloads asc (about 50 MB), then Apple's answer (asc's own limit
 * is 25 s). Transports wait a little longer so the answer still arrives.
 */
export const APP_STORE_CONNECT_CHECK_BUDGET_MS = 150_000;

/** One status line for every surface: "Key 9A8B7C6D5E", "Off on this computer", "Not connected". */
export function appStoreConnectSummary(status: AppStoreConnectStatus): { tone: "ok" | "neutral"; label: string } {
  if (status.offHere) return { tone: "neutral", label: "Off on this computer" };
  if (status.connected) return { tone: "ok", label: status.keyId ? `Key ${status.keyId}` : "Connected" };
  return { tone: "neutral", label: "Not connected" };
}
