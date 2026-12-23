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
  resolveAdeLayout,
  type AdeLayoutPaths,
} from "../../../shared/adeLayout";
import { AdeExpectedError } from "../../../shared/expectedError";
import type { Logger } from "../logging/logger";
import { isWithinDir, resolvePathWithinRoot } from "../shared/utils";
import { createLogIntegrityService, type LogIntegrityService } from "./logIntegrityService";
import { BRAND } from "../../../shared/brand";
import { ADE_DIR_NAME, ADE_DIR_NAMES, LEGACY_ADE_DIR_NAME, forgetResolvedAdeDirs, lstatOrNull } from "../../../shared/adeDirNames";
import { findCheckout } from "../config/dataFolderCheck";
import { ensureLegacyAdeDirLink } from "./adeDirMigration";
import { sharedGitDirOf } from "./worktreeParent";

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
      paths?: { localPath: string };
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

/**
 * The data folder's own `.gitignore` in a project that shares nothing, where
 * the local exclude file is not enough: other projects use it too (a linked
 * worktree, a folder of a larger repository), there is none yet, or the
 * repository's own `.gitignore` wins over it. It ignores itself too.
 */
const IGNORE_ALL = "*\n";

const SHARED_SCAFFOLD_DIRS = [
  "templates",
  "skills",
  path.join("workflows", "linear"),
  "project-icons",
];

/** Whether `line` is an ignore rule for the data folder named `name` (`.daex` or `.ade`). */
function isDataFolderIgnoreRule(line: string, name: string): boolean {
  const trimmed = line.trim();
  return trimmed === name
    || trimmed === `${name}/`
    || trimmed === `${name}/*`
    || trimmed === `${name}/**`
    || trimmed === `/${name}`
    || trimmed === `/${name}/`
    || trimmed === `/${name}/*`
    || trimmed === `/${name}/**`;
}

/** An ignore rule for either data folder name (DAEX-TRACKED-ADE: a project that keeps `.ade` has `.ade` rules). */
function isAdeRootIgnoreRule(line: string): boolean {
  return isDataFolderIgnoreRule(line, ADE_DIR_NAME) || isDataFolderIgnoreRule(line, LEGACY_ADE_DIR_NAME);
}

/**
 * The local exclude line that hides a data folder name that is a link: `.ade`
 * to `.daex` (macOS and Linux list a symlink as a new file), or a folder a
 * person keeps on another disk. A rule that ends in a slash skips links.
 * Spelled as a glob so no scrubber, this build's or an older one's, reads it
 * as a stale folder rule and removes it. `prefix`: the project's folder from
 * the top of the checkout.
 */
const linkIgnoreRule = (prefix: string, name: string): string => `/${prefix.replace(/[\\*?[]/g, "\\$&")}[.]${name.slice(1)}`;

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
    // A link can lead back here, and what it leads to is not a file of this folder.
    if (!entry.isSymbolicLink()) out.push(...walkFiles(path.join(rootPath, entry.name)));
  }
  return out;
}

function hasAnyFile(rootPath: string): boolean {
  if (!fs.existsSync(rootPath)) return false;
  const stat = fs.statSync(rootPath);
  if (stat.isFile()) return true;
  if (!stat.isDirectory()) return false;
  for (const entry of fs.readdirSync(rootPath, { withFileTypes: true })) {
    if (entry.isSymbolicLink() || hasAnyFile(path.join(rootPath, entry.name))) return true;
  }
  return false;
}

function hasSharedAdeScaffold(paths: AdeLayoutPaths): boolean {
  for (const relativePath of SHARED_SCAFFOLD_FILES) {
    const filePath = path.join(paths.adeDir, relativePath);
    if (fs.existsSync(filePath) && fs.readFileSync(filePath, "utf8") !== IGNORE_ALL) return true;
  }
  for (const relativePath of SHARED_SCAFFOLD_DIRS) {
    if (hasAnyFile(path.join(paths.adeDir, relativePath))) return true;
  }
  return false;
}

/**
 * The local ignore rules git reads for this project: those of the checkout it
 * is in, which a linked worktree shares with its repository. `prefix`: the
 * project's folder from the top of the checkout. `own`: the rules are for this
 * project alone.
 */
function findLocalExclude(projectRoot: string): { file: string; prefix: string; own: boolean; inProject: boolean } | null {
  const checkout = findCheckout(projectRoot);
  // One whose HEAD this user can't read is no use to git here, and not theirs to write to.
  if (!checkout || !fs.existsSync(path.join(checkout.gitDir, "HEAD"))) return null;
  const { root, gitDir, prefix } = checkout;
  const common = sharedGitDirOf(gitDir);
  return {
    file: path.join(common, "info", "exclude"),
    prefix,
    own: !prefix && common === gitDir,
    inProject: isWithinDir(root, common),
  };
}

