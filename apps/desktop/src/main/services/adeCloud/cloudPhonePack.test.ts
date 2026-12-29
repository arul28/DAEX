import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { crc32, gunzipSync, inflateRawSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { appDigest, cacheKeyOf, canTrustStatCache, classifyProjectEntry, cloudPhoneCanonicalRepoName, cloudPhoneProjectName, detectCleanGitRemote, detectUnambiguousScheme, packApp, packAppZip, packProject, planProject, prepareNomacDeltaSync } from "./cloudPhonePack";

/** One archive member: its type (`file` or `link`), mode bits, bytes, or a link's target. */
type Member = { type: "file" | "link"; mode: number; data: Buffer; link: string };

/** The members of a `.tar.gz`, read here (ustar, pax `x` records, GNU `L`/`K` long names), so no tar's own reading is trusted. */
function membersOf(file: string): Map<string, Member> {
  const bytes = gunzipSync(fs.readFileSync(file));
  const members = new Map<string, Member>();
  const field = (at: number, length: number) => bytes.toString("utf8", at, at + length).replace(/\0.*$/s, "");
  let next: { path?: string; linkpath?: string } = {};
  for (let at = 0; at + 512 <= bytes.length;) {
    if (bytes.subarray(at, at + 512).every((byte) => byte === 0)) break;
    const size = parseInt(field(at + 124, 12).trim() || "0", 8);
    const type = String.fromCharCode(bytes[at + 156]!);
    const data = bytes.subarray(at + 512, at + 512 + size);
    at += 512 + Math.ceil(size / 512) * 512;
    if (type === "x") {
      for (const record of data.toString("utf8").split("\n")) {
        const match = /^\d+ (path|linkpath)=(.*)$/s.exec(record);
        if (match) next[match[1] as "path" | "linkpath"] = match[2]!;
      }
      continue;
    }
    if (type === "L" || type === "K") {
      next[type === "L" ? "path" : "linkpath"] = data.toString("utf8").replace(/\0.*$/s, "");
      continue;
    }
    if (type === "g" || type === "5") { next = {}; continue; }
    const header = at - 512 - Math.ceil(size / 512) * 512;
    const prefix = field(header + 345, 155);
    const name = (next.path ?? (prefix ? `${prefix}/${field(header, 100)}` : field(header, 100))).replace(/^\.\//, "");
    members.set(name, { type: type === "2" ? "link" : "file", mode: parseInt(field(header + 100, 8).trim() || "0", 8) & 0o777, data: Buffer.from(data), link: next.linkpath ?? field(header + 157, 100) });
    next = {};
  }
  return members;
}

/**
 * The members of a `.zip`, read here from its central directory (as Go's
 * `archive/zip`, which Revyl's checks use, reads one): each entry's Unix mode
 * from its external attributes, its bytes inflated and checked against its CRC.
 */
function zipMembersOf(file: string): Map<string, Member> {
  const bytes = fs.readFileSync(file);
  const end = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const count = bytes.readUInt16LE(end + 10);
  const members = new Map<string, Member>();
  for (let at = bytes.readUInt32LE(end + 16), index = 0; index < count; index += 1) {
    expect(bytes.readUInt32LE(at)).toBe(0x02014b50);
    const method = bytes.readUInt16LE(at + 10);
    const crc = bytes.readUInt32LE(at + 16);
    const compressed = bytes.readUInt32LE(at + 20);
    const nameLength = bytes.readUInt16LE(at + 28);
    const extraLength = bytes.readUInt16LE(at + 30);
    const commentLength = bytes.readUInt16LE(at + 32);
    const mode = bytes.readUInt32LE(at + 38) >>> 16;
    const local = bytes.readUInt32LE(at + 42);
    const name = bytes.toString("utf8", at + 46, at + 46 + nameLength);
    const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
    const raw = bytes.subarray(start, start + compressed);
    const data = method === 8 ? inflateRawSync(raw) : Buffer.from(raw);
    expect(crc32(data) >>> 0).toBe(crc);
    if (!name.endsWith("/")) members.set(name, { type: (mode & 0o170000) === 0o120000 ? "link" : "file", mode: mode & 0o777, data, link: data.toString("utf8") });
    at += 46 + nameLength + extraLength + commentLength;
  }
  return members;
}

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] });

/**
 * What a cloud iPhone builds is what goes up, and it must be what a Mac's
 * checkout of the same commit has: LF text (a script with CRLF fails there),
 * the executable bit, symlinks as symlinks, any file name, binaries and files
 * the repository keeps with CRLF byte for byte. A Windows checkout shows none
 * of that on disk. Real git, the system's tar; the archive is read here.
 */
