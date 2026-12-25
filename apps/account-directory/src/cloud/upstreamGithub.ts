/**
 * What DAEX Upstream reads from GitHub's public API: a project, its open
 * issues and pull requests, its latest pull requests, and one issue with its
 * comments.
 *
 * Only a page someone has open reads anything. Each answer is cut down to
 * what Upstream shows and kept in `cloud_upstream_github`: a kept one is
 * served at once and renewed after the answer once it is old, so a slow or
 * refusing GitHub never holds the page. Only for the person's own open pull
 * requests the page waits a moment: a merge is what they look for. One caller
 * asks for a key at a time.
 *
 * The reads never use a person's GitHub sign-in: only public projects are
 * read, as anyone sees them. (So a private team member of a project reads as
 * `CONTRIBUTOR` here, not `MEMBER`.)
 */

import { githubBases } from "../githubApp/oauth";
import type { CloudWaitUntil } from "./analytics";
import type { CloudUpstreamPerson, CloudUpstreamPullState } from "./contract";
import { logCloud, reportCloudFailure, type CloudEnv } from "./store";
import { parseUpstreamRules, UPSTREAM_RULES_PATH, type UpstreamRulesAnswer } from "./upstreamRules";

type UpstreamGithubEnv = Pick<CloudEnv, "DB" | "GITHUB_API_BASE_URL" | "GITHUB_WEB_BASE_URL" | "UPSTREAM_GITHUB_CLIENT_ID" | "UPSTREAM_GITHUB_CLIENT_SECRET">;

const MINUTE = 60_000;
const REQUEST_TIMEOUT_MS = 10_000;
/** A key nobody else asks for again while one caller waits for GitHub. */
const LEASE_MS = 30_000;
/** GitHub said "too many requests" and named no time. */
const REFUSED_WAIT_MS = 10 * MINUTE;
const MAX_REFUSED_WAIT_MS = 60 * MINUTE;
/** Kept answers nobody asked for in this long are removed (reading an old one asks again). */
const FORGET_AFTER_MS = 7 * 24 * 60 * MINUTE;
const MAX_BODY_CHARS = 40_000;
const MAX_COMMENT_CHARS = 6_000;
const MAX_COMMENTS = 30;
const EXCERPT_CHARS = 180;
/** Of a list, a hundred on each: what a very big project has after that is not offered. */
const MAX_PAGES = 3;
/** Text in one statement: D1 takes two million bytes, and a character has up to three. */
const MAX_STATEMENT_CHARS = 500_000;

export type UpstreamRepoFacts = {
  /** GitHub's id: a name can go to another repository, an id cannot. */
  id: number;
  repo: string;
  name: string;
  owner: CloudUpstreamPerson;
  description: string | null;
  private: boolean;
  archived: boolean;
  issues: boolean;
  /** Anyone may open a pull request (`has_pull_requests`, `pull_request_creation_policy`). */
  pullsOpen: boolean;
  /** Its default branch. An answer kept before this was read has none. */
  branch?: string;
};

export type UpstreamIssueFacts = {
  number: number;
  title: string;
  excerpt: string;
  url: string;
  author: CloudUpstreamPerson;
  association: string;
  labels: Array<{ name: string; color: string }>;
  assignees: CloudUpstreamPerson[];
  milestone: string | null;
  comments: number;
  createdAt: number;
  updatedAt: number;
};

export type UpstreamPullFacts = {
  number: number;
  url: string;
  state: CloudUpstreamPullState;
  /** Issues of the same project its text says it closes. */
  closes: number[];
  /** Its branch, in the project or in a fork. */
  branch: string;
  createdAt: number;
  /** GitHub's own time of its last change: of two kept answers, the later one counts. */
  updatedAt: number;
  closedAt: number | null;
};

/** One page of a list. `full`: GitHub may have more. */
export type UpstreamPage<T> = { items: T[]; full: boolean };

type UpstreamIssueText = { open: boolean; pull: boolean; issue: UpstreamIssueFacts; body: string; shortened: boolean };
type UpstreamCommentFacts = { id: number; author: CloudUpstreamPerson; body: string; createdAt: number; shortened: boolean };

