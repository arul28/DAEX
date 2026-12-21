import { normalizeGitRemoteIdentity, isHostedRepositoryOrigin } from "./crossMachineHandoff";

/**
 * Pure, host-neutral Git repository identity and capability model.
 *
 * Zero Node imports: shared by Desktop (main + renderer), CLI/Brain, Web, and
 * Account Directory so every surface agrees on what kind of host a remote URL
 * belongs to (`github`, `github_enterprise`, `daex`, `local`, `other_git`) and
 * which capabilities that host supports.
 */

export type CodeHostKind =
  | "github"
  | "github_enterprise"
  | "daex"
  | "local"
  | "other_git";

export type CodeHostCapability =
  | "createRepo"
  | "changeRequests"
  | "checks"
  | "issues"
  | "webhooks"
  | "partialClone"
  | "autoSave";

export type CodeHostRef = {
  kind: CodeHostKind;
  /** Canonical host label: "github.com", "<ghe-host>", "daex", "local", or raw git host ("gitlab.com"). */
  host: string;
  /** HTTPS base URL (e.g. "https://github.com", "https://git.ade-app.dev"), or null for local-only. */
  baseUrl: string | null;
  /** Generalized repository path (supports GitHub "owner/name", DAEX "p/<slug>", or GitLab "group/sub/repo"). */
  path: string;
  /** Normalized account repo key ("repo:<host>/<path>" or "local:<machineKey>:<checkoutId>"). */
  repoKey: string;
  /** Host-assigned immutable text identifier (GitHub numeric id as string, DAEX slug, local "<machineKey>:<checkoutId>"). */
  stableId: string | null;
  /** Optional owner/namespace segment (for UI and GitHub App installation lookup). */
  owner: string | null;
  /** Repository leaf name (or slug for DAEX when display name is held on AccountProjectView). */
  name: string;
};

/** Shared ref prefix for hidden per-turn DAEX saves (change here if Artifacts requires refs/notes/daex-save/). */
export const DAEX_SAVE_REF_PREFIX = "refs/daex/save/";
/** Local-only offline fallback save ref prefix when the DAEX remote cannot be reached. */
export const DAEX_LOCAL_SAVE_REF_PREFIX = "refs/daex/local-save/";
/** Default DAEX Git proxy hosts (production and dev). */
export const DAEX_GIT_HOSTS: ReadonlySet<string> = new Set(["git.ade-app.dev", "git-dev.ade-app.dev"]);
/** Opaque 24-character lowercase alphanumeric repository slug for DAEX-hosted repos. */
export const DAEX_SLUG_PATTERN = /^[a-z0-9]{24}$/;

export interface CodeHostIdentityParser {
  readonly kind: CodeHostKind;
  parseRemote(url: string | null | undefined): CodeHostRef | null;
  capabilities(ref: CodeHostRef): ReadonlySet<CodeHostCapability>;
  canonicalCloneUrl(ref: CodeHostRef): string | null;
}

const GITHUB_DOT_COM_HOSTS = new Set(["github.com", "www.github.com", "ssh.github.com"]);
const REPO_PART = /^[a-z0-9_.-]+$/;
const LOCAL_REPO_KEY_PATTERN = /^local:([\x21-\x7e]{1,128}:[A-Za-z0-9][A-Za-z0-9_:-]{0,127})$/;

const GITHUB_CAPABILITIES: ReadonlySet<CodeHostCapability> = new Set([
  "createRepo",
  "changeRequests",
  "checks",
  "issues",
  "webhooks",
  "partialClone",
]);

const DAEX_CAPABILITIES: ReadonlySet<CodeHostCapability> = new Set([
  "createRepo",
  "autoSave",
]);

const EMPTY_CAPABILITIES: ReadonlySet<CodeHostCapability> = new Set();

function isDaexHost(bareHost: string, extraDaexHosts?: readonly string[]): boolean {
  const lower = bareHost.toLowerCase();
  if (DAEX_GIT_HOSTS.has(lower)) return true;
  if (!extraDaexHosts?.length) return false;
  return extraDaexHosts.some((candidate) => candidate.trim().toLowerCase().replace(/:\d+$/, "") === lower);
}

function githubHostKind(bareHost: string): "github" | "github_enterprise" | null {
  if (GITHUB_DOT_COM_HOSTS.has(bareHost)) return "github";
  if (/^[a-z0-9-]+\.ghe\.com$/.test(bareHost)) return "github_enterprise";
  if (/^github\.[a-z0-9.-]+\.[a-z]{2,}$/.test(bareHost)) return "github_enterprise";
  return null;
}

