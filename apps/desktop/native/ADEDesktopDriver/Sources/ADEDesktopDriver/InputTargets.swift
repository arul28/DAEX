import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import ADEDesktopDriverCore

// Which window an input command goes to, and the shape of a drag: what
// `InputCommands.swift` asks before it posts anything.
extension DriverRuntime {
    /// Where a key with no target goes: an app-modal panel or alert when one
    /// is up on the lane, because that is where a person's keys would go and
    /// the app ignores its other windows until it closes; else the lane's
    /// first window. A sheet and the system Open/Save panel count as modal at
    /// any layer: an Open panel at layer 0 lost Escape to the app's main
    /// window and stayed up, with the app modal behind it.
    static func keyTarget(in laneWindows: [DesktopWindow]) -> DesktopWindow? {
        visibleKeyTarget(in: laneWindows) ?? laneWindows.first
    }

    /// `keyTarget`, or nil when the lane has no visible window: a real key goes to no
    /// window that nobody sees.
    static func visibleKeyTarget(in laneWindows: [DesktopWindow]) -> DesktopWindow? {
        let visible = laneWindows.filter { !$0.minimized }
        if let panel = visible.last(where: { WindowLayerPolicy.isOpenSavePanelService(bundleId: $0.bundleId) }) {
            return panel
        }
        // Every app on the display of a Cloud Mac is listed: one that the lane does not
        // hold, or its sheet, gets no key that names no target while the lane holds
        // another one that is visible. An alert is listed only for an app of the lane
        // (`WindowControl.listWindows`).
        let held = visible.filter { $0.laneId != nil }
        return visible.last { window in
            guard let parent = window.sheetOf else { return window.layer >= WindowLayerPolicy.modalPanel }
            return held.contains { $0.id == parent }
        } ?? held.first ?? visible.first
    }

    /// The system Open or Save panel that an element is in: its window is one, or shows what
    /// one draws. Nil for any other window, also while a panel is open beside it.
    func openSavePanel(around record: ObservedElement, in laneWindows: [DesktopWindow]) -> DesktopWindow? {
        let panels = laneWindows.filter { !$0.minimized && WindowLayerPolicy.isOpenSavePanelService(bundleId: $0.bundleId) }
        guard !panels.isEmpty, let window = laneWindows.first(where: { $0.id == record.windowId }) else { return nil }
        if let own = panels.first(where: { $0.id == window.id }) { return own }
        let service = windows.panelService(
            behind: WindowHitCandidate(pid: window.pid, frame: window.frame, windowId: window.id)
        )
        return service.flatMap { service in panels.last { $0.pid == service.pid } }
    }

    /// An observed element, unless its window left the lane since: a handle outlives a
    /// release of the window, and a claim of it by another lane.
    func current(
        _ target: (element: AXUIElement, record: ObservedElement), laneId: String
    ) throws -> (element: AXUIElement, record: ObservedElement) {
        guard let windowId = target.record.windowId else { return target }
        let owner = windows.ownership.owner(ofWindow: Int(windowId))
        guard owner != laneId, windows.listWindows(laneId: laneId, windowIds: [windowId]).isEmpty else { return target }
        guard owner != nil || !windows.stalls.isStalled(pid: target.record.pid) else {
            throw DriverError(
                code: DriverErrorCode.windowNotReady,
                message: "The app of this \(target.record.role) does not answer now, so DAEX cannot tell if its window is still on the lane. Try again."
            )
        }
        throw DriverError(
            code: DriverErrorCode.handleExpired,
            message: "The window of this \(target.record.role) is no longer on the lane. Observe again and use a fresh handle."
        )
    }

