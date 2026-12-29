import { BRAND } from "../../../shared/brand";
import { legacyAttachmentCapMessage } from "../../../shared/chatAttachmentLimits";
import {
  isImageAttachmentPath,
  type AgentChatFileRef,
  type ChatAttachmentStagingMode,
  type DraftEntry,
  type OpenProjectBinding,
} from "../../../shared/types";
import { readAttachmentImageDataUrl } from "../../lib/attachmentImage";
import { base64ToBytes } from "../../lib/base64";
import {
  normalizeImageAttachmentFilename,
  readAttachmentStagingMode,
} from "./chatAttachmentStaging";
import { noChatMachineError, withChatPin } from "./chatMachinePin";
import {
  attachmentMachine,
  draftAttachmentSource,
  rememberAttachmentMachine,
} from "./draftAttachmentSources";
import { isPortableDraftAttachment } from "./draftAttachmentTransfer";
import {
  attachmentName,
  base64FromDataUrl,
  draftAttachmentCount,
  draftAttachments,
  draftAttachmentsUnavailable,
  isDraftableAttachment,
  sameAttachment,
} from "./draftsFormat";
import { isHeldAttachmentPath } from "./heldChatAttachments";

export type DraftImageStagingApi = Pick<
  Window["ade"]["agentChat"],
  "getAttachmentStagingMode" | "stageFileAttachment" | "stageBrowserAttachment" | "saveTempAttachment"
>;

export type DraftImageClaimPreflightApi = DraftImageStagingApi & Pick<
  Window["ade"]["agentChat"],
  "getImageDataUrl"
>;

export type PreflightClaimedDraftAttachmentsOptions = {
  attachments: readonly AgentChatFileRef[];
  operationBinding: OpenProjectBinding | null;
  api?: DraftImageClaimPreflightApi;
  readStagingMode?: (
    pin: OpenProjectBinding | null | undefined,
    api?: Pick<Window["ade"]["agentChat"], "getAttachmentStagingMode"> | null,
  ) => Promise<ChatAttachmentStagingMode>;
  shouldContinue?: () => boolean;
};

export type PreflightClaimedDraftAttachmentsResult = {
  /** Original colliding path -> newly staged distinct immutable path on `operationBinding`. */
  resolvedPaths: ReadonlyMap<string, string>;
};

export type ResolvedClaimedDraftAttachments =
  | { ok: true; attachments: AgentChatFileRef[] }
  | { ok: false; reason: string };

export type ConfirmCreatedDraftAttachmentsOptions = {
  expectedAttachments: readonly AgentChatFileRef[];
  created: DraftEntry;
  operationBinding: OpenProjectBinding | null;
  /** A legacy host may omit schedule fields from its reply. */
  scheduled?: boolean;
  /** Original row id when duplicating/saving-as-new so rollback can never delete the source row. */
  sourceEntryId?: string | null;
  /** Only the original local project may allow cleanup across account changes. */
  canRollback?: () => boolean;
  /** Optional drafts API override (defaults to `window.ade.agentChat.drafts`). */
  draftsApi?: Pick<Window["ade"]["agentChat"]["drafts"], "delete">;
  /** Optional user-facing message thrown when the runtime did not preserve the expected images. */
  failureMessage?: string;
};

export type PrepareDraftAttachmentsOptions = {
  attachments: readonly AgentChatFileRef[];
  operationBinding: OpenProjectBinding | null;
  api?: DraftImageStagingApi;
  readImage?: (
    path: string,
    pin: OpenProjectBinding | null | undefined,
  ) => Promise<{ dataUrl: string }>;
  readStagingMode?: (
    pin: OpenProjectBinding | null | undefined,
    api?: Pick<Window["ade"]["agentChat"], "getAttachmentStagingMode"> | null,
  ) => Promise<ChatAttachmentStagingMode>;
  /**
   * Called before and after every async boundary. Return `false` to abort
   * quietly (resolving `null`), or throw to surface cancellation. Also drives
   * retry-safe browser upload cancellation and retry eligibility.
   */
  shouldContinue?: () => boolean;
};

