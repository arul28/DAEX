import { createHash, randomBytes } from "node:crypto";
import {
  decodeOpenCodeRegistryId,
  ensureOpenCodeBaseURL,
  getLocalProviderDefaultEndpoint,
  type LocalProviderFamily,
  type ModelDescriptor,
} from "../../../shared/modelRegistry";
import type { OpenCodeMcpServerConfig } from "../../../shared/callerMcpServers";
import { isOpenCodeHouseProvider, OPENCODE_HOUSE_PROVIDER_IDS } from "../../../shared/opencodeProviders";
import type {
  AiCustomProviderConfig,
  AiLocalProviderConfigs,
  EffectiveProjectConfig,
  ProjectConfigFile,
} from "../../../shared/types";
import { stableStringify } from "../shared/utils";
import type { PermissionMode } from "../ai/tools/universalTools";
import { getOpenCodeApiConnectionProviders } from "./openCodeApiConnections";
import type { OpenCodeServerConfig, OpenCodeServerProfile } from "./openCodeServer";

/**
 * ADE's generated OpenCode 2.0 config, in the native 2.0 shape.
 *
 * It reaches the server through `OPENCODE_CONFIG` (see `openCodeServer.ts`) and
 * layers over the user's own global config. It holds only what is the same for
 * every chat on a server — providers, ADE's agents, skills — so every ordinary
 * chat shares one server. Per-chat context (worktree, lineage, mode rules) goes
 * to the session as an instruction entry instead.
 */

export type OpenCodeAgentProfile = "ade-plan" | "ade-edit" | "ade-full-auto" | "ade-helper";

export type DiscoveredLocalModelEntry = {
  provider: LocalProviderFamily;
  modelId: string;
  /** Whether the model is actively loaded/running. Only loaded models are injected into OpenCode config. */
  loaded?: boolean;
};

type PermissionEffect = "allow" | "ask" | "deny";

/**
 * The 2.0 permission actions ADE states. A typo would compile against a plain
 * string and silently not apply, so the set is closed.
 */
type OpenCodePermissionAction =
  | "*"
  | "edit"
  | "shell"
  | "read"
  | "webfetch"
  | "websearch"
  | "generate_image"
  | "doom_loop"
  | "external_directory"
  | "question"
  | "subagent"
  | "skill"
  | "opencode_api"
  | "opencode_worktree_create"
  | "opencode_worktree_list"
  | "opencode_session_move"
  | "opencode_session_create"
  | "opencode_session_prompt"
  | "opencode_session_interrupt";

export type OpenCodePermissionRule = {
  action: OpenCodePermissionAction;
  resource: string;
  effect: PermissionEffect;
};

type OpenCodeModelBlock = { name?: string };

export type OpenCodeProviderBlock = {
  name?: string;
  package?: string;
  settings?: Record<string, unknown>;
  /** Wire quirks of the endpoint (2.0.28+), such as which prompt-cache markers it takes. */
  compatibility?: Record<string, unknown>;
  /** Static HTTP headers merged onto every request to this provider. */
  headers?: Record<string, string>;
  models?: Record<string, OpenCodeModelBlock>;
};

export type OpenCodeProviderMap = Record<string, OpenCodeProviderBlock>;

export type BuildOpenCodeConfigArgs = {
  projectConfig: ProjectConfigFile | EffectiveProjectConfig;
  /** Dynamically discovered models from local provider endpoints (e.g. LM Studio /v1/models). */
  discoveredLocalModels?: DiscoveredLocalModelEntry[];
  mcpServers?: Record<string, OpenCodeMcpServerConfig>;
  /** Extra skill roots, added to OpenCode's own skill discovery. */
  agentSkillRoots?: readonly string[];
  /** The server hides the user's config, so ADE must supply everything it needs. */
  isolated?: boolean;
  /**
   * A personal (no-project) chat. It gets no ADE skills, so its config differs
   * from the lane chats' and it runs on a shared server of its own.
   */
  personal?: boolean;
  /**
   * Provider blocks a harness preset contributes for ONE session. Merged last,
   * so the preset outranks a same-named configured provider for that session;
   * a config with presets always gets a profile (server) of its own.
   */
  presetProviders?: OpenCodeProviderMap;
  nativeAccount?: { source: string; id: string };
  /**
   * Override synced account API connection providers (`daex-<uuid>`). When
   * omitted, reads the current in-memory synced connections for the signed-in account.
   */
  apiConnectionProviders?: OpenCodeProviderMap;
};

