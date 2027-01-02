/**
 * DAEX Verify in the browser preview. Made-up repositories, people and bugs only.
 *
 * `?mockVerify=<state>` turns it on, for `window.ade.verify` and `adeCloud.accountCall` alike:
 *  - `new`: GitHub is connected and no repository is set up (with 30+ repos to verify fast search).
 *  - `working`: a review is running, and finished ones have bugs of every kind.
 *  - `clean`: everything was reviewed and nothing was found.
 *  - `stale`: `working`, and the app was last started before newer commits on main.
 *  - `offline`: the computer of a repository went silent, a test start failed, and GitHub lets no check be written.
 *  - `no-github`: GitHub is not connected. `partial`: `new`, and GitHub stopped answering halfway through its list.
 *  - `failed`: every read fails. `old-server`: the server has no Verify.
 * Every state but `failed` and `old-server` comes with what is around Verify (`browserMockVerifyAround.ts`).
 * What is changed in the page stays until it is loaded again.
 */
import type { AdeCloudAccountCallFn } from "../shared/adeCloud/accountCalls";
import { createVerifyBridge } from "../shared/verify/verifyBridge";
import {
  defaultVerifyRepoConfig, parseVerifyRepoConfig, pendingVerifySteps,
  type VerifyAvailableRepo, type VerifyBootTest, type VerifyEngineStatus, type VerifyEnvironmentProposal, type VerifyFinding, type VerifyHome, type VerifyMachineTarget, type VerifyRepoConfig, type VerifyRepoSummary, type VerifyRun, type VerifyRunDetail,
  type VerifyStepId, type VerifyStepStatus,
} from "../shared/verify/verifyTypes";
import { mockDelay, mockParam } from "./browserMockAndroidUtil";
import { applyBrowserMockAroundVerify } from "./browserMockVerifyAround";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const LOCAL_REPOS = ["pocket-sql/pocket-sql", "kite-ui/kite", "signal-desk/signal-desk", "openroute/openroute"];
const EXTRA_REPOS: VerifyAvailableRepo[] = [
  "northstar-labs/billing-worker",
  "northstar-labs/design-tokens",
  "northstar-labs/mobile-sdk",
  "northstar-labs/status-page",
  "northstar-labs/docs-site",
  "northstar-labs/cli-tools",
  "northstar-labs/auth-gateway",
  "northstar-labs/webhook-relay",
  "northstar-labs/analytics-ingest",
  "northstar-labs/edge-cache",
  "northstar-labs/email-templates",
  "northstar-labs/terraform-infra",
  "northstar-labs/search-indexer",
  "northstar-labs/media-transcoder",
  "northstar-labs/feature-flags",
  "northstar-labs/sdk-python",
  "northstar-labs/sdk-swift",
  "northstar-labs/sdk-go",
  "northstar-labs/sandbox-images",
  "northstar-labs/e2e-fixtures",
  "pocket-sql/pocket-sql-wasm",
  "pocket-sql/pocket-sql-docs",
  "kite-ui/kite-icons",
  "kite-ui/kite-figma-plugin",
  "openroute/openroute-bench",
  "openroute/openroute-tiles",
  "signal-desk/signal-ios",
  "signal-desk/signal-electron",
].map((repo, index) => ({ repo, private: index % 3 === 0, defaultBranch: "main" }));

const ALL_AVAILABLE_REPOS: VerifyAvailableRepo[] = [
  { repo: "kite-ui/kite", private: false, defaultBranch: "main" },
  { repo: "pocket-sql/pocket-sql", private: false, defaultBranch: "main" },
  { repo: "signal-desk/signal-desk", private: true, defaultBranch: "main" },
  { repo: "openroute/openroute", private: true, defaultBranch: "trunk" },
  ...EXTRA_REPOS,
];

const MACHINE: VerifyMachineTarget = { kind: "own_machine", machineKey: "mock-machine" };
const sha = (seed: string) => seed.repeat(40).slice(0, 40);

