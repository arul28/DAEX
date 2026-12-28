---
name: quality
description: >-
  Review and fix the local change before /test. Allocate independent review by
  risk across correctness, security, maintainability and platform parity.
  Trace failure paths and consumers, verify findings, and recheck the fixes.
  Report the reviewed tree, concrete evidence and any blocking decisions.
  Leave pushing and opening a pull request to the publishing step.
---

# Quality Skill

## Linux desktop parity

Review Linux alongside the other desktops on every run. For host-sensitive
changes, read `references/linux-quirks.md` and `docs/development/linux-support.md`;
record focused existing tests and real-Linux evidence or the specific unverified
case. Do not duplicate full suites. Platform limitations must be capability-gated
without hiding features on a pinned remote machine.


Run after implementation and before `/test`. Stay local even on a branch
with an existing PR. Do not push, open a PR, request bot reviews or start
a merge loop. Keep existing ship state intact. `/test` owns docs, CLI and
mobile parity passes. Check shared behavior on desktop, web and iPhone
here too (see **Shared-flow parity**).

Print a one-line phase status as you go (no banner). Update it after each phase:

```
quality · Review affected behavior → Verify findings → Fix · ACTIVE
```

---

## Plan independent review

Inspect the change yourself first. Identify affected contracts and what
could still go wrong after a green CI run. Cover both tracks below. They
describe what to review, with no fixed reviewer count or diff-size cutoff.

- For meaningful behavior or workflow changes, get independent review.
  Give reviewers distinct risks and enough context to challenge your
  assumptions. For example, one may trace data ownership across clients
  while another investigates reconnects and late replies. Combine related
  responsibilities when one reviewer can cover them well.
- Run independent investigations concurrently in this lane. Follow
  `AGENTS.md` and the user's limits. Each brief must say "Do not start
  subagents. Do all the work yourself." Reviewers report findings with
  severity, file and line, evidence and a proposed fix. The lead edits.
- For trivial copy or mechanical changes, a lead review can suffice. If
  delegation is unavailable or prohibited, take a separate pass from
  the caller's perspective. Say when and why independent review was skipped.

Give each reviewer the resolved diff (`git diff "$QUALITY_REVIEW_BASE"`),
the relevant untracked files, and the surrounding implementation. Ask
them to trace consequences through real callers and consumers, including
unchanged code. Start from observed symptoms or likely failure conditions
before reading the author's explanation.

---

## Setup

**Invocation:** `/quality [feature] [--base <ref>]`. `--base` is the explicit
direct-parent binding for a stacked layer. Resolve the base in this order:

1. a validated `--base <ref>` argument;
2. an existing PR's `baseRefName`;
3. the current entry's parent from non-interactive `gh stack view --json`;
4. `ADE_REVIEW_BASE_REF` from a trusted ship state file;
5. `main` for the unchanged ordinary workflow.

Do not stop discovery after reading an existing PR. Still inspect `gh stack
view --json`: a current branch present in that stack makes its PR base exact,
including a bottom layer based on `main`. A PR with a non-default base is also
an exact direct-parent binding. Only an ordinary unstacked PR targeting the
repository default branch keeps `QUALITY_EXACT_BASE=false` and the historical
merge-base behavior. When both PR and stack metadata exist, their parent names
and SHAs must agree.

Normalize `refs/heads/<name>`, `refs/remotes/origin/<name>`, `origin/<name>`, and
plain `<name>` to one plain branch name. Reject another remote, symbolic refs,
revision syntax (`..`, `~`, `^`, `:`), an empty value, or a name that fails
`git check-ref-format --branch`; never concatenate an unvalidated ref into a
command. Fetch the normalized name into its exact remote-tracking ref:

