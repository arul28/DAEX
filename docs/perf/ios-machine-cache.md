# iOS machine cache comparison

Measured on 28 December 2026. All pairs run from old to new. Lower is better for times and bytes. These are controlled measurements. Real phone launch, tap-to-image, battery consumption and on-device memory remain unmeasured.

The largest speedup on a constrained link came **after the first reply**. When the initial request travelled with the handshake, a pending database transfer barely affected the time to receive Work on reconnect. It still delayed the next request for Lanes by roughly half a second on the 3G profile. The new protocol frees that bandwidth.

## What changed

- The phone saves chat history, roster entries and recent lane details by owner. Lane keys include computer, checkout and lane. A different computer can own a lane with the same ID. Only the owner receives a queued write.
- Work, Lanes and PRs use conditional requests. A current project host sends compact change notices instead of replaying its database to a modern phone. The Hub holds changed domains until the project is visible. History loading waits on metered links.
- A chat's proof list includes the project and computer even if the phone hasn't seen any proof rows. Concurrent requests share a list and unresolved citations can retry. On the simulator five concurrent callers received five records through a single scoped request. The test also checks that changing projects hides that cache entry.
- Opening an individual chat, creating one, importing one or starting a shell can use a peer's connection. Explicitly opening a complete checkout can still change the project subscription. The app retains a project connection adapter and a roster adapter. Older hosts may still deliver database changes. [Protocol and compatibility](../features/sync-and-multi-device/ios-companion.md)

## Controlled network results

Windows, Node 24.13.1. The [benchmark](../../scripts/perf/net/mobile-cache-weak-net.bench.mts) runs the production sync host and command dispatcher over loopback sockets through the [network proxy](../../scripts/perf/net/slow-proxy.mjs). It uses a headless phone client and deterministic in-memory services with 20 lanes, 200 sessions and 24 PRs. The same host runs both protocols. Legacy activates changeset acknowledgements. The new client additionally advertises `mobileCacheV1`. The host skips changeset replay and sends invalidations. The profiles use no packet loss except for the retransmission check below. LAN is unshaped, LTE is 10 Mbps with a 60 ms round trip, and 3G is 400 kbps in each direction with a 400 ms round trip.

The reported times start at connection initiation and end when a complete reply arrives, except for the separate follow-up and steady-state intervals below. The cold Work reply contains the first 20 rows. Idle reconnects receive a matching signature and busy reconnects receive a two-row delta. Real project reads, radio wake-up, TLS, packet loss, rendering and SQLite work on iPhone can all change these results. Small differences from two or three samples are inconclusive.

### Next screen after Work

Medians of three paired runs per condition. Each run sends Work in the handshake. The client requests lane snapshots immediately on receiving Work. The Lanes column measures **only the additional wait** for that request, including any database traffic already queued. The harness checks that the returned lane list is nonempty and has a signature.

| Network | Scenario | Work (ms) | Lanes after Work (ms) | Lanes change |
|---|---|---:|---:|---:|
| 3G | Cold, backlog | 1606.4 → 1468.9 | 1121.3 → 474.6 | -57.7% |
| LTE | Cold, backlog | 223.6 → 209.6 | 78.7 → 78.7 | 0.0% |
| 3G | Reconnect, backlog | 1437.8 → 1431.8 | 1040.3 → 475.4 | -54.3% |
| LTE | Reconnect, backlog | 213.7 → 217.9 | 79.1 → 93.0 | +17.6% |

The first LTE reconnect run showed a 13.9 ms increase on the second request. In a separate nine-pair LTE repeat, median Work took 215.0 → 219.9 ms and Lanes after Work took 78.1 → 78.8 ms. The larger second-request difference did not persist. The small Work slowdown remained.

### Retransmission check

Medians of four paired runs per condition with Work in the handshake and Lanes requested immediately afterwards. The proxy delays a random 2% of pieces to model retransmission. The last column counts downstream bytes during the five seconds after the handshake, including both replies and any catch-up traffic.

| Network | Scenario | Work (ms) | Lanes after Work (ms) | Downstream (KiB) |
|---|---|---:|---:|---:|
| 3G | Cold, backlog | 1614.0 → 1476.7 | 1130.4 → 467.8 | 151.2 → 11.7 |
| 3G | Busy reconnect | 1433.0 → 1439.8 | 1043.7 → 469.8 | 59.5 → 10.0 |
| LTE | Cold, backlog | 233.4 → 220.6 | 78.9 → 84.7 | 151.2 → 11.7 |
| LTE | Busy reconnect | 223.2 → 222.9 | 164.6 → 93.1 | 59.5 → 10.0 |

