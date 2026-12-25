import { useState, type CSSProperties } from "react";
import { BRAND } from "../../../../shared/brand";
import { FOCUS_GRID_MAX_CHATS_OPTIONS } from "../../../state/appearanceStore";
import {
  CHAT_FONT_SIZE_MAX_PX,
  CHAT_FONT_SIZE_MIN_PX,
  useAppStore,
  useRootAppStore,
  type ChatChromeTint,
  type ChatShellGeometry,
  type ChatTranscriptDensity,
  type ChatUserBubbleFill,
  type CodeBlockCopyButtonPosition,
} from "../../../state/appStore";
import { setFastModeEnabled, useFastModeEnabled } from "../../../lib/fastModePolicy";
import { isMacPlatform, modifierChordLabel } from "../../../lib/platform";
import { showToast } from "../../app/toast/toastStore";
import { promptSearchShortcutLabel } from "../../chat/chatPromptHistory";
import { NewChatPageSettings } from "../../projectDashboard/NewChatPageSettings";
import { AccountSettingNotices } from "../AccountSettingNotices";
import {
  ChatAppearancePreview,
  PREVIEW_PROVIDER_KEYS,
  PREVIEW_PROVIDER_META,
  type PreviewProviderKey,
} from "../ChatAppearancePreview";
import {
  ModernRow,
  ModernRows,
  ModernSection,
  SettingsMore,
  SettingsMoreRow,
  SettingsSegmented,
  SettingsSelect,
  SettingsToggle,
  type SegmentedOption,
} from "../primitives";
import { onlineCopyPin, ProjectCopyScopeProvider, settingsCopyScope, useProjectCopyPage, type ProjectCopyPage } from "../ProjectCopyScope";
import { isStandaloneSettings } from "../settingsManifest";
import { ChatConfigProvider, ChatToggleRow, chatConfigOnThisClient, chatFlag, useChatConfig } from "./chatConfig";
import { ScheduledWorkLine } from "./ScheduledWorkLine";
import { SmartHelperLine } from "./SmartHelperLine";
import "./chatPage.css";

/**
 * Settings › Chat: a live thread that shows each look choice as you make it,
 * the few things people change about the prompt box, and the rest under More.
 */
export function ChatPage() {
  const copy = useProjectCopyPage(settingsCopyScope("chat"));
  const pin = onlineCopyPin(copy);
  const page = (
    <ChatConfigProvider
      pin={pin}
      unreachable={isStandaloneSettings() ? "Open a project to change this." : "Needs a computer with this project online."}
    >
      <ChatPageBody copy={copy} />
    </ChatConfigProvider>
  );
  return pin && copy.page ? <ProjectCopyScopeProvider page={copy.page}>{page}</ProjectCopyScopeProvider> : page;
}

const DENSITY: SegmentedOption<ChatTranscriptDensity>[] = [
  { value: "compact", label: "Compact" },
  { value: "comfortable", label: "Comfortable" },
  { value: "spacious", label: "Spacious" },
];
const CORNERS: SegmentedOption<ChatShellGeometry>[] = [
  { value: "sharp", label: "Sharp" },
  { value: "default", label: "Default" },
  { value: "soft", label: "Soft" },
];
const TINT: SegmentedOption<ChatChromeTint>[] = [
  { value: "colored", label: "Colored" },
  { value: "neutral", label: "No color" },
];
const BUBBLE: SegmentedOption<ChatUserBubbleFill>[] = [
  { value: "gradient", label: "Gradient" },
  { value: "solid", label: "Solid" },
];
const COPY_BUTTON: { value: CodeBlockCopyButtonPosition; label: string }[] = [
  { value: "top", label: "At the top" },
  { value: "bottom", label: "At the bottom" },
  { value: "auto", label: "Follows your scroll" },
];

