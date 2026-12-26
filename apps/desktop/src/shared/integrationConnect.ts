import type { PendingInputRequest } from "./types/chat";
import { BRAND } from "./brand";
import { APP_STORE_CONNECT_KEYS_URL } from "./appStoreConnect";
import { hashEffectString } from "./agentObservation";

/**
 * The connect card: an agent that needs an integration which is not set up
 * yet asks the person to connect it, in the chat, without leaving it.
 *
 * It rides the same pending-input machinery as the private secret card
 * (`requestChatInput` → `respondToInput`), so every client that can answer a
 * question can answer it. A key or token travels only as the answer to an
 * `isSecret` question, which the transcript writer drops outright. The host
 * saves it into the integration itself, on the machine that runs the chat,
 * and hands the agent only the outcome.
 *
 * A browser or device sign-in is the one method that is not a question: the
 * card runs it and then answers with the method alone, and the host checks the
 * integration really is connected before the card closes.
 *
 * One record per provider describes everything the card draws. A new provider
 * is one record here plus one status/save pair in the host.
 */

export type ConnectProviderId = "github" | "linear" | "jira" | "appstore";

export const CONNECT_PROVIDER_IDS: readonly ConnectProviderId[] = ["github", "linear", "jira", "appstore"];

export function isConnectProviderId(value: unknown): value is ConnectProviderId {
  return (CONNECT_PROVIDER_IDS as readonly unknown[]).includes(value);
}

/** `providerMetadata` key on the card. Its presence makes the card user-only. */
export const INTEGRATION_CONNECT_METADATA_KEY = "integrationConnectRequest" as const;

/** Which way of connecting the person used. Always asked, so any client can answer. */
export const CONNECT_METHOD_QUESTION_ID = "connect_method" as const;

export type ConnectMethodId = "oauth" | "api_key" | "token" | "site_token" | "app" | "apple_id" | "p8_key" | "local_asc";

export type ConnectFieldKind = "secret" | "text" | "url" | "email";

export type ConnectField = {
  /** The question id the value is answered under. */
  id: string;
  label: string;
  kind: ConnectFieldKind;
  placeholder: string;
  /**
   * The value can come from a file: the card offers a picker and takes a
   * dropped file, and reads it on the person's computer. Pasting still works.
   */
  file?: {
    accept: string;
    label: string;
    /** The field an `AuthKey_<KEYID>.p8` name fills while it is empty or still holds an earlier file's ID. */
    fillsKeyIdField?: string;
  };
};

export type ConnectMethod = {
  id: ConnectMethodId;
  /** The tab label and the fallback option label. */
  label: string;
  /** What this method is, for clients that draw the plain question. */
  hint: string;
  fields: readonly ConnectField[];
  /** Where to make the key, when the method needs one. */
  help?: { label: string; url: string };
  /**
   * A sign-in the card runs itself; no fields.
   * - `browser` returns to a port on the computer whose browser opened it, and
   *   the desktop app passes the callback on to the chat's machine. In DAEX Web
   *   it returns to the page's own address.
   * - `device` is a code the person enters on the provider's site; it works
   *   from any computer. DAEX Web has no command to start one, so the card
   *   leaves it out there.
   * - `apple_id` runs 1-click Apple ID sign-in strictly on this local computer's
   *   brain, mints a team API key, verifies it, and saves it to the vault. For a
   *   chat on another computer it needs `signInAccount` to match (below).
   * - `local_asc` opts this local computer into reusing its local `asc` login,
   *   Keychain, and Apple web session via the user-only, this-desktop-only IPC action.
   */
  signIn?: "browser" | "device" | "apple_id" | "local_asc";
};

/** Whether the card runs this method itself and answers with the method alone. */
export function isSelfRunConnectMethod(method: Pick<ConnectMethod, "signIn">): boolean {
  return method.signIn != null;
}

export type ConnectProviderSpec = {
  id: ConnectProviderId;
  label: string;
  /** Where the credential lands: this project (on every machine that has it), or the whole account. */
  savedScope: "project" | "account";
  /** Where the credential lands, in one plain sentence. */
  savedWhere: string;
  methods: readonly ConnectMethod[];
  /** `settingsRouteFor` id of the integration's own page. */
  settingsSection: string;
  /** The button's words while the host checks the key. Absent: "Checking…". */
  checkingLabel?: string;
};

