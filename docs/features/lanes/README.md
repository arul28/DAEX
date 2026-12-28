# Lanes

A lane is DAEX's unit of parallel work: one git branch in its own worktree
folder, with its own chats, terminals, ports, proxy hostname, OAuth callbacks,
environment setup and health checks. The project's own folder is the primary
lane. Its stored name is "Primary"; every screen calls it **Main checkout**
through `laneDisplayName(lane)` (`apps/desktop/src/shared/laneDisplayName.ts`).
Write new copy as "main checkout", and never change the stored name or
`laneType: "primary"`.

Commands use `daex`; `ade` still works.

Detail docs:

- [worktree-isolation.md](./worktree-isolation.md): worktree mechanics, per-lane state, saved work after a delete.
- [runtime.md](./runtime.md): environment setup, templates, ports, proxy, preview, diagnostics, main checkout packages.
- [oauth-redirect.md](./oauth-redirect.md): OAuth callback routing across lanes.
- [lane-sharing.md](./lane-sharing.md): sharing one lane with another DAEX account.

## Source file map

Services live in `apps/desktop/src/main/services/lanes/`; the brain
(`daex serve`, `apps/ade-cli/src/bootstrap.ts`) runs them, and desktop main
uses them only where no runtime is bound.

| File | Owns |
|---|---|
| `laneService.ts` | Lane CRUD, worktree lifecycle, status, rebase, branch switching, drift, issue links, archive, delete, the worktree reconcile. |
| `laneStartResolver.ts`, `laneCompareBase.ts` | Start choice -> ref and commit; the compare base. |
| `laneBranchNaming.ts`, `laneBranchVarResolver.ts` | Branch pattern, custom branch-variable planning & AI/MCP directives, typed-name clash checks, auto-create placeholder and rename, Rename branch. |
| `laneBranchDrift.ts`, `laneBranchHistory.ts` | Drift detection; HEAD-reflog branch history for PR matching. |
| `laneBuiltOnMerged.ts` | Replay boundary for a lane built on squash-merged work. |
| `defaultBranchAutoPull.ts` | Fast-forwards the main checkout's default branch. |
| `laneFolderRemoval.ts`, `worktreeResidualCleanup.ts`, `laneWorktreeNaming.ts`, `../processes/laneFolderProcessReaper.ts` | Safe folder removal (reaps processes inside the lane folder on archive/delete/reclaim and trash sweep, move-aside on delete everywhere and reclaim on Windows), residual retries, managed folder names (`<slug<=40>-<laneId[0:8]>`). |
| `hotSparePool.ts`, `hotSpareFs.ts`, `hotSpareMaintenance.ts`, `hotSpareEligibility.ts`, `gitIndexStatPatcher.ts`, `depTreeManifest.ts` | Local hot-spare worktree pool (`.ade/worktrees/.spare-pool/`), cross-platform FS/lock/CoW helpers, recovery & eviction, fail-closed repo eligibility detector, strict binary `.git/index` v2/v3/v4 stat patcher, dependency safety scanner & recursive integrity manifest for safe lane recycling. |
| `laneUpstreamPush.ts` | A new lane's best-effort `git push -u`, in the background; delete stops it, rename and reclaim wait for it. |
| `laneWorktreeLockService.ts` | Database lease for worktree-mutating operations. |
| `deletedLaneSnapshots.ts` | What a delete or discard would lose, kept as git refs for 30 days. |
| `laneUsageTombstone.ts` | Counters a deleted lane leaves for lifetime stats. |
| `laneEnvironmentService.ts`, `laneEnvironmentSetup.ts`, `laneEnvironmentProcesses.ts`, `laneEnvInitMerge.ts`, `laneOverlayContext.ts`, `setupScriptConfig.ts` | Environment setup; `runLaneEnvironmentSetup` is the one entry point. |
| `laneTemplateService.ts`, `laneDependencyStatus.ts` | Templates; main checkout package status. |
| `portAllocationService.ts`, `laneProxyService.ts`, `oauthRedirectService.ts`, `runtimeDiagnosticsService.ts` | Ports, `*.localhost` proxy, OAuth, health ([runtime.md](./runtime.md)). |
| `laneLaunchContext.ts` | Launch cwd/env for terminals and tools, kept inside the worktree. |
| `laneListSnapshotService.ts` | Lane snapshots with presence, conflict status, session counts. |
| `laneFinishService.ts`, `primaryCheckoutSync.ts` | Off-worktree Finish / Undo merge to the default branch for non-GitHub projects, crash-safe pending finish/undo journal, and main checkout fast-forward sync. |
| `laneShareRightsStore.ts` | Host-side rights and guest counters of lane shares. |

