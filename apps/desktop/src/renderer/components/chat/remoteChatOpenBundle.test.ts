import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AgentChatEventHistorySnapshot,
  AgentChatOpenBundleArgs,
  AgentChatSessionSummary,
  AiSettingsStatus,
  OpenProjectBinding,
} from "../../../shared/types";
import type { ChatThreadComment } from "../../../shared/threadComments";
import { adeCloudBinding } from "../../../shared/adeCloud/binding";
import {
  consumePendingOpenBundleSummary,
  consumePendingOpenBundleThreadComments,
  invalidateRecentChatHistoryEvents,
  publishRecentChatHistoryEvents,
  readChatHistoryWithRemoteOpenBundle,
  remoteHistoryFreshMs,
  resetOpenBundleUnsupportedPinsForTests,
  savedChatHistoryConnectionMark,
} from "./remoteChatOpenBundle";
import { getAiStatusCached, invalidateAiDiscoveryCache } from "../../lib/aiDiscoveryCache";
import { getProjectConfigCached, invalidateProjectConfigCache } from "../../lib/projectConfigCache";
import {
  getAgentChatSlashCommandsCached,
  invalidateAgentChatSlashCommandsCache,
} from "../../lib/agentChatSlashCommandsCache";

const REMOTE_PIN: OpenProjectBinding = {
  kind: "remote",
  key: "remote:target-1:project-1",
  targetId: "target-1",
  projectId: "project-1",
  runtimeName: "Mac Studio",
  rootPath: "/repo",
  displayName: "Repo",
};

const RESTING_CLOUD_PIN: OpenProjectBinding = adeCloudBinding({
  accountProjectId: "ap_1",
  displayName: "Repo",
});

const HISTORY: AgentChatEventHistorySnapshot = {
  sessionId: "sess-1",
  events: [],
  truncated: false,
  sessionFound: true,
};