describe("packProject: what goes up is what a Mac's checkout has", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  /** A line that ends right at a stream chunk's end (64 KiB), so a CRLF is split between two chunks. */
  const LONG = `${"a".repeat(65_535)}\n${"b\n".repeat(40_000)}`;
  const BINARY = Buffer.from([0, 13, 10, 1, 13, 10, 255]);

  /** The project committed with LF, then checked out again with `config`, then edited the way that checkout writes text. */
  function checkout(config: Record<string, string>): { dir: string; crlf: boolean } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-pack-eol-"));
    dirs.push(dir);
    git(dir, "init", "-q");
    git(dir, "config", "core.autocrlf", "false");
    git(dir, "config", "core.eol", "lf");
    const write = (name: string, data: string | Buffer) => {
      fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      fs.writeFileSync(path.join(dir, name), data);
    };
    write("App.xcodeproj/project.pbxproj", "// !$*UTF8*$!\n{\n}\n");
    write(".gitattributes", "* text=auto\nwin.bat eol=crlf\n*.bin -text\n");
    write("Scripts/build.sh", "#!/bin/sh\necho ok\n");
    write("win.bat", "@echo off\r\n");
    write("data.bin", BINARY);
    write("Résumé/naïve.swift", "let café = 1\n");
    write("long.txt", LONG);
    write("mixed.txt", "one\ntwo\n");
    git(dir, "add", "-A");
    git(dir, "update-index", "--chmod=+x", "Scripts/build.sh");
    // A symlink in the index, whatever this filesystem can make.
    const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: dir, input: "Scripts/build.sh" }).toString().trim();
    git(dir, "update-index", "--add", "--cacheinfo", `120000,${blob},run-build`);
    git(dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "init");
    for (const [key, value] of Object.entries(config)) git(dir, "config", key, value);
    for (const name of ["Scripts/build.sh", "win.bat", "data.bin", "App.xcodeproj/project.pbxproj", ".gitattributes", "Résumé/naïve.swift", "long.txt", "mixed.txt", "run-build"]) {
      fs.rmSync(path.join(dir, name), { force: true });
    }
    git(dir, "checkout", "--", ".");
    const crlf = fs.readFileSync(path.join(dir, "Scripts", "build.sh"), "utf8").includes("\r\n");
    const eol = crlf ? "\r\n" : "\n";
    // Edits since: a mixed file, and a script not committed yet.
    write("mixed.txt", `one${eol}two\n`);
    write("new.sh", `#!/bin/sh${eol}echo new${eol}`);
    return { dir, crlf };
  }

  it.each<{ name: string; config: Record<string, string>; crlf: boolean }>([
    { name: "core.autocrlf=true (Git for Windows' default)", config: { "core.autocrlf": "true" }, crlf: true },
    { name: "text=auto with core.eol=crlf", config: { "core.autocrlf": "false", "core.eol": "crlf" }, crlf: true },
    { name: "an LF checkout", config: { "core.autocrlf": "false", "core.eol": "lf" }, crlf: false },
  ])("$name", async ({ config, crlf }) => {
    const { dir, crlf: checkedOutCrlf } = checkout(config);
    expect(checkedOutCrlf).toBe(crlf);

    const packed = await packProject(dir);
    dirs.push(packed.file);
    const members = membersOf(packed.file);
    const text = (name: string) => members.get(name)?.data.toString("utf8");

    // LF where git stores LF: tracked, edited (mixed) and not tracked yet; a line split between stream chunks too.
    expect(text("Scripts/build.sh")).toBe("#!/bin/sh\necho ok\n");
    expect(text("App.xcodeproj/project.pbxproj")).toBe("// !$*UTF8*$!\n{\n}\n");
    expect(text("long.txt")).toBe(LONG);
    expect(text("mixed.txt")).toBe("one\ntwo\n");
    expect(text("new.sh")).toBe("#!/bin/sh\necho new\n");
    expect(text("Résumé/naïve.swift")).toBe("let café = 1\n");
    // As the repository keeps them: CRLF by attribute, a binary byte for byte.
    expect(text("win.bat")).toBe("@echo off\r\n");
    expect(members.get("data.bin")?.data.equals(BINARY)).toBe(true);
    // The executable bit and the symlink, from git's index.
    expect(members.get("Scripts/build.sh")?.mode).toBe(0o755);
    expect(members.get("long.txt")!.mode & 0o111).toBe(0);
    expect(members.get("run-build")).toMatchObject({ type: "link", link: "Scripts/build.sh" });
  }, 60_000);
});

