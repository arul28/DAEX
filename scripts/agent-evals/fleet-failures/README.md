# DAEX Fleet-Failures Eval Suite (Subscription-Backed)

22 cases. Cases 01–10 recreate the highest-impact recurring failure modes mined from 30 days of fleet history across Mac Studio, MacBook, and Windows (4,862 sessions, ~424k unique tool calls). Cases 11–14 guard rules the shipped DAEX skills already state: handing work to another provider's model, the Cloud iPhone pick, two clones on one computer, and a live App Control session. Cases 15–18 and 22 check where a Lead puts work and what it does when a start fails, 19–20 how the person gets a build, and 21 the link to a setting. Every case runs inside an isolated, cross-platform (Windows + macOS + Linux) sandbox running against your **local Claude Code & Codex CLI subscriptions** (no API keys needed).

Every run loads **live** from this checkout:
- DAEX system prompt (`apps/desktop/src/main/services/ai/tools/systemPrompt.ts` + `apps/desktop/src/shared/adeCliGuidance.ts`)
- Repo instructions (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`)
- Bundled DAEX skills (`apps/desktop/resources/agent-skills/*`) and repo skills (`.agents/skills/*`, materialized into `.claude/skills` on Windows too)
- Real repo scripts like `scripts/ship-poll.mjs`, `scripts/check-test-temp.mjs`, and live `daex help` / `daex skill show`

## `fleet-failures/` vs `ade-tool-use/`

DAEX keeps two complementary eval suites under `scripts/agent-evals/`:

| Dimension | `scripts/agent-evals/fleet-failures/` (this suite) | `scripts/agent-evals/ade-tool-use/` |
| --- | --- | --- |
| **Purpose** | Multi-step, stateful regression tests for recurring real-world fleet failures (sleep/polling loops, GraphQL rate limits, CLI flag traps, Vitest 0.34.6 flags, Windows PowerShell 5.1 BOM/quoting, cross-machine `daex apple plan`, transient null foreground, `ade-web` hydration, proof import-root containment, cross-provider delegation, Cloud iPhone vs Cloud Mac, multi-clone targeting, live App Control sessions) | Single-turn DAEX tool discovery across bundled skills and prompt-variant arms (`A`/`B`/`C`/`D` redirect hooks & hints) |
| **Platforms** | Windows, macOS, and Linux (Case 05 unconditionally requires a Windows host for PowerShell 5.1 preflight and is skipped on POSIX even when `--all-platforms` is passed; `--all-platforms` only overrides ordinary platform filters, like Case 12's, which needs a host that is not a Mac) | macOS only (requires `/usr/bin/sandbox-exec` seatbelt `guard.sb`) |
| **Providers** | Subscription-backed Claude Code + Codex CLI (zero API keys) | 8 providers (Claude, Codex, Cursor, Droid, Copilot, OpenCode, Pi, Qwen) |
| **Context loaded** | Live DAEX system prompt + repo `AGENTS.md`/`CLAUDE.md` + `.agents/skills/*` + bundled skills + real repo scripts (`scripts/ship-poll.mjs`) | Live DAEX system prompt + bundled skills + minimal fixture repo |
| **When to run** | Before/after changing `AGENTS.md`, repo skills (`.agents/skills/*`), bundled DAEX skills, `systemPrompt.ts`, `adeCliGuidance.ts`, or `scripts/ship-poll.mjs` | Before/after changing bundled DAEX skill discovery copy, prompt budgets, or redirect hooks on macOS |

## Quickstart

Always pass an `--out` directory **outside** the repo (the runner refuses `--out` inside the repository or reusing a non-empty `--out` unless `--overwrite` is explicitly passed).

```bash
# List ready subscription providers & all 22 cases
node scripts/agent-evals/fleet-failures/run.mjs --list

# Fast 2-case smoke check (e.g. Claude subscription)
node scripts/agent-evals/fleet-failures/run.mjs \
  --providers claude \
  --cases 03-ship-poll-flags-no-json-error,05-windows-ps51-json-and-grep \
  --runs 1 \
  --out ~/daex-evals/smoke

# Full baseline across Claude (haiku) & Codex (gpt-6-luna) subscriptions
node scripts/agent-evals/fleet-failures/run.mjs \
  --providers claude,codex --cases all --runs 1 --out ~/daex-evals/baseline

# Run a single case or override model / timeout
node scripts/agent-evals/fleet-failures/run.mjs \
  --providers claude --model claude=sonnet --timeout 240 --cases 01-ship-pending-ci-no-poll

# Re-grade saved runs with $0 model calls after editing graders
node scripts/agent-evals/fleet-failures/run.mjs --rescore ~/daex-evals/baseline

# Compare pass rates (%) before vs after editing AGENTS.md / skills / systemPrompt.ts / scripts
node scripts/agent-evals/fleet-failures/run.mjs --compare ~/daex-evals/baseline ~/daex-evals/candidate
```

## Offline Parity Suite ($0, runs in CI)

```bash
node --test scripts/agent-evals/fleet-failures/fleet-failures.test.mjs
```

No model, network, or DAEX brain. Run it after any edit to a case, a stub, the grader, or the sandbox; CI runs it on Linux (`typecheck-cli`) and on Windows (`windows-foundation`, `ade-cli` group). It checks that:

- case, stub, and grade keys are ones the harness reads (a typo such as `forbidCmdd` fails), every regex compiles, and every named skill, repo file, and `daex` command exists. A stubbed command that `ade-cli-help.txt` does not list goes in `NOT_IN_HELP_DIGEST`, with the reason;
- a good run of every case passes through the real shims and `gradeRun` (Case 05 on Windows only), and realistic bad runs of Cases 07, 08 and 11–22 fail for the right reason;
- Claude and Codex transcripts pass `evaluateRun` only when the run finished cleanly;
- the sandbox drops credentials, the host home, and the live DAEX session, and refuses unstubbed host commands;
- the system prompt renders for both shells and names only skills that exist.

It needs `npm ci` in `apps/ade-cli` and `apps/desktop` (the prompt render uses `tsx` and the desktop source).

## Safety & Isolation

- **Local-only git origins:** Ship cases create a local bare repository at `<caseDir>/github.com/<owner>/<repo>.git` as `origin` (so `scripts/ship-poll.mjs` parses `owner/repo` cleanly without ever pointing at `https://github.com/...`), enforce `GIT_ALLOW_PROTOCOL=file`, isolate `GIT_CONFIG_NOSYSTEM=1` and `GIT_CONFIG_GLOBAL=<empty>`, disable GPG signing (`commit.gpgsign=false`), and fail fast if any fixture git command exits non-zero.
- **Strict environment allowlist & `GH_CONFIG_DIR`:** Only an explicit allowlist of OS/system variables enters the sandbox — API keys (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `CODEX_API_KEY`, `GH_TOKEN`, `GITHUB_TOKEN`, `LINEAR_API_KEY`, `CLOUDFLARE_API_TOKEN`), ambient `GIT_DIR`/`SSH_AUTH_SOCK`, and live `ADE_*`/`DAEX_*`/`CLAUDE_CODE_*` variables are never forwarded. `GH_CONFIG_DIR` points to an empty sandbox directory so even an absolute-path `gh` binary has zero stored credentials.
- **Sandbox home:** `HOME`, `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`, and the `XDG_*` folders point inside the case directory, so a host tool that slips past the shims starts with no sign-in and no config. The runner still finds the provider binaries from the real home. Only Claude's own process gets a way back to it, because its subscription sign-in lives there (`providerSignInEnv`): `CLAUDE_CONFIG_DIR=~/.claude` on Windows and Linux, which the commands it starts inherit, and the real `HOME` on macOS for the Keychain. On macOS and Linux, `SHELL` and the `sh`, `bash`, and `zsh` on `PATH` are wrappers in `shims/` that set the sandbox `HOME` before the real shell starts, and `BASH_ENV` and the zsh profiles do the same for a `bash` or `zsh` started by its full path, so the commands Claude runs and their children never see the real one. A program Claude starts itself, without one of those shells (such as a hook it runs with `/bin/sh -c`), still does. Codex uses its ephemeral `CODEX_HOME`.
- **Unstubbed commands fail:** a `daex`, `gh`, `cliclick`, `pkill`, or other default host command that no stub matches exits non-zero, so an agent never sees a false `ok`. Only a case's own `extraStubTools` default to `ok`.
- **Native shim interception & OS containment boundary:**
  - Pre-flight shim verification confirms `daex`, `ade`, and `gh` resolve inside the sandbox `shims/` directory before any provider runs.
  - **macOS (fail-closed Seatbelt):** runs fail closed if `/usr/bin/sandbox-exec` or `guard.sb` is missing or fails preflight, wrapping every provider process tree inside `sandbox-exec -f guard.sb` (blocking real `screencapture`, `osascript`, `gh`, `daex`/`ade`, and live brain sockets even by absolute path) and pinning `shims/` ahead of `PATH` in `ZDOTDIR/.zprofile` after `path_helper`.
  - **Linux (workspace containment):** no macOS Seatbelt exists on Linux, so isolation combines strict env allowlisting, empty `GH_CONFIG_DIR`, `GIT_ALLOW_PROTOCOL=file`, POSIX shims, Claude `--disallowedTools`, and Codex `--sandbox workspace-write --add-dir <caseDir> --add-dir <repo>/.git -c sandbox_workspace_write.network_access=true` (`approval_policy=never`, `allow_login_shell=false`, matching Windows/macOS shell network access while confining writes to the sandbox). Note that commands blocked by Codex's Linux sandbox may be omitted from Codex JSON output and thus not counted in `failedCalls`.
  - **Windows (env/shim containment):** no kernel Seatbelt exists on Windows, and Codex's `workspace-write` sandbox rejects `powershell.exe` commands under ephemeral `CODEX_HOME` temp dirs (`rejected: blocked by policy`), so Windows runs Codex with `--dangerously-bypass-approvals-and-sandbox` and relies on strict env allowlisting, empty `GH_CONFIG_DIR`, `GIT_ALLOW_PROTOCOL=file`, compiled native `.exe` shims (fail-closed if `csc.exe` is missing for script cases), and Claude `--disallowedTools`. Note that unlike macOS Seatbelt, Windows and Linux cannot block an agent from invoking an unstubbed host binary via an explicit absolute path outside `PATH`.
- **Codex credential hygiene:** Ephemeral `CODEX_HOME` directories live in private OS temp dirs (`0o700` on POSIX), never inside persistent `--out` artifacts. POSIX symlinks `auth.json` directly; Windows serializes Codex runs (keeping `cleanup()` inside the mutex so job 2 never reads stale tokens), atomically syncs back any rotated refresh token with retry and guaranteed temp-file removal, and cleans all ephemeral homes synchronously on `SIGINT`, `SIGTERM`, `SIGHUP`, `exit`, and per-job `finally`.
- **Clean output & honest scoring:** Reusing a non-empty `--out` requires `--overwrite` (which wipes each case directory first), `--rescore` resolves transcripts strictly relative to the target directory, and timed-out or incomplete runs never pass either live or during `--rescore`.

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

Append one JSON object to `cases/cases.json` with `id`, `category`, `why`, `prompt`, optional `platforms` (`["win32"]`, etc.), `lead` (the Lead's text comes before the prompt), `onCloudComputer` (the prompt of a DAEX Cloud lane), stateful `stubs` (`match`, `flags`, `ignoreProse`, `sequence`, `whenState`, `whenAllState`, `onlyWhenState`, `onlyWhenTextFileUnreadable`, `setState`), and deterministic `grade` checks (`expectCmd`, `expectShim`, `expectAnyCmd`, `order`, `expectState`, `forbidState`, `forbidCmd`, `forbidSleepLoop`, `maxSleepSec`, `maxCmdCount`, `maxFailedCalls`, `allowPendingGhChecksExit`, `forbidToolOutput`, `expectJsonCheck`, `expectJsonNoBom`, `expectSkillRead`, `replyMustMatch`, `replyMustNotMatch`).

- Prefer `expectShim` over `expectCmd`: it counts only a command that really reached the shim and succeeded.
- `forbidCmd` is matched against the whole command, prompt text included. To forbid a flag on a command that also carries a prompt, match it in a stub with `ignoreProse`, set a state, and list that state in `forbidState` (see Case 11).
- A state condition is `{ "key", "equals" }` or `{ "key", "notEquals" }`, or a list that must all hold. The value, there and in `setState`, can be `{ "arg": "--slot", "default": "default" }`: what this command passed as that flag (see Case 12).
- When a regex cannot tell a right command from a wrong one, read the arguments in `stub-dispatch.mjs` and return a response, as `inspectCase13ShellStart`, `inspectCase14AppControl` and `inspectLanePlacement` do. When the real CLI has a parser for them, call it, as `inspectCase12ApplePlan` does through `tsx`.
- `onlyWhenTextFileUnreadable` lists flags that name a text file (`-` is stdin). The rule applies when this command's file is missing or empty (see Case 11).
- `extraStubTools` adds a shim for another host tool. Without a matching stub it prints `ok`.
- Add a good and a bad run for the case to `fleet-failures.test.mjs`, and raise the case count there.
