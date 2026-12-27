import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCrossScopeChats, type CrossScopeChatsDeps } from "./crossScopeChats";
import {
  configureExternalChatStore,
  rememberChildWakeToken,
  rememberExternalChat,
  type ExternalParentWake,
} from "../../../../desktop/src/main/services/chat/externalChats";
import { mirroredChildCardItemId } from "../../../../desktop/src/main/services/chat/scoutMirroredChildCards";
import { resolveAdeLayout } from "../../../../desktop/src/shared/adeLayout";
import { withSyncFileLock } from "../../../../desktop/src/main/services/state/syncFileLock";
import { ChatMoveInFlightError, MovedAwayChatError } from "../../../../desktop/src/shared/crossMachineMoveLock";

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60_000;
const req = {
  requestId: "req-1",
  itemId: "item-1",
  source: "claude",
  kind: "approval",
  blocking: true,
  canProceedWithoutAnswer: false,
  questions: [],
} as never;

function fakeRuntime(ids: string[], deliver: (w: { parentSessionId: string }) => Promise<string> = async () => "delivered") {
  const chats = {
    deliverExternalChildCompletion: vi.fn(deliver),
    noteExternalParentUnreachable: vi.fn(),
    noteForwardUndelivered: vi.fn(),
    startupReportStands: vi.fn((_child: { childSessionId: string }) => true),
    receiveExternalChildPendingInput: vi.fn(),
    respondToInput: vi.fn(async () => undefined),
  };
  const runtime = {
    agentChatService: {
      permissionLevelOf: (id: string) => (ids.includes(id) ? "full-auto" : null),
      ...chats,
    },
  };
  return { runtime: runtime as never, chats };
}

function remoteWake(parentChatSessionId: string, childSessionId: string, wakeToken: string, childTurnId = "t-1") {
  return {
    parentChatSessionId,
    wakeToken,
    wake: {
      childSessionId,
      childTitle: "Child",
      childProvider: "claude",
      spawnKind: "subagent" as const,
      resultStatus: "completed" as const,
      wakeText: "done",
      spawnCompletion: { childSessionId, childTurnId, status: "completed" as const },
    },
  };
}

function remoteOpenCard(parentChatSessionId: string, childSessionId: string, wakeToken: string, childItemId = "item-hb") {
  return {
    parentChatSessionId,
    wakeToken,
    fromMachineKey: "mk-1",
    card: {
      kind: "open",
      childSessionId,
      childItemId,
      eventKind: "tool_call",
      description: "Approve?",
      request: req,
    },
  };
}

function localCard(parentSessionId: string, childItemId: string) {
  return {
    kind: "open" as const,
    parentSessionId,
    childSessionId: "child-local",
    childProjectRoot: "/projects/b",
    childItemId,
    eventKind: "tool_call" as const,
    description: "Approve?",
    request: req,
  };
}

function localWake(parentSessionId: string, childTurnId: string): ExternalParentWake {
  return {
    parentSessionId,
    childSessionId: "child-local",
    childTitle: "Child",
    childProvider: "claude",
    spawnKind: "subagent",
    resultStatus: "completed",
    summary: "done",
    spawnCompletion: { childSessionId: "child-local", childTitle: "Child", spawnKind: "subagent", status: "completed", childTurnId },
    wakeText: "done",
    childProjectRoot: "/projects/b",
  };
}

type StoredTombstone = { parentSessionId: string; deletedAt: number; clearedAt?: number };

function readStoredTombstones(stateDir: string): StoredTombstone[] {
  return JSON.parse(fs.readFileSync(path.join(stateDir, "deleted-parents.json"), "utf8")) as StoredTombstone[];
}

