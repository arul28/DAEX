/**
 * One file from the owner's phone into this computer's inbox, in small ordered
 * chunks over the sync socket, so input and video keep moving between them.
 *
 * The host checks the caller, the private session and the lease before each
 * call here. A transfer belongs to one lease holder, lives only in memory, one
 * for each session, and is dropped when that control ends: an interrupted
 * transfer leaves nothing on disk. The last chunk saves the file.
 */
import { randomBytes } from "node:crypto";
import type { Logger } from "../../../../desktop/src/main/services/logging/logger";
import {
  MACHINE_DESKTOP_ERROR_CODES as CODES,
  MACHINE_DESKTOP_FILE_CHUNK_BYTES as CHUNK_BYTES,
  MACHINE_DESKTOP_FILE_MAX_BYTES as MAX_BYTES,
  type MachineDesktopFileBegin,
  type MachineDesktopFileProgress,
} from "../../../../desktop/src/shared/types/machineDesktop";
import { machineDesktopInboxName, type MachineDesktopInbox } from "./machineDesktopInbox";
import { fail } from "./machineDesktopInput";

const STALE_MS = 30 * 1000;
const STARTS_PER_MINUTE = 20;

type Transfer = {
  id: string;
  holderId: string;
  name: string;
  data: Buffer;
  received: number;
  lastChunkMs: number;
};

/** The call's session and lease holder, and whether that holder still controls the session. */
export type MachineDesktopFileOwner = { sessionId: string; holderId: string; stillAllowed: () => boolean };

export function createMachineDesktopFileSend(deps: {
  inbox: MachineDesktopInbox;
  now: () => number;
  logger: Pick<Logger, "info" | "warn">;
}) {
  const transfers = new Map<string, Transfer>();
  let starts: number[] = [];
  let saving = 0;

  const lost = (): never => fail(CODES.fileLost, "The file transfer was interrupted. Send the file again.");

  /** The transfer this call names, when it is this holder's. */
  const own = (owner: MachineDesktopFileOwner, payload: Record<string, unknown>): Transfer => {
    const transfer = transfers.get(owner.sessionId);
    if (!transfer || transfer.holderId !== owner.holderId || transfer.id !== payload.transferId) return lost();
    return transfer;
  };

  return {
    async begin(owner: MachineDesktopFileOwner, payload: Record<string, unknown>): Promise<MachineDesktopFileBegin> {
      const name = machineDesktopInboxName(payload.name);
      const size = payload.size;
      if (typeof size !== "number" || !Number.isInteger(size) || size < 1) fail(CODES.invalidArgs, "The file is empty or has no size.");
      if (size > MAX_BYTES) fail(CODES.fileTooLarge, `A file can be at most ${MAX_BYTES / (1024 * 1024)} MB.`);
      const at = deps.now();
      starts = starts.filter((start) => at - start < 60_000);
      if (saving > 0 || starts.length >= STARTS_PER_MINUTE) fail(CODES.fileBusy, "The computer is busy with other files. Try again in a minute.");
      starts.push(at);
      transfers.delete(owner.sessionId);
      await deps.inbox.prepare(size);
      // Control may have moved while the disk answered.
      if (!owner.stillAllowed()) lost();
      const transfer: Transfer = {
        id: randomBytes(16).toString("hex"),
        holderId: owner.holderId,
        name,
        data: Buffer.alloc(size),
        received: 0,
        lastChunkMs: deps.now(),
      };
      transfers.set(owner.sessionId, transfer);
      return { transferId: transfer.id, chunkBytes: CHUNK_BYTES };
    },

    async chunk(owner: MachineDesktopFileOwner, payload: Record<string, unknown>): Promise<MachineDesktopFileProgress> {
      const transfer = own(owner, payload);
      const size = transfer.data.length;
      const expected = Math.min(CHUNK_BYTES, size - transfer.received);
      const encoded = payload.data;
      const fits = expected > 0
        && payload.offset === transfer.received
        && typeof encoded === "string"
        && encoded.length === Math.ceil(expected / 3) * 4;
      const bytes = fits ? Buffer.from(encoded, "base64") : null;
      // There is no resume: a chunk that does not fit ends the transfer.
      if (bytes?.length !== expected || bytes.toString("base64") !== encoded) {
        transfers.delete(owner.sessionId);
        return lost();
      }
      bytes.copy(transfer.data, transfer.received);
      transfer.received += expected;
      transfer.lastChunkMs = deps.now();
      if (transfer.received < size) return { received: transfer.received };

      saving += 1;
      try {
        const saved = await deps.inbox.save({
          name: transfer.name,
          data: transfer.data,
          stillAllowed: () => transfers.get(owner.sessionId) === transfer && owner.stillAllowed(),
        });
        deps.logger.info("machine_desktop.file_saved", { sessionId: owner.sessionId, bytes: size });
        return { received: size, saved };
      } catch (error) {
        deps.logger.warn("machine_desktop.file_not_saved", {
          sessionId: owner.sessionId, bytes: size, code: (error as { code?: unknown } | null)?.code ?? null,
        });
        throw error;
      } finally {
        saving -= 1;
        if (transfers.get(owner.sessionId) === transfer) transfers.delete(owner.sessionId);
      }
    },

    cancel(owner: MachineDesktopFileOwner, payload: Record<string, unknown>): { ok: true } {
      own(owner, payload);
      transfers.delete(owner.sessionId);
      return { ok: true };
    },

    /** Control of a session is now this holder's (null: nobody's); anyone else's transfer ends. */
    controlChanged(sessionId: string, holderId: string | null): void {
      if (transfers.get(sessionId)?.holderId !== holderId) transfers.delete(sessionId);
    },

    /** Frees a transfer whose phone went quiet. A save under way is not quiet. */
    sweep(): void {
      const at = deps.now();
      for (const [sessionId, transfer] of transfers) {
        if (transfer.received < transfer.data.length && at - transfer.lastChunkMs >= STALE_MS) transfers.delete(sessionId);
      }
    },
  };
}
