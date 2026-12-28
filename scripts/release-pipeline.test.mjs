// The release pipeline's own gates: what lets a tag build, which cached
// binaries a release may sign, which Mach-O files an x64 app may carry, and
// which Apple failures are worth a retry, and a beta's release notes. `gh` is stubbed at the process
// boundary; everything else runs for real.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { isAppleNetworkError, retryTransient } from "../apps/desktop/scripts/release-retry.mjs";
import { BETA_KEEP, BETA_MIN_AGE_MS, betaRollupNotes, prunePlan, releaseNotes } from "./beta/beta-lib.mjs";
import { resolvePinnedTags } from "./beta/prune.mjs";
import { buildBetaChangelogMdx, computeGitBetaRollupNotes } from "./beta/write-beta-changelog.mjs";
import { BetaGateUnavailableError, evaluateBetaGate, parseNextCursor } from "./release-tools/beta-gate.mjs";
import {
  evaluateIosMinimum,
  fetchHighestValidIosBuildFromAsc,
  highestIosBuildFromGitTags,
  highestLiveAppStoreIosBuildFromPages,
  highestValidIosBuildFromAscPages,
  parseMobileMinimum,
} from "./release-tools/check-ios-minimum.mjs";
import { reasonToKeepAll, slimDevNodeModules } from "./slim-dev-node-modules.mjs";
import { buildReleaseManifest } from "./release-tools/release-manifest.mjs";
import { assertMachOArchitectures } from "../apps/desktop/scripts/validate-macho-arch.mjs";
import {
  prepareDarwinX64MachOForPostject,
  verifyDarwinX64MachONoRelocation,
} from "../apps/ade-cli/scripts/darwin-x64-macho-sea.mjs";
import { runStaticBinaryStaging } from "../apps/ade-cli/scripts/build-static.mjs";
import runtimeResourceTargets from "../apps/desktop/scripts/runtime-resource-targets.cjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// A `gh` on PATH that answers from files: `ci/<sha>` holds the ci-pass check
// run for a commit, `docs/<sha>` the conclusion of ci.yml's docs job (absent =
// no such check run), `attest/<basename>` the `gh attestation verify --format
// json` output for a file (absent = verification fails).
function stubGh(dir) {
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(
    path.join(bin, "gh"),
    `#!/usr/bin/env bash
data="${dir}"
if [ "$1" = api ]; then
  sha="$(printf '%s' "$2" | sed -E 's#.*/commits/([^/]+)/check-runs#\\1#')"
  case "$*" in
    *'"docs"'*) [ -f "$data/docs/$sha" ] && cat "$data/docs/$sha" ;;
    *) [ -f "$data/ci/$sha" ] && cat "$data/ci/$sha" ;;
  esac
  exit 0
fi
if [ "$1" = attestation ]; then
  name="$(basename "$3")"
  [ -f "$data/attest/$name" ] || { echo "HTTP 404: Not Found" >&2; exit 1; }
  cat "$data/attest/$name"
  exit 0
fi
exit 2
`,
    { mode: 0o755 },
  );
  return { PATH: `${bin}${path.delimiter}${process.env.PATH}`, GH_TOKEN: "test", GH_REPO: "arul28/ADE", GITHUB_REPOSITORY: "arul28/ADE" };
}

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function commit(cwd, file, message) {
  fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
  fs.appendFileSync(path.join(cwd, file), `${message}\n`);
  git(cwd, "add", "-A");
  git(cwd, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", message);
  return git(cwd, "rev-parse", "HEAD");
}

const CI = {
  green: { status: "completed", conclusion: "success", html_url: "u" },
  failed: { status: "completed", conclusion: "failure", html_url: "u" },
  cancelled: { status: "completed", conclusion: "cancelled", html_url: "u" },
  running: { status: "in_progress", conclusion: null, html_url: "u" },
};

test("a tag builds only on green CI, borrowed across release-notes-only commits at most five deep", () => {
  const cases = [
    // [label, commits above a green code commit as [file, ci-state|null, docs job conclusion?], expected pass]
    ["own green ci-pass", [["src/app.ts", "green"]], true],
    ["notes commit still running, parent green", [["CHANGELOG.md", "running"]], true],
    ["notes commit whose CI was cancelled walks on", [["changelog/v1.mdx", "cancelled", "cancelled"], ["docs.json", null]], true],
    ["notes commit whose docs job failed", [["CHANGELOG.md", "failed", "failure"]], false],
    ["cancelled notes commit whose docs job failed", [["CHANGELOG.md", "cancelled", "failure"]], false],
    ["notes commit whose docs job was skipped", [["CHANGELOG.md", "failed", "skipped"]], false],
    ["notes commit with no docs check run", [["CHANGELOG.md", "failed"]], false],
    ["notes commit whose CI failed elsewhere walks on", [["CHANGELOG.md", "failed", "success"]], true],
    ["code commit whose CI failed", [["src/app.ts", "failed", "success"]], false],
    ["code commit still running", [["src/app.ts", "running"]], false],
    ["code commit with no CI at all", [["src/app.ts", null]], false],
    ["notes commit above an unfinished code commit", [["src/app.ts", "running"], ["CHANGELOG.md", null]], false],
    ["five notes-only commits above green", Array.from({ length: 5 }, (_, i) => [`changelog/v${i}.mdx`, null]), true],
    ["six notes-only commits above green", Array.from({ length: 6 }, (_, i) => [`changelog/v${i}.mdx`, null]), false],
  ];
  for (const [label, commits, expected] of cases) {
    const dir = tempDir("ade-ci-gate-");
    const repo = path.join(dir, "repo");
    fs.mkdirSync(repo);
    git(repo, "init", "-q");
    fs.mkdirSync(path.join(dir, "ci"));
    fs.mkdirSync(path.join(dir, "docs"));
    const base = commit(repo, "src/app.ts", "base");
    fs.writeFileSync(path.join(dir, "ci", base), JSON.stringify(CI.green));
    let head = base;
    for (const [file, state, docs] of commits) {
      head = commit(repo, file, `${label} ${file}`);
      if (state) fs.writeFileSync(path.join(dir, "ci", head), JSON.stringify(CI[state]));
      if (docs) fs.writeFileSync(path.join(dir, "docs", head), docs);
    }
    const result = spawnSync("bash", [path.join(repoRoot, "scripts/require-release-ci-pass.sh"), head], {
      cwd: repo,
      env: { ...process.env, ...stubGh(dir) },
      encoding: "utf8",
    });
    assert.equal(result.status === 0, expected, `${label}: ${result.stdout}${result.stderr}`);
    if (!expected) assert.match(result.stdout + result.stderr, /::error::/, `${label} names its reason`);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a cached native build is kept only with a matching attestation from the warm workflow", () => {
  const attestationFor = (name) => JSON.stringify([{ verificationResult: { statement: { subject: [{ name }] } } }]);
  const cases = [
    // [label, files, attestations by basename, expect all kept + flag]
    ["every file attested under its own name", ["ade-media", "ade-sim-helper"], { "ade-media": "ade-media", "ade-sim-helper": "ade-sim-helper" }, true],
    ["no attestation", ["ade-media"], {}, false],
    ["attestation for a different file", ["ade-sim-helper"], { "ade-sim-helper": "ade-media" }, false],
    ["one of several unattested", ["ade-media", "ade-sim-helper"], { "ade-media": "ade-media" }, false],
  ];
  for (const [label, files, attestations, keep] of cases) {
    const dir = tempDir("ade-cache-verify-");
    fs.mkdirSync(path.join(dir, "attest"));
    for (const [file, subject] of Object.entries(attestations)) {
      fs.writeFileSync(path.join(dir, "attest", file), attestationFor(subject));
    }
    const paths = files.map((file) => {
      const target = path.join(dir, file);
      fs.writeFileSync(target, "binary");
      return target;
    });
    const envFile = path.join(dir, "github-env");
    fs.writeFileSync(envFile, "");
    const result = spawnSync("bash", [path.join(repoRoot, "scripts/verify-cached-release-builds.sh"), "CACHED", ...paths], {
      env: { ...process.env, ...stubGh(dir), GITHUB_ENV: envFile },
      encoding: "utf8",
    });
    assert.equal(result.status, 0, `${label}: a failed check must fall back, not fail the job`);
    assert.deepEqual(paths.map((p) => fs.existsSync(p)), paths.map(() => keep), `${label}: kept files`);
    assert.equal(fs.readFileSync(envFile, "utf8").includes("CACHED=1"), keep, `${label}: cache flag`);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function machO(cpus) {
  if (cpus.length === 1) {
    const header = Buffer.alloc(8);
    header.writeUInt32BE(0xcffaedfe, 0);
    header.writeUInt32LE(cpus[0], 4);
    return header;
  }
  const header = Buffer.alloc(8 + cpus.length * 20);
  header.writeUInt32BE(0xcafebabe, 0);
  header.writeUInt32BE(cpus.length, 4);
  cpus.forEach((cpu, index) => header.writeUInt32BE(cpu, 8 + index * 20));
  return header;
}

test("a per-arch app may carry another arch's Mach-O only when it is named and twinned", async () => {
  const X64 = 0x01000007;
  const ARM64 = 0x0100000c;
  const cases = [
    // [label, files as [relative path, cpus], expected arch, expected error file or null]
    ["thin x64 and a fat universal helper", [["Contents/MacOS/ADE", [X64]], ["Contents/Resources/native/helper", [X64, ARM64]]], "x64", null],
    ["an unnamed arm64-only addon in an x64 app", [["Contents/MacOS/ADE", [X64]], ["Contents/Resources/ssh2/build/Release/sshcrypto.node", [ARM64]]], "x64", "sshcrypto.node has no x64 code"],
    ["a named arm64 prebuild beside its x64 twin", [["prebuilds/darwin-arm64/pty.node", [ARM64]], ["prebuilds/darwin-x64/pty.node", [X64]]], "x64", null],
    ["a named arm64 prebuild with no x64 twin", [["prebuilds/darwin-arm64/pty.node", [ARM64]]], "x64", "has no x64 twin"],
    ["an x64 file inside an arm64 app", [["Contents/MacOS/ADE", [X64]]], "arm64", "has no arm64 code"],
  ];
  for (const [label, files, arch, expectedError] of cases) {
    const app = tempDir("ade-macho-");
    for (const [relative, cpus] of files) {
      fs.mkdirSync(path.dirname(path.join(app, relative)), { recursive: true });
      fs.writeFileSync(path.join(app, relative), machO(cpus));
    }
    fs.writeFileSync(path.join(app, "Info.plist"), "<plist/>");
    const run = assertMachOArchitectures(app, arch, label);
    if (expectedError) {
      await assert.rejects(run, (error) => error.message.includes(expectedError), label);
    } else {
      await assert.doesNotReject(run, label);
    }
    fs.rmSync(app, { recursive: true, force: true });
  }
});

test("Apple network drops are retried; notarization verdicts and other failures are not", async () => {
  const classify = [
    ["dropped connection", 'Error Domain=NSURLErrorDomain Code=-1005 "The network connection was lost."', true],
    ["notary timeout", "HTTPError(statusCode: nil, error: Error Domain=NSURLErrorDomain Code=-1001 \"The request timed out.\")", true],
    ["Invalid verdict whose log mentions a timeout", '{"status": "Invalid", "issues": [{"message": "timeout"}]}', false],
    ["rejected DMG whose submission id contains -1005", "DMG notarization failed with status Invalid for ADE.dmg (3f2a-1005-4b2c)", false],
    ["missing ticket", "does not have a ticket stapled to it. The validate action failed! Error 65.", false],
  ];
  for (const [label, text, expected] of classify) {
    assert.equal(isAppleNetworkError(text), expected, label);
  }

  const warn = console.warn;
  console.warn = () => {};
  try {
    let calls = 0;
    const value = await retryTransient("flaky", async () => {
      calls += 1;
      if (calls < 3) throw new Error("network connection was lost");
      return "done";
    }, { attempts: 5, delayMs: 0, isTransient: isAppleNetworkError });
    assert.equal(value, "done");
    assert.equal(calls, 3, "retried until it succeeded");

    calls = 0;
    await assert.rejects(retryTransient("verdict", async () => {
      calls += 1;
      throw new Error('{"status": "Invalid"} timed out');
    }, { attempts: 5, delayMs: 0, isTransient: isAppleNetworkError }), /Invalid/);
    assert.equal(calls, 1, "a verdict fails on the first attempt");

    calls = 0;
    await assert.rejects(retryTransient("always down", async () => {
      calls += 1;
      throw new Error("network connection was lost");
    }, { attempts: 3, delayMs: 0, isTransient: isAppleNetworkError }), /network connection was lost/);
    assert.equal(calls, 3, "gives up after the attempt budget");
  } finally {
    console.warn = warn;
  }
});

test("a beta's notes list one line per merged PR, from squash subjects and merge commits", () => {
  // [label, first-parent commits newest first, expected note lines]
  const cases = [
    ["squash subject", [{ subject: "fix(ios): pane follows the machine (#2752)" }], ["- fix(ios): pane follows the machine (#2752)"]],
    ["merge commit: the PR title is the body's first line", [
      { subject: "Merge pull request #2751 from arul28/ade/daex-repo-key-aliases", body: "\nfix(repo-keys): one alias resolver\n\nLonger text.\n" },
    ], ["- fix(repo-keys): one alias resolver (#2751)"]],
    ["merge commit with an empty body: the branch is the title", [
      { subject: "Merge pull request #2750 from arul28/ade/cloud-start", body: "" },
    ], ["- ade/cloud-start (#2750)"]],
    ["a title stays one line", [
      { subject: "Merge pull request #7 from o/b", body: "a\tb\u0007 c\r\nnext" },
    ], ["- a b c (#7)"]],
    ["release-notes PRs, repeats and plain commits are left out", [
      { subject: "Merge pull request #9 from o/release-notes", body: "docs(release): v1.2.9 notes" },
      { subject: "docs(release): v1.2.8 notes (#8)" },
      { subject: "Merge pull request #5 from o/x", body: "second copy" },
      { subject: "first copy (#5)" },
      { subject: "Merge branch 'main' into x" },
    ], ["- second copy (#5)"]],
  ];
  for (const [label, commits, expected] of cases) {
    const notes = releaseNotes({ commits, previousTag: "v1.2.3-beta.1", sha: "abc" });
    const lines = notes.split("\n").filter((line) => line.startsWith("- "));
    assert.deepEqual(lines, expected, label);
    // write-beta-changelog.mjs keeps only lines of this shape.
    for (const line of lines) assert.match(line, /^- .*\(#\d+\)$/, label);
  }
  assert.match(releaseNotes({ commits: [], previousTag: null, sha: "abc" }), /^- No pull requests merged in this range\.$/m);
});

test("beta-gate filters stats_v2 quota checks to desktop/brain projects, paginates cursors, and catches carried-over regressions", async () => {
  assert.equal(
    parseNextCursor('<https://us.sentry.io/api/0/x/?cursor=0:100:0>; rel="next"; results="true"; cursor="0:100:0"'),
    "0:100:0",
  );
  assert.equal(
    parseNextCursor('<https://us.sentry.io/api/0/x/?cursor=0:100:0>; rel="next"; results="false"; cursor="0:100:0"'),
    null,
  );

  const jsonResponse = (body, link = null) => ({
    ok: true,
    status: 200,
    headers: { get: (name) => (name.toLowerCase() === "link" ? link : null) },
    json: async () => body,
  });

  // Scenario 1: ade-web had quota drops (ignored because stats_v2 filters to desktop/brain),
  // pagination spans 2 pages for beta error logs and stable baseline logs, and an issue carried
  // over from beta.2 (not present in stable) causes FAIL.
  const capturedStatsUrls = [];
  const capturedLogUrls = [];
  const fetchScenario1 = async (urlObj) => {
    const url = new URL(urlObj.toString());
    if (url.pathname.endsWith("/projects/")) {
      return jsonResponse([
        { slug: "ade-desktop", id: "101" },
        { slug: "ade-brain", id: "102" },
        { slug: "ade-web", id: "103" },
      ]);
    }
    if (url.pathname.endsWith("/stats_v2/")) {
      capturedStatsUrls.push(url);
      // Include a rate-limited drop for ade-web (103) to prove client defense too; 101/102 have 0.
      return jsonResponse({
        groups: [
          { by: { outcome: "rate_limited", reason: "org_quota", project: "103" }, totals: { "sum(quantity)": 999 } },
          { by: { outcome: "rate_limited", reason: "org_quota", project: "101" }, totals: { "sum(quantity)": 0 } },
        ],
      });
    }
    if (url.pathname.endsWith("/issues/")) {
      const q = url.searchParams.get("query") ?? "";
      const project = url.searchParams.get("project");
      if (project === "101" && q.includes("release:ade@1.2.142-beta.4")) {
        return jsonResponse([
          // Known stable issue: should NOT fail.
          { id: "iss-stable", shortId: "ADE-1", title: "known stable bug", count: "5", firstRelease: { version: "ade@1.2.140" } },
          // Regression introduced in beta.2 and STILL occurring in beta.4: MUST fail!
          { id: "iss-beta2", shortId: "ADE-2", title: "carried over from beta.2", count: "3", firstRelease: { version: "ade@1.2.142-beta.2" } },
        ]);
      }
      if (project === "101" && q.includes("release:ade@1.2.141")) {
        return jsonResponse([
          { id: "iss-stable", shortId: "ADE-1", title: "known stable bug", count: "40" },
        ]);
      }
      return jsonResponse([]);
    }
    if (url.pathname.endsWith("/events/")) {
      capturedLogUrls.push(url);
      const q = url.searchParams.get("query") ?? "";
      const cursor = url.searchParams.get("cursor");
      if (q === "release:ade@1.2.142-beta.4") {
        return jsonResponse({ data: [{ project: "ade-desktop", "os.name": "macOS", "count()": 12 }] });
      }
      if (q.includes("app.started")) {
        return jsonResponse({ data: [{ message: "app.started", "os.name": "macOS", "count()": 2 }] });
      }
      if (q.includes("release:ade@1.2.142-beta.4 severity:[error,fatal]")) {
        if (!cursor) {
          return jsonResponse(
            { data: [{ message: "known.err", "count()": 1 }] },
            '<https://us.sentry.io/api/0/organizations/ade-app/events/?cursor=p2>; rel="next"; results="true"; cursor="p2"',
          );
        }
        // Hidden on page 2! Without pagination this new error would be missed.
        return jsonResponse({ data: [{ message: "page2.new.err", "count()": 4 }] });
      }
      if (q.includes("release:ade@1.2.141 severity:[error,fatal]")) {
        return jsonResponse({ data: [{ message: "known.err", "count()": 10 }] });
      }
    }
    throw new Error(`Unexpected URL ${url}`);
  };

  const outcome = await evaluateBetaGate({
    tag: "v1.2.142-beta.4",
    token: "test-token",
    since: "2026-12-09T10:00:00.000Z",
    stable: "1.2.141",
    now: Date.parse("2026-12-09T12:00:00.000Z"),
    fetchImpl: fetchScenario1,
  });

  assert.equal(capturedStatsUrls.length, 1);
  assert.deepEqual(capturedStatsUrls[0].searchParams.getAll("project"), ["101", "102"]);
  assert.ok(capturedLogUrls.length > 0);
  for (const logUrl of capturedLogUrls) {
    assert.deepEqual(logUrl.searchParams.getAll("project"), ["101", "102"]);
  }
  assert.equal(outcome.result, "fail");
  assert.ok(!outcome.failures.some((f) => f.includes("dropped")), "ade-web quota drops must not fail desktop beta gate");
  assert.ok(outcome.failures.some((f) => f.includes("ADE-2") && f.includes("ade@1.2.142-beta.2")), "carried-over beta.2 regression must fail");
  assert.ok(!outcome.failures.some((f) => f.includes("ADE-1")), "known stable issue must not fail");
  assert.ok(outcome.failures.some((f) => f.includes("page2.new.err ×4")), "paginated page-2 error must be caught");

  // Truncated issue/log query (hitting maxPages) must throw BetaGateUnavailableError, never pass.
  await assert.rejects(
    () => evaluateBetaGate({
      tag: "v1.2.142-beta.4",
      token: "test-token",
      since: "2026-12-09T10:00:00.000Z",
      stable: "1.2.141",
      maxPages: 1,
      fetchImpl: fetchScenario1,
    }),
    BetaGateUnavailableError,
  );
});

test("prunePlan keeps max(25 betas, 7 days) plus ring-pinned tags, and resolvePinnedTags fails closed", async () => {
  const now = Date.parse("2026-12-09T12:00:00.000Z");
  const releases = [];
  const tagCommits = { "v1.2.141": "stable-sha" };
  // Create 30 published betas: 1..30 (30 is newest).
  // Make betas 3..30 younger than 7 days (28 betas within 7 days), beta 2 pinned (10 days old), beta 1 old & unpinned (10 days old).
  for (let n = 1; n <= 30; n += 1) {
    const tag = `v1.2.142-beta.${n}`;
    const ageMs = n >= 3 ? (30 - n) * 3 * 3_600_000 : 10 * 24 * 3_600_000;
    releases.push({
      tag,
      draft: false,
      prerelease: true,
      publishedAt: new Date(now - ageMs).toISOString(),
      createdAt: new Date(now - ageMs).toISOString(),
    });
    tagCommits[tag] = `sha-${n}`;
  }
  assert.equal(BETA_KEEP, 25);
  assert.equal(BETA_MIN_AGE_MS, 7 * 24 * 60 * 60 * 1000);

  const plan = prunePlan({
    releases,
    tagCommits,
    now,
    currentTag: "v1.2.142-beta.30",
    pinnedTags: ["1.2.142-beta.2"], // bare version normalized to v-prefixed tag
  });
  // Betas 3..30 are all < 7 days old (more than 25), beta 2 is ring-pinned -> ONLY beta.1 is pruned!
  assert.deepEqual(plan.map((item) => item.tag), ["v1.2.142-beta.1"]);

  // Fail-closed: unreachable remote ring-pins endpoint OR malformed pin items must return ok: false.
  const unreachable = await resolvePinnedTags({
    ringPinsUrl: "https://account-directory.example/pins",
    fetchImpl: async () => {
      throw new Error("ECONNREFUSED");
    },
  });
  assert.equal(unreachable.ok, false);
  assert.match(unreachable.reason, /skipping prune/);

  const malformed = await resolvePinnedTags({
    ringPinsUrl: "https://account-directory.example/pins",
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ pins: [{}] }),
    }),
  });
  assert.equal(malformed.ok, false);

  const invalidTag = await resolvePinnedTags({
    envText: "not-a-valid-tag",
  });
  assert.equal(invalidTag.ok, false);

  // Healthy remote ring-pins endpoint merges with env pins.
  const healthy = await resolvePinnedTags({
    envText: "v1.2.142-beta.2, 1.2.142-beta.5",
    ringPinsUrl: "https://account-directory.example/pins",
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ pins: [{ targetVersion: "1.2.142-beta.7" }] }),
    }),
  });
  assert.equal(healthy.ok, true);
  assert.deepEqual(healthy.pinnedTags.sort(), ["v1.2.142-beta.2", "v1.2.142-beta.5", "v1.2.142-beta.7"]);
});

