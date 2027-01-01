import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTestDirectoryLink, symlinksSupported } from "../../../test/symlinks";
import { nonAsarFs } from "../shared/nonAsarFs";
import * as removeTreeOffProcessMod from "../shared/removeTreeOffProcess";
import { removeTreeOffProcess } from "../shared/removeTreeOffProcess";
import { removeWorktreeDirectoryWithRecovery } from "./laneFolderRemoval";
import {
  classifyPureLockfileNodeInstallCommand,
  cloneEntryPreservingSymlinks,
  envChangesNpmInstall,
  hasInstallLifecycleScripts,
  holdLockFile,
  installMayFillOtherFolders,
  lockfilesDifferOnlyInLineEndings,
  manifestWriter,
  manifestWritersInUse,
  mayInstallNodePackages,
  npmInstallMatchesLockfile,
  npmInstallTime,
  npmSettingsChangeInstall,
  readSpareSlotMeta,
  removeGitAdminDirSafe,
  removeStaleLockFile,
  STALE_CLAIM_LOCK_MS,
} from "./hotSpareFs";
import { configuredDepRootsFromProjectConfig, createLaneHotSparePool, type SpareDepRoot } from "./hotSparePool";

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "daex-spare-fs-")));
  tempDirs.push(dir);
  return dir;
}

