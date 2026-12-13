/**
 * Vercel serverless function for the /open route. Serves the SPA shell with
 * OpenGraph + Twitter tags rewritten from query params so chat-app unfurlers
 * (Slack, Discord, iMessage, Gmail, Linear) show a rich card without needing
 * to execute JavaScript.
 *
 * The SPA still hydrates and refines tags client-side via OpenPage's
 * useEffect; this function just bakes the initial HTML so unfurlers see
 * useful content on first byte.
 *
 * The function self-fetches `/index.html` rather than reading from
 * `process.cwd()` because Vercel does not bundle the static-asset build
 * output (`dist/`) into serverless-function code. The catch-all SPA rewrite
 * in vercel.json explicitly excludes paths containing a dot, so `/index.html`
 * is served as a flat static asset and won't loop back into this function.
 */

import { rejectDisallowedMethod, requestMethod } from "./releaseAssets.js";

type VercelQuery = Record<string, string | string[] | undefined>;

type VercelReq = {
  query: VercelQuery;
  method?: string;
  url?: string;
  headers: Record<string, string | string[] | undefined>;
};

type VercelRes = {
  status: (code: number) => VercelRes;
  setHeader: (name: string, value: string) => void;
  send: (body: string) => void;
  end: (body?: string) => void;
};

type OpenTarget =
  | { kind: "lane"; laneId: string }
  | { kind: "session"; sessionId: string; laneId?: string }
  | { kind: "file"; path: string; line?: number; laneId?: string }
  | { kind: "commit"; sha: string; laneId?: string }
  | { kind: "artifact"; artifactId: string }
  | { kind: "automation-run"; ruleId: string; runId: string; sessionId?: string }
  | { kind: "branch"; repo: string; branch: string; pr?: number }
  | { kind: "pr"; repo?: string; number: number }
  | { kind: "linear-issue"; issue: string; branch?: string }
  | { kind: "lane-share"; grantId: string }
  | { kind: "lane-share-link"; token: string }
  | { kind: "settings" }
  | { kind: "unknown" };

const CANONICAL_OPEN_ORIGIN = "https://ade-app.dev";
const WEB_CLIENT_OPEN_ORIGIN = "https://app.ade-app.dev";

const SETTINGS_ENTRY_ID_RE = /^[a-z0-9][a-z0-9.-]{0,95}$/;
const ACCOUNT_PROJECT_ID_RE = /^ap_[0-9a-f]{32}$/;
const LANE_SHARE_GRANT_ID_RE = /^ls_[0-9a-f]{32}$/;
const LANE_SHARE_LINK_ID_RE = /^lk_[0-9a-f]{32}$/;
const LANE_SHARE_ONCE_TOKEN_RE = /^lo_[A-Za-z0-9_-]{43}$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const CONTROL_CHAR_GLOBAL_RE = /[\x00-\x1f\x7f]+/g;
const MAX_OG_SEGMENT_LENGTH = 120;
const MAX_CANONICAL_SEARCH_LENGTH = 2048;
const MAX_FALLBACK_SEARCH_LENGTH = 16_384;

