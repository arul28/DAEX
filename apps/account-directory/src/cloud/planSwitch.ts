import { isPlanProvider, providerPlanSwitchOn, type PlanProvider } from "../../../desktop/src/shared/providerPlans";
import { CLOUD_PROVIDER_PLANS_FEATURE } from "./contract";
import { namesFeature, type CloudEnv } from "./store";
import { accountOnBeta, channelTemplate, readUpdateTargets } from "./updates";

/**
 * Whether a Claude or ChatGPT subscription runs in Cloud Chat for an account.
 * Two things must be true: the provider's switch is on (`CLOUD_CLAUDE_SUBSCRIPTION`,
 * `CLOUD_CODEX_SUBSCRIPTION`), and the account's Cloud computers run a DAEX that
 * knows the plans. A merge puts this Worker live at once, while a new computer
 * still runs the last release, which refuses such a chat. So each channel
 * starts off and turns on by itself, for good, at the first boot report of
 * `provider_plans` from a computer on that channel's live image.
 */
type PlanEnv = Pick<CloudEnv, "DB" | "CLOUD_CLAUDE_SUBSCRIPTION" | "CLOUD_CODEX_SUBSCRIPTION">;

const READY_KEYS = { stable: "provider_plans_ready_stable", beta: "provider_plans_ready_beta" } as const;

async function readyChannels(env: Pick<CloudEnv, "DB">): Promise<{ stable: boolean; beta: boolean }> {
  const rows = await env.DB.prepare("select key from cloud_settings where key in (?, ?)")
    .bind(READY_KEYS.stable, READY_KEYS.beta).all<{ key: string }>();
  const keys = new Set((rows.results ?? []).map((row) => row.key));
  return { stable: keys.has(READY_KEYS.stable), beta: keys.has(READY_KEYS.beta) };
}

/** The providers whose subscription runs in Cloud Chat, and whose sign-in may be saved for every computer. */
export async function planProvidersOn(env: PlanEnv, userId: string, now: number): Promise<Record<PlanProvider, boolean>> {
  const claude = providerPlanSwitchOn(env.CLOUD_CLAUDE_SUBSCRIPTION);
  const codex = providerPlanSwitchOn(env.CLOUD_CODEX_SUBSCRIPTION);
  if (!claude && !codex) return { claude, codex };
  const ready = await readyChannels(env);
  return ready.stable || (ready.beta && await accountOnBeta(env, userId, now)) ? { claude, codex } : { claude: false, codex: false };
}

export async function planRunsInCloudChat(env: PlanEnv, userId: string, provider: string, now: number): Promise<boolean> {
  return isPlanProvider(provider) && (await planProvidersOn(env, userId, now))[provider];
}

/** A computer's boot report: its channel's image knows the plans. An image of both channels speaks for both. */
export async function notePlansReady(env: Pick<CloudEnv, "DB">, templateVersion: string | null, features: string | null, now: number): Promise<void> {
  if (!templateVersion || !namesFeature(features, CLOUD_PROVIDER_PLANS_FEATURE)) return;
  const ready = await readyChannels(env);
  if (ready.stable && ready.beta) return;
  const targets = await readUpdateTargets(env);
  for (const channel of ["stable", "beta"] as const) {
    if (ready[channel] || channelTemplate(targets, channel) !== templateVersion) continue;
    await env.DB.prepare("insert into cloud_settings (key, value, updated_at) values (?, ?, ?) on conflict (key) do nothing")
      .bind(READY_KEYS[channel], templateVersion, now).run();
  }
}
