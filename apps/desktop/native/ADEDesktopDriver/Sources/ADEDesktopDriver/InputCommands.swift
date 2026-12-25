/// The `input` op: the accessibility commands, the background (process-
/// targeted pointer) commands, the real-event commands, the wait, and the
/// element and point resolvers they share.
///
/// Split out of `main.swift` so the dispatcher there reads as a table of ops
/// rather than as a table of ops with one of them inlined at four hundred
/// lines.

import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import ADEDesktopDriverCore

extension DriverRuntime {

    func input(_ request: DriverRequest) throws -> [String: JSONValue] {
        let laneId = try request.requireString("laneId")
        let command = try request.requireString("command")
        let mode = request.string("mode") ?? "accessibility"
        let payload = request.object("payload") ?? [:]
        touch(laneId)

        // `wait` is not an action, so it is not routed by mode: a real-input
        // lease buys the right to post events, not a different way to look.
        if command == "wait" {
            return try waitFor(laneId: laneId, payload: payload)
        }
        if mode == "real" {
            return try realCommand(laneId: laneId, command: command, payload: payload, request: request)
        }
        if mode == "background" {
            return try backgroundCommand(laneId: laneId, command: command, payload: payload)
        }
        return try accessibilityCommand(laneId: laneId, command: command, payload: payload)
    }

    /// How many elements a wait poll walks. Smaller than the `observe` default
    /// because a wait runs this walk several times a second.
    private static let waitObservationLimit = 200

    /// Polls the lane until the condition holds or the timeout lapses.
    ///
    /// It answers `ok` itself rather than leaving the service to infer success
    /// from an index: a `gone` or `windowTitle` wait succeeds with no element,
    /// so "matched something" and "the wait was satisfied" are two facts.
    private func waitFor(laneId: String, payload: [String: JSONValue]) throws -> [String: JSONValue] {
        guard let condition = WaitCondition(
            text: payload["text"]?.stringValue,
            gone: payload["gone"]?.stringValue,
            windowTitle: payload["windowTitle"]?.stringValue,
            timeoutMs: payload["timeoutMs"]?.intValue
        ) else {
            throw DriverError(
                code: DriverErrorCode.invalidArgument,
                message: "wait needs one of \"text\", \"gone\", or \"windowTitle\"."
            )
        }
        // The gate lets `wait` through rather than parking it, but "not parked"
        // is not "safe to run": this call is nested inside the drag's own
        // run-loop pump, so polling here would hold the pressed button for the
        // whole timeout. Refuse, and let the Node client retry against its own
        // deadline once the button is up. Checked *after* the argument guard so
        // a malformed wait is told it is malformed rather than being handed a
        // retryable refusal it would spin on until its deadline.
        if let refusal = gestures.waitRefusal() { throw refusal }
        let deadline = Date().addingTimeInterval(Double(condition.timeoutMs) / 1000)
        var outcome = WaitOutcome.pending
        // The last poll's walk, for the reply: a wait that timed out because
        // the app stopped answering has to say so, or it reads as "the label
        // never appeared".
        var lastStop: WalkStop?
        var stalledApps: [String] = []
        repeat {
            let parked = windows.listWindows(laneId: laneId)
            var matchedIndex: Int? = nil
            if let needle = condition.elementNeedle {
                // Each poll is bounded on its own, so a stalled app or a huge
                // tree cannot turn one poll into the whole wait with the run
                // loop never pumped in between.
                let observation = accessibility.observe(
                    laneId: laneId,
                    windows: parked,
                    limit: Self.waitObservationLimit,
                    windowControl: windows,
                    timeBudget: AXWalkBudget.waitPollBudget(now: Date(), waitDeadline: deadline)
                )
                matchedIndex = ObservedElement.bestTextMatch(in: observation.elements, text: needle)
                    .map { observation.elements[$0].index }
                lastStop = observation.truncatedReason
                stalledApps = observation.stalledApps
            }
            outcome = condition.outcome(
                matchedIndex: matchedIndex,
                windowTitles: parked.compactMap(\.title)
            )
            if case .met = outcome { break }
            guard let delay = WaitCondition.pollDelaySeconds(now: Date(), deadline: deadline) else { break }
            // Pumped, not slept. Every request this driver handles runs on the
            // main thread, so a two-minute `Thread.sleep` here would hold the
            // health `ping` and every other lane's work behind one lane's wait.
            // Pumping the run loop lets the queued requests, the AX observer
            // sources and the window watcher all run while this lane waits.
            RunLoopPump.wait(until: { false }, timeout: delay)
        } while Date() < deadline
        touch(laneId)
        let walk: [String: JSONValue] = [
            "truncatedReason": lastStop.map { JSONValue.string($0.rawValue) } ?? .null,
            "stalledApps": .array(stalledApps.map(JSONValue.string)),
        ]
        switch outcome {
        case .pending:
            if !stalledApps.isEmpty || lastStop == .timeout {
                log("wait on lane \(laneId) ended unmet; last poll \(lastStop?.rawValue ?? "complete")\(stalledApps.isEmpty ? "" : ", not answering: \(stalledApps.joined(separator: ", "))")")
            }
            return ["ok": .bool(false), "resolvedIndex": .null].merging(walk) { current, _ in current }
        case let .met(index):
            return ["ok": .bool(true), "resolvedIndex": index.map(JSONValue.int) ?? .null]
                .merging(walk) { current, _ in current }
        }
    }

