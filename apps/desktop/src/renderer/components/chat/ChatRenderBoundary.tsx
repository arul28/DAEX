import React from "react";
import { WarningCircle } from "@phosphor-icons/react";
import { captureError } from "../../../shared/sentry/capture";
import { logRendererDebugEvent } from "../../lib/debugLog";
import { isChunkLoadFailure } from "../../lib/staleChunkReload";
import { userMessageHasPastedPrompt } from "./userMessageBody";
import { ERROR_PRIMARY_BUTTON, ErrorSurfaceCard, ErrorSurfaceScreen, TechnicalDetailsFold } from "../app/errorSurfaceKit";
import type { ChatTranscriptGroupedEnvelope } from "./chatTranscriptRows";

/**
 * Containment for chat drawing errors. One old message whose markdown threw
 * used to take down the whole Work route, sidebar included, and since Work
 * reopens the last chat, every retry and every restart drew it again. Each
 * layer keeps a failure to the smallest thing that broke:
 *
 * - `markdown`: one markdown body shows its own text, unformatted.
 * - `row`: one transcript row shows its message text, or a one-line notice.
 * - `pane`: one chat pane shows a card; whatever surrounds the pane keeps working.
 */
type ChatRenderSurface = "markdown" | "row" | "pane";

/**
 * One Sentry event per surface and throw site per renderer: a long chat would
 * otherwise send one per row. Keyed by where it threw, not by its message, so
 * a second bug with the same message still reports.
 */
const reportedRenderFailures = new Set<string>();

function reportChatRenderFailure(surface: ChatRenderSurface, error: unknown, componentStack: string | null): void {
  const name = error instanceof Error ? error.name : typeof error;
  const throwSite = (error instanceof Error ? error.stack?.split("\n")[1]?.trim() : null) ?? componentStack?.trim().split("\n")[0] ?? "";
  const key = `${surface}\0${name}\0${throwSite}`;
  if (reportedRenderFailures.has(key)) return;
  reportedRenderFailures.add(key);
  // The message stays out of the fingerprint: fingerprints are not scrubbed,
  // and a V8 message can quote the text it failed on. Sentry groups by stack.
  captureError(error, {
    handled: true,
    tags: { boundary: `chat_${surface}` },
    fingerprint: ["chat-render", surface, "{{ default }}"],
    extra: { componentStack },
  });
  logRendererDebugEvent("renderer.chat_render_failure", { surface, name, componentStack });
}

type ChatRenderBoundaryProps = {
  surface: ChatRenderSurface;
  /** A new value (new text, another chat) draws the children again. */
  resetKey: unknown;
  /** Must not throw: an error in a fallback escapes its own boundary. */
  fallback: (error: unknown, retry: () => void) => React.ReactNode;
  children: React.ReactNode;
};

/** `failed` rather than `error != null`: a thrown value can be null. */
type ChatRenderBoundaryState = { error: unknown; failed: boolean };

class ChatRenderBoundary extends React.Component<ChatRenderBoundaryProps, ChatRenderBoundaryState> {
  state: ChatRenderBoundaryState = { error: null, failed: false };

  static getDerivedStateFromError(error: unknown): ChatRenderBoundaryState {
    return { error, failed: true };
  }

  componentDidCatch(error: unknown, info: React.ErrorInfo): void {
    // Rethrown in render below; the page boundary reports it.
    if (isChunkLoadFailure(error)) return;
    reportChatRenderFailure(this.props.surface, error, info.componentStack ?? null);
  }

  componentDidUpdate(prevProps: ChatRenderBoundaryProps): void {
    if (this.state.failed && !Object.is(prevProps.resetKey, this.props.resetKey)) {
      this.setState({ error: null, failed: false });
    }
  }

  private readonly retry = (): void => {
    this.setState({ error: null, failed: false });
  };

  render(): React.ReactNode {
    if (this.state.failed) {
      // A lazy chunk that failed to load (the web client after a deploy) is
      // not this message's fault, and a retry here reuses the failed import.
      // Hand it up to the page boundary, which reloads into the new build.
      if (isChunkLoadFailure(this.state.error)) throw this.state.error;
      return this.props.fallback(this.state.error, this.retry);
    }
    return this.props.children;
  }
}

/** Markdown that fails to draw shows the text it was written as. */
export function MarkdownRenderBoundary({ markdown, children }: { markdown: string; children: React.ReactNode }) {
  return (
    <ChatRenderBoundary
      surface="markdown"
      resetKey={markdown}
      fallback={() => <div className="whitespace-pre-wrap break-words" data-chat-render-fallback="markdown">{markdown}</div>}
    >
      {children}
    </ChatRenderBoundary>
  );
}

/**
 * What a row that cannot draw may show. A person's message shows what its
 * bubble shows: `displayText`, never a full prompt the chat hides
 * (`hideFullPrompt`: handoff briefs, side-chat role prompts; or a pasted prompt). Reasoning stays
 * folded, as it is when the row draws.
 */
function rowFallbackText(event: ChatTranscriptGroupedEnvelope["event"]): string | null {
  if (event.type === "user_message") {
    if (event.displayText?.trim()) return event.displayText;
    // A hidden brief or a pasted prompt stays folded, as the bubble keeps it.
    if (event.metadata?.hideFullPrompt === true || userMessageHasPastedPrompt(event)) return null;
    return event.text;
  }
  if (event.type === "reasoning") return null;
  return "text" in event && typeof event.text === "string" ? event.text : null;
}

/** A transcript row that throws while drawing shows its text, or a quiet notice. */
export function ChatRowRenderBoundary({ envelope, children }: { envelope: ChatTranscriptGroupedEnvelope; children: React.ReactNode }) {
  return (
    <ChatRenderBoundary
      surface="row"
      resetKey={envelope}
      fallback={() => {
        const text = rowFallbackText(envelope.event);
        return (
          <div
            data-chat-row-key={envelope.key}
            data-chat-render-fallback="row"
            className="w-full max-w-[var(--chat-content-width,52rem)] whitespace-pre-wrap break-words text-[length:calc(var(--chat-font-size)*13/14)] leading-[1.8] text-fg/80"
          >
            {text?.trim() ? text : <span className="text-muted-fg">This message couldn't be shown.</span>}
          </div>
        );
      }}
    >
      {children}
    </ChatRenderBoundary>
  );
}

/** A chat pane that throws while drawing shows a card in its place. */
export function ChatPaneRenderBoundary({ sessionId, children }: { sessionId: string | null; children: React.ReactNode }) {
  return (
    <ChatRenderBoundary
      surface="pane"
      resetKey={sessionId}
      fallback={(error, retry) => (
        <ErrorSurfaceScreen>
          <div data-chat-render-fallback="pane">
            <ErrorSurfaceCard
              icon={<WarningCircle size={14} weight="bold" aria-hidden="true" />}
              headline="This chat couldn't be shown"
              body="Its history is safe. Try again, or open another chat."
            >
              <div className="mt-5 flex flex-wrap items-center gap-2">
                <button type="button" className={ERROR_PRIMARY_BUTTON} onClick={retry}>
                  Try again
                </button>
              </div>
            </ErrorSurfaceCard>
            <TechnicalDetailsFold
              text={(error instanceof Error ? error.message : String(error)) || "No error message was recorded."}
              className="mt-4"
            />
          </div>
        </ErrorSurfaceScreen>
      )}
    >
      {children}
    </ChatRenderBoundary>
  );
}