function stripUrlCredential(identity: string): string {
  return identity.replace(/^[^/@]+@/, "");
}

function normalizeCandidateIdentity(url: string): string | null {
  const trimmed = url.trim();
  if (!trimmed) return null;
  const unwrapped = trimmed.startsWith("repo:") ? trimmed.slice("repo:".length) : trimmed;
  const identity = normalizeGitRemoteIdentity(unwrapped);
  if (!identity) return null;
  const cleaned = stripUrlCredential(identity).replace(/\/+$/, "");
  if (!isHostedRepositoryOrigin(cleaned)) return null;
  return cleaned;
}

/**
 * Parse a Git remote URL, `repo:<host>/<path>` key, or `local:<machine>:<checkout>`
 * key into a structured {@link CodeHostRef}, or null when it does not name a
 * recognized remote or local project key.
 */
export function parseCodeHostRemote(
  url: string | null | undefined,
  extraDaexHosts?: readonly string[],
): CodeHostRef | null {
  const trimmed = typeof url === "string" ? url.trim() : "";
  if (!trimmed) return null;

  const localMatch = LOCAL_REPO_KEY_PATTERN.exec(trimmed);
  if (localMatch?.[1]) {
    const stableId = localMatch[1];
    const colon = stableId.indexOf(":");
    const checkoutId = colon >= 0 ? stableId.slice(colon + 1) : stableId;
    return {
      kind: "local",
      host: "local",
      baseUrl: null,
      path: stableId,
      repoKey: trimmed,
      stableId,
      owner: "local",
      name: checkoutId,
    };
  }

  const normalized = normalizeCandidateIdentity(trimmed);
  if (!normalized) return null;

  const segments = normalized.split("/").filter(Boolean);
  if (segments.length < 2) return null;
  const rawHost = segments[0]!;
  const bareHost = rawHost.replace(/:\d+$/, "");
  const pathSegments = segments.slice(1);

  if (isDaexHost(bareHost, extraDaexHosts)) {
    if (pathSegments.length !== 2 || pathSegments[0] !== "p") return null;
    const slug = pathSegments[1]!;
    if (!DAEX_SLUG_PATTERN.test(slug)) return null;
    const repoPath = `p/${slug}`;
    return {
      kind: "daex",
      host: "daex",
      baseUrl: `https://${rawHost}`,
      path: repoPath,
      repoKey: `repo:${rawHost}/${repoPath}`,
      stableId: slug,
      owner: "p",
      name: slug,
    };
  }

  const ghKind = githubHostKind(bareHost);
  if (ghKind) {
    if (pathSegments.length !== 2) return null;
    const [owner, name] = pathSegments as [string, string];
    if (!REPO_PART.test(owner) || !REPO_PART.test(name) || name === "." || name === "..") return null;
    const host = ghKind === "github" ? "github.com" : rawHost;
    const repoPath = `${owner}/${name}`;
    return {
      kind: ghKind,
      host,
      baseUrl: `https://${host}`,
      path: repoPath,
      repoKey: `repo:${host}/${repoPath}`,
      stableId: null,
      owner,
      name,
    };
  }

  const leaf = pathSegments[pathSegments.length - 1]!;
  if (leaf === "." || leaf === "..") return null;
  const repoPath = pathSegments.join("/");
  return {
    kind: "other_git",
    host: rawHost,
    baseUrl: `https://${rawHost}`,
    path: repoPath,
    repoKey: `repo:${rawHost}/${repoPath}`,
    stableId: null,
    owner: pathSegments.length >= 2 ? pathSegments[0]! : null,
    name: leaf,
  };
}

/** Capabilities supported by a code host reference or kind. */
export function codeHostCapabilities(
  refOrKind: CodeHostRef | CodeHostKind | null | undefined,
): ReadonlySet<CodeHostCapability> {
  const kind = typeof refOrKind === "string" ? refOrKind : refOrKind?.kind;
  switch (kind) {
    case "github":
    case "github_enterprise":
      return GITHUB_CAPABILITIES;
    case "daex":
      return DAEX_CAPABILITIES;
    case "local":
    case "other_git":
    default:
      return EMPTY_CAPABILITIES;
  }
}

