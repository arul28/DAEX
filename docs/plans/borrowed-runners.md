# Shared runners and two-way workspaces

The default behavior was approved for implementation. This design also records longer-term goals and rollout checks. See the [Cloud guide](../features/ade-cloud/README.md) and [workspace guide](../features/sync-and-multi-device/cross-machine-agents.md) for current behavior.

## Implementation boundaries

- A verified lane supplies the workspace and actor. A matching Git checkout can seed the workspace. If the target lacks the requested commit, file sync can populate a managed folder without copying Git history. Folder copies skip project setup so an arbitrary host project cannot inject its template.
- Small files travel in batches in both directions. Large files use 256 KiB frames with one acknowledgement outstanding. Uploads resume from staged bytes. A changed binary still requires the whole new file. Adaptive windows and block-level reuse remain performance goals.
- The source follows local changes and polls the target with a cursor. Explicit command completion checks collect generated outputs. A disconnected session reconciles on reconnect or the next preparation. A detached command with no reader relies on the follower.
- Conflict resolution currently uses the saved per-version JSON record. Shared workspaces reject destructive resets. A visual conflict resolver and preview for exclusive resets are future options.
- The server migrations must precede client rollout. Native filesystem tests and in-process relay tests do not establish production latency, billing behavior under provider faults or iPhone build compatibility.

## What changes for a person

One lane can borrow one runner of each supported Cloud OS. Its Lead, same-lane agents and tracked CLI sessions share that computer and see the same files. An agent working in another lane uses that lane's resources. Personal chats stay separate even when DAEX stores them in the same internal workspace. The same sync engine connects to a person's Mac, Windows or Linux computer. Cloud availability still comes from the account catalog.

### Approved defaults and design goals

- A shell in a project, app launch from source or build prepares code automatically. Use the verb, arguments and workspace context to decide. Never guess from a shell command string. Device controls, screenshots and browser or tunnel operations that need no project skip checkout and setup. Preserve explicit scratch use for an arbitrary command.
- Keep existing flags working for scripts. Document the automatic path and `--no-code` for scratch. Treat `as-is` as reuse of an existing copy without requesting a refresh. It cannot freeze a live shared workspace. Make a destructive `fresh` reset an explicit, exclusive recovery action with a preview of unsent changes and confirmation. Never let one caller reset another's active copy.
- Sync source edits in both directions during connected work. Include lockfiles, migrations, generated source and small test results within the sync policy. Offer explicit artifact paths for ignored outputs. Keep dependencies, caches, build trees, local credentials and private configuration out by default. Explicit file grants for local config are scoped to a target and workspace, one-way by default, excluded from logs, conflict archives and snapshots. Show that code running in the shared lane can read those files. A repository containing committed secrets needs separate treatment because a Git bootstrap can carry history. Use a filtered file-only copy when Git transfer is outside the grant.
- When both sides change a path differently, leave local bytes in place and save the runner version or deletion record outside the checkout. Expose compare, take local and take runner actions. Continue unrelated sync. Mark affected commands as conflicted and require resolution or explicit reuse before a new command depends on ambiguous input.

## 1. Establish scope and compatibility

Resolve the requesting chat or tracked terminal in the source brain. Keep the actor for permissions, approvals, device selection, command ownership and audit. Derive the owner independently from its actual lane or personal chat. Never accept an agent-supplied lane or infer it from a Lead. Unknown membership fails closed. A chatless terminal gains no new spending authority.

Use an account-scoped owner key (kind, ID, OS) and one active instance generation. Validate the owning machine and project binding. Distinguish each folder within that scope. A workspace revision changes on file commits. A generation changes on replacement. An old generation can never publish a new revision. Keep source-side coordination per workspace, including arbitration across simultaneous Mac and Linux returns.

Negotiate sync and ownership versions separately. Deploy additive account support and guards before enabling shared starts. Keep existing chat rows isolated. Never expose a lane runner as a legacy chat's property. Reject stale chat cleanup against lane-owned instances server-side. If legacy owners overlap, preserve their files and surface a migration choice before another paid start. Gate sharing where the server cannot verify scope. Offer an explicitly labeled legacy one-way operation with older peers, with no silent downgrade of two-way requests.

