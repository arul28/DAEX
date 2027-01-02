import {
  AgentChatEventEnvelope,
  createService,
  mockState,
  runGit,
  turnDiffMockState,
} from "./agentChatService.testHarness";
import { describe, expect, it, vi } from "vitest";
import { planGitFileRewind } from "./gitFileRewindPlan";
import { deriveRewindDiffSummaries } from "../../../renderer/components/chat/rewindFilesPreview";

describe("turn diff capture", () => {
  it("awaits the per-turn HEAD and fingerprint before emitting a fast completion summary", async () => {
    let releaseBeforeTree!: (tree: Map<string, string>) => void;
    const beforeTree = new Promise<Map<string, string>>((resolve) => {
      releaseBeforeTree = resolve;
    });
    const expectedTree = new Map([["pre-existing.ts", "1:1"]]);
    const collectSummary = vi.fn(async (args: { beforeTree?: Map<string, string> | null }) => (
      args.beforeTree
        ? {
            files: [{ path: "turn.ts", additions: 1, deletions: 0, status: "A" as const }],
            totalAdditions: 1,
            totalDeletions: 0,
          }
        : null
    ));
    turnDiffMockState.beforeTreeGates = [Promise.resolve(new Map()), beforeTree];
    turnDiffMockState.collectSummary = collectSummary;
    const head = Promise.withResolvers<Awaited<ReturnType<typeof runGit>>>();
    vi.mocked(runGit).mockImplementation(async (args) => args.join(" ") === "rev-parse HEAD"
      ? head.promise
      : { stdout: "", stderr: "", exitCode: 0 });

    const events: AgentChatEventEnvelope[] = [];
    const { service, sessionService } = createService({
      onEvent: (event: AgentChatEventEnvelope) => events.push(event),
    });
    const session = await service.createSession({
      laneId: "lane-1",
      provider: "codex",
      model: "gpt-5.4",
    });
    await service.sendMessage({
      sessionId: session.id,
      text: "Make a quick change.",
    }, { awaitDispatch: true });
    await vi.waitFor(() => {
      expect(mockState.codexRequestPayloads.some((payload) => payload.method === "turn/start")).toBe(true);
    });

    mockState.emitCodexPayload({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { turn: { id: "turn-1", status: "completed" } },
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(collectSummary).not.toHaveBeenCalled();

    head.resolve({ stdout: "head-sha\n", stderr: "", exitCode: 0 });
    await vi.waitFor(() => expect(sessionService.setHeadShaEnd).toHaveBeenCalledWith(session.id, "head-sha"));
    expect(collectSummary).not.toHaveBeenCalled();
    releaseBeforeTree(expectedTree);
    await vi.waitFor(() => {
      expect(collectSummary).toHaveBeenCalledTimes(1);
    });
    expect(collectSummary.mock.calls[0]?.[0].beforeTree).toEqual(expectedTree);
    await vi.waitFor(() => {
      expect(events.some((event) => event.event.type === "turn_diff_summary")).toBe(true);
    });
  });

  it.each(["overlap", "resume", "resume only", "close again"])("keeps a delayed committed diff scoped to its turn after %s", async (scenario) => {
    const release = Promise.withResolvers<void>();
    const events: AgentChatEventEnvelope[] = [];
    let count = 0;
    const collected = vi.fn(async (_args: { beforeSha: string; afterSha: string }) => {
      const first = ++count === 1;
      if (first) await release.promise;
      return {
        files: [{ path: first ? "first.ts" : "second.ts", additions: 1, deletions: 0, status: "A" as const }],
        totalAdditions: 1,
        totalDeletions: 0,
      };
    });
    turnDiffMockState.beforeTreeGates = Array.from({ length: 4 }, () => Promise.resolve(new Map<string, string>()));
    turnDiffMockState.collectSummary = collected;
    let revision = 0;
    await vi.mocked(runGit).withImplementation(async () => ({
      stdout: `head-${++revision}`, stderr: "", exitCode: 0,
    }), async () => {
      const { service } = createService({ onEvent: (event: AgentChatEventEnvelope) => events.push(event) });
      const session = await service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.4" });
      const send = async (text: string, index: number) => {
        await service.sendMessage({ sessionId: session.id, text }, { awaitDispatch: true });
        await vi.waitFor(() => expect(mockState.codexTurnCounter).toBe(index));
      };
      const complete = (id: string) => mockState.emitCodexPayload({
        jsonrpc: "2.0",
        method: "turn/completed",
        params: { turn: { id, status: "completed" } },
      });
      await send("First change", 1);
      complete("turn-1");
      await vi.waitFor(() => expect(collected).toHaveBeenCalledTimes(1));
      const first = collected.mock.calls[0]![0];
      expect(first.beforeSha).not.toBe(first.afterSha);
      if (scenario !== "overlap") {
        await service.dispose({ sessionId: session.id });
        await service.resumeSession({ sessionId: session.id });
      }
      const summaries = () => events.filter(({ event }) => event.type === "turn_diff_summary");
      if (scenario === "resume only") {
        release.resolve();
        await vi.waitFor(() => expect(summaries()).toHaveLength(1));
        expect(summaries()[0].event).toMatchObject({ turnId: "turn-1", dirtyAtStart: [] });
        expect(summaries()[0].event).not.toHaveProperty("lateForRewind");
        return;
      }
      await send("Second change", 2);
      complete("turn-2");
      await vi.waitFor(() => expect(summaries()).toHaveLength(1));
      if (scenario === "close again") await service.dispose({ sessionId: session.id });
      release.resolve();
      await vi.waitFor(() => expect(summaries()).toHaveLength(2));
      const [current, late] = summaries();
      expect(late.event).toMatchObject({ turnId: "turn-1", lateForRewind: true, files: [{ path: "first.ts" }] });
      expect(late.event).not.toHaveProperty("dirtyAtStart");
      const target: AgentChatEventEnvelope = {
        ...late,
        event: { type: "user_message", text: "Second change", messageId: "target" },
      };
      const own = planGitFileRewind({ envelopes: [target, late, current], messageId: "target", peers: () => [] });
      expect(own.targetTurnId).toBe("turn-2");
      expect(own.filesChanged).toEqual(["second.ts"]);
      expect(own.skippedFiles).toEqual([]);
      expect(deriveRewindDiffSummaries([target, late, current], { messageId: "target", timestamp: target.timestamp }))
        .toEqual([expect.objectContaining({ turnId: "turn-2" })]);

      if (late.event.type !== "turn_diff_summary" || current.event.type !== "turn_diff_summary") {
        throw new Error("Expected both turn summaries");
      }
      // Rewinding both turns must leave the first file alone even if the
      // second turn touched it from a clean starting commit.
      const earlier: AgentChatEventEnvelope = {
        ...target,
        event: { type: "user_message", text: "First change", messageId: "earlier", turnId: "turn-1" },
      };
      const overlapping = { ...current, event: { ...current.event, files: [...current.event.files, ...late.event.files] } };
      for (const order of [[late, overlapping], [overlapping, late]]) {
        const both = planGitFileRewind({
          envelopes: [earlier, target, ...order], messageId: "earlier", peers: () => [],
        });
        expect(both.filesChanged).toEqual(["second.ts"]);
        expect(both.skippedFiles).toEqual([{ path: "first.ts", reason: "unknown_start_state" }]);
      }

      // Another chat rewinding the same file must still see the late edit.
      const peer = planGitFileRewind({
        envelopes: [target, { ...late, event: { ...late.event, lateForRewind: undefined, dirtyAtStart: [] } }],
        messageId: "target",
        peers: () => [{ title: null, active: false, envelopes: () => [late] }],
      });
      expect(peer.restoreFiles).toEqual([]);
      expect(peer.skippedFiles).toEqual([{ path: "first.ts", reason: "other_chat" }]);
    });
  });
});
