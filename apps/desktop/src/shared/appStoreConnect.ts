import { normalizeWhereScope, whereAllowsMachine, type WhereScope } from "./whereScope";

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
/** Matches push-relay `MAX_VALUE_CHARS_BY_KIND` for `integration` items. */
export const APP_STORE_CONNECT_MAX_VAULT_VALUE_CHARS = 64_000;
/**
 * Companion vault key holding additional teams and per-project bindings.
 * Keeping extra teams separate from `appstore` guarantees older single-key
 * desktop versions cannot erase additional teams or bindings during Verify.
 */
export const APP_STORE_CONNECT_TEAMS_VAULT_KEY = "appstore_teams" as const;

/**
 * Where a signed-out computer keeps the key: its own encrypted credential
 * file, never synced. Signing in and connecting again moves it to the account.
 */
export const APP_STORE_CONNECT_DEVICE_KEY = "app-store-connect" as const;
/** Companion device key for additional teams and per-project bindings. */
export const APP_STORE_CONNECT_TEAMS_DEVICE_KEY = "app-store-connect-teams" as const;
/** Encrypted pending storage for a newly minted one-time Apple `.p8` key awaiting verification/save. */
export const APP_STORE_CONNECT_PENDING_DEVICE_KEY = "app-store-connect-pending" as const;
/**
 * Machine-local, user-only opt-in (default OFF) allowing `daex asc` to use this
 * computer's local `asc` login / Keychain / Apple web session instead of strict
 * `ASC_BYPASS_KEYCHAIN=1` + isolated config isolation. Never synced to the vault.
 */
export const APP_STORE_CONNECT_LOCAL_LOGIN_DEVICE_KEY = "app-store-connect-local-login" as const;

export type AppStoreConnectLocalWebSessionState =
  | "authenticated"
  | "expiring_soon"
  | "expired"
  | "not_signed_in"
  | "unknown";

/** Non-secret local Apple web-session status read from `asc web auth status`. */
export type AppStoreConnectLocalWebSessionStatus = {
  state: AppStoreConnectLocalWebSessionState;
  authenticated: boolean;
  /** ISO timestamp when the cached web session expires, when reported by `asc`. */
  expiresAt: string | null;
  /** ISO timestamp when the cached web session was last used, when reported by `asc`. */
  lastUsed: string | null;
  /** Whether local `asc` reports automatic web re-sign-in is enabled. */
  autoSignIn: boolean;
  /** ISO timestamp until which `asc` auto-sign-in cooldown is active, if any. */
  autoSignInPausedUntil: string | null;
  /** Plain-English one-line summary safe for CLI status & Settings (never contains secrets or email). */
  summary: string;
  /** ISO timestamp when this status was checked. */
  checkedAt: string;
};

/** The stored JSON value for a single App Store Connect team key. */
export type AppStoreConnectVaultCredential = {
  /** 10-character Apple Key ID, e.g. "9A8B7C6D5E". */
  keyId: string;
  /** The team's Issuer ID (a UUID). */
  issuerId: string;
  /** The whole `.p8` file, PKCS#8 PEM text. */
  privateKeyPem: string;
  /** A label for the key: the file name stem, when the person picked a file. */
  keyName?: string | null;
  /** Human-readable Apple Developer team name, when known (from Apple ID sign-in or user edit). */
  teamName?: string | null;
  /** ISO time of the last check that Apple accepted the key. */
  verifiedAt?: string;
};

/** One team inside a multi-team App Store Connect vault bundle. */
export type AppStoreConnectTeamCredential = AppStoreConnectVaultCredential & {
  /** Stable team identifier (normalized lowercase issuerId). */
  id: string;
};

/**
 * Full decoded vault payload at `all/integration/appstore`.
 *
 * 100% backwards-compatible with single-key readers (including the cloud
 * release builder): the default team is ALWAYS written at the top level
 * (`keyId`, `issuerId`, `privateKeyPem`, `keyName`, `verifiedAt`). Additional
 * teams live in `teams` and per-project overrides live in `projectTeams`.
 */
export type AppStoreConnectVaultBundle = {
  /** Team ID (`issuerId`) of the default account-wide team. */
  defaultTeamId: string;
  /** All connected teams (always at least 1, starting with the default team). */
  teams: AppStoreConnectTeamCredential[];
  /** Optional map of normalized project key -> team ID (`issuerId`). */
  projectTeams: Record<string, string>;
};

