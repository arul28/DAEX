import { reportBrainServiceProblem } from "../../sentry/brainServiceProblem";
import { isClaudePromptCacheTtl, type ClaudePromptCacheTtl } from "../../../../desktop/src/shared/claudePromptCache";
import { normalizeCompactionSettings, type ProviderCompactionSettings } from "../../../../desktop/src/shared/compactionSettings";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { writeFileAtomic } from "../../../../desktop/src/main/services/state/durableFile";
import {
  claudeConfigHome,
  codexConfigHome,
} from "../../../../desktop/src/main/services/shared/providerConfigHomes";
import { pathKey, pathsEqual } from "../../../../desktop/src/main/services/shared/pathCompare";
import { isAdeProviderHomePath } from "../../../../desktop/src/shared/parentAgentEnv";
import { isClaudePassAccountId, isClaudePassKey } from "../../../../desktop/src/shared/types/providerLogins";
import { BRAND } from "../../../../desktop/src/shared/brand";
import { planAccountProvider, type PlanProvider } from "../../../../desktop/src/shared/providerPlans";
import { claudeCredentialsFileHasLogin } from "../../../../desktop/src/main/services/ai/providerCredentialSources";
import { codexHomeSignedInByDaex, codexPlanHomes, type CloudCodexPlans } from "../../../../desktop/src/main/services/adeCloud/cloudCodexPlan";
import type { SavedPlans } from "../../../../desktop/src/main/services/adeCloud/providerPlanSwitch";
import { OWN_LOGIN_CODE_PATTERN, ownLoginCode, ownLoginIdentity } from "../../../../desktop/src/main/services/providerLogins/removedOwnLogins";
import { harnessAccountProviderLabel } from "../../../../desktop/src/shared/harnessPresets";
import { resolveMachineAdeDir } from "../projects/machineLayout";
import {
  ensurePrivateDirectory,
  type WindowsAclRunner,
} from "../../lib/trustedWindowsTools";
import {
  readClaudeAccount,
  readCodexAccount,
  type ProviderAccountIdentity,
} from "../../../../desktop/src/main/services/usage/providerAccountIdentity";
import { providerInstanceLaunchEnv } from "../../../../desktop/src/shared/cliLaunch";
import { shouldIsolateEmbeddedProviderLogins } from "../../../../desktop/src/shared/providerLoginIsolation";
import { resolveClaudeCodeExecutable } from "../../../../desktop/src/main/services/ai/claudeCodeExecutable";
import { resolveCodexExecutable } from "../../../../desktop/src/main/services/ai/codexExecutable";
import {
  CLAUDE_MAIN_PROMPT_CACHE_TTL_ENV,
  CLAUDE_SUBAGENT_PROMPT_CACHE_TTL_ENV,
  DEFAULT_PROVIDER_INSTANCE_SETTINGS,
  PROVIDER_INSTANCE_ENV_KEY,
  PROVIDER_INSTANCE_PROVIDERS,
  defaultProviderInstanceId,
  isDefaultProviderInstanceId,
  isProviderInstanceProvider,
  normalizeProviderInstanceAccent,
  providerAccountName,
  providerLoginKey,
  type ProviderInstance,
  type ProviderInstanceLoginCommand,
  type ProviderInstanceProvider,
  type ProviderInstanceRegistry,
  type ProviderInstanceReplacedAccount,
  type ProviderInstanceSettings,
  type ProviderInstanceSettingsPatch,
  sameProviderEmail as sameEmail,
} from "../../../../desktop/src/shared/types/providerInstances";

/**
 * The machine's provider accounts, as one JSON file beside `projects.json`.
 *
 * Why a file and not a table: every SQLite table with a primary key in this repo
 * auto-becomes a cr-sqlite CRR and replicates to every paired device (see
 * `kvDb.ts`, `LOCAL_ONLY_CRR_EXCLUDED_TABLES`). An account registry names
 * directories on THIS machine — a path that exists on the laptop is meaningless
 * on the phone, and replicating it would hand every peer a list of config homes
 * it cannot open. The registry is machine-local by nature, so it lives where the
 * other machine-local facts live.
 *
 * What is NOT in this file: credentials. An instance is a directory path plus an
 * id; the provider CLI writes its own tokens inside that directory and ADE
 * never reads or copies them. That is also why `remove` deletes nothing on disk.
 */

const REGISTRY_FILE_NAME = "provider-instances.json";
const REGISTRY_VERSION = 1;
const INSTANCE_HOMES_DIR = "provider-homes";
const MAX_LABEL_LENGTH = 60;

/**
 * The default instance predates the registry — it is whatever login the machine
 * already had — so it has no real creation time. The epoch is the honest stamp
 * and it sorts the default first, which is the order every surface wants.
 */
const DEFAULT_INSTANCE_CREATED_AT = new Date(0).toISOString();

type StoredInstance = {
  nickname?: string;
  previouslySignedIn?: true;
  compaction?: ProviderCompactionSettings;
  subagentPromptCacheTtl?: "1h";
  mainPromptCacheTtl?: ClaudePromptCacheTtl;
  onExtraUsage?: "stop";
  id: string;
  provider: ProviderInstanceProvider;
  label: string;
  accentColor?: string;
  configHome: string;
  createdAt: string;
  account?: { email?: string; plan?: string; id?: string };
  claudeLoginEndsAt?: string;
  /** The login this config home held before a different one replaced it. */
  replacedAccount?: ProviderInstanceReplacedAccount;
  /** Legacy metadata retained until startup migrates the account and its history. */
  cloudPass?: StoredCloudPass;
  /**
   * The base account only: the login in the machine's own config home is one
   * the person removed from DAEX here (`removedOwnLogins`). Its email is not
   * kept while this is set.
   */
  ownLoginRemoved?: true;
  /**
   * An empty account "Remove login" added because no other account was here,
   * so chats ask for a sign-in. "Use again" drops it while it is still empty.
   */
  ownLoginStandIn?: true;
};

/** `connectionSignals()`: the accounts' part of the provider status line. */
export type ProviderConnectionSignals = {
  signedInAccountProviders: ReadonlySet<string>;
  brokenDefaultProviders: ReadonlySet<string>;
  removedDefaultProviders: ReadonlySet<string>;
};

/** Keep only the metadata needed to migrate chats to a native account. */
type StoredCloudPass = { email: string | null };

function decodeCloudPass(value: unknown): StoredCloudPass | undefined {
  if (!isRecord(value)) return undefined;
  const key = trimmedString(value.key);
  if (!key || !isClaudePassKey(key) || typeof value.expiresAt !== "number" || !Number.isFinite(value.expiresAt)) return undefined;
  return { email: trimmedString(value.email) ?? null };
}

type RegistryFile = {
  version: number;
  instances: StoredInstance[];
  /** Per provider, which instance id is the default. Absent = the base identity. */
  defaults: Partial<Record<ProviderInstanceProvider, string>>;
  settings: Partial<Record<ProviderInstanceProvider, ProviderInstanceSettings>>;
  /** Preset ids explicitly bound to this machine; absent on older registries. */
  presetBindings: string[];
  /** Accounts removed here; their config homes, and the chats' threads in them, stay on disk. */
  removed: RemovedInstanceRecord[];
  /**
   * Logins in the machine's own config home that the person removed from
   * DAEX here ("Remove login"): one-way codes of the login's email
   * (`ownLoginCode`), never the email itself, so the file keeps no trace of
   * whose login it was. A login whose code is here is not listed or used.
   */
  removedOwnLogins: Partial<Record<ProviderInstanceProvider, RemovedOwnLogin[]>>;
  /**
   * Codes "Use again" took out of `removedOwnLogins`, until the sign-in
   * sync takes them out of the account's list too (`restoredOwnLoginCodes`).
   */
  restoredOwnLogins: Partial<Record<ProviderInstanceProvider, RemovedOwnLogin[]>>;
  /**
   * On a DAEX Cloud computer: the Claude and Codex accounts whose sign-in is
   * saved on the DAEX account, with each one's name (`syncSavedPlans`). Never
   * a token.
   */
  cloudTokens: Record<string, string>;
};

type RemovedOwnLogin = { code: string; removedAt: string };

/**
 * Bounded: a shared computer has a handful of other people's logins at most.
 * This computer's list; the account-wide list (`removedOwnLogins.ts`) keeps more.
 */
const MAX_REMOVED_OWN_LOGINS = 20;

function decodeRemovedOwnLogins(value: unknown): RegistryFile["removedOwnLogins"] {
  const out: RegistryFile["removedOwnLogins"] = {};
  if (!isRecord(value)) return out;
  for (const provider of PROVIDER_INSTANCE_PROVIDERS) {
    const entries = Array.isArray(value[provider]) ? value[provider] as unknown[] : [];
    const decoded = entries.flatMap((entry): RemovedOwnLogin[] => {
      if (!isRecord(entry)) return [];
      const code = trimmedString(entry.code);
      if (!code || !OWN_LOGIN_CODE_PATTERN.test(code)) return [];
      return [{ code, removedAt: trimmedString(entry.removedAt) ?? DEFAULT_INSTANCE_CREATED_AT }];
    });
    if (decoded.length) out[provider] = decoded.slice(-MAX_REMOVED_OWN_LOGINS);
  }
  return out;
}

/**
 * What the registry keeps of a removed account: where its config home is and
 * what it was called, so a chat still pointing at it can find its
 * conversation there and say which account it left. Never a credential.
 */
type RemovedInstanceRecord = {
  id: string;
  provider: ProviderInstanceProvider;
  label: string;
  configHome: string;
  removedAt: string;
};

/** Bounded so a machine that adds and removes accounts for years keeps a small file. */
const MAX_REMOVED_RECORDS = 50;

/**
 * One config home a chat's provider thread can be in: a listed account, a
 * removed one, or an account folder on disk the registry no longer names
 * (removed before removals were recorded).
 */
export type ProviderConversationHome = {
  id: string;
  label: string;
  configHome: string;
  removed: boolean;
};

function decodeRemovedRecord(value: unknown): RemovedInstanceRecord | null {
  if (!isRecord(value)) return null;
  const id = trimmedString(value.id);
  const provider = value.provider;
  const configHome = trimmedString(value.configHome);
  if (!id || !isProviderInstanceProvider(provider) || !configHome) return null;
  return {
    id,
    provider,
    label: trimmedString(value.label) ?? id,
    configHome,
    removedAt: trimmedString(value.removedAt) ?? DEFAULT_INSTANCE_CREATED_AT,
  };
}

export type ProviderInstanceStoreChange = {
  reason:
    | "create"
    | "remove"
    | "rename"
    | "setDefault"
    | "setAccent"
    | "setSettings"
    | "refresh"
    | "login"
    | "dismissReplaced"
    | "removeOwnLogin"
    | "restoreOwnLogin";
  provider?: ProviderInstanceProvider;
  instanceId?: string;
};

