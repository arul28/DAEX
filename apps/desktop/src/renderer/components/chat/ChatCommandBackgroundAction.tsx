import React, { createContext, useContext, useEffect, useState } from "react";
import {
  COMMAND_BACKGROUND_REVEAL_MS,
  isBackgroundableCommandTool,
  providerSupportsCommandBackgrounding,
} from "../../../shared/chatStopModes";
import { useAgentChatApi, useChatPaneScope } from "./agentChatApi";
import { chatApiPin, withChatPin } from "./chatMachinePin";
import { useChatRuntimeScope } from "./ChatRuntimeScope";
import type { ChatWorkLogEntry } from "./chatTranscriptRows";

/** The transcript's chat, for rows that can act on it. Null outside a chat transcript. */
const CommandBackgroundingContext = createContext<{ sessionId: string } | null>(null);

/** Lets the transcript's tool rows offer "Run in background" when the chat's provider can do it. */
export function ChatCommandBackgroundingProvider({
  sessionId,
  provider,
  children,
}: {
  sessionId: string | null | undefined;
  provider: string | null | undefined;
  children: React.ReactNode;
}) {
  const value = React.useMemo(
    () => (sessionId && providerSupportsCommandBackgrounding(provider) ? { sessionId } : null),
    [provider, sessionId],
  );
  return <CommandBackgroundingContext.Provider value={value}>{children}</CommandBackgroundingContext.Provider>;
}

function isBackgroundableEntry(entry: ChatWorkLogEntry): boolean {
  if (entry.entryKind !== "tool" || entry.status !== "running" || !entry.itemId) return false;
  // A subagent's command is not the chat's foreground call; only the main thread's can move.
  if (entry.parentItemId) return false;
  if (!isBackgroundableCommandTool(entry.toolName)) return false;
  // A call Claude already started in the background returns at once.
  const args = entry.args && typeof entry.args === "object" ? entry.args as Record<string, unknown> : null;
  return args?.run_in_background !== true;
}

/**
 * The newest running command the action can move, for a surface that shows the
 * turn's calls folded (the live "working" line): the folded rows are not drawn,
 * so the action is offered there instead.
 */
export function latestBackgroundableEntry(entries: readonly ChatWorkLogEntry[]): ChatWorkLogEntry | null {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    if (isBackgroundableEntry(entries[index]!)) return entries[index]!;
  }
  return null;
}

/**
 * "Run in background" on a running Claude command row (`chat.backgroundCommand`).
 * Shown after the command has run for a moment, so quick ones never flash it.
 * Once moved, the call returns and the row settles on its own; the command
 * shows as background work until it exits.
 */
export function ChatCommandBackgroundAction({ entry }: { entry: ChatWorkLogEntry }) {
  const scope = useContext(CommandBackgroundingContext);
  const api = useAgentChatApi();
  const pin = useChatRuntimeScope().pin;
  // A personal or shared pane's adapter is bound to its machine and takes its own pin.
  const paneScope = useChatPaneScope();
  const bound = paneScope !== null;
  // A lane-share guest's view cannot act on the owner's chat (its API refuses).
  const eligible = scope !== null
    && paneScope?.kind !== "lane_share_guest"
    && isBackgroundableEntry(entry)
    && typeof api?.backgroundCommand === "function";
  const [revealed, setRevealed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);

  useEffect(() => {
    if (!eligible) return;
    const timer = setTimeout(() => setRevealed(true), COMMAND_BACKGROUND_REVEAL_MS);
    return () => clearTimeout(timer);
  }, [eligible]);

  if (!eligible || !revealed) return null;
  const onClick = async (event: React.MouseEvent) => {
    event.stopPropagation();
    if (busy) return;
    setBusy(true);
    setRefusal(null);
    try {
      const result = await withChatPin(chatApiPin(pin, bound), (chatPin) =>
        api.backgroundCommand({ sessionId: scope.sessionId, itemId: entry.itemId! }, chatPin));
      if (!result.moved) setRefusal(result.reason ?? "The command could not be moved to the background.");
    } catch (error) {
      setRefusal(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };
  return (
    <span className="flex shrink-0 items-center gap-1.5 pr-1.5">
      {refusal ? (
        <span className="max-w-[16rem] truncate font-sans text-[length:calc(var(--chat-font-size)*10/14)] text-amber-300/70" title={refusal}>
          {refusal}
        </span>
      ) : null}
      <button
        type="button"
        disabled={busy}
        onClick={onClick}
        title="Move this command to background work. Claude carries on and is told when it exits."
        className="rounded-[6px] border border-accent/20 px-2 py-0.5 font-mono text-[length:calc(var(--chat-font-size)*10/14)] font-semibold text-accent/85 transition-colors hover:border-accent/40 hover:text-accent"
        data-testid="run-command-in-background"
      >
        {busy ? "Moving…" : "Run in background"}
      </button>
    </span>
  );
}
