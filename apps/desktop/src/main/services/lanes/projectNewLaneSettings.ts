import { createHash } from "node:crypto";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { ACCOUNT_SCOPE_ALL, accountRepoScopeKey } from "../../../shared/accountSettingsScope";
import { pathKeyAcrossDataFolderMove } from "../../../shared/adeDirNames";
import type { LaneTemplate, ProjectConfigAccountNotice, ProjectConfigSnapshot } from "../../../shared/types";
import type { Logger } from "../logging/logger";
import { previousProjectRoots } from "../projects/projectHome";
import { pathKey } from "../shared/pathCompare";
import { createLaneTemplateSecrets } from "./laneTemplateSecrets";
import {
  ACCOUNT_COPY_SCOPE,
  createCachedProjectOriginReader,
  createFileNewLaneAccountStore,
  createNewLaneSettingsStore,
  HERE_SCOPE,
  LANE_TEMPLATES_KEY,
  legacyNewLaneSettingsFromConfig,
  NEW_LANE_DEFAULTS_KEY,
  newLaneChoiceRows,
  PROJECT_NEW_LANE_KEYS,
  signedInAccount,
  type NewLaneAccountStore,
  type NewLaneChoices,
  type NewLaneSettingsStore,
} from "./newLaneSettingsStore";

