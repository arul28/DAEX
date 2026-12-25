/**
 * DAEX Upstream for people who are not signed in, on the website's `/upstream`:
 * the open issues of the projects that joined, and the form a project joins
 * with (`joinProject`). Neither says anything about an account.
 */

import { checkDeviceRateLimit } from "../deviceAuthorization";
import type { CloudWaitUntil } from "./analytics";
import { alertedSince, sendOwnerAlert, type OwnerAlertEnv } from "./blocks";
import { CLOUD_PUBLIC_UPSTREAM_PATH, CLOUD_PUBLIC_UPSTREAM_PROJECTS_PATH, type CloudUpstreamPublic } from "./contract";
import { fail, json, tooManyRequests } from "./http";
import { readCloudSettings } from "./settings";
import { reportCloudFailure, type CloudEnv } from "./store";
import { joinProject, offeredIssues } from "./upstream";

/** The list is the same for everyone, so one read serves this isolate for a while. */
const KEPT_MS = 30_000;
const READS_PER_MINUTE = 30;
const DAY = 24 * 60 * 60_000;
const ALERT = "upstream_projects";

const pathOf = (url: URL): string => url.pathname.replace(/\/+$/, "");

export const isPublicUpstreamRequest = (url: URL): boolean => pathOf(url) === CLOUD_PUBLIC_UPSTREAM_PATH || pathOf(url) === CLOUD_PUBLIC_UPSTREAM_PROJECTS_PATH;

export async function handlePublicUpstream(request: Request, env: CloudEnv, waitUntil?: CloudWaitUntil): Promise<Response> {
  const joining = pathOf(new URL(request.url)) === CLOUD_PUBLIC_UPSTREAM_PROJECTS_PATH;
  const response = request.method === "OPTIONS" ? new Response(null, { status: 204 })
    : request.method !== (joining ? "POST" : "GET") ? fail("not_found", "Not found.", 404)
      : await (joining ? joinProject(request, env, Date.now(), null) : openTasks(request, env, Date.now(), waitUntil)).catch((error: unknown) => {
        reportCloudFailure("cloud.upstream.public_failed", { joining, message: error instanceof Error ? error.message : "unknown" });
        return fail("unavailable", "DAEX did not answer. Try again in a minute.", 503);
      });
  const headers = new Headers(response.headers);
  headers.set("access-control-allow-origin", "*");
  headers.set("access-control-allow-methods", "GET, POST, OPTIONS");
  headers.set("access-control-allow-headers", "content-type");
  headers.set("access-control-max-age", "86400");
  headers.set("cache-control", "no-store");
  return new Response(response.body, { status: response.status, headers });
}

let kept: { at: number; answer: CloudUpstreamPublic } | null = null;

async function openTasks(request: Request, env: CloudEnv, now: number, waitUntil?: CloudWaitUntil): Promise<Response> {
  if (kept && now >= kept.at && now - kept.at < KEPT_MS) return json(kept.answer);
  if (!await checkDeviceRateLimit(request, env, now, "upstream_public", READS_PER_MINUTE)) return tooManyRequests();
  if ((await readCloudSettings(env)).upstream === "off") return json({ projects: [], tasks: [], waiting: false } satisfies CloudUpstreamPublic);
  const { projects, issues, waiting, writes } = await offeredIssues(env, "", now, waitUntil);
  if (writes.length) await env.DB.batch(writes);
  const answer: CloudUpstreamPublic = {
    projects,
    tasks: issues
      .map(({ repo, number, title, excerpt, url, labels, comments, createdAt, taken }) => ({ repo, number, title, excerpt, url, labels, comments, createdAt, taken: Boolean(taken) }))
      .sort((a, b) => Number(a.taken) - Number(b.taken) || b.createdAt - a.createdAt),
    waiting: waiting.length > 0,
  };
  // A list with a hole in it is asked for again at once.
  if (!answer.waiting) kept = { at: now, answer };
  return json(answer);
}

/** Tells the owner which projects ask to join, the new ones first: one email for all of them, and at most one in a day. */
export async function tellOwnerAboutJoins(env: OwnerAlertEnv, now: number): Promise<void> {
  const { results } = await env.DB.prepare("select repo, told_at from cloud_upstream_joins where found_at is not null order by told_at is not null, asked_at limit 100").all<{ repo: string; told_at: number | null }>();
  const waiting = results ?? [];
  if (!waiting.some((row) => row.told_at == null) || await alertedSince(env, `${ALERT}:`, now - DAY)) return;
  const key = `${ALERT}:${now}`;
  await sendOwnerAlert(env, {
    key,
    kind: ALERT,
    userId: null,
    subject: waiting.length === 1 ? `${waiting[0]!.repo} asks to join Upstream` : `${waiting.length} projects ask to join Upstream`,
    reason: ["Look at each one, then answer it:", ...waiting.map(({ repo }) => `node scripts/cloud-owner.mjs upstream-project ${repo} on`)].join("\n"),
  }, now);
  await env.DB.prepare("update cloud_upstream_joins set told_at = ? where told_at is null and repo in (select value from json_each(?)) and exists (select 1 from cloud_owner_alerts where alert_key = ? and sent_at is not null)")
    .bind(now, JSON.stringify(waiting.map(({ repo }) => repo)), key).run();
}
