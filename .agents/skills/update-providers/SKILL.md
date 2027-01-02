---
name: update-providers
description: 'Plan a provider version bump on a pin-watcher PR branch (`pins/<item>`). Finds which agent provider the branch bumps, finds that provider''s newest stable version (even if newer than the PR''s), learns how DAEX pins it, reads every release between the current pin and the newest, sorts each change into three layers (works as-is / small DAEX change / new feature to design), and reports back for discussion. Research only: it changes no code and moves no pin until the owner decides. Use for /update-providers on a provider bump branch or /update-providers <provider> --models-only on any branch.'
---

# /update-providers — plan a provider bump

DAEX runs its own pinned copy of every agent provider. It never runs the
user's installed CLI. A pin moves only after a person checks the new version
in DAEX. This skill does the research for that check, on one provider, and
reports. **It changes no code, no pin file and no lockfile.** The owner reads
the report and decides what to build.

Policy and mechanics live in
[docs/features/onboarding-and-settings/agent-tools-cache.md](../../../docs/features/onboarding-and-settings/agent-tools-cache.md).
Read it first if any step below is unclear.

For a model launch without a pin PR, run `/update-providers grok --models-only`
(substitute the requested provider). Identify its current pin from step 3,
then do the catalog check and report only the catalog findings and open
questions. No bump branch or signed-in provider account is required.

## 1. Find the provider

1. Read the branch name and the PR (`gh pr view --json title,body,headRefName,files`).
   - SDK branches (`pins/<sdk>`, from `.github/workflows/agent-tool-pins.yml`)
     bump an npm SDK in `apps/desktop/package.json` and/or
     `apps/ade-cli/package.json`.
   - Pin-watcher branches are named `pins/<tool>` and change
     `apps/ade-cli/scripts/pins/<tool>.json` (see `.github/workflows/agent-tool-pins.yml`).
2. Map the change to one provider with the table in step 3. If the branch
   bumps more than one provider, stop and ask which one to plan.

## 2. Find the newest version

Find the newest **stable** release, even if it is newer than the one the PR
opened for. Do not use alpha, beta, preview or nightly tags.

- npm-pinned providers: `npm view <package> dist-tags --json` and `versions --json`.
- Pin-watcher providers: `cd apps/ade-cli && node scripts/pin-tool.mjs <tool> --latest-version`
  (needs no install; set `GITHUB_TOKEN` for qwen and kimi).
- Record three versions: the **current pin** (on `main`), the **PR's version**,
  and the **newest**. The plan covers current pin → newest.

## 3. Learn how DAEX pins it

