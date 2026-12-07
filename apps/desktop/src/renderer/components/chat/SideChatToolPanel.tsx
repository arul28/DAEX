import { ChatsCircle } from "@phosphor-icons/react";
import { useEffect, useState } from "react";
import type { OpenProjectBinding } from "../../../shared/types";
import { sideChatBehindLabel } from "../../../shared/sideChat";
import { BRAND } from "../../../shared/brand";
import { plainErrorText } from "../../lib/plainError";
import { WorkToolEmptyLine } from "../terminals/workToolChrome";
import { SIDE_CHAT_TOOL_COLOR, SIDE_CHAT_TOOL_UNAVAILABLE_REASON } from "../terminals/workTools";
import { Button } from "../ui/Button";
import { Banner } from "../ui/notice";
import { AgentChatPane } from "./AgentChatPane";
import {
  SideChatTranscriptContext,
  dismissSideChatChoice,
  endSideChatWithConfirm,
  rememberShownSideChat,
  requestSideChat,
  useSideChatChoice,
  useSideChatView,
  type SideChatChoice,
} from "./sideChatState";

/** The question a side chat was asked, as the person's own bubble. */
function HeldQuestion({ text }: { text: string }) {
  return (
    <div className="ml-auto max-w-[85%] whitespace-pre-wrap rounded-2xl bg-[color:color-mix(in_srgb,var(--color-fg)_8%,transparent)] px-3 py-2 text-[13px] text-fg/85">
      {text}
    </div>
  );
}

/**
 * The side chat is behind its main chat: continue it as it is, or end it and
 * fork the main chat again from its latest turn. The held question goes to
 * whichever the person picks.
 */
function SideChatChoiceCard({ mainSessionId, choice }: { mainSessionId: string; choice: SideChatChoice }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pick = (reuse: "continue" | "fresh") => {
    setBusy(true);
    setError(null);
    void requestSideChat({
      mainSessionId,
      prompt: choice.prompt,
      runtimePin: choice.runtimePin,
      reuse,
      shownSideSessionId: choice.sideSessionId,
    }).catch((pickError: unknown) => {
      setError(plainErrorText(pickError, `${BRAND.NAME} couldn't open the side chat.`));
      setBusy(false);
    });
  };
  const behind = sideChatBehindLabel(choice.turnsBehind) ?? "behind";
  return (
    <div data-testid="side-chat-choice" className="flex h-full min-h-0 flex-col justify-end gap-3 px-4 pb-4">
      {choice.prompt ? <HeldQuestion text={choice.prompt} /> : null}
      <div className="rounded-xl border border-border/60 bg-fg/[0.02] px-3.5 py-3 font-sans">
        <div className="text-[12.5px] text-fg/85">This side chat is {behind} the main chat.</div>
        <div className="mt-0.5 text-[11.5px] text-fg/50">
          Start fresh to give it the latest turns. That ends the old side chat.
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Button variant="primary" size="sm" casing="sentence" disabled={busy} onClick={() => pick("fresh")}>
            Start fresh from latest
          </Button>
          <Button variant="outline" size="sm" casing="sentence" disabled={busy} onClick={() => pick("continue")}>
            Continue
          </Button>
          <Button
            variant="ghost"
            size="sm"
            casing="sentence"
            disabled={busy}
            className="ml-auto"
            title={choice.prompt ? "Drop the question and show the side chat as it is" : "Show the side chat as it is"}
            onClick={() => dismissSideChatChoice(mainSessionId)}
          >
            Cancel
          </Button>
        </div>
        {error ? (
          <div className="mt-2">
            <Banner layout="inline" model={{ id: "side-chat-choice-failed", tone: "error", title: "Couldn't open the side chat", detail: error }} />
          </div>
        ) : null}
      </div>
    </div>
  );
}

/**
 * The Side chat tool: the read-only side chat of the chat the pane serves.
 *
 * The side chat is an ordinary chat session on the main chat's machine, so the
 * pane is the same `AgentChatPane` locked to it, with the permission controls
 * locked (a side chat stays read-only) and the model picker offering only the
 * main chat's provider. Its transcript starts blank: the forked history lives
 * only on the provider. Closing the tab only hides it; End deletes it.
 */
export function SideChatToolPanel({
  mainSessionId,
  rowSideChatSessionId,
  laneId,
  runtimePin,
}: {
  mainSessionId: string | null;
  /** The main chat's row value; this window's newer answer wins (`sideChatState`). */
  rowSideChatSessionId: string | null;
  laneId: string | null;
  runtimePin: OpenProjectBinding | null;
}) {
  const view = useSideChatView(mainSessionId, rowSideChatSessionId);
  const choice = useSideChatChoice(mainSessionId);
  const shownSideSessionId = view.kind === "open" ? view.sideSessionId : null;
  useEffect(() => {
    if (mainSessionId && shownSideSessionId) rememberShownSideChat(mainSessionId, shownSideSessionId);
  }, [mainSessionId, shownSideSessionId]);
  if (view.kind === "none" || !mainSessionId) return <WorkToolEmptyLine title={SIDE_CHAT_TOOL_UNAVAILABLE_REASON} />;
  const pendingChoice = choice && choice.sideSessionId === shownSideSessionId ? choice : null;
  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col" data-work-tool="side-chat">
      <div className="flex shrink-0 items-center gap-2 px-3 pb-1.5 pt-2 font-sans text-[11px] text-fg/55">
        <ChatsCircle size={13} weight="bold" className="shrink-0" style={{ color: SIDE_CHAT_TOOL_COLOR }} />
        <span className="shrink-0 whitespace-nowrap font-medium text-fg/80">Side chat</span>
        <span className="shrink-0 whitespace-nowrap rounded-full border border-border/60 px-1.5 py-px text-[10px] text-fg/55">read-only</span>
        <span className="min-w-0 flex-1 truncate" title="Knows this conversation. Ask it to send something to the main chat.">
          Knows this conversation. Ask it to send something to the main chat.
        </span>
        {view.kind === "open" ? (
          <button
            type="button"
            data-testid="side-chat-end"
            className="shrink-0 rounded px-1.5 py-0.5 text-[11px] text-fg/45 outline-none transition-colors hover:bg-fg/[0.05] hover:text-fg/80 focus-visible:bg-fg/[0.06]"
            title="End the side chat for good"
            onClick={() => void endSideChatWithConfirm({ mainSessionId, runtimePin })}
          >
            End
          </button>
        ) : null}
      </div>
      <div className="min-h-0 flex-1">
        {pendingChoice ? (
          <SideChatChoiceCard mainSessionId={mainSessionId} choice={pendingChoice} />
        ) : view.kind === "open" ? (
          <SideChatTranscriptContext.Provider value>
            <AgentChatPane
              key={view.sideSessionId}
              laneId={laneId}
              runtimePin={runtimePin ?? undefined}
              lockSessionId={view.sideSessionId}
              hideSessionTabs
              hideSurfaceHeader
              hideLaneToolDrawers
              permissionModeLocked
              presentation={{
                mode: "standard",
                title: "Side chat",
                messagePlaceholder: "Ask a quick question…",
              }}
            />
          </SideChatTranscriptContext.Provider>
        ) : (
          <div className="flex h-full min-h-0 flex-col justify-end gap-2 px-4 pb-4">
            {view.prompt ? <HeldQuestion text={view.prompt} /> : null}
            {view.error ? (
              <Banner layout="inline" model={{ id: "side-chat-start-failed", tone: "error", title: "Couldn't open the side chat", detail: view.error }} />
            ) : (
              <div className="text-[12px] text-fg/50">Starting the side chat…</div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