## 2. Replace recurring checkout and patch operations

Integrate at `cliMachineTargeting.ts`, `multiProjectRpcServer.ts`, `agentMachineBridge.ts` and `adeRpcServer.ts`. The source brain owns the session across CLI invocations. The target only exposes operations on its authorized copy. Keep the existing one-hop relay and its wake rules. Reuse the safe Git bootstrap in `remoteWorkCopyService.ts`, file validation from `remoteWorkFiles.ts` and the scan and revision concepts in `cloudPhonePack.ts` and `remoteWorkFolders.ts`. Keep the Cloud phone provider contract separate.

1. Start with a compatible warm checkout, Git fetch or verified chunked bundle when permitted. Fall back to an empty managed directory for a local-only folder or an unavailable origin. Distinguish a new seed from a previous workspace. Never infer local deletions from an empty replacement. Preserve unknown remote changes for review. Apply dirty files and deletions against the actual seed before setup. File sync never writes the source's Git index, refs or history.
2. Persist a last acknowledged base per path on the source, plus peer revision, file type, mode, content identity and delete records. Both brains maintain an index and a bounded change log. A healthy no-op exchanges a revision and watch cursor, ideally on the command request. No checkout, patch, full walk or manifest upload. If event continuity is uncertain, reconcile from paged inventories. Use size, precise modification and change times, file identity and mode for cache hits. Rehash dirty, ambiguous and recently changed entries.
3. Watch only included roots, prune ignored subtrees before registration, coalesce bursts with a maximum delay, and collapse overflow into a rescan. Handle Git operations as a source revision change. Pause reverse writes while checkout or rebase is unsettled, then compare against the previous base. Suppress only echoes matching the exact applied content and mode. Always recheck a later write to the same path.
4. The source initiates both directions. While connected, consume target change notifications or bounded cursor reads. No reverse inbound connection is needed. Flush before starting code work and on command exit, including detached jobs. Report command result and outstanding sync separately. After disconnect, replay sync transaction IDs only. Never replay a shell command with uncertain execution. Keep pending work recoverable until acknowledged. Background observation must never wake a runner or prolong paid idle time.
5. Serialize short reconciliation commits. Concurrent callers join the same preparation, then run under shared leases. A server and a test can run together. Only replacement, destructive cleanup and reset need exclusive access. A caller cancelling its wait releases its own interest. Preserve other waiters and running commands. Browser and loopback routes retain their own lifetimes. Rebind or clearly invalidate routes when the target changes.

### Transfer and recovery

Page metadata by encoded bytes. Batch small files and send only missing chunks for large binaries. Start with 256 KiB frames and a bounded adaptive acknowledgement window shared per peer. Prioritize control messages and terminal traffic. Benchmark the existing relay before finalizing the framing. Avoid one connection per workspace. Limit memory, temporary space, unacknowledged bytes and retained partial data. A dropped transfer resumes from verified chunks.

Validate the whole path set before writing. Use relative slash-separated paths, check collisions against the destination filesystem, preserve spelling, and handle case-only renames through a temporary name. Check reserved names, Unicode equivalence, conflicting prefixes, drive paths, metadata directories and reparse points. Refuse to follow links outside the copy. Treat transferable internal links as links only where both systems support them. Preserve binary bytes, executable intent and text line endings using Git attributes and per-side hashes.

Compare both peers to the common base. One side changed means propagate it. Equal results converge. Delete versus modify and differing edits conflict. Stage verified bytes on the destination filesystem. Recheck parent and destination identity at commit, retain displaced data for recovery, and retry transient locks with a bound. Journal individual replacements and deletions before advancing the revision. Resume or recover interrupted batches before releasing a command barrier. Atomic replacement is per file. A running dev server can observe successive writes.

## 3. Reuse warm setup

