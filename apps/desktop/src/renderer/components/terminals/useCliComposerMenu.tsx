import { reportCliPromptFailure } from "./cliPromptFailure";
import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import type { AgentChatSlashCommand, OpenProjectBinding, TerminalResumeProvider } from "../../../shared/types";
import { cliPathMention } from "../../../shared/cliPrompt";
import { isImeComposing } from "../../lib/imeComposition";
import {
  composerFileSearchQuery,
  composerTriggerSpansWholeDraft,
  detectComposerTrigger,
  replaceComposerTriggerSpan,
  type ComposerTrigger,
} from "../../../shared/composerTriggers";
import {
  ChatCommandMenu,
  handleCommandMenuKeyDown,
  type ChatCommandMenuHandle,
  type ChatCommandMenuItem,
  type ComposerPrSuggestion,
} from "../chat/ChatCommandMenu";
import { composerModelSuggestionsFor, initialModelMention } from "../chat/composerModelChip";
import { searchComposerPullRequests } from "../chat/composerPrSearch";
import { ensureRuntimeCatalogDescriptors } from "../shared/ModelPicker/modelCatalog";
import { fetchSharedRuntimeCatalog } from "../shared/ModelPicker/sharedCatalogFetch";
import { getSharedRuntimeCatalog } from "../shared/ModelPicker/runtimeCatalogCache";
import { rememberMentionSuggestionLabels } from "../chat/mentionChipLabels";
import { formatChatMentionToken, parsePersonMentionId } from "../../../shared/chatMentions";
import { formatModelMentionToken, type ComposerModelSuggestion } from "../../../shared/modelMentions";
import type { ChatMentionSuggestion } from "../../../shared/types/chatMentions";
import { deriveConfiguredModelIds } from "../../lib/modelOptions";
import { useModelRecents } from "../shared/ModelPicker/useModelRecents";
import { useAgentToolPrefetch } from "../../hooks/useAgentToolPrefetch";

type CommandMenuAnchor = { top: number; left: number; bottom: number };

const NO_MODELS: ComposerModelSuggestion[] = [];
function menuAnchor(element: HTMLElement | null): CommandMenuAnchor | null {
  if (!element) return null;
  const rect = element.getBoundingClientRect();
  return { top: rect.top, bottom: rect.bottom, left: rect.left + 16 };
}

