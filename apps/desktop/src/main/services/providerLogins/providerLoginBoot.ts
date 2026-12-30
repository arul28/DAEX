/**
 * The sign-in variables an ADE Cloud computer may carry in its instance env
 * (an older desktop sent the person's saved keys; the Worker's create route
 * now drops them, so only a computer made before that has them), and the one moment
 * the brain takes them out of its env (P5 step 2a, fix B1).
 *
 * Native OpenAI and Gemini keys leave the environment before the host
 * starts. The first signed-in sync takes the other legacy variables and
 * restores only provider keys that belong to a machine-wide login.
 *
 * Claude Code manages its own sign-in outside this list.
 * Nothing here logs a value.
 */

import { CLOUD_SIGN_INS } from "../../../shared/cloudSignIns";
import { cloudCodexGatewayKeys } from "../adeCloud/cloudSignInBoot";
import type { AppliedStateFile } from "./providerLoginApply";

/**
 * Take the saved key variables out of `env`. Returns what it
 * took, name to value, for apply's one adoption of the old Codex key file.
 * Log only the names.
 */
export function takeCloudSignInEnv(env: NodeJS.ProcessEnv = process.env, applied?: AppliedStateFile): Readonly<Record<string, string>> {
  const taken: Record<string, string> = {};
  for (const spec of CLOUD_SIGN_INS) {
    if (spec.id === "claude") continue;
    const value = env[spec.env];
    if (typeof value !== "string" || !value.trim()) continue;
    // Neither take the gateway's own key nor adopt a matching login file.
    if (spec.id === "codex" && cloudCodexGatewayKeys(env, applied).includes("OPENAI_API_KEY")) continue;
    taken[spec.env] = value.trim();
    delete env[spec.env];
  }
  return taken;
}
