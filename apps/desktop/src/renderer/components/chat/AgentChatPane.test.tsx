/* @vitest-environment jsdom */

import React from "react";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";

import type {
  AgentChatEventEnvelope,
  AgentChatEventHistorySnapshot,
  AgentChatHandoffResult,
  AgentChatModelCatalog,
  AgentChatParallelLaunchState,
  AgentChatSession,
  AgentChatSessionSummary,
  AgentChatSteerResult,
  AiSettingsStatus,
  ComputerUseEventPayload,
  OpenProjectBinding,
  PrSummary,
  TerminalSessionChangedEvent,
  TerminalSessionSummary,
} from "../../../shared/types";

import { createDynamicCursorCliModelDescriptor, getModelById } from "../../../shared/modelRegistry";

import { invalidateAgentChatSessionListCache } from "../../lib/agentChatSessionListCache";

import { invalidateAgentChatSlashCommandsCache } from "../../lib/agentChatSlashCommandsCache";

import {
  invalidateAiDiscoveryCache,
} from "../../lib/aiDiscoveryCache";

import {
  type DraftLaunchJob,
} from "../../lib/draftLaunchJobs";

import { invalidateProjectConfigCache } from "../../lib/projectConfigCache";

import { useAppStore } from "../../state/appStore";

import type * as ConfirmDialogModule from "../ui/dialog/confirm";
import { confirmDialog } from "../ui/dialog/confirm";

vi.mock("../ui/dialog/confirm", async (importOriginal) => ({
  ...(await importOriginal<typeof ConfirmDialogModule>()),
  confirmDialog: vi.fn(async () => false),
}));

import type { LaneSummary } from "../../../shared/types";

import { descriptorsFromAgentChatModelCatalog } from "../shared/ModelPicker/modelCatalog";

import {
  rememberRuntimeCatalog,
  resetModelPickerRuntimeCatalogForTests,
} from "../shared/ModelPicker/runtimeCatalogCache";

import {
  AgentChatPane,
  type AgentChatPaneComposerHandle,
  cleanupTransientParallelLaunchLanes,
  formatParallelLaunchFailureMessage,
  resetChatBootModelRefreshMemoForTests,
  type AgentChatSessionCreatedOptions,
} from "./AgentChatPane";

import { resetChatCompanionUiStateCacheForTests } from "./chatCompanionUiState";

import { CHAT_AUTH_RETRY_REJECTED_EVENT, CHAT_RETRY_AUTH_TURN_EVENT } from "./AgentCliAuthCard";

import {
  releaseAllRetainedChatSessions,
} from "./chatSessionRetention";

import { clearAllChatSendStarts } from "./chatSendStarts";

import { APP_WILL_QUIT_EVENT } from "../../../shared/appWillQuit";

vi.mock("../terminals/TerminalView", () => {
  const ReactMod = require("react") as typeof React;
  return {
    TerminalView: (props: { sessionId: string; ptyId: string }) =>
      ReactMod.createElement("div", { "data-testid": "terminal-view" }, `${props.sessionId}:${props.ptyId}`),
  };
});

vi.mock("./ChatIosSimulatorPanel", () => {
  const ReactMod = require("react") as typeof React;
  return {
    ChatIosSimulatorPanel: () => ReactMod.createElement("div", { "data-testid": "ios-panel" }, "iOS panel mounted"),
  };
});

// The annotator draws on a canvas jsdom cannot paint; this stand-in hands the
// preview popup a finished markup (or a revert), the same callbacks the real one calls.
vi.mock("./ImageAnnotator", () => {
  const ReactMod = require("react") as typeof React;
  return {
    ImageAnnotator: (props: {
      onSave: (result: { data: string; mimeType: "image/png"; width: number; height: number }) => Promise<void>;
      onRevertToOriginal?: () => Promise<void>;
      canRevertToOriginal?: boolean;
    }) => ReactMod.createElement(
      "div",
      { "data-testid": "image-annotator-stub" },
      ReactMod.createElement("button", {
        type: "button",
        onClick: () => void props.onSave({ data: "QU5OT1RBVEVE", mimeType: "image/png", width: 1, height: 1 }),
      }, "Save markup"),
      props.canRevertToOriginal && props.onRevertToOriginal
        ? ReactMod.createElement("button", { type: "button", onClick: () => void props.onRevertToOriginal?.() }, "Revert to original")
        : null,
    ),
  };
});

vi.mock("./ChatAppControlPanel", () => {
  const ReactMod = require("react") as typeof React;
  return {
    ChatAppControlPanel: (props: { runtimePin?: { key: string } | null }) => ReactMod.createElement(
      "div",
      { "data-testid": "app-control-panel", "data-runtime-pin": props?.runtimePin?.key ?? "" },
      "App Control panel mounted",
    ),
  };
});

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
    Kimi: brand(),
    LmStudio: brand(),
    Ollama: brand(),
    OpenAI: brand(),
    OpenCode: brand(),
    OpenRouter: brand(),
    Qwen: brand(),
    XAI: brand(),
  };
});

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildSession(sessionId: string, overrides: Partial<AgentChatSessionSummary> = {}): AgentChatSessionSummary {
  return {
    sessionId,
    laneId: "lane-1",
    provider: "codex",
    model: "gpt-5.5",
    modelId: "openai/gpt-5.5",
    endedAt: null,
    lastOutputPreview: null,
    summary: null,
    startedAt: "2026-03-24T05:57:45.700Z",
    lastActivityAt: "2026-03-24T05:57:45.700Z",
    status: "active",
    sessionProfile: "workflow",
    title: null,
    goal: null,
    completion: null,
    reasoningEffort: "xhigh",
    executionMode: "focused",
    interactionMode: null,
    ...overrides,
    nextWakeAt: overrides.nextWakeAt ?? null,
  };
}

function buildCreatedSession(sessionId: string, overrides: Partial<AgentChatSession> = {}): AgentChatSession {
  return {
    id: sessionId,
    laneId: "lane-1",
    provider: "codex",
    model: "gpt-5.5",
    modelId: "openai/gpt-5.5",
    status: "idle",
    sessionProfile: "workflow",
    reasoningEffort: "xhigh",
    executionMode: "focused",
    createdAt: "2026-03-24T05:57:45.700Z",
    lastActivityAt: "2026-03-24T05:57:45.700Z",
    ...overrides,
  };
}

function buildStatusStartedTranscript(sessionId: string): string {
  return `${JSON.stringify({
    sessionId,
    timestamp: "2026-03-24T05:57:45.700Z",
    event: {
      type: "status",
      turnStatus: "started",
      turnId: "turn-1",
    },
  })}\n`;
}

const WORK_PANE_CATALOG_SCOPE = "local:/tmp/project-under-test";

function rememberWorkPaneCatalog(catalog: AgentChatModelCatalog): void {
  rememberRuntimeCatalog(catalog, {
    mode: "cached",
    scopeKey: WORK_PANE_CATALOG_SCOPE,
  });
  descriptorsFromAgentChatModelCatalog(catalog, undefined, WORK_PANE_CATALOG_SCOPE);
}

function installAdeMocks(options?: {
  transcript?: string;
  sendError?: Error;
  steerError?: Error;
  steerResult?: AgentChatSteerResult;
  listError?: Error;
  createError?: Error;
  handoffResult?: AgentChatHandoffResult | Promise<AgentChatHandoffResult>;
  handoffError?: Error;
  sessions?: AgentChatSessionSummary[];
  eventHistory?: AgentChatEventHistorySnapshot | ((args: { sessionId: string; maxEvents?: number }) => Promise<AgentChatEventHistorySnapshot> | AgentChatEventHistorySnapshot);
  eventHistoryPage?: (args: { sessionId: string; beforeOffset: number; maxBytes?: number }) => Promise<unknown> | unknown;
  includeClaudeModel?: boolean;
  cursorModels?: Array<{ id: string }>;
  aiStatus?: AiSettingsStatus;
  parallelLaunchState?: AgentChatParallelLaunchState | null;
  linkedPr?: PrSummary | null;
  recoverTurnError?: Error;
  /** What `session.list` answers — the chat's attached shells. */
  shellSessions?: TerminalSessionSummary[];
}) {
  const send = options?.sendError
    ? vi.fn().mockRejectedValue(options.sendError)
    : vi.fn().mockResolvedValue(undefined);
  const steer = options?.steerError
    ? vi.fn().mockRejectedValue(options.steerError)
    : vi.fn().mockResolvedValue(options?.steerResult ?? { steerId: "steer-default", queued: true });
  const dispatchSteer = vi.fn().mockResolvedValue({ dispatchedAt: Date.now() });
  const cancelSteer = vi.fn().mockResolvedValue(undefined);
  const recoverTurn = options?.recoverTurnError
    ? vi.fn().mockRejectedValue(options.recoverTurnError)
    : vi.fn().mockResolvedValue({
        action: "restart_resume",
        turnId: "turn-1",
        status: "resumed",
      });
  const recoverCodexTurn = vi.fn().mockResolvedValue({
    action: "restart_resume_thread",
    turnId: "turn-1",
    status: "resumed",
  });
  const resolveUnprocessedMessage = vi.fn().mockResolvedValue({
    steerId: "steer-unprocessed",
    action: "run_next",
    status: "completed",
    replacementMessageId: "message-next",
  });
  const listShells = vi.fn().mockResolvedValue(options?.shellSessions ?? []);
  const list = options?.listError
    ? vi.fn().mockRejectedValue(options.listError)
    : vi.fn().mockResolvedValue(options?.sessions ?? [buildSession("session-1")]);
  const defaultHandoffResult = {
    session: buildCreatedSession("handoff-session-1"),
    usedFallbackSummary: false,
  };
  const handoff = options?.handoffError
    ? vi.fn().mockRejectedValue(options.handoffError)
    : vi.fn().mockImplementation(() => options?.handoffResult ?? Promise.resolve(defaultHandoffResult));
  const create = options?.createError
    ? vi.fn().mockRejectedValue(options.createError)
    : vi.fn().mockImplementation(async (args: Record<string, unknown> = {}) => {
        const overrides: Partial<AgentChatSession> = {
          laneId: typeof args.laneId === "string" ? args.laneId : "lane-1",
          reasoningEffort: (args.reasoningEffort as string | null | undefined) ?? "xhigh",
        };
        if (typeof args.provider === "string") overrides.provider = args.provider as AgentChatSession["provider"];
        if (typeof args.model === "string") overrides.model = args.model;
        if (typeof args.modelId === "string") overrides.modelId = args.modelId;
        if (typeof args.interactionMode === "string") {
          overrides.interactionMode = args.interactionMode as AgentChatSession["interactionMode"];
        }
        return buildCreatedSession("created-session", overrides);
      });
  const createLane = vi.fn().mockImplementation(async ({ name, branchName }: { name: string; branchName?: string }) => ({
    id: "lane-created",
    name: name || "auto-created-lane",
    laneType: "worktree",
    branchRef: branchName || "refs/heads/auto-created-lane",
    worktreePath: "/tmp/project-under-test/auto-created-lane",
    parentLaneId: "lane-primary",
  }));
  const suggestLaneName = vi.fn().mockResolvedValue("parallel-task");
  const renameLane = vi.fn().mockResolvedValue(undefined);
  const parallelLaunchStateGet = vi.fn().mockResolvedValue(options?.parallelLaunchState ?? null);
  const parallelLaunchStateSet = vi.fn().mockResolvedValue(undefined);
  const saveTempAttachment = vi.fn().mockImplementation(
    async ({ filename }: { filename: string }) => ({
      path: `/tmp/project-under-test/.ade/attachments/${filename}`,
    }),
  );
  const deleteChat = vi.fn().mockResolvedValue(undefined);
  const archive = vi.fn().mockResolvedValue(undefined);
  const unarchive = vi.fn().mockResolvedValue(undefined);
  const getSubagentTranscript = vi.fn().mockResolvedValue([]);
  const setCodexGoalStatus = vi.fn().mockResolvedValue(null);
  const goalActions = {
    set: vi.fn().mockResolvedValue(null),
    edit: vi.fn().mockResolvedValue(null),
    pause: vi.fn().mockResolvedValue(null),
    resume: vi.fn().mockResolvedValue(null),
    clear: vi.fn().mockResolvedValue(null),
  };
  const setScheduledWorkPaused = vi.fn().mockImplementation(async (
    args: { paused: boolean },
  ) => ({
    paused: args.paused,
    nextWakeAt: null,
  }));
  const cancelScheduledWork = vi.fn().mockImplementation(async (
    args: { sessionId: string; scheduleId: string },
  ) => ({
    schedule: {
      id: args.scheduleId,
      sessionId: args.sessionId,
      kind: "wakeup",
      status: "cancelled",
      title: "Nightly wake",
      prompt: "continue",
      createdAt: "2026-07-27T18:00:00.000Z",
      durable: true,
      cancellable: true,
    },
    providerCancellationRequested: true,
    providerCancellationConfirmed: true,
  }));
  const updateSession = vi.fn().mockResolvedValue(undefined);
  const stopTask = vi.fn().mockResolvedValue({ stopped: true });
  const deleteLane = vi.fn().mockResolvedValue(undefined);
  const writeClipboardText = vi.fn().mockResolvedValue(undefined);
  const chatEventListeners = new Set<(event: AgentChatEventEnvelope) => void>();
  const sessionChangeListeners = new Set<(event: TerminalSessionChangedEvent) => void>();
  const computerUseEventListeners = new Set<(event: ComputerUseEventPayload) => void>();

  globalThis.window.ade = {
    app: {
      writeClipboardText,
    },
    automations: {
      list: vi.fn().mockResolvedValue([]),
      saveDraft: vi.fn().mockResolvedValue({ ok: true }),
      deleteRule: vi.fn().mockResolvedValue([]),
    },
    project: {
      listRecent: vi.fn().mockResolvedValue([]),
    },
    projectConfig: {
      get: vi.fn().mockResolvedValue({
        local: {
          git: {
            newLaneBaseSource: "remote",
          },
        },
        effective: {
          git: {
            newLaneBaseSource: "remote",
          },
          ai: {
            chat: {
              sendOnEnter: true,
            },
          },
        },
      }),
    },
    ai: {
      getStatus: options?.aiStatus
        ? vi.fn().mockResolvedValue(options.aiStatus)
        : vi.fn().mockRejectedValue(new Error("no ai status")),
    },
    agentChat: {
      models: vi.fn().mockImplementation(async ({ provider }: { provider: string }) => {
        if (provider === "codex") return [{ id: "gpt-5.5" }];
        if (provider === "claude") return options?.includeClaudeModel ? [{ id: "anthropic/claude-sonnet-5" }] : [];
        if (provider === "cursor") return options?.cursorModels ?? [];
        if (provider === "opencode") return [{ id: "openai/gpt-5.4-mini" }];
        return [];
      }),
      slashCommands: vi.fn().mockResolvedValue([]),
      onEvent: vi.fn().mockImplementation((listener: (event: AgentChatEventEnvelope) => void) => {
        chatEventListeners.add(listener);
        return () => {
          chatEventListeners.delete(listener);
        };
      }),
      handoff,
      send,
      steer,
      list,
      ...(options?.eventHistory !== undefined
        ? {
            getEventHistory: vi.fn().mockImplementation(async (args: { sessionId: string; maxEvents?: number }) => {
              if (typeof options.eventHistory === "function") return options.eventHistory(args);
              return options.eventHistory;
            }),
          }
        : {}),
      ...(options?.eventHistoryPage !== undefined
        ? {
            getEventHistoryPage: vi.fn().mockImplementation(
              async (args: { sessionId: string; beforeOffset: number; maxBytes?: number }) => (
                options.eventHistoryPage!(args)
              ),
            ),
          }
        : {}),
      suggestLaneName,
      generateAutoLaneIdentity: vi.fn().mockImplementation(async (args, pin) => ({
        laneTitle: await suggestLaneName(args, pin),
        branchFragment: "parallel-task",
        source: "ai",
        laneRenameOutcome: "renamed",
        branchRenameOutcome: "renamed",
        branchRef: "ade/parallel-task",
      })),
      parallelLaunchState: {
        get: parallelLaunchStateGet,
        set: parallelLaunchStateSet,
      },
      getSummary: vi.fn().mockImplementation(async ({ sessionId }: { sessionId: string }) => {
        const sessions = options?.sessions ?? [buildSession("session-1")];
        return sessions.find((s) => s.sessionId === sessionId) ?? null;
      }),
      getSubagentTranscript,
      editSteer: vi.fn().mockResolvedValue(undefined),
      cancelSteer,
      dispatchSteer,
      updateSession,
      archive,
      unarchive,
      interrupt: vi.fn().mockResolvedValue(undefined),
      stopTask,
      recoverTurn,
      recoverCodexTurn,
      resolveUnprocessedMessage,
      approve: vi.fn().mockResolvedValue(undefined),
      respondToInput: vi.fn().mockResolvedValue(undefined),
      warmupModel: vi.fn().mockResolvedValue(undefined),
      setScheduledWorkPaused,
      cancelScheduledWork,
      goal: goalActions,
      codex: {
        getGoal: vi.fn().mockResolvedValue(null),
        setGoalStatus: setCodexGoalStatus,
        resetMemory: vi.fn().mockResolvedValue(undefined),
        terminateBackgroundTerminal: vi.fn().mockResolvedValue(undefined),
      },
      fileSearch: vi.fn().mockResolvedValue([]),
      saveTempAttachment,
      drafts: {
        list: vi.fn().mockResolvedValue([]),
        create: vi.fn().mockResolvedValue({
          id: "stash-1",
          text: "saved",
          provider: "codex",
          modelId: "openai/gpt-5.5",
          createdAt: "2026-07-28T12:00:00.000Z",
        }),
        delete: vi.fn().mockResolvedValue(true),
      },
      create,
      delete: deleteChat,
      dispose: vi.fn().mockResolvedValue(undefined),
    },
    sessions: {
      get: vi.fn().mockResolvedValue({ toolType: "codex-chat" }),
      list: listShells,
      readTranscriptTail: vi.fn().mockResolvedValue(options?.transcript ?? ""),
      getDelta: vi.fn().mockResolvedValue(null),
      onChanged: vi.fn().mockImplementation((listener: (event: TerminalSessionChangedEvent) => void) => {
        sessionChangeListeners.add(listener);
        return () => {
          sessionChangeListeners.delete(listener);
        };
      }),
    },
    computerUse: {
      getOwnerSnapshot: vi.fn().mockResolvedValue({ artifacts: [] }),
      readArtifactPreview: vi.fn().mockResolvedValue(null),
      onEvent: vi.fn().mockImplementation((listener: (event: ComputerUseEventPayload) => void) => {
        computerUseEventListeners.add(listener);
        return () => {
          computerUseEventListeners.delete(listener);
        };
      }),
    },
    files: {
      listWorkspaces: vi.fn().mockResolvedValue([]),
    },
    projectSecrets: {
      list: vi.fn().mockResolvedValue({
        secrets: [],
        storage: { path: "/tmp/secrets", encrypted: true, scope: "project" },
      }),
      get: vi.fn().mockRejectedValue(new Error("renderer must not read secret values")),
    },
    lanes: {
      list: vi.fn().mockResolvedValue([]),
      listSnapshots: vi.fn().mockResolvedValue([]),
      create: createLane,
      delete: deleteLane,
      rename: renameLane,
    },
    git: {
      fetch: vi.fn().mockResolvedValue(undefined),
      listBranches: vi.fn().mockResolvedValue([
        { name: "main", isRemote: false, isCurrent: true, upstream: "origin/main" },
      ]),
      getOriginRemote: vi.fn().mockResolvedValue({ remoteUrl: null, branch: null }),
      getActionRuntime: vi.fn().mockResolvedValue(null),
      onActionRuntimeEvent: vi.fn().mockImplementation(() => () => undefined),
    },
    diff: {
      getChanges: vi.fn().mockResolvedValue({ staged: [], unstaged: [] }),
    },
    prs: {
      getForLane: vi.fn().mockResolvedValue(options?.linkedPr ?? null),
      onEvent: vi.fn().mockImplementation(() => () => undefined),
      getChecks: vi.fn().mockResolvedValue([]),
      openInGitHub: vi.fn().mockResolvedValue(undefined),
    },
    pty: {
      create: vi.fn().mockResolvedValue({ ptyId: "pty-created", sessionId: "terminal-created", pid: 1234 }),
      onExit: vi.fn().mockImplementation(() => () => undefined),
      dispose: vi.fn().mockResolvedValue(undefined),
      resize: vi.fn().mockResolvedValue(undefined),
      write: vi.fn().mockResolvedValue(undefined),
      onData: vi.fn().mockImplementation(() => () => undefined),
    },
    terminal: {
      list: vi.fn().mockResolvedValue([]),
      read: vi.fn().mockResolvedValue({ terminalId: "term-1", data: "", nextSince: 0 }),
      write: vi.fn().mockResolvedValue({ ok: true }),
      signal: vi.fn().mockResolvedValue({ ok: true }),
      activeForChat: vi.fn().mockResolvedValue(null),
    },
    iosSimulator: {
      getStatus: vi.fn().mockResolvedValue({ platform: "darwin" }),
      onEvent: vi.fn().mockImplementation((listener: (event: { type: string; chatSessionId?: string; laneId?: string; mode?: string }) => void) => {
        iosEventListener = listener;
        return () => {
          if (iosEventListener === listener) iosEventListener = null;
        };
      }),
    },
    appControl: {
      getStatus: vi.fn().mockResolvedValue({ supported: true }),
      onEvent: vi.fn().mockImplementation(() => () => undefined),
    },
  } as any;

  return {
    send,
    steer,
    dispatchSteer,
    cancelSteer,
    recoverTurn,
    recoverCodexTurn,
    resolveUnprocessedMessage,
    list,
    listShells,
    create,
    createLane,
    deleteChat,
    archive,
    unarchive,
    getSubagentTranscript,
    setCodexGoalStatus,
    goalActions,
    setScheduledWorkPaused,
    cancelScheduledWork,
    updateSession,
    stopTask,
    deleteLane,
    suggestLaneName,
    renameLane,
    parallelLaunchStateGet,
    parallelLaunchStateSet,
    saveTempAttachment,
    handoff,
    writeClipboardText,
    emitChatEvent: (event: AgentChatEventEnvelope) => {
      for (const listener of chatEventListeners) {
        listener(event);
      }
    },
    emitSessionChanged: (event: TerminalSessionChangedEvent) => {
      for (const listener of sessionChangeListeners) {
        listener(event);
      }
    },
    emitComputerUseEvent: (event: ComputerUseEventPayload) => {
      for (const listener of computerUseEventListeners) {
        listener(event);
      }
    },
  };
}