function sanitizeOgSegment(value: string, maxLen = MAX_OG_SEGMENT_LENGTH): string {
  const cleaned = value.replace(CONTROL_CHAR_GLOBAL_RE, " ").replace(/\s+/g, " ").trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

function sanitizeSearch(rawUrl: string | undefined, maxLen = MAX_FALLBACK_SEARCH_LENGTH): string {
  const withoutHash = (rawUrl ?? "").split("#", 1)[0] ?? "";
  const queryIdx = withoutHash.indexOf("?");
  if (queryIdx < 0) return "";
  const rawSearch = withoutHash.slice(queryIdx);
  const cleaned = rawSearch.replace(CONTROL_CHAR_GLOBAL_RE, "");
  return cleaned.length <= maxLen ? cleaned : "";
}

// Fallback HTML used when the self-fetch of /spa.html fails for any
// reason (network error, upstream timeout). It keeps the OG meta tags for
// unfurlers and gives real visitors a direct link into DAEX Web on /open
// without stripping the /open pathname or query parameters.
function fallbackShell(title: string, description: string, canonical: string, search = ""): string {
  const esc = (v: string) => escapeHtmlAttr(v);
  const webOpenUrl = search ? `${WEB_CLIENT_OPEN_ORIGIN}/open${search}` : `${WEB_CLIENT_OPEN_ORIGIN}/`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}" />
<meta property="og:title" content="${esc(title)}" />
<meta property="og:description" content="${esc(description)}" />
<meta property="og:type" content="website" />
<meta property="og:url" content="${esc(canonical)}" />
<meta name="twitter:card" content="summary_large_image" />
<meta name="twitter:title" content="${esc(title)}" />
<meta name="twitter:description" content="${esc(description)}" />
<style>
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px; background: #0a0a0f; color: #f5f5f7; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
  main { max-width: 460px; width: 100%; border: 1px solid rgba(255,255,255,0.12); border-radius: 18px; background: #12111a; padding: 28px; }
  h1 { margin: 0 0 8px; font-size: 22px; line-height: 1.25; }
  p { margin: 0 0 20px; color: rgba(255,255,255,0.68); font-size: 15px; line-height: 1.5; }
  .actions { display: flex; flex-wrap: wrap; gap: 10px; }
  a { display: inline-flex; align-items: center; justify-content: center; border-radius: 999px; padding: 10px 18px; font-size: 14px; font-weight: 600; text-decoration: none; }
  .primary { background: #fff; color: #0a0a0f; }
  .secondary { border: 1px solid rgba(255,255,255,0.18); color: #f5f5f7; }
</style>
</head>
<body>
<main>
  <h1>${esc(title)}</h1>
  <p>${esc(description)}</p>
  <div class="actions">
    <a class="primary" href="${esc(webOpenUrl)}" referrerpolicy="no-referrer">Open in DAEX Web</a>
    <a class="secondary" href="https://daex.dev/">DAEX Home</a>
  </div>
</main>
</body>
</html>`;
}

function pickQuery(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value[0] ?? "";
  return value ?? "";
}

function positiveInteger(raw: string): number | undefined {
  const value = Number(raw);
  return Number.isInteger(value) && value > 0 ? value : undefined;
}

function hasValidOwnership(query: VercelQuery): boolean | null {
  const named = query.accountMachineKey !== undefined || query.projectId !== undefined;
  const accountMachineKey = pickQuery(query.accountMachineKey).trim();
  const projectId = pickQuery(query.projectId).trim();
  if (!accountMachineKey || !projectId) return named ? null : false;
  if (accountMachineKey.length > 128 || projectId.length > 512) return null;
  if (CONTROL_CHAR_RE.test(accountMachineKey) || CONTROL_CHAR_RE.test(projectId)) return null;
  return true;
}

function hasSessionMachineHint(query: VercelQuery): boolean {
  if (query.projectId !== undefined) return false;
  const key = pickQuery(query.accountMachineKey).trim();
  return Boolean(key) && key.length <= 128 && !CONTROL_CHAR_RE.test(key);
}

function hasValidAccountProjectId(query: VercelQuery): boolean | null {
  if (query.accountProjectId === undefined) return false;
  const raw = pickQuery(query.accountProjectId).trim();
  return ACCOUNT_PROJECT_ID_RE.test(raw) ? true : null;
}

function parseTarget(query: VercelQuery): OpenTarget {
  const type = pickQuery(query.type).toLowerCase();
  const sessionMachineHint = type === "session" && hasSessionMachineHint(query);
  const ownership = sessionMachineHint ? false : hasValidOwnership(query);
  const accountProject = hasValidAccountProjectId(query);
  const owned = type === "lane" || type === "session" || type === "pr" || type === "automation-run";
  if ((ownership === null && type !== "automation-run" && owned) || (accountProject === null && owned)) {
    return { kind: "unknown" };
  }
  if (type === "lane") {
    const laneId = sanitizeOgSegment(pickQuery(query.id));
    if (laneId) return { kind: "lane", laneId };
  }
  if (type === "session") {
    const sessionId = sanitizeOgSegment(pickQuery(query.id));
    if (sessionId) {
      const laneId = sanitizeOgSegment(pickQuery(query.lane));
      return laneId ? { kind: "session", sessionId, laneId } : { kind: "session", sessionId };
    }
  }
  if (type === "file") {
    const path = sanitizeOgSegment(pickQuery(query.path));
    if (path) {
      const line = positiveInteger(pickQuery(query.line));
      const laneId = sanitizeOgSegment(pickQuery(query.lane));
      return { kind: "file", path, ...(line ? { line } : {}), ...(laneId ? { laneId } : {}) };
    }
  }
  if (type === "commit") {
    const sha = sanitizeOgSegment(pickQuery(query.sha));
    if (sha) {
      const laneId = sanitizeOgSegment(pickQuery(query.lane));
      return { kind: "commit", sha, ...(laneId ? { laneId } : {}) };
    }
  }
  if (type === "artifact") {
    const artifactId = sanitizeOgSegment(pickQuery(query.id));
    if (artifactId) return { kind: "artifact", artifactId };
  }
  if (type === "automation-run") {
    const ruleId = pickQuery(query.rule).trim();
    const runId = pickQuery(query.id).trim();
    const sessionId = pickQuery(query.session).trim();
    const opaque = (value: string) => value.length <= 512 && !CONTROL_CHAR_RE.test(value);
    if (ruleId && runId && opaque(ruleId) && opaque(runId) && opaque(sessionId)) {
      return {
        kind: "automation-run",
        ruleId,
        runId,
        ...(sessionId ? { sessionId } : {}),
      };
    }
  }
  if (type === "branch") {
    const repo = sanitizeOgSegment(pickQuery(query.repo), 80);
    const branch = sanitizeOgSegment(pickQuery(query.branch), 80);
    if (repo && branch) {
      const pr = positiveInteger(pickQuery(query.pr));
      return pr
        ? { kind: "branch", repo, branch, pr }
        : { kind: "branch", repo, branch };
    }
  }
  if (type === "pr") {
    const repo = sanitizeOgSegment(pickQuery(query.repo), 80);
    const number = positiveInteger(pickQuery(query.number));
    if (number && (repo.includes("/") || ownership === true || accountProject === true)) {
      return repo.includes("/") ? { kind: "pr", repo, number } : { kind: "pr", number };
    }
  }
  if (type === "linear-issue") {
    const issue = sanitizeOgSegment(pickQuery(query.issue), 60);
    if (issue) {
      const branch = sanitizeOgSegment(pickQuery(query.branch), 80);
      return branch ? { kind: "linear-issue", issue, branch } : { kind: "linear-issue", issue };
    }
  }
  if (type === "lane-share") {
    const grantId = pickQuery(query.id).trim();
    if (LANE_SHARE_GRANT_ID_RE.test(grantId)) return { kind: "lane-share", grantId };
  }
  if (type === "lane-share-link") {
    const token = pickQuery(query.id).trim();
    if (LANE_SHARE_LINK_ID_RE.test(token) || LANE_SHARE_ONCE_TOKEN_RE.test(token)) {
      return { kind: "lane-share-link", token };
    }
  }
  if (type === "settings" && SETTINGS_ENTRY_ID_RE.test(pickQuery(query.id).toLowerCase())) {
    return { kind: "settings" };
  }
  return { kind: "unknown" };
}

function describe(target: OpenTarget): { title: string; description: string } {
  switch (target.kind) {
    case "lane": {
      const lane = sanitizeOgSegment(target.laneId, 8);
      return {
        title: "Open lane in DAEX",
        description: `Open this DAEX lane (${lane}…).`,
      };
    }
    case "session": {
      const lane = target.laneId ? sanitizeOgSegment(target.laneId, 8) : "";
      return {
        title: "Open chat in DAEX",
        description: lane
          ? `Open this DAEX chat in lane ${lane}…`
          : "Open this DAEX chat.",
      };
    }
    case "file": {
      const path = sanitizeOgSegment(target.path);
      return {
        title: "Open file in DAEX",
        description: target.line
          ? `Open ${path} at line ${target.line} in DAEX.`
          : `Open ${path} in DAEX.`,
      };
    }
    case "commit": {
      const sha = sanitizeOgSegment(target.sha, 12);
      return {
        title: "Open commit in DAEX",
        description: `Open commit ${sha} in DAEX.`,
      };
    }
    case "artifact": {
      const artifactId = sanitizeOgSegment(target.artifactId);
      return {
        title: "Open artifact in DAEX",
        description: `Open proof artifact ${artifactId} in DAEX.`,
      };
    }
    case "automation-run":
      return {
        title: "Open an automation run in DAEX",
        description: "Opens this automation run in DAEX.",
      };
    case "branch": {
      const repo = sanitizeOgSegment(target.repo, 80);
      const branch = sanitizeOgSegment(target.branch, 80);
      return {
        title: `${repo} · ${branch} — Open in DAEX`,
        description: target.pr
          ? `Branch ${branch} (PR #${target.pr}) shared via DAEX. One click to open its worktree.`
          : `Branch ${branch} shared via DAEX. One click to open its worktree.`,
      };
    }
    case "pr": {
      const repo = target.repo ? sanitizeOgSegment(target.repo, 80) : "";
      return repo
        ? {
            title: `${repo} #${target.number} — Open in DAEX`,
            description: `Pull request #${target.number} in ${repo}. Open it in DAEX.`,
          }
        : {
            title: `PR #${target.number} — Open in DAEX`,
            description: `Pull request #${target.number}. Open it in DAEX.`,
          };
    }
    case "linear-issue": {
      const issue = sanitizeOgSegment(target.issue, 60);
      const branch = target.branch ? sanitizeOgSegment(target.branch, 80) : "";
      return {
        title: `${issue} — Open in DAEX`,
        description: branch
          ? `Linear issue ${issue} on branch ${branch}. Click to open in DAEX.`
          : `Open Linear issue ${issue} in DAEX.`,
      };
    }
    case "lane-share":
      return {
        title: "Open a shared lane in DAEX",
        description: "Someone shared a lane with you. Open DAEX to accept the invite.",
      };
    case "lane-share-link":
      return {
        title: "Open a shared lane in DAEX",
        description: "Someone shared a lane link with you. Open DAEX to request access or join.",
      };
    case "settings":
      return {
        title: "Open a setting in DAEX",
        description: "Opens this setting in DAEX's Settings.",
      };
    case "unknown":
      return {
        title: "Open in DAEX",
        description: "One app for every AI coding agent, on every machine you own and DAEX Cloud.",
      };
  }
}

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function rewriteOg(template: string, target: OpenTarget, url: string): string {
  const { title, description } = describe(target);
  const escTitle = escapeHtmlAttr(title);
  const escDesc = escapeHtmlAttr(description);
  const escUrl = escapeHtmlAttr(url);

  // Each replacement is a function, so a `$&`, `$'` or `$`` in a title or a
  // description stays literal text instead of a replacement pattern.

  return template
    // <title> element — match any whitespace/text inside, single-line only.
    .replace(/<title>[^<]*<\/title>/i, () => `<title>${escTitle}</title>`)
    // <meta name="description"> — attribute order may vary; tolerate single
    // OR double quotes, and self-closing OR open-ended form.
    .replace(
      /<meta\s+name=["']description["']\s+content=["'][^"']*["']\s*\/?>/i,
      () => `<meta name="description" content="${escDesc}" />`,
    )
    .replace(
      /<meta\s+property=["']og:title["']\s+content=["'][^"']*["']\s*\/?>/i,
      () => `<meta property="og:title" content="${escTitle}" />`,
    )
    .replace(
      /<meta\s+property=["']og:description["']\s+content=["'][^"']*["']\s*\/?>/i,
      () => `<meta property="og:description" content="${escDesc}" />`,
    )
    .replace(
      /<meta\s+property=["']og:url["']\s+content=["'][^"']*["']\s*\/?>/i,
      () => `<meta property="og:url" content="${escUrl}" />`,
    )
    .replace(
      /<meta\s+name=["']twitter:title["']\s+content=["'][^"']*["']\s*\/?>/i,
      () => `<meta name="twitter:title" content="${escTitle}" />`,
    )
    .replace(
      /<meta\s+name=["']twitter:description["']\s+content=["'][^"']*["']\s*\/?>/i,
      () => `<meta name="twitter:description" content="${escDesc}" />`,
    );
}

// Maximum time to wait for the self-fetch of /spa.html before aborting and
// degrading to the inline fallback shell. Prevents a hung upstream from
// stalling the function (denial-of-wallet).
const SELF_FETCH_TIMEOUT_MS = 2000;

async function loadShellFromSelf(): Promise<string | null> {
  // Pin the self-fetch origin to the trusted canonical origin. Deriving it
  // from attacker-controllable x-forwarded-host/host headers would let a
  // spoofed host make this function fetch arbitrary HTML/JS and serve it from
  // the trusted origin (SSRF + reflected content).
  const origin = CANONICAL_OPEN_ORIGIN;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), SELF_FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(`${origin}/spa.html`, {
      // Cache the empty SPA shell for 60s edge-to-edge — spa.html changes only
      // on deploy, and avoids inheriting the prerendered homepage markup/canonical.
      headers: { "cache-control": "max-age=60" },
      signal: controller.signal,
    });
    if (!res.ok) return null;
    return await res.text();
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

export default async function handler(req: VercelReq, res: VercelRes): Promise<void> {
  if (rejectDisallowedMethod(req, res)) return;

  const target = parseTarget(req.query);
  const fallbackSearch = sanitizeSearch(req.url, MAX_FALLBACK_SEARCH_LENGTH);
  const canonicalSearch = fallbackSearch.length <= MAX_CANONICAL_SEARCH_LENGTH ? fallbackSearch : "";
  const canonical = `${CANONICAL_OPEN_ORIGIN}/open${canonicalSearch}`;
  const { title, description } = describe(target);

  res.setHeader("Content-Type", "text/html; charset=utf-8");
  // Allow CDN caching for 10 minutes; OG params are deterministic so identical
  // URLs are cheap. Serve a stale response while revalidating for a day.
  res.setHeader("Cache-Control", "public, max-age=600, stale-while-revalidate=86400");

  if (requestMethod(req) === "HEAD") {
    res.status(200).end();
    return;
  }

  const shell = await loadShellFromSelf();
  if (shell) {
    res.status(200).send(rewriteOg(shell, target, canonical));
    return;
  }
  // Degraded mode: inline shell with OG + direct /open web fallback so the user
  // can still open their exact link without losing /open or its query params.
  res.status(200).send(fallbackShell(title, description, canonical, fallbackSearch));
}

// Exported for unit testing.
export {
  CANONICAL_OPEN_ORIGIN,
  describe as describeOpenTarget,
  fallbackShell,
  loadShellFromSelf,
  parseTarget as parseOpenTarget,
  rewriteOg,
  sanitizeOgSegment,
};