const DONE: Record<VerifyStepId, string> = {
  snapshot_boot: "Workspace & app ready",
  detectives: "194 files scanned · 7 candidates",
  scientist: "2 proven, 1 confirmed, 4 ruled out",
  judge: "3 findings kept",
  publish: "",
};

/** Steps up to `at`, which is running (or `ends` there); null: all are done. */
function steps(startedAt: number, at: VerifyStepId | null, ends: VerifyStepStatus = "running", detail: string | null = null): VerifyRun["steps"] {
  const all = pendingVerifySteps();
  const stop = at ? all.findIndex((step) => step.id === at) : all.length;
  return all.map((step, index) => {
    const start = startedAt + index * 50_000;
    if (index > stop) return step;
    if (index === stop) return { ...step, status: ends, detail, startedAt: start, endedAt: ends === "running" ? null : start + 20_000 };
    return { ...step, status: "done", detail: DONE[step.id] || null, startedAt: start, endedAt: start + 48_000 };
  });
}

function run(now: number, id: string, fields: Partial<VerifyRun> & Pick<VerifyRun, "repo" | "prNumber" | "prTitle">, minutesAgo: number, chatsNow = 6): VerifyRun {
  const createdAt = now - minutesAgo * MINUTE;
  const startedAt = createdAt + 20_000;
  return {
    id, prUrl: `https://github.com/${fields.repo}/pull/${fields.prNumber}`, author: "ada", isFork: false, headSha: sha("a1b2c3d4"), baseSha: sha("0f1e2d3c"), headRef: "feat/stream-imports", baseRef: "main", trigger: "push", status: "completed",
    steps: steps(startedAt, null),
    chats: [
      { sessionId: `${id}-logic-1`, role: "detective", label: "Logic and data 1/2" },
      { sessionId: `${id}-logic-2`, role: "detective", label: "Logic and data 2/2" },
      { sessionId: `${id}-timing`, role: "detective", label: "Timing and lifecycle" },
      { sessionId: `${id}-callers`, role: "detective", label: "Callers" },
      { sessionId: `${id}-scientist`, role: "scientist", label: "restore.ts:88" },
      { sessionId: `${id}-judge`, role: "judge", label: "Judge" },
    ].slice(0, chatsNow) as VerifyRun["chats"],
    target: MACHINE, machineKey: "mock-machine", laneId: null, rechecks: [],
    publish: { publishedAt: startedAt + 5 * MINUTE, checkRunId: 1, summaryCommentId: null, inlineCount: 0, resolvedThreadCount: 0, checksPermissionMissing: false },
    modelId: "anthropic/claude-sonnet-5-6", creditsMilli: 0, error: null, supersededBy: null, createdAt, startedAt, endedAt: startedAt + 5 * MINUTE, updatedAt: startedAt + 5 * MINUTE,
    ...fields,
  };
}

const PICTURE = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720" viewBox="0 0 320 180"><path fill="#14131c" d="M0 0h320v180H0z"/><rect x="28" y="24" width="264" height="132" rx="10" fill="#1d1b28" stroke="#34304a"/><rect x="44" y="42" width="180" height="14" rx="4" fill="#ef4444" fill-opacity="0.22"/><rect x="52" y="47" width="112" height="4" rx="2" fill="#f87171"/><rect x="44" y="68" width="232" height="7" rx="3" fill="#2d2940"/><rect x="44" y="84" width="194" height="7" rx="3" fill="#2d2940"/><rect x="44" y="108" width="90" height="24" rx="6" fill="#29b385"/></svg>')}`;

