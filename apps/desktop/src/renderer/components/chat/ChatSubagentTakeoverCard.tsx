import type { CSSProperties } from "react";
import { HandGrabbing } from "@phosphor-icons/react";

import type { BotAvatarLook } from "../bots/avatar/BotAvatar";
import { ReportingParentIcon } from "./ChatReportingMenu";
import { PromptCardFact, PromptCardReceiptMark } from "./PromptCard";

/**
 * Above the composer on a subagent chat: this chat still reports to its
 * parent. Take over stops its reports; Keep reporting leaves the channel open.
 * Sending does not answer the prompt.
 *
 * The `PromptCard` shell, sky and buttons in one row, because the prompt box
 * stays usable under it. A narrow pane puts the buttons on their own row.
 */
export function ChatSubagentTakeoverCard({
  parentTitle,
  parentLook,
  onTakeOver,
  onKeepReporting,
  style,
}: {
  parentTitle: string | null;
  parentLook?: BotAvatarLook;
  onTakeOver: () => void;
  onKeepReporting: () => void;
  /** Outer spacing and width only (the caller lines it up with the composer). */
  style?: CSSProperties;
}) {
  const namedParent = parentTitle?.trim() || null;
  const detail = namedParent ? `Reports to "${namedParent}"` : "Reports to its parent chat";

  return (
    <div
      role="group"
      aria-label="Take over this chat?"
      data-testid="chat-subagent-takeover-banner"
      className="ade-pc ade-pc-inline"
      style={{ marginBottom: 8, ...style }}
    >
      <div className="ade-pc-bar">
        {parentLook ? (
          <ReportingParentIcon look={parentLook} />
        ) : (
          <PromptCardReceiptMark size={38}><HandGrabbing size={20} weight="fill" /></PromptCardReceiptMark>
        )}
        <div className="ade-pc-bar-words" role="status">
          <h3 className="ade-pc-question">Take over this chat?</h3>
          <PromptCardFact title={detail}>{detail}</PromptCardFact>
        </div>
        <div className="ade-pc-bar-actions">
          <button type="button" className="ade-pc-btn" data-kind="primary" onClick={onTakeOver}>Take over</button>
          <button type="button" className="ade-pc-btn" onClick={onKeepReporting}>Keep reporting</button>
        </div>
      </div>
    </div>
  );
}