describe("packProject: a person's own app folder with no repository", () => {
  it("sends its source and never its keys, dependencies, build output, DAEX data or a link out of the folder", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-pack-nogit-"));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "ade-pack-outside-"));
    try {
      const write = (name: string, body = "x") => {
        fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
        fs.writeFileSync(path.join(dir, name), body);
      };
      write("app.json", "{}");
      write("package.json", JSON.stringify({ dependencies: { expo: "^54.0.0" } }));
      write("App.tsx", "export default 1;\n");
      write("scripts/build.sh", "#!/bin/sh\n");
      if (process.platform !== "win32") fs.chmodSync(path.join(dir, "scripts/build.sh"), 0o755);
      for (const kept of [".env", "AuthKey_X.p8", "node_modules/expo/index.js", "ios/build/x.o", ".daex/ade.db", ".git-not/ok", "private/notes.txt"]) write(kept);
      write(".gitignore", "private/\n");
      // Another repository inside the folder is someone else's.
      write("vendor/other/file.swift");
      execFileSync("git", ["init", "-q"], { cwd: path.join(dir, "vendor/other"), stdio: "ignore" });
      fs.writeFileSync(path.join(outside, "secret.txt"), "outside");
      if (process.platform !== "win32") fs.symlinkSync(outside, path.join(dir, "linked"));
      const packed = await packProject(dir);
      try {
        // macOS tar adds `._` metadata for a file's extended attributes: not the folder's own files.
        const names = [...membersOf(packed.file).keys()].filter((name) => !path.posix.basename(name).startsWith("._")).sort();
        expect(names).toEqual([".git-not/ok", ".gitignore", "App.tsx", "app.json", "package.json", "scripts/build.sh"]);
        if (process.platform !== "win32") expect(membersOf(packed.file).get("scripts/build.sh")?.mode).toBe(0o755);
      } finally {
        fs.rmSync(packed.file, { force: true });
      }
      // The same boundary for a folder sent to another Mac on the account (cliRemoteFolder.ts): its listing and its archive.
      const delta = await prepareNomacDeltaSync(dir);
      expect(delta.entries.map((entry) => entry.path).sort()).toEqual([".git-not/ok", ".gitignore", "App.tsx", "app.json", "package.json", "scripts/build.sh"]);
      const subset = await delta.packSubset(["App.tsx", ".env", "node_modules/expo/index.js"]);
      try {
        expect([...membersOf(subset.file).keys()].filter((name) => !path.posix.basename(name).startsWith("._"))).toEqual(["App.tsx"]);
      } finally {
        fs.rmSync(subset.file, { force: true });
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  }, 60_000);
});

/** A Simulator `.app` unpacked where modes are lost: its binary and scripts must still go up executable. */
describe("packApp: what goes up runs on the phone", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it("the app's Mach-O binary and scripts go up executable, its data files don't", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-pack-app-"));
    dirs.push(dir);
    const app = path.join(dir, "Demo.app");
    fs.mkdirSync(path.join(app, "Frameworks", "Kit.framework"), { recursive: true });
    fs.writeFileSync(path.join(app, "Demo"), Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 7, 0, 0, 1]));
    fs.writeFileSync(path.join(app, "Frameworks", "Kit.framework", "Kit"), Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0, 0, 0, 2]));
    fs.writeFileSync(path.join(app, "hook.sh"), "#!/bin/sh\n");
    fs.writeFileSync(path.join(app, "Info.plist"), "<plist/>");
    // As an unzip on Windows leaves them: nothing executable.
    for (const file of ["Demo", "Frameworks/Kit.framework/Kit", "hook.sh"]) fs.chmodSync(path.join(app, file), process.platform === "win32" ? 0o666 : 0o755);

    const packed = await packApp(app);
    dirs.push(packed.file);
    const members = membersOf(packed.file);

    expect(members.get("Demo.app/Demo")?.mode).toBe(0o755);
    expect(members.get("Demo.app/Frameworks/Kit.framework/Kit")?.mode).toBe(0o755);
    expect(members.get("Demo.app/hook.sh")?.mode).toBe(0o755);
    expect(members.get("Demo.app/Info.plist")!.mode & 0o111).toBe(0);
  }, 30_000);

  /**
   * The `.zip` a build is registered from (`build.app_upload`): Revyl takes
   * one only with `<Name>.app/Info.plist` at its top and no `Payload/` (its
   * `validateLocalZipArtifact`), and installs what it holds, so a binary
   * must stay executable and a framework's symlinks symlinks. Unzipped, it is
   * the same app by its contents (`appDigest`), which is how a later install
   * finds it again.
   */
  it("the registered .zip has the bundle at its top, its binaries executable and its symlinks as symlinks", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-pack-app-zip-"));
    dirs.push(dir);
    const app = path.join(dir, "Demo.app");
    const kit = path.join(app, "Frameworks", "Kit.framework");
    fs.mkdirSync(path.join(kit, "Versions", "A"), { recursive: true });
    fs.writeFileSync(path.join(app, "Demo"), Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 7, 0, 0, 1]));
    // Past the size packed in memory: streamed through deflate with a data descriptor.
    fs.writeFileSync(path.join(kit, "Versions", "A", "Kit"), Buffer.concat([Buffer.from([0xca, 0xfe, 0xba, 0xbe]), Buffer.alloc(5 * 1024 * 1024, 7)]));
    fs.writeFileSync(path.join(app, "Info.plist"), "<plist/>");
    fs.chmodSync(path.join(app, "Demo"), process.platform === "win32" ? 0o666 : 0o755);
    fs.chmodSync(path.join(kit, "Versions", "A", "Kit"), process.platform === "win32" ? 0o666 : 0o755);
    // Windows makes symlinks only with Developer Mode or as an administrator: there the bundle has none.
    const links = process.platform !== "win32";
    if (links) {
      fs.symlinkSync("A", path.join(kit, "Versions", "Current"));
      fs.symlinkSync("Versions/Current/Kit", path.join(kit, "Kit"));
    }

    const packed = await packAppZip(app);
    dirs.push(packed.file);
    const members = zipMembersOf(packed.file);

    expect([...members.keys()].every((name) => name.startsWith("Demo.app/"))).toBe(true);
    expect(members.get("Demo.app/Info.plist")?.data.toString()).toBe("<plist/>");
    expect(members.get("Demo.app/Demo")?.mode).toBe(0o755);
    expect(members.get("Demo.app/Frameworks/Kit.framework/Versions/A/Kit")?.mode).toBe(0o755);
    expect(members.get("Demo.app/Frameworks/Kit.framework/Versions/A/Kit")?.data.length).toBe(5 * 1024 * 1024 + 4);
    expect(members.get("Demo.app/Info.plist")!.mode & 0o111).toBe(0);
    if (links) {
      expect(members.get("Demo.app/Frameworks/Kit.framework/Versions/Current")).toMatchObject({ type: "link", link: "A" });
      expect(members.get("Demo.app/Frameworks/Kit.framework/Kit")).toMatchObject({ type: "link", link: "Versions/Current/Kit" });
    }
    if (process.platform === "darwin") {
      // macOS's own unzip makes the same app again, symlinks and all.
      const out = path.join(dir, "out");
      fs.mkdirSync(out);
      execFileSync("ditto", ["-x", "-k", packed.file, out]);
      expect(await appDigest(path.join(out, "Demo.app"))).toBe(await appDigest(app));
    }
  }, 30_000);

  it.skipIf(process.platform === "win32")("classifies untracked real symlinks as links on Windows and rejects escaping symlink targets", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-pack-symlink-"));
    dirs.push(dir);
    const repo = path.join(dir, "repo");
    fs.mkdirSync(path.join(repo, "sub"), { recursive: true });
    fs.writeFileSync(path.join(repo, "target.txt"), "inside");
    fs.writeFileSync(path.join(dir, "outside.txt"), "secret");
    fs.symlinkSync("../target.txt", path.join(repo, "sub", "ok-link"));
    fs.symlinkSync("../../outside.txt", path.join(repo, "sub", "escape-link"));

    // Even with no git index mode (untracked), Windows packing must classify a real symlink as link.
    const ok = await classifyProjectEntry(repo, "sub/ok-link", undefined, "win32");
    expect(ok.kind).toBe("symlink");
    if (ok.kind === "symlink") expect(ok.target).toBe("../target.txt");

    // Escaping symlink must be rejected on every platform.
    await expect(classifyProjectEntry(repo, "sub/escape-link", undefined, "win32")).rejects.toThrow(/escaping|outside/i);
  });

  it("detectCleanGitRemote refuses fast sync when status.showUntrackedFiles=no hides an untracked file", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-pack-git-clean-"));
    dirs.push(dir);
    const repo = path.join(dir, "repo");
    fs.mkdirSync(repo, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
    execFileSync("git", ["config", "status.showUntrackedFiles", "no"], { cwd: repo });
    execFileSync("git", ["remote", "add", "origin", "https://github.com/example/demo.git"], { cwd: repo });
    fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
    execFileSync("git", ["add", "README.md"], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });
    const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
    // Create fake origin/main ref at HEAD so branch --contains passes.
    execFileSync("git", ["update-ref", "refs/remotes/origin/main", sha], { cwd: repo });

    expect(await detectCleanGitRemote(repo)).toEqual({ url: "https://github.com/example/demo", ref: sha });

    // Adding an untracked file must disable /sync/git despite status.showUntrackedFiles=no.
    fs.writeFileSync(path.join(repo, "NewFile.swift"), "struct NewFile {}\n");
    expect(await detectCleanGitRemote(repo)).toBeNull();
  });

  it("scopes mutable workspace names per worktree while sharing canonical repo cache keys and pre-resolves unambiguous .xcscheme", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-pack-lanes-"));
    dirs.push(dir);
    const mainRepo = path.join(dir, "main-checkout");
    const laneWorktree = path.join(dir, "lane-worktree-abc");
    fs.mkdirSync(path.join(mainRepo, "Demo.xcodeproj", "xcshareddata", "xcschemes"), { recursive: true });
    fs.writeFileSync(path.join(mainRepo, "Demo.xcodeproj", "project.pbxproj"), "// !$*UTF8*$!\n{}\n");
    fs.writeFileSync(
      path.join(mainRepo, "Demo.xcodeproj", "xcshareddata", "xcschemes", "Demo.xcscheme"),
      "<Scheme><LaunchAction><BuildableProductRunnable><BuildableReference BuildableName=\"Demo.app\"/></BuildableProductRunnable></LaunchAction></Scheme>",
    );
    fs.writeFileSync(
      path.join(mainRepo, "Demo.xcodeproj", "xcshareddata", "xcschemes", "DemoTests.xcscheme"),
      "<Scheme><TestAction/></Scheme>",
    );
    git(mainRepo, "init", "-q");
    git(mainRepo, "config", "user.email", "test@example.com");
    git(mainRepo, "config", "user.name", "Test");
    git(mainRepo, "add", "-A");
    git(mainRepo, "commit", "-q", "-m", "init");
    git(mainRepo, "worktree", "add", "-q", "-b", "lane-b", laneWorktree);

    // Mutable workspace names stay scoped per worktree root to prevent cross-branch collisions (#9).
    expect(cloudPhoneProjectName(mainRepo)).not.toBe(cloudPhoneProjectName(laneWorktree));
    // Content-addressed dependency cache keys & delta projectId share canonical repo identity across worktrees.
    expect(cloudPhoneCanonicalRepoName(mainRepo)).toBe(cloudPhoneCanonicalRepoName(laneWorktree));
    expect(cacheKeyOf(cloudPhoneCanonicalRepoName(mainRepo), undefined)).toBe(cacheKeyOf(cloudPhoneCanonicalRepoName(laneWorktree), undefined));
    expect((await prepareNomacDeltaSync(mainRepo)).projectId).toBe((await prepareNomacDeltaSync(laneWorktree)).projectId);

    // With origin remote: canonical cache name matches normalized remote across worktrees while workspace names stay distinct.
    git(mainRepo, "remote", "add", "origin", "git@github.com:example/demo.git");
    expect(cloudPhoneProjectName(mainRepo)).not.toBe(cloudPhoneProjectName(laneWorktree));
    expect(cloudPhoneCanonicalRepoName(mainRepo)).toBe(cloudPhoneCanonicalRepoName(laneWorktree));
    expect(cloudPhoneCanonicalRepoName(mainRepo)).toMatch(/^demo-[0-9a-f]{12}$/);

    // Local scheme pre-resolution picks the single runnable `.app` scheme and ignores test-only schemes & Expo apps.
    const plan = await planProject(mainRepo);
    const prepared = await plan.prepare!();
    expect(prepared.scheme).toBe("Demo");
    expect(detectUnambiguousScheme(mainRepo, prepared.projectFiles.files, undefined, true)).toBeUndefined();
  });

  it("detectUnambiguousScheme rejects invalid charsets, non-runnable single schemes, and duplicate names across projects", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-pack-scheme-"));
    dirs.push(dir);
    const write = (rel: string, content: string) => {
      const full = path.join(dir, ...rel.split("/"));
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    };
    const runnableXml = "<Scheme><LaunchAction><BuildableProductRunnable><BuildableReference BuildableName=\"Demo.app\"/></BuildableProductRunnable></LaunchAction></Scheme>";
    const extensionXml = "<Scheme><LaunchAction><BuildableProductRunnable><BuildableReference BuildableName=\"Widget.appex\"/></BuildableProductRunnable></LaunchAction></Scheme>";
    const testXml = "<Scheme><TestAction/></Scheme>";

    // Single test-only scheme must NOT be picked.
    write("OnlyTest.xcodeproj/xcshareddata/xcschemes/DemoTests.xcscheme", testXml);
    expect(detectUnambiguousScheme(dir, ["OnlyTest.xcodeproj/xcshareddata/xcschemes/DemoTests.xcscheme"], undefined, false)).toBeUndefined();

    // Single extension-only scheme (.appex) must NOT be picked.
    write("OnlyExt.xcodeproj/xcshareddata/xcschemes/Widget.xcscheme", extensionXml);
    expect(detectUnambiguousScheme(dir, ["OnlyExt.xcodeproj/xcshareddata/xcschemes/Widget.xcscheme"], undefined, false)).toBeUndefined();

    // Disallowed characters outside server SCHEME charset must be rejected.
    write("BadChar.xcodeproj/xcshareddata/xcschemes/Demo$Bad.xcscheme", runnableXml);
    expect(detectUnambiguousScheme(dir, ["BadChar.xcodeproj/xcshareddata/xcschemes/Demo$Bad.xcscheme"], undefined, false)).toBeUndefined();

    // Duplicate scheme names across multiple projects must return undefined.
    write("AppA.xcodeproj/xcshareddata/xcschemes/Shared.xcscheme", runnableXml);
    write("AppB.xcodeproj/xcshareddata/xcschemes/Shared.xcscheme", runnableXml);
    expect(
      detectUnambiguousScheme(
        dir,
        ["AppA.xcodeproj/xcshareddata/xcschemes/Shared.xcscheme", "AppB.xcodeproj/xcshareddata/xcschemes/Shared.xcscheme"],
        undefined,
        false,
      ),
    ).toBeUndefined();

    // Single valid runnable `.app` scheme succeeds.
    expect(detectUnambiguousScheme(dir, ["AppA.xcodeproj/xcshareddata/xcschemes/Shared.xcscheme"], undefined, false)).toBe("Shared");

    // When `--path` explicitly names an `.xcworkspace`, ignore unrelated sibling `.xcodeproj` schemes
    // and only resolve schemes defined directly inside the selected workspace.
    write("Demo.xcodeproj/xcshareddata/xcschemes/Demo.xcscheme", runnableXml);
    write("App.xcworkspace/contents.xcworkspacedata", "<Workspace/>");
    expect(
      detectUnambiguousScheme(
        dir,
        ["App.xcworkspace/contents.xcworkspacedata", "Demo.xcodeproj/xcshareddata/xcschemes/Demo.xcscheme"],
        "App.xcworkspace",
        false,
      ),
    ).toBeUndefined();
    write("App.xcworkspace/xcshareddata/xcschemes/App.xcscheme", runnableXml);
    expect(
      detectUnambiguousScheme(
        dir,
        [
          "App.xcworkspace/contents.xcworkspacedata",
          "App.xcworkspace/xcshareddata/xcschemes/App.xcscheme",
          "Demo.xcodeproj/xcshareddata/xcschemes/Demo.xcscheme",
        ],
        "App.xcworkspace",
        false,
      ),
    ).toBe("App");
  });

  it("guards stat caches against racy mtimes and Windows ctime, refreshes PreparedProject metadata on instability, and clears rejected packTar", async () => {
    // Unit-check racy-mtime and Windows ctime rules directly.
    const now = 1_700_000_010_500;
    const oldStat = { size: 10, mtimeMs: now - 5_000, ctimeMs: now - 5_000, ino: 42, dev: 7 };
    expect(canTrustStatCache(oldStat, oldStat, now, now, "linux")).toBe(true);
    expect(canTrustStatCache(oldStat, oldStat, now, now, "win32")).toBe(false);
    const racyStat = { size: 10, mtimeMs: now - 500, ctimeMs: now - 500, ino: 42, dev: 7 };
    expect(canTrustStatCache(racyStat, racyStat, now, now, "linux")).toBe(false);
    const coarseStat = { size: 10, mtimeMs: 1_700_000_008_000, ctimeMs: 1_700_000_008_000, ino: 42, dev: 7 };
    expect(canTrustStatCache(coarseStat, coarseStat, 1_700_000_010_500, 1_700_000_010_500, "linux")).toBe(false);

    // End-to-end: same-length same-mtime edit + new .metal/lockfile triggers instability re-enumeration and updates metadata.
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "ade-pack-rehash-"));
    dirs.push(repo);
    fs.mkdirSync(path.join(repo, "App.xcodeproj"), { recursive: true });
    fs.writeFileSync(path.join(repo, "App.xcodeproj", "project.pbxproj"), "// !$*UTF8*$!\n{}\n");
    const mainSwift = path.join(repo, "Main.swift");
    fs.writeFileSync(mainSwift, "let version = 1\n");
    const origStat = fs.lstatSync(mainSwift);

    const plan = await planProject(repo);
    const prepared = await plan.prepare!();
    const initialFingerprint = prepared.fingerprint;
    expect(prepared.metal).toBe(false);
    expect(prepared.lockfiles).toEqual([]);
    expect(prepared.count).toBe(2);

    // Rejected/aborted packTar must NOT poison subsequent packTar() retries on the same PreparedProject.
    const aborted = new AbortController();
    aborted.abort();
    await expect(prepared.packTar(aborted.signal)).rejects.toMatchObject({ code: "phone_stopped" });

    // Edit with identical byte length & restored mtime (simulating coarse-FS same-mtime write) + add metal & lockfile.
    fs.writeFileSync(mainSwift, "let version = 2\n");
    fs.utimesSync(mainSwift, origStat.atime, origStat.mtime);
    fs.writeFileSync(path.join(repo, "Shader.metal"), "kernel void k() {}\n");
    fs.writeFileSync(path.join(repo, "Podfile.lock"), "PODS:\n");

    const packed = await prepared.packTar();
    dirs.push(packed.file);
    expect(packed.fingerprint).not.toBe(initialFingerprint);
    expect(prepared.fingerprint).toBe(packed.fingerprint);
    expect(prepared.count).toBe(4);
    expect(prepared.metal).toBe(true);
    expect(prepared.lockfiles).toContain("Podfile.lock");
    expect(prepared.projectFiles.files).toContain("Shader.metal");
    const members = membersOf(packed.file);
    expect(members.get("Main.swift")?.data.toString("utf8")).toBe("let version = 2\n");

    // Adding ONLY a new file between `plan.prepare()` and lazy `packTar()` (without touching existing files)
    // must relist, include the new file in the archive, and refresh fingerprint + metadata.
    const repo2 = fs.mkdtempSync(path.join(os.tmpdir(), "ade-pack-added-only-"));
    dirs.push(repo2);
    fs.mkdirSync(path.join(repo2, "App.xcodeproj"), { recursive: true });
    fs.writeFileSync(path.join(repo2, "App.xcodeproj", "project.pbxproj"), "// !$*UTF8*$!\n{}\n");
    fs.writeFileSync(path.join(repo2, "Main.swift"), "let stable = 1\n");
    const plan2 = await planProject(repo2);
    const prepared2 = await plan2.prepare!();
    const fp2 = prepared2.fingerprint;
    expect(prepared2.count).toBe(2);
    expect(prepared2.metal).toBe(false);
    fs.writeFileSync(path.join(repo2, "Added.metal"), "kernel void added() {}\n");
    const packed2 = await prepared2.packTar();
    dirs.push(packed2.file);
    expect(packed2.fingerprint).not.toBe(fp2);
    expect(prepared2.fingerprint).toBe(packed2.fingerprint);
    expect(prepared2.count).toBe(3);
    expect(prepared2.metal).toBe(true);
    expect(prepared2.projectFiles.files).toContain("Added.metal");
    expect(membersOf(packed2.file).get("Added.metal")?.data.toString("utf8")).toBe("kernel void added() {}\n");
  }, 30_000);

  it("prepareNomacDeltaSync validateFresh detects racy same-length edits, additions, and deletions", async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "ade-pack-delta-fresh-"));
    dirs.push(repo);
    const fileA = path.join(repo, "A.swift");
    fs.writeFileSync(fileA, "let x = 1\n");
    const origStat = fs.lstatSync(fileA);

    const plan = await prepareNomacDeltaSync(repo);
    expect(await plan.validateFresh!()).toBe(true);

    // Same-length, restored-mtime edit must be caught.
    fs.writeFileSync(fileA, "let x = 2\n");
    fs.utimesSync(fileA, origStat.atime, origStat.mtime);
    expect(await plan.validateFresh!()).toBe(false);

    // Re-plan, then add a file -> must be caught.
    const plan2 = await prepareNomacDeltaSync(repo);
    expect(await plan2.validateFresh!()).toBe(true);
    const fileB = path.join(repo, "B.swift");
    fs.writeFileSync(fileB, "let y = 1\n");
    expect(await plan2.validateFresh!()).toBe(false);

    // Re-plan, then delete a file -> must be caught.
    const plan3 = await prepareNomacDeltaSync(repo);
    expect(await plan3.validateFresh!()).toBe(true);
    fs.rmSync(fileB);
    expect(await plan3.validateFresh!()).toBe(false);
  }, 30_000);

  it.skipIf(process.platform === "win32")("rejects ancestor directory swapped to a symlink before POSIX LF packing", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-pack-ancestor-swap-"));
    dirs.push(dir);
    const repo = path.join(dir, "repo");
    const outside = path.join(dir, "outside");
    fs.mkdirSync(path.join(repo, "App.xcodeproj"), { recursive: true });
    fs.mkdirSync(path.join(repo, "sub"), { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(repo, "App.xcodeproj", "project.pbxproj"), "// !$*UTF8*$!\n{}\n");
    fs.writeFileSync(path.join(repo, "sub", "run.sh"), "#!/bin/sh\r\necho safe\r\n");
    fs.writeFileSync(path.join(outside, "run.sh"), "TOP SECRET\r\n");
    git(repo, "init", "-q");
    git(repo, "config", "core.autocrlf", "true");
    git(repo, "config", "user.email", "test@example.com");
    git(repo, "config", "user.name", "Test");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "init");
    fs.writeFileSync(path.join(repo, "sub", "run.sh"), "#!/bin/sh\r\necho safe\r\n");

    const plan = await planProject(repo);
    const prepared = await plan.prepare!();
    // Swap ancestor directory `sub` to a symlink pointing outside before packTar runs.
    fs.rmSync(path.join(repo, "sub"), { recursive: true, force: true });
    fs.symlinkSync(outside, path.join(repo, "sub"));

    await expect(prepared.packTar()).rejects.toThrow(/symlinked directory/i);
  }, 30_000);
});

