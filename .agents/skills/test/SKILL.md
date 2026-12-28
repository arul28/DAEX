---
name: test
description: >-
  Validate the local change before publication. Check parity, logging and
  affected contracts, prune dead tests and add coverage only for a critical
  gap. Run focused checks once on the final tree and hand evidence to /ship.
---

# /test — Test Suite Steward

## Before running tests

Check the effective temporary directory in the same shell as the test command.

```bash
node -e "console.log(require('os').tmpdir())"
node scripts/check-test-temp.mjs || exit 1
```

Keep TMPDIR (Windows TEMP and TMP) outside every project and worktree. Use an authorized scratch directory such as `/Volumes/Dev/scratch/<lane>/tmp` on the Dev drive. When writes are confined to the checkout, use isolated CI. Never bypass the check.

A lane path may resolve to the parent repository. Create fixtures with `fs.mkdtempSync` or `fs.promises.mkdtemp` and keep the original directory for cleanup. Never recursively delete paths from a registry, command output, environment variable or inferred parent. To simulate a missing project, rename the fixture you created.

## Linux desktop evidence

Classify Linux desktop and headless separately. Run existing focused tests once
and rely on CI for the full matrix; for OS-sensitive changes use the real-Linux
evidence matrix in `docs/development/linux-support.md` and report any missing
host, architecture, display, package or cross-device proof. Xvfb/container
smoke does not prove a native desktop session or installed package lifecycle.


You are the test steward for DAEX. In the dev loop you run after `/quality`, before `/ship`.

**Your job is NOT "add tests for the new code."** It is to leave the test suite *more truthful and smaller* whenever possible. New tests are a last step, not the goal.

The suite has bloated for three reasons. You exist to fight all three:

1. **Dead tests linger** after features are ripped out or refactored.
2. **One feature is fractured across many tiny test files** instead of tested as a feature.
3. **Trivial / over-mocked / always-passing tests** are added that catch nothing.

Every run does three passes in this order: **PRUNE → CONSOLIDATE → ADD**. You may finish at any pass — adding is optional.

**Consume the `/quality` result.** In the dev loop, require a clean review
and an empty gate. Resolve any blocker and review the fix before continuing.
A standalone test run without a quality handoff can verify behavior, but
cannot certify readiness for publication.

Take two inputs from the quality summary: the **"For /test" list** (CI failures
caused by the test itself, and coverage gaps) and the **accepted correctness
findings**. A fixed bug does not earn a test by default. For each correctness
finding, decide in this order and stop at the first match:

1. **Already caught.** An existing test fails on the pre-fix code. Name it.
   Nothing to add.
2. **Almost caught.** An existing test covers the same contract but misses this
   input. Add a row to its `it.each` table or an assertion to it.
3. **Genuine behavior gap.** No test covers the contract, and the contract is
   behavior a caller or user depends on. Add one test through the public seam
   that fails on the pre-fix code.
4. **No test.** The fix is structural, visual, a one-off typo, or only
   testable by pinning the implementation. Record why in one line.

Name each finding individually in the summary with its outcome; a count such
as "5 findings covered" is not enough.

Handle the rest of the "For /test" list too:

- **CI failures caused by a test.** In Pass 1, decide whether the test is
  right. If it pins implementation (Test value rules), rewrite or delete it.
  If it tests real behavior and the code is right, fix the test's setup. Never
  bend product code to fit a change-detector test.
- **Coverage gaps from `/quality`.** Take each one through the same four-step
  order as a correctness finding, in Pass 3.

List both groups in the summary with their outcome. No quality result available → derive
the findings from the diff and say that quality evidence was unavailable.

**Prove the regression is covered.** Take the most plausible failure from
the review through the real boundary. Compare pre-fix and corrected behavior
using a focused test, a static invariant or direct evidence. When relevant,
try a late completion, retry or state change and check what the downstream
caller observes. Explain any unverified path. Avoid tests that only repeat
a mock's answer. Run focused checks on the final change under **Verification**.

---

## Test value rules (apply to every test you add, keep, or edit)

CI (`node scripts/check-test-hygiene.mjs`) mechanically ratchets and blocks new:
1. `no-source-file-read` — reading `.ts`/`.tsx`/`.swift`/`.css`/`.github/*.yml` via `readFileSync`/`readFile` to assert on code text;
2. `no-over-mocked-test` — files where `vi.mock(` count exceeds `expect(` count;
3. `no-dom-render-test` — `@vitest-environment jsdom`/`happy-dom`, `@testing-library/react`, `renderToStaticMarkup`, or `renderToString` tests;
4. `no-wall-clock-sleep` — wall-clock `setTimeout` promise sleeps or `sleep(` waits in tests;
5. `no-skipped-test` — committed `it.skip`/`test.skip`/`describe.skip`/`it.todo`/`test.todo`/`.only` blocks (use `skipIf` only for real OS/capability gates);
6. `no-tsx-test-file` — React component render suites (`*.test.tsx`);
7. `no-splinter-test-file` — 1–2 test splinter files instead of extending an existing contract suite;
8. `no-kitchen-sink-test` — bloated `>1,500`-line test files;
9. `no-ios-ui-or-sleep-test` — SwiftUI hosting/presentation tests or `Task.sleep`/`Thread.sleep` waits in `apps/ios/ADETests`.

**Decision order (stop at the first match):**
1. **10ms static invariant first:** If the bug class is structural (missing schema bump, missing wiring, forbidden import, bundle mismatch), enforce it in `scripts/check-repo-invariants.mjs` or ESLint — zero runtime cost and 100% coverage forever.
2. **Upgraded/dirty-state or real-seam contract test:** Add or extend a test ONLY if it guards one of the six critical classes below through the public seam — and for persistence/schema/config changes, exercise *yesterday's upgraded user state*, not just a pristine empty DB.
3. **Zero new tests (default):** Decline PR review-bot (CodeRabbit/Greptile) or agent requests to add unit tests outside those six classes in one line: `"No test: <reason>; validated by <how>."`

In addition, enforce this bright-line **Allowed vs. Never write these** split:

### Never write these (remove them from affected tests)
- **UI / React / DOM / jsdom / SwiftUI presentation tests:** component render tests (`*.test.tsx`), `fireEvent`/`screen.getByText`/`querySelector`, layout/geometry/CSS/Tailwind/theme/icon/SVG/animation/modal/popover/card tests, or SwiftUI `*PresentationTests` / `*RedesignTests` / widget layout tests. Verify UI visually in the running app instead.
- **Copy / formatting / display-label / prompt-prose pins:** exact error wording, titles, badges, status pills, relative dates, byte/cost/duration formatters, CLI `--text` help/output phrasing, or system prompt prose.
- **Trivial JS/Swift logic & type-checkable shapes:** pure array/string/map helpers, sorting/filtering/slugging, constants/enum/catalog existence, default objects, trivial store selectors/reducers, or `toBeDefined()` checks TypeScript/Swift already guarantee.
- **Over-mocked mock-echo & implementation-pinning tests:** tests mocking every collaborator to assert `expect(mock).toHaveBeenCalledWith(...)` call order/args, echoing stub return values, pinning one-off past bug instances, or duplicating a service test through preload/renderer/CLI wrappers.
- **Slow, timer-heavy, or flaky tests:** wall-clock sleeps, debounce/stopwatch/polling choreography, real-clock backoff timing, or env-gated/dormant suites that CI never executes.