const dirs: string[] = [];
afterEach(() => {
  configureExternalChatStore(null);
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function createBrain(options: {
  stateDir?: string;
  projects?: Array<{ projectId: string; rootPath: string }>;
  personalChatScope?: CrossScopeChatsDeps["personalChatScope"];
  isOpenBlocked?: (projectId: string) => boolean;
  scopeGet?: (projectId: string) => Promise<{ runtime: ReturnType<typeof fakeRuntime>["runtime"] }>;
  scopeGetIfBooted?: (projectId: string) => Promise<{ runtime: ReturnType<typeof fakeRuntime>["runtime"] }> | null;
  deliverRemoteCard?: CrossScopeChatsDeps["deliverRemoteCard"];
  logger?: CrossScopeChatsDeps["logger"];
  now?: () => number;
}) {
  const stateDir = options.stateDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "ade-tombstones-"));
  if (!options.stateDir) dirs.push(stateDir);
  configureExternalChatStore(path.join(stateDir, "external-chats.json"));
  let clock = 1_000_000;
  const service = createCrossScopeChats({
    projectRegistry: { list: () => options.projects ?? [{ projectId: "proj-a", rootPath: path.join(stateDir, "proj-a") }] },
    scopeRegistry: {
      get: options.scopeGet ?? (async () => ({ runtime: fakeRuntime([]).runtime })),
      getIfBooted: options.scopeGetIfBooted ?? (() => null),
      isOpenBlocked: options.isOpenBlocked ?? (() => false),
    },
    personalChatScope: options.personalChatScope ?? null,
    botsScope: null,
    deliverRemote: null,
    deliverRemoteCard: options.deliverRemoteCard ?? null,
    callRemote: null,
    cancelCloudLaunch: null,
    ...(options.logger ? { logger: options.logger } : {}),
    stateDir,
    now: options.now ?? (() => clock),
  });
  return { service, stateDir, advance: (ms: number) => { clock += ms; } };
}

