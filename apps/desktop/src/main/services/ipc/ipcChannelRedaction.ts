import { IPC } from "../../../shared/ipc";

/**
 * Channel-aware redaction: these channels carry sensitive payloads (commands,
 * env vars, typed text, terminal data, credentials) that must NOT land in
 * structured trace logs. Redact by replacing the field with `[redacted]`
 * before the generic summarizer descends into the args.
 *
 * Lives outside `registerIpc` so the contract is reachable from a test. A
 * channel dropping out of this map is a silent leak — nothing else fails.
 */
export const ipcChannelRedactionMap: Record<string, ReadonlySet<string>> = {
  [IPC.appControlLaunch]: new Set(["command", "env"]),
  [IPC.appControlLaunchInTerminal]: new Set(["command", "env"]),
  [IPC.appControlTypeText]: new Set(["text"]),
  [IPC.appControlDispatchKey]: new Set(["text", "unmodifiedText", "key", "code"]),
  [IPC.terminalWrite]: new Set(["data"]),
  [IPC.ptySendToSession]: new Set(["text"]),
  [IPC.ptyWrite]: new Set(["data"]),
  [IPC.agentChatTypeIntoCli]: new Set(["text"]),
  [IPC.appOpenExternal]: new Set(["url"]),
  // A link a user handed to a browser can be a signed or presigned URL, or an
  // OAuth callback still carrying its `code`.
  [IPC.appOpenInBrowser]: new Set(["url"]),
  [IPC.builtInBrowserNavigate]: new Set(["url"]),
  [IPC.builtInBrowserCreateTab]: new Set(["url"]),
  [IPC.builtInBrowserShowPanel]: new Set(["url"]),
  [IPC.transcriptionTranscribe]: new Set(["pcm"]),
  [IPC.accountPollLogin]: new Set(["sessionId"]),
  [IPC.accountCancelLogin]: new Set(["sessionId"]),
  [IPC.accountPairMachine]: new Set(["machineKey"]),
  [IPC.accountRenameMachine]: new Set(["machineKey", "customName"]),
  [IPC.accountRemoveMachine]: new Set(["machineKey"]),
  [IPC.accountWipeMachine]: new Set(["machineKey"]),
  [IPC.accountForgetMachine]: new Set(["machineKey"]),
  [IPC.accountUnforgetMachine]: new Set(["machineKey"]),
  // A phone's name is the person's own text, like a computer's.
  [IPC.attentionRenameDevice]: new Set(["deviceId", "customName"]),
  // A Pi sign-in prompt answer is the credential itself when Pi asks for an
  // API key, so it must never reach a verbose IPC trace.
  [IPC.aiPiLoginSubmit]: new Set(["value"]),
  // A code pasted from a sign-in page finishes that sign-in on its own.
  [IPC.providerInstancesLoginSubmitCode]: new Set(["code"]),
  [IPC.aiCliLoginSubmitCode]: new Set(["code"]),
  [IPC.cloudLaunchSignInCode]: new Set(["code"]),
  [IPC.cloudSignInClaudeCode]: new Set(["code"]),
  // Both key-store channels carry the raw provider credential as `key`.
  // These entries are the ONLY thing redacting it: the generic guard below
  // does not treat a bare `key` as a secret, because it is the ordinary word
  // for a lookup key on channels that carry nothing sensitive.
  [IPC.aiStoreApiKey]: new Set(["key"]),
  [IPC.aiSetOpencodeProviderKey]: new Set(["key"]),
  [IPC.cloudSignInSaveKey]: new Set(["key"]),
  // DAEX Voice BYO Gemini API key, ephemeral tokens, prompts, transcripts, and tool arguments.
  [IPC.voiceSaveByoKey]: new Set(["key"]),
  [IPC.voiceMintSession]: new Set(["systemInstruction"]),
  [IPC.voiceExchangeWebRtcSdp]: new Set(["authToken", "offerSdp"]),
  [IPC.voiceRevokeToken]: new Set(["authToken"]),
  [IPC.agentChatGeminiVoiceSync]: new Set(["transcriptLines", "userSpokeText"]),
  [IPC.agentChatGeminiVoiceStop]: new Set(["transcriptLines"]),
  [IPC.agentChatGeminiVoiceTool]: new Set(["arguments"]),
  // MCP registry secrets carry the raw secret under `value`.
  [IPC.mcpRegistrySetSecret]: new Set(["value"]),
  // Passwords & Secrets: a saved value travels inside `args` (`saveSecret`'s
  // value, `importSecrets`' entries). The trace keeps only the action name.
  [IPC.passwordsCall]: new Set(["args"]),
  // App Store Connect: `connect` carries the .p8 private key inside `args`.
  [IPC.appStoreConnectCall]: new Set(["args"]),
  // A Linear API key is the bare `arg`; a Jira token is inside `args`.
  [IPC.adeCloudProjectConnection]: new Set(["arg", "args"]),
  // An answer can be a secret: the private secret card and every `isSecret`
  // question send their value here, under a generic word.
  [IPC.agentChatRespondToInput]: new Set(["answers", "responseText"]),
  // A Copilot shell prompt's answer is a password or passphrase.
  [IPC.agentChatCopilotShellAuthAnswer]: new Set(["value"]),
};

