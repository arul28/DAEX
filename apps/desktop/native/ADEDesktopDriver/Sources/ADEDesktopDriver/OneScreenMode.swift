/// The macOS state in which only one virtual display can live.
///
/// While someone views this Mac with high-performance Screen Sharing, the
/// window server is in its "exclusive" display mode. Measured on macOS 27:
///
/// - It keeps one virtual display. When a second one comes up, it disconnects
///   the first ("Disconnecting display 61 due to exclusive display"). The
///   owner is not told: no termination handler runs, and the display answers
///   with 1x1 bounds.
/// - It does not process the removal of a display. A display whose owner let
///   go of it, or exited, stays in the display list.
/// - It refuses a new display with the serial of such a leftover ("no
///   displayID available"), so `VirtualDisplayHost` then takes a new serial.
///
/// So before a helper creates a display in this mode, it has to know whether
/// another lane's display is in use, in this process or in another DAEX
/// helper. The display list cannot tell (leftovers stay in it), so each helper
/// holds a file lock for each display it owns. The kernel drops the lock when
/// the helper exits, whatever the reason.

import CoreGraphics
import Foundation

enum OneScreenMode {
    /// The vendor of the display that high-performance Screen Sharing adds:
    /// "appl", least significant byte first.
    static let screenSharingVendorID: UInt32 = 0x6161_706C

    static var isActive: Bool {
        onlineDisplays().contains { CGDisplayVendorNumber($0) == screenSharingVendorID }
    }

    static func onlineDisplays() -> [CGDirectDisplayID] {
        var count: UInt32 = 0
        guard CGGetOnlineDisplayList(0, nil, &count) == .success, count > 0 else { return [] }
        var ids = [CGDirectDisplayID](repeating: 0, count: Int(count))
        guard CGGetOnlineDisplayList(count, &ids, &count) == .success else { return [] }
        return Array(ids.prefix(Int(count)))
    }

    static let screenInUseMessage =
        "This Mac can show only one private screen now, because someone views this Mac with "
        + "high-performance Screen Sharing. Another lane or scout uses that screen. "
        + "Use the browser if the work is on a website, or try again when the other screen stops. "
        + "To get more screens, set Screen Sharing to Standard or disconnect it."

    static let refusedMessage =
        "macOS did not start a private screen. Someone views this Mac with high-performance Screen Sharing, "
        + "which limits private screens. Try again, or use the browser if the work is on a website. "
        + "If it fails again, set Screen Sharing to Standard or disconnect it."
}

/// Says to every DAEX helper of this user which virtual displays are in use.
final class LaneDisplayClaims {
    private let directory: URL
    private var descriptors: [CGDirectDisplayID: Int32] = [:]

    init(directory: URL = FileManager.default.temporaryDirectory.appendingPathComponent("daex-lane-displays")) {
        self.directory = directory
    }

    func claim(_ displayId: CGDirectDisplayID) {
        guard descriptors[displayId] == nil else { return }
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let descriptor = open(path(displayId), O_CREAT | O_RDWR | O_CLOEXEC, 0o600)
        guard descriptor >= 0 else { return }
        guard flock(descriptor, LOCK_EX | LOCK_NB) == 0 else {
            close(descriptor)
            return
        }
        descriptors[displayId] = descriptor
    }

    func release(_ displayId: CGDirectDisplayID) {
        guard let descriptor = descriptors.removeValue(forKey: displayId) else { return }
        unlink(path(displayId))
        close(descriptor)
    }

    /// True when a running helper, this one or another, owns the display.
    func isClaimed(_ displayId: CGDirectDisplayID) -> Bool {
        let descriptor = open(path(displayId), O_RDWR | O_CLOEXEC)
        guard descriptor >= 0 else { return false }
        defer { close(descriptor) }
        return flock(descriptor, LOCK_SH | LOCK_NB) != 0
    }

    private func path(_ displayId: CGDirectDisplayID) -> String {
        directory.appendingPathComponent(String(displayId)).path
    }
}