describe("cross-scope deleted-parent tombstones", () => {
  it("persists tombstones across restarts, recovers from an unreadable startup file, clamps future skew, expires after 30d, and returns pending for unbooted on-disk parents", async () => {
    let nowMs = 1_000_000;
    const projDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-tomb-proj-"));
    dirs.push(projDir);
    const { service, stateDir } = createBrain({
      projects: [{ projectId: "proj-a", rootPath: projDir }],
      now: () => nowMs,
    });
    service.recordRemoteChild({
      parentChatSessionId: "lead-del",
      parentScope: { kind: "project", projectId: "proj-a" },
      childSessionId: "child-1",
      machineKey: "mk-1",
      machineName: "M1",
      wakeToken: "tok-1",
    });
    service.router.pruneMirroredCardsForDeletedParents?.(["lead-del"]);
    service.stop();

    // Restart preserves persisted tombstone against remote and local opens.
    const restarted = createBrain({
      stateDir,
      projects: [{ projectId: "proj-a", rootPath: projDir }],
      now: () => nowMs,
    }).service;
    expect(await restarted.acceptRemoteWake(remoteOpenCard("lead-del", "child-1", "tok-1"))).toBe("parent_gone");
    restarted.router.mirrorChildPendingInput?.(localCard("lead-del", "item-local-1"));
    expect(restarted.router.collectExternalChildPendingInputs?.("lead-del")).toEqual([]);

    // Unbooted project with a readable transcript on disk returns "pending" instead of destroying the card.
    const txDir = resolveAdeLayout(projDir).chatTranscriptsDir;
    fs.mkdirSync(txDir, { recursive: true });
    fs.writeFileSync(path.join(txDir, "lead-del.jsonl"), "{}\n");
    expect(await restarted.acceptRemoteWake(remoteOpenCard("lead-del", "child-1", "tok-1"))).toBe("pending");
    fs.rmSync(path.join(txDir, "lead-del.jsonl"));
    expect(await restarted.acceptRemoteWake(remoteOpenCard("lead-del", "child-1", "tok-1"))).toBe("parent_gone");
    restarted.stop();

    // Startup unreadable file retries once readable, and future-dated records clamp to now() so they expire in 30d.
    const retryDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-tomb-retry-"));
    dirs.push(retryDir);
    const tombPath = path.join(retryDir, "deleted-parents.json");
    fs.mkdirSync(tombPath); // EISDIR on macOS/Linux/Windows -> unreadable at startup.
    const logger = { info: vi.fn(), warn: vi.fn() };
    const retrySvc = createBrain({ stateDir: retryDir, logger, now: () => nowMs }).service;
    expect(logger.warn).toHaveBeenCalledWith("cross_scope_chats.deleted_parents_load_failed", expect.any(Object));
    fs.rmdirSync(tombPath);
    fs.writeFileSync(tombPath, JSON.stringify([{ parentSessionId: "lead-future", deletedAt: nowMs + 365 * 24 * 60 * 60_000 }]));
    retrySvc.router.mirrorChildPendingInput?.(localCard("lead-future", "item-f1"));
    expect(retrySvc.router.collectExternalChildPendingInputs?.("lead-future")).toEqual([]);
    // Because the +1yr timestamp clamped to `nowMs`, advancing 30d expires it cleanly.
    nowMs += THIRTY_DAYS_MS;
    retrySvc.router.mirrorChildPendingInput?.(localCard("lead-future", "item-f2"));
    expect(retrySvc.router.collectExternalChildPendingInputs?.("lead-future")).toHaveLength(1);
    retrySvc.stop();
  });

  it("converges tombstones and heals across sibling brains without resurrection, preserves newer deletes, handles backward clock skew, and supports frozen-clock re-deletes", async () => {
    let clockA = 2_000_000;
    let clockB = 2_000_000;
    const liveRt = fakeRuntime(["lead-shared"]);
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-tomb-siblings-"));
    dirs.push(stateDir);
    const brainA = createBrain({
      stateDir,
      scopeGetIfBooted: () => Promise.resolve({ runtime: liveRt.runtime }),
      now: () => clockA,
    }).service;
    const brainB = createBrain({ stateDir, now: () => clockB }).service;

    // Brain A deletes lead-shared; Brain B loads it via file-stamp sync and never revives cards.
    brainA.router.pruneMirroredCardsForDeletedParents?.(["lead-shared"]);
    brainB.router.mirrorChildPendingInput?.(localCard("lead-shared", "item-b-blocked"));
    expect(brainB.router.collectExternalChildPendingInputs?.("lead-shared")).toEqual([]);

    // Step clock A backward before healing: heal stamps observed deletedAt, so it still succeeds immediately.
    clockA -= 5_000;
    brainA.router.mirrorChildPendingInput?.(localCard("lead-shared", "item-a-heal"));
    await vi.waitFor(() => expect(brainA.router.collectExternalChildPendingInputs?.("lead-shared")).toHaveLength(1));

    // Brain B still had lead-shared loaded; saving an unrelated delete must NOT resurrect lead-shared.
    brainB.router.pruneMirroredCardsForDeletedParents?.(["lead-other"]);
    const storedAfterB = readStoredTombstones(stateDir);
    const sharedRec = storedAfterB.find((r) => r.parentSessionId === "lead-shared");
    expect(sharedRec?.clearedAt).toBeGreaterThanOrEqual(sharedRec?.deletedAt ?? Infinity);
    expect(storedAfterB.find((r) => r.parentSessionId === "lead-other")?.clearedAt).toBeUndefined();

    // Restart sees lead-shared stayed healed while lead-other stays tombstoned.
    const fresh = createBrain({ stateDir, now: () => clockB }).service;
    fresh.router.mirrorChildPendingInput?.(localCard("lead-shared", "item-fresh-ok"));
    fresh.router.mirrorChildPendingInput?.(localCard("lead-other", "item-fresh-blocked"));
    expect(fresh.router.collectExternalChildPendingInputs?.("lead-shared")).toHaveLength(1);
    expect(fresh.router.collectExternalChildPendingInputs?.("lead-other")).toEqual([]);

    // Re-deleting lead-shared at the exact same frozen clock timestamp beats the prior clearedAt.
    brainB.router.pruneMirroredCardsForDeletedParents?.(["lead-shared"]);
    const redeleted = readStoredTombstones(stateDir).find((r) => r.parentSessionId === "lead-shared");
    expect(redeleted?.clearedAt).toBeUndefined();
    expect(redeleted?.deletedAt).toBeGreaterThan(sharedRec!.clearedAt!);

    // Stale heal on Brain A (observed old gen/deletedAt) never erases Brain B's newer delete at a higher clock.
    const staleDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-tomb-newer-"));
    dirs.push(staleDir);
    let sharedClock = 3_000_000;
    let resolveLocate: (() => void) | null = null;
    const raceRt = fakeRuntime(["lead-race"]);
    const slowA = createBrain({
      stateDir: staleDir,
      scopeGetIfBooted: () => new Promise((resolve) => {
        resolveLocate = () => resolve({ runtime: raceRt.runtime });
      }),
      now: () => sharedClock,
    }).service;
    const fastB = createBrain({ stateDir: staleDir, now: () => sharedClock }).service;
    slowA.router.pruneMirroredCardsForDeletedParents?.(["lead-race"]);
    slowA.router.mirrorChildPendingInput?.(localCard("lead-race", "item-slow"));
    await vi.waitFor(() => expect(resolveLocate).not.toBeNull());
    // While slowA's locateChat is suspended, fastB re-deletes lead-race at a newer timestamp.
    sharedClock += 20_000;
    fastB.router.pruneMirroredCardsForDeletedParents?.(["lead-race"]);
    sharedClock += 5_000;
    resolveLocate!();
    await new Promise((resolve) => setImmediate(resolve));
    expect(readStoredTombstones(staleDir).find((r) => r.parentSessionId === "lead-race")?.clearedAt).toBeUndefined();
    expect(slowA.router.collectExternalChildPendingInputs?.("lead-race")).toEqual([]);

    // Future-dated records preserve raw LWW timestamps across advancing clocks (heal -> re-delete -> sibling save).
    const futureDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-tomb-future-lww-"));
    dirs.push(futureDir);
    let fClock = 5_000_000;
    const futureTs = fClock + 10 * 24 * 60 * 60_000;
    fs.writeFileSync(path.join(futureDir, "deleted-parents.json"), JSON.stringify([{ parentSessionId: "lead-fut", deletedAt: futureTs }]));
    const futA = createBrain({ stateDir: futureDir, now: () => fClock }).service;
    const futB = createBrain({ stateDir: futureDir, now: () => fClock }).service;
    fClock += 1_000;
    futA.router.clearDeletedParent?.("lead-fut");
    expect(readStoredTombstones(futureDir).find((r) => r.parentSessionId === "lead-fut")).toEqual({
      parentSessionId: "lead-fut",
      deletedAt: futureTs,
      clearedAt: futureTs,
    });
    fClock += 1_000;
    futB.router.pruneMirroredCardsForDeletedParents?.(["lead-fut"]);
    expect(readStoredTombstones(futureDir).find((r) => r.parentSessionId === "lead-fut")).toEqual({
      parentSessionId: "lead-fut",
      deletedAt: futureTs + 1,
    });
    fClock += 1_000;
    futA.router.pruneMirroredCardsForDeletedParents?.(["lead-unrelated"]);
    expect(readStoredTombstones(futureDir).find((r) => r.parentSessionId === "lead-fut")).toEqual({
      parentSessionId: "lead-fut",
      deletedAt: futureTs + 1,
    });
    futA.stop();
    futB.stop();
    brainA.stop();
    brainB.stop();
    fresh.stop();
    slowA.stop();
    fastB.stop();
  });

  it("flushes dirty tombstone writes on stop after lock contention and sets aside corrupt deleted-parents.json files", () => {
    const logger = { info: vi.fn(), warn: vi.fn() };
    const { service, stateDir } = createBrain({ logger });
    service.router.pruneMirroredCardsForDeletedParents?.(["lead-lock"]);
    expect(readStoredTombstones(stateDir).map((r) => r.parentSessionId)).toEqual(["lead-lock"]);

    // Hold the real lock so clearDeletedParent's save times out, then release before stop().
    const lockPath = path.join(stateDir, "deleted-parents.json.lock");
    withSyncFileLock(lockPath, () => {
      service.router.clearDeletedParent?.("lead-lock");
    });
    expect(readStoredTombstones(stateDir)[0]?.clearedAt).toBeUndefined();
    service.stop();
    expect(readStoredTombstones(stateDir)[0]?.clearedAt).toBe(readStoredTombstones(stateDir)[0]?.deletedAt);

    // Corrupt file on disk is set aside as `.corrupt-*` under lock and rewritten fresh.
    const corruptDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-tomb-corrupt-"));
    dirs.push(corruptDir);
    fs.writeFileSync(path.join(corruptDir, "deleted-parents.json"), "{not-valid-json");
    const corruptLogger = { info: vi.fn(), warn: vi.fn() };
    const corruptSvc = createBrain({ stateDir: corruptDir, logger: corruptLogger }).service;
    corruptSvc.router.pruneMirroredCardsForDeletedParents?.(["lead-fresh"]);
    expect(corruptLogger.warn).toHaveBeenCalledWith("cross_scope_chats.deleted_parents_file_corrupt", { setAside: true });
    expect(fs.readdirSync(corruptDir).some((name) => name.startsWith("deleted-parents.json.corrupt-"))).toBe(true);
    expect(readStoredTombstones(corruptDir).map((r) => r.parentSessionId)).toEqual(["lead-fresh"]);
    corruptSvc.stop();
  });

  it("guards deliverLocally and deliverInScope against concurrent deletes (including delivered) while healing clean deliveries", async () => {
    const liveRt = fakeRuntime(["lead-local", "lead-scoped"]);
    let mode: "delete_delivered" | "redelete_delivered" | "gone" | "failed" | "delivered" = "delete_delivered";
    const { service, stateDir } = createBrain({
      projects: [{ projectId: "proj-a", rootPath: "/projects/b" }],
      scopeGetIfBooted: () => Promise.resolve({ runtime: liveRt.runtime }),
      scopeGet: async () => ({ runtime: liveRt.runtime }),
    });
    service.recordRemoteChild({
      parentChatSessionId: "lead-local",
      parentScope: { kind: "project", projectId: "proj-a" },
      childSessionId: "child-r",
      machineKey: "mk-1",
      machineName: "M1",
      wakeToken: "tok-r",
    });
    liveRt.chats.deliverExternalChildCompletion.mockImplementation(async (w: { parentSessionId: string }) => {
      if (mode === "delete_delivered" || mode === "redelete_delivered") {
        service.router.pruneMirroredCardsForDeletedParents?.([w.parentSessionId]);
        return "delivered";
      }
      if (mode === "gone") return "parent_gone";
      if (mode === "failed") return "failed";
      return "delivered";
    });

    const isTombstonedOnDisk = (id: string) => {
      const rec = readStoredTombstones(stateDir).find((r) => r.parentSessionId === id);
      return rec !== undefined && rec.clearedAt === undefined;
    };

    // 1. Un-tombstoned parent deleted mid-delivery that still returned "delivered": tombstone must NOT be cleared.
    mode = "delete_delivered";
    expect(await service.acceptRemoteWake(remoteWake("lead-local", "child-r", "tok-r", "t-1"))).toBe("delivered");
    expect(isTombstonedOnDisk("lead-local")).toBe(true);

    // 2. Pre-existing tombstone re-deleted mid-delivery returning "delivered": newer gen must NOT be cleared.
    mode = "redelete_delivered";
    expect(await service.acceptRemoteWake(remoteWake("lead-local", "child-r", "tok-r", "t-2"))).toBe("delivered");
    expect(isTombstonedOnDisk("lead-local")).toBe(true);

    // 3. "parent_gone" and "failed" never clear an existing tombstone.
    mode = "gone";
    expect(await service.acceptRemoteWake(remoteWake("lead-local", "child-r", "tok-r", "t-3"))).toBe("parent_gone");
    expect(isTombstonedOnDisk("lead-local")).toBe(true);
    mode = "failed";
    expect(await service.acceptRemoteWake(remoteWake("lead-local", "child-r", "tok-r", "t-4"))).toBe("failed");
    expect(isTombstonedOnDisk("lead-local")).toBe(true);

    // 4. Clean "delivered" with unchanged tombstone generation heals on disk.
    mode = "delivered";
    expect(await service.acceptRemoteWake(remoteWake("lead-local", "child-r", "tok-r", "t-5"))).toBe("delivered");
    expect(isTombstonedOnDisk("lead-local")).toBe(false);

    // 5. Same race guard & heal contract on deliverInScope (queueLocal).
    mode = "delete_delivered";
    service.router.queueLocal?.(localWake("lead-scoped", "t-s1"));
    await vi.waitFor(() => expect(liveRt.chats.deliverExternalChildCompletion).toHaveBeenCalledTimes(6));
    expect(isTombstonedOnDisk("lead-scoped")).toBe(true);
    mode = "delivered";
    service.router.queueLocal?.(localWake("lead-scoped", "t-s2"));
    await vi.waitFor(() => expect(liveRt.chats.deliverExternalChildCompletion).toHaveBeenCalledTimes(7));
    expect(isTombstonedOnDisk("lead-scoped")).toBe(false);
    service.stop();
  });

  it("clears disk-only sibling tombstones explicitly via router.clearDeletedParent on same-id reopen", () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-tomb-reopen-"));
    dirs.push(stateDir);
    const brainA = createBrain({ stateDir }).service;
    const brainB = createBrain({ stateDir }).service;

    brainA.router.pruneMirroredCardsForDeletedParents?.(["lead-reopened"]);
    // Brain B never observed lead-reopened in memory before same-id reopen calls clearDeletedParent.
    brainB.router.clearDeletedParent?.("lead-reopened");
    const rec = readStoredTombstones(stateDir).find((r) => r.parentSessionId === "lead-reopened");
    expect(rec?.clearedAt).toBe(rec?.deletedAt);

    // Brain A immediately observes the healed state without resurrecting the tombstone.
    brainA.router.mirrorChildPendingInput?.(localCard("lead-reopened", "item-after-reopen"));
    expect(brainA.router.collectExternalChildPendingInputs?.("lead-reopened")).toHaveLength(1);
    brainA.stop();
    brainB.stop();
  });

  it("treats unbooted personalChatScope transcripts and unhinted open-blocked projects as pending, and detects same-tick same-size sibling writes", async () => {
    const personalRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-tomb-personal-"));
    const projRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-tomb-blocked-"));
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-tomb-unbooted-"));
    dirs.push(personalRoot, projRoot, stateDir);

    let blocked = false;
    const { service } = createBrain({
      stateDir,
      projects: [{ projectId: "proj-blocked", rootPath: projRoot }],
      isOpenBlocked: (id) => blocked && id === "proj-blocked",
      personalChatScope: {
        stateRoot: personalRoot,
        runtimeForDelivery: async () => fakeRuntime([]).runtime,
        peekRuntime: () => null,
      },
    });
    service.recordRemoteChild({
      parentChatSessionId: "lead-personal",
      parentScope: null,
      childSessionId: "child-p",
      machineKey: "mk-1",
      machineName: "M1",
      wakeToken: "tok-p",
    });
    service.router.pruneMirroredCardsForDeletedParents?.(["lead-personal"]);

    // 1. Personal-scope transcript on disk keeps remote card pending before personalChatScope boots.
    const personalTxDir = resolveAdeLayout(personalRoot).chatTranscriptsDir;
    fs.mkdirSync(personalTxDir, { recursive: true });
    fs.writeFileSync(path.join(personalTxDir, "lead-personal.jsonl"), "{}\n");
    expect(await service.acceptRemoteWake(remoteOpenCard("lead-personal", "child-p", "tok-p"))).toBe("pending");
    fs.rmSync(path.join(personalTxDir, "lead-personal.jsonl"));
    expect(await service.acceptRemoteWake(remoteOpenCard("lead-personal", "child-p", "tok-p"))).toBe("parent_gone");

    // 2. Unhinted open-blocked project keeps remote card pending instead of permanently deleting it.
    blocked = true;
    expect(await service.acceptRemoteWake(remoteOpenCard("lead-personal", "child-p", "tok-p"))).toBe("pending");
    blocked = false;

    // 3. Same-tick, same-byte-length, in-place sibling write is still detected by createFileVersionTracker.
    const tombPath = path.join(stateDir, "deleted-parents.json");
    const initial = JSON.stringify([{ parentSessionId: "lead-aaaa", deletedAt: 1_000_000 }]);
    const replacement = JSON.stringify([{ parentSessionId: "lead-bbbb", deletedAt: 1_000_000 }]);
    expect(Buffer.byteLength(initial)).toBe(Buffer.byteLength(replacement));
    fs.writeFileSync(tombPath, initial);
    const statBefore = fs.statSync(tombPath);
    // Sync initial file into memory.
    service.router.mirrorChildPendingInput?.(localCard("lead-aaaa", "item-s1"));
    expect(service.router.collectExternalChildPendingInputs?.("lead-aaaa")).toEqual([]);
    // Overwrite in-place with equal byte length and restored mtime (simulating Windows NTFS coarse tick + copy fallback).
    fs.writeFileSync(tombPath, replacement);
    fs.utimesSync(tombPath, statBefore.atime, statBefore.mtime);
    service.router.mirrorChildPendingInput?.(localCard("lead-bbbb", "item-s2"));
    expect(service.router.collectExternalChildPendingInputs?.("lead-bbbb")).toEqual([]);

    // 4. A transient read failure (e.g. Windows EBUSY/EACCES) on a settled (>2s old) sibling file must be retried on the next check.
    fs.writeFileSync(tombPath, JSON.stringify([{ parentSessionId: "lead-ebusy", deletedAt: 1_000_000 }]));
    const settledTime = new Date(Date.now() - 10_000);
    fs.utimesSync(tombPath, settledTime, settledTime);
    const origReadFileSync = fs.readFileSync;
    let failOnce = true;
    const readSpy = vi.spyOn(fs, "readFileSync").mockImplementation(((filePath: Parameters<typeof fs.readFileSync>[0], options?: Parameters<typeof fs.readFileSync>[1]) => {
      if (failOnce && filePath === tombPath) {
        failOnce = false;
        throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
      }
      return origReadFileSync.call(fs, filePath, options as never);
    }) as typeof fs.readFileSync);
    try {
      // First check hits EBUSY; next check retries the unchanged settled file and picks up lead-ebusy.
      service.router.mirrorChildPendingInput?.(localCard("lead-ebusy", "item-ebusy-1"));
      service.router.mirrorChildPendingInput?.(localCard("lead-ebusy", "item-ebusy-2"));
      expect(service.router.collectExternalChildPendingInputs?.("lead-ebusy")).toEqual([
        expect.objectContaining({ childItemId: "item-ebusy-1" }),
      ]);
    } finally {
      readSpy.mockRestore();
    }
    service.stop();
  });
});

