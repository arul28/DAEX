import fs from "node:fs";
import path from "node:path";
import { resolveDefaultAdeHome } from "../../../shared/adeDirNames";
import { BRAIN_OWNED_APP_SETTINGS, isBrainOwnedAppSetting, type BrainOwnedAppSetting, type DesktopAppSettingValue } from "../../../shared/desktopAppSettings";
import { AdeExpectedError } from "../../../shared/expectedError";
import { DEFAULT_AUTO_UPDATE_PREFERENCES, type AutoUpdateSwitches, type UpdateInstallTiming } from "../../../shared/types/core";
import { installTimingFromSwitches, switchesFromInstallTiming } from "../../../shared/updateInstallTiming";
import {
  BUILT_IN_BROWSER_SEARCH_ENGINES, BUILT_IN_BROWSER_SETTINGS_DEFAULTS,
  BUILT_IN_BROWSER_TAB_LIMIT_MAX, BUILT_IN_BROWSER_TAB_LIMIT_MIN, type BuiltInBrowserSettings,
} from "../../../shared/types/builtInBrowser";
import { writeFileAtomic } from "../state/durableFile";
import { withSyncFileLock } from "../state/syncFileLock";

type Values = {
  "updates.automatic": boolean;
  "updates.onlyWhenIdle": boolean;
  "browser.tabLimit": number;
  "browser.downloadDir": string | null;
  "browser.searchEngine": BuiltInBrowserSettings["searchEngine"];
};

// Missing keys fall back to legacy state. Null follows the product default,
// even when an older desktop saved a different value before a headless reset.
type Saved = { [K in keyof Values]?: Values[K] | null };

const defaults: Values = {
  "updates.automatic": DEFAULT_AUTO_UPDATE_PREFERENCES.automaticInstall,
  "updates.onlyWhenIdle": DEFAULT_AUTO_UPDATE_PREFERENCES.onlyWhenIdle,
  "browser.tabLimit": BUILT_IN_BROWSER_SETTINGS_DEFAULTS.tabLimit,
  "browser.downloadDir": BUILT_IN_BROWSER_SETTINGS_DEFAULTS.downloadDir,
  "browser.searchEngine": BUILT_IN_BROWSER_SETTINGS_DEFAULTS.searchEngine,
};

function valid(key: BrainOwnedAppSetting, value: unknown): boolean {
  switch (key) {
    case "updates.automatic":
    case "updates.onlyWhenIdle": return typeof value === "boolean";
    case "browser.tabLimit": return typeof value === "number" && Number.isInteger(value)
      && value >= BUILT_IN_BROWSER_TAB_LIMIT_MIN && value <= BUILT_IN_BROWSER_TAB_LIMIT_MAX;
    case "browser.downloadDir": return value === null || (typeof value === "string" && !value.includes("\0") && path.isAbsolute(value));
    case "browser.searchEngine": return value === "custom" || BUILT_IN_BROWSER_SEARCH_ENGINES.some(({ id }) => id === value);
  }
}

function parse(raw: string): Saved {
  let data: unknown;
  try { data = JSON.parse(raw); }
  catch { throw new Error("Invalid machine app settings JSON."); }
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Invalid machine app settings.");
  const saved = data as Saved;
  for (const key of BRAIN_OWNED_APP_SETTINGS) {
    if (saved[key] != null && !valid(key, saved[key])) throw new Error(`Invalid machine setting ${key}.`);
  }
  return saved;
}

function missing(error: unknown): Saved {
  if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
  throw error;
}

export function updateOverrides(values: Saved): Partial<AutoUpdateSwitches> {
  return {
    ...(values["updates.automatic"] !== undefined ? { automaticInstall: values["updates.automatic"] ?? defaults["updates.automatic"] } : {}),
    ...(values["updates.onlyWhenIdle"] !== undefined ? { onlyWhenIdle: values["updates.onlyWhenIdle"] ?? defaults["updates.onlyWhenIdle"] } : {}),
  };
}