type Json = Record<string, unknown>;
const text = (value: unknown): string => (typeof value === "string" ? value : "");
const count = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);
const time = (value: unknown): number => Date.parse(text(value)) || 0;
const list = (value: unknown): Json[] => (Array.isArray(value) ? value.filter((entry): entry is Json => Boolean(entry) && typeof entry === "object") : []);
const person = (value: unknown): CloudUpstreamPerson => {
  const user = (value ?? {}) as Json;
  const avatar = text(user.avatar_url);
  return { login: text(user.login) || "ghost", avatarUrl: avatar.startsWith("https://") ? avatar : null };
};

const withoutHtmlComments = (markdown: string): string => markdown.replace(/<!--[\s\S]*?(?:-->|$)/g, "");

/** The start of an issue in plain words: no headings, links, images, code fences or list marks. */
function excerptOf(markdown: string): string {
  const plain = withoutHtmlComments(markdown.slice(0, 4_000))
    .replace(/```[\s\S]*?(?:```|$)/g, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]{1,200}>/g, " ")
    // Headings, also those written as one bold line.
    .replace(/^(?:#{1,6}\s.*|\s*\*\*[^*\n]+\*\*:?\s*)$/gm, " ")
    .replace(/^\s*(?:[-*+]|\d+\.)\s+(?:\[[ xX]\]\s+)?/gm, "")
    .replace(/^\s*>\s?/gm, "")
    .replace(/[*_`~]{1,3}/g, (mark) => (mark === "_" ? "_" : ""))
    .replace(/\s+/g, " ")
    .trim();
  if (plain.length <= EXCERPT_CHARS) return plain;
  // Never half of a character that takes two places (an emoji).
  const cut = plain.slice(0, EXCERPT_CHARS).replace(/[\ud800-\udbff]$/, "");
  return `${cut.slice(0, Math.max(cut.lastIndexOf(" "), EXCERPT_CHARS - 30)).replace(/[\s,;:.]+$/, "")}…`;
}

/** The issues of `repo` a pull request says it closes, by GitHub's own words. Template text in HTML comments does not count. */
function closedIssuesOf(repo: string, body: string): number[] {
  const found = new Set<number>();
  const pattern = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\s+(?:https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/|([\w.-]+\/[\w.-]+)?#)(\d{1,9})\b/gi;
  for (const match of withoutHtmlComments(body).matchAll(pattern)) {
    const named = match[1] ?? match[2];
    if (!named || named.toLowerCase() === repo.toLowerCase()) found.add(Number(match[3]));
  }
  return [...found].slice(0, 20);
}

function issueFacts(raw: Json): UpstreamIssueFacts {
  return {
    number: count(raw.number),
    title: text(raw.title).slice(0, 300),
    excerpt: excerptOf(text(raw.body)),
    url: text(raw.html_url),
    author: person(raw.user),
    association: text(raw.author_association),
    // All of them: a project's rules can name any.
    labels: list(raw.labels).map((label) => ({ name: text(label.name).slice(0, 60), color: /^[0-9a-f]{6}$/i.test(text(label.color)) ? text(label.color) : "8b949e" })),
    assignees: list(raw.assignees).slice(0, 5).map(person),
    milestone: text(((raw.milestone ?? {}) as Json).title).slice(0, 100) || null,
    comments: count(raw.comments),
    createdAt: time(raw.created_at),
    updatedAt: time(raw.updated_at),
  };
}

type Read<T> = {
  key: string;
  path: string;
  freshMs: number;
  compact: (body: unknown) => T;
  /** The answers to other keys (`prefix` and an item's number) that a list brings along. */
  holds?: { prefix: string; answers: (body: unknown) => Array<{ number: number; value: unknown }> };
};

export const repoRead = (repo: string): Read<UpstreamRepoFacts> => ({
  key: `repo:${repo.toLowerCase()}`,
  path: `/repos/${repo}`,
  freshMs: 6 * 60 * MINUTE,
  compact: (body) => {
    const raw = body as Json;
    return {
      id: count(raw.id),
      repo: text(raw.full_name) || repo,
      name: text(raw.name) || repo.split("/")[1]!,
      owner: person(raw.owner),
      description: text(raw.description).trim().slice(0, 300) || null,
      private: raw.private !== false,
      archived: raw.archived === true || raw.disabled === true,
      issues: raw.has_issues !== false,
      pullsOpen: raw.has_pull_requests !== false && (raw.pull_request_creation_policy ?? "all") === "all",
      branch: text(raw.default_branch) || "main",
    };
  },
});

/** The project's rules on its default branch, or what is wrong with the file. No file is `gone`. */
export const rulesRead = (repo: string): Read<UpstreamRulesAnswer> => ({
  // Versioned so rows cached before strict file/encoding validation are re-fetched instead of renewed via 304.
  key: `rules:v2:${repo.toLowerCase()}`,
  path: `/repos/${repo}/contents/${UPSTREAM_RULES_PATH}`,
  freshMs: 5 * MINUTE,
  compact: (body) => {
    try {
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return { problem: `DAEX can't read ${UPSTREAM_RULES_PATH}.` };
      }
      const raw = body as Json;
      if (raw.type !== "file" || raw.encoding !== "base64" || typeof raw.content !== "string") {
        return { problem: `DAEX can't read ${UPSTREAM_RULES_PATH}.` };
      }
      const bytes = Uint8Array.from(atob(raw.content.replace(/\s/g, "")), (char) => char.charCodeAt(0));
      return parseUpstreamRules(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    } catch {
      return { problem: `DAEX can't read ${UPSTREAM_RULES_PATH}.` };
    }
  },
});

