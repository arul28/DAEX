import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { YAML } from "../shared/lazyPackages";
import type { AdeDb } from "../state/kvDb";
import type {
  AdeCleanupResult,
  AdeHealthIssue,
  AdePathEntry,
  AdeProjectSnapshot,
  AdeSyncAction,
  ClearLocalAdeDataArgs,
  ClearLocalAdeDataResult,
} from "../../../shared/types";
import {
  ADE_LAYOUT_DEFINITIONS,
  ADE_TRACKED_PLACEHOLDER_PATHS,
  buildAdeGitignore,
  forgetResolvedAdeLayouts,
  isDataFolderIgnoreRule,
  resolveAdeLayout,
  withoutAdeRootIgnoreRules,
  type AdeLayoutPaths,
} from "../../../shared/adeLayout";
import { AdeExpectedError } from "../../../shared/expectedError";
import type { Logger } from "../logging/logger";
import { getErrorMessage, resolvePathWithinRoot } from "../shared/utils";
import { createLogIntegrityService, type LogIntegrityService } from "./logIntegrityService";
import { BRAND } from "../../../shared/brand";
import { ADE_DIR_NAME, LEGACY_ADE_DIR_NAME, forgetResolvedAdeDirs } from "../../../shared/adeDirNames";
import { ensureLegacyAdeDirLink } from "./adeDirMigration";
import { gitWouldShow, gitWouldShowSecrets, hidesAllState, repositoryTracks } from "./trackedDataFiles";
import { resolveGitMetadataDirectory } from "./worktreeParent";

type RepairOptions = {
  logger?: Logger | null;
  mode?: "auto" | "local" | "shared";
};

type AdeProjectServiceArgs = {
  projectRoot: string;
  db: AdeDb;
  projectId: string;
  logger?: Logger | null;
  projectConfigService: {
    get: () => {
      validation: { ok: boolean; issues: { path: string; message: string }[] };
      trust?: {
        sharedHash: string;
        localHash: string;
      };
    };
  };
  ctoStateService?: { getSnapshot?: () => unknown } | null;
};

const SECRET_PATTERNS: Array<{ code: string; regex: RegExp; message: string }> = [
  { code: "openai-key", regex: /\bsk-[A-Za-z0-9_]{20,}\b/, message: "Possible OpenAI-style API key found in a tracked file." },
  { code: "github-token", regex: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/, message: "Possible GitHub token found in a tracked file." },
  { code: "bearer-token", regex: /Bearer\s+[A-Za-z0-9._-]{20,}/, message: "Possible bearer token found in a tracked file." },
];

// Built on first use: a module-level `YAML.stringify` would load yaml with the
// main bundle, before the first window.
let defaultCtoIdentity: string | null = null;
const defaultCtoIdentityYaml = (): string => (defaultCtoIdentity ??= YAML.stringify(
  {
    name: "CTO",
    version: 1,
    persona: [
      "You are the CTO for this project inside DAEX.",
      "You are the persistent technical lead who owns architecture, execution quality, engineering continuity, and team direction.",
      "Use DAEX's tools and project context to help the team move forward with clear, concrete decisions.",
    ].join("\n"),
    // Null on purpose: the model picker is the CTO's welcome screen, and a
    // hard-coded provider here would be the user's pick without the user
    // picking. Matches `makeDefaultIdentity()` in ctoStateService.
    modelPreferences: null,
    updatedAt: "1970-01-01T00:00:00.000Z",
  },
  { indent: 2 },
));

const TRACKED_PLACEHOLDER_PATHS = ADE_TRACKED_PLACEHOLDER_PATHS.map((relativePath) => path.join(...relativePath.split("/")));

const SHARED_SCAFFOLD_FILES = [
  ".gitignore",
  "ade.yaml",
];

const SHARED_SCAFFOLD_DIRS = [
  "templates",
  "skills",
  path.join("workflows", "linear"),
  "project-icons",
];

/**
 * DAEX-WINDOW: the local exclude line that hides the `.ade` link to `.daex`
 * from `git status` (macOS and Linux list a symlink as a new file). Spelled
 * as a glob so no scrubber, this build's or an older one's, reads it as a
 * stale `.ade` folder rule and removes it. Delete with the link.
 */
const LEGACY_LINK_EXCLUDE_RULE = "/[.]ade";

function isLegacyAdeLink(projectRoot: string): boolean {
  try {
    return fs.lstatSync(path.join(projectRoot, LEGACY_ADE_DIR_NAME)).isSymbolicLink();
  } catch {
    return false;
  }
}