function trimToUndefined(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

const rule = (action: OpenCodePermissionAction, effect: PermissionEffect, resource = "*"): OpenCodePermissionRule => ({
  action,
  resource,
  effect,
});

/**
 * OpenCode's own tools that start, message, stop or move other chats, off in
 * every mode, Full access too (owner's rule: an agent makes chats the DAEX way,
 * `daex new chat`). DAEX cannot show, name or stop a session they start.
 *
 * Lane chats share one server, so a Plan or Edit chat could have a Full access
 * chat act for it. In 2.7.0 Code Mode can also reach sessions and worktrees
 * through fetch("opencode:///api/..."). These routes have their own permission,
 * independent of shell, webfetch and the individual tools. Deny every route
 * after any mode wildcard. The separate subagent tool stays available.
 */
export const OPENCODE_SESSION_TOOL_RULES: readonly OpenCodePermissionRule[] = [
  rule("opencode_session_move", "deny"),
  rule("opencode_session_create", "deny"),
  rule("opencode_session_prompt", "deny"),
  rule("opencode_session_interrupt", "deny"),
  rule("opencode_api", "deny"),
];

/** What a Verify reviewer may not use. Code Mode's `fetch()` goes by `webfetch`. */
const CHECKOUT_ONLY_DENIED = ["webfetch", "websearch", "external_directory", "skill"] as const;

/**
 * Rules that keep a chat inside the lane ADE gave it, in every mode but Full
 * access, which keeps only the session tool rules above.
 *
 * OpenCode 2.0.27 added Code Mode tools that create, list and remove git
 * worktrees and move a session to another directory. ADE owns worktrees (they
 * are lanes), so a worktree an agent creates is one ADE never tracks, and a
 * session that moves leaves the lane its chat is bound to. A tool whose
 * permission name is denied outright is left out of the model's catalog; Code
 * Mode tools without a permission of their own go by `opencode_<name>`
 * (verified against 2.0.29). 2.4 moved the session tool to the
 * `opencode.session` namespace as `move`, and names it `<namespace>_<name>`
 * with dots as underscores, so it is still `opencode_session_move` (2.4.2
 * source). As of 2.7.0 `worktree_create` checks `edit` on the project root
 * and `worktree_remove` checks `edit` on the target directory. The lane root
 * is `.` or, for a session started in a subdirectory, `..`, `../..`, etc.
 * Match just those directories, leaving file edits to the mode. Keep the
 * named deny for older servers.
 */
export const OPENCODE_LANE_GUARD_RULES: readonly OpenCodePermissionRule[] = [
  rule("opencode_worktree_create", "deny"),
  rule("opencode_worktree_list", "deny"),
  ...OPENCODE_SESSION_TOOL_RULES,
  rule("edit", "deny", "."),
  rule("edit", "deny", ".."),
  rule("edit", "deny", "*/.."),
];

/**
 * Ordered rules per ADE mode, then the lane guard (last, so a mode's
 * `* allow` cannot re-open it). OpenCode evaluates the last match, after its own
 * base policy (`* allow`, then asks for external directories and `.env` reads)
 * and its managed-directory allows, so these rules only state what ADE changes.
 * Full access is `* allow` and the session tool rules: no lane guard, so
 * worktree tools work there as they do in the user's own OpenCode.
 */
export function buildOpenCodePermissions(mode: PermissionMode | "helper"): OpenCodePermissionRule[] {
  if (mode === "full-auto") return [...buildOpenCodeModeRules(mode), ...OPENCODE_SESSION_TOOL_RULES];
  return [...buildOpenCodeModeRules(mode), ...OPENCODE_LANE_GUARD_RULES];
}

function buildOpenCodeModeRules(mode: PermissionMode | "helper"): OpenCodePermissionRule[] {
  if (mode === "full-auto") {
    // Full access means no prompts at all, including external directories and
    // `.env` reads, which the base policy asks about.
    return [rule("*", "allow")];
  }
  if (mode === "plan") {
    return [
      rule("edit", "deny"),
      // A shell command that only reads is answered without a card (the chat
      // service's `permission.asked` handler); any other still asks.
      rule("shell", "ask"),
      rule("doom_loop", "ask"),
      // Subagents stay allowed: these rules also go on the session, and a child
      // inherits session rules, so a plan-mode child cannot edit either.
      // Leave webfetch and execute to OpenCode's configured policy. Ordinary
      // web requests now use Code Mode fetch() and still check webfetch.
    ];
  }
  if (mode === "helper") {
    // One-shot helper (titles, names, summaries): it answers in words and
    // nothing else. Every tool is denied outright, which leaves it out of the
    // model's catalog: a free model that still reached for a read or a skill
    // spent its only step on it and answered "Maximum steps for this agent
    // have been reached" (live pass 16).
    return [rule("*", "deny")];
  }
  return [
    rule("edit", "ask"),
    rule("shell", "ask"),
    rule("doom_loop", "ask"),
  ];
}

/**
 * The ADE mode an OpenCode permission mode maps to, or null for none.
 * `config-toml` (and no mode at all) defers to the user's own OpenCode config,
 * so DAEX sets only the guard rules. Unknown modes run as edit.
 */
export function adeOpenCodeMode(mode: string | null | undefined): PermissionMode | null {
  if (!mode || mode === "config-toml") return null;
  return mode === "plan" || mode === "full-auto" ? mode : "edit";
}

/**
 * The rules ADE puts on the session itself. OpenCode gives a child session its
 * parent's session rules, but not its parent's agent rules, so without these a
 * `general` subagent in edit mode writes files with no ask. A session on the
 * user's own config (`config-toml`) gets only the lane guard: its permission
 * policy is the user's, but the lane is still ADE's. `checkoutOnly` is for a
 * Verify reviewer: it reads a stranger's text, so it gets no way out to the web.
 */
export function openCodeSessionRulesFor(mode: string | null | undefined, options: { images?: boolean; checkoutOnly?: boolean } = {}): OpenCodePermissionRule[] {
  const effective = adeOpenCodeMode(mode);
  const rules = effective ? buildOpenCodePermissions(effective) : [...OPENCODE_LANE_GUARD_RULES];
  // Last, because the last matching rule wins.
  return [
    ...rules,
    ...(options.images === false ? [rule("generate_image", "deny")] : []),
    ...(options.checkoutOnly ? CHECKOUT_ONLY_DENIED.map((action) => rule(action, "deny")) : []),
  ];
}

/** The ADE agent a session runs under for a permission mode, or null when ADE sets none. */
export function openCodeAgentFor(mode: string | null | undefined): OpenCodeAgentProfile | null {
  const effective = adeOpenCodeMode(mode);
  if (effective === "plan") return "ade-plan";
  if (effective === "full-auto") return "ade-full-auto";
  return effective ? "ade-edit" : null;
}

/** Config delegates permissions to files an isolated server deliberately cannot load. */
export function assertOpenCodeAgentAllowed(isolated: boolean, agent: OpenCodeAgentProfile | null): void {
  if (isolated && !agent) {
    throw new Error("This OpenCode session can't load your Config permissions. Choose Plan or Edit to continue.");
  }
}

function normalizeProviderModelId(descriptor: ModelDescriptor): string {
  const candidate = descriptor.providerModelId.trim();
  const providerPrefix = `${descriptor.family}/`;
  if (candidate.toLowerCase().startsWith(providerPrefix)) {
    const stripped = candidate.slice(providerPrefix.length).trim();
    return stripped || candidate;
  }
  return candidate;
}

/** The `{ providerID, id }` OpenCode 2.0 expects for a model in ADE's registry. */
export function resolveOpenCodeModelRef(descriptor: ModelDescriptor): { providerID: string; id: string } {
  const opPid = descriptor.openCodeProviderId?.trim();
  const opMid = descriptor.openCodeModelId?.trim();
  if (opPid && opMid) return { providerID: opPid, id: opMid };
  if (descriptor.providerRoute === "opencode" || descriptor.openCodeProviderId) {
    const decoded = decodeOpenCodeRegistryId(descriptor.id);
    if (decoded) return { providerID: decoded.openCodeProviderId, id: decoded.openCodeModelId };
  }
  return { providerID: descriptor.family, id: normalizeProviderModelId(descriptor) };
}

/**
 * Provider ids OpenCode ships in its built-in catalog. A custom model slug
 * (`providerId/modelId`) on one of these may be declared with an empty model
 * block — OpenCode already knows the package and endpoint. Slugs for other
 * providers that are not user-configured are dropped: a bare block would leave
 * OpenCode unable to load the provider.
 */
const KNOWN_OPENCODE_CATALOG_PROVIDER_IDS: ReadonlySet<string> = new Set([
  "openai",
  "anthropic",
  "google",
  "google-vertex",
  "azure",
  "amazon-bedrock",
  "openrouter",
  "groq",
  "mistral",
  "deepseek",
  "xai",
  "togetherai",
  "fireworks-ai",
  "cerebras",
  "cohere",
  "perplexity",
  "deepinfra",
  "github-copilot",
  "github-models",
  "huggingface",
  "moonshotai",
  "zhipuai",
  "ollama",
  "lmstudio",
]);

// Zen and Go accept only the exact launch preset, including Zen's "public"
// free-model key. OpenCode guards its Console plugin against removal, so
// the server must also start without any active Console credentials.
function reservedForOpenCodeLaunch(id: string): boolean {
  return isOpenCodeHouseProvider(id.trim().toLowerCase());
}

/** An AI SDK npm package in 2.0's `package` syntax. */
function aiSdkPackage(npm: string | null | undefined): string {
  const trimmed = trimToUndefined(npm);
  if (!trimmed || trimmed === "@ai-sdk/openai-compatible") return "@opencode/ai/providers/openai-compatible";
  return trimmed.startsWith("aisdk:") || trimmed.startsWith("@opencode/") ? trimmed : `aisdk:${trimmed}`;
}

function buildProviders(args: BuildOpenCodeConfigArgs): OpenCodeProviderMap | undefined {
  // Every project setting the config reads comes from this one projection,
  // which also decides the shared server (`sharedOpenCodeProfileFor`).
  const { apiKeys, localProviders, customProviders, customModelSlugs } = projectOpenCodeSettings(args.projectConfig);
  const providers: OpenCodeProviderMap = {};

  const addApiKey = (id: string, key: string | null | undefined): void => {
    if (reservedForOpenCodeLaunch(id)) return;
    const apiKey = trimToUndefined(key);
    if (!apiKey) return;
    const existing = providers[id];
    providers[id] = { ...existing, settings: { ...existing?.settings, apiKey } };
  };

  // Resolve a stored API key for a specific provider id. A no-op when the key
  // store is unavailable (e.g. unit tests), so the config still builds.
  let resolveStoredApiKey: (id: string) => string | null = () => null;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const store = require("../ai/apiKeyStore") as {
      getAllApiKeys: () => Record<string, string>;
      getApiKey: (id: string) => string | null;
    };
    for (const [providerId, key] of Object.entries(store.getAllApiKeys())) {
      addApiKey(providerId.trim().toLowerCase(), key);
    }
    resolveStoredApiKey = (id: string) => store.getApiKey(id);
  } catch {
    // Key store may not be available (e.g. unit tests).
  }
  // Project-config keys win over stored ones.
  for (const [providerId, key] of Object.entries(apiKeys)) addApiKey(providerId, key);

  const discoveredByFamily = new Map<LocalProviderFamily, DiscoveredLocalModelEntry[]>();
  for (const entry of args.discoveredLocalModels ?? []) {
    const list = discoveredByFamily.get(entry.provider) ?? [];
    list.push(entry);
    discoveredByFamily.set(entry.provider, list);
  }

  const addLocalProvider = (
    family: LocalProviderFamily,
    settings: AiLocalProviderConfigs[LocalProviderFamily] | undefined,
  ): void => {
    if (settings?.enabled === false) return;
    const models: Record<string, OpenCodeModelBlock> = {};
    for (const { modelId, loaded } of discoveredByFamily.get(family) ?? []) {
      if (loaded === false) continue;
      models[modelId] = { name: modelId };
    }
    const endpoint = trimToUndefined(settings?.endpoint);
    const modelCount = Object.keys(models).length;
    // Say nothing about a provider the user never set up: ADE's config layers
    // over the user's, and an invented endpoint would repoint a remote host the
    // user configured back at localhost.
    if (!endpoint && !modelCount) return;
    // Only an isolated server may fill in ollama's default endpoint: it loads no
    // user config, so nothing else can supply the address and nothing is clobbered.
    const resolvedEndpoint = endpoint
      ?? (args.isolated && family === "ollama" && modelCount ? getLocalProviderDefaultEndpoint(family) : undefined);
    providers[family] = {
      ...providers[family],
      // lmstudio is in OpenCode's catalog; ollama is not and needs a package.
      ...(family === "ollama" ? { package: "@opencode/ai/providers/openai-compatible" } : {}),
      ...(resolvedEndpoint
        ? { settings: { ...providers[family]?.settings, baseURL: ensureOpenCodeBaseURL(resolvedEndpoint) } }
        : {}),
      ...(modelCount ? { models } : {}),
    };
  };
  addLocalProvider("ollama", localProviders.ollama);
  addLocalProvider("lmstudio", localProviders.lmstudio);

  addCustomProviders(providers, customProviders, resolveStoredApiKey);
  const apiConnectionProviders = args.apiConnectionProviders ?? getOpenCodeApiConnectionProviders();
  for (const [id, block] of Object.entries(apiConnectionProviders)) {
    if (reservedForOpenCodeLaunch(id)) continue;
    providers[id] = { ...providers[id], ...block };
  }
  mergeCustomModelSlugs(providers, customModelSlugs);

  for (const [id, block] of Object.entries(args.presetProviders ?? {})) {
    providers[id] = { ...providers[id], ...block };
  }
  // A native subscription must never inherit a project, stored or preset
  // key under the same integration. The account lives in OpenCode's store.
  if (args.nativeAccount) {
    const source = args.nativeAccount.source.trim().toLowerCase();
    for (const id of Object.keys(providers)) {
      if (id.trim().toLowerCase() === source) delete providers[id];
    }
  }
  return Object.keys(providers).length ? providers : undefined;
}