describe("a terminal watch on another machine", () => {
  const scope = { kind: "project" as const, projectId: "proj-a" };
  function watching(options: { stateDir?: string } = {}) {
    const messageSession = vi.fn(async (_message: { clientSendId: string }): Promise<void> => undefined);
    const base = fakeRuntime(["chat-1", "scout-1"]).runtime as unknown as { agentChatService: object };
    const runtime = {
      agentChatService: { ...base.agentChatService, messageSession, getLiveness: async () => ({ status: "idle" }) },
      sessionService: { get: (id: string) => ({ id, archivedAt: null }), notifyChanged: vi.fn() },
    } as never;
    const brain = createBrain({ ...options, scopeGet: async () => ({ runtime }), scopeGetIfBooted: () => Promise.resolve({ runtime }) });
    return { ...brain, messageSession, watches: (chatSessionId: string) => brain.service.listRemoteTerminalWatches({ chatSessionId }).length };
  }
  const arm = (service: ReturnType<typeof watching>["service"]) => {
    service.createProvisionalRemoteTerminalWatch({
      grantId: "g1", wakeToken: "tok", callerChatSessionId: "chat-1", callerScope: scope, machineKey: "mk-1", machineName: "M1",
      terminalId: "term-1", match: null, armedBy: "agent", lifetimeMs: 60_000,
    });
    service.finalizeRemoteTerminalWatch({
      grantId: "g1", watchId: "w1", projectId: "p1", terminalId: "term-1", terminalTitle: "t", match: null, expiresAtMs: 1_060_000,
    });
  };
  const wake = (seq: number, finalReason: string | null = null) => ({
    wakeToken: "tok",
    terminalWatch: {
      version: 1, grantId: "g1", watchId: "w1", seq, terminalId: "term-1", terminalTitle: "t", match: null, excerpt: "out",
      omittedLines: 0, matchedLines: 0, bytesSinceWake: 3, droppedChars: 0, wakeCount: 0, finalReason, exitCode: null, mayWakeCloud: true,
    },
  });
  const moving = () => new ChatMoveInFlightError("chat-1", "Laptop");

  it("outlives a move that is only being sent, and ends once the chat has moved", async () => {
    const { service, messageSession, watches } = watching();
    arm(service);
    messageSession.mockRejectedValueOnce(moving()).mockRejectedValueOnce(moving());
    expect(await service.acceptRemoteWake(wake(1))).toBe("pending");
    expect(await service.acceptRemoteWake(wake(1, "terminal_exited"))).toBe("failed");
    expect(watches("chat-1")).toBe(1);
    // The move failed: the same wake is taken here.
    expect(await service.acceptRemoteWake(wake(1))).toBe("delivered");

    messageSession.mockRejectedValueOnce(new MovedAwayChatError("chat-1", {
      handoffId: "h1", targetMachineKey: "mk-2", targetMachineName: "Laptop", targetSessionId: "chat-2",
    }));
    expect(await service.acceptRemoteWake(wake(2))).toBe("parent_gone");
    expect(watches("chat-1")).toBe(0);
  });

  it("still says it was lost when its time ran out during a move that then failed", async () => {
    const { service, messageSession, watches, advance } = watching();
    arm(service);
    advance(121_000);
    messageSession.mockRejectedValueOnce(moving());
    await service.checkExpiredRemoteTerminalWatches();
    expect(watches("chat-1")).toBe(1);
    await service.checkExpiredRemoteTerminalWatches();
    expect(messageSession.mock.calls.map(([message]) => message.clientSendId)).toEqual(["remote-tw-lost:g1", "remote-tw-lost:g1"]);
    expect(watches("chat-1")).toBe(0);
  });

  it("keeps a change it could not save yet when the brain stops", () => {
    const { service, stateDir } = watching();
    arm(service);
    const lock = path.join(stateDir, "remote-terminal-watches.json.lock");
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, createdAt: Date.now() }));
    service.rebindRemoteChildrenParent("chat-1", "scout-1", scope);
    fs.rmSync(lock);
    service.stop();
    expect(watching({ stateDir }).watches("scout-1")).toBe(1);
  });
});