    private func accessibilityCommand(
        laneId: String,
        command: String,
        payload: [String: JSONValue]
    ) throws -> [String: JSONValue] {
        switch command {
        case "click":
            // Accessibility has no right click and no double click: a press is
            // a press. Those go to the element's centre as background input,
            // which moves no pointer either.
            let button = payload["button"]?.stringValue ?? "left"
            if button.lowercased() == "right" || (payload["count"]?.intValue ?? 1) > 1 {
                return try backgroundCommand(laneId: laneId, command: "click", payload: payload)
            }
            let (element, record) = try resolve(laneId: laneId, payload: payload)
            if payload["guardedPress"]?.boolValue == true {
                guard let id = record.windowId,
                      windows.ownership.owner(ofWindow: Int(id)) == laneId,
                      accessibility.guardedPress(element, record: record, laneId: laneId) else {
                    throw DriverError(code: DriverErrorCode.invalidArgument,
                                      message: "Button, focus or window changed. Observe before continuing.")
                }
                return ["resolvedIndex": .int(record.index)]
            }
            do {
                try accessibility.click(
                    element, record: record,
                    makeKeyWindow: canMoveKeyboard(of: record.pid, from: keyWindowIds(of: record.pid), laneId: laneId)
                        ? { [self] in _ = makeKeyWindow(of: record, laneId: laneId) } : nil,
                    pointerHit: { [self] in pointerHit(laneId: laneId, at: $0) }
                )
            } catch let error as DriverError where error.code == DriverErrorCode.invalidArgument {
                // No press action at all, as on a custom-drawn view or a web
                // group: click where it is drawn instead. Its answer, or its
                // refusal, is the truth about this click from here on.
                return try backgroundCommand(laneId: laneId, command: "click", payload: payload)
            }
            return ["resolvedIndex": .int(record.index)]
        case "type":
            let (text, target) = TypeCommand.split(payload)
            let (element, record) = TypeCommand.hasTarget(target)
                ? try resolve(laneId: laneId, payload: target)
                : try current(accessibility.focusedElementInNewestObservation(laneId: laneId), laneId: laneId)
            let paceMs = TypeCommand.paceMs(payload)
            // Paced typing pumps the run loop between keys; held like a drag,
            // so no other request moves focus or input in the middle of it.
            if paceMs > 0 { try gestures.begin(laneId: laneId) }
            defer {
                if paceMs > 0 {
                    gestures.end()
                    scheduleDeferredDrain()
                }
            }
            // A takeover is let through the gate; the typing stops there, as a
            // background drag lets go (a lease that is only cleared is no one).
            let holderAtStart = leases.lease(forLane: laneId)?.holderId
            try accessibility.type(
                element,
                record: record,
                text: text,
                clear: payload["clear"]?.boolValue ?? false,
                paceMs: paceMs,
                makeKeyWindow: { [self] in makeKeyWindow(of: record, laneId: laneId) },
                shouldContinue: { [leases] in
                    let holder = leases.lease(forLane: laneId)?.holderId
                    return holder == nil || holder == holderAtStart
                }
            )
            return ["resolvedIndex": .int(record.index)]
        case "setValue":
            let (element, record) = try resolve(laneId: laneId, payload: payload)
            if ObservedElement.typedRoles.contains(record.role), AccessibilityDriver.webKitPage(of: element) != nil {
                // A page never hears of a value set this way; see `webKitPage`.
                try accessibility.type(
                    element, record: record, text: payload["value"]?.stringValue ?? "", clear: true,
                    makeKeyWindow: { [self] in makeKeyWindow(of: record, laneId: laneId) }
                )
                return ["resolvedIndex": .int(record.index)]
            }
            guard accessibility.setValue(element, to: payload["value"]?.stringValue ?? "") else {
                throw DriverError(
                    code: DriverErrorCode.invalidArgument,
                    message: "\(record.role) refused a value."
                )
            }
            return ["resolvedIndex": .int(record.index)]
        case "press":
            let key = payload["key"]?.stringValue ?? ""
            let modifiers = payload["modifiers"]?.arrayValue?.compactMap(\.stringValue) ?? []
            let allLaneWindows = windows.listWindows(laneId: laneId)
            let pid: pid_t
            var resolvedIndex: JSONValue = .null
            if hasTarget(payload) {
                // A named target that is gone is an error, as for a scroll: its key
                // answered the dialog of another window.
                let (_, record) = try resolve(laneId: laneId, payload: payload)
                pid = openSavePanel(around: record, in: allLaneWindows)?.pid ?? record.pid
                resolvedIndex = .int(record.index)
            } else if let first = Self.keyTarget(in: allLaneWindows) {
                pid = first.pid
            } else {
                throw DriverError(
                    code: DriverErrorCode.noWindow,
                    message: "Lane \(laneId) has a display but no window to send a key to."
                )
            }
            // A ⌘-shortcut must act on the lane's window, never the user's: one
            // process owns every window of an app, on every screen.
            let laneWindows = allLaneWindows.filter { $0.pid == pid }
            let isOpenSavePanelTarget = laneWindows.contains { WindowLayerPolicy.isOpenSavePanelService(bundleId: $0.bundleId) }
            let laneWindowIds = Set(laneWindows.map(\.id))
            // The lane launched it (not merely claimed a window of it) and every
            // real window it has is on the lane: only then may ⌘Q quit it.
            let appBelongsToLane = !laneWindows.isEmpty
                && windows.launchedApps.isLaunched(pid: pid, byLane: laneId)
                && laneWindows.allSatisfy { $0.origin == "ade_launched" }
                && !windows.listWindows(pid: pid).contains { !laneWindowIds.contains($0.id) }
            let launchedWindows = laneWindows.filter { $0.origin == "ade_launched" }
            let hasMultipleTabs = LaneShortcut.hasCommandModifier(modifiers)
                && key.lowercased() == "w"
                && !windows.stalls.isStalled(pid: pid)
                && (launchedWindows.isEmpty ? laneWindows : launchedWindows).contains { window in
                    windows.axWindow(for: window).map { accessibility.hasMultipleTabs(in: $0) } ?? false
                }
            switch LaneShortcut.plan(
                key: key,
                modifiers: modifiers,
                appBelongsToLane: appBelongsToLane,
                hasMultipleTabs: hasMultipleTabs,
                isOpenSavePanel: isOpenSavePanelTarget
            ) {
            case .refuseQuit:
                let appName = laneWindows.first?.appName ?? "this app"
                throw DriverError(
                    code: DriverErrorCode.quitWouldCloseUserWindows,
                    message: "⌘Q would quit \(appName), which this lane did not start or which has windows outside this lane's screen. Close your own window instead: press w --cmd."
                )
            case .closeActiveTab:
                // Never press the window's red close button on a multi-tab window
                // (that would close every tab). Try the active tab's close button
                // first; only fall through to posting ⌘W when the app is active
                // with its lane window focused.
                if launchedWindows.isEmpty, let claimed = laneWindows.first {
                    throw DriverError(
                        code: DriverErrorCode.windowBelongsToUser,
                        message: "\(claimed.appName)'s window was claimed from the user's screen, so it is not the lane's to close. Release it instead: ade mac-desktop release --window \(claimed.id)."
                    )
                }
                let focused = windows.stalls.isStalled(pid: pid) ? nil : accessibility.focusedWindow(pid: pid)
                let focusedInLane = focused.map { isFocusedWindowInLane($0, laneWindows: laneWindows, laneWindowIds: laneWindowIds) } ?? false
                // Prefer the focused lane window when closing a tab so multi-window
                // apps never close a tab in a background window. Only fall back to
                // `launchedWindows[0]` when there is exactly one launched window.
                if let focused, focusedInLane, accessibility.closeActiveTab(in: focused) {
                    return ["resolvedIndex": resolvedIndex]
                }
                if launchedWindows.count == 1,
                   let element = windows.axWindow(for: launchedWindows[0]),
                   accessibility.closeActiveTab(in: element) {
                    return ["resolvedIndex": resolvedIndex]
                }
                guard isAppActive(pid), focusedInLane else {
                    let appName = launchedWindows.first?.appName ?? laneWindows.first?.appName ?? "this app"
                    throw DriverError(
                        code: DriverErrorCode.focusRequired,
                        message: "⌘W was refused because \(appName)'s window has multiple tabs and no accessible active-tab close button while in the background. Clicking the window close button would close all tabs. Focus the lane window first or click the tab's close button directly."
                    )
                }
            case .closeLaneWindow:
                // Only a window the lane launched. A claimed window is the
                // user's document, borrowed: release it, never close it.
                if launchedWindows.isEmpty, let claimed = laneWindows.first {
                    throw DriverError(
                        code: DriverErrorCode.windowBelongsToUser,
                        message: "\(claimed.appName)'s window was claimed from the user's screen, so it is not the lane's to close. Release it instead: ade mac-desktop release --window \(claimed.id)."
                    )
                }
                // The first one with a close button: an app can own hidden
                // helper windows on the lane that have none.
                for window in launchedWindows {
                    guard let element = windows.axWindow(for: window) else { continue }
                    if accessibility.closeWindow(element) { return ["resolvedIndex": resolvedIndex] }
                }
                throw DriverError(
                    code: DriverErrorCode.noWindow,
                    message: "No closable lane window was found for ⌘W."
                )
            case .quitLaneApp:
                if let app = NSRunningApplication(processIdentifier: pid), app.terminate() {
                    return ["resolvedIndex": resolvedIndex]
                }
            case .keys:
                // A bare Escape or Return on a lane dialog presses its button;
                // see `pressDialogButton`. Only when the app's focused window
                // is one of this lane's: never a dialog on the user's screen.
                // By window id, else as `axWindow` matches one, by title and frame.
                var focused = windows.stalls.isStalled(pid: pid) ? nil : accessibility.focusedWindow(pid: pid)
                if focused == nil, !isAppActive(pid), !isOpenSavePanelTarget, !windows.stalls.isStalled(pid: pid),
                   let front = laneWindows.first(where: { !$0.minimized }) {
                    // An app in the background can have no key window at all,
                    // and then drops every key.
                    backgroundInput.makeKeyWindow(BackgroundInput.Target(pid: pid, windowId: front.id, frame: front.frame))
                    focused = accessibility.focusedWindow(pid: pid)
                }
                if let focused, !isFocusedWindowInLane(focused, laneWindows: laneWindows, laneWindowIds: laneWindowIds) {
                    throw DriverError(code: DriverErrorCode.focusRequired, message: "Keyboard focus is outside the lane. Click the lane window first.")
                }
                if resolvedIndex == .null, modifiers.isEmpty {
                    if let focused,
                       let pressed = accessibility.pressDialogButton(in: focused, pid: pid, key: key) {
                        return ["resolvedIndex": resolvedIndex, "pressedButton": .string(pressed)]
                    }
                    if isOpenSavePanelTarget {
                        for panelWindow in laneWindows {
                            guard let axWin = windows.axWindow(for: panelWindow),
                                  let pressed = accessibility.pressDialogButton(in: axWin, pid: pid, key: key) else { continue }
                            return ["resolvedIndex": resolvedIndex, "pressedButton": .string(pressed), "openSavePanel": .bool(true)]
                        }
                    }
                }
                if isOpenSavePanelTarget,
                   LaneShortcut.hasCommandModifier(modifiers),
                   key.lowercased() == "w" {
                    for panelWindow in laneWindows {
                        guard let axWin = windows.axWindow(for: panelWindow) else { continue }
                        if accessibility.closeWindow(axWin) {
                            return ["resolvedIndex": resolvedIndex, "openSavePanel": .bool(true)]
                        }
                        if let pressed = accessibility.pressDialogButton(in: axWin, pid: pid, key: "escape") {
                            return ["resolvedIndex": resolvedIndex, "pressedButton": .string(pressed), "openSavePanel": .bool(true)]
                        }
                    }
                }
                // Never post Command shortcuts to an inactive app or unfocused
                // responder (that triggers macOS NSBeep and drops the shortcut).
                // Out-of-process Open/Save panels run in an XPC service that is
                // never `isActive`, so shortcuts routed to them pass through.
                let name = key.lowercased()
                let hasResponder = focused != nil && accessibility.hasKeyResponder(pid: pid, key: name)
                if let refusal = LaneShortcut.commandShortcutRefusal(
                    key: key,
                    modifiers: modifiers,
                    appIsActive: isAppActive(pid),
                    windowIsFocusedInLane: focused != nil,
                    hasKeyResponder: hasResponder,
                    isOpenSavePanel: isOpenSavePanelTarget
                ) {
                    throw refusal
                }
                let needsResponder = ["delete", "backspace", "forwarddelete", "return", "enter"].contains(name)
                if !isOpenSavePanelTarget && ((focused == nil && !appBelongsToLane) || (needsResponder && !hasResponder)) {
                    throw DriverError(code: DriverErrorCode.focusRequired, message: "No focused control can handle that key in the lane window. Click the target or use a matching menu action first.")
                }
            }
            try accessibility.press(pid: pid, key: key, modifiers: modifiers)
            if isOpenSavePanelTarget {
                return ["resolvedIndex": resolvedIndex, "openSavePanel": .bool(true), "targetPid": .int(Int(pid))]
            }
            return ["resolvedIndex": resolvedIndex]
        case "scroll":
            let direction = payload["direction"]?.stringValue ?? "down"
            let amount = payload["amount"]?.intValue ?? 3
            /// The wheel, for one window and also when another one covers it. A wheel posted
            /// to the app alone goes to the window below the pointer, which can be the user's.
            func turnWheel(over frame: CGRect, of windowId: CGWindowID?) throws -> [String: JSONValue] {
                let visible = windows.placement(forLane: laneId).map { frame.intersection($0.frame) } ?? .null
                guard !visible.isEmpty else {
                    throw DriverError(
                        code: DriverErrorCode.invalidArgument,
                        message: "It has no scroll bar, and nothing of it is on this lane's display to scroll."
                    )
                }
                return try backgroundCommand(laneId: laneId, command: "scroll", payload: [
                    "at": .object(["x": .double(visible.midX), "y": .double(visible.midY)]),
                    "direction": .string(direction), "amount": .int(amount),
                ], only: windowId)
            }
            // A scroll with no target is documented ("scroll the display or a
            // target"), so it goes to the window that a `press` goes to. A target
            // that was NAMED and did not resolve still fails: silently scrolling
            // something else would be worse than the error.
            if hasTarget(payload) {
                let (element, record) = try resolve(laneId: laneId, payload: payload)
                let index: [String: JSONValue] = ["resolvedIndex": .int(record.index)]
                if accessibility.scrollToVisible(element, record: record, direction: direction)
                    || accessibility.moveScrollBar(near: element, direction: direction, amount: amount) { return index }
                return try turnWheel(over: WindowControl.frame(of: element) ?? record.frame, of: record.windowId)
                    .merging(index) { $1 }
            }
            guard let target = Self.keyTarget(in: windows.listWindows(laneId: laneId)) else {
                throw DriverError(
                    code: DriverErrorCode.noWindow,
                    message: "Lane \(laneId) has a display but no window to scroll."
                )
            }
            if let window = windows.axWindow(for: target),
               accessibility.moveScrollBar(near: window, direction: direction, amount: amount) {
                return ["resolvedIndex": .null]
            }
            return try turnWheel(over: target.frame, of: target.id)
        case "drag":
            throw DriverError(
                code: DriverErrorCode.invalidArgument,
                message: "A drag has no accessibility equivalent; send it as mode \"background\" (or \"real\" for a drop onto another app)."
            )
        default:
            throw DriverError(
                code: DriverErrorCode.invalidArgument,
                message: "\"\(command)\" is not an input command this driver knows."
            )
        }
    }

