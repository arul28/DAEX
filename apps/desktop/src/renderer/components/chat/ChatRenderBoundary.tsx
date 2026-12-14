import React from "react";
import { WarningCircle } from "@phosphor-icons/react";
import { captureError } from "../../../shared/sentry/capture";
import { logRendererDebugEvent } from "../../lib/debugLog";
import { ERROR_PRIMARY_BUTTON, ErrorSurfaceCard, TechnicalDetailsFold } from "../app/errorSurfaceKit";

/**
 * Containment for chat drawing errors (#3376). One old message whose markdown
 * threw used to take down the whole Work route, sidebar included, and since
 * Work reopens the last chat, every retry and every restart drew it again.
 * Each layer here keeps a failure to the smallest thing that broke:
 *
 * - `markdown`: one markdown body shows its own text, unformatted.
 * - `row`: one transcript row shows its message text, or a one-line notice.
 * - `pane`: one chat pane shows a card; the session list beside it still works.
 */
export type ChatRenderSurface = "markdown" | "row" | "pane";

/** One Sentry event per surface and message per renderer: a long chat would otherwise send one per row. */
const reportedRenderFailures = new Set<string>();

function reportChatRenderFailure(surface: ChatRenderSurface, error: unknown, componentStack: string | null): void {
  const message = error instanceof Error ? error.message : String(error);
  const key = `${surface}\0${message}`;
  if (reportedRenderFailures.has(key)) return;
  reportedRenderFailures.add(key);
  captureError(error, {
    handled: true,
    tags: { boundary: `chat_${surface}` },
    fingerprint: ["chat-render", surface, message],
    extra: { componentStack },
  });
  logRendererDebugEvent("renderer.chat_render_failure", {
    surface,
    message,
    componentStack,
  });
}

type ChatRenderBoundaryProps = {
  surface: ChatRenderSurface;
  /** A new value (new text, another chat) draws the children again. */
  resetKey: unknown;
  fallback: (error: unknown, retry: () => void) => React.ReactNode;
  children: React.ReactNode;
};

type ChatRenderBoundaryState = { error: unknown; failed: boolean };

export class ChatRenderBoundary extends React.Component<ChatRenderBoundaryProps, ChatRenderBoundaryState> {
  state: ChatRenderBoundaryState = { error: null, failed: false };

  static getDerivedStateFromError(error: unknown): ChatRenderBoundaryState {
    return { error, failed: true };
  }

  componentDidCatch(error: unknown, info: React.ErrorInfo): void {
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
    if (this.state.failed) return this.props.fallback(this.state.error, this.retry);
    return this.props.children;
  }
}

/** Markdown that failed to draw, as the text it was written as. */
export function PlainMarkdownFallback({ markdown }: { markdown: string }) {
  return <div className="whitespace-pre-wrap break-words" data-chat-render-fallback="markdown">{markdown}</div>;
}

/** A transcript row that failed to draw: its text when it has one, or a quiet notice. */
export function ChatRowRenderFallback({ text, rowKey }: { text: string | null; rowKey: string }) {
  return (
    <div
      data-chat-row-key={rowKey}
      data-chat-render-fallback="row"
      className="w-full max-w-[var(--chat-content-width,52rem)] whitespace-pre-wrap break-words text-[length:calc(var(--chat-font-size)*13/14)] leading-[1.8] text-fg/80"
    >
      {text?.trim() ? text : <span className="text-muted-fg">This message couldn't be shown.</span>}
    </div>
  );
}

/** The text a chat event carries, for a row that cannot draw its usual way. */
export function chatEventPlainText(event: unknown): string | null {
  if (!event || typeof event !== "object") return null;
  const record = event as Record<string, unknown>;
  for (const field of ["text", "content", "message", "summary"] as const) {
    const value = record[field];
    if (typeof value === "string" && value.trim()) return value;
  }
  return null;
}

/** A chat pane that failed to draw. The session list and the rest of Work stay usable. */
export function ChatPaneRenderFallback({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  const message = error instanceof Error ? error.message : String(error);
  return (
    <div className="h-full w-full overflow-y-auto text-fg" data-chat-render-fallback="pane">
      <div className="flex min-h-full items-center justify-center p-8">
        <div className="w-full max-w-[520px]">
          <ErrorSurfaceCard
            icon={<WarningCircle size={14} weight="bold" aria-hidden="true" />}
            headline="This chat couldn't be drawn"
            body="Its history is safe. Pick another chat from the list, or try this one again."
          >
            <div className="mt-5 flex flex-wrap items-center gap-2">
              <button type="button" className={ERROR_PRIMARY_BUTTON} onClick={onRetry}>
                Try again
              </button>
            </div>
          </ErrorSurfaceCard>
          <TechnicalDetailsFold text={message || "No error message was recorded."} className="mt-4" />
        </div>
      </div>
    </div>
  );
}
