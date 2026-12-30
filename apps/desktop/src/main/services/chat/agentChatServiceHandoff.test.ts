import type { LaneEnvInitProgress } from "../../../shared/types";
import {
  AgentChatCrossMachineHandoffCapsule,
  AgentChatEventEnvelope,
  CODEX_REPLAY_MAX_CHARS,
  COMPACT_REPLAY_HEADER,
  claudeInputText,
  claudeNoticeMessages,
  claudeSdkCreateSessionCompat,
  claudeSdkResumeSessionCompat,
  createHash,
  createScheduledWorkDb,
  createService,
  detectAllAuth,
  enforceCrossMachineForkEncodedBudget,
  fs,
  gunzipFromBase64,
  installClaudeResponseFixture,
  installRealTranscriptParser,
  makeLaneLinearIssue,
  mockState,
  parseAgentChatTranscript,
  path,
  readPersistedChatState,
  runGit,
  spawn,
  stableStringify,
  storedWakeup,
  streamText,
  tmpHomeRoot,
  tmpRoot,
  waitForEvent,
  writeTestTranscriptEnvelopes,
  zlib,
  dedicatedTranscriptPath,
  settleSteppingTimeouts,
} from "./agentChatService.testHarness";
import { describe, expect, it, vi } from "vitest";
import { getMachineProviderInstanceStore } from "../../../../../ade-cli/src/services/providerInstances/providerInstanceStore";
import { crossMachineMoveLock } from "../../../shared/crossMachineMoveLock";
import { setExternalParentRouter, type MovedParentGrant } from "./externalChats";
import { landHandoffGitBundle } from "./handoffGitBundle";
import { openFreshKvDb } from "../../../test/freshKvDb";
import { listDrafts } from "./draftService";
import { accountRepoScopeKey } from "../../../shared/accountSettingsScope";
import { sessionPermissionLevel } from "../../../shared/permissionLadder";
import { SIDE_CHAT_PROVIDERS } from "../../../shared/sideChat";
import { sideChatReadOnlySettings } from "./sideChatService";

const HANDOFF_TEST_SHA = "1234567890abcdef1234567890abcdef12345678";

const HANDOFF_BEHIND_SHA = "0123456789abcdef0123456789abcdef01234567";

const HANDOFF_DIVERGED_SHA = "fedcba9876543210fedcba9876543210fedcba98";


function installCleanCrossMachineGitFixture(
  branchRef = "feature/primary",
  porcelain = "",
  originUrl = "git@github.com:example/ade.git",
) {
  vi.mocked(runGit).mockImplementation(async (args) => {
    const command = args.join(" ");
    if (command === "status --porcelain=v1") return { stdout: porcelain, stderr: "", exitCode: 0 };
    if (command === "symbolic-ref --quiet HEAD") return { stdout: `refs/heads/${branchRef}\n`, stderr: "", exitCode: 0 };
    if (command === "rev-parse HEAD") return { stdout: `${HANDOFF_TEST_SHA}\n`, stderr: "", exitCode: 0 };
    if (command === "rev-parse @{upstream}") return { stdout: `${HANDOFF_TEST_SHA}\n`, stderr: "", exitCode: 0 };
    if (command === "remote get-url origin") return { stdout: `${originUrl}\n`, stderr: "", exitCode: 0 };
    if (args[0] === "ls-remote") return { stdout: `${HANDOFF_TEST_SHA}\trefs/heads/${branchRef}\n`, stderr: "", exitCode: 0 };
    if (args[0] === "check-ref-format") return { stdout: `${branchRef}\n`, stderr: "", exitCode: 0 };
    if (args[0] === "fetch") return { stdout: "", stderr: "", exitCode: 0 };
    if (command === `rev-parse refs/remotes/origin/${branchRef}`) return { stdout: `${HANDOFF_TEST_SHA}\n`, stderr: "", exitCode: 0 };
    if (command === `rev-parse --verify refs/heads/${branchRef}`) return { stdout: "", stderr: "", exitCode: 1 };
    return { stdout: "", stderr: "", exitCode: 0 };
  });
}


function installCrossMachineDestinationLaneGitFixture(options: {
  branchRef?: string;
  laneHead?: string;
  remoteHead?: string;
  dirtyPorcelain?: string;
  ancestorExitCode?: number;
  behindBy?: number;
  expectedReachable?: boolean;
  mergeExitCode?: number;
} = {}) {
  const branchRef = options.branchRef ?? "feature/primary";
  const laneHead = options.laneHead ?? HANDOFF_BEHIND_SHA;
  const remoteHead = options.remoteHead ?? HANDOFF_TEST_SHA;
  let merged = false;
  vi.mocked(runGit).mockImplementation(async (args) => {
    const command = args.join(" ");
    if (command === "status --porcelain=v1") {
      return { stdout: options.dirtyPorcelain ?? "", stderr: "", exitCode: 0 };
    }
    if (command === "remote get-url origin") {
      return { stdout: "git@github.com:example/ade.git\n", stderr: "", exitCode: 0 };
    }
    if (command === "rev-parse HEAD") {
      return { stdout: `${merged ? HANDOFF_TEST_SHA : laneHead}\n`, stderr: "", exitCode: 0 };
    }
    if (command === `rev-parse refs/remotes/origin/${branchRef}`) {
      return { stdout: `${remoteHead}\n`, stderr: "", exitCode: 0 };
    }
    if (command === `rev-parse --verify refs/heads/${branchRef}`) {
      return { stdout: "", stderr: "", exitCode: 1 };
    }
    if (command === `cat-file -e ${HANDOFF_TEST_SHA}^{commit}`) {
      return {
        stdout: "",
        stderr: options.expectedReachable === false ? "missing commit" : "",
        exitCode: options.expectedReachable === false ? 1 : 0,
      };
    }
    if (command === `merge-base --is-ancestor ${laneHead} ${HANDOFF_TEST_SHA}`) {
      return { stdout: "", stderr: "", exitCode: options.ancestorExitCode ?? 0 };
    }
    if (command === `rev-list --count ${laneHead}..${HANDOFF_TEST_SHA}`) {
      return { stdout: `${options.behindBy ?? 3}\n`, stderr: "", exitCode: 0 };
    }
    if (command === `merge --ff-only ${HANDOFF_TEST_SHA}`) {
      const exitCode = options.mergeExitCode ?? 0;
      if (exitCode === 0) merged = true;
      return {
        stdout: exitCode === 0 ? "Fast-forward\n" : "",
        stderr: exitCode === 0 ? "" : "not possible to fast-forward",
        exitCode,
      };
    }
    if (args[0] === "ls-remote") {
      return { stdout: `${HANDOFF_TEST_SHA}\trefs/heads/${branchRef}\n`, stderr: "", exitCode: 0 };
    }
    if (args[0] === "check-ref-format") return { stdout: `${branchRef}\n`, stderr: "", exitCode: 0 };
    if (args[0] === "fetch") return { stdout: "", stderr: "", exitCode: 0 };
    return { stdout: "", stderr: "", exitCode: 0 };
  });
}


function gzipForkContent(content: Buffer | string) {
  const buffer = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
  return {
    contentBase64Gzip: zlib.gzipSync(buffer).toString("base64"),
    uncompressedBytes: buffer.length,
  };
}


function makeForkCapsule(overrides: Partial<AgentChatCrossMachineHandoffCapsule> = {}): AgentChatCrossMachineHandoffCapsule {
  const mainContent = Buffer.from('{"type":"session_meta"}\n', "utf8");
  return {
    version: 1,
    handoffId: "handoff-fork-test-1",
    createdAt: "2026-07-10T12:00:00.000Z",
    source: {
      machineName: "Source Mac",
      sessionId: "source-session",
      provider: "claude",
      model: "claude-sonnet-5",
      title: "Fork handoff",
      laneName: "Feature lane",
      branchRef: "feature/handoff-fork",
      headSha: HANDOFF_TEST_SHA,
      originUrl: "https://github.com/example/ade.git",
    },
    target: { targetModelId: "anthropic/claude-sonnet-5" },
    brief: "Fork handoff — full conversation history transported.",
    artifacts: { fileChanges: [], commands: [], errors: [] },
    linearIssues: [],
    continuationPrompt: "This chat was handed off from another ADE machine. Continue the same task from the handoff brief, verify the destination workspace state, and keep working from the next open action.",
    mode: "fork",
    forkTransport: {
      provider: "claude",
      nativeSessionId: "claude-source-session",
      kind: "claude-jsonl",
      mainFile: {
        name: "claude-source-session.jsonl",
        ...gzipForkContent(mainContent),
      },
    },
    ...overrides,
  };
}

function makeReturnBriefCapsule(args: {
  handoffId: string;
  originalSessionId: string;
  arrivalHandoffId: string;
}): AgentChatCrossMachineHandoffCapsule {
  return {
    version: 1,
    handoffId: args.handoffId,
    createdAt: "2026-07-10T12:00:00.000Z",
    source: {
      machineName: "MacBook",
      machineKey: "machine-b",
      sessionId: "arrived-session",
      provider: "droid",
      model: "droid/custom:claude-sonnet-5-thinking-32000",
      title: "Returned work",
      laneName: "Primary",
      branchRef: "feature/primary",
      headSha: HANDOFF_TEST_SHA,
      originUrl: "https://github.com/example/ade.git",
    },
    target: { targetModelId: "droid/custom:claude-sonnet-5-thinking-32000" },
    brief: "Continue from the returned work.",
    artifacts: { fileChanges: [], commands: [], errors: [] },
    linearIssues: [],
    continuationPrompt: "Continue from the returned work.",
    mode: "brief",
    origin: {
      machineKey: "machine-a",
      machineName: "Mac Studio",
      sessionId: args.originalSessionId,
      laneId: "lane-1",
    },
    returnTo: {
      sessionId: args.originalSessionId,
      laneId: "lane-1",
      arrivalHandoffId: args.arrivalHandoffId,
    },
  };
}

function handoffDb() {
  const values = new Map<string, unknown>();
  const db = {
    all: vi.fn(() => []),
    getJson: vi.fn((key: string) => values.get(key) ?? null),
    setJson: vi.fn((key: string, value: unknown) => values.set(key, structuredClone(value))),
  };
  return { db, values };
}

function seedContinuedCrossMachineMove(
  values: Map<string, unknown>,
  originalSessionId: string,
  targetSessionId = "arrived-session",
  handoffId = "original-handoff",
): void {
  values.set(`agent-chat-cross-machine-move:v1:${originalSessionId}`, {
    record: {
      handoffId,
      state: "continued",
      checkpoint: "marked",
      targetMachineKey: "machine-b",
      targetMachineName: "MacBook",
      mode: "fork",
      targetModelId: "droid/custom:claude-sonnet-5-thinking-32000",
      includeChanges: false,
      requestedBy: "user",
      requestedAt: "2026-07-10T12:00:00.000Z",
      updatedAt: "2026-07-10T12:00:00.000Z",
      reason: null,
      targetLaneId: "lane-b",
      targetSessionId,
      continuedOn: {
        handoffId,
        targetMachineKey: "machine-b",
        targetMachineName: "MacBook",
        targetLaneId: "lane-b",
        targetSessionId,
        continuedAt: "2026-07-10T12:00:00.000Z",
      },
      resumedHere: false,
    },
    request: {},
  });
}


/** Claude writes a thread at its first message; until then there is nothing to fork or move. */
async function startClaudeThread(service: { runSessionTurn: (args: { sessionId: string; text: string }) => Promise<unknown> }, sessionId: string): Promise<void> {
  await service.runSessionTurn({ sessionId, text: "Start." });
}