    private func realCommand(
        laneId: String,
        command: String,
        payload: [String: JSONValue],
        request: DriverRequest
    ) throws -> [String: JSONValue] {
        // The holder the caller claims to be. The service sends
        // `lease: {holderId}` on every real-input request; `RealInput` refuses
        // the call outright when it is absent, so a replayed line stripped of
        // its holder cannot move the pointer.
        let holderId = request.object("lease")?["holderId"]?.stringValue
        // A person driving with their viewer's pointer locked keeps the system
        // cursor on this display for the whole takeover; see `cursorHold`.
        // Warping it home after every event is what made a wheel turn land
        // seconds late and left the pointer stranded mid-gesture.
        let holdCursor = payload["holdCursor"]?.boolValue ?? false
        // A Cloud Mac lane owns the primary display. Returning the cursor
        // after each move breaks hovering and opening menus on that display.
        let primary = windows.isPrimaryDisplayLane(laneId)
        if holdCursor && !primary { realInput.beginCursorHold(laneId: laneId) }
        let restoreCursor = !primary && !holdCursor
            && !realInput.isHoldingCursor(laneId: laneId)
            && (payload["restoreCursor"]?.boolValue ?? false)
        // Human takeover from Desktop/Web/iOS sends `restoreCursor: true` or
        // `holdCursor: true` while DAEX Electron remains frontmost so DOM key
        // events reach the Screen pane; `postToPid` intentionally delivers to
        // the lane window without stealing macOS activation.
        let isHumanTakeover = (payload["restoreCursor"]?.boolValue ?? false) || holdCursor
        // Only the human driving the dedicated primary display should
        // type into system UI (e.g. Spotlight) outside the lane window list.
        let useSystemFocus = primary && isHumanTakeover
        var resolvedIndex: JSONValue = .null
        // Every real event is a global `CGEvent`: the window server delivers it
        // wherever the coordinate points, including the user's own screen. So
        // no point reaches a `post` without passing through here first, and a
        // lane with no display gets no real events at all rather than events at
        // an unconstrained coordinate.
        guard let placement = windows.placement(forLane: laneId) else {
            throw DriverError(
                code: DriverErrorCode.noDisplay,
                message: "Lane \(laneId) has no display to post real input on."
            )
        }
        // Only a KEYSTROKE reads the lane's windows, for the app it goes to. A mouse
        // event goes through the window server, which does its own hit test, and
        // `listWindows` on each of the sixty pointer moves a second of a person who
        // drives is most of what made a takeover feel slow.
        func point(_ key: String) throws -> CGPoint {
            let (raw, record) = try payloadPoint(laneId: laneId, payload, key: key)
            if let record { resolvedIndex = .int(record.index) }
            // Clamped, not refused: the caller is usually a person whose mouse
            // wanders off the pane a dozen times a minute, and the requirement
            // is that the pointer cannot leave this lane's display — not that
            // they are told off for moving it.
            return Geometry.clamp(point: raw, to: placement.frame)
        }

        switch command {
        case "move":
            let target = try point("to")
            try realInput.move(
                laneId: laneId,
                holderId: holderId,
                to: target,
                restoreCursor: restoreCursor
            )
        case "click":
            let target = try point("at")
            try realInput.click(
                laneId: laneId,
                holderId: holderId,
                at: target,
                button: payload["button"]?.stringValue ?? "left",
                count: payload["count"]?.intValue ?? 1,
                restoreCursor: restoreCursor
            )
        case "drag":
            let dragPath: [CGPoint]
            if let parsed = try parseDragPath(payload) {
                dragPath = parsed.map { Geometry.clamp(point: $0, to: placement.frame) }
            } else {
                let from = try point("from")
                let to = try point("to")
                dragPath = [from, to]
            }
            // The gesture is announced *before* the button goes down and ended
            // in a `defer`, so every exit — success, a lapsed lease, a thrown
            // CGEvent failure — leaves the gate open and drains whatever piled
            // up behind it.
            try gestures.begin(laneId: laneId)
            defer {
                gestures.end()
                scheduleDeferredDrain()
            }
            try realInput.drag(
                laneId: laneId,
                holderId: holderId,
                path: dragPath,
                durationMs: payload["durationMs"]?.intValue ?? 300,
                restoreCursor: restoreCursor,
                verify: laneBoundsCheck(laneId: laneId)
            )
        case "mouseDown":
            // A press that spans requests: the `move`s that follow post
            // `mouseDragged`, and `mouseUp` (or any release path) lifts it.
            // The point is clamped to this lane's display like every other.
            let target = try point("at")
            try realInput.buttonDown(
                laneId: laneId,
                holderId: holderId,
                at: target,
                button: payload["button"]?.stringValue ?? "left",
                modifiers: payload["modifiers"]?.arrayValue?.compactMap(\.stringValue) ?? []
            )
        case "mouseUp":
            let target = try point("at")
            try realInput.buttonUp(laneId: laneId, holderId: holderId, at: target)
        case "releaseCursor":
            try realInput.endCursorHold(laneId: laneId, holderId: holderId)
        case "releaseInput":
            // NOT clamped to the lane's display: `home` is the viewer's own
            // pointer on their own screen, which is the one coordinate in this
            // file that deliberately points away from the lane.
            let home: CGPoint? = {
                guard let object = payload["home"]?.objectValue,
                      let x = object["x"]?.doubleValue,
                      let y = object["y"]?.doubleValue else { return nil }
                return CGPoint(x: x, y: y)
            }()
            try realInput.releaseInput(
                laneId: laneId,
                holderId: holderId,
                button: payload["button"]?.stringValue,
                home: home
            )
        case "scroll":
            let target = try point("at")
            try realInput.scroll(
                laneId: laneId,
                holderId: holderId,
                at: target,
                direction: payload["direction"]?.stringValue ?? "down",
                amount: payload["amount"]?.intValue ?? 3,
                restoreCursor: restoreCursor
            )
        case "press":
            let key = payload["key"]?.stringValue ?? ""
            let modifiers = payload["modifiers"]?.arrayValue?.compactMap(\.stringValue) ?? []
            let allLaneWindows = useSystemFocus ? [] : windows.listWindows(laneId: laneId)
            let target = Self.visibleKeyTarget(in: allLaneWindows), targetPid = target?.pid
            let isOpenSavePanelTarget = WindowLayerPolicy.isOpenSavePanelService(bundleId: target?.bundleId)
            // With no app to send it to, the key goes to the app in front, the user's.
            guard useSystemFocus || targetPid != nil else {
                throw DriverError(
                    code: DriverErrorCode.noWindow,
                    message: "Lane \(laneId) has no visible window to send a key to."
                )
            }
            if !isHumanTakeover, !isOpenSavePanelTarget, let pid = targetPid, !windows.stalls.isStalled(pid: pid) {
                let keyWindow = keyWindowIds(of: pid)
                guard keyWindow.isEmpty || isKeyboard(of: pid, in: keyWindow, ofLane: laneId) else {
                    throw DriverError(code: DriverErrorCode.focusRequired, message: "Keyboard focus is outside the lane. Click the lane window first.")
                }
            }
            if !isHumanTakeover, LaneShortcut.hasCommandModifier(modifiers), let pid = targetPid {
                let laneWindows = allLaneWindows.filter { $0.pid == pid }
                let laneWindowIds = Set(laneWindows.map(\.id))
                let focused = windows.stalls.isStalled(pid: pid) ? nil : accessibility.focusedWindow(pid: pid)
                let focusedInLane = focused.map {
                    isFocusedWindowInLane($0, laneWindows: laneWindows, laneWindowIds: laneWindowIds)
                } ?? false
                let hasResponder = focusedInLane && accessibility.hasKeyResponder(pid: pid, key: key.lowercased())
                if let refusal = LaneShortcut.commandShortcutRefusal(
                    key: key,
                    modifiers: modifiers,
                    appIsActive: isAppActive(pid),
                    windowIsFocusedInLane: focusedInLane,
                    hasKeyResponder: hasResponder,
                    isOpenSavePanel: isOpenSavePanelTarget
                ) {
                    throw refusal
                }
            }
            try realInput.key(
                laneId: laneId,
                holderId: holderId,
                key: key,
                modifiers: modifiers,
                targetPid: targetPid
            )
            if isOpenSavePanelTarget {
                return ["resolvedIndex": resolvedIndex, "openSavePanel": .bool(true)]
            }
        case "type":
            let allLaneWindows = useSystemFocus ? [] : windows.listWindows(laneId: laneId)
            let target = Self.visibleKeyTarget(in: allLaneWindows), targetPid = target?.pid
            guard useSystemFocus || targetPid != nil else {
                throw DriverError(
                    code: DriverErrorCode.noWindow,
                    message: "Lane \(laneId) has no visible window to type into."
                )
            }
            if !isHumanTakeover, let targetPid {
                let laneWindows = allLaneWindows.filter { $0.pid == targetPid }
                let laneWindowIds = Set(laneWindows.map(\.id))
                let focused = windows.stalls.isStalled(pid: targetPid) ? nil : accessibility.focusedWindow(pid: targetPid)
                let focusedInLane = focused.map {
                    isFocusedWindowInLane($0, laneWindows: laneWindows, laneWindowIds: laneWindowIds)
                } ?? false
                // The service of a system panel is never the active app.
                guard isAppActive(targetPid) || WindowLayerPolicy.isOpenSavePanelService(bundleId: target?.bundleId),
                      focusedInLane, accessibility.hasEditingFocus(pid: targetPid) else {
                    throw DriverError(
                        code: DriverErrorCode.focusRequired,
                        message: "Refused real type: the lane's target window is not active with a focused editable control. Click an input field first before typing."
                    )
                }
            }
            let paceMs = TypeCommand.paceMs(payload)
            // See the accessibility `type`: paced keys are held like a drag.
            if paceMs > 0 { try gestures.begin(laneId: laneId) }
            defer {
                if paceMs > 0 {
                    gestures.end()
                    scheduleDeferredDrain()
                }
            }
            try realInput.text(
                laneId: laneId,
                holderId: holderId,
                text: TypeCommand.split(payload).text,
                targetPid: targetPid,
                paceMs: paceMs
            )
        default:
            throw DriverError(
                code: DriverErrorCode.invalidArgument,
                message: "\"\(command)\" is not a real-input command this driver knows."
            )
        }
        return ["resolvedIndex": resolvedIndex]
    }

