# Machine Desktop

A paired iPhone or iPad can open a desktop without a project or lane. The
host also accepts private desktop requests from paired browser controllers.
Only the paired iOS app can list or open physical displays and windows. Wire: `machineDesktop.*` sync commands. Types:
`apps/desktop/src/shared/types/machineDesktop.ts`. Host:
`apps/ade-cli/src/services/machineDesktop/`.

| Kind | What it shows | Backend |
|---|---|---|
| `private` | A new desktop that only this session uses | A machine-scoped copy of the lane-screen seat (`machineDesktopSeat.ts`) |
| `physical` | A Mac or Windows display, or one Mac app window | Its own helper process (`machineDesktopPhysical.ts`) |

The two kinds share the caller check, the session list and the lease rules in
`machineDesktopHost.ts`. They share no process, stream or display. Lanes, agents
and lane-share guests reach neither.

## Using Machines on iPhone and iPad

Open **Machines** from the Hub or Settings, choose a computer and tap
**Open screen**. When sharing is enabled this opens the main display of
the signed-in Mac or PC, or resumes its existing share. **… → Switch screen** switches
monitors and, on Mac, can show an individual app window. The viewer preserves
the desktop’s aspect ratio. Pinch to zoom. The monitor stays on.

When the computer allows control and offers `physical.fitSupported`, the phone
requests a temporary fit for the primary display. This can resize the desktop
on the computer even while the phone is watching. In laptop posture, the
requested size matches the upper panel. The first viewer starts the fit.
Other viewers share that size. The last viewer leaving triggers restoration.
Apps can keep their new window positions. A view-only permission, a single
window, or a secondary or already mirrored display keeps its original size.

- On Mac, a temporary mirror source gives the existing desktop the requested
  size. The driver verifies the mirror and original display identities before
  capturing. WindowServer removes the source if the helper exits.
- On Windows, the driver looks for an advertised mode that improves the fit.
  It tests the mode and starts a separate recovery process before switching.
  If no safe mode is available the display stays at its current size. Recovery
  checks the monitor identity and mode to avoid undoing a manual change.
  A locked PC may need to be unlocked for restoration.

If a Mac permission is missing, tap **Open Settings on Mac** on your phone
and approve the requested permission on the Mac. The phone checks again
for up to 90 seconds while the page is visible. If sharing was turned off,
use **Connections → Phone → Screen Sharing…** on the computer to enable it.
A locked computer needs to be unlocked first. On Windows, open DAEX in the
session on the PC itself. A disconnected or Remote Desktop session cannot
share the physical display.

On a folded iPhone Duo in laptop posture, the desktop stays above the fold.
The lower panel switches between **Trackpad**, **Keyboard**, **Pad + Keys** and
**Touch**. In a Work thread, take control of the lane screen to use the same
controls on a native stream, including Mac and Linux cloud lanes. The cloud
Mac’s account viewer remains a fallback when lane streaming is unavailable.

On a shared Mac display, choose **… → Play Mac audio** to hear system sound
on this phone. **Mute Mac audio** stops it for this viewer. Sound starts off
for each new connection. The Mac shows when system audio is shared, and
capture stops when the last listener mutes or disconnects. This does not
capture the microphone. Single-app windows, private desktops and older hosts
without audio support omit the action.

**×** disconnects this viewer and returns to Machines. Other viewers can
keep watching. To end the physical share on every device, choose
**… → Stop sharing for everyone** and confirm. The computer stays on.

**Switch screen** leaves the current display running. Use **Back** to return
to it while it’s available.
When you close a connected temporary display, choose **Keep running** to
return to your apps later or **End display** to stop it. Save your work before
ending a display, even if the list of windows looks empty. Closing a shared
Mac screen leaves the Mac's windows open.

## Temporary displays and desktops

macOS creates a virtual display. Linux starts a headless Xvfb session.
Windows requires a configured private desktop seat and can use only one at
a time. The Windows helper uses the same DAEX installation and unattended
sign-in configuration as lane screens. The machine desktop keeps its own
session files. A busy seat never falls back to the owner's desktop.

The iPhone offers **Fit** by default when the host advertises
`capabilities.private.fitSupported`. The viewer measures the space for the
picture beside the controls. It sends `resolution: "fit"` and a `fit` object
with even integer dimensions, 960–1920 wide and 600–1440 high. These are
virtual display points on macOS and pixels on Windows and Linux. The viewer
uses the returned display dimensions for input. Turning or folding the phone
changes the viewer layout and keeps the session and its apps at their original size.