export type CreateProviderInstanceStoreOptions = {
  /** The machine ADE directory (`~/.ade` or `ADE_HOME`). */
  adeDir: string;
  /** Injectable for tests; production reads the real environment. */
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  now?: () => Date;
  /** Injectable account readers so a test never needs a real provider login. */
  readAccount?: (
    provider: ProviderInstanceProvider,
    configHome: string,
  ) => Promise<{ email?: string; plan?: string; id?: string }>;
  /** Injectable binary resolution; production uses the shared CLI resolvers. */
  resolveBinary?: (provider: ProviderInstanceProvider) => string;
  /** Injectable security seams; production applies the current Windows ACL. */
  platform?: NodeJS.Platform;
  aclRunner?: WindowsAclRunner;
  currentWindowsUser?: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function trimmedString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length ? value.trim() : undefined;
}

/** Ids appear in paths and on the CLI, so they stay to `[a-z0-9-]`. */
function slugForLabel(label: string): string {
  const slug = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24);
  return slug.length ? slug : "account";
}

/**
 * The account a Claude or Codex chat runs on: its recorded account, or the
 * provider's default when it has none or that account was removed (a launch
 * falls back the same way). Null for providers with one login. Throws when
 * the account registry cannot be read.
 */
export function resolveChatInstanceId(provider: string, instanceId: string | null | undefined): string | null {
  if (!isProviderInstanceProvider(provider)) return null;
  return getMachineProviderInstanceStore().resolve(provider, instanceId?.trim() || undefined).instance.id;
}

function normalizeLabel(value: unknown): string {
  const label = typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "";
  if (!label) throw new Error("A provider account needs a label.");
  if (label.length > MAX_LABEL_LENGTH) {
    throw new Error(`A provider account label is at most ${MAX_LABEL_LENGTH} characters.`);
  }
  return label;
}

function requireProvider(value: unknown): ProviderInstanceProvider {
  if (!isProviderInstanceProvider(value)) {
    throw new Error(
      `Unknown provider ${JSON.stringify(value)}. Provider accounts exist for ${PROVIDER_INSTANCE_PROVIDERS.join(" and ")}.`,
    );
  }
  return value;
}

function decodeSettings(value: unknown): ProviderInstanceSettings | undefined {
  if (!isRecord(value)) return undefined;
  return {
    smartBalance: value.smartBalance === true,
    ...(value.preferApiKey === true ? { preferApiKey: true } : {}),
    autoStartWindows: value.autoStartWindows === true,
  };
}

function decodeStoredInstance(value: unknown): StoredInstance | null {
  if (!isRecord(value)) return null;
  const id = trimmedString(value.id);
  const provider = value.provider;
  const label = trimmedString(value.label);
  const configHome = trimmedString(value.configHome);
  const createdAt = trimmedString(value.createdAt);
  if (!id || !isProviderInstanceProvider(provider) || !label || !configHome) return null;
  const account = isRecord(value.account)
    ? {
      ...(trimmedString(value.account.email) ? { email: trimmedString(value.account.email)! } : {}),
      ...(trimmedString(value.account.plan) ? { plan: trimmedString(value.account.plan)! } : {}),
      ...(trimmedString(value.account.id) ? { id: trimmedString(value.account.id)! } : {}),
    }
    : undefined;
  const accentColor = normalizeProviderInstanceAccent(value.accentColor);
  const replaced = isRecord(value.replacedAccount) ? value.replacedAccount : null;
  const replacedEmail = trimmedString(replaced?.email);
  const replacedPlan = trimmedString(replaced?.plan);
  const nickname = provider === "claude" ? trimmedString(value.nickname) : undefined;
  const claudeLoginEndsAt = provider === "claude" ? trimmedString(value.claudeLoginEndsAt) : undefined;
  const cloudPass = provider === "claude" && isClaudePassAccountId(id) ? decodeCloudPass(value.cloudPass) : undefined;
  const replacedAccount: ProviderInstanceReplacedAccount | undefined = replaced && replacedEmail
    ? {
      email: replacedEmail,
      ...(replacedPlan ? { plan: replacedPlan } : {}),
      replacedAt: trimmedString(replaced.replacedAt) ?? DEFAULT_INSTANCE_CREATED_AT,
    }
    : undefined;
  return {
    id,
    provider,
    label,
    ...(accentColor ? { accentColor } : {}),
    ...(isRecord(value.compaction) ? { compaction: normalizeCompactionSettings(value.compaction) } : {}),
    ...(nickname ? { nickname } : {}),
    ...(provider === "claude" && id !== provider && !account && value.previouslySignedIn === true ? { previouslySignedIn: true } : {}),
    ...(provider === "claude" && value.subagentPromptCacheTtl === "1h" ? { subagentPromptCacheTtl: "1h" as const } : {}),
    ...(provider === "claude" && isClaudePromptCacheTtl(value.mainPromptCacheTtl) ? { mainPromptCacheTtl: value.mainPromptCacheTtl } : {}),
    ...(provider === "claude" && value.onExtraUsage === "stop" ? { onExtraUsage: "stop" as const } : {}),
    configHome,
    createdAt: createdAt ?? DEFAULT_INSTANCE_CREATED_AT,
    ...(account && (account.email || account.plan || (provider === "codex" && account.id)) ? { account } : {}),
    ...(replacedAccount ? { replacedAccount } : {}),
    ...(claudeLoginEndsAt ? { claudeLoginEndsAt } : {}),
    ...(cloudPass ? { cloudPass } : {}),
    ...(id === provider && value.ownLoginRemoved === true ? { ownLoginRemoved: true as const } : {}),
    ...(id !== provider && value.ownLoginStandIn === true ? { ownLoginStandIn: true as const } : {}),
  };
}


/**
 * Which of several accounts signed in to one login owns it; the rest are
 * copies that add no quota and that smart balance skips.
 *
 * The default account owns it when it is one of them and its login works, else
 * the first working login in `holders` order (the base identity, then creation
 * order): a broken login has no quota to share. With no working login, the
 * first holder owns it. The registry's `sameLoginAs` and the usage poller's
 * duplicate filter both use this, so balance counts the account with numbers.
 */
export function sameLoginOwner<T extends { id: string }>(
  holders: readonly T[],
  defaultId: string,
  isBroken: (id: string) => boolean,
): T | undefined {
  const working = holders.filter((holder) => !isBroken(holder.id));
  return working.find((holder) => holder.id === defaultId) ?? working[0] ?? holders[0];
}

function emptyFile(): RegistryFile {
  return {
    version: REGISTRY_VERSION,
    instances: [],
    defaults: {},
    settings: {},
    presetBindings: [],
    removed: [],
    removedOwnLogins: {},
    restoredOwnLogins: {},
    cloudTokens: {},
  };
}