    /// A point a payload names: `{key: {x, y}}`, a top-level `x`/`y`, or the
    /// centre of the element a handle or text target resolves to — the one
    /// under `key` for a drag's `from`/`to`, else the top-level target. The
    /// element comes back too, for the caller's index and frame checks.
    private func payloadPoint(
        laneId: String,
        _ payload: [String: JSONValue],
        key: String
    ) throws -> (point: CGPoint, element: ObservedElement?) {
        if let object = payload[key]?.objectValue,
           let x = object["x"]?.doubleValue,
           let y = object["y"]?.doubleValue {
            return (CGPoint(x: x, y: y), nil)
        }
        if let x = payload["x"]?.doubleValue, let y = payload["y"]?.doubleValue {
            return (CGPoint(x: x, y: y), nil)
        }
        let (_, record) = try resolve(laneId: laneId, payload: payload[key]?.objectValue ?? payload)
        return (CGPoint(x: record.frame.midX, y: record.frame.midY), record)
    }

    /// The `background` mode: pointer events delivered to the process that
    /// owns the lane window under the point. See `BackgroundInput` for why it
    /// needs no lease. For `only`, see `backgroundHit`.
    private func backgroundCommand(
        laneId: String,
        command: String,
        payload: [String: JSONValue],
        only windowId: CGWindowID? = nil
    ) throws -> [String: JSONValue] {
        guard let placement = windows.placement(forLane: laneId) else {
            throw DriverError(
                code: DriverErrorCode.noDisplay,
                message: "Lane \(laneId) has no display to deliver background input on."
            )
        }
        var resolvedIndex: JSONValue = .null
        // Refused, not clamped: an agent named this point, and a point off the
        // lane's display is a mistake to report, not a click to move.
        func point(_ key: String) throws -> CGPoint {
            let (raw, record) = try payloadPoint(laneId: laneId, payload, key: key)
            if let record {
                guard record.frame.width > 0, record.frame.height > 0 else {
                    throw DriverError(
                        code: DriverErrorCode.invalidArgument,
                        message: "\(record.role) has no on-screen frame on this lane's display to act on."
                    )
                }
                resolvedIndex = .int(record.index)
            }
            guard placement.frame.contains(raw) else {
                throw DriverError(
                    code: DriverErrorCode.invalidArgument,
                    message: Geometry.offDisplayRefusal(point: raw, display: placement)
                )
            }
            return raw
        }
        // One window-server snapshot for the whole command, so a drag's two
        // ends are hit-tested against the same world.
        let rows = onScreenRows()
        let report: BackgroundInput.Report
        let target: BackgroundInput.Target
        switch command {
        case "click":
            let at = try point("at")
            target = try backgroundTarget(laneId: laneId, at: at, placement: placement, rows: rows)
            report = backgroundInput.click(
                target: target,
                at: at,
                button: payload["button"]?.stringValue ?? "left",
                count: payload["count"]?.intValue ?? 1
            )
        case "scroll":
            let at = try point("at")
            target = try backgroundTarget(laneId: laneId, at: at, placement: placement, rows: rows, only: windowId)
            report = try backgroundInput.scroll(
                target: target,
                at: at,
                direction: payload["direction"]?.stringValue ?? "down",
                amount: payload["amount"]?.intValue ?? 3
            )
        case "drag":
            let dragPath: [CGPoint]
            if let parsed = try parseDragPath(payload) {
                for pt in parsed {
                    guard placement.frame.contains(pt) else {
                        throw DriverError(
                            code: DriverErrorCode.invalidArgument,
                            message: Geometry.offDisplayRefusal(point: pt, display: placement)
                        )
                    }
                }
                dragPath = parsed
            } else {
                let from = try point("from")
                let to = try point("to")
                dragPath = [from, to]
            }
            let from = dragPath[0]
            let to = dragPath[dragPath.count - 1]
            target = try backgroundTarget(laneId: laneId, at: from, placement: placement, rows: rows)
            // Every event of the drag goes to the window it starts in. One that
            // ends on a DIFFERENT window would be a drop nobody receives, so it
            // is refused; ending on no window (a slider pulled past the edge)
            // is fine.
            if let landing = try backgroundHit(laneId: laneId, at: to, placement: placement, rows: rows),
               landing.windowId != target.windowId {
                throw DriverError(
                    code: DriverErrorCode.invalidArgument,
                    message: "This drag ends on another window. A drop onto another window or app needs real input: ask for the lease, then repeat with --real."
                )
            }
            try gestures.begin(laneId: laneId)
            defer {
                gestures.end()
                scheduleDeferredDrain()
            }
            // Someone taking control mid-drag sets a lease the gate lets
            // through; the drag lets go where it is rather than holding every
            // one of their events behind the rest of its duration. A lease
            // that is only cleared is no one taking over.
            let holderAtStart = leases.lease(forLane: laneId)?.holderId
            report = backgroundInput.drag(
                target: target,
                path: dragPath,
                durationMs: payload["durationMs"]?.intValue ?? 300,
                shouldContinue: { [leases] in
                    let holder = leases.lease(forLane: laneId)?.holderId
                    return holder == nil || holder == holderAtStart
                }
            )
            if report.degraded.contains("drag:interrupted") {
                throw DriverError(
                    code: DriverErrorCode.userHasControl,
                    message: "The drag stopped partway: someone took control of this screen, so it let go where it was."
                )
            }
        default:
            throw DriverError(
                code: DriverErrorCode.invalidArgument,
                message: "\"\(command)\" has no background form. A hover needs real input (--real); keys and text already go to the app alone."
            )
        }
        return [
            "resolvedIndex": resolvedIndex,
            "deliveredMode": .string("background"),
            "background": .object(report.asJSON(target: target)),
        ]
    }

