import type { CSSProperties } from "react";
import { motion } from "motion/react";
import { attachmentLabelName, labelAttachments, parseAttachmentTokens } from "../../../shared/attachmentLabels";
import type { AgentChatFileRef } from "../../../shared/types";
import { Button } from "../ui/Button";
import { cn } from "../ui/cn";
import { ChipText } from "./ChipText";
import { stripPendingAttachmentTokens } from "./composerPendingAttachmentChip";
import { CHAT_TRANSCRIPT_GLASS_CARD_CLASS, CHAT_USER_MESSAGE_CARD_STYLE } from "./chatTranscriptChrome";

/**
 * Shown while a prompt sent from Home reaches its chat: the prompt as the
 * chat's first message, where the transcript draws it. The draft page under it
 * (its widgets, and the composer that fills and sends) stays out of sight.
 */
export function HomeSendCover({
  text,
  attachments,
  appearance,
  onBackToHome,
}: {
  text: string;
  attachments: readonly AgentChatFileRef[];
  /** The chat's own type size and spacing: the cover sits outside the transcript that sets them. */
  appearance: CSSProperties;
  /** Set once the chat is slow to open: gives the prompt back to Home. */
  onBackToHome?: () => void;
}) {
  const shown = stripPendingAttachmentTokens(text);
  // Files the text names with a chip render inline; the rest go under it.
  // Images and files are numbered apart (`labelAttachments`).
  const named = new Set(parseAttachmentTokens(shown).map((token) => `${token.kind}:${token.ordinal}`));
  const labels = labelAttachments(attachments);
  const files = attachments.filter((_, index) => !named.has(`${labels[index]!.kind}:${labels[index]!.ordinal}`));
  return (
    <motion.div
      className="absolute inset-0 z-40 flex flex-col overflow-hidden"
      style={{ ...appearance, background: "var(--chat-canvas-bg)" }}
      // No fade in: the draft page under it must never show.
      initial={false}
      exit={{ opacity: 0 }}
      transition={{ duration: 0.18, ease: "easeOut" }}
      data-testid="home-send-cover"
      aria-busy="true"
    >
      <div className="px-[length:var(--chat-timeline-pad-x)] pt-[length:var(--chat-timeline-pad-top)]">
        <div className="mx-auto flex w-full min-w-0 max-w-[var(--chat-column,52rem)] flex-col items-end">
          <motion.div
            className="relative flex min-w-0 max-w-[82%] justify-end"
            style={{ transformOrigin: "bottom right" }}
            initial={{ opacity: 0, y: 14 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.26, ease: [0.22, 1, 0.36, 1] }}
          >
            <div
              className={cn(
                CHAT_TRANSCRIPT_GLASS_CARD_CLASS,
                "ade-chat-message-card-user relative min-w-0 max-w-full overflow-hidden px-[length:var(--chat-bubble-user-px)] py-[length:var(--chat-bubble-user-py)]",
              )}
              style={CHAT_USER_MESSAGE_CARD_STYLE}
            >
              {shown.trim() ? (
                <ChipText
                  className="whitespace-pre-wrap break-words text-[length:var(--chat-font-size)] leading-[1.7] text-white"
                  text={shown}
                  attachments={attachments}
                />
              ) : null}
              {files.length > 0 ? (
                <div className={cn("flex flex-wrap gap-1.5", shown.trim() && "mt-2")}>
                  {files.map((file, index) => (
                    <span
                      key={`${index}:${file.type === "image-url" ? file.url : file.path}`}
                      className="inline-flex max-w-[220px] items-center rounded-md bg-white/10 px-2 py-0.5 text-[11px] text-white/80"
                    >
                      <span className="truncate">{attachmentLabelName(file)}</span>
                    </span>
                  ))}
                </div>
              ) : null}
            </div>
          </motion.div>
          <motion.div
            className={cn("mt-4 flex items-center gap-3 self-start text-[12px]", onBackToHome ? "text-muted-fg" : "text-muted-fg/55")}
            role="status"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            transition={{ delay: 0.35, duration: 0.3 }}
          >
            {onBackToHome ? "Still opening your project…" : "Starting chat…"}
            {onBackToHome ? <Button size="sm" variant="outline" casing="sentence" onClick={onBackToHome}>Back to Home</Button> : null}
          </motion.div>
        </div>
      </div>
    </motion.div>
  );
}
