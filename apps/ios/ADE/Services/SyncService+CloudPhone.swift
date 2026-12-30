import Foundation

// MARK: - ADE Cloud iPhone

/// The `cloudPhone.status` answer: the account's access to the ADE Cloud
/// iPhone, the minutes its credits run it for this period (one credit a
/// minute), and the phone while one is up.
/// `access` is `on`, `soon` (the beta list) or `off` (not set up on the
/// server); `supported` is true only with access `on`.
struct CloudIphoneStatus: Decodable, Equatable {
  /// `left`: the minutes the credits left allow; `used`: this period's phone minutes.
  struct Minutes: Decodable, Equatable {
    let included: Int
    let used: Int
    let left: Int
  }

  struct Phone: Decodable, Equatable {
    let id: String
    /// `starting`, `ready` or `ended`.
    let state: String
    /// `iphone`, `iphone-pro-max`, `iphone-duo` or `ipad`.
    let device: String
    /// When it became ready, in ms since 1970.
    let readyAt: Double?
    /// While it waits in line for a free phone, in ms since 1970.
    let queueUntil: Double?
    /// `stopped`, `idle`, `time_limit` or `spend_cap`, once it ended.
    let endReason: String?
    /// A sentence about its coming stop, in the last 15 minutes.
    let stopNotice: String?
    /// Its idle stop in seconds (NoMac 120, Revyl 300); nil from an older server.
    let idleSeconds: Int?
    /// When a person last opened its controls (ms); nil while only agents used it.
    let personAt: Double?

    private enum CodingKeys: String, CodingKey {
      case id, state, device, readyAt, queueUntil, endReason, stopNotice, idleSeconds, personAt
    }

    init(from decoder: Decoder) throws {
      let c = try decoder.container(keyedBy: CodingKeys.self)
      id = (try? c.decode(String.self, forKey: .id)) ?? ""
      state = (try? c.decode(String.self, forKey: .state)) ?? "ended"
      device = (try? c.decode(String.self, forKey: .device)) ?? "iphone"
      readyAt = try? c.decodeIfPresent(Double.self, forKey: .readyAt)
      queueUntil = try? c.decodeIfPresent(Double.self, forKey: .queueUntil)
      endReason = try? c.decodeIfPresent(String.self, forKey: .endReason)
      stopNotice = try? c.decodeIfPresent(String.self, forKey: .stopNotice)
      idleSeconds = (try? c.decodeIfPresent(Int.self, forKey: .idleSeconds)).flatMap { $0 }
      personAt = c.lenient(Double.self, forKey: .personAt)
    }
  }

  /// What the phone's builds use (`CloudPhoneToolchain`), with no provider in it.
  struct Toolchain: Decodable, Equatable {
    let xcode: String?
    let sdk: String?
    /// A build runs before any phone starts, at the phone's price.
    let buildsBeforePhone: Bool
    /// Build tools its hosts were found without lately (`metal`).
    let lacks: [String]

    private enum CodingKeys: String, CodingKey { case xcode, sdk, buildsBeforePhone, lacks }

    init(from decoder: Decoder) throws {
      let c = try decoder.container(keyedBy: CodingKeys.self)
      xcode = c.lenient(String.self, forKey: .xcode)
      sdk = c.lenient(String.self, forKey: .sdk)
      buildsBeforePhone = c.lenient(Bool.self, forKey: .buildsBeforePhone) ?? false
      lacks = c.lossyList(String.self, forKey: .lacks)
    }
  }

  /// One phone of this period, as its credits count it (`CloudPhoneUse`).
  struct Use: Decodable, Equatable {
    let id: String?
    let startedAt: Double?
    let endedAt: Double?
    let minutes: Int
    let device: String?

    private enum CodingKeys: String, CodingKey { case id, startedAt, endedAt, minutes, device }

    init(from decoder: Decoder) throws {
      let c = try decoder.container(keyedBy: CodingKeys.self)
      id = c.lenient(String.self, forKey: .id)
      startedAt = c.lenient(Double.self, forKey: .startedAt).flatMap { $0 > 0 ? $0 : nil }
      endedAt = c.lenient(Double.self, forKey: .endedAt)
      minutes = c.lenient(Int.self, forKey: .minutes) ?? 0
      device = c.lenient(String.self, forKey: .device)
    }
  }

