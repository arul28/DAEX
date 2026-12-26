/**
 * Browser preview of the model providers inside OpenCode and their sign-ins
 * (Settings, Providers, OpenCode). Fake data only: no real link, code or key.
 *
 * `?mockOpenCode=1` turns it on. Without it nothing here runs.
 *
 * `&mockOpenCodeSignIn=` is how a sign-in goes (default `ok`):
 *  - `ok`: approved six seconds after it starts.
 *  - `wait`: never answered.
 *  - `fail`, `timeout`: ends that way after four seconds.
 *  - `start-error`, `port`, `offline`: does not start, with the sentence the
 *    computer gives.
 *  - `slow`: the start itself takes ten seconds.
 * `&mockOpenCodeAccounts=none|one|many` (default `none`): the logins OpenAI,
 * DigitalOcean and Google Vertex already have.
 * `&mockOpenCodeKey=saved|bad|env`: DigitalOcean and Groq keys that work, one the
 * provider refuses, one from the environment. Any key that has "wrong" in it
 * is refused when saved.
 * `&mockOpenCodeMethods=error`: the list of ways to sign in does not load.
 * `&mockOpenCodeWeb=1`: a provider opens as DAEX Web draws it. The page around
 * it stays the desktop's, because DAEX Web's Providers page lists only the
 * Claude and Codex logins today.
 */
import type {
  OpenCodeAccount,
  OpenCodeOAuthStatusEvent,
  OpenCodeProviderAuthMethod,
} from "../shared/types/config";

const INITIAL_SEARCH = typeof window === "undefined" ? "" : window.location.search;

function param(name: string): string | null {
  try {
    return new URLSearchParams(INITIAL_SEARCH).get(name);
  } catch {
    return null;
  }
}

const oauth = (label: string, prompts?: OpenCodeProviderAuthMethod["prompts"]): OpenCodeProviderAuthMethod =>
  ({ type: "oauth", label, ...(prompts ? { prompts } : {}) });
const key = (label = "API key"): OpenCodeProviderAuthMethod => ({ type: "api", label });

const METHODS: Record<string, OpenCodeProviderAuthMethod[]> = {
  opencode: [oauth("OpenCode account"), key("Manually enter API Key")],
  openai: [
    oauth("Sign in with ChatGPT"),
    oauth("Codex browser (legacy)"),
    oauth("Codex device code (legacy)"),
    key("Manually enter API Key"),
  ],
  digitalocean: [oauth("Login with DigitalOcean"), key()],
  xai: [oauth("Login with SuperGrok (device code)"), key()],
  "github-copilot": [
    oauth("Login with GitHub Copilot", [
      {
        type: "select",
        key: "deploymentType",
        message: "Where your GitHub is",
        options: [
          { label: "GitHub.com", value: "github.com", hint: "Public" },
          { label: "GitHub Enterprise", value: "enterprise", hint: "Data residency or self-hosted" },
        ],
      },
      {
        type: "text",
        key: "enterpriseUrl",
        message: "Your GitHub Enterprise address",
        placeholder: "company.ghe.com",
        required: true,
        when: { key: "deploymentType", op: "eq", value: "enterprise" },
      },
    ]),
  ],
  gitlab: [
    oauth("Login with GitLab (OAuth)", [
      { type: "text", key: "instanceUrl", message: "GitLab address", placeholder: "https://gitlab.com", defaultValue: "https://gitlab.com", required: true },
    ]),
    key("GitLab personal access token"),
  ],
  "snowflake-cortex": [
    oauth("Login with Snowflake (External Browser)", [
      { type: "text", key: "account", message: "Snowflake account", placeholder: "myorg-myaccount", required: true, description: "The part of your Snowflake address before .snowflakecomputing.com." },
      { type: "text", key: "role", message: "Role", placeholder: "PUBLIC" },
    ]),
    key("Private Key"),
  ],
  poe: [oauth("Login with Poe (browser)"), key()],
  "google-vertex": [
    {
      type: "cloud",
      label: "Google Cloud login",
      methodId: "google-adc",
      prompts: [
        {
          type: "text",
          key: "project",
          message: "Google Cloud project",
          description: "Found 2 projects in your gcloud configuration.",
          defaultValue: "acme-ml-prod",
          options: [{ label: "acme-ml-prod", value: "acme-ml-prod" }, { label: "acme-sandbox", value: "acme-sandbox" }],
          required: true,
        },
        { type: "text", key: "location", message: "Location", defaultValue: "global", placeholder: "global", required: true },
      ],
    },
  ],
  "acme-inference-gateway-for-research-and-development-teams": [
    oauth("Sign in with Acme Workforce Identity Federation (production)"),
    oauth("Sign in with Acme for contractors"),
    oauth("Acme device code"),
    oauth("Acme staging"),
    oauth("Acme classic browser (legacy)"),
    oauth("Acme classic device code (legacy)"),
    key("API key (service account)"),
  ],
  groq: [key()],
  google: [{ type: "hidden", label: "Google Antigravity" }, key("Gemini API key")],
  openrouter: [key()],
};

