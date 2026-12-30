import { checkMissingObject, storageAccessFailed } from "../operationalFailures";
import {
  CLOUD_BACKUP_ACCOUNT_FULL_SENTENCE,
  CLOUD_BACKUP_FAILURE_PHASES,
  CLOUD_BACKUP_MAX_ACCOUNT_BYTES,
  CLOUD_BACKUP_MAX_BYTES,
  CLOUD_BACKUP_MAX_PART_BYTES,
  CLOUD_BACKUP_MAX_REPORT_LANES,
  CLOUD_BACKUP_NOT_SAVED_SENTENCE,
  CLOUD_BACKUP_TOO_LARGE_SENTENCE,
  CLOUD_DELETED_LANE_KEEP_MS,
  CLOUD_PATHS,
  CLOUD_RESTORE_RESULTS,
  IGNORED_FILES_ID_PREFIX,
  type CloudBackupKind,
  type CloudBackupLaneReport,
  type CloudBackupLaneState,
  type CloudBackupProblem,
  type CloudBackupReportAnswer,
  type CloudLaneBackup,
  type CloudLaneBackupFacts,
  type CloudLaneMovedRequest,
} from "./contract";
import { captureCloudWork, workPlatform, type BackupSaveFailure } from "./analytics";
import { runWithConcurrency } from "./concurrency";
import { dropOldestDeletedLane, deleteLaneWithoutComputerStatements, keepDeletedLaneStatements, type DeletedLaneFrom } from "./deletedLanes";
import { laneRunnerArchiveStatement } from "./laneRunnerStatements";
import { laneArchiveStatement } from "./lanesWithoutComputer";
import { ROW_ID, UNREADABLE_REQUEST_MESSAGE, fail, json, readJson } from "./http";
import { projectKeysOf } from "./repositoryAddresses";
import { openBytes, openJson, sealBytes, sealJson, userKeys, type UserKeys } from "./seal";
import { callingComputer, segmentsAfter } from "./sessionCopies";
import { sweep, sweepStatement, type SweepTarget } from "./storageSweeps";
import { logCloud, reportCloudFailure, type CloudDb, type CloudEnv, type ComputerRow } from "./store";
import { accountRepoScopeKey } from "../../../desktop/src/shared/accountSettingsScope";
import { sha256Hex } from "../../../worker-common/src/crypto";
import { readBoundedBytes } from "../sinkUtils";

/**
 * Lane backups at rest (contract: "Lane backups at rest"). Before a cloud
 * computer rests, it saves each lane's unpushed work here:
 * a git bundle (commits no `origin` branch has, plus a snapshot commit of the
 * uncommitted work) and a patch of the same work. Nothing is pushed and the
 * snapshot is on no branch.
 *
 * - **Who writes:** only a computer of the account, under its own machine key
 *   (the row in `cloud_computers` names it). A person's app never writes.
 * - **Who reads:** only the account. The bundle goes only to a native caller
 *   (a cloud computer or the desktop); a browser gets the manifest and the
 *   patch. Another account gets 404.
 * - **Sealed** with the account's key (`seal.ts`), each part with additional
 *   data that names the user, machine key, lane, upload, kind and part. The
 *   server can open it (encryption at rest, not end-to-end).
 * - **One per lane and machine key.** An upload goes to its own prefix and
 *   replaces the row only at its commit, so the old backup stays whole until
 *   the new one is.
 * - **Caps:** `CLOUD_BACKUP_MAX_BYTES` per lane and
 *   `CLOUD_BACKUP_MAX_ACCOUNT_BYTES` per account, checked at the start (the
 *   declared sizes), at each part and at the commit (the sizes in R2).
 *
 * The report (`POST /cloud/backups/report`) says, after each save, whether
 * every lane of the computer is clean or saved. A cleanup deletes a resting
 * computer with no wake only when it rested right after such a report
 * (`backup_rest_at`, set by its own idle sleep or the 0-hours stop; any wake
 * clears it). Otherwise the computer is kept with
 * `CLOUD_BACKUP_NOT_SAVED_SENTENCE`.
 */

/** The seal's own bytes on each part: the IV and the tag. */
const SEAL_OVERHEAD = 28;
/** An upload not committed by then is dropped (the next upload, or the minute cron's sweep). */
const UPLOAD_STALE_MS = 30 * 60_000;
const UPLOAD_ID = /^[0-9a-f]{32}$/;
const FINGERPRINT = /^[0-9a-f]{64}$/;
const SHA = /^[0-9a-f]{40,64}$/;
const KINDS: ReadonlySet<string> = new Set(["bundle", "patch"]);
/** Most problems kept on the row. */
export const BACKUP_MAX_PROBLEMS = 20;
/** Additional histories beyond this limit remain protected. */
const MAX_CLI_CONFIRMATIONS_PER_SAVE = 500;
/** The account's backups in one list. */
const LIST_LIMIT = 200;

type BackupRow = {
  user_id: string;
  machine_key: string;
  lane_id: string;
  instance_id: string | null;
  upload_id: string | null;
  r2_prefix: string | null;
  fingerprint: string | null;
  facts_sealed: string | null;
  bundle_bytes: number;
  patch_bytes: number;
  bundle_parts: number;
  patch_parts: number;
  saved_at: number | null;
  pending_upload_id: string | null;
  pending_bytes: number | null;
  pending_bundle_bytes: number | null;
  pending_patch_bytes: number | null;
  pending_fingerprint: string | null;
  pending_facts_sealed: string | null;
  pending_at: number | null;
  restored_at: number | null;
  restored_by_machine_key: string | null;
  /** The person deleted this lane: the copy is kept for the undo only (`deletedLanes.ts`). */
  deleted_lane_id: string | null;
  updated_at: number;
};

const notFound = () => fail("not_found", "DAEX Cloud has no saved work for that lane.", 404);
const unavailable = () => {
  storageAccessFailed("backup", "unavailable");
  return fail("unavailable", "Saved lane work isn't available right now. Try again soon.", 503);
};
const tooLarge = () => fail("backup_too_large", CLOUD_BACKUP_TOO_LARGE_SENTENCE, 413);
const accountFull = () => fail("backup_account_full", CLOUD_BACKUP_ACCOUNT_FULL_SENTENCE, 413);
const noComputer = () => fail("not_found", "DAEX Cloud has no such computer.", 404);
const uploadGone = () => fail("backup_upload_gone", "This upload of the lane's work ended. Start it again.", 409);

const uploadPrefix = (userId: string, machineKey: string, laneId: string, uploadId: string): string => `backups/${userId}/${machineKey}/${laneId}/${uploadId}/`;
const partKey = (prefix: string, kind: CloudBackupKind, part: number): string => `${prefix}${kind}/${String(part).padStart(5, "0")}`;
/** Binds a part to its owner, place and upload: a part moved anywhere else does not open. */
export const backupPartAad = (userId: string, machineKey: string, laneId: string, uploadId: string, kind: CloudBackupKind, part: number): string =>
  `ade.cloud.backup.part.v1\0${userId}\0${machineKey}\0${laneId}\0${uploadId}\0${kind}\0${part}`;
const factsAad = (userId: string, machineKey: string, laneId: string): string => `ade.cloud.backup.facts.v1\0${userId}\0${machineKey}\0${laneId}`;

function bucketOf(env: Pick<CloudEnv, "CLOUD_CHATS">): R2Bucket | null {
  return env.CLOUD_CHATS ?? null;
}

async function readRow(env: CloudDb, userId: string, machineKey: string, laneId: string): Promise<BackupRow | null> {
  return await env.DB.prepare("select * from cloud_lane_backups where user_id = ? and machine_key = ? and lane_id = ?")
    .bind(userId, machineKey, laneId).first<BackupRow>();
}

/** A copy that is for a deleted lane's undo is not there for anyone who asks for the lane's work. */
async function readLiveRow(env: CloudDb, userId: string, machineKey: string, laneId: string): Promise<BackupRow | null> {
  const row = await readRow(env, userId, machineKey, laneId);
  return row?.deleted_lane_id == null ? row : null;
}

/**
 * Whether `bytes` more fit in the account, except this lane's own. The copies of deleted lanes don't count: they make
 * room, but only once the new upload is whole (`makeRoom`). One that is too large or stops part way takes no undo.
 */
async function fitsAccount(env: CloudEnv, userId: string, bytes: number, except: { machineKey: string; laneId: string }): Promise<boolean> {
  const row = await env.DB.prepare(`
    select coalesce(sum(case when deleted_lane_id is null then bundle_bytes + patch_bytes else 0 end), 0) + coalesce(sum(case when pending_upload_id is not null then pending_bytes else 0 end), 0) as total
    from cloud_lane_backups where user_id = ? and not (machine_key = ? and lane_id = ?)
  `).bind(userId, except.machineKey, except.laneId).first<{ total: number }>();
  return (row?.total ?? 0) + bytes <= CLOUD_BACKUP_MAX_ACCOUNT_BYTES;
}

/** After a commit: over the account's limit, the lane deleted first loses its copies first. A failure leaves it to the next commit. */
async function makeRoom(env: CloudEnv, userId: string, now: number): Promise<void> {
  try {
    for (;;) {
      const row = await env.DB.prepare("select coalesce(sum(bundle_bytes + patch_bytes), 0) as total from cloud_lane_backups where user_id = ?").bind(userId).first<{ total: number }>();
      if ((row?.total ?? 0) <= CLOUD_BACKUP_MAX_ACCOUNT_BYTES || !await dropOldestDeletedLane(env, userId, now)) return;
    }
  } catch (error) {
    reportCloudFailure("cloud.backup_make_room_failed", { userId, message: error instanceof Error ? error.message : "unknown" });
  }
}

function clip(value: unknown, max: number): string | null {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, max) : null;
}

function count(value: unknown, max: number): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= max ? value : null;
}

/** The facts the computer sent, checked; null when any required one is unreadable. */
export function readBackupFacts(value: unknown): CloudLaneBackupFacts | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const headSha = typeof record.headSha === "string" && SHA.test(record.headSha) ? record.headSha : null;
  const baseSha = typeof record.baseSha === "string" && SHA.test(record.baseSha) ? record.baseSha : null;
  const snapshotSha = record.snapshotSha == null ? null : typeof record.snapshotSha === "string" && SHA.test(record.snapshotSha) ? record.snapshotSha : undefined;
  const commits = count(record.commits, 10_000_000);
  const files = count(record.files, 10_000_000);
  if (!headSha || !baseSha || snapshotSha === undefined || commits == null || files == null) return null;
  const of = record.ignoredOf && typeof record.ignoredOf === "object" ? record.ignoredOf as Record<string, unknown> : null;
  return {
    // As it is: a name can end in a no-break space, and without it names another branch.
    branchRef: typeof record.branchRef === "string" && record.branchRef ? record.branchRef.slice(0, 300) : null,
    laneName: clip(record.laneName, 200),
    projectKey: clip(record.projectKey, 300),
    headSha,
    snapshotSha,
    baseSha,
    commits,
    files,
    ...(typeof of?.laneId === "string" && ROW_ID.test(of.laneId)
      ? { ignoredOf: { laneId: of.laneId, laneName: clip(of.laneName, 200), branchRef: typeof of.branchRef === "string" && of.branchRef ? of.branchRef.slice(0, 300) : null } } : {}),
  };
}

async function manifestOf(keys: UserKeys | null, row: BackupRow): Promise<CloudLaneBackup | null> {
  if (!row.upload_id || !row.fingerprint || row.saved_at == null) return null;
  const opened = keys ? await openJson(keys, factsAad(row.user_id, row.machine_key, row.lane_id), row.facts_sealed) : undefined;
  const facts = readBackupFacts(opened);
  if (!facts) return null;
  return {
    ...facts,
    machineKey: row.machine_key,
    laneId: row.lane_id,
    instanceId: row.instance_id,
    fingerprint: row.fingerprint,
    bundleBytes: row.bundle_bytes,
    patchBytes: row.patch_bytes,
    bundleParts: row.bundle_parts,
    patchParts: row.patch_parts,
    savedAt: row.saved_at,
    restoredAt: row.restored_at,
    restoredByMachineKey: row.restored_by_machine_key,
  };
}

type BackupKey = Pick<BackupRow, "user_id" | "machine_key" | "lane_id">;
type BackupUploads = BackupKey & Pick<BackupRow, "upload_id" | "pending_upload_id">;

/** One upload's objects, as a record to sweep. */
const uploadObjects = (row: BackupKey, uploadId: string): SweepTarget => ({ key: uploadPrefix(row.user_id, row.machine_key, row.lane_id, uploadId), exact: false });

/**
 * A write that lets go of uploads, and then their objects. The row's change
 * goes first, with a record of the objects in the same write
 * (`storageSweeps.ts`): a row never points at objects that are gone, and
 * objects a failed sweep left are finished by the minute tick. `where` is the
 * condition of `write`: when it no longer holds, nothing is recorded and
 * nothing goes. Null then, else what `write` returned.
 */
async function letGoOfUploads<Row = unknown>(
  env: CloudEnv,
  userId: string,
  targets: SweepTarget[],
  where: { sql: string; binds: unknown[] },
  write: D1PreparedStatement,
): Promise<{ rows: Row[] } | null> {
  const held = { sql: `exists (select 1 from cloud_lane_backups where ${where.sql})`, binds: where.binds };
  const results = await env.DB.batch<Row>([...targets.map((target) => sweepStatement(env, userId, target, Date.now(), held)), write]);
  const written = results[results.length - 1];
  if ((written?.meta?.changes ?? 0) !== 1) return null;
  await sweep(env, targets).catch((error: unknown) => {
    logCloud("cloud.backup_objects_left", { userId, message: error instanceof Error ? error.message : "unknown" });
  });
  return { rows: written?.results ?? [] };
}

