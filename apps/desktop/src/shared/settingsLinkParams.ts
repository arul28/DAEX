/**
 * What a `settings` link may carry, checked in one place for the app, DAEX Web
 * and the website's open page. Small on purpose: the website imports it
 * without the settings manifest.
 */

/** The account project id pattern of the account directory (`ap_` and 32 hex). */
export const ACCOUNT_PROJECT_ID_PATTERN = /^ap_[0-9a-f]{32}$/;

const SETTINGS_ENTRY_ID_RE = /^[a-z0-9][a-z0-9.-]{0,95}$/;
// eslint-disable-next-line no-control-regex
const OPAQUE_ID_BAD_RE = /[\x00-\x1f\x7f]/;

/** The `/settings` param that opens one project's page in Your projects. */
export const SETTINGS_PROJECT_PARAM = "projectDetails";

export function isAccountProjectId(value: unknown): value is string {
  return typeof value === "string" && ACCOUNT_PROJECT_ID_PATTERN.test(value);
}

export function isValidOpaqueId(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= 512 && !OPAQUE_ID_BAD_RE.test(trimmed);
}

export type SettingsLinkTarget = { kind: "settings"; entryId: string; machineId?: string; projectId?: string };

/** The link's target, or which part of it is malformed. */
export function readSettingsLink(id: string, params: URLSearchParams): SettingsLinkTarget | "setting" | "machine" | "project" {
  const entryId = id.trim().toLowerCase();
  if (!SETTINGS_ENTRY_ID_RE.test(entryId)) return "setting";
  const machineId = params.get("machine")?.trim() ?? "";
  if (machineId && !isValidOpaqueId(machineId)) return "machine";
  const projectId = params.get("project")?.trim() ?? "";
  if (projectId && !isAccountProjectId(projectId)) return "project";
  return { kind: "settings", entryId, ...(machineId ? { machineId } : {}), ...(projectId ? { projectId } : {}) };
}
