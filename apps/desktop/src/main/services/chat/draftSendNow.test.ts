import os from "node:os";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { openFreshKvDb } from "../../../test/freshKvDb";
import type { AdeDb } from "../state/kvDb";
import {
  createService,
  fs,
  installClaudeResponseFixture,
  path,
} from "./agentChatService.testHarness";
import {
  claimDraft,
  claimDraftForManualSend,
  claimScheduledDraft,
  createDraft,
  deleteDraft,
  getDraft,
  listDueScheduledDrafts,
  releaseStaleSendingDrafts,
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
      expect(releaseStaleSendingDrafts(db, 0, Date.now() + 20 * 60_000)).toBe(0);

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
    const released = releaseStaleSendingDrafts(db, 10 * 60_000, Date.now() + 15 * 60_000);
    expect(released).toBe(1);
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
});
