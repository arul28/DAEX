import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  ACCOUNT_SCOPE_ALL,
  accountDeviceSettingKey,
  accountRepoScopeKey,
  splitAccountDeviceSettingKey,
} from "../../../shared/accountSettingsScope";
import {
  DEFAULT_LANE_BRANCH_PATTERN,
  LEGACY_LANE_BRANCH_PATTERN,
  normalizeLaneBranchFallback,
  normalizeLaneBranchPattern,
  normalizeLaneBranchVarConfigs,
} from "../../../shared/laneBranchName";
import {
  DEFAULT_LANE_START,
  isSavableDefaultLaneStart,
  normalizeLaneStart,
  normalizeNewLaneDefaults,
  sameLaneStart,
  type LaneStart,
  type NewLaneDefaults,
} from "../../../shared/laneStart";
import { NO_DEFAULT_LANE_TEMPLATE } from "../../../shared/types";
import type {
  LaneBranchFallbackConfig,
  LaneBranchNames,
  LaneBranchNaming,
  LaneBranchVarConfig,
  LaneTemplate,
  NewLaneProjects,
  NewLaneSettingsScope,
  ProjectConfigSnapshot,
} from "../../../shared/types";
import { canonicalGitOriginUrl } from "../github/githubSshAlias";
import type { Logger } from "../logging/logger";
import { AdeExpectedError } from "../../../shared/expectedError";
import { LANE_TEMPLATES_KEY as TEMPLATES_KEY } from "./laneTemplateRow";
import type { LaneTemplateSecrets } from "./laneTemplateSecrets";
import { readGitOriginUrlAsync, readGitOriginUrlFromConfigOrGit } from "../projects/recentProjectSummary";
import { pathKey } from "../shared/pathCompare";
import { createFileVersionTracker, writeFileAtomic } from "../state/durableFile";
import type { RepositoryKeys } from "../../../shared/repositoryAliases";
import { repositoryKeysOnThisComputer } from "../../../../../ade-cli/src/services/projects/accountProjectAliases";
import { getSharedAccountAuthService } from "../../../../../ade-cli/src/services/account/sharedAccountAuthService";
import { isRecord } from "../../../shared/guards";

/**
 * The repository's keys in the account (`repositoryKeys`): read from every
 * address this computer proved (a rename, a Publish), the current one first,
 * and saved to them all, so a computer that can confirm only an old address
 * sees the change too. Null for a project with no remote.
 */
export function repositoryKeysOf(originUrl: string | null): RepositoryKeys | null {
  const own = accountRepoScopeKey(originUrl);
  return own ? repositoryKeysOnThisComputer(own, signedInAccount()) : null;
}

/** The account signed in on this computer. */
export function signedInAccount(): string | null {
  const status = getSharedAccountAuthService().getStatus();
  return status.signedIn ? status.userId ?? null : null;
}

/** The slice of the brain's account settings store this module needs. */
export type NewLaneAccountStore = {
  get(scope: string, key: string): unknown;
  set(scope: string, key: string, value: unknown): unknown;
  /** Only an account store has these: they hold what differs per computer. */
  list?(scope: string): ReadonlyArray<{ key: string; value: unknown; updatedAt?: string }>;
  remove?(scope: string, key: string): unknown;
  /** What the account held last, without this computer's waiting change. */
  lastOnAccount?(scope: string, key: string): unknown;
};

type FileNewLaneStore = NewLaneAccountStore & {
  /** Every row, by `<scope>|<key>`. */
  rows(): Readonly<Record<string, unknown>>;
  replaceRows(next: Record<string, unknown>): void;
};

/**
 * The rows of an account store in one JSON file, in the project's folder in
 * DAEX's home: for what this computer keeps to itself.
 */
export function createFileNewLaneAccountStore(filePath: string): FileNewLaneStore {
  const version = createFileVersionTracker(filePath);
  let cached: Record<string, unknown> | undefined;

  // A missing file is an empty store. Any other read or parse failure throws,
  // so a write never replaces a damaged file with a single key.
  const readAll = (): Record<string, unknown> => {
    if (cached !== undefined && !version.changed()) return cached;
    let raw: string;
    try {
      raw = version.read();
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        cached = {};
        return cached;
      }
      cached = undefined;
      throw error;
    }
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error(`New-lane settings file is not a JSON object: ${filePath}`);
      }
      cached = parsed as Record<string, unknown>;
      return cached;
    } catch (error) {
      cached = undefined;
      throw error;
    }
  };
  const writeAll = (next: Record<string, unknown>): void => {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const serialized = JSON.stringify(next, null, 2);
    writeFileAtomic(filePath, serialized, { mode: 0o600, renameOnly: true });
    version.wrote(serialized);
    cached = next;
  };
  return {
    get: (scope, key) => readAll()[`${scope}|${key}`],
    set: (scope, key, value) => {
      writeAll({ ...readAll(), [`${scope}|${key}`]: value });
      return true;
    },
    rows: readAll,
    replaceRows: writeAll,
  };
}