Older hosts use 1080p or 1440p. If Fit becomes unavailable at launch,
choose a preset from the resolution menu and try again. Windows offers Fit only after
the user sets up unattended private desktop access at the PC. On Linux the
phone asks before installing missing packages. If setup needs local input,
the user can copy the suggested command and run it at the computer.

Each input needs the current connection and controller lease. A private Mac
desktop accepts separate mouse-down and mouse-up events for a live drag.
Other machine desktops use a complete drag gesture on release. Losing the
lease releases a held button.

### Send text or a file

**Send text** in the trackpad shortcut row opens an editor. Paste or enter up
to 4,000 UTF-8 bytes, check the focused field on the computer, then tap **Send**.
On Windows, longer text can take several seconds to type.

To send a file, take control, open **Desktop actions**, tap **Send a file**,
choose the file in Files and confirm the computer and filename. The confirmation
shows the size when Files provides it. If the last reply goes missing, check the
computer's inbox before trying again.


The owner's paired iPhone or iPad app can send one file at a time, up to 8 MiB,
to a private desktop it controls. `capabilities.private.sendFile` advertises it.
Browsers, lane-share guests and physical sessions are refused.

- The file goes to `DAEX Inbox` in the home folder of the user who runs the
  brain. The phone sends a name, never a path. The last reply has the full path.
- The folder is not in Downloads: macOS holds `open()` there until a person at
  the Mac answers a privacy prompt.
- The phone sends 64 KiB chunks in order (`fileBegin`, `fileChunk`,
  `fileCancel`), one at a time, so input and video keep moving. The host checks
  the lease on each chunk and again just before the file appears.
- The bytes stay in memory until the last chunk. A closed socket, lost control or
  a stopped desktop drops them and leaves nothing on disk.
- A save never replaces a file and never follows a link. A taken name gets
  ` (1)`. DAEX never opens the file.
- The file gets the system's downloaded mark (macOS quarantine, Windows
  `Zone.Identifier`) before it appears. If the mark fails, nothing is saved.
  Linux has no such mark.

## The computer's own screen

### Permission

On Mac and Windows the desktop sign-in screen explains how paired iPhones
and iPads on the same account can view and control the computer. The first
interactive sign-in with that disclosure enables access for that account
if the computer has no previous sharing decision. Existing sessions and
token refreshes do not enable sharing. Signing out ends account-bound access.
A phone paired by PIN alone cannot use an account-bound grant.

If you were already signed in when you updated, check **Connections → Phone** on
the computer. It shows the current access even without an open project. You
can change it without signing out. Use **Screen Sharing…** there, the **DAEX**
menu on Mac, or **Ctrl + Shift + F12** in DAEX on Windows. Choose **View Only**,
**View and Control** or **Turn Off**. Later sign-ins respect a previous
restriction, expiry or stop. When signed out, a manual local grant applies
to locally paired devices.

The Mac also supports these commands. Status and off work on Windows too.

```bash
daex machines share-screen on                # view only, until turned off
daex machines share-screen on --control      # view and control
daex machines share-screen on --for 8h       # ends by itself
daex machines share-screen                   # status
daex machines share-screen off               # off, and ends a live session
```

