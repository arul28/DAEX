import { Worker } from "node:worker_threads";
import { SECRET_TOKEN_PATTERNS, containsSecretToken } from "../../../shared/secretTokenShapes";
import { codedError } from "../../../shared/codedError";
import { runGit } from "./git";

const MAX_LIST_BYTES = 128 * 1024 * 1024;
const MAX_BATCH_CONTENT_BYTES = 64 * 1024 * 1024;

export const MAX_ARTIFACT_FILE_BYTES = 31 * 1024 * 1024;

/** Yield between complete objects after this much scan time, so a large batch cannot starve the main thread. */
const OBJECT_SCAN_YIELD_BUDGET_MS = 16;

const SECRET_FILE_NAME_PATTERN =
  /^(?:.*\/)?(?:\.env(?:\.[^/]+)?|id_(?:rsa|ed25519|ecdsa|dsa)|.*\.(?:pem|key|p12|pfx|p8|jks|keystore)|credentials\.json|service[-_]account[^/]*\.json|\.npmrc|\.pypirc|\.netrc|\.envrc|\.git-credentials|\.aws\/credentials|[^/]*\.tfvars(?:\.json)?|\.kube\/config|(?:[^/]*\.)?kubeconfig(?:\.ya?ml)?)$/i;

const SAFE_ENV_EXAMPLE_PATTERN = /(?:^|\/)\.env\.(?:example|sample|template)$/i;

export function isIgnoredAutoSavePath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  return normalized === ".ade"
    || normalized.startsWith(".ade/")
    || normalized === ".daex"
    || normalized.startsWith(".daex/");
}

export function isSecretFileName(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, "/");
  if (SAFE_ENV_EXAMPLE_PATTERN.test(normalized)) return false;
  return SECRET_FILE_NAME_PATTERN.test(normalized);
}

/** A private key's header with key data after it, for a file with no footer. The header alone is common in source code. */
const PRIVATE_KEY_BLOCK_PATTERN = /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY(?: BLOCK)?-----\s+[A-Za-z0-9+/=:,\s-]{40}/;
/** An npm password or token in the file itself, not a reference to a variable. */
const NPMRC_CREDENTIAL_PATTERN = /(?:_authToken|_auth|_password)\s*=\s*(?!\$\{|\s)\S/;

/**
 * Whether a file's text holds a secret. PowerShell writes UTF-16, where a NUL
 * between the letters hides a key from every pattern, so the text is checked
 * without its NUL bytes too. Not only without them: in a binary file a NUL can
 * be what separates a key from the bytes before it.
 */
export function containsSecretContent(text: string): boolean {
  const matches = (value: string) => containsSecretToken(value) || PRIVATE_KEY_BLOCK_PATTERN.test(value);
  return matches(text) || (text.includes("\0") && matches(text.replaceAll("\0", "")));
}

/** Large blobs are decoded and matched on a worker so one file cannot freeze the main loop. */
const SECRET_SCAN_OFF_THREAD_BYTES = 1024 * 1024;
const SECRET_SCAN_IDLE_MS = 30_000;

const SECRET_SCAN_WORKER_SOURCE = String.raw`
  const { parentPort, workerData } = require("node:worker_threads");
  const patterns = workerData.patterns.map(({ source, flags }) => new RegExp(source, flags));
  const privateKey = new RegExp(workerData.privateKey.source, workerData.privateKey.flags);
  const npmrcCredential = new RegExp(workerData.npmrcCredential.source, workerData.npmrcCredential.flags);
  const matches = (text) => patterns.some((pattern) => {
    pattern.lastIndex = 0;
    return pattern.test(text);
  }) || privateKey.test(text);
  const contains = (text, npmrc) => {
    if (matches(text)) return true;
    const hasNul = text.includes("\0");
    const stripped = hasNul ? text.replaceAll("\0", "") : text;
    if (hasNul && matches(stripped)) return true;
    return Boolean(npmrc) && npmrcCredential.test(stripped);
  };
  parentPort.on("message", ({ id, bytes, npmrc }) => {
    const text = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("utf8");
    parentPort.postMessage({ id, found: contains(text, npmrc) });
  });
`;

/**
 * One worker for large-blob secret scans, started on demand and retired when
 * idle. A worker failure falls back to the sync scan in containsSecretContentAsync.
 */
class SecretContentScanner {
  private worker: Worker | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (found: boolean) => void; reject: (error: Error) => void }>();
  private idleTimer: ReturnType<typeof setTimeout> | null = null;

  scan(bytes: Buffer, npmrc = false): Promise<boolean> {
    const worker = this.ensureWorker();
    if (!worker) return Promise.reject(new Error("Secret scan worker unavailable."));
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const id = this.nextId++;
    return new Promise<boolean>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      if (this.idleTimer) {
        clearTimeout(this.idleTimer);
        this.idleTimer = null;
      }
      try {
        worker.ref();
        worker.postMessage({ id, bytes: copy, npmrc }, [copy.buffer]);
      } catch (cause) {
        const error = cause instanceof Error ? cause : new Error(String(cause));
        this.pending.delete(id);
        reject(error);
        this.failWorker(worker, error);
      }
    });
  }

  private ensureWorker(): Worker | null {
    if (this.worker) return this.worker;
    let worker: Worker;
    try {
      worker = new Worker(SECRET_SCAN_WORKER_SOURCE, {
        eval: true,
        workerData: {
          patterns: SECRET_TOKEN_PATTERNS.map(({ source, flags }) => ({ source, flags })),
          privateKey: { source: PRIVATE_KEY_BLOCK_PATTERN.source, flags: PRIVATE_KEY_BLOCK_PATTERN.flags },
          npmrcCredential: { source: NPMRC_CREDENTIAL_PATTERN.source, flags: NPMRC_CREDENTIAL_PATTERN.flags },
        },
      });
    } catch {
      return null;
    }
    worker.unref();
    worker.on("message", (message: { id?: unknown; found?: unknown }) => {
      if (typeof message?.id !== "number") return;
      const request = this.pending.get(message.id);
      if (!request) return;
      this.pending.delete(message.id);
      request.resolve(message.found === true);
      if (this.pending.size === 0) {
        worker.unref();
        this.scheduleIdle(worker);
      }
    });
    worker.on("error", (error) => this.failWorker(worker, error instanceof Error ? error : new Error(String(error))));
    worker.on("messageerror", (error) => this.failWorker(
      worker,
      error instanceof Error ? error : new Error("Secret scan worker message failed."),
    ));
    worker.on("exit", (code) => {
      if (this.worker !== worker) return;
      this.failWorker(worker, new Error(`Secret scan worker exited (${code}).`));
    });
    this.worker = worker;
    return worker;
  }

  private failWorker(worker: Worker, error: Error): void {
    if (this.worker !== worker) return;
    this.worker = null;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const request of pending) request.reject(error);
    void worker.terminate().catch(() => undefined);
  }

  private scheduleIdle(worker: Worker): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.worker !== worker || this.pending.size > 0) return;
      this.worker = null;
      void worker.terminate().catch(() => undefined);
    }, SECRET_SCAN_IDLE_MS);
    this.idleTimer.unref?.();
  }
}

