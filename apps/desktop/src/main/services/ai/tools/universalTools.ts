import { executableTool as tool, type ExecutableTool as Tool } from "./executableTool";
import { z } from "zod";
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createReadFileRangeTool } from "./readFileRange";
import { createGrepSearchTool } from "./grepSearch";
import { createGlobSearchTool } from "./globSearch";
import { webFetchTool } from "./webFetch";
import { webSearchTool } from "./webSearch";
import type { AgentChatApprovalDecision, AgentChatEvent, PendingInputKind, WorkerSandboxConfig } from "../../../../shared/types";
import { OPTION_PREVIEW_TOOL_DESCRIPTION } from "../../../../shared/questionOptions";
import { DEFAULT_WORKER_SANDBOX_CONFIG } from "./workerSandboxDefaults";
import {
  getErrorMessage,
  isEnoentError,
  isWithinDir,
  isForeignUncPath,
  isWindowsUncLikePath,
  resolvePathWithinRoot,
  type DirtyFileTextLookup,
} from "../../shared/utils";
import { GIT_CONFIG_OVERRIDE_ARGS, GIT_NO_PROMPT_ENV, GIT_READ_ENV } from "../../git/gitReadEnv";
import { branchNameFromHeadRef } from "../../git/gitRefs";
import { ADE_DIR_NAMES } from "../../../../shared/adeDirNames";

/** The env and leading options ADE's own git runner uses, for the tools that spawn git directly. */
const toolGitEnv = (): NodeJS.ProcessEnv => ({ ...process.env, ...GIT_READ_ENV, ...GIT_NO_PROMPT_ENV });
const toolGitArgs = (args: string[]): string[] => [...GIT_CONFIG_OVERRIDE_ARGS, ...args];

const execFileAsync = promisify(execFile);

export type PermissionMode = "plan" | "edit" | "full-auto";

export type AskUserToolOption = {
  label: string;
  value?: string;
  description?: string;
  recommended?: boolean;
  preview?: string;
  previewFormat?: "markdown" | "html";
};

export type AskUserToolQuestion = {
  id?: string;
  header?: string;
  question: string;
  options?: AskUserToolOption[];
  multiSelect?: boolean;
  allowsFreeform?: boolean;
  isSecret?: boolean;
  defaultAssumption?: string | null;
  impact?: string | null;
};

export type AskUserToolInput = {
  question?: string;
  title?: string;
  body?: string;
  questions?: AskUserToolQuestion[];
  pendingInputKind?: PendingInputKind;
  providerMetadata?: Record<string, unknown>;
};

export type AskUserToolResult = {
  answer: string;
  answers?: Record<string, string[]>;
  responseText?: string | null;
  decision?: string;
  error?: string;
};

export type TodoToolItem = Extract<AgentChatEvent, { type: "todo_update" }>["items"][number];

/** Mirrors the `cto_memory` tag vocabulary; see ctoMemoryService. */
export type RecordDiscoveryToolInput = {
  fact: string;
  tags?: {
    lane?: string;
    pr?: string | number;
    path?: string;
    topic?: string;
  };
};

export interface UniversalToolSetOptions {
  permissionMode: PermissionMode;
  /** Callback invoked when askUser tool is called; must return the user's response */
  onAskUser?: (input: AskUserToolInput) => Promise<string | AskUserToolResult>;
  /** Optional callback for TodoWrite/TodoRead session state in interactive chat sessions. */
  onTodoUpdate?: (items: TodoToolItem[]) => void;
  getTodoItems?: () => TodoToolItem[];
  /**
   * Optional sink for `recordDiscovery`. Absent when the worker has no project
   * behind it (bare tool-set construction, tests), in which case the tool tells
   * the model so rather than silently swallowing the finding.
   */
  onRecordDiscovery?: (input: RecordDiscoveryToolInput) => { saved: boolean; fact: string };
  /** Optional callback for ADE-managed tool approvals in interactive chat sessions. */
  onApprovalRequest?: (request: ToolApprovalRequest) => Promise<ToolApprovalResult>;
  /** Where the write tools may write. */
  sandboxConfig?: WorkerSandboxConfig;
  /** Prefer unsaved Files-tab editor buffers over on-disk content for readFile. */
  getDirtyFileTextForPath?: DirtyFileTextLookup;
}

// ── Plan approval ──────────────────────────────────────────────

type ToolApprovalRequest = {
  category: "exitPlanMode";
  description: string;
  detail?: unknown;
};

type ToolApprovalResult = {
  approved: boolean;
  decision?: AgentChatApprovalDecision;
  reason?: string | null;
};

// ── Worker sandbox enforcement ──────────────────────────────────────

type ProtectedPattern = { re: RegExp; src: string };

/** Compiled once per config, not on every write. */
const protectedPatternsCache = new WeakMap<WorkerSandboxConfig, ProtectedPattern[]>();

function protectedPatternsOf(config: WorkerSandboxConfig): ProtectedPattern[] {
  const cached = protectedPatternsCache.get(config);
  if (cached) return cached;
  const compiled = config.protectedFiles.map((p) => ({ re: new RegExp(p, "i"), src: p }));
  protectedPatternsCache.set(config, compiled);
  return compiled;
}

function resolveAllowedWriteRoots(cwd: string, sandboxConfig?: WorkerSandboxConfig, pathApi: SandboxPathApi = getSandboxPathApi(cwd)): string[] {
  const roots = new Set<string>([pathApi.resolve(cwd)]);
  if (sandboxConfig?.allowedPaths) {
    for (const allowedPath of sandboxConfig.allowedPaths) {
      if (typeof allowedPath !== "string" || allowedPath.trim().length === 0) continue;
      roots.add(pathApi.resolve(cwd, allowedPath));
    }
  }
  return [...roots];
}

type SandboxPathApi = typeof path | typeof path.win32;

