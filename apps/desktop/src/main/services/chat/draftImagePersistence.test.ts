import { describe, expect, it, vi } from "vitest";
import { createService, fs, path, tmpRoot } from "./agentChatService.testHarness";
import { createDraft } from "./draftService";
import { openFreshKvDb } from "../../../test/freshKvDb";
import { symlinksSupported } from "../../../test/symlinks";

function createLogger() {
  return {
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
  } as const;
}

describe("draft image persistence across cleanup and scheduled delivery", () => {
  it.skipIf(!symlinksSupported)("preserves old draft images referenced through a migrated .ade -> .daex symlink", () => {
    const daexDir = path.join(tmpRoot, ".daex");
    const attachDir = path.join(daexDir, "attachments");
    fs.mkdirSync(attachDir, { recursive: true });
    const adeLink = path.join(tmpRoot, ".ade");
    if (fs.existsSync(adeLink)) fs.rmSync(adeLink, { recursive: true, force: true });
    fs.symlinkSync(daexDir, adeLink, "dir");

    const migratedImage = path.join(attachDir, "migrated-draft.png");
    const unreferencedImage = path.join(attachDir, "unreferenced-old.png");
    const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    for (const file of [migratedImage, unreferencedImage]) {
      fs.writeFileSync(file, "image data");
      fs.utimesSync(file, eightDaysAgo, eightDaysAgo);
    }

    const { service } = createService({
      db: {
        getJson: vi.fn(),
        setJson: vi.fn(),
        run: vi.fn(),
        get: vi.fn().mockReturnValue({ site_id: "site-a" }),
        all: vi.fn().mockReturnValue([
          {
            attachments_json: JSON.stringify([
              { path: path.join(adeLink, "attachments", "migrated-draft.png"), type: "image" },
            ]),
            attachment_origin_site_id: "site-a",
          },
        ]),
      },
    });

    service.cleanupStaleAttachments();

    expect(fs.existsSync(migratedImage)).toBe(true);
    expect(fs.existsSync(unreferencedImage)).toBe(false);
  });

  it("preserves old draft images referenced by project-relative paths while sweeping unreferenced files", () => {
    const attachDir = path.join(tmpRoot, ".ade", "attachments");
    fs.mkdirSync(attachDir, { recursive: true });
    const relativeImage = path.join(attachDir, "relative-draft.png");
    const unreferencedImage = path.join(attachDir, "stale-orphan.png");
    const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    for (const file of [relativeImage, unreferencedImage]) {
      fs.writeFileSync(file, "image data");
      fs.utimesSync(file, eightDaysAgo, eightDaysAgo);
    }

    const { service } = createService({
      db: {
        getJson: vi.fn(),
        setJson: vi.fn(),
        run: vi.fn(),
        get: vi.fn().mockReturnValue({ site_id: "site-a" }),
        all: vi.fn().mockReturnValue([
          {
            attachments_json: JSON.stringify([
              { path: path.join(".ade", "attachments", "relative-draft.png"), type: "image" },
            ]),
            attachment_origin_site_id: "site-a",
          },
        ]),
      },
    });

    service.cleanupStaleAttachments();

    expect(fs.existsSync(relativeImage)).toBe(true);
    expect(fs.existsSync(unreferencedImage)).toBe(false);
  });

  it("resolves project-relative draft images during scheduled send and holds when the image file is missing", async () => {
    const adeDir = path.join(tmpRoot, ".ade");
    fs.mkdirSync(path.join(adeDir, "artifacts"), { recursive: true });
    fs.mkdirSync(path.join(adeDir, "attachments"), { recursive: true });
    const db = await openFreshKvDb(path.join(adeDir, "ade.db"), createLogger() as never);
    try {
      const { service } = createService({ db });
      const relativePath = path.join(".ade", "attachments", "scheduled.png");
      const fullPath = path.join(tmpRoot, relativePath);
      fs.writeFileSync(fullPath, Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]));

      const presentDraft = createDraft(db, {
        text: "send with relative image",
        attachments: [{ path: relativePath, type: "image" }],
        schedule: {
          scheduledAt: new Date(Date.now() + 60_000).toISOString(),
          targetKind: "existing",
          targetSessionId: "missing-chat-proves-past-image-gate",
        },
      });
      // Past the image readiness check, it reaches target validation ("aimed at is gone").
      await expect(service.sendDraftNow(presentDraft.id)).resolves.toMatchObject({
        ok: false,
        error: expect.stringMatching(/gone/i),
      });

      fs.truncateSync(fullPath);
      await expect(service.sendDraftNow(presentDraft.id)).resolves.toMatchObject({
        ok: false,
        error: expect.stringMatching(/images/i),
      });
      fs.unlinkSync(fullPath);
      const missingDraft = createDraft(db, {
        text: "send with missing image",
        attachments: [{ path: relativePath, type: "image" }],
        schedule: {
          scheduledAt: new Date(Date.now() + 60_000).toISOString(),
          targetKind: "existing",
          targetSessionId: "missing-chat-proves-held-at-image-gate",
        },
      });
      // Missing image holds BEFORE target validation.
      await expect(service.sendDraftNow(missingDraft.id)).resolves.toMatchObject({
        ok: false,
        error: expect.stringMatching(/images/i),
      });
    } finally {
      db.close();
    }
  });

  it("skips sync realpath lookups for recent files and when no draft attachments are protected", () => {
    const attachDir = path.join(tmpRoot, ".ade", "attachments");
    fs.mkdirSync(attachDir, { recursive: true });
    const recentFile = path.join(attachDir, "recent.png");
    const oldFile = path.join(attachDir, "old.png");
    fs.writeFileSync(recentFile, "recent");
    fs.writeFileSync(oldFile, "old");
    const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    fs.utimesSync(oldFile, eightDaysAgo, eightDaysAgo);

    const { service } = createService({
      db: {
        getJson: vi.fn(),
        setJson: vi.fn(),
        run: vi.fn(),
        get: vi.fn().mockReturnValue({ site_id: "site-a" }),
        all: vi.fn().mockReturnValue([]),
      },
    });
    const realpathSpy = vi.spyOn(fs.realpathSync, "native");
    try {
      service.cleanupStaleAttachments();
      const attachmentRealpaths = realpathSpy.mock.calls.filter(([target]) => (
        String(target).includes("recent.png") || String(target).includes("old.png")
      ));
      expect(attachmentRealpaths).toEqual([]);
      expect(fs.existsSync(recentFile)).toBe(true);
      expect(fs.existsSync(oldFile)).toBe(false);
    } finally {
      realpathSpy.mockRestore();
    }
  });

  it("protects older draft images when site id is transiently unavailable without extending orphan retention", () => {
    const attachDir = path.join(tmpRoot, ".ade", "attachments");
    fs.mkdirSync(attachDir, { recursive: true });
    const retainedImage = path.join(attachDir, "retained.png");
    const orphanImage = path.join(attachDir, "orphan.png");
    const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    for (const file of [retainedImage, orphanImage]) {
      fs.writeFileSync(file, "image data");
      fs.utimesSync(file, eightDaysAgo, eightDaysAgo);
    }

    const { service } = createService({
      db: {
        getJson: vi.fn(),
        setJson: vi.fn(),
        run: vi.fn(),
        // Transiently missing site ID (e.g. crsql_site_id() unavailable).
        get: vi.fn().mockImplementation(() => { throw new Error("SQLITE_BUSY"); }),
        all: vi.fn().mockReturnValue([
          {
            attachments_json: JSON.stringify([{ path: retainedImage, type: "image" }]),
            attachment_origin_site_id: "site-a",
          },
        ]),
      },
    });

    service.cleanupStaleAttachments();

    expect(fs.existsSync(retainedImage)).toBe(true);
    expect(fs.existsSync(orphanImage)).toBe(false);
  });

  it("does not recursively sweep an old subdirectory containing a retained draft image", () => {
    const attachDir = path.join(tmpRoot, ".ade", "attachments");
    const nestedDir = path.join(attachDir, "nested");
    fs.mkdirSync(nestedDir, { recursive: true });
    const retainedInSubdir = path.join(nestedDir, "kept.png");
    const staleSibling = path.join(nestedDir, "stale-sibling.png");
    const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    for (const file of [retainedInSubdir, staleSibling]) {
      fs.writeFileSync(file, "image data");
      fs.utimesSync(file, eightDaysAgo, eightDaysAgo);
    }
    fs.utimesSync(nestedDir, eightDaysAgo, eightDaysAgo);

    const { service } = createService({
      db: {
        getJson: vi.fn(),
        setJson: vi.fn(),
        run: vi.fn(),
        get: vi.fn().mockReturnValue({ site_id: "site-a" }),
        all: vi.fn().mockReturnValue([
          {
            attachments_json: JSON.stringify([{ path: retainedInSubdir, type: "image" }]),
            attachment_origin_site_id: "site-a",
          },
        ]),
      },
    });

    service.cleanupStaleAttachments();

    expect(fs.existsSync(retainedInSubdir)).toBe(true);
    expect(fs.existsSync(staleSibling)).toBe(false);
  });
});
