import type { ProjectConfigFile } from "../../../shared/types";
import { isRecord } from "../shared/utils";

/**
 * The keys a file from the repository may set on this computer: a legacy
 * committed `.ade/ade.yaml` on its way into local config, and a `local.yaml`
 * that is part of the repository (`localSettingsFile.ts`). Any key not listed
 * here is refused.
 *
 * They cannot start a process or an agent session, or give an agent more than
 * it has with nothing set. Two of them are not display and preference data
 * throughout, so `sanitizeCarryOverKey` filters those by field.
 */
export const CARRY_OVER_IMPORTABLE_KEYS = [
  "project",
  "environments",
  "github",
  "ai",
  "linearSync",
  "browser",
] as const satisfies readonly (keyof ProjectConfigFile)[];

/**
 * The keys a legacy committed `.ade/ade.yaml` may NOT hand to local config.
 *
 * Each one reaches an executor: `testSuites` carry a `command`, `laneTemplates`
 * and `laneEnvInit` carry `setupScript` / `dependencies` / `copyPaths`,
 * `laneOverlayPolicies` can override `envInit` per lane, and `automations`
 * launch agent sessions with an attacker-authored prompt. `git` can trigger
 * automatic rebase/push work, while `laneCleanup` can archive lanes. A clone
 * must never be able to smuggle any of them onto your machine, so they are
 * dropped rather than imported. `defaultLaneTemplate` goes with
 * `laneTemplates`: it only names one. `ui` holds the text agents are sent and
 * the address webhook URLs, with their secret token, are built on.
 */
export const CARRY_OVER_EXECUTABLE_KEYS = [
  "testSuites",
  "laneOverlayPolicies",
  "automations",
  "laneEnvInit",
  "laneTemplates",
  "defaultLaneTemplate",
  "git",
  "laneCleanup",
  "ui",
] as const satisfies readonly (keyof ProjectConfigFile)[];

/** Whether `config` sets anything at this path (`["ai", "permissions"]`). */
export function configSets(config: ProjectConfigFile, keyPath: readonly string[]): boolean {
  let value: unknown = config;
  for (const key of keyPath) value = isRecord(value) ? value[key] : undefined;
  if (value == null) return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "string") return value.trim().length > 0;
  if (isRecord(value)) return Object.keys(value).length > 0;
  return true;
}

export const hasConfigKeyValue = (config: ProjectConfigFile, key: keyof ProjectConfigFile): boolean => configSets(config, [key]);

type CarryOverAiResult = {
  value: Record<string, unknown> | undefined;
  skipped: string[];
};

export function collectSkippedConfigPaths(value: unknown, prefix: string, skipped: string[]): void {
  if (!isRecord(value) || Object.keys(value).length === 0) {
    skipped.push(prefix);
    return;
  }
  for (const [key, child] of Object.entries(value)) {
    const childPrefix = `${prefix}.${key}`;
    if (isRecord(child) && Object.keys(child).length > 0) {
      collectSkippedConfigPaths(child, childPrefix, skipped);
    } else {
      skipped.push(childPrefix);
    }
  }
}

/**
 * Fields a repository may not choose, inside keys that otherwise carry:
 * `github.prTranscriptGists` uploads the person's chats and links them from
 * their pull requests.
 */
const CARRY_OVER_REFUSED_FIELDS: { [K in keyof ProjectConfigFile]?: keyof NonNullable<ProjectConfigFile[K]> & string } = {
  github: "prTranscriptGists",
};

/** What of one importable key's value may enter local config; undefined when nothing may. */
export function sanitizeCarryOverKey(key: keyof ProjectConfigFile, value: unknown): { value: unknown; skipped: string[] } {
  if (key === "ai") return sanitizeCarryOverAiConfig(value);
  const refused = CARRY_OVER_REFUSED_FIELDS[key];
  if (!refused || !isRecord(value) || value[refused] === undefined) return { value, skipped: [] };
  const { [refused]: _refused, ...rest } = value;
  return { value: Object.keys(rest).length ? rest : undefined, skipped: [`${key}.${refused}`] };
}

/** Each stricter than what an agent may do with nothing set, which is everything. */
const PERMISSIONS_THAT_RESTRAIN: Record<string, Record<string, readonly string[]>> = {
  cli: { mode: ["read-only", "edit"], sandboxPermissions: ["read-only", "workspace-write"] },
  inProcess: { mode: ["plan", "edit"] },
  providers: { codexSandbox: ["read-only", "workspace-write"] },
};
const PROVIDER_MODES_THAT_RESTRAIN = ["plan", "edit", "default", "auto"];
const PROVIDER_LISTS = ["writablePaths", "allowedTools"];

/** The names come from the repository's file: `toString` must not find what every object has. */
const ownValue = <T>(record: Record<string, T> | undefined, key: string): T | undefined =>
  record && Object.hasOwn(record, key) ? record[key] : undefined;