/** Public summary of one connected team (NEVER contains `privateKeyPem`). */
export type AppStoreConnectTeamSummary = {
  id: string;
  teamName: string | null;
  keyId: string;
  issuerId: string;
  keyName: string | null;
  verifiedAt: string | null;
  isDefault: boolean;
};

/** Apple ID 1-click onboarding state types (always local to the user's computer). */
export type AppleIdTwoFactorMethod = "auto" | "sms" | "security-key";

export type AppleIdTeamOption = {
  providerId?: number | null;
  publicProviderId: string;
  name: string;
};

/** The teams of an Apple ID sign-in not yet connected (issuer IDs compare case-insensitively). */
export function appleIdTeamsLeft(teams: readonly AppleIdTeamOption[] | undefined, connectedIssuerIds: readonly string[]): AppleIdTeamOption[] {
  const connected = new Set(connectedIssuerIds.map((id) => id.toLowerCase()));
  return (teams ?? []).filter((team) => !connected.has(team.publicProviderId.toLowerCase()));
}

export type AppleIdPhoneOption = {
  id: number;
  number: string;
};

export type AppleIdExistingKeyInfo = {
  keyId: string;
  name: string;
  roles: string[];
};

export type AppleIdCreatedKeyInfo = {
  keyId: string;
  issuerId: string;
  keyName: string;
  teamName?: string | null;
};

export type AppleIdSignInErrorKind =
  | "not_admin"
  | "locked"
  | "agreement_expired"
  | "bad_credentials"
  | "bad_2fa"
  | "security_key_required"
  | "no_team"
  | "network"
  | "timeout"
  | "unknown";

export type AppleIdSignInPhase =
  | "authenticating"
  | "needs_2fa"
  | "needs_phone"
  | "waiting_security_key"
  | "verifying_code"
  | "needs_team"
  | "checking_keys"
  | "existing_key"
  | "creating_key"
  | "verifying_key"
  | "completed"
  | "cancelled"
  | "error";

export type AppleIdSignInSnapshot = {
  sessionId: string;
  phase: AppleIdSignInPhase;
  method: AppleIdTwoFactorMethod;
  /** Masked phone hint when using SMS, e.g. "+1 •••• ••89". */
  phoneHint?: string | null;
  /** Available trusted phone numbers when `phase === "needs_phone"`. */
  phones?: AppleIdPhoneOption[];
  /** Available Apple Developer teams when `phase === "needs_team"`. */
  teams?: AppleIdTeamOption[];
  /** Selected team name, when known. */
  teamName?: string | null;
  /** Existing active DAEX key on the team when `phase === "existing_key"`. */
  existingKey?: AppleIdExistingKeyInfo | null;
  /** Newly created Apple key when verification/saving failed or was interrupted (for recovery/revocation). */
  createdKey?: AppleIdCreatedKeyInfo | null;
  /** Issuer ID / public provider ID when known (lets `.p8` fallback prefill). */
  issuerId?: string | null;
  /** Plain-English error message when `phase === "error"`. */
  error?: string | null;
  errorKind?: AppleIdSignInErrorKind | null;
  /** Whether switching to manual `.p8` is recommended for this error. */
  suggestManualP8?: boolean;
  /** Updated status when `phase === "completed"`. */
  status?: AppStoreConnectStatus | null;
  /**
   * Completed, and still signed in to Apple until this time, so another of
   * `teams` can be added without signing in again (`appleIdSelectTeam`).
   */
  addTeamUntil?: string | null;
  /** Issuer IDs this sign-in already connected (lowercase). */
  connectedTeamIds?: string[];
};

