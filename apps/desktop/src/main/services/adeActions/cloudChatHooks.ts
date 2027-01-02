import type { createAgentChatService } from "../chat/agentChatService";
import type { AgentChatEventEnvelope } from "../../../shared/types/chat";
import { captureError } from "../../../shared/sentry/capture";
import type { CloudPhoneService } from "../adeCloud/cloudPhoneService";
import type { DevicePickService } from "../devicePicks/devicePickService";
import type { SessionWorkGroup } from "../../../shared/workGroups";

// The Brain registers cross-project chat lookup and tracks phone ownership
// before the first action. Keep those hooks independent of the action graph.
export type CloudCardChatService = ReturnType<typeof createAgentChatService>;
export type CloudCardSessionService = {
  get(sessionId: string): { title?: string | null; toolType?: string | null; workGroup?: SessionWorkGroup | null } | null | undefined;
  setWorkGroup(sessionId: string, group: SessionWorkGroup | null): unknown;
  isManuallyUngrouped?(sessionId: string): boolean;
};
export type CloudCardChatTarget = {
  chat: CloudCardChatService;
  sessions?: CloudCardSessionService | null;
  projectRoot?: string | null;
  projectScoutId?: string | null;
  projectId?: string | null;
  /** The device picks of the project that holds the chat. */
  devicePicks?: (() => DevicePickService) | null;
};

/**
 * The brain's way to find the runtime that holds a chat
 * (`crossScopeChats.locateChat`), set once it runs; null in the desktop and
 * the CLI's in-process fallback, which hold one project. A cloud card an agent
 * asks with `--project-root` for another project or over machine-scoped
 * `cloud.call` runs without the asking chat's own service.
 */
export let cloudCardChatLocator: ((chatSessionId: string) => Promise<CloudCardChatTarget | CloudCardChatService | null>) | null = null;

export function setCloudCardChatLocator(
  locator: (chatSessionId: string) => Promise<CloudCardChatTarget | CloudCardChatService | null>,
): () => void {
  cloudCardChatLocator = locator;
  return () => {
    if (cloudCardChatLocator === locator) cloudCardChatLocator = null;
  };
}

export const cloudPhone = { service: null as CloudPhoneService | null };

/**
 * The chat that holds this brain's live cloud iPhone, or null (no phone call
 * made the service yet, no live run, or no known chat). Read by every
 * project's tool-use record (`sessionToolUseRecord.ts`): the chat id names a
 * session of one of them.
 */
export function cloudPhoneHolder(): { chatSessionId: string; phoneId: string; since: string } | null {
  return cloudPhone.service?.holder() ?? null;
}

/**
 * A chat's turn started or ended (its `status` started or `done` event): an
 * agent's cloud iPhone with nobody at its controls stops shortly after its
 * turn ends (`agentTurnEnded`). No phone service yet: nothing to stop.
 */
export function noteCloudPhoneChatTurn(event: Pick<AgentChatEventEnvelope, "sessionId" | "event">): void {
  const service = cloudPhone.service;
  if (!service) return;
  if (event.event.type === "done") service.agentTurnEnded(event.sessionId);
  else if (event.event.type === "status" && event.event.turnStatus === "started") service.agentTurnStarted(event.sessionId);
}

/**
 * The tool-use records of every open project, told when the cloud iPhone's
 * holder may have moved. The phone is the machine's, so a call from one
 * project's chat can take it from, or stop it under, another project's chat.
 */
const cloudPhoneHolderWatchers = new Set<() => void>();

/** Calls `onChange` each time the cloud iPhone's holder may have moved. Answers the unwatch. */
export function watchCloudPhoneHolder(onChange: () => void): () => void {
  cloudPhoneHolderWatchers.add(onChange);
  return () => cloudPhoneHolderWatchers.delete(onChange);
}

/** A cloud iPhone call ran: every open project checks which rows the holder moved off or onto. */
export function noteCloudPhoneHolderMayHaveMoved(): void {
  for (const onChange of cloudPhoneHolderWatchers) {
    try {
      onChange();
    } catch (error) {
      captureError(error, { level: "warning", tags: { area: "session_tool_use", step: "cloud_phone_holder_moved" }, fingerprint: ["session_tool_use", "cloud_phone_holder_moved"] });
    }
  }
}

const cloudPhoneStatusWatchers = new Set<(slot?: string) => void>();
let cloudPhoneUserFocused = false;

/** Subscribes to Cloud iPhone lifecycle/build status changes on this brain. */
export function watchCloudPhoneStatus(onChange: (slot?: string) => void): () => void {
  cloudPhoneStatusWatchers.add(onChange);
  return () => cloudPhoneStatusWatchers.delete(onChange);
}

/** Notifies desktop surfaces that Cloud iPhone status or build progress changed. */
export function noteCloudPhoneStatusChanged(slot?: string): void {
  for (const onChange of cloudPhoneStatusWatchers) {
    try {
      onChange(slot);
    } catch (error) {
      captureError(error, { level: "warning", tags: { area: "cloud_phone", step: "status_changed" }, fingerprint: ["cloud_phone", "status_changed"] });
    }
  }
}

/** Updates desktop focus state for adaptive turn-end auto-stop (120 s focused / 30 s unfocused). */
export function setCloudPhoneUserFocused(focused: boolean): void {
  cloudPhoneUserFocused = focused;
  cloudPhone.service?.setUserFocused(focused);
}

export function isCloudPhoneUserFocused(): boolean {
  return cloudPhoneUserFocused;
}
