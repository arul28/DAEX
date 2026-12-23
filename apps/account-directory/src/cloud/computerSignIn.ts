import { randomBase64Url } from "../githubApp/seal";
import { sha256Hex } from "../sinkUtils";
import { handCopyJoinCommand, isSignedOutAnswer, SIGN_IN_STATUS_COMMAND } from "./computerCommands";
import { CLOUD_LAUNCH_JOIN_TTL_MS, type CloudComputerSignInAnswer, type CloudLaunchRecord } from "./contract";
import { CloudProviderError, type CloudProvider } from "./provider";
import { logCloud, reportCloudFailure, type CloudDb, type CloudEnv, type ComputerRow } from "./store";

/**
 * A cloud computer that runs, but lost its DAEX sign-in.
 *
 * Nothing it sends is accepted then: no check-in, no boot report. So it read
 * as offline, and its update as one that didn't start. The server can still
 * run a command on it. It asks it by itself (`recordIfSignedOut`) only where a
 * missing report is about to cost it something: before an update is rolled
 * back (`updates.ts`), and before it is put to sleep (`cron.ts`).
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

async function markSignedOut(env: CloudDb, computer: Pick<ComputerRow, "instance_id" | "user_id" | "signed_out_at">, now: number): Promise<void> {
  await env.DB.prepare(`
    insert into cloud_computer_sign_ins (instance_id, user_id, signed_out_at, created_at, updated_at) values (?1, ?2, ?3, ?3, ?3)
    on conflict (instance_id) do update set signed_out_at = excluded.signed_out_at
  `).bind(computer.instance_id, computer.user_id, now).run();
  computer.signed_out_at = now;
}

/**
 * Asks an awake computer whether it is signed in: when it was found signed
 * out, or what it said instead. Only a running brain answers, so `no_answer`
 * says nothing about the sign-in: the brain is down or still starting. The
 * command wakes a computer at rest, so never ask one.
 */
async function askSignIn(
  provider: Partial<Pick<CloudProvider, "exec">>,
  computer: ComputerRow,
  now: number,
): Promise<"signed_in" | "no_answer" | { signedOutAt: number }> {
  if (!provider.exec) return "no_answer";
  const askedAt = Date.now();
  let signedOut: boolean | null = null;
  try {
    signedOut = isSignedOutAnswer((await provider.exec(computer.instance_id, SIGN_IN_STATUS_COMMAND, EXEC_MS)).stdout);
  } catch (error) {
    logCloud("cloud.sign_in_check_failed", { instanceId: computer.instance_id, code: error instanceof CloudProviderError ? error.code : "unknown" });
  }
  if (signedOut == null) return "no_answer";
  if (!signedOut) return "signed_in";
  logCloud("cloud.computer_signed_out", { instanceId: computer.instance_id });
  // The answer can take a while: a check-in from before it must not read as one after it.
  return { signedOutAt: now + (Date.now() - askedAt) };
}

/**
 * Asks an awake computer whether it is signed in, and records a lost sign-in
 * for its person to see. True when its brain runs and says it is signed out,
 * also when that can't be written; false when it can't be asked.
 */
export async function recordIfSignedOut(
  env: CloudEnv,
  provider: Partial<Pick<CloudProvider, "exec">>,
  computer: ComputerRow,
  now: number,
): Promise<boolean> {
  const answer = await askSignIn(provider, computer, now);
  if (typeof answer === "string") return false;
  await markSignedOut(env, computer, answer.signedOutAt).catch((error: unknown) => {
    reportCloudFailure("cloud.signed_out_write_failed", { instanceId: computer.instance_id, message: error instanceof Error ? error.message : "unknown" });
  });
  return true;
}

/** The sign-in a join or its computer names by id. */
export async function readComputerSignIn(env: CloudDb, signInId: string): Promise<ComputerSignInRow | null> {
  return await env.DB.prepare(`
    select s.* from cloud_computer_sign_ins s
    join cloud_computers c on c.instance_id = s.instance_id and c.user_id = s.user_id and c.deleted_at is null
    where s.sign_in_id = ?
  `).bind(signInId).first<ComputerSignInRow>();
}

/** The computers a sign-in is open for, or was done for after `doneSince`: their first check-in can still be on its way. */
export async function computersSigningIn(env: CloudDb, now: number, doneSince: number): Promise<string[]> {
  const rows = (await env.DB.prepare(`
    select instance_id from cloud_computer_sign_ins
    where (state in ('joining', 'needs_approval') and join_expires_at > ?) or (state = 'done' and updated_at > ?)
  `).bind(now, doneSince).all<{ instance_id: string }>()).results ?? [];
  return rows.map((row) => row.instance_id);
}

/**
 * One step of "Sign in again" on an awake computer: the caller asks again
 * until `done`. Asking twice hands one code (the write below claims it).
 * Null: the computer didn't take its code.
 */
export async function signInComputer(env: CloudEnv, provider: Pick<CloudProvider, "exec">, computer: ComputerRow, now: number): Promise<CloudComputerSignInAnswer | null> {
  const row = await env.DB.prepare("select * from cloud_computer_sign_ins where instance_id = ?").bind(computer.instance_id)
    .first<Omit<ComputerSignInRow, "state"> & { state: ComputerSignInRow["state"] | null }>();
  if (row?.state === "done" && row.signed_out_at == null && now - row.updated_at < JUST_DONE_MS) return { state: "done" };
  if (row?.join_expires_at != null && row.join_expires_at > now) {
    if (row.state === "needs_approval" && row.approval_url && now - row.updated_at < APPROVAL_SILENT_MS) return { state: "needs_approval", approvalUrl: row.approval_url };
    if (row.state === "joining" && now - row.updated_at < SILENT_MS) return { state: "signing_in" };
  }
  const answer = await askSignIn(provider, computer, now);
  if (answer === "no_answer") return { state: "waking" };
  if (answer === "signed_in") {
    await env.DB.prepare("update cloud_computer_sign_ins set state = 'done', signed_out_at = null, join_hash = null, updated_at = ? where instance_id = ?")
      .bind(now, computer.instance_id).run();
    return { state: "done" };
  }
  await markSignedOut(env, computer, answer.signedOutAt);
  const signInId = crypto.randomUUID();
  const code = randomBase64Url(32);
  const claimed = await env.DB.prepare(`
    update cloud_computer_sign_ins set sign_in_id = ?, state = 'joining', join_hash = ?, join_expires_at = ?, join_used_at = null, join_rejoins = 0,
      join_user_code = null, approval_url = null, created_at = ?, updated_at = ?
    where instance_id = ? and user_id = ? and sign_in_id is ? and coalesce(state, '') = ?
  `).bind(signInId, await sha256Hex(code), now + CLOUD_LAUNCH_JOIN_TTL_MS, now, now, computer.instance_id, computer.user_id, row?.sign_in_id ?? null, row?.state ?? "").run();
  if (claimed.meta.changes !== 1) return { state: "signing_in" };
  let handed = false;
  try {
    // The code goes to this one command and nowhere else: never logged, never kept.
    handed = /\bhanded\b/.test((await provider.exec(computer.instance_id, handCopyJoinCommand(signInId, code), EXEC_MS)).stdout);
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