export function createProviderInstanceStore(options: CreateProviderInstanceStoreOptions) {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const now = options.now ?? (() => new Date());
  const registryPath = path.join(options.adeDir, REGISTRY_FILE_NAME);
  // Session-only metadata. Never persist key presence as an OAuth identity.
  const keyLoginHomes = new Set<string>();
  const listeners = new Set<(change: ProviderInstanceStoreChange) => void>();

  function emit(change: ProviderInstanceStoreChange): void {
    for (const listener of [...listeners]) {
      try {
        listener(change);
      } catch {
        // A subscriber that throws must not roll back a write that already landed.
      }
    }
  }

  /**
   * The provider's config home as the rest of ADE resolves it today.
   *
   * Recomputed on every read rather than stored, because the base identity IS
   * "wherever this machine's provider config lives right now" — a user who sets
   * `CLAUDE_CONFIG_DIR` in their shell profile moved it, and a frozen copy in
   * the registry would make ADE read one directory and launch against another.
   */
  function baseConfigHome(provider: ProviderInstanceProvider): string {
    if (shouldIsolateEmbeddedProviderLogins(env.ADE_RUNTIME_PROFILE, env)) {
      return path.join(options.adeDir, "provider-homes", provider, "default");
    }
    const baseEnv = inheritsAccountHome(provider) ? { ...env, [PROVIDER_INSTANCE_ENV_KEY[provider]]: undefined } : env;
    return provider === "claude"
      ? claudeConfigHome({ env: baseEnv, homeDir })
      : codexConfigHome({ env: baseEnv, homeDir });
  }

  /**
   * True when this process inherited one ACCOUNT's config home (an agent
   * shell's `CLAUDE_CONFIG_DIR`/`CODEX_HOME` inside ADE's provider homes)
   * rather than the machine's own setting. That is not where the base
   * identity lives, so it is neither the base config home nor read as the
   * base account: reading it recorded a false "replaced account" on the
   * shared registry (2026-10-20).
   */
  function inheritsAccountHome(provider: ProviderInstanceProvider): boolean {
    const value = env[PROVIDER_INSTANCE_ENV_KEY[provider]]?.trim();
    return Boolean(value && isAdeProviderHomePath(value, options.adeDir));
  }

  /**
   * The file's text from the last read, kept while its stat is unchanged. The
   * store is read on almost every provider call (79 callers), and a `stat` is
   * cheaper than an open and a read. Every writer replaces the file by rename
   * (`writeFileAtomic`), which changes its inode and mtime. The text is parsed
   * again on each call, so each caller still gets its own copy to change.
   */
  let cachedText: { ino: number; mtimeMs: number; size: number; raw: string; malformed?: boolean } | null = null;

  function readRegistryText(): string | null {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(registryPath);
    } catch {
      cachedText = null;
      return null;
    }
    if (
      cachedText
      && cachedText.ino === stat.ino
      && cachedText.mtimeMs === stat.mtimeMs
      && cachedText.size === stat.size
    ) {
      return cachedText.raw;
    }
    let raw: string;
    try {
      raw = fs.readFileSync(registryPath, "utf8");
    } catch {
      cachedText = null;
      return null;
    }
    // Kept only when the file did not change during the read.
    try {
      const after = fs.statSync(registryPath);
      cachedText = after.ino === stat.ino && after.mtimeMs === stat.mtimeMs && after.size === stat.size
        ? { ino: stat.ino, mtimeMs: stat.mtimeMs, size: stat.size, raw }
        : null;
    } catch {
      cachedText = null;
    }
    return raw;
  }

  function readFile(): RegistryFile {
    const raw = readRegistryText();
    if (raw === null) return emptyFile();
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      // A torn or hand-edited file must not wedge every provider launch. The
      // machine still has its base identity, so an unreadable registry degrades
      // to "one default account per provider" rather than to an error.
      parsed = null;
    }
    if (!isRecord(parsed)) {
      if (cachedText && !cachedText.malformed) {
        cachedText.malformed = true;
        reportBrainServiceProblem("provider_registry", "malformed");
      }
      return emptyFile();
    }
    const instances: StoredInstance[] = [];
    const seen = new Set<string>();
    for (const entry of Array.isArray(parsed.instances) ? parsed.instances : []) {
      const decoded = decodeStoredInstance(entry);
      if (!decoded || seen.has(decoded.id)) continue;
      seen.add(decoded.id);
      instances.push(decoded);
    }
    const defaults: RegistryFile["defaults"] = {};
    if (isRecord(parsed.defaults)) {
      for (const provider of PROVIDER_INSTANCE_PROVIDERS) {
        const id = trimmedString(parsed.defaults[provider]);
        if (id) defaults[provider] = id;
      }
    }
    const settings: RegistryFile["settings"] = {};
    if (isRecord(parsed.settings)) {
      for (const provider of PROVIDER_INSTANCE_PROVIDERS) {
        const decoded = decodeSettings(parsed.settings[provider]);
        if (decoded) settings[provider] = decoded;
      }
    }
    const presetBindings = Array.isArray(parsed.presetBindings)
      ? [...new Set(parsed.presetBindings.filter((value): value is string => Boolean(trimmedString(value))).map((value) => value.trim()))]
      : [];
    const removed = (Array.isArray(parsed.removed) ? parsed.removed : [])
      .map(decodeRemovedRecord)
      .filter((record): record is RemovedInstanceRecord => record !== null);
    const removedOwnLogins = decodeRemovedOwnLogins(parsed.removedOwnLogins);
    const restoredOwnLogins = decodeRemovedOwnLogins(parsed.restoredOwnLogins);
    const cloudTokens = Object.fromEntries(Object.entries(isRecord(parsed.cloudTokens) ? parsed.cloudTokens : {})
      .filter((entry): entry is [string, string] => typeof entry[1] === "string"));
    return { version: REGISTRY_VERSION, instances, defaults, settings, presetBindings, removed, removedOwnLogins, restoredOwnLogins, cloudTokens };
  }

  function writeFile(file: RegistryFile): void {
    keepOwnLoginStandIns(file);
    fs.mkdirSync(options.adeDir, { recursive: true });
    writeFileAtomic(registryPath, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
    // This store's own write may keep the inode (the copy-over fallback in
    // `writeFileAtomic`) and land in the same timestamp tick, which the stat
    // cache cannot tell from the old file. Drop it: the next read is one read.
    cachedText = null;
  }

  /** The persisted record for the base identity, or a synthesized one. */
  function baseInstanceRecord(provider: ProviderInstanceProvider, file: RegistryFile): StoredInstance {
    const stored = file.instances.find((instance) => instance.id === provider);
    const configHome = baseConfigHome(provider);
    if (stored) return { ...stored, provider, configHome };
    return {
      id: defaultProviderInstanceId(provider),
      provider,
      label: "Default",
      configHome,
      createdAt: DEFAULT_INSTANCE_CREATED_AT,
    };
  }

  function defaultIdFor(provider: ProviderInstanceProvider, file: RegistryFile): string {
    const pointer = file.defaults[provider];
    const exists = Boolean(pointer) && (pointer === provider
      || file.instances.some((instance) => instance.id === pointer && instance.provider === provider));
    // A pointer at a removed account is not an error state to surface — the
    // account is gone, so the base identity is the answer, which is the same
    // rule a session with a stale `instanceId` follows.
    const id = exists ? pointer! : defaultProviderInstanceId(provider);
    if (id !== provider) return id;
    if (ownLoginRemovedIn(provider, file)) return pickStandIn(provider, file)?.id ?? id;
    return exists ? id : savedStandIn(provider, file)?.id ?? id;
  }

  /**
   * On a Cloud computer with no sign-in of its own: the first account added for
   * every Cloud computer that works, while the main one isn't connected. A job
   * that names no account then runs instead of waiting for a sign-in.
   */
  function savedStandIn(provider: ProviderInstanceProvider, file: RegistryFile): StoredInstance | undefined {
    const added = file.instances.filter((entry) => file.cloudTokens[entry.id] !== undefined && planAccountProvider(entry.id) === provider);
    if (!added.length) return undefined;
    // A Claude token is never on disk; a ChatGPT sign-in works once its file is in place.
    const works = (entry: StoredInstance) => hasKnownAccount(provider, entry.account) || ownLoginFile(provider, entry.configHome)
      || (provider === "claude" ? file.cloudTokens[entry.id] !== undefined : codexHomeSignedInByDaex(entry.configHome));
    return works(baseInstanceRecord(provider, file)) ? undefined : added.find(works);
  }

  /** The base account holds a login the person removed from DAEX here. */
  function ownLoginRemovedIn(provider: ProviderInstanceProvider, file: RegistryFile): boolean {
    return file.instances.some((instance) => instance.id === provider && instance.ownLoginRemoved === true);
  }

  /**
   * The account new chats use while the machine's own login is removed: the
   * first other account whose login works, else the first other one with a
   * login (its sign-in card then asks for that account, never the removed
   * login), else the first other account. Never one signed in to a removed
   * login in its own home.
   */
  function hasKnownAccount(
    provider: ProviderInstanceProvider,
    account: StoredInstance["account"],
  ): boolean {
    return Boolean(account?.email || account?.plan || (provider === "codex" && account?.id));
  }

  function pickStandIn(provider: ProviderInstanceProvider, file: RegistryFile): StoredInstance | undefined {
    const others = file.instances.filter((instance) => instance.provider === provider && instance.id !== provider
      && !isClaudePassAccountId(instance.id)
      && !isRemovedOwnLogin(file, provider, instance.account));
    const known = others.filter((instance) => hasKnownAccount(instance.provider, instance.account));
    return known.find((instance) => !loginBrokenOf(instance)) ?? known[0] ?? others[0];
  }

  /**
   * Every write keeps one rule: while the machine's own login is removed, the
   * default names another account, so no chat falls back onto the removed
   * login (a default cleared by a pass leaving, the base hidden again by a
   * refresh). With no other account, an empty one is added for the person.
   */
  function keepOwnLoginStandIns(file: RegistryFile): void {
    for (const provider of PROVIDER_INSTANCE_PROVIDERS) {
      if (!ownLoginRemovedIn(provider, file)) continue;
      const pointer = file.defaults[provider];
      const pointed = pointer && pointer !== provider
        ? file.instances.find((instance) => instance.id === pointer && instance.provider === provider)
        : undefined;
      if (pointed && !isRemovedOwnLogin(file, provider, pointed.account)) continue;
      let standIn = pickStandIn(provider, file);
      if (!standIn) {
        standIn = { ...newAccountRecord(provider, null, file), ownLoginStandIn: true };
        file.instances = [...file.instances, standIn];
      }
      file.defaults[provider] = standIn.id;
    }
  }

  /**
   * Accounts whose saved login stopped working, by instance id, as the usage
   * poller last read them. In memory only: the poller reads every account
   * again on its next pass, so a restart re-learns it within one poll.
   */
  /** Writes only on a change: every Claude turn reports this date. */
  function noteClaudeLoginEnd(id: string, endsAt: string): void {
    const iso = Date.parse(endsAt);
    if (!Number.isFinite(iso)) return;
    const normalized = new Date(iso).toISOString();
    const record = findRecord(readFile(), id);
    if (!record || record.provider !== "claude" || record.claudeLoginEndsAt === normalized) return;
    mutateRecord(id, "refresh", (current) => ({ ...current, claudeLoginEndsAt: normalized }));
  }

  const brokenLogins = new Set<string>();
  /** When each saved sign-in in place here was saved, to notice a new one under the same name. */
  const planSavedAt = new Map<string, number | null>();

  /**
   * Records whether one account's saved login works. The config home keeps the
   * account's email after the provider CLI clears a broken login, so the email
   * alone said "signed in" for an account that could not run a chat.
   */
  function setLoginBroken(id: string, broken: boolean): void {
    if (brokenLogins.has(id) === broken) return;
    if (broken) brokenLogins.add(id);
    else brokenLogins.delete(id);
    const record = get(id);
    if (record) emit({ reason: "login", provider: record.provider, instanceId: id });
  }

  /** A retired login cannot run a chat, even before the startup purge. */
  function loginBrokenOf(record: StoredInstance): boolean {
    return brokenLogins.has(record.id) || isClaudePassAccountId(record.id);
  }

  /** `sameLoginOwner`'s check for `holders`: retired accounts cannot share quota. */
  function brokenAmong(holders: readonly StoredInstance[]): (id: string) => boolean {
    return (id) => {
      const holder = holders.find((record) => record.id === id);
      return holder ? loginBrokenOf(holder) : brokenLogins.has(id);
    };
  }

  function toPublic(stored: StoredInstance, file: RegistryFile): ProviderInstance {
    if (stored.ownLoginRemoved) {
      return {
        id: stored.id,
        provider: stored.provider,
        label: providerAccountName(undefined),
        configHome: stored.configHome,
        isDefault: defaultIdFor(stored.provider, file) === stored.id,
        createdAt: stored.createdAt,
        signedIn: false,
        ownLoginRemoved: true,
      };
    }
    const known = hasKnownAccount(stored.provider, stored.account);
    const loginDead = known && loginBrokenOf(stored);
    const signedIn = known && !loginDead;
    // A working login here comes before what the DAEX account saved. A Claude
    // token is never on disk; a ChatGPT sign-in is a login file DAEX marked.
    const savedName = file.cloudTokens[stored.id];
    const cloudToken = savedName !== undefined
      && (stored.provider === "claude" ? !signedIn : codexHomeSignedInByDaex(stored.configHome)) ? savedName : undefined;
    const claudeToken = stored.provider === "claude" && cloudToken !== undefined;
    const loginBroken = loginDead && !claudeToken;
    const base = isDefaultProviderInstanceId(stored.id) && !inheritsAccountHome(stored.provider);
    const envKey = stored.provider === "claude"
      ? env.ANTHROPIC_API_KEY?.trim() || env.ANTHROPIC_AUTH_TOKEN?.trim()
      : env.OPENAI_API_KEY?.trim() || env.CODEX_API_KEY?.trim();
    const environmentLogin = claudeToken || (!known && base && stored.provider === "claude" && env.CLAUDE_CODE_OAUTH_TOKEN?.trim());
    const apiKeyLogin = !known && !environmentLogin && (keyLoginHomes.has(stored.configHome) || (base && envKey));
    const siblings = allRecords(file).filter((record) => record.provider === stored.provider);
    const login = providerLoginKey(stored.provider, stored.account);
    const holders = login
      ? siblings.filter((record) => providerLoginKey(record.provider, record.account) === login)
      : [];
    const owner = sameLoginOwner(holders, defaultIdFor(stored.provider, file), brokenAmong(holders));
    const sameLoginAs = owner && owner.id !== stored.id ? owner.id : undefined;
    // A replaced login another account holds again is not lost.
    const replacedAccount = stored.replacedAccount
      && !siblings.some((record) => sameEmail(record.account?.email, stored.replacedAccount?.email))
      ? stored.replacedAccount
      : undefined;
    return {
      id: stored.id,
      ...(stored.nickname ? { nickname: stored.nickname } : {}),
      ...(stored.previouslySignedIn ? { previouslySignedIn: true } : {}),
      ...(stored.compaction ? { compaction: stored.compaction } : {}),
      ...(stored.subagentPromptCacheTtl ? { subagentPromptCacheTtl: stored.subagentPromptCacheTtl } : {}),
      ...(stored.mainPromptCacheTtl ? { mainPromptCacheTtl: stored.mainPromptCacheTtl } : {}),
      ...(stored.onExtraUsage ? { onExtraUsage: stored.onExtraUsage } : {}),
      ...(stored.claudeLoginEndsAt ? { claudeLoginEndsAt: stored.claudeLoginEndsAt } : {}),
      provider: stored.provider,
      label: !known && savedName ? savedName : providerAccountName(stored),
      ...(stored.accentColor ? { accentColor: stored.accentColor } : {}),
      configHome: stored.configHome,
      isDefault: defaultIdFor(stored.provider, file) === stored.id,
      createdAt: stored.createdAt,
      ...(stored.account ? { account: stored.account } : {}),
      signedIn,
      ...(apiKeyLogin ? { apiKeyLogin: true as const } : {}),
      ...(environmentLogin ? { environmentLogin: true as const } : {}),
      ...(cloudToken !== undefined ? { cloudToken: true as const } : {}),
      ...(loginBroken ? { loginBroken: true } : {}),
      ...(sameLoginAs ? { sameLoginAs } : {}),
      ...(replacedAccount ? { replacedAccount } : {}),
    };
  }

  /**
   * Every instance, base identities first, then creation order.
   *
   * The base identity is synthesized here rather than written on first boot so
   * an ADE that has never created an account and one that has both describe the
   * same machine — there is no migration, and deleting the registry file is a
   * complete reset rather than a data loss.
   */
  function allRecords(file: RegistryFile): StoredInstance[] {
    const records: StoredInstance[] = [];
    for (const provider of PROVIDER_INSTANCE_PROVIDERS) {
      records.push(baseInstanceRecord(provider, file));
      for (const instance of file.instances) {
        if (instance.provider !== provider || instance.id === provider) continue;
        records.push(instance);
      }
    }
    return records;
  }

  /**
   * Every account DAEX shows and can use. A base account whose login the
   * person removed here is left out: every list (Settings, the pickers, smart
   * balance, the usage poller, other computers asking) then skips it.
   */
  function list(provider?: ProviderInstanceProvider): ProviderInstance[] {
    const file = readFile();
    return listedRecords(file)
      .filter((record) => !provider || record.provider === provider)
      .map((record) => toPublic(record, file));
  }

  function listedRecords(file: RegistryFile): StoredInstance[] {
    return allRecords(file).filter((record) => !record.ownLoginRemoved);
  }

  /**
   * The record an id or an email names. Users know an account by its email,
   * so anywhere an account is named (`--instance`, `providers accounts
   * default`, a switch) the email works too. An exact id always wins. An email
   * names the login's owner: the account that is not a copy and, among those,
   * the one whose login works (the same rule as `sameLoginAs`). Without a
   * provider, an email that both providers hold names neither.
   */
  function findRecord(
    file: RegistryFile,
    idOrEmail: unknown,
    provider?: ProviderInstanceProvider,
  ): StoredInstance | null {
    const trimmed = typeof idOrEmail === "string" ? idOrEmail.trim() : "";
    if (!trimmed) return null;
    const records = allRecords(file);
    const exact = records.find((entry) => entry.id === trimmed);
    if (exact) return !provider || exact.provider === provider ? exact : null;
    if (!trimmed.includes("@")) return null;
    const holders = records.filter((entry) =>
      (!provider || entry.provider === provider) && sameEmail(entry.account?.email, trimmed));
    if (!holders.length) return null;
    const holderProvider = holders[0]!.provider;
    const login = providerLoginKey(holderProvider, holders[0]?.account);
    if (holders.some((entry) => entry.provider !== holderProvider || providerLoginKey(entry.provider, entry.account) !== login)) return null;
    return sameLoginOwner(holders, defaultIdFor(holderProvider, file), brokenAmong(holders)) ?? null;
  }

  /**
   * Why `findRecord` named nothing, worded for the person who typed it: an
   * email both providers hold is ambiguous without a provider, not missing.
   */
  function missingAccountError(requested: string, file: RegistryFile = readFile()): Error {
    if (requested.includes("@")) {
      const providers = new Set(
        allRecords(file).filter((entry) => sameEmail(entry.account?.email, requested)).map((entry) => entry.provider),
      );
      if (providers.size > 1) {
        // These commands take no provider, so the id is the way to pick one.
        return new Error(`${requested} is signed in to both Claude and Codex here; pass the account id instead (daex providers accounts list shows it).`);
      }
      if (providers.has("codex") && !findRecord(file, requested, "codex")) {
        return new Error("Several Codex workspaces use this email. Choose the account id from daex providers accounts list.");
      }
    }
    return new Error(`No provider account ${JSON.stringify(requested)}.`);
  }

  /** An account by its id or its email (see `findRecord`). */
  function get(idOrEmail: string): ProviderInstance | null {
    const file = readFile();
    const record = findRecord(file, idOrEmail);
    return record ? toPublic(record, file) : null;
  }

  function getDefault(provider: ProviderInstanceProvider): ProviderInstance {
    const file = readFile();
    const id = defaultIdFor(provider, file);
    const record = allRecords(file).find((entry) => entry.id === id)
      ?? baseInstanceRecord(provider, file);
    return toPublic(record, file);
  }

  function workingNativeClaudeForEmail(file: RegistryFile, email: string | null | undefined): StoredInstance | undefined {
    const wanted = email?.trim();
    if (!wanted) return undefined;
    return allRecords(file).find((record) =>
      record.provider === "claude"
      && !record.cloudPass
      && !isClaudePassAccountId(record.id)
      && sameEmail(record.account?.email, wanted)
      && !loginBrokenOf(record));
  }

  /**
   * The instance a caller asked for, or the provider's default when that id no
   * longer names anything. One resolution rule, shared by chat launch, the PTY
   * resume path and the usage poller, so a removed account cannot mean three
   * different things. When a removed Claude pass stepped aside for a working
   * native login of the same email, resolution hands off to that login first.
   */
  function resolve(
    provider: ProviderInstanceProvider,
    instanceId: string | null | undefined,
  ): { instance: ProviderInstance; fellBack: boolean } {
    const requested = instanceId?.trim();
    if (requested) {
      const file = readFile();
      const found = findRecord(file, requested, provider);
      // The machine's own login was removed here: a chat on it moves off it,
      // the way a chat on a removed account does (`moveChatOffRemovedAccount`).
      if (found?.ownLoginRemoved) {
        const fallback = getDefault(provider);
        return { instance: fallback, fellBack: fallback.id !== found.id };
      }
      if (found) return { instance: toPublic(found, file), fellBack: false };
      if (provider === "claude" && isClaudePassAccountId(requested)) {
        const removed = [...file.removed].reverse().find((entry) => entry.provider === "claude" && entry.id === requested);
        const sameEmailNative = removed?.label?.includes("@") ? workingNativeClaudeForEmail(file, removed.label) : undefined;
        if (sameEmailNative) return { instance: toPublic(sameEmailNative, file), fellBack: true };
      }
      return { instance: getDefault(provider), fellBack: true };
    }
    return { instance: getDefault(provider), fellBack: false };
  }

  /**
   * ADE's pinned copy of the provider CLI (the strict resolver: dev/test
   * override, pinned download, checkout copy, previous pin). Before this
   * machine has one, the bare command name, as a placeholder only: nothing ADE
   * runs spawns it. The login runner, sign-out and ADE terminals replace it
   * with the pinned copy, waiting for its download or reporting why there is
   * none; never a CLI from the PATH.
   */
  function resolveBinary(provider: ProviderInstanceProvider): string {
    if (options.resolveBinary) return options.resolveBinary(provider);
    const pinned = provider === "claude"
      ? resolveClaudeCodeExecutable({ env }).path
      : resolveCodexExecutable({ env }).path;
    return pinned || provider;
  }

  const OWN_LOGIN_REMOVED_MESSAGE =
    `You removed this computer's own login from ${BRAND.NAME}. Use again in Settings › Providers first.`;

  const CLAUDE_PASS_ACCOUNT_MANAGED_MESSAGE =
    "This Claude pass is retired. Sign in to Claude Code on this computer.";

  /**
   * The exact command that signs THIS account in.
   *
   * ADE does not drive the provider's OAuth flow: it hands back argv plus the
   * one env var that points the provider CLI at this instance's config home, so
   * the login lands in the right directory whether it runs in an ADE terminal
   * or the user's own shell. `env` is a patch — the caller keeps its own
   * environment and never has `HOME` rewritten under it.
   */
  function loginCommandFor(instance: ProviderInstance): ProviderInstanceLoginCommand {
    if (isClaudePassAccountId(instance.id)) throw new Error(CLAUDE_PASS_ACCOUNT_MANAGED_MESSAGE);
    // Someone else's login sits there: a sign-in would replace it, a sign-out end it.
    if (instance.ownLoginRemoved) throw new Error(OWN_LOGIN_REMOVED_MESSAGE);
    return {
      command: resolveBinary(instance.provider),
      args: instance.provider === "claude" ? ["auth", "login"] : ["login"],
      // The base identity signs in wherever the environment already points;
      // naming the default directory explicitly would file the credential
      // under a key the plain CLI never reads (see `isBaseProviderInstance`).
      env: providerInstanceEnvPatch(instance, {
        allowDefaultConfigHome: shouldIsolateEmbeddedProviderLogins(env.ADE_RUNTIME_PROFILE, env),
      }),
    };
  }

  /** The provider CLI's own sign-out; the default and Claude pass accounts are refused like `remove`. */
  function logoutCommandFor(id: string): { instance: ProviderInstance; command: ProviderInstanceLoginCommand } {
    const instance = get(id);
    if (!instance) throw missingAccountError(String(id ?? "").trim());
    if (isClaudePassAccountId(instance.id)) throw new Error(CLAUDE_PASS_ACCOUNT_MANAGED_MESSAGE);
    if (instance.isDefault) throw new Error("This account is the default. Make another account the default first.");
    const args = instance.provider === "claude" ? ["auth", "logout"] : ["logout"];
    return { instance, command: { ...loginCommandFor(instance), args } };
  }

  function uniqueInstanceId(provider: ProviderInstanceProvider, label: string | null, file: RegistryFile): string {
    const taken = new Set<string>([
      ...PROVIDER_INSTANCE_PROVIDERS,
      ...file.instances.map((instance) => instance.id),
    ]);
    // A removed account's config home stays on disk with its old login and
    // history, so its id is never handed to a new account. Pass-shaped ids
    // (`pass-*`) remain reserved for retired Claude accounts.
    const free = (candidate: string): boolean =>
      !taken.has(candidate)
      && !isClaudePassAccountId(candidate)
      && !fs.existsSync(path.join(options.adeDir, INSTANCE_HOMES_DIR, provider, candidate));
    // No name: the next short id an agent can type (`claude-2`, `claude-3`).
    if (!label) {
      for (let index = 2; index < 1000; index += 1) {
        const candidate = `${provider}-${index}`;
        if (free(candidate)) return candidate;
      }
      return `${provider}-${randomBytes(8).toString("hex")}`;
    }
    const rawBase = slugForLabel(label);
    const base = isClaudePassAccountId(rawBase)
      ? `${provider}-${rawBase}`.slice(0, 24).replace(/-+$/, "")
      : rawBase;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const candidate = attempt === 0 ? base : `${base}-${randomBytes(3).toString("hex")}`;
      // The same rule as an unnamed account: a removed account's home stays on
      // disk with its login, so a typed label (an older phone or script) must
      // not pick that id back up either.
      if (free(candidate)) return candidate;
    }
    return `${provider}-${randomBytes(8).toString("hex")}`;
  }

  function create(args: {
    provider: unknown;
    /**
     * Optional, and only shapes the id: accounts are shown by their email.
     * Older phones and scripts still send one.
     */
    label?: unknown;
    accentColor?: unknown;
  }): { instance: ProviderInstance; loginCommand: ProviderInstanceLoginCommand } {
    const provider = requireProvider(args.provider);
    const typedLabel = typeof args.label === "string" && args.label.trim() ? normalizeLabel(args.label) : null;
    const accentColor = normalizeProviderInstanceAccent(args.accentColor);
    const file = readFile();
    const record = newAccountRecord(provider, typedLabel, file);
    if (accentColor) record.accentColor = accentColor;
    file.instances = [...file.instances, record];
    writeFile(file);
    emit({ reason: "create", provider, instanceId: record.id });
    const instance = toPublic(record, file);
    return { instance, loginCommand: loginCommandFor(instance) };
  }

  /** A new account with its own empty config home, not yet in `file`. */
  function newAccountRecord(provider: ProviderInstanceProvider, typedLabel: string | null, file: RegistryFile): StoredInstance {
    return accountRecord(provider, uniqueInstanceId(provider, typedLabel, file), typedLabel);
  }

  function accountRecord(provider: ProviderInstanceProvider, id: string, label: string | null): StoredInstance {
    const configHome = path.join(options.adeDir, INSTANCE_HOMES_DIR, provider, id);
    // 0o700: the provider CLI is about to write its own credentials in here.
    // Use the same best-effort POSIX and owner-only Windows policy as every
    // other ADE-private home; a read-only chmod must not make account creation
    // fail after the directory was created with the requested mode.
    ensurePrivateDirectory(configHome, {
      platform: options.platform,
      aclRunner: options.aclRunner,
      currentUser: options.currentWindowsUser,
    });
    return { id, provider, label: label ?? id, configHome, createdAt: now().toISOString() };
  }

  function mutateRecord(
    id: string,
    reason: ProviderInstanceStoreChange["reason"],
    apply: (record: StoredInstance) => StoredInstance,
  ): ProviderInstance {
    const trimmed = typeof id === "string" ? id.trim() : "";
    if (!trimmed) throw new Error("A provider account id is required.");
    const file = readFile();
    const existing = findRecord(file, trimmed);
    if (!existing) throw missingAccountError(trimmed, file);
    const next = apply(existing);
    const index = file.instances.findIndex((entry) => entry.id === existing.id);
    if (index >= 0) file.instances[index] = next;
    else file.instances = [...file.instances, next];
    writeFile(file);
    emit({ reason, provider: next.provider, instanceId: next.id });
    return toPublic(next, file);
  }

  /**
   * Kept for older phones, which still offer Rename. The stored name is no
   * longer shown anywhere: an account reads as its email.
   */
  function rename(id: string, label: unknown): ProviderInstance {
    const nextLabel = normalizeLabel(label);
    return mutateRecord(id, "rename", (record) => ({ ...record, label: nextLabel }));
  }

  function setAccent(id: string, accentColor: string | null): ProviderInstance {
    const normalized = accentColor === null ? undefined : normalizeProviderInstanceAccent(accentColor);
    if (accentColor !== null && !normalized) {
      throw new Error("An accent colour must be a #rrggbb hex string.");
    }
    return mutateRecord(id, "setAccent", (record) => {
      const next = { ...record };
      if (normalized) next.accentColor = normalized;
      else delete next.accentColor;
      return next;
    });
  }

  /**
   * Accounts whose provider CLI logout is running. The logout takes seconds,
   * and an account made the default meanwhile would come out signed out.
   */
  const signingOut = new Set<string>();

  function setDefault(idOrEmail: string): ProviderInstance {
    const requested = typeof idOrEmail === "string" ? idOrEmail.trim() : "";
    if (!requested) throw new Error("A provider account id is required.");
    const file = readFile();
    const record = findRecord(file, requested);
    if (!record) throw missingAccountError(requested, file);
    const trimmed = record.id;
    if (signingOut.has(trimmed)) throw new Error("This account is being signed out. Try again in a moment.");
    if (record.ownLoginRemoved) throw new Error(OWN_LOGIN_REMOVED_MESSAGE);
    // Another home signed in to that same removed login: `keepOwnLoginStandIns` would undo this silently.
    if (ownLoginRemovedIn(record.provider, file) && isRemovedOwnLogin(file, record.provider, record.account)) {
      throw new Error(OWN_LOGIN_REMOVED_MESSAGE);
    }
    const settings = file.settings[record.provider];
    if (settings) delete settings.preferApiKey;
    if (isDefaultProviderInstanceId(trimmed)) delete file.defaults[record.provider];
    else file.defaults[record.provider] = trimmed;
    writeFile(file);
    emit({ reason: "setDefault", provider: record.provider, instanceId: trimmed });
    return toPublic(record, file);
  }

  /**
   * Forget an account. Nothing on disk is deleted.
   *
   * The config home holds the provider's own credentials, written by the
   * provider's own CLI. ADE did not create that login and cannot revoke it, so
   * deleting the directory would destroy a session the user can still use from
   * their shell while ADE reports it as merely "removed" — a destructive action
   * behind a non-destructive word. The directory stays; the path is returned so
   * a caller can tell the user exactly what is still there.
   */
  function remove(idOrEmail: string): { removed: boolean; configHome: string } {
    const requested = typeof idOrEmail === "string" ? idOrEmail.trim() : "";
    if (!requested) throw new Error("A provider account id is required.");
    const file = readFile();
    const record = findRecord(file, requested);
    if (!record) throw missingAccountError(requested, file);
    const trimmed = record.id;
    // A second removal racing the first one's sign-out must not report success.
    if (signingOut.has(trimmed)) throw new Error("This account is already being signed out.");
    if (isDefaultProviderInstanceId(trimmed)) {
      throw new Error("The machine's own provider login cannot be removed; it is where the provider reads its config.");
    }
    if (record.cloudPass || isClaudePassAccountId(record.id)) {
      throw new Error(CLAUDE_PASS_ACCOUNT_MANAGED_MESSAGE);
    }
    if (file.cloudTokens[trimmed] !== undefined) {
      throw new Error(`This account comes from your ${BRAND.NAME} account. Disconnect it in Settings › Providers › ${BRAND.CLOUD_NAME}.`);
    }
    if (defaultIdFor(record.provider, file) === trimmed) {
      throw new Error("This account is the default. Make another account the default first.");
    }
    file.instances = file.instances.filter((entry) => entry.id !== trimmed);
    // The chats that ran here keep their threads in this home; a chat that
    // still points at the account moves its conversation out of it.
    file.removed = [
      ...file.removed.filter((entry) => !(entry.id === trimmed && pathsEqual(entry.configHome, record.configHome))),
      {
        id: trimmed,
        provider: record.provider,
        // Its email, the name every surface showed it by.
        label: record.account?.email?.trim() || record.label || trimmed,
        configHome: record.configHome,
        removedAt: now().toISOString(),
      },
    ].slice(-MAX_REMOVED_RECORDS);
    writeFile(file);
    // An instance id can be reused (an older label slug is minted again when
    // the same label comes back), so a stale entry here would report
    // the fresh account as signed out until its next poll.
    brokenLogins.delete(trimmed);
    emit({ reason: "remove", provider: record.provider, instanceId: trimmed });
    return { removed: true, configHome: record.configHome };
  }

  /** Whether someone signed in to this account here. `refreshAccounts` may not have read whose login it is yet. */
  function ownLoginFile(provider: PlanProvider, configHome: string): boolean {
    if (provider === "claude") return claudeCredentialsFileHasLogin(path.join(configHome, ".credentials.json"));
    return fs.existsSync(path.join(configHome, "auth.json")) && !codexHomeSignedInByDaex(configHome);
  }

  /**
   * Makes this Cloud computer's accounts of one provider match the sign-ins
   * saved on the DAEX account (`providerPlans.ts`): `main` is the computer's own
   * account, and each added one gets its own config home. An account that is no
   * longer saved leaves, with its folder kept for its chats, unless someone
   * signed in to it here. Returns the accounts whose sign-in came, left or
   * was replaced: a running agent still holds the earlier one.
   */
  function syncSavedPlans(provider: PlanProvider, saved: SavedPlans): string[] {
    const file = readFile();
    const base = defaultProviderInstanceId(provider);
    const next: Record<string, string> = saved.main ? { [base]: saved.main.name || (provider === "codex" ? "ChatGPT" : "Claude") } : {};
    for (const account of saved.accounts) if (planAccountProvider(account.id) === provider) next[account.id] = account.name;
    const savedAt = new Map([...(saved.main ? [{ ...saved.main, id: base }] : []), ...saved.accounts].map((account) => [account.id, account.savedAt]));
    // The same account with a new token, or signed in again.
    const renewed = Object.keys(next).filter((id) => planSavedAt.has(id) && planSavedAt.get(id) !== savedAt.get(id));
    for (const id of Object.keys(next)) planSavedAt.set(id, savedAt.get(id) ?? null);
    const ofProvider = (id: string) => id === base || planAccountProvider(id) === provider;
    const before = Object.fromEntries(Object.entries(file.cloudTokens).filter(([id]) => ofProvider(id)));
    const ids = new Set([...Object.keys(before), ...Object.keys(next)]);
    const changed = [...ids].filter((id) => before[id] !== next[id]
      || (id !== base && next[id] !== undefined && !file.instances.some((entry) => entry.id === id)));
    if (!changed.length) return renewed;
    for (const id of changed) {
      const record = file.instances.find((entry) => entry.id === id);
      if (id === base) continue;
      if (next[id] !== undefined && !record) {
        file.instances = [...file.instances, accountRecord(provider, id, next[id])];
        file.removed = file.removed.filter((entry) => entry.id !== id);
      } else if (next[id] === undefined && record && !hasKnownAccount(provider, record.account) && !ownLoginFile(provider, record.configHome)) {
        file.instances = file.instances.filter((entry) => entry.id !== id);
        file.removed = [...file.removed.filter((entry) => entry.id !== id), {
          id, provider, label: before[id] || id, configHome: record.configHome, removedAt: now().toISOString(),
        }].slice(-MAX_REMOVED_RECORDS);
      }
    }
    file.cloudTokens = { ...Object.fromEntries(Object.entries(file.cloudTokens).filter(([id]) => !ofProvider(id))), ...next };
    writeFile(file);
    for (const id of changed) emit({ reason: "login", provider, instanceId: id });
    for (const id of Object.keys(before)) if (next[id] === undefined) planSavedAt.delete(id);
    return [...new Set([...changed, ...renewed])];
  }

  /** The same for Codex, whose sign-in is a file in each account's home. */
  async function syncCodexPlans(saved: SavedPlans, plans: CloudCodexPlans): Promise<string[]> {
    const homes = () => codexPlanHomes(saved, get(defaultProviderInstanceId("codex"))?.configHome ?? "", (id) => get(id)?.configHome ?? null);
    const kept = new Set(homes().map(({ home }) => pathKey(home)));
    // What left goes first. Its account then reads as signed out, so it also leaves the list.
    const left = allRecords(readFile()).filter((record) => record.provider === "codex" && !kept.has(pathKey(record.configHome)));
    const signedOutAny = await plans.signOut(left.map((record) => record.configHome));
    const staleLeft = left.some((record) => hasKnownAccount("codex", record.account) && !ownLoginFile("codex", record.configHome));
    if (signedOutAny || staleLeft) await refreshAccounts("codex");
    const changed = syncSavedPlans("codex", saved);
    if (await plans.signIn(homes())) await refreshAccounts("codex");
    return changed;
  }

  /** Whether the DAEX account's saved sign-ins are in place here, so something has to leave when they do. */
  function holdsSavedPlans(): boolean {
    return Object.keys(readFile().cloudTokens).length > 0;
  }

  /** The login in this account's own home is dead, also while a saved token covers it. */
  function ownLoginDead(id: string): boolean {
    const record = findRecord(readFile(), id);
    return Boolean(record && hasKnownAccount(record.provider, record.account) && loginBrokenOf(record));
  }

  /** Forget the login an account held before a different sign-in replaced it. */
  function dismissReplaced(id: string): ProviderInstance {
    return mutateRecord(id, "dismissReplaced", (record) => {
      const next = { ...record };
      delete next.replacedAccount;
      return next;
    });
  }

  /** A provider's settings as every reader sees them: defaults, saved values, and the read-only removal flag. */
  function settingsOf(provider: ProviderInstanceProvider, file: RegistryFile): ProviderInstanceSettings {
    const saved = file.settings[provider] ?? {};
    return {
      ...DEFAULT_PROVIDER_INSTANCE_SETTINGS,
      ...saved,
      // OpenAI Terms §3.1: never auto-balance Codex chats; Auto-start is retired.
      ...(provider === "codex" ? { smartBalance: false } : {}),
      autoStartWindows: false,
      ...(ownLoginRemovedIn(provider, file) ? { ownLoginRemoved: true } : {}),
    };
  }

  function getProviderSettings(provider: ProviderInstanceProvider): ProviderInstanceSettings {
    return settingsOf(provider, readFile());
  }

  function setProviderSettings(
    provider: ProviderInstanceProvider,
    settings: ProviderInstanceSettingsPatch,
    instanceId?: string,
  ): ProviderInstanceSettings {
    const resolved = requireProvider(provider);
    const patchesProvider = typeof settings?.preferApiKey === "boolean" || typeof settings?.smartBalance === "boolean" || typeof settings?.autoStartWindows === "boolean";
    if (Object.hasOwn(settings, "nickname") && (resolved !== "claude" || !instanceId)) {
      throw new Error("Choose a Claude account to rename.");
    }
    let accountCompaction: { compaction?: ProviderCompactionSettings } | null = null;
    if (instanceId) {
      // Resolved within the provider, so an email that Claude and Codex both
      // hold still names this provider's account.
      const file = readFile();
      const found = findRecord(file, instanceId, resolved);
      if (!found) throw new Error("Provider account does not match this setting.");
      const updated = mutateRecord(found.id, "setSettings", (record) => {
        const next = { ...record };
        // A patch that names one account setting must not clear the other.
        if (Object.hasOwn(settings, "nickname")) {
          if (settings.nickname == null) delete next.nickname;
          else next.nickname = normalizeLabel(settings.nickname);
        }
        if (Object.hasOwn(settings, "compaction")) {
          if (settings.compaction == null) delete next.compaction;
          else next.compaction = normalizeCompactionSettings(settings.compaction);
        }
        if (Object.hasOwn(settings, "subagentPromptCacheTtl")) {
          if (resolved === "claude" && settings.subagentPromptCacheTtl === "1h") next.subagentPromptCacheTtl = "1h";
          else delete next.subagentPromptCacheTtl;
        }
        if (Object.hasOwn(settings, "mainPromptCacheTtl")) {
          if (resolved === "claude" && isClaudePromptCacheTtl(settings.mainPromptCacheTtl)) next.mainPromptCacheTtl = settings.mainPromptCacheTtl;
          else delete next.mainPromptCacheTtl;
        }
        if (Object.hasOwn(settings, "onExtraUsage")) {
          if (resolved === "claude" && settings.onExtraUsage === "stop") next.onExtraUsage = "stop";
          else delete next.onExtraUsage;
        }
        return next;
      });
      // One patch can carry account settings and provider settings; the
      // provider part is applied below, not dropped.
      if (!patchesProvider) return { ...getProviderSettings(resolved), compaction: updated.compaction };
      accountCompaction = { compaction: updated.compaction };
    } else {
      // An account setting with no account would be dropped and reported as saved.
      if (Object.hasOwn(settings, "subagentPromptCacheTtl")) {
        throw new Error("The subagent cache setting needs a provider account id.");
      }
      if (Object.hasOwn(settings, "onExtraUsage")) {
        throw new Error("The extra usage setting needs a provider account id.");
      }
    }
    if (Object.hasOwn(settings, "mainPromptCacheTtl")) {
      throw new Error("The main chat cache setting needs a provider account id.");
    }
    const file = readFile();
    const current = { ...DEFAULT_PROVIDER_INSTANCE_SETTINGS, ...(file.settings[resolved] ?? {}) };
    const next: ProviderInstanceSettings = {
      ...((settings.preferApiKey ?? current.preferApiKey) === true ? { preferApiKey: true } : {}),
      smartBalance: resolved === "codex"
        ? false
        : (typeof settings?.smartBalance === "boolean" ? settings.smartBalance : current.smartBalance),
      autoStartWindows: false,
    };
    file.settings[resolved] = next;
    writeFile(file);
    emit({ reason: "setSettings", provider: resolved });
    return { ...settingsOf(resolved, file), ...(accountCompaction ?? {}) };
  }

  /**
   * Who is signed in inside one account's config home.
   *
   * The base Claude identity is read WITHOUT a `configHome`, on purpose. Passing one
   * narrows Claude's candidate list to `<configHome>/.claude.json` alone — and
   * a normal install records `oauthAccount` in `~/.claude.json`, beside the
   * directory rather than inside it. Handing the base identity its own resolved
   * path therefore reports every default install as signed out. Absent means
   * "resolve this machine's account the way ADE always has", which is exactly
   * what the base identity is.
   */
  async function readAccountFor(
    record: Pick<StoredInstance, "id" | "provider" | "configHome">,
  ): Promise<{ readable: boolean; account: ProviderAccountIdentity }> {
    const provider = record.provider;
    // The base identity's reader follows the process env, which here names
    // another account; "unreadable" keeps what was known.
    if (isDefaultProviderInstanceId(record.id)
      && !options.readAccount
      && !shouldIsolateEmbeddedProviderLogins(env.ADE_RUNTIME_PROFILE, env)
      && inheritsAccountHome(provider)) {
      return { readable: false, account: {} };
    }
    const scopedHome = isDefaultProviderInstanceId(record.id)
      ? shouldIsolateEmbeddedProviderLogins(env.ADE_RUNTIME_PROFILE, env) ? baseConfigHome(provider) : undefined
      : record.configHome;
    try {
      const account = options.readAccount
        ? await options.readAccount(provider, record.configHome)
        : provider === "claude"
          ? await readClaudeAccount(homeDir, scopedHome)
          : await readCodexAccount(homeDir, record.configHome, { probeNative: true });
      return { readable: true, account };
    } catch {
      // An unreadable config is not a sign-out; keep whatever was known.
      return { readable: false, account: {} };
    }
  }

  /**
   * Re-read every instance's config home and record who is signed in there.
   *
   * Writes (and emits) only when something actually changed, so a poll loop
   * calling this on a cadence does not rewrite the file every cycle.
   */
  async function refreshAccounts(provider?: ProviderInstanceProvider, verifyInstanceId?: string): Promise<ProviderInstance[]> {
    // Never probe a retired account's home during startup.
    const records = allRecords(readFile()).filter((record) => (!provider || record.provider === provider) && !isClaudePassAccountId(record.id));
    const reads = await Promise.all(records.map(async (record) => ({
      id: record.id,
      read: await readAccountFor(record),
    })));
    // A background refresh may preserve stale metadata. A login must prove it just read this home.
    if (verifyInstanceId && !reads.some(({ id, read }) => id === verifyInstanceId && read.readable)) {
      throw new Error("Could not verify the saved login for this account. Try signing in again.");
    }
    // Applied to the file as it is now: a removal or a new account written
    // while the logins were read must not be overwritten by the older copy.
    const file = readFile();
    const current = allRecords(file);

    let changed = false;
    for (const { id, read } of reads) {
      const record = current.find((entry) => entry.id === id);
      if (!record || isClaudePassAccountId(record.id) || !read.readable) continue;
      const account = read.account;
      if (account.apiKeyLogin) keyLoginHomes.add(record.configHome);
      else keyLoginHomes.delete(record.configHome);
      const next = {
        ...(account.email ? { email: account.email } : {}),
        ...(account.plan ? { plan: account.plan } : {}),
        ...(account.id ? { id: account.id } : {}),
      };
      const hasAccount = Boolean(next.email || next.plan || (record.provider === "codex" && next.id));
      const index = file.instances.findIndex((entry) => entry.id === record.id);
      // The machine's own login is one the person removed here: nothing of it
      // is kept, not even its email. Another login there (or none) ends that.
      if (isDefaultProviderInstanceId(record.id) && isRemovedOwnLogin(file, record.provider, next)) {
        if (record.ownLoginRemoved && !record.account && !record.replacedAccount && !record.claudeLoginEndsAt) continue;
        changed = true;
        hideOwnLogin(file, record);
        continue;
      }
      const wasRemoved = record.ownLoginRemoved === true;
      const previous = wasRemoved ? undefined : record.account;
      // A Codex workspace id can be known before its email.
      const same = !wasRemoved
        && previous?.email === next.email
        && previous?.plan === next.plan
        && previous?.id === (hasAccount ? next.id : undefined);
      if (same) continue;
      changed = true;
      const updated: StoredInstance = {
        ...record,
        ...(hasAccount ? { account: next } : {}),
      };
      delete updated.ownLoginRemoved;
      if (!hasAccount || (previous?.email && !sameEmail(previous.email, next.email))) delete updated.nickname;
      if (!hasAccount) {
        delete updated.account;
        // Keep a cleared secondary card manageable without retaining the old identity.
        if (record.provider === "claude" && record.id !== record.provider && previous) updated.previouslySignedIn = true;
      } else {
        delete updated.previouslySignedIn;
      }
      // Another login, or none: the old login's end date no longer applies.
      delete updated.claudeLoginEndsAt;
      // A different email in the same config home means a sign-in elsewhere
      // (`claude /login` in a shell, for the base identity) replaced this
      // login, and its credentials are gone. Remember it so the panel can offer
      // to sign it back in instead of silently losing an account.
      if (previous?.email && next.email && !sameEmail(previous.email, next.email)) {
        updated.replacedAccount = {
          email: previous.email,
          ...(previous.plan ? { plan: previous.plan } : {}),
          replacedAt: now().toISOString(),
        };
      }
      if (index >= 0) file.instances[index] = updated;
      else file.instances = [...file.instances, updated];
    }
    if (changed) {
      writeFile(file);
      emit({ reason: "refresh", ...(provider ? { provider } : {}) });
    }
    const after = readFile();
    return listedRecords(after)
      .filter((record) => !provider || record.provider === provider)
      .map((record) => toPublic(record, after));
  }

  /** Deletes a folder only when it is empty (or gone already); true when it is no longer there. */
  function removeEmptyHome(dir: string): boolean {
    try {
      fs.rmdirSync(dir);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException)?.code === "ENOENT";
    }
  }

  /** The base account as hidden: the flag set, and nothing of its login kept. */
  function hideOwnLogin(file: RegistryFile, base: StoredInstance): void {
    const hidden: StoredInstance = { ...base, ownLoginRemoved: true };
    delete hidden.account;
    delete hidden.nickname;
    delete hidden.replacedAccount;
    delete hidden.claudeLoginEndsAt;
    const index = file.instances.findIndex((entry) => entry.id === base.id);
    if (index >= 0) file.instances[index] = hidden;
    else file.instances = [...file.instances, hidden];
  }

  function isRemovedOwnLogin(file: RegistryFile, provider: ProviderInstanceProvider, account: { email?: string | null; id?: string | null } | undefined): boolean {
    const identity = ownLoginIdentity(account);
    if (!identity) return false;
    const code = ownLoginCode(provider, provider === "codex" ? account?.id?.trim() || identity : identity);
    // Older registries only retained the email hash. Continue to honor those removals.
    const legacy = ownLoginCode(provider, identity);
    return (file.removedOwnLogins[provider] ?? []).some((entry) => entry.code === code || entry.code === legacy);
  }

  /**
   * "Remove login" for the machine's own login, on this computer only: DAEX
   * stops listing it and starting chats on it, and leaves its files alone, so
   * whoever signed in there stays signed in. The registry keeps a one-way code
   * of the login, never its email, so the same login stays out when it is read
   * again, and a different login there is listed as usual.
   *
   * New chats go to another account of the person's here: one that works,
   * else one that needs a new sign-in. With none, an empty account is added
   * for them, so chats there ask them to sign in and never run on the removed
   * login. `email` is the login the person saw; a different login there now
   * is refused, so a sign-in that landed meanwhile is never removed by mistake.
   */
  async function removeOwnLogin(args: { provider: unknown; email: unknown }): Promise<{ defaultId: string }> {
    const provider = requireProvider(args.provider);
    const seen = typeof args.email === "string" ? args.email.trim() : "";
    if (!seen) throw new Error("Say which login to remove (its email).");
    if (get(defaultProviderInstanceId(provider))?.cloudToken) {
      throw new Error(`This account comes from your ${BRAND.NAME} account. Disconnect it in Settings › Providers › ${BRAND.CLOUD_NAME}.`);
    }
    const read = await readAccountFor(baseInstanceRecord(provider, readFile()));
    if (!read.readable) throw new Error(`${BRAND.NAME} couldn't read this computer's ${harnessAccountProviderLabel(provider)} login. Try again in a moment.`);
    const identity = ownLoginIdentity(read.account);
    if (!identity) throw new Error(`This computer's own ${harnessAccountProviderLabel(provider)} login is signed out already.`);
    if (!sameEmail(identity, seen)) {
      throw new Error(`This computer's ${harnessAccountProviderLabel(provider)} login changed to another account. Refresh the list, then try again.`);
    }
    const file = readFile();
    const code = ownLoginCode(provider, provider === "codex" ? read.account.id?.trim() || identity : identity);
    const kept = (file.removedOwnLogins[provider] ?? []).filter((entry) => entry.code !== code);
    file.removedOwnLogins[provider] = [...kept, { code, removedAt: now().toISOString() }].slice(-MAX_REMOVED_OWN_LOGINS);
    const restored = (file.restoredOwnLogins[provider] ?? []).filter((entry) => entry.code !== code);
    if (restored.length) file.restoredOwnLogins[provider] = restored;
    else delete file.restoredOwnLogins[provider];
    hideOwnLogin(file, baseInstanceRecord(provider, file));
    // No other account keeps a note that names it either.
    file.instances = file.instances.map((record) => {
      if (record.provider !== provider || !record.replacedAccount || !sameEmail(record.replacedAccount.email, identity)) return record;
      const next = { ...record };
      delete next.replacedAccount;
      return next;
    });
    // New chats move to a stand-in, written by `keepOwnLoginStandIns` so it stays put.
    if (file.defaults[provider] === provider) delete file.defaults[provider];
    brokenLogins.delete(provider);
    writeFile(file);
    emit({ reason: "removeOwnLogin", provider, instanceId: provider });
    return { defaultId: defaultIdFor(provider, file) };
  }

  /**
   * "Use again": every login of this provider removed here is listed again at
   * the next read. The empty account the removal added goes while still
   * empty, so new chats go back to this computer's own login; a real account
   * of the person's stays the default.
   */
  async function restoreOwnLogin(args: { provider: unknown }): Promise<ProviderInstance[]> {
    const provider = requireProvider(args.provider);
    const file = readFile();
    const lifted = file.removedOwnLogins[provider] ?? [];
    if (lifted.length) {
      const pending = (file.restoredOwnLogins[provider] ?? []).filter((entry) => !lifted.some((code) => code.code === entry.code));
      file.restoredOwnLogins[provider] = [...pending, ...lifted.map((entry) => ({ code: entry.code, removedAt: now().toISOString() }))].slice(-MAX_REMOVED_OWN_LOGINS);
    }
    delete file.removedOwnLogins[provider];
    file.instances = file.instances.map((record) => {
      if (record.id !== provider || !record.ownLoginRemoved) return record;
      const next = { ...record };
      delete next.ownLoginRemoved;
      return next;
    });
    // Only a stand-in whose folder is still empty goes: one signed in to, even
    // before a refresh read its email, keeps its credentials there and stays.
    const emptyStandIns = file.instances.filter((record) => record.provider === provider && record.ownLoginStandIn
      && !record.account && !isClaudePassAccountId(record.id) && removeEmptyHome(record.configHome));
    if (emptyStandIns.length) {
      file.instances = file.instances.filter((record) => !emptyStandIns.includes(record));
      if (emptyStandIns.some((record) => record.id === file.defaults[provider])) delete file.defaults[provider];
    }
    writeFile(file);
    emit({ reason: "restoreOwnLogin", provider, instanceId: provider });
    return await refreshAccounts(provider);
  }

  /** Purge retired accounts once. Preserve their conversation homes and the person's native default. */
  function retireClaudePassAccounts(): void {
    const file = readFile();
    const removedEmails = new Map<string, string | null>();
    const kept: StoredInstance[] = [];
    for (const entry of file.instances) {
      if (!entry.cloudPass && !isClaudePassAccountId(entry.id)) {
        kept.push(entry);
        continue;
      }
      const removedEmail = entry.cloudPass?.email ?? entry.account?.email ?? null;
      removedEmails.set(entry.id, removedEmail);
      // Keep the email and folder so old chats can find a matching native login.
      file.removed = [
        ...file.removed.filter((removed) => !(removed.id === entry.id && pathsEqual(removed.configHome, entry.configHome))),
        {
          id: entry.id,
          provider: entry.provider,
          label: removedEmail?.trim() || entry.label || entry.id,
          configHome: entry.configHome,
          removedAt: now().toISOString(),
        },
      ].slice(-MAX_REMOVED_RECORDS);
      brokenLogins.delete(entry.id);
    }
    file.instances = kept;
    const currentDefault = file.defaults.claude;
    if (currentDefault && isClaudePassAccountId(currentDefault)) {
      const native = workingNativeClaudeForEmail(file, removedEmails.get(currentDefault) ?? null);
      if (native && native.id !== "claude") file.defaults.claude = native.id;
      else delete file.defaults.claude;
    } else if (!removedEmails.size) {
      return;
    }
    writeFile(file);
    emit({ reason: "refresh", provider: "claude" });
  }

  /**
   * Every config home on this machine that can hold one of `provider`'s chat
   * threads: the listed accounts, then removed ones (recorded, newest
   * removal first), then account folders under `provider-homes` that nothing
   * names any more. Removing an account deletes nothing, so its home still
   * holds the real copy of every conversation that ran there; a move that
   * reads only the listed accounts copies a stale copy instead.
   */
  function conversationHomes(provider: ProviderInstanceProvider): ProviderConversationHome[] {
    const file = readFile();
    const homes: ProviderConversationHome[] = [];
    const add = (home: ProviderConversationHome): void => {
      if (!home.configHome.trim() || homes.some((entry) => pathsEqual(entry.configHome, home.configHome))) return;
      homes.push(home);
    };
    for (const record of allRecords(file)) {
      if (record.provider !== provider) continue;
      add({ id: record.id, label: toPublic(record, file).label, configHome: record.configHome, removed: false });
    }
    for (const record of [...file.removed].reverse()) {
      if (record.provider !== provider) continue;
      add({ id: record.id, label: record.label, configHome: record.configHome, removed: true });
    }
    const root = path.join(options.adeDir, INSTANCE_HOMES_DIR, provider);
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      // No account folders on this machine.
    }
    for (const entry of entries.filter((item) => item.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
      add({ id: entry.name, label: entry.name, configHome: path.join(root, entry.name), removed: true });
    }
    return homes;
  }

  /**
   * A removed account by the id a chat still records: its name and home, or
   * null when the id names a listed account or nothing this machine had.
   */
  function removedAccount(
    provider: ProviderInstanceProvider,
    id: string,
  ): { id: string; label: string; configHome: string } | null {
    const requested = typeof id === "string" ? id.trim() : "";
    if (!requested) return null;
    const file = readFile();
    const listed = findRecord(file, requested, provider);
    if (listed?.ownLoginRemoved) return { id: listed.id, label: "this computer's own login", configHome: listed.configHome };
    if (listed) return null;
    const recorded = [...file.removed].reverse().find((entry) => entry.provider === provider && entry.id === requested);
    if (recorded) return { id: recorded.id, label: recorded.label, configHome: recorded.configHome };
    // Removed before removals were recorded: its folder is all that is left.
    if (!/^[a-z0-9-]+$/.test(requested)) return null;
    const configHome = path.join(options.adeDir, INSTANCE_HOMES_DIR, provider, requested);
    return fs.existsSync(configHome) ? { id: requested, label: requested, configHome } : null;
  }

  function snapshot(): ProviderInstanceRegistry {
    const file = readFile();
    return {
      instances: listedRecords(file).map((record) => toPublic(record, file)),
      settings: {
        claude: settingsOf("claude", file),
        codex: settingsOf("codex", file),
      },
    };
  }

  /** Explicit machine-local preset bindings, without exposing their sources. */
  function getPresetBindings(): string[] {
    return [...readFile().presetBindings];
  }

  function hasPresetBinding(id: string): boolean {
    const normalized = typeof id === "string" ? id.trim() : "";
    return normalized.length > 0 && readFile().presetBindings.includes(normalized);
  }

  return {
    registryPath,
    list,
    get,
    missingAccountError,
    getDefault,
    resolve,
    snapshot,
    create,
    remove,
    syncSavedPlans,
    syncCodexPlans,
    holdsSavedPlans,
    ownLoginDead,
    rename,
    setDefault,
    setAccent,
    dismissReplaced,
    removeOwnLogin,
    restoreOwnLogin,
    /**
     * True when `account` is a login the person removed from DAEX here. The
     * sign-in copy (`providerLoginCapture.ts`) reads it, so such a login is
     * never put in the DAEX account.
     */
    isOwnLoginRemoved: (provider: ProviderInstanceProvider, account: { email?: string | null; id?: string | null } | null | undefined): boolean =>
      isRemovedOwnLogin(readFile(), provider, account ?? undefined),
    /** This computer's own login of the provider is one the person removed here. */
    ownLoginRemovedHere: (provider: ProviderInstanceProvider): boolean => ownLoginRemovedIn(provider, readFile()),
    /**
     * What the provider status line needs from the accounts, in one read:
     * providers with a signed-in account, providers whose own login is known
     * broken, and providers whose own login the person removed here.
     */
    connectionSignals(): ProviderConnectionSignals {
      const file = readFile();
      const all = listedRecords(file).map((record) => toPublic(record, file));
      return {
        signedInAccountProviders: new Set(all.filter((entry) => entry.signedIn).map((entry) => entry.provider)),
        brokenDefaultProviders: new Set(all.filter((entry) => entry.id === entry.provider && entry.loginBroken === true).map((entry) => entry.provider)),
        removedDefaultProviders: new Set(PROVIDER_INSTANCE_PROVIDERS.filter((provider) => ownLoginRemovedIn(provider, file))),
      };
    },
    /** The codes of the logins removed here, for the account-wide list. */
    removedHereCodes: (provider: ProviderInstanceProvider): string[] => (readFile().removedOwnLogins[provider] ?? []).map((entry) => entry.code),
    /** Codes "Use again" lifted here that the account's list may still hold. */
    restoredOwnLoginCodes: (provider: ProviderInstanceProvider): string[] => (readFile().restoredOwnLogins[provider] ?? []).map((entry) => entry.code),
    /** The account's list no longer holds these: forget them. */
    forgetRestoredOwnLoginCodes(provider: ProviderInstanceProvider, codes: readonly string[]): void {
      const file = readFile();
      const left = (file.restoredOwnLogins[provider] ?? []).filter((entry) => !codes.includes(entry.code));
      if (left.length === (file.restoredOwnLogins[provider] ?? []).length) return;
      if (left.length) file.restoredOwnLogins[provider] = left;
      else delete file.restoredOwnLogins[provider];
      writeFile(file);
    },
    noteClaudeLoginEnd,
    getProviderSettings,
    setProviderSettings,
    getPresetBindings,
    hasPresetBinding,
    conversationHomes,
    removedAccount,
    loginCommand: (id: string): ProviderInstanceLoginCommand => {
      const instance = get(id);
      if (!instance) throw missingAccountError(String(id ?? "").trim());
      return loginCommandFor(instance);
    },
    /**
     * The provider CLI's own sign-out for one account, run against that
     * account's config home. The default is refused like `remove`: new chats
     * go to it, so it has to stay signed in until another account is the
     * default.
     */
    logoutCommand: (id: string): ProviderInstanceLoginCommand => logoutCommandFor(id).command,
    /**
     * Runs one account's logout with `setDefault` refused for it meanwhile.
     * The default check and the mark happen together, before any await.
     */
    async whileSigningOut<T>(id: string, run: (command: ProviderInstanceLoginCommand) => Promise<T>): Promise<T> {
      const { instance, command } = logoutCommandFor(id);
      if (signingOut.has(instance.id)) throw new Error("This account is already being signed out.");
      signingOut.add(instance.id);
      try {
        return await run(command);
      } finally {
        signingOut.delete(instance.id);
      }
    },
    refreshAccounts,
    setLoginBroken,
    retireClaudePassAccounts,
    /** Every write emits; returns the unsubscribe. */
    onChange(listener: (change: ProviderInstanceStoreChange) => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export type ProviderInstanceStore = ReturnType<typeof createProviderInstanceStore>;

/**
 * The env patch that points one provider CLI at one account's config home.
 *
 * Always a patch spread onto a copy of the caller's environment — never a
 * mutation of `process.env`, and never a rewritten `HOME`. Rewriting `HOME`
 * would move every other tool's config at the same time; ADE moves exactly the
 * one directory the provider owns.
 */
/**
 * The env that carries one Claude account's prompt cache choices to a Claude
 * process. Each of the two lifetimes (main conversation, subagents) is left
 * out when the account made no choice for it or `env` already states it. Only
 * for a launch that runs on the account's own login — a preset or a stored
 * credential bills somewhere else and must not get it.
 */
export function claudeAccountPromptCacheEnv(
  instanceId: string | null | undefined,
  env: NodeJS.ProcessEnv,
): Record<string, string> {
  const statesSubagent = Boolean(env[CLAUDE_SUBAGENT_PROMPT_CACHE_TTL_ENV]?.trim());
  const statesMain = Boolean(env[CLAUDE_MAIN_PROMPT_CACHE_TTL_ENV]?.trim());
  if (statesSubagent && statesMain) return {};
  try {
    const { subagentPromptCacheTtl, mainPromptCacheTtl } = getMachineProviderInstanceStore().resolve("claude", instanceId).instance;
    return {
      ...(subagentPromptCacheTtl && !statesSubagent ? { [CLAUDE_SUBAGENT_PROMPT_CACHE_TTL_ENV]: subagentPromptCacheTtl } : {}),
      ...(mainPromptCacheTtl && !statesMain ? { [CLAUDE_MAIN_PROMPT_CACHE_TTL_ENV]: mainPromptCacheTtl } : {}),
    };
  } catch {
    // An unreadable registry must not stop a launch; Claude Code's default applies.
    return {};
  }
}

/**
 * True when this Claude account's owner chose to stop a turn that draws on
 * extra usage. An unreadable registry answers false: Claude Code's own
 * behavior (continue) applies.
 */
export function claudeAccountStopsOnExtraUsage(instanceId: string | null | undefined): boolean {
  try {
    return getMachineProviderInstanceStore().resolve("claude", instanceId).instance.onExtraUsage === "stop";
  } catch {
    return false;
  }
}

export function providerInstanceEnvPatch(
  instance: { id: string; provider: ProviderInstanceProvider; configHome: string } | null | undefined,
  options: { allowDefaultConfigHome?: boolean } = {},
): Record<string, string> {
  if (!instance) return {};
  return providerInstanceLaunchEnv(instance.provider, instance, options);
}

/**
 * One store per machine ADE directory: two stores over one file would clobber
 * each other's writes, since every mutation is read-modify-write.
 */
const shared = new Map<string, ProviderInstanceStore>();

export function getSharedProviderInstanceStore(
  adeDir: string,
  options?: Omit<CreateProviderInstanceStoreOptions, "adeDir">,
): ProviderInstanceStore {
  const existing = [...shared.entries()].find(([key]) => pathsEqual(key, adeDir));
  if (existing) return existing[1];
  const store = createProviderInstanceStore({ adeDir, ...(options ?? {}) });
  shared.set(adeDir, store);
  return store;
}

export function resetSharedProviderInstanceStoresForTests(): void {
  shared.clear();
}

/**
 * The store for THIS machine's ADE home — the one every surface should use.
 *
 * The registry is machine-local, so there is nothing to plumb through the
 * runtime graph: the desktop main process, the daemon's action domain, the PTY
 * service and the usage poller all resolve the same `ADE_HOME` and therefore
 * the same store. Keeping the lookup here (rather than a field on `AdeRuntime`)
 * is what lets a caller in any of those processes read accounts without the
 * service graph being wired for it first.
 */
export function getMachineProviderInstanceStore(
  env: NodeJS.ProcessEnv = process.env,
): ProviderInstanceStore {
  return getSharedProviderInstanceStore(resolveMachineAdeDir(env), { env });
}

/**
 * The provider account a launch should run under, or null when this launch has
 * nothing to point at.
 *
 * Null covers three cases that must all behave identically — no id was asked
 * for (unless the machine's own login was removed here), the provider has no
 * config-home identity (everything but Claude and Codex), or the store is
 * unreadable. In all three the CLI inherits whatever
 * config home the environment already names, which is what ADE did before
 * accounts existed.
 *
 * When an id IS asked for and no longer names an account, the store's
 * `resolve` silently substitutes the provider's default. That fallback is
 * deliberate and unannounced: a removed account must not strand a session.
 *
 * It lives beside the store rather than in `ptyService`, because the PTY
 * service, the chat CLI launcher, the RPC server, the sync command service and
 * the harness preset resolver all need the same three-case rule; when it lived
 * in `ptyService` the preset resolver could not import it (the two modules
 * would form a load-time cycle) and kept a second copy.
 */
export function resolveProviderInstanceForLaunch(
  provider: string,
  instanceId: string | null | undefined,
): Pick<ProviderInstance, "id" | "provider" | "configHome" | "account"> | null {
  const requested = typeof instanceId === "string" ? instanceId.trim() : "";
  if (!isProviderInstanceProvider(provider)) return null;
  const store = getMachineProviderInstanceStore();
  // The machine's own login is one the person removed here ("Remove login"):
  // a launch that names no account runs on their default, never on it.
  if (!requested && !store.ownLoginRemovedHere(provider)) return null;
  const { instance } = store.resolve(provider, requested || undefined);
  if (!instance.configHome?.trim()) return null;
  return { id: instance.id, provider: instance.provider, configHome: instance.configHome, account: instance.account };
}
