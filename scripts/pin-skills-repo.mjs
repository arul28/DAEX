#!/usr/bin/env node
/**
 * Pin one external agent-skills repository in
 * `apps/desktop/src/main/services/skills/pinnedSkillRepos.json`.
 *
 * With `--latest-version`, resolves the HEAD commit SHA of the repository's
 * configured branch via the GitHub API, prints it to stdout, and changes no
 * file (used by `.github/workflows/agent-tool-pins.yml`).
 *
 * With a commit SHA (or no second argument, which resolves the latest commit),
 * verifies at that commit that:
 *   1. The configured license file (`licensePath`) exists in the repo tree.
 *   2. Every allowlisted skill directory under `skillsPath` contains `SKILL.md`.
 *   3. Reports any newly added upstream skill directories containing `SKILL.md`
 *      that are not yet in the allowlist.
 * Then writes the verified commit SHA into `pinnedSkillRepos.json`.
 *
 * Uses only Node built-ins. Set `GITHUB_TOKEN` in CI to avoid unauthenticated
 * GitHub API rate limits (60 req/hr per IP).
 *
 *   node scripts/pin-skills-repo.mjs <item> --latest-version
 *   node scripts/pin-skills-repo.mjs <item> [commit]
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const pinsPath = path.join(repoRoot, "apps", "desktop", "src", "main", "services", "skills", "pinnedSkillRepos.json");
const USER_AGENT = "DAEX skills repo pin";
const COMMIT_SHA_RE = /^[0-9a-f]{40}$/;

function fail(message) {
  process.stderr.write(`pin-skills-repo: ${message}\n`);
  process.exit(1);
}

function note(message) {
  process.stderr.write(`pin-skills-repo: ${message}\n`);
}

function githubHeaders() {
  const headers = {
    accept: "application/vnd.github+json",
    "user-agent": USER_AGENT,
  };
  const token = process.env.GITHUB_TOKEN?.trim() || process.env.GH_TOKEN?.trim();
  if (token) headers.authorization = `Bearer ${token}`;
  return headers;
}

async function fetchGithubJson(url) {
  const response = await fetch(url, { headers: githubHeaders(), redirect: "follow" });
  if (!response.ok) {
    fail(`GET ${url} answered HTTP ${response.status}.`);
  }
  try {
    return await response.json();
  } catch (error) {
    fail(`${url} did not return JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function latestBranchCommit(repo, branch) {
  const data = await fetchGithubJson(
    `https://api.github.com/repos/${repo}/commits/${encodeURIComponent(branch)}`,
  );
  const sha = typeof data?.sha === "string" ? data.sha.trim().toLowerCase() : "";
  if (!COMMIT_SHA_RE.test(sha)) {
    fail(`${repo}@${branch} returned invalid commit SHA "${sha}".`);
  }
  return sha;
}

const REGULAR_FILE_MODES = new Set(["100644", "100755"]);
const SYMLINK_MODE = "120000";

function isWithinTree(candidatePath, rootPath) {
  return candidatePath === rootPath || candidatePath.startsWith(`${rootPath}/`);
}

/**
 * Verifies a commit's tree via GitHub Git Trees API:
 * - `licensePath` exists as an ordinary regular-file blob (`100644` / `100755`, never symlink `120000`)
 * - every allowlisted skill has `<skillsPath>/<skill>/SKILL.md` as an ordinary regular file
 * - no symlink (`mode === "120000"`) exists at `licensePath`, along its parent prefixes, or anywhere inside an allowlisted skill tree
 * - returns sorted list of newly discovered upstream skills not in the allowlist
 */
