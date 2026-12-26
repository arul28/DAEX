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

/** How often pull requests may be checked. A value past these makes the config of every computer with the project invalid (`projectConfigService.ts`). */
export const PR_POLL_SECONDS = { min: 5, max: 300 } as const;

/** The value as every computer takes it. */
export function readAccountProjectSetting<K extends AccountProjectSettingKey>(key: K, value: unknown): AccountProjectSettingValues[K];
export function readAccountProjectSetting(key: AccountProjectSettingKey, value: unknown): boolean | number | string[] | null {
  if (key === "prs.transcriptGists") return typeof value === "boolean" ? value : null;
  if (key === "prs.pollIntervalSeconds") return typeof value === "number" && value >= PR_POLL_SECONDS.min && value <= PR_POLL_SECONDS.max ? value : null;
  if (!Array.isArray(value)) return null;
  const keys = value.flatMap((entry) => (typeof entry === "string" ? [entry.trim().toUpperCase()] : []));
  return [...new Set(keys)].filter((entry) => /^[A-Z][A-Z0-9_]{0,9}$/.test(entry));
}