    /// The frontmost lane window under `point` (see
    /// `WindowHitTest.backgroundCandidates`). A panel, a sheet or a popover of another
    /// lane that shares the display is no window of this one, also when both have a
    /// window of its app. Throws when the app does not tell; see `isOfAnotherLane`.
    /// With `only`, the other windows that the lane lists do not count: an event can go
    /// past them. A popover or a menu still does.
    func backgroundHit(
        laneId: String,
        at point: CGPoint,
        placement: DisplayPlacement,
        rows: [WindowHitTest.WindowServerRow],
        only windowId: CGWindowID? = nil
    ) throws -> WindowHitCandidate? {
        let lane = windows.listWindows(laneId: laneId), listed = Set(lane.map(\.id))
        return try WindowHitTest.backgroundCandidates(
            rows, laneWindowIds: listed, lanePids: Set(lane.map(\.pid)), display: placement.frame
        ).first {
            try $0.frame.contains(point)
                && (listed.contains($0.windowId)
                    ? windowId == nil || windowId == $0.windowId
                    : !isOfAnotherLane($0, at: point, rows: rows, laneId: laneId, listed: listed))
        }
    }

    /// The hidden window that draws an Open or Save panel at a point; nil for any
    /// other window. The app draws its accessory view in a window of its own there.
    private func panelPart(
        of hit: WindowHitCandidate, at point: CGPoint, rows: [WindowHitTest.WindowServerRow]
    ) -> WindowHitCandidate? {
        guard let service = windows.panelService(behind: hit) else { return nil }
        let named = accessibility.hiddenWindowId(in: hit, at: point, rows: rows).flatMap(windows.hiddenWindow)
        return named.flatMap { $0.pid == hit.pid && $0.frame.contains(point) ? $0 : nil } ?? service
    }

