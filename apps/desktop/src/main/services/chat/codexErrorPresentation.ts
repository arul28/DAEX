import type { ChatErrorPresentation } from "../../../shared/chatErrorPresentation";
import { codexErrorKind } from "../ai/providerVersionRejection";
import { BRAND } from "../../../shared/brand";
import type { HostLookupDiagnosis } from "../net/hostLookupDiagnosis";

/**
 * Card copy for the Codex refusals a person can act on, read from what the
 * app-server sends rather than from its wording.
 *
 * Since 0.166 a thread stays tied to the model provider it was made with:
 * `thread/resume` and the input RPCs answer with a JSON-RPC error whose `data`
 * is a `ModelProviderError` (app-server-protocol `model_provider_error.rs`)
 * when Codex is now configured for another one. Any other `data` is not one of
 * these and keeps the normal failure path.
 */
type CodexModelProviderError =
  | { type: "modelProviderMismatch"; modelProvider: string; currentModelProvider: string }
  | { type: "modelProviderNotConfigured"; modelProvider: string }
  | { type: "modelProviderPolicyConflict"; modelProvider: string; requiredModelProvider: string };

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length ? value.trim() : null;
}

function readCodexModelProviderError(data: unknown): CodexModelProviderError | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const record = data as Record<string, unknown>;
  const modelProvider = nonEmptyString(record.modelProvider);
  if (!modelProvider) return null;
  switch (record.type) {
    case "modelProviderMismatch": {
      const currentModelProvider = nonEmptyString(record.currentModelProvider);
      return currentModelProvider ? { type: record.type, modelProvider, currentModelProvider } : null;
    }
    case "modelProviderNotConfigured":
      return { type: record.type, modelProvider };
    case "modelProviderPolicyConflict": {
      const requiredModelProvider = nonEmptyString(record.requiredModelProvider);
      return requiredModelProvider ? { type: record.type, modelProvider, requiredModelProvider } : null;
    }
    default:
      return null;
  }
}

/** `ade` and `ade-proxy` are the provider ids ADE writes into a preset's config. */
const MODEL_PROVIDER_LABELS: Readonly<Record<string, string>> = {
  openai: "OpenAI",
  gcp: "Google Cloud Vertex AI",
  ade: `a ${BRAND.NAME} preset`,
  "ade-proxy": `${BRAND.NAME}'s proxy`,
};

function modelProviderLabel(id: string): string {
  return MODEL_PROVIDER_LABELS[id.toLowerCase()] ?? id;
}

/** The card for a JSON-RPC error's `data`, or null when it is no `ModelProviderError`. */
export function presentCodexModelProviderError(
  data: unknown,
  technicalDetail: string,
): ChatErrorPresentation | null {
  const error = readCodexModelProviderError(data);
  if (!error) return null;
  const provider = modelProviderLabel(error.modelProvider);
  const detail = technicalDetail.trim() ? { technicalDetail: technicalDetail.trim() } : {};
  switch (error.type) {
    case "modelProviderMismatch":
      return {
        title: "Codex is set to another provider",
        body: `This chat runs on ${provider}, but Codex is now set to ${modelProviderLabel(error.currentModelProvider)}, so Codex won't continue it.`,
        nextAction: `Switch Codex back to ${provider}, or start a new chat.`,
        ...detail,
      };
    case "modelProviderNotConfigured":
      return {
        title: "This chat's provider is gone",
        body: `This chat runs on ${provider}, which is no longer set up in Codex.`,
        nextAction: `Set ${provider} up in Codex again, or start a new chat.`,
        ...detail,
      };
    case "modelProviderPolicyConflict":
      return {
        title: "Blocked by your organization",
        body: error.modelProvider === error.requiredModelProvider
          ? "This chat's provider settings no longer match your organization's Codex requirements."
          : `Your organization requires ${modelProviderLabel(error.requiredModelProvider)} for Codex, but this chat runs on ${provider}.`,
        nextAction: "Start a new chat, or ask your administrator.",
        ...detail,
      };
  }
}

