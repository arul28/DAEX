import { notifyProjectChanges, waitForProjectChange } from "./changes";
import { artifactsGitHost } from "../artifacts/binding";
import { HOSTED_ACTIONS, HOSTED_PATH, type HostedAction } from "../artifacts/contract";
import { handleHosted } from "../artifacts/hostedRepos";
import { waitForRegistration } from "../artifacts/tokens";
import type { CloudWaitUntil } from "../cloud/analytics";
import { BlockLookupUnavailable, accountBlocked, isCloudBlockedForRequest } from "../cloud/blocks";
import { reportCloudFailure, takeRequest, type CloudEnv } from "../cloud/store";
import { authenticate } from "../callerToken";
import { refuseSignedOutMachine } from "../machineGrants";
import { UNREADABLE_REQUEST_MESSAGE, fail, json, tooManyRequests } from "../cloud/http";
import { upstreamReposOfComputer } from "../cloud/upstream";
import { parseMachineKey, parseRepoKey } from "../laneShares/shareRows";
import { logAccountProject } from "../logging";
import { readBoundedBody } from "../sinkUtils";
import { matchTrustedWebClientOrigin, type WebClientOriginEnv } from "../trustedOrigin";
import {
  ACCOUNT_PROJECT_ID_PATTERN,
  ACCOUNT_PROJECT_ICON_MAX_BYTES,
  type AccountProjectMetadata,
  ACCOUNT_PROJECT_MAX_BODY_BYTES,
  ACCOUNT_PROJECT_SWITCH_MAX_BODY_BYTES,
  ACCOUNT_PROJECT_MAX_BRANCH,
  ACCOUNT_PROJECT_MAX_COPIES_PER_MACHINE,
  ACCOUNT_PROJECT_MAX_NAME,
  ACCOUNT_PROJECT_MAX_OWNER,
  ACCOUNT_PROJECT_MAX_ROOT_PATH,
  ACCOUNT_PROJECT_PATHS,
  type AccountProjectAddResponse,
  type AccountProjectCopiesResponse,
  type AccountProjectListResponse,
  type AccountProjectRemoveResponse,
} from "./contract";
import {
  AccountProjectLimitError,
  HostedConfirmationRequiredError,
  HostedProjectConflictError,
  HostedProjectMissingError,
  addProject,
  listProjects,
  readAccountProjectsCursor,
  readProject,
  removeProject,
  replaceMachineCopies,
  updateProjectMetadata,
  type CopyPlanInput,
  type IdentityInput,
} from "./store";

/**
 * The account's project list: list, add, remove, and a machine's copies
 * (README, "Account projects"; table in migration 0028; shapes in
 * `contract.ts`).
 *
 * Every route takes the account token as a bearer and reads only the
 * caller's own rows (`user_id` is in every statement). The phone (a Clerk
 * native session token, no audience), the web client (an OAuth access token
 * for the ADE client, from its exact origin) and a brain (an OAuth access
 * token, no Origin) all pass `authenticate`, as on the lane share and
 * machine directory routes.
 */

export type AccountProjectEnv = CloudEnv & WebClientOriginEnv & {
  DB: D1Database;
  PROJECT_CHANGES?: DurableObjectNamespace;
};

const PREFIX = ACCOUNT_PROJECT_PATHS.root;

export function isAccountProjectRequest(url: URL): boolean {
  return url.pathname === PREFIX || url.pathname.startsWith(`${PREFIX}/`);
}

type Route =
  | { kind: "hosted"; action: HostedAction | "hosted"; id: string }
  | { kind: "changes" }
  | { kind: "collection" }
  | { kind: "copies" }
  | { kind: "metadata"; id: string }
  | { kind: "remove"; id: string };

function matchRoute(path: string): Route | null {
  if (path === PREFIX + "/changes") return { kind: "changes" };
  if (path === PREFIX) return { kind: "collection" };
  if (path === ACCOUNT_PROJECT_PATHS.copies) return { kind: "copies" };
  if (path === HOSTED_PATH) return { kind: "hosted", action: "hosted", id: "" };
  const [id, action, ...rest] = path.slice(PREFIX.length + 1).split("/");
  const hosted = HOSTED_ACTIONS.find((value) => value === [action, ...rest].join("/"));
  if (id && ACCOUNT_PROJECT_ID_PATTERN.test(id) && hosted) return { kind: "hosted", action: hosted, id };
  if (id && !rest.length && action === "metadata" && ACCOUNT_PROJECT_ID_PATTERN.test(id)) return { kind: "metadata", id };
  if (!id || rest.length || action !== "remove") return null;
  return { kind: "remove", id };
}

