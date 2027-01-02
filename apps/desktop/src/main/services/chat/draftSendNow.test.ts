import os from "node:os";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { openFreshKvDb } from "../../../test/freshKvDb";
import { projectAttachmentsDir } from "../../../shared/chatAttachmentStagingFs";
import type { AdeDb } from "../state/kvDb";
import {
  createService,
  fs,
  installClaudeResponseFixture,
  path,
} from "./agentChatService.testHarness";
import { DraftDeliveryDeferredError } from "./draftDelivery";
import {
  claimDraft,
  claimDraftForManualSend,
  claimScheduledDraft,
  createDraft,
  createDraftClaimRecovery,
  deleteDraft,
  getDraft,
  listDraftAttachmentPaths,
  listDrafts,
  listDueScheduledDrafts,
  MAX_DRAFTS,
  MAX_SCHEDULED_DRAFTS,
  setDraftStatus,
  setDraftStatusIfSending,
  updateDraft,
} from "./draftService";

const quietLogger = { debug() {}, info() {}, warn() {}, error() {} };

describe("agentChatService.sendDraftNow race guards", () => {
  let dbRoot: string;
  let db: AdeDb;

  beforeAll(async () => {
    dbRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-draft-send-now-db-"));
    fs.mkdirSync(path.join(dbRoot, ".ade", "artifacts"), { recursive: true });
    db = await openFreshKvDb(path.join(dbRoot, ".ade", "ade.db"), quietLogger as never);
  });

  beforeEach(() => {
    db.run("delete from prompt_stashes");
  });

  afterAll(() => {
    db.close();
    fs.rmSync(dbRoot, { recursive: true, force: true });
  });

  const inAnHour = () => new Date(Date.now() + 60 * 60 * 1000).toISOString();

  it("rejects stale and unversioned Send now after scheduler delivery and blocks lost-reply resend", async () => {
    const { send } = installClaudeResponseFixture({
      sdkSessionId: "sdk-draft-stale-send",
      responseText: "ok",
    });
    const { service } = createService({ db });
    try {
      const session = await service.createSession({ laneId: "lane-1", provider: "claude", model: "sonnet" });
      send.mockClear();
      const draft = createDraft(db, {
        text: "Deliver once at 9:00",
        schedule: { scheduledAt: inAnHour(), targetKind: "existing", targetSessionId: session.id },
      });
      const shownAt858 = { expectedUpdatedAt: draft.updatedAt!, expectedStatus: draft.status! };

      // Simulate scheduler claiming and completing delivery at 9:00.
      const claim = claimScheduledDraft(db, draft.id)!;
      expect(setDraftStatusIfSending(db, draft.id, {
        status: "sent",
        firedAt: new Date().toISOString(),
        lastError: null,
      }, claim)).toBe(true);

      // Unversioned Send now on an already-sent row must be rejected.
      await expect(service.sendDraftNow(draft.id)).resolves.toMatchObject({
        ok: false,
        error: expect.stringMatching(/already sent/i),
      });
      // Stale guarded Send now from the 8:58 panel must also be rejected.
      await expect(service.sendDraftNow({ id: draft.id, ...shownAt858 })).resolves.toMatchObject({
        ok: false,
        error: expect.stringMatching(/already sent/i),
      });
      expect(send).not.toHaveBeenCalled();

      // Hardcoded expectedStatus: "sent" WITHOUT expectedUpdatedAt must be rejected
      // for both sendDraftNow and updateDraft rescheduling.
      await expect(service.sendDraftNow({ id: draft.id, expectedStatus: "sent" })).resolves.toMatchObject({
        ok: false,
        error: expect.stringMatching(/already sent/i),
      });
      expect(() => updateDraft(db, {
        id: draft.id,
        schedule: { scheduledAt: inAnHour(), targetKind: "existing", targetSessionId: session.id },
        expectedStatus: "sent",
      })).toThrow(/already sent/i);
      expect(send).not.toHaveBeenCalled();

      // Explicit intentional resend observing BOTH current `sent` status + updatedAt succeeds once,
      // and a lost-reply retry reusing the same version token is rejected.
      const sentSnapshot = getDraft(db, draft.id)!;
      const resendArgs = {
        id: draft.id,
        expectedUpdatedAt: sentSnapshot.updatedAt!,
        expectedStatus: sentSnapshot.status!,
      };
      await expect(service.sendDraftNow(resendArgs)).resolves.toEqual({ ok: true });
      expect(send).toHaveBeenCalledTimes(1);

      await expect(service.sendDraftNow(resendArgs)).resolves.toMatchObject({
        ok: false,
        error: expect.stringMatching(/already sent/i),
      });
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      service.forceDisposeAll();
    }
  });

  it("rejects Send now when text was edited elsewhere after the panel opened", async () => {
    const { send } = installClaudeResponseFixture({
      sdkSessionId: "sdk-draft-edited-send",
      responseText: "ok",
    });
    const { service } = createService({ db });
    try {
      const session = await service.createSession({ laneId: "lane-1", provider: "claude", model: "sonnet" });
      send.mockClear();
      const draft = createDraft(db, {
        text: "Original text v1",
        schedule: { scheduledAt: inAnHour(), targetKind: "existing", targetSessionId: session.id },
      });
      const staleView = { expectedUpdatedAt: draft.updatedAt!, expectedStatus: draft.status! };

      updateDraft(db, { id: draft.id, text: "Changed text v2" });

      await expect(service.sendDraftNow({ id: draft.id, ...staleView })).resolves.toMatchObject({
        ok: false,
        error: expect.stringMatching(/updated elsewhere/i),
      });
      expect(send).not.toHaveBeenCalled();
    } finally {
      service.forceDisposeAll();
    }
  });

  it("serializes concurrent manual Send now calls on missed rows without duplicate delivery", async () => {
    let releaseFirstSend!: () => void;
    const startLaunch = vi.fn(async () => {
      await new Promise<void>((resolve) => {
        releaseFirstSend = resolve;
      });
    });

    const { service } = createService({
      db,
      getChatLaunchService: () => ({ start: startLaunch }),
    });
    try {
      const draft = createDraft(db, {
        text: "Retry this missed send once",
        schedule: {
          scheduledAt: inAnHour(),
          targetKind: "new",
          targetLaneId: "lane-1",
          provider: "claude",
          model: "claude-sonnet-5",
          modelId: "anthropic/claude-sonnet-5",
        },
      });
      setDraftStatus(db, draft.id, { status: "missed", lastError: "Missed window" });
      const missedSnapshot = getDraft(db, draft.id)!;

      // Two concurrent Send now calls on the same missed row: only the first claims & delivers.
      // Under Option A, the non-scheduled row preserves `status = "missed"` in SQLite,
      // bumps `updated_at`, and protects against same-host concurrent sends, edits, claims, and deletes.
      const first = service.sendDraftNow({
        id: draft.id,
        expectedUpdatedAt: missedSnapshot.updatedAt!,
        expectedStatus: "missed",
      });
      await vi.waitFor(() => {
        expect(startLaunch).toHaveBeenCalledTimes(1);
      });
      const inFlightRow = getDraft(db, draft.id)!;
      expect(inFlightRow.status).toBe("missed");
      expect(inFlightRow.updatedAt).not.toBe(missedSnapshot.updatedAt);

      expect(await service.sendDraftNow({
        id: draft.id,
        expectedUpdatedAt: missedSnapshot.updatedAt!,
        expectedStatus: "missed",
      })).toMatchObject({ ok: false, error: expect.stringMatching(/already going out/i) });
      expect(await service.sendDraftNow(draft.id)).toMatchObject({
        ok: false,
        error: expect.stringMatching(/already going out/i),
      });
      expect(() => updateDraft(db, { id: draft.id, text: "competing edit" })).toThrow(/currently being sent/i);
      expect(() => claimDraft(db, draft.id)).toThrow(/currently being sent/i);
      expect(() => deleteDraft(db, draft.id)).toThrow(/currently being sent/i);
      const recovery = createDraftClaimRecovery(db, () => null);
      expect(recovery.releaseStale(Date.now() + 20 * 60_000)).toBe(0);

      releaseFirstSend();
      await expect(first).resolves.toEqual({ ok: true });
      expect(startLaunch).toHaveBeenCalledTimes(1);
      expect(getDraft(db, draft.id)?.status).toBe("sent");
    } finally {
      service.forceDisposeAll();
    }
  });

  it("blocks ambiguous Send now dispatch failures instead of re-arming automatic scheduler retry", async () => {
    const startLaunch = vi.fn(async () => {
      throw new Error("socket closed after dispatch");
    });

    const { service } = createService({
      db,
      getChatLaunchService: () => ({ start: startLaunch }),
    });
    try {
      const draft = createDraft(db, {
        text: "Ambiguous send",
        schedule: {
          scheduledAt: inAnHour(),
          targetKind: "new",
          targetLaneId: "lane-1",
          provider: "claude",
          model: "claude-sonnet-5",
          modelId: "anthropic/claude-sonnet-5",
        },
      });
      const shown = { expectedUpdatedAt: draft.updatedAt!, expectedStatus: draft.status! };

      const result = await service.sendDraftNow({ id: draft.id, ...shown });
      expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/socket closed after dispatch/i) });
      // Must NOT return to `scheduled` (which would trigger automatic scheduler retry) or stay `sending`.
      expect(getDraft(db, draft.id)).toMatchObject({
        status: "blocked",
        lastError: expect.stringMatching(/socket closed after dispatch/i),
      });
      expect(listDueScheduledDrafts(db, null, Date.now() + 2 * 60 * 60 * 1000)).toEqual([]);

      // A lost-reply retry using the pre-attempt version token is rejected.
      await expect(service.sendDraftNow({ id: draft.id, ...shown })).resolves.toMatchObject({
        ok: false,
        error: expect.stringMatching(/blocked/i),
      });
      expect(startLaunch).toHaveBeenCalledTimes(1);
    } finally {
      service.forceDisposeAll();
    }
  });

  it("restores previous status on definitive pre-delivery holds without promoting missed rows to scheduled", async () => {
    const startLaunch = vi.fn(async () => {});
    const { service } = createService({
      db,
      getChatLaunchService: () => ({ start: startLaunch }),
    });
    try {
      const missingImage = { path: path.join(dbRoot, "missing-attachment.png"), type: "image" as const };
      const scheduledDraft = createDraft(db, {
        text: "Wait for image",
        attachments: [missingImage],
        schedule: {
          scheduledAt: inAnHour(),
          targetKind: "new",
          targetLaneId: "lane-1",
          provider: "claude",
          model: "claude-sonnet-5",
          modelId: "anthropic/claude-sonnet-5",
        },
      });
      await expect(service.sendDraftNow({
        id: scheduledDraft.id,
        expectedUpdatedAt: scheduledDraft.updatedAt!,
        expectedStatus: "scheduled",
      })).resolves.toMatchObject({ ok: false, error: expect.stringMatching(/images/i) });
      expect(getDraft(db, scheduledDraft.id)?.status).toBe("scheduled");

      setDraftStatus(db, scheduledDraft.id, { status: "missed", lastError: "Missed" });
      const missed = getDraft(db, scheduledDraft.id)!;
      await expect(service.sendDraftNow({
        id: missed.id,
        expectedUpdatedAt: missed.updatedAt!,
        expectedStatus: "missed",
      })).resolves.toMatchObject({ ok: false, error: expect.stringMatching(/images/i) });
      expect(getDraft(db, missed.id)?.status).toBe("missed");
      expect(startLaunch).not.toHaveBeenCalled();
    } finally {
      service.forceDisposeAll();
    }
  });

  it("recovers young claims after restart without releasing replaced or live sends", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const scheduled = () => createDraft(db, {
      text: "Scheduled",
      schedule: { scheduledAt: inAnHour(), targetKind: "existing", targetSessionId: "chat-1" },
    }).id;
    const abandoned = scheduled();
    const replaced = scheduled();
    const claim = claimScheduledDraft(db, abandoned)!;
    vi.setSystemTime(Date.now() + 2_000);
    const original = claimScheduledDraft(db, replaced)!;
    const { service } = createService({ db });
    try {
      expect(getDraft(db, abandoned)?.status).toBe("sending");
      const deadline = Date.parse(claim) + 10 * 60_000 + 1;
      expect(service.nextScheduledDraftAt()).toBe(deadline);
      expect(service.nextScheduledDraftAt(deadline + 1)).toBe(Date.parse(original) + 10 * 60_000 + 1);
      expect(setDraftStatusIfSending(db, replaced, { status: "scheduled" }, original)).toBe(true);
      const replacement = claimScheduledDraft(db, replaced)!;
      expect(service.nextScheduledDraftAt(deadline + 1)).toBeNull();
      const live = scheduled();
      const manual = claimDraftForManualSend(db, live);
      if (!manual.ok) throw new Error(manual.error);
      try {
        await vi.advanceTimersByTimeAsync(deadline - Date.now() - 1);
        expect(getDraft(db, abandoned)?.status).toBe("sending");
        await vi.advanceTimersByTimeAsync(1);
        expect(getDraft(db, abandoned)?.status).toBe("scheduled");
        await vi.advanceTimersByTimeAsync(6 * 60_000);
        expect(getDraft(db, replaced)).toMatchObject({ status: "sending", updatedAt: replacement });
        expect(getDraft(db, live)).toMatchObject({ status: "sending", updatedAt: manual.claimToken });
      } finally {
        manual.release();
      }
    } finally {
      service.forceDisposeAll();
      vi.useRealTimers();
    }
  });

  it("restarts safely after process loss across all states without re-arming non-scheduled rows and isolates locks per DB", async () => {
    const pastIso = new Date(Date.now() - 15 * 60_000).toISOString();
    const states = ["draft", "scheduled", "sent", "cancelled", "missed", "blocked"] as const;
    const rows: Record<string, { id: string; beforeUpdatedAt: string }> = {};

    for (const status of states) {
      const created = status === "draft"
        ? createDraft(db, { text: "plain" })
        : createDraft(db, {
            text: `row-${status}`,
            schedule: { scheduledAt: inAnHour(), targetKind: "existing", targetSessionId: "chat-1", deliveryPolicy: "wait" },
          });
      if (status !== "draft") {
        setDraftStatus(db, created.id, {
          status,
          scheduledAt: pastIso,
          ...(status === "sent" ? { firedAt: pastIso } : {}),
        });
      }
      const before = getDraft(db, created.id)!;
      rows[status] = { id: created.id, beforeUpdatedAt: before.updatedAt! };

      // Simulate manual claim (unversioned for missed/blocked/draft to verify old-client bump too),
      // then process loss (release in-process lock, never write outcome).
      const claimArg = status === "sent"
        ? { id: created.id, expectedStatus: "sent" as const, expectedUpdatedAt: before.updatedAt! }
        : status === "missed" || status === "blocked" || status === "draft"
          ? created.id
          : { id: created.id, expectedStatus: status, expectedUpdatedAt: before.updatedAt! };
      const claimed = claimDraftForManualSend(db, claimArg);
      expect(claimed.ok).toBe(true);
      if (!claimed.ok) continue;
      // Only genuinely armed `scheduled` rows persist `status = 'sending'`.
      expect(claimed.claimedStatus).toBe(status === "scheduled" ? "sending" : status);
      expect(getDraft(db, created.id)?.status).toBe(status === "scheduled" ? "sending" : status);
      expect(getDraft(db, created.id)?.updatedAt).not.toBe(before.updatedAt);
      // Simulate process crash releasing in-memory lock without writing outcome.
      claimed.release();
    }

    // After restart (>10m stale sweep), ONLY the genuinely scheduled row is released & due.
    const recover = createDraftClaimRecovery(db, () => null);
    expect(recover.releaseStale(Date.now() + 15 * 60_000)).toBe(1);
    expect(getDraft(db, rows.draft!.id)).toMatchObject({ kind: "draft", status: "draft" });
    expect(getDraft(db, rows.scheduled!.id)).toMatchObject({ kind: "scheduled", status: "scheduled" });
    expect(getDraft(db, rows.sent!.id)).toMatchObject({ kind: "scheduled", status: "sent" });
    expect(getDraft(db, rows.cancelled!.id)).toMatchObject({ kind: "scheduled", status: "cancelled" });
    expect(getDraft(db, rows.missed!.id)).toMatchObject({ kind: "scheduled", status: "missed" });
    expect(getDraft(db, rows.blocked!.id)).toMatchObject({ kind: "scheduled", status: "blocked" });
    expect(listDueScheduledDrafts(db, null, Date.now() + 15 * 60_000).map((e) => e.id))
      .toEqual([rows.scheduled!.id]);

    // Lock isolation per DB: an in-flight lock on db for id X never blocks a second DB with id X.
    const secondRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-draft-second-db-"));
    fs.mkdirSync(path.join(secondRoot, ".ade", "artifacts"), { recursive: true });
    const db2 = await openFreshKvDb(path.join(secondRoot, ".ade", "ade.db"), quietLogger as never);
    try {
      const sharedId = "same-id-across-dbs";
      const nowIso = new Date().toISOString();
      for (const targetDb of [db, db2]) {
        targetDb.run(
          `insert into prompt_stashes(id, text, attachments_json, created_at, updated_at, kind, status)
           values (?, 'hello', '[]', ?, ?, 'draft', 'draft')`,
          [sharedId, nowIso, nowIso],
        );
      }
      const c1 = claimDraftForManualSend(db, sharedId);
      expect(c1.ok).toBe(true);
      const c2 = claimDraftForManualSend(db2, sharedId);
      expect(c2.ok).toBe(true);
      if (c1.ok) c1.release();
      if (c2.ok) c2.release();
    } finally {
      db2.close();
      fs.rmSync(secondRoot, { recursive: true, force: true });
    }
  });

  it("excludes in-flight manual sends from outer retention pruning without shifting caps, preserves active image pins, and prunes normally after release and on unrelated DBs", async () => {
    const attachmentsDir = projectAttachmentsDir(dbRoot);
    fs.mkdirSync(attachmentsDir, { recursive: true });
    const stageAgedImage = (name: string): string => {
      const filePath = path.join(attachmentsDir, name);
      fs.writeFileSync(filePath, "fake-png");
      const tenDaysAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
      fs.utimesSync(filePath, tenDaysAgo, tenDaysAgo);
      return filePath;
    };

    const newSchedule = () => ({
      scheduledAt: inAnHour(),
      deliveryPolicy: "strict" as const,
      targetKind: "new" as const,
      targetLaneId: "lane-1",
      provider: "claude",
      model: "claude-sonnet-5",
      modelId: "anthropic/claude-sonnet-5",
    });

    type Mode = "success" | "rejected" | "ambiguous";
    const modes: Mode[] = ["success", "rejected", "ambiguous"];

    // 1) Full plain-draft list (MAX_DRAFTS = 20): oldest plain draft in slow manual send
    // stays retained + image stays pinned across createDraft & cleanupStaleAttachments,
    // second-oldest plain draft is never evicted in the meantime, and release unblocks normal pruning.
    for (const mode of modes) {
      db.run("delete from prompt_stashes");
      let settle!: () => void;
      const startLaunch = vi.fn(async () => {
        await new Promise<void>((resolve, reject) => {
          settle = () => {
            if (mode === "success") resolve();
            else if (mode === "rejected") reject(new DraftDeliveryDeferredError("CLI busy mid-turn"));
            else reject(new Error("Transport dropped after dispatch"));
          };
        });
      });
      const { service } = createService({
        db,
        projectRoot: dbRoot,
        getChatLaunchService: () => ({ start: startLaunch }),
      });
      try {
        const imgPath = stageAgedImage(`plain-${mode}.png`);
        const oldest = createDraft(db, {
          text: `oldest plain ${mode}`,
          attachments: [{ path: imgPath, type: "image" }],
        });
        // Give the plain draft a launch target so manual send awaits async dispatch.
        db.run(
          `update prompt_stashes
             set target_kind = 'new', target_lane_id = 'lane-1', provider = 'claude',
                 model = 'claude-sonnet-5', model_id = 'anthropic/claude-sonnet-5'
           where id = ?`,
          [oldest.id],
        );
        const secondOldest = createDraft(db, { text: `plain-second-${mode}` });
        for (let i = 2; i < MAX_DRAFTS; i++) {
          createDraft(db, { text: `plain-${i}` });
        }

        const snap = getDraft(db, oldest.id)!;
        const sendPromise = service.sendDraftNow({
          id: snap.id,
          expectedUpdatedAt: snap.updatedAt!,
          expectedStatus: snap.status,
        });
        await vi.waitFor(() => expect(startLaunch).toHaveBeenCalledTimes(1));

        // Overflow plain list + run stale attachment cleanup while in flight.
        createDraft(db, { text: "plain-overflow-21" });
        expect(getDraft(db, oldest.id)).not.toBeNull();
        expect(getDraft(db, secondOldest.id)).not.toBeNull();
        expect(listDraftAttachmentPaths(db).has(imgPath)).toBe(true);
        service.cleanupStaleAttachments();
        expect(fs.existsSync(imgPath)).toBe(true);

        // Unrelated DB with the exact same draft ID still prunes normally while db holds lock.
        if (mode === "success") {
          const otherRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-draft-unrelated-prune-"));
          fs.mkdirSync(path.join(otherRoot, ".ade", "artifacts"), { recursive: true });
          const otherDb = await openFreshKvDb(path.join(otherRoot, ".ade", "ade.db"), quietLogger as never);
          try {
            const oldIso = new Date(Date.now() - 60_000).toISOString();
            otherDb.run(
              `insert into prompt_stashes(id, text, attachments_json, created_at, updated_at, kind, status)
               values (?, 'same-id-other-db', '[]', ?, ?, 'draft', 'draft')`,
              [oldest.id, oldIso, oldIso],
            );
            for (let i = 1; i <= MAX_DRAFTS; i++) {
              createDraft(otherDb, { text: `other-plain-${i}` });
            }
            expect(getDraft(otherDb, oldest.id)).toBeNull();
          } finally {
            otherDb.close();
            fs.rmSync(otherRoot, { recursive: true, force: true });
          }
        }

        settle();
        const result = await sendPromise;
        expect(result.ok).toBe(mode === "success");
        const expectedStatus = mode === "success" ? "sent" : mode === "rejected" ? "draft" : "blocked";
        expect(getDraft(db, oldest.id)?.status).toBe(expectedStatus);

        // Lock released in finally: next retention pass prunes the overflow plain row and unblocks image cleanup.
        const remaining = listDrafts(db);
        expect(remaining.length).toBe(MAX_DRAFTS);
        expect(getDraft(db, oldest.id)).toBeNull();
        expect(getDraft(db, secondOldest.id)).not.toBeNull();
        service.cleanupStaleAttachments();
        expect(fs.existsSync(imgPath)).toBe(false);
      } finally {
        service.forceDisposeAll();
      }
    }

    // 2) Full finished-scheduled list (MAX_SCHEDULED_DRAFTS = 50): oldest missed draft in slow manual send.
    for (const mode of modes) {
      db.run("delete from prompt_stashes");
      let settle!: () => void;
      const startLaunch = vi.fn(async () => {
        await new Promise<void>((resolve, reject) => {
          settle = () => {
            if (mode === "success") resolve();
            else if (mode === "rejected") reject(new DraftDeliveryDeferredError("CLI busy mid-turn"));
            else reject(new Error("Transport dropped after dispatch"));
          };
        });
      });
      const { service } = createService({
        db,
        projectRoot: dbRoot,
        getChatLaunchService: () => ({ start: startLaunch }),
      });
      try {
        const imgPath = stageAgedImage(`missed-${mode}.png`);
        const oldestMissed = createDraft(db, {
          text: `oldest missed ${mode}`,
          attachments: [{ path: imgPath, type: "image" }],
          schedule: newSchedule(),
        });
        setDraftStatus(db, oldestMissed.id, { status: "missed", lastError: "Missed earlier" });

        const secondFinished = createDraft(db, { text: `sent-second-${mode}`, schedule: newSchedule() });
        setDraftStatus(db, secondFinished.id, { status: "sent", firedAt: new Date().toISOString() });
        for (let i = 2; i < MAX_SCHEDULED_DRAFTS; i++) {
          const d = createDraft(db, { text: `sent-${i}`, schedule: newSchedule() });
          setDraftStatus(db, d.id, { status: "sent", firedAt: new Date().toISOString() });
        }
        const armed51 = createDraft(db, { text: `armed-51-${mode}`, schedule: newSchedule() });

        const snap = getDraft(db, oldestMissed.id)!;
        const sendPromise = service.sendDraftNow({
          id: snap.id,
          expectedUpdatedAt: snap.updatedAt!,
          expectedStatus: "missed",
        });
        await vi.waitFor(() => expect(startLaunch).toHaveBeenCalledTimes(1));

        // 51st finished scheduled row arrives + createDraft + stale cleanup run while oldestMissed is in flight.
        setDraftStatus(db, armed51.id, { status: "sent", firedAt: new Date().toISOString() });
        createDraft(db, { text: "triggers retention prune" });
        expect(getDraft(db, oldestMissed.id)).not.toBeNull();
        expect(getDraft(db, secondFinished.id)).not.toBeNull();
        expect(listDraftAttachmentPaths(db).has(imgPath)).toBe(true);
        service.cleanupStaleAttachments();
        expect(fs.existsSync(imgPath)).toBe(true);

        settle();
        const result = await sendPromise;
        expect(result.ok).toBe(mode === "success");
        const expectedStatus = mode === "success" ? "sent" : mode === "rejected" ? "missed" : "blocked";
        expect(getDraft(db, oldestMissed.id)?.status).toBe(expectedStatus);

        // After finally release:
        // - success (`sent`) & rejected (`missed`) are finished scheduled rows -> pruned normally, image cleaned up.
        // - ambiguous (`blocked`) is now a pending scheduled status -> retained with warning & image stays pinned.
        listDrafts(db);
        service.cleanupStaleAttachments();
        expect(getDraft(db, secondFinished.id)).not.toBeNull();
        if (mode === "ambiguous") {
          expect(getDraft(db, oldestMissed.id)).toMatchObject({
            status: "blocked",
            lastError: "Transport dropped after dispatch",
          });
          expect(fs.existsSync(imgPath)).toBe(true);
          fs.rmSync(imgPath, { force: true });
        } else {
          expect(getDraft(db, oldestMissed.id)).toBeNull();
          expect(fs.existsSync(imgPath)).toBe(false);
        }
      } finally {
        service.forceDisposeAll();
      }
    }
  });
});