// Older desktops persisted these preferences only in ade-state.json. Read
// just the requested field, without migrating browser grants or custom URLs.
function legacyChoice(file: string, key: BrainOwnedAppSetting): DesktopAppSettingValue | undefined {
  let state;
  try {
    state = JSON.parse(fs.readFileSync(file, "utf8")) as {
      autoUpdatePreferences?: Partial<AutoUpdateSwitches>;
      builtInBrowserSettings?: Partial<BuiltInBrowserSettings>;
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error("Could not read previous desktop settings.");
  }
  const value = {
    "updates.automatic": state?.autoUpdatePreferences?.automaticInstall,
    "updates.onlyWhenIdle": state?.autoUpdatePreferences?.onlyWhenIdle,
    "browser.tabLimit": state?.builtInBrowserSettings?.tabLimit,
    "browser.downloadDir": state?.builtInBrowserSettings?.downloadDir,
    "browser.searchEngine": state?.builtInBrowserSettings?.searchEngine,
  }[key];
  return valid(key, value) ? value : undefined;
}

/** Share only the five machine choices. Browser grants and custom URLs stay in Desktop. */
export function brainOwnedAppSettings(adeDir = path.resolve(process.env.ADE_HOME?.trim() || resolveDefaultAdeHome())) {
  const file = path.join(adeDir, "machine-app-settings.json");
  const read = (): Saved => {
    try { return parse(fs.readFileSync(file, "utf8")); }
    catch (error) { return missing(error); }
  };
  const patch = (changes: Partial<Record<BrainOwnedAppSetting, DesktopAppSettingValue | undefined>>) => {
    fs.mkdirSync(adeDir, { recursive: true, mode: 0o700 });
    withSyncFileLock(`${file}.lock`, () => {
      const values = read();
      let changed = false;
      for (const [key, value] of Object.entries(changes)) {
        if (!isBrainOwnedAppSetting(key)) throw new Error("Unknown machine app setting.");
        const next = value ?? null;
        if (value !== undefined && !valid(key, value)) throw new AdeExpectedError(`Invalid value for ${key}.`, "user");
        if (values[key] === next) continue;
        Object.assign(values, { [key]: next });
        changed = true;
      }
      if (changed) writeFileAtomic(file, JSON.stringify(values), { mode: 0o600, fsync: true, renameOnly: true });
    }, { strict: true });
  };
  const get = (key: BrainOwnedAppSetting, desktopStatePath?: () => string | null) => {
    const saved = read()[key];
    if (saved !== undefined) return saved ?? defaults[key];
    const legacy = desktopStatePath?.();
    return (legacy && legacyChoice(legacy, key)) ?? defaults[key];
  };
  return {
    read,
    patch,
    get,
    set: (key: BrainOwnedAppSetting, value: DesktopAppSettingValue | undefined) => patch({ [key]: value }),
    clear: (key: BrainOwnedAppSetting) => patch({ [key]: undefined }),
    getInstallTiming: (desktopStatePath?: () => string | null): UpdateInstallTiming => installTimingFromSwitches({
      automaticInstall: get("updates.automatic", desktopStatePath) === true,
      onlyWhenIdle: get("updates.onlyWhenIdle", desktopStatePath) === true,
    }),
    /** Kept as the two switches it replaced, which every build and the brain read. */
    setInstallTiming(timing: UpdateInstallTiming) {
      if (timing === "manual") {
        patch({ "updates.automatic": false });
        return;
      }
      const switches = switchesFromInstallTiming(timing);
      patch({ "updates.automatic": switches.automaticInstall, "updates.onlyWhenIdle": switches.onlyWhenIdle });
    },
    async readUpdatesPreferences() {
      return updateOverrides(await fs.promises.readFile(file, "utf8").then(parse, missing));
    },
  };
}