const STAGED_UUID_OR_HASH_BASENAME_RE =
  /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{32})\.[a-z0-9]{1,16}$/i;
const WINDOWS_DRIVE_PATH_RE = /^[A-Za-z]:[\\/]/;
const UNC_PATH_RE = /^(?:\\\\|\/\/)/;
const FILE_GONE_DOM_ERRORS: ReadonlySet<string> = new Set(["NotFoundError", "NotReadableError"]);
const IMAGE_CAP_MESSAGE = legacyAttachmentCapMessage("Image");
const CONFLICT_LARGE_REMOTE_MESSAGE =
  "This draft contains a large image whose path conflicts with another machine and cannot be copied on this host. Close or send the other machine's draft first.";
const CONFLICT_UNRESOLVABLE_MESSAGE =
  "This draft shares an image path with another machine and could not be safely copied. Close or send the other machine's draft first.";
const CONFLICT_AFTER_CLAIM_MESSAGE =
  "This draft shares an image path with another machine and was returned to Drafts. Close or send the other machine's draft, then open it again.";

function isAbsoluteLocalPath(filePath: string): boolean {
  const trimmed = filePath.trim();
  if (!trimmed || UNC_PATH_RE.test(trimmed)) return false;
  return trimmed.startsWith("/") || WINDOWS_DRIVE_PATH_RE.test(trimmed);
}

function normalizePosixSlashes(value: string): string {
  const unified = value.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  if (unified.startsWith("/private/var/") || unified.startsWith("/private/tmp/")) {
    return unified.slice("/private".length);
  }
  return unified;
}

/**
 * True only when `filePath` is an immutable UUID/hash image already staged
 * directly under `operationBinding`'s project `.daex/attachments` or
 * `.ade/attachments` folder — never an arbitrary mutable user or repo file.
 */
export function isAlreadyStagedProjectImagePath(
  filePath: string,
  operationBinding: OpenProjectBinding | null,
): boolean {
  if (!operationBinding?.rootPath || isHeldAttachmentPath(filePath)) return false;
  if (!isAbsoluteLocalPath(filePath) || !isAbsoluteLocalPath(operationBinding.rootPath)) return false;
  const normalizedFile = normalizePosixSlashes(filePath);
  const normalizedRoot = normalizePosixSlashes(operationBinding.rootPath);
  const caseFold = WINDOWS_DRIVE_PATH_RE.test(operationBinding.rootPath);
  const fileForCompare = caseFold ? normalizedFile.toLowerCase() : normalizedFile;
  const rootForCompare = caseFold ? normalizedRoot.toLowerCase() : normalizedRoot;
  let relative: string | null = null;
  for (const dirName of [".daex", ".ade"] as const) {
    const prefix = `${rootForCompare}/${dirName}/attachments/`;
    if (fileForCompare.startsWith(prefix)) {
      relative = normalizedFile.slice(prefix.length);
      break;
    }
  }
  if (!relative || relative.includes("/") || relative.includes("..")) return false;
  return STAGED_UUID_OR_HASH_BASENAME_RE.test(relative) && isImageAttachmentPath(relative);
}

function dataUrlMimeType(dataUrl: string): string | null {
  const match = /^data:([^;,]+)[;,]/i.exec(dataUrl);
  return match ? match[1]!.trim().toLowerCase() : null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error ?? "");
}

function isImageSizeCapError(error: unknown): boolean {
  return errorMessage(error).includes(IMAGE_CAP_MESSAGE);
}

function isCopyActionUnavailableError(error: unknown): boolean {
  const message = errorMessage(error);
  return /unknown action|unsupported action|copyTempAttachment.*unavailable|method not found/i.test(message);
}

function isMissingLocalSourceError(error: unknown): boolean {
  const message = errorMessage(error);
  return /ENOENT|no such file|does not exist|Attachment path is not allowed/i.test(message);
}