const PAGE = 100;
const pageOf = <T>(raw: unknown, items: T[]): UpstreamPage<T> => ({ items, full: list(raw).length >= PAGE });

export const issuesRead = (repo: string, at = 1): Read<UpstreamPage<UpstreamIssueFacts>> => ({
  key: `issues:${repo.toLowerCase()}:${at}`,
  path: `/repos/${repo}/issues?state=open&sort=created&direction=desc&per_page=${PAGE}&page=${at}`,
  freshMs: 5 * MINUTE,
  // GitHub lists pull requests as issues too.
  compact: (body) => pageOf(body, list(body).filter((raw) => !raw.pull_request).map(issueFacts)),
  // Each issue comes with its whole text, so its page needs no read of its own, also while GitHub refuses.
  holds: { prefix: issuePrefix(repo), answers: (body) => list(body).filter((raw) => !raw.pull_request).map((raw) => ({ number: count(raw.number), value: issueText(raw) })) },
});

/** Every open pull request, however old: an issue that has one is taken. */
export const openPullsRead = (repo: string, at = 1): Read<UpstreamPage<UpstreamPullFacts>> => ({
  key: `open-pulls:${repo.toLowerCase()}:${at}`,
  path: `/repos/${repo}/pulls?state=open&sort=created&direction=desc&per_page=${PAGE}&page=${at}`,
  freshMs: 5 * MINUTE,
  compact: (body) => pageOf(body, list(body).map((raw) => pullFacts(repo, raw))),
});

/** The pull requests that changed last, also the closed ones: how a task's own ended. */
export const latestPullsRead = (repo: string): Read<UpstreamPage<UpstreamPullFacts>> => ({
  key: `latest-pulls:${repo.toLowerCase()}`,
  path: `/repos/${repo}/pulls?state=all&sort=updated&direction=desc&per_page=${PAGE}`,
  freshMs: 5 * MINUTE,
  compact: (body) => pageOf(body, list(body).map((raw) => pullFacts(repo, raw))),
});

/** One pull request: a task's own, asked about by itself while it is open. */
export const pullRead = (repo: string, number: number): Read<UpstreamPullFacts> => ({
  key: `pull:${repo.toLowerCase()}#${number}`,
  path: `/repos/${repo}/pulls/${number}`,
  freshMs: LEASE_MS,
  compact: (body) => pullFacts(repo, body as Json),
});