```bash
# QUALITY_BASE_REF is the validated, normalized plain branch name selected
# above. QUALITY_EXACT_BASE is true for --base, stack metadata, or trusted
# stack ship state, a non-default PR base, or a PR confirmed in gh-stack;
# ordinary unstacked /quality against the default branch keeps it false.
git check-ref-format --branch "$QUALITY_BASE_REF" || exit 1
# A parent may have been rebased. Refresh only its remote-tracking ref.
git fetch origin "+refs/heads/${QUALITY_BASE_REF}:refs/remotes/origin/${QUALITY_BASE_REF}" || exit 1
QUALITY_BASE_SHA=$(git rev-parse --verify "refs/remotes/origin/$QUALITY_BASE_REF^{commit}") || exit 1
if [ "$QUALITY_EXACT_BASE" = true ]; then
  git merge-base --is-ancestor "$QUALITY_BASE_SHA" HEAD || {
    echo "stack-coordinator-sync-required: direct parent is not an ancestor of HEAD"
    exit 1
  }
  QUALITY_REVIEW_BASE="$QUALITY_BASE_SHA"
else
  QUALITY_REVIEW_BASE=$(git merge-base HEAD "$QUALITY_BASE_SHA") || exit 1
fi
git diff "$QUALITY_REVIEW_BASE" --name-only
git status --short                 # NEW (untracked) files — git diff omits these
git diff "$QUALITY_REVIEW_BASE" --stat | tail -20
git log "$QUALITY_REVIEW_BASE"..HEAD --oneline
```

For stack metadata, also require its reported parent SHA to equal
`QUALITY_BASE_SHA`; a name match alone is insufficient. The base must be the
**direct parent** of the current stack entry, not `main`
and not the root of the stack. Record the normalized parent branch, fetched
parent SHA, merge-base, reviewed head SHA, and content-tree SHA. If the parent
cannot be fetched or sources disagree, stop; silently widening or narrowing a
stacked review is not valid evidence. A parent-head or branch change invalidates
this result and every result above it in the stack.

Run quality once per layer against its direct parent. For the top layer,
also fetch `main` immediately before the cumulative review. Stop if the
fetch or SHA lookup fails.

```bash
git fetch origin +refs/heads/main:refs/remotes/origin/main || exit 1
QUALITY_MAIN_SHA=$(git rev-parse --verify 'refs/remotes/origin/main^{commit}') || exit 1
git merge-base --is-ancestor "$QUALITY_MAIN_SHA" HEAD || {
  echo "stack-coordinator-sync-required: main is not an ancestor of HEAD"
  exit 1
}
git diff "$QUALITY_MAIN_SHA" --name-only || exit 1
```

Review the full stack against `QUALITY_MAIN_SHA`. Record that fetched SHA,
the reviewed head and the content tree separately from the direct-parent
binding. Both gates must be empty on the same head and tree. If `main` moves,
the coordinator must sync the stack and repeat the affected reviews in order.
A lower-parent change invalidates every higher layer.

A new service or module added but not yet committed will not appear in
the tracked diff. Fold the untracked files from `git status` into the review set
and read their full contents — an unreviewed new file is the easiest place for a
Blocker to hide.

### Windows parity rules

**Windows parity is a default requirement, not a conditional check.** Every
change reviewed here must work on the Windows build of DAEX. Windows is part of
"done"; it is never a follow-up. Review every changed file for Windows behavior
even when the diff looks unrelated to paths or processes — the regressions that
ship are the ones nobody thought to look for. `references/windows-quirks.md`
holds the concrete failure classes and the named helper that resolves each one;
read it before raising or dismissing a Windows finding.

When parity is **not achievable**, stop and gate it (Synthesis step 8, reason
three). Do not ship a half-working surface and do not quietly gate the whole
product. The decision procedure:

1. **Name the capability**, not the feature. "Native window screenshot capture",
   not "Computer Use".
2. **State the OS-level reason** it cannot work on Windows — the missing API,
   the absent primitive, the security model. "Not implemented yet" is not a
   parity blocker; that is work you owe.
3. **Say what macOS and Linux keep.** If they keep it, this is a per-platform
   divergence the human must approve, not an implementation detail.
4. **Present three options with a recommendation:**
   - **Hidden** — the surface does not exist on Windows. Nothing to discover, no
     explanation given. Right when the capability is not something a user would
     look for.
   - **Disabled with a reason shown** — the control is visible, inert, and says
     why. Right when a user would otherwise hunt for a missing feature, or when
     macOS docs/screenshots reference it.
   - **Removed** — deleted from the Windows build entirely, including its code
     path, settings, and IPC surface. Right when the half-feature carries real
     cost to keep.

   Hidden and disabled are different user experiences, so the human picks **per
   item** — never apply one answer across a batch.
5. **State the blast radius:** which settings, IPC routes, docs, and tests change
   under each option.

When the scoped diff touches filesystem paths, process launch, executable
resolution, IPC, SQLite/native modules, startup services, or Computer Use, these
additional checks apply:

