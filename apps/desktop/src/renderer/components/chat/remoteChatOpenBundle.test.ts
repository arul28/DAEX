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
  clearBundledSummaryOlderThan,
  clearCachedBundledSummary,
  clearCachedBundledThreadComments,
  consumePendingOpenBundleSummary,
  consumePendingOpenBundleThreadComments,
  createThreadCommentFeed,
  invalidateRecentChatHistoryEvents,
  publishRecentChatHistoryEvents,
  readChatHistoryWithRemoteOpenBundle,
  remoteHistoryFreshMs,
  resetOpenBundleUnsupportedPinsForTests,
  savedChatHistoryConnectionMark,
} from "./remoteChatOpenBundle";
import {
  adoptRetainedSession,
  configureChatSessionRetention,
  isRetainedChatFollowed,
  MAX_RETAINED_CHAT_SESSIONS,
  releaseAllRetainedChatSessions,
  retainChatSession,
} from "./chatSessionRetention";
import { subscribeWhenChatApiReady } from "./chatEventSubscription";
import { publishAccountStatus } from "../../lib/account";
import { nextChatReadSequence } from "../../lib/agentChatSessionListCache";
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

function readBundle(
  overrides: Partial<Parameters<typeof readChatHistoryWithRemoteOpenBundle>[0]> & {
    api: Parameters<typeof readChatHistoryWithRemoteOpenBundle>[0]["api"];
  },
) {
  return readChatHistoryWithRemoteOpenBundle({
    chatPin: REMOTE_PIN,
    sessionId: "sess-1",
    projectRoot: "/repo",
    maxEvents: 200,
    maxBytes: 128_000,
    resumeFrom: null,
    ...overrides,
  });
}

