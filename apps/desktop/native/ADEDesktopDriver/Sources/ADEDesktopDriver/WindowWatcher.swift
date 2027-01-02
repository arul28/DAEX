/// The pid watcher: new windows of a watched app get parked, escaped windows get
/// dragged back, and a window that keeps leaving is released rather than fought.
/// Only watched pids and held windows are read: nothing here lists the other
/// apps on the Mac.
///
/// An `AXObserver` per watched pid is the fast path; the 1-second poll is the
/// belt to its braces, because an observer misses windows created before it was
/// installed and never fires at all for apps that make windows in a helper
/// process. Lifted out of `WindowControl.swift` unchanged.

import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import ADEDesktopDriverCore

extension WindowControl {
    /// Watches a pid for new windows. `launched` is whether the lane started
    /// this instance: every window of a launched app is the lane's, while
    /// only the windows a claimed (user) app opens later are parked, also when
    /// another lane watched it before: the user's other windows all went to the
    /// second lane that claimed one.
    func startWatching(pid: pid_t, laneId: String, launched: Bool) {
        let watcher = newWindows.laneId(forPid: pid), alreadyWatching = watcher != nil
        let existing = watcher == laneId || launched ? [] : listWindows(pid: pid).map(\.id)
        guard newWindows.watch(pid: pid, laneId: laneId, launched: launched, existing: existing) else {
            // Another lane launched this app and keeps watching it.
            log("pid \(pid) stays watched by lane \(newWindows.laneId(forPid: pid) ?? "?"), which launched it; lane \(laneId) does not take the watch over")
            return
        }
        if !alreadyWatching {
            installObserver(pid: pid)
            if !launched { requestPageContents(pid: pid) }
        }
        ensurePollTimer()
    }

    func stopWatching(pid: pid_t) {
        newWindows.unwatch(pid: pid)
        endPageRequest(pid: pid)
        lock.lock()
        defer { lock.unlock() }
        offLaneWindows = offLaneWindows.filter { $0.value.pid != pid }
        if let observer = observers.removeValue(forKey: pid) {
            CFRunLoopRemoveSource(
                CFRunLoopGetMain(),
                AXObserverGetRunLoopSource(observer),
                .defaultMode
            )
        }
    }

    /// Ends a lane's watch of an app that it holds no window of any more. A watch
    /// names one lane only: another lane that still holds a window of the app gets it.
    func stopWatching(pid: pid_t, forLane laneId: String) {
        lock.lock()
        offLaneWindows = offLaneWindows.filter { $0.value.pid != pid || $0.value.laneId != laneId }
        lock.unlock()
        guard newWindows.laneId(forPid: pid) == laneId else { return }
        // An app that the lane launched ends with the lane.
        guard !newWindows.isLaunched(pid: pid), let next = lastHolder(ofApp: pid, besides: laneId) else {
            return stopWatching(pid: pid)
        }
        startWatching(pid: pid, laneId: next, launched: false)
    }

