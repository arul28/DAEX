---
name: ship
description: >-
  Publish the locally reviewed and tested change, or resume its existing
  PR. Poll checks and reviews, address findings together and revalidate
  each delta. Merge only with authorization and a successful ci-pass on
  the reviewed head. With --stack-ready, stop at ready-stacked and leave
  restacking and merging to the coordinator. See docs/playbooks/ship-lane.md.
---

# Ship Skill — Autonomous Merge Loop

Run after `/quality` and `/test`. Publish the validated result once, then
collect CI and reviewer feedback on that head. Batch corrections and verify
the combined delta before another push. Respect the user's requested stop
point. A request to open a PR ends with the PR links. Only an authorized
merge loop continues to landing.

Print a compact status line each iteration (no banner):

```
ship · iter 2 · PR #184 · POLL → DECIDE → FIX → MERGE · FIXING CI (test-desktop 3) + 2 comments
```

Stack mode prints the layer and its terminal instead of `MERGE`:

```
ship · stack 12 layer 2/5 · iter 2 · PR #1007 · POLL → DECIDE → FIX → READY · FIXING CI (windows-foundation) + 1 comment
```

**Invocation:** `/ship` (auto-detect state), `/ship <pr-number>`, or the opt-in
`/ship --stack-ready [<pr-number>] --base <direct-parent-branch>`.

### Stack-ready mode (opt-in only)

`--stack-ready` drives one layer of a coordinator-owned stack to *ready*, not to
*merged*. It uses the ordinary poll and fix loop. The coordinator owns
all stack-wide operations. Resolve the direct parent from `--base`, an existing PR's
`baseRefName`, then non-interactive `gh stack view --json`; normalize it with
the `/quality` rules. Persist `mode: "stack"` plus the complete stack binding:
stack number, size, position, expected parent branch, validated head SHA, base
SHA, content-tree SHA, test-evidence SHA, required and deferred proof scenarios,
proof links, and quality/test status.

**The lane owns its layer; the coordinator owns the stack.** The lane commits
and pushes its own layer branch, opens its PR against the resolved direct parent
when none exists, polls CI and review bots, fixes red CI and verified findings on
its own layer, reruns commit-bound quality revalidation against the exact
resulting head, and repeats until the layer is genuinely clean. A red check on
its own code is work to do, not a reason to stop.

The lane never merges, never enables auto-merge, never deletes a branch, never
rebases or restacks (`git rebase`, `gh stack sync --remote origin`, `gh stack
rebase --upstack --remote origin`, `gh stack push --remote origin`, and `gh
stack submit --auto --remote origin` are all coordinator-only), never retargets
a PR base or touches another layer's branch or files. Check `mode == "stack"`
before any rebase, merge or branch-deletion decision.

Escalate only what the lane genuinely cannot do, with exact evidence:
`stack-coordinator-sync-required` (a restack or base retarget is needed — the
parent moved, a lower layer changed, or the PR base is not the direct parent),
`stack-coordinator-fix-required` (the fix belongs to a lower layer or
requires action outside this layer),
`stack-coordinator-pr-required` (the parent branch is missing on `origin`, or PR
creation failed on auth or an unusable base ref), and
`stack-coordinator-merged` (the coordinator already landed it). The playbook's
**Stack escalation states** table is authoritative. None of them is a general
stop at the first red check.

Write `status: "ready-stacked"` only when the exact head is green,
review-terminal, quality-clean, test-clean, and every mandatory proof scenario
either has a current evidence link bound to the validated head or is recorded in
`deferredProofScenarios` against a named higher layer that exists in this stack.
The top layer defers nothing, and cumulative clean-host/cross-client/release
scenarios never masquerade as lower-layer evidence. A known-missing mandatory
scenario is `blocked` with the scenario ids listed — never `ready-stacked` with
a caveat. Missing or ambiguous stack metadata is `blocked`, not a fallback to
`main`.

In ordinary mode, target `main` and use Phase 3c for landing. Record
`done-clean` only after merge confirmation.

---

## Source of truth