describe("readChatHistoryWithRemoteOpenBundle", () => {
  beforeEach(() => {
    resetOpenBundleUnsupportedPinsForTests();
    invalidateAiDiscoveryCache();
    invalidateProjectConfigCache();
    invalidateAgentChatSlashCommandsCache();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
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
    vi.stubGlobal("window", {
      ade: {
        ai: { getStatus: aiGetStatus },
        projectConfig: { get: projectConfigGet },
        agentChat: { slashCommands },
      },
    });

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

    const bundleCall = readBundle({ api: { openBundle, getEventHistory } });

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

    const bundleCall = readBundle({
      api: { openBundle, getEventHistory },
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
    vi.stubGlobal("window", {
      ade: {
        ai: { getStatus: aiGetStatus },
      },
    });

    const unsupportedError = Object.assign(
      new Error("Action 'chat.openBundle' is unavailable on the connected DAEX host."),
      { code: "unsupported_action" },
    );
    const openBundle = vi.fn(async () => {
      throw unsupportedError;
    });
    const getEventHistory = vi.fn(async () => HISTORY);

    const historyPromise = readBundle({ api: { openBundle, getEventHistory } });
    const aiPromise = getAiStatusCached({ projectRoot: "/repo", pin: REMOTE_PIN });

    const [history, status] = await Promise.all([historyPromise, aiPromise]);
    expect(history).toEqual(HISTORY);
    expect(status).toBe(fallbackStatus);
    expect(aiGetStatus).toHaveBeenCalledTimes(1);
    expect(getEventHistory).toHaveBeenCalledTimes(1);

    // Unsupported pin is now cached: second open goes straight to getEventHistory.
    await readBundle({ api: { openBundle, getEventHistory } });
    expect(openBundle).toHaveBeenCalledTimes(1);
    expect(getEventHistory).toHaveBeenCalledTimes(2);
  });

  it("never calls openBundle on a resting DAEX Cloud pin", async () => {
    const openBundle = vi.fn();
    const getEventHistory = vi.fn(async () => HISTORY);

    const history = await readBundle({ api: { openBundle, getEventHistory }, chatPin: RESTING_CLOUD_PIN });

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

  it("reuses connection-bound bundled summary and threadComments across warm reselects until reconnect, invalidation, or a newer bundle", async () => {
    const summaryV1 = { sessionId: "sess-warm", title: "V1" } as unknown as AgentChatSessionSummary;
    const summaryV2 = { sessionId: "sess-warm", title: "V2" } as unknown as AgentChatSessionSummary;
    const commentsV1 = [{ id: "c-1", sessionId: "sess-warm", body: "Initial" }] as unknown as ChatThreadComment[];
    const commentsV2 = [{ id: "c-2", sessionId: "sess-warm", body: "After reconnect" }] as unknown as ChatThreadComment[];

    let openCount = 0;
    const openBundle = vi.fn(async () => {
      openCount += 1;
      return {
        history: { ...HISTORY, sessionId: "sess-warm" },
        summary: openCount === 1 ? summaryV1 : summaryV2,
        threadComments: openCount === 1 ? commentsV1 : commentsV2,
      };
    });
    const api = { openBundle, getEventHistory: vi.fn(async () => HISTORY) };

    await readBundle({ api, sessionId: "sess-warm", connectionMark: "conn-1" });

    // First consume on initial open + warm reselect reuse on the same connection mark.
    const firstSummary = await consumePendingOpenBundleSummary("sess-warm", REMOTE_PIN, { connectionMark: "conn-1" });
    expect(firstSummary).toEqual({ hit: true, summary: summaryV1, seq: expect.any(Number) });
    expect(await consumePendingOpenBundleSummary("sess-warm", REMOTE_PIN, { connectionMark: "conn-1" }))
      .toEqual(firstSummary);
    expect(await consumePendingOpenBundleThreadComments("sess-warm", REMOTE_PIN, { connectionMark: "conn-1" }))
      .toEqual({ hit: true, comments: commentsV1 });
    expect(await consumePendingOpenBundleThreadComments("sess-warm", REMOTE_PIN, { connectionMark: "conn-1" }))
      .toEqual({ hit: true, comments: commentsV1 });

    // Reconnect (changed mark or allowCachedReuse: false) must never reuse pre-reconnect data.
    expect(await consumePendingOpenBundleSummary("sess-warm", REMOTE_PIN, { connectionMark: "conn-2" }))
      .toEqual({ hit: false });
    expect(await consumePendingOpenBundleThreadComments("sess-warm", REMOTE_PIN, { connectionMark: "conn-2" }))
      .toEqual({ hit: false });
    expect(await consumePendingOpenBundleThreadComments("sess-warm", REMOTE_PIN, { connectionMark: "conn-1", allowCachedReuse: false }))
      .toEqual({ hit: false });

    // Explicit invalidations immediately clear cached reuse.
    clearCachedBundledSummary("sess-warm", REMOTE_PIN);
    clearCachedBundledThreadComments("sess-warm", REMOTE_PIN);
    expect(await consumePendingOpenBundleSummary("sess-warm", REMOTE_PIN, { connectionMark: "conn-1" }))
      .toEqual({ hit: false });
    expect(await consumePendingOpenBundleThreadComments("sess-warm", REMOTE_PIN, { connectionMark: "conn-1" }))
      .toEqual({ hit: false });

    // A fresh bundle replaces any earlier consumed cache cleanly with a strictly newer seq.
    await readBundle({ api, sessionId: "sess-warm", connectionMark: "conn-2" });
    const nextSummary = await consumePendingOpenBundleSummary("sess-warm", REMOTE_PIN, { connectionMark: "conn-2" });
    expect(nextSummary).toEqual({ hit: true, summary: summaryV2, seq: expect.any(Number) });
    expect(nextSummary.hit && firstSummary.hit && nextSummary.seq > firstSummary.seq).toBe(true);
    expect(await consumePendingOpenBundleThreadComments("sess-warm", REMOTE_PIN, { connectionMark: "conn-2" }))
      .toEqual({ hit: true, comments: commentsV2 });
    invalidateRecentChatHistoryEvents(REMOTE_PIN.key, "sess-warm");
    expect(await consumePendingOpenBundleSummary("sess-warm", REMOTE_PIN, { connectionMark: "conn-2" }))
      .toEqual({ hit: false });
    expect(await consumePendingOpenBundleThreadComments("sess-warm", REMOTE_PIN, { connectionMark: "conn-2" }))
      .toEqual({ hit: false });

    // The bundle's own answer keeps it for the next return; a read sent later replaces it for good.
    await readBundle({ api, sessionId: "sess-warm", connectionMark: "conn-2" });
    const own = await consumePendingOpenBundleSummary("sess-warm", REMOTE_PIN, { connectionMark: "conn-2" });
    clearBundledSummaryOlderThan("sess-warm", REMOTE_PIN, own.hit ? own.seq : Infinity);
    expect(await consumePendingOpenBundleSummary("sess-warm", REMOTE_PIN, { connectionMark: "conn-2" })).toEqual(own);
    clearBundledSummaryOlderThan("sess-warm", REMOTE_PIN, nextChatReadSequence());
    expect(await consumePendingOpenBundleSummary("sess-warm", REMOTE_PIN, { connectionMark: "conn-2" }))
      .toEqual({ hit: false });

    // A missing summary answers once, so the pane's retry asks the computer; empty comments stay reusable.
    const emptyApi = { ...api, openBundle: vi.fn(async () => ({ history: HISTORY, summary: null, threadComments: [] })) };
    await readBundle({ api: emptyApi, sessionId: "sess-warm", connectionMark: "conn-2" });
    expect(await consumePendingOpenBundleSummary("sess-warm", REMOTE_PIN, { connectionMark: "conn-2" }))
      .toEqual({ hit: true, summary: null, seq: expect.any(Number) });
    expect(await consumePendingOpenBundleSummary("sess-warm", REMOTE_PIN, { connectionMark: "conn-2" }))
      .toEqual({ hit: false });
    await consumePendingOpenBundleThreadComments("sess-warm", REMOTE_PIN, { connectionMark: "conn-2" });
    expect(await consumePendingOpenBundleThreadComments("sess-warm", REMOTE_PIN, { connectionMark: "conn-2" }))
      .toEqual({ hit: true, comments: [] });
  });

  it("rejects mismatched connection marks on first consume/pending and guards inverted, failed, and microtask-invalidated races", async () => {
    const summaryV1 = { sessionId: "sess-race", title: "Old V1" } as unknown as AgentChatSessionSummary;
    const summaryV2 = { sessionId: "sess-race", title: "New V2" } as unknown as AgentChatSessionSummary;
    const commentsV1 = [{ id: "c-1", sessionId: "sess-race", body: "Old" }] as unknown as ChatThreadComment[];
    const commentsV2 = [{ id: "c-2", sessionId: "sess-race", body: "New" }] as unknown as ChatThreadComment[];
    const getEventHistory = vi.fn(async () => HISTORY);

    // 1. Unconsumed cached bundle from conn-1 must be rejected on first consume after reconnect to conn-2.
    await readBundle({
      api: {
        openBundle: vi.fn(async () => ({ history: { ...HISTORY, sessionId: "sess-race" }, summary: summaryV1, threadComments: commentsV1 })),
        getEventHistory,
      },
      sessionId: "sess-race",
      connectionMark: "conn-1",
    });
    expect(await consumePendingOpenBundleSummary("sess-race", REMOTE_PIN, { connectionMark: "conn-2" }))
      .toEqual({ hit: false });
    expect(await consumePendingOpenBundleThreadComments("sess-race", REMOTE_PIN, { connectionMark: "conn-2" }))
      .toEqual({ hit: false });

    // 2. Pending bundle for conn-1 rejects conn-2; inverted completion (conn-2 finishes first,
    //    conn-1 finishes last) leaves conn-2 intact and unconsumed; older waiter gets hit:false.
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    let call = 0;
    const racedApi = {
      openBundle: vi.fn(async () => {
        call += 1;
        if (call === 1) {
          await new Promise<void>((resolve) => { releaseFirst = resolve; });
          return { history: { ...HISTORY, sessionId: "sess-race" }, summary: summaryV1, threadComments: commentsV1 };
        }
        await new Promise<void>((resolve) => { releaseSecond = resolve; });
        return { history: { ...HISTORY, sessionId: "sess-race" }, summary: summaryV2, threadComments: commentsV2 };
      }),
      getEventHistory,
    };

    const firstBundle = readBundle({ api: racedApi, sessionId: "sess-race", connectionMark: "conn-1" });
    expect(await consumePendingOpenBundleSummary("sess-race", REMOTE_PIN, { connectionMark: "conn-2" }))
      .toEqual({ hit: false });
    expect(await consumePendingOpenBundleThreadComments("sess-race", REMOTE_PIN, { connectionMark: "conn-2", allowCachedReuse: false }))
      .toEqual({ hit: false });

    const olderSummaryWaiter = consumePendingOpenBundleSummary("sess-race", REMOTE_PIN, { connectionMark: "conn-1" });
    const olderCommentsWaiter = consumePendingOpenBundleThreadComments("sess-race", REMOTE_PIN, { connectionMark: "conn-1" });

    const secondBundle = readBundle({ api: racedApi, sessionId: "sess-race", connectionMark: "conn-2" });
    releaseSecond();
    await secondBundle;

    releaseFirst();
    await firstBundle;
    expect(await olderSummaryWaiter).toEqual({ hit: false });
    expect(await olderCommentsWaiter).toEqual({ hit: false });

    expect(await consumePendingOpenBundleSummary("sess-race", REMOTE_PIN, { connectionMark: "conn-2", allowCachedReuse: false }))
      .toEqual({ hit: true, summary: summaryV2, seq: expect.any(Number) });
    expect(await consumePendingOpenBundleThreadComments("sess-race", REMOTE_PIN, { connectionMark: "conn-2", allowCachedReuse: false }))
      .toEqual({ hit: true, comments: commentsV2 });
    expect(await consumePendingOpenBundleThreadComments("sess-race", REMOTE_PIN, { connectionMark: "conn-2", allowCachedReuse: false }))
      .toEqual({ hit: false });
    expect(await consumePendingOpenBundleThreadComments("sess-race", REMOTE_PIN, { connectionMark: "conn-2" }))
      .toEqual({ hit: true, comments: commentsV2 });

    // 3. Even if a newer bundle fails before an older bundle resolves, the older bundle's
    //    superseded pending token still cannot repopulate the cache.
    let releaseLateOld!: () => void;
    let failCount = 0;
    const failRaceApi = {
      openBundle: vi.fn(async () => {
        failCount += 1;
        if (failCount === 1) {
          await new Promise<void>((resolve) => { releaseLateOld = resolve; });
          return { history: { ...HISTORY, sessionId: "sess-race" }, summary: summaryV1, threadComments: commentsV1 };
        }
        throw new Error("transient failure");
      }),
      getEventHistory,
    };
    const lateOldBundle = readBundle({ api: failRaceApi, sessionId: "sess-race", connectionMark: "conn-1" });
    await readBundle({ api: failRaceApi, sessionId: "sess-race", connectionMark: "conn-3" });
    releaseLateOld();
    await lateOldBundle;
    expect(await consumePendingOpenBundleSummary("sess-race", REMOTE_PIN, { connectionMark: "conn-1" }))
      .toEqual({ hit: false });

    // 4. Invalidation during the resolve microtask (e.g. from onSummary before waiter resumes)
    //    forces the awaiting consumer to miss instead of returning invalidated data.
    let releaseMicrotask!: () => void;
    const microtaskApi = {
      openBundle: vi.fn(async () => {
        await new Promise<void>((resolve) => { releaseMicrotask = resolve; });
        return { history: { ...HISTORY, sessionId: "sess-race" }, summary: summaryV2, threadComments: commentsV2 };
      }),
      getEventHistory,
    };
    const microtaskBundle = readBundle({
      api: microtaskApi,
      sessionId: "sess-race",
      connectionMark: "conn-4",
      onSummary: () => clearCachedBundledSummary("sess-race", REMOTE_PIN),
    });
    const invalidatedWaiter = consumePendingOpenBundleSummary("sess-race", REMOTE_PIN, { connectionMark: "conn-4" });
    const validCommentsWaiter = consumePendingOpenBundleThreadComments("sess-race", REMOTE_PIN, {
      connectionMark: "conn-4",
      allowCachedReuse: false,
    });
    releaseMicrotask();
    await microtaskBundle;
    expect(await invalidatedWaiter).toEqual({ hit: false });
    expect(await validCommentsWaiter).toEqual({ hit: true, comments: commentsV2 });
  });

  it("answers a quick return with the live feed's comment list, and never with an older read or a feed that is gone", async () => {
    const list = (...bodies: string[]) => bodies.map((body) => ({ id: body, sessionId: "sess-feed", body })) as unknown as ChatThreadComment[];
    const kept = (connectionMark = "conn-1") => consumePendingOpenBundleThreadComments("sess-feed", REMOTE_PIN, { connectionMark });
    let mark = "conn-1";
    const feed = createThreadCommentFeed(REMOTE_PIN, () => mark);

    // A bundle asked for before the push, answered after it: the pushed list stays, and the waiter reads again.
    let releaseBundle!: () => void;
    const openBundle = vi.fn(async () => {
      await new Promise<void>((resolve) => { releaseBundle = resolve; });
      return { history: HISTORY, threadComments: list("old") };
    });
    const late = readBundle({ api: { openBundle, getEventHistory: vi.fn(async () => HISTORY) }, sessionId: "sess-feed", connectionMark: "conn-1" });
    const waiter = kept();
    feed.take("sess-feed", list("new"));
    releaseBundle();
    await late;
    expect(await waiter).toEqual({ hit: false });
    expect(await kept()).toEqual({ hit: true, comments: list("new") });
    expect(await kept()).toEqual({ hit: true, comments: list("new") });

    // The last comment was deleted: no comments is an answer too.
    feed.take("sess-feed", []);
    expect(await kept()).toEqual({ hit: true, comments: [] });

    // Another copy of the project, or another connection, never gets it.
    expect(await consumePendingOpenBundleThreadComments("sess-feed", { ...REMOTE_PIN, key: "remote:target-1:project-2" }, { connectionMark: "conn-1" }))
      .toEqual({ hit: false });
    expect(await kept("conn-2")).toEqual({ hit: false });

    // With the connection down, or the feed ended, a late event only drops what was kept.
    mark = "";
    feed.take("sess-feed", list("while down"));
    expect(await kept()).toEqual({ hit: false });
    expect(await kept("")).toEqual({ hit: false });
    mark = "conn-1";
    feed.take("sess-feed", list("back"));
    expect(await kept()).toEqual({ hit: true, comments: list("back") });
    feed.stop();
    feed.take("sess-feed", list("after the end"));
    expect(await kept()).toEqual({ hit: false });
  });

  it("keeps no comment list of a feed that started under another account", async () => {
    const as = (userId: string) => publishAccountStatus({ signedIn: true, userId } as Parameters<typeof publishAccountStatus>[0]);
    const comments = [{ id: "c-1", sessionId: "sess-acct", body: "theirs" }] as unknown as ChatThreadComment[];
    const kept = () => consumePendingOpenBundleThreadComments("sess-acct", REMOTE_PIN, { connectionMark: "conn-1" });
    as("user-a");
    const feed = createThreadCommentFeed(REMOTE_PIN, () => "conn-1");
    feed.take("sess-acct", comments);
    expect(await kept()).toEqual({ hit: true, comments });
    as("user-b");
    expect(await kept()).toEqual({ hit: false });
    feed.take("sess-acct", comments);
    expect(await kept()).toEqual({ hit: false });

    // An openBundle failure or empty reply after account turnover must not fall
    // back to a stale getEventHistory RPC or mark openBundle unsupported.
    let rejectBundle!: (err: unknown) => void;
    const getEventHistory = vi.fn(async () => HISTORY);
    const rejectingBundle = readBundle({
      api: {
        openBundle: vi.fn(() => new Promise((_, reject) => { rejectBundle = reject; })),
        getEventHistory,
      },
      sessionId: "sess-acct-reject",
    });
    as("user-c");
    rejectBundle(new Error("unknown action"));
    await expect(rejectingBundle).rejects.toThrow("unknown action");
    expect(getEventHistory).not.toHaveBeenCalled();

    let resolveNullBundle!: (val: null) => void;
    const nullBundle = readBundle({
      api: {
        openBundle: vi.fn(() => new Promise<null>((resolve) => { resolveNullBundle = resolve; })),
        getEventHistory,
      },
      sessionId: "sess-acct-null",
    });
    as("user-d");
    resolveNullBundle(null);
    expect(await nullBundle).toEqual({ sessionId: "sess-acct-null", events: [], truncated: false, unavailable: true });
    expect(getEventHistory).not.toHaveBeenCalled();
  });

  it("forgets a hidden chat's reads when its feed ends by the cap or the time limit, not when a pane takes it back", () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout });
    const forgotten: string[] = [];
    const retain = (id: string, ttlMs?: number) => retainChatSession(id, { ttlMs, onEvicted: () => forgotten.push(id) });
    configureChatSessionRetention({ subscribe: () => () => undefined, appendEvents: () => undefined });
    try {
      retain("taken-back");
      expect(adoptRetainedSession("taken-back")).toBe(true);
      expect(forgotten).toEqual([]);

      for (let i = 0; i <= MAX_RETAINED_CHAT_SESSIONS; i += 1) retain(`chat-${i}`);
      expect(forgotten).toEqual(["chat-0"]);

      releaseAllRetainedChatSessions();
      forgotten.length = 0;
      retain("timed-out", 1_000);
      vi.advanceTimersByTime(1_000);
      expect(forgotten).toEqual(["timed-out"]);
      expect(adoptRetainedSession("timed-out")).toBe(false);
    } finally {
      releaseAllRetainedChatSessions();
      configureChatSessionRetention(null);
      vi.useRealTimers();
    }
  });

  it("reuses a hidden chat's reads only while a live feed follows that copy of it", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout });
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    configureChatSessionRetention({ subscribe: () => () => undefined, appendEvents: () => undefined });
    const otherPin: OpenProjectBinding = { ...REMOTE_PIN, key: "remote:target-1:project-2" };
    const read = async (pin = REMOTE_PIN) => {
      const openBundle = async () => ({ history: HISTORY, summary: { sessionId: "sess-hid", title: "seen" } as AgentChatSessionSummary, threadComments: [] });
      await readBundle({ api: { openBundle, getEventHistory: vi.fn(async () => HISTORY) }, sessionId: "sess-hid", chatPin: pin, connectionMark: "conn-1" });
    };
    const kept = async (pin = REMOTE_PIN) => [
      (await consumePendingOpenBundleSummary("sess-hid", pin, { connectionMark: "conn-1" })).hit,
      (await consumePendingOpenBundleThreadComments("sess-hid", pin, { connectionMark: "conn-1" })).hit,
    ];
    const detach = vi.fn();
    const onEvent = vi.fn(() => detach);
    let api: { onEvent: () => () => void } | null = { onEvent };
    const hide = () => {
      const forget = () => invalidateRecentChatHistoryEvents(REMOTE_PIN.key, "sess-hid");
      return retainChatSession("sess-hid", {
        feedKey: REMOTE_PIN.key,
        onEvicted: forget,
        subscribe: (_listener, onGap) => subscribeWhenChatApiReady(() => api as never, (ready) => (ready as unknown as { onEvent: () => () => void }).onEvent(), onGap),
      });
    };
    try {
      // Followed the whole time, and taken back for the same copy.
      const followed = (pin = REMOTE_PIN) => isRetainedChatFollowed("sess-hid", pin.key);
      expect(followed()).toBe(false);
      await read();
      hide();
      expect([followed(), followed(otherPin)]).toEqual([true, false]);
      expect(await kept()).toEqual([true, true]);
      expect(adoptRetainedSession("sess-hid", REMOTE_PIN.key)).toBe(true);
      expect(await kept()).toEqual([true, true]);
      expect(detach).toHaveBeenCalledTimes(1);

      // Taken back by a pane on another copy: only the copy nobody follows now is forgotten.
      await read(otherPin);
      hide();
      adoptRetainedSession("sess-hid", otherPin.key);
      expect(await kept()).toEqual([false, false]);
      expect(await kept(otherPin)).toEqual([true, true]);

      // The feed throws as it starts.
      await read();
      onEvent.mockImplementationOnce(() => { throw new Error("no feed"); });
      expect(hide()).toBe(false);
      expect(await kept()).toEqual([false, false]);
      expect(adoptRetainedSession("sess-hid", REMOTE_PIN.key)).toBe(false);

      // No chat API yet: forgotten at once, and again when a retry attaches.
      await read();
      api = null;
      hide();
      expect(await kept()).toEqual([false, false]);
      await read();
      api = { onEvent };
      onEvent.mockClear();
      detach.mockClear();
      vi.advanceTimersByTime(100);
      expect(onEvent).toHaveBeenCalledTimes(1);
      expect(await kept()).toEqual([false, false]);
      // Attached, but not from the start: what was read before it can't be told apart.
      expect(followed()).toBe(false);
      adoptRetainedSession("sess-hid", REMOTE_PIN.key);
      expect(detach).toHaveBeenCalledTimes(1);

      // Taken back before the retry: it never attaches.
      api = null;
      hide();
      adoptRetainedSession("sess-hid", REMOTE_PIN.key);
      api = { onEvent };
      vi.advanceTimersByTime(60_000);
      expect(onEvent).toHaveBeenCalledTimes(1);
    } finally {
      releaseAllRetainedChatSessions();
      configureChatSessionRetention(null);
      vi.useRealTimers();
    }
  });

  it("keeps 48 KiB on initial web opens (bundle, fallback, personal) while preserving 128 KiB on Work and personal send/steer reconciliation", async () => {
    const [{ createAdeWebAdapter }, { createPersonalAgentChatApi }, { sendArrivedInEnvelopes }] = await Promise.all([
      import("../../webclient/adapter/index"),
      import("../personalChats/personalAgentChatApi"),
      import("./chatUnconfirmedSends"),
    ]);
    const OPEN_48_KIB = 48 * 1024;
    const RECONCILE_128_KIB = 128 * 1024;
    const deliveredText = "confirm-delivery-marker";
    const deliveredEnvelope = {
      sessionId: "sess-reconcile",
      sequence: 1,
      timestamp: "2026-12-29T00:00:01.000Z",
      event: { type: "user_message", text: deliveredText, clientSendId: "send-80k" },
    };
    const trailing80KiB = {
      sessionId: "sess-reconcile",
      sequence: 2,
      timestamp: "2026-12-29T00:00:02.000Z",
      event: { type: "assistant_text", text: "x".repeat(80 * 1024) },
    };
    const sliceByMaxBytes = (maxBytes: unknown) => {
      const budget = typeof maxBytes === "number" ? maxBytes : RECONCILE_128_KIB;
      const tailEvents = budget >= 82 * 1024 ? [deliveredEnvelope, trailing80KiB] : [trailing80KiB];
      return {
        sessionId: "sess-reconcile",
        events: tailEvents,
        truncated: tailEvents.length < 2,
        sessionFound: true,
        capturedAt: "2026-12-29T00:00:02.000Z",
      };
    };

    const calls: Array<{ action: string; args: Record<string, unknown> }> = [];
    const fakeSync = {
      getStatus: () => ({ state: "connected", readiness: "ready", envId: "target-1", hostDeviceId: "h1", activeProjectId: "project-1", selectedEnvId: "target-1" }),
      subscribe: () => () => {},
      getCommandDescriptors: () => [
        "chat.openBundle",
        "chat.getChatEventHistory",
        "personalChats.getEventHistory",
        "personalChats.streamEvents",
      ].map((action) => ({ action, scope: "project", policy: { viewerAllowed: true } })),
      sendCommand: vi.fn(async (action: string, args: Record<string, unknown>) => {
        calls.push({ action, args });
        if (action === "chat.openBundle") {
          if (args.sessionId === "sess-fallback") throw new Error("bundle failed");
          return { history: sliceByMaxBytes(args.maxBytes), summary: null, threadComments: [] };
        }
        if (action === "chat.getChatEventHistory" || action === "personalChats.getEventHistory") {
          return sliceByMaxBytes(args.maxBytes);
        }
        return null;
      }),
      disconnect: () => {},
      requestFile: async () => null,
      subscribeChat: () => () => {},
      subscribeTerminal: () => () => {},
      sendTerminalInput: () => {},
      sendTerminalResize: () => {},
      requestTerminalHistory: async () => ({ sessionId: "", data: "", startOffset: 0, endOffset: 0, atStart: true }),
      getProjectCatalog: async () => ({ projects: [] }),
      switchProject: async () => ({ ok: true }),
      onBrainStatus: () => () => {},
      onTablesChanged: () => () => {},
      onChatEvent: () => () => {},
      onProjectCatalog: () => () => {},
    };
    const adapter = createAdeWebAdapter(fakeSync as never);
    adapter.bindProject({ rootPath: "/repo", displayName: "Repo", baseRef: "main" }, "project-1");
    try {
      const workOpen = await readChatHistoryWithRemoteOpenBundle({
        api: adapter.ade.agentChat as never,
        chatPin: REMOTE_PIN,
        sessionId: "sess-reconcile",
        maxEvents: 512,
        maxBytes: OPEN_48_KIB,
        resumeFrom: null,
      });
      expect(calls.at(-1)).toMatchObject({ action: "chat.openBundle", args: { maxBytes: OPEN_48_KIB } });
      expect(workOpen.events).toHaveLength(1);

      await readChatHistoryWithRemoteOpenBundle({
        api: adapter.ade.agentChat as never,
        chatPin: REMOTE_PIN,
        sessionId: "sess-fallback",
        maxEvents: 512,
        maxBytes: OPEN_48_KIB,
        resumeFrom: null,
      });
      expect(calls.at(-1)).toMatchObject({ action: "chat.getChatEventHistory", args: { maxBytes: OPEN_48_KIB } });

      const workReconcile = await adapter.ade.agentChat.getEventHistory({ sessionId: "sess-reconcile", maxEvents: 200 }, REMOTE_PIN);
      expect(calls.at(-1)).toMatchObject({ action: "chat.getChatEventHistory", args: { maxBytes: RECONCILE_128_KIB } });
      expect(sendArrivedInEnvelopes([workReconcile.events], {
        clientSendId: "send-80k",
        texts: [deliveredText],
        submittedAt: "2026-12-29T00:00:00.000Z",
        alreadyThere: 0,
      })).toBe(true);
      await adapter.ade.agentChat.getEventHistory({ sessionId: "sess-reconcile", maxEvents: 40 }, REMOTE_PIN);
      expect(calls.at(-1)).toMatchObject({ action: "chat.getChatEventHistory", args: { maxBytes: RECONCILE_128_KIB } });

      const personalApi = createPersonalAgentChatApi(adapter.ade.personalChats as never);
      const personalOpen = await readChatHistoryWithRemoteOpenBundle({
        api: personalApi as never,
        chatPin: REMOTE_PIN,
        sessionId: "sess-reconcile",
        maxEvents: 512,
        maxBytes: OPEN_48_KIB,
        resumeFrom: null,
      });
      expect(calls.at(-1)).toMatchObject({ action: "personalChats.getEventHistory", args: { maxBytes: OPEN_48_KIB } });
      expect(personalOpen.events).toHaveLength(1);

      const personalReconcile = await personalApi.getEventHistory!({ sessionId: "sess-reconcile", maxEvents: 200 }, REMOTE_PIN);
      expect(calls.at(-1)).toMatchObject({ action: "personalChats.getEventHistory", args: { maxBytes: RECONCILE_128_KIB } });
      expect(sendArrivedInEnvelopes([personalReconcile.events], {
        clientSendId: "send-80k",
        texts: [deliveredText],
        submittedAt: "2026-12-29T00:00:00.000Z",
        alreadyThere: 0,
      })).toBe(true);
    } finally {
      adapter.dispose();
    }
  });

  it("preserves unresolved approval/question rows from opening snapshot when omitted from history read (held and non-held)", async () => {
    const { createAdeWebAdapter } = await import("../../webclient/adapter");
    const snapHandlers = new Map<string, (snapshot: Record<string, unknown>) => void>();
    let releaseBundle!: (val: unknown) => void;
    let deferBundle = false;
    let bundleReply: unknown = null;
    const fakeSync = {
      getStatus: () => ({ state: "connected", readiness: "ready", envId: "target-1", hostDeviceId: "h1", activeProjectId: "project-1", selectedEnvId: "target-1" }),
      subscribe: () => () => {},
      getCommandDescriptors: () => ["chat.openBundle", "chat.getChatEventHistory"].map((action) => ({ action, scope: "project", policy: { viewerAllowed: true } })),
      getSnapshot: () => ({}),
      getTable: () => new Map(),
      requestTableRefresh: async () => {},
      sendCommand: async (_action: string) => (deferBundle ? new Promise((r) => { releaseBundle = r; }) : bundleReply),
      subscribeChat: (sessionId: string, _opts: unknown, handlers: { snapshot?: (s: Record<string, unknown>) => void }) => {
        if (handlers.snapshot) snapHandlers.set(sessionId, handlers.snapshot);
        return () => { snapHandlers.delete(sessionId); };
      },
      hasChatSubscription: (sessionId: string) => snapHandlers.has(sessionId),
      subscribeTerminal: () => () => {},
      sendTerminalInput: () => {},
      sendTerminalResize: () => {},
      requestTerminalHistory: async () => ({ sessionId: "", data: "", startOffset: 0, endOffset: 0, atStart: true }),
      getProjectCatalog: async () => ({ projects: [] }),
      switchProject: async () => ({ ok: true }),
      onBrainStatus: () => () => {},
      onTablesChanged: () => () => {},
      onChatEvent: () => () => {},
      onProjectCatalog: () => () => {},
    };
    const adapter = createAdeWebAdapter(fakeSync as never);
    adapter.bindProject({ rootPath: "/repo", displayName: "Repo", baseRef: "main" }, "project-1");
    const received: Array<{ event?: { type?: string; itemId?: string } }> = [];
    adapter.ade.agentChat.onEvent((ev) => received.push(ev as never), REMOTE_PIN);
    const mkApp = (sid: string, seq: number, itemId: string, type: "approval_request" | "structured_question" = "approval_request") => ({
      sessionId: sid,
      sequence: seq,
      timestamp: "2026-12-29T00:00:00.000Z",
      event: { type, itemId, tool: "Bash", input: {} },
    });
    const mkRow = (sid: string, seq: number) => ({
      sessionId: sid,
      sequence: seq,
      timestamp: "2026-12-29T00:00:00.000Z",
      event: { type: "text", text: `r${seq}` },
    });
    try {
      // 1) Held snapshot path: snapshot arrives before openBundle settles.
      deferBundle = true;
      const pHeld = adapter.ade.agentChat.openBundle!({ sessionId: "app-held" } as never, REMOTE_PIN);
      snapHandlers.get("app-held")?.({
        sessionId: "app-held",
        capturedAt: "2026-12-29T00:00:01.000Z",
        truncated: false,
        resumed: false,
        events: [mkApp("app-held", 2, "missing-1"), mkApp("app-held", 3, "present-1"), mkRow("app-held", 10)],
        threadComments: [],
      });
      releaseBundle({
        history: { sessionId: "app-held", events: [mkApp("app-held", 3, "present-1"), mkRow("app-held", 10)], truncated: false },
        threadComments: [],
      });
      await pHeld;
      expect(received.map((e) => e.event?.itemId)).toEqual(["missing-1"]);

      // 2) Non-held snapshot path: openBundle settles before snapshot arrives.
      received.length = 0;
      deferBundle = false;
      bundleReply = {
        history: { sessionId: "app-late", events: [mkApp("app-late", 3, "present-2", "structured_question"), mkRow("app-late", 10)], truncated: false },
        threadComments: [],
      };
      await adapter.ade.agentChat.openBundle!({ sessionId: "app-late" } as never, REMOTE_PIN);
      snapHandlers.get("app-late")?.({
        sessionId: "app-late",
        capturedAt: "2026-12-29T00:00:01.000Z",
        truncated: false,
        resumed: false,
        events: [mkApp("app-late", 2, "missing-2", "structured_question"), mkApp("app-late", 3, "present-2", "structured_question"), mkRow("app-late", 10)],
        threadComments: [],
      });
      expect(received.map((e) => e.event?.itemId)).toEqual(["missing-2"]);
    } finally {
      adapter.dispose();
    }
  });
});
