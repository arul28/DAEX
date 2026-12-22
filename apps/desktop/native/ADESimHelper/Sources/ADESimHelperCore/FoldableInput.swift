import Foundation
import CoreDeviceShim

/// Touch and key input for a foldable simulator (the iPhone Duo).
///
/// The Duo's legacy Indigo inner-screen target is disconnected, and sending to
/// it can abort the guest's `backboardd`. Input therefore goes through
/// CoreDevice's Universal HID digitizer, to touchscreen service `0x100 +
/// screenID` (`0x101` cover, `0x103` inner), with the keyboard service opened
/// alongside because opening it is what starts guest HID delivery. The
/// transport is the vendored serve-sim shim (`SSCoreDeviceSendTouches`,
/// `SSCoreDeviceSendKey`); this type is ADE's use of it.
///
/// Coordinates are fractions of the panel in its native orientation, which is
/// the orientation the captured framebuffer is in, so a point normalized
/// against the streamed frame needs no rotation.
actor FoldableInput {
    private let queue = DispatchSerialQueue(label: "com.ade.sim-helper.foldable-hid", qos: .userInteractive)
    nonisolated var unownedExecutor: UnownedSerialExecutor { queue.asUnownedSerialExecutor() }

    enum InputError: Error, LocalizedError {
        case unavailable(String)
        var errorDescription: String? {
            switch self {
            case let .unavailable(reason): return reason
            }
        }
    }

    private let udid: String
    private var digitizer: CoreDeviceCapabilityObject?
    private var keyboard: CoreDeviceCapabilityObject?
    /// The service a gesture started on, kept until its touch-up so a fold
    /// mid-drag cannot split one gesture across two panels.
    private var gestureService: UInt32?
    /// Active down contacts with stable HID identities across 2 -> 1 lifts and
    /// subsequent moves so UIKit never sees finger identities swap mid-gesture.
    private var activeContacts: [(id: UInt8, point: CGPoint)] = []

    init(udid: String) {
        self.udid = udid
    }

    func setup() async throws {
        guard digitizer == nil else { return }
        guard SSCoreDeviceDigitizerAvailable() else {
            throw InputError.unavailable("This Xcode's CoreDevice has no touch transport for foldable simulators.")
        }
        guard SSCoreDeviceKeyboardAvailable() else {
            throw InputError.unavailable("This Xcode's CoreDevice has no keyboard transport for foldable simulators.")
        }
        let udid = self.udid
        let services = try await CoreDeviceHIDServices.open(
            digitizer: {
                try await CoreDeviceBridge.shared.capability(
                    udid: udid,
                    metadataSymbol: "$s10CoreDevice29UniversalHIDServiceCapabilityVN",
                    witnessSymbol: "$s10CoreDevice29UniversalHIDServiceCapabilityVAA0bE0AAWP"
                )
            },
            keyboard: {
                try await CoreDeviceBridge.shared.capability(
                    udid: udid,
                    metadataSymbol: "$s10CoreDevice21KeyboardHIDCapabilityVN",
                    witnessSymbol: "$s10CoreDevice21KeyboardHIDCapabilityVAA0B10CapabilityAAWP"
                )
            }
        )
        digitizer = services.digitizer
        keyboard = services.keyboard
    }

    /// Points are 0…1 of the panel. `edge` is a `ScreenEdge` raw value, the same
    /// one from a gesture's begin to its end. `timestamp` is when the finger was
    /// there, in Mach absolute ticks; 0 is now. `liftedPoints` are contacts that
    /// leave the glass in this report while `points` stay on it.
    func touch(
        phase: TouchPhase,
        screenID: UInt32,
        points: [CGPoint],
        edge: UInt32 = 0,
        timestamp: UInt64 = 0,
        liftedPoints: [CGPoint] = []
    ) async throws {
        try await setup()
        guard let digitizer else { return }
        if phase == .begin || gestureService == nil { gestureService = 0x100 + screenID }
        let service = gestureService ?? (0x100 + screenID)
        let resolved = Self.resolveContacts(
            phase: phase,
            active: activeContacts,
            points: points,
            liftedPoints: liftedPoints
        )
        let sent = resolved.contacts.withUnsafeBufferPointer { contactsBuf in
            resolved.identities.withUnsafeBufferPointer { idsBuf in
                SSCoreDeviceSendTouchesAt(
                    digitizer.storage,
                    service,
                    contactsBuf.baseAddress,
                    idsBuf.baseAddress,
                    UInt8(contactsBuf.count),
                    resolved.touchingMask,
                    edge,
                    timestamp
                )
            }
        }
        activeContacts = resolved.nextActive
        if phase == .end { gestureService = nil }
        if !sent { fputs("[hid] CoreDevice touch delivery failed for service \(service)\n", stderr) }
    }

    static func resolveContacts(
        phase: TouchPhase,
        active: [(id: UInt8, point: CGPoint)],
        points: [CGPoint],
        liftedPoints: [CGPoint]
    ) -> (
        contacts: [SSCoreDeviceTouch],
        identities: [UInt8],
        touchingMask: UInt8,
        nextActive: [(id: UInt8, point: CGPoint)]
    ) {
        func distSq(_ lhs: CGPoint, _ rhs: CGPoint) -> CGFloat {
            let dx = lhs.x - rhs.x
            let dy = lhs.y - rhs.y
            return dx * dx + dy * dy
        }
        func nextUnusedID(used: Set<UInt8>) -> UInt8 {
            var candidate: UInt8 = 1
            while used.contains(candidate) && candidate < UInt8.max { candidate &+= 1 }
            return candidate
        }

        var usedIDs = Set<UInt8>()
        var down: [(id: UInt8, point: CGPoint)] = []
        var up: [(id: UInt8, point: CGPoint)] = []

        if phase == .begin || active.isEmpty {
            for (idx, pt) in points.enumerated() {
                let id = UInt8(idx + 1)
                usedIDs.insert(id)
                down.append((id, pt))
            }
            for pt in liftedPoints {
                let id = nextUnusedID(used: usedIDs)
                usedIDs.insert(id)
                up.append((id, pt))
            }
        } else {
            var pool = active
            if points.count == 2, pool.count == 2 {
                let straight = distSq(pool[0].point, points[0]) + distSq(pool[1].point, points[1])
                let swapped = distSq(pool[0].point, points[1]) + distSq(pool[1].point, points[0])
                if straight <= swapped {
                    down = [(pool[0].id, points[0]), (pool[1].id, points[1])]
                } else {
                    down = [(pool[1].id, points[0]), (pool[0].id, points[1])]
                }
                for entry in down { usedIDs.insert(entry.id) }
                pool.removeAll()
            } else if points.count == 2, pool.count == 1 {
                let keepFirst = distSq(pool[0].point, points[0]) <= distSq(pool[0].point, points[1])
                let keptID = pool[0].id
                usedIDs.insert(keptID)
                let addedID = nextUnusedID(used: usedIDs)
                usedIDs.insert(addedID)
                down = keepFirst
                    ? [(keptID, points[0]), (addedID, points[1])]
                    : [(addedID, points[0]), (keptID, points[1])]
                pool.removeAll()
            } else {
                for pt in points {
                    if let nearest = pool.indices.min(by: { distSq(pool[$0].point, pt) < distSq(pool[$1].point, pt) }) {
                        let matched = pool.remove(at: nearest)
                        usedIDs.insert(matched.id)
                        down.append((matched.id, pt))
                    } else {
                        let id = nextUnusedID(used: usedIDs)
                        usedIDs.insert(id)
                        down.append((id, pt))
                    }
                }
            }
            for pt in liftedPoints {
                if let nearest = pool.indices.min(by: { distSq(pool[$0].point, pt) < distSq(pool[$1].point, pt) }) {
                    let matched = pool.remove(at: nearest)
                    usedIDs.insert(matched.id)
                    up.append((matched.id, pt))
                } else {
                    let id = nextUnusedID(used: usedIDs)
                    usedIDs.insert(id)
                    up.append((id, pt))
                }
            }
        }

        let combined = down + up
        let contacts = combined.map { SSCoreDeviceTouch(x: Double($0.point.x), y: Double($0.point.y)) }
        let identities = combined.map(\.id)
        let touchingMask: UInt8 = phase == .end ? 0 : UInt8(truncatingIfNeeded: (1 << down.count) - 1)
        let nextActive = phase == .end ? [] : down
        return (contacts, identities, touchingMask, nextActive)
    }

    func key(usage: UInt32, down: Bool) async throws {
        try await setup()
        guard let keyboard else { return }
        if !SSCoreDeviceSendKey(keyboard.storage, usage, down) {
            fputs("[hid] CoreDevice key delivery failed for usage \(usage)\n", stderr)
        }
    }
}