/**
 * The per-computer settings ADE used before new-lane settings followed the
 * account, read from the project config: the fallback until the account holds
 * a value.
 */
export function legacyNewLaneSettingsFromConfig(snapshot: ProjectConfigSnapshot): {
  baseSource: "local" | "remote" | null;
  defaultTemplateId: string | null;
  templates: LaneTemplate[] | null;
} {
  const defaultTemplate = snapshot.effective.defaultLaneTemplate;
  const localIds = new Set((snapshot.local.laneTemplates ?? []).map((template) => template.id));
  const localTemplates = (snapshot.effective.laneTemplates ?? []).filter((template) => localIds.has(template.id));
  return {
    baseSource: snapshot.effective.git?.newLaneBaseSource ?? null,
    defaultTemplateId: defaultTemplate && defaultTemplate !== NO_DEFAULT_LANE_TEMPLATE ? defaultTemplate : null,
    templates: localTemplates.length > 0 ? localTemplates : null,
  };
}

const DEFAULTS_KEY = "lanes.newLaneDefaults";
// The branch pattern has a key of its own: a brain from before patterns
// writes the whole `DEFAULTS_KEY` object back in its old shape
// (`{ start, templateId }`), which would drop the pattern for every machine.
const BRANCH_PATTERN_KEY = "lanes.newLaneBranchPattern";
// Set (true) when a person picks a pattern on a version that knows `daex/`.
// Before that, every app wrote the then-default `ade/{slug}` with any save,
// so a stored `ade/{slug}` without this marker is the old default, not a
// choice, and reads as "no pattern" (the default). Filed beside the pattern,
// so every machine on the account reads the same answer.
const BRANCH_PATTERN_CHOSEN_KEY = "lanes.newLaneBranchPatternChosen";
// The pattern's custom variables and the empty-variable fallback, each under
// its own key for the same reason as the pattern: an older brain rewrites
// `DEFAULTS_KEY` in its own shape and would drop them.
const BRANCH_VARS_KEY = "lanes.newLaneBranchVars";
const BRANCH_FALLBACK_KEY = "lanes.newLaneBranchFallback";
// Pattern, variables and fallback in one row, so a place never mixes two
// schemes. In the `all` scope: the names every project uses. As
// `device.<id>.<this>`, in `all` or under a repository: one computer's own.
const BRANCH_NAMES_KEY = "lanes.branchNames";
// Where new lanes start in every project (`all` scope). A project that follows
// it keeps its last start in `DEFAULTS_KEY` for older versions, with
// `startFollowsAll` beside it.
const START_KEY = "lanes.newLaneStart";
// Older versions read only a project's own rows, so a project that follows every
// project keeps a copy there. These hold what was copied: rows that still match
// are a copy, and rows that differ were changed on an older version, for this
// project. (That version also drops `startFollowsAll` with any save.)
const START_COPY_KEY = "lanes.newLaneStartCopy";
const BRANCH_NAMES_COPY_KEY = "lanes.branchNamesCopy";
/** The rows one project has of its own: start and template, branch names, templates. The rows of a group belong together. */
export const PROJECT_NEW_LANE_KEYS = [
  [DEFAULTS_KEY, START_COPY_KEY],
  [BRANCH_PATTERN_KEY, BRANCH_PATTERN_CHOSEN_KEY, BRANCH_VARS_KEY, BRANCH_FALLBACK_KEY, BRANCH_NAMES_COPY_KEY],
  [TEMPLATES_KEY],
] as const;
export { DEFAULTS_KEY as NEW_LANE_DEFAULTS_KEY };

/**
 * Brings a choice saved under another proved address of the repository to its
 * current one, when it is the newer: a computer that could confirm only the
 * old address (offline for a day, no GitHub access) saved it there, and reads
 * take the current address first. The rows of a group move together. Templates
 * join instead: that computer may never have seen the ones added since.
 *
 * Call after a sync. While a row still waits to go up, its time is this
 * computer's clock, which can be hours off, so nothing is compared.
 */
export function settleNewLaneRows(store: NewLaneAccountStore, scopes: readonly string[]): void {
  const { list, lastOnAccount } = store;
  if (scopes.length < 2 || !list || !lastOnAccount) return;
  const keys = new Set<string>(PROJECT_NEW_LANE_KEYS.flat());
  const held = scopes.map((scope) => new Map(list(scope).filter((row) => keys.has(row.key)).map((row) => [row.key, row])));
  const settled = held.every((rows, index) => [...rows.values()].every((row) =>
    row.updatedAt && isDeepStrictEqual(lastOnAccount(scopes[index]!, row.key), row.value)));
  if (!settled) return;
  for (const group of PROJECT_NEW_LANE_KEYS) {
    const times = held.map((rows) => Math.max(0, ...group.flatMap((key) => rows.get(key)?.updatedAt ?? []).map((at) => Date.parse(at))));
    const newest = times.indexOf(Math.max(...times));
    if (newest === 0) continue;
    for (const key of group) {
      // Through `get`: it adds the templates too large for the account, which only this computer has.
      const ours = store.get(scopes[0]!, key) ?? null;
      let next = store.get(scopes[newest]!, key) ?? null;
      if (key === TEMPLATES_KEY) {
        const [mine, theirs] = [asLaneTemplates(ours) ?? [], asLaneTemplates(next) ?? []];
        next = [
          ...mine.map((template) => theirs.find(({ id }) => id === template.id) ?? template),
          ...theirs.filter(({ id }) => !mine.some((template) => template.id === id)),
        ];
      }
      if (!isDeepStrictEqual(next, ours)) store.set(scopes[0]!, key, next);
    }
  }
}

