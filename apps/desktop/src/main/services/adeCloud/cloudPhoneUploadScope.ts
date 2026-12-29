/**
 * Which of a project's files go up to a cloud iPhone. In a monorepo the app
 * needs its own folder and a few files beside it, not the whole repository.
 * This follows every static reference out of the app's folder (Xcode projects
 * and workspaces, build settings, build scripts, Swift packages, Podfiles,
 * package.json, symlinks) and keeps exactly those files, each at its own path
 * in the repository.
 *
 * It only ever takes files away from the list `cloudPhonePack.ts` made, which
 * already leaves out keys, dependencies and build output. The full upload is
 * the baseline: a reference to a file that isn't on that list is the same
 * either way and is ignored. A reference that can't be followed for certain
 * throws `ScopeUnclear`, and the whole project goes up as before.
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import type { ProjectFiles } from "./cloudPhonePack";
import {
  MARK,
  RUBY_STRING,
  ScopeUnclear,
  folderPattern,
  parseJsonc,
  parseOpenStepPlist,
  rubyCode,
  rubyString,
  shellWords,
  splitArguments,
  xmlTags,
  type Plist,
  type PlistDict,
  type RubyString,
  type ShellPart,
  type ShellWord,
} from "./cloudPhoneUploadScopeParse";

export type UploadScope = {
  mode: "full" | "narrow-v1";
  /** The folder (or named project or workspace) that builds; `""` for the project's top. */
  sub: string;
  files: ProjectFiles;
  /** SHA-256 naming the provider's workspace and caches: one per repository when full, one per app when narrow. Never shared between the two. */
  workspaceKey: string;
  /** Why the whole project goes up though the app is in a folder of it: `<code>: <detail>`. The detail names files. */
  fallbackReason?: string;
};

export type UploadScopeTarget = { sub: string | undefined; expo: boolean };

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

