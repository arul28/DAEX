---
name: finalize
description: 'Final gate: simplify code, validate docs, and run local CI checks before pushing'
---

# /finalize — Pre-push Local-CI Gate

## Linux desktop parity

Review host-sensitive changes against `../quality/references/linux-quirks.md`
and `docs/development/linux-support.md`. Reuse the normal focused checks and CI;
a real Linux host is needed for the native scenarios listed there. Record any
missing proof rather than calling a simulated run Linux validation.


Use `/finalize` only when a full local CI pass is requested. The normal
dev loop runs `/quality` and `/test` before `/ship`. This optional step
checks simplifications, docs, sharded tests and builds locally. It never
publishes, starts bot reviews or grants permission to merge.

**Usage:** `/finalize`

## Execution Mode: Autonomous

This command runs end-to-end without user interaction. Do NOT:
- Ask the user to confirm, choose, or approve anything.
- Pause between phases to request direction.
- Stop on non-fatal warnings — log them and continue.
- Request clarification on ambiguous simplifications — skip the risky ones and note in the final report.
- Ask before reverting your own work (e.g., the Phase 3h drift check reverts simplifier edits silently).

Outputs are exactly two things: the Phase 4 summary, and fatal-error messages (typecheck, lint, build, or self-caused test failures). Every other decision is made by the agent based on the rules in this file.

## Guardrails (read once, apply everywhere)

- Do NOT touch the public Mintlify site: `docs.json` and any root-level `*.mdx`, plus the root-level folders that `docs.json` lists (`chat/`, `tools/`, `changelog/`, `configuration/`, `computer-use/`, `getting-started/`, `guides/`, `lanes/`, `cto/`, `cloud/`, `integrations/`, `ai-tools/`, `concepts/`, `reference/`). Exception: the SDK tab (`sdk/*.mdx` and the SDK entries in `docs.json`) is in scope when the branch changed `packages/sdk`, `packages/chat-ui`, MCP honesty, or the `apps/ade-cli` embedded profile / `parentDeathWatchdog` — keep those pages aligned, do not rewrite other Mintlify product pages. Internal docs under `docs/` are in scope.
- Do NOT skip the sharded test run or substitute project-subset runs for it. `/finalize` is the gate that runs the full suite.
- Stop only processes you started and can still identify by PID.
- Do NOT declare remote PR review clean from `/finalize` alone — see Phase 3j handoff.
- Do NOT let a simplification break Windows. Parity is a default requirement for all new code, so every Phase 2 rewrite is subject to `../quality/references/windows-quirks.md` — a "cleaner" `===` path comparison, a `child.kill()` replacing `terminateProcessTree`, a hand-built shell string replacing structured argv, or a lock check narrowed to `EEXIST` are all regressions, not simplifications. Platform branches that look redundant usually are not.
- Do NOT treat a Windows-host local run as authoritative. `WINDOWS_PORT.md` records that POSIX-only fixtures, Unix-socket browser tests, `chmod` assertions, and some SQLite teardown races fail on a Windows host by design; compare against that baseline before calling the gate red.

## Pipeline Overview

```
Phase 1: Analyze & Prepare Code Simplification         (lead)
Phase 2: Code Simplification                           (agents)
Phase 3: CI sync + local verification                  (lead)
Phase 4: Summary                                       (lead)
```

---

## Phase 1: Analyze & Prepare Code Simplification

Use the same review base and stack checks as `/quality`. Include untracked
files and inspect `git diff "$QUALITY_REVIEW_BASE"`. Limit simplification
to changed source. Skip generated code, configs, lockfiles and tests.
Keep the pre-pass diff for comparison with any later failure.

## Phase 2: Code Simplification

Simplify only when it makes behavior easier to verify. Keep a service,
its callers and its types together. Parallelize independent areas when
worthwhile, respecting `AGENTS.md`, the user's limits and lane boundaries.
Give each reviewer the scoped diff and brief, including "Do not start
subagents. Do all the work yourself." The lead owns the combined changes.

Check references including neighboring tests before removing anything.
Preserve platform-specific behavior. Recheck the delta with `/quality` and
affected `/test` parity passes. Run package checks once on the combined
result in Phase 3. A changed commit invalidates prior evidence.

---

## Phase 3: CI Sync + Local Verification

### 3a. CI sync

Read `.github/workflows/ci.yml` and verify:
- Any new source directories are covered by existing test patterns
- Any new apps/packages would need new CI jobs (unlikely for typical changes)
- The `ci-pass` gate job includes all required jobs in its `needs` array

### 3b. Install dependencies (all apps)

