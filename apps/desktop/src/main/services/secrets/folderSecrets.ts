import fs from "node:fs";
import path from "node:path";
import { resolveAdeLayout } from "../../../shared/adeLayout";
import type { RepositoryKeys } from "../../../shared/repositoryAliases";
import { errorMessage } from "../../../shared/runtimeErrors";
import { writeFileAtomic } from "../state/durableFile";
import type { ProjectSecretPasswords, ProjectSecretServiceOptions } from "./projectSecretService";

/** Under the project's `.ade/secrets`: this folder had secrets while it had no remote, seen by these accounts. */
const FOLDER_MARK_FILE = "folder-secrets.json";
/** How long a move that failed waits, and how long a look at the mark is trusted. */
const FOLDER_MARK_RECHECK_MS = 60_000;

type FolderMark = { accounts: string[] };

/**
 * The secrets of a folder with no remote, for when it gets its first one.
 *
 * Such a folder keeps its secrets under its path, and its repository's key is
 * another one. The secrets follow the folder to its repository (`move`), and
 * until then reads look under both keys (`readKeys`). Another computer of the
 * account can have another project at the same path, so only a folder that was
 * seen with secrets and no remote takes them along: it says so in its own
 * `.ade/secrets`.
 */
export function createFolderSecrets({ projectRoot, getPasswordService, passwords, scopes, logger }: {
  projectRoot: string;
  getPasswordService: ProjectSecretServiceOptions["getPasswordService"];
  /** The service that reads use, also in a process that does not own the project. */
  passwords: () => ProjectSecretPasswords;
  /** The project's keys now. */
  scopes: () => RepositoryKeys;
  logger: ProjectSecretServiceOptions["logger"];
}) {
  /** This folder's key while it has no remote. */
  const folderScope = `path:${path.resolve(projectRoot)}`;
  const folderMarkPath = (): string => path.join(resolveAdeLayout(projectRoot).secretsDir, FOLDER_MARK_FILE);
  let folderMark: { read: FolderMark | null; at: number } | null = null;
  let isUnreadableNoted = false;
  const readFolderMark = (): FolderMark | null => {
    if (folderMark && Date.now() - folderMark.at < FOLDER_MARK_RECHECK_MS) return folderMark.read;
    let read: FolderMark | null = null;
    try {
      const parsed = JSON.parse(fs.readFileSync(folderMarkPath(), "utf8")) as { accounts?: unknown };
      read = { accounts: Array.isArray(parsed?.accounts) ? parsed.accounts.filter((id): id is string => typeof id === "string") : [] };
    } catch (error) {
      // No mark, or one that can't be read: the folder's secrets stay under its path.
      if ((error as NodeJS.ErrnoException | null)?.code !== "ENOENT" && !isUnreadableNoted) {
        isUnreadableNoted = true;
        logger?.warn?.("project_secret.folder_mark_unreadable", { error: errorMessage(error) });
      }
    }
    folderMark = { read, at: Date.now() };
    return read;
  };
  const writeFolderMark = (mark: FolderMark | null): void => {
    const file = folderMarkPath();
    if (mark) {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      writeFileAtomic(file, `${JSON.stringify(mark)}\n`, { mode: 0o600 });
    } else fs.rmSync(file, { force: true });
    folderMark = { read: mark, at: Date.now() };
  };

  /** While this folder has no remote: note that it has secrets of its own. Only the runtime that owns the project does. */
  const noteFolderSecrets = (): void => {
    const service = getPasswordService?.();
    if (!service) return;
    const account = service.accountUserId();
    const mark = readFolderMark();
    if (mark && (!account || mark.accounts.includes(account))) return;
    if (!service.entriesSnapshot().some((entry) => entry.projectScope === folderScope)) return;
    try {
      writeFolderMark({ accounts: [...(mark?.accounts ?? []), ...(account ? [account] : [])] });
    } catch (error) {
      logger?.warn?.("project_secret.folder_mark_failed", { error: errorMessage(error) });
    }
  };

  /** The keys a read takes values from: the repository's, then the folder's own until its secrets moved. */
  const readKeys = (): readonly string[] => {
    const { own, read } = scopes();
    if (own === folderScope) {
      noteFolderSecrets();
      return read;
    }
    const mark = readFolderMark();
    const account = passwords().accountUserId();
    return mark && (!account || mark.accounts.includes(account)) ? [...read, folderScope] : read;
  };

  let folderRetryAt = 0;
  /**
   * Files the folder's secrets under its repository, once. A name the
   * repository already has keeps the repository's value, on the account and
   * here. A secret stays in its own place: this computer's never goes to the
   * account, and an account's never to another (an account that is not signed
   * in now moves its own when it is). The caller runs it one at a time with deletes.
   */
  const move = async (): Promise<void> => {
    const service = getPasswordService?.() ?? null;
    const mark = service ? readFolderMark() : null;
    if (!service || !mark || Date.now() < folderRetryAt) return;
    try {
      const keys = scopes();
      if (keys.own === folderScope) return;
      // Its other addresses can hold these names: wait until they are known.
      // Reads give the folder's values until then.
      if (!keys.aliasesKnown && keys.own.startsWith("repo:github.com/")) return;
      const account = service.accountUserId();
      const ownAccount = Boolean(account && mark.accounts.includes(account));
      // Signed out, what the repository has on that account is not known.
      if (!account && mark.accounts.length > 0) return;
      if (account && !ownAccount && !service.entriesSnapshot().some((entry) => entry.deviceOnly && entry.projectScope === folderScope)) return;
      if (!(await service.status()).enabled) return;
      if (account) await service.sync();
      if (service.accountUserId() !== account) return;
      const result = await service.refileSecrets({ from: folderScope, to: keys.write, taken: [...keys.read, ...keys.unproven], account: ownAccount });
      const waiting = mark.accounts.filter((id) => id !== account);
      writeFolderMark(waiting.length > 0 ? { accounts: waiting } : null);
      logger?.info?.("project_secret.folder_secrets_moved", result);
    } catch (error) {
      folderRetryAt = Date.now() + FOLDER_MARK_RECHECK_MS;
      logger?.warn?.("project_secret.folder_move_failed", { error: errorMessage(error) });
    }
  };

  return { readKeys, hasMark: () => readFolderMark() !== null, move };
}
