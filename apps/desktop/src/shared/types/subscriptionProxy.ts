/** Direct proxy sign-in is retired for Claude and Codex; kept as string for legacy wire compatibility. */
export type SubscriptionProxyProvider = string;

export type SubscriptionProxyLogin = {
  loginId: string;
  provider: string;
  email: string | null;
  plan: string | null;
  prefix: string | null;
  disabled: boolean;
  /**
   * A login ADE lent from the provider's own CLI rather than one signed in to
   * the proxy. ADE re-lends it on its next pass, so removing it is pointless.
   */
  borrowed?: boolean;
};

export type SubscriptionProxyStatus = {
  installed: boolean;
  running: boolean;
  port: number | null;
  version: string | null;
  logins: SubscriptionProxyLogin[];
};

export type SubscriptionProxySignInArgs = {
  provider: SubscriptionProxyProvider;
};

export type SubscriptionProxySignInResult = {
  status: "ok" | "error" | "timeout";
  login?: SubscriptionProxyLogin;
  error?: string;
};

export type SubscriptionProxySignOutArgs = {
  loginId: string;
};

export type SubscriptionProxySetDisabledArgs = {
  loginId: string;
  disabled: boolean;
};

export type SubscriptionProxyMutationResult = {
  ok: true;
  login?: SubscriptionProxyLogin;
};

/** Provider fields used by different generations of CLIProxyAPI auth files. */
export function isRetiredProxyAuth(file: { type?: unknown; provider?: unknown; ade_provider?: unknown }): boolean {
  return [file.type, file.provider, file.ade_provider].some((value) =>
    typeof value === "string" && /^(claude|codex)$/i.test(value.trim()));
}
