import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type AdeDb } from "../state/kvDb";
import { openFreshKvDb } from "../../../test/freshKvDb";
import { deliverDraft, draftAttachmentsReady } from "./draftDelivery";
import { createDraftScheduler } from "./draftScheduler";
import {
  claimDraft,
  claimScheduledDraft,
  createDraft,
  createDraftClaimRecovery,
  getDraft,
  draftLaunchModel,
  deleteDraft,
  listDraftAttachmentPaths,
  listDrafts,
  listDueScheduledDrafts,
  listScheduledDrafts,
  MAX_DRAFT_ATTACHMENTS,
  MAX_DRAFT_TEXT_CHARS,
  MAX_DRAFTS,
  MAX_SCHEDULED_DRAFTS,
  nextScheduledDraftFireAt,
  nextWakeableDraftFireAt,
  setDraftStatus,
  setDraftStatusIfSending,
  updateDraft,
  type DraftDb,
} from "./draftService";

function createLogger() {
  return {
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
  } as const;
}

function insertSyncedDrafts(
  db: AdeDb,
  entry: {
    id: string;
    createdAt: string;
    attachmentPath?: string;
  },
): void {
  db.run(
    `
      insert into prompt_stashes(
        id, text, attachments_json, attachment_origin_site_id, provider, model_id, created_at
      )
      values (?, ?, ?, ?, null, null, ?)
    `,
    [
      entry.id,
      entry.id,
      JSON.stringify(entry.attachmentPath
        ? [{ path: entry.attachmentPath, type: "image" }]
        : []),
      entry.attachmentPath ? db.sync.getSiteId() : null,
      entry.createdAt,
    ],
  );
}

