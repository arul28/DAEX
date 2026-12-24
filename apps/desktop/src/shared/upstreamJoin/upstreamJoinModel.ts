/**
 * What the "Add your project" form of DAEX Upstream knows about a project, read
 * from GitHub's public API by the person's own browser or app. GitHub limits
 * reads with no sign-in, so each answer can be missing and the form still works.
 */
import type { CloudUpstreamJoinAnswer } from "../../../../account-directory/src/cloud/contract";
import { UPSTREAM_RULES_PATH, UPSTREAM_STRANGERS } from "../../../../account-directory/src/cloud/upstreamRules";
import { githubAvatarAt } from "../githubAvatar";

export type JoinLabel = { name: string; color: string | null };
/** `labels` null: GitHub did not give them, which is not the same as a project without labels. */
export type JoinProject = { repo: string; branch: string; avatar: string | undefined; description: string; labels: JoinLabel[] | null };
export type JoinIssue = { number: number; title: string; labels: JoinLabel[] };
/** `total`: every open issue with these labels. `issues`: the newest of them that people may start. */
export type JoinIssues = { total: number; issues: JoinIssue[] };
export type JoinResult = CloudUpstreamJoinAnswer | { state: "refused"; message: string };

const API = "https://api.github.com";
const PREVIEW_READ = 60;
const LABELS_READ = 100;
/** GitHub allows 60 reads an hour here. */
const LABEL_PAGES = 10;

/** The labels most projects have for new people. */
export const USUAL_LABELS: JoinLabel[] = [
  { name: "good first issue", color: "7057ff" },
  { name: "help wanted", color: "008672" },
  { name: "bug", color: "d73a4a" },
  { name: "documentation", color: "0075ca" },
];
const INVITING = ["good first issue", "help wanted"];

/** A label without GitHub's `:emoji:` codes. */
export const labelWords = (name: string): string => name.replace(/:[\w+-]+:\s*/g, "").replace(/^[\s-]+/, "").trim() || name;
const plain = (name: string): string => labelWords(name).toLowerCase().replace(/[-_\s]+/g, " ");

/** The labels that ask for help, first; then the other usual ones; then the project's own order. */
export function rankLabels(labels: JoinLabel[]): JoinLabel[] {
  const rank = (label: JoinLabel) => {
    const at = USUAL_LABELS.findIndex((usual) => usual.name === plain(label.name));
    return at < 0 ? USUAL_LABELS.length : at;
  };
  return [...labels].sort((a, b) => rank(a) - rank(b));
}
export const invites = (label: JoinLabel): boolean => INVITING.includes(plain(label.name));

type RawLabel = { name: string; color?: string | null };
const labelOf = ({ name, color }: RawLabel): JoinLabel => ({ name, color: color && /^[0-9a-f]{6}$/i.test(color) ? color : null });
const init = (signal: AbortSignal): RequestInit => ({ credentials: "omit", signal, headers: { accept: "application/vnd.github+json" } });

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

/** GitHub allows ten searches a minute here, so a label that goes on and off again asks once. */
const searched = new Map<string, JoinIssues>();

/** The open issues with one of these labels, newest first. No labels: every open issue. Null: GitHub did not answer, or its search can't ask for a label with a quote in it. */
export async function readJoinIssues(repo: string, labels: string[], signal: AbortSignal): Promise<JoinIssues | null> {
  if (labels.some((label) => label.includes('"'))) return null;
  const query = [`repo:${repo}`, "is:issue", "is:open", ...(labels.length ? [`label:${labels.map((label) => `"${label}"`).join(",")}`] : [])].join(" ");
  const known = searched.get(query);
  if (known) return known;
  try {
    const response = await fetch(`${API}/search/issues?q=${encodeURIComponent(query)}&sort=created&order=desc&per_page=${PREVIEW_READ}`, init(signal));
    if (!response.ok) return null;
    const found = (await response.json()) as { total_count: number; items: Array<{ number: number; title: string; labels: RawLabel[]; author_association?: string }> };
    const answer: JoinIssues = {
      total: found.total_count,
      issues: found.items.filter((issue) => !UPSTREAM_STRANGERS.has(issue.author_association ?? "")).map(({ number, title, labels: own }) => ({ number, title, labels: own.map(labelOf) })),
    };
    searched.set(query, answer);
    return answer;
  } catch {
    return null;
  }
}

/** GitHub's page for a new file, with the rules filled in. */
export const newRulesFileUrl = (repo: string, branch: string, text: string): string =>
  `https://github.com/${repo}/new/${branch.split("/").map(encodeURIComponent).join("/")}?filename=${encodeURIComponent(UPSTREAM_RULES_PATH)}&value=${encodeURIComponent(text)}`;