describe("planProject: vanished sources, cleanup, and target drift", () => {
  const cleanup: string[] = [];
  afterEach(() => {
    vi.restoreAllMocks();
    for (const file of cleanup.splice(0)) fs.rmSync(file, { recursive: true, force: true });
  });

  async function fixture(bundlePath = "App.xcodeproj", requested?: string, metadata?: string) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-pack-replan-"));
    cleanup.push(dir);
    git(dir, "init", "-q");
    git(dir, "config", "core.autocrlf", "false");
    const bundle = path.join(dir, bundlePath);
    const note = path.join(dir, "note.txt");
    const keep = path.join(dir, "keep.txt");
    fs.mkdirSync(bundle, { recursive: true });
    const definition = path.join(bundle, bundlePath.endsWith(".xcworkspace") ? "contents.xcworkspacedata" : "project.pbxproj");
    fs.writeFileSync(definition, "project\n");
    if (metadata) {
      fs.mkdirSync(path.dirname(path.join(bundle, metadata)), { recursive: true });
      fs.writeFileSync(path.join(bundle, metadata), "metadata\n");
    }
    if (bundlePath.startsWith("ios/")) fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ dependencies: { expo: "^54.0.0" } }));
    fs.writeFileSync(note, "transient\n");
    fs.writeFileSync(keep, "keep\n");
    git(dir, "add", "-A");
    const plan = await planProject(dir, requested);
    const archives: string[] = [];
    const write = fs.createWriteStream;
    vi.spyOn(fs, "createWriteStream").mockImplementation((file, options) => {
      if (typeof file === "string" && /^ade-cloud-phone-[\da-f-]+\.tar\.gz$/.test(path.basename(file))) {
        archives.push(file);
        cleanup.push(file);
      }
      return write(file, options);
    });
    return { dir, bundle, definition, note, keep, plan, archives };
  }

  function onRead(action: (file: string) => void) {
    const lstat = fs.promises.lstat;
    vi.spyOn(fs.promises, "lstat").mockImplementation((async (file: fs.PathLike) => {
      action(String(file));
      return lstat(file);
    }) as typeof fs.promises.lstat);
  }

  it.each(["before", "during", "after"])("replans when a file disappears %s packing and discards stale archives", async (phase) => {
    const { note, plan, archives } = await fixture();
    let reads = 0;
    if (phase === "before") fs.rmSync(note);
    onRead((file) => {
      if (file !== note) return;
      // The pre-hash classifies and verifies the file before the packer classifies it again.
      if ((phase === "during" && ++reads === 3) || (phase === "after" && archives.length === 1)) fs.rmSync(note);
    });
    const packed = await plan.pack();
    expect(archives).toHaveLength(phase === "after" ? 2 : 1);
    expect(archives.filter((file) => fs.existsSync(file))).toEqual([packed.file]);
    expect(packed.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect([...membersOf(packed.file).keys()].filter((file) => !path.basename(file).startsWith("._")).sort())
      .toEqual(["App.xcodeproj/project.pbxproj", "keep.txt"]);
  });

  it("shares one retry between edits and missing sources and removes both rejected archives", async () => {
    const { note, keep, plan, archives } = await fixture();
    let edited = false;
    onRead((file) => {
      if (!edited && file === keep && archives.length === 1) {
        edited = true;
        fs.writeFileSync(keep, "changed\n");
      }
      if (file === note && archives.length === 2) fs.rmSync(note);
    });
    await expect(plan.pack()).rejects.toMatchObject({ code: "ENOENT", path: note });
    expect(archives).toHaveLength(2);
    expect(archives.every((file) => !fs.existsSync(file))).toBe(true);
  });

  it("keeps the second snapshot volatile if its content changes after a disappearance", async () => {
    const { note, keep, plan, archives } = await fixture();
    fs.rmSync(note);
    let edited = false;
    onRead((file) => {
      if (!edited && file === keep && archives.length === 1) {
        edited = true;
        fs.writeFileSync(keep, "changed\n");
      }
    });
    expect((await plan.pack()).fingerprint).toMatch(/^volatile-/);
    expect(archives).toHaveLength(1);
  });

  it("refuses a renamed Xcode project in the same build folder", async () => {
    const { dir, bundle, plan, archives } = await fixture();
    fs.renameSync(bundle, path.join(dir, "Other.xcodeproj"));
    await expect(plan.pack()).rejects.toMatchObject({ code: "pack_failed" });
    expect(archives).toHaveLength(0);
  });

  it.each([
    ["App.xcodeproj", undefined],
    ["apps/mobile/App.xcodeproj", "apps/mobile/App.xcodeproj"],
    ["ios/App.xcodeproj", undefined],
    ["App.xcworkspace", undefined],
    ["App.xcworkspace", "App.xcworkspace"],
  ])("refuses a missing definition despite surviving metadata in %s (path %s)", async (bundlePath, requested) => {
    const { definition, plan, archives } = await fixture(bundlePath, requested, "xcshareddata/IDEWorkspaceChecks.plist");
    fs.rmSync(definition);
    await expect(plan.pack()).rejects.toMatchObject({ code: "pack_failed" });
    expect(archives).toHaveLength(0);
  });

  it("keeps the selected project when only its inner workspace disappears", async () => {
    const metadata = "project.xcworkspace/contents.xcworkspacedata";
    const { bundle, plan } = await fixture("App.xcodeproj", "App.xcodeproj", metadata);
    fs.rmSync(path.join(bundle, metadata));
    const members = membersOf((await plan.pack()).file);
    expect(members.has("App.xcodeproj/project.pbxproj")).toBe(true);
    expect(members.has("App.xcodeproj/" + metadata)).toBe(false);
  });

  it("never omits a submodule when its checkout cannot be verified on retry", async () => {
    const { dir, note, archives } = await fixture();
    const lib = path.join(dir, "vendor", "Lib");
    fs.mkdirSync(lib, { recursive: true });
    git(lib, "init", "-q");
    fs.writeFileSync(path.join(lib, "Lib.swift"), "struct Lib {}\n");
    git(lib, "add", "Lib.swift");
    git(lib, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "init");
    git(dir, "add", "vendor/Lib");
    const plan = await planProject(dir);
    fs.rmSync(note);
    const denied = Object.assign(new Error("denied"), { code: "EACCES" });
    const stat = fs.statSync;
    vi.spyOn(fs, "statSync").mockImplementation(((file: fs.PathLike, options?: fs.StatSyncOptions) => {
      if (file === path.join(lib, ".git")) throw denied;
      return stat(file, options);
    }) as typeof fs.statSync);
    await expect(plan.pack()).rejects.toBe(denied);
    expect(archives).toHaveLength(0);
  });

  it("never omits an unreadable file when listing again", async () => {
    const { note, keep, plan } = await fixture();
    fs.rmSync(note);
    const denied = Object.assign(new Error("denied"), { code: "EACCES" });
    const lstat = fs.lstatSync;
    vi.spyOn(fs, "lstatSync").mockImplementation(((file: fs.PathLike, options?: fs.StatSyncOptions) => {
      if (file === keep) throw denied;
      return lstat(file, options);
    }) as typeof fs.lstatSync);
    await expect(plan.pack()).rejects.toBe(denied);
  });

  it.each(["EACCES", "spawn tar", "staging"])("does not retry a %s failure", async (kind) => {
    const { note, plan } = await fixture();
    const failure = Object.assign(new Error(kind), {
      code: kind === "EACCES" ? "EACCES" : "ENOENT",
      syscall: kind === "spawn tar" ? kind : "open",
      path: kind === "staging" ? path.join(os.tmpdir(), "stage") : note,
    });
    let injected = false;
    onRead((file) => {
      if (file === note && !injected) {
        injected = true;
        throw failure;
      }
    });
    await expect(plan.pack()).rejects.toBe(failure);
  });
});
