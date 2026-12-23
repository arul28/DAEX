import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openFreshKvDb } from "../../../test/freshKvDb";
import { createChatEventWaitRegistry, type ChatEventWaitRegistry } from "./chatEventWaitRegistry";

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const input = { sessionId: "chat", event: "github.pr_merged", numbers: [3608, 3610], targetBranch: "main" };
const repo = "example/project";
const merge = (number: number) => ({ event: input.event, repo, number, at: new Date().toISOString(), targetBranch: "main" });

describe("one-shot chat event delivery", () => {
  let dir: string;
  let db: Awaited<ReturnType<typeof openFreshKvDb>>;
  let registry: ChatEventWaitRegistry;
  const deliver = vi.fn(async () => "delivered" as "deferred" | "delivered" | "pending");
  function start() {
    registry = createChatEventWaitRegistry({ db, projectId: "project", logger, changed() {}, deliver });
    registry.start(null);
  }

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "chat-waits-"));
    db = await openFreshKvDb(path.join(dir, "project.db"), logger);
    vi.useFakeTimers();
    deliver.mockClear();
    start();
  });
  afterEach(() => {
    registry?.dispose();
    vi.useRealTimers();
    db?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("shares arm reads and survives idle time, replay, restart and a busy owner without polling or re-waking", async () => {
    const readPr = vi.fn(async () => ({ merged: false, closed: false }));
    const arms = await Promise.all(Array.from({ length: 20 }, () => registry.arm(input, { repo, readPr })));
    expect(new Set(arms.map(w => w.id)).size).toBe(1);
    registry.signal({ ...merge(3608), repo: "elsewhere/project" });
    registry.signal({ ...merge(3608), targetBranch: "release" });
    registry.signal({ ...merge(3608), event: "github.pr_closed" });
    registry.signal(merge(9999));
    expect(registry.list()[0].matched).toEqual([]);
    registry.signal(merge(3610));
    registry.signal(merge(3610));
    registry.dispose();
    start();
    await vi.advanceTimersByTimeAsync(86_400_000);
    expect(readPr).toHaveBeenCalledTimes(2);
    expect(deliver).not.toHaveBeenCalled();
    expect(registry.filters()).toMatchObject([{ repo, numbers: [3608], targetBranch: "main" }]);
    deliver.mockResolvedValueOnce("deferred");
    registry.signal(merge(3608));
    await vi.advanceTimersByTimeAsync(0);
    expect(registry.list()[0].status).toBe("ready");
    registry.signal(merge(3608));
    registry.onTurnFinished(input.sessionId);
    await vi.advanceTimersByTimeAsync(0);
    expect(deliver).toHaveBeenCalledTimes(2);
    expect(registry.list()).toEqual([]);
    expect(registry.list({ includeHistory: true })[0].status).toBe("delivered");
    await expect(registry.arm({ ...input, prompt: "repeat" }, { repo, readPr })).rejects.toThrow();
    expect(readPr).toHaveBeenCalledTimes(2);
  });

  it.each(["during dispatch", "during login"])("keeps recovery across a deferred handoff after a crash %s", async (stage) => {
    await registry.arm({ ...input, numbers: [3608] }, { repo });
    deliver.mockImplementationOnce(async () => {
      if (stage === "during login") return "pending";
      registry.dispose(); // Exit before the original owner can commit delivery.
      return "delivered";
    });
    registry.signal(merge(3608));
    await vi.advanceTimersByTimeAsync(0);
    if (stage === "during login") {
      expect(registry.list()[0]?.status).toBe("delivering");
      registry.dispose(); // Exit before the transcript receipt.
    }
    start();
    deliver.mockResolvedValueOnce("deferred");
    await vi.advanceTimersByTimeAsync(240_000);
    expect(deliver).toHaveBeenNthCalledWith(3, expect.objectContaining({ sessionId: input.sessionId }), true);
    expect(registry.list()).toEqual([]);
  });

  it("keeps a Linear match during setup and checks the event deadline across a restart", async () => {
    const event = "linear.comment_created";
    const at = new Date().toISOString();
    registry.bindLinear({
      prepare: async () => {},
      activate: () => {},
      resolveIssue: async () => {
        registry.signal({ event, at, issue: "different" });
        registry.signal({ event, at, issue: "resolved" });
        return "resolved";
      },
    });
    const armed = await registry.arm({ sessionId: "chat", event, issue: "ENG-123" }, {});
    expect(armed.status).toBe("ready");
    await vi.advanceTimersByTimeAsync(0);
    expect(deliver).toHaveBeenCalledTimes(1);
    const wait = await registry.arm({ sessionId: "chat", event, timeoutSeconds: 10 }, {});
    registry.dispose();
    await vi.advanceTimersByTimeAsync(60_000);
    start();
    const brief = await registry.arm({ sessionId: "another", event, timeoutSeconds: 1 }, {});
    await vi.advanceTimersByTimeAsync(1_000);
    expect(registry.list({ sessionId: brief.sessionId })).toEqual([]);
    expect(registry.signal({ event, at: wait.expiresAt })).toBe(false);
    expect(registry.signal({ event, at })).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(deliver).toHaveBeenCalledTimes(2);
  });

  it.each([10_001, 60_000])("keeps both pages of a pre-deadline merge after a %i ms freeze", async (freezeMs) => {
    const wait = await registry.arm({ ...input, timeoutSeconds: 10 }, { repo });
    const first = merge(3608);
    const second = merge(3610);
    // The relay beats both the frozen timeout and the host wake notification.
    vi.setSystemTime(Date.now() + freezeMs);
    expect(registry.signal(first)).toBe(true);
    await vi.advanceTimersByTimeAsync(100);
    expect(registry.list()[0]?.matched).toEqual([3608]);
    registry.rearmAfterFreeze();
    expect(registry.signal({ ...second, at: wait.expiresAt })).toBe(false);
    expect(registry.signal(second)).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it("counts a merge racing the initial state read only once", async () => {
    const wait = await registry.arm(input, { repo, readPr: async number => {
      registry.signal(merge(3608));
      return { merged: number === 3610, closed: true, targetBranch: "main" };
    } });
    expect(wait.matched).toEqual([3608, 3610]);
    await vi.advanceTimersByTimeAsync(0);
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it("repairs only waits that predate the retained history of a numeric cursor", async () => {
    registry.dispose();
    const recoverPr = vi.fn(async () => ({ closed: true, merged: true, targetBranch: "main" }));
    registry = createChatEventWaitRegistry({ db, projectId: "project", logger, changed() {}, deliver, recoverPr });
    registry.start(null);
    await registry.arm({ ...input, numbers: [1] }, { repo });
    await vi.advanceTimersByTimeAsync(2 * 86_400_000);
    await registry.arm({ ...input, numbers: [2] }, { repo });
    await registry.reconcile(repo, "seq:9", Date.now() - 86_400_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(recoverPr.mock.calls).toEqual([[repo, 1]]);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(registry.filters()).toMatchObject([{ numbers: [2] }]);
  });

  it("repairs a cursor gap without dropping a matched closure while its chat is busy", async () => {
    registry.dispose();
    const recoverPr = vi.fn(async () => ({ closed: true, merged: false, targetBranch: "main" }));
    registry = createChatEventWaitRegistry({ db, projectId: "project", logger, changed() {}, deliver, recoverPr });
    registry.start(null);
    const close = { ...input, numbers: [1], event: "github.pr_closed", timeoutSeconds: 1 };
    await registry.arm(close, { repo });
    deliver.mockResolvedValueOnce("deferred");
    recoverPr.mockRejectedValueOnce(new Error("GitHub unavailable"));
    await expect(registry.reconcile(repo)).rejects.toThrow("GitHub unavailable");
    await registry.reconcile(repo);
    await vi.advanceTimersByTimeAsync(65_000);
    expect(registry.list({ includeHistory: true })[0].status).toBe("delivered");
    await expect(registry.arm(close, { repo, readPr: recoverPr })).rejects.toThrow();
    expect(recoverPr).toHaveBeenCalledTimes(2);
  });

  it("repairs other candidates before retrying only missing PRs on a relay gap", async () => {
    registry.dispose();
    const recoverPr = vi.fn(async (_repo: string, number: number) => {
      if (number === 1) throw new Error("offline");
      return { closed: number === 2, merged: number === 2, targetBranch: "main" };
    });
    registry = createChatEventWaitRegistry({ db, projectId: "project", logger, changed() {}, deliver, recoverPr });
    registry.start(null);
    await registry.arm({ ...input, match: "any", numbers: [1, 2] }, { repo });
    await registry.arm({ ...input, numbers: [1, 3] }, { repo });
    await expect(registry.reconcile(repo)).rejects.toThrow("offline");
    await expect(registry.reconcile(repo)).rejects.toThrow("offline");
    await registry.reconcile(repo);
    await vi.advanceTimersByTimeAsync(0);
    expect(recoverPr).toHaveBeenCalledTimes(5);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(registry.list()).toHaveLength(0);
  });

  it("isolates private callbacks, removes expired endpoints and refuses cancellation by another chat", async () => {
    const retireEndpoint = vi.fn(async () => true);
    registry.start({ createEndpoint: async () => ({
      hookId: "hook", url: "https://example.test/private", route: null, localUrl: null, ownedHere: true,
      setupError: null, createdAt: null, rotatedAt: null, lastDeliveryAt: null,
    }), retireEndpoint });
    const wait = await registry.arm({ sessionId: "owner", event: "webhook", timeoutSeconds: 10 }, {});
    expect(wait.webhookUrl).toBeTruthy();
    expect(JSON.stringify(registry.list())).not.toContain("/private");
    expect(() => registry.cancel({ id: wait.id, sessionId: "another" })).toThrow();
    expect(registry.signal({ event: "webhook", at: wait.createdAt, hookId: "other" })).toBe(false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(retireEndpoint.mock.calls).toEqual([["hook"]]);
    expect(registry.list()).toEqual([]);
    expect(deliver).not.toHaveBeenCalled();
  });
});