- `on` shows the system's Touch ID or password sheet (`ade-desktop-driver
  --physical-consent`). It refuses in an agent's chat and with `--machine`.
- The permission is `<ADE home>/machine-desktop/physical-screen.json`, owner
  only. A record that is incomplete, damaged or expired counts as off.
- No sync command, RPC action or agent API writes it.
- It does not defend against other software that already runs as the same user.
  Such software can write the file.

Screen Recording lets the Mac share a picture. Accessibility lets it accept
input. Viewing still works without Accessibility. Status checks never prompt.
An authorized paired phone can request a missing permission on an unlocked
Mac using **Open Settings on Mac**. Only the person at the Mac can approve it.
A view-only grant cannot request Accessibility. Agents can read lane capability
summaries with `daex machines list --capabilities`. The summaries do not
include screen contents or the personal sharing decision of a remote machine.

### Responsiveness

With one trackpad controller, the phone draws the pointer locally and the
computer leaves it out of the video. Switching to touch or watch mode or
adding a second viewer restores the captured pointer. On hosts that process
input in order, an absolute click can follow submitted moves immediately.
Held presses, drags, keys and scrolling still wait for preceding actions.

A physical stream starts at 30 FPS. With prompt delivery acknowledgements
it can step up to 60 FPS. Delayed acknowledgements or congestion lower the
rate. For diagnostics, check the host logs for `physical.video` (capture
queue and compression) and `mac_desktop.stream_delivery` (delivery receipts).
On Windows, `physical.video` separates capture, scaling, color conversion and
encoding. On iOS, `DesktopTiming` reports mean, median and p95 times for input
queueing, round trip, host processing and frame preparation. Host time is part
of the round trip. Delivery receipts precede decoding.

For physical streams with timing support, `input to next feed` measures from
queueing input to submitting the first video frame sent after the host
finished that input. The host wait uses the computer's clock and the total
uses the phone's clock. The remainder includes queueing and transport.
That frame can contain older pixels, and the display may present it later.
Use this metric to investigate stalls. It cannot prove when a tap became visible.

### Comparing host connections

The synthetic probe in `scripts/desktop-frame-probe` uses the Mac driver's
H.264 encoder and a moving 1280 × 720 pattern. It never reads the screen or
posts an input event. Build on a Mac and run the client with Python and PyAV
(`av`) installed. Set `PROBE` to a temporary output path.

```bash
swiftc -O apps/desktop/native/ADEDesktopDriver/Sources/ADEDesktopDriver/H264Encoder.swift \
  scripts/desktop-frame-probe/main.swift -o "$PROBE"
python3 scripts/desktop-frame-probe/measure.py "$PROBE"
```

For a remote comparison, build for that Mac's OS and architecture, then run
`python3 scripts/desktop-frame-probe/measure.py ssh -T HOST REMOTE_PROBE_PATH`
with the binary on the host. Compare idle round trips, encode time and request
through software decode on the same client. The probe sends 240 requests at
60 Hz and excludes the first 20 frames. Results include the SSH route and
pattern generation. They exclude capture, the DAEX relay and phone rendering.

### While it is shared

- On the computer, open DAEX in the Mac menu bar or Windows notification area
  to see which device is connected. **Stop sharing** ends the stream and turns
  off sharing. DAEX requires the local stop control before sending frames.
- The host reads the permission at each call and once a second. The helper reads
  it before each input and twice a second, and exits when it is gone. A second
  timer ends the helper when its main thread is stuck.
- The helper captures only while someone watches. Frames leave on an inherited
  pipe, not on a loopback port that another program could read.
- The session ends when the display is unplugged, the window closes, nobody
  watches for 2 minutes, or the brain stops. Viewers can distinguish a revoked
  permission (`revoked`), a closed target (`target_lost`) and a normal stop
  (`stopped`).

### Input

Input needs the permission for control, the caller's own lease, and an unlocked
computer. The helper checks each event against the selected target
(`PhysicalScreenPolicy.swift` on macOS and `physicalPolicy.cpp` on Windows).

- A point is local to the target, and must be on it.
- For a window, a click must hit that window, its sheet or its app's menu. A
  click on a covered window brings it forward first. Keys go to its app only, and
  only while that window has the keyboard focus.
- For a display, keys go only while the focused window is on that display.
- The helper protects its own Stop sharing control from remote input.

Anything else answers `MACHINE_DESKTOP_TARGET_COVERED`, and nothing is sent.

A shared window must fit on one display. Moving part of it offscreen or
across a display boundary ends the share so that touch coordinates always
match the visible area.

DAEX's own virtual displays, and the windows on them, are never a target.

### Platforms

Windows shares a display through the desktop helper’s physical mode without
starting a separate Remote Desktop session. Linux supports lane and private
screens only. Older helpers must support the physical protocol before a
screen can be shared.

## Tests

- `machineDesktopHost.test.ts`: callers, private seats, leases.
- `machineDesktopFileSend.test.ts`: who can send a file, where it goes, interruption.
- `machineDesktopPhysical.test.ts`: permission, revoke, input limits, streams.
- `PhysicalScreenPolicyTests.swift`: the helper's own gates.

No test lists or captures a real screen. Check a real share by hand on a Mac.