    /// The element's window becomes its app's key window, unless another window
    /// must keep the keyboard. False when nothing was asked of the app.
    func makeKeyWindow(of record: ObservedElement, laneId: String) -> Bool {
        // One read: the window that loses the keyboard is the one that was asked about.
        let key = keyWindowIds(of: record.pid)
        guard let windowId = record.windowId, canMoveKeyboard(of: record.pid, from: key, laneId: laneId) else {
            return false
        }
        backgroundInput.makeKeyWindow(
            BackgroundInput.Target(pid: record.pid, windowId: windowId, frame: record.frame), replacing: key.first
        )
        return true
    }

    /// The key window of an app, then the windows that it belongs to.
    func keyWindowIds(of pid: pid_t) -> [CGWindowID] {
        accessibility.keyWindowIds(pid: pid) { windows.ownership.owner(ofWindow: Int($0)) != nil }
    }

    /// Whether a lane can move the keyboard of an app from its key window, the first of
    /// `key`, whose others are the windows that it belongs to (`keyWindowIds`): every
    /// pointer event and text of a lane that needs no lease asks this. In an app
    /// that is in front, a person can be typing: in a window of their own, in a
    /// menu bar panel, on the desktop, or in the window of another lane. Nobody
    /// loses the keyboard when a window of this lane has it already. An app that
    /// names no key window can have it in any window, so each must be the lane's.
    /// A popover that names no window of the lane can be of another lane that has a
    /// window of the app on the same display, as in `isOfAnotherLane`.
    func canMoveKeyboard(of pid: pid_t, from key: @autoclosure () -> [CGWindowID], laneId: String) -> Bool {
        !isAppActive(pid) || isKeyboard(of: pid, in: key(), ofLane: laneId)
    }

    /// Whether the window that an app's keys go to, the first of `key`, is of a lane.
    func isKeyboard(of pid: pid_t, in key: [CGWindowID], ofLane laneId: String) -> Bool {
        let rows = onScreenRows(withDesktop: key.isEmpty).filter { row in
            if let key = key.first { return row.windowId == key }
            // Nobody types in a window with no size, or in an icon in the menu bar.
            return row.pid == pid && !row.frame.isEmpty
                && (row.layer < WindowLayerPolicy.menuBand || row.frame.height > WindowLayerPolicy.menuBarMaxHeight)
        }
        let ids = key.isEmpty ? rows.map(\.windowId) : [key[0]]
        guard !windows.isHeldByAnotherLane(ids + key, than: laneId) else { return false }
        // An app that does not answer can leave a held panel out of the listing.
        lazy var own = Set(windows.ownership.windows(forLane: laneId).map { CGWindowID($0.windowId) })
            .union(windows.listWindows(laneId: laneId).map(\.id))
        if windows.sharesApp(pid, onDisplayOf: laneId),
           // The desktop, below layer 0, is of no lane.
           key.isEmpty ? rows.contains(where: { $0.layer >= 0 && !own.contains($0.windowId) }) : own.isDisjoint(with: key) {
            return false
        }
        // Nobody sits at a DAEX Cloud Mac, whose main display is the lane's: only
        // another lane can lose the keyboard there.
        if windows.isPrimaryDisplayLane(laneId) { return true }
        return ids.allSatisfy { id in
            own.contains(id)
                || rows.contains { $0.windowId == id && windows.isOnDisplay(ofLane: laneId, $0.frame) }
        }
    }

    /// Whether a window that a lane does not list (`listed`), such as a popover or a menu,
    /// is of another lane, which holds the window that it belongs to. The app is asked
    /// only when it has a window of another lane on the same display. Throws when the app
    /// does not tell: the click could go to the wrong lane.
    func isOfAnotherLane(
        _ window: WindowHitCandidate, at point: CGPoint, rows: [WindowHitTest.WindowServerRow],
        laneId: String, listed: Set<CGWindowID>
    ) throws -> Bool {
        if windows.isHeldByAnotherLane([window.windowId], than: laneId) { return true }
        guard windows.sharesApp(window.pid, onDisplayOf: laneId) else { return false }
        if !windows.stalls.isStalled(pid: window.pid) {
            let ids = accessibility.windowIds(around: window, at: point, rows: rows)
            if ids == nil { windows.noteStall(pid: window.pid, during: "telling whose popover is at a point") }
            if windows.isHeldByAnotherLane(ids ?? [], than: laneId) { return true }
            if !listed.isDisjoint(with: ids ?? []) { return false }
        }
        let appName = NSRunningApplication(processIdentifier: window.pid)?.localizedName ?? "The app"
        throw DriverError(
            code: DriverErrorCode.inputLeaseRequired,
            message: "\(appName) does not tell which window the menu or panel at (\(Int(point.x)), \(Int(point.y))) belongs to, and another lane has a window of it on this display too. Try again, or ask for the lease and repeat with --real."
        )
    }