**Follow `docs/playbooks/ship-lane.md`** — all phase logic, the state schema,
commands, decision rules, and bot-ping rules live there. This skill is the
runtime-neutral entrypoint and the DAEX-specific deltas below. On a
scheduled wake, validate state against the current PR, mode and branch.
Apply the playbook's legacy-state checks before using old dispositions.
If `status == running`, go to Phase 1. For `ready-stacked`, check the binding
first: when it holds, print the persisted coordinator handoff and exit without
scheduling or mutating anything; when it is stale, external movement exits
`stack-coordinator-sync-required` and this lane's own newer head re-enters the
loop at Phase 1.

Phase 0 verifies the local preflight and either opens one ready PR or
adopts the matching open PR, including legacy `prepping` state. Carry
local changes forward for a combined push once checks and reviews settle.
Reuse clean evidence for identical inputs. Revalidate deltas since
`qualityReviewedSha`. A missing baseline or unresolved decision blocks
publication. `/finalize` is an optional full local gate.

## Precondition: `/quality` must be empty and bound to the final tree

Before Phase 0, require a clean `/quality` result with an empty gate and
a completed local `/test` handoff, including applicable injectable Windows
contracts. After publication, verify the Windows-sensitive tests passed on
`windows-latest` for the exact head before merging or declaring `ready-stacked`.
Before Phase 3c, run the playbook's single canonical **Validate the current quality
binding** procedure. It binds the reviewed head, content tree, and base so
GitHub's squash/merge/rebase result has the reviewed tree. Green CI on a later
head or base does not preserve this binding.

A non-empty gate **blocks the merge** — every row in it is a finding that was
verified as real and left unfixed, and by `/quality`'s contract the only three
things that may be there are a product decision the author owes, a behavior
change this branch was not asked to make, or a capability whose Windows parity
is not achievable. All three need the author.

- Gate rows exist → do not merge. Surface them, state the decision needed, and
  stop with `blocked`. Do not merge and mention them afterwards.
- If `/quality` was never run on this lane, or its final gate result is not
  available in the lane handoff, stop with `blocked`; unknown is not empty.
- A rebase, merge from base, conflict resolution or Phase 3b edit clears
  all three quality binding fields. Ordinary base movement without a conflict
  does not — except when the moved base touched the same shared flow
  (navigation, identity, status, entry points, or shared client surfaces), in
  which case reassess shared-flow parity against the moved base and refresh
  affected per-client proof before landing. In stack mode,
  this lane's own Phase 3b edit clears them and is rebound by revalidation on
  the head it then pushes; external movement of the parent, base, or head
  instead clears the complete stack binding and returns
  `stack-coordinator-sync-required` without rebasing. Run the
  playbook's single canonical **Commit-bound
  quality revalidation** procedure before pushing that mutation.
- Never enter Phase 3c with a missing or mismatched binding. Revalidate first;
  do not merge and disclose stale quality evidence afterwards.
- Bind every merge attempt with
  `--match-head-commit "$QUALITY_VALIDATED_SHA"`. Persistent auto-merge is not
  allowed because a later push can replace the validated head while it remains
  armed.
- GitHub creates a new commit for squash/merge/rebase. The validation claim is
  deliberately about its exact content tree, not its not-yet-created commit
  OID. After merge, run the playbook's canonical **Confirm the validated merge
  result** procedure; a mismatch is never `done-clean`.

Severity is irrelevant here: a Medium in the gate blocks exactly as hard as a
Blocker, because presence in the gate means it needed a human, not that it was
minor.

---

## Execution Mode: Autonomous

Work autonomously within the authorized scope. Fix, verify and commit
without pausing between phases. Surface unresolved decisions or missing
permissions as blockers. A repeated failure calls for a new diagnosis.

---

## Repo facts (DAEX)

- **Package manager:** `npm`; desktop, ade-cli, web and each package under
  `packages/` have their own `node_modules` + `package-lock.json`. The five
  Cloudflare Workers are one npm workspace: root `package.json` `workspaces`,
  one root `package-lock.json`, installed by `npm ci` at the repo root. Node 24
  (`.nvmrc`).
- **CI** uses the test selection from `scripts/ci/ci-scope.mjs`. The
  `ci-pass` job aggregates required jobs in `.github/workflows/ci.yml`.
  Discover required checks live through `gh pr checks --required`.