function resetChatTestStore() {
  // A chat pane always sits under an open project; its calls go to that copy.
  useAppStore.setState({
    project: { rootPath: LOCAL_PROJECT_BINDING.rootPath, displayName: LOCAL_PROJECT_BINDING.displayName, baseRef: "main" },
    projectBinding: LOCAL_PROJECT_BINDING,
    laneSnapshots: [],
    // The default chat's lane lives on that copy, so its calls go there.
    lanes: [{
      id: "lane-1",
      name: "lane 1",
      branchRef: "refs/heads/feature/pr-state",
      laneType: "worktree",
      worktreePath: `${LOCAL_PROJECT_BINDING.rootPath}/lane-1`,
    } as LaneSummary],
    selectedLaneId: null,
    focusedSessionId: null,
    projectTransition: null,
    laneInspectorTabs: {},
    promptClipboardCopyEnabled: true,
    launchPromptClipboardNoticeEnabled: true,
    workViewByProject: {},
    laneWorkViewByScope: {},
    draftLaunchJobsByScope: {},
    handoffLaunchJobsByScope: {},
    openProjectTabRoots: [],
    openRemoteProjectTabs: [],
    crossMachineLanesByMachineId: {},
  });
}

function LocationProbe() {
  const location = useLocation();
  return <div data-testid="location">{`${location.pathname}${location.search}`}</div>;
}

const originalAde = globalThis.window.ade;

const originalNavigatorPlatform = window.navigator.platform;

const originalMatchMedia = window.matchMedia;

/** The pin a call for the tab's own copy carries: that copy's address. */

const tabPin = () => expect.objectContaining({ key: useAppStore.getState().projectBinding?.key });

const LOCAL_PROJECT_BINDING: OpenProjectBinding = {
  kind: "local",
  key: WORK_PANE_CATALOG_SCOPE,
  rootPath: "/tmp/project-under-test",
  displayName: "project-under-test",
  gitOriginUrl: null,
};

let iosEventListener: ((event: { type: string; chatSessionId?: string; laneId?: string; mode?: string }) => void) | null = null;

function installMatchMediaMock(): void {
  if (typeof window.matchMedia === "function") return;
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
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

function createWindowStorageShim(): Storage {
  const values = new Map<string, string>();
  return {
    get length() {
      return values.size;
    },
    clear: vi.fn(() => values.clear()),
    getItem: vi.fn((key: string) => values.get(key) ?? null),
    key: vi.fn((index: number) => [...values.keys()][index] ?? null),
    removeItem: vi.fn((key: string) => {
      values.delete(key);
    }),
    setItem: vi.fn((key: string, value: string) => {
      values.set(key, String(value));
    }),
  };
}

function installStorageMocks(): void {
  if (!window.localStorage) {
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      value: createWindowStorageShim(),
    });
  }
  if (!window.sessionStorage) {
    Object.defineProperty(window, "sessionStorage", {
      configurable: true,
      value: createWindowStorageShim(),
    });
  }
}

beforeEach(() => {
  installMatchMediaMock();
  installStorageMocks();
  invalidateAgentChatSessionListCache();
  invalidateAgentChatSlashCommandsCache();
  invalidateAiDiscoveryCache();
  invalidateProjectConfigCache();
  resetModelPickerRuntimeCatalogForTests();
  resetChatBootModelRefreshMemoForTests();
  resetChatCompanionUiStateCacheForTests();
  window.localStorage.clear();
  window.sessionStorage.clear();
  iosEventListener = null;
  Object.defineProperty(window.navigator, "platform", {
    configurable: true,
    value: "MacIntel",
  });
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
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
  resetChatTestStore();
});

afterEach(() => {
  cleanup();
  releaseAllRetainedChatSessions();
  clearAllChatSendStarts();
  invalidateAgentChatSessionListCache();
  invalidateAgentChatSlashCommandsCache();
  invalidateAiDiscoveryCache();
  invalidateProjectConfigCache();
  resetModelPickerRuntimeCatalogForTests();
  Object.defineProperty(window.navigator, "platform", {
    configurable: true,
    value: originalNavigatorPlatform,
  });
  if (originalMatchMedia === undefined) {
    delete (window as unknown as { matchMedia?: Window["matchMedia"] }).matchMedia;
  } else {
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: originalMatchMedia,
    });
  }
  if (originalAde === undefined) {
    delete (globalThis.window as any).ade;
  } else {
    globalThis.window.ade = originalAde;
  }
});

function renderPane(session: AgentChatSessionSummary) {
  return render(
    <MemoryRouter>
      <AgentChatPane
        laneId={session.laneId}
        lockSessionId={session.sessionId}
        hideSessionTabs
        initialSessionSummary={session}
        onSessionCreated={vi.fn()}
      />
    </MemoryRouter>,
  );
}

function renderTabbedPane(session: AgentChatSessionSummary) {
  return render(
    <MemoryRouter>
      <AgentChatPane
        laneId={session.laneId}
        initialSessionId={session.sessionId}
        initialSessionSummary={session}
      />
    </MemoryRouter>,
  );
}

function seedDrawerStore() {
  useAppStore.setState({
    project: { rootPath: "/tmp/project-under-test" } as any,
    projectBinding: LOCAL_PROJECT_BINDING,
    lanes: [{
      id: "lane-1",
      name: "drawer lane",
      branchRef: "refs/heads/drawer-lane",
      laneType: "worktree",
      worktreePath: "/tmp/project-under-test/drawer-lane",
    } as any],
    selectedLaneId: "lane-1",
  });
}

function renderParallelDraftPane(args?: {
  laneId?: string;
  availableModelIdsOverride?: string[];
  initialEntry?: string;
  suppressDraftLaunchNavigation?: boolean;
}) {
  const laneId = args?.laneId ?? "lane-1";
  useAppStore.setState({
    project: { rootPath: "/tmp/project-under-test" } as any,
    projectBinding: LOCAL_PROJECT_BINDING,
    lanes: [{
      id: laneId,
      name: "parent-lane",
      laneType: "worktree",
      branchRef: "refs/heads/parent-lane",
      worktreePath: "/tmp/project-under-test/parent-lane",
    } as any],
    selectedLaneId: laneId,
  });

  return render(
    <MemoryRouter initialEntries={[args?.initialEntry ?? "/work"]}>
      <Routes>
        <Route
          path="*"
          element={(
            <>
              <AgentChatPane
                laneId={laneId}
                forceDraftMode
                embeddedWorkLayout
                suppressDraftLaunchNavigation={args?.suppressDraftLaunchNavigation}
                availableModelIdsOverride={args?.availableModelIdsOverride}
              />
              <LocationProbe />
            </>
          )}
        />
      </Routes>
    </MemoryRouter>,
  );
}

function renderAutoCreateDraftPane(args?: {
  draftContextTargetId?: string | null;
  onSessionCreated?: (
    session: AgentChatSession,
    options?: AgentChatSessionCreatedOptions,
  ) => void | Promise<void>;
  workDraftKind?: "chat" | "cli";
  onLaunchCliSession?: React.ComponentProps<typeof AgentChatPane>["onLaunchCliSession"];
  onLaneChange?: React.ComponentProps<typeof AgentChatPane>["onLaneChange"];
  onDraftMachineChange?: React.ComponentProps<typeof AgentChatPane>["onDraftMachineChange"];
  onImportedSession?: React.ComponentProps<typeof AgentChatPane>["onImportedSession"];
  initialDraftMachineId?: string | null;
  popupHost?: React.ComponentProps<typeof AgentChatPane>["popupHost"];
  laneId?: string | null;
  lanes?: any[];
  project?: { rootPath: string; displayName?: string };
  projectBinding?: OpenProjectBinding;
}) {
  const lanes = args?.lanes ?? [
    {
      id: "lane-primary",
      name: "Primary",
      laneType: "primary",
      branchRef: "refs/heads/main",
      worktreePath: "/tmp/project-under-test",
    },
    {
      id: "lane-1",
      name: "current-lane",
      laneType: "worktree",
      branchRef: "refs/heads/current-lane",
      worktreePath: "/tmp/project-under-test/current-lane",
      parentLaneId: "lane-primary",
    },
  ] as any[];
  useAppStore.setState({
    project: (args?.project ?? { rootPath: "/tmp/project-under-test" }) as any,
    projectBinding: args?.projectBinding ?? LOCAL_PROJECT_BINDING,
    lanes,
    selectedLaneId: "lane-1",
  });

  return render(
    <MemoryRouter initialEntries={["/work"]}>
      <Routes>
        <Route
          path="*"
          element={(
            <>
              <AgentChatPane
                laneId={args?.laneId ?? "lane-1"}
                forceDraftMode
                embeddedWorkLayout
                workDraftKind={args?.workDraftKind}
                draftContextTargetId={args?.draftContextTargetId}
                availableLanes={lanes}
                onLaneChange={args?.onLaneChange ?? vi.fn()}
                onDraftMachineChange={args?.onDraftMachineChange}
                initialDraftMachineId={args?.initialDraftMachineId}
                popupHost={args?.popupHost}
                onSessionCreated={args?.onSessionCreated}
                onLaunchCliSession={args?.onLaunchCliSession}
                onImportedSession={args?.onImportedSession}
              />
              <LocationProbe />
            </>
          )}
        />
      </Routes>
    </MemoryRouter>,
  );
}

