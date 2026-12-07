import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runGit } from "../git/git";
import { inspectGitIndex } from "./gitIndexStatPatcher";

/**
 * Repository eligibility and fail-closed fallback detector for the hot-spare
 * lane pool.
 *
 * Every edge case uncovered by our macOS and Windows torture labs (submodules,
 * reftable, sha256, split/sparse index, repo-local clean/smudge filters,
 * `.gitattributes` `filter=` rules, executable `post-checkout` hooks) is
 * detected BEFORE warming or claiming a spare so DAEX transparently falls back
 * to stock `git worktree add`.
 *
 * Importantly, global `filter.lfs.*` config (from `git lfs install`) and benign
 * `.gitattributes` rules (`* text=auto`, `*.png binary`) do NOT false-positive.
 */

export type HotSpareIneligibleReason =
  | "disabled"
  | "not-git-repo"
  | "bare-repository"
  | "no-commits"
  | "submodules"
  | "reftable"
  | "sha256"
  | "split-or-sparse-index"
  | "repo-filter"
  | "gitattributes-filter"
  | "post-checkout-hook"
  | "unsupported-index";

export type HotSpareEligibilityResult =
  | {
      eligible: true;
      gitDir: string;
      commonGitDir: string;
    }
  | {
      eligible: false;
      reason: HotSpareIneligibleReason;
      detail: string;
    };

export function isHotSpareEnvDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.DAEX_HOT_SPARES?.trim().toLowerCase();
  return raw === "0" || raw === "false" || raw === "off" || raw === "no";
}

/**
 * Parse a `.gitattributes` / `.git/info/attributes` file for active `filter=<name>`
 * rules. Ignores comments, blank lines, unset filters (`-filter`, `!filter`),
 * and benign attributes like `* text=auto`, `eol=lf`, `binary`, `diff=...`.
 */
export function attributesContentHasActiveFilter(content: string): string | null {
  const lines = content.split(/\r?\n/);
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    // Skip the pattern token (quoted or whitespace-delimited).
    let rest: string;
    if (trimmed.startsWith('"')) {
      let i = 1;
      while (i < trimmed.length) {
        if (trimmed[i] === "\\") {
          i += 2;
          continue;
        }
        if (trimmed[i] === '"') {
          i += 1;
          break;
        }
        i += 1;
      }
      rest = trimmed.slice(i).trim();
    } else {
      const ws = trimmed.search(/\s/);
      if (ws === -1) continue;
      rest = trimmed.slice(ws).trim();
    }
    if (!rest) continue;

    const tokens = rest.split(/\s+/);
    for (const token of tokens) {
      if (/^filter=[^\s]+$/i.test(token)) {
        return token;
      }
    }
  }
  return null;
}

function parseLocalConfigEntries(stdout: string): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const entry of stdout.split("\0")) {
    if (!entry) continue;
    const eq = entry.indexOf("\n");
    const key = (eq === -1 ? entry : entry.slice(0, eq)).trim().toLowerCase();
    const val = eq === -1 ? "" : entry.slice(eq + 1);
    if (!key) continue;
    const list = map.get(key) ?? [];
    list.push(val);
    map.set(key, list);
  }
  return map;
}

function isTruthyGitBool(values: string[] | undefined): boolean {
  if (!values || values.length === 0) return false;
  const last = values[values.length - 1]!.trim().toLowerCase();
  return last === "true" || last === "yes" || last === "on" || last === "1";
}

function lastConfigValueRaw(values: string[] | undefined): string {
  if (!values || values.length === 0) return "";
  return values[values.length - 1]!.trim();
}

function lastConfigValue(values: string[] | undefined): string {
  return lastConfigValueRaw(values).toLowerCase();
}

function expandGitTildePath(rawPath: string): string {
  if (rawPath === "~") return os.homedir();
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return path.join(os.homedir(), rawPath.slice(2));
  }
  return rawPath;
}

function directoryIsNonEmpty(dirPath: string): boolean {
  try {
    return fs.readdirSync(dirPath).length > 0;
  } catch {
    return false;
  }
}