describe("readChatHistoryWithRemoteOpenBundle", () => {
  beforeEach(() => {
    resetOpenBundleUnsupportedPinsForTests();
    invalidateAiDiscoveryCache();
    invalidateProjectConfigCache();
    invalidateAgentChatSlashCommandsCache();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetOpenBundleUnsupportedPinsForTests();
    invalidateAiDiscoveryCache();
    invalidateProjectConfigCache();
    invalidateAgentChatSlashCommandsCache();
  });

  it("bundles projectConfig, summary, and threadComments in one RTT without stalling omitted discovery reads", async () => {
    const seededStatus = { providers: {} } as unknown as AiSettingsStatus;
    const seededConfig = { baseRef: "main" } as unknown as Awaited<ReturnType<typeof window.ade.projectConfig.get>>;
    const seededSlash = [{ name: "plan", description: "Plan", source: "sdk" as const }];
    const seededSummary = { sessionId: "sess-1", title: "Cloud chat" } as unknown as AgentChatSessionSummary;
    const seededComments = [{ id: "c-1", sessionId: "sess-1", body: "Check scene" }] as unknown as ChatThreadComment[];

    const aiGetStatus = vi.fn(async () => seededStatus);
    const projectConfigGet = vi.fn(async () => seededConfig);
    const slashCommands = vi.fn(async () => seededSlash);
    (globalThis as unknown as { window?: unknown }).window = {
      ade: {
        ai: { getStatus: aiGetStatus },
        projectConfig: { get: projectConfigGet },
        agentChat: { slashCommands },
      },
    };

    let releaseBundle!: () => void;
    const openBundle = vi.fn(async (args: AgentChatOpenBundleArgs) => {
      await new Promise<void>((resolve) => { releaseBundle = resolve; });
      return {
        history: HISTORY,
        ...(args.includeSummary ? { summary: seededSummary } : {}),
        ...(args.includeThreadComments ? { threadComments: seededComments } : {}),
        ...(args.includeAiStatus ? { aiStatus: seededStatus } : {}),
        ...(args.includeProjectConfig ? { projectConfig: seededConfig } : {}),
        ...(args.includeSlashCommands ? { slashCommands: seededSlash } : {}),
      };
    });
    const getEventHistory = vi.fn(async () => HISTORY);

    const bundleCall = readChatHistoryWithRemoteOpenBundle({
      api: { openBundle, getEventHistory },
      chatPin: REMOTE_PIN,
      sessionId: "sess-1",
      projectRoot: "/repo",
      maxEvents: 200,
      maxBytes: 128_000,
      resumeFrom: null,
    });

    // Sibling hooks race while openBundle is still in flight.
    const racingAi = getAiStatusCached({ projectRoot: "/repo", pin: REMOTE_PIN });
    const racingConfig = getProjectConfigCached({ projectRoot: "/repo", pin: REMOTE_PIN });
    const racingSlash = getAgentChatSlashCommandsCached(
      { projectRoot: "/repo", sessionId: "sess-1" },
      { pin: REMOTE_PIN },
    );
    const racingComments = consumePendingOpenBundleThreadComments("sess-1", REMOTE_PIN);

    // Bundled fields wait for openBundle; unbundled slow discovery reads run concurrently.
    expect(projectConfigGet).not.toHaveBeenCalled();
    expect(aiGetStatus).toHaveBeenCalledTimes(1);
    expect(slashCommands).toHaveBeenCalledTimes(1);
    releaseBundle();

    const [history, ai, cfg, slash, commentsSeed, summarySeed] = await Promise.all([
      bundleCall,
      racingAi,
      racingConfig,
      racingSlash,
      racingComments,
      consumePendingOpenBundleSummary("sess-1", REMOTE_PIN),
    ]);

    expect(history).toEqual(HISTORY);
    expect(ai).toBe(seededStatus);
    expect(cfg).toBe(seededConfig);
    expect(slash).toEqual(seededSlash);
    expect(commentsSeed).toEqual({ hit: true, comments: seededComments });
    expect(summarySeed).toEqual({ hit: true, summary: seededSummary, seq: expect.any(Number) });
    expect(openBundle).toHaveBeenCalledTimes(1);
    expect(openBundle).toHaveBeenCalledWith(expect.objectContaining({
      includeLeadingMessage: true,
      includeSummary: true,
      includeProjectConfig: true,
      includeThreadComments: true,
      includeAiStatus: false,
      includeSlashCommands: false,
    }), REMOTE_PIN);
    expect(getEventHistory).not.toHaveBeenCalled();
    expect(projectConfigGet).not.toHaveBeenCalled();
  });

  it("forwards afterOffset and historyGeneration through openBundle on warm delta resume and falls back when threadComments are omitted", async () => {
    const resumedHistory: AgentChatEventHistorySnapshot = {
      ...HISTORY,
      resumedFromOffset: 4096,
      tailEndOffset: 8192,
      historyGeneration: 2,
    };
    const openBundle = vi.fn(async () => ({
      history: resumedHistory,
      // Simulate an older brain that does not return `threadComments`.
    }));
    const getEventHistory = vi.fn(async () => HISTORY);

    const bundleCall = readChatHistoryWithRemoteOpenBundle({
      api: { openBundle, getEventHistory },
      chatPin: REMOTE_PIN,
      sessionId: "sess-1",
      projectRoot: "/repo",
      maxEvents: 250,
      maxBytes: 256_000,
      resumeFrom: { offset: 4096, generation: 2 },
    });
    const commentsSeed = await consumePendingOpenBundleThreadComments("sess-1", REMOTE_PIN);
    const history = await bundleCall;

    expect(history).toEqual(resumedHistory);
    expect(commentsSeed).toEqual({ hit: false });
    expect(openBundle).toHaveBeenCalledWith(expect.objectContaining({
      afterOffset: 4096,
      historyGeneration: 2,
      includeLeadingMessage: true,
      includeSummary: true,
      includeThreadComments: true,
    }), REMOTE_PIN);
    expect(getEventHistory).not.toHaveBeenCalled();
  });

  it("falls through to standalone RPCs when openBundle fails or omits a field", async () => {
    const fallbackStatus = { providers: { codex: { installed: true } } } as unknown as AiSettingsStatus;
    const aiGetStatus = vi.fn(async () => fallbackStatus);
    (globalThis as unknown as { window?: unknown }).window = {
      ade: {
        ai: { getStatus: aiGetStatus },
      },
    };

    const unsupportedError = Object.assign(
      new Error("Action 'chat.openBundle' is unavailable on the connected DAEX host."),
      { code: "unsupported_action" },
    );
    const openBundle = vi.fn(async () => {
      throw unsupportedError;
    });
    const getEventHistory = vi.fn(async () => HISTORY);

    const historyPromise = readChatHistoryWithRemoteOpenBundle({
      api: { openBundle, getEventHistory },
      chatPin: REMOTE_PIN,
      sessionId: "sess-1",
      projectRoot: "/repo",
      maxEvents: 200,
      maxBytes: 128_000,
      resumeFrom: null,
    });
    const aiPromise = getAiStatusCached({ projectRoot: "/repo", pin: REMOTE_PIN });

    const [history, status] = await Promise.all([historyPromise, aiPromise]);
    expect(history).toEqual(HISTORY);
    expect(status).toBe(fallbackStatus);
    expect(aiGetStatus).toHaveBeenCalledTimes(1);
    expect(getEventHistory).toHaveBeenCalledTimes(1);

    // Unsupported pin is now cached: second open goes straight to getEventHistory.
    await readChatHistoryWithRemoteOpenBundle({
      api: { openBundle, getEventHistory },
      chatPin: REMOTE_PIN,
      sessionId: "sess-1",
      projectRoot: "/repo",
      maxEvents: 200,
      maxBytes: 128_000,
      resumeFrom: null,
    });
    expect(openBundle).toHaveBeenCalledTimes(1);
    expect(getEventHistory).toHaveBeenCalledTimes(2);
  });

  it("never calls openBundle on a resting DAEX Cloud pin", async () => {
    const openBundle = vi.fn();
    const getEventHistory = vi.fn(async () => HISTORY);

    const history = await readChatHistoryWithRemoteOpenBundle({
      api: { openBundle, getEventHistory },
      chatPin: RESTING_CLOUD_PIN,
      sessionId: "sess-1",
      projectRoot: "/repo",
      maxEvents: 200,
      maxBytes: 128_000,
      resumeFrom: null,
    });

    expect(history).toEqual(HISTORY);
    expect(openBundle).not.toHaveBeenCalled();
    expect(getEventHistory).toHaveBeenCalledTimes(1);

    const savedMark = savedChatHistoryConnectionMark("mk-1", 189, 1798329801303);
    const nextMark = savedChatHistoryConnectionMark("mk-1", 190, 1798329999999);
    const events: AgentChatEventHistorySnapshot["events"] = [
      {
        sessionId: "sess-saved",
        sequence: 1,
        timestamp: "2026-12-27T00:00:00.000Z",
        event: { type: "user_message", text: "hi" },
      },
    ];
    try {
      publishRecentChatHistoryEvents(RESTING_CLOUD_PIN.key, "sess-saved", events, savedMark);
      expect(remoteHistoryFreshMs(RESTING_CLOUD_PIN.key, "sess-saved", savedMark, events)).toBeGreaterThan(5_000);
      expect(remoteHistoryFreshMs(RESTING_CLOUD_PIN.key, "sess-saved", nextMark, events)).toBe(0);
      expect(remoteHistoryFreshMs(RESTING_CLOUD_PIN.key, "sess-saved", "", events)).toBe(0);
    } finally {
      invalidateRecentChatHistoryEvents(RESTING_CLOUD_PIN.key, "sess-saved");
    }
  });
});
