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
        let key = accessibility.keyWindowId(pid: record.pid)
        guard let windowId = record.windowId, canMoveKeyboard(of: record.pid, from: key, laneId: laneId) else { return }
        backgroundInput.makeKeyWindow(
            BackgroundInput.Target(pid: record.pid, windowId: windowId, frame: record.frame), replacing: key
        )
    }

    /// Whether a lane can move the keyboard of an app from its `key` window. In
    /// an app that is in front, a person can be typing: in a window of their own, in
    /// a menu bar panel, on the desktop, or in the window of another lane. Nobody
    /// loses the keyboard when a window of this lane has it already.
    func canMoveKeyboard(of pid: pid_t, from key: @autoclosure () -> CGWindowID?, laneId: String) -> Bool {
        guard isAppActive(pid) else { return true }
        guard let key = key() else { return false }
        return windows.listWindows(laneId: laneId).contains { $0.id == key }
    }

    func isAppActive(_ pid: pid_t) -> Bool {
        if let front = backgroundInput.frontmostPid() {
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

    /// The frames of every ADE lane display on this Mac — this helper's and
    /// any other ADE helper's, which all share one vendor id — plus `lane`.
    /// A display in a mirror set is none: while a person controls this Mac from
    /// a phone, `PhysicalScreenFit` shows their own desktop on one.
    static func adeDisplayFrames(including lane: CGRect) -> [CGRect] {
        var count: UInt32 = 0
        guard CGGetActiveDisplayList(0, nil, &count) == .success, count > 0 else { return [lane] }
        var ids = [CGDirectDisplayID](repeating: 0, count: Int(count))
        guard CGGetActiveDisplayList(count, &ids, &count) == .success else { return [lane] }
        return [lane] + ids.prefix(Int(count))
            .filter { VirtualDisplayIdentity.isADEDisplay($0) && CGDisplayIsInMirrorSet($0) == 0 }
            .map { CGDisplayBounds($0) }
    }

    /// Every on-screen window-server entry that can be seen, front to back.
    static func onScreenRows() -> [WindowHitTest.WindowServerRow] {
        rows(of: CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? [])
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