function normalizeAdeRelativePath(value: string): string {
  return value.replace(/\\/g, "/").replace(/^\.?\//, "");
}

function isTrackedAdeFile(relativePath: string): boolean {
  const normalized = normalizeAdeRelativePath(relativePath);
  return normalized === ".gitignore"
    || normalized === "ade.yaml"
    || normalized.startsWith("templates/")
    || normalized.startsWith("skills/")
    || normalized.startsWith("workflows/")
    || normalized.startsWith("project-icons/");
}

function walkFiles(rootPath: string): string[] {
  if (!fs.existsSync(rootPath)) return [];
  const stat = fs.statSync(rootPath);
  if (stat.isFile()) return [rootPath];
  if (!stat.isDirectory()) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(rootPath, { withFileTypes: true })) {
    out.push(...walkFiles(path.join(rootPath, entry.name)));
  }
  return out;
}

function hasAnyFile(rootPath: string): boolean {
  if (!fs.existsSync(rootPath)) return false;
  const stat = fs.statSync(rootPath);
  if (stat.isFile()) return true;
  if (!stat.isDirectory()) return false;
  for (const entry of fs.readdirSync(rootPath, { withFileTypes: true })) {
    if (hasAnyFile(path.join(rootPath, entry.name))) return true;
  }
  return false;
}

function hasSharedAdeScaffold(paths: AdeLayoutPaths): boolean {
  for (const relativePath of SHARED_SCAFFOLD_FILES) {
    if (fs.existsSync(path.join(paths.adeDir, relativePath))) return true;
  }
  for (const relativePath of SHARED_SCAFFOLD_DIRS) {
    if (hasAnyFile(path.join(paths.adeDir, relativePath))) return true;
  }
  return false;
}

function resolveGitDir(projectRoot: string): string | null {
  const gitPath = path.join(projectRoot, ".git");
  if (!fs.existsSync(gitPath)) return null;
  const stat = fs.statSync(gitPath);
  if (stat.isDirectory()) return gitPath;
  if (!stat.isFile()) return null;
  const raw = fs.readFileSync(gitPath, "utf8");
  const match = raw.match(/^gitdir:\s*(.+)\s*$/im);
  if (!match?.[1]) return null;
  return path.resolve(projectRoot, match[1]);
}

function resolveGitInfoExcludePath(projectRoot: string): string | null {
  const gitDir = resolveGitDir(projectRoot);
  return gitDir ? path.join(gitDir, "info", "exclude") : null;
}