Run in parallel — ensures lock files are in sync with package.json (mirrors CI's `npm ci`):

```bash
cd apps/desktop && npm install
cd apps/ade-cli && npm install
cd apps/web && npm install
npm install   # repo root: the Cloudflare Workers' one workspace
```

After install, check for uncommitted lock file changes — a dirty lock file means `package.json` was modified without regenerating the lock, which will break CI's `npm ci`:

```bash
git diff --name-only -- package-lock.json '*/package-lock.json'
```

This is a **hard gate**: if any lock file is dirty, stage it (`git add <path>`) and report it in the Phase 4 summary so the user commits it before pushing. Do not proceed past 3b with dirty lock files.

### 3c. Typecheck all apps

Run in parallel, as CI does (the `typecheck` job runs desktop and ade-cli; the `packages` job runs web):

```bash
cd apps/desktop && npm run typecheck
cd apps/ade-cli && npm run typecheck
cd apps/web && npm run typecheck
```

### 3d. Lint desktop

Mirrors the `lint-desktop` CI job: errors fail, and so does any `ade-ui/*`
warning count that grows past `lint-baseline.json` (see `docs/design/notices.md`).

```bash
cd apps/desktop && npm run test:lint-tooling && npm run lint:ci
```

### 3e. Full local test run

Run the desktop shards and CLI suite once. Parallelize within host CPU
and memory limits. Get the full desktop shard count from
`SUITES["test-desktop"].shards` in `scripts/ci/ci-scope.mjs`. Run
`npm --prefix apps/desktop run test -- --shard=<index>/<count>`
for every index from 1 through that count, plus
`npm --prefix apps/ade-cli run test:ci` once.

The desktop workspace has 4 projects (`unit-main`, `unit-renderer`, `unit-shared`, `integration-main`); sharding distributes across all of them automatically.

When a shard fails, rerun only failing or affected files following
`AGENTS.md`. Do not rerun unrelated shards. A project subset is useful
for diagnosis and cannot stand in for the initial full run.

### 3f. Build all apps

```bash
cd apps/desktop && npm run build
cd apps/ade-cli && npm run build
cd apps/web && npm run build
```

### 3g. Validate docs

```bash
node scripts/validate-docs.mjs
```

This validates the public Mintlify site (`docs.json` + `.mdx`) and the links in `docs/**/*.md`. Also run these checks for the internal `docs/` tree:

```bash
# Every features/<name>/README.md has a "Source file map" section.
for d in docs/features/*/README.md; do
  grep -q "Source file map" "$d" || echo "MISSING map: $d"
done

# PRD.md links resolve.
grep -oE "\[.*\]\([^)]+\.md\)" docs/PRD.md | \
  sed -E 's/.*\(([^)]+)\).*/\1/' | \
  while read -r p; do
    test -f "docs/$p" || echo "BROKEN LINK: $p"
  done
```

Both commands should produce empty output. Any `MISSING map:` or `BROKEN LINK:` line is a failure — fix the offending doc and re-run. Do not prompt the user; resolve autonomously.

All checks must pass. If any fail, fix and re-run only the failed step.

### 3h. Test-simplifier drift check (catch Phase 2 over-reach)

Compare failures with the pre-pass diff. Undo only simplifier changes
that caused a regression. Rerun the affected tests after any correction.
A required check must pass before handoff. Preserve tests that guard real
contracts.

### 3i. Cleanup lingering processes

Track the PIDs started by this run. If a worker remains, verify its identity
and ownership before terminating that specific process. Report any cleanup.
Never target processes by name or a shared app path.

### 3j. Local handoff

Return any new delta through the `/quality` review and `/test` evidence
rules before publication. Record the current branch, base, reviewed SHA,
tested SHA, tree, passing commands and any missing proof. Reuse checks on
unchanged inputs. Leave publication and remote review to `/ship` when
authorized. Follow `docs/playbooks/ship-lane.md` for remote gates.

---

## Phase 4: Summary

```
## Finalize Summary

### Code Simplification:
- Files simplified: X
- Key changes: [brief list]

### CI Verification:
- Lock files in sync: PASS
- Typecheck (desktop): PASS
- Typecheck (ade-cli): PASS
- Typecheck (web): PASS
- Lint (desktop): PASS
- Tests (desktop): PASS (X tests across N shards)
- Tests (ade-cli): PASS (X tests)
- Build (all apps): PASS
- Doc validation: PASS

### Cleanup:
- Orphan processes killed: N (PIDs: [list] or "none")

### Local handoff
- Branch, base, reviewed SHA, tested SHA, tree and required proof: [...]
- Remote checks and review: pending publication or fresh poll

### Status: Local checks passed / Issues found
```

---

## Completion Checklist

Report the actual result of each Phase 3 step and account for all Phase 2
changes. A local pass alone cannot establish that a PR is ready to merge.