function addCustomProviders(
  providers: OpenCodeProviderMap,
  customProviders: AiCustomProviderConfig[] | undefined,
  resolveStoredApiKey: (id: string) => string | null,
): void {
  for (const entry of customProviders ?? []) {
    const id = entry?.id?.trim();
    if (id && reservedForOpenCodeLaunch(id)) continue;
    const baseURL = entry?.baseURL?.trim();
    const models = (entry?.models ?? [])
      .map((model) => model?.trim())
      .filter((model): model is string => Boolean(model));
    if (!id || !baseURL || models.length === 0) {
      console.warn("opencode.custom_provider_skipped", {
        id: entry?.id,
        reason: !id ? "missing-id" : !baseURL ? "missing-baseURL" : "no-models",
      });
      continue;
    }
    const apiKey = trimToUndefined(resolveStoredApiKey(id));
    const existing = providers[id];
    providers[id] = {
      ...existing,
      package: aiSdkPackage(entry.npm),
      name: trimToUndefined(entry.name) ?? id,
      settings: {
        ...existing?.settings,
        baseURL,
        ...(apiKey ? { apiKey } : {}),
        ...(entry.encoding ? { encoding: entry.encoding } : {}),
      },
      ...(entry.cacheFormat
        ? { compatibility: { ...existing?.compatibility, cacheFormat: entry.cacheFormat } }
        : {}),
      models: {
        ...existing?.models,
        ...Object.fromEntries(models.map((modelId) => [modelId, {}])),
      },
    };
  }
}

