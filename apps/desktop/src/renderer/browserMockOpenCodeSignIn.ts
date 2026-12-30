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
 * `&mockOpenCodeBlocked=1`: a chat and a terminal use OpenAI, so its account
 * can't change. `=late`: they start only after the page read its accounts, so
 * the change itself is refused.
 * `&mockOpenCodeLegacy=1`: an old opencode.ai sign-in is still saved.
 * `&mockOpenCodeConsole=1`: the account has an API connection marked as an
 * OpenCode Console key, with a Zen model and no Go model. `=ready`: it has a
 * model of both. `=error`: the account's list can't be read. `=off`: the key is off
 * for new OpenCode chats everywhere. `=unchecked`: the account does not say if
 * it is on. Without it the account has no key. Not together with
 * `mockApiConnections`, which has its own rows.
 * `&mockOpenCodeHost=old`: the computer can't list or change accounts or keys.
 * `&mockOpenCodeWeb=1`: a provider opens as DAEX Web draws it. The page around
 * it stays the desktop's.
 *
 * `&mockOpenCodeRecovery=reconnect|fork|rejected`: the chat `mock-session-codex-1`
 * runs a paid Zen model on OpenCode, and it needs a key, a fork, or another key
 * than the refused one. Open it with
 * `/work?laneId=lane-auth&sessionId=mock-session-codex-1&mockOpenCode=1&mockOpenCodeRecovery=reconnect`.
 *  - `&mockOpenCodeConsole=` says which keys it has: `=many` for three keys that
 *    work, none for "Connect OpenCode", `=off`, `=error`, and `=1` for one key.
 *  - `&mockOpenCodeRecoveryPlan=go`: the chat is on OpenCode Go (use `=ready` or `=many`).
 *  - `&mockOpenCodeReconnect=fork|stale|replaced|slow`: the computer has no
 *    session to reconnect, the plan has no such model, the key was replaced
 *    after the list showed, or the answer takes eight seconds.
 *
 * The DAEX Cloud tab with one awake computer and two that sleep:
 * `/settings?tab=agents&on=cloud&mockOpenCode=1&mockOpenCodeAccounts=many&mockOpenCodeConsole=1&mockSignIns=on&mockWhere=1&mockCloud=plus#ai-provider-opencode`
 * Add `&mockOpenCodeBlocked=1` for running sessions. Every computer in the
 * preview has the same accounts.
 */
import type {
  OpenCodeAccount,
  OpenCodeAccountBlocker,
  OpenCodeOAuthStatusEvent,
  OpenCodeProviderAuthMethod,
} from "../shared/types/config";
import type { OpenCodeReconnect, OpenCodeRecovery } from "../shared/types/chat";
import { DAEX_CLOUD_WHERE_KEY } from "../shared/whereScope";

const INITIAL_SEARCH = typeof window === "undefined" ? "" : window.location.search;

function param(name: string): string | null {
  try {
    return new URLSearchParams(INITIAL_SEARCH).get(name);
  } catch {
    return null;
  }
}

/** What a computer on an older version answers for an action it does not have. */
function requireNewHost(action: string): void {
  if (param("mockOpenCodeHost") !== "old") return;
  throw Object.assign(new Error(`Action '${action}' is not callable.`), { code: "unsupported_action" });
}

const oauth = (label: string, prompts?: OpenCodeProviderAuthMethod["prompts"]): OpenCodeProviderAuthMethod =>
  ({ type: "oauth", label, ...(prompts ? { prompts } : {}) });
const key = (label = "API key"): OpenCodeProviderAuthMethod => ({ type: "api", label });

const METHODS: Record<string, OpenCodeProviderAuthMethod[]> = {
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
      cloud: { methodId: "google-adc", details: { project: "acme-ml-prod", location: "global" }, readiness: { state: "ready", detail: "" }, synced: false },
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
      synced: false,
    },
  });
  return accounts;
}

const START_ERRORS: Record<string, string> = {
  "start-error": "That sign-in method is no longer offered by OpenCode. Reopen the provider and try again.",
  port: "Port 1455 is in use on this computer, and this sign-in needs it. Close the app that uses it, then try again.",
  offline: "OpenCode can't reach openai.com. Check your internet connection and try again.",
};

