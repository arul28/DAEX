import React, { createContext, useContext } from "react";
import { useLocation } from "react-router-dom";
import type { FilesWorkspace } from "../../../shared/types";
import type { OpenProjectBinding } from "../../../shared/types/core";
import { isPathEqualOrDescendant, isWindowsAbsolutePath, normalizePath } from "../../lib/pathUtils";
import { showToast } from "../app/toast/toastStore";
import { nextFilesOpenNonce, requestFilesOpenInTools, useFilesOpenProjectScopeKey } from "../files/v2/filesOpenRequests";
import { ADE_DEEPLINK_SCHEME_SOURCE } from "../../../shared/deeplinkSchemes";
import { isLikelyHarnessArtifactPath } from "../../../shared/harnessArtifactPaths";
import { openHarnessArtifactPreview } from "./harnessArtifactPreviewStore";
import {
  cachedFilesWorkspaces,
  loadFilesWorkspaces,
  machineCacheKey,
  resolveChatWorkspaceFileTarget,
  type ResolvedChatFileTarget,
} from "./chatWorkspacePathResolution";

export {
  classifyMediaPath,
  probeTerminalPath,
  probeWorkspacePath,
  resetFilesWorkspaceCacheForTests,
  resolveChatTransferTarget,
  resolveChatWorkspaceFileTarget,
  type MediaPathClass,
  type ResolvedChatFileTarget,
  type ResolvedChatTransferTarget,
  type WorkspacePathProbe,
} from "./chatWorkspacePathResolution";

/**
 * Recognising the file paths an agent writes into chat, and turning them into
 * something that opens in the Files tab.
 *
 * These used to live inside `AgentChatMessageList`, which is the only surface
 * that had them wired. Everything else that renders agent markdown — the
 * proposed-plan card, the Codex plan card, question-option previews — went
 * through the shared `ChatMarkdown`, which sent every href to the browser
 * opener. That is not merely a dead click: `normalizeBrowserUrlInput` turns a
 * bare `laneService.ts` into `https://laneService.ts`, so clicking a filename
 * navigated ADE's built-in browser to a garbage host.
 */

export type WorkspacePathLocation = {
  path: string;
  startLine?: number;
  startColumn?: number;
  /**
   * The path as written, when it contains a backslash. On a POSIX workspace a
   * backslash is an ordinary file name character; which it is depends on the
   * workspace's machine, not this client's, so the choice waits for its root.
   */
  originalPath?: string;
};

export function isExternalHref(href: string): boolean {
  const trimmed = href.trim();
  if (/^file:/i.test(trimmed)) return false;
  if (isWindowsAbsolutePath(trimmed)) return false;
  return /^(?:[a-z]+:)?\/\//i.test(trimmed) || /^mailto:/i.test(trimmed) || /^tel:/i.test(trimmed);
}

export function readWorkspacePathFragmentPosition(
  fragment: string,
): Pick<WorkspacePathLocation, "startLine" | "startColumn"> {
  const trimmed = fragment.trim();
  if (!trimmed.length) return {};

  const lineMatch = trimmed.match(/^L(\d+)(?:C(\d+))?(?:-L?\d+)?$/i);
  if (lineMatch) {
    const [, startLineRaw, startColumnRaw] = lineMatch;
    return {
      startLine: Number(startLineRaw),
      startColumn: startColumnRaw ? Number(startColumnRaw) : undefined,
    };
  }

  const explicitMatch = trimmed.match(/^line=(\d+)(?:,(\d+))?$/i);
  if (!explicitMatch) return {};
  const [, startLineRaw, startColumnRaw] = explicitMatch;
  return {
    startLine: Number(startLineRaw),
    startColumn: startColumnRaw ? Number(startColumnRaw) : undefined,
  };
}

