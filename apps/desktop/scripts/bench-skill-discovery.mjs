// Offline discovery proxy. Run with node scripts/bench-skill-discovery.mjs [git-ref].
// Scores only the skill names and descriptions. This cannot measure Claude's actual
// first tool choice or provider token counts. Use the same queries for both refs.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { BUNDLED_AGENT_SKILLS } from "./bundled-agent-skills.mjs";

const queries = {
  "daex-android": ["Boot the Android emulator and capture logcat", "Install my APK", "Run Compose previews on foldables"],
  "daex-app-control": ["Drive my local Electron app", "Attach to the renderer and read logs", "Answer terminal prompts in my desktop app"],
  "daex-apple": ["Boot the iOS simulator", "Stream my SwiftUI view", "Plan a free Mac simulator route"],
  "daex-asc": ["Submit to App Store Connect", "Check TestFlight feedback", "Review signing certificates and profiles"],
  "daex-browser": ["Open localhost in a browser", "Inspect the DOM and fill forms", "Log in with the shared signed-in profile"],
  "daex-cli-control-plane": ["Ask my scouts", "Make permanent helpers", "Organize Workstream Groups", "Read another agent's transcript", "Set Work-row status", "Schedule wake-ups", "Check runtime socket status"],
  "daex-cloud": ["Resize cloud disk", "Check cloud credits and plan limits", "Clear caches on cloud computers", "Retry a cloud lane", "Recommend a hosted database"],
  "daex-computer-use": ["Drive a screen using computer use", "Prove a UI change works", "Click and type on the lane desktop"],
  "daex-deeplinks": ["Share DAEX deeplinks", "Open a link to a CLI session"],
  "daex-expo": ["Preview Expo Go with Fast Refresh", "Run React Native with custom native code"],
  "daex-harnesses": ["Launch with a saved Custom provider", "Choose harness model and provider account", "Run subagent via stored API key"],
  "daex-lanes-git": ["Sync lane worktrees", "Commit and push lanes"],
  "daex-linear": ["Mark a Linear issue duplicate", "Assign and label a Linear issue", "Read issue comments and pictures"],
  "daex-mcp-client": ["Use DAEX MCP server from ChatGPT", "Pick a machine and project from a hosted agent"],
  "daex-pr-workflows": ["Open a PR", "Write the PR description", "Fix CI checks on stacked PRs", "Resolve rebase conflicts"],
  "daex-proof-artifacts": ["Show an image in your answer", "Post demo video in the proof drawer", "Capture test evidence"],
  "daex-scene": ["Render a chart", "Show a comparison timeline", "Offer a small form"],
  "daex-search": ["Search chats across projects", "Search commits and branches", "Search terminals for Linear issues"],
  "daex-webhooks": ["Create a webhook callback URL", "Tell a scout about a Stripe payment", "Run an agent when an email arrives", "Inspect delivery logs and cooldown"],
};

const stopWords = new Set("a an the on my in and for use to of with your from is daex".split(" "));
function features(text) {
  const words = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  const terms = new Set(words.filter(word => !stopWords.has(word)));
  for (let i = 1; i < words.length; i++) terms.add(words[i - 1] + " " + words[i]);
  return terms;
}

const ref = process.argv[2];
const cwd = fileURLToPath(new URL("../", import.meta.url));
const skills = BUNDLED_AGENT_SKILLS.map(name => {
  const file = `resources/agent-skills/${name}/SKILL.md`;
  const source = ref
    ? execFileSync("git", ["show", "--end-of-options", `${ref}:./${file}`], { cwd, encoding: "utf8" })
    : readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
  const { description } = parse(source.split(/^---\s*$/m)[1]);
  if (!description || !queries[name]) throw new Error(`Missing description or queries for ${name}`);
  return { name, chars: description.length, terms: features(name + " " + description) };
});

// Reward distinctive words and adjacent pairs. Count a tie as a miss.
let matched = 0;
let total = 0;
for (const { name } of skills) {
  for (const query of queries[name]) {
    const scores = new Map(skills.map(skill => [skill.name, 0]));
    for (const term of features(query)) {
      const hits = skills.filter(skill => skill.terms.has(term));
      for (const hit of hits) {
        scores.set(hit.name, scores.get(hit.name) + Math.log((skills.length + 1) / hits.length));
      }
    }
    const best = Math.max(...scores.values());
    const winners = skills.filter(skill => best - scores.get(skill.name) < 1e-9);
    total++;
    if (winners.length === 1 && winners[0].name === name) matched++;
    else console.log(`${query} expected ${name}, got ${winners.map(skill => skill.name).join(", ")}`);
  }
}
console.table(skills.map(({ name, chars }) => ({ name, chars })));
console.log(`${skills.reduce((sum, skill) => sum + skill.chars, 0)} description characters, ${matched}/${total} unique top matches`);