/** An API connections row as the account lists it: the end of the key, never the key. */
const CONSOLE_KEY = {
  id: "5b1f0c7e-3a54-4c1b-9d0e-2f6a8c4d7e19", name: "OpenCode Console", format: "chat",
  baseUrl: "https://opencode.ai/inference/openai/v1", where: { mode: "everywhere", machines: [] },
  models: ["opencode/opencode/claude-sonnet-4-5"], headerNames: [], keyTail: "4816", revision: "2026-12-29T00:00:00.000Z",
  harnesses: ["opencode"], openCodeConsole: true,
};

const MANY_KEYS = [
  { ...CONSOLE_KEY, name: "Personal" },
  { ...CONSOLE_KEY, id: "6c2f0c7e-3a54-4c1b-9d0e-2f6a8c4d7e20", name: "Northwind team (billing: platform-engineering)", keyTail: "a93F" },
  { ...CONSOLE_KEY, id: "7d3f0c7e-3a54-4c1b-9d0e-2f6a8c4d7e21", name: "Client: Umbrella", keyTail: "77Qx" },
].map((row) => ({ ...row, models: [...row.models, "opencode/opencode-go/glm-5"] }));

/** A sign-in that shows a code instead of coming back to this computer. */
function showsCode(providerId: string, label: string): boolean {
  return /\bdevice\b/iu.test(label) || ["xai", "github-copilot"].includes(providerId);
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
  // The awake computer of `mockCloud=plus`. The plain preview pairs only the computers it names.
  const connect = ade.machines?.connect;
  if (connect) {
    ade.machines = {
      ...ade.machines,
      connect: async (machineKey: string, options?: { background?: boolean }) =>
        machineKey === "mock-k3j9x0a1" && options?.background
          ? { ok: true, address: { kind: "remote", targetId: "mock-cloud-checkout", machineKey, name: "checkout-redesign" } }
          : connect(machineKey, options),
    };
  }
  const consoleMode = param("mockOpenCodeConsole");
  if (consoleMode !== null || param("mockApiConnections") === null) {
    const row = consoleMode === "ready" ? { ...CONSOLE_KEY, models: [...CONSOLE_KEY.models, "opencode/opencode-go/glm-5"] } : CONSOLE_KEY;
    const replaced = param("mockOpenCodeReconnect") === "replaced";
    let lists = 0;
    const accountCall = ade.adeCloud?.accountCall;
    ade.adeCloud = {
      ...ade.adeCloud,
      accountCall: async (call: { call: string; operation?: { action: string } }) => {
        const action = call.call === "apiConnections" ? call.operation?.action : null;
        if (action === "list" && consoleMode === "error") return { ok: false, error: "The account can't be reached." };
        if (action === "list") {
          lists += 1;
          const rows = consoleMode === null ? [] : consoleMode === "many" ? MANY_KEYS : [row];
          const revision = replaced && lists > 1 ? "2026-12-30T00:00:00.000Z" : CONSOLE_KEY.revision;
          return { ok: true, result: { connections: rows.map((entry) => ({ ...entry, revision })) } };
        }
        if (action !== "preferences") return accountCall?.(call);
        if (consoleMode === "unchecked") throw new Error("Unknown API connection request.");
        const computers = consoleMode === "off" ? (await ade.account?.listMachines?.())?.machines ?? [] : [];
        const keys = consoleMode === "off" ? [DAEX_CLOUD_WHERE_KEY, ...computers.map((entry: { machineKey: string }) => entry.machineKey)] : [];
        const targets = keys.map((machineKey) => ({ machineKey, harness: "opencode", disabled: [`api:${CONSOLE_KEY.id}`], preferred: [] }));
        return { ok: true, result: { preferences: { version: 1, targets }, preferencesRevision: "absent" } };
      },
    };
  }
  const blocked = param("mockOpenCodeBlocked");
  const BLOCKERS: OpenCodeAccountBlocker[] = [
    { providerId: "openai", kind: "chat", sessionId: "mock-blocking-chat", label: "Fix the checkout total" },
    { providerId: "openai", kind: "cli", sessionId: "mock-blocking-terminal", label: "OpenCode CLI" },
  ];
  let sessionsRun = blocked !== null && blocked !== "late";
  const blockersOf = (providerId?: string | null) =>
    (sessionsRun ? BLOCKERS.filter((entry) => !providerId || entry.providerId === providerId) : []);
  /** The answer of a computer that refuses the change, or null. */
  const refuse = (providerId: string) => {
    if (blocked === "late") sessionsRun = true;
    const blockers = blockersOf(providerId);
    return blockers.length ? { ok: false as const, error: "Finish or stop the OpenCode sessions using this provider first.", blockers } : null;
  };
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
          const signedIn = accountsOf(provider.id).length > 0;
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
      const held = refuse(args.providerId);
      if (held) return { url: "", method: "auto", instructions: "", error: held.error, blockers: held.blockers };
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
      requireNewHost("ai.setOpencodeProviderKey");
      await wait(900);
      if (/wrong/i.test(args.key)) return { ok: false, error: "The provider refused this key. Check that you copied all of it, then try again." };
      keys.add(args.providerId);
      return { ok: true };
    },
    clearOpencodeProviderKey: async (args: { providerId: string }) => {
      requireNewHost("ai.clearOpencodeProviderKey");
      const held = refuse(args.providerId);
      if (held) return held;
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
    opencodeAccounts: async (args: { providerId?: string | null }) => {
      requireNewHost("ai.opencodeAccounts");
      const legacy = param("mockOpenCodeLegacy") !== null && (!args.providerId || args.providerId === "opencode");
      return {
        accounts: args.providerId ? accountsOf(args.providerId) : accounts,
        blockers: blockersOf(args.providerId),
        ...(legacy ? { legacyHouseOAuthProviderIds: ["opencode"] } : {}),
      };
    },
    opencodeAccountActivate: async (args: { id: string }) => {
      const target = accounts.find((account) => account.id === args.id);
      if (!target) return { ok: false, error: "That account is gone. Reopen the provider." };
      const held = refuse(target.providerId);
      if (held) return held;
      accounts = accounts.map((account) => (account.providerId === target.providerId ? { ...account, active: account.id === args.id } : account));
      return { ok: true };
    },
    opencodeAccountRename: async (args: { id: string; label: string }) => {
      accounts = accounts.map((account) => (account.id === args.id ? { ...account, label: args.label } : account));
      return { ok: true };
    },
    opencodeAccountRemove: async (args: { id: string }) => {
      const gone = accounts.find((account) => account.id === args.id);
      if (gone?.active) {
        const held = refuse(gone.providerId);
        if (held) return held;
        if (accountsOf(gone.providerId).length > 1) return { ok: false, error: "Choose another account to use before removing the active one." };
      }
      accounts = accounts.filter((account) => account.id !== args.id);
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
        cloud: { methodId: "google-adc", details: args.inputs ?? {}, readiness: { state: "ready", detail: "" }, synced: false },
      });
      return { ok: true, accountId: id };
    },
  };
}