function pullFacts(repo: string, raw: Json): UpstreamPullFacts {
  return {
    number: count(raw.number),
    url: text(raw.html_url),
    state: raw.merged_at ? "merged" : raw.state === "closed" ? "closed" : raw.draft === true ? "draft" : "open",
    closes: closedIssuesOf(repo, text(raw.body)),
    branch: text(((raw.head ?? {}) as Json).ref).slice(0, 250),
    createdAt: time(raw.created_at),
    updatedAt: time(raw.updated_at),
    closedAt: time(raw.merged_at) || time(raw.closed_at) || null,
  };
}

const issuePrefix = (repo: string): string => `issue:${repo.toLowerCase()}#`;

function issueText(raw: Json): UpstreamIssueText {
  const full = text(raw.body);
  return { open: raw.state === "open", pull: Boolean(raw.pull_request), issue: issueFacts(raw), body: full.slice(0, MAX_BODY_CHARS), shortened: full.length > MAX_BODY_CHARS };
}

export const issueRead = (repo: string, number: number): Read<UpstreamIssueText> => ({
  key: `${issuePrefix(repo)}${number}`,
  path: `/repos/${repo}/issues/${number}`,
  freshMs: 5 * MINUTE,
  compact: (body) => issueText(body as Json),
});

export const commentsRead = (repo: string, number: number): Read<UpstreamCommentFacts[]> => ({
  key: `comments:${repo.toLowerCase()}#${number}`,
  path: `/repos/${repo}/issues/${number}/comments?per_page=${MAX_COMMENTS}`,
  freshMs: 5 * MINUTE,
  compact: (body) => list(body).map((raw) => {
    const full = text(raw.body);
    return { id: count(raw.id), author: person(raw.user), body: full.slice(0, MAX_COMMENT_CHARS), createdAt: time(raw.created_at), shortened: full.length > MAX_COMMENT_CHARS };
  }),
});

/** `gone`: GitHub answered that there is no such thing (404, 410), or it is not public. */
export type UpstreamAnswer<T> = { state: "ok"; value: T } | { state: "gone" } | { state: "waiting" };

type Row = { key: string; etag: string | null; body: string | null; fetched_at: number | null; tried_at: number };
const GONE = "gone";

const answerOf = <T>(row: Pick<Row, "body"> | undefined): UpstreamAnswer<T> =>
  !row?.body ? { state: "waiting" } : row.body === GONE ? { state: "gone" } : { state: "ok", value: JSON.parse(row.body) as T };

/**
 * Reads every key at once: kept answers in one query, then GitHub only for
 * those there is no answer for. An old answer is returned as it is and
 * renewed behind the reply. With `waitMs`, the reply waits this long for the
 * new one, then goes with the old one. `Infinity`: only the new one will do.
 */
export async function readGithub<const Reads extends ReadonlyArray<Read<unknown>>>(
  env: UpstreamGithubEnv,
  reads: Reads,
  now: number,
  waitUntil?: CloudWaitUntil,
  waitMs = 0,
): Promise<{ [K in keyof Reads]: Reads[K] extends Read<infer T> ? UpstreamAnswer<T> : never }> {
  const rows = reads.length
    ? (await env.DB.prepare("select key, etag, body, fetched_at, tried_at from cloud_upstream_github where key in (select value from json_each(?))")
      .bind(JSON.stringify(reads.map((read) => read.key))).all<Row>()).results ?? []
    : [];
  const kept = new Map(rows.map((row) => [row.key, row]));
  const answers = await Promise.all(reads.map(async (read) => {
    const row = kept.get(read.key);
    if (row?.body && now - (row.fetched_at ?? 0) < read.freshMs) return answerOf(row);
    if (!row?.body || waitMs === Infinity) return renew(env, read, row, now);
    const renewal = renew(env, read, row, now).catch((error: unknown) => {
      reportCloudFailure("cloud.upstream.github_renew_failed", { message: error instanceof Error ? error.message : "unknown" });
      return answerOf(row);
    });
    if (waitUntil) waitUntil(renewal);
    if (waitMs) return Promise.race([renewal, new Promise<UpstreamAnswer<unknown>>((resolve) => setTimeout(() => resolve(answerOf(row)), waitMs))]);
    if (!waitUntil) await renewal;
    return answerOf(row);
  }));
  return answers as { [K in keyof Reads]: Reads[K] extends Read<infer T> ? UpstreamAnswer<T> : never };
}

