import React, { createContext, useContext } from "react";
import type { AppNavigationTarget, ComputerUseArtifactView, OpenProjectBinding } from "../../../shared/types";
import { THIS_MACHINE_ID } from "../../../shared/machineIdentity";
import type { AdeCloudMachineRef } from "../../state/adeCloudLaneIndex";

/**
 * The chat API one chat pane talks to.
 *
 * A project chat uses `window.ade.agentChat`, which routes to the project's
 * runtime. A chat with no project uses an adapter with the same shape whose
 * every call goes to the machine's `personalChats.*` actions instead (see
 * `personalChats/personalAgentChatApi.ts`). The pane and the components under
 * it read the API from here rather than from `window.ade.agentChat`, so a
 * personal chat can never reach the active project's runtime by accident.
 *
 * The adapter is deliberately partial: a method it does not implement is
 * absent, and the pane hides the affordance that would call it.
 */
export type AgentChatApi = Window["ade"]["agentChat"];

/**
 * The personal chat adapter. It is bound to one machine when it is made, so
 * its event feed and its sends need no pin (a pin passed to it is ignored).
 */
export type MachineBoundAgentChatApi = AgentChatApi & {
  send(args: Parameters<AgentChatApi["send"]>[0]): ReturnType<AgentChatApi["send"]>;
  onEvent(listener: (event: Parameters<Parameters<AgentChatApi["onEvent"]>[0]>[0]) => void): () => void;
  slashCommands(args: Parameters<AgentChatApi["slashCommands"]>[0]): ReturnType<AgentChatApi["slashCommands"]>;
  getImageDataUrl(path: string): Promise<{ dataUrl: string }>;
  /**
   * True once when the last `send` on `sessionId` was kept as a draft instead
   * of starting a turn (e.g. a shared-lane draft fallback), so the pane drops
   * its optimistic user bubble rather than waiting for a message that will not
   * arrive.
   */
  consumeSavedAsDraft?(sessionId: string): boolean;
  /**
   * True once when the last `send` on `sessionId` was taken by the account's
   * queue for a computer that rests (a scout's DAEX Cloud home): no turn
   * starts here, the queued bubble stands for the message, and the composer
   * stays idle.
   */
  consumeQueuedByAccount?(sessionId: string): boolean;
  /**
   * True when a `send` with these files will be held for a computer that
   * rests (a scout's DAEX Cloud home, made or not yet): no turn starts from
   * here, so the pane never shows "Thinking" or Stop for it, only what the
   * message waits for.
   */
  holdsSend?(args: { attachments?: readonly unknown[]; contextAttachments?: readonly unknown[] }): boolean;
  /**
   * Takes back a first message that waits for a scout's new computer (Cancel
   * under its bubble). Null: it is not one of those.
   */
  cancelHeldSend?(messageId: string): Promise<void> | null;
  /** Sends the kept first messages again after the scout's computer did not start. */
  retryHeldSends?(): Promise<void>;
  /** Messages for a scout's cloud computer that will not be sent, with why: the pane shows them until the person drops them. */
  refusedSends?: { get(): RefusedSend[]; subscribe(listener: () => void): () => void; drop(messageId: string): void };
};

export type RefusedSend = { messageId: string; text: string; error: string | null };

export type ChatProofReader = {
  /** One cited record, or null when that place has none. */
  get(artifactId: string): Promise<ComputerUseArtifactView | null>;
  /** Its file. `stop` is asked between slices; true ends the read with null. */
  read(artifact: ComputerUseArtifactView, stop: () => boolean): Promise<Blob | null>;
  /** Its file, one slice at a time as the reader asks, for a copy that must not hold it whole. */
  stream(artifact: ComputerUseArtifactView): ReadableStream<Uint8Array>;
};

/**
 * What a pane is routed to. Absent means the project chat domain. Every
 * scope is bound to one place when it is made, so the pane hides what only a
 * project chat can do:
 * - `personal`: a machine's chats with no project (`personalChats.*`);
 * - `lane_share_guest`: a guest's view of one shared lane, whose every call
 *   goes to the owner's computer through the guest connection;
 * - `bot`: one scout's never-ending chat on its home (`bots.call`), see
 *   `bots/botAgentChatApi.ts`.
 */
