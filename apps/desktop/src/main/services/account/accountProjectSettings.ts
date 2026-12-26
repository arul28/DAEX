/**
 * The settings of a project that its account holds, while no computer that has
 * the project is on: how new lanes start, what their branches are called,
 * which template they get, the pull-request rows and the Jira projects.
 *
 * They are account settings filed under the repository, so this computer can
 * read and change them without a copy of the project. The rows and their rules
 * are the ones a computer with the project uses (`newLaneSettingsStore.ts`,
 * `projectConfigAccountKeys.ts`): the store works on the account's rows as they
 * are now, and what it writes goes to the account, one call at a time.
 *
 * - Only the app's own window reaches this (`shared/adeCloud/projectConnections.ts`).
 * - The project comes from the signed-in account's list, and each write names
 *   that account, so it never reaches another one.
 * - A lane template can hold keys that only the computer that saved it has. So
 *   the templates can be read and picked here, not edited.
 */
import os from "node:os";
import { AdeExpectedError } from "../../../shared/expectedError";
import { ACCOUNT_SCOPE_ALL } from "../../../shared/accountSettingsScope";
import type { AccountProjectConnectionAnswer, AccountProjectConnectionCall } from "../../../shared/adeCloud/projectConnections";
import { readAccountProjectSetting, type AccountProjectSettingKey, type AccountProjectSettingValues } from "../../../shared/adeCloud/projectSettings";
import { BRAND } from "../../../shared/brand";
import { isRecord } from "../../../shared/guards";
import { laneBranchSlug, renderLaneBranchPrefix } from "../../../shared/laneBranchName";
import type { NewLaneDefaultsPatch, NewLaneDefaultsSnapshot } from "../../../shared/types";
import { runGit } from "../git/git";
import { assertUsableBranchPattern, mergeNewLaneDefaults, replaceBranchNames } from "../lanes/laneBranchNaming";
import { hideLaneTemplateSecrets } from "../lanes/laneTemplateSecrets";
import { createNewLaneSettingsStore, type NewLaneSettingsStore } from "../lanes/newLaneSettingsStore";
import type { Logger } from "../logging/logger";
import type { AccountSettingsSyncService } from "./accountSettingsSync";
import { accountProjectCredentialKeys, type AccountProjectCredentialKeys } from "./integrationCredentialStorage";

/** The account's rows, as the new-lane store reads and writes them. */
type Rows = {
  get(scope: string, key: string): unknown;
  set(scope: string, key: string, value: unknown): boolean;
  remove(scope: string, key: string): boolean;
  list(scope: string): Array<{ key: string; value: unknown }>;
};
type Write = { scope: string; key: string; value?: unknown; removed?: true };