/** The scopes of a store in a file on this computer: what a person saved here, then what the account said last. */
export const HERE_SCOPE = "here";
export const ACCOUNT_COPY_SCOPE = "account";

/** What new lanes in this project use on this computer. `names` is null while they follow the default. */
export type NewLaneChoices = { start: LaneStart; templateId: string | null; names: LaneBranchNaming | null };

/** `choices` as the rows of one project. */
export function newLaneChoiceRows({ start, templateId, names }: NewLaneChoices): Record<string, unknown> {
  return {
    [DEFAULTS_KEY]: { start, templateId },
    ...(names ? { [BRANCH_PATTERN_KEY]: names.branchPattern, [BRANCH_PATTERN_CHOSEN_KEY]: true } : {}),
    ...(names?.branchVars ? { [BRANCH_VARS_KEY]: names.branchVars } : {}),
    ...(names?.branchFallback ? { [BRANCH_FALLBACK_KEY]: names.branchFallback } : {}),
  };
}

function asBranchNaming(value: unknown): LaneBranchNaming | null {
  if (!isRecord(value) || typeof value.branchPattern !== "string") return null;
  const vars = normalizeLaneBranchVarConfigs(value.branchVars);
  return {
    branchPattern: normalizeLaneBranchPattern(value.branchPattern),
    ...(Object.keys(vars).length ? { branchVars: vars } : {}),
    ...(isRecord(value.branchFallback) ? { branchFallback: normalizeLaneBranchFallback(value.branchFallback) } : {}),
  };
}

function sameNaming(a: LaneBranchNaming | undefined, b: LaneBranchNaming | undefined): boolean {
  return JSON.stringify(asBranchNaming(a)) === JSON.stringify(asBranchNaming(b));
}

function asLaneTemplates(value: unknown): LaneTemplate[] | null {
  if (!Array.isArray(value)) return null;
  return value
    .filter((entry): entry is LaneTemplate => isRecord(entry) && typeof entry.id === "string" && entry.id.trim().length > 0)
    // One written by hand can have a number as its name, or none: then it shows by its id.
    .map((entry: Omit<LaneTemplate, "name"> & { name?: unknown }) => ({ ...entry, name: ["string", "number"].includes(typeof entry.name) ? String(entry.name) : entry.id }));
}

/**
 * Where a project's new-lane settings live: its defaults (where new lanes
 * start, which template they get) and its lane templates.
 *
 * They are account settings filed under the repository (`repo:<origin>`), so
 * changing them on one computer changes them on every computer and phone that
 * opens the same repository. While that account has no place for them (signed
 * out, or a project with no remote), a file on this computer holds them:
 * `projectNewLaneSettings.ts` picks which of the two stores is in use.
 *
 * Before anything is stored, the defaults fall back to the project's old
 * per-computer settings (`git.newLaneBaseSource`, `defaultLaneTemplate`,
 * `laneTemplates` in `local.yaml`), so nobody loses a choice they made.
 */
