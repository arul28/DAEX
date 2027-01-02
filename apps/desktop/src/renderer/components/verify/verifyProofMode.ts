import type { VerifyEnvironmentConfig, VerifyRepoConfig, VerifyRepoConfigChange } from "../../../shared/verify/verifyTypes";
import { registerAccountOwnedCache } from "../../state/accountOwnedCaches";

/**
 * Visual proof mode for DAEX Verify reviews.
 *
 * Kept forward-compatible with the server schema: reads `proofMode` directly
 * when present, keeps a per-account session memory when talking to an older
 * server that has not persisted `proofMode` yet, and safely defaults to `"auto"`.
 */
const VERIFY_PROOF_MODES = ["auto", "always", "code_only"] as const;
export type VerifyProofMode = (typeof VERIFY_PROOF_MODES)[number];

type VerifyProofModeOption = {
  id: VerifyProofMode;
  title: string;
  shortLabel: string;
  badge?: string;
  text: string;
};

export const PROOF_MODE_OPTIONS: readonly VerifyProofModeOption[] = [
  {
    id: "auto",
    title: "Auto",
    shortLabel: "Auto visual proof",
    badge: "Recommended",
    text: "Lets DAEX decide when to attach screenshots or video proof.",
  },
  {
    id: "always",
    title: "Always attach visual proof",
    shortLabel: "Always visual proof",
    text: "Captures screenshots or video on every review — runs a little longer.",
  },
  {
    id: "code_only",
    title: "Code only",
    shortLabel: "Code only",
    text: "Fastest. Proves bugs with repro scripts without booting your app.",
  },
];

const sessionOverrides = new Map<string, VerifyProofMode>();
registerAccountOwnedCache("verify: proofMode", () => sessionOverrides.clear());

export function isVerifyProofMode(value: unknown): value is VerifyProofMode {
  return value === "auto" || value === "always" || value === "code_only";
}

/** Remember a user's explicit choice for the current account session if the server does not echo `proofMode` yet. */
export function rememberVerifyProofMode(repo: string, mode: VerifyProofMode): void {
  sessionOverrides.set(repo.toLowerCase(), mode);
}

/** Extract `proofMode` from a config patch if present. */
export function proofModeInChange(change: VerifyRepoConfigChange): VerifyProofMode | null {
  const direct = (change as VerifyRepoConfigChange & { proofMode?: unknown }).proofMode;
  if (isVerifyProofMode(direct)) return direct;
  const nested = (change.environmentConfig as (VerifyRepoConfigChange["environmentConfig"] & { proofMode?: unknown }) | undefined)?.proofMode;
  return isVerifyProofMode(nested) ? nested : null;
}

/** True when a repository's boot recipe has both a start command and a port, matching `verifyPipeline.openApp`. */
export function hasBootableAppRecipe(recipe: VerifyEnvironmentConfig["bootRecipe"] | null | undefined): boolean {
  return Boolean(recipe?.start?.trim() && recipe.port);
}

/** Read a repository's visual proof mode safely, falling back to `"auto"`. */
export function readVerifyProofMode(config: VerifyRepoConfig, repo?: string): VerifyProofMode {
  const direct = (config as VerifyRepoConfig & { proofMode?: unknown }).proofMode;
  if (isVerifyProofMode(direct)) return direct;
  const nested = (config.environmentConfig as VerifyRepoConfig["environmentConfig"] & { proofMode?: unknown }).proofMode;
  if (isVerifyProofMode(nested)) return nested;
  if (repo) {
    const remembered = sessionOverrides.get(repo.toLowerCase());
    if (remembered) return remembered;
  }
  // Pre-PR-6 fallback: if a repo already has a bootable app recipe configured and
  // explicitly switched `environmentConfig.mode` to `code_only`, preserve that choice across reloads.
  if (hasBootableAppRecipe(config.environmentConfig.bootRecipe) && config.environmentConfig.mode === "code_only") {
    return "code_only";
  }
  return "auto";
}

/** Attach `proofMode` onto a config object when preserving it across optimistic updates. */
export function withProofMode(config: VerifyRepoConfig, mode: VerifyProofMode): VerifyRepoConfig {
  return { ...config, proofMode: mode } as VerifyRepoConfig;
}

/**
 * Build a config patch that writes `proofMode` without forcing `code_and_ui`
 * on repos that do not have an app boot recipe yet (which would otherwise
 * serialize concurrent runs to 1 at a time in the engine).
 */
export function proofModeConfigChange(
  mode: VerifyProofMode,
  currentEnv?: Pick<VerifyEnvironmentConfig, "bootRecipe" | "mode"> | null,
): VerifyRepoConfigChange {
  if (mode === "code_only") {
    return {
      proofMode: mode,
      environmentConfig: { mode: "code_only" },
    } as VerifyRepoConfigChange;
  }
  const hasBootRecipe = hasBootableAppRecipe(currentEnv?.bootRecipe);
  return {
    proofMode: mode,
    ...(hasBootRecipe ? { environmentConfig: { mode: "code_and_ui" } } : {}),
  } as VerifyRepoConfigChange;
}

export function proofModeShortLabel(mode: VerifyProofMode): string {
  return PROOF_MODE_OPTIONS.find((option) => option.id === mode)?.shortLabel ?? "Auto visual proof";
}
