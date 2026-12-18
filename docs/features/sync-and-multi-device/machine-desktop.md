# Machine Desktop

A paired iPhone or iPad can open a desktop without a project or lane. The
host also accepts private desktop requests from paired browser controllers.
Only the paired iOS app can list or open physical displays and windows. Wire: `machineDesktop.*` sync commands. Types:
`apps/desktop/src/shared/types/machineDesktop.ts`. Host:
`apps/ade-cli/src/services/machineDesktop/`.

| Kind | What it shows | Backend |
|---|---|---|
| `private` | A new desktop that only this session uses | A machine-scoped copy of the lane-screen seat (`machineDesktopSeat.ts`) |
| `physical` | One real display, or one app window, of a Mac | Its own helper process (`machineDesktopPhysical.ts`) |

The two kinds share the caller check, the session list and the lease rules in
`machineDesktopHost.ts`. They share no process, stream or display. Lanes, agents
and lane-share guests reach neither.

## Using Machines on iPhone and iPad

Open **Machines** from the Hub or Settings, choose a computer and tap
**Open screen**. On a Mac with screen sharing enabled, this opens the main
screen or resumes an existing screen share. If sharing is off and the Mac
supports a temporary display, **Open screen** shows **Displays**. Choose
**Set up** for the Mac’s own screens or **Add display** for a separate monitor.
Inside the viewer, **Displays** also lets you switch screens or share a single **App window**.
Adding a display gives the Mac a temporary second monitor with its own windows.
It works like connecting a monitor, separate from Spaces in Mission Control.

On Windows, the viewer opens a separate desktop. If DAEX is running in
Remote Desktop, sign in directly at the PC, open DAEX there and refresh
on your phone.

When you take control for the first time, **Touch** is selected. Tap
**Trackpad** to move the pointer indirectly. Machines remembers your choice
separately from the controls in agent chats.

**Displays** returns to the screen list and leaves a temporary display running.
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

A person at the Mac turns it on:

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

macOS grants (Screen Recording, Accessibility) are separate. The host reads them
and reports what is missing. It never asks for them on behalf of a remote device.

### While it is shared

- A notice with **Stop sharing** is on every real display from before the first
  frame to the end. If it cannot show, nothing is shared. Stop also turns the
  permission off. During control the notice names the device holding the lease.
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
Mac. The helper checks each event against the one selected target
(`PhysicalScreenPolicy.swift`):

- A point is local to the target, and must be on it.
- For a window, a click must hit that window, its sheet or its app's menu. A
  click on a covered window brings it forward first. Keys go to its app only, and
  only while that window has the keyboard focus.
- For a display, keys go only while the focused window is on that display.
- The notice takes no remote input.

Anything else answers `MACHINE_DESKTOP_TARGET_COVERED`, and nothing is sent.

A shared window must fit on one display. Moving part of it offscreen or
across a display boundary ends the share so that touch coordinates always
match the visible area.

DAEX's own virtual displays, and the windows on them, are never a target.

### Platforms

macOS only. Windows and Linux answer `MACHINE_DESKTOP_PHYSICAL_UNSUPPORTED`. A
Mac helper from before this mode is refused at its first reply.

## Tests

- `machineDesktopHost.test.ts`: callers, private seats, leases.
- `machineDesktopFileSend.test.ts`: who can send a file, where it goes, interruption.
- `machineDesktopPhysical.test.ts`: permission, revoke, input limits, streams.
- `PhysicalScreenPolicyTests.swift`: the helper's own gates.

No test lists or captures a real screen. Check a real share by hand on a Mac.
