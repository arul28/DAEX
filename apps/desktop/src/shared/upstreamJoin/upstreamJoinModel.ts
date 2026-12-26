/**
 * What the "Add your project" form of DAEX Upstream knows about a project, read
 * from GitHub's public API by the person's own browser or app. GitHub limits
 * reads with no sign-in, so each answer can be missing and the form still works.
 */
import type { CloudUpstreamJoinAnswer } from "../../../../account-directory/src/cloud/contract";
import { UPSTREAM_MAX_OPEN_PULLS, UPSTREAM_RULES_PATH, UPSTREAM_STRANGERS, parseUpstreamRules, upstreamRepoOf, type UpstreamRulesAnswer } from "../../../../account-directory/src/cloud/upstreamRules";
import { githubAvatarAt } from "../githubAvatar";

export type JoinLabel = { name: string; color: string | null };
/** `labels` null: GitHub did not give them, which is not the same as a project without labels. */
export type JoinProject = { repo: string; branch: string; avatar: string | undefined; description: string; labels: JoinLabel[] | null };
export type JoinIssue = { number: number; title: string; labels: JoinLabel[] };
/** `total`: every open issue with these labels. `issues`: the newest of them that people may start. `whole`: these are all of them. */
export type JoinIssues = { total: number; issues: JoinIssue[]; whole: boolean };
/** The rules file on the project's main branch, or the open pull request that brings it. */
export type JoinFile = { there: true; answer: UpstreamRulesAnswer } | { there: false; pull: { number: number; url: string } | null };
export type JoinResult = CloudUpstreamJoinAnswer | { state: "refused"; message: string };

const API = "https://api.github.com";
const PREVIEW_READ = 60;
const ISSUES_READ = 100;
const LABELS_READ = 100;
const PULLS_READ = 30;
/** GitHub allows 60 reads an hour here. */
const LABEL_PAGES = 10;

/** The labels most projects have for new people. */
export const USUAL_LABELS: JoinLabel[] = [
  { name: "good first issue", color: "7057ff" },
  { name: "help wanted", color: "008672" },
  { name: "bug", color: "d73a4a" },
  { name: "documentation", color: "0075ca" },
];

/** A label without GitHub's `:emoji:` codes. */
export const labelWords = (name: string): string => name.replace(/:[\w+-]+:\s*/g, "").replace(/^[\s-]+/, "").trim() || name;
const plain = (name: string): string => labelWords(name).toLowerCase().replace(/[-_\s]+/g, " ");

/** The labels that open issues have, first; then the ones that ask for help; then the project's own order. */
export function rankLabels(labels: JoinLabel[], counts: ReadonlyMap<string, number> | null): JoinLabel[] {
  const rank = (label: JoinLabel) => {
    const at = USUAL_LABELS.findIndex((usual) => usual.name === plain(label.name));
    return (counts && !counts.get(labelKey(label.name)) ? 100 : 0) + (at < 0 ? USUAL_LABELS.length : at);
  };
  return [...labels].sort((a, b) => rank(a) - rank(b));
}
/** GitHub compares label names without their case. */
export const labelKey = (name: string): string => name.toLowerCase();

type RawLabel = { name: string; color?: string | null };
const labelOf = ({ name, color }: RawLabel): JoinLabel => ({ name, color: color && /^[0-9a-f]{6}$/i.test(color) ? color : null });
/** GitHub lets a browser keep an answer for a minute. `fresh`: ask again now. */
const init = (signal: AbortSignal, fresh = false): RequestInit => ({ credentials: "omit", signal, headers: { accept: "application/vnd.github+json" }, ...(fresh ? { cache: "no-cache" } : {}) });

/** The project's labels, or as many as GitHub gave. Null: none came. */
async function readLabels(repo: string, signal: AbortSignal): Promise<JoinLabel[] | null> {
  let labels: JoinLabel[] | null = null;
  try {
    for (let page = 1; page <= LABEL_PAGES; page += 1) {
      const response = await fetch(`${API}/repos/${repo}/labels?per_page=${LABELS_READ}&page=${page}`, init(signal));
      if (!response.ok) break;
      const read = (await response.json()) as RawLabel[];
      labels = [...(labels ?? []), ...read.map(labelOf)];
      if (read.length < LABELS_READ) break;
    }
  } catch {
    // The form goes on with the labels it has.
  }
  return labels;
}