/** Choices the account did not take, because another computer chose something else meanwhile. */
const KEPT_CHOICES = `kept|${NEW_LANE_DEFAULTS_KEY}`;
/** The account that the copy, the changes and the kept choices in the file are for. */
const OWNER = "owner|account";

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
      // The id comes from the content, so a second try adds no second copy.
      const id = `${mine.id}-${createHash("sha256").update(JSON.stringify(mine)).digest("hex").slice(0, 8)}`;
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
 * until then. While another account is signed in, it waits.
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
  const account = accountStore ? createNewLaneSettingsStore({ ...shared, store: accountStore, readOriginUrl }) : null;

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
   * The rows older versions kept for this project, by the path it had then:
   * each group from the first place that has it. `rest`: the file without them.
   */
  const olderRows = (): { found: Record<string, unknown>; rest: Record<string, unknown> } => {
    const repo = accountRepoScopeKey(readOriginUrl());
    const byPath = [args.projectRoot, ...previousProjectRoots(args.projectRoot)].map((root) => {
      const place = createHash("sha256").update(pathKeyAcrossDataFolderMove(pathKey(root))).digest("hex").slice(0, 16);
      return (key: string) => `${key}.local.${place}`;
    });
    const inFile = [
      ...(repo ? [(key: string) => `${repo}|${key}`] : []),
      ...byPath.map((name) => (key: string) => `${ACCOUNT_SCOPE_ALL}|${name(key)}`),
    ];
    const places = [
      ...inFile.map((name) => (key: string) => file.rows()[name(key)]),
      ...(accountStore && !repo ? byPath.map((name) => (key: string) => accountStore.get(ACCOUNT_SCOPE_ALL, name(key))) : []),
    ];
    const found: Record<string, unknown> = {};
    for (const keys of PROJECT_NEW_LANE_KEYS) {
      const place = places.find((older) => keys.some((key) => older(key) !== undefined));
      for (const key of keys) if (place?.(key) !== undefined) found[key] = place(key);
    }
    const names = new Set(inFile.flatMap((name) => PROJECT_NEW_LANE_KEYS.flat().map(name)));
    return { found, rest: Object.fromEntries(Object.entries(file.rows()).filter(([row]) => !names.has(row))) };
  };
  // An account's rows can only be read while it is signed in, so a project with no remote asks until it found some.
  let lookedAt: string | null = null;
  const takeOlderRows = (): void => {
    // The account's own say is newer than any of them.
    if (holds(ACCOUNT_COPY_SCOPE)) return;
    const looking = `${signedInAccount() ?? ""}|${readOriginUrl() ?? ""}`;
    if (looking === lookedAt) return;
    lookedAt = looking;
    const { found, rest } = olderRows();
    // What a person changed here since stays; the rest still comes over.
    const taken = PROJECT_NEW_LANE_KEYS.filter((keys) => !keys.some((key) => file.get(HERE_SCOPE, key) !== undefined)).flat()
      .flatMap((key) => (found[key] === undefined ? [] : [[`${HERE_SCOPE}|${key}`, found[key]]]));
    if (taken.length > 0) file.replaceRows({ ...rest, ...Object.fromEntries(taken) });
  };

  /** The file's rows are for `userId` from now on; those of another account wait under its name until it signs in again. */
  const giveRowsTo = (userId: string): void => {
    const rows = file.rows();
    const owner = rows[OWNER];
    if (owner === userId) return;
    const next: Record<string, unknown> = { [OWNER]: userId };
    for (const [row, value] of Object.entries(rows)) {
      if (row === OWNER) continue;
      const own = [HERE_SCOPE, ACCOUNT_COPY_SCOPE, "kept"].some((scope) => row.startsWith(`${scope}|`));
      if (row.startsWith(`${userId}|`)) next[row.slice(userId.length + 1)] = value;
      // Without an owner, nobody was signed in yet: this account takes them.
      else next[own && typeof owner === "string" ? `${owner}|${row}` : row] = value;
    }
    file.replaceRows(next);
  };

  const accountHasPlace = (): boolean =>
    account !== null && signedInAccount() !== null && accountRepoScopeKey(readOriginUrl()) !== null;

  /** The store in use now. */
  const inUse = (): NewLaneSettingsStore => {
    const place = accountHasPlace();
    try {
      if (place) giveRowsTo(signedInAccount()!);
      else takeOlderRows();
    } catch (error) {
      logger.warn("lanes.new_lane_settings.file_failed", { error: error instanceof Error ? error.name : "unknown" });
    }
    return account && place && !changedHere() ? account : here;
  };

  /** What the account says now, for when it is out of reach. Its templates hold no keys (`laneTemplateSecrets.ts`). */
  const rememberAccount = (): void => {
    if (!account || !accountHasPlace() || changedHere()) return;
    const templates = account.storedTemplates();
    const rows = { ...newLaneChoiceRows(account.choicesHere()), ...(templates ? { [LANE_TEMPLATES_KEY]: templates } : {}) };
    const next = {
      ...rowsWithout(ACCOUNT_COPY_SCOPE),
      ...Object.fromEntries(Object.entries(rows).map(([key, value]) => [`${ACCOUNT_COPY_SCOPE}|${key}`, value])),
    };
    if (!isDeepStrictEqual(JSON.parse(JSON.stringify(next)), file.rows())) file.replaceRows(next);
  };

  /**
   * Gives the account what `mine` says otherwise than `was`. Where another
   * computer also changed it, that stays, and ours waits for an answer.
   * `rest`: the file's rows once the account has it.
   */
  const bringToAccount = (target: NewLaneSettingsStore, mine: NewLaneSettingsStore, was: NewLaneSettingsStore, rest: Record<string, unknown>): void => {
    const [ours, old, now] = [mine.choicesHere(), was.choicesHere(), target.choicesHere()];
    const take: Partial<NewLaneChoices> = {};
    const keep: Partial<NewLaneChoices> = {};
    for (const part of ["start", "templateId", "names"] as const) {
      if (isDeepStrictEqual(ours[part], old[part]) || isDeepStrictEqual(ours[part], now[part])) continue;
      Object.assign(isDeepStrictEqual(now[part], old[part]) ? take : keep, { [part]: ours[part] });
    }
    const theirs = target.getTemplates();
    const merged = withTemplatesFromHere(theirs, mine.getTemplates(), was.getTemplates());
    if (!isDeepStrictEqual(merged, theirs)) target.setTemplates(merged);
    if (Object.keys(take).length > 0) target.choose(take);
    // With the choices of an earlier time that still wait for an answer.
    const kept = Object.fromEntries(Object.entries({ ...keptChoices(), ...keep }).filter(([part]) => !(part in take)));
    const { [KEPT_CHOICES]: _earlier, ...rows } = rest;
    file.replaceRows({ ...rows, ...(Object.keys(kept).length > 0 ? { [KEPT_CHOICES]: kept } : {}) });
    logger.info("lanes.new_lane_settings.brought_to_account", { taken: Object.keys(take), kept: Object.keys(keep) });
  };

  const keptChoices = (): Partial<NewLaneChoices> | null => {
    try {
      return (file.rows()[KEPT_CHOICES] as Partial<NewLaneChoices> | undefined) ?? null;
    } catch {
      return null;
    }
  };

  /** Runs a save, then brings the copy up to date. */
  const saved = <T>(save: (store: NewLaneSettingsStore) => T): T => {
    const result = save(inUse());
    try {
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
        inUse();
        if (!account || !accountHasPlace()) return nothing;
        const older = olderRows();
        if (Object.keys(older.found).length > 0) bringToAccount(account, saidBy(older.found), saidBy({}), older.rest);
        if (changedHere()) bringToAccount(account, here, before, rowsWithout(HERE_SCOPE));
        const adopted = account.adoptLegacySettings();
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
    /** For Settings, with the project config's own (`projectConfigAccountLayer.ts`). */
    notices(): ProjectConfigAccountNotice[] {
      inUse();
      return keptChoices() ? [{ kind: "account_setting", key: NEW_LANE_DEFAULTS_KEY, label: "New lane defaults" }] : [];
    },
    /** The person's answer to that notice; false when there is none. A refused save throws, and the notice stays. */
    resolveNotice(key: string, choice: "use_local" | "keep"): boolean {
      const kept = keptChoices();
      if (key !== NEW_LANE_DEFAULTS_KEY || !kept) return false;
      if (choice === "use_local") settings.choose(kept);
      file.replaceRows(rowsWithout("kept"));
      return true;
    },
  };
}
export type ProjectNewLaneSettings = ReturnType<typeof createProjectNewLaneSettings>;
