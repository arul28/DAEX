import Foundation

/// Each device's live hinge and live finger, reachable from the control
/// channel's thread without waiting for an actor.
///
/// Live input is worth nothing late, so it skips the per-device command chain:
/// a line is handed to its device's servo or player and the reader moves on.
/// Both keep their own order and do their own waiting.
final class LiveInput: @unchecked Sendable {
    private let lock = NSLock()
    private var servos: [String: HingeServo] = [:]
    private var players: [String: LiveTouchPlayer] = [:]
    private var sessions: [String: DeviceSession] = [:]

    func registerSession(_ session: DeviceSession, for udid: String) {
        lock.withLock { sessions[udid] = session }
    }

    func session(for udid: String) -> DeviceSession? {
        lock.withLock { sessions[udid] }
    }

    func servo(for udid: String, make: () -> HingeServo) -> HingeServo {
        lock.withLock {
            if let existing = servos[udid] { return existing }
            let created = make()
            servos[udid] = created
            return created
        }
    }

    func player(for udid: String, make: () -> LiveTouchPlayer) -> LiveTouchPlayer {
        lock.withLock {
            if let existing = players[udid] { return existing }
            let created = make()
            players[udid] = created
            return created
        }
    }

    func existingServo(for udid: String) -> HingeServo? { lock.withLock { servos[udid] } }

    /// Lift the finger, stop the hinge and forget both. Does not wait for the
    /// lift: a device on its way down may never take it.
    func remove(udid: String) async {
        let (servo, player) = lock.withLock {
            sessions.removeValue(forKey: udid)
            return (servos.removeValue(forKey: udid), players.removeValue(forKey: udid))
        }
        await player?.stop()
        await servo?.stop()
    }

    /// Before the process goes away, so every finger is off the glass.
    func removeAll() async {
        let (servos, players) = lock.withLock {
            defer { self.servos = [:]; self.players = [:]; self.sessions = [:] }
            return (Array(self.servos.values), Array(self.players.values))
        }
        for player in players { await player.stop() }
        for servo in servos { await servo.stop() }
        for player in players { await player.finished() }
    }
}
