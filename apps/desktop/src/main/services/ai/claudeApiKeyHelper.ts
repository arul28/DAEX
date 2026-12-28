import fs from "node:fs";
import path from "node:path";
import { claudeConfigHome } from "../shared/providerConfigHomes";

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

// Inspect the setting only. Claude Code owns running the command. A higher
// priority file that explicitly clears the helper overrides a lower one.
function helperSetting(contents: string): boolean | undefined {
  const settings: unknown = JSON.parse(contents);
  if (!settings || typeof settings !== "object" || !("apiKeyHelper" in settings)) return undefined;
  return typeof settings.apiKeyHelper === "string" && settings.apiKeyHelper.trim().length > 0;
}

function readableSettings(stat: fs.Stats): boolean {
  return stat.isFile() && stat.size > 0 && stat.size <= CLAUDE_SETTINGS_MAX_BYTES;
}

export async function claudeApiKeyHelperConfigured(env: NodeJS.ProcessEnv, projectRoot?: string | null): Promise<boolean> {
  for (const file of claudeSettingsFiles(env, projectRoot)) {
    try {
      if (!readableSettings(await fs.promises.stat(file))) continue;
      const configured = helperSetting(await fs.promises.readFile(file, "utf8"));
      if (configured !== undefined) return configured;
    } catch {
      // Missing, unreadable or invalid settings supply no helper.
    }
  }
  return false;
}

/** Automation validation and save are synchronous. Read only on the no-key path. */
export function claudeApiKeyHelperConfiguredSync(env: NodeJS.ProcessEnv, projectRoot?: string | null): boolean {
  for (const file of claudeSettingsFiles(env, projectRoot)) {
    try {
      if (!readableSettings(fs.statSync(file))) continue;
      const configured = helperSetting(fs.readFileSync(file, "utf8"));
      if (configured !== undefined) return configured;
    } catch {
      // Missing, unreadable or invalid settings supply no helper.
    }
  }
  return false;
}