describe("a card passed on by a chat whose project closed since", () => {
  const passedId = mirroredChildCardItemId("child-local", "item-1");
  const ended = { kind: "resolved" as const, parentSessionId: "middle", childSessionId: "child-local", childItemId: "item-1", resolution: "accepted" as const };
  const passedOn = (lead: string) => ({ ...localCard(lead, passedId), childSessionId: "middle" });

  it("closes with the question at a Lead in another project, and only there", async () => {
    const lead = fakeRuntime(["lead"]);
    const { service } = createBrain({
      projects: [{ projectId: "proj-a", rootPath: "/projects/a" }, { projectId: "proj-b", rootPath: "/projects/b" }],
      scopeGetIfBooted: (projectId) => (projectId === "proj-a" ? Promise.resolve({ runtime: lead.runtime }) : null),
    });
    for (const [id, projectId] of [["lead", "proj-a"], ["middle", "proj-b"]] as const) {
      rememberExternalChat(id, { scope: { kind: "project", projectId }, machineKey: null, machineName: null, permissionLevel: null });
    }
    const { router } = service;
    router.mirrorChildPendingInput?.(localCard("middle", "item-1"));
    router.mirrorChildPendingInput?.(passedOn("lead"));
    router.mirrorChildPendingInput?.(localCard("lead", "item-own"));
    router.mirrorChildPendingInput?.(ended);
    expect(router.externalChildCardParentIds?.()).toEqual(["lead"]);
    expect(router.collectExternalChildPendingInputs?.("lead").map((card) => card.childItemId)).toEqual(["item-own"]);
    await vi.waitFor(() => expect(lead.chats.receiveExternalChildPendingInput).toHaveBeenCalledWith(
      { ...ended, parentSessionId: "lead", childSessionId: "middle", childItemId: passedId },
    ));
    service.stop();
  });

  it("closes with the question at a Lead on another computer", async () => {
    const deliverRemoteCard = vi.fn(async () => "delivered" as const);
    const { service } = createBrain({
      projects: [{ projectId: "proj-b", rootPath: "/projects/b" }],
      deliverRemoteCard,
    });
    rememberExternalChat("middle", { scope: { kind: "project", projectId: "proj-b" }, machineKey: null, machineName: null, permissionLevel: null });
    rememberExternalChat("remote:device-a:lead", { scope: null, machineKey: "mk-lead", machineName: "Mac", permissionLevel: null });
    rememberChildWakeToken("middle", "tok-middle");
    service.router.mirrorChildPendingInput?.(localCard("middle", "item-1"));
    service.router.mirrorChildPendingInput?.(passedOn("remote:device-a:lead"));
    service.router.mirrorChildPendingInput?.(ended);
    await vi.waitFor(() => expect(deliverRemoteCard).toHaveBeenLastCalledWith("mk-lead", expect.objectContaining({
      parentChatSessionId: "lead",
      card: expect.objectContaining({ kind: "resolved", childSessionId: "middle", childItemId: passedId, resolution: "accepted" }),
    })));
    service.stop();
  });

  it("keeps a startup stop for a parent elsewhere until it lands, and wakes for it only while the child's stop stands", async () => {
    const stop = (childSessionId: string): ExternalParentWake => {
      const base = localWake("lead", "turn-1");
      return {
        ...base, childSessionId, resultStatus: "stopped", routeQuietly: true, startupReport: true,
        spawnCompletion: { ...base.spawnCompletion, childSessionId, status: "stopped", restartCut: true },
      };
    };
    let answer = "pending";
    const sent: ExternalParentWake[] = [];
    const lead = fakeRuntime(["lead"], async (got) => { sent.push(got as ExternalParentWake); return answer; });
    const project = fakeRuntime(["cut", "at-work"]);
    const boot = vi.fn(async () => ({ runtime: project.runtime }));
    const brain = (projectOpen: boolean, stateDir?: string) => createBrain({
      stateDir,
      projects: [{ projectId: "project-b", rootPath: "/projects/b" }],
      personalChatScope: { runtimeForDelivery: async () => lead.runtime, peekRuntime: () => Promise.resolve(lead.runtime) } as never,
      scopeGet: boot,
      scopeGetIfBooted: () => (projectOpen ? Promise.resolve({ runtime: project.runtime }) : null),
    });
    const first = brain(true);
    rememberExternalChat("lead", { scope: { kind: "personal" }, machineKey: null, machineName: null, permissionLevel: null });
    for (const child of ["cut", "at-work", "deleted"]) first.service.router.route(stop(child));
    await first.service.pump();
    expect(sent.length).toBeGreaterThan(0);

    // The brain restarts and the child's project is not open: nobody can say, so nothing is sent.
    sent.length = 0;
    const closed = brain(false, first.stateDir);
    closed.advance(31_000);
    await closed.service.pump();
    expect(sent).toEqual([]);
    expect(boot).not.toHaveBeenCalled();

    // Open again: one child worked meanwhile, and one is deleted. Only their cards close.
    answer = "delivered";
    project.chats.startupReportStands.mockImplementation(({ childSessionId }) => childSessionId === "cut");
    const open = brain(true, first.stateDir);
    open.advance(10 * 60_000);
    await open.service.pump();
    expect(Object.fromEntries(sent.map((got) => [got.childSessionId, [got.startupReport, got.routeQuietly, got.spawnCompletion.restartCut]]))).toEqual({
      cut: [true, true, true], "at-work": [undefined, true, true], deleted: [undefined, true, true],
    });
    open.advance(60 * 60_000);
    await open.service.pump();
    expect(sent).toHaveLength(3);
  });
});