- **PR creation:** `daex prs create --base <branch> --title <title> --body-file <path>`
  publishes the branch and links the PR to its lane. Use the resolved
  direct parent in stack mode. Follow the playbook for labels and proof.
- **State:** `.ade/shipLane/<branch-with-slashes-as-__>.json`. Preserve
  the branch, base, mode and stack binding across resumes. See the
  playbook for legacy states and validation.

**Windows parity gate.** Windows parity is a default requirement for all new
code, so this gate runs on **every** lane, not only Windows-labelled ones.
Before Phase 3c (or `ready-stacked`), confirm the branch's behavior works on the
Windows build. If any capability on this branch cannot work on Windows and the
human has not already chosen what to do about it, **stop with `blocked`** — this
is a product decision reserved for the author. For this loop, "ask"
means exit blocked with
the question stated, not pause mid-loop. The blocked summary must give, per
capability:

1. the exact capability that cannot work and the OS-level reason;
2. whether macOS/Linux keep it;
3. **hidden** (absent on Windows) vs **disabled with a reason shown** (visible,
   inert, explained) vs **removed** (deleted from the Windows build), with your
   recommendation.

Hidden and disabled are different user experiences; the author picks per item.
A `/quality` gate row with reason three carries this content already — surface
it verbatim rather than re-deriving it. Never merge a lane whose Windows
behavior is unknown; unknown is not parity. Failure classes and the canonical
helpers: `../quality/references/windows-quirks.md`.

