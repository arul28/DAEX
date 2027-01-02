import { reportCliPromptFailure } from "./cliPromptFailure";
import { useCallback, useEffect, useMemo, useRef, useState, type ClipboardEvent, type KeyboardEvent, type RefObject } from "react";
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
import { composerModelSuggestionsFor, initialModelMention, modelMentionPreview, type ComposerModelSuggestion } from "../chat/composerModelChip";
import { isBoundMentionConnection } from "../../../shared/mentionConnection";
import { DAEX_CLOUD_WHERE_KEY } from "../../../shared/whereScope";
import { useLaunchConnections } from "../../hooks/useLaunchConnections";
import { useCrossMachineModelAvailability } from "../../hooks/useCrossMachineModelAvailability";
import { useAccountScope } from "../../state/accountScopedStorage";
import { useThisMachineKeyRead } from "../../state/accountProjectListStore";
import { useRemoteTargetMachineKey, useRemoteTargetState } from "../../state/projectMachines";
import { isAdeCloudComputer } from "../../state/adeCloudLaneIndex";
import { isWebClientMode } from "../../lib/webClientMode";
import { ACCOUNT_MACHINE_TARGET_PREFIX } from "../app/projectTabGrouping";
import { familiesFromStatus, familiesWithoutRuntime } from "../shared/ModelPicker/useProviderAuthStatus";
import { searchComposerPullRequests } from "../chat/composerPrSearch";
import { ensureRuntimeCatalogDescriptors } from "../shared/ModelPicker/modelCatalog";
import { fetchSharedRuntimeCatalog } from "../shared/ModelPicker/sharedCatalogFetch";
import { getSharedRuntimeCatalog } from "../shared/ModelPicker/runtimeCatalogCache";
import { rememberMentionSuggestionLabels } from "../chat/mentionChipLabels";
import { formatChatMentionToken, parsePersonMentionId } from "../../../shared/chatMentions";
import { formatModelMentionToken } from "../../../shared/modelMentions";
import type { ChatMentionSuggestion } from "../../../shared/types/chatMentions";
import { deriveConfiguredModelIds } from "../../lib/modelOptions";
import { useModelRecents } from "../shared/ModelPicker/useModelRecents";
import { useAgentToolPrefetch } from "../../hooks/useAgentToolPrefetch";
import { useStreamerMode } from "../../lib/streamerMode";

type CommandMenuAnchor = { top: number; left: number; bottom: number };

const NO_MODELS: ComposerModelSuggestion[] = [];
type MachineModels = {
  key: string;
  ids: string[];
  auth: ReturnType<typeof familiesFromStatus>;
  missing: ReturnType<typeof familiesWithoutRuntime>;
};

/** A native textarea cannot host a non-editable chip. Map its visible offsets
 * to the original draft, treating an edit inside a model as an edit of the
 * whole chip. In particular, identical labels never identify the payer. */
function draftOffset(preview: ReturnType<typeof modelMentionPreview>, offset: number, end = false): number {
  let delta = 0;
  for (const span of preview.spans) {
    if (offset <= span.from) break;
    if (offset < span.to) return end ? span.end : span.start;
    delta = span.end - span.to;
  }
  return offset + delta;
}