/** Takes the lines `isOurs` picks out of an exclude file. Whether there were any. */
function dropExcludeLines(file: string, isOurs: (line: string) => boolean): boolean {
  if (!fs.existsSync(file)) return false;
  const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
  const kept = lines.filter((line) => !isOurs(line.trim()));
  if (kept.length === lines.length) return false;
  while (kept.length > 0 && kept[kept.length - 1]?.trim() === "") kept.pop();
  fs.writeFileSync(file, kept.length > 0 ? `${kept.join("\n")}\n` : "", "utf8");
  return true;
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
  const exclude = findLocalExclude(projectRoot);
  if (!exclude?.own || !dropExcludeLines(exclude.file, isAdeRootIgnoreRule)) return null;
  return { kind: "scrub_exclude", relativePath: ".git/info/exclude", detail: `Removed stale ${ADE_DIR_NAME} ignore rule.` };
}

/** For a computer that DAEX is taken off: every rule it added for this project. */
export function removeDataFolderIgnoreRules(projectRoot: string): boolean {
  const exclude = findLocalExclude(projectRoot);
  if (!exclude) return false;
  const ours = ADE_DIR_NAMES.map((name) => linkIgnoreRule(exclude.prefix, name));
  return dropExcludeLines(exclude.file, (line) => (exclude.own && isAdeRootIgnoreRule(line)) || ours.includes(line));
}

/**
 * Keeps the data folder out of git, so that "commit all" leaves DAEX's private
 * files alone: in the local exclude file when that is the project's own, by
 * `IGNORE_ALL` otherwise, never in the committed `.gitignore`. In a project
 * that shares files under it (`shared`), the folder's own `.gitignore` does
 * that, and only a link is excluded here.
 */
