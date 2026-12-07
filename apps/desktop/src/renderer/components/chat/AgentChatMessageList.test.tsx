/* @vitest-environment jsdom */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

import { MemoryRouter, useLocation } from "react-router-dom";

import type {
  AgentChatApprovalDecision,
  AgentChatEventEnvelope,
  AgentChatRecoverCodexTurnArgs,
  AgentChatRecoverCodexTurnResult,
  ComputerUseArtifactView,
  OpenProjectBinding,
} from "../../../shared/types";

import { __resetHostedWebZoomForTests } from "../../lib/webZoom";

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
    Claude: brand(),
    Codex: brand(),
    Cursor: brand(),
    OpenCode: brand(),
    GithubCopilot: brand(),
    Qwen: brand(),
  };
});

import { type ReactElement } from "react";

import {
  AgentChatMessageList,
  resetTranscriptCollapseCacheForTests,
} from "./AgentChatMessageList";

import { resetChatTaskListCardStateForTests } from "./ChatTaskListCard";

import { resetFilesWorkspaceCacheForTests } from "./chatWorkspacePaths";

/**
 * The fold row's readable label: its aria-label without the Show/Hide suffix.
 * The visible row splits each count into a number and a word so a narrow row
 * can drop the word; the accessible name is the full, spaced sentence.
 */

function LocationProbe() {
  const location = useLocation();
  // The machine Files opens on is shown on its own, by key.
  const { filesPin, ...state } = (location.state ?? {}) as { filesPin?: OpenProjectBinding };
  return (
    <div data-testid="location" data-files-pin={filesPin?.key ?? ""}>
      {location.pathname}{location.search}
      {"::"}
      {JSON.stringify(location.state == null ? null : state)}
    </div>
  );
}

/** The chat's machine, as the chat pane passes it. */

const CHAT_PIN: OpenProjectBinding = { kind: "local", key: "local:/repo", rootPath: "/repo", displayName: "repo" };

/** The chat subtree's scope, as the chat pane provides it: work-log strips read their machine from it. */

function renderMessageList(
  events: AgentChatEventEnvelope[],
  options?: {
    assistantLabel?: string;
    initialState?: Record<string, unknown>;
    showStreamingIndicator?: boolean;
    sessionEnded?: boolean;
    sessionId?: string | null;
    scrollMemoryKey?: string | null;
    transcriptCollapseCacheKey?: string | null;
    laneId?: string | null;
    onInsertDraft?: (text: string) => void;
    onRevealChatTerminal?: (terminal: { terminalId: string; ptyId: string; label: string }) => void;
    onApproval?: (itemId: string, decision: AgentChatApprovalDecision, responseText?: string | null, answers?: Record<string, string | string[]>) => void;
    onQuietTurnRecovery?: (args: AgentChatRecoverCodexTurnArgs) => Promise<AgentChatRecoverCodexTurnResult>;
    onRunUnprocessedMessage?: (event: Extract<AgentChatEventEnvelope["event"], { type: "user_message" }>) => void | Promise<void>;
    onRestoreCancelledQueue?: (recoveryId: string) => Promise<boolean>;
    scrollToRowKeyRequest?: { key: string; requestId: number } | null;
    scrollToPromptHistoryRequest?: { eventKey: string; requestId: number } | null;
    hasOlderHistory?: boolean;
    loadingOlderHistory?: boolean;
    olderHistoryError?: string | null;
    onLoadOlderHistory?: () => void;
    onRetryOlderHistory?: () => void;
    onReturnToLatest?: () => void;
    proofArtifacts?: ComputerUseArtifactView[];
    allowLocalProofArtifactProtocol?: boolean;
    onOpenProofDrawer?: (focus?: { label: string; artifactIds: readonly string[] }) => void;
    onOpenTurnSources?: (turnId: string) => void;
    usageLimitResumeActive?: boolean;
    usageLimitResumeTurnId?: string | null;
    sessionProvider?: string | null;
    resolveSpawnedChatProvider?: (sessionId: string) => string | null;
    runtimePin?: OpenProjectBinding | null;
    /** Mount the list inside a host, e.g. a chat shell with a floating composer. */
    wrapList?: (list: ReactElement) => ReactElement;
  },
) {
  const runtimePin = options && "runtimePin" in options ? options.runtimePin ?? null : CHAT_PIN;
  const wrapList = options?.wrapList ?? ((list: ReactElement) => list);
  return render(
    <MemoryRouter initialEntries={[{ pathname: "/", state: options?.initialState }]}>
      {wrapList(<AgentChatMessageList
        events={events}
        usageLimitResumeActive={options?.usageLimitResumeActive}
        usageLimitResumeTurnId={options?.usageLimitResumeTurnId}
        assistantLabel={options?.assistantLabel}
        showStreamingIndicator={options?.showStreamingIndicator}
        sessionEnded={options?.sessionEnded}
        sessionId={options?.sessionId}
        sessionProvider={options?.sessionProvider}
        resolveSpawnedChatProvider={options?.resolveSpawnedChatProvider}
        runtimePin={runtimePin}
        scrollMemoryKey={options?.scrollMemoryKey}
        transcriptCollapseCacheKey={options?.transcriptCollapseCacheKey}
        laneId={options?.laneId}
        onInsertDraft={options?.onInsertDraft}
        onRevealChatTerminal={options?.onRevealChatTerminal}
        onApproval={options?.onApproval as any}
        onQuietTurnRecovery={options?.onQuietTurnRecovery}
        onRunUnprocessedMessage={options?.onRunUnprocessedMessage}
        onRestoreCancelledQueue={options?.onRestoreCancelledQueue}
        scrollToRowKeyRequest={options?.scrollToRowKeyRequest}
        scrollToPromptHistoryRequest={options?.scrollToPromptHistoryRequest}
        hasOlderHistory={options?.hasOlderHistory}
        loadingOlderHistory={options?.loadingOlderHistory}
        olderHistoryError={options?.olderHistoryError}
        onLoadOlderHistory={options?.onLoadOlderHistory}
        onRetryOlderHistory={options?.onRetryOlderHistory}
        onReturnToLatest={options?.onReturnToLatest}
        proofArtifacts={options?.proofArtifacts}
        allowLocalProofArtifactProtocol={options?.allowLocalProofArtifactProtocol}
        onOpenProofDrawer={options?.onOpenProofDrawer}
        onOpenTurnSources={options?.onOpenTurnSources}
      />)}
      <LocationProbe />
    </MemoryRouter>,
  );
}