function validateYamlDocument(filePath: string, requiredKeys: string[]): string | null {
  try {
    const parsed = YAML.parse(fs.readFileSync(filePath, "utf8")) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "Expected a YAML object.";
    for (const key of requiredKeys) {
      if (!(key in parsed)) return `Missing required key '${key}'.`;
    }
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function scrubAdeExcludeRule(projectRoot: string): AdeSyncAction | null {
  const excludePath = resolveGitInfoExcludePath(projectRoot);
  if (!excludePath) return null;
  if (!fs.existsSync(excludePath)) return null;
  const raw = fs.readFileSync(excludePath, "utf8");
  const next = withoutAdeRootIgnoreRules(raw);
  if (next === raw) return null;
  fs.writeFileSync(excludePath, next, "utf8");
  return { kind: "scrub_exclude", relativePath: ".git/info/exclude", detail: `Removed stale ${ADE_DIR_NAME} ignore rule.` };
}

/**
 * Appends to the checkout's `.git/info/exclude` each rule `missing` returns
 * for its current lines. False when there is no git dir or nothing to add.
 */
function appendExcludeLines(projectRoot: string, missing: (lines: string[]) => string[], excludePath = resolveGitInfoExcludePath(projectRoot)): boolean {
  if (!excludePath) return false;
  const raw = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, "utf8") : "";
  const additions = missing(raw.split(/\r?\n/));
  if (additions.length === 0) return false;
  fs.mkdirSync(path.dirname(excludePath), { recursive: true });
  const separator = raw.length > 0 && !raw.endsWith("\n") ? "\n" : "";
  fs.writeFileSync(excludePath, `${raw}${separator}${additions.join("\n")}\n`, "utf8");
  return true;
}

/**
 * Keeps a project that shares nothing under its data folder out of git: the
 * folder in use (`.daex/`, or `.ade/` until it moves) goes in the local
 * exclude file, never the committed `.gitignore`.
 */
function ensureAdeLocalExcludeRule(projectRoot: string, adeDir: string): AdeSyncAction | null {
  const name = path.basename(adeDir);
  const added = appendExcludeLines(projectRoot, (lines) => [
    ...(lines.some((line) => isDataFolderIgnoreRule(line, name)) ? [] : [`${name}/`]),
    ...(!lines.some((line) => line.trim() === LEGACY_LINK_EXCLUDE_RULE) && isLegacyAdeLink(projectRoot) ? [LEGACY_LINK_EXCLUDE_RULE] : []),
  ]);
  return added
    ? { kind: "reconcile", relativePath: ".git/info/exclude", detail: `Ignored local-only ${BRAND.NAME} runtime state.` }
    : null;
}

/**
 * DAEX-WINDOW: in a project that shares files under its data folder, only the
 * `.ade` link is excluded locally. The folder's own `.gitignore` covers the
 * rest. Delete with the link.
 */
function ensureLegacyLinkExcludeRule(projectRoot: string): AdeSyncAction | null {
  if (!isLegacyAdeLink(projectRoot)) return null;
  const added = appendExcludeLines(projectRoot, (lines) =>
    lines.some((line) => line.trim() === LEGACY_LINK_EXCLUDE_RULE) ? [] : [LEGACY_LINK_EXCLUDE_RULE]);
  return added
    ? { kind: "reconcile", relativePath: ".git/info/exclude", detail: `Ignored the ${LEGACY_ADE_DIR_NAME} link to ${ADE_DIR_NAME}.` }
    : null;
}

/**
 * The exclude file git reads for this checkout. A linked worktree's git folder
 * names the shared one in `commondir`, and git reads no exclude file from the
 * worktree's own. A submodule, or a repository with a separate git folder, has
 * just the one. Null when there is no repository here.
 */
function sharedGitInfoExcludePath(projectRoot: string): string | null {
  const gitDir = resolveGitMetadataDirectory(projectRoot);
  if (!gitDir) return null;
  const common = path.resolve(gitDir, readTextOrNull(path.join(gitDir, "commondir"))?.trim() ?? "");
  return fs.existsSync(path.join(common, "HEAD")) ? path.join(common, "info", "exclude") : null;
}

/** A worktree of another checkout's repository: git reads no exclude file from its own git folder. */
function isLinkedWorktree(projectRoot: string): boolean {
  const gitDir = resolveGitMetadataDirectory(projectRoot);
  return gitDir !== null && fs.existsSync(path.join(gitDir, "commondir"));
}

/** A repository's exclude rules reach neither through a link nor into a repository of its own. */
const excludeRulesReach = (adeDir: string): boolean =>
  !fs.lstatSync(adeDir).isSymbolicLink() && !fs.existsSync(path.join(adeDir, ".git"));

/**
 * The data folder's ignore rules, kept in the repository's local exclude file:
 * for a project that shares files under the folder but whose `.gitignore`
 * there is missing or is not the one this build writes.
 * An open leaves that file alone, so git still needs these rules to leave
 * DAEX's runtime state out. Spelled as a glob for the same reason as
 * `LEGACY_LINK_EXCLUDE_RULE`. The folder's own `.gitignore` wins over them.
 * False when they are not in place; DAEX then writes its own `.gitignore`.
 */
function ensureDataFolderExcludeRules(projectRoot: string, adeDir: string, actions: AdeSyncAction[], logger?: Logger | null): boolean {
  const excludePath = sharedGitInfoExcludePath(projectRoot);
  if (!excludePath || !excludeRulesReach(adeDir)) return false;
  const folder = `/[.]${path.basename(adeDir).slice(1)}/`;
  const rules = buildAdeGitignore().split("\n")
    .filter((line) => line && !line.startsWith("#"))
    .map((line) => (line === "*" ? `${folder}**` : `!${folder}${line.slice(1)}`));
  try {
    // Only these rules go in the shared file: a plain `.daex/` rule would also
    // hide new shared files in the main checkout, where the folder's
    // `.gitignore` can't undo it.
    if (appendExcludeLines(projectRoot, (lines) => (rules.every((rule) => lines.includes(rule)) ? [] : rules), excludePath)) {
      actions.push({ kind: "reconcile", relativePath: ".git/info/exclude", detail: `Ignored local-only ${BRAND.NAME} runtime state.` });
    }
    return true;
  } catch (error) {
    logger?.warn("ade.project.exclude_rules_failed", { projectRoot, error: getErrorMessage(error) });
    return false;
  }
}

/** The root file is the person's: only the step that shares the folder (`sharing`) changes a tracked one. */
function scrubAdeRootGitignoreRule(projectRoot: string, sharing: boolean): AdeSyncAction | null {
  const gitignorePath = path.join(projectRoot, ".gitignore");
  if (!fs.existsSync(gitignorePath)) return null;
  const raw = fs.readFileSync(gitignorePath, "utf8");
  const next = withoutAdeRootIgnoreRules(raw);
  if (next === raw || (!sharing && repositoryTracks(projectRoot, gitignorePath))) return null;
  fs.writeFileSync(gitignorePath, next, "utf8");
  return { kind: "rewrite", relativePath: ".gitignore", detail: `Removed stale root ${ADE_DIR_NAME} ignore rule.` };
}

function readTextOrNull(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

function ensureDir(dirPath: string, relativePath: string, actions: AdeSyncAction[]): void {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
    actions.push({ kind: "create_dir", relativePath });
  }
}

function ensureFileIfMissing(filePath: string, body: string, relativePath: string, actions: AdeSyncAction[]): void {
  if (fs.existsSync(filePath)) return;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, body, "utf8");
  actions.push({ kind: "create_file", relativePath });
}

