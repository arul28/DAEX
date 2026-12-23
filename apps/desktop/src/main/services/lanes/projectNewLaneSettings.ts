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
 * changes nothing here. What a person then changes goes to the account after
 * the next sign-in and sync (`adoptLegacySettings`), and stays in use here
 * until then.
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
  const onComputer = (store: NewLaneAccountStore): NewLaneSettingsStore =>
    createNewLaneSettingsStore({ ...shared, store, accountBacked: false, readOriginUrl: () => null });
  const here = onComputer(file);
  /** This computer without what a person changed since the account was in use. */
  const before = onComputer({ get: (scope, key) => (scope === HERE_SCOPE ? undefined : file.get(scope, key)), set: () => false });
  const account = accountStore ? createNewLaneSettingsStore({ ...shared, store: accountStore, readOriginUrl }) : null;

  const rowsWithout = (...scopes: string[]): Record<string, unknown> =>
    Object.fromEntries(Object.entries(file.rows()).filter(([row]) => !scopes.some((scope) => row.startsWith(`${scope}|`))));
  const holds = (scope: string): boolean => {
    try {
      return PROJECT_NEW_LANE_KEYS.some((key) => file.get(scope, key) !== undefined);
    } catch {
      // A damaged file: the account's settings still work, and a save here says why it failed.
      return false;
    }
  };
  const changedHere = (): boolean => holds(HERE_SCOPE);

  /** The places older versions kept this project's rows on this computer, by the path the project had then. */
  const olderPlaces = (): Array<(key: string) => unknown> => {
    const repo = accountRepoScopeKey(readOriginUrl());
    const suffixes = [args.projectRoot, ...previousProjectRoots(args.projectRoot)].map((root) =>
      `.local.${createHash("sha256").update(pathKeyAcrossDataFolderMove(pathKey(root))).digest("hex").slice(0, 16)}`);
    return [
      ...(repo ? [(key: string) => file.get(repo, key)] : []),
      ...suffixes.map((suffix) => (key: string) => file.get(ACCOUNT_SCOPE_ALL, `${key}${suffix}`)),
      ...(accountStore && !repo ? suffixes.map((suffix) => (key: string) => accountStore.get(ACCOUNT_SCOPE_ALL, `${key}${suffix}`)) : []),
    ];
  };
  // An account's rows can only be read while it is signed in, so a project with no remote asks until it found some.
  let lookedAt: string | null = null;
  const takeOlderRows = (): void => {
    if (changedHere() || holds(ACCOUNT_COPY_SCOPE)) return;
    const looking = `${signedInAccount() ?? ""}|${readOriginUrl() ?? ""}`;
    if (looking === lookedAt) return;
    lookedAt = looking;
    for (const place of olderPlaces()) {
      const found = PROJECT_NEW_LANE_KEYS.flatMap((key) => {
        const value = place(key);
        return value === undefined ? [] : [[`${HERE_SCOPE}|${key}`, value]];
      });
      if (found.length === 0) continue;
      file.replaceRows({ ...file.rows(), ...Object.fromEntries(found) });
      return;
    }
  };

  const accountHasPlace = (): boolean =>
    account !== null && signedInAccount() !== null && accountRepoScopeKey(readOriginUrl()) !== null;

  /** The store in use now. */
  const inUse = (): NewLaneSettingsStore => {
    if (account && accountHasPlace() && !changedHere()) return account;
    try {
      takeOlderRows();
    } catch (error) {
      logger.warn("lanes.new_lane_settings.file_failed", { error: error instanceof Error ? error.name : "unknown" });
    }
    return here;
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

  const bringToAccount = (target: NewLaneSettingsStore): void => {
    const [mine, was, now] = [here.choicesHere(), before.choicesHere(), target.choicesHere()];
    const take: Partial<NewLaneChoices> = {};
    const keep: Partial<NewLaneChoices> = {};
    for (const part of ["start", "templateId", "names"] as const) {
      if (isDeepStrictEqual(mine[part], was[part]) || isDeepStrictEqual(mine[part], now[part])) continue;
      Object.assign(isDeepStrictEqual(now[part], was[part]) ? take : keep, { [part]: mine[part] });
    }
    if (file.get(HERE_SCOPE, LANE_TEMPLATES_KEY) !== undefined) {
      const theirs = target.getTemplates();
      const merged = withTemplatesFromHere(theirs, here.getTemplates(), before.getTemplates());
      if (!isDeepStrictEqual(merged, theirs)) target.setTemplates(merged);
    }
    if (Object.keys(take).length > 0) target.choose(take);
    file.replaceRows({ ...rowsWithout(HERE_SCOPE), ...(Object.keys(keep).length > 0 ? { [KEPT_CHOICES]: keep } : {}) });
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
    canShareWithProjects: () => inUse().canShareWithProjects(),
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
        if (changedHere()) bringToAccount(account);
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
    notices: (): ProjectConfigAccountNotice[] =>
      keptChoices() ? [{ kind: "account_setting", key: NEW_LANE_DEFAULTS_KEY, label: "New lane defaults" }] : [],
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