/** The caller is a computer of this account with this machine key: only it writes under the key. */
async function writingComputer(env: CloudEnv, request: Request, userId: string, machineKey: string, bodyInstanceId: unknown): Promise<ComputerRow | null> {
  const computer = await callingComputer(env, request, userId, bodyInstanceId);
  if (!computer || computer.deleted_at != null) return null;
  return computer.machine_key === machineKey ? computer : null;
}

/** A browser page sends `Origin`; a computer and the desktop's main process do not. */
const fromBrowser = (request: Request): boolean => request.headers.get("origin") != null;

async function handleStart(request: Request, env: CloudEnv, userId: string, machineKey: string, laneId: string, now: number): Promise<Response> {
  const body = await readJson(request);
  if (!body) return fail("bad_request", UNREADABLE_REQUEST_MESSAGE, 400);
  const computer = await writingComputer(env, request, userId, machineKey, body.instanceId);
  if (!computer) return noComputer();
  const fingerprint = typeof body.fingerprint === "string" && FINGERPRINT.test(body.fingerprint) ? body.fingerprint : null;
  const bundleBytes = count(body.bundleBytes, Number.MAX_SAFE_INTEGER);
  const patchBytes = count(body.patchBytes, Number.MAX_SAFE_INTEGER);
  const facts = readBackupFacts(body.facts);
  if (!fingerprint || bundleBytes == null || patchBytes == null || bundleBytes === 0 || !facts) return fail("bad_request", UNREADABLE_REQUEST_MESSAGE, 400);
  const total = bundleBytes + patchBytes;
  if (total > CLOUD_BACKUP_MAX_BYTES) {
    logCloud("cloud.backup_too_large", { userId, instanceId: computer.instance_id, bytes: total });
    return tooLarge();
  }
  const bucket = bucketOf(env);
  if (!bucket) return unavailable();
  const [fits, keys, before] = await Promise.all([
    fitsAccount(env, userId, total, { machineKey, laneId }),
    userKeys(env, userId, now),
    readRow(env, userId, machineKey, laneId),
  ]);
  if (!fits) {
    logCloud("cloud.backup_account_full", { userId, limitBytes: CLOUD_BACKUP_MAX_ACCOUNT_BYTES });
    return accountFull();
  }
  if (!keys) return unavailable();
  // An upload this lane left unfinished goes first: it holds bytes nobody reads.
  if (before) await dropPendingUpload(env, before, null);
  const uploadId = [...crypto.getRandomValues(new Uint8Array(16))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  const sealedFacts = await sealJson(keys, factsAad(userId, machineKey, laneId), facts);
  // Never over another upload that started meanwhile (a copied computer keeps its machine key): nothing would delete that one's parts.
  const begun = await env.DB.prepare(`
    insert into cloud_lane_backups (user_id, machine_key, lane_id, instance_id, pending_upload_id, pending_bytes, pending_bundle_bytes, pending_patch_bytes, pending_fingerprint, pending_facts_sealed, pending_at, updated_at)
    values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    on conflict (user_id, machine_key, lane_id) do update set
      pending_upload_id = excluded.pending_upload_id, pending_bytes = excluded.pending_bytes,
      pending_bundle_bytes = excluded.pending_bundle_bytes, pending_patch_bytes = excluded.pending_patch_bytes,
      pending_fingerprint = excluded.pending_fingerprint, pending_facts_sealed = excluded.pending_facts_sealed,
      pending_at = excluded.pending_at, updated_at = excluded.updated_at
    where cloud_lane_backups.pending_upload_id is null
  `).bind(userId, machineKey, laneId, computer.instance_id, uploadId, total, bundleBytes, patchBytes, fingerprint, sealedFacts, now, now).run();
  if ((begun.meta?.changes ?? 0) !== 1) return uploadGone();
  return json({ uploadId, partBytes: CLOUD_BACKUP_MAX_PART_BYTES });
}

async function handlePutPart(request: Request, env: CloudEnv, userId: string, machineKey: string, laneId: string, uploadId: string, kind: CloudBackupKind, part: number, now: number): Promise<Response> {
  const declared = Number(request.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > CLOUD_BACKUP_MAX_PART_BYTES) return tooLarge();
  const [computer, row, keys] = await Promise.all([
    writingComputer(env, request, userId, machineKey, null),
    readRow(env, userId, machineKey, laneId),
    userKeys(env, userId, now),
  ]);
  if (!computer) return noComputer();
  if (!row || row.pending_upload_id !== uploadId || row.pending_at == null || now - row.pending_at > UPLOAD_STALE_MS) {
    return uploadGone();
  }
  const read = await readBoundedBytes(request, CLOUD_BACKUP_MAX_PART_BYTES);
  if (!read.ok) return tooLarge();
  const plain = read.bytes;
  if (plain.byteLength === 0) return fail("bad_request", "That part is empty.", 400);
  // Each part fits inside the size the upload declared for its kind: a computer can't store more than it said.
  const declaredKind = (kind === "bundle" ? row.pending_bundle_bytes : row.pending_patch_bytes) ?? 0;
  if (plain.byteLength > Math.min(CLOUD_BACKUP_MAX_PART_BYTES, declaredKind - (part - 1) * CLOUD_BACKUP_MAX_PART_BYTES)) return tooLarge();
  const bucket = bucketOf(env);
  if (!keys || !bucket) return unavailable();
  const key = partKey(uploadPrefix(userId, machineKey, laneId, uploadId), kind, part);
  await bucket.put(key, await sealBytes(keys.aes, backupPartAad(userId, machineKey, laneId, uploadId, kind, part), plain));
  // The upload was dropped while this part was on its way: its objects were deleted without this one.
  const after = await readRow(env, userId, machineKey, laneId);
  if (after?.pending_upload_id !== uploadId && after?.upload_id !== uploadId) {
    const target = { key, exact: true };
    await sweepStatement(env, userId, target, Date.now()).run();
    await sweep(env, [target]).catch((error: unknown) => {
      logCloud("cloud.backup_objects_left", { userId, message: error instanceof Error ? error.message : "unknown" });
    });
    return uploadGone();
  }
  return json({ ok: true, bytes: plain.byteLength });
}

/** The sizes in R2 of parts 1..n of one kind; null when one is missing. */
async function storedBytes(bucket: R2Bucket, prefix: string, kind: CloudBackupKind, parts: number): Promise<number | null> {
  if (parts <= 0) return 0;
  const partNums = Array.from({ length: parts }, (_, i) => i + 1);
  let total = 0;
  let missing = false;
  await runWithConcurrency(partNums, 6, async (part) => {
    const head = await bucket.head(partKey(prefix, kind, part));
    if (!head) {
      missing = true;
      return;
    }
    total += Math.max(0, head.size - SEAL_OVERHEAD);
  }, () => missing);
  return missing ? null : total;
}

async function handleCommit(request: Request, env: CloudEnv, userId: string, machineKey: string, laneId: string, uploadId: string, now: number): Promise<Response> {
  const body = await readJson(request);
  if (!body) return fail("bad_request", UNREADABLE_REQUEST_MESSAGE, 400);
  const [computer, row] = await Promise.all([
    writingComputer(env, request, userId, machineKey, body.instanceId),
    readRow(env, userId, machineKey, laneId),
  ]);
  if (!computer) return noComputer();
  const maxParts = Math.ceil(CLOUD_BACKUP_MAX_BYTES / CLOUD_BACKUP_MAX_PART_BYTES) + 1;
  const bundleParts = count(body.bundleParts, maxParts);
  const patchParts = count(body.patchParts, maxParts);
  if (!bundleParts || patchParts == null) return fail("bad_request", UNREADABLE_REQUEST_MESSAGE, 400);
  if (!row || row.pending_upload_id !== uploadId) return uploadGone();
  const bucket = bucketOf(env);
  if (!bucket) return unavailable();
  const prefix = uploadPrefix(userId, machineKey, laneId, uploadId);
  // The sizes in R2 are the truth, not the counts the computer sent.
  const [bundleBytes, patchBytes, listed] = await Promise.all([
    storedBytes(bucket, prefix, "bundle", bundleParts),
    storedBytes(bucket, prefix, "patch", patchParts),
    bucket.list({ prefix, limit: 1000 }),
  ]);
  // All of what the upload declared, not a part of it: a short backup could not be restored.
  if (bundleBytes == null || patchBytes == null || bundleBytes === 0
    || bundleBytes !== row.pending_bundle_bytes || patchBytes !== (row.pending_patch_bytes ?? 0)) {
    return fail("backup_incomplete", "Some parts of this lane's saved work are missing. Upload it again.", 409);
  }
  if (bundleBytes + patchBytes > CLOUD_BACKUP_MAX_BYTES) return tooLarge();
  if (!await fitsAccount(env, userId, bundleBytes + patchBytes, { machineKey, laneId })) return accountFull();
  // Parts past the counts (a retry that sent fewer) are not part of the backup.
  const extra = listed.objects.map((object) => object.key).filter((key) => {
    const [kind, part] = key.slice(prefix.length).split("/");
    const n = Number(part);
    return !(kind === "bundle" && n >= 1 && n <= bundleParts) && !(kind === "patch" && n >= 1 && n <= patchParts);
  });
  if (extra.length) await bucket.delete(extra);
  // The backup it replaces goes only now that the new one is whole.
  const replacing = { sql: "user_id = ? and machine_key = ? and lane_id = ? and pending_upload_id = ? and upload_id is ?", binds: [userId, machineKey, laneId, uploadId, row.upload_id] };
  const committed = await letGoOfUploads<BackupRow>(env, userId, row.upload_id ? [uploadObjects(row, row.upload_id)] : [], replacing, env.DB.prepare(`
    update cloud_lane_backups set
      instance_id = ?, upload_id = pending_upload_id, r2_prefix = ?, fingerprint = pending_fingerprint, facts_sealed = pending_facts_sealed,
      bundle_bytes = ?, patch_bytes = ?, bundle_parts = ?, patch_parts = ?, saved_at = ?,
      restored_at = null, restored_by_machine_key = null, deleted_lane_id = null,
      pending_upload_id = null, pending_bytes = null, pending_bundle_bytes = null, pending_patch_bytes = null,
      pending_fingerprint = null, pending_facts_sealed = null, pending_at = null,
      updated_at = ?
    where ${replacing.sql}
    returning *
  `).bind(computer.instance_id, prefix, bundleBytes, patchBytes, bundleParts, patchParts, now, now, ...replacing.binds));
  const committedRow = committed?.rows[0];
  if (!committedRow) return uploadGone();
  const [replacedResult, keys] = await Promise.all([
    env.DB.prepare("select * from cloud_lane_backups where user_id = ? and lane_id = ? and machine_key <> ? and restored_by_machine_key = ?")
      .bind(userId, laneId, machineKey, machineKey).all<BackupRow>(),
    userKeys(env, userId, now),
  ]);
  const replaced = replacedResult.results ?? [];
  for (const old of replaced) await releaseOrDeleteRestored(env, userId, machineKey, old, keys, now);
  await makeRoom(env, userId, now);
  logCloud("cloud.backup_saved", { userId, instanceId: computer.instance_id, bytes: bundleBytes + patchBytes, bundleParts, patchParts });
  const manifest = await manifestOf(keys, committedRow);
  return manifest ? json(manifest) : unavailable();
}

async function handleReadPart(request: Request, env: CloudEnv, userId: string, machineKey: string, laneId: string, kind: CloudBackupKind, part: number, now: number): Promise<Response> {
  // The bundle is the exact restore, for a computer or the desktop; a browser downloads the patch.
  if (kind === "bundle" && fromBrowser(request)) return notFound();
  const [row, keys] = await Promise.all([
    readLiveRow(env, userId, machineKey, laneId),
    userKeys(env, userId, now),
  ]);
  const parts = kind === "bundle" ? row?.bundle_parts ?? 0 : row?.patch_parts ?? 0;
  if (!row || !row.upload_id || !row.r2_prefix || part > parts) return notFound();
  const bucket = bucketOf(env);
  if (!bucket || !keys) return unavailable();
  const object = await bucket.get(partKey(row.r2_prefix, kind, part));
  const opened = object ? await openBytes(keys.aes, backupPartAad(userId, machineKey, laneId, row.upload_id, kind, part), new Uint8Array(await object.arrayBuffer())) : null;
  if (!opened) {
    logCloud("cloud.backup_part_unreadable", { userId, partKind: kind, part });
    if (object) storageAccessFailed("backup", "unreadable");
    else await checkMissingObject("backup", async () => {
      const live = await readLiveRow(env, userId, machineKey, laneId);
      return live?.upload_id === row.upload_id && live.r2_prefix === row.r2_prefix;
    });
    return fail("backup_unreadable", "This lane's saved work can't be read right now.", 503);
  }
  return new Response(opened as Uint8Array<ArrayBuffer>, { status: 200, headers: { "content-type": "application/octet-stream", "cache-control": "no-store" } });
}

/**
 * One backup, only while it is still the one that was read: its row, then the
 * objects of its uploads. With `restoredBy`, another machine's backup that
 * this one applied: that machine may have committed a newer one since (which
 * clears the mark), and that one stays.
 */
async function deleteBackupAsRead(env: CloudEnv, row: BackupUploads, restoredBy: string | null = null, only: BackupWhere = ANY_BACKUP): Promise<boolean> {
  const where = {
    sql: `user_id = ? and machine_key = ? and lane_id = ? and upload_id is ? and pending_upload_id is ?${restoredBy ? " and restored_by_machine_key = ?" : ""} and ${only.sql}`,
    binds: [row.user_id, row.machine_key, row.lane_id, row.upload_id, row.pending_upload_id, ...(restoredBy ? [restoredBy] : []), ...only.binds],
  };
  const uploads = [row.upload_id, row.pending_upload_id].filter((id): id is string => Boolean(id));
  return await letGoOfUploads(env, row.user_id, uploads.map((id) => uploadObjects(row, id)), where,
    env.DB.prepare(`delete from cloud_lane_backups where ${where.sql}`).bind(...where.binds)) != null;
}

type BackupWhere = { sql: string; binds: unknown[] };
const ANY_BACKUP: BackupWhere = { sql: "1 = 1", binds: [] };

/**
 * One backup, whatever it holds now, while `only` is true of it. Twice at most: an upload that started or
 * committed since the read is read again. False when the backup is still there and still to go. One that `only`
 * no longer names (the lane it was kept for is back) is not this delete's any more, and stays.
 */
async function deleteBackup(env: CloudEnv, key: BackupKey, only: BackupWhere = ANY_BACKUP): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const row = await env.DB.prepare(`select * from cloud_lane_backups where user_id = ? and machine_key = ? and lane_id = ? and ${only.sql}`)
      .bind(key.user_id, key.machine_key, key.lane_id, ...only.binds).first<BackupRow>();
    if (!row || await deleteBackupAsRead(env, row, null, only)) return true;
  }
  logCloud("cloud.backup_delete_changed", { userId: key.user_id });
  return false;
}