/** Moves DAEX's data to its current folders. A path the repository tracks stays where it is. */
function repairLegacyPaths(paths: AdeLayoutPaths, actions: AdeSyncAction[]): void {
  const tracked = (target: string): boolean => repositoryTracks(paths.projectRoot, target);
  const moveIfExists = (sourcePath: string, destinationPath: string, relativePath: string): void => {
    if (sourcePath === destinationPath || !fs.existsSync(sourcePath) || tracked(sourcePath) || tracked(destinationPath)) return;
    fs.mkdirSync(path.dirname(destinationPath), { recursive: true });
    fs.rmSync(destinationPath, { recursive: true, force: true });
    fs.renameSync(sourcePath, destinationPath);
    actions.push({ kind: "move", relativePath, detail: `${path.basename(sourcePath)} -> ${path.relative(path.dirname(destinationPath), destinationPath)}` });
  };
  const deleteIfExists = (targetPath: string, relativePath: string): void => {
    if (!fs.existsSync(targetPath) || tracked(targetPath)) return;
    fs.rmSync(targetPath, { recursive: true, force: true });
    actions.push({ kind: "delete", relativePath });
  };
  moveIfExists(path.join(paths.adeDir, "logs"), paths.logsDir, "transcripts/logs");
  moveIfExists(path.join(paths.adeDir, "chat-transcripts"), paths.chatTranscriptsDir, "transcripts/chat");
  moveIfExists(path.join(paths.adeDir, "chat-sessions"), paths.chatSessionsDir, "cache/chat-sessions");
  moveIfExists(path.join(paths.adeDir, "orchestrator"), paths.orchestratorCacheDir, "cache/orchestrator");
  moveIfExists(path.join(paths.adeDir, "packs"), paths.packsDir, "artifacts/packs");
  moveIfExists(path.join(paths.adeDir, "log-bundles"), paths.logBundlesDir, "artifacts/log-bundles");
  moveIfExists(path.join(paths.adeDir, "github"), paths.githubSecretsDir, "secrets/github");
  moveIfExists(path.join(paths.adeDir, "api-keys.json"), path.join(paths.secretsDir, "api-keys.json"), "secrets/api-keys.json");

  const legacyFiles = fs.existsSync(paths.adeDir) ? fs.readdirSync(paths.adeDir) : [];
  for (const fileName of legacyFiles) {
    if (fileName.startsWith("coordinator-checkpoint-") && fileName.endsWith(".json")) {
      moveIfExists(
        path.join(paths.adeDir, fileName),
        path.join(paths.orchestratorCacheDir, fileName),
        path.join("cache/orchestrator", fileName),
      );
    }
  }

  deleteIfExists(path.join(paths.adeDir, "README.txt"), "README.txt");
  deleteIfExists(path.join(paths.adeDir, ".DS_Store"), ".DS_Store");
  deleteIfExists(path.join(paths.historyDir, ".DS_Store"), "history/.DS_Store");
  deleteIfExists(path.join(paths.logsDir, ".DS_Store"), "transcripts/logs/.DS_Store");
  deleteIfExists(path.join(paths.packsDir, ".DS_Store"), "artifacts/packs/.DS_Store");
}

