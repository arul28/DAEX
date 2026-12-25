import CoreGraphics
import Foundation

/// Which process a real event should be handed to, from where it lands.
///
/// A `CGEvent` posted to the HID tap moves the one system cursor to the event's
/// coordinate: on the Mac that hosts the lane's display, that is the user's own
/// mouse being yanked onto a screen they cannot see, on every click. An event
/// posted to a process (`postToPid`) is delivered to that app at the same
/// coordinate and leaves the cursor where the user has it. So a click on one
/// of the lane's windows goes to that window's process; only a click on empty
/// desktop, which has no process, still goes through the HID tap.
public struct WindowHitCandidate: Equatable {
    public var pid: pid_t
    public var frame: CGRect
    public var minimized: Bool
    /// The window-server id, for a background event that must name the exact
    /// window it is for. Zero when the caller only needs the process.
    public var windowId: UInt32

    public init(pid: pid_t, frame: CGRect, minimized: Bool, windowId: UInt32 = 0) {
        self.pid = pid
        self.frame = frame
        self.minimized = minimized
        self.windowId = windowId
    }
}

public enum WindowHitTest {
    /// One window-server entry, as `CGWindowListCopyWindowInfo` reports it.
    public struct WindowServerRow: Equatable {
        public var pid: pid_t
        public var windowId: UInt32
        public var layer: Int
        public var frame: CGRect

        public init(pid: pid_t, windowId: UInt32, layer: Int, frame: CGRect) {
            self.pid = pid
            self.windowId = windowId
            self.layer = layer
            self.frame = frame
        }
    }

    /// The windows a background event may be delivered to, front to back.
    ///
    /// This is the whole "background input never reaches the user's screen"
    /// guarantee. An ordinary window must be one of the lane's own
    /// (`laneWindowIds`): one Safari process can have a user's window on the
    /// lane display too. A window above it — a context menu or popover is its
    /// own window over the one that opened it, with an id nobody listed — is
    /// admitted only for an app with a window on the lane, and only when it
    /// lies wholly on the lane's display. Nothing at the screen-saver band or
    /// above.
    public static func backgroundCandidates(
        _ rows: [WindowServerRow],
        laneWindowIds: Set<UInt32>,
        lanePids: Set<pid_t>,
        display: CGRect
    ) -> [WindowHitCandidate] {
        rows.compactMap { row in
            let admitted = row.layer == 0
                ? laneWindowIds.contains(row.windowId) && display.intersects(row.frame)
                : row.layer < 1000 && lanePids.contains(row.pid) && display.contains(row.frame)
            guard admitted else { return nil }
            return WindowHitCandidate(pid: row.pid, frame: row.frame, minimized: false, windowId: row.windowId)
        }
    }

    /// The windows of the same app in front of a window at a point. A background event
    /// for that window goes past them, because they are not of its lane.
    public static func passed(
        by window: WindowHitCandidate, at point: CGPoint, in rows: [WindowServerRow]
    ) -> Set<UInt32> {
        Set(rows.prefix { $0.windowId != window.windowId }
            .filter { $0.pid == window.pid && $0.frame.contains(point) }.map(\.windowId))
    }

    /// Where keys go: the frontmost window of the lane, or nil for none.
    public static func frontmostPid(in candidates: [WindowHitCandidate]) -> pid_t? {
        candidates.first(where: { !$0.minimized })?.pid
    }
}
