import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { decode as decodeJpeg } from "jpeg-js";
import { PNG } from "pngjs";
import * as git from "../git/git";
import * as exchange from "../shared/replaceKeepingOriginal";
import { createDiffService } from "../diffs/diffService";
import { createExternalFilesWorkspaceRegistry, createFileService } from "./fileService";
import { expectedErrorKind } from "../../../shared/expectedError";
import { projectAttachmentsDir } from "../../../shared/chatAttachmentStagingFs";
import { gitGrepArgs } from "./fileSearchIndexService";

function createLaneServiceStub(rootPath: string) {
  return {
    getLaneBaseAndBranch: () => ({ worktreePath: rootPath }),
    resolveWorkspaceById: vi.fn(() => ({
      id: "workspace-1",
      laneId: "workspace-1",
      rootPath,
    })),
    getFilesWorkspaces: vi.fn(() => []),
  } as any;
}

function removeTestTree(rootPath: string): void {
  fs.rmSync(rootPath, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 100,
  });
}

describe("fileService", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("never redirects a stale external tab to a lane, even on save, and allows explicit reopen", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-external-"));
    const lane = createLaneServiceStub(root);
    const service = createFileService({ laneService: lane, externalWorkspaces: createExternalFilesWorkspaceRegistry() });
    try {
      const file = path.join(root, "notes.txt");
      fs.writeFileSync(file, "original");
      const previous = await createExternalFilesWorkspaceRegistry().openPath({ path: file });
      const tab = { workspaceId: previous.workspace.id, path: "notes.txt" };
      await expect(service.readFile(tab)).rejects.toThrow();
      await expect(service.watchWorkspace({ ...tab, includeIgnored: true }, () => {}, 1)).rejects.toThrow();
      expect(() => service.writeWorkspaceText({ ...tab, text: "other project" })).toThrow();
      expect(lane.resolveWorkspaceById).not.toHaveBeenCalled();
      expect(fs.readFileSync(file, "utf8")).toBe("original");
      await service.openExternalPath({ path: file });
      await expect(service.readFile(tab)).resolves.toMatchObject({ content: "original" });
    } finally {
      service.dispose();
      removeTestTree(root);
    }
  });

  it("preserves non-escape filesystem errors while resolving workspace paths", async () => {
    const rootPath = fs.mkdtempSync(path.join(os.tmpdir(), "ade-file-service-"));
    const rootReal = fs.realpathSync(rootPath);
    const blockedPath = path.join(rootReal, "blocked");
    const permissionError = Object.assign(new Error("permission denied"), { code: "EACCES" as const });
    const originalLstatSync = fs.lstatSync.bind(fs);

    const laneService = createLaneServiceStub(rootPath);

    const service = createFileService({ laneService });
    const spy = vi.spyOn(fs, "lstatSync").mockImplementation(((filePath: fs.PathLike) => {
      if (String(filePath) === blockedPath) {
        throw permissionError;
      }
      return originalLstatSync(filePath);
    }) as typeof fs.lstatSync);

    try {
      await expect(
        service.readFile({
          workspaceId: "workspace-1",
          path: "blocked/child.txt",
        })
      ).rejects.toThrow(permissionError);
    } finally {
      spy.mockRestore();
      removeTestTree(rootPath);
    }
  });

  it("falls back from native realpath UNKNOWN and marks unresolvable host links expected", async () => {
    const rootPath = fs.mkdtempSync(path.join(os.tmpdir(), "ade-file-service-unknown-"));
    const rootReal = fs.realpathSync(rootPath);
    const targetFile = path.join(rootReal, "hello.txt");
    fs.writeFileSync(targetFile, "hi\n", "utf8");
    const service = createFileService({ laneService: createLaneServiceStub(rootPath) });
    const unknownError = Object.assign(new Error(`UNKNOWN: unknown error, realpath '${targetFile}'`), { code: "UNKNOWN" as const });
    const origNative = fs.realpathSync.native.bind(fs);
    const origRealpath = fs.realpathSync.bind(fs);
    const nativeSpy = vi.spyOn(fs.realpathSync, "native").mockImplementation(((p: fs.PathLike) => {
      if (String(p) === targetFile) throw unknownError;
      return origNative(p);
    }) as typeof fs.realpathSync.native);

    try {
      await expect(service.readFile({ workspaceId: "workspace-1", path: "hello.txt" })).resolves.toMatchObject({ content: "hi\n" });

      vi.spyOn(fs, "realpathSync").mockImplementation(((p: fs.PathLike) => {
        if (String(p) === targetFile) throw unknownError;
        return origRealpath(p);
      }) as typeof fs.realpathSync);
      let caught: unknown = null;
      try {
        await service.readFile({ workspaceId: "workspace-1", path: "hello.txt" });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(Error);
      expect(expectedErrorKind(caught)).toBe("environment");
    } finally {
      nativeSpy.mockRestore();
      removeTestTree(rootPath);
    }
  });

  // Windows makes file links only with Developer Mode or admin rights.
  it.skipIf(process.platform === "win32")("refuses a project link into DAEX's runtime folders, also for a diff", async () => {
    const rootPath = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ade-file-service-data-link-")));
    const service = createFileService({ laneService: createLaneServiceStub(rootPath) });
    const diffs = createDiffService({ laneService: createLaneServiceStub(rootPath) });
    try {
      for (const folder of [".ade/secrets", ".ade/agent-configs", ".ade/cto", ".ade/skills", "app/.ade/secrets"]) {
        fs.mkdirSync(path.join(rootPath, folder), { recursive: true });
        fs.writeFileSync(path.join(rootPath, folder, "key"), "TOKEN");
      }
      fs.symlinkSync(path.join("app", ".ade", "secrets", "key"), path.join(rootPath, "inner"));
      fs.writeFileSync(path.join(rootPath, ".ade", "ade.db.bak"), "TOKEN");
      fs.symlinkSync(".ade", path.join(rootPath, ".daex"));
      fs.symlinkSync(path.join(".ade", "secrets", "key"), path.join(rootPath, "notes"));
      fs.symlinkSync(path.join(".ade", "secrets"), path.join(rootPath, "docs"));
      fs.symlinkSync(path.join(".ade", "agent-configs"), path.join(rootPath, "conf"));
      fs.symlinkSync(path.join(".ade", "ade.db.bak"), path.join(rootPath, "old"));
      fs.symlinkSync(".ade", path.join(rootPath, "all"));
      // The Files tab opens the first two by their own path, under both names of the folder, and a project shares its skills.
      for (const file of [".ade/agent-configs/key", ".daex/agent-configs/key", "all/skills/key"]) {
        expect((await service.readFile({ workspaceId: "workspace-1", path: file })).content).toBe("TOKEN");
      }
      for (const file of ["notes", "docs/key", "conf/key", "old", "all/cto/key", "inner"]) {
        await expect(service.readFile({ workspaceId: "workspace-1", path: file }), file).rejects.toThrow("runtime paths");
        await expect(diffs.getFileDiff({ laneId: "lane-1", filePath: file, mode: "unstaged" }), file).rejects.toThrow("runtime paths");
      }
    } finally {
      service.dispose();
      removeTestTree(rootPath);
    }
  });

  // A lane-sharing guest's read (`refuseIgnored`): never a file git ignores,
  // nothing under `.ade/`, and no link that resolves to either.
  it.each<[string, string, boolean]>([
    ["a tracked file", "src/index.ts", true],
    ["a gitignored secret", ".env", false],
    ["a file in a gitignored folder", "secrets/key.pem", false],
    ["a file under .ade", ".ade/notes/project.md", false],
    // Windows makes links only with Developer Mode or admin rights.
    ...(process.platform === "win32" ? [] : [["a link to a gitignored secret", "src/env-link", false] as [string, string, boolean]]),
  ])("refuses a guest read of %s unless git tracks it", async (_label, relPath, readable) => {
    const rootPath = fs.mkdtempSync(path.join(os.tmpdir(), "ade-file-service-guest-"));
    execFileSync("git", ["init"], { cwd: rootPath, stdio: "ignore" });
    const service = createFileService({ laneService: createLaneServiceStub(rootPath) });
    try {
      fs.mkdirSync(path.join(rootPath, "src"), { recursive: true });
      fs.mkdirSync(path.join(rootPath, "secrets"), { recursive: true });
      fs.mkdirSync(path.join(rootPath, ".ade", "notes"), { recursive: true });
      fs.writeFileSync(path.join(rootPath, ".gitignore"), ".env\nsecrets/\n", "utf8");
      fs.writeFileSync(path.join(rootPath, ".env"), "TOKEN=1\n", "utf8");
      fs.writeFileSync(path.join(rootPath, "secrets", "key.pem"), "KEY\n", "utf8");
      fs.writeFileSync(path.join(rootPath, ".ade", "notes", "project.md"), "notes\n", "utf8");
      fs.writeFileSync(path.join(rootPath, "src", "index.ts"), "export {};\n", "utf8");
      if (relPath === "src/env-link") fs.symlinkSync(path.join(rootPath, ".env"), path.join(rootPath, "src", "env-link"));
      // Each read starts only when the one before it is awaited: a rejection never waits unhandled.
      const read = () => service.readFile({ workspaceId: "workspace-1", path: relPath, refuseIgnored: true });
      const range = () => service.readFileRange({ workspaceId: "workspace-1", path: relPath, offset: 0, refuseIgnored: true });
      if (readable) {
        await expect(read()).resolves.toMatchObject({ content: "export {};\n" });
        await expect(range()).resolves.toBeTruthy();
      } else {
        await expect(read()).rejects.toThrow("not shared");
        await expect(range()).rejects.toThrow("not shared");
      }
    } finally {
      removeTestTree(rootPath);
    }
  });

  it.each(["complete", "failed", "truncated"])("preserves wide folder visibility with a %s Git listing", async (listing) => {
    const rootPath = fs.mkdtempSync(path.join(os.tmpdir(), "ade-wide-tree-"));
    const parentPath = "src[1]";
    const dir = path.join(rootPath, parentPath);
    try {
      execFileSync("git", ["init", "-q"], { cwd: rootPath });
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(rootPath, ".gitignore"), "*.log\n");
      const tracked = Array.from({ length: 128 }, (_, i) => `tracked-${i}.log`);
      for (const name of tracked) fs.writeFileSync(path.join(dir, name), "");
      execFileSync("git", ["--literal-pathspecs", "add", "-f", "--", parentPath], { cwd: rootPath });
      fs.writeFileSync(path.join(dir, "new.ts"), "");
      fs.writeFileSync(path.join(dir, "hidden.log"), "");
      if (listing !== "complete") {
        const runGit = git.runGit;
        vi.spyOn(git, "runGit").mockImplementation(async (args, options) => {
          if (!args.includes("ls-files")) return runGit(args, options);
          // A partial last filename must never be accepted as a tracked path.
          return {
            exitCode: listing === "failed" ? 1 : 0,
            stdoutTruncated: listing === "truncated",
            stdout: `${parentPath}/hidden.log`,
            stderr: "",
          };
        });
      }
      const service = createFileService({ laneService: createLaneServiceStub(rootPath) });
      // A cold listing starts git status in the background. Finish that read
      // first so Git cannot still hold the working directory during cleanup.
      await service.refreshGitDecorations({ workspaceId: "workspace-1", forceFresh: true });
      const page = await service.listTreeChildren({ workspaceId: "workspace-1", parentPath });
      expect(page.children.map((child) => child.name).sort()).toEqual([...tracked, "new.ts"].sort());
    } finally {
      removeTestTree(rootPath);
    }
  });

  it("filters tracked-but-gitignored and .ade files out of searchText and quickOpen when refuseIgnored is true", async () => {
    const rootPath = fs.mkdtempSync(path.join(os.tmpdir(), "ade-file-service-guest-search-"));
    const service = createFileService({ laneService: createLaneServiceStub(rootPath) });
    try {
      const git = (args: string[]) => execFileSync("git", args, { cwd: rootPath, stdio: "ignore" });
      git(["init"]);
      git(["config", "user.email", "test@example.com"]);
      git(["config", "user.name", "Test"]);
      fs.mkdirSync(path.join(rootPath, "src"), { recursive: true });
      fs.mkdirSync(path.join(rootPath, "secrets"), { recursive: true });
      fs.mkdirSync(path.join(rootPath, ".ade", "notes"), { recursive: true });
      fs.writeFileSync(path.join(rootPath, ".gitignore"), ".env\nsecrets/\n", "utf8");
      fs.writeFileSync(path.join(rootPath, ".env"), "NEEDLE_SECRET=1\n", "utf8");
      fs.writeFileSync(path.join(rootPath, "secrets", "秘密.txt"), "NEEDLE_SECRET=2\n", "utf8");
      fs.writeFileSync(path.join(rootPath, ".ade", "notes", "p.md"), "NEEDLE_SECRET\n", "utf8");
      fs.writeFileSync(path.join(rootPath, "src", "ok.ts"), "export const x = 'NEEDLE_SECRET';\n", "utf8");
      // Force-track ignored ASCII + Unicode files so `git grep` finds them as tracked-but-gitignored files.
      git(["add", "-f", ".env", "secrets/秘密.txt", "src/ok.ts", ".gitignore"]);
      git(["commit", "-m", "init"]);

      // Even with limit: 1, ignored matches must not crowd out visible results.
      const matches = await service.searchText({ workspaceId: "workspace-1", query: "NEEDLE_SECRET", limit: 1, refuseIgnored: true });
      expect(matches.map((m) => m.path)).toEqual(["src/ok.ts"]);

      const quick = await service.quickOpen({ workspaceId: "workspace-1", query: "env", refuseIgnored: true });
      expect(quick.some((item) => item.path === ".env")).toBe(false);
      const unicodeQuick = await service.quickOpen({ workspaceId: "workspace-1", query: "秘密", refuseIgnored: true });
      expect(unicodeQuick.some((item) => item.path.includes("秘密"))).toBe(false);

      // A browser diff save can reach this warm index with no watcher attached.
      const findNewFile = () => service.quickOpen({ workspaceId: "workspace-1", query: "new-file" });
      service.writeTextAtomic({ laneId: "workspace-1", relPath: "src/new-file.ts", text: "saved" });
      expect((await findNewFile()).map((item) => item.path)).toEqual(["src/new-file.ts"]);
      const ignoreFile = fs.existsSync(path.join(rootPath, ".GITIGNORE")) ? ".GITIGNORE" : ".gitignore";
      service.writeTextAtomic({ laneId: "workspace-1", relPath: ignoreFile, text: ".env\nsecrets/\nsrc/new-file.ts\n" });
      expect(await findNewFile()).toEqual([]);
    } finally {
      removeTestTree(rootPath);
    }
  });

  it("does not search through a directory link after a save warmed the name index", async () => {
    const rootPath = fs.mkdtempSync(path.join(os.tmpdir(), "ade-file-search-"));
    const service = createFileService({ laneService: createLaneServiceStub(rootPath) });
    const search = async () => (await service.searchText({
      workspaceId: "workspace-1", query: "search sample", includeIgnored: true,
    })).map((match) => match.path).sort();
    try {
      // Keep Git discovery inside this non-repository even with a custom TMPDIR.
      vi.stubEnv("GIT_CEILING_DIRECTORIES", fs.realpathSync(path.dirname(rootPath)));
      const source = path.join(rootPath, "source");
      const alias = path.join(rootPath, "alias");
      fs.mkdirSync(source);
      fs.writeFileSync(path.join(source, "note.txt"), "search sample");
      expect(await search()).toEqual(["source/note.txt"]);
      service.writeTextAtomic({ laneId: "workspace-1", relPath: "alias/note.txt", text: "search sample" });
      expect(await search()).toEqual(["alias/note.txt", "source/note.txt"]);
      fs.renameSync(alias, path.join(rootPath, "saved"));
      fs.symlinkSync(source, alias, "junction");
      expect(await search()).toEqual(["source/note.txt"]);
    } finally {
      vi.unstubAllEnvs();
      service.dispose();
      removeTestTree(rootPath);
    }
  });

  // A chat's picture, by the absolute path its transcript lists: readable for
  // a lane of the project, from the attachments folder only, and only a picture.
  it("reads a chat's picture only from the project's attachments folder, and never for a guest", async () => {
    const projectRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ade-file-service-chat-picture-")));
    const laneRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-file-service-chat-picture-lane-"));
    const service = createFileService({ laneService: createLaneServiceStub(laneRoot), projectRoot });
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
    try {
      const attachments = projectAttachmentsDir(projectRoot);
      const secrets = path.join(path.dirname(attachments), "secrets");
      fs.mkdirSync(attachments, { recursive: true });
      fs.mkdirSync(secrets, { recursive: true });
      const picture = path.join(attachments, "shot.png");
      const outside = path.join(secrets, "key.png");
      fs.writeFileSync(picture, png);
      fs.writeFileSync(outside, png);
      fs.writeFileSync(path.join(attachments, "notes.png"), "TOKEN=1\n", "utf8");
      const read = (filePath: string, guest = false) =>
        service.readFile({ workspaceId: "workspace-1", path: filePath, ...(guest ? { refuseIgnored: true } : {}) });

      await expect(read(picture)).resolves.toMatchObject({
        content: png.toString("base64"),
        encoding: "base64",
        previewKind: "image",
        mimeType: "image/png",
      });
      // The bytes decide, not the name.
      await expect(read(path.join(attachments, "notes.png"))).rejects.toThrow(/PNG, JPEG, WebP or GIF/);
      await expect(read(outside)).rejects.toThrow();
      await expect(read(picture, true)).rejects.toThrow();
      // Windows makes links only with Developer Mode or admin rights.
      if (process.platform !== "win32") {
        const link = path.join(attachments, "link.png");
        fs.symlinkSync(outside, link);
        await expect(read(link)).rejects.toThrow();
      }
    } finally {
      removeTestTree(projectRoot);
      removeTestTree(laneRoot);
    }
  });

  it("sends a screenshot over the picture limit as a JPEG of the same size, only when asked and never to a guest", async () => {
    const laneRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ade-file-service-screenshot-")));
    const service = createFileService({ laneService: createLaneServiceStub(laneRoot) });
    try {
      const png = new PNG({ width: 1500, height: 1000 });
      for (let at = 0; at < png.data.length; at += 4) png.data.set([(at >> 9) & 255, (at >> 14) & 255, 90, 255], at);
      const bytes = PNG.sync.write(png, { deflateLevel: 0 });
      expect(bytes.byteLength).toBeGreaterThan(2_500_000);
      fs.writeFileSync(path.join(laneRoot, "shot.png"), bytes);
      const read = (more: Record<string, unknown>) => service.readFile({ workspaceId: "workspace-1", path: "shot.png", maxImageBytes: 2_500_000, ...more });

      const copy = await read({ compressPngForInline: true });
      expect(copy).toMatchObject({ mimeType: "image/jpeg", size: bytes.byteLength, jpegCopyOf: { mimeType: "image/png", width: 1500, height: 1000 } });
      const shown = decodeJpeg(Buffer.from(copy.content, "base64"), { useTArray: true });
      expect([shown.width, shown.height]).toEqual([1500, 1000]);
      for (const refused of [{}, { compressPngForInline: true, refuseIgnored: true }]) {
        expect(await read(refused)).toMatchObject({ content: "" });
      }
      expect(fs.readFileSync(path.join(laneRoot, "shot.png")).equals(bytes)).toBe(true);
    } finally {
      removeTestTree(laneRoot);
    }
  });

  it("marks non-UTF-8 text with how it was decoded, and refuses a text save over UTF-16", async () => {
    const rootPath = fs.mkdtempSync(path.join(os.tmpdir(), "ade-file-service-decoding-"));
    const service = createFileService({ laneService: createLaneServiceStub(rootPath) });
    try {
      const write = (name: string, bytes: Buffer) => {
        fs.writeFileSync(path.join(rootPath, name), bytes);
        return service.readFile({ workspaceId: "workspace-1", path: name });
      };
      // Windows PowerShell 5.1 `>` output: UTF-16LE with a byte-order mark.
      const utf16 = await write("out.txt", Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("café\r\n", "utf16le")]));
      expect(utf16).toMatchObject({ isBinary: false, previewKind: "text", textDecoding: "utf-16le" });
      expect(utf16.content).toBe("café\r\n");
      // A client that does not know `textDecoding` (an earlier DAEX build)
      // sees editable text: its save must not rewrite the file as UTF-8.
      const save = (args: { text: string; encoding?: "base64" }) => service.writeWorkspaceText({ workspaceId: "workspace-1", path: "out.txt", ...args });
      expect(() => save({ text: "café\r\n" })).toThrow(/UTF-16/);
      expect(fs.readFileSync(path.join(rootPath, "out.txt")).subarray(0, 2)).toEqual(Buffer.from([0xff, 0xfe]));
      save({ text: Buffer.from("café\r\n", "utf8").toString("base64"), encoding: "base64" });
      expect(fs.readFileSync(path.join(rootPath, "out.txt"), "utf8")).toBe("café\r\n");
      // A Windows-1252 CSV: its accented letters must not become U+FFFD.
      const legacy = await write("calls.csv", Buffer.from([0x6e, 0x61, 0x6d, 0x65, 0x0a, 0x63, 0x61, 0x66, 0xe9, 0x0a]));
      expect(legacy).toMatchObject({ content: "name\ncafé\n", textDecoding: "windows-1252" });
      const plain = await write("plain.csv", Buffer.from("name\ncafé\n", "utf8"));
      expect(plain).toMatchObject({ content: "name\ncafé\n", isPartial: false });
      expect(plain.textDecoding).toBeUndefined();
      expect(plain.modifiedAtMs).toBe(fs.statSync(path.join(rootPath, "plain.csv")).mtimeMs);
    } finally {
      removeTestTree(rootPath);
    }
  });

  it("writes workspace text atomically for any resolved workspace and reports real failures", async () => {
    const rootPath = fs.mkdtempSync(path.join(os.tmpdir(), "ade-file-service-write-"));
    vi.spyOn(os, "tmpdir").mockReturnValue(rootPath);
    const home = path.join(rootPath, "host");
    vi.stubEnv("ADE_HOME", home);
    const laneService = createLaneServiceStub(rootPath);
    const service = createFileService({ laneService });

    try {
      fs.mkdirSync(path.join(rootPath, "docs"), { recursive: true });
      fs.writeFileSync(path.join(rootPath, "docs", "notes.md"), "# old\n", "utf8");

      // Immediate save path: no trust step, no read-only gate, atomic replace.
      service.writeWorkspaceText({ workspaceId: "workspace-1", path: "docs/notes.md", text: "# new\n" });
      expect(fs.readFileSync(path.join(rootPath, "docs", "notes.md"), "utf8")).toBe("# new\n");

      // The computer may have changed the file since the reconnecting editor
      // read it. Same-length changes and deletions must survive a stale retry.
      const retry = (expectedText: string, text: string) => service.writeWorkspaceText({
        workspaceId: "workspace-1", path: "docs/notes.md", retry: { expectedText, text },
      });
      // A timed-out request can reach the host after its recovery read.
      const file = { workspaceId: "workspace-1", path: "docs/notes.md" };
      const editorSave = { id: "one-editor-save", sequence: 2 };
      await service.readFile({ ...file, editorSave });
      expect((await service.readFile({ ...file, editorSave })).content).toBe("# new\n");
      // Even a conflict that never reaches a retry write must block a late request.
      expect(() => service.writeWorkspaceText({
        ...file, editorSave: { ...editorSave, sequence: 1 }, text: "late",
      })).toThrow(/newer save/);
      const notes = path.join(rootPath, "docs", "notes.md");
      // The fence belongs to this file, even when two requests share an id.
      const sibling = { ...file, path: "other.md" };
      service.writeWorkspaceText({ ...sibling, text: "unrelated", editorSave: { ...editorSave, sequence: 1 } });
      expect(fs.readFileSync(path.join(rootPath, sibling.path), "utf8")).toBe("unrelated");

      // Another editor can still have the old file open after the swap.
      const writer = fs.openSync(notes, "r+");
      try {
        retry("# new\n", "é\r\n");
        fs.writeSync(writer, "late edit");
        expect(fs.fstatSync(writer).nlink).toBeGreaterThan(0);
      } finally {
        fs.closeSync(writer);
      }
      expect(fs.readFileSync(notes, "utf8")).toBe("é\r\n");
      // Write to the actual file immediately before the OS exchange. A final
      // check followed by a blind rename would silently lose this writer.
      const replace = exchange.replaceKeepingOriginal;
      const competingWrite = vi.spyOn(exchange, "replaceKeepingOriginal").mockImplementationOnce((target, staged) => {
        fs.writeFileSync(target, "è\r\n");
        return replace(target, staged);
      });
      try {
        expect(() => retry("é\r\n", "stale")).toThrow(/changed on disk/);
      } finally {
        competingWrite.mockRestore();
      }
      expect(() => retry("é\r\n", "stale")).toThrow(/changed on disk/);
      expect(fs.readFileSync(notes, "utf8")).toBe("è\r\n");
      fs.unlinkSync(notes);
      expect(() => retry("", "stale")).toThrow();
      expect(fs.readdirSync(path.dirname(notes))).toEqual([]);
      fs.writeFileSync(notes, "è\r\n");

      // Simulate a host dying with the new bytes visible and the competing
      // edit still awaiting verification. Even a fresh service must stop.
      const interrupted = vi.spyOn(exchange, "replaceKeepingOriginal").mockImplementationOnce((target, staged) => {
        fs.writeFileSync(target, "competing");
        replace(target, staged);
        throw new Error("host stopped");
      });
      const restarted = createFileService({ laneService: createLaneServiceStub(rootPath) });
      try {
        expect(() => retry("è\r\n", "new")).toThrow(/interrupted/);
        expect(fs.readFileSync(notes, "utf8")).toBe("new");
        const markers = path.join(home, "save-recovery");
        const [marker] = fs.readdirSync(markers);
        const retained = fs.readFileSync(path.join(markers, marker!), "utf8");
        if (process.platform !== "win32") expect(fs.statSync(markers).mode & 0o077).toBe(0);
        expect(fs.readdirSync(retained).some((name) =>
          fs.readFileSync(path.join(retained, name), "utf8") === "competing",
        )).toBe(true);
        expect(() => restarted.writeWorkspaceText({
          ...file, editorSave: { ...editorSave, sequence: 1 }, text: "late",
        })).toThrow(/interrupted/);
        await expect(restarted.readFile({ ...file, editorSave })).rejects.toThrow(/interrupted/);
      } finally {
        interrupted.mockRestore();
        restarted.dispose();
      }
      fs.unlinkSync(notes);

      // A replace is a new inode: an edited script keeps its executable bit
      // and a .env keeps its owner-only bits. A new file keeps the default.
      if (process.platform !== "win32") {
        const script = path.join(rootPath, "docs", "script.sh");
        fs.writeFileSync(script, "#!/bin/sh\n", "utf8");
        fs.chmodSync(script, 0o755);
        service.writeWorkspaceText({ workspaceId: "workspace-1", path: "docs/script.sh", text: "#!/bin/sh\necho hi\n" });
        expect(fs.statSync(script).mode & 0o777).toBe(0o755);

        const secret = path.join(rootPath, "docs", ".env");
        fs.writeFileSync(secret, "A=1\n", "utf8");
        fs.chmodSync(secret, 0o600);
        service.writeWorkspaceText({ workspaceId: "workspace-1", path: "docs/.env", text: "A=2\n" });
        expect(fs.statSync(secret).mode & 0o777).toBe(0o600);

        const fresh = path.join(rootPath, "docs", "fresh.md");
        service.writeWorkspaceText({ workspaceId: "workspace-1", path: "docs/fresh.md", text: "new\n" });
        expect(fs.statSync(fresh).mode & 0o777).toBe(0o666 & ~process.umask());
      }

      // Chunked upload: each chunk lands at the byte it names, the receipt
      // hashes the whole file, and a chunk at the wrong byte (a retry sent
      // twice) is refused instead of corrupting it.
      service.writeWorkspaceText({ workspaceId: "workspace-1", path: "docs/blob.bin", text: Buffer.from([0, 1, 2]).toString("base64"), encoding: "base64" });
      const receipt = service.writeWorkspaceText({
        workspaceId: "workspace-1", path: "docs/blob.bin", text: Buffer.from([3, 4]).toString("base64"), encoding: "base64", offset: 3,
      });
      const whole = Buffer.from([0, 1, 2, 3, 4]);
      expect(fs.readFileSync(path.join(rootPath, "docs", "blob.bin"))).toEqual(whole);
      expect(receipt).toEqual({ path: "docs/blob.bin", bytes: 5, sha256: createHash("sha256").update(whole).digest("hex") });
      expect(() =>
        service.writeWorkspaceText({ workspaceId: "workspace-1", path: "docs/blob.bin", text: "AwQ=", encoding: "base64", offset: 3 }),
      ).toThrow(/is 5 bytes/);
      expect(fs.readFileSync(path.join(rootPath, "docs", "blob.bin"))).toEqual(whole);

      // Honest failure: an unwritable directory surfaces the filesystem error
      // instead of claiming success. Permission bits do not constrain root
      // (CAP_DAC_OVERRIDE in containerized CI) and chmod is a no-op on
      // Windows, so this branch only runs for unprivileged POSIX users.
      if (process.platform !== "win32" && process.getuid?.() !== 0) {
        const locked = path.join(rootPath, "locked");
        fs.mkdirSync(locked, { recursive: true });
        fs.writeFileSync(path.join(locked, "file.txt"), "x", "utf8");
        fs.chmodSync(locked, 0o500);
        try {
          expect(() =>
            service.writeWorkspaceText({ workspaceId: "workspace-1", path: "locked/file.txt", text: "y" }),
          ).toThrow(/EACCES|EPERM|permission/i);
          expect(fs.readFileSync(path.join(locked, "file.txt"), "utf8")).toBe("x");
        } finally {
          fs.chmodSync(locked, 0o700);
        }
      }
    } finally {
      vi.unstubAllEnvs();
      removeTestTree(rootPath);
    }
  });

  it("refuses writes that escape the workspace root or touch .git internals", async () => {
    const rootPath = fs.mkdtempSync(path.join(os.tmpdir(), "ade-file-service-write-safety-"));
    const laneService = createLaneServiceStub(rootPath);
    const service = createFileService({ laneService });

    try {
      fs.mkdirSync(path.join(rootPath, ".git"), { recursive: true });
      expect(() =>
        service.writeWorkspaceText({ workspaceId: "workspace-1", path: "../outside.txt", text: "nope" }),
      ).toThrow();
      expect(() =>
        service.writeWorkspaceText({ workspaceId: "workspace-1", path: ".git/config", text: "nope" }),
      ).toThrow(/\.git/i);
      expect(fs.existsSync(path.join(path.dirname(rootPath), "outside.txt"))).toBe(false);

      // ADE's secrets stay out of reach however the path is spelled: `..`
      // collapsed into `.ade/secrets`, or other letter case on a disk that
      // ignores it. Remote apps read files through this service.
      fs.mkdirSync(path.join(rootPath, ".ade", "secrets"), { recursive: true });
      fs.mkdirSync(path.join(rootPath, "docs"), { recursive: true });
      fs.writeFileSync(path.join(rootPath, ".ade", "secrets", "token.txt"), "secret", "utf8");
      const disguised = ["docs/../.ade/secrets/token.txt", ...(process.platform === "linux" ? [] : [".ADE/Secrets/token.txt"])];
      for (const spelled of disguised) {
        await expect(service.readFile({ workspaceId: "workspace-1", path: spelled })).rejects.toThrow(/DAEX runtime paths/);
        expect(() =>
          service.writeWorkspaceText({ workspaceId: "workspace-1", path: spelled, text: "overwritten" }),
        ).toThrow(/DAEX runtime paths/);
      }
      expect(fs.readFileSync(path.join(rootPath, ".ade", "secrets", "token.txt"), "utf8")).toBe("secret");
    } finally {
      removeTestTree(rootPath);
    }
  });

  it("does not list missing non-primary workspaces", () => {
    const rootPath = fs.mkdtempSync(path.join(os.tmpdir(), "ade-file-service-missing-workspaces-"));
    const laneRoot = path.join(rootPath, "lane-existing");
    const laneService = {
      resolveWorkspaceById: vi.fn(),
      getFilesWorkspaces: vi.fn(() => [
        {
          id: "primary",
          kind: "primary",
          laneId: null,
          name: "Repo",
          branchRef: "refs/heads/main",
          rootPath,
          isReadOnlyByDefault: true,
        },
        {
          id: "lane-existing",
          kind: "worktree",
          laneId: "lane-existing",
          name: "Existing lane",
          branchRef: "refs/heads/existing",
          rootPath: laneRoot,
          isReadOnlyByDefault: false,
        },
        {
          id: "lane-missing",
          kind: "worktree",
          laneId: "lane-missing",
          name: "Missing lane",
          branchRef: "refs/heads/missing",
          rootPath: path.join(rootPath, "missing"),
          isReadOnlyByDefault: false,
        },
      ]),
    } as any;
    const service = createFileService({ laneService });

    try {
      fs.mkdirSync(laneRoot, { recursive: true });
      expect(service.listWorkspaces().map((workspace) => workspace.id)).toEqual(["primary", "lane-existing"]);
    } finally {
      removeTestTree(rootPath);
    }
  });
});