test("write-beta-changelog rolls up intermediate betas since stable into per-beta MDX sections", () => {
  const dir = tempDir("ade-beta-rollup-");
  try {
    git(dir, "init", "-q");
    const c0 = commit(dir, "a.txt", "feat: stable base (#100)");
    git(dir, "tag", "v1.2.141", c0);
    const c1 = commit(dir, "a.txt", "feat: one (#101)");
    git(dir, "tag", "v1.2.142-beta.1", c1);
    const c2 = commit(dir, "a.txt", "fix: two (#102)");
    git(dir, "tag", "v1.2.142-beta.2", c2);
    const c3 = commit(dir, "a.txt", "feat: three (#103)");
    git(dir, "tag", "v1.2.142-beta.3", c3);
    const c4 = commit(dir, "a.txt", "fix: four (#104)");

    const rollup = computeGitBetaRollupNotes({ tag: "v1.2.142-beta.4", sha: c4, cwd: dir });
    const built = buildBetaChangelogMdx({ tag: "v1.2.142-beta.4", notes: rollup });
    assert.ok(built);
    assert.equal(built.sectionCount, 4);
    assert.equal(built.itemCount, 4);
    assert.match(built.mdx, /## v1\.2\.142-beta\.4\n\n- fix: four \(#104\)/);
    assert.match(built.mdx, /## v1\.2\.142-beta\.2\n\n- fix: two \(#102\)/);
    assert.match(built.mdx, /## v1\.2\.142-beta\.1\n\n- feat: one \(#101\)/);

    // Pure helper deduplicates duplicate PR numbers across slices.
    const deduped = betaRollupNotes({
      tag: "v1.2.142-beta.2",
      sha: "abc",
      stableTag: "v1.2.141",
      slices: [
        { tag: "v1.2.142-beta.2", commits: [{ subject: "fix: dup (#200)" }] },
        { tag: "v1.2.142-beta.1", commits: [{ subject: "fix: dup (#200)" }, { subject: "feat: keep (#199)" }] },
      ],
    });
    assert.equal(deduped.match(/\(#200\)/g)?.length, 1);
    assert.match(deduped, /\(#199\)/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("check-ios-minimum rejects raising minimum above highest valid unexpired normal App Store build", async () => {
  const minimum = parseMobileMinimum(
    'export const MIN_SUPPORTED_MOBILE_APP_VERSION = "1.1.13";\nexport const MIN_SUPPORTED_MOBILE_APP_BUILD = 10172;\n',
  );
  assert.deepEqual(minimum, { version: "1.1.13", build: 10172 });

  const highestFromAsc = highestValidIosBuildFromAscPages([
    {
      data: [
        { attributes: { version: "10171", processingState: "VALID", expired: false }, relationships: { preReleaseVersion: { data: { id: "pv-13" } } } },
        // Expired or invalid builds must NOT satisfy the minimum.
        { attributes: { version: "10199", processingState: "VALID", expired: true }, relationships: { preReleaseVersion: { data: { id: "pv-13" } } } },
        { attributes: { version: "10200", processingState: "PROCESSING", expired: false }, relationships: { preReleaseVersion: { data: { id: "pv-13" } } } },
      ],
      included: [
        { type: "preReleaseVersions", id: "pv-13", attributes: { version: "1.1.13", platform: "IOS" } },
      ],
    },
  ]);
  assert.deepEqual(highestFromAsc, { version: "1.1.13", build: 10171 });

  const blocked = evaluateIosMinimum({ minimum, highestPublished: highestFromAsc, sourceLabel: "ASC" });
  assert.equal(blocked.ok, false);
  assert.match(blocked.reason, /lock out App Store iPhone users/);

  const allowed = evaluateIosMinimum({
    minimum: { version: "1.1.13", build: 10171 },
    highestPublished: highestFromAsc,
    sourceLabel: "ASC",
  });
  assert.equal(allowed.ok, true);

  // Beta tags (ios-beta-v*) must never count as normal App Store builds.
  assert.deepEqual(
    highestIosBuildFromGitTags(["ios-v1.1.12-build10163", "ios-beta-v1.1.99-build99999"]),
    { version: "1.1.12", build: 10163 },
  );

  // Live READY_FOR_SALE App Store builds still count even after TestFlight's 90-day expiry.
  assert.deepEqual(
    highestLiveAppStoreIosBuildFromPages([
      {
        data: [
          {
            attributes: { versionString: "1.1.13", appStoreState: "READY_FOR_SALE", platform: "IOS" },
            relationships: { build: { data: { id: "b-10171" } } },
          },
        ],
        included: [
          { type: "builds", id: "b-10171", attributes: { version: "10171", processingState: "VALID" } },
        ],
      },
    ]),
    { version: "1.1.13", build: 10171 },
  );

  // Non-retryable 401 fails immediately on attempt 1 without retrying.
  const { privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  let attempts = 0;
  await assert.rejects(
    () => fetchHighestValidIosBuildFromAsc({
      keyId: "KEY123",
      issuerId: "ISS123",
      privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      retries: 3,
      retryDelayMs: 0,
      fetchImpl: async () => {
        attempts += 1;
        return { ok: false, status: 401, json: async () => ({}) };
      },
    }),
    /HTTP 401/,
  );
  assert.equal(attempts, 1);
});

test("release-manifest emits deterministic layer-input hashes from git trees unaffected by tests or unrelated layers", () => {
  const dir = tempDir("ade-manifest-layers-");
  try {
    git(dir, "init", "-q");
    const write = (rel, content) => {
      const target = path.join(dir, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content);
    };
    write("apps/desktop/src/shared/releaseCompat.ts", "export const DB_COMPAT_LEVEL = 1;\n");
    write("apps/ade-cli/src/services/sync/syncProtocol.ts", "export const SYNC_PROTOCOL_VERSION = 1;\nexport const SYNC_PROTOCOL_MIN_SUPPORTED = 1;\n");
    write("apps/desktop/src/main/services/state/kvDb.ts", "export const init = () => {};\n");
    write("apps/desktop/src/shared/syncMobileCompatibility.ts", 'export const MIN_SUPPORTED_MOBILE_APP_VERSION = "1.1.10";\n');
    write("apps/desktop/src/renderer/app.ts", "export const v = 1;\n");
    write("apps/ade-cli/src/cli.ts", "export const cli = 1;\n");
    write("apps/desktop/native/helper.swift", "let x = 1\n");
    git(dir, "add", "-A");
    git(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "base");
    const baseSha = git(dir, "rev-parse", "HEAD");

    const m1 = buildReleaseManifest({ root: dir, tag: "v1.2.143-beta.1", commit: baseSha, publishedAt: "2026-12-09T00:00:00.000Z" });
    const m1Again = buildReleaseManifest({ root: dir, tag: "v1.2.143-beta.1", commit: baseSha, publishedAt: "2026-12-09T00:00:00.000Z" });
    assert.deepEqual(m1.layers, m1Again.layers);
    for (const key of ["desktopJs", "brainJs", "shellNative", "schema"]) {
      assert.match(m1.layers[key], /^[0-9a-f]{64}$/, `layer ${key} is sha256 hex`);
    }

    // Adding a unit test file must not change any layer hash.
    write("apps/desktop/src/renderer/app.test.ts", "test('noop', () => {});\n");
    git(dir, "add", "-A");
    git(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "add test");
    const testOnlySha = git(dir, "rev-parse", "HEAD");
    const m2 = buildReleaseManifest({ root: dir, tag: "v1.2.143-beta.2", commit: testOnlySha, publishedAt: "2026-12-09T00:00:00.000Z" });
    assert.deepEqual(m2.layers, m1.layers, "test-only edits must not bust layer hashes");

    // Changing only desktop renderer JS changes ONLY desktopJs.
    write("apps/desktop/src/renderer/app.ts", "export const v = 2;\n");
    git(dir, "add", "-A");
    git(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "change desktopJs");
    const jsSha = git(dir, "rev-parse", "HEAD");
    const m3 = buildReleaseManifest({ root: dir, tag: "v1.2.143-beta.3", commit: jsSha, publishedAt: "2026-12-09T00:00:00.000Z" });
    assert.notEqual(m3.layers.desktopJs, m1.layers.desktopJs);
    assert.equal(m3.layers.brainJs, m1.layers.brainJs);
    assert.equal(m3.layers.shellNative, m1.layers.shellNative);
    assert.equal(m3.layers.schema, m1.layers.schema);

    // The one JS build's shell-compat.json rides along, and must describe this
    // release's version, DB compat level and sync protocol.
    const shellCompat = {
      schema: 1,
      shellVersion: "1.2.143-beta.3",
      shellNativeHash: "a".repeat(64),
      abiHash: "b".repeat(64),
      schemaFingerprint: "c".repeat(64),
      dbCompat: 1,
      syncProtocol: { version: 1, minSupported: 1 },
    };
    const withCompat = buildReleaseManifest({ root: dir, tag: "v1.2.143-beta.3", commit: jsSha, shellCompat });
    assert.deepEqual(withCompat.shellCompat, shellCompat);
    assert.throws(() => buildReleaseManifest({ root: dir, tag: "v1.2.143-beta.3", commit: jsSha, shellCompat: { ...shellCompat, dbCompat: 2 } }), /dbCompat/);
    assert.throws(() => buildReleaseManifest({ root: dir, tag: "v1.2.143-beta.4", commit: jsSha, shellCompat }), /describes 1.2.143-beta.3/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("every platform packages the JS built once and proves the app holds the signed layer bytes", () => {
  const workflow = fs.readFileSync(path.join(repoRoot, ".github", "workflows", "release-core.yml"), "utf8").replace(/\r\n/g, "\n");
  const job = (name) => {
    const start = workflow.indexOf(`\n  ${name}:\n`);
    assert.ok(start !== -1, `release-core.yml has job ${name}`);
    const rest = workflow.slice(start + 1);
    const next = rest.slice(3).search(/\n  [a-z0-9-]+:\n/);
    return next === -1 ? rest : rest.slice(0, next + 3);
  };
  const layers = job("build-js-layers");
  assert.match(layers, /npm run build/);
  assert.match(layers, /inject-debug-ids\.mjs/);
  assert.match(layers, /build-signed-layers\.mjs/);
  // Last look at the exact bytes that get signed, after the last step that writes them.
  assert.match(layers, /inject-debug-ids\.mjs[^]*run: cd apps\/desktop && node scripts\/validate-packaged-tree\.mjs[^]*build-signed-layers\.mjs/);
  assert.match(layers, /REQUIRE_SIGNING: \$\{\{ !inputs\.windows_proof && !inputs\.preview \}\}/);
  assert.match(layers, /ade-js-sourcemaps-/);
  assert.doesNotMatch(layers, /sentry-release\.mjs upload|upload-sourcemaps\.mjs/, "build-js-layers stays off the sourcemap upload path");
  const sourcemaps = job("upload-js-sourcemaps");
  assert.match(sourcemaps, /build-js-layers/, "upload-js-sourcemaps waits for the one JS build");
  assert.match(sourcemaps, /--dist shared/);
  assert.match(sourcemaps, /upload-sourcemaps\.mjs/);
  for (const name of ["build-mac-release", "build-linux-release", "build-win-release"]) {
    const body = job(name);
    assert.match(body, /build-js-layers/, `${name} waits for the one JS build`);
    assert.match(body, /ADE_PREBUILT_JS_BUILD: "1"/, `${name} packages the prebuilt JS`);
    assert.match(body, /verify-layer-release\.mjs packaged/, `${name} checks the packaged bytes`);
    assert.doesNotMatch(body, /ADE_BUILD_SOURCEMAPS: "1"|sentry-release\.mjs upload/, `${name} neither rebuilds maps nor uploads them again`);
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "apps", "desktop", "package.json"), "utf8"));
  for (const script of ["prebuild", "build"]) {
    assert.match(pkg.scripts[script], /prebuilt-js\.mjs check \|\| \(node \.\/scripts\/prebuilt-js\.mjs assert-not-prebuilt && /);
  }
});

// Builds a thin 64-bit Mach-O executable with arbitrary load commands and exact
// slack before the first file-backed section (__TEXT,__text) for testing
// darwin-x64 pre-postject header compaction and post-postject no-relocation checks.
function lcSegment64({ segname, vmaddr, vmsize, fileoff = 0n, filesize = 0n, sections = [] }) {
  const cmdsize = 72 + sections.length * 80;
  const buf = Buffer.alloc(cmdsize);
  buf.writeUInt32LE(0x19, 0); // LC_SEGMENT_64
  buf.writeUInt32LE(cmdsize, 4);
  buf.write(segname, 8, Math.min(16, segname.length), "ascii");
  buf.writeBigUInt64LE(vmaddr, 24);
  buf.writeBigUInt64LE(vmsize, 32);
  buf.writeBigUInt64LE(fileoff, 40);
  buf.writeBigUInt64LE(filesize, 48);
  buf.writeUInt32LE(sections.length, 64);
  sections.forEach((sect, index) => {
    const base = 72 + index * 80;
    buf.write(sect.sectname, base, Math.min(16, sect.sectname.length), "ascii");
    const sectSeg = sect.segname ?? segname;
    buf.write(sectSeg, base + 16, Math.min(16, sectSeg.length), "ascii");
    buf.writeBigUInt64LE(sect.addr, base + 32);
    buf.writeBigUInt64LE(sect.size, base + 40);
    buf.writeUInt32LE(sect.offset ?? 0, base + 48);
    buf.writeUInt32LE(sect.align ?? 3, base + 52);
    buf.writeUInt32LE(sect.flags ?? 0, base + 64);
  });
  return buf;
}

function lcUuid(hex = "0123456789abcdef0123456789abcdef") {
  const buf = Buffer.alloc(24);
  buf.writeUInt32LE(0x1b, 0); // LC_UUID
  buf.writeUInt32LE(24, 4);
  Buffer.from(hex, "hex").copy(buf, 8, 0, 16);
  return buf;
}

function lcSourceVersion(version = 0n) {
  const buf = Buffer.alloc(16);
  buf.writeUInt32LE(0x2a, 0); // LC_SOURCE_VERSION
  buf.writeUInt32LE(16, 4);
  buf.writeBigUInt64LE(version, 8);
  return buf;
}

function lcDataInCode(dataoff = 0, datasize = 0) {
  const buf = Buffer.alloc(16);
  buf.writeUInt32LE(0x29, 0); // LC_DATA_IN_CODE
  buf.writeUInt32LE(16, 4);
  buf.writeUInt32LE(dataoff, 8);
  buf.writeUInt32LE(datasize, 12);
  return buf;
}

function lcBuildVersion({ platform = 1, minos = 0x000d0500, sdk = 0x000f0200, tools = [{ tool: 3, version: 0x045b0000 }] } = {}) {
  const cmdsize = 24 + tools.length * 8;
  const buf = Buffer.alloc(cmdsize);
  buf.writeUInt32LE(0x32, 0); // LC_BUILD_VERSION
  buf.writeUInt32LE(cmdsize, 4);
  buf.writeUInt32LE(platform, 8);
  buf.writeUInt32LE(minos, 12);
  buf.writeUInt32LE(sdk, 16);
  buf.writeUInt32LE(tools.length, 20);
  tools.forEach((entry, index) => {
    buf.writeUInt32LE(entry.tool, 24 + index * 8);
    buf.writeUInt32LE(entry.version, 28 + index * 8);
  });
  return buf;
}

function lcCodeSignature(dataoff = 0, datasize = 0) {
  const buf = Buffer.alloc(16);
  buf.writeUInt32LE(0x1d, 0); // LC_CODE_SIGNATURE
  buf.writeUInt32LE(16, 4);
  buf.writeUInt32LE(dataoff, 8);
  buf.writeUInt32LE(datasize, 12);
  return buf;
}

function buildDarwinX64Fixture({
  cputype = 0x01000007,
  filetype = 2,
  slack = 128,
  uuidHex = "11223344556677889900aabbccddeeff",
  sourceVersion = 0n,
  dataInCodeSize = 0,
  buildVersionTools = [{ tool: 3, version: 0x045b0000 }],
  includeCodeSignature = false,
  includeOptionalMetadata = true,
  includeSeaSegment = false,
  firstSectionOffset: explicitFirstSectionOffset = null,
  textVmaddr = 0x100000000n,
  dataVmaddr = 0x105c3b000n,
  threadDataAddr = 0x105c62ec8n,
  threadBssAddr = 0x105c62ed0n,
  threadBssSize = 0x100n,
  linkeditVmaddr = 0x105c7b000n,
} = {}) {
  const dummyText = lcSegment64({
    segname: "__TEXT",
    vmaddr: textVmaddr,
    vmsize: 0x2000n,
    fileoff: 0n,
    filesize: 0x1000n,
    sections: [{ sectname: "__text", addr: textVmaddr + 0xa00n, size: 0x100n, offset: 0xa00, flags: 0x80000400 }],
  });
  const dataSeg = lcSegment64({
    segname: "__DATA",
    vmaddr: dataVmaddr,
    vmsize: 0x40000n,
    sections: [
      { sectname: "__thread_data", addr: threadDataAddr, size: 0x8n, offset: 0xb00, flags: 0x11 },
      { sectname: "__thread_bss", addr: threadBssAddr, size: threadBssSize, offset: 0, flags: 0x12 },
      { sectname: "__bss", addr: dataVmaddr + 0x28000n, size: 0x200n, offset: 0, flags: 0x1 },
    ],
  });
  const linkeditSeg = lcSegment64({ segname: "__LINKEDIT", vmaddr: linkeditVmaddr, vmsize: 0x4000n });

  const cmds = [
    lcSegment64({ segname: "__PAGEZERO", vmaddr: 0n, vmsize: 0x100000000n }),
    dummyText,
    dataSeg,
  ];
  if (includeSeaSegment) {
    cmds.push(lcSegment64({
      segname: "NODE_SEA",
      vmaddr: dataVmaddr + 0x40000n,
      vmsize: 0x1000n,
      sections: [{ sectname: "__NODE_SEA_BLOB", addr: dataVmaddr + 0x40000n, size: 0x10n, offset: 0xc00, flags: 0 }],
    }));
  }
  cmds.push(
    linkeditSeg,
    lcUuid(uuidHex),
    lcBuildVersion({ tools: includeOptionalMetadata ? buildVersionTools : [] }),
  );
  if (includeOptionalMetadata) {
    cmds.push(
      lcSourceVersion(sourceVersion),
      lcDataInCode(0, dataInCodeSize),
    );
  }
  if (includeCodeSignature) cmds.push(lcCodeSignature(0, 0));

  const cmdsBytes = Buffer.concat(cmds);
  const firstSectionOffset = explicitFirstSectionOffset ?? (32 + cmdsBytes.length + slack);
  // Patch __TEXT,__text offset (and __thread_data / NODE_SEA offsets) to match exact slack.
  const textCmdOffset = 32 + cmds[0].length;
  const full = Buffer.alloc(Math.max(0x1000, firstSectionOffset + 0x400), 0xaa);
  full.fill(0, 0, firstSectionOffset);
  full.writeUInt32LE(0xfeedfacf, 0);
  full.writeUInt32LE(cputype, 4);
  full.writeUInt32LE(filetype, 12);
  full.writeUInt32LE(cmds.length, 16);
  full.writeUInt32LE(cmdsBytes.length, 20);
  cmdsBytes.copy(full, 32);
  // Rewrite __TEXT,__text.offset (sect 0 at +72+48) to firstSectionOffset.
  full.writeUInt32LE(firstSectionOffset, textCmdOffset + 72 + 48);
  // Rewrite __DATA,__thread_data.offset (sect 0 at +72+48) to firstSectionOffset + 0x100.
  const dataCmdOffset = textCmdOffset + cmds[1].length;
  full.writeUInt32LE(firstSectionOffset + 0x100, dataCmdOffset + 72 + 48);
  if (includeSeaSegment) {
    const seaCmdOffset = dataCmdOffset + cmds[2].length;
    full.writeUInt32LE(firstSectionOffset + 0x200, seaCmdOffset + 72 + 48);
  }
  return { buffer: full, ncmds: cmds.length, sizeofcmds: cmdsBytes.length, firstSectionOffset };
}

test("darwin-x64 Mach-O preflight frees 40 B of optional metadata when slack < 168 B and no-ops when >= 168 B", async () => {
  const dir = tempDir("ade-macho-sea-preflight-");
  try {
    // 1. Node 24.24.0-like 128 B slack: frees 16 + 16 + 8 = 40 B -> 168 B, preserves LC_UUID & zeroes vacated bytes.
    const tight = buildDarwinX64Fixture({ slack: 128 });
    const tightPath = path.join(dir, "node-24.24");
    fs.writeFileSync(tightPath, tight.buffer);
    const originalPayloadTail = Buffer.from(tight.buffer.subarray(32 + tight.sizeofcmds));

    const result = await prepareDarwinX64MachOForPostject(tightPath);
    assert.equal(result.compacted, true);
    assert.equal(result.slackBefore, 128);
    assert.equal(result.bytesFreed, 40);
    assert.equal(result.slackAfter, 168);
    assert.equal(result.changes.length, 3);

    const compacted = fs.readFileSync(tightPath);
    assert.equal(compacted.readUInt32LE(16), tight.ncmds - 2, "omitted 2 commands, trimmed LC_BUILD_VERSION in place");
    assert.equal(compacted.readUInt32LE(20), tight.sizeofcmds - 40);
    // Vacated 40 bytes are zeroed and bytes at/after old cmdsEnd are untouched.
    assert.equal(
      compacted.subarray(32 + tight.sizeofcmds - 40, 32 + tight.sizeofcmds).equals(Buffer.alloc(40, 0)),
      true,
    );
    assert.equal(compacted.subarray(32 + tight.sizeofcmds).equals(originalPayloadTail), true);

    // Inspect compacted commands: LC_UUID preserved, LC_BUILD_VERSION keeps platform/minos/sdk with ntools=0.
    let foundBuildVersion = false;
    let foundUuid = false;
    let off = 32;
    const cmdsEnd = 32 + compacted.readUInt32LE(20);
    while (off < cmdsEnd) {
      const cmd = compacted.readUInt32LE(off);
      const cmdsize = compacted.readUInt32LE(off + 4);
      assert.notEqual(cmd, 0x2a, "empty LC_SOURCE_VERSION removed");
      assert.notEqual(cmd, 0x29, "empty LC_DATA_IN_CODE removed");
      if (cmd === 0x1b) {
        foundUuid = true;
        assert.equal(compacted.subarray(off + 8, off + 24).toString("hex"), "11223344556677889900aabbccddeeff");
      }
      if (cmd === 0x32) {
        foundBuildVersion = true;
        assert.equal(cmdsize, 24);
        assert.equal(compacted.readUInt32LE(off + 8), 1);
        assert.equal(compacted.readUInt32LE(off + 12), 0x000d0500);
        assert.equal(compacted.readUInt32LE(off + 16), 0x000f0200);
        assert.equal(compacted.readUInt32LE(off + 20), 0);
      }
      off += cmdsize;
    }
    assert.equal(foundUuid, true);
    assert.equal(foundBuildVersion, true);

    // Re-running preflight on compacted binary is a zero-write no-op.
    const rerun = await prepareDarwinX64MachOForPostject(tightPath);
    assert.equal(rerun.compacted, false);
    assert.equal(rerun.slackBefore, 168);
    assert.equal(fs.readFileSync(tightPath).equals(compacted), true);

    // 2. Node 24.23.0-like >= 168 B slack: untouched no-op even when optional metadata exists.
    const roomy = buildDarwinX64Fixture({ slack: 168 });
    const roomyPath = path.join(dir, "node-24.23");
    fs.writeFileSync(roomyPath, roomy.buffer);
    const noop = await prepareDarwinX64MachOForPostject(roomyPath);
    assert.equal(noop.compacted, false);
    assert.equal(noop.bytesFreed, 0);
    assert.equal(fs.readFileSync(roomyPath).equals(roomy.buffer), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("darwin-x64 Mach-O preflight fails closed on malformed, signed, non-empty optional data, and insufficient slack", async () => {
  const dir = tempDir("ade-macho-sea-fail-");
  try {
    const valid = buildDarwinX64Fixture({ slack: 128 });
    const cases = [
      ["fat universal binary", machO([0x01000007, 0x0100000c]), /fat\/universal/],
      ["arm64 thin binary", buildDarwinX64Fixture({ cputype: 0x0100000c, slack: 128 }).buffer, /cputype/],
      ["non-MH_EXECUTE filetype", buildDarwinX64Fixture({ filetype: 6, slack: 128 }).buffer, /filetype/],
      ["truncated load commands", valid.buffer.subarray(0, 64), /invalid Mach-O load commands range/],
      ["signed Mach-O with LC_CODE_SIGNATURE", buildDarwinX64Fixture({ slack: 128, includeCodeSignature: true }).buffer, /LC_CODE_SIGNATURE/],
      ["non-zero LC_SOURCE_VERSION preserved -> insufficient slack", buildDarwinX64Fixture({ slack: 128, sourceVersion: 0x0001000000000000n }).buffer, /Insufficient darwin-x64 Mach-O load-command slack/],
      ["non-zero LC_DATA_IN_CODE preserved -> insufficient slack", buildDarwinX64Fixture({ slack: 128, dataInCodeSize: 16 }).buffer, /Insufficient darwin-x64 Mach-O load-command slack/],
      ["non-ld LC_BUILD_VERSION tool preserved -> insufficient slack", buildDarwinX64Fixture({ slack: 128, buildVersionTools: [{ tool: 1, version: 1 }] }).buffer, /Insufficient darwin-x64 Mach-O load-command slack/],
      ["multi-tool LC_BUILD_VERSION preserved -> insufficient slack", buildDarwinX64Fixture({ slack: 128, buildVersionTools: [{ tool: 3, version: 1 }, { tool: 1, version: 2 }] }).buffer, /Insufficient darwin-x64 Mach-O load-command slack/],
      ["slack still < 168 even after freeing 40 B", buildDarwinX64Fixture({ slack: 120 }).buffer, /Insufficient darwin-x64 Mach-O load-command slack/],
    ];

    for (const [label, buf, pattern] of cases) {
      const targetPath = path.join(dir, label.replace(/[^a-z0-9]/gi, "_"));
      fs.writeFileSync(targetPath, buf);
      await assert.rejects(prepareDarwinX64MachOForPostject(targetPath), pattern, label);
      assert.equal(fs.readFileSync(targetPath).equals(buf), true, `${label} left file untouched`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("darwin-x64 post-postject verification passes when original sections stay fixed and fails closed on relocation", async () => {
  const dir = tempDir("ade-macho-sea-verify-");
  try {
    const src = buildDarwinX64Fixture({ slack: 112, includeCodeSignature: true });
    const srcPath = path.join(dir, "node-src");
    fs.writeFileSync(srcPath, src.buffer);

    // Valid postject output: 40 B optional metadata compacted before postject, NODE_SEA (+152 B) added,
    // __LINKEDIT moved past NODE_SEA, all original sections fixed at exact offsets, 16 B slack left.
    const good = buildDarwinX64Fixture({
      includeOptionalMetadata: false,
      includeSeaSegment: true,
      firstSectionOffset: src.firstSectionOffset,
      linkeditVmaddr: 0x105c7c000n,
    });
    const goodPath = path.join(dir, "postject-good");
    fs.writeFileSync(goodPath, good.buffer);
    const verified = await verifyDarwinX64MachONoRelocation(srcPath, goodPath);
    assert.equal(verified.verifiedSectionCount, 4);
    assert.equal(verified.remainingSlack, 16);

    const badCases = [
      [
        "relocated __DATA segment",
        buildDarwinX64Fixture({
          includeOptionalMetadata: false,
          includeSeaSegment: true,
          firstSectionOffset: src.firstSectionOffset,
          dataVmaddr: 0x105c3f000n,
          threadDataAddr: 0x105c66ec8n,
          threadBssAddr: 0x105c62ed0n,
        }).buffer,
        /Segment '__DATA' relocated/,
      ],
      [
        "relocated __thread_bss section",
        buildDarwinX64Fixture({
          includeOptionalMetadata: false,
          includeSeaSegment: true,
          firstSectionOffset: src.firstSectionOffset,
          threadBssAddr: 0x105c66ed0n,
        }).buffer,
        /Section '__DATA,__thread_bss' relocated/,
      ],
      [
        "changed __thread_bss size",
        buildDarwinX64Fixture({
          includeOptionalMetadata: false,
          includeSeaSegment: true,
          firstSectionOffset: src.firstSectionOffset,
          threadBssSize: 0x120n,
        }).buffer,
        /Section '__DATA,__thread_bss' size changed/,
      ],
      [
        "shifted __TEXT,__text file offset",
        buildDarwinX64Fixture({
          includeOptionalMetadata: false,
          includeSeaSegment: true,
          firstSectionOffset: src.firstSectionOffset + 0x4000,
        }).buffer,
        /Section '__TEXT,__text' file offset changed/,
      ],
      [
        "missing NODE_SEA segment",
        buildDarwinX64Fixture({
          includeOptionalMetadata: false,
          includeSeaSegment: false,
          firstSectionOffset: src.firstSectionOffset,
        }).buffer,
        /missing NODE_SEA/,
      ],
      [
        "altered LC_UUID",
        buildDarwinX64Fixture({
          includeOptionalMetadata: false,
          includeSeaSegment: true,
          firstSectionOffset: src.firstSectionOffset,
          uuidHex: "ffeeddccbbaa00998877665544332211",
        }).buffer,
        /LC_UUID changed/,
      ],
    ];

    for (const [label, buf, pattern] of badCases) {
      const badPath = path.join(dir, `bad-${label.replace(/[^a-z0-9]/gi, "_")}`);
      fs.writeFileSync(badPath, buf);
      await assert.rejects(verifyDarwinX64MachONoRelocation(srcPath, badPath), pattern, label);
    }

    // Remaining slack < 16 B after postject (no room left for LC_CODE_SIGNATURE) fails closed.
    const tightSrc = buildDarwinX64Fixture({ slack: 104, includeCodeSignature: true });
    const tightSrcPath = path.join(dir, "tight-src");
    fs.writeFileSync(tightSrcPath, tightSrc.buffer);
    const tightPostject = buildDarwinX64Fixture({
      includeOptionalMetadata: false,
      includeSeaSegment: true,
      firstSectionOffset: tightSrc.firstSectionOffset,
      linkeditVmaddr: 0x105c7c000n,
    });
    const tightPostjectPath = path.join(dir, "tight-postject");
    fs.writeFileSync(tightPostjectPath, tightPostject.buffer);
    await assert.rejects(
      verifyDarwinX64MachONoRelocation(tightSrcPath, tightPostjectPath),
      /Insufficient load-command slack remaining for codesign after postject: 8 B/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("darwin-x64 static staging publishes atomically only after full build and never pairs prior binary on failure or hard kill", async () => {
  const dir = tempDir("ade-darwin-x64-staging-");
  try {
    const finalPath = path.join(dir, "ade-darwin-x64");
    const stagedPath = path.join(dir, ".ade-darwin-x64.staging");
    const archivePath = path.join(dir, "ade-darwin-x64.native.tar.gz");
    const nativeDir = path.join(dir, "ade-darwin-x64.native");

    // 1. Success: stages in the same directory so native sibling path resolves during --version,
    //    keeps finalPath absent until build finishes, and publishes atomically via rename.
    fs.writeFileSync(finalPath, "old-binary");
    fs.writeFileSync(archivePath, "old-archive");
    let seenStagedPath = null;
    const published = await runStaticBinaryStaging({
      target: "darwin-x64",
      outDir: dir,
      binaryName: "ade-darwin-x64",
      build: async (targetBinaryPath) => {
        seenStagedPath = targetBinaryPath;
        assert.notEqual(targetBinaryPath, finalPath);
        assert.equal(path.dirname(targetBinaryPath), dir);
        assert.equal(fs.existsSync(finalPath), false, "prior final binary removed before build");
        fs.writeFileSync(targetBinaryPath, "new-repaired-binary");
        fs.mkdirSync(nativeDir, { recursive: true });
        fs.writeFileSync(archivePath, "new-archive");
        // Verify same-directory native path resolution during --version check.
        assert.equal(fs.existsSync(path.join(path.dirname(targetBinaryPath), "ade-darwin-x64.native")), true);
        assert.equal(fs.existsSync(finalPath), false, "final binary stays unpublished until build completes");
      },
    });
    assert.equal(published.binaryPath, finalPath);
    assert.equal(seenStagedPath, stagedPath);
    assert.equal(fs.readFileSync(finalPath, "utf8"), "new-repaired-binary");
    assert.equal(fs.existsSync(stagedPath), false);

    // 2. Old archive + prior binary + --version failure: removes prior binary, cleans up staged
    //    binary, rethrows the version error, and never pairs prior binary with newly written archive.
    await assert.rejects(
      runStaticBinaryStaging({
        target: "darwin-x64",
        outDir: dir,
        binaryName: "ade-darwin-x64",
        build: async (targetBinaryPath) => {
          fs.writeFileSync(targetBinaryPath, "unverified-binary");
          fs.writeFileSync(archivePath, "newer-archive-after-old");
          throw new Error("Static ADE runtime version mismatch: simulated --version failure");
        },
      }),
      /simulated --version failure/,
    );
    assert.equal(fs.existsSync(finalPath), false, "failed --version leaves no final binary");
    assert.equal(fs.existsSync(stagedPath), false, "failed --version removes staged binary");
    assert.deepEqual(runtimeResourceTargets.diffRuntimeArtifacts(dir, ["darwin-x64"]).missing, ["ade-darwin-x64"]);

    // 3. Hard interruption bypassing finally (process.exit(137)): prior final binary is gone before
    //    new archive/staged bytes are written, so finalPath stays absent and diffRuntimeArtifacts flags missing.
    fs.writeFileSync(finalPath, "prior-final-binary");
    fs.writeFileSync(archivePath, "prior-archive");
    const buildStaticUrl = new URL("../apps/ade-cli/scripts/build-static.mjs", import.meta.url).href;
    const child = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import fs from "node:fs"; import path from "node:path"; import { runStaticBinaryStaging } from ${JSON.stringify(buildStaticUrl)};
         await runStaticBinaryStaging({
           target: "darwin-x64",
           outDir: ${JSON.stringify(dir)},
           binaryName: "ade-darwin-x64",
           build: async (targetBinaryPath) => {
             fs.writeFileSync(targetBinaryPath, "half-injected-binary");
             fs.writeFileSync(path.join(${JSON.stringify(dir)}, "ade-darwin-x64.native.tar.gz"), "new-archive");
             process.exit(137);
           },
         });`,
      ],
      { encoding: "utf8" },
    );
    assert.equal(child.status, 137);
    assert.equal(fs.existsSync(finalPath), false, "hard kill leaves no final binary");
    assert.equal(fs.existsSync(stagedPath), true, "hard kill bypassed finally, leaving only non-final staging file");
    assert.deepEqual(runtimeResourceTargets.diffRuntimeArtifacts(dir, ["darwin-x64"]).missing, ["ade-darwin-x64"]);

    // 4. Non-Intel targets bypass staging and write directly to the final path unchanged.
    const armPath = path.join(dir, "ade-darwin-arm64");
    let armTargetPath = null;
    await runStaticBinaryStaging({
      target: "darwin-arm64",
      outDir: dir,
      binaryName: "ade-darwin-arm64",
      build: async (targetBinaryPath) => {
        armTargetPath = targetBinaryPath;
        fs.writeFileSync(targetBinaryPath, "arm64-binary");
      },
    });
    assert.equal(armTargetPath, armPath);
    assert.equal(fs.readFileSync(armPath, "utf8"), "arm64-binary");
    assert.equal(fs.existsSync(path.join(dir, ".ade-darwin-arm64.staging")), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("only a dev install on glibc Linux x64 drops agent CLI builds, and never through a link", (t) => {
  const dev = { env: {}, platform: "linux", arch: "x64", glibc: "2.36", cpuInfo: "flags : sse avx2 bmi" };
  assert.equal(reasonToKeepAll(dev), null);
  for (const change of [
    { platform: "win32" },
    { platform: "darwin" },
    { arch: "arm64" },
    { glibc: null },
    { cpuInfo: "flags : sse avx" },
    { env: { CI: "true" } },
    { env: { ADE_RELEASE_TAG: "v1.2.3" } },
    { env: { ADE_PACKAGE_CHANNEL: "beta" } },
    { env: { NPM_CONFIG_LIBC: "musl" } },
    { env: { npm_config_dry_run: "true" } },
    { env: { npm_config_package_lock_only: "true" } },
  ]) assert.notEqual(reasonToKeepAll({ ...dev, ...change }), null, JSON.stringify(change));

  const repoRoot = tempDir("ade-slim-");
  t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));
  const desktop = path.join(repoRoot, "apps", "desktop", "node_modules");
  const install = (name, binary) => {
    const file = path.join(desktop, name, "bin", "opencode");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(path.join(desktop, name, "package.json"), JSON.stringify({ version: "1.0.0" }));
    fs.writeFileSync(file, binary, { mode: 0o755 });
  };
  const unused = "@opencode/cli-linux-x64-musl";
  install(unused, "musl");
  // The CLI's modules are a link to this same tree, as a shared checkout's are.
  fs.mkdirSync(path.join(repoRoot, "apps", "ade-cli"), { recursive: true });
  fs.symlinkSync(desktop, path.join(repoRoot, "apps", "ade-cli", "node_modules"), process.platform === "win32" ? "junction" : "dir");
  const run = () => slimDevNodeModules({ repoRoot, host: dev, log: () => {} }).removed;

  assert.deepEqual(run(), [], "the build in use is not installed");
  install("@opencode/cli-linux-x64", "");
  assert.deepEqual(run(), [], "the build in use is empty");
  if (process.platform === "win32") return;
  install("@opencode/cli-linux-x64", "glibc");
  assert.deepEqual(run(), [`apps/desktop: ${unused}`]);
  assert.equal(fs.existsSync(path.join(desktop, "@opencode", "cli-linux-x64", "bin", "opencode")), true);

  // With its own modules, the CLI shares a large binary only when it is the same.
  const cli = path.join(repoRoot, "apps", "ade-cli", "node_modules");
  fs.unlinkSync(cli);
  install("@opencode/cli-linux-x64", Buffer.alloc(5 * 1024 * 1024, 1));
  fs.cpSync(desktop, cli, { recursive: true });
  const [ours, theirs] = [desktop, cli].map((root) => path.join(root, "@opencode", "cli-linux-x64", "bin", "opencode"));
  const link = () => slimDevNodeModules({ repoRoot, host: dev, log: () => {} }).linked;
  fs.writeFileSync(theirs, Buffer.alloc(5 * 1024 * 1024, 2));
  assert.equal(link(), 0);
  fs.copyFileSync(ours, theirs);
  assert.equal(link(), 1);
  assert.equal(fs.statSync(ours).ino, fs.statSync(theirs).ino);
});
