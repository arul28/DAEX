import { randomBase64Url } from "../githubApp/seal";
import { sha256Hex } from "../../../worker-common/src/crypto";
import { handCopyJoinCommand, readSignInAnswer, SIGN_IN_STATUS_COMMAND } from "./computerCommands";
import { CLOUD_LAUNCH_JOIN_TTL_MS, type CloudComputerSignInAnswer, type CloudLaunchRecord } from "./contract";
import { CloudProviderError, type CloudProvider } from "./provider";
import { logCloud, reportCloudFailure, type CloudDb, type CloudEnv, type ComputerRow } from "./store";

/**
 * A cloud computer that runs, but lost its DAEX sign-in.
 *
 * Nothing it sends is accepted then: no check-in, no boot report. So it read
 * as offline, and its update as one that didn't start. The server can still
 * run a command on it. It asks it by itself (`recordIfSignedOut`) once it has
 * said nothing for a few minutes, before it is put to sleep (`cron.ts`), and
 * before an update is rolled back (`updates.ts`).
 *
 * "Sign in again" (`signInComputer`) hands it a one-time code through that
 * same command, as a copy gets its first sign-in (`copies.ts`). It then joins
 * like a new computer (`handleLaunchJoin`). It is never a launch's row: a
 * launch that doesn't join deletes its computer.
 */

/** A row of `cloud_computer_sign_ins` (migration 0146) with a sign-in on it. */
export type ComputerSignInRow = {
  sign_in_id: string;
  instance_id: string;
  user_id: string;
  state: "joining" | "needs_approval" | "done";
  join_hash: string | null;
  join_expires_at: number | null;
  join_used_at: number | null;
  join_rejoins: number;
  join_user_code: string | null;
  approval_url: string | null;
  /** Null once it signed in or checked in; set again when it is found signed out later. */
  signed_out_at: number | null;
  created_at: number;
  updated_at: number;
};

/** How long one command on a computer may take. */
const EXEC_MS = 25_000;
/** A computer that said nothing this long after it got its code (or last joined) gets a new one. */
const SILENT_MS = 4 * 60_000;
/** A computer that waits for its approval joins again every 10 minutes: past this it stopped waiting, and its page is dead. */
const APPROVAL_SILENT_MS = 12 * 60_000;
/** A sign-in that just ended answers `done` without another command on the computer. */
const JUST_DONE_MS = 2 * 60_000;
/** A computer that just signed in restarts DAEX: its first check-in and its boot report can take this long. */
const JUST_SIGNED_IN_MS = 5 * 60_000;
/** An awake computer checks in each minute: one silent this long is asked whether it lost its sign-in (`cron.ts`). */
export const ASK_SIGN_IN_AFTER_MS = 2 * 60_000;
/** An update's new image is in place by then: an answer from before it can be the old image's. */
const NEW_IMAGE_AFTER_MS = 3 * 60_000;

/** Whether the computer, on the image it runs now, was found signed out already. */
export function foundSignedOut(computer: Pick<ComputerRow, "signed_out_at" | "update_started_at">): boolean {
  if (computer.signed_out_at == null) return false;
  return computer.update_started_at == null || computer.signed_out_at >= computer.update_started_at + NEW_IMAGE_AFTER_MS;
}

/**
 * `now`: when it was asked, not when it answered. An answer can take a while, and a sign-in or a check-in
 * from meanwhile is the newer fact. Never for a computer deleted meanwhile: its row here would outlive it.
 */
async function markSignedOut(env: CloudDb, computer: Pick<ComputerRow, "instance_id" | "user_id" | "signed_out_at">, now: number): Promise<void> {
  await env.DB.prepare(`
    insert into cloud_computer_sign_ins (instance_id, user_id, signed_out_at, created_at, updated_at)
    select instance_id, user_id, ?3, ?3, ?3 from cloud_computers where instance_id = ?1 and user_id = ?2 and deleted_at is null
    on conflict (instance_id) do update set signed_out_at = excluded.signed_out_at where cloud_computer_sign_ins.updated_at <= excluded.signed_out_at
  `).bind(computer.instance_id, computer.user_id, now).run();
  computer.signed_out_at = now;
}