const secretContentScanner = new SecretContentScanner();

function containsSecretContentWithNpmrc(text: string, npmrc: boolean): boolean {
  if (containsSecretContent(text)) return true;
  return npmrc && NPMRC_CREDENTIAL_PATTERN.test(text.includes("\0") ? text.replaceAll("\0", "") : text);
}

/** {@link containsSecretContent} (and optional npmrc credentials) over a blob, off the main loop when large. */
export async function containsSecretContentAsync(content: Buffer, npmrc = false): Promise<boolean> {
  if (content.byteLength < SECRET_SCAN_OFF_THREAD_BYTES) {
    return containsSecretContentWithNpmrc(content.toString("utf8"), npmrc);
  }
  try {
    return await secretContentScanner.scan(content, npmrc);
  } catch {
    return containsSecretContentWithNpmrc(content.toString("utf8"), npmrc);
  }
}

/**
 * The content of each Git object in `oids`, read with one `git cat-file --batch`
 * for each `maxBatchBytes`. Each object is visited alone, so two files that
 * each hold half of a pattern never read as one secret.
 */
export async function forEachGitObject(
  cwd: string,
  oids: readonly string[],
  visit: (oid: string, content: Buffer | "too_large") => void | Promise<void>,
  { maxObjectBytes = MAX_ARTIFACT_FILE_BYTES, maxBatchBytes = MAX_BATCH_CONTENT_BYTES } = {},
): Promise<void> {
  if (!oids.length) return;
  const failed = () => new Error("Cannot inspect the files for secrets.");
  const sizes = await runGit(["cat-file", "--batch-check=%(objectname) %(objectsize)"], {
    cwd, env: { GIT_NO_REPLACE_OBJECTS: "1" }, timeoutMs: 60_000, stdin: oids.join("\n") + "\n", maxOutputBytes: MAX_LIST_BYTES,
  });
  if (sizes.exitCode !== 0 || sizes.stdoutTruncated) throw failed();
  if (sizes.stdout.trimEnd().split("\n").length !== oids.length) throw failed();
  const batches: Array<{ oids: string[]; bytes: number }> = [];
  for (const line of sizes.stdout.split("\n").filter(Boolean)) {
    const [oid, sizeText] = line.split(" ");
    const size = Number(sizeText);
    if (!oid || !Number.isFinite(size)) throw failed();
    if (size >= maxObjectBytes) {
      await visit(oid, "too_large");
      continue;
    }
    // The header line and the newline after each blob count too.
    const bytes = size + 128;
    const last = batches.at(-1);
    if (last && last.bytes + bytes <= maxBatchBytes) {
      last.oids.push(oid);
      last.bytes += bytes;
    } else batches.push({ oids: [oid], bytes });
  }
  for (const batch of batches) {
    const result = await runGit(["cat-file", "--batch"], {
      cwd, env: { GIT_NO_REPLACE_OBJECTS: "1" }, timeoutMs: 120_000, stdin: batch.oids.join("\n") + "\n", rawStdout: true, maxOutputBytes: batch.bytes,
    });
    const output = result.stdoutBuffer;
    if (result.exitCode !== 0 || result.stdoutTruncated || !output) throw failed();
    let at = 0;
    let scanStartedAt = performance.now();
    for (let index = 0; index < batch.oids.length; index += 1) {
      if (index > 0 && performance.now() - scanStartedAt >= OBJECT_SCAN_YIELD_BUDGET_MS) {
        // Between complete objects only: one object's content stays checked in one turn.
        await new Promise<void>((resolve) => setImmediate(resolve));
        scanStartedAt = performance.now();
      }
      const oid = batch.oids[index]!;
      const lineEnd = output.indexOf(10, at);
      const size = Number(output.toString("latin1", at, lineEnd).split(" ")[2]);
      if (lineEnd < 0 || !Number.isFinite(size) || lineEnd + 1 + size > output.length) throw failed();
      await visit(oid, output.subarray(lineEnd + 1, lineEnd + 1 + size));
      at = lineEnd + size + 2;
    }
  }
}