export type AppleIdSignInStartArgs = {
  appleId: string;
  password: string;
  method?: AppleIdTwoFactorMethod;
  phoneId?: number;
  securityKeyPin?: string;
  /** Optional project key to bind the newly connected team to. */
  projectKey?: string | null;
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

export type AppStoreConnectP8ConnectArgs = {
  keyId: string;
  issuerId: string;
  privateKeyPem: string;
  keyName?: string | null;
  teamName?: string | null;
  /** When true, keep existing teams and add/update this team instead of replacing all teams. */
  addTeam?: boolean;
  /** Optional project key to bind this team to upon connecting. */
  projectKey?: string | null;
  /** When true while signed in, explicitly migrate existing device-only teams and bindings into the account. */
  migrateDeviceKeys?: boolean;
  pendingKeyId?: null;
};

export type AppStoreConnectPendingConnectArgs = {
  /** Recover and verify a previously minted pending key stored encrypted on this computer by Key ID. */
  pendingKeyId: string;
  addTeam?: boolean;
  projectKey?: string | null;
  migrateDeviceKeys?: boolean;
};

export type AppStoreConnectConnectArgs = AppStoreConnectP8ConnectArgs | AppStoreConnectPendingConnectArgs;

/** Safe public summary of a newly minted key preserved encrypted on this computer pending recovery. Never includes privateKeyPem. */
export type AppStoreConnectPendingKeySummary = {
  keyId: string;
  issuerId: string;
  keyName: string | null;
  teamName: string | null;
  createdAt: string;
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
  const teamName = text(args.teamName).trim().slice(0, 120) || null;
  return {
    ok: true,
    value: {
      keyId: keyId.value,
      issuerId: issuerId.value,
      privateKeyPem: pem.value,
      keyName,
      ...(teamName ? { teamName } : {}),
    },
  };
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

export function normalizeAppStoreConnectTeamId(issuerId: string): string {
  return issuerId.trim().toLowerCase();
}

/**
 * Canonical project scope key for App Store Connect project-team bindings.
 * Normalizes `local:` Windows backslashes and trailing slashes so Settings and
 * `daex asc` always agree across platforms and still match legacy entries.
 */
export function normalizeAppStoreConnectProjectKey(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed.toLowerCase().startsWith("local:")) {
    const body = trimmed.slice(6).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
    return body ? `local:${body}` : "";
  }
  return trimmed.toLowerCase();
}

function decodeCredentialRecord(record: Record<string, unknown>): AppStoreConnectVaultCredential | null {
  const keyIdCheck = normalizeAppStoreConnectKeyId(typeof record.keyId === "string" ? record.keyId : "");
  const issuerIdCheck = normalizeAppStoreConnectIssuerId(typeof record.issuerId === "string" ? record.issuerId : "");
  const pemCheck = normalizeAppStoreConnectPem(typeof record.privateKeyPem === "string" ? record.privateKeyPem : "");
  if (!keyIdCheck.ok || !issuerIdCheck.ok || !pemCheck.ok) return null;
  const teamName = typeof record.teamName === "string" && record.teamName.trim() ? record.teamName.trim() : null;
  return {
    keyId: keyIdCheck.value,
    issuerId: issuerIdCheck.value,
    privateKeyPem: pemCheck.value,
    keyName: typeof record.keyName === "string" && record.keyName.trim() ? record.keyName.trim() : null,
    ...(teamName ? { teamName } : {}),
    ...(typeof record.verifiedAt === "string" && record.verifiedAt ? { verifiedAt: record.verifiedAt } : {}),
  };
}

export function encodeAppStoreConnectCredential(credential: AppStoreConnectVaultCredential): string {
  return JSON.stringify({
    keyId: credential.keyId,
    issuerId: credential.issuerId,
    privateKeyPem: credential.privateKeyPem,
    keyName: credential.keyName ?? null,
    ...(credential.teamName ? { teamName: credential.teamName } : {}),
    ...(credential.verifiedAt ? { verifiedAt: credential.verifiedAt } : {}),
  });
}

export type AppStoreConnectTeamsAddon = {
  version: 1;
  primaryTeamId?: string | null;
  primaryKeyId?: string | null;
  primaryTeamName?: string | null;
  teams: AppStoreConnectTeamCredential[];
  projectTeams: Record<string, string>;
};

/**
 * Encodes the companion `appstore_teams` payload holding all connected teams
 * and per-project bindings. Storing all teams (including the default team)
 * guarantees that a partial two-row update (e.g. `setDefaultTeam` failing CAS
 * on `appstore` after writing `appstore_teams`) can NEVER drop a team, while
 * `primaryTeamId` + team membership lets merge ignore an orphaned companion
 * left behind after a legacy single-key disconnect + unrelated reconnect.
 * Returns `null` when only a single team is connected with no project bindings.
 */
export function encodeAppStoreConnectTeamsAddon(bundle: AppStoreConnectVaultBundle): string | null {
  const primary = bundle.teams.find((t) => t.id === bundle.defaultTeamId) ?? bundle.teams[0];
  if (!primary) return null;
  const orderedTeams = [primary, ...bundle.teams.filter((t) => t.id !== primary.id)];
  const validTeamIds = new Set(orderedTeams.map((t) => t.id));
  const cleanBindings: Record<string, string> = {};
  for (const [projectKey, teamId] of Object.entries(bundle.projectTeams ?? {})) {
    const k = normalizeAppStoreConnectProjectKey(projectKey);
    const v = normalizeAppStoreConnectTeamId(teamId);
    if (k && validTeamIds.has(v)) cleanBindings[k] = v;
  }
  if (orderedTeams.length <= 1 && Object.keys(cleanBindings).length === 0) return null;
  return JSON.stringify({
    version: 1,
    primaryTeamId: primary.id,
    primaryKeyId: primary.keyId,
    ...(primary.teamName ? { primaryTeamName: primary.teamName } : {}),
    teams: orderedTeams.map((team) => ({
      id: team.id,
      keyId: team.keyId,
      issuerId: team.issuerId,
      privateKeyPem: team.privateKeyPem,
      keyName: team.keyName ?? null,
      ...(team.teamName ? { teamName: team.teamName } : {}),
      ...(team.verifiedAt ? { verifiedAt: team.verifiedAt } : {}),
    })),
    ...(Object.keys(cleanBindings).length > 0 ? { projectTeams: cleanBindings } : {}),
  });
}

export function decodeAppStoreConnectTeamsAddon(raw: string | null | undefined): AppStoreConnectTeamsAddon | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (record.version !== 1) return null;
  if (!Array.isArray(record.teams)) return null;
  const teamsById = new Map<string, AppStoreConnectTeamCredential>();
  for (const entry of record.teams) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
    const decoded = decodeCredentialRecord(entry as Record<string, unknown>);
    if (!decoded) return null;
    const id = normalizeAppStoreConnectTeamId(decoded.issuerId);
    if (!teamsById.has(id)) teamsById.set(id, { ...decoded, id });
  }
  const projectTeams: Record<string, string> = {};
  if (record.projectTeams !== undefined) {
    if (!record.projectTeams || typeof record.projectTeams !== "object" || Array.isArray(record.projectTeams)) {
      return null;
    }
    for (const [projectKey, teamId] of Object.entries(record.projectTeams as Record<string, unknown>)) {
      if (typeof teamId !== "string" || !teamId.trim()) return null;
      const k = normalizeAppStoreConnectProjectKey(projectKey);
      const v = normalizeAppStoreConnectTeamId(teamId);
      if (!k || !v) return null;
      projectTeams[k] = v;
    }
  }
  const primaryTeamId = typeof record.primaryTeamId === "string" && record.primaryTeamId.trim()
    ? normalizeAppStoreConnectTeamId(record.primaryTeamId)
    : null;
  const primaryKeyId = typeof record.primaryKeyId === "string" && record.primaryKeyId.trim()
    ? record.primaryKeyId.trim().toUpperCase()
    : null;
  const primaryTeamName = typeof record.primaryTeamName === "string" && record.primaryTeamName.trim()
    ? record.primaryTeamName.trim()
    : null;
  return {
    version: 1,
    primaryTeamId,
    primaryKeyId,
    primaryTeamName,
    teams: [...teamsById.values()],
    projectTeams,
  };
}

