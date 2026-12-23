/**
 * The form a "Connect GitHub" press on the web left behind. The connect leaves
 * the page, so what the person typed waits in this browser tab, for their
 * account only and for a short time. Coming back opens the same window with
 * the same fields. It never submits anything.
 */
import { ACCOUNT_PROJECT_ID_PATTERN } from "../../shared/accountProject";
import { registerAccountOwnedCache } from "../state/accountOwnedCaches";
import { isWebClientMode } from "./webClientMode";

export type PublishFormDraft = {
  accountProjectId: string;
  owner: string;
  name: string;
  description: string;
  isPrivate: boolean;
};

export type NewProjectFormDraft = {
  name: string;
  /** Null while the repository name follows the project name. */
  repoSlug: string | null;
  owner: string;
  description: string;
  isPrivate: boolean;
};

export type GithubReturnForm =
  | { kind: "publish"; form: PublishFormDraft }
  | { kind: "new-project"; form: NewProjectFormDraft };

const STORAGE_KEY = "ade.web.githubReturnForm.v1";
const TTL_MS = 15 * 60_000;

function textOf(value: unknown, max: number): string | null {
  return typeof value === "string" && value.length <= max ? value : null;
}

function coerceForm(kind: unknown, value: unknown): GithubReturnForm | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  const name = textOf(row.name, 200);
  const owner = textOf(row.owner, 100);
  const description = textOf(row.description, 400);
  if (name == null || owner == null || description == null) return null;
  // Anything but a clear "public" comes back as private.
  const common = { name, owner, description, isPrivate: row.isPrivate !== false };
  if (kind === "publish") {
    const accountProjectId = textOf(row.accountProjectId, 100);
    return accountProjectId && ACCOUNT_PROJECT_ID_PATTERN.test(accountProjectId)
      ? { kind, form: { ...common, accountProjectId } }
      : null;
  }
  return kind === "new-project" ? { kind, form: { ...common, repoSlug: textOf(row.repoSlug, 200) } } : null;
}

/** Keeps the form while GitHub has the page. Desktop never leaves the window, so it keeps nothing. */
export function keepGithubReturnForm(userId: string | null | undefined, kept: GithubReturnForm): void {
  if (!isWebClientMode() || !userId) return;
  try {
    window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ v: 1, userId, at: Date.now(), ...kept }));
  } catch {
    // No session storage: the form starts empty after the return.
  }
}

/** The form this account left, or null. It stays until `clearGithubReturnForm`. */
export function readGithubReturnForm(userId: string | null | undefined): GithubReturnForm | null {
  if (!isWebClientMode() || !userId) return null;
  try {
    const row = JSON.parse(window.sessionStorage.getItem(STORAGE_KEY) ?? "null") as Record<string, unknown> | null;
    if (!row) return null;
    const age = typeof row.at === "number" ? Date.now() - row.at : Number.POSITIVE_INFINITY;
    const kept = row.v === 1 && row.userId === userId && age >= 0 && age < TTL_MS ? coerceForm(row.kind, row.form) : null;
    if (!kept) clearGithubReturnForm();
    return kept;
  } catch {
    clearGithubReturnForm();
    return null;
  }
}

export function clearGithubReturnForm(): void {
  try {
    window.sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    // Nothing kept.
  }
}

registerAccountOwnedCache("githubReturnForm", clearGithubReturnForm);