/** The same reads as they are on GitHub now, never a kept answer. */
export async function readGithubFresh<const Reads extends ReadonlyArray<Read<unknown>>>(env: UpstreamGithubEnv, reads: Reads, now: number) {
  await env.DB.prepare("delete from cloud_upstream_github where key in (select value from json_each(?))").bind(JSON.stringify(reads.map((read) => read.key))).run();
  return readGithub(env, reads, now);
}

/** The `count` of these reads that GitHub was asked for longest ago, as places in `reads`: one answer asks for a few, and each gets its turn. */
export async function readsInTurn(env: UpstreamGithubEnv, reads: ReadonlyArray<Read<unknown>>, count: number): Promise<number[]> {
  const places = reads.map((_read, place) => place);
  if (reads.length <= count) return places;
  const rows = (await env.DB.prepare("select key, tried_at from cloud_upstream_github where key in (select value from json_each(?))")
    .bind(JSON.stringify(reads.map((read) => read.key))).all<Pick<Row, "key" | "tried_at">>()).results ?? [];
  const tried = new Map(rows.map((row) => [row.key, row.tried_at]));
  const triedAt = (place: number): number => tried.get(reads[place]!.key) ?? 0;
  return places.sort((a, b) => triedAt(a) - triedAt(b)).slice(0, count);
}

/** A list with its later pages, up to `MAX_PAGES`, as one. */
export async function readAllPages<T>(
  env: UpstreamGithubEnv,
  lists: ReadonlyArray<{ first: UpstreamAnswer<UpstreamPage<T>>; read: (at: number) => Read<UpstreamPage<T>> }>,
  now: number,
  waitUntil?: CloudWaitUntil,
): Promise<Array<UpstreamAnswer<UpstreamPage<T>>>> {
  const found = lists.map(({ first }) => ({ last: first, items: first.state === "ok" ? [...first.value.items] : [] }));
  for (let at = 2; at <= MAX_PAGES; at += 1) {
    const open = found.flatMap((entry, index) => (entry.last.state === "ok" && entry.last.value.full ? [{ entry, read: lists[index]!.read(at) }] : []));
    if (!open.length) break;
    const answers = await readGithub(env, open.map(({ read }) => read), now, waitUntil);
    open.forEach(({ entry }, index) => {
      entry.last = answers[index]!;
      if (entry.last.state === "ok") entry.items.push(...entry.last.value.items);
    });
  }
  return found.map(({ last, items }) => (last.state === "ok" ? { state: "ok", value: { items, full: last.value.full } } : last));
}