/** A repository may hold agents back here, never give them more. */
function restrainingPermissions(value: unknown): { value: Record<string, unknown> | undefined; all: boolean } {
  const out: Record<string, Record<string, unknown>> = {};
  let all = isRecord(value);
  for (const [section, fields] of isRecord(value) ? Object.entries(value) : []) {
    for (const [field, child] of isRecord(fields) ? Object.entries(fields) : [["", fields] as const]) {
      const modes = ownValue(ownValue(PERMISSIONS_THAT_RESTRAIN, section), field)
        ?? (section === "providers" && !PROVIDER_LISTS.includes(field) ? PROVIDER_MODES_THAT_RESTRAIN : []);
      const restrains = (typeof child === "string" && modes.includes(child.trim()))
        || (section === "cli" && field === "maxBudgetUsd" && typeof child === "number" && child > 0);
      if (restrains) (out[section] ??= {})[field] = child;
      else all = false;
    }
  }
  return { value: Object.keys(out).length > 0 ? out : undefined, all };
}

/**
 * What a repository's `local.yaml` may set (`allowed`, as written), and where
 * the rest of it is (`refused`: a key, or a key and field). Narrower than the one-time carry-over in one way: extra models
 * stay out, as a list the person clears would come back with the next read.
 */
export function splitRepositoryConfig(raw: unknown): { allowed: Record<string, unknown>; refused: string[][] } {
  const allowed: Record<string, unknown> = {};
  const refused: string[][] = [];
  for (const [key, value] of isRecord(raw) ? Object.entries(raw) : []) {
    if (key === "version") {
      allowed[key] = value;
      continue;
    }
    if (!(CARRY_OVER_IMPORTABLE_KEYS as readonly string[]).includes(key)) {
      refused.push([key]);
      continue;
    }
    const sanitized = sanitizeCarryOverKey(key as keyof ProjectConfigFile, value);
    const skippedFields = new Set(sanitized.skipped.map((skipped) => skipped.split(".")[1]));
    let taken = sanitized.value;
    if (key === "ai" && isRecord(value)) {
      const { customModelSlugs: _extraModels, ...rest } = isRecord(taken) ? taken : {};
      const permissions = restrainingPermissions(value.permissions);
      taken = permissions.value ? { ...rest, permissions: permissions.value } : rest;
      skippedFields.add("customModelSlugs");
      if (permissions.all) skippedFields.delete("permissions");
    }
    if (taken !== undefined) allowed[key] = taken;
    for (const field of isRecord(value) ? Object.keys(value) : []) {
      if (skippedFields.has(field)) refused.push([key, field]);
    }
  }
  return { allowed, refused };
}