The 3G follow-up still arrived more than half a second sooner in both cases. Two intervals were slightly slower, by 6.8 ms for Work on 3G reconnect and 5.8 ms for Lanes on cold LTE. This sample is too small to distinguish those changes from run-to-run variation.

### Work included in the handshake

Medians of two paired runs per condition. This is the closer model for iOS when the project is already known. In these runs Work arrived before the first database batch. The old host could already have queued that batch behind it. Cold byte totals cover the connection through five seconds after hello. Reconnect byte totals cover the connection through the short settling interval after Work, including the first batch. These are proxy traffic counters.

| Network | Scenario | Hello (ms) | Work (ms) | Work change | Down (KiB) | Up (KiB) |
|---|---|---:|---:|---:|---:|---:|
| 3G | Cold, backlog | 1455.2 → 1448.8 | 1612.9 → 1479.8 | -8.3% | 149.1 → 9.6 | 2.5 → 1.4 |
| LTE | Cold, backlog | 206.5 → 220.6 | 221.7 → 220.8 | -0.4% | 149.1 → 9.6 | 2.5 → 1.4 |
| 3G | Idle reconnect | 1415.6 → 1408.1 | 1415.7 → 1408.2 | -0.5% | 8.7 → 7.4 | 1.8 → 1.4 |
| LTE | Idle reconnect | 218.9 → 215.9 | 219.0 → 216.1 | -1.3% | 8.7 → 7.4 | 1.8 → 1.4 |
| 3G | Reconnect, backlog | 1431.8 → 1433.8 | 1431.9 → 1433.9 | +0.1% | 57.4 → 7.9 | 1.8 → 1.4 |
| LTE | Reconnect, backlog | 228.9 → 234.9 | 229.0 → 235.0 | +2.6% | 57.4 → 7.9 | 1.8 → 1.4 |

### Work requested after the handshake

Medians of two paired runs per condition. These runs illustrate what happens when the request needs to wait for the handshake. The cold backlog is about 585 KiB before compression. With a large first batch, about 60 KiB can arrive before Work. The control case has a similarly sized backlog but only a small project row in the first batch. The old host delays later batches for at least three seconds. Reconnect with a backlog models 180 changes while away.

| Network | Scenario | Hello (ms) | Work (ms) | Work change | Down (KiB) | Up (KiB) |
|---|---|---:|---:|---:|---:|---:|
| LAN | Cold, backlog | 16.3 → 12.1 | 20.7 → 13.3 | -35.7% | 149.1 → 9.6 | 2.5 → 1.4 |
| LTE | Cold, backlog | 205.3 → 211.0 | 282.7 → 290.0 | +2.6% | 149.1 → 9.6 | 2.5 → 1.4 |
| 3G | Cold, backlog | 1421.0 → 1394.2 | 2668.5 → 1881.2 | -29.5% | 149.1 → 9.6 | 2.5 → 1.4 |
| LAN | Cold, small first batch | 9.1 → 5.0 | 10.7 → 5.8 | -45.8% | 154.4 → 9.6 | 2.9 → 1.4 |
| LTE | Cold, small first batch | 210.7 → 209.3 | 288.8 → 286.9 | -0.7% | 154.4 → 9.6 | 2.9 → 1.4 |
| 3G | Cold, small first batch | 1410.9 → 1386.4 | 1894.9 → 1870.9 | -1.3% | 153.6 → 9.6 | 2.1 → 1.4 |
| LAN | Idle reconnect | 10.0 → 16.3 | 11.0 → 17.1 | +55.5% | 8.7 → 7.4 | 1.9 → 1.5 |
| LTE | Idle reconnect | 212.9 → 203.8 | 276.1 → 266.4 | -3.5% | 8.7 → 7.4 | 1.9 → 1.5 |
| 3G | Idle reconnect | 1404.5 → 1396.1 | 1863.0 → 1835.8 | -1.5% | 8.7 → 7.4 | 1.9 → 1.5 |
| LAN | Reconnect, backlog | 14.3 → 9.3 | 16.9 → 11.1 | -34.3% | 57.4 → 7.9 | 1.9 → 1.5 |
| LTE | Reconnect, backlog | 211.0 → 203.7 | 290.0 → 274.7 | -5.3% | 57.4 → 7.9 | 1.9 → 1.5 |
| 3G | Reconnect, backlog | 1420.3 → 1391.1 | 2416.1 → 1847.6 | -23.5% | 57.5 → 7.9 | 1.9 → 1.5 |

### Connected refresh

Medians of two paired runs. The unchanged case sends three conditional requests. The change case measures from an injected change through receipt of the hint, then through revalidation in the harness. These measurements exclude the app's refresh debounce. Both clients ignored all excluded-table changes. A visible change reduced the notification from 7.2 to 0.2 KiB and acknowledgement traffic from 369 bytes to zero.