/** The backup is still there, so the caller must not count it as deleted. The same delete again finishes it. */
const backupStays = (): Response => fail("backup_changed", "This lane's saved work changed during the delete. Try again.", 503);

/**
 * Takes an unfinished upload off its row and deletes its parts: true when this
 * call took it. A commit of it after this finds no pending upload and fails.
 * `olderThan`: only while it is that stale (the sweep).
 */
async function dropPendingUpload(env: CloudEnv, row: BackupUploads, olderThan: number | null): Promise<boolean> {
  if (!row.pending_upload_id) return false;
  const where = {
    sql: "user_id = ? and machine_key = ? and lane_id = ? and pending_upload_id = ? and (? is null or pending_at < ?)",
    binds: [row.user_id, row.machine_key, row.lane_id, row.pending_upload_id, olderThan, olderThan],
  };
  return await letGoOfUploads(env, row.user_id, [uploadObjects(row, row.pending_upload_id)], where, env.DB.prepare(`
    update cloud_lane_backups set pending_upload_id = null, pending_bytes = null, pending_bundle_bytes = null, pending_patch_bytes = null,
      pending_fingerprint = null, pending_facts_sealed = null, pending_at = null
    where ${where.sql}
  `).bind(...where.binds)) != null;
}

/**
 * From the computer: the lane's work has all been pushed. Its own backup
 * goes, and so does every backup of the lane it restored (that work is on
 * the remote with it).
 */
async function handleDelete(request: Request, env: CloudEnv, userId: string, machineKey: string, laneId: string, now: number): Promise<Response> {
  const body = await readJson(request);
  const computer = await writingComputer(env, request, userId, machineKey, body?.instanceId ?? null);
  if (!computer) return noComputer();
  const read = async () => (await env.DB.prepare(`
    select * from cloud_lane_backups
    where user_id = ? and lane_id = ? and (machine_key = ? or restored_by_machine_key = ?)
  `).bind(userId, laneId, machineKey, machineKey).all<BackupRow>()).results ?? [];
  const rows = await read();
  const keys = rows.some((row) => row.machine_key !== machineKey && row.lane_id.startsWith(IGNORED_FILES_ID_PREFIX)) ? await userKeys(env, userId, now) : null;
  // Its own backup goes whole; another machine's goes only while it is still the one this computer restored (and not a shared main-folder copy still needed by siblings).
  for (const row of rows) {
    if (row.machine_key === machineKey) await deleteBackup(env, row);
    else await releaseOrDeleteRestored(env, userId, machineKey, row, keys, now);
  }
  // One that stayed could later bring back edits the person undid.
  if (rows.length && (await read()).length) return backupStays();
  if (rows.length) logCloud("cloud.backup_deleted", { userId, instanceId: computer.instance_id, reason: "on_github", count: rows.length });
  return json({ deleted: rows.length });
}

/**
 * From the computer that applied another machine's backup of this lane to its
 * own lane. It names the backup by fingerprint: a newer backup committed
 * since is not the one it applied, so it is not marked (the computer's next
 * save would delete it as covered).
 */
async function handleRestored(request: Request, env: CloudEnv, userId: string, machineKey: string, laneId: string, now: number): Promise<Response> {
  const body = await readJson(request);
  if (!body) return fail("bad_request", UNREADABLE_REQUEST_MESSAGE, 400);
  const computer = await callingComputer(env, request, userId, body.instanceId);
  if (!computer?.machine_key || computer.deleted_at != null) return noComputer();
  const fingerprint = typeof body.fingerprint === "string" && FINGERPRINT.test(body.fingerprint) ? body.fingerprint : null;
  if (!fingerprint) return fail("bad_request", UNREADABLE_REQUEST_MESSAGE, 400);
  const done = await env.DB.prepare("update cloud_lane_backups set restored_at = ?, restored_by_machine_key = ?, updated_at = ? where user_id = ? and machine_key = ? and lane_id = ? and upload_id is not null and fingerprint = ?")
    .bind(now, computer.machine_key, now, userId, machineKey, laneId, fingerprint).run();
  if ((done.meta?.changes ?? 0) !== 1) return notFound();
  logCloud("cloud.backup_restored", { userId, instanceId: computer.instance_id });
  return json({ ok: true });
}

/** A copy that is no lane's own work: a branch no lane names, a stash, a staged version, the files git ignores. */
const NAMED_COPY = /^(?:branch|staged|ignored):/;

/**
 * From the person (any app of the account, the web too): one lane's saved
 * work goes for good. Only once no computer of the account holds that
 * machine key: while one does, the computer still has the work, and a
 * cleanup may count on this backup to delete it without a wake.
 */
async function handleForget(env: CloudEnv, userId: string, machineKey: string, laneId: string, now: number): Promise<Response> {
  const row = await readLiveRow(env, userId, machineKey, laneId);
  if (!row) return notFound();
  const live = await env.DB.prepare("select 1 as n from cloud_computers where user_id = ? and machine_key = ? and deleted_at is null and mac_delete_after_save_at is null limit 1")
    .bind(userId, machineKey).first<{ n: number }>();
  if (live) return fail("backup_computer_live", "This lane's computer still has its work. Delete the lane or its computer instead.", 409);
  const keys = await userKeys(env, userId, now);
  const rowFacts = await manifestOf(keys, row);
  // Direct forget on a shared main-folder (or uncertain non-lane) ignored copy must not bypass sibling ownership.
  if (laneId.startsWith(IGNORED_FILES_ID_PREFIX) && !rowFacts?.ignoredOf) {
    const index = await indexKey(env, userId, machineKey, now, { keys });
    const projects = await confirmedProjectKeys(env, userId, rowFacts?.projectKey);
    const guard = siblingGuardOf(index, "", projects, new Set(), new Set([laneId]));
    if (guard.blocked) return json({ deleted: 0 });
    const deleted = matchingDeletedSiblings(index, "", projects);
    if (deleted.length) {
      await transferLiveMainToDeletedSibling(env, userId, machineKey, laneId, deleted, guard.provenUnrelated, guard.excludedLiveBackups, now, "", row.upload_id);
      return json({ deleted: 0 });
    }
    if (!await deleteBackupAsRead(env, row, null, matchedCopiesWhere("", [{ machineKey, laneId }], guard.provenUnrelated, guard.excludedLiveBackups, null))) {
      const stillThere = await readLiveRow(env, userId, machineKey, laneId);
      if (!stillThere) return json({ deleted: 0 });
      if (stillThere.upload_id !== row.upload_id || stillThere.pending_upload_id) return backupStays();
      const after = await indexKey(env, userId, machineKey, now, { keys });
      const afterGuard = siblingGuardOf(after, "", projects, new Set(), new Set([laneId]));
      if (afterGuard.blocked) return json({ deleted: 0 });
      const afterDeleted = matchingDeletedSiblings(after, "", projects);
      if (afterDeleted.length) {
        await transferLiveMainToDeletedSibling(env, userId, machineKey, laneId, afterDeleted, afterGuard.provenUnrelated, afterGuard.excludedLiveBackups, now, "", row.upload_id);
        return json({ deleted: 0 });
      }
      return backupStays();
    }
    logCloud("cloud.backup_deleted", { userId, reason: "forgot", count: 1 });
    return json({ deleted: 1 });
  }
  // A named copy is independent. Only a lane's Git copy can also release linked files.
  const index = !rowFacts || NAMED_COPY.test(laneId) ? null : await indexKey(env, userId, machineKey, now, { keys });
  const retired = (copy: BackupRow) => ({
    sql: `deleted_lane_id is null and fingerprint is ? and ${RETIRED_KEY_SQL}`, binds: [copy.fingerprint, null, null],
  });
  if (!await deleteBackupAsRead(env, row, null, retired(row))) return backupStays();
  if (index && rowFacts) {
    index.backups = index.backups.filter((entry) => entry.row.lane_id !== laneId);
    const ids = await copyIdsOf(laneId);
    // An ignored copy must never supply its own proof of which project was deleted.
    const origins = [...index.keptLanes, ...index.deletedLanes].filter((lane) => lane.laneId === laneId)
      .map((lane) => lane.projectOrigin).filter((key): key is string => !!key);
    const projects = await confirmedProjectKeys(env, userId, rowFacts.projectKey, origins);
    const linked = index.backups.find(({ row: b }) => b.deleted_lane_id == null && b.lane_id === ids.ignored);
    const facts = linked?.facts;
    const conflict = !projects.size && (!!rowFacts.projectKey || origins.length > 0);
    const belongs = facts?.projectKey
      ? sameProject(facts.projectKey, projects) && (!facts.ignoredOf || facts.ignoredOf.laneId === laneId)
      : facts?.ignoredOf?.laneId === laneId && !conflict;
    if (linked && belongs && !linked.row.pending_upload_id) {
      const guard = retired(linked.row);
      if (await deleteBackupAsRead(env, linked.row, null, {
        sql: `${guard.sql} and not exists (select 1 from cloud_lane_backups b where b.user_id = cloud_lane_backups.user_id
          and b.machine_key = cloud_lane_backups.machine_key and b.lane_id = ?)`,
        binds: [...guard.binds, laneId],
      })) index.backups = index.backups.filter((entry) => entry !== linked);
    }
    // Any retained lane copy still participates in the last-sibling check. A replacement must block it too.
    const mainIds = await mainFolderIdSet(projects);
    const claimed = claimableExtras(index, laneId, projects, new Set([ids.staged]), mainIds, { includeBranches: false });
    const deleted = matchingDeletedSiblings(index, laneId, projects);
    for (const copy of claimed.copies) {
      const main = index.backups.find(({ row: b }) => b.lane_id === copy.laneId);
      if (!main || main.row.pending_upload_id || main.facts?.ignoredOf || !sameProject(main.facts?.projectKey, projects)) continue;
      if (deleted.length) {
        await transferLiveMainToDeletedSibling(env, userId, machineKey, copy.laneId, deleted, claimed.provenUnrelated, claimed.excludedLiveBackups, now, laneId, main.row.upload_id);
      } else {
        await deleteBackupAsRead(env, main.row, null, matchedCopiesWhere(laneId, [copy], claimed.provenUnrelated, claimed.excludedLiveBackups, null));
      }
    }
  }
  logCloud("cloud.backup_deleted", { userId, reason: "forgot", count: 1 });
  return json({ deleted: 1 });
}

/**
 * From the minute cron: uploads nobody committed in `UPLOAD_STALE_MS` (a
 * computer that went to sleep or away mid-upload) lose their parts; a row
 * with no committed backup goes with them. A few a tick.
 */
export async function sweepStaleBackupUploads(env: CloudEnv, now: number): Promise<number> {
  const rows = (await env.DB.prepare(`
    select user_id, machine_key, lane_id, upload_id, pending_upload_id from cloud_lane_backups
    where pending_upload_id is not null and pending_at < ? limit 25
  `).bind(now - UPLOAD_STALE_MS).all<BackupUploads>()).results ?? [];
  for (const row of rows) {
    // A commit that won the race keeps its parts.
    if (!(await dropPendingUpload(env, row, now - UPLOAD_STALE_MS))) continue;
    // A row that never had a committed backup goes with its upload.
    if (!row.upload_id) {
      await env.DB.prepare("delete from cloud_lane_backups where user_id = ? and machine_key = ? and lane_id = ? and upload_id is null and pending_upload_id is null").bind(row.user_id, row.machine_key, row.lane_id).run();
    }
  }
  if (rows.length) logCloud("cloud.backup_uploads_swept", { count: rows.length });
  return rows.length;
}

