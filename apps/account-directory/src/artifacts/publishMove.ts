import { notifyProjectChanges } from "../accountProjects/changes";
import { readAccountProjectsCursor, readProject, switchHostedProjectToGithub } from "../accountProjects/store";
import { captureArtifactsEvent, type CloudWaitUntil } from "../cloud/analytics";
import { fail, json } from "../cloud/http";
import { reportCloudFailure, type CloudEnv } from "../cloud/store";
import { GRACE_MS, type HostedAction, type PublishMove } from "./contract";
import { ownedMachine } from "./tokens";

const conflict = () => fail("publish_conflict", "This move changed. Refresh the project before retrying.", 409);
type Move = PublishMove & { targetRepoId: number | null; frozenAt: number | null };

export async function latestMove(env: CloudEnv, userId: string, id: string) {
  const move = await env.DB.prepare(`select move_id as moveId, state, target_owner as targetOwner, target_name as targetName,
    target_private as targetPrivate, target_github_repo_id as targetRepoId, frozen_at as frozenAt
    from daex_hosted_repo_publish_moves where user_id = ? and project_id = ?
    order by created_at desc, rowid desc limit 1`).bind(userId, id).first<Move>();
  return move ? { ...move, targetPrivate: !!move.targetPrivate } : null;
}

export async function publishMove(env: CloudEnv & { PROJECT_CHANGES?: DurableObjectNamespace }, request: Request, userId: string, id: string, action: HostedAction,
  body: Record<string, unknown>, now: number, local: boolean, waitUntil?: CloudWaitUntil, directId?: string) {
  const db = env.DB;
  const storageKind: "daex" | "local" = local ? "local" : "daex";
  const reportConflict = (step: string) => {
    captureArtifactsEvent(
      env,
      waitUntil,
      userId,
      { action: "publish_conflict", httpStatus: 409, storageKind, reason: step },
      id,
      now,
    );
    if (step === "switch") {
      reportCloudFailure(
        "artifacts.publish_switch_conflict",
        { surface: "worker", component: "publish-move", code: "publish_conflict", step },
        "artifacts",
      );
    }
    return conflict();
  };
  if (action === "publish/start") {
    const { targetOwner, targetName, targetPrivate = true } = body;
    if (typeof targetOwner !== "string" || !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(targetOwner)
      || typeof targetName !== "string" || !/^[A-Za-z0-9_.-]{1,100}$/.test(targetName) || /^\.{1,2}$/.test(targetName)
      || typeof targetPrivate !== "boolean") return fail("bad_request", "Choose a GitHub owner and repository name.", 400);
    await db.prepare(`insert or ignore into daex_hosted_repo_publish_moves
      (move_id, project_id, user_id, state, target_owner, target_name, target_private, created_at, updated_at)
      select ?, id, user_id, 'checking', ?,?,?,?,? from account_projects p where id = ? and user_id = ?
      and (host = 'local' or (host = 'daex' and exists(select 1 from daex_hosted_repos r where r.project_id = p.id and r.state = 'active')))`)
      .bind(directId ?? crypto.randomUUID(), targetOwner, targetName, Number(targetPrivate), now, now, id, userId).run();
    const move = await latestMove(env, userId, id);
    // A direct relay must never join, switch or abort another caller's move.
    if (move && (directId ? move.moveId === directId : !move.moveId.startsWith("direct:"))
      && move.targetOwner === targetOwner && move.targetName === targetName && move.targetPrivate === targetPrivate
      && ["checking", "frozen"].includes(move.state)) {
      captureArtifactsEvent(env, waitUntil, userId, { action: "publish_started", storageKind }, move.moveId, now);
      return json(move);
    }
    return reportConflict("start");
  }
  const move = await latestMove(env, userId, id);
  if (!move || move.moveId !== body.moveId) return reportConflict("missing_move");
  if (action !== "publish/confirm-computer" && move.moveId.startsWith("direct:") && move.moveId !== directId) {
    return reportConflict("direct_move");
  }
  const { moveId } = move;
  if (action === "publish/confirm-computer") {
    const machine = await ownedMachine(env, userId, request, body.machineKey);
    if (!machine || move.state !== "switched") return reportConflict("confirm");
    await db.prepare(`update daex_hosted_repo_publish_moves
      set computers_confirmed_json = json_insert(computers_confirmed_json, '$[#]', ?), updated_at = ?
      where move_id = ? and user_id = ? and not exists(select 1 from json_each(computers_confirmed_json) where value = ?)`)
      .bind(machine, now, moveId, userId, machine).run();
    return json({ ok: true });
  }
  if (action === "publish/switch") {
    const repoId = body.targetRepoId ?? body.targetGithubRepoId ?? body.repoId;
    const refs = body.verifiedRefs ?? {};
    if (typeof repoId !== "number" || !Number.isSafeInteger(repoId) || repoId <= 0
      || !refs || typeof refs !== "object" || Array.isArray(refs)
      || Object.entries(refs).some(([key, value]) => !/^refs\/(heads|tags)\/[^\s\0]+$/.test(key) || typeof value !== "string" || !/^[a-f0-9]{40}$/.test(value))) {
      return fail("bad_request", "Supply the published GitHub repository id and verified refs.", 400);
    }
    const deadline = now + (directId ? 7 * 86_400_000 : GRACE_MS);
    if (move.state === "switched" ? move.targetRepoId !== repoId :
      move.state !== "frozen" || !await switchHostedProjectToGithub(db, userId, id, moveId,
        { owner: move.targetOwner, name: move.targetName, repoId, refs: JSON.stringify(refs), direct: !!directId }, now, deadline)) {
      return reportConflict("switch");
    }
    captureArtifactsEvent(env, waitUntil, userId, { action: "publish_switched", storageKind }, moveId, now);
    const [project, cursor] = await Promise.all([readProject(db, userId, id), readAccountProjectsCursor(db, userId)]);
    const notify = notifyProjectChanges(env, userId, cursor).catch(() => null);
    if (waitUntil) waitUntil(notify);
    else await notify;
    return json({ moveId, state: "switched", project, cursor });
  }
  const freeze = action === "publish/freeze";
  const state = freeze ? "frozen" : "aborted";
  if (move.state === state) return json(move);
  if (move.state === "switched" || move.state === "aborted") return reportConflict(freeze ? "freeze" : "abort");
  // Cancelling a check never touches the repo and must work during a push.
  if (!freeze && move.state === "checking") {
    const result = await db.prepare(`update daex_hosted_repo_publish_moves set state = 'aborted', updated_at = ?
      where move_id = ? and user_id = ? and state = 'checking'`)
      .bind(now, moveId, userId).run();
    if (!result.meta.changes) return reportConflict("abort");
    captureArtifactsEvent(env, waitUntil, userId, { action: "publish_aborted", storageKind }, moveId, now);
    return json({ ...move, state });
  }
  // Both sides depend on the same conditional transition. No stale abort can thaw a later move.
  const [result] = await db.batch([
    db.prepare(`update daex_hosted_repo_publish_moves set state = ?, frozen_at = ?, updated_at = ?
      where move_id = ? and user_id = ? and state = ? and (? or exists(select 1 from daex_hosted_repos
        where project_id = ? and state = ? and (? or (
          hard_locked_at is null and not exists(select 1 from daex_hosted_pushes where project_id = ? and expires_at > ?)
          and not exists(select 1 from cloud_blocks where user_id = ?)
          and not exists(select 1 from account_erasures where user_id = ?)))))`)
      .bind(state, freeze ? now : null, now, moveId, userId, move.state, Number(local), id,
        freeze ? "active" : "frozen_for_publish", Number(!freeze), id, now, userId, userId),
    db.prepare(`update daex_hosted_repos set state = ?, frozen_at = ?, updated_at = ? where project_id = ? and changes() = 1`)
      .bind(freeze ? "frozen_for_publish" : "active", freeze ? now : null, now, id),
    ...(freeze ? [db.prepare("update daex_git_tokens set revoked_at = ? where project_id = ? and scope = 'write' and revoked_at is null and changes() = 1").bind(now, id)] : []),
  ]);
  if (result.meta.changes) {
    captureArtifactsEvent(env, waitUntil, userId, { action: freeze ? "publish_frozen" : "publish_aborted", storageKind }, moveId, now);
    return json(await latestMove(env, userId, id));
  }
  return reportConflict(freeze ? "freeze" : "abort");
}