/**
 * What an awake computer said of its sign-in. `no_answer`: its brain is down,
 * still starting, or can't read its saved sign-in now. `not_asked`: it doesn't
 * run now, or the command failed. Neither says that the sign-in is lost.
 */
type SignInAnswer = "signed_in" | "signed_out" | "no_answer" | "not_asked";

type SignInProvider = Pick<CloudProvider, "exec" | "getInstance">;

/**
 * Asks a computer whether it is signed in. The command wakes one at rest, and
 * its row can say `running` for a while after it went to sleep: so only one
 * that the provider says runs now.
 */
async function askSignIn(provider: Partial<SignInProvider>, computer: ComputerRow): Promise<SignInAnswer> {
  if (!provider.exec || !provider.getInstance) return "no_answer";
  let state: ReturnType<typeof readSignInAnswer>;
  try {
    if ((await provider.getInstance(computer.instance_id)).status !== "running") return "not_asked";
    state = readSignInAnswer((await provider.exec(computer.instance_id, SIGN_IN_STATUS_COMMAND, EXEC_MS)).stdout, computer.user_id);
  } catch (error) {
    logCloud("cloud.sign_in_check_failed", { instanceId: computer.instance_id, code: error instanceof CloudProviderError ? error.code : "unknown" });
    return "not_asked";
  }
  const answer = state ?? "no_answer";
  logCloud("cloud.sign_in_checked", { instanceId: computer.instance_id, answer });
  return answer;
}

/**
 * Whether a computer lost its sign-in: as it was found already
 * (`foundSignedOut`), else asked now, and then recorded for its person to see.
 * `signed_out` also when that can't be written.
 */
export async function recordIfSignedOut(
  env: CloudEnv,
  provider: Partial<SignInProvider>,
  computer: ComputerRow,
  now: number,
): Promise<"signed_out" | "not_asked" | "no"> {
  if (foundSignedOut(computer)) return "signed_out";
  const answer = await askSignIn(provider, computer);
  if (answer !== "signed_out") return answer === "not_asked" ? "not_asked" : "no";
  await markSignedOut(env, computer, now).catch((error: unknown) => {
    reportCloudFailure("cloud.signed_out_write_failed", { instanceId: computer.instance_id, message: error instanceof Error ? error.message : "unknown" });
  });
  return "signed_out";
}

/** The sign-in a join or its computer names by id. */
export async function readComputerSignIn(env: CloudDb, signInId: string): Promise<ComputerSignInRow | null> {
  return await env.DB.prepare(`
    select s.* from cloud_computer_sign_ins s
    join cloud_computers c on c.instance_id = s.instance_id and c.user_id = s.user_id and c.deleted_at is null
    where s.sign_in_id = ?
  `).bind(signInId).first<ComputerSignInRow>();
}

/** The computers a sign-in is open for, or was just done for: their first check-in can still be on its way. */
export async function computersSigningIn(env: CloudDb, now: number): Promise<string[]> {
  const rows = (await env.DB.prepare(`
    select instance_id from cloud_computer_sign_ins
    where (state in ('joining', 'needs_approval') and join_expires_at > ?) or (state = 'done' and updated_at > ?)
  `).bind(now, now - JUST_SIGNED_IN_MS).all<{ instance_id: string }>()).results ?? [];
  return rows.map((row) => row.instance_id);
}

/**
 * One step of "Sign in again" on an awake computer: the caller asks again
 * until `done`. Asking twice hands one code (the write below claims it).
 * Null: the computer didn't take its code.
 */
