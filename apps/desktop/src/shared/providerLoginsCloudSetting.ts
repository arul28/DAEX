/**
 * The account setting that holds ADE Cloud's sign-in choices (P5 §2.2),
 * `providerLogins.cloud`, and the one way to read it. Only the person writes
 * it (the sign-in sync's writes, from Settings). The sync and
 * the Settings pages read it through `readCloudSetting`.
 */
import { isClaudePassKey, type ProviderLoginProvider } from "./types/providerLogins";
import { isRecord } from "./guards";

export const PROVIDER_LOGINS_CLOUD_SETTING = "providerLogins.cloud";

/**
 * - `enabled`: the one off switch for all of ADE Cloud's sign-ins (absent = on).
 * - `inUse`: the pick by place (`cloudChoiceKey`): a vault key, or "key" for the saved key.
 * - `off`: the keys switched off for ADE Cloud.
 * - `claudePassMachines`: obsolete selections retained for cleanup (`machineKey -> passKey[]`).
 */
export type ProviderLoginsCloudSetting = {
  enabled: boolean;
  inUse: Record<string, string>;
  off: string[];
  claudePassMachines: Record<string, string[]>;
};

export function readCloudSetting(raw: unknown): ProviderLoginsCloudSetting {
  const record = isRecord(raw) ? raw : {};
  const inUse: Record<string, string> = {};
  if (isRecord(record.inUse)) {
    for (const [place, key] of Object.entries(record.inUse)) if (typeof key === "string") inUse[place] = key;
  }
  const claudePassMachines: Record<string, string[]> = {};
  if (isRecord(record.claudePassMachines)) {
    for (const [machineKey, list] of Object.entries(record.claudePassMachines)) {
      const trimmedMachine = machineKey.trim();
      if (!trimmedMachine || !Array.isArray(list)) continue;
      const keys = [...new Set(list.filter((entry): entry is string => typeof entry === "string" && isClaudePassKey(entry)))];
      if (keys.length) claudePassMachines[trimmedMachine] = keys;
    }
  }
  return {
    enabled: record.enabled !== false,
    inUse,
    off: Array.isArray(record.off) ? record.off.filter((key): key is string => typeof key === "string") : [],
    claudePassMachines,
  };
}

/** Remove an old selection from `providerLogins.cloud.claudePassMachines` preserving all other fields. */
export function withoutClaudePassOnMachine(
  raw: unknown,
  machineKey: string,
  passKey: string,
): Record<string, unknown> {
  const base = isRecord(raw) ? raw : { v: 1 };
  const current = readCloudSetting(base).claudePassMachines;
  const trimmedMachine = machineKey.trim();
  const nextMachines: Record<string, string[]> = { ...current };
  const existing = nextMachines[trimmedMachine] ?? [];
  const nextKeys = existing.filter((entry) => entry !== passKey);
  if (nextKeys.length) nextMachines[trimmedMachine] = nextKeys;
  else delete nextMachines[trimmedMachine];
  return {
    ...base,
    v: typeof base.v === "number" ? base.v : 1,
    claudePassMachines: nextMachines,
  };
}

/**
 * What ADE Cloud picks one sign-in for. One per provider, except Pi, whose
 * sub-providers (xAI, OpenRouter, ...) are separate logins: `pi:<sub>`.
 */
export function cloudChoiceKey(provider: ProviderLoginProvider, slot: string): string {
  return provider === "pi" ? `pi:${slot}` : provider;
}