  /// What the phones this chat drove used this period (`chatUse`).
  struct ChatUse: Decodable, Equatable {
    let minutes: Double
    let phones: Int
    /// Some of its phones are older than the listed ones: the minutes are a floor.
    let partial: Bool

    private enum CodingKeys: String, CodingKey { case minutes, phones, partial }

    init(from decoder: Decoder) throws {
      let c = try decoder.container(keyedBy: CodingKeys.self)
      minutes = c.lenient(Double.self, forKey: .minutes) ?? 0
      phones = c.lenient(Int.self, forKey: .phones) ?? 0
      partial = c.lenient(Bool.self, forKey: .partial) ?? false
    }
  }

  /// The build or test job the brain runs now, on the phone or on a build runner before one is up.
  struct Build: Decodable, Equatable {
    /// `app_run`, `tests_run`, `app_control`…
    let tool: String
    /// Fixed as the answer is read, so a later read elsewhere never moves it.
    let startedAt: Date
    let line: String?
    let logLink: String?

    private enum CodingKeys: String, CodingKey { case tool, seconds, line, logLink }

    init(from decoder: Decoder) throws {
      let c = try decoder.container(keyedBy: CodingKeys.self)
      tool = c.lenient(String.self, forKey: .tool) ?? ""
      startedAt = Date().addingTimeInterval(-max(0, c.lenient(Double.self, forKey: .seconds) ?? 0))
      line = c.lenient(String.self, forKey: .line)
      logLink = c.lenient(String.self, forKey: .logLink)
    }
  }

  let access: String
  let minutes: Minutes?
  let phone: Phone?
  /// What an agent may call on it; empty without access.
  let capabilities: [String]
  let supported: Bool
  /// Why it is not usable, in the host's words.
  let reason: String?
  /// The chat of this brain's latest call to the live phone (`CloudPhoneStatusView.chatSessionId`):
  /// that chat holds it (Pricing v3's ad price follows it). Nil before any call, once it
  /// ended, from a brain that doesn't drive it, or from an older brain.
  let chatSessionId: String?
  /// What the live phone (or the next one) can do beyond the basics, and what it can't.
  /// Empty from an older brain.
  let abilities: [String]
  let lacks: [String]
  /// What builds use, first stop first. Empty from an older brain.
  let toolchains: [Toolchain]
  /// This period's phones, newest first. Empty from an older brain.
  let recent: [Use]
  let chatUse: ChatUse?
  /// When this brain last sent the live phone a call (ms): the idle clock runs from it.
  let lastActivityAt: Double?
  /// Nil with none running, or from an older brain.
  let build: Build?

  var isOn: Bool { access == "on" }
  var isStarting: Bool { phone?.state == "starting" }
  var isReady: Bool { phone?.state == "ready" }
  /// A build runs on a build runner before any phone is up: it uses credits, and the boot screen shows it.
  var isBuildingBeforePhone: Bool { build != nil && !isReady && !isStarting }

  private enum CodingKeys: String, CodingKey {
    case access, minutes, phone, capabilities, supported, reason, chatSessionId
    case abilities, lacks, toolchains, recent, chatUse, lastActivityAt, build
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    access = (try? c.decode(String.self, forKey: .access)) ?? "off"
    minutes = try? c.decodeIfPresent(Minutes.self, forKey: .minutes)
    phone = try? c.decodeIfPresent(Phone.self, forKey: .phone)
    capabilities = (try? c.decode([String].self, forKey: .capabilities)) ?? []
    supported = (try? c.decode(Bool.self, forKey: .supported)) ?? false
    reason = try? c.decodeIfPresent(String.self, forKey: .reason)
    chatSessionId = try? c.decodeIfPresent(String.self, forKey: .chatSessionId)
    // Each entry alone: one odd entry drops by itself, never the whole list.
    abilities = c.lossyList(String.self, forKey: .abilities)
    lacks = c.lossyList(String.self, forKey: .lacks)
    toolchains = c.lossyList(Toolchain.self, forKey: .toolchains)
    recent = c.lossyList(Use.self, forKey: .recent)
    chatUse = c.lenient(ChatUse.self, forKey: .chatUse)
    lastActivityAt = c.lenient(Double.self, forKey: .lastActivityAt)
    build = c.lenient(Build.self, forKey: .build)
  }