function composerDraftStorageKeyForTest(args: {
  projectRoot: string;
  companionStateKey: string;
  workDraftKind?: "work-start" | "chat" | "cli";
}) {
  return [
    "ade.chat.composerDraft.v1",
    args.projectRoot,
    args.companionStateKey,
    "standard",
    args.workDraftKind ?? "work-start",
  ].map(encodeURIComponent).join(":");
}

function draftLaunchJobsScopeKeyForTest(args: {
  projectBindingKey?: string;
  projectRoot?: string;
  laneId: string;
  workDraftKind?: "work-start";
}) {
  return [
    "draft-launch-jobs",
    args.projectBindingKey ?? args.projectRoot ?? "project",
    args.laneId,
    "standard",
    args.workDraftKind ?? "work-start",
  ].map(encodeURIComponent).join(":");
}

/**
 * Retry refuses while the chat's turn reads as active: the button is
 * disabled, so a click does nothing. Otherwise the click calls `send` at
 * once. A test that clicks before the pane has settled its turn state waits
 * on a `send` that never comes, which failed CI on 2026-11-05.
 */

async function clickEnabledModelOption(name: RegExp | string) {
  const options = await screen.findAllByRole("option", { name });
  const enabledOption = options.find((option) => option.getAttribute("aria-disabled") !== "true");
  expect(enabledOption).toBeTruthy();
  fireEvent.click(enabledOption!);
}

/**
 * Background launch is a row on the send split now, not a sibling button.
 * Opens the menu only when it is closed so repeated lookups inside one test do
 * not toggle it shut.
 */

async function findBackgroundLaunchRow(container?: HTMLElement): Promise<HTMLButtonElement> {
  // The caret belongs to the pane under test, but the menu it opens is
  // portalled to document.body — so scoping the row lookup to `container` finds
  // nothing. Scope only the trigger; always read the row off `screen`.
  const triggerScope = container ? within(container) : screen;
  const trigger = await triggerScope.findByRole("button", { name: "Send options" });
  if (trigger.getAttribute("aria-expanded") !== "true") {
    fireEvent.click(trigger);
  }
  return (await screen.findByRole("menuitem", { name: /in background/i })) as HTMLButtonElement;
}

describe("AgentChatPane draft handoff", () => {
  it("moves the full prompt once and keeps a draft when its destination has closed", async () => {
    const source = buildSession("handoff-source", { status: "idle" });
    const destination = buildSession("handoff-destination", { status: "idle" });
    installAdeMocks({ sessions: [source, destination] });
    const mount = (session: AgentChatSessionSummary) => {
      const handle = React.createRef<AgentChatPaneComposerHandle>();
      const view = render(
        <MemoryRouter>
          <AgentChatPane
            laneId={session.laneId}
            lockSessionId={session.sessionId}
            initialSessionSummary={session}
            composerHandleRef={handle}
          />
        </MemoryRouter>,
      );
      return { handle, view, textbox: within(view.container).findByRole<HTMLTextAreaElement>("textbox") };
    };
    const from = mount(source);
    const to = mount(destination);
    const sourceText = await from.textbox;
    const destinationText = await to.textbox;
    const prompt = "  Preserve indentation and trailing space.  ";
    fireEvent.change(sourceText, { target: { value: prompt } });
    fireEvent.change(destinationText, { target: { value: "Already here." } });

    const receiver = to.handle.current!;
    await waitFor(() => {
      act(() => { expect(from.handle.current?.moveDraftTo(receiver)).toBe(true); });
    });
    expect(sourceText.value).toBe("");
    expect(destinationText.value).toBe(`Already here.\n\n${prompt}`);

    to.view.unmount();
    fireEvent.change(sourceText, { target: { value: "Keep this when the other pane closes." } });
    act(() => { from.handle.current?.moveDraftTo(receiver); });
    expect(sourceText.value).toBe("Keep this when the other pane closes.");
  });
});

describe("AgentChatPane durable recovery actions", () => {
  it("appends an unprocessed message for editing without replacing the current draft", async () => {
    const session = buildSession("session-1", { status: "idle" });
    const transcript = `${JSON.stringify({
      sessionId: session.sessionId,
      timestamp: "2026-07-25T05:20:00.000Z",
      event: {
        type: "user_message",
        text: "Original backend prompt.",
        displayText: "Edit this follow-up.",
        steerId: "steer-unprocessed",
        deliveryState: "unprocessed",
        processed: false,
        turnId: "turn-1",
      },
    })}\n`;
    const { resolveUnprocessedMessage } = installAdeMocks({
      sessions: [session],
      transcript,
    });

    renderPane(session);

    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Keep this draft." } });
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe(
      "Keep this draft.\n\nEdit this follow-up.",
    );

    fireEvent.click(screen.getByRole("button", { name: "Run next" }));
    await waitFor(() => {
      expect(resolveUnprocessedMessage).toHaveBeenCalledWith({
        sessionId: session.sessionId,
        steerId: "steer-unprocessed",
        action: "run_next",
      }, tabPin());
    });
  });

  it("dismisses an unprocessed message durably", async () => {
    const session = buildSession("session-1", { status: "idle" });
    const transcript = `${JSON.stringify({
      sessionId: session.sessionId,
      timestamp: "2026-07-25T05:20:00.000Z",
      event: {
        type: "user_message",
        text: "Dismiss this follow-up.",
        steerId: "steer-unprocessed",
        deliveryState: "unprocessed",
        processed: false,
        turnId: "turn-1",
      },
    })}\n`;
    const { resolveUnprocessedMessage } = installAdeMocks({
      sessions: [session],
      transcript,
    });

    renderPane(session);

    fireEvent.click(await screen.findByRole("button", { name: "Dismiss" }));
    await waitFor(() => {
      expect(resolveUnprocessedMessage).toHaveBeenCalledWith({
        sessionId: session.sessionId,
        steerId: "steer-unprocessed",
        action: "dismiss",
      }, tabPin());
    });
  });

  it("prefers provider-neutral recovery and falls back for older hosts", async () => {
    const session = buildSession("session-1", { status: "active" });
    const transcript = `${JSON.stringify({
      sessionId: session.sessionId,
      timestamp: "2026-07-25T05:20:00.000Z",
      event: {
        type: "turn_health",
        provider: "codex",
        turnId: "turn-1",
        state: "stalled",
        reason: "no_output",
        message: "Codex accepted the turn but has not streamed output.",
        turnStartedAt: "2026-07-25T05:18:00.000Z",
        lastProgressAt: "2026-07-25T05:18:00.000Z",
        detectedAt: "2026-07-25T05:20:00.000Z",
        recoveryCount: 0,
        supportedActions: ["restart_resume"],
        automaticRecoveryAttempted: false,
      },
    })}\n`;
    const { recoverTurn, recoverCodexTurn } = installAdeMocks({
      sessions: [session],
      transcript,
      recoverTurnError: new Error("Action not supported by runtime"),
    });

    renderPane(session);

    fireEvent.click(await screen.findByTestId("turn-health-action-restart_resume"));
    await waitFor(() => {
      expect(recoverTurn).toHaveBeenCalledWith({
        sessionId: session.sessionId,
        turnId: "turn-1",
        action: "restart_resume",
      }, tabPin());
      expect(recoverCodexTurn).toHaveBeenCalledWith({
        sessionId: session.sessionId,
        turnId: "turn-1",
        action: "restart_resume_thread",
      }, tabPin());
    });
  });

  it("does not hide a chat-service outage behind the legacy recovery fallback", async () => {
    const session = buildSession("session-1", { status: "active" });
    const transcript = `${JSON.stringify({
      sessionId: session.sessionId,
      timestamp: "2026-07-25T05:20:00.000Z",
      event: {
        type: "turn_health",
        provider: "codex",
        turnId: "turn-1",
        state: "stalled",
        reason: "no_output",
        message: "Codex accepted the turn but has not streamed output.",
        turnStartedAt: "2026-07-25T05:18:00.000Z",
        lastProgressAt: "2026-07-25T05:18:00.000Z",
        detectedAt: "2026-07-25T05:20:00.000Z",
        recoveryCount: 0,
        supportedActions: ["restart_resume"],
        automaticRecoveryAttempted: false,
      },
    })}\n`;
    const { recoverTurn, recoverCodexTurn } = installAdeMocks({
      sessions: [session],
      transcript,
      recoverTurnError: new Error("Agent chat service not available."),
    });

    renderPane(session);

    fireEvent.click(await screen.findByTestId("turn-health-action-restart_resume"));
    await waitFor(() => {
      expect(recoverTurn).toHaveBeenCalledOnce();
      expect(recoverCodexTurn).not.toHaveBeenCalled();
    });
  });
});

