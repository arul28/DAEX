// Decides which ci.yml jobs a pull request needs, and which test files the
// desktop and ade-cli jobs run, from the files the pull request changes.
//
//   node scripts/ci/ci-scope.mjs            (ci.yml's scope job; writes GITHUB_OUTPUT)
//   node scripts/ci/ci-scope.mjs --files -  (prints the plan for the paths on stdin)
//
// How: it reads the imports of every tracked source file, then walks them
// backwards from the changed files. A test runs when it can reach a changed
// file; a job runs when a file it checks can. A repo file or folder that a test
// or a script names in a string counts like an import, and so does a file that
// a package.json script runs.
//
// The map can miss a link that only exists at run time. So a push to main
// always runs everything, as does any change to what all the checks stand on
// (EVERYTHING below), an unknown top-level path, and a diff that cannot be read.
//
// Outputs:
//   skip                 JSON list of the job ids this run skips. ci-pass
//                        accepts a skipped job only when it is in this list.
//   <pkg>_shards         JSON list of shard numbers (pkg: desktop, ade_cli)
//   <pkg>_shard_count    how many shards there are
//   <pkg>_tests          the test files to run, one per line; empty means all

import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readDurations, weightsFor } from "./test-shards.mjs";

const posix = path.posix;
const CODE = /\.[cm]?[jt]sx?$/;
const TEST = /\.(test|spec)\.[cm]?[jt]sx?$/;

/** Changes to these can affect any check. */
const EVERYTHING = [
  /^\.github\/(actions\/|workflows\/(ci|runtime-binaries|windows-foundation)\.yml$)/,
  /^scripts\/ci\//,
  /(^|\/)(package(-lock)?\.json|npm-shrinkwrap\.json|pnpm-[^/]+\.yaml|\.npmrc|\.nvmrc)$/,
  /(^|\/)tsconfig[^/]*\.json$/,
  /^\.git(attributes|modules)$/,
];

/** The top-level paths this script understands; another one runs everything. */
const KNOWN = /^(apps|packages|scripts|docs|changelog|infra|\.github|\.agents|\.claude|\.daex|\.ade)\/|^[^/]+\.mdx?$/;
// The public docs live at the repository root. Keep unknown code, even in
// one of these directories, on the full plan.
const DOC_PAGE = /^(agents|automate|basics|build|cloud|devices|guides|help|sdk|settings|start|tools)\/.+\.mdx$/;
const DOC_ASSET = /^(?:(?:assets|logo|media)\/.+\.(?:gif|jpg|md|png|svg|webp)|docs(?:-areas)?\.json|favicon\.png|droid\.svg|style\.css|\.mintignore)$/;

const under = (...dirs) => (file) => dirs.some((dir) => file.startsWith(dir));
const shipped = (...dirs) => (file) => under(...dirs)(file) && !TEST.test(file);

// A server-only PR needs the web build when an import reaches it from the
// renderer, shared code or build tools. Other inputs (including deletions)
// keep the broad desktop rule below.
const SERVER_OR_DOC = /^(?:apps\/(?:desktop\/src\/(?:main|preload)|ade-cli\/src)\/.+\.tsx?|docs\/.+\.mdx?)$/;
const WEB_CLIENT = shipped(
  "apps/desktop/src/renderer/", "apps/desktop/src/shared/",
  "apps/desktop/vite.", "apps/desktop/tailwind.", "apps/desktop/postcss.",
  "apps/desktop/scripts/sceneThreeBundle.mjs", "apps/desktop/scripts/check-webclient-entry.mjs",
);

/**
 * The files each skippable job checks. secret-scan, docs and
 * windows-foundation are not here: scope never skips them. `types` follows
 * type-only imports too, for the jobs that run the type checker. `typed` jobs
 * do nothing else, so only a change to code or JSON can affect them.
 */