### Allowed (ONLY when a bug would be silent, severe, and hard to catch live)
- **Default is zero new tests.** Add a test only when it directly guards one of these six critical paths through the public seam, after validating the change in the running app/CLI:
  1. **Security & privacy boundaries:** secret/PII scrubbing, auth/OAuth/DPoP/pairing crypto, command/shell/deeplink injection, path traversal/containment, approval/sandbox containment, webhook HMAC, XSS sanitization.
  2. **Data loss, persistence, migrations & CRDT/sync integrity:** SQLite/cr-sqlite migrations, rebuild recovery, CRDT merge/chunking/framing, destructive delete/archive/stash safety.
  3. **Billing, usage limits, quotas & account authority:** credit/ledger accounting, budget caps, cloud sizing/refusal/rollback, account erasure, rate limits.
  4. **Concurrency / process-lifecycle races & wire/IPC contracts:** daemon supervision, process-tree kill guards, singleton/file locks, multi-brain/runtime recovery, JSON-RPC / SDK wire protocols, mobile↔host backward compatibility.
  5. **Genuine cross-platform OS seams:** real Windows/macOS/Linux behavior differences (named pipes, drive letters/UNC/case sensitivity, PowerShell quoting, service managers, POSIX permissions) — never copy or UI tests that merely mention an OS.
  6. **CI / build / release / repo gates:** packaging/archive verification, license checks, hygiene/invariant scripts, analytics privacy allowlists.
- **One contract, one owner:** extend an existing contract test or `it.each` table rather than creating a sibling file; never add a test-only production seam; never let a single file bloat into a kitchen-sink suite (>1,500 lines is a split/prune smell).
- **Prove it fails:** break the behavior, confirm the new test fails, then restore. Decline non-critical review/bot test requests in one line:
  `"No test: <reason>; validated by <how>."`

End-to-end and DOM tests are not a replacement for these. The best tests in this repo are fast, deterministic, node-environment service tests of security boundaries, data integrity, and concurrency races that live runs cannot reliably reach.

---

## Logging and analytics gate (always runs)

`docs/logging.md` is DAEX's ground truth for operational logging and PostHog product analytics. Before Pass 1:

1. Verify `docs/logging.md` exists and read it in full. A missing file is a failed `/test` run, not an optional docs gap.
2. Review the entire branch diff for meaningful new user decisions, successful mutations, coarse workflow outcomes, screens, or product-level failure categories on desktop, runtime/API, hosted web, native iOS, and the public site.
3. For applicable behavior, verify it is captured at the durable owner boundary using the existing closed taxonomy, sanitizers, consent path, deduplication, and hard local budgets. Prefer `ade_feature_used` plus coarse properties over a new top-level event. High-frequency reads, renders, polling, streaming, terminal bytes, progress, and retries must be aggregated locally or left untracked.
4. If the change is not analytics-applicable, record the concrete reason in the summary. "No analytics changes" without inspecting the behavior is not sufficient.
5. When the analytics contract changes, update `docs/logging.md`, the relevant allowlists and boundary tests, and `scripts/posthog/dashboard-spec.mjs` when a dashboard depends on the change. Validate the provisioner spec and tests.
6. Confirm no personal PostHog key, public token value, arbitrary user content, raw identifier, path, URL, log message, error message, or recording can enter the diff or outgoing payload.
7. Confirm the change does not increase a global analytics ceiling merely to accommodate a new call site. State the worst-case event volume and the tighter event/key/deduplication limit that contains it.
8. For `apps/web`, preserve direct browser-to-PostHog capture. Do not add Vercel Functions, Edge Functions, Web Analytics, log drains, or a proxy for product events; Preview and Development should remain unconfigured so internal traffic does not consume quota.

The gate applies even when the branch's main purpose is unrelated to analytics. Future agents should leave DAEX with broad, decision-useful coverage and a small, predictable event budget.

### Error tracking (Sentry) gate (always runs)

`docs/logging.md`, "Error tracking (Sentry)", is the ground truth. For the whole branch diff:

1. **New failure paths report.** Every new `catch` that recovers silently, returns a fallback (`null`, `[]`, a default), or turns an error into a status must either call `captureError` / `captureProblem` (`apps/desktop/src/shared/sentry/capture.ts`; Swift `CrashReporting.capture`) or log it with `logger.warn` / `logger.error` so the log bridge carries it. An expected outcome (user cancel, not-installed, offline) is the one exception, and the summary names it. Grep the diff for `catch {`, `catch (_`, `.catch(() =>`, `try?`, and `?? []` after an await.
2. **New surfaces and processes are wired.** A new Electron window or preload, a new forked worker, a new runtime process, a new Worker or Durable Object, or a new app target: confirm it reports to the right project (the table in `docs/logging.md`), or record why it does not. A forked worker reports through its parent; do not load an SDK into it.
3. **Grouping and budget.** New capture calls set a `fingerprint` that names the failure, so repeats are one issue. A call site that can fire per keystroke, frame, poll or streamed event must not capture per occurrence; capture the first and aggregate. Never raise the limits in `shared/sentry/guardrails.ts` to fit a call site.
4. **Nothing forbidden crosses.** No prompt, transcript, model output, file content, diff, terminal output or secret in `extra`, tags, messages or breadcrumbs. New field names that carry such content are added to `CONTENT_KEY` in `shared/sentry/scrub.ts`; new secret shapes to its patterns (and to `apps/worker-common/src/sentryScrub.ts` for the Workers and the iOS `ADECrashScrubber`).
5. **Release plumbing.** A new bundle, entry point or deploy target gets source maps uploaded under the shared release name, maps never ship, and the upload never fails the release.
6. **Prove one path.** For a new capture site, run it once with `ADE_SENTRY_DEV=1` and confirm the issue with `sentry issue list ade-app/<project> --query "environment:development" --period 1h`, then resolve or delete the test issue. When that is not possible (no packaged runtime, no display), say so.
7. **Update the doc** when a project, surface, capture category, scrub rule or budget changes.

---

## Execution Mode: Autonomous

Run end-to-end without user interaction. Do not ask, pause, or request clarification — make judgment calls and note assumptions in the final summary. Stop only on a fatal blocker (e.g. cannot determine the changed feature at all).

The lead owns test selection and the final combined checks. After inspecting
the diff, parallelize disjoint parity work when it helps. Keep related edits
with one owner. Follow `AGENTS.md` and the user's limits. Every delegated
brief must include "Do not start subagents. Do all the work yourself."
Keep all work in this lane.

**Arguments:** `$ARGUMENTS` — optional feature hint plus optional
`--base <ref>` (for example `/test prs --base codex/stack-parent`). If the
feature hint is empty, infer it from `git diff "$TEST_REVIEW_BASE" --name-only`
**plus `git status --short`** (the latter catches new untracked test/source files
that the tracked diff omits).

### Review scope (ordinary and stacked PRs)

Resolve the review base once before Pass 1. Use the same precedence and
normalization as `/quality`: explicit `--base`, existing PR `baseRefName`, the
current parent from `gh stack view --json`, trusted `ADE_REVIEW_BASE_REF`, then
`main`. Normalize `refs/heads/`, `refs/remotes/origin/`, `origin/`, and plain
branch spellings to a validated plain name. Reject other remotes, symbolic refs,
revision syntax, or anything failing `git check-ref-format --branch`.

Do not stop after an existing PR supplies `baseRefName`; still query `gh stack
view --json`. Set `TEST_EXACT_BASE=true` when the current branch is in that
stack (including a bottom layer targeting `main`) or when the PR targets a
non-default branch. Only an ordinary unstacked PR targeting the repository
default branch retains merge-base behavior. PR and stack parent names/SHAs must
agree when both exist.

```bash
# TEST_BASE_REF is the validated, normalized plain branch name selected above.
# TEST_EXACT_BASE is true for --base, stack metadata/trusted state, a
# non-default PR base, or a PR confirmed in gh-stack.
git check-ref-format --branch "$TEST_BASE_REF" || exit 1
git fetch origin "+refs/heads/${TEST_BASE_REF}:refs/remotes/origin/${TEST_BASE_REF}" || exit 1
TEST_BASE_SHA=$(git rev-parse --verify "refs/remotes/origin/$TEST_BASE_REF^{commit}") || exit 1
if [ "$TEST_EXACT_BASE" = true ]; then
  git merge-base --is-ancestor "$TEST_BASE_SHA" HEAD || {
    echo "stack-coordinator-sync-required: direct parent is not an ancestor of HEAD"
    exit 1
  }
  TEST_REVIEW_BASE="$TEST_BASE_SHA"
else
  TEST_REVIEW_BASE=$(git merge-base HEAD "$TEST_BASE_SHA") || exit 1
fi
```

