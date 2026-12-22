import type {
  AgentChatEventEnvelope,
  createAgentChatService,
} from "./agentChatService.testHarness";
import {
  claudeSdkCreateSessionCompat,
  claudeSdkSession,
  createDynamicPiModelDescriptor,
  createMockSessionService,
  createService,
  createTurnUsageLedger,
  createTurnUsageLedgerStore,
  fs,
  getDefaultModelDescriptor,
  installClaudeResponseFixture,
  loadExternalSessionEvents,
  makeDefaultClaudeSession,
  mapPermissionToCodex,
  mockState,
  os,
  path,
  parseAgentChatTranscript,
  readPersistedChatState,
  replaceDynamicPiModelDescriptors,
  tmpHomeRoot,
  tmpRoot,
  waitFor,
  waitForEvent,
} from "./agentChatService.testHarness";
import { getMachineProviderInstanceStore } from "../../../../../ade-cli/src/services/providerInstances/providerInstanceStore";
import { resolveMachineAdeDir } from "../../../../../ade-cli/src/services/projects/machineLayout";
import { createAccountSettingsStore } from "../../../../../ade-cli/src/services/account/accountSettingsStore";
import { openFreshKvDb } from "../../../test/freshKvDb";
import { parseAgentChatCreateFields } from "./chatLaunchArgs";
import { loadNodeSqlite } from "../projects/readOnlySqlite";
import { readT3Source } from "../onboarding/t3Source";
import { createSessionService } from "../sessions/sessionService";
import { createPrChatLinkStore } from "../prs/prChatLinkStore";
import type { HarnessPreset } from "../../../shared/harnessPresets";
import {
} from "../../../shared/modelRegistry";
import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllEnvs();
});

/**
 * The harness mocks `node:readline` for the Codex app-server; code under test
 * that reads a file line by line gets a real reader for its next call.
 */
async function useRealLineReaderOnce(): Promise<void> {
  const readline = await import("node:readline");
  const createLineReader = (options: { input: AsyncIterable<string | Buffer> }) => ({
    on: vi.fn(),
    close: vi.fn(),
    [Symbol.asyncIterator]: () => (async function* () {
      const chunks: string[] = [];
      for await (const chunk of options.input) chunks.push(String(chunk));
      for (const line of chunks.join("").split(/\r?\n/u)) yield line;
    })(),
  });
  vi.mocked(readline.createInterface).mockImplementationOnce(createLineReader as any);
  vi.mocked((readline as any).default.createInterface).mockImplementationOnce(createLineReader as any);
}

/**
 * Two Claude Code presets on this machine's account settings: one on a Claude
 * model through a stored key, and one on a model ADE files under another
 * provider (DeepSeek), which no Claude thread can be resumed on.
 */