| Provider | Tool name(s) in the tools cache | How the pin moves | Where DAEX uses it |
|---|---|---|---|
| Claude | `claude-code` | SDK pin PR: `@anthropic-ai/claude-agent-sdk` (SDK 0.3.N bundles Claude Code 2.1.N), then `npm run tools:manifest` in `apps/ade-cli` | `ai/claudeCodeExecutable.ts`, the Claude runtime in `chat/agentChatService.ts`, `claude*.ts` in `chat/`, fall-forward in `ai/claudeFallForward.ts` |
| Codex | `codex` | SDK pin PR: `@openai/codex`, then `tools:manifest` | `ai/codexExecutable.ts`, `chat/codex*.ts`, app-server feature gates in `chat/codexAppServerFeatures.ts`, fall-forward in `ai/codexFallForward.ts` |
| OpenCode | `opencode` | SDK pin PR: `@opencode/cli` + `@opencode/client`, then `tools:manifest` | `opencode/**` |
| Copilot | `copilot` (SDK runtime), `copilot-cli` (terminal CLI) | SDK pin PR: `@microsoft/copilot-sdk` (runtime is pinned from the lockfile; SDK and runtime must stay the same version), then `tools:manifest`. `copilot-cli` moves with `tools:pin` | `chat/copilotSdk*.ts`, `ai/acpExecutables.ts` (runtime resolver), `pty/pinnedProviderCli.ts` |
| Droid | `droid` | SDK pin PR: `@factory/droid-sdk` (the SDK in the app). The `droid` binary moves with `tools:pin` | `ai/droidExecutable.ts`, `chat/droidSdk*.ts` |
| Muse | `muse` | SDK pin PR: `@muse-code/sdk`, then `npm run tools:muse-pin` (the binary must pair with the SDK version) | `ai/museExecutable.ts`, `ai/museAuth.ts`, `chat/museSdkHost.ts`, fall-forward in `ai/museFallForward.ts` |
| Pi | `pi` (npm tree), `node` (runs Pi's CLI) | `tools:pin -- pi <version>` | `ai/piInstallation.ts`, `chat/piSdk*.ts` |
| Qwen | `qwen` | `tools:pin` (official standalone bundle with its own Node) | `chat/acpHost/acpDialects/qwen.ts`, `qwenSkillDefaults.ts` |
| Kimi | `kimi` | `tools:pin` | `chat/acpHost/acpDialects/kimi.ts` |
| Grok Build | `grok` | `tools:pin` | `chat/acpHost/acpDialects/grok.ts` |
| Devin | `devin` | `tools:pin` | `chat/acpHost/acpDialects/devin.ts`, `devinCloud.ts` |
| Antigravity | `antigravity` | `tools:pin` (GitHub releases of `google-antigravity/antigravity-cli`, checked against GitHub's asset digests) | `chat/acpHost/acpDialects/antigravity.ts`, `ai/antigravityAuth.ts`, `ai/antigravitySignIn.ts` |
| Node runtime | `node` | `tools:pin -- node` (newest Node 24 LTS) | `pty/pinnedProviderCli.ts` (Pi terminal) |

Paths are under `apps/desktop/src/main/services/` unless shown. Shared for
every provider: the pin files in `apps/ade-cli/scripts/pins/`, the manifest
`apps/ade-cli/src/services/tools/toolsManifest.generated.json`, the
self-update switches in `apps/desktop/src/shared/pinnedToolSpawnEnv.ts`, the
terminal launch in `pty/pinnedProviderCli.ts`, and the background-job model
in `chat/sessionNaming.ts`.

Read the provider's dialect or runtime file and its header comment before you
read any release note. The header records what DAEX relies on and which
version it was verified against.

## 4. Read every release between the pin and the newest

For each version after the current pin, up to and including the newest:

- Read the vendor's changelog or release notes (GitHub releases, the npm
  package's CHANGELOG, the vendor's docs changelog).
- Where DAEX depends on a protocol (ACP `initialize` capabilities, Codex
  app-server JSON-RPC, SDK types, CLI flags), compare the old and new
  package or binary directly: the `.d.ts` files, `--help` output,
  `codex app-server generate-json-schema`, or a captured ACP `initialize`.
  Download into a fresh `/tmp` directory. Never into `~/.ade/tools`.
- You may run the new build's `--version`, `--help` and an ACP `initialize`
  with a scratch `HOME`. Do not make model requests and do not use the
  owner's logins.
- Note every change to: protocol or SDK types, CLI flags DAEX passes,
  permission and approval behavior, session resume/fork/close, models and
  reasoning options, auth and login storage, self-update switches, config
  and session file formats (shared with the user's own CLI), Windows
  behavior, and anything a release calls breaking or deprecated.

## Catalog check for every bump and models-only review

1. Compare official provider model docs and release notes with the pinned
   CLI, SDK or ACP interface. Cite sources and separate confirmed launch ids
   from marketing names. Check aliases, removals, default, context, image
   support, effort tiers and access limits. Record unknowns if a live list
   requires sign-in. Never depend on a maintainer account or scrape docs at runtime.
2. Trace the starting list in `apps/desktop/src/shared/modelRegistry.ts`,
   `apps/desktop/src/shared/model-manifest.json` and
   `apps/account-directory/src/cloud/models.ts`. Preserve saved ids. Keep
   defaults broadly available. Put verified, restricted ACP choices such as
   Grok 5 Beta in `CLOUD_PREVIEW_MODELS` only when the session can confirm
   selection before dispatch. Verify both acceptance and refusal with no
   silent fallback, and an explicit model change and retry in the same chat.
   Check the daily listings for
   Copilot and OpenCode Zen/Go in `apps/account-directory/src/modelRegistry.ts`
   before proposing static entries. A registry change reaches new Cloud
   computers when the account directory deploys.
3. Check local signed-out guidance, a new Cloud draft without a provider
   identity, and the target runtime after sign-in and after switching accounts.
   A connected computer's private list cannot establish another computer's
   access. Check that a missing selection is explained before sending and
   that a model switch keeps the draft. Report what was verified, which
   paths need authenticated checks, and any differences on web and iPhone.

## 5. Sort every change into three layers

1. **Comes with the bump.** No DAEX change. The pin moves and it works
   (bug fixes, speed, new models that DAEX already lists from the account).
2. **Small DAEX change.** Not a new feature, but DAEX must adapt: a renamed
   flag, a new required argument, a changed event shape, a new self-update
   switch, a new model option to map, a test fixture to recapture.
   Name the file and the change.
3. **New feature to design.** A provider capability DAEX does not show yet
   (a new mode, a new tool type, new session controls, a new sign-in method).
   Describe what it does, where it could appear in DAEX (chat, Settings,
   terminal, mobile), and the questions the owner must answer. Do not design
   the UI alone.

Also list **risks**: anything that can break a running user (a removed flag,
a migration of shared files in `~/.<provider>`, an auth change), and whether
DAEX's fall-forward detection still matches (`ai/providerVersionRejection.ts`).

## 6. Report back

Write the report in chat, in this order:

1. Provider, current pin, PR version, newest stable version, and the source
   of each release note you read.
2. The three layers as three lists. Each item: version, change, effect on
   DAEX, file(s), size of the work.
3. Catalog findings, sources, verification gaps and proposed edits, even if the pin is current.
4. Risks.
5. What the owner must decide.
6. The exact commands to move the pin when approved (for example
   `npm run tools:pin -- grok 2.0.31` or the SDK pin PR plus
   `npm run tools:manifest`).

Then stop. Do not edit code, pins or lockfiles. When the owner decides, the
work follows the normal dev loop (`/quality`, `/test`, `/ship`).