Every pass below uses `TEST_REVIEW_BASE`. It must be the current stack entry's
direct parent. When stack metadata is available, require its parent SHA to
equal `TEST_BASE_SHA`; a branch-name match is insufficient. Record parent
branch/SHA, merge-base, exact tested head SHA and
tree SHA, test-evidence SHA, status, and proof links in the summary. Any commit,
rebase, branch change, or lower-parent movement invalidates that evidence and
all evidence above it. A missing or unfetchable parent is a blocker, not
permission to fall back to `main`.

### Host parity and evidence binding

Classify affected behavior across **Windows**, **macOS**, **Linux/headless**,
**iOS**, and **hosted web**. Mark each host applicable, capability-blocked, or
not applicable with a concrete reason; do not use one desktop run as proof for
the matrix.

**Another machine before "unverified".** This machine's OS is not a reason to
leave a host unproven. Before you record a host as unverified, external proof
or waiting on the owner, list the account's machines and devices (`daex
machines list --projects --capabilities --text`, `daex devices --text`). On a
`healthy` own computer that has this project and `checks: auto`, run a normal
`--machine` shell check directly and say what ran where; ask first (`daex chat
ask`, naming the machine and why) only when a shell check hits a
`busy`/low-resource machine, `checks: ask`, `--clone`, heavy work, or opens
windows there (skills **daex-cli-control-plane**, **daex-computer-use**). For
iPhone/Android device checks, use DAEX's device commands (`daex apple`, `daex
android`) and keep the person's saved computer: when load alone blocks a saved
device (`device_pick_cooling` / `answerWait.state = cooling`), do **not**
re-ask, reopen a picker, or switch on your own — tell the person once that you
will wait and continue other work while DAEX wakes the chat. Leave for the
person only what needs their hands (a keypress no DAEX surface can make, such
as a global shortcut on a Mac; a permission or password prompt; a clean-host
install), as a short concrete list. The evidence rules below apply to that run
unchanged.

**Windows parity gate (applies to every run).** Windows parity is a default
requirement for all new code, so **Windows starts as applicable** and only a
concrete, stated reason moves it to capability-blocked or not-applicable. "The
diff does not look platform-specific" is not a reason. If any behavior on this
branch cannot work on Windows, **halt this skill and ask the human** — do not
write a test that pins the Windows shortfall as intended, and do not mark the
run complete with a Windows caveat. Present, per item:

1. the exact capability that cannot work and the OS-level reason;
2. whether macOS/Linux keep it;
3. the three options — **hidden** (absent on Windows), **disabled with a reason
   shown** (visible, inert, explained), **removed** (deleted from the Windows
   build) — with your recommendation.

Hidden and disabled are different user experiences; the human picks per item.
Once the human decides, the decision itself needs coverage: a test that pins the
gate (capability reported blocked, control hidden, surface absent) and a test
that proves the platforms keeping the capability still have it.
`../quality/references/windows-quirks.md` lists the failure classes worth
targeting. GUI proof requires both (1) direct UI observation and (2) an
independent corroborating log, database, process, IPC, or network signal. Bind
every artifact/link to the exact tested commit SHA and content-tree SHA. A new
commit or rebase makes prior GUI and Computer Use evidence stale even when the
visible diff looks unrelated.

---

## Pass 1: PRUNE (always runs)

Goal: delete tests that no longer earn their place. Verify before each delete.

Scope the suite work below to the affected contracts, including any
regression found by `/quality`. Look across directories for public callers
and existing coverage. Keep unrelated cleanup separate. In that scope,
remove tests that match **Never write these** after verifying the behavior
has no meaningful coverage to preserve. Keep tests that guard a critical
path and fix any dependence on the machine.

### 1a. Orphaned tests — sibling source is gone

Check tests that covered moved or removed code. A missing same-name
source file is a clue. Trace the public contract, imported symbols and
any callers of the test file. Remove a file only when the behavior it
verified is gone or fully covered elsewhere.

### 1b. Skip / todo / only — committed bit-rot

- `it.skip(...)` / `test.skip(...)` / `it.todo(...)` / `it.only(...)` left in committed code → delete the block (or remove the marker if the test is actually live and someone forgot).
- Exception: `it.skipIf(...)` is conditional on env (FTS, CRSqlite, OS) — leave it.

For each `.skip` you find, check whether the underlying feature still exists. If gone, delete the block. If alive but skipped, that's a bug — either re-enable or delete with a one-line note in the summary.

### 1c. Anti-pattern tests — pass even when broken

Inspect the affected tests for these patterns.

- `expect(true).toBe(true)` and equivalents — delete the test or rewrite to assert what the comment claims.
- Test bodies with zero `expect(...)` — delete or fix.
- `if (!x) return` inside a test body → silent pass when setup fails. Replace with `expect(x, "setup precondition").toBeTruthy()`.
- A test file where `vi.mock(` count > `expect(` count — over-mocked; the test is mostly fixture. Either trim mocks or delete.
- `expect(x).toBeDefined()` / `toBeTruthy()` on a value just constructed two lines above — TS already proves this. Replace with a real behavioral assertion or delete.
- `await Promise.resolve()` immediately followed by `expect(...)` with no real async work in between — fake-async. Verify the test actually exercises the async path; if not, delete.
- Tests that break the **Test value rules**: source-file reads for code text, CSS class / pixel / SVG / exact-copy pins, "removed X stays removed", mock echo. Rewrite as a behavior test through the public seam, or delete.
- `regression:` / `no longer` tests in the touched folder that pin one past bug instance. Keep only the ones that test a general contract; fold near-duplicates into an `it.each`.

### 1d. Trivial-assertion files

Spot files where 20+ tests assert constants exist, enum keys are defined, or formatters return strings starting with `#`. Collapse to 1–2 parameterized cases or delete.

### 1e. Render-only React tests

`*.test.tsx` that only `render()` then `getByText` with no interaction or behavior — brittle, low signal. Delete or rewrite as a behavior test.

**At end of Pass 1:** record what was deleted (file + reason) for the summary. Deleting a test file cannot break another test unless something imports from it: `rg` for imports of each deleted path, and run only the files that import it. Do not run a shard.

---

## Pass 2: CONSOLIDATE

Goal: reduce "many small files for one feature" into feature-level suites.

### 2a. Map the feature folder

For the feature touched by this branch, list every `*.test.*` file in the same service folder. Count `it(` blocks per file.

### 2b. Consolidation triggers

Merge files into one feature suite when ANY of these holds:

- A folder has **>5 test files averaging <15 cases each**.
- Two test files cover the same module from different angles (e.g. `prService.test.ts` + `prService.mergeContext.test.ts`).
- A test file exists for a single internal helper that is only used by one parent module — fold it into the parent's test file.

When merging: keep the assertions that test public contracts, drop ones that re-test internal helpers already covered, name the result after the feature (`prService.test.ts`, not `prService.minorThing.test.ts`).

### 2c. Hard rule — no new sibling files

When Pass 3 wants to add tests, you MUST extend the largest existing test file in the feature folder if one covers the same module. Create a new file ONLY if no existing file covers the module.

### 2d. Anti-fragmentation budget per folder

A feature folder gets ONE test file per major contract. Use this budget:

| Folder size (source files) | Max test files |
|---|---|
| 1–5 source files | 1 test file |
| 6–15 source files | up to 3 test files (only if contracts genuinely diverge) |
| 16+ source files | up to 1 test file per major subsystem (read the README.md "Source file map") |

**If you exceed budget**, you MUST consolidate before finishing — do not leave the folder over budget. Naming pattern:
- `{service}.test.ts` — top-level service contract
- `{service}{Subsystem}.test.ts` — only if Subsystem is a distinct contract (e.g. `prGithubStack.test.ts`, `ctoWorkerLifecycle.test.ts`)

Forbidden naming patterns (these are fragmentation signals):
- `{service}.{minorThing}.test.ts` — folds a minor concern into its own file. Merge into `{service}.test.ts`.
- `{helper}.test.ts` for a helper used by only one parent — fold into the parent's test file.

---

## Pass 3: ADD (only if needed)

Goal: prove the feature's **public contract**. Not its internals. Write the
failure modes first (see **Test value rules**), then the tests.

### 3a. What to test (only when Pass 3 is actually warranted — most branches skip Pass 3)

Do NOT add tests merely because a branch added a new exported function, React component, IPC wrapper, CLI flag, or state helper. Add a test ONLY when the change introduces or alters one of the six **Allowed** critical-path contracts above AND no existing test already catches a break:
- Security/privacy boundary → one test proving the unsafe/secret input is rejected or redacted.
- Data loss / migration / CRDT sync invariant → one test proving the corrupt/concurrent/crash path preserves user data.
- Billing / quota / account isolation invariant → one test proving spend/limits/account separation hold under the edge case.
- Concurrency / process-lifecycle race or wire/IPC compatibility contract → one deterministic test (events/promises, zero wall-clock sleeps) through the public seam.

### 3b. Hard caps (override only with a one-line justification in the summary)

- **Max 1 new test file per feature.** Prefer extending an existing file. If extending would push that file past 300 `it(` blocks, that file itself needs consolidation review — flag it but still extend.
- **Max 2 new `it(` blocks total** for the whole branch, and only for a critical path (see **Test value rules**). If you want more, you are testing internals. An `it.each` row added to an existing table does not count.
- **Name the critical path for each new test.** The summary names, for each new test, the critical path it guards and the failure that turns it red. A test without both does not go in.
- **Min 3 meaningful assertions per test** (not `toBeDefined` × 3).
- **No test of a private/internal helper** unless it has non-obvious branching that the public API can't easily reach.
- **No render-only React tests.** If the change is purely visual, do not add a test — say so in the summary.
- **Respect the per-folder file budget from Pass 2d.** Adding a new sibling test file to a folder already at budget is forbidden — you MUST extend an existing file instead, even if the fit is imperfect.

### 3c. Patterns

Before writing anything, read 1–2 existing tests in the **same folder** to copy: imports, mocking, setup/teardown, assertion style.

Rules:
- Colocated naming: `{module}.test.ts` next to `{module}.ts`.
- Never mock the module under test.
- Mock only at process boundaries: file system, network, child processes, Electron APIs, IPC.
- Tests must FAIL LOUDLY — assert preconditions explicitly.
- Use `node` environment unless DOM is genuinely required.
- Wait on events, receipts, resolved promises, or fake timers — never on wall-clock sleeps. A test that needs a real `sleep` or a raised timeout to pass is testing a race, not a contract; fix the seam (expose the completion signal) instead of padding the wait. Never depend on the machine (see **No machine-dependent tests**).

### 3d. Prove the failure

Confirm each added or extended case fails for the expected reason on the
broken behavior. Group checks on the corrected code in **Verification**.

### 3e. Run the CLI against a throwaway project

An agent shell carries its own project, lane and chat (`ADE_PROJECT_ROOT`,
`ADE_WORKSPACE_ROOT`, `ADE_LANE_ID`, `ADE_CHAT_SESSION_ID`) and the installed
brain's socket. A `daex` run in a fixture folder uses those, not the fixture, and
writes to the real project (inside another repository it says so once on stderr). Clear them, and give the
fixture its own home, project and socket:

```bash
node scripts/check-test-temp.mjs || exit 1
F="$(node -e 'console.log(require("node:fs").mkdtempSync(require("node:path").join(require("node:os").tmpdir(), "ade-fixture-")))')" || exit 1
S="$F/brain.sock"            # Windows: S=//./pipe/ade-fixture-<lane>
mkdir -p "$F/home" "$F/project" && git -C "$F/project" init -q
fx() {
  env -u ADE_PROJECT_ROOT -u ADE_WORKSPACE_ROOT -u ADE_LANE_ID -u ADE_CHAT_SESSION_ID \
    -u DAEX_PROJECT_ROOT -u DAEX_WORKSPACE_ROOT -u DAEX_LANE_ID -u DAEX_CHAT_SESSION_ID \
    -u DAEX_RPC_SOCKET_PATH -u DAEX_RPC_URL -u DAEX_HOME \
    -u ADE_RPC_SOCKET_PATH -u ADE_RPC_URL ADE_HOME="$F/home" \
    node apps/ade-cli/dist/cli.cjs "$@"   # this lane's build, not the installed daex
}
fx --role cto serve --no-sync --socket "$S" > "$F/brain.log" 2>&1 &   # the brain, in the background
fx --socket "$S" --project-root "$F/project" projects add "$F/project" --text
fx --socket "$S" --project-root "$F/project" lanes list --text
```

- `--socket`, `--role` and `--project-root` go before the command (`serve` also
  takes its own `--socket`, the one it listens on).
- When done, stop that brain by its own PID (check its command line names your
  socket first), then delete `$F`. Never stop a `daex` you did not start.

---

## Parity Passes (4–8)

Coordinate docs, iOS, CLI, published SDK packages and DAEX MCP with the
reviewed change. Defer commit-bound proof until all dependent edits are
in. Collect it during Verification or refresh it there if the commit changed.

**Triage first. The number of agents is not fixed.** Map the changed paths (`git diff "$TEST_REVIEW_BASE" --name-only` plus untracked files) to the surfaces each pass owns, using the trigger paths in each pass below (except Pass 5, which follows the shared-flow rule below):

- **No trigger path changed (Passes 4, 6, 7, 8)** → skip the pass. Record "not applicable — <reason>" in the summary.
- **A small or obvious check (Passes 4, 6, 7, 8)** (one README line, one type field, one renamed flag) → do it yourself in the main loop. Do not start an agent.
- **Real parity work** → use the relevant brief below. Assign reviewers by
  affected contracts and risk. Combine overlapping passes.

**Pass 5 is never skipped as "no trigger path changed", "small", or "already
equal" when a shared flow changed.** Whenever `/quality`'s **Shared-flow
parity** applies (including any change to shared navigation, identity, status,
or entry points — even with **zero** `apps/ios/` or
`apps/desktop/src/renderer/webclient/` files and even when a client column says
**already equal**), or whenever the diff touches `apps/ios/` or
`apps/desktop/src/renderer/webclient/`, Pass 5 runs with its parity review and
fresh same-state proof across desktop, hosted Web, and native iPhone, by an
agent or by you.

Use the following prompts as briefs for yourself or a delegated pass.
Keep documentation, CLI, SDK and mobile changes coordinated where they
depend on each other. Start independent passes together.

---

## Pass 4: DOCS

The internal docs live under `docs/` (do NOT confuse with the public Mintlify site at repo root `docs.json` + `*.mdx`): `docs/README.md` (navigation map), `docs/PRD.md` (product entry point, links every feature), `docs/ARCHITECTURE.md` (system architecture), and `docs/features/<area>/`.

Each `features/<name>/` contains a `README.md` (overview + source file map at top), sometimes with detail `*.md` files.

Review brief for this pass

```
You are the documentation updater for the DAEX project.

Analyze all changes on the current branch vs the resolved review base and update relevant internal
docs under `docs/`. The public Mintlify site (docs.json + root-level .mdx files)
is out of scope **except the SDK tab**: if the branch touches `packages/sdk`,
`packages/chat-ui`, `apps/desktop/src/shared/callerMcpServers.ts`, or the
embedded runtime profile / parent-death watchdog, also update `sdk/*.mdx` and
the SDK entries in `docs.json`. Keep the MCP honesty table aligned across
`sdk/mcp.mdx`, `packages/sdk/README.md`, and `docs/features/sdk/README.md`.
Both npm READMEs must link to https://daex.dev/docs/sdk/overview.
Do not rewrite unrelated Mintlify product pages (chat/, tools/, changelog/, …).

Step 1: Get changed files
  git diff "$TEST_REVIEW_BASE" --name-only
  git diff "$TEST_REVIEW_BASE" --stat | tail -30

Step 2: Map changed source to internal docs

Use the path → doc table in `.agents/skills/context/references/doc-map.md`
(it maps every source area to its README). Also, for the public SDK tab:

| Source | Docs |
|---|---|
| packages/sdk/ | sdk/*.mdx + packages/sdk/README.md + docs/features/sdk/README.md |
| packages/chat-ui/ | sdk/chat-ui.mdx + packages/chat-ui/README.md + docs/features/sdk/README.md |
| apps/desktop/src/shared/callerMcpServers.ts | sdk/mcp.mdx + packages/sdk/README.md + docs/features/sdk/README.md (honesty table) |

Step 3: Update docs in place
- Prefer editing existing docs over creating new ones.
- If a feature gets a genuinely new sub-concept worth its own page, add a new detail doc inside the existing features/<name>/ folder.
- Keep each README.md's "Source file map" section current — it is the primary way an agent orients itself.
- Rewrite prose to reflect current reality (not a changelog of what changed).
- Remove outdated information.
- Do NOT add changelog sections, "Updated on X" notes, or dated markers.

Step 4: Run doc validation
  node scripts/validate-docs.mjs

It checks Mintlify routes and the links in `docs/**/*.md`. It does not
check source file maps, so also self-check:
  - Every features/<name>/README.md still has a "Source file map" section.
  - PRD.md links resolve (grep for broken relative links).

Report what docs were updated and what was changed.
```

---

## Pass 5: Shared-flow & MOBILE parity

Review brief for this pass

```
You are the shared-flow and mobile parity reviewer for the DAEX project.

Analyze all work on the current branch vs the resolved direct review base, including changes
already under review and any fixes made during `/quality`. Verify parity across desktop,
hosted Web, and native iPhone (`apps/ios/`) — even when the diff has zero `apps/ios/` or
`apps/desktop/src/renderer/webclient/` files and even when `/quality` marked a client
`already equal`.

Step 1: Get branch context
  git diff "$TEST_REVIEW_BASE" --name-only
  git diff "$TEST_REVIEW_BASE" --stat | tail -30
  git log "$TEST_REVIEW_BASE"..HEAD --oneline

Step 2: Identify cross-platform and shared-flow changes
- Shared navigation, identity, status, and entry points: settings hierarchy/tabs/
  deeplinks, computer/machine selection and identity, provider/account sign-in
  and status surfaces, and shared entry points across desktop, hosted Web, and
  native iPhone — even with zero Swift or `webclient/` edits.
- Shared contracts: apps/desktop/src/shared/**, preload IPC types, sync payloads,
  PR mobile snapshots, chat/session models, lane summaries, config schemas.
- Desktop behavior with a Web or mobile surface: PR workflows, lanes, Work chat,
  files, sync/multi-device, settings exposed on Web/iOS, model/session controls,
  DAEX Cloud computers.
- Pure desktop-only preferences (e.g. window chrome) are exempt only when no
  shared flow, navigation, identity, status, or entry point is affected.

Step 3: Inspect desktop, hosted Web, and iOS equivalents
- Search `apps/ios/ADE` and `apps/ios/ADETests`, plus shared renderer code and
  `apps/desktop/src/renderer/webclient`, for the affected navigation, model,
  view, adapter, service, or workflow names.
- Distinguish **underlying runtime/auth** (sign-in/credential/account/daemon
  truth) from **reachability/UI** (connection state, discovery/loading, route
  resolution, and rendered controls) on every client. Never treat unreachable,
  offline, loading, or no-computer UI as "signed out", and never treat shared
  runtime/auth code as proof that reachability/UI parity holds.
- Check **connected**, **no computer**, and **offline / reconnect / sleep
  (including no-wake)** states where relevant (e.g., passive inspection of a
  sleeping computer must not silently trigger wake).
- If the branch adds or changes a host/mobile contract, update Swift Codable
  models and iOS tests as needed.
- If the branch touches sync hello features, remote command descriptors, host
  update flows, or any command the DAEX iPhone app invokes, verify the compatibility
  contract: new iOS builds must still connect to older brains in limited mode,
  missing `features.mobileCompatibility` must not fail the handshake, and
  unsupported actions must be gated locally before queue/send.
- If the branch changes user-facing behavior that hosted Web or iOS exposes,
  update the client to match using native controls and existing DAEX patterns.
- If the change is truly single-client (not a shared flow, navigation, identity,
  status, or entry point), explain why in the report.

Step 4: Apply required iOS and hosted Web parity updates
- Keep edits scoped to `apps/ios/` and `apps/desktop/src/renderer/webclient/`
  (or the shared contract when required).
- Prefer existing SwiftUI patterns and native controls.
- Preserve Dynamic Type, VoiceOver labels, and 44x44 tap targets.
- Add or update targeted tests in `apps/ios/ADETests` ONLY for genuine host/mobile wire-decoding, sync/CRR, auth/pairing, or backward-compatibility contracts — never add SwiftUI presentation, layout, badge, or copy-pinning tests.
- For mobile-host compatibility, include tests for both a legacy host that omits
  `mobileCompatibility` and a host/action path that is explicitly unsupported.

Step 5: Validate what you touched (REQUIRED whenever `apps/ios/` changed — GitHub PR CI does NOT build or test iOS)
- GitHub Actions PR CI has zero iOS jobs (only `ios-testflight.yml` archives
  asynchronously after desktop betas). Green PR CI proves nothing about Swift
  changes, and `xcrun swiftc -parse` is syntax-only and NEVER counts as
  validation.
- Whenever the branch touches `apps/ios/`, compile the iOS app with Xcode on a
  Mac (`daex apple` or `xcodebuild build-for-testing` with `-derivedDataPath`
  on `/Volumes/Dev` or the lane's simulator cache) and confirm the build
  succeeds.
- Whenever the diff touches non-UI iOS logic (`Models/`, `Services/`, sync,
  CRR/SQLite, auth/pairing, wire decoding, or `ADETests/`), find and run the
  existing `ADETests` suites that cover the changed logic (not only modified
  test files — e.g. changing `MobileUsageQuotaSnapshot` requires running
  `UsageQuotaAccountDecodingTests`) via `-only-testing:ADETests/<Suite>` with
  `-parallel-testing-enabled NO`, and confirm every required suite **passes**.
  If changed logic spans multiple areas or no narrower suite can be reliably
  identified, run the full `ADETests` target and note any uncovered area in the
  report.
- On Windows or Linux, follow **Another machine before "unverified"**: use
  `daex apple` (keeping the saved Mac and waiting on `device_pick_cooling` /
  `answerWait.state = cooling` rather than re-asking or switching on load) or
  run `--machine` directly on a `healthy` `checks: auto` Mac; only ask when
  shell approval is required or no saved device exists. If no Mac is reachable,
  report Mobile validation as `blocked — iOS changes not compiled on a Mac`,
  never PASS.

Step 6: Judge the screen, then prove it (required across desktop, hosted Web,
and native iPhone for every affected shared flow — including shared navigation,
identity, status, and entry points — even with zero `apps/ios/` or `webclient/`
files and even when marked `already equal`, plus any changed iPhone or Web screen)
- Read `docs/design/visual-language.md`, `docs/design/notices.md`, and the
  `daex-proof-artifacts` skill first (plus
  `docs/features/onboarding-and-settings/settings-map.md` for settings).
- Compare desktop, hosted Web, and native iPhone in the **same state**. Each
  client must show the same facts, identity, status, navigation, and choices
  (sizes, prices, states, actions) in native controls. List anything desktop
  shows that Web or iPhone does not, with the reason (no data source, no flow)
  or fix it.
- Judge the craft, not only the function: the product's logos and icons where
  desktop has them, a clear selected state, motion that responds, short copy
  (a label and a value, not a sentence; no paragraph in a dialog), nothing
  clipped at phone width, large text sizes, or safe areas.
- **Use real navigation** on every client (actual tabs, menus, entry points,
  computer pickers, or deep links as a person reaches them — never a bypassed
  direct route or isolated preview harness that skips navigation, identity
  selection, or entry points).
- Capture **fresh same-state proof** bound to the current commit on debug
  fixtures or test data (never a real account's computers or real keys),
  covering **connected**, **no computer**, and **offline / reconnect / sleep
  (including no-wake)** where relevant, and distinguishing **underlying
  runtime/auth** from **reachability/UI**:
  - **Desktop:** `daex app-control` (skill `daex-app-control`).
  - **Hosted Web:** `ade-web` + `daex-browser` (or hosted webclient via
    `daex-browser`).
  - **Native iPhone:** `daex apple` on the lane's simulator (skill `daex-apple`;
    keep the saved Mac and wait on load instead of re-asking).
- Attach every capture to the proof drawer (`daex proof attach` or surface
  `proof` command), inspect each image (`daex proof review`), and fix what is
  wrong before attaching final proof.
- Any required client or screen you could not reach is reported as
  `NOT PROVEN — <reason>`. It is never reported as done or waived as
  `already equal`.

Report:
- iOS and hosted Web files changed, or "No iOS/Web code changes required"
- Why each desktop/shared change was applicable or not applicable across
  desktop, hosted Web, and native iPhone (separating runtime/auth from
  reachability/UI, and listing states checked)
- Per affected shared flow/screen: proof IDs for desktop, hosted Web, and
  native iPhone (with navigation path and states proved), any parity gaps
  (with reason), or `NOT PROVEN — <reason>`
- Validation run and any environment limitations
```

**Proof & Mac-build gate.** `/test` does not report Mobile / Shared-flow parity
as PASS while:
- any `apps/ios/` edit has not passed an Xcode build on a Mac (plus passing
  `ADETests` suites covering any changed non-UI logic, falling back to full
  `ADETests` when no narrower suite can be identified) — GitHub PR CI does not
  build or test iOS; or
- any affected shared flow (including shared navigation, identity, status, or
  entry points — even with zero `apps/ios/` or `webclient/` files and even when
  marked `already equal`) or any changed iPhone or Web screen lacks fresh
  same-state proof in the proof drawer across **desktop, hosted Web, and native
  iPhone**.

Uncompiled `apps/ios/` changes and failing required `ADETests` stay **blocked**
and `/ship` never merges over them. Missing or `NOT PROVEN` client screens also
go to the summary as **blocked**, and `/ship` does not merge over them unless
the user explicitly accepts each one by name.

---

## Pass 6: CLI parity

The `apps/ade-cli/` package (the `daex` CLI) is the agent-facing surface for
DAEX. Every desktop action should be reachable either through a typed
subcommand (`daex lanes …`, `daex prs …`, `daex chat …`, `daex tests …`,
`daex run …`, `daex proof …`) or through the generic
`daex actions run <domain.action>` registry exposed by
`adeRpcServer.ts`. When a feature branch adds, renames, or removes a desktop
feature, the CLI silently drifts unless someone updates it in the same PR.
This agent closes that gap.

Review brief for this pass

```
You are the DAEX CLI parity reviewer.

The DAEX CLI (`daex`, in apps/ade-cli) is the primary agent-facing interface
to the DAEX desktop app. Its goal is to surface every meaningful action inside
DAEX desktop — either as a typed subcommand or via the generic
`daex actions run <domain.action>` registry. When desktop changes, the CLI
must change with it. Your job is to detect drift on this branch and patch
apps/ade-cli/ so the CLI stays in lockstep with desktop.

Step 1: Get branch context
  git diff "$TEST_REVIEW_BASE" --name-only
  git diff "$TEST_REVIEW_BASE" --stat | tail -30
  git log "$TEST_REVIEW_BASE"..HEAD --oneline

Step 2: Identify CLI-relevant desktop changes
Treat anything under these paths as a candidate for new / changed / removed
CLI surface:
- apps/desktop/src/main/services/**  (each service is a candidate action
  domain — lanes, prs, chat, tests, git, files, automations,
  computerUse, conflicts, history, onboarding, pty, sessions, processes,
  sync, config, cto, ai; the registered domains are in
  apps/desktop/src/main/services/adeActions/domains.ts)
- apps/desktop/src/preload/**  and  apps/desktop/src/shared/**  (IPC and
  shared contracts the CLI ultimately calls through)
- New domains/actions registered with the action registry on either side

Step 3: Map each candidate to the CLI
- Typed subcommands live in apps/ade-cli/src/cli.ts (~45,000 lines), a
  case-based dispatcher. Existing cases include lanes, git-status, prs-list,
  chat-list, tests-runs, proof-list, actions-list, action-result, etc.
  Locate the closest existing case block and either extend it or add a
  sibling case alongside it.
- The RPC + actions-registry surface lives in
  apps/ade-cli/src/adeRpcServer.ts (~11,000 lines), with a no-desktop fallback
  in apps/ade-cli/src/headlessLinearServices.ts. New service actions usually
  need wiring in one or both so `daex actions run <domain.action>` resolves
  them whether or not the desktop socket is up.
- The user-facing inventory lives in apps/ade-cli/README.md under
  "CLI surface (selected)". Keep it accurate whenever a typed command is added,
  renamed, or removed, and flag any agent-facing workflow change in your report
  so the lead / Pass 8 updates the matching
  apps/desktop/resources/agent-skills/daex-*/SKILL.md.

Step 4: Apply auto-fix edits — scoped to apps/ade-cli/ only
- New feature: add a typed subcommand if the desktop feature is a distinct
  user-facing workflow (lane / PR / chat / test / run / proof /
  automation / etc.). If it is just a new low-level service action, ensure
  it is reachable via the actions registry and skip a typed wrapper.
- Renamed or behavior-changed feature: update the existing case to match
  new parameters, IPC names, or output shape. Keep flag names stable when
  possible — flag any breaking renames in the report.
- Removed feature: delete the dead case and any registry wiring. Do NOT
  leave a stub. Drop the corresponding README line.
- Reuse existing patterns: match surrounding cases for argv parsing,
  --text / --json output mode, error formatting, and --lane / --project-root
  argument handling. Do not invent new dispatch styles.

Step 5: Validate locally before reporting
  cd apps/ade-cli && npm run typecheck
  cd apps/ade-cli && npm test

If tests fail in files you did not touch, leave them — Phase 3 handles
test-suite drift. Do not rewrite unrelated tests.

Out of scope:
- Do NOT edit anything under apps/desktop/.
- Do NOT touch docs/ — the docs agent owns that.
- Do NOT refactor unrelated CLI code.

Report:
- apps/ade-cli/ files changed (or "no CLI changes required")
- For each branch change: desktop change → CLI change, or why not applicable
- Any breaking flag / command renames
- typecheck and test results
```

---

## Pass 7: SDK parity (mirror-sync only — never scope expansion)

`packages/sdk` (`@daex-dev/sdk`) and `packages/chat-ui` (`@daex-dev/chat-ui`) are
published npm packages that MIRROR a deliberately small subset of real DAEX.
The SDK's scope is frozen by design: when DAEX changes something the SDK
already mirrors, the SDK must be updated to match in the same PR; when DAEX
adds something new, the SDK does NOT grow to cover it. "Sync what exists,
never add what doesn't" is the whole rule.

Review brief for this pass

```
You are the DAEX SDK parity reviewer.

packages/sdk (@daex-dev/sdk) and packages/chat-ui (@daex-dev/chat-ui) are
published npm packages that mirror a FROZEN subset of real DAEX. Your job:
if this branch touched anything that subset mirrors, update the packages to
match. You must NOT expand the SDK's surface to cover new DAEX features —
scope expansion is a product decision, not a parity fix. If the branch adds
a brand-new capability with no existing SDK mirror, report "not mirrored —
out of SDK scope" and move on.

Step 1: Get branch context
  git diff "$TEST_REVIEW_BASE" --name-only
  git status --short
  git log "$TEST_REVIEW_BASE"..HEAD --oneline

Step 2: The mirrored surfaces (the complete inventory — check each against
the branch diff; most files carry "source of truth" / "mirrored in"
provenance comments at both ends, grep for those markers too):

| Real DAEX source of truth | SDK mirror |
|---|---|
| apps/desktop/src/shared/types/chat.ts — AgentChatEventEnvelope/AgentChatEvent, AgentChatCreateArgs (mcpServers, strictMcpConfig), AgentChatSessionSummary (mcpServers/strictMcpConfig/mcpCapability), AgentChatMcpCapability, AgentChatMcpServerConfig | packages/sdk/src/types.ts (hand-copied subset) + normalizers in client.ts |
| apps/desktop/src/shared/types/personalChats.ts — action list, capability flags, PersonalChatSubscribeEventsArgs/Result | packages/sdk/src/types.ts + personalChats.ts wrapper |
| apps/desktop/src/shared/callerMcpServers.ts — CALLER_MCP_SUPPORT per-provider levels/residuals, validation rules (name charset, URL schemes, caps, reserved names, unsupported transports) | packages/sdk/src/client.ts TSDoc provider table + test/mockRuntime.ts PROVIDER_MCP_VERDICTS (pins claude/pi) |
| apps/ade-cli/src/multiProjectRpcServer.ts — ade/initialize handshake (frozen wire name), protocolVersion, personalChats.call/subscribeEvents/unsubscribeEvents wire shapes, runtime/event notification shape (scope, projectId:null, eventEpoch/gap) | packages/sdk/src/jsonRpc.ts + eventStream.ts + client.ts |
| apps/ade-cli embedded profile contract — `daex runtime run --socket <p> --profile embedded` flags, ADE_EMBEDDED_PARENT_PID, sync-off guarantee, withheld machine-authority methods | packages/sdk/src/sidecar.ts + test/live.integration.test.ts |
| apps/ade-cli/src/lib/trustedWindowsTools.ts — GLOBALROOT alias + canonical/escape checks (byte-identical security logic) | packages/sdk/src/windowsSystemTools.ts |
| apps/desktop/src/shared/types/chat.ts event envelope semantics consumed by the transcript | packages/chat-ui/src/sdkTypes.ts (view contract) + transcript/transcriptRows.ts (port of chatTranscriptRows.ts) |
| Binary release URL scheme / SHA256SUMS layout (apps/ade-cli/scripts/install-runtime.sh, apps/web/api/install.ts) | packages/sdk/src/download.ts |

Step 3: For each mirrored surface the branch touched, apply the matching
update in packages/sdk and/or packages/chat-ui: sync the copied types,
normalizers, tables, TSDoc provider tables, the mock fixture's pinned rows,
and the chat-ui view mapping. Keep both ends' provenance comments accurate.
Additive-optional wire fields the SDK does not consume may be deliberately
skipped — note the decision instead of copying blindly.

Step 4: Versioning — this drives auto-publish. If you changed ANY published
package content (src/, README, LICENSE, package.json), bump BOTH package
versions to the same next patch (or minor for a behavior change) — the two
packages version in lockstep and publish-sdk-packages.yml requires equal
versions. A merge to main with a bumped version auto-publishes; an unbumped
content change is a CI-visible mistake. If you changed nothing, bump
nothing.

Also update the public Mintlify SDK tab (`sdk/*.mdx`, `docs.json` SDK
navigation) so it matches the published contract. npm READMEs must link to
https://daex.dev/docs/sdk/overview. The MCP honesty table in
sdk/mcp.mdx, packages/sdk/README.md, and docs/features/sdk/README.md must
stay aligned (enforced only on Claude).

Step 5: Validate
  npm run typecheck:sdk && npm run test:sdk
  npm run typecheck:chat-ui && npm run test:chat-ui
  cd packages/demo && npm run e2e:preflight   # no live provider turns
  node scripts/validate-docs.mjs              # Mintlify routes, including sdk/*

Out of scope:
- Do NOT add new methods, options, events, or components for new DAEX
  features. Report them as "not mirrored — out of SDK scope".
- Do NOT touch apps/** (other passes own those). Internal docs under
  docs/features/sdk/ are in scope when the mirrored contract changed.
- Do NOT run npm publish or the live token-spending e2e.

Report:
- packages/* files changed (or "no SDK changes required")
- Mintlify `sdk/*.mdx` / `docs.json` updates (or "public docs already current")
- For each branch change: mirrored surface → sync applied, or "not
  mirrored — out of SDK scope", or "not SDK-relevant"
- Version bump decision and reasoning
- typecheck/test/preflight/validate-docs results
```

## Pass 8: DAEX MCP parity

DAEX MCP lets outside agents (claude.ai, Claude desktop, ChatGPT, Grok, Cursor,
VS Code, scripts) use DAEX on every computer of the account
(`docs/features/ade-mcp/README.md`). Its main tool, `daex`, runs the real CLI, so
a feature with CLI commands (Pass 6) is usually reachable already. This pass
decides whether that is enough. Most branches end it in one line: "DAEX MCP:
nothing needed — <reason>".

**Triggers:** a new or changed user-facing capability, a new `daex` command, a
change to chat/lane/PR/machine state an outside agent would read, or anything
under `apps/ade-cli/src/services/remoteMcp/**`. Do it yourself; it rarely
needs an agent.

Answer, in order, and act on each "yes":

1. **Reachable?** Every new command is classified in
   `remoteMcpCommandPolicy.ts` (`/quality` rule 12). Read-only connections get
   the reads.
2. **Is the `daex` tool enough?** Yes, unless outside agents will do this often
   and need named inputs or a trimmed result. Then add a typed tool in
   `remoteMcpTools.ts` (one CLI command, `structuredContent`, a `next` hint),
   and only then.
3. **Does a person watch it?** Status, progress, a PR or CI state, something
   waiting on the person: add or update its MCP App view (`remoteMcpApp/`),
   so the card in the chat app shows it instead of JSON.
4. **Another computer?** The capability works through the tools' `machine`
   input, and refusals name the computer.
5. **Text, skills, and budget.** Tool descriptions (including the `daex` tool's
   orientation/skill pointer), `next` hints, and `initialize` instructions still
   describe the behavior; `apps/desktop/resources/agent-skills/daex-mcp-client/SKILL.md`
   stays in sync with any MCP workflow, tool, or bundled `daex-*` skill-list
   change (and any new/changed CLI workflow updates its matching
   `apps/desktop/resources/agent-skills/daex-*/SKILL.md`); growth is recorded in
   `remoteMcpContextBudget.json`; add an `evals/ade-mcp` case when a new tool
   changes how models choose tools.
6. **Docs.** `docs/features/ade-mcp/README.md` says what changed.

Record the answers in the summary's Parity block. A capability that should
reach DAEX MCP but can't on this branch (it needs a design call, such as a
live card) is listed for the user, not silently skipped.

Wait for every parity agent you started to complete before moving to Verification.

### Windows parity and Computer Use evidence

Every run's summary carries a Windows line (see the **Windows parity gate**
under "Host parity and evidence binding"): either the branch is proven on
Windows, or the human has decided hide / disable / remove for a named
capability, or the run is blocked awaiting that decision.

When the review scope touches paths, processes, executables, local IPC, native
SQLite, startup services, or Computer Use, that line expands into a full Windows
evidence ledger. Use `../quality/references/windows-quirks.md` to pick what to
target — case-insensitive path comparison, process-tree termination, pipe
scoping, file-lock retries, `PATHEXT` resolution, and shell quoting each have a
named helper whose contract a test can pin.

- Before handoff, run the narrow contract tests locally with injectable
  `win32`, `darwin`, and `linux` cases. After publication, `/ship` must verify
  that the Windows-sensitive tests passed on `windows-latest` for the exact
  head before merging or declaring a stack entry ready.
- Prove Stable/Beta service identity, per-user/channel pipe naming and listen
  restrictions, `.exe` and argument-array launch resolution, supervisor
  restart/backoff, runtime readiness and stale-PID diagnostics, and packaged
  SQLite/CRR loading whenever those owners changed.
- For Computer Use, list evidence by capability. Windows may explicitly report
  native screenshot/video/OS GUI control as unavailable; do not treat that as
  evidence that App Control or proof-file ingestion is unavailable. Test those
  platform-neutral paths independently.
- Record external evidence honestly. Installed Stable/Beta coexistence,
  second-account named-pipe denial, reboot/restart recovery, signed/installed
  upgrades, and real GUI captures require the corresponding Windows hosts.
  Attach artifact paths when available and list the missing proof as a blocker
  when it is not. Never replace host proof with a mocked assertion.
- Preserve macOS/Linux parity with parameterized contract tests and the
  existing CI shards. A Windows-specific pass does not waive regression
  coverage for launchd, Unix sockets, or Linux capability degradation.

---

## Verification

Keep the result local. Never open a PR, push or trigger reviews here.
After the relevant passes, review all changes since `qualityReviewedSha`
under the `/quality` delta rules, including untracked files and parity
changes. Apply the same test-value rules to new findings. Commit only the
reviewed lane changes when authorized, before capturing SHA-bound proof.
If the user requested no commit, identify the working-tree changes and
leave the binding open.

1. **Run focused checks once on the combined result.** Include affected
   existing tests, tests edited or added, and importers of deleted files.
   Follow the package commands in `AGENTS.md`. For example,
   `npm --prefix apps/desktop run test -- <file> --single-thread`.
   Reuse results from a parity pass when they cover this exact input.
   CI owns full shards.

2. **Check CI coverage.** Verify that all affected tests match the
   workspace globs and the selection in `scripts/ci/ci-scope.mjs`.
   - `unit-main`: `src/main/**/*.test.{ts,tsx}`
   - `unit-renderer`: `src/renderer/**/*.test.{ts,tsx}`
   - `unit-shared`: `src/shared/**/*.test.{ts,tsx}` and `src/preload/**/*.test.{ts,tsx}`
   - `integration-main`: `src/main/services/__tests__/*.integration.test.{ts,tsx}`

   CLI tests live under `apps/ade-cli/` and use its `vitest.config.ts`.
   If the change falls outside current globs, update the affected
   workspace and CI selection together.

3. **Preflight.** Run affected package typechecks, applicable lint and
   repo gates (`node scripts/validate-docs.mjs`,
   `node scripts/check-repo-invariants.mjs` and
   `node scripts/check-test-hygiene.mjs`). Run independent checks together
   where safe. Aim for under 45 seconds of additional local checks without
   timing out or dropping required verification. Fix failures, review
   the new delta and repeat changed or failed checks. Refresh proof whose
   binding changed.

4. **Hand off evidence.** Record the base and merge-base, exact reviewed
   and tested HEAD and tree, commands and results, proofs and outstanding
   blockers. Check `git status --short` for drift. Recheck any changed inputs
   before claiming readiness. Keep existing PR state and all pending
   feedback for `/ship`. A local pass cannot clear remote checks.

---

## Reference: where tests live & how to run them

**Desktop** (`apps/desktop/`) — Vitest workspace, 4 projects (`unit-main`, `unit-renderer`, `unit-shared`, `integration-main`), `node` env, forks pool, 20s timeout (60s for integration; scaled up on Windows):
- One file: `npm --prefix apps/desktop run test -- <file> --single-thread`
- Use `scripts/ci/ci-scope.mjs` for the current shard plan. CI runs shards.

**DAEX CLI** (`apps/ade-cli/`) — one file: `cd apps/ade-cli && npx vitest run <file>`.

**Web** (`apps/web/`) — marketing site, no tests.

### Feature docs (read for context before adding tests)

Use the path → doc table in `.agents/skills/context/references/doc-map.md`.

Each `README.md` has a "Source file map" and a "gotchas / fragile areas" section. If something is flagged as fragile, that invariant deserves a test.

Cross-cutting: `docs/ARCHITECTURE.md` covers IPC, data plane, build/test/deploy — read when touching preload, `shared/ipc.ts`, or `registerIpc`.

---

## Summary (only output to the user)

Output exactly this — nothing else. No phase-by-phase narration.

```
## /test summary

Feature: <name or "inferred from diff">

Pruned:
- <N> orphaned test files removed: <paths>
- <N> .skip/.todo blocks removed: <file:test name>
- <N> anti-pattern tests fixed/removed: <paths + 1-line reason each>

Consolidated:
- <merged files → resulting file>, or "none"

Added:
- <file :: test name> — guards: <critical path>; turns red when: <failure>
- Or "none — <reason>" (the default)

Quality correctness findings:
- <stable finding name> (`file:line`) — already caught: `<test file> :: <test name>`
- <stable finding name> (`file:line`) — extended: `<test file> :: <test name>` (+<n> it.each rows / assertions)
- <stable finding name> (`file:line`) — gap closed: `<test file> :: <test name>` (fails on pre-fix code: yes)
- <stable finding name> (`file:line`) — no test: <structural | visual | one-off | only implementation-pinnable>
- Or "none — /quality accepted no correctness findings"

From the "For /test" list:
- <failing test file :: name> — <rewritten | deleted | setup fixed> — <reason>
- <coverage gap> — <already caught | extended | gap closed | no test> — <test or reason>
- Or "none"

Local handoff:
- Branch, parent branch/SHA, merge-base, qualityReviewedSha, test-evidence SHA, tree SHA: [...]
- Regression scenario and observed result: [...]
- Existing PR if any, missing evidence and blockers: [...]

Parity:
- Windows: <proven — evidence | capability "<name>" not achievable: <OS reason>; macOS/Linux <keep|lose> it; recommend <hidden|disabled-with-reason|removed> — AWAITING DECISION> — PASS / blocked
- Logging/PostHog: <instrumentation/docs/dashboard changes, or explicit not-applicable reason> — privacy + cost gate PASS / blocked
- Docs: <files updated, or "none required"> — validation PASS / blocked
- Mobile: <iOS files changed, or "none required"> — validation PASS / blocked
- Shared-flow screens (desktop, hosted Web, iPhone): <flow/state — desktop proof id, web proof id, iPhone proof id> per affected shared flow/screen (real navigation; runtime/auth vs reachability/UI), or "not applicable — <reason>"; NOT PROVEN: <client/screen — reason> — PASS / blocked
- CLI: <apps/ade-cli files changed, or "none required"> — typecheck + tests PASS / blocked
- DAEX MCP: <typed tools / views / routing / budget changes, or "nothing needed — <reason>"> — PASS / listed for user
- SDK: <packages/sdk + packages/chat-ui files changed + version bump, or "no mirrored surface touched", with any "not mirrored — out of SDK scope" items listed> — typecheck + tests + preflight PASS / blocked
- Breaking flag/command/slash renames: <list, or "none">

Verification:
- Focused tests, typechecks, lint and repo gates: <commands, outcomes, counts>

Notes / assumptions:
- <anything non-obvious>

Next: /ship  (run /finalize first if you want a full local CI gate before pushing)
```

---

## Completion rules

Mark **failed** if you cannot make a meaningful judgment about what changed.
Mark **partial** if Pass 1 left some tests still failing that you could not fix.
Mark **completed** only if all of:

1. Every change you made (delete, edit, add) leaves the suite green on the affected files.
2. No `.skip`/`.only`/`.todo` introduced.
3. No new test file mocks the module it tests.
4. No new test file relies on `expect(true)`-class no-ops.
5. Every new test file matches a vitest workspace glob.
6. The summary is the *only* thing you output.
7. `docs/logging.md` exists, was read, and every analytics-applicable change is covered or has an explicit not-applicable rationale.
8. Every accepted correctness finding from `/quality` appears individually in
   the summary with one of the four outcomes (already caught, extended, gap
   closed, no test with a reason). No new test breaks the Test value rules,
   each new test names the critical path it guards, and each new test was
   seen to fail on broken behavior.
9. The Windows parity line is `PASS` — the branch works on Windows, or a human
   decision (hidden / disabled-with-reason / removed) is recorded for each named
   capability and covered by a test. A branch whose Windows behavior is unknown
   or knowingly broken is **blocked**, never completed. Pending native CI
   alone does not make behavior unknown when the local contracts passed
   and all other required local proof is present.
10. The affected local checks passed, including applicable injectable Windows
    contracts and Pass 5's Mac build/`ADETests` and fresh same-state per-client
    proof (desktop, hosted Web, native iPhone) for every applicable shared flow.
    The reviewed and tested tree matches the final local result. Missing
    required local or per-client proof, or a stale binding, blocks publication.
    Hand off pending native CI to `/ship` with the files it must verify.