function isWindowsPathLike(value: string): boolean {
  const trimmed = value.trim();
  return (
    /^[a-zA-Z]:$/.test(trimmed) ||
    /(?:^|[\s"'`(=])[a-zA-Z]:[\\/]/.test(value) ||
    trimmed.startsWith("\\\\")
  );
}

function getSandboxPathApi(cwd: string, commandOrPath = ""): SandboxPathApi {
  return process.platform === "win32" || isWindowsPathLike(cwd) || isWindowsPathLike(commandOrPath)
    ? path.win32
    : path;
}

function isWithinDirForPathApi(pathApi: SandboxPathApi, root: string, candidate: string): boolean {
  const normalizedRoot = pathApi === path.win32 ? root.toLowerCase() : root;
  const normalizedCandidate = pathApi === path.win32 ? candidate.toLowerCase() : candidate;
  const rel = pathApi.relative(normalizedRoot, normalizedCandidate);
  return rel === "" || (!rel.startsWith("..") && !pathApi.isAbsolute(rel));
}

function canonicalizePathForContainment(absPath: string, pathApi: SandboxPathApi = getSandboxPathApi(absPath)): string {
  const resolved = pathApi.resolve(absPath);
  if (pathApi === path.win32 && process.platform !== "win32") {
    return resolved;
  }
  // A UNC path (`\\host\share`, `\\?\UNC\host\share`) is never opened:
  // realpath would connect to that host over SMB, which can send this user's
  // NTLM credentials to it.
  if (pathApi === path.win32 && isWindowsUncLikePath(resolved)) {
    return resolved;
  }
  try {
    return fs.realpathSync(resolved);
  } catch (error) {
    if (!isEnoentError(error)) {
      throw error;
    }
  }

  const parent = pathApi.dirname(resolved);
  if (parent === resolved) {
    return resolved;
  }
  return pathApi.join(canonicalizePathForContainment(parent, pathApi), pathApi.basename(resolved));
}

function toPortablePath(value: string): string {
  return value.replace(/\\/g, "/");
}

function matchesProtectedPathPattern(
  pattern: ProtectedPattern,
  cwd: string,
  filePath: string,
  targetPath: string,
  pathApi: SandboxPathApi = getSandboxPathApi(cwd, filePath),
): boolean {
  const resolvedCwd = pathApi.resolve(cwd);
  const normalizedRaw = normalizePathToken(filePath);
  const normalizedTarget = toPortablePath(targetPath);
  const relativeTarget = toPortablePath(pathApi.relative(resolvedCwd, targetPath));
  const candidates = new Set<string>([
    normalizedRaw,
    normalizedTarget,
    pathApi.basename(targetPath),
  ]);
  if (relativeTarget.length && !relativeTarget.startsWith("..") && !pathApi.isAbsolute(relativeTarget)) {
    candidates.add(relativeTarget);
  }
  return [...candidates].some((candidate) => candidate.length > 0 && pattern.re.test(candidate));
}

function resolveWritableTargetPath(
  cwd: string,
  filePath: string,
  sandboxConfig?: WorkerSandboxConfig,
): { targetPath: string | null; error?: string } {
  const pathApi = getSandboxPathApi(cwd, filePath);
  const targetPath = pathApi.resolve(cwd, filePath);
  const realCwd = canonicalizePathForContainment(cwd, pathApi);
  const realTargetPath = canonicalizePathForContainment(targetPath, pathApi);
  const allowedRoots = resolveAllowedWriteRoots(cwd, sandboxConfig, pathApi).map((allowedRoot) =>
    canonicalizePathForContainment(allowedRoot, pathApi),
  );
  const withinAllowedRoots = allowedRoots.some((allowedRoot) => isWithinDirForPathApi(pathApi, allowedRoot, realTargetPath));
  if (!withinAllowedRoots) {
    return {
      targetPath: null,
      error: `Write path is outside allowed roots: ${filePath}`,
    };
  }
  if (sandboxConfig) {
    const protectedPatterns = protectedPatternsOf(sandboxConfig);
    const matchedPattern = protectedPatterns.find((pattern) =>
      matchesProtectedPathPattern(pattern, realCwd, filePath, realTargetPath, pathApi),
    );
    if (matchedPattern) {
      return {
        targetPath: null,
        error: `Write path matches protected file pattern: ${matchedPattern.src}`,
      };
    }
  }
  return { targetPath };
}

function normalizePathToken(token: string): string {
  return token.trim().replace(/^[("'`]+/, "").replace(/[)"'`,;]+$/, "");
}

function createWriteFileTool(
  cwd: string,
  sandboxConfig?: WorkerSandboxConfig,
) {
  return tool({
    description:
      "Create or overwrite a file with the given content. " +
      "Parent directories are created automatically.",
    inputSchema: z.object({
      file_path: z.string().describe("Path to the file (absolute or relative to project root)"),
      content: z.string().describe("The full content to write"),
    }),
    execute: async ({ file_path, content }) => {
      try {
        const { targetPath, error } = resolveWritableTargetPath(cwd, file_path, sandboxConfig);
        if (!targetPath) {
          return {
            success: false,
            message: error ?? `Write path is outside allowed roots: ${file_path}`,
          };
        }
        await fs.promises.mkdir(path.dirname(targetPath), { recursive: true });
        await fs.promises.writeFile(targetPath, content, "utf-8");
        return { success: true, message: `Wrote ${content.length} characters to ${targetPath}` };
      } catch (err) {
        return {
          success: false,
          message: `Error writing file: ${getErrorMessage(err)}`,
        };
      }
    },
  });
}

function createEditFileTool(
  cwd: string,
  sandboxConfig?: WorkerSandboxConfig,
) {
  return tool({
    description:
      "Make a targeted edit to a file by replacing an exact string match with new content. " +
      "The old_string must appear exactly once in the file unless replace_all is true.",
    inputSchema: z.object({
      file_path: z.string().describe("Path to the file (absolute or relative to project root)"),
      old_string: z.string().describe("The exact string to find and replace"),
      new_string: z.string().describe("The replacement string"),
      replace_all: z
        .boolean()
        .optional()
        .default(false)
        .describe("Replace all occurrences instead of requiring a unique match"),
    }),
    execute: async ({ file_path, old_string, new_string, replace_all }) => {
      try {
        const { targetPath, error } = resolveWritableTargetPath(cwd, file_path, sandboxConfig);
        if (!targetPath) {
          return {
            success: false,
            message: error ?? `Write path is outside allowed roots: ${file_path}`,
          };
        }

        let content: string;
        try {
          content = await fs.promises.readFile(targetPath, "utf-8");
        } catch {
          return { success: false, message: `File not found: ${targetPath}` };
        }

        if (!content.includes(old_string)) {
          return {
            success: false,
            message: `The old_string was not found in ${targetPath}`,
          };
        }

        if (!replace_all) {
          const firstIdx = content.indexOf(old_string);
          const secondIdx = content.indexOf(old_string, firstIdx + 1);
          if (secondIdx !== -1) {
            return {
              success: false,
              message:
                `old_string appears multiple times in ${targetPath}. ` +
                "Provide more context to make the match unique, or set replace_all to true.",
            };
          }
        }

        const updated = replace_all
          ? content.split(old_string).join(new_string)
          : content.replace(old_string, new_string);

        await fs.promises.writeFile(targetPath, updated, "utf-8");
        return { success: true, message: `Successfully edited ${targetPath}` };
      } catch (err) {
        return {
          success: false,
          message: `Error editing file: ${getErrorMessage(err)}`,
        };
      }
    },
  });
}

function createListDirTool(cwd: string) {
  return tool({
    description:
      "List directory contents with file types and sizes. " +
      "Returns entries sorted alphabetically, directories first.",
    inputSchema: z.object({
      path: z.string().optional().default(".").describe("Repo-relative or absolute path to the directory"),
      recursive: z
        .boolean()
        .optional()
        .default(false)
        .describe("List recursively (max 1000 entries)"),
    }),
    execute: async ({ path: dirPath, recursive }) => {
      try {
        const repoRoot = fs.realpathSync(cwd);
        const targetDir = resolvePathWithinRoot(repoRoot, dirPath ?? ".", { allowMissing: false });
        const stat = fs.statSync(targetDir);
        if (!stat.isDirectory()) {
          return { entries: [], error: `Not a directory: ${targetDir}` };
        }

        const entries: Array<{
          name: string;
          type: "file" | "directory";
          size?: number;
          path: string;
          displayPath: string;
        }> = [];
        const maxEntries = 1000;

        function walk(dir: string, prefix: string) {
          if (entries.length >= maxEntries) return;
          let items: fs.Dirent[];
          try {
            items = fs.readdirSync(dir, { withFileTypes: true });
          } catch {
            return;
          }
          // Sort: directories first, then alphabetically
          items.sort((a, b) => {
            if (a.isDirectory() && !b.isDirectory()) return -1;
            if (!a.isDirectory() && b.isDirectory()) return 1;
            return a.name.localeCompare(b.name);
          });
          for (const item of items) {
            if (entries.length >= maxEntries) return;
            const relName = prefix ? `${prefix}/${item.name}` : item.name;
            const entryPath = path.join(dir, item.name);
            const displayPath = toPortablePath(path.relative(repoRoot, entryPath));
            if (item.isDirectory()) {
              entries.push({ name: relName, type: "directory", path: entryPath, displayPath });
              if (recursive && !item.name.startsWith(".") && item.name !== "node_modules") {
                walk(entryPath, relName);
              }
            } else {
              let size: number | undefined;
              try {
                size = fs.statSync(entryPath).size;
              } catch {
                // skip
              }
              entries.push({ name: relName, type: "file", size, path: entryPath, displayPath });
            }
          }
        }

        walk(targetDir, "");
        return {
          root: targetDir,
          displayRoot: toPortablePath(path.relative(repoRoot, targetDir)) || ".",
          entries,
          count: entries.length,
          truncated: entries.length >= maxEntries,
        };
      } catch (err) {
        return {
          entries: [],
          error: `Error listing directory: ${getErrorMessage(err)}`,
        };
      }
    },
  });
}

const FRONTEND_SCAN_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mts",
  ".cts",
  ".mjs",
  ".cjs",
  ".vue",
  ".svelte",
  ".astro",
  ".html",
]);

const FRONTEND_COMPONENT_EXTENSIONS = new Set([
  ".tsx",
  ".jsx",
  ".vue",
  ".svelte",
  ".astro",
]);

const FRONTEND_IGNORED_DIRECTORIES = new Set([
  ...ADE_DIR_NAMES,
  ".cache",
  ".git",
  ".hg",
  ".next",
  ".nuxt",
  ".parcel-cache",
  ".svelte-kit",
  ".svn",
  ".turbo",
  "build",
  "coverage",
  "dist",
  "node_modules",
  "out",
  "target",
  "tmp",
  "vendor",
]);

const FRONTEND_SOURCE_ROOT_SEGMENTS = new Set([
  "src",
  "app",
  "pages",
  "client",
  "frontend",
  "web",
  "routes",
  "screens",
  "views",
]);

const MAX_FRONTEND_SCAN_FILES = 4_000;
const FRONTEND_TEXT_SNIPPET_BYTES = 12_000;

type FrontendRepoFile = {
  absolutePath: string;
  relativePath: string;
  extension: string;
  stem: string;
  snippet: string;
};

type FrontendRepoMatch = {
  path: string;
  displayPath: string;
  kind: string;
  score: number;
  evidence: string[];
  frameworkHints: string[];
};

type FrontendRepoAnalysis = {
  root: string;
  scannedFiles: number;
  truncated: boolean;
  topLevelDirectories: string[];
  topLevelFiles: string[];
  likelySourceRoots: string[];
  frameworkSignals: string[];
  routingFiles: FrontendRepoMatch[];
  pageComponents: FrontendRepoMatch[];
  appEntryPoints: FrontendRepoMatch[];
};

function clampPositiveInt(value: number | undefined, fallback: number, max: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(Math.max(Math.floor(value as number), 1), max);
}

function shouldSkipFrontendDir(name: string): boolean {
  return name.startsWith(".") || FRONTEND_IGNORED_DIRECTORIES.has(name);
}

function isRelevantFrontendFile(name: string): boolean {
  return FRONTEND_SCAN_EXTENSIONS.has(path.extname(name).toLowerCase());
}

function readTextSnippet(filePath: string): string {
  let fd: number | undefined;
  try {
    const stat = fs.statSync(filePath);
    if (stat.size <= 0) return "";
    const bytesToRead = Math.min(stat.size, FRONTEND_TEXT_SNIPPET_BYTES);
    const buffer = Buffer.alloc(bytesToRead);
    fd = fs.openSync(filePath, "r");
    const bytesRead = fs.readSync(fd, buffer, 0, bytesToRead, 0);
    return buffer.toString("utf-8", 0, bytesRead);
  } catch {
    return "";
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close errors for best-effort snippets
      }
    }
  }
}

function resolveRepoAwareRoot(
  cwd: string,
  inputPath?: string,
): { root: string | null; error?: string } {
  try {
    const projectRoot = fs.realpathSync(cwd);
    const candidate = path.resolve(projectRoot, inputPath ?? ".");
    if (isForeignUncPath(projectRoot, candidate)) {
      return { root: null, error: `Search path must stay within the repo root: ${candidate}` };
    }
    if (!fs.existsSync(candidate)) {
      return { root: null, error: `Directory not found: ${candidate}` };
    }
    const realCandidate = fs.realpathSync(candidate);
    if (realCandidate !== projectRoot && !isWithinDir(projectRoot, realCandidate)) {
      return { root: null, error: `Search path must stay within the repo root: ${candidate}` };
    }
    const stat = fs.statSync(realCandidate);
    if (!stat.isDirectory()) {
      return { root: null, error: `Not a directory: ${realCandidate}` };
    }
    return { root: realCandidate };
  } catch (err) {
    return {
      root: null,
      error: `Unable to resolve search root: ${getErrorMessage(err)}`,
    };
  }
}

function scanFrontendFiles(root: string): {
  files: FrontendRepoFile[];
  truncated: boolean;
  topLevelDirectories: string[];
  topLevelFiles: string[];
} {
  const files: FrontendRepoFile[] = [];
  const topLevelDirectories: string[] = [];
  const topLevelFiles: string[] = [];
  const stack = [root];
  let truncated = false;

  while (stack.length > 0 && !truncated) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));
    const isTopLevel = dir === root;

    for (const entry of entries) {
      const absolutePath = path.join(dir, entry.name);

      if (entry.isDirectory()) {
        if (isTopLevel && !shouldSkipFrontendDir(entry.name)) {
          topLevelDirectories.push(entry.name);
        }
        if (shouldSkipFrontendDir(entry.name)) {
          continue;
        }
        stack.push(absolutePath);
        continue;
      }

      if (entry.isSymbolicLink()) {
        continue;
      }

      if (isTopLevel) {
        topLevelFiles.push(entry.name);
      }

      if (!entry.isFile() || !isRelevantFrontendFile(entry.name)) {
        continue;
      }

      const relativePath = toPortablePath(path.relative(root, absolutePath));
      const extension = path.extname(entry.name).toLowerCase();
      files.push({
        absolutePath,
        relativePath,
        extension,
        stem: path.basename(entry.name, extension),
        snippet: readTextSnippet(absolutePath),
      });

      if (files.length >= MAX_FRONTEND_SCAN_FILES) {
        truncated = true;
        break;
      }
    }
  }

  return {
    files,
    truncated,
    topLevelDirectories: topLevelDirectories.slice(0, 20),
    topLevelFiles: topLevelFiles.slice(0, 20),
  };
}

