/**
 * The "Connect GitHub" funnel's closed values (`ade_feature_used`, action
 * `free_plan_github_connect`), one list each. The renderer builds events from
 * them, the desktop policy allowlists them, and the web's pre-connect path
 * passes only these keys: add a surface here and every layer takes it.
 */

/** Where a "Connect GitHub" click came from. */
export const GITHUB_CONNECT_ENTRY_SURFACES = [
  "header_meter", "home_composer", "new_chat", "onboarding", "free_models", "cloud_dashboard",
  "ios", "home_card", "settings", "repo_picker", "first_run", "tool_gate",
] as const;
export type GithubConnectEntrySurface = (typeof GITHUB_CONNECT_ENTRY_SURFACES)[number];
export const isGithubConnectEntrySurface = (value: unknown): value is GithubConnectEntrySurface =>
  (GITHUB_CONNECT_ENTRY_SURFACES as readonly unknown[]).includes(value);

/** How GitHub sent the person back (`requested`: an organization's owners must approve). */
export const GITHUB_CONNECT_RETURN_STATUSES = ["ok", "denied", "error", "expired", "requested"] as const;
export type GithubConnectReturnStatus = (typeof GITHUB_CONNECT_RETURN_STATUSES)[number];

/** How many repositories the account's GitHub sign-in sees after a connect. */
export const GITHUB_CONNECT_REPO_BUCKETS = ["0", "1_5", "6_plus"] as const;
export type GithubConnectRepoBucket = (typeof GITHUB_CONNECT_REPO_BUCKETS)[number];

/** `setup_action` on the event: GitHub's, or `none` after a plain sign-in. */
export const GITHUB_CONNECT_SETUP_VALUES = ["install", "update", "request", "none"] as const;

/** The connect modes, as on the wire (`githubApp/contract.ts`). */
export const GITHUB_CONNECT_MODES = ["install_and_auth", "oauth_reauth"] as const;

/** Every funnel property key with its closed values. */
export const GITHUB_CONNECT_FUNNEL_VALUES: Readonly<Record<string, readonly string[]>> = {
  entry_surface: GITHUB_CONNECT_ENTRY_SURFACES,
  connect_mode: GITHUB_CONNECT_MODES,
  setup_action: GITHUB_CONNECT_SETUP_VALUES,
  return_status: GITHUB_CONNECT_RETURN_STATUSES,
  repos_visible_count_bucket: GITHUB_CONNECT_REPO_BUCKETS,
};

/** The funnel's property keys. */
export const GITHUB_CONNECT_FUNNEL_KEYS = Object.keys(GITHUB_CONNECT_FUNNEL_VALUES);