    private func installObserver(pid: pid_t) {
        var observer: AXObserver?
        let callback: AXObserverCallback = { _, _, _, refcon in
            guard let refcon else { return }
            let control = Unmanaged<WindowControl>.fromOpaque(refcon).takeUnretainedValue()
            // The notification fires before the window has its final frame, so
            // the sweep runs a beat later rather than inline.
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) {
                control.sweep()
            }
        }
        guard AXObserverCreate(pid, callback, &observer) == .success, let observer else {
            log("no AX observer for pid \(pid); falling back to polling")
            return
        }
        let application = AXUIElementCreateApplication(pid)
        let refcon = Unmanaged.passUnretained(self).toOpaque()
        AXObserverAddNotification(observer, application, kAXWindowCreatedNotification as CFString, refcon)
        AXObserverAddNotification(observer, application, kAXUIElementDestroyedNotification as CFString, refcon)
        AXObserverAddNotification(observer, application, kAXWindowMovedNotification as CFString, refcon)
        CFRunLoopAddSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(observer), .defaultMode)
        lock.lock()
        observers[pid] = observer
        lock.unlock()
    }

    /// The 1 s belt to the observer's braces.
    ///
    /// An `AXObserver` misses windows created before the observer was installed,
    /// and apps that create windows in a helper process never fire it at all.
    private func ensurePollTimer() {
        guard pollTimer == nil else { return }
        let timer = Timer(timeInterval: 1.0, repeats: true) { [weak self] _ in
            self?.sweep()
        }
        RunLoop.main.add(timer, forMode: .common)
        pollTimer = timer
    }

    /// Adopt new windows of watched pids, and drag escaped windows back.
    func sweep() {
        // A park pumps the run loop while it waits for a window to be ready,
        // and the poll timer and the observer callbacks fire inside that
        // pump. A nested sweep would try the same window again inside the
        // first attempt, so it is skipped; the next tick does its work.
        guard !isSweeping else { return }
        isSweeping = true
        defer { isSweeping = false }
        returnHiddenWindows()
        let watched = newWindows.watchedPids
        var touchedLanes = Set<String>()

        for (pid, laneId) in watched {
            guard NSRunningApplication(processIdentifier: pid) != nil else {
                stopWatching(pid: pid)
                launchedApps.forget(pid: pid)
                touchedLanes.insert(laneId)
                continue
            }
            let current = listWindows(pid: pid)
            pruneOffLane(pid: pid, current: current)
            let unowned = Set(current.filter { $0.laneId == nil }.map(\.id))
            let candidates = newWindows.candidates(
                pid: pid,
                current: current.map(\.id),
                unowned: unowned,
                minimized: Set(current.filter(\.minimized).map(\.id))
            )
            for windowId in candidates {
                // Re-checked before every candidate, because every park pumps
                // the run loop: a `display.destroy`, a Release that handed the
                // app to the user, or another lane's watch can all have run
                // inside the previous one.
                guard placement(forLane: laneId) != nil,
                      !stopGate.isStopping(laneId),
                      newWindows.laneId(forPid: pid) == laneId
                else { break }
                // A window some lane took inside the previous park's wait is
                // no longer a new window.
                guard ownership.owner(ofWindow: Int(windowId)) == nil else { continue }
                // A sheet is part of its window: it moves with it and is never
                // parked alone. Its window is a candidate of its own.
                if current.first(where: { $0.id == windowId })?.sheetOf != nil {
                    newWindows.noteParked(pid: pid, windowId: windowId)
                    continue
                }
                let origin = newWindows.originForNewWindow(pid: pid)
                do {
                    _ = try park(laneId: laneId, windowId: windowId, origin: origin)
                    touchedLanes.insert(laneId)
                } catch {
                    let code = (error as? DriverError)?.code
                    if ParkRecheck.isLaneGone(code: code) {
                        // The lane is going or gone: not news about the window.
                        break
                    }
                    if code == DriverErrorCode.windowNotReady {
                        // Not a failure, a "not yet" — but not forever. A
                        // restored window that never publishes an element
                        // cost a 1.5-second readiness wait on every sweep.
                        let decision = newWindows.noteNotReady(pid: pid, windowId: windowId)
                        emit(
                            DriverEvent(
                                event: "window-not-parked",
                                fields: [
                                    "laneId": .string(laneId),
                                    "windowId": .int(Int(windowId)),
                                    "reason": .string("not_ready"),
                                ]
                            )
                        )
                        switch decision {
                        case .retry(let isFirst):
                            if isFirst {
                                log("window \(windowId) of pid \(pid) is not ready yet; retrying up to \(newWindows.maxNotReadyAttempts) times")
                            }
                        case .retryLater(let isFirst):
                            if isFirst {
                                log("window \(windowId) of pid \(pid) is still not ready; the lane launched it, so it keeps retrying on a slower schedule")
                                noteOffLane(laneId: laneId, windowId: windowId, in: current, reason: "it does not answer accessibility yet; DAEX keeps trying")
                            }
                        case .giveUp:
                            log("window \(windowId) of pid \(pid) never became ready; leaving it where it is")
                            // An attached sheet lands here too: it is part of
                            // its parent window, not a window ADE can move.
                            noteOffLane(laneId: laneId, windowId: windowId, in: current, reason: "it never answered accessibility, or it is a sheet attached to a window there")
                        }
                    } else {
                        newWindows.noteFailed(pid: pid, windowId: windowId)
                        // A window that ended between the listing and the park
                        // is not news.
                        guard code != DriverErrorCode.windowNotFound else { continue }
                        emit(
                            DriverEvent(
                                event: "window-not-parked",
                                fields: [
                                    "laneId": .string(laneId),
                                    "windowId": .int(Int(windowId)),
                                    "reason": .string(code ?? "error"),
                                    "message": .string((error as? DriverError)?.message ?? "\(error)"),
                                ]
                            )
                        )
                        log("could not park new window \(windowId) of pid \(pid): \(error)")
                        noteOffLane(laneId: laneId, windowId: windowId, in: current, reason: (error as? DriverError)?.message ?? "\(error)")
                    }
                }
            }
        }

        // Repark moves are skipped, not merely postponed by luck, while a real
        // gesture is in flight: `setFrame` on a window the user's pointer is
        // dragging fights the drag, and the escape counter would charge the
        // window for a displacement the driver itself is causing. The gesture
        // is bounded, so the next sweep a second later does the work.
        guard !isGestureInFlight() else {
            for laneId in touchedLanes {
                emitWindowsChanged(laneId: laneId)
            }
            return
        }

        // One listing for every held window, scoped to their ids: a lookup
        // per window was an unscoped listing per window, and each one read
        // every app on the Mac with an off-screen window through
        // Accessibility.
        let held = ownership.all
        let live = Dictionary(
            listWindows(windowIds: Set(held.map { CGWindowID($0.windowId) })).map { ($0.id, $0) },
            uniquingKeysWith: { first, _ in first }
        )
        for record in held {
            let windowId = CGWindowID(record.windowId)
            // A release earlier in this loop can hand over a whole app, so
            // its other windows are no longer the lane's to drag back.
            guard ownership.owner(ofWindow: record.windowId) == record.laneId else { continue }
            guard let placement = placement(forLane: record.laneId) else { continue }
            guard let window = live[windowId] else {
                // The window ended, or left the screen; so did its ownership.
                let forgotten = forgetEnded(windowId: windowId, laneId: record.laneId)
                if let hidden = hiddenWindow(windowId) {
                    lock.lock()
                    hiddenWindows[windowId] = HiddenWindowHold(
                        laneId: record.laneId,
                        pid: hidden.pid,
                        originalFrame: forgotten.originalFrame,
                        origin: forgotten.origin
                    )
                    lock.unlock()
                }
                touchedLanes.insert(record.laneId)
                continue
            }
            // A minimized window is on no screen, and a move cannot bring it
            // back. Counting it as an escape "released" windows the user
            // had only minimized.
            guard !window.minimized, Geometry.isFullyOutside(window.frame, of: placement.frame) else {
                lock.lock()
                reparkAttempts[windowId] = 0
                lock.unlock()
                continue
            }
            lock.lock()
            let attempts = (reparkAttempts[windowId] ?? 0) + 1
            reparkAttempts[windowId] = attempts
            lock.unlock()
            if attempts > Self.maxReparkAttempts {
                log("window \(windowId) keeps leaving lane \(record.laneId); releasing it")
                emit(
                    DriverEvent(
                        event: "window-escaped",
                        fields: [
                            "laneId": .string(record.laneId),
                            "windowId": .int(record.windowId),
                            "attempts": .int(attempts - 1),
                        ]
                    )
                )
                // The same release as the Release button: an app the lane
                // launched is handed over whole and never parked again.
                _ = release(windowId: windowId)
                touchedLanes.insert(record.laneId)
                continue
            }
            if let element = axWindow(for: window) {
                let target = Geometry.cascadeFrame(index: 0, size: window.frame.size, display: placement)
                _ = Self.setFrame(element, target)
                touchedLanes.insert(record.laneId)
            }
        }

        for laneId in touchedLanes {
            emitWindowsChanged(laneId: laneId)
        }
    }

    /// Gives a hidden window that is on the screen again back to its lane. Only that window:
    /// a watch of the app would take the next windows of the user too. It comes before the
    /// new windows, because to another lane that watches the app it is one.
    private func returnHiddenWindows() {
        lock.lock()
        let hidden = hiddenWindows
        lock.unlock()
        guard !hidden.isEmpty else { return }
        var isOnScreen: [CGWindowID: Bool] = [:]
        for entry in windowInfo([.optionAll, .excludeDesktopElements]) {
            guard let windowId = entry[kCGWindowNumber as String] as? UInt32, hidden[windowId] != nil else { continue }
            isOnScreen[windowId] = entry[kCGWindowIsOnscreen as String] as? Bool == true
        }
        // The app is not asked about a window that is still hidden.
        for (windowId, hold) in hidden where isOnScreen[windowId] != false {
            let window = window(withId: windowId)
            if window == nil, isOnScreen[windowId] == true { continue }
            lock.lock()
            // A release or a stop inside the wait of the previous park gives it to the user.
            let isExpected = hiddenWindows.removeValue(forKey: windowId) != nil
            lock.unlock()
            // A park of a sheet takes the window that it hangs from, which can be the user's.
            guard isExpected, let window, window.laneId == nil, window.sheetOf == nil else { continue }
            do {
                _ = try park(
                    laneId: hold.laneId,
                    windowId: windowId,
                    origin: hold.origin ?? newWindows.originForNewWindow(pid: hold.pid),
                    originalFrame: hold.originalFrame
                )
            } catch {
                log("window \(windowId) of pid \(hold.pid) did not come back to lane \(hold.laneId): \(error)")
            }
        }
    }

    /// Records a new window the sweep could not move, when it really sits off
    /// every lane display. A window parked somewhere ADE draws is not news.
    private func noteOffLane(laneId: String, windowId: CGWindowID, in current: [DesktopWindow], reason: String) {
        guard let window = current.first(where: { $0.id == windowId }),
              !window.minimized,
              !isOnLaneDisplay(window.frame)
        else { return }
        lock.lock()
        let isNew = offLaneWindows[windowId] == nil
        offLaneWindows[windowId] = OffLaneWindow(
            laneId: laneId,
            pid: window.pid,
            appName: window.appName,
            title: window.title,
            reason: reason
        )
        lock.unlock()
        if isNew {
            log("window \(windowId) of \(window.appName) stays on the user's display: \(reason)")
            emitWindowsChanged(laneId: laneId)
        }
    }

    /// Drops the off-lane notes of one app that are no longer true: the
    /// window ended, a lane took it, or it reached a lane display.
    private func pruneOffLane(pid: pid_t, current: [DesktopWindow]) {
        lock.lock()
        defer { lock.unlock() }
        guard offLaneWindows.values.contains(where: { $0.pid == pid }) else { return }
        let live = Dictionary(current.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        for (windowId, note) in offLaneWindows where note.pid == pid {
            let window = live[windowId]
            let stillOffLane = window.map { $0.laneId == nil && !$0.minimized && !isOnLaneDisplay($0.frame) } ?? false
            if !stillOffLane {
                offLaneWindows.removeValue(forKey: windowId)
            }
        }
    }

    /// The `observe` warnings for one lane: its apps' windows that sit on the
    /// user's display because the watcher could not move them.
    func offLaneWarnings(laneId: String) -> [String] {
        lock.lock()
        defer { lock.unlock() }
        return offLaneWindows
            .filter { $0.value.laneId == laneId }
            .sorted { $0.key < $1.key }
            .map { $0.value.warning(windowId: $0.key) }
    }

    func dispose() {
        pollTimer?.invalidate()
        pollTimer = nil
        for pid in newWindows.watchedPids.keys {
            stopWatching(pid: pid)
        }
    }
}