export const CONNECT_FIELD_IDS = {
  linearKey: "connect_linear_key",
  githubToken: "connect_github_token",
  jiraSite: "connect_jira_site",
  jiraEmail: "connect_jira_email",
  jiraToken: "connect_jira_token",
  ascKeyId: "connect_asc_key_id",
  ascIssuerId: "connect_asc_issuer_id",
  ascPrivateKey: "connect_asc_private_key",
} as const;

const PROVIDERS: Record<ConnectProviderId, ConnectProviderSpec> = {
  linear: {
    id: "linear",
    label: "Linear",
    savedScope: "project",
    savedWhere: "Saved for this project, on all your computers.",
    settingsSection: "integrations.linear",
    methods: [
      {
        id: "oauth",
        label: "Sign in",
        hint: `Opens Linear in your browser. Approve ${BRAND.NAME} and you are done.`,
        fields: [],
        signIn: "browser",
      },
      {
        id: "api_key",
        label: "API key",
        hint: "A personal API key from your Linear settings.",
        fields: [{ id: CONNECT_FIELD_IDS.linearKey, label: "API key", kind: "secret", placeholder: "lin_api_…" }],
        help: { label: "Get a key", url: "https://linear.app/settings/account/security" },
      },
    ],
  },
  jira: {
    id: "jira",
    label: "Jira",
    savedScope: "project",
    savedWhere: "Saved for this project, on all your computers.",
    settingsSection: "integrations.jira",
    methods: [
      {
        id: "site_token",
        label: "API token",
        hint: "Your Jira Cloud site, your Atlassian email, and an API token.",
        fields: [
          { id: CONNECT_FIELD_IDS.jiraSite, label: "Site", kind: "url", placeholder: "team.atlassian.net" },
          { id: CONNECT_FIELD_IDS.jiraEmail, label: "Email", kind: "email", placeholder: "you@company.com" },
          { id: CONNECT_FIELD_IDS.jiraToken, label: "API token", kind: "secret", placeholder: "ATATT…" },
        ],
        help: { label: "Get a token", url: "https://id.atlassian.com/manage-profile/security/api-tokens" },
      },
    ],
  },
  appstore: {
    id: "appstore",
    label: "App Store Connect",
    savedScope: "account",
    savedWhere: "Saved to your account, for the computers you choose.",
    settingsSection: "integrations.appstore",
    checkingLabel: "Verifying with Apple…",
    methods: [
      {
        id: "apple_id",
        label: "Sign in with Apple ID",
        hint: "Sign in once on this computer to create your team API key automatically.",
        fields: [],
        signIn: "apple_id",
      },
      {
        id: "p8_key",
        label: "Use .p8 key",
        hint: "Connect an existing App Store Connect team API key (.p8 file, Key ID, Issuer ID).",
        fields: [
          {
            id: CONNECT_FIELD_IDS.ascPrivateKey,
            label: "Key file (.p8)",
            kind: "secret",
            placeholder: "Drop AuthKey_….p8 or paste text",
            file: { accept: ".p8", label: "Choose .p8 file", fillsKeyIdField: CONNECT_FIELD_IDS.ascKeyId },
          },
          { id: CONNECT_FIELD_IDS.ascKeyId, label: "Key ID", kind: "text", placeholder: "9A8B7C6D5E" },
          { id: CONNECT_FIELD_IDS.ascIssuerId, label: "Issuer ID", kind: "text", placeholder: "69a6de7f-…-5b8c7c11a4d1" },
        ],
        help: { label: "Get a key", url: APP_STORE_CONNECT_KEYS_URL },
      },
      {
        id: "local_asc",
        label: "Use local asc login",
        hint: "Opt in on this computer so daex asc can use your local asc login, Keychain, and Apple web session (off by default).",
        fields: [],
        signIn: "local_asc",
      },
    ],
  },
  github: {
    id: "github",
    label: "GitHub",
    savedScope: "account",
    savedWhere: "Saved to your account, on all your computers.",
    settingsSection: "integrations.github",
    methods: [
      {
        id: "token",
        label: "Token",
        hint: "A personal access token with repo access. It reads, pushes and opens PRs.",
        fields: [{ id: CONNECT_FIELD_IDS.githubToken, label: "Token", kind: "secret", placeholder: "github_pat_… or ghp_…" }],
        help: {
          label: "Get a token",
          url: `https://github.com/settings/tokens/new?scopes=repo,read:org,workflow&description=${BRAND.NAME}`,
        },
      },
      {
        id: "app",
        label: `${BRAND.NAME} app`,
        hint: `Sign in with ${BRAND.NAME}'s GitHub app. It reads repositories and supports pushes, pull requests, and issues once write permissions are approved.`,
        fields: [],
        signIn: "device",
      },
    ],
  },
};

