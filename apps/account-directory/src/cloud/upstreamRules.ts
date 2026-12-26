/**
 * `.github/upstream.yml`: what a project wants from DAEX Upstream. A
 * maintainer merges it, which is also how the project says yes. The website
 * writes it and this Worker reads it, so this file imports nothing.
 */

export const UPSTREAM_RULES_PATH = ".github/upstream.yml";
export const UPSTREAM_MAX_LABELS = 20;
export const UPSTREAM_MAX_OPEN_PULLS = 50;
const MAX_LABEL_CHARS = 60;

export type UpstreamRules = {
  /** Only issues with one of these labels. Empty: every open issue. */
  labels: string[];
  /** How many people may work at once: started tasks and open pull requests together. Null: no limit. */
  openPulls: number | null;
};

/** What a rules file says, or what is wrong with it in one sentence. */
export type UpstreamRulesAnswer = { rules: UpstreamRules } | { problem: string };

/**
 * GitHub's `author_association` for a person with no work in the project. An
 * issue's text goes to an agent, so an issue of theirs is not offered. A
 * private team member reads as `CONTRIBUTOR`.
 */
export const UPSTREAM_STRANGERS: ReadonlySet<string> = new Set(["NONE", "FIRST_TIMER", "FIRST_TIME_CONTRIBUTOR", "MANNEQUIN", ""]);

/** A label as YAML: quoted only when it has more than plain words. */
const yaml = (label: string): string => (/^[A-Za-z][\w ./()-]*$/.test(label) ? label : JSON.stringify(label));

/** The file for these rules. */
export function upstreamRulesText({ labels, openPulls }: UpstreamRules): string {
  return [
    "# People fix these issues with their own AI plans.",
    "# https://daex.dev/upstream  Delete this file to stop.",
    ...(labels.length ? ["labels:", ...labels.map((label) => `  - ${yaml(label)}`)] : []),
    ...(openPulls == null ? [] : [`open-pull-requests: ${openPulls}`]),
    "",
  ].join("\n");
}

/** One YAML value without its quotes and without a comment behind it. */
function scalar(raw: string): string {
  const value = raw.trim();
  const quoted = /^"((?:[^"\\]|\\.)*)"|^'((?:[^']|'')*)'/.exec(value);
  if (quoted) return (quoted[1]?.replace(/\\(.)/g, "$1") ?? quoted[2]!.replace(/''/g, "'")).trim();
  return value.replace(/(?:^|\s)#.*$/, "").trim();
}

/** `[a, "b, c"]` or `a, b` as its parts. Quotes keep a comma or a bracket in its part. Null: the list does not end on this line. */
function listOf(raw: string): string[] | null {
  const value = raw.trimStart();
  if (!value.startsWith("[")) return (value.replace(/(?:^|\s)#.*$/, "").match(/\s*(?:"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^,]+)/g) ?? []).map(scalar);
  const part = /\s*("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^,\]]*)[^,\]]*([,\]]|$)/y;
  part.lastIndex = 1;
  const parts: string[] = [];
  for (;;) {
    const [, text, end] = part.exec(value)!;
    parts.push(scalar(text!));
    if (end !== ",") return end ? parts : null;
  }
}

/** The rules in the file. A key it does not know is left alone; labels it can't read are a problem, never "every issue". */
export function parseUpstreamRules(text: string): UpstreamRulesAnswer {
  const rules: UpstreamRules = { labels: [], openPulls: null };
  let key: string | null = null;
  for (const line of text.replace(/^\ufeff/, "").split(/\r?\n/)) {
    if (!line.trim() || /^\s*#/.test(line) || line.trim() === "---") continue;
    const item = /^\s*-\s+(.*)$/.exec(line);
    if (item && key) {
      if (key === "labels") rules.labels.push(scalar(item[1]!));
      continue;
    }
    const pair = /^([A-Za-z][\w-]*)\s*:(?:\s+(.*))?$/.exec(line);
    if (!pair) {
      if (/^\s/.test(line) && key && key !== "labels") continue;
      return { problem: `DAEX can't read this line: ${line.trim().slice(0, 80)}` };
    }
    const value = pair[2] ?? "";
    key = pair[1]!;
    if (key === "labels") {
      const labels = listOf(value);
      if (!labels) return { problem: "The list of labels has no closing bracket on its line." };
      rules.labels.push(...labels);
    }
    if (key === "open-pull-requests") {
      const count = Number(scalar(value));
      if (!Number.isInteger(count) || count < 1 || count > UPSTREAM_MAX_OPEN_PULLS) return { problem: `open-pull-requests takes a number from 1 to ${UPSTREAM_MAX_OPEN_PULLS}.` };
      rules.openPulls = count;
    }
  }
  rules.labels = [...new Set(rules.labels.map((label) => label.slice(0, MAX_LABEL_CHARS)).filter(Boolean))];
  if (rules.labels.length > UPSTREAM_MAX_LABELS) return { problem: `labels takes at most ${UPSTREAM_MAX_LABELS} labels.` };
  return { rules };
}

const REPO = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;

export const isUpstreamRepo = (repo: string): boolean => REPO.test(repo);

/** `owner/name` from what a person types or pastes: the name itself, or a link to a page of the project. */
export function upstreamRepoOf(typed: string): string | null {
  const path = typed.trim().replace(/^(?:git@github\.com:|(?:https?:\/\/)?(?:www\.)?github\.com\/)/i, "");
  const [owner, name] = path.split(/[?#]/)[0]!.split("/");
  const repo = `${owner ?? ""}/${(name ?? "").replace(/\.git$/i, "")}`;
  return isUpstreamRepo(repo) ? repo : null;
}