- Treat Windows as a first-class runtime. Verify drive letters, native and mixed
  separators, UNC paths, quoting, `PATHEXT` and executable discovery. Audit
  PowerShell, `cmd.exe`, and Git Bash invocation separately for argument loss,
  shell injection, and environment drift. Require process-tree termination,
  per-user/per-channel named-pipe ACL isolation, Stable/Beta identity isolation,
  semantic runtime readiness (not merely a live supervisor PID), stale-PID
  cleanup, bounded supervisor restart/backoff, and packaged native dependencies.
- Trace installer, updater, signing, Windows Firewall, Relay, and capability-gate
  effects. Verify IPC/preload/shared contracts, CLI/RPC, SQLite/CRR, mobile,
  hosted web, and release-manifest compatibility rather than treating a native
  host fix as isolated.
- Require platform gates to state the capability, not infer the whole product
  is unsupported. Native screenshot/video/OS GUI automation may be blocked on
  Windows while App Control and proof-file ingestion remain available.
- Trace the same change through macOS and Linux owners and tests. A Windows fix
  that regresses launchd, Unix sockets, POSIX executable lookup, or graceful
  Linux capability degradation is a correctness finding.
- Separate code-backed evidence from external proof. Native Windows tests and
  CI can prove contracts; installed Stable/Beta isolation, second-account pipe
  denial, clean-host restart, and GUI evidence remain explicit blockers until
  captured on the corresponding hosts.
- Before you record any platform check (Windows, macOS, Linux, iPhone) as
  unverified, external proof or waiting on the owner, list the account's
  machines and devices (`daex machines list --projects --capabilities --text`,
  `daex devices --text`). On a `healthy` own computer that has this project and
  `checks: auto`, run a normal `--machine` shell check directly and say what ran
  where; ask first (`daex chat ask`, naming the machine and why) only if a shell
  check hits a `busy`/low-resource machine, `checks: ask`, `--clone`, heavy
  work, or opens windows there (skills **daex-cli-control-plane**,
  **daex-computer-use**). For iOS/Android device checks, use DAEX's device
  commands (`daex apple`, `daex android`) and keep the person's saved computer:
  when load alone blocks a saved device (`device_pick_cooling` /
  `answerWait.state = cooling`), do not re-ask, reopen a picker, or switch on
  your own — note once that you are waiting and continue other work while DAEX
  wakes the chat. Leave for the person only what needs their hands (a keypress
  no DAEX surface can make, such as a global shortcut on a Mac; a permission or
  password prompt; a clean-host install), as a short concrete list. This changes
  who captures the evidence, never whether the gate blocks without it.

### Shared-flow parity (desktop, hosted Web, iPhone)

DAEX has three clients for the same flows: the desktop app, hosted Web
(the desktop renderer, hosted) and the native iPhone app (`apps/ios`, its own
Swift code). A fix or redesign that reaches only one of them leaves the others
drifting or broken. This happened: the iPhone app kept waiting on a slow DAEX
Cloud start, dropped attached images from the setup page, ignored the picked
permission mode, and diverged from desktop/Web settings redesigns.

**When it applies.** The branch fixes a bug in, redesigns, or changes any flow
or shared surface that more than one client has: **shared navigation, identity,
status, or entry points** (settings hierarchy/tabs/deeplinks, computer/machine
selection and identity, provider/account sign-in and status surfaces), starting
a chat or a lane, the setup page, sending and queueing messages, model / effort
/ permission controls, DAEX Cloud computers (start, sleep, wake, size, price
words), PRs, lanes, sign-ins, or settings a phone also shows. **This applies
even when the diff touches zero `apps/ios/` or
`apps/desktop/src/renderer/webclient/` files** — desktop renderer edits run in
hosted Web too and can diverge from native iPhone or break hosted Web routing
and status without editing those paths. When in doubt, it applies.

**What to do.**

1. For each such change, find the same flow on the other clients: search
   `apps/ios/ADE` for the screen, navigation entry point, store, and request
   that do the same job, and check both shared renderer code and
   `apps/desktop/src/renderer/webclient` for hosted Web.
2. Read each client's code path to the end. Do not assume it shares the fix:
   the iPhone app builds its own requests and draws its own screens, and hosted
   Web has its own adapter, link routing, and machine pinning.
3. **Distinguish underlying runtime/auth from reachability/UI.** Trace both
   layers separately on each client: (a) underlying runtime, daemon, account,
   and auth/credential state vs. (b) connection reachability, computer
   discovery/loading, route/deeplink resolution, and rendered UI. Never let
   unreachable, offline, loading, or no-computer UI mask unknown auth state as
   signed out or empty, and never assume shared runtime/auth code proves
   reachability/UI parity across clients.