function mergeCustomModelSlugs(providers: OpenCodeProviderMap, customModelSlugs: string[] | undefined): void {
  for (const raw of customModelSlugs ?? []) {
    const slug = raw?.trim();
    if (!slug) continue;
    const slashIndex = slug.indexOf("/");
    const providerId = slashIndex > 0 ? slug.slice(0, slashIndex).trim() : "";
    if (reservedForOpenCodeLaunch(providerId)) continue;
    const modelId = slashIndex > 0 ? slug.slice(slashIndex + 1).trim() : "";
    if (!providerId || !modelId) {
      console.warn("opencode.custom_model_slug_skipped", { slug: raw, reason: "malformed" });
      continue;
    }
    const existing = providers[providerId];
    if (existing || KNOWN_OPENCODE_CATALOG_PROVIDER_IDS.has(providerId.toLowerCase())) {
      providers[providerId] = {
        ...existing,
        models: { ...existing?.models, [modelId]: existing?.models?.[modelId] ?? {} },
      };
      continue;
    }
    console.warn("opencode.custom_model_slug_skipped", { slug: raw, reason: "unknown-provider" });
  }
}

export function buildOpenCodeConfig(args: BuildOpenCodeConfigArgs): OpenCodeServerConfig {
  const providers = buildProviders(args);
  const skills = (args.agentSkillRoots ?? []).map((root) => root.trim()).filter(Boolean);
  // The mode agents stay visible: OpenCode's terminal app replaces a hidden
  // agent with `build` on its first prompt, which would run a plan-mode
  // terminal with edits allowed. Only the one-shot helper is hidden.
  const agent = (mode: PermissionMode | "helper", extra: Record<string, unknown> = {}) => ({
    mode: "primary",
    hidden: mode === "helper",
    permissions: buildOpenCodePermissions(mode),
    ...extra,
  });
  return {
    ...(providers ? { providers } : {}),
    ...(args.mcpServers && Object.keys(args.mcpServers).length ? { mcp: { servers: args.mcpServers } } : {}),
    ...(skills.length ? { skills } : {}),
    policies: [
      // A child copies session permissions at creation. Cover older children
      // that still have a pre-2.7 "* allow" after their parent resumes.
      { action: "tool.use", resource: "opencode_api:*", effect: "deny" },
      // Block new native Console sign-ins while allowing preset-backed models.
      // This policy does not affect existing credentials or their refresh.
      ...OPENCODE_HOUSE_PROVIDER_IDS.map((resource) => ({ action: "integration.connect", resource, effect: "deny" })),
    ],
    agents: {
      "ade-plan": agent("plan"),
      "ade-edit": agent("edit"),
      "ade-full-auto": agent("full-auto"),
      // With `steps: 1` the first step was also the last, so OpenCode sent its
      // "maximum steps reached" prompt with the request itself. A helper has
      // no tools, so it answers in one step; the bound is only a backstop.
      "ade-helper": agent("helper", { steps: 4 }),
    },
    // ADE has no share UI, and pins the binary itself.
    ...(args.projectConfig.ai?.compaction?.opencode ? { compaction: {
      ...(args.projectConfig.ai.compaction.opencode.reserveTokens ? { buffer: args.projectConfig.ai.compaction.opencode.reserveTokens } : {}),
      ...(args.projectConfig.ai.compaction.opencode.keepRecentTokens ? { keep: { tokens: args.projectConfig.ai.compaction.opencode.keepRecentTokens } } : {}),
    } } : {}),
    share: "disabled",
    update: "disable",
    // DAEX has its own automations and stops an idle server, which would miss
    // OpenCode's (2.4+) timers. 2.0.x ignores the key.
    automations: false,
  };
}