/**
 * jsdom has no layout, so every box measures 0×0: the minimap rail decides it
 * is inert and `resolveMinimapIndexFromPointer` returns null for every pointer
 * Y. Stub the two boxes the rail actually reads — the list root and its own
 * hit strip.
 */

/**
 * The scroll container reports 0 for both metrics in jsdom, and scroll restore
 * is gated on a non-zero container height measured at MOUNT — too early to
 * stub the node itself. Patch the prototype getters for the timeline pane only.
 */

/** Two user turns, each with a reply — the minimum the rail renders for. */

const originalAde = globalThis.window.ade;

beforeEach(() => {
  resetTranscriptCollapseCacheForTests();
  // Workspace roots are cached per module so several chat surfaces share one
  // IPC read; clear it so each test starts from its own listWorkspaces mock.
  resetFilesWorkspaceCacheForTests();
  globalThis.window.ade = {
    ...(originalAde ?? {}),
    files: {
      ...(originalAde?.files ?? {}),
      listWorkspaces: vi.fn().mockResolvedValue([
        {
          id: "workspace-lane-123",
          kind: "worktree",
          laneId: "lane-123",
          name: "Lane 123",
          rootPath: "/Users/admin/Projects/ADE/.ade/worktrees/fix-codex-chat-67bc1826",
          isReadOnlyByDefault: false,
        },
      ]),
    },
    builtInBrowser: {
      ...(originalAde?.builtInBrowser ?? {}),
      navigate: vi.fn().mockResolvedValue({ tabs: [], activeTabId: null }),
    },
    terminal: {
      ...(originalAde?.terminal ?? {}),
      activeForChat: vi.fn().mockResolvedValue(null),
    },
    localhost: {
      ...(originalAde?.localhost ?? {}),
      probePort: vi.fn().mockResolvedValue(true),
    },
  } as any;
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  resetChatTaskListCardStateForTests();
  if (originalAde === undefined) {
    delete (globalThis.window as any).ade;
  } else {
    globalThis.window.ade = originalAde;
  }
});

