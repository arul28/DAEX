# Interactive iPhone App Control & Mobile Browser Streaming Performance

Measured on `feat/remote-machines-and-live-controls` (HEAD `a0709c0269`, macOS, Node `v26.3.0`) on 2026-12-16 using controlled local transport tests in `scripts/perf/service/app-control-browser-sync-stream.bench.mts` and `scripts/perf/service/mac-desktop-sync-stream.bench.mts`.

## Command (repeatable)

```sh
# Full run (20 s deterministic virtual-clock suites + live 127.0.0.1 TCP/WS loopback):
node --import ./apps/ade-cli/node_modules/tsx/dist/loader.mjs \
  scripts/perf/service/app-control-browser-sync-stream.bench.mts

# Deterministic virtual-clock + CPU suites only:
SKIP_LOOPBACK=1 node --import ./apps/ade-cli/node_modules/tsx/dist/loader.mjs \
  scripts/perf/service/app-control-browser-sync-stream.bench.mts
```

## Architecture & Opt-In / Background-Drain Verification

### Interactive iPhone App Control (`appControlSyncStream.ts`)

- **Opt-in delivery:** Zero frames are pushed until a sync client sends `appControl.streamSubscribe` (on iPhone `AppControlLiveView.swift`, only while visible, foreground, connected, and app attached; on web `adapter/appControl.ts`, only while a mounted view holds `holdFrames(laneId)`).
- **Demand-gated capture:** `appControlSyncStream.ts` reports active lane demand via `source.setFrameDemand("sync-stream", laneIds)`. `appControlLaneController.ts` pauses CDP `Page.startScreencast` (`APP_CONTROL_FRAME_DEMAND_GRACE_MS = 5_000`) once no source or recording demands the lane.
- **Zero idle background drain (verified):**
  - With 0 subscribers and 10,000 incoming 78 KiB frames: `0.41-0.42 ms` total (`0.04 µs/frame`), `0` timers armed, `0` `setFrameDemand` calls.
  - Joining a second viewer on the same lane emits `0` redundant `setFrameDemand` sweeps (was `1`).
  - On `releaseConnection` / `unsubscribe` / `dispose`: subscriptions drop to `0`, all timers clear (`0` active timers), and `setFrameDemand` clears to `[]`. Default timers now call `.unref?.()`.
- **Opt-in interactive input (`appControl.input`):** Off until user enables Take Control (`AppControlInputController`), never persisted, controller-only (`queueable: false`), and validated fail-closed against the live subscription, connected session, `frameSeq`, and `FrameView`.

### Mobile Browser Streaming (`workTools.readBrowserTabFrame` + `builtInBrowserPreviewStream.ts`)

- **No push sync stream exists yet:** There is no `browserSyncStream.ts` in `apps/ade-cli/src/services/sync/`. Mobile (`WorkToolsSheet.swift`: 300 ms poll, `maxWidth = 1_000`) and remote desktop (`RemoteBrowserTabs.tsx`: 250 ms poll, `maxWidth = 1_440`) pull-poll `workTools.readBrowserTabFrame` over the shared sync WebSocket -> `workToolsStateService.ts` -> Desktop Bridge -> `builtInBrowserService.captureTabFrameForRemote` -> `builtInBrowserTabCapabilities.watchTabForRemote` -> `createBuiltInBrowserPreviewStreams` (4 fps capture loop).
- **Opt-in & background drain (verified):**
  - iPhone cancels the poll task when the Browser sheet closes, switches tools, or leaves `scenePhase == .active`. Remote desktop stops polling when `document.visibilityState !== "visible"` or parked.
  - Host `watchTabForRemote` starts `previewStreams` (`owner: "remote"`) on first poll and auto-stops capture and releases phone-size `remoteViewport` emulation after `REMOTE_WATCH_LEASE_MS = 6_000` with no polls (`leaseAutoStopped: true` in all 5 browser scenarios).
  - `builtInBrowserPreviewStream.ts` deduplicates identical captures (`81 captures -> 1 host emit` on static pages) and `builtInBrowserTabCapabilities.ts` skips local Electron IPC broadcasts when only `"remote"` is watching.

## Bottlenecks Identified & Targeted Fixes in `appControlSyncStream.ts`