/** `missing`: no public project has this name. Null: GitHub did not answer. */
export async function readJoinProject(repo: string, signal: AbortSignal): Promise<JoinProject | "missing" | null> {
  try {
    const [project, labels] = await Promise.all([fetch(`${API}/repos/${repo}`, init(signal)), readLabels(repo, signal)]);
    if (project.status === 404) return "missing";
    if (!project.ok) return null;
    const facts = (await project.json()) as { full_name: string; default_branch: string; description: string | null; owner: { avatar_url: string } };
    return {
      repo: facts.full_name,
      branch: facts.default_branch,
      avatar: githubAvatarAt(facts.owner.avatar_url, 96),
      description: facts.description ?? "",
      labels,
    };
  } catch {
    return null;
  }
}

type RawIssue = { number: number; title: string; labels: RawLabel[]; author_association?: string; pull_request?: unknown };
const shownOf = (issues: RawIssue[]): JoinIssue[] =>
  issues.filter((issue) => !UPSTREAM_STRANGERS.has(issue.author_association ?? "")).map(({ number, title, labels }) => ({ number, title, labels: labels.map(labelOf) }));

/** Every open issue, newest first. A project with more than a page of them is counted by GitHub's search. Null: GitHub did not answer. */
export async function readJoinIssues(repo: string, signal: AbortSignal, fresh: boolean): Promise<JoinIssues | null> {
  try {
    const response = await fetch(`${API}/repos/${repo}/issues?state=open&per_page=${ISSUES_READ}`, init(signal, fresh));
    if (!response.ok) return null;
    const read = (await response.json()) as RawIssue[];
    const issues = read.filter((issue) => !issue.pull_request);
    if (read.length < ISSUES_READ) return { total: issues.length, issues: shownOf(issues), whole: true };
    return await searchJoinIssues(repo, [], signal, fresh);
  } catch {
    return null;
  }
}

/** GitHub allows ten searches a minute here, so a label that goes on and off again asks once. */
const searched = new Map<string, JoinIssues>();

/** The open issues with one of these labels, for a project with too many issues to read them all. Null: GitHub did not answer, or its search can't ask for a label with a quote in it. */
export async function searchJoinIssues(repo: string, labels: string[], signal: AbortSignal, fresh: boolean): Promise<JoinIssues | null> {
  if (labels.some((label) => label.includes('"'))) return null;
  const query = [`repo:${repo}`, "is:issue", "is:open", ...(labels.length ? [`label:${labels.map((label) => `"${label}"`).join(",")}`] : [])].join(" ");
  const known = fresh ? undefined : searched.get(query);
  if (known) return known;
  try {
    const response = await fetch(`${API}/search/issues?q=${encodeURIComponent(query)}&sort=created&order=desc&per_page=${PREVIEW_READ}`, init(signal, fresh));
    if (!response.ok) return null;
    const found = (await response.json()) as { total_count: number; items: RawIssue[] };
    const answer: JoinIssues = { total: found.total_count, issues: shownOf(found.items), whole: false };
    searched.set(query, answer);
    return answer;
  } catch {
    return null;
  }
}

/** How many of the shown issues have each label. Null: not every issue was read. */
export function countLabels(all: JoinIssues | null | undefined): ReadonlyMap<string, number> | null {
  if (!all?.whole) return null;
  const counts = new Map<string, number>();
  for (const issue of all.issues) for (const key of new Set(issue.labels.map((label) => labelKey(label.name)))) counts.set(key, (counts.get(key) ?? 0) + 1);
  return counts;
}

/** Of all the issues, the ones with one of these labels. */
export function withLabels(all: JoinIssues, labels: string[]): JoinIssues {
  const keys = new Set(labels.map(labelKey));
  const issues = all.issues.filter((issue) => issue.labels.some((label) => keys.has(labelKey(label.name))));
  return { total: issues.length, issues, whole: true };
}