**Windows proof gate.** For a Windows-relevant stack entry, require the native
Windows foundation check to be terminal-green on the bound head. Require the
packaged Windows check when packaging or native bundle contents changed.
Computer Use evidence is capability-specific: native OS capture/control may be
explicitly blocked while App Control and proof ingestion remain supported and
tested. Clean-host Stable/Beta coexistence, second-account pipe denial,
restart/reboot, installed-update, and GUI artifacts remain named external proof
blockers until captured; never mark them proven from simulated tests. A stack
entry cannot reach `ready-stacked` while any of them is required at its position
and still uncaptured — record it as `blocked` with the scenario id, or defer it
to a named higher layer in `deferredProofScenarios`.
Before you record any platform proof as external or uncaptured, list the
account's machines and devices (`daex machines list --projects --capabilities
--text`, `daex devices --text`). On a `healthy` own machine that has this
project and `checks: auto`, run a normal `--machine` shell check directly and
say what ran where; ask first (`daex chat ask`, naming it and why) only when
shell approval is needed (`busy`/low-resource, `checks: ask`, `--clone`, heavy
work, or opens windows there — skills **daex-cli-control-plane**,
**daex-computer-use**), and while an asked question is unanswered the scenario
stays `blocked` with that question as its next step. For iPhone/Android device
proofs, use DAEX's device commands (`daex apple`, `daex android`) and keep the
person's saved computer: when load alone blocks a saved device
(`device_pick_cooling` / `answerWait.state = cooling`), do **not** re-ask,
reopen a picker, or switch targets — note once that you are waiting and continue
other work while DAEX wakes the chat. Leave for the person only what needs their
hands (a keypress no DAEX surface can make, such as a global shortcut on a Mac;
a permission or password prompt; a clean-host install), as a short concrete list
in the blocked summary.

**iOS local-Mac validation gate.** `.github/workflows/ci.yml` does **not**
compile, build, or run `ADETests` for `apps/ios/` (only `ios-testflight.yml`
archives asynchronously after desktop betas). Never treat green GitHub PR CI as
iOS verification. Whenever the branch diff touches `apps/ios/`, require a
passing Xcode build on a Mac (locally, via `daex apple` keeping the saved Mac,
or via `--machine` on an online Mac), passing `ADETests` suites covering any
changed non-UI logic (`Models/`, `Services/`, sync, auth, decoding — falling
back to full `ADETests` when no narrower suite can be identified), and fresh
simulator screenshots for changed screens (unless the user explicitly accepts a
`NOT PROVEN` screen by name) — bound to the exact pushed head (re-run if `/ship`
mutates `apps/ios/`). If no Mac is available to compile/test `apps/ios/` edits
or any required `ADETests` suite fails, stop with `blocked` rather than landing
uncompiled or failing Swift.

**Shared-flow parity proof gate.** Whenever `/quality`'s **Shared-flow parity**
applies — including any change to shared navigation, identity, status, or entry
points, **even when the diff has zero `apps/ios/` or
`apps/desktop/src/renderer/webclient/` files and even when a client is marked
`already equal`** — require fresh, same-state per-client proof for **desktop**,
**hosted Web**, and **native iPhone** bound to the exact pushed head
(`qualityValidatedSha` / `testEvidenceSha`). Every proof must be reached via
**real navigation**, distinguish **underlying runtime/auth** from
**reachability/UI**, and cover **connected**, **no computer**, and **offline /
reconnect / sleep (including no-wake)** where relevant. Cite and publish the
per-client proof in the PR Brief (`daex prs create` / `daex prs body` / `daex
proof publish --pr <n>`) and record the per-client proof IDs in the handoff (and
in `requiredProofScenarioIds` / `proofLinks` in stack mode). Missing, stale, or
unaccepted `NOT PROVEN` client evidence stops with `blocked` — never merge or
declare `ready-stacked` over it. **Reassess after merge:** merging base into the
branch (Phase 3a or local merge) invalidates prior shared-flow proof and
requires parity reassessment and fresh per-client proof on the merged head;
before landing, if `origin/<base>` advanced in the same shared flow, reassess
before merging; after landing (Phase 3c.5), if the merge parent moved past
`qualityValidatedBaseSha` in the same shared flow, reassess shared-flow parity
on the merged tree rather than silently declaring `done-clean`.

**Demo proof gate.** Before the merge, ask: would this change make a good
demo? A new feature or a visible improvement someone would want to see in
action does. A small bug fix, a refactor or an internal change does not. This
showcase bar never waives the **Shared-flow parity proof gate** above: a small
bug fix in a shared flow still requires fresh per-client proof even when it does
not need a public demo. If it does warrant a demo, the PR must carry at least
one clean showcase image or video of it, posted with `daex proof publish`:
before/after for a visible fix, a demo video or images for a new feature, as
many as the change has things worth showing. The bar is "could be posted to
Twitter as is". If it is missing or is scratch quality (banners, junk, a tiny
subject, cut-off captions), record it properly, delete the stale proof, and
publish only the final set. Do not merge until it is there.

---

## DAEX deltas to the playbook

**Poll with one command, every time, and read all of it.** The poll is
`node scripts/ship-poll.mjs --pr <n>` (add `--text` for a readable summary).
Run it on every wake-up, before every push (fixes, rebases, held commits, after
rerunning a flaky job), and immediately before the merge. It reads CI, review
bots, every open review thread whatever its age, findings that bots put in a
review body outside any thread, new comments, bot notices and base movement in
one call. Do not hand-write a poll: a CI-only or time-filtered check is how
PR #1469 nearly merged over a CodeRabbit finding and seven unanswered threads.

- `next: fix` — fix every item: CI failures, open threads not yet addressed,
  `reviewFindings`, `newComments`. Record each handled thread or comment id in
  `addressedCommentIds` and each review-body finding key in
  `addressedReviewFindings`.
- `next: rerun` — a CI job was cancelled or timed out, and nothing else
  needs a fix. Run each `ciReruns` command, then poll again. A
  job that stops again after its rerun comes back as `fix`.
- `next: wait` also covers a new head with no `CI` run or `ci-pass` check yet
  (`ciSeen: false`). Never merge without CI evidence on the current head.
- `next: dispatch-ci` — the base is not `main`, so ci.yml did not run. Run
  the `ciDispatch` command, then poll again.
- `next: resolve-threads` — the code is fixed but the thread is unanswered.
  Reply with the fix commit (and the test that pins it, if one exists), or
  the reason it is rejected, then resolve the thread.
- **A request for a test is not a reason for a test.** When a bot or a
  reviewer asks for "tests for this", apply **Tests** (`AGENTS.md`) and
  **Test value rules** (`.agents/skills/test/SKILL.md`). Default is no new
  test; reject UI/DOM/copy/helper/mock-echo requests with
  `"No test: <reason>; validated by <how>."` and resolve the thread.
- **Delete broken slop tests instead of nursing them.** When a CI failure in
  Phase 3b comes from a change-detector, UI/DOM, copy-pinning, or flaky
  wall-clock test that fails **Test value rules**, delete the test (or file)
  instead of bending code or updating low-signal assertions. Preserve
  critical-path coverage and repair the cause of any real regression.
- `next: merge` — also verify that the latest applicable `CI` run on
  `qualityValidatedSha` has a completed, successful `ci-pass`. Read
  outstanding human reviews and required checks from GitHub before
  proceeding. Missing, unread, skipped, pending or failed gate evidence
  blocks landing. Use the playbook's Phase 3c for both modes.
- `botNotices` — a bot that could not run reviewed nothing. Name it in the
  final summary; never report it as clean.

**Batch corrections.** A new push can restart an active review.
Collect CI and review evidence for this exact head before another
push. Check for other instances of the reported failure before editing.
If the same issue comes back, reproduce the sequence and revisit the
diagnosis. Use `scripts/ship-poll.mjs` to interpret bot evidence. A
notice of a review starting never proves it finished. Check required
statuses separately even if an optional bot posted a completed review.

**Wait only for active optional reviews.** Continue immediately when a bot
is absent, queued, rate-limited, paused or skipped. A bare pending status or
trigger acknowledgement gives no reason to wait. Only an in-progress check
or an explicit message that the bot is reviewing this head counts. A newer
skip or limit notice ends that wait. Report the missed review and keep
checking required statuses, findings and open threads. Never schedule a
wake for an optional bot to start or regain quota.

**Rebase to resolve a conflict.** Ordinary base movement alone requires
no push, except when the moved base touched the same shared flow and parity
reassessment finds drift or stale per-client proof. If the branch is behind,
check for conflicts and respect branch protection. In stack mode, external
movement invalidates dependent bindings and returns
`stack-coordinator-sync-required`. Only the coordinator may restack or change a
base.

**Bot pings by iteration.** Never ping GitHub Copilot and never ping `@codex` —
neither is an expected review signal here, and Copilot quota exhaustion
otherwise leaves the loop waiting forever. No push, initial or fix-iteration,
gets a direct review ping. For a >250-file diff only, ping `@greptile` and
`@coderabbit` (separate comments). Phase 1 still waits for the expected review
signals to settle before fixing. This is the playbook's Phase 4 rule — defer to
it for exact bodies.

**Automatic admin retry for the owner's own PRs.** For an authorized merge
in `arul28/DAEX`, try the normal merge first. This is the owner's standing
authorization to retry without asking when `@arul28` is the PR author and
sole code owner and the only blocker is their own required approval.
Verify the current account has repo admin rights. Repeat Phase 3c on the
same head, verify zero commits behind `main` and all other gates passing,
then retry with `--admin` and
`--match-head-commit "$QUALITY_VALIDATED_SHA"`. Never bypass any other rule
or merge in stack-ready mode. Verify the merged result before reporting
success. Leave remote branch cleanup to repository settings unless authorized.

**Fix discipline (every fix agent must follow):** (1) Fix CI and review together
in one push, only after BOTH signals are terminal — review fixes routinely cause
new CI failures. (2) Never run a full vitest shard or the whole suite inside the
loop; run only the failing test file or the touched package's check. This is the
playbook's "Fix discipline" block — cite it to every ci-fix / review-fix agent.

**Worktree path discipline.** Every `Edit`/`Write` MUST target the lane worktree
path (`.ade/worktrees/<lane>/...`). After edits and before commit, `git status`
from the worktree — if it's empty but you "just edited," you wrote to the wrong
tree.

---

## Concurrency

The lead runs `scripts/ship-poll.mjs` and reviews the combined diff.
Keep overlapping fixes together. Parallelize disjoint work according to
risk and the available reviewers in this lane. Respect the user's limits
and `AGENTS.md`. Every brief must say "Do not start subagents. Do all
the work yourself." Only the lead commits and pushes.

---

## Scheduling wake-ups (NEVER sleep-poll in a DAEX Work chat)

**DAEX Work chat (Claude Agent SDK, Codex, Antigravity, Cursor, etc.):**
Never run a foreground `sleep`, `Start-Sleep`, `until ... ; do sleep N; done`,
`gh run watch`, `gh pr checks --watch`, or `tool:sleep` loop while waiting on
CI, review bots, or rate-limit resets — mid-turn sleeps waste wall time AND
hold DAEX PR-watch wakes until the turn ends. Poll ONCE with
`node scripts/ship-poll.mjs --pr <n> --text` (bare `<n>` and `--json` also
work), then when `next` is `wait`:

- **CI or review bots still running:** ALWAYS arm a durable timer (and optionally `daex prs watch <pr>` for faster wakes) and **end the turn immediately**:
  - **Mandatory timer:** `daex chat scheduled-work create --in 12m --prompt "/ship <original-args>" --text` (in Claude Code, `ScheduleWakeup` also routes to DAEX's durable scheduler). Preserve ALL original `/ship` arguments (including `--stack-ready --base <parent>` when in stack mode).
  - **Optional fast-wake:** `daex prs watch <pr>` wakes early on CI completion or new review comments, but does **not** wake when a review bot (such as Greptile) finishes clean with zero comments — never rely on `daex prs watch` alone without the timer (cancel any superseded pending timer with `daex chat scheduled-work cancel <id>` before arming a new one), and never use `daex prs ship <pr>` in `--stack-ready` mode (it adds merge instructions).
  Use `--in 4m` just after a push, `--in 12m` while CI or review bots are
  running, and `--in 30m` when only a person is left. For a delivered
  Greptile review, recheck one minute after submission. Follow Phase 5 if the
  check is still stuck, including in stack mode.
- **GitHub GraphQL rate limit exhausted (`threadsUnavailable` / `resets <ISO>`):**
  NEVER sleep until the reset timestamp and NEVER merge with unread threads.
  Schedule one wake past reset with `daex chat scheduled-work create --in <mins-until-reset+1>m --prompt "/ship <original-args>" --text`
  (or `ScheduleWakeup`, preserving all original `/ship` flags) and **end the turn immediately**.

**Standalone terminal outside DAEX (no DAEX runtime):** Use `ScheduleWakeup`
when available (Claude Code CLI); otherwise write the state file and stop with
the next intended wake time rather than running an infinite shell sleep loop.

---

## The loop (summary — full detail in the playbook)

- **Phase 0:** Verify branch identity and local evidence. Adopt a matching
  PR or publish once. Stop after creation if that was the request.
- **Phase 1 — Poll:** run `node scripts/ship-poll.mjs --pr <n>`. Wait while it
  reports CI or a review running. Its `next` field is the
  Phase 2 route. Don't fix on a partial signal.
- **Phase 2:** Follow the playbook's route for `next`. A fix count never
  clears a check or review. If fixes recur, reassess the failure class and
  inspect sibling paths before another push.
- **Phase 3:** Resolve real conflicts in 3a, combine fixes in 3b, or run
  the complete pre-merge gate in 3c. In stack mode skip 3a and stop at
  3c.0 with a current binding and proof. Confirm merged results before
  marking `done-clean`.
- **Phases 4 and 5:** Send only applicable pings, preserve state and
  schedule the next wake when needed.

---

## Exit states

| Status | Meaning |
|--------|---------|
| `ready-stacked` | Opt-in stacked layer is green, review-terminal, quality/test-clean, and every mandatory proof scenario is linked to the validated head or validly deferred to a named higher layer. The lane fixed its own layer; the coordinator owns restacking, base retargeting, submission, and landing |
| `done-clean` | PR merged on main |
| `blocked` | Unresolved decision, missing authorization, policy block, unrecoverable failure, missing evidence, non-empty gate or stack escalation. List each outstanding check or finding. |

Always print the final summary (PR, branch, iterations, status, reason,
per-iteration log, unaddressed items) on exit. Do NOT schedule a wake when
`status` is `ready-stacked` / `done-clean` / `blocked`.