const LANE_STATES: ReadonlySet<CloudBackupLaneState> = new Set(["clean", "saved", "unchanged", "failed", "too_large"]);

/** The report's lanes, checked; null when unreadable. */
export function readBackupLanes(value: unknown): CloudBackupLaneReport[] | null {
  if (!Array.isArray(value) || value.length > CLOUD_BACKUP_MAX_REPORT_LANES) return null;
  const lanes: CloudBackupLaneReport[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object") return null;
    const record = entry as Record<string, unknown>;
    const laneId = typeof record.laneId === "string" && ROW_ID.test(record.laneId) ? record.laneId : null;
    const state = typeof record.state === "string" && LANE_STATES.has(record.state as CloudBackupLaneState) ? record.state as CloudBackupLaneState : null;
    if (!laneId || !state) return null;
    lanes.push({
      laneId,
      laneName: clip(record.laneName, 200),
      state,
      fingerprint: typeof record.fingerprint === "string" && FINGERPRINT.test(record.fingerprint) ? record.fingerprint : null,
      reason: clip(record.reason, 300),
      ...(state === "failed" ? { failurePhase: CLOUD_BACKUP_FAILURE_PHASES.find(phase => phase === record.failurePhase) ?? "unknown" } : {}),
    });
  }
  return lanes;
}

/**
 * `POST /cloud/backups/report`: the computer's state after a save. It is
 * `current` only when the save read every project, and every lane is clean
 * or has a committed backup here with the fingerprint the computer names.
 * It does not mark the computer as resting with it: its own sleep or the
 * 0-hours stop does (`markRestedWithBackups`).
 */
async function handleReport(request: Request, env: CloudEnv, userId: string, now: number): Promise<Response> {
  const body = await readJson(request);
  if (!body) return fail("bad_request", UNREADABLE_REQUEST_MESSAGE, 400);
  const computer = await callingComputer(env, request, userId, body.instanceId);
  if (!computer?.machine_key || computer.deleted_at != null) return noComputer();
  const reportId = typeof body.reportId === "string" && UPLOAD_ID.test(body.reportId) ? body.reportId : null;
  const lanes = readBackupLanes(body.lanes);
  if (!reportId || !lanes || typeof body.complete !== "boolean") return fail("bad_request", UNREADABLE_REQUEST_MESSAGE, 400);
  const rows = (await env.DB.prepare("select lane_id, fingerprint from cloud_lane_backups where user_id = ? and machine_key = ? and upload_id is not null")
    .bind(userId, computer.machine_key).all<{ lane_id: string; fingerprint: string | null }>()).results ?? [];
  const saved = new Map(rows.map((row) => [row.lane_id, row.fingerprint]));
  const problems: CloudBackupProblem[] = [];
  // Keep actual failures visible even when a cap or an incomplete list takes precedence in the report summary.
  const failures: BackupSaveFailure[] = [];
  for (const lane of lanes) {
    if (lane.state === "clean") continue;
    if (lane.state === "saved" || lane.state === "unchanged") {
      const committed = saved.get(lane.laneId);
      if (lane.fingerprint && committed === lane.fingerprint) continue;
      const code = !lane.fingerprint ? "fingerprint_missing" : committed === undefined ? "backup_missing" : "fingerprint_mismatch";
      failures.push({ code, step: "verify" });
    } else if (lane.state === "failed" && lane.failurePhase !== "interrupted") {
      failures.push({ code: "lane_failed", step: lane.failurePhase ?? "unknown" });
    }
    // Both caps report `too_large`, each with its own sentence.
    const reason = lane.reason ?? (lane.state === "too_large" ? CLOUD_BACKUP_TOO_LARGE_SENTENCE : CLOUD_BACKUP_NOT_SAVED_SENTENCE);
    problems.push({ laneId: lane.laneId, laneName: lane.laneName ?? null, reason });
  }
  const state = body.complete && problems.length === 0 ? "current" : "failed";
  if (!body.complete) {
    // Older clients don't distinguish a stop from an unreadable project. A stop never explains other failed lanes.
    if (body.interrupted !== true) failures.push({ code: "report_incomplete", step: "report" });
    problems.push({ laneId: "", laneName: null, reason: "DAEX couldn't read every project on this computer, so it couldn't save every lane." });
  }
  // What the state on the row doesn't say (`cloud_computer_saves`): an older DAEX tells none of it, and then nothing counts on it.
  const lanesInUse = Array.isArray(body.lanesInUse) && body.lanesInUse.every((id): id is string => typeof id === "string" && ROW_ID.test(id)) ? body.lanesInUse : null;
  const allSaved = body.allSaved === true && state === "current";
  // The first report asks only about this computer's unverified histories,
  // including saves made under an older machine key. Anything outside the
  // bounded reply stays protected. A missing answer never means deleted.
  const uploads = state === "current" && !allSaved
    ? (await env.DB.prepare(`
        select chat_id, r2_key from cloud_fork_capsules
        where user_id = ? and instance_id = ? and session_kind = 'cli' and provider = 'codex'
          and committed_at is not null and codex_cli_verified_key is not r2_key
        limit ?
      `).bind(userId, computer.instance_id, MAX_CLI_CONFIRMATIONS_PER_SAVE).all<{ chat_id: string; r2_key: string }>()).results ?? []
    : [];
  const unverifiedCodexCliIds = [...new Set(uploads.map((upload) => upload.chat_id))];
  const deleted = allSaved && Array.isArray(body.deletedCodexCliIds) && body.deletedCodexCliIds.length <= MAX_CLI_CONFIRMATIONS_PER_SAVE
    && body.deletedCodexCliIds.every((id) => typeof id === "string" && ROW_ID.test(id)) ? body.deletedCodexCliIds : [];
  const archivedAt = typeof body.archivedAt === "number" && Number.isFinite(body.archivedAt) && body.archivedAt > 0 ? Math.min(body.archivedAt, now) : null;
  // A report comes from a computer that is awake: it no longer rests with any earlier report.
  await env.DB.batch([
    env.DB.prepare(`
      update cloud_computers set backup_report_id = ?, backup_report_state = ?, backup_report_at = ?, backup_problems_json = ?, backup_rest_at = null
      where instance_id = ? and deleted_at is null
    `).bind(reportId, state, now, problems.length ? JSON.stringify(problems.slice(0, BACKUP_MAX_PROBLEMS)) : null, computer.instance_id),
    // Not known (a project that couldn't be read): what it said last stays, for a save that is over.
    ...(body.archivedAt === undefined ? [env.DB.prepare("update cloud_lane_archives set report_id = '' where instance_id = ? and lane_id <> ''").bind(computer.instance_id)]
      : [laneArchiveStatement(env, computer, { reportId: allSaved ? reportId : "", archivedAt, nextAt: now })]),
    ...(body.archivedAt !== undefined && computer.lane_id ? [laneRunnerArchiveStatement(
      env, userId, computer.lane_id, archivedAt !== null, now, { instanceId: computer.instance_id, reportId },
    )] : []),
    // Pin the upload identities on the first report. Retries may only narrow
    // that snapshot. A replacement that landed in between needs its own save.
    env.DB.prepare(`
      insert into cloud_computer_saves (instance_id, user_id, report_id, all_saved, ignored_saved, lanes_in_use, codex_cli_uploads)
      values (?, ?, ?, ?, ?, ?, ?)
      on conflict (instance_id) do update set report_id = excluded.report_id, all_saved = excluded.all_saved,
        ignored_saved = excluded.ignored_saved, lanes_in_use = excluded.lanes_in_use,
        codex_cli_uploads = case
          when cloud_computer_saves.report_id is not excluded.report_id then excluded.codex_cli_uploads
          when excluded.all_saved = 0 then cloud_computer_saves.codex_cli_uploads
          when ? is not null then (
            select json_group_array(json(upload.value)) from json_each(cloud_computer_saves.codex_cli_uploads) upload
            where json_extract(upload.value, '$.chat_id') in (select value from json_each(?))
          )
        end
    `).bind(computer.instance_id, userId, reportId, allSaved ? 1 : 0, body.ignoredSaved === true ? 1 : 0,
      lanesInUse && JSON.stringify(lanesInUse), uploads.length ? JSON.stringify(uploads) : null, deleted.length || null, JSON.stringify(deleted)),
    env.DB.prepare(`update cloud_computers set ignored_files_json = json_set(ignored_files_json, '$.copied', ${IGNORED_FILES_COPIED_SQL}) where instance_id = ? and ignored_files_json is not null`)
      .bind(computer.instance_id),
  ]);
  // The first report checks the files. Only the follow-up confirms that chats were saved too.
  const reason = !body.complete ? "read_failed" : lanes.some(lane => lane.state === "too_large") ? "too_large"
    : state !== "current" ? "save_failed" : body.ignoredSaved === undefined ? "older_version"
    : !body.ignoredSaved ? "ignored_not_saved" : null;
  const outcome = state !== "current" ? "failed" : reason ? "partial" : allSaved ? "completed" : "current";
  captureCloudWork(env, computer, "save", outcome, reason, now, reportId, failures);
  logCloud("cloud.backup_report", { userId, instanceId: computer.instance_id, state, lanes: lanes.length, problems: problems.length,
    platform: workPlatform(computer), outcome, ...(reason ? { reason } : {}),
    stage: body.ignoredSaved === undefined ? "ignored_unspecified" : body.ignoredSaved === false ? "ignored_unconfirmed"
      : body.ignoredSaved === true ? "ignored_confirmed" : "unknown",
    ...(!body.complete && body.interrupted === true ? { interrupted: true } : {}) });
  return json({ state, ...(unverifiedCodexCliIds.length ? { unverifiedCodexCliIds } : {}) } satisfies CloudBackupReportAnswer);
}

/**
 * Whether the files git ignores on a `cloud_computers` row are in its saved copies, as JSON: only the server's own record
 * of its last report says so, never what the computer sends beside its list of them.
 */
export const IGNORED_FILES_COPIED_SQL = `json(case when cloud_computers.backup_report_state = 'current' and exists (
  select 1 from cloud_computer_saves s where s.instance_id = cloud_computers.instance_id and s.report_id = cloud_computers.backup_report_id and s.ignored_saved = 1
) then 'true' else 'false' end)`;

/**
 * The computer went to rest right after report `reportId`: when that report
 * said every lane is saved, the computer rests with current backups. Runs
 * after the status write of its own idle sleep and of the 0-hours stop.
 */
export async function markRestedWithBackups(env: CloudDb, instanceId: string, reportId: string | null, now: number): Promise<boolean> {
  if (!reportId || !UPLOAD_ID.test(reportId)) return false;
  const marked = await env.DB.prepare(`
    update cloud_computers set backup_rest_at = ?
    where instance_id = ? and deleted_at is null and backup_report_id = ? and backup_report_state = 'current'
      and status in ('sleeping', 'stopped')
  `).bind(now, instanceId, reportId).run();
  return (marked.meta?.changes ?? 0) === 1;
}

/** The lanes ADE couldn't save on this computer, from its last report. */
export function backupProblemsOf(computer: Pick<ComputerRow, "backup_problems_json">): CloudBackupProblem[] {
  if (!computer.backup_problems_json) return [];
  try {
    const parsed = JSON.parse(computer.backup_problems_json) as unknown;
    return Array.isArray(parsed) ? parsed.filter((entry): entry is CloudBackupProblem => Boolean(entry) && typeof (entry as CloudBackupProblem).reason === "string") : [];
  } catch {
    return [];
  }
}

/** The sentence a cleanup keeps a computer with: the lanes' own reasons when the report gave them. */
export function backupNotSavedReason(computer: Pick<ComputerRow, "backup_problems_json">): string {
  const problems = backupProblemsOf(computer);
  if (problems.length === 0) return CLOUD_BACKUP_NOT_SAVED_SENTENCE;
  const named = problems.map((problem) => (problem.laneName ? `${problem.laneName}: ${problem.reason}` : problem.reason));
  return `${CLOUD_BACKUP_NOT_SAVED_SENTENCE} ${[...new Set(named)].slice(0, 3).join(" ")}`.slice(0, 300);
}

async function handleList(url: URL, env: CloudEnv, userId: string, now: number): Promise<Response> {
  // `laneId` and `machineKey` narrow the list. A computer's own backup round reads the backups
  // it made and the ones it restored (`machineKey`), never the account's newest 200.
  const laneId = url.searchParams.get("laneId");
  const machineKey = url.searchParams.get("machineKey");
  if ((laneId != null && !ROW_ID.test(laneId)) || (machineKey != null && !ROW_ID.test(machineKey))) return json({ backups: [] });
  const includeIgnored = url.searchParams.get("includeIgnored") === "1" && Boolean(laneId || machineKey);
  const where = ["user_id = ?", "upload_id is not null", "deleted_lane_id is null"];
  const binds: unknown[] = [userId];
  if (laneId) {
    where.push("lane_id = ?");
    binds.push(laneId);
  }
  if (machineKey) {
    where.push("(machine_key = ? or restored_by_machine_key = ?)");
    binds.push(machineKey, machineKey);
  }
  // Ignored-file copies stay out of account lists and legacy machineKey scans (older runtimes would prune unknown ids);
  // only an explicit `includeIgnored=1` on a scoped `laneId` or `machineKey` query lists them.
  if (!includeIgnored) {
    where.push("substr(lane_id, 1, ?) <> ?");
    binds.push(IGNORED_FILES_ID_PREFIX.length, IGNORED_FILES_ID_PREFIX);
  }
  const before = Number(url.searchParams.get("before"));
  if (before > 0) {
    where.push("saved_at <= ?");
    binds.push(before);
  }
  const rows = (await env.DB.prepare(`select * from cloud_lane_backups where ${where.join(" and ")} order by saved_at desc limit ?`)
    .bind(...binds, LIST_LIMIT).all<BackupRow>()).results ?? [];
  if (rows.length === 0) return json({ backups: [] });
  const keys = await userKeys(env, userId, now);
  if (!keys) return unavailable();
  const next = rows.length === LIST_LIMIT ? rows[LIST_LIMIT - 1]!.saved_at : null;
  const backups = (await Promise.all(rows.map((row) => manifestOf(keys, row)))).filter((entry): entry is CloudLaneBackup => entry != null);
  return json({ backups, ...(next ? { next } : {}) });
}

