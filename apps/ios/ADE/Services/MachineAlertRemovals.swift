import Foundation

/// Takes this phone off the alert list of a computer it no longer uses.
///
/// Each computer has its own list of phones on the push relay, and only that
/// computer can edit it. A computer removed here is often off or out of reach,
/// so asking it to drop this phone reached nobody and its alerts kept coming.
/// The phone now tells the relay itself, with its push token as the proof, and
/// tries again on each launch and foreground until the relay answers.
@MainActor
final class MachineAlertRemovals {
  static let shared = MachineAlertRemovals()

  private struct State: Codable {
    /// Saved pairing key to that computer's key on the push relay.
    var registered: [String: String] = [:]
    /// Relay keys this phone still has to leave, and when it removed them.
    var pending: [String: Date] = [:]
  }

  private static let defaultsKey = "ade.push.machineAlertRemovals.v1"
  /// The relay drops a registration nobody refreshed for this long.
  private static let relayRetention: TimeInterval = 120 * 24 * 60 * 60

  private var state: State {
    didSet { UserDefaults.standard.set(try? JSONEncoder().encode(state), forKey: Self.defaultsKey) }
  }
  private var sending: [String: Task<Void, Never>] = [:]
  private var leftAt: [String: Date] = [:]

  private init() {
    state = UserDefaults.standard.data(forKey: Self.defaultsKey)
      .flatMap { try? JSONDecoder().decode(State.self, from: $0) } ?? State()
  }

  var hasPending: Bool { !state.pending.isEmpty }

  /// Whether this phone can leave the computer without its help. False for a
  /// computer on a version that does not report its relay key.
  func canLeave(machineKey: String) -> Bool { state.registered[machineKey] != nil }

  /// The computer took this phone's registration, which was sent at `start`.
  /// Returns true when an earlier removal reached the relay after `start` and
  /// may have undone it: register once more.
  func noteRegistered(machineKey: String, relayMachineKey: String, since start: Date) async -> Bool {
    var next = state
    next.registered = next.registered.filter { $0.value != relayMachineKey }
    next.registered[machineKey] = relayMachineKey
    next.pending[relayMachineKey] = nil
    state = next
    await sending[relayMachineKey]?.value
    return leftAt[relayMachineKey].map { $0 >= start } ?? false
  }

  /// This phone dropped its pairing with a computer.
  func noteRemoved(machineKeys: [String]) {
    var next = state
    for key in machineKeys {
      guard let relayMachineKey = next.registered.removeValue(forKey: key) else { continue }
      next.pending[relayMachineKey] = Date()
    }
    if next.registered.count != state.registered.count { state = next }
  }

  func sendPending(apnsToken: String) {
    let expired = state.pending.filter { Date().timeIntervalSince($0.value) > Self.relayRetention }
    for key in expired.keys { state.pending[key] = nil }
    guard let baseURL = AccountConfig.attentionRelayBaseURL else { return }
    for relayMachineKey in state.pending.keys where sending[relayMachineKey] == nil {
      sending[relayMachineKey] = Task {
        let left = await Self.leave(baseURL: baseURL, relayMachineKey: relayMachineKey, apnsToken: apnsToken)
        if left {
          leftAt[relayMachineKey] = Date()
          state.pending[relayMachineKey] = nil
        }
        sending[relayMachineKey] = nil
      }
    }
  }

  /// False when the relay did not confirm it: unreachable, busy, or older than
  /// this route. The removal then stays pending.
  private static func leave(baseURL: URL, relayMachineKey: String, apnsToken: String) async -> Bool {
    var request = URLRequest(
      url: baseURL.appendingPathComponent("machines").appendingPathComponent(relayMachineKey).appendingPathComponent("leave"),
      timeoutInterval: 15
    )
    request.httpMethod = "POST"
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.httpBody = try? JSONEncoder().encode(["apnsToken": apnsToken])
    guard let (_, response) = try? await URLSession.shared.data(for: request) else { return false }
    return (response as? HTTPURLResponse)?.statusCode == 200
  }
}
