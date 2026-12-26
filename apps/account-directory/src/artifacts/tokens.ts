import { identityBlocked } from "../cloud/blocks";
import { workerKeyedHash } from "../cloud/freePlan";
import { fail, json } from "../cloud/http";
import { utcDay } from "../cloud/plans";
import { isProduction, type CloudEnv } from "../cloud/store";
import { parseMachineKey } from "../laneShares/shareRows";
import { GRACE_MS, type GitScope, type GitTokenResponse, type HostedState } from "./contract";
import { remoteUrl } from "./binding";

export type HostedRow = {
  project_id: string; user_id: string; slug: string; namespace: string; default_branch: string; state: HostedState;
  size_bytes: number; last_known_main_oid: string | null; hard_locked_at: number | null; delete_after_at: number | null;
  blocked_at: number | null; erased: number;
};

const repoQuery = `select r.*, p.default_branch,
  (select min(created_at) from cloud_blocks where user_id = r.user_id) as blocked_at,
  exists(select 1 from account_erasures where user_id = r.user_id) as erased
  from daex_hosted_repos r join account_projects p on p.id = r.project_id and p.user_id = r.user_id`;

export const hostedRow = (env: CloudEnv, userId: string, id: string) =>
  env.DB.prepare(repoQuery + " where r.user_id = ? and r.project_id = ?").bind(userId, id).first<HostedRow>();

export async function denied(env: CloudEnv, request: Request, row: HostedRow, write: boolean, now: number, ownerRead = false) {
  // Only an authenticated owner mint or a verified read credential can opt
  // into recovery. Account erasure and machine revocation still take priority.
  const blocked = { status: 403, code: "account_blocked", message: "This account cannot access the project." };
  if (row.erased || row.hard_locked_at != null) return blocked;
  if (row.blocked_at != null && (write || now >= row.blocked_at + GRACE_MS)) return blocked;
  if (ownerRead && !write && row.state !== "deleted") return null;
  if (row.blocked_at == null && await identityBlocked(env, row.user_id, request)) return blocked;
  if (row.state === "deleted") {
    return { status: 404, code: "not_found", message: "Project not found." };
  }
  if (write && row.state !== "active") return { status: 403, code: "project_locked", message:
    row.state === "frozen_for_publish" ? "Storage is moving to GitHub. Your commit is safe locally. Retry in a moment."
      : row.state === "published_locked" ? "This project moved to GitHub. Run daex git fetch to update origin."
      : "This project is read-only." };
  return null;
}

export async function ownedMachine(env: CloudEnv, userId: string, request: Request, value: unknown) {
  const header = request.headers.get("x-ade-machine-key");
  const key = parseMachineKey(value ?? header);
  if (!key || (header && key !== header)) return null;
  return await env.DB.prepare(`select 1 from machines where user_id = ?1 and machine_key = ?2
    and not exists(select 1 from revoked_machines where user_id = ?1 and machine_key = ?2 and sign_out = 1)`)
    .bind(userId, key).first() ? key : null;
}

/**
 * How long a token request waits for its computer's own registration. A new
 * computer asks for its first token at once, and it can come before the
 * registration it sends after its sign-in; released versions of the app then
 * give up. Well inside the 20 s those versions wait for an answer.
 */
const REGISTRATION_WAITS_MS = [500, 1_000, 1_500, 2_000, 2_000];

/**
 * Waits a moment for the computer a request names to be on the account. Only
 * single reads: nothing is held between them. True when it waited, so what the
 * caller checked before is old.
 */
export async function waitForRegistration(env: CloudEnv, userId: string, request: Request): Promise<boolean> {
  if (!parseMachineKey(request.headers.get("x-ade-machine-key"))) return false;
  let waited = false;
  for (const wait of REGISTRATION_WAITS_MS) {
    if (await ownedMachine(env, userId, request, undefined)) break;
    await new Promise((resolve) => setTimeout(resolve, wait));
    waited = true;
  }
  return waited;
}

const digest = (env: CloudEnv, token: string) => workerKeyedHash(env, "daex-git-token-v1", token);

export async function mintToken(env: CloudEnv, request: Request, row: HostedRow, body: Record<string, unknown>, now: number) {
  if (isProduction(env) && !env.CLOUD_CHAT_MASTER_KEY?.trim()) return fail("unavailable", "Project credentials are unavailable.", 503);
  const scope = body.scope;
  if (scope !== "read" && scope !== "write") return fail("bad_request", "Choose read or write access.", 400);
  const machine = await ownedMachine(env, row.user_id, request, body.machineKey);
  if (!machine) return fail("unknown_machine", "Sign in on this computer first.", 403);
  const token = "daex_git_v1_" + crypto.randomUUID().replaceAll("-", "") + crypto.randomUUID().replaceAll("-", "");
  const expiresAt = now + 3_600_000;
  const [insert] = await env.DB.batch([
    env.DB.prepare(`insert into daex_git_tokens(token_hash,user_id,project_id,slug,machine_key,scope,created_at,expires_at)
      select ?,user_id,project_id,slug,?,?,?,? from daex_hosted_repos where project_id = ? and user_id = ?
        and state <> 'deleted' and hard_locked_at is null and (? = 'read' or state = 'active')
        and not exists(select 1 from cloud_blocks where user_id = ? and (? = 'write' or created_at <= ?))
        and not exists(select 1 from account_erasures where user_id = ?)
        and (select count(*) from daex_git_tokens where user_id = ? and created_at > ?) < 60`)
      .bind(await digest(env, token), machine, scope, now, expiresAt, row.project_id, row.user_id, scope,
        row.user_id, scope, now - GRACE_MS, row.user_id, row.user_id, now - 3_600_000),
    env.DB.prepare(`insert into daex_hosted_usage_days(day,user_id,token_mints,updated_at)
      select ?,?,1,? where changes() = 1 on conflict(day,user_id) do update set token_mints = token_mints + 1, updated_at = excluded.updated_at`)
      .bind(utcDay(now), row.user_id, now),
  ]);
  if (!insert.meta.changes) return fail("git_token_limited", "Cannot issue another credential right now. Try again later.", 429);
  return json({ token, expiresAt, useForSec: 3600, remoteUrl: remoteUrl(env, row.slug), scope } satisfies GitTokenResponse);
}

export async function verifyToken(env: CloudEnv, raw: string, now: number) {
  if (isProduction(env) && !env.CLOUD_CHAT_MASTER_KEY?.trim()) return null;
  if (!/^daex_git_v1_[a-zA-Z0-9_-]{24,128}$/.test(raw)) return null;
  return env.DB.prepare(repoQuery.replace("select r.*", "select t.scope,r.*") + `
    join daex_git_tokens t on t.user_id = r.user_id and t.project_id = r.project_id and t.slug = r.slug
    join machines m on m.user_id = t.user_id and m.machine_key = t.machine_key
    where t.token_hash = ? and t.expires_at > ? and t.revoked_at is null
    and not exists(select 1 from revoked_machines where user_id = t.user_id and machine_key = t.machine_key and sign_out = 1)`)
    .bind(await digest(env, raw), now).first<HostedRow & { scope: GitScope }>();
}
