import Foundation

/// What a live view watches: the lane's App Control app, or one browser tab.
enum LiveSurfaceTarget: Equatable {
  case appControl(laneId: String)
  case browserTab(laneId: String, tabId: String)

  var laneId: String {
    switch self {
    case .appControl(let laneId), .browserTab(let laneId, _): return laneId
    }
  }

  fileprivate var ticketAction: String {
    switch self {
    case .appControl: return "appControl.streamTicket"
    case .browserTab: return "workTools.browserStreamTicket"
    }
  }

  fileprivate var grantAction: String {
    switch self {
    case .appControl: return "appControl.controlGrant"
    case .browserTab: return "workTools.browserControlGrant"
    }
  }

  fileprivate var args: [String: Any] {
    switch self {
    case .appControl(let laneId): return ["laneId": laneId]
    case .browserTab(let laneId, let tabId): return ["laneId": laneId, "tabId": tabId]
    }
  }
}

/// The answer to a stream ticket: the device viewers' own ticket, and for App
/// Control the app session the picture is of.
struct LiveSurfaceTicket: Decodable, Equatable {
  var stream: AppleStreamTicket
  var sessionId: String?

  private enum CodingKeys: String, CodingKey { case sessionId }

  init(from decoder: Decoder) throws {
    stream = try AppleStreamTicket(from: decoder)
    sessionId = try decoder.container(keyedBy: CodingKeys.self).decodeIfPresent(String.self, forKey: .sessionId)
  }
}

/// The wire codes of `surfaceStream.ts`, as they arrive in `ADEErrorCode`.
enum LiveSurfaceErrorCode {
  static let unavailable = "SURFACE_STREAM_UNAVAILABLE"
  static let notRunning = "SURFACE_STREAM_NOT_RUNNING"
  static let controlTaken = "SURFACE_CONTROL_TAKEN"

  static func of(_ error: Error) -> String? {
    let nsError = error as NSError
    if let code = nsError.userInfo["ADEErrorCode"] as? String, code.hasPrefix("SURFACE_") { return code }
    // A code can also lead the sentence ("CODE: message").
    let lead = nsError.localizedDescription.prefix { $0 != ":" }
    return lead.hasPrefix("SURFACE_") ? String(lead) : (nsError.userInfo["ADEErrorCode"] as? String)
  }
}

/// Live video and live input for App Control apps and browser tabs. A host
/// without them does not advertise the commands, and the viewers then use the
/// picture-by-picture reads.
extension SyncService {
  func supportsLiveSurface(_ target: LiveSurfaceTarget) -> Bool {
    laneCommandDescriptor(target.ticketAction, laneId: target.laneId)?.policy.allowsPhone == true
  }

  /// Controller only on the host, so a read-only viewer never asks.
  func supportsLiveSurfaceControl(_ target: LiveSurfaceTarget) -> Bool {
    laneCommandDescriptor(target.grantAction, laneId: target.laneId)?.policy.allowsPhone == true
  }

  /// A single-use pass for the surface's video socket.
  func requestLiveSurfaceTicket(_ target: LiveSurfaceTarget, maxLongEdge: Int?) async throws -> LiveSurfaceTicket {
    var args = target.args
    if let maxLongEdge, maxLongEdge > 0 { args["maxLongEdge"] = maxLongEdge }
    return try decode(
      try await sendCommand(
        action: target.ticketAction,
        args: args,
        disconnectOnTimeout: false,
        // The computer may start its encoder for this pass.
        timeoutNanoseconds: 12_000_000_000,
        attemptedLiveFailurePolicy: .preserveForManualRetry,
        queueWhenOffline: false
      ),
      as: LiveSurfaceTicket.self
    )
  }

  /// Lets `viewerId` drive the surface for the host's grant time, keeps that
  /// going (`renew`, which never takes control from another device), or gives
  /// it back (`revoke`).
  func grantLiveSurfaceControl(
    _ target: LiveSurfaceTarget,
    viewerId: String,
    appSessionId: String?,
    renew: Bool = false,
    revoke: Bool = false
  ) async throws {
    var args = target.args
    args["viewerId"] = viewerId
    if let appSessionId, !appSessionId.isEmpty { args["sessionId"] = appSessionId }
    if renew { args["renew"] = true }
    if revoke { args["revoke"] = true }
    _ = try await sendCommand(
      action: target.grantAction,
      args: args,
      disconnectOnTimeout: false,
      timeoutNanoseconds: Self.workToolsRequestTimeoutNanoseconds,
      attemptedLiveFailurePolicy: .preserveForManualRetry,
      queueWhenOffline: false
    )
  }
}