describe("AgentChatPane submit recovery", () => {
  it("resends the latest user message for the selected session after auth retry", async () => {
    const session = buildSession("session-1", {
      provider: "claude",
      model: "claude-sonnet-5",
      modelId: "anthropic/claude-sonnet-5",
      status: "idle",
    });
    const transcript = [
      {
        sessionId: session.sessionId,
        timestamp: "2026-03-24T05:57:45.700Z",
        event: {
          type: "user_message",
          text: "First prompt",
          turnId: "turn-1",
        },
      },
      {
        sessionId: session.sessionId,
        timestamp: "2026-03-24T05:57:46.700Z",
        event: {
          type: "text",
          text: "First answer",
          turnId: "turn-1",
        },
      },
      {
        sessionId: session.sessionId,
        timestamp: "2026-03-24T05:57:47.700Z",
        event: {
          type: "user_message",
          text: "Retry this exact prompt\n\nUse docs/auth.md and the selected plan note.",
          displayText: "Retry this exact prompt",
          attachments: [{ path: "docs/auth.md", type: "file" }],
          contextAttachments: [{
            type: "github_issue",
            issue: { id: "gh-1", number: 1, title: "login recovery", url: "https://github.com/o/r/issues/1" },
            source: "manual",
            attachedAt: "2026-03-24T05:57:47.500Z",
          }],
          metadata: { source: "auth-retry-test" },
          turnId: "turn-2",
        },
      },
    ].map((entry) => JSON.stringify(entry)).join("\n") + "\n";
    const { send } = installAdeMocks({
      sessions: [session],
      transcript,
      includeClaudeModel: true,
    });
    const getStatus = vi.fn().mockResolvedValue({
      mode: "subscription",
      availableProviders: {
        claude: {
          binary: { present: true, source: "path", path: "/usr/local/bin/claude" },
          auth: { ready: true, mode: "subscription", detail: null },
        },
        codex: true,
        cursor: false,
        droid: false,
      },
      models: { claude: [], codex: [], cursor: [], droid: [] },
      features: [],
      detectedAuth: [
        { type: "cli-subscription", cli: "claude", authenticated: true },
      ],
      availableModelIds: ["anthropic/claude-sonnet-5"],
    });
    window.ade.ai.getStatus = getStatus as any;
    seedDrawerStore();

    renderPane(session);

    expect(await screen.findByText("Retry this exact prompt")).toBeTruthy();
    await waitFor(() => {
      expect(getStatus).toHaveBeenCalled();
    });
    getStatus.mockClear();
    send.mockImplementationOnce(async () => {
      expect(getStatus).toHaveBeenCalledWith({
        force: true,
        refreshOpenCodeInventory: false,
      });
    });

    fireEvent(window, new CustomEvent(CHAT_RETRY_AUTH_TURN_EVENT, {
      detail: { sessionId: session.sessionId },
    }));

    await waitFor(() => {
      expect(send).toHaveBeenCalledWith({
        sessionId: session.sessionId,
        text: "Retry this exact prompt\n\nUse docs/auth.md and the selected plan note.",
        displayText: "Retry this exact prompt",
        // A retry is a send of its own: its own id.
        clientSendId: expect.any(String),
        attachments: [{ path: "docs/auth.md", type: "file" }],
        contextAttachments: [{
          type: "github_issue",
          issue: { id: "gh-1", number: 1, title: "login recovery", url: "https://github.com/o/r/issues/1" },
          source: "manual",
          attachedAt: "2026-03-24T05:57:47.500Z",
        }],
        metadata: { source: "auth-retry-test" },
      }, tabPin());
    });
  });

  it("rejects the auth retry when a turn becomes active before resend", async () => {
    const session = buildSession("session-1", {
      provider: "claude",
      model: "claude-sonnet-5",
      modelId: "anthropic/claude-sonnet-5",
      status: "idle",
    });
    const transcript = `${JSON.stringify({
      sessionId: session.sessionId,
      timestamp: "2026-03-24T05:57:47.700Z",
      event: {
        type: "user_message",
        text: "Retry into active turn",
        displayText: "Retry into active turn",
        attachments: [{ path: "docs/race.md", type: "file" }],
        contextAttachments: [{
          type: "github_issue",
          issue: { id: "gh-2", number: 2, title: "active turn fallback", url: "https://github.com/o/r/issues/2" },
          source: "manual",
          attachedAt: "2026-03-24T05:57:47.500Z",
        }],
        metadata: { source: "auth-retry-steer-test" },
        turnId: "turn-2",
      },
    })}\n`;
    const { send, steer } = installAdeMocks({
      sessions: [session],
      transcript,
      includeClaudeModel: true,
    });
    send.mockRejectedValueOnce(new Error("turn is already active"));
    seedDrawerStore();
    const rejectedEvents: Array<CustomEvent<{ sessionId?: string }>> = [];
    const onRejected = (event: Event) => {
      rejectedEvents.push(event as CustomEvent<{ sessionId?: string }>);
    };
    window.addEventListener(CHAT_AUTH_RETRY_REJECTED_EVENT, onRejected);

    renderPane(session);

    try {
      expect(await screen.findByText("Retry into active turn")).toBeTruthy();

      fireEvent(window, new CustomEvent(CHAT_RETRY_AUTH_TURN_EVENT, {
        detail: { sessionId: session.sessionId },
      }));

      await waitFor(() => {
        expect(rejectedEvents).toHaveLength(1);
      });
      expect(rejectedEvents[0]?.detail).toEqual({ sessionId: session.sessionId });
      expect(steer).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener(CHAT_AUTH_RETRY_REJECTED_EVENT, onRejected);
    }
  });

  it("restores the idle summary and composer after send dispatch fails", async () => {
    const session = buildSession("session-1", { status: "idle" });
    const { send } = installAdeMocks({
      sessions: [session],
      sendError: new Error("send failed"),
    });

    renderPane(session);

    const textbox = await screen.findByRole("textbox");
    const getSummary = vi.mocked(window.ade.agentChat.getSummary);
    getSummary.mockClear();
    fireEvent.change(textbox, { target: { value: "Retry this idle turn." } });
    fireEvent.click(await screen.findByRole("button", { name: "Send" }));

    await waitFor(() => {
      expect(send).toHaveBeenCalled();
      expect(getSummary).toHaveBeenCalledWith({ sessionId: session.sessionId }, tabPin());
      expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("Retry this idle turn.");
    });
  });

  it("restores the backend summary and composer after steer dispatch fails", async () => {
    // Kimi has no inline channel (queue or interrupt), so its split button
    // starts on "Send after turn": the staged-steer path this test covers.
    const activeSession = buildSession("session-1", {
      status: "active",
      provider: "kimi",
      model: "kimi-k2",
      modelId: "kimi/kimi-k2",
    });
    const idleSession = buildSession("session-1", {
      status: "idle",
      currentTurnStartedAt: null,
      provider: "kimi",
      model: "kimi-k2",
      modelId: "kimi/kimi-k2",
    });
    const { list, steer } = installAdeMocks({
      sessions: [activeSession],
      steerError: new Error("steer failed"),
      transcript: buildStatusStartedTranscript(activeSession.sessionId),
    });

    renderTabbedPane(activeSession);

    const textbox = await screen.findByRole("textbox");
    await screen.findByLabelText("Agent working");
    list.mockClear();
    list.mockResolvedValue([idleSession]);
    fireEvent.change(textbox, { target: { value: "Retry this active turn." } });
    fireEvent.click(await screen.findByRole("button", { name: "Send after turn" }));

    await waitFor(() => {
      expect(steer).toHaveBeenCalled();
      expect(list).toHaveBeenCalled();
      expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("Retry this active turn.");
      expect(screen.getByLabelText("Ready for next prompt")).toBeTruthy();
    });
  });

  it("restores queued Edit content only to the chat that owned it", async () => {
    const session = buildSession("session-1", {
      provider: "claude",
      model: "anthropic/claude-sonnet-5",
      modelId: "anthropic/claude-sonnet-5",
      title: "Primary Claude chat",
    });
    const otherSession = buildSession("session-2", {
      provider: "claude",
      model: "anthropic/claude-sonnet-5",
      modelId: "anthropic/claude-sonnet-5",
      title: "Other Claude chat",
    });
    const { cancelSteer, emitChatEvent } = installAdeMocks({
      sessions: [session, otherSession],
      transcript: buildStatusStartedTranscript(session.sessionId),
      includeClaudeModel: true,
    });
    let resolveCancel!: () => void;
    const cancelPromise = new Promise<void>((resolve) => {
      resolveCancel = resolve;
    });
    cancelSteer.mockImplementationOnce(() => cancelPromise);

    renderTabbedPane(session);
    await screen.findByPlaceholderText("Steer the active turn...");
    const primaryTab = await screen.findByRole("button", { name: /Primary Claude chat/i });
    const otherTab = await screen.findByRole("button", { name: /Other Claude chat/i });

    act(() => {
      emitChatEvent({
        sessionId: session.sessionId,
        timestamp: "2026-03-24T05:57:46.000Z",
        event: {
          type: "user_message",
          steerId: "steer-edit",
          deliveryState: "queued",
          text: "[injected context]\n\nRevise this queued instruction.",
          displayText: "Revise this queued instruction.",
          attachments: [{ path: "docs/queued.md", type: "file" }],
        },
      });
    });

    expect(await screen.findByText("Revise this queued instruction.")).toBeTruthy();
    expect(screen.queryByText(/injected context/)).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: "Edit queued message" }));
    fireEvent.click(otherTab);

    await waitFor(() => {
      expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("");
    });

    await act(async () => {
      resolveCancel();
      await cancelPromise;
    });

    await waitFor(() => {
      expect(cancelSteer).toHaveBeenCalledWith({
        sessionId: session.sessionId,
        steerId: "steer-edit",
        requireQueued: true,
      }, tabPin());
      expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("");
      expect(screen.queryByText("queued.md")).toBeNull();
    });

    fireEvent.click(primaryTab);
    await waitFor(() => {
      expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("Revise this queued instruction.");
      expect(screen.getByText("queued.md")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Edit queued message" })).toBeNull();
    });
  });

  it("reports a failed queued-message removal instead of dropping the rejection", async () => {
    const session = buildSession("session-1", {
      provider: "codex",
      model: "gpt-5.5",
    });
    const { cancelSteer, emitChatEvent } = installAdeMocks({
      sessions: [session],
      transcript: buildStatusStartedTranscript(session.sessionId),
    });
    // A cancel that fails leaves the message queued and the agent still sends
    // it, so a swallowed rejection reads as a cancellation that never happened.
    cancelSteer.mockRejectedValueOnce(new Error("Codex would not drop the queued message: queue is locked"));

    renderTabbedPane(session);
    await screen.findByPlaceholderText("Steer the active turn...");

    act(() => {
      emitChatEvent({
        sessionId: session.sessionId,
        timestamp: "2026-03-24T05:57:46.000Z",
        event: {
          type: "user_message",
          steerId: "steer-doomed",
          deliveryState: "queued",
          text: "Cancel me.",
        },
      });
    });

    fireEvent.click(await screen.findByRole("button", { name: "Remove queued message" }));

    expect(await screen.findByText(/Couldn't remove the queued message/)).toBeTruthy();
    expect(await screen.findByText(/queue is locked/)).toBeTruthy();
    expect(screen.getByText("Cancel me.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Remove queued message" })).toBeTruthy();
  });

  it("restores the draft and surfaces a notice when the steer queue is full", async () => {
    const session = buildSession("session-1", {
      provider: "claude",
      model: "anthropic/claude-sonnet-5",
      modelId: "anthropic/claude-sonnet-5",
    });
    const { steer, dispatchSteer } = installAdeMocks({
      sessions: [session],
      transcript: buildStatusStartedTranscript(session.sessionId),
      includeClaudeModel: true,
      steerResult: { steerId: "steer-dropped", queued: false, reason: "queue_full" },
    });

    renderPane(session);

    const textbox = (await screen.findByPlaceholderText("Steer the active turn...")) as HTMLTextAreaElement;
    fireEvent.change(textbox, { target: { value: "This one should bounce." } });
    fireEvent.click(screen.getByRole("button", { name: "Send during turn" }));

    await waitFor(() => {
      expect(steer).toHaveBeenCalledTimes(1);
    });

    // The message was rejected: no dispatch, the draft is kept (not cleared as if
    // it sent), and a brief inline notice explains why.
    await waitFor(() => {
      expect(screen.getByText(/the queue is full/i)).toBeTruthy();
    });
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("This one should bounce.");
    expect(dispatchSteer).not.toHaveBeenCalled();
  });

  it("restores the draft on a stale-turn-active race when the fallback steer is queue-full", async () => {
    // Regression: local state thinks the turn is idle (normal Send), but the
    // backend turn is actually active — send() rejects turn-already-active and
    // the pane falls back to steer. If that fallback steer is dropped
    // (queue_full), its result must still flow through the restore/notice path
    // instead of being lost (which cleared the draft as if it had sent).
    const session = buildSession("session-1", {
      provider: "claude",
      model: "anthropic/claude-sonnet-5",
      modelId: "anthropic/claude-sonnet-5",
      status: "idle",
      awaitingInput: false,
    });
    const { send, steer } = installAdeMocks({
      sessions: [session],
      includeClaudeModel: true,
      sendError: new Error("turn is already active"),
      steerResult: { steerId: "steer-dropped", queued: false, reason: "queue_full" },
    });

    renderPane(session);

    const textbox = (await screen.findByRole("textbox")) as HTMLTextAreaElement;
    fireEvent.change(textbox, { target: { value: "Bounce me on the race." } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => {
      expect(send).toHaveBeenCalled();
    });
    await waitFor(() => {
      expect(steer).toHaveBeenCalledTimes(1);
    });
    await waitFor(() => {
      expect(screen.getByText(/the queue is full/i)).toBeTruthy();
    });
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("Bounce me on the race.");
  });

  it("retries a send when the turn ends between send-active and steer", async () => {
    const session = buildSession("session-1", { status: "idle" });
    const { send, steer } = installAdeMocks({
      sessions: [session],
      steerError: new Error("No active turn to steer."),
    });
    send.mockRejectedValueOnce(new Error("turn is already active"));

    renderPane(session);

    const textbox = await screen.findByRole("textbox");
    fireEvent.change(textbox, { target: { value: "Please keep going." } });
    fireEvent.click(await screen.findByRole("button", { name: "Send" }));

    await waitFor(() => {
      expect(send).toHaveBeenCalledTimes(2);
      expect(steer).toHaveBeenCalledWith({
        sessionId: session.sessionId,
        text: "Please keep going.",
        displayText: "Please keep going.",
        sentByUser: true,
      }, tabPin());
      expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("");
    });
  });

  it("restores the draft when the send itself fails", async () => {
    const session = buildSession("session-1", { status: "idle" });
    const { send } = installAdeMocks({
      sendError: new Error("send failed"),
    });

    renderPane(session);

    const textbox = await screen.findByRole("textbox");
    fireEvent.change(textbox, { target: { value: "Retry after the failure." } });
    fireEvent.click(await screen.findByRole("button", { name: "Send" }));

    await waitFor(() => {
      expect(send).toHaveBeenCalled();
      expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("Retry after the failure.");
    });
  });

  /**
   * Handoff is a fact about the machine the CHAT runs on, not about whichever
   * project this tab happens to be bound to. A Work tab unions chats from every
   * machine, so a local chat is routinely viewed from a remote-bound tab — and
   * the cross-machine card used to be disabled purely because of that tab.
   */

  /**
   * The auto-created lane has to be made on the chat's machine: the pinned
   * handoff that follows rejects a lane the runtime it targets has never heard
   * of ("Unknown or unavailable lane").
   */

  it("copies a new chat prompt before session creation failures can lose it", async () => {
    const { writeClipboardText } = installAdeMocks({
      sessions: [],
      createError: new Error("create exploded"),
    });
    seedDrawerStore();

    render(
      <MemoryRouter>
        <AgentChatPane
          laneId="lane-1"
          forceNewSession
        />
      </MemoryRouter>,
    );

    const trigger = await screen.findByRole("button", { name: /^Select model/ });
    const codexLabel = getModelById("openai/gpt-5.5")?.displayName ?? "GPT-5.5";
    fireEvent.pointerDown(trigger, { button: 0 });
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByRole("tab", { name: /^OpenAI$/i }));
    await clickEnabledModelOption(new RegExp(escapeRegExp(codexLabel), "i"));

    const textbox = await screen.findByRole("textbox");
    fireEvent.change(textbox, { target: { value: "Recover this prompt if launch fails." } });
    fireEvent.click(await screen.findByRole("button", { name: "Send" }));

    await waitFor(() => {
      expect(writeClipboardText).toHaveBeenCalledWith("Recover this prompt if launch fails.");
      expect(screen.getByText("create exploded")).toBeTruthy();
    });
  });

  it("logs synchronous session-created callback failures without blocking the first send", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const onSessionCreated = vi.fn(() => {
      throw new Error("callback exploded");
    });
    const { send } = installAdeMocks({ sessions: [] });
    seedDrawerStore();

    try {
      render(
        <MemoryRouter>
          <AgentChatPane
            laneId="lane-1"
            forceNewSession
            onSessionCreated={onSessionCreated}
          />
        </MemoryRouter>,
      );

      const trigger = await screen.findByRole("button", { name: /^Select model/ });
      const codexLabel = getModelById("openai/gpt-5.5")?.displayName ?? "GPT-5.5";

      fireEvent.pointerDown(trigger, { button: 0 });
    fireEvent.click(trigger);
      fireEvent.click(await screen.findByRole("tab", { name: /^OpenAI$/i }));
      await clickEnabledModelOption(new RegExp(escapeRegExp(codexLabel), "i"));

      const textbox = await screen.findByRole("textbox");
      fireEvent.change(textbox, { target: { value: "Keep sending despite callback failure." } });
      fireEvent.click(await screen.findByRole("button", { name: "Send" }));

      await waitFor(() => {
        expect(onSessionCreated).toHaveBeenCalledWith(expect.objectContaining({ id: "created-session" }));
        expect(send).toHaveBeenCalledWith(expect.objectContaining({
          sessionId: "created-session",
          text: "Keep sending despite callback failure.",
        }), tabPin());
      });
      await waitFor(() => {
        expect(consoleError).toHaveBeenCalledWith("notifySessionCreated failed:", expect.any(Error));
      });
    } finally {
      consoleError.mockRestore();
    }
  });

  it("rolls back the created session and auto-created lane when the first draft send fails", async () => {
    const onSessionCreated = vi.fn();
    const { send, createLane, suggestLaneName, deleteChat, deleteLane } = installAdeMocks({
      sessions: [],
      sendError: new Error("send failed"),
    });
    suggestLaneName.mockResolvedValue("failing-draft-lane");
    createLane.mockResolvedValue({
      id: "lane-created",
      name: "failing-draft-lane",
      laneType: "worktree",
      branchRef: "refs/heads/failing-draft-lane",
      worktreePath: "/tmp/project-under-test/failing-draft-lane",
      parentLaneId: "lane-primary",
    });

    renderAutoCreateDraftPane({ onSessionCreated });

    const modelTrigger = await screen.findByRole("button", { name: /^Select model/ });
    const codexLabel = getModelById("openai/gpt-5.5")?.displayName ?? "GPT-5.5";
    fireEvent.pointerDown(modelTrigger, { button: 0 });
    fireEvent.click(modelTrigger);
    fireEvent.click(await screen.findByRole("tab", { name: /^OpenAI$/i }));
    await clickEnabledModelOption(new RegExp(escapeRegExp(codexLabel), "i"));

    fireEvent.click(await screen.findByRole("button", { name: "Select lane" }));
    fireEvent.click(await screen.findByRole("option", { name: /^New lane/i }));

    const textbox = await screen.findByRole("textbox");
    fireEvent.change(textbox, { target: { value: "This first send will fail." } });
    fireEvent.click(await screen.findByRole("button", { name: "Send" }));

    await waitFor(() => {
      expect(send).toHaveBeenCalledWith(expect.objectContaining({
        sessionId: "created-session",
        text: "This first send will fail.",
      }), LOCAL_PROJECT_BINDING);
    });
    await waitFor(() => {
      expect(deleteChat).toHaveBeenCalledWith(
        { sessionId: "created-session" },
        LOCAL_PROJECT_BINDING,
      );
      expect(deleteLane).toHaveBeenCalledWith(
        { laneId: "lane-created", force: true },
        LOCAL_PROJECT_BINDING,
      );
      expect(onSessionCreated).not.toHaveBeenCalled();
    });
  });

  it("merges a failed launch restore into a new draft instead of discarding the restore snapshot", async () => {
    const { createLane, suggestLaneName } = installAdeMocks({
      sessions: [],
      sendError: new Error("send failed"),
    });
    suggestLaneName.mockResolvedValue("failing-draft-lane");
    createLane.mockResolvedValue({
      id: "lane-created",
      name: "failing-draft-lane",
      laneType: "worktree",
      branchRef: "refs/heads/failing-draft-lane",
      worktreePath: "/tmp/project-under-test/failing-draft-lane",
      parentLaneId: "lane-primary",
    });

    renderAutoCreateDraftPane();

    const modelTrigger = await screen.findByRole("button", { name: /^Select model/ });
    const codexLabel = getModelById("openai/gpt-5.5")?.displayName ?? "GPT-5.5";
    fireEvent.pointerDown(modelTrigger, { button: 0 });
    fireEvent.click(modelTrigger);
    fireEvent.click(await screen.findByRole("tab", { name: /^OpenAI$/i }));
    await clickEnabledModelOption(new RegExp(escapeRegExp(codexLabel), "i"));

    fireEvent.click(await screen.findByRole("button", { name: "Select lane" }));
    fireEvent.click(await screen.findByRole("option", { name: /^New lane/i }));

    const textbox = await screen.findByRole("textbox");
    fireEvent.change(textbox, { target: { value: "Failed launch draft." } });
    fireEvent.click(await screen.findByRole("button", { name: "Send" }));

    await waitFor(() => {
      expect(screen.getByText(/Launch failed: send failed/i)).toBeTruthy();
    });

    fireEvent.change(screen.getByRole("textbox"), { target: { value: "New draft stays." } });
    fireEvent.click(screen.getAllByRole("button", { name: "Restore" })[0]);

    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("New draft stays.\n\nFailed launch draft.");
    expect(screen.queryByRole("button", { name: "Restore" })).toBeNull();
  });

  it("deletes an auto-created draft lane when session creation fails", async () => {
    const onSessionCreated = vi.fn();
    const { send, createLane, suggestLaneName, deleteChat, deleteLane } = installAdeMocks({
      sessions: [],
      createError: new Error("create failed"),
    });
    suggestLaneName.mockResolvedValue("session-create-fails");
    createLane.mockResolvedValue({
      id: "lane-created",
      name: "session-create-fails",
      laneType: "worktree",
      branchRef: "refs/heads/session-create-fails",
      worktreePath: "/tmp/project-under-test/session-create-fails",
      parentLaneId: "lane-primary",
    });

    renderAutoCreateDraftPane({ onSessionCreated });

    const modelTrigger = await screen.findByRole("button", { name: /^Select model/ });
    const codexLabel = getModelById("openai/gpt-5.5")?.displayName ?? "GPT-5.5";
    fireEvent.pointerDown(modelTrigger, { button: 0 });
    fireEvent.click(modelTrigger);
    fireEvent.click(await screen.findByRole("tab", { name: /^OpenAI$/i }));
    await clickEnabledModelOption(new RegExp(escapeRegExp(codexLabel), "i"));

    fireEvent.click(await screen.findByRole("button", { name: "Select lane" }));
    fireEvent.click(await screen.findByRole("option", { name: /^New lane/i }));

    const textbox = await screen.findByRole("textbox");
    fireEvent.change(textbox, { target: { value: "This session create will fail." } });
    fireEvent.click(await screen.findByRole("button", { name: "Send" }));

    await waitFor(() => {
      expect(deleteLane).toHaveBeenCalledWith(
        { laneId: "lane-created", force: true },
        LOCAL_PROJECT_BINDING,
      );
      expect(deleteChat).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
      expect(onSessionCreated).not.toHaveBeenCalled();
    });
  });

  it("pins the rollback delete to the originating project's binding", async () => {
    const binding = {
      kind: "local" as const,
      key: "local:/tmp/project-under-test",
      rootPath: "/tmp/project-under-test",
      displayName: "project-under-test",
    };
    const { createLane, suggestLaneName, deleteLane } = installAdeMocks({
      sessions: [],
      sendError: new Error("send failed"),
    });
    suggestLaneName.mockResolvedValue("pinned-rollback-lane");
    createLane.mockResolvedValue({
      id: "lane-created",
      name: "pinned-rollback-lane",
      laneType: "worktree",
      branchRef: "refs/heads/pinned-rollback-lane",
      worktreePath: "/tmp/project-under-test/pinned-rollback-lane",
      parentLaneId: "lane-primary",
    });
    useAppStore.setState({ projectBinding: binding as any });

    renderAutoCreateDraftPane({ projectBinding: binding });

    const modelTrigger = await screen.findByRole("button", { name: /^Select model/ });
    const codexLabel = getModelById("openai/gpt-5.5")?.displayName ?? "GPT-5.5";
    fireEvent.pointerDown(modelTrigger, { button: 0 });
    fireEvent.click(modelTrigger);
    fireEvent.click(await screen.findByRole("tab", { name: /^OpenAI$/i }));
    await clickEnabledModelOption(new RegExp(escapeRegExp(codexLabel), "i"));

    fireEvent.click(await screen.findByRole("button", { name: "Select lane" }));
    fireEvent.click(await screen.findByRole("option", { name: /^New lane/i }));

    const textbox = await screen.findByRole("textbox");
    fireEvent.change(textbox, { target: { value: "Roll back to the right project." } });
    fireEvent.click(await screen.findByRole("button", { name: "Send" }));

    await waitFor(() => {
      // Same project throughout, so the lane is created, the send fails, and the
      // rollback is routed at the captured binding (not the global one).
      expect(deleteLane).toHaveBeenCalledWith({ laneId: "lane-created", force: true }, binding);
    });
  });

  it("restores the Work draft bucket after remount with text, model, and attachment refs", async () => {
    installAdeMocks({ sessions: [] });
    const codexLabel = getModelById("openai/gpt-5.5")?.displayName ?? "GPT-5.5";
    window.localStorage.setItem(composerDraftStorageKeyForTest({
      projectRoot: "/tmp/project-under-test",
      companionStateKey: "draft:lane-1",
    }), JSON.stringify({
      version: 1,
      text: "Persist this Work draft.",
      modelId: "openai/gpt-5.5",
      reasoningEffort: null,
      fastMode: false,
      executionMode: "focused",
      controls: {},
      attachments: [
        { path: "/tmp/project-under-test/spec.md", type: "file" },
        { path: "/tmp/project-under-test/pasted-text.txt", type: "file", intent: "user_prompt" },
      ],
      attachmentOwnerBinding: {
        kind: "local",
        key: "local:/tmp/project-under-test",
        rootPath: "/tmp/project-under-test",
        displayName: "project-under-test",
      },
      contextAttachments: [],
      iosContextItems: [],
      appControlContextItems: [],
      builtInBrowserContextItems: [],
      draftLaunchTargetId: null,
      updatedAt: "2026-05-27T00:00:00.000Z",
    }));

    const firstRender = renderAutoCreateDraftPane();

    expect(await screen.findByDisplayValue("Persist this Work draft.")).toBeTruthy();
    expect(screen.getByText("spec.md")).toBeTruthy();
    expect(await screen.findByRole("button", { name: new RegExp(`Select model \\(current: ${escapeRegExp(codexLabel)}\\)`, "i") })).toBeTruthy();

    firstRender.unmount();
    renderAutoCreateDraftPane();

    expect(await screen.findByDisplayValue("Persist this Work draft.")).toBeTruthy();
    expect(screen.getByText("spec.md")).toBeTruthy();
    expect(screen.getByText("pasted-text.txt")).toBeTruthy();
    await waitFor(() => {
      const stored = JSON.parse(window.localStorage.getItem(composerDraftStorageKeyForTest({
        projectRoot: "/tmp/project-under-test",
        companionStateKey: "draft:lane-1",
      }))!);
      expect(stored.attachmentOwnerBinding).toMatchObject({
        kind: "local",
        key: "local:/tmp/project-under-test",
      });
      expect(stored.attachments).toEqual(expect.arrayContaining([
        { path: "/tmp/project-under-test/spec.md", type: "file" },
        { path: "/tmp/project-under-test/pasted-text.txt", type: "file", intent: "user_prompt" },
      ]));
    });
  });

  // The quick prompt's box stays mounted as it goes from project to project.
  it("keeps each project's draft when the quick prompt's box changes project, and takes the typed text along on a pick", async () => {
    installAdeMocks({ sessions: [] });
    const draftMoveRef = { current: { picking: false, carried: null } };
    const draft = (text: string) => JSON.stringify({
      version: 1, text, modelId: "openai/gpt-5.5", reasoningEffort: null, fastMode: false, executionMode: "focused", controls: {},
      attachments: [], contextAttachments: [], iosContextItems: [], appControlContextItems: [], builtInBrowserContextItems: [],
      draftLaunchTargetId: null, updatedAt: "2026-05-27T00:00:00.000Z",
    });
    for (const [projectRoot, text] of [["/tmp/project-under-test", "Draft A"], ["/tmp/project-b", "Draft B"]] as const) {
      window.localStorage.setItem(composerDraftStorageKeyForTest({ projectRoot, companionStateKey: "draft:lane-1" }), draft(text));
    }
    const show = (rootPath: string) => act(async () => {
      useAppStore.setState({
        project: { rootPath } as any,
        projectBinding: { kind: "local", key: `local:${rootPath}`, rootPath, displayName: rootPath },
      });
    });
    const box = () => document.querySelector<HTMLTextAreaElement>("textarea")!;
    renderAutoCreateDraftPane({
      popupHost: {
        onDraftLaunched: vi.fn(),
        onParallelLaunched: vi.fn(),
        composerHandleRef: { current: null },
        draftMoveRef,
      },
    });
    expect(await screen.findByDisplayValue("Draft A")).toBeTruthy();
    fireEvent.change(box(), { target: { value: "Typed in A" } });

    await show("/tmp/project-b");
    await waitFor(() => expect(box().value).toBe("Draft B"));
    await show("/tmp/project-under-test");
    await waitFor(() => expect(box().value).toBe("Typed in A"));

    draftMoveRef.current = { picking: true, carried: null };
    await show("/tmp/project-b");
    await waitFor(() => expect(box().value).toBe("Draft B\n\nTyped in A"));
    await show("/tmp/project-under-test");
    await waitFor(() => expect(box().value).toBe(""));

    // Project B's saves are refused (storage full): its unsaved words stay, and A keeps its copy of what moved.
    await show("/tmp/project-b");
    const setItem = Storage.prototype.setItem;
    const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) {
      if (key.includes(encodeURIComponent("/tmp/project-b"))) throw new DOMException("full", "QuotaExceededError");
      setItem.call(this, key, value);
    });
    try {
      fireEvent.change(box(), { target: { value: "Unsaved B" } });
      await show("/tmp/project-under-test");
      fireEvent.change(box(), { target: { value: "More from A" } });
      draftMoveRef.current = { picking: true, carried: null };
      await show("/tmp/project-b");
      await waitFor(() => expect(box().value).toBe("Unsaved B\n\nMore from A"));
      expect(window.localStorage.getItem(composerDraftStorageKeyForTest({
        projectRoot: "/tmp/project-under-test", companionStateKey: "draft:work-start",
      }))).toContain("More from A");
    } finally {
      full.mockRestore();
    }
  });

  it("hydrates persisted draft context without keeping screenshot data URLs in storage", async () => {
    installAdeMocks({ sessions: [] });
    const storageKey = composerDraftStorageKeyForTest({
      projectRoot: "/tmp/project-under-test",
      companionStateKey: "draft:lane-1",
    });
    window.localStorage.setItem(storageKey, JSON.stringify({
      version: 1,
      text: "Persisted with visual context.",
      modelId: "openai/gpt-5.5",
      reasoningEffort: null,
      fastMode: false,
      executionMode: "focused",
      controls: {},
      attachments: [],
      contextAttachments: [],
      iosContextItems: [{
        kind: "ios_element",
        id: "ios-context-1",
        componentId: "ContinueButton",
        sourceFile: null,
        sourceLine: null,
        frame: { x: 1, y: 2, width: 3, height: 4 },
        metadata: {},
        accessibilityIdentifier: null,
        screenshotDataUrl: "data:image/png;base64,ios",
        selectedAt: "2026-05-27T00:00:00.000Z",
      }],
      appControlContextItems: [{
        kind: "app_control_element",
        id: "app-context-1",
        provider: "coordinate-fallback",
        componentId: "SendButton",
        sourceFile: null,
        sourceLine: null,
        frame: { x: 1, y: 2, width: 3, height: 4 },
        metadata: {},
        screenshotDataUrl: "data:image/png;base64,app",
        selectedAt: "2026-05-27T00:00:00.000Z",
      }],
      builtInBrowserContextItems: [{
        kind: "built_in_browser_element",
        id: "browser-context-1",
        provider: "cdp",
        componentId: "button.primary",
        url: "https://example.com",
        title: "Example",
        sourceFile: null,
        sourceLine: null,
        frame: { x: 1, y: 2, width: 3, height: 4 },
        pixelFrame: { x: 1, y: 2, width: 3, height: 4 },
        metadata: {},
        screenshotDataUrl: "data:image/png;base64,browser",
        selectedAt: "2026-05-27T00:00:00.000Z",
      }],
      draftLaunchTargetId: null,
      updatedAt: "2026-05-27T00:00:00.000Z",
    }));

    renderAutoCreateDraftPane();

    const textbox = await screen.findByRole("textbox");
    await waitFor(() => {
      expect(textbox.textContent).toContain("Persisted with visual context.");
    });
    await waitFor(() => {
      const raw = window.localStorage.getItem(storageKey);
      expect(raw).toBeTruthy();
      expect(raw).not.toContain("data:image/png;base64");
      const stored = JSON.parse(raw!);
      expect(stored.text.trim()).toBe("Persisted with visual context.");
      expect(stored.iosContextItems[0]).not.toHaveProperty("screenshotDataUrl");
      expect(stored.appControlContextItems[0]).not.toHaveProperty("screenshotDataUrl");
      expect(stored.builtInBrowserContextItems[0].screenshotDataUrl).toBeNull();
    });
  });

  it("saves an edit still inside the save delay when the app quits, unless a newer draft is already saved", async () => {
    installAdeMocks({ sessions: [] });
    const storageKey = composerDraftStorageKeyForTest({
      projectRoot: "/tmp/project-under-test",
      companionStateKey: "draft:work-start",
    });
    const storedText = () => JSON.parse(window.localStorage.getItem(storageKey) ?? "null")?.text ?? null;
    renderAutoCreateDraftPane();
    const textbox = await screen.findByRole("textbox");

    fireEvent.change(textbox, { target: { value: "edited just before Quit" } });
    expect(storedText()).not.toBe("edited just before Quit");
    act(() => {
      window.dispatchEvent(new Event(APP_WILL_QUIT_EVENT));
    });
    expect(storedText()).toBe("edited just before Quit");

    // Another pane on this chat saved a later edit: this pane's older pending
    // edit must not overwrite it when both flush at Quit.
    fireEvent.change(textbox, { target: { value: "older edit in this pane" } });
    const saved = JSON.parse(window.localStorage.getItem(storageKey)!);
    window.localStorage.setItem(storageKey, JSON.stringify({
      ...saved,
      text: "newer edit in another pane",
      updatedAt: new Date(Date.now() + 60_000).toISOString(),
    }));
    act(() => {
      window.dispatchEvent(new Event(APP_WILL_QUIT_EVENT));
    });
    expect(storedText()).toBe("newer edit in another pane");
  });

  it("restores a saved draft whose stored list lost an entry with every token still on its own attachment", async () => {
    installAdeMocks({ sessions: [] });
    const storageKey = composerDraftStorageKeyForTest({
      projectRoot: "/tmp/project-under-test",
      companionStateKey: "draft:lane-1",
    });
    window.localStorage.setItem(storageKey, JSON.stringify({
      version: 1,
      // Saved against all three: the picture is Image #1 and the notes are File #2.
      text: "Mark up [Image #1] using [File #2: notes.md]",
      modelId: "openai/gpt-5.5",
      controls: {},
      attachments: [
        { path: 42, type: "file" },
        { path: "/tmp/project-under-test/shot.png", type: "image" },
        { path: "/tmp/project-under-test/notes.md", type: "file" },
      ],
      attachmentDraftIds: ["gone", "shot", "notes"],
    }));

    renderAutoCreateDraftPane();

    await waitFor(() => {
      const saved = JSON.parse(window.localStorage.getItem(storageKey) ?? "{}") as { text?: string; attachmentDraftIds?: string[] };
      // The malformed entry is gone, with its own id; the notes are now File #1, not plain text.
      expect(saved.attachmentDraftIds).toEqual(["shot", "notes"]);
      expect(saved.text).toBe("Mark up [Image #1] using [File #1: notes.md]");
    });
  });

  it("preserves a replacement draft and same-path reattachment through a delayed remounted send", async () => {
    const { send } = installAdeMocks({ sessions: [] });
    let resolveSend!: () => void;
    send.mockImplementation(() => new Promise<void>((resolve) => {
      resolveSend = resolve;
    }));
    const draftContextTargetId = "remounted-foreground-draft";
    const submittedPrompt = "Fix bug";
    const replacementPrompt = "Fix bug in tests";
    const submittedAttachment = "/tmp/project-under-test/submitted.png";
    const laterAttachment = "/tmp/project-under-test/later.txt";
    const draftStorageKey = composerDraftStorageKeyForTest({
      projectRoot: "/tmp/project-under-test",
      companionStateKey: "draft:work-start",
    });

    const firstPane = renderAutoCreateDraftPane({ draftContextTargetId });
    const modelTrigger = await screen.findByRole("button", { name: /^Select model/ });
    const codexLabel = getModelById("openai/gpt-5.5")?.displayName ?? "GPT-5.5";
    fireEvent.pointerDown(modelTrigger, { button: 0 });
    fireEvent.click(modelTrigger);
    fireEvent.click(await screen.findByRole("tab", { name: /^OpenAI$/i }));
    await clickEnabledModelOption(new RegExp(escapeRegExp(codexLabel), "i"));

    const firstTextbox = await screen.findByRole("textbox");
    fireEvent.change(firstTextbox, { target: { value: submittedPrompt } });
    act(() => {
      window.dispatchEvent(new CustomEvent("ade:agent-chat:add-attachment", {
        detail: {
          draftTargetId: draftContextTargetId,
          attachment: { path: submittedAttachment, type: "file" },
        },
      }));
    });
    expect(await screen.findByText("submitted.png")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(send).toHaveBeenCalled());

    firstPane.unmount();
    const savedBeforeRemount = JSON.parse(window.localStorage.getItem(draftStorageKey) ?? "null");
    savedBeforeRemount.mentionLabels = {
      "@chat:chat-1": "Submitted chat",
      "@chat:chat-2": "Follow-up chat",
    };
    const submittedAttachmentDraftId = savedBeforeRemount.attachmentDraftIds[0];
    window.localStorage.setItem(draftStorageKey, JSON.stringify(savedBeforeRemount));
    const remountedPane = renderAutoCreateDraftPane({ draftContextTargetId });
    const remountedTextbox = await screen.findByDisplayValue(submittedPrompt) as HTMLTextAreaElement;
    remountedTextbox.setSelectionRange(0, submittedPrompt.length);
    fireEvent(remountedTextbox, new InputEvent("beforeinput", {
      bubbles: true,
      inputType: "deleteContentBackward",
    }));
    fireEvent.change(remountedTextbox, { target: { value: "" } });
    remountedTextbox.setSelectionRange(0, 0);
    fireEvent(remountedTextbox, new InputEvent("beforeinput", {
      bubbles: true,
      inputType: "insertText",
      data: replacementPrompt,
    }));
    fireEvent.change(remountedTextbox, { target: { value: replacementPrompt } });
    expect(remountedTextbox.value).toBe(replacementPrompt);

    expect(await screen.findByText("submitted.png")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Remove submitted.png" }));
    act(() => {
      window.dispatchEvent(new CustomEvent("ade:agent-chat:add-attachment", {
        detail: {
          draftTargetId: draftContextTargetId,
          attachment: { path: submittedAttachment, type: "file" },
        },
      }));
    });
    expect(await screen.findByText("submitted.png")).toBeTruthy();
    act(() => {
      window.dispatchEvent(new CustomEvent("ade:agent-chat:add-attachment", {
        detail: {
          draftTargetId: draftContextTargetId,
          attachment: { path: laterAttachment, type: "file" },
        },
      }));
    });
    expect(await screen.findByText("later.txt")).toBeTruthy();

    remountedPane.unmount();
    await act(async () => {
      resolveSend();
    });

    const saved = JSON.parse(window.localStorage.getItem(draftStorageKey) ?? "null");
    expect(saved.text).toBe(replacementPrompt);
    expect(saved.mentionLabels).toEqual({});
    expect(saved.attachments.map((attachment: { path: string }) => attachment.path)).toEqual([submittedAttachment, laterAttachment]);
    expect(saved.attachmentDraftIds).toHaveLength(2);
    expect(saved.attachmentDraftIds[0]).not.toBe(submittedAttachmentDraftId);
  });

  it("clears an unchanged submitted prefix and keeps appended text after a delayed send", async () => {
    const { create, send } = installAdeMocks({ sessions: [] });
    let resolveSend!: () => void;
    send.mockImplementation(() => new Promise<void>((resolve) => {
      resolveSend = resolve;
    }));
    renderAutoCreateDraftPane();

    const modelTrigger = await screen.findByRole("button", { name: /^Select model/ });
    const codexLabel = getModelById("openai/gpt-5.5")?.displayName ?? "GPT-5.5";
    fireEvent.pointerDown(modelTrigger, { button: 0 });
    fireEvent.click(modelTrigger);
    fireEvent.click(await screen.findByRole("tab", { name: /^OpenAI$/i }));
    await clickEnabledModelOption(new RegExp(escapeRegExp(codexLabel), "i"));

    const textbox = await screen.findByRole("textbox") as HTMLTextAreaElement;
    const submittedPrompt = "Send this prompt.";
    const appendedText = " and keep this follow-up";
    fireEvent.change(textbox, { target: { value: submittedPrompt } });
    fireEvent.click(await screen.findByRole("button", { name: "Send" }));
    await waitFor(() => {
      expect(create).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledTimes(1);
    });

    textbox.setSelectionRange(submittedPrompt.length, submittedPrompt.length);
    fireEvent(textbox, new InputEvent("beforeinput", {
      bubbles: true,
      inputType: "insertText",
      data: appendedText,
    }));
    fireEvent.change(textbox, { target: { value: `${submittedPrompt}${appendedText}` } });
    await act(async () => {
      resolveSend();
    });
    await waitFor(() => {
      expect(screen.getByTestId("location").textContent).toContain("created-session");
    });

    const stored = JSON.parse(window.localStorage.getItem(composerDraftStorageKeyForTest({
      projectRoot: "/tmp/project-under-test",
      companionStateKey: "draft:work-start",
    })) ?? "null");
    expect(stored.text).toBe(appendedText);
    expect(create).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("preserves hydrated unsent attachments when an already-ready foreground launch opens on remount", async () => {
    installAdeMocks({ sessions: [] });
    const submittedPrompt = "Send this first prompt.";
    const submittedAttachment = { path: "/tmp/project-under-test/submitted.png", type: "file" as const };
    const laterAttachment = { path: "/tmp/project-under-test/later.txt", type: "file" };
    const draftStorageKey = composerDraftStorageKeyForTest({
      projectRoot: "/tmp/project-under-test",
      companionStateKey: "draft:work-start",
    });
    const updatedAt = "2026-07-27T18:00:00.000Z";
    window.localStorage.setItem(draftStorageKey, JSON.stringify({
      version: 1,
      text: submittedPrompt,
      modelId: "openai/gpt-5.5",
      reasoningEffort: null,
      fastMode: false,
      executionMode: "focused",
      controls: {},
      attachments: [submittedAttachment, laterAttachment],
      attachmentOwnerBinding: null,
      contextAttachments: [],
      iosContextItems: [],
      appControlContextItems: [],
      builtInBrowserContextItems: [],
      draftLaunchTargetId: null,
      updatedAt,
    }));
    const scopeKey = draftLaunchJobsScopeKeyForTest({
      projectBindingKey: LOCAL_PROJECT_BINDING.key,
      laneId: "lane-1",
    });
    const readyLaunchJob = {
      id: "ready-foreground-launch",
      mode: "foreground",
      draftKind: "chat",
      target: "local",
      status: "ready",
      title: "Ready launch after remount",
      laneId: "lane-1",
      laneName: "current-lane",
      sessionId: "created-session",
      namingModelId: null,
      error: null,
      warning: null,
      autoOpen: true,
      createdAtMs: Date.now(),
      snapshot: {
        text: submittedPrompt,
        draft: submittedPrompt,
        modelId: "openai/gpt-5.5",
        reasoningEffort: null,
        fastMode: false,
        cursorCloudServiceTier: null,
        executionMode: "focused",
        interactionMode: "default",
        nativeControls: {
          interactionMode: "default",
          claudePermissionMode: "default",
          codexApprovalPolicy: "on-request",
          codexSandbox: "workspace-write",
          codexConfigSource: "flags",
          opencodePermissionMode: "edit",
          droidPermissionMode: "auto-low",
          musePermissionMode: "onRequest",
          cursorModeId: "agent",
          cursorConfigValues: {},
        },
        attachments: [submittedAttachment],
        contextAttachments: [],
        iosContextItems: [],
        appControlContextItems: [],
        builtInBrowserContextItems: [],
        visualContextPrefix: "",
        visualContextDisplayChips: "",
        isLiteralSlashCommand: false,
      },
    } satisfies DraftLaunchJob;
    useAppStore.setState({
      draftLaunchJobsByScope: {
        [scopeKey]: [readyLaunchJob],
      },
    });

    const rendered = renderAutoCreateDraftPane();
    await waitFor(() => {
      expect(screen.getByTestId("location").textContent).toContain("created-session");
    });
    rendered.unmount();

    const saved = JSON.parse(window.localStorage.getItem(draftStorageKey) ?? "null");
    expect(saved.text).toBe("");
    expect(saved.attachments.map((attachment: { path: string }) => attachment.path)).toEqual([laterAttachment.path]);
  });

  it("ignores duplicate auto-create submits for the same draft while lane creation is pending", async () => {
    const { createLane } = installAdeMocks({ sessions: [] });
    createLane.mockImplementation(() => new Promise(() => {
      // Keep the first launch in-flight so duplicate clicks race the same snapshot.
    }));

    renderAutoCreateDraftPane();

    const modelTrigger = await screen.findByRole("button", { name: /^Select model/ });
    const codexLabel = getModelById("openai/gpt-5.5")?.displayName ?? "GPT-5.5";
    fireEvent.pointerDown(modelTrigger, { button: 0 });
    fireEvent.click(modelTrigger);
    fireEvent.click(await screen.findByRole("tab", { name: /^OpenAI$/i }));
    await clickEnabledModelOption(new RegExp(escapeRegExp(codexLabel), "i"));

    fireEvent.click(await screen.findByRole("button", { name: "Select lane" }));
    fireEvent.click(await screen.findByRole("option", { name: /^New lane/i }));

    const textbox = await screen.findByRole("textbox");
    fireEvent.change(textbox, { target: { value: "Launch once even if clicked twice." } });
    const launchButton = await findBackgroundLaunchRow();
    await act(async () => {
      launchButton.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      launchButton.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });

    await waitFor(() => {
      expect(createLane).toHaveBeenCalledTimes(1);
      expect(screen.getAllByText(/Creating lane for chat/i)).toHaveLength(1);
    });
  });

  it("preserves typed Work draft text when switching between Chat and CLI start modes", async () => {
    installAdeMocks({ sessions: [] });
    const onLaunchCliSession = vi.fn().mockResolvedValue({ sessionId: "terminal-1", ptyId: "pty-1" });

    const view = render(
      <MemoryRouter>
        <AgentChatPane
          laneId="lane-1"
          forceDraftMode
          embeddedWorkLayout
          workDraftKind="chat"
          onLaunchCliSession={onLaunchCliSession}
        />
      </MemoryRouter>,
    );

    const textbox = await screen.findByRole("textbox");
    fireEvent.change(textbox, { target: { value: "Keep this draft while I switch modes." } });

    view.rerender(
      <MemoryRouter>
        <AgentChatPane
          laneId="lane-1"
          forceDraftMode
          embeddedWorkLayout
          workDraftKind="cli"
          onLaunchCliSession={onLaunchCliSession}
        />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("Keep this draft while I switch modes.");
    });
  });

  it("preserves typed Work draft text and attachments when switching target lanes", async () => {
    installAdeMocks({ sessions: [] });
    const draftContextTargetId = "work-draft-under-test";

    const view = render(
      <MemoryRouter>
        <AgentChatPane
          laneId="lane-1"
          forceDraftMode
          embeddedWorkLayout
          draftContextTargetId={draftContextTargetId}
        />
      </MemoryRouter>,
    );

    const textbox = await screen.findByRole("textbox");
    fireEvent.change(textbox, { target: { value: "Keep this draft while I switch lanes." } });
    act(() => {
      window.dispatchEvent(new CustomEvent("ade:agent-chat:add-attachment", {
        detail: {
          draftTargetId: draftContextTargetId,
          attachment: { path: "/tmp/project-under-test/spec.md", type: "file" },
        },
      }));
    });

    expect(await screen.findByText("spec.md")).toBeTruthy();

    view.rerender(
      <MemoryRouter>
        <AgentChatPane
          laneId="lane-2"
          forceDraftMode
          embeddedWorkLayout
          draftContextTargetId={draftContextTargetId}
        />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("Keep this draft while I switch lanes.");
      expect(screen.getByText("spec.md")).toBeTruthy();
    });
  });

  it("cleans up a recovered unfinished parallel launch when the parent draft reopens", async () => {
    const deleteLane = vi.fn().mockResolvedValue(undefined);
    const { parallelLaunchStateGet, parallelLaunchStateSet } = installAdeMocks({
      parallelLaunchState: {
        parentLaneId: "lane-1",
        createdLaneIds: ["lane-child-1"],
        sentLaneIds: [],
        status: "sending",
        updatedAt: "2026-04-23T00:00:00.000Z",
        lastError: null,
      },
    });
    window.ade.lanes.delete = deleteLane as any;

    renderParallelDraftPane();

    await waitFor(() => {
      expect(parallelLaunchStateGet).toHaveBeenCalledWith({
        projectRoot: "/tmp/project-under-test",
        parentLaneId: "lane-1",
      }, LOCAL_PROJECT_BINDING);
      expect(deleteLane).toHaveBeenCalledWith(
        { laneId: "lane-child-1", force: true },
        LOCAL_PROJECT_BINDING,
      );
    });
    expect(parallelLaunchStateSet).toHaveBeenCalledWith({
      projectRoot: "/tmp/project-under-test",
      parentLaneId: "lane-1",
      state: null,
    }, LOCAL_PROJECT_BINDING);
  });

  it("keeps the lanes of a parallel launch still running in another window", async () => {
    const deleteLane = vi.fn().mockResolvedValue(undefined);
    installAdeMocks({
      parallelLaunchState: {
        parentLaneId: "lane-1",
        createdLaneIds: ["lane-child-1"],
        sentLaneIds: [],
        status: "sending",
        updatedAt: "2026-04-23T00:00:00.000Z",
        lastError: null,
      },
    });
    window.ade.lanes.delete = deleteLane as any;
    // The browser's answer while another window holds the lane's launch lock.
    const cleanUpAnswered = vi.fn();
    Object.defineProperty(window.navigator, "locks", {
      configurable: true,
      value: {
        request: async (_name: string, options: unknown, callback?: (lock: unknown) => unknown) => {
          if (!callback) return (options as (lock: unknown) => unknown)({});
          await callback((options as { ifAvailable?: boolean }).ifAvailable ? null : {});
          cleanUpAnswered();
        },
      },
    });
    try {
      renderParallelDraftPane();
      await waitFor(() => expect(cleanUpAnswered).toHaveBeenCalled());
      expect(deleteLane).not.toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(window.navigator, "locks");
    }
  });
});