    func isAppActive(_ pid: pid_t) -> Bool {
        if let front = frontmostPid() {
            return front == pid
        }
        return NSRunningApplication(processIdentifier: pid)?.isActive == true
    }

    func isFocusedWindowInLane(
        _ focused: AXUIElement,
        laneWindows: [DesktopWindow],
        laneWindowIds: Set<CGWindowID>
    ) -> Bool {
        AXWindowBridge.windowId(of: focused).map(laneWindowIds.contains) == true
            || laneWindows.contains { window in
                windows.axWindow(for: window).map { CFEqual($0, focused) } ?? false
            }
    }

    /// Every on-screen window-server entry that can be seen, front to back.
    /// `withDesktop` adds the desktop and its icons, which are a window of Finder.
    func onScreenRows(withDesktop: Bool = false) -> [WindowHitTest.WindowServerRow] {
        Self.rows(of: windows.windowInfo(withDesktop ? .optionOnScreenOnly : [.optionOnScreenOnly, .excludeDesktopElements]))
    }

    /// An entry with no opacity covers nothing: the window server gives it no
    /// click, and an app can keep such a window over its whole screen.
    static func rows(of entries: [[String: Any]]) -> [WindowHitTest.WindowServerRow] {
        entries.compactMap { entry in
            guard (entry[kCGWindowAlpha as String] as? Double ?? 1) > 0,
                  let pid = entry[kCGWindowOwnerPID as String] as? Int32,
                  let number = entry[kCGWindowNumber as String] as? UInt32,
                  let layer = entry[kCGWindowLayer as String] as? Int,
                  let bounds = entry[kCGWindowBounds as String] as? [String: Any],
                  let frame = CGRect(dictionaryRepresentation: bounds as CFDictionary)
            else { return nil }
            return WindowHitTest.WindowServerRow(pid: pid, windowId: number, layer: layer, frame: frame)
        }
    }

    /// Parses an optional polyline `path` array (`2...Geometry.maxDragPathPoints`
    /// points, each `{x, y}`). Returns `nil` when `path` is absent/null.
    func parseDragPath(_ payload: [String: JSONValue]) throws -> [CGPoint]? {
        guard let rawValue = payload["path"], !rawValue.isNull else { return nil }
        guard let items = rawValue.arrayValue else {
            throw DriverError(
                code: DriverErrorCode.invalidArgument,
                message: "drag \"path\" must be an array of {x, y} points."
            )
        }
        guard items.count >= 2, items.count <= Geometry.maxDragPathPoints else {
            throw DriverError(
                code: DriverErrorCode.invalidArgument,
                message: "drag \"path\" needs between 2 and \(Geometry.maxDragPathPoints) points (got \(items.count))."
            )
        }
        var points: [CGPoint] = []
        points.reserveCapacity(items.count)
        for (index, item) in items.enumerated() {
            guard let obj = item.objectValue,
                  let x = obj["x"]?.doubleValue, x.isFinite,
                  let y = obj["y"]?.doubleValue, y.isFinite else {
                throw DriverError(
                    code: DriverErrorCode.invalidArgument,
                    message: "drag \"path\"[\(index)] needs finite numeric x and y coordinates."
                )
            }
            points.append(CGPoint(x: x, y: y))
        }
        return points
    }
}
