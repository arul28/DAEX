import AppKit
import ADEDesktopDriverCore

/// Keep the selected monitor and the existing login. A process-owned mirror
/// source gives that desktop the viewer's shape without persisting a mode.
/// If the helper dies, WindowServer removes its source and the mirror with it.
final class PhysicalScreenFit {
    struct Route: Equatable {
        let original: CGDirectDisplayID
        let source: CGDirectDisplayID
        let serial: UInt32

        fileprivate var ownsMirror: Bool {
            CGDisplayIsOnline(original) != 0 && CGDisplayIsOnline(source) != 0
                && VirtualDisplayIdentity.isADEDisplay(source)
                && CGDisplaySerialNumber(source) == serial
                && CGDisplayMirrorsDisplay(original) == source
        }

        var valid: Bool {
            ownsMirror && CGMainDisplayID() == source && CGDisplayIsActive(source) != 0
        }
    }

    let route: Route
    private let host: VirtualDisplayHost
    private let lane: String

    private init(host: VirtualDisplayHost, lane: String, original: CGDirectDisplayID, source: CGDirectDisplayID) {
        self.host = host
        self.lane = lane
        route = Route(original: original, source: source, serial: CGDisplaySerialNumber(source))
    }

    static func begin(host: VirtualDisplayHost, original: CGDirectDisplayID,
                      size: [String: JSONValue], allowed: () -> Bool) -> PhysicalScreenFit? {
        func eligible() -> Bool {
            original == CGMainDisplayID() && CGDisplayIsInMirrorSet(original) == 0
                && !VirtualDisplayIdentity.isADEDisplay(original) && allowed()
        }
        guard case .int(let width) = size["width"], case .int(let height) = size["height"],
              (960...1920).contains(max(width, height)), (600...1440).contains(min(width, height)),
              width.isMultiple(of: 2), height.isMultiple(of: 2),
              host.isVirtualDisplayAvailable, eligible() else { return nil }

        let lane = "screen-fit-" + UUID().uuidString
        let source: CGDirectDisplayID? = autoreleasepool {
            // One-screen mode can refuse a second virtual display. Keep the original desktop.
            guard let handle = try? host.create(laneId: lane, name: "DAEX Screen", width: width, height: height, scale: 1) else { return nil }
            return handle.mode == "virtual" ? handle.displayId : nil
        }
        guard let source else { _ = host.destroy(laneId: lane); return nil }
        let fit = PhysicalScreenFit(host: host, lane: lane, original: original, source: source)
        guard eligible(), CGDisplayIsInMirrorSet(source) == 0,
              VirtualDisplayIdentity.isADEDisplay(source), fit.route.serial != 0, CGDisplaySerialNumber(source) == fit.route.serial,
              fit.configure(source: source) else { fit.restore(); return nil }

        // AppKit's screen list can lag the CoreGraphics transaction.
        func ready() -> Bool {
            fit.route.valid && CGDisplayBounds(source).size == CGSize(width: width, height: height)
                && screenPresent(source)
        }
        RunLoopPump.wait(until: ready, timeout: 1.5)
        guard ready(), allowed() else { fit.restore(); return nil }
        return fit
    }

    static func screenPresent(_ id: CGDirectDisplayID) -> Bool {
        NSScreen.screens.contains {
            ($0.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value == id
        }
    }

    private func configure(source: CGDirectDisplayID) -> Bool {
        var config: CGDisplayConfigRef?
        guard CGBeginDisplayConfiguration(&config) == .success, let config else { return false }
        // Without the origin change a different attached monitor can become primary.
        guard CGConfigureDisplayMirrorOfDisplay(config, route.original, source) == .success,
              source == kCGNullDirectDisplay || CGConfigureDisplayOrigin(config, source, 0, 0) == .success
        else { CGCancelDisplayConfiguration(config); return false }
        return CGCompleteDisplayConfiguration(config, .forAppOnly) == .success
    }

    func restore() {
        if route.ownsMirror { _ = configure(source: kCGNullDirectDisplay) }
        _ = host.destroy(laneId: lane)
        RunLoopPump.wait(until: {
            CGDisplayIsOnline(self.route.source) == 0 && Self.screenPresent(self.route.original)
        }, timeout: 1.5)
    }
}
