import { BRAND } from "../../../desktop/src/shared/brand";
import type { AdeRuntime } from "../bootstrap";

/**
 * The person's answer to a DAEX Cloud size request card, or how its change
 * ended (`cloud.tier_request_answer`), in a chat no project holds: a scout's
 * or a personal one. `runtime` is the one that runs the chat. Only for a caller
 * already known to be the person's own device: the answer counts as theirs.
 */
export async function answerCloudTierRequestIn(runtime: AdeRuntime, args: Record<string, unknown>): Promise<unknown> {
  const { getAdeActionDomainServices } = await import("../../../desktop/src/main/services/adeActions/registry");
  const cloud = getAdeActionDomainServices(runtime).cloud as Record<string, unknown> | null | undefined;
  if (typeof cloud?.tier_request_answer !== "function") throw new Error(`${BRAND.CLOUD_NAME} isn't available on this computer.`);
  return await cloud.tier_request_answer({ ...args, approval: { by: "person" } });
}