/** The live prompt and the resume prompt use the same machine-scoped searches and insertion rules. */
export function useCliComposerMenu({
  sessionId, laneId, provider, pin, draft, setDraft, textareaRef,
}: {
  sessionId: string;
  laneId: string | null;
  provider: TerminalResumeProvider | null;
  pin: OpenProjectBinding | null;
  draft: string;
  setDraft: (next: string) => void;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
}) {
  const commandMenuRef = useRef<ChatCommandMenuHandle | null>(null);
  const [commandMenuTrigger, setCommandMenuTrigger] = useState<ComposerTrigger | null>(null);
  const [commandMenuAnchor, setCommandMenuAnchor] = useState<CommandMenuAnchor | null>(null);
  const [slashCommands, setSlashCommands] = useState<AgentChatSlashCommand[]>([]);
  const pinRef = useRef(pin);
  pinRef.current = pin;
  const pinKey = pin?.key ?? null;

  useEffect(() => {
    let cancelled = false;
    setSlashCommands([]);
    if (!provider || !laneId) return () => {
      cancelled = true;
    };
    const args = { laneId, provider };
    const currentPin = pinRef.current;
    if (!currentPin) {
      setSlashCommands([]);
      return undefined;
    }
    void window.ade.agentChat.slashCommands(args, currentPin)
      .then((commands) => {
        if (!cancelled) setSlashCommands(commands.filter((command) => command.source !== "local"));
      })
      .catch((error) => {
        if (cancelled) return;
        reportCliPromptFailure("commands", error);
        setSlashCommands([]);
      });
    return () => {
      cancelled = true;
    };
  }, [laneId, pinKey, provider]);

  const searchFiles = useCallback(async (query: string) => {
    const trimmed = composerFileSearchQuery(query).trim();
    if (!laneId || !trimmed) return [];
    const args = { workspaceId: laneId, query: trimmed, limit: 40, allowComposerPrefixFallback: true, includeDirectories: true };
    const currentPin = pinRef.current;
    if (!currentPin) return [];
    const hits = await window.ade.files.quickOpen(args, currentPin);
    return hits.map((hit) => ({ path: hit.path, ...(hit.isDirectory ? { isDirectory: true as const } : {}) }));
  }, [laneId]);

  // The chat's other @ kinds (chats, lanes, terminals, PRs, machines, MCP):
  // a token here, expanded into a facts block when the CLI is sent the text.
  const searchMentions = useCallback(async (query: string): Promise<ChatMentionSuggestion[]> => {
    const currentPin = pinRef.current;
    if (!currentPin) return [];
    try {
      const result = await window.ade.agentChat.listMentionSuggestions?.(
        { query: query.trim(), excludeSessionId: sessionId },
        currentPin,
      );
      const suggestions = result?.suggestions ?? [];
      rememberMentionSuggestionLabels(suggestions);
      return suggestions;
    } catch (error) {
      reportCliPromptFailure("mentions", error);
      return [];
    }
  }, [sessionId]);

  const searchPullRequests = useCallback(async (query: string): Promise<ComposerPrSuggestion[]> => {
    const currentPin = pinRef.current;
    return currentPin ? await searchComposerPullRequests(currentPin, query) : [];
  }, []);

  // Models the CLI's machine can start, read once per machine when an @ menu
  // first opens. Kept with the machine's key so another machine's list never shows.
  const [loadedModels, setLoadedModels] = useState<{ key: string; options: ComposerModelSuggestion[] } | null>(null);
  const modelsRequestedForRef = useRef<string | null>(null);
  const atMenuOpen = commandMenuTrigger?.type === "at";
  useEffect(() => {
    const currentPin = pinRef.current;
    if (!atMenuOpen || !currentPin || modelsRequestedForRef.current === currentPin.key) return;
    const key = currentPin.key;
    modelsRequestedForRef.current = key;
    let cancelled = false;
    let settled = false;
    // Like the chat composer: load the machine's runtime catalog first, so a
    // model's reasoning levels (and its default effort) are known.
    const catalogReady = getSharedRuntimeCatalog(key)
      ? Promise.resolve()
      : fetchSharedRuntimeCatalog({ scopeKey: key, mode: "cached", pin: currentPin }).then(() => undefined, () => undefined);
    void Promise.all([window.ade.ai.getStatus({}, currentPin), catalogReady])
      .then(([status]) => {
        settled = true;
        if (cancelled) return;
        ensureRuntimeCatalogDescriptors(key, true);
        setLoadedModels({ key, options: composerModelSuggestionsFor(deriveConfiguredModelIds(status ?? null), key) });
      })
      .catch((error) => {
        if (!cancelled) reportCliPromptFailure("models", error);
        settled = true;
        if (modelsRequestedForRef.current === key) modelsRequestedForRef.current = null;
      });
    return () => {
      cancelled = true;
      // A read cut off before it answered is asked again on the next open.
      if (!settled && modelsRequestedForRef.current === key) modelsRequestedForRef.current = null;
    };
  }, [atMenuOpen, pinKey]);
  const modelOptions = loadedModels && loadedModels.key === pinKey ? loadedModels.options : NO_MODELS;
  const { recents: modelRecents, recordUsage: recordModelRecent } = useModelRecents({ hydrate: false });
  // A mentioned model runs in a chat this agent starts: get its agent ready.
  const prefetchAgentTool = useAgentToolPrefetch(pin, sessionId, pin != null);

  const placeCaret = useCallback((caret: number) => {
    requestAnimationFrame(() => {
      const node = textareaRef.current;
      if (!node) return;
      node.focus({ preventScroll: true });
      try {
        node.setSelectionRange(caret, caret);
      } catch {
        // The node may have been detached.
      }
    });
  }, [textareaRef]);

  const updateDraft = useCallback((next: string, element: HTMLTextAreaElement | null) => {
    setDraft(next);
    const trigger = detectComposerTrigger(next, element?.selectionStart ?? next.length);
    if (trigger && (trigger.type === "slash" || trigger.type === "at")) {
      setCommandMenuTrigger(trigger);
      const anchor = menuAnchor(element);
      if (anchor) setCommandMenuAnchor(anchor);
      return;
    }
    setCommandMenuTrigger(null);
  }, [setDraft]);

  const handleMenuSelect = useCallback((item: ChatCommandMenuItem) => {
    if (!commandMenuTrigger) return;
    let insertion: string | null = null;
    if (item.type === "command") {
      const command = slashCommands.find((candidate) => candidate.name.replace(/^\//, "") === item.name);
      const argumentHint = command?.argumentHint && composerTriggerSpansWholeDraft(draft, commandMenuTrigger)
        ? ` ${command.argumentHint}`
        : "";
      insertion = `/${item.name}${argumentHint} `;
    } else if (item.type === "file") {
      insertion = `${cliPathMention(item.path)} `;
    } else if (item.type === "mention" && item.mention.kind === "person" && item.mention.person) {
      // A CLI gets the typed text with no expansion, so a person goes in as
      // something it can read: the GitHub login, or the name with its Linear id.
      const person = parsePersonMentionId(item.mention.id);
      insertion = item.mention.person.source === "github"
        ? `@${person?.key ?? item.mention.title} `
        : `${item.mention.title} (Linear user ${person?.key ?? item.mention.id}) `;
    } else if (item.type === "mention") {
      insertion = `${formatChatMentionToken(item.mention.kind, item.mention.id)} `;
    } else if (item.type === "pr") {
      insertion = `${item.pr.url} `;
    } else if (item.type === "model") {
      recordModelRecent(item.model.modelId);
      prefetchAgentTool(item.model.provider);
      insertion = `${formatModelMentionToken(initialModelMention(item.model))} `;
    }
    if (insertion == null) return;
    const next = replaceComposerTriggerSpan(draft, commandMenuTrigger, insertion);
    setDraft(next.text);
    setCommandMenuTrigger(null);
    placeCaret(next.caret);
  }, [commandMenuTrigger, draft, placeCaret, prefetchAgentTool, recordModelRecent, setDraft, slashCommands]);

  const closeMenu = useCallback(() => setCommandMenuTrigger(null), []);
  const handleMenuKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (!commandMenuTrigger) return false;
    if (handleCommandMenuKeyDown(event, commandMenuRef, closeMenu)) return true;
    if (event.key !== "Enter" || event.shiftKey || isImeComposing(event)) return false;
    // A second Enter sends a partial command as typed.
    event.preventDefault();
    closeMenu();
    return true;
  };
  const menu = (
    <ChatCommandMenu
      ref={commandMenuRef}
      trigger={commandMenuTrigger}
      slashCommands={slashCommands.map((command) => ({
        name: command.name.replace(/^\//, ""),
        description: command.description,
        argumentHint: command.argumentHint,
        source: command.source,
      }))}
      onFileSearch={laneId ? searchFiles : undefined}
      onMentionSearch={searchMentions}
      onPrSearch={searchPullRequests}
      modelOptions={modelOptions}
      recentModelIds={modelRecents}
      anchor={commandMenuAnchor}
      onSelect={handleMenuSelect}
      onClose={() => setCommandMenuTrigger(null)}
      onNoMatches={() => setCommandMenuTrigger(null)}
    />
  );
  return { menu, updateDraft, handleMenuKey, closeMenu, placeCaret };
}
