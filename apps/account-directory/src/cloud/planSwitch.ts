import { isPlanProvider, providerPlanSwitchOn, type PlanProvider } from "../../../desktop/src/shared/providerPlans";
import type { CloudEnv } from "./store";
import { accountOnBeta, channelTemplate, readUpdateTargets } from "./updates";

/**
 * Whether a Claude or ChatGPT subscription runs in Cloud Chat for an account.
 * Two things must be true: the provider's switch is on (`CLOUD_CLAUDE_SUBSCRIPTION`,
 * `CLOUD_CODEX_SUBSCRIPTION`), and the channel's promoted Cloud image knows the
 * plans. A merge puts this Worker live at once, while a new computer still runs
 * the last release, which refuses such a chat. `promote-template.mjs --move`
 * records the first promoted build per channel (`provider_plans_ready_beta`,
 * `provider_plans_ready_stable`, never overwritten). Comparing the channel's
 * current image build against that floor turns plans on at promotion and turns
 * them back off automatically if `--move-back` rolls back to an older image,
 * without trusting client `/booted` reports.
 */
type PlanEnv = Pick<CloudEnv, "DB" | "CLOUD_CLAUDE_SUBSCRIPTION" | "CLOUD_CODEX_SUBSCRIPTION">;

const READY_KEYS = { stable: "provider_plans_ready_stable", beta: "provider_plans_ready_beta" } as const;

function templateBuildOf(image: string | null | undefined): number | null {
  const match = image?.trim().match(/@(\d+)$/);
  if (!match) return null;
  const build = Number(match[1]);
  return Number.isSafeInteger(build) && build > 0 ? build : null;
}

function imageMeetsFloor(current: string | null, floor: string | null): boolean {
  if (!floor) return false;
  if (!current) return true;
  const currentBuild = templateBuildOf(current);
  const floorBuild = templateBuildOf(floor);
  if (currentBuild !== null && floorBuild !== null) return currentBuild >= floorBuild;
  return current === floor;
}

async function readyChannels(env: Pick<CloudEnv, "DB">): Promise<{ stable: boolean; beta: boolean }> {
  const [rows, targets] = await Promise.all([
    env.DB.prepare("select key, value from cloud_settings where key in (?, ?)")
      .bind(READY_KEYS.stable, READY_KEYS.beta).all<{ key: string; value: string }>(),
    readUpdateTargets(env),
  ]);
  const floors = new Map((rows.results ?? []).map((row) => [row.key, row.value?.trim() || null]));
  return {
    stable: imageMeetsFloor(channelTemplate(targets, "stable"), floors.get(READY_KEYS.stable) ?? null),
    // When `template_version_beta` is unset, `channelTemplate` falls back to the legacy Stable image.
    beta: imageMeetsFloor(
      channelTemplate(targets, "beta"),
      floors.get(targets.beta ? READY_KEYS.beta : READY_KEYS.stable) ?? null,
    ),
  };
}

/** The providers whose subscription runs in Cloud Chat, and whose sign-in may be saved for every computer. */
export async function planProvidersOn(env: PlanEnv, userId: string, now: number): Promise<Record<PlanProvider, boolean>> {
  const claude = providerPlanSwitchOn(env.CLOUD_CLAUDE_SUBSCRIPTION);
  const codex = providerPlanSwitchOn(env.CLOUD_CODEX_SUBSCRIPTION);
  if (!claude && !codex) return { claude, codex };
  const [ready, onBeta] = await Promise.all([readyChannels(env), accountOnBeta(env, userId, now)]);
  return (onBeta ? ready.beta : ready.stable) ? { claude, codex } : { claude: false, codex: false };
}

export async function planRunsInCloudChat(env: PlanEnv, userId: string, provider: string, now: number): Promise<boolean> {
  return isPlanProvider(provider) && (await planProvidersOn(env, userId, now))[provider];
}