function saveClaudePresets(): { savedPreset: HarnessPreset; foreignModelPreset: HarnessPreset } {
  const adeHome = path.join(tmpHomeRoot, ".ade");
  fs.mkdirSync(adeHome, { recursive: true });
  const savedPreset: HarnessPreset = {
    id: "hp_create_preset",
    name: "Opus on work",
    harness: "claude",
    source: { kind: "key", provider: "anthropic", credentialId: "work", label: "Work key" },
    model: "claude-opus-4-5",
    subagentModel: "inherit",
    agentOverrides: {},
    agentEfforts: {},
    accentColor: "#7c5ce0",
    logo: { kind: "ade" },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  const foreignModelPreset: HarnessPreset = { ...savedPreset, id: "hp_create_foreign", model: "deepseek-v4.1-flash" };
  createAccountSettingsStore({ adeDir: adeHome, relay: null, getAccountUserId: () => "user_create_preset" })
    .set("all", "harnessPresets", [savedPreset, foreignModelPreset]);
  return { savedPreset, foreignModelPreset };
}

describe("createAgentChatService", () => {
  it("recovers a T3 copy once and sends history only through a separate user-requested fork", async () => {
    const actual = await vi.importActual<typeof import("../../../shared/chatTranscript")>("../../../shared/chatTranscript");
    vi.mocked(parseAgentChatTranscript).mockImplementation(actual.parseAgentChatTranscript);
    const db = await openFreshKvDb(path.join(tmpRoot, "target.db"), { debug() {}, info() {}, warn() {}, error() {} });
    const { DatabaseSync } = loadNodeSqlite();
    const source = new DatabaseSync(path.join(tmpRoot, "statev2.sqlite"));
    const now = "2026-03-01T00:00:00.000Z";
    let service: ReturnType<typeof createAgentChatService> | undefined;
    try {
      fs.mkdirSync(path.join(tmpRoot, ".git"), { recursive: true });
      source.exec(`
        pragma journal_mode=wal;
        create table projection_projects(project_id, workspace_root, deleted_at);
        create table orchestration_v2_projection_threads(thread_id, project_id, title, created_at, updated_at, deleted_at, archived_at, payload_json);
        create table orchestration_v2_projection_runs(run_id, status, payload_json);
        create table orchestration_v2_projection_messages(thread_id, message_id, role, created_at, streaming, payload_json, run_id);
        insert into orchestration_v2_projection_threads values
          ('../unsafe','proj','Release','${now}','${now}',null,null,'{"historyOrigin":"v1_import","modelSelection":{"instanceId":"claudeAgent","model":"claude-fable-5-2","options":[{"id":"effort","value":"high"},{"id":"permissionMode","value":"excluded"}]},"settledAt":"${now}"}'),
          ('hidden','proj','Hidden','${now}','${now}',null,'${now}','{}');
        insert into orchestration_v2_projection_messages values
          ('../unsafe','1','user','${now}',0,'{"text":"Question","attachments":["excluded"]}',null),
          ('../unsafe','2','assistant','${now}',0,'{"text":"Answer"}',null),
          ('../unsafe','3','tool','${now}',0,'{"text":"excluded"}',null);
      `);
      source.prepare("insert into projection_projects values ('proj',?,null)").run(tmpRoot);
      const plan = readT3Source({ mode: "preview", knownRoots: [] }, tmpRoot);
      if (!("projects" in plan)) throw new Error("Expected a preview");
      const { tickets, root } = plan.projects[0];
      expect(tickets).toHaveLength(1);
      const page = readT3Source({ mode: "page", tickets, root, source: plan.source }, tmpRoot);
      if (!("histories" in page)) throw new Error("Expected a page");
      expect(JSON.stringify(page)).not.toContain("excluded");
      db.run("insert into projects(id, root_path, display_name, default_base_ref, created_at, last_opened_at) values ('proj', ?, 'Test', 'main', ?, ?)", [tmpRoot, now, now]);
      db.run("insert into lanes(id, project_id, name, base_ref, branch_ref, worktree_path, status, created_at) values ('lane-1', 'proj', 'lane', 'main', 'main', ?, 'active', ?)", [tmpRoot, now]);
      const sessions = createSessionService({ db });
      service = createService({ sessionService: sessions }).service;
      db.run("create trigger fail_import before insert on terminal_sessions begin select raise(abort, 'interrupted'); end");
      const interrupted = expect.stringContaining("interrupted");
      expect(await service.importT3History(page.histories)).toEqual({ copied: 0, existing: 0, skipped: 0, failed: interrupted });
      expect(sessions.list()).toHaveLength(0);
      db.run("drop trigger fail_import");
      // The stopped copy is rewritten when T3 has added messages since, and a
      // batch that fails later still reports the chats it already saved.
      const [first] = page.histories;
      const blocked = "t3-" + "b".repeat(64);
      db.run(`create trigger fail_import before insert on terminal_sessions when new.id='${blocked}' begin select raise(abort, 'interrupted'); end`);
      expect(await service.importT3History([
        { ...first, messages: [...first.messages, { role: "assistant", text: "```scene\nrun()\n```", at: now }] },
        { ...first, id: blocked },
      ])).toEqual({ copied: 1, existing: 0, skipped: 0, failed: interrupted });
      db.run("drop trigger fail_import");
      expect(await service.importT3History(page.histories)).toEqual({ copied: 0, existing: 1, skipped: 0 });
      const [row] = sessions.list();
      expect(row).toMatchObject({ startedAt: now, settledAt: now, toolType: "t3-chat", resumeCommand: null, status: "completed" });
      const history = await service.getChatEventHistoryPage(row.id, { beforeOffset: 0, afterOffset: 0 });
      expect(history.events.map(event => event.event.type)).toEqual(["user_message", "text", "text"]);
      expect(history.events[2].event).toMatchObject({ text: "```text\nrun()\n```" });
      await expect(service.sendMessage({ sessionId: row.id, text: "hello" })).rejects.toThrow("copy from T3 Code");
      await expect(service.handoffSession({ sourceSessionId: row.id, targetModelId: "openai/gpt-5.4", mode: "fork" })).rejects.toThrow("read-only");
      expect(history.events[0].provenance?.t3Model).toEqual({ provider: "claude", model: "claude-fable-5-2", effort: "high" });
      const send = vi.fn().mockResolvedValue(undefined);
      vi.mocked(claudeSdkCreateSessionCompat).mockReturnValue({ ...makeDefaultClaudeSession(), send } as any);
      const fork = { sourceId: row.id, requestId: crypto.randomUUID(), modelId: "anthropic/claude-fable-5-2", effort: "high" };
      await expect(service.forkT3History({ ...fork, modelId: "custom/invalid" })).rejects.toThrow("available model");
      await expect(service.forkT3History({ ...fork, effort: "ultracode" })).rejects.toThrow("reasoning effort");
      const result = await service.forkT3History(fork);
      if (result.kind !== "ready") throw new Error("Expected replay to fit");
      const { id } = result.session;
      expect(result.session).toMatchObject({ modelId: fork.modelId, provider: "claude", reasoningEffort: "high", permissionMode: "default" });
      expect(readPersistedChatState(id).pendingTranscriptReplay).toContain("Answer");
      expect(send).not.toHaveBeenCalled();
      // A retry whose first answer got lost finds the same chat, whole again
      // when the app stopped before every turn was written.
      expect(await service.forkT3History(fork)).toMatchObject({ kind: "ready", session: { id } });
      const written = path.join(tmpRoot, ".ade", "transcripts", "chat", `${id}.jsonl`);
      const lines = fs.readFileSync(written, "utf8").split("\n");
      fs.writeFileSync(written, lines[0] + "\n");
      expect(await service.forkT3History(fork)).toMatchObject({ kind: "ready", session: { id } });
      expect(fs.readFileSync(written, "utf8").match(/t3-history:/g)?.length).toBe(lines.join("").match(/t3-history:/g)?.length);
      expect(readPersistedChatState(id).pendingTranscriptReplay).toContain("Answer");
      expect(send).not.toHaveBeenCalled();
      await service.sendMessage({ sessionId: id, text: "A follow up" }, { awaitDispatch: true });
      const sent = JSON.stringify(send.mock.calls);
      expect(sent).toContain("Question");
      expect(sent).toContain("Answer");
      expect(sent).toContain("A follow up");
      expect(sent).not.toContain("excluded");
      // Once a person wrote in it, a late retry only finds the chat again.
      expect(await service.forkT3History(fork)).toMatchObject({ kind: "ready", session: { id } });
      const kept = fs.readFileSync(written, "utf8");
      expect(kept).toContain("A follow up");
      expect(kept.match(/t3-history:/g)?.length).toBe(lines.join("").match(/t3-history:/g)?.length);
      expect(sessions.get(row.id)).toMatchObject({ startedAt: now, settledAt: now, toolType: "t3-chat", status: "completed" });
      const longId = "t3-" + "e".repeat(64);
      await service.importT3History([{ ...page.histories[0], id: longId, model: undefined, messages: [
        { role: "user", text: "Private opening question", at: now },
        { role: "assistant", text: "x".repeat(1_010_000), at: now },
        { role: "user", text: "Recent question", at: now },
        { role: "assistant", text: "Recent reply", at: now },
      ] }]);
      const shorter = { ...fork, sourceId: longId, modelId: "openai/gpt-6.3-astra" };
      await expect(service.forkT3History(shorter)).resolves.toEqual({ kind: "shortened", kept: 1, total: 2 });
      expect(sessions.list()).toHaveLength(3);
      const confirmed = await service.forkT3History({ ...shorter, acceptedTurnCount: 1 });
      if (confirmed.kind !== "ready") throw new Error("Expected shortened replay");
      const replay = readPersistedChatState(confirmed.session.id).pendingTranscriptReplay;
      expect(replay).toContain("Recent question");
      expect(replay).not.toContain("Private opening");
      // A copy is filed and removed like any chat, and can then be brought in again.
      await service.archiveSession({ sessionId: longId });
      expect(sessions.get(longId)?.archivedAt).toBeTruthy();
      await service.unarchiveSession({ sessionId: longId });
      expect(sessions.get(longId)?.archivedAt).toBeNull();
      await expect(service.deleteSession({ sessionId: row.id })).resolves.toEqual({ recoverable: false });
      expect(sessions.get(row.id)).toBeNull();
      expect(await service.importT3History(page.histories)).toEqual({ copied: 1, existing: 0, skipped: 0 });
      source.exec("update orchestration_v2_projection_threads set deleted_at='removed'");
      expect(readT3Source({ mode: "page", tickets, root, source: plan.source }, tmpRoot)).toEqual({ processed: 1, histories: [] });
    } finally {
      service?.forceDisposeAll();
      source.close();
      db.close();
    }
  });

  it("gives a PR origin to the first ordinary persisted chat and cleans up failed claims", async () => {
    const db = await openFreshKvDb(path.join(tmpRoot, "origin.db"), { debug() {}, info() {}, warn() {}, error() {} } as any);
    const now = new Date().toISOString();
    let service: ReturnType<typeof createAgentChatService> | undefined;
    try {
      db.run("insert into projects(id, root_path, display_name, default_base_ref, created_at, last_opened_at) values ('proj', ?, 'ADE', 'main', ?, ?)", [tmpRoot, now, now]);
      db.run("insert into lanes(id, project_id, name, base_ref, branch_ref, worktree_path, status, created_at) values ('lane-1', 'proj', 'lane', 'main', 'lane', ?, 'active', ?)", [tmpRoot, now]);
      db.run("insert into pull_requests(id, project_id, lane_id, repo_owner, repo_name, github_pr_number, github_url, state, base_branch, head_branch, created_at, updated_at) values ('pr', 'proj', 'lane-1', 'acme', 'ade', 1, 'https://github.com/acme/ade/pull/1', 'open', 'main', 'lane', ?, ?)", [now, now]);
      const sessions = createSessionService({ db });
      const store = createPrChatLinkStore({ db, projectId: "proj", logger: { debug() {}, info() {}, warn() {}, error() {} } as any, knownStackNumberForPr: () => null });
      expect(store.rememberLanePrChatOrigin({ laneId: "lane-1", prId: "pr" })).toBe(true);
      service = createService({ sessionService: sessions, prService: store }).service;
      await service.ensureIdentitySession({ identityKey: "cto", laneId: "lane-1" });
      expect(store.chatSessionIdsByPrId(["pr"]).get("pr")).toBeUndefined();
      db.run("create trigger fail_chat_claim before insert on pull_request_chat_sessions begin select raise(abort, 'injected claim failure'); end");
      await expect(service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.4" })).rejects.toThrow("Could not save the PR link");
      expect(sessions.list({ laneId: "lane-1", limit: null })).toHaveLength(1);
      db.run("drop trigger fail_chat_claim");
      const chat = await service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.4" });
      await service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.4" });
      expect(store.chatSessionIdsByPrId(["pr"]).get("pr")).toEqual([chat.id]);
    } finally {
      service?.forceDisposeAll();
      db.close();
    }
  });

  it("gives a PR to the chats above the one that opened it, and to no others", async () => {
    const db = await openFreshKvDb(path.join(tmpRoot, "spawn-family.db"), { debug() {}, info() {}, warn() {}, error() {} } as any);
    const now = new Date().toISOString();
    let service: ReturnType<typeof createAgentChatService> | undefined;
    try {
      db.run("insert into projects(id, root_path, display_name, default_base_ref, created_at, last_opened_at) values ('proj', ?, 'ADE', 'main', ?, ?)", [tmpRoot, now, now]);
      db.run("insert into lanes(id, project_id, name, base_ref, branch_ref, worktree_path, status, created_at) values ('lane-1', 'proj', 'lane', 'main', 'lane', ?, 'active', ?)", [tmpRoot, now]);
      const chatService = createService({ sessionService: createSessionService({ db }) }).service;
      service = chatService;
      const createChat = (parentId?: string) => chatService.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.4",
        ...(parentId ? { orchestrationParentSessionId: parentId, spawnKind: "subagent" as const } : {}),
      });
      const root = await createChat();
      const middle = await createChat(root.id);
      await createChat(root.id);
      const leaf = await createChat(middle.id);
      const unrelated = await createChat();

      // A PR the middle chat opens belongs to the chats supervising it, and
      // to nobody else: not the chat beside it, not the one below it, and
      // not itself. Walking the whole tree instead gave every chat in it
      // every PR any of them opened, across every lane they sat on.
      expect(chatService.getChatAncestorSessionIds(middle.id)).toEqual([root.id]);
      // The full chain, nearest first, for a chat two levels down.
      expect(chatService.getChatAncestorSessionIds(leaf.id)).toEqual([middle.id, root.id]);
      // The chat that started the tree answers to nobody.
      expect(chatService.getChatAncestorSessionIds(root.id)).toEqual([]);
      expect(chatService.getChatAncestorSessionIds(middle.id)).not.toContain(unrelated.id);
    } finally {
      service?.forceDisposeAll();
      db.close();
    }
  });

  describe("disk pressure enforcement", () => {
    it("fails an exhausted send without starting a provider turn", async () => {
      const events: AgentChatEventEnvelope[] = [];
      const { service } = createService({
        diskPressureMonitor: {
          canPerform: vi.fn(() => ({
            allowed: false,
            state: "exhausted",
            code: "disk_full",
            message: "Your computer is almost out of storage. ADE paused new agent work to protect your chats and projects. Free up space, then resume.",
          })),
        },
        onEvent: (event: AgentChatEventEnvelope) => events.push(event),
      });
      const session = await service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.4" });
      mockState.codexRequestPayloads = [];

      await service.sendMessage({ sessionId: session.id, text: "Start new work." });

      expect(mockState.codexRequestPayloads.some((payload) => payload.method === "thread/start" || payload.method === "turn/start")).toBe(false);
      expect(events.find((entry) => entry.event.type === "error")?.event).toMatchObject({
        message: expect.stringContaining("almost out of storage"),
        errorInfo: { code: "disk_full" },
      });
      expect(events.some((entry) => entry.event.type === "status" && entry.event.turnStatus === "failed")).toBe(true);
      expect(events.some((entry) => entry.event.type === "done" && entry.event.status === "failed")).toBe(true);
      // One state for the refused turn: the person's message, then one error
      // that says why. No error notice beside it.
      const error = events.find((entry) => entry.event.type === "error")?.event;
      expect(error).toMatchObject({ errorInfo: { presentation: { title: "Not enough storage" } } });
      expect(events.find((entry) => entry.event.type === "user_message")?.event).toMatchObject({
        text: "Start new work.",
        turnId: (error as { turnId?: string } | undefined)?.turnId,
      });
      expect(events.filter((entry) => entry.event.type === "system_notice")).toHaveLength(0);
      service.forceDisposeAll();
    });

    it("blocks an exhausted send that would route to a steer on an active chat", async () => {
      const events: AgentChatEventEnvelope[] = [];
      const canPerform = vi.fn(() => ({
        allowed: false,
        state: "exhausted" as const,
        code: "disk_full" as const,
        message: "Your computer is almost out of storage. ADE paused new agent work to protect your chats and projects. Free up space, then resume.",
      }));
      const { service } = createService({
        diskPressureMonitor: { canPerform },
        onEvent: (event: AgentChatEventEnvelope) => events.push(event),
      });
      const session = await service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.4" });
      // Make the session look active so routeActiveToSteer would otherwise
      // convert the send into a steer() that bypasses the disk gate.
      void service.runSessionTurn({ sessionId: session.id, text: "Kick off a long turn." }).catch(() => undefined);
      await vi.waitFor(() => expect(mockState.codexRequestPayloads.some((p) => p.method === "turn/start")).toBe(true));
      mockState.codexRequestPayloads = [];

      const result = await service.sendMessage(
        { sessionId: session.id, text: "Squeeze in more." },
        { routeActiveToSteer: true },
      );

      // The gate ran before routing, so no steer was issued and no new
      // provider work started.
      expect(result).toBeUndefined();
      expect(mockState.codexRequestPayloads.some((p) => p.method === "turn/start" || p.method === "turn/steer")).toBe(false);
      expect(events.some((entry) => entry.event.type === "error"
        && typeof entry.event.errorInfo === "object"
        && entry.event.errorInfo?.code === "disk_full")).toBe(true);
      service.forceDisposeAll();
    });

    // An ADE Cloud computer the server deletes next: a turn started now is lost with it.
    it.each([
      ["warning monitor", { canPerform: vi.fn(() => ({ allowed: true, state: "warning" })) }],
      ["absent monitor", undefined],
    ])("lets a send proceed with an %s", async (_label, diskPressureMonitor) => {
      const { service } = createService({ diskPressureMonitor });
      const session = await service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.4" });
      mockState.codexRequestPayloads = [];

      await service.sendMessage({ sessionId: session.id, text: "Proceed normally." });
      await vi.waitFor(() => {
        expect(mockState.codexRequestPayloads.some((payload) => payload.method === "turn/start")).toBe(true);
      });
      service.forceDisposeAll();
    });

    const exhaustedDiskMonitor = {
      canPerform: vi.fn(() => ({
        allowed: false as const,
        state: "exhausted" as const,
        code: "disk_full" as const,
        message: "Your computer is almost out of storage. ADE paused new agent work to protect your chats and projects. Free up space, then resume.",
      })),
    };

    async function createPendingComment(service: ReturnType<typeof createService>["service"], sessionId: string) {
      return service.createThreadComment({
        sessionId,
        messageKey: "message:1",
        messageExcerpt: "an earlier reply",
        anchor: { kind: "text", quote: "the quoted part", prefix: "", suffix: "" },
        body: "my note",
      });
    }

    it("keeps pending comments when the send is a provider slash command", async () => {
      const { service } = createService();
      const session = await service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.4" });
      await createPendingComment(service, session.id);
      mockState.codexRequestPayloads = [];

      // The provider must still see the leading `/`, so the comments ride the
      // user's next real send instead of this command.
      await service.sendMessage({ sessionId: session.id, text: "/compact", includeThreadComments: true }).catch(() => undefined);

      expect(service.listThreadComments({ sessionId: session.id })).toHaveLength(1);
      service.forceDisposeAll();
    });

    it("keeps pending comments when the disk gate refuses a send that has text", async () => {
      const events: AgentChatEventEnvelope[] = [];
      const { service } = createService({
        diskPressureMonitor: exhaustedDiskMonitor,
        onEvent: (event: AgentChatEventEnvelope) => events.push(event),
      });
      const session = await service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.4" });
      await createPendingComment(service, session.id);
      mockState.codexRequestPayloads = [];

      await service.sendMessage({ sessionId: session.id, text: "Keep going.", includeThreadComments: true });

      // The send's own disk gate reports the refusal; the comments are not spent.
      expect(service.listThreadComments({ sessionId: session.id })).toHaveLength(1);
      expect(events.some((entry) =>
        entry.event.type === "error"
        && typeof entry.event.errorInfo === "object"
        && entry.event.errorInfo?.code === "disk_full")).toBe(true);
      service.forceDisposeAll();
    });

    it("throws rather than silently dropping a comments-only send under disk pressure", async () => {
      const { service } = createService({ diskPressureMonitor: exhaustedDiskMonitor });
      const session = await service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.4" });
      await createPendingComment(service, session.id);
      mockState.codexRequestPayloads = [];

      await expect(service.sendMessage({
        sessionId: session.id,
        text: "",
        includeThreadComments: true,
      })).rejects.toThrow(/almost out of storage/i);

      expect(service.listThreadComments({ sessionId: session.id })).toHaveLength(1);
      service.forceDisposeAll();
    });
  });

  it("reports a persisted terminal turn through the content-free settlement hook", async () => {
    installClaudeResponseFixture({
      sdkSessionId: "sdk-turn-settled",
      responseText: "Finished successfully.",
    });
    const onTurnSettled = vi.fn();
    const { service } = createService({ onTurnSettled });
    const session = await service.createSession({
      laneId: "lane-1",
      provider: "claude",
      model: "sonnet",
      surface: "work",
    });

    await service.runSessionTurn({
      sessionId: session.id,
      text: "Complete the task.",
    });

    expect(onTurnSettled).toHaveBeenCalledTimes(1);
    const settled = onTurnSettled.mock.calls[0]?.[0];
    // Identity, outcome, model and counts only: never prompt, reply or tool text.
    expect(settled).toEqual({
      sessionId: session.id,
      turnId: expect.any(String),
      status: "completed",
      provider: "claude",
      sessionSurface: "work",
      model: expect.any(String),
      usage: expect.objectContaining({ inputTokens: expect.any(Number), outputTokens: expect.any(Number) }),
      costUsd: null,
      durationMs: expect.any(Number),
      errorCategory: null,
      errorKind: null,
      errorBusyReason: null,
      trigger: "user",
    });
    expect(Object.keys(settled).sort()).toEqual([
      "costUsd",
      "durationMs",
      "errorBusyReason",
      "errorCategory",
      "errorKind",
      "model",
      "provider",
      "sessionId",
      "sessionSurface",
      "status",
      "trigger",
      "turnId",
      "usage",
    ]);
    service.forceDisposeAll();
  });

  it("writes each settled turn to the usage ledger once, with the events it saw", async () => {
    installClaudeResponseFixture({
      sdkSessionId: "sdk-turn-ledger",
      responseText: "Finished successfully.",
    });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-chat-turn-ledger-"));
    try {
      const store = createTurnUsageLedgerStore({ dir });
      const ledger = createTurnUsageLedger({ store });
      const observe = vi.spyOn(ledger, "observe");
      const { service } = createService({ turnUsageLedger: ledger });
      const session = await service.createSession({
        laneId: "lane-1",
        provider: "claude",
        model: "sonnet",
        surface: "work",
      });

      await service.runSessionTurn({ sessionId: session.id, text: "Complete the task." });

      expect(observe).toHaveBeenCalled();
      await useRealLineReaderOnce();
      const rows = await store.readTurns();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        sessionId: session.id,
        provider: "claude",
        status: "completed",
        laneId: "lane-1",
        surface: "work",
      });
      expect(rows[0]?.key).toBe(`${session.id}:${rows[0]?.turnId}`);
      expect(rows[0]?.startedAt).toBeTruthy();
      service.forceDisposeAll();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // --------------------------------------------------------------------------
  // computer-use directive cadence
  // --------------------------------------------------------------------------

  // --------------------------------------------------------------------------
  // lane Apple device hint (`<ade-lane-tools>`) cadence
  // --------------------------------------------------------------------------

  // --------------------------------------------------------------------------
  // createSession
  // --------------------------------------------------------------------------

  describe("createSession", () => {

    it("persists Copilot chats with Copilot identity and repairs legacy Codex rows", async () => {
      const { service, sessionService } = createService();
      const session = await service.createSession({
        laneId: "lane-1",
        provider: "copilot",
        model: "gpt-5.4",
        modelId: "github-copilot/gpt-5.4",
      });

      expect(sessionService.create).toHaveBeenCalledWith(expect.objectContaining({
        toolType: "copilot-chat",
        resumeCommand: `chat:copilot:${session.id}`,
      }));

      sessionService.updateMeta({
        sessionId: session.id,
        toolType: "codex-chat",
        resumeCommand: "chat:codex",
      });
      await service.getSessionSummary(session.id);

      expect(sessionService.get(session.id)).toEqual(expect.objectContaining({
        toolType: "copilot-chat",
        resumeCommand: `chat:copilot:${session.id}`,
      }));
    });

    it("imports a same-cwd Claude external chat with persisted resume identity and visible history", async () => {
      const externalSessionId = "11111111-2222-3333-4444-555555555555";
      const claudeConfigRoot = process.env.CLAUDE_CONFIG_DIR?.trim() || path.join(tmpHomeRoot, ".claude");
      const claudeProjectDir = path.join(
        claudeConfigRoot,
        "projects",
        tmpRoot.replace(/[^A-Za-z0-9]/g, "-"),
      );
      fs.mkdirSync(claudeProjectDir, { recursive: true });
      fs.writeFileSync(
        path.join(claudeProjectDir, `${externalSessionId}.jsonl`),
        [
          JSON.stringify({
            type: "user",
            uuid: "user-1",
            timestamp: "2026-07-06T10:00:00.000Z",
            cwd: tmpRoot,
            sessionId: externalSessionId,
            message: { role: "user", content: [{ type: "text", text: "Please inspect the failing test." }] },
          }),
          JSON.stringify({
            type: "assistant",
            uuid: "assistant-1",
            timestamp: "2026-07-06T10:00:02.000Z",
            cwd: tmpRoot,
            sessionId: externalSessionId,
            message: {
              role: "assistant",
              content: [
                { type: "text", text: "I will check the focused test output." },
                { type: "tool_use", id: "toolu_01", name: "Bash", input: { command: "npm test" } },
              ],
            },
          }),
        ].join("\n"),
        "utf8",
      );

      const { service, sessionService } = createService();
      const result = await service.importExternalChatSession({
        provider: "claude",
        externalSessionId,
        laneId: "lane-1",
        cwd: tmpRoot,
        fork: false,
      });

      const persisted = readPersistedChatState(result.chatSessionId);
      expect(result.chatSummary).toMatchObject({
        sessionId: result.chatSessionId,
        laneId: "lane-1",
        provider: "claude",
        title: "Please inspect the failing test",
      });
      expect(persisted.sdkSessionId).toBe(externalSessionId);
      expect(persisted.claudeBackgroundResumeSessionId).toBe(externalSessionId);
      expect(persisted.importedFrom).toMatchObject({
        provider: "claude",
        sessionId: externalSessionId,
        mode: "continue",
      });
      expect(typeof persisted.importedFrom.importedAt).toBe("number");
      expect(sessionService.getClaudeSessionPointerByChatSessionId(result.chatSessionId)).toMatchObject({
        sessionId: externalSessionId,
        laneId: "lane-1",
        chatSessionId: result.chatSessionId,
      });
      expect(sessionService.get(result.chatSessionId)?.title).toBe("Please inspect the failing test");

      const history = await service.getChatEventHistory(result.chatSessionId, { maxEvents: 10 });
      // The turn did tool work, so it is closed with a `done` event: finished
      // tool calls show only in a turn's done summary.
      expect(history.events.map((envelope) => envelope.event.type)).toEqual([
        "system_notice",
        "user_message",
        "text",
        "tool_call",
        "done",
      ]);
      expect(history.events[0]!.event).toMatchObject({ type: "system_notice", message: "Imported from Claude (session 11111111)" });
      expect(history.events[1]!.event).toMatchObject({ type: "user_message", text: "Please inspect the failing test." });
      expect(history.events[2]!.event).toMatchObject({ type: "text", text: "I will check the focused test output." });
      await expect(service.getSessionSummary(result.chatSessionId)).resolves.toMatchObject({
        importedFrom: {
          provider: "claude",
          sessionId: externalSessionId,
        },
      });
    });

    it("puts an imported Claude conversation in the account the new chat runs on", async () => {
      const externalSessionId = "22222222-3333-4444-5555-666666666666";
      const slug = tmpRoot.replace(/[^A-Za-z0-9]/g, "-");
      const defaultHome = process.env.CLAUDE_CONFIG_DIR?.trim() || path.join(tmpHomeRoot, ".claude");
      const sourcePath = path.join(defaultHome, "projects", slug, `${externalSessionId}.jsonl`);
      const transcript = [
        JSON.stringify({
          type: "user",
          uuid: "user-1",
          timestamp: "2026-07-06T10:00:00.000Z",
          cwd: tmpRoot,
          sessionId: externalSessionId,
          message: { role: "user", content: [{ type: "text", text: "Remember the plan we agreed on." }] },
        }),
        JSON.stringify({
          type: "assistant",
          uuid: "assistant-1",
          timestamp: "2026-07-06T10:00:02.000Z",
          cwd: tmpRoot,
          sessionId: externalSessionId,
          message: { role: "assistant", content: [{ type: "text", text: "Noted: ship the Windows parity work first." }] },
        }),
      ].join("\n");
      fs.mkdirSync(path.dirname(sourcePath), { recursive: true });
      fs.writeFileSync(sourcePath, transcript, "utf8");
      // The same id, newer, in another project folder (a session moved with
      // `/cd`): the import must carry the transcript it chose, not the newest.
      const elsewhere = path.join(defaultHome, "projects", "-somewhere-else", `${externalSessionId}.jsonl`);
      fs.mkdirSync(path.dirname(elsewhere), { recursive: true });
      fs.writeFileSync(elsewhere, "{}\n", "utf8");
      fs.utimesSync(elsewhere, new Date(Date.now() + 60_000), new Date(Date.now() + 60_000));
      // A second Claude login that new chats start on. Written as the registry
      // file rather than through `create()`, which also locks the folder down.
      const workHome = path.join(tmpHomeRoot, "provider-homes", "claude", "work");
      fs.mkdirSync(workHome, { recursive: true });
      fs.mkdirSync(resolveMachineAdeDir(), { recursive: true });
      fs.writeFileSync(path.join(resolveMachineAdeDir(), "provider-instances.json"), JSON.stringify({
        version: 1,
        instances: [{ id: "work", provider: "claude", label: "Work", configHome: workHome, createdAt: "2026-07-06T09:00:00.000Z" }],
        defaults: { claude: "work" },
        settings: {},
        presetBindings: [],
      }), "utf8");

      const { service } = createService();
      const result = await service.importExternalChatSession({
        provider: "claude",
        externalSessionId,
        laneId: "lane-1",
        cwd: tmpRoot,
        fork: false,
      });

      expect((await service.getSessionSummary(result.chatSessionId))?.instanceId).toBe("work");
      expect(readPersistedChatState(result.chatSessionId).claudeBackgroundResumeSessionId).toBe(externalSessionId);
      // The Work login resumes from its own home, so the conversation has to be there.
      const resumedPath = path.join(workHome, "projects", slug, `${externalSessionId}.jsonl`);
      expect(fs.readFileSync(resumedPath, "utf8")).toBe(transcript);
      expect(fs.existsSync(sourcePath)).toBe(true);
    });

    it("forks a same-cwd Claude chat import into a new SDK session id", async () => {
      const externalSessionId = "12121212-3434-4343-8343-565656565656";
      const previousClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
      const claudeConfigRoot = path.join(tmpHomeRoot, ".claude");
      process.env.CLAUDE_CONFIG_DIR = claudeConfigRoot;
      try {
        const sourcePath = path.join(
          claudeConfigRoot,
          "projects",
          tmpRoot.replace(/[^A-Za-z0-9]/g, "-"),
          `${externalSessionId}.jsonl`,
        );
        fs.mkdirSync(path.dirname(sourcePath), { recursive: true });
        fs.writeFileSync(
          sourcePath,
          [
            JSON.stringify({
              type: "user",
              uuid: "user-1",
              timestamp: "2026-07-06T10:00:00.000Z",
              cwd: tmpRoot,
              sessionId: externalSessionId,
              message: { role: "user", content: [{ type: "text", text: "Fork this without mutating the source." }] },
            }),
          ].join("\n") + "\n",
          "utf8",
        );
        const sourceBefore = fs.readFileSync(sourcePath, "utf8");
        await useRealLineReaderOnce();
        const { service } = createService();

        const result = await service.importExternalChatSession({
          provider: "claude",
          externalSessionId,
          laneId: "lane-1",
          cwd: tmpRoot,
          fork: true,
        });

        const persisted = readPersistedChatState(result.chatSessionId);
        expect(persisted.sdkSessionId).not.toBe(externalSessionId);
        expect(persisted.importedFrom).toMatchObject({ sessionId: externalSessionId, mode: "fork" });
        expect(persisted.claudeBackgroundResumeSessionId).toBe(persisted.sdkSessionId);
        expect(fs.readFileSync(sourcePath, "utf8")).toBe(sourceBefore);
        const projectsDir = path.join(claudeConfigRoot, "projects");
        const forkedPath = fs.readdirSync(projectsDir)
          .flatMap((entry) => {
            const projectDir = path.join(projectsDir, entry);
            return fs.statSync(projectDir).isDirectory()
              ? fs.readdirSync(projectDir).map((fileName) => path.join(projectDir, fileName))
              : [];
          })
          .find((candidate) => path.basename(candidate) === `${persisted.sdkSessionId}.jsonl`);
        expect(forkedPath).toBeTruthy();
        const forkedRows = fs.readFileSync(forkedPath!, "utf8").trim().split(/\r?\n/u).map((line) => JSON.parse(line));
        expect(forkedRows[0]).toMatchObject({
          cwd: fs.realpathSync(tmpRoot),
          sessionId: persisted.sdkSessionId,
        });
      } finally {
        if (previousClaudeConfigDir === undefined) {
          delete process.env.CLAUDE_CONFIG_DIR;
        } else {
          process.env.CLAUDE_CONFIG_DIR = previousClaudeConfigDir;
        }
      }
    });

    it("preserves the source Claude JSONL when a failed cross-cwd chat import follows transplant", async () => {
      const externalSessionId = "22222222-3333-4333-8333-666666666666";
      const sourceCwd = path.join(tmpHomeRoot, "source-project");
      const claudeConfigRoot = process.env.CLAUDE_CONFIG_DIR?.trim() || path.join(tmpHomeRoot, ".claude");
      const sourcePath = path.join(
        claudeConfigRoot,
        "projects",
        sourceCwd.replace(/[^A-Za-z0-9]/g, "-"),
        `${externalSessionId}.jsonl`,
      );
      fs.mkdirSync(path.dirname(sourcePath), { recursive: true });
      fs.writeFileSync(
        sourcePath,
        JSON.stringify({
          type: "user",
          uuid: "user-1",
          timestamp: "2026-07-06T10:00:00.000Z",
          cwd: sourceCwd,
          sessionId: externalSessionId,
          message: { role: "user", content: [{ type: "text", text: "Keep my original transcript." }] },
        }) + "\n",
        "utf8",
      );
      const failingSessionService = createMockSessionService();
      vi.mocked(failingSessionService.create).mockImplementationOnce(() => {
        throw new Error("create failed after transplant");
      });
      await useRealLineReaderOnce();
      const { service } = createService({ sessionService: failingSessionService });

      await expect(service.importExternalChatSession({
        provider: "claude",
        externalSessionId,
        laneId: "lane-1",
        cwd: sourceCwd,
        fork: false,
      })).rejects.toThrow("create failed after transplant");

      expect(fs.existsSync(sourcePath)).toBe(true);
    });

    it("archives a forked Codex provider thread when a chat import fails after fork", async () => {
      mockState.codexResponseOverrides.set("thread/fork", () => ({
        thread: { id: "forked-thread-1" },
      }));
      mockState.codexResponseOverrides.set("thread/read", (payload) => {
        const params = payload.params as { threadId?: unknown } | undefined;
        if (params?.threadId === "source-thread-1") {
          return { thread: { id: "source-thread-1", turns: [] } };
        }
        return {};
      });
      const { service, sessionService } = createService();

      await expect(service.importExternalChatSession({
        provider: "codex",
        externalSessionId: "source-thread-1",
        laneId: "lane-1",
        cwd: tmpRoot,
        fork: true,
      })).rejects.toThrow(/was not found by thread\/read/i);

      expect(mockState.codexRequestPayloads).toEqual(expect.arrayContaining([
        expect.objectContaining({
          method: "thread/archive",
          params: { threadId: "forked-thread-1" },
        }),
      ]));
      expect(sessionService.get("test-uuid-1")).toBeNull();
    });

    it("reacquires a Codex runtime to archive a forked provider thread when the import runtime cannot clean up", async () => {
      let archiveAttempts = 0;
      mockState.codexResponseOverrides.set("thread/fork", () => ({
        thread: { id: "forked-thread-2" },
      }));
      mockState.codexResponseOverrides.set("thread/read", (payload) => {
        const params = payload.params as { threadId?: unknown } | undefined;
        if (params?.threadId === "source-thread-2") {
          return { thread: { id: "source-thread-2", turns: [] } };
        }
        return {};
      });
      mockState.codexResponseOverrides.set("thread/archive", () => {
        archiveAttempts += 1;
        if (archiveAttempts === 1) {
          return { error: { code: -32000, message: "dead runtime" } };
        }
        return {};
      });
      const { service, logger, sessionService } = createService();

      await expect(service.importExternalChatSession({
        provider: "codex",
        externalSessionId: "source-thread-2",
        laneId: "lane-1",
        cwd: tmpRoot,
        fork: true,
      })).rejects.toThrow(/was not found by thread\/read/i);

      const initializeRequests = mockState.codexRequestPayloads.filter((payload) => payload.method === "initialize");
      const archiveRequests = mockState.codexRequestPayloads.filter((payload) => payload.method === "thread/archive");
      expect(initializeRequests).toHaveLength(2);
      expect(archiveRequests).toEqual([
        expect.objectContaining({ params: { threadId: "forked-thread-2" } }),
        expect.objectContaining({ params: { threadId: "forked-thread-2" } }),
      ]);
      expect(logger.warn).not.toHaveBeenCalledWith(
        "agent_chat.external_import_codex_fork_cleanup_leaked",
        expect.anything(),
      );
      expect(sessionService.get("test-uuid-1")).toBeNull();
    });

    describe("external sessions from every provider", () => {
      const importEvents = (chatSessionId: string, texts: { user: string; assistant: string }) => ({
        events: [
          {
            sessionId: chatSessionId,
            timestamp: "2026-09-23T10:00:00.000Z",
            event: { type: "system_notice" as const, noticeKind: "info" as const, message: "Session imported from grok CLI (ext-1)" },
          },
          {
            sessionId: chatSessionId,
            timestamp: "2026-09-23T10:00:01.000Z",
            event: { type: "user_message" as const, text: texts.user },
          },
          {
            sessionId: chatSessionId,
            timestamp: "2026-09-23T10:00:02.000Z",
            event: { type: "text" as const, text: texts.assistant },
          },
        ],
        hasOlder: false,
        olderCursor: null,
        truncated: false,
      });

      it("opens a Grok session as a Grok chat in another lane by replaying its history", async () => {
        vi.mocked(loadExternalSessionEvents).mockResolvedValueOnce(
          importEvents("import-preview", { user: "Map the sync flow.", assistant: "The relay owns the cursor." }),
        );
        const { service } = createService();

        const result = await service.importExternalChatSession({
          provider: "grok",
          externalSessionId: "grok-session-1",
          laneId: "lane-2",
          cwd: tmpRoot,
          fork: true,
        });

        expect(vi.mocked(loadExternalSessionEvents)).toHaveBeenCalledWith(expect.objectContaining({
          provider: "grok",
          sessionId: "grok-session-1",
          record: null,
          laneId: "lane-2",
          purpose: "import",
        }));
        expect(result.chatSummary).toMatchObject({
          laneId: "lane-2",
          provider: "grok",
          modelId: getDefaultModelDescriptor("grok")!.id,
          title: "Map the sync flow",
        });
        // Nothing was cut, so there is no truncation to disclose.
        expect(result.replayFork).toBeUndefined();
        expect(result.providerTargetId).toBe("grok-session-1");
        const persisted = readPersistedChatState(result.chatSessionId);
        expect(persisted.importedFrom).toMatchObject({ provider: "grok", sessionId: "grok-session-1", mode: "fork" });
        expect(persisted.acpSessionId).toBeUndefined();
        expect(persisted.pendingTranscriptReplay).toContain("Map the sync flow.");
        expect(persisted.pendingTranscriptReplay).toContain("The relay owns the cursor.");
        const history = await service.getChatEventHistory(result.chatSessionId, { maxEvents: 10 });
        expect(history.events.map((envelope) => envelope.event.type)).toEqual(["system_notice", "user_message", "text"]);
        expect(history.events.every((envelope) => envelope.sessionId === result.chatSessionId)).toBe(true);
      });

      it("copies onto the model the source session recorded when it belongs to the family", async () => {
        const recorded = getDefaultModelDescriptor("droid")!;
        vi.mocked(loadExternalSessionEvents).mockResolvedValueOnce(
          importEvents("import-preview", { user: "Fix the flaky test.", assistant: "Done." }),
        );
        const { service } = createService();

        const result = await service.importExternalChatSession({
          provider: "droid",
          externalSessionId: "droid-session-1",
          laneId: "lane-1",
          cwd: tmpRoot,
          fork: true,
          sourceModel: recorded.providerModelId,
        });

        expect(result.chatSummary).toMatchObject({ provider: "droid", modelId: recorded.id });
        const persisted = readPersistedChatState(result.chatSessionId);
        expect(persisted.droidSdkSessionId).toBeUndefined();
        expect(persisted.importedFrom).toMatchObject({ provider: "droid", mode: "fork" });
        expect(persisted.pendingTranscriptReplay).toContain("Fix the flaky test.");
      });

      it("refuses a copy with nothing to replay and leaves no chat behind", async () => {
        const { service, sessionService } = createService();

        await expect(service.importExternalChatSession({
          provider: "kimi",
          externalSessionId: "kimi-session-empty",
          laneId: "lane-1",
          cwd: tmpRoot,
          fork: true,
        })).rejects.toThrow(/has no messages to replay/i);

        expect(sessionService.get("test-uuid-1")).toBeNull();
      });

      it("continues a Droid session in place: the chat resumes the external session id", async () => {
        vi.mocked(loadExternalSessionEvents).mockResolvedValueOnce(
          importEvents("import-preview", { user: "Keep going on the parser.", assistant: "On it." }),
        );
        const { service } = createService();

        const result = await service.importExternalChatSession({
          provider: "droid",
          externalSessionId: "droid-external-1",
          laneId: "lane-1",
          cwd: tmpRoot,
          fork: false,
        });

        const persisted = readPersistedChatState(result.chatSessionId);
        expect(result.providerTargetId).toBe("droid-external-1");
        expect(persisted.droidSdkSessionId).toBe("droid-external-1");
        expect(persisted.importedFrom).toMatchObject({ provider: "droid", sessionId: "droid-external-1", mode: "continue" });
        expect(persisted.pendingTranscriptReplay ?? null).toBeNull();
        const history = await service.getChatEventHistory(result.chatSessionId, { maxEvents: 10 });
        expect(history.events.map((envelope) => envelope.event.type)).toEqual(["system_notice", "user_message", "text"]);

        await service.warmupModel({ sessionId: result.chatSessionId, modelId: result.chatSummary.modelId! });
        expect(mockState.droidAcquireCalls.at(-1)?.resumeSessionId).toBe("droid-external-1");
        service.forceDisposeAll();
      });

      it("continues a Pi session in place by seeding its session id", async () => {
        const piDescriptor = createDynamicPiModelDescriptor("local", "import-continue");
        replaceDynamicPiModelDescriptors([piDescriptor]);
        vi.mocked(loadExternalSessionEvents).mockResolvedValueOnce(
          importEvents("import-preview", { user: "Add the migration.", assistant: "Added." }),
        );
        const { service } = createService();

        const result = await service.importExternalChatSession({
          provider: "pi",
          externalSessionId: "pi-external-1",
          laneId: "lane-1",
          cwd: tmpRoot,
          fork: false,
          sourceModel: piDescriptor.id,
          sourceReasoningEffort: "high",
        });

        const persisted = readPersistedChatState(result.chatSessionId);
        expect(result.chatSummary).toMatchObject({ provider: "pi", modelId: piDescriptor.id, reasoningEffort: "high" });
        expect(persisted.piSessionId).toBe("pi-external-1");
        expect(persisted.importedFrom).toMatchObject({ provider: "pi", mode: "continue" });
      });

      it("continues a Copilot session in place: the next message resumes that session", async () => {
        vi.mocked(loadExternalSessionEvents).mockResolvedValueOnce(
          importEvents("import-preview", { user: "Count the lines.", assistant: "35" }),
        );
        const { service } = createService();

        const result = await service.importExternalChatSession({
          provider: "copilot",
          externalSessionId: "42f148ac-e59c-442f-ab18-520fc7b6081b",
          laneId: "lane-1",
          cwd: tmpRoot,
          fork: false,
        });

        const persisted = readPersistedChatState(result.chatSessionId);
        expect(result.chatSummary).toMatchObject({ provider: "copilot" });
        expect(persisted.importedFrom).toMatchObject({ provider: "copilot", mode: "continue" });

        await service.sendMessage({ sessionId: result.chatSessionId, text: "keep going" });
        await waitFor(() => Boolean(mockState.copilotPooled?.openSession.mock.calls.length));
        expect(mockState.copilotPooled.openSession.mock.calls[0][0]).toMatchObject({
          sessionId: "42f148ac-e59c-442f-ab18-520fc7b6081b",
        });
      });

      it("refuses to continue a provider whose own session an ADE chat cannot reopen", async () => {
        const { service, sessionService } = createService();

        await expect(service.importExternalChatSession({
          provider: "grok",
          externalSessionId: "grok-session-2",
          laneId: "lane-1",
          cwd: tmpRoot,
          fork: false,
        })).rejects.toThrow("Grok sessions can't be continued as a DAEX chat. Open a copy instead.");
        await expect(service.importExternalChatSession({
          provider: "cursor",
          externalSessionId: "cursor-session-1",
          laneId: "lane-1",
          cwd: tmpRoot,
          fork: false,
        })).rejects.toThrow("Cursor sessions can't be continued as a DAEX chat. Open a copy instead.");

        expect(vi.mocked(loadExternalSessionEvents)).not.toHaveBeenCalled();
        expect(sessionService.get("test-uuid-1")).toBeNull();
      });

      it("refuses to continue a session from another folder or on another family's model", async () => {
        const { service, sessionService } = createService();

        await expect(service.importExternalChatSession({
          provider: "droid",
          externalSessionId: "droid-external-2",
          laneId: "lane-1",
          cwd: path.join(tmpRoot, "lane-2"),
          fork: false,
        })).rejects.toThrow(/only be continued in the lane folder they ran in/);
        await expect(service.importExternalChatSession({
          provider: "droid",
          externalSessionId: "droid-external-2",
          laneId: "lane-1",
          cwd: tmpRoot,
          fork: false,
          model: "anthropic/claude-sonnet-5",
        })).rejects.toThrow(/only be continued on a Droid model/);

        expect(sessionService.get("test-uuid-1")).toBeNull();
      });

      it("preserves historical start and last activity across import, metadata persist, and reload, then advances on live activity", async () => {
        const externalSessionId = "33333333-4444-4555-8666-777777777777";
        const defaultHome = process.env.CLAUDE_CONFIG_DIR?.trim() || path.join(tmpHomeRoot, ".claude");
        const sourcePath = path.join(defaultHome, "projects", tmpRoot.replace(/[^A-Za-z0-9]/g, "-"), `${externalSessionId}.jsonl`);
        fs.mkdirSync(path.dirname(sourcePath), { recursive: true });
        fs.writeFileSync(sourcePath, [
          JSON.stringify({
            type: "user",
            uuid: "u-1",
            timestamp: "2025-11-01T09:00:00.000Z",
            cwd: tmpRoot,
            sessionId: externalSessionId,
            message: { role: "user", content: [{ type: "text", text: "Audit the queue." }] },
          }),
          JSON.stringify({
            type: "assistant",
            uuid: "a-1",
            timestamp: "2025-11-01T10:30:00.000Z",
            cwd: tmpRoot,
            sessionId: externalSessionId,
            message: { role: "assistant", content: [{ type: "text", text: "Queue looks clean." }] },
          }),
        ].join("\n"), "utf8");

        const { service, sessionService } = createService();
        const result = await service.importExternalChatSession({
          provider: "claude",
          externalSessionId,
          laneId: "lane-1",
          cwd: tmpRoot,
          fork: false,
          sourceCreatedAt: Date.parse("2025-11-01T09:00:00.000Z"),
          sourceLastActivityAt: Date.parse("2025-11-01T10:30:00.000Z"),
        });

        expect(result.chatSummary.startedAt).toBe("2025-11-01T09:00:00.000Z");
        expect(result.chatSummary.lastActivityAt).toBe("2025-11-01T10:30:00.000Z");
        expect(sessionService.setLastOutputPreview).not.toHaveBeenCalled();
        expect(sessionService.get(result.chatSessionId)).toMatchObject({
          startedAt: "2025-11-01T09:00:00.000Z",
          lastActivityAt: "2025-11-01T10:30:00.000Z",
          lastOutputPreview: "Queue looks clean.",
        });
        expect(readPersistedChatState(result.chatSessionId).lastActivityAt).toBe("2025-11-01T10:30:00.000Z");

        // Metadata-only update + reload keeps historical timestamps intact.
        await service.updateSession({ sessionId: result.chatSessionId, title: "Renamed historical import" });
        const { service: reloaded } = createService({ sessionService });
        expect(await reloaded.getSessionSummary(result.chatSessionId)).toMatchObject({
          startedAt: "2025-11-01T09:00:00.000Z",
          lastActivityAt: "2025-11-01T10:30:00.000Z",
        });

        // Subsequent real live activity advances lastActivityAt and clears historical pinning.
        const beforeLiveMs = Date.now();
        await reloaded.sendMessage({ sessionId: result.chatSessionId, text: "Follow up now" });
        const afterSummary = await reloaded.getSessionSummary(result.chatSessionId);
        expect(afterSummary?.startedAt).toBe("2025-11-01T09:00:00.000Z");
        expect(Date.parse(afterSummary?.lastActivityAt ?? "")).toBeGreaterThanOrEqual(beforeLiveMs);
        expect(Date.parse(sessionService.get(result.chatSessionId)?.lastActivityAt ?? "")).toBeGreaterThanOrEqual(beforeLiveMs);
        expect(readPersistedChatState(result.chatSessionId).lastActivityAt).toBeUndefined();
        reloaded.forceDisposeAll();
        service.forceDisposeAll();
      });

      it("preserves source Codex thread timestamps on fork and safely handles corrupt, future, and inverted timestamps", async () => {
        mockState.codexResponseOverrides.set("thread/fork", () => ({
          thread: { id: "forked-historical-thread" },
        }));
        mockState.codexResponseOverrides.set("thread/read", (payload) => {
          const params = payload.params as { threadId?: unknown } | undefined;
          if (params?.threadId === "source-historical-thread") {
            return {
              thread: {
                id: "source-historical-thread",
                createdAt: "2025-10-10T08:00:00.000Z",
                updatedAt: "2025-10-12T16:45:00.000Z",
                turns: [{ id: "t-1", items: [{ type: "userMessage", text: "Old codex work" }] }],
              },
            };
          }
          return {
            thread: {
              id: "forked-historical-thread",
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              turns: [{ id: "t-1", items: [{ type: "userMessage", text: "Old codex work" }] }],
            },
          };
        });

        const { service, sessionService } = createService();
        const codexResult = await service.importExternalChatSession({
          provider: "codex",
          externalSessionId: "source-historical-thread",
          laneId: "lane-1",
          cwd: tmpRoot,
          fork: true,
        });
        expect(codexResult.chatSummary.startedAt).toBe("2025-10-10T08:00:00.000Z");
        expect(codexResult.chatSummary.lastActivityAt).toBe("2025-10-12T16:45:00.000Z");
        expect(sessionService.get(codexResult.chatSessionId)).toMatchObject({
          startedAt: "2025-10-10T08:00:00.000Z",
          lastActivityAt: "2025-10-12T16:45:00.000Z",
        });

        // Corrupt future/bad source timestamps fall back to real content timestamps and clamp startedAt <= lastActivityAt.
        vi.mocked(loadExternalSessionEvents).mockResolvedValueOnce({
          events: [
            {
              sessionId: "import-preview",
              timestamp: "2025-09-01T12:00:00.000Z",
              event: { type: "user_message" as const, text: "Historical prompt" },
            },
            {
              sessionId: "import-preview",
              timestamp: "2025-09-01T12:05:00.000Z",
              event: { type: "text" as const, text: "Historical answer" },
            },
          ],
          hasOlder: false,
          olderCursor: null,
          truncated: false,
        });
        const replayResult = await service.importExternalChatSession({
          provider: "grok",
          externalSessionId: "grok-bad-ts",
          laneId: "lane-1",
          cwd: tmpRoot,
          fork: true,
          sourceCreatedAt: "2099-01-01T00:00:00.000Z",
          sourceLastActivityAt: "not-a-timestamp",
        });
        expect(replayResult.chatSummary.startedAt).toBe("2025-09-01T12:00:00.000Z");
        expect(replayResult.chatSummary.lastActivityAt).toBe("2025-09-01T12:05:00.000Z");

        // Inverted sourceCreatedAt > sourceLastActivityAt clamps start <= lastActivityAt.
        vi.mocked(loadExternalSessionEvents).mockResolvedValueOnce(
          importEvents("import-preview", { user: "Inverted ts", assistant: "Clamped" }),
        );
        const invertedResult = await service.importExternalChatSession({
          provider: "droid",
          externalSessionId: "droid-inverted-ts",
          laneId: "lane-1",
          cwd: tmpRoot,
          fork: false,
          sourceCreatedAt: "2025-12-01T10:00:00.000Z",
          sourceLastActivityAt: "2025-11-15T10:00:00.000Z",
        });
        expect(Date.parse(invertedResult.chatSummary.startedAt)).toBeLessThanOrEqual(
          Date.parse(invertedResult.chatSummary.lastActivityAt ?? ""),
        );
        expect(invertedResult.chatSummary.lastActivityAt).toBe("2025-11-15T10:00:00.000Z");
        service.forceDisposeAll();
      });

      it("does not backdate timestamps when reopening from Recently deleted", async () => {
        vi.mocked(loadExternalSessionEvents).mockResolvedValueOnce({
          ...importEvents("import-preview", { user: "Deleted chat", assistant: "Back again" }),
          sourceCreatedAt: Date.parse("2025-08-01T10:00:00.000Z"),
          sourceLastActivityAt: Date.parse("2025-08-02T10:00:00.000Z"),
        });
        const beforeMs = Date.now();
        const { service } = createService();
        const result = await service.importExternalChatSession(
          {
            provider: "droid",
            externalSessionId: "droid-reopen-1",
            laneId: "lane-1",
            cwd: tmpRoot,
            fork: false,
          },
          { adeOwned: true, instanceId: null, configHome: null, env: undefined, keptTranscript: null },
        );

        expect(Date.parse(result.chatSummary.startedAt)).toBeGreaterThanOrEqual(beforeMs);
        expect(Date.parse(result.chatSummary.lastActivityAt ?? "")).toBeGreaterThanOrEqual(beforeMs);
        expect(readPersistedChatState(result.chatSessionId).lastActivityAt).toBeUndefined();
        service.forceDisposeAll();
      });
    });

    it("refuses a turn when its saved-key preset can no longer be resolved", async () => {
      const { savedPreset } = saveClaudePresets();
      const events: AgentChatEventEnvelope[] = [];
      const send = vi.fn().mockResolvedValue(undefined);
      vi.mocked(claudeSdkCreateSessionCompat).mockReturnValue({
        ...makeDefaultClaudeSession(),
        send,
      } as any);
      const { service } = createService({
        onEvent: (event: AgentChatEventEnvelope) => events.push(event),
      });
      const session = await service.createSession({
        laneId: "lane-1",
        provider: "claude",
        model: savedPreset.model,
        presetId: savedPreset.id,
      } as any);

      await service.sendMessage({ sessionId: session.id, text: "Use the saved provider." }, { awaitDispatch: true });

      expect(send).not.toHaveBeenCalled();
      expect(events.map((entry) => entry.event.type)).toEqual(expect.arrayContaining([
        "user_message",
        "error",
        "status",
        "done",
      ]));
      expect(events.find((entry) => entry.event.type === "error")?.event).toMatchObject({
        message: expect.stringContaining("custom provider could not be used"),
      });
      expect(events.some((entry) => entry.event.type === "status" && entry.event.turnStatus === "failed")).toBe(true);
      service.forceDisposeAll();
    });

    it.each([
      { reportedModel: "opus", usageModel: "claude-opus-4-8", expectedModel: "claude-opus-5" },
      { reportedModel: "claude-opus-4-7-1m", usageModel: "claude-opus-4-7-1m", expectedModel: "claude-opus-5" },
    ])("preserves the Claude Opus 5 modelId in done events when the SDK reports $reportedModel", async ({
      reportedModel,
      usageModel,
      expectedModel,
    }) => {
      const events: AgentChatEventEnvelope[] = [];
      let streamCall = 0;
      vi.mocked(claudeSdkCreateSessionCompat).mockReturnValue({
        send: vi.fn().mockResolvedValue(undefined),
        stream: vi.fn(() => (async function* () {
          streamCall += 1;
          if (streamCall === 1) {
            yield {
              type: "system",
              subtype: "init",
              session_id: "sdk-opus-4-8",
              model: reportedModel,
              slash_commands: [],
            };
            yield {
              type: "result",
              subtype: "success",
              is_error: false,
              session_id: "sdk-opus-4-8",
              usage: { input_tokens: 1, output_tokens: 1 },
              modelUsage: { [usageModel]: { input_tokens: 1, output_tokens: 1 } },
            };
            return;
          }
          yield {
            type: "system",
            subtype: "init",
            session_id: "sdk-opus-4-8",
            model: reportedModel,
            slash_commands: [],
          };
          yield {
            type: "assistant",
            message: {
              model: reportedModel,
              content: [{ type: "text", text: "Done" }],
              usage: { input_tokens: 1, output_tokens: 1 },
            },
          };
          yield {
            type: "result",
            subtype: "success",
            is_error: false,
            session_id: "sdk-opus-4-8",
            usage: { input_tokens: 1, output_tokens: 1 },
            modelUsage: { [usageModel]: { input_tokens: 1, output_tokens: 1 } },
          };
        })()),
        close: vi.fn(),
        sessionId: "sdk-opus-4-8",
        setPermissionMode: vi.fn().mockResolvedValue(undefined),
      } as any);

      const { service } = createService({
        onEvent: (event: AgentChatEventEnvelope) => events.push(event),
      });
      const session = await service.createSession({
        laneId: "lane-1",
        provider: "claude",
        model: "claude-opus-4-8",
        modelId: "anthropic/claude-opus-4-8",
      });

      await service.runSessionTurn({
        sessionId: session.id,
        text: "Report the selected model.",
      });

      const doneEvent = events.filter((event) => event.event.type === "done").at(-1);
      expect(doneEvent?.event.type).toBe("done");
      expect((doneEvent!.event as any).model).toBe(expectedModel);
      expect((doneEvent!.event as any).modelId).toBe("anthropic/claude-opus-5");
    });

    // A sign-in read that hit a keychain that did not answer is not a sign-out.
    // A turn that ran nothing is tried once more after a wait; a turn that
    // already did work is never re-run, so an edit or command cannot repeat.
    it.each([
      { name: "a turn that ran nothing is retried once", didWork: false },
      { name: "a turn that already used a tool is not retried", didWork: true },
    ])("keychain that did not answer: $name", async ({ didWork }) => {
      const originalPlatform = process.platform;
      Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
      vi.useFakeTimers({ shouldAdvanceTime: true });
      // Silent at the failure, answering when the retry checks.
      mockState.keychainProbeExitCodes = [36];
      mockState.keychainProbeExitCode = 0;
      const events: AgentChatEventEnvelope[] = [];
      let streamCall = 0;
      vi.mocked(claudeSdkCreateSessionCompat).mockReturnValue({
        send: vi.fn().mockResolvedValue(undefined),
        stream: vi.fn(() => (async function* () {
          streamCall += 1;
          yield { type: "system", subtype: "init", session_id: "sdk-keychain", model: "claude-opus-4-8", slash_commands: [] };
          if (streamCall === 1) {
            yield { type: "result", subtype: "success", is_error: false, session_id: "sdk-keychain" };
            return;
          }
          if (didWork) {
            yield {
              type: "assistant",
              message: {
                id: "msg-work",
                model: "claude-opus-4-8",
                content: [{ type: "tool_use", id: "toolu_edit", name: "Edit", input: { file_path: "a.ts" } }],
              },
            };
          }
          yield {
            type: "assistant",
            error: "authentication_failed",
            message: { model: "claude-opus-4-8", content: [{ type: "text", text: "Not logged in" }] },
          };
        })()),
        close: vi.fn(),
        sessionId: "sdk-keychain",
        setPermissionMode: vi.fn().mockResolvedValue(undefined),
      } as any);
      const { service } = createService({ onEvent: (event: AgentChatEventEnvelope) => events.push(event) });
      const retryNotices = () => events.filter((event) =>
        event.event.type === "system_notice" && (event.event as any).status === "claude_keychain_retry");
      const keychainErrors = () => events.filter((event) =>
        event.event.type === "error" && /keychain isn't answering/i.test((event.event as any).message ?? ""));
      const turnStarts = () => events.filter((event) =>
        event.event.type === "status" && (event.event as any).turnStatus === "started").length;
      try {
        const session = await service.createSession({ laneId: "lane-1", provider: "claude", model: "claude-opus-4-8", modelId: "anthropic/claude-opus-4-8" });
        await service.runSessionTurn({ sessionId: session.id, text: "fix the bug" });
        expect(turnStarts()).toBe(1);

        if (didWork) {
          expect(retryNotices()).toHaveLength(0);
          expect(keychainErrors()).toHaveLength(1);
          await vi.advanceTimersByTimeAsync(20_000);
          expect(turnStarts()).toBe(1);
        } else {
          expect(retryNotices()).toHaveLength(1);
          expect(keychainErrors()).toHaveLength(0);
          await vi.advanceTimersByTimeAsync(16_000);
          await vi.waitFor(() => expect(turnStarts()).toBe(2));
          // The retry runs the same message without echoing it a second time,
          // and this time the turn goes through.
          expect(events.filter((event) => event.event.type === "user_message")).toHaveLength(1);
          await vi.waitFor(() => expect(events.filter((event) => event.event.type === "done")
            .map((event) => (event.event as any).status)).toEqual(["failed", "completed"]));
          expect(retryNotices()).toHaveLength(1);
          expect(keychainErrors()).toHaveLength(0);
        }
        // Never the sign-in card for a keychain that did not answer.
        expect(events.some((event) => (event.event as any).errorInfo?.agentCli?.category === "unauthenticated"
          && /keychain/i.test((event.event as any).message ?? "") === false)).toBe(false);
      } finally {
        vi.useRealTimers();
        Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
      }
    });

    it("does not leave a stale draft warmup behind when createSession claims the reserved id while prewarmDraft is in flight", async () => {
      const liveSession = claudeSdkSession("sdk-live-race");
      vi.mocked(claudeSdkCreateSessionCompat)
        .mockReturnValueOnce(claudeSdkSession("sdk-warm-race") as any)
        .mockReturnValueOnce(liveSession as any);

      const events: AgentChatEventEnvelope[] = [];
      const { service } = createService({ onEvent: (envelope: AgentChatEventEnvelope) => events.push(envelope) });
      const reservedSessionId = "11111111-2222-4333-8444-555555555555";

      const warmupPromise = service.prewarmDraft({
        sessionId: reservedSessionId,
        laneId: "lane-1",
        provider: "claude",
        model: "sonnet",
      });
      const created = await service.createSession({
        sessionId: reservedSessionId,
        laneId: "lane-1",
        provider: "claude",
        model: "sonnet",
      });
      await warmupPromise;

      expect(created.id).toBe(reservedSessionId);
      await service.sendMessage({ sessionId: created.id, text: "Hello after race" });
      await vi.waitFor(() => {
        expect(events.some((entry) => entry.sessionId === created.id && entry.event.type === "user_message")).toBe(true);
      });
      await service.dispose({ sessionId: created.id });
    });
    it("passes caller-injected MCP servers to the Claude query", async () => {
      vi.mocked(claudeSdkCreateSessionCompat).mockReturnValue(claudeSdkSession("sdk-session-caller-mcp") as any);

      const { service } = createService();
      await service.createSession({
        laneId: "lane-1",
        provider: "claude",
        model: "sonnet",
        mcpServers: {
          embedderHttp: { type: "http", url: "https://example.test/mcp", headers: { "x-key": "v" } },
          embedderStdio: { type: "stdio", command: "node", args: ["server.js"], env: { A: "1" } },
        },
      });

      await vi.waitFor(() => {
        expect(claudeSdkCreateSessionCompat).toHaveBeenCalled();
      });

      const opts = vi.mocked(claudeSdkCreateSessionCompat).mock.calls[0]?.[0] as {
        mcpServers?: Record<string, unknown>;
        strictMcpConfig?: boolean;
        settingSources?: string[];
      } | undefined;
      expect(opts?.mcpServers).toEqual({
        embedderHttp: { type: "http", url: "https://example.test/mcp", headers: { "x-key": "v" } },
        embedderStdio: { type: "stdio", command: "node", args: ["server.js"], env: { A: "1" } },
      });
      // Injecting servers is not the same as isolating the chat: without the
      // explicit flag the user's own MCP config must still load.
      expect(opts?.strictMcpConfig).toBeUndefined();
      expect(opts?.settingSources).toEqual(expect.arrayContaining(["project"]));
    });


    // The ADE SDK's whole per-thread MCP feature lands here: a caller's servers
    // have to reach the Claude query, and reach it *alongside* whatever ADE
    // already injects rather than replacing it.
    it("refuses a Codex chat carrying an sse server it has no client for", async () => {
      const { service } = createService();
      // Codex's config table has `command` and `url`, and `url` is streamable
      // HTTP. Handing it an sse server connects over the wrong protocol — the
      // same silent under-delivery the Pi refusal exists to prevent.
      await expect(service.createSession({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.4",
        mcpServers: {
          events: { type: "sse", url: "https://example.test/sse" },
          fine: { type: "http", url: "https://example.test/mcp" },
        },
      })).rejects.toThrow(/'events'/);
      expect(await service.listSessions("lane-1")).toEqual([]);

      // The same server on a provider that speaks SSE is untouched.
      const ok = await service.createSession({
        laneId: "lane-1",
        provider: "claude",
        model: "sonnet",
        mcpServers: { events: { type: "sse", url: "https://example.test/sse" } },
      });
      expect(ok.mcpServers).toEqual({ events: { type: "sse", url: "https://example.test/sse" } });
    });

    it("refuses a model switch onto a provider that cannot carry the injected servers", async () => {
      const { service } = createService();
      const created = await service.createSession({
        laneId: "lane-1",
        provider: "claude",
        model: "sonnet",
        mcpServers: { embedder: { type: "sse", url: "https://example.test/mcp" } },
      });
      // Registers a Pi model so the switch has a real cross-provider target;
      // Pi's MCP takes stdio and HTTP servers, never SSE.
      // Uses the registry's own factory: `replaceDynamicPiModelDescriptors`
      // silently ignores anything whose providerRoute is not "pi-sdk", so a
      // hand-rolled descriptor would register as nothing and the assertion
      // below would pass for the wrong reason.
      const piDescriptor = createDynamicPiModelDescriptor("local", "test");
      replaceDynamicPiModelDescriptors([piDescriptor]);

      // Without this the switch was a way around the create-time refusal:
      // the chat would land on Pi with its injected servers silently gone.
      await expect(service.updateSession({
        sessionId: created.id,
        modelId: piDescriptor.id as never,
      })).rejects.toThrow(/Cannot switch this chat to 'pi'/);
      const summary = await service.getSessionSummary(created.id);
      expect(summary?.provider).toBe("claude");
    });

    it("refuses to create a chat whose provider cannot accept the injected MCP servers", async () => {
      const { service } = createService();
      // Pi has no SSE client. Creating the chat anyway hands the caller a
      // thread that silently lacks the tools it asked for — a
      // confidently-wrong-answer bug with no signal. Refusing is the honest
      // outcome, and it happens before any session row is written.
      await expect(service.createSession({
        laneId: "lane-1",
        provider: "pi",
        model: "pi-model",
        mcpServers: { embedder: { type: "sse", url: "https://example.test/sse" } },
      })).rejects.toThrow(/no 'sse' MCP transport/);
      expect(await service.listSessions("lane-1")).toEqual([]);
    });

    it("refuses a create whose mcpServers are partly invalid, rather than under-delivering", async () => {
      const { service } = createService();
      // Silently dropping the bad entry would hand back a chat missing a tool
      // the caller believes it has — the same silent under-delivery the Pi
      // refusal exists to prevent, one layer down.
      await expect(service.createSession({
        laneId: "lane-1",
        provider: "claude",
        model: "sonnet",
        mcpServers: {
          good: { type: "http", url: "https://example.test/mcp" },
          bad: { type: "http", url: "not-a-url" },
        },
      } as never)).rejects.toThrow(/bad/);
      expect(await service.listSessions("lane-1")).toEqual([]);
    });

    it("refuses a caller server whose name collides with an ADE-managed one", async () => {
      const { service } = createService();
      await expect(service.createSession({
        laneId: "lane-1",
        provider: "claude",
        model: "sonnet",
        mcpServers: { "ade-cto": { type: "http", url: "https://example.test/mcp" } },
      } as never)).rejects.toThrow(/reserved/);
    });

    // The CTO's operator tools used to exist only in the prompt manifest and the
    // tool-name preview — the bodies were never registered on a live session, so
    // the CTO was told it had tools it could not call.
    describe("host instructions and settingSources on a personal Claude session", () => {
      const openPersonalClaudeSession = async (
        extra: Record<string, unknown>,
      ): Promise<Record<string, unknown>> => {
        vi.mocked(claudeSdkCreateSessionCompat).mockReturnValue(claudeSdkSession("sdk-session-host-config") as any);
        const { service } = createService();
        await service.createSession({
          laneId: "lane-1",
          provider: "claude",
          model: "sonnet",
          surface: "personal",
          sessionProfile: "light",
          ...extra,
        } as never);
        await vi.waitFor(() => {
          expect(claudeSdkCreateSessionCompat).toHaveBeenCalled();
        });
        return vi.mocked(claudeSdkCreateSessionCompat).mock.calls.at(-1)?.[0] as Record<string, unknown>;
      };

      it.each([
        ["none", []],
        ["project", ["project"]],
        ["user", ["user"]],
        ["all", ["user", "project", "local"]],
      ] as const)("maps settingSources %s to %j", async (value, expected) => {
        const opts = await openPersonalClaudeSession({ settingSources: value });
        expect(opts.settingSources).toEqual(expected);
      });

      it("appends host instructions after ADE's own prompt", async () => {
        const opts = await openPersonalClaudeSession({
          instructions: { mode: "append", text: "The project codeword is HALYARD." },
        });
        const prompt = opts.systemPrompt as string;
        expect(typeof prompt).toBe("string");
        expect(prompt).toContain("DAEX personal chat");
        expect(prompt.endsWith("The project codeword is HALYARD.")).toBe(true);
      });

      it("accepts a bare string as an append", async () => {
        const opts = await openPersonalClaudeSession({ instructions: "The codeword is HALYARD." });
        const prompt = opts.systemPrompt as string;
        expect(prompt).toContain("DAEX personal chat");
        expect(prompt.endsWith("The codeword is HALYARD.")).toBe(true);
      });

      // A host-branded assistant must never learn that ADE exists.
      it("drops ADE's prompt entirely for replace", async () => {
        const opts = await openPersonalClaudeSession({
          instructions: { mode: "replace", text: "You are the Halyard assistant." },
        });
        expect(opts.systemPrompt).toBe("You are the Halyard assistant.");
        expect(opts.systemPrompt as string).not.toContain("DAEX personal chat");
      });

      it("reports what the provider did on the session summary", async () => {
        vi.mocked(claudeSdkCreateSessionCompat).mockReturnValue(claudeSdkSession("sdk-session-host-config-report") as any);
        const { service } = createService();
        const created = await service.createSession({
          laneId: "lane-1",
          provider: "claude",
          model: "sonnet",
          surface: "personal",
          sessionProfile: "light",
          instructions: { mode: "replace", text: "You are the Halyard assistant." },
          settingSources: "project",
        } as never);
        const summary = await service.getSessionSummary(created.id);
        expect(summary?.instructionsCapability).toMatchObject({ level: "applied", mode: "replace" });
        expect(summary?.settingSourcesCapability).toMatchObject({ level: "applied", value: "project" });
      });

      // Absent means "never requested", exactly as mcpCapability does. A caller
      // that asked for nothing must not read a report about nothing.
      it("omits both capability reports when nothing was requested", async () => {
        vi.mocked(claudeSdkCreateSessionCompat).mockReturnValue(claudeSdkSession("sdk-session-host-config-absent") as any);
        const { service } = createService();
        const created = await service.createSession({
          laneId: "lane-1",
          provider: "claude",
          model: "sonnet",
          surface: "personal",
          sessionProfile: "light",
        } as never);
        const summary = await service.getSessionSummary(created.id);
        expect(summary?.instructionsCapability).toBeUndefined();
        expect(summary?.settingSourcesCapability).toBeUndefined();
      });

      // The regression this whole feature has to not cause: an embedder that
      // passes no cwd keeps writing files exactly where it always did. The
      // previous version of this test built a path, never passed it anywhere,
      // and then asserted the result differed from it — which no implementation
      // could fail. Assert the resolved lane root instead. `realpathSync`
      // because the harness's temp root sits under `/var`, which is a symlink
      // to `/private/var` on macOS, and the lane launch context canonicalizes.
      it("leaves the lane root alone when no host cwd was requested", async () => {
        const baseline = await openPersonalClaudeSession({});
        expect(baseline.cwd).toBe(fs.realpathSync(tmpRoot));
      });

      it("runs the provider in the host cwd when one was requested", async () => {
        const baseline = await openPersonalClaudeSession({});
        const hostCwd = path.join(tmpRoot, "host-workspace");
        fs.mkdirSync(hostCwd, { recursive: true });
        const opts = await openPersonalClaudeSession({ requestedCwd: hostCwd });
        expect(opts.cwd).toBe(hostCwd);
        expect(opts.cwd).not.toBe(baseline.cwd);
      });

      // A work chat's lane worktree is a git invariant; a host cwd must never
      // move it, or the chat produces diffs against the wrong tree.
      it("ignores a requested cwd on a work session", async () => {
        const hostCwd = path.join(tmpRoot, "host-workspace-work");
        fs.mkdirSync(hostCwd, { recursive: true });
        const openWorkSession = async (extra: Record<string, unknown>) => {
          vi.mocked(claudeSdkCreateSessionCompat)
            .mockReturnValue(claudeSdkSession("sdk-session-host-cwd-work") as any);
          const { service } = createService();
          await service.createSession({
            laneId: "lane-1",
            provider: "claude",
            model: "sonnet",
            ...extra,
          });
          await vi.waitFor(() => {
            expect(claudeSdkCreateSessionCompat).toHaveBeenCalled();
          });
          return vi.mocked(claudeSdkCreateSessionCompat).mock.calls.at(-1)?.[0] as any;
        };
        const baseline = await openWorkSession({});
        const withCwd = await openWorkSession({ requestedCwd: hostCwd });
        expect(withCwd.cwd).toBe(baseline.cwd);
        expect(withCwd.cwd).not.toBe(hostCwd);
      });

    });

    it("passes Claude subprocess spawns through the reaper", async () => {
      const spawnedProcess = { pid: 4321 };
      const claudeSubprocessReaper = {
        register: vi.fn(),
        spawnClaudeCodeProcess: vi.fn(() => spawnedProcess),
        reapForSession: vi.fn(),
        reapAll: vi.fn(),
        liveRecords: vi.fn(() => []),
      };
      vi.mocked(claudeSdkCreateSessionCompat).mockReturnValue(claudeSdkSession("sdk-session-reaper") as any);

      const { service } = createService({ claudeSubprocessReaper });
      const session = await service.createSession({
        laneId: "lane-1",
        provider: "claude",
        model: "sonnet",
      });

      await vi.waitFor(() => {
        expect(claudeSdkCreateSessionCompat).toHaveBeenCalled();
      });

      const opts = vi.mocked(claudeSdkCreateSessionCompat).mock.calls[0]?.[0] as {
        spawnClaudeCodeProcess?: (options: Record<string, unknown>) => unknown;
      } | undefined;
      const abortController = new AbortController();
      const result = opts?.spawnClaudeCodeProcess?.({
        command: "claude",
        args: ["--model", "sonnet"],
        cwd: tmpRoot,
        env: {},
        signal: abortController.signal,
      });

      expect(result).toBe(spawnedProcess);
      expect(claudeSubprocessReaper.spawnClaudeCodeProcess).toHaveBeenCalledWith(
        expect.objectContaining({
          command: "claude",
          args: ["--model", "sonnet"],
        }),
        expect.objectContaining({
          sessionId: session.id,
          laneId: "lane-1",
          cwd: expect.any(String),
        }),
      );

      await service.dispose({ sessionId: session.id });
      expect(claudeSubprocessReaper.reapForSession).toHaveBeenCalledWith(
        session.id,
        "ended_session",
      );
    });

    // Plan wins at create. Claude's legacy `plan` access mode becomes plan
    // interaction. Beside the word `plan`, a looser Copilot, ACP or Devin mode
    // is dropped (null: the field is gone); Devin's read-only Ask is kept. The
    // launch-parser rows go through the parser first, as a phone or cloud
    // start does.
    it.each([
      { name: "Claude's legacy plan mode", via: "create", args: { provider: "claude", model: "sonnet", claudePermissionMode: "plan" }, fields: { interactionMode: "plan", claudePermissionMode: "default" } },
      { name: "Copilot full-auto beside plan", via: "create", args: { provider: "copilot", model: "auto", modelId: "github-copilot/auto", permissionMode: "plan", copilotPermissionMode: "full-auto" }, fields: { copilotPermissionMode: "plan" } },
      { name: "an ACP provider's yolo beside plan", via: "create", args: { provider: "qwen", model: "qwen3-coder-plus", modelId: "qwen/qwen3-coder-plus", permissionMode: "plan", acpPermissionMode: "yolo" }, fields: { acpPermissionMode: null } },
      { name: "Devin bypass beside plan", via: "create", args: { provider: "devin", model: "adaptive", modelId: "devin/adaptive", permissionMode: "plan", devinPermissionMode: "bypass" }, fields: { devinPermissionMode: null } },
      { name: "Devin Ask beside plan", via: "create", args: { provider: "devin", model: "adaptive", modelId: "devin/adaptive", permissionMode: "plan", devinPermissionMode: "ask" }, fields: { devinPermissionMode: "ask" } },
      { name: "Copilot full-auto beside plan", via: "the launch parser", args: { provider: "copilot", model: "auto", modelId: "github-copilot/auto", permissionMode: "plan", copilotPermissionMode: "full-auto" }, fields: { copilotPermissionMode: "plan" } },
      { name: "Devin bypass beside plan", via: "the launch parser", args: { provider: "devin", model: "adaptive", modelId: "devin/adaptive", permissionMode: "plan", devinPermissionMode: "bypass" }, fields: { devinPermissionMode: null } },
    ] as const)("starts in plan: $name, through $via", async ({ via, args, fields }) => {
      const { service } = createService();
      const raw = { laneId: "lane-1", ...args };
      const session = await service.createSession((via === "create" ? raw : { ...parseAgentChatCreateFields(raw), laneId: "lane-1" }) as never);

      expect(session.permissionMode).toBe("plan");
      expect(service.permissionLevelOf(session.id)).toBe("plan");
      for (const [field, value] of Object.entries(fields)) {
        if (value === null) expect(session).not.toHaveProperty(field);
        else expect(session[field as keyof typeof session]).toBe(value);
      }
    });

    it("persists chat state to disk after creation", async () => {
      const { service } = createService();
      await service.createSession({
        laneId: "lane-1",
        provider: "opencode",
        model: "",
        modelId: "opencode/anthropic/claude-sonnet-5",
      });

      const chatSessionsDir = path.join(tmpRoot, ".ade", "cache", "chat-sessions");
      const metaFiles = fs.readdirSync(chatSessionsDir).filter((f) => f.endsWith(".json"));
      expect(metaFiles.length).toBeGreaterThanOrEqual(1);

      const persisted = JSON.parse(fs.readFileSync(path.join(chatSessionsDir, metaFiles[0]!), "utf8"));
      expect(persisted.version).toBe(2);
      expect(persisted.provider).toBe("opencode");
    });

    // A chat that reports to its parent shows no sponsored card, and the first
    // message of an agent's chat comes from the parent. Neither is created on
    // a free model.
    it("refuses a free-model chat under a parent when it would report or an agent starts it", async () => {
      const { service, sessionService } = createService();
      const parent = await service.createSession({ laneId: "lane-1", provider: "claude", model: "sonnet" });
      const freeModelChild = {
        laneId: "lane-1",
        provider: "opencode" as const,
        model: "",
        modelId: "opencode/ade-free/deepseek-v4.1-flash",
        orchestrationParentSessionId: parent.id,
      };
      const chatStateFiles = () => fs.readdirSync(path.join(tmpRoot, ".ade", "cache", "chat-sessions"))
        .filter((file) => file.endsWith(".json"));
      const filesBefore = chatStateFiles();

      await expect(service.createSession({ ...freeModelChild, spawnKind: "subagent" }))
        .rejects.toThrow(/free model/i);
      await expect(service.createSession({
        ...freeModelChild,
        spawnKind: "peer",
        runtimeActor: { kind: "agent", chatSessionId: parent.id },
      })).rejects.toThrow(/free model/i);

      expect((await service.listSessions("lane-1")).map((row) => row.sessionId)).toEqual([parent.id]);
      expect(sessionService.create).toHaveBeenCalledTimes(1);
      expect(chatStateFiles()).toEqual(filesBefore);

      // A person's own peer chat under the same parent may use the free model.
      const peer = await service.createSession({ ...freeModelChild, spawnKind: "peer" });
      expect(peer).toMatchObject({ modelId: freeModelChild.modelId, spawnKind: "peer" });
    });

    // The resume case from issue 1205: reopening a thread by key sends no first
    // message, so if the persona is not persisted nothing carries it back.
    // The same defect, one field group over, and this one predates host
    // instructions: the row-based rehydrate rebuilt the session without the
    // caller-MCP trio, and that object is what the next persist writes back.
    // So an SDK chat kept its injected servers for exactly as long as nobody
    // renamed it, and then lost them and its capability report to disk.
    // A capability report is a claim about THIS provider. Copying the persisted
    // verdict forward lets a stale one outlive the provider it described — a
    // chat moved from Claude to Droid would keep reporting "applied on a real
    // system-prompt channel" forever. Both rehydrate paths therefore re-derive
    // from the persisted args plus the session's provider. The fake level on
    // disk stands in for that stale record.
    // The same defect again, and this field is a tool gate: a chat that lost
    // its policy on the first update after a restart would keep running with
    // no gate at all, which is the state the policy exists to replace.
    it("keeps the permission policy and its capability across a reconstruct", async () => {
      const { service } = createService();
      const session = await service.createSession({
        laneId: "lane-1",
        provider: "claude",
        model: "sonnet",
        surface: "personal",
        sessionProfile: "light",
        permissionPolicy: {
          allowedTools: ["mcp:srv:*"],
          deniedTools: ["Bash"],
          sandboxRoot: tmpRoot,
          fallback: "ask",
        },
      } as never);

      const beforeReconstruct = readPersistedChatState(session.id);
      expect(beforeReconstruct.permissionPolicy).toEqual({
        allowedTools: ["mcp:srv:*"],
        deniedTools: ["Bash"],
        sandboxRoot: tmpRoot,
        fallback: "ask",
      });

      await service.dispose({ sessionId: session.id });
      await service.updateSession({ sessionId: session.id, title: "Reopened gated chat" });

      const afterReconstruct = readPersistedChatState(session.id);
      expect(afterReconstruct.permissionPolicy).toEqual({
        allowedTools: ["mcp:srv:*"],
        deniedTools: ["Bash"],
        sandboxRoot: tmpRoot,
        fallback: "ask",
      });
      // "ask" on Claude is best-effort: the tool lists are applied by the CLI,
      // but the ask verdict needs the Agent SDK prompt, which ADE does not own.
      expect(afterReconstruct.permissionCapability).toMatchObject({ level: "best-effort" });

      await expect(service.getSessionSummary(session.id)).resolves.toMatchObject({
        permissionPolicy: { fallback: "ask", deniedTools: ["Bash"] },
        permissionCapability: { level: "best-effort" },
      });
    });

    it("rejects chat creation when the selected lane worktree is unavailable", async () => {
      const { service, laneService } = createService();
      laneService.getLaneBaseAndBranch.mockReturnValue({
        baseRef: "main",
        branchRef: "feature/test",
        worktreePath: path.join(tmpRoot, "missing-lane"),
        laneType: "feature",
      });

      await expect(service.createSession({
        laneId: "lane-1",
        provider: "opencode",
        model: "",
        modelId: "opencode/anthropic/claude-sonnet-5",
      })).rejects.toThrow(/worktree is unavailable/i);
    });
  });

  describe("launchHeadless", () => {
    it("creates a session and fires the kickoff turn fire-and-forget without a mounted pane", async () => {
      const send = vi.fn().mockResolvedValue(undefined);
      vi.mocked(claudeSdkCreateSessionCompat).mockReturnValue({
        send,
        stream: vi.fn(() => (async function* () {
          yield {
            type: "result",
            subtype: "success",
            is_error: false,
            session_id: "sdk-headless",
            usage: { input_tokens: 1, output_tokens: 1 },
          };
        })()),
        close: vi.fn(),
        sessionId: "sdk-headless",
        query: {
          setPermissionMode: vi.fn(async () => undefined),
          supportedCommands: vi.fn(async () => []),
        },
      } as any);

      const { service, sessionService } = createService();
      const session = await service.launchHeadless({
        laneId: "lane-1",
        provider: "claude",
        model: "sonnet",
        kickoffText: "Investigate the failing build and fix it.",
      });

      // createSession ran: a real session is returned and persisted, and
      // launchHeadless returned it immediately.
      expect(session).toBeDefined();
      expect(session.laneId).toBe("lane-1");
      expect(session.provider).toBe("claude");
      expect(sessionService.create).toHaveBeenCalledTimes(1);

      // The bug this fixes: with no mounted pane the kickoff never ran. Here the
      // kickoff text reaches the SDK *after* launchHeadless already resolved,
      // proving runSessionTurn fired fire-and-forget in the background.
      await vi.waitFor(() => {
        const payload = send.mock.calls
          .map((call) => String(call[0] ?? ""))
          .find((text) => text.includes("Investigate the failing build and fix it."));
        expect(payload).toBeTruthy();
      });
    });

    it("emits a persisted error when kickoff validation fails after the durable session is created", async () => {
      const events: AgentChatEventEnvelope[] = [];
      const { service } = createService({
        onEvent: (event: AgentChatEventEnvelope) => events.push(event),
      });

      const session = await service.launchHeadless({
        laneId: "lane-1",
        provider: "claude",
        model: "sonnet",
        kickoffText: "/login",
      });

      expect(session).toBeDefined();
      await vi.waitFor(() => {
        expect(events).toEqual(expect.arrayContaining([
          expect.objectContaining({
            sessionId: session.id,
            event: expect.objectContaining({ type: "error", message: expect.stringMatching(/login/i) }),
          }),
        ]));
      });
    });

    it("terminates and persists a failed Codex kickoff when turn/start rejects", async () => {
      const events: AgentChatEventEnvelope[] = [];
      const renameSync = vi.spyOn(fs, "renameSync");
      mockState.codexResponseOverrides.set("turn/start", {
        error: { code: -32_000, message: "turn start exploded" },
      });
      mockState.delayedCodexMethods.add("turn/start");
      const { service } = createService({
        onEvent: (event: AgentChatEventEnvelope) => events.push(event),
      });

      const session = await service.launchHeadless({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5.4",
        kickoffText: "Investigate the incident.",
      });

      await vi.waitFor(() => {
        expect(mockState.codexRequestPayloads.some((payload) => payload.method === "turn/start")).toBe(true);
      });
      renameSync.mockClear();
      mockState.flushCodexResponses();

      await waitForEvent(
        events,
        (event): event is AgentChatEventEnvelope =>
          event.sessionId === session.id
          && event.event.type === "done"
          && event.event.status === "failed",
      );

      const sessionEvents = events
        .filter((event) => event.sessionId === session.id)
        .map((event) => event.event);
      const errorIndex = sessionEvents.findIndex((event) =>
        event.type === "error" && /turn start exploded/i.test(event.message),
      );
      const failedIndex = sessionEvents.findIndex((event) =>
        event.type === "status"
        && event.turnStatus === "failed"
        && /turn start exploded/i.test(event.message ?? ""),
      );
      const doneIndex = sessionEvents.findIndex((event) =>
        event.type === "done" && event.status === "failed",
      );

      expect(errorIndex).toBeGreaterThanOrEqual(0);
      expect(failedIndex).toBeGreaterThan(errorIndex);
      expect(doneIndex).toBeGreaterThan(failedIndex);
      expect((await service.getSessionSummary(session.id))?.status).toBe("idle");
      expect(renameSync).toHaveBeenCalledWith(
        expect.stringContaining(`.${session.id}.json.tmp-`),
        expect.stringContaining(`${session.id}.json`),
      );
    });

    it("returns the session and lets a pending kickoff turn outlive the default runSessionTurn timeout", async () => {
      vi.useFakeTimers();
      try {
        const events: AgentChatEventEnvelope[] = [];
        // A turn that hangs forever would block the launch if it were awaited.
        const send = vi.fn(() => new Promise<void>(() => {}));
        vi.mocked(claudeSdkCreateSessionCompat).mockReturnValue({
          send,
          stream: vi.fn(() => (async function* () {
            await new Promise<void>(() => {});
          })()),
          close: vi.fn(),
          sessionId: "sdk-headless-pending",
          query: {
            setPermissionMode: vi.fn(async () => undefined),
            supportedCommands: vi.fn(async () => []),
          },
        } as any);

        const { service } = createService({
          onEvent: (event: AgentChatEventEnvelope) => events.push(event),
        });
        // Resolves promptly despite the hanging turn -> fire-and-forget.
        const session = await service.launchHeadless({
          laneId: "lane-1",
          provider: "claude",
          model: "sonnet",
          kickoffText: "Start the work.",
        });

        expect(session).toBeDefined();

        await vi.advanceTimersByTimeAsync(300_001);
        expect(events.find((event) =>
          event.event.type === "status" && event.event.turnStatus === "interrupted",
        )).toBeUndefined();
        expect(events.find((event) =>
          event.event.type === "error" && event.event.message.includes("Timed out waiting for session"),
        )).toBeUndefined();
      } finally {
        vi.useRealTimers();
      }
    });

    it("defaults the session to autonomous full-auto when no permission controls are supplied", async () => {
      // Map modes with the real semantics (full-auto => never / danger-full-access)
      // so the derived native codex fields prove launchHeadless defaulted the
      // session to full-auto — the only mode whose background turn never stalls
      // on a permission prompt no pane could answer.
      vi.mocked(mapPermissionToCodex).mockImplementation((mode) => {
        if (mode === "full-auto") return { approvalPolicy: "never", sandbox: "danger-full-access" };
        if (mode === "edit") return { approvalPolicy: "untrusted", sandbox: "workspace-write" };
        return { approvalPolicy: "on-request", sandbox: "read-only" };
      });

      const { service } = createService();
      const session = await service.launchHeadless({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5-codex",
        modelId: "gpt-5-codex",
        kickoffText: "Triage the incident.",
      });

      expect(session.codexApprovalPolicy).toBe("never");
      expect(session.codexSandbox).toBe("danger-full-access");
      expect(session.permissionMode).toBe("full-auto");
    });

    it("honors an explicit permissionMode supplied by the caller", async () => {
      vi.mocked(mapPermissionToCodex).mockImplementation((mode) => {
        if (mode === "full-auto") return { approvalPolicy: "never", sandbox: "danger-full-access" };
        if (mode === "edit") return { approvalPolicy: "untrusted", sandbox: "workspace-write" };
        return { approvalPolicy: "on-request", sandbox: "read-only" };
      });

      const { service } = createService();
      const session = await service.launchHeadless({
        laneId: "lane-1",
        provider: "codex",
        model: "gpt-5-codex",
        modelId: "gpt-5-codex",
        permissionMode: "edit",
        kickoffText: "Make a focused edit.",
      });

      // The caller's explicit mode wins over the full-auto default.
      expect(session.codexApprovalPolicy).toBe("untrusted");
      expect(session.codexSandbox).toBe("workspace-write");
      expect(session.permissionMode).toBe("edit");
    });

  });

  // --------------------------------------------------------------------------
  // getSessionSummary
  // --------------------------------------------------------------------------

  // --------------------------------------------------------------------------
  // getSessionCapabilities
  // --------------------------------------------------------------------------

  describe("getSessionCapabilities", () => {

    it("returns a cursor capability that lists subagents but cannot take over a transcript", async () => {
      const { service } = createService();
      const session = await service.createSession({
        laneId: "lane-1",
        provider: "cursor",
        model: "",
        modelId: "cursor/auto",
      });

      const caps = service.getSessionCapabilities({ sessionId: session.id });
      expect(caps.subagent.canList).toBe(true);
      expect(caps.subagent.canViewFullTranscript).toBe(false);
    });
  });

  // --------------------------------------------------------------------------
  // warmupModel
  // --------------------------------------------------------------------------

  // --------------------------------------------------------------------------
  // getAvailableModels
  // --------------------------------------------------------------------------

  // --------------------------------------------------------------------------
  // Session creation edge cases
  // --------------------------------------------------------------------------

  describe("session creation edge cases", () => {
    /**
     * Drives one OpenCode turn against the mocked event stream.
     *
     * Every OpenCode streaming test needs the same six steps before it can assert
     * anything: gate `streamText`, create the session, send, wait for the started
     * status, reach into the mocked session state, and wake the stream's waiters
     * after pushing events. `finish` releases the gate and settles the send.
     */

    // The CTO surface offers its operator tools only to full-tooling sessions.
    it.each([
      ["opencode", "full_tooling", "", "opencode/anthropic/claude-sonnet-5"],
      ["copilot", "fallback", "gpt-5.4", "github-copilot/gpt-5.4"],
    ] as const)("gives a new %s session the %s capability mode", async (provider, expected, model, modelId) => {
      const { service } = createService();
      const session = await service.createSession({ laneId: "lane-1", provider, model, modelId });

      expect(session.capabilityMode).toBe(expected);
      expect((await service.getSessionSummary(session.id))?.capabilityMode).toBe(expected);
    });

    /** GPT-5.4 as the inventory lists it when OpenCode also has its `-fast` sibling. */

      });

  // --------------------------------------------------------------------------
  // Session status transitions
  // --------------------------------------------------------------------------

  describe("session status transitions", () => {
    it("repairs a persisted row a liveness sweep wrongly detached, on the next turn", async () => {
      const { service, sessionService } = createService();
      const session = await service.createSession({
        laneId: "lane-1",
        provider: "claude",
        model: "",
        modelId: "anthropic/claude-sonnet-5",
      });

      // What a boot / owner-liveness reconcile does to a chat whose owner it
      // cannot see. The in-memory session stays idle, so the old
      // `status === "ended"` check never fired and the row stayed `detached`
      // forever — the sidebar reads that as "Ended".
      const persisted = mockState.sessions.get(session.id);
      persisted.status = "detached";
      persisted.endedAt = "2026-03-17T00:20:00.000Z";

      await service.sendMessage({ sessionId: session.id, text: "still here" });

      expect(sessionService.reopen).toHaveBeenCalledWith(session.id);
      expect(mockState.sessions.get(session.id)).toEqual(expect.objectContaining({
        status: "running",
        endedAt: null,
      }));
    });
  });

  // The account registry lives under the test's own temp home: `os.homedir()`
  // is pinned there, and the harness pins ADE_HOME beside it.
  describe("provider account pinning", () => {
    it("records the account a new chat starts on, and keeps it when the default changes", async () => {
      const accounts = getMachineProviderInstanceStore();
      const work = accounts.create({ provider: "claude", label: "Work" }).instance;
      const { service } = createService();

      const before = await service.createSession({ laneId: "lane-1", provider: "claude", model: "sonnet" });
      expect((await service.getSessionSummary(before.id))?.instanceId).toBe("claude");

      accounts.setDefault(work.id);
      const after = await service.createSession({ laneId: "lane-1", provider: "claude", model: "sonnet" });

      expect((await service.getSessionSummary(after.id))?.instanceId).toBe(work.id);
      // The chat started before the switch stays on the account it began on.
      expect((await service.getSessionSummary(before.id))?.instanceId).toBe("claude");
    });

    // An account is named by its email, and `ade usage limits` lists logins
    // from other machines too. An email this computer does not hold must not
    // quietly start the chat on whatever the default account is.
    it("refuses an account email this computer does not hold, and keeps the old fallback for an unknown id", async () => {
      const { service } = createService();

      await expect(service.createSession({
        laneId: "lane-1",
        provider: "claude",
        model: "sonnet",
        instanceId: "elsewhere@example.com",
      })).rejects.toThrow(/No Claude account elsewhere@example\.com/);
      expect(await service.listSessions()).toHaveLength(0);

      const byId = await service.createSession({ laneId: "lane-1", provider: "claude", model: "sonnet", instanceId: "removed-account" });
      expect((await service.getSessionSummary(byId.id))?.instanceId).toBe("claude");
    });

    it("starts a Claude chat with its own account's subagent cache choice, and no other account's", async () => {
      const accounts = getMachineProviderInstanceStore();
      const work = accounts.create({ provider: "claude", label: "Work" }).instance;
      accounts.setProviderSettings("claude", { subagentPromptCacheTtl: "1h" }, work.id);
      vi.mocked(claudeSdkCreateSessionCompat).mockReturnValue(claudeSdkSession("sdk-session-account-cache") as any);
      const { service } = createService();
      const envOfLaunch = (index: number) =>
        (vi.mocked(claudeSdkCreateSessionCompat).mock.calls[index]?.[0] as { env?: NodeJS.ProcessEnv } | undefined)?.env;

      await service.createSession({ laneId: "lane-1", provider: "claude", model: "sonnet", instanceId: work.id });
      await vi.waitFor(() => expect(claudeSdkCreateSessionCompat).toHaveBeenCalledTimes(1));
      expect(envOfLaunch(0)?.CLAUDE_CONFIG_DIR).toBe(work.configHome);
      expect(envOfLaunch(0)?.CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL).toBe("1h");

      await service.createSession({ laneId: "lane-1", provider: "claude", model: "sonnet" });
      await vi.waitFor(() => expect(claudeSdkCreateSessionCompat).toHaveBeenCalledTimes(2));
      expect(envOfLaunch(1), "the default account's launch has an env").toBeTruthy();
      expect(envOfLaunch(1)?.CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL).toBeUndefined();
    });

    it("moves a chat onto the new provider's default account when it switches provider", async () => {
      const accounts = getMachineProviderInstanceStore();
      const work = accounts.create({ provider: "claude", label: "Work" }).instance;
      const { service } = createService();
      const created = await service.createSession({
        laneId: "lane-1",
        provider: "claude",
        model: "sonnet",
        instanceId: work.id,
      });
      expect((await service.getSessionSummary(created.id))?.instanceId).toBe(work.id);

      await service.updateSession({ sessionId: created.id, modelId: "gpt-5.4" as never });

      const summary = await service.getSessionSummary(created.id);
      expect(summary?.provider).toBe("codex");
      expect(summary?.instanceId).toBe("codex");
    });
  });
});