export async function signInComputer(env: CloudEnv, provider: SignInProvider, computer: ComputerRow, now: number): Promise<CloudComputerSignInAnswer | null> {
  const row = await env.DB.prepare("select * from cloud_computer_sign_ins where instance_id = ?").bind(computer.instance_id)
    .first<Omit<ComputerSignInRow, "state"> & { state: ComputerSignInRow["state"] | null }>();
  if (row?.state === "done" && row.signed_out_at == null && now - row.updated_at < JUST_DONE_MS) return { state: "done" };
  if (row?.join_expires_at != null && row.join_expires_at > now) {
    if (row.state === "needs_approval" && row.approval_url && now - row.updated_at < APPROVAL_SILENT_MS) return { state: "needs_approval", approvalUrl: row.approval_url };
    if (row.state === "joining" && now - row.updated_at < SILENT_MS) return { state: "signing_in" };
  }
  const answer = await askSignIn(provider, computer);
  if (answer === "no_answer" || answer === "not_asked") return { state: "waking" };
  // Both writes hold only on the row as read above: a join that went on while the computer was asked keeps its code.
  if (answer === "signed_in") {
    if (!row) return { state: "done" };
    const done = await env.DB.prepare("update cloud_computer_sign_ins set state = 'done', signed_out_at = null, join_hash = null, updated_at = ? where instance_id = ? and updated_at = ?")
      .bind(now, computer.instance_id, row.updated_at).run();
    return { state: done.meta.changes === 1 ? "done" : "signing_in" };
  }
  await markSignedOut(env, computer, now);
  const signInId = crypto.randomUUID();
  const code = randomBase64Url(32);
  const claimed = await env.DB.prepare(`
    update cloud_computer_sign_ins set sign_in_id = ?, state = 'joining', join_hash = ?, join_expires_at = ?, join_used_at = null, join_rejoins = 0,
      join_user_code = null, approval_url = null, created_at = ?, updated_at = ?
    where instance_id = ? and user_id = ? and sign_in_id is ? and coalesce(state, '') = ? and updated_at = ?
  `).bind(signInId, await sha256Hex(code), now + CLOUD_LAUNCH_JOIN_TTL_MS, now, now, computer.instance_id, computer.user_id, row?.sign_in_id ?? null, row?.state ?? "", row?.updated_at ?? now).run();
  if (claimed.meta.changes !== 1) return { state: "signing_in" };
  let handed = false;
  try {
    // The code goes to this one command and nowhere else: never logged, never kept.
    handed = /\bhanded\b/.test((await provider.exec(computer.instance_id, handCopyJoinCommand(signInId, code, computer.user_id), EXEC_MS)).stdout);
  } catch (error) {
    logCloud("cloud.sign_in_hand_failed", { instanceId: computer.instance_id, code: error instanceof CloudProviderError ? error.code : "unknown" });
  }
  if (!handed) {
    await env.DB.prepare("update cloud_computer_sign_ins set state = null, join_hash = null where sign_in_id = ? and join_used_at is null").bind(signInId).run();
    return null;
  }
  logCloud("cloud.sign_in_handed", { instanceId: computer.instance_id });
  return { state: "signing_in" };
}

/**
 * What the computer reads once it is signed in, under its sign-in's id: a
 * launch of a computer with nothing to set up, already done, so it starts
 * nothing. Only the computer knows the id, and it reads with the account's
 * token, so the read itself is the proof that it signed in. Null when the id
 * names none of the account's.
 */
export async function finishComputerSignIn(env: CloudEnv, userId: string, signInId: string, now: number): Promise<CloudLaunchRecord | null> {
  const row = await readComputerSignIn(env, signInId);
  if (row?.user_id !== userId) return null;
  await env.DB.prepare(`
    update cloud_computer_sign_ins set state = 'done', signed_out_at = null, join_hash = null, approval_url = null, updated_at = ?
    where sign_in_id = ? and state in ('joining', 'needs_approval')
  `).bind(now, signInId).run();
  logCloud("cloud.computer_signed_in_again", { instanceId: row.instance_id });
  return {
    launchId: signInId,
    state: "done",
    kind: "machine",
    sizeId: null,
    projectOrigin: null,
    laneId: null,
    laneName: null,
    instanceId: row.instance_id,
    request: null,
    approval: null,
    stages: [],
    sessionId: null,
    error: null,
    signIn: null,
    createdAt: row.created_at,
    updatedAt: now,
    expiresAt: row.join_expires_at ?? now,
  };
}
