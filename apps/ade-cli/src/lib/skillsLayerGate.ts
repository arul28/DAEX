import fs from "node:fs";
import path from "node:path";
import { LAYER_STATE_FILENAME } from "../../../desktop/src/main/services/shared/layers/types";

/**
 * Commands that run a brain or read skills in this process. Every other
 * command asks a running brain, which verified the skills layer itself when it
 * started.
 */
const SKILLS_LAYER_COMMANDS: ReadonlySet<string> = new Set([
  "serve", "runtime", "brain", "skill", "skills", "setup", "doctor", "triage", "rpc", "mcp", "connect", "desktop",
  // Runs the project in this process, brain and all.
  "--headless", "--no-socket",
]);

/**
 * Whether the boot stub must verify the active skills layer, which hashes the
 * layer's whole file tree. Any mention of a listed command counts, wherever it
 * stands: a needless check is only slow, a missed one runs the older built-in
 * skills.
 */
export function needsSkillsLayer(
  argv: readonly string[],
  layersRootDir: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const named = argv.every((token) => token.startsWith("-"))
    || argv.some((token) => SKILLS_LAYER_COMMANDS.has(token.toLowerCase()))
    || Boolean(env.ADE_CLI_HEADLESS?.trim());
  if (!named) return false;
  const statePath = path.join(layersRootDir, "skills", LAYER_STATE_FILENAME);
  return fs.existsSync(statePath) || fs.existsSync(`${statePath}.lkg`);
}