// fileSearchIndexService is an internal helper consumed only by fileService,
// so its contract tests live here with the parent module's suite.
const shouldIgnore = vi.fn(async () => false);
const primeIgnoreCache = vi.fn(async () => undefined);

/**
 * Whether a usable git is on PATH. The production code resolves git carefully
 * (see `resolveGitExecutable`); a test that hard-codes the bare name throws an
 * opaque ENOENT out of a helper on a host without it and takes the whole suite
 * with it. The JS-fallback tests below use `breakGitWorkTree` instead and stay
 * unconditional, so the fallback path keeps its coverage either way.
 */

/** Make `rootPath` a real work tree so content search takes the `git grep` tier. */

/**
 * Make `rootPath` a directory git refuses to work in. A `.git` file pointing at
 * a missing gitdir both fails `rev-parse` and stops discovery from walking up
 * into whatever repository happens to own the OS temp directory, so the JS
 * fallback tier is exercised deterministically on any machine.
 */

describe("fileSearchIndexService", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    shouldIgnore.mockClear();
    primeIgnoreCache.mockClear();
  });

  it("builds a git grep argv that a Windows shell cannot re-interpret", () => {
    // Windows is where this bites: if the query ever reached a cmd.exe wrapper
    // it would expand %VAR%, eat quotes, and read a leading `-` as a flag. The
    // argv array is the defence, so pin its shape.
    const args = gitGrepArgs({ query: "-rf %PATH% \"quoted\" a.b*c", limit: 25, includeIgnored: false });

    // `-F` makes the query literal; `-e` + `--` keep it out of flag position.
    expect(args).toContain("-F");
    const eIndex = args.indexOf("-e");
    expect(eIndex).toBeGreaterThan(-1);
    expect(args[eIndex + 1]).toBe("-rf %PATH% \"quoted\" a.b*c");
    expect(args.indexOf("--")).toBeGreaterThan(eIndex);
    // The query is one argv entry, never split or re-quoted.
    expect(args.filter((a) => a.includes("%PATH%"))).toHaveLength(1);
  });

});
