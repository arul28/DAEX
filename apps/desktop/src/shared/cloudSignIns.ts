/** Cloud API keys may follow the account. Claude signs in separately on each computer. */
import { CLAUDE_PASS_KEY_PREFIX, type ProviderLoginProvider } from "./types/providerLogins";
import { BRAND } from "./brand";
import type { CloudClaudeAccount } from "./cloudClaude";
import { DAEX_CLOUD_WHERE_KEY, intersectWhereScopes, type WhereScope } from "./whereScope";

/**
 * The sentence for a Claude or Codex subscription that Cloud Chat (an SDK
 * route) cannot run: those run only in a CLI session on Cloud.
 */
export function cliOnlySubscriptionSentence(provider: string): string {
  return provider === "codex"
    ? `ChatGPT and Codex subscriptions on ${BRAND.CLOUD_NAME} can only run in a CLI session. Start a Codex CLI session or switch this chat to another model.`
    : `Claude subscriptions on ${BRAND.CLOUD_NAME} can only run in a CLI session. Start a Claude CLI session or switch this chat to another model.`;
}

/** Also recognize a refusal saved by a host before the current wording. */
export function isCloudSubscriptionRefusal(text: string): boolean {
  return text.includes(cliOnlySubscriptionSentence("claude")) || text.includes(cliOnlySubscriptionSentence("codex"))
    || /subscriptions on (?:DAEX|ADE) Cloud can only run in a CLI session/i.test(text);
}

/** Carry work restrictions across the Cloud boundary independently of who may approve a computer. */
export function cloudLaunchIsUnattended(request: {
  madeBy?: { kind: string; agent?: string };
  launch?: Record<string, unknown>;
}): boolean {
  const { madeBy, launch } = request;
  if (madeBy?.kind === "automation" || (madeBy?.kind === "agent" && madeBy.agent === "automation")) return true;
  if ((launch?.createdBy as { kind?: unknown } | undefined)?.kind === "automation") return true;
  const controls = (launch?.cli ?? (launch?.chat as { create?: unknown } | undefined)?.create) as
    { inheritedUnattended?: unknown; automationId?: unknown; automationRunId?: unknown; surface?: unknown } | undefined;
  return controls?.inheritedUnattended === true || controls?.surface === "automation"
    || Boolean(controls?.automationId || controls?.automationRunId);
}

/** A new computer cannot use an interactive subscription to run an unattended helper. */
export function unattendedCloudCliRefusal(provider: unknown, controls?: unknown): string | null {
  if (provider !== "claude" && provider !== "codex") return null;
  const route = controls as { presetId?: unknown; credentialId?: unknown } | undefined;
  if ([route?.presetId, route?.credentialId].some(id => typeof id === "string" && id.trim())) return null;
  return "Automations can't use a Claude or ChatGPT subscription, even in a CLI session. Choose an API key or another model before starting this worker.";
}

/** Cloud key ids, plus "claude" for legacy refusal and removal only. */
export type CloudSignInId =
  `claude-cloud-${string}` | "claude-setup" | "claude" | "codex" | "antigravity" | "droid" | "grok" | "copilot" | "devin" | "muse" | "qwen" | "openrouter";

export type CloudSignInSpec = {
  id: CloudSignInId;
  /** The providers it signs in, as the card names them. */
  label: string;
  /** The providers it signs in. OpenRouter's key is shared by OpenCode and Pi. */
  providers: readonly ProviderLoginProvider[];
  method: "key";
  /** The variable the brain on a cloud computer puts it in. */
  env: string;
  /** What the key is called where the person makes it. */
  keyName: string;
  /** Where the person makes the key. */
  keyUrl: string | null;
  /** One sentence the card shows under the row. */
  note: string;
};