export type ChatPaneScope = {
  kind: "personal" | "lane_share_guest" | "bot";
  /** `agentChat`-shaped API bound to that place. */
  agentChat: MachineBoundAgentChatApi;
  /** Model-catalog scope the model picker reads its descriptors under. */
  modelCatalogScopeKey: string;
  /**
   * The machine the chat runs on, when the scope names one (the Chats page
   * lists every machine's chats; a shared lane runs on its owner's);
   * otherwise the window's machine.
   */
  machineName?: string | null;
  /**
   * `personal` only: the machine the scope's files are on, by a name no other
   * machine has (`personalAttachmentBinding`). Null while the machine is not known.
   */
  attachmentBinding?: OpenProjectBinding | null;
  /** Identifying ref of the scope's machine so bare cloud computers (Scouts, projectless cloud chats) resolve their cloud instance id. */
  cloudMachine?: AdeCloudMachineRef | null;
  /**
   * A scout's home, as the pin of the runtime that runs its chat there: what
   * its cards act on (`ChatRuntimeScope.homePin`). Null while it is not connected.
   */
  home?: OpenProjectBinding | null;
  /** A scout's name: its cards say who asks. */
  scoutName?: string;
  /** Where an off-chat toast's "Open chat" button should navigate for a session in this scope. */
  openChatTarget?: (sessionId: string) => AppNavigationTarget | null;
  /**
   * Opens the settings page that signs a provider in on the scope's own
   * computer. The pane's sign-in card signs in on a pinned project's computer,
   * which a scope does not have, so a scope that names a page gets the strip.
   */
  openProviderSignIn?: (provider: string) => void;
  /** Opens where the scope's model is chosen: a scout's model is set in its settings, not in the composer. */
  openModelSettings?: () => void;
  /**
   * Proof its messages cite, read from the place the chat lives. Null while
   * that place can't answer; absent where a project runtime serves it.
   */
  proof?: ChatProofReader | null;
  /**
   * The scope's computer rests (a scout's DAEX Cloud home that is not
   * connected): no turn runs there, whatever the saved copy ended on, so the
   * pane shows no "Thinking", Stop or steer box, and a send waits in the
   * account's queue, as in any chat on a DAEX Cloud computer.
   */
  resting?: boolean;
  /** While resting: the account says it works or waits for the person, so the open turn in the saved copy still runs. */
  busy?: boolean;
};

/** Whether the scope's chats are on this computer: they stay when the account changes. `bound` is the window's machine. */
export function isThisComputersChatScope(scope: ChatPaneScope, bound: OpenProjectBinding | null): boolean {
  if (scope.home) return scope.home.kind === "local";
  if (scope.cloudMachine) return scope.cloudMachine.targetId === THIS_MACHINE_ID;
  return scope.kind === "personal" && bound?.kind !== "remote";
}

const AgentChatApiContext = createContext<AgentChatApi | null>(null);
const ChatPaneScopeContext = createContext<ChatPaneScope | null>(null);

export function AgentChatApiProvider({
  scope,
  children,
}: {
  scope: ChatPaneScope | null;
  children: React.ReactNode;
}) {
  return (
    <ChatPaneScopeContext.Provider value={scope}>
      <AgentChatApiContext.Provider value={scope?.agentChat ?? null}>
        {children}
      </AgentChatApiContext.Provider>
    </ChatPaneScopeContext.Provider>
  );
}

/** The chat API for the surrounding pane; the project API outside one. */
export function useAgentChatApi(): AgentChatApi {
  return useContext(AgentChatApiContext) ?? window.ade?.agentChat;
}

/** The surrounding pane's scope, or null for a project chat. */
export function useChatPaneScope(): ChatPaneScope | null {
  return useContext(ChatPaneScopeContext);
}

/**
 * The surrounding pane's own image reader, or null for a project chat (which
 * reads through its machine's runtime). A personal chat's images live in its
 * own store and workspace, which no project runtime, and not this window's
 * file reader, will open. Pass it to `readAttachmentImageDataUrl` as `reader`.
 */
export function useChatImageReader(): ((path: string) => Promise<{ dataUrl: string }>) | null {
  return useChatPaneScope()?.agentChat.getImageDataUrl ?? null;
}