export const JOBS = {
  // Only fills caches; every job installs by itself on a miss.
  install: { checks: () => false },
  typecheck: { types: true, typed: true, checks: under("apps/desktop/") },
  // Also runs the node --test suites of the repo's own scripts.
  "typecheck-cli": { types: true, checks: under("apps/ade-cli/", "apps/desktop/scripts/", "scripts/", "infra/", ".github/") },
  "lint-desktop": { types: true, checks: under("apps/desktop/", "packages/sdk/", "scripts/generate-sdk-reference.mjs") },
  services: {
    types: true,
    checks: under("apps/account-directory/", "apps/password-key-service/", "apps/push-relay/", "apps/tunnel-relay/", "apps/webhook-relay/", "apps/worker-common/"),
  },
  packages: { types: true, checks: under("packages/", "apps/web/", "scripts/posthog/", "scripts/check-package-licenses.mjs") },
  build: { checks: shipped("apps/desktop/", "apps/ade-cli/", "scripts/check-brain-start.mjs") },
  "build-webclient": { checks: shipped("apps/desktop/") },
  // The label asks for every target, whatever the pull request changes.
  "build-runtime-binaries": {
    label: "runtime-binaries",
    checks: shipped("apps/ade-cli/", "apps/desktop/scripts/", "apps/desktop/vendor/", "apps/desktop/resources/native/", "scripts/build/",
      "scripts/release-tools/officialNodeBinary.mjs", "scripts/release-tools/lockedPackage.mjs"),
  },
  // Platform selection uses the diff directly. Skip both jobs for unrelated changes.
  "linux-desktop-driver": { direct: true, checks: under("apps/desktop/native/", "apps/desktop/scripts/") },
  "native-helpers": { direct: true, checks: under("apps/desktop/native/", "apps/desktop/scripts/") },
};

export const SUITES = {
  "test-desktop": { out: "desktop", dir: "apps/desktop", shards: 6, include: /^apps\/desktop\/src\/.*\.test\.tsx?$/ },
  "test-ade-cli": { out: "ade_cli", dir: "apps/ade-cli", shards: 2, include: /^apps\/ade-cli\/src\/.*\.test\.tsx?$/ },
};
const PER_FILE_MS = 300;