function resolveRef(
  urlOrRef: string | CodeHostRef | null | undefined,
  extraDaexHosts?: readonly string[],
): CodeHostRef | null {
  if (!urlOrRef) return null;
  if (typeof urlOrRef === "string") return parseCodeHostRemote(urlOrRef, extraDaexHosts);
  return urlOrRef;
}

/** Whether the host supports `--filter=blob:none` partial clones. False for DAEX Artifacts hosts. */
export function supportsPartialClone(
  urlOrRef: string | CodeHostRef | null | undefined,
  extraDaexHosts?: readonly string[],
): boolean {
  return codeHostCapabilities(resolveRef(urlOrRef, extraDaexHosts)).has("partialClone");
}

/** Whether the host supports pull requests (`github` and `github_enterprise` only in v1). */
export function supportsPullRequests(
  urlOrRef: string | CodeHostRef | null | undefined,
  extraDaexHosts?: readonly string[],
): boolean {
  return codeHostCapabilities(resolveRef(urlOrRef, extraDaexHosts)).has("changeRequests");
}

/** Whether `url` points to a DAEX-hosted Cloudflare Artifacts Git proxy repository. */
export function isDaexHostedRemote(
  url: string | null | undefined,
  extraDaexHosts?: readonly string[],
): boolean {
  return parseCodeHostRemote(url, extraDaexHosts)?.kind === "daex";
}

/** Extract the 24-character opaque slug from a DAEX-hosted remote URL or repoKey, or null. */
export function daexSlugFromRemote(
  url: string | null | undefined,
  extraDaexHosts?: readonly string[],
): string | null {
  const ref = parseCodeHostRemote(url, extraDaexHosts);
  return ref?.kind === "daex" ? ref.stableId : null;
}

/** Extract the HTTPS git hostname from a DAEX CodeHostRef (e.g. "git.ade-app.dev"). */
export function daexGitHostFromRef(ref: CodeHostRef | null | undefined): string | null {
  if (!ref || ref.kind !== "daex" || !ref.baseUrl) return null;
  try {
    return new URL(ref.baseUrl).host.toLowerCase();
  } catch {
    return null;
  }
}

/** Git credential config keys scoped to a DAEX hosted-git host (e.g. `git.ade-app.dev`). */
export function daexGitCredentialConfigKeys(host = "git.ade-app.dev"): {
  scope: string;
  useHttpPathKey: string;
  interactiveKey: string;
  helperKey: string;
} {
  const cleanHost = host.trim().toLowerCase() || "git.ade-app.dev";
  const scope = `https://${cleanHost}`;
  return {
    scope,
    useHttpPathKey: `credential.${scope}.useHttpPath`,
    interactiveKey: `credential.${scope}.interactive`,
    helperKey: `credential.${scope}.helper`,
  };
}

/** Canonical HTTPS clone URL for a parsed code host reference, or null for local-only refs. */
export function canonicalCloneUrl(ref: CodeHostRef): string | null {
  if (!ref.baseUrl || !ref.path) return null;
  const base = ref.baseUrl.replace(/\/+$/, "");
  const cleanPath = ref.path.replace(/^\/+/, "").replace(/\.git$/i, "");
  return `${base}/${cleanPath}.git`;
}

/** Build the canonical HTTPS clone URL for a DAEX-hosted repository slug. */
export function daexCloneUrl(slug: string, gitHost = "git.ade-app.dev"): string {
  const host = gitHost.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/+$/, "");
  return `https://${host}/p/${slug.trim().toLowerCase()}.git`;
}

/** Map an origin URL (or missing origin) to a `CodeHostKind`, defaulting to `"local"`. */
export function codeHostKindFromOrigin(
  origin: string | null | undefined,
  extraDaexHosts?: readonly string[],
): CodeHostKind {
  return parseCodeHostRemote(origin, extraDaexHosts)?.kind ?? "local";
}

export const GITHUB_IDENTITY_PARSER: CodeHostIdentityParser = {
  kind: "github",
  parseRemote: (url) => {
    const parsed = parseCodeHostRemote(url);
    return parsed && (parsed.kind === "github" || parsed.kind === "github_enterprise") ? parsed : null;
  },
  capabilities: (ref) => codeHostCapabilities(ref),
  canonicalCloneUrl,
};

export const DAEX_IDENTITY_PARSER: CodeHostIdentityParser = {
  kind: "daex",
  parseRemote: (url) => {
    const parsed = parseCodeHostRemote(url);
    return parsed?.kind === "daex" ? parsed : null;
  },
  capabilities: (ref) => codeHostCapabilities(ref),
  canonicalCloneUrl,
};
