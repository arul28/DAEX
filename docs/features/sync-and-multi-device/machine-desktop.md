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
**Start**. When sharing is enabled this opens the main display of
the signed-in Mac or PC, or resumes its existing share. The viewer preserves
the desktop’s aspect ratio. Pinch to zoom. The monitor stays on.

With both DAEX and DAEX Beta installed, open the app you want to test and
use **Machines → + → Scan a pairing code**. Scanning with Camera can open
the other app. On Duo, Mac and Windows share the same controls below the
picture. **Trackpad** uses the full width. **Pad + Keys** splits that space.
The modifier keys and shortcuts match the computer.

On a Mac that allows control, the phone requests **Virtual Display** for
the main monitor by default. The Mac sizes the existing desktop for the
available picture area in points, excluding the trackpad. When the area is
narrower than 4:3, the desktop stays landscape at 16:10. On an upright phone
the desktop is centered while watching and the controls sit underneath when
you take control. In Duo laptop posture the desktop fills the upper panel to
the fold. Unfolding the inner display in portrait keeps that split and the
controls above the trackpad. Opening the software keyboard leaves
the desktop size alone. Other viewers see the same desktop, and the monitor
at the desk stays visible.
The last viewer leaving restores the monitor. Apps can keep their new
window positions.

After taking control, turn or fold the phone to adjust the desktop, or
choose **… → Share Screen** to restore the original monitor size while
watching. Choose **… → Virtual Display** to fit it again. The host advertises
`physical.liveFitSupported` for rotated dimensions. Only a controller with
an active subscription can send a live change. The subscription reply's
`displayMode` reports the actual mode. Older hosts may only size at startup.

The Mac verifies the temporary display and original monitor before capture.
WindowServer removes the temporary display if the helper exits. If fitting
is unavailable, DAEX shares the original screen and shows a notice. View-only
shares, individual windows and secondary monitors keep their original size.

To share a different Mac display or a single app window, use **Choose a
screen or window** in Machines. If only other displays are available, the
button says **Choose another screen**.

On Windows the phone defaults to **Share Screen**. **Choose another screen**
appears only when multiple monitors are connected. The phone shows the selected
monitor at its existing resolution and keeps that layout when you take
control, fold or rotate your phone. The monitor at your desk stays visible.
Pinch to zoom for a closer look. DAEX creates no extra monitor and requires
no additional display driver. If your primary monitor is already virtual
and unmirrored, you can explicitly request **Virtual Display** after taking
control. Windows must support the exact size.

Linux currently offers a separate desktop only.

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

When the computer owner allows system audio, sound starts with the first
picture on a supported Mac or Windows display. Older grants and grants made
through the CLI stay silent. To enable sound, open **Screen Sharing…** on
the computer, select **Include system audio** and choose the access level.
Reopen the viewer to refresh its audio controls after changing this setting.
Turning sound off on the computer stops it immediately.
**Mute audio** stops it for this viewer, including on reconnect.
Choose **Play audio** to turn it back on. The computer shows when system audio
is shared. Capture stops when the last listener mutes or disconnects. DAEX
leaves the microphone off. Single-app windows, private desktops and older hosts
without audio support omit the action.

**Stop** disconnects this viewer and returns to Machines. If you’re the last
viewer, the share ends. Other connected viewers can keep watching. The
computer stays on.

When you close a connected temporary display, choose **Keep running** to
return to your apps later or **End display** to stop it. Save your work before
ending a display, even if the list of windows looks empty. Closing a shared
Mac screen leaves the Mac's windows open.

## Temporary displays and desktops

macOS creates a virtual display. Linux starts a headless Xvfb session.
The iPhone screen viewer does not offer Windows private seats or their setup.
Other clients can request one configured Windows private seat at a time.
The Windows helper uses the same DAEX installation and unattended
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
choose a preset from the resolution menu and try again. On Linux the
phone asks before installing missing packages. If setup needs local input,
the user can copy the suggested command and run it at the computer.

Each input needs the current connection and controller lease. A private Mac
desktop supports live dragging. A shared Mac or Windows display with `liveDrag` also
accepts unmodified left-button drags while streaming. The helper lifts the
button on control loss, idle timeout, lock, display resize or stream end.
An app window or older helper applies the complete drag on release.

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
and iPads on the same account can view and control the computer and hear system audio. The first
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

With one controller, the phone draws the pointer locally in both touch and
trackpad modes on supported hosts. Releasing control or adding another viewer
restores the captured pointer. An ordered physical stream allows up to 12
moves, scrolls, clicks or drag samples in flight. A click carries its own
position and can follow a full queue immediately. In that case it blocks
later input until acknowledged. A drag release always follows the last move
and blocks the next gesture until the computer replies. Windows rechecks
the monitor and bounds for each input without retrieving names or DPI.

The Mac requests low-latency H.264 when it creates the encoder. If the Mac
cannot start that encoder, it uses the standard H.264 encoder. Both paths
compress one frame at a time and keep the newest waiting screen image.
A keyframe request stays pending if the encoder drops that frame.

The phone reads incoming commands while decoding desktop records in order.
With three records waiting, it resumes reading as soon as the oldest one
finishes. Closing the viewer discards late results from that connection.
If the computer locks, the host discards unsent pictures and suppresses
audio. A Mac using Virtual Display ends the session and restores the
original layout on lock. Start sharing again after unlocking. For an
ordinary share the host sends the screen dimensions and a fresh keyframe on unlock
before sending incremental changes. If a busy connection refuses the
dimensions, the host retries them before the next keyframe.

A physical stream starts at 30 FPS. With prompt delivery acknowledgements
it can step up to 60 FPS. Delayed acknowledgements or congestion lower the
rate. For diagnostics, check the host logs for `physical.video` (capture
queue and compression) and `mac_desktop.stream_delivery` (delivery receipts).
On Mac, `encodedFps` excludes idle replays. Compare it with `sentFps` and
`ackedFps` to locate stalls. The requested `targetFps` can be higher than all three.
A receipt confirms delivery to the app before decoding or presentation.
On Windows, `physical.video` separates capture, scaling, color conversion and
encoding. The `backend` field identifies the last capture method in the
reporting window. If desktop duplication (`dxgi`) returns no initial image
in three polls, the driver opens a Windows Graphics Capture session (`wgc`)
for the same monitor. It uses `gdi` during startup or if both methods fail.
When both dimensions are halved, supported GPUs can scale either the DXGI
or WGC image before copying it to system memory. For 4K to 1440p, x64
hosts use a vectorized bilinear filter. Cursor and input coordinates still
refer to the original monitor.

Windows checks for changes at the requested rate. On an unchanged desktop
it normally encodes one keepalive per second. A refresh request, cursor
change or pending encoder output can trigger an earlier frame. `idleSkips`
counts polls that needed no encoding. Subtract `reused` from `frames` to
count frames that needed fresh conversion. That count can include cursor
changes or identical pixels from the OS.

On iOS, `DesktopTiming` reports mean, median and p95 times for input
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

Private lane displays and the windows on them are never a sharing target.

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
- `physicalPolicy.cpp` in the Windows tests checks permissions and display selection.

These tests do not capture a real screen. Check physical sharing on both Mac
and Windows.