function ChatPageBody({ copy }: { copy: ProjectCopyPage }) {
  const config = useChatConfig();
  const projectSettings = chatConfigOnThisClient();
  const [provider, setProvider] = useState<PreviewProviderKey>("claude");
  const theme = useAppStore((s) => s.theme);
  const fontSize = useAppStore((s) => s.chatFontSizePx);
  const setFontSize = useAppStore((s) => s.setChatFontSizePx);
  const density = useAppStore((s) => s.chatTranscriptDensity);
  const setDensity = useAppStore((s) => s.setChatTranscriptDensity);
  const corners = useAppStore((s) => s.chatShellGeometry);
  const setCorners = useAppStore((s) => s.setChatShellGeometry);
  const tint = useAppStore((s) => s.chatChromeTint);
  const setTint = useAppStore((s) => s.setChatChromeTint);
  const bubble = useAppStore((s) => s.chatUserBubbleFill);
  const setBubble = useAppStore((s) => s.setChatUserBubbleFill);
  const minimap = useAppStore((s) => s.chatUserMinimapEnabled);
  const setMinimap = useAppStore((s) => s.setChatUserMinimapEnabled);
  const [copyButton] = useCopyButton();

  return (
    <div className="ade-cs">
      <div className="ade-cs-layout">
        <div className="ade-cs-main ade-settings-stack">
          <AccountSettingNotices pin={config.pin} keys={["ai."]} onResolved={config.reload} />

          <ModernSection group="Look" title="How chats look">
            <ModernRows>
              <ModernRow
                anchor="chat-font-size"
                title="Text size"
                hint={`Chats only. The rest of ${BRAND.NAME} keeps its size.`}
                control={<TextSize value={fontSize} onChange={setFontSize} />}
              />
              <ModernRow
                anchor="transcript-density"
                title="Space between messages"
                control={<SettingsSegmented ariaLabel="Space between messages" value={density} options={DENSITY} onChange={setDensity} />}
              />
              <ModernRow
                anchor="chat-corners"
                title="Corners"
                control={<SettingsSegmented ariaLabel="Corners" value={corners} options={CORNERS} onChange={setCorners} />}
              />
              <ModernRow
                anchor="chat-tint"
                title="Color of each agent"
                control={<SettingsSegmented ariaLabel="Color of each agent" value={tint} options={TINT} onChange={setTint} />}
              />
              <ModernRow
                anchor="chat-bubble-fill"
                title="Your messages"
                control={<SettingsSegmented ariaLabel="Your messages" value={bubble} options={BUBBLE} onChange={setBubble} />}
              />
            </ModernRows>
          </ModernSection>

          {projectSettings ? (
            <ModernSection group="Prompt box" title="Prompt box and agents">
              <ModernRows>
                <SendWithRow />
                <SuggestRow />
                <SmartHelperLine />
                <ScheduledWorkLine copy={copy} />
              </ModernRows>
            </ModernSection>
          ) : null}

          <SettingsMore>
            <SettingsMoreRow
              title="Small helpers in a chat"
              value={`Copy button ${{ top: "at the top", bottom: "at the bottom", auto: "follows" }[copyButton]}, minimap ${minimap ? "on" : "off"}`}
              entryIds={["appearance.code-block-copy", "appearance.message-minimap"]}
            >
              <ModernRows>
                <CopyButtonRow />
                <ModernRow
                  anchor="user-message-minimap"
                  title="Message minimap"
                  hint="A tick on the left for each message you sent. Click one to go there."
                  control={<SettingsToggle label="Message minimap" checked={minimap} onChange={setMinimap} />}
                />
              </ModernRows>
            </SettingsMoreRow>
            <PromptBoxLine />
            <NewChatLine />
            <FastModeLine />
            {projectSettings ? <AgentsLine /> : null}
          </SettingsMore>
        </div>

        <aside className="ade-cs-aside" id="appearance-preview" data-settings-anchor="appearance-preview">
          <div className="ade-cs-aside-head">
            <span className="ade-more-title">Preview</span>
            <div className="kit-seg ade-cs-runtimes" role="radiogroup" aria-label="Agent in the preview">
              {PREVIEW_PROVIDER_KEYS.map((key) => {
                const { name, Logo } = PREVIEW_PROVIDER_META[key];
                return (
                  <button key={key} type="button" role="radio" aria-checked={key === provider} aria-label={name} title={name} onClick={() => setProvider(key)}>
                    <Logo size={13} />
                  </button>
                );
              })}
            </div>
          </div>
          <div className="ade-cs-preview">
            <ChatAppearancePreview
              theme={theme}
              provider={provider}
              chatFontSizePx={fontSize}
              transcriptDensity={density}
              chromeTint={tint}
              shellGeometry={corners}
              chatUserMinimapEnabled={minimap}
            />
          </div>
        </aside>
      </div>
    </div>
  );
}