const FINDINGS: VerifyFinding[] = [
  {
    id: "restore-empty", tier: "PROVEN", severity: "critical", file: "src/restore.ts", line: 88, endLine: 94, inDiff: true,
    title: "Restoring an empty backup deletes the table",
    explanation: "`restore` drops the table before it reads the file. When the file has no rows, `rows[0]` is undefined, the insert throws, and the table stays deleted.",
    reproScript: { fileName: "daex-verify-restore.test.mjs", content: 'import { open, restore } from "./src/index.js";\nconst db = open();\ndb.run("create table notes (id)");\nawait restore(db, "empty.sql").catch(() => {});\nconsole.log("DAEX_VERIFY_RESULT:", db.has("notes") ? "ok" : "bug");\n', command: "node daex-verify-restore.test.mjs" },
    headOutput: "TypeError: Cannot read properties of undefined (reading 'id')\nDAEX_VERIFY_RESULT: bug", baseOutput: "DAEX_VERIFY_RESULT: ok", githubThreadId: "mock-thread-1", feedback: null,
  },
  {
    id: "import-banner", tier: "PROVEN", severity: "high", file: "src/ui/ImportDialog.tsx", line: 41, inDiff: true,
    title: "The import error stays visible after a successful import",
    explanation: "`setError(null)` moved into the `catch` branch, so an earlier error banner remains visible above the completed import.",
    headOutput: "DAEX_VERIFY_RESULT: bug", baseOutput: "DAEX_VERIFY_RESULT: ok", proofMedia: [{ kind: "image", url: PICTURE, caption: "Completed import still displays the stale error banner" }], feedback: null,
  },
  {
    id: "export-caller", tier: "VERIFIED_STATIC", severity: "medium", file: "src/export.ts", line: 17, inDiff: false,
    title: "`exportAll` still passes the old argument order",
    explanation: "This pull request swapped the arguments of `writeRows`. `exportAll` is not changed by it and now writes the header as a row.", feedback: "helpful",
  },
];

function preserveProofMode(config: VerifyRepoConfig, raw: unknown): VerifyRepoConfig {
  const mode = (raw as { proofMode?: unknown } | null)?.proofMode;
  if (mode === "auto" || mode === "always" || mode === "code_only") {
    return { ...config, proofMode: mode } as VerifyRepoConfig;
  }
  return config;
}

