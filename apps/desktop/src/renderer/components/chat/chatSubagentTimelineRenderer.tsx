import type { ReactNode } from "react";
import type { OpenProjectBinding } from "../../../shared/types";
import {
  SUBAGENT_RUN_HEADER_MIN,
  SubagentCardGrid,
  SubagentResultCard,
  SubagentRunGroup,
  SubagentSpawnCard,
  SubagentStoppedGroupCard,
} from "./SubagentActivityCards";
import { resolveKnownSubagentProvider } from "./chatSubagentIdentity";
import { SubagentWorkflowRun, workflowRunParent } from "./SubagentWorkflowRunView";
import type {
  SubagentCardGridEvent,
  SubagentCardGridMember,
  SubagentResultCardRenderEvent,
  SubagentSpawnAnchorRenderEvent,
  SubagentStoppedGroupEvent,
} from "./chatTranscriptRows";

export type SpawnedChatProviderProps = {
  runtimePin?: OpenProjectBinding | null;
  sessionProvider?: string | null;
  resolveSpawnedChatProvider?: (sessionId: string) => string | null;
  resolveSpawnedChatTitle?: (sessionId: string) => string | null;
};

export type SubagentTimelineEvent =
  | SubagentSpawnAnchorRenderEvent
  | SubagentResultCardRenderEvent
  | SubagentCardGridEvent
  | SubagentStoppedGroupEvent;

export type SubagentTimelineRenderOptions = SpawnedChatProviderProps & {
  laneId?: string | null;
  chatInfoHostAvailable?: boolean;
  onOpenChatInfo?: (taskId: string) => void;
  onStopSubagent?: (taskId: string) => void;
};

function subagentCardProvider(
  explicitProvider: string | null | undefined,
  childSessionId: string | null | undefined,
  agentType: string | null | undefined,
  options?: SubagentTimelineRenderOptions,
): string | null {
  const declaredProvider = explicitProvider?.trim();
  if (declaredProvider) return declaredProvider;
  // A spawned chat runs on its own provider (which may be a custom provider or
  // on another machine); never misattribute the parent's `sessionProvider` to it.
  if (childSessionId) {
    return options?.resolveSpawnedChatProvider?.(childSessionId)?.trim()
      || resolveKnownSubagentProvider(agentType)
      || null;
  }
  return options?.sessionProvider ?? null;
}

function renderSubagentCard(
  event: SubagentSpawnAnchorRenderEvent | SubagentResultCardRenderEvent,
  options?: SubagentTimelineRenderOptions,
): ReactNode {
  const openTranscript = !event.childSessionId && options?.chatInfoHostAvailable
    ? () => options.onOpenChatInfo?.(event.agentKey)
    : undefined;
  const childLaneId = event.childMachineName ? null : options?.laneId ?? null;
  const spawnedChatTitle = event.childSessionId
    ? options?.resolveSpawnedChatTitle?.(event.childSessionId) ?? null
    : null;
  if (event.type === "subagent_spawn_anchor") {
    return (
      <SubagentSpawnCard
        event={event}
        laneId={childLaneId}
        provider={subagentCardProvider(event.provider, event.childSessionId, event.agentType, options)}
        spawnedChatTitle={spawnedChatTitle}
        onOpenTranscript={openTranscript}
        onStop={event.taskId && options?.onStopSubagent
          ? (taskId) => options.onStopSubagent?.(taskId)
          : undefined}
      />
    );
  }
  return (
    <SubagentResultCard
      event={event}
      laneId={childLaneId}
      provider={subagentCardProvider(event.provider, event.childSessionId, event.agentType, options)}
      spawnedChatTitle={spawnedChatTitle}
      onViewTranscript={openTranscript}
    />
  );
}

/** Render a lone card, a mixed grid, or a stopped group through one owner. */
export function renderSubagentTimelineRow(
  envelope: { key: string; timestamp: string; event: SubagentTimelineEvent },
  options?: SubagentTimelineRenderOptions,
): ReactNode {
  const { event } = envelope;
  if (event.type === "subagent_stopped_group") {
    return (
      <SubagentStoppedGroupCard
        event={event}
        laneId={options?.laneId ?? null}
        runtimePin={options?.runtimePin ?? null}
        onOpenTranscript={options?.chatInfoHostAvailable ? options.onOpenChatInfo : undefined}
      />
    );
  }
  const members: SubagentCardGridMember[] = event.type === "subagent_card_grid"
    ? event.members
    : [{ key: envelope.key, timestamp: envelope.timestamp, event }];
  const renderCard = (member: SubagentCardGridMember) => renderSubagentCard(member.event, options);
  // A workflow's own run draws as one group: its name, its phases, its agents.
  const workflowParent = workflowRunParent(members);
  if (workflowParent) {
    return <SubagentWorkflowRun parent={workflowParent} members={members} renderCard={renderCard} />;
  }
  // A long run gets the collapsible status tally above its cards. Shorter runs
  // keep just the cards.
  if (members.length < SUBAGENT_RUN_HEADER_MIN) {
    return (
      <SubagentCardGrid
        members={members}
        renderCard={renderCard}
      />
    );
  }
  return <SubagentRunGroup members={members} renderCard={renderCard} />;
}