function isUnreadableBrowserFileError(error: unknown): boolean {
  const name = error && typeof error === "object" && "name" in error
    ? String((error as { name?: unknown }).name ?? "")
    : "";
  return FILE_GONE_DOM_ERRORS.has(name);
}

function requireStagedPath(result: { path?: unknown } | null | undefined): string {
  const stagedPath = typeof result?.path === "string" ? result.path.trim() : "";
  if (!stagedPath) {
    throw new Error("The connected runtime did not return a path for the attached image.");
  }
  return stagedPath;
}

/**
 * True when opening `filePath` on `operationBinding` would collide with
 * another machine's remembered ownership or an unowned cached source in this
 * window (e.g. a stale staged source or an entry whose machine record was
 * evicted). Never returns true for ordinary uncached paths or paths already
 * owned by `operationBinding`.
 */
export function hasClaimedAttachmentPathConflict(
  filePath: string,
  operationBinding: OpenProjectBinding | null,
): boolean {
  if (!operationBinding || isHeldAttachmentPath(filePath)) return false;
  const knownOwner = attachmentMachine(filePath);
  if (knownOwner) return knownOwner.key !== operationBinding.key;
  return draftAttachmentSource(filePath) !== null;
}

/**
 * Preflight before destructive `drafts.claim`: ONLY when one or more local
 * image paths collide with another machine or an unowned cached source, stage a
 * distinct immutable copy using ONLY `operationBinding`'s explicitly pinned
 * file (never another machine or a cached renderer source). Ordinary non-
 * colliding reopens issue zero RPCs. Fails visibly before `claim` if a conflict
 * cannot be resolved (including >10 MiB remote copies unsupported on the host).
 */
export async function preflightClaimedDraftAttachments(
  options: PreflightClaimedDraftAttachmentsOptions,
): Promise<PreflightClaimedDraftAttachmentsResult | null> {
  const {
    attachments,
    operationBinding,
    api = window.ade.agentChat,
    readStagingMode = readAttachmentStagingMode,
    shouldContinue,
  } = options;
  const checkContinue = (): boolean => (shouldContinue ? shouldContinue() : true);
  const isStillCurrent = (): boolean => {
    try {
      return checkContinue();
    } catch {
      return false;
    }
  };

  if (!checkContinue()) return null;
  const conflictingPaths: string[] = [];
  const seen = new Set<string>();
  for (const attachment of attachments) {
    if (attachment.type !== "image" || isPortableDraftAttachment(attachment)) continue;
    if (seen.has(attachment.path)) continue;
    if (hasClaimedAttachmentPathConflict(attachment.path, operationBinding)) {
      seen.add(attachment.path);
      conflictingPaths.push(attachment.path);
    }
  }
  if (conflictingPaths.length === 0) {
    return { resolvedPaths: new Map() };
  }
  if (!operationBinding) {
    throw noChatMachineError();
  }

  const stagingMode = await readStagingMode(operationBinding, api);
  if (!checkContinue()) return null;

  const resolvedPaths = new Map<string, string>();
  for (const originalPath of conflictingPaths) {
    if (!checkContinue()) return null;
    let distinctPath: string | null = null;

    // 1. Local copy-mode host: copy directly from this machine's disk up to 50 MiB.
    if (
      stagingMode.mode === "copy"
      && isAbsoluteLocalPath(originalPath)
      && typeof api.stageFileAttachment === "function"
    ) {
      try {
        const copied = await withChatPin(operationBinding, (chatPin) => api.stageFileAttachment({
          sourcePath: originalPath,
          filename: attachmentName(originalPath),
        }, chatPin));
        if (!checkContinue()) return null;
        distinctPath = requireStagedPath(copied);
      } catch (copyError) {
        if (!checkContinue()) return null;
        if (!isCopyActionUnavailableError(copyError)) throw copyError;
      }
    }

    // 2. Remote/web or old local daemon: read strictly from `operationBinding`'s
    //    pinned runtime (never `readAttachmentImageDataUrl` / cached sources / A),
    //    then stage a distinct immutable copy on `operationBinding`.
    if (!distinctPath) {
      if (typeof api.getImageDataUrl !== "function") {
        throw new Error(CONFLICT_UNRESOLVABLE_MESSAGE);
      }
      let dataUrl: string;
      try {
        ({ dataUrl } = await withChatPin(operationBinding, (chatPin) => api.getImageDataUrl(originalPath, chatPin)));
      } catch (readError) {
        if (!checkContinue()) return null;
        if (isImageSizeCapError(readError)) {
          throw new Error(CONFLICT_LARGE_REMOTE_MESSAGE);
        }
        throw readError;
      }
      if (!checkContinue()) return null;

      const base64 = base64FromDataUrl(dataUrl);
      const mimeType = dataUrlMimeType(dataUrl) || "image/png";
      const filename = normalizeImageAttachmentFilename(attachmentName(originalPath), mimeType);

      if (stagingMode.mode === "chunked" && typeof api.stageBrowserAttachment === "function") {
        const file = new File([base64ToBytes(base64)], filename, { type: mimeType });
        const uploaded = await withChatPin(operationBinding, (chatPin) => api.stageBrowserAttachment!({
          file,
          filename,
          cancelled: () => !isStillCurrent(),
          canRetry: isStillCurrent,
        }, chatPin));
        if (!checkContinue()) return null;
        distinctPath = requireStagedPath(uploaded);
      } else {
        const saved = await withChatPin(operationBinding, (chatPin) => api.saveTempAttachment({
          data: base64,
          filename,
        }, chatPin));
        if (!checkContinue()) return null;
        distinctPath = requireStagedPath(saved);
      }
    }

    if (distinctPath === originalPath || hasClaimedAttachmentPathConflict(distinctPath, operationBinding)) {
      throw new Error(CONFLICT_UNRESOLVABLE_MESSAGE);
    }
    resolvedPaths.set(originalPath, distinctPath);
  }

  return { resolvedPaths };
}

