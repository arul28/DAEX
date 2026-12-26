import { createHash } from "node:crypto";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { ACCOUNT_SCOPE_ALL, accountRepoScopeKey } from "../../../shared/accountSettingsScope";
import { pathKeyAcrossDataFolderMove } from "../../../shared/adeDirNames";
import type { LaneTemplate, ProjectConfigAccountNotice, ProjectConfigSnapshot } from "../../../shared/types";
import type { Logger } from "../logging/logger";
import { previousProjectRoots } from "../projects/projectHome";
import { pathKey } from "../shared/pathCompare";
import {
  accountSettingSize,
  LANE_TEMPLATES_KEY,
  MAX_ACCOUNT_SETTING_CHARS,
  splitLaneTemplatesBySize,
} from "./laneTemplateRow";
import { createLaneTemplateSecrets } from "./laneTemplateSecrets";
import {
  ACCOUNT_COPY_SCOPE,
  createCachedProjectOriginReader,
  createFileNewLaneAccountStore,
  createNewLaneSettingsStore,
  HERE_SCOPE,
  legacyNewLaneSettingsFromConfig,
  NEW_LANE_DEFAULTS_KEY,
  newLaneChoiceRows,
  PROJECT_NEW_LANE_KEYS,
  repositoryKeysOf,
  settleNewLaneRows,
  signedInAccount,
  type NewLaneAccountStore,
  type NewLaneChoices,
  type NewLaneSettingsStore,
} from "./newLaneSettingsStore";

/** Choices the account did not take, because another computer chose something else meanwhile. One row for each repository. */
const KEPT_SCOPE = "kept";
/**
 * Templates the account has no room for. One row for each account and repository, with the account in its name: an older
 * version hands the file to the next account without a look at these. `onAccount`: it holds an older version.
 */
const LARGE_SCOPE = "large";
type LargeTemplate = { template: LaneTemplate; onAccount: boolean };
/** The account that the copy, the changes and the kept choices in the file are for. */
const OWNER = "owner|account";

/** The second copy of a template that changed in both places. The id comes from the content, so a second try adds no second copy. */
const secondCopyId = (template: LaneTemplate): string =>
  `${template.id}-${createHash("sha256").update(JSON.stringify(template)).digest("hex").slice(0, 8)}`;

/**
 * What a person changed in their templates while the account was out of reach,
 * put on top of the account's list. `before` is what the account said last. A
 * template that changed in both places is kept twice.
 */
function withTemplatesFromHere(account: LaneTemplate[], here: LaneTemplate[], before: LaneTemplate[]): LaneTemplate[] {
  const find = (list: LaneTemplate[], id: string) => list.find((template) => template.id === id);
  // Deleted here, and nobody changed it since.
  let next = account.filter((template) => find(here, template.id) || !isDeepStrictEqual(template, find(before, template.id)));
  for (const mine of here) {
    const theirs = find(account, mine.id);
    const was = find(before, mine.id);
    if (isDeepStrictEqual(mine, was) || isDeepStrictEqual(mine, theirs)) continue;
    if (!theirs) next.push(mine);
    else if (isDeepStrictEqual(theirs, was)) next = next.map((template) => (template.id === mine.id ? mine : template));
    else {
      const id = secondCopyId(mine);
      if (!find(account, id)) next.push({ ...mine, id, name: `${mine.name} (this computer)` });
    }
  }
  return next;
}

/**
 * A project's new-lane settings as every host builds them: in the account,
 * per repository, or in `<settingsDir>/new-lane-settings.json` on this
 * computer while nobody is signed in, on a host without the account's store,
 * and for a project with no remote.
 *
 * The file also holds a copy of what the account said last, so a sign-out
 * changes nothing here. What a person then changes goes to that account after
 * the next sign-in and sync (`adoptLegacySettings`), and stays in use here
 * until then. While another account is signed in, it waits. It belongs to this
 * project: when the remote changed meanwhile, it goes to the repository the
 * project has then, as the rest of the project's settings do.
 */