/** A failed turn's card when `codexErrorInfo` names a cause with a clear next step. */
export function presentCodexTurnError(args: {
  errorInfo: unknown;
  message: string;
  detail?: string;
  model?: string | null;
}): ChatErrorPresentation | null {
  const technicalDetail = [args.message.trim(), args.detail?.trim()].filter(Boolean).join("\n");
  const detail = technicalDetail ? { technicalDetail } : {};
  const model = args.model?.trim();
  const kind = codexErrorKind(args.errorInfo);
  switch (kind) {
    case "modelnotfound":
      return {
        title: "Model not available",
        body: `Codex can't find ${model || "this model"}, or this account doesn't have access to it.`,
        nextAction: "Choose another model, then retry.",
        ...detail,
      };
    case "policycapacityunavailable":
      return {
        title: "No capacity available",
        body: "OpenAI's policy limits which servers can run this request, and none of them has room right now.",
        nextAction: "Retry in a few minutes, or choose another model.",
        ...detail,
      };
    // Since 0.172 an API spend limit names its scope. A spend limit does not
    // reset on a short window, so these are never usage limits (no auto-retry).
    case "apikeyspendlimitexceeded":
    case "projectspendlimitexceeded":
    case "organizationspendlimitexceeded": {
      const scope = kind === "apikeyspendlimitexceeded" ? "API key" : kind === "projectspendlimitexceeded" ? "project" : "organization";
      return {
        title: "API spend limit reached",
        body: `The OpenAI ${scope} this chat uses has reached its spend limit.`,
        nextAction: "Raise the limit on the OpenAI platform, or sign in to Codex with ChatGPT instead.",
        ...detail,
      };
    }
    // 0.178. Not a usage limit either; the gateway's own instructions are in the detail.
    case "gatewayspendlimitexceeded":
      return {
        title: "Gateway spend limit reached",
        body: "The gateway this chat uses has reached its spend limit.",
        nextAction: "Ask whoever runs the gateway to raise the limit, or choose another account.",
        ...detail,
      };
    case "cyberpolicy":
      return {
        title: "Blocked by OpenAI's security safeguards",
        body: "OpenAI stopped this request because it looked like risky cybersecurity work.",
        nextAction: "Rephrase the request. For authorized security work, try Daybreak for this chat if your account offers it.",
        ...detail,
      };
    case "biopolicy":
      return {
        title: "Blocked by OpenAI's safety safeguards",
        body: "OpenAI stopped this request because it touched on biological safety risks.",
        nextAction: "Rephrase the request, or start a new chat.",
        ...detail,
      };
    default:
      return null;
  }
}

/**
 * The host Codex's own sign-ins send turns to, for an error that names no URL.
 * Bedrock and Google Cloud reach other hosts, and a DAEX preset, route or
 * stored key has its own base URL, so those get no host from this table.
 */
const CODEX_SIGN_IN_HOSTS: Readonly<Record<string, string>> = {
  apikey: "api.openai.com",
  chatgpt: "chatgpt.com",
  chatgptauthtokens: "chatgpt.com",
};
const PROXY_ENV_KEYS = ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"] as const;

/** The host of the URL in reqwest's "error sending request for url (…)", or null. */
function requestUrlHost(text: string): string | null {
  const url = /error sending request for url \(([^)\s]+)\)/i.exec(text)?.[1];
  if (!url) return null;
  try {
    // An IP literal (`[::1]`) never needs a lookup; the name check also keeps
    // the host safe to show in the card.
    const host = new URL(url).hostname.toLowerCase().replace(/\.$/, "");
    return /^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/.test(host) && !/^[\d.]+$/.test(host) ? host : null;
  } catch {
    // Not a URL after all: fall back to the sign-in's host.
    return null;
  }
}

/**
 * The host a Codex chat looks up, or null when DAEX can't tell which one it
 * is. A URL in the error ("error sending request for url (…)") names it
 * outright, whatever the setup; otherwise only Codex's own sign-ins say.
 */
export function codexLookupHost(args: {
  text: string;
  authMode: string | null | undefined;
  presetId: string | null;
  credentialId: string | null;
  env: NodeJS.ProcessEnv;
}): string | null {
  // Through a proxy, Codex looks up the proxy, not the host it names.
  if (PROXY_ENV_KEYS.some((key) => args.env[key]?.trim())) return null;
  const urlHost = requestUrlHost(args.text);
  if (urlHost) return urlHost;
  if (args.presetId?.trim() || args.credentialId?.trim()) return null;
  return CODEX_SIGN_IN_HOSTS[(args.authMode ?? "").replace(/[_\s-]/g, "").toLowerCase()] ?? null;
}

/**
 * The command that clears the OS resolver's cache. None on Linux: a stuck
 * entry there is nscd, `/etc/hosts` or nsswitch as often as systemd-resolved,
 * and not every distribution has `resolvectl`.
 */
function flushDnsCacheCommand(): string | null {
  switch (process.platform) {
    case "darwin":
      return "sudo dscacheutil -flushcache; sudo killall -HUP mDNSResponder";
    case "win32":
      return "ipconfig /flushdns";
    default:
      return null;
  }
}

/** The card for a Codex host this computer can't look up, or null when the lookup works. */
export function presentCodexHostLookup(
  host: string,
  diagnosis: HostLookupDiagnosis,
  failure?: { message: string; detail?: string },
): ChatErrorPresentation | null {
  if (diagnosis === "ok") return null;
  const computer = process.platform === "darwin" ? "Mac" : "computer";
  const technicalDetail = failure ? [failure.message.trim(), failure.detail?.trim()].filter(Boolean).join("\n") : "";
  const detail = technicalDetail ? { technicalDetail } : {};
  if (diagnosis === "unresolvable") {
    return {
      title: `Can't look up ${host}`,
      body: `This ${computer} can't find ${host} right now, so Codex can't connect.`,
      nextAction: "Check your internet connection, VPN or DNS settings, then retry.",
      ...detail,
    };
  }
  const command = flushDnsCacheCommand();
  return {
    title: `This ${computer} can't look up ${host}`,
    body: `Codex can't connect because this ${computer}'s DNS lookup for ${host} is failing, while DNS servers answer it fine. That is usually a stuck entry in the system's DNS cache, often after a VPN or Tailscale reconnect.`,
    nextAction: command
      ? `Run \`${command}\` in a terminal, then retry. If it comes back, check your VPN, Tailscale or DNS filter app.`
      : "Restart your network connection or computer, then retry.",
    ...detail,
  };
}