  #if DEBUG
  /// What an answer with no fields decodes to: no access and no phone.
  static let off = CloudIphoneStatus()

  private init() {
    access = "off"
    minutes = nil
    phone = nil
    capabilities = []
    supported = false
    reason = nil
    chatSessionId = nil
    abilities = []
    lacks = []
    toolchains = []
    recent = []
    chatUse = nil
    lastActivityAt = nil
    build = nil
  }
  #endif
}

/// `cloudPhone.view`: the NoMac page that shows the phone, signed for this
/// account. `expiresAt` is ms since 1970.
struct CloudIphoneViewLink: Decodable, Equatable {
  let url: String
  let expiresAt: Double
  /// The link lets the person take control of the phone.
  let control: Bool

  private enum CodingKeys: String, CodingKey { case url, expiresAt, control }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    url = try c.decode(String.self, forKey: .url)
    expiresAt = (try? c.decode(Double.self, forKey: .expiresAt)) ?? 0
    control = (try? c.decode(Bool.self, forKey: .control)) ?? true
  }
}

/// One list entry, nil when it is shaped differently (a `null`, a newer shape).
private struct CloudLossyEntry<T: Decodable>: Decodable {
  let value: T?
  init(from decoder: Decoder) throws {
    value = try? T(from: decoder)
  }
}

extension KeyedDecodingContainer {
  /// A list read entry by entry: a bad entry drops alone; a missing list is empty.
  func lossyList<T: Decodable>(_ type: T.Type, forKey key: Key) -> [T] {
    (lenient([CloudLossyEntry<T>].self, forKey: key) ?? []).compactMap(\.value)
  }
}

private struct CloudIphoneStopAnswer: Decodable {
  let stopped: Bool
}

private struct CloudIphoneKeepAliveAnswer: Decodable {
  let ok: Bool
}

private struct CloudIphoneScreenshotAnswer: Decodable {
  let artifactId: String?
}

@MainActor
extension SyncService {
  /// An ordinary read or a stop: the phone answers the status page quickly.
  static let cloudIphoneRequestTimeoutNanoseconds: UInt64 = 20_000_000_000

  /// A start can wait in line for a free phone for up to 6 minutes.
  static let cloudIphoneStartTimeoutNanoseconds: UInt64 = 380_000_000_000

  /// Files the screenshot and downloads it on the host, so it takes longer.
  static let cloudIphoneScreenshotTimeoutNanoseconds: UInt64 = 60_000_000_000

  /// The machine the chat runs on advertises the ADE Cloud iPhone.
  func supportsCloudIphone(sessionId: String) -> Bool {
    supportsChatRemoteAction("cloudPhone.status", sessionId: sessionId)
  }

  /// The machine the chat runs on advertises `cloudPhone.keepAlive`.
  func supportsCloudIphoneKeepAlive(sessionId: String) -> Bool {
    supportsChatRemoteAction("cloudPhone.keepAlive", sessionId: sessionId)
  }

  /// Resets the provider's idle clock without starting a phone. Returns false
  /// when the phone had already stopped.
  @discardableResult
  func keepCloudIphoneAlive(sessionId: String) async throws -> Bool {
    try decode(
      try await sendCloudIphoneCommand(
        "cloudPhone.keepAlive",
        args: [:],
        sessionId: sessionId,
        timeoutNanoseconds: Self.cloudIphoneRequestTimeoutNanoseconds
      ),
      as: CloudIphoneKeepAliveAnswer.self
    ).ok
  }

  /// The phone's state, the minutes left, and what agents can do with it.
  func fetchCloudIphoneStatus(sessionId: String) async throws -> CloudIphoneStatus {
    try decode(
      try await sendCloudIphoneCommand(
        "cloudPhone.status",
        // The chat asking: its brain answers what this chat's phones used (`chatUse`).
        args: ["chatSessionId": sessionId],
        sessionId: sessionId,
        timeoutNanoseconds: Self.cloudIphoneRequestTimeoutNanoseconds
      ),
      as: CloudIphoneStatus.self
    )
  }

