import { BRAND } from "./brand";
import { isConnectionRoute } from "./connectionRoute";
import { AdeExpectedError } from "./expectedError";
import { readRecord } from "./guards";
import { isMentionConnection } from "./mentionConnection";
import { parseModelMentions } from "./modelMentions";

/** Read a fresh hello's features with the same spelling and precedence as SyncHelloNegotiation. */
export function connectionRoutesEnabled(features: unknown): boolean {
  const flags = readRecord(features);
  for (const name of ["connectionRoutes", "connection_routes"]) {
    const flag = flags?.[name];
    const enabled = typeof flag === "boolean" ? flag : readRecord(flag)?.enabled;
    if (typeof enabled === "boolean") return enabled;
  }
  return false;
}

/** Use the same token boundaries as send-time expansion, including restored or pasted chips. */
export function hasBoundModelMention(text: unknown): boolean {
  return typeof text === "string" && parseModelMentions(text).some(({ modelId }) => isMentionConnection(modelId));
}

type Fields = Record<string, unknown>;

function needsRoutes(fields: Fields | null, cli = false, fallbackProvider?: unknown): boolean {
  if (!fields) return false;
  const provider = fields.provider ?? fallbackProvider;
  return (typeof fields.presetId === "string" && isConnectionRoute(fields.presetId))
    || fields.connection !== undefined
    || fields.connectionKeyVersion !== undefined
    || fields.openCodeSelection !== undefined
    // Explicit GitHub or Grok Build sign-in, and explicit Antigravity CLI
    // sign-in, need a host that honors the account choice without falling back.
    || (fields.disableAutomaticApiKey === true && (provider === "copilot" || provider === "grok" || (cli && provider === "antigravity")))
    // Explicit Cloud chat billing predates this feature. Versioned CLI keys do not.
    || (cli && fields.cloudKeyVersion !== undefined);
}

function launchNeedsRoutes(envelope: Fields, cliCommand: boolean, fallbackProvider?: unknown): boolean {
  const provider = envelope.provider ?? fallbackProvider;
  const chat = readRecord(envelope.chat);
  const cli = readRecord(envelope.cli);
  return needsRoutes(envelope, cliCommand, provider)
    || needsRoutes(readRecord(chat?.create), false, provider)
    || needsRoutes(cli, true, provider)
    || hasBoundModelMention(envelope.prompt)
    || hasBoundModelMention(readRecord(chat?.message)?.text)
    || hasBoundModelMention(envelope.kickoffText)
    || hasBoundModelMention(envelope.kickoffPrompt)
    || hasBoundModelMention(envelope.initialInput)
    || hasBoundModelMention(readRecord(envelope.transcriptChat)?.message);
}

/**
 * Match the phone's checkConnectionRouteSupport and the equivalent Desktop
 * RPCs. Inspect only launch controls and messages a command can deliver.
 * Plain accounts, credentials, saved presets and Cloud chat keys still work
 * on older hosts. A command name alone never proves the host reads new fields.
 */
export function requiresConnectionRoutes(action: string, args: unknown): boolean {
  let payload = readRecord(args);
  if (!payload) return false;
  if (action === "ade/actions/call") {
    const request = readRecord(payload.arguments);
    if (payload.name !== "run_ade_action" || typeof request?.domain !== "string" || typeof request.action !== "string") return false;
    action = `${request.domain.trim()}.${request.action.trim()}`;
    // Same precedence as firstDispatchedAdeActionArg, after JSON drops undefined.
    payload = readRecord(Array.isArray(request.argsList) ? request.argsList[0]
      : request.arg !== undefined ? request.arg : request.args);
    if (!payload) return false;
  }
  if (action === "bots.call" || action === "personalChats.call") {
    const method = action === "bots.call" ? payload.method : payload.action;
    if (typeof method !== "string") return false;
    action = action === "bots.call" ? method.trim() : `personalChats.${method.trim()}`;
    payload = readRecord(payload.args);
    if (!payload) return false;
  }

  switch (action) {
    case "chat.handoff":
    case "chat.handoffSession":
      return payload.targetConnection !== undefined || payload.targetPresetId !== undefined || payload.handoffRequestId !== undefined;
    case "chat.createSessionAndSend":
      return needsRoutes(readRecord(payload.create), false, payload.provider) || hasBoundModelMention(readRecord(payload.message)?.text);
    case "pty.create": {
      const cli = readRecord(payload.runtimeCliLaunch);
      return needsRoutes(cli, true) || hasBoundModelMention(cli?.initialPrompt ?? payload.initialInput);
    }
    case "chat.startLaunch":
    case "chat.retryLaunch":
    case "chat.startLaunchNow":
    case "chat.create":
    case "chat.createSession":
    case "chat.prewarmDraft":
    case "chat.launch":
    case "chat.launchHeadless":
    case "chat.launchCli":
    case "chat.updateSession":
    case "work.startCliSession":
    case "personalChats.startLaunch":
    case "personalChats.retryLaunch":
    case "personalChats.startLaunchNow":
    case "personalChats.create":
    case "personalChats.launch":
    case "personalChats.launchCli":
    case "personalChats.updateSession": {
      const cli = action === "chat.launchCli" || action === "personalChats.launchCli" || action === "work.startCliSession";
      const launch = readRecord(payload.launch);
      return launchNeedsRoutes(payload, cli) || (launch !== null && launchNeedsRoutes(launch, cli, payload.provider));
    }
    case "work.sendToSession":
    case "pty.sendToSession":
      // Attachments also trigger expandCliContinuation. Raw PTY input stays literal.
      return (payload.expandMentions === true || (Array.isArray(payload.attachments) && payload.attachments.length > 0))
        && hasBoundModelMention(payload.text);
    case "chat.send":
    case "chat.sendMessage":
    case "chat.messageSession":
    case "chat.startScout":
    case "chat.steer":
    case "chat.editSteer":
    case "chat.queueLaunchMessage":
    case "chat.typeIntoCli":
    case "chat.createDraft":
    case "chat.updateDraft":
    case "personalChats.send":
    case "personalChats.steer":
    case "personalChats.editSteer":
      return hasBoundModelMention(payload.text);
    default:
      return false;
  }
}

/** Call on the actual sending connection, including after a reconnect. */
export function assertConnectionRouteSupport(supported: boolean | null | undefined, action: string, args: unknown): void {
  if (supported !== true && requiresConnectionRoutes(action, args)) {
    throw new AdeExpectedError(`Update ${BRAND.NAME} on this computer before using the selected account or key.`, "environment");
  }
}