4. **Trace relevant connection and lifecycle states.** Where relevant to the
   flow, check **connected**, **no computer**, and **offline / reconnect /
   sleep (including no-wake)** across desktop, hosted Web, and native iPhone —
   e.g., inspecting status or settings for a sleeping computer must not
   silently wake it when wake was not requested.
5. Record one row per change in the summary's **Shared-flow parity** table:
   desktop, hosted Web, iPhone, each **changed**, **already equal** (with the
   file:line that shows it) or **not supported** (with the reason, and the
   gate or message the person sees). Marking a client **already equal** records
   code parity only; it does **not** waive fresh same-state visual proof in
   `/test` Pass 5.
6. **A fix or parity update that one client has and another needs is a Blocker
   finding**, and it is fixed here like any other finding: port it. "Desktop
   only for now" is not a severity and not a gate reason. Only a real product
   decision (the phone or Web should not have this flow at all) goes to the
   gate.
7. A port is not a copy of the logic alone. The phone and Web screens must carry
   the same facts, identity, status, navigation, and choices as desktop (sizes,
   prices, states, actions), in native controls, with short copy. A screen that
   works but hides what desktop shows is a Medium finding.

`/test` Pass 5 owns both the Xcode Mac build/test check whenever `apps/ios/`
changed (GitHub PR CI does not compile or test `apps/ios/`, so every `apps/ios/`
edit must pass an Xcode build on a Mac — locally or via `--machine` — plus pass
the `ADETests` suites covering any changed non-UI logic, falling back to full
`ADETests` when no narrower suite can be identified) and fresh same-state visual
proof across **desktop, hosted Web, and native iPhone** reached via **real
navigation**: it does not pass until every applicable shared flow has fresh
same-state screenshots across all three clients in the proof drawer — even with
zero Swift or `webclient/` files and even when a client is marked `already
equal` (unless the user explicitly accepts a `NOT PROVEN` screen by name).

---

## Review the actual change

For a fix, recreate the reported failure where practical. Look for the
prior fix or production issue when relevant. Compare the affected build,
platform, state and trigger before concluding a Sentry recurrence has the
same cause. Keep raw events and personal data out of the PR.

Trace one plausible way the fix could still fail. Follow the producer
through storage and transport to the last consumer. For example, a server
can correctly shorten retention while a reconnecting client still assumes
a full day of replay. Check the behavior at that boundary. Pick realistic
transitions such as an edit during save, a late response after switching
accounts, a retry with partial state, or a view left open without events.
Record the strongest counterexample tried and what ruled it out or broke.

### Track A — Correctness & Security (always runs)

Apply all three reference files:

1. **`references/correctness-security-review.md`** — diff-scoped audit for bugs,
   changes that break existing features (trace cross-app/IPC side effects),
   devex breakage, and the DAEX security surface (computer-use policy &
   artifact ownership, plaintext secrets, runtime action allowlists, sync/CRR
   data integrity). Calibrate severity honestly; never present a finding with
   unfinished research.
2. **`references/ade-review-rules.md`** — DAEX-specific correctness: runtime-backed
   null services on bypassed IPC routes, daemon action-domain wiring, cr-sqlite
   CRR constraints, mobile-host compatibility, IPC/preload/shared/renderer
   contract drift, fast-tier loading, Node/test-env gotchas, worktree path
   discipline, the surface coverage sweep (entry points, clients,
   providers, reverse states, connection modes — rule 11), idle/poll-path
   bloat (rule 14), and upgraded/dirty user state, warm multi-project renderer
   isolation, and deterministic-vs-transient retry classification (rules 16–18).
   Never put low-value unit-test asks onto the `"For /test"` list —
   prefer a 10ms static invariant in `scripts/check-repo-invariants.mjs` when
   the bug class is structural, and reserve `"For /test"` coverage gaps for the
   six critical contract classes in `.agents/skills/test/SKILL.md`.
3. **`references/windows-quirks.md`** — the Windows failure classes DAEX has
   actually hit and the named helper that resolves each one. Windows parity is
   a default requirement (see **Windows parity rules** above), so this file
   applies to every diff, not only obviously path-or-process work.