export function createProjectNewLaneSettings(args: {
  projectRoot: string;
  /** The project's folder in DAEX's home (`projectHome.ts`). */
  settingsDir: string;
  accountStore?: NewLaneAccountStore | null;
  projectConfigService: { get(): ProjectConfigSnapshot };
  logger: Pick<Logger, "info" | "warn">;
  /** The host's own origin reader (the desktop's is cached and never starts git). */
  readOriginUrl?: () => string | null;
  /** Which computer this is (`createNewLaneSettingsStore`). */
  computer?: () => string | null;
}) {
  const { accountStore, logger } = args;
  const readOriginUrl = createCachedProjectOriginReader(args.projectRoot, args.readOriginUrl);
  const file = createFileNewLaneAccountStore(path.join(args.settingsDir, "new-lane-settings.json"));
  const shared = {
    templateSecrets: createLaneTemplateSecrets(path.join(args.settingsDir, "secrets", "lane-template-secrets.json")),
    computer: args.computer,
    legacy: () => legacyNewLaneSettingsFromConfig(args.projectConfigService.get()),
    logger,
  };
  const here = createNewLaneSettingsStore({ ...shared, store: file, readOriginUrl: null });
  /** This computer without what a person changed since the account was in use. */
  const before = createNewLaneSettingsStore({
    ...shared,
    store: { get: (scope, key) => (scope === HERE_SCOPE ? undefined : file.get(scope, key)), set: () => false },
    readOriginUrl: null,
  });
  /** What these rows of a project say, and nothing else. */
  const saidBy = (rows: Readonly<Record<string, unknown>>): NewLaneSettingsStore => createNewLaneSettingsStore({
    ...shared,
    store: { get: (scope, key) => (scope === HERE_SCOPE ? rows[key] : undefined), set: () => false },
    readOriginUrl: null,
    legacy: () => ({}),
  });

  const largeRow = (scope: string): string | null => {
    const user = signedInAccount();
    return user ? `${LARGE_SCOPE}|${user}|${scope}` : null;
  };
  /** The large templates kept here beside `list`; one that another computer deleted from the account is gone. */
  const largeBeside = (scope: string, list: unknown): LargeTemplate[] => {
    try {
      const row = largeRow(scope);
      if (!row) return [];
      const inAccount = new Set((Array.isArray(list) ? list as LaneTemplate[] : []).map(({ id }) => id));
      return ((file.rows()[row] ?? []) as LargeTemplate[]).filter((large) => !large.onAccount || inAccount.has(large.template.id));
    } catch {
      return [];
    }
  };
  const keepLarge = (scope: string, next: LargeTemplate[]): void => {
    const row = largeRow(scope);
    if (!row) return;
    const { [row]: was, ...rest } = file.rows();
    if (!isDeepStrictEqual(was ?? [], next)) file.replaceRows(next.length > 0 ? { ...rest, [row]: next } : rest);
  };
  /** The account's rows, with this computer's large templates in the list of templates. */
  const accountRows: NewLaneAccountStore | null = accountStore ? {
    ...accountStore,
    get(scope, key) {
      const value = accountStore.get(scope, key);
      const large = key === LANE_TEMPLATES_KEY ? largeBeside(scope, value) : [];
      if (large.length === 0) return value;
      const list = Array.isArray(value) ? value as LaneTemplate[] : [];
      return [
        ...list.map((template) => large.find((kept) => kept.template.id === template.id)?.template ?? template),
        ...large.filter((kept) => !kept.onAccount && !list.some(({ id }) => id === kept.template.id)).map((kept) => kept.template),
      ];
    },
    set(scope, key, value) {
      if (key !== LANE_TEMPLATES_KEY) return accountStore.set(scope, key, value);
      const now = accountStore.get(scope, key);
      const last = accountStore.lastOnAccount ? accountStore.lastOnAccount(scope, key) : now;
      const split = splitLaneTemplatesBySize(value as LaneTemplate[], Array.isArray(last) ? last as LaneTemplate[] : []);
      const large = split.here.map((template) => ({ template, onAccount: split.account.some(({ id }) => id === template.id) }));
      const before = largeBeside(scope, now);
      // In the file before the account's list leaves them out, and out of it after the account has them.
      if (large.length > 0) keepLarge(scope, [...large, ...before.filter((kept) => !split.here.some(({ id }) => id === kept.template.id))]);
      const saved = isDeepStrictEqual(split.account, now) || accountStore.set(scope, key, split.account) !== false;
      if (large.length > 0 || before.length > 0) keepLarge(scope, saved ? large : before);
      return saved;
    },
  } : null;
  const account = accountRows ? createNewLaneSettingsStore({ ...shared, store: accountRows, readOriginUrl }) : null;
  /** The address whose templates are in use. */
  const templatesScope = (): string | undefined =>
    repositoryKeysOf(readOriginUrl())?.read.find((scope) => accountRows?.get(scope, LANE_TEMPLATES_KEY) !== undefined);
  /** Room can come or go: another computer's templates joined the list, or left it. True when the account's list changed. */
  const splitAgain = (): boolean => {
    const scope = templatesScope();
    if (!scope) return false;
    const list = accountStore!.get(scope, LANE_TEMPLATES_KEY);
    if (accountSettingSize(list) <= MAX_ACCOUNT_SETTING_CHARS && largeBeside(scope, list).length === 0) return false;
    if (accountRows!.set(scope, LANE_TEMPLATES_KEY, accountRows!.get(scope, LANE_TEMPLATES_KEY)) === false) {
      logger.warn("lanes.new_lane_settings.split_failed", { scope });
      return false;
    }
    return !isDeepStrictEqual(list, accountStore!.get(scope, LANE_TEMPLATES_KEY));
  };

  const rowsWithout = (scope: string): Record<string, unknown> =>
    Object.fromEntries(Object.entries(file.rows()).filter(([row]) => !row.startsWith(`${scope}|`)));
  const holds = (scope: string): boolean => {
    try {
      const rows = file.rows();
      return PROJECT_NEW_LANE_KEYS.flat().some((key) => rows[`${scope}|${key}`] !== undefined);
    } catch {
      // A damaged file: the account's settings still work, and a save here says why it failed.
      return false;
    }
  };
  const changedHere = (): boolean => holds(HERE_SCOPE);

  /**
   * What older versions kept for this project: each group from the first place
   * that has it. They named a project with no remote by its path. The file is
   * this project's alone, so every path in it is one it had. `rows`: what of it
   * is in the file.
   */
  const olderRows = (): { found: Record<string, unknown>; rows: Record<string, unknown> } => {
    const repo = accountRepoScopeKey(readOriginUrl());
    const paths = [args.projectRoot, ...previousProjectRoots(args.projectRoot)]
      .map((root) => createHash("sha256").update(pathKeyAcrossDataFolderMove(pathKey(root))).digest("hex").slice(0, 16));
    const all = file.rows();
    const inFile = new Set(Object.keys(all).flatMap((row) => /^all\|.+\.local\.([0-9a-f]{16})$/.exec(row)?.[1] ?? []));
    const nameAt = (place: string) => (key: string): string => `${ACCOUNT_SCOPE_ALL}|${key}.local.${place}`;
    const names = [...(repo ? [(key: string) => `${repo}|${key}`] : []), ...[...new Set([...paths, ...inFile])].map(nameAt)];
    const places = [
      ...names.map((name) => (key: string) => all[name(key)]),
      ...(accountStore && !repo ? paths.map((place) => (key: string) => accountStore.get(ACCOUNT_SCOPE_ALL, `${key}.local.${place}`)) : []),
    ];
    const found: Record<string, unknown> = {};
    for (const keys of PROJECT_NEW_LANE_KEYS) {
      const place = places.find((older) => keys.some((key) => older(key) !== undefined));
      for (const key of keys) if (place?.(key) !== undefined) found[key] = place(key);
    }
    const older = new Set(names.flatMap((name) => PROJECT_NEW_LANE_KEYS.flat().map(name)));
    return { found, rows: Object.fromEntries(Object.entries(all).filter(([row]) => older.has(row))) };
  };
  /** The file without `rows`, except where another process changed one meanwhile. */
  const fileWithout = (rows: Record<string, unknown>): Record<string, unknown> =>
    Object.fromEntries(Object.entries(file.rows()).filter(([row, value]) => !(row in rows && isDeepStrictEqual(value, rows[row]))));

  // An account's rows can only be read while it is signed in, so a project with no remote asks until it found some.
  let lookedAt: string | null = null;
  const takeOlderRows = (): void => {
    // The account's own say is newer than any of them.
    if (holds(ACCOUNT_COPY_SCOPE)) return;
    const looking = `${signedInAccount() ?? ""}|${readOriginUrl() ?? ""}`;
    if (looking === lookedAt) return;
    const { found, rows } = olderRows();
    // What a person changed here since stays; the rest still comes over.
    const taken = PROJECT_NEW_LANE_KEYS.filter((keys) => !keys.some((key) => file.get(HERE_SCOPE, key) !== undefined)).flat()
      .flatMap((key) => (found[key] === undefined ? [] : [[`${HERE_SCOPE}|${key}`, found[key]]]));
    if (taken.length > 0) file.replaceRows({ ...fileWithout(rows), ...Object.fromEntries(taken) });
    lookedAt = looking;
  };

  /** The file's rows are for `userId` from now on; those of another account wait under its name until it signs in again. */
  const giveRowsTo = (userId: string): void => {
    const rows = file.rows();
    const owner = rows[OWNER];
    if (owner === userId) return;
    const next: Record<string, unknown> = { [OWNER]: userId };
    for (const [row, value] of Object.entries(rows)) {
      if (row === OWNER) continue;
      const own = [HERE_SCOPE, ACCOUNT_COPY_SCOPE, KEPT_SCOPE].some((scope) => row.startsWith(`${scope}|`));
      if (row.startsWith(`${userId}|`)) next[row.slice(userId.length + 1)] = value;
      // Without an owner, nobody was signed in yet: this account takes them.
      else next[own && typeof owner === "string" ? `${owner}|${row}` : row] = value;
    }
    file.replaceRows(next);
  };

  /** The account that has a place for this project's settings; also on a host that cannot reach its store. */
  const accountUser = (): string | null => (accountRepoScopeKey(readOriginUrl()) ? signedInAccount() : null);

  /** The store in use now. */
  const inUse = (): NewLaneSettingsStore => {
    const user = accountUser();
    try {
      if (user) giveRowsTo(user);
      if (!account || !user) takeOlderRows();
    } catch (error) {
      logger.warn("lanes.new_lane_settings.file_failed", { error: error instanceof Error ? error.name : "unknown" });
      // The rows can still be another account's.
      if (account && user) return account;
    }
    return account && user && !changedHere() ? account : here;
  };

  /** What the account says now, for when it is out of reach. Its templates hold no keys (`laneTemplateSecrets.ts`). */
  const rememberAccount = (): void => {
    const user = accountUser();
    if (!account || !user || changedHere()) return;
    giveRowsTo(user);
    const templates = account.storedTemplates();
    const rows = { ...newLaneChoiceRows(account.choicesHere()), ...(templates ? { [LANE_TEMPLATES_KEY]: templates } : {}) };
    const next = {
      ...rowsWithout(ACCOUNT_COPY_SCOPE),
      ...Object.fromEntries(Object.entries(rows).map(([key, value]) => [`${ACCOUNT_COPY_SCOPE}|${key}`, value])),
    };
    if (!isDeepStrictEqual(JSON.parse(JSON.stringify(next)), file.rows())) file.replaceRows(next);
  };

  /**
   * Gives the account what `mine` says otherwise than `was`, or, with
   * `everyDefault`, all that it says. Where another computer also changed it,
   * that stays, and ours waits for an answer. `rows`: what leaves the file once
   * the account has it.
   */
  const bringToAccount = (
    target: NewLaneSettingsStore,
    mine: NewLaneSettingsStore,
    was: NewLaneSettingsStore,
    rows: Record<string, unknown>,
    everyDefault = false,
  ): void => {
    const [ours, old, now] = [mine.choicesHere(), was.choicesHere(), target.choicesHere()];
    const myTemplates = mine.getTemplates();
    const theirs = target.getTemplates();
    const merged = withTemplatesFromHere(theirs, myTemplates, was.getTemplates());
    const take: Partial<NewLaneChoices> = {};
    const keep: Partial<NewLaneChoices> = {};
    for (const part of ["start", "templateId", "names"] as const) {
      const said = !isDeepStrictEqual(ours[part], old[part]) || (everyDefault && part !== "names");
      if (!said || isDeepStrictEqual(ours[part], now[part])) continue;
      Object.assign(isDeepStrictEqual(now[part], old[part]) ? take : keep, { [part]: ours[part] });
    }
    // The default was picked for our version of a template that is there twice now.
    const second = myTemplates.filter((template) => template.id === ours.templateId).map(secondCopyId)
      .find((id) => merged.some((template) => template.id === id));
    for (const choices of [take, keep]) if (second && choices.templateId) choices.templateId = second;
    if (!isDeepStrictEqual(merged, theirs)) target.setTemplates(merged);
    if (Object.keys(take).length > 0) target.choose(take);
    // With the choices of an earlier time that still wait for an answer.
    const kept = Object.fromEntries(Object.entries({ ...keptChoices(), ...keep }).filter(([part]) => !(part in take)));
    file.replaceRows(withKept(fileWithout(rows), kept));
    logger.info("lanes.new_lane_settings.brought_to_account", { taken: Object.keys(take), kept: Object.keys(keep) });
  };

  /** Where the choices of this project's repository are kept, by each proved address; the current one first. */
  const keptRows = (): string[] => (repositoryKeysOf(readOriginUrl())?.read ?? []).map((scope) => `${KEPT_SCOPE}|${scope}`);
  const withKept = (rows: Record<string, unknown>, kept: Partial<NewLaneChoices>): Record<string, unknown> => {
    const names = keptRows();
    const rest = Object.fromEntries(Object.entries(rows).filter(([row]) => !names.includes(row)));
    return Object.keys(kept).length > 0 ? { ...rest, [names[0]!]: kept } : rest;
  };
  const keptChoices = (): Partial<NewLaneChoices> | null => {
    try {
      const rows = file.rows();
      const user = accountUser();
      // Another account's still, when the file could not be written.
      if (user && rows[OWNER] !== user) return null;
      return (keptRows().map((row) => rows[row]).find((kept) => kept !== undefined) as Partial<NewLaneChoices> | undefined) ?? null;
    } catch {
      return null;
    }
  };

  /** Only the kept choices that `waits` names still wait for an answer. */
  const keepOpen = (kept: Partial<NewLaneChoices>, waits: (part: keyof NewLaneChoices) => boolean): void => {
    const open = Object.fromEntries(Object.entries(kept).filter(([part]) => waits(part as keyof NewLaneChoices)));
    if (!isDeepStrictEqual(open, kept)) file.replaceRows(withKept(file.rows(), open));
  };

  /** Runs a save, then brings the copy up to date. A choice that it changes settles its notice. */
  const saved = <T>(save: (store: NewLaneSettingsStore) => T): T => {
    const store = inUse();
    const kept = keptChoices();
    const was = kept && store.choicesHere();
    const result = save(store);
    try {
      if (kept && was) {
        const now = store.choicesHere();
        keepOpen(kept, (part) => isDeepStrictEqual(was[part], now[part]));
      }
      rememberAccount();
    } catch (error) {
      logger.warn("lanes.new_lane_settings.copy_failed", { error: error instanceof Error ? error.name : "unknown" });
    }
    return result;
  };

  const settings: NewLaneSettingsStore = {
    choicesHere: () => inUse().choicesHere(),
    choose: (choices) => saved((store) => store.choose(choices)),
    scope: () => inUse().scope(),
    branchPatternMovedFromOldDefault: () => inUse().branchPatternMovedFromOldDefault(),
    startProjects: () => inUse().startProjects(),
    getDefaults: () => inUse().getDefaults(),
    computer: () => inUse().computer(),
    getDefaultsHere: () => inUse().getDefaultsHere(),
    getBranchNames: () => inUse().getBranchNames(),
    setBranchNames: (names) => saved((store) => store.setBranchNames(names)),
    setDefaults: (next, options) => saved((store) => store.setDefaults(next, options)),
    getTemplates: () => inUse().getTemplates(),
    storedTemplates: () => inUse().storedTemplates(),
    setTemplates: (templates) => saved((store) => store.setTemplates(templates)),
    /** Call after the account store has synced, so another computer's choice is known. Never throws. */
    adoptLegacySettings() {
      const nothing = { defaults: false, templates: false };
      try {
        lookedAt = null;
        const user = accountUser();
        if (!account || !user) {
          inUse();
          return nothing;
        }
        giveRowsTo(user);
        settleNewLaneRows(accountRows!, repositoryKeysOf(readOriginUrl())?.read ?? []);
        // The newest first: what an older version kept then differs from it, and asks.
        if (changedHere()) {
          const rows = Object.fromEntries(Object.entries(file.rows()).filter(([row]) => row.startsWith(`${HERE_SCOPE}|`)));
          bringToAccount(account, here, before, rows);
        }
        const older = olderRows();
        if (Object.keys(older.found).length > 0) {
          bringToAccount(account, saidBy(older.found), saidBy({}), older.rows, older.found[NEW_LANE_DEFAULTS_KEY] !== undefined);
        }
        const adopted = account.adoptLegacySettings();
        splitAgain();
        const kept = keptChoices();
        if (kept) {
          // Another computer chose the same since.
          const now = account.choicesHere();
          keepOpen(kept, (part) => !isDeepStrictEqual(kept[part], now[part]));
        }
        rememberAccount();
        return adopted;
      } catch (error) {
        logger.warn("lanes.new_lane_settings.adopt_failed", { error: error instanceof Error ? error.name : "unknown" });
        return nothing;
      }
    },
  };

  return {
    ...settings,
    /**
     * Call after each sync, also one that left something behind: templates that joined past the account's limit are
     * refused there until this list is split. True when there is a new list to send. Never throws.
     */
    splitTemplates(): boolean {
      try {
        const user = accountUser();
        if (!account || !user) return false;
        giveRowsTo(user);
        return splitAgain();
      } catch (error) {
        logger.warn("lanes.new_lane_settings.split_failed", { error: error instanceof Error ? error.name : "unknown" });
        return false;
      }
    },
    /**
     * For Settings, with the project config's own (`projectConfigAccountLayer.ts`).
     * Every read of the project config asks for these, so nothing here may ask for a choice: that reads the project config (`legacy`).
     */
    notices(): ProjectConfigAccountNotice[] {
      inUse();
      const scope = templatesScope();
      return [
        ...(keptChoices() ? [{ kind: "account_setting" as const, key: NEW_LANE_DEFAULTS_KEY, label: "New lane defaults" }] : []),
        ...(scope ? largeBeside(scope, accountStore!.get(scope, LANE_TEMPLATES_KEY)) : []).map(({ template }) => ({
          kind: "kept_here" as const,
          key: `${LANE_TEMPLATES_KEY}.${template.id}`,
          label: `Lane template "${template.name}"`,
          reason: "list_full" as const,
        })),
      ];
    },
    /** The person's answer to that notice; false when there is none. A refused save throws, and the notice stays. */
    resolveNotice(key: string, choice: "use_local" | "keep"): boolean {
      inUse();
      const kept = keptChoices();
      if (key !== NEW_LANE_DEFAULTS_KEY || !kept) return false;
      if (choice === "use_local") settings.choose(kept);
      file.replaceRows(withKept(file.rows(), {}));
      return true;
    },
  };
}
export type ProjectNewLaneSettings = ReturnType<typeof createProjectNewLaneSettings>;
