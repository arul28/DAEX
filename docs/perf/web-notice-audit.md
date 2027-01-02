# DAEX Web notices and recovery

## What the inventory measures

At `844da2ad5e`, the renderer had 588 direct uses of `Banner` across 319
files. Separately, 27 calls to `useAppBanner` or `useAppBanners` supplied
models to shared hosts. A single site can display several messages, and
some are reachable only on desktop. These counts measure source coverage.
They cannot tell us how often a person sees a notice or waits for an action.

The table groups files under `apps/desktop/src/renderer/components`.
The web shell is under `apps/desktop/src/renderer/webclient`. Counts
exclude indirect wrappers and toasts. Each row gives a representative
mechanism to investigate and the recovery behavior to check.

| Scope | Sites | Observed path | What to verify |
| --- | ---: | --- | --- |
| chat | 86 | Switching computers stages draft files again. A per-file failure also has Retry and Remove on its tile. | Return to a known copy without writing it again. Keep the prompt stationary. Never send a file to a superseded destination. |
| settings/providers, shared | 33 | Provider tools can be unavailable on a host. Account reads and sign-in also fail transiently. | Check support before starting a read. Separate a missing capability from a disconnected host and a refused sign-in. |
| settings/integrations, settings/mcp, settings/adeMcp | 24 | A failed registry read can look like a missing server or an empty setup form. | Keep the last answer for the same account and project during refresh. Require a successful list before declaring an item absent. |
| Remaining settings | 123 | Several pages ask a computer for status while the web client is still connecting. | Recover on connection. A pending read should never prompt someone to replace working credentials. |
| app, ui, onboarding, home, activity, webclient | 34 | Missing background modules can restart the whole web workspace. A directory read can also fail while opening a link. | Keep the workspace mounted for optional failures. Exercise explicit route recovery separately. Settle every link attempt. |
| account, adeCloud, cloudLane, machineStress, remoteTargets, personalChats, terminals, work, usage | 69 | Connection, monitoring and wake failures can outlive their machine or a subsequent successful read. | Bind each result to its machine. Clear it when the same operation succeeds. Test late completions and account changes. |
| projects, projectMove, laneMove, lanes, laneShare, history | 91 | A fallback value on an older host can look like an empty history or a clean Git state. | Require an authoritative read for decisions that could discard work. Preserve explicit permission and conflict warnings. |
| automations, bots, cto, github, issues, prs, upstream | 87 | Configuration warnings, test and webhook status, issue reads, draft recovery and write failures share the component. | Preserve unsaved content. Refresh affected fields independently. Confirm the outcome of an uncertain write before offering to repeat it. |
| android, apple, browser, capture, device, files, music | 41 | Search failures can look like zero results. A dismissed viewer error can leave no recovery control. | Distinguish a successful empty search from an unavailable search. Keep a way to retry after dismissal. |

## Reproducing the inventory

Run at the repository root. The first command lists each direct source
location and the second lists registrations outside the store implementation.

```sh
git grep -n -E '<Banner([^A-Za-z0-9_]|$)' 844da2ad5e -- apps/desktop/src/renderer
git grep -n -E '^[[:space:]]*useAppBanner[s]?\(' 844da2ad5e -- apps/desktop/src/renderer ':!apps/desktop/src/renderer/components/ui/notice/appBannerStore.ts'
```

## Results from isolated checks

These checks use synthetic inputs. They do not measure production traffic or
identify the exact cause of a particular user's reload.

| Scenario | Earlier behavior | After the change |
| --- | --- | --- |
| Old assets disappear after a deployment | Missing idle overlays, a failed preload and a background import each triggered a reload in separate reproductions. | All three left the document mounted. Navigating to a missing route still triggered one recovery reload. |
| Return to an open project after a settings change | 10 commands, including five delayed refreshes | 6 commands, including a fresh provider read. No delayed duplicates. |
| Return to the same draft on computer A after switching to B, with a 1 MiB file and 128 KiB paste | 4 writes across both switches | 2 writes, both to B |
| 120 KiB project image upload | 3 requests, 355 ms | 1 request, 171 ms |
| 8 MiB project upload | 18 requests, 6.85 s | 18 requests, 4.64 s with two chunks in flight |

The upload comparison uses the production adapter and host with optional
capabilities disabled and enabled. Times are medians of three runs at a
simulated 80 ms round trip and 2.5 MiB/s uplink. A live relay adds other
costs. Run from `apps/ade-cli` with its dependencies installed.

```sh
./node_modules/.bin/vite-node ../../scripts/perf/web/web-attachment-upload.bench.mts -- --rtt 80 --up 2.5 --sizes 120,512,513,2048,8192 --runs 3 --faults
```

See [recovery after a web deployment](../features/web-client/README.md#recovery-after-a-web-deployment)
for the browser reproduction.

## Priorities for verification

1. **Keep an active workspace open.** In a built web client, simulate a
   deploy by making an unloaded module unavailable. Compare an idle overlay,
   a hover preload and a required route. Count document navigations and
   check the current draft and selected project after each. Verify sign-out
   still removes the previous account's workspace.
2. **Separate machine selection from readiness.** Test an idle connected
   computer, one whose catalog is still loading and a disconnected computer.
   Select B then C while B is slow. Check the actual target of keyboard
   and button sends, including after failed connections.
3. **Measure transfers independently.** Record request count, payload size,
   stored content and time to send readiness. Exercise an unchanged draft
   on A, B and A again, then edit the attachment and repeat. Repeat with
   an older host, a lost response and an account change. Measure visual
   feedback separately from completed delivery.
4. **Check recovery where the problem occurs.** In
   `webclient/adapter/files.ts`, exercise rejected `quickOpen` and
   `searchText` calls. In `settings/mcp/useMcpRegistry.ts`, fail an initial
   read and a refresh after success. In `settings/GitHubSection.tsx`, delay
   the first status response. Each should recover without a page reload.

The table includes findings from source inspection. A live failure needs
a reproduction before attributing it to any of these paths. Keep account,
project and machine identity in every comparison. Do not include draft text,
file contents or sign-in responses in diagnostics.