/** Asks GitHub for one key, unless another caller just did. What GitHub refuses keeps the answer there was. */
async function renew<T>(env: UpstreamGithubEnv, read: Read<T>, row: Row | undefined, now: number): Promise<UpstreamAnswer<T>> {
  const lease = await env.DB.prepare(`
    insert into cloud_upstream_github (key, tried_at) values (?, ?)
    on conflict (key) do update set tried_at = excluded.tried_at where cloud_upstream_github.tried_at < ?
    returning key
  `).bind(read.key, now, now - LEASE_MS).first<{ key: string }>();
  if (!lease) return answerOf(row);
  const response = await fetchGithub(env, read.path, row?.body ? row.etag : null);
  if (response?.status === 304) {
    await env.DB.batch([
      env.DB.prepare("update cloud_upstream_github set fetched_at = ? where key = ?").bind(now, read.key),
      // An unchanged list says the same of the answers it brought along.
      ...(read.holds ? [env.DB.prepare(`
        update cloud_upstream_github set fetched_at = ?1, tried_at = max(tried_at, ?1)
        where fetched_at < ?1 and body != '${GONE}' and key in (select ?2 || json_extract(value, '$.number') from json_each(?3, '$.items'))
      `).bind(now, read.holds.prefix, row!.body)] : []),
    ]);
    return answerOf(row);
  }
  const gone = response?.status === 404 || response?.status === 410 || response?.status === 451;
  // A body that stops halfway is no answer, as a request that never came back.
  const received = response?.ok ? await response.json().then((body: unknown) => ({ body }), () => null) : null;
  if (received || gone) {
    const value = received ? read.compact(received.body) : null;
    const body = gone ? GONE : JSON.stringify(value);
    await env.DB.batch([
      env.DB.prepare("update cloud_upstream_github set etag = ?1, body = ?2, fetched_at = ?3 where key = ?4 and (fetched_at is null or fetched_at <= ?3)").bind(gone ? null : response!.headers.get("etag"), body, now, read.key),
      ...(received && read.holds ? holdStatements(env, read.holds.prefix, read.holds.answers(received.body), now) : []),
      env.DB.prepare("delete from cloud_upstream_github where tried_at < ?").bind(now - FORGET_AFTER_MS),
    ]);
    return gone ? { state: "gone" } : { state: "ok", value: value as T };
  }
  const waitMs = refusedWaitMs(response, now);
  logCloud("cloud.upstream.github_refused", { status: response?.status ?? 0, waitMs, kind: read.key.split(":")[0] });
  // The next caller asks once the wait is over: the lease is counted from then.
  if (waitMs > LEASE_MS) await env.DB.prepare("update cloud_upstream_github set tried_at = ? where key = ?").bind(now + waitMs - LEASE_MS, read.key).run();
  return answerOf(row);
}

/**
 * Few statements for many answers: a request to D1 may hold only so many. An
 * answer that GitHub was asked for later stays: a slow list does not open an
 * issue again. The ETag belongs to the text it came with, so it goes.
 */
function holdStatements(env: UpstreamGithubEnv, prefix: string, answers: Array<{ number: number; value: unknown }>, now: number): D1PreparedStatement[] {
  const parts: string[][] = [];
  let size = 0;
  for (const { number, value } of answers) {
    const entry = JSON.stringify([`${prefix}${number}`, JSON.stringify(value)]);
    if (!parts.length || size + entry.length > MAX_STATEMENT_CHARS) {
      parts.push([]);
      size = 0;
    }
    parts.at(-1)!.push(entry);
    size += entry.length;
  }
  return parts.map((entries) => env.DB.prepare(`
    insert into cloud_upstream_github (key, body, fetched_at, tried_at)
    select json_extract(value, '$[0]'), json_extract(value, '$[1]'), ?, ? from json_each(?) where true
    on conflict (key) do update set etag = null, body = excluded.body, fetched_at = excluded.fetched_at, tried_at = max(tried_at, excluded.tried_at)
      where fetched_at is null or fetched_at < excluded.fetched_at
  `).bind(now, now, `[${entries.join(",")}]`));
}

function refusedWaitMs(response: Response | null, now: number): number {
  if (!response || (response.status !== 403 && response.status !== 429)) return LEASE_MS;
  const after = Number(response.headers.get("retry-after")) * 1_000;
  const reset = response.headers.get("x-ratelimit-remaining") === "0" ? Number(response.headers.get("x-ratelimit-reset")) * 1_000 - now : 0;
  const named = Math.max(Number.isFinite(after) ? after : 0, Number.isFinite(reset) ? reset : 0);
  return Math.min(MAX_REFUSED_WAIT_MS, named > 0 ? named : REFUSED_WAIT_MS);
}

async function fetchGithub(env: UpstreamGithubEnv, path: string, etag: string | null): Promise<Response | null> {
  const bases = githubBases(env);
  if (!bases) return null;
  const id = env.UPSTREAM_GITHUB_CLIENT_ID?.trim();
  const secret = env.UPSTREAM_GITHUB_CLIENT_SECRET?.trim();
  return fetch(`${bases.apiBase}${path}`, {
    headers: {
      accept: "application/vnd.github+json",
      "user-agent": "daex-upstream",
      "x-github-api-version": "2022-11-28",
      ...(id && secret ? { authorization: `Basic ${btoa(`${id}:${secret}`)}` } : {}),
      ...(etag ? { "if-none-match": etag } : {}),
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  }).catch(() => null);
}