Use the same setup key for snapshot selection, adoption and refresh in `launches.ts` and `repoSnapshots.ts`. Select the same template ID or empty project default as a lane. Keep existing account, image, region, disk and instance checks. A screen-first runner can hydrate its workspace later without starting a second computer.

After the source overlay, run the trusted lane environment pipeline once per compatible workspace and input fingerprint. Include template content, dependency manifests, workspace configuration, lockfiles, OS, architecture and toolchain. Join concurrent setup requests and retain blocking, background, status and retry semantics. Verify dependencies exist before skipping an install. Prefer isolated copy-on-write clones where supported and a normal install from package caches otherwise. Never share mutable dependency trees between workspaces or transfer native packages across OSes. Keep snapshots restricted to clean, scrubbed inputs. A runner that has received private files or dirty edits is ineligible as a snapshot source.

## 4. Make the server own runner lifecycle

Use an additive ownership record beside `cloud_chat_runners`. Reserve the logical owner in the launch claim and the computer reservation, including pending starts, retries and adoption. Keep `cloud_computers.lane_id` reserved for a lane's own machine. Check scope in `cloudRunnerActions.ts`, `cloudBrainAccess.ts` and the target brain. Extend `cloudRunnerRelease.ts`, server release, archive and owed-delete handling with the owner and generation. Deleting or moving any single chat leaves a lane runner intact. Lane archive requests sleep after pending writes settle. Restore cancels pending cleanup. Lane deletion follows the save and approval gates. Idle cleanup must protect unreturned work.

Use existing resize approvals for same-kind changes. Route a kind change through the person's move confirmation and the server job in `moves.ts`. Show cost, affected users, interruptions and data left behind. Drain leases and flush changes. Block new writes to the old generation. Explicitly transfer or reconstruct managed folders and their base because `computerCommands.ts` excludes much of DAEX home. Verify the new copy before switching the active binding. A failed move must leave only one writable instance even if provider cleanup leaves both machines alive. Keep billing and cleanup visible until settled. Never bypass Mac restrictions or the person's approval.

### Client behavior and pricing

Keep approval grants at their existing scope. Sharing a runner never extends “Always allow this chat” to another agent. Recheck each caller's permissions even when callers join an existing start. Show shared impact before stopping, replacing or deleting a runner. Prefer waiting for idle when another command is running. Cancelling one command leaves the others alone.

Use one owner and active generation across the desktop and web lane index, CLI session headers, device routing, delete warnings and iPhone models. Show the actual move job in the iPhone status sheet for borrowed computers. Disable conflicting actions throughout a move on every client. Refresh device routes when the machine key changes. Keep the action's requesting chat visible even when the lane owns the machine.

For Pricing v3, register membership from the authenticated owning brain. The account lane index alone lacks local chat membership. Check the actual sending session, current generation and parent Cloud machine, including unsaved Cloud chats. A Cloud chat covers its own computer. For a local lane, choose one eligible active runner per message, preferring the runner most recently used by that session with a stable tie-break. Apply the same checks to message, start and sponsored-card paths. Fail closed on missing evidence. Do not duplicate a proof on replacement.

## 5. Prove it before rollout

- Exercise real workspace operations across macOS, Windows and Linux. Cover same-size rapid edits, case and Unicode renames, CRLF stability, locks, symlinks and junctions, ignored trees, branch switches, edit/delete conflicts, dropped acknowledgements, disk-full and crash recovery.
- Measure cold and warm setup, no-op CPU and relay round trips, bytes transferred, peak memory, save latency and concurrent terminal latency. Use a large tree, a binary above 256 MiB, a branch-switch burst, a constrained link and a dev server plus parallel tests. Target milliseconds of local no-op work plus network latency. Establish a baseline before claiming improvement.
- Exercise concurrent starts, independent approvals, personal chat isolation, mixed versions, archive/restore, last-chat deletion, idle sleep, both OSes, ad attribution and failed moves at each handoff. Confirm no duplicated paid start, late release, lost output or write to a retired machine.
- Ship only after review. Enable progressively by capability. Rollback must keep the new ownership protections and preserve unacknowledged edits.