/**
 * Field names whose VALUE is a secret whatever channel it arrived on.
 *
 * The channel map above is the specific statement; this is the backstop for a
 * channel nobody remembered to list. Data rather than a boolean chain so the
 * two kinds of rule stay visibly different: a SUBSTRING match is a family of
 * names (`apiToken`, `refresh_token`), an EXACT match is one name that would
 * over-match as a substring.
 *
 * A bare `key` is deliberately NOT here. It reads as a credential and is one
 * on the key-store channels — which the channel map above names outright —
 * but it is also the ordinary word for a lookup key
 * (`projectSetRecentPinned { key, pinned }`), and blanking it generically
 * empties the traces that exist to explain those calls.
 *
 * Lives here rather than in `registerIpc` so the contract has a test.
 */
const SECRET_SUBSTRINGS = ["token", "secret", "password", "authorization", "privatekey", "private_key"] as const;
const SECRET_EXACT = ["apikey", "api_key", "pairingpin", "pairing_pin", "pin"] as const;

/** Channels whose positional arguments are themselves raw secrets (e.g. a bare PIN string). */
const IPC_REDACT_ALL_ARGS_CHANNELS: ReadonlySet<string> = new Set([
  IPC.syncSetPin,
  IPC.transcriptionPreview,
]);

export function shouldRedactIpcKey(key: string | undefined): boolean {
  if (!key) return false;
  const normalized = key.toLowerCase();
  return SECRET_SUBSTRINGS.some((needle) => normalized.includes(needle))
    || SECRET_EXACT.some((name) => normalized === name);
}

export function redactIpcArgsForChannel(channel: string, args: unknown[]): unknown[] {
  if (IPC_REDACT_ALL_ARGS_CHANNELS.has(channel)) {
    return args.map(() => "[redacted]");
  }
  const redactKeys = ipcChannelRedactionMap[channel];
  if (!redactKeys || redactKeys.size === 0) return args;
  return args.map((arg) => {
    if (!arg || typeof arg !== "object" || Array.isArray(arg)) return arg;
    const record = arg as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(record)) {
      out[key] = redactKeys.has(key) ? "[redacted]" : val;
    }
    return out;
  });
}

const WEBHOOK_URL_RESULT_CHANNELS: ReadonlySet<string> = new Set([
  IPC.automationsWebhookCreateEndpoint,
  IPC.automationsWebhookGetEndpoint,
  IPC.automationsWebhookRotateEndpoint,
  IPC.automationsWebhookList,
]);

/**
 * Channel-aware result redaction: strips secrets, credentials, PII, and signed
 * URLs from IPC invoke results before they land in trace logs.
 */
