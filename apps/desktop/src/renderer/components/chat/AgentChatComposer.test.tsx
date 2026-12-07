/* @vitest-environment jsdom */

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { cleanup, fireEvent, render, screen, waitFor, type RenderResult } from "@testing-library/react";

import { useState, type ComponentProps, type ReactNode } from "react";

import type {
  OpenProjectBinding,
} from "../../../shared/types";

import {
  AgentChatComposer,
  CURSOR_CLOUD_MODEL_BLOCKED_MESSAGE,
  CURSOR_CLOUD_MODELS_NOT_LOADED_MESSAGE,
  CURSOR_CLOUD_SEND_EMPTY_CONTENT_MESSAGE,
  resolveCloudSendBlock,
} from "./AgentChatComposer";

import { useAppStore } from "../../state/appStore";

import { ChatRuntimeScopeProvider } from "./ChatRuntimeScope";

vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: (options: { count: number; estimateSize: () => number; getItemKey?: (index: number) => string | number }) => {
    const size = options.estimateSize();
    return {
      getTotalSize: () => options.count * size,
      getVirtualItems: () => Array.from({ length: options.count }, (_, index) => ({
        index,
        key: options.getItemKey?.(index) ?? index,
        start: index * size,
        size,
      })),
      measure: vi.fn(),
      measureElement: vi.fn(),
      scrollToIndex: vi.fn(),
    };
  },
}));

function installMatchMediaMock(): void {
  if (typeof window.matchMedia === "function") return;
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
}

vi.mock("@emoji-mart/data", () => ({
  default: { categories: [], emojis: {}, aliases: {}, sheet: { cols: 0, rows: 0 } },
}));

vi.mock("@emoji-mart/data/sets/15/native.json", () => ({
  default: { categories: [], emojis: {}, aliases: {}, sheet: { cols: 0, rows: 0 } },
}));

vi.mock("@lobehub/icons", () => {
  const brand = () => {
    const Component = () => null;
    Object.assign(Component, {
      Avatar: () => null,
      Color: () => null,
      Combine: () => null,
      Text: () => null,
      colorPrimary: "#888",
      title: "stub",
    });
    return Component;
  };
  return {
    Anthropic: brand(),
    Claude: brand(),
    Codex: brand(),
    Cursor: brand(),
    Gemini: brand(),
    GithubCopilot: brand(),
    Google: brand(),
    Grok: brand(),
    Groq: brand(),
    OpenAI: brand(),
    OpenCode: brand(),
    OpenRouter: brand(),
    Qwen: brand(),
    XAI: brand(),
    Kimi: brand(),
    Moonshot: brand(),
    Ollama: brand(),
    LmStudio: brand(),
    Vercel: brand(),
    Mistral: brand(),
    DeepSeek: brand(),
    Meta: brand(),
  };
});

// The Linear issue picker loads its detail pane (and its "Attach issue"
// button) with React.lazy. The first dynamic import of that module transforms
// it, which took 0.9-1.5 s on a loaded machine: longer than a `findBy` waits.
// Load it once here, so a test waits only for the render it checks.
beforeAll(async () => {
  await import("../app/LinearIssueDetailPane");
});

beforeEach(() => {
  installMatchMediaMock();
  // The tab's copy: project-wide reads (Linear, secrets) go to its machine.
  useAppStore.setState({ projectBinding: CHAT_BINDING });
});

afterEach(() => {
  cleanup();
  useAppStore.setState({ draftsButtonEnabled: true, projectBinding: null });
  delete (window as any).ade;
});

/** The chat's machine: the composer's drafts and attachments go there. */

const CHAT_BINDING: OpenProjectBinding = { kind: "local", key: "local:/repo", rootPath: "/repo", displayName: "repo" };

/** The chat subtree's scope, as `AgentChatPane` provides it. */

function ChatScope({ children }: { children: ReactNode }) {
  return (
    <ChatRuntimeScopeProvider pin={CHAT_BINDING} binding={CHAT_BINDING} laneId={null} sessionId={null}>
      {children}
    </ChatRuntimeScopeProvider>
  );
}