/** Error codes of a folder the OS does not let this user write to. */
const FOLDER_NOT_WRITABLE_CODES = new Set(["EACCES", "EPERM", "EROFS"]);

/**
 * Whether this user can write to `dirPath`. A folder that is not there counts
 * as writable: nothing refused it. Windows answers `access` for a folder
 * without reading its permissions, so there the check makes and removes an
 * empty folder; only a refusal of that write counts.
 */
function canWriteTo(dirPath: string): boolean {
  try {
    if (process.platform === "win32") {
      fs.rmdirSync(fs.mkdtempSync(path.join(dirPath, ".ade-write-check-")));
    } else {
      fs.accessSync(dirPath, fs.constants.W_OK);
    }
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (process.platform === "win32") return typeof code !== "string" || !FOLDER_NOT_WRITABLE_CODES.has(code);
    return code === "ENOENT";
  }
}

/**
 * Whether the folder itself refuses writes. EACCES and EPERM also come from
 * one file another program holds open (Windows refuses a rename or a delete
 * of a file in use with EPERM), so those codes count only when a write check
 * on the project folder, or on its `.ade` folder, fails too. A read-only
 * volume (EROFS) always counts.
 */
function folderRefusesWrites(code: string, projectRoot: string): boolean {
  if (code === "EROFS") return true;
  return !canWriteTo(projectRoot) || !canWriteTo(resolveAdeLayout(projectRoot).adeDir);
}

/**
 * ADE keeps its project state in `.ade` inside the folder. A folder that
 * belongs to another user, or a read-only volume, refuses that: the person
 * has to change the folder, so say which one and why, and do not report it
 * as a defect. Any other failure is rethrown unchanged.
 */
export function initializeOrRepairAdeProject(projectRoot: string, options: RepairOptions = {}): {
  paths: AdeLayoutPaths;
  cleanup: AdeCleanupResult;
} {
  try {
    return repairAdeProject(projectRoot, options);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (typeof code !== "string" || !FOLDER_NOT_WRITABLE_CODES.has(code)) throw error;
    if (!folderRefusesWrites(code, projectRoot)) throw error;
    throw new AdeExpectedError(
      `${BRAND.NAME} can't write to this folder: ${projectRoot}. It belongs to another user or is read-only (${code}). `
        + "Change the owner or the permissions of the folder, then open it again.",
      "environment",
      { cause: error },
    );
  }
}