export const CLOUD_SIGN_INS: readonly CloudSignInSpec[] = [
  {
    id: "codex",
    label: "Codex",
    providers: ["codex"],
    method: "key",
    env: "OPENAI_API_KEY",
    keyName: "OpenAI API key",
    keyUrl: "https://platform.openai.com/api-keys",
    // A ChatGPT sign-in can't be copied: each machine refreshes it, and
    // OpenAI then refuses the copies ("refresh token was already used").
    note: "Billed to your OpenAI API account. A ChatGPT sign-in can't be shared between machines, so sign in on the machine to use your plan.",
  },
  {
    id: "antigravity",
    label: "Antigravity",
    providers: ["antigravity"],
    method: "key",
    env: "GEMINI_API_KEY",
    keyName: "Gemini API key",
    keyUrl: "https://aistudio.google.com/apikey",
    note: "Billed to your Gemini API account. Google account sign-ins stay on each computer and take priority.",
  },
  {
    id: "droid",
    label: "Droid",
    providers: ["droid"],
    method: "key",
    env: "FACTORY_API_KEY",
    keyName: "Factory API key",
    keyUrl: "https://app.factory.ai/settings/api-keys",
    note: "Make an API key in your Factory settings.",
  },
  {
    id: "grok",
    label: "Grok Build",
    providers: ["grok"],
    method: "key",
    env: "XAI_API_KEY",
    keyName: "xAI API key",
    keyUrl: "https://console.x.ai",
    note: "Bills xAI API credit. Turn on use for new Cloud chats to use this key instead of the Grok Build login.",
  },
  {
    id: "copilot",
    label: "GitHub Copilot",
    providers: ["copilot"],
    method: "key",
    env: "COPILOT_GITHUB_TOKEN",
    keyName: "GitHub token",
    keyUrl: "https://github.com/settings/personal-access-tokens/new",
    note: "A fine-grained personal token with the Copilot Requests permission. Classic tokens don't work.",
  },
  {
    id: "devin",
    label: "Devin",
    providers: ["devin"],
    method: "key",
    env: "WINDSURF_API_KEY",
    keyName: "Windsurf API key",
    keyUrl: "https://windsurf.com/",
    note: "Devin signs in with your Windsurf API key.",
  },
  {
    id: "muse",
    label: "Muse",
    providers: ["muse"],
    method: "key",
    env: "META_API_KEY",
    keyName: "Meta API key",
    keyUrl: "https://dev.meta.ai",
    note: "Make an API key on Meta's developer site.",
  },
  {
    id: "qwen",
    label: "Qwen Code",
    providers: ["qwen"],
    method: "key",
    // Never in the brain's env: the cloud computer writes it into Qwen's own
    // settings.json (`applyQwenKey`), so it can't clash with the OpenAI key.
    env: "DASHSCOPE_API_KEY",
    keyName: "DashScope API key",
    keyUrl: "https://modelstudio.console.alibabacloud.com/",
    note: "Make an API key in Alibaba Cloud Model Studio. Qwen Code uses it for Qwen 3.5 Plus.",
  },
  {
    id: "openrouter",
    label: "OpenCode and Pi",
    providers: ["opencode", "pi"],
    method: "key",
    env: "OPENROUTER_API_KEY",
    keyName: "OpenRouter API key",
    keyUrl: "https://openrouter.ai/keys",
    note: "Both read an OpenRouter key. They also use the OpenAI and xAI keys above.",
  },
];

export function cloudSignInSpec(id: string): CloudSignInSpec | null {
  return CLOUD_SIGN_INS.find((spec) => spec.id === id) ?? null;
}

/** The saved ADE Cloud key (a pasted key, never Claude's token) that signs in `provider`, or null. */
export function cloudSignInKeyFor(provider: ProviderLoginProvider): CloudSignInId | null {
  return CLOUD_SIGN_INS.find((spec) => spec.providers.includes(provider))?.id ?? null;
}

/* ---- How the account vault stores them (the desktop, every brain and the account server share it) ---- */

/** Account-wide API keys and the legacy identifiers used by refusal and cleanup. */
export const CLOUD_SIGN_IN_VAULT_SCOPE = "all";
export const CLOUD_SIGN_IN_KEY_KIND = "integration";
export const CLAUDE_PASS_VAULT_KIND = "provider_login";
/** The single Claude item of older versions (kind `integration`); removed on request. */
export const LEGACY_CLAUDE_SIGN_IN_KEY = "cloud-claude-token";

export const CLAUDE_PASS_RETIRED = "Claude passes are retired. Sign in to Claude Code on each computer.";
export const CODEX_LOGIN_CARRY_RETIRED = "Codex logins are no longer shared across computers. Sign in to Codex on each computer.";
export const OPENCODE_LOGIN_CARRY_RETIRED = "OpenCode logins are no longer shared across computers. Sign in to OpenCode on each computer.";
export const ANTIGRAVITY_LOGIN_CARRY_RETIRED = "Antigravity logins are no longer shared across computers. Sign in to Antigravity on each computer.";
export const COPILOT_LOGIN_CARRY_RETIRED = "Copilot login copies are retired. Connect GitHub Copilot or use a fine-grained token.";
export const PROXY_LOGIN_CARRY_RETIRED = "Subscription proxy logins are retired and no longer shared across computers.";

/** Only sign-in records are retired. An API key or unrelated secret may also be named claude. */
export function isRetiredClaudeSignIn(kind: string, key: string): boolean {
  if (kind === CLAUDE_PASS_VAULT_KIND && key.startsWith("claude/")) return true;
  return (kind === CLAUDE_PASS_VAULT_KIND || kind === CLOUD_SIGN_IN_KEY_KIND)
    && (key.startsWith(CLAUDE_PASS_KEY_PREFIX) || key === LEGACY_CLAUDE_SIGN_IN_KEY || key === "claude");
}