function buildComposerProps(overrides: Partial<ComponentProps<typeof AgentChatComposer>> = {}) {
  const props: ComponentProps<typeof AgentChatComposer> = {
    composerMachineBinding: CHAT_BINDING,
    modelId: "openai/gpt-5.4",
    availableModelIds: ["openai/gpt-5.4"],
    reasoningEffort: null,
    draft: "Need a steer message",
    attachments: [],
    pendingInput: null,
    turnActive: true,
    sendOnEnter: true,
    busy: false,
    sessionProvider: "codex",
    interactionMode: "default",
    claudePermissionMode: "default",
    codexApprovalPolicy: "on-request",
    codexSandbox: "workspace-write",
    codexConfigSource: "flags",
    opencodePermissionMode: "edit",
    executionMode: "focused",
    onModelChange: vi.fn(),
    onReasoningEffortChange: vi.fn(),
    onDraftChange: vi.fn(),
    onClearDraft: vi.fn(),
    onSubmit: vi.fn(),
    onInterrupt: vi.fn(),
    onApproval: vi.fn(),
    onAddAttachment: vi.fn(),
    onRemoveAttachment: vi.fn(),
    onSearchAttachments: vi.fn().mockResolvedValue([]),
    onExecutionModeChange: vi.fn(),
    onInteractionModeChange: vi.fn(),
    onClaudePermissionModeChange: vi.fn(),
    onCodexPresetChange: vi.fn(),
    onCodexApprovalPolicyChange: vi.fn(),
    onCodexSandboxChange: vi.fn(),
    onCodexConfigSourceChange: vi.fn(),
    onOpenCodePermissionModeChange: vi.fn(),
    onComputerUsePolicyChange: vi.fn(),
    ...overrides,
  };

  return props;
}

function renderComposer(overrides: Partial<ComponentProps<typeof AgentChatComposer>> = {}) {
  const props = buildComposerProps(overrides);

  const view = render(<AgentChatComposer {...props} />, { wrapper: ChatScope });
  return Object.assign(view, props) as RenderResult & ComponentProps<typeof AgentChatComposer>;
}

/**
 * A composer whose draft is actually stateful.
 *
 * The question card's answer field IS the composer's editor, so its text lives
 * in `draft`. A `vi.fn()` `onDraftChange` swallows it and every answer reads as
 * empty; these tests need the round trip.
 */

function renderControlledComposer(overrides: Partial<ComponentProps<typeof AgentChatComposer>> = {}) {
  const props = buildComposerProps(overrides);

  function Harness() {
    const [draft, setDraft] = useState(props.draft);
    return (
      <AgentChatComposer
        {...props}
        draft={draft}
        onDraftChange={(text) => {
          props.onDraftChange(text);
          setDraft(text);
        }}
      />
    );
  }

  const view = render(<Harness />, { wrapper: ChatScope });
  return Object.assign(view, props) as RenderResult & ComponentProps<typeof AgentChatComposer>;
}

/** The composer's contentEditable editor, in its question-card home. */

function installDraftsBridge(drafts: Record<string, unknown>) {
  const previousAde = (window as any).ade ?? {};
  (window as any).ade = {
    ...previousAde,
    agentChat: {
      ...(previousAde.agentChat ?? {}),
      drafts,
    },
  };
}

/**
 * Issue context lives in the composer's overflow control, which renders as a
 * plain button when it holds a single entry and as a menu when it holds more.
 * Tests care about reaching it, not about which form it took.
 */