describe("AgentChatMessageList transcript rendering", () => {
  it("shows a launch message the host could not deliver as failed-to-send, with the reason on hover", () => {
    renderMessageList([
      {
        sessionId: "session-1",
        timestamp: "2026-03-17T10:00:00.000Z",
        event: {
          type: "user_message",
          text: "Also check the logout",
          messageId: "launch-queued:q1",
          deliveryState: "failed",
          metadata: { launchDeliveryError: "Session is busy." },
        },
      },
    ]);

    const status = screen.getByTestId("user-message-status");
    expect(status.textContent).toBe("Couldn't send — retrying");
    expect(status.getAttribute("data-status-kind")).toBe("launch_retrying");
    expect(screen.getByText("Couldn't send — retrying").getAttribute("title")).toBe("Session is busy.");
  });

  it("merges steer lifecycle updates and can run an unprocessed message next", async () => {
    const onRunUnprocessedMessage = vi.fn().mockResolvedValue(undefined);
    renderMessageList([
      {
        sessionId: "session-1",
        timestamp: "2026-03-17T10:00:00.000Z",
        event: {
          type: "user_message",
          text: "Check the release.",
          steerId: "steer-1",
          deliveryState: "accepted",
          turnId: "turn-1",
        },
      },
      {
        sessionId: "session-1",
        timestamp: "2026-03-17T10:00:01.000Z",
        event: {
          type: "user_message",
          text: "Check the release.",
          steerId: "steer-1",
          deliveryState: "unprocessed",
          turnId: "turn-1",
        },
      },
    ], { onRunUnprocessedMessage });

    expect(screen.getAllByText("Check the release.")).toHaveLength(1);
    const status = screen.getByTestId("user-message-status");
    expect(status.getAttribute("data-status-kind")).toBe("steer_unprocessed");
    expect(status.textContent).toBe("Not steered — turn ended first");
    // The actions sit with the status line under the bubble, not inside it.
    const runNext = screen.getByRole("button", { name: "Run next" });
    expect(runNext.closest(".ade-chat-message-card-user")).toBeNull();
    expect(screen.getByTestId("user-message-status-row").contains(runNext)).toBe(true);
    fireEvent.click(runNext);
    await waitFor(() => {
      expect(onRunUnprocessedMessage).toHaveBeenCalledWith(expect.objectContaining({
        steerId: "steer-1",
        deliveryState: "unprocessed",
      }));
    });
    expect(await screen.findByText("Started as the next turn")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Run next" })).toBeNull();
    expect(screen.getByTestId("user-message-status").textContent).toBe("Started as the next turn");
  });
});

describe("AgentChatMessageList question receipts", () => {
  // The question's controls live in the composer now (see
  // AskQuestionComposer.test.tsx). The transcript keeps only the record.
  const buildStructuredApprovalEvent = (overrides: {
    questions: Array<Record<string, unknown>>;
    options?: Array<Record<string, unknown>>;
  }): AgentChatEventEnvelope => ({
    sessionId: "session-ask",
    timestamp: "2026-04-20T10:00:00.000Z",
    event: {
      type: "approval_request",
      itemId: "approval-ask",
      kind: "tool_call",
      description: "Select plan for branch",
      turnId: "turn-ask",
      detail: {
        request: {
          requestId: "req-ask",
          itemId: "approval-ask",
          source: "ade",
          kind: "structured_question",
          title: "Choose plan",
          description: "Which plan should we follow?",
          questions: overrides.questions,
          ...(overrides.options ? { options: overrides.options } : {}),
          allowsFreeform: true,
          blocking: true,
          canProceedWithoutAnswer: false,
        },
      },
    },
  });

  const planQuestions = [
    {
      id: "plan_choice",
      header: "Plan",
      question: "Which plan should we follow?",
      options: [
        { label: "Rebase", value: "rebase", description: "Fast-forward replay.", recommended: true },
        { label: "Merge", value: "merge", description: "Preserve history." },
      ],
      allowsFreeform: true,
    },
  ];

  const resolvedEvent = (
    resolution: "accepted" | "declined" | "cancelled",
    answers?: Record<string, string | string[]>,
  ): AgentChatEventEnvelope => ({
    sessionId: "session-ask",
    timestamp: "2026-04-20T10:00:05.000Z",
    event: {
      type: "pending_input_resolved",
      itemId: "approval-ask",
      resolution,
      ...(answers ? { answers } : {}),
      turnId: "turn-ask",
    },
  });

  it("records a declined request rather than dropping it", () => {
    renderMessageList([
      buildStructuredApprovalEvent({ questions: planQuestions }),
      resolvedEvent("declined"),
    ]);

    const receipt = screen.getByTestId("answered-question-receipt");
    expect(receipt.textContent ?? "").toContain("declined");
    expect(receipt.textContent ?? "").not.toContain("answered");
  });

  // The answer to an isSecret question never reaches the (durable, synced)
  // resolution event, so there is nothing for the receipt to show.
  it("a secret question's answer is never displayed", () => {
    renderMessageList([
      buildStructuredApprovalEvent({
        questions: [
          { id: "token", header: "Token", question: "Paste the deploy token", isSecret: true, allowsFreeform: true },
        ],
      }),
      resolvedEvent("accepted"),
    ]);

    fireEvent.click(screen.getByTestId("answered-question-receipt-toggle"));
    const receipt = screen.getByTestId("answered-question-receipt");
    expect(receipt.textContent ?? "").toContain("answer hidden");
  });

  it("a declined secret question is unanswered, not hidden", () => {
    renderMessageList([
      buildStructuredApprovalEvent({
        questions: [
          { id: "token", header: "Token", question: "Paste the deploy token", isSecret: true, allowsFreeform: true },
        ],
      }),
      resolvedEvent("declined"),
    ]);

    fireEvent.click(screen.getByTestId("answered-question-receipt-toggle"));
    const detail = screen.getByTestId("answered-question-receipt-detail");
    expect(detail.textContent ?? "").toContain("unanswered");
    expect(detail.textContent ?? "").not.toContain("answer hidden");
  });
});

describe("AgentChatMessageList — the CTO's quiet turns", () => {
  const at = (second: number, event: AgentChatEventEnvelope["event"]): AgentChatEventEnvelope => ({
    sessionId: "cto-1",
    timestamp: `2026-11-24T10:00:${String(second).padStart(2, "0")}.000Z`,
    event,
  });

  it("folds a run of quiet turns into one line, and never folds a person's message", () => {
    const cronWake = (second: number, turnId: string): AgentChatEventEnvelope => at(second, {
      type: "user_message",
      text: "(Check `gh api repos/o/r/commits/main --jq .sha`)",
      turnId,
      metadata: { scheduledWake: { scheduleId: "cron-1", kind: "cron", firedAt: "2026-11-24T10:00:00.000Z", reason: "Watch main" } },
    });
    const quietEnd = (second: number, turnId: string): AgentChatEventEnvelope[] => [
      at(second, { type: "tool_call", tool: "noReply", args: {}, itemId: `q-${turnId}`, turnId }),
      at(second, { type: "done", turnId, status: "completed", quiet: true }),
    ];
    const view = renderMessageList([
      cronWake(1, "w-1"),
      ...quietEnd(2, "w-1"),
      at(3, {
        type: "user_message",
        text: "Fix login (Codex) pushed PR #12",
        turnId: "r-1",
        metadata: { hostContinuation: { reason: "cto_child_report" } },
      }),
      ...quietEnd(4, "r-1"),
      cronWake(5, "w-2"),
      ...quietEnd(6, "w-2"),
      // A person's message the CTO answered with a reaction is quiet too, but stays.
      at(7, { type: "user_message", text: "thanks!", turnId: "p-1" }),
      ...quietEnd(8, "p-1"),
      cronWake(9, "w-3"),
      ...quietEnd(10, "w-3"),
      // What didn't work is news: a quiet turn with a failure stays drawn.
      cronWake(11, "w-4"),
      at(12, { type: "error", message: "Couldn't reach the build server", turnId: "w-4" }),
      ...quietEnd(13, "w-4"),
      // Nor a turn where the CTO replied in words before ending quietly.
      cronWake(14, "w-5"),
      at(15, { type: "text", text: "The release build went green.", turnId: "w-5" }),
      ...quietEnd(16, "w-5"),
    ], { sessionId: "cto-1" });

    const runs = view.container.querySelectorAll("[data-wake-chain]");
    expect([...runs].map((row) => row.textContent)).toEqual([
      expect.stringContaining("3 quiet checks, nothing new"),
      expect.stringContaining("1 quiet check, nothing new"),
    ]);
    expect(view.container.textContent).toContain("thanks!");
    // The failed wake (w-4) and the replied one (w-5) stay drawn.
    expect(view.container.textContent?.split("Watch main").length).toBeGreaterThan(1);
    expect(view.container.textContent).toContain("The release build went green.");

    const shownWakes = view.container.textContent?.split("Watch main").length;
    fireEvent.click(runs[0]!);
    // Open, the run shows its wakes, by the schedule's title rather than its command.
    expect(view.container.textContent?.split("Watch main").length).toBeGreaterThan(shownWakes ?? 0);
    expect(view.container.textContent).not.toContain("gh api repos");
  });
});

/**
 * Paced text reveal (see textReveal.ts). These tests cover the contract the
 * pacing must never break — the store text is always complete, and anything
 * that is not a live, growing tail paints in full immediately. The pacing math
 * itself is covered without rAF in textReveal.test.ts.
 */
