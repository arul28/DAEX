import type { AgentChatPermissionMode, OpenProjectBinding, TerminalResumeMetadata } from "../../../../shared/types";
import { buildTrackedCliResumeLaunchCommand } from "../../../../shared/cliLaunch";
import { BRAND } from "../../../../shared/brand";
import { withChatPin } from "../chatMachinePin";
import { focusWorkSession } from "../../../lib/workSessionRequests";
import { isAgentConversationId } from "../../../../shared/types/teamBoard";

/**
 * Opens a swarm's coordinator conversation in the Antigravity CLI
 * (`agy --conversation <id>`), in a tracked terminal of the chat's lane on the
 * chat's machine, and shows that terminal. There the person can message one
 * worker directly (`@worker ...`), which `agy acp` does not offer.
 *
 * The line carries the chat's own model, effort and permission mode: a bare
 * `agy --conversation` runs on the account's default model, which can cost far
 * more than the one the chat chose. agy opens the conversation while the
 * chat's own `agy acp` process holds it (checked on 1.5.22).
 */
export async function openTeamInAntigravityCli({
  laneId,
  chatSessionId,
  conversationId,
  model,
  reasoningEffort,
  permissionMode,
  pin,
}: {
  laneId: string;
  chatSessionId: string;
  conversationId: string;
  model: string | null;
  reasoningEffort: string | null;
  permissionMode: AgentChatPermissionMode | null;
  pin: OpenProjectBinding | null;
}): Promise<void> {
  if (!isAgentConversationId(conversationId)) throw new Error("This swarm's conversation id is not valid.");
  if (!window.ade?.pty?.create) throw new Error(`Terminal sessions are not available in this ${BRAND.NAME} runtime.`);
  const resumeMetadata: TerminalResumeMetadata = {
    provider: "antigravity",
    targetKind: "session",
    targetId: conversationId,
    launch: { model, reasoningEffort, permissionMode },
  };
  const launch = buildTrackedCliResumeLaunchCommand(resumeMetadata);
  const created = await withChatPin(pin, (chatPin) => window.ade.pty.create({
    laneId,
    chatSessionId,
    cols: 120,
    rows: 32,
    title: "Antigravity swarm",
    tracked: true,
    toolType: "antigravity",
    startupCommand: launch.startupCommand,
    resumeMetadata,
    ...(launch.env ? { env: launch.env } : {}),
  }, chatPin));
  focusWorkSession(created.sessionId, laneId, pin);
}