1. **Shared-connection drain conflict & lane starvation (Fixed):** Previously each `Subscription` created its own `SyncSocketDrainEstimator` even when multiple subscriptions shared one `connectionId` (`peer.ws.bufferedAmount`). A sibling write made other subscriptions observe rising `pendingBytes()`, falsely trip stall tightening down to `32 KiB`, and starve behind phase-locked siblings (`perSubFps = [3.1, 0.1, 3.1, 0.1]`, fairness `0.03` on 4-lane 2 Mbps; `[1.6, 0.1]`, fairness `0.06` on reconnect overlap).
   - **Fix:** Share one `ConnectionState` (`SyncSocketDrainEstimator` + subscriber set) per `connectionId` (deleted when the connection's last subscription ends) and run O(K) (`K <= 8`) least-recently-sent turn-taking among ready subscribers sharing that socket.
2. **60 Hz CDP frame storm blinding `drain.observe()` & spinning `pendingBytes()` (Fixed):** `syncSocketDrainEstimator.ts` requires `dt >= 20 ms` (`DRAIN_SAMPLE_MIN_DT_MS`) for non-zero drain samples, but overwrites `lastPendingAtMs` on every `observe()` call. At 60 Hz (`16.6 ms`) or 120 Hz (`8.3 ms`), calling `flush()` on every arriving frame while already backpressured reset `lastPendingAtMs` every `16 ms`, preventing drain/stall sampling and reading `pendingBytes()` up to `1,264-1,550` times per 20 s (`97x` per delivered frame on 3G).
   - **Fix:** When a subscription already has a rate/byte/backpressure timer armed, incoming frames only replace the single `pending` slot (latest-frame-wins) without calling `flush()`. Non-zero `drain.observe()` calls are spaced by at least `25 ms`, and stalled consumers (`drain.isStalled`) back off retry probes to `250 ms`.
3. **Queue stacking & cold-start buffer burst (Fixed):** Lowered `APP_CONTROL_SYNC_STREAM_TARGET_QUEUE_MS` from `250 ms` to `120 ms` and gated cold-start (`drainBytesPerMs === null`) non-empty sockets to `minPendingLimitBytes` (`32 KiB`) until a first drain sample is observed. This prevents piling 2-3 independent JPEG frames onto a saturated socket (`peakBufferedKiB`: `153 -> 78 KiB` at 5 Mbps, `153 -> 39 KiB` on 4-lane grids, `235 -> 78 KiB` on live 1 Mbps TCP loopback).
4. **Indexed fan-out & deduplicated demand (Fixed):** Replaced full-map scans in frame fan-out and `laneViewerCount` with `subscriptionsByLane`, cutting 8-sub 3,600-frame dispatch CPU from `1.47 ms` to `0.54-0.55 ms` (`-63%`), and deduplicated `reportFrameDemand()`.
5. **Opt-in end-to-end `appControl.streamAck` pacing across `SO_SNDBUF` & relay hops (Fixed):** Even with `ws.bufferedAmount <= 78 KiB`, macOS loopback TCP `SO_SNDBUF` (~500–600 KiB) and Cloudflare Durable Object relays (`ws.bufferedAmount === 0`) previously absorbed 6–7+ unpaced JPEGs (`3.8-5.1 s` frame latency, `4.3 s` input RTT on 1 Mbps loopback; `10-13 MiB` relay backlog on 1 Mbps relay). Added opt-in `acknowledgements: true` on `appControl.streamSubscribe` + per-frame `ackId` + immediate O(1) per-peer `appControl.streamAck` routing (`syncHostService.ts`, `brainProjectActionsSyncHandler.ts`, `sharedSyncListener.ts`, `appControlSyncStream.ts`, web `client.ts` + `adapter/appControl.ts`, iOS `RemoteModels.swift` + `SyncService.swift`). Cold start and slow links stay at 1 unacked frame across the shared connection; fast links with measured ACK delivery within `120 ms` may pipeline up to 2 frames within `pendingLimitBytes`. Older clients omitting `acknowledgements: true` and older hosts omitting `ackId` remain 100% backwards-compatible.

## Measured Before vs. After — App Control (`appControlSyncStream.ts`)

### 1. Single Interactive iPhone Viewer (20 s deterministic, 60 Hz CDP unless noted, `appControl.input` every 500 ms)

All runs delivered the final trailing frame (`finalFrameDelivered: true`), `0` rejected inputs, and `0%` time >= 512 KiB.

| Scenario | 2nd-half FPS (Before -> After) | Wire kbps (Before -> After) | Frame Lat p50 / p90 ms (Before -> After) | Input RTT p50 / p90 ms (Before -> After) | Control p50 / p90 ms (Before -> After) | Peak buf KiB (Before -> After) | `pendingBytes()` reads (Before -> After) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `lan_20000kbps_5ms_80kb_60hz` | 10.1 -> **10.1** | 6,501 -> **6,501** | 37 / 37 -> **37 / 37** | 37 / 37 -> **37 / 37** | 5 / 5 -> **5 / 5** | 79 -> **79** | 402 -> **402** |
| `mid_5000kbps_20ms_80kb_60hz` | 7.9 -> **7.7** | 5,087 -> **4,958** | 262 / 269 -> **157 / 164** | 222 / 275 -> **105 / 145** | 200 / 245 -> **105 / 145** | 153 -> **78** | 731 -> **470** |
| `weak_lte_1000kbps_60ms_80kb_60hz` | 1.6 -> **1.6** | 1,036 -> **1,036** | 703 / 703 -> **710 / 719** | 473 / 721 -> **475 / 760** | 422 / 622 -> **414 / 621** | 78 -> **79** | 1,264 -> **255** |
| `weak_lte_1000kbps_60ms_80kb_10hz` | 1.4 -> **1.6** | 907 -> **1,036** | 703 / 703 -> **759 / 793** | 306 / 506 -> **475 / 760** | 305 / 505 -> **414 / 621** | 78 -> **79** | 375 -> **255** |
| `3g_400kbps_200ms_80kb_60hz` | 0.7 -> **0.7** | 457 -> **457** | 1,808 / 3,208 -> **1,819 / 3,129** | 1,291 / 1,928 -> **1,279 / 1,905** | 1,088 / 1,713 -> **1,074 / 1,700** | 78 -> **78** | 1,358 -> **239** |
| `congested_wifi_2000kbps_stall_120kb_60hz` | 2.0 -> **2.0** | 1,933 -> **1,933** | 507 / 907 (max 1,391) -> **513 / 915 (max 1,085)** | 175 / 475 -> **396 / 542** | 175 / 475 -> **265 / 464** | 118 -> **118** | 1,230 -> **254** |
| `large_160kb_1000kbps_60ms_60hz` | 0.9 -> **0.9** | 1,161 -> **1,161** | 1,343 / 2,177 -> **1,353 / 2,098** | 767 / 1,361 -> **728 / 1,297** | 665 / 1,262 -> **726 / 1,296** | 157 -> **157** | 1,331 -> **229** |

Note on `weak_lte_1000kbps_60ms_80kb_10hz` and `congested_wifi_2000kbps_stall_120kb_60hz`: drain-aware retry wakes up immediately after the prior 78-117 KiB frame drains instead of idling on a 100 ms timer gap, increasing 10 Hz throughput (`1.4 -> 1.6 fps`) and keeping the 1-2 Mbps link continuously utilized, which raises control/input median when periodic 500 ms control probes align with an active frame transmission (still bounded by 1 frame in flight, `peakBufferedKiB = 79 / 118 KiB`).

### 2. Multi-Viewer Isolation & Shared-Connection Fairness (20 s deterministic)

| Scenario | Per-viewer / per-sub FPS (Before -> After) | Fairness min/max (Before -> After) | Frame Lat p50 / p90 / max ms (Before -> After) | Control p50 / p90 ms (Before -> After) | Peak buf KiB (Before -> After) | `pendingBytes()` reads (Before -> After) |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| `same_lane_fast_slow_stalled_78kb_60hz` (3 viewers) | Fast LAN: 10.1 -> **10.1**; 3G: 0.7 -> **0.7**; Stalled: 0 -> **0** | isolated | Fast: 37/37/54 -> **37/37/54**; 3G: 1,808/3,125 -> **1,812/2,983** | Fast: 5/5 -> **5/5**; 3G: 1,118/1,746 -> **1,093/1,713** | Fast 79, 3G 78, Stalled 512 | 3G: 1,358 -> **237**; Stalled: 1,550 -> **143** |
| `4_lanes_grid_2000kbps_40kb_60hz` (4 subs, 1 WS) | `[3.1, 0.1, 3.1, 0.1]` -> **`[1.6, 1.6, 1.6, 1.6]`** | 0.03 -> **1.00** | 192 / 192 / 909 -> **201 / 208 / 767** | 160 / 160 -> **104 / 113** | 153 -> **39** | 3,532 -> **558** |
| `4_lanes_grid_1000kbps_40kb_60hz` (4 subs, 1 WS) | `[0.8, 1.1, 1.2, 0.4]` -> **`[0.9, 0.8, 0.8, 0.9]`** | 0.33 -> **0.89** | 383 / 633 / 1,650 -> **393 / 601 / 1,580** | 223 / 349 -> **270 / 278** | 155 -> **39** | 4,300 -> **496** |
| `4_lanes_grid_2000kbps_24kb_10hz` (4 subs, 1 WS) | `[3.1, 2.1, 3.0, 2.1]` -> **`[2.7, 2.6, 2.6, 2.7]`** | 0.68 -> **0.96** | 137 / 221 / 528 -> **207 / 252 / 551** | 43 / 43 -> **107 / 153** | 90 -> **32** | 868 -> **875** |
| `reconnect_overlap_2_subs_1000kbps_80kb_60hz` (2 subs, 1 WS) | `[1.6, 0.1]` -> **`[0.9, 0.8]`** | 0.06 -> **0.89** | 703 / 920 / 1,637 -> **711 / 829 / 1,473** | 422 / 622 -> **413 / 668** | 157 -> **78** | 2,674 -> **482** |

Regression check on `scripts/perf/service/mac-desktop-sync-stream.bench.mts` (`SKIP_LOOPBACK=1`):
- `desktop_plus_1_app_preview_1000kbps`: Desktop `19.9 fps` (p50 `333 -> 331 ms`, p90 `523 -> 514 ms`, `0` undecodable), preview `0.5 fps` (p50 `313 -> 391 ms`), control `281/515 -> 292/498 ms`, peak `141 KiB` (`0% >= 512 KiB`).
- `desktop_plus_1_app_preview_2000kbps`: Desktop `29.9 fps` (p50 `189 -> 208 ms`, p90 `400 -> 354 ms`, `0` undecodable), preview `0.9 -> 0.8 fps` (p50 `152 -> 226 ms`), control `133/365 -> 144/325 ms`, peak `157 KiB` (`0% >= 512 KiB`).
- `app_control_preview_4_lanes_2000kbps`: `aggFps` `10.2 -> 10.5`, peak buffer **`76 -> 32 KiB (-58%)`**, p50 `142 -> 201 ms` (trade-off of strict 4-lane fairness + 1-frame socket cap on a 10 Hz source where waiting lanes carry ~50 ms capture age), control `92/145 -> 110/147 ms`.

### 3. Live Local 127.0.0.1 TCP + WebSocket Loopback (Real `ws` + Token-Bucket TCP Proxy, 2 Repeats)

| Live loopback scenario | 2nd-half FPS (Legacy -> **`streamAck`**) | Wire kbps (Legacy -> **`streamAck`**) | Frame Lat p50 / p90 ms (Legacy -> **`streamAck`** run1 / run2) | Input RTT p50 / p90 ms (Legacy -> **`streamAck`** run1 / run2) | Peak `ws.bufferedAmount` KiB (Legacy -> **`streamAck`**) |
| --- | ---: | ---: | ---: | ---: | ---: |
| `live_app_control_lan_unthrottled` (2 s, 78 KiB) | 11.0 -> **11.0 / 10.0** | 7,072 -> **7,073 / 6,430** | 15/34 -> **19/33** (run2 **18/26**) | 0/0 -> **1/1** (run2 **1/1**) | 0 -> **0** |
| `live_app_control_1000kbps_single` (6 s, 78 KiB) | 1.67 -> **1.67 / 1.67** | 1,072 -> **1,073 / 1,073** | 3,829 / 4,916 -> **672 / 676 (-82% / -86%)** (run2 **644 / 677**) | 4,314 / 4,314 (1 hit) -> **381 / 629 (-91%, 8 hits)** (run2 **391 / 628**) | 78 -> **0** |
| `live_app_control_multi_viewer_lan_plus_500kbps` (6 s, 78 KiB) | LAN: 10.33 -> **10.0 / 10.0**; 500k: 0.67 -> **0.67 / 0.67** | LAN: 6,643 -> **6,430**; 500k: 429 -> **430** | LAN: 14/32 -> **30/35** (run2 **22/34**); 500k: 4,792 -> **1,322 (-72%)** (run2 **1,316**) | LAN: 0/1 -> **0/1**; 500k: starved (0 hits) -> **684 / 1,086 (6 hits)** | LAN: 0 -> **0**; 500k: 78 -> **0** |
| `live_app_control_4_lanes_1000kbps` (6 s, 39 KiB) | 3.33 -> **3.33 / 3.33** (`[0.67, 1, 1, 0.67]`) | 1,076 -> **1,078 / 1,078** | 4,052 / 5,079 -> **337 / 354 (-92% / -93%)** (run2 **333 / 352**) | 4,341 / 4,341 (1 hit) -> **172 / 259 (-96%, 7 hits)** (run2 **167 / 264**) | 39 -> **0** |

### 4. Opt-In `appControl.streamAck` Deterministic Relay & Direct Link Suite (20 s, 60 Hz CDP)

Models zero-`ws.bufferedAmount` relay hops (`relayHop: true`, e.g., Cloudflare Durable Object) and direct links with `acknowledgements: true`:

| Scenario | 2nd-half FPS | Wire kbps | Frame Lat p50 / p90 ms | Input RTT p50 / p90 ms | Control p50 / p90 ms | Peak Queue KiB | `pendingBytes()` reads |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `relay_1000kbps_60ms_80kb_60hz_legacy` (no ACK) | 0.0 (`finalFrameDelivered: false`) | 6,501 | starved | starved | starved | **13,352** (96.5% >= 512 KiB) | 402 |
| `relay_1000kbps_60ms_80kb_60hz_ack` (**with ACK**) | **1.4** (`finalFrameDelivered: true`) | **907** | **714 / 720** | **441 / 728** | **388 / 677** | **78 (-99.4%, 0% >= 512 KiB)** | **84** |
| `relay_20000kbps_40ms_80kb_60hz_ack` (80 ms RTT relay) | **10.1** | 6,501 | **85 / 85** | **85 / 85** | **40 / 40** | **78** | 603 |
| `lan_20000kbps_5ms_80kb_60hz_ack` | **10.1** | 6,501 | **44 / 44** | **25 / 25** | **5 / 5** | **78** | 604 |
| `mid_5000kbps_20ms_80kb_60hz_ack` | **6.0** | 3,865 | **157 / 164** | **64 / 138** (was 105 / 145) | **64 / 138** (was 105 / 145) | **78** | 361 |
| `3g_400kbps_200ms_80kb_60hz_ack` | **0.6** | 393 | **1,818 / 1,901** (p90 -39%) | **1,357 / 1,872** | **862 / 1,377** (was 1,074 / 1,700) | **78** | **33** (was 239) |
| `congested_wifi_2000kbps_stall_120kb_60hz_ack` | **1.8** | 1,740 | **518 / 922** (max 1,020) | **365 / 739** | **360 / 738** | **118** | **106** (was 254) |
| `4_lanes_grid_1000kbps_40kb_60hz_relay_legacy` | 0.0 (fairness 0.00) | 5,302 | starved | — | starved | **10,342** (96.0% >= 512 KiB) | 648 |
| `4_lanes_grid_1000kbps_40kb_60hz_relay_ack` (**with ACK**) | **2.7** (`[0.7, 0.7, 0.6, 0.7]`, fairness **0.86**) | **876** | **393 / 1,218** | — | **132 / 347** | **39 (-99.6%, 0% >= 512 KiB)** | **150** |
| `4_lanes_grid_2000kbps_40kb_60hz_ack` | **4.9** (`[1.2, 1.2, 1.3, 1.2]`, fairness **0.92**) | 1,587 | **201 / 208** | — | **85 / 155** | **39** | **287** (was 558) |

## Implemented Optimizations & Measured Before vs. After — Mobile Browser Pull-Poll (`workTools.readBrowserTabFrame`)

Implemented backwards-compatible conditional polling (`ifNoneMatchCapturedAt` -> `unchanged: true`, `frame: null`, `frameCapturedAt`, with fresh `url` / `title` / `isLoading` / `navigation` / viewport / `pendingHttpAuth` / `loadError` metadata) across shared types, `syncRemoteCommandService.ts`, `workToolsStateService.ts`, desktop bridge, `builtInBrowserService.ts`, and iOS `RemoteModels.swift` + `SyncService.swift`. Also fixed `builtInBrowserPreviewStream.ts` and `builtInBrowserTabCapabilities.ts` (`watchTabForRemote`) to track per-owner `(fps, maxWidth)` subscriptions and rolling per-`(fps, maxWidth)` remote demand buckets (6 s lease TTL) so `maxWidth` upgrades immediately when a wider viewer joins and both `maxWidth` and `fps` automatically step back down when wider or higher-FPS viewers leave.

Captures run via `createBuiltInBrowserPreviewStreams` (4 fps remote, 59 KiB JPEG), polled every 300 ms by iPhone and 250 ms by remote desktop, with tab metadata mutated every 1 s to verify fresh metadata delivery on unchanged replies.

### Deterministic (20 s, Node `v26.3.0`)

| Scenario | Host captures / unique emits | Primary wire kbps (Before -> After) | Viewer polls/s (unique fps) | Unchanged / redundant replies (2nd half) | Fresh metadata updates (2nd half) | Poll RTT p50 ms (Before -> After) | Input RTT p50 / p90 ms (Before -> After) | Control p50 / p90 ms (Before -> After) | Lease auto-stopped |
| --- | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | :---: |
| `phone_static_60kb_1000kbps_60ms` (legacy -> **conditional**) | 81 / **1** | 827.9 -> **15.4 (-98.1%)** | 1.7 -> **3.3** (0.0 unique) | **33 unchanged / 0 redundant** (was 0 / 17) | **10 / 10** | 607 -> **127 (-79%)** | 262 / 546 -> **125 / 125 (-52% / -77%)** | 223 / 475 -> **62 / 62 (-72% / -87%)** | yes |
| `phone_static_conditional_60kb_3g_400kbps_200ms` | 81 / **1** | **13.4** | **2.4** (0.0 unique) | **24 unchanged / 0 redundant** | **9 / 9** | **410** | **408 / 408** | **205 / 205** | yes |
| `phone_active_conditional_60kb_1000kbps_60ms` | 81 / 79 | 827.9 (no regression) | 1.7 (1.7 unique) | 0 / 0 | 10 / 10 | 607 | 262 / 546 | 223 / 475 | yes |
| `phone_active_conditional_60kb_3g_400kbps_200ms` | 81 / 79 | 345.0 (no regression) | 0.7 (0.7 unique) | 0 / 0 | 7 / 7 | 1,611 | 764 / 1,416 | 649 / 1,251 | yes |
| `2_viewers_static_conditional_same_conn_1000kbps` | 81 / **1** | **25.9** | phone 3.4, desktop 4.0 (0.0 unique) | **34 + 40 unchanged / 0 redundant** | **10 / 10 each** | **127** | **125 / 125** | **62 / 62** | yes |
| `2_viewers_active_conditional_same_conn_1000kbps` | 81 / 79 | 1,021.1 | phone 1.0, desktop 1.1 | 0 / 0 | 10 / 10 each | 973 | 631 / 951 | 575 / 895 | yes |
| `2_viewers_independent_links_1000kbps` | 81 / 79 | 827.9 | 1.7 each | 0 / 0 | 10 / 10 each | 607 | 262 / 546 | 223 / 475 | yes |

Note: `primaryWireKbps2ndHalf` in deterministic runs includes competing 500 ms control probes + input replies (~7 kbps); conditional browser replies alone are ~8.4 kbps at 3.3 polls/s.

### Host Preview Lease Upgrade & Downgrade (`browserLeaseDowngrade`, Node `v26.3.0`)

- **Local 24 fps card + remote 4 fps phone (`1000px`) -> local card unmounts:** host captures in 2 s dropped from **`47`** to **`8`** (**`5.88x` fewer captures** immediately on `stop()`, instead of staying latched at 24 fps).
- **Wider remote viewer joins then expires:** capture `maxWidth` upgraded immediately **`1000 -> 1280`** (`BUILT_IN_BROWSER_PREVIEW_MAX_WIDTH_LIMIT`) and downgraded automatically **`1280 -> 1000`** once the wider bucket's 6 s lease expired, with `watchersAfterStop: false` when all viewers stop.

### Live Local 127.0.0.1 TCP Loopback (4 s, 1 Mbps proxy, 59 KiB JPEG, 2 Runs, Node `v26.3.0`)

| Live loopback scenario | Polls/s (unique fps) | Unchanged replies (2nd half) | Wire kbps (run1 / run2) | Poll RTT p50 / p90 ms (run1 / run2) | Input RTT p50 / p90 ms (run1 / run2) |
| --- | --- | ---: | ---: | ---: | ---: |
| `live_browser_poll_static_legacy_1000kbps` (Before) | 1.5 (0.0 unique) | 0 (100% redundant) | 725.2 / 725.2 | 423 / 427 (`420 / 429`) | 130 / 236 (`126 / 235`) |
| `live_browser_poll_static_conditional_1000kbps` (**After**) | **3.5** (0.0 unique) | **7 / 7 (0 redundant)** | **9.3 / 9.3 (-98.7%)** | **1 / 6 (`0 / 1`)** | **1 / 3 (`0 / 1`)** |
| `live_browser_poll_active_conditional_1000kbps` (**After**) | 1.5 (1.5 unique) | 0 | 725.2 / 725.2 | 423 / 427 (`421 / 423`) | 138 / 245 (`131 / 236`) |

## Live video (H.264 on one socket)

Phones, the web client and other desktops now open App Control apps and browser
tabs as live video
([how it works](../features/computer-use/app-control.md#live-video-and-input)).
The JPEG paths above are what an older host or client falls back to.

Measured on December 22, 2026: Windows 11, Ryzen 9 7950X3D, RTX 4090, 1280×800,
the real encoder window, service and web viewer over loopback. The page moves on
every frame. "Press to picture" runs from the press on the viewer to the changed
picture on its canvas (20 or 30 presses).

| Path | fps | Mbps | Press to picture, p50 / p90 |
| --- | ---: | ---: | ---: |
| Browser, before (JPEG poll) | 4.0 | 1.5 | 464 / 668 ms |
| Browser, live video | 60 | 1.5 | 36 / 47 ms |
| Browser, live JPEG (no H.264 encoder) | 15 | 4.2 | 74 / 104 ms |
| App Control, before (JPEG in JSON) | 9.9 | 3.6 | 79 / 122 ms |
| App Control, live video | 60 | 2.3 | 44 / 69 ms |
| App Control, live JPEG (no desktop app) | 15 | 4.3 | 51 / 90 ms |

On a slow link (1 Mbps, 60 ms round trip):

| Path | fps | Press to picture, p50 / p90 |
| --- | ---: | ---: |
| Browser, live video | 21 | 126 / 144 ms |
| App Control, live video | 18 | 137 / 197 ms |
| App Control, live JPEG | 2.3 | 542 / 616 ms |

A Mac host (Mac Studio, the same harness, December 23, 2026):

| Path | fps | Press to picture, p50 / p90 |
| --- | ---: | ---: |
| Browser, live video | 60 | 29 / 49 ms |
| App Control, live video | 60 | 40 / 50 ms |
| App Control, live JPEG (no desktop app) | 15 | 41 / 75 ms |
| Browser, live video on the slow link | 43 | 116 / 127 ms |
| App Control, live video on the slow link | 17 | 154 / 195 ms |

**Cost.** Nobody watching, or a page that stands still: no measurable CPU. A
second viewer shares the first one's encoder and joins in about 20 ms. The
encoder window closes 20 s after the last viewer.

What these numbers rest on:

- **Windows encodes at a constant bit rate.** In `variable` mode Media
  Foundation keeps the rate it started with: asked to go from 6,000 to
  600 kbps, it stayed above 7,000. Constant mode follows the change, and on
  moving pages it looked the same (within 0.1 dB) or stayed above 48 dB.
- **A bit rate below the full one also limits frames**
  (`shared/liveVideoFrameBudget.ts`). The encoder alone does not get under about
  1,800 kbps at 60 fps. Before this, half the presses on the slow link had no
  picture within 2.5 s.
- **A watched app is captured at 30 fps, and at 60 while somebody drives it.**
  The app encodes each screencast frame as a JPEG itself. At 60 that is two
  thirds of a core inside the app.
- **`toDataURL`, not `toBlob`, in the encoder window.** A window that is never
  shown gets an idle moment once a second, and `toBlob` waits for one.

## Trade-Offs & Coordinated Follow-Ups (Protocol / Other-Owner Files)

1. **Kernel `SO_SNDBUF` & relay hop backlog on `appControl.streamFrame` (Resolved):** Implemented opt-in `appControl.streamAck` end-to-end across `shared/types/sync.ts`, `syncRemoteCommandService.ts`, `syncHostService.ts`, `brainProjectActionsSyncHandler.ts`, `sharedSyncListener.ts`, `appControlSyncStream.ts`, web `client.ts` + `adapter/appControl.ts`, and iOS `RemoteModels.swift` + `SyncService.swift` (zero edits to `AppControl*.swift`). Cuts live 1 Mbps loopback latency from `3.8-5.1 s` to **`333-677 ms` (-82% to -93%)**, cuts `appControl.input` RTT from `4.3 s` to **`167-391 ms` (-91% to -96%)**, and eliminates the `10-13 MiB` relay backlog (`78 / 39 KiB` peak, `-99.4%`).
2. Both `RemoteBrowserTabs.tsx` and `WorkToolsSheet.swift` now send the displayed capture time. On an unchanged reply the viewer keeps the image and updates the tab metadata.
3. **Browser `watchTabForRemote` `maxWidth` & `fps` lease downgrade (Resolved):** Per-owner subscription tracking in `builtInBrowserPreviewStream.ts` and rolling 6 s demand buckets in `builtInBrowserTabCapabilities.ts` now upgrade `maxWidth` immediately and downgrade both `maxWidth` and `fps` automatically. Note that `BUILT_IN_BROWSER_PREVIEW_MAX_WIDTH_LIMIT` remains `1_280` (so requests like `1_440` clamp to `1_280`).
4. **Fairness vs. single-lane p50 on slow 10 Hz grids:** Enforcing strict round-robin turn-taking and a `120 ms` target queue eliminated 31x lane starvation (`0.03 -> 1.00`) and cut peak socket queue by `58-75%`, at the cost of `+59-70 ms` median latency on synthetic 10 Hz 4-lane grids because every lane's waiting frame ages ~50 ms between 10 Hz captures while waiting its fair turn (on realistic 60 Hz CDP capture, frame age is ~8 ms).
5. **No dynamic JPEG quality/resolution scaling on App Control:** `APP_CONTROL_SCREENCAST_PARAMS` (`appControlLaneController.ts`) is fixed at `quality: 78`, `1600x1000` (78-160+ KiB/frame). On 3G (`400 kbps`), a single 78 KiB frame takes `1.6 s` on the wire regardless of host pacing; adaptive CDP screencast quality/maxWidth when all viewers are constrained is a separate upstream coordination item.

## Windows private desktop encoder

On December 16, 2026, a Windows MSVC harness drove the production Media
Foundation encoder with 1280×720 frames at nominal 30 fps. Each run supplied
180 frames at the default 2,211 kbps, 180 under a cap and 180 after removing
it. Frame rates below use the input timestamps. They measure encoder admission
on synthetic scrolling and noisy scenes, excluding network and display time.

| Cap (kbps) | Scene | Encoded size | Mean kbps under cap | Mean fps under cap | Last 3 s fps |
| ---: | --- | --- | ---: | ---: | ---: |
| 450 | Scrolling | 640×360 | 341 | 17.3 | 30.0 |
| 450 | Noisy | 640×360 | 452 | 6.7 | 12.0 |
| 800 | Scrolling | 640×360 | 674 | 20.8 | 24.3 |
| 800 | Noisy | 640×360 | 672 | 21.8 | 30.0 |
| 1,200 | Scrolling | 1280×720 | 967 | 17.0 | 30.0 |
| 1,200 | Noisy | 1280×720 | 1,217 | 11.2 | 9.3 |

The driver admits fewer frames when encoded bytes exceed the budget. Below
half the default bitrate it also halves each encoded dimension on desktops
at least 960×600. It returns to full size at two thirds or on reset. Input
coordinates and the recording retain the original dimensions. The trade-off
is softer text and lower frame rates while a link is constrained, particularly
on high-motion scenes. Forced keyframes can briefly exceed the target.

All six saved Annex B streams decoded with FFmpeg in error-stop mode. Frame
dimensions from ffprobe confirmed the expected size changes and restoration.
All six uncapped recovery phases admitted 30 fps.