    /// Where a background click at a point goes now, or nil when that click
    /// would find no window or be refused. What decides if an element is covered must
    /// ask this, and never build its own list of windows: such a list let a
    /// click through to the panel of another app, and saw a cover in the window
    /// of another lane that shares the display.
    func pointerHit(laneId: String, at point: CGPoint) -> PointerHit? {
        guard let placement = windows.placement(forLane: laneId), placement.frame.contains(point) else { return nil }
        let rows = onScreenRows()
        return (try? backgroundHit(laneId: laneId, at: point, placement: placement, rows: rows)).map {
            PointerHit(
                windowId: $0.windowId, onScreen: Set(rows.map(\.windowId)),
                drawnBy: panelPart(of: $0, at: point, rows: rows)?.pid ?? $0.pid,
                isBehindItsApp: WindowHitTest.isBehindItsApp($0, at: point, in: rows)
            )
        }
    }

    /// The window a background command acts on.
    ///
    /// Refused when a person or another lane would lose the keyboard: see
    /// `canMoveKeyboard`. The focus records make the clicked window key inside
    /// its app, so their next keystrokes would go to this lane's window. A real
    /// click does the same, which is why that case stays behind the lease.
    private func backgroundTarget(
        laneId: String,
        at point: CGPoint,
        placement: DisplayPlacement,
        rows: [WindowHitTest.WindowServerRow],
        only windowId: CGWindowID? = nil
    ) throws -> BackgroundInput.Target {
        guard let hit = try backgroundHit(laneId: laneId, at: point, placement: placement, rows: rows, only: windowId) else {
            throw DriverError(
                code: DriverErrorCode.noWindow,
                message: "No window of this lane is under (\(Int(point.x)), \(Int(point.y))). Observe first and aim inside a window."
            )
        }
        guard canMoveKeyboard(of: hit.pid, from: keyWindowIds(of: hit.pid), laneId: laneId) else {
            throw Self.keyboardRefusal(pid: hit.pid)
        }
        return BackgroundInput.Target(
            pid: hit.pid, windowId: hit.windowId, frame: hit.frame, panelPart: panelPart(of: hit, at: point, rows: rows)
        )
    }