export async function checkHotSpareEligibility(
  projectRoot: string,
  options: { enabled?: boolean; env?: NodeJS.ProcessEnv } = {},
): Promise<HotSpareEligibilityResult> {
  if (options.enabled === false || isHotSpareEnvDisabled(options.env)) {
    return { eligible: false, reason: "disabled", detail: "Hot-spare pool is disabled by config or DAEX_HOT_SPARES." };
  }

  const probe = await runGit(
    ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir", "--is-bare-repository"],
    { cwd: projectRoot, timeoutMs: 8_000 },
  );
  if (probe.exitCode !== 0) {
    return { eligible: false, reason: "not-git-repo", detail: "Directory is not a git repository." };
  }
  const lines = probe.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length < 3) {
    return { eligible: false, reason: "not-git-repo", detail: "Could not resolve git directories." };
  }
  const gitDir = path.resolve(lines[0]!);
  const commonGitDir = path.resolve(lines[1]!);
  if (lines[2] === "true") {
    return { eligible: false, reason: "bare-repository", detail: "Bare repositories are not eligible." };
  }

  // Must have at least one commit.
  const headCheck = await runGit(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], {
    cwd: projectRoot,
    timeoutMs: 8_000,
  });
  if (headCheck.exitCode !== 0) {
    return { eligible: false, reason: "no-commits", detail: "Repository has no commits yet." };
  }

  // Submodule checks (working tree + admin dir).
  if (fs.existsSync(path.join(projectRoot, ".gitmodules"))) {
    return { eligible: false, reason: "submodules", detail: "Repository contains .gitmodules." };
  }
  if (directoryIsNonEmpty(path.join(commonGitDir, "modules"))) {
    return { eligible: false, reason: "submodules", detail: "Repository has initialized submodule metadata." };
  }

  // Reftable directory check.
  if (fs.existsSync(path.join(commonGitDir, "reftable"))) {
    return { eligible: false, reason: "reftable", detail: "Repository uses reftable ref storage." };
  }

  // Inspect repo-local config ONLY (ignores ~/.gitconfig and /etc/gitconfig so
  // global `git lfs install` `filter.lfs.*` entries never cause false positives).
  const localConfigRes = await runGit(["config", "--local", "--list", "-z"], {
    cwd: projectRoot,
    timeoutMs: 8_000,
  });
  if (localConfigRes.exitCode !== 0) {
    return {
      eligible: false,
      reason: "not-git-repo",
      detail: `Failed to read repo-local git config: ${localConfigRes.stderr.trim()}`,
    };
  }
  const localConfig = parseLocalConfigEntries(localConfigRes.stdout);

  if (lastConfigValue(localConfig.get("extensions.refstorage")) === "reftable") {
    return { eligible: false, reason: "reftable", detail: "extensions.refStorage=reftable." };
  }
  if (lastConfigValue(localConfig.get("extensions.objectformat")) === "sha256") {
    return { eligible: false, reason: "sha256", detail: "extensions.objectFormat=sha256." };
  }
  if (
    isTruthyGitBool(localConfig.get("core.splitindex")) ||
    isTruthyGitBool(localConfig.get("index.sparse")) ||
    isTruthyGitBool(localConfig.get("core.sparsecheckout")) ||
    fs.existsSync(path.join(gitDir, "info", "sparse-checkout")) ||
    fs.existsSync(path.join(commonGitDir, "info", "sparse-checkout"))
  ) {
    return { eligible: false, reason: "split-or-sparse-index", detail: "Split-index or sparse-checkout is enabled." };
  }

  for (const [key, values] of localConfig.entries()) {
    if (/^filter\.[^.]+\.(?:clean|smudge|process)$/.test(key)) {
      const val = lastConfigValue(values);
      if (val.length > 0) {
        return {
          eligible: false,
          reason: "repo-filter",
          detail: `Repo-local clean/smudge/process filter configured (${key}).`,
        };
      }
    }
  }

  // Check attributes files for active `filter=<name>` rules (root, info/attributes,
  // repo-local `core.attributesFile`, and any tracked nested `.gitattributes` files).
  const attrFilesToCheck = new Set<string>([
    path.join(projectRoot, ".gitattributes"),
    path.join(commonGitDir, "info", "attributes"),
  ]);
  const localAttrsFile = lastConfigValueRaw(localConfig.get("core.attributesfile"));
  if (localAttrsFile) {
    attrFilesToCheck.add(path.resolve(projectRoot, expandGitTildePath(localAttrsFile)));
  }
  const trackedAttrsRes = await runGit(["ls-files", "-z", "--", ".gitattributes", "**/.gitattributes"], {
    cwd: projectRoot,
    timeoutMs: 8_000,
  });
  if (trackedAttrsRes.exitCode === 0) {
    for (const rel of trackedAttrsRes.stdout.split("\0")) {
      if (rel) attrFilesToCheck.add(path.join(projectRoot, rel));
    }
  }
  for (const attrFile of attrFilesToCheck) {
    let content: string;
    try {
      content = fs.readFileSync(attrFile, "utf8");
    } catch {
      continue;
    }
    const filterAttr = attributesContentHasActiveFilter(content);
    if (filterAttr) {
      return {
        eligible: false,
        reason: "gitattributes-filter",
        detail: `Active filter attribute (${filterAttr}) found in ${attrFile}.`,
      };
    }
  }

  // Check for executable `post-checkout` hook (respects `core.hooksPath`).
  const hookRes = await runGit(["rev-parse", "--git-path", "hooks/post-checkout"], {
    cwd: projectRoot,
    timeoutMs: 5_000,
  });
  if (hookRes.exitCode !== 0) {
    return { eligible: false, reason: "post-checkout-hook", detail: "Could not resolve post-checkout hook path." };
  }
  const hookRelOrAbs = hookRes.stdout.trim();
  if (hookRelOrAbs) {
    const hookFullPath = path.resolve(projectRoot, hookRelOrAbs);
    try {
      const hookStat = fs.statSync(hookFullPath);
      if (hookStat.isFile()) {
        const isExecutable = process.platform === "win32" || (hookStat.mode & 0o111) !== 0;
        if (isExecutable) {
          return {
            eligible: false,
            reason: "post-checkout-hook",
            detail: `Executable post-checkout hook present at ${hookFullPath}.`,
          };
        }
      }
    } catch {
      // No post-checkout hook present.
    }
  }

  // Inspect binary `.git/index` to catch tracked gitlinks (mode 160000),
  // split-index (`link`), sparse-index (`sdir`), or unsupported formats in <5ms.
  const indexPath = path.join(gitDir, "index");
  if (fs.existsSync(indexPath)) {
    const indexCheck = inspectGitIndex(indexPath);
    if (!indexCheck.ok) {
      if (indexCheck.reason === "submodule-gitlink") {
        return { eligible: false, reason: "submodules", detail: indexCheck.detail };
      }
      if (
        indexCheck.reason === "split-index" ||
        indexCheck.reason === "sparse-index" ||
        indexCheck.reason === "sparse-or-intent-entry"
      ) {
        return { eligible: false, reason: "split-or-sparse-index", detail: indexCheck.detail };
      }
      return { eligible: false, reason: "unsupported-index", detail: indexCheck.detail };
    }
  }

  return { eligible: true, gitDir, commonGitDir };
}