/**
 * Recheck actual claimed attachments after `drafts.claim` against preflighted
 * copies and current window ownership/source state. Returns `{ ok: false }` if
 * any claimed path still conflicts (e.g. draft changed before claim or a new
 * conflict appeared while `claim` was in flight) so the caller can restore the
 * plain claimed draft without mutating composer or global machine state.
 */
export function resolveClaimedDraftAttachmentsForComposer(args: {
  attachments: readonly AgentChatFileRef[];
  operationBinding: OpenProjectBinding | null;
  preflightResolvedPaths: ReadonlyMap<string, string>;
}): ResolvedClaimedDraftAttachments {
  const { attachments, operationBinding, preflightResolvedPaths } = args;
  const resolved: AgentChatFileRef[] = [];
  for (const attachment of attachments) {
    if (attachment.type !== "image" || isPortableDraftAttachment(attachment)) {
      resolved.push(attachment);
      continue;
    }
    const targetPath = preflightResolvedPaths.get(attachment.path) ?? attachment.path;
    if (hasClaimedAttachmentPathConflict(targetPath, operationBinding)) {
      return { ok: false, reason: CONFLICT_AFTER_CLAIM_MESSAGE };
    }
    resolved.push(targetPath === attachment.path ? attachment : { ...attachment, path: targetPath });
  }
  return { ok: true, attachments: resolved };
}

/**
 * Validate and forward a saved draft's attachments for `duplicate(entry, text?)`
 * ("Duplicate" and "Save as new draft") without re-uploading, round-tripping
 * bytes, or consulting renderer path caches (so another machine's open
 * composer at the same path string is never trusted or mutated).
 *
 * Refuses missing machine bindings, foreign/unavailable/incomplete attachment
 * lists, non-durable `ade-held:` paths, and unsupported/malformed attachments
 * before `drafts.create` runs so draft content and held edits stay intact.
 */