function TextSize({ value, onChange }: { value: number; onChange: (next: number) => void }) {
  const fill = ((value - CHAT_FONT_SIZE_MIN_PX) / (CHAT_FONT_SIZE_MAX_PX - CHAT_FONT_SIZE_MIN_PX)) * 100;
  return (
    <div className="ade-cs-size">
      <span style={{ fontSize: 11 }} aria-hidden>A</span>
      <input
        type="range"
        min={CHAT_FONT_SIZE_MIN_PX}
        max={CHAT_FONT_SIZE_MAX_PX}
        step={1}
        value={value}
        onChange={(event) => onChange(Number(event.target.value))}
        aria-label="Chat text size"
        aria-valuetext={`${value} pixels`}
        className="ade-cs-range"
        style={{ "--ade-cs-fill": `${fill}%` } as CSSProperties}
      />
      <span style={{ fontSize: 17 }} aria-hidden>A</span>
      <span className="ade-cs-size-value">{value}</span>
    </div>
  );
}

function SendWithRow() {
  const config = useChatConfig();
  const enter = chatFlag(config.effective, "sendOnEnter", true);
  return (
    <ModernRow
      anchor="send-with-enter"
      title="Send with"
      hint={config.why ?? (enter ? "Shift+Enter adds a line." : "Enter adds a line.")}
      control={(
        <SettingsSegmented
          ariaLabel="Send with"
          value={enter ? "enter" : "chord"}
          options={[{ value: "enter", label: "Enter" }, { value: "chord", label: modifierChordLabel("Enter") }]}
          disabled={config.status !== "ready"}
          onChange={(next) => void config.save({ sendOnEnter: next === "enter" })}
        />
      )}
    />
  );
}

const SUGGEST = [
  { value: "none", label: "Off" },
  { value: "codex", label: "In Codex chats" },
  { value: "others", label: "In all other chats" },
  { value: "all", label: "In every chat" },
] as const;

/** Two settings, one question: Codex has its own switch, on by default; the rest share one, off by default. */
function SuggestRow() {
  const config = useChatConfig();
  const codex = chatFlag(config.effective, "codexPromptSuggestionsEnabled", true);
  const others = chatFlag(config.effective, "promptSuggestionsEnabled", false);
  return (
    <ModernRow
      anchor="prompt-suggestions-codex"
      title="Suggest my next message"
      hint={config.why ?? "In the empty prompt box. Tab fills it in. One small call for each finished turn."}
      control={(
        // Two links lead to this row, one for each setting.
        <span id="prompt-suggestions" data-settings-anchor="prompt-suggestions">
          <SettingsSelect
            ariaLabel="Suggest my next message"
            value={codex && others ? "all" : codex ? "codex" : others ? "others" : "none"}
            options={SUGGEST}
            disabled={config.status !== "ready"}
            onChange={(next) => void config.save({
              codexPromptSuggestionsEnabled: next === "codex" || next === "all",
              promptSuggestionsEnabled: next === "others" || next === "all",
            })}
          />
        </span>
      )}
    />
  );
}

function useCopyButton() {
  const value = useAppStore((s) => s.codeBlockCopyButtonPosition);
  const set = useAppStore((s) => s.setCodeBlockCopyButtonPosition);
  return [value, set] as const;
}

function CopyButtonRow() {
  const [value, setValue] = useCopyButton();
  return (
    <ModernRow
      anchor="code-block-copy-position"
      title="Copy button on code"
      control={<SettingsSelect ariaLabel="Copy button on code" value={value} options={COPY_BUTTON} onChange={setValue} />}
    />
  );
}

/** The drafts button, and copies of what you send. */
function PromptBoxLine() {
  const drafts = useRootAppStore((s) => s.draftsButtonEnabled);
  const setDrafts = useRootAppStore((s) => s.setDraftsButtonEnabled);
  const copies = useAppStore((s) => s.promptClipboardCopyEnabled);
  const setCopies = useAppStore((s) => s.setPromptClipboardCopyEnabled);
  const reminder = useAppStore((s) => s.launchPromptClipboardNoticeEnabled);
  const setReminder = useAppStore((s) => s.setLaunchPromptClipboardNoticeEnabled);
  return (
    <SettingsMoreRow
      title="Drafts and copies of your prompts"
      value={`Drafts button ${drafts ? "on" : "off"}, copies ${copies ? "on" : "off"}`}
      entryIds={["appearance.drafts", "appearance.launch-prompt", "appearance.prompt-history"]}
    >
      <ModernRows>
        <ModernRow
          anchor="drafts-button"
          title="Drafts button"
          hint={`The bookmark in the prompt box. ${modifierChordLabel("S")} saves a draft either way.`}
          control={<SettingsToggle label="Drafts button" checked={drafts} onChange={setDrafts} />}
        />
        <ModernRow
          anchor="chat-launch-clipboard"
          title="Copy each prompt I send"
          hint={`To the clipboard. You can also press ↑ in an empty prompt box, or ${promptSearchShortcutLabel(isMacPlatform())} to search your earlier prompts.`}
          control={<SettingsToggle label="Copy each prompt I send" checked={copies} onChange={setCopies} />}
        />
        <ModernRow
          anchor="prompt-history"
          title="Remind me about a copied prompt"
          hint={copies ? "A short note in the prompt box." : "Only when prompts are copied."}
          control={<SettingsToggle label="Remind me about a copied prompt" checked={copies && reminder} disabled={!copies} onChange={setReminder} />}
        />
      </ModernRows>
    </SettingsMoreRow>
  );
}