describe("parallel launch helpers", () => {
  it("force-cleans transient lanes and refreshes lane state after rollback", async () => {
    const deleteLane = vi.fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("Lane has uncommitted changes."));
    const refreshLanes = vi.fn().mockResolvedValue(undefined);
    const onCleanupError = vi.fn();

    const issues = await cleanupTransientParallelLaunchLanes({
      laneIds: ["lane-a", "lane-b"],
      deleteLane,
      refreshLanes,
      onCleanupError,
    });

    expect(deleteLane).toHaveBeenNthCalledWith(1, { laneId: "lane-a", force: true });
    expect(deleteLane).toHaveBeenNthCalledWith(2, { laneId: "lane-b", force: true });
    expect(refreshLanes).toHaveBeenCalledTimes(1);
    expect(onCleanupError).toHaveBeenCalledWith(expect.objectContaining({
      phase: "delete",
      laneId: "lane-b",
    }));
    expect(issues).toEqual([
      expect.objectContaining({
        phase: "delete",
        laneId: "lane-b",
      }),
    ]);
  });

  it("treats already-deleted lanes as cleaned up during rollback retries", async () => {
    const deleteLane = vi.fn().mockRejectedValue(new Error("Lane not found."));
    const refreshLanes = vi.fn().mockResolvedValue(undefined);
    const onCleanupError = vi.fn();

    const issues = await cleanupTransientParallelLaunchLanes({
      laneIds: ["lane-a"],
      deleteLane,
      refreshLanes,
      onCleanupError,
    });

    expect(deleteLane).toHaveBeenCalledWith({ laneId: "lane-a", force: true });
    expect(refreshLanes).toHaveBeenCalledTimes(1);
    expect(onCleanupError).not.toHaveBeenCalled();
    expect(issues).toEqual([]);
  });

  it("formats rollback failures so leaked child lanes are surfaced to the user", () => {
    expect(formatParallelLaunchFailureMessage({
      launchError: "Lane 2 failed to send.",
      cleanupIssues: [
        { phase: "delete", laneId: "lane-a", error: new Error("locked") },
        { phase: "refresh", laneId: null, error: new Error("refresh failed") },
      ],
    })).toBe(
      "Lane 2 failed to send. Cleanup could not delete lane lane-a; lane list refresh also failed. Check the lane list before retrying.",
    );
  });
});