/** Codex/ChatGPT subscription logins (`provider_login` `codex/...`) are retired. Saved OpenAI API keys (`integration`/`provider_api_key`) remain supported. */
export function isRetiredCodexSignIn(kind: string, key: string): boolean {
  return kind === CLAUDE_PASS_VAULT_KIND && key.startsWith("codex/");
}

/** Only the old OAuth copy. OpenCode's saved keys and Pi slots are separate. */
export function isRetiredOpenCodeSignIn(kind: string, key: string): boolean {
  return kind === CLAUDE_PASS_VAULT_KIND && key.startsWith("opencode/");
}

export function isRetiredAntigravitySignIn(kind: string, key: string): boolean {
  return kind === CLAUDE_PASS_VAULT_KIND && key.startsWith("antigravity/");
}

/** Legacy carried Copilot login copies (`provider_login` `copilot/...`) are retired. Fine-grained PATs (`integration`/`provider_api_key`) remain supported. */
export function isRetiredCopilotSignIn(kind: string, key: string): boolean {
  return kind === CLAUDE_PASS_VAULT_KIND && key.startsWith("copilot/");
}

/** Legacy subscription proxy logins (`provider_login` `proxy/...`) are retired. */
export function isRetiredProxySignIn(kind: string, key: string): boolean {
  return kind === CLAUDE_PASS_VAULT_KIND && key.startsWith("proxy/");
}

/** These login copies must be discarded even when an older vault still returns their values. */
export function isRetiredLoginCopy(kind: string, key: string): boolean {
  return isRetiredCodexSignIn(kind, key)
    || isRetiredOpenCodeSignIn(kind, key)
    || isRetiredAntigravitySignIn(kind, key)
    || isRetiredCopilotSignIn(kind, key)
    || isRetiredProxySignIn(kind, key);
}

/** The old Claude key remains addressable for removal. */
export function cloudSignInVaultKey(id: CloudSignInId): string {
  return id === "claude" ? LEGACY_CLAUDE_SIGN_IN_KEY : `cloud-key-${id}`;
}

/* ---- The one API key store (scope `all`, kind `provider_api_key`, apiKeyStore.ts) ---- */

export const CLOUD_KEY_API_STORE_KIND = "provider_api_key";

/**
 * The provider id each ADE Cloud key has in the one API key store. A key that
 * needs its own row goes to `<provider>#ade-cloud`.
 */
export const CLOUD_KEY_API_PROVIDER: Readonly<Record<string, string>> = {
  codex: "openai",
  antigravity: "antigravity-gemini",
  grok: "xai",
  openrouter: "openrouter",
  droid: "factory",
  devin: "devin-cli",
  muse: "meta",
  copilot: "copilot",
  qwen: "dashscope",
};

/**
 * New Gemini, Grok Build and Copilot Cloud saves always leave the computer default alone.
 * Always replace the dedicated row so removing it cannot uncover an older Cloud key.
 */
export function cloudKeyUsesDedicatedRow(id: string): boolean {
  return id === "antigravity" || id === "copilot" || id === "grok";
}

/** Older Cloud saves copied the PAT into an empty default without a scope.
 * Any explicit scope means the person manages that default independently. */
export function isLegacyCopilotMirror(held: string | null, value: unknown, where: unknown): boolean {
  return where == null && !!held && held === value;
}

/** These two legacy slots never granted a personal computer access, even before vault scopes existed. */
export function copilotCloudKeyScope(kind: string, key: string, where?: WhereScope | null): WhereScope | null {
  if ((kind === "integration" && key === "cloud-key-copilot")
    || (kind === CLOUD_KEY_API_STORE_KIND && key === "copilot#ade-cloud")) {
    return intersectWhereScopes({ mode: "only", machines: [DAEX_CLOUD_WHERE_KEY] }, where);
  }
  return null;
}

/** The provider's own row and the row reserved for Cloud. */
export function cloudKeyApiStoreRows(id: string): { own: string; cloud: string } | null {
  const provider = CLOUD_KEY_API_PROVIDER[id];
  return provider ? { own: provider, cloud: `${provider}#ade-cloud` } : null;
}

/** The one store's rows, as each caller reaches them. `read` answers undefined when the vault can't answer. */
export type CloudKeyApiStore = {
  read(key: string): Promise<string | null | undefined>;
  write(key: string, token: string): Promise<boolean>;
  remove(key: string): Promise<boolean>;
};

/**
 * Cloud computers read `<provider>#ade-cloud` first. Use that row for dedicated
 * keys and whenever the provider's default holds a different key. Otherwise
 * share the default. Return false when the store cannot read or write a row.
 */
