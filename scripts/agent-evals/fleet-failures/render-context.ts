// Renders DAEX's live agent system prompt directly from this checkout's TypeScript source
// so edits to systemPrompt.ts / adeCliGuidance.ts immediately affect fleet-failure eval runs.
//
// Usage:
//   node apps/ade-cli/node_modules/tsx/dist/cli.mjs render-context.ts <outDir> <repoRoot> <shell> [variantDir]
import fs from "node:fs";
import path from "node:path";
import { buildCodingAgentSystemPrompt, type AdeRuntimeKind } from "../../../apps/desktop/src/main/services/ai/tools/systemPrompt";
import { buildLeadPrompt } from "../../../apps/desktop/src/main/services/chat/leadPrompt";
import { buildAdeSessionActivityGuidance } from "../../../apps/desktop/src/shared/adeCliGuidance";
import { setAdeCloudIphoneSkillVisible, setAdeCloudSkillVisible } from "../../../apps/desktop/src/shared/agentSkillRoots";

setAdeCloudSkillVisible(true);
setAdeCloudIphoneSkillVisible(true);

const [outDir, repoRoot, shellArg = "posix", variantDirArg = ""] = process.argv.slice(2);
if (!outDir || !repoRoot) {
  console.error("Usage: render-context.ts <outDir> <repoRoot> [posix|powershell] [variantDir]");
  process.exit(2);
}

const shell: "posix" | "powershell" = shellArg === "powershell" ? "powershell" : "posix";
const skillRoot = path.join(repoRoot, "apps/desktop/resources/agent-skills");
const placeholderRepo = path.join(outDir, "__EVAL_REPO__");
const placeholderCli = path.join(outDir, "__EVAL_CLI__");

const computerUseDirective = [
  "## Computer Use",
  "Before screen, app, simulator or browser work read **daex-computer-use**. Never close, quit or hide apps you didn't open. Never use `@oai/sky`.",
  "Only on request: user's screen, `mcp__computer_use`, `osascript`, `cliclick`, `screencapture`.",
].join("\n");

function applyVariantPatches(prompt: string, variantDir: string): string {
  if (!variantDir || !fs.existsSync(variantDir)) return prompt;
  let out = prompt;
  const patchFile = path.join(variantDir, "prompt-patch.json");
  if (fs.existsSync(patchFile)) {
    const patches = JSON.parse(fs.readFileSync(patchFile, "utf8"));
    for (const p of Array.isArray(patches) ? patches : patches.patches ?? []) {
      if (p.target && typeof p.replacement === "string") {
        out = out.split(p.target).join(p.replacement);
      }
    }
  }
  const appendFile = path.join(variantDir, "prompt-append.md");
  if (fs.existsSync(appendFile)) {
    const extra = fs.readFileSync(appendFile, "utf8").trim();
    if (extra) out = `${out}\n\n${extra}`;
  }
  return out;
}

const targets: Array<{ id: string; runtime: AdeRuntimeKind; nativeSkillListing: boolean }> = [
  { id: "claude", runtime: "claude-agent-sdk-query", nativeSkillListing: true },
  { id: "codex", runtime: "codex-app-server", nativeSkillListing: false },
];

// The host env decides whether the prompt says "you run on a DAEX Cloud computer", so it is set for that render only.
const hosts = [{ suffix: "", instanceId: "" }, { suffix: "-cloud", instanceId: "evalcloud1" }];

fs.mkdirSync(outDir, { recursive: true });
// A Lead's job rides its first turn's text, not the system prompt (`leadPrompt.ts`).
fs.writeFileSync(path.join(outDir, "lead.md"), buildLeadPrompt({ silentWakes: true }), "utf8");
for (const host of hosts) {
  delete process.env.DAEX_CLOUD_INSTANCE_ID;
  delete process.env.ADE_CLOUD_INSTANCE_ID;
  if (host.instanceId) process.env.ADE_CLOUD_INSTANCE_ID = host.instanceId;
  for (const target of targets) {
    const activity = buildAdeSessionActivityGuidance({
      sessionId: "eval-session-0001",
      cliPath: placeholderCli,
      shell,
    });
    const base = buildCodingAgentSystemPrompt({
      cwd: placeholderRepo,
      mode: "coding",
      permissionMode: "full-auto",
      interactive: true,
      runtime: target.runtime,
      adeSkillRoots: [skillRoot],
      sessionActivityGuidance: activity,
      nativeSkillListing: target.nativeSkillListing,
      computerUseDirectiveIncluded: true,
      codeHostKind: "github",
    });
    const full = applyVariantPatches(`${base}\n\n${computerUseDirective}\n`, variantDirArg);
    fs.writeFileSync(path.join(outDir, `prompt-${target.id}${host.suffix}-${shell}.md`), full, "utf8");
  }
}