describe("AgentChatComposer", () => {
  it("clear draft only triggers the draft-clear action during an active turn", () => {
    const props = renderComposer();

    fireEvent.click(screen.getByRole("button", { name: "Clear" }));

    expect(props.onClearDraft).toHaveBeenCalledTimes(1);
    expect(props.onInterrupt).not.toHaveBeenCalled();
  });

  it("stashes the current prompt with Cmd+S even when its appearance button is hidden", async () => {
    useAppStore.setState({ draftsButtonEnabled: false });
    const created = {
      id: "stash-1",
      text: "Need a steer message",
      provider: "codex",
      modelId: "openai/gpt-5.4",
      createdAt: "2026-07-28T12:00:00.000Z",
    };
    const create = vi.fn().mockResolvedValue(created);
    installDraftsBridge({
      list: vi.fn().mockResolvedValue([]),
      create,
      delete: vi.fn().mockResolvedValue(true),
    });
    const props = renderComposer();

    expect(screen.queryByRole("button", { name: "Save draft" })).toBeNull();
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "s", metaKey: true });

    await waitFor(() => expect(create).toHaveBeenCalledWith({
      text: "Need a steer message",
      provider: "codex",
      modelId: "openai/gpt-5.4",
    }, CHAT_BINDING));
    expect(props.onDraftChange).toHaveBeenCalledWith("");
  });

  it("threads the effective composer binding through the complete image stash operation", async () => {
    const composerMachineBinding: OpenProjectBinding = {
      kind: "remote" as const,
      key: "remote:source-machine:source-project",
      targetId: "source-machine",
      runtimeName: "Source Mac",
      projectId: "source-project",
      rootPath: "/remote/source-project",
      displayName: "Source project",
    };
    const sourceAttachment = {
      path: "/remote/source-project/design.png",
      type: "image" as const,
    };
    const storedAttachment = {
      path: "/bound-project/.ade/attachments/design.png",
      type: "image" as const,
    };
    const getImageDataUrl = vi.fn().mockResolvedValue({
      dataUrl: "data:image/png;base64,cHJldmlldw==",
    });
    const saveTempAttachment = vi.fn().mockResolvedValue({
      path: storedAttachment.path,
    });
    const createDraft = vi.fn().mockResolvedValue({
      id: "stash-image",
      text: "Need a steer message",
      provider: "codex",
      modelId: "openai/gpt-5.4",
      attachments: [storedAttachment],
      createdAt: "2026-07-28T12:00:00.000Z",
    });
    (window as any).ade = {
      agentChat: {
        drafts: {
          list: vi.fn().mockResolvedValue([]),
          create: createDraft,
          delete: vi.fn().mockResolvedValue(true),
        },
        getImageDataUrl,
        saveTempAttachment,
      },
    };

    renderComposer({
      attachments: [sourceAttachment],
      composerMachineBinding,
    });
    fireEvent.click(screen.getByRole("button", { name: "Save draft" }));

    await waitFor(() => expect(getImageDataUrl).toHaveBeenCalledWith(
      sourceAttachment.path,
      composerMachineBinding,
    ));
    await waitFor(() => expect(createDraft).toHaveBeenCalledWith({
      text: "Need a steer message",
      provider: "codex",
      modelId: "openai/gpt-5.4",
      attachments: [storedAttachment],
    }, composerMachineBinding));
    expect(getImageDataUrl.mock.calls).toContainEqual([
      sourceAttachment.path,
      composerMachineBinding,
    ]);
    expect(saveTempAttachment.mock.calls).toEqual([[
      {
        data: "cHJldmlldw==",
        filename: "design.png",
      },
      composerMachineBinding,
    ]]);
  });

  it("auto-stashes an unsent draft before selecting the latest prompt", async () => {
    const create = vi.fn().mockResolvedValue({
      id: "stash-auto-1",
      text: "unfinished draft",
      provider: "codex",
      modelId: "openai/gpt-5.4",
      createdAt: "2026-08-10T12:00:00.000Z",
    });
    installDraftsBridge({
      list: vi.fn().mockResolvedValue([]),
      create,
      delete: vi.fn().mockResolvedValue(true),
    });
    const onDraftChange = vi.fn();
    const props = buildComposerProps({
      draft: "unfinished draft",
      onDraftChange,
      promptHistory: [{ text: "Latest prompt", eventKey: "prompt-1" }],
      turnActive: false,
    });
    render(<AgentChatComposer {...props} />, { wrapper: ChatScope });
    const textbox = screen.getByRole("textbox") as HTMLTextAreaElement;

    textbox.focus();
    textbox.setSelectionRange(textbox.value.length, textbox.value.length);
    fireEvent.keyDown(textbox, { key: "ArrowUp" });

    await waitFor(() => expect(create).toHaveBeenCalledWith({
      text: "unfinished draft",
      provider: "codex",
      modelId: "openai/gpt-5.4",
    }, CHAT_BINDING));
    expect(onDraftChange).toHaveBeenCalledWith("Latest prompt");
  });

  it("consumes an auto-stash that finishes after history navigation is interrupted", async () => {
    let resolveCreate: ((entry: {
      id: string;
      text: string;
      provider: string;
      modelId: string;
      createdAt: string;
    }) => void) | undefined;
    const create = vi.fn().mockImplementation(() => new Promise((resolve) => {
      resolveCreate = resolve;
    }));
    const remove = vi.fn().mockResolvedValue(true);
    installDraftsBridge({
      list: vi.fn().mockResolvedValue([]),
      create,
      delete: remove,
    });
    const props = buildComposerProps({
      draft: "unfinished draft",
      promptHistory: [{ text: "Latest prompt", eventKey: "prompt-1" }],
      turnActive: false,
    });
    const view = render(<AgentChatComposer {...props} />, { wrapper: ChatScope });
    const textbox = screen.getByRole("textbox") as HTMLTextAreaElement;

    textbox.focus();
    textbox.setSelectionRange(textbox.value.length, textbox.value.length);
    fireEvent.keyDown(textbox, { key: "ArrowUp" });
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));

    view.rerender(<AgentChatComposer {...props} draft="newer draft" />);
    resolveCreate?.({
      id: "stash-auto-interrupted-1",
      text: "unfinished draft",
      provider: "codex",
      modelId: "openai/gpt-5.4",
      createdAt: "2026-08-10T12:00:00.000Z",
    });

    await waitFor(() => expect(remove).toHaveBeenCalledWith(
      { id: "stash-auto-interrupted-1" },
      CHAT_BINDING,
    ));
  });

  it("consumes an auto-stash that finishes after the composer unmounts", async () => {
    let resolveCreate: ((entry: {
      id: string;
      text: string;
      provider: string;
      modelId: string;
      createdAt: string;
    }) => void) | undefined;
    const create = vi.fn().mockImplementation(() => new Promise((resolve) => {
      resolveCreate = resolve;
    }));
    const remove = vi.fn().mockResolvedValue(true);
    installDraftsBridge({
      list: vi.fn().mockResolvedValue([]),
      create,
      delete: remove,
    });
    const props = buildComposerProps({
      draft: "unfinished draft",
      promptHistory: [{ text: "Latest prompt", eventKey: "prompt-1" }],
      turnActive: false,
    });
    const view = render(<AgentChatComposer {...props} />, { wrapper: ChatScope });
    const textbox = screen.getByRole("textbox") as HTMLTextAreaElement;

    textbox.focus();
    textbox.setSelectionRange(textbox.value.length, textbox.value.length);
    fireEvent.keyDown(textbox, { key: "ArrowUp" });
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));

    view.unmount();
    resolveCreate?.({
      id: "stash-auto-unmounted-1",
      text: "unfinished draft",
      provider: "codex",
      modelId: "openai/gpt-5.4",
      createdAt: "2026-08-10T12:00:00.000Z",
    });

    await waitFor(() => expect(remove).toHaveBeenCalledWith(
      { id: "stash-auto-unmounted-1" },
      CHAT_BINDING,
    ));
  });

  it("consumes the auto-stash when history restores the original draft", async () => {
    const create = vi.fn().mockResolvedValue({
      id: "stash-auto-restore-1",
      text: "unfinished draft",
      provider: "codex",
      modelId: "openai/gpt-5.4",
      createdAt: "2026-08-10T12:00:00.000Z",
    });
    const remove = vi.fn().mockResolvedValue(true);
    installDraftsBridge({
      list: vi.fn().mockResolvedValue([]),
      create,
      delete: remove,
    });
    const props = buildComposerProps({
      draft: "unfinished draft",
      promptHistory: [{ text: "Latest prompt", eventKey: "prompt-1" }],
      turnActive: false,
    });
    const view = render(<AgentChatComposer {...props} />, { wrapper: ChatScope });
    const textbox = screen.getByRole("textbox") as HTMLTextAreaElement;

    textbox.focus();
    textbox.setSelectionRange(textbox.value.length, textbox.value.length);
    fireEvent.keyDown(textbox, { key: "ArrowUp" });
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));

    view.rerender(<AgentChatComposer {...props} draft="Latest prompt" />);
    textbox.setSelectionRange(textbox.value.length, textbox.value.length);
    fireEvent.keyDown(textbox, { key: "ArrowDown" });

    await waitFor(() => expect(remove).toHaveBeenCalledWith(
      { id: "stash-auto-restore-1" },
      CHAT_BINDING,
    ));
  });

  it("Add secret saves the value to the project and puts only its name in the draft", async () => {
    const set = vi.fn(async () => ({ name: "STRIPE_KEY" }));
    const list = vi.fn(async () => ({ secrets: [] }));
    (window as any).ade = { ...(window as any).ade, projectSecrets: { set, list } };
    const view = renderControlledComposer({ turnActive: false, draft: "Wire up billing." });

    fireEvent.click(screen.getByRole("button", { name: "More composer controls" }));
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: /Add secret/ }));
    fireEvent.change(screen.getByTestId("add-project-secret-name"), { target: { value: "STRIPE_KEY" } });
    fireEvent.change(screen.getByTestId("project-secret-value"), { target: { value: "sk_live_not_for_chat" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(set).toHaveBeenCalledWith({ name: "STRIPE_KEY", value: "sk_live_not_for_chat" }, CHAT_BINDING));
    await waitFor(() => expect(view.onDraftChange).toHaveBeenCalled());
    const draft = (view.onDraftChange as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0] as string;
    expect(draft.startsWith("Wire up billing.")).toBe(true);
    expect(draft).toContain("STRIPE_KEY");
    expect(draft).not.toContain("sk_live_not_for_chat");
  });

  const ANSWER_QUESTION = {
    requestId: "req-answer",
    itemId: "item-answer",
    source: "claude" as const,
    kind: "question" as const,
    title: "Input needed",
    description: "Which file should I start from?",
    questions: [{
      id: "answer",
      header: "Question 1",
      question: "Which file should I start from?",
      allowsFreeform: true,
      options: [
        { label: "The composer", value: "composer" },
        { label: "The card", value: "card" },
      ],
    }],
    allowsFreeform: true,
    blocking: true,
    canProceedWithoutAnswer: false,
    turnId: null,
  };

  it("keeps a secret answer a masked single-line input", () => {
    renderComposer({
      draft: "",
      pendingInput: {
        ...ANSWER_QUESTION,
        requestId: "req-secret",
        itemId: "item-secret",
        questions: [{
          id: "token",
          header: "Question 1",
          question: "Paste your API token",
          allowsFreeform: true,
          isSecret: true,
        }],
      },
    });

    const field = screen.getByTestId("ask-question-note-token") as HTMLInputElement;
    expect(field.tagName).toBe("INPUT");
    expect(field.type).toBe("password");
    expect(document.querySelector('[data-composer-answer-editor="true"]')).toBeNull();
    // Nothing to attach to a password prompt, and no rich editor to attach into.
    expect(screen.queryByTestId("ask-question-attach")).toBeNull();
  });

  it("fails closed when the selected machine cannot own new attachments", async () => {
    const readClipboardImage = vi.fn();
    const saveTempAttachment = vi.fn();
    const onUseThisComputer = vi.fn();
    (window as any).ade = {
      app: { readClipboardImage },
      agentChat: { saveTempAttachment },
    };
    const reason = "Reconnect the selected machine project or choose another machine before attaching files.";
    renderComposer({
      turnActive: false,
      draft: "",
      sessionId: "session-1",
      composerMachineBinding: null,
      attachmentPersistenceUnavailableReason: reason,
      onUseThisComputer,
    });

    const input = screen.getByPlaceholderText("Type to vibecode...");
    fireEvent.keyDown(input, { key: "v", metaKey: true });

    expect((screen.getByRole("button", { name: "Upload file from disk" }) as HTMLButtonElement).disabled).toBe(true);
    expect(readClipboardImage).not.toHaveBeenCalled();
    expect(saveTempAttachment).not.toHaveBeenCalled();

    const uploadInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(uploadInput, { target: { files: [new File(["data"], "note.txt")] } });
    fireEvent.click(await screen.findByRole("button", { name: "Use this computer" }));
    expect(onUseThisComputer).toHaveBeenCalledTimes(1);
  });

  /**
   * The running chat's machine label. PR #968 redesigned the new-chat composer
   * and deleted this chip along the way, leaving no way to tell where a chat was
   * executing while typing into it. These lock the restored contract.
   */
});