export function prepareSavedDraftAttachmentsForDuplicate(
  entry: DraftEntry,
  operationBinding: OpenProjectBinding | null,
): AgentChatFileRef[] {
  if (!operationBinding) {
    throw noChatMachineError();
  }
  const attachments = draftAttachments(entry);
  if (
    draftAttachmentsUnavailable(entry)
    || (typeof entry.attachmentCount === "number" && entry.attachmentCount > attachments.length)
  ) {
    throw new Error("These images live on the machine where this draft was made. Connect to that machine to copy it.");
  }
  const validated: AgentChatFileRef[] = [];
  for (const attachment of attachments) {
    if (!isDraftableAttachment(attachment)) {
      throw new Error("This draft contains an unsupported attachment and could not be copied.");
    }
    if (attachment.type === "image") {
      if (!attachment.path.trim() || isHeldAttachmentPath(attachment.path)) {
        throw new Error("This draft contains an image that was not saved to this computer and could not be copied.");
      }
    } else if (attachment.type === "image-url" && !attachment.url.trim()) {
      throw new Error("This draft contains an invalid image link and could not be copied.");
    }
    validated.push(attachment);
  }
  return validated;
}

/**
 * Verify that `created` preserved every expected attachment (1-to-1 multiset
 * match so duplicate paths like `[P, P]` require both entries, and local
 * images cannot be marked unavailable).
 */
export function areDraftAttachmentsConfirmed(
  expected: readonly AgentChatFileRef[],
  created: DraftEntry,
): boolean {
  if (expected.length === 0) return true;
  const expectsLocalImages = expected.some((attachment) => attachment.type === "image");
  if (expectsLocalImages && created.attachmentsAvailable === false) return false;
  const confirmed = draftAttachments(created);
  if (confirmed.length < expected.length || draftAttachmentCount(created) < expected.length) {
    return false;
  }
  const matched = new Array<boolean>(confirmed.length).fill(false);
  for (const want of expected) {
    const index = confirmed.findIndex((candidate, at) => !matched[at] && sameAttachment(candidate, want));
    if (index < 0) return false;
    matched[index] = true;
  }
  return true;
}

export class DraftImageSaveError extends Error {
  constructor(message: string, readonly rollbackConfirmed: boolean) {
    super(message);
  }
}

/** Only clean up the new copy. An unconfirmed deletion can leave a scheduled send armed. */
export async function confirmOrRollbackCreatedDraftAttachments(
  options: ConfirmCreatedDraftAttachmentsOptions,
): Promise<DraftEntry> {
  const {
    expectedAttachments,
    created,
    operationBinding,
    sourceEntryId = null,
    canRollback,
    draftsApi = window.ade.agentChat.drafts,
    failureMessage = `The connected ${BRAND.NAME} runtime could not preserve the attached images. Your draft content was kept.`,
  } = options;
  if (areDraftAttachmentsConfirmed(expectedAttachments, created)) {
    return created;
  }
  const allowRollback = canRollback ? canRollback() : true;
  let removed = false;
  if (allowRollback && operationBinding && created.id && created.id !== sourceEntryId) {
    try {
      removed = (await withChatPin(operationBinding, (chatPin) => draftsApi.delete({ id: created.id }, chatPin))) === true;
    } catch {
      // The host may have received the delete. Never repeat the mutation.
    }
  }
  if (removed) throw new DraftImageSaveError(failureMessage, true);
  const warning = options.scheduled || created.status === "scheduled"
    ? "This message may still send without all its images. Check Drafts and cancel the incomplete send before scheduling again."
    : `${failureMessage} Check Drafts for an incomplete copy before saving again.`;
  throw new DraftImageSaveError(warning, false);
}

/**
 * Record the machine that owns a newly accepted claimed draft image so later
 * transfers, moves, and ownership checks do not treat it as ownerless. Call
 * only after the entire attachment batch is accepted; never overwrites another
 * machine's owner or binds an unowned stale cached source.
 */
