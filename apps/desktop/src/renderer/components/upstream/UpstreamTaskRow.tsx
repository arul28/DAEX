import { useNavigate } from "react-router-dom";
import { activityBoardColumn } from "../../../shared/attention/activityBoardColumn";
import { ActivityColumnMark } from "../activity/ActivityColumnMark";
import { ACTIVITY_COLUMN_PRESENTATION } from "../activity/activityPresentation";
import { PrStateGlyph } from "../terminals/LanePrBadge";
import { IssueTitleText } from "../issues/issueViewerParts";
import { UPSTREAM_TASK_STATE_TEXT, upstreamTaskChatMoves, upstreamTaskNote, upstreamTaskRoute, type UpstreamTaskView } from "./upstreamTaskState";

/** One of the person's tasks in a card of the start page. A click opens its chat. */
export function UpstreamTaskRow({ view, project }: { view: UpstreamTaskView; project: string }) {
  const navigate = useNavigate();
  const { task, chat, state } = view;
  const failed = state === "failed" || state === "not_started";
  const column = chat && upstreamTaskChatMoves(view) ? activityBoardColumn(chat) : failed ? "needs_you" : state === "resting" ? "waiting" : null;
  const said = upstreamTaskNote(view);
  const tone = failed ? "red" : column ? ACTIVITY_COLUMN_PRESENTATION[column].tone : "neutral";
  return (
    <button
      type="button"
      role="listitem"
      className="kit-row ade-welcome-item up-item up-active"
      title={`Open the chat: ${task.title}`}
      onClick={() => navigate(upstreamTaskRoute(view))}
    >
      <span className={`ade-welcome-item-glyph activity-tone-${tone}`}>
        {task.pull && !column ? <PrStateGlyph state={task.pull.state} color={`var(--pr-${task.pull.state})`} size={14} /> : <ActivityColumnMark column={column ?? "working"} failed={failed} size={13} />}
      </span>
      <span className="ade-welcome-item-text">
        <span className="ade-welcome-item-title"><IssueTitleText>{task.title}</IssueTitleText></span>
        <span className="ade-welcome-item-sub">{project}</span>
        {said ? <span className="up-said">{said}</span> : null}
      </span>
      <span className={`ade-welcome-item-state activity-tone-${tone}`}>{UPSTREAM_TASK_STATE_TEXT[state]}</span>
    </button>
  );
}
