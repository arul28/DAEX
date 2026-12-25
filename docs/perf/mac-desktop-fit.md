# Fitting an existing Mac desktop to a folded phone

## December 18, 2026 experiment

## Integrated driver and host check

Machines can now request a temporary fit of the existing primary display.
A disposable NoMac session started with a 1440 × 900 main display and a
pre-existing AppKit text field. The release driver received a request for
1688 × 1200. An independently decoded H.264 keyframe showed the existing
window, the sharing notice and the text entered through the driver's input
lease. The target ID stayed the same. The display returned to 1440 × 900 on
stream stop, forced process termination and permission removal. With a
view-only test grant it stayed at 1440 × 900.

A second check exercised the sync command handler, host, native driver and
two in-process stream subscribers on the same Mac. Time from subscription
to the first keyframe at the host was 908 ms and 715 ms on two starts.
The existing window received each click and text entry. Removing the first
viewer left the desktop fitted. Removing the last restored it on both runs.
These measurements exclude networking and phone decoding. The test used an
isolated permission fixture and simulated paired callers. It did not exercise
sign-in, device pairing or an iPhone client.

## What we compared

The [local probe](../../scripts/mac-desktop-fit-probe.swift) uses two disposable
displays and an AppKit window. On macOS 27 the 5120 × 1440 fixture resized
to 1600 × 1200. A resizable window fit. A fixed 4500-point window overflowed.
Turning the ultrawide into a copy of a 1688 × 1200 display moved the window
outside that display. Neither fixture was the primary monitor. This probe
checks window geometry and recovery only.

For the primary-display experiment, a disposable NoMac running macOS 26.6.2
started at 1440 × 900. The test opened a window near the right edge before
changing the display. A second run added a 1280 × 720 monitor on the left.
A standalone test program used the driver's RealInput, PhysicalScreenCapture,
PhysicalRecordPipe and H264Encoder. We decoded the Annex B video outside the
VM. The test did not run the paired phone, sharing authorization flow or sync
transport.

| Configuration | Observed result |
| --- | --- |
| Supported 1344 × 1008 mode | Window remained within the display. Click, text and normal restoration worked. |
| 1024 × 768 mode, helper killed | The smaller mode persisted on two attempts. A surviving process explicitly restored the original mode and the window returned. |
| 1688 × 1200 mirror, one monitor | The pre-existing window was on the new primary. After both normal exit and forced termination the original display and window returned. |
| Mirror with another monitor attached | The other monitor became primary. Following the new primary would select the wrong screen. |
| Same mirror with its origin set to (0, 0) in the same transaction | The mirror source became primary. Click and typing worked. Spotlight's welcome panel appeared in the decoded video. The original two display rectangles and window frame returned after normal exit and forced termination. |

The two-monitor timing run changed a color marker after each expected character
arrived. Each sample starts immediately before posting that character and ends
at the first encoded frame containing the corresponding color change. Times in
milliseconds exclude transport, phone decoding and presentation.

| Source | Six samples (ms) | Median (ms) |
| --- | --- | --- |
| Resize, 1344 × 1008 | 28.3, 24.7, 39.2, 43.0, 28.2, 24.5 | 28.3 |
| Primary mirror, 1688 × 1200 | 26.4, 38.7, 46.7, 57.6, 32.0, 70.5 | 42.7 |

These different pixel counts and short samples do not establish a general
speed ranking.

## Remaining hardware validation

- Bind the original display and the temporary source by identity. Verify the
  actual mirror relationship before starting capture and after topology
  changes. Never choose an unrelated display just because it became primary.
  Keep private lane displays excluded. The experiment used its own test
  display identity.
- Keep an independent restoration path. Check that the current configuration
  is still the one the session applied before reverting it. A user may have
  changed displays during the session.
- Verify physical monitor behavior, window placement across Spaces, app launches,
  loss of the network, input alignment, and readability at the phone's actual
  point scale. A VM matching a pixel size does not establish those results.

## Phone trackpad input cadence

The phone draws a local pointer immediately. The Mac cursor in the video
can lag behind it. Previously each pointer position waited for the previous
host reply. With an 80 ms round trip the phone could submit roughly twelve
positions a second, even with a steady 60 Hz gesture.

The iOS desktop sender allows twelve outstanding moves for a shared
physical screen and six for a lane desktop. Each move carries an absolute
point. Only the most recent unsent hover in a run of moves matters. When a
physical host supports ordered input, an absolute click can replace a
pending hover and the next move can follow it on the wire. A button release
still waits for a reply before the next gesture. A host without ordered
input processes clicks after the earlier moves have completed.

The [input probe](../../scripts/desktop-input-probe.swift) drives the actual
queue at 60 Hz for three seconds per run. It simulates reply latency and
checks that the next gesture never overtakes a click. The December 18
measurements compare the original serial and six-slot senders.

| Simulated round trip | Serial moves/s | Six outstanding moves/s | Median gap with six slots |
| --- | ---: | ---: | ---: |
| 5 ms | 60.0 | 60.0 | 16.6 ms |
| 40 ms | 23.7 | 60.0 | 16.7 ms |
| 80 ms | 12.3 | 60.0 | 16.7 ms |
| 150 ms | 7.0 | 39.0 | 23.7 ms |

On December 24, with a simulated 150 ms round trip and ordered clicks,
six slots submitted 38.3 moves per second and twelve submitted 59.7.
The twelve-slot run sent 179 of 180 moves. The click carried the last
position, replacing the final unsent hover. At 80 ms, both ordered runs
submitted 59.7 moves per second. The next gesture followed the click in
every run.

Run from the repository root with a writable build directory.

```sh
swiftc -O -parse-as-library apps/ios/ADE/Views/Work/LiveInputQueue.swift \
  scripts/desktop-input-probe.swift -o "$BUILD_DIR/desktop-input-probe"
"$BUILD_DIR/desktop-input-probe"
```

These rates measure input submission only. The network, host, video codec
and phone renderer all contribute to the delay a person sees. Measure that
separately with a live device and the same route for both builds.

A second check used a local WebSocket with the same 80 ms artificial reply
delay and a Swift URLSession client. The receiver observed 38 of 180 moves
with serial delivery and all 180 with six slots. The median time between
arrivals fell from 82.3 ms to 17.0 ms. Both runs preserved the order of the
click between the two gestures. This used a loopback echo server without
DAEX routing or video traffic.
