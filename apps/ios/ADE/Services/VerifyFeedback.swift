import Foundation
import os

private let verifyFeedbackLog = Logger(subsystem: "com.ade.ios", category: "verify")

extension CloudServerClient {
  /// Says a bug DAEX Verify reported is intended, or takes that back. The
  /// account whose review it is can answer; another one gets a 404.
  func verifyFeedback(_ finding: PrVerifyFindingRef, intended: Bool) async throws {
    guard ADEDeepLinkURLParsing.isVerifyId(finding.runId), ADEDeepLinkURLParsing.isVerifyId(finding.findingId) else {
      throw Failure.unreadable
    }
    let feedback: Any = intended ? "intended_behavior" : NSNull()
    _ = try await send(
      "POST",
      "cloud/verify/runs/\(finding.runId)/findings/\(finding.findingId)/feedback",
      body: try JSONSerialization.data(withJSONObject: ["feedback": feedback])
    )
  }

  /// The bugs of a review that this account marked as intended.
  func verifyIntendedFindings(runId: String) async throws -> Set<PrVerifyFindingRef> {
    guard ADEDeepLinkURLParsing.isVerifyId(runId) else { throw Failure.unreadable }
    struct Run: Decodable {
      struct Finding: Decodable {
        let id: String
        let feedback: String?
      }
      let findings: [Finding]
    }
    let data = try await send("GET", "cloud/verify/runs/\(runId)")
    guard let run = try? JSONDecoder().decode(Run.self, from: data) else { throw Failure.unreadable }
    return Set(run.findings.filter { $0.feedback == "intended_behavior" }.map { PrVerifyFindingRef(runId: runId, findingId: $0.id) })
  }
}

/// The answers given on this phone to what Verify reported. It outlives the
/// card, which a list rebuilds as it scrolls.
@MainActor
final class VerifyFeedbackStore: ObservableObject {
  static let shared = VerifyFeedbackStore(
    send: { try await client().verifyFeedback($0, intended: $1) },
    read: { try await client().verifyIntendedFindings(runId: $0) }
  )

  private static func client() async throws -> CloudServerClient {
    guard let client = await SyncService.shared?.cloudServerClient() else { throw CloudServerClient.Failure.unauthorized }
    return client
  }

  private let send: (PrVerifyFindingRef, Bool) async throws -> Void
  private let read: (String) async throws -> Set<PrVerifyFindingRef>
  @Published private(set) var intended: Set<PrVerifyFindingRef> = []
  @Published private(set) var sending: Set<PrVerifyFindingRef> = []
  @Published private(set) var errors: [PrVerifyFindingRef: String] = [:]

  /// Counts the accounts: an answer still on its way for the last one is dropped.
  private var account = 0
  /// Reviews whose saved answers are read, and bugs answered here since.
  private var restored: Set<String> = []
  private var answered: Set<PrVerifyFindingRef> = []

  init(
    send: @escaping (PrVerifyFindingRef, Bool) async throws -> Void,
    read: @escaping (String) async throws -> Set<PrVerifyFindingRef>
  ) {
    self.send = send
    self.read = read
  }

  /// Shows what was answered earlier or on another device. Once for each review;
  /// a read that fails is tried again the next time one of its bugs is opened.
  func restore(runId: String) async {
    guard restored.insert(runId).inserted else { return }
    let reader = account
    do {
      let saved = try await read(runId)
      guard reader == account else { return }
      intended.formUnion(saved.subtracting(answered).subtracting(sending))
    } catch {
      // Another account's review never has an answer to show: do not ask again.
      if reader == account, error as? CloudServerClient.Failure != .noAccess { restored.remove(runId) }
      verifyFeedbackLog.warning("Could not read saved Verify answers: \(String(describing: error), privacy: .private)")
    }
  }

  /// The answers are the signed-in account's.
  func reset() {
    account += 1
    intended = []
    sending = []
    errors = [:]
    restored = []
    answered = []
  }

  /// Shows the answer at once and takes it back when the server did not get it.
  func setIntended(_ value: Bool, for finding: PrVerifyFindingRef) async {
    guard !sending.contains(finding), intended.contains(finding) != value else { return }
    show(value, for: finding)
    errors[finding] = nil
    sending.insert(finding)
    let sender = account
    var failure: Error?
    do { try await send(finding, value) } catch {
      failure = error
      verifyFeedbackLog.warning("Could not save a Verify answer: \(String(describing: error), privacy: .private)")
    }
    guard sender == account else { return }
    sending.remove(finding)
    if let failure {
      show(!value, for: finding)
      errors[finding] = Self.message(for: failure)
    } else {
      answered.insert(finding)
    }
  }

  private func show(_ value: Bool, for finding: PrVerifyFindingRef) {
    if value { intended.insert(finding) } else { intended.remove(finding) }
  }

  static func message(for error: Error) -> String {
    switch error as? CloudServerClient.Failure {
    case .unauthorized: "Sign in to \(Brand.name) to answer this."
    case .noAccess: "Only the \(Brand.name) account that runs this review can answer."
    case .refused(_, let message, _): message
    case .server(_, let message?): message
    default: "Couldn't save your answer. Try again."
    }
  }
}
