/**
 * Claude and ChatGPT subscriptions on DAEX Cloud: in Chat and CLI sessions,
 * and signed in once for every Cloud computer. The account server decides, one
 * var per provider (`CLOUD_CLAUDE_SUBSCRIPTION`, `CLOUD_CODEX_SUBSCRIPTION`).
 * Unset is on, once the Cloud image knows the plans (account-directory
 * `cloud/planSwitch.ts`). `0` is off: that subscription runs in the CLI only, each
 * computer signs in by itself, and what is saved stays locked until it is on
 * again.
 *
 * What is saved differs. Claude: a setup token the person pastes
 * (`cloudClaude.ts`). Codex: a ChatGPT sign-in the server holds and renews
 * (account-directory `codexPlan/`); a Cloud computer gets only its short-lived
 * access token, never the part that renews it.
 */
export const PLAN_PROVIDERS = ["claude", "codex"] as const;
export type PlanProvider = (typeof PLAN_PROVIDERS)[number];

export function isPlanProvider(value: unknown): value is PlanProvider {
  return PLAN_PROVIDERS.some((provider) => provider === value);
}

export function providerPlanSwitchOn(value: string | undefined): boolean {
  return value?.trim() !== "0";
}

export const CLAUDE_SETUP_ID = "claude-setup";
export const CODEX_PLAN_ID = "codex-plan";
/** The provider's main account in the sign-in list. It signs in each Cloud computer's own account. */
const MAIN_ID = { claude: CLAUDE_SETUP_ID, codex: CODEX_PLAN_ID } as const;

export function providerPlanMainId<P extends PlanProvider>(provider: P): (typeof MAIN_ID)[P] {
  return MAIN_ID[provider];
}

/** Accounts one person can save for Cloud per provider: the main one and the ones they add. */
export const MAX_PLAN_ACCOUNTS = 10;

/**
 * An added account. Its id is the same everywhere: in the sign-in route, where
 * the server keeps it, and as the account on each Cloud computer. `name`: what
 * the person called it (Claude; a setup token can't say whose it is), or its
 * ChatGPT email (Codex).
 */
export type PlanAccount = { id: string; name: string; savedAt: number | null; needsSignIn?: boolean };

export type PlanAccountId = `claude-cloud-${string}` | `codex-cloud-${string}`;

/** The provider of an added account's id, or null. */
export function planAccountProvider(id: unknown): PlanProvider | null {
  return typeof id === "string" ? (/^(claude|codex)-cloud-[a-z0-9]{8}$/.exec(id)?.[1] as PlanProvider | undefined) ?? null : null;
}

export function isPlanAccountId(value: unknown): value is PlanAccountId {
  return planAccountProvider(value) !== null;
}

export function newPlanAccountId(provider: PlanProvider): PlanAccountId {
  const letters = Array.from(crypto.getRandomValues(new Uint8Array(8)), (byte) => (byte % 36).toString(36));
  return `${provider}-cloud-${letters.join("")}`;
}

/** A Codex account in the sign-in route: the main one or an added one. */
export function isCodexPlanId(id: unknown): id is string {
  return id === CODEX_PLAN_ID || planAccountProvider(id) === "codex";
}

/** A plan sign-in id accepted by `/cloud/sign-ins/:id`: main (`claude-setup` / `codex-plan`) or an added `*-cloud-*` id. */
export type CloudPlanSignInId = typeof CLAUDE_SETUP_ID | typeof CODEX_PLAN_ID | PlanAccountId;

export function parseCloudPlanSignInId(value: unknown): CloudPlanSignInId | null {
  if (value === CLAUDE_SETUP_ID || value === CODEX_PLAN_ID || isPlanAccountId(value)) return value;
  return null;
}

/** One provider's row in `GET /cloud/sign-ins`. A list without it (an older server) reads as off. */
export type ProviderPlanRow = {
  id: string; enabled?: boolean; saved?: boolean; savedAt?: number | null; name?: string; needsSignIn?: boolean;
  accounts?: readonly PlanAccount[];
};

/** One provider's switch and saved sign-ins, without any credential. */
export type ProviderPlanSummary = { provider: PlanProvider; enabled: boolean; accounts: PlanAccount[] };

/** What a sign-in list says about plans. Null from a list that could not be read in full. */
export function providerPlanSummaries(answer: { signIns: readonly ProviderPlanRow[]; unknown?: boolean } | null | undefined): ProviderPlanSummary[] | null {
  if (!answer || answer.unknown) return null;
  return PLAN_PROVIDERS.map((provider) => {
    const row = providerPlanRow(answer.signIns, provider);
    const main = row?.saved ? [{ id: row.id, name: row.name ?? "", savedAt: row.savedAt ?? null, ...(row.needsSignIn ? { needsSignIn: true } : {}) }] : [];
    return { provider, enabled: row?.enabled === true, accounts: [...main, ...row?.accounts ?? []] };
  });
}

export function providerPlanRow<T extends { id: string }>(rows: readonly T[] | null | undefined, provider: PlanProvider): T | null {
  return rows?.find((row) => row.id === MAIN_ID[provider]) ?? null;
}

/** Whether a saved subscription can start a chat on a new Cloud computer: its switch is on and a saved sign-in still works. */
export function savedPlanRuns(row: Omit<ProviderPlanRow, "id"> | null | undefined): boolean {
  return row?.enabled === true
    && ((row.saved === true && !row.needsSignIn) || row.accounts?.some((account) => !account.needsSignIn) === true);
}

/** Whether any saved subscription (main or added) needs the person to sign in again. */
export function planNeedsSignIn(row: Omit<ProviderPlanRow, "id"> | null | undefined): boolean {
  return Boolean(row?.needsSignIn || row?.accounts?.some((account) => account.needsSignIn));
}

/** Whether a sign-in list has this account: a main id or an added account. Undefined from a server that doesn't say. */
export function providerPlanSaved(rows: readonly ProviderPlanRow[], id: string): boolean | undefined {
  const added = planAccountProvider(id);
  if (!added) return rows.find((row) => row.id === id)?.saved;
  return providerPlanRow(rows, added)?.accounts?.some((account) => account.id === id);
}

/* ---- Codex: the ChatGPT sign-in (`/cloud/sign-ins/codex-plan/...`) ---- */

/** `POST .../:id/sign-in`: the code the person types at `verificationUrl`. Asked again while it is open, the same code comes back. */
export type CodexPlanSignIn = { signInId: string; userCode: string; verificationUrl: string; expiresAt: number; intervalSec: number };
/**
 * `POST .../:id/sign-in/:signInId`. `accountId` with `done`: the account that now
 * holds the sign-in, which is another one when that ChatGPT account was
 * already saved.
 */
export type CodexPlanSignInStatus = { state: "waiting" | "done" | "expired" | "failed"; accountId?: string; message?: string };
/** `POST .../:id/token`, for a registered Cloud computer only. Never the refresh token. */
export type CodexPlanToken = {
  accessToken: string; idToken: string; chatgptAccountId: string;
  /** Epoch ms: when the access token ends, when to ask again, when it was made. */
  expiresAt: number; renewAt: number; issuedAt: number;
};