const TYPE_ONLY = /\b(?:import|export)\s+type\s+(?:\w+|\*(?:\s+as\s+\w+)?|\{[^}"';]*\})\s+from\s*(["'])[^"'\n]+\1/g;
const COMMENT_LINE = /^\s*(?:\/\/|\*|\/\*).*$/gm;
/** Code that runs in CI and opens repo files by path. App code names paths of a user's computer. */
const READS_REPO = (file) => TEST.test(file) || !/^(apps|packages)\/[^/]+\/src\//.test(file);
const STRING = /(["'`])((?:(?!\1)[^\\\n\s$])+)\1/g;

/**
 * @param {string[]} files every tracked path, plus the changed ones
 * @param {(file: string) => string} read
 */
export function buildGraph(files, read) {
  const known = new Set(files);
  const byName = new Map();
  for (const file of files) {
    const name = posix.basename(file);
    if (!byName.has(name)) byName.set(name, []);
    byName.get(name).push(file);
  }
  const resolveFile = (base) => {
    const stem = base.replace(/\.[cm]?jsx?$/, "");
    for (const end of ["", ".ts", ".tsx", ".d.ts", ".mts", ".mjs", ".cjs", ".js", ".json", "/index.ts", "/index.tsx", "/index.js"]) {
      if (known.has(base + end)) return base + end;
    }
    for (const end of [".ts", ".tsx", ".mts", ".d.ts", ".d.mts", ".d.cts"]) if (known.has(stem + end)) return stem + end;
    return null;
  };
  const packageDir = (file) => (/^(apps|packages)\//.test(file) ? file.split("/").slice(0, 2).join("/") : "");

  const users = new Map(); // file -> the files that use it at run time
  const typeUsers = new Map(); // the same, plus type-only imports
  const folders = []; // [folder a file names in a string, that file]
  const add = (map, target, user) => {
    if (target === user) return;
    if (!map.has(target)) map.set(target, new Set());
    map.get(target).add(user);
  };
  /** The tracked files a string in `file` can name. */
  const targets = (file, text) => {
    const clean = text.split(/[?#]/)[0];
    // "." and ".." are pieces of a longer path, not the folder they name.
    if (!/\w/.test(clean) || clean.length > 300) return [];
    const dir = posix.dirname(file);
    if (clean.startsWith(".")) {
      const base = posix.join(dir, clean);
      const hit = resolveFile(base);
      if (hit) return [hit];
      if (TEST.test(file)) folders.push([`${base.replace(/\/$/, "")}/`, file]);
    } else {
      if (!READS_REPO(file)) return [];
      if (TEST.test(file)) {
        folders.push([`${dir}/${clean}/`, file]);
        if (clean.split("/").length >= 3) folders.push([`${clean.replace(/\/$/, "")}/`, file]);
      }
      for (const base of [clean, posix.join(packageDir(file), clean)]) if (known.has(base)) return [base];
    }
    if (!READS_REPO(file) || !/\.\w+$/.test(clean)) return [];
    // A path built from pieces: match its last piece. A name many files share
    // (README.md, index.ts) says too little without its folder.
    const tail = clean.replace(/^(\.{1,2}\/)+/, "");
    const same = byName.get(posix.basename(tail)) ?? [];
    if (tail.includes("/")) return same.filter((hit) => hit.endsWith(`/${tail}`));
    return same.length <= 3 ? same : [];
  };

  for (const file of files) {
    if (posix.basename(file) === "package.json") {
      for (const command of Object.values(JSON.parse(read(file) || "{}").scripts ?? {})) {
        for (const word of command.split(/[\s"'=;&|()]+/)) {
          const target = posix.join(posix.dirname(file), word);
          if (!known.has(target)) continue;
          add(users, target, file);
          add(typeUsers, target, file);
        }
      }
    }
    if (!CODE.test(file)) continue;
    const source = read(file);
    const runtime = source.replace(COMMENT_LINE, "").replace(TYPE_ONLY, "");
    for (const [, , text] of runtime.matchAll(STRING)) {
      for (const target of targets(file, text)) {
        add(users, target, file);
        add(typeUsers, target, file);
      }
    }
    for (const [statement] of source.matchAll(TYPE_ONLY)) {
      const target = resolveFile(posix.join(posix.dirname(file), statement.match(/(["'])([^"']+)\1$/)[2]));
      if (target) add(typeUsers, target, file);
    }
    // Every test also stands on its package's Vitest setup and config.
    for (const { dir, include } of Object.values(SUITES)) {
      if (!include.test(file)) continue;
      for (const base of ["src/test/setup.ts", "vitest.config.ts", "vitest.workspace.ts"]) {
        if (known.has(`${dir}/${base}`)) add(users, `${dir}/${base}`, file);
      }
    }
  }

  return {
    /** The changed files and everything that uses them, near or far. */
    reach(changed, { types = false } = {}) {
      const map = types ? typeUsers : users;
      const seen = new Set(changed);
      for (const [folder, file] of folders) if (changed.some((change) => change.startsWith(folder))) seen.add(file);
      const queue = [...seen];
      while (queue.length > 0) {
        for (const user of map.get(queue.pop()) ?? []) {
          if (seen.has(user)) continue;
          seen.add(user);
          queue.push(user);
        }
      }
      return seen;
    },
  };
}

/** Why this change runs every check, or null. */
export function everythingReason(changed) {
  if (changed.length === 0) return "the diff is empty";
  for (const file of changed) {
    if (EVERYTHING.some((rule) => rule.test(file))) return `${file} affects every check`;
    if (!KNOWN.test(file) && !DOC_PAGE.test(file) && !DOC_ASSET.test(file)) return `${file} is in no known part of the repo`;
  }
  return null;
}

export function fullPlan({ warmCaches = true } = {}) {
  const suites = {};
  for (const [job, suite] of Object.entries(SUITES)) suites[job] = { shards: suite.shards, tests: [] };
  return { skip: warmCaches ? [] : ["install"], suites };
}

/**
 * @param {string[]} changed
 * @param {{ files: string[], read: (file: string) => string, durationsOf: (dir: string) => Map<string, number> }} repo
 * @param {string[]} labels the pull request's labels
 */
export function plan(changed, { files, read, durationsOf }, labels = []) {
  const all = [...new Set([...files, ...changed])];
  const present = new Set(files);
  const graph = buildGraph(all, (file) => (present.has(file) ? read(file) : ""));
  const reached = { run: graph.reach(changed), types: graph.reach(changed, { types: true }) };

  const needed = (job) => {
    const { checks, types, typed, direct, label } = JOBS[job];
    if (labels.includes(label)) return true;
    if (job === "build-webclient" && changed.every((file) => present.has(file) && SERVER_OR_DOC.test(file))) {
      return [...reached.run].some(WEB_CLIENT);
    }
    if (typed && !changed.some((file) => CODE.test(file) || file.endsWith(".json"))) return false;
    return [...(direct ? changed : types ? reached.types : reached.run)].some(checks);
  };
  const skip = Object.keys(JOBS).filter((job) => !needed(job));

  const suites = {};
  for (const [job, { dir, include, shards }] of Object.entries(SUITES)) {
    const local = (file) => file.slice(dir.length + 1);
    const every = files.filter((file) => include.test(file)).map(local);
    const tests = every.filter((file) => reached.run.has(`${dir}/${file}`)).sort();
    if (tests.length === 0) {
      skip.push(job);
      suites[job] = { shards: 1, tests };
      continue;
    }
    const weightOf = weightsFor(every, durationsOf(dir), PER_FILE_MS);
    const sum = (list) => list.reduce((total, file) => total + weightOf(file), 0);
    const count = Math.min(tests.length, Math.max(1, Math.ceil((sum(tests) / sum(every)) * shards)));
    suites[job] = { shards: count, tests };
  }
  return { skip, suites };
}

function repoAt(root) {
  const files = execFileSync("git", ["-c", "core.quotePath=false", "ls-files"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 })
    .split("\n")
    .filter((file) => file && fs.existsSync(path.join(root, file)));
  return {
    files,
    read: (file) => fs.readFileSync(path.join(root, file), "utf8"),
    durationsOf: (dir) => readDurations(path.join(root, dir, "vitest.durations.json")),
  };
}

function main() {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  let changed = null;
  let reason = null;
  if (process.argv[2] === "--files") {
    changed = fs.readFileSync(0, "utf8").split(/\r?\n/).filter(Boolean);
  } else if (process.env.GITHUB_EVENT_NAME === "push") {
    reason = "a push to main runs every check";
  } else {
    const diff = spawnSync("bash", [path.join(root, "scripts/ci/changed-files.sh")], { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 });
    if (diff.status === 0) changed = diff.stdout.split("\n").filter(Boolean);
    else reason = "there is no diff to read";
  }
  reason ??= everythingReason(changed);
  // Even a lockfile change or unreadable diff only needs to *consume* caches.
  // Main alone warms them. All validating jobs install on a miss.
  const result = reason
    ? fullPlan({ warmCaches: process.env.GITHUB_EVENT_NAME === "push" && process.env.GITHUB_REF === "refs/heads/main" })
    : plan(changed, repoAt(root), JSON.parse(process.env.LABELS || "[]"));

  console.log(reason ? `Running every check: ${reason}.` : `${changed.length} changed files.`);
  console.log(`Skipped jobs: ${result.skip.join(", ") || "none"}`);
  const out = [`skip=${JSON.stringify(result.skip)}`];
  for (const [job, { shards, tests }] of Object.entries(result.suites)) {
    if (!result.skip.includes(job)) console.log(`${job}: ${tests.length || "all"} test files in ${shards} shard(s)`);
    const name = SUITES[job].out;
    out.push(`${name}_shards=${JSON.stringify(Array.from({ length: shards }, (_, i) => i + 1))}`, `${name}_shard_count=${shards}`);
    out.push(`${name}_tests<<CI_SCOPE_END`, ...tests, "CI_SCOPE_END");
  }
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `${out.join("\n")}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