function pageOf(state: string, now: number): { home: VerifyHome; findings: Map<string, VerifyFinding[]> } {
  const findings = new Map<string, VerifyFinding[]>();
  const empty: VerifyHome = {
    repos: [], recentRuns: [], stats: { runsThisMonth: 0, bugsFound: 0, bugsProven: 0, bugsFixed: 0, creditsThisMonthMilli: 0 },
    availableRepos: state === "no-github" ? [] : ALL_AVAILABLE_REPOS,
    cloudRates: { small: 5, medium: 10, large: 25, xlarge: 40, full_vm: 25, mac: 300 }, github: state === "no-github" ? "not_connected" : state === "partial" ? "unavailable" : "ok",
  };
  if (state === "new" || state === "no-github" || state === "partial") return { home: empty, findings };

  const sql = { repo: "pocket-sql/pocket-sql" };
  const kite = { repo: "kite-ui/kite" };
  const offline = state === "offline";
  const runs = state === "clean"
    ? [run(now, "mock-run-clean", { ...sql, prNumber: 74, prTitle: "Say which column has the wrong type" }, 40), run(now, "mock-run-clean-2", { ...kite, prNumber: 209, prTitle: "Add a size prop to Switch", author: "mina" }, 300)]
    : [
      offline
        ? run(now, "mock-run-live", { ...sql, prNumber: 81, prTitle: "Stream large imports", status: "failed", error: "The computer stopped answering.", publish: null, steps: steps(now - 12 * MINUTE, "scientist", "failed") }, 13)
        : run(now, "mock-run-live", { ...sql, prNumber: 81, prTitle: "Stream large imports", status: "running", endedAt: null, publish: null, steps: steps(now - 2 * MINUTE, "scientist", "running", "Testing 4 candidates against base") }, 2, 5),
      run(now, "mock-run-waiting", { ...sql, prNumber: 82, prTitle: "Faster indexes", status: "queued", startedAt: null, endedAt: null, machineKey: null, modelId: null, chats: [], publish: null, steps: pendingVerifySteps(), trigger: "opened" }, 1),
      run(now, "mock-run-bugs", { ...sql, prNumber: 79, prTitle: "Restore from a backup file", headRef: "feat/backup-restore", trigger: "ready_for_review" }, 55),
      run(now, "mock-run-old", {
        ...sql,
        prNumber: 79,
        prTitle: "Restore from a backup file",
        headRef: "feat/backup-restore",
        status: "cancelled",
        error: "A newer commit was pushed.",
        supersededBy: "mock-run-bugs",
        publish: null,
        startedAt: now - 70 * MINUTE,
        endedAt: now - 70 * MINUTE + (2 * 60 + 56) * 1_000,
        // Mirrors real server state where the active step remained `running` with `endedAt: null` when superseded.
        steps: steps(now - 70 * MINUTE, "detectives", "running", "Scanning 194 changed files"),
      }, 71),
      run(now, "mock-run-fork", { ...kite, prNumber: 212, prTitle: "Fix tooltips near the edge", author: "someone-new", isFork: true, trigger: "comment", steps: steps(now - 300 * MINUTE, null).map((step) => step.id === "snapshot_boot" ? { ...step, status: "skipped", detail: "Fork PR · read-only check" } : step) }, 300),
    ];
  for (const entry of runs) entry.bugs = { proven: 0, read: 0 };
  if (state !== "clean") {
    findings.set("mock-run-bugs", FINDINGS);
    const bugs = runs.find((entry) => entry.id === "mock-run-bugs")!;
    bugs.bugs = { proven: 2, read: 1 };
    bugs.publish = { ...bugs.publish!, summaryCommentId: 1, inlineCount: 2, ...(offline ? { checkRunId: null, checksPermissionMissing: true } : {}) };
  }
  const repo = (name: string, open: number, snapshot: VerifyRepoSummary["snapshot"], change: Record<string, unknown> = {}): VerifyRepoSummary => {
    const config = parseVerifyRepoConfig({ enabled: true, ...change }, defaultVerifyRepoConfig(MACHINE));
    if (!config.ok) throw new Error(config.message);
    return { repo: name, config: preserveProofMode(config.value, change), snapshot, lastRun: runs.find((entry) => entry.repo === name) ?? null, openFindings: open, creditsThisMonthMilli: 0, updatedAt: now - 3 * DAY };
  };
  return {
    findings,
    home: {
      ...empty,
      repos: [
        repo(sql.repo, state === "clean" ? 0 : FINDINGS.length, offline
          ? { health: "boot_failed", checkedAt: now - 30 * MINUTE, sha: sha("0f1e2d3c"), detail: "`npm ci` failed.\nnpm error code ERESOLVE" } : { health: state === "stale" ? "stale" : "fresh", checkedAt: now - (state === "stale" ? 9 * DAY : 120 * MINUTE), sha: sha("0f1e2d3c"), detail: null }, {
          proofMode: "auto",
          modelConfig: { modelId: "anthropic/claude-sonnet-5-6" },
          environmentConfig: { mode: "code_and_ui", bootRecipe: { install: ["npm ci"], start: "npm run dev", port: 5173, smoke: [] }, readyCheckUrl: "http://localhost:5173/", verifySecretNames: ["DEMO_API_KEY", "TEST_DATABASE_URL"] },
          memoryRules: [{ id: "intended-old", text: "Intended in src/cli.ts: an unknown flag exits with 0", createdAt: now - 9 * DAY, sourceRunId: "mock-run-gone", sourceFindingId: "old" }],
        }),
        repo(kite.repo, 0, { health: "none", checkedAt: null, sha: null, detail: null }, { proofMode: "auto", trigger: "manual_only", filters: { forkPolicy: "maintainer_trigger" } }),
      ],
      recentRuns: runs,
      availableRepos: ALL_AVAILABLE_REPOS.filter((entry) => entry.repo !== sql.repo && entry.repo !== kite.repo),
      stats: state === "clean" ? { runsThisMonth: 12, bugsFound: 0, bugsProven: 0, bugsFixed: 0, creditsThisMonthMilli: 0 } : { runsThisMonth: 38, bugsFound: 14, bugsProven: 9, bugsFixed: 8, creditsThisMonthMilli: 0 },
    },
  };
}