export function rememberClaimedDraftAttachmentMachine(
  attachment: AgentChatFileRef,
  operationBinding: OpenProjectBinding | null,
): void {
  if (!operationBinding || attachment.type !== "image" || isPortableDraftAttachment(attachment)) return;
  if (hasClaimedAttachmentPathConflict(attachment.path, operationBinding)) return;
  if (!attachmentMachine(attachment.path)) {
    rememberAttachmentMachine(attachment.path, operationBinding);
  }
}

/**
 * Stage a composer's draftable images onto `operationBinding` before calling
 * `drafts.create`, using only existing host-side copy / HTTP upload / retry-safe
 * browser chunked APIs:
 * - Desktop local (`mode: "copy"`): host-side `stageFileAttachment` (`copyTempAttachment`)
 *   up to 50 MiB for already-staged and local files without base64 round-trips.
 * - Desktop remote (`mode: "upload"`): streams 10–50 MiB local files via HTTP
 *   `stageFileAttachment`, falling back to `saveTempAttachment` for byte sources.
 * - Web (`mode: "chunked"`): stages browser `File`s and read/held bytes through
 *   `stageBrowserAttachment` (retry-safe `savePrivateTempAttachment` with
 *   `uploadId` for <=512 KiB and chunked `finish`-idempotent upload up to 50 MiB).
 * - Already-staged 10–50 MiB UUID attachments reopened on remote/web without a
 *   local source are verified by the host's `stat()` size-cap error before reuse;
 *   missing files and arbitrary mutable >10 MiB paths always fail visibly.
 */
