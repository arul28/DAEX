/// A mouse button a person is holding down on a lane's display, across
/// requests.
///
/// `drag` presses, moves and releases inside one request. A person on a phone
/// drags over many: `mouseDown`, then the pointer's `move`s, then `mouseUp`.
/// Between them the window server believes the button is down, so the driver
/// has to remember it — to post `mouseDragged` instead of `mouseMoved`, and to
/// lift it whenever that person can no longer lift it themselves (the lease is
/// cleared or handed on, an atomic click or drag starts, nothing has arrived
/// for a while).
///
/// No AppKit here, for the same reason `InputLease` has none: the rules that
/// keep a button from staying down are the part that must be tested.

import Foundation

public struct HeldPointerButton: Equatable, Sendable {
    public enum Button: String, Sendable {
        case left
        case right
    }

    public let laneId: String
    public let holderId: String
    public let button: Button
    /// Wire modifier names held with the button (`cmd`, `shift`, …).
    public let modifiers: [String]
    public var lastActivity: Date

    public init(laneId: String, holderId: String, button: Button, modifiers: [String], lastActivity: Date) {
        self.laneId = laneId
        self.holderId = holderId
        self.button = button
        self.modifiers = modifiers
        self.lastActivity = lastActivity
    }
}

public final class HeldPointerButtons: @unchecked Sendable {
    /// A hold with no event for this long is lifted by the driver. Nobody
    /// holds a drag perfectly still this long; a phone that vanished without
    /// closing its socket does.
    public static let idleRelease: TimeInterval = 10

    private var byLane: [String: HeldPointerButton] = [:]
    private let lock = NSLock()

    public init() {}

    /// Records a new hold. Returns the hold it replaces, which the caller
    /// must lift first: a lane never has two buttons down at once.
    @discardableResult
    public func press(_ hold: HeldPointerButton) -> HeldPointerButton? {
        lock.lock()
        defer { lock.unlock() }
        let previous = byLane[hold.laneId]
        byLane[hold.laneId] = hold
        return previous
    }

    public var isEmpty: Bool {
        lock.lock()
        defer { lock.unlock() }
        return byLane.isEmpty
    }

    public func held(laneId: String) -> HeldPointerButton? {
        lock.lock()
        defer { lock.unlock() }
        return byLane[laneId]
    }

    /// The hold a pointer move from this holder continues, with its activity
    /// refreshed. Nil when nothing is held, or another holder holds it.
    public func continuing(laneId: String, holderId: String?, now: Date = Date()) -> HeldPointerButton? {
        lock.lock()
        defer { lock.unlock() }
        guard var hold = byLane[laneId], let holderId, hold.holderId == holderId else { return nil }
        hold.lastActivity = now
        byLane[laneId] = hold
        return hold
    }

    /// Forgets the lane's hold and returns it, for the caller to lift.
    @discardableResult
    public func release(laneId: String) -> HeldPointerButton? {
        lock.lock()
        defer { lock.unlock() }
        return byLane.removeValue(forKey: laneId)
    }

    /// Forgets the lane's hold unless `holderId` still holds the lease. For a
    /// lease that was set to a new holder or cleared.
    @discardableResult
    public func releaseUnlessHeldBy(laneId: String, holderId: String?) -> HeldPointerButton? {
        lock.lock()
        defer { lock.unlock() }
        guard let hold = byLane[laneId], hold.holderId != holderId else { return nil }
        return byLane.removeValue(forKey: laneId)
    }

    /// Forgets and returns every hold idle past `idleRelease`.
    public func expired(now: Date = Date()) -> [HeldPointerButton] {
        lock.lock()
        defer { lock.unlock() }
        let stale = byLane.values.filter { now.timeIntervalSince($0.lastActivity) >= Self.idleRelease }
        for hold in stale { byLane.removeValue(forKey: hold.laneId) }
        return stale
    }
}
