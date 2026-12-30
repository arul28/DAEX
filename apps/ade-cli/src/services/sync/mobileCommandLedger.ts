import type { SyncCommandResultPayload } from "../../../../desktop/src/shared/types";
import { CLI_QUEUE_UNAVAILABLE, PTY_SEND_PRE_DELIVERY_ERROR_CODE } from "../../../../desktop/src/shared/types/sessions";

/**
 * The command answers a machine keeps on disk (30 minutes), so a phone that
 * repeats a command id after the machine restarted gets the first answer and
 * never runs the command twice. The project host (`syncHostService.ts`) and
 * the brain's projectless ingress (`brainRoutedCommands.ts`) keep the same set.
 */
export const PERSISTED_MOBILE_COMMAND_ACTIONS = new Set<string>([
  "lanes.presence.announce",
  "lanes.presence.release",
  // A phone-run start repeats a create whose answer was lost under the same
  // id (`WorkPhoneLaunchRun`): a replay must carry the summary it decodes.
  "lanes.create",
  "chat.create",
  "work.runQuickCommand",
  "work.runShellBlock",
  "work.startCliSession",
  "work.sendToSession",
  "work.stopRuntime",
  "chat.send",
  "chat.typeIntoCli",
  "chat.interrupt",
  "chat.approve",
  "chat.respondToInput",
  "chat.archive",
  "chat.unarchive",
  "chat.delete",
]);

/** Actions whose replay is the whole answer: the phone decodes the summary. */
const WHOLE_RESULT_ACTIONS = new Set<string>(["lanes.create", "chat.create"]);

function safeObjectValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

/**
 * Whether a repeat of this command id must run again, also in the same process:
 * an answer that proves no text reached the CLI. A CLI can stop taking input
 * after part of a text was typed, so any other failure keeps its answer: a
 * repeat would type that text twice.
 */
export function mobileCommandMayRunAgain(action: string, result: SyncCommandResultPayload): boolean {
  if (action !== "chat.typeIntoCli") return false;
  if (!result.ok) return result.error?.code === PTY_SEND_PRE_DELIVERY_ERROR_CODE || result.error?.code === CLI_QUEUE_UNAVAILABLE;
  const outcome = safeObjectValue(result.result)?.outcome;
  return outcome === "ended" || outcome === "deferred";
}

/** What a kept answer replays, or null when the action is not kept. */
export function persistedMobileCommandResult(action: string, result: SyncCommandResultPayload): SyncCommandResultPayload | null {
  if (!PERSISTED_MOBILE_COMMAND_ACTIONS.has(action)) return null;
  if (action === "chat.typeIntoCli") {
    // Only a text that was typed or queued is final (`agentCliTyping.ts`). A
    // busy or ended CLI or a failure may be sent again, so it is not kept: a
    // phone drops a queued text at its first answer.
    const raw = result.ok ? safeObjectValue(result.result) : null;
    if (raw?.outcome !== "delivered" && raw?.outcome !== "held") return null;
    return {
      commandId: result.commandId,
      ok: true,
      result: {
        ok: true,
        outcome: raw.outcome,
        ...(raw.outcome === "delivered" && raw.typedAtOnce === true ? { typedAtOnce: true } : {}),
      },
    };
  }
  if (!result.ok) {
    return {
      commandId: result.commandId,
      ok: false,
      error: {
        code: result.error?.code ?? "command_failed",
        message: "Command failed before reconnect.",
      },
    };
  }
  if (WHOLE_RESULT_ACTIONS.has(action)) {
    // A create that answered nothing a phone can decode is not kept.
    return safeObjectValue(result.result) ? { commandId: result.commandId, ok: true, result: result.result } : null;
  }
  if (
    action === "work.runQuickCommand"
    || action === "work.runShellBlock"
    || action === "work.startCliSession"
    || action === "work.sendToSession"
  ) {
    const raw = safeObjectValue(result.result);
    const replayResult: Record<string, unknown> = {};
    if (typeof raw?.sessionId === "string") replayResult.sessionId = raw.sessionId;
    if (typeof raw?.ptyId === "string") replayResult.ptyId = raw.ptyId;
    if ((action === "work.startCliSession" || action === "work.sendToSession") && safeObjectValue(raw?.session)) {
      replayResult.session = raw?.session;
    }
    return {
      commandId: result.commandId,
      ok: true,
      result: Object.keys(replayResult).length > 0 ? replayResult : { ok: true },
    };
  }
  return {
    commandId: result.commandId,
    ok: true,
    result: { ok: true },
  };
}