function write(root: string, rel: string, content: unknown): string {
  const file = path.join(root, ...rel.split("/"));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
  return file;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

describe("classifyPureLockfileNodeInstallCommand", () => {
  it.each([
    ["npm ci", false],
    ["npm.cmd ci --prefer-offline --no-audit --no-fund", false],
    ["npm --silent install --offline --no-progress --loglevel=error", false],
    ["npm ci --no-audit --ignore-scripts", true],
    ["pnpm install --frozen-lockfile --prefer-offline --silent", false],
    ["yarn install --frozen-lockfile --no-progress --ignore-scripts", true],
    ["bun install --frozen-lockfile --silent", false],
  ])("%s installs just the lockfile", (command, ignoreScripts) => {
    expect(classifyPureLockfileNodeInstallCommand(command.split(" "))).toMatchObject({ isPure: true, ignoreScripts });
  });

  it.each([
    "--registry=https://example.test", "--registry https://example.test", "--prefix apps/web", "--prefix=apps/web", "-C apps/web",
    "--workspace=web", "-w web", "--workspaces", "--include-workspace-root", "--omit=dev", "--include=optional", "--production",
    "--only=prod", "--dev", "--legacy-peer-deps", "--strict-peer-deps", "--force", "-f", "--global", "-g", "--no-package-lock",
    "--install-strategy=nested", "--install-links", "--os=linux", "--cpu=x64", "--dry-run", "--no-optional", "--no-bin-links",
    "--no-ignore-scripts", "--ignore-scripts=false", "--ignore-scripts false", "--no-audit false", "--loglevel", "--loglevel=nonsense",
    "left-pad", "./local", "-- --no-audit", "--", "&& rm -rf x", "; echo x", "| cat", "$(x)", "--NO-AUDIT", "--no-audit;x", "",
  ])("an npm install with '%s' always runs", (extra) => {
    for (const verb of ["ci", "install"]) {
      expect(classifyPureLockfileNodeInstallCommand(["npm", verb, "--no-audit", ...extra.split(" ")]).isPure).toBe(false);
    }
  });

  it.each([
    "", "npm", "npm --silent", "npm run ci", "npx ci", "node ci", "pnpm install", "pnpm ci", "yarn --frozen-lockfile",
    "bun install", "pnpm install --frozen-lockfile --no-audit", "pnpm install --frozen-lockfile --filter web", "constructor ci",
  ])("'%s' is not a lockfile install", (command) => {
    expect(classifyPureLockfileNodeInstallCommand(command ? command.split(" ") : []).isPure).toBe(false);
  });

  it.each<[string, boolean]>([
    ["npm install --foreground-scripts", true], ["npm ci --prefix apps/web", true], ["C:\\tools\\npm.cmd i", true], ["corepack pnpm install", true],
    ["sh -c 'npm install'", true], ["bun install", true], ["uv sync", false], ["make npm-packages", false], ["", false],
  ])("'%s' may install Node packages: %s", (command, expected) => {
    expect(mayInstallNodePackages(command.split(" "))).toBe(expected);
  });
});

describe("cloneEntryPreservingSymlinks", () => {
  it("copies a big tree a few files at a time, with links kept as links and no file shared", async () => {
    const root = tempDir();
    const src = path.join(root, "src");
    const outside = path.join(root, "outside");
    write(outside, "secret.txt", "outside");
    for (let i = 0; i < 40; i += 1) write(src, `pkg-${i % 5}/lib/f${i}.js`, `content ${i}`);
    write(src, "z-last/index.js", "z");
    fs.mkdirSync(path.join(src, "empty"));
    // A junction on Windows, which any user may make.
    createTestDirectoryLink(outside, path.join(src, "a-outside"));
    if (process.platform !== "win32") fs.symlinkSync("gone", path.join(src, "a-dangling"));
    if (symlinksSupported) {
      // Made before its folder is copied: Windows needs to know it is a folder link.
      fs.symlinkSync("z-last", path.join(src, "a-relative"), "dir");
      fs.symlinkSync(path.join("z-last", "index.js"), path.join(src, "a-file-link"), "file");
    }
    if (process.platform !== "win32") fs.chmodSync(path.join(src, "z-last", "index.js"), 0o755);

    let running = 0;
    let most = 0;
    const copyFile = fs.promises.copyFile;
    vi.spyOn(fs.promises, "copyFile").mockImplementation(async (...args: Parameters<typeof fs.promises.copyFile>) => {
      most = Math.max(most, (running += 1));
      try {
        await copyFile(...args);
      } finally {
        running -= 1;
      }
    });
    const dst = path.join(root, "dst");
    await cloneEntryPreservingSymlinks(src, dst, { concurrency: 4 });

    expect(most).toBeGreaterThan(1);
    expect(most).toBeLessThanOrEqual(4);
    for (let i = 0; i < 40; i += 1) {
      const rel = path.join(`pkg-${i % 5}`, "lib", `f${i}.js`);
      expect(fs.readFileSync(path.join(dst, rel), "utf8")).toBe(`content ${i}`);
      expect(fs.statSync(path.join(dst, rel)).nlink).toBe(1);
    }
    expect(fs.readdirSync(dst).sort()).toEqual(fs.readdirSync(src).sort());
    for (const name of fs.readdirSync(src).filter((entry) => fs.lstatSync(path.join(src, entry)).isSymbolicLink())) {
      expect(fs.lstatSync(path.join(dst, name)).isSymbolicLink()).toBe(true);
      expect(path.resolve(fs.readlinkSync(path.join(dst, name)))).toBe(path.resolve(fs.readlinkSync(path.join(src, name))));
    }
    expect(fs.readFileSync(path.join(dst, "a-outside", "secret.txt"), "utf8")).toBe("outside");
    if (symlinksSupported) {
      // It leads into the copy, not back to the source.
      fs.writeFileSync(path.join(dst, "z-last", "index.js"), "edited");
      expect(fs.readFileSync(path.join(dst, "a-relative", "index.js"), "utf8")).toBe("edited");
      expect(fs.readFileSync(path.join(dst, "a-file-link"), "utf8")).toBe("edited");
    }
    expect(fs.readFileSync(path.join(src, "z-last", "index.js"), "utf8")).toBe("z");
    if (process.platform !== "win32") expect(fs.statSync(path.join(dst, "z-last", "index.js")).mode & 0o777).toBe(0o755);
  });

  it("tries a briefly refused file again, and a lasting error ends the copy with nothing still running", async () => {
    const src = path.join(tempDir(), "src");
    for (let i = 0; i < 30; i += 1) write(src, `f${i}.js`, String(i));
    const copyFile = fs.promises.copyFile;
    const refuse = (code: string) => Object.assign(new Error(code), { code });
    const spy = vi.spyOn(fs.promises, "copyFile").mockRejectedValueOnce(refuse(process.platform === "win32" ? "EBUSY" : "EMFILE"));
    await cloneEntryPreservingSymlinks(src, `${src}-retried`);
    expect(fs.readdirSync(`${src}-retried`)).toHaveLength(30);

    let running = 0;
    spy.mockClear();
    spy.mockImplementation(async (from, to, mode) => {
      if (String(from).endsWith("f20.js")) throw refuse("ENOSPC");
      running += 1;
      await copyFile(from, to, mode);
      running -= 1;
    });
    await expect(cloneEntryPreservingSymlinks(src, `${src}-failed`, { concurrency: 4 })).rejects.toMatchObject({ code: "ENOSPC" });
    expect(running).toBe(0);
    expect(spy.mock.calls.length).toBeLessThan(30);
  });

  it("a disk without copy-on-write still gets the tries again, over what a refused try left", async () => {
    const src = path.join(tempDir(), "src");
    write(src, "f.js", "content");
    const refuse = (code: string) => Object.assign(new Error(code), { code });
    const spy = vi.spyOn(fs.promises, "copyFile")
      .mockRejectedValueOnce(refuse("ENOTSUP"))
      .mockImplementationOnce(async (_from, to) => {
        // Windows copies the read-only mark, and then refuses to write over the file.
        fs.writeFileSync(to, "part", { mode: 0o444 });
        throw refuse(process.platform === "win32" ? "EPERM" : "EMFILE");
      });
    if (process.platform !== "win32") spy.mockImplementationOnce(async (from, to) => { fs.rmSync(to); fs.writeFileSync(to, fs.readFileSync(from)); });
    await cloneEntryPreservingSymlinks(src, `${src}-dst`);
    expect(fs.readFileSync(path.join(`${src}-dst`, "f.js"), "utf8")).toBe("content");
    expect(spy.mock.calls.map((call) => call[2])).toEqual([fs.constants.COPYFILE_FICLONE, 0, 0]);
  });

  it.each([0, -1, 1.5, Number.NaN])("refuses to copy %s files at a time, which would copy nothing", async (concurrency) => {
    const src = path.join(tempDir(), "src");
    write(src, "f.js", "content");
    await expect(cloneEntryPreservingSymlinks(src, `${src}-dst`, { concurrency })).rejects.toThrow(RangeError);
  });

  it.skipIf(process.platform !== "win32")("refuses a Windows link that leads nowhere, whose kind nobody can tell", async () => {
    const src = path.join(tempDir(), "src");
    write(src, "f.js", "content");
    createTestDirectoryLink(path.join(src, "gone"), path.join(src, "dangling"));
    await expect(cloneEntryPreservingSymlinks(src, `${src}-dst`)).rejects.toThrow("leads nowhere");
  });

  it("stops when it is aborted", async () => {
    const src = path.join(tempDir(), "src");
    for (let i = 0; i < 30; i += 1) write(src, `f${i}.js`, String(i));
    const abort = new AbortController();
    const copyFile = fs.promises.copyFile;
    const spy = vi.spyOn(fs.promises, "copyFile").mockImplementation(async (...args: Parameters<typeof fs.promises.copyFile>) => {
      abort.abort(new Error("stopped"));
      await copyFile(...args);
    });
    await expect(cloneEntryPreservingSymlinks(src, `${src}-dst`, { signal: abort.signal, concurrency: 4 })).rejects.toThrow("stopped");
    expect(spy.mock.calls.length).toBeLessThanOrEqual(4);
  });
});

it("lockfiles of two checkouts are the same but for line endings, and only then", () => {
  const root = tempDir();
  const checkout = (name: string, files: Record<string, string>) => {
    for (const [rel, content] of Object.entries(files)) write(root, `${name}/${rel}`, content);
    return { root: path.join(root, name), relPaths: Object.keys(files) };
  };
  const lf = checkout("lf", { "apps/web/package-lock.json": "{\n  1\n}\n", "package-lock.json": "{}\n" });
  expect(lockfilesDifferOnlyInLineEndings(lf, checkout("crlf", { "apps/web/package-lock.json": "{\r\n  1\r\n}\r\n", "package-lock.json": "{}\r\n" }))).toBe(true);
  expect(lockfilesDifferOnlyInLineEndings(lf, checkout("other", { "apps/web/package-lock.json": "{\n  2\n}\n", "package-lock.json": "{}\n" }))).toBe(false);
  expect(lockfilesDifferOnlyInLineEndings(lf, checkout("fewer", { "package-lock.json": "{}\n" }))).toBe(false);
  // Nothing to compare, or a file that went since it was listed, proves nothing.
  expect(lockfilesDifferOnlyInLineEndings({ ...lf, relPaths: [] }, { ...lf, relPaths: [] })).toBe(false);
  expect(lockfilesDifferOnlyInLineEndings({ ...lf, relPaths: ["yarn.lock"] }, { ...lf, relPaths: ["yarn.lock"] })).toBe(false);
  // A binary lockfile has no line endings.
  expect(lockfilesDifferOnlyInLineEndings(checkout("bin1", { "bun.lockb": "a\nb" }), checkout("bin2", { "bun.lockb": "a\r\nb" }))).toBe(false);
});

it("only a plain install in a folder with a package.json of its own leaves the other folders alone", () => {
  const lane = tempDir();
  write(lane, "web/package.json", {});
  write(lane, "docs/readme.md", "");
  const mayFill = (command: string, cwd = "web") => installMayFillOtherFolders(command.split(" "), path.join(lane, cwd), lane);
  expect(["npm ci", "npm.cmd install --no-audit --ignore-scripts", "pnpm install --frozen-lockfile --offline"].map((command) => mayFill(command))).toEqual([false, false, false]);
  for (const command of [
    "npm install --prefix ../api", "npm --prefix=../api ci", "npm -C ../api ci", "npm ci --workspace api", "npm ci -w api", "npm ci --workspaces", "npm install left-pad",
    "npm run bootstrap", "npm install --location=global", "pnpm --dir ../api install", "pnpm -r install", "yarn --cwd ../api install", "bun install --filter api",
    "corepack pnpm install", "sh -c npm", "npx lerna bootstrap",
  ]) expect({ command, mayFill: mayFill(command) }).toEqual({ command, mayFill: true });
  // npm goes up to the first folder that has a package.json.
  expect(mayFill("npm ci", "docs")).toBe(true);
  write(lane, "package.json", { workspaces: ["web"] });
  expect(mayFill("npm ci")).toBe(true);
});

describe("an npm install a copy may stand in for", () => {
  const LATER = new Date(Date.now() + 60_000);
  const RUNS_SCRIPTS = { ignoreScripts: false };
  const COMMAND_FILES = process.platform === "win32" ? ["", ".cmd", ".ps1"] : [""];
  const pkg = (version: string, extra: object = {}) => ({ version, resolved: `https://r.test/${version}.tgz`, integrity: `sha512-${version}`, ...extra });

  /** A finished install: `a` with a command, `@s/b` with its own `a`, and an optional package for another system left out. */
  function installed(): string {
    const dir = tempDir();
    const packages = { "node_modules/a": pkg("1.0.0", { bin: { a: "index.js" } }), "node_modules/@s/b": pkg("2.0.0"), "node_modules/@s/b/node_modules/a": pkg("0.9.0") };
    write(dir, "package.json", { name: "app", dependencies: { a: "^1.0.0", "@s/b": "2" } });
    for (const folder of Object.keys(packages)) write(dir, `${folder}/index.js`, folder);
    write(dir, "node_modules/a/test/node_modules/not-a-package/index.js", "a test file of the package");
    for (const end of COMMAND_FILES) write(dir, `node_modules/.bin/a${end}`, "#!/bin/sh");
    write(dir, "package-lock.json", {
      lockfileVersion: 3,
      packages: { "": { name: "app", dependencies: { "@s/b": "2", a: "^1.0.0" } }, ...packages, "node_modules/other-os": pkg("3.0.0", { optional: true, os: ["other-os"] }) },
    });
    write(dir, "node_modules/.package-lock.json", { lockfileVersion: 3, packages });
    return dir;
  }
  /** Add a package to the lockfile and to what is installed. */
  const addInstalled = (dir: string, folder: string, entry: object, manifest: object = {}) => {
    write(dir, `${folder}/package.json`, manifest);
    for (const rel of ["package-lock.json", "node_modules/.package-lock.json"]) editJson(dir, rel, (lock) => { lock.packages[folder] = entry; });
    // npm writes its record last. A time given here has no fractions of a millisecond, which the files do have.
    const last = new Date(Date.now() + 1_000);
    fs.utimesSync(path.join(dir, "node_modules", ".package-lock.json"), last, last);
  };
  const editJson = (dir: string, rel: string, edit: (value: any) => void) => {
    const file = path.join(dir, ...rel.split("/"));
    const { mtime } = fs.statSync(file);
    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    edit(value);
    fs.writeFileSync(file, JSON.stringify(value));
    // The content alone must give it away.
    fs.utimesSync(file, mtime, mtime);
  };

  it("accepts the install, also after a tool adds its cache", async () => {
    const dir = installed();
    const at = await npmInstallTime(dir, RUNS_SCRIPTS);
    expect(at).toBe(fs.statSync(path.join(dir, "node_modules", ".package-lock.json")).mtimeMs);
    fs.utimesSync(write(dir, "node_modules/.vite/deps/a.js", "cache"), LATER, LATER);
    expect(await npmInstallTime(dir, RUNS_SCRIPTS)).toBe(at);
  });

  it.each<[string, object]>([
    ["another processor", { cpu: ["other-cpu"] }],
    ["every system but this one", { os: [`!${process.platform}`] }],
    ["another C library", { os: [process.platform], cpu: [process.arch], libc: ["other-libc"] }],
  ])("accepts that npm left out an optional package for %s, with what is nested in it", (_what, platforms) => {
    const dir = installed();
    editJson(dir, "package-lock.json", (lock) => {
      lock.packages["node_modules/left-out"] = pkg("1.0.0", { optional: true, ...platforms });
      lock.packages["node_modules/left-out/node_modules/c"] = pkg("1.0.0", { optional: true });
    });
    expect(npmInstallMatchesLockfile(dir, RUNS_SCRIPTS)).toBe(true);
  });

  it.each<[string, object]>([
    ["no platform", {}],
    ["this platform", { os: [process.platform], cpu: [process.arch] }],
    ["any platform but another", { os: ["!other-os"], cpu: "any" }],
  ])("refuses it when an optional package for %s is missing, as after --omit=optional", async (_what, platforms) => {
    const dir = installed();
    editJson(dir, "package-lock.json", (lock) => { lock.packages["node_modules/missing"] = pkg("1.0.0", { optional: true, ...platforms }); });
    expect(npmInstallMatchesLockfile(dir, RUNS_SCRIPTS)).toBe(false);
    expect(await npmInstallTime(dir, RUNS_SCRIPTS)).toBeNull();
  });

  it("an addon that may never have been built stands in only for an install that runs no scripts", async () => {
    const accepts = async (dir: string) => [await npmInstallTime(dir, { ignoreScripts: false }), await npmInstallTime(dir, { ignoreScripts: true })].map((at) => at !== null);
    const from = (name: string) => ({ resolved: `https://registry.npmjs.org/${name}/-/${name}-1.0.0.tgz`, hasInstallScript: true });
    const scripts = { postinstall: "node install.js" };

    const addon = installed();
    addInstalled(addon, "node_modules/addon", pkg("1.0.0", from("addon")), { scripts });
    expect(await accepts(addon)).toEqual([false, true]);
    // npm builds it whatever the lockfile says of scripts. `npm ci` never reads `gypfile`: tried with npm 11.8.
    for (const [entry, manifest] of [[from("addon"), {}], [{}, {}], [{}, { gypfile: false }]]) {
      const gyp = installed();
      write(gyp, "node_modules/addon/binding.gyp", "{}");
      addInstalled(gyp, "node_modules/addon", pkg("1.0.0", entry), manifest);
      expect(await accepts(gyp)).toEqual([false, true]);
    }

    // esbuild works without its script when its program is a package. Older versions download it.
    const program = { optionalDependencies: { [`@esbuild/${process.platform}-${process.arch}`]: "1.0.0" } };
    const harmless = installed();
    addInstalled(harmless, "node_modules/esbuild", pkg("1.0.0", { ...from("esbuild"), ...program }), { scripts });
    addInstalled(harmless, "node_modules/prebuilt", pkg("1.0.0", from("prebuilt")), { scripts: { build: "node-gyp rebuild" } });
    expect(await accepts(harmless)).toEqual([true, true]);
    const old = installed();
    addInstalled(old, "node_modules/esbuild", pkg("1.0.0", from("esbuild")), { scripts });
    expect(await accepts(old)).toEqual([false, true]);
  });

  it.each<[string, (dir: string) => void]>([
    ["the lockfile has another version", (dir) => editJson(dir, "package-lock.json", (lock) => { lock.packages["node_modules/a"] = pkg("1.0.1"); })],
    ["the lockfile has the same version with other content", (dir) => editJson(dir, "package-lock.json", (lock) => { lock.packages["node_modules/a"].integrity = "sha512-x"; })],
    ["the lockfile has a package more", (dir) => editJson(dir, "package-lock.json", (lock) => { lock.packages["node_modules/c"] = pkg("1.0.0"); })],
    ["a package the lockfile dropped is still there", (dir) => editJson(dir, "package-lock.json", (lock) => { delete lock.packages["node_modules/@s/b/node_modules/a"]; })],
    ["package.json asks for more than the lockfile", (dir) => editJson(dir, "package.json", (json) => { json.devDependencies = { c: "1" }; })],
    ["package.json overrides versions, which the lockfile doesn't show", (dir) => editJson(dir, "package.json", (json) => { json.overrides = { a: "0.9.0" }; })],
    ["package.json has other peer rules", (dir) => editJson(dir, "package.json", (json) => { json.peerDependenciesMeta = { a: { optional: true } }; })],
    ["package.json has a workspace the lockfile lacks", (dir) => editJson(dir, "package.json", (json) => { json.workspaces = ["packages/*"]; })],
    ["package.json bundles a package", (dir) => editJson(dir, "package.json", (json) => { json.bundledDependencies = ["a"]; })],
    ["a package in it is for another computer, as after --os", (dir) => addInstalled(dir, "node_modules/foreign", pkg("1.0.0", { optional: true, os: ["other-os"] }))],
    ["an entry of the lockfile is broken", (dir) => editJson(dir, "package-lock.json", (lock) => { lock.packages["node_modules/a"] = null; })],
    ["an entry of npm's record is broken", (dir) => editJson(dir, "node_modules/.package-lock.json", (lock) => { lock.packages["node_modules/a"] = null; })],
    ["package.json is broken", (dir) => { write(dir, "package.json", "null"); }],
    ["a workspace is part of it", (dir) => editJson(dir, "package-lock.json", (lock) => { lock.packages["packages/w"] = { version: "1.0.0" }; })],
    ["a package is a link", (dir) => editJson(dir, "package-lock.json", (lock) => { lock.packages["node_modules/a"].link = true; })],
    ["a shrinkwrap says something else", (dir) => { write(dir, "npm-shrinkwrap.json", { packages: { "": {} } }); }],
    ["the lockfile is from npm 6", (dir) => editJson(dir, "package-lock.json", (lock) => { delete lock.packages; })],
    ["npm left no record", (dir) => fs.rmSync(path.join(dir, "node_modules", ".package-lock.json"))],
    ["there is no lockfile here, as in a monorepo with one at its root", (dir) => fs.rmSync(path.join(dir, "package-lock.json"))],
  ])("refuses it when %s", async (_why, change) => {
    const dir = installed();
    change(dir);
    expect(npmInstallMatchesLockfile(dir, RUNS_SCRIPTS)).toBe(false);
    expect(await npmInstallTime(dir, RUNS_SCRIPTS)).toBeNull();
  });

  it.each<[string, (dir: string) => void]>([
    ["a file in it was edited since", (dir) => fs.utimesSync(path.join(dir, "node_modules", "@s", "b", "node_modules", "a", "index.js"), LATER, LATER)],
    ["a file in it was added or deleted since", (dir) => fs.utimesSync(path.join(dir, "node_modules", "a"), LATER, LATER)],
    ["a package was deleted", (dir) => fs.rmSync(path.join(dir, "node_modules", "@s", "b", "node_modules"), { recursive: true })],
    ["a command in it was edited since", (dir) => fs.utimesSync(path.join(dir, "node_modules", ".bin", "a"), LATER, LATER)],
    ["it has no commands, as after --no-bin-links", (dir) => fs.rmSync(path.join(dir, "node_modules", ".bin"), { recursive: true })],
    ...COMMAND_FILES.map((end): [string, (dir: string) => void] => [`a command has no '${end}' file`, (dir) => {
      const bin = path.join(dir, "node_modules", ".bin");
      const { mtime } = fs.statSync(bin);
      fs.rmSync(path.join(bin, `a${end}`));
      // What is missing must give it away, not when it went.
      fs.utimesSync(bin, mtime, mtime);
    }]),
    ["it holds a package npm didn't install", (dir) => { write(dir, "node_modules/@s/by-hand/index.js", "x"); }],
    ["it holds a file beside the packages", (dir) => { write(dir, "node_modules/notes.txt", "x"); }],
    ["a package is a link now", (dir) => {
      fs.renameSync(path.join(dir, "node_modules", "a"), path.join(dir, "a"));
      createTestDirectoryLink(path.join(dir, "a"), path.join(dir, "node_modules", "a"));
    }],
    ["a cache is not where tools keep one", (dir) => { write(dir, "node_modules/@s/b/node_modules/.cache/x", "x"); }],
    ["it holds code made from this checkout", (dir) => { write(dir, "node_modules/.prisma/client/index.js", "generated"); }],
  ])("refuses to copy it when %s", async (_why, change) => {
    const dir = installed();
    change(dir);
    expect(await npmInstallTime(dir, RUNS_SCRIPTS)).toBeNull();
  });

  it.each<[string, (dir: string) => void]>([
    ...["preinstall", "install", "postinstall", "prepublish", "preprepare", "prepare", "postprepare", "predependencies", "dependencies", "postdependencies"]
      .map((key): [string, (dir: string) => void] => [`package.json has a ${key} script`, (dir) => { write(dir, "package.json", { scripts: { [key]: "x" } }); }]),
    ["npm would build the project's own addon", (dir) => { write(dir, "binding.gyp", "{}"); }],
    ["a workspace has a script", (dir) => { write(dir, "package.json", { workspaces: ["packages/*"] }); write(dir, "packages/w/package.json", { scripts: { prepare: "x" } }); }],
    ["a workspace is a link", (dir) => {
      write(dir, "package.json", { workspaces: ["packages/*"] });
      write(dir, "elsewhere/package.json", {});
      fs.mkdirSync(path.join(dir, "packages"));
      createTestDirectoryLink(path.join(dir, "elsewhere"), path.join(dir, "packages", "w"));
    }],
    ...["packages/{a,b}", "../other", "packages/../../other", "/packages/a", "C:/packages/a", "packages/**", "packages/@(a|b)"]
      .map((pattern): [string, (dir: string) => void] => [`a workspace is '${pattern}'`, (dir) => { write(dir, "package.json", { workspaces: [pattern] }); }]),
  ])("the install always runs when %s", (_why, change) => {
    const dir = tempDir();
    write(dir, "package.json", { scripts: { build: "x" }, workspaces: ["packages/*", "tools/one"] });
    write(dir, "packages/plain/package.json", {});
    expect(hasInstallLifecycleScripts(dir)).toBe(false);
    fs.rmSync(path.join(dir, "packages"), { recursive: true });
    change(dir);
    expect(hasInstallLifecycleScripts(dir)).toBe(true);
  });

  it.each([
    ["NODE_ENV", "production"], ["npm_config_omit", "dev"], ["npm_config_include", "optional"], ["NPM_CONFIG_OS", "linux"], ["npm_config_cpu", "x64"],
    ["npm_config_prefix", "/x"], ["npm_config_bin_links", "false"], ["npm_config_install_strategy", "nested"], ["npm_config_production", "true"], ["npm_config_only", "prod"],
    ["npm_config_location", "global"], ["npm_config_engine_strict", "true"], ["npm_config_userconfig", "/x/npmrc"], ["NPM_CONFIG_GLOBALCONFIG", "/x/npmrc"],
  ])("the install always runs with %s=%s set", (key, value) => {
    expect(envChangesNpmInstall({ NODE_ENV: "test", npm_config_cache: "/x", npm_config_loglevel: "error", [key]: "" })).toBe(false);
    expect(envChangesNpmInstall({ [key]: value })).toBe(true);
  });

  it.each<[string, string, boolean]>([
    ["web/.npmrc", "omit=dev", true], ["web/.npmrc", "# a comment\r\n  include[] = optional", true], ["web/.npmrc", "ignore-scripts", true],
    ["web/.npmrc", "\"legacy-peer-deps\"=true", true], ["web/.npmrc", "${NAME}=x", true], [".npmrc", "install-strategy=nested", true], ["home/.npmrc", "production = true", true],
    ["web/.npmrc", "; omit=dev\nregistry=https://r.test/\n//r.test/:_authToken=${TOKEN}\nsave-exact=true\n", false],
    // These send npm to yet another file.
    ["home/.npmrc", "prefix=~/npm-global", true], ["home/.npmrc", "globalconfig = ./other", true], ["web/.npmrc", "userconfig=/x/npmrc", true],
    ["web/.npmrc", "location=global", true], [".npmrc", "engine-strict=true", true], ["web/.npmrc/a-folder", "", true],
    // The settings of the whole computer, beside Node.js, and with `PREFIX`.
    [process.platform === "win32" ? "node/etc/npmrc" : "etc/npmrc", "omit=dev", true], ["prefix/etc/npmrc", "omit=dev", true],
    // npm would install all the workspaces, in the folder above, when `web` is one of them or may be.
    ...["web", "/web", "./web//", ".", "w*", "{web,api}", "!web", "api/../web", "api\\web", "", 1]
      .map((pattern): [string, string, boolean] => ["package.json", JSON.stringify({ workspaces: ["api", pattern] }), true]),
    ["package.json", '{"workspaces":{"packages":["web"]}}', true], ["package.json", '{"workspaces":"web"}', true], ["package.json", '{"workspaces":{}}', true], ["package.json", "{", true],
    // This repository: its root lists other folders, so npm in `apps/web` stays there. npm never reads pnpm's file.
    ["package.json", '{"workspaces":["apps/push-relay","./webhook","web-api"]}', false], ["package.json", '{"workspaces":{"packages":["api"]}}', false],
    ["package.json", '{"name":"app"}', false], ["pnpm-workspace.yaml", "packages: [web]", false],
  ])("the install always runs, or not, with %s saying '%s': %s", (rel, content, expected) => {
    const lane = tempDir();
    write(lane, "web/package.json", {});
    write(lane, process.platform === "win32" ? "node/node.exe" : "node/node", "");
    const env = { HOME: path.join(lane, "home"), Path: ["", path.join(lane, "node")].join(path.delimiter), PREFIX: path.join(lane, "prefix") };
    const changes = () => npmSettingsChangeInstall(path.join(lane, "web"), lane, env);
    expect(changes()).toBe(false);
    write(lane, rel, content);
    expect(changes()).toBe(expected);
  });

  it("looks for settings up to the lane's own folder, also when one of the two paths goes through a link", () => {
    const outside = tempDir();
    const lane = path.join(outside, "lane");
    write(lane, "web/package.json", {});
    write(outside, ".npmrc", "omit=dev");
    const link = path.join(tempDir(), "link");
    createTestDirectoryLink(lane, link);
    const env = { HOME: path.join(outside, "home") };
    expect(npmSettingsChangeInstall(path.join(link, "web"), lane, env)).toBe(false);
    expect(npmSettingsChangeInstall(path.join(lane, "web"), link, env)).toBe(false);
    // A workspace that is a link to the folder.
    createTestDirectoryLink(path.join(lane, "web"), path.join(lane, "linked"));
    write(lane, "package.json", { workspaces: ["linked"] });
    expect(npmSettingsChangeInstall(path.join(lane, "linked"), lane, env)).toBe(true);
    fs.rmSync(path.join(lane, "package.json"));
    // npm would look for this one from the folder it runs in.
    expect(npmSettingsChangeInstall(path.join(lane, "web"), lane, { HOME: "home" })).toBe(true);
    write(lane, ".npmrc", "omit=dev");
    expect(npmSettingsChangeInstall(path.join(link, "web"), lane, env)).toBe(true);
  });
});

it("a lock stays fresh while it is held, and one another worker took over is neither renewed nor removed", () => {
  vi.useFakeTimers();
  const lockPath = path.join(tempDir(), "warm.lock");
  const onLost = vi.fn();
  const lock = holdLockFile(lockPath, {}, process.platform, onLost)!;
  expect(holdLockFile(lockPath, {})).toBeNull();
  const age = () => Date.now() - fs.statSync(lockPath).mtimeMs;
  vi.advanceTimersByTime(STALE_CLAIM_LOCK_MS * 3);
  expect(age()).toBeLessThan(STALE_CLAIM_LOCK_MS / 2);
  expect(lock.isOurs()).toBe(true);

  fs.rmSync(lockPath);
  const other = holdLockFile(lockPath, {})!;
  expect(lock.isOurs()).toBe(false);
  vi.advanceTimersByTime(STALE_CLAIM_LOCK_MS);
  expect(onLost).toHaveBeenCalledTimes(1);
  lock.release();
  expect(other.isOurs()).toBe(true);
  other.release();
  expect(fs.existsSync(lockPath)).toBe(false);
});

describe("the writer of a lane's manifest", () => {
  // Both always run, and belong to the system.
  const RUNNING = process.platform === "win32" ? 4 : 1;
  it.each<[string, unknown, boolean, ReturnType<typeof manifestWriter>]>([
    ["is this process, however long it is paused", { pid: process.pid, token: "used" }, true, "alive"],
    ["was this process, which could not remove its marker", { pid: process.pid, token: "left" }, false, "gone"],
    ["had this process's pid before a crash", { pid: process.pid }, false, "gone"],
    ["left a token that is no text", { pid: process.pid, token: { toString: null } }, false, "gone"],
    ["is another process, however long it is paused", { pid: RUNNING, token: "left" }, true, "alive"],
    ["crashed", { pid: 99_999_999, token: "left" }, false, "gone"],
    ["may still be writing its marker", "", false, "alive"],
    ["left an empty marker", "", true, "gone"],
    ["left a damaged marker", "{\"pid\":", true, "gone"],
    ["left a marker without a pid", "null", true, "gone"],
  ])("%s", (_what, content, isOld, expected) => {
    const manifest = path.join(tempDir(), "lane.dep-manifest.json");
    expect(manifestWriter(manifest)).toBe("none");
    const marker = write(path.dirname(manifest), `${path.basename(manifest)}.writing`, content);
    if (isOld) fs.utimesSync(marker, new Date(0), new Date(0));
    manifestWritersInUse.add("used");
    try {
      expect(manifestWriter(manifest)).toBe(expected);
      // It can't be told while a program holds the marker.
      vi.spyOn(fs, "readFileSync").mockImplementationOnce(() => { throw Object.assign(new Error("busy"), { code: "EBUSY" }); });
      expect(manifestWriter(manifest)).toBe("alive");
    } finally {
      manifestWritersInUse.delete("used");
    }
  });
});

describe("a lock that another worker takes over", () => {
  const OLD = new Date(Date.now() - STALE_CLAIM_LOCK_MS * 2);
  const heldBy = (lockPath: string) => (fs.existsSync(lockPath) ? JSON.parse(fs.readFileSync(lockPath, "utf8")).token : null);

  /** Two workers can meet between any two file calls, so each is tried: `act` runs before call number `at` of `run`. */
  const meetAt = (at: number, run: () => void, act: () => void): boolean => {
    let calls = 0;
    const spies = (["openSync", "closeSync", "writeFileSync", "linkSync", "readFileSync", "statSync", "futimesSync", "existsSync", "rmSync"] as const).map((name) => {
      const real = fs[name] as (...args: unknown[]) => unknown;
      return vi.spyOn(fs, name).mockImplementation(((...args: unknown[]) => {
        if (calls++ === at) act();
        return real(...args);
      }) as never);
    });
    run();
    for (const spy of spies) spy.mockRestore();
    return calls > at;
  };

  it.each<[string, (lockPath: string) => () => void]>([
    ["its own, after the computer slept", (lockPath) => {
      const lock = holdLockFile(lockPath, {})!;
      fs.utimesSync(lockPath, OLD, OLD);
      return () => lock.release();
    }],
    ["one that a crash left", (lockPath) => {
      write(path.dirname(lockPath), "warm.lock", { pid: 99_999_999 });
      return () => { removeStaleLockFile(lockPath); };
    }],
  ])("stays the other's, whenever that happens while a worker removes %s", (_what, start) => {
    let met = 0;
    for (let at = 0, isWithin = true; isWithin; at += 1) {
      const lockPath = path.join(tempDir(), "warm.lock");
      const others: Array<ReturnType<typeof holdLockFile>> = [];
      isWithin = meetAt(at, start(lockPath), () => {
        // The first worker can have been paused here for hours, and what it made looks left behind.
        for (const name of fs.readdirSync(path.dirname(lockPath))) fs.utimesSync(path.join(path.dirname(lockPath), name), OLD, OLD);
        for (let i = 0; i < 3; i += 1) removeStaleLockFile(lockPath);
        others.push(holdLockFile(lockPath, {}));
      });
      for (const other of others) {
        if (!other) continue;
        met += 1;
        expect({ at, isOurs: other.isOurs() }).toEqual({ at, isOurs: true });
        other.release();
      }
      // Nothing is left behind, not even beside it.
      expect(fs.readdirSync(path.dirname(lockPath))).toEqual([]);
    }
    expect(met).toBeGreaterThan(2);
  });

  it.each<[string, (lockPath: string) => unknown]>([
    ["its worker renews it", (lockPath) => fs.utimesSync(lockPath, new Date(), new Date())],
    ["another worker has one there", (lockPath) => write(path.dirname(lockPath), "warm.lock", { pid: process.pid, token: "another" })],
  ])("stays when a program held the old one, and %s before the next try to remove it", (_what, meanwhile) => {
    const lockPath = path.join(tempDir(), "warm.lock");
    fs.utimesSync(write(path.dirname(lockPath), "warm.lock", { pid: process.pid, token: "first" }), OLD, OLD);
    const rmSync = fs.rmSync;
    let refused = 0;
    vi.spyOn(fs, "rmSync").mockImplementation((target, options) => {
      if (target === lockPath && refused++ === 0) {
        meanwhile(lockPath);
        throw Object.assign(new Error("busy"), { code: "EBUSY" });
      }
      rmSync(target, options);
    });
    expect(removeStaleLockFile(lockPath)).toBe(false);
    expect(refused).toBe(1);
    // Only the lock is left, not the marker beside it.
    expect(fs.readdirSync(path.dirname(lockPath))).toEqual(["warm.lock"]);
  });

  it("stops removing locks, markers, and trees when stillInPlace flips false or target realpath changes", async () => {
    // 1. removeStaleLockFile returns false (and preserves marker/lock) if stillInPlace flips false mid-retry,
    //    even if the lock path looks missing in a redirected directory.
    const dir = tempDir();
    const lockPath = path.join(dir, "warm.lock");
    fs.utimesSync(write(dir, "warm.lock", { pid: 99_999_999, token: "stale" }), OLD, OLD);
    let inPlace = true;
    const rmSync = fs.rmSync;
    let firstBusy = true;
    vi.spyOn(fs, "rmSync").mockImplementation((target, options) => {
      if (target === lockPath && firstBusy) {
        firstBusy = false;
        inPlace = false;
        rmSync(lockPath, { force: true });
        throw Object.assign(new Error("busy"), { code: "EBUSY" });
      }
      rmSync(target, options);
    });
    expect(removeStaleLockFile(lockPath, () => inPlace)).toBe(false);
    // Marker wasn't deleted through the redirected folder once inPlace flipped false.
    expect(fs.readdirSync(dir).some((name) => name.startsWith("warm.lock."))).toBe(true);
    vi.restoreAllMocks();

    // 2. holdLockFile release() does not read/create markers in a redirected directory once stillInPlace is false.
    const dir2 = tempDir();
    const lock2Path = path.join(dir2, "slot.claim.lock");
    let lock2InPlace = true;
    const lock2 = holdLockFile(lock2Path, { laneId: "evict" }, process.platform, undefined, () => lock2InPlace);
    expect(lock2).not.toBeNull();
    lock2InPlace = false;
    const readSpy = vi.spyOn(fs, "readFileSync");
    lock2!.release();
    expect(readSpy).not.toHaveBeenCalled();
    expect(fs.existsSync(lock2Path)).toBe(true);
    vi.restoreAllMocks();

    // 3. removeTreeOffProcess refuses with ECHANGED when a parent folder was swapped for a link to elsewhere.
    const root = tempDir();
    const elsewhere = tempDir();
    const quarantine = path.join(root, "quarantine");
    const entry = path.join(quarantine, "trash-1");
    fs.mkdirSync(entry, { recursive: true });
    fs.writeFileSync(path.join(entry, "a.txt"), "pool");
    const expectedRealPath = fs.realpathSync.native(entry);
    const outsideEntry = path.join(elsewhere, "quarantine", "trash-1");
    fs.mkdirSync(outsideEntry, { recursive: true });
    fs.writeFileSync(path.join(outsideEntry, "keep.txt"), "keep");
    fs.renameSync(quarantine, path.join(root, "old-quarantine"));
    createTestDirectoryLink(path.join(elsewhere, "quarantine"), quarantine);
    await expect(removeTreeOffProcess(entry, { expectedRealPath })).rejects.toMatchObject({ code: "ECHANGED" });
    expect(fs.readFileSync(path.join(outsideEntry, "keep.txt"), "utf8")).toBe("keep");

    // 4. makeTreeWritableForRemoval aborts with ECHANGED (without calling chmod on outsideEntry or
    //    sync realpathSync on the event loop) if quarantine is swapped to a link during lstat.
    const root4 = tempDir();
    const elsewhere4 = tempDir();
    const q4 = path.join(root4, "quarantine");
    const entry4 = path.join(q4, "trash-chmod");
    fs.mkdirSync(path.join(entry4, "nested"), { recursive: true });
    fs.writeFileSync(path.join(entry4, "nested", "a.txt"), "pool");
    const expected4 = fs.realpathSync.native(entry4);
    const outside4 = path.join(elsewhere4, "quarantine", "trash-chmod");
    fs.mkdirSync(path.join(outside4, "nested"), { recursive: true });
    fs.writeFileSync(path.join(outside4, "nested", "keep.txt"), "keep");
    vi.spyOn(removeTreeOffProcessMod, "removeTreeOffProcess").mockRejectedValueOnce(
      Object.assign(new Error("permission denied"), { code: "EPERM" }),
    );
    const realLstat = nonAsarFs.promises.lstat;
    let swapped = false;
    vi.spyOn(nonAsarFs.promises, "lstat").mockImplementation(async (...args: Parameters<typeof realLstat>) => {
      const res = await realLstat(...args);
      if (!swapped && String(args[0]) === entry4) {
        swapped = true;
        fs.renameSync(q4, path.join(root4, "old-quarantine"));
        createTestDirectoryLink(path.join(elsewhere4, "quarantine"), q4);
      }
      return res;
    });
    const chmodSpy = vi.spyOn(nonAsarFs.promises, "chmod");
    const realpathSyncSpy = vi.spyOn(nonAsarFs.realpathSync, "native");
    await expect(removeWorktreeDirectoryWithRecovery(entry4, { expectedRealPath: expected4 })).rejects.toMatchObject({ code: "ECHANGED" });
    expect(swapped).toBe(true);
    expect(chmodSpy).not.toHaveBeenCalled();
    expect(realpathSyncSpy).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(outside4, "nested", "keep.txt"), "utf8")).toBe("keep");
    vi.restoreAllMocks();

    // 5. Nested subfolder swap during lstat also aborts with ECHANGED before chmod touches outside target.
    const root5 = tempDir();
    const elsewhere5 = tempDir();
    const entry5 = path.join(root5, "trash-nested");
    const nested5 = path.join(entry5, "nested");
    fs.mkdirSync(nested5, { recursive: true });
    fs.writeFileSync(path.join(nested5, "a.txt"), "pool");
    const expected5 = fs.realpathSync.native(entry5);
    const outsideNested5 = path.join(elsewhere5, "outside-nested");
    fs.mkdirSync(outsideNested5, { recursive: true });
    fs.writeFileSync(path.join(outsideNested5, "keep.txt"), "keep");
    vi.spyOn(removeTreeOffProcessMod, "removeTreeOffProcess").mockRejectedValueOnce(
      Object.assign(new Error("permission denied"), { code: "EPERM" }),
    );
    let swappedNested = false;
    vi.spyOn(nonAsarFs.promises, "lstat").mockImplementation(async (...args: Parameters<typeof realLstat>) => {
      const res = await realLstat(...args);
      if (!swappedNested && String(args[0]) === nested5) {
        swappedNested = true;
        fs.renameSync(nested5, path.join(root5, "old-nested"));
        createTestDirectoryLink(outsideNested5, nested5);
      }
      return res;
    });
    const chmodSpy5 = vi.spyOn(nonAsarFs.promises, "chmod");
    await expect(removeWorktreeDirectoryWithRecovery(entry5, { expectedRealPath: expected5 })).rejects.toMatchObject({ code: "ECHANGED" });
    expect(swappedNested).toBe(true);
    expect(chmodSpy5.mock.calls.some(([p]) => String(p) === nested5 || String(p).startsWith(`${nested5}${path.sep}`))).toBe(false);
    expect(fs.readFileSync(path.join(outsideNested5, "keep.txt"), "utf8")).toBe("keep");
    vi.restoreAllMocks();

    // 6. A single transient EPERM on realpath.native does NOT abort removal retries.
    const root6 = tempDir();
    const entry6 = path.join(root6, "trash-transient");
    fs.mkdirSync(entry6, { recursive: true });
    fs.writeFileSync(path.join(entry6, "a.txt"), "pool");
    const expected6 = fs.realpathSync.native(entry6);
    const realRemoveOff = removeTreeOffProcessMod.removeTreeOffProcess;
    vi.spyOn(removeTreeOffProcessMod, "removeTreeOffProcess")
      .mockRejectedValueOnce(Object.assign(new Error("permission denied"), { code: "EPERM" }))
      .mockImplementationOnce((...args: Parameters<typeof realRemoveOff>) => realRemoveOff(...args));
    const realRealpathNative = nonAsarFs.realpath.native;
    let failedRealpathOnce = false;
    vi.spyOn(nonAsarFs.realpath, "native").mockImplementation(((p: fs.PathLike, ...rest: unknown[]) => {
      const cb = rest[rest.length - 1] as (err: NodeJS.ErrnoException | null, resolved?: string) => void;
      if (!failedRealpathOnce && String(p) === entry6) {
        failedRealpathOnce = true;
        cb(Object.assign(new Error("transient eperm"), { code: "EPERM" }));
        return;
      }
      return (realRealpathNative as (...a: unknown[]) => void)(p, ...rest);
    }) as never);
    await expect(removeWorktreeDirectoryWithRecovery(entry6, { expectedRealPath: expected6 })).resolves.toBeUndefined();
    expect(failedRealpathOnce).toBe(true);
    expect(fs.existsSync(entry6)).toBe(false);
    vi.restoreAllMocks();

    // 7. Swapping the removal root to a junction DURING a regular read-only file's lstat aborts
    //    with ECHANGED before chmod can clear the read-only flag on the outside file.
    const root7 = tempDir();
    const elsewhere7 = tempDir();
    const q7 = path.join(root7, "quarantine");
    const entry7 = path.join(q7, "trash-ro-file");
    const file7 = path.join(entry7, "readonly.txt");
    fs.mkdirSync(entry7, { recursive: true });
    fs.writeFileSync(file7, "pool");
    fs.chmodSync(file7, 0o444);
    const expected7 = fs.realpathSync.native(entry7);
    const outside7 = path.join(elsewhere7, "quarantine", "trash-ro-file");
    const outsideFile7 = path.join(outside7, "readonly.txt");
    fs.mkdirSync(outside7, { recursive: true });
    fs.writeFileSync(outsideFile7, "keep");
    fs.chmodSync(outsideFile7, 0o444);
    try {
      vi.spyOn(removeTreeOffProcessMod, "removeTreeOffProcess").mockRejectedValueOnce(
        Object.assign(new Error("permission denied"), { code: "EPERM" }),
      );
      let swappedDuringFileLstat = false;
      vi.spyOn(nonAsarFs.promises, "lstat").mockImplementation(async (...args: Parameters<typeof realLstat>) => {
        const res = await realLstat(...args);
        if (!swappedDuringFileLstat && String(args[0]) === file7) {
          swappedDuringFileLstat = true;
          fs.renameSync(q7, path.join(root7, "old-quarantine"));
          createTestDirectoryLink(path.join(elsewhere7, "quarantine"), q7);
        }
        return res;
      });
      const chmodSpy7 = vi.spyOn(nonAsarFs.promises, "chmod");
      await expect(removeWorktreeDirectoryWithRecovery(entry7, { expectedRealPath: expected7 })).rejects.toMatchObject({ code: "ECHANGED" });
      expect(swappedDuringFileLstat).toBe(true);
      expect(chmodSpy7.mock.calls.some(([p]) => String(p) === file7)).toBe(false);
      expect(fs.statSync(outsideFile7).mode & 0o200).toBe(0);
    } finally {
      try { fs.chmodSync(outsideFile7, 0o666); } catch { /* ignore */ }
      try { fs.chmodSync(path.join(root7, "old-quarantine", "trash-ro-file", "readonly.txt"), 0o666); } catch { /* ignore */ }
    }
    vi.restoreAllMocks();

    // 8. removeGitAdminDirSafe refuses when .git/worktrees is linked elsewhere, while deleting a real admin dir.
    const root8 = tempDir();
    const elsewhere8 = tempDir();
    const gitDir8 = path.join(root8, ".git");
    fs.mkdirSync(gitDir8, { recursive: true });
    const outsideAdmin8 = path.join(elsewhere8, "worktrees", "ade-spare-1");
    fs.mkdirSync(outsideAdmin8, { recursive: true });
    fs.writeFileSync(path.join(outsideAdmin8, "keep.txt"), "keep");
    createTestDirectoryLink(path.join(elsewhere8, "worktrees"), path.join(gitDir8, "worktrees"));
    removeGitAdminDirSafe(gitDir8, "ade-spare-1");
    expect(fs.readFileSync(path.join(outsideAdmin8, "keep.txt"), "utf8")).toBe("keep");
    fs.unlinkSync(path.join(gitDir8, "worktrees"));
    const realAdmin8 = path.join(gitDir8, "worktrees", "ade-spare-1");
    fs.mkdirSync(realAdmin8, { recursive: true });
    fs.writeFileSync(path.join(realAdmin8, "HEAD"), "abc\n");
    removeGitAdminDirSafe(gitDir8, "ade-spare-1");
    expect(fs.existsSync(realAdmin8)).toBe(false);

    // 9. cloneEntryPreservingSymlinks with stillInPlace aborts mid-copy if destination parent is redirected.
    const root9 = tempDir();
    const elsewhere9 = tempDir();
    const src9 = path.join(root9, "src");
    fs.mkdirSync(src9, { recursive: true });
    fs.writeFileSync(path.join(src9, "a.txt"), "from-src-a");
    fs.writeFileSync(path.join(src9, "b.txt"), "from-src-b");
    const slotParent9 = path.join(root9, "slot");
    fs.mkdirSync(slotParent9, { recursive: true });
    const dst9 = path.join(slotParent9, "node_modules");
    const outsideSlot9 = path.join(elsewhere9, "slot");
    fs.mkdirSync(path.join(outsideSlot9, "node_modules"), { recursive: true });
    fs.writeFileSync(path.join(outsideSlot9, "node_modules", "a.txt"), "keep-outside-a");
    fs.writeFileSync(path.join(outsideSlot9, "node_modules", "b.txt"), "keep-outside-b");
    const realCopyFile = nonAsarFs.promises.copyFile;
    let swappedMidCopy = false;
    vi.spyOn(nonAsarFs.promises, "copyFile").mockImplementation((async (...args: Parameters<typeof realCopyFile>) => {
      const res = await realCopyFile(...args);
      if (!swappedMidCopy) {
        swappedMidCopy = true;
        fs.renameSync(slotParent9, path.join(root9, "old-slot"));
        createTestDirectoryLink(outsideSlot9, slotParent9);
      }
      return res;
    }) as never);
    await expect(
      cloneEntryPreservingSymlinks(src9, dst9, { concurrency: 1, stillInPlace: () => true }),
    ).rejects.toThrow("no longer at its own place");
    expect(swappedMidCopy).toBe(true);
    expect(fs.readFileSync(path.join(outsideSlot9, "node_modules", "a.txt"), "utf8")).toBe("keep-outside-a");
    expect(fs.readFileSync(path.join(outsideSlot9, "node_modules", "b.txt"), "utf8")).toBe("keep-outside-b");
  });

  it("is not renewed by the first worker, which closes its own file", () => {
    vi.useFakeTimers();
    const lockPath = path.join(tempDir(), "warm.lock");
    const opened = vi.spyOn(fs, "openSync");
    const closed = vi.spyOn(fs, "closeSync");
    const lock = holdLockFile(lockPath, {})!;
    const fd = opened.mock.results[0]!.value as number;
    expect(closed).not.toHaveBeenCalled();
    let replacementMtime: number | undefined;
    const readFileSync = fs.readFileSync;
    vi.spyOn(fs, "readFileSync").mockImplementationOnce((...args: Parameters<typeof readFileSync>) => {
      const content = readFileSync(...args);
      fs.rmSync(lockPath);
      write(path.dirname(lockPath), "warm.lock", { token: "another" });
      fs.utimesSync(lockPath, OLD, OLD);
      // utimes can round the requested time by a microsecond on APFS.
      replacementMtime = fs.statSync(lockPath).mtimeMs;
      return content;
    });
    vi.advanceTimersByTime(STALE_CLAIM_LOCK_MS / 5);
    expect(fs.statSync(lockPath).mtimeMs).toBe(replacementMtime);
    lock.release();
    expect(heldBy(lockPath)).toBe("another");
    expect(closed).toHaveBeenCalledWith(fd);
  });

  it.each<[string, unknown, boolean]>([
    ["crashed", { pid: 99_999_999, token: "t" }, true],
    ["left no name", "", true],
    ["is this process, and no longer at it", { pid: process.pid, token: "t" }, true],
    // Both always run, and belong to the system.
    ["still runs, however long it is paused", { pid: process.platform === "win32" ? 4 : 1, token: "t" }, false],
  ])("can be taken over at once when its worker could not remove it, but not while one that %s removes it", (_what, owner, isTakenOver) => {
    const lockPath = path.join(tempDir(), "warm.lock");
    const lock = holdLockFile(lockPath, {})!;
    const rmSync = fs.rmSync;
    const refused = vi.spyOn(fs, "rmSync").mockImplementation((target, options) => {
      if (target === lockPath) throw Object.assign(new Error("busy"), { code: "EBUSY" });
      rmSync(target, options);
    });
    lock.release();
    refused.mockRestore();
    expect(holdLockFile(lockPath, {})).toBeNull();
    // The marker of the one that removes it is there first.
    const linkSync = fs.linkSync;
    vi.spyOn(fs, "linkSync").mockImplementationOnce((from, marker) => {
      fs.utimesSync(write(path.dirname(lockPath), path.basename(String(marker)), owner), OLD, OLD);
      linkSync(from, marker);
    });
    expect(removeStaleLockFile(lockPath)).toBe(false);
    expect(removeStaleLockFile(lockPath)).toBe(isTakenOver);
    expect(fs.readdirSync(path.dirname(lockPath))).toHaveLength(isTakenOver ? 0 : 2);
  });

  // Whether a deleted file that is still open keeps its name depends on how it was deleted. Node's own way
  // frees it at once on NTFS. The other way needs the Windows call itself: see `STATUS_DELETE_PENDING`.
  const deleteButKeepName = (lockPath: string): void => {
    const script = write(tempDir(), "delete.ps1", `Add-Type -Namespace W -Name F -MemberDefinition @'
[DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] public static extern Microsoft.Win32.SafeHandles.SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr security, uint how, uint flags, IntPtr template);
[DllImport("kernel32.dll", SetLastError=true)] public static extern bool SetFileInformationByHandle(Microsoft.Win32.SafeHandles.SafeFileHandle file, int kind, ref int value, int size);
'@
$file = [W.F]::CreateFileW($args[0], 0x10000, 7, [IntPtr]::Zero, 3, 0, [IntPtr]::Zero)
$delete = 1
if (-not [W.F]::SetFileInformationByHandle($file, 4, [ref]$delete, 1)) { exit 1 }
$file.Close()
`);
    execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script, lockPath], { stdio: "pipe" });
  };
  it.runIf(process.platform === "win32").each<[string, (lockPath: string) => void, number]>([
    ["at once, when the next worker removes it", (lockPath) => {
      fs.utimesSync(lockPath, OLD, OLD);
      expect(removeStaleLockFile(lockPath)).toBe(true);
    }, 0],
    ["at once, when its name stays taken until it is closed", deleteButKeepName, 1],
    // Then its count of links doesn't tell: a virus scanner could just have it open.
    ["after a while, when it has another name too", (lockPath) => {
      fs.linkSync(lockPath, path.join(tempDir(), "other name"));
      deleteButKeepName(lockPath);
    }, 6],
  ])("is closed on Windows, so the next worker gets it, %s", (_what, remove, renewals) => {
    vi.useFakeTimers();
    const lockPath = path.join(tempDir(), "warm.lock");
    let next: ReturnType<typeof holdLockFile> = null;
    const onLost = vi.fn(() => { next = holdLockFile(lockPath, {}); });
    const lock = holdLockFile(lockPath, {}, "win32", onLost)!;
    remove(lockPath);
    if (renewals > 0) {
      expect(() => fs.readFileSync(lockPath)).toThrow("EPERM");
      expect(holdLockFile(lockPath, {})).toBeNull();
    }
    vi.advanceTimersByTime((STALE_CLAIM_LOCK_MS / 5) * Math.max(0, renewals - 1));
    expect(onLost).not.toHaveBeenCalled();
    vi.advanceTimersByTime(STALE_CLAIM_LOCK_MS / 5);
    expect(onLost).toHaveBeenCalledTimes(1);
    expect(next!.isOurs()).toBe(true);
    // The first worker has nothing left to give back.
    expect(lock.isOurs()).toBe(false);
    lock.release();
    expect(next!.isOurs()).toBe(true);
    next!.release();
    expect(fs.readdirSync(path.dirname(lockPath))).toEqual([]);
  });

  it("stays with its worker when a virus scanner has it open now and then", () => {
    vi.useFakeTimers();
    const lockPath = path.join(tempDir(), "warm.lock");
    const onLost = vi.fn();
    const lock = holdLockFile(lockPath, {}, "win32", onLost)!;
    const readFileSync = fs.readFileSync;
    let reads = 0;
    const read = vi.spyOn(fs, "readFileSync").mockImplementation(((...args: Parameters<typeof readFileSync>) => {
      if (++reads % 5 !== 0) throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      return readFileSync(...args);
    }) as never);
    vi.advanceTimersByTime(STALE_CLAIM_LOCK_MS * 4);
    read.mockRestore();
    expect(reads).toBe(20);
    expect(onLost).not.toHaveBeenCalled();
    expect(lock.isOurs()).toBe(true);
    lock.release();
  });

  it("a lock that could not be written doesn't keep the next worker out", () => {
    const lockPath = path.join(tempDir(), "warm.lock");
    vi.spyOn(fs, "writeSync").mockImplementationOnce(() => { throw Object.assign(new Error("full"), { code: "ENOSPC" }); });
    expect(() => holdLockFile(lockPath, {})).toThrow("full");
    expect(removeStaleLockFile(lockPath)).toBe(true);
  });
});