const PROVIDERS: Array<{ id: string; name: string; modelCount: number; envVars?: string[] }> = [
  { id: "opencode", name: "OpenCode Zen", modelCount: 6 },
  { id: "opencode-go", name: "OpenCode Go", modelCount: 9 },
  { id: "openai", name: "OpenAI", modelCount: 48, envVars: ["OPENAI_API_KEY"] },
  { id: "digitalocean", name: "DigitalOcean", modelCount: 34, envVars: ["DIGITALOCEAN_ACCESS_TOKEN"] },
  { id: "xai", name: "xAI", modelCount: 12, envVars: ["XAI_API_KEY"] },
  { id: "github-copilot", name: "GitHub Copilot", modelCount: 21 },
  { id: "gitlab", name: "GitLab Duo", modelCount: 4, envVars: ["GITLAB_TOKEN"] },
  { id: "snowflake-cortex", name: "Snowflake Cortex", modelCount: 11, envVars: ["SNOWFLAKE_ACCOUNT", "SNOWFLAKE_CORTEX_PAT"] },
  { id: "poe", name: "Poe", modelCount: 96, envVars: ["POE_API_KEY"] },
  { id: "google-vertex", name: "Google Vertex AI", modelCount: 27, envVars: ["GOOGLE_VERTEX_PROJECT", "GOOGLE_VERTEX_LOCATION", "GOOGLE_APPLICATION_CREDENTIALS"] },
  { id: "groq", name: "Groq", modelCount: 14, envVars: ["GROQ_API_KEY"] },
  { id: "google", name: "Google", modelCount: 23, envVars: ["GEMINI_API_KEY"] },
  { id: "openrouter", name: "OpenRouter", modelCount: 214, envVars: ["OPENROUTER_API_KEY"] },
  {
    id: "acme-inference-gateway-for-research-and-development-teams",
    name: "Acme Inference Gateway for Research and Development Teams",
    modelCount: 3,
    envVars: ["ACME_INFERENCE_GATEWAY_FOR_RESEARCH_AND_DEVELOPMENT_API_KEY"],
  },
];

function seedAccounts(mode: string | null): OpenCodeAccount[] {
  if (mode !== "one" && mode !== "many") return [];
  const at = Date.now() - 86_400_000;
  const accounts: OpenCodeAccount[] = [
    { id: "oai-1", providerId: "openai", label: "Work", kind: "subscription", active: true, updatedAt: at },
    { id: "do-1", providerId: "digitalocean", label: "oauth", kind: "subscription", active: true, updatedAt: at },
    {
      id: "gv-1",
      providerId: "google-vertex",
      label: "",
      kind: "cloud",
      active: true,
      updatedAt: at,
      cloud: { methodId: "google-adc", details: { project: "acme-ml-prod", location: "global" }, readiness: { state: "ready", detail: "" }, synced: true },
    },
  ];
  if (mode === "one") return accounts;
  const names = [
    "Personal",
    "alexandra.montgomery-fitzgerald+openai-research@northwind-industries.example",
    "Client: Umbrella",
    "Client: Initech",
    "Research",
    "Shared team key",
    "Nightly jobs",
    "Old laptop",
  ];
  names.forEach((label, index) => {
    accounts.push({
      id: `oai-${index + 2}`,
      providerId: "openai",
      label,
      kind: index === 5 ? "api_key" : "subscription",
      active: false,
      updatedAt: at - index,
    });
  });
  accounts.push({
    id: "gv-2",
    providerId: "google-vertex",
    label: "Sandbox",
    kind: "cloud",
    active: false,
    updatedAt: at,
    cloud: {
      methodId: "google-adc",
      details: { project: "acme-sandbox", location: "us-central1" },
      readiness: { state: "needs_login", detail: "This computer is not signed in to Google Cloud.", command: "gcloud auth application-default login" },
      synced: true,
    },
  });
  return accounts;
}

