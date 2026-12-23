import { captureError } from "../../../shared/sentry/capture";
import { DAEX_SLUG_PATTERN, daexSlugFromRemote } from "../../../shared/codeHost";
import { pathKey } from "../shared/pathCompare";
import fs from "node:fs";
import path from "node:path";
import {
  ACCOUNT_PROJECT_ID_PATTERN, coerceAccountProjectView, type AccountProjectMetadata, type AccountProjectView,
  accountProjectStorageKind,
} from "../../../shared/accountProject";
import { readBoundedAccountDirectoryJson } from "../../../shared/accountDirectory";

export function accountProjectStatePath(adeDir: string) {
  return path.join(adeDir, "account-projects.json");
}

// Read only a complete snapshot for the current account. The brain owns
// upgrades and publication of this file.
export function readProjectSnapshot(adeDir: string, userId: string | null) {
  if (!userId) return null;
  try {
    const state = JSON.parse(fs.readFileSync(accountProjectStatePath(adeDir), "utf8")) as {
      version: number; userId: string; cursor: number; projects: Record<string, AccountProjectView>;
    };
    if ((state.version !== 2 && state.version !== 1) || state.userId !== userId || !Number.isSafeInteger(state.cursor)
      || !state.projects || typeof state.projects !== "object") return null;
    return { projects: state.projects, cursor: state.cursor };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") captureError(new Error("Account project snapshot unavailable"));
    return null;
  }
}

type Link = { accountProjectId?: string; accountProjectUserId?: string };

export function createAccountProjectMetadata(args: {
  adeDir: string;
  userId(): string | null;
  baseUrl(): string | null;
  token(): Promise<string | null>;
  warn(event: string): void;
}) {
  // Registry links and directory snapshots belong to one signed-in account.
  // Never read a multi-MB list once per folder in a catalog.
  let stamp = "";
  let rows: Record<string, AccountProjectView> = {};
  const pending = new Map<string, { project: AccountProjectView; cursor: number }>();
  const detecting = new Set<string>();
  function snapshot(user: string): Record<string, AccountProjectView> {
    let stat: fs.Stats | undefined;
    try { stat = fs.statSync(accountProjectStatePath(args.adeDir), { throwIfNoEntry: false }); }
    catch { args.warn("project.snapshot_stat_failed"); return {}; }
    const version = [user, stat?.ino, stat?.mtimeMs, stat?.size].join(":");
    if (stamp !== version) {
      stamp = version;
      const state = readProjectSnapshot(args.adeDir, user);
      rows = state?.projects ?? {};
      for (const [id, change] of pending) {
        if (!rows[id] || (state?.cursor ?? -1) >= change.cursor) pending.delete(id);
        else rows[id] = change.project;
      }
    }
    return rows;
  }
  const linked = (record: Link | null): AccountProjectView | null => {
    if (!record?.accountProjectId || !record.accountProjectUserId || record.accountProjectUserId !== args.userId()) return null;
    const row = snapshot(record.accountProjectUserId)[record.accountProjectId];
    return row && !row.removedAt && !row.mergedInto ? row : null;
  };
  function byScope(scope: string | null): AccountProjectView | null {
    const user = scope && args.userId();
    if (!user) return null;
    return Object.values(snapshot(user)).find((row) =>
      !row.removedAt && !row.mergedInto && (row.repoKey === scope || row.aliases.includes(scope!))) ?? null;
  }
  async function update(row: Pick<AccountProjectView, "id">, patch: AccountProjectMetadata): Promise<AccountProjectView> {
    const owner = args.userId();
    const base = args.baseUrl();
    const token = await args.token();
    if (!owner || !token || !base || owner !== args.userId() || !ACCOUNT_PROJECT_ID_PATTERN.test(row.id)) throw new Error("Sign in again to update this project.");
    const response = await fetch(new URL(`/account/projects/${row.id}/metadata`, base), {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(12_000),
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(patch),
    });
    if (!response.ok) throw new Error("Could not save the project to your account. Try again.");
    const answer = await readBoundedAccountDirectoryJson(response) as { project: unknown; cursor: number };
    const project = coerceAccountProjectView(answer.project);
    if (!project || project.id !== row.id || owner !== args.userId()) throw new Error("Project is no longer available.");
    if (!snapshot(owner)[row.id]) return project;
    const previous = pending.get(project.id);
    if (previous && previous.cursor > answer.cursor) return previous.project;
    pending.set(project.id, { cursor: answer.cursor, project });
    rows[project.id] = project;
    return project;
  }
  function detect(row: AccountProjectView, iconDataUrl: string | null) {
    // The files of a local-only project stay on this computer, its images too.
    if (accountProjectStorageKind(row) === "local") return;
    if (row.iconSource || !iconDataUrl?.startsWith("data:image/png;base64,") || detecting.has(row.id)) return;
    detecting.add(row.id);
    void update(row, { iconSource: "detected", iconDataUrl })
      .catch(() => args.warn("project.detected_icon_upload_failed"))
      .finally(() => detecting.delete(row.id));
  }
  return { linked, byScope, update, detect };
}

export type ProjectMetadataClient = ReturnType<typeof createAccountProjectMetadata>;

export function resolveAccountProjectIdByDaexSlugFromCache(adeDir: string, userId: string | null, slug: string): string | null {
  const clean = slug.trim().toLowerCase();
  if (!DAEX_SLUG_PATTERN.test(clean)) return null;
  const rows = readProjectSnapshot(adeDir, userId)?.projects ?? {};
  return Object.values(rows).find((project) => project && project.removedAt == null && project.mergedInto == null
    && (project.stableId === clean || daexSlugFromRemote(project.repoKey) === clean
      || project.aliases?.some((alias) => daexSlugFromRemote(alias) === clean)))?.id ?? null;
}

export function localAccountProjectId(adeDir: string, userId: string, machineKey: string | null | undefined, root: string): string | null {
  if (!machineKey) return null;
  const rows = readProjectSnapshot(adeDir, userId)?.projects ?? {};
  return Object.values(rows).find((p) => p?.host === "local" && p.removedAt == null && p.mergedInto == null
    && p.copies?.some((copy) => copy.machineKey === machineKey && copy.rootPath && pathKey(copy.rootPath) === pathKey(root)))?.id ?? null;
}