export function createNewLaneSettingsStore(args: {
  store: NewLaneAccountStore;
  /** Names the repository whose rows of the account these are; null when `store` is a file on this computer. */
  readOriginUrl: (() => string | null) | null;
  /** Which computer this is, as `setComputerBranchNames` names it; null when unknown. */
  computer?: () => string | null;
  /** Keeps keys and passwords inside templates in a file of their own on this computer. */
  templateSecrets?: LaneTemplateSecrets | null;
  legacy: () => {
    baseSource?: "local" | "remote" | null;
    defaultTemplateId?: string | null;
    templates?: LaneTemplate[] | null;
  };
  logger?: Pick<Logger, "warn"> | null;
}) {
  type SettingsLocation = NewLaneSettingsScope & { scope: string; readScopes: readonly string[] };

  let activeLocation: SettingsLocation | null = null;

  const computeLocation = (): SettingsLocation => {
    if (!args.readOriginUrl) return { scope: HERE_SCOPE, readScopes: [HERE_SCOPE, ACCOUNT_COPY_SCOPE], kind: "this-computer", repo: null };
    const keys = repositoryKeysOf(args.readOriginUrl());
    if (!keys) throw new Error("A project with no remote has no rows in the account.");
    return { scope: keys.write, readScopes: keys.read, kind: "account-repo", repo: keys.write.slice("repo:".length) };
  };

  const location = (): SettingsLocation => activeLocation ?? computeLocation();

  const withLocation = <T>(fn: (where: SettingsLocation) => T): T => {
    if (activeLocation) return fn(activeLocation);
    const where = computeLocation();
    activeLocation = where;
    try {
      return fn(where);
    } finally {
      activeLocation = null;
    }
  };

  const read = (key: string): unknown => {
    const where = location();
    try {
      // The first address holding the setting wins: the current one first.
      for (const scope of where.readScopes) {
        const value = args.store.get(scope, key);
        if (value !== undefined) return value;
      }
      return undefined;
    } catch (error) {
      args.logger?.warn("lanes.new_lane_settings.read_failed", {
        key,
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
  };

  const save = (scope: string, key: string, value: unknown): void => {
    if (args.store.set(scope, key, value) === false) {
      throw new AdeExpectedError("This wasn't saved to your account. Check that you're signed in.", "user");
    }
    const where = location();
    if (where.kind !== "account-repo" || scope !== where.scope) return;
    for (const other of where.readScopes) {
      if (other !== scope && !isDeepStrictEqual(args.store.get(other, key), value)) args.store.set(other, key, value);
    }
  };

  const write = (key: string, value: unknown): void => save(location().scope, key, value);

  const writeChanged = (key: string, value: unknown): void => {
    if (JSON.stringify(read(key) ?? null) !== JSON.stringify(value ?? null)) write(key, value);
  };

  const writeTemplates = (templates: LaneTemplate[]): void => {
    const split = args.templateSecrets?.split(templates, asLaneTemplates(read(TEMPLATES_KEY)) ?? []);
    write(TEMPLATES_KEY, split?.clean ?? templates);
    // After the account took them: a refused save must not lose the secrets here.
    split?.keepSecrets();
  };

  const legacyDefaults = (): NewLaneDefaults => {
    const legacy = args.legacy();
    return {
      start: { ...DEFAULT_LANE_START, on: legacy.baseSource === "local" ? "local" : "remote" },
      templateId: legacy.defaultTemplateId?.trim() || null,
      branchPattern: DEFAULT_LANE_BRANCH_PATTERN,
    };
  };

  /**
   * The pattern a person saved, or null to follow the default. Its own key
   * first, then the copy in the combined object (saved before the key
   * existed). Exactly `ade/{slug}` without the marker is the old default.
   * An older app that saves writes back the pattern it read, or `ade/{slug}`
   * when it had none; once the marker exists, that `ade/{slug}` reads as a choice.
   */
  const storedBranchPattern = (): string | null => {
    const own = read(BRANCH_PATTERN_KEY);
    const combined = read(DEFAULTS_KEY);
    return typeof own === "string" ? own : isRecord(combined) && typeof combined.branchPattern === "string" ? combined.branchPattern : null;
  };
  /** The stored pattern is the old `ade/{slug}` default, so it reads as the new one. */
  const oldDefaultBranchPattern = (): boolean =>
    storedBranchPattern() === LEGACY_LANE_BRANCH_PATTERN && read(BRANCH_PATTERN_CHOSEN_KEY) !== true;
  const savedBranchPattern = (): string | null => {
    const raw = storedBranchPattern();
    if (raw === null || oldDefaultBranchPattern()) return null;
    return normalizeLaneBranchPattern(raw);
  };
  /** The saved variable configs and fallback, only the parts that are set (older rows have none). */
  const savedBranchVarFields = (): Pick<NewLaneDefaults, "branchVars" | "branchFallback"> => {
    const vars = normalizeLaneBranchVarConfigs(read(BRANCH_VARS_KEY));
    const fallbackRaw = read(BRANCH_FALLBACK_KEY);
    return {
      ...(Object.keys(vars).length ? { branchVars: vars } : {}),
      ...(fallbackRaw && typeof fallbackRaw === "object" ? { branchFallback: normalizeLaneBranchFallback(fallbackRaw) } : {}),
    };
  };

  /** Only a repository on the account has other computers and other projects to share with. */
  const onAccount = (): boolean => location().kind === "account-repo" && Boolean(args.store.list && args.store.remove);

  const readAll = (key: string): unknown => {
    if (!onAccount()) return undefined;
    try {
      return args.store.get(ACCOUNT_SCOPE_ALL, key);
    } catch (error) {
      args.logger?.warn("lanes.new_lane_settings.read_failed", { key, error: error instanceof Error ? error.message : String(error) });
      return undefined;
    }
  };

  /** Every address: an older row of a renamed repository would come back. */
  const removeFrom = (scopes: readonly string[], key: string): void => {
    for (const scope of scopes) {
      if (args.store.get(scope, key) !== undefined && args.store.remove!(scope, key) === false) {
        throw new AdeExpectedError("This wasn't removed from your account. Check that you're signed in.", "user");
      }
    }
  };

  /** The computers with names of their own in these scopes; the first scope wins. Null: it uses the shared names here. */
  const computerRows = (scopes: readonly string[]): Map<string, LaneBranchNaming | null> => {
    const found = new Map<string, LaneBranchNaming | null>();
    if (!onAccount()) return found;
    try {
      for (const scope of scopes) {
        for (const row of args.store.list!(scope)) {
          const split = splitAccountDeviceSettingKey(row.key);
          if (split?.key !== BRANCH_NAMES_KEY || found.has(split.deviceId)) continue;
          const naming = asBranchNaming(row.value);
          if (naming) found.set(split.deviceId, isRecord(row.value) && row.value.followsShared === true ? null : naming);
        }
      }
    } catch (error) {
      args.logger?.warn("lanes.new_lane_settings.read_failed", {
        key: BRANCH_NAMES_KEY,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return found;
  };

  /** `sharing`: computers that use the shared names here, whatever they use in other projects. */
  const writeComputerRows = (
    scope: string,
    readScopes: readonly string[],
    computers: LaneBranchNames["computers"],
    sharing: { computers: readonly string[]; naming: LaneBranchNaming } | null = null,
  ): void => {
    for (const computer of computerRows(readScopes).keys()) {
      if (!computers.some((entry) => entry.computer === computer) && !sharing?.computers.includes(computer)) {
        removeFrom(readScopes, accountDeviceSettingKey(computer, BRANCH_NAMES_KEY)!);
      }
    }
    const here = computerRows(readScopes);
    for (const computer of sharing?.computers ?? []) {
      // The names are for versions that don't know `followsShared`.
      if (here.get(computer) !== null) save(scope, accountDeviceSettingKey(computer, BRANCH_NAMES_KEY)!, { ...asBranchNaming(sharing!.naming), followsShared: true });
    }
    for (const { computer, naming } of computers) {
      const key = accountDeviceSettingKey(computer, BRANCH_NAMES_KEY);
      if (!key) throw new Error("Name the computer these branch names are for.");
      const next = asBranchNaming(naming);
      if (JSON.stringify(args.store.get(scope, key)) !== JSON.stringify(next)) save(scope, key, next);
    }
  };

  /** The names saved for this project, or null when it has none of its own. */
  const projectBranchNaming = (): LaneBranchNaming | null => {
    const pattern = savedBranchPattern();
    const fields = savedBranchVarFields();
    if (pattern === null && Object.keys(fields).length === 0) return null;
    const naming = { branchPattern: pattern ?? DEFAULT_LANE_BRANCH_PATTERN, ...fields };
    const copy = asBranchNaming(readAll(BRANCH_NAMES_KEY)) ? asBranchNaming(read(BRANCH_NAMES_COPY_KEY)) : null;
    return copy && sameNaming(copy, naming) ? null : naming;
  };
  const allBranchNaming = (): LaneBranchNaming | null => asBranchNaming(readAll(BRANCH_NAMES_KEY));

  /**
   * First with a value wins: this project on the computer, this project, the
   * computer, every project, the default.
   */
  const branchNames = (): LaneBranchNames & { projects: NewLaneProjects } => {
    const project = projectBranchNaming();
    const here = computerRows(location().readScopes);
    const computers = project ? here : new Map([...computerRows([ACCOUNT_SCOPE_ALL]), ...here]);
    return {
      projects: project || here.size ? "this" : "all",
      everywhere: project ?? allBranchNaming() ?? { branchPattern: DEFAULT_LANE_BRANCH_PATTERN },
      computers: [...computers].flatMap(([computer, naming]) => naming ? [{ computer, naming }] : []),
    };
  };

  /** Where this project's lanes start when it has a start of its own, saved or from its old config. */
  const projectStart = (): LaneStart | null => {
    const stored = read(DEFAULTS_KEY);
    if (stored === undefined || stored === null) return args.legacy().baseSource ? legacyDefaults().start : null;
    if (isRecord(stored) && stored.startFollowsAll === true) return null;
    const { start } = normalizeNewLaneDefaults(stored);
    const copy = normalizeLaneStart(read(START_COPY_KEY));
    return copy && sameLaneStart(copy, start) ? null : start;
  };
  const allStart = (): LaneStart | null => {
    const start = normalizeLaneStart(readAll(START_KEY));
    return start && isSavableDefaultLaneStart(start) ? start : null;
  };

  return {
    /** What applies on this computer, whoever it is shared with. */
    choicesHere(): NewLaneChoices {
      return withLocation(() => {
        const here = this.computer();
        const names = branchNames();
        return {
          start: projectStart() ?? allStart() ?? DEFAULT_LANE_START,
          templateId: this.getDefaults().templateId,
          names: names.computers.find((entry) => entry.computer === here)?.naming ?? projectBranchNaming() ?? allBranchNaming(),
        };
      });
    },

    /** Saves what a person chose for this project on this computer; what is left out stays. */
    choose({ names, ...choices }: Partial<NewLaneChoices>): void {
      withLocation(() => {
        const here = this.computer();
        const before = onAccount() ? branchNames() : null;
        const own = names && before?.computers.some((entry) => entry.computer === here);
        if (own) {
          this.setBranchNames({ ...before!, computers: before!.computers.map((entry) => entry.computer === here ? { ...entry, naming: names } : entry) });
        }
        this.setDefaults(
          { ...this.getDefaults(), ...choices, ...(names && !own ? { branchPattern: names.branchPattern } : {}) },
          names && !own ? { patternPicked: true, branchVars: names.branchVars ?? null, branchFallback: names.branchFallback ?? null } : {},
        );
      });
    },

    scope(): NewLaneSettingsScope {
      return withLocation((where) => ({ kind: where.kind, repo: where.repo }));
    },

    /** New lanes moved from the old `ade/` default to `daex/`; no pattern was picked since. */
    branchPatternMovedFromOldDefault(): boolean {
      return withLocation(() => oldDefaultBranchPattern() && !allBranchNaming());
    },

    /** Which projects this project's start is shared with. */
    startProjects(): NewLaneProjects {
      return withLocation(() => (projectStart() ? "this" : "all"));
    },

    /** What every computer shares. Writes start from this; a new lane uses `getDefaultsHere`. */
    getDefaults(): NewLaneDefaults {
      return withLocation(() => {
        const stored = read(DEFAULTS_KEY);
        const defaults = stored === undefined || stored === null ? legacyDefaults() : normalizeNewLaneDefaults(stored);
        return { start: projectStart() ?? allStart() ?? DEFAULT_LANE_START, templateId: defaults.templateId, ...branchNames().everywhere };
      });
    },

    /** This computer, as its own branch names are saved for it. */
    computer(): string | null {
      return args.computer?.() ?? null;
    },

    /** The shared defaults with this computer's own branch names, when it has some. */
    getDefaultsHere(): NewLaneDefaults {
      return withLocation(() => {
        const { start, templateId, ...everywhere } = this.getDefaults();
        const here = this.computer();
        const own = here ? branchNames().computers.find((entry) => entry.computer === here)?.naming : undefined;
        return { start, templateId, ...(own ?? everywhere) };
      });
    },

    /** The shared branch names and the computers that differ; null for a project kept on this computer. */
    getBranchNames(): (LaneBranchNames & { projects: NewLaneProjects }) | null {
      return withLocation(() => (onAccount() ? branchNames() : null));
    },

    /**
     * Replaces the branch names, for every project or for this one. For every
     * project, this project follows them too; other projects keep theirs.
     */
    setBranchNames({ projects, everywhere, computers }: LaneBranchNames & { projects: NewLaneProjects }): void {
      withLocation((where) => {
        if (!onAccount()) {
          throw new AdeExpectedError("This project is saved on this computer only, so its branch names can't differ per computer. Add a remote and sign in first.", "user");
        }
        if (projects === "this") {
          const before = branchNames();
          const sameNames = sameNaming(before.everywhere, everywhere);
          const sameComputers = before.computers.length === computers.length
            && before.computers.every((entry) => sameNaming(entry.naming, computers.find(({ computer }) => computer === entry.computer)?.naming));
          // "Only this project" with nothing else changed takes every line as it is.
          const switching = before.projects === "all" && sameNames && sameComputers;
          if (!projectBranchNaming() && !switching && sameNames) {
            // Only what changed is this project's: the other computers keep
            // following what they use in every project.
            const here = computerRows(where.readScopes);
            const followed = computerRows([ACCOUNT_SCOPE_ALL]);
            const changed = computers.filter(({ computer, naming }) => here.has(computer) || !sameNaming(followed.get(computer) ?? undefined, naming));
            // One taken off the list shares these names here, whatever it uses elsewhere.
            const left = [...followed.keys()].filter((id) => !computers.some((entry) => entry.computer === id));
            writeComputerRows(where.scope, where.readScopes, changed, { computers: left, naming: everywhere });
            return;
          }
          this.setDefaults(
            { ...this.getDefaults(), branchPattern: everywhere.branchPattern },
            { patternPicked: true, branchVars: everywhere.branchVars ?? null, branchFallback: everywhere.branchFallback ?? null },
          );
          writeComputerRows(where.scope, where.readScopes, computers);
          return;
        }
        const before = branchNames();
        const naming = asBranchNaming(everywhere)!;
        const sameComputers = before.computers.length === computers.length
          && before.computers.every((entry) => sameNaming(entry.naming, computers.find(({ computer }) => computer === entry.computer)?.naming));
        // A change to one computer leaves the shared names alone: another computer may have just changed them.
        // With nothing else changed, the person picked the names in effect, which makes them a choice.
        if (before.projects !== "all" || !sameNaming(before.everywhere, naming) || (sameComputers && !allBranchNaming())) {
          save(ACCOUNT_SCOPE_ALL, BRANCH_NAMES_KEY, naming);
          writeChanged(BRANCH_NAMES_COPY_KEY, naming);
          writeChanged(BRANCH_PATTERN_KEY, naming.branchPattern);
          writeChanged(BRANCH_PATTERN_CHOSEN_KEY, true);
          writeChanged(BRANCH_VARS_KEY, naming.branchVars ?? null);
          writeChanged(BRANCH_FALLBACK_KEY, naming.branchFallback ?? null);
          const combined = read(DEFAULTS_KEY);
          if (isRecord(combined)) writeChanged(DEFAULTS_KEY, { ...combined, branchPattern: naming.branchPattern });
        }
        writeComputerRows(ACCOUNT_SCOPE_ALL, [ACCOUNT_SCOPE_ALL], computers);
        writeComputerRows(where.scope, where.readScopes, []);
      });
    },

    /**
     * `patternPicked`: the caller set the branch pattern itself (Settings, the
     * CLI), so even the pattern in effect is stored as a choice. Picking the
     * `daex/` preset after the move from `ade/` keeps it and ends the note.
     *
     * `branchVars` / `branchFallback`: left out keeps the saved value, null
     * clears it. (`next.branchVars` is ignored: a save of the start carries
     * what it read, and must not rewrite them.)
     *
     * `startProjects`: who `next.start` is for. Left out, a changed start is
     * this project's own.
     */
    setDefaults(
      next: NewLaneDefaults,
      options: {
        patternPicked?: boolean;
        branchVars?: Record<string, LaneBranchVarConfig> | null;
        branchFallback?: LaneBranchFallbackConfig | null;
        startProjects?: NewLaneProjects;
      } = {},
    ): NewLaneDefaults {
      return withLocation(() => {
        const normalized = normalizeNewLaneDefaults(next);
        const before = this.getDefaults();
        const saved = savedBranchPattern();
        // Otherwise only a pattern that differs from the one in effect is a
        // pick; a save of the start or template carries the pattern it was
        // shown, and must not turn the default into a stored choice.
        let picked = options.patternPicked === true || normalized.branchPattern !== before.branchPattern;
        let { branchVars, branchFallback } = options;
        const all = allBranchNaming();
        if (all && !projectBranchNaming() && (picked || branchVars !== undefined || branchFallback !== undefined)) {
          // The project followed every project's names and now gets its own:
          // the parts this save leaves out stay as they were.
          picked = true;
          branchVars = branchVars === undefined ? all.branchVars ?? null : branchVars;
          branchFallback = branchFallback === undefined ? all.branchFallback ?? null : branchFallback;
        }
        const pattern = picked ? normalized.branchPattern : saved;
        const startFollowsAll = options.startProjects
          ? options.startProjects === "all"
          : !projectStart() && sameLaneStart(normalized.start, before.start);
        if (options.startProjects === "all") {
          if (!onAccount()) throw new AdeExpectedError("Sign in to share this with your other projects.", "user");
          save(ACCOUNT_SCOPE_ALL, START_KEY, normalized.start);
        }
        // The combined object keeps a chosen pattern too, for brains that read
        // it from there; without one, an older brain uses its own default.
        write(DEFAULTS_KEY, {
          start: normalized.start,
          templateId: normalized.templateId,
          ...(pattern ? { branchPattern: pattern } : {}),
          ...(startFollowsAll ? { startFollowsAll: true } : {}),
        });
        writeChanged(START_COPY_KEY, startFollowsAll ? normalized.start : null);
        // From here on this project's rows are its own names, not a copy.
        if (picked || branchVars !== undefined || branchFallback !== undefined) writeChanged(BRANCH_NAMES_COPY_KEY, null);
        if (picked) {
          // The pattern before the marker: if the marker write fails, a picked
          // `ade/{slug}` reads as the default rather than an unpicked one as a choice.
          write(BRANCH_PATTERN_KEY, normalized.branchPattern);
          write(BRANCH_PATTERN_CHOSEN_KEY, true);
        }
        if (branchVars !== undefined) {
          const vars = normalizeLaneBranchVarConfigs(branchVars);
          write(BRANCH_VARS_KEY, Object.keys(vars).length ? vars : null);
        }
        if (branchFallback !== undefined) {
          write(BRANCH_FALLBACK_KEY, branchFallback ? normalizeLaneBranchFallback(branchFallback) : null);
        }
        return this.getDefaults();
      });
    },

    /** The account copy of this project's templates; the old per-computer list until one is saved. */
    getTemplates(): LaneTemplate[] {
      return withLocation(() => {
        const saved = asLaneTemplates(read(TEMPLATES_KEY));
        if (!saved) return args.legacy().templates ?? [];
        return args.templateSecrets?.join(saved) ?? saved;
      });
    },

    /** The saved list as the store holds it, without this computer's keys; null when none is saved. */
    storedTemplates(): LaneTemplate[] | null {
      return withLocation(() => asLaneTemplates(read(TEMPLATES_KEY)));
    },

    setTemplates(templates: LaneTemplate[]): void {
      withLocation(() => {
        writeTemplates(templates);
      });
    },

    /**
     * Write the old per-computer choices to the account once, where the
     * account has none yet (account project plan, slice Y2). Call after the
     * account store has synced, so another computer's choice is known. Only
     * an account-backed store under a repository does this; never throws.
     */
    adoptLegacySettings(): { defaults: boolean; templates: boolean } {
      return withLocation((where) => {
        const adopted = { defaults: false, templates: false };
        if (where.kind !== "account-repo") return adopted;
        try {
          const legacy = args.legacy();
          if ((legacy.baseSource || legacy.defaultTemplateId?.trim()) && read(DEFAULTS_KEY) == null) {
            // Without the pattern: nobody chose one, so the project keeps
            // following the default (it moved from `ade/` to `daex/`).
            const { branchPattern: _unchosen, ...legacyChoices } = legacyDefaults();
            write(DEFAULTS_KEY, { ...legacyChoices, ...(legacy.baseSource ? {} : { startFollowsAll: true }) });
            if (!legacy.baseSource) writeChanged(START_COPY_KEY, legacyChoices.start);
            adopted.defaults = true;
          }
          if (legacy.templates?.length && read(TEMPLATES_KEY) == null) {
            writeTemplates(legacy.templates);
            adopted.templates = true;
          }
          // Reading them keeps the keys older versions shared on this computer too.
          this.getTemplates();
        } catch (error) {
          args.logger?.warn("lanes.new_lane_settings.adopt_failed", { error: error instanceof Error ? error.name : "unknown" });
        }
        return adopted;
      });
    },
  };
}

export type NewLaneSettingsStore = ReturnType<typeof createNewLaneSettingsStore>;

const PROJECT_ORIGIN_CACHE_TTL_MS = 60_000;
const PROJECT_ORIGIN_CACHE_MAX = 256;
const sharedProjectOriginCache = new Map<string, { value: string | null; at: number }>();
const sharedProjectOriginRefreshes = new Map<string, Promise<void>>();

function rememberSharedProjectOrigin(key: string, value: string | null, at: number): void {
  if (sharedProjectOriginCache.size >= PROJECT_ORIGIN_CACHE_MAX && !sharedProjectOriginCache.has(key)) {
    const oldest = sharedProjectOriginCache.keys().next().value;
    if (oldest !== undefined) sharedProjectOriginCache.delete(oldest);
  }
  sharedProjectOriginCache.set(key, { value, at });
}

function refreshSharedProjectOriginAsync(projectRoot: string, key: string): Promise<void> {
  const existing = sharedProjectOriginRefreshes.get(key);
  if (existing) return existing;
  const promise = readGitOriginUrlAsync(projectRoot, { throwOnTransient: true })
    .then((raw) => {
      rememberSharedProjectOrigin(key, canonicalGitOriginUrl(raw), Date.now());
    })
    .catch(() => {
      // Keep the prior cached answer on transient failure; back off retries for the TTL window.
      const current = sharedProjectOriginCache.get(key);
      if (current && current.at > 0) current.at = Date.now();
    })
    .finally(() => {
      if (sharedProjectOriginRefreshes.get(key) === promise) {
        sharedProjectOriginRefreshes.delete(key);
      }
    });
  sharedProjectOriginRefreshes.set(key, promise);
  return promise;
}

/**
 * The project's canonical origin URL, refreshed at most once a minute off the
 * event loop. Every account-repo settings read resolves its storage key from
 * the origin, and a remote changes rarely.
 *
 * When `readOriginUrl` is omitted (the Brain default), readers for the same
 * project share one stale-while-revalidate cache backed by `readGitOriginUrlAsync`
 * and pre-warm it immediately on construction. If a synchronous call still
 * arrives before the first async warm finishes, it resolves once via
 * `readGitOriginUrlFromConfigOrGit` so repositories using `[include]` /
 * `[includeIf]` / global remotes never read or write the wrong scope; every
 * subsequent 60 s refresh stays strictly off the event loop.
 */
export function createCachedProjectOriginReader(
  projectRoot: string,
  readOriginUrl?: () => string | null,
): () => string | null {
  if (readOriginUrl) {
    let origin: { value: string | null; at: number } | null = null;
    return () => {
      const now = Date.now();
      if (!origin || now - origin.at > PROJECT_ORIGIN_CACHE_TTL_MS) origin = { value: readOriginUrl(), at: now };
      return origin.value;
    };
  }

  const key = pathKey(path.resolve(projectRoot));
  const initial = sharedProjectOriginCache.get(key);
  if (!initial || Date.now() - initial.at > PROJECT_ORIGIN_CACHE_TTL_MS) {
    void refreshSharedProjectOriginAsync(projectRoot, key);
  }

  return () => {
    const now = Date.now();
    const cached = sharedProjectOriginCache.get(key);
    if (cached) {
      sharedProjectOriginCache.delete(key);
      sharedProjectOriginCache.set(key, cached);
      if (now - cached.at > PROJECT_ORIGIN_CACHE_TTL_MS) {
        void refreshSharedProjectOriginAsync(projectRoot, key);
      }
      return cached.value;
    }
    const resolved = canonicalGitOriginUrl(readGitOriginUrlFromConfigOrGit(projectRoot));
    rememberSharedProjectOrigin(key, resolved, now);
    return resolved;
  };
}
