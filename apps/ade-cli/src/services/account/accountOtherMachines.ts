import type { AdeAccountMachinesResult } from "../../../../desktop/src/shared/types/account";
import { AccountMachineDirectoryService } from "./accountMachineDirectoryService";
import { readLocalAccountMachineKey } from "./accountMachineSignOut";

/** A good answer is reused this long: a quit's looks come seconds apart. */
const OTHER_MACHINES_ANSWER_TTL_MS = 60_000;
/** The whole read, sign-in refresh included, gives up after this and counts as unknown. */
const OTHER_MACHINES_DEADLINE_MS = 5_000;

/**
 * The account's machines other than this one in a directory answer: 0 only
 * for a good list that names this machine and nothing else. null for any
 * other answer, when this machine's key is unknown, or when the list leaves
 * this machine out: a signed-in machine is always on its account's list, so
 * a list without it (an empty or partial reply the parser turned into `[]`)
 * proves nothing. Machines the person forgot are not counted: they hid them
 * from the account's list.
 */
export function countOtherAccountMachines(
  listed: Pick<AdeAccountMachinesResult, "state" | "machines">,
  localMachineKey: string | null,
): number | null {
  if (listed.state !== "ok") return null;
  const local = localMachineKey?.trim().toLowerCase();
  if (!local) return null;
  const others = listed.machines.filter((machine) => machine.machineKey.trim().toLowerCase() !== local).length;
  return others === listed.machines.length ? null : others;
}

/**
 * Reads how many other machines the signed-in account has, for the brain's
 * clean idle exit (`brainCleanIdleExit.ts`). Read only: it never prunes saved
 * targets or pairings. A good answer is reused for a minute for the same
 * account; an unknown one (no machine key, a directory error, the deadline)
 * is never reused, so it holds the brain and is asked again at the gate's slow
 * recheck. Throws only what the directory read throws.
 */
export function createAccountOtherMachinesReader(args: {
  account: ConstructorParameters<typeof AccountMachineDirectoryService>[0];
  secretsDir: string;
  directoryBaseUrl: () => string | null;
}): () => Promise<number | null> {
  let answer: { at: number; userId: string | null; count: number } | null = null;
  return async () => {
    const userId = args.account.getStatus().userId ?? null;
    const now = Date.now();
    if (answer && answer.userId === userId && now - answer.at < OTHER_MACHINES_ANSWER_TTL_MS) return answer.count;
    answer = null;
    const localKey = readLocalAccountMachineKey(args.secretsDir);
    if (!localKey) return null;
    const directory = new AccountMachineDirectoryService(args.account, {
      directoryBaseUrl: args.directoryBaseUrl,
      localMachineKey: () => localKey,
      skipLocalTargetPrune: true,
    });
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const listed = await Promise.race([
      directory.listMachines({ timeoutMs: OTHER_MACHINES_DEADLINE_MS }),
      new Promise<null>((resolve) => {
        deadline = setTimeout(() => resolve(null), OTHER_MACHINES_DEADLINE_MS);
        deadline.unref?.();
      }),
    ]).finally(() => clearTimeout(deadline));
    // The account changed while the directory answered: that list is not this account's.
    if (!listed || (args.account.getStatus().userId ?? null) !== userId) return null;
    const count = countOtherAccountMachines(listed, localKey);
    if (count != null) answer = { at: now, userId, count };
    return count;
  };
}