const normalizedSub = (sub: string | undefined): string => {
  const clean = path.posix.normalize((sub ?? "").replace(/\\/g, "/")).replace(/^\.\//, "").replace(/\/+$/, "");
  return clean === "." ? "" : clean;
};

/** The identity a scope's workspace and caches go by. The full one is the repository's own, as it was before scopes. */
export function uploadWorkspaceKey(repoKey: string, sub: string | undefined, mode: UploadScope["mode"]): string {
  return mode === "full" ? sha256(repoKey) : sha256(`${repoKey}\0${normalizedSub(sub)}\0narrow-v1`);
}

/** Only `selected` of a listing, its details filtered with it. */
function filterProjectFiles(project: ProjectFiles, selected: ReadonlySet<string>): ProjectFiles {
  const pick = <T>(map: Map<string, T>): Map<string, T> => new Map([...map].filter(([file]) => selected.has(file)));
  return {
    files: project.files.filter((file) => selected.has(file)),
    stats: pick(project.stats),
    lf: new Set([...project.lf].filter((file) => selected.has(file))),
    modes: pick(project.modes),
    ...(project.links ? { links: new Set([...project.links].filter((file) => selected.has(file))) } : {}),
  };
}

/** The scope of one build. Never throws for a project it can't follow (that is the full scope), only when `signal` stops it. */
export async function resolveUploadScope(root: string, project: ProjectFiles, target: UploadScopeTarget, repoKey: string, signal?: AbortSignal): Promise<UploadScope> {
  const sub = normalizedSub(target.sub);
  const full = (fallbackReason?: string): UploadScope => ({
    mode: "full",
    sub,
    files: project,
    workspaceKey: uploadWorkspaceKey(repoKey, sub, "full"),
    ...(fallbackReason ? { fallbackReason } : {}),
  });
  const app = /\.(xcodeproj|xcworkspace)$/i.test(sub) ? dirOf(sub) : sub;
  if (!app) return full();
  try {
    const selected = await new ScopePlanner(root, project, app, target.expo, signal).plan();
    if (selected.size >= project.files.length) return full("whole_project: the app uses every file");
    return { mode: "narrow-v1", sub, files: filterProjectFiles(project, selected), workspaceKey: uploadWorkspaceKey(repoKey, sub, "narrow-v1") };
  } catch (error) {
    if (signal?.aborted) throw error;
    if (error instanceof ScopeUnclear) return full(error.message);
    return full(`unreadable: ${error instanceof Error ? error.message : String(error)}`);
  }
}

const { REPO, OUTSIDE, UNKNOWN, NAME } = MARK;

const dirOf = (file: string): string => {
  const dir = path.posix.dirname(file);
  return dir === "." ? "" : dir;
};
const join = (dir: string, rest: string): string => (dir ? `${dir}/${rest}` : rest);
/** Whether text has a `..` step, in a flag too (`-I../x`, `--config=../x`). */
const climbs = (text: string): boolean => /(?:^|[^.])\.\.(?:$|[\\/])/.test(text);
/** As a Mac's file system compares names: case and accent composition don't count. */
const fold = (name: string): string => name.normalize("NFC").toLowerCase();

const MAX_TEXT_BYTES = 32 * 1024 ** 2;
const READS_AT_ONCE = 32;
const MAX_VALUES = 200;
const MAX_FOLDERS = 64;

/** Files kept from each folder above the app: what its package manager, CocoaPods and tools look up the tree for. */
const ANCESTOR_FILE = new RegExp(`^(?:${[
  "package\\.json", "npm-shrinkwrap\\.json", "package-lock\\.json", "yarn\\.lock", "pnpm-lock\\.yaml", "pnpm-workspace\\.yaml", "bun\\.lockb?", "bunfig\\.toml",
  "lerna\\.json", "nx\\.json", "turbo\\.json", "\\.npmrc", "\\.yarnrc(?:\\.yml)?", "\\.?pnpmfile\\.[cm]?js", "tsconfig[^/]*\\.json", "jsconfig\\.json",
  "babel\\.config\\.\\w+", "\\.babelrc(?:\\.\\w+)?", "metro\\.config\\.\\w+", "react-native\\.config\\.\\w+", "Podfile(?:\\..+)?", "Gemfile(?:\\.lock)?", "Brewfile", "Mintfile",
  "\\.(?:xcode|swift|ruby|node|java)-version", "\\.nvmrc", "\\.tool-versions", "\\.?mise\\.toml", "\\.swiftlint\\.ya?ml", "\\.swiftformat", "\\.swift-format", "\\.clang-format", "\\.xcode\\.env",
].join("|")})$`);

/** Xcode's own variables that are a folder of the project. */
const PROJECT_FOLDER_VARS = new Set(["SRCROOT", "PROJECT_DIR", "SOURCE_ROOT"]);
/**
 * Variables whose folders the build machine makes or has: nothing of the project is there. Xcode's exact names, never a
 * pattern that a project's own variable (`SHARED_ROOT`) could match and so be taken for harmless.
 */
const OUTSIDE_VAR = new RegExp(`^(?:${[
  "(?:BUILT_PRODUCTS|TARGET_BUILD|CONFIGURATION_(?:BUILD|TEMP)|DERIVED_(?:FILES?|SOURCES|DATA)|BUILD|TEMP|TEMP_FILES?|PROJECT_TEMP|TARGET_TEMP|SDK|DEVELOPER|PLATFORM|TOOLCHAIN|DT_TOOLCHAIN|MODULE_CACHE|SHARED_PRECOMPS|SHARED_DERIVED_FILE)_DIR",
  "(?:PLATFORM_)?DEVELOPER_(?:APPLICATIONS|BIN|FRAMEWORKS|LIBRARY|SDK|TOOLS|USR)_DIR", "(?:LOCAL|SYSTEM)_(?:ADMIN_APPS|APPS|DEVELOPER|LIBRARY|CORE_SERVICES|DEMOS)_DIR",
  "OBJROOT", "SYMROOT", "DSTROOT", "BUILD_ROOT", "TEMP_ROOT", "PROJECT_TEMP_ROOT", "CACHE_ROOT", "OBJECT_FILE_DIR(?:_normal)?", "SDKROOT", "TOOLCHAINS", "TMPDIR", "HOME", "PATH",
  "(?:CODESIGNING|CONTENTS|EXECUTABLES?|FRAMEWORKS|PLUGINS|(?:PRIVATE|PUBLIC)_HEADERS|SCRIPTS|SHARED_(?:FRAMEWORKS|SUPPORT)|SYSTEM_EXTENSIONS|EXTENSIONS|(?:UN)?LOCALIZED_RESOURCES|XPCSERVICES)_FOLDER_PATH",
  "INFOPLIST_PATH", "EXECUTABLE_PATH", "DWARF_DSYM_FOLDER_PATH", "DWARF_DSYM_FILE_NAME", "SCRIPT_(?:INPUT|OUTPUT)_FILE(?:_LIST)?_(?:\\d+|COUNT)", "INPUT_FILE_PATH", "TEST_HOST", "BUNDLE_LOADER",
  "PODS_(?:BUILD_DIR|CONFIGURATION_BUILD_DIR|XCFRAMEWORKS_BUILD_DIR)", "ARCHIVE_PATH", "INDEX_DATA_STORE_DIR",
].join("|")})$`);
/** Variables that are one name (a target's, a configuration's, a version), never a path. */
const NAME_VAR = /^(?:TARGET_?NAME|PRODUCT_(?:NAME|MODULE_NAME|BUNDLE_IDENTIFIER)|CONFIGURATION|PROJECT(?:_NAME)?|EXECUTABLE_(?:NAME|PREFIX|SUFFIX)|WRAPPER_(?:NAME|EXTENSION|SUFFIX|PREFIX)|FULL_PRODUCT_NAME|(?:EFFECTIVE_)?PLATFORM_NAME|ARCHS(?:_STANDARD)?|(?:CURRENT|NATIVE)_ARCH|arch|CURRENT_VARIANT|variant|SDK_(?:NAME|VERSION)|ACTION|MARKETING_VERSION|CURRENT_PROJECT_VERSION|DEVELOPMENT_(?:LANGUAGE|TEAM)|SWIFT_VERSION|IPHONEOS_DEPLOYMENT_TARGET|SWIFT_PLATFORM_TARGET_PREFIX|LLVM_TARGET_TRIPLE_(?:OS_VERSION|SUFFIX|VENDOR)|SCHEME_NAME|XCODE_VERSION_(?:ACTUAL|MAJOR|MINOR)|INPUT_FILE_(?:NAME|BASE|SUFFIX)|USER|UID|RANDOM|LINENO|SECONDS)$/;

/** Build settings whose value is one or more paths, or compiler flags that carry them. */
const PATH_SETTING = /(?:^|_)(?:PATHS?|FILES?|DIRS?|HEADERS?|ENTITLEMENTS|FLAGS|CFLAGS|LDFLAGS|CPLUSPLUSFLAGS|PLIST|XCCONFIG|MAP)$/;
/** Settings that look like one but name where something is installed or loaded from. */
const NOT_A_SOURCE_SETTING = /RUNPATH|^INFOPLIST_KEY_|INSTALL_(?:PATH|NAME)|_FOLDER_PATH$|^PRODUCT_|^TEST_HOST$|^BUNDLE_LOADER$/;

const C_SOURCE = /\.(?:h|hh|hpp|hxx|inc|inl|ipp|tpp|def|pch|c|cc|cpp|cxx|m|mm|metal|s|modulemap|plist|ci\.metal)$/i;
const JS_SOURCE = /\.(?:[cm]?[jt]sx?|css|scss)$/;
const JS_CONFIG = /^(?:(?:metro|babel|app|react-native|tailwind|postcss|svgr|withNativeWind)\.config\.[cm]?[jt]s|\.?pnpmfile\.[cm]?js|\.babelrc\.[cm]?js)$/;
const LINT_CONFIG = /^\.?(?:swiftlint|swiftformat|swift-format|swiftgen|sourcery|periphery|mockolo)\b/i;
const TOOL_CONFIG = /^(?:[^/]+\.(?:ya?ml|toml|ini|cfg)|\.?(?:swiftlint|swiftgen|sourcery|periphery|mockolo|sentry|swiftformat|swift-format)[\w.-]*|apollo-codegen[\w.-]*\.json|[\w.-]*openapi[\w.-]*\.ya?ml)$/i;

/** Commands that read far more than their arguments name. */
const WIDE_TOOL = /^(?:g?make|cmake|ninja|bazel(?:isk)?|buck2?|gradlew?|mvnw?|npm|npx|yarn|yarnpkg|pnpm|pnpx|bun|bunx|deno|corepack|turbo|nx|lerna|rush|expo|react-native|eas|cargo|go|bundle|fastlane|rake|pod|carthage|tuist|xcodegen|flutter|dart|docker|eval|xargs|parallel|mint)$/;
/** What an install script (`postinstall`, `prepare`) may run: these work on their own package's folder. */
const INSTALL_TOOL = /^(?:patch-package|husky|is-ci|simple-git-hooks|lefthook|tsc|bob|tsup|rollup|esbuild|babel|expo-module|rimraf|del-cli|cpy|shx|cross-env)$/;
const PLAIN_TOOL = /^(?:echo|printf|true|false|exit|return|test|\[|\[\[|:|set|unset|export|cp|mv|rm|mkdir|touch|chmod|cat|sed|grep|ls|ln|cd|node|sh|bash|\.|source|if|then|else|fi)$/;
/** These print, compare or edit text they are given, and never open it as a path. */
const TEXT_TOOL = /^(?:echo|printf|\[|\[\[|test|exit|return|shift|set|unset|expr|let|sleep|kill|wait|date|basename|dirname|true|false|:|export|local|declare|typeset|readonly|read|agvtool|logger|say|trap)$/;
/** An environment variable whose name says it holds a path. */
const PATH_VAR = /(?:^|_)(?:DIR|DIRS|DIRECTORY|PATHS?|ROOT|FILES?|FOLDER|HOME|SRC|SOURCE|CONFIG|MANIFEST)$/i;
/** Compiled tools apps keep in their repository, which read what their arguments and config name. */
const KNOWN_BINARY = /^(?:swiftlint|swiftformat|swift-format|swiftgen|sourcery|mockolo|sentry-cli|upload-symbols|xcbeautify|license-plist|protoc[\w-]*)$/i;
const TOOL_INPUT = /\.(?:ya?ml|toml|json|cfg|conf|ini|properties)$/i;
const SHELL_TOOL = /^(?:ba|z|da|k)?sh$/;
const LANGUAGE_TOOL = /^(?:node(?:js)?|python[\d.]*|ruby|perl|swift|osascript|php|tsx|ts-node)$/;
/** A variable that names a program, not a file of the project. */
const PROGRAM_VAR = /(?:^|_)(?:NODE|NODE_BINARY|PYTHON\d?|RUBY|BINARY|BIN|CMD|COMMAND|TOOL|CC|CXX|LD|SWIFT|CLI|CLI_PATH)$/;

/** Code in a language not followed here that goes up the tree, or starts something that could. */
const CODE_THAT_CLIMBS = /deletingLastPathComponent|\bpath\.split\b|\bpardir\b|\bchdir\b|\bFindBin\b|#file(?:Path)?\b|(?:^|[^.\w])\.\.(?=["'`/\\\s,)]|$)|\bparents?\b|\bdirname\b|\b__dir__\b|\bgetcwd\b|\bcwd\s*\(|show-toplevel|\bsubprocess\b|\bos\.system\b|\bpopen\b|child_process|\bexec(?:Sync|File|FileSync)?\s*\(|\bspawn\w*\s*\(|\bProcess\s*\(/;

/** Code that loads more code from somewhere it works out. */
const CODE_THAT_LOADS = /\b(?:runpy|importlib|__import__|execfile|instance_eval|class_eval)\b|\b(?:eval|exec|compile)\s*[('"]|\bsys\.path\b|\$LOAD_PATH|\$:(?=\s*[.<])|\buse\s+lib\b/;
/** A script by its name, for a tool that is given one. */
const SCRIPT_FILE = /\.(?:sh|bash|zsh|command|py|rb|pl)$/i;
/** Any file a build could run, for what code may write. JavaScript and Swift given to a tool are mostly only read, so `SCRIPT_FILE` leaves them out. */
const RUNNABLE_FILE = /\.(?:sh|bash|zsh|command|py|rb|pl|[cm]?[jt]s|swift)$/i;
/** Text that puts such a name together, or names what would run it. */
const RUNNABLE_NAME = /\.(?:sh|bash|zsh|command|py|rb|pl|[cm]?[jt]s|swift)\b|["'`](?:sh|bash|zsh|py|rb|pl|[cm]?[jt]s|swift)["'`]|\bchmod/i;
/** Commands that copy, change or remove the files they are given, and run none. */
const FILE_TOOL = /^(?:cp|mv|ln|rm|install|ditto|rsync|tee|touch|chmod|chown|cat|sed|awk|e?grep|fgrep|head|tail|diff|cmp|wc|shasum|md5|ls|find|stat|mkdir|unzip|zip|tar|patch|cd|pushd|for|select|case)$/;

/** Code that writes, copies or renames files. */
const CODE_THAT_WRITES = /\bopen\s*\([^)\n]*,\s*(?:mode\s*=\s*)?["'][waxr]b?\+?t?["']|write|\bcopy|\bshutil\b|\brename|\breplace\s*\(|\bmove|\bcp(?:Sync)?\s*\(|\bsymlink|createFile|\bdump\s*\(|\bFile\.open\b/i;

type XcodeProject = {
  /** `SRCROOT`: paths and scripts are relative to it. */
  srcroot: string;
  file: string;
  settings: Array<[name: string, value: string]>;
  scripts: Array<{ text: string; what: string }>;
  paths: string[];
  /** A scheme's: the projects it builds, whose folders its scripts are given as `SRCROOT`. */
  builds?: string[];
};

type Env = { srcroot: string; folders: Map<string, string> };

type ShellScope = {
  env: Env;
  /** Every folder the script may be in: a relative path is looked up in each. */
  cwds: Set<string>;
  vars: Map<string, Set<string>>;
  /** Names the script assigns, so one read before its value is known isn't an unknown one. */
  assigned: Set<string>;
  /** `$0`, as text with marks. */
  self: string;
  /** The package whose install script this is; null in a build script. */
  js: string | null;
  /** The functions it defines: what they are given is looked at where they use it. */
  functions: ReadonlySet<string>;
  depth: number;
  what: string;
};

class ScopePlanner {
  private readonly index: Array<{ key: string; file: string }>;
  private readonly links = new Map<string, string>();
  private readonly selected = new Set<string>();
  private readonly whole = new Set<string>();
  private readonly queue: string[] = [];
  private readonly texts = new Map<string, Promise<string>>();
  private readonly projects = new Map<string, XcodeProject>();
  private readonly sharedSettings = new Map<string, Array<[string, string]>>();
  private readonly fileLists = new Set<string>();
  private readonly definitions = new Map<string, Set<string>>();
  private readonly includes: Array<{ file: string; spec: string }> = [];
  /** `#include NAME`, and what each name is defined as. */
  private readonly macroIncludes: Array<{ file: string; name: string }> = [];
  private readonly headerMacros = new Map<string, Set<string>>();
  private readonly headerFolders = new Set<string>();
  /** XcodeGen specs another one includes, and that one's folder: the project is made there. */
  private readonly specs = new Map<string, string>();
  /** The configs a lint config names (`child_config`), whatever they are called. */
  private readonly lintConfigs = new Set<string>();
  private readonly ruby = new Set<string>();
  /** The files a Gemfile loads (fastlane's Pluginfile). */
  private readonly gemfiles = new Set<string>();
  private readonly strictScripts = new Set<string>();
  private readonly tsconfigs = new Set<string>();
  private readonly packages = new Set<string>();
  private readonly running = new Set<string>();
  private readonly codes = new Set<string>();
  /** The names of the files a script makes. One it then runs can't be read here. */
  private readonly made = new Set<string>();
  /** The build runs code in another language, which can write a script without saying its name. */
  private interpreted = false;
  /** Such code writes a script whose name it puts together: it could be any of them, but the ones that write. */
  private rewrites = false;
  private readonly writers = new Set<string>();
  /** Scripts named in the environment: code that writes may write them. */
  private readonly handed = new Set<string>();
  private members: Promise<Map<string, string[]>> | null = null;
  private memberNames: RegExp | null = null;
  private memberSet: ReadonlySet<string> = new Set();

  constructor(
    private readonly root: string,
    private readonly project: ProjectFiles,
    private readonly app: string,
    private readonly expo: boolean,
    private readonly signal?: AbortSignal,
  ) {
    this.index = project.files.map((file) => ({ key: fold(file), file })).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    for (const file of project.links ?? []) this.links.set(fold(file), file);
    // A Windows checkout without symlinks has each as a text file holding its target.
    if (process.platform === "win32") for (const [file, mode] of project.modes) if (mode === "120000" && project.stats.has(file)) this.links.set(fold(file), file);
  }

  async plan(): Promise<ReadonlySet<string>> {
    this.selectFolder(this.app);
    for (const dir of this.foldersAbove(this.app)) this.selectAncestorFiles(dir);
    if (this.expo) await this.followInstall();
    // Settings and scripts can name files that define more settings: until a round adds nothing.
    for (let round = 0; ; round += 1) {
      if (round > 50) throw new ScopeUnclear("too_deep", "the project's references don't settle");
      await this.drain();
      const before = this.progress();
      await this.followProjects();
      if (!this.queue.length && this.progress() === before) break;
    }
    this.checkIncludes();
    return this.selected;
  }

  private progress(): string {
    let values = 0;
    for (const set of this.definitions.values()) values += set.size;
    return [this.selected.size, this.whole.size, this.projects.size, this.fileLists.size, this.headerFolders.size, this.made.size, this.interpreted, this.rewrites, this.writers.size, this.handed.size, values].join(" ");
  }

  private async drain(): Promise<void> {
    while (this.queue.length) {
      if (this.signal?.aborted) throw this.signal.reason;
      await Promise.all(this.queue.splice(0, READS_AT_ONCE).map((file) => this.visit(file)));
    }
  }

  // --- The listing -------------------------------------------------------

  private lowerBound(key: string): number {
    let low = 0;
    let high = this.index.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (this.index[middle]!.key < key) low = middle + 1;
      else high = middle;
    }
    return low;
  }

  private filesAt(name: string): string[] {
    const key = fold(name);
    const out: string[] = [];
    for (let at = this.lowerBound(key); this.index[at]?.key === key; at += 1) out.push(this.index[at]!.file);
    return out;
  }

  /** The files under a folder: `0` is the character after `/`. */
  private filesUnder(dir: string): string[] {
    if (!dir) return this.project.files;
    const key = fold(dir);
    return this.index.slice(this.lowerBound(`${key}/`), this.lowerBound(`${key}0`)).map((entry) => entry.file);
  }

  private isFolder(dir: string): boolean {
    const key = `${fold(dir)}/`;
    return !dir || Boolean(this.index[this.lowerBound(key)]?.key.startsWith(key));
  }

  private foldersAbove(dir: string): string[] {
    const out: string[] = [];
    for (let at = dir; at;) {
      at = dirOf(at);
      out.push(at);
    }
    return out;
  }

  private holdsApp(dir: string): boolean {
    return !dir || fold(this.app) === fold(dir) || fold(this.app).startsWith(`${fold(dir)}/`);
  }

  private isWhole(dir: string): boolean {
    for (let at = fold(dir); at; at = dirOf(at)) if (this.whole.has(at)) return true;
    return false;
  }

  private select(file: string): void {
    if (this.selected.has(file)) return;
    this.selected.add(file);
    this.queue.push(file);
  }

  private selectFolder(dir: string): void {
    if (!dir) throw new ScopeUnclear("whole_project", "the build uses the project's top folder");
    if (this.isWhole(dir)) return;
    this.whole.add(fold(dir));
    for (const file of this.filesUnder(dir)) {
      // A manifest first taken alone is read again now that its whole package comes.
      if (this.selected.has(file) && path.posix.basename(file) === "package.json") this.queue.push(file);
      this.select(file);
    }
  }

  private selectAncestorFiles(dir: string): void {
    const prefix = dir ? `${dir}/` : "";
    for (const file of this.filesUnder(dir)) {
      const name = file.slice(prefix.length);
      if (!name.includes("/") && ANCESTOR_FILE.test(name)) this.select(file);
    }
    if (this.expo && this.isFolder(join(dir, ".yarn"))) this.selectFolder(join(dir, ".yarn"));
  }

  private linkTarget(link: string): string {
    const full = path.join(this.root, ...link.split("/"));
    const stat = fs.lstatSync(full);
    if (!stat.isSymbolicLink() && stat.size > 4096) throw new ScopeUnclear("unreadable_link", link);
    const target = (stat.isSymbolicLink() ? fs.readlinkSync(full) : fs.readFileSync(full, "utf8")).replace(/\\/g, "/");
    if (!target || target.startsWith("/") || /^[A-Za-z]:/.test(target)) throw new ScopeUnclear("outside_project", `${link} links out of the project`);
    return target;
  }

  /** Where a path really is, through every symlink on the way (each is kept). Throws for one that leaves the project. */
  private locate(name: string): string {
    const queue = name.split("/");
    const at: string[] = [];
    let hops = 0;
    while (queue.length) {
      const part = queue.shift()!;
      if (!part || part === ".") continue;
      if (part === "..") {
        if (!at.length) throw new ScopeUnclear("outside_project", `${name} is outside the project`);
        at.pop();
        continue;
      }
      at.push(part);
      const link = this.links.get(fold(at.join("/")));
      if (!link) continue;
      hops += 1;
      if (hops > 32) throw new ScopeUnclear("unreadable_link", `${link} links to itself`);
      this.select(link);
      at.pop();
      queue.unshift(...this.linkTarget(link).split("/"));
    }
    return at.join("/");
  }

  /** Keeps a file, or a folder whole. Returns the files it named; a path not on the list is the same in a full upload. */
  private include(name: string): string[] {
    const places = new Set([this.locate(name)]);
    // Xcode drops `a/..` from a path before it looks; a shell follows a link first.
    if (climbs(name)) {
      const plain = path.posix.normalize(name);
      if (!plain.startsWith("..")) places.add(this.locate(plain));
    }
    const files: string[] = [];
    for (const place of places) {
      const named = place ? this.filesAt(place) : [];
      for (const file of named) this.select(file);
      files.push(...named);
      if (this.isFolder(place)) this.selectFolder(place);
    }
    return files;
  }

  /** `include` relative to whichever of `bases` fits, when a file's own rule for that isn't certain. */
  private includeFromAny(bases: readonly string[], rest: string): void {
    let outside: ScopeUnclear | null = null;
    let inside = false;
    for (const base of new Set(bases)) {
      try {
        this.includePattern(join(base, rest));
        inside = true;
      } catch (error) {
        if (!(error instanceof ScopeUnclear) || error.code !== "outside_project") throw error;
        outside = error;
      }
    }
    if (!inside && outside) throw outside;
  }

  /** `include`, where `*`, `{a,b}` and the like stand for everything in the folder before them. */
  private includePattern(name: string): string[] {
    const parts = name.split("/");
    const wild = parts.findIndex((part) => /[*?{[]/.test(part) || part.includes(NAME));
    if (wild < 0) return this.include(name);
    if (!name.includes(NAME) && !climbs(name) && this.filesAt(name).length) return this.include(name);
    if (parts.slice(wild).includes("..")) throw new ScopeUnclear("unknown_path", `${readable(name)} can't be followed`);
    const folder = parts.slice(0, wild).join("/");
    return [...this.include(folder), ...this.matching(this.locate(folder), parts.slice(wild).join("/"))];
  }

  /** Keeps what a glob names under a folder: files, which it returns, and folders with all in them. */
  private matching(dir: string, glob: string): string[] {
    const wanted = folderPattern(glob.split(NAME).join("*").replace(/\[[^\]]*\]/g, "?"));
    if (!wanted) return [];
    const from = dir ? dir.length + 1 : 0;
    const files: string[] = [];
    for (const file of this.filesUnder(dir)) {
      if (wanted.test(file.slice(from))) files.push(file);
      else if (!this.foldersAbove(file).some((one) => one.length > from && wanted.test(one.slice(from)))) continue;
      this.select(file);
    }
    return files;
  }

  private text(file: string): Promise<string> {
    let text = this.texts.get(file);
    if (!text) {
      text = (async () => {
        const full = path.join(this.root, ...file.split("/"));
        const stat = await fs.promises.lstat(full);
        if (!stat.isFile()) throw new ScopeUnclear("unreadable", `${file} isn't a file`);
        if (stat.size > MAX_TEXT_BYTES) throw new ScopeUnclear("unreadable", `${file} is too large to read`);
        const bytes = await fs.promises.readFile(full);
        if (bytes[0] === 0xff && bytes[1] === 0xfe) return bytes.toString("utf16le", 2);
        return bytes.toString("utf8");
      })();
      this.texts.set(file, text);
    }
    return text;
  }

  // --- One file ------------------------------------------------------------

  private async visit(file: string): Promise<void> {
    if (this.links.has(fold(file))) {
      this.include(join(dirOf(file), this.linkTarget(file)));
      return;
    }
    const name = path.posix.basename(file);
    const dir = dirOf(file);
    if (name === "project.pbxproj" && /\.xcodeproj$/i.test(dir)) return this.xcodeProject(file, dir);
    if (name === "contents.xcworkspacedata") return this.workspace(file, dir);
    if (/\.xcscheme$/i.test(name) || /\.xctestplan$/i.test(name)) return this.scheme(file);
    if (/\.xcconfig$/i.test(name)) return this.xcconfig(file, dir);
    if (/\.xcfilelist$/i.test(name)) { this.fileLists.add(file); return; }
    if (/^Package(?:@swift-[\d.]+)?\.swift$/.test(name)) return this.swiftPackage(file, dir);
    if (name === "Podfile" || /\.podspec$/i.test(name)) {
      if (name !== "Podfile") this.selectFolder(dir);
      return this.rubyFile(file);
    }
    if (/\.gemspec$/i.test(name)) return this.gemspec(file);
    if (name === "Gemfile" || this.gemfiles.has(file)) return this.gemfile(file, dir);
    if (name === "project.yml" || this.specs.has(file)) return this.xcodeGen(file, dir);
    if (name === "package.json") return this.packageJson(file, dir);
    if (name === "pnpm-workspace.yaml" && this.expo) return this.pnpmWorkspace(file, dir);
    if (/^(?:ts|js)config[^/]*\.json$/.test(name) && this.expo && this.isWhole(dir)) return this.tsconfig(file);
    if (TOOL_CONFIG.test(name) || this.lintConfigs.has(file)) return this.toolConfig(file, dir);
    if (C_SOURCE.test(name)) return this.cSource(file);
    if (/\.swift$/.test(name)) return this.swiftSource(file);
    if (this.expo && (JS_SOURCE.test(name) || /^app(?:\.\w+)?\.json$/.test(name))) {
      // The app's config and its plugins run on the build machine; the rest is only bundled.
      if (JS_CONFIG.test(name) || name.endsWith(".json")) return this.strictScript(file);
      return void await this.javaScript(file, await this.text(file));
    }
  }

  // --- Xcode -----------------------------------------------------------------

  private async xcodeProject(file: string, bundle: string): Promise<void> {
    const home = dirOf(bundle);
    // Headers, resources and scripts sit beside a project without being listed in it.
    this.selectFolder(home);
    const bad = (what: string): never => { throw new ScopeUnclear("unreadable_project", `${file} ${what}`); };
    const top = parseOpenStepPlist(await this.text(file));
    const objects = isDict(top) && isDict(top.objects) ? top.objects : bad("has no objects");
    const object = (id: Plist | undefined): PlistDict | null => {
      const found = typeof id === "string" ? objects[id] : undefined;
      return isDict(found) ? found : null;
    };
    const main = object((top as PlistDict).rootObject) ?? bad("names no project");
    if (textOf(main.projectRoot)) bad("uses a project root");
    const srcroot = this.locate(join(home, textOf(main.projectDirPath)));
    const project: XcodeProject = { srcroot, file, settings: [], scripts: [], paths: [] };

    const seen = new Set<string>();
    const walk = (id: Plist | undefined, base: string | null): void => {
      const item = object(id);
      if (!item || typeof id !== "string" || seen.has(id)) return;
      seen.add(id);
      const named = textOf(item.path);
      const tree = textOf(item.sourceTree) || "<group>";
      let at: string | null;
      if (tree === "<group>") at = base;
      else if (tree === "SOURCE_ROOT") at = srcroot;
      else if (tree === "<absolute>" || OUTSIDE_VAR.test(tree)) at = null;
      else throw new ScopeUnclear("unknown_variable", `${file} places files by ${tree}`);
      if (named.startsWith("/")) at = null;
      const place = at === null ? null : named ? join(at, named) : at;
      // Its own path can carry a variable (`$(SRCROOT)/x`), read with the settings.
      if (/\$[({]/.test(named)) project.paths.push(named);
      else if (place !== null && named && item.isa !== "PBXGroup" && item.isa !== "PBXVariantGroup") this.include(place);
      for (const child of listOf(item.children)) walk(child, place);
    };
    walk(main.mainGroup, srcroot);
    walk(main.productRefGroup, null);

    for (const [id, item] of Object.entries(objects)) {
      if (!isDict(item)) continue;
      switch (item.isa) {
        case "PBXFileReference":
        case "PBXVariantGroup":
        case "XCVersionGroup":
        case "PBXFileSystemSynchronizedRootGroup":
          // In no group: placed from the project's folder.
          walk(id, srcroot);
          break;
        case "PBXShellScriptBuildPhase":
          this.addScript(project, textOf(item.shellScript), textOf(item.shellPath), `the build phase "${textOf(item.name) || "Run Script"}" of ${file}`);
          project.paths.push(...strings(item.inputPaths), ...strings(item.outputPaths), ...strings(item.inputFileListPaths), ...strings(item.outputFileListPaths));
          break;
        case "PBXBuildRule":
          if (textOf(item.script)) project.scripts.push({ text: textOf(item.script), what: `a build rule of ${file}` });
          project.paths.push(...strings(item.inputFiles), ...strings(item.outputFiles));
          break;
        case "PBXLegacyTarget":
          throw new ScopeUnclear("wide_tool", `${file} builds a target with another tool`);
        case "XCBuildConfiguration":
          for (const [key, value] of Object.entries(isDict(item.buildSettings) ? item.buildSettings : {})) {
            for (const one of Array.isArray(value) ? value : [value]) if (typeof one === "string") project.settings.push([key, one]);
          }
          break;
        case "XCLocalSwiftPackageReference":
          this.include(join(srcroot, textOf(item.relativePath)));
          break;
        case "XCRemoteSwiftPackageReference": {
          const url = textOf(item.repositoryURL);
          if (/^\.{1,2}\//.test(url)) this.include(join(srcroot, url));
          break;
        }
        default:
          if (!/^(?:PBX(?:AggregateTarget|BuildFile|ContainerItemProxy|CopyFilesBuildPhase|FileSystemSynchronized\w*ExceptionSet|FrameworksBuildPhase|Group|HeadersBuildPhase|NativeTarget|Project|ReferenceProxy|ResourcesBuildPhase|RezBuildPhase|SourcesBuildPhase|TargetDependency)|XC(?:ConfigurationList|SwiftPackageProductDependency))$/.test(textOf(item.isa))) {
            bad(`has a part not known here (${textOf(item.isa) || "unnamed"})`);
          }
      }
    }
    this.addProject(project);
  }

  /** A script Xcode runs: shell text is followed; in another language it must not go up the tree. */
  private addScript(project: Pick<XcodeProject, "scripts">, text: string, shell: string, what: string): void {
    const tool = path.posix.basename(shell.trim().split(/\s+/).at(-1) ?? "");
    if (!tool || SHELL_TOOL.test(tool)) project.scripts.push({ text, what });
    else if (text.trim()) {
      if (!LANGUAGE_TOOL.test(tool) || /SRCROOT|PROJECT_DIR|SOURCE_ROOT|PODS_ROOT/.test(text)) throw new ScopeUnclear("unknown_path", `${what} is code that finds files itself`);
      project.scripts.push({ text: `${tool} -e '${text.replace(/'/g, "'\\''")}'`, what });
    }
  }

  private addProject(project: XcodeProject): void {
    this.projects.set(project.file, project);
    this.define(project.settings);
  }

  private define(settings: ReadonlyArray<[string, string]>): void {
    for (const [name, value] of settings) {
      const key = name.replace(/\[.*$/, "");
      const values = this.definitions.get(key) ?? new Set<string>();
      this.definitions.set(key, values);
      values.add(value);
    }
  }

  private async workspace(file: string, bundle: string): Promise<void> {
    const home = dirOf(bundle);
    const folders = [home];
    for (const tag of xmlTags(await this.text(file))) {
      if (tag.name !== "Group" && tag.name !== "FileRef") continue;
      if (tag.open) {
        const location = tag.attributes.get("location") ?? "";
        const [, kind = "", rest = ""] = /^(\w+):(.*)$/s.exec(location) ?? [];
        let place: string | null = null;
        if (kind === "group") place = rest ? join(folders.at(-1)!, rest) : folders.at(-1)!;
        else if (kind === "container") place = rest ? join(home, rest) : home;
        else if (kind !== "self" && kind !== "absolute" && kind !== "developer") throw new ScopeUnclear("unreadable_workspace", `${file} has a location not known here`);
        if (tag.name === "FileRef" && place !== null && rest) this.include(place);
        if (tag.name === "Group" && !tag.close) folders.push(place ?? folders.at(-1)!);
      } else if (tag.name === "Group" && folders.length > 1) folders.pop();
    }
  }

  /** A scheme's scripts, and the projects, test plans and StoreKit files it names. */
  private async scheme(file: string): Promise<void> {
    const bundle = /^(.*?\.(?:xcodeproj|xcworkspace))\//i.exec(file)?.[1];
    const home = bundle ? dirOf(bundle) : dirOf(file);
    const bases = [home, ...(bundle ? [bundle] : []), dirOf(file)];
    const values: string[] = [];
    const scripts: XcodeProject["scripts"] = [];
    const text = await this.text(file);
    if (/\.xctestplan$/i.test(file)) values.push(...stringLeaves(JSON.parse(text)));
    else {
      for (const tag of xmlTags(text)) {
        for (const [name, value] of tag.attributes) {
          if (name === "scriptText") this.addScript({ scripts }, value, tag.attributes.get("shellToInvoke") ?? "", `a script of ${file}`);
          else values.push(value);
        }
      }
    }
    const paths: string[] = [];
    for (const value of values) {
      const plain = value.replace(/^(?:container|group):/, "");
      if (/\$[({]/.test(plain) && plain.includes("/")) paths.push(plain);
      else if (!plain.startsWith("/") && (climbs(plain) || plain !== value)) this.includeFromAny(bases, plain);
    }
    const builds = values.map((value) => /^container:(.+\.xcodeproj)$/i.exec(value)?.[1]).filter((one): one is string => Boolean(one)).map((one) => path.posix.normalize(join(home, one)));
    if (scripts.length || paths.length) this.addProject({ srcroot: home, file, settings: [], scripts, paths, builds: [...new Set(builds)] });
  }

  private async xcconfig(file: string, dir: string): Promise<void> {
    const settings: Array<[string, string]> = [];
    const text = (await this.text(file)).replace(/\\\r?\n/g, " ");
    for (const raw of text.split(/\r?\n/)) {
      const included = /^\s*#include\??\s+"([^"]+)"/.exec(raw);
      if (included) {
        if (!/^[/<]/.test(included[1]!)) this.include(join(dir, included[1]!));
        continue;
      }
      // `//` starts a comment anywhere, in a URL too.
      const setting = /^\s*([A-Za-z_]\w*(?:\[[^\]]*\])*)\s*=\s*(.*?)\s*;?\s*$/.exec(raw.replace(/\/\/.*$/, ""));
      if (setting) settings.push([setting[1]!, setting[2]!]);
    }
    this.sharedSettings.set(file, settings);
    this.define(settings);
  }

  private envOf(srcroot: string, file: string): Env {
    const podfile = [srcroot, ...this.foldersAbove(srcroot)].find((dir) => this.filesAt(join(dir, "Podfile")).length) ?? srcroot;
    const folders = new Map([...PROJECT_FOLDER_VARS].map((name) => [name, srcroot]));
    folders.set("PODS_ROOT", join(podfile, "Pods"));
    folders.set("PODS_PODFILE_DIR_PATH", podfile);
    const bundle = /^.*\.xcodeproj(?=\/)/i.exec(file)?.[0];
    if (bundle) folders.set("PROJECT_FILE_PATH", bundle);
    return { srcroot, folders };
  }

  /** Every project's settings, file lists and scripts, with all the settings known so far. */
  private async followProjects(): Promise<void> {
    const shared = [...this.sharedSettings.values()].flat();
    const srcroots = new Set<string>();
    for (const project of [...this.projects.values()]) {
      const env = this.envOf(project.srcroot, project.file);
      for (const [name, value] of project.settings) this.setting(name, value, env, project.file);
      // A workspace's scheme runs its scripts with the settings of a project it builds, which can be in another folder.
      const envs = project.builds?.length
        ? project.builds.map((bundle) => this.envOf(this.projects.get(this.filesAt(`${bundle}/project.pbxproj`)[0] ?? "")?.srcroot ?? dirOf(bundle), `${bundle}/project.pbxproj`))
        : [env];
      for (const one of envs) {
        for (const line of project.paths) this.refer(this.expandSetting(line, one), [env.srcroot, one.srcroot], project.file, true);
        for (const script of project.scripts) await this.shell(script.text, this.scriptScope(one, script.what, env.srcroot));
      }
      if (srcroots.has(project.srcroot)) continue;
      srcroots.add(project.srcroot);
      for (const [name, value] of shared) this.setting(name, value, env, "an .xcconfig");
      for (const list of [...this.fileLists]) {
        for (const raw of (await this.text(list)).split(/\r?\n/)) {
          const line = raw.trim();
          if (line && !line.startsWith("#")) this.refer(this.expandSetting(line, env), [env.srcroot], list, true);
        }
      }
    }
  }

  private setting(name: string, value: string, env: Env, what: string): void {
    const key = name.replace(/\[.*$/, "");
    if (NOT_A_SOURCE_SETTING.test(key)) return;
    const isPath = PATH_SETTING.test(key);
    const headers = /(?:HEADER|INCLUDE)\w*_(?:PATHS|DIRS)$/.test(key);
    for (const piece of new Set([value, ...splitArguments(value)])) {
      if (!isPath && !climbs(piece) && !/\$[({](?:SRCROOT|PROJECT_DIR|SOURCE_ROOT)\b/.test(piece)) continue;
      const values = this.expandSetting(piece, env).flatMap((one) => [one, ...splitArguments(one)]);
      for (const one of headers ? values : []) {
        if (one.includes(UNKNOWN) || one.includes(OUTSIDE) || /^[/"-]/.test(one)) continue;
        const folder = one.replace(/\/\*\*$/, "");
        this.headerFolders.add(folder.startsWith(REPO) ? folder.slice(REPO.length).replace(/^\/+/, "") : join(env.srcroot, folder));
      }
      this.refer(values, [env.srcroot], `${key} in ${what}`, isPath);
    }
  }

  /** A setting's text with its `$(NAME)`s replaced by every value they are known to have. */
  private expandSetting(text: string, env: Env, depth = 0): string[] {
    if (depth > 12) return [UNKNOWN];
    const found = /\$(?:\(([^()$]*)\)|\{([^{}$]*)\}|([A-Za-z_]\w*))/.exec(text);
    if (!found) return [/\$[({]/.test(text) ? `${UNKNOWN}/${text.replace(/\$/g, "")}` : text];
    const [name = "", ...ops] = (found[1] ?? found[2] ?? found[3] ?? "").split(":");
    let values = this.variable(name, env, depth);
    if (ops.length && !ops.every((op) => /^(?:quote|standardizepath)$/.test(op))) {
      values = values.map((value) => (value === NAME || !/[/.]/.test(value) ? NAME : UNKNOWN));
    }
    const before = text.slice(0, found.index);
    const after = text.slice(found.index + found[0].length);
    return this.few(values.flatMap((value) => this.expandSetting(`${before}${value}${after}`, env, depth)));
  }

  private variable(name: string, env: Env, depth: number): string[] {
    if (name === "inherited" || !name) return [""];
    const folder = env.folders.get(name);
    if (folder !== undefined) return [`${REPO}/${folder}`];
    const usual = NAME_VAR.test(name) ? NAME : OUTSIDE_VAR.test(name) ? OUTSIDE : null;
    // The project can give one of Xcode's names a path of its own: that counts too.
    const defined = [...(this.definitions.get(name) ?? [])].filter((value) => !usual || /[/$]/.test(value));
    if (usual && (!defined.length || depth > 12)) return [usual];
    if (!defined.length || depth > 12) return [UNKNOWN];
    // A setting that adds to itself: its other values stand for that part.
    const self = new RegExp(`\\$(?:\\(${name}(?::\\w+)*\\)|\\{${name}\\})`, "g");
    return this.few([...(usual ? [usual] : []), ...defined.flatMap((value) => this.expandSetting(value.replace(self, ""), env, depth + 1))]);
  }

  private few(values: string[]): string[] {
    const set = [...new Set(values)];
    if (set.length > MAX_VALUES) throw new ScopeUnclear("too_many_values", "a build setting has too many values to follow");
    return set;
  }

  /**
   * Keeps every file or folder of the project that expanded text names.
   * `strict`: the text is a path for certain, so an unknown value is too.
   */
  private refer(values: readonly string[], bases: Iterable<string>, what: string, strict = false): string[] {
    const files: string[] = [];
    const from = [...bases];
    for (const value of new Set(values)) {
      const pieces = /\s/.test(value)
        ? [...((value.startsWith(REPO) || climbs(value)) && !value.includes(UNKNOWN) ? [value] : []), ...(strict && !/["'\s]-|^-/.test(value) ? [value] : []), ...value.split(/\s+/)]
        : [value];
      for (const piece of new Set(pieces)) files.push(...this.referOne(piece, from, what, strict));
    }
    return files;
  }

  private referOne(value: string, bases: readonly string[], what: string, strict: boolean): string[] {
    if (value.startsWith("-Wl,") || value.startsWith("-Wp,")) return value.split(",").slice(1).flatMap((part) => this.referOne(part, bases, what, strict));
    // `-I../x`, `--config=../x`, `NAME=../x`: the path in them.
    const text = value.replace(/^["']+|["']+$/g, "").replace(/^(?:-+[A-Za-z][\w-]*|[A-Za-z_]\w*)=/, "").replace(/^-(?:isystem|iquote|idirafter|iframework|I|L|F|B)(?=.)/, "");
    if (!text || /^[a-z][\w+.-]*:\/\//i.test(text) || /^@(?:executable_path|loader_path|rpath)/.test(text)) return [];
    if (strict && text.startsWith("@")) throw new ScopeUnclear("unknown_path", `${what} reads its flags from a file`);
    if (text.includes(UNKNOWN) && (/[\\/]/.test(text) || (strict && !text.startsWith("-")))) {
      throw new ScopeUnclear("unknown_variable", `${what} uses a path with a value not known here (${readable(text)})`);
    }
    if (text.includes(REPO)) {
      // Alone, or in a list (`a:b`) or a small program's text.
      return text.split(REPO).slice(1).flatMap((part) => {
        const whole = part.replace(/[:;,)"'\]]+$/, "");
        return [...new Set([whole, whole.split(/[:;,"'`<>]/)[0]!])].flatMap((one) => this.includePattern(one.replace(/^\/+/, "")));
      });
    }
    if (text.includes(OUTSIDE)) {
      // Swift packages' checkouts sit beside the build products; anything else up from there could be the project.
      if (climbs(text) && !/\/(?:SourcePackages|checkouts)\//.test(text)) throw new ScopeUnclear("unknown_path", `${what} goes up from a build folder (${readable(text)})`);
      return [];
    }
    if (climbs(text) && /[,;:|=]/.test(text)) return [text, ...text.split(/[,;:|=]/)].filter((part) => part && part !== text).flatMap((part) => this.referOne(part, bases, what, strict)).concat(bases.flatMap((base) => this.includePattern(join(base, text))));
    if (text.startsWith("/") || text.startsWith("~") || text.includes(UNKNOWN)) return [];
    // `*.json`: in the folder it runs in.
    if (/[*?{[]/.test(text.split("/")[0]!) || text.startsWith(NAME)) {
      if (climbs(text)) throw new ScopeUnclear("unknown_path", `${what} uses ${readable(text)}`);
      const files = bases.flatMap((base) => this.matching(base, text));
      return text === "*" || (text.startsWith(NAME) && !/[./]/.test(text)) ? [] : files;
    }
    return bases.flatMap((base) => this.includePattern(join(base, text)));
  }

  // --- Scripts -------------------------------------------------------------

  private scriptScope(env: Env, what: string, start = env.srcroot): ShellScope {
    return { env, cwds: new Set([env.srcroot, start]), vars: new Map(), assigned: new Set(), self: OUTSIDE, js: null, functions: new Set(), depth: 0, what };
  }

  /** Follows a script: the files it names, the folders it enters and the scripts it runs. */
  private async shell(text: string, scope: ShellScope): Promise<void> {
    if (scope.depth > 24) throw new ScopeUnclear("too_deep", `${scope.what} runs too many scripts in a row`);
    const words = shellWords(text);
    scope.functions = new Set([...scope.functions, ...[...text.matchAll(/(?:^|[\n;&|{(])\s*(?:function\s+)?([A-Za-z_]\w*)\s*\(\s*\)/g), ...text.matchAll(/\bfunction\s+([A-Za-z_]\w*)/g)].map((match) => match[1]!)]);
    const commands: ShellWord[][] = [];
    for (const word of words) {
      const last = commands.at(-1);
      if (last?.[0]?.command === word.command) last.push(word);
      else commands.push([word]);
    }
    // First every value a variable may have and every folder it may be in, then what is used.
    for (const words_ of commands) for (const { name } of assignmentsOf(words_)) scope.assigned.add(name);
    const start = [...scope.cwds];
    const loops = words.some((word) => word.first && /^(?:for|while|until)$/.test(plainText(word)));
    for (let round = 0; round < 12; round += 1) {
      const before = shellProgress(scope);
      // In order, from where it starts: `cd ..` once goes up once.
      scope.cwds.clear();
      for (const dir of start) scope.cwds.add(dir);
      for (const command of commands) this.shellState(command, scope, loops);
      if (shellProgress(scope) === before) break;
      if (round === 11) throw new ScopeUnclear("too_deep", `${scope.what} changes its variables too often to follow`);
    }
    for (const command of commands) await this.shellCommand(command, scope);
  }

  /** What a command does to the variables and the folder. */
  private shellState(command: readonly ShellWord[], scope: ShellScope, loops: boolean): void {
    for (const { name, values } of assignmentsOf(command)) {
      const known = scope.vars.get(name) ?? new Set<string>();
      scope.vars.set(name, known);
      for (const parts of values) for (const value of parts === null ? [UNKNOWN] : this.shellValue(withoutSelf(name, parts), scope)) known.add(value);
      if (known.size > MAX_VALUES) throw new ScopeUnclear("too_many_values", `${scope.what} gives $${name} too many values`);
    }
    const { name, args } = this.commandOf(command, scope);
    if (name !== "cd" && name !== "pushd") return;
    const to = args.find((word) => !/^(?:-[A-Za-z]*|--)$/.test(plainText(word)));
    if (!to || plainText(to) === "-") return;
    for (const value of this.shellValue(to.parts, scope)) {
      if (loops && climbs(value) && !value.startsWith(REPO)) throw new ScopeUnclear("unknown_path", `${scope.what} goes up the tree in a loop`);
      for (const dir of this.foldersOf(value, scope)) scope.cwds.add(dir);
      if (scope.cwds.size > MAX_FOLDERS) throw new ScopeUnclear("too_many_values", `${scope.what} may be in too many folders`);
    }
  }

  /** The project folders a value names, entered from each folder the script may be in. */
  private foldersOf(value: string, scope: ShellScope): string[] {
    if (value.includes(UNKNOWN) || value.includes(NAME)) throw new ScopeUnclear("unknown_variable", `${scope.what} enters a folder not known here`);
    if (value.startsWith(REPO)) return [this.locate(value.slice(REPO.length))];
    if (value.startsWith("/") || value.startsWith("~")) return [];
    if (value.includes(OUTSIDE)) {
      if (climbs(value)) throw new ScopeUnclear("unknown_path", `${scope.what} goes up from a build folder`);
      return [];
    }
    return [...scope.cwds].map((dir) => this.locate(join(dir, value)));
  }

  /** The command's name and arguments, past what comes before it (`FOO=1`, `if`, `xcrun`, `env`). */
  private commandOf(command: readonly ShellWord[], scope: ShellScope): { name: string; values: string[]; variable: string | null; args: ShellWord[] } {
    let at = command.findIndex((word) => word.first && word.heredoc === null && !isAssignment(word) && !/^(?:if|then|else|elif|while|until|do|!|\{|\}|time|exec|command|builtin|nohup)$/.test(plainText(word)));
    if (at < 0) return { name: "", values: [], variable: null, args: [] };
    for (;;) {
      const word = command[at]!;
      const values = this.shellValue(word.parts, scope);
      const name = path.posix.basename(values[0] ?? "");
      const args = command.slice(at + 1).filter((arg) => arg.heredoc === null);
      if (/^(?:xcrun|env|nice|arch|sudo|caffeinate|cross-env)$/.test(name)) {
        const next = command.findIndex((arg, index) => index > at && arg.heredoc === null && !isAssignment(arg) && !/^-/.test(plainText(arg)) && !(name === "xcrun" && /^-+sdk$/.test(plainText(command[index - 1]!))));
        if (next > 0) { at = next; continue; }
      }
      const only = word.parts.length === 1 && word.parts[0]!.kind === "var" ? word.parts[0]!.name : null;
      return { name, values, variable: only, args };
    }
  }

  private async shellCommand(command: readonly ShellWord[], scope: ShellScope): Promise<void> {
    for (const word of command) for (const nested of nestedCommands(word.parts)) await this.nestedShell(nested, scope);
    const heredocs = command.filter((word) => word.heredoc !== null);
    const { name, values, variable, args } = this.commandOf(command, scope);
    const what = scope.what;
    // A value handed on through the environment can be read by whatever runs next.
    const exported = /^(?:export|declare|typeset)$/.test(name) || (name !== "" && command.some((word) => word.first && isAssignment(word)));
    for (const { name: assigned, values: given } of assignmentsOf(command)) {
      if (!exported) continue;
      for (const parts of given) {
        const values_ = parts ? this.shellValue(parts, scope) : [];
        this.refer(values_, scope.cwds, `${what} ($${assigned})`);
        for (const value of values_) if (RUNNABLE_FILE.test(value)) this.handed.add(path.posix.basename(value));
      }
    }
    if (/^(?:export|declare|typeset|readonly)$/.test(name)) {
      for (const word of args) for (const value of scope.vars.get(plainText(word)) ?? []) this.refer([value], scope.cwds, what);
    }
    this.noteMade(command, name, args, scope);
    if (/^(?:NODE_PATH|RUBYLIB|PERL5LIB)$/.test(assignmentsOf(command)[0]?.name ?? "")) throw new ScopeUnclear("unknown_path", `${what} says where code is loaded from`);
    if (!name && !values.length) return;
    if (values.some((value) => value === UNKNOWN) && !(variable && PROGRAM_VAR.test(variable))) {
      throw new ScopeUnclear("unknown_command", `${what} runs a command not known here`);
    }
    if (/^(?:for|select|case)$/.test(name)) {
      for (const word of args) this.refer(this.shellValue(word.parts, scope), scope.cwds, what);
      return;
    }
    if (name === "cd" || name === "pushd") {
      for (const dir of scope.cwds) if (dir !== scope.env.srcroot && this.isFolder(dir)) this.selectFolder(dir);
      return;
    }
    if (scope.js !== null && await this.installCommand(name, args, scope)) return;
    if (WIDE_TOOL.test(name)) throw new ScopeUnclear("wide_tool", `${what} runs ${name}`);
    if (name === "git" && args.some((word) => /^(?:--show-toplevel|--show-cdup|--show-superproject-working-tree|--git-dir|--git-common-dir|ls-files|ls-tree|grep|archive|submodule|lfs|show|diff)$/.test(plainText(word)))) {
      throw new ScopeUnclear("wide_tool", `${what} asks git for files or folders`);
    }
    if (name === "find" && args.some((word) => /^-(?:exec|execdir|ok)$/.test(plainText(word)))) throw new ScopeUnclear("wide_tool", `${what} runs a command on each file it finds`);
    if (name === "echo" || name === "printf") return this.printed(args, command[0]!.output, scope);
    if (name === "swift" && /^(?:run|test|package)$/.test(plainText(args[0]))) throw new ScopeUnclear("wide_tool", `${what} runs a Swift package's own program`);

    // A tool in a folder of the project that the script put on its `PATH`.
    if (scope.vars.has("PATH") && !values.some((value) => value.includes("/"))) {
      for (const dir of new Set([...(scope.vars.get("PATH") ?? [])].flatMap((value) => value.split(":")))) {
        const own = dir.startsWith(REPO);
        if (!own && (!dir || /^[/~]/.test(dir) || dir.includes(OUTSIDE))) continue;
        const files = own ? this.include(`${dir.slice(REPO.length).replace(/^\/+/, "")}/${name}`) : this.refer([`${dir}/${name}`], scope.cwds, what, true);
        // Most commands aren't in the folder: only one that is, or that the build may put there, is a script of the project.
        if (files.length || this.rewrites || this.made.has(name)) this.checkRun([`${dir}/${name}`], files, what);
        await this.runFiles(files, scope);
      }
    }
    // A script of the project, run by its own path.
    for (const value of values) {
      if (!value.includes(REPO) && !climbs(value) && (!value.includes("/") || value.startsWith("/"))) continue;
      const files = this.refer([value], scope.cwds, what);
      this.checkRun([value], files, what);
      await this.runFiles(files, scope);
    }

    const sourced = name === "source" || name === ".";
    const shellTool = SHELL_TOOL.test(name);
    const languageTool = LANGUAGE_TOOL.test(name) || (variable !== null && !shellTool && PROGRAM_VAR.test(variable));
    if (heredocs.length) {
      for (const word of heredocs) {
        if (shellTool) await this.shell(word.heredoc!, { ...scope, depth: scope.depth + 1 });
        else for (const text of this.shellValue(word.parts, scope)) {
          if (languageTool) await this.code(text, "", scope, `code in ${what}`);
          else if (climbs(text.replace(/[\s"'=]+/g, "/"))) throw new ScopeUnclear("unknown_path", `${what} writes out code or paths that go up the tree`);
        }
      }
    }
    let ran = false;
    for (let at = 0; at < args.length; at += 1) {
      const word = args[at]!;
      const given = this.shellValue(word.parts, scope);
      const option = plainText(word);
      if (shellTool && /^-[a-z]*c$/.test(option) && args[at + 1]) {
        for (const text of this.shellValue(args[at + 1]!.parts, scope)) {
          if (text.includes(UNKNOWN) && /[/]/.test(text)) throw new ScopeUnclear("unknown_variable", `${what} runs text not known here`);
          await this.shell(text, { ...scope, depth: scope.depth + 1 });
        }
        return;
      }
      if (languageTool && /^(?:-[a-z]*[cep]|--eval|--print)$/.test(option) && args[at + 1]) {
        for (const code of this.shellValue(args[at + 1]!.parts, scope)) await this.code(withoutNodeResolve(code), "", scope, `inline code in ${what}`);
        at += 1;
        ran = true;
        continue;
      }
      if (languageTool && ran) for (const value of given) if (RUNNABLE_FILE.test(value)) this.made.add(path.posix.basename(value));
      if (languageTool && option === "-m" && args[at + 1]) {
        const names = this.shellValue(args[at + 1]!.parts, scope);
        if (names.some((one) => one.includes(UNKNOWN))) throw new ScopeUnclear("unknown_command", `${what} runs a module not known here`);
        await this.modules(names, scope.cwds, scope);
        at += 1;
        ran = true;
        continue;
      }
      // `s/a/b/`: an edit, not a path.
      const edits = /^(?:sed|awk|grep|egrep|fgrep|tr|cut)$/.test(name) && !option.startsWith("-") && !args.slice(0, at).some((one) => !plainText(one).startsWith("-"));
      if (!edits && !TEXT_TOOL.test(name) && !scope.functions.has(name) && given.some((value) => barePath(value) === UNKNOWN) && this.isWorkedOut(word.parts, scope)) {
        throw new ScopeUnclear("unknown_variable", `${what} gives ${name || "a command"} a value only known when it runs`);
      }
      if ((name === "sed" || name === "perl") && /^(?:[\d,]*[sy][/|#,]|\/)/.test(given[0] ?? "")) continue;
      // A small program (awk's, jq's) with a path inside its text.
      if (given.some((value) => climbs(value) && /["'`<>()$]/.test(value))) throw new ScopeUnclear("unknown_path", `${what} gives ${name || "a command"} text with a path in it`);
      const files = this.refer(given, scope.cwds, what, (sourced || ((shellTool || languageTool) && !ran)) && !option.startsWith("-"));
      if ((sourced || shellTool || languageTool) && !option.startsWith("-") && !ran) {
        ran = true;
        this.checkRun(given, files, what, sourced);
        await this.runFiles(files, sourced ? scope : { ...scope, vars: new Map(scope.vars) }, sourced);
      } else {
        const scripts = files.filter((file) => SCRIPT_FILE.test(file));
        if (scripts.length && !shellTool && !languageTool && !sourced && !FILE_TOOL.test(name) && !TEXT_TOOL.test(name)) this.checkRun(given, scripts, what);
        await this.runFiles(scripts, scope);
        // A tool's settings outside the app name files beside themselves.
        if (!/^(?:cat|cp|mv|rm|diff|cmp|plutil|jq|ditto|rsync)$/.test(name)) for (const file of files) if (TOOL_INPUT.test(file) && !this.isWhole(dirOf(file))) await this.toolInput(file);
      }
    }
    if ((shellTool || LANGUAGE_TOOL.test(name)) && !ran && !heredocs.length && args.every((word) => /^-(?!-?(?:v|V|version|help)$)/.test(plainText(word)))) {
      throw new ScopeUnclear("unknown_command", `${what} runs text another command gives it`);
    }
  }

  /** Notes the files a command makes: where its output goes, what it copies, what it downloads. */
  private noteMade(command: readonly ShellWord[], name: string, args: readonly ShellWord[], scope: ShellScope): void {
    // A program it makes runnable that isn't in the project is one the build wrote.
    if (name === "chmod") {
      for (const word of args.slice(1)) for (const value of this.shellValue(word.parts, scope)) if (!this.refer([value], scope.cwds, scope.what).length) this.made.add(path.posix.basename(value));
    }
    const copies = /^(?:cp|mv|ln|install|ditto|rsync|tee|touch|unzip|tar|patch)$/.test(name) || (/^(?:sed|perl)$/.test(name) && args.some((word) => /^-[a-z]*i/.test(plainText(word))));
    for (const word of command) {
      const at = args.indexOf(word);
      if (!word.written && !(at >= 0 && (copies || /^(?:-o|-O|--output)$/.test(plainText(args[at - 1]))))) continue;
      for (const value of this.shellValue(word.parts, scope)) {
        this.made.add(path.posix.basename(value));
        if (!copies || !value.includes("/")) continue;
        // A folder's files are copied with it.
        const place = value.startsWith(REPO) ? value.slice(REPO.length).replace(/^\/+/, "") : value;
        for (const base of value.startsWith(REPO) ? [""] : scope.cwds) {
          const dir = path.posix.normalize(join(base, place)).replace(/\/$/, "");
          if (!dir.startsWith("..") && dir !== "." && this.isFolder(dir)) for (const file of this.filesUnder(dir)) this.made.add(path.posix.basename(file));
        }
      }
    }
  }

  /** Refuses a script whose text isn't the one in the project: one the build makes or replaces, or one that isn't there. */
  private checkRun(values: readonly string[], files: readonly string[], what: string, sourced = false): void {
    if (values.some((value) => this.made.has(path.posix.basename(value)) || (this.writers.size > 0 && this.handed.has(path.posix.basename(value))))) throw new ScopeUnclear("unknown_command", `${what} runs a script the build makes`);
    if (this.rewrites && files.some((file) => !this.writers.has(file))) throw new ScopeUnclear("unknown_command", `${what} runs a script that other code may replace`);
    if (files.length) return;
    for (const value of values) {
      // An installed dependency's, or a tool's in the home folder (`~/.nvm/nvm.sh`).
      if (/(?:^|\/)(?:Pods|node_modules|SourcePackages|checkouts)\//.test(value) || value.startsWith(`${OUTSIDE}/.`) || value.startsWith("~")) continue;
      const elsewhere = value.includes(OUTSIDE) || value.startsWith("/");
      if (value.startsWith("/") && !/^\/(?:tmp|var|private)\//.test(value)) continue;
      // A settings file is often optional (`.xcode.env.local`).
      if (elsewhere || sourced ? this.interpreted && !/\.env(?:\.\w+)?$/.test(value) : true) {
        throw new ScopeUnclear("unknown_command", `${what} runs a script that isn't in the project`);
      }
    }
  }

  private noteCode(source: string, file: string | null): void {
    this.interpreted = true;
    const text = source.replace(/^\s*(?:#|\/\/).*$/gm, "").replace(/\b(?:stdout|stderr)\.write/g, "");
    if (!CODE_THAT_WRITES.test(text)) return;
    if (file) this.writers.add(file);
    const rest = text.replace(/(["'`])((?:(?!\1)[^\n\\])+)\1/g, (whole, _quote, value: string) => {
      const name = path.posix.basename(value);
      if (!/^[\w@-][\w@.-]*$/.test(name) || !RUNNABLE_FILE.test(name)) return whole;
      this.made.add(name);
      return " ";
    });
    if (RUNNABLE_NAME.test(rest)) this.rewrites = true;
  }

  /** What `echo` and `printf` say: only a message, unless it goes to a file or a command. Paths in it are kept either way. */
  private async printed(args: readonly ShellWord[], output: ShellWord["output"], scope: ShellScope): Promise<void> {
    for (const word of args) {
      for (const value of this.shellValue(word.parts, scope)) {
        for (const piece of new Set(value.split(/[\s"'`<>();|&]+/))) {
          if (!climbs(piece) && !piece.includes(REPO)) continue;
          // A `$NAME` still in it is filled in later, by whatever reads the text.
          if (piece.includes(UNKNOWN) || piece.includes("$") || piece === "..") {
            if (output) throw new ScopeUnclear("unknown_path", `${scope.what} writes out a path not known here`);
            continue;
          }
          await this.runFiles(this.refer([piece], scope.cwds, scope.what).filter((file) => SCRIPT_FILE.test(file)), scope);
        }
      }
    }
  }

  /**
   * Code the build runs that isn't shell: it must not go up the tree or load what it works out. The files and modules it
   * names, beside it (`dir`) or where it runs, are kept and followed.
   */
  private async code(text: string, dir: string, scope: ShellScope, what: string, file: string | null = null): Promise<void> {
    this.noteCode(text, file);
    if (CODE_THAT_CLIMBS.test(text)) throw new ScopeUnclear("unknown_path", `${what} goes up the tree or starts other programs`);
    if (CODE_THAT_LOADS.test(text) || text === UNKNOWN) throw new ScopeUnclear("unknown_path", `${what} loads code it works out`);
    if (text.includes(`${UNKNOWN}/`)) throw new ScopeUnclear("unknown_variable", `${what} uses a path not known here`);
    if (/\brequire\s*(?:\.resolve)?\s*\(\s*["'`]?[@\w]/.test(text)) this.needsNodePackages(what);
    const bases = [...new Set([...(dir ? [dir] : []), ...scope.cwds])];
    const files: string[] = [];
    for (const [, , value = ""] of text.matchAll(/(["'`])((?:(?!\1)[^\n\\])+)\1/g)) {
      if (value.startsWith(REPO)) files.push(...this.includePattern(value.slice(REPO.length).replace(/^\/+/, "")));
      else if (!/^[/~-]/.test(value)) {
        for (const base of bases) {
          if (/[*?{[]/.test(value)) files.push(...this.matching(base, value));
          else for (const end of ["", ".rb", ".py", ".js"]) files.push(...this.filesAt(path.posix.normalize(join(base, value + end))));
          if (this.isFolder(join(base, value)) && !this.isWhole(join(base, value))) this.selectFolder(path.posix.normalize(join(base, value)));
        }
      }
    }
    for (const file of files) this.select(file);
    await this.runFiles(files.filter((file) => /\.(?:py|rb|pl|pm|[cm]?js|ts|swift)$/i.test(file)), scope);
    const modules: string[] = [];
    for (const [, from, names = "", plain = ""] of text.matchAll(/^[ \t;]*(?:from[ \t]+([\w.]+)[ \t]+import[ \t]+\(?([\w \t,\n*]+)|import[ \t]+([\w. \t,]+))/gm)) {
      if (from?.startsWith("..")) throw new ScopeUnclear("unknown_path", `${what} imports from the folder above`);
      const base = from?.replace(/^\./, "") ?? "";
      if (from) modules.push(base, ...names.split(/[\s,]+/).filter(Boolean).map((one) => (base ? `${base}.${one}` : one)));
      else modules.push(...plain.split(",").map((one) => one.trim().split(/\s/)[0]!));
    }
    await this.modules(modules.filter(Boolean), bases, scope);
  }

  /** Python's modules that are files of the project: `a.b` is `a/b.py` or `a/b/__init__.py`, and loads `a` first. */
  private async modules(names: readonly string[], bases: Iterable<string>, scope: ShellScope): Promise<void> {
    const files: string[] = [];
    const given = scope.assigned.has("PYTHONPATH") || scope.vars.has("PYTHONPATH") ? [...(scope.vars.get("PYTHONPATH") ?? [])].flatMap((value) => value.split(":")) : [];
    if (given.some((dir) => dir.includes(UNKNOWN))) throw new ScopeUnclear("unknown_variable", `${scope.what} loads modules from a folder not known here`);
    const added = given.filter((dir) => dir && !/^[/~]/.test(dir) && !dir.includes(OUTSIDE)).flatMap((dir) => (dir.startsWith(REPO) ? [dir.slice(REPO.length).replace(/^\/+/, "")] : [...scope.cwds].map((cwd) => join(cwd, dir))));
    for (const base of new Set([...bases, ...added.map((dir) => this.locate(dir))])) {
      for (const name of new Set(names)) {
        const steps = name.split(".");
        for (let count = 1; count <= steps.length; count += 1) {
          const place = join(base, steps.slice(0, count).join("/"));
          for (const end of [".py", "/__init__.py", "/__main__.py"]) files.push(...this.filesAt(place + end));
        }
      }
    }
    for (const file of files) this.select(file);
    await this.runFiles(files, scope);
  }

  /** Whether an unknown value in a word was made by the script (read from a file, printed by a command), not just an unset variable. */
  private isWorkedOut(parts: readonly ShellPart[], scope: ShellScope): boolean {
    return parts.some((part) => {
      if (part.kind === "command") return true;
      if (part.kind !== "var") return false;
      return /^[\d@*]$/.test(part.name) || PATH_VAR.test(part.name) || (scope.vars.get(part.name)?.has(UNKNOWN) ?? false);
    });
  }

  private async toolInput(file: string): Promise<void> {
    this.namesBeside(await this.text(file), dirOf(file));
  }

  /** Keeps whatever text names in the folder it is read from. */
  private namesBeside(text: string, dir: string): void {
    for (const token of new Set(text.split(/[\s"'`,[\]{}()=:;|]+/))) {
      if (!token || /^[/~$<>-]/.test(token)) continue;
      if (climbs(token) || token === "." || /[*?]/.test(token) || this.filesAt(join(dir, token)).length || this.isFolder(join(dir, token))) this.includePattern(join(dir, token));
    }
  }

  /** `$(…)`: followed like the script around it, except the idioms that only work out a folder's name. */
  private async nestedShell(text: string, scope: ShellScope): Promise<void> {
    const words = shellWords(text);
    if (isFolderIdiom(words)) {
      for (const word of words) for (const nested of nestedCommands(word.parts)) await this.nestedShell(nested, scope);
      return;
    }
    await this.shell(text, { ...scope, vars: new Map([...scope.vars].map(([name, values]) => [name, new Set(values)])), cwds: new Set(scope.cwds), assigned: new Set(scope.assigned), depth: scope.depth + 1 });
  }

  /** The text a word can stand for, with marks where it isn't known. */
  private shellValue(parts: readonly ShellPart[], scope: ShellScope): string[] {
    let values = [""];
    for (const part of parts) {
      const next = part.kind === "text" ? [part.text]
        : part.kind === "command" ? this.commandValue(part.text, scope)
        : this.shellVariable(part.name, part.op, scope);
      values = this.few(values.flatMap((value) => next.map((one) => value + one)));
    }
    if (parts[0]?.kind === "text" && /^~(?:\/|$)/.test(parts[0].text)) return values.map((value) => OUTSIDE + value.slice(1));
    return values;
  }

  private shellVariable(name: string, op: string, scope: ShellScope): string[] {
    const cwds = (): string[] => [...scope.cwds].map((dir) => `${REPO}/${dir}`);
    let values: string[];
    if (name.startsWith("#") || /^[?$!-]$/.test(name)) values = ["0"];
    else if (name === "0" || name === "BASH_SOURCE") values = [scope.self];
    else if (name === "PWD" || name === "OLDPWD") values = cwds();
    else if (scope.assigned.has(name)) {
      const set = [...(scope.vars.get(name) ?? [])];
      const outer = scope.env.folders.has(name) || this.definitions.has(name) || NAME_VAR.test(name) || OUTSIDE_VAR.test(name) ? this.variable(name, scope.env, 0) : [];
      values = [...set, ...outer];
    } else if (scope.vars.has(name)) values = [...scope.vars.get(name)!];
    else values = this.variable(name, scope.env, 0);
    const rest = op.replace(/^\[[@*\d]*\]/, "");
    if (!rest) return this.few(values);
    const fallback = /^:?([-=+?])([\s\S]*)$/.exec(rest);
    if (fallback) {
      if (fallback[1] === "?") return values;
      const other = this.shellValue(shellWords(`"${fallback[2]!.replace(/"/g, "")}"`)[0]?.parts ?? [], scope);
      return this.few([...(fallback[1] === "+" ? [""] : values), ...other]);
    }
    if (/^(?:%\/\*|:h|:[aA]:h)$/.test(rest)) return this.few(values.map((value) => folderName(value)));
    return this.few(values.map((value) => (value.startsWith(OUTSIDE) ? OUTSIDE : value === NAME || /^\d+$/.test(value) ? NAME : UNKNOWN)));
  }

  /** What `$(…)` prints, for the few commands whose answer is a path worked out from their arguments. */
  private commandValue(text: string, scope: ShellScope): string[] {
    const words = shellWords(text).filter((word) => word.heredoc === null);
    const commands = new Map<number, ShellWord[]>();
    for (const word of words) commands.set(word.command, [...(commands.get(word.command) ?? []), word]);
    const list = [...commands.values()];
    const name = path.posix.basename(plainText(words[0]));
    const given = (command: readonly ShellWord[]): string[] => {
      const word = command.slice(1).find((one) => !/^-/.test(plainText(one)) || !plainText(one));
      return word ? this.shellValue(word.parts, scope) : [];
    };
    if (isFolderIdiom(words)) {
      if (name === "dirname") return given(list[0]!).map((value) => folderName(value));
      if (name === "pwd") return [...scope.cwds].map((dir) => `${REPO}/${dir}`);
      return given(list[0]!).flatMap((value) => (value.startsWith(REPO) || value.startsWith("/") || value.includes(OUTSIDE) || value.includes(UNKNOWN)
        ? [value]
        : [...scope.cwds].map((dir) => `${REPO}/${join(dir, value)}`)));
    }
    if (list.length !== 1) return [UNKNOWN];
    if (name === "basename") return [NAME];
    if (/^(?:which|command|type|xcrun|xcode-select|mktemp|brew|getconf)$/.test(name)) return [OUTSIDE];
    // `node --print "require.resolve('pkg/…')"`: a file of an installed package, or of a package of this workspace.
    const resolved = /require\.resolve\(\s*\\?['"]((?:@[\w.-]+\/)?[\w.-]+)/.exec(text)?.[1];
    if (resolved && !CODE_THAT_CLIMBS.test(withoutNodeResolve(text))) {
      this.needsNodePackages(scope.what);
      return this.memberSet.has(resolved) ? [UNKNOWN] : [OUTSIDE];
    }
    return [UNKNOWN];
  }

  private needsNodePackages(what: string): void {
    // Only an Expo app's build installs its packages, so only its packages are followed.
    if (!this.expo) throw new ScopeUnclear("node_packages", `${what} uses npm packages`);
  }

  private async runFiles(files: readonly string[], scope: ShellScope, sourced = false): Promise<void> {
    for (const file of new Set(files)) {
      if (this.links.has(fold(file))) continue;
      const key = `${file}\0${[...scope.cwds].sort().join("\0")}\0${sourced}`;
      if (this.running.has(key)) continue;
      const text = await this.text(file);
      const compiled = text.includes("\0");
      if (compiled) {
        this.interpreted = true;
        if (!KNOWN_BINARY.test(path.posix.basename(file)) && !/(?:^|\/)(?:Pods|[^/]+\.artifactbundle)\//.test(file)) throw new ScopeUnclear("wide_tool", `${scope.what} runs the compiled program ${file}`);
      }
      const line = text.startsWith("#!") ? text.slice(0, 200).split("\n", 1)[0]! : "";
      if (/\.(?:[cm]?[jt]sx?)$/i.test(file) || /\bnode\b/.test(line)) {
        await this.strictScript(file, [...scope.cwds], true);
      } else if (/\.(?:sh|bash|zsh|command|env|local)$/i.test(file) || /\b(?:ba|z|da|k)?sh\b/.test(line) || (sourced && !line)) {
        // Only while it runs: a later round sees it with what was learned since.
        this.running.add(key);
        try {
          const inner = sourced ? scope : { ...scope, vars: new Map([...scope.vars].map(([name, values]) => [name, new Set(values)] as const)), cwds: new Set(scope.cwds), assigned: new Set<string>() };
          await this.shell(text, { ...inner, self: `${REPO}/${file}`, what: file, depth: scope.depth + 1 });
        } finally {
          this.running.delete(key);
        }
      } else {
        // What it imports or loads is beside it.
        this.selectFolder(dirOf(file));
        if (compiled || this.codes.has(key)) continue;
        this.codes.add(key);
        await this.code(text.replace(/^\s*#(?!!|file).*$/gm, ""), dirOf(file), scope, file, file);
      }
    }
  }

  // --- Swift, C ------------------------------------------------------------

  private async swiftPackage(file: string, dir: string): Promise<void> {
    this.selectFolder(dir);
    const dynamic = (): never => { throw new ScopeUnclear("dynamic_package", `${file} works out its paths when it runs`); };
    const text = (await this.text(file)).replace(/("(?:\\.|[^"\\\n])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (_, string: string | undefined) => string ?? " ");
    if (text.includes('"""') || /#+"/.test(text) || /\b(?:packageDirectory|FileManager|fileURLWithPath|contentsOf(?:File)?)\b|#file\b|#filePath\b|\bProcess\s*\(/.test(text)) dynamic();
    if (/\bpath\s*:(?!\s*"(?:\\.|[^"\\\n])*"\s*[,)])/.test(text.replace(/\bpath\s*:\s*(?:String|Path)\b/g, ""))) dynamic();
    for (const match of text.matchAll(/"((?:\\.|[^"\\\n])*)"/g)) {
      const value = match[1]!;
      if (/^[a-z][\w+.-]*:\/\//i.test(value)) continue;
      if (value.includes("\\(")) {
        if (/[/]|\.\./.test(value.replace(/\\\([^)]*\)/g, ""))) dynamic();
        continue;
      }
      const joined = /\+\s*$/.test(text.slice(0, match.index)) || /^\s*\+/.test(text.slice(match.index + match[0].length));
      const flags = value.replace(/^-+(?:[A-Za-z][\w-]*=|[IFL])/, "");
      if (!climbs(flags)) continue;
      if (joined) dynamic();
      this.includePattern(join(dir, flags));
    }
  }

  private async swiftSource(file: string): Promise<void> {
    const text = await this.text(file);
    this.texts.delete(file);
    if (!text.includes("#file")) return;
    // A test that finds its fixtures from its own path, not one that only reports where it failed.
    const own = "(?:\"\\\\\\()?\\s*#file(?:Path)?\\b";
    if (new RegExp(`(?:fileURLWithPath|filePath|atPath|contentsOfFile|string)\\s*:\\s*${own}|\\(\\s*#file(?:Path)?\\s+as\\b|"\\\\\\(#file(?:Path)?\\)`).test(text)
      || /\b(?:let|var)\s+\w+(?:\s*:\s*\w+)?\s*=\s*\(?\s*#file(?:Path)?\b/.test(text)
      || (/#file(?:Path)?\b/.test(text) && /(?:fileURLWithPath|filePath|atPath|contentsOfFile)\s*:\s*(?:"\\\()?\s*(?:\w+\.)?file(?:Path)?\b/.test(text))) {
      throw new ScopeUnclear("unknown_path", `${file} finds files from its own path`);
    }
  }

  private async cSource(file: string): Promise<void> {
    const text = await this.text(file);
    this.texts.delete(file);
    const specs = [
      ...text.matchAll(/^[ \t]*#[ \t]*(?:include|import|include_next|embed)[ \t]*["<]([^">\n]+)[">]/gm),
      ...text.matchAll(/^[ \t]*\.(?:incbin|include)[ \t]+"([^"\n]+)"/gm),
      ...(/\.modulemap$/i.test(file) ? text.matchAll(/\b(?:header|umbrella)\s+"([^"\n]+)"/g) : []),
    ];
    for (const [, name] of text.matchAll(/^[ \t]*#[ \t]*(?:include|import|include_next|embed)[ \t]+([A-Za-z_]\w*)/gm)) this.macroIncludes.push({ file, name: name! });
    for (const [, name, spec] of text.matchAll(/^[ \t]*#[ \t]*define[ \t]+([A-Za-z_]\w*)[ \t]+["<]([^">\n]+)[">]/gm)) {
      this.headerMacros.set(name!, (this.headerMacros.get(name!) ?? new Set()).add(spec!.trim()));
    }
    for (const match of specs) {
      const spec = match[1]!.trim();
      if (spec.startsWith("/")) continue;
      const beside = path.posix.normalize(join(dirOf(file), spec));
      if (!beside.startsWith("..") && (this.filesAt(beside).length || this.isFolder(beside))) this.include(beside);
      else if (climbs(spec)) this.includes.push({ file, spec });
    }
  }

  /** `#include "../x.h"` that isn't beside its file: it must come from a header folder that goes up, or be nowhere. */
  private checkIncludes(): void {
    const named = this.macroIncludes.flatMap(({ file, name }) => {
      const specs = this.headerMacros.get(name);
      if (!specs) throw new ScopeUnclear("unknown_path", `${file} includes ${name}, which isn't defined where it can be read`);
      return [...specs].filter((spec) => !this.filesAt(path.posix.normalize(join(dirOf(file), spec))).some((one) => this.selected.has(one))).map((spec) => ({ file, spec }));
    });
    for (const { file, spec } of [...this.includes, ...named]) {
      const found = [...this.headerFolders].some((dir) => {
        const place = path.posix.normalize(join(dir, spec));
        return !place.startsWith("..") && this.filesAt(place).some((one) => this.selected.has(one));
      });
      if (found) continue;
      const tail = `/${fold(spec.replace(/^(?:\.{1,2}\/)+/, ""))}`;
      if (this.index.some((entry) => `/${entry.key}`.endsWith(tail) && !this.selected.has(entry.file))) {
        throw new ScopeUnclear("unknown_path", `${file} includes ${spec} from a folder not known here`);
      }
    }
  }

  // --- Ruby ------------------------------------------------------------------

  /** A Podfile, a podspec, or a Ruby file one of them loads. Paths written out are followed; one worked out in code is not. */
  private async rubyFile(file: string, loader = dirOf(file)): Promise<void> {
    if (this.ruby.has(`${file}\0${loader}`)) return;
    this.ruby.add(`${file}\0${loader}`);
    const dir = dirOf(file);
    const here = `${REPO}/${dir}`;
    const dynamic = (why: string): never => { throw new ScopeUnclear("dynamic_ruby", `${file} ${why}`); };
    let source = await this.text(file);
    // What Expo and React Native put in every Podfile: helpers from `node_modules`, which never goes up.
    const node = /`node --print "require\.resolve\((?:'[\w@/.-]+'|\\?"[\w@/.-]+\\?")(?:,\s*\{\s*paths:\s*\[[^\]`]*\]\s*\})?\)"`|Pod::Executable\.execute_command\(\s*'node',\s*\[\s*'-p',\s*'require\.resolve\([^']*\)',\s*__dir__\s*\]\s*\)(?:\.strip)?/g;
    if (node.test(source)) {
      this.needsNodePackages(file);
      source = source.replace(node, "'node_modules/x/x'");
    }
    if (this.expo) source = source.replace(/config\[:reactNativePath\]/g, "'node_modules/x'").replace(/#\{Pod::Config\.instance\.installation_root\}/g, () => here);
    const parsed = rubyCode(source);
    const strings: RubyString[] = parsed.strings.map((string) => {
      const value = string.value.replace(/#\{(?:__dir__|File\.dirname\(__FILE__\)|Pod::Config\.instance\.installation_root)\}/g, here);
      return { value, interpolated: string.interpolated && value.includes("#{"), command: string.command };
    });
    if (strings.some((string) => string.command)) dynamic("runs a command");
    let code = parsed.code;
    const made = (value: string, ...from: string[]): string => rubyString(strings.push({ value, interpolated: from.some((index) => strings[Number(index)]!.interpolated), command: false }) - 1);
    const at = (index: string): string => strings[Number(index)]!.value;
    const S = RUBY_STRING;
    code = code.replace(/\bFile\.dirname\(\s*__FILE__\s*\)|\b__dir__\b|\bPod::Config\.instance\.installation_root\b/g, () => made(here));
    for (let before = ""; before !== code;) {
      before = code;
      code = code
        .replace(new RegExp(`\\bFile\\.join\\(\\s*${S}\\s*\\)`, "g"), (_, a: string) => rubyString(Number(a)))
        .replace(new RegExp(`\\bFile\\.join\\(\\s*${S}\\s*,\\s*${S}\\s*`, "g"), (_, a: string, b: string) => `File.join(${made(`${at(a)}/${at(b)}`, a, b)}`)
        .replace(new RegExp(`\\bFile\\.expand_path\\(\\s*${S}\\s*,\\s*${S}\\s*\\)`, "g"), (_, a: string, b: string) => made(`${at(b)}/${at(a)}`, a, b))
        .replace(new RegExp(`\\b(?:File\\.expand_path|Pathname(?:\\.new)?)\\(\\s*${S}\\s*\\)`, "g"), (_, a: string) => rubyString(Number(a)))
        .replace(new RegExp(`\\bFile\\.dirname\\(\\s*${S}\\s*\\)`, "g"), (_, a: string) => made(folderName(at(a)), a))
        .replace(new RegExp(`${S}\\s*\\+\\s*${S}`, "g"), (_, a: string, b: string) => made(at(a) + at(b), a, b));
    }
    const loaded = new Set<string>();
    code = code.replace(new RegExp(`\\b(?:(?:instance_|class_)?eval\\(?\\s*File\\.read\\(\\s*${S}\\s*\\)|(?:require_relative|load)\\s*\\(?\\s*${S})`, "g"), (_, read: string | undefined, required: string | undefined) => {
      const index = (read ?? required)!;
      loaded.add(index);
      return rubyString(Number(index));
    });
    code = code.replace(new RegExp(`\\b(?:File|IO)\\.(?:read|readlines|exists?\\?|file\\?|directory\\?|open|basename|extname)\\(\\s*${S}|\\bDir\\.exists?\\?\\(\\s*${S}`, "g"), (_, a: string | undefined, b: string | undefined) => rubyString(Number(a ?? b)));
    if (/\b(?:__FILE__|Dir|Pathname|IO|File|Open3|FileUtils|Kernel|system|exec|spawn|popen|eval|instance_eval|class_eval|require_relative|load|script_phases?|prepare_command|execute_command)\b(?!\s*[:=])/.test(code.replace(/[:.](?:system|load|exec)\b/g, ""))) {
      dynamic("works out paths or runs commands when it runs");
    }
    const end = "(?=\\s*(?:[,)}\\n;]|$|\\b(?:if|unless|do)\\b))";
    if (new RegExp(`(?::(?:path|podspec)\\s*=>|\\b(?:path|podspec):)(?!\\s*${S}${end})`).test(code)) dynamic("uses a pod from a path it works out");
    if (new RegExp(`\\brequire\\b\\s*\\(?\\s*(?!${S}|[\\s(])`).test(code)) dynamic("loads a file it works out");
    for (const [index, string] of strings.entries()) {
      const { value } = string;
      if (/^[a-z][\w+.-]*:\/\//i.test(value) || /\n/.test(value)) continue;
      if (string.interpolated) {
        if (code.includes(rubyString(index)) && (value.includes("/") || loaded.has(String(index)))) dynamic(`uses ${value}`);
        continue;
      }
      // Pieces already joined into a longer path no longer stand in the code.
      if (!code.includes(rubyString(index)) || value.startsWith("node_modules/")) continue;
      if (!value.startsWith(REPO) && /^[/~]/.test(value)) continue;
      // `*.swift`, or code in a string: in its own folder.
      if (/[*?{[]/.test(value.split("/")[0]!) && !climbs(value)) continue;
      if (new RegExp(`${rubyString(index)}\\s*\\+|\\+\\s*${rubyString(index)}`).test(code) && value.includes("/")) dynamic("adds to a path");
      const place = value.startsWith(REPO) ? value.slice(REPO.length).replace(/^\/+/, "") : join(dir, value);
      // A pod a helper declares is relative to the Podfile that loads it.
      if (!value.startsWith(REPO) && loader !== dir) this.includeFromAny([loader, dir], value);
      if (loader !== dir && !loaded.has(String(index)) && !value.startsWith(REPO)) continue;
      const files = this.includePattern(place);
      if (!loaded.has(String(index)) && !/^\.{1,2}\//.test(value)) continue;
      for (const one of [...files, ...this.include(`${place}.rb`)]) if (/\.rb$|(?:^|\/)Podfile[^/]*$/.test(one)) await this.rubyFile(one, loader);
    }
  }

  /**
   * A Gemfile's local gems. Only the plain ways to write one are read, each taken out of the code as it is followed:
   * whatever is left must not touch a file or load code.
   */
  private async gemfile(file: string, dir: string): Promise<void> {
    const { code: parsed, strings } = rubyCode(await this.text(file));
    const S = RUBY_STRING;
    const alone = "(?=\\s*(?:[,)}\\n;]|$|\\b(?:if|unless|do)\\b))";
    const text = (index: string): string => {
      const { value, interpolated, command } = strings[Number(index)]!;
      if (interpolated || command) throw new ScopeUnclear("dynamic_ruby", `${file} works out ${value}`);
      return value;
    };
    const keep = (value: string): string[] => (/^[/~]/.test(value) ? [] : this.include(join(dir, value)));
    const load = (value: string): void => {
      for (const one of keep(value)) {
        if (this.gemfiles.has(one)) continue;
        this.gemfiles.add(one);
        this.queue.push(one);
      }
    };
    const left = parsed
      // What fastlane writes: `plugins_path = File.join(File.dirname(__FILE__), 'fastlane', 'Pluginfile')`, then loads it.
      .replace(new RegExp(`\\b(\\w+)\\s*=\\s*File\\.join\\(\\s*(?:File\\.dirname\\(\\s*__FILE__\\s*\\)|__dir__)((?:\\s*,\\s*${S})+)\\s*\\)\\s*\\n\\s*eval_gemfile\\s*\\(?\\s*\\1\\s*\\)?(?:\\s*if\\s+File\\.exists?\\?\\s*\\(?\\s*\\1\\s*\\)?)?[ \\t]*(?=\\n|$)`, "g"), (_, _name, list: string) => {
        load([...list.matchAll(new RegExp(S, "g"))].map((match) => text(match[1]!)).join("/"));
        return "";
      })
      .replace(new RegExp(`(?<![\\w.])eval_gemfile\\s*\\(?\\s*${S}${alone}`, "g"), (_, index: string) => { load(text(index)); return ""; })
      .replace(new RegExp(`(?<![\\w.])(?:path:|:path\\s*=>|path\\b)\\s*\\(?\\s*${S}${alone}`, "g"), (_, index: string) => { keep(text(index)); return ""; })
      .replace(new RegExp(`(?<![\\w.])(?:file:|:file\\s*=>)\\s*${S}${alone}|\\bFile\\.read\\(\\s*${S}\\s*\\)`, "g"), (_, one: string | undefined, other: string | undefined) => { keep(text((one ?? other)!)); return ""; })
      // `require: false`: which part of the gem to load.
      .replace(/(?<![\w.])(?:require:|:require\s*=>)/g, "");
    if (/\b(?:File|Dir|IO|Pathname|Kernel|FileUtils|Open3|__FILE__|__dir__|path|glob|eval_gemfile|require|require_relative|load|autoload|eval|instance_eval|class_eval|send|public_send|system|exec|spawn|popen)\b/.test(left) || strings.some((string) => string.command)) {
      throw new ScopeUnclear("dynamic_ruby", `${file} finds files or loads code in a way that isn't followed`);
    }
    // `gemspec`: the one beside it, which lists files of its own.
    if (/(?<![\w.])gemspec\b/.test(left) && !this.isWhole(dir)) this.selectFolder(dir);
  }

  /** A gem's own files are kept with its folder: its gemspec must not reach out of it. */
  private async gemspec(file: string): Promise<void> {
    const text = (await this.text(file)).replace(/^\s*#.*$/gm, "")
      // The gem's own `lib`: from `__FILE__`, the first `..` is only the file's folder.
      .replace(/\bexpand_path\(?\s*(["'])\.\.(?:\/(?!\.\.)[^"'\n]*)?\1\s*,\s*__FILE__/g, "");
    if (/(?:^|[^.])\.\.(?:\/|["'`])|\bparent\b|\bdirname\b[^\n]*\bdirname\b/m.test(text)) throw new ScopeUnclear("dynamic_ruby", `${file} uses files outside its folder`);
  }

  // --- XcodeGen, tools ---------------------------------------------------------

  private async xcodeGen(file: string, dir: string): Promise<void> {
    const home = this.specs.get(file) ?? dir;
    if (home === dir) this.selectFolder(dir);
    const project: XcodeProject = { srcroot: home, file, settings: [], scripts: [], paths: [] };
    const walk = (value: unknown, key: string, inSettings: boolean): void => {
      if (Array.isArray(value)) {
        for (const one of value) walk(one, key, inSettings);
      } else if (value && typeof value === "object") {
        for (const [name, one] of Object.entries(value)) walk(one, name, inSettings || /^(?:settings|settingGroups|configs)$/.test(key));
      } else if (typeof value === "string") {
        if (/^(?:script|preGenCommand|postGenCommand)$/.test(key)) project.scripts.push({ text: value, what: `a script of ${file}` });
        else if (inSettings) project.settings.push([key, value]);
        else if (/^(?:inputFiles|outputFiles|inputFileLists|outputFileLists)$/.test(key)) project.paths.push(value);
        else if (/\$\{/.test(value)) throw new ScopeUnclear("unknown_variable", `${file} uses ${value}`);
        else if (!/^[a-z][\w+.-]*:\/\//i.test(value) && !/^[/~$]/.test(value) && !/\n/.test(value)) {
          // Relative to the spec that says it, or to the one that includes it (`relativePaths: false`).
          if (home !== dir) this.includeFromAny([dir, home], value);
          for (const one of home === dir ? this.includePattern(join(dir, value)) : this.filesAt(path.posix.normalize(join(dir, value)))) {
            if (key === "include" && /\.ya?ml$/i.test(one) && !this.specs.has(one)) {
              this.specs.set(one, home);
              this.queue.push(one);
            } else if (key === "path" && /\.(?:sh|bash|zsh|py|rb|pl)$/i.test(one)) project.scripts.push({ text: `sh '${REPO}/${one.replace(/'/g, "'\\''")}'`, what: `a script of ${file}` });
          }
        }
      }
    };
    const spec = parseYaml(await this.text(file)) as unknown;
    if (!spec || typeof spec !== "object") throw new ScopeUnclear("unreadable_manifest", `${file} can't be read`);
    // `include: [{ path: x.yml }]`: the same as naming the file.
    const { include, ...rest } = spec as Record<string, unknown>;
    for (const one of Array.isArray(include) ? include : [include]) walk(one && typeof one === "object" ? (one as { path?: unknown }).path : one, "include", false);
    walk(rest, "", false);
    this.addProject(project);
  }

  private async toolConfig(file: string, dir: string): Promise<void> {
    // One above the app names files beside itself too (`included`, `child_config`). What it leaves out isn't needed.
    if (LINT_CONFIG.test(path.posix.basename(file)) || this.lintConfigs.has(file)) {
      let text = await this.text(file);
      if (/\.ya?ml$/i.test(file)) {
        const parsed = parseYaml(text) as Record<string, unknown> | null;
        const settings = Object.entries(parsed && typeof parsed === "object" ? parsed : {}).filter(([key]) => key !== "excluded");
        for (const [key, value] of settings) {
          if (!/^(?:child|parent)_config$/.test(key)) continue;
          for (const one of [value].flat()) {
            if (typeof one !== "string" || /^[a-z][\w+.-]*:\/\//i.test(one)) continue;
            // Read again as a lint config: it may have been seen as an ordinary file.
            for (const config of this.includePattern(join(dir, one))) if (!this.lintConfigs.has(config)) { this.lintConfigs.add(config); this.queue.push(config); }
          }
        }
        text = JSON.stringify(Object.fromEntries(settings));
      } else text = text.replace(/--exclude\s+\S+/g, "");
      if (!this.isWhole(dir)) this.namesBeside(text, dir);
    }
    for (const match of (await this.text(file)).matchAll(/(?:^|[\s"'[,:=(])((?:\.\.\/)[^\s"',\])]*|\.\.)(?=$|[\s"',\])])/gm)) this.includePattern(join(dir, match[1]!));
  }

  // --- JavaScript packages -------------------------------------------------------

  /** Everything the build machine's package install reads: each workspace package's manifest, and what install scripts use. */
  private async followInstall(): Promise<void> {
    const members = await this.workspaceMembers();
    for (const dir of [...members.values()].flat()) this.include(join(dir, "package.json"));
  }

  /** Every package of the workspaces the app is in, by name. */
  private workspaceMembers(): Promise<Map<string, string[]>> {
    this.members ??= (async () => {
      const members = new Map<string, string[]>();
      const manifests = this.project.files.filter((file) => path.posix.basename(file) === "package.json");
      for (const root of [this.app, ...this.foldersAbove(this.app)]) {
        if (this.filesAt(join(root, "rush.json")).length) throw new ScopeUnclear("unsupported_workspace", "a Rush workspace isn't followed");
        const patterns: string[] = [];
        for (const file of this.filesAt(join(root, "package.json"))) {
          const { workspaces } = await this.manifest(file);
          patterns.push(...patternList(Array.isArray(workspaces) ? workspaces : (workspaces as { packages?: unknown } | undefined)?.packages, file));
        }
        for (const file of this.filesAt(join(root, "pnpm-workspace.yaml"))) patterns.push(...patternList((parseYaml(await this.text(file)) as { packages?: unknown } | null)?.packages, file));
        if (!patterns.length) continue;
        const read = (pattern: string): RegExp => {
          const made = folderPattern(pattern);
          if (!made) throw new ScopeUnclear("unsupported_workspace", `the workspace pattern ${pattern} isn't followed`);
          return made;
        };
        const wanted = patterns.filter((pattern) => !pattern.startsWith("!")).map(read);
        const refused = patterns.filter((pattern) => pattern.startsWith("!")).map((pattern) => read(pattern.slice(1)));
        for (const file of manifests) {
          const dir = dirOf(file);
          if (!dir || (root && !dir.startsWith(`${root}/`))) continue;
          const relative = root ? dir.slice(root.length + 1) : dir;
          if (!wanted.some((one) => one.test(relative)) || refused.some((one) => one.test(relative))) continue;
          const { name } = await this.manifest(file);
          const known = typeof name === "string" && name ? name : dir;
          members.set(known, [...new Set([...(members.get(known) ?? []), dir])]);
        }
      }
      this.memberSet = new Set(members.keys());
      if (members.size) this.memberNames = new RegExp(`["'\`](${[...members.keys()].map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})(?=["'\`/])`, "g");
      return members;
    })();
    return this.members;
  }

  private async manifest(file: string): Promise<Record<string, unknown>> {
    let parsed: unknown;
    try {
      parsed = JSON.parse((await this.text(file)).replace(/^\uFEFF/, ""));
    } catch {
      parsed = null;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new ScopeUnclear("unreadable_manifest", `${file} can't be read`);
    return parsed as Record<string, unknown>;
  }

  private async packageJson(file: string, dir: string): Promise<void> {
    const whole = this.isWhole(dir);
    // A native app's build installs no packages: only its own folder's manifests matter, for the folders they name.
    if (!whole && !this.expo) return;
    const key = `${file}\0${whole}`;
    if (this.packages.has(key)) return;
    this.packages.add(key);
    const manifest = await this.manifest(file);
    for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
      const listed = manifest[field];
      if (listed === undefined || listed === null) continue;
      if (typeof listed !== "object") throw new ScopeUnclear("unreadable_manifest", `${file} can't be read`);
      for (const [name, spec] of Object.entries(listed)) await this.dependency(file, dir, name, spec, whole);
    }
    const pnpm = manifest.pnpm as { overrides?: unknown; patchedDependencies?: unknown } | undefined;
    for (const [name, spec] of [manifest.resolutions, manifest.overrides, pnpm?.overrides].flatMap(entriesDeep)) await this.dependency(file, dir, name, spec, false);
    for (const patch of [...stringLeaves(pnpm?.patchedDependencies), ...stringLeaves(manifest.patchedDependencies), ...stringLeaves(manifest.bin)]) this.include(join(dir, patch));
    if (whole) {
      const { scripts: _scripts, workspaces: _workspaces, dependencies: _a, devDependencies: _b, optionalDependencies: _c, peerDependencies: _d, resolutions: _e, overrides: _f, pnpm: _g, ...rest } = manifest;
      for (const value of stringLeaves(rest)) if (climbs(value) && !/\s|:/.test(value)) this.includePattern(join(dir, value));
    }
    if (!this.expo) return;
    const scripts = (manifest.scripts ?? {}) as Record<string, unknown>;
    const install = ["preinstall", "install", "postinstall", "prepublish", "preprepare", "prepare", "postprepare"].filter((name) => typeof scripts[name] === "string" && scripts[name]);
    if (!install.length) return;
    // Another package's install script runs too: it needs that package's files.
    if (!whole && !this.holdsApp(dir)) {
      this.selectFolder(dir);
      return;
    }
    for (const name of install) {
      await this.shell(scripts[name] as string, { env: { srcroot: dir, folders: new Map() }, cwds: new Set([dir]), vars: new Map(), assigned: new Set(), self: OUTSIDE, js: dir, functions: new Set(), depth: 0, what: `the ${name} script of ${file}` });
    }
  }

  private async dependency(file: string, dir: string, name: string, spec: unknown, whole: boolean): Promise<void> {
    const unsupported = (): never => { throw new ScopeUnclear("unsupported_dependency", `${file} depends on ${name} in a way that isn't followed`); };
    if (typeof spec !== "string") return void unsupported();
    const member = async (wanted: string): Promise<boolean> => {
      const dirs = (await this.workspaceMembers()).get(wanted);
      if (dirs && whole) for (const one of dirs) this.include(one);
      return Boolean(dirs);
    };
    const local = /^(?:file|link|portal):(.*)$/s.exec(spec)?.[1] ?? (/^\.{1,2}(?:\/|$)/.test(spec) ? spec : null);
    if (local !== null) {
      if (!/^[/~]/.test(local)) this.include(join(dir, local));
      return;
    }
    if (spec.startsWith("patch:")) {
      const patch = /#(?:optional!|builtin<[^>]*>)?(\.{1,2}\/.*?)(?:::.*)?$/.exec(spec)?.[1];
      if (patch) this.include(join(dir, patch));
      return;
    }
    if (spec.startsWith("workspace:")) {
      const rest = spec.slice("workspace:".length);
      if (/^\.{1,2}(?:\/|$)/.test(rest)) this.include(join(dir, rest));
      else {
        const alias = /^((?:@[^/@]+\/)?[^@/]+)@/.exec(rest)?.[1];
        if (!await member(alias ?? name)) throw new ScopeUnclear("unsupported_dependency", `${file} depends on ${name}, which isn't in its workspace`);
      }
      return;
    }
    if (/^(?:npm|git(?:\+\w+)?|https?|github|gitlab|bitbucket|gist|ssh|jsr):/.test(spec)) return;
    if (/^[a-z][a-z+]*:/i.test(spec) && !spec.startsWith("catalog:")) unsupported();
    // A plain version installs the workspace's own package of that name when it fits.
    if (this.expo) await member(name);
  }

  private async pnpmWorkspace(file: string, dir: string): Promise<void> {
    const parsed = parseYaml(await this.text(file)) as { patchedDependencies?: unknown; overrides?: unknown } | null;
    for (const patch of stringLeaves(parsed?.patchedDependencies)) this.include(join(dir, patch));
    for (const [name, spec] of entriesDeep(parsed?.overrides)) await this.dependency(file, dir, name, spec, false);
  }

  /** One command of an install script. True when it is fully handled here. */
  private async installCommand(name: string, args: readonly ShellWord[], scope: ShellScope): Promise<boolean> {
    const dir = scope.js!;
    const refuse = (): never => { throw new ScopeUnclear("unknown_command", `${scope.what} runs ${name || "a command"}, which isn't followed`); };
    let words = args.map(plainText);
    let run = name;
    if (/^(?:npm|yarn|pnpm|bun|npx|bunx|pnpx)$/.test(name)) {
      while (/^(?:-s|--silent|--yes|-y|run|run-script|exec|dlx|x|--)$/.test(words[0] ?? "")) words = words.slice(1);
      run = words[0] ?? "";
      if (!run || run.startsWith("-") || words.some((word) => /^(?:--filter|-F|-r|--recursive|-w|--workspaces?|--prefix|-C|--cwd)\b/.test(word))) refuse();
      const manifest = this.filesAt(join(dir, "package.json"))[0];
      const script = manifest ? ((await this.manifest(manifest)).scripts as Record<string, unknown> | undefined)?.[run] : undefined;
      if (typeof script === "string" && !/^(?:npx|bunx|pnpx)$/.test(name)) {
        await this.shell(script, { ...scope, depth: scope.depth + 1, what: `the ${run} script of ${manifest}` });
        return true;
      }
    }
    if (INSTALL_TOOL.test(run)) {
      if (run === "patch-package" && this.isFolder(join(dir, "patches"))) this.selectFolder(join(dir, "patches"));
      if (/^(?:tsc|bob|tsup|rollup|esbuild|babel|expo-module)$/.test(run)) this.selectFolder(dir);
      for (const word of args) this.refer(this.shellValue(word.parts, scope), scope.cwds, scope.what);
      return true;
    }
    return PLAIN_TOOL.test(name) ? false : refuse();
  }

  private async tsconfig(file: string): Promise<void> {
    if (this.tsconfigs.has(file)) return;
    this.tsconfigs.add(file);
    let parsed: unknown;
    try {
      parsed = parseJsonc(await this.text(file));
    } catch {
      parsed = null;
    }
    if (!parsed || typeof parsed !== "object") throw new ScopeUnclear("unreadable_manifest", `${file} can't be read`);
    const dir = dirOf(file);
    const { extends: base, compilerOptions } = parsed as { extends?: unknown; compilerOptions?: { baseUrl?: unknown; paths?: unknown } };
    for (const one of stringLeaves(base)) {
      if (/^\.{1,2}\//.test(one)) for (const name of [one, `${one}.json`]) for (const found of this.include(join(dir, name))) await this.tsconfig(found);
      else await this.followPackageNames(`"${one}"`);
    }
    const from = typeof compilerOptions?.baseUrl === "string" ? path.posix.normalize(join(dir, compilerOptions.baseUrl)) : dir;
    if (from.startsWith("..")) throw new ScopeUnclear("outside_project", `${file} looks for modules outside the project`);
    // From there any import can name any folder.
    if (typeof compilerOptions?.baseUrl === "string" && !this.isWhole(from)) this.include(from === "." ? "" : from);
    for (const value of stringLeaves(compilerOptions?.paths)) this.scriptPath(from === "." ? "" : from, value);
    for (const value of stringLeaves(parsed)) if (/^(?:\.\.\/)+/.test(value) || value === "..") this.scriptPath(dir, value);
  }

  /** Keeps the workspace packages that text names (`"@acme/ui/button"`), whether or not its manifest lists them. */
  private async followPackageNames(text: string): Promise<void> {
    if (!this.memberNames) return;
    const members = await this.workspaceMembers();
    for (const match of text.matchAll(this.memberNames)) for (const dir of members.get(match[1]!) ?? []) this.include(dir);
  }

  /** The modules, assets and folders a script names by relative path. */
  private async javaScript(file: string, text: string): Promise<string[]> {
    await this.followPackageNames(text);
    const files: string[] = [];
    for (const match of text.matchAll(/(["'`])(\.{1,2}(?:\/(?:(?!\1)[^\n\\])*)?)\1/g)) {
      if (match[2] !== ".") files.push(...this.scriptPath(dirOf(file), match[2]!));
    }
    return files;
  }

  /** A module path as Metro and Node find it: the file, one with an extension or a scale (`@2x`), or a folder. */
  private scriptPath(dir: string, spec: string): string[] {
    const dynamic = spec.indexOf("${");
    const plain = dynamic >= 0 ? spec.slice(0, spec.lastIndexOf("/", dynamic) + 1) : spec.replace(/[?#].*$/, "");
    if (!plain) return [];
    const place = this.locate(join(dir, plain));
    // In the folder that holds both this and the app, only that folder's own index could be meant.
    const files = this.includePattern(place);
    if (place && !files.length) {
      const parent = fold(dirOf(place));
      const stem = fold(place).replace(/\.[cm]?jsx?$/, "");
      for (let at = this.lowerBound(stem); this.index[at]?.key.startsWith(stem); at += 1) {
        const { key, file } = this.index[at]!;
        if (dirOf(key) === parent && /^(?:\.|@\d)/.test(key.slice(stem.length))) files.push(file);
      }
    }
    // `logo.png` also brings `logo@2x.png` and `logo.ios.png`.
    const [, stem, end] = /^(.*[^/])(\.\w+)$/.exec(fold(place)) ?? [];
    if (stem && end && !JS_SOURCE.test(end)) {
      for (let at = this.lowerBound(stem); this.index[at]?.key.startsWith(stem); at += 1) {
        const { key, file } = this.index[at]!;
        if (key.endsWith(end) && /^(?:@\d+(?:\.\d+)?x)?(?:\.(?:ios|native))?$/.test(key.slice(stem.length, -end.length))) files.push(file);
      }
    }
    for (const file of files) {
      this.select(file);
      // A file of another package brings its package: its manifest, its config and what is beside it.
      const home = [dirOf(file), ...this.foldersAbove(dirOf(file))].find((one) => this.filesAt(join(one, "package.json")).length);
      if (home && this.expo && !this.holdsApp(home)) this.selectFolder(home);
    }
    return files;
  }

  /** A script the build itself runs: it can read any file, so every path it works out must be plain to see. */
  private async strictScript(file: string, cwds: readonly string[] = [this.app], run = false): Promise<void> {
    const key = `${file}\0${run}\0${[...cwds].sort().join("\0")}`;
    if (this.strictScripts.has(key)) return;
    this.strictScripts.add(key);
    // What it reads is beside it. A config in a folder above the app can't bring that folder: there each path must be plain.
    if (run || !this.holdsApp(dirOf(file))) this.selectFolder(dirOf(file));
    if (run) this.noteCode(await this.text(file), file);
    const beside = this.isWhole(dirOf(file));
    const dynamic = (why: string): never => { throw new ScopeUnclear("dynamic_script", `${file} ${why}`); };
    let text = (await this.text(file)).replace(/("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`)|(^|[^:\\])\/\/[^\n]*|\/\*[\s\S]*?\*\//gm, (_, string: string | undefined, before: string | undefined) => string ?? before ?? " ");
    text = text.replace(/\b(?:path\.)?dirname\(\s*__filename\s*\)/g, "__dirname").replace(/\bnew\s+URL\(\s*(["'`])((?:(?!\1)[^\n$\\])*)\1\s*,\s*import\.meta\.url\s*\)/g, (whole, _quote, spec: string) => {
      if (/^[a-z][\w+.-]*:|^\//i.test(spec)) return whole;
      this.scriptPath(dirOf(file), spec);
      return " ";
    });
    const own = "(?:__dirname|import\\.meta\\.dirname|(?:path\\.)?dirname\\(\\s*fileURLToPath\\(\\s*import\\.meta\\.url\\s*\\)\\s*\\))";
    const names = [...text.matchAll(new RegExp(`\\b(?:const|let|var)\\s+([\\w$]+)(?:\\s*:\\s*string)?\\s*=\\s*${own}\\s*[;\\n]`, "g"))].map((match) => match[1]!.replace(/\$/g, "\\$"));
    const here = new RegExp(`^(?:${[own, ...names].join("|")})$`);
    text = text.replace(/\b(?:path\.)?(?:join|resolve)\(((?:[^()"'`]|"[^"\n]*"|'[^'\n]*'|`[^`]*`|\([^()]*\)|\([^()]*\([^()]*\)[^()]*\))*)\)/g, (whole, list: string) => {
      const parts = splitList(list);
      const literal = parts.map((part) => /^(["'`])((?:(?!\1)[^$\\])*)\1$/.exec(part)?.[2] ?? null);
      if (!literal.some((part) => part !== null && climbs(part))) {
        if (literal[0]) {
          const cut = literal.indexOf(null);
          const place = (literal.slice(0, cut < 0 ? undefined : cut) as string[]).join("/");
          for (const base of /^[/~]/.test(place) ? [] : cwds) if (!this.isWhole(base)) this.include(path.posix.normalize(join(base, place)));
        }
        if (beside || !here.test(parts[0] ?? "")) return whole;
        const cut = literal.indexOf(null, 1);
        const named = literal.slice(1, cut < 0 ? undefined : cut) as string[];
        if (!named.length && parts.length > 1) dynamic("reads a file it works out");
        if (named.length) this.scriptPath(dirOf(file), named.join("/"));
        return " ";
      }
      const start = here.test(parts[0] ?? "") ? 1 : literal[0] !== null && /^\./.test(literal[0] ?? "") ? 0 : -1;
      if (start < 0) dynamic("goes up from a folder it works out");
      const unknown = literal.findIndex((part, index) => index >= start && part === null);
      const known = literal.slice(start, unknown < 0 ? undefined : unknown) as string[];
      if (unknown >= 0 && literal.slice(unknown).some((part) => part !== null && climbs(part))) dynamic("goes up from a folder it works out");
      // From its own folder, or, with no folder given, from where it runs (`path.resolve("../x")`).
      if (start === 1) this.scriptPath(dirOf(file), known.join("/"));
      else for (const base of new Set([dirOf(file), ...cwds])) if (!path.posix.normalize(join(base, known.join("/"))).startsWith("..")) this.scriptPath(base, known.join("/"));
      return " ";
    });
    text = text.replace(new RegExp(`${own}\\s*\\+\\s*(["'\`])(\\/(?:(?!\\1)[^\\n$\\\\])*)\\1|\`\\$\\{\\s*${own}\\s*\\}(\\/[^\`$]*)\``, "g"), (_, _quote, added: string | undefined, inside: string | undefined) => {
      this.scriptPath(dirOf(file), `.${added ?? inside}`);
      return " ";
    });
    if ([...text.matchAll(/(["'`])((?:(?!\1)[^\n\\])*)\1/g)].some(({ 2: value = "" }) => /(?:^|[^.])\/\.\.(?:$|\/)/.test(value) && !/^\.{1,2}\//.test(value) && !/^[a-z][\w+.-]*:\/\//i.test(value))) dynamic("adds a path that goes up to a folder it works out");
    if (/\bchild_process\b|\b(?:execSync|execFileSync|spawnSync|execa)\s*\(/.test(text)) dynamic("starts other programs");
    if (!beside && /\b(?:readdir|readFile|createReadStream|opendir|glob)\w*\(\s*(?!["'`])/.test(text)) dynamic("reads a file it works out");
    if (/\brequire\s*\(\s*(?!["'`])/.test(text) || /\bimport\s*\(\s*(?!["'`])/.test(text)) dynamic("loads a file it works out");
    if (/\bprocess\.cwd\(\)|\bdirname\(\s*(?!fileURLToPath|["'`]|require\.resolve)/.test(text) && /\.\./.test(text.replace(/\.\.\./g, ""))) dynamic("goes up from the folder it runs in");
    if (/\bfind-?up\b|find-(?:yarn-)?workspace-root|get-monorepo-root|getWorkspaceRoot|findWorkspaceRoot|pkg-dir/i.test(text)) dynamic("looks for the project's top folder");
    // A path given to `fs` is relative to where it runs, not to the script.
    const read = text.replace(/\b(?:require(?:\.resolve)?|import)\s*\(\s*(["'`])(?:(?!\1)[^\n])*\1|\b(?:from|import)\s*(["'])(?:(?!\2)[^\n])*\2/g, " ");
    for (const { 2: value = "" } of read.matchAll(/(["'`])((?:(?!\1)[^\n\\$])+)\1/g)) {
      if (/^[/~-]|^[a-z][\w+.-]*:/i.test(value)) continue;
      for (const base of cwds) {
        if (climbs(value)) {
          if (!path.posix.normalize(join(base, value)).startsWith("..")) this.includePattern(join(base, value));
        } else if (!this.isWhole(base)) {
          const place = path.posix.normalize(join(base, value));
          if (/[*?{[]/.test(value)) for (const one of this.matching(base, value.replace(/^\.\//, ""))) this.select(one);
          else if (this.filesAt(place).length || (/[/]/.test(value) && this.isFolder(place))) this.include(place);
        }
      }
    }
    for (const found of await this.javaScript(file, text)) if (/\.[cm]?[jt]sx?$/.test(found)) await this.strictScript(found, cwds, run);
  }
}

// --- Small readers -------------------------------------------------------------

const readable = (text: string): string => text.split(REPO).join("<project>").split(OUTSIDE).join("<build folder>").split(UNKNOWN).join("$?").split(NAME).join("<name>");

const isDict = (value: Plist | undefined): value is PlistDict => typeof value === "object" && !Array.isArray(value);
const textOf = (value: Plist | undefined): string => (typeof value === "string" ? value : "");
const listOf = (value: Plist | undefined): Plist[] => (Array.isArray(value) ? value : []);
const strings = (value: Plist | undefined): string[] => (typeof value === "string" ? [value] : listOf(value).filter((one): one is string => typeof one === "string"));

function stringLeaves(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (!value || typeof value !== "object") return [];
  return Object.values(value).flatMap(stringLeaves);
}

/** Every `name: "spec"` at any depth (npm's `overrides` nest). */
function entriesDeep(value: unknown): Array<[string, string]> {
  if (!value || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([name, spec]) => (typeof spec === "string" ? [[name, spec.startsWith("$") ? "*" : spec] as [string, string]] : entriesDeep(spec)));
}

function patternList(value: unknown, file: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((one) => typeof one !== "string")) throw new ScopeUnclear("unsupported_workspace", `${file} lists its packages in a way that isn't followed`);
  return value as string[];
}

/** A call's arguments, split at its own commas. */
function splitList(list: string): string[] {
  const out = [""];
  let depth = 0;
  let quote = "";
  for (const ch of list) {
    if (quote) { if (ch === quote) quote = ""; } else if ("\"'`".includes(ch)) quote = ch;
    else if ("([{".includes(ch)) depth += 1;
    else if (")]}".includes(ch)) depth -= 1;
    if (ch === "," && !quote && !depth) out.push("");
    else out[out.length - 1] += ch;
  }
  return out.map((part) => part.trim()).filter(Boolean);
}

const plainText = (word: ShellWord | undefined): string => (word && word.parts.every((part) => part.kind === "text") ? word.parts.map((part) => (part.kind === "text" ? part.text : "")).join("") : "");

const ASSIGNS = /^([A-Za-z_]\w*)(?:\[[^\]]*\])?\+?=/;
const isAssignment = (word: ShellWord): boolean => word.parts[0]?.kind === "text" && ASSIGNS.test(word.parts[0].text);

/** The variables a command sets, each with the words it may be; null for one only known when it runs. */
function assignmentsOf(command: readonly ShellWord[]): Array<{ name: string; values: Array<readonly ShellPart[] | null> }> {
  const out: Array<{ name: string; values: Array<readonly ShellPart[] | null> }> = [];
  const lead = command.find((word) => word.first && !/^(?:if|then|else|elif|while|until|do|!|\{|\})$/.test(plainText(word)) && !isAssignment(word));
  const name = plainText(lead);
  const declares = /^(?:export|local|readonly|declare|typeset)$/.test(name);
  for (const word of command) {
    if (word.heredoc !== null || !isAssignment(word) || !(word.first || declares)) continue;
    const first = word.parts[0] as { kind: "text"; text: string };
    const match = ASSIGNS.exec(first.text)!;
    out.push({ name: match[1]!, values: [[{ kind: "text", text: first.text.slice(match[0].length) }, ...word.parts.slice(1)]] });
  }
  const words = command.slice(command.indexOf(lead!) + 1);
  if ((name === "for" || name === "select") && words[0]) {
    const values = words.slice(plainText(words[1]) === "in" ? 2 : 1).map((word) => word.parts);
    out.push({ name: plainText(words[0]), values: values.length ? values : [null] });
  }
  if (name === "read" || name === "mapfile" || name === "readarray" || name === "getopts") {
    for (const word of words) if (/^[A-Za-z_]\w*$/.test(plainText(word))) out.push({ name: plainText(word), values: [null] });
  }
  return out;
}

/** `"/opt/bin:$PATH"` adds to a list: its other values are known already. (`"$DIR/x"` is another path, and keeps itself.) */
function withoutSelf(name: string, parts: readonly ShellPart[]): readonly ShellPart[] {
  const listed = (part: ShellPart | undefined, end: RegExp): boolean => !part || (part.kind === "text" && (part.text === "" || end.test(part.text)));
  return parts.filter((part, at) => !(part.kind === "var" && part.name === name && listed(parts[at - 1], /[:\s]$/) && listed(parts[at + 1], /^[:\s]/)));
}

/** A word without its option's name: `--config=x` is `x`. */
const barePath = (value: string): string => value.replace(/^-+[A-Za-z][\w-]*=/, "");

const shellProgress = (scope: ShellScope): number => [...scope.vars.values()].reduce((sum, values) => sum + values.size, scope.cwds.size * 10_000);

/** The `$(…)`s in a word, those in a variable's default too. */
function nestedCommands(parts: readonly ShellPart[]): string[] {
  return parts.flatMap((part) => {
    if (part.kind === "command") return [part.text];
    if (part.kind !== "var" || !/\$\(|`/.test(part.op)) return [];
    return nestedCommands(shellWords(`"${part.op.replace(/"/g, "")}"`)[0]?.parts ?? []);
  });
}

/** `dirname x`, `pwd`, `realpath x`, `cd x && pwd`: they print a folder and read nothing. */
function isFolderIdiom(words: readonly ShellWord[]): boolean {
  const commands = new Map<number, string[]>();
  for (const word of words) commands.set(word.command, [...(commands.get(word.command) ?? []), plainText(word)]);
  const [first, second, ...rest] = [...commands.values()];
  if (!first) return false;
  if (first[0] === "cd") return second?.[0] === "pwd" && rest.every((command) => /^(?:exit|return|true)$/.test(command[0] ?? ""));
  return !second && /^(?:dirname|pwd|realpath|readlink)$/.test(first[0] ?? "");
}

/** The folder of a value with marks; from an unknown value, an unknown one. */
function folderName(value: string): string {
  if (value === UNKNOWN || value === OUTSIDE || value === NAME) return value;
  const cut = value.replace(/\/+$/, "").lastIndexOf("/");
  return cut < 0 ? "." : value.slice(0, cut) || "/";
}

/** Inline Node code without the one use of `dirname` that only finds an installed package. */
const withoutNodeResolve = (code: string): string => code.replace(/(?:require\((?:'path'|\\?"path\\?")\)|path)\.dirname\(\s*require\.resolve\(/g, "(");