function sanitizeCarryOverAiConfig(value: unknown): CarryOverAiResult {
  if (!isRecord(value)) return { value: undefined, skipped: ["ai"] };

  const out: Record<string, unknown> = {};
  const skipped: string[] = [];
  const allowedTopLevel = new Set([
    "features",
    "featureModelOverrides",
    "sessionIntelligence",
    "localProviders",
    "taskRouting",
    "customModelSlugs",
    "modelId",
    "model",
    "defaultModel",
  ]);

  for (const [key, child] of Object.entries(value)) {
    if (!allowedTopLevel.has(key)) {
      collectSkippedConfigPaths(child, `ai.${key}`, skipped);
    }
  }

  const features = value.features;
  if (isRecord(features)) {
    const safe: Record<string, boolean> = {};
    for (const [key, child] of Object.entries(features)) {
      if (typeof child === "boolean") safe[key] = child;
      else collectSkippedConfigPaths(child, `ai.features.${key}`, skipped);
    }
    if (Object.keys(safe).length) out.features = safe;
  } else if (features !== undefined) {
    collectSkippedConfigPaths(features, "ai.features", skipped);
  }

  const featureModels = value.featureModelOverrides;
  if (isRecord(featureModels)) {
    const safe: Record<string, string | null> = {};
    for (const [key, child] of Object.entries(featureModels)) {
      if (child === null) safe[key] = null;
      else if (typeof child === "string" && child.trim()) safe[key] = child.trim();
      else collectSkippedConfigPaths(child, `ai.featureModelOverrides.${key}`, skipped);
    }
    if (Object.keys(safe).length) out.featureModelOverrides = safe;
  } else if (featureModels !== undefined) {
    collectSkippedConfigPaths(featureModels, "ai.featureModelOverrides", skipped);
  }

  const customModelSlugs = value.customModelSlugs;
  if (Array.isArray(customModelSlugs)) {
    const safe = customModelSlugs.filter(
      (child): child is string => typeof child === "string" && child.trim().length > 0,
    ).map((child) => child.trim());
    if (safe.length) out.customModelSlugs = safe;
    if (safe.length !== customModelSlugs.length) {
      skipped.push("ai.customModelSlugs.invalid");
    }
  } else if (customModelSlugs !== undefined) {
    collectSkippedConfigPaths(customModelSlugs, "ai.customModelSlugs", skipped);
  }

  for (const key of ["modelId", "model", "defaultModel"] as const) {
    if (typeof value[key] === "string" && value[key]!.trim()) out[key] = value[key]!.trim();
    else if (value[key] !== undefined) collectSkippedConfigPaths(value[key], `ai.${key}`, skipped);
  }

  const session = value.sessionIntelligence;
  if (isRecord(session)) {
    const safeSession: Record<string, unknown> = {};
    for (const section of ["titles", "summaries"] as const) {
      const rawSection = session[section];
      if (rawSection === undefined) continue;
      if (!isRecord(rawSection)) {
        collectSkippedConfigPaths(rawSection, `ai.sessionIntelligence.${section}`, skipped);
        continue;
      }
      const safeSection: Record<string, unknown> = {};
      for (const field of ["enabled", "modelId"] as const) {
        const child = rawSection[field];
        if (typeof child === "boolean") safeSection[field] = child;
        else if (field === "modelId" && (child === null || (typeof child === "string" && child.trim()))) {
          safeSection[field] = typeof child === "string" ? child.trim() : child;
        } else if (child !== undefined) {
          collectSkippedConfigPaths(child, `ai.sessionIntelligence.${section}.${field}`, skipped);
        }
      }
      for (const [field, child] of Object.entries(rawSection)) {
        if (field !== "enabled" && field !== "modelId") {
          collectSkippedConfigPaths(child, `ai.sessionIntelligence.${section}.${field}`, skipped);
        }
      }
      if (Object.keys(safeSection).length) safeSession[section] = safeSection;
    }
    for (const [section, child] of Object.entries(session)) {
      if (section !== "titles" && section !== "summaries") {
        collectSkippedConfigPaths(child, `ai.sessionIntelligence.${section}`, skipped);
      }
    }
    if (Object.keys(safeSession).length) out.sessionIntelligence = safeSession;
  } else if (session !== undefined) {
    collectSkippedConfigPaths(session, "ai.sessionIntelligence", skipped);
  }

  const localProviders = value.localProviders;
  if (isRecord(localProviders)) {
    const safeProviders: Record<string, unknown> = {};
    for (const [provider, rawProvider] of Object.entries(localProviders)) {
      if (!isRecord(rawProvider)) {
        collectSkippedConfigPaths(rawProvider, `ai.localProviders.${provider}`, skipped);
        continue;
      }
      const safeProvider: Record<string, unknown> = {};
      for (const field of ["enabled", "autoDetect", "preferredModelId"] as const) {
        const child = rawProvider[field];
        if (typeof child === "boolean") safeProvider[field] = child;
        else if (field === "preferredModelId" && (child === null || (typeof child === "string" && child.trim()))) {
          safeProvider[field] = typeof child === "string" ? child.trim() : child;
        } else if (child !== undefined) {
          collectSkippedConfigPaths(child, `ai.localProviders.${provider}.${field}`, skipped);
        }
      }
      for (const [field, child] of Object.entries(rawProvider)) {
        if (field !== "enabled" && field !== "autoDetect" && field !== "preferredModelId") {
          collectSkippedConfigPaths(child, `ai.localProviders.${provider}.${field}`, skipped);
        }
      }
      if (Object.keys(safeProvider).length) safeProviders[provider] = safeProvider;
    }
    if (Object.keys(safeProviders).length) out.localProviders = safeProviders;
  } else if (localProviders !== undefined) {
    collectSkippedConfigPaths(localProviders, "ai.localProviders", skipped);
  }

  const taskRouting = value.taskRouting;
  if (isRecord(taskRouting)) {
    const safeRouting: Record<string, unknown> = {};
    for (const [task, rawRule] of Object.entries(taskRouting)) {
      if (!isRecord(rawRule)) {
        collectSkippedConfigPaths(rawRule, `ai.taskRouting.${task}`, skipped);
        continue;
      }
      if (typeof rawRule.model === "string" && rawRule.model.trim()) {
        safeRouting[task] = { model: rawRule.model.trim() };
      }
      for (const [field, child] of Object.entries(rawRule)) {
        if (field !== "model") collectSkippedConfigPaths(child, `ai.taskRouting.${task}.${field}`, skipped);
      }
    }
    if (Object.keys(safeRouting).length) out.taskRouting = safeRouting;
  } else if (taskRouting !== undefined) {
    collectSkippedConfigPaths(taskRouting, "ai.taskRouting", skipped);
  }

  return { value: Object.keys(out).length ? out : undefined, skipped };
}