function repairAdeProject(projectRoot: string, options: RepairOptions): {
  paths: AdeLayoutPaths;
  cleanup: AdeCleanupResult;
} {
  let paths = resolveAdeLayout(projectRoot);
  const actions: AdeSyncAction[] = [];
  const createdNow = !fs.existsSync(paths.adeDir);
  fs.mkdirSync(paths.adeDir, { recursive: true });
  // DAEX-WINDOW: a project new to `.daex` gets the `.ade` link too, so an
  // older DAEX that opens it shares this data instead of starting its own.
  const linked = ensureLegacyAdeDirLink({ parentDir: projectRoot, kind: "project", logger: options.logger });
  const legacyPath = path.join(projectRoot, LEGACY_ADE_DIR_NAME);
  if (!linked && createdNow && path.basename(paths.adeDir) === ADE_DIR_NAME && !fs.existsSync(legacyPath)) {
    // A volume that cannot hold a link (FAT, exFAT): a new project stays on
    // the old name, where every build and every `.ade` path agree. DAEX-WINDOW:
    // delete this fallback with the link.
    fs.rmdirSync(paths.adeDir);
    fs.mkdirSync(legacyPath, { recursive: true });
    forgetResolvedAdeDirs();
    forgetResolvedAdeLayouts();
    paths = resolveAdeLayout(projectRoot);
  }
  const mode = options.mode ?? "auto";
  const shouldRepairSharedScaffold = mode === "shared" || (mode === "auto" && hasSharedAdeScaffold(paths));
  const gitignorePath = path.join(paths.adeDir, ".gitignore");
  const ignoreFile = readTextOrNull(gitignorePath);
  const ignoreFileIsOwn = ignoreFile?.replace(/\r\n/g, "\n") === buildAdeGitignore();
  const writeOwnIgnoreFile = (): void => {
    if (ignoreFileIsOwn) return;
    fs.writeFileSync(gitignorePath, buildAdeGitignore(), "utf8");
    actions.push({ kind: ignoreFile === null ? "create_file" : "rewrite", relativePath: ".gitignore" });
  };

  if (shouldRepairSharedScaffold) {
    const scrubAction = scrubAdeExcludeRule(projectRoot);
    if (scrubAction) actions.push(scrubAction);
    const scrubRootGitignoreAction = scrubAdeRootGitignoreRule(projectRoot, mode === "shared");
    if (scrubRootGitignoreAction) actions.push(scrubRootGitignoreAction);
    const linkExcludeAction = ensureLegacyLinkExcludeRule(projectRoot);
    if (linkExcludeAction) actions.push(linkExcludeAction);
  } else {
    // Git reads no exclude file of a linked worktree's own, and the one it reads is the main checkout's too.
    const linkedWorktree = isLinkedWorktree(projectRoot);
    const localExcludeAction = linkedWorktree ? null : ensureAdeLocalExcludeRule(projectRoot, paths.adeDir);
    if (localExcludeAction) actions.push(localExcludeAction);
    const excluded = !linkedWorktree && excludeRulesReach(paths.adeDir);
    if (resolveGitMetadataDirectory(projectRoot) && gitWouldShowSecrets(projectRoot, paths.adeDir, excluded)) writeOwnIgnoreFile();
  }

  for (const entry of ADE_LAYOUT_DEFINITIONS) {
    const absolutePath = path.join(paths.adeDir, entry.relativePath);
    if (entry.pathType === "directory" && (shouldRepairSharedScaffold || entry.kind === "ignored")) {
      ensureDir(absolutePath, entry.relativePath, actions);
    }
  }

  if (shouldRepairSharedScaffold) {
    // Opening a project changes nothing git shows: a `.gitignore` the
    // repository tracks stays as it is, and a missing one is not made. The
    // person's keys come first: DAEX writes its own when nothing else hides them.
    const leaveIt = !ignoreFileIsOwn && ((ignoreFile === null && mode !== "shared") || repositoryTracks(projectRoot, gitignorePath));
    // A linked worktree reads the main checkout's exclude file, so DAEX writes nothing there when the
    // folder's own `.gitignore` hides everything. Git reads no rules from one that is a link.
    const hidesAll = isLinkedWorktree(projectRoot) && ignoreFile !== null && hidesAllState(ignoreFile)
      && !fs.lstatSync(gitignorePath).isSymbolicLink();
    const hidden = leaveIt
      && (hidesAll || !gitWouldShowSecrets(projectRoot, paths.adeDir, ensureDataFolderExcludeRules(projectRoot, paths.adeDir, actions, options.logger)));
    if (!hidden) writeOwnIgnoreFile();
  }
  if (mode === "shared") {
    // No `ade.yaml`. The committed shared config is retired: projectConfigService
    // carries any legacy file over into local config once and never reads it
    // again.
    const identityPath = path.join(paths.ctoDir, "identity.yaml");
    if (!gitWouldShow(projectRoot, identityPath)) {
      ensureFileIfMissing(identityPath, defaultCtoIdentityYaml(), "cto/identity.yaml", actions);
    }
    for (const relativePath of TRACKED_PLACEHOLDER_PATHS) {
      ensureFileIfMissing(path.join(paths.adeDir, relativePath), "", relativePath, actions);
    }
  }

  repairLegacyPaths(paths, actions);

  ensureDir(paths.logsDir, "transcripts/logs", actions);
  ensureDir(paths.testLogsDir, "transcripts/logs/tests", actions);
  ensureDir(paths.chatSessionsDir, "cache/chat-sessions", actions);
  ensureDir(paths.chatTranscriptsDir, "transcripts/chat", actions);
  ensureDir(paths.orchestratorCacheDir, "cache/orchestrator", actions);
  ensureDir(paths.packsDir, "artifacts/packs", actions);
  ensureDir(paths.logBundlesDir, "artifacts/log-bundles", actions);
  ensureDir(paths.githubSecretsDir, "secrets/github", actions);

  options.logger?.info?.("ade.project.repaired", {
    projectRoot,
    actions: actions.length,
  });

  return {
    paths,
    cleanup: {
      changed: actions.length > 0,
      actions,
    },
  };
}

export function ensureSharedAdeProjectScaffold(projectRoot: string, options: RepairOptions = {}): AdeCleanupResult {
  return initializeOrRepairAdeProject(projectRoot, { ...options, mode: "shared" }).cleanup;
}

