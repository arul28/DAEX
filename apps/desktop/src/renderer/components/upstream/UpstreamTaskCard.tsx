import type { CSSProperties, KeyboardEvent, SyntheticEvent } from "react";
import { useNavigate } from "react-router-dom";
import type { CloudUpstreamProject } from "../../../../../account-directory/src/cloud/contract";
import { upstreamIssueRoute } from "../../../shared/upstreamRoutes";
import { relativeWhen } from "../../lib/format";
import { lanePrStateColor } from "../../lib/lanePrBadge";
import { openExternalUrl } from "../../lib/openExternal";
import { WorkCardLines } from "../activity/ActivityCard";
import { activityRowStatus } from "../activity/activityPresentation";
import { GitHubIssueStateIcon } from "../lanes/githubBrand";
import { ProviderLogo } from "../shared/ProviderLogos";
import { PrBadge, WORK_BADGE_CLASS } from "../terminals/LanePrBadge";
import { SessionStatusLabel } from "../terminals/SessionStatusLabel";
import { cn } from "../ui/cn";
import { PaneTooltip } from "../ui/PaneTooltip";
import { UpstreamProjectAvatar, UpstreamTitle } from "./upstreamParts";
import { UPSTREAM_TASK_STATE_TEXT, upstreamTaskChatMoves, upstreamTaskNote, type UpstreamTaskView } from "./upstreamTaskState";

/**
 * One of the person's tasks beside its chat, drawn as Work draws a chat: the
 * project, its issue and its pull request, then the title. The card opens the
 * chat; the two numbers open what they name.
 */
export function UpstreamTaskCard({ view, project, issueOpen, current, onOpen }: {
  view: UpstreamTaskView;
  project: CloudUpstreamProject | null;
  /** Upstream still shows its issue. */
  issueOpen: boolean;
  /** Its chat is in front. */
  current: boolean;
  onOpen: () => void;
}) {
  const navigate = useNavigate();
  const { task, chat, state } = view;
  const { pull } = task;
  const status = chat && upstreamTaskChatMoves(view) ? activityRowStatus(chat) : null;
  const openIssue = () => (issueOpen ? navigate(upstreamIssueRoute(task)) : openExternalUrl(task.url));
  return (
    <div
      role="listitem"
      data-selected={current || undefined}
      className={cn("activity-card relative rounded-lg", `activity-tone-${state === "not_started" ? "red" : status?.tone ?? "neutral"}`)}
      // The mark on the card in front has the colour of its state.
      style={status || !pull ? undefined : { "--tone-color": lanePrStateColor(pull.state) } as CSSProperties}
    >
      <button type="button" aria-current={current || undefined} aria-label={`Open the chat: ${task.title}`} className="up-task-open" onClick={onOpen} />
      <WorkCardLines
        className="up-task-lines"
        place={
          <span className="activity-card-lane inline-flex min-w-0 flex-1 items-center gap-1.5 text-[12px] font-semibold">
            {project ? <UpstreamProjectAvatar project={project} size={16} /> : null}
            <span className="min-w-0 truncate">{project?.name ?? task.repo}</span>
            <PaneTooltip label={issueOpen ? "Show the issue" : "Show the issue on GitHub"} side="bottom" className="shrink-0">
              <span role="link" tabIndex={0} className={WORK_BADGE_CLASS} aria-label={`Issue #${task.number}`} onClick={openIssue} onKeyDown={(event) => onEnter(event, openIssue)}>
                <GitHubIssueStateIcon state={issueOpen || state !== "merged" ? "open" : "closed"} size={11} />
                <span className="tabular-nums">#{task.number}</span>
              </span>
            </PaneTooltip>
          </span>
        }
        status={
          <>
            {status && chat
              ? <SessionStatusLabel presentation={status} elapsedSince={chat.statusSince ?? chat.occurredAt} timestampLabel={relativeWhen(chat.updatedAt)} compact={false} />
              : pull ? null : <span className="shrink-0 text-[11px] font-medium text-(color:--tone-color)">{UPSTREAM_TASK_STATE_TEXT[state]}</span>}
            {pull ? (
              <PrBadge
                pr={{ state: pull.state, githubPrNumber: pull.number }}
                bare={status != null}
                tooltip={`Open pull request #${pull.number} on GitHub`}
                onOpen={() => openExternalUrl(pull.url)}
              />
            ) : null}
          </>
        }
        title={<span className="line-clamp-2 min-w-0 flex-1 text-[13px] font-medium leading-[1.35] text-fg"><UpstreamTitle>{task.title}</UpstreamTitle></span>}
        marks={chat ? <ProviderLogo family={chat.provider || "agent"} size={16} className="shrink-0 opacity-75" /> : null}
        note={upstreamTaskNote(view)}
      />
    </div>
  );
}

function onEnter(event: KeyboardEvent, open: (event: SyntheticEvent) => void) {
  if (event.key !== "Enter") return;
  event.preventDefault();
  open(event);
}
