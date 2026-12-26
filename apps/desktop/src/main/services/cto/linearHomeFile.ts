import fs from "node:fs";
import path from "node:path";
import { decodeSharedConnectionState, type SharedConnection } from "../account/sharedConnection";
import { findProjectHome } from "../projects/projectHome";
import { isEnoentError, isRecord } from "../shared/utils";
import { writeFileAtomic } from "../state/durableFile";

/** The two credential services on one computer. Each has its own store of the project's connection. */
export const LINEAR_STORES = ["desktop", "brain"] as const;
export type LinearStoreName = (typeof LINEAR_STORES)[number];

export type LinearHomeFileFailure = (operation: string, detail: unknown) => void;

/**
 * One small record about a project's Linear connection, kept over a restart in
 * the project's folder in DAEX's own home: that one is there while the
 * project's drive is away. The desktop app and the brain can read each other's.
 * Never a token. Without that folder the record is only in memory.
 */
export function createLinearHomeFile<T extends object>(args: {
  projectRoot: string;
  name: string;
  decode: (value: Record<string, unknown>) => T | null;
  onFailure: LinearHomeFileFailure;
}) {
  /** What the disk did not take. */
  let unsaved: T | null = null;
  const filePath = (): string | null => {
    const home = findProjectHome(args.projectRoot);
    return home && path.join(home, args.name);
  };

  return {
    read(): T | null {
      const file = unsaved ? null : filePath();
      if (!file) return unsaved;
      try {
        const value = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
        return isRecord(value) && value.v === 1 ? args.decode(value) : null;
      } catch (error) {
        if (!isEnoentError(error)) args.onFailure("home_file_read", error);
        return null;
      }
    },
    /** Only when the disk says so. A record that can't be read now can still be there. */
    isGone(): boolean {
      const file = unsaved ? null : filePath();
      if (!file) return false;
      try {
        fs.statSync(file);
        return false;
      } catch (error) {
        return isEnoentError(error);
      }
    },
    save(value: T): void {
      unsaved = value;
      const file = filePath();
      if (!file) return;
      try {
        writeFileAtomic(file, `${JSON.stringify({ v: 1, ...value })}\n`, { mode: 0o600 });
        unsaved = null;
      } catch (error) {
        args.onFailure("home_file_save", error);
      }
    },
    clear(): void {
      unsaved = null;
      const file = filePath();
      if (!file) return;
      try {
        fs.rmSync(file, { force: true });
      } catch (error) {
        args.onFailure("home_file_clear", error);
      }
    },
  };
}

type HomeFileArgs = { projectRoot: string; onFailure: LinearHomeFileFailure };

/**
 * How far a sign-in to Linear made in one store came on its way to the account
 * (`SharedConnection`). `userId` is null when nobody was known at the sign-in.
 */
export type LinearSignInNote = Omit<SharedConnection, "userId"> & { userId: string | null };

export function createLinearSignInNote(args: HomeFileArgs & { store: LinearStoreName }) {
  return createLinearHomeFile<LinearSignInNote>({
    ...args,
    name: `linear-sign-in.${args.store}.json`,
    decode: ({ userId, at, ...rest }) => (typeof at === "number" && (userId === null || typeof userId === "string")
      ? { userId, at, ...decodeSharedConnectionState(rest) }
      : null),
  });
}

/**
 * The account whose connection this computer removed last, until the account
 * has one again. A sign-in that still waits came after that removal, because a
 * disconnect ends the ones before it. No time can say so: the account gives the
 * removal its own, which can be later than the sign-in.
 */
export function createLinearDoneRemoval(args: HomeFileArgs) {
  return createLinearHomeFile<{ userId: string }>({
    ...args,
    name: "linear-done-removal.json",
    decode: ({ userId }) => (typeof userId === "string" ? { userId } : null),
  });
}

/** A disconnect that this store could not save, so it can still hold the connection. */
export function createLinearUnsavedDisconnect(args: HomeFileArgs & { store: LinearStoreName }) {
  return createLinearHomeFile<{ at: number }>({
    ...args,
    name: `linear-disconnect.${args.store}.json`,
    decode: ({ at }) => (typeof at === "number" ? { at } : null),
  });
}