/**
 * The server profile a config belongs on. Configs that differ per chat (their
 * own MCP servers, a preset provider, an isolated surface) cannot share the
 * common server, so they get one keyed by their content.
 */
/** The shared server for projects with no OpenCode settings of their own. */
export const SHARED_OPENCODE_PROFILE: OpenCodeServerProfile = { key: "shared", isolated: false, shared: true };

export const PERSONAL_OPENCODE_PROFILE: OpenCodeServerProfile = { key: "shared:personal", isolated: false, shared: true };

type ProjectOpenCodeSettings = {
  compaction: unknown;
  apiKeys: NonNullable<NonNullable<EffectiveProjectConfig["ai"]>["apiKeys"]>;
  localProviders: NonNullable<NonNullable<EffectiveProjectConfig["ai"]>["localProviders"]>;
  customProviders: NonNullable<NonNullable<EffectiveProjectConfig["ai"]>["customProviders"]>;
  customModelSlugs: NonNullable<NonNullable<EffectiveProjectConfig["ai"]>["customModelSlugs"]>;
};

/** The project settings the generated config reads: keys, local servers, custom providers and slugs. */
function projectOpenCodeSettings(projectConfig: ProjectConfigFile | EffectiveProjectConfig): ProjectOpenCodeSettings {
  const ai = projectConfig.ai ?? {};
  return {
    compaction: projectConfig.ai?.compaction?.opencode ?? null,
    apiKeys: ai.apiKeys ?? {},
    localProviders: ai.localProviders ?? {},
    customProviders: ai.customProviders ?? [],
    customModelSlugs: ai.customModelSlugs ?? [],
  };
}