describe("createAgentChatService", () => {
  describe("handoffSession", () => {
    function createCursorSource(service: ReturnType<typeof createService>["service"]) {
      return service.createSession({
        laneId: "lane-1",
        provider: "cursor",
        model: "composer-2",
        modelId: "cursor/composer-2",
      });
    }

    it("forks a stopped child from saved history without reviving its old provider or changing the source", async () => {
      installRealTranscriptParser();
      const { service, sessionService, laneService } = createService();
      const parent = await service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.5" });
      const source = await service.createSession({
        laneId: parent.laneId, provider: "codex", model: "gpt-5.5", reasoningEffort: "high", codexSandbox: "danger-full-access",
        orchestrationParentSessionId: parent.id, spawnKind: "subagent",
      });
      await service.dispose({ sessionId: source.id });
      const args = {
        sourceSessionId: source.id, mode: "fork" as const, targetModelId: "openai/gpt-5.5",
        reasoningEffort: "low", permissionMode: "plan" as const,
      };
      await expect(service.handoffSession(args)).rejects.toThrow(/no saved conversation/i);
      service.forceDisposeAll();
      const restarted = createService({ sessionService, laneService }).service;
      writeTestTranscriptEnvelopes(source.id, [{
        sessionId: source.id, timestamp: new Date().toISOString(),
        event: { type: "user_message", text: "Continue the interrupted migration.", turnId: "limited" },
      }]);
      const before = { ...sessionService.get(source.id) };
      const metadata = readPersistedChatState(source.id);
      const { session } = await restarted.handoffSession(args);
      expect(session.id).not.toBe(source.id);
      expect(session).toMatchObject({
        provider: "codex", laneId: parent.laneId, reasoningEffort: "low", codexSandbox: "read-only",
        orchestrationParentSessionId: parent.id, spawnKind: "subagent",
      });
      expect(readPersistedChatState(session.id).pendingTranscriptReplay).toContain("Continue the interrupted migration.");
      expect(sessionService.get(source.id)).toEqual(before);
      expect(readPersistedChatState(source.id)).toEqual(metadata);
      expect(mockState.codexRequestPayloads.some((request) => request.method === "thread/fork")).toBe(false);
      mockState.sessions.get(source.id).archivedAt = new Date().toISOString();
      await expect(restarted.handoffSession(args)).rejects.toThrow(/unavailable/i);
      restarted.forceDisposeAll();
    });

    it("rejects handoff while the source chat is still outputting", async () => {
      const { service } = createService();
      const source = await service.createSession({
        laneId: "lane-1",
        provider: "opencode",
        model: "",
        modelId: "opencode/openai/gpt-5.4",
      });
      source.status = "active";

      await expect(
        service.handoffSession({
          sourceSessionId: source.id,
          targetModelId: "opencode/openai/gpt-5.4-mini",
        }),
      ).rejects.toThrow("Wait for the current response to finish before handing off this chat.");
    });

    it("clones chat settings and auto-sends the first handoff prompt", async () => {
      vi.mocked(streamText).mockReturnValue({
        fullStream: (async function* () {
          yield { type: "finish", totalUsage: { inputTokens: 1, outputTokens: 1 } };
        })(),
      } as any);

      const { service, sessionService } = createService();
      const source = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.5",
        modelId: "openai/gpt-5.5",
        sessionProfile: "light",
        reasoningEffort: "high",
        permissionMode: "full-auto",
      });
      source.executionMode = "parallel";
      sessionService.updateMeta({
        sessionId: source.id,
        goal: "Fix the work-tab handoff UI.",
      });
      const sourceRow = mockState.sessions.get(source.id);
      if (sourceRow) {
        sourceRow.summary = "The bug is narrowed to the work-tab header and OpenAI model registry.";
      }

      const result = await service.handoffSession({
        sourceSessionId: source.id,
        targetModelId: "openai/gpt-5.5",
      });

      expect(result.usedFallbackSummary).toBe(true);
      expect(result.session.laneId).toBe(source.laneId);
      expect(result.session.modelId).toBe("openai/gpt-5.5");
      expect(result.session.sessionProfile).toBe("light");
      expect(result.session.reasoningEffort).toBe("high");
      expect(result.session.executionMode).toBe("parallel");

      const transcriptPath = dedicatedTranscriptPath(result.session.id);
      // Wait for the async transcript write to flush (CI runners can be slow)
      await vi.waitFor(() => {
        const transcript = fs.readFileSync(transcriptPath, "utf8");
        expect(transcript).toContain("Chat handoff from previous session");
      }, { timeout: 2000, interval: 50 });
    });

    it("brief handoff creates the new chat in the requested target lane", async () => {
      vi.mocked(streamText).mockReturnValue({
        fullStream: (async function* () {
          yield { type: "finish", totalUsage: { inputTokens: 1, outputTokens: 1 } };
        })(),
      } as any);

      const { service } = createService();
      const source = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.5",
        modelId: "openai/gpt-5.5",
      });

      const result = await service.handoffSession({
        sourceSessionId: source.id,
        targetModelId: "openai/gpt-5.5",
        targetLaneId: "lane-2",
      });

      expect(result.session.laneId).toBe("lane-2");
      expect(result.session.provider).toBe("codex");
      expect(result.session.modelId).toBe("openai/gpt-5.5");
    });

    it("brief handoff rejects an unknown target lane", async () => {
      const { service } = createService();
      const source = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.5",
        modelId: "openai/gpt-5.5",
      });

      await expect(service.handoffSession({
        sourceSessionId: source.id,
        targetModelId: "openai/gpt-5.5",
        targetLaneId: "lane-nope",
      })).rejects.toThrow("Unknown or unavailable lane");
      expect(source.laneId).toBe("lane-1");
      expect(mockState.sessions.size).toBe(1);
    });

    it("fork handoff into a differing target lane uses portable replay instead of a source-worktree native fork", async () => {
      installRealTranscriptParser();
      const { service } = createService();
      const source = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.5",
        modelId: "openai/gpt-5.5",
      });
      source.threadId = "source-thread-1";
      writeTestTranscriptEnvelopes(source.id, [
        { sessionId: source.id, timestamp: "2026-07-10T11:01:00.000Z", event: { type: "user_message", messageId: "m-1", text: "Audit the lane routing.", turnId: "turn-1" } },
        { sessionId: source.id, timestamp: "2026-07-10T11:01:10.000Z", event: { type: "text", messageId: "m-2", text: "Audited lane routing.", turnId: "turn-1" } },
        { sessionId: source.id, timestamp: "2026-07-10T11:01:20.000Z", event: { type: "done", turnId: "turn-1", status: "completed" } },
      ] as AgentChatEventEnvelope[]);

      const beforeRequests = mockState.codexRequestPayloads.length;
      const result = await service.handoffSession({
        sourceSessionId: source.id,
        targetModelId: "openai/gpt-5.5",
        mode: "fork",
        targetLaneId: "lane-2",
      });

      expect(result.session.laneId).toBe("lane-2");
      expect(result.session.threadId ?? null).not.toBe("source-thread-1");
      const methods = mockState.codexRequestPayloads.slice(beforeRequests).map((payload) => String(payload.method ?? ""));
      expect(methods).not.toContain("thread/fork");
      const persisted = readPersistedChatState(result.session.id);
      expect(persisted?.pendingTranscriptReplay).toContain("Audit the lane routing.");
      expect(persisted?.pendingTranscriptReplay).toContain("separate git worktree and branch");

      await expect(service.handoffSession({
        sourceSessionId: source.id,
        targetModelId: "openai/gpt-5.5",
        mode: "fork",
        targetLaneId: "lane-nope",
      })).rejects.toThrow("Unknown or unavailable lane");
    });

    it("does not seed Codex brief handoffs as provider goals", async () => {
      const { service, sessionService } = createService();
      const source = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.5",
        modelId: "openai/gpt-5.5",
      });
      sessionService.updateMeta({
        sessionId: source.id,
        goal: "No Machine State Polish",
      });
      const sourceRow = mockState.sessions.get(source.id);
      if (sourceRow) {
        sourceRow.summary = "Fix the iPhone 17 simulator chat layout handoff.";
      }

      const handoffStart = mockState.codexRequestPayloads.length;
      const result = await service.handoffSession({
        sourceSessionId: source.id,
        targetModelId: "openai/gpt-5.5",
      });

      expect(result.session.provider).toBe("codex");

      const handoffPayloads = mockState.codexRequestPayloads.slice(handoffStart);
      const requestMethods = handoffPayloads.map((payload) => String(payload.method ?? ""));
      const turnStartIndex = requestMethods.indexOf("turn/start");
      expect(turnStartIndex).toBeGreaterThanOrEqual(0);
      expect(requestMethods).not.toContain("thread/goal/set");

      const turnStartRequest = handoffPayloads[turnStartIndex] as {
        params?: { input?: Array<{ text?: unknown }> };
      };
      const inputText = turnStartRequest.params?.input?.map((entry) => String(entry.text ?? "")).join("\n") ?? "";
      expect(inputText).toContain("This message was injected automatically by DAEX during a chat handoff.");
      expect(inputText).toContain("No Machine State Polish");
      expect(mockState.sessions.get(result.session.id)?.goal ?? null).toBeNull();
    });

    it("appends an optional user note to a brief handoff prompt", async () => {
      const { service, sessionService } = createService();
      const source = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.5",
        modelId: "openai/gpt-5.5",
      });
      sessionService.updateMeta({
        sessionId: source.id,
        goal: "No Machine State Polish",
      });

      const handoffStart = mockState.codexRequestPayloads.length;
      const result = await service.handoffSession({
        sourceSessionId: source.id,
        targetModelId: "openai/gpt-5.5",
        handoffNote: "Focus on the collapsed drawer regression before broader cleanup.",
      });

      expect(result.session.provider).toBe("codex");
      const turnStartRequest = mockState.codexRequestPayloads
        .slice(handoffStart)
        .find((payload) => payload.method === "turn/start") as {
          params?: { input?: Array<{ text?: unknown }> };
        } | undefined;
      const inputText = turnStartRequest?.params?.input?.map((entry) => String(entry.text ?? "")).join("\n") ?? "";
      expect(inputText).toContain("## User handoff note");
      expect(inputText).toContain("Focus on the collapsed drawer regression before broader cleanup.");
    });

    it("forks Codex handoff from the source provider thread without injecting a summary prompt", async () => {
      const { service, aiIntegrationService } = createService();
      const source = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.5",
        modelId: "openai/gpt-5.5",
      });
      source.threadId = "source-thread-1";
      mockState.codexResponseOverrides.set("thread/fork", () => ({
        thread: { id: "forked-thread-1" },
      }));

      const handoffStart = mockState.codexRequestPayloads.length;
      const result = await service.handoffSession({
        sourceSessionId: source.id,
        targetModelId: "openai/gpt-5.5",
        mode: "fork",
      });

      expect(result.usedFallbackSummary).toBe(false);
      expect(result.session.provider).toBe("codex");
      expect(result.session.threadId).toBe("forked-thread-1");
      expect(mockState.sessions.get(result.session.id)?.goal ?? null).toBeNull();
      expect(aiIntegrationService.summarizeTerminal).not.toHaveBeenCalledWith(
        expect.objectContaining({ taskType: "handoff_summary" }),
      );
      const handoffPayloads = mockState.codexRequestPayloads.slice(handoffStart);
      expect(handoffPayloads).toEqual(expect.arrayContaining([
        expect.objectContaining({
          method: "thread/goal/clear",
          params: expect.objectContaining({
            threadId: "source-thread-1",
          }),
        }),
        expect.objectContaining({
          method: "thread/fork",
          params: expect.objectContaining({
            threadId: "source-thread-1",
            excludeTurns: true,
          }),
        }),
        expect.objectContaining({
          method: "thread/goal/clear",
          params: expect.objectContaining({
            threadId: "forked-thread-1",
          }),
        }),
      ]));
      expect(handoffPayloads.some((payload) => payload.method === "turn/start")).toBe(false);
    });

    it("forks a Codex chat in a process that has closed before the forked chat resumes", async () => {
      // Codex holds a thread's writer lock in whichever app-server loaded it.
      // A fork run on the source chat's process stays locked there, and the
      // forked chat's own process is refused ("already has an active writer").
      const { service } = createService();
      const source = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.5",
        modelId: "openai/gpt-5.5",
      });
      source.threadId = "source-thread-lock";
      mockState.codexResponseOverrides.set("thread/fork", () => ({ thread: { id: "forked-thread-lock" } }));
      const spawned = vi.mocked(spawn).mock.results.length;

      const result = await service.handoffSession({
        sourceSessionId: source.id,
        targetModelId: "openai/gpt-5.5",
        mode: "fork",
      });

      type FakeProc = { stdin: { write: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn> } };
      const procs = vi.mocked(spawn).mock.results.map((entry) => entry.value as FakeProc);
      const writesTo = (proc: FakeProc) => proc.stdin.write.mock.calls.map((call, index) => ({
        payload: JSON.parse(String(call[0])) as { method?: string; params?: { threadId?: string } },
        order: proc.stdin.write.mock.invocationCallOrder[index]!,
      }));
      const procFor = (method: string, threadId: string) => procs.find((proc) => writesTo(proc).some(
        ({ payload }) => payload.method === method && payload.params?.threadId === threadId,
      ));
      const forkProc = procFor("thread/fork", "source-thread-lock");
      const sourceProc = procFor("thread/goal/clear", "source-thread-lock");
      const forkedChatProc = procFor("thread/goal/clear", "forked-thread-lock");

      expect(result.session.threadId).toBe("forked-thread-lock");
      expect(forkProc, "a process received the fork").toBeDefined();
      expect(procs.indexOf(forkProc!)).toBeGreaterThanOrEqual(spawned);
      expect(forkProc).not.toBe(sourceProc);
      expect(forkProc).not.toBe(forkedChatProc);
      expect(forkProc!.stdin.end).toHaveBeenCalled();
      const forkProcClosedAt = forkProc!.stdin.end.mock.invocationCallOrder[0]!;
      // The forked chat may share an app-server with the source chat, so
      // only its requests that name the forked thread need the lock.
      const forkedThreadRequests = writesTo(forkedChatProc!)
        .filter(({ payload }) => JSON.stringify(payload).includes("forked-thread-lock"));
      expect(forkedThreadRequests.length, "the forked chat used its thread").toBeGreaterThan(0);
      const firstForkedChatRequestAt = Math.min(...forkedThreadRequests.map(({ order }) => order));
      expect(forkProcClosedAt).toBeLessThan(firstForkedChatRequestAt);
    });

    it("runs a native fork as the source chat's account, whatever the default is", async () => {
      // The forked thread lives in the source account's config home, so a
      // fork launched as the default account would resume nothing.
      const work = getMachineProviderInstanceStore().create({ provider: "codex", label: "Work" }).instance;
      const { service } = createService();
      const source = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.5",
        modelId: "openai/gpt-5.5",
        instanceId: work.id,
      });
      source.threadId = "source-thread-account";
      mockState.codexResponseOverrides.set("thread/fork", () => ({ thread: { id: "forked-thread-account" } }));

      const result = await service.handoffSession({
        sourceSessionId: source.id,
        targetModelId: "openai/gpt-5.5",
        mode: "fork",
      });

      expect(result.session.threadId).toBe("forked-thread-account");
      expect((await service.getSessionSummary(result.session.id))?.instanceId).toBe(work.id);
      expect((await service.getSessionSummary(source.id))?.instanceId).toBe(work.id);
    });

    it("cuts off later turns and post-cutoff metadata/artifacts for both fork and brief handoffs", async () => {
      installRealTranscriptParser();
      const { service, sessionService } = createService();
      const source = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.5",
        modelId: "openai/gpt-5.5",
      });
      source.threadId = "source-thread-fork-point";
      sessionService.updateMeta({
        sessionId: source.id,
        title: "POST-CUTOFF-TITLE",
        goal: "POST-CUTOFF-GOAL",
      });
      const sourceRow = mockState.sessions.get(source.id);
      if (sourceRow) {
        sourceRow.summary = "POST-CUTOFF-SUMMARY";
        sourceRow.lastOutputPreview = "POST-CUTOFF-PREVIEW";
      }
      const turn = (turnId: string, minute: number, text: string, command: string): AgentChatEventEnvelope[] => [
        { sessionId: source.id, timestamp: `2026-07-10T11:0${minute}:00.000Z`, event: { type: "user_message", messageId: `${turnId}-user`, text: `${text} question`, turnId } },
        { sessionId: source.id, timestamp: `2026-07-10T11:0${minute}:05.000Z`, event: { type: "command", itemId: `${turnId}-cmd`, command, output: "", status: "completed", exitCode: 0, turnId } },
        { sessionId: source.id, timestamp: `2026-07-10T11:0${minute}:10.000Z`, event: { type: "text", messageId: `${turnId}-reply`, text: `${text} answer`, turnId } },
        { sessionId: source.id, timestamp: `2026-07-10T11:0${minute}:20.000Z`, event: { type: "done", turnId, status: "completed" } },
      ] as AgentChatEventEnvelope[];
      writeTestTranscriptEnvelopes(source.id, [
        ...turn("turn-1", 1, "KEEP-ONE", "npm run keep-check"),
        ...turn("turn-2", 2, "DROP-TWO", "npm run drop-secret-check"),
      ]);

      const forkResult = await service.handoffSession({
        sourceSessionId: source.id,
        targetModelId: "openai/gpt-5.5",
        mode: "fork",
        throughTurnId: "turn-1",
      });

      const targetTranscript = path.join(tmpRoot, ".ade", "transcripts", "chat", `${forkResult.session.id}.jsonl`);
      await vi.waitFor(() => {
        const copied = fs.readFileSync(targetTranscript, "utf8");
        expect(copied).toContain("KEEP-ONE answer");
        expect(copied).not.toContain("DROP-TWO");
      });
      expect(forkResult.laneNamingPrompt ?? "").not.toContain("DROP-TWO");
      expect(forkResult.laneNamingPrompt ?? "").not.toContain("POST-CUTOFF");

      const briefStart = mockState.codexRequestPayloads.length;
      const briefResult = await service.handoffSession({
        sourceSessionId: source.id,
        targetModelId: "openai/gpt-5.5",
        mode: "brief",
        throughTurnId: "turn-1",
      });
      const briefPayloads = mockState.codexRequestPayloads.slice(briefStart);
      const briefTurnStart = briefPayloads.find((payload) => payload.method === "turn/start") as {
        params?: { input?: Array<{ text?: unknown }> };
      } | undefined;
      const briefInput = briefTurnStart?.params?.input?.map((entry) => String(entry.text ?? "")).join("\n") ?? "";
      expect(briefInput).toContain("KEEP-ONE");
      expect(briefInput).toContain("npm run keep-check");
      expect(briefInput).not.toContain("DROP-TWO");
      expect(briefInput).not.toContain("npm run drop-secret-check");
      expect(briefInput).not.toContain("POST-CUTOFF-GOAL");
      expect(briefInput).not.toContain("POST-CUTOFF-SUMMARY");
      expect(briefInput).not.toContain("POST-CUTOFF-TITLE");
      expect(briefInput).not.toContain("POST-CUTOFF-PREVIEW");
      expect(briefResult.laneNamingPrompt ?? "").not.toContain("DROP-TWO");
      expect(briefResult.laneNamingPrompt ?? "").not.toContain("POST-CUTOFF");

      await expect(service.handoffSession({
        sourceSessionId: source.id,
        targetModelId: "openai/gpt-5.5",
        mode: "fork",
        throughTurnId: "turn-missing",
      })).rejects.toThrow(/finished turn/i);
      await expect(service.handoffSession({
        sourceSessionId: source.id,
        targetModelId: "openai/gpt-5.5",
        mode: "brief",
        throughTurnId: "turn-missing",
      })).rejects.toThrow(/finished turn/i);
    });

    /** A lane service whose auto-identity keeps the real rule: it renames only a lane still on the expected name. */
    function installLaneIdentityMutation(laneService: unknown, names: Map<string, string>) {
      const gates: Array<Promise<void>> = [];
      const applyAutoLaneIdentity = vi.fn(async (args: { laneId: string; expectedLaneName: string; laneTitle: string; temporaryBranch: string }) => {
        const gate = gates.shift();
        if (gate) await gate;
        if (names.get(args.laneId) !== args.expectedLaneName) {
          return { laneRenameOutcome: "skipped" as const, branchRenameOutcome: "skipped" as const, branchRef: args.temporaryBranch };
        }
        names.set(args.laneId, args.laneTitle);
        return { laneRenameOutcome: "renamed" as const, branchRenameOutcome: "skipped" as const, branchRef: args.temporaryBranch };
      });
      (laneService as { applyAutoLaneIdentity?: unknown }).applyAutoLaneIdentity = applyAutoLaneIdentity;
      return { applyAutoLaneIdentity, holdNext: (gate: Promise<void>) => gates.push(gate) };
    }

    async function forkIntoMadeLane(service: ReturnType<typeof createService>["service"], sourceText: string) {
      const source = await service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.5", modelId: "openai/gpt-5.5" });
      source.threadId = `source-thread-${source.id}`;
      writeTestTranscriptEnvelopes(source.id, [
        { sessionId: source.id, timestamp: "2026-07-10T11:01:00.000Z", event: { type: "user_message", messageId: "m-1", text: sourceText, turnId: "turn-1" } },
        { sessionId: source.id, timestamp: "2026-07-10T11:01:10.000Z", event: { type: "text", messageId: "m-2", text: "Done.", turnId: "turn-1" } },
        { sessionId: source.id, timestamp: "2026-07-10T11:01:20.000Z", event: { type: "done", turnId: "turn-1", status: "completed" } },
      ] as AgentChatEventEnvelope[]);
      const result = await service.handoffSession({
        sourceSessionId: source.id,
        targetModelId: "openai/gpt-5.5",
        mode: "fork",
        targetLaneId: "lane-2",
        autoNamedTargetLane: { expectedName: "Selected", temporaryBranch: "feature/selected" },
      });
      return result.session;
    }

    it("renames a fork's lane from its first message after an in-flight provisional rename, and keeps a person's rename", async () => {
      installRealTranscriptParser();
      const { service, laneService } = createService();
      const names = new Map([["lane-2", "Selected"]]);
      const { applyAutoLaneIdentity, holdNext } = installLaneIdentityMutation(laneService, names);
      const fork = await forkIntoMadeLane(service, "Audit the lane routing table.");

      let release!: () => void;
      holdNext(new Promise<void>((resolve) => { release = resolve; }));
      const provisional = service.generateAutoLaneIdentity({
        laneId: "lane-2",
        prompt: "Audit the lane routing table",
        modelId: "openai/gpt-5.5",
        fallbackName: "Selected",
        temporaryBranch: "feature/selected",
      });
      await vi.waitFor(() => expect(applyAutoLaneIdentity).toHaveBeenCalledTimes(1));
      // The first message lands while the provisional rename is mid-apply.
      await service.sendMessage({ sessionId: fork.id, text: "Now port the routing table to the mobile app." }, { awaitDispatch: true });
      release();
      const provisionalResult = await provisional;
      expect(provisionalResult.laneRenameOutcome).toBe("renamed");

      await vi.waitFor(() => expect(applyAutoLaneIdentity).toHaveBeenCalledTimes(2));
      const refinement = applyAutoLaneIdentity.mock.calls[1]![0];
      expect(refinement.expectedLaneName).toBe(provisionalResult.laneTitle);
      await vi.waitFor(() => expect(names.get("lane-2")).toBe(refinement.laneTitle));
      expect(refinement.laneTitle).not.toBe(provisionalResult.laneTitle);
      // A renderer call after the first message changes nothing.
      const late = await service.generateAutoLaneIdentity({ laneId: "lane-2", prompt: "Late", modelId: "openai/gpt-5.5", fallbackName: "Selected" });
      expect(late.laneRenameOutcome).toBe("skipped");
      expect(names.get("lane-2")).toBe(refinement.laneTitle);

      // A person renames the next fork's lane before its first message: kept.
      names.set("lane-2", "Selected");
      const second = await forkIntoMadeLane(service, "Fix the flaky upload test.");
      names.set("lane-2", "My own name");
      const callsBefore = applyAutoLaneIdentity.mock.calls.length;
      await service.sendMessage({ sessionId: second.id, text: "Start with the retry path." }, { awaitDispatch: true });
      await vi.waitFor(() => expect(applyAutoLaneIdentity).toHaveBeenCalledTimes(callsBefore + 1));
      await applyAutoLaneIdentity.mock.results[callsBefore]!.value;
      expect(names.get("lane-2")).toBe("My own name");
    });

    it("generateAutoLaneIdentity takes no account or env from its caller", async () => {
      vi.mocked(detectAllAuth).mockResolvedValue([
        { type: "api-key", provider: "openai" },
        { type: "cli-subscription", cli: "codex", authenticated: true },
        { type: "cli-subscription", cli: "claude", authenticated: true },
      ] as any);
      const { service, laneService, aiIntegrationService } = createService();
      installLaneIdentityMutation(laneService, new Map([["lane-2", "Selected"]]));
      const generate = service.generateAutoLaneIdentity as unknown as (args: unknown, extra: unknown) => Promise<unknown>;
      await generate(
        { laneId: "lane-2", prompt: "Audit the lane routing table", modelId: "openai/gpt-5.5", provider: "codex", fallbackName: "Selected" },
        { providerAccount: { instanceId: "smuggled", env: { LEAKED_TOKEN: "secret-value" } }, shouldStop: () => true },
      );
      const calls = vi.mocked(aiIntegrationService.summarizeTerminal).mock.calls as unknown as Array<[unknown]>;
      expect(calls.length).toBeGreaterThan(0);
      for (const [request] of calls) {
        expect(JSON.stringify(request)).not.toContain("secret-value");
        expect(JSON.stringify(request)).not.toContain("smuggled");
      }
    });

    it("seeds local fork history with handoff provenance", async () => {
      installRealTranscriptParser();
      const { service } = createService();
      const source = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.5",
        modelId: "openai/gpt-5.5",
      });
      source.threadId = "source-thread-history";
      const sourceEnvelope: AgentChatEventEnvelope = {
        sessionId: source.id,
        timestamp: "2026-07-10T11:00:00.000Z",
        event: {
          type: "user_message",
          messageId: "source-message-1",
          text: "Preserve this local fork history.",
        },
        provenance: { messageId: "provider-message-1" },
      };
      writeTestTranscriptEnvelopes(source.id, [sourceEnvelope]);
      mockState.codexResponseOverrides.set("thread/fork", { thread: { id: "forked-thread-history" } });

      const result = await service.handoffSession({
        sourceSessionId: source.id,
        targetModelId: "openai/gpt-5.5",
        mode: "fork",
      });

      const targetTranscript = path.join(tmpRoot, ".ade", "transcripts", "chat", `${result.session.id}.jsonl`);
      await vi.waitFor(() => {
        const parsed = fs.readFileSync(targetTranscript, "utf8")
          .split(/\r?\n/)
          .filter(Boolean)
          .map((line) => JSON.parse(line) as AgentChatEventEnvelope);
        expect(parsed).toEqual(expect.arrayContaining([
          expect.objectContaining({
            sessionId: result.session.id,
            provenance: expect.objectContaining({
              messageId: "provider-message-1",
              providerOrigin: "handoff_fork",
              sourceSessionId: source.id,
            }),
          }),
        ]));
      });
    });

    // ADE-122 regression: seeding a fork re-published every historical envelope
    // to live event subscribers, streaming the entire source chat over IPC/sync
    // and stalling the app during the handoff. Seeded history must be durable
    // and readable, but never live-published.
    it("seeds forked history into storage without re-publishing it as live events", async () => {
      installRealTranscriptParser();
      const events: AgentChatEventEnvelope[] = [];
      const { service } = createService({
        onEvent: (event: AgentChatEventEnvelope) => events.push(event),
      });
      const source = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.5",
        modelId: "openai/gpt-5.5",
      });
      source.threadId = "source-thread-live-publish";
      const sourceEnvelopes: AgentChatEventEnvelope[] = Array.from({ length: 4 }, (_, index) => ({
        sessionId: source.id,
        timestamp: `2026-07-10T11:0${index}:00.000Z`,
        event: index % 2 === 0
          ? { type: "user_message", messageId: `seed-user-${index}`, text: `Seed user message ${index}.` }
          : { type: "text", messageId: `seed-assistant-${index}`, text: `Seed assistant reply ${index}.` },
        provenance: { messageId: `provider-message-${index}` },
      }));
      writeTestTranscriptEnvelopes(source.id, sourceEnvelopes);
      mockState.codexResponseOverrides.set("thread/fork", { thread: { id: "forked-thread-live-publish" } });

      const result = await service.handoffSession({
        sourceSessionId: source.id,
        targetModelId: "openai/gpt-5.5",
        mode: "fork",
      });

      const publishedSeeded = events.filter((envelope) =>
        envelope.sessionId === result.session.id
        && (envelope.provenance as { providerOrigin?: string } | undefined)?.providerOrigin === "handoff_fork");
      expect(publishedSeeded).toHaveLength(0);

      const history = await service.getChatEventHistory(result.session.id, { maxEvents: 50 });
      const seededHistory = history.events.filter((envelope) =>
        (envelope.provenance as { providerOrigin?: string } | undefined)?.providerOrigin === "handoff_fork");
      expect(seededHistory).toHaveLength(sourceEnvelopes.length);

      const targetTranscript = path.join(tmpRoot, ".ade", "transcripts", "chat", `${result.session.id}.jsonl`);
      await vi.waitFor(() => {
        const parsed = fs.readFileSync(targetTranscript, "utf8")
          .split(/\r?\n/)
          .filter(Boolean)
          .map((line) => JSON.parse(line) as AgentChatEventEnvelope);
        const seededLines = parsed.filter((envelope) =>
          (envelope.provenance as { providerOrigin?: string } | undefined)?.providerOrigin === "handoff_fork");
        expect(seededLines).toHaveLength(sourceEnvelopes.length);
      });
    });


    it("forks a Droid chat and resumes the forked session id", async () => {
      const { service, aiIntegrationService } = createService();
      const source = await service.createSession({
        laneId: "lane-1",
        provider: "droid",
        model: "custom:claude-sonnet-5-thinking-32000",
        modelId: "droid/custom:claude-sonnet-5-thinking-32000",
      });
      await service.sendMessage({
        sessionId: source.id,
        text: "hi",
      }, { awaitDispatch: true });
      await vi.waitFor(() => {
        expect(source.status).toBe("idle");
      });
      const sourcePooled = mockState.droidPooled;

      const result = await service.handoffSession({
        sourceSessionId: source.id,
        targetModelId: "droid/custom:claude-sonnet-5-thinking-32000",
        mode: "fork",
      });
      const persisted = readPersistedChatState(result.session.id);

      expect(result.usedFallbackSummary).toBe(false);
      expect(result.session.provider).toBe("droid");
      expect(sourcePooled.request).toHaveBeenCalledWith("fork_session");
      expect(persisted.droidSdkSessionId).toEqual(expect.stringMatching(/^droid-forked-/));
      expect(aiIntegrationService.summarizeTerminal).not.toHaveBeenCalledWith(
        expect.objectContaining({ taskType: "handoff_summary" }),
      );
    });

    it("forks a Cursor chat onto a fresh agent replaying the full source transcript", async () => {
      process.env.CURSOR_API_KEY = "cursor-test-key";
      const { service, aiIntegrationService } = createService();
      const source = await createCursorSource(service);
      await service.sendMessage({
        sessionId: source.id,
        text: "Investigate the flaky migration test.",
      }, { awaitDispatch: true });
      await vi.waitFor(() => {
        expect(source.status).toBe("idle");
      });
      const sourcePersisted = readPersistedChatState(source.id);
      expect(sourcePersisted.cursorSdkAgentId).toBe("cursor-sdk-agent-1");

      const result = await service.handoffSession({
        sourceSessionId: source.id,
        targetModelId: "cursor/composer-2",
        mode: "fork",
      });
      const persisted = readPersistedChatState(result.session.id);

      expect(result.usedFallbackSummary).toBe(false);
      expect(result.session.provider).toBe("cursor");
      expect(result.session.id).not.toBe(source.id);
      // Cursor threads cannot be resumed twice: the fork must start agentless.
      expect(persisted.cursorSdkAgentId).toBeUndefined();
      expect(sourcePersisted.recentConversationEntries?.length).toBeGreaterThan(0);
      // The tail is rebuilt by the shared fork path's transcript import, so the
      // Cursor seeding must not copy the entries as well — that doubled it.
      expect(persisted.recentConversationEntries ?? []).toEqual([]);
      // Cursor has no fork API, so the fork carries the whole conversation as a
      // transcript replay rather than a 20-line tail.
      expect(persisted.pendingTranscriptReplay).toContain(COMPACT_REPLAY_HEADER);
      expect(persisted.pendingTranscriptReplay).toContain("Investigate the flaky migration test.");
      expect(result.replayFork).toBeUndefined();
      // No brief was generated — fork carries the conversation, not a summary.
      expect(aiIntegrationService.summarizeTerminal).not.toHaveBeenCalledWith(
        expect.objectContaining({ taskType: "handoff_summary" }),
      );
    });

    it("forks a Cursor chat onto another provider by replaying the full transcript", async () => {
      process.env.CURSOR_API_KEY = "cursor-test-key";
      const { service, aiIntegrationService } = createService();
      const source = await createCursorSource(service);
      await service.sendMessage({
        sessionId: source.id,
        text: "Keep the banner aligned with the composer.",
      }, { awaitDispatch: true });
      await vi.waitFor(() => {
        expect(source.status).toBe("idle");
      });

      const result = await service.handoffSession({
        sourceSessionId: source.id,
        targetModelId: "openai/gpt-5.5",
        mode: "fork",
      });
      const persisted = readPersistedChatState(result.session.id);

      expect(result.usedFallbackSummary).toBe(false);
      expect(result.session.provider).toBe("codex");
      expect(persisted.pendingTranscriptReplay).toContain("Keep the banner aligned with the composer.");
      expect(persisted.pendingTranscriptReplay).toContain(COMPACT_REPLAY_HEADER);
      expect(aiIntegrationService.summarizeTerminal).not.toHaveBeenCalledWith(
        expect.objectContaining({ taskType: "handoff_summary" }),
      );
    });

    it("caps a Cursor-to-Codex replay below the app-server input limit", async () => {
      const CODEX_APP_SERVER_INPUT_MAX_CHARS = 1_048_576;
      installRealTranscriptParser();
      const { service } = createService();
      const source = await createCursorSource(service);
      writeTestTranscriptEnvelopes(source.id, [
        {
          sessionId: source.id,
          sequence: 1,
          timestamp: "2026-07-10T11:00:00.000Z",
          event: { type: "user_message", text: `oldest ${"o".repeat(600_000)}` },
        },
        {
          sessionId: source.id,
          sequence: 2,
          timestamp: "2026-07-10T11:01:00.000Z",
          event: { type: "user_message", text: `newest ${"n".repeat(600_000)}` },
        },
      ]);

      const result = await service.handoffSession({
        sourceSessionId: source.id,
        targetModelId: "openai/gpt-5.5",
        mode: "fork",
      });
      const persisted = readPersistedChatState(result.session.id);

      expect(result.replayFork?.truncated).toBe(true);
      expect(persisted.pendingTranscriptReplay?.length).toBeLessThanOrEqual(CODEX_REPLAY_MAX_CHARS);
      expect(persisted.pendingTranscriptReplay).toContain("newest");
      expect(persisted.pendingTranscriptReplay).not.toContain("oldest");

      await service.sendMessage({
        sessionId: result.session.id,
        text: `Continue from the replay. ${"f".repeat(500_000)}`,
      }, { awaitDispatch: true });
      const turnStart = await vi.waitFor(() => {
        const payload = mockState.codexRequestPayloads
          .slice()
          .reverse()
          .find((candidate) => candidate.method === "turn/start");
        expect(payload).toBeDefined();
        return payload as {
          params?: { input?: Array<{ text?: unknown }> };
        };
      });
      const textInputs = turnStart?.params?.input
        ?.flatMap((entry) => typeof entry.text === "string" ? [entry.text] : []) ?? [];
      const replayInputChars = textInputs.reduce((total, text) => total + text.length, 0);
      expect(replayInputChars).toBeLessThanOrEqual(CODEX_APP_SERVER_INPUT_MAX_CHARS);
      expect(textInputs.join("\n")).toContain("Continue from the replay.");
    });

    it("says how much of the handoff the target model received", async () => {
      installRealTranscriptParser();
      const events: AgentChatEventEnvelope[] = [];
      const { service } = createService({
        onEvent: (event: AgentChatEventEnvelope) => events.push(event),
      });
      const source = await createCursorSource(service);
      writeTestTranscriptEnvelopes(source.id, [1, 2, 3].map((sequence) => ({
        sessionId: source.id,
        sequence,
        timestamp: `2026-07-10T11:0${sequence}:00.000Z`,
        event: { type: "user_message", text: `turn ${sequence} ${"t".repeat(950_000)}` },
      })) as AgentChatEventEnvelope[]);

      const result = await service.handoffSession({
        sourceSessionId: source.id,
        targetModelId: "anthropic/claude-sonnet-5",
        mode: "fork",
      });

      expect(result.replayFork).toMatchObject({
        truncated: true,
        keptTurnCount: 1,
        truncatedTurnCount: 2,
      });
      const notice = events.find((entry) => entry.sessionId === result.session.id
        && entry.event.type === "system_notice"
        && typeof (entry.event as { message?: unknown }).message === "string"
        && (entry.event as { message: string }).message.startsWith("Handoff carried"));
      expect(notice?.event).toMatchObject({ noticeKind: "info" });
      expect((notice?.event as { message: string }).message).toMatch(
        /^Handoff carried the newest 1 of 3 turns, about \d+% of .+'s context\. Older turns are in the original chat\.$/,
      );
    });

    it("retries a too-long handoff replay once with half the transcript", async () => {
      installRealTranscriptParser();
      const events: AgentChatEventEnvelope[] = [];
      const setPermissionMode = vi.fn().mockResolvedValue(undefined);
      let resolveRetrySent: () => void = () => {};
      const retrySent = new Promise<void>((resolve) => { resolveRetrySent = resolve; });
      let promptsSeen = 0;
      const send = vi.fn(async (message: unknown) => {
        if (claudeInputText(message).includes("Continue from the replay.")) {
          promptsSeen += 1;
          if (promptsSeen >= 2) resolveRetrySent();
        }
      });
      let streamCall = 0;
      const stream = vi.fn(() => (async function* () {
        streamCall += 1;
        if (streamCall === 1) {
          yield { type: "system", subtype: "init", session_id: "sdk-replay-overflow", slash_commands: [] };
          return;
        }
        if (streamCall === 2) {
          yield {
            type: "result",
            subtype: "error_during_execution",
            is_error: true,
            terminal_reason: "prompt_too_long",
            errors: ["prompt is too long for this context window"],
            usage: { input_tokens: 1, output_tokens: 0 },
          };
          await new Promise<void>(() => {});
          return;
        }
        // The retry runs on a fresh provider session, not the one that just
        // rejected the prompt.
        yield { type: "system", subtype: "init", session_id: "sdk-replay-overflow-2", slash_commands: [] };
        await retrySent;
        yield { type: "result", subtype: "success", is_error: false, usage: { input_tokens: 1, output_tokens: 1 } };
        await new Promise<void>(() => {});
      })());
      vi.mocked(claudeSdkCreateSessionCompat).mockReturnValue({
        send,
        stream,
        close: vi.fn(),
        sessionId: "sdk-replay-overflow",
        setPermissionMode,
      } as any);

      const onChatHandoffReplay = vi.fn();
      const { service } = createService({
        onEvent: (event: AgentChatEventEnvelope) => events.push(event),
        onChatHandoffReplay,
      });
      const source = await createCursorSource(service);
      writeTestTranscriptEnvelopes(source.id, [1, 2, 3, 4].map((sequence) => ({
        sessionId: source.id,
        sequence,
        timestamp: `2026-07-10T11:0${sequence}:00.000Z`,
        event: { type: "user_message", text: `turn ${sequence} ${"t".repeat(20_000)}` },
      })) as AgentChatEventEnvelope[]);

      const result = await service.handoffSession({
        sourceSessionId: source.id,
        targetModelId: "anthropic/claude-sonnet-5",
        mode: "fork",
      });
      expect(readPersistedChatState(result.session.id).pendingTranscriptReplay)
        .toContain(COMPACT_REPLAY_HEADER);
      onChatHandoffReplay.mockClear();

      const streamCallsBeforeOverflow = stream.mock.calls.length;
      await service.sendMessage({
        sessionId: result.session.id,
        text: "Continue from the replay.",
      }, { awaitDispatch: true });

      const prompts = await vi.waitFor(() => {
        const texts = send.mock.calls
          .map(([message]) => claudeInputText(message))
          .filter((text) => text.includes("Continue from the replay."));
        expect(texts).toHaveLength(2);
        return texts;
      }, { timeout: 5_000 });

      // Half the budget, so the second attempt carries strictly less history.
      expect(prompts[1]!.length).toBeLessThan(prompts[0]!.length);
      // Re-sending onto the session that just rejected the prompt would fail
      // the same way; the retry needs a fresh one.
      expect(stream.mock.calls.length).toBeGreaterThan(streamCallsBeforeOverflow);
      // A single-exchange handoff cannot be compacted; asking would have earned
      // "Not enough messages to compact" and a notice that lied.
      expect(send.mock.calls.map(([message]) => claudeInputText(message))).not.toContain("/compact");
      // The retry re-sends the same message; it must not appear twice in the chat.
      expect(events.filter((entry) => entry.sessionId === result.session.id
        && entry.event.type === "user_message"
        && (entry.event as { text?: string }).text === "Continue from the replay.")).toHaveLength(1);
      expect(claudeNoticeMessages(events).some((message) =>
        /^That was too long for .+\. DAEX is sending your message again with the newest \d+ turns? of the handoff\.$/.test(message)))
        .toBe(true);
      // One coarse product fact when the retry lands, and only then.
      await vi.waitFor(() => {
        expect(onChatHandoffReplay).toHaveBeenCalledWith({
          sessionId: result.session.id,
          outcome: "retried",
          provider: "claude",
        });
      }, { timeout: 5_000 });
      expect(onChatHandoffReplay).toHaveBeenCalledTimes(1);
    });

    it("repairs a chat already stuck on an oversized replay", async () => {
      installRealTranscriptParser();
      const events: AgentChatEventEnvelope[] = [];
      const setPermissionMode = vi.fn().mockResolvedValue(undefined);
      const gate = () => {
        let resolve: () => void = () => {};
        const promise = new Promise<void>((r) => { resolve = r; });
        return { promise, resolve };
      };
      const secondSent = gate();
      const retrySent = gate();
      let secondSends = 0;
      const send = vi.fn(async (message: unknown) => {
        if (!claudeInputText(message).includes("second message")) return;
        secondSends += 1;
        if (secondSends === 1) secondSent.resolve();
        else retrySent.resolve();
      });
      let streamCall = 0;
      let retryServed = false;
      const stream = vi.fn(() => (async function* () {
        streamCall += 1;
        if (streamCall === 1) {
          yield { type: "system", subtype: "init", session_id: "sdk-stuck-replay", slash_commands: [] };
          return;
        }
        if (streamCall === 2) {
          // The first turn swallows the oversized replay and succeeds, so no
          // in-memory replay record survives into the next message.
          yield { type: "result", subtype: "success", is_error: false, usage: { input_tokens: 1, output_tokens: 1 } };
          await secondSent.promise;
          yield {
            type: "result",
            subtype: "error_during_execution",
            is_error: true,
            terminal_reason: "prompt_too_long",
            errors: ["prompt is too long for this context window"],
            usage: { input_tokens: 1, output_tokens: 0 },
          };
          await new Promise<void>(() => {});
          return;
        }
        yield { type: "system", subtype: "init", session_id: "sdk-stuck-replay-2", slash_commands: [] };
        await retrySent.promise;
        if (!retryServed) {
          retryServed = true;
          yield { type: "result", subtype: "success", is_error: false, usage: { input_tokens: 1, output_tokens: 1 } };
        }
        await new Promise<void>(() => {});
      })());
      vi.mocked(claudeSdkCreateSessionCompat).mockReturnValue({
        send,
        stream,
        close: vi.fn(),
        sessionId: "sdk-stuck-replay",
        setPermissionMode,
      } as any);

      const { service } = createService({
        onEvent: (event: AgentChatEventEnvelope) => events.push(event),
      });
      const source = await createCursorSource(service);
      writeTestTranscriptEnvelopes(source.id, [1, 2, 3, 4].map((sequence) => ({
        sessionId: source.id,
        sequence,
        timestamp: `2026-07-10T11:0${sequence}:00.000Z`,
        event: { type: "user_message", text: `turn ${sequence} ${"t".repeat(20_000)}` },
      })) as AgentChatEventEnvelope[]);

      const result = await service.handoffSession({
        sourceSessionId: source.id,
        targetModelId: "anthropic/claude-sonnet-5",
        mode: "fork",
      });
      // The durable marker is what makes the repair possible one turn later.
      expect(readPersistedChatState(result.session.id).transcriptReplayOrigin)
        .toMatchObject({ sourceSessionId: source.id, keptTurnCount: 4, turnCount: 4 });

      await settleSteppingTimeouts(() => service.runSessionTurn({ sessionId: result.session.id, text: "first message" }));
      expect(readPersistedChatState(result.session.id).pendingTranscriptReplay).toBeNull();

      const streamCallsBefore = stream.mock.calls.length;
      await settleSteppingTimeouts(() => service.runSessionTurn({ sessionId: result.session.id, text: "second message" }));

      await vi.waitFor(() => {
        expect(send.mock.calls
          .map(([message]) => claudeInputText(message))
          .filter((text) => text.includes("second message"))).toHaveLength(2);
      }, { timeout: 5_000 });
      // A fresh provider session: resuming the over-full one would overflow again.
      expect(stream.mock.calls.length).toBeGreaterThan(streamCallsBefore);
      // The retry carries the rebuilt replay, read back from the source chat.
      const retryPrompt = send.mock.calls
        .map(([message]) => claudeInputText(message))
        .filter((text) => text.includes("second message"))[1]!;
      expect(retryPrompt).toContain(COMPACT_REPLAY_HEADER);
      expect(send.mock.calls.map(([message]) => claudeInputText(message))).not.toContain("/compact");
      expect(claudeNoticeMessages(events).some((message) =>
        /^That was too long for .+\. DAEX is sending your message again with the newest \d+ turns? of the handoff\.$/.test(message)))
        .toBe(true);
      // One automatic retry, not a loop.
      expect(send.mock.calls
        .map(([message]) => claudeInputText(message))
        .filter((text) => text.includes("second message"))).toHaveLength(2);
    });

    it("repairs a chat forked before ADE recorded the replay marker", async () => {
      installRealTranscriptParser();
      const events: AgentChatEventEnvelope[] = [];
      const setPermissionMode = vi.fn().mockResolvedValue(undefined);
      let resolveRetrySent: () => void = () => {};
      const retrySent = new Promise<void>((resolve) => { resolveRetrySent = resolve; });
      let stuckSends = 0;
      const send = vi.fn(async (message: unknown) => {
        if (!claudeInputText(message).includes("stuck message")) return;
        stuckSends += 1;
        if (stuckSends > 1) resolveRetrySent();
      });
      let streamCall = 0;
      let retryServed = false;
      const stream = vi.fn(() => (async function* () {
        streamCall += 1;
        if (streamCall === 1) {
          yield { type: "system", subtype: "init", session_id: "sdk-legacy-stuck", slash_commands: [] };
          return;
        }
        if (streamCall === 2) {
          yield {
            type: "result",
            subtype: "error_during_execution",
            is_error: true,
            terminal_reason: "prompt_too_long",
            errors: ["prompt is too long for this context window"],
            usage: { input_tokens: 1, output_tokens: 0 },
          };
          await new Promise<void>(() => {});
          return;
        }
        yield { type: "system", subtype: "init", session_id: "sdk-legacy-stuck-2", slash_commands: [] };
        await retrySent;
        if (!retryServed) {
          retryServed = true;
          yield { type: "result", subtype: "success", is_error: false, usage: { input_tokens: 1, output_tokens: 1 } };
        }
        await new Promise<void>(() => {});
      })());
      vi.mocked(claudeSdkCreateSessionCompat).mockReturnValue({
        send,
        stream,
        close: vi.fn(),
        sessionId: "sdk-legacy-stuck",
        setPermissionMode,
      } as any);

      const { service } = createService({
        onEvent: (event: AgentChatEventEnvelope) => events.push(event),
      });
      const source = await createCursorSource(service);
      writeTestTranscriptEnvelopes(source.id, [1, 2, 3].map((sequence) => ({
        sessionId: source.id,
        sequence,
        timestamp: `2026-07-10T11:0${sequence}:00.000Z`,
        event: { type: "user_message", text: `source turn ${sequence}` },
      })) as AgentChatEventEnvelope[]);

      const stuck = await service.createSession({
        laneId: "lane-1",
        provider: "claude",
        model: "claude-sonnet-5",
        modelId: "anthropic/claude-sonnet-5",
      });
      // The state on disk before this fix existed: forked envelopes carry the
      // source id, but no replay marker was ever written.
      writeTestTranscriptEnvelopes(stuck.id, [1, 2].map((sequence) => ({
        sessionId: stuck.id,
        sequence,
        timestamp: `2026-07-10T12:0${sequence}:00.000Z`,
        event: { type: "user_message", text: `source turn ${sequence}` },
        provenance: { providerOrigin: "handoff_fork", sourceSessionId: source.id },
      })) as AgentChatEventEnvelope[]);
      expect(readPersistedChatState(stuck.id).transcriptReplayOrigin).toBeUndefined();

      await settleSteppingTimeouts(() => service.runSessionTurn({ sessionId: stuck.id, text: "stuck message" }));

      await vi.waitFor(() => {
        expect(send.mock.calls
          .map(([message]) => claudeInputText(message))
          .filter((text) => text.includes("stuck message"))).toHaveLength(2);
      }, { timeout: 5_000 });
      const retryPrompt = send.mock.calls
        .map(([message]) => claudeInputText(message))
        .filter((text) => text.includes("stuck message"))[1]!;
      expect(retryPrompt).toContain(COMPACT_REPLAY_HEADER);
      expect(retryPrompt).toContain("source turn 3");
      expect(send.mock.calls.map(([message]) => claudeInputText(message))).not.toContain("/compact");
      expect(readPersistedChatState(stuck.id).transcriptReplayOrigin)
        .toMatchObject({ sourceSessionId: source.id });
    });

    it("leaves a natively forked chat alone when it overflows", async () => {
      installRealTranscriptParser();
      const events: AgentChatEventEnvelope[] = [];
      const setPermissionMode = vi.fn().mockResolvedValue(undefined);
      const send = vi.fn().mockResolvedValue(undefined);
      let streamCall = 0;
      const stream = vi.fn(() => (async function* () {
        streamCall += 1;
        if (streamCall === 1) {
          yield { type: "system", subtype: "init", session_id: "sdk-native-fork", slash_commands: [] };
          return;
        }
        yield {
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          terminal_reason: "prompt_too_long",
          errors: ["prompt is too long for this context window"],
          usage: { input_tokens: 1, output_tokens: 0 },
        };
        await new Promise<void>(() => {});
      })());
      vi.mocked(claudeSdkCreateSessionCompat).mockReturnValue({
        send,
        stream,
        close: vi.fn(),
        sessionId: "sdk-native-fork",
        setPermissionMode,
      } as any);

      const { service } = createService({
        onEvent: (event: AgentChatEventEnvelope) => events.push(event),
      });
      const source = await service.createSession({
        laneId: "lane-1",
        provider: "claude",
        model: "claude-sonnet-5",
        modelId: "anthropic/claude-sonnet-5",
      });
      writeTestTranscriptEnvelopes(source.id, [{
        sessionId: source.id,
        sequence: 1,
        timestamp: "2026-07-10T11:01:00.000Z",
        event: { type: "user_message", text: "source turn one" },
      }] as AgentChatEventEnvelope[]);

      const forked = await service.createSession({
        laneId: "lane-1",
        provider: "claude",
        model: "claude-sonnet-5",
        modelId: "anthropic/claude-sonnet-5",
      });
      // A Claude → Claude fork is native: the history lives on the provider, so
      // these imported envelopes are a copy, not the thing to re-seed from.
      writeTestTranscriptEnvelopes(forked.id, [{
        sessionId: forked.id,
        sequence: 1,
        timestamp: "2026-07-10T12:01:00.000Z",
        event: { type: "user_message", text: "source turn one" },
        provenance: { providerOrigin: "handoff_fork", sourceSessionId: source.id },
      }] as AgentChatEventEnvelope[]);

      await settleSteppingTimeouts(() => service.runSessionTurn({ sessionId: forked.id, text: "native message" }));

      // The normal overflow handling runs instead: no rebuild, no reset.
      await vi.waitFor(() => {
        expect(send.mock.calls.map(([message]) => claudeInputText(message)).filter((text) => text === "/compact"))
          .toHaveLength(1);
      }, { timeout: 5_000 });
      expect(send.mock.calls
        .map(([message]) => claudeInputText(message))
        .filter((text) => text.includes("native message"))).toHaveLength(1);
      expect(send.mock.calls.map(([message]) => claudeInputText(message))
        .some((text) => text.includes(COMPACT_REPLAY_HEADER))).toBe(false);
      expect(readPersistedChatState(forked.id).transcriptReplayOrigin).toBeUndefined();
    });

    it("reports one coarse outcome when the handoff pre-flight resolves", async () => {
      installRealTranscriptParser();
      const onChatHandoffReplay = vi.fn();
      const { service } = createService({ onChatHandoffReplay });
      const source = await createCursorSource(service);
      writeTestTranscriptEnvelopes(source.id, [{
        sessionId: source.id,
        sequence: 1,
        timestamp: "2026-07-10T11:01:00.000Z",
        event: { type: "user_message", text: "short enough to carry whole" },
      }] as AgentChatEventEnvelope[]);

      const whole = await service.handoffSession({
        sourceSessionId: source.id,
        targetModelId: "anthropic/claude-sonnet-5",
        mode: "fork",
      });
      expect(onChatHandoffReplay).toHaveBeenCalledTimes(1);
      expect(onChatHandoffReplay).toHaveBeenCalledWith({
        sessionId: whole.session.id,
        outcome: "fit",
        provider: "claude",
      });

      // A transcript the target cannot hold whole reports the truncation, and
      // one it cannot hold at all reports the refusal against the source chat,
      // because no target chat was ever created.
      onChatHandoffReplay.mockClear();
      writeTestTranscriptEnvelopes(source.id, [1, 2].map((sequence) => ({
        sessionId: source.id,
        sequence,
        timestamp: `2026-07-10T12:0${sequence}:00.000Z`,
        event: { type: "user_message", text: `turn ${sequence} ${"t".repeat(950_000)}` },
      })) as AgentChatEventEnvelope[]);
      const partial = await service.handoffSession({
        sourceSessionId: source.id,
        targetModelId: "anthropic/claude-sonnet-5",
        mode: "fork",
      });
      expect(onChatHandoffReplay).toHaveBeenCalledWith({
        sessionId: partial.session.id,
        outcome: "truncated",
        provider: "claude",
      });

      onChatHandoffReplay.mockClear();
      writeTestTranscriptEnvelopes(source.id, [{
        sessionId: source.id,
        sequence: 1,
        timestamp: "2026-07-10T13:01:00.000Z",
        event: { type: "user_message", text: "x".repeat(2_400_000) },
      }] as AgentChatEventEnvelope[]);
      await expect(service.handoffSession({
        sourceSessionId: source.id,
        targetModelId: "anthropic/claude-sonnet-5",
        mode: "fork",
      })).rejects.toThrow(/too long to hand off/i);
      expect(onChatHandoffReplay).toHaveBeenCalledTimes(1);
      expect(onChatHandoffReplay).toHaveBeenCalledWith({
        sessionId: source.id,
        outcome: "refused",
        provider: "claude",
      });
    });

    it("refuses a handoff whose newest turn cannot fit the target model", async () => {
      installRealTranscriptParser();
      const { service } = createService();
      const source = await createCursorSource(service);
      writeTestTranscriptEnvelopes(source.id, [{
        sessionId: source.id,
        sequence: 1,
        timestamp: "2026-07-10T11:01:00.000Z",
        event: { type: "user_message", text: "x".repeat(2_400_000) },
      }] as AgentChatEventEnvelope[]);

      await expect(service.handoffSession({
        sourceSessionId: source.id,
        targetModelId: "anthropic/claude-sonnet-5",
        mode: "fork",
      })).rejects.toThrow(/too long to hand off/i);
    });

    it("re-enters the turn cleanly when it retries a too-long handoff replay", async () => {
      installRealTranscriptParser();
      const events: AgentChatEventEnvelope[] = [];
      const setPermissionMode = vi.fn().mockResolvedValue(undefined);
      let resolveRetrySent: () => void = () => {};
      const retrySent = new Promise<void>((resolve) => { resolveRetrySent = resolve; });
      let prompts = 0;
      const send = vi.fn(async (message: unknown) => {
        if (!claudeInputText(message).includes("look at this")) return;
        prompts += 1;
        if (prompts > 1) resolveRetrySent();
      });
      let streamCall = 0;
      const stream = vi.fn(() => (async function* () {
        streamCall += 1;
        if (streamCall === 1) {
          yield { type: "system", subtype: "init", session_id: "sdk-retry-reentry", slash_commands: [] };
          return;
        }
        if (streamCall === 2) {
          yield {
            type: "result",
            subtype: "error_during_execution",
            is_error: true,
            terminal_reason: "prompt_too_long",
            errors: ["prompt is too long for this context window"],
            usage: { input_tokens: 1, output_tokens: 0 },
          };
          await new Promise<void>(() => {});
          return;
        }
        yield { type: "system", subtype: "init", session_id: "sdk-retry-reentry-2", slash_commands: [] };
        // The retry dispatches, then its stream dies — the ordinary way a turn
        // fails for a reason that has nothing to do with the replay.
        await retrySent;
        throw new Error("claude stream died mid-retry");
      })());
      vi.mocked(claudeSdkCreateSessionCompat).mockReturnValue({
        send,
        stream,
        close: vi.fn(),
        sessionId: "sdk-retry-reentry",
        setPermissionMode,
      } as any);

      const onChatHandoffReplay = vi.fn();
      const { service } = createService({
        onEvent: (event: AgentChatEventEnvelope) => events.push(event),
        onChatHandoffReplay,
      });
      const source = await createCursorSource(service);
      writeTestTranscriptEnvelopes(source.id, [1, 2, 3, 4].map((sequence) => ({
        sessionId: source.id,
        sequence,
        timestamp: `2026-07-10T11:0${sequence}:00.000Z`,
        event: { type: "user_message", text: `turn ${sequence} ${"t".repeat(20_000)}` },
      })) as AgentChatEventEnvelope[]);

      const result = await service.handoffSession({
        sourceSessionId: source.id,
        targetModelId: "anthropic/claude-sonnet-5",
        mode: "fork",
      });
      onChatHandoffReplay.mockClear();

      const imagePath = path.join(tmpRoot, "retry-attachment.png");
      fs.writeFileSync(imagePath, Buffer.from(
        "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489",
        "hex",
      ));
      await settleSteppingTimeouts(() => service.runSessionTurn({
        sessionId: result.session.id,
        text: "look at this",
        attachments: [{ path: imagePath, type: "image" }],
      }));

      await vi.waitFor(() => {
        expect(send.mock.calls
          .map(([message]) => claudeInputText(message))
          .filter((text) => text.includes("look at this"))).toHaveLength(2);
      }, { timeout: 5_000 });

      // (a) Re-entering while the first turn is still unwinding must not trip
      // the "turn already active" guard.
      const errorMessages = events.flatMap((entry) => entry.event.type === "error"
        ? [entry.event.message]
        : []);
      expect(errorMessages.some((message) => /turn already active/i.test(message))).toBe(false);

      // (b) The retry carries the same attachments as the message it repeats.
      const attachmentBlocks = send.mock.calls
        .map(([message]) => (message as { message?: { content?: unknown } })?.message?.content)
        .filter((content): content is Array<Record<string, unknown>> => Array.isArray(content))
        .filter((content) => content.some((block) => block?.type === "image"));
      expect(attachmentBlocks).toHaveLength(2);

      // One user message in the transcript: the retry repeats the send, not the bubble.
      expect(events.filter((entry) => entry.sessionId === result.session.id
        && entry.event.type === "user_message"
        && (entry.event as { text?: string }).text === "look at this")).toHaveLength(1);

      // (c) A retry that dies leaves the chat idle, says so, and hands the
      // conversation back so the next message still carries it.
      await vi.waitFor(() => {
        expect(claudeNoticeMessages(events).some((message) =>
          /^The handoff transcript is too long for .+\. DAEX kept the newest \d+ turns?\. Send your message again\.$/.test(message)))
          .toBe(true);
      }, { timeout: 5_000 });
      await vi.waitFor(() => {
        expect(readPersistedChatState(result.session.id).pendingTranscriptReplay)
          .toContain(COMPACT_REPLAY_HEADER);
      }, { timeout: 5_000 });
      await vi.waitFor(async () => {
        expect((await service.getSessionSummary(result.session.id))?.status).toBe("idle");
      }, { timeout: 5_000 });
      // One coarse product fact for the give-up, and no "retried" claim.
      expect(onChatHandoffReplay.mock.calls.map(([event]) => event.outcome)).toEqual(["gave_up"]);
    });

    it("treats a Stop during the retry as a stop, not a length failure", async () => {
      installRealTranscriptParser();
      const events: AgentChatEventEnvelope[] = [];
      const setPermissionMode = vi.fn().mockResolvedValue(undefined);
      let resolveRetrySent: () => void = () => {};
      const retrySent = new Promise<void>((resolve) => { resolveRetrySent = resolve; });
      let prompts = 0;
      const send = vi.fn(async (message: unknown) => {
        if (!claudeInputText(message).includes("carry on")) return;
        prompts += 1;
        if (prompts > 1) resolveRetrySent();
      });
      let streamCall = 0;
      const stream = vi.fn(() => (async function* () {
        streamCall += 1;
        if (streamCall === 1) {
          yield { type: "system", subtype: "init", session_id: "sdk-retry-stop", slash_commands: [] };
          return;
        }
        if (streamCall === 2) {
          yield {
            type: "result",
            subtype: "error_during_execution",
            is_error: true,
            terminal_reason: "prompt_too_long",
            errors: ["prompt is too long for this context window"],
            usage: { input_tokens: 1, output_tokens: 0 },
          };
          await new Promise<void>(() => {});
          return;
        }
        // The retry is dispatched and then simply never answers: the user stops
        // it by hand.
        yield { type: "system", subtype: "init", session_id: "sdk-retry-stop-2", slash_commands: [] };
        await new Promise<void>(() => {});
      })());
      vi.mocked(claudeSdkCreateSessionCompat).mockReturnValue({
        send,
        stream,
        close: vi.fn(),
        sessionId: "sdk-retry-stop",
        setPermissionMode,
      } as any);

      const { service } = createService({
        onEvent: (event: AgentChatEventEnvelope) => events.push(event),
      });
      const source = await createCursorSource(service);
      writeTestTranscriptEnvelopes(source.id, [1, 2, 3, 4].map((sequence) => ({
        sessionId: source.id,
        sequence,
        timestamp: `2026-07-10T11:0${sequence}:00.000Z`,
        event: { type: "user_message", text: `turn ${sequence} ${"t".repeat(20_000)}` },
      })) as AgentChatEventEnvelope[]);

      const result = await service.handoffSession({
        sourceSessionId: source.id,
        targetModelId: "anthropic/claude-sonnet-5",
        mode: "fork",
      });

      await service.runSessionTurn({ sessionId: result.session.id, text: "carry on" });
      await retrySent;
      await service.interrupt({ sessionId: result.session.id });

      await vi.waitFor(async () => {
        expect((await service.getSessionSummary(result.session.id))?.status).toBe("idle");
      }, { timeout: 5_000 });

      // A Stop is not a prompt that did not fit. Saying so would be a lie, and
      // re-staging the replay would duplicate what the session already holds.
      expect(claudeNoticeMessages(events).some((message) =>
        /^The handoff transcript is too long for /.test(message))).toBe(false);
      expect(readPersistedChatState(result.session.id).pendingTranscriptReplay).toBeNull();
    });

    it("restores the bounded replay when Codex rejects the first turn", async () => {
      installRealTranscriptParser();
      const { service } = createService();
      const source = await createCursorSource(service);
      writeTestTranscriptEnvelopes(source.id, [
        {
          sessionId: source.id,
          sequence: 1,
          timestamp: "2026-07-10T11:00:00.000Z",
          event: { type: "user_message", text: "oldest" },
        },
        {
          sessionId: source.id,
          sequence: 2,
          timestamp: "2026-07-10T11:01:00.000Z",
          event: { type: "user_message", text: "newest" },
        },
      ]);

      const result = await service.handoffSession({
        sourceSessionId: source.id,
        targetModelId: "openai/gpt-5.5",
        mode: "fork",
      });
      mockState.codexResponseOverrides.set("turn/start", {
        error: { code: -32_000, message: "input rejected" },
      });

      await expect(service.sendMessage({
        sessionId: result.session.id,
        text: "Try this turn.",
      }, { awaitBackendDispatch: true })).rejects.toThrow("input rejected");

      expect(readPersistedChatState(result.session.id).pendingTranscriptReplay)
        .toContain("newest");
    });

    it("blocks an overlapping Codex send before it can race replay restoration", async () => {
      installRealTranscriptParser();
      const { service } = createService();
      const source = await createCursorSource(service);
      writeTestTranscriptEnvelopes(source.id, [
        {
          sessionId: source.id,
          sequence: 1,
          timestamp: "2026-07-10T11:00:00.000Z",
          event: { type: "user_message", text: "oldest" },
        },
        {
          sessionId: source.id,
          sequence: 2,
          timestamp: "2026-07-10T11:01:00.000Z",
          event: { type: "user_message", text: "newest" },
        },
      ]);

      const result = await service.handoffSession({
        sourceSessionId: source.id,
        targetModelId: "openai/gpt-5.5",
        mode: "fork",
      });
      mockState.delayedCodexMethods.add("turn/start");
      mockState.codexResponseOverrides.set("turn/start", {
        error: { code: -32_000, message: "input rejected" },
      });

      const firstSend = service.sendMessage({
        sessionId: result.session.id,
        text: "First turn.",
      }, { awaitBackendDispatch: true });
      await vi.waitFor(() => {
        expect(mockState.codexRequestPayloads.filter((payload) => payload.method === "turn/start"))
          .toHaveLength(1);
      });

      await expect(service.sendMessage({
        sessionId: result.session.id,
        text: "Overlapping turn.",
      }, { awaitBackendDispatch: true })).rejects.toThrow("already active");
      expect(mockState.codexRequestPayloads.filter((payload) => payload.method === "turn/start"))
        .toHaveLength(1);

      mockState.flushCodexResponses();
      await expect(firstSend).rejects.toThrow("input rejected");
      expect(readPersistedChatState(result.session.id).pendingTranscriptReplay)
        .toContain("newest");
    });

    it("forks a Claude chat onto a Codex model with a full transcript replay", async () => {
      const { service, aiIntegrationService } = createService();
      const source = await service.createSession({
        laneId: "lane-1",
        provider: "claude",
        model: "sonnet",
      });
      await service.sendMessage({
        sessionId: source.id,
        text: "Replay this turn across providers.",
      }, { awaitDispatch: true });
      await vi.waitFor(() => {
        expect(source.status).toBe("idle");
      });

      const result = await service.handoffSession({
        sourceSessionId: source.id,
        targetModelId: "openai/gpt-5.5",
        mode: "fork",
      });
      const persisted = readPersistedChatState(result.session.id);

      expect(result.session.provider).toBe("codex");
      expect(result.usedFallbackSummary).toBe(false);
      expect(result.replayFork).toBeUndefined();
      expect(persisted.pendingTranscriptReplay).toContain("Replay this turn across providers.");
      expect(persisted.pendingTranscriptReplay).not.toMatch(/This is a brief/i);
      expect(aiIntegrationService.summarizeTerminal).not.toHaveBeenCalledWith(
        expect.objectContaining({ taskType: "handoff_summary" }),
      );
    });

    it("gives a forked Cursor chat's first send the source conversation as context", async () => {
      process.env.CURSOR_API_KEY = "cursor-test-key";
      const { service } = createService();
      const source = await createCursorSource(service);
      await service.sendMessage({
        sessionId: source.id,
        text: "Investigate the flaky migration test.",
      }, { awaitDispatch: true });
      await vi.waitFor(() => {
        expect(source.status).toBe("idle");
      });

      const result = await service.handoffSession({
        sourceSessionId: source.id,
        targetModelId: "cursor/composer-2",
        mode: "fork",
      });
      mockState.cursorSdkSendCalls = [];
      await service.sendMessage({
        sessionId: result.session.id,
        text: "Keep going.",
      }, { awaitDispatch: true });

      const forkedPrompt = String(mockState.cursorSdkSendCalls.at(-1)?.promptText ?? "");
      expect(forkedPrompt).toContain("Forked Cursor chat");
      expect(forkedPrompt).toContain(COMPACT_REPLAY_HEADER);
      expect(forkedPrompt).toContain("Keep going.");
      // Exactly once: the replay and the seeding header must not both carry the
      // conversation, or every line of it shows up twice.
      expect(forkedPrompt.split("Investigate the flaky migration test.").length - 1).toBe(1);
      // The fresh agent is created rather than resumed.
      expect(mockState.cursorSdkAcquireCalls.at(-1)?.agentId).toBeNull();
    });

    it("replays a forked transcript into a Cursor target exactly once, across a restart", async () => {
      process.env.CURSOR_API_KEY = "cursor-test-key";
      const { service } = createService();
      const source = await createCursorSource(service);
      await service.sendMessage({
        sessionId: source.id,
        text: "Replay this Cursor transcript exactly once.",
      }, { awaitDispatch: true });
      await vi.waitFor(() => {
        expect(source.status).toBe("idle");
      });

      const result = await service.handoffSession({
        sourceSessionId: source.id,
        targetModelId: "cursor/composer-2",
        mode: "fork",
      });
      expect(readPersistedChatState(result.session.id).pendingTranscriptReplay)
        .toContain("Replay this Cursor transcript exactly once.");

      mockState.cursorSdkSendCalls = [];
      await service.sendMessage({
        sessionId: result.session.id,
        text: "Continue from there.",
      }, { awaitDispatch: true });
      expect(String(mockState.cursorSdkSendCalls.at(-1)?.promptText ?? ""))
        .toContain("Replay this Cursor transcript exactly once.");
      // Consumption must be durable, not just in memory.
      expect(readPersistedChatState(result.session.id).pendingTranscriptReplay).toBeNull();

      const restarted = createService().service;
      mockState.cursorSdkSendCalls = [];
      await restarted.sendMessage({
        sessionId: result.session.id,
        text: "Keep going.",
      }, { awaitDispatch: true });
      const secondPrompt = String(mockState.cursorSdkSendCalls.at(-1)?.promptText ?? "");
      expect(secondPrompt).not.toContain(COMPACT_REPLAY_HEADER);
      expect(secondPrompt).not.toContain("Replay this Cursor transcript exactly once.");
    });

    it("discloses truncation when a forked Cursor transcript exceeds the context window", async () => {
      process.env.CURSOR_API_KEY = "cursor-test-key";
      const { service } = createService();
      const source = await createCursorSource(service);
      for (let index = 0; index < 6; index += 1) {
        await service.sendMessage({
          sessionId: source.id,
          text: `Turn ${index}: ${"x".repeat(220_000)}`,
        }, { awaitDispatch: true });
        await vi.waitFor(() => {
          expect(source.status).toBe("idle");
        });
      }

      const result = await service.handoffSession({
        sourceSessionId: source.id,
        targetModelId: "cursor/composer-2",
        mode: "fork",
      });

      expect(result.replayFork?.truncated).toBe(true);
      expect(result.replayFork?.truncatedTurnCount).toBeGreaterThan(0);
      expect(readPersistedChatState(result.session.id).pendingTranscriptReplay)
        .toContain(COMPACT_REPLAY_HEADER);
    });

    it("replays a forked transcript into a Codex target exactly once, across a restart", async () => {
      const { service } = createService();
      const source = await service.createSession({
        laneId: "lane-1",
        provider: "claude",
        model: "sonnet",
      });
      await service.sendMessage({
        sessionId: source.id,
        text: "Replay this transcript exactly once.",
      }, { awaitDispatch: true });
      await vi.waitFor(() => {
        expect(source.status).toBe("idle");
      });

      const result = await service.handoffSession({
        sourceSessionId: source.id,
        targetModelId: "openai/gpt-5.5",
        mode: "fork",
      });
      expect(readPersistedChatState(result.session.id).pendingTranscriptReplay)
        .toContain("Replay this transcript exactly once.");

      const turnInputSince = async (start: number): Promise<string> => {
        const request = await vi.waitFor(() => {
          const found = mockState.codexRequestPayloads
            .slice(start)
            .find((payload) => payload.method === "turn/start") as {
              params?: { input?: Array<{ text?: unknown }> };
            } | undefined;
          expect(found).toBeTruthy();
          return found!;
        });
        return request.params?.input?.map((entry) => String(entry.text ?? "")).join("\n") ?? "";
      };

      const firstStart = mockState.codexRequestPayloads.length;
      await service.sendMessage({
        sessionId: result.session.id,
        text: "Continue from there.",
      }, { awaitDispatch: true });
      expect(await turnInputSince(firstStart)).toContain("Replay this transcript exactly once.");
      // Consumption must be durable, not just in memory.
      expect(readPersistedChatState(result.session.id).pendingTranscriptReplay).toBeNull();

      const restarted = createService().service;
      const secondStart = mockState.codexRequestPayloads.length;
      await restarted.sendMessage({
        sessionId: result.session.id,
        text: "Keep going.",
      }, { awaitDispatch: true });
      const secondInput = await turnInputSince(secondStart);
      expect(secondInput).not.toContain(COMPACT_REPLAY_HEADER);
      expect(secondInput).not.toContain("Replay this transcript exactly once.");
    });

    it("sends only the user note when forking with a handoff note", async () => {
      const { service } = createService();
      const source = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.5",
        modelId: "openai/gpt-5.5",
      });
      source.threadId = "source-thread-1";
      mockState.codexResponseOverrides.set("thread/fork", () => ({
        thread: { id: "forked-thread-1" },
      }));

      const handoffStart = mockState.codexRequestPayloads.length;
      await service.handoffSession({
        sourceSessionId: source.id,
        targetModelId: "openai/gpt-5.5",
        mode: "fork",
        handoffNote: "Start by checking the current test failure, then continue.",
      });

      const turnStartRequest = mockState.codexRequestPayloads
        .slice(handoffStart)
        .find((payload) => payload.method === "turn/start") as {
          params?: { input?: Array<{ text?: unknown }> };
        } | undefined;
      const inputText = turnStartRequest?.params?.input?.map((entry) => String(entry.text ?? "")).join("\n") ?? "";
      expect(inputText).toContain("Start by checking the current test failure, then continue.");
      expect(inputText).not.toContain("This message was injected automatically by DAEX during a chat handoff.");
    });

    it.each([
      {
        name: "uses rollback on Codex 0.144.5",
        userAgent: "codex/0.144.5 (Mac OS 15.0)",
        targetTurnId: "turn-target",
        expectedMethod: "thread/rollback",
      },
      {
        name: "forks before the target turn on Codex 0.145.0",
        userAgent: "codex/0.145.0-alpha.19",
        targetTurnId: "turn-target",
        expectedMethod: "thread/fork",
      },
      {
        name: "falls back to rollback without a target turn id",
        userAgent: "codex/0.145.0",
        targetTurnId: undefined,
        expectedMethod: "thread/rollback",
      },
      {
        name: "reverts paginated history on Codex 0.149.1",
        userAgent: "codex/0.149.1",
        targetTurnId: "turn-target",
        expectedMethod: "thread/revert",
      },
    ])("$name", async ({ userAgent, targetTurnId, expectedMethod }) => {
      mockState.codexResponseOverrides.set("initialize", { userAgent });
      mockState.codexResponseOverrides.set("thread/rollback", { thread: { id: "rewound-thread" } });
      mockState.codexResponseOverrides.set("thread/fork", { thread: { id: "forked-before-turn" } });
      mockState.codexResponseOverrides.set("thread/revert", { thread: { id: "reverted-thread" } });
      const { service, sessionService } = createService();
      const source = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.5",
        modelId: "openai/gpt-5.5",
      });
      source.threadId = "source-thread-1";
      source.status = "idle";
      const transcriptPath = sessionService.get(source.id)?.transcriptPath;
      expect(transcriptPath).toBeTruthy();
      const rewindEnvelopes: AgentChatEventEnvelope[] = [{
        sessionId: source.id,
        timestamp: "2026-07-07T20:00:00.000Z",
        event: {
          type: "user_message",
          messageId: "user-1",
          text: "rewind this turn",
          ...(targetTurnId ? { turnId: targetTurnId } : {}),
        },
      } as AgentChatEventEnvelope];
      fs.writeFileSync(String(transcriptPath), `${JSON.stringify(rewindEnvelopes[0])}\n`, "utf8");
      vi.mocked(parseAgentChatTranscript).mockReturnValue(rewindEnvelopes);

      await service.rewindFiles({
        sessionId: source.id,
        userMessageId: "user-1",
      });

      const lifecycleRequest = mockState.codexRequestPayloads.find((payload) => payload.method === expectedMethod);
      expect(lifecycleRequest).toBeDefined();
      if (expectedMethod === "thread/fork") {
        // The rewound thread is still this chat's: its shell keeps naming it
        // and it preserves the below-2x-tier Auto compaction limit.
        expect(lifecycleRequest?.params).toEqual({
          threadId: "source-thread-1",
          beforeTurnId: "turn-target",
          config: {
            shell_environment_policy: {
              set: expect.objectContaining({ ADE_CHAT_SESSION_ID: source.id, ADE_LANE_ID: "lane-1" }),
            },
            model_auto_compact_token_limit: 240_000,
          },
        });
        expect(mockState.codexRequestPayloads.some((payload) => payload.method === "thread/rollback")).toBe(false);
        expect(mockState.codexRequestPayloads.some((payload) => payload.method === "thread/revert")).toBe(false);
      } else if (expectedMethod === "thread/revert") {
        expect(lifecycleRequest?.params).toEqual({
          threadId: "source-thread-1",
          beforeTurnId: "turn-target",
        });
        expect(mockState.codexRequestPayloads.some((payload) => payload.method === "thread/rollback")).toBe(false);
        expect(mockState.codexRequestPayloads.some((payload) => payload.method === "thread/fork")).toBe(false);
      } else {
        expect(lifecycleRequest?.params).toEqual({
          threadId: "source-thread-1",
          numTurns: 1,
        });
        expect(mockState.codexRequestPayloads.some((payload) => payload.method === "thread/fork")).toBe(false);
        expect(mockState.codexRequestPayloads.some((payload) => payload.method === "thread/revert")).toBe(false);
      }
    });

    it("explains a removed thread/rollback on a Codex whose version is unknown", async () => {
      mockState.codexResponseOverrides.set("thread/rollback", {
        error: { code: -32601, message: "Method not found" },
      });
      const { service, sessionService } = createService();
      const source = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.5",
        modelId: "openai/gpt-5.5",
      });
      source.threadId = "source-thread-1";
      source.status = "idle";
      const envelope = {
        sessionId: source.id,
        timestamp: "2026-09-22T20:00:00.000Z",
        event: { type: "user_message", messageId: "user-1", text: "rewind this turn" },
      } as AgentChatEventEnvelope;
      fs.writeFileSync(String(sessionService.get(source.id)?.transcriptPath), `${JSON.stringify(envelope)}\n`, "utf8");
      vi.mocked(parseAgentChatTranscript).mockReturnValue([envelope]);

      await expect(service.rewindFiles({ sessionId: source.id, userMessageId: "user-1" }))
        .rejects.toThrow(/removed turn-count rollback/);
    });

    it("never sends the removed thread/rollback to Codex 0.156 when the turn id is missing", async () => {
      mockState.codexResponseOverrides.set("initialize", { userAgent: "codex/0.156.0" });
      const { service, sessionService } = createService();
      const source = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.5",
        modelId: "openai/gpt-5.5",
      });
      source.threadId = "source-thread-1";
      source.status = "idle";
      const transcriptPath = sessionService.get(source.id)?.transcriptPath;
      const envelope = {
        sessionId: source.id,
        timestamp: "2026-09-22T20:00:00.000Z",
        event: { type: "user_message", messageId: "user-1", text: "rewind this turn" },
      } as AgentChatEventEnvelope;
      fs.writeFileSync(String(transcriptPath), `${JSON.stringify(envelope)}\n`, "utf8");
      vi.mocked(parseAgentChatTranscript).mockReturnValue([envelope]);

      await expect(service.rewindFiles({ sessionId: source.id, userMessageId: "user-1" }))
        .rejects.toThrow(/removed turn-count rollback/);
      expect(mockState.codexRequestPayloads.some((payload) => payload.method === "thread/rollback")).toBe(false);
    });

    it("falls back to fork when thread/revert is rejected", async () => {
      mockState.codexResponseOverrides.set("initialize", { userAgent: "codex/0.149.1" });
      mockState.codexResponseOverrides.set("thread/revert", {
        error: { code: -32601, message: "Method not found" },
      });
      mockState.codexResponseOverrides.set("thread/fork", { thread: { id: "forked-after-revert" } });
      const { service, sessionService } = createService();
      const source = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.5",
        modelId: "openai/gpt-5.5",
      });
      source.threadId = "source-thread-1";
      source.status = "idle";
      const transcriptPath = sessionService.get(source.id)?.transcriptPath;
      expect(transcriptPath).toBeTruthy();
      const rewindEnvelopes: AgentChatEventEnvelope[] = [{
        sessionId: source.id,
        timestamp: "2026-07-07T20:00:00.000Z",
        event: {
          type: "user_message",
          messageId: "user-1",
          text: "rewind this turn",
          turnId: "turn-target",
        },
      } as AgentChatEventEnvelope];
      fs.writeFileSync(String(transcriptPath), `${JSON.stringify(rewindEnvelopes[0])}\n`, "utf8");
      vi.mocked(parseAgentChatTranscript).mockReturnValue(rewindEnvelopes);

      await service.rewindFiles({
        sessionId: source.id,
        userMessageId: "user-1",
      });

      expect(mockState.codexRequestPayloads.some((payload) => payload.method === "thread/revert")).toBe(true);
      expect(mockState.codexRequestPayloads.some((payload) => payload.method === "thread/fork")).toBe(true);
      expect(mockState.codexRequestPayloads.some((payload) => payload.method === "thread/rollback")).toBe(false);
    });

    it("does not delete files during Codex rewind when git cannot prove the path was absent", async () => {
      const { service, sessionService } = createService();
      const source = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.5",
        modelId: "openai/gpt-5.5",
      });
      source.threadId = "source-thread-1";
      source.status = "idle";
      mockState.codexResponseOverrides.set("thread/rollback", () => ({
        thread: { id: "source-thread-1" },
      }));
      const changedFile = path.join(tmpRoot, "src", "safe.ts");
      fs.mkdirSync(path.dirname(changedFile), { recursive: true });
      fs.writeFileSync(changedFile, "keep me", "utf8");
      const transcriptPath = sessionService.get(source.id)?.transcriptPath;
      expect(transcriptPath).toBeTruthy();
      const rewindEnvelopes: AgentChatEventEnvelope[] = [
        {
          sessionId: source.id,
          timestamp: "2026-07-07T20:00:00.000Z",
          event: {
            type: "user_message",
            messageId: "user-1",
            text: "change safe file",
            turnId: "turn-1",
          },
        } as AgentChatEventEnvelope,
        {
          sessionId: source.id,
          timestamp: "2026-07-07T20:00:01.000Z",
          event: {
            type: "turn_diff_summary",
            turnId: "turn-1",
            beforeSha: "before-sha",
            afterSha: "after-sha",
            files: [{ path: "src/safe.ts", additions: 1, deletions: 0 }],
            totalAdditions: 1,
            totalDeletions: 0,
            dirtyAtStart: [] as string[],
          },
        } as AgentChatEventEnvelope,
      ];
      fs.writeFileSync(String(transcriptPath), `${rewindEnvelopes.map((entry) => JSON.stringify(entry)).join("\n")}\n`, "utf8");
      vi.mocked(parseAgentChatTranscript).mockReturnValue(rewindEnvelopes);
      vi.mocked(runGit).mockImplementation(async (args) => {
        if (args[0] === "cat-file") {
          return { stdout: "", stderr: "fatal: transient cat-file failure", exitCode: 128 };
        }
        if (args[0] === "ls-tree") {
          return { stdout: "", stderr: "fatal: transient ls-tree failure", exitCode: 128 };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      });

      const result = await service.rewindFiles({
        sessionId: source.id,
        userMessageId: "user-1",
      });

      expect(result.canRewind).toBe(true);
      expect(result.conversationRollback).toBe(true);
      expect(result.filesChanged).toEqual([]);
      expect(fs.existsSync(changedFile)).toBe(true);
      expect(fs.readFileSync(changedFile, "utf8")).toBe("keep me");
      expect(vi.mocked(runGit).mock.calls.some(([args]) => args[0] === "checkout")).toBe(false);
    });

    it("restores Codex rewind files in the personal chat's host cwd, not the lane worktree", async () => {
      // A personal chat whose host named a `requestedCwd` runs in the user's
      // own repository while its lane still points at the synthetic scratch
      // worktree. Re-resolving the directory from the lane id ran
      // `git restore --source=<sha> -- <path>` somewhere the user never asked
      // about and reported success against it.
      const hostCwd = path.join(tmpRoot, "host-project");
      fs.mkdirSync(hostCwd, { recursive: true });
      const { service, sessionService } = createService();
      const source = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.5",
        modelId: "openai/gpt-5.5",
        surface: "personal",
        requestedCwd: hostCwd,
      } as never);
      source.threadId = "source-thread-1";
      source.status = "idle";
      mockState.codexResponseOverrides.set("thread/rollback", () => ({
        thread: { id: "source-thread-1" },
      }));
      const transcriptPath = sessionService.get(source.id)?.transcriptPath;
      const rewindEnvelopes: AgentChatEventEnvelope[] = [
        {
          sessionId: source.id,
          timestamp: "2026-07-07T20:00:00.000Z",
          event: {
            type: "user_message",
            messageId: "user-1",
            text: "change a file",
            turnId: "turn-1",
          },
        } as AgentChatEventEnvelope,
        {
          sessionId: source.id,
          timestamp: "2026-07-07T20:00:01.000Z",
          event: {
            type: "turn_diff_summary",
            turnId: "turn-1",
            beforeSha: "before-sha",
            afterSha: "after-sha",
            files: [{ path: "src/safe.ts", additions: 1, deletions: 0 }],
            totalAdditions: 1,
            totalDeletions: 0,
            dirtyAtStart: [] as string[],
          },
        } as AgentChatEventEnvelope,
      ];
      fs.writeFileSync(String(transcriptPath), `${rewindEnvelopes.map((entry) => JSON.stringify(entry)).join("\n")}\n`, "utf8");
      vi.mocked(parseAgentChatTranscript).mockReturnValue(rewindEnvelopes);
      vi.mocked(runGit).mockImplementation(async () => ({ stdout: "", stderr: "", exitCode: 0 }));

      await service.rewindFiles({ sessionId: source.id, userMessageId: "user-1" });

      const restore = vi.mocked(runGit).mock.calls.find(([args]) => args[0] === "restore");
      expect(restore).toBeTruthy();
      expect((restore?.[1] as { cwd?: string })?.cwd).toBe(hostCwd);
    });

    it.each([
      {
        name: "restores a file that was clean at turn start, in the index too",
        dirtyAtStart: [] as string[] | undefined,
        peerTouches: false,
        restored: ["src/a.ts"],
        skipped: [] as Array<{ path: string; reason: string }>,
      },
      {
        name: "leaves a file that already had uncommitted changes",
        dirtyAtStart: ["src/a.ts"],
        peerTouches: false,
        restored: [],
        skipped: [{ path: "src/a.ts", reason: "dirty_before_turn" }],
      },
      {
        name: "leaves a file another chat in the worktree changed since",
        dirtyAtStart: [],
        peerTouches: true,
        restored: [],
        skipped: [{ path: "src/a.ts", reason: "other_chat" }],
      },
      {
        name: "leaves every file of a summary recorded before ADE kept the start state",
        dirtyAtStart: undefined,
        peerTouches: false,
        restored: [],
        skipped: [{ path: "src/a.ts", reason: "unknown_start_state" }],
      },
    ])("Codex file rewind $name", async ({ dirtyAtStart, peerTouches, restored, skipped }) => {
      mockState.codexResponseOverrides.set("thread/rollback", () => ({ thread: { id: "source-thread-1" } }));
      const { service, sessionService } = createService();
      const source = await service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.5", modelId: "openai/gpt-5.5" });
      source.threadId = "source-thread-1";
      source.status = "idle";
      const peer = await service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.5", modelId: "openai/gpt-5.5" });
      const envelopes: AgentChatEventEnvelope[] = [
        {
          sessionId: source.id,
          timestamp: "2026-07-07T20:00:00.000Z",
          event: { type: "user_message", messageId: "user-1", text: "edit a", turnId: "turn-1" },
        } as AgentChatEventEnvelope,
        {
          sessionId: source.id,
          timestamp: "2026-07-07T20:00:01.000Z",
          event: {
            type: "turn_diff_summary",
            turnId: "turn-1",
            beforeSha: "before-sha",
            afterSha: "after-sha",
            files: [{ path: "src/a.ts", additions: 1, deletions: 0 }],
            totalAdditions: 1,
            totalDeletions: 0,
            ...(dirtyAtStart ? { dirtyAtStart } : {}),
          },
        } as AgentChatEventEnvelope,
        ...(peerTouches
          ? [{
              sessionId: peer.id,
              timestamp: "2026-07-07T20:00:05.000Z",
              event: {
                type: "turn_diff_summary",
                turnId: "peer-turn",
                beforeSha: "before-sha",
                afterSha: "before-sha",
                files: [{ path: "src/a.ts", additions: 2, deletions: 0 }],
                totalAdditions: 2,
                totalDeletions: 0,
                dirtyAtStart: [] as string[],
              },
            } as AgentChatEventEnvelope]
          : []),
      ];
      for (const id of [source.id, peer.id]) {
        fs.writeFileSync(String(sessionService.get(id)?.transcriptPath), "{}\n", "utf8");
      }
      vi.mocked(parseAgentChatTranscript).mockReturnValue(envelopes);
      // The turn's change is still on disk: Git measures it against before-sha.
      vi.mocked(runGit).mockImplementation(async (args) => ({
        stdout: args[0] === "diff" && args.includes("--numstat") ? "1\t0\tsrc/a.ts\0" : "",
        stderr: "",
        exitCode: 0,
      }));

      const preview = await service.rewindFiles({ sessionId: source.id, userMessageId: "user-1", dryRun: true });
      expect(preview.filesChanged).toEqual(restored);
      expect(preview.skippedFiles ?? []).toEqual(skipped);

      const result = await service.rewindFiles({ sessionId: source.id, userMessageId: "user-1" });
      expect(result.filesChanged).toEqual(restored);
      const writes = vi.mocked(runGit).mock.calls.map(([args]) => args).filter((args) => args[0] === "restore" || args[0] === "checkout");
      // Index and worktree: the file was clean at turn start, so whatever is
      // staged for it the turn staged, and the next commit must not carry it.
      expect(writes).toEqual(restored.map((file) => ["restore", "--source=before-sha", "--staged", "--worktree", "--", file]));
    });

    it("does not recursively delete directories during Codex rewind", async () => {
      const { service, sessionService } = createService();
      const source = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.5",
        modelId: "openai/gpt-5.5",
      });
      source.threadId = "source-thread-1";
      source.status = "idle";
      mockState.codexResponseOverrides.set("thread/rollback", () => ({
        thread: { id: "source-thread-1" },
      }));
      const changedDir = path.join(tmpRoot, "src", "generated");
      const nestedFile = path.join(changedDir, "nested.ts");
      fs.mkdirSync(changedDir, { recursive: true });
      fs.writeFileSync(nestedFile, "keep nested", "utf8");
      const transcriptPath = sessionService.get(source.id)?.transcriptPath;
      expect(transcriptPath).toBeTruthy();
      const rewindEnvelopes: AgentChatEventEnvelope[] = [
        {
          sessionId: source.id,
          timestamp: "2026-07-07T20:00:00.000Z",
          event: {
            type: "user_message",
            messageId: "user-1",
            text: "create generated path",
            turnId: "turn-1",
          },
        } as AgentChatEventEnvelope,
        {
          sessionId: source.id,
          timestamp: "2026-07-07T20:00:01.000Z",
          event: {
            type: "turn_diff_summary",
            turnId: "turn-1",
            beforeSha: "before-sha",
            afterSha: "after-sha",
            files: [{ path: "src/generated", additions: 1, deletions: 0 }],
            totalAdditions: 1,
            totalDeletions: 0,
            dirtyAtStart: [] as string[],
          },
        } as AgentChatEventEnvelope,
      ];
      fs.writeFileSync(String(transcriptPath), `${rewindEnvelopes.map((entry) => JSON.stringify(entry)).join("\n")}\n`, "utf8");
      vi.mocked(parseAgentChatTranscript).mockReturnValue(rewindEnvelopes);
      vi.mocked(runGit).mockImplementation(async (args) => {
        if (args[0] === "cat-file") {
          return { stdout: "", stderr: "fatal: path absent", exitCode: 128 };
        }
        if (args[0] === "ls-tree") {
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      });

      const result = await service.rewindFiles({
        sessionId: source.id,
        userMessageId: "user-1",
      });

      expect(result.canRewind).toBe(true);
      expect(result.conversationRollback).toBe(true);
      expect(result.filesChanged).toEqual([]);
      expect(fs.existsSync(nestedFile)).toBe(true);
      expect(fs.readFileSync(nestedFile, "utf8")).toBe("keep nested");
    });

    it("uses the selected Claude handoff permission instead of the source interaction mode", async () => {
      const send = vi.fn().mockResolvedValue(undefined);
      const setPermissionMode = vi.fn().mockResolvedValue(undefined);
      let streamCall = 0;
      const stream = vi.fn(() => (async function* () {
        streamCall += 1;
        if (streamCall === 1) {
          yield {
            type: "system",
            subtype: "init",
            session_id: "sdk-session-handoff",
            slash_commands: [],
          };
          yield {
            type: "result",
            usage: { input_tokens: 1, output_tokens: 1 },
          };
          return;
        }

        yield {
          type: "assistant",
          message: {
            content: [{ type: "text", text: "Handoff received" }],
            usage: { input_tokens: 1, output_tokens: 1 },
          },
        };
        yield {
          type: "result",
          usage: { input_tokens: 1, output_tokens: 1 },
        };
      })());
      vi.mocked(claudeSdkCreateSessionCompat).mockReturnValue({
        send,
        stream,
        close: vi.fn(),
        sessionId: "sdk-session-handoff",
        setPermissionMode,
      } as any);

      const { service } = createService();
      const source = await service.createSession({
        laneId: "lane-1",
        provider: "claude",
        model: "sonnet",
        modelId: "anthropic/claude-sonnet-5",
        interactionMode: "default",
        claudePermissionMode: "default",
        permissionMode: "default",
      });

      const result = await service.handoffSession({
        sourceSessionId: source.id,
        targetModelId: "anthropic/claude-sonnet-5",
        claudePermissionMode: "plan",
        permissionMode: "plan",
      });

      expect(result.session.provider).toBe("claude");
      expect(result.session.interactionMode).toBe("plan");
      expect(result.session.permissionMode).toBe("plan");
      await vi.waitFor(() => {
        expect(setPermissionMode).toHaveBeenCalledWith("plan");
      });
      await vi.waitFor(() => {
        expect(send).toHaveBeenCalledWith(expect.stringContaining("This message was injected automatically by DAEX during a chat handoff."));
      });
    });

    it("forks Claude handoff from the source SDK session without injecting a summary prompt", async () => {
      const sourceSend = vi.fn().mockResolvedValue(undefined);
      const targetWarmupSend = vi.fn().mockResolvedValue(undefined);
      const forkWarmupSend = vi.fn().mockResolvedValue(undefined);
      const makeWarmHandle = (sdkSessionId: string, send: ReturnType<typeof vi.fn>) => ({
        send,
        stream: vi.fn(() => (async function* () {
          yield {
            type: "result",
            subtype: "success",
            is_error: false,
            session_id: sdkSessionId,
            usage: { input_tokens: 1, output_tokens: 1 },
          };
        })()),
        close: vi.fn(),
        sessionId: sdkSessionId,
        setPermissionMode: vi.fn().mockResolvedValue(undefined),
      });
      const sourceHandle = makeWarmHandle("legacy-source-sdk", sourceSend);
      const targetWarmupHandle = makeWarmHandle("legacy-target-sdk", targetWarmupSend);
      const forkWarmupHandle = makeWarmHandle("legacy-fork-sdk", forkWarmupSend);
      vi.mocked(claudeSdkCreateSessionCompat)
        .mockReturnValueOnce(sourceHandle as any)
        .mockReturnValueOnce(targetWarmupHandle as any);
      vi.mocked(claudeSdkResumeSessionCompat).mockReturnValue(forkWarmupHandle as any);

      const { service, aiIntegrationService } = createService();
      const source = await service.createSession({
        laneId: "lane-1",
        provider: "claude",
        model: "sonnet",
        modelId: "anthropic/claude-sonnet-5",
        interactionMode: "default",
        claudePermissionMode: "default",
        permissionMode: "default",
      });

      await startClaudeThread(service, source.id);
      await vi.waitFor(() => {
        expect(readPersistedChatState(source.id).sdkSessionId).toBeTruthy();
      });
      const sourceSdkSessionId = readPersistedChatState(source.id).sdkSessionId as string;

      const result = await service.handoffSession({
        sourceSessionId: source.id,
        targetModelId: "anthropic/claude-sonnet-5",
        mode: "fork",
        claudePermissionMode: "plan",
        permissionMode: "plan",
      });

      expect(result.usedFallbackSummary).toBe(false);
      expect(result.session.provider).toBe("claude");
      expect(result.session.interactionMode).toBe("plan");
      expect(result.session.permissionMode).toBe("plan");
      expect(aiIntegrationService.summarizeTerminal).not.toHaveBeenCalledWith(
        expect.objectContaining({ taskType: "handoff_summary" }),
      );
      await vi.waitFor(() => {
        expect(claudeSdkResumeSessionCompat).toHaveBeenCalledWith(
          sourceSdkSessionId,
          expect.objectContaining({
            forkSession: true,
            resume: sourceSdkSessionId,
            sessionId: expect.any(String),
          }),
        );
      });
      expect(readPersistedChatState(result.session.id).sdkSessionId).toBeTruthy();
      expect(readPersistedChatState(result.session.id).forkFromSdkSessionId).toBe(sourceSdkSessionId);
      for (const send of [sourceSend, targetWarmupSend, forkWarmupSend]) {
        expect(send).not.toHaveBeenCalledWith(expect.stringContaining("This message was injected automatically by DAEX during a chat handoff."));
      }
    });

    it("forks a Claude side chat with the main chat's key and unattended restrictions, keeping the threads separate", async () => {
      const keys = await import("../ai/apiKeyStore");
      vi.spyOn(keys, "getApiCredentialSummary").mockReturnValue({
        provider: "anthropic", credentialId: "default", label: "Native", source: "store", createdAt: "", updatedAt: "",
      });
      vi.spyOn(keys, "getApiCredentialKey").mockReturnValue("test-key");
      const makeWarmHandle = (sdkSessionId: string) => ({
        send: vi.fn().mockResolvedValue(undefined),
        stream: vi.fn(() => (async function* () {
          yield { type: "result", subtype: "success", is_error: false, session_id: sdkSessionId, usage: { input_tokens: 1, output_tokens: 1 } };
        })()),
        close: vi.fn(),
        sessionId: sdkSessionId,
        setPermissionMode: vi.fn().mockResolvedValue(undefined),
      });
      vi.mocked(claudeSdkCreateSessionCompat).mockReturnValueOnce(makeWarmHandle("main-sdk") as any);
      vi.mocked(claudeSdkResumeSessionCompat).mockReturnValue(makeWarmHandle("side-fork-sdk") as any);

      const { service } = createService();
      const main = await service.createSession({
        laneId: "lane-1",
        surface: "work",
        automationId: "issue-triage",
        credentialId: "default",
        provider: "claude",
        model: "sonnet",
        modelId: "anthropic/claude-sonnet-5",
        interactionMode: "default",
        claudePermissionMode: "default",
        permissionMode: "default",
      });
      await startClaudeThread(service, main.id);
      await vi.waitFor(() => {
        expect(readPersistedChatState(main.id).sdkSessionId).toBeTruthy();
      });
      const mainSdkSessionId = readPersistedChatState(main.id).sdkSessionId as string;

      // A bare `/side`: the side chat opens and sends nothing yet, so a resume
      // before its first send must still fork rather than continue the main
      // chat's thread.
      const { session: side, created } = await service.startSideChat({ sessionId: main.id, text: "" });

      expect(created).toBe(true);
      const sidePersisted = readPersistedChatState(side.id);
      expect(sidePersisted.sideChatParentSessionId).toBe(main.id);
      expect(sidePersisted.credentialId).toBe("default");
      expect(sidePersisted.inheritedUnattended).toBe(true);
      expect(sidePersisted.forkFromSdkSessionId).toBe(mainSdkSessionId);
      expect(sidePersisted.sdkSessionId).not.toBe(mainSdkSessionId);
      expect(readPersistedChatState(main.id).sdkSessionId).toBe(mainSdkSessionId);
      expect(readPersistedChatState(main.id).sideChatSessionId).toBe(side.id);
    });

    it("locks every SIDE_CHAT_PROVIDERS entry into a read-only permission posture", () => {
      for (const provider of SIDE_CHAT_PROVIDERS) {
        expect(Object.keys(sideChatReadOnlySettings(provider)).length, `read-only settings for ${provider}`).toBeGreaterThan(0);
      }
      expect(sideChatReadOnlySettings("antigravity")).toEqual({ acpPermissionMode: "plan" });
    });

    it("counts main turns a side chat missed, asks before reusing it, and replaces only the side chat the caller saw", async () => {
      const makeWarmHandle = (sdkSessionId: string) => ({
        send: vi.fn().mockResolvedValue(undefined),
        stream: vi.fn(() => (async function* () {
          yield { type: "result", subtype: "success", is_error: false, session_id: sdkSessionId, usage: { input_tokens: 1, output_tokens: 1 } };
        })()),
        close: vi.fn(),
        sessionId: sdkSessionId,
        setPermissionMode: vi.fn().mockResolvedValue(undefined),
      });
      vi.mocked(claudeSdkCreateSessionCompat).mockReturnValueOnce(makeWarmHandle("main-sdk") as any);
      vi.mocked(claudeSdkResumeSessionCompat).mockReturnValue(makeWarmHandle("side-fork-sdk") as any);

      const { service } = createService();
      const main = await service.createSession({
        laneId: "lane-1",
        provider: "claude",
        model: "sonnet",
        modelId: "anthropic/claude-sonnet-5",
        interactionMode: "default",
        claudePermissionMode: "default",
        permissionMode: "default",
      });
      await startClaudeThread(service, main.id);
      await vi.waitFor(() => {
        expect(readPersistedChatState(main.id).sdkSessionId).toBeTruthy();
      });
      const { session: side } = await service.startSideChat({ sessionId: main.id, text: "" });
      expect(readPersistedChatState(main.id).sideChatTurnsBehind).toBeUndefined();

      // The main chat moves on without its side chat.
      await service.runSessionTurn({ sessionId: main.id, text: "Next." });
      await vi.waitFor(() => {
        expect(readPersistedChatState(main.id).sideChatTurnsBehind).toBe(1);
      });

      // `ask` sends nothing to a side chat that is behind.
      const asked = await service.startSideChat({ sessionId: main.id, text: "Why?", reuse: "ask" });
      expect(asked).toMatchObject({ created: false, needsChoice: true, turnsBehind: 1 });
      expect(asked.session.id).toBe(side.id);

      // A fresh start never ends a side chat the caller did not see.
      await expect(service.startSideChat({
        sessionId: main.id,
        text: "",
        reuse: "fresh",
        expectedSideSessionId: "some-other-side-chat",
      })).rejects.toThrow("different side chat");
      expect(readPersistedChatState(main.id).sideChatSessionId).toBe(side.id);

      const fresh = await service.startSideChat({ sessionId: main.id, text: "", reuse: "fresh", expectedSideSessionId: side.id });
      expect(fresh).toMatchObject({ created: true, turnsBehind: 0, endedSessionId: side.id });
      expect(fresh.session.id).not.toBe(side.id);
      const mainAfter = readPersistedChatState(main.id);
      expect(mainAfter.sideChatSessionId).toBe(fresh.session.id);
      expect(mainAfter.sideChatTurnsBehind).toBeUndefined();
    });

    it("does not carry a source interaction mode into non-Claude handoff targets", async () => {
      vi.mocked(streamText).mockReturnValue({
        fullStream: (async function* () {
          yield { type: "finish", totalUsage: { inputTokens: 1, outputTokens: 1 } };
        })(),
      } as any);

      const { service } = createService();
      const source = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.5",
        modelId: "openai/gpt-5.5",
      });
      source.interactionMode = "plan";
      source.permissionMode = "plan";

      const result = await service.handoffSession({
        sourceSessionId: source.id,
        targetModelId: "openai/gpt-5.5",
        permissionMode: "full-auto",
      });

      expect(result.session.provider).toBe("codex");
      expect(result.session.interactionMode).toBeUndefined();
      expect(result.session.permissionMode).toBe("default");
    });

    it("uses AI-generated handoff summaries when a summary model is available", async () => {
      vi.mocked(streamText).mockReturnValue({
        fullStream: (async function* () {
          yield { type: "finish", totalUsage: { inputTokens: 1, outputTokens: 1 } };
        })(),
      } as any);
      vi.mocked(detectAllAuth).mockResolvedValue([
        { type: "api-key", provider: "openai" },
        { type: "cli-subscription", cli: "claude", authenticated: true },
      ] as any);
      const { service, sessionService, aiIntegrationService } = createService();
      vi.mocked(aiIntegrationService.summarizeTerminal).mockResolvedValueOnce({
        text: [
          "## Current goal",
          "- Continue the same ADE work item.",
          "",
          "## Important decisions and preserved context",
          "- Reuse the previous lane context.",
          "",
          "## Files, commands, and errors to preserve",
          "- src/renderer/components/chat/AgentChatPane.tsx",
          "",
          "## Next action or open issue",
          "- Finish wiring the handoff flow.",
        ].join("\n"),
        structuredOutput: null,
        provider: "codex",
        model: "openai/gpt-5.5",
        sessionId: null,
        inputTokens: null,
        outputTokens: null,
        durationMs: 1,
      } as any);
      const source = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.5",
        modelId: "openai/gpt-5.5",
      });
      sessionService.updateMeta({
        sessionId: source.id,
        goal: "Finish the handoff flow.",
      });

      const result = await service.handoffSession({
        sourceSessionId: source.id,
        targetModelId: "openai/gpt-5.5",
      });

      expect(result.usedFallbackSummary).toBe(false);
      expect(aiIntegrationService.summarizeTerminal).toHaveBeenCalledWith(expect.objectContaining({
        taskType: "handoff_summary",
      }));
    });
  });

  describe("cross-machine handoff", () => {
    const fakeGitHubToken = ["ghp", "1234567890".repeat(3)].join("_");

    describe("fork mode", () => {
      it("caps gzip inflation before an oversized fork payload is allocated", () => {
        const compressed = zlib.gzipSync(Buffer.alloc(100 * 1024)).toString("base64");
        expect(() => gunzipFromBase64(compressed, 1024)).toThrow();
      });

      it("rejects a fork whose required encoded payload exceeds the transport budget", () => {
        const transport = makeForkCapsule().forkTransport!;
        transport.mainFile.contentBase64Gzip = "A".repeat(11);

        expect(() => enforceCrossMachineForkEncodedBudget(transport, undefined, 10)).toThrow(/too large/);
      });

      it("drops side files when that rescues the fork transport budget", () => {
        const transport = makeForkCapsule().forkTransport!;
        transport.mainFile.contentBase64Gzip = "A".repeat(6);
        transport.sideFiles = [{
          relPath: "sidecar.jsonl",
          contentBase64Gzip: "A".repeat(3),
          uncompressedBytes: 1,
        }];
        const transcriptEnvelopes = {
          contentBase64Gzip: "A".repeat(2),
          uncompressedBytes: 1,
          truncated: false,
        };

        expect(enforceCrossMachineForkEncodedBudget(transport, transcriptEnvelopes, 10)).toBe(true);
        expect(transport.sideFiles).toBeUndefined();
      });

      it("validates fork transport invariants and fingerprints the whole capsule", async () => {
        installCleanCrossMachineGitFixture();
        const { service } = createService();
        const source = await service.createSession({
          laneId: "lane-1",
          provider: "codex",
          model: "gpt-5.5",
          modelId: "openai/gpt-5.5",
        });
        const transcriptEnvelope: AgentChatEventEnvelope = {
          sessionId: source.id,
          timestamp: "2026-07-10T10:00:00.000Z",
          event: { type: "user_message", messageId: "validator-message", text: "Validate me." },
        };
        const capsule = makeForkCapsule({
          handoffId: "handoff-validator-fork-1",
          source: {
            machineName: "Source Mac",
            sessionId: source.id,
            provider: "codex",
            model: source.model,
            title: null,
            laneName: "Primary",
            branchRef: "feature/primary",
            headSha: HANDOFF_TEST_SHA,
            originUrl: "git@github.com:example/ade.git",
          },
          target: { targetModelId: "openai/gpt-5.5" },
          forkTransport: {
            provider: "codex",
            nativeSessionId: "codex-thread-validator",
            kind: "codex-rollout",
            mainFile: {
              name: "rollout-codex-thread-validator.jsonl",
              ...gzipForkContent('{"type":"session_meta"}\n'),
            },
          },
          transcriptEnvelopes: {
            ...gzipForkContent(`${JSON.stringify(transcriptEnvelope)}\n`),
            truncated: false,
          },
        });
        const fingerprint = createHash("sha256").update(stableStringify(capsule), "utf8").digest("hex");

        await expect(service.validateCrossMachineSource({
          sourceSessionId: source.id,
          capsule,
          capsuleFingerprint: fingerprint,
        })).resolves.toBeUndefined();
        expect(createHash("sha256").update(stableStringify(capsule), "utf8").digest("hex")).toBe(fingerprint);

        const oversized = structuredClone(capsule);
        oversized.forkTransport!.mainFile.uncompressedBytes = 18 * 1024 * 1024 + 1;
        await expect(service.validateCrossMachineSource({
          sourceSessionId: source.id,
          capsule: oversized,
          capsuleFingerprint: createHash("sha256").update(stableStringify(oversized)).digest("hex"),
        })).rejects.toThrow("fork main file exceeds");

        const missingTransport = structuredClone(capsule);
        delete missingTransport.forkTransport;
        delete (missingTransport as { transcriptEnvelopes?: unknown }).transcriptEnvelopes;
        await expect(service.validateCrossMachineSource({
          sourceSessionId: source.id,
          capsule: missingTransport,
          capsuleFingerprint: createHash("sha256").update(stableStringify(missingTransport)).digest("hex"),
        })).rejects.toThrow("missing its fork history");

        const briefWithTranscript = structuredClone(capsule);
        briefWithTranscript.mode = "brief";
        delete briefWithTranscript.forkTransport;
        await expect(service.validateCrossMachineSource({
          sourceSessionId: source.id,
          capsule: briefWithTranscript,
          capsuleFingerprint: createHash("sha256").update(stableStringify(briefWithTranscript)).digest("hex"),
        })).rejects.toThrow("transcript history without fork mode");
      });

      it("derives Droid autonomy from ADE's own permission chip", async () => {
        // ADE always carries a generic permissionMode, and it maps onto a Droid
        // mode — so ADE does state autonomy here, deliberately. This is the
        // ADE-owned half of the rule: there IS a control for it, so ADE's value
        // wins. The omission path exists for launches that carry no permission
        // mode at all (programmatic/mobile), not for this one.
        const { service } = createService();
        const session = await service.createSession({
          laneId: "lane-1",
          provider: "droid",
          model: "claude-opus-4-6",
          modelId: "droid/claude-opus-4-6",
        });
        await service.sendMessage({ sessionId: session.id, text: "hello" });

        await vi.waitFor(() => {
          expect(mockState.droidAcquireCalls.length).toBeGreaterThan(0);
        });
        const settings = mockState.droidAcquireCalls[0]?.settings as Record<string, unknown>;
        expect(settings.autonomyLevel).toBe("low");
        expect(settings.interactionMode).toBe("auto");
        // Never null: an explicit null wedges the Droid RPC for 30 seconds.
        expect(settings.autonomyLevel).not.toBeNull();
        expect(settings.interactionMode).not.toBeNull();
      });

      it("states the Droid autonomy the user picked explicitly", async () => {
        const { service } = createService();
        const session = await service.createSession({
          laneId: "lane-1",
          provider: "droid",
          model: "claude-opus-4-6",
          modelId: "droid/claude-opus-4-6",
          droidPermissionMode: "auto-high",
        });
        await service.sendMessage({ sessionId: session.id, text: "hello" });

        await vi.waitFor(() => {
          expect(mockState.droidAcquireCalls.length).toBeGreaterThan(0);
        });
        const settings = mockState.droidAcquireCalls[0]?.settings as Record<string, unknown>;
        expect(settings.autonomyLevel).toBe("high");
        expect(settings.interactionMode).toBe("auto");
        expect(settings).not.toHaveProperty("specModeModelId");
      });

      it("maps a Droid plan session onto spec mode with autonomy off", async () => {
        // Plan must stay read-only. Spec dominates Droid's compound autonomyMode,
        // and the spec-mode model fields have to ride along with it — they are
        // gated on the stated interaction mode, so they cannot be emitted for a
        // session that stated none.
        const { service } = createService();
        const session = await service.createSession({
          laneId: "lane-1",
          provider: "droid",
          model: "claude-opus-4-6",
          modelId: "droid/claude-opus-4-6",
          interactionMode: "plan",
        });
        await service.sendMessage({ sessionId: session.id, text: "plan this" });

        await vi.waitFor(() => {
          expect(mockState.droidAcquireCalls.length).toBeGreaterThan(0);
        });
        const settings = mockState.droidAcquireCalls[0]?.settings as Record<string, unknown>;
        expect(settings.interactionMode).toBe("spec");
        expect(settings.autonomyLevel).toBe("off");
        expect(settings.specModeModelId).toBeTruthy();
      });

      it("packages Claude native history and bounded ADE transcript envelopes", async () => {
        installCleanCrossMachineGitFixture();
        installRealTranscriptParser();
        process.env.CLAUDE_CONFIG_DIR = path.join(tmpHomeRoot, "claude-fork-prepare");
        installClaudeResponseFixture({ sdkSessionId: "claude-fork-source", responseText: "ready" });
        const { service } = createService();
        const source = await service.createSession({
          laneId: "lane-1",
          provider: "claude",
          model: "claude-sonnet-5",
          modelId: "anthropic/claude-sonnet-5",
        });
        await startClaudeThread(service, source.id);
        await vi.waitFor(() => expect(readPersistedChatState(source.id).sdkSessionId).toBeTruthy());
        const sourceSdkSessionId = String(readPersistedChatState(source.id).sdkSessionId);
        const providerTranscript = `${JSON.stringify({
          type: "user",
          sessionId: sourceSdkSessionId,
          cwd: tmpRoot,
          message: { role: "user", content: "Carry provider history" },
        })}\n`;
        const providerDir = path.join(
          process.env.CLAUDE_CONFIG_DIR,
          "projects",
          tmpRoot.replace(/[^A-Za-z0-9]/g, "-"),
        );
        fs.mkdirSync(providerDir, { recursive: true });
        fs.writeFileSync(path.join(providerDir, `${sourceSdkSessionId}.jsonl`), providerTranscript, "utf8");
        const sourceEnvelope: AgentChatEventEnvelope = {
          sessionId: source.id,
          timestamp: "2026-07-10T10:00:00.000Z",
          event: { type: "user_message", messageId: "claude-envelope", text: "Carry ADE history" },
        };
        writeTestTranscriptEnvelopes(source.id, [sourceEnvelope]);

        const prepared = await service.prepareCrossMachineHandoff({
          sourceSessionId: source.id,
          handoffId: "handoff-claude-prepare-1",
          targetModelId: "anthropic/claude-sonnet-5",
          mode: "fork",
        });

        expect(prepared.usedFallbackSummary).toBe(false);
        expect(prepared.capsule.mode).toBe("fork");
        expect(prepared.capsule.forkTransport).toMatchObject({
          provider: "claude",
          kind: "claude-jsonl",
          nativeSessionId: sourceSdkSessionId,
        });
        expect(zlib.gunzipSync(Buffer.from(
          prepared.capsule.forkTransport!.mainFile.contentBase64Gzip,
          "base64",
        )).toString("utf8")).toBe(providerTranscript);
        expect(prepared.capsule.transcriptEnvelopes).toBeDefined();
        expect(prepared.capsule.brief).toBe("Fork handoff — full conversation history transported.");
      });

      it("packages an ADE Cloud rest capsule of a lane with uncommitted work: history only, no Git check, no bundle", async () => {
        // The lane is dirty: a move refuses it, but at rest the lane backup carries the code.
        installCleanCrossMachineGitFixture("feature/primary", " M src/dirty.ts\n");
        process.env.CLAUDE_CONFIG_DIR = path.join(tmpHomeRoot, "claude-rest-capsule");
        installClaudeResponseFixture({ sdkSessionId: "claude-rest-source", responseText: "ready" });
        const { service } = createService();
        const source = await service.createSession({
          laneId: "lane-1",
          provider: "claude",
          model: "claude-sonnet-5",
          modelId: "anthropic/claude-sonnet-5",
        });
        await startClaudeThread(service, source.id);
        await vi.waitFor(() => expect(readPersistedChatState(source.id).sdkSessionId).toBeTruthy());
        const sdkSessionId = String(readPersistedChatState(source.id).sdkSessionId);
        const providerTranscript = `${JSON.stringify({ type: "user", sessionId: sdkSessionId, cwd: tmpRoot, message: { role: "user", content: "Keep my history" } })}\n`;
        const providerDir = path.join(process.env.CLAUDE_CONFIG_DIR, "projects", tmpRoot.replace(/[^A-Za-z0-9]/g, "-"));
        fs.mkdirSync(providerDir, { recursive: true });
        fs.writeFileSync(path.join(providerDir, `${sdkSessionId}.jsonl`), providerTranscript, "utf8");
        vi.mocked(runGit).mockClear();

        const prepared = await service.prepareCloudRestCapsule({
          sourceSessionId: source.id,
          handoffId: "cloud-rest-dirty-1",
          targetModelId: "anthropic/claude-sonnet-5",
        });

        expect(prepared.capsule.forkTransport).toMatchObject({ provider: "claude", kind: "claude-jsonl", nativeSessionId: sdkSessionId });
        expect(zlib.gunzipSync(Buffer.from(prepared.capsule.forkTransport!.mainFile.contentBase64Gzip, "base64")).toString("utf8")).toBe(providerTranscript);
        expect(prepared.capsule.gitBundle).toBeUndefined();
        expect(prepared.capsule.source.headSha).toBe("");
        // Nothing asked origin or packed the lane's work.
        expect(vi.mocked(runGit).mock.calls.some(([args]) => args[0] === "ls-remote" || args[0] === "bundle")).toBe(false);

        // The restore takes it with no Git facts: the history lands where Claude looks for the lane.
        const restored = await service.restoreSavedCloudChat({
          sessionId: "restored-rest-1",
          laneId: "lane-1",
          modelId: "anthropic/claude-sonnet-5",
          title: null,
          envelopes: [],
          capsule: prepared.capsule,
        });
        expect(restored.restoredWith).toBe("capsule");
        const placedId = String(readPersistedChatState("restored-rest-1").sdkSessionId);
        expect(placedId).not.toBe(sdkSessionId);
        // Under the project folder named for the lane's real path, as Claude names it.
        const projectsDir = path.join(process.env.CLAUDE_CONFIG_DIR, "projects");
        const placed = fs.readdirSync(projectsDir)
          .map((dir) => path.join(projectsDir, dir, `${placedId}.jsonl`))
          .filter((file) => fs.existsSync(file));
        expect(placed).toEqual([path.join(projectsDir, fs.realpathSync(tmpRoot).replace(/[^A-Za-z0-9]/g, "-"), `${placedId}.jsonl`)]);
        expect(fs.readFileSync(placed[0]!, "utf8")).toContain("Keep my history");
      });

      // A restore resumes the agent from a capsule that ends where the saved chat ends. One that names a turn its
      // history does not hold would resume the agent without that turn, with no sign of it in the chat.
      it("a rest capsule names no turn that landed after its history was read", async () => {
        installCleanCrossMachineGitFixture();
        installRealTranscriptParser();
        process.env.CLAUDE_CONFIG_DIR = path.join(tmpHomeRoot, "claude-rest-same-moment");
        installClaudeResponseFixture({ sdkSessionId: "claude-rest-moment", responseText: "ready" });
        const { service } = createService();
        const source = await service.createSession({
          laneId: "lane-1",
          provider: "claude",
          model: "claude-sonnet-5",
          modelId: "anthropic/claude-sonnet-5",
        });
        await startClaudeThread(service, source.id);
        await vi.waitFor(() => expect(readPersistedChatState(source.id).sdkSessionId).toBeTruthy());
        const sdkSessionId = String(readPersistedChatState(source.id).sdkSessionId);
        const providerDir = path.join(process.env.CLAUDE_CONFIG_DIR, "projects", tmpRoot.replace(/[^A-Za-z0-9]/g, "-"));
        fs.mkdirSync(providerDir, { recursive: true });
        const providerFile = path.join(providerDir, `${sdkSessionId}.jsonl`);
        fs.writeFileSync(providerFile, `${JSON.stringify({ type: "user", sessionId: sdkSessionId, message: { role: "user", content: "First turn" } })}\n`, "utf8");
        const turn = (sequence: number, text: string): AgentChatEventEnvelope => ({
          sessionId: source.id,
          timestamp: `2026-07-10T10:0${sequence}:00.000Z`,
          sequence,
          event: { type: "user_message", messageId: `turn-${sequence}`, text },
        });
        writeTestTranscriptEnvelopes(source.id, [turn(1, "First turn")]);
        const readFileSync = fs.readFileSync.bind(fs);
        const reads = vi.spyOn(fs, "readFileSync").mockImplementation(((file: fs.PathOrFileDescriptor, options?: never) => {
          const content = readFileSync(file, options);
          // The next turn comes at the first moment other work can run after the history was read.
          if (typeof file === "string" && path.basename(file) === path.basename(providerFile)) {
            queueMicrotask(() => writeTestTranscriptEnvelopes(source.id, [turn(1, "First turn"), turn(2, "Second turn")]));
          }
          return content;
        }) as typeof fs.readFileSync);
        try {
          const { capsule } = await service.prepareCloudRestCapsule({
            sourceSessionId: source.id,
            handoffId: "cloud-rest-moment-1",
            targetModelId: "anthropic/claude-sonnet-5",
          });
          const unpack = (packed: { contentBase64Gzip: string }) => zlib.gunzipSync(Buffer.from(packed.contentBase64Gzip, "base64")).toString("utf8");
          expect(unpack(capsule.forkTransport!.mainFile)).toContain("First turn");
          expect(unpack(capsule.transcriptEnvelopes!)).toContain("First turn");
          expect(unpack(capsule.transcriptEnvelopes!)).not.toContain("Second turn");
        } finally {
          reads.mockRestore();
        }
        // A message sent while the chat is being read: the transcript can name it before the history does.
        const readFile = fs.promises.readFile.bind(fs.promises);
        const lateSend = vi.spyOn(fs.promises, "readFile").mockImplementation((async (file: fs.PathLike, options?: never) => {
          if (typeof file === "string" && path.basename(file).startsWith(source.id)) {
            void service.sendMessage({ sessionId: source.id, text: "Third turn" }).catch(() => undefined);
          }
          return await readFile(file, options);
        }) as typeof fs.promises.readFile);
        try {
          await expect(service.prepareCloudRestCapsule({
            sourceSessionId: source.id,
            handoffId: "cloud-rest-moment-2",
            targetModelId: "anthropic/claude-sonnet-5",
          })).rejects.toThrow("Wait for the current response");
        } finally {
          lateSend.mockRestore();
        }
      });

      it("packages only the transcript suffix after the original arrival boundary", async () => {
        installCleanCrossMachineGitFixture();
        installRealTranscriptParser();
        process.env.CODEX_HOME = path.join(tmpHomeRoot, "codex-return-suffix");
        const { service, laneService } = createService({ getLocalMachineKey: () => "machine-b" });
        const source = await service.createSession({
          laneId: "lane-1",
          provider: "codex",
          model: "gpt-5.5",
          modelId: "openai/gpt-5.5",
        });
        const threadId = "0199aaaa-bbbb-cccc-dddd-eeeeffff0011";
        source.threadId = threadId;
        source.crossMachineOrigin = {
          machineKey: "machine-a",
          machineName: "MacBook",
          sessionId: "original-chat",
          laneId: "lane-1",
        };
        source.crossMachineArrival = {
          handoffId: "first-arrival", originSessionId: "original-chat", localSequenceAtArrival: 2,
          importedIssueKeys: [`linear:worked:${makeLaneLinearIssue().id}`],
        };
        laneService.attachLinearIssueToSession({
          chatSessionId: source.id, issues: [makeLaneLinearIssue(), makeLaneLinearIssue({ id: "new" })],
        });
        const rolloutDir = path.join(process.env.CODEX_HOME, "sessions", "2026", "07", "12");
        fs.mkdirSync(rolloutDir, { recursive: true });
        const rolloutName = `rollout-2026-07-12T00-00-00-${threadId}.jsonl`;
        fs.writeFileSync(path.join(rolloutDir, rolloutName), `${JSON.stringify({
          type: "session_meta",
          payload: { id: threadId, originator: "ade_desktop", cwd: tmpRoot },
        })}\n`, "utf8");
        const envelope = (sequence: number, messageId: string, text: string, provenance?: AgentChatEventEnvelope["provenance"]): AgentChatEventEnvelope => ({
          sessionId: source.id,
          sequence,
          timestamp: "2026-07-10T10:00:00.000Z",
          event: { type: "user_message", messageId, text },
          ...(provenance ? { provenance } : {}),
        });
        writeTestTranscriptEnvelopes(source.id, [
          envelope(1, "origin-1", "Imported history one", {
            providerOrigin: "handoff_fork",
            sourceSessionId: "original-chat",
            sourceSequence: 6,
            crossMachineHandoffId: "first-arrival",
          }),
          envelope(2, "origin-2", "Imported history two", {
            providerOrigin: "handoff_fork",
            sourceSessionId: "original-chat",
            sourceSequence: 7,
            crossMachineHandoffId: "first-arrival",
          }),
          {
            ...envelope(3, "arrival-prompt", "Continue from the brief"),
            event: {
              type: "user_message",
              messageId: "arrival-prompt",
              text: "Continue from the brief",
              metadata: { kind: "cross_machine_handoff", crossMachineHandoffId: "first-arrival" },
            },
          },
          {
            sessionId: source.id,
            sequence: 4,
            timestamp: "2026-07-10T10:00:00.000Z",
            event: {
              type: "system_notice",
              noticeKind: "info",
              status: "cross_machine_handoff_arrived",
              message: "Arrived from MacBook",
              detail: {
                crossMachineHandoffArrival: {
                  handoffId: "first-arrival",
                  sourceMachineName: "MacBook",
                  sourceSessionId: "arrived-chat",
                  mode: "brief",
                  unpushedCommits: 0,
                  changedFiles: 0,
                },
              },
            },
          },
          envelope(5, "after-arrival-old", "A".repeat(8_000)),
          envelope(6, "after-arrival-new", "B".repeat(6_000)),
        ]);

        const prepared = await service.prepareCrossMachineHandoff({
          sourceSessionId: source.id,
          handoffId: "return-suffix-1",
          destinationMachineKey: "machine-a",
          targetModelId: "openai/gpt-5.5",
          mode: "fork",
        });

        expect(prepared.capsule.issueLinks?.linear.map((link) => link.issue.id)).toEqual(["new"]);
        expect(prepared.capsule.returnTo).toEqual({
          sessionId: "original-chat",
          laneId: "lane-1",
          arrivalHandoffId: "first-arrival",
        });
        const returned = zlib.gunzipSync(Buffer.from(
          prepared.capsule.transcriptEnvelopes!.contentBase64Gzip,
          "base64",
        )).toString("utf8").trim().split("\n").map((line) => JSON.parse(line) as AgentChatEventEnvelope);
        expect(returned.map((item) => item.event.type === "user_message" ? item.event.messageId : null)).toEqual([
          "after-arrival-old",
          "after-arrival-new",
        ]);
        expect(returned.some((item) =>
          item.event.type === "system_notice" && item.event.status === "cross_machine_handoff_arrived",
        )).toBe(false);

        const briefReturn = await service.prepareCrossMachineHandoff({
          sourceSessionId: source.id,
          handoffId: "return-brief-1",
          destinationMachineKey: "machine-a",
          targetModelId: "openai/gpt-5.5",
          mode: "brief",
        });
        expect(briefReturn.capsule.returnTo).toMatchObject({ sessionId: "original-chat", arrivalHandoffId: "first-arrival" });
        expect(briefReturn.capsule.brief).not.toContain("Continue from the brief");
        expect(briefReturn.capsule.brief).not.toContain("Arrived from MacBook");
        expect(briefReturn.capsule.brief).toMatch(/transcript excerpt was shortened to fit the handoff brief/i);
      });

      it.each([false, true])("packages and forks the exact Codex rollout despite an older personal copy (key route %s)", async keyed => {
        installCleanCrossMachineGitFixture();
        process.env.CODEX_HOME = path.join(tmpHomeRoot, "codex-fork-prepare");
        vi.mocked(detectAllAuth).mockResolvedValue([
          { type: "cli-subscription", cli: "codex", path: "/usr/local/bin/codex", authenticated: true, verified: true },
        ] as any);
        if (keyed) {
          const keys = await import("../ai/apiKeyStore");
          vi.spyOn(keys, "getApiCredentialSummary").mockReturnValue({
            provider: "openai", credentialId: "default", label: "Native", source: "store", createdAt: "", updatedAt: "",
          });
          vi.spyOn(keys, "getApiCredentialKey").mockReturnValue("fixture");
        }
        const { service } = createService();
        const source = await service.createSession({
          laneId: "lane-1",
          provider: "codex",
          ...(keyed ? { credentialId: "default" } : {}),
          model: "gpt-5.5",
          modelId: "openai/gpt-5.5",
        });
        const threadId = "0199aaaa-bbbb-cccc-dddd-eeeeffff0001";
        source.threadId = threadId;
        // Real rollout layout with an ADE originator — the external-import
        // discovery path deliberately filters these out, which used to make
        // fork prepare fail for ADE's own Codex chats.
        const { credentialConfigHome } = await import("./harnessPresetConfigHomes");
        const sourceHome = keyed ? credentialConfigHome(process.env.ADE_HOME!, "openai", "default") : process.env.CODEX_HOME;
        const relativeDir = path.join("sessions", "2026", "07", "12");
        const rolloutDir = path.join(sourceHome, relativeDir);
        fs.mkdirSync(rolloutDir, { recursive: true });
        const rolloutName = `rollout-2026-07-12T00-00-00-${threadId}.jsonl`;
        const rolloutContent = `${JSON.stringify({
          type: "session_meta",
          payload: { id: threadId, originator: "ade_desktop", cwd: tmpRoot },
        })}\n`;
        fs.writeFileSync(path.join(rolloutDir, rolloutName), rolloutContent, "utf8");

        const localCopy = path.join(process.env.CODEX_HOME, relativeDir, rolloutName);
        const olderContent = JSON.stringify({ type: "session_meta", payload: { id: threadId } }) + "\n";
        if (keyed) {
          fs.mkdirSync(path.dirname(localCopy), { recursive: true });
          fs.writeFileSync(localCopy, olderContent);
        }
        const prepared = await service.prepareCrossMachineHandoff({
          sourceSessionId: source.id,
          handoffId: "handoff-codex-prepare-1",
          targetModelId: "openai/gpt-5.5",
          mode: "fork",
        });

        expect(prepared.capsule.forkTransport).toMatchObject({
          provider: "codex",
          kind: "codex-rollout",
          nativeSessionId: threadId,
        });
        expect(prepared.capsule.forkTransport!.mainFile.name).toBe(rolloutName);
        expect(zlib.gunzipSync(Buffer.from(
          prepared.capsule.forkTransport!.mainFile.contentBase64Gzip,
          "base64",
        )).toString("utf8")).toBe(rolloutContent);

        if (!keyed) fs.writeFileSync(localCopy, olderContent);
        let snapshot = "";
        let forkedContent = "";
        mockState.codexResponseOverrides.set("thread/fork", (payload) => {
          snapshot = (payload.params as { path?: string }).path ?? "";
          forkedContent = fs.readFileSync(snapshot || localCopy, "utf8");
          return { thread: { id: "restored-fork" } };
        });
        const restored = await service.restoreSavedCloudChat({
          sessionId: "restored-codex-1", laneId: "lane-1", modelId: "openai/gpt-5.5",
          title: null, envelopes: [], capsule: prepared.capsule,
        });
        expect(restored.restoredWith).toBe("capsule");
        expect(forkedContent).toBe(rolloutContent);
        expect(fs.readFileSync(localCopy, "utf8")).toBe(olderContent);
        expect(fs.existsSync(snapshot)).toBe(false);
      });
    });

    describe("destination lane fast-forward", () => {
      const preflightArgs = {
        targetModelId: "anthropic/claude-sonnet-5" as const,
        sourceBranchRef: "feature/primary",
        sourceHeadSha: HANDOFF_TEST_SHA,
      };

      const authorizeClaude = () => {
        vi.mocked(detectAllAuth).mockResolvedValue([
          { type: "cli-subscription", cli: "claude", path: "/usr/local/bin/claude", authenticated: true, verified: true },
        ] as any);
      };

      it.each([
        ["claude", "anthropic/claude-sonnet-5", "anthropic"],
        ["codex", "openai/gpt-6.3-astra", "openai"],
      ] as const)("checks the %s route before touching a destination lane", async (provider, targetModelId, vendor) => {
        installCrossMachineDestinationLaneGitFixture({ behindBy: 3 });
        const keys = await import("../ai/apiKeyStore");
        const summary = vi.spyOn(keys, "getApiCredentialSummary").mockReturnValue(null);
        const shared = vi.spyOn(await import("../ai/accountProviderKeys"), "listAccountProviderApiKeys");
        vi.spyOn(keys, "getApiCredentialKey").mockReturnValue("test-key");
        vi.stubEnv("DAEX_CLOUD_INSTANCE_ID", "cloudbox02");
        const { service } = createService();
        try {
          const args = { ...preflightArgs, targetModelId, sourceProvider: provider };
          const key = { ...args, targetCredentialId: "default" };
          vi.mocked(runGit).mockClear();
          const plan = await service.preflightCrossMachineDestination({ ...args, targetAccount: true });
          expect(plan.providerAuthorized).toBe(false);
          expect(plan.blockingErrors.join(" ")).toMatch(/CLI/);
          expect((await service.preflightCrossMachineDestination(key)).blockingErrors.join(" ")).toMatch(/API key/);
          expect(await service.preflightCrossMachineDestination({ ...key, cliToolType: provider })).toMatchObject({ providerAuthorized: false });
          expect(await service.preflightCrossMachineDestination({ ...args, cliToolType: provider, inheritedUnattended: true })).toMatchObject({ providerAuthorized: false });
          expect(runGit).not.toHaveBeenCalled();
          const cli = await service.preflightCrossMachineDestination({ ...args, cliToolType: provider });
          expect(cli).toMatchObject({ blockingErrors: [], laneFastForward: { behindBy: 3 } });
          vi.mocked(detectAllAuth).mockResolvedValue([]);
          const local = { provider: vendor, credentialId: "default", label: "Native", source: "store", createdAt: "", updatedAt: "" } as const;
          summary.mockReturnValue(local);
          expect(await service.preflightCrossMachineDestination(key)).toMatchObject({ providerAuthorized: true, blockingErrors: [] });

          // A kept Cloud lane can move to a personal computer only if the
          // key behind its "default" slot is the shared key there too.
          vi.unstubAllEnvs();
          const route = { credentialId: "default" } as const;
          const keyVersion = "a".repeat(32);
          shared.mockResolvedValue([{
            provider: vendor, ...route, label: "Shared", maskedTail: null, where: { mode: "everywhere", machines: [] },
            availableHere: true, availableOnCloud: true, useWhenSignedOut: false, keyVersion,
          }]);
          summary.mockReturnValue({ ...local, keyVersion: "b".repeat(32) });
          await expect(service.preflightSavedCloudChat(targetModelId, route)).rejects.toThrow(/same API key/);
          await expect(service.preflightSavedCloudCli(provider, route, null)).rejects.toThrow(/same API key/);
          summary.mockReturnValue({ ...local, keyVersion });
          await expect(service.preflightSavedCloudChat(targetModelId, route)).resolves.toBeUndefined();
          await expect(service.preflightSavedCloudCli(provider, route, null)).resolves.toBeUndefined();
        } finally {
          shared.mockRestore();
          vi.unstubAllEnvs();
          service.forceDisposeAll();
        }
      });

      it.each([
        ["move", {}],
        ["replay without the source login", { mode: "fork", sourceProvider: "cursor" }],
      ] as const)("offers a fast-forward for a clean lane behind the source on %s", async (kind, route) => {
        installCrossMachineDestinationLaneGitFixture({ behindBy: 3 });
        authorizeClaude();
        const { service } = createService();
        const result = await service.preflightCrossMachineDestination({ ...preflightArgs, ...route });
        if (kind !== "move") expect(result.forkHandoffSupport?.supported).toBe(true);
        expect(result.blockingErrors).toEqual([]);
        expect(result.laneFastForward).toEqual({ laneId: "lane-1", laneName: "Primary", behindBy: 3 });
        expect(result.warnings.some(w => w.includes("fast-forward"))).toBe(true);
      });

      it.each([
        ["dirty", { dirty: true, rebaseInProgress: false }, "uncommitted changes"],
        ["rebasing", { dirty: false, rebaseInProgress: true }, "rebase in progress"],
      ])("does not offer a fast-forward for a %s destination lane", async (_label, status, message) => {
        installCrossMachineDestinationLaneGitFixture();
        authorizeClaude();
        const { service, laneService } = createService();
        const lane = await laneService.getSummary("lane-1");
        Object.assign(lane.status, status);

        const result = await service.preflightCrossMachineDestination(preflightArgs);

        expect(result).not.toHaveProperty("laneFastForward");
        expect(result.blockingErrors.join(" ")).toContain(message);
        expect(result.blockingErrors).toContain("Destination lane 'Primary' is not at the source commit.");
      });

      it("labels a non-ancestor destination lane as diverged", async () => {
        installCrossMachineDestinationLaneGitFixture({
          laneHead: HANDOFF_DIVERGED_SHA,
          ancestorExitCode: 1,
        });
        authorizeClaude();
        const { service } = createService();

        const result = await service.preflightCrossMachineDestination(preflightArgs);

        expect(result).not.toHaveProperty("laneFastForward");
        expect(result.blockingErrors).toContain(
          "Destination lane 'Primary' has diverged from the source commit.",
        );
      });

      it.each([
        ["dirty", { dirtyPorcelain: " M src/dirty.ts\n" }, "uncommitted changes"],
        ["rebasing", {}, "rebase"],
        ["moved remote", { remoteHead: HANDOFF_DIVERGED_SHA }, "no longer points"],
        ["unreachable commit", { expectedReachable: false }, "cannot reach"],
        ["divergence", { laneHead: HANDOFF_DIVERGED_SHA, ancestorExitCode: 1 }, "not an ancestor"],
      ] as const)("refuses a fast-forward before any merge for %s", async (reason, git, expected) => {
        installCrossMachineDestinationLaneGitFixture(git);
        const { service, laneService } = createService();
        if (reason === "rebasing") (await laneService.getSummary("lane-1")).status.rebaseInProgress = true;
        vi.mocked(runGit).mockClear();
        await expect(service.fastForwardCrossMachineHandoffLane({
          laneId: "lane-1", expectedHead: HANDOFF_TEST_SHA,
        })).rejects.toThrow(expected);
        expect(vi.mocked(runGit).mock.calls.some(([args]) => args[0] === "merge")).toBe(false);
      });

      it("fast-forwards a clean behind lane with git merge --ff-only", async () => {
        installCrossMachineDestinationLaneGitFixture();
        const { service } = createService();

        await expect(service.fastForwardCrossMachineHandoffLane({
          laneId: "lane-1",
          expectedHead: HANDOFF_TEST_SHA,
        })).resolves.toEqual({ ok: true, head: HANDOFF_TEST_SHA });
        expect(runGit).toHaveBeenCalledWith(
          ["merge", "--ff-only", HANDOFF_TEST_SHA],
          expect.objectContaining({ cwd: tmpRoot, timeoutMs: 60_000 }),
        );
        expect(vi.mocked(runGit).mock.calls.some(([args]) => args.includes("--force"))).toBe(false);
        expect(vi.mocked(runGit).mock.calls.some(([args]) => args[0] === "reset")).toBe(false);
      });
    });

    it("builds a bounded portable capsule only after the source is clean and published", async () => {
      installCleanCrossMachineGitFixture();
      const { service, laneService } = createService();
      const source = await service.createSession({
        laneId: "lane-1",
        provider: "opencode",
        model: "",
        modelId: "opencode/openai/gpt-5.4",
      });
      laneService.attachLinearIssueToSession({
        chatSessionId: source.id,
        issues: [makeLaneLinearIssue()],
      });

      const prepared = await service.prepareCrossMachineHandoff({
        sourceSessionId: source.id,
        handoffId: "handoff-source-1",
        targetModelId: "opencode/openai/gpt-5.4-mini",
        continuationPrompt: `Continue with the destination integration test. token=${fakeGitHubToken}`,
      });

      expect(prepared.capsule).toMatchObject({
        version: 1,
        handoffId: "handoff-source-1",
        source: {
          branchRef: "feature/primary",
          headSha: HANDOFF_TEST_SHA,
          originUrl: "git@github.com:example/ade.git",
        },
        continuationPrompt: "Continue with the destination integration test. token=[REDACTED]",
      });
      expect(prepared.capsule.linearIssues).toEqual([expect.objectContaining({ identifier: "ADE-123" })]);
      expect(prepared.capsule.issueLinks?.linear).toMatchObject([{ issue: makeLaneLinearIssue(), role: "worked" }]);
      expect(prepared.capsule.brief.length).toBeLessThanOrEqual(16_000);
      expect(prepared.capsuleFingerprint).toMatch(/^[0-9a-f]{64}$/);
      expect(prepared.sanitizedSensitiveContext).toBe(true);
      expect(JSON.stringify(prepared.capsule)).not.toContain("threadId");
      expect(JSON.stringify(prepared.capsule)).not.toContain("sdkSessionId");
    });

    it("inherits source settings into the capsule while preserving explicit target overrides", async () => {
      installCleanCrossMachineGitFixture();
      const { service } = createService();
      const source = await service.createSession({
        laneId: "lane-1",
        provider: "opencode",
        model: "",
        modelId: "opencode/openai/gpt-5.4",
      });
      Object.assign(source, {
        reasoningEffort: "high",
        fastMode: true,
        claudePermissionMode: "bypassPermissions",
        codexApprovalPolicy: "never",
        codexSandbox: "danger-full-access",
        codexConfigSource: "config-toml",
        opencodePermissionMode: "full-auto",
        droidPermissionMode: "agi",
        permissionMode: "full-auto",
        cursorModeId: "plan",
        cursorConfigValues: { privateSetting: "machine-local" },
      });

      const inherited = await service.prepareCrossMachineHandoff({
        sourceSessionId: source.id,
        handoffId: "handoff-settings-inherited-1",
        targetModelId: "opencode/openai/gpt-5.4-mini",
      });
      expect(inherited.capsule.target).toEqual({
        targetModelId: "opencode/openai/gpt-5.4-mini",
        reasoningEffort: "high",
        fastMode: true,
        claudePermissionMode: "bypassPermissions",
        codexApprovalPolicy: "never",
        codexSandbox: "danger-full-access",
        codexConfigSource: "config-toml",
        opencodePermissionMode: "full-auto",
        droidPermissionMode: "agi",
        permissionMode: "full-auto",
        cursorModeId: "plan",
      });

      const overridden = await service.prepareCrossMachineHandoff({
        sourceSessionId: source.id,
        handoffId: "handoff-settings-overridden-1",
        targetModelId: "opencode/openai/gpt-5.4-mini",
        reasoningEffort: null,
        fastMode: false,
        claudePermissionMode: "plan",
        codexApprovalPolicy: "on-request",
        codexSandbox: "workspace-write",
        codexConfigSource: "flags",
        opencodePermissionMode: "edit",
        droidPermissionMode: "auto-low",
        permissionMode: "edit",
        cursorModeId: null,
      });
      expect(overridden.capsule.target).toEqual({
        targetModelId: "opencode/openai/gpt-5.4-mini",
        reasoningEffort: null,
        fastMode: false,
        claudePermissionMode: "plan",
        codexApprovalPolicy: "on-request",
        codexSandbox: "workspace-write",
        codexConfigSource: "flags",
        opencodePermissionMode: "edit",
        droidPermissionMode: "auto-low",
        permissionMode: "edit",
        cursorModeId: null,
      });
      expect(overridden.capsule.target).not.toHaveProperty("cursorConfigValues");
    });

    it("removes credentials from remote URLs, titles, and lane names before transfer", async () => {
      installCleanCrossMachineGitFixture(
        "feature/primary",
        "",
        `https://git-user:${fakeGitHubToken}@github.com/example/ade.git?token=secret-value#credential`,
      );
      const { service, laneService } = createService();
      const source = await service.createSession({
        laneId: "lane-1",
        provider: "opencode",
        model: "",
        modelId: "opencode/openai/gpt-5.4",
      });
      await service.updateSession({
        sessionId: source.id,
        title: `Review token=${fakeGitHubToken}`,
        manuallyNamed: true,
      });
      const lane = await laneService.getSummary("lane-1");
      // A worktree lane travels under its own name (a primary lane travels
      // under its branch), so that name is what must be scrubbed.
      laneService.getSummary.mockResolvedValue({
        ...lane,
        laneType: "worktree",
        name: "Deploy password=super-secret-value",
      });

      const prepared = await service.prepareCrossMachineHandoff({
        sourceSessionId: source.id,
        handoffId: "handoff-scrubbed-1",
        targetModelId: "opencode/openai/gpt-5.4-mini",
      });

      expect(prepared.capsule.source.originUrl).toBe("https://github.com/example/ade.git");
      expect(prepared.capsule.source.title).toBe("Review token=[REDACTED]");
      expect(prepared.capsule.source.laneName).toBe("Deploy password=[REDACTED]");
      expect(JSON.stringify(prepared.capsule)).not.toMatch(/ghp_|super-secret|secret-value|git-user/i);
      expect(prepared.sanitizedSensitiveContext).toBe(true);
    });

    it("blocks a dirty source lane before generating or transferring context", async () => {
      installCleanCrossMachineGitFixture("feature/primary", " M src/dirty.ts\n");
      const { service, aiIntegrationService } = createService();
      const source = await service.createSession({
        laneId: "lane-1",
        provider: "opencode",
        model: "",
        modelId: "opencode/openai/gpt-5.4",
      });
      vi.mocked(streamText).mockClear();
      vi.mocked(aiIntegrationService.summarizeTerminal).mockClear();

      // The refusal names the blocker (the dirty file count), not a generic error.
      await expect(service.prepareCrossMachineHandoff({
        sourceSessionId: source.id,
        handoffId: "handoff-dirty-1",
        targetModelId: "opencode/openai/gpt-5.4-mini",
      })).rejects.toThrow(/1 uncommitted change\b/);
      // Nothing was generated from the chat, and nothing reached git's remote.
      expect(streamText).not.toHaveBeenCalled();
      expect(aiIntegrationService.summarizeTerminal).not.toHaveBeenCalled();
      expect(vi.mocked(runGit).mock.calls.some(([args]) => args[0] === "bundle" || args[0] === "push")).toBe(false);
    });

    it("revalidates source cleanliness immediately before destination acceptance", async () => {
      installCleanCrossMachineGitFixture();
      const { service } = createService();
      const source = await service.createSession({
        laneId: "lane-1",
        provider: "opencode",
        automationId: "auto-1",
        model: "",
        modelId: "opencode/openai/gpt-5.4",
      });
      const prepared = await service.prepareCrossMachineHandoff({
        sourceSessionId: source.id,
        handoffId: "handoff-revalidate-1",
        targetModelId: "opencode/openai/gpt-5.4-mini",
      });
      expect(prepared.capsule.source.inheritedUnattended).toBe(true);
      installCleanCrossMachineGitFixture("feature/primary", " M src/changed-after-review.ts\n");

      await expect(service.validateCrossMachineSource({
        sourceSessionId: source.id,
        capsule: prepared.capsule,
        capsuleFingerprint: prepared.capsuleFingerprint,
      })).rejects.toThrow(/1 uncommitted change\b/);
    });

    it("blocks handoff when a source turn starts during brief generation", async () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date("2026-07-10T12:00:00.000Z"));
        installCleanCrossMachineGitFixture();
        vi.mocked(detectAllAuth).mockResolvedValue([
          { type: "api-key", provider: "openai" },
          { type: "cli-subscription", cli: "claude", authenticated: true, verified: true },
        ] as any);
        vi.mocked(streamText).mockReturnValue({
          fullStream: (async function* () {
            yield { type: "finish", totalUsage: { inputTokens: 1, outputTokens: 1 } };
          })(),
        } as any);
        vi.mocked(parseAgentChatTranscript).mockImplementation((raw) =>
          raw.split(/\r?\n/)
            .filter((line) => line.trim().length > 0)
            .flatMap((line) => {
              try {
                const parsed = JSON.parse(line) as AgentChatEventEnvelope;
                return parsed?.event ? [parsed] : [];
              } catch {
                return [];
              }
            }),
        );
        const { service, aiIntegrationService } = createService();
        const source = await service.createSession({
          laneId: "lane-1",
          provider: "codex",
          model: "gpt-5.5",
          modelId: "openai/gpt-5.5",
        });
        vi.mocked(aiIntegrationService.summarizeTerminal).mockImplementationOnce(async () => {
          vi.setSystemTime(new Date("2026-07-10T12:00:01.000Z"));
          await service.sendMessage({
            sessionId: source.id,
            text: "This arrived while the handoff brief was being generated.",
          }, { awaitDispatch: true });
          return {
            text: "## Current goal\n- Continue after the source chat changed.",
            structuredOutput: null,
            provider: "codex",
            model: "openai/gpt-5.5",
            sessionId: null,
            inputTokens: null,
            outputTokens: null,
            durationMs: 1,
          } as any;
        });

        const prepared = await service.prepareCrossMachineHandoff({
          sourceSessionId: source.id,
          handoffId: "handoff-mid-prepare-activity-1",
          targetModelId: "openai/gpt-5.5",
        });

        expect(aiIntegrationService.summarizeTerminal).toHaveBeenCalled();
        expect(prepared.capsule.createdAt).toBe("2026-07-10T12:00:00.000Z");
        await expect(service.validateCrossMachineSource({
          sourceSessionId: source.id,
          capsule: prepared.capsule,
          capsuleFingerprint: prepared.capsuleFingerprint,
        })).rejects.toThrow("Wait for the current response to finish before handing off this chat.");
      } finally {
        vi.useRealTimers();
      }
    });

    it("retries a replay whose metadata write failed before marking the destination ready", async () => {
      const branchRef = "feature/handoff-disk-retry";
      installCleanCrossMachineGitFixture(branchRef);
      vi.mocked(detectAllAuth).mockResolvedValue([
        { type: "cli-subscription", cli: "codex", path: "/usr/local/bin/codex", authenticated: true, verified: true },
      ] as any);
      const { db, values } = handoffDb();
      const { service } = createService({ db });
      const capsule = makeForkCapsule({
        mode: "fork", forkTransport: undefined,
        source: { ...makeForkCapsule().source, branchRef },
        target: { targetModelId: "openai/gpt-5.5" },
        transcriptEnvelopes: { truncated: false, ...gzipForkContent(JSON.stringify({
          sessionId: "source-session", timestamp: "2026-07-10T10:00:00.000Z",
          event: { type: "user_message", messageId: "original", text: "Survive a full destination disk." },
        })) },
        continuationPrompt: "Continue from the destination lane.",
      });
      const input = { capsule, capsuleFingerprint: createHash("sha256").update(stableStringify(capsule), "utf8").digest("hex") };
      const rename = fs.renameSync;
      const failure = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
        if (String(to).includes(`${path.sep}chat-sessions${path.sep}`) && String(to).endsWith(".json")
          && fs.readFileSync(from, "utf8").includes("Survive a full destination disk.")) {
          throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
        }
        rename(from, to);
      });
      try {
        await expect(service.acceptCrossMachineHandoff(input)).rejects.toThrow(/save the chat history/);
        expect([...values.values()].some(row => (row as { forkMaterializedAt?: string }).forkMaterializedAt)).toBe(false);
        expect(mockState.codexRequestPayloads.some(p => p.method === "turn/start")).toBe(false);
      } finally {
        failure.mockRestore();
      }
      const accepted = await service.acceptCrossMachineHandoff(input);
      expect(accepted.reusedSession).toBe(true);
      const turns = mockState.codexRequestPayloads.filter(p => p.method === "turn/start");
      expect(turns).toHaveLength(1);
      expect(JSON.stringify(turns[0]?.params)).toContain("Survive a full destination disk.");
    });

    it.each(["brief", "fork"] as const)("dispatches a %s on the destination with its context exactly once", async mode => {
      const branchRef = "feature/handoff";
      const destinationToken = ["ghp", "destination-token"].join("_");
      installCleanCrossMachineGitFixture(branchRef);
      vi.mocked(detectAllAuth).mockResolvedValue([
        { type: "cli-subscription", cli: "codex", path: "/usr/local/bin/codex", authenticated: true, verified: true },
      ] as any);
      vi.mocked(streamText).mockReturnValue({
        fullStream: (async function* () {
          yield { type: "finish", totalUsage: { inputTokens: 1, outputTokens: 1 } };
        })(),
      } as any);
      const { db, values } = handoffDb();
      const borrowedComputersMoved: string[][] = [];
      const { service, laneService, sessionService } = createService({
        db,
        getLocalGitHubToken: () => destinationToken,
        cloudRunnerChats: {
          ended: () => {},
          reopened: () => {},
          moved: (from: string, to: string) => borrowedComputersMoved.push([from, to]),
        },
      });
      const link = { id: "link", role: "worked", source: "chat_attach", includeInPr: true, closeOnMerge: false,
        sessionId: "source-session", laneId: "source-lane", createdAt: "", updatedAt: "" } as const;
      const timestamps = { createdAt: "2026-07-10T12:00:00.000Z", updatedAt: "2026-07-10T12:00:00.000Z" };
      const capsule = makeForkCapsule({
        issueLinks: {
          linear: [{ ...link, issue: makeLaneLinearIssue() }],
          jira: [{ ...link, issue: { ...timestamps, id: "J1", title: "Issue", key: "DEV-1", projectKey: "DEV",
            siteUrl: "https://example.atlassian.net", url: "https://example.atlassian.net/browse/DEV-1", labels: [],
            statusName: "Open", statusCategory: "new", issueTypeName: "Task", priorityName: null, assigneeName: null } }],
          github: [{ ...link, issue: { ...timestamps, id: "G1", title: "Task", number: 123, owner: "example", repo: "ade",
            url: "https://github.com/example/ade/issues/123", state: "open", labels: [], assignees: [] } }],
        },
        mode, forkTransport: undefined,
        source: { ...makeForkCapsule().source, branchRef },
        target: { targetModelId: "openai/gpt-5.5" },
        brief: "Finish the original brief.",
        transcriptEnvelopes: mode === "fork" ? { truncated: false, ...gzipForkContent(JSON.stringify({
          sessionId: "source-session", timestamp: timestamps.createdAt,
          event: { type: "user_message", messageId: "first", text: "Retain the original transcript." },
        })) } : undefined,
        continuationPrompt: "Continue from the destination lane.",
      });
      const fingerprint = createHash("sha256").update(stableStringify(capsule), "utf8").digest("hex");

      const first = await service.acceptCrossMachineHandoff({ capsule, capsuleFingerprint: fingerprint });
      const second = await service.acceptCrossMachineHandoff({ capsule, capsuleFingerprint: fingerprint });

      const turns = mockState.codexRequestPayloads.filter(p => p.method === "turn/start");
      expect(turns).toHaveLength(1);
      const input = JSON.stringify(turns[0]?.params);
      expect(input).toContain(mode === "fork" ? "Retain the original transcript." : "Finish the original brief.");
      expect(input).toContain(capsule.continuationPrompt);
      expect(second.laneId).toBe(first.laneId);
      expect(second.session.id).toBe(first.session.id);
      expect(second.reusedLane).toBe(true);
      expect(second.reusedSession).toBe(true);
      expect(laneService.importBranch).toHaveBeenCalledTimes(1);
      expect(sessionService.create).toHaveBeenCalledTimes(1);
      expect(laneService.listLinearIssuesForSession({ chatSessionId: first.session.id })).toMatchObject([{ issue: makeLaneLinearIssue() }]);
      expect(laneService.listGitHubIssuesForSession({ chatSessionId: first.session.id })).toMatchObject([{ role: "worked", includeInPr: true, closeOnMerge: false, issue: capsule.issueLinks!.github[0].issue }]);
      expect(laneService.listJiraIssuesForSession({ chatSessionId: first.session.id })).toMatchObject([{ role: "worked", includeInPr: true, closeOnMerge: false, issue: capsule.issueLinks!.jira[0].issue }]);
      // The cloud computers it borrowed are this copy's, also when the machine it left never says so.
      expect(borrowedComputersMoved).toEqual([["source-session", first.session.id]]);
      const expectedAuthorization = `AUTHORIZATION: basic ${Buffer.from(
        `x-access-token:${destinationToken}`,
        "utf8",
      ).toString("base64")}`;
      const remoteAuthCalls = vi.mocked(runGit).mock.calls.filter(([args]) =>
        args[0] === "ls-remote" || args[0] === "fetch",
      );
      // Preflight now fetches before evaluating whether an existing lane is a
      // strict ancestor; acceptance fetches again at its mutation boundary.
      expect(remoteAuthCalls).toHaveLength(3);
      const extraHeaderKey = "http.https://github.com/.extraheader";
      for (const [, options] of remoteAuthCalls) {
        const env = options?.env ?? {};
        expect(env).toMatchObject({ GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "Never" });
        const entries = Array.from({ length: Number(env.GIT_CONFIG_COUNT ?? 0) }, (_, index) => [
          env[`GIT_CONFIG_KEY_${index}`],
          env[`GIT_CONFIG_VALUE_${index}`],
        ]);
        // A reset entry first clears any extraheader a clone left behind, so
        // GitHub sees exactly one Authorization header: this machine's token.
        expect(entries[0]).toEqual([extraHeaderKey, ""]);
        expect(entries.filter(([key, value]) => key === extraHeaderKey && value)).toEqual([
          [extraHeaderKey, expectedAuthorization],
        ]);
      }
      expect(Array.from(values.values())).toEqual(expect.arrayContaining([
        expect.objectContaining({
          handoffId: capsule.handoffId,
          state: "complete",
          laneId: first.laneId,
          sessionId: first.session.id,
        }),
      ]));
      expect(JSON.stringify(Array.from(values.values()))).not.toContain(destinationToken);
    });

    it("carries the chat's fallback chain to the destination, without its live state or a foreign account id", async () => {
      const branchRef = "feature/handoff-chain";
      installCleanCrossMachineGitFixture(branchRef);
      vi.mocked(detectAllAuth).mockResolvedValue([
        { type: "cli-subscription", cli: "codex", path: "/usr/local/bin/codex", authenticated: true, verified: true },
      ] as any);
      vi.mocked(streamText).mockReturnValue({
        fullStream: (async function* () {
          yield { type: "finish", totalUsage: { inputTokens: 1, outputTokens: 1 } };
        })(),
      } as any);
      const { db } = handoffDb();
      const { service } = createService({ db, getLocalGitHubToken: () => ["ghp", "destination-token"].join("_") });
      const capsule: AgentChatCrossMachineHandoffCapsule = {
        version: 1,
        handoffId: "handoff-chain-1",
        route: { label: "Codex", account: { email: "same@example.com", accountId: "acct-work" } },
        createdAt: "2026-07-10T12:00:00.000Z",
        source: {
          machineName: "MacBook", sessionId: "source-session-chain", provider: "codex", model: "openai/gpt-5.5",
          title: "Chain move", laneName: "Chain lane", branchRef, headSha: HANDOFF_TEST_SHA, originUrl: "https://github.com/example/ade.git",
        },
        target: { targetModelId: "openai/gpt-5.5" },
        brief: "## Current goal\n- Keep going.",
        artifacts: { fileChanges: [], commands: [], errors: [] },
        linearIssues: [],
        continuationPrompt: "Continue.",
        fallbackChain: {
          steps: [
            { modelId: "anthropic/claude-sonnet-5-5", provider: "claude", account: { kind: "account", instanceId: "claude-2" }, accountLabel: "nobody@example.com" },
            { modelId: "openai/gpt-5.4", provider: "codex", account: { kind: "most_room" } },
          ],
          end: "stop", returnWhenReset: true, updatedAt: "2026-07-10T11:00:00.000Z",
        },
      };
      const fingerprint = createHash("sha256").update(stableStringify(capsule), "utf8").digest("hex");

      const store = getMachineProviderInstanceStore();
      const addWorkspace = async (label: string, account_id?: string, email: string | null = "same@example.com") => {
        const instance = store.create({ provider: "codex", label }).instance;
        fs.mkdirSync(instance.configHome, { recursive: true });
        const claims = email ? Buffer.from(JSON.stringify({ email })).toString("base64url") : null;
        fs.writeFileSync(path.join(instance.configHome, "auth.json"), JSON.stringify({ tokens: { account_id, ...(claims ? { id_token: `h.${claims}.s` } : {}) } }));
        await store.refreshAccounts("codex");
        return instance.id;
      };
      store.setDefault(await addWorkspace("Personal", "acct-personal"));
      const accept = () => service.acceptCrossMachineHandoff({ capsule, capsuleFingerprint: fingerprint });
      await expect(accept()).rejects.toThrow(/workspace/);
      await addWorkspace("Legacy");
      await expect(accept()).rejects.toThrow(/workspace/);
      // Destination workspace matched by accountId even before email is known.
      const work = await addWorkspace("Work", "acct-work", null);
      const summary = await service.getSessionSummary((await accept()).session.id);
      expect(summary?.instanceId).toBe(work);
      expect(summary?.fallbackChain).toMatchObject({ end: "stop", returnWhenReset: true });
      // No account with that email here: the step stays named instead of pointing at whichever login is "claude-2" here.
      expect(summary?.fallbackChain?.steps).toEqual([
        expect.objectContaining({ modelId: "anthropic/claude-sonnet-5-5", account: { kind: "account", instanceId: "missing:nobody@example.com" }, accountLabel: "nobody@example.com" }),
        { modelId: "openai/gpt-5.4", provider: "codex" },
      ]);
      expect(summary?.fallbackChainState).toBeUndefined();
    });

    it("returns to the original chat once and unlocks it across receipt retries", async () => {
      installCleanCrossMachineGitFixture();
      vi.mocked(detectAllAuth).mockResolvedValue([
        { type: "cli-subscription", cli: "droid", path: "/usr/local/bin/droid", authenticated: true, verified: true },
      ] as any);
      const { db, values } = handoffDb();
      const scheduler = {
        start: vi.fn(async () => {}),
        dispose: vi.fn(),
        upsert: vi.fn(async (_row: { status?: string }) => ({ id: "schedule-original" })),
        list: vi.fn(() => [{ id: "schedule-original", kind: "wakeup", prompt: "Resume this chat after return.", status: "cancelled" }]),
        isSessionPaused: vi.fn(() => false),
        waitingForResume: vi.fn(() => []),
        takeUntoldWaiting: vi.fn(() => []),
        isGlobalPaused: vi.fn(() => false),
        nextWakeAt: vi.fn(() => null),
        refreshGlobalPause: vi.fn(async () => {}),
        setSessionPaused: vi.fn(async () => {}),
        cancel: vi.fn(async (_id: string) => null),
        markFired: vi.fn(async () => null),
        setSchedulePaused: vi.fn(async () => null),
        claimNativeFire: vi.fn(() => null),
        recordTurnStarted: vi.fn(async () => {}),
        recordTurnFinished: vi.fn(async () => {}),
      };
      const events: AgentChatEventEnvelope[] = [];
      const { service, sessionService, laneService } = createService({
        db,
        getLocalMachineKey: () => "machine-a",
        createScheduledWorkScheduler: (() => scheduler as any) as any,
        onEvent: (event: AgentChatEventEnvelope) => events.push(event),
      });
      const original = await service.createSession({
        laneId: "lane-1",
        provider: "droid",
        model: "custom:claude-sonnet-5-thinking-32000",
        modelId: "droid/custom:claude-sonnet-5-thinking-32000",
      });
      seedContinuedCrossMachineMove(values, original.id);
      const capsule = makeReturnBriefCapsule({
        handoffId: "return-receipt-1",
        originalSessionId: original.id,
        arrivalHandoffId: "original-handoff",
      });
      const linear = laneService.attachLinearIssueToSession({ chatSessionId: original.id, issues: [makeLaneLinearIssue()] });
      capsule.issueLinks = { linear, jira: [], github: [] };
      capsule.scheduledWork = [{
        id: "schedule-original",
        kind: "wakeup",
        prompt: "Resume this chat after return.",
        runAt: "2026-07-10T13:00:00.000Z",
      }];
      const fingerprint = createHash("sha256").update(stableStringify(capsule), "utf8").digest("hex");

      const first = await service.acceptCrossMachineHandoff({ capsule, capsuleFingerprint: fingerprint });
      const second = await service.acceptCrossMachineHandoff({ capsule, capsuleFingerprint: fingerprint });

      expect(laneService.attachLinearIssueToSession).toHaveBeenCalledTimes(1);
      expect(first.session.id).toBe(original.id);
      expect(second.session.id).toBe(original.id);
      expect(sessionService.create).toHaveBeenCalledTimes(1);
      expect(mockState.droidPromptCalls).toHaveLength(1);
      expect(scheduler.upsert.mock.calls.map(([row]) => row.status)).toEqual(["scheduled"]);
      expect(events.filter((event) => event.event.type === "system_notice" && event.event.status === "cross_machine_handoff_returned")).toHaveLength(1);
      expect(values.get(`agent-chat-cross-machine-return:v1:${capsule.handoffId}`)).toMatchObject({
        handoffId: capsule.handoffId,
        capsuleFingerprint: fingerprint,
        sessionId: original.id,
        laneId: "lane-1",
        state: "complete",
      });
      const persistedMove = values.get(`agent-chat-cross-machine-move:v1:${original.id}`) as {
        record: NonNullable<Parameters<typeof crossMachineMoveLock>[0]>;
      };
      expect(persistedMove.record).toMatchObject({ state: "returned", targetSessionId: null, continuedOn: null });
      expect(crossMachineMoveLock(persistedMove.record)).toBeNull();
    });

    it("keeps a Cloud CLI prompt unsent when its own Claude history is missing or cannot resume", async () => {
      const keys = await import("../ai/apiKeyStore");
      const { credentialConfigHome } = await import("./harnessPresetConfigHomes");
      vi.spyOn(keys, "getApiCredentialSummary").mockReturnValue({
        provider: "anthropic", credentialId: "default", label: "Native", source: "store", createdAt: "", updatedAt: "",
      });
      vi.spyOn(keys, "getApiCredentialKey").mockReturnValue("fixture");
      vi.stubEnv("DAEX_CLOUD_INSTANCE_ID", "cloudbox02");
      const otherHome = path.join(tmpHomeRoot, "other-claude");
      vi.stubEnv("CLAUDE_CONFIG_DIR", otherHome);
      const create = vi.fn();
      const resumeSession = vi.fn(async () => { throw new Error("PTY unavailable"); });
      const { service, sessionService } = createService({ ptyService: { create, resumeSession } });
      try {
        const sessionId = "keyed-claude";
        const targetId = "12ef3456-1234-4567-890a-123456789012";
        sessionService.create({ sessionId, laneId: "lane-1", toolType: "claude", ptyId: null });
        Object.assign(mockState.sessions.get(sessionId)!, {
          resumeMetadata: { provider: "claude", targetId, launch: { credentialId: "default" } },
        });
        sessionService.end({ sessionId, status: "completed" });
        const writeHistory = (home: string, content: string) => {
          const dir = path.join(home, "projects", tmpRoot.replace(/[^A-Za-z0-9]/g, "-"));
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(path.join(dir, targetId + ".jsonl"), JSON.stringify({
            type: "user", sessionId: targetId, cwd: tmpRoot, message: { role: "user", content },
          }) + "\n");
        };
        const args = { sourceSessionId: sessionId, handoffId: "cloud-cli-history", targetModelId: "anthropic/claude-sonnet-5" };
        writeHistory(otherHome, "Other login");
        expect((await service.prepareCloudRestCapsule(args)).capsule.cli?.conversation).toBeUndefined();
        writeHistory(credentialConfigHome(process.env.ADE_HOME!, "anthropic", "default"), "Original conversation");
        const { capsule } = await service.prepareCloudRestCapsule(args);
        expect(capsule.cli?.continuation).toBe("resume");
        const restore = { sessionId: "restored-claude", laneId: "lane-1", toolType: "claude", title: null, capsule, prompt: "Continue", clientMessageId: "m1" };
        await expect(service.restoreSavedCloudCli(restore)).rejects.toThrow(/could not resume/);
        expect(resumeSession).toHaveBeenCalledWith(expect.objectContaining({ sessionId: restore.sessionId }), { requireResume: true });
        expect(create).not.toHaveBeenCalled();
        expect(sessionService.get(restore.sessionId)).toBeFalsy();
      } finally {
        vi.unstubAllEnvs();
        service.forceDisposeAll();
      }
    });

    it("checks a paginated CLI against the inherited turns it packed and preserves the original byte offsets on return", async () => {
      installCleanCrossMachineGitFixture();
      const home = path.join(tmpHomeRoot, "codex-cli-history");
      process.env.CODEX_HOME = home;
      let restarting = false;
      const resume = vi.fn(async () => undefined);
      const { service, sessionService } = createService({ ptyService: {
        isCliResumePending: () => restarting,
        stopAndWaitForExit: async (id: string) => {
          sessionService.end({ sessionId: id, status: "completed" });
          return true;
        },
        resumeSession: resume,
        previewTerminal: async () => ({ transcript: "Current terminal only" }),
        getRuntimeState: () => "idle",
        canAcceptScheduledTurn: () => true,
      } });
      const sessionId = "cli-paginated";
      const parent = "0199aaaa-bbbb-7ccc-8ddd-eeeeffff0001";
      const thread = "0199aaaa-bbbb-7ccc-8ddd-eeeeffff0002";
      const dir = path.join(home, "sessions", "2026", "12", "29");
      fs.mkdirSync(dir, { recursive: true });
      const parentPath = path.join(dir, "rollout-2026-12-29T01-00-00-" + parent + ".jsonl");
      const childPath = path.join(dir, "rollout-2026-12-29T02-00-00-" + thread + ".jsonl");
      const prefix = JSON.stringify({ type: "session_meta", ordinal: 0, payload: { id: parent, history_mode: "paginated" } })
        + '\n{"ordinal":1,"type":"response_item","payload":{"text":"Shared"}}\n';
      const original = JSON.stringify({ type: "session_meta", ordinal: 2, payload: {
        id: thread, history_mode: "paginated", cwd: "/original",
        history_base: { thread_id: parent, end_ordinal_exclusive: 2, end_byte_offset: Buffer.byteLength(prefix) },
      } }) + '\n{"ordinal":3,"type":"response_item","payload":{"text":"Here"}}\n';
      fs.writeFileSync(parentPath, prefix);
      fs.writeFileSync(childPath, original);
      sessionService.create({ sessionId, laneId: "lane-1", toolType: "codex" });
      sessionService.end({ sessionId, status: "completed" });
      mockState.sessions.get(sessionId)!.resumeMetadata = { provider: "codex", targetId: thread, instanceId: "codex" };
      const prepared = await service.prepareCrossMachineHandoff({
        sourceSessionId: sessionId, handoffId: "cli-handoff-paged", mode: "fork", targetModelId: "openai/gpt-5.4",
      });
      const validate = () => service.validateCrossMachineSource({ sourceSessionId: sessionId, ...prepared });
      restarting = true;
      await expect(validate()).rejects.toThrow(/restarting/);
      restarting = false;
      const conversation = prepared.capsule.cli!.conversation!;
      const packed = gunzipFromBase64(conversation.mainFile.contentBase64Gzip);
      expect(packed.toString()).toContain("Shared");
      expect(conversation.codexPaginated).toBe(true);
      const rest = await service.prepareCloudRestCapsule({ sourceSessionId: sessionId, handoffId: "paged-rest", targetModelId: "openai/gpt-5.4" });
      expect(rest.capsule.cli?.conversation?.codexPaginated).toBe(true);
      await expect(service.preflightSavedCloudCli("codex", undefined, prepared.capsule)).resolves.toBeUndefined();
      for (const content of [original, packed.toString() + '{"ordinal":4,', packed.toString().replace('"Shared"', '"Divergent"')]) {
        const older = structuredClone(prepared.capsule);
        const copy = older.cli!.conversation!;
        delete copy.codexPaginated;
        copy.mainFile = { name: path.basename(childPath), ...gzipForkContent(content) };
        await expect(service.preflightSavedCloudCli("codex", undefined, older)).rejects.toThrow(/history|turns/);
        if (content === original) {
          const capsuleFingerprint = createHash("sha256").update(stableStringify(older)).digest("hex");
          await expect(service.acceptCrossMachineHandoff({ capsule: older, capsuleFingerprint })).rejects.toThrow(/more history/);
        } else if (content.includes("Divergent")) {
          const capsuleFingerprint = createHash("sha256").update(stableStringify(older)).digest("hex");
          await expect(service.acceptCrossMachineHandoff({ capsule: older, capsuleFingerprint }))
            .rejects.toMatchObject({ code: "cross_machine_cli_history_refused" });
        }
        expect(fs.readFileSync(childPath, "utf8")).toBe(original);
      }
      fs.appendFileSync(parentPath, '{"ordinal":2,"type":"response_item","payload":{"text":"Unrelated"}}\n');
      await expect(validate()).resolves.toBeUndefined();
      const suffix = Buffer.from('{"ordinal":4,"type":"response_item","payload":{"text":"Away"}}\n');
      const { placeCliConversation } = await import("./cliCrossMachineMove");
      await placeCliConversation({ conversation, mainContent: Buffer.concat([packed, suffix]), sideFiles: [], targetCwd: "/return", configHome: home });
      expect(fs.readFileSync(childPath, "utf8")).toBe(original + suffix.toString());
      await expect(validate()).rejects.toThrow(/changed after the move/);

      const removed = { sourceSessionId: sessionId, handoffId: "removed-home", targetModelId: "openai/gpt-5.4" };
      mockState.sessions.get(sessionId)!.resumeMetadata = { provider: "codex", targetId: thread, instanceId: "removed" };
      await expect(service.prepareCrossMachineHandoff({ ...removed, mode: "fork" })).rejects.toThrow(/original account/);
      fs.appendFileSync(childPath, '{"ordinal":5,"type":"event_msg","payload":{"type":"agent_message","message":"Other account only"}}\n');
      const brief = await service.prepareCrossMachineHandoff({ ...removed, mode: "brief" });
      expect(brief.capsule.cli?.continuation).toBe("fresh");
      expect(brief.capsule.brief).toContain("Current terminal only");
      expect(brief.capsule.brief).not.toContain("Other account only");
      expect(resume).not.toHaveBeenCalled();

      // Direct preparation has no orchestrator to restart a CLI that it stopped.
      const liveId = "live-paginated";
      sessionService.create({ sessionId: liveId, laneId: "lane-1", toolType: "codex", ptyId: "live" });
      mockState.sessions.get(liveId)!.resumeMetadata = { provider: "codex", targetId: thread, instanceId: "removed" };
      await expect(service.prepareCrossMachineHandoff({ ...removed, sourceSessionId: liveId, mode: "fork" })).rejects.toThrow(/original account/);
      expect(sessionService.get(liveId)?.status).toBe("running");
      expect(resume).not.toHaveBeenCalled();
      mockState.sessions.get(liveId)!.resumeMetadata = { provider: "codex", targetId: thread, instanceId: "codex" };
      fs.unlinkSync(parentPath);
      await expect(service.prepareCrossMachineHandoff({
        sourceSessionId: liveId, handoffId: "missing-parent", mode: "fork", targetModelId: "openai/gpt-5.4",
      })).rejects.toThrow(/complete conversation/);
      expect(resume).toHaveBeenCalledWith({ sessionId: liveId });
      expect(resume).toHaveBeenCalledTimes(1);
    });

    it("moves a tracked CLI's schedule once and refuses new work on the old machine", async () => {
      installCleanCrossMachineGitFixture();
      const { db, values } = handoffDb();
      const source = createService({ db });
      const sessionId = "cli-to-move";
      source.sessionService.create({ sessionId, laneId: "lane-1", toolType: "codex" });
      source.sessionService.end({ sessionId, status: "completed" });
      const job = { sessionId, cron: "0 9 * * *", timeZone: "America/New_York", prompt: "Check the build" };
      const { item } = await source.service.createScheduledWork(job);
      const move = await source.service.prepareCrossMachineHandoff({
        sourceSessionId: sessionId, handoffId: "cli-scheduled-move", mode: "brief", targetModelId: "openai/gpt-5.4",
      });
      // Returning to a previous computer finds its cancelled copy under the original id.
      const destinationDb = createScheduledWorkDb({
        version: 1, pausedSessionIds: [],
        schedules: [storedWakeup("earlier-cli", {
          id: item.id, kind: "cron", cron: job.cron, status: "cancelled", terminalAt: Date.now(), pausedFlag: true,
        })],
      });
      const destination = createService({
        db: destinationDb.db,
        ptyService: { create: async (args: unknown) => destination.sessionService.create(args) },
      });
      const accepted = await destination.service.acceptCrossMachineHandoff(move);
      expect(accepted.scheduledWorkIds).toEqual([item.id]);
      expect(destinationDb.readState()?.schedules).toMatchObject([
        { ...job, sessionId: accepted.session.id, id: item.id, status: "scheduled", pausedFlag: false },
      ]);
      await destination.service.cancelScheduledWork({ sessionId: accepted.session.id, scheduleId: item.id });
      await destination.service.acceptCrossMachineHandoff(move);
      expect(destinationDb.readState()?.schedules).toMatchObject([{ id: item.id, status: "cancelled" }]);
      const invalid = structuredClone(move.capsule);
      invalid.scheduledWork![0]!.timeZone = "Unknown/Zone";
      const capsuleFingerprint = createHash("sha256").update(stableStringify(invalid)).digest("hex");
      await expect(destination.service.acceptCrossMachineHandoff({ capsule: invalid, capsuleFingerprint })).rejects.toThrow(/time zone/i);
      seedContinuedCrossMachineMove(values, sessionId, accepted.session.id);
      expect(source.service.getCliMoveLock(sessionId)?.targetSessionId).toBe(accepted.session.id);
      await expect(source.service.createScheduledWork(job)).rejects.toMatchObject({ name: "MovedAwayChatError" });
      const inFlight = values.get(`agent-chat-cross-machine-move:v1:${sessionId}`) as { record: { state: string } };
      inFlight.record.state = "sending";
      expect(() => source.service.getCliMoveLock(sessionId)).toThrow(/moving to MacBook/);
      source.service.forceDisposeAll();
      destination.service.forceDisposeAll();
    });

    function carriedWorkTransport(recreated: { scheduledWorkIds?: string[]; prWatchIds?: string[] }) {
      const accepted: AgentChatCrossMachineHandoffCapsule[] = [];
      const machine = { machineKey: "machine-b", name: "Mac mini" };
      const transport = {
        listMachines: async () => [{ ...machine, online: true, isThisMachine: false }],
        callAction: async (input: { action: string; args: Record<string, unknown> }) => {
          if (input.action === "preflightCrossMachineDestination") {
            return {
              machine,
              result: {
                providerAuthorized: true,
                modelAvailable: true,
                remoteBranchHeadSha: HANDOFF_TEST_SHA,
                existingLaneId: null,
                blockingErrors: [],
                warnings: [],
              },
            };
          }
          const { capsule } = input.args as { capsule: AgentChatCrossMachineHandoffCapsule };
          accepted.push(capsule);
          return {
            machine,
            result: {
              handoffId: capsule.handoffId,
              laneId: "lane-destination",
              session: { id: "chat-destination", laneId: "lane-destination", provider: "droid", model: "droid/custom" },
              reusedLane: false,
              reusedSession: false,
              ...recreated,
            },
          };
        },
      };
      return { accepted, transport };
    }

    it("keeps a stopped CLI off the wrong account and reports it when a brief move fails", async () => {
      installCleanCrossMachineGitFixture();
      const { db, values } = handoffDb();
      const { accepted, transport } = carriedWorkTransport({});
      const resumeSession = vi.fn(async () => undefined);
      const { service, sessionService } = createService({
        db,
        getLocalMachineKey: () => "machine-a",
        crossMachineHandoffTransport: () => transport as any,
        ptyService: {
          getRuntimeState: () => "idle",
          canAcceptScheduledTurn: () => true,
          stopAndWaitForExit: async (id: string) => {
            sessionService.end({ sessionId: id, status: "completed" });
            return true;
          },
          resumeSession,
          previewTerminal: async () => ({ transcript: "Current terminal" }),
        },
      });
      try {
        const sessionId = "cli-original-account-gone";
        sessionService.create({ sessionId, laneId: "lane-1", toolType: "codex", ptyId: "live" });
        mockState.sessions.get(sessionId)!.resumeMetadata = { provider: "codex", instanceId: "removed" };
        await service.startCrossMachineHandoff({
          sourceSessionId: sessionId, machine: "Mac mini", mode: "brief", requestedBy: "user", targetModelId: "",
        });
        await vi.waitFor(() => {
          expect(values.get(`agent-chat-cross-machine-move:v1:${sessionId}`)).toMatchObject({
            record: { state: "failed", cliRestartBlocked: true, reason: expect.stringMatching(/original account/) },
          });
        });
        expect(accepted).toHaveLength(0);
        expect(sessionService.get(sessionId)?.status).toBe("completed");
        expect(resumeSession).not.toHaveBeenCalled();
      } finally {
        service.forceDisposeAll();
      }
    });

    it("carries scheduled work on a single move and cancels only recreated jobs", async () => {
      installCleanCrossMachineGitFixture();
      const scheduled = [
        { id: "carry-one", kind: "wakeup", prompt: "Carry this wake", status: "scheduled", fireAt: Date.parse("2026-07-10T13:00:00.000Z") },
        { id: "stay-here", kind: "cron", prompt: "Keep this cron", status: "scheduled", cron: "0 * * * *" },
        { id: "carry-paused", kind: "wakeup", prompt: "Carry this paused wake", status: "paused", fireAt: Date.parse("2026-07-10T14:00:00.000Z"), pausedFlag: true },
      ];
      const scheduler = {
        start: vi.fn(async () => {}),
        dispose: vi.fn(),
        upsert: vi.fn(async () => ({ id: "schedule-new" })),
        list: vi.fn(() => scheduled),
        isSessionPaused: vi.fn(() => false),
        waitingForResume: vi.fn(() => []),
        takeUntoldWaiting: vi.fn(() => []),
        isGlobalPaused: vi.fn(() => false),
        nextWakeAt: vi.fn(() => null),
        refreshGlobalPause: vi.fn(async () => {}),
        setSessionPaused: vi.fn(async () => {}),
        cancel: vi.fn(async (_id: string) => null),
        markFired: vi.fn(async () => null),
        setSchedulePaused: vi.fn(async () => null),
        claimNativeFire: vi.fn(() => null),
        recordTurnStarted: vi.fn(async () => {}),
        recordTurnFinished: vi.fn(async () => {}),
      };
      const { db, values } = handoffDb();
      const { accepted, transport } = carriedWorkTransport({ scheduledWorkIds: ["carry-one", "carry-paused"] });
      const { service } = createService({
        db,
        getLocalMachineKey: () => "machine-a",
        createScheduledWorkScheduler: (() => scheduler as any) as any,
        crossMachineHandoffTransport: () => transport as any,
      });
      let sourceSessionId: string | null = null;
      try {
        const source = await service.createSession({
          laneId: "lane-1",
          provider: "droid",
          model: "custom:claude-sonnet-5-thinking-32000",
          modelId: "droid/custom:claude-sonnet-5-thinking-32000",
        });
        sourceSessionId = source.id;
        const started = await service.startCrossMachineHandoff({
          sourceSessionId: source.id,
          machine: "Mac mini",
          targetModelId: "droid/custom:claude-sonnet-5-thinking-32000",
          mode: "brief",
          requestedBy: "user",
        });
        expect(started.state).toBe("sending");
        await expect(service.sendMessage({ sessionId: source.id, text: "Do not strand this message" }))
          .rejects.toMatchObject({ code: "chat_move_in_flight" });
        const moveKey = `agent-chat-cross-machine-move:v1:${source.id}`;
        await vi.waitFor(() => {
          const current = values.get(moveKey) as { record?: { state?: string } } | undefined;
          expect(["continued", "failed", "unknown"]).toContain(current?.record?.state);
        });
        const finalMove = values.get(moveKey) as { record?: { state?: string; reason?: string | null } } | undefined;
        expect(finalMove?.record, finalMove?.record?.reason ?? "move did not reach a terminal state")
          .toMatchObject({ state: "continued" });
        await vi.waitFor(() => expect(scheduler.cancel).toHaveBeenCalledTimes(2));

        expect(accepted).toHaveLength(1);
        expect(accepted[0]?.scheduledWork?.map((item) => item.id)).toEqual([
          "carry-one",
          "stay-here",
          "carry-paused",
        ]);
        expect(scheduler.cancel.mock.calls.map(([id]) => id)).toEqual(["carry-one", "carry-paused"]);
      } finally {
        if (sourceSessionId) await service.dispose({ sessionId: sourceSessionId });
      }
    });

    it("carries live PR watches on a move, stops only the ones the destination started, and says which stay", async () => {
      installCleanCrossMachineGitFixture();
      const prService = {
        claimLanePrChatOrigin: vi.fn(() => ({ status: "skipped" })),
        getForLane: vi.fn(() => null),
        listMovableChatWatches: vi.fn(() => [
          {
            id: "watch-ship", repoOwner: "example", repoName: "ade", githubPrNumber: 7, mode: "ship", armedBy: "agent",
            startedAt: "2026-07-10T12:00:00.000Z", lastToldAt: null, lastToldSummary: null, state: { headSha: HANDOFF_TEST_SHA, held: [] },
          },
          {
            id: "watch-other", repoOwner: "example", repoName: "ade", githubPrNumber: 9, mode: "watch", armedBy: "user",
            startedAt: "2026-07-10T12:00:00.000Z", lastToldAt: null, lastToldSummary: null,
          },
        ]),
        stopMovedChatWatches: vi.fn((_sessionId: string, _watchIds: readonly string[]) => ({ keptPrNumbers: [9] })),
      };
      const { db, values } = handoffDb();
      const { accepted, transport } = carriedWorkTransport({ prWatchIds: ["watch-ship"] });
      const events: AgentChatEventEnvelope[] = [];
      const { service } = createService({
        db,
        getLocalMachineKey: () => "machine-a",
        crossMachineHandoffTransport: () => transport as any,
        prService: prService as any,
        onEvent: (event: AgentChatEventEnvelope) => events.push(event),
      });
      let sourceSessionId: string | null = null;
      try {
        const source = await service.createSession({
          laneId: "lane-1",
          provider: "droid",
          model: "custom:claude-sonnet-5-thinking-32000",
          modelId: "droid/custom:claude-sonnet-5-thinking-32000",
        });
        sourceSessionId = source.id;
        await service.startCrossMachineHandoff({
          sourceSessionId: source.id,
          machine: "Mac mini",
          targetModelId: "droid/custom:claude-sonnet-5-thinking-32000",
          mode: "brief",
          requestedBy: "user",
        });
        const moveKey = `agent-chat-cross-machine-move:v1:${source.id}`;
        await vi.waitFor(() => {
          const current = values.get(moveKey) as { record?: { state?: string } } | undefined;
          expect(["continued", "failed", "unknown"]).toContain(current?.record?.state);
        });
        const finalMove = values.get(moveKey) as { record?: { state?: string; reason?: string | null } } | undefined;
        expect(finalMove?.record, finalMove?.record?.reason ?? "move did not reach a terminal state")
          .toMatchObject({ state: "continued" });

        expect(accepted[0]?.prWatches?.map((watch) => [watch.id, watch.githubPrNumber, watch.mode])).toEqual([
          ["watch-ship", 7, "ship"],
          ["watch-other", 9, "watch"],
        ]);
        expect(accepted[0]?.prWatches?.[0]?.state).toEqual({ headSha: HANDOFF_TEST_SHA, held: [] });
        expect(prService.stopMovedChatWatches.mock.calls).toEqual([[source.id, ["watch-ship"]]]);
        expect(events.map((event) => event.event).filter((event) => event.type === "system_notice" && event.noticeKind === "warning"))
          .toContainEqual(expect.objectContaining({
            message: "PR Watch on #9 stays on this machine because Mac mini couldn't watch it. It picks up again if this chat comes back here.",
          }));
      } finally {
        if (sourceSessionId) await service.dispose({ sessionId: sourceSessionId });
      }
    });

    it("brings held messages and PR watches home once, after the return turn", async () => {
      installCleanCrossMachineGitFixture();
      vi.mocked(detectAllAuth).mockResolvedValue([
        { type: "cli-subscription", cli: "droid", path: "/usr/local/bin/droid", authenticated: true, verified: true },
      ] as any);
      const { db, values } = handoffDb();
      const promptsSentWhenWatchStarted: number[] = [];
      const prService = {
        claimLanePrChatOrigin: vi.fn(() => ({ status: "skipped" })),
        getForLane: vi.fn(() => null),
        startMovedChatWatch: vi.fn(async (_sessionId: string, watch: { id: string }) => {
          promptsSentWhenWatchStarted.push(mockState.droidPromptCalls.length);
          return watch.id === "watch-readable";
        }),
      };
      const events: AgentChatEventEnvelope[] = [];
      const { service } = createService({
        db,
        getLocalMachineKey: () => "machine-a",
        prService: prService as any,
        onEvent: (event: AgentChatEventEnvelope) => events.push(event),
      });
      const original = await service.createSession({
        laneId: "lane-1",
        provider: "droid",
        model: "custom:claude-sonnet-5-thinking-32000",
        modelId: "droid/custom:claude-sonnet-5-thinking-32000",
      });
      // The chat holds a card the person answered; the answer was held behind a limit.
      const asked = service.requestChatInput({
        chatSessionId: original.id,
        title: "Flag name",
        body: "Which flag name?",
        questions: [{ id: "name", header: "Flag", question: "Which flag name?", allowsFreeform: true }],
      }).catch(() => null);
      const card = await waitForEvent(events, (event): event is AgentChatEventEnvelope & {
        event: Extract<AgentChatEventEnvelope["event"], { type: "approval_request" }>;
      } => event.event.type === "approval_request");
      await service.respondToInput({ sessionId: original.id, itemId: card.event.itemId, decision: "decline" });
      await asked;
      seedContinuedCrossMachineMove(values, original.id);
      const capsule = makeReturnBriefCapsule({
        handoffId: "return-carries-1",
        originalSessionId: original.id,
        arrivalHandoffId: "original-handoff",
      });
      const watch = {
        repoOwner: "example", repoName: "ade", mode: "watch" as const, armedBy: "agent" as const, startedAt: "2026-07-10T12:00:00.000Z",
      };
      capsule.prWatches = [
        { ...watch, id: "watch-readable", githubPrNumber: 7 },
        { ...watch, id: "watch-unreadable", githubPrNumber: 9 },
      ];
      // A card's answer the source held: its card is in this chat, so it stays
      // hidden here as it was there (`pendingInputAnswer`).
      capsule.heldMessages = [{ steerId: "held-steer-1", text: "Also rename the flag once CI is green.", pendingInputAnswerItemId: card.event.itemId }];
      const fingerprint = createHash("sha256").update(stableStringify(capsule), "utf8").digest("hex");
      const deliveries = () => events.filter((event) =>
        event.event.type === "system_notice"
        && event.event.steerId === "held-steer-1"
        && event.event.message === "Delivering your queued message...");

      const first = await service.acceptCrossMachineHandoff({ capsule, capsuleFingerprint: fingerprint });

      expect(first.session.id).toBe(original.id);
      expect(first.heldMessageIds).toEqual(["held-steer-1"]);
      expect(first.prWatchIds).toEqual(["watch-readable"]);
      // Started on the original chat only once the return turn was handed over.
      expect(prService.startMovedChatWatch.mock.calls.map(([sessionId]) => sessionId)).toEqual([original.id, original.id]);
      expect(promptsSentWhenWatchStarted).toEqual([1, 1]);
      // The held message goes as the next turn, after the return prompt.
      await vi.waitFor(() => expect(mockState.droidPromptCalls).toHaveLength(2));
      expect(JSON.stringify(mockState.droidPromptCalls[1])).toContain("Also rename the flag once CI is green.");
      const heldRows = events.filter((event) => event.event.type === "user_message" && event.event.steerId === "held-steer-1");
      expect(heldRows.length).toBeGreaterThan(0);
      expect(heldRows.every((event) => event.event.type === "user_message"
        && event.event.metadata?.pendingInputAnswer?.itemId === card.event.itemId)).toBe(true);
      await vi.waitFor(async () => expect((await service.getSessionSummary(original.id))?.status).toBe("idle"));

      // A resend answers the same ids and queues nothing again: a message
      // queued on this idle chat would start sending before the call returns.
      const deliveriesBefore = deliveries().length;
      const second = await service.acceptCrossMachineHandoff({ capsule, capsuleFingerprint: fingerprint });
      expect(second.heldMessageIds).toEqual(["held-steer-1"]);
      expect(deliveries()).toHaveLength(deliveriesBefore);
      expect(mockState.droidPromptCalls).toHaveLength(2);
      // The watch that started is answered from the record, never restarted
      // (the person may have stopped it since); only the other is tried again.
      expect(second.prWatchIds).toEqual(["watch-readable"]);
      expect(prService.startMovedChatWatch.mock.calls.map(([, started]) => started.id))
        .toEqual(["watch-readable", "watch-unreadable", "watch-unreadable"]);
    });

    it("sends held messages only once their receipt is saved, and once across retries", async () => {
      installCleanCrossMachineGitFixture();
      vi.mocked(detectAllAuth).mockResolvedValue([
        { type: "cli-subscription", cli: "droid", path: "/usr/local/bin/droid", authenticated: true, verified: true },
      ] as any);
      const values = new Map<string, unknown>();
      let receiptWrites = 0;
      const db = {
        getJson: vi.fn((key: string) => values.get(key) ?? null),
        setJson: vi.fn((key: string, value: unknown) => {
          // The first receipt write fails after the queue was saved.
          if ((value as { heldMessagesQueuedAt?: string | null } | null)?.heldMessagesQueuedAt && receiptWrites++ === 0) {
            throw new Error("The disk is full.");
          }
          values.set(key, structuredClone(value));
        }),
      };
      const events: AgentChatEventEnvelope[] = [];
      const { service } = createService({
        db,
        getLocalMachineKey: () => "machine-a",
        onEvent: (event: AgentChatEventEnvelope) => events.push(event),
      });
      const original = await service.createSession({
        laneId: "lane-1",
        provider: "droid",
        model: "custom:claude-sonnet-5-thinking-32000",
        modelId: "droid/custom:claude-sonnet-5-thinking-32000",
      });
      seedContinuedCrossMachineMove(values, original.id);
      const capsule = makeReturnBriefCapsule({
        handoffId: "return-receipt-lost-1",
        originalSessionId: original.id,
        arrivalHandoffId: "original-handoff",
      });
      capsule.heldMessages = [{ steerId: "held-steer-1", text: "Also rename the flag once CI is green." }];
      const fingerprint = createHash("sha256").update(stableStringify(capsule), "utf8").digest("hex");
      const deliveries = () => events.filter((event) =>
        event.event.type === "system_notice"
        && event.event.steerId === "held-steer-1"
        && event.event.message === "Delivering your queued message...");

      await expect(service.acceptCrossMachineHandoff({ capsule, capsuleFingerprint: fingerprint })).rejects.toThrow("The disk is full.");
      await vi.waitFor(async () => expect((await service.getSessionSummary(original.id))?.status).toBe("idle"));
      // The accept failed, so the source keeps the message and may run it:
      // nothing ran here, only the return turn.
      expect(deliveries()).toHaveLength(0);
      expect(mockState.droidPromptCalls).toHaveLength(1);

      // The retry finds it queued, saves the receipt, and only then sends it.
      const retried = await service.acceptCrossMachineHandoff({ capsule, capsuleFingerprint: fingerprint });
      expect(retried.heldMessageIds).toEqual(["held-steer-1"]);
      await vi.waitFor(() => expect(mockState.droidPromptCalls).toHaveLength(2));
      expect(JSON.stringify(mockState.droidPromptCalls[1])).toContain("Also rename the flag once CI is green.");
      await vi.waitFor(async () => expect((await service.getSessionSummary(original.id))?.status).toBe("idle"));
      expect(deliveries()).toHaveLength(1);

      // A later retry finds it sent: queued again on this idle chat, it would
      // start sending before the call returns.
      await service.acceptCrossMachineHandoff({ capsule, capsuleFingerprint: fingerprint });
      expect(deliveries()).toHaveLength(1);
      expect(mockState.droidPromptCalls).toHaveLength(2);
    });

    it("runs lane setup only for lanes this import created and reclaims it after a crash", async () => {
      installCleanCrossMachineGitFixture("feature/imported");
      const { db, values } = handoffDb();
      let announceFirstSetup!: () => void;
      const firstSetupStarted = new Promise<void>((resolve) => { announceFirstSetup = resolve; });
      const firstSetup = vi.fn(async () => {
        announceFirstSetup();
        // Model the owner brain exiting after it claimed setup but before it finished.
        return await new Promise<LaneEnvInitProgress>(() => {});
      });
      const payload = {
        importId: "setup-crash-import",
        sourceMachineName: "MacBook",
        sourceMachineKey: "machine-a",
        sourceLane: { laneId: "source-lane", parentLaneId: null, name: "Feature lane" },
        branchRef: "feature/imported",
        headSha: HANDOFF_TEST_SHA,
        originUrl: "https://github.com/example/ade.git",
      };
      const first = createService({
        db,
        getLocalMachineKey: () => "machine-b",
        runCrossMachineLaneSetup: firstSetup,
      });
      const initial = await first.service.importCrossMachineHandoffLane(payload);
      expect(initial).toMatchObject({ reusedLane: false, setupStatus: "running" });
      await firstSetupStarted;
      const importedLane = await first.laneService.getSummary(initial.laneId);
      expect(importedLane?.laneType).toBe("feature");
      installCleanCrossMachineGitFixture("feature/imported");
      const retrySetup = vi.fn(async (laneId: string): Promise<LaneEnvInitProgress> =>
        ({ laneId, steps: [], startedAt: "2026-01-01T00:00:00.000Z", overallStatus: "completed" }));
      const secondService = createService({
        db,
        getLocalMachineKey: () => "machine-b",
        runCrossMachineLaneSetup: retrySetup,
      });
      const availableLanes = [
        ...(await secondService.laneService.list({ includeArchived: false, includeStatus: true })),
        importedLane!,
      ];
      secondService.laneService.list = vi.fn(async () => availableLanes as any);
      secondService.laneService.getSummary = vi.fn(async (laneId: string) =>
        availableLanes.find((lane) => lane.id === laneId) as any ?? null,
      );

      const retried = await secondService.service.importCrossMachineHandoffLane(payload);
      expect(retried).toMatchObject({ laneId: initial.laneId, reusedLane: false, setupStatus: "running" });
      await vi.waitFor(() => expect(retrySetup).toHaveBeenCalledWith(initial.laneId));
      await vi.waitFor(() => expect(values.get("agent-chat-cross-machine-lane-import:v1:setup-crash-import"))
        .toMatchObject({ state: "complete", setupStatus: "completed", setupRunnerId: null }));

      const reused = await secondService.service.importCrossMachineHandoffLane({
        ...payload,
        importId: "setup-reused-import",
      });
      expect(reused).toMatchObject({ reusedLane: true, setupStatus: "not_needed" });

      installCleanCrossMachineGitFixture("feature/selected");
      const returned = await secondService.service.importCrossMachineHandoffLane({
        ...payload,
        importId: "setup-return-import",
        branchRef: "feature/selected",
        returnToLaneId: "lane-2",
      });
      expect(returned).toMatchObject({ laneId: "lane-2", reusedLane: true, setupStatus: "not_needed" });

      installCleanCrossMachineGitFixture("feature/primary");
      const primary = await secondService.service.importCrossMachineHandoffLane({
        ...payload,
        importId: "setup-primary-import",
        branchRef: "feature/primary",
      });
      expect(primary).toMatchObject({ laneId: "lane-1", reusedLane: true, setupStatus: "not_needed" });
      expect(retrySetup).toHaveBeenCalledTimes(1);
    });

    it("coalesces a duplicate lane import before validating its contents", async () => {
      installCleanCrossMachineGitFixture("feature/single-flight");
      const { db } = handoffDb();
      const { service, laneService } = createService({ db });
      const originalList = laneService.list.bind(laneService);
      let announceList!: () => void;
      let releaseList!: () => void;
      const listEntered = new Promise<void>((resolve) => { announceList = resolve; });
      const listGate = new Promise<void>((resolve) => { releaseList = resolve; });
      laneService.list = vi.fn(async () => {
        announceList();
        await listGate;
        return originalList();
      }) as typeof laneService.list;
      const payload = {
        importId: "single-flight-import",
        sourceMachineName: "MacBook",
        sourceMachineKey: "machine-a",
        sourceLane: { laneId: "source-lane", parentLaneId: null, name: "Feature lane" },
        branchRef: "feature/single-flight",
        headSha: HANDOFF_TEST_SHA,
        originUrl: "https://github.com/example/ade.git",
      };
      try {
        const first = service.importCrossMachineHandoffLane(payload);
        await listEntered;
        const duplicate = service.importCrossMachineHandoffLane({ ...payload, sourceMachineName: "Different sender" });
        releaseList();

        const [firstResult, duplicateResult] = await Promise.all([first, duplicate]);
        expect(duplicateResult).toEqual(firstResult);
        expect(laneService.importBranch).toHaveBeenCalledTimes(1);
      } finally {
        releaseList();
      }
    });

    it("refuses primary-checkout bundle landing and serializes imports by branch", async () => {
      const head = HANDOFF_TEST_SHA;
      const bundle = {
        contentBase64: Buffer.from("bundle").toString("base64"),
        bytes: Buffer.byteLength("bundle"),
        branchHeadSha: head,
        snapshotSha: null,
        unpushedCommitCount: 1,
        changedFileCount: 0,
      };
      const baseArgs = {
        projectRoot: tmpRoot,
        capsule: { gitBundle: bundle, source: { laneName: "Feature", machineName: "MacBook" } },
        branchRef: "feature/serialized",
        existingLane: null,
        importLane: vi.fn(async () => ({ id: "lane-imported", worktreePath: path.join(tmpRoot, "imported"), laneType: "feature" })),
        deleteLane: vi.fn(async () => {}),
        onLaneImported: vi.fn(),
      };

      vi.mocked(runGit).mockClear();
      await expect(landHandoffGitBundle({
        ...baseArgs,
        handoffId: "primary-refusal",
        existingLane: { id: "lane-primary", worktreePath: tmpRoot, laneType: "primary" },
      })).rejects.toThrow(/never land in this machine's primary checkout/);
      expect(runGit).not.toHaveBeenCalled();

      let releaseFirstVerify!: () => void;
      let announceFirstVerify!: () => void;
      const firstVerifyReached = new Promise<void>((resolve) => { announceFirstVerify = resolve; });
      const firstVerifyGate = new Promise<void>((resolve) => { releaseFirstVerify = resolve; });
      let announceSecondVerify!: () => void;
      const secondVerifyReached = new Promise<void>((resolve) => { announceSecondVerify = resolve; });
      let verifyCalls = 0;
      let branchExists = false;
      vi.mocked(runGit).mockImplementation(async (args) => {
        if (args[0] === "bundle" && args[1] === "verify") {
          verifyCalls += 1;
          if (verifyCalls === 1) {
            announceFirstVerify();
            await firstVerifyGate;
          } else if (verifyCalls === 2) {
            announceSecondVerify();
          }
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        if (args[0] === "bundle" && args[1] === "list-heads") {
          return { stdout: `${head} refs/heads/feature/serialized\n`, stderr: "", exitCode: 0 };
        }
        if (args[0] === "rev-parse" && args[1] === "--verify" && args[2] === "--quiet") {
          const ref = args[3] ?? "";
          if (ref.includes("refs/ade-handoff/") || ref === "HEAD^{commit}") {
            return { stdout: `${head}\n`, stderr: "", exitCode: 0 };
          }
          if (ref === "refs/heads/feature/serialized^{commit}" && branchExists) {
            return { stdout: `${head}\n`, stderr: "", exitCode: 0 };
          }
          return { stdout: "", stderr: "missing", exitCode: 1 };
        }
        if (args[0] === "update-ref" && args[1] === "refs/heads/feature/serialized") branchExists = true;
        return { stdout: "", stderr: "", exitCode: 0 };
      });

      const first = landHandoffGitBundle({ ...baseArgs, handoffId: "same-branch-one" });
      await firstVerifyReached;
      const second = landHandoffGitBundle({ ...baseArgs, handoffId: "same-branch-two" });
      try {
        const secondStartedBeforeRelease = await Promise.race([
          secondVerifyReached.then(() => true),
          new Promise<boolean>((resolve) => setImmediate(() => resolve(false))),
        ]);
        expect(secondStartedBeforeRelease).toBe(false);
      } finally {
        releaseFirstVerify();
        await Promise.all([first, second]);
      }
      expect(verifyCalls).toBe(2);
    });

    it("appends a returned transcript suffix once when a retry resumes after provider replacement", async () => {
      installCleanCrossMachineGitFixture();
      installRealTranscriptParser();
      process.env.CLAUDE_CONFIG_DIR = path.join(tmpHomeRoot, "claude-return-append");
      const { db, values } = handoffDb();
      const { service, sessionService } = createService({ db, getLocalMachineKey: () => "machine-a" });
      const original = await service.createSession({
        laneId: "lane-1",
        provider: "claude",
        model: "claude-sonnet-5",
        modelId: "anthropic/claude-sonnet-5",
      });
      seedContinuedCrossMachineMove(values, original.id);
      const continuedMove = structuredClone(values.get(`agent-chat-cross-machine-move:v1:${original.id}`));
      const returnedSuffix = [
        {
          sessionId: "arrived-session",
          sequence: 3,
          timestamp: "2026-07-10T12:00:00.000Z",
          event: { type: "user_message", messageId: "returned-one", text: "First returned message." },
        },
        {
          sessionId: "arrived-session",
          sequence: 4,
          timestamp: "2026-07-10T12:01:00.000Z",
          event: { type: "user_message", messageId: "returned-two", text: "Second returned message." },
        },
      ] satisfies AgentChatEventEnvelope[];
      const capsule = makeForkCapsule({
        handoffId: "return-append-1",
        source: {
          machineName: "MacBook",
          machineKey: "machine-b",
          sessionId: "arrived-session",
          provider: "claude",
          model: "claude-sonnet-5",
          title: "Returned work",
          laneName: "Primary",
          branchRef: "feature/primary",
          headSha: HANDOFF_TEST_SHA,
          originUrl: "https://github.com/example/ade.git",
        },
        target: { targetModelId: "anthropic/claude-sonnet-5" },
        continuationPrompt: "This chat was handed off from another ADE machine. Continue the same task from the handoff brief, verify the destination workspace state, and keep working from the next open action.",
        origin: {
          machineKey: "machine-a",
          machineName: "Mac Studio",
          sessionId: original.id,
          laneId: "lane-1",
        },
        returnTo: {
          sessionId: original.id,
          laneId: "lane-1",
          arrivalHandoffId: "original-handoff",
        },
        transcriptEnvelopes: {
          ...gzipForkContent(returnedSuffix.map((envelope) => JSON.stringify(envelope)).join("\n") + "\n"),
          truncated: false,
        },
        childReportWakeToken: "tok-return",
      });
      const fingerprint = createHash("sha256").update(stableStringify(capsule), "utf8").digest("hex");
      const transcriptPath = path.join(tmpRoot, ".ade", "transcripts", "chat", `${original.id}.jsonl`);
      // Home again: the machine the chat left forwards what its copy is still
      // owed (its children's reports), so the return records the grant for it.
      const grants: MovedParentGrant[] = [];
      const clearRouter = setExternalParentRouter({
        route: () => true,
        recordMovedParentGrant: (grant) => {
          grants.push(grant);
          return true;
        },
      });
      const readMessageIds = () => parseAgentChatTranscript(fs.readFileSync(transcriptPath, "utf8"))
        .filter((envelope) => envelope.event.type === "user_message")
        .map((envelope) => envelope.event.type === "user_message" ? envelope.event.messageId : "");

      const first = await service.acceptCrossMachineHandoff({ capsule, capsuleFingerprint: fingerprint })
        .finally(clearRouter);
      expect(first.session.id).toBe(original.id);
      expect(first.childReportForwardingSupported).toBe(true);
      expect(grants).toEqual([expect.objectContaining({
        parentChatSessionId: original.id,
        sourceMachineKey: "machine-b",
        wakeToken: "tok-return",
      })]);
      expect(readMessageIds()).toEqual(["returned-one", "returned-two"]);
      const returnedClaudePointer = sessionService.getClaudeSessionPointerByChatSessionId(original.id);
      expect(returnedClaudePointer).toMatchObject({ chatSessionId: original.id, laneId: "lane-1" });
      expect(returnedClaudePointer?.sessionId).not.toBe(capsule.forkTransport?.nativeSessionId);

      const receiptKey = `agent-chat-cross-machine-return:v1:${capsule.handoffId}`;
      const receipt = values.get(receiptKey) as Record<string, unknown>;
      values.set(receiptKey, { ...receipt, state: "provider_replaced" });
      values.set(`agent-chat-cross-machine-move:v1:${original.id}`, continuedMove);
      const retried = await service.acceptCrossMachineHandoff({ capsule, capsuleFingerprint: fingerprint });

      expect(retried.session.id).toBe(original.id);
      expect(readMessageIds()).toEqual(["returned-one", "returned-two"]);
      expect(sessionService.getClaudeSessionPointerByChatSessionId(original.id)?.sessionId)
        .toBe(returnedClaudePointer?.sessionId);
      expect(values.get(receiptKey)).toMatchObject({ state: "complete" });
      expect(sessionService.create).toHaveBeenCalledTimes(1);
    });

    it("refuses a mismatched fork provider before changing the original lane", async () => {
      installCrossMachineDestinationLaneGitFixture({ branchRef: "feature/selected" });
      const { db, values } = handoffDb();
      const { service } = createService({ db, getLocalMachineKey: () => "machine-a" });
      const original = await service.createSession({
        laneId: "lane-2",
        provider: "codex",
        model: "gpt-5.5",
        modelId: "openai/gpt-5.5",
      });
      seedContinuedCrossMachineMove(values, original.id);
      const capsule = makeForkCapsule();
      capsule.handoffId = "return-provider-mismatch";
      capsule.source.sessionId = "arrived-session";
      capsule.source.machineKey = "machine-b";
      capsule.source.branchRef = "feature/selected";
      capsule.origin = {
        machineKey: "machine-a",
        machineName: "Mac Studio",
        sessionId: original.id,
        laneId: "lane-2",
      };
      capsule.returnTo = {
        sessionId: original.id,
        laneId: "lane-2",
        arrivalHandoffId: "original-handoff",
      };
      const fingerprint = createHash("sha256").update(stableStringify(capsule), "utf8").digest("hex");

      await expect(service.acceptCrossMachineHandoff({ capsule, capsuleFingerprint: fingerprint }))
        .rejects.toMatchObject({ code: "cross_machine_return_refused", reason: "provider_mismatch" });
      expect(vi.mocked(runGit).mock.calls.some(([gitArgs]) =>
        gitArgs.join(" ") === `merge --ff-only ${HANDOFF_TEST_SHA}`,
      )).toBe(false);
      const persistedMove = values.get(`agent-chat-cross-machine-move:v1:${original.id}`) as {
        record: NonNullable<Parameters<typeof crossMachineMoveLock>[0]>;
      };
      expect(crossMachineMoveLock(persistedMove.record)).not.toBeNull();
    });

    it.each([
      ["dirty", { dirtyPorcelain: " M src/dirty.ts\n" }],
      ["diverged", { laneHead: HANDOFF_DIVERGED_SHA, ancestorExitCode: 1 }],
      ["changed-key", {}],
    ] as const)("keeps the original chat locked on a refused return (%s)", async (kind, gitOptions) => {
      installCrossMachineDestinationLaneGitFixture({ ...gitOptions, branchRef: "feature/selected" });
      const { db, values } = handoffDb();
      const { service, sessionService } = createService({ db, getLocalMachineKey: () => "machine-a" });
      const original = await service.createSession({
        laneId: "lane-2",
        provider: "droid",
        model: "custom:claude-sonnet-5-thinking-32000",
        modelId: "droid/custom:claude-sonnet-5-thinking-32000",
      });
      seedContinuedCrossMachineMove(values, original.id);
      const capsule = makeReturnBriefCapsule({
        handoffId: `return-lane-${kind}`,
        originalSessionId: original.id,
        arrivalHandoffId: "original-handoff",
      });
      capsule.source.branchRef = "feature/selected";
      capsule.origin!.laneId = "lane-2";
      capsule.returnTo!.laneId = "lane-2";
      if (kind === "changed-key") capsule.route = { label: "API key", credentialId: "default" };
      const fingerprint = createHash("sha256").update(stableStringify(capsule), "utf8").digest("hex");

      await expect(service.acceptCrossMachineHandoff({ capsule, capsuleFingerprint: fingerprint }))
        .rejects.toMatchObject({ code: "cross_machine_return_refused", reason: kind === "changed-key" ? "provider_mismatch" : "lane_blocked" });

      const persistedMove = values.get(`agent-chat-cross-machine-move:v1:${original.id}`) as {
        record: NonNullable<Parameters<typeof crossMachineMoveLock>[0]>;
      };
      expect(persistedMove.record.state).toBe("continued");
      expect(crossMachineMoveLock(persistedMove.record)).not.toBeNull();
      expect(sessionService.create).toHaveBeenCalledTimes(1);
    });

    it("restores both sides of chat lineage after destination acceptance", async () => {
      const branchRef = "feature/handoff-lineage";
      installCleanCrossMachineGitFixture(branchRef);
      vi.mocked(detectAllAuth).mockResolvedValue([
        { type: "cli-subscription", cli: "codex", path: "/usr/local/bin/codex", authenticated: true, verified: true },
      ] as any);
      vi.mocked(streamText).mockReturnValue({
        fullStream: (async function* () {
          yield { type: "finish", totalUsage: { inputTokens: 1, outputTokens: 1 } };
        })(),
      } as any);
      const { service } = createService();
      const localParent = await service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.5" });
      const waitingChild = await service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.5",
        orchestrationParentSessionId: "remote:device-a:source-session",
        spawnKind: "subagent",
      });
      service.setSpawnKind({ sessionId: waitingChild.id, spawnKind: "peer" });
      const capsule: AgentChatCrossMachineHandoffCapsule = {
        version: 1,
        handoffId: "handoff-lineage-1",
        createdAt: "2026-07-10T12:00:00.000Z",
        source: {
          machineName: "MacBook",
          sessionId: "source-session",
          provider: "codex",
          model: "openai/gpt-5.5",
          title: "Lineage handoff",
          laneName: "Feature handoff",
          branchRef,
          headSha: HANDOFF_TEST_SHA,
          originUrl: "https://github.com/example/ade.git",
          orchestrationParentSessionId: localParent.id,
          spawnKind: "subagent",
        },
        target: { targetModelId: "openai/gpt-5.5" },
        brief: "Continue the handoff with its chat lineage.",
        artifacts: { fileChanges: [], commands: [], errors: [] },
        linearIssues: [],
        continuationPrompt: "Continue from the destination lane.",
      };
      const fingerprint = createHash("sha256").update(stableStringify(capsule), "utf8").digest("hex");

      const accepted = await service.acceptCrossMachineHandoff({ capsule, capsuleFingerprint: fingerprint });
      const arrivedSummary = await service.getSessionSummary(accepted.session.id);
      const waitingSummary = await service.getSessionSummary(waitingChild.id);

      expect(arrivedSummary).toMatchObject({
        orchestrationParentSessionId: localParent.id,
        spawnKind: "subagent",
      });
      expect(waitingSummary).toMatchObject({
        orchestrationParentSessionId: accepted.session.id,
        spawnKind: "peer",
      });
      expect(() => service.setParent({
        sessionId: waitingChild.id, parentSessionId: accepted.session.id,
        spawnKind: "subagent", actingAgentSessionId: accepted.session.id,
      })).toThrow(/user took over/i);
      expect(accepted.session.id).not.toBe("source-session");
      expect(waitingSummary?.orchestrationParentSessionId).not.toBe("remote:device-a:source-session");
    });

    it("serializes concurrent destination acceptance for the same handoff", async () => {
      const branchRef = "feature/handoff-concurrent";
      installCleanCrossMachineGitFixture(branchRef);
      vi.mocked(detectAllAuth).mockResolvedValue([
        { type: "cli-subscription", cli: "codex", path: "/usr/local/bin/codex", authenticated: true, verified: true },
      ] as any);
      vi.mocked(streamText).mockReturnValue({
        fullStream: (async function* () {
          yield { type: "finish", totalUsage: { inputTokens: 1, outputTokens: 1 } };
        })(),
      } as any);
      const { service, laneService, sessionService } = createService();
      const capsule: AgentChatCrossMachineHandoffCapsule = {
        version: 1,
        handoffId: "handoff-concurrent-1",
        createdAt: "2026-07-10T12:00:00.000Z",
        source: {
          machineName: "MacBook",
          sessionId: "source-session",
          provider: "codex",
          model: "openai/gpt-5.5",
          title: "Concurrent handoff",
          laneName: "Concurrent handoff",
          branchRef,
          headSha: HANDOFF_TEST_SHA,
          originUrl: "https://github.com/example/ade.git",
        },
        target: { targetModelId: "openai/gpt-5.5" },
        brief: "Continue the same task.",
        artifacts: { fileChanges: [], commands: [], errors: [] },
        linearIssues: [],
        continuationPrompt: "Continue.",
      };
      const fingerprint = createHash("sha256").update(stableStringify(capsule), "utf8").digest("hex");

      const [first, second] = await Promise.all([
        service.acceptCrossMachineHandoff({ capsule, capsuleFingerprint: fingerprint }),
        service.acceptCrossMachineHandoff({ capsule, capsuleFingerprint: fingerprint }),
      ]);

      expect(second.session.id).toBe(first.session.id);
      expect(laneService.importBranch).toHaveBeenCalledTimes(1);
      expect(sessionService.create).toHaveBeenCalledTimes(1);
      expect(mockState.codexRequestPayloads.filter((payload) => payload.method === "thread/start")).toHaveLength(1);
    });

    it("does not treat an optimistic user message as a successful dispatch acknowledgement", async () => {
      const branchRef = "feature/handoff-dispatch-retry";
      installCleanCrossMachineGitFixture(branchRef);
      vi.mocked(detectAllAuth).mockResolvedValue([
        { type: "cli-subscription", cli: "droid", path: "/usr/local/bin/droid", authenticated: true, verified: true },
      ] as any);
      mockState.droidPromptError = new Error("provider dispatch rejected");
      const { db, values } = handoffDb();
      const { service } = createService({ db });
      const capsule: AgentChatCrossMachineHandoffCapsule = {
        version: 1,
        handoffId: "handoff-dispatch-retry-1",
        createdAt: "2026-07-10T12:00:00.000Z",
        source: {
          machineName: "MacBook",
          sessionId: "source-session",
          provider: "opencode",
          model: "opencode/openai/gpt-5.4",
          title: null,
          laneName: "Dispatch retry",
          branchRef,
          headSha: HANDOFF_TEST_SHA,
          originUrl: "https://github.com/example/ade.git",
        },
        target: { targetModelId: "droid/custom:claude-sonnet-5-thinking-32000" },
        brief: "Continue the same task.",
        artifacts: { fileChanges: [], commands: [], errors: [] },
        linearIssues: [],
        continuationPrompt: "Continue.",
      };
      const fingerprint = createHash("sha256").update(stableStringify(capsule), "utf8").digest("hex");

      await expect(service.acceptCrossMachineHandoff({
        capsule,
        capsuleFingerprint: fingerprint,
      })).rejects.toThrow("provider dispatch rejected");
      mockState.droidPromptError = null;
      const accepted = await service.acceptCrossMachineHandoff({ capsule, capsuleFingerprint: fingerprint });

      expect(accepted.session.id).toBeTruthy();
      expect(mockState.droidPromptCalls).toHaveLength(2);
      expect(Array.from(values.values())).toEqual(expect.arrayContaining([
        expect.objectContaining({ handoffId: capsule.handoffId, state: "complete" }),
      ]));
    });

    it("persists the dispatched checkpoint before publishing the first accepted backend event", async () => {
      const branchRef = "feature/handoff-dispatch-checkpoint";
      installCleanCrossMachineGitFixture(branchRef);
      vi.mocked(detectAllAuth).mockResolvedValue([
        { type: "cli-subscription", cli: "claude", path: "/usr/local/bin/claude", authenticated: true, verified: true },
      ] as any);
      let streamCall = 0;
      vi.mocked(claudeSdkCreateSessionCompat).mockReturnValue({
        send: vi.fn().mockResolvedValue(undefined),
        stream: vi.fn(() => (async function* () {
          streamCall += 1;
          if (streamCall === 1) {
            yield { type: "system", subtype: "init", session_id: "sdk-handoff-checkpoint", slash_commands: [] };
            return;
          }
          yield { type: "system", subtype: "init", session_id: "sdk-handoff-checkpoint", slash_commands: [] };
          yield {
            type: "assistant",
            message: {
              id: "assistant-handoff-checkpoint",
              model: "claude-sonnet-5",
              content: [{
                type: "tool_use",
                id: "tool-handoff-checkpoint",
                name: "Read",
                input: { file_path: "README.md" },
              }],
            },
          };
          yield {
            type: "result",
            subtype: "success",
            is_error: false,
            session_id: "sdk-handoff-checkpoint",
            usage: { input_tokens: 1, output_tokens: 1 },
          };
        })()),
        close: vi.fn(),
        sessionId: "sdk-handoff-checkpoint",
        setPermissionMode: vi.fn().mockResolvedValue(undefined),
      } as any);
      const { db, values } = handoffDb();
      let stateAtFirstBackendEvent: string | null = null;
      const eventTypes: string[] = [];
      const { service } = createService({
        db,
        onEvent: (event: AgentChatEventEnvelope) => {
          eventTypes.push(event.event.type);
          if (event.event.type !== "tool_call" || stateAtFirstBackendEvent !== null) return;
          const record = Array.from(values.values()).find((value) =>
            typeof value === "object" && value !== null && "state" in value,
          ) as { state?: string } | undefined;
          stateAtFirstBackendEvent = record?.state ?? null;
        },
      });
      const capsule: AgentChatCrossMachineHandoffCapsule = {
        version: 1,
        handoffId: "handoff-dispatch-checkpoint-1",
        createdAt: "2026-07-10T12:00:00.000Z",
        source: {
          machineName: "MacBook",
          sessionId: "source-session",
          provider: "opencode",
          model: "opencode/openai/gpt-5.4",
          title: null,
          laneName: "Dispatch checkpoint",
          branchRef,
          headSha: HANDOFF_TEST_SHA,
          originUrl: "https://github.com/example/ade.git",
        },
        target: { targetModelId: "anthropic/claude-sonnet-5" },
        brief: "Continue the same task.",
        artifacts: { fileChanges: [], commands: [], errors: [] },
        linearIssues: [],
        continuationPrompt: "Continue.",
      };
      const fingerprint = createHash("sha256").update(stableStringify(capsule), "utf8").digest("hex");

      await service.acceptCrossMachineHandoff({ capsule, capsuleFingerprint: fingerprint });

      expect(streamCall).toBeGreaterThan(1);
      await vi.waitFor(() => expect(eventTypes).toContain("tool_call"));
      expect(stateAtFirstBackendEvent).toBe("dispatched");
      expect(Array.from(values.values())).toEqual(expect.arrayContaining([
        expect.objectContaining({ handoffId: capsule.handoffId, state: "complete" }),
      ]));
    });

    it("rejects a Claude handoff when authentication fails before the backend acknowledges the prompt", async () => {
      const branchRef = "feature/handoff-claude-auth";
      installCleanCrossMachineGitFixture(branchRef);
      vi.mocked(detectAllAuth).mockResolvedValue([
        { type: "cli-subscription", cli: "claude", path: "/usr/local/bin/claude", authenticated: true, verified: true },
      ] as any);
      let streamCall = 0;
      vi.mocked(claudeSdkCreateSessionCompat).mockReturnValue({
        send: vi.fn().mockResolvedValue(undefined),
        stream: vi.fn(() => (async function* () {
          streamCall += 1;
          if (streamCall === 1) {
            yield { type: "system", subtype: "init", session_id: "sdk-handoff-auth", slash_commands: [] };
            yield { type: "result", subtype: "success", is_error: false, session_id: "sdk-handoff-auth" };
            return;
          }
          yield { type: "system", subtype: "init", session_id: "sdk-handoff-auth", slash_commands: [] };
          yield {
            type: "assistant",
            error: "authentication_failed",
            message: {
              content: [{ type: "text", text: "Failed to authenticate. API Error: 401" }],
            },
          };
        })()),
        close: vi.fn(),
        sessionId: "sdk-handoff-auth",
        setPermissionMode: vi.fn().mockResolvedValue(undefined),
      } as any);
      const { db, values } = handoffDb();
      const events: AgentChatEventEnvelope[] = [];
      const { service } = createService({
        db,
        onEvent: (event: AgentChatEventEnvelope) => events.push(event),
      });
      const capsule: AgentChatCrossMachineHandoffCapsule = {
        version: 1,
        handoffId: "handoff-claude-auth-1",
        createdAt: "2026-07-10T12:00:00.000Z",
        source: {
          machineName: "MacBook",
          sessionId: "source-session",
          provider: "opencode",
          model: "opencode/openai/gpt-5.4",
          title: null,
          laneName: "Claude auth handoff",
          branchRef,
          headSha: HANDOFF_TEST_SHA,
          originUrl: "https://github.com/example/ade.git",
        },
        target: { targetModelId: "anthropic/claude-sonnet-5" },
        brief: "Continue the same task.",
        artifacts: { fileChanges: [], commands: [], errors: [] },
        linearIssues: [],
        continuationPrompt: "Continue.",
      };
      const fingerprint = createHash("sha256").update(stableStringify(capsule), "utf8").digest("hex");

      await expect(service.acceptCrossMachineHandoff({
        capsule,
        capsuleFingerprint: fingerprint,
      })).rejects.toThrow("Claude authentication failed");

      expect(events.some((event) => event.event.type === "user_message")).toBe(true);
      expect(Array.from(values.values())).toEqual(expect.arrayContaining([
        expect.objectContaining({
          handoffId: capsule.handoffId,
          state: "failed",
          lastError: expect.stringMatching(/authentication failed/i),
        }),
      ]));
    });

    it("rejects a handoff capsule whose fingerprint changed in transit", async () => {
      const { service } = createService();
      const capsule = {
        version: 1,
        handoffId: "handoff-tampered-1",
        createdAt: "2026-07-10T12:00:00.000Z",
        source: {
          machineName: "Source Mac",
          sessionId: "source-session",
          provider: "codex",
          model: "gpt-5.5",
          title: null,
          laneName: "Feature lane",
          branchRef: "feature/handoff",
          headSha: HANDOFF_TEST_SHA,
          originUrl: "https://github.com/example/ade.git",
        },
        target: { targetModelId: "openai/gpt-5.5" },
        brief: "Continue the task.",
        artifacts: { fileChanges: [], commands: [], errors: [] },
        linearIssues: [],
        continuationPrompt: "Continue.",
      } as AgentChatCrossMachineHandoffCapsule;

      await expect(service.acceptCrossMachineHandoff({
        capsule,
        capsuleFingerprint: "0".repeat(64),
      })).rejects.toThrow("changed in transit");
    });
  });
});