describe("AgentChatPane per-chat runtime routing", () => {
  const emptyHistory = (sessionId: string): AgentChatEventHistorySnapshot => ({
    sessionId,
    events: [],
    truncated: false,
    sessionFound: true,
  });

  const machineA = {
    kind: "local" as const,
    key: "local:/repo-a",
    rootPath: "/repo-a",
    displayName: "Machine A",
  };

  const machineB = {
    kind: "remote" as const,
    key: "remote:target-b:project-b",
    targetId: "target-b",
    runtimeName: "machine-b",
    projectId: "project-b",
    rootPath: "/repo-b",
    displayName: "Machine B",
  };

  function bindWindowToMachineA(options?: { includeMachineB?: boolean; laneOnB?: string }) {
    useAppStore.setState({
      project: { rootPath: "/repo-a", displayName: "Machine A" } as any,
      projectBinding: machineA as any,
      openProjectTabRoots: ["/repo-a"],
      openRemoteProjectTabs: (options?.includeMachineB === false ? [] : [machineB]) as any,
      projectInfoByRoot: { "/repo-a": { rootPath: "/repo-a", displayName: "Machine A" } } as any,
      lanes: [{ id: "lane-a", name: "lane on A" }] as any,
      laneCacheByProject: {
        [machineB.key]: {
          lanes: [{ id: options?.laneOnB ?? "lane-b", name: "lane on B" }],
          laneSnapshots: [],
        },
      } as any,
    });
  }

  function bindWindowToMachineB() {
    useAppStore.setState({
      project: { rootPath: "/repo-b", displayName: "Machine B" } as any,
      projectBinding: machineB as any,
      openProjectTabRoots: ["/repo-a"],
      openRemoteProjectTabs: [machineB] as any,
      projectInfoByRoot: { "/repo-a": { rootPath: "/repo-a", displayName: "Machine A" } } as any,
      lanes: [{ id: "lane-b", name: "lane on B" }] as any,
      laneCacheByProject: {
        [machineA.rootPath]: {
          lanes: [{ id: "lane-a", name: "lane on A" }],
          laneSnapshots: [],
        },
      } as any,
    });
  }

  it("passes the effective remote project binding to prompt stashes when the chat pin is null", async () => {
    bindWindowToMachineB();
    const session = buildSession("chat-on-b", { laneId: "lane-b", title: "Remote-bound chat" });
    installAdeMocks({ sessions: [session], eventHistory: emptyHistory("chat-on-b") });

    renderPane(session);

    await waitFor(() => expect(window.ade.agentChat.drafts.list).toHaveBeenCalledWith(
      machineB,
    ));
    expect(useAppStore.getState().projectBinding).toEqual(machineB);
  });

  it("pins deletion of the selected foreign chat to its owning machine", async () => {
    bindWindowToMachineA();
    const session = buildSession("chat-on-b", { laneId: "lane-b", title: "Foreign chat" });
    const mocks = installAdeMocks({ sessions: [session], eventHistory: emptyHistory("chat-on-b") });
    const confirmSpy = vi.mocked(confirmDialog).mockResolvedValue(true);

    render(
      <MemoryRouter>
        <AgentChatPane
          laneId={session.laneId}
          initialSessionSummary={session}
          onSessionCreated={vi.fn()}
        />
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByRole("button", { name: /Foreign chat/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Delete chat" }));
    await waitFor(() => {
      expect(mocks.deleteChat).toHaveBeenCalledWith(
        { sessionId: "chat-on-b" },
        machineB,
      );
    });
    expect(useAppStore.getState().projectBinding).toEqual(machineA);
    confirmSpy.mockResolvedValue(false);
  });
});

/**
 * Cursor Cloud lives in the composer itself: the machine picker's "Cursor Cloud" row is the
 * whole entry point, the lane picker decides the branch, and the model picker decides the model.
 * There is no separate cloud form and no cloud toggle glyph.
 */

describe("AgentChatPane Cursor Cloud composer mode", () => {
  const CURSOR_MODEL_ID = "cursor/composer-cloud";

  function seedCursorChatCatalog(): string {
    const model = createDynamicCursorCliModelDescriptor("composer-cloud", "Composer Cloud", {
      cursorAvailability: { cli: true, sdk: true },
    });
    rememberWorkPaneCatalog({
      fetchedAt: "2026-05-22T00:00:00.000Z",
      groups: [{
        key: "cursor",
        displayName: "Cursor",
        providers: [{
          key: "cursor",
          displayName: "Cursor",
          badgeColor: "#8B5CF6",
          modelCount: 1,
          subsections: [{
            key: "cursor",
            label: "Cursor",
            models: [{
              id: model.id,
              runtimeModelId: model.providerModelId,
              provider: "cursor",
              providerKey: "cursor",
              groupKey: "cursor",
              displayName: model.displayName,
              isDefault: true,
              isAvailable: true,
              aliases: model.aliases,
              serviceTiers: model.serviceTiers,
              cursorAvailability: model.cursorAvailability,
            }],
          }],
        }],
      }],
    } as AgentChatModelCatalog);
    return model.id;
  }

  function cursorAvailableAiStatus(): AiSettingsStatus {
    return {
      mode: "subscription",
      availableProviders: { claude: false, codex: false, cursor: true, droid: false },
      models: { claude: [], codex: [], cursor: [], droid: [] },
      features: [],
      detectedAuth: [],
      availableModelIds: [CURSOR_MODEL_ID],
      providerConnections: {
        claude: null,
        codex: null,
        cursor: {
          provider: "cursor",
          authAvailable: true,
          runtimeDetected: true,
          runtimeAvailable: true,
          usageAvailable: true,
          path: "/usr/local/bin/cursor-agent",
          blocker: null,
          lastCheckedAt: "2026-05-26T00:00:00.000Z",
          sources: [{ kind: "cli", detected: true, authenticated: true, path: "/usr/local/bin/cursor-agent" }],
        },
        droid: null,
      },
    } as unknown as AiSettingsStatus;
  }

  function installCursorCloudMocks(overrides?: {
    push?: ReturnType<typeof vi.fn>;
    repos?: Array<{ url: string; name?: string }>;
    laneBranch?: string;
  }) {
    const createRun = vi.fn().mockResolvedValue({
      agent: { agentId: "cloud-agent-1", name: "Tidy the cloud composer" },
      run: { runId: "run-1" },
    });
    const openChat = vi.fn().mockResolvedValue({
      sessionId: "cloud-session-1",
      session: buildSession("cloud-session-1", { laneId: "lane-1", provider: "cursor" }),
    });
    const listRepositories = vi.fn().mockResolvedValue(
      overrides?.repos ?? [{ url: "https://github.com/acme/project.git", name: "project" }],
    );
    const push = overrides?.push ?? vi.fn().mockResolvedValue({ operationId: "op-1" });
    const getOriginRemote = vi.fn().mockResolvedValue({
      remoteUrl: "git@github.com:acme/project.git",
      branch: overrides?.laneBranch ?? "current-lane",
    });
    const getOpenPrForBranch = vi.fn().mockResolvedValue(null);
    Object.assign(window.ade.ai, {
      cursorCloudListRepositories: listRepositories,
      cursorCloudCreateRun: createRun,
      cursorCloudOpenChat: openChat,
      cursorCloudWatchMirror: vi.fn().mockResolvedValue(undefined),
      cursorCloudListAgents: vi.fn().mockResolvedValue({ items: [] }),
      cursorCloudGetLaneSecretNames: vi.fn().mockResolvedValue([]),
    });
    Object.assign(window.ade.git, {
      getOriginRemote,
      push,
      getOpenPrForBranch,
    });
    return { createRun, openChat, listRepositories, push, getOriginRemote, getOpenPrForBranch };
  }

  async function selectCursorCloudMachine() {
    if (screen.queryByRole("button", { name: "Send to Cursor Cloud" })) {
      await waitFor(() => expect((screen.getByRole("button", { name: "Send to Cursor Cloud" }) as HTMLButtonElement).disabled).toBe(false));
      return;
    }
    fireEvent.click(await screen.findByRole("button", { name: /Choose machine/ }));
    // Opening the picker refetches repos; the cloud row stays disabled until that
    // settles. Clicking it early is a no-op, which is what flakes "Advanced" /
    // "Send to Cursor Cloud" on slow CI shards.
    await waitFor(() => {
      expect(
        (screen.getByRole("menuitemradio", { name: /Cursor Cloud/ }) as HTMLButtonElement).disabled,
      ).toBe(false);
    });
    fireEvent.click(screen.getByRole("menuitemradio", { name: /Cursor Cloud/ }));
    await screen.findByRole("button", { name: "Send to Cursor Cloud" });
  }

  function renderCursorCloudDraft(
    args?: Parameters<typeof renderAutoCreateDraftPane>[0] & {
      pinnedModelId?: string;
      pinnedReasoningEffort?: string | null;
    },
  ) {
    // Pin the draft to the Cursor chat model the way a returning user's saved launch config does.
    const { pinnedModelId, pinnedReasoningEffort, ...paneArgs } = args ?? {};
    const workDraftKind = paneArgs.workDraftKind ?? "chat";
    const launchConfigKey = [
      "ade.chat.lastLaunchConfig.v1",
      "/tmp/project-under-test",
      "lane-1",
      "standard",
      workDraftKind,
    ].map(encodeURIComponent).join(":");
    window.localStorage.setItem(launchConfigKey, JSON.stringify({
      version: 1,
      modelId: pinnedModelId ?? CURSOR_MODEL_ID,
      reasoningEffort: pinnedReasoningEffort ?? null,
      fastMode: false,
      executionMode: "focused",
      updatedAt: "2026-05-26T12:00:00.000Z",
      controls: {
        interactionMode: "default",
        claudePermissionMode: "default",
        codexApprovalPolicy: "on-request",
        codexSandbox: "workspace-write",
        codexConfigSource: "flags",
        opencodePermissionMode: "edit",
        droidPermissionMode: "auto-low",
        cursorModeId: "agent",
        cursorConfigValues: {},
      },
    }));
    return renderAutoCreateDraftPane(paneArgs);
  }

  const existingCloudLanes = [
    { id: "lane-primary", name: "Primary", laneType: "primary", branchRef: "refs/heads/main", worktreePath: "/tmp/project-under-test" },
    { id: "lane-1", name: "current-lane", laneType: "worktree", branchRef: "refs/heads/current-lane", worktreePath: "/tmp/project-under-test/current-lane", parentLaneId: "lane-primary", tags: ["ade:cloud:cursor"] },
  ];

  beforeEach(() => {
    seedCursorChatCatalog();
  });

  it("creates the lane and pushes its branch before starting a cloud agent on auto-create", async () => {
    const mocks = installAdeMocks({ sessions: [], cursorModels: [{ id: "composer-cloud" }], aiStatus: cursorAvailableAiStatus() });
    const { createRun, push, getOriginRemote } = installCursorCloudMocks({ laneBranch: "ade/new-lane" });
    renderCursorCloudDraft();
    await selectCursorCloudMachine();

    fireEvent.click(await screen.findByRole("button", { name: "Select lane" }));
    fireEvent.click(await screen.findByRole("option", { name: /New cloud lane/i }));

    fireEvent.change(await screen.findByRole("textbox"), { target: { value: "Start something new." } });
    fireEvent.click(await screen.findByRole("button", { name: "Send to Cursor Cloud" }));

    await waitFor(() => expect(createRun).toHaveBeenCalled());
    expect(mocks.createLane).toHaveBeenCalled();
    expect(push).toHaveBeenCalledWith({ laneId: "lane-created" }, tabPin());
    expect(getOriginRemote).toHaveBeenCalledWith({ laneId: "lane-created" }, tabPin());
    expect(createRun).toHaveBeenCalledWith(expect.objectContaining({
      startingRef: "ade/new-lane",
      workOnCurrentBranch: true,
    }), tabPin());
  });

  it("aborts the cloud send when the new branch cannot be pushed", async () => {
    installAdeMocks({ sessions: [], cursorModels: [{ id: "composer-cloud" }], aiStatus: cursorAvailableAiStatus() });
    const push = vi.fn().mockRejectedValue(new Error("remote: permission denied"));
    const { createRun } = installCursorCloudMocks({ push });
    renderCursorCloudDraft();
    await selectCursorCloudMachine();

    fireEvent.click(await screen.findByRole("button", { name: "Select lane" }));
    fireEvent.click(await screen.findByRole("option", { name: /New cloud lane/i }));

    fireEvent.change(await screen.findByRole("textbox"), { target: { value: "Start something new." } });
    fireEvent.click(await screen.findByRole("button", { name: "Send to Cursor Cloud" }));

    // git's stderr is rewritten into one plain sentence before it reaches the banner.
    expect((await screen.findAllByText(/GitHub refused the push/)).length).toBeGreaterThan(0);
    expect(screen.queryByText(/remote: permission denied/)).toBeNull();
    expect(createRun).not.toHaveBeenCalled();
  });

  it("blocks the cloud send when the lane's branch has diverged from origin", async () => {
    installAdeMocks({ sessions: [], cursorModels: [{ id: "composer-cloud" }], aiStatus: cursorAvailableAiStatus() });
    const { createRun, push } = installCursorCloudMocks();
    Object.assign(window.ade.git, {
      getSyncStatus: vi.fn().mockResolvedValue({
        hasUpstream: true,
        upstreamState: "tracking",
        upstreamRef: "origin/current-lane",
        ahead: 2,
        behind: 3,
        diverged: true,
        recommendedAction: "rebase",
      }),
    });
    renderCursorCloudDraft({ lanes: existingCloudLanes });
    await selectCursorCloudMachine();

    fireEvent.change(await screen.findByRole("textbox"), { target: { value: "Try to launch anyway." } });
    fireEvent.click(await screen.findByRole("button", { name: "Send to Cursor Cloud" }));

    expect((await screen.findAllByText(/behind origin and also has local commits/)).length).toBeGreaterThan(0);
    expect(push).not.toHaveBeenCalled();
    expect(createRun).not.toHaveBeenCalled();
  });

  it("aborts an existing-lane cloud send when the push fails even if origin already lists the branch", async () => {
    installAdeMocks({ sessions: [], cursorModels: [{ id: "composer-cloud" }], aiStatus: cursorAvailableAiStatus() });
    const push = vi.fn().mockRejectedValue(new Error("remote: permission denied"));
    const { createRun } = installCursorCloudMocks({ push });
    Object.assign(window.ade.git, {
      getSyncStatus: vi.fn().mockResolvedValue({
        hasUpstream: true,
        upstreamState: "tracking",
        upstreamRef: "origin/current-lane",
        ahead: 2,
        behind: 0,
        diverged: false,
        recommendedAction: "push",
      }),
      listBranches: vi.fn().mockResolvedValue([
        { name: "current-lane", isRemote: false, isCurrent: true, upstream: "origin/current-lane" },
        { name: "origin/current-lane", isRemote: true, isCurrent: false, upstream: null },
      ]),
    });
    renderCursorCloudDraft({ lanes: existingCloudLanes });
    await selectCursorCloudMachine();

    fireEvent.change(await screen.findByRole("textbox"), { target: { value: "Ship the unpushed commits." } });
    fireEvent.click(await screen.findByRole("button", { name: "Send to Cursor Cloud" }));

    // Origin listing the branch is not proof it has these commits; a failed push
    // used to be swallowed and the cloud agent cloned the stale remote.
    expect((await screen.findAllByText(/GitHub refused the push/)).length).toBeGreaterThan(0);
    expect(push).toHaveBeenCalledWith({ laneId: "lane-1" }, tabPin());
    expect(createRun).not.toHaveBeenCalled();
  });

  /**
   * Seed the work pane catalog with a CLI-only Cursor model and nothing else, so the cloud
   * candidate list comes out empty and the auto-switch effect has nothing to switch to.
   */

  function seedCursorCloudCatalogWithNoCloudModel(): string {
    const cliOnly = createDynamicCursorCliModelDescriptor("composer-cli-only", "Composer CLI Only", {
      cursorAvailability: { cli: true, sdk: false },
    });
    rememberWorkPaneCatalog({
      fetchedAt: "2026-05-22T00:00:00.000Z",
      groups: [{
        key: "cursor",
        displayName: "Cursor",
        providers: [{
          key: "cursor",
          displayName: "Cursor",
          badgeColor: "#8B5CF6",
          modelCount: 1,
          subsections: [{
            key: "cursor",
            label: "Cursor",
            models: [{
              id: cliOnly.id,
              runtimeModelId: cliOnly.providerModelId,
              provider: "cursor",
              providerKey: "cursor",
              groupKey: "cursor",
              displayName: cliOnly.displayName,
              isDefault: true,
              isAvailable: true,
              cursorAvailability: cliOnly.cursorAvailability,
            }],
          }],
        }],
      }],
    } as AgentChatModelCatalog);
    return cliOnly.id;
  }

  it("blocks the send instead of running the prompt locally when the cloud model list is empty", async () => {
    // Cloud mode is on, the machine picker reads "Cursor Cloud", and the only Cursor model this
    // machine reports is one Cursor runs on the CLI only. There is nothing to auto-switch to, so
    // the send must be BLOCKED with a reason. Falling through to the local runtime would run the
    // prompt on a machine the user did not choose, with no indication it happened. The reason
    // names the empty catalog, because telling the user to choose another model would point at
    // an empty picker.
    const cliOnlyId = seedCursorCloudCatalogWithNoCloudModel();
    const status = cursorAvailableAiStatus();
    (status as unknown as { availableModelIds: string[] }).availableModelIds = [cliOnlyId];
    installAdeMocks({
      sessions: [],
      cursorModels: [{ id: "composer-cli-only" }],
      aiStatus: status,
    });
    const { createRun } = installCursorCloudMocks();
    const onLaunchCliSession = vi.fn().mockResolvedValue({ sessionId: "terminal-1", ptyId: "pty-1" });
    renderCursorCloudDraft({ workDraftKind: "cli", pinnedModelId: cliOnlyId, onLaunchCliSession });

    await selectCursorCloudMachine();

    const textbox = await screen.findByRole("textbox");
    fireEvent.change(textbox, { target: { value: "This must not run locally." } });

    expect((await screen.findByRole("button", { name: "Send to Cursor Cloud" }) as HTMLButtonElement).disabled).toBe(true);

    // Enter bypasses the disabled button, so it is the path that could silently send locally.
    fireEvent.keyDown(textbox, { key: "Enter" });

    expect((await screen.findAllByText(/Cursor's model list has not loaded yet/)).length).toBeGreaterThan(0);
    expect(screen.queryByText(/Choose a Cursor Cloud model first/)).toBeNull();
    expect(onLaunchCliSession).not.toHaveBeenCalled();
    expect(createRun).not.toHaveBeenCalled();
  });

  it("leaves the draft for the new session even when open-chat fails after create", async () => {
    installAdeMocks({ sessions: [], cursorModels: [{ id: "composer-cloud" }], aiStatus: cursorAvailableAiStatus() });
    const { createRun, openChat } = installCursorCloudMocks();
    createRun.mockResolvedValue({
      agent: {
        agentId: "cloud-agent-1",
        name: "Tidy the cloud composer",
        webUrl: "https://cursor.com/agents?id=cloud-agent-1",
      },
      run: { runId: "run-1" },
    });
    openChat.mockRejectedValue(new Error("Failed to open the cloud chat"));
    renderCursorCloudDraft();
    await selectCursorCloudMachine();

    fireEvent.change(await screen.findByRole("textbox"), { target: { value: "Retry this draft." } });
    fireEvent.click(await screen.findByRole("button", { name: "Send to Cursor Cloud" }));

    await waitFor(() => expect(openChat).toHaveBeenCalled());
    expect(createRun).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/Launch failed/)).toBeNull();
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Send to Cursor Cloud" })).toBeNull();
    });
  });

  it("reuses the cloud idempotency key when create fails", async () => {
    installAdeMocks({ sessions: [], cursorModels: [{ id: "composer-cloud" }], aiStatus: cursorAvailableAiStatus() });
    const { createRun } = installCursorCloudMocks();
    createRun.mockRejectedValue(new Error("Cursor Cloud create failed"));
    renderCursorCloudDraft({ lanes: existingCloudLanes });
    await selectCursorCloudMachine();

    fireEvent.change(await screen.findByRole("textbox"), { target: { value: "Retry this draft." } });
    fireEvent.click(await screen.findByRole("button", { name: "Send to Cursor Cloud" }));

    expect((await screen.findAllByText(/Cursor Cloud create failed/)).length).toBeGreaterThan(0);
    fireEvent.click(await screen.findByRole("button", { name: "Send to Cursor Cloud" }));
    await waitFor(() => expect(createRun).toHaveBeenCalledTimes(2));
    const firstKey = createRun.mock.calls[0]?.[0]?.idempotencyKey;
    const secondKey = createRun.mock.calls[1]?.[0]?.idempotencyKey;
    expect(typeof firstKey).toBe("string");
    expect(firstKey).toBe(secondKey);
  });
});

describe("AgentChatPane draft image attachments keep their place", () => {
  const PROJECT = "/tmp/project-under-test";

  const SHOT = `${PROJECT}/shot.png`;

  const NOTES = `${PROJECT}/notes.md`;

  const attachmentChips = (root: ParentNode = document) =>
    Array.from(root.querySelectorAll<HTMLElement>("[data-composer-chip='attachment']"));

  function addToDraft(scope: { draftTargetId?: string; sessionId?: string }, attachment: { path: string; type: "image" | "file" }) {
    act(() => {
      window.dispatchEvent(new CustomEvent("ade:agent-chat:add-attachment", { detail: { ...scope, attachment } }));
    });
  }

  function readSaved(storageKey: string): { text: string; attachments: Array<{ path: string; type: string }>; attachmentDraftIds: string[] } | null {
    const raw = window.localStorage.getItem(storageKey);
    return raw ? JSON.parse(raw) : null;
  }

  it("puts an unsent send back into an open pane and its saved draft with its attachments and their ids", async () => {
    const session = buildSession("session-1", { title: "First chat" });
    const { send } = installAdeMocks({ sessions: [session] });
    seedDrawerStore();
    let failSend!: (error: Error) => void;
    send.mockImplementation(() => new Promise<void>((_, reject) => {
      failSend = reject;
    }));
    // The chat's own draft key (filed under the chat, not the tab's folder).
    const savedForChat = () => {
      const key = Object.keys(window.localStorage).find((entry) => entry.startsWith("ade.chat.composerDraft") && entry.includes("session-1"));
      return key ? readSaved(key) : null;
    };

    const sender = renderTabbedPane(session);
    addToDraft({ sessionId: "session-1" }, { path: SHOT, type: "image" });
    addToDraft({ sessionId: "session-1" }, { path: NOTES, type: "file" });
    expect(await screen.findByText("notes.md")).toBeTruthy();
    fireEvent.change(await screen.findByRole("textbox"), { target: { value: "Fix [Image #1] per [File #1: notes.md]" } });
    await waitFor(() => expect(attachmentChips()).toHaveLength(2));
    const idsAtSend = attachmentChips().map((chip) => chip.dataset.composerAttachmentId);
    expect(idsAtSend.every((id) => typeof id === "string" && !id.startsWith("path:"))).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(attachmentChips()).toHaveLength(0));

    // The sending pane closes with its send still out; another pane on the chat is open, its box empty.
    sender.unmount();
    const receiver = renderTabbedPane(session);
    await within(receiver.container).findByRole("textbox");
    expect(within(receiver.container).queryByText("notes.md")).toBeNull();
    expect(attachmentChips(receiver.container)).toHaveLength(0);

    await act(async () => {
      failSend(new Error("The chat's machine refused the message."));
    });

    await waitFor(() => {
      const saved = savedForChat();
      expect(saved?.text).toBe("Fix [Image #1] per [File #1: notes.md]");
      expect(saved?.attachments.map((attachment) => attachment.path)).toEqual([SHOT, NOTES]);
      expect(saved?.attachmentDraftIds).toEqual(idsAtSend);
    });
    // The open pane takes words, files and ids at once: each token is a live chip on its own file.
    await waitFor(() => {
      const chips = attachmentChips(receiver.container);
      expect(chips.map((chip) => chip.dataset.composerAttachmentId)).toEqual(idsAtSend);
      expect(chips.map((chip) => chip.dataset.composerAttachmentPath)).toEqual([SHOT, NOTES]);
    });
    expect(within(receiver.container).getByText("notes.md")).toBeTruthy();
  });

  it("brings text, attachments and ids back after a chat switch round trip, even when storage is full", async () => {
    const first = buildSession("session-1", { title: "First chat", lastActivityAt: "2026-03-24T05:57:45.700Z" });
    const second = buildSession("session-2", { title: "Second chat", lastActivityAt: "2026-03-24T05:57:45.600Z" });
    installAdeMocks({ sessions: [first, second] });
    seedDrawerStore();
    // Every draft write fails as a full disk would: only the pane's memory can bring the draft back.
    // jsdom's Storage takes an own `setItem` as an item, so the spy sits on the prototype.
    const realSetItem = Storage.prototype.setItem;
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key: string, value: string) {
      if (key.startsWith("ade.chat.composerDraft")) throw new DOMException("quota", "QuotaExceededError");
      realSetItem.call(this, key, value);
    });
    try {
      renderTabbedPane(first);
      const firstTab = await screen.findByRole("button", { name: /First chat/i });
      const secondTab = await screen.findByRole("button", { name: /Second chat/i });

      addToDraft({ sessionId: "session-1" }, { path: SHOT, type: "image" });
      addToDraft({ sessionId: "session-1" }, { path: NOTES, type: "file" });
      expect(await screen.findByText("notes.md")).toBeTruthy();
      fireEvent.change(await screen.findByRole("textbox"), { target: { value: "Look at [Image #1] first" } });
      await waitFor(() => expect(attachmentChips()).toHaveLength(1));
      const id = attachmentChips()[0]!.dataset.composerAttachmentId;
      expect(id && !id.startsWith("path:")).toBe(true);

      fireEvent.click(secondTab);
      await waitFor(() => {
        expect(attachmentChips()).toHaveLength(0);
        expect(screen.queryByText("notes.md")).toBeNull();
      });
      fireEvent.click(firstTab);

      await waitFor(() => {
        const chips = attachmentChips();
        expect(chips).toHaveLength(1);
        expect(chips[0]!.dataset.composerAttachmentId).toBe(id);
        expect(chips[0]!.dataset.composerAttachmentPath).toBe(SHOT);
      });
      expect(screen.getByText("notes.md")).toBeTruthy();
      expect(attachmentChips()[0]!.parentElement?.textContent).toContain("first");
      // The writes were tried and refused: nothing was saved, so the round trip came from memory.
      expect(setItem.mock.calls.some(([key]) => String(key).startsWith("ade.chat.composerDraft"))).toBe(true);
      expect(Object.keys(window.localStorage).some((key) => key.startsWith("ade.chat.composerDraft"))).toBe(false);
    } finally {
      setItem.mockRestore();
    }
  });

  it("brings back the newer draft, not the older saved copy, when storage fills after a save", async () => {
    const first = buildSession("session-1", { title: "First chat", lastActivityAt: "2026-03-24T05:57:45.700Z" });
    const second = buildSession("session-2", { title: "Second chat", lastActivityAt: "2026-03-24T05:57:45.600Z" });
    installAdeMocks({ sessions: [first, second] });
    seedDrawerStore();
    const savedForFirst = () => {
      const key = Object.keys(window.localStorage).find((entry) => entry.startsWith("ade.chat.composerDraft") && entry.includes("session-1"));
      return key ? readSaved(key) : null;
    };
    renderTabbedPane(first);
    const firstTab = await screen.findByRole("button", { name: /First chat/i });
    const secondTab = await screen.findByRole("button", { name: /Second chat/i });
    fireEvent.change(await screen.findByRole("textbox"), { target: { value: "Old words" } });
    // The first save lands.
    await waitFor(() => expect(savedForFirst()?.text).toBe("Old words"));

    // Then the disk fills: later edits stay in the pane only.
    const realSetItem = Storage.prototype.setItem;
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key: string, value: string) {
      if (key.startsWith("ade.chat.composerDraft")) throw new DOMException("quota", "QuotaExceededError");
      realSetItem.call(this, key, value);
    });
    try {
      addToDraft({ sessionId: "session-1" }, { path: SHOT, type: "image" });
      fireEvent.change(await screen.findByRole("textbox"), { target: { value: "New words [Image #1]" } });
      await waitFor(() => expect(attachmentChips()).toHaveLength(1));

      fireEvent.click(secondTab);
      await waitFor(() => expect(attachmentChips()).toHaveLength(0));
      fireEvent.click(firstTab);

      await waitFor(() => {
        const chips = attachmentChips();
        expect(chips).toHaveLength(1);
        expect(chips[0]!.dataset.composerAttachmentPath).toBe(SHOT);
        expect(chips[0]!.parentElement?.textContent).toContain("New words");
      });
      expect(screen.getByRole("textbox").textContent).not.toContain("Old words");
      // The older copy is still what storage holds: the restore came from memory.
      expect(savedForFirst()?.text).toBe("Old words");
    } finally {
      setItem.mockRestore();
    }
  });
});