/**
 * Names that can hold a secret but usually do not: committed defaults, public
 * certificates, Keynote files and npm settings. Their content decides.
 */
const CONTENT_DECIDES_NAME_PATTERN =
  /(?:^|\/)(?:\.env\.(?:development|dev|test|testing|ci|example|sample|template|dist|defaults?)|\.npmrc|debug\.keystore|[^/]*\.(?:key|pem|p8))$/i;
// Only inspect objects reachable from branches and tags. In particular a private
// save must never enter either the publish payload or the public preflight.
export async function checkGitHistory(cwd: string, mode: "private" | "public" | "autosave", tips?: string[]) {
  const checked = async (args: string[], stdin?: string) => {
    const result = await runGit(args, { cwd, stdin, env: { GIT_NO_REPLACE_OBJECTS: "1" }, timeoutMs: 60_000, maxOutputBytes: 128 * 1024 * 1024 });
    if (result.exitCode !== 0 || result.stdoutTruncated) throw new Error("Could not inspect all outgoing Git objects. Retry publishing.");
    return result.stdout;
  };
  const revisions = tips ? ["--stdin"] : ["--branches", "--tags"];
  const revisionInput = tips ? tips.join("\n") + "\n" : undefined;
  const objects = await checked(["rev-list", "--objects", ...revisions], revisionInput);
  const ids: string[] = [];
  const pathById = new Map<string, string>();
  for (const line of objects.split("\n").filter(Boolean)) {
    if (!/^[a-f0-9]{40}(?: |$)/.test(line)) throw new Error("Invalid Git object listing.");
    const id = line.slice(0, 40);
    const file = line.slice(41);
    ids.push(id);
    pathById.set(id, file);
  }
  if (!ids.length) return;
  /** The commit that added an object, as ` (commit abc1234)`. Empty when Git can't say (a change made in a merge). */
  const addedIn = async (id: string) => {
    const log = await runGit(["log", "--format=%h", "--find-object=" + id, ...revisions], {
      cwd, stdin: revisionInput, timeoutMs: 60_000, maxOutputBytes: 1024 * 1024,
    });
    const commit = log?.exitCode === 0 && !log.stdoutTruncated ? log.stdout.trim().split(/\r?\n/).at(-1) : "";
    return commit ? ` (commit ${commit})` : "";
  };
  const refuse = (message: string) => codedError(message, "secret_detected_public_publish");
  const info = await checked(["cat-file", "--batch-check"], ids.join("\n") + "\n");
  const lines = info.trimEnd().split("\n");
  if (lines.length !== ids.length) throw new Error("Incomplete Git object listing.");
  const typeById = new Map<string, string>();
  const allTypes = new Map<string, string>();
  for (const [index, line] of lines.entries()) {
    const [id, type, size] = line.trim().split(" ");
    if (!id || id !== ids[index] || !type || !size || !/^\d+$/.test(size)) throw new Error("Cannot read outgoing Git object.");
    if (type === "blob" && Number(size) > 100 * 1024 * 1024) {
      throw codedError(`Remove '${pathById.get(id)}'${await addedIn(id)} from Git history before publishing. GitHub takes files up to 100 MB.`, "file_too_large_for_github");
    }
    allTypes.set(id, type);
    // A key pasted in a commit or tag message is as public as one in a file.
    if (type !== "tree") typeById.set(id, type);
  }
  if (mode === "private") return;

  // rev-list names an object only once. Walk changed entries against every
  // parent (including roots), so a copy or rename of a known blob is checked
  // under every new path. Never treat a tree or gitlink as a file.
  const commits = [...typeById].filter(([, type]) => type === "commit").map(([id]) => id);
  const npmrc = new Set<string>();
  const checkPath = async (id: string, file: string) => {
    pathById.set(id, file);
    if (/(?:^|\/)\.npmrc$/i.test(file)) npmrc.add(id);
    if (isSecretFileName(file) && (mode === "autosave" || !CONTENT_DECIDES_NAME_PATTERN.test(file))) {
      throw refuse("'" + file + "'" + await addedIn(id) + " can hold a secret. Remove it from Git history, or publish to a private repository.");
    }
  };
  for (let offset = 0; offset < commits.length; offset += 512) {
    const entries = (await checked(["diff-tree", "--stdin", "--root", "-m", "-r", "--no-renames",
      "--raw", "--no-abbrev", "--no-commit-id", "--diff-filter=AMT", "-z"], commits.slice(offset, offset + 512).join("\n") + "\n")).split("\0");
    for (let i = 0; i < entries.length - 1; i += 2) {
      const [, mode, , oid] = entries[i]!.split(" ");
      const file = entries[i + 1];
      if (!mode || !oid || !file) throw new Error("Invalid outgoing tree entry.");
      if (mode !== "160000") await checkPath(oid, file);
    }
  }
  // Tags (or explicit tips) pointing straight at a tree bypass commit diffs;
  // screen every blob in those standalone trees with NUL-delimited ls-tree.
  const standaloneTrees = new Set<string>();
  const tagAndTipRoots = new Set<string>([
    ...(tips ?? []),
    ...[...typeById].filter(([, type]) => type === "tag").map(([id]) => id),
  ]);
  if (!tips) {
    const refTips = await checked(["for-each-ref", "--format=%(objectname)", "refs/heads", "refs/tags"]);
    for (const refOid of refTips.split(/\r?\n/).filter(Boolean)) tagAndTipRoots.add(refOid);
  }
  const peeledInputs = [...tagAndTipRoots].map((id) => (allTypes.get(id) === "tree" ? id : `${id}^{}`));
  if (peeledInputs.length) {
    const peeled = await checked(["cat-file", "--batch-check=%(objectname) %(objecttype)"], peeledInputs.join("\n") + "\n");
    for (const line of peeled.split(/\r?\n/).filter(Boolean)) {
      const [peeledId, peeledType] = line.trim().split(" ");
      if (peeledId && peeledType === "tree") standaloneTrees.add(peeledId);
    }
  }
  for (const treeId of standaloneTrees) {
    const entries = (await checked(["ls-tree", "-r", "-z", treeId])).split("\0").filter(Boolean);
    for (const entry of entries) {
      const tab = entry.indexOf("\t");
      if (tab < 0) throw new Error("Invalid outgoing tree entry.");
      const [entryMode, entryType, oid] = entry.slice(0, tab).split(" ");
      const file = entry.slice(tab + 1);
      if (!entryMode || !entryType || !oid || !file) throw new Error("Invalid outgoing tree entry.");
      if (entryType === "blob" && entryMode !== "160000") await checkPath(oid, file);
    }
  }
  let found: string | null = null;
  await forEachGitObject(cwd, [...typeById.keys()], async (id, content) => {
    if (content === "too_large") throw new Error("Cannot inspect this Git object.");
    if (found) return;
    if (await containsSecretContentAsync(content, npmrc.has(id))) found = id;
  }, { maxObjectBytes: 100 * 1024 * 1024 + 1, maxBatchBytes: 8 * 1024 * 1024 });
  if (found) {
    const type = typeById.get(found);
    const where = type === "blob" ? `'${pathById.get(found)}'${await addedIn(found)}`
      : `The message of ${type} ${String(found).slice(0, 7)}`;
    throw refuse(`${where} contains a secret. Remove it from Git history and replace the key before you publish publicly.`);
  }
}
