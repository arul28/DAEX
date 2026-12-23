# Configuration schema

A project's configuration is one machine-local file, `.ade/local.yaml`
(gitignored), resolved into a strict `EffectiveProjectConfig` that services
read at runtime. Some keys follow the DAEX account per repository.

## Source file map

- `apps/desktop/src/shared/types/config.ts`: every config type (`ProjectConfigFile`,
  `EffectiveProjectConfig`, `AiConfig`, `LaneEnvInitConfig`, `LaneTemplate`,
  `LaneCleanupConfig`, `AutomationRule`, …), `laneSetupScriptHasWork`,
  `defaultEffectiveGitConfig`, `NO_DEFAULT_LANE_TEMPLATE`,
  `PROJECT_CONFIG_CHANGED_ON_DISK`. Read the types here; this doc does not copy
  them.
- `apps/desktop/src/main/services/config/projectConfigService.ts`: read, coerce,
  merge, validate, save, reload listeners (the largest service in the app).
- `projectConfigCarryOver.ts`: the one-time `.ade/ade.yaml` carry-over, and the
  list of keys a file from the repository may set.
- `dataFolderCheck.ts`: what a repository may bring into the data folder
  (`gitAsk.ts` runs its questions to git). `localSettingsFile.ts`: reads and
  saves `local.yaml` by whose it is.
- `localYamlApiKeys.ts`: moves plaintext `ai.apiKeys` out of the file into the
  machine key store.
- `projectConfigAccountLayer.ts`, `projectConfigAccountKeys.ts`: keys that
  follow the account.
- `laneOverlayMatcher.ts`: lane overlay matching.
- `apps/desktop/src/main/services/lanes/laneEnvInitMerge.ts`: the one merge
  kernel for lane env init.
- `apps/desktop/src/renderer/lib/projectLocalConfig.ts`
  (`saveProjectLocalConfig`): the renderer's save with retry.

## Reading and saving

- `local.yaml` parses into the lenient `ProjectConfigFile` (every field
  optional), then defaults, merges and validates on every read. The parsed file
  is cached by file identity; validation still runs each read.
- `projectConfigService.get()` returns a `ProjectConfigSnapshot` (`shared`,
  `local`, `effective`, validation, hashes). `shared` is empty unless the
  repository has its own `local.yaml` (below); `save` discards it.