const RECOVERY_CHAT = "mock-session-codex-1";
const RECOVERY_FORK = "mock-opencode-fork";
const recoveryMode = () => (param("mockOpenCode") === null ? null : param("mockOpenCodeRecovery"));

/** The chat's saved turns, with the one OpenCode refused for `mockOpenCodeRecovery=rejected`.
 *  Its fork has the same turns, marked as the computer marks the ones it copies. */
export function browserMockOpenCodeRecoveryEvents(sessionId: string): any[] {
  const fork = sessionId === RECOVERY_FORK;
  if ((sessionId !== RECOVERY_CHAT && !fork) || recoveryMode() === null) return [];
  const turnId = "mock-opencode-turn";
  const events: Array<Record<string, unknown>> = [
    { type: "user_message", text: "Add a retry to the import job, and keep the log short.", turnId },
    { type: "text", itemId: "mock-opencode-text", text: "The import job now retries three times with a pause between them. Each retry writes one log line.", turnId },
    { type: "done", turnId, status: "completed" },
  ];
  if (recoveryMode() === "rejected") {
    events.push(
      { type: "user_message", text: "Now add a test for it.", turnId: `${turnId}-2` },
      { type: "error", message: "Invalid API key.", errorInfo: { category: "auth", provider: "opencode", credentialFailure: true }, turnId: `${turnId}-2` },
      { type: "done", turnId: `${turnId}-2`, status: "failed" },
    );
  }
  return events.map((event, index) => ({
    sessionId, timestamp: new Date(RECOVERY_START + index * 20_000).toISOString(), sequence: 991_500 + index, event,
    ...(fork ? { provenance: { providerOrigin: "handoff_fork", sourceSessionId: RECOVERY_CHAT, replayFork: true } } : {}),
  }));
}
const RECOVERY_START = Date.now() - 10 * 60_000;