/** Diagnostics only. Reporting a result cannot mark a backup restored or authorize cleanup. */
async function restoreResult(request: Request, env: CloudEnv, userId: string, now: number): Promise<Response> {
  const body = await readJson(request);
  const result = CLOUD_RESTORE_RESULTS.find(value => value === body?.result);
  if (!body || !result) return fail("bad_request", UNREADABLE_REQUEST_MESSAGE, 400);
  const computer = await callingComputer(env, request, userId, body.instanceId);
  if (!computer?.machine_key || computer.deleted_at != null) return noComputer();
  const extras = ["files_failed", "files_left", "files_applied", "extra_work_failed", "extras_applied", "kept_extra_branch"].includes(result);
  const outcome = result.startsWith("kept_") ? "held" : result === "files_left" || result === "tree_mismatch" ? "partial"
    : result.endsWith("_failed") ? "failed" : "completed";
  captureCloudWork(env, computer, extras ? "restore_extras" : "restore_files", outcome, result, now);
  return json({ ok: true });
}

/** `/cloud/backups[/...]`. The caller passed the access gate. */
export async function routeLaneBackups(request: Request, url: URL, path: string, env: CloudEnv, userId: string, now: number): Promise<Response> {
  const segments = segmentsAfter(path, CLOUD_PATHS.backups);
  if (segments.length === 0) return request.method === "GET" ? handleList(url, env, userId, now) : notFound();
  // Every write comes from a computer, never from a browser page; the person's own delete (`forget`) may.
  if (request.method !== "GET" && fromBrowser(request) && !(segments.length === 3 && segments[2] === "forget")) return notFound();
  if (segments.length === 1 && segments[0] === "restore-result" && request.method === "POST") return restoreResult(request, env, userId, now);
  if (segments.length === 1 && segments[0] === "report" && request.method === "POST") return handleReport(request, env, userId, now);
  const [machineKey, laneId, action, ...rest] = segments;
  if (!machineKey || !laneId || !ROW_ID.test(machineKey) || !ROW_ID.test(laneId)) return notFound();
  if (segments.length === 3 && action === "forget" && request.method === "POST") return handleForget(env, userId, machineKey, laneId, now);
  if (segments.length === 2) {
    if (request.method === "GET") {
      const row = await readLiveRow(env, userId, machineKey, laneId);
      const manifest = row ? await manifestOf(await userKeys(env, userId, now), row) : null;
      return manifest ? json(manifest) : notFound();
    }
    if (request.method === "DELETE") return handleDelete(request, env, userId, machineKey, laneId, now);
    return notFound();
  }
  if (segments.length === 3 && action === "restored" && request.method === "POST") return handleRestored(request, env, userId, machineKey, laneId, now);
  if (segments.length === 3 && action === "uploads" && request.method === "POST") return handleStart(request, env, userId, machineKey, laneId, now);
  const partOf = (text: string | undefined): number | null => (text && /^[1-9][0-9]{0,3}$/.test(text) ? Number(text) : null);
  if (segments.length === 4 && action && KINDS.has(action) && request.method === "GET") {
    const part = partOf(rest[0]);
    return part ? handleReadPart(request, env, userId, machineKey, laneId, action as CloudBackupKind, part, now) : notFound();
  }
  if (action === "uploads" && rest.length >= 2) {
    const uploadId = rest[0]!;
    if (!UPLOAD_ID.test(uploadId)) return notFound();
    if (rest.length === 2 && rest[1] === "commit" && request.method === "POST") return handleCommit(request, env, userId, machineKey, laneId, uploadId, now);
    const part = partOf(rest[2]);
    if (rest.length === 3 && KINDS.has(rest[1]!) && part && request.method === "PUT") {
      return handlePutPart(request, env, userId, machineKey, laneId, uploadId, rest[1] as CloudBackupKind, part, now);
    }
  }
  return notFound();
}

export type DeletedComputer = Pick<ComputerRow, "user_id" | "instance_id" | "machine_key" | "lane_id">;
/** The rest of a computer's row that a deleted lane is listed with; a caller that has only its ids lists none. */
export type DeletedComputerFacts = Partial<Pick<ComputerRow, "deleted_at" | "lane_name" | "lane_project_origin" | "lane_branch" | "type" | "cpu" | "memory_gb">>;

/**
 * After a delete that keeps no lane: what becomes of the backups. A backup can
 * be a lane's only copy of its work, so nothing goes for good here, but for a
 * computer that another one replaced.
 * - The person deleted the lane (`personDeletedLane`) and no other live
 *   computer holds it: the lane's copies on every machine key, and all that
 *   the computer saved, are kept for its undo (`deletedLanes.ts`), the files
 *   that git ignores too.
 * - Any other computer (one without a lane, a deleted scout's, one that a
 *   deleted chat borrowed): each lane it saved is kept the same way.
 * - `replaced`: the computer that took this one's place has its files, so its
 *   own copies go.
 * What a computer saved counts as its own only when no other live one holds
 * its machine key (a copy or a move forks the disk, and the fork keeps the
 * key). A computer whose own delete is owed (`owedDeletes.ts`) is no live one.
 */
export async function deleteBackupsWithComputer(env: CloudEnv, computer: DeletedComputer & DeletedComputerFacts, { personDeletedLane = false, replaced = false }: { personDeletedLane?: boolean; replaced?: boolean }): Promise<void> {
  const liveOther = async (column: "machine_key" | "lane_id", value: string) => Boolean(await env.DB.prepare(
    `select 1 from cloud_computers where user_id = ? and ${column} = ? and instance_id <> ? and deleted_at is null and mac_delete_after_save_at is null limit 1`,
  ).bind(computer.user_id, value, computer.instance_id).first());
  const machineKey = computer.machine_key && !(await liveOther("machine_key", computer.machine_key)) ? computer.machine_key : null;
  const deletedAt = computer.deleted_at ?? Date.now();
  const lane = {
    userId: computer.user_id, laneName: computer.lane_name ?? null, projectOrigin: computer.lane_project_origin ?? null, branch: computer.lane_branch ?? null,
    type: computer.type ?? "default", cpu: computer.cpu ?? 0, memoryGb: computer.memory_gb ?? 0, instanceId: computer.instance_id, machineKey,
  };
  if (personDeletedLane && computer.lane_id) {
    // With the lane on another computer by now (restored, and used again, before a later try of this delete), the copies are not this delete's.
    if (await liveOther("lane_id", computer.lane_id)) return;
    const where = await copiesOfLane(env, computer.user_id, computer.lane_id, machineKey, computer.lane_project_origin ?? null, deletedAt, computer.instance_id);
    await env.DB.batch(keepDeletedLaneStatements(env, { ...lane, laneId: computer.lane_id }, where, deletedAt, LANE_IS_BACK));
    if (machineKey) await keepCopiesOfComputer(env, { ...lane, laneId: computer.lane_id, machineKey }, deletedAt, { onlyNamedLanes: true });
    return;
  }
  if (!machineKey) return;
  if (replaced) await removeCopies(env, computer.user_id, { why: "replaced", sql: "machine_key = ? and deleted_lane_id is null", binds: [machineKey] });
  else await keepCopiesOfComputer(env, { ...lane, laneId: computer.lane_id ?? computer.instance_id, machineKey }, deletedAt);
}

