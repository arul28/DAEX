/**
 * A message waiting in a chat's queue: plain data, shared by agentChatService
 * and the modules it hands queued messages to (crossMachineCarriedWork).
 */
import type {
  AgentChatContextAttachment,
  AgentChatEventMetadata,
  AgentChatExecutionMode,
  AgentChatFileRef,
  AgentChatInteractionMode,
} from "../../../shared/types";

/** An attachment located on this machine: the path it reads and the root that allowed it. */
export type ResolvedAgentChatFileRef = AgentChatFileRef & {
  _resolvedPath: string;
  _rootPath: string;
};

export type QueuedSteer = {
  steerId: string;
  uuid: string;
  text: string;
  displayText?: string;
  attachments: AgentChatFileRef[];
  contextAttachments: AgentChatContextAttachment[];
  resolvedAttachments: ResolvedAgentChatFileRef[];
  metadata?: AgentChatEventMetadata | null | undefined;
  reasoningEffort?: string | null;
  executionMode?: AgentChatExecutionMode | null;
  interactionMode?: AgentChatInteractionMode | null;
  /** `AgentChatSteerArgs.sentByUser`; Claude stamps a person's interrupt with it. */
  sentByUser?: boolean;
};