function methodsFor(route: Route): string[] {
  switch (route.kind) {
    case "hosted":
      return ["hosted-status", "tree", "file", "commits", "refs"].includes(route.action) ? ["GET"] : ["POST"];
    case "changes":
      return ["GET"];
    case "collection":
      return ["GET", "POST"];
    case "copies":
      return ["PUT"];
    case "metadata":
    case "remove":
      return ["POST"];
  }
}

const ALLOWED_REQUEST_HEADERS = new Set(["authorization", "content-type", "x-ade-correlation-id"]);

function withCors(response: Response, origin: string): Response {
  const headers = new Headers(response.headers);
  headers.set("access-control-allow-origin", origin);
  headers.set("vary", "Origin");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

const notFound = () => fail("not_found", "That project was not found on your DAEX account.", 404);
const badRequest = (message: string) => fail("bad_request", message, 400);

/**
 * CORS is the directory's rule: only the hosted web client's exact origin,
 * never `*`; a native caller sends no Origin. The copies route is for
 * machines only, so no browser origin may call it. A refused origin is
 * answered before the token or D1 is touched.
 */
export async function handleAccountProjectRequest(request: Request, env: AccountProjectEnv, ctx?: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const route = matchRoute(path);
  const requestOrigin = request.headers.get("origin");
  const machineOnly = route?.kind === "copies" || (route?.kind === "hosted" && ["git-token", "publish/confirm-computer"].includes(route.action));
  const corsOrigin = route && !machineOnly
    ? matchTrustedWebClientOrigin(requestOrigin, env)
    : null;

  if (request.method === "OPTIONS") {
    if (!route) return notFound();
    if (!corsOrigin) return fail("origin_not_allowed", "This origin can't call the DAEX project list.", 403);
    const methods = methodsFor(route);
    const wanted = request.headers.get("access-control-request-method")?.toUpperCase() ?? "";
    if (!methods.includes(wanted)) return fail("bad_request", "That method isn't allowed here.", 405);
    const requestedHeaders = (request.headers.get("access-control-request-headers") ?? "")
      .split(",").map((header) => header.trim().toLowerCase()).filter(Boolean);
    if (requestedHeaders.some((header) => !ALLOWED_REQUEST_HEADERS.has(header))) {
      return fail("origin_not_allowed", "Those headers aren't allowed.", 403);
    }
    return new Response(null, {
      status: 204,
      headers: {
        "access-control-allow-origin": corsOrigin,
        "access-control-allow-headers": "authorization, content-type, x-ade-correlation-id",
        "access-control-allow-methods": `${methods.join(", ")}, OPTIONS`,
        "access-control-max-age": "600",
        vary: "Origin",
      },
    });
  }
  if (request.headers.has("origin") && !corsOrigin) return fail("origin_not_allowed", "This origin can't call the DAEX project list.", 403);

  const response = await routeRequest(request, env, route, url, ctx);
  return corsOrigin ? withCors(response, corsOrigin) : response;
}

async function routeRequest(request: Request, env: AccountProjectEnv, route: Route | null, url: URL, ctx?: ExecutionContext): Promise<Response> {
  if (!route || !methodsFor(route).includes(request.method)) return notFound();
  const caller = await authenticate(request, env);
  if (!caller.ok) {
    return caller.reason === "authentication unavailable"
      ? fail("unavailable", "DAEX can't check your sign-in right now. Try again soon.", 503)
      : fail("unauthorized", "Sign in to DAEX to see your projects.", 401);
  }
  // A computer removed from the account (its key in `X-ADE-Machine-Key`) is signed out here too.
  const signOutCheck = () => refuseSignedOutMachine(request, caller.userId, env, route.kind === "hosted" || route.kind === "metadata" ? { tokenIssuedAtMs: caller.tokenIssuedAtMs } : undefined);
  let signedOut = await signOutCheck();
  if (!signedOut && route.kind === "hosted" && route.action === "git-token" && await waitForRegistration(env, caller.userId, request)) {
    signedOut = await signOutCheck();
  }
  if (signedOut) return signedOut;
  const userId = caller.userId;
  const now = Date.now();
  const waitUntil: CloudWaitUntil = ctx && ((promise) => ctx.waitUntil(promise));
  try {
    if (route.kind !== "hosted" && request.method !== "GET") {
      if (await isCloudBlockedForRequest(env, userId, request)) return accountBlocked();
      if (!await takeRequest(env, userId, "account_projects_write", now)) return tooManyRequests();
    }
    if (request.method === "GET" && (route.kind === "collection" || route.kind === "changes")
      && await env.DB.prepare("select 1 from account_erasures where user_id = ?").bind(userId).first()) return notFound();
    switch (route.kind) {
      case "hosted": {
        const body = request.method === "GET" ? {} : await readBody(request,
          route.action === "publish/switch" ? ACCOUNT_PROJECT_SWITCH_MAX_BODY_BYTES : ACCOUNT_PROJECT_MAX_BODY_BYTES);
        if (body === "too_large") return fail("too_large", "That request is too large.", 413);
        if (!body) return badRequest(UNREADABLE_REQUEST_MESSAGE);
        return await handleHosted(request, env, userId, route.action, route.id, body, now, ctx);
      }
      case "collection":
        return request.method === "GET" ? await handleList(env, userId, url) : await handleAdd(request, env, userId, now, waitUntil);
      case "copies":
        return await handleCopies(request, env, userId, now, waitUntil);
      case "changes": {
        const channel = env.PROJECT_CHANGES;
        if (!channel) return notFound();
        const cursor = await readAccountProjectsCursor(env.DB, userId);
        if (parseSince(url) !== cursor) return json({ cursor });
        return json({ cursor: await waitForProjectChange(channel, env.DB, userId, cursor, request.signal) });
      }
      case "metadata": {
        const body = await readBody(request);
        if (body === "too_large") return fail("too_large", "That request is too large.", 413);
        const patch = body && parseMetadata(body);
        if (!patch) return badRequest("Choose a valid project name or a PNG thumbnail up to 96 pixels and 24 KB.");
        const cursor = await updateProjectMetadata(env.DB, userId, route.id, patch, now);
        if (cursor == null) return notFound();
        const project = await readProject(env.DB, userId, route.id);
        if (!project || project.removedAt != null) return notFound();
        if ("iconSource" in patch && patch.iconSource === "detected" && project.storageKind === "local") {
          return fail("local_project_icon", "Choose a custom icon for a local project.", 403);
        }
        await notifyProjectChanges(env, userId, cursor, waitUntil);
        return json({ project, cursor });
      }
      case "remove":
        return await handleRemove(request, env, userId, route.id, now, waitUntil);
    }
  } catch (error) {
    if (error instanceof BlockLookupUnavailable) {
      reportCloudFailure("account_projects.block_lookup_unavailable", { surface: "worker", component: "account-projects" });
      return fail("unavailable", "DAEX can't check your account right now. Try again soon.", 503);
    }
    if (error instanceof HostedConfirmationRequiredError) {
      return fail("hosted_confirmation_required", "Update DAEX or reload the web app to review the 30-day deletion period before removing this private project.", 409);
    }
    if (error instanceof HostedProjectConflictError) return fail("state_conflict", "This project changed. Refresh and try again.", 409);
    if (error instanceof HostedProjectMissingError) return badRequest("Create a new project through the hosted project endpoint.");
    if (error instanceof AccountProjectLimitError) {
      logAccountProject({ event: "account_project.refused", userId, code: error.limit });
      return error.limit === "live_projects"
        ? fail("too_many_projects", "Your DAEX account has as many projects as it can hold. Remove one first.", 409)
        : fail("too_many_projects", "Your DAEX account can't hold more projects right now.", 409);
    }
    if (route.kind === "hosted") {
      reportCloudFailure("artifacts.hosted_request_failed", { surface: "worker", component: "hosted-projects" }, "artifacts");
      return fail("storage_unavailable", "Project storage is unavailable. Try again soon.", 503);
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Input

async function readBody(request: Request, maxBytes = ACCOUNT_PROJECT_MAX_BODY_BYTES): Promise<Record<string, unknown> | "too_large" | null> {
  let read: Awaited<ReturnType<typeof readBoundedBody>>;
  try {
    read = await readBoundedBody(request, maxBytes);
  } catch {
    return null;
  }
  if (!read.ok) return "too_large";
  if (!read.text) return {};
  try {
    const value = JSON.parse(read.text) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/** Text with no control or format characters, at most `max` characters, or null. */
function boundedText(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max || /[\p{Cc}\p{Cf}]/u.test(trimmed)) return null;
  return trimmed;
}

// Only accept the raster format our thumbnail encoders produce. Check the
// decoded header, dimensions and chunk boundaries as well as the MIME label.
function validThumbnail(value: unknown): value is string {
  if (typeof value !== "string" || value.length > ACCOUNT_PROJECT_ICON_MAX_BYTES) return false;
  const match = /^data:image\/png;base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
  if (!match || match[1].length % 4) return false;
  const bytes = atob(match[1]);
  if (btoa(bytes) !== match[1] || !bytes.startsWith("\x89PNG\r\n\x1a\n\x00\x00\x00\x0dIHDR")) return false;
  const view = new DataView(Uint8Array.from(bytes, (char) => char.charCodeAt(0)).buffer);
  if (bytes.length < 57 || [view.getUint32(16), view.getUint32(20)].some((n) => !n || n > 96)) return false;
  let hasData = false;
  for (let offset = 33; offset + 12 <= bytes.length;) {
    const length = view.getUint32(offset);
    const type = bytes.slice(offset + 4, offset + 8);
    offset += length + 12;
    if (type === "IDAT" && length) hasData = true;
    if (type === "IEND") return hasData && length === 0 && offset === bytes.length;
  }
  return false;
}

function parseMetadata(body: Record<string, unknown>): AccountProjectMetadata | null {
  if ("displayName" in body && Object.keys(body).length === 1) {
    if (body.displayName === null) return { displayName: null };
    const displayName = boundedText(body.displayName, 512);
    return displayName && [...displayName].length <= 256 ? { displayName } : null;
  }
  if (Object.keys(body).some((key) => key !== "iconSource" && key !== "iconDataUrl")) return null;
  const { iconSource, iconDataUrl } = body;
  if (iconSource === "none" && iconDataUrl == null) return { iconSource };
  return (iconSource === "custom" || iconSource === "detected") && validThumbnail(iconDataUrl)
    ? { iconSource, iconDataUrl } : null;
}

const HOST = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::[0-9]{1,5})?$/;
/** GitHub's own rule for owner and repository names, a little wider. */
const REPO_PART = /^[A-Za-z0-9_.-]+$/;
const CHECKOUT_ID = /^[A-Za-z0-9][A-Za-z0-9_:-]{0,127}$/;

/** The host a `repo:` address names. */
const repoKeyHost = (repoKey: string): string => repoKey.slice("repo:".length).split("/")[0] ?? "";

/** One repository as a request names it, or a sentence saying what is wrong. */
function parseIdentity(raw: Record<string, unknown>, env: AccountProjectEnv, machine?: string): IdentityInput | string {
  if (raw.host === "local" || raw.host === "daex") {
    const name = boundedText(raw.name, ACCOUNT_PROJECT_MAX_NAME);
    const repoKey = boundedText(raw.repoKey, 300);
    if (!name || !repoKey || raw.repoId != null || raw.canonicalRepoKey != null && raw.canonicalRepoKey !== repoKey) return "Invalid project identity.";
    const local = raw.host === "local";
    const prefix = local ? "local:" : "repo:" + artifactsGitHost(env) + "/p/";
    const stableId = repoKey.slice(prefix.length);
    if (!repoKey.startsWith(prefix) || (raw.stableId != null && raw.stableId !== stableId)) return "Invalid project address.";
    if (local) {
      if (!machine || !stableId.startsWith(machine + ":") || !CHECKOUT_ID.test(stableId.slice(machine.length + 1))) return "Invalid local project address.";
    } else if (!/^[a-z0-9]{24}$/.test(stableId)) return "This project must already exist.";
    return { host: raw.host, owner: local ? "local" : "p", name, repoKey, stableId,
      repoId: null, canonicalRepoKey: null, defaultBranch: boundedText(raw.defaultBranch, ACCOUNT_PROJECT_MAX_BRANCH) };
  }
  const repoKey = parseRepoKey(raw.repoKey);
  if (!repoKey) return "The repository address is missing or isn't one DAEX reads.";
  const host = typeof raw.host === "string" && HOST.test(raw.host) && raw.host.length <= 255 ? raw.host : null;
  if (!host || /^git(?:-dev)?\.ade-app\.dev(?::|$)/.test(host)) return "The repository host is missing or isn't one DAEX reads.";
  // `ssh.github.com` (GitHub's SSH on port 443) is github.com.
  const keyHost = repoKeyHost(repoKey);
  if (keyHost !== host && !(host === "github.com" && keyHost === "ssh.github.com")) {
    return "The repository host and address don't match.";
  }
  let canonicalRepoKey: string | null = null;
  if (raw.canonicalRepoKey !== undefined && raw.canonicalRepoKey !== null) {
    canonicalRepoKey = parseRepoKey(raw.canonicalRepoKey);
    if (!canonicalRepoKey || repoKeyHost(canonicalRepoKey) !== host) return "The repository's current address isn't one DAEX reads.";
  }
  const owner = boundedText(raw.owner, ACCOUNT_PROJECT_MAX_OWNER);
  const name = boundedText(raw.name, ACCOUNT_PROJECT_MAX_NAME);
  if (!owner || !name || !REPO_PART.test(owner) || !REPO_PART.test(name)) return "The repository owner or name isn't one DAEX reads.";
  let repoId: number | null = null;
  if (raw.repoId !== undefined && raw.repoId !== null) {
    if (typeof raw.repoId !== "number" || !Number.isSafeInteger(raw.repoId) || raw.repoId <= 0) return "The repository id isn't one DAEX reads.";
    repoId = raw.repoId;
  }
  // The id is the only thing that makes a current address trustworthy.
  if (canonicalRepoKey && repoId == null) canonicalRepoKey = null;
  let defaultBranch: string | null = null;
  if (raw.defaultBranch !== undefined && raw.defaultBranch !== null) {
    defaultBranch = boundedText(raw.defaultBranch, ACCOUNT_PROJECT_MAX_BRANCH);
    if (!defaultBranch) return "The default branch isn't one DAEX reads.";
  }
  return { host, owner, name, repoKey, canonicalRepoKey, repoId, defaultBranch };
}

function parseSince(url: URL): number | null {
  const raw = url.searchParams.get("since");
  if (raw == null || raw === "") return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

// ---------------------------------------------------------------------------
// Handlers

async function handleList(env: AccountProjectEnv, userId: string, url: URL): Promise<Response> {
  const page = await listProjects(env.DB, userId, parseSince(url), url.searchParams.get("hosted") === "1");
  return json(page satisfies AccountProjectListResponse);
}

async function handleAdd(request: Request, env: AccountProjectEnv, userId: string, now: number, waitUntil: CloudWaitUntil): Promise<Response> {
  const body = await readBody(request);
  if (body === "too_large") return fail("too_large", "That request is too large.", 413);
  if (!body) return badRequest(UNREADABLE_REQUEST_MESSAGE);
  let machine: string | undefined;
  if (body.host === "local") {
    const key = parseMachineKey(body.machineKey ?? request.headers.get("x-ade-machine-key") ?? String(body.repoKey).split(":")[1]);
    if (!key || !await env.DB.prepare("select 1 from machines where user_id = ? and machine_key = ?").bind(userId, key).first()) {
      return fail("unknown_machine", "That computer isn't on your DAEX account.", 400);
    }
    machine = key;
  }
  const identity = parseIdentity(body, env, machine);
  if (typeof identity === "string") return badRequest(identity);
  const added = await addProject(env.DB, userId, identity, now);
  const project = await readProject(env.DB, userId, added.projectId);
  if (!project) throw new Error("account_project_row_missing");
  if (added.created || added.revived) {
    logAccountProject({ event: added.created ? "account_project.added" : "account_project.revived", userId, projectId: project.id });
  }
  const response: AccountProjectAddResponse = {
    project,
    created: added.created,
    revived: added.revived,
    cursor: await readAccountProjectsCursor(env.DB, userId),
  };
  await notifyProjectChanges(env, userId, response.cursor, waitUntil);
  return json(response, added.created ? 201 : 200);
}

async function handleRemove(request: Request, env: AccountProjectEnv, userId: string, id: string, now: number, waitUntil: CloudWaitUntil): Promise<Response> {
  if (!ACCOUNT_PROJECT_ID_PATTERN.test(id)) return notFound();
  const body = request.body ? await readBody(request) : null;
  if (body === "too_large") return fail("too_large", "That request is too large.", 413);
  const removedId = await removeProject(env.DB, userId, id, now, body?.confirmHostedDeletion === true);
  if (!removedId) return notFound();
  const project = await readProject(env.DB, userId, removedId);
  if (!project) throw new Error("account_project_row_missing");
  logAccountProject({ event: "account_project.removed", userId, projectId: removedId });
  const response: AccountProjectRemoveResponse = { project, cursor: await readAccountProjectsCursor(env.DB, userId) };
  await notifyProjectChanges(env, userId, response.cursor, waitUntil);
  return json(response);
}

async function handleCopies(request: Request, env: AccountProjectEnv, userId: string, now: number, waitUntil: CloudWaitUntil): Promise<Response> {
  const body = await readBody(request);
  if (body === "too_large") return fail("too_large", "That request is too large.", 413);
  if (!body) return badRequest(UNREADABLE_REQUEST_MESSAGE);
  const machineKey = parseMachineKey(body.machineKey);
  if (!machineKey) return badRequest("The machine key is missing or isn't one DAEX reads.");
  if (!Array.isArray(body.copies)) return badRequest("The copies are missing.");
  if (body.copies.length > ACCOUNT_PROJECT_MAX_COPIES_PER_MACHINE) {
    return fail("too_many_copies", `A computer can publish at most ${ACCOUNT_PROJECT_MAX_COPIES_PER_MACHINE} project folders.`, 413);
  }
  const owned = await env.DB.prepare("select 1 as found from machines where user_id = ? and machine_key = ?")
    .bind(userId, machineKey).first<{ found: number }>();
  if (!owned) return fail("unknown_machine", "That computer isn't on your DAEX account.", 400);

  const copies: CopyPlanInput[] = [];
  const seen = new Set<string>();
  for (const [index, raw] of body.copies.entries()) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return badRequest(`Copy ${index + 1} can't be read.`);
    const record = raw as Record<string, unknown>;
    const identity = parseIdentity(record, env, machineKey);
    if (typeof identity === "string") return badRequest(`Copy ${index + 1}: ${identity}`);
    const checkoutId = typeof record.checkoutId === "string" && CHECKOUT_ID.test(record.checkoutId) ? record.checkoutId : null;
    if (identity.host === "local" && identity.stableId !== machineKey + ":" + checkoutId) return badRequest("Local folder id mismatch.");
    if (!checkoutId) return badRequest(`Copy ${index + 1}: the folder id isn't one DAEX reads.`);
    if (seen.has(checkoutId)) return badRequest(`Copy ${index + 1}: that folder is listed twice.`);
    seen.add(checkoutId);
    const rootPath = boundedText(record.rootPath, ACCOUNT_PROJECT_MAX_ROOT_PATH);
    if (!rootPath) return badRequest(`Copy ${index + 1}: the folder path isn't one DAEX reads.`);
    const add = record.add === undefined || record.add === "none" ? "none" : record.add === "auto" ? "auto" : null;
    if (!add) return badRequest(`Copy ${index + 1}: the add mode isn't one DAEX reads.`);
    copies.push({ ...identity, checkoutId, rootPath, isMain: record.isMain === true, add });
  }
  // Somebody else's project, on a computer made to work on one of its issues: it stays off the person's list.
  const upstream = copies.some((copy) => copy.add === "auto") ? await upstreamReposOfComputer(env, userId, machineKey) : null;
  if (upstream?.size) {
    for (const copy of copies) {
      if (copy.add === "auto" && upstream.has(`${copy.owner}/${copy.name}`.toLowerCase())) copy.add = "none";
    }
  }
  const results = await replaceMachineCopies(env.DB, userId, machineKey, copies, now, new URL(request.url).searchParams.get("hosted") === "1");
  const response: AccountProjectCopiesResponse = { copies: results, cursor: await readAccountProjectsCursor(env.DB, userId) };
  await notifyProjectChanges(env, userId, response.cursor, waitUntil);
  return json(response);
}