export function applyBrowserMockOpenCodeRecovery(ade: any, sessions: any[]): void {
  const mode = recoveryMode();
  const chat = sessions.find((row) => row.id === RECOVERY_CHAT);
  if (mode === null || !chat) return;
  const go = param("mockOpenCodeRecoveryPlan") === "go";
  const modelId = go ? "opencode/opencode-go/glm-5" : "opencode/opencode/claude-sonnet-4-5";
  const recovery: OpenCodeRecovery = {
    state: mode === "rejected" ? "connected" : mode === "fork" ? "fork" : "reconnect",
    source: go ? "opencode-go" : "opencode",
    modelId,
    ...(mode === "rejected" ? { selectionId: `api:${CONSOLE_KEY.id}`, keyVersion: CONSOLE_KEY.revision } : {}),
  };
  Object.assign(chat, {
    toolType: "opencode-chat", title: "Import job retries", goal: "Import job retries",
    resumeMetadata: { ...chat.resumeMetadata, provider: "opencode", model: modelId, modelId, openCodeRecovery: recovery },
  });
  const answer = param("mockOpenCodeReconnect");
  const { updateSession, handoff } = ade.agentChat;
  const connected = ({ openCodeSelection: choice }: OpenCodeReconnect): OpenCodeRecovery =>
    ({
      state: "connected", source: recovery.source, modelId, selectionId: choice.id, keyVersion: choice.keyVersion,
      reconnectedAt: new Date().toISOString(),
    });
  const wait = () => new Promise<void>((resolve) => { window.setTimeout(resolve, answer === "slow" ? 8_000 : 900); });
  ade.agentChat.updateSession = async (args: { sessionId: string; openCodeReconnect?: OpenCodeReconnect }, pin: unknown) => {
    if (!args.openCodeReconnect) return updateSession(args, pin);
    await wait();
    if (answer === "stale") throw new Error("This model is unavailable on the selected OpenCode plan. Refresh models and choose again.");
    const openCodeRecovery = answer === "fork" ? { ...recovery, state: "fork" as const } : connected(args.openCodeReconnect);
    chat.resumeMetadata = { ...chat.resumeMetadata, openCodeRecovery };
    return { id: args.sessionId, laneId: chat.laneId, provider: "opencode", model: modelId, modelId, openCodeRecovery };
  };
  ade.agentChat.handoff = async (args: { sourceSessionId: string; openCodeReconnect?: OpenCodeReconnect }, pin: unknown) => {
    if (!args.openCodeReconnect) return handoff(args, pin);
    await wait();
    const id = RECOVERY_FORK;
    const openCodeRecovery = connected(args.openCodeReconnect);
    if (!sessions.some((row) => row.id === id)) {
      sessions.unshift({
        ...chat, id, title: "Import job retries (fork)", startedAt: new Date().toISOString(),
        resumeMetadata: { ...chat.resumeMetadata, targetId: id, openCodeRecovery },
      });
    }
    return { session: { id, laneId: chat.laneId, provider: "opencode", model: modelId, modelId, openCodeRecovery }, usedFallbackSummary: false };
  };
}