/** True when a primary `appstore` row still uses the pre-split combined multi-team format. */
export function isLegacyCombinedAppStoreConnectPayload(raw: string | null | undefined): boolean {
  if (!raw) return false;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    const hasTeams = Array.isArray(parsed.teams) && parsed.teams.length > 1;
    const hasBindings = Boolean(
      parsed.projectTeams
      && typeof parsed.projectTeams === "object"
      && !Array.isArray(parsed.projectTeams)
      && Object.keys(parsed.projectTeams as Record<string, unknown>).length > 0,
    );
    return hasTeams || hasBindings;
  } catch {
    return false;
  }
}

/**
 * Merges the primary `appstore` entry (always authoritative for the default
 * team, including any single-key Verify update from an older desktop client)
 * with the optional companion `appstore_teams` entry.
 *
 * If an older desktop client disconnected `appstore` and later connected an
 * unrelated team without clearing `appstore_teams`, the primary team is absent
 * from `addon.primaryTeamId` and `addon.teams`, so the orphaned companion is
 * ignored rather than resurrecting disconnected teams.
 */
export function mergeAppStoreConnectVaultParts(
  primaryRaw: string | null | undefined,
  teamsRaw: string | null | undefined,
): AppStoreConnectVaultBundle | null {
  const primaryBundle = decodeAppStoreConnectVaultBundle(primaryRaw);
  if (!primaryBundle) return null;
  const addon = decodeAppStoreConnectTeamsAddon(teamsRaw);
  if (!addon) return primaryBundle;

  const primaryTeam = primaryBundle.teams.find((t) => t.id === primaryBundle.defaultTeamId) ?? primaryBundle.teams[0]!;
  // Verify the primary row's exact (teamId, keyId) belongs to this companion:
  // older desktop clients running Verify only update `verifiedAt` (never `keyId`),
  // while a legacy disconnect + reconnect to the same issuer with a new key changes
  // `keyId` and therefore ignores the orphaned companion cleanly.
  const addonEntryForPrimary = addon.teams.find((team) => team.id === primaryTeam.id) ?? null;
  const primaryKeyMatchesHeader = !addon.primaryKeyId
    || addon.primaryTeamId !== primaryTeam.id
    || addon.primaryKeyId === primaryTeam.keyId;
  const primaryBelongsToAddon = primaryKeyMatchesHeader && (
    addonEntryForPrimary
      ? addonEntryForPrimary.keyId === primaryTeam.keyId
      : (addon.primaryTeamId === primaryTeam.id && addon.primaryKeyId === primaryTeam.keyId)
  );
  if (!primaryBelongsToAddon) {
    return primaryBundle;
  }

  const teamsById = new Map<string, AppStoreConnectTeamCredential>();
  for (const team of primaryBundle.teams) {
    const addonSame = addon.teams.find((candidate) => candidate.id === team.id);
    const restoredName = !team.teamName
      ? (addonSame?.teamName
        ?? (team.id === primaryBundle.defaultTeamId && addon.primaryTeamId === team.id ? addon.primaryTeamName : null)
        ?? null)
      : team.teamName;
    teamsById.set(team.id, restoredName ? { ...team, teamName: restoredName } : team);
  }
  for (const extra of addon.teams) {
    if (!teamsById.has(extra.id)) {
      teamsById.set(extra.id, extra);
    }
  }
  const projectTeams: Record<string, string> = {};
  for (const [k, v] of Object.entries(primaryBundle.projectTeams)) {
    const nk = normalizeAppStoreConnectProjectKey(k);
    if (nk && teamsById.has(v)) projectTeams[nk] = v;
  }
  for (const [k, v] of Object.entries(addon.projectTeams)) {
    const nk = normalizeAppStoreConnectProjectKey(k);
    if (nk && teamsById.has(v)) projectTeams[nk] = v;
  }
  return {
    defaultTeamId: primaryBundle.defaultTeamId,
    teams: [...teamsById.values()],
    projectTeams,
  };
}