export async function mirrorCloudKeyToApiStore(store: CloudKeyApiStore, id: string, token: string): Promise<boolean> {
  const rows = cloudKeyApiStoreRows(id);
  if (!rows) return true;
  if (cloudKeyUsesDedicatedRow(id)) return store.write(rows.cloud, token);
  const own = await store.read(rows.own);
  if (own === undefined) return false;
  if (own !== null && own !== token) return await store.write(rows.cloud, token);
  if (own !== token && !(await store.write(rows.own, token))) return false;
  // The provider's row holds this key now: an older copy beside it would shadow it on cloud computers.
  const beside = await store.read(rows.cloud);
  if (beside === undefined) return false;
  return beside === null || (await store.remove(rows.cloud));
}

/** Remove the Cloud row and, for providers that share the default, its matching copy. */
export async function unmirrorCloudKeyFromApiStore(store: CloudKeyApiStore, id: string, held: string | null): Promise<boolean> {
  const rows = cloudKeyApiStoreRows(id);
  if (!rows) return true;
  const beside = await store.read(rows.cloud);
  if (beside === undefined) return false;
  if (beside !== null && !(await store.remove(rows.cloud))) return false;
  if (!held || cloudKeyUsesDedicatedRow(id)) return true;
  const own = await store.read(rows.own);
  if (own === undefined) return false;
  return own !== held || (await store.remove(rows.own));
}

export function classicCopilotTokenProblem(provider: unknown, key: string): string | null {
  return provider === "copilot" && /^ghp_/i.test(key.trim())
    ? "Classic GitHub tokens (ghp_) don't work with Copilot. Use a fine-grained token (github_pat_) with the Copilot Requests permission."
    : null;
}

/** Validate pasted credentials before saving them to the account. */
export function cleanCloudCloudKey(raw: unknown, id: string): { ok: true; key: string } | { ok: false; message: string } {
  const key = typeof raw === "string" ? raw.trim() : "";
  const problem = classicCopilotTokenProblem(id, key);
  if (problem) return { ok: false, message: problem };
  if (!key) return { ok: false, message: "Paste the key first." };
  if (/\s/.test(key)) return { ok: false, message: "That has spaces in it. Paste only the key." };
  if (key.length < 8 || key.length > 4096) return { ok: false, message: "That doesn't look like a key. Paste only the key." };
  return { ok: true, key };
}

/** A pasted key's stored value. */
export type StoredCloudSignIn = { v: 1; token: string; savedAt: number; name?: string };

export function encodeCloudSignIn(token: string, savedAt: number, name?: string): string {
  const stored: StoredCloudSignIn = { v: 1, token, savedAt, ...(name ? { name } : {}) };
  return JSON.stringify(stored);
}

/** A stored key, its save time and the name a person gave it. Never throws. */
export function parseCloudSignIn(raw: unknown, accept: (token: string) => boolean = () => true): { token: string; savedAt: number | null; name?: string } | null {
  if (typeof raw !== "string" || !raw) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (parsed?.v !== 1 || typeof parsed.token !== "string" || !parsed.token || !accept(parsed.token)) return null;
    const at = parsed.savedAt ?? parsed.renewedAt ?? parsed.createdAt;
    return {
      token: parsed.token, savedAt: typeof at === "number" && Number.isFinite(at) ? at : null,
      ...(typeof parsed.name === "string" && parsed.name ? { name: parsed.name } : {}),
    };
  } catch {
    return null;
  }
}

/** Warn about keys with a provider-supplied expiry one week ahead. */
export const SIGN_IN_END_NOTICE_MS = 7 * 24 * 60 * 60_000;

export type CloudSignInEnd = {
  kind: "key";
  provider: ProviderLoginProvider;
  madeOnLabel: string | null;
  key: string;
  state: "ending" | "ended";
  email: string | null;
  expiresAt: number;
  endedAt: number | null;
  endsInDays: number;
  /** Other keys that are also due. */
  more: number;
  /** Dismissal lasts until the set of keys or their states changes. */
  fingerprint: string;
};

export type CloudSignInStatus = {
  /** One entry per sign-in, in `CLOUD_SIGN_INS` order. */
  saved: Array<{ id: CloudSignInId; saved: boolean; savedAt: number | null }>;
  /** The account could not be read, so `saved` is unknown. */
  unknown: boolean;
};

/** Account server's selected Cloud slot. No credential value or label crosses IPC. */
export type CloudProviderKeySummary = {
  id: string;
  saved: boolean;
  keyVersion?: string;
  rejectedAt?: string | null;
  useForCloudChats?: boolean;
  eligibleForExplicitUse?: boolean;
  eligibleForAutomaticUse?: boolean;
  /** Only on `claude-setup` (`CloudAccountSignIn.enabled` and `.accounts`). */
  enabled?: boolean;
  accounts?: CloudClaudeAccount[];
};
