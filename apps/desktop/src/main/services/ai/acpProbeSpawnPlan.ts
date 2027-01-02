import type { AcpChatProvider } from "../../../shared/types/chat";
import type { AcpSpawnPlan } from "../chat/acpHost/acpHostTypes";

/** ACP probes only run ACP providers. Copilot SDK discovery creates no session. */
export async function prepareAcpProbeSpawnPlan(
  provider: AcpChatProvider,
  plan: AcpSpawnPlan,
): Promise<AcpSpawnPlan> {
  if (provider === "grok") {
    const { withGrokFallbackKey } = await import("./grokKeyFallback");
    return { ...plan, env: await withGrokFallbackKey(plan.env) };
  }
  return plan;
}