function hasProjectOpenCodeSettings(settings: ProjectOpenCodeSettings): boolean {
  return Boolean(settings.compaction) || Object.keys(settings.apiKeys).length > 0
    || Object.keys(settings.localProviders).length > 0
    || settings.customProviders.length > 0
    || settings.customModelSlugs.length > 0;
}

/**
 * Salted per process: profile keys appear in logs, and the settings hold API
 * keys, so a key must not be a stable fingerprint of a secret across runs.
 */
const PROFILE_DIGEST_SALT = randomBytes(16).toString("hex");

function digestOf(value: unknown): string {
  return createHash("sha256").update(PROFILE_DIGEST_SALT).update(stableStringify(value)).digest("hex").slice(0, 16);
}

/**
 * The shared server for a project. One brain can serve several projects, and
 * their settings can differ; one config file per server would make them
 * overwrite each other. Projects with the same settings (the usual case)
 * still share one server.
 */
export function sharedOpenCodeProfileFor(projectConfig: ProjectConfigFile | EffectiveProjectConfig): OpenCodeServerProfile {
  const settings = projectOpenCodeSettings(projectConfig);
  return hasProjectOpenCodeSettings(settings)
    ? { key: `shared:${digestOf(settings)}`, isolated: false, shared: true }
    : SHARED_OPENCODE_PROFILE;
}