Elsewhere: `adeActions/registry.ts` (`lane.*` actions),
`adeCloud/cloudComputerLaneHold.ts` + `cloudComputerRules.ts` (one lane per
cloud computer), `git/` (`daexAutoSaveService.ts`, `gitHistorySafety.ts`, `branchSafety.ts`, `projectMutationLock.ts`, [Shared git engine](#shared-git-engine)),
`prs/pullRequestRowCleanup.ts`, `config/laneOverlayMatcher.ts`,
`shared/removeTreeOffProcess.ts`. Shared: `apps/desktop/src/shared/laneStart.ts`,
`laneBranchName.ts`, `laneBaseResolution.ts`, `laneDisplayName.ts`,
`laneNameFallback.ts`, `laneEmoji.ts`, `laneCreator.ts` ([Who made a lane](#who-made-a-lane)), `uuid.ts` (`requireNormalizedUuid`),
`types/lanes.ts`.

Renderer (`apps/desktop/src/renderer/`):

| File | Owns |
|---|---|
| `components/lanes/LanesPage.tsx` | Page, selection, deep links, branch switch dialog. |
| `components/lanes/useLanesPageMachines.ts`, `state/laneMachineRouting.ts`, `state/projectMachines.ts` | One lane list across machines; fail-closed routing (`resolveLaneTarget`). |
| `state/crossMachineLanes.ts` | The cross-machine union: other machines' lanes, sessions and PRs; reachability, the "reconnecting" set. |
| `state/crossMachineLaneMemory.ts` | Other machines' slices kept in memory per repository (a project switch back) and saved per account for the next launch (lanes, and their pull requests as bookmarks); the "Reconnecting... - updated N min ago" line. |
| `state/crossMachineSessionFeeds.ts` | Other machines' session and chat events, the narrow session reads they trigger, and feed health. |
| `state/persistedLaneCache.ts` | Each tab's lane list saved for the next launch; another machine's list carries its account. None on the web client. |
| `components/lanes/lanePinKeyedState.ts`, `laneAgents.ts`, `overview/useLaneOverviewData.ts`, `laneGitListCache.ts` | Per-copy caches (by pin key) for PR chips, the agent roster, lane detail and the Git pane's lists, so a remount paints at once. |
| `components/lanes/sidebar/` | Sidebar list, rows, Computer filter, bulk menus. |
| `components/lanes/overview/` (`LaneDashboard.tsx`, `LaneGitActionsPane.tsx`, `LaneDiffPane.tsx`) | Lane detail, git actions, diff. |
| `components/lanes/RestingCloudLaneDetail.tsx` | An asleep DAEX Cloud lane. |
| `components/lanes/LaneCatchUpMenu.tsx`, `laneCatchUp.ts` | Catch up. |
| `components/lanes/LaneBranchDrift.tsx` | Drift chips. |
| `components/lanes/CreateLaneDialog*.tsx`, `LaneStartPicker.tsx`, `lib/pendingLaneCreates.ts` | New lane dialog; background create against the binding fixed at submit. |
| `components/lanes/ManageLaneDialog.tsx`, `LaneContextMenu.tsx`, `laneContextMenuItems.tsx` | Manage/archive/delete; `buildLaneMenuGroups`, the one action inventory (shared with Work). |
| `components/lanes/laneDelete/` | [The one delete window](#one-delete-window): `useLaneDelete` (choices, checks, ticks), `LaneDeleteForm`, `openLaneDelete`, `runLaneDeletes`. |
| `components/lanes/lanePageModel.ts` | `selectLanePrs` / `selectChatPrs` ([PRs](../pull-requests/README.md#lane-surfaces-and-chat-surfaces-need-two-different-selectors)). |
| `hooks/useLaneListInvalidation.ts`, `lib/laneReadCache.ts`, `lib/laneDeleteProgress.ts` | Event-driven refresh, read coalescing, delete progress. |
| `components/laneShare/` | Lane sharing UI (owner; `guest/` for the guest). |

iOS: `apps/ios/ADE/Views/LanesTabView.swift` and `Views/Lanes/` (list, create,
detail, `LaneDetailGitActionsPane` as the git surface, manage, branch picker,
recently deleted, `LaneDeeplinkHelpers` minting `daex://lane/<id>`).

## Gotchas and fragile areas

- **Half-created worktrees must stay invisible to the reconcile.** A worktree is in `git worktree list` before its lane row exists. `createWorktreeLane` and `importBranch` hold `trackPendingWorktreeCreation` across that window. Any new code that runs `git worktree add` and then inserts a lane must do the same. The lanes table is a CRR, so no unique index can enforce it; `repairDuplicateManagedWorktreeLanes` dedupes leaks.
- **A lane row can disappear without a delete.** The reconcile reaps lanes whose worktree is gone from git and disk. Code that removes a folder temporarily must hold a pending marker or archive the lane first.
- **Deleting a lane detaches its PRs, it does not delete them** (`pullRequestRowCleanup.ts`). A branch switch keeps previous-branch PRs on the lane. Lane-scoped queries on `pull_requests` add `detached_at is null`. See [Detached PR rows](../pull-requests/README.md#detached-pr-rows).
- **`LaneListSnapshot.adoptableAttached` must keep being emitted** (always `false`): shipped iOS builds decode it as a required `Bool`.
- **Main checkout protection** (`is_edit_protected = 1`) is enforced in `laneService`, not the database. It cannot be renamed or deleted.
- **Repair runs on every `lanes.list`.** A new drift-prone field needs a repair routine.
- **Lane list cache** is 10 s (`LANE_LIST_CACHE_TTL_MS`); pass `refresh: true` after a git operation.
- **The git repo cache is keyed by common git dir** and by the question (`rev-parse:<cwd>:<ref>`), never the caller. Invalidation lives in `runGit` and fires on failure too; git spawned another way relies on the 1.5 s TTL. A new ref-changing verb goes into `REF_AFFECTING_GIT_VERBS`.
- **Mutations bypass the 12-slot git semaphore** on purpose (some run for minutes).
- **Worktree paths stay absolute.**
- **Every lane action carries the lane's pin.** Unroutable lanes fail closed; lane ids can repeat across machines, so selection uses machine id plus lane id.
- **Open in is one inventory** (`buildLaneMenuGroups`); do not add a second editor picker.
- **The Lanes page stays mounted while its project is parked, and must be inert then.** No call, timer, poll, subscription, key handler or portal while another project is in front. A new read goes through `useGatedReadEffect`, a new key handler through `usePageKeydown`, and a new menu or dialog reads `useProjectPageShown()`. See [Architecture > Kept project pages](../../ARCHITECTURE.md#kept-project-pages).
- **A cache of another machine's data registers for account drops.** A new per-copy cache (keyed by pin key) calls `registerAccountOwnedCache` and keeps an answer only while `isReadStillOwned(copyKey, stamp)`; a mounted view clears with `useOnAccountOwnedDrop`. Otherwise one account's lanes show after a sign-in as another.

## Starting a lane

Every lane except the main checkout is its own worktree; git allows a branch
in one folder at a time.

- **Create new branch.** The branch follows the lane name through the project pattern until typed; a Linear issue fills it with the issue's branch name. Typed names are checked on the lane's machine against local and remote branches (case-insensitive).
- **Start from** the default branch, the main checkout's branch or another branch, **On** Remote (fetch first), Local (unpushed commits included), or **Bring my uncommitted changes from <lane>** (copies staged, unstaged and untracked changes; the source is untouched).
- **Use existing branch** opens a branch not checked out elsewhere.
- **A repository with no commit starts too** (`emptyRepositoryStart.ts`). DAEX looks at the remote first and takes work that is there. Else the lane starts at one fixed empty commit, with the same id on every computer (`FIRST_COMMIT`, `artifacts/contract.ts`). A cloud computer also pushes it, only when the remote has no branch and no tag, to the branch that the remote names as its default. A person's own computer never pushes it, and files that were never committed come into the lane as uncommitted changes, also when only that commit is online already. Only a repository with SHA-256 ids is still refused with "Make a first commit, then create a lane."

### Branch names

The pattern (Settings > Lanes & pull requests > Branch names) defaults to
`daex/{slug}` (`DEFAULT_LANE_BRANCH_PATTERN`). Only the default changed at the
rename: a project with a saved pattern keeps it (`ade/{slug}` stays a preset,
`LEGACY_LANE_BRANCH_PATTERN`), and existing branches are never renamed. Code
that recognises an ADE branch accepts both `daex/` and `ade/`. A brain or host
from before patterns sends no pattern and names branches `ade/`. Until the rename every save
wrote the then-default `ade/{slug}`, so a stored `ade/{slug}` counts as the old
default (follows `daex/`) unless the account also holds
`lanes.newLaneBranchPatternChosen`, which a pick on a current version writes.
A save of only the start or template stores no pattern. `{slug}` (the
lane name) appears exactly once; `{user}` is git `user.name`, slugged.
Patterns are at most 120 characters.

**Custom variables.** A pattern may use up to 8 of its own `{name}` tokens
(`feature/{version}_{issue}_{slug}`). `NewLaneDefaults.branchVars` says
where each value comes from (`LaneBranchVarConfig`): `manual` (typed per
lane, `CreateLaneArgs.branchVars`, `daex lanes create --branch-var`),
`fixed`, `issue` (a field of the lane's Linear, GitHub or Jira issue) or
`agent` (an AI fills it; `allowedValues` hold it to a list). No source runs a
command, so agents may change the whole config
(`lanes-git.new-lane-branch-pattern` is in `AGENT_CAN_CHANGE`). An empty
value is left out with one separator next to it, or, with
`branchFallback: { mode: "fallback-pattern" }`, the whole branch uses the
fallback pattern (default `daex/{slug}`). `shared/laneBranchName.ts`
(`renderBranchPattern`, `resolveDeterministicBranchVars`,
`sanitizeBranchVarValue`) gives the same answer in the dialog's preview and
on the brain. A pattern with custom variables wins over a Linear issue's own
branch name.

- `branchVars` and `branchFallback` have keys of their own
  (`lanes.newLaneBranchVars`, `lanes.newLaneBranchFallback`), because an
  older brain rewrites `lanes.newLaneDefaults` in its own shape. An older
  brain does not know custom patterns: it reads one as the default
  `daex/{slug}` and refuses to save one.
- **New lane.** The one naming call (`generateAutoLaneIdentity`) also fills
  the `agent` variables nobody typed (JSON schema `enum` from
  `allowedValues`); a typed value (`ChatLaunchLaneConfig.branchVars`) is
  never sent to the AI or overwritten (`planBranchVars`). `issue` variables
  read the lane's Linear issue, else its first GitHub or Jira issue. A
  variable with `needsTools` is the lane agent's first step: a **Chat**
  launch puts a `<daex-branch-naming>` block in front of the opening message
  (the person sees only their prompt; all 13 chat providers get it as part of
  the first user turn), naming the pattern and
  `daex lanes rename-branch <laneId> '<branch>'`. A **CLI** launch has no
  first turn DAEX writes, so it gets no block: its branch keeps the
  deterministic and typed values (the brain logs
  `chat_launch.cli_branch_naming_skipped`). Meanwhile the branch gets an
  interim name from the values known. An `agentInstruction`, an issue title
  and other config text go into these prompts only as quoted data, one line,
  without `<` or `>`.
- **Pattern text.** Outside `{variables}` a pattern holds only letters,
  digits and `. _ - / @ + #`, so no branch or `rename-branch` line can carry
  shell syntax (`laneBranchPatternProblem`; iOS
  `laneBranchPatternTextIsClean`).
- **Auto-fill** (`agentChat.resolveBranchVars`, chat domain, a read; sync
  `chat.resolveBranchVars`; args parsed by `parseResolveLaneBranchVarsArgs`):
  one fast tool-less call, or with `needsTools` a read-only one-shot task with
  the provider's tools and MCP servers. It runs on the helper of the passed
  `modelId` / `provider`, else on any signed-in Claude, Codex or Cursor
  helper, else the first other model (never a free or DAEX Free model). No
  model available is an answer with `error`, never a throw.

Auto-create lanes start on a placeholder `<prefix><8 hex>` marked with git
config `branch.<name>.adeautolane` (`daex/<8 hex>` and `ade/<8 hex>` count as
placeholders without the marker; clients still send `ade/<8 hex>` for older
brains, which rename by that exact name), then the AI rename gives
`<prefix><title slug>` only while the branch is unpushed and has no PR. With
custom variables the placeholder's prefix is the fixed folder in front of the
first variable (`feature/<8 hex>`), else `daex/`.
**Rename branch...** (`lane.renameBranch`) has the same limits.

### New-lane defaults

Stored per account and repository. Signed out, or with no Git remote, they are
saved on this computer and move to the account later
(`projectNewLaneSettings.ts`): start, branch pattern, template. A repository with
several proved addresses (a rename, or Publish to GitHub) has them under each one:
a save writes all, and after a sync the newest choice moves to the current address
(`settleNewLaneRows`; templates are joined). `daex lanes defaults --text` shows
them; `daex lanes defaults set --from <branch>` / `--branch-pattern` /
`--branch-var <name>=<source>[:<detail>]` / `--branch-vars-json` /
`--branch-fallback` change them. `daex lanes rename-branch <lane> <branch>`
renames an unpushed lane branch. `daex lanes create` from an agent shell uses the shell's project
(`ADE_PROJECT_ROOT`) unless `--project-root` is given, and pushes the new branch
with upstream tracking, best effort, in the background after the lane is
returned (`startUpstreamPush`). A delete stops that push before it removes
anything; a branch rename and Archive & Reclaim wait for it.

### Compare base and Catch up

A lane compares against its open PR's base, else the default branch
(`origin/<base>` when the local base trails it); the main checkout compares to
its upstream. **Catch up** (`LaneCatchUpMenu.tsx`, rules in
`laneCatchUpOptions`):

- **Ask an agent** (default): fills a chat draft in the lane, never sends.
- **Rebase now**: only clean, not mid-operation, no predicted conflict, never pushed. `lanes.rebaseStart` with `pushMode: "none"`.
- **Merge <base> in**: same rules, pushed or not. `git.mergeBaseIn` (`daex git merge --lane`) aborts and throws on any failure.

A lane on another machine has no conflict scan, so both direct ways undo
themselves on conflict. Every read and write goes to the lane's machine.

### Merge to main and Undo

DAEX hides the PRs tab for non-GitHub projects. In a child lane,
**Merge to main** targets the project's default branch. The owner can
review changes and choose **Commit and merge** for uncommitted work.
`FinishLaneReview.tsx` calls `ade.lanes.finish` on the lane's machine.
GitHub projects keep their pull request workflow.

`laneFinishService.ts` computes the merge outside the primary worktree.
Conflicts leave the main checkout alone and offer **Let the agent fix it**
in the lane. With an origin, DAEX pushes without force and retries if the
branch moves. Without one, it updates the local branch. A primary checkout
that cannot safely advance is flagged for update. **Undo**
(`ade.lanes.undoFinish`) creates a new commit reversing the recorded merge
and preserves subsequent history. Neither operation creates a PR.

## Where this runs

Lane lifecycle runs in the project's brain. `window.ade.lanes.*` goes through
preload to the bound runtime; for a remote binding the worktree, git and
processes live on the remote host.

### Lanes across machines

- The create dialog offers every machine that can host the repo. Creating elsewhere does not rebind the tab.
- The Lanes tab lists every machine's lanes. The Computer filter (`LaneFilterPanel.tsx`) has one entry per own computer, one **DAEX Cloud** entry, and **All**; offline own computers are hidden, asleep cloud computers are not.
- A cloud lane whose computer was deleted uses machine id `ade-cloud-deleted`, so every action refuses it.
- Mixed batch selections are split by owner.

### Switching projects, and machines that drop

- **A project switch keeps the page.** The Lanes page of a parked project stays mounted (see [Kept project pages](../../ARCHITECTURE.md#kept-project-pages)): same rows, scroll and selection on return. A return within 5 s (`PARKED_FRESH_MS`) reads nothing; a later return reads again behind the rows on screen.
- **Lane detail paints from per-copy caches.** PR chips, the agent roster, the lane overview and the Git pane's lists keep the last value per pin key, so a remount shows them at once and the next read replaces them. A value of one copy is never shown for another.
- **Other machines' and DAEX Cloud lanes survive a switch and a launch.** The union keeps each repository's slices in memory, and saves the lane lists (not PRs or sessions) per account for the next launch. A slice filled from a kept copy starts offline and is "not confirmed" until its machine's lanes are read again.
- **Reconnecting is not offline.** A machine whose live link dropped and is being redialled (phase `held` or `redialing` in `shared/remoteConnectionPhase.ts`) keeps its rows for the 3-minute fast redial window. After 40 s the rows dim, and the first row says "Reconnecting... - updated N min ago"; actions on them wait until the machine is back. Offline means anything else: a first connect that never went live, a deliberate Disconnect, a machine past the window or waiting for the person. Offline own computers stay hidden, as above.
- **Session changes on another machine arrive by event.** That machine's `terminal_session_changed` (created, deleted, meta-updated, which includes every session end) triggers a narrow read of the named sessions (`crossMachineSessionFeeds.ts`). A narrow read never adds a chat: `session.get` also answers for the chats `session.list` hides (a scout's own chat, side chats), so a chat the slice does not list yet is left to that machine's list, and once that list leaves one out, its later events read only that chat, and the list again only when its settled state moves. While the feed is healthy, the 10 s tick reads only the running rows and the full session list once a minute; a reconnect or a missed event makes the feed unhealthy and the full list is read at once. On DAEX Web the event names no session (`SESSIONS_INVALIDATED_SESSION_ID`), so it reads the full list: at once, then at most every 4 s.

### An asleep DAEX Cloud lane

Opening it never wakes the computer (`RestingCloudLaneDetail.tsx`): Git info
comes from `adeCloud.projectOverview` and changed files from the account
(`renderer/state/adeCloudRestingReads.ts`), read once. **Wake to run** is the
only control that wakes it.

<a id="one-lane-per-ade-cloud-computer"></a>
### One lane per DAEX Cloud computer

Each DAEX Cloud computer holds one lane across all projects (archived counts;
the main checkout does not). A lane started on DAEX Cloud gets a new computer
([DAEX Cloud lanes](../chat/README.md#daex-cloud-lanes)); deleting the lane
deletes it ([lifecycle](../ade-cloud/README.md#the-life-of-a-lanes-computer)).

- Checked in `laneService.ts` wherever a lane row comes to exist (`create`, `importBranch`, adoption), again under the write lock.
- Other projects' lanes are read through `cloudComputerLaneHold.ts`; an unreadable database counts as holding a lane. Concurrent creates use `cloud-computer-lanes.lock` and a claim file.
- The rule applies when `cloudComputerLaneRuleApplies` (`ADE_CLOUD_INSTANCE_ID`, or the template's entrypoint file).
- Refusal: `CloudComputerLaneLimitError` with the sentences in `cloudComputerRules.ts`; `chat.startLaunch` refuses early.
- New work goes in that lane (`laneForNewWork` in `cloudComputerRules.ts`): a chat, agent CLI or shell that names no lane starts there, and a chat or agent CLI that names the main checkout is refused with the lane's name (`CloudComputerMainCheckoutError`). An automation's chat goes in the lane even when its rule names the main checkout. A computer with no lane keeps using its main checkout, and so does one started in it (a new project's first message, `markCloudComputerCheckout`), even after an agent makes a lane there.
- Sessions already in the main checkout are listed under the cloud lane (`filedInCloudLane`), so they can be seen and deleted there. Their folder and lane id on the computer don't change.
- Not refused: the launch's first lane, moved chats, unarchive, rename, a retried launch, restoring a deleted lane on an empty computer.

## Default-branch auto-pull

`defaultBranchAutoPull.ts` runs in the brain 20 s after the project opens,
then every five minutes, plus once after DAEX merges into the default branch.
Fast-forward only, and only when the main checkout is attached on the default
branch with no tracked changes, no operation in progress, no held lease, and
an upstream. Skips and failures are silent.

## Lane types

| Type | Folder | Use |
|---|---|---|
| `primary` | The repo root | The main checkout; always exists. |
| `worktree` | Any worktree of the repo (`.ade/worktrees/<name>/` when DAEX made it) | Every other lane. |
| `attached` | External path | Legacy; never written, behaves like `worktree`. |

Whether DAEX may remove a folder is decided by its path (a direct child of
`.ade/worktrees`), never by lane type.

## Every git worktree is a lane

`listLanes` reconciles rows against one `git worktree list --porcelain` on
every `lanes.list`, before the cache check.

- **Adopt** (`recoverManagedWorktreeRows`): every worktree with no lane row becomes a `worktree` lane, except bare repos, detached HEADs, prunable worktrees and pending creations.
- **Ownership scope** (`resolveWorktreeOwnershipScope`): a project root that is itself a linked worktree owns only worktrees under its own `.ade/worktrees`, so project B never adopts (and deletes) project A's worktree.
- Paths are compared in realpath space (`/private/tmp` vs `/tmp`).
- **Reap** (`removeVanishedWorktreeLanes`): only a non-primary, non-archived lane absent from git *and* disk, with a good listing and nothing in flight. It never removes a folder.

A caller that must see a lane for a new path awaits
`lanes.list({ includeStatus: false })`.

## Lane status

`computeLaneStatus` reads one `git status --porcelain=v2 --branch -z` (its
`# branch.head` gives drift for free) and one `git log -1`; `git ls-files` runs
only for a new tree hash. A full refresh can spawn ~130 git processes on 14
lanes, bounded by the 12-process ceiling and repo cache
([Architecture > Process budget](../../ARCHITECTURE.md#92-process-budget-concurrency-ceiling-and-the-repo-scoped-cache)).
The renderer re-reads status older than 30 s.

`LaneSummary` adds `branchDrift`, `tags`, `color`, `icon` (the emoji),
`devicesOpen`, Linear and Jira links
([Issues](../issues/README.md#jira-issues-on-lanes-and-chats)).

## Lane lifecycle

1. **Create** / **Existing branch** (`create`, `importBranch`).
2. **Archive**: `stopLaneRuntimeWork` stops chats, PTYs and watchers *before* the status write, because callers release ports and proxy routes as soon as archive resolves. The lane's sessions are archived with the lane's stamp; unarchive clears only that stamp. A DAEX Cloud lane's computer then goes once its work is saved ([Lane backups at rest](../ade-cloud/README.md#lane-backups-at-rest)).
3. **Archive and free up space** (`archiveAndReclaim`): removes only the managed worktree and pack data after verifying git's registry; refuses the main checkout, paths outside `.ade/worktrees`, symlinks, and dirty work without override. See [Storage and recovery](../storage-and-recovery/README.md).
4. **Unarchive**: restores in place, or recreates the worktree from the kept branch.
5. **Folder vanished on an active lane**: `recreateMissingWorktree` before the next chat turn, from the local branch only, with a path-scoped `git worktree remove --force`, never a repo-wide prune.
6. **Delete** (`delete({ laneId, deleteBranch?, deleteRemoteBranch?, force? })`): steps `git_status` -> `stop_ptys` -> `stop_watchers` -> `cleanup_env` -> `git_worktree_remove` -> `git_branch_delete` -> `git_remote_branch_delete` -> `pack_dir_remove` -> `database_cleanup`, each emitted on `lanes.delete.event`. `database_cleanup` is one transaction that detaches PR rows (before session deletes, because it counts them) and removes lane-owned proof. `getDeleteRisk` is the preflight.

### Reserved ids, checkout progress, cancellation

In-process callers (chat launch) can pass `laneId` (a UUID; fixes the folder
path), `onCheckoutProgress` (parsed from git's `Updating files: NN%`), and an
abort `signal`. An abort mid-checkout removes the worktree and new branch.
`findLaneIdentity` lets a launch adopt a lane whose create inserted the row but
never returned.

- A checkout silent for 2 minutes is stopped (`GIT_TREE_WRITE_IDLE_TIMEOUT_MS`), under a 15-minute bound.
- `git worktree add` checks files out in parallel (`-c checkout.workers=0`, added by `runGit` unless the user set `checkout.workers` themselves; git 2.32+, older git ignores it): 5.85 s -> 1.4-1.7 s on macOS and 5.6 s -> 2.7 s on Windows for this repository.
- The new lane's status is not read from disk: a fresh checkout is clean at its start commit, and its index is still "racily clean", so `git status` would re-read every file. Ahead/behind and the upstream are still read. A create that copies uncommitted changes reads the real status after the copy. `refreshNewWorktreeIndexSoon` refreshes the index once the checkout's second has passed (`update-index --really-refresh`); on Windows it also keeps an untracked-file cache in that worktree's index (not in any config; a user's `core.untrackedCache=false` wins), once `update-index --test-untracked-cache` passed for that worktrees folder. A post-checkout hook (husky, Git LFS) means the status is read for real.
- The chat launch's fetch stage first asks the remote for the start branch's tip (`git ls-remote origin refs/heads/<b>`, 4 s, no repo lock; `chatLaunchStartFetch.ts`). The same sha as `origin/<b>`: no fetch runs. A different one: the launch waits the fetch's whole budget, never starting a lane from the old tip. No answer (offline, sign-in, no `origin`): the age rule decides, inside the same 4 s for a fresh base. It then fetches only the start branch (`git fetch --no-tags origin +refs/heads/<b>:refs/remotes/origin/<b>`), finds the main checkout from its row (not a lane list), and hands the commit it read from `refs/remotes/origin/<b>` to the create (`fetchedStart`). A branch gone from the remote falls back to the full `fetch --prune`. FETCH_HEAD's time counts toward a branch's freshness only when FETCH_HEAD lists that branch.
- **Hot-spare pool and safe recycling:** When eligible (no submodules/gitlinks, `reftable`, `sha256`, split/sparse index, repo-local clean/smudge filters, active `.gitattributes` `filter=` rules, or executable `post-checkout` hook), the brain maintains up to 1 detached, locked spare worktree under `.ade/worktrees/.spare-pool/` (auto-evicted after 7 days idle or when free disk drops below 10 GB; disable with `DAEX_HOT_SPARES=0` or `laneHotSpares.enabled: false` in `local.yaml`). `createWorktreeLane` atomically claims a ready spare via an `O_CREAT|O_EXCL`/`CREATE_NEW` lock, renames and rewires `.git/worktrees/<id>` (using `r+` + `ftruncate` for Windows Hidden `.git` files and exponential-backoff `fs.renameSync` retries), advances to the start commit, and refreshes any racy index; any failure at any step rolls back cleanly and falls back to stock `git worktree add`. Claimed spares carrying lockfile-matching verified `node_modules` let `laneEnvironmentService` skip redundant `copy-paths`. A plain `npm ci` or `npm install` is skipped only for a copy that was proven to be that install (`verifiedInstalls`, checked by `npmInstallTime` in `hotSpareFs.ts` against npm's own install record); pnpm, Yarn and Bun installs always run, and so does npm when a package needs its install script or a setting changes the install (`npmSettingsChangeInstall`). An install that does run first takes away the copies no step has used yet (`unusedInstalls`): the one in its folder, or all of them when it may fill other folders. If a program holds such a copy, or its saved manifest or the lane's record of it can't be read or is damaged, the step fails and neither the install nor a command after it starts. A copy that someone replaced or changed since is theirs and stays. Once a setup command has run, a copy is used only when it passes the full manifest check. On delete, after rename-aside returns immediately, the background worker recycles the folder back into `.spare-pool/` only when a 100% recursive integrity manifest check passes (`size`, `mtimeNs`, `ctimeNs`, `mode`, `ino`, symlink targets) and `reset --hard` + `clean -ffdx` (excluding only manifest-verified dep roots) leaves a completely clean tree; otherwise it hands the folder to off-process deletion. Inspect with `daex lanes pool status --text` (`lane.getHotSparePoolStatus`).
- `create`, `importBranch`, `switchBranch` and `git.checkoutBranch` take an `operationId`; `cancelGitWrite({ operationId })` stops one. `cancelDelete(laneId)` works while `cancellable`.

### Deleting a lane removes the worktree

A checkout under `.ade/worktrees` is removed from disk; one elsewhere only
while git still registers it, else `DeleteLaneResult.leftoverWorktree` names
the folder for the user to reveal or delete. Never the project root, the main
checkout or `.ade/worktrees` itself, and never through a symlink.

- A failed removal falls back to deleting the folder and dropping its git record; then `worktreeResidualCleanup` retries later.
- **Rename aside:** the folder is renamed aside (`.<name>.ade-deleting-<hex>`), its git record is dropped, and it is removed in the background, so the worktree queue (every create and delete in the project) is held for milliseconds, not the 16-28 s a large `git worktree remove` took on macOS. Off Windows this is only for a direct child of `.ade/worktrees`. Lane deletes, archives and failed creates never run `git worktree prune`: it would also drop another lane whose folder is missing at that moment (an unplugged drive), and the reconcile then its row. They drop one record: the lane's own (`findOwnWorktreeRecord`: found from its `.git` pointer before the move, under this project's git dir, pointing back at the folder), or by its path through git once the folder has left it (`dropGoneWorktreeRecord`). Windows renames any registered lane folder, waiting for handles to close. A brain that stopped during the removal leaves the rest; the next delete finishes it (`sweepLaneDeletingTrash`), or 90 s after the project opens `sweepLaneTrashLeftBefore`, which takes only what was there at the open.
- Every whole-folder removal runs in a child process (`removeTreeOffProcess`): a recursive `fs.rm` in the brain blocked its I/O threads for 30 s on a large folder.
- A delete on another machine answers once its checks pass (`background`) and the window follows `lane.listDeleteProgress`.

### One delete window

Every delete of a lane shows the same unified design (`components/lanes/laneDelete/`
and native iOS `LaneDeleteChecklist.swift` / `LaneManageSheet.swift` / `LaneBatchManageSheet.swift` / `WorkLeadDeleteSheet.swift`):
the lane menus, a batch, Delete Lead, History, Settings › Deleted & Archived,
Free up space and the limit card. `openLaneDelete` is the window for code outside
React; Manage lane, Delete Lead and the limit card draw `LaneDeleteForm` in their own dialog
with a single scrolling body and fixed header/footer.

- **Choices & per-branch controls:** worktree folder deletion is always stated with an inline
  **Archive instead** switch (no disabled folder checkbox). Single-branch lanes stack explicit
  **Local branch** and remote branch rows (**Delete on GitHub** with GitHub icon + external link,
  **Delete on DAEX** with Cloud icon on Cloudflare Artifacts projects, or hidden on unpublished local repos).
  Multi-branch or switched-checkout lanes (`Switched from <a> to <b>`) are non-blocking (`DeleteLaneArgs.allowBranchMismatch`)
  and list each reflog/checked-out branch with usage badges (`Only this lane`, `Used by <lane>`, `Protected`)
  and explicit **Delete local** / **Delete on GitHub|DAEX** checkboxes (`extraLocalBranches`, `extraRemoteBranches`).
  Multi-lane and Delete Lead rows keep per-lane branch and chat controls inside each row's right-side dropdown
  (no shared bottom branch bar). Local chats remain recoverable for 30 days in Settings › Deleted & Archived;
  only DAEX Cloud lanes offer an opt-in **Keep saved chats in Work to read** checkbox (off by default).
- **Per-row inline warnings:** uncommitted files (with expandable **View files**), unpushed commits,
  running work, switched checkouts, and truthful recovery notes render directly inside each affected row
  with no separate "Discard these changes" toggle — clicking Delete confirms the shown state.
  Nested git repositories remain a non-bypassable hard blocker because the 30-day copy cannot store them.
- **Preflight & partial retry:** selected rows are preflighted before any lane is removed. In Delete Lead,
  the Lead's own worktree lane can be deleted last (after child lanes succeed) or unchecked to keep the lane
  and pick individual helper chats; remote partial retries reconcile confirmed-deleted chats via
  `agentChat.listDeleted` and collapse completed rows to 1-line `Deleted` rows while showing remaining failures inline.
- **A sleeping lane is never woken for a check.** The window says that it couldn't
  be checked. DAEX Cloud saves a copy before every delete; when it can't, one more
  question offers "Delete without a copy" (`removeCloudLane`).
- `deleteGithubBranch` deletes a cloud lane's branch from any open copy of its project.
  It refuses the project's own branch and one that a lane there is on.

### What a deleted lane leaves behind

`cleanupLaneDatabaseRows` writes one `lane_usage_tombstones` row inside the
delete transaction: counters only (sessions, files, insertions, deletions,
commits, pushes, PR landings, artifacts), days and an active-day bitmap; no
text, paths or names. `tombstoneMode` is `deleted`, `absorbed` (dedupe) or
`none` (create rollback). See [Usage tracking](../onboarding-and-settings/usage-tracking.md).

## Lane color and emoji

`color` comes from `laneColorPalette.ts`; `updateAppearance` rejects a color
another active lane uses. One emoji per lane in the `lanes.icon` column
(validated as one grapheme); `daex lanes appearance <lane> --emoji <emoji>`. Manual
creation may suggest one via Jev.

## Who made a lane

Each lane records who made it (`LaneSummary.createdBy`, a `LaneCreator` in the
`lanes.created_by_json` column): `person`, `agent` (with its chat, provider and
title), `automation` (with the rule's name) or `cli` (`daex` with no chat). The
lane overview shows it after "created ..." (`LaneCreatorMark` in
`overview/LaneIdentity.tsx`), and `daex lanes show --text` prints it as "made by".

- **The runtime decides, never the caller.** The RPC server replaces any
  `createdBy` in the args with `callerLaneCreator`: a caller bound to a chat is
  that agent, the bare `daex` command is `cli`, the person's own clients
  (desktop, phone over sync) are `person`. Automations stamp their rule.
- `shared/laneCreator.ts` (`normalizeLaneCreator`, `parseLaneCreatorJson`)
  reads it from any untrusted source: a stored row, a caller's args, a peer's
  lane list. An unknown kind reads as no record.
- No record (a lane adopted from an outside worktree, one made before
  creators were kept, one listed by an older host) shows nothing.

## Auto-created lane names

Auto-create creates the lane at once with a deterministic name
(`shared/laneNameFallback.ts`) on the placeholder branch, starts the session,
then asks the host for one AI lane/branch identity
(`agentChatService.generateAutoLaneIdentity`; phone via `lanes.suggestName`).
The branch is renamed only while provably safe; a manual rename wins. Naming
never blocks a launch.

## Branch switching inside a lane

The picker lists the lane's open chats and terminals and offers wait, stop and
switch, switch anyway, or cancel. `lane_branch_profiles` remembers per-branch
`base_ref`. `switchBranch` refuses dirty trees and duplicate owners and needs
`acknowledgeActiveWork` with live work; PR rows stay on the lane. `daex git
checkout <branch>` uses the same service. iOS uses `branchProfiles.list`,
`branchSwitch.preview`, `branchSwitch.commit`.

## Branch drift

A raw `git checkout` in the worktree leaves `lanes.branch_ref` behind: drift.
While drifted, PR surfaces match by the checked-out branch.

- `LaneBranchDrift` `{ expectedBranchRef, headBranchRef, kind? }`, kind `switched | renamed | missing`. Detection rides the status refresh; renamed vs missing reads the reflogs only while drifted.
- `resolveBranchDrift` re-reads HEAD: `switch-back` delegates to `switchBranch`; `keep-head` re-points `branch_ref` and refuses when another lane owns the branch.
- **Agents move the lane with them.** At turn end `adoptAgentBranchSwitch` runs `keep-head` unless the lane is the main checkout, was already drifted, the old branch has commits nowhere else, or another lane owns the new one. A switch made in a terminal is never adopted.
- **UI is arm-on-act.** `LaneBranchComposerChip` appears only after `armLaneBranchDriftWarning` (on send and on the PR button) and offers Switch back / Keep.
- Reach: IPC `ade.lanes.getBranchDrift` / `.resolveBranchDrift`; sync commands of the same names.

## IPC surface

Lane calls are `lane` domain runtime actions; channel names keep the `ade.`
prefix.

- `ade.lanes.list`, `.create` (`start` optional), `.importBranch`, `.rename`, `.updateAppearance`, `.archive`, `.delete`.
- `.reclaim.risk`, `.archiveAndReclaim`, `.unarchive`; `.delete.risk`, `.delete.cancel`, `.delete.event`, `.delete.progress.list`; `.cancelGitWrite`.
- `.lifecycle.event`: `lane-created`, `lane-renamed`, `lane-branch-updated`, `lane-archived`, `lane-reclaimed`, `lane-unarchived`, `lane-restored`, `lane-deleted`, `lanes-invalidated` (its lane id is the placeholder `LANES_INVALIDATED_LANE_ID`).
- Linear links, branch drift, rebase (`.rebaseStart` / `Abort` / `Rollback` / `Push`), `ade.git.mergeBaseIn`, and runtime isolation (`.initEnv`, `.templates.*`, `.port.*`, `.proxy.*`, `.oauth.*`, `.diagnostics.*`).

Environment setup from any entry point goes through `runLaneEnvironmentSetup`.
Lane sharing: `window.ade.laneShare.*` takes the lane's pin (user-only
`lane_share` domain); guest calls go to the account directory with no pin.

## Shared git engine

Every lane service reaches git through `apps/desktop/src/main/services/git/`:

- `git.ts`: `runGit` adds `gitReadEnv.ts` overrides (so personal config cannot change what DAEX reads) and `GIT_TERMINAL_PROMPT=0`, uses `-z` paths and full refs, holds the 12-slot read semaphore, and invalidates the repo cache after ref-changing commands. Timeouts in `gitTimeouts.ts` (checkouts 15 min, lane fetches 5).
- `gitRepoCache.ts`: keyed by common git dir; 1.5 s for ref SHAs, 5 minutes for config answers.
- `gitTransportAuth.ts` routes push and fetch by [Git host](../../ARCHITECTURE.md#91-strategy). For GitHub credentials, see [PRs > GitHub connectivity model](../pull-requests/README.md#github-connectivity-model).