function editModelPreview(draft: string, preview: ReturnType<typeof modelMentionPreview>, next: string, caret: number) {
  if (!preview.spans.length) return { text: next, caret };
  if (next === preview.text) return { text: draft, caret: draftOffset(preview, caret) };
  // Limit the common prefix to the caret, so backspacing the first of
  // two identical chips never deletes the second one instead.
  let start = 0;
  while (start < caret && preview.text[start] === next[start]) start++;
  let oldEnd = preview.text.length;
  let newEnd = next.length;
  while (oldEnd > start && newEnd > caret && preview.text[oldEnd - 1] === next[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }
  const from = draftOffset(preview, start);
  const to = draftOffset(preview, oldEnd, true);
  const inserted = next.slice(start, newEnd);
  // A textarea caret next to a bracket is outside the chip. Keep typed
  // words out of the opaque model ID and its effort/permission query.
  const before = /^\S/.test(inserted) && preview.spans.some(span => span.to === start) ? " " : "";
  const after = /\S$/.test(inserted) && preview.spans.some(span => span.from === oldEnd) ? " " : "";
  const text = draft.slice(0, from) + before + inserted + after + draft.slice(to);
  return { text, caret: from + before.length + caret - start };
}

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
  const [loadedModels, setLoadedModels] = useState<MachineModels | null>(null);
  const [loadingModels, setLoadingModels] = useState(false);
  const modelsRequestedForRef = useRef<string | null>(null);
  const atMenuOpen = commandMenuTrigger?.type === "at";
  const needsModels = atMenuOpen || draft.includes("@model:pick.");
  const owner = useAccountScope();
  const targetId = needsModels && pin?.kind === "remote" ? pin.targetId : null;
  const local = useThisMachineKeyRead(Boolean(owner && needsModels && pin?.kind === "local" && !isWebClientMode()));
  const remoteKey = useRemoteTargetMachineKey(targetId);
  const remoteState = useRemoteTargetState(targetId);
  const cloud = Boolean(targetId && isAdeCloudComputer({ targetId, machineKey: remoteKey }));
  const machineKey = cloud ? DAEX_CLOUD_WHERE_KEY
    : targetId?.startsWith(ACCOUNT_MACHINE_TARGET_PREFIX) ? targetId.slice(ACCOUNT_MACHINE_TARGET_PREFIX.length)
    : targetId ? remoteKey : pin?.kind === "local" && !isWebClientMode() ? local.machineKey : null;
  // A mention requests a new chat, even from a CLI. No Cloud subscription
  // or native Cloud key can be authorized from this text field.
  const { picker, reading, refresh } = useLaunchConnections({
    enabled: Boolean(owner && needsModels && pin), pin, machineKey, mode: "chat", active: null,
    readsMachine: cloud ? remoteState === "online" : remoteState !== "offline",
  });
  const crossMachine = useCrossMachineModelAvailability({
    enabled: Boolean(owner && needsModels),
    currentMachineKey: machineKey,
    localProviderLoginsPin: pin,
    canReadLocalProviderLogins: !cloud && ((pin?.kind === "local" && !isWebClientMode()) || remoteState === "online"),
  });
  const modelScope = JSON.stringify([owner, pinKey, machineKey]);
  useEffect(() => {
    const currentPin = pinRef.current;
    if (!needsModels || !currentPin || remoteState === "offline" || (owner && !machineKey)
      || modelsRequestedForRef.current === modelScope) return;
    const key = currentPin.key;
    modelsRequestedForRef.current = modelScope;
    setLoadingModels(true);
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
        setLoadedModels({ key: modelScope, ids: deriveConfiguredModelIds(status),
          auth: familiesFromStatus(status), missing: familiesWithoutRuntime(status) });
      })
      .catch((error) => {
        if (!cancelled) reportCliPromptFailure("models", error);
        settled = true;
        if (!cancelled && modelsRequestedForRef.current === modelScope) modelsRequestedForRef.current = null;
      })
      .finally(() => {
        if (!cancelled) setLoadingModels(false);
      });
    return () => {
      cancelled = true;
      setLoadingModels(false);
      // A read cut off before it answered is asked again on the next open.
      if (!settled && modelsRequestedForRef.current === modelScope) modelsRequestedForRef.current = null;
    };
  }, [machineKey, modelScope, needsModels, owner, remoteState]);
  const modelOptions = useMemo(() => {
    if (!needsModels || !pinKey || loadedModels?.key !== modelScope || (owner && !picker)) return NO_MODELS;
    return composerModelSuggestionsFor(loadedModels.ids, pinKey, false, picker, loadedModels.auth, loadedModels.missing, crossMachine);
  }, [crossMachine, loadedModels, modelScope, needsModels, owner, picker, pinKey]);
  const privateMode = useStreamerMode();
  const choices = useMemo(() => new Map(modelOptions.map(row => [row.modelId, row])), [modelOptions]);
  const preview = useMemo(() => modelMentionPreview(draft, choices, privateMode), [draft, choices, privateMode]);
  const previewRef = useRef(preview);
  previewRef.current = preview;
  const { recents: modelRecents, recordUsage: recordModelRecent } = useModelRecents({ hydrate: false });
  // A mentioned model runs in a chat this agent starts: get its agent ready.
  const prefetchAgentTool = useAgentToolPrefetch(pin, sessionId, pin != null);

  const placeCaret = useCallback((caret: number) => {
    requestAnimationFrame(() => {
      const node = textareaRef.current;
      if (!node) return;
      node.focus({ preventScroll: true });
      try {
        let position = caret;
        for (const { end, to } of previewRef.current.spans) {
          if (caret < end) break;
          position = caret - end + to;
        }
        node.setSelectionRange(position, position);
      } catch {
        // The node may have been detached.
      }
    });
  }, [textareaRef]);

  const updateDraft = useCallback((next: string, element: HTMLTextAreaElement | null) => {
    const edit = editModelPreview(draft, preview, next, element?.selectionStart ?? next.length);
    setDraft(edit.text);
    if (modelMentionPreview(edit.text, choices, privateMode).text !== next) placeCaret(edit.caret);
    const trigger = detectComposerTrigger(edit.text, edit.caret);
    if (trigger && (trigger.type === "slash" || (trigger.type === "at" && !trigger.query.startsWith("model:pick.")))) {
      setCommandMenuTrigger(trigger);
      const anchor = menuAnchor(element);
      if (anchor) setCommandMenuAnchor(anchor);
      return;
    }
    setCommandMenuTrigger(null);
  }, [choices, draft, placeCaret, preview, privateMode, setDraft]);

  const copySelection = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const { selectionStart, selectionEnd } = event.currentTarget;
    if (selectionStart === selectionEnd || !preview.spans.some(span => selectionStart < span.to && selectionEnd > span.from)) return;
    const start = draftOffset(preview, selectionStart);
    const end = draftOffset(preview, selectionEnd, true);
    event.clipboardData.setData("text/plain", draft.slice(start, end));
    event.preventDefault();
    if (event.type === "cut") {
      setDraft(draft.slice(0, start) + draft.slice(end));
      setCommandMenuTrigger(null);
      placeCaret(start);
    }
  };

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
      if (isBoundMentionConnection(item.model.modelId)) {
        if (!choices.has(item.model.modelId)) return;
      } else {
        recordModelRecent(item.model.searchModelId ?? item.model.modelId);
      }
      prefetchAgentTool(item.model.provider);
      insertion = `${formatModelMentionToken(initialModelMention(item.model))} `;
    }
    if (insertion == null) return;
    const next = replaceComposerTriggerSpan(draft, commandMenuTrigger, insertion);
    setDraft(next.text);
    setCommandMenuTrigger(null);
    placeCaret(next.caret);
  }, [choices, commandMenuTrigger, draft, placeCaret, prefetchAgentTool, recordModelRecent, setDraft, slashCommands]);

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
      modelsLoading={reading || loadingModels || picker?.loading}
      retryConnections={picker?.error ? refresh : undefined}
      machineRead={picker?.machineRead}
      supportsConnectionRoutes={picker?.supportsConnectionRoutes}
      recentModelIds={modelRecents}
      anchor={commandMenuAnchor}
      onSelect={handleMenuSelect}
      onClose={() => setCommandMenuTrigger(null)}
      onNoMatches={() => setCommandMenuTrigger(null)}
    />
  );
  const modelInput = { value: preview.text, onCopy: copySelection, onCut: copySelection };
  return { menu, modelInput, updateDraft, handleMenuKey, closeMenu, placeCaret };
}