/**
 * Encodes a single- or multi-team vault bundle while staying 100% compatible
 * with the legacy single-key JSON shape (top-level `keyId`, `issuerId`,
 * `privateKeyPem`, `keyName`, `verifiedAt` always hold the default team).
 */
export function encodeAppStoreConnectVaultBundle(bundle: AppStoreConnectVaultBundle): string {
  const primary = bundle.teams.find((t) => t.id === bundle.defaultTeamId) ?? bundle.teams[0];
  if (!primary) throw new Error("App Store Connect bundle must contain at least one team.");
  const orderedTeams = [primary, ...bundle.teams.filter((t) => t.id !== primary.id)];
  const validTeamIds = new Set(orderedTeams.map((t) => t.id));
  const cleanBindings: Record<string, string> = {};
  for (const [projectKey, teamId] of Object.entries(bundle.projectTeams ?? {})) {
    const k = normalizeAppStoreConnectProjectKey(projectKey);
    const v = normalizeAppStoreConnectTeamId(teamId);
    if (k && validTeamIds.has(v)) cleanBindings[k] = v;
  }
  const hasMultipleTeams = orderedTeams.length > 1;
  const hasBindings = Object.keys(cleanBindings).length > 0;
  return JSON.stringify({
    keyId: primary.keyId,
    issuerId: primary.issuerId,
    privateKeyPem: primary.privateKeyPem,
    keyName: primary.keyName ?? null,
    ...(primary.teamName ? { teamName: primary.teamName } : {}),
    ...(primary.verifiedAt ? { verifiedAt: primary.verifiedAt } : {}),
    ...(hasMultipleTeams
      ? {
          teams: orderedTeams.map((team) => ({
            id: team.id,
            keyId: team.keyId,
            issuerId: team.issuerId,
            privateKeyPem: team.privateKeyPem,
            keyName: team.keyName ?? null,
            ...(team.teamName ? { teamName: team.teamName } : {}),
            ...(team.verifiedAt ? { verifiedAt: team.verifiedAt } : {}),
          })),
        }
      : {}),
    ...(hasBindings ? { projectTeams: cleanBindings } : {}),
  });
}

