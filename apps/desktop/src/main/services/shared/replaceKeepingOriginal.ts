import path from "node:path";
import { loadKoffi } from "./lazyPackages";
import { nonAsarFs } from "./nonAsarFs";

// Node's replacing rename discards whatever was there at the instant of the
// rename. A retry needs those actual bytes, even if a writer won the last race.
export class ReplacementRefused extends Error {}

type Replace = (target: string, staged: string) => string;
let replace: Replace | undefined;

function platformReplace(): Replace {
  const koffi = loadKoffi();
  if (process.platform === "win32") {
    const replaceFile = koffi.load("kernel32.dll").func("__stdcall", "ReplaceFileW", "int",
      ["str16", "str16", "str16", "uint32", "void *", "void *"]);
    return (target, staged) => {
      const backup = staged + ".original";
      if (!replaceFile(path.toNamespacedPath(target), path.toNamespacedPath(staged),
        path.toNamespacedPath(backup), 0, null, null)) {
        // ERROR_UNABLE_TO_MOVE_REPLACEMENT_2 can leave the original at the
        // backup name. Never clobber a file that has since claimed the path.
        if (nonAsarFs.existsSync(backup)) {
          try {
            nonAsarFs.linkSync(backup, target);
          } catch {
            throw new Error("The original could not be restored.");
          }
        }
        throw new ReplacementRefused("Windows couldn’t safely replace the file. Your edits are still open.");
      }
      return backup;
    };
  }
  const libc = koffi.load(null);
  // RENAME_SWAP on Darwin and RENAME_EXCHANGE on Linux are both 2.
  const swap = process.platform === "darwin"
    ? libc.func("renamex_np", "int", ["str", "str", "uint"])
    : libc.func("renameat2", "int", ["int", "str", "int", "str", "uint"]);
  return (target, staged) => {
    const result = process.platform === "darwin" ? swap(staged, target, 2) : swap(-100, staged, -100, target, 2);
    if (result !== 0) throw new ReplacementRefused("This volume couldn’t safely exchange files. Your edits are still open.");
    return staged;
  };
}

/** Swap absolute paths on the same volume and return the name holding the displaced file. */
export function replaceKeepingOriginal(target: string, staged: string): string {
  replace ??= platformReplace();
  return replace(target, staged);
}