const START_ERRORS: Record<string, string> = {
  "start-error": "That sign-in method is no longer offered by OpenCode. Reopen the provider and try again.",
  port: "Port 1455 is in use on this computer, and this sign-in needs it. Close the app that uses it, then try again.",
  offline: "OpenCode can't reach openai.com. Check your internet connection and try again.",
};

/** A sign-in that shows a code instead of coming back to this computer. */
function showsCode(providerId: string, label: string): boolean {
  return /\bdevice\b/iu.test(label) || ["opencode", "xai", "github-copilot"].includes(providerId);
}

export function applyBrowserMockOpenCodeSignIn(ade: any): void {
  if (param("mockOpenCode") === null) return;
  if (param("mockOpenCodeWeb") !== null) {
    window.addEventListener("click", () => { window.__adeWebClient = true; }, { capture: true, once: true });
  }
  const outcome = param("mockOpenCodeSignIn") ?? "ok";
  const keyMode = param("mockOpenCodeKey");
  let accounts = seedAccounts(param("mockOpenCodeAccounts"));
  const keys = new Set<string>(keyMode === "saved" || keyMode === "bad" ? ["digitalocean", "groq"] : []);
  const listeners = new Set<(event: OpenCodeOAuthStatusEvent) => void>();
  const timers = new Map<string, number>();
  const emit = (event: OpenCodeOAuthStatusEvent) => listeners.forEach((listener) => listener(event));
  const stop = (providerId: string): boolean => {
    const timer = timers.get(providerId);
    if (timer === undefined) return false;
    window.clearTimeout(timer);
    timers.delete(providerId);
    return true;
  };
  const wait = (ms: number) => new Promise<void>((resolve) => { window.setTimeout(resolve, ms); });
  const accountsOf = (providerId: string) => accounts.filter((account) => account.providerId === providerId);
  const addAccount = (account: Omit<OpenCodeAccount, "active" | "updatedAt">) => {
    accounts = [
      ...accounts.map((entry) => (entry.providerId === account.providerId ? { ...entry, active: false } : entry)),
      { ...account, active: true, updatedAt: Date.now() },
    ];
  };

  const ai = ade.ai;
  const getStatus = ai.getStatus;
  ade.ai = {
    ...ai,
    getStatus: async (...args: unknown[]) => {
      const status = await getStatus(...args);
      return {
        ...status,
        opencodeBinaryInstalled: true,
        opencodeProvidersStale: false,
        opencodeProviders: PROVIDERS.map((provider) => {
          const signedIn = accountsOf(provider.id).length > 0
            || (provider.id === "opencode-go" && accountsOf("opencode").length > 0);
          return {
            ...provider,
            signedIn,
            connected: signedIn || keys.has(provider.id) || provider.id === "opencode",
            ...(keyMode === "env" && provider.id === "digitalocean" ? { connected: true, credentialSource: "env" } : {}),
          };
        }),
      };
    },
    listApiKeys: async () => [...keys],
    opencodeAuthMethods: async () => {
      if (param("mockOpenCodeMethods") === "error") throw new Error("OpenCode did not start in time.");
      return { methods: METHODS };
    },
    opencodeOAuthStart: async (args: { providerId: string; methodIndex: number }) => {
      await wait(outcome === "slow" ? 10_000 : 900);
      const refusal = START_ERRORS[outcome];
      if (refusal) {
        emit({ providerId: args.providerId, state: "failed", error: refusal });
        throw new Error(refusal);
      }
      stop(args.providerId);
      emit({ providerId: args.providerId, state: "pending" });
      const label = METHODS[args.providerId]?.[args.methodIndex]?.label ?? "";
      if (outcome !== "wait") {
        timers.set(args.providerId, window.setTimeout(() => {
          timers.delete(args.providerId);
          if (outcome === "timeout") return emit({ providerId: args.providerId, state: "timeout" });
          if (outcome === "fail") {
            return emit({ providerId: args.providerId, state: "failed", error: "The provider refused the sign-in: this account has no active plan." });
          }
          addAccount({ id: `new-${Date.now()}`, providerId: args.providerId, label: "oauth", kind: "subscription" });
          emit({ providerId: args.providerId, state: "connected" });
        }, outcome === "fail" || outcome === "timeout" ? 4_000 : 6_000));
      }
      const withCode = showsCode(args.providerId, label);
      return {
        method: "auto",
        url: withCode
          ? `https://auth.example.com/device?provider=${args.providerId}`
          : `https://auth.example.com/oauth/authorize?provider=${args.providerId}&redirect_uri=${encodeURIComponent("http://localhost:1455/auth/callback")}`,
        instructions: withCode ? "Enter code: WDJB-MJHT" : "Complete the sign-in in your browser.",
      };
    },
    opencodeOAuthCancel: async (args: { providerId: string }) => {
      if (stop(args.providerId)) emit({ providerId: args.providerId, state: "cancelled" });
    },
    onOpencodeOAuthStatus: (listener: (event: OpenCodeOAuthStatusEvent) => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    setOpencodeProviderKey: async (args: { providerId: string; key: string }) => {
      await wait(900);
      if (/wrong/i.test(args.key)) return { ok: false, error: "The provider refused this key. Check that you copied all of it, then try again." };
      keys.add(args.providerId);
      return { ok: true };
    },
    clearOpencodeProviderKey: async (args: { providerId: string }) => {
      keys.delete(args.providerId);
      accounts = accounts.filter((account) => account.providerId !== args.providerId);
      return { ok: true };
    },
    deleteApiKey: async (provider: string) => { keys.delete(provider); },
    verifyApiKey: async (provider: string) => {
      await wait(900);
      return keyMode === "bad"
        ? { provider, ok: false, message: "The provider answered 401: this key was revoked.", verifiedAt: new Date().toISOString() }
        : { provider, ok: true, message: "The key works.", verifiedAt: new Date().toISOString() };
    },
    opencodeAccounts: async (args: { providerId: string }) => ({ accounts: accountsOf(args.providerId) }),
    opencodeAccountActivate: async (args: { id: string }) => {
      const target = accounts.find((account) => account.id === args.id);
      if (!target) return { ok: false, error: "That account is gone. Reopen the provider." };
      accounts = accounts.map((account) => (account.providerId === target.providerId ? { ...account, active: account.id === args.id } : account));
      return { ok: true };
    },
    opencodeAccountRename: async (args: { id: string; label: string }) => {
      accounts = accounts.map((account) => (account.id === args.id ? { ...account, label: args.label } : account));
      return { ok: true };
    },
    opencodeAccountRemove: async (args: { id: string }) => {
      const gone = accounts.find((account) => account.id === args.id);
      accounts = accounts.filter((account) => account.id !== args.id);
      const next = gone?.active ? accountsOf(gone.providerId)[0] : undefined;
      if (next) accounts = accounts.map((account) => (account.id === next.id ? { ...account, active: true } : account));
      return { ok: true };
    },
    opencodeCloudConnect: async (args: { providerId: string; inputs?: Record<string, string>; label?: string }) => {
      await wait(900);
      if (/missing/i.test(args.inputs?.project ?? "")) return { ok: false, error: "Google Cloud has no project with that name for this login." };
      const id = `cloud-${Date.now()}`;
      addAccount({
        id,
        providerId: args.providerId,
        label: args.label ?? "",
        kind: "cloud",
        cloud: { methodId: "google-adc", details: args.inputs ?? {}, readiness: { state: "ready", detail: "" }, synced: true },
      });
      return { ok: true, accountId: id };
    },
  };
}
