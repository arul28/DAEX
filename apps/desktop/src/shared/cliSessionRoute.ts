import type { TerminalSessionSummary } from "./types/sessions";

/** A saved CLI can name the account key, never the key itself or a device's private credential id. */
export type CliSessionRoute = {
  credentialId?: "default";
  presetId?: string;
  requiresLocalKey?: true;
  inheritedUnattended?: true;
};

/** Also used at the account boundary. An unrepresentable selection must not turn into a default login. */
export function readCliSessionRoute(value: unknown): CliSessionRoute {
  const route: CliSessionRoute = {};
  if (value == null) return route;
  if (typeof value !== "object" || Array.isArray(value)) return { requiresLocalKey: true };
  const record = value as Record<string, unknown>;
  if (record.inheritedUnattended === true) route.inheritedUnattended = true;
  if (record.requiresLocalKey || (record.presetId && record.credentialId)) route.requiresLocalKey = true;
  else if (record.credentialId === "default") route.credentialId = "default";
  else if (record.credentialId) route.requiresLocalKey = true;
  else if (record.presetId) {
    if (typeof record.presetId === "string" && record.presetId.length <= 1_024 && /^[^\s\p{C}]+$/u.test(record.presetId)) {
      route.presetId = record.presetId;
    } else route.requiresLocalKey = true;
  }
  return route;
}

export function cliSessionRoute(row: TerminalSessionSummary): CliSessionRoute {
  const metadata = row.resumeMetadata;
  const launch = metadata?.launch;
  return readCliSessionRoute({
    credentialId: metadata?.credentialId?.trim() || launch?.credentialId?.trim() || row.credentialId?.trim(),
    presetId: metadata?.presetId?.trim() || launch?.presetId?.trim() || row.presetId?.trim(),
    requiresLocalKey: Boolean(launch?.routeHomeId),
    inheritedUnattended: metadata?.inheritedUnattended || row.inheritedUnattended,
  });
}
