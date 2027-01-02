import Foundation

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
}

/// The answers given on this phone to what Verify reported. It outlives the
/// card, which a list rebuilds as it scrolls.
@MainActor
final class VerifyFeedbackStore: ObservableObject {
  static let shared = VerifyFeedbackStore { finding, intended in
    guard let client = await SyncService.shared?.cloudServerClient() else { throw CloudServerClient.Failure.unauthorized }
    try await client.verifyFeedback(finding, intended: intended)
  }

  private let send: (PrVerifyFindingRef, Bool) async throws -> Void
  @Published private(set) var intended: Set<PrVerifyFindingRef> = []
  @Published private(set) var sending: Set<PrVerifyFindingRef> = []
  @Published private(set) var errors: [PrVerifyFindingRef: String] = [:]

  init(send: @escaping (PrVerifyFindingRef, Bool) async throws -> Void) {
    self.send = send
  }

  /// Shows the answer at once and takes it back when the server did not get it.
  func setIntended(_ value: Bool, for finding: PrVerifyFindingRef) async {
    guard !sending.contains(finding), intended.contains(finding) != value else { return }
    show(value, for: finding)
    errors[finding] = nil
    sending.insert(finding)
    defer { sending.remove(finding) }
    do {
      try await send(finding, value)
    } catch {
      show(!value, for: finding)
      errors[finding] = Self.message(for: error)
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
