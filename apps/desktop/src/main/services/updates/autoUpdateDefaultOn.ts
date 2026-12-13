/**
 * The machine's automatic-install preference across builds, in `ade-state.json`.
 * Shared by the desktop's `autoUpdateService` and the closed-app Brain
 * (`brainQuietAutoUpdater.ts`), so a machine that never opens the desktop
 * (a headless Linux box, an SSH host) moves through the same steps:
 *
 * 1. Past the build "Go back" left (`wentBackFrom`): the pause ends, and
 *    automatic install comes back on if Go back is what turned it off.
 * 2. Once per machine (`autoUpdateDefaultOnMigratedV1`): the legacy `false`
 *    default turns on, unless a Go back pause is still active, which keeps
 *    it off and marks `pausedAutomaticInstall` so step 1 restores it later.
 *    After the flag is set, a person's opt-out is never touched again.
 */
import { DEFAULT_AUTO_UPDATE_PREFERENCES } from "../../../shared/types/core";
import { compareUpdateVersions } from "../../../shared/updateVersions";
import type { GlobalState } from "../state/globalState";

/** Step 1, or null while the Go back pause still applies (or there is none). */
export function clearPassedWentBack(
  state: GlobalState,
  currentVersion: string,
): { state: GlobalState; leftVersion: string; resumed: boolean } | null {
  const wentBackFrom = state.wentBackFrom;
  if (!wentBackFrom || typeof wentBackFrom.version !== "string") return null;
  if (compareUpdateVersions(currentVersion, wentBackFrom.version) <= 0) return null;
  const resumed = wentBackFrom.pausedAutomaticInstall === true
    && state.autoUpdatePreferences?.automaticInstall === false;
  return {
    state: {
      ...state,
      wentBackFrom: undefined,
      ...(resumed ? { autoUpdatePreferences: { ...state.autoUpdatePreferences!, automaticInstall: true } } : {}),
    },
    leftVersion: wentBackFrom.version,
    resumed,
  };
}

export type AutoUpdateDefaultOnFacts = {
  previousAutomaticInstall: boolean | null;
  deferredForRollback: boolean;
  onlyWhenIdle: boolean;
};

/** Step 2, or null once the machine was migrated. */
export function migrateAutoUpdateDefaultOn(
  state: GlobalState,
  currentVersion: string,
): { state: GlobalState; facts: AutoUpdateDefaultOnFacts } | null {
  if (state.autoUpdateDefaultOnMigratedV1) return null;
  const wentBack = state.wentBackFrom;
  const previous = state.autoUpdatePreferences?.automaticInstall;
  const facts: AutoUpdateDefaultOnFacts = {
    previousAutomaticInstall: typeof previous === "boolean" ? previous : null,
    deferredForRollback: Boolean(
      wentBack
      && typeof wentBack.version === "string"
      && compareUpdateVersions(currentVersion, wentBack.version) <= 0,
    ),
    onlyWhenIdle: typeof state.autoUpdatePreferences?.onlyWhenIdle === "boolean"
      ? state.autoUpdatePreferences.onlyWhenIdle
      : DEFAULT_AUTO_UPDATE_PREFERENCES.onlyWhenIdle,
  };
  const migrated: GlobalState = facts.deferredForRollback && wentBack
    ? {
        ...state,
        autoUpdateDefaultOnMigratedV1: true,
        autoUpdatePreferences: { automaticInstall: false, onlyWhenIdle: facts.onlyWhenIdle },
        wentBackFrom: { ...wentBack, pausedAutomaticInstall: true },
      }
    : {
        ...state,
        autoUpdateDefaultOnMigratedV1: true,
        autoUpdatePreferences: { automaticInstall: true, onlyWhenIdle: facts.onlyWhenIdle },
      };
  return { state: migrated, facts };
}

export type AutoUpdatePreferenceReconcile = {
  state: GlobalState;
  wentBackCleared: { leftVersion: string; resumed: boolean } | null;
  defaultOnMigrated: AutoUpdateDefaultOnFacts | null;
};

/** Steps 1 and 2 on one state; `state` is unchanged (same object) when neither applies. */
export function reconcileAutoUpdatePreferences(state: GlobalState, currentVersion: string): AutoUpdatePreferenceReconcile {
  const cleared = clearPassedWentBack(state, currentVersion);
  const afterStep1 = cleared?.state ?? state;
  const migrated = migrateAutoUpdateDefaultOn(afterStep1, currentVersion);
  return {
    state: migrated?.state ?? afterStep1,
    wentBackCleared: cleared ? { leftVersion: cleared.leftVersion, resumed: cleared.resumed } : null,
    defaultOnMigrated: migrated?.facts ?? null,
  };
}
