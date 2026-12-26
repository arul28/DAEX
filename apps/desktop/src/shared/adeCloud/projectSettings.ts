/**
 * The project settings outside new lanes that the account can answer with no
 * computer on, by their account row (`projectConfigAccountKeys.ts`). Null: not
 * set, or a value this version can't use.
 */
export type AccountProjectSettingValues = {
  /** Attach the chat to pull requests. */
  "prs.transcriptGists": boolean | null;
  /** How often pull requests are checked, in seconds. */
  "prs.pollIntervalSeconds": number | null;
  /** The Jira projects chosen for this repository. */
  "jira.projectKeys": string[] | null;
};

export type AccountProjectSettingKey = keyof AccountProjectSettingValues;

export type AccountProjectSettingChange = {
  [K in AccountProjectSettingKey]: { key: K; value: NonNullable<AccountProjectSettingValues[K]> };
}[AccountProjectSettingKey];

/**
 * The value as every computer takes it. The limits are the project config's
 * own (`projectConfigService.ts`): a value past them would make the config of
 * every computer with the project invalid.
 */
export function readAccountProjectSetting<K extends AccountProjectSettingKey>(key: K, value: unknown): AccountProjectSettingValues[K];
export function readAccountProjectSetting(key: AccountProjectSettingKey, value: unknown): boolean | number | string[] | null {
  if (key === "prs.transcriptGists") return typeof value === "boolean" ? value : null;
  if (key === "prs.pollIntervalSeconds") return typeof value === "number" && value >= 5 && value <= 300 ? value : null;
  if (!Array.isArray(value)) return null;
  const keys = value.flatMap((entry) => (typeof entry === "string" ? [entry.trim().toUpperCase()] : []));
  return [...new Set(keys)].filter((entry) => /^[A-Z][A-Z0-9_]{0,9}$/.test(entry));
}