describe("draftService", () => {
  let root: string;
  let db: AdeDb;

  // Opening the database is the slow part (~1 s each), so the suite shares one
  // and empties the table between tests.
  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-drafts-"));
    fs.mkdirSync(path.join(root, ".ade", "artifacts"), { recursive: true });
    db = await openFreshKvDb(path.join(root, ".ade", "ade.db"), createLogger() as never);
  });

  beforeEach(() => {
    db.run("delete from prompt_stashes");
  });

  afterAll(() => {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("preserves prompt text exactly and keeps source metadata", () => {
    const created = createDraft(db, {
      text: "  Fix the parser.\nThen run tests.  ",
      provider: " codex ",
      modelId: " openai/gpt-5.4 ",
    });

    expect(created).toMatchObject({
      text: "  Fix the parser.\nThen run tests.  ",
      provider: "codex",
      modelId: "openai/gpt-5.4",
    });
    expect(listDrafts(db)).toEqual([created]);
  });

  const localImage = { path: "/source/.ade/attachments/design.png", type: "image" as const };
  const portableImage = {
    path: "https://example.com/reference.png",
    type: "image-url" as const,
    url: "https://example.com/reference.png",
  };

  // A machine-bound image path is only usable on the runtime that stashed it;
  // portable image URLs travel with the synced row.
  it.each([
    ["the stashing runtime", null, [localImage, portableImage], true],
    ["a site id differing only in case and whitespace", "local-padded", [localImage, portableImage], true],
    ["another synced runtime", "different-runtime", [portableImage], false],
  ] as const)("exposes machine-bound images only to %s", (_label, originOverride, visible, available) => {
    const created = createDraft(db, {
      text: "Compare these designs",
      attachments: [localImage, portableImage],
    });
    if (originOverride) {
      db.run(
        "update prompt_stashes set attachment_origin_site_id = ? where id = ?",
        [
          originOverride === "local-padded" ? ` \n${db.sync.getSiteId().toUpperCase()}\t ` : originOverride,
          created.id,
        ],
      );
    }

    expect(listDrafts(db)).toEqual([
      expect.objectContaining({
        id: created.id,
        attachments: visible,
        attachmentCount: 2,
        attachmentsAvailable: available,
      }),
    ]);
    expect(listDraftAttachmentPaths(db)).toEqual(
      new Set(available ? [localImage.path] : []),
    );
  });

  it("rejects transient held image paths and fails closed when no local site id exists", () => {
    expect(() => createDraft(db, {
      text: "held image",
      attachments: [{ path: "ade-held:uuid-1/shot.png", type: "image" }],
    })).toThrow(/upload|saved|held/i);

    const dbWithoutSiteId: DraftDb = {
      get: (<T extends Record<string, unknown>>(sql: string, params?: unknown[]) => {
        if (sql.includes("crsql_site_id")) throw new Error("no crsql_site_id");
        return db.get<T>(sql, params as never);
      }) as DraftDb["get"],
      all: (<T extends Record<string, unknown>>(sql: string, params?: unknown[]) => (
        db.all<T>(sql, params as never)
      )) as DraftDb["all"],
      run: (sql, params) => db.run(sql, params),
    };
    expect(() => createDraft(dbWithoutSiteId, {
      text: "local image without site id",
      attachments: [localImage],
    })).toThrow(/site id/i);
    expect(listDrafts(db)).toEqual([]);
  });

  const heldImage = { path: "ade-held:legacy-1/stale.png", type: "image" };
  it.each([
    ["a held image alone", [heldImage], [], []],
    ["a held image alongside valid images", [heldImage, localImage, portableImage], [localImage, portableImage], [localImage.path]],
    ["a malformed image alongside a valid image", [{ type: "image" }, portableImage], [portableImage], []],
  ] as const)("keeps valid images but prevents incomplete delivery of a legacy draft with %s", (_label, stored, visible, paths) => {
    db.run(
      `
        insert into prompt_stashes(
          id, text, attachments_json, attachment_origin_site_id, provider, model_id, created_at
        )
        values (?, ?, ?, ?, null, null, ?)
      `,
      [
        "legacy",
        "older draft",
        JSON.stringify(stored),
        db.sync.getSiteId(),
        "2026-07-28T12:00:00.000Z",
      ],
    );

    const draft = getDraft(db, "legacy")!;
    expect(draft).toMatchObject({
      attachments: visible,
      attachmentCount: stored.length,
      attachmentsAvailable: false,
    });
    expect(draftAttachmentsReady(draft, () => true)).toBe(false);
    expect(listDraftAttachmentPaths(db)).toEqual(new Set(paths));
    expect(claimDraft(db, "legacy")).toEqual(draft);
  });

  it("preserves multi-image and duplicate attachment entries through save, list, protection, and claim", () => {
    const secondImage = { path: "/source/.daex/attachments/annotated.png", type: "image" as const };
    const created = createDraft(db, {
      text: "multi image",
      attachments: [localImage, secondImage, localImage, portableImage],
    });
    expect(created.attachments).toEqual([localImage, secondImage, localImage, portableImage]);
    expect(created.attachmentCount).toBe(4);
    expect(created.attachmentsAvailable).toBe(true);
    expect(listDraftAttachmentPaths(db)).toEqual(new Set([localImage.path, secondImage.path]));

    const claimed = claimDraft(db, created.id);
    expect(claimed?.attachments).toEqual([localImage, secondImage, localImage, portableImage]);
    expect(listDraftAttachmentPaths(db)).toEqual(new Set());
  });

  it("retains local draft image ownership across database close and reopen (restart)", async () => {
    const restartRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-drafts-restart-"));
    fs.mkdirSync(path.join(restartRoot, ".ade", "artifacts"), { recursive: true });
    const dbPath = path.join(restartRoot, ".ade", "ade.db");
    try {
      const firstDb = await openFreshKvDb(dbPath, createLogger() as never);
      const imagePath = path.join(restartRoot, ".ade", "attachments", "restart.png");
      const created = createDraft(firstDb, {
        text: "survives restart",
        attachments: [{ path: imagePath, type: "image" }],
      });
      firstDb.close();

      const reopenedDb = await openFreshKvDb(dbPath, createLogger() as never);
      try {
        expect(listDrafts(reopenedDb)).toEqual([
          expect.objectContaining({
            id: created.id,
            attachments: [{ path: imagePath, type: "image" }],
            attachmentCount: 1,
            attachmentsAvailable: true,
          }),
        ]);
        expect(listDraftAttachmentPaths(reopenedDb)).toEqual(new Set([imagePath]));
        expect(claimDraft(reopenedDb, created.id)?.attachments).toEqual([{ path: imagePath, type: "image" }]);
      } finally {
        reopenedDb.close();
      }
    } finally {
      fs.rmSync(restartRoot, { recursive: true, force: true });
    }
  });

  // Lane sharing: only the host names a draft's author. A value in the
  // caller's draft is dropped; a row from before lane sharing reads as the host.
  it.each([
    ["a caller-sent author", { author: { kind: "guest", userId: "user_forged", name: "Forged" } }, {}, null],
    ["the host's author", { author: { kind: "host", userId: "user_forged", name: null } }, { author: { kind: "guest" as const, userId: "user_guest", name: null } }, { kind: "guest", userId: "user_guest", name: null }],
  ] as const)("persists only the host's author, ignoring %s", (_label, clientFields, options, expected) => {
    const created = createDraft(db, { text: "draft", ...clientFields }, options);
    expect(created.author ?? null).toEqual(expected);
    expect(getDraft(db, created.id)?.author ?? null).toEqual(expected);
  });

  it("reads a row written before lane sharing as the host's own draft", () => {
    insertSyncedDrafts(db, { id: "legacy-draft", createdAt: "2026-01-01T00:00:00.000Z" });
    db.run("update prompt_stashes set author_json = ? where id = ?", ["{not json", "legacy-draft"]);
    expect(listDrafts(db).find((draft) => draft.id === "legacy-draft")?.author).toBeNull();
  });

  it("rejects empty, excessively large, and malformed stashes", () => {
    expect(() => createDraft(db, { text: " \n\t " })).toThrow("cannot be empty");
    expect(() => createDraft(db, {
      text: "x".repeat(MAX_DRAFT_TEXT_CHARS + 1),
    })).toThrow("too large");
    expect(() => createDraft(db, {
      text: "bad attachment",
      attachments: [{ path: "javascript:alert(1)", type: "image-url", url: "javascript:alert(1)" }],
    })).toThrow("image URL is invalid");
    expect(() => createDraft(db, {
      text: "too many",
      attachments: Array.from({ length: MAX_DRAFT_ATTACHMENTS + 1 }, (_, index) => ({
        path: `/project/image-${index}.png`,
        type: "image" as const,
      })),
    })).toThrow("at most");
    expect(listDrafts(db)).toEqual([]);
  });

  it("keeps only the newest twenty entries", () => {
    const created = Array.from({ length: MAX_DRAFTS + 3 }, (_, index) =>
      createDraft(db, { text: `prompt ${index}` }));

    expect(listDrafts(db).map((entry) => entry.id))
      .toEqual(created.slice(3).map((entry) => entry.id).reverse());
  });

  it("prunes synchronized overflow before returning a bounded list", () => {
    const olderTimestamp = "2026-07-28T12:00:00.000Z";
    const newerTimestamp = "2026-07-28T12:00:01.000Z";
    for (let index = 0; index < MAX_DRAFTS + 3; index += 1) {
      insertSyncedDrafts(db, {
        id: `synced-${String(index).padStart(2, "0")}`,
        createdAt: index === 0 ? olderTimestamp : newerTimestamp,
      });
    }

    const listed = listDrafts(db, 5);
    const retainedIds = db.all<{ id: string }>(
      "select id from prompt_stashes order by created_at desc, id desc",
    ).map((row) => row.id);

    expect(listed.map((entry) => entry.id)).toEqual(retainedIds.slice(0, 5));
    expect(retainedIds).toHaveLength(MAX_DRAFTS);
    expect(retainedIds.filter((id) => ["synced-00", "synced-01", "synced-02"].includes(id))).toEqual([]);
    // A non-finite limit falls back to the bounded default.
    expect(listDrafts(db, Number.NaN)).toHaveLength(MAX_DRAFTS);
  });

  it("prunes synchronized overflow before protecting live attachment paths", () => {
    const inserted = Array.from(
      { length: MAX_DRAFTS + 3 },
      (_, index) => ({
        id: `synced-image-${String(index).padStart(2, "0")}`,
        createdAt: new Date(Date.parse("2026-07-28T12:00:00.000Z") + index).toISOString(),
        attachmentPath: path.join(root, ".ade", "attachments", `image-${index}.png`),
      }),
    );
    inserted.forEach((entry) => insertSyncedDrafts(db, entry));

    const protectedPaths = listDraftAttachmentPaths(db);
    const retainedIds = db.all<{ id: string }>(
      "select id from prompt_stashes order by created_at desc, id desc",
    ).map((row) => row.id);

    expect(retainedIds).toHaveLength(MAX_DRAFTS);
    expect(protectedPaths).toEqual(new Set(
      inserted.slice(-MAX_DRAFTS).map((entry) => entry.attachmentPath),
    ));
  });

  it("deletes atomically and reports already-consumed stashes", () => {
    const created = createDraft(db, { text: "restore me" });

    expect(deleteDraft(db, created.id)).toBe(true);
    expect(deleteDraft(db, created.id)).toBe(false);
    expect(listDrafts(db)).toEqual([]);
  });

  it("keeps the synced table compatible with CRR conversion", () => {
    const blockingUniqueIndexes = db
      .all<{ unique: number; origin: string }>("pragma index_list('prompt_stashes')")
      .filter((index) => Number(index.unique) === 1 && index.origin !== "pk");

    expect(blockingUniqueIndexes).toEqual([]);
  });

  describe("scheduled sends", () => {
    const inAnHour = () => new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const schedule = (overrides: Record<string, unknown> = {}) => ({
      scheduledAt: inAnHour(),
      targetKind: "existing" as const,
      targetSessionId: "chat-1",
      ...overrides,
    });

    it("arms a draft and reports it as scheduled", () => {
      const created = createDraft(db, {
        text: "check the migration",
        schedule: schedule({ deliveryPolicy: "strict" }),
      });

      expect(created).toMatchObject({
        kind: "scheduled",
        status: "scheduled",
        targetKind: "existing",
        targetSessionId: "chat-1",
        deliveryPolicy: "strict",
      });
      expect(listScheduledDrafts(db).map((entry) => entry.id)).toEqual([created.id]);
      // A plain draft list still shows it: the row is one drafts list with a state.
      expect(listDrafts(db).map((entry) => entry.id)).toContain(created.id);
    });

    // The failure this feature exists to prevent: an armed send must not be
    // pushed out by a flood of ordinary drafts.
    it("never prunes an armed send, however many plain drafts arrive", () => {
      const armed = createDraft(db, { text: "keep me", schedule: schedule() });
      for (let index = 0; index < MAX_DRAFTS + 5; index += 1) {
        createDraft(db, { text: `plain ${index}` });
      }

      expect(listScheduledDrafts(db).map((entry) => entry.id)).toEqual([armed.id]);
      expect(db.get<{ id: string }>(
        "select id from prompt_stashes where id = ?",
        [armed.id],
      )).not.toBeNull();
    });

    it("refuses a schedule that is in the past, too far out, or has no target", () => {
      expect(() => createDraft(db, {
        text: "late",
        schedule: schedule({ scheduledAt: new Date(Date.now() - 1000).toISOString() }),
      })).toThrow("must be set in the future");
      expect(() => createDraft(db, {
        text: "far",
        schedule: schedule({ scheduledAt: new Date(Date.now() + 400 * 24 * 60 * 60 * 1000).toISOString() }),
      })).toThrow("more than a year away");
      expect(() => createDraft(db, {
        text: "nowhere",
        schedule: { scheduledAt: inAnHour(), targetKind: "existing" },
      })).toThrow("Choose the chat");
      expect(() => createDraft(db, {
        text: "nowhere",
        schedule: { scheduledAt: inAnHour(), targetKind: "new" },
      })).toThrow("Choose the lane");
      expect(listDrafts(db)).toEqual([]);
    });

    it("caps armed sends without silently dropping one", () => {
      for (let index = 0; index < MAX_SCHEDULED_DRAFTS; index += 1) {
        createDraft(db, { text: `armed ${index}`, schedule: schedule() });
      }

      // A refusal, not a prune: every already-armed send is still there.
      expect(() => createDraft(db, { text: "one too many", schedule: schedule() }))
        .toThrow(`at most ${MAX_SCHEDULED_DRAFTS} scheduled sends`);
      expect(listScheduledDrafts(db)).toHaveLength(MAX_SCHEDULED_DRAFTS);
    });

    it("retimes, clears, and edits a scheduled draft in place", () => {
      const created = createDraft(db, { text: "v1", schedule: schedule() });
      const later = new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString();

      const retimed = updateDraft(db, {
        id: created.id,
        text: "v2",
        schedule: schedule({ scheduledAt: later }),
      });
      expect(retimed).toMatchObject({ text: "v2", kind: "scheduled", scheduledAt: later });

      const cleared = updateDraft(db, { id: created.id, unschedule: true });
      expect(cleared).toMatchObject({ kind: "draft", status: "draft", scheduledAt: null });
      expect(listScheduledDrafts(db)).toEqual([]);
    });

    // An armed send is not an attachable draft: deleting it here would cancel
    // a send the user is still expecting.
    it("refuses to claim a send that is still armed", () => {
      const armed = createDraft(db, { text: "later", schedule: schedule() });

      expect(() => claimDraft(db, armed.id)).toThrow("scheduled send");
      // The row is untouched, so the scheduler can still deliver it.
      expect(getDraft(db, armed.id)).toMatchObject({ id: armed.id, status: "scheduled" });
    });

    it("reports a draft taken on another machine instead of claiming it twice", () => {
      const created = createDraft(db, { text: "restore me" });

      const first = claimDraft(db, created.id);
      expect(first?.text).toBe("restore me");
      // The loser must not be handed the text: that is the double-send guard.
      expect(claimDraft(db, created.id)).toBeNull();
      expect(listDrafts(db)).toEqual([]);
    });

    it("keeps an edited draft when a phone claims the version it preflighted", () => {
      const created = createDraft(db, { text: "original", attachments: [{ path: "/photo.png", type: "image" }] });
      const edited = updateDraft(db, { id: created.id, text: "newer" });

      expect(() => claimDraft(db, created.id, created.updatedAt)).toThrow(/changed while it was opening/);
      expect(getDraft(db, created.id)).toMatchObject({ text: "newer", updatedAt: edited?.updatedAt });
      expect(claimDraft(db, created.id, edited!.updatedAt)?.text).toBe("newer");
      expect(getDraft(db, created.id)).toBeNull();
    });

    it("fires only the rows due on this machine", () => {
      const twoHoursOut = Date.now() + 2 * 60 * 60 * 1000;
      const soon = new Date(Date.now() + 30 * 60 * 1000).toISOString();
      const later = new Date(Date.now() + 60 * 60 * 1000).toISOString();

      // No machine target: machine-agnostic, so it fires wherever it is due.
      const anywhere = createDraft(db, { text: "anywhere", schedule: schedule({ scheduledAt: soon }) });
      const onStudio = createDraft(db, {
        text: "studio only",
        schedule: schedule({ scheduledAt: later, targetMachineKey: "studio" }),
      });
      createDraft(db, {
        text: "laptop only",
        schedule: schedule({ scheduledAt: later, targetMachineKey: "laptop" }),
      });
      createDraft(db, {
        text: "not yet",
        schedule: schedule({
          scheduledAt: new Date(Date.now() + 6 * 60 * 60 * 1000).toISOString(),
          targetMachineKey: "studio",
        }),
      });

      expect(listDueScheduledDrafts(db, "studio", twoHoursOut).map((entry) => entry.id))
        .toEqual([anywhere.id, onStudio.id]);
      expect(listDueScheduledDrafts(db, "laptop", twoHoursOut).map((entry) => entry.text))
        .toEqual(["anywhere", "laptop only"]);
      // A runtime with no machine key still fires untargeted rows only.
      expect(listDueScheduledDrafts(db, null, twoHoursOut).map((entry) => entry.text))
        .toEqual(["anywhere"]);
      expect(listDueScheduledDrafts(db, "studio", Date.now()).map((entry) => entry.text))
        .toEqual([]);
    });

    it("records a terminal status without losing the row", () => {
      const created = createDraft(db, { text: "sent", schedule: schedule() });
      setDraftStatus(db, created.id, { status: "sent", firedAt: new Date().toISOString() });

      const stored = db.get<{ status: string; fired_at: string | null }>(
        "select status, fired_at from prompt_stashes where id = ?",
        [created.id],
      );
      expect(stored?.status).toBe("sent");
      expect(stored?.fired_at).toBeTruthy();
    });

    // A sleeping DAEX Cloud computer is woken and kept awake by the wake time. A send that
    // waits on another machine, or keeps failing long past due, must not hold it up for good;
    // the scheduler still retries both while the computer is awake.
    it("leaves moved-away and long-overdue sends out of the wake time, never out of the retry time", () => {
      const nowMs = Date.now();
      const held = createDraft(db, { text: "held", schedule: schedule({ scheduledAt: new Date(nowMs + 60_000).toISOString() }) });
      const stuck = createDraft(db, { text: "stuck", schedule: schedule({ scheduledAt: new Date(nowMs + 120_000).toISOString() }) });
      const later = createDraft(db, { text: "later", schedule: schedule({ scheduledAt: new Date(nowMs + 3_600_000).toISOString() }) });
      setDraftStatus(db, held.id, { status: "scheduled", moveAwayHeldAt: new Date(nowMs).toISOString() });
      const stuckAt = nowMs - 11 * 60_000;
      setDraftStatus(db, stuck.id, { status: "scheduled", scheduledAt: new Date(stuckAt).toISOString() });

      expect(nextScheduledDraftFireAt(db, null)).toBe(stuckAt);
      expect(nextWakeableDraftFireAt(db, null, nowMs)).toBe(Date.parse(later.scheduledAt!));
      // Just due (a retry within the window) still counts.
      setDraftStatus(db, stuck.id, { status: "scheduled", scheduledAt: new Date(nowMs - 60_000).toISOString() });
      expect(nextWakeableDraftFireAt(db, null, nowMs)).toBe(nowMs - 60_000);
      // Before the caller's own cutoff it does not count, and the later send shows through.
      expect(nextWakeableDraftFireAt(db, null, nowMs, nowMs - 30_000)).toBe(Date.parse(later.scheduledAt!));
      expect(nextWakeableDraftFireAt(db, null, nowMs, nowMs - 60_000)).toBe(nowMs - 60_000);
    });

    it("keeps a cross-machine pause through retries and clears it after delivery", () => {
      const created = createDraft(db, { text: "send after return", schedule: schedule() });
      const originalScheduledAt = created.scheduledAt!;
      const heldAt = "2026-10-09T12:00:00.000Z";

      const firstClaim = claimScheduledDraft(db, created.id);
      expect(firstClaim).toBeTruthy();
      expect(setDraftStatusIfSending(db, created.id, {
        status: "scheduled",
        lastError: "This chat continues on another machine.",
        moveAwayHeldAt: heldAt,
      }, firstClaim!)).toBe(true);
      expect(getDraft(db, created.id)?.moveAwayHeldAt).toBe(heldAt);

      const retryClaim = claimScheduledDraft(db, created.id);
      expect(retryClaim).toBeTruthy();
      expect(setDraftStatusIfSending(db, created.id, {
        status: "scheduled",
        lastError: "Waiting for this send's images to reach this machine.",
        scheduledAt: undefined,
        moveAwayHeldAt: undefined,
      }, retryClaim!)).toBe(true);
      expect(getDraft(db, created.id)).toMatchObject({
        scheduledAt: originalScheduledAt,
        moveAwayHeldAt: heldAt,
      });

      const resumedClaim = claimScheduledDraft(db, created.id);
      expect(resumedClaim).toBeTruthy();
      const resumedScheduledAt = new Date().toISOString();
      expect(setDraftStatusIfSending(db, created.id, {
        status: "scheduled",
        lastError: null,
        scheduledAt: resumedScheduledAt,
        moveAwayHeldAt: null,
      }, resumedClaim!)).toBe(true);
      expect(getDraft(db, created.id)).toMatchObject({
        scheduledAt: resumedScheduledAt,
        moveAwayHeldAt: null,
      });

      const unclaimedResumeAt = new Date(Date.parse(resumedScheduledAt) + 1_000).toISOString();
      setDraftStatus(db, created.id, {
        status: "scheduled",
        scheduledAt: unclaimedResumeAt,
        moveAwayHeldAt: null,
      });
      expect(getDraft(db, created.id)).toMatchObject({
        scheduledAt: unclaimedResumeAt,
        moveAwayHeldAt: null,
      });

      const deliveryClaim = claimScheduledDraft(db, created.id);
      expect(deliveryClaim).toBeTruthy();
      expect(setDraftStatusIfSending(db, created.id, {
        status: "sent",
        moveAwayHeldAt: null,
      }, deliveryClaim!)).toBe(true);
      expect(getDraft(db, created.id)?.moveAwayHeldAt).toBeNull();
    });

    // Machine keys reach this host from three different places, so a row
    // targeted at "  StUdIo  " must still fire on a host named "studio".
    it("matches a target machine key regardless of casing or padding", () => {
      const twoHoursOut = Date.now() + 2 * 60 * 60 * 1000;
      const created = createDraft(db, {
        text: "padded target",
        schedule: schedule({
          scheduledAt: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
          targetMachineKey: "  StUdIo  ",
        }),
      });

      expect(listDueScheduledDrafts(db, "studio", twoHoursOut).map((entry) => entry.id))
        .toEqual([created.id]);
      expect(listDueScheduledDrafts(db, "laptop", twoHoursOut)).toEqual([]);
    });

    // Two machines hold the same synced row. Without an owner, both would see
    // it as due and both would flip it to `sending` locally and deliver.
    it("does not fire a send another runtime armed", () => {
      const twoHoursOut = Date.now() + 2 * 60 * 60 * 1000;
      const created = createDraft(db, {
        text: "armed elsewhere",
        schedule: schedule({ scheduledAt: new Date(Date.now() + 30 * 60 * 1000).toISOString() }),
      });
      db.run(
        "update prompt_stashes set armed_by_site_id = ? where id = ?",
        ["a-different-site", created.id],
      );

      expect(listDueScheduledDrafts(db, "studio", twoHoursOut)).toEqual([]);
      // The machine that armed it still fires it.
      db.run(
        "update prompt_stashes set armed_by_site_id = ? where id = ?",
        [db.get<{ site: string }>("select lower(hex(crsql_site_id())) as site")!.site, created.id],
      );
      expect(listDueScheduledDrafts(db, "studio", twoHoursOut).map((entry) => entry.id))
        .toEqual([created.id]);
    });

    // Arming and delivery must agree on how a new chat picks its model: when
    // they disagreed, a schedule armed cleanly and then blocked forever.
    it("arms a new-chat send that names only a model id", () => {
      const created = createDraft(db, {
        text: "later",
        schedule: {
          scheduledAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
          targetKind: "new",
          targetLaneId: "lane-1",
          provider: "claude",
          modelId: "claude-sonnet-5-5",
        },
      });

      expect(created).toMatchObject({ kind: "scheduled", targetKind: "new" });
      expect(draftLaunchModel({ modelId: "claude-sonnet-5-5" })).toBe("claude-sonnet-5-5");
      expect(draftLaunchModel({ model: "claude-sonnet-5-5", modelId: "other" }))
        .toBe("claude-sonnet-5-5");
      expect(draftLaunchModel({})).toBeNull();
    });

    it("refuses a new-chat send that names no model at all", () => {
      expect(() => createDraft(db, {
        text: "nowhere to run",
        schedule: {
          scheduledAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
          targetKind: "new",
          targetLaneId: "lane-1",
        },
      })).toThrow("Choose a model");
    });
  
    // The claim is a token, not a status: a row the sweep returned and another
    // runtime re-claimed is `sending` again, and the first delivery's outcome
    // must not be written over the second's.
    it("refuses an outcome whose claim was superseded", () => {
      const created = createDraft(db, { text: "send me", schedule: schedule() });

      const first = claimScheduledDraft(db, created.id);
      expect(first).toBeTruthy();
      // The stale sweep returns it to the queue, and another runtime claims it.
      db.run("update prompt_stashes set status = 'scheduled' where id = ?", [created.id]);
      const second = claimScheduledDraft(db, created.id);
      expect(second).toBeTruthy();
      expect(second).not.toBe(first);

      const firedAt = new Date().toISOString();
      expect(setDraftStatusIfSending(db, created.id, { status: "sent", firedAt }, first!))
        .toBe(false);
      expect(db.get<{ status: string }>("select status from prompt_stashes where id = ?", [created.id])?.status)
        .toBe("sending");
      expect(setDraftStatusIfSending(db, created.id, { status: "sent", firedAt }, second!))
        .toBe(true);
      expect(db.get<{ status: string }>("select status from prompt_stashes where id = ?", [created.id])?.status)
        .toBe("sent");
    });

    describe("optimistic version guards and scheduled-send races", () => {
      afterEach(() => {
        vi.useRealTimers();
      });

      const runScheduledCycle = async (
        targetDb: DraftDb,
        nowMs: () => number,
        sendToChat: (args: { sessionId: string; text: string }) => Promise<void>,
        options: { useVersionedClaim?: boolean } = {},
      ) => {
        const scheduler = createDraftScheduler({
          dueNow: (ms) => listDueScheduledDrafts(targetDb, null, ms),
          nextFireAt: () => nextScheduledDraftFireAt(targetDb, null),
          deliver: async (entry) => {
            const claimToken = options.useVersionedClaim
              ? claimScheduledDraft(targetDb, entry.id, {
                  expectedUpdatedAt: entry.updatedAt ?? entry.createdAt,
                  dueAtMs: nowMs(),
                })
              : claimScheduledDraft(targetDb, entry.id);
            if (!claimToken) {
              return { status: "skipped", error: "Already sending." };
            }
            const outcome = await deliverDraft(entry, {
              now: nowMs,
              targetChatExists: () => true,
              attachmentsReady: () => true,
              sendToChat,
              createChatAndSend: async () => {},
              logger: createLogger(),
            });
            if (outcome.status === "sent") {
              setDraftStatusIfSending(targetDb, entry.id, {
                status: "sent",
                firedAt: outcome.firedAt,
                lastError: null,
              }, claimToken);
            }
            return outcome;
          },
          onOutcome: () => {},
          logger: createLogger(),
          now: nowMs,
        });
        await scheduler.runDueNow();
        scheduler.stop();
      };

      it("rejects stale editor and reschedule submits after a 9:00 send without re-arming or duplicating delivery", async () => {
        const t858 = Date.parse("2026-12-29T08:58:00.000Z");
        const t900 = Date.parse("2026-12-29T09:00:00.000Z");
        const t901 = Date.parse("2026-12-29T09:01:00.000Z");
        const t930 = Date.parse("2026-12-29T09:30:00.000Z");
        vi.useFakeTimers();
        vi.setSystemTime(t858);

        const created = createDraft(db, {
          text: "Ship at 9:00",
          schedule: schedule({ scheduledAt: new Date(t900).toISOString() }),
        });
        // Captured at 8:58 when editor / reschedule form opened.
        const openedVersion = {
          expectedUpdatedAt: created.updatedAt!,
          expectedStatus: created.status!,
        };

        const deliveries: string[] = [];
        vi.setSystemTime(t900);
        await runScheduledCycle(db, () => Date.now(), async () => {
          deliveries.push("sent");
        });
        expect(deliveries).toEqual(["sent"]);
        const sentRow = getDraft(db, created.id)!;
        expect(sentRow.status).toBe("sent");
        expect(sentRow.firedAt).toBe(new Date(t900).toISOString());

        // At 9:01, stale reschedule and stale text edit from the 8:58 form must both fail.
        vi.setSystemTime(t901);
        expect(() => updateDraft(db, {
          id: created.id,
          schedule: schedule({ scheduledAt: new Date(t930).toISOString() }),
          ...openedVersion,
        })).toThrow(/already sent/i);
        expect(() => updateDraft(db, {
          id: created.id,
          text: "Edited at 9:01 from stale editor",
          ...openedVersion,
        })).toThrow(/already sent/i);

        expect(getDraft(db, created.id)).toMatchObject({
          text: "Ship at 9:00",
          status: "sent",
          firedAt: new Date(t900).toISOString(),
        });

        // Advancing past 9:30 must NOT produce a duplicate delivery.
        vi.setSystemTime(t930 + 1_000);
        await runScheduledCycle(db, () => Date.now(), async () => {
          deliveries.push("duplicate");
        });
        expect(deliveries).toEqual(["sent"]);
      });

      it("rejects updateDraft on a sending row without invalidating its claim or causing a post-restart retry", async () => {
        const t900 = Date.parse("2026-12-29T09:00:00.000Z");
        const t930 = Date.parse("2026-12-29T09:30:00.000Z");
        vi.useFakeTimers();
        vi.setSystemTime(t900 - 60_000);

        const created = createDraft(db, {
          text: "Original text",
          schedule: schedule({ scheduledAt: new Date(t900).toISOString() }),
        });

        vi.setSystemTime(t900);
        const claimToken = claimScheduledDraft(db, created.id);
        expect(claimToken).toBeTruthy();

        let releaseDelivery!: () => void;
        const deliveries: string[] = [];
        const inFlight = deliverDraft(getDraft(db, created.id)!, {
          now: () => Date.now(),
          targetChatExists: () => true,
          attachmentsReady: () => true,
          sendToChat: async () => {
            deliveries.push("delivered");
            await new Promise<void>((resolve) => {
              releaseDelivery = resolve;
            });
          },
          createChatAndSend: async () => {},
          logger: createLogger(),
        });
        await Promise.resolve();

        // Every update shape while sending (guarded text edit, guarded reschedule,
        // unversioned text edit, unversioned iOS unschedule, unversioned iOS resend)
        // must be rejected without touching status or updated_at.
        const midFlightPayloads = [
          { id: created.id, text: "Edited mid-send", expectedUpdatedAt: created.updatedAt, expectedStatus: "scheduled" as const },
          { id: created.id, text: "Unversioned mid-send" },
          { id: created.id, schedule: schedule({ scheduledAt: new Date(t930).toISOString() }), expectedUpdatedAt: created.updatedAt, expectedStatus: "scheduled" as const },
          { id: created.id, unschedule: true },
          { id: created.id, schedule: schedule({ scheduledAt: new Date(t930).toISOString() }) },
        ];
        for (const payload of midFlightPayloads) {
          expect(() => updateDraft(db, payload)).toThrow(/currently being sent/i);
        }

        // The claim token in updated_at and the sending status must be untouched.
        const duringSend = db.get<{ status: string; updated_at: string; text: string }>(
          "select status, updated_at, text from prompt_stashes where id = ?",
          [created.id],
        );
        expect(duringSend).toEqual({
          status: "sending",
          updated_at: claimToken,
          text: "Original text",
        });

        // Delivery finishes and records sent using the original claim token.
        releaseDelivery();
        const outcome = await inFlight;
        expect(outcome.status).toBe("sent");
        expect(setDraftStatusIfSending(db, created.id, {
          status: "sent",
          firedAt: outcome.status === "sent" ? outcome.firedAt : null,
        }, claimToken!)).toBe(true);
        expect(getDraft(db, created.id)?.status).toBe("sent");

        // Simulated restart + stale sweep finds nothing stuck and delivers nothing again.
        const recover = createDraftClaimRecovery(db, () => null);
        expect(recover.releaseStale(t900 + 20 * 60_000)).toBe(0);
        expect(listDueScheduledDrafts(db, null, t930 + 60_000)).toEqual([]);
        expect(deliveries).toEqual(["delivered"]);
      });

      it("enforces guards atomically across SELECT/UPDATE interleaving and fallback DB adapters without runChanged", () => {
        const created = createDraft(db, { text: "race window", schedule: schedule() });
        let injectedClaim: string | null = null;
        const racingDb: DraftDb = {
          get: (sql, params) => db.get(sql, params),
          all: (sql, params) => db.all(sql, params),
          run: (sql, params) => db.run(sql, params),
          sync: db.sync,
          runChanged: (sql, params) => {
            if (!injectedClaim && sql.startsWith("update prompt_stashes set")) {
              injectedClaim = claimScheduledDraft(db, created.id);
            }
            return db.runChanged(sql, params);
          },
        };

        expect(() => updateDraft(racingDb, {
          id: created.id,
          text: "late write",
          expectedUpdatedAt: created.updatedAt,
          expectedStatus: "scheduled",
        })).toThrow(/currently being sent/i);
        expect(injectedClaim).toBeTruthy();
        expect(setDraftStatusIfSending(db, created.id, {
          status: "sent",
          firedAt: new Date().toISOString(),
        }, injectedClaim!)).toBe(true);
        expect(getDraft(db, created.id)).toMatchObject({ text: "race window", status: "sent" });

        // Narrow DraftDb without runChanged still enforces normal guarded edit, unschedule, and missing rows.
        const noRunChangedDb: DraftDb = {
          get: (sql, params) => db.get(sql, params),
          all: (sql, params) => db.all(sql, params),
          run: (sql, params) => db.run(sql, params),
          sync: db.sync,
        };
        const editable = createDraft(db, { text: "initial", schedule: schedule() });
        const edited = updateDraft(noRunChangedDb, {
          id: editable.id,
          text: "edited",
          expectedUpdatedAt: editable.updatedAt,
          expectedStatus: "scheduled",
        });
        expect(edited).toMatchObject({ text: "edited", status: "scheduled" });
        expect(updateDraft(noRunChangedDb, {
          id: editable.id,
          unschedule: true,
          expectedUpdatedAt: edited!.updatedAt,
          expectedStatus: "scheduled",
        })).toMatchObject({ kind: "draft", status: "draft", scheduledAt: null });
        expect(updateDraft(noRunChangedDb, {
          id: "missing-draft",
          text: "nope",
          expectedUpdatedAt: edited!.updatedAt,
          expectedStatus: "draft",
        })).toBeNull();
      });

      it("handles unversioned old-client / iOS unschedule and resend payloads safely while preserving explicit resend", () => {
        // 1. Already-sent row: unversioned iOS Unschedule (WorkDrafts.swift:585) and
        //    unversioned iOS Resend / stale old-client reschedule (WorkDrafts.swift:630)
        //    are both rejected so an already-sent row is neither reverted nor re-armed.
        const sentDraft = createDraft(db, { text: "already delivered", schedule: schedule() });
        const claim = claimScheduledDraft(db, sentDraft.id)!;
        expect(setDraftStatusIfSending(db, sentDraft.id, {
          status: "sent",
          firedAt: new Date().toISOString(),
        }, claim)).toBe(true);
        const sentSnapshot = getDraft(db, sentDraft.id)!;

        expect(() => updateDraft(db, { id: sentDraft.id, unschedule: true })).toThrow(/already sent/i);
        expect(() => updateDraft(db, { id: sentDraft.id, schedule: schedule() })).toThrow(/already sent/i);
        expect(getDraft(db, sentDraft.id)).toMatchObject({
          kind: "scheduled",
          status: "sent",
          firedAt: sentSnapshot.firedAt,
        });

        // 2. Explicit intentional reschedule of an already-sent row succeeds when the
        //    caller proves it observed `status: "sent"` and the current `updatedAt`.
        const later = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
        const intentionallyRearmed = updateDraft(db, {
          id: sentDraft.id,
          schedule: schedule({ scheduledAt: later }),
          expectedStatus: "sent",
          expectedUpdatedAt: sentSnapshot.updatedAt,
        });
        expect(intentionallyRearmed).toMatchObject({
          kind: "scheduled",
          status: "scheduled",
          scheduledAt: later,
        });

        // 3. Unversioned iOS explicit Resend and Unschedule on missed/blocked rows
        //    (the only rows where iOS renders Resend) continue to work.
        for (const terminalStatus of ["missed", "blocked"] as const) {
          const needsYou = createDraft(db, { text: `retry ${terminalStatus}`, schedule: schedule() });
          setDraftStatus(db, needsYou.id, { status: terminalStatus, lastError: "Needs you" });
          const resent = updateDraft(db, { id: needsYou.id, schedule: schedule({ scheduledAt: later }) });
          expect(resent).toMatchObject({ kind: "scheduled", status: "scheduled", scheduledAt: later, lastError: null });

          setDraftStatus(db, needsYou.id, { status: terminalStatus, lastError: "Needs you" });
          const unscheduled = updateDraft(db, { id: needsYou.id, unschedule: true });
          expect(unscheduled).toMatchObject({ kind: "draft", status: "draft", scheduledAt: null });
        }
      });

      it("detects second-editor conflicts even within the same millisecond and after same-ms delivery", () => {
        const pinnedMs = Date.parse("2026-12-29T10:00:00.000Z");
        vi.useFakeTimers();
        vi.setSystemTime(pinnedMs);

        const created = createDraft(db, { text: "v1" });
        const editorAVersion = { expectedUpdatedAt: created.updatedAt!, expectedStatus: created.status! };
        const editorBVersion = { expectedUpdatedAt: created.updatedAt!, expectedStatus: created.status! };

        // Editor A saves within the exact same millisecond.
        const afterA = updateDraft(db, { id: created.id, text: "v2 by A", ...editorAVersion });
        expect(afterA?.text).toBe("v2 by A");
        expect(afterA?.updatedAt).not.toBe(created.updatedAt);

        // Editor B still holds the initial timestamp and must be rejected.
        expect(() => updateDraft(db, {
          id: created.id,
          text: "v2 by B",
          ...editorBVersion,
        })).toThrow(/updated elsewhere/i);
        expect(getDraft(db, created.id)?.text).toBe("v2 by A");

        // Claim + outcome in the exact same millisecond must also strictly advance updated_at
        // (never falling back to the pre-claim timestamp).
        const scheduled = createDraft(db, {
          text: "fast delivery",
          schedule: schedule({ scheduledAt: new Date(pinnedMs + 60_000).toISOString() }),
        });
        const preClaimUpdatedAt = scheduled.updatedAt!;
        const claim = claimScheduledDraft(db, scheduled.id)!;
        expect(claim).not.toBe(preClaimUpdatedAt);
        expect(setDraftStatusIfSending(db, scheduled.id, {
          status: "sent",
          firedAt: new Date(pinnedMs).toISOString(),
        }, claim)).toBe(true);
        const sent = getDraft(db, scheduled.id)!;
        expect(sent.updatedAt).not.toBe(preClaimUpdatedAt);
        expect(sent.updatedAt).not.toBe(claim);
        expect(Date.parse(sent.updatedAt!)).toBeGreaterThan(Date.parse(claim));
      });

      it("supports optimistic guards on legacy rows with null updated_at and status", () => {
        const createdAt = "2026-01-15T12:00:00.000Z";
        insertSyncedDrafts(db, { id: "legacy-row", createdAt });

        const loaded = getDraft(db, "legacy-row")!;
        expect(loaded.updatedAt).toBe(createdAt);
        expect(loaded.status).toBe("draft");

        // Wrong version or status is rejected without mutating the legacy row.
        expect(() => updateDraft(db, {
          id: "legacy-row",
          text: "wrong version",
          expectedUpdatedAt: "2026-01-15T11:59:59.000Z",
          expectedStatus: "draft",
        })).toThrow(/updated elsewhere/i);
        expect(() => updateDraft(db, {
          id: "legacy-row",
          text: "wrong status",
          expectedUpdatedAt: createdAt,
          expectedStatus: "scheduled",
        })).toThrow(/changed while you were editing/i);

        // Matching legacy guard succeeds and stamps a strictly newer updated_at.
        const updated = updateDraft(db, {
          id: "legacy-row",
          text: "edited legacy",
          expectedUpdatedAt: createdAt,
          expectedStatus: "draft",
        });
        expect(updated?.text).toBe("edited legacy");
        expect(updated?.updatedAt).not.toBe(createdAt);

        // A second editor holding the original legacy created_at is now rejected.
        expect(() => updateDraft(db, {
          id: "legacy-row",
          text: "stale legacy edit",
          expectedUpdatedAt: createdAt,
          expectedStatus: "draft",
        })).toThrow(/updated elsewhere/i);
      });

      it("skips a second due draft edited or moved into the future while the first dispatch awaits", async () => {
        const t858 = Date.parse("2026-12-29T08:58:00.000Z");
        const t900 = Date.parse("2026-12-29T09:00:00.000Z");
        const t1000 = Date.parse("2026-12-29T10:00:00.000Z");
        vi.useFakeTimers();
        vi.setSystemTime(t858);

        // Case A: Second due draft is rescheduled into the future (+1h) while first awaits.
        const firstA = createDraft(db, {
          text: "first A",
          schedule: schedule({ scheduledAt: new Date(t900).toISOString() }),
        });
        const secondA = createDraft(db, {
          text: "second A",
          schedule: schedule({ scheduledAt: new Date(t900).toISOString() }),
        });

        vi.setSystemTime(t900);
        const deliveredA: string[] = [];
        let releaseFirstA!: () => void;
        const cycleA = runScheduledCycle(db, () => Date.now(), async ({ text }) => {
          deliveredA.push(text);
          if (text === "first A") {
            await new Promise<void>((resolve) => {
              releaseFirstA = resolve;
            });
          }
        }, { useVersionedClaim: true });
        await vi.waitFor(() => { expect(deliveredA).toEqual(["first A"]); });

        // Move secondA to 10:00 while firstA is in flight.
        updateDraft(db, {
          id: secondA.id,
          schedule: schedule({ scheduledAt: new Date(t1000).toISOString() }),
          expectedUpdatedAt: secondA.updatedAt,
          expectedStatus: "scheduled",
        });
        releaseFirstA();
        await cycleA;

        // secondA must NOT have been delivered at 9:00; it stays armed for 10:00.
        expect(deliveredA).toEqual(["first A"]);
        expect(getDraft(db, firstA.id)?.status).toBe("sent");
        expect(getDraft(db, secondA.id)).toMatchObject({
          status: "scheduled",
          scheduledAt: new Date(t1000).toISOString(),
        });

        // At 10:00, secondA fires cleanly.
        vi.setSystemTime(t1000);
        await runScheduledCycle(db, () => Date.now(), async ({ text }) => {
          deliveredA.push(text);
        }, { useVersionedClaim: true });
        expect(deliveredA).toEqual(["first A", "second A"]);
        expect(getDraft(db, secondA.id)?.status).toBe("sent");

        // Case B: Second due draft's text is edited while first awaits; stale v1 must NOT be delivered.
        db.run("delete from prompt_stashes");
        vi.setSystemTime(t858);
        const firstB = createDraft(db, {
          text: "first B",
          schedule: schedule({ scheduledAt: new Date(t900).toISOString() }),
        });
        const secondB = createDraft(db, {
          text: "second B v1",
          schedule: schedule({ scheduledAt: new Date(t900).toISOString() }),
        });

        vi.setSystemTime(t900);
        const deliveredB: string[] = [];
        let releaseFirstB!: () => void;
        const cycleB = runScheduledCycle(db, () => Date.now(), async ({ text }) => {
          deliveredB.push(text);
          if (text === "first B") {
            await new Promise<void>((resolve) => {
              releaseFirstB = resolve;
            });
          }
        }, { useVersionedClaim: true });
        await vi.waitFor(() => { expect(deliveredB).toEqual(["first B"]); });

        updateDraft(db, {
          id: secondB.id,
          text: "second B v2",
          expectedUpdatedAt: secondB.updatedAt,
          expectedStatus: "scheduled",
        });
        releaseFirstB();
        await cycleB;

        // Stale v1 was skipped; next tick delivers fresh v2.
        expect(deliveredB).toEqual(["first B"]);
        expect(getDraft(db, firstB.id)?.status).toBe("sent");
        expect(getDraft(db, secondB.id)).toMatchObject({ text: "second B v2", status: "scheduled" });

        await runScheduledCycle(db, () => Date.now(), async ({ text }) => {
          deliveredB.push(text);
        }, { useVersionedClaim: true });
        expect(deliveredB).toEqual(["first B", "second B v2"]);
        expect(getDraft(db, secondB.id)?.status).toBe("sent");
      });
    });
  });
});