describe("the packages a spare is made with", () => {
  /** A project with packages in `node_modules`, which `tracked` adds files to commit to. */
  function project(tracked: Record<string, string> = {}) {
    const root = tempDir();
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=DAEX Test", "-c", "user.email=test@daex.dev", ...args], { cwd: root, stdio: "pipe" });
    git("init", "-b", "main");
    for (const [rel, content] of Object.entries({ ".gitignore": ".ade/\n/node_modules/\n", "package-lock.json": "{}", ...tracked })) write(root, rel, content);
    git("add", "-A");
    git("commit", "-m", "first");
    for (let i = 0; i < 8; i += 1) write(root, `node_modules/a/f${i}.js`, String(i));
    const log = () => {};
    const pool = createLaneHotSparePool({
      projectRoot: root, worktreesDir: path.join(root, ".ade", "worktrees"), defaultBaseRef: "main",
      logger: { debug: log, info: log, warn: log, error: log } as never,
      // The copy under test is DAEX's own, not macOS's `cp`.
      platform: process.platform === "win32" ? "win32" : "linux",
      getFreeDiskBytesFn: async () => null, defaultRacyWaitMs: 0,
    });
    const warm = (depRootsToClone: SpareDepRoot[]) => pool.warmSpare({ depRootsToClone });
    return { root, pool, warm };
  }
  /** Run `act` when the copy into a spare starts, with that spare's folder. */
  const duringCopy = (act: (slotDir: string) => void) => {
    const copyFile = fs.promises.copyFile;
    vi.spyOn(fs.promises, "copyFile").mockImplementationOnce(async (from, to, mode) => {
      act(String(to).slice(0, String(to).indexOf("node_modules") - 1));
      await copyFile(from, to, mode);
    });
  };

  it.each<[string, (slotDir: string, pool: ReturnType<typeof project>["pool"]) => void]>([
    ["the pool stops", (_slotDir, pool) => pool.stop()],
    ["another worker takes over the pool's lock", (_slotDir, pool) => fs.writeFileSync(path.join(pool.poolRoot, "warm.lock"), JSON.stringify({ token: "another" }))],
    ["another worker takes over the spare's lock", (slotDir) => fs.writeFileSync(`${slotDir}.claim.lock`, JSON.stringify({ token: "another" }))],
    ["the spare's folder is taken away", (slotDir) => fs.rmSync(path.join(slotDir, ".git"), { force: true })],
  ])("a spare is not given out when, during the copy, %s", async (_what, act) => {
    const { pool, warm } = project();
    duringCopy((slotDir) => act(slotDir, pool));
    expect(await warm(["node_modules"])).toMatchObject({ warmed: false });
    expect((await pool.getStatus()).slots).toEqual([]);
    // Another worker's lock is still there for it, and ours are gone.
    const locks = [pool.poolRoot, pool.slotsDir].flatMap((dir) => fs.readdirSync(dir).filter((name) => name.endsWith(".lock")).map((name) => fs.readFileSync(path.join(dir, name), "utf8")));
    expect(locks.every((lock) => JSON.parse(lock).token === "another")).toBe(true);
  });

  it.each(["the spare is broken", "the claim goes wrong"])("a claim gives its lock back when it can't clean up after %s", async (what) => {
    const { root, pool, warm } = project();
    expect(await warm(["node_modules"])).toMatchObject({ warmed: true });
    const { slotId } = (await pool.getStatus()).slots[0]!;
    if (what === "the spare is broken") fs.rmSync(path.join(pool.slotsDir, slotId), { recursive: true });
    const rmSync = fs.rmSync;
    vi.spyOn(fs, "rmSync").mockImplementation((target, options) => {
      if (String(target).endsWith(".meta.json")) throw Object.assign(new Error("EBUSY: in use"), { code: "EBUSY" });
      rmSync(target, options);
    });
    const claimed = await pool.claimSpare({
      laneId: "lane", branchRef: "daex/lane", startPoint: "main", targetWorktreePath: path.join(root, ".ade", "worktrees", "lane"), branchPreexisted: false,
      onClaimStep: (step) => { if (step === "post_advance_refresh") throw new Error("goes wrong"); },
    });
    expect(claimed).toEqual({ hit: false, fallbackReason: what === "the spare is broken" ? "slot-corrupted" : "goes wrong" });
    expect(fs.readdirSync(pool.slotsDir).filter((name) => name.includes(".lock"))).toEqual([]);
    // What came after the failed removal was still done.
    expect(execFileSync("git", ["branch", "--list", "daex/lane"], { cwd: root, encoding: "utf8" })).toBe("");
  });

  it("never copies over tracked packages, and never copies through a link out of the spare", async () => {
    const { root, pool, warm } = project({ "vendor/node_modules/tracked.js": "tracked", "vendor/package-lock.json": "{}" });
    write(root, "vendor/node_modules/untracked.js", "x");
    // Untracked in the main checkout, and in the spare a link to someone else's folder.
    write(root, "linked/package-lock.json", "{}");
    write(root, "linked/node_modules/a.js", "x");
    const elsewhere = tempDir();
    write(elsewhere, "package-lock.json", "{}");
    duringCopy((slotDir) => createTestDirectoryLink(elsewhere, path.join(slotDir, "linked")));
    const warmed = await warm(["vendor/node_modules", "node_modules", "linked/node_modules"]);
    expect(warmed).toMatchObject({ warmed: true, depRoots: ["node_modules"] });
    const slot = (await pool.getStatus()).slots[0]!;
    expect(fs.readdirSync(path.join(pool.slotsDir, slot.slotId, "vendor", "node_modules"))).toEqual(["tracked.js"]);
    expect(fs.readdirSync(elsewhere)).toEqual(["package-lock.json"]);
    // It was copied for a copy step, so it is not known to be an install.
    expect(readSpareSlotMeta(pool.slotsDir, slot.slotId)?.verifiedInstalls).toEqual([]);
  });

  it("a folder that is both installed and copied keeps the proof of the install", () => {
    const install = (command: string, cwd: string) => ({ command: command.split(" "), cwd });
    expect(configuredDepRootsFromProjectConfig({
      laneEnvInit: { dependencies: [install("npm ci --ignore-scripts", "web"), install("npm ci --ignore-scripts", "api")] },
      defaultLaneTemplate: "t",
      laneTemplates: [{
        id: "t", name: "t",
        dependencies: [install("npm ci", "web")],
        copyPaths: [{ source: "web/node_modules" }, { source: "docs/node_modules" }, { source: "docs/node_modules", dest: "elsewhere/node_modules" }],
      }],
    } as never)).toEqual([
      { path: "api/node_modules", npmInstall: { ignoreScripts: true } },
      "docs/node_modules",
      { path: "web/node_modules", npmInstall: { ignoreScripts: false } },
    ]);
  });
});
