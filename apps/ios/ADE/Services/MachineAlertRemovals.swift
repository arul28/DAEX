import Foundation

/// Takes this phone off the alert list of a computer it no longer uses.
///
/// Each computer has its own list of phones on a push relay, and only that
/// computer could edit it. A computer removed here is often off or out of
/// reach, so asking it to drop this phone reached nobody and its alerts kept
/// coming. The phone now tells the relay itself, with its push token as the
/// proof, and tries again on each launch and foreground until the relay answers.
@MainActor
final class MachineAlertRemovals {
  static let shared = MachineAlertRemovals()

  private struct Registration: Codable {
    var relayMachineKey: String
    /// The relay the computer uses. Not always this app's own: a computer can
    /// be pointed at another one, and this app's relay would answer "done".
    var relayURL: URL
    /// When this phone last asked the computer to register it.
    var sentAt: Date
  }

  private struct Removal: Codable, Equatable {
    var relayURL: URL
    var removedAt: Date
    /// Until then the computer may still be passing on a registration this
    /// phone sent before the removal, which would put the phone back.
    var registrationMayLandUntil: Date
  }

  private struct State: Codable {
    /// By saved pairing key.
    var registered: [String: Registration] = [:]
    /// What this phone still has to leave, by the computer's relay key.
    var pending: [String: Removal] = [:]
  }

  private static let defaultsKey = "ade.push.machineAlertRemovals.v1"
  /// The relay drops a registration nobody refreshed for this long.
  private static let relayRetention: TimeInterval = 120 * 24 * 60 * 60
  /// Longer than a computer keeps trying to pass on one registration: two relay
  /// requests of up to a minute each.
  private static let registrationLandingTime: TimeInterval = 3 * 60

  private var state: State {
    didSet { UserDefaults.standard.set(try? JSONEncoder().encode(state), forKey: Self.defaultsKey) }
  }
  private var sending: [String: Task<Void, Never>] = [:]
  private var leftAt: [String: Date] = [:]
  private var removedAt: [String: Date] = [:]

  private init() {
    state = UserDefaults.standard.data(forKey: Self.defaultsKey)
      .flatMap { try? JSONDecoder().decode(State.self, from: $0) } ?? State()
  }

  var hasPending: Bool { !state.pending.isEmpty }

  /// Whether this phone can leave the computer without its help. False for a
  /// computer on a version that does not report its relay key, and for one that
  /// never got this phone's push token, which is the proof the relay asks for.
  func canLeave(machineKey: String) -> Bool { state.registered[machineKey] != nil }

  /// This phone is about to ask the computer to register it. Noted before the
  /// answer, which a removal in between can lose.
  func noteRegistering(machineKey: String) {
    state.registered[machineKey]?.sentAt = Date()
  }

  /// The computer took this phone's registration, which was sent at `start`.
  /// Returns true when a removal overtook it: register once more, with the
  /// computers this phone has now.
  func noteRegistered(
    machineKey: String,
    relayMachineKey: String,
    relayURL: URL,
    since start: Date,
    sentPushToken: Bool
  ) async -> Bool {
    if let removed = removedAt[machineKey], removed >= start {
      state.pending[relayMachineKey] = Removal(
        relayURL: relayURL,
        removedAt: removed,
        registrationMayLandUntil: start.addingTimeInterval(Self.registrationLandingTime)
      )
      return true
    }
    var next = state
    // The relay keeps a token it already has when a registration carries none.
    let relayHasPushToken = sentPushToken || next.pending[relayMachineKey] != nil
      || next.registered.values.contains { $0.relayMachineKey == relayMachineKey }
    next.registered = next.registered.filter { $0.value.relayMachineKey != relayMachineKey }
    next.registered[machineKey] = relayHasPushToken
      ? Registration(relayMachineKey: relayMachineKey, relayURL: relayURL, sentAt: start) : nil
    next.pending[relayMachineKey] = nil
    state = next
    await sending[relayMachineKey]?.value
    return leftAt[relayMachineKey].map { $0 >= start } ?? false
  }

  /// This phone dropped its pairing with a computer.
  func noteRemoved(machineKeys: [String]) {
    let now = Date()
    var next = state
    for key in machineKeys {
      removedAt[key] = now
      guard let registration = next.registered.removeValue(forKey: key) else { continue }
      next.pending[registration.relayMachineKey] = Removal(
        relayURL: registration.relayURL,
        removedAt: now,
        registrationMayLandUntil: registration.sentAt.addingTimeInterval(Self.registrationLandingTime)
      )
    }
    if next.registered.count != state.registered.count { state = next }
  }

  func sendPending(apnsToken: String) {
    let expired = state.pending.filter { Date().timeIntervalSince($0.value.removedAt) > Self.relayRetention }
    for key in expired.keys { state.pending[key] = nil }
    for (relayMachineKey, removal) in state.pending where sending[relayMachineKey] == nil {
      sending[relayMachineKey] = Task {
        let startedAt = Date()
        let left = await Self.leave(removal, relayMachineKey: relayMachineKey, apnsToken: apnsToken)
        sending[relayMachineKey] = nil
        guard left else { return }
        leftAt[relayMachineKey] = Date()
        // Gone: the phone registered with this computer again meanwhile.
        guard let current = state.pending[relayMachineKey] else { return }
        // A later removal was not what this request asked for.
        guard current == removal else { return sendPending(apnsToken: apnsToken) }
        if startedAt >= removal.registrationMayLandUntil {
          state.pending[relayMachineKey] = nil
        } else {
          sendPending(apnsToken: apnsToken, at: removal.registrationMayLandUntil)
        }
      }
    }
  }

  /// A launch or foreground sends it too, when the app does not live that long.
  private func sendPending(apnsToken: String, at date: Date) {
    Task {
      try? await Task.sleep(for: .seconds(max(0, date.timeIntervalSinceNow)))
      sendPending(apnsToken: apnsToken)
    }
  }

  /// False when the relay did not confirm it: unreachable, busy, or older than
  /// this route. The removal then stays pending.
  private static func leave(_ removal: Removal, relayMachineKey: String, apnsToken: String) async -> Bool {
    var request = URLRequest(
      url: removal.relayURL.appendingPathComponent("machines").appendingPathComponent(relayMachineKey)
        .appendingPathComponent("leave"),
      timeoutInterval: 15
    )
    request.httpMethod = "POST"
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.httpBody = try? JSONEncoder().encode(["apnsToken": apnsToken])
    guard let (_, response) = try? await URLSession.shared.data(for: request) else { return false }
    return (response as? HTTPURLResponse)?.statusCode == 200
  }
}
