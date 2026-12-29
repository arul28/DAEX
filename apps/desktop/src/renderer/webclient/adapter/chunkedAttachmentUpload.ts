import { bytesToBase64 } from "../../lib/base64";

/**
 * Raw byte ceiling per append command (512 KiB), and the most one upload has in
 * flight. The chat's saves and interrupts share the socket and wait behind these
 * bytes while their own reply timers run. With more queued on a slow uplink, a
 * save reports a timeout and is then applied anyway.
 */
export const CHUNKED_ATTACHMENT_BYTES = 524_288;
/** Maximum pipelined append RPCs kept in flight when advertised by the host. */
const MAX_CHUNKED_ATTACHMENT_WINDOW = 2;
const OFFSET_MISMATCH_CODE = "attachment_chunk_offset_mismatch";

type ChunkedAttachmentBeginResult = {
  uploadId: string;
  chunkBytes: number;
  maxBytes: number;
  maxInFlightChunks?: number;
};

type ChunkedAttachmentAppendResult = {
  uploadId: string;
  receivedBytes: number;
};

type UploadChunkedAttachmentPartsOptions = {
  file: Blob;
  filename: string;
  actions: { begin: string; append: string };
  check: () => void;
  write: <T>(action: string, args: Record<string, unknown>) => Promise<T>;
  abort: (uploadId: string) => void;
};

function isAttachmentChunkOffsetMismatchError(error: unknown): boolean {
  if (
    error
    && typeof error === "object"
    && "code" in error
    && (error as { code?: unknown }).code === OFFSET_MISMATCH_CODE
  ) {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /attachment chunk offset mismatch/i.test(message);
}

async function uploadAttempt(
  options: UploadChunkedAttachmentPartsOptions,
  forceSerial: boolean,
  onPipelined?: () => void,
): Promise<string> {
  const { file, filename, actions, check, write, abort } = options;
  const begun = await write<ChunkedAttachmentBeginResult>(actions.begin, {
    filename,
    totalBytes: file.size,
  });
  const { uploadId, chunkBytes, maxBytes } = begun;
  if (!uploadId) throw new Error("Missing attachment upload id.");

  const hostWindow = typeof begun.maxInFlightChunks === "number"
    && Number.isInteger(begun.maxInFlightChunks)
    && begun.maxInFlightChunks >= 2
      ? Math.min(begun.maxInFlightChunks, MAX_CHUNKED_ATTACHMENT_WINDOW)
      : 1;
  // Pass explicit byte offsets only to hosts that advertised offset-checked pipelining.
  const sendOffset = hostWindow >= 2;
  const windowSize = forceSerial || file.size <= CHUNKED_ATTACHMENT_BYTES ? 1 : hostWindow;
  // The window splits the ceiling; it does not multiply it.
  const appendBytes = CHUNKED_ATTACHMENT_BYTES / windowSize;
  if (windowSize > 1) onPipelined?.();

  try {
    if (file.size > maxBytes || chunkBytes < CHUNKED_ATTACHMENT_BYTES) {
      throw new Error("Incompatible attachment limits.");
    }

    type InFlightChunk = {
      end: number;
      promise: Promise<ChunkedAttachmentAppendResult>;
    };

    const inFlight: InFlightChunk[] = [];
    let nextOffset = 0;
    let acknowledgedBytes = 0;
    let hasError = false;
    let firstError: unknown = null;
    let rejectOnAnyError: ((error: unknown) => void) | null = null;
    const anyError = new Promise<never>((_, reject) => {
      rejectOnAnyError = reject;
    });
    // Prevent unhandled rejections if a second in-flight chunk fails before we await it.
    anyError.catch(() => {});

    const enqueueNext = async (): Promise<void> => {
      check();
      if (hasError) throw firstError;
      const offset = nextOffset;
      const end = Math.min(file.size, offset + appendBytes);
      const bytes = new Uint8Array(await file.slice(offset, end).arrayBuffer());
      check();
      if (hasError) throw firstError;
      if (bytes.byteLength !== end - offset) {
        throw new Error("Incomplete attachment chunk.");
      }
      const base64 = bytesToBase64(bytes);
      nextOffset = end;
      const args: Record<string, unknown> = sendOffset
        ? { uploadId, offset, base64 }
        : { uploadId, base64 };
      const promise = write<ChunkedAttachmentAppendResult>(actions.append, args);
      promise.catch((error) => {
        if (!hasError) {
          hasError = true;
          firstError = error;
          rejectOnAnyError?.(error);
        }
      });
      inFlight.push({ end, promise });
    };

    while (acknowledgedBytes < file.size) {
      while (!hasError && inFlight.length < windowSize && nextOffset < file.size) {
        await enqueueNext();
      }
      if (hasError) throw firstError;
      const oldest = inFlight.shift()!;
      const ack = await Promise.race([oldest.promise, anyError]);
      check();
      if (!ack || ack.uploadId !== uploadId || ack.receivedBytes !== oldest.end) {
        throw new Error("Incomplete attachment chunk.");
      }
      acknowledgedBytes = oldest.end;
    }

    return uploadId;
  } catch (error) {
    abort(uploadId);
    throw error;
  }
}

/**
 * Stages a file over chunked append RPCs, two half-size chunks at a time when
 * the host advertises offset-checked pipelining. If chunks ever arrive out of
 * order, the host aborts and unlinks the partial file, and this helper restarts
 * once in strict serial order after re-checking scope and cancellation.
 */
export async function uploadChunkedAttachmentParts(
  options: UploadChunkedAttachmentPartsOptions,
): Promise<string> {
  let pipelined = false;
  try {
    return await uploadAttempt(options, false, () => {
      pipelined = true;
    });
  } catch (error) {
    if (!pipelined || !isAttachmentChunkOffsetMismatchError(error)) throw error;
    options.check();
    return await uploadAttempt(options, true);
  }
}