    private static func keyboardRefusal(pid: pid_t) -> DriverError {
        let appName = NSRunningApplication(processIdentifier: pid)?.localizedName ?? "That app"
        return DriverError(
            code: DriverErrorCode.inputLeaseRequired,
            message: "\(appName) is in front, and the user or another lane has its keyboard. Acting on its window here would take the keyboard from them. Ask for the lease and repeat with --real, or open a separate copy with ade mac-desktop open."
        )
    }

    /// "Is this point still somewhere this lane is allowed to drag?", re-asked
    /// on every step of a gesture.
    ///
    /// Both halves can change mid-drag: `display.destroy` on another thread's
    /// request clears the placement, and a caller can walk a drag off the edge
    /// of its own display and onto the user's. A point of tolerance keeps a
    /// drag that ends exactly on the boundary from failing on a rounding error.
    private func laneBoundsCheck(laneId: String) -> (CGPoint) -> DriverError? {
        { [weak self] point in
            guard let self else { return nil }
            guard let placement = self.windows.placement(forLane: laneId) else {
                return DriverError(
                    code: DriverErrorCode.noDisplay,
                    message: "Lane \(laneId) no longer has a display to drag on."
                )
            }
            guard placement.frame.insetBy(dx: -1, dy: -1).contains(point) else {
                return DriverError(
                    code: DriverErrorCode.invalidArgument,
                    message: "A drag on lane \(laneId) may not leave that lane's display."
                )
            }
            return nil
        }
    }

