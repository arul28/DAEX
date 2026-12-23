/**
 * The origin of an account project, and the new one a tab takes after Publish
 * to GitHub. A leaf module (shared code only): the web adapter reads it too.
 */
import { accountProjectOrigins, accountProjectStorageKind, type AccountProjectView } from "../../shared/accountProject";
import { adeCloudAccountProjectId } from "../../shared/adeCloud/binding";
import { DAEX_SLUG_PATTERN, isDaexHostedRemote, parseCodeHostRemote } from "../../shared/codeHost";
import { normalizeGitRemoteIdentity } from "../../shared/crossMachineHandoff";

/**
 * Canonical HTTPS origin URL for an account project, derived from `repoKey` or
 * `stableId` for DAEX-hosted repositories (`https://git.ade-app.dev/p/<slug>`).
 * Returns null for local-only projects (never synthesizes `https://local:...` or
 * `https://daex/p/<display-name>`).
 */
export function canonicalAccountProjectOrigin(
  project: Pick<AccountProjectView, "host" | "owner" | "name">
    & Partial<Pick<AccountProjectView, "storageKind" | "repoKey" | "stableId">>,
): string | null {
  if (project.storageKind === "local" || project.repoKey?.startsWith("local:") || project.host === "local") {
    return null;
  }
  const rawKey = project.repoKey?.trim() ?? "";
  if (rawKey) {
    const stripped = rawKey.startsWith("repo:") ? rawKey.slice("repo:".length) : rawKey;
    const parsed = parseCodeHostRemote(stripped);
    if (parsed && parsed.kind !== "local" && parsed.baseUrl && parsed.path) {
      return `${parsed.baseUrl.replace(/\/+$/, "")}/${parsed.path}`;
    }
    if (stripped && !stripped.startsWith("local:") && !stripped.startsWith("daex/") && stripped.includes("/")) {
      return `https://${stripped}`;
    }
  }
  if (project.storageKind === "daex" || project.host === "daex") {
    const slug = project.stableId?.trim().toLowerCase();
    if (slug && DAEX_SLUG_PATTERN.test(slug)) {
      return `https://git.ade-app.dev/p/${slug}`;
    }
    return null;
  }
  const host = project.host?.trim() || "github.com";
  const owner = project.owner?.trim();
  const name = project.name?.trim();
  if (!owner || !name) return null;
  return `https://${host}/${owner}/${name}`;
}

/**
 * The GitHub origin of a tab or a reader that still names the DAEX repository
 * its project left, or null when nothing changed. The immutable account
 * project id decides; an address alone matches through the project's aliases.
 */
export function publishedOriginOf(
  named: { projectId?: string | null; gitOriginUrl?: string | null },
  projects: readonly AccountProjectView[],
): string | null {
  const origin = named.gitOriginUrl?.trim();
  if (!origin || !isDaexHostedRemote(origin)) return null;
  const id = named.projectId ? adeCloudAccountProjectId(named.projectId) : null;
  const address = normalizeGitRemoteIdentity(origin);
  const project = (id ? projects.find((entry) => entry.id === id) : undefined)
    ?? projects.find((entry) => address != null && accountProjectOrigins(entry).includes(address));
  if (!project || accountProjectStorageKind(project) !== "github") return null;
  const next = canonicalAccountProjectOrigin(project);
  return next && !isDaexHostedRemote(next) ? next : null;
}