export function verifySkillsRepoTree(entry, treeEntries) {
  const regularFiles = new Set();
  const symlinks = [];
  for (const item of treeEntries) {
    if (!item || typeof item.path !== "string") continue;
    const mode = typeof item.mode === "string" ? item.mode : "";
    if (mode === SYMLINK_MODE) {
      symlinks.push(item.path);
      continue;
    }
    if (item.type === "blob" && REGULAR_FILE_MODES.has(mode)) {
      regularFiles.add(item.path);
    }
  }
  const licensePath = entry.licensePath.replace(/^\/+/, "");
  const skillsRoot = entry.skillsPath.replace(/^\/+|\/+$/g, "");
  const skillsPrefix = `${skillsRoot}/`;
  const allowlisted = new Set(entry.skills);

  // Reject any symlink on the license path, along the skillsPath prefix, or anywhere inside an allowlisted skill tree.
  const disallowedSymlinks = symlinks.filter((linkPath) => {
    if (linkPath === licensePath || licensePath.startsWith(`${linkPath}/`)) return true;
    if (linkPath === skillsRoot || skillsRoot.startsWith(`${linkPath}/`)) return true;
    for (const skill of allowlisted) {
      if (isWithinTree(linkPath, `${skillsPrefix}${skill}`)) return true;
    }
    return false;
  });
  if (disallowedSymlinks.length > 0) {
    throw new Error(
      `Disallowed symlink(s) found in required skills/license paths at pinned commit: ${disallowedSymlinks.sort().join(", ")}.`,
    );
  }

  if (!regularFiles.has(licensePath)) {
    throw new Error(`Missing required regular license file "${licensePath}" at pinned commit.`);
  }
  const missing = [];
  for (const skill of entry.skills) {
    const skillDoc = `${skillsPrefix}${skill}/SKILL.md`;
    if (!regularFiles.has(skillDoc)) missing.push(skill);
  }
  if (missing.length > 0) {
    throw new Error(
      `Allowlisted skill(s) missing regular SKILL.md under "${entry.skillsPath}": ${missing.join(", ")}.`,
    );
  }
  const discovered = new Set();
  for (const blobPath of regularFiles) {
    if (!blobPath.startsWith(skillsPrefix) || !blobPath.endsWith("/SKILL.md")) continue;
    const rest = blobPath.slice(skillsPrefix.length, -"/SKILL.md".length);
    if (!rest || rest.includes("/")) continue;
    if (!allowlisted.has(rest)) discovered.add(rest);
  }
  return { newlyAdded: [...discovered].sort() };
}

async function fetchRepoTree(repo, commit) {
  const data = await fetchGithubJson(
    `https://api.github.com/repos/${repo}/git/trees/${encodeURIComponent(commit)}?recursive=1`,
  );
  if (!Array.isArray(data?.tree)) {
    fail(`${repo}@${commit} tree response contained no tree array.`);
  }
  if (data.truncated === true) {
    fail(`${repo}@${commit} git tree response was truncated by GitHub; cannot verify all allowlisted skills safely.`);
  }
  return data.tree;
}

async function main() {
  const pins = JSON.parse(fs.readFileSync(pinsPath, "utf8"));
  const validItems = Object.keys(pins);
  const positionals = process.argv.slice(2).filter((arg) => !arg.startsWith("--"));
  const [item, explicitCommit] = positionals;

  if (!item || !Object.hasOwn(pins, item)) {
    fail(`usage: node scripts/pin-skills-repo.mjs <${validItems.join("|")}> [commit | --latest-version]`);
  }

  const entry = pins[item];
  if (process.argv.includes("--latest-version")) {
    const latest = await latestBranchCommit(entry.repo, entry.branch);
    process.stdout.write(`${latest}\n`);
    return;
  }

  const commit = explicitCommit
    ? explicitCommit.trim().toLowerCase()
    : await latestBranchCommit(entry.repo, entry.branch);
  if (!COMMIT_SHA_RE.test(commit)) {
    fail(`invalid commit SHA "${commit}" (expected 40-char lowercase hex).`);
  }

  const tree = await fetchRepoTree(entry.repo, commit);
  let verified;
  try {
    verified = verifySkillsRepoTree(entry, tree);
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }

  if (verified.newlyAdded.length > 0) {
    note(`newly added upstream skills in ${entry.repo} (not yet allowlisted): ${verified.newlyAdded.join(", ")}`);
  }

  entry.commit = commit;
  fs.writeFileSync(pinsPath, `${JSON.stringify(pins, null, 2)}\n`, "utf8");
  process.stdout.write(`pinned ${item} ${commit} -> ${path.relative(repoRoot, pinsPath).split(path.sep).join("/")}\n`);
}

const isDirectRun = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isDirectRun) {
  await main();
}
