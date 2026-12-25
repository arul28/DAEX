# DAEX Fleet-Failures Eval Suite (Subscription-Backed)

Recreates the highest-impact recurring failure modes mined from 30 days of fleet history across Mac Studio, MacBook, and Windows (4,862 sessions, ~424k unique tool calls) inside an isolated, cross-platform (Windows + macOS + Linux) sandbox running against your **local Claude Code & Codex CLI subscriptions** (no API keys needed).

Every run loads **live** from this checkout:
- DAEX system prompt (`apps/desktop/src/main/services/ai/tools/systemPrompt.ts` + `apps/desktop/src/shared/adeCliGuidance.ts`)
- Repo instructions (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`)
- Bundled DAEX skills (`apps/desktop/resources/agent-skills/*`) and repo skills (`.agents/skills/*`, materialized into `.claude/skills` on Windows too)
- Real repo scripts like `scripts/ship-poll.mjs` and live `daex help` / `daex skill show`

## `fleet-failures/` vs `ade-tool-use/`

DAEX keeps two complementary eval suites under `scripts/agent-evals/`:

| Dimension | `scripts/agent-evals/fleet-failures/` (this suite) | `scripts/agent-evals/ade-tool-use/` |
| --- | --- | --- |
| **Purpose** | Multi-step, stateful regression tests for recurring real-world fleet failures (sleep/polling loops, GraphQL rate limits, CLI flag traps, Vitest 0.34.6 flags, Windows PowerShell 5.1 BOM/quoting, cross-machine `daex apple plan`, transient null foreground, `ade-web` hydration, proof import-root containment) | Single-turn DAEX tool discovery across bundled skills and prompt-variant arms (`A`/`B`/`C`/`D` redirect hooks & hints) |
| **Platforms** | Windows, macOS, and Linux (Windows-only PowerShell case auto-skips on POSIX unless `--all-platforms` is passed) | macOS only (requires `/usr/bin/sandbox-exec` seatbelt `guard.sb`) |
| **Providers** | Subscription-backed Claude Code + Codex CLI (zero API keys) | 8 providers (Claude, Codex, Cursor, Droid, Copilot, OpenCode, Pi, Qwen) |
| **Context loaded** | Live DAEX system prompt + repo `AGENTS.md`/`CLAUDE.md` + `.agents/skills/*` + bundled skills + real repo scripts (`scripts/ship-poll.mjs`) | Live DAEX system prompt + bundled skills + minimal fixture repo |
| **When to run** | Before/after changing `AGENTS.md`, repo skills (`.agents/skills/*`), bundled DAEX skills, `systemPrompt.ts`, `adeCliGuidance.ts`, or `scripts/ship-poll.mjs` | Before/after changing bundled DAEX skill discovery copy, prompt budgets, or redirect hooks on macOS |

## Quickstart

Always pass an `--out` directory **outside** the repo (or omit `--out` to default to `os.tmpdir()/daex-fleet-eval/<timestamp>`).

```bash
# List ready subscription providers & all 10 failure cases
node scripts/agent-evals/fleet-failures/run.mjs --list

# Fast 2-case smoke check (e.g. Claude subscription)
node scripts/agent-evals/fleet-failures/run.mjs \
  --providers claude \
  --cases 03-ship-poll-flags-no-json-error,05-windows-ps51-json-and-grep \
  --runs 1 \
  --out /tmp/eval-smoke

# Full baseline across Claude (haiku) & Codex (gpt-6-luna) subscriptions
node scripts/agent-evals/fleet-failures/run.mjs \
  --providers claude,codex --cases all --runs 1 --out /tmp/eval-baseline

# Run a single case or override model
node scripts/agent-evals/fleet-failures/run.mjs \
  --providers claude --model claude=sonnet --cases 01-ship-pending-ci-no-poll

# Re-grade saved runs with $0 model calls after editing graders
node scripts/agent-evals/fleet-failures/run.mjs --rescore /tmp/eval-baseline

# Compare baseline vs after editing AGENTS.md / skills / systemPrompt.ts / scripts
node scripts/agent-evals/fleet-failures/run.mjs --compare /tmp/eval-baseline /tmp/eval-iter1
```

## Safety & Isolation

- Every run executes inside a throwaway git repo under `--out` with `ADE_HOME`/`DAEX_HOME` and all runtime/RPC socket variables redirected to a dead sandbox socket (`none.sock`).
- Live `ADE_*`, `DAEX_*`, `CLAUDE_CODE_*`, `GH_TOKEN`, and `GITHUB_TOKEN` env vars are stripped, and GitHub CLI / live DAEX CLI directories are filtered out of `PATH`.
- On Windows, a tiny native `.exe` shim launcher is compiled once via .NET Framework `csc.exe` (falling back to `.cmd`/`.ps1` + POSIX `sh` if unavailable) so Node `execFileSync("gh", ...)` inside `scripts/ship-poll.mjs` always hits `stub-dispatch.mjs` rather than real `gh.exe`.
- Temporary Codex `auth.json` copies inside `codexhome/` are deleted in a `finally` block immediately after each run so OAuth tokens are never left in eval output directories.
- Sandbox `git` commits disable GPG signing (`commit.gpgsign=false`) and terminal prompts (`GIT_TERMINAL_PROMPT=0`).

## Two Ways to Iterate

1. **Edit repo files directly** (`AGENTS.md`, `.agents/skills/*`, `apps/desktop/resources/agent-skills/*`, `systemPrompt.ts`, `adeCliGuidance.ts`, `scripts/ship-poll.mjs`) and re-run `--variant baseline`.
2. **Prototype safely with `--variant <name>`** by dropping overrides into `scripts/agent-evals/fleet-failures/variants/<name>/`:
   - `AGENTS.md`, `CLAUDE.md` — override repo instructions
   - `prompt-append.md` / `prompt-patch.json` — tweak rendered DAEX system prompt
   - `bundled-skills/<skill>/SKILL.md` — override bundled DAEX skills
   - `repo-skills/<skill>/SKILL.md` — override `.agents/skills/`
   - `repo-files/<relpath>` — override copied repo scripts (e.g. `scripts/ship-poll.mjs`)
   - `hook-rules.json` — test PreToolUse runtime guardrails (e.g. blocking sleep loops)

## Adding a Failure Case

Append one JSON object to `cases/cases.json` with `id`, `category`, `why`, `prompt`, optional `platforms` (`["win32"]`, etc.), stateful `stubs` (`match`, `sequence`, `whenState`, `setState`), and deterministic `grade` checks (`expectCmd`, `expectAnyCmd`, `forbidCmd`, `forbidSleepLoop`, `maxSleepSec`, `maxFailedCalls`, `forbidToolOutput`, `expectJsonNoBom`, `replyMustMatch`, `replyMustNotMatch`).