describe("lane share move: the moved chat on the receiving machine", () => {
  const MOVE_SHA = "abcdef0123456789abcdef0123456789abcdef01";
  const ORIGIN = "git@github.com:example/ade.git";

  /** Git at the process boundary: the branch is free and origin has the commit. */
  function installMoveGitFixture(): void {
    vi.mocked(runGit).mockImplementation(async (args) => {
      const command = args.join(" ");
      if (command === "remote get-url origin") return { stdout: `${ORIGIN}\n`, stderr: "", exitCode: 0 };
      if (args[0] === "show-ref") return { stdout: "", stderr: "", exitCode: 1 };
      if (command === "config --get core.hooksPath") return { stdout: "", stderr: "", exitCode: 1 };
      return { stdout: "", stderr: "", exitCode: 0 };
    });
  }

  // Each provider group the receiver may run the chat on: the chat is read
  // only (plan) in that provider's own fields, and no turn starts. The brief
  // waits in Drafts with the other person as its author.
  it.each<[string, string, Record<string, unknown>]>([
    ["claude", "anthropic/claude-opus-5-5", { interactionMode: "plan" }],
    ["codex", "openai/gpt-6.1-sol", { codexSandbox: "read-only", codexApprovalPolicy: "untrusted" }],
    ["droid", "droid/custom:claude-sonnet-5-thinking-32000", { interactionMode: "plan", droidPermissionMode: "read-only" }],
    ["copilot", "github-copilot/auto", { copilotPermissionMode: "plan" }],
    ["muse", "muse/muse-spark-1.3", { interactionMode: "plan" }],
    ["grok", "xai/grok-4-6", { opencodePermissionMode: "plan" }],
    ["kimi", "moonshot/k3", { opencodePermissionMode: "plan" }],
    ["qwen", "qwen/qwen3-coder-plus", { opencodePermissionMode: "plan" }],
  ])("lands a %s chat read only, with no turn and the brief in Drafts", async (provider, modelHint, nativeFields) => {
    installMoveGitFixture();
    const root = fs.mkdtempSync(path.join(tmpRoot, "move-db-"));
    const db = await openFreshKvDb(path.join(root, "ade.db"), { debug() {}, info() {}, warn() {}, error() {} } as never);
    try {
      const events: AgentChatEventEnvelope[] = [];
      const { service } = createService({ db, onEvent: (event: AgentChatEventEnvelope) => events.push(event) });
      mockState.codexRequestPayloads = [];
      const moveId = `lsm_${"7".repeat(32)}`;
      const landed = await service.acceptLaneShareMove({
        payload: {
          version: 1, moveId, title: "Fix login", laneName: "login", branchName: "fix/login", headSha: MOVE_SHA,
          repoKey: accountRepoScopeKey(ORIGIN), modelHint, brief: "Fix the login bug.", continuationPrompt: "Run the tests next.",
          artifacts: { fileChanges: [], commands: [], errors: [] }, linearIssues: [], bundle: null,
        },
        bundle: null,
        fromName: "Owner",
        fromUserId: "user_owner",
      });
      expect(landed.sessionId).toBeTruthy();
      const summary = await service.getSessionSummary(landed.sessionId!);
      expect(summary).toMatchObject({ provider, permissionMode: "plan", ...nativeFields });
      expect(sessionPermissionLevel(summary!, "full-auto")).toBe("plan");
      // No turn: no message, no started status, nothing sent to a provider.
      const own = events.filter((event) => event.sessionId === landed.sessionId);
      expect(own.some((event) => event.event.type === "user_message")).toBe(false);
      expect(own.some((event) => event.event.type === "status" && event.event.turnStatus === "started")).toBe(false);
      expect(mockState.codexRequestPayloads.map((payload) => payload.method)).not.toContain("turn/start");
      expect(own.some((event) => event.event.type === "system_notice" && /plan mode \(read only\)/.test(event.event.message))).toBe(true);
      expect(listDrafts(db)).toEqual([
        expect.objectContaining({ originSessionId: landed.sessionId, author: expect.objectContaining({ kind: "guest", name: "Owner" }) }),
      ]);
      expect(listDrafts(db)[0]?.text).toContain("Fix the login bug.");
    } finally {
      db.close();
    }
  });
});