function NewChatLine() {
  const maxChats = useAppStore((s) => s.interfacePreferences.focusGridMaxChats);
  const setPreferences = useAppStore((s) => s.setInterfacePreferences);
  return (
    <SettingsMoreRow
      title="New chat page and Focus grid"
      value={maxChats == null ? "Automatic grid" : `Up to ${maxChats} chats on a page`}
      entryIds={["appearance.new-chat-page", "appearance.focus-grid-chats"]}
      sections
    >
      <ModernSection group="New chat page" anchor="new-chat-page" title="New chat page" hint="Where the prompt box goes, and widgets for this project.">
        <NewChatPageSettings />
      </ModernSection>
      <ModernSection group="Focus grid" anchor="focus-grid-chats" title="Focus grid">
        <ModernRows>
          <ModernRow
            title="Chats on one page"
            hint="Automatic fits as many as stay readable."
            control={(
              <SettingsSelect
                ariaLabel="Chats on one page of the Focus grid"
                value={maxChats == null ? "auto" : String(maxChats)}
                onChange={(next) => setPreferences({ focusGridMaxChats: next === "auto" ? null : Number(next) })}
                options={[
                  { value: "auto", label: "Automatic" },
                  ...FOCUS_GRID_MAX_CHATS_OPTIONS.map((count) => ({ value: String(count), label: `Up to ${count}` })),
                ]}
              />
            )}
          />
        </ModernRows>
      </ModernSection>
    </SettingsMoreRow>
  );
}

/** The account's permission for the paid faster tier. The locked Fast dialog links here (`fast-mode`). */
function FastModeLine() {
  const enabled = useFastModeEnabled();
  const change = (next: boolean) => {
    void setFastModeEnabled(next).then((ok) => {
      if (ok) return;
      showToast({
        tone: "error",
        title: "Couldn't change Fast mode",
        message: `${BRAND.NAME}'s background service isn't available on this computer. Try again in a moment.`,
      });
    });
  };
  return (
    <SettingsMoreRow title="Fast mode" value={enabled ? "Allowed" : "Not allowed"} entryIds={["chat.fast-mode"]}>
      <ModernRows>
        <ModernRow
          anchor="fast-mode"
          title="Allow Fast mode"
          hint="Costs about 2 times as much, Ultrafast up to 8 times. Each chat still starts at normal speed until you turn Fast on in it."
          control={<SettingsToggle label="Allow Fast mode" checked={enabled} onChange={change} />}
        />
      </ModernRows>
    </SettingsMoreRow>
  );
}

function AgentsLine() {
  const config = useChatConfig();
  const questions = chatFlag(config.effective, "autoAllowAskUser", true);
  return (
    <SettingsMoreRow
      title="What agents may use"
      value={config.status === "ready" ? (questions ? "Questions allowed" : "Questions need your yes") : null}
      entryIds={["chat.agent-questions", "chat.pi-extensions", "chat.claude-mods"]}
    >
      <ModernRows>
        <ChatToggleRow
          anchor="agent-questions"
          title="Let agents ask you questions"
          hint="In this project. Off, Claude and Codex need your approval before they show a question."
          configKey="autoAllowAskUser"
          defaultOn
        />
        <ChatToggleRow
          anchor="pi-extensions"
          title="Use your Pi extensions"
          hint="In this project's Pi chats with full access. Off, they use Pi's own tools only."
          configKey="piExtensionsEnabled"
          defaultOn
        />
        <ChatToggleRow
          anchor="claude-mods"
          title="Show what Claude mods draw"
          hint="On top of the prompt box. Early access in Claude Code, so it can change."
          configKey="claudePluginUiEnabled"
        />
      </ModernRows>
    </SettingsMoreRow>
  );
}