export function createAccountProjectSettings(deps: {
  settings: Pick<AccountSettingsSyncService, "list" | "set" | "remove" | "deletedKeys">;
  /** The account signed in now, or null. */
  accountUserId: () => string | null;
  logger?: Logger | null;
}) {
  const keysOf = (projectId: string): AccountProjectCredentialKeys => {
    const accountUserId = deps.accountUserId();
    if (!accountUserId) {
      throw new AdeExpectedError(`Sign in to your ${BRAND.NAME} account to see this project's settings.`, "user");
    }
    const keys = accountProjectCredentialKeys(projectId, accountUserId);
    if (!keys) {
      throw new AdeExpectedError(
        `Your ${BRAND.NAME} account has no GitHub or ${BRAND.NAME}-hosted repository for this project, so its settings are on the computer that has it.`,
        "user",
      );
    }
    return keys;
  };

  /** One call at a time: each starts from what the one before it saved. */
  let tail: Promise<unknown> = Promise.resolve();

  /** `work` on the account's rows as they are now; what it writes is sent when it ends. */
  const withRows = <T>(
    projectId: string,
    work: (rows: Rows, keys: AccountProjectCredentialKeys) => T | Promise<T>,
  ): Promise<T> => {
    const run = tail.then(async () => {
      const keys = keysOf(projectId);
      const held = new Map<string, Map<string, unknown>>();
      for (const scope of [...keys.proved, ACCOUNT_SCOPE_ALL]) {
        const listed = await deps.settings.list(scope);
        if (!listed.ok) throw new AdeExpectedError(listed.message, "environment");
        held.set(scope, new Map(listed.value.map((row) => [row.key, row.value])));
      }
      const writes: Write[] = [];
      const rowsAt = (scope: string): Map<string, unknown> => {
        let rows = held.get(scope);
        if (!rows) held.set(scope, rows = new Map());
        return rows;
      };
      const result = await work({
        get: (scope, key) => held.get(scope)?.get(key),
        set: (scope, key, value) => {
          rowsAt(scope).set(key, value);
          writes.push({ scope, key, value });
          return true;
        },
        remove: (scope, key) => {
          rowsAt(scope).delete(key);
          writes.push({ scope, key, removed: true });
          return true;
        },
        list: (scope) => [...(held.get(scope) ?? [])].map(([key, value]) => ({ key, value })),
      }, keys);
      const owner = { expectedAccountUserId: keys.accountUserId };
      for (const write of writes) {
        const saved = write.removed
          ? await deps.settings.remove(write.scope, write.key, owner)
          : await deps.settings.set(write.scope, write.key, write.value, owner);
        if (saved.ok) continue;
        deps.logger?.warn("account_project_settings.write_failed", { key: write.key, message: saved.message });
        throw new AdeExpectedError(`${BRAND.NAME} couldn't save this to your account. Try again.`, "environment");
      }
      return result;
    });
    tail = run.catch(() => undefined);
    return run;
  };

  const withNewLanes = <T>(projectId: string, work: (settings: NewLaneSettingsStore) => T | Promise<T>): Promise<{ result: T; snapshot: NewLaneDefaultsSnapshot }> =>
    withRows(projectId, async (rows, keys) => {
      const address = keys.proved[0]!;
      const settings = createNewLaneSettingsStore({
        store: rows,
        readOriginUrl: () => address.slice("repo:".length),
        // No computer with the project answers, so none has names of its own here.
        computer: () => null,
        legacy: () => ({}),
        logger: deps.logger,
      });
      const result = await work(settings);
      const user = await gitUserName();
      const defaults = settings.getDefaults();
      const branchNames = settings.getBranchNames();
      const snapshot: NewLaneDefaultsSnapshot = {
        defaults,
        scope: settings.scope(),
        // Empty: the account does not know it. It differs from null, a checkout on no branch.
        defaultBranch: keys.defaultBranch ?? "",
        primaryBranch: "",
        branchPrefix: renderLaneBranchPrefix(defaults.branchPattern, user),
        branchUser: laneBranchSlug(user) || null,
        ...(settings.branchPatternMovedFromOldDefault() ? { branchPatternMovedFromOldDefault: true } : {}),
        ...(branchNames ? { branchNames, startProjects: settings.startProjects() } : {}),
      };
      return { result, snapshot };
    });

  /** The first address that holds the row or its deletion wins, as on a computer with the project. */
  const readValues = (projectId: string): Promise<AccountProjectSettingValues> =>
    withRows(projectId, async (rows, keys) => {
      const read = async <K extends AccountProjectSettingKey>(key: K): Promise<AccountProjectSettingValues[K]> => {
        for (const scope of keys.proved) {
          const value = rows.get(scope, key);
          if (value !== undefined) return readAccountProjectSetting(key, value);
          if (keys.proved.length < 2) break;
          const deleted = await deps.settings.deletedKeys(scope);
          if (deleted.ok && deleted.value.some((row) => row.key === key)) break;
        }
        return readAccountProjectSetting(key, null);
      };
      return {
        "prs.transcriptGists": await read("prs.transcriptGists"),
        "prs.pollIntervalSeconds": await read("prs.pollIntervalSeconds"),
        "jira.projectKeys": await read("jira.projectKeys"),
      };
    });

  const templatesOf = (settings: NewLaneSettingsStore) => settings.getTemplates().map(hideLaneTemplateSecrets);

  const answer = async (call: AccountProjectConnectionCall): Promise<AccountProjectConnectionAnswer> => {
    const projectId = typeof call.projectId === "string" ? call.projectId.trim() : "";
    const args = isRecord(call.args) ? call.args : {};
    switch (`${call.domain}.${call.action}`) {
      case "lane.getNewLaneDefaults":
        return { handled: true, result: (await withNewLanes(projectId, () => undefined)).snapshot };
      case "lane.setNewLaneDefaults": {
        const patch = isRecord(args.defaults) ? args.defaults as NewLaneDefaultsPatch : undefined;
        const { snapshot } = await withNewLanes(projectId, (settings) => mergeNewLaneDefaults(settings, patch, {
          branchPattern: assertUsableBranchPattern,
          templateId: (id) => assertTemplate(settings, id),
        }));
        return { handled: true, result: snapshot };
      }
      case "lane.setComputerBranchNames": {
        const { snapshot } = await withNewLanes(projectId, (settings) => replaceBranchNames(settings, args, assertUsableBranchPattern));
        return { handled: true, result: snapshot };
      }
      case "lane.listTemplates":
        return { handled: true, result: (await withNewLanes(projectId, templatesOf)).result };
      case "lane.getDefaultTemplate": {
        // It can be a template in the project's own files, which the account does not see.
        return { handled: true, result: (await withNewLanes(projectId, (settings) => settings.getDefaults().templateId)).result };
      }
      case "lane.setDefaultTemplate": {
        const templateId = typeof args.templateId === "string" && args.templateId.trim() ? args.templateId.trim() : null;
        await withNewLanes(projectId, (settings) => {
          if (templateId) assertTemplate(settings, templateId);
          settings.setDefaults({ ...settings.getDefaults(), templateId });
        });
        return { handled: true, result: undefined };
      }
      case "account_project_settings.get":
        return { handled: true, result: await readValues(projectId) };
      case "account_project_settings.set": {
        const key = args.key;
        if (key !== "prs.transcriptGists" && key !== "prs.pollIntervalSeconds" && key !== "jira.projectKeys") {
          throw new AdeExpectedError("This setting is saved on a computer with the project.", "user");
        }
        const value = readAccountProjectSetting(key, args.value);
        if (value === null) throw new AdeExpectedError("This value can't be used.", "user");
        await withRows(projectId, (rows, keys) => {
          // An empty list is no choice: the row goes, at every address.
          if (Array.isArray(value) && value.length === 0) {
            for (const scope of keys.proved) if (rows.get(scope, key) !== undefined) rows.remove(scope, key);
          } else rows.set(keys.proved[0]!, key, value);
        });
        return { handled: true, result: await readValues(projectId) };
      }
      default:
        return { handled: false };
    }
  };

  return { answer };
}

/** git's user name on this computer, for `{user}` in a branch pattern. */
async function gitUserName(): Promise<string | null> {
  const read = await runGit(["config", "--global", "--get", "user.name"], { cwd: os.homedir(), timeoutMs: 5_000 }).catch(() => null);
  return read?.exitCode === 0 ? read.stdout.trim() || null : null;
}

function assertTemplate(settings: NewLaneSettingsStore, templateId: string): void {
  if (settings.getTemplates().some((template) => template.id === templateId)) return;
  throw new AdeExpectedError("This lane template no longer exists.", "user");
}