    /// True when the caller named something to act on, at any nesting level.
    private func hasTarget(_ payload: [String: JSONValue]) -> Bool {
        if let handle = payload["handle"]?.stringValue, !handle.isEmpty { return true }
        if let text = payload["text"]?.stringValue, !text.isEmpty { return true }
        if let target = payload["target"]?.objectValue { return hasTarget(target) }
        return false
    }

    private func resolve(laneId: String, payload: [String: JSONValue]) throws -> (AXUIElement, ObservedElement) {
        if let handle = payload["handle"]?.stringValue, !handle.isEmpty {
            return try current(accessibility.element(forHandle: handle, laneId: laneId), laneId: laneId)
        }
        // A text miss names the text. Swallowed, it read as "needs a handle or
        // a text match", as if no label had been sent at all. A nested target
        // still gets its turn first.
        if let text = payload["text"]?.stringValue, !text.isEmpty {
            do {
                return try current(accessibility.element(matchingText: text, laneId: laneId), laneId: laneId)
            } catch {
                guard payload["target"]?.objectValue != nil else { throw error }
            }
        }
        if let target = payload["target"]?.objectValue {
            return try resolve(laneId: laneId, payload: target)
        }
        throw DriverError(
            code: DriverErrorCode.invalidArgument,
            message: "This command needs a handle or a text match. Observe first."
        )
    }
}