/** The stored default team value, or null for anything that is not a whole credential. */
export function decodeAppStoreConnectCredential(raw: string | null | undefined): AppStoreConnectVaultCredential | null {
  const bundle = decodeAppStoreConnectVaultBundle(raw);
  if (!bundle) return null;
  const primary = bundle.teams.find((t) => t.id === bundle.defaultTeamId) ?? bundle.teams[0];
  if (!primary) return null;
  return {
    keyId: primary.keyId,
    issuerId: primary.issuerId,
    privateKeyPem: primary.privateKeyPem,
    keyName: primary.keyName ?? null,
    ...(primary.teamName ? { teamName: primary.teamName } : {}),
    ...(primary.verifiedAt ? { verifiedAt: primary.verifiedAt } : {}),
  };
}

/** Decodes either a legacy single-key JSON entry or a multi-team vault bundle. */
export function decodeAppStoreConnectVaultBundle(raw: string | null | undefined): AppStoreConnectVaultBundle | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const top = decodeCredentialRecord(record);
  const teamsById = new Map<string, AppStoreConnectTeamCredential>();
  if (top) {
    const id = normalizeAppStoreConnectTeamId(top.issuerId);
    teamsById.set(id, { ...top, id });
  }
  if (Array.isArray(record.teams)) {
    for (const entry of record.teams) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const decoded = decodeCredentialRecord(entry as Record<string, unknown>);
      if (!decoded) continue;
      const id = normalizeAppStoreConnectTeamId(decoded.issuerId);
      if (!teamsById.has(id)) teamsById.set(id, { ...decoded, id });
    }
  }
  const teams = [...teamsById.values()];
  if (teams.length === 0) return null;
  const defaultTeamId = top ? normalizeAppStoreConnectTeamId(top.issuerId) : teams[0]!.id;
  const projectTeams: Record<string, string> = {};
  if (record.projectTeams && typeof record.projectTeams === "object" && !Array.isArray(record.projectTeams)) {
    for (const [projectKey, teamId] of Object.entries(record.projectTeams as Record<string, unknown>)) {
      if (typeof teamId !== "string") continue;
      const normalizedKey = normalizeAppStoreConnectProjectKey(projectKey);
      const normalizedTeamId = normalizeAppStoreConnectTeamId(teamId);
      if (normalizedKey && teamsById.has(normalizedTeamId)) {
        projectTeams[normalizedKey] = normalizedTeamId;
      }
    }
  }
  return { defaultTeamId, teams, projectTeams };
}

export type ResolveAppStoreConnectTeamResult =
  | { ok: true; team: AppStoreConnectTeamCredential }
  | { ok: false; reason: "not_found" | "ambiguous"; matches: AppStoreConnectTeamCredential[] };

/**
 * Picks the team credential to use for a command:
 * 1. Explicit `teamSelector` (exact match on team id/issuerId, keyId, or teamName;
 *    else unambiguous substring match on teamName). Never silently falls back to
 *    the default team when an explicit selector matches zero or multiple teams.
 * 2. Per-project binding matching any of `projectKeys`
 * 3. Account default team
 */