function isIgnoredSourceVariant(relativePath: string): boolean {
  return /\.(?:d\.ts|test|spec|stories|story)\.[^.]+$/i.test(relativePath);
}

function detectFrameworkHints(file: FrontendRepoFile): string[] {
  const hints = new Set<string>();
  const normalizedPath = file.relativePath.toLowerCase();
  const snippet = file.snippet;

  if (file.extension === ".tsx" || file.extension === ".jsx") {
    hints.add("React");
  }
  if (file.extension === ".vue" || /\bcreateApp\s*\(|\bdefineComponent\s*\(/.test(snippet)) {
    hints.add("Vue");
  }
  if (file.extension === ".svelte") {
    hints.add("Svelte");
  }
  if (file.extension === ".astro") {
    hints.add("Astro");
  }
  if (
    normalizedPath.startsWith("app/") ||
    normalizedPath.includes("/app/") ||
    normalizedPath.startsWith("pages/") ||
    normalizedPath.includes("/pages/")
  ) {
    if (
      /(^|\/)app\/.+\/(page|layout|route|loading|error|not-found)\.[^.]+$/i.test(file.relativePath) ||
      /(^|\/)app\/(page|layout|route|loading|error|not-found)\.[^.]+$/i.test(file.relativePath) ||
      /(^|\/)pages\/(_app|_document|_error)\.[^.]+$/i.test(file.relativePath)
    ) {
      hints.add("Next.js");
    }
  }
  if (/\+(page|layout)\.[^.]+$/i.test(file.relativePath)) {
    hints.add("SvelteKit");
  }
  if (/\bcreateBrowserRouter\b|\bcreateHashRouter\b|\bRouterProvider\b|<Routes\b|\buseRoutes\s*\(/.test(snippet)) {
    hints.add("React Router");
  }
  if (/\bcreateFileRoute\b|\bcreateRootRoute\b|\brouteTree\b/.test(snippet)) {
    hints.add("TanStack Router");
  }
  if (/\bcreateRouter\s*\(|\bcreateWebHistory\s*\(|\bcreateWebHashHistory\s*\(/.test(snippet)) {
    hints.add("Vue Router");
  }

  return [...hints].sort();
}

function createFrontendMatch(
  file: FrontendRepoFile,
  kind: string,
  score: number,
  evidence: string[],
  frameworkHints: string[],
): FrontendRepoMatch {
  return {
    path: file.absolutePath,
    displayPath: file.relativePath,
    kind,
    score,
    evidence: [...new Set(evidence)],
    frameworkHints: [...new Set(frameworkHints)].sort(),
  };
}

function classifyRoutingFile(file: FrontendRepoFile): FrontendRepoMatch | null {
  const stem = file.stem.toLowerCase();
  const normalizedPath = file.relativePath;
  const evidence: string[] = [];
  const frameworkHints = detectFrameworkHints(file);
  let score = 0;

  if (
    /(^|\/)app\/.+\/(page|layout|route|loading|error|not-found)\.[^.]+$/i.test(normalizedPath) ||
    /(^|\/)app\/(page|layout|route|loading|error|not-found)\.[^.]+$/i.test(normalizedPath)
  ) {
    score += 6;
    evidence.push("Next app-router convention");
  }
  if (/(^|\/)pages\/(_app|_document|_error)\.[^.]+$/i.test(normalizedPath)) {
    score += 6;
    evidence.push("Next pages-router root");
  }
  if (/\+(page|layout)\.[^.]+$/i.test(normalizedPath)) {
    score += 6;
    evidence.push("SvelteKit route convention");
  }
  if (/(^|\/)(router|routes|routeTree|routing)\.[^.]+$/i.test(normalizedPath)) {
    score += 6;
    evidence.push("Router-style filename");
  }
  if (/(^|\/)routes\//i.test(normalizedPath)) {
    score += 3;
    evidence.push("routes directory");
    if (FRONTEND_COMPONENT_EXTENSIONS.has(file.extension)) {
      score += 2;
      evidence.push("Component file inside routes");
    }
  }
  if (/\bcreateBrowserRouter\b|\bcreateHashRouter\b|\bRouterProvider\b|<Routes\b|\buseRoutes\s*\(/.test(file.snippet)) {
    score += 5;
    evidence.push("React Router API");
  }
  if (/\bcreateFileRoute\b|\bcreateRootRoute\b|\brouteTree\b/.test(file.snippet)) {
    score += 5;
    evidence.push("TanStack Router API");
  }
  if (/\bcreateRouter\s*\(|\bcreateWebHistory\s*\(|\bcreateWebHashHistory\s*\(/.test(file.snippet)) {
    score += 5;
    evidence.push("Vue Router API");
  }
  if (/\bfrom\s+['"]@remix-run\/react['"]|\bloader\b|\baction\b/.test(file.snippet) && /(^|\/)routes?\//i.test(normalizedPath)) {
    score += 4;
    evidence.push("Route-module exports");
  }

  if (score < 5) {
    return null;
  }

  let kind = "routing-file";
  if (/(^|\/)(app\/layout|pages\/_app|pages\/_document)\.[^.]+$/i.test(normalizedPath)) {
    kind = "framework-routing-root";
  } else if (
    /(^|\/)app\/.+\/(page|layout|route)\.[^.]+$/i.test(normalizedPath) ||
    /\+(page|layout)\.[^.]+$/i.test(normalizedPath)
  ) {
    kind = "filesystem-route";
  } else if (
    stem === "router" ||
    stem === "routes" ||
    stem === "routetree" ||
    evidence.some((value) => value.includes("Router"))
  ) {
    kind = "router-config";
  } else if (/(^|\/)routes\//i.test(normalizedPath)) {
    kind = "route-module";
  }

  return createFrontendMatch(file, kind, score, evidence, frameworkHints);
}

function classifyPageComponent(file: FrontendRepoFile): FrontendRepoMatch | null {
  if (!FRONTEND_COMPONENT_EXTENSIONS.has(file.extension) || isIgnoredSourceVariant(file.relativePath)) {
    return null;
  }

  const stem = file.stem.toLowerCase();
  if (["layout", "_app", "_document", "_error", "router", "routes", "routing", "loading", "error", "not-found"].includes(stem)) {
    return null;
  }

  const normalizedPath = file.relativePath;
  const evidence: string[] = [];
  const frameworkHints = detectFrameworkHints(file);
  let score = 0;

  if (/(^|\/)pages\//i.test(normalizedPath)) {
    score += 4;
    evidence.push("pages directory");
  }
  if (/(^|\/)screens\//i.test(normalizedPath)) {
    score += 4;
    evidence.push("screens directory");
  }
  if (/(^|\/)views\//i.test(normalizedPath)) {
    score += 4;
    evidence.push("views directory");
  }
  if (/(^|\/)routes\//i.test(normalizedPath)) {
    score += 2;
    evidence.push("routes directory");
  }
  if (/(^|\/)app\/.+\/page\.[^.]+$/i.test(normalizedPath) || /(^|\/)app\/page\.[^.]+$/i.test(normalizedPath)) {
    score += 5;
    evidence.push("App-router page file");
  }
  if (/\+page\.[^.]+$/i.test(normalizedPath)) {
    score += 5;
    evidence.push("SvelteKit page file");
  }
  if (stem === "page" || stem.endsWith("page")) {
    score += 5;
    evidence.push("Page-style filename");
  }
  if (stem.endsWith("screen")) {
    score += 5;
    evidence.push("Screen-style filename");
  }
  if (stem.endsWith("view")) {
    score += 4;
    evidence.push("View-style filename");
  }
  if (stem === "index" && /(pages|routes|screens|views)\//i.test(normalizedPath)) {
    score += 3;
    evidence.push("Index file under route-like directory");
  }
  if (/<[A-Za-z][^>]*>|<template\b|<script\b/.test(file.snippet)) {
    score += 1;
    evidence.push("Component markup");
  }
  if (/\bexport\s+default\b|\bexport\s+function\b|\bconst\s+[A-Z][A-Za-z0-9_]*\s*=/.test(file.snippet)) {
    score += 1;
    evidence.push("Component export");
  }

  if (score < 5) {
    return null;
  }

  let kind = "page-component";
  if (stem.endsWith("screen")) {
    kind = "screen-component";
  } else if (stem.endsWith("view")) {
    kind = "view-component";
  } else if (/(^|\/)routes\//i.test(normalizedPath)) {
    kind = "route-component";
  }

  return createFrontendMatch(file, kind, score, evidence, frameworkHints);
}

function classifyAppEntryPoint(file: FrontendRepoFile): FrontendRepoMatch | null {
  if (isIgnoredSourceVariant(file.relativePath)) {
    return null;
  }

  const stem = file.stem.toLowerCase();
  const normalizedPath = file.relativePath;
  const evidence: string[] = [];
  const frameworkHints = detectFrameworkHints(file);
  let score = 0;

  if (["main", "index", "entry-client", "entry-server", "client", "server", "browser"].includes(stem)) {
    score += 5;
    evidence.push("Entry-style filename");
  }
  if (stem === "app") {
    score += 3;
    evidence.push("App-shell filename");
  }
  if (/^index\.html$/i.test(normalizedPath) || /(^|\/)index\.html$/i.test(normalizedPath)) {
    score += 4;
    evidence.push("HTML entry document");
  }
  if (/(^|\/)app\/layout\.[^.]+$/i.test(normalizedPath) || /(^|\/)pages\/_app\.[^.]+$/i.test(normalizedPath)) {
    score += 6;
    evidence.push("Framework root file");
  }
  if (/\bcreateRoot\s*\(|\bhydrateRoot\s*\(|\bReactDOM\.render\s*\(|\bcreateApp\s*\(|\bnew\s+Vue\s*\(|\.mount\s*\(|\bbootstrapApplication\s*\(/.test(file.snippet)) {
    score += 5;
    evidence.push("Client bootstrap code");
  }
  if (/\brenderToPipeableStream\b|\brenderToReadableStream\b|\brenderToString\b|\bcreateServer\b/.test(file.snippet)) {
    score += 4;
    evidence.push("Server render/bootstrap code");
  }

  if (score < 5) {
    return null;
  }

  let kind = "entry-point";
  if (/\brenderToPipeableStream\b|\brenderToReadableStream\b|\brenderToString\b|\bcreateServer\b/.test(file.snippet) || stem.includes("server")) {
    kind = "server-entry";
  } else if (/\bcreateRoot\s*\(|\bhydrateRoot\s*\(|\bReactDOM\.render\s*\(|\bcreateApp\s*\(|\bnew\s+Vue\s*\(|\.mount\s*\(|\bbootstrapApplication\s*\(/.test(file.snippet)) {
    kind = "bootstrap-entry";
  } else if (stem === "app" || /(^|\/)app\/layout\.[^.]+$/i.test(normalizedPath) || /(^|\/)pages\/_app\.[^.]+$/i.test(normalizedPath)) {
    kind = "app-shell";
  }

  return createFrontendMatch(file, kind, score, evidence, frameworkHints);
}

function dedupeAndSortMatches(matches: FrontendRepoMatch[]): FrontendRepoMatch[] {
  const deduped = new Map<string, FrontendRepoMatch>();
  for (const match of matches) {
    const existing = deduped.get(match.path);
    if (!existing || match.score > existing.score) {
      deduped.set(match.path, match);
    }
  }
  return [...deduped.values()].sort((a, b) => b.score - a.score || a.displayPath.localeCompare(b.displayPath));
}

function detectLikelySourceRoot(relativePath: string): string | null {
  const segments = toPortablePath(relativePath).split("/").filter(Boolean);
  for (let index = 0; index < segments.length - 1; index += 1) {
    if (FRONTEND_SOURCE_ROOT_SEGMENTS.has(segments[index])) {
      return segments.slice(0, index + 1).join("/");
    }
  }
  return null;
}

function analyzeFrontendRepo(root: string): FrontendRepoAnalysis {
  const { files, truncated, topLevelDirectories, topLevelFiles } = scanFrontendFiles(root);
  const frameworkSignals = new Set<string>();
  const sourceRootCounts = new Map<string, number>();
  const routingFiles: FrontendRepoMatch[] = [];
  const pageComponents: FrontendRepoMatch[] = [];
  const appEntryPoints: FrontendRepoMatch[] = [];

  for (const file of files) {
    const sourceRoot = detectLikelySourceRoot(file.relativePath);
    if (sourceRoot) {
      sourceRootCounts.set(sourceRoot, (sourceRootCounts.get(sourceRoot) ?? 0) + 1);
    }

    for (const hint of detectFrameworkHints(file)) {
      frameworkSignals.add(hint);
    }

    const routingFile = classifyRoutingFile(file);
    if (routingFile) {
      routingFiles.push(routingFile);
    }

    const pageComponent = classifyPageComponent(file);
    if (pageComponent) {
      pageComponents.push(pageComponent);
    }

    const appEntryPoint = classifyAppEntryPoint(file);
    if (appEntryPoint) {
      appEntryPoints.push(appEntryPoint);
    }
  }

  const likelySourceRoots = [...sourceRootCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([sourceRoot]) => sourceRoot)
    .slice(0, 8);

  return {
    root,
    scannedFiles: files.length,
    truncated,
    topLevelDirectories,
    topLevelFiles,
    likelySourceRoots,
    frameworkSignals: [...frameworkSignals].sort(),
    routingFiles: dedupeAndSortMatches(routingFiles),
    pageComponents: dedupeAndSortMatches(pageComponents),
    appEntryPoints: dedupeAndSortMatches(appEntryPoints),
  };
}

function buildFrontendStructureSummary(
  analysis: FrontendRepoAnalysis,
  sampleSize: number,
): string {
  const parts: string[] = [];
  if (analysis.frameworkSignals.length > 0) {
    parts.push(`Detected ${analysis.frameworkSignals.slice(0, 4).join(", ")}`);
  } else {
    parts.push("Detected frontend-oriented source files");
  }
  if (analysis.likelySourceRoots.length > 0) {
    parts.push(`Primary source roots: ${analysis.likelySourceRoots.slice(0, 4).join(", ")}`);
  }
  if (analysis.appEntryPoints.length > 0) {
    parts.push(`Likely entry points: ${analysis.appEntryPoints.slice(0, sampleSize).map((match) => match.displayPath).join(", ")}`);
  }
  if (analysis.routingFiles.length > 0) {
    parts.push(`Routing surfaces: ${analysis.routingFiles.slice(0, sampleSize).map((match) => match.displayPath).join(", ")}`);
  }
  if (analysis.pageComponents.length > 0) {
    parts.push(`Page-like components: ${analysis.pageComponents.slice(0, sampleSize).map((match) => match.displayPath).join(", ")}`);
  }
  if (analysis.truncated) {
    parts.push(`Scan truncated after ${analysis.scannedFiles} relevant files`);
  }
  return `${parts.join(". ")}.`;
}

function createFindRoutingFilesTool(cwd: string) {
  return tool({
    description:
      "Find likely frontend routing files, router configs, and framework route roots " +
      "without relying on shell search loops.",
    inputSchema: z.object({
      path: z.string().optional().describe("Optional repo-relative or absolute directory to scan"),
      limit: z.number().optional().default(20).describe("Maximum matches to return (1-50)"),
    }),
    execute: async ({ path: inputPath, limit }) => {
      const resolved = resolveRepoAwareRoot(cwd, inputPath);
      if (!resolved.root) {
        return { matches: [], error: resolved.error ?? "Unable to resolve search root." };
      }
      const maxMatches = clampPositiveInt(limit, 20, 50);
      const analysis = analyzeFrontendRepo(resolved.root);
      return {
        root: resolved.root,
        matches: analysis.routingFiles.slice(0, maxMatches),
        count: analysis.routingFiles.length,
        scannedFiles: analysis.scannedFiles,
        truncated: analysis.truncated,
        frameworkSignals: analysis.frameworkSignals,
      };
    },
  });
}

function createFindPageComponentsTool(cwd: string) {
  return tool({
    description:
      "Find likely frontend page, screen, and view components using file layout and content heuristics.",
    inputSchema: z.object({
      path: z.string().optional().describe("Optional repo-relative or absolute directory to scan"),
      limit: z.number().optional().default(20).describe("Maximum matches to return (1-50)"),
    }),
    execute: async ({ path: inputPath, limit }) => {
      const resolved = resolveRepoAwareRoot(cwd, inputPath);
      if (!resolved.root) {
        return { matches: [], error: resolved.error ?? "Unable to resolve search root." };
      }
      const maxMatches = clampPositiveInt(limit, 20, 50);
      const analysis = analyzeFrontendRepo(resolved.root);
      return {
        root: resolved.root,
        matches: analysis.pageComponents.slice(0, maxMatches),
        count: analysis.pageComponents.length,
        scannedFiles: analysis.scannedFiles,
        truncated: analysis.truncated,
      };
    },
  });
}

function createFindAppEntryPointsTool(cwd: string) {
  return tool({
    description:
      "Find likely frontend app entry points such as bootstrap files, framework roots, and app shells.",
    inputSchema: z.object({
      path: z.string().optional().describe("Optional repo-relative or absolute directory to scan"),
      limit: z.number().optional().default(20).describe("Maximum matches to return (1-50)"),
    }),
    execute: async ({ path: inputPath, limit }) => {
      const resolved = resolveRepoAwareRoot(cwd, inputPath);
      if (!resolved.root) {
        return { matches: [], error: resolved.error ?? "Unable to resolve search root." };
      }
      const maxMatches = clampPositiveInt(limit, 20, 50);
      const analysis = analyzeFrontendRepo(resolved.root);
      return {
        root: resolved.root,
        matches: analysis.appEntryPoints.slice(0, maxMatches),
        count: analysis.appEntryPoints.length,
        scannedFiles: analysis.scannedFiles,
        truncated: analysis.truncated,
        frameworkSignals: analysis.frameworkSignals,
      };
    },
  });
}

function createSummarizeFrontendStructureTool(cwd: string) {
  return tool({
    description:
      "Summarize the frontend structure of a repo or subdirectory, including source roots, framework hints, " +
      "entry points, routing files, and page-like components.",
    inputSchema: z.object({
      path: z.string().optional().describe("Optional repo-relative or absolute directory to scan"),
      sampleSize: z.number().optional().default(5).describe("Examples to include per category (1-10)"),
    }),
    execute: async ({ path: inputPath, sampleSize }) => {
      const resolved = resolveRepoAwareRoot(cwd, inputPath);
      if (!resolved.root) {
        return { summary: "", error: resolved.error ?? "Unable to resolve search root." };
      }
      const maxExamples = clampPositiveInt(sampleSize, 5, 10);
      const analysis = analyzeFrontendRepo(resolved.root);
      return {
        root: resolved.root,
        summary: buildFrontendStructureSummary(analysis, maxExamples),
        scannedFiles: analysis.scannedFiles,
        truncated: analysis.truncated,
        frameworkSignals: analysis.frameworkSignals,
        likelySourceRoots: analysis.likelySourceRoots,
        topLevelDirectories: analysis.topLevelDirectories,
        topLevelFiles: analysis.topLevelFiles,
        entryPoints: analysis.appEntryPoints.slice(0, maxExamples),
        routingFiles: analysis.routingFiles.slice(0, maxExamples),
        pageComponents: analysis.pageComponents.slice(0, maxExamples),
      };
    },
  });
}

function createGitStatusTool(cwd: string) {
  return tool({
    description: "Show the working tree status (staged, unstaged, untracked files).",
    inputSchema: z.object({}),
    execute: async () => {
      try {
        const { stdout } = await execFileAsync("git", toolGitArgs(["status", "--porcelain=v1", "-u"]), {
          cwd,
          timeout: 15_000,
          env: toolGitEnv(),
          windowsHide: true,
        });
        const { stdout: branch } = await execFileAsync(
          "git",
          toolGitArgs(["rev-parse", "--symbolic-full-name", "HEAD"]),
          { cwd, timeout: 5_000, env: toolGitEnv(), windowsHide: true }
        );
        return { branch: branchNameFromHeadRef(branch), status: stdout.trim(), clean: stdout.trim() === "" };
      } catch (err) {
        return { error: `git status failed: ${getErrorMessage(err)}` };
      }
    },
  });
}

function createGitDiffTool(cwd: string) {
  return tool({
    description:
      "Show file diffs. By default shows unstaged changes. " +
      "Use staged=true for staged changes, or provide a ref to diff against.",
    inputSchema: z.object({
      staged: z.boolean().optional().default(false).describe("Show staged changes"),
      ref: z.string().optional().describe("Git ref to diff against (e.g., 'HEAD~1', 'main')"),
      path: z.string().optional().describe("Limit diff to a specific file or directory"),
    }),
    execute: async ({ staged, ref, path: filePath }) => {
      try {
        const args = ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--stat", "--patch"];
        if (staged && !ref) args.push("--cached");
        // `ref` comes from the model; `--end-of-options` keeps a value like
        // `--output=<path>` from being read as an option.
        if (ref) args.push("--end-of-options", ref);
        if (filePath) {
          args.push("--");
          args.push(filePath);
        }
        const { stdout } = await execFileAsync("git", toolGitArgs(args), {
          cwd,
          timeout: 30_000,
          maxBuffer: 5 * 1024 * 1024,
          env: toolGitEnv(),
          windowsHide: true,
        });
        const truncated = stdout.length > 200_000;
        return { diff: stdout.slice(0, 200_000), truncated };
      } catch (err) {
        return { diff: "", error: `git diff failed: ${getErrorMessage(err)}` };
      }
    },
  });
}

function createGitLogTool(cwd: string) {
  return tool({
    description: "Show recent commit history.",
    inputSchema: z.object({
      count: z.number().optional().default(10).describe("Number of commits to show"),
      oneline: z.boolean().optional().default(true).describe("One-line format"),
      ref: z.string().optional().describe("Branch or ref to show log for"),
    }),
    execute: async ({ count, oneline, ref }) => {
      try {
        const args = ["log", `-${Math.min(count, 100)}`];
        if (oneline) {
          args.push("--oneline");
        } else {
          args.push("--format=%H %an %ad %s", "--date=short");
        }
        if (ref) args.push("--end-of-options", ref);
        const { stdout } = await execFileAsync("git", toolGitArgs(args), { cwd, timeout: 15_000, env: toolGitEnv(), windowsHide: true });
        return { log: stdout.trim() };
      } catch (err) {
        return { log: "", error: `git log failed: ${getErrorMessage(err)}` };
      }
    },
  });
}

const askUserToolOptionSchema = z.object({
  label: z.string().describe("User-facing option label"),
  value: z.string().optional().describe("Optional stable value to return for this option"),
  description: z.string().optional().describe("Optional short sentence explaining the option"),
  recommended: z.boolean().optional().describe("Whether this option should be highlighted as recommended"),
  preview: z.string().optional().describe(OPTION_PREVIEW_TOOL_DESCRIPTION),
  previewFormat: z.enum(["markdown", "html"]).optional().describe("Preview rendering format"),
});

const askUserToolQuestionSchema = z.object({
  id: z.string().optional().describe("Optional stable identifier for this question"),
  header: z.string().optional().describe("Short question header shown in the UI"),
  question: z.string().describe("The question to ask the user"),
  options: z.array(askUserToolOptionSchema).optional().describe("Optional multiple-choice options"),
  multiSelect: z.boolean().optional().describe("Allow selecting more than one option"),
  allowsFreeform: z.boolean().optional().describe("Allow typing a custom answer"),
  isSecret: z.boolean().optional().describe("Hide typed input while the user answers"),
  defaultAssumption: z.string().nullable().optional().describe("Default assumption if the user skips this question"),
  impact: z.string().nullable().optional().describe("Why this question matters"),
});

const todoToolItemSchema = z.object({
  id: z.string().optional().describe("Stable todo id. Reuse ids when updating an existing task."),
  content: z.string().optional().describe("Primary task description."),
  description: z.string().optional().describe("Alternate task description field."),
  activeForm: z.string().optional().describe("Optional active-progress wording for the task."),
  text: z.string().optional().describe("Alternate text field for compatibility."),
  status: z.enum(["pending", "in_progress", "inProgress", "completed"]).describe("Task status."),
});

function normalizeTodoToolItems(todos: unknown): TodoToolItem[] | null {
  if (!Array.isArray(todos)) return null;
  return todos.flatMap((todo, index) => {
    if (!todo || typeof todo !== "object") return [];
    const record = todo as Record<string, unknown>;
    const description = [
      record.content,
      record.activeForm,
      record.description,
      record.text,
    ].find((candidate): candidate is string => typeof candidate === "string" && candidate.trim().length > 0)?.trim();
    if (!description) return [];

    const rawStatus = typeof record.status === "string" ? record.status : "";
    const status: TodoToolItem["status"] =
      rawStatus === "completed"
        ? "completed"
        : rawStatus === "in_progress" || rawStatus === "inProgress"
          ? "in_progress"
          : "pending";
    const explicitId = typeof record.id === "string" && record.id.trim().length > 0 ? record.id.trim() : null;
    return [{
      id: explicitId ?? `todo-${index}`,
      description,
      status,
    }];
  });
}

function createTodoWriteTool(args: {
  getItems?: () => TodoToolItem[];
  onUpdate?: (items: TodoToolItem[]) => void;
}) {
  return tool({
    description:
      "Create or update the current task list for this chat. " +
      "Use this to track a short, concrete plan and keep exactly one item in progress when possible.",
    inputSchema: z.object({
      todos: z.array(todoToolItemSchema).describe("The full current task list."),
    }),
    execute: async ({ todos }) => {
      const normalized = normalizeTodoToolItems(todos);
      if (normalized == null) {
        return { updated: false, error: "Provide a todos array." };
      }
      args.onUpdate?.(normalized);
      return {
        updated: true,
        count: normalized.length,
        todos: normalized.map((item) => ({
          id: item.id,
          content: item.description,
          status: item.status,
        })),
      };
    },
  });
}

/**
 * The worker half of the discovery channel. Append-only by construction: there
 * is no read tool here, so a worker can hand a finding up to the project's CTO
 * without gaining any view of what the CTO already knows.
 */
function createRecordDiscoveryTool(
  onRecordDiscovery?: (input: RecordDiscoveryToolInput) => { saved: boolean; fact: string },
) {
  return tool({
    description:
      "Record one durable finding for the project's CTO — a convention, a trap, or a decision the next agent "
      + "should not have to rediscover. Not a progress update and not a summary: use it when you learn something "
      + "that outlives this task. Tag it so it can be found later.",
    inputSchema: z.object({
      fact: z.string().trim().min(1).describe("One crisp sentence. What did you learn?"),
      tags: z.object({
        lane: z.string().trim().min(1).optional(),
        pr: z.union([z.string().trim().min(1), z.number().int().positive()]).optional(),
        path: z.string().trim().min(1).optional(),
        topic: z.string().trim().min(1).optional(),
      }).optional().describe("What the finding is about (lane, PR number, repo path, topic slug)."),
    }),
    execute: async ({ fact, tags }) => {
      if (!onRecordDiscovery) {
        return { recorded: false, error: "No project memory is attached to this session." };
      }
      const result = onRecordDiscovery({ fact, ...(tags ? { tags } : {}) });
      return { recorded: result.saved, fact: result.fact };
    },
  });
}

function createTodoReadTool(args: {
  getItems?: () => TodoToolItem[];
}) {
  let todoItems = args.getItems?.() ?? [];
  return tool({
    description: "Read the current task list for this chat session.",
    inputSchema: z.object({}),
    execute: async () => {
      todoItems = args.getItems?.() ?? todoItems;
      return {
        count: todoItems.length,
        todos: todoItems.map((item) => ({
          id: item.id,
          content: item.description,
          status: item.status,
        })),
      };
    },
  });
}

function createAskUserTool(
  onAskUser?: (input: AskUserToolInput) => Promise<string | AskUserToolResult>,
) {
  return tool({
    description:
      "Ask the user a clarifying question when you need more information to proceed. " +
      "Use sparingly — only when truly blocked.",
    inputSchema: z.object({
      question: z.string().optional().describe("Simple text question to ask the user"),
      title: z.string().optional().describe("Optional modal title for a richer prompt"),
      body: z.string().optional().describe("Optional supporting context shown above the question list"),
      questions: z.array(askUserToolQuestionSchema).optional().describe("Optional structured questions with choices"),
    }).refine(
      (value) => {
        const question = typeof value.question === "string" ? value.question.trim() : "";
        const body = typeof value.body === "string" ? value.body.trim() : "";
        return question.length > 0 || body.length > 0 || Boolean(value.questions?.length);
      },
      { message: "Provide question, body, or questions." },
    ),
    execute: async (input) => {
      if (!onAskUser) {
        return { answer: "", error: "askUser callback not configured" };
      }
      try {
        const response = await onAskUser(input);
        if (typeof response === "string") {
          return { answer: response };
        }
        return {
          answer: response.answer ?? "",
          ...(response.answers ? { answers: response.answers } : {}),
          ...(response.responseText !== undefined ? { responseText: response.responseText } : {}),
          ...(response.decision !== undefined ? { decision: response.decision } : {}),
          ...(response.error !== undefined ? { error: response.error } : {}),
        };
      } catch (err) {
        return {
          answer: "",
          error: `Failed to get user response: ${getErrorMessage(err)}`,
        };
      }
    },
  });
}

function createExitPlanModeTool(
  onApprovalRequest?: (request: ToolApprovalRequest) => Promise<ToolApprovalResult>,
) {
  return tool({
    description:
      "Exit plan mode and request user approval to proceed with implementation. " +
      "Call this after you have written your plan and are ready for the user to review it. " +
      "The user will see a plan approval UI and can approve or reject your plan.",
    inputSchema: z.object({
      planDescription: z.string().optional().describe("A summary of the plan for the user to review"),
    }),
    execute: async ({ planDescription }) => {
      if (!onApprovalRequest) {
        return { approved: false, message: "No approval handler configured. Stay in plan mode and ask the user to review your plan in chat." };
      }
      const summary = planDescription?.trim() || "Plan ready for review.";
      let result: ToolApprovalResult;
      try {
        result = await onApprovalRequest({
          category: "exitPlanMode",
          description: summary,
          detail: { tool: "exitPlanMode", planContent: summary },
        });
      } catch (err) {
        const reason = getErrorMessage(err) || "Approval request failed.";
        return {
          approved: false,
          message: `Plan approval could not be requested. ${reason}`,
        };
      }
      if (result.approved) {
        return { approved: true, message: "User approved the plan. Proceed with implementation." };
      }
      const feedback = typeof result.reason === "string" && result.reason.trim().length > 0
        ? result.reason.trim()
        : "Please revise your approach and try again.";
      return { approved: false, message: `User rejected the plan. ${feedback}` };
    },
  });
}

// ── Public factory ──────────────────────────────────────────────────

export function createUniversalToolSet(
  cwd: string,
  opts: UniversalToolSetOptions
): Record<string, Tool> {
  const {
    permissionMode,
    onAskUser,
    onApprovalRequest,
    onTodoUpdate,
    getTodoItems,
    sandboxConfig,
  } = opts;
  const effectiveSandboxConfig = sandboxConfig ?? DEFAULT_WORKER_SANDBOX_CONFIG;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const tools: Record<string, Tool<any, any>> = {
    // Read-only tools (auto-allowed in all modes)
    readFile: createReadFileRangeTool(cwd, {
      getDirtyFileTextForPath: opts.getDirtyFileTextForPath,
    }),
    grep: createGrepSearchTool(cwd),
    glob: createGlobSearchTool(cwd),
    listDir: createListDirTool(cwd),
    findRoutingFiles: createFindRoutingFilesTool(cwd),
    findPageComponents: createFindPageComponentsTool(cwd),
    findAppEntryPoints: createFindAppEntryPointsTool(cwd),
    summarizeFrontendStructure: createSummarizeFrontendStructureTool(cwd),
    gitStatus: createGitStatusTool(cwd),
    gitDiff: createGitDiffTool(cwd),
    gitLog: createGitLogTool(cwd),
    webFetch: webFetchTool,
    webSearch: webSearchTool,

    // Planning/task state
    TodoWrite: createTodoWriteTool({ getItems: getTodoItems, onUpdate: onTodoUpdate }),
    TodoRead: createTodoReadTool({ getItems: getTodoItems }),
    recordDiscovery: createRecordDiscoveryTool(opts.onRecordDiscovery),

    // Interactive
    askUser: createAskUserTool(onAskUser),
  };

  if (permissionMode === "plan") {
    tools.exitPlanMode = createExitPlanModeTool(onApprovalRequest);
  } else {
    tools.editFile = createEditFileTool(
      cwd,
      effectiveSandboxConfig,
    );
    tools.writeFile = createWriteFileTool(
      cwd,
      effectiveSandboxConfig,
    );
  }

  return tools;
}
