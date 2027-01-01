import { ACCOUNT_SCOPE_ALL } from "../../../shared/accountSettingsScope";
import { captureError } from "../../../shared/sentry/capture";
import type { AgentChatLaunchDefaults } from "../../../shared/types";

/**
 * The model and settings a person last launched a chat with, as an account
 * setting, so a new chat on any computer, on ADE Cloud, on the web or on the
 * phone starts from the same pick. Each machine's own file
 * (`chat-launch-defaults.json`, `chatLaunchDefaults.ts`) stays its local
 * copy; the newer of the two wins, by `updatedAt`.
 */
export const ACCOUNT_LAUNCH_DEFAULTS_KEY = "chat.launchDefaults.v1";

/** The account settings store takes rows under this size. */
const MAX_ROW_BYTES = 16_000;

/** Retired providers never seed new chats or overwrite live account defaults. */
function isRetiredLaunchDefaults(
  value: { provider?: unknown; modelId?: unknown } | null | undefined,
): boolean {
  if (!value) return false;
  const provider = typeof value.provider === "string" ? value.provider.trim().toLowerCase() : "";
  const modelId = typeof value.modelId === "string" ? value.modelId.trim() : "";
  return provider === "cursor" || /^cursor\//i.test(modelId);
}

/** Parses a v1 row this build understands, including retired providers (else null for unknown version or malformed data). */
function parseAccountLaunchDefaultsRow(value: unknown): AgentChatLaunchDefaults | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Partial<AgentChatLaunchDefaults>;
  if (row.version !== 1 || typeof row.modelId !== "string" || !row.modelId.trim()) return null;
  if (typeof row.provider !== "string" || typeof row.updatedAt !== "string" || !Number.isFinite(Date.parse(row.updatedAt))) return null;
  // Fast is picked per chat, never carried into the next one.
  return { ...row, fastMode: false } as AgentChatLaunchDefaults;
}

/** A live row this build can read, else null (a newer ADE's shape, retired provider, or garbage). */
export function accountLaunchDefaultsOf(value: unknown): AgentChatLaunchDefaults | null {
  const row = parseAccountLaunchDefaultsRow(value);
  return row && !isRetiredLaunchDefaults(row) ? row : null;
}

/** The newer of two defaults by `updatedAt`; the machine's copy on a tie. */
export function newerLaunchDefaults(
  machine: AgentChatLaunchDefaults | null,
  account: AgentChatLaunchDefaults | null,
): AgentChatLaunchDefaults | null {
  const liveMachine = isRetiredLaunchDefaults(machine) ? null : machine;
  const liveAccount = isRetiredLaunchDefaults(account) ? null : account;
  if (!liveMachine) return liveAccount;
  if (!liveAccount) return liveMachine;
  return Date.parse(liveAccount.updatedAt) > Date.parse(liveMachine.updatedAt) ? liveAccount : liveMachine;
}

/** Null means no saved row (or a valid retired v1 row that can be overwritten). Undefined means we can't safely publish over it. */
export async function readAccountLaunchDefaults(fresh = false): Promise<AgentChatLaunchDefaults | null | undefined> {
  const api = window.ade?.accountSettings;
  if (!api) return undefined;
  try {
    const result = await api.get({ scope: ACCOUNT_SCOPE_ALL, key: ACCOUNT_LAUNCH_DEFAULTS_KEY, fresh });
    if (!result.ok) return undefined;
    if (result.value == null) return null;
    const row = parseAccountLaunchDefaultsRow(result.value);
    if (!row) return undefined;
    return isRetiredLaunchDefaults(row) ? null : row;
  } catch (error) {
    captureError(error, { level: "warning", handled: true, fingerprint: ["chat-launch-defaults", "account-read"] });
    return undefined;
  }
}

/**
 * Sends a machine's defaults to the account when they are newer than its
 * row. Best effort: offline or signed out, the machine keeps its copy and the
 * next launch tries again.
 */
export async function publishLaunchDefaults(
  machine: AgentChatLaunchDefaults,
  account: AgentChatLaunchDefaults | null,
  expectedAccountUserId: string,
): Promise<void> {
  const api = window.ade?.accountSettings;
  if (!api || isRetiredLaunchDefaults(machine)) return;
  const liveAccount = isRetiredLaunchDefaults(account) ? null : account;
  if (liveAccount && Date.parse(liveAccount.updatedAt) >= Date.parse(machine.updatedAt)) return;
  // Only the fields the defaults hold: a host may add its own (Fast policy).
  const { fastModeAllowed: _policy, ...value } = machine as AgentChatLaunchDefaults & { fastModeAllowed?: unknown };
  try {
    if (JSON.stringify(value).length >= MAX_ROW_BYTES) return;
    await api.set({ scope: ACCOUNT_SCOPE_ALL, key: ACCOUNT_LAUNCH_DEFAULTS_KEY, value: { ...value, fastMode: false }, expectedAccountUserId });
  } catch (error) {
    // As above: the machine's copy stays.
    captureError(error, { level: "warning", handled: true, fingerprint: ["chat-launch-defaults", "account-publish"] });
  }
}