| Network | Unchanged (ms) | Unchanged down (KiB) | Hint (ms) | Revalidated (ms) | Mutation down (KiB) | Mutation up (KiB) |
|---|---:|---:|---:|---:|---:|---:|
| LAN | 1.8 → 1.6 | 1.8 → 1.8 | 205.7 → 212.1 | 207.8 → 214.2 | 9.6 → 1.8 | 1.4 → 1.0 |
| LTE | 94.3 → 79.3 | 1.8 → 1.8 | 135.0 → 102.6 | 214.1 → 182.0 | 9.6 → 1.8 | 1.4 → 1.0 |
| 3G | 486.0 → 487.2 | 1.8 → 1.8 | 560.3 → 411.1 | 1052.5 → 882.9 | 9.6 → 1.8 | 1.4 → 1.0 |

## iOS simulator

The [existing heavy-load suite](../../apps/ios/ADETests/HeavyLoadBenchTests.swift) ran on the same MacBook simulator in Debug, starting from `0cf41a8266` and comparing the revised working tree. The suite warms each case and averages its timed iterations in a single pass per build. Repeated-input cases benefit from cache hits. The Hub rebuild case changes one chat preview per iteration. The separate merge case repeats an unchanged input. Fractions of a millisecond can vary across runs.

| Existing benchmark | Old (ms) | New (ms) | Change |
|---|---:|---:|---:|
| `workBackgroundCommandPresentation.500.cold` | 41.508 | 29.015 | -30.1% |
| `workBackgroundCommandPresentation.500.repeat` | 5.319 | 0.425 | -92.0% |
| `database.fetchSessions.100` | 0.736 | 0.644 | -12.5% |
| `rosterApplyDelta+liveMetaOnly.50x100` | 0.798 | 0.286 | -64.2% |
| `computeActiveSessionsSnapshot.5x20x50` | 95.808 | 77.622 | -19.0% |
| `parseMarkdownBlocksForStreaming.10KB` | 3.438 | 1.363 | -60.4% |
| `syncPreprocessIncomingHot.rosterDelta` | 0.139 | 0.138 | -0.7% |
| `hubRebuildCore.50+3x50x100` | 54.134 | 6.738 | -87.6% |
| `hubMergeFleetRosters.50+3x50x100` | 41.028 | 0.082 | -99.8% |
| `rosterHubApplyDelta.50x100` | 4.197 | 0.399 | -90.5% |
| `rosterHubOrdered.50x100` | 4.620 | 0.549 | -88.1% |
| `workRemoteMachineRepos.3x50x100` | 0.006 | 0.005 | -16.7% |

The 10-second simulated update storm produced 159 triggers and 41 rebuilds in both versions. The reducer still takes substantial time for 5,000 sessions. It runs off the main actor on the scheduled refresh path. A trial that rejected shorter Markdown streams took 29.644 ms per 10 KB. The final parser checks the cache entry's generation so restarting a stream can reuse the cache again.

## Reproduce

Run from the repository root after installing the CLI dependencies. Use a Mac simulator for the iOS suite, with `ADE_PERF_BENCH=1` in the test runner environment. Normal test runs skip timing cases. The network runs alternate which mode runs first.

```sh
node apps/ade-cli/node_modules/tsx/dist/cli.mjs scripts/perf/net/mobile-cache-weak-net.bench.mts --runs 2 --profiles lan,lte,3g --post-hello-ms 5000
node apps/ade-cli/node_modules/tsx/dist/cli.mjs scripts/perf/net/mobile-cache-weak-net.bench.mts --runs 2 --profiles 3g,lte --pipelined --scenarios cold_contended,reconnect_idle,reconnect_behind
node apps/ade-cli/node_modules/tsx/dist/cli.mjs scripts/perf/net/mobile-cache-weak-net.bench.mts --runs 3 --profiles 3g,lte --pipelined --followup-lanes --scenarios cold_contended,reconnect_behind --post-hello-ms 5000
node apps/ade-cli/node_modules/tsx/dist/cli.mjs scripts/perf/net/mobile-cache-weak-net.bench.mts --runs 4 --profiles 3g,lte --pipelined --followup-lanes --scenarios cold_contended,reconnect_behind --post-hello-ms 5000 --loss 2
node apps/ade-cli/node_modules/tsx/dist/cli.mjs scripts/perf/net/mobile-cache-weak-net.bench.mts --runs 9 --profiles lte --pipelined --followup-lanes --scenarios reconnect_behind --post-hello-ms 5000
```

The lab measures reply delivery and local computation separately. A real-device check should compare the same account on both builds over a variable cellular connection, including a temporary disconnect, resuming each computer, opening uncached media and verifying one replay per queued command.