/** The rules file as it is on the main branch now. `pulls`: while it is missing, look for the pull request that adds it. Null: GitHub did not answer. */
export async function readJoinFile(repo: string, signal: AbortSignal, pulls: boolean, branch?: string): Promise<JoinFile | null> {
  try {
    const response = await fetch(`${API}/repos/${repo}/contents/${UPSTREAM_RULES_PATH}`, { ...init(signal, true), headers: { accept: "application/vnd.github.raw+json" } });
    if (response.ok) return { there: true, answer: parseUpstreamRules(await response.text()) };
    if (response.status !== 404) return null;
    if (!pulls) return { there: false, pull: null };
    const open = await fetch(`${API}/repos/${repo}/pulls?state=open&sort=created&direction=desc&per_page=${PULLS_READ}`, init(signal, true));
    if (!open.ok) return { there: false, pull: null };
    const candidates = ((await open.json()) as Array<{ number: number; title: string; html_url: string; base?: { ref?: string } }>)
      .filter((entry) => (!branch || entry.base?.ref === branch) && /\bupstream\.ya?ml\b/i.test(entry.title))
      .slice(0, 3);
    for (const candidate of candidates) {
      const filesRes = await fetch(`${API}/repos/${repo}/pulls/${candidate.number}/files?per_page=20`, init(signal, true));
      if (!filesRes.ok) continue;
      const files = (await filesRes.json()) as Array<{ filename?: string }>;
      if (files.some((file) => file.filename === UPSTREAM_RULES_PATH)) {
        return { there: false, pull: { number: candidate.number, url: candidate.html_url } };
      }
    }
    return { there: false, pull: null };
  } catch {
    return null;
  }
}

/** The form as a person left it, so a closed page or a reload loses no step. */
export type JoinDraft = {
  typed: string;
  /** Null: the person did not choose. */
  scope: "labels" | "all" | null;
  labels: string[] | null;
  openPulls: number | null;
  /** They went to GitHub to add the file. */
  opened: boolean;
  /** The project was sent. */
  sent: boolean;
};
export const NO_DRAFT: JoinDraft = { typed: "", scope: null, labels: null, openPulls: null, opened: false, sent: false };

const DRAFT_KEY = "daex.upstream.join.v1";
const DRAFT_MS = 30 * 86_400_000;

export function readDraft(): JoinDraft | null {
  try {
    const stored = window.localStorage.getItem(DRAFT_KEY);
    if (!stored) return null;
    const raw = JSON.parse(stored) as unknown;
    if (!raw || typeof raw !== "object") return null;
    const { at, ...kept } = raw as Partial<JoinDraft> & { at?: unknown };
    if (typeof at !== "number" || !Number.isFinite(at) || Date.now() - at > DRAFT_MS) return null;
    if (typeof kept.typed !== "string" || !upstreamRepoOf(kept.typed)) return null;
    const validPulls = typeof kept.openPulls === "number" && Number.isInteger(kept.openPulls) && kept.openPulls >= 1 && kept.openPulls <= UPSTREAM_MAX_OPEN_PULLS
      ? kept.openPulls
      : null;
    return {
      typed: kept.typed,
      scope: kept.scope === "labels" || kept.scope === "all" ? kept.scope : null,
      labels: Array.isArray(kept.labels) ? kept.labels.filter((label) => typeof label === "string") : null,
      openPulls: validPulls,
      opened: kept.opened === true,
      sent: kept.sent === true,
    };
  } catch {
    return null;
  }
}

export function keepDraft(draft: JoinDraft): void {
  try {
    if (upstreamRepoOf(draft.typed)) window.localStorage.setItem(DRAFT_KEY, JSON.stringify({ ...draft, at: Date.now() }));
    else window.localStorage.removeItem(DRAFT_KEY);
  } catch {
    // No storage here: the form works, and a reload starts it again.
  }
}

const onBranch = (branch: string): string => branch.split("/").map(encodeURIComponent).join("/");
/** GitHub's page for a new file, with the rules filled in. */
export const newRulesFileUrl = (repo: string, branch: string, text: string): string =>
  `https://github.com/${repo}/new/${onBranch(branch)}?filename=${encodeURIComponent(UPSTREAM_RULES_PATH)}&value=${encodeURIComponent(text)}`;

/** GitHub's editor for the file that is there. */
export const editRulesFileUrl = (repo: string, branch: string): string => `https://github.com/${repo}/edit/${onBranch(branch)}/${UPSTREAM_RULES_PATH}`;