export async function prepareDraftAttachmentsForSave(
  options: PrepareDraftAttachmentsOptions,
): Promise<AgentChatFileRef[] | null> {
  const {
    attachments,
    operationBinding,
    api = window.ade.agentChat,
    readImage = readAttachmentImageDataUrl,
    readStagingMode = readAttachmentStagingMode,
    shouldContinue,
  } = options;
  const checkContinue = (): boolean => (shouldContinue ? shouldContinue() : true);
  const isStillCurrent = (): boolean => {
    try {
      return checkContinue();
    } catch {
      return false;
    }
  };

  if (!checkContinue()) return null;
  if (attachments.length === 0) return [];
  if (!operationBinding) {
    throw noChatMachineError();
  }
  if (attachments.every((attachment) => attachment.type === "image-url")) {
    return [...attachments];
  }

  const stagingMode = await readStagingMode(operationBinding, api);
  if (!checkContinue()) return null;

  const storedAttachments: AgentChatFileRef[] = [];
  for (const attachment of attachments) {
    if (!checkContinue()) return null;
    if (attachment.type === "image-url") {
      storedAttachments.push(attachment);
      continue;
    }

    const isHeld = isHeldAttachmentPath(attachment.path);
    const knownOwner = isHeld ? null : attachmentMachine(attachment.path);
    if (knownOwner && operationBinding && knownOwner.key !== operationBinding.key) {
      throw new Error("Finish moving the draft's images to the selected machine before saving.");
    }
    const source = isHeld ? null : draftAttachmentSource(attachment.path);

    // 1. Desktop local: prefer host-side copy up to 50 MiB for already-staged
    //    or local files so images never round-trip through the 10 MiB base64 cap.
    if (stagingMode.mode === "copy" && !isHeld && typeof api.stageFileAttachment === "function") {
      const localSourcePath = isAbsoluteLocalPath(attachment.path)
        ? attachment.path
        : source?.kind === "local" && isAbsoluteLocalPath(source.sourcePath)
          ? source.sourcePath
          : null;
      if (localSourcePath) {
        try {
          const copied = await withChatPin(operationBinding, (chatPin) => api.stageFileAttachment({
            sourcePath: localSourcePath,
            filename: attachmentName(localSourcePath),
          }, chatPin));
          if (!checkContinue()) return null;
          storedAttachments.push({ path: requireStagedPath(copied), type: "image" });
          continue;
        } catch (copyError) {
          if (!checkContinue()) return null;
          if (!isCopyActionUnavailableError(copyError)) throw copyError;
        }
      }
    }

    // 2. Desktop remote direct HTTP: stream local disk files up to 50 MiB.
    if (
      stagingMode.mode === "upload"
      && !isHeld
      && source?.kind === "local"
      && isAbsoluteLocalPath(source.sourcePath)
      && typeof api.stageFileAttachment === "function"
    ) {
      try {
        const uploaded = await withChatPin(operationBinding, (chatPin) => api.stageFileAttachment({
          sourcePath: source.sourcePath,
          filename: source.filename,
        }, chatPin));
        if (!checkContinue()) return null;
        storedAttachments.push({ path: requireStagedPath(uploaded), type: "image" });
        continue;
      } catch (uploadError) {
        if (!checkContinue()) return null;
        if (!isMissingLocalSourceError(uploadError)) throw uploadError;
      }
    }

    // 3. Web chunked/retry-safe path: stage retained browser Files up to 50 MiB
    //    directly without base64 inflation or duplicated writes on lost replies.
    if (
      stagingMode.mode === "chunked"
      && !isHeld
      && source?.kind === "browser"
      && typeof api.stageBrowserAttachment === "function"
    ) {
      try {
        const filename = normalizeImageAttachmentFilename(source.filename, source.file.type);
        const uploaded = await withChatPin(operationBinding, (chatPin) => api.stageBrowserAttachment!({
          file: source.file,
          filename,
          cancelled: () => !isStillCurrent(),
          canRetry: isStillCurrent,
        }, chatPin));
        if (!checkContinue()) return null;
        storedAttachments.push({ path: requireStagedPath(uploaded), type: "image" });
        continue;
      } catch (browserError) {
        if (!checkContinue()) return null;
        if (!isUnreadableBrowserFileError(browserError)) throw browserError;
      }
    }

    // 4. Bytes fallback: read image bytes (or verify an already-staged >10 MiB
    //    immutable UUID attachment on remote/web where readImageFile stat() proved
    //    it exists on the target host).
    let dataUrl: string;
    try {
      ({ dataUrl } = await readImage(attachment.path, operationBinding));
    } catch (readError) {
      if (!checkContinue()) return null;
      if (
        !isHeld
        && isImageSizeCapError(readError)
        && isAlreadyStagedProjectImagePath(attachment.path, operationBinding)
      ) {
        storedAttachments.push({ path: attachment.path, type: "image" });
        continue;
      }
      throw readError;
    }
    if (!checkContinue()) return null;

    const base64 = base64FromDataUrl(dataUrl);
    const mimeType = dataUrlMimeType(dataUrl) || "image/png";
    const filename = normalizeImageAttachmentFilename(attachmentName(attachment.path), mimeType);

    if (stagingMode.mode === "chunked" && typeof api.stageBrowserAttachment === "function") {
      const file = new File([base64ToBytes(base64)], filename, { type: mimeType });
      const uploaded = await withChatPin(operationBinding, (chatPin) => api.stageBrowserAttachment!({
        file,
        filename,
        cancelled: () => !isStillCurrent(),
        canRetry: isStillCurrent,
      }, chatPin));
      if (!checkContinue()) return null;
      storedAttachments.push({ path: requireStagedPath(uploaded), type: "image" });
      continue;
    }

    // Legacy base64 / desktop remote bytes: single-shot saveTempAttachment
    // (never blind-retried at the renderer layer to avoid duplicated writes).
    const saved = await withChatPin(operationBinding, (chatPin) => api.saveTempAttachment({
      data: base64,
      filename,
    }, chatPin));
    if (!checkContinue()) return null;
    storedAttachments.push({ path: requireStagedPath(saved), type: "image" });
  }

  return storedAttachments;
}