const PROPOSAL: VerifyEnvironmentProposal = {
  mode: "code_and_ui", bootRecipe: { install: ["npm ci"], start: "npm run dev", port: 5173, smoke: [] }, readyCheckUrl: "http://localhost:5173/",
  verifyMd: "# How to check this project\n\nInstall with `npm ci`, then start it with `npm run dev`. It listens on port 5173.\n",
  evidence: ["package-lock.json: npm installs the dependencies.", "package.json has a `dev` script that runs Vite.", "Vite listens on port 5173."],
};

export function applyBrowserMockVerify(ade: any): void {
  const state = mockParam("mockVerify");
  const page = state ? pageOf(state, Date.now()) : null;
  const previous = ade.adeCloud?.accountCall as AdeCloudAccountCallFn | undefined;
  const fail = (code: string, status: number, message: string) => ({ ok: false as const, code, status, message });
  const missing = () => fail("not_found", 404, "That was not found.");

  const answer = async (call: any): Promise<any> => {
    if (!page || !String(call.call).startsWith("verify")) return previous ? await previous(call) : fail("unavailable", 404, "Not in the preview.");
    await mockDelay(null, 200);
    if (state === "failed") return fail("network", 0, "DAEX couldn't reach your account. Check your connection.");
    const { home, findings } = page;
    if (call.call === "verifyHome") return { ok: true, result: state === "old-server" ? null : structuredClone(call.available === false ? { ...home, availableRepos: [], availableRead: false } : home) };
    const found = home.recentRuns.find((entry) => entry.id === call.runId);
    const saved = home.repos.find((entry) => entry.repo.toLowerCase() === String(call.repo ?? found?.repo).toLowerCase());
    if (call.call === "verifySaveRepo") {
      const parsed = parseVerifyRepoConfig(call.config, saved?.config ?? defaultVerifyRepoConfig(MACHINE));
      if (!parsed.ok) return fail("bad_request", 400, parsed.message);
      const existingProofMode = (saved?.config as { proofMode?: unknown } | undefined)?.proofMode;
      const nextConfig = preserveProofMode(parsed.value, (call.config as { proofMode?: unknown })?.proofMode !== undefined ? call.config : { proofMode: existingProofMode });
      if (saved) saved.config = nextConfig;
      else home.repos.push({ repo: call.repo, config: nextConfig, snapshot: { health: "none", checkedAt: null, sha: null, detail: null }, lastRun: null, openFindings: 0, creditsThisMonthMilli: 0, updatedAt: Date.now() });
      home.availableRepos = home.availableRepos.filter((entry) => entry.repo !== call.repo);
      return { ok: true, result: { repo: call.repo, config: nextConfig } };
    }
    if (call.call === "verifyStart") {
      if (!saved) return missing();
      const made = run(Date.now(), `mock-run-${home.recentRuns.length + 1}`, { repo: saved.repo, prNumber: call.prNumber, prTitle: `Pull request #${call.prNumber}`, trigger: "manual", status: "running", endedAt: null, machineKey: "mock-machine", modelId: saved.config.modelConfig?.modelId ?? "anthropic/claude-sonnet-5-6", publish: null, steps: steps(Date.now(), "detectives", "running", "Scanning 42 changed files") }, 0, 2);
      home.recentRuns.unshift(made);
      saved.lastRun = made;
      return { ok: true, result: { run: made } };
    }
    if (call.call === "verifyDeleteRule") {
      if (!saved) return missing();
      saved.config = { ...saved.config, memoryRules: saved.config.memoryRules.filter((rule) => rule.id !== call.ruleId) };
      return { ok: true, result: { ok: true } };
    }
    if (!found) return missing();
    if (call.call === "verifyRun") return { ok: true, result: structuredClone({ run: found, findings: findings.get(found.id) ?? [], ...(saved ? { proofPolicy: saved.config.proofPolicy } : {}) } satisfies VerifyRunDetail) };
    if (call.call === "verifyCancel") {
      Object.assign(found, { status: "cancelled", error: "Stopped by you.", endedAt: Date.now() });
      return { ok: true, result: { run: found } };
    }
    const finding = findings.get(found.id)?.find((entry) => entry.id === call.findingId);
    if (call.call !== "verifyFeedback" || !finding || !saved) return missing();
    const wasOpen = finding.feedback !== "intended_behavior";
    finding.feedback = call.feedback;
    const change = Number(finding.feedback !== "intended_behavior") - Number(wasOpen);
    if (found.bugs) found.bugs[finding.tier === "PROVEN" ? "proven" : "read"] += change;
    saved.openFindings += change;
    home.stats.bugsFound += change;
    if (finding.tier === "PROVEN") home.stats.bugsProven += change;
    const rules = saved.config.memoryRules.filter((rule) => rule.sourceFindingId !== finding.id);
    saved.config = {
      ...saved.config,
      memoryRules: call.feedback === "intended_behavior"
        ? [...rules, { id: `intended-${finding.id}`, text: `Intended in ${finding.file}: ${call.note ?? finding.title}`, createdAt: Date.now(), sourceRunId: found.id, sourceFindingId: finding.id }] : rules,
    };
    return { ok: true, result: { finding, memoryRules: saved.config.memoryRules } };
  };
  if (page) {
    ade.adeCloud = { ...ade.adeCloud, accountCall: answer };
    const reviewed = page.home.recentRuns.find((entry) => entry.status === "completed");
    applyBrowserMockAroundVerify(ade, LOCAL_REPOS, reviewed ? { run: reviewed, findings: page.findings.get(reviewed.id) ?? [] } : null);
  }

  const status = (): VerifyEngineStatus => {
    const live = page?.home.recentRuns.find((entry) => entry.status === "running");
    return {
      repo: "pocket-sql/pocket-sql", machineKey: "mock-machine", signedIn: true, watching: Boolean(page?.home.repos.length), lastCheckedAt: Date.now() - MINUTE, problem: null,
      running: live ? [{ runId: live.id, prNumber: live.prNumber, step: "scientist", startedAt: live.startedAt ?? live.createdAt }] : [],
    };
  };
  const boot: VerifyBootTest = state === "offline"
    ? { ok: false, detail: "`npm ci` failed.\nnpm error code ERESOLVE", tiers: (["port", "content", "health", "smoke"] as const).map((tier) => ({ tier, status: "skipped", detail: null })) }
    : {
      ok: true, detail: null, tiers: [
        { tier: "port", status: "passed", detail: "The app listens on port 5173." }, { tier: "content", status: "passed", detail: "The first page has content." },
        { tier: "health", status: "passed", detail: "http://localhost:5173/ answered 200." }, { tier: "smoke", status: "skipped", detail: null },
      ],
    };
  ade.verify = createVerifyBridge(answer as AdeCloudAccountCallFn, async (action) => {
    if (state === "failed") throw new Error("The computer did not answer.");
    return await mockDelay(action === "getStatus" ? status() : action === "detectEnvironment" ? PROPOSAL : action === "testBoot" ? boot : { ok: true }, action === "testBoot" ? 1_200 : 180) as never;
  });
}