export function createAdeProjectService(args: AdeProjectServiceArgs) {
  const repair = initializeOrRepairAdeProject(args.projectRoot, { logger: args.logger });
  const logIntegrityService: LogIntegrityService = createLogIntegrityService({ logger: args.logger });

  const scanSecrets = (): AdeHealthIssue[] => {
    const issues: AdeHealthIssue[] = [];
    const trackedFiles = ADE_LAYOUT_DEFINITIONS
      .filter((candidate) => candidate.kind === "tracked")
      .flatMap((entry) => walkFiles(path.join(repair.paths.adeDir, entry.relativePath)));
    for (const absolutePath of trackedFiles) {
      if (!fs.existsSync(absolutePath) || !fs.statSync(absolutePath).isFile()) continue;
      const relativePath = path.relative(repair.paths.adeDir, absolutePath);
      if (!isTrackedAdeFile(relativePath)) continue;
      const raw = fs.readFileSync(absolutePath, "utf8");
      for (const pattern of SECRET_PATTERNS) {
        if (pattern.regex.test(raw)) {
          issues.push({
            code: pattern.code,
            severity: "warning",
            message: pattern.message,
            relativePath,
          });
        }
      }
    }
    return issues;
  };

  const validateIdentityFiles = (): AdeHealthIssue[] => {
    const issues: AdeHealthIssue[] = [];
    const identityPath = path.join(repair.paths.ctoDir, "identity.yaml");
    if (!fs.existsSync(identityPath)) return issues;
    const ctoIdentityError = validateYamlDocument(identityPath, ["name", "updatedAt"]);
    if (ctoIdentityError) {
      issues.push({
        code: "cto-identity-invalid",
        severity: "warning",
        message: `cto/identity.yaml: ${ctoIdentityError}`,
        relativePath: "cto/identity.yaml",
      });
    }
    return issues;
  };

  const validatePaths = (): AdePathEntry[] => {
    return ADE_LAYOUT_DEFINITIONS.map((entry) => {
      const absolutePath = path.join(repair.paths.adeDir, entry.relativePath);
      return {
        relativePath: entry.relativePath,
        absolutePath,
        kind: entry.kind,
        pathType: entry.pathType,
        exists: fs.existsSync(absolutePath),
        notes: entry.notes,
      };
    });
  };

  const runIntegrityCheck = (): AdeCleanupResult => {
    const actions: AdeSyncAction[] = [];
    args.ctoStateService?.getSnapshot?.();
    const jsonlTargets = [
      path.join(repair.paths.ctoDir, "sessions.jsonl"),
    ];
    if (fs.existsSync(repair.paths.agentsDir)) {
      for (const slug of fs.readdirSync(repair.paths.agentsDir)) {
        const sessionsPath = path.join(repair.paths.agentsDir, slug, "sessions.jsonl");
        if (fs.existsSync(sessionsPath)) jsonlTargets.push(sessionsPath);
      }
    }
    for (const filePath of jsonlTargets) {
      const result = logIntegrityService.normalizeJsonlFile(filePath);
      if (result.changed) {
        actions.push({
          kind: "truncate_jsonl",
          relativePath: path.relative(repair.paths.adeDir, filePath),
          detail: `Normalized ${result.count} JSONL entr${result.count === 1 ? "y" : "ies"}.`,
        });
      }
    }
    return { changed: actions.length > 0, actions };
  };

  const clearLocalData = (options: ClearLocalAdeDataArgs = {}): ClearLocalAdeDataResult => {
    const clearedAt = new Date().toISOString();
    const deletedPaths: string[] = [];

    const rmrf = (absPath: string) => {
      const resolved = path.resolve(absPath);
      const allowedRoot = path.resolve(repair.paths.adeDir) + path.sep;
      if (!resolved.startsWith(allowedRoot)) {
        throw new Error(`Refusing to delete outside the ${path.basename(repair.paths.adeDir)} directory`);
      }
      if (!fs.existsSync(resolved)) return;
      fs.rmSync(resolved, { recursive: true, force: true });
      deletedPaths.push(resolved);
    };

    if (options.packs) {
      const artifactIdsUnderArtifactsDir = (() => {
        try {
          const rows = args.db.all<{ id: string; uri: string }>(
            "select id, uri from computer_use_artifacts where project_id = ? and storage_kind = 'file'",
            [args.projectId],
          );
          return rows.flatMap((row) => {
            const rawUri = typeof row.uri === "string" ? row.uri.trim() : "";
            if (!rawUri || /^https?:\/\//i.test(rawUri)) return [];
            let candidate = rawUri;
            try {
              if (/^ade-artifact:\/\/project(?:\/|$)/i.test(candidate)) {
                candidate = decodeURIComponent(new URL(candidate).pathname.replace(/^\/+/, ""));
              } else if (/^file:\/\//i.test(candidate)) {
                candidate = fileURLToPath(candidate);
              }
              const absolute = path.resolve(
                path.isAbsolute(candidate) ? candidate : path.join(args.projectRoot, candidate),
              );
              resolvePathWithinRoot(repair.paths.artifactsDir, absolute, { allowMissing: true });
              return [row.id];
            } catch {
              return [];
            }
          });
        } catch (error) {
          args.logger?.warn("ade.project.clear_local_data.artifact_scope_failed", {
            error: error instanceof Error ? error.message : String(error),
          });
          throw new Error(`Could not safely identify proof records stored under ${path.basename(repair.paths.adeDir)}/artifacts.`);
        }
      })();
      rmrf(repair.paths.artifactsDir);
      // Removing `.ade/artifacts` without the rows leaves every proof record
      // pointing at bytes that no longer exist. Delete only records whose
      // canonical file path was inside that removed root; attachment-backed
      // records remain valid because `.ade/attachments` is managed separately.
      if (artifactIdsUnderArtifactsDir.length) {
        const placeholders = artifactIdsUnderArtifactsDir.map(() => "?").join(", ");
        try {
          args.db.run("begin immediate");
          args.db.run(
            `delete from computer_use_artifact_links where artifact_id in (${placeholders})`,
            artifactIdsUnderArtifactsDir,
          );
          args.db.run(
            `delete from computer_use_artifacts where project_id = ? and id in (${placeholders})`,
            [args.projectId, ...artifactIdsUnderArtifactsDir],
          );
          args.db.run("commit");
        } catch (error) {
          try {
            args.db.run("rollback");
          } catch {
            // Surface the original row-cleanup failure.
          }
          args.logger?.warn("ade.project.clear_local_data.artifact_rows_failed", {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
    if (options.logs) rmrf(repair.paths.logsDir);
    if (options.transcripts) rmrf(repair.paths.transcriptsDir);

    return { deletedPaths, clearedAt };
  };

  const getSnapshot = (): AdeProjectSnapshot => {
    const configSnapshot = args.projectConfigService.get();
    const configValidation = configSnapshot.validation;
    const health: AdeHealthIssue[] = [];
    for (const issue of configValidation.issues) {
      health.push({
        code: "config-validation",
        severity: configValidation.ok ? "info" : "warning",
        message: `${issue.path}: ${issue.message}`,
        relativePath: issue.path,
      });
    }
    if (!fs.existsSync(repair.paths.secretConfigPath)) {
      const configBodies = [repair.paths.sharedConfigPath, repair.paths.localConfigPath]
        .filter((candidate) => fs.existsSync(candidate))
        .map((candidate) => fs.readFileSync(candidate, "utf8"));
      if (configBodies.some((body) => body.includes("secretRef:"))) {
        health.push({
          code: "missing-secret-config",
          severity: "warning",
          message: `Config references secret values, but ${path.basename(repair.paths.adeDir)}/local.secret.yaml is missing.`,
          relativePath: "local.secret.yaml",
        });
      }
    }
    health.push(...scanSecrets());
    health.push(...validateIdentityFiles());
    return {
      rootPath: args.projectRoot,
      adeDir: repair.paths.adeDir,
      lastCheckedAt: new Date().toISOString(),
      entries: validatePaths(),
      health,
      cleanup: repair.cleanup,
      config: {
        sharedPath: repair.paths.sharedConfigPath,
        localPath: repair.paths.localConfigPath,
        secretPath: repair.paths.secretConfigPath,
        trust: {
          sharedHash: configSnapshot.trust?.sharedHash ?? "",
          localHash: configSnapshot.trust?.localHash ?? "",
        },
      },
    };
  };

  return {
    paths: repair.paths,
    getSnapshot,
    initializeOrRepair: () => initializeOrRepairAdeProject(args.projectRoot, { logger: args.logger, mode: "shared" }).cleanup,
    runIntegrityCheck,
    clearLocalData,
    logIntegrityService,
  };
}

export type AdeProjectService = ReturnType<typeof createAdeProjectService>;
