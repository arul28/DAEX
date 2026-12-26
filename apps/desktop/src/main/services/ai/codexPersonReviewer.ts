import path from "node:path";

import { CODEX_CLI_USER_REVIEW_ARGS } from "../../../shared/codexApprovalPolicy";
import { codexConfigHome } from "../shared/providerConfigHomes";
import { readTopLevelTomlString } from "../shared/tomlLineScan";

/**
 * The flags that keep the person as the approver of a Codex CLI DAEX starts
 * outside Auto: with no reviewer named, Codex 0.180 hands `on-request` in the
 * workspace sandbox to OpenAI's AI reviewer. None when the config.toml this
 * launch reads names another reviewer: that is the person's choice, as in a
 * chat (`codexReviewerUnlessConfigured`). A config that names the person still
 * gets the flags, because a resumed Auto conversation keeps its own reviewer
 * over the config. A config that can't be read names none.
 *
 * A project's `.codex/config.toml` is not read: DAEX trusts every lane for a
 * terminal, so a cloned repository could hand the approvals to the AI.
 *
 * Only the top-level key counts: Codex refuses to start on a config.toml that
 * selects a profile (`profile = "…"`), and DAEX never passes `--profile`.
 */
export function codexPersonReviewerArgs(env: NodeJS.ProcessEnv): readonly string[] {
  const configured = readTopLevelTomlString(path.join(codexConfigHome({ env }), "config.toml"), "approvals_reviewer");
  return configured?.trim() && configured.trim() !== "user" ? [] : CODEX_CLI_USER_REVIEW_ARGS;
}