4. **Shared-flow parity** (above) — for every bug fix, redesign, or behavior
   change to a shared flow (including shared navigation, identity, status, or
   entry points — even with zero Swift or `webclient/` edits), check desktop,
   hosted Web, and iPhone separately across underlying runtime/auth and
   reachability/UI (including connected, no computer, and offline/reconnect/
   sleep with no-wake where relevant) and fill the table. A fix one client
   still needs is a Blocker.

Also flag, as a correctness finding, any new failure that disappears: a
`catch` that recovers silently or returns a fallback without `captureError` /
`captureProblem` or a `logger.warn`/`logger.error` line. DAEX only learns about
those through Sentry (`docs/logging.md`, "Error tracking (Sentry)"); `/test`
runs the full Sentry gate.

Return prioritized findings. Mark each fix **unambiguous + behavior-preserving**
(synthesis may auto-apply) or **needs human judgment** (synthesis surfaces it).

### Track B — Maintainability (always runs)

Apply **`references/thermo-nuclear-review.md`** — the 7 structural standards:
structural simplification, file-size threshold (1k-line rule), spaghetti
prevention, design over acceptance, direct code, type/boundary clarity,
canonical layer logic.

For each finding: cite `file:line`, name the standard, describe the **judo move**
(the smallest change that resolves it structurally), and mark whether it is
behavior-preserving. This track is the simplification arm — its applied moves
are handled by the synthesis step below, not a separate phase.

**UI primitives (whenever the diff touches `apps/desktop/src/renderer/**`).**
Run `npm run lint:ci` in `apps/desktop`. Every `ade-ui/*` warning in a
file this branch touched is a finding to fix, not just the ones the ratchet
fails on. Fix it by moving to the primitive the message names, then run
`npm run lint:baseline` so the lower count is locked in. Never raise the
baseline to make a violation pass. Then read the touched UI by eye for
hand-rolled notice or dialog styling the lint cannot see: a card that copies
the banner look (tone border plus icon tile) instead of `<Banner>`, a
corner card instead of `showToast`, a custom scrim and panel instead of
`<Dialog>`, a class constant carrying `fixed` or `z-[N]`, a toast
`durationMs` or banner tone that contradicts `docs/design/notices.md`.
Cite the doc section in the finding.

**Main checkout name.** A screen that shows a lane's name with `lane.name`
alone, or new copy that says "Primary lane", is a finding: the UI calls the
primary lane "Main checkout" through `laneDisplayName` (see **Main checkout**
in `AGENTS.md`). The stored name "Primary" and the name match in
`useDraftMachineRouting.ts` stay as they are.

### Synthesis (lead)

1. **Collect** the reviewers' findings across both tracks.
2. **Dedupe** repeated reports by failure and cause. Confirm each independently.
3. **Severity-rank** every finding: **Blocker / High / Medium / Low** (see the
   definitions in `references/correctness-security-review.md`).
4. **Verify before applying.** Findings are advisory, not orders. For each one,
   confirm it against the real code path and adjacent files before touching
   anything. Reject unrealistic edge cases, speculative risks, and fixes that
   over-complicate. A finding you can't confirm in the code is dropped, not
   applied.
   **Capability-claim check.** Treat prose about permissions, timing, provider
   support, lifecycle, or automatic notifications as a claim to verify, not as
   evidence. Find the implementation path and confirm it works. Only if the
   behavior sits on an allowed critical path (**Tests** in `AGENTS.md` and
   **Test value rules** in `.agents/skills/test/SKILL.md` — security/privacy,
   data loss/sync, billing/limits, concurrency/lifecycle races, wire/IPC/OS
   seams, or CI gates) and no existing test covers that contract, list it for
   `/test` as a coverage gap. Never ask `/test` for UI/DOM/React/SwiftUI
   presentation tests, copy/formatting pins, pure-helper unit tests, or
   type-checkable assertions — validate those in the running app/CLI and list
   no gap. Do not add tests in `/quality`. `/test` adds one only when it can
   name the critical path, the silent failure that turns the test red, and why
   no existing test catches it.
5. **Sweep the bug class.** Search for sibling producers, alternate entry
   points and downstream assumptions even outside the diff. Follow the
   affected behavior across clients and hosts. Stop when a path cannot
   exhibit this failure. Keep unrelated cleanup out of this change. On a
   stack, report cross-layer fixes to the coordinator and block until resolved.
6. **Fix every verified finding** in the change at any severity, including
   maintainability findings and confirmed instances of the same bug. Preserve
   unrelated work. Use step 8 for decisions you cannot make.