export function openCodeProfileFor(args: {
  projectConfig: ProjectConfigFile | EffectiveProjectConfig;
  isolated?: boolean;
  personal?: boolean;
  mcpServers?: Record<string, OpenCodeMcpServerConfig>;
  presetProviders?: OpenCodeProviderMap;
  nativeAccount?: { source: string; id: string };
}): OpenCodeServerProfile {
  const hasMcp = Boolean(args.mcpServers && Object.keys(args.mcpServers).length);
  const hasPreset = Boolean(args.presetProviders && Object.keys(args.presetProviders).length);
  if (!args.isolated && !args.nativeAccount && !hasMcp && !hasPreset) {
    return args.personal ? PERSONAL_OPENCODE_PROFILE : sharedOpenCodeProfileFor(args.projectConfig);
  }
  const digest = digestOf({
    isolated: Boolean(args.isolated),
    personal: Boolean(args.personal),
    mcp: args.mcpServers ?? {},
    preset: args.presetProviders ?? {},
    nativeAccount: args.nativeAccount,
    project: projectOpenCodeSettings(args.projectConfig),
  });
  return {
    key: `profile:${digest}`, isolated: Boolean(args.isolated || args.nativeAccount), shared: false,
    ...(args.nativeAccount ? { nativeIntegration: args.nativeAccount.source } : {}),
  };
}