function ensureLocalIgnoreRules(projectRoot: string, adeDir: string, shared: boolean, actions: AdeSyncAction[]): void {
  const exclude = findLocalExclude(projectRoot);
  const hasOwn = exclude?.own ?? false;
  if (!shared && !hasOwn) ensureFileIfMissing(path.join(adeDir, ".gitignore"), IGNORE_ALL, ".gitignore", actions);
  if (!exclude || /[\r\n]/.test(exclude.prefix)) return;
  const { file, prefix, inProject } = exclude;
  const name = path.basename(adeDir);
  try {
    const raw = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    const lines = raw.split(/\r?\n/).map((line) => line.trim());
    const missing = [
      ...(shared || !hasOwn || lines.some((line) => isDataFolderIgnoreRule(line, name)) ? [] : [`${name}/`]),
      ...ADE_DIR_NAMES.filter((entry) => lstatOrNull(path.join(projectRoot, entry))?.isSymbolicLink()).map((entry) => linkIgnoreRule(prefix, entry)),
    ].filter((rule) => !lines.includes(rule));
    if (missing.length === 0) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${raw}${raw && !raw.endsWith("\n") ? "\n" : ""}${missing.join("\n")}\n`, "utf8");
  } catch (error) {
    // A repository elsewhere can belong to someone else; the project's own folder is what has to be writable.
    if (inProject) throw error;
    return;
  }
  actions.push({ kind: "reconcile", relativePath: ".git/info/exclude", detail: `Ignored local-only ${BRAND.NAME} runtime state.` });
}

/**
 * For an open project whose rules are gone or no longer enough: git was set up
 * in it, a pull brought another `.gitignore`, or the repository has a rule
 * that shows the folder again.
 */
export function keepDataFolderOutOfGit(projectRoot: string): void {
  const paths = resolveAdeLayout(projectRoot);
  const shared = hasSharedAdeScaffold(paths);
  ensureFile(path.join(paths.adeDir, ".gitignore"), shared ? buildAdeGitignore() : IGNORE_ALL, ".gitignore", []);
  ensureLocalIgnoreRules(projectRoot, paths.adeDir, shared, []);
}

function scrubAdeRootGitignoreRule(projectRoot: string): AdeSyncAction | null {
  const gitignorePath = path.join(projectRoot, ".gitignore");
  if (!fs.existsSync(gitignorePath)) return null;
  const raw = fs.readFileSync(gitignorePath, "utf8");
  const nextLines = raw
    .split(/\r?\n/)
    .filter((line) => !isAdeRootIgnoreRule(line));
  while (nextLines.length > 0 && nextLines[nextLines.length - 1]?.trim() === "") {
    nextLines.pop();
  }
  const next = `${nextLines.join("\n")}\n`;
  if (next === raw) return null;
  fs.writeFileSync(gitignorePath, next, "utf8");
  return { kind: "rewrite", relativePath: ".gitignore", detail: `Removed stale root ${ADE_DIR_NAME} ignore rule.` };
}

function ensureDir(dirPath: string, relativePath: string, actions: AdeSyncAction[]): void {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
    actions.push({ kind: "create_dir", relativePath });
  }
}

function ensureFile(filePath: string, body: string, relativePath: string, actions: AdeSyncAction[]): void {
  if (!fs.existsSync(filePath)) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, body, "utf8");
    actions.push({ kind: "create_file", relativePath });
    return;
  }
  const existing = fs.readFileSync(filePath, "utf8");
  if (existing !== body) {
    fs.writeFileSync(filePath, body, "utf8");
    actions.push({ kind: "rewrite", relativePath });
  }
}

function ensureFileIfMissing(filePath: string, body: string, relativePath: string, actions: AdeSyncAction[]): void {
  if (fs.existsSync(filePath)) return;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, body, "utf8");
  actions.push({ kind: "create_file", relativePath });
}

function moveIfExists(sourcePath: string, destinationPath: string, relativePath: string, actions: AdeSyncAction[]): void {
  if (!fs.existsSync(sourcePath) || sourcePath === destinationPath) return;
  fs.mkdirSync(path.dirname(destinationPath), { recursive: true });
  fs.rmSync(destinationPath, { recursive: true, force: true });
  fs.renameSync(sourcePath, destinationPath);
  actions.push({ kind: "move", relativePath, detail: `${path.basename(sourcePath)} -> ${path.relative(path.dirname(destinationPath), destinationPath)}` });
}

function deleteIfExists(targetPath: string, relativePath: string, actions: AdeSyncAction[]): void {
  if (!fs.existsSync(targetPath)) return;
  fs.rmSync(targetPath, { recursive: true, force: true });
  actions.push({ kind: "delete", relativePath });
}

function repairLegacyPaths(paths: AdeLayoutPaths, actions: AdeSyncAction[]): void {
  moveIfExists(path.join(paths.adeDir, "logs"), paths.logsDir, "transcripts/logs", actions);
  moveIfExists(path.join(paths.adeDir, "chat-transcripts"), paths.chatTranscriptsDir, "transcripts/chat", actions);
  moveIfExists(path.join(paths.adeDir, "chat-sessions"), paths.chatSessionsDir, "cache/chat-sessions", actions);
  moveIfExists(path.join(paths.adeDir, "orchestrator"), paths.orchestratorCacheDir, "cache/orchestrator", actions);
  moveIfExists(path.join(paths.adeDir, "packs"), paths.packsDir, "artifacts/packs", actions);
  moveIfExists(path.join(paths.adeDir, "log-bundles"), paths.logBundlesDir, "artifacts/log-bundles", actions);
  moveIfExists(path.join(paths.adeDir, "github"), paths.githubSecretsDir, "secrets/github", actions);
  moveIfExists(path.join(paths.adeDir, "api-keys.json"), path.join(paths.secretsDir, "api-keys.json"), "secrets/api-keys.json", actions);

  const legacyFiles = fs.existsSync(paths.adeDir) ? fs.readdirSync(paths.adeDir) : [];
  for (const fileName of legacyFiles) {
    if (fileName.startsWith("coordinator-checkpoint-") && fileName.endsWith(".json")) {
      moveIfExists(
        path.join(paths.adeDir, fileName),
        path.join(paths.orchestratorCacheDir, fileName),
        path.join("cache/orchestrator", fileName),
        actions
      );
    }
  }

  deleteIfExists(path.join(paths.adeDir, ".DS_Store"), ".DS_Store", actions);
  deleteIfExists(path.join(paths.historyDir, ".DS_Store"), "history/.DS_Store", actions);
  deleteIfExists(path.join(paths.logsDir, ".DS_Store"), "transcripts/logs/.DS_Store", actions);
  deleteIfExists(path.join(paths.packsDir, ".DS_Store"), "artifacts/packs/.DS_Store", actions);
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

  if (shouldRepairSharedScaffold) {
    const scrubAction = scrubAdeExcludeRule(projectRoot);
    if (scrubAction) actions.push(scrubAction);
    const scrubRootGitignoreAction = scrubAdeRootGitignoreRule(projectRoot);
    if (scrubRootGitignoreAction) actions.push(scrubRootGitignoreAction);
  }
  ensureLocalIgnoreRules(projectRoot, paths.adeDir, shouldRepairSharedScaffold, actions);

  for (const entry of ADE_LAYOUT_DEFINITIONS) {
    const absolutePath = path.join(paths.adeDir, entry.relativePath);
    if (entry.pathType === "directory" && (shouldRepairSharedScaffold || entry.kind === "ignored")) {
      ensureDir(absolutePath, entry.relativePath, actions);
    }
  }

  if (shouldRepairSharedScaffold) {
    ensureFile(path.join(paths.adeDir, ".gitignore"), buildAdeGitignore(), ".gitignore", actions);
    // No `ade.yaml`. The committed shared config is retired: projectConfigService
    // no longer reads it, carries any legacy file over into local config once,
    // and deletes it. Recreating it here would resurrect a deleted file.
    ensureFileIfMissing(path.join(paths.ctoDir, "identity.yaml"), defaultCtoIdentityYaml(), "cto/identity.yaml", actions);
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
    // The person's settings are elsewhere when the repository has its own `local.yaml`.
    const localPath = configSnapshot.paths?.localPath ?? repair.paths.localConfigPath;
    if (!fs.existsSync(repair.paths.secretConfigPath)) {
      const configBodies = [repair.paths.sharedConfigPath, localPath]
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
        localPath,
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