- **Edits made outside DAEX are never overwritten.** A save with
  `baseLocalHash` (the snapshot's `trust.localHash`) is refused with
  `project_config_changed_on_disk` when the file no longer hashes to it.
  `saveProjectLocalConfig` re-reads and re-applies up to three times. The hash
  includes a fingerprint of account values, so a window that read older
  account values is refused too.
- A `local.yaml` that does not parse is logged
  (`project.config_reload.snapshot_failed`) and picked up on the next write.
- **No new plaintext keys.** A write keeps an `ai.apiKeys` entry only when the
  file already holds that exact value; new keys go to the key store first
  (`storeOfferedApiKey`). Existing file keys move to the store
  (`localYamlApiKeys.ts`) unless the store's default holds a different value.

## No trust gate

DAEX does not read repository-committed `.ade/ade.yaml`. If one is in the
working tree, the first read carries only non-executable keys (`project`,
`environments`, `github`, `ai`, `linearSync`, `browser`) into
`local.yaml`, local values winning, then deletes the legacy file. Executable
keys (`testSuites`, `laneOverlayPolicies`, `automations`, `laneEnvInit`,
`laneTemplates`, `defaultLaneTemplate`, `git`, `laneCleanup`, `ui`) and the
top-level `providers` bag are dropped. The carried `ai` value is allowlisted:
model ids and toggles carry; permissions, keys, endpoints, hooks and commands do
not. `github.prTranscriptGists` (uploads chats to pull requests) is dropped too.
It logs `projectConfig.carryOver` with counts; an unreadable file is left in place
(`projectConfig.carryOver.unreadable`) and the project still opens.

`ProjectConfigTrust` is only compatibility metadata for the change-detection
hashes. There is no approval verdict and no `getExecutableConfig`; use
`getEffective`.

## What a repository can bring

The data folder lies inside the checkout, so a repository can have files for it.
`dataFolderCheck.ts` covers the whole folder with one rule: what is not on its
list of shared names is private to a computer.

- **Shared:** `skills/`, `templates/`, `workflows/` (links too),
  `project-icons/`, `.gitignore` and `ade.yaml`. Names where DAEX acts on
  nothing it finds are let through as well: a team's own `scripts/`, `docs/` and top-level
  `.md` and `.txt` files, and what old versions left to be committed. DAEX must
  not use such a name for anything (`UNUSED_FOLDERS`, `UNUSED_FILES`). A new
  shared file has to be added to the list; a new private one needs nothing.
- **Private, named by the repository:** the project does not open. The error
  (`project_private_files`) names the files and the git commands to take them
  out. An open project closes when a pull or a checkout brings such a file. The
  same goes for a link or a submodule in place of a private folder.
- **Left on disk by a pull that stopped** (a full disk, a name too long): git
  names no such file, so DAEX compares (`leftByGit.ts`). A new private file
  counts as the repository's when its text is exactly what git writes for a
  commit that was there to be pulled when the file was written: one the followed
  branch or a remote's main branch stood at then, or the one that was fetched
  last. A pull that merges can put lines of the person's own in such a file, or
  move it along with a folder that was renamed, so the file is compared with
  git's own merge of the two as well (git 2.38 or later). A file the person took
  out of git (`git rm --cached`) stays theirs: HEAD had it after it was written,
  and either still contains that commit or had it before the remote did. The
  error names up to 20 of the files. The person moves or deletes them and opens
  the project again.
- **Too much to look through** is refused too: more names than git can list in
  64 MB, or more than 200 comparisons.
- **The person's own files in the repository** are fine. A project this computer
  used before the check existed keeps every name its repository has. The project
  list says so (`projectRegistry.databaseUse`: the database there is the one this
  computer opened), never a file in the folder. After that a name is the person's
  when its file was on disk before git put anything new in the folder.
  `secrets/data-folder-check.json` holds these names, git's state and the time of
  the last look; it moves with the folder.
- **Names that only look the same** (`Local.yaml` where the disk keeps case
  apart) are not the file DAEX reads and give a repository nothing.
- **`local.yaml` and `cto/identity.yaml`** do not stop a project. The scout does
  not read or write a repository's `cto/identity.yaml`. For `local.yaml` see
  below.

The check runs before DAEX makes, moves or reads anything in the folder: when a
project is added, cloned and opened, when it gets an icon, and before a reader
looks into a project that is not open. `watchDataFolder` keeps looking while it
is open. With git's state unchanged it reads a few file times and does not start
git. While git is at work, or gives no answer, a project that this computer did
not use before does not open yet.

**Out of "commit all".** `ensureLocalIgnoreRules` keeps the folder out of git on
the person's side: a rule in the repository's `info/exclude` at the top of its
main checkout, and the folder's own `.gitignore` with `*` in a linked worktree
(it shares `info/exclude` with the other checkouts), a subfolder of a checkout
and a project with no git yet. A data folder that is a link gets a rule of its
own in `info/exclude`, as `.daex/` does not match a link. A repository's
`.gitignore` wins over `info/exclude`, so after the project opened, after each
change in git and after each change to one of those files the watcher asks git
whether it would list private files. If so, `keepDataFolderOutOfGit` writes the
folder's own `.gitignore`, which wins last. A
repository made while the project is open gets the rules at the next look.

### A `local.yaml` that is part of the repository

- It sets only the keys the carry-over list allows. They show as the snapshot's
  `shared` layer, and the person's settings win over them.
- `ai.permissions` from the repository can only hold agents back (plan, edit,
  default and auto modes for a provider, read-only and edit for the CLI, a
  read-only or workspace sandbox, a budget), and only while the person has not
  set `ai.permissions` or `ai.chat`. `ai.customModelSlugs` is refused.
- A key of the repository's that is not valid is left out by itself and named
  with the refused ones.
- DAEX never writes it. The person's settings are in `secrets/local.yaml` in the
  data folder. A person who commits their own `local.yaml`, or whose file a pull
  replaces while the project is open, keeps their settings: they go to that copy.
  Once the copy exists it is the person's settings for this project, also after
  the repository drops its file.
- `snapshot.repositorySettings` names what is not used. Settings > Project >
  Lanes shows it in a banner the person can close, and `daex lanes create` in
  one line.
- While git is writing the file or the person's copy, `get()` answers with the
  settings from before (`waitsForGit()` says so), and a save is refused with "Try
  again in a moment". With none from before, it answers with the keys above and
  the person's copy, but not with a copy that is as new as what git writes.

## Settings that follow the DAEX account

Some keys follow the account per repository (rows under `repo:<normalized
origin>` in the account store, the same scope as automation rules). The key
table is `projectConfigAccountKeys.ts`: PR polling, transcript gists and
branch mapping, Jira project keys (joined), the Linear batch prompt, most of
`ai.*` (`customModelSlugs` joined), `laneEnvInit` and each test suite
(`tests.suite.<id>`). These stay on the computer: `ai.apiKeys` (the key store),
`ai.localProviders`, `ai.customProviders`, `ai.chat.continueAfterRestart`, `ai.chat.jevZenCreditEnabled` (spends this
computer's Zen sign-in), the `writablePaths` lists, `browser`, and
`linearSync` (no runtime code reads it).

A key with a `home` in that table is saved elsewhere. Only a person's change
writes its row; a file's value is never moved up.

- `account`: one value for every project on every computer (scope `all`). The
  chat's smart switches, prompt suggestions, `sendOnEnter` and
  `scheduledWorkPaused`. Then the old repository row, then the file. A pause
  that only this computer's file has stays on until someone resumes here; any
  other replaced value gets the notice below.
- `computer`: `ai.disabledProviders`, under `device.<id>.`, for everything on
  that computer (personal chats and scouts too). The row holds what a person
  turned off there and `ai.enabledProviders` what they turned back on; a
  project also keeps off what its own file or old repository row lists.

- **Read**: the account value wins over the file. With no sign-in, no account
  store or no Git remote, the file alone decides.
- **Move**: on sync, each key the account lacks is written to it
  (write-if-absent). A different value keeps the account's and records a notice
  ("Use this computer's value" / "Keep") where the setting is edited. Until the
  first move for the signed-in account, the file alone is the setting. A value
  the file got from the account is never moved back, including after a sign-in
  to another account.
- **Save**: a changed value goes to the account; a cleared value removes the
  row. If the account store refuses, the whole save fails and rows already
  written get their earlier values back.
- **Held on this computer**: a credential-shaped key (for example `API_TOKEN`
  in a suite's `env`), an absolute path in a path key (`cwd`, `source`, `dest`,
  `composePath`, the setup script paths), or a value over 16,000 characters
  stays in the file; Settings says why.
- **Checked**: an account value must pass validation alone, or this computer
  ignores it.
- For one release DAEX mirrors account values into `local.yaml` so an older
  DAEX on the same computer still reads them.

## Notable fields

- **`project.iconPath`**: input to `projectIconResolver`. Must be inside the
  project, one of `.ico .jpeg .jpg .png .svg .webp`, at most 10 MB. A picked
  file outside the project is copied to `.ade/project-icons/<contentHash>.<ext>`.
  `null` turns off auto-detection.
- **`browser`** (`linkOpenMode`: `in-app` | `external`; `autoOpenDevServer`,
  default true): machine-local by intent; invalid values are dropped so a typo
  falls back to the default. Written by `BrowserLinksSection.tsx`.
- **`laneOverlayPolicies`**: match lanes by id, type, name/branch regex or tag
  and override env, cwd, test suites, port range, proxy hostname or env init.
  Multiple matches merge top to bottom (later wins per field); `testSuiteIds`
  intersect.
- **`laneEnvInit`** (env files, docker, dependencies, mount points, copy paths,
  setup script) runs at lane creation. Project, overlay and template scopes
  merge through `laneEnvInitMerge.ts`: lists concatenate, `docker`
  shallow-merges, `setupScript` is last-wins. `laneSetupScriptHasWork` is the
  one "is anything configured" check, so a script with only
  `injectPrimaryPath` is dropped and a Windows-only script saved on macOS is
  kept. Shell semantics:
  [lanes/runtime.md](../lanes/runtime.md#setup-script-execution).
- **`laneTemplates`**, `defaultLaneTemplate`: a template's `portRange` is only a
  fallback; the lane's port lease always wins, so pin a range with an overlay.
  `NO_DEFAULT_LANE_TEMPLATE` (`"__ade_none__"`) means "no default", distinct
  from absent.
- **`laneCleanup`** (day-based keys; build output 7 days and "Ask me" after 14
  days are on without being set). Older hour-based keys are read into day keys
  and never written back. UI: `settings/health/HealthCleanups.tsx`. Rules:
  [Storage and recovery](../storage-and-recovery/README.md).
- **`automations`**: `AutomationRule` in `config.ts`.
  `coerceAutomationGuardrails` drops legacy `maxDurationMin` / `budgetUsd`;
  agent limits come from `normalizeAutomationAgentLimits`
  ([guardrails](../automations/guardrails.md#agent-limits-opt-in)).
- Port allocation, the proxy and OAuth redirect settings are runtime state, not
  YAML.

## AI config

- **Custom providers and model slugs** (`ai.customProviders`,
  `ai.customModelSlugs`) feed DAEX's managed OpenCode config and the model
  picker. `coerceAiConfig` drops a provider missing `id`, `baseURL` or models.
- **`ai.disabledProviders`**: providers switched off on their Settings page.
  They keep their tile and page but offer no models anywhere, and DAEX does not
  read their model lists or limits in the background. Ids are never
  validated against the current provider list (a newer build's id must not
  re-enable a provider elsewhere).
- **Replace semantics.** `customProviders`, `customModelSlugs` and
  `disabledProviders` replace on merge: absent keeps, `[]` clears. The same
  merge runs on the `ai.updateConfig` patch path, where a union would make
  removal impossible. The UI writes whole lists.
- **Chat switches** in `AiChatConfig`: `scheduledWorkPaused` (pause durable
  wakeups, cron and `/loop`; overdue work catches up once),
  `piExtensionsEnabled` (default true; only in `edit` / `full-auto`, only
  `~/.pi/agent/extensions`), `claudePluginUiEnabled` (default false),
  `promptSuggestionsEnabled` (default false), `smartDecisionsEnabled` (default
  true) with its group switches, `jevZenCreditEnabled` (default false),
  `modelHintMode`. Behaviour lives in the [chat docs](../chat/README.md).
- **Helper models are not configurable.** `featureModelOverrides`,
  `featureReasoningOverrides` and `sessionIntelligence.*.modelId` still parse
  but do not pick a model; background naming uses the cheap helper per provider
  (`shared/backgroundUtilityModel.ts`) or the session's model. Legacy
  `ai.chat.autoTitle*` keys migrate into `sessionIntelligence.titles.*` on read
  and are not written back.

## Merge and validation

- `local` is the person's settings; `shared` is empty except as described in
  [What a repository can bring](#what-a-repository-can-bring). Arrays of `testSuites`,
  `laneTemplates`, `automations` and `laneOverlayPolicies` merge by `id`.
- `EffectiveProjectConfig` always has full defaults for `git`, `version` and
  required arrays. Build the git block with `defaultEffectiveGitConfig()`, in
  tests too.
- Validation is best-effort: ids non-empty and unique, `command` arrays
  non-empty. Unknown fields warn rather than fail, so older builds open newer
  configs.

## Gotchas

- **New `ai.*` fields need `coerceAiConfig` and `mergeAiConfig`** and the
  `AiConfig` type, or they are dropped silently.
- **`.ade/.gitignore` is `*` plus an allowlist** (`templates/`, `skills/`,
  `workflows/linear/`, `project-icons/`), so new runtime files stay out of git.
  One that is only `*` is DAEX's own local rule: the project shares nothing.
- **Hot reload is best-effort.** Process env, overlays and AI mode apply to new
  launches.
- **IPC**: `ade.projectConfig.get`, `validate`, `save`, `diffAgainstDisk`; a
  `changed` event follows every save.
