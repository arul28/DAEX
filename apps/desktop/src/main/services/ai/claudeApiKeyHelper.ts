import fs from "node:fs";
import path from "node:path";
import { claudeConfigHome } from "../shared/providerConfigHomes";

export function customAnthropicEndpoint(raw: string | undefined): boolean {
  if (!raw?.trim()) return false;
  try {
    const url = new URL(raw.trim());
    return ["http:", "https:"].includes(url.protocol) && !/(^|\.)anthropic\.com\.?$/i.test(url.hostname);
  } catch {
    return false;
  }
}

/** A settings file is a few kilobytes; anything far larger is not one to parse. */
const CLAUDE_SETTINGS_MAX_BYTES = 1024 * 1024;

/**
 * The Claude Code settings files that can set `apiKeyHelper`: the managed
 * file, the user's, and the project's shared and local ones. Chats load
 * user, project and local, and the managed file applies to every run.
 */
function claudeSettingsFiles(env: NodeJS.ProcessEnv, projectRoot: string | null | undefined): string[] {
  const managed = process.platform === "darwin"
    ? ["/Library/Application Support/ClaudeCode/managed-settings.json"]
    : process.platform === "win32"
      ? [
          path.join(env.ProgramFiles?.trim() || "C:\\Program Files", "ClaudeCode", "managed-settings.json"),
          path.join(env.ProgramData?.trim() || "C:\\ProgramData", "ClaudeCode", "managed-settings.json"),
        ]
      : ["/etc/claude-code/managed-settings.json"];
  const root = projectRoot?.trim();
  return [
    ...managed,
    ...(root ? [path.join(root, ".claude", "settings.local.json"), path.join(root, ".claude", "settings.json")] : []),
    path.join(claudeConfigHome({ env }), "settings.json"),
  ];
}

// Inspect settings only. Claude Code owns executing the helper and applying env.
// Files are ordered highest priority first, including explicit clears.
function inspectSettings(contents: string, result: ClaudeRouteSettings): void {
  const settings: unknown = JSON.parse(contents);
  if (!settings || typeof settings !== "object") return;
  if (result.helper === undefined && "apiKeyHelper" in settings) {
    result.helper = typeof settings.apiKeyHelper === "string" && settings.apiKeyHelper.trim().length > 0;
  }
  if ("env" in settings && settings.env && typeof settings.env === "object") {
    for (const [name, value] of Object.entries(settings.env)) {
      if (typeof value === "string" && !Object.hasOwn(result.env, name)) result.env[name] = value;
    }
  }
}

export type ClaudeRouteSettings = { helper?: boolean; env: NodeJS.ProcessEnv };

function readableSettings(stat: fs.Stats): boolean {
  return stat.isFile() && stat.size > 0 && stat.size <= CLAUDE_SETTINGS_MAX_BYTES;
}

export async function claudeRouteSettings(env: NodeJS.ProcessEnv, projectRoot?: string | null): Promise<ClaudeRouteSettings> {
  const result: ClaudeRouteSettings = { env: Object.create(null) };
  for (const file of claudeSettingsFiles(env, projectRoot)) {
    try {
      if (readableSettings(await fs.promises.stat(file))) inspectSettings(await fs.promises.readFile(file, "utf8"), result);
    } catch {
      // Missing, unreadable or invalid settings supply no route.
    }
  }
  return result;
}

export function claudeRouteSettingsSync(env: NodeJS.ProcessEnv, projectRoot?: string | null): ClaudeRouteSettings {
  const result: ClaudeRouteSettings = { env: Object.create(null) };
  for (const file of claudeSettingsFiles(env, projectRoot)) {
    try {
      if (readableSettings(fs.statSync(file))) inspectSettings(fs.readFileSync(file, "utf8"), result);
    } catch {
      // Missing, unreadable or invalid settings supply no route.
    }
  }
  return result;
}

export async function claudeApiKeyHelperConfigured(env: NodeJS.ProcessEnv, projectRoot?: string | null): Promise<boolean> {
  return (await claudeRouteSettings(env, projectRoot)).helper === true;
}

export function claudeApiKeyHelperConfiguredSync(env: NodeJS.ProcessEnv, projectRoot?: string | null): boolean {
  return claudeRouteSettingsSync(env, projectRoot).helper === true;
}