7. **Review the fix delta.** Recheck what changed and the contracts it can
   affect. A straightforward correction may need only focused verification.
   Use fresh independent scrutiny for a new interaction, wider behavior
   change or repeated failure. If new findings recur, revisit the assumed
   cause and reproduce the failing sequence before another patch. Continue
   until clean or explicitly blocked. A round count cannot clear a finding.
   Pass every accepted correctness finding and its verification to `/test`.
8. **Gate — the narrow exception, not the escape hatch.** Only three kinds of
   accepted finding may go to the gate unfixed:
   - it needs a **product decision you cannot make** (which of two valid
     behaviors the user wants), or
   - the fix is **not behavior-preserving** and changing behavior is not what
     this branch was asked to do, or
   - **Windows parity is not achievable** for a capability this branch adds or
     touches. Halt and ask; do not decide this one yourself. The row must carry
     the full decision procedure from **Windows parity rules** above: the exact
     capability, the OS-level reason, whether macOS/Linux keep it, and the
     hide / disable-with-reason / remove options with your recommendation. A
     capability that merely *has not been ported yet* is not this reason — that
     is a fix you owe under step 6.

   Size alone cannot excuse a verified bug. For an unrelated pre-existing
   problem, report it separately with evidence and leave it out of this
   change. For a gate item, name the reason and the decision needed.
   Anything in the Gate table blocks publication until the author resolves it.

   A finding you neither fixed nor gated is a bug in your run.
9. **Check once.** In the dev loop, hand the focused checks to `/test`
   so they run on the final combined change. When running standalone, run
   affected tests and the touched packages' typechecks once, following
   `AGENTS.md`. Fix failures, review that delta and rerun affected checks.
   A failure or missing required evidence blocks publication.
10. **Record the local result.** When clean, commit only this lane's
    reviewed changes locally and record `qualityReviewedSha` and
    `HEAD^{tree}` alongside the base and merge-base. Verify the commit
    contains exactly what was reviewed. If the user requested no commit,
    report the uncommitted scope and leave the SHA unset. Never claim
    HEAD covers dirty files. On a blocker, report the reason and omit the
    clean binding. `/ship` revalidates any later changes before publication.

---

## Completion

Output a summary. The **Gate** section is what `/test` and `/ship` consume, and a
non-empty gate blocks the merge. List only findings you could not fix for one of
the three permitted reasons — not findings you chose to defer.

```markdown
## Quality Summary

### Local review
- Coverage and independent assignments or reason skipped: [...]
- Failure sequence, sibling paths and consumer evidence: [...]
- Accepted correctness findings and fixes (one per finding, file:line): [...]
- Other findings fixed, delta reviews and any blockers: [...]
- Branch, base branch/SHA, merge-base, qualityReviewedSha and tree: [...]
- Focused checks: [results | targets handed to /test | blocked, reason]

### Shared-flow parity
| Change | Desktop | Hosted Web | iPhone |
|---|---|---|---|
| [flow and what changed] | [changed / already equal (file:line) / not supported — reason] | [same] | [same] |
- Or "not applicable — [reason: no flow, navigation, identity, status, or entry point on this branch exists on a second client]"

### For /test
- Coverage gaps and affected checks: [targets | none]
- Existing PR, if any: [number, pending signals or known failed checks]

### Gate (MERGE-BLOCKING — every row needs an author decision)
Only three reasons belong here: a product decision you cannot make; a fix that
is not behavior-preserving on a branch that was not asked to change behavior; or
a capability whose Windows parity is not achievable. Empty is the expected
outcome. Fix confirmed instances of the same failure even when they
cross files. Report unrelated pre-existing defects separately.

When empty, print exactly:

- Empty.

Do not print a table. When non-empty, replace `- Empty.` with a table containing
only real findings and these columns: Severity, file:line, Finding, Which gate
reason, Decision needed. Never leave an example or placeholder row that another
skill could mistake for a live gate. A Windows-parity row's "Decision needed"
cell must state the capability, the OS-level reason, macOS/Linux status, and the
hide / disable-with-reason / remove options with your recommendation.

Next: /test (pass it the "For /test" list and the accepted correctness
findings; it adds a test only for a critical path that no existing test
catches — most branches get none).

```

Before reporting a clean result, verify that every accepted finding has
a fix and every decision or blocker is explicit. An unfixed blocker always
prevents publication.