export function redactIpcResultForChannel(channel: string, result: unknown): unknown {
  if (channel === IPC.passwordsReveal) {
    if (!result || typeof result !== "object" || Array.isArray(result)) return "[redacted]";
    const record = result as Record<string, unknown>;
    return "value" in record ? { ...record, value: "[redacted]" } : record;
  }
  if (channel === IPC.voiceMintSession) {
    if (!result || typeof result !== "object" || Array.isArray(result)) return result;
    const record = result as Record<string, unknown>;
    return "authToken" in record ? { ...record, authToken: "[redacted]" } : record;
  }
  if (channel === IPC.voiceExchangeWebRtcSdp) {
    if (!result || typeof result !== "object" || Array.isArray(result)) return "[redacted]";
    const record = result as Record<string, unknown>;
    return "body" in record ? { ...record, body: "[redacted]" } : record;
  }
  if (channel === IPC.voiceSample) {
    if (!result || typeof result !== "object" || Array.isArray(result)) return "[redacted]";
    const record = result as Record<string, unknown>;
    return "audioBase64" in record ? { ...record, audioBase64: "[redacted]" } : record;
  }
  if (channel === IPC.agentChatGeminiVoiceStart) {
    if (!result || typeof result !== "object" || Array.isArray(result)) return result;
    const record = result as Record<string, unknown>;
    return "systemInstruction" in record ? { ...record, systemInstruction: "[redacted]" } : record;
  }
  if (channel === IPC.agentChatGeminiVoiceSync) {
    if (!result || typeof result !== "object" || Array.isArray(result)) return result;
    const record = result as Record<string, unknown>;
    return "pendingInputs" in record ? { ...record, pendingInputs: "[redacted]" } : record;
  }
  if (channel === IPC.agentChatGeminiVoiceTool) {
    if (!result || typeof result !== "object" || Array.isArray(result)) return result;
    const record = result as Record<string, unknown>;
    return {
      ...record,
      ...("result" in record ? { result: "[redacted]" } : {}),
      ...("videoFrame" in record ? { videoFrame: "[redacted]" } : {}),
    };
  }
  if (channel === IPC.syncGetPin) {
    if (!result || typeof result !== "object" || Array.isArray(result)) return "[redacted]";
    const record = result as Record<string, unknown>;
    return "pin" in record ? { ...record, pin: "[redacted]" } : record;
  }
  if (channel === IPC.transcriptionTranscribe || channel === IPC.transcriptionPreview) {
    if (!result || typeof result !== "object" || Array.isArray(result)) return "[redacted]";
    return {
      ...(result as Record<string, unknown>),
      raw: "[redacted]",
      cleaned: "[redacted]",
    };
  }
  // A lane share ticket opens one guest connection; it is never logged.
  if (channel === IPC.laneShareGuestConnect) {
    if (!result || typeof result !== "object" || Array.isArray(result)) return "[redacted]";
    return { ...(result as Record<string, unknown>), ticket: "[redacted]" };
  }
  // A webhook URL carries its secret token: whoever has it can ring it.
  if (WEBHOOK_URL_RESULT_CHANNELS.has(channel)) {
    const hideUrl = (entry: unknown) => entry && typeof entry === "object" && !Array.isArray(entry) && "url" in entry
      ? { ...(entry as Record<string, unknown>), url: "[redacted]" }
      : entry;
    return Array.isArray(result) ? result.map(hideUrl) : hideUrl(result);
  }
  // A signed media URL carries its own short-lived authorization: a trace
  // that keeps it hands a private attachment to anyone who reads the log.
  if (channel === IPC.prsResolveMedia) {
    if (!result || typeof result !== "object" || Array.isArray(result)) return result;
    const record = result as Record<string, unknown>;
    return "src" in record ? { ...record, src: "[redacted]" } : record;
  }
  if (!result || typeof result !== "object" || Array.isArray(result)) return result;
  const record = result as Record<string, unknown>;
  if (channel === IPC.accountStartLogin) {
    return {
      ...record,
      sessionId: "[redacted]",
      authorizeUrl: "[redacted]",
    };
  }
  if (
    channel === IPC.accountStatus
    || channel === IPC.accountCancelLogin
    || channel === IPC.accountSignOut
    || channel === IPC.accountDelete
  ) {
    return {
      ...record,
      userId: "[redacted]",
      email: "[redacted]",
      name: "[redacted]",
      imageUrl: "[redacted]",
    };
  }
  if (channel === IPC.accountPollLogin) {
    const authStatus = record.authStatus;
    return {
      ...record,
      authStatus: authStatus && typeof authStatus === "object" && !Array.isArray(authStatus)
        ? {
            ...(authStatus as Record<string, unknown>),
            userId: "[redacted]",
            email: "[redacted]",
            name: "[redacted]",
            imageUrl: "[redacted]",
          }
        : authStatus,
    };
  }
  if (channel === IPC.accountListMachines) {
    return {
      ...record,
      machines: Array.isArray(record.machines)
        ? record.machines.map((machine) => (
            machine && typeof machine === "object" && !Array.isArray(machine)
              ? {
                  ...(machine as Record<string, unknown>),
                  machineKey: "[redacted]",
                  deviceId: "[redacted]",
                  name: "[redacted]",
                  reachableEndpoints: "[redacted]",
                }
              : machine
          ))
        : record.machines,
    };
  }
  if (channel === IPC.accountPairMachine || channel === IPC.accountRenameMachine) {
    return {
      ...record,
      targetId: "[redacted]",
      machineKey: "[redacted]",
      deviceId: "[redacted]",
      name: "[redacted]",
      customName: "[redacted]",
    };
  }
  if (channel === IPC.attentionRenameDevice) {
    return { ...record, customName: "[redacted]" };
  }
  if (channel === IPC.accountGetLocalMachineIdentity) {
    return {
      ...record,
      machineKey: "[redacted]",
      deviceId: "[redacted]",
    };
  }
  if (
    channel === IPC.accountRemoveMachine
    || channel === IPC.accountWipeMachine
    || channel === IPC.accountForgetMachine
    || channel === IPC.accountUnforgetMachine
    || channel === IPC.accountRemoveThisComputer
  ) {
    return {
      ...record,
      machineKey: "[redacted]",
    };
  }
  return result;
}