export function splitWorkspacePathLineSuffix(path: string): WorkspacePathLocation {
  // `:12`, `:12:3`, or a range `:12-18` (opens at its first line).
  const match = path.match(/^(.*?)(?::(\d+))(?::(\d+)|-\d+)?$/);
  if (!match) return { path };
  const [, candidatePath, startLineRaw, startColumnRaw] = match;
  if (!candidatePath.length) return { path };
  return {
    path: candidatePath,
    startLine: Number(startLineRaw),
    startColumn: startColumnRaw ? Number(startColumnRaw) : undefined,
  };
}

const LINK_SCHEME_LEAD = new RegExp(`^${ADE_DEEPLINK_SCHEME_SOURCE}:`, "i");

export function parseWorkspacePathLocation(value: string): WorkspacePathLocation | null {
  const trimmed = value.trim();
  if (!trimmed.length) return null;
  if (/^(?:https?|mailto|tel):/i.test(trimmed)) return null;
  // `daex://settings/agents.providers` (or `ade://…`) is a link, not a path with an extension.
  if (LINK_SCHEME_LEAD.test(trimmed)) return null;
  if (/^#/.test(trimmed)) return null;

  let rawPath: string;
  let rawFragment = "";
  if (/^file:/i.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      rawPath = `${url.host ? `//${url.host}` : ""}${url.pathname}`.trim();
      rawFragment = url.hash.startsWith("#") ? url.hash.slice(1) : "";
    } catch {
      const withoutScheme = trimmed.replace(/^file:\/\//i, "");
      const [withoutFragment, fallbackFragment = ""] = withoutScheme.split("#", 2);
      rawPath = withoutFragment.split("?", 1)[0]?.trim() ?? "";
      rawFragment = fallbackFragment;
    }
  } else {
    const [withoutFragment, fallbackFragment = ""] = trimmed.split("#", 2);
    rawPath = withoutFragment.split("?", 1)[0]?.trim() ?? "";
    rawFragment = fallbackFragment;
  }
  let decodedPath = rawPath;
  try {
    decodedPath = decodeURIComponent(rawPath);
  } catch {
    // Keep the raw path when markdown produced a partially-encoded href.
  }

  const slashNormalized = decodedPath.replace(/\\/g, "/");
  if (!slashNormalized.length) return null;

  const normalizedDrivePath = /^\/[A-Za-z]:\//.test(slashNormalized) ? slashNormalized.slice(1) : slashNormalized;
  const fromSuffix = splitWorkspacePathLineSuffix(normalizedDrivePath);
  const fromFragment = readWorkspacePathFragmentPosition(rawFragment);
  const normalizedPath = normalizePath(fromSuffix.path);
  if (!normalizedPath.length) return null;

  return {
    path: normalizedPath,
    startLine: fromFragment.startLine ?? fromSuffix.startLine,
    startColumn: fromFragment.startColumn ?? fromSuffix.startColumn,
    ...(decodedPath.includes("\\") ? { originalPath: splitWorkspacePathLineSuffix(decodedPath).path } : {}),
  };
}

const BACKSLASH_PLACEHOLDER = "\u0000";

/** The candidate as a path on the workspace's own machine, keeping a POSIX file name's backslashes. */
function candidatePathForWorkspaces(
  candidate: WorkspacePathLocation,
  workspaces: readonly Pick<FilesWorkspace, "rootPath">[],
): string {
  const root = workspaces[0]?.rootPath ?? "";
  if (!candidate.originalPath || !root.startsWith("/") || isWindowsAbsolutePath(root)) return normalizePath(candidate.path);
  return normalizePath(candidate.originalPath.replaceAll("\\", BACKSLASH_PLACEHOLDER)).replaceAll(BACKSLASH_PLACEHOLDER, "\\");
}

/**
 * Extensions that make a SINGLE-SEGMENT token look like a file but almost never
 * are one in agent prose. Without this, "the fix shipped in v1.2.60" and "see
 * example.com" both render as clickable file links — the trailing-dot-then-
 * alphanumerics test cannot tell them from `preload.ts`. A path with a
 * separator in it is exempt: `docs/example.com` really is a file.
 *
 * Version-like tokens are matched separately because their "extension" is
 * digits, which no real source file uses.
 */
const NON_FILE_SINGLE_SEGMENT_SUFFIXES = new Set([
  // NOT "sh": `install.sh` / `build.sh` are real files and far more likely in
  // agent prose than a Saint Helena domain.
  "com", "org", "net", "io", "ai", "dev", "gov", "edu", "app",
]);

/** A macOS `.app` application bundle itself (e.g. `/Applications/Safari.app` or `Safari.app`), not a source file inside one (`DAEX.app/Contents/...`). */
export function isMacAppBundlePath(path: string): boolean {
  const trimmed = path.trim().replace(/\/+$/, "");
  return /(?:^|\/)[^/]+\.app$/i.test(trimmed);
}

function singleSegmentLooksLikeProse(path: string): boolean {
  const suffix = path.match(/\.([A-Za-z0-9]{1,8})$/)?.[1];
  if (!suffix) return true;
  if (/^\d+$/.test(suffix)) return true;
  return NON_FILE_SINGLE_SEGMENT_SUFFIXES.has(suffix.toLowerCase());
}

/** Only slashes (`/`, `//`), outside the workspace (`../x`, `~/x`), macOS `.app` bundles, or shortened (`/tmp/claude-501/.../out.txt`): no file to open, except allowlisted harness artifacts. */
function namesNoWorkspaceFile(path: string): boolean {
  if (isMacAppBundlePath(path)) return true;
  if (isLikelyHarnessArtifactPath(path)) return false;
  if (/^\/+$/.test(path) || path === "." || path === ".." || path.startsWith("../") || path.startsWith("~/")) return true;
  return path.split("/").some((segment) => segment === "..." || segment === "…");
}

export function looksLikeWorkspacePath(value: string): boolean {
  const candidate = parseWorkspacePathLocation(value);
  if (!candidate || namesNoWorkspaceFile(candidate.path)) return false;
  const withoutLeadingSlash = candidate.path.startsWith("/") ? candidate.path.slice(1) : candidate.path;
  if (withoutLeadingSlash.includes("/")) return true;
  // Bare token: it still has to end in something file-shaped, and it must not
  // be a version number or a domain.
  if (!/\.[A-Za-z0-9]{1,8}$/.test(withoutLeadingSlash)) return false;
  return !singleSegmentLooksLikeProse(withoutLeadingSlash);
}

/** Characters a shell command, glob, option or expression has and a file path does not. */
const INLINE_CODE_NON_PATH_CHAR = /[\s|;&$<>*?`"'=,!{}]/;
/**
 * A host at the front (`mcp.example.com/mcp`, `localhost:3000/x`) makes it an
 * address, not a file. A macOS bundle (`DAEX.app/Contents/…`) is a path.
 */
const LEADING_HOST = /^(?:localhost(?::\d+)?|[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.(?:com|org|net|io|ai|dev|gov|edu|app|co|sh|me|so|xyz)(?::\d+)?)\/(?!Contents\/)/i;
/** Where an absolute path on a dev machine starts. `/api/v1/users` is a route, not a file. */
const KNOWN_ABSOLUTE_ROOT = /^\/(?:Users|home|tmp|private|var|Volumes|opt|usr|etc|mnt|srv|root|workspace|workspaces)\//;
/** Files people name without an extension. */
const EXTENSIONLESS_FILE_NAMES = new Set([
  "makefile", "dockerfile", "containerfile", "procfile", "gemfile", "rakefile", "podfile", "brewfile",
  "justfile", "vagrantfile", "jenkinsfile", "license", "readme", "codeowners", "changelog",
]);

/**
 * The workspace file inline code in a reply names, so it renders as a file
 * link, or null when it is just code. Stricter than `looksLikeWorkspacePath`: inline code is also where
 * agents put commands (`claude mcp add … https://…`), globs (`src/**`), options
 * and branch names (`origin/main`), and any of those drawn as a file chip that
 * opens Files is wrong. So a span with a space, a URL, or a shell character is
 * code. A path with more than one part needs a file-shaped last part
 * (`a/b.ts`, `apps/web/Dockerfile`, `.github/workflows`), a trailing `/`, a
 * leading `./`, or, when absolute, a machine root (`/Users/…`, `C:\…`).
 * The iPhone app mirrors this in `workInlineCodeNamesWorkspacePath`.
 */
export function inlineCodeWorkspacePath(value: string): WorkspacePathLocation | null {
  const text = value.trim();
  if (!text || INLINE_CODE_NON_PATH_CHAR.test(text) || text.includes("://")) return null;
  if (/^[-@]/.test(text) || LEADING_HOST.test(text)) return null;
  const candidate = parseWorkspacePathLocation(text);
  if (!candidate || namesNoWorkspaceFile(candidate.path)) return null;
  if (isLikelyHarnessArtifactPath(candidate.path)) return candidate;
  const path = candidate.path.replace(/^[A-Za-z]:\//, "/");
  // `npm:pkg`, `origin:main`: a colon left after the line suffix is not a path.
  if (path.includes(":")) return null;
  // A drive, a leading `./` or a trailing `/` says "path" outright (`src/`,
  // `./Dockerfile`); checked on the text, since parsing drops `./` and `/`.
  if (/^[A-Za-z]:[\\/]/.test(text) || text.startsWith("./") || text.endsWith("/")) return candidate;
  return looksLikeWorkspacePath(text) && inlineCodePathIsClear(path) ? candidate : null;
}

function inlineCodePathIsClear(path: string): boolean {
  const segments = path.split("/").filter(Boolean);
  // A bare drive (`C:` parses to `C:/`, then `/`) names no file. Without this
  // the `last` read below threw and took the whole chat down with it.
  if (segments.length === 0) return false;
  if (path.startsWith("/") ? KNOWN_ABSOLUTE_ROOT.test(path) : segments.length < 2) return true;
  const last = segments[segments.length - 1]!;
  return /\.[A-Za-z0-9]{1,10}$/.test(last)
    || last.startsWith(".")
    || segments[0]!.startsWith(".")
    || EXTENSIONLESS_FILE_NAMES.has(last.toLowerCase());
}

const EDITOR_FILE_LINK_PROTOCOLS = new Set(["cursor:", "vscode:", "vscode-insiders:"]);

/**
 * The absolute local path of an editor link an agent printed
 * (`cursor://file/<path>:12`), or null. Only a local file open qualifies:
 * anything naming another host, a port or credentials is not one.
 */
export function editorFileLinkPath(href: string): string | null {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  if (!EDITOR_FILE_LINK_PROTOCOLS.has(url.protocol) || url.hostname !== "file") return null;
  if (url.username || url.password || url.port || !url.pathname.startsWith("/")) return null;
  return url.pathname;
}

export function resolveWorkspacePathFromHref(href: string | undefined): WorkspacePathLocation | null {
  if (!href) return null;
  // Before the external check, which any `scheme://` link would satisfy.
  const editorPath = editorFileLinkPath(href);
  if (editorPath) return parseWorkspacePathLocation(editorPath);
  if (isExternalHref(href)) return null;
  const candidate = parseWorkspacePathLocation(href);
  if (!candidate) return null;
  return looksLikeWorkspacePath(href) ? candidate : null;
}

/**
 * Maps a path an agent reported onto a Files-tab target: which workspace owns
 * it, and the path relative to that workspace root.
 *
 * Absolute paths are matched against every known workspace root, preferring the
 * longest matching root (nested worktrees) and then the chat's own lane. All
 * comparisons run through `pathUtils`, so Windows drive letters, UNC roots, and
 * case-insensitive volumes behave. Relative paths are taken as already
 * workspace-relative and attributed to the chat's lane.
 */
export function resolveFilesNavigationTarget<W extends Pick<FilesWorkspace, "rootPath" | "laneId">>(args: {
  path: string | WorkspacePathLocation;
  /** Only the root and its lane are read — keeps test fixtures honest. */
  workspaces: readonly W[];
  fallbackLaneId: string | null;
}): {
  openFilePath: string;
  laneId: string | null;
  /** The workspace whose root matched an absolute path; null for a relative path. */
  workspace: W | null;
  startLine?: number;
  startColumn?: number;
} | null {
  const candidate = typeof args.path === "string" ? parseWorkspacePathLocation(args.path) : args.path;
  if (!candidate) return null;

  const normalizedCandidate = candidatePathForWorkspaces(candidate, args.workspaces);
  if (normalizedCandidate.startsWith("/") || isWindowsAbsolutePath(normalizedCandidate)) {
    const matches = args.workspaces
      .map((workspace) => ({
        workspace,
        rootPath: normalizePath(workspace.rootPath),
      }))
      .filter(({ rootPath }) => isPathEqualOrDescendant(normalizedCandidate, rootPath))
      .sort((left, right) => {
        // The deepest root owns the path: lane worktrees live inside the primary
        // checkout, so a chat in Primary quoting another lane's file matches both.
        if (right.rootPath.length !== left.rootPath.length) return right.rootPath.length - left.rootPath.length;
        const rightMatchesLane = right.workspace.laneId != null && right.workspace.laneId === args.fallbackLaneId ? 1 : 0;
        const leftMatchesLane = left.workspace.laneId != null && left.workspace.laneId === args.fallbackLaneId ? 1 : 0;
        return rightMatchesLane - leftMatchesLane;
      });

    const match = matches[0];
    if (!match) return null;
    const openFilePath = normalizedCandidate.slice(match.rootPath.length).replace(/^\/+/, "");
    if (!openFilePath.length) return null;
    return {
      openFilePath,
      laneId: match.workspace.laneId ?? args.fallbackLaneId ?? null,
      workspace: match.workspace,
      startLine: candidate.startLine,
      startColumn: candidate.startColumn,
    };
  }

  const openFilePath = normalizedCandidate.replace(/^\.\//, "");
  if (!openFilePath.length) return null;
  return {
    openFilePath,
    laneId: args.fallbackLaneId ?? null,
    workspace: null,
    startLine: candidate.startLine,
    startColumn: candidate.startColumn,
  };
}

/**
 * Opens a chat-emitted path in the Files tab, scoped to the chat's own lane.
 *
 * Provided once per chat surface so any markdown rendered underneath — replies,
 * plan cards, question previews — resolves paths the same way. `null` means no
 * chat surface is hosting this markdown (Settings previews, PR bodies); callers
 * must then render the path as inert text rather than guessing a URL.
 */
export type ChatWorkspacePathOpener = (path: string | WorkspacePathLocation) => void;

export type ChatWorkspacePathContextValue = {
  openWorkspacePath: ChatWorkspacePathOpener;
  /** Resolve a chat path across lanes and connected machines without navigating. */
  resolveWorkspacePath?: (path: string | WorkspacePathLocation) => Promise<ResolvedChatFileTarget>;
  /** Absolute worktree path → lane-relative, for display. */
  formatWorkspaceDisplayPath: (path: string) => string;
  /** Warm the workspace roots so display formatting can resolve. */
  ensureWorkspacesLoaded: () => void;
};

/**
 * False where chats render inside the Work route but with no Files panel beside
 * them: the CTO view is drawn over the Work page, so its router location says
 * `/work`, yet a file sent to the (hidden) tools pane never shows. There a file
 * opens in the Files tab instead.
 */
export const FilesPanelBesideChatContext = createContext(true);

export function useWorkspacePathOpener(args: {
  sessionId?: string | null;
  /**
   * The chat's lane. The router's `location.state.laneId` is folded in here
   * rather than at one call site, so the pane-level and list-level providers
   * cannot disagree about which lane a relative path belongs to.
   */
  laneId: string | null;
  navigate: (to: string, options: { state: Record<string, unknown> }) => void;
  /**
   * Machine that owns this chat, from the same router the chat's own calls use.
   * Null means the machine this project tab is already bound to. A chat on
   * another machine reports paths on THAT machine's disk, so every lookup below
   * has to be asked of it — otherwise the click resolves against the wrong
   * filesystem and quietly finds nothing.
   */
  runtimePin?: OpenProjectBinding | null;
  onOpened?: (openFilePath: string, laneId: string | null) => void;
}): ChatWorkspacePathContextValue {
  const { laneId: laneIdArg, sessionId, navigate, onOpened, runtimePin = null } = args;
  const location = useLocation();
  const routeState = location.state as { laneId?: unknown } | null;
  const laneId = laneIdArg
    ?? (typeof routeState?.laneId === "string" ? routeState.laneId : null);
  // The tools-pane Files panel only exists beside Work chats. Anywhere else (a
  // chat rendered under /prs, personal chats, the CTO view drawn over Work) the
  // full Files tab is the only destination that can actually show the file.
  const filesPanelBeside = useContext(FilesPanelBesideChatContext);
  const inWorkSurface = filesPanelBeside && location.pathname.startsWith("/work");
  const runtimePinRef = React.useRef(runtimePin);
  runtimePinRef.current = runtimePin;
  const surfaceProjectScopeKey = useFilesOpenProjectScopeKey();
  const surfaceProjectScopeKeyRef = React.useRef(surfaceProjectScopeKey);
  surfaceProjectScopeKeyRef.current = surfaceProjectScopeKey;
  const [workspaces, setWorkspaces] = React.useState<FilesWorkspace[]>(
    () => cachedFilesWorkspaces.get(machineCacheKey(runtimePin)) ?? [],
  );

  /**
   * Load the roots on demand. Chat surfaces deliberately do NOT fetch on mount —
   * every open chat would pay an IPC round trip — so resolution stays lazy and
   * callers that need lane-relative *display* (rather than navigation) ask for
   * it at the moment they render paths, e.g. when a files-changed summary is
   * expanded.
   */
  const ensureWorkspacesLoaded = React.useCallback(() => {
    void loadFilesWorkspaces(runtimePinRef.current).then((next) => setWorkspaces(next));
  }, []);

  const resolveWorkspacePath = React.useCallback(
    async (path: string | WorkspacePathLocation): Promise<ResolvedChatFileTarget> => {
      return await resolveChatWorkspaceFileTarget({
        path,
        laneId,
        pin: runtimePinRef.current,
        onWorkspacesLoaded: setWorkspaces,
      });
    },
    [laneId],
  );

  const openWorkspacePath = React.useCallback(async (path: string | WorkspacePathLocation) => {
    const chatPin = runtimePinRef.current;
    // Capture the originating project surface's scope before awaiting file
    // lookup so switching to another project mid-lookup never stamps the
    // request with the newly active project's scope.
    const originatingProjectScopeKey = surfaceProjectScopeKeyRef.current;
    const rawPath = typeof path === "string" ? path : path.path;
    const trimmedRawPath = rawPath.trim();
    if (isMacAppBundlePath(trimmedRawPath)) {
      showToast({
        title: "Desktop application",
        message: `${trimmedRawPath} is an application bundle, not a workspace file.`,
        tone: "info",
      });
      return;
    }
    if (
      (trimmedRawPath.startsWith("~/") || trimmedRawPath.startsWith("~\\"))
      && isLikelyHarnessArtifactPath(trimmedRawPath)
    ) {
      openHarnessArtifactPreview({
        sessionId,
        workspaceId: laneId,
        path: rawPath,
        pin: chatPin,
        line: typeof path === "string" ? undefined : path.startLine,
      });
      return;
    }

    const resolved = await resolveWorkspacePath(path);
    if (resolved.kind === "outside") {
      if (isLikelyHarnessArtifactPath(rawPath)) {
        openHarnessArtifactPreview({
          sessionId,
          workspaceId: laneId,
          path: rawPath,
          pin: chatPin,
          line: typeof path === "string" ? undefined : path.startLine,
        });
        return;
      }
      showToast({
        title: "Can't open that file",
        message: `${rawPath} isn't inside this project.`,
        tone: "error",
      });
      return;
    }

    if (resolved.kind === "missing") {
      showToast({
        title: "Can't find that file",
        message: resolved.hasDirectory
          ? `${resolved.path} doesn't exist in ${resolved.workspaceName ?? "this project"}.`
          : `Nothing named ${resolved.path} in ${resolved.workspaceName ?? "this project"}.`,
        tone: "error",
      });
      return;
    }

    const laneState = resolved.laneId ? { laneId: resolved.laneId } : {};
    const workspaceState = resolved.workspaceId && !("unverified" in resolved && resolved.unverified)
      ? { workspaceId: resolved.workspaceId }
      : {};
    const pinState = resolved.pin ? { filesPin: resolved.pin } : {};

    if (resolved.kind === "ambiguous") {
      navigate("/files", { state: { ...laneState, ...workspaceState, ...pinState, searchQuery: resolved.query } });
      return;
    }

    // A file belonging to this chat's own lane AND machine opens right next to
    // the conversation in the Work tools pane (even when the chat runs on a
    // paired/cloud machine, since WorkFilesTool mounts with the chat's pin).
    // Files on another lane or another machine open in the full Files tab with
    // the winning `filesPin`, `workspaceId`, and `laneId`.
    const sameMachineAsChat = (resolved.pin?.key ?? null) === (chatPin?.key ?? null);
    const belongsToThisChatsLane = resolved.laneId != null && resolved.laneId === laneId;
    if (sameMachineAsChat && belongsToThisChatsLane && inWorkSurface) {
      requestFilesOpenInTools({
        path: resolved.path,
        laneId: resolved.laneId,
        pin: resolved.pin,
        pathType: resolved.pathType,
        line: resolved.startLine,
        column: resolved.startColumn,
        projectScopeKey: originatingProjectScopeKey,
        nonce: nextFilesOpenNonce(),
      });
      onOpened?.(resolved.path, resolved.laneId);
      return;
    }

    navigate("/files", {
      state: {
        openFilePath: resolved.path,
        ...laneState,
        ...workspaceState,
        ...(typeof resolved.startLine === "number" ? { startLine: resolved.startLine } : {}),
        ...(typeof resolved.startColumn === "number" ? { startColumn: resolved.startColumn } : {}),
        ...(resolved.pathType === "directory" ? { openPathType: "directory" } : {}),
        ...pinState,
      },
    });
    onOpened?.(resolved.path, resolved.laneId);
  }, [inWorkSurface, laneId, sessionId, navigate, onOpened, resolveWorkspacePath]);

  const formatWorkspaceDisplayPath = React.useCallback((path: string): string => (
    resolveFilesNavigationTarget({ path, workspaces, fallbackLaneId: laneId })?.openFilePath ?? path
  ), [workspaces, laneId]);

  return React.useMemo(
    () => ({ openWorkspacePath, resolveWorkspacePath, formatWorkspaceDisplayPath, ensureWorkspacesLoaded }),
    [openWorkspacePath, resolveWorkspacePath, formatWorkspaceDisplayPath, ensureWorkspacesLoaded],
  );
}

const ChatWorkspacePathContext = createContext<ChatWorkspacePathContextValue | null>(null);

export function ChatWorkspacePathProvider({
  value,
  children,
}: {
  value: ChatWorkspacePathContextValue | null;
  children: React.ReactNode;
}) {
  return (
    <ChatWorkspacePathContext.Provider value={value}>
      {children}
    </ChatWorkspacePathContext.Provider>
  );
}

export function useChatWorkspacePaths(): ChatWorkspacePathContextValue | null {
  return useContext(ChatWorkspacePathContext);
}

export function useChatWorkspacePathOpener(): ChatWorkspacePathOpener | null {
  return useContext(ChatWorkspacePathContext)?.openWorkspacePath ?? null;
}