/**
 * Cloud mode must never reroute a send to the local runtime. The pane cannot reach the
 * "eligible list is not empty but the draft's model is not on it" state, because its
 * auto-switch effect corrects it, so the rule is proved here at the boundary that
 * enforces it.
 */

describe("AgentChatComposer Cursor Cloud send blocking", () => {
  function cloudProps(overrides: Partial<ComponentProps<typeof AgentChatComposer>> = {}) {
    return {
      turnActive: false,
      sessionProvider: "cursor" as const,
      modelId: "cursor/composer-cloud",
      availableModelIds: ["cursor/composer-cloud"],
      draft: "Run this in the cloud.",
      cloudLaunch: {
        provider: "cursor" as const,
        canLaunch: true,
        active: true,
        modelReady: true,
        hasEligibleModels: true,
      },
      ...overrides,
    };
  }

  it("blocks the send and names the model when other cloud models exist", () => {
    const onSubmit = vi.fn();
    const onSubmitBlocked = vi.fn();
    const onSubmitToCloud = vi.fn();
    renderComposer(cloudProps({
      cloudLaunch: { ...cloudProps().cloudLaunch!, modelReady: false },
      onSubmit,
      onSubmitBlocked,
      onSubmitToCloud,
    }));

    expect((screen.getByRole("button", { name: "Send to Cursor Cloud" }) as HTMLButtonElement).disabled).toBe(true);
    // Enter bypasses the disabled button, so it is the path that could send locally.
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });

    expect(onSubmitBlocked).toHaveBeenCalledWith(CURSOR_CLOUD_MODEL_BLOCKED_MESSAGE);
    expect(onSubmit).not.toHaveBeenCalled();
    expect(onSubmitToCloud).not.toHaveBeenCalled();
  });

  it("names the unloaded catalog instead when there is no eligible model to choose", () => {
    const onSubmit = vi.fn();
    const onSubmitBlocked = vi.fn();
    const onSubmitToCloud = vi.fn();
    renderComposer(cloudProps({
      cloudLaunch: { ...cloudProps().cloudLaunch!, modelReady: false, hasEligibleModels: false },
      onSubmit,
      onSubmitBlocked,
      onSubmitToCloud,
    }));

    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });

    expect(onSubmitBlocked).toHaveBeenCalledWith(CURSOR_CLOUD_MODELS_NOT_LOADED_MESSAGE);
    expect(onSubmit).not.toHaveBeenCalled();
    expect(onSubmitToCloud).not.toHaveBeenCalled();
  });

  it("blocks an empty model id without a check of its own", () => {
    const onSubmit = vi.fn();
    const onSubmitBlocked = vi.fn();
    renderComposer(cloudProps({
      modelId: "",
      cloudLaunch: { ...cloudProps().cloudLaunch!, modelReady: false },
      onSubmit,
      onSubmitBlocked,
      onSubmitToCloud: vi.fn(),
    }));

    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });

    expect(onSubmitBlocked).toHaveBeenCalledWith(CURSOR_CLOUD_MODEL_BLOCKED_MESSAGE);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("sends to the cloud once the draft model is eligible", () => {
    const onSubmit = vi.fn();
    const onSubmitToCloud = vi.fn().mockReturnValue(true);
    renderComposer(cloudProps({
      cloudLaunch: cloudProps().cloudLaunch,
      onSubmit,
      onSubmitToCloud,
    }));

    expect((screen.getByRole("button", { name: "Send to Cursor Cloud" }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });

    expect(onSubmitToCloud).toHaveBeenCalledWith("Run this in the cloud.");
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it.each([
    {
      kind: "folded pasted prompt",
      attachment: { path: "/tmp/pasted-text.txt", type: "file" as const, intent: "user_prompt" as const },
      disabled: false,
    },
    {
      kind: "ordinary file",
      attachment: { path: "/tmp/notes.txt", type: "file" as const },
      disabled: true,
    },
  ])("uses only $kind as linked cloud steer content", ({ attachment, disabled }) => {
    renderComposer(cloudProps({
      turnActive: true,
      draft: "",
      attachments: [attachment],
      allowAttachmentOnlySubmit: true,
      cloudSessionLinked: true,
      cloudLaunch: { ...cloudProps().cloudLaunch!, canLaunch: false },
    }));

    expect((screen.getByRole("button", { name: "Send steer message" }) as HTMLButtonElement).disabled)
      .toBe(disabled);
  });
});

describe("resolveCloudSendBlock", () => {
  it("names the unloaded catalog first, then the ineligible model, then empty content", () => {
    expect(resolveCloudSendBlock({
      hasEligibleModels: false,
      modelReady: false,
      hasContent: false,
    })).toEqual({ reason: CURSOR_CLOUD_MODELS_NOT_LOADED_MESSAGE, notify: true });
    expect(resolveCloudSendBlock({
      hasEligibleModels: true,
      modelReady: false,
      hasContent: true,
    })).toEqual({ reason: CURSOR_CLOUD_MODEL_BLOCKED_MESSAGE, notify: true });
    expect(resolveCloudSendBlock({
      hasEligibleModels: true,
      modelReady: true,
      hasContent: false,
    })).toEqual({ reason: CURSOR_CLOUD_SEND_EMPTY_CONTENT_MESSAGE, notify: false });
  });

  it("lets a ready cloud send through", () => {
    expect(resolveCloudSendBlock({
      hasEligibleModels: true,
      modelReady: true,
      hasContent: true,
    })).toBeNull();
  });
});
