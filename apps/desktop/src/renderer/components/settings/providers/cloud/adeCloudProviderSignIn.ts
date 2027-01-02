/**
 * Pre-send check for sign-ins shared by the account. Only a definite missing
 * sign-in holds Send. A per-computer login is checked on the target after launch.
 */
import type { CloudSignInStatus } from "../../../../../shared/cloudSignIns";
import { expectedErrorKind } from "../../../../../shared/expectedError";
import { isPlanProvider } from "../../../../../shared/providerPlans";
import { isProviderLoginProvider, type ProviderLoginProvider, type ProviderLoginStatus } from "../../../../../shared/types/providerLogins";
import {
  PER_COMPUTER_SIGN_IN,
  PLAN_CLOUD_OFFER,
  PLAN_CLOUD_SAVED,
  adeCloudTile,
  type AdeCloudAccountPart,
  type AdeCloudCloudPart,
  type AdeCloudTileAction,
} from "./adeCloudSignInModel";
import { BRAND } from "../../../../../shared/brand";

export type AdeCloudProviderSignIn =
  /** ADE Cloud can run this provider now. `via` says with what. */
  | { state: "signed_in"; provider: ProviderLoginProvider; via: "sign_in" | "saved_key" | "cloud_computer"; line: string }
  /** It can't: `line` says why in plain words, `action` the way out (null: nothing to press here). */
  | { state: "not_signed_in"; provider: ProviderLoginProvider; line: string; action: AdeCloudTileAction | null }
  /** The account could not be read, or this is not a provider ADE Cloud signs in. Don't hold Send on it. */
  | { state: "unknown"; provider: string; line: string };

/**
 * `cloud` is the status reported by a specific cloud computer, when available.
 * Claude and Codex sign in from the launch itself, so the account cannot gate Send.
 */
export function adeCloudProviderSignIn(
  provider: string,
  parts: {
    account: AdeCloudAccountPart;
    saved: CloudSignInStatus["saved"] | null;
    plans?: CloudSignInStatus["plans"];
    cloud?: AdeCloudCloudPart;
    now?: number;
  },
): AdeCloudProviderSignIn {
  // The launch asks for the sign-in when nothing is saved, so these two never hold Send.
  if (isPlanProvider(provider)) {
    const plan = parts.plans?.find((entry) => entry.provider === provider);
    if (plan?.enabled && plan.accounts.some((account) => !account.needsSignIn)) return { state: "signed_in", provider, via: "sign_in", line: PLAN_CLOUD_SAVED };
    const hasKey = provider === "codex" && parts.saved?.some((entry) => entry.id === "codex" && entry.saved) === true;
    return hasKey
      ? { state: "signed_in", provider, via: "saved_key", line: "Copied key" }
      : { state: "unknown", provider, line: plan?.enabled ? PLAN_CLOUD_OFFER : PER_COMPUTER_SIGN_IN };
  }
  if (provider === "antigravity") {
    const hasKey = parts.saved?.some((entry) => entry.id === "antigravity" && entry.saved) === true;
    return hasKey
      ? { state: "signed_in", provider: "antigravity", via: "saved_key", line: "Copied key" }
      : { state: "unknown", provider, line: PER_COMPUTER_SIGN_IN };
  }
  if (!isProviderLoginProvider(provider)) {
    return { state: "unknown", provider, line: `${BRAND.CLOUD_NAME} doesn't keep a sign-in for this provider.` };
  }
  const tile = adeCloudTile({
    provider,
    account: parts.account,
    cloud: parts.cloud ?? { state: "no_computer" },
    saved: parts.saved,
    now: parts.now ?? Date.now(),
  });
  const line = tile.facts[0]?.text ?? tile.chipLabel;
  if (tile.state === "connected") {
    const via = tile.source === "saved-key" ? "saved_key"
      : tile.row === "F1" || tile.row === "T5" ? "cloud_computer"
        : "sign_in";
    return { state: "signed_in", provider, via, line };
  }
  if (tile.state === "sign-in") return { state: "not_signed_in", provider, line, action: tile.action };
  return { state: "unknown", provider, line };
}

/** The account's half of an answer, read once for every provider (`readAdeCloudSignInParts`). */
export type AdeCloudSignInParts = {
  account: AdeCloudAccountPart;
  saved: CloudSignInStatus["saved"] | null;
  /** The subscriptions saved for every Cloud computer. */
  plans?: CloudSignInStatus["plans"];
};

/**
 * Reads the account's sign-ins and saved ADE Cloud keys (account-level, no
 * pin), for `adeCloudProviderSignIn`. Never throws: a read that fails is
 * `account: failed` or `saved: null`, and the reason is logged.
 *
 * A brain that cannot read the account (a dev brain, sync off, signed out,
 * the vault unreadable) answers with no sign-ins at all. That is "not known",
 * never "not signed in": it reads as `failed`, so no card comes from it.
 */
export async function readAdeCloudSignInParts(): Promise<AdeCloudSignInParts> {
  const bridge = typeof window === "undefined" ? undefined : window.ade;
  const [account, signIns] = await Promise.allSettled([
    bridge?.providerLogins?.status?.({}) ?? Promise.resolve(null),
    bridge?.cloud?.cloudSignInStatus?.() ?? Promise.resolve(null),
  ]);
  // An expected answer (ADE Web on an ADE Cloud tab: no computer to ask) is a state, not a failure.
  if (account.status === "rejected" && !expectedErrorKind(account.reason)) console.warn("[cloud] reading the account's sign-ins failed", account.reason);
  if (signIns.status === "rejected") console.warn("[cloud] reading the saved ADE Cloud keys failed", signIns.reason);
  const status: ProviderLoginStatus | null = account.status === "fulfilled" ? account.value ?? null : null;
  const readsAccount = status != null && (status.thisComputer.capture === "on" || status.thisComputer.reason === "all_off");
  const saved: CloudSignInStatus | null = signIns.status === "fulfilled" ? signIns.value ?? null : null;
  return {
    account: status && readsAccount
      ? { state: "ok", status }
      : account.status === "rejected" || status != null ? { state: "failed" } : { state: "loading" },
    saved: saved && !saved.unknown ? saved.saved : null,
    ...(saved?.plans ? { plans: saved.plans } : {}),
  };
}