/** The line an agent gets once the integration is connected: what to use now. */
export const CONNECT_NEXT_STEP: Record<ConnectProviderId, string> = {
  github: "Use `daex prs` and `daex github` (see the daex-pr-workflows skill).",
  linear: "Use `daex linear` (see the daex-linear skill).",
  jira: "Use `daex jira` (run `daex help jira`).",
  appstore: "Use `daex asc …` for every App Store Connect step (see the daex-asc skill).",
};

export function connectProviderSpec(id: ConnectProviderId): ConnectProviderSpec {
  return PROVIDERS[id];
}

export function connectMethod(provider: ConnectProviderId, method: string | null | undefined): ConnectMethod | null {
  return PROVIDERS[provider].methods.find((candidate) => candidate.id === method) ?? null;
}

export const INTEGRATION_CONNECT_REASON_MAX_CHARS = 500;

export type IntegrationConnectRequestCard = {
  provider: ConnectProviderId;
  reason: string;
  /**
   * Set when the credential will stay on the chat's machine (no Git remote,
   * signed out, vault unreachable): the sentence the card shows instead of
   * the provider's `savedWhere`.
   */
  savedNote?: string;
  /** The methods the host offers, in order. Absent: all of the provider's methods. */
  methods?: ConnectMethodId[];
  /** What already works, in a few words (GitHub: "arul · reads only"). */
  current?: string;
  /**
   * The account the chat's machine is signed in to, as a mark
   * (`connectAccountMark`). Set only when that machine reads the account again
   * before it checks a sign-in, so one that saves to the account can run on any
   * computer signed in to the same account.
   */
  signInAccount?: string;
};

/** Says whether two computers have the same account, without its id in the chat. */
export function connectAccountMark(accountUserId: string | null | undefined): string | null {
  const id = accountUserId?.trim();
  return id ? hashEffectString(`connect-card:${id}`) : null;
}

/** What `integration_connect.request` returns. Never a credential. */
export type IntegrationConnectRequestResult =
  | {
    provider: ConnectProviderId;
    connected: true;
    method: ConnectMethodId | "already";
    account: string | null;
    /** What the agent can do with it now, in one line. */
    next: string;
  }
  | { provider: ConnectProviderId; connected: false; declined: true };

/** One integration's state, as `integration_connect.status` reports it. */
export type IntegrationConnectionSummary = {
  provider: ConnectProviderId;
  label: string;
  connected: boolean;
  /** Who or what it is connected as, when the integration says. */
  account: string | null;
  /** A short reason when it is not connected or needs attention. */
  detail: string | null;
};

function readRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

/** The card's metadata, or null when this pending input is not a connect card. */
export function readIntegrationConnectRequestCard(
  request: Pick<PendingInputRequest, "providerMetadata"> | null | undefined,
): IntegrationConnectRequestCard | null {
  const record = readRecord(request?.providerMetadata?.[INTEGRATION_CONNECT_METADATA_KEY]);
  if (!record || !isConnectProviderId(record.provider)) return null;
  const provider = record.provider;
  const savedNote = typeof record.savedNote === "string" ? record.savedNote.trim() : "";
  const current = typeof record.current === "string" ? record.current.trim() : "";
  const signInAccount = typeof record.signInAccount === "string" ? record.signInAccount.trim() : "";
  const methods = Array.isArray(record.methods)
    ? PROVIDERS[provider].methods.map((method) => method.id).filter((id) => (record.methods as unknown[]).includes(id))
    : [];
  return {
    provider,
    reason: typeof record.reason === "string" ? record.reason.trim() : "",
    ...(savedNote ? { savedNote } : {}),
    ...(methods.length ? { methods } : {}),
    ...(current ? { current } : {}),
    ...(signInAccount ? { signInAccount } : {}),
  };
}

/** The answers the native card sends for a method and its field values. */
export function integrationConnectAnswers(
  method: ConnectMethodId,
  values: Record<string, string>,
): Record<string, string> {
  return { [CONNECT_METHOD_QUESTION_ID]: method, ...values };
}

/** `your-team.atlassian.net` and `https://your-team.atlassian.net/` both read as a site. */
export function normalizeConnectSiteInput(value: string): string {
  const trimmed = value.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
}