  /// A fresh link to the live phone, a control link by default.
  func fetchCloudIphoneView(sessionId: String, control: Bool = true) async throws -> CloudIphoneViewLink {
    try decode(
      try await sendCloudIphoneCommand(
        "cloudPhone.view",
        args: ["control": control],
        sessionId: sessionId,
        timeoutNanoseconds: Self.cloudIphoneRequestTimeoutNanoseconds
      ),
      as: CloudIphoneViewLink.self
    )
  }

  /// Starts the account's phone, or reuses the one already up.
  func startCloudIphone(sessionId: String, device: String? = nil) async throws {
    var args: [String: Any] = [:]
    if let device { args["device"] = device }
    _ = try await sendCloudIphoneCommand(
      "cloudPhone.start",
      args: args,
      sessionId: sessionId,
      timeoutNanoseconds: Self.cloudIphoneStartTimeoutNanoseconds
    )
  }

  /// Stops the account's phone. Its apps and their data go; the workspace stays.
  @discardableResult
  func stopCloudIphone(sessionId: String) async throws -> Bool {
    try decode(
      try await sendCloudIphoneCommand(
        "cloudPhone.stop",
        args: [:],
        sessionId: sessionId,
        timeoutNanoseconds: Self.cloudIphoneRequestTimeoutNanoseconds
      ),
      as: CloudIphoneStopAnswer.self
    ).stopped
  }

  /// The chat's brain has "Keep on" for the phone (`cloudPhone.keepAlive`).
  func supportsCloudIphoneKeepOn(sessionId: String) -> Bool {
    supportsChatRemoteAction("cloudPhone.keepAlive", sessionId: sessionId)
  }

  /// "Keep on": one cheap call to the live phone, which counts as use, so its
  /// idle stop starts over. It never starts a phone. False when the host
  /// answered `ok: false` (the phone is no longer ready); an older answer with
  /// no `ok` counts as done.
  func keepCloudIphoneOn(sessionId: String) async throws -> Bool {
    let answer = try await sendCloudIphoneCommand(
      "cloudPhone.keepAlive",
      args: [:],
      sessionId: sessionId,
      timeoutNanoseconds: Self.cloudIphoneRequestTimeoutNanoseconds
    )
    return ((answer as? [String: Any])?["ok"] as? Bool) ?? true
  }

  /// Takes a full-size screenshot and files it in the chat's proof drawer.
  /// Answers the proof's id, or nil when it could not be filed.
  @discardableResult
  func captureCloudIphoneScreenshot(sessionId: String) async throws -> String? {
    try decode(
      try await sendCloudIphoneCommand(
        "cloudPhone.screenshot",
        args: ["chatSessionId": sessionId],
        sessionId: sessionId,
        timeoutNanoseconds: Self.cloudIphoneScreenshotTimeoutNanoseconds
      ),
      as: CloudIphoneScreenshotAnswer.self
    ).artifactId
  }

  /// One `cloudPhone.*` command, sent to the machine the chat runs on: a chat
  /// of another project on this machine, or of any project on another one.
  /// The phone is machine-wide there, so its own commands carry no lane.
  private func sendCloudIphoneCommand(
    _ action: String,
    args: [String: Any],
    sessionId: String,
    timeoutNanoseconds: UInt64
  ) async throws -> Any {
    guard supportsChatRemoteAction(action, sessionId: sessionId) else {
      throw NSError(
        domain: "ADE",
        code: 17,
        userInfo: [
          NSLocalizedDescriptionKey: "The machine this chat runs on needs a newer \(Brand.name) to show the \(Brand.cloudName) iPhone.",
          "ADEErrorCode": "unsupported_action",
        ]
      )
    }
    let scope = chatCommandScope(for: sessionId)
    return try await sendCommand(
      action: action,
      args: args,
      disconnectOnTimeout: false,
      timeoutNanoseconds: timeoutNanoseconds,
      targetProjectId: scope.projectId,
      targetProjectRootPath: scope.rootPath
    )
  }
}
