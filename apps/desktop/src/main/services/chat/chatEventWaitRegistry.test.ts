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
  const deliver = vi.fn(async () => "delivered" as "deferred" | "delivered");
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
    await vi.advanceTimersByTimeAsync(120_000);
    expect(deliver).toHaveBeenCalledTimes(2);
    expect(registry.list()).toEqual([]);
    expect(registry.list({ includeHistory: true })[0].status).toBe("delivered");
    await expect(registry.arm({ ...input, prompt: "repeat" }, { repo, readPr })).rejects.toThrow();
    expect(readPr).toHaveBeenCalledTimes(2);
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

  it("repairs a cursor gap without dropping a matched closure while its chat is busy", async () => {
    registry.dispose();
    const recoverPr = vi.fn(async () => ({ closed: true, merged: false, targetBranch: "main" }));
    registry = createChatEventWaitRegistry({ db, projectId: "project", logger, changed() {}, deliver, recoverPr });
    registry.start(null);
    const close = { ...input, numbers: [1], event: "github.pr_closed", timeoutSeconds: 1 };
    await registry.arm(close, { repo });
    deliver.mockResolvedValueOnce("deferred");
    await registry.reconcile(repo);
    await vi.advanceTimersByTimeAsync(65_000);
    expect(registry.list({ includeHistory: true })[0].status).toBe("delivered");
    await expect(registry.arm(close, { repo, readPr: recoverPr })).rejects.toThrow();
    expect(recoverPr).toHaveBeenCalledTimes(1);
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
