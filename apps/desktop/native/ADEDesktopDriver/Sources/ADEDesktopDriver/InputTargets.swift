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
        let visible = laneWindows.filter { !$0.minimized }
        if let openSavePanel = visible.last(where: { WindowLayerPolicy.isOpenSavePanelService(bundleId: $0.bundleId) }) {
            return openSavePanel
        }
        return visible.last {
            $0.layer >= WindowLayerPolicy.modalPanel
                || $0.sheetOf != nil
        } ?? laneWindows.first
    }

    /// The element's window becomes its app's key window, unless another window
    /// must keep the keyboard.
    func makeKeyWindow(of record: ObservedElement, laneId: String) {
        // One read: the window that loses the keyboard is the one that was asked about.
        let key = accessibility.keyWindowIds(pid: record.pid)
        guard let windowId = record.windowId, canMoveKeyboard(of: record.pid, from: key, laneId: laneId) else { return }
        backgroundInput.makeKeyWindow(
            BackgroundInput.Target(pid: record.pid, windowId: windowId, frame: record.frame), replacing: key.first
        )
    }

    /// Whether a lane can move the keyboard of an app from its key window, the first of
    /// `key`, whose others are the windows that it belongs to (`keyWindowIds`): every
    /// pointer event and text of a lane that needs no lease asks this. In an app
    /// that is in front, a person can be typing: in a window of their own, in a
    /// menu bar panel, on the desktop, or in the window of another lane. Nobody
    /// loses the keyboard when a window of this lane has it already. An app that
    /// names no key window can have it in any window, so each must be the lane's.
    func canMoveKeyboard(of pid: pid_t, from key: @autoclosure () -> [CGWindowID], laneId: String) -> Bool {
        guard isAppActive(pid) else { return true }
        let key = key()
        let rows = onScreenRows(withDesktop: key.isEmpty).filter { row in
            if let key = key.first { return row.windowId == key }
            // Nobody types in a window with no size, or in an icon in the menu bar.
            return row.pid == pid && !row.frame.isEmpty
                && (row.layer < WindowLayerPolicy.menuBand || row.frame.height > WindowLayerPolicy.menuBarMaxHeight)
        }
        let ids = key.isEmpty ? rows.map(\.windowId) : [key[0]]
        guard !windows.isHeldByAnotherLane(ids + key, than: laneId) else { return false }
        // Nobody sits at a DAEX Cloud Mac, whose main display is the lane's: only
        // another lane can lose the keyboard there.
        if windows.isPrimaryDisplayLane(laneId) { return true }
        let listed = Set(windows.listWindows(laneId: laneId).map(\.id))
        return ids.allSatisfy { id in
            listed.contains(id)
                || rows.contains { $0.windowId == id && windows.isOnDisplay(ofLane: laneId, $0.frame) }
        }
    }

    /// Whether a window that a lane does not list, such as a popover or a menu, is of
    /// another lane, which holds the window that it belongs to. Nil when the app does not
    /// tell. Only an app with a window of another lane is asked.
    func isOfAnotherLane(
        _ window: WindowHitCandidate, at point: CGPoint, rows: [WindowHitTest.WindowServerRow], laneId: String
    ) -> Bool? {
        guard windows.windowHolds(ofApp: window.pid).contains(where: { $0.laneId != laneId }) else { return false }
        if windows.isHeldByAnotherLane([window.windowId], than: laneId) { return true }
        guard !windows.stalls.isStalled(pid: window.pid) else { return nil }
        guard let ids = accessibility.windowIds(around: window, at: point) else {
            windows.noteStall(pid: window.pid, during: "telling whose popover is at a point")
            return nil
        }
        // What a window in front of this one belongs to says nothing about this one.
        guard ids.contains(window.windowId)
                || WindowHitTest.passed(by: window, at: point, in: rows).isDisjoint(with: ids) else { return nil }
        return windows.isHeldByAnotherLane(ids, than: laneId)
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
