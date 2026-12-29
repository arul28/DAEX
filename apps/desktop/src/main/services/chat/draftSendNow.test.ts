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
  claimScheduledDraft,
  createDraft,
  getDraft,
  listDueScheduledDrafts,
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

      // Explicit intentional resend observing the current `sent` status + updatedAt succeeds once,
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
      const first = service.sendDraftNow({
        id: draft.id,
        expectedUpdatedAt: missedSnapshot.updatedAt!,
        expectedStatus: "missed",
      });
      await vi.waitFor(() => {
        expect(startLaunch).toHaveBeenCalledTimes(1);
        expect(getDraft(db, draft.id)?.status).toBe("sending");
      });

      const second = await service.sendDraftNow({
        id: draft.id,
        expectedUpdatedAt: missedSnapshot.updatedAt!,
        expectedStatus: "missed",
      });
      expect(second).toMatchObject({ ok: false, error: expect.stringMatching(/already going out/i) });

      // Unversioned concurrent call while sending is also rejected without touching the claim.
      const unversioned = await service.sendDraftNow(draft.id);
      expect(unversioned).toMatchObject({ ok: false, error: expect.stringMatching(/already going out/i) });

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
});
