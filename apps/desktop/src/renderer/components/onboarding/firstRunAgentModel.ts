import { ACP_PROVIDER_METADATA } from "../../../shared/acpProviderMetadata";
import { PROVIDER_DISPLAY_NAME } from "../../../shared/providers";
import { cursorProviderAvailable } from "../../lib/platform";
import { GROK_BUILD_CLOUD_VISIBLE } from "../../../shared/grokBuildCloud";
import type { SettingsProviderId } from "../settings/providers/types";

/**
 * Every coding agent ADE runs, as the welcome card's row of marks shows them.
 * Same ids as Settings › Agents & Models (`SettingsProviderId`).
 */

export type FirstRunAgent = {
  id: SettingsProviderId;
  label: string;
  /** The `ProviderLogo` family for its mark. */
  logo: string;
};

// Keyed by id so a provider added to Settings and missing here fails to
// compile; the key order is the order the card shows them in.
const AGENTS: Record<SettingsProviderId, Omit<FirstRunAgent, "id">> = {
  claude: { label: "Claude Code", logo: "claude" },
  codex: { label: "Codex", logo: "codex" },
  cursor: { label: "Cursor", logo: "cursor" },
  copilot: { label: "GitHub Copilot", logo: "github-copilot" },
  opencode: { label: "OpenCode", logo: "opencode" },
  droid: { label: "Droid", logo: "droid" },
  antigravity: { label: ACP_PROVIDER_METADATA.antigravity.label, logo: "antigravity" },
  devin: { label: ACP_PROVIDER_METADATA.devin.label, logo: "devin" },
  grok: { label: ACP_PROVIDER_METADATA.grok.label, logo: "grok" },
  kimi: { label: ACP_PROVIDER_METADATA.kimi.label, logo: "kimi" },
  qwen: { label: ACP_PROVIDER_METADATA.qwen.label, logo: "qwen" },
  muse: { label: PROVIDER_DISPLAY_NAME.muse, logo: "muse" },
  pi: { label: "Pi", logo: "pi" },
};

const ALL_AGENTS: readonly FirstRunAgent[] = (Object.keys(AGENTS) as SettingsProviderId[])
  .map((id) => ({ id, ...AGENTS[id] }));

/** The agents this computer can run, in the order the card shows them. */
export function firstRunAgents(): readonly FirstRunAgent[] {
  // Cursor's SDK has no build for some platforms (Windows on ARM); Settings hides it there too.
  return GROK_BUILD_CLOUD_VISIBLE && cursorProviderAvailable() ? ALL_AGENTS : ALL_AGENTS.filter((agent) => agent.id !== "cursor");
}