export function resolveAppStoreConnectTeam(
  bundle: AppStoreConnectVaultBundle,
  options?: { teamSelector?: string | null; projectKeys?: readonly string[] },
): ResolveAppStoreConnectTeamResult {
  const selector = options?.teamSelector?.trim().toLowerCase();
  if (selector) {
    const exact = bundle.teams.filter(
      (team) =>
        team.id.toLowerCase() === selector
        || team.keyId.toLowerCase() === selector
        || (team.teamName && team.teamName.toLowerCase() === selector),
    );
    if (exact.length === 1) return { ok: true, team: exact[0]! };
    if (exact.length > 1) return { ok: false, reason: "ambiguous", matches: exact };
    const partial = bundle.teams.filter(
      (team) => team.teamName && team.teamName.toLowerCase().includes(selector),
    );
    if (partial.length === 1) return { ok: true, team: partial[0]! };
    if (partial.length > 1) return { ok: false, reason: "ambiguous", matches: partial };
    return { ok: false, reason: "not_found", matches: bundle.teams };
  }
  for (const key of options?.projectKeys ?? []) {
    const trimmed = key.trim();
    const normalized = normalizeAppStoreConnectProjectKey(trimmed);
    let boundTeamId = bundle.projectTeams[trimmed] ?? (normalized ? bundle.projectTeams[normalized] : undefined);
    if (!boundTeamId && normalized) {
      for (const [storedKey, storedTeamId] of Object.entries(bundle.projectTeams)) {
        if (normalizeAppStoreConnectProjectKey(storedKey) === normalized) {
          boundTeamId = storedTeamId;
          break;
        }
      }
    }
    if (!boundTeamId) continue;
    const bound = bundle.teams.find((team) => team.id === boundTeamId);
    if (bound) return { ok: true, team: bound };
  }
  return { ok: true, team: bundle.teams.find((team) => team.id === bundle.defaultTeamId) ?? bundle.teams[0]! };
}

export function bundleToTeamSummaries(bundle: AppStoreConnectVaultBundle): AppStoreConnectTeamSummary[] {
  return bundle.teams.map((team) => ({
    id: team.id,
    teamName: team.teamName ?? null,
    keyId: team.keyId,
    issuerId: team.issuerId,
    keyName: team.keyName ?? null,
    verifiedAt: team.verifiedAt ?? null,
    isDefault: team.id === bundle.defaultTeamId,
  }));
}

/** Cloud builds use the account key only on computers allowed by its scope. */
export function appStoreConnectAllowsCloud(status: { storage?: unknown; where?: unknown }): boolean {
  return status.storage !== "device" && whereAllowsMachine(normalizeWhereScope(status.where), null, true);
}

/** What Settings, the phone and `daex integrations status` show. Never the key. */
export type AppStoreConnectStatus = {
  connected: boolean;
  keyId: string | null;
  issuerId: string | null;
  keyName: string | null;
  teamName?: string | null;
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
  /** All connected teams (never contains privateKeyPem). */
  teams?: AppStoreConnectTeamSummary[];
  /** Per-project team bindings (`projectKey -> teamId`). */
  projectTeams?: Record<string, string>;
  /** Lightweight count of visible apps returned by the last check, when known. */
  appsCount?: number | null;
  /** Newly minted keys preserved encrypted on this computer after an incomplete save/verify, available for recovery. */
  pendingKeys?: AppStoreConnectPendingKeySummary[];
  /**
   * User-only per-computer opt-in (default false): when true, `daex asc` may use
   * this computer's local `asc` login / Keychain / web session instead of strict
   * `ASC_BYPASS_KEYCHAIN=1` isolation.
   */
  allowLocalAscLogin?: boolean;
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
    teamName: null,
    verifiedAt: null,
    storage: null,
    storageNote: null,
    offHere: false,
    where: null,
    canChooseComputers: false,
    teams: [],
    projectTeams: {},
    appsCount: null,
    allowLocalAscLogin: false,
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

/** One status line for every surface: team name / "2 teams" / "Key 9A8B7C6D5E", "Off on this computer", "Not connected". */
export function appStoreConnectSummary(status: AppStoreConnectStatus): { tone: "ok" | "neutral"; label: string } {
  if (status.offHere) return { tone: "neutral", label: "Off on this computer" };
  if (status.connected) {
    const teamCount = status.teams?.length ?? 0;
    if (teamCount > 1) return { tone: "ok", label: `${teamCount} teams` };
    if (status.teamName?.trim()) return { tone: "ok", label: status.teamName.trim() };
    return { tone: "ok", label: status.keyId ? `Key ${status.keyId}` : "Connected" };
  }
  if (status.allowLocalAscLogin) return { tone: "ok", label: "Local asc login" };
  return { tone: "neutral", label: "Not connected" };
}