/** Each lane that a computer saved is a deleted lane of its own from here on, named as its copy names it. What no lane names goes with the first of them when no other lane remains on the key. */
async function keepCopiesOfComputer(env: CloudEnv, computer: DeletedLaneFrom & { laneId: string; machineKey: string }, deletedAt: number, { onlyNamedLanes = false }: { onlyNamedLanes?: boolean } = {}): Promise<void> {
  const keys = await userKeys(env, computer.userId, deletedAt);
  const index = await indexKey(env, computer.userId, computer.machineKey, deletedAt, { keys, exceptInstanceId: computer.instanceId });
  const liveBackups = index.backups.filter(({ row }) => row.deleted_lane_id == null);
  if (!liveBackups.length) return;
  const liveLaneIds = new Set(liveBackups.map(({ row }) => row.lane_id));
  const lanes: Array<DeletedLaneFrom & { laneId: string }> = [];
  const seenLanes = new Set<string>();
  for (const { row, facts } of liveBackups) {
    if (row.lane_id.startsWith("staged:")) continue;
    // A copy of ignored files goes with its lane, which has no other copy when all else of it is on GitHub.
    const ignored = row.lane_id.startsWith(IGNORED_FILES_ID_PREFIX);
    const named = ignored ? facts?.ignoredOf : facts;
    const laneId = ignored ? facts?.ignoredOf?.laneId : row.lane_id.startsWith("branch:") ? null : row.lane_id;
    if (!laneId || seenLanes.has(laneId) || (ignored && liveLaneIds.has(laneId))) continue;
    seenLanes.add(laneId);
    lanes.push({
      ...computer, laneId,
      laneName: named?.laneName ?? named?.branchRef?.replace(/^refs\/heads\//, "") ?? computer.laneName,
      projectOrigin: facts?.projectKey ?? (laneId === computer.laneId ? computer.projectOrigin : null),
      branch: named?.branchRef ?? null,
    });
  }
  if (lanes.length === 0) {
    if (onlyNamedLanes || index.live || index.keptLanes.length > 0 || index.deletedLanes.length > 0 || index.backups.some(({ row }) => row.deleted_lane_id != null)) return;
    // Lane-less computer (only unowned branches or main-folder ignored files, no named or prior deleted lanes on this key):
    // keep those exact unowned copies under the computer's own id, guarded against concurrent siblings.
    const unowned = liveBackups.map(({ row }) => ({ machineKey: computer.machineKey, laneId: row.lane_id }));
    const where = matchedCopiesWhere(computer.laneId, unowned, [], unowned.map((c) => `${c.machineKey}/${c.laneId}`), computer.instanceId);
    await env.DB.batch(keepDeletedLaneStatements(env, computer, where, deletedAt, LANE_IS_BACK));
    return;
  }
  // The computer's own lane runs last so it claims shared project extras once sibling lanes on this key are already claimed.
  lanes.sort((a, b) => Number(a.laneId === computer.laneId) - Number(b.laneId === computer.laneId));
  for (const lane of lanes) {
    const ids = await copyIdsOf(lane.laneId);
    const projects = await confirmedProjectKeys(env, computer.userId, lane.projectOrigin, lane.projectOrigin ? [] : ownProjectKeysFrom(index, ids));
    const ownList = Object.values(ids).filter((id) => {
      const entry = index.backups.find(({ row }) => row.deleted_lane_id == null && row.lane_id === id);
      return !entry || !entry.facts?.projectKey || !isOtherProject(entry.facts.projectKey, projects);
    });
    const ownIds = new Set(ownList);
    const mainIds = await mainFolderIdSet(projects);
    const extras = claimableExtras(index, lane.laneId, projects, ownIds, mainIds, { includeBranches: true });
    const ownWhere: BackupWhere | null = ownList.length
      ? { sql: `(machine_key = ? and lane_id in (select value from json_each(?)) and ${RETIRED_KEY_SQL})`, binds: [computer.machineKey, JSON.stringify(ownList), computer.instanceId, computer.instanceId] }
      : null;
    const extraWhere = extras.copies.length
      ? matchedCopiesWhere(lane.laneId, extras.copies, extras.provenUnrelated, extras.excludedLiveBackups, computer.instanceId)
      : null;
    const where: BackupWhere = combineBackupWhere(ownWhere, extraWhere);
    await env.DB.batch(keepDeletedLaneStatements(env, lane, where, deletedAt, LANE_IS_BACK));
  }
}

/** A lane that is there: listed without a computer, or on one. A later try of its delete takes nothing of a lane that was restored since. */
const LANE_IS_BACK = `(exists (select 1 from cloud_lanes_without_computer l where l.user_id = ?1 and l.lane_id = ?2)
  or exists (select 1 from cloud_computers c where c.user_id = ?1 and c.lane_id = ?2 and c.instance_id <> ?3 and c.deleted_at is null and c.mac_delete_after_save_at is null))`;

/** Bulk removal is only for a deletion or a replacement. A move confirms at most one version. */
async function removeCopies(env: CloudEnv, userId: string, { why, ...where }: BackupWhere & { why: "person" | "replaced" }): Promise<void> {
  let removed = 0;
  for (;;) {
    const rows = (await env.DB.prepare(`select user_id, machine_key, lane_id from cloud_lane_backups where user_id = ? and ${where.sql} limit 500`)
      .bind(userId, ...where.binds).all<BackupRow>()).results ?? [];
    for (const row of rows) {
      if (!await deleteBackup(env, row, where)) throw new Error("A lane's saved work changed during its delete.");
    }
    removed += rows.length;
    if (rows.length < 500) break;
  }
  if (removed) logCloud("cloud.backup_deleted", { userId, reason: "lane_deleted", why, count: removed });
}

/** The ids of a lane's own copies: its work, its staged version (`stagedVersionId` in `unownedBranches.ts`) and its files that git ignores (`cloudIgnoredCopy.ts`). */
async function copyIdsOf(laneId: string): Promise<{ lane: string; staged: string; ignored: string }> {
  const hash = (await sha256Hex(laneId)).slice(0, 32);
  return { lane: laneId, staged: `staged:${hash}`, ignored: `${IGNORED_FILES_ID_PREFIX}${hash}` };
}

/** The id of a project's main-folder ignored-files copy (`mainFolderIgnoredCopyId` in `cloudIgnoredCopy.ts`). */
const mainFolderCopyIdOf = async (projectKey: string): Promise<string> =>
  `${IGNORED_FILES_ID_PREFIX}${(await sha256Hex(`main\0${projectKey}`)).slice(0, 32)}`;

const mainFolderIdSet = async (projects: ReadonlySet<string>): Promise<Set<string>> =>
  new Set(await Promise.all([...projects].map(mainFolderCopyIdOf)));

const canonicalOrigin = (raw: string | null | undefined): string | null => {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  const scope = accountRepoScopeKey(trimmed);
  return scope?.startsWith("repo:") ? scope.slice("repo:".length) : trimmed;
};

/** Normalized short branch name matching `keptLaneRestore.ts` (`refs/heads/`, `refs/remotes/origin/`, `origin/`). */
function canonicalBranch(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  for (const prefix of ["refs/heads/", "refs/remotes/origin/", "origin/"]) {
    if (trimmed.startsWith(prefix)) {
      const rest = trimmed.slice(prefix.length).trim();
      return rest || null;
    }
  }
  return trimmed;
}

const branchOfFacts = (facts: CloudLaneBackup | null | undefined): string | null =>
  facts?.ignoredOf?.branchRef ?? facts?.branchRef ?? null;

/** Normalized project keys (and repository rename aliases on this account) matching one canonical origin. */
async function projectKeySet(env: CloudEnv, userId: string, origin: string): Promise<Set<string>> {
  const keys = new Set<string>([origin]);
  for (const alias of await projectKeysOf(env.DB, userId, origin)) keys.add(alias);
  return keys;
}

/**
 * Resolves the confirmed project key set (plus true repository rename aliases) for one retired key.
 * Never broadens across conflicting projects: when `primaryOrigin` is known, any conflicting `fallbackOrigins`
 * on that key fails closed; when `primaryOrigin` is absent, `fallbackOrigins` must all agree on one project.
 */
async function confirmedProjectKeys(
  env: CloudEnv,
  userId: string,
  primaryOrigin: string | null | undefined,
  fallbackOrigins: ReadonlyArray<string | null | undefined> = [],
): Promise<Set<string>> {
  const primary = canonicalOrigin(primaryOrigin);
  if (primary) {
    const confirmed = await projectKeySet(env, userId, primary);
    for (const raw of fallbackOrigins) {
      const canonical = canonicalOrigin(raw);
      if (canonical && !confirmed.has(canonical)) return new Set();
    }
    return confirmed;
  }
  let confirmed: Set<string> | null = null;
  for (const raw of fallbackOrigins) {
    const canonical = canonicalOrigin(raw);
    if (!canonical) continue;
    if (!confirmed) confirmed = await projectKeySet(env, userId, canonical);
    else if (!confirmed.has(canonical)) return new Set();
  }
  return confirmed ?? new Set();
}

/** Positive project agreement: true only when `origin` matches a known project in `projects`. */
function sameProject(origin: string | null | undefined, projects: ReadonlySet<string>): boolean {
  if (!projects.size) return false;
  const canonical = canonicalOrigin(origin);
  return canonical != null && projects.has(canonical);
}

/** True only when `origin` is proven to name a different project than `projects`; unknown/missing origins return false. */
function isOtherProject(origin: string | null | undefined, projects: ReadonlySet<string>): boolean {
  if (!projects.size) return false;
  const canonical = canonicalOrigin(origin);
  return canonical != null && !projects.has(canonical);
}

type IndexedBackup = { row: BackupRow; facts: CloudLaneBackup | null };
type KeptSibling = { laneId: string; projectOrigin: string | null };
type DeletedSibling = { laneId: string; projectOrigin: string | null; deletedAt: number };
type KeyIndex = {
  machineKey: string;
  live: boolean;
  keptLanes: KeptSibling[];
  deletedLanes: DeletedSibling[];
  backups: IndexedBackup[];
};

/** Single per-key ownership index: reads live/kept/recoverable siblings and opens each committed backup manifest once. */
async function indexKey(
  env: CloudEnv,
  userId: string,
  machineKey: string,
  now: number,
  { keys, exceptInstanceId = null }: { keys: UserKeys | null; exceptInstanceId?: string | null },
): Promise<KeyIndex> {
  const cutoff = now - CLOUD_DELETED_LANE_KEEP_MS;
  const [live, kept, deleted, rows] = await Promise.all([
    env.DB.prepare(
      "select 1 as n from cloud_computers where user_id = ?1 and machine_key = ?2 and (?3 is null or instance_id <> ?3) and deleted_at is null and mac_delete_after_save_at is null limit 1",
    ).bind(userId, machineKey, exceptInstanceId).first<{ n: number }>(),
    env.DB.prepare(`
      select lane_id, project_origin from cloud_lanes_without_computer
        where user_id = ?1 and former_machine_key = ?2
      union all
      select lane_id, lane_project_origin as project_origin from cloud_computers
        where user_id = ?1 and machine_key = ?2 and lane_id is not null
          and (?3 is null or instance_id <> ?3)
          and deleted_at is null and mac_delete_after_save_at is not null and lane_keep_reason is not null
    `).bind(userId, machineKey, exceptInstanceId).all<{ lane_id: string; project_origin: string | null }>(),
    env.DB.prepare(`
      select d.lane_id, d.project_origin, d.deleted_at from cloud_deleted_lanes d
      where d.user_id = ?1 and d.removing_at is null and d.deleted_at > ?2
        and (d.former_machine_key = ?3 or exists (select 1 from cloud_lane_backups b where b.user_id = d.user_id and b.deleted_lane_id = d.lane_id and b.machine_key = ?3))
      order by d.deleted_at desc, d.lane_id asc
    `).bind(userId, cutoff, machineKey).all<{ lane_id: string; project_origin: string | null; deleted_at: number }>(),
    env.DB.prepare("select * from cloud_lane_backups where user_id = ? and machine_key = ? and upload_id is not null order by lane_id like 'branch:%', saved_at desc")
      .bind(userId, machineKey).all<BackupRow>(),
  ]);
  const backups = await Promise.all((rows.results ?? []).map(async (row): Promise<IndexedBackup> => ({ row, facts: keys ? await manifestOf(keys, row) : null })));
  return {
    machineKey,
    live: live != null,
    keptLanes: (kept.results ?? []).map((r) => ({ laneId: r.lane_id, projectOrigin: r.project_origin })),
    deletedLanes: (deleted.results ?? []).map((r) => ({ laneId: r.lane_id, projectOrigin: r.project_origin, deletedAt: r.deleted_at })),
    backups,
  };
}

const ownProjectKeysFrom = (index: KeyIndex, ids: { lane: string; ignored: string }): string[] =>
  index.backups
    .filter(({ row }) => row.deleted_lane_id == null && (row.lane_id === ids.lane || row.lane_id === ids.ignored))
    .map(({ facts }) => facts?.projectKey)
    .filter((key): key is string => Boolean(key));

const siblingToken = (machineKey: string, laneId: string, projectOrigin: string): string => `${machineKey}/${laneId}/${projectOrigin}`;

/**
 * Evaluates sibling ownership on one indexed key for `projects`:
 * - `blocked`: true if any live computer, non-unrelated kept sibling, or non-unrelated live backup currently exists.
 * - `provenUnrelated`: exact `machineKey/laneId/projectOrigin` tokens for kept siblings positively proven to be another project.
 * - `excludedLiveBackups`: exact `machineKey/laneId` keys safe to ignore in `NO_LIVE_SIBLING_BACKUP_SQL`
 *   (the claiming lane's own copies, this project's main-folder copies, and backups positively proven to be another project).
 */
function siblingGuardOf(
  index: KeyIndex,
  laneId: string,
  projects: ReadonlySet<string>,
  ownIds: ReadonlySet<string>,
  mainIds: ReadonlySet<string>,
): { blocked: boolean; provenUnrelated: string[]; excludedLiveBackups: string[] } {
  const provenUnrelated: string[] = [];
  const excludedSet = new Set<string>();
  for (const id of ownIds) excludedSet.add(`${index.machineKey}/${id}`);
  for (const id of mainIds) excludedSet.add(`${index.machineKey}/${id}`);
  let blocked = index.live;
  for (const kept of index.keptLanes) {
    if (kept.laneId === laneId) continue;
    if (kept.projectOrigin != null && isOtherProject(kept.projectOrigin, projects)) {
      provenUnrelated.push(siblingToken(index.machineKey, kept.laneId, kept.projectOrigin));
    } else {
      blocked = true;
    }
  }
  for (const { row, facts } of index.backups) {
    if (row.deleted_lane_id != null || ownIds.has(row.lane_id) || mainIds.has(row.lane_id) || row.lane_id.startsWith("branch:")) continue;
    if (facts && isOtherProject(facts.projectKey, projects)) {
      excludedSet.add(`${index.machineKey}/${row.lane_id}`);
      continue;
    }
    blocked = true;
  }
  return { blocked, provenUnrelated, excludedLiveBackups: [...excludedSet] };
}

/** Recoverable deleted sibling lane IDs on `index` (longest undo window first) that still need `projects`. */
const matchingDeletedSiblings = (index: KeyIndex, laneId: string, projects: ReadonlySet<string>): string[] =>
  index.deletedLanes.filter((d) => d.laneId !== laneId && !isOtherProject(d.projectOrigin, projects)).map((d) => d.laneId);

/** SQL guard: no live computer of this account (optionally excluding the computer being closed) holds `cloud_lane_backups.machine_key`. */
const RETIRED_KEY_SQL = `not exists (select 1 from cloud_computers c where c.user_id = cloud_lane_backups.user_id and c.machine_key = cloud_lane_backups.machine_key and (? is null or c.instance_id <> ?) and c.deleted_at is null and c.mac_delete_after_save_at is null)`;

/** Fail-closed SQL guard: no kept lane or owed-delete computer keeping a lane (other than `laneId` and exact pre-verified unrelated siblings) shares `machine_key`. */
const NO_CONCURRENT_SIBLING_SQL = `not exists (
  select 1 from cloud_lanes_without_computer l
  where l.user_id = cloud_lane_backups.user_id and l.former_machine_key = cloud_lane_backups.machine_key and l.lane_id <> ?
    and (l.project_origin is null or (l.former_machine_key || '/' || l.lane_id || '/' || l.project_origin) not in (select value from json_each(?)))
) and not exists (
  select 1 from cloud_computers o
  where o.user_id = cloud_lane_backups.user_id and o.machine_key = cloud_lane_backups.machine_key and o.lane_id is not null and o.lane_id <> ?
    and (? is null or o.instance_id <> ?) and o.deleted_at is null and o.mac_delete_after_save_at is not null and o.lane_keep_reason is not null
    and (o.lane_project_origin is null or (o.machine_key || '/' || o.lane_id || '/' || o.lane_project_origin) not in (select value from json_each(?)))
)`;

/** Fail-closed SQL guard: no live non-branch backup (other than own, main, or positively proven unrelated backups) remains on `machine_key`. */
const NO_LIVE_SIBLING_BACKUP_SQL = `not exists (
  select 1 from cloud_lane_backups b
  where b.user_id = cloud_lane_backups.user_id and b.machine_key = cloud_lane_backups.machine_key
    and b.upload_id is not null and b.deleted_lane_id is null
    and b.lane_id not like 'branch:%'
    and (b.machine_key || '/' || b.lane_id) not in (select value from json_each(?))
)`;

const noConcurrentSiblingBinds = (laneId: string, provenUnrelated: readonly string[], exceptInstanceId: string | null): unknown[] => {
  const allowed = JSON.stringify(provenUnrelated);
  return [laneId, allowed, laneId, exceptInstanceId, exceptInstanceId, allowed];
};

type MatchedCopy = { machineKey: string; laneId: string };

const matchedCopiesWhere = (
  laneId: string,
  copies: readonly MatchedCopy[],
  provenUnrelated: readonly string[],
  excludedLiveBackups: readonly string[],
  exceptInstanceId: string | null,
): BackupWhere => ({
  sql: `(machine_key || '/' || lane_id) in (select value from json_each(?)) and deleted_lane_id is null and ${RETIRED_KEY_SQL} and ${NO_CONCURRENT_SIBLING_SQL} and ${NO_LIVE_SIBLING_BACKUP_SQL}`,
  binds: [
    JSON.stringify(copies.map((copy) => `${copy.machineKey}/${copy.laneId}`)),
    exceptInstanceId, exceptInstanceId,
    ...noConcurrentSiblingBinds(laneId, provenUnrelated, exceptInstanceId),
    JSON.stringify(excludedLiveBackups),
  ],
});

/**
 * Candidate own-project main-folder ignored copies (and, when `includeBranches` is true, positively project-matched
 * unowned `branch:` copies) on one indexed retired key. Returned even while same-project siblings exist so the
 * final atomic SQL batch (`RETIRED_KEY_SQL and NO_CONCURRENT_SIBLING_SQL and NO_LIVE_SIBLING_BACKUP_SQL`) decides
 * the last sibling without premature claims or concurrent live orphans.
 */
function claimableExtras(
  index: KeyIndex,
  laneId: string,
  projects: ReadonlySet<string>,
  ownIds: ReadonlySet<string>,
  mainIds: ReadonlySet<string>,
  { includeBranches }: { includeBranches: boolean },
): { copies: MatchedCopy[]; provenUnrelated: string[]; excludedLiveBackups: string[] } {
  const guard = siblingGuardOf(index, laneId, projects, ownIds, mainIds);
  if (index.live || !projects.size) return { copies: [], provenUnrelated: guard.provenUnrelated, excludedLiveBackups: guard.excludedLiveBackups };
  const copies: MatchedCopy[] = [];
  for (const { row, facts } of index.backups) {
    if (row.deleted_lane_id != null) continue;
    if (mainIds.has(row.lane_id)) {
      if (facts?.ignoredOf && facts.ignoredOf.laneId !== laneId) continue;
      if (facts && isOtherProject(facts.projectKey, projects)) continue;
      copies.push({ machineKey: index.machineKey, laneId: row.lane_id });
    } else if (includeBranches && row.lane_id.startsWith("branch:")) {
      // Positive project ownership required: an unknown/unsealed or other-project branch is never swept into this lane's undo.
      if (!sameProject(facts?.projectKey, projects)) continue;
      copies.push({ machineKey: index.machineKey, laneId: row.lane_id });
    }
  }
  return { copies, provenUnrelated: guard.provenUnrelated, excludedLiveBackups: guard.excludedLiveBackups };
}

/** Collects claimable extras across retired `machineKeys`, resolving confirmed project ownership per retired key only. */
async function retiredMachineExtras(
  env: CloudEnv,
  userId: string,
  laneId: string,
  machineKey: string | null,
  owned: OwnedCopiesResult,
  ids: { lane: string; staged: string; ignored: string },
  now: number,
  { includeBranches, exceptInstanceId = null }: { includeBranches: boolean; exceptInstanceId?: string | null },
): Promise<{ copies: MatchedCopy[]; provenUnrelated: string[]; excludedLiveBackups: string[] }> {
  const { projects } = owned;
  const ownedIds = new Map<string, Set<string>>();
  if (machineKey) ownedIds.set(machineKey, new Set());
  for (const copy of owned.copies) {
    const idsOnKey = ownedIds.get(copy.machineKey) ?? new Set<string>();
    idsOnKey.add(copy.laneId);
    ownedIds.set(copy.machineKey, idsOnKey);
  }
  if (!projects.size || !ownedIds.size) return { copies: [], provenUnrelated: [], excludedLiveBackups: [] };
  const keys = await userKeys(env, userId, now);
  const indexes = await Promise.all([...ownedIds.keys()].map((mk) => indexKey(env, userId, mk, now, { keys, exceptInstanceId })));
  const mainIds = await mainFolderIdSet(projects);
  const copies: MatchedCopy[] = [];
  const provenUnrelated: string[] = [];
  const excludedLiveBackups: string[] = [];
  for (const idx of indexes) {
    if (idx.live || ownProjectKeysFrom(idx, ids).some((origin) => isOtherProject(origin, projects))) continue;
    const ownIds = ownedIds.get(idx.machineKey)!;
    const claimed = claimableExtras(idx, laneId, projects, ownIds, mainIds, { includeBranches });
    copies.push(...claimed.copies);
    provenUnrelated.push(...claimed.provenUnrelated);
    excludedLiveBackups.push(...claimed.excludedLiveBackups);
  }
  return { copies, provenUnrelated, excludedLiveBackups };
}

/** Atomically transfers a live main-folder copy to the best still-undoable deleted sibling on the same key. */
async function transferLiveMainToDeletedSibling(
  env: CloudEnv,
  userId: string,
  machineKey: string,
  laneId: string,
  deletedCandidates: readonly string[],
  provenUnrelated: readonly string[],
  excludedLiveBackups: readonly string[],
  now: number,
  leavingLaneId = "",
  uploadId: string | null = null,
): Promise<void> {
  const cutoff = now - CLOUD_DELETED_LANE_KEEP_MS;
  const candidates = JSON.stringify(deletedCandidates);
  await env.DB.prepare(`
    update cloud_lane_backups set
      deleted_lane_id = (
        select d.lane_id from cloud_deleted_lanes d
        where d.user_id = cloud_lane_backups.user_id and d.lane_id in (select value from json_each(?))
          and d.removing_at is null and d.deleted_at > ?
        order by d.deleted_at desc, d.lane_id asc limit 1
      ),
      restored_at = null, restored_by_machine_key = null
    where user_id = ? and machine_key = ? and lane_id = ? and deleted_lane_id is null
      and (? is null or (upload_id = ? and pending_upload_id is null))
      and ${RETIRED_KEY_SQL} and ${NO_CONCURRENT_SIBLING_SQL} and ${NO_LIVE_SIBLING_BACKUP_SQL}
      and exists (
        select 1 from cloud_deleted_lanes d
        where d.user_id = cloud_lane_backups.user_id and d.lane_id in (select value from json_each(?))
          and d.removing_at is null and d.deleted_at > ?
      )
  `).bind(candidates, cutoff, userId, machineKey, laneId, uploadId, uploadId, null, null, ...noConcurrentSiblingBinds(leavingLaneId, provenUnrelated, null), JSON.stringify(excludedLiveBackups), candidates, cutoff).run();
}

/**
 * Cloud `restored_by_machine_key` cleanup (`handleCommit` / `handleDelete`): never delete a backup on a live source
 * key, already in 30-day undo, or a shared main-folder copy still needed by a sibling. Clears stale marks safely.
 */
async function releaseOrDeleteRestored(env: CloudEnv, userId: string, restoredBy: string, old: BackupRow, keys: UserKeys | null, now: number): Promise<void> {
  const clearMarkWhere = (extraSql = "1 = 1", extraBinds: unknown[] = []) => env.DB.prepare(`
    update cloud_lane_backups set restored_at = null, restored_by_machine_key = null
    where user_id = ? and machine_key = ? and lane_id = ? and restored_by_machine_key = ? and (${extraSql})
  `).bind(userId, old.machine_key, old.lane_id, restoredBy, ...extraBinds).run();
  if (old.deleted_lane_id != null) {
    await clearMarkWhere();
    return;
  }
  if (old.lane_id.startsWith(IGNORED_FILES_ID_PREFIX)) {
    const facts = await manifestOf(keys, old);
    if (!facts?.ignoredOf) {
      const index = await indexKey(env, userId, old.machine_key, now, { keys });
      const projects = await confirmedProjectKeys(env, userId, facts?.projectKey);
      const guard = siblingGuardOf(index, "", projects, new Set(), new Set([old.lane_id]));
      if (guard.blocked) {
        await clearMarkWhere();
        return;
      }
      const deleted = matchingDeletedSiblings(index, "", projects);
      if (deleted.length) {
        await transferLiveMainToDeletedSibling(env, userId, old.machine_key, old.lane_id, deleted, guard.provenUnrelated, guard.excludedLiveBackups, now);
        await clearMarkWhere();
        return;
      }
      const removed = await deleteBackupAsRead(env, old, restoredBy, matchedCopiesWhere("", [{ machineKey: old.machine_key, laneId: old.lane_id }], guard.provenUnrelated, guard.excludedLiveBackups, null));
      if (!removed) {
        await clearMarkWhere(
          `deleted_lane_id is not null or not (${RETIRED_KEY_SQL}) or not (${NO_CONCURRENT_SIBLING_SQL}) or not (${NO_LIVE_SIBLING_BACKUP_SQL})`,
          [null, null, ...noConcurrentSiblingBinds("", guard.provenUnrelated, null), JSON.stringify(guard.excludedLiveBackups)],
        );
      }
      return;
    }
  }
  const removed = await deleteBackupAsRead(env, old, restoredBy, { sql: `deleted_lane_id is null and ${RETIRED_KEY_SQL}`, binds: [null, null] });
  if (!removed) await clearMarkWhere(`deleted_lane_id is not null or not (${RETIRED_KEY_SQL})`, [null, null]);
}

type OwnedCopiesResult = {
  copies: Array<MatchedCopy & IndexedBackup>;
  projects: Set<string>;
};

const ownCopiesWhere = (copies: readonly MatchedCopy[], exceptInstanceId: string | null): BackupWhere | null =>
  copies.length
    ? {
      sql: `((machine_key || '/' || lane_id) in (select value from json_each(?)) and ${RETIRED_KEY_SQL})`,
      binds: [JSON.stringify(copies.map((copy) => `${copy.machineKey}/${copy.laneId}`)), exceptInstanceId, exceptInstanceId],
    }
    : null;

const combineBackupWhere = (first: BackupWhere | null, second: BackupWhere | null): BackupWhere =>
  first && second ? { sql: `(${first.sql} or (${second.sql}))`, binds: [...first.binds, ...second.binds] }
    : first ?? second ?? { sql: "(0 and ? = 1)", binds: [0] };

/**
 * Resolves which own copies (`ids.lane`, `ids.staged`, `ids.ignored`) across retired keys belong to `laneId`
 * (filtered to `targetIds`). Uses the lane's confirmed project (and true rename aliases) so another project
 * reusing the same secondary lane ID on a different retired key is never deleted or swept into undo, while
 * preserving legacy unsealed rows on the former key. Moves compare literal backup branch names
 * with the short name from the kept row or its own key.
 */
async function ownedLaneCopiesOnRetiredKeys(
  env: CloudEnv,
  userId: string,
  laneMachineKey: string | null,
  projectOrigin: string | null,
  ids: { lane: string; staged: string; ignored: string },
  targetIds: ReadonlySet<string>,
  now: number,
  { exceptInstanceId = null, matchBranch = false, branchRef = null }: {
    exceptInstanceId?: string | null;
    matchBranch?: boolean;
    branchRef?: string | null;
  } = {},
): Promise<OwnedCopiesResult> {
  const rows = (await env.DB.prepare(`
    select * from cloud_lane_backups
    where user_id = ? and lane_id in (?, ?, ?) and deleted_lane_id is null and ${RETIRED_KEY_SQL}
  `).bind(userId, ids.lane, ids.staged, ids.ignored, exceptInstanceId, exceptInstanceId).all<BackupRow>()).results ?? [];
  const hasSealed = rows.some((row) => row.facts_sealed != null);
  const sealKeys = hasSealed ? await userKeys(env, userId, now) : null;
  const byKey = new Map<string, IndexedBackup[]>();
  for (const row of rows) {
    const facts = row.facts_sealed != null && sealKeys ? await manifestOf(sealKeys, row) : null;
    const list = byKey.get(row.machine_key) ?? [];
    list.push({ row, facts });
    byKey.set(row.machine_key, list);
  }
  // Only the kept row and its own retired key can identify the target. Even a
  // unanimous set of other computers can be entirely about a different lane.
  const source = laneMachineKey ? byKey.get(laneMachineKey) ?? [] : [];
  const origins = (entries: IndexedBackup[]) => entries.map(({ facts }) => facts?.projectKey).filter((key): key is string => !!key);
  const sourceOrigins = origins(source);
  const projects = await confirmedProjectKeys(env, userId, projectOrigin, projectOrigin ? [] : sourceOrigins);
  // Backup facts already hold literal local names. A staged branch has its own generated name.
  const branches = (entries: IndexedBackup[]) => new Set(entries.filter(({ row }) => row.lane_id !== ids.staged)
    .map(({ facts }) => branchOfFacts(facts)).filter((name): name is string => !!name));
  if (!projects.size && sourceOrigins.length) return { copies: [], projects };
  const sourceBranches = branches(source.filter(({ facts }) => !isOtherProject(facts?.projectKey, projects)));
  const targetBranch = canonicalBranch(branchRef) ?? (sourceBranches.size === 1 ? [...sourceBranches][0] : null);
  const copies: OwnedCopiesResult["copies"] = [];
  for (const [mk, entries] of byKey) {
    const own = mk === laneMachineKey;
    const keyOrigins = origins(entries);
    if (keyOrigins.some((origin) => isOtherProject(origin, projects))) continue;
    if (matchBranch && (!targetBranch || (!own && [...branches(entries)].some((b) => b !== targetBranch)))) continue;
    for (const { row, facts } of entries) {
      if (!targetIds.has(row.lane_id)) continue;
      if (!own && !sameProject(facts?.projectKey, projects)) continue;
      if (matchBranch && branchOfFacts(facts) !== targetBranch) continue;
      if (facts?.ignoredOf && facts.ignoredOf.laneId !== ids.lane) continue;
      copies.push({ machineKey: mk, laneId: row.lane_id, row, facts });
    }
  }
  return { copies, projects };
}

/**
 * The copies a deleted lane keeps for its undo: the lane's own (`lane`, `staged`, `ignored`) on non-live machine keys
 * matching its confirmed project (plus true rename aliases), plus (on retired keys where no sibling lane of the
 * same/unknown project remains) its own project's main-folder ignored copy and positively project-matched unowned
 * `branch:` copies.
 */
async function copiesOfLane(
  env: CloudEnv,
  userId: string,
  laneId: string,
  machineKey: string | null,
  projectOrigin: string | null,
  now: number,
  exceptInstanceId: string | null = null,
): Promise<BackupWhere> {
  const ids = await copyIdsOf(laneId);
  const owned = await ownedLaneCopiesOnRetiredKeys(env, userId, machineKey, projectOrigin, ids, new Set(Object.values(ids)), now, { exceptInstanceId });
  const extras = await retiredMachineExtras(
    env, userId, laneId, machineKey, owned, ids, now, { includeBranches: true, exceptInstanceId },
  );
  const ownWhere = ownCopiesWhere(owned.copies, exceptInstanceId);
  const extraWhere = extras.copies.length
    ? matchedCopiesWhere(laneId, extras.copies, extras.provenUnrelated, extras.excludedLiveBackups, exceptInstanceId)
    : null;
  return combineBackupWhere(ownWhere, extraWhere);
}

/** The person deleted a lane that had no computer any more: its saved work is kept as for one that had, from what its row says. */
export async function keepForgottenLaneStatements(env: CloudEnv, userId: string, laneId: string, now: number): Promise<D1PreparedStatement[]> {
  return deleteLaneWithoutComputerStatements(env, userId, laneId, (machineKey, projectOrigin) => copiesOfLane(env, userId, laneId, machineKey, projectOrigin, now), now);
}

/** A local move can confirm one Git version. Ignored copies follow the ordinary undo and sibling rules. */
export async function removeCopiesOfMovedLane(
  env: CloudEnv, userId: string, laneId: string, now: number, verifiedGit?: CloudLaneMovedRequest["verifiedGit"],
): Promise<D1PreparedStatement[]> {
  const ids = await copyIdsOf(laneId);
  return deleteLaneWithoutComputerStatements(env, userId, laneId, async (machineKey, projectOrigin, lane) => {
    const owned = await ownedLaneCopiesOnRetiredKeys(
      env, userId, machineKey, projectOrigin, ids, new Set([ids.lane, ids.ignored]), now,
      { matchBranch: true, branchRef: lane.branch_ref },
    );
    const extras = await retiredMachineExtras(env, userId, laneId, machineKey, owned, ids, now, { includeBranches: false });
    const git = verifiedGit && !NAMED_COPY.test(laneId)
      ? owned.copies.find((copy) => copy.laneId === laneId && copy.machineKey === verifiedGit.machineKey)
      : undefined;
    if (git?.facts && !git.facts.ignoredOf && sameProject(git.facts.projectKey, owned.projects)
      && git.row.pending_upload_id === null && verifiedGit && git.row.fingerprint === verifiedGit.fingerprint) {
      // Guard the sweep and the delete with the same upload, receipt and kept lane. A changed copy stays.
      const identity = [lane.former_instance_id, lane.former_machine_key, projectOrigin, lane.branch_ref];
      await deleteBackupAsRead(env, git.row, null, {
        sql: `deleted_lane_id is null and fingerprint = ? and ${RETIRED_KEY_SQL}
          and not exists (select 1 from cloud_computers c where c.user_id = cloud_lane_backups.user_id
            and (c.lane_id = cloud_lane_backups.lane_id or c.instance_id = cloud_lane_backups.instance_id)
            and c.deleted_at is null and c.mac_delete_after_save_at is null)
          and (exists (select 1 from cloud_lanes_without_computer l where l.user_id = cloud_lane_backups.user_id
            and l.lane_id = cloud_lane_backups.lane_id and l.former_instance_id = ? and l.former_machine_key is ?
            and l.project_origin is ? and l.branch_ref is ?)
          or exists (select 1 from cloud_computers o where o.user_id = cloud_lane_backups.user_id
            and o.lane_id = cloud_lane_backups.lane_id and o.instance_id = ? and o.machine_key is ?
            and o.lane_project_origin is ? and o.lane_branch is ? and o.deleted_at is null
            and o.mac_delete_after_save_at is not null and o.lane_keep_reason is not null))`,
        binds: [verifiedGit.fingerprint, null, null, ...identity, ...identity],
      });
    }
    const ownWhere = ownCopiesWhere(owned.copies.filter((copy) => copy.laneId === ids.ignored), null);
    const extraWhere = extras.copies.length
      ? matchedCopiesWhere(laneId, extras.copies, extras.provenUnrelated, extras.excludedLiveBackups, null)
      : null;
    return combineBackupWhere(ownWhere, extraWhere);
  }, now);
}

/** Shared main-folder copies on `laneId`'s retired keys currently held by another deleted sibling, to release atomically on undo restore. */
export async function sharedMainCopiesForRestore(env: CloudEnv, userId: string, laneId: string, now: number): Promise<string[]> {
  const [deletedRow, backupRows, keys] = await Promise.all([
    env.DB.prepare("select former_machine_key, project_origin from cloud_deleted_lanes where user_id = ? and lane_id = ? and removing_at is null")
      .bind(userId, laneId).first<{ former_machine_key: string | null; project_origin: string | null }>(),
    env.DB.prepare("select * from cloud_lane_backups where user_id = ? and deleted_lane_id = ? and upload_id is not null")
      .bind(userId, laneId).all<BackupRow>(),
    userKeys(env, userId, now),
  ]);
  if (!deletedRow) return [];
  const machineKeys = [...new Set([deletedRow.former_machine_key, ...(backupRows.results ?? []).map((r) => r.machine_key)].filter((k): k is string => Boolean(k)))];
  if (!machineKeys.length) return [];
  const originsByKey = new Map<string, string[]>();
  if (keys) {
    for (const row of backupRows.results ?? []) {
      const facts = await manifestOf(keys, row);
      if (!facts?.projectKey) continue;
      const list = originsByKey.get(row.machine_key) ?? [];
      list.push(facts.projectKey);
      originsByKey.set(row.machine_key, list);
    }
  }
  const out: string[] = [];
  for (const mk of machineKeys) {
    const projects = await confirmedProjectKeys(env, userId, deletedRow.project_origin, originsByKey.get(mk) ?? []);
    if (!projects.size) continue;
    const mainIds = [...await mainFolderIdSet(projects)];
    const rows = (await env.DB.prepare(`
      select * from cloud_lane_backups
      where user_id = ? and machine_key = ?
        and lane_id in (select value from json_each(?))
        and deleted_lane_id is not null and deleted_lane_id <> ? and upload_id is not null
    `).bind(userId, mk, JSON.stringify(mainIds), laneId).all<BackupRow>()).results ?? [];
    for (const row of rows) {
      const facts = keys ? await manifestOf(keys, row) : null;
      if (facts?.ignoredOf) continue;
      if (facts && isOtherProject(facts.projectKey, projects)) continue;
      out.push(`${row.machine_key}/${row.lane_id}`);
    }
  }
  return out;
}

/**
 * Before permanently removing `laneId`'s deleted backups: any shared main-folder copy held under `deleted_lane_id = laneId`
 * is atomically returned to live (if a live/kept sibling exists on that key) or transferred to the next recoverable
 * deleted sibling (so undo of that sibling retains it and the last sibling deterministically removes it).
 */
async function handOffSharedMainCopies(env: CloudEnv, userId: string, laneId: string, deletedAt: number, now: number): Promise<void> {
  const ownIgnored = (await copyIdsOf(laneId)).ignored;
  const rows = (await env.DB.prepare(
    "select * from cloud_lane_backups where user_id = ? and deleted_lane_id = ? and substr(lane_id, 1, ?) = ? and lane_id <> ? and upload_id is not null",
  ).bind(userId, laneId, IGNORED_FILES_ID_PREFIX.length, IGNORED_FILES_ID_PREFIX, ownIgnored).all<BackupRow>()).results ?? [];
  if (!rows.length) return;
  const [keys, deletedRow] = await Promise.all([
    userKeys(env, userId, now),
    env.DB.prepare("select project_origin from cloud_deleted_lanes where user_id = ? and lane_id = ? and deleted_at = ?")
      .bind(userId, laneId, deletedAt).first<{ project_origin: string | null }>(),
  ]);
  const indexes = new Map<string, KeyIndex>();
  const removingGuard = "exists (select 1 from cloud_deleted_lanes r where r.user_id = cloud_lane_backups.user_id and r.lane_id = cloud_lane_backups.deleted_lane_id and r.deleted_at = ? and r.removing_at is not null)";
  const cutoff = now - CLOUD_DELETED_LANE_KEEP_MS;
  for (const row of rows) {
    const facts = keys ? await manifestOf(keys, row) : null;
    if (facts?.ignoredOf) continue;
    let index = indexes.get(row.machine_key);
    if (!index) {
      index = await indexKey(env, userId, row.machine_key, now, { keys });
      indexes.set(row.machine_key, index);
    }
    const projects = await confirmedProjectKeys(env, userId, facts?.projectKey ?? deletedRow?.project_origin);
    const guard = siblingGuardOf(index, laneId, projects, new Set(), new Set([row.lane_id]));
    const deletedSiblings = matchingDeletedSiblings(index, laneId, projects);
    const unrelatedDeleted = index.deletedLanes
      .filter((d) => d.laneId !== laneId && d.projectOrigin != null && isOtherProject(d.projectOrigin, projects))
      .map((d) => siblingToken(row.machine_key, d.laneId, d.projectOrigin!));
    const unrelatedTokens = JSON.stringify([...new Set([...guard.provenUnrelated, ...unrelatedDeleted])]);
    const candidates = JSON.stringify(deletedSiblings);
    const transferMatch = `d.user_id = cloud_lane_backups.user_id and d.lane_id <> ? and d.removing_at is null and d.deleted_at > ?
      and (d.lane_id in (select value from json_each(?))
        or (d.former_machine_key = cloud_lane_backups.machine_key
          and (d.project_origin is null or (d.former_machine_key || '/' || d.lane_id || '/' || d.project_origin) not in (select value from json_each(?)))))`;
    // 1. Release back to live if any live computer, kept lane, or live backup (other than proven unrelated siblings) needs it.
    // 2. Otherwise transfer ownership to the best still-recoverable deleted sibling (including any that moved to deleted concurrently).
    await env.DB.batch([
      env.DB.prepare(`
        update cloud_lane_backups set deleted_lane_id = null
        where user_id = ? and machine_key = ? and lane_id = ? and deleted_lane_id = ? and ${removingGuard}
          and (not (${RETIRED_KEY_SQL}) or not (${NO_CONCURRENT_SIBLING_SQL}) or not (${NO_LIVE_SIBLING_BACKUP_SQL}))
      `).bind(userId, row.machine_key, row.lane_id, laneId, deletedAt, null, null, ...noConcurrentSiblingBinds(laneId, guard.provenUnrelated, null), JSON.stringify(guard.excludedLiveBackups)),
      env.DB.prepare(`
        update cloud_lane_backups set deleted_lane_id = (
          select d.lane_id from cloud_deleted_lanes d where ${transferMatch}
          order by d.deleted_at desc, d.lane_id asc limit 1
        )
        where user_id = ? and machine_key = ? and lane_id = ? and deleted_lane_id = ? and ${removingGuard}
          and exists (select 1 from cloud_deleted_lanes d where ${transferMatch})
      `).bind(laneId, cutoff, candidates, unrelatedTokens, userId, row.machine_key, row.lane_id, laneId, deletedAt, laneId, cutoff, candidates, unrelatedTokens),
    ]);
  }
}

/** The kept copies of a deleted lane, for good. Only while the removal that began for its delete at `deletedAt` still stands (`deletedLanes.ts`). */
export async function deleteBackupsOfDeletedLane(env: CloudEnv, userId: string, laneId: string, deletedAt: number, now = Date.now()): Promise<void> {
  await handOffSharedMainCopies(env, userId, laneId, deletedAt, now);
  await removeCopies(env, userId, {
    why: "person",
    sql: `deleted_lane_id = ? and exists (select 1 from cloud_deleted_lanes d
      where d.user_id = cloud_lane_backups.user_id and d.lane_id = cloud_lane_backups.deleted_lane_id and d.deleted_at = ? and d.removing_at is not null)`,
    binds: [laneId, deletedAt],
  });
}

/** What the kept copies of each deleted lane hold, by lane. */
export async function workOfDeletedLanes(env: CloudEnv, userId: string, now: number): Promise<Map<string, { commits: number; files: number; bytes: number }>> {
  const [rows, keys] = await Promise.all([
    env.DB.prepare("select * from cloud_lane_backups where user_id = ? and deleted_lane_id is not null").bind(userId).all<BackupRow>(),
    userKeys(env, userId, now),
  ]);
  const work = new Map<string, { commits: number; files: number; bytes: number }>();
  for (const row of rows.results ?? []) {
    const facts = await manifestOf(keys, row);
    const sum = work.get(row.deleted_lane_id!) ?? { commits: 0, files: 0, bytes: 0 };
    work.set(row.deleted_lane_id!, {
      commits: sum.commits + (facts?.commits ?? 0),
      files: sum.files + (facts?.files ?? 0),
      bytes: sum.bytes + row.bundle_bytes + row.patch_bytes,
    });
  }
  return work;
}
