import Foundation
import ImageIO
import UIKit

/// One call, from dialing to hang-up: it opens the voice on the chat's
/// computer, connects the audio, and ends by itself when it should. The phone's
/// side of desktop `voiceCallConnection.ts` and `CodexVoice.tsx`.
///
/// CallKit, the audio session and the screens belong to `VoiceCallCenter`.
@MainActor
final class VoiceCallSession: ObservableObject, Identifiable {
  enum Phase: Equatable { case connecting, live, ended }

  /// What the voice is doing beside talking.
  struct Activity: Equatable {
    enum Kind { case lookup, surface, handoff }
    var kind: Kind
    var label: String
    var running: Bool
    var failed = false
    var updatedAt = Date()
  }

  let id = UUID()
  let target: VoiceCallTarget
  let preferences: VoicePreferences

  @Published private(set) var phase = Phase.connecting
  @Published private(set) var startedAt: Date?
  @Published private(set) var captions: [VoiceCaption] = []
  @Published private(set) var activity: Activity?
  @Published private(set) var speaking = false
  @Published private(set) var working = false
  @Published private(set) var muted = false
  /// What to know about the call itself: a lost link, or that it is about to end.
  @Published private(set) var notice: String?

  /// Called once, when the call is over. `error` is a sentence for the person.
  var onEnded: ((VoiceEndReason, String?) -> Void)?
  var onLive: (() -> Void)?
  /// Called after `onEnded`, once nothing is left to send.
  var onSettled: (() -> Void)?

  private let brain: VoiceBrainLink
  private let patience: TimeInterval
  private let account = VoiceAccountClient()
  private let tones = VoiceCallTones()
  private var tasks: [Task<Void, Never>] = []
  /// The dial and what closes a failed one. The call is settled when they are done.
  private var closing: [Task<Void, Never>] = []

  private var engine: VoiceEngine?
  private var token: String?
  private var peer: VoicePeer?
  private var clock = VoiceCallClock(startedAt: Date())

  // Gemini
  private var mint: VoiceMint?
  private var lease: VoiceAccountClient.Lease?
  private var record: VoiceUsageRecord?
  private var meter = GeminiVoiceUsageMeter()
  private var transcript = GeminiVoiceTranscript()
  private var serviceEnded = false
  private var spokenText: String?
  private var voiceSpoke = false
  private var ackedOutbound = 0
  private var runningLookups = 0
  private var unsentResults: [Data] = []
  private var reconnecting = false
  private var endingByVoice = false
  private var followingTurn = false
  private var handoffs = 0

  private var lastSyncAt = Date()
  private var lastVoiceAt = Date.distantPast
  private var countingDown = false
  private var recordSavedAt = Date.distantPast

  /// `patience`: how long to wait for the chat's computer to connect.
  init(target: VoiceCallTarget, preferences: VoicePreferences, patience: TimeInterval, sync: SyncService) {
    self.target = target
    self.preferences = preferences
    self.patience = patience
    brain = VoiceBrainLink(target: target, sync: sync)
  }

  // MARK: Dialing

  func start() {
    guard tasks.isEmpty, phase == .connecting else { return }
    let dialing = Task { [weak self] in
      do {
        try await self?.dial()
      } catch {
        guard let self, !Task.isCancelled else { return }
        self.end(.error, error: self.sentence(for: error))
      }
    }
    tasks.append(dialing)
    closing.append(dialing)
  }

  private func dial() async throws {
    try await brain.connect(patience: patience)
    // The plan is a hint for which engine to try. When it can't be read, the
    // mint decides.
    let status = try? await account.status()
    let ready = status?.ready ?? true
    let plan = resolveVoiceEngine(preferences.engine, daexReady: ready, codexReady: true)
    try Task.checkCancellation()
    guard let primary = plan.primary else {
      throw status?.isAccountBlocked == true ? VoiceAccountClient.Refusal.accountBlocked : VoiceAccountClient.Refusal.needsPlan
    }
    do {
      try await open(primary, fallbackFrom: nil)
    } catch {
      abandonAttempt(failed: !Task.isCancelled)
      try Task.checkCancellation()
      guard let fallback = plan.fallback else {
        // Only ChatGPT was tried: say why DAEX's own voice wasn't, too.
        guard primary == .codex, preferences.engine != .codex, let status, !status.ready else { throw error }
        if status.isAccountBlocked {
          throw VoicePeer.Failure(message: "\(VoiceAccountClient.Refusal.accountBlocked.localizedDescription) \(sentence(for: error))")
        }
        let own = !status.eligible ? "needs a paid plan" : status.capped ? "is busy right now" : "isn't available right now"
        throw VoicePeer.Failure(message: "\(Brand.name) Voice \(own). \(sentence(for: error))")
      }
      do {
        try await open(fallback, fallbackFrom: primary)
      } catch let fallbackError {
        abandonAttempt(failed: !Task.isCancelled)
        if fallback == .daex, fallbackError as? VoiceAccountClient.Refusal == .accountBlocked {
          throw VoicePeer.Failure(message: "\(VoiceAccountClient.Refusal.accountBlocked.localizedDescription) \(sentence(for: error))")
        }
        throw error
      }
    }
  }

  private func open(_ engine: VoiceEngine, fallbackFrom: VoiceEngine?) async throws {
    self.engine = engine
    let brainLimit: TimeInterval?
    switch engine {
    case .daex: brainLimit = try await openGemini(fallbackFrom: fallbackFrom)
    case .codex: brainLimit = try await openCodex(fallbackFrom: fallbackFrom)
    }
    try Task.checkCancellation()
    let now = Date()
    clock = VoiceCallClock(startedAt: now, brainLimit: brainLimit)
    lastSyncAt = now
    startedAt = now
    phase = .live
    tones.play(.connect, enabled: preferences.soundCues)
    onLive?()
    if var record {
      record.live = true
      record.startedAt = now
      self.record = record
      VoiceUsageLedger.save(record)
    }
    startLoops()
  }

  private static func limit(in result: [String: Any]) -> TimeInterval? {
    (result["limitMs"] as? NSNumber).map { $0.doubleValue / 1000 }.flatMap { $0 > 0 ? $0 : nil }
  }

  private func openGemini(fallbackFrom: VoiceEngine?) async throws -> TimeInterval? {
    var args: [String: Any] = ["preferences": preferences.wire, "timeZone": TimeZone.current.identifier]
    if let fallbackFrom { args["fallbackFrom"] = fallbackFrom.rawValue }
    let session = try await finishing { try await self.brain.call("startGeminiVoice", args, timeout: 45) }
    guard let token = session["token"] as? String else { throw VoiceAccountClient.Refusal.unavailable }
    self.token = token
    working = session["working"] as? Bool ?? false
    try Task.checkCancellation()

    let lease = try await account.lease()
    self.lease = lease
    let mint = try await finishing {
      try await self.account.mint(
        systemInstruction: session["systemInstruction"] as? String ?? "",
        tools: session["tools"] as? [Any] ?? [],
        voice: session["voice"] as? String ?? self.preferences.geminiVoice,
        language: session["language"] as? String ?? self.preferences.language,
        lease: lease
      )
    }
    // A hang-up meanwhile cleared the lease, and this mint still has to be closed with it.
    (self.mint, self.lease) = (mint, lease)
    let record = VoiceUsageRecord(ownerId: lease.ownerId, interactionId: mint.interactionId, startedAt: Date())
    self.record = record
    VoiceUsageLedger.save(record)
    try Task.checkCancellation()
    try await connectGemini(mint)
    return Self.limit(in: session)
  }

  private func connectGemini(_ mint: VoiceMint) async throws {
    let peer = try VoicePeer(label: "events", offersVideo: true, muted: muted)
    self.peer = peer
    peer.onMessage = { [weak self] data in self?.receive(data) }
    let offer = try await peer.offer()
    let answer = try await Self.exchangeGeminiOffer(offer, mint: mint)
    try Task.checkCancellation()
    try await peer.accept(answer: answer)
    guard await peer.waitUntilOpen(timeout: 20) else {
      throw VoicePeer.Failure(message: "The voice service didn't answer. Check your network and try again.")
    }
    peer.onDown = { [weak self] in self?.reconnect() }
  }

  /// Straight to Google with the call's own short-lived token: the account
  /// server sees neither the audio nor this exchange.
  private static func exchangeGeminiOffer(_ offer: String, mint: VoiceMint) async throws -> String {
    guard let url = URL(string: "https://generativelanguage.googleapis.com/v1beta/interactions/\(mint.interactionId):webrtc") else {
      throw VoiceAccountClient.Refusal.unavailable
    }
    var request = URLRequest(url: url)
    request.httpMethod = "POST"
    request.timeoutInterval = 20
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.setValue(mint.authToken, forHTTPHeaderField: "x-goog-api-key")
    request.httpBody = try JSONSerialization.data(withJSONObject: ["offer_sdp": offer])
    let (data, response) = try await URLSession.adeAccount.data(for: request)
    guard (response as? HTTPURLResponse)?.statusCode == 200,
          let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
          let answer = object["answer_sdp"] as? String, !answer.isEmpty else {
      CrashReporting.breadcrumb("voice_call", message: "offer refused", data: [
        "status": String((response as? HTTPURLResponse)?.statusCode ?? 0),
      ])
      throw VoicePeer.Failure(message: "The voice service didn't answer. Check your network and try again.")
    }
    return answer
  }

  private func openCodex(fallbackFrom: VoiceEngine?) async throws -> TimeInterval? {
    let peer = try VoicePeer(label: "oai-events", offersVideo: false, muted: muted)
    self.peer = peer
    var args: [String: Any] = ["sdp": try await peer.offer(), "preferences": preferences.wire]
    if let fallbackFrom { args["fallbackFrom"] = fallbackFrom.rawValue }
    let session = try await finishing { try await self.brain.call("startCodexRealtime", args, timeout: 60) }
    guard let token = session["token"] as? String, let answer = session["sdp"] as? String else {
      throw VoiceAccountClient.Refusal.unavailable
    }
    self.token = token
    try Task.checkCancellation()
    try await peer.accept(answer: answer)
    guard await peer.waitUntilOpen(timeout: 20) else {
      throw VoicePeer.Failure(message: "ChatGPT voice didn't answer. Check your network and try again.")
    }
    peer.onDown = { [weak self] in self?.end(.error, error: "Voice lost its connection. Check your network and call again.") }
    return Self.limit(in: session)
  }

  /// Runs to its answer even when the person hangs up meanwhile: what the other
  /// side opened has a name only in that answer, and it has to be closed.
  private func finishing<T>(_ work: @escaping @MainActor () async throws -> T) async throws -> T {
    try await Task { @MainActor in try await work() }.value
  }

  /// Closes what one engine opened, so the next one starts clean.
  private func abandonAttempt(failed: Bool) {
    peer?.close()
    peer = nil
    let (engine, token, mint, lease, record) = (engine, token, mint, lease, record)
    (self.engine, self.token, self.mint, self.lease, self.record) = (nil, nil, nil, nil, nil)
    if let token, let engine {
      let method = engine == .daex ? "stopGeminiVoice" : "stopCodexRealtime"
      let brain = brain
      closing.append(Task { _ = try? await brain.call(method, ["token": token, "endReason": failed ? "error" : "user"], timeout: 15) })
    }
    if let mint, let lease, let record {
      closing.append(Task { [self] in
        await self.revokeSafely(mint, lease: lease)
        await VoiceUsageLedger.settle(record, lease: lease)
      })
    }
  }

  private func revokeSafely(_ mint: VoiceMint, lease: VoiceAccountClient.Lease) async {
    do {
      try await account.revoke(mint, lease: lease)
    } catch is CancellationError {
    } catch {
      CrashReporting.capture(error, context: ["area": "voice_call", "op": "revoke_token"])
    }
  }

  private func sentence(for error: Error) -> String {
    let text = error.localizedDescription.trimmingCharacters(in: .whitespacesAndNewlines)
    return text.isEmpty ? "Couldn't start the call. Try again." : text
  }

  // MARK: In the call

  func setMuted(_ muted: Bool) {
    guard phase != .ended, muted != self.muted else { return }
    self.muted = muted
    peer?.setMuted(muted)
    // Unmuting is the person coming back.
    if !muted {
      clock.notIdle(at: Date())
      if countingDown {
        countingDown = false
        if notice?.hasPrefix("Muted and quiet.") == true || notice?.hasPrefix("Nobody is talking.") == true {
          notice = nil
        }
      }
    }
  }

  private func startLoops() {
    tasks.append(Task { [weak self] in
      var meter = VoiceSpeechMeter()
      while !Task.isCancelled {
        guard let self, self.phase == .live else { return }
        let levels = await self.peer?.levels() ?? VoicePeer.Levels()
        guard !Task.isCancelled, self.phase == .live else { return }
        self.tick(heard: meter.heard(levels.mic, muted: self.muted), voice: levels.voice)
        try? await Task.sleep(nanoseconds: 250_000_000)
      }
    })
    tasks.append(Task { [weak self] in
      while !Task.isCancelled {
        guard let self, self.phase == .live else { return }
        await self.sync()
        try? await Task.sleep(nanoseconds: self.engine == .codex ? 2_000_000_000 : 1_500_000_000)
      }
    })
  }

  /// The computer ends a call it has not heard from for this long.
  private var hostLostAfter: TimeInterval { engine == .codex ? 15 : 20 }

  private func tick(heard: Bool, voice: Float) {
    let now = Date()
    if voice > VoiceSpeechMeter.voiceThreshold { lastVoiceAt = now }
    let isSpeaking = now.timeIntervalSince(lastVoiceAt) < 0.6
    if isSpeaking != speaking { speaking = isSpeaking }
    // Quiet speech, the voice speaking, a lookup, a followed agent turn and a reconnect are not silence.
    if heard || isSpeaking || runningLookups > 0 || followingTurn || reconnecting { clock.notIdle(at: now) }

    // A lookup can hold back the next sync. The computer waits for it too.
    if runningLookups > 0 { lastSyncAt = now }
    let unheard = now.timeIntervalSince(lastSyncAt)
    if unheard >= hostLostAfter { return end(.error, error: "Lost connection to this chat's computer.") }

    if engine == .daex, !reconnecting, let peer {
      clock.warn(now: now) {
        peer.send(GeminiVoiceWire.input(
          "This call ends by itself in one minute, at the 10 minute limit. Tell the user now, in one short sentence, and say they can call back.",
          mode: "queue"
        ))
      }
    }
    var next: String?
    var ending = false
    switch clock.verdict(now: now) {
    case .hangUp(let reason): return end(reason)
    case .quiet(let seconds):
      next = muted ? "Muted and quiet. Ending in \(seconds)s" : "Nobody is talking. Ending in \(seconds)s"
      ending = true
    case .lastMinute(let seconds): next = "Ending in \(seconds)s, at the 10 minute limit"
    case .keep: break
    }
    if unheard >= 6 { next = "Reconnecting to this chat's computer…" } else if reconnecting { next = "Reconnecting…" }
    if next != notice { notice = next }
    if ending, !countingDown { tones.play(.ending, enabled: preferences.soundCues) }
    countingDown = ending

    if let activity, !activity.running, now.timeIntervalSince(activity.updatedAt) > 5 { self.activity = nil }
    if var record, now.timeIntervalSince(recordSavedAt) > 15 {
      recordSavedAt = now
      record.usage = meter.usage
      record.durationSeconds = seconds(until: now)
      self.record = record
      VoiceUsageLedger.save(record)
    }
  }

  private func seconds(until now: Date) -> Int {
    startedAt.map { max(0, Int(now.timeIntervalSince($0).rounded())) } ?? 0
  }

  private func sync() async {
    guard let token else { return }
    do {
      if engine == .codex {
        let state = try await brain.call("getCodexRealtimeState", ["token": token], timeout: 8)
        guard phase == .live else { return }
        applyCodex(state)
      } else {
        let lines = Array(transcript.unsent.prefix(40))
        let (spokenText, voiceSpoke) = (spokenText, voiceSpoke)
        self.spokenText = nil
        self.voiceSpoke = false
        var args: [String: Any] = ["token": token]
        if !lines.isEmpty { args["transcriptLines"] = lines.map(\.wire) }
        if ackedOutbound > 0 { args["ackOutboundSeq"] = ackedOutbound }
        if let spokenText { args["userSpokeText"] = spokenText }
        if voiceSpoke { args["modelSpoke"] = true }
        do {
          let state = try await brain.call("syncGeminiVoiceState", args, timeout: 8)
          if let last = lines.last { transcript.confirm(through: last.seq) }
          guard phase == .live else { return }
          applyGemini(state)
        } catch {
          self.spokenText = self.spokenText ?? spokenText
          self.voiceSpoke = self.voiceSpoke || voiceSpoke
          throw error
        }
      }
      lastSyncAt = Date()
    } catch {
      // `tick` ends the call when the computer stays away too long.
      CrashReporting.breadcrumb("voice_call", message: "sync failed")
    }
  }

  /// True when the computer says the call is over.
  private func endedByHost(_ state: [String: Any]) -> Bool {
    guard state["status"] as? String == "ended" else { return false }
    let error = nonEmptyTrimmed(state["error"] as? String)
    switch state["endCause"] as? String {
    case "replaced": end(.error, error: "This call moved to another window or device.", notifyBrain: false)
    case "unknown_session": end(.error, error: "The computer running this chat restarted \(Brand.name).", notifyBrain: false)
    case let cause?: end(VoiceEndReason(rawValue: cause) ?? .user, error: error, notifyBrain: false)
    case nil: end(error == nil ? .user : .error, error: error, notifyBrain: false)
    }
    return true
  }

  private func applyGemini(_ state: [String: Any]) {
    if endedByHost(state) { return }
    setWorking(state["working"] as? Bool ?? false)
    followingTurn = state["followingCallTurn"] as? Bool ?? false
    for item in state["pendingInputs"] as? [[String: Any]] ?? [] {
      guard let text = item["text"] as? String, let mode = item["mode"] as? String else { continue }
      let seq = (item["seq"] as? NSNumber)?.intValue
      if let seq, seq <= ackedOutbound { continue }
      if mode == "queue" { clock.notIdle(at: Date()) }
      // Not taken now: the computer keeps it until it is confirmed.
      guard !reconnecting, peer?.send(GeminiVoiceWire.input(text, mode: mode)) == true else { break }
      if let seq { ackedOutbound = seq }
    }
  }

  private func applyCodex(_ state: [String: Any]) {
    if endedByHost(state) { return }
    let working = state["working"] as? Bool ?? false
    setWorking(working)
    let count = (state["handoffs"] as? NSNumber)?.intValue ?? 0
    if count > handoffs {
      handoffs = count
      followingTurn = true
      clock.notIdle(at: Date())
    } else if !working {
      followingTurn = false
    }
    let next = (state["captions"] as? [[String: Any]] ?? []).compactMap { raw -> VoiceCaption? in
      guard let id = raw["id"] as? String, let text = nonEmptyTrimmed(raw["text"] as? String) else { return nil }
      return VoiceCaption(
        id: id, role: raw["role"] as? String == "user" ? .user : .assistant,
        text: text, final: raw["final"] as? Bool ?? false
      )
    }
    if next != captions {
      captions = next
      clock.notIdle(at: Date())
    }
  }

  private func setWorking(_ working: Bool) {
    if working != self.working { self.working = working }
  }

  // MARK: Gemini events

  private func receive(_ data: Data) {
    for event in GeminiVoiceWire.events(in: data) { handle(event) }
  }

  private func handle(_ event: GeminiVoiceEvent) {
    // After a hang-up only the last totals still matter.
    if phase == .ended {
      if case .ended(let usage) = event {
        meter.finish(usage)
        serviceEnded = true
      }
      return
    }
    switch event {
    case .transcriptStart(let id, let role):
      transcript.start(id: id, role: role)
      spoke(role)
    case .transcriptDelta(let id, let text, let interim):
      spoke(transcript.append(id: id, text: text, interim: interim))
      captions = transcript.captions
    case .transcriptStop(let id):
      let before = transcript.unsent.count
      transcript.stop(id: id)
      captions = transcript.captions
      if transcript.unsent.count > before, let line = transcript.unsent.last, line.role == .user { spokenText = line.text }
    case .interrupted: spoke(.user)
    case .audio: spoke(.assistant)
    case .toolCall(let call): Task { [weak self] in await self?.run(call) }
    case .usage(let usage, let cumulative): meter.add(usage, cumulative: cumulative)
    case .reconnect: reconnect()
    case .ended(let usage):
      meter.finish(usage)
      serviceEnded = true
      // The service can finish a call that the voice was asked to end before this phone does.
      endingByVoice ? end(.voice) : end(.error, error: "The voice service ended the call. Call again to continue.")
    case .failed(let code, _):
      CrashReporting.breadcrumb("voice_call", message: "service error", data: ["code": code])
      end(.error, error: "The voice service ended the call. Call again to continue.")
    }
  }

  private func spoke(_ role: VoiceCaption.Role) {
    clock.notIdle(at: Date())
    if role == .assistant {
      voiceSpoke = true
    } else if spokenText == nil {
      // Never blank: an older computer refuses a blank value.
      spokenText = "…"
    }
  }

  private func run(_ call: GeminiVoiceToolCall) async {
    guard let token, phase == .live else { return }
    clock.notIdle(at: Date())
    let kind: Activity.Kind = call.name == "send_to_chat" ? .handoff : call.name == "look_at_surface" ? .surface : .lookup
    let label = kind == .handoff ? "Handing to the agent…"
      : kind == .surface ? "Taking a look…"
      : call.name.replacingOccurrences(of: "_", with: " ").capitalizedFirst + "…"
    activity = Activity(kind: kind, label: label, running: true)
    tones.play(.lookup, enabled: preferences.soundCues && !muted)

    runningLookups += 1
    let outcome: Result<[String: Any], Error>
    do {
      outcome = .success(try await brain.call("executeGeminiVoiceTool", [
        "token": token, "callId": call.callId, "name": call.name, "arguments": call.arguments,
      ], timeout: 90))
    } catch {
      outcome = .failure(error)
    }
    runningLookups -= 1
    clock.notIdle(at: Date())
    guard phase == .live else { return }

    var isError = true
    var result: Any = ["error": "That didn't work."]
    switch outcome {
    case .failure(let error):
      result = ["error": sentence(for: error)]
      activity = Activity(kind: kind, label: label.replacingOccurrences(of: "…", with: ""), running: false, failed: true)
    case .success(let answer):
      isError = answer["ok"] as? Bool != true
      result = answer["result"] ?? [:]
      let shown = (answer["lookup"] as? [String: Any])?["label"] as? String
      activity = Activity(kind: kind, label: nonEmptyTrimmed(shown) ?? label, running: false, failed: isError)
      if answer["followedTurnStarted"] as? Bool == true { followingTurn = true }
      if answer["uiAction"] is [String: Any] {
        // Panels, files and lanes open on the computer's screen, not here.
        isError = true
        result = ["error": "The user is on their iPhone, where this can't be opened. Tell them what you found instead."]
      }
      if let frame = answer["videoFrame"] as? [String: Any], let encoded = frame["dataBase64"] as? String,
         let jpeg = await VoiceFrame.jpeg(from: encoded) {
        peer?.send(GeminiVoiceWire.videoFrame(jpeg: jpeg))
      }
      if answer["shouldEndCall"] as? Bool == true, !endingByVoice {
        endingByVoice = true
        // Time for the goodbye.
        tasks.append(Task { [weak self] in
          try? await Task.sleep(nanoseconds: 2_600_000_000)
          if !Task.isCancelled { self?.end(.voice) }
        })
      }
    }
    guard let data = GeminiVoiceWire.functionResult(
      callId: call.callId, name: call.name, isError: isError, result: result, maxBytes: peer?.maxMessageBytes ?? 65_536
    ) else { return }
    if reconnecting || peer?.send(data) != true { unsentResults.append(data) }
  }

  /// Sets the dropped connection up again. Google keeps the call itself open.
  private func reconnect() {
    guard phase == .live, engine == .daex, !reconnecting, let mint else { return }
    reconnecting = true
    peer?.send(["event_type": "interaction.disconnect"])
    peer?.close()
    peer = nil
    tasks.append(Task { [weak self] in
      // Later tries wait longer; a phone that changes networks needs a moment.
      for wait in [0, 2, 4, 8] as [UInt64] {
        try? await Task.sleep(nanoseconds: wait * 1_000_000_000)
        guard let self, !Task.isCancelled, self.phase == .live else { return }
        do {
          try await self.connectGemini(mint)
          guard self.phase == .live else { return }
          self.reconnecting = false
          let results = self.unsentResults
          self.unsentResults = []
          for data in results where self.peer?.send(data) != true { self.unsentResults.append(data) }
          return
        } catch {
          guard self.phase == .live else { return }
          self.peer?.close()
          self.peer = nil
        }
      }
      self?.end(.error, error: "Voice lost its connection. Check your network and call again.")
    })
  }

  // MARK: Hanging up

  /// Ends the call once. The screens and CallKit hear of it at once; what is
  /// left to send goes on in the background.
  func end(_ reason: VoiceEndReason, error: String? = nil, notifyBrain: Bool = true) {
    guard phase != .ended else { return }
    let wasLive = phase == .live
    let now = Date()
    phase = .ended
    notice = nil
    speaking = false
    for task in tasks { task.cancel() }
    tasks = []
    peer?.setMuted(true)
    if wasLive { tones.play(.disconnect, enabled: preferences.soundCues) }
    finish(reason, error: error, notifyBrain: notifyBrain, wasLive: wasLive, now: now)
    let notifyEnded = onEnded
    onLive = nil
    onEnded = nil
    onSettled = nil
    notifyEnded?(reason, error)
  }

  private func finish(_ reason: VoiceEndReason, error: String?, notifyBrain: Bool, wasLive: Bool, now: Date) {
    transcript.stopAll()
    captions = engine == .codex ? captions : transcript.captions
    let lines = transcript.unsent.prefix(128).map(\.wire)
    let (engine, token, mint, lease, peer, brain, account) = (engine, token, mint, lease, peer, brain, account)
    var record = record
    record?.durationSeconds = wasLive ? seconds(until: now) : 0
    // What a dial still in flight opens after this is closed by `abandonAttempt`.
    (self.token, self.mint, self.lease, self.record, self.peer) = (nil, nil, nil, nil, nil)
    let settled = record
    let background = VoiceBackgroundTask()
    let onSettled = onSettled
    Task { @MainActor in
      var stop: Task<Void, Never>?
      if notifyBrain, let token, let engine {
        var args: [String: Any] = ["token": token, "endReason": reason.rawValue]
        if let error { args["error"] = String(error.prefix(300)) }
        if engine == .daex, !lines.isEmpty { args["transcriptLines"] = Array(lines) }
        stop = Task { _ = try? await brain.call(engine == .daex ? "stopGeminiVoice" : "stopCodexRealtime", args, timeout: 10) }
      }
      defer {
        Task {
          await stop?.value
          // A dial still in flight closes what it opened, and adds that here.
          while !self.closing.isEmpty { await self.closing.removeFirst().value }
          onSettled?()
          background.end()
        }
      }
      // Ask for the last totals, and wait for them a moment.
      if wasLive, engine == .daex, !self.serviceEnded, let peer, peer.isOpen {
        peer.send(["event_type": "interaction.complete"])
        for _ in 0..<8 where !self.serviceEnded { try? await Task.sleep(nanoseconds: 50_000_000) }
      }
      peer?.close()
      guard let mint, let lease, var record = settled else { return }
      record.usage = self.meter.usage
      VoiceUsageLedger.save(record)
      async let revoked: Void = self.revokeSafely(mint, lease: lease)
      await VoiceUsageLedger.settle(record, lease: lease)
      await revoked
    }
  }
}

private extension GeminiVoiceTranscript.Line {
  var wire: [String: Any] { ["seq": seq, "role": role.rawValue, "text": text] }
}

private extension String {
  var capitalizedFirst: String { prefix(1).uppercased() + dropFirst() }
}

/// Tells speech from the room's own steady noise (desktop `sampleLevels`).
struct VoiceSpeechMeter {
  /// RMS above this is the voice talking.
  static let voiceThreshold: Float = 0.01
  private static let quietSpeech: Float = 0.006
  private var noiseFloor = Float.infinity
  private var voiced = 0

  /// Speech rises and falls, a fan does not. It has to last two reads, so a
  /// click or the countdown's own tone does not count.
  mutating func heard(_ mic: Float, muted: Bool) -> Bool {
    guard !muted else {
      voiced = 0
      return false
    }
    noiseFloor = min(mic, noiseFloor * 1.06 + 0.00003)
    voiced = mic > max(Self.quietSpeech, noiseFloor * 3) ? min(4, voiced + 1) : max(0, voiced - 1)
    return voiced >= 2
  }
}

/// Keeps the app running for the last reports of a call.
@MainActor
private final class VoiceBackgroundTask {
  private var id = UIBackgroundTaskIdentifier.invalid

  init() {
    id = UIApplication.shared.beginBackgroundTask(withName: "voice-call-end") { [weak self] in
      MainActor.assumeIsolated { self?.end() }
    }
  }

  func end() {
    guard id != .invalid else { return }
    UIApplication.shared.endBackgroundTask(id)
    id = .invalid
  }
}

/// A screenshot from the computer, small enough for the data channel.
enum VoiceFrame {
  static let maxBytes = 44 * 1024

  static func jpeg(from encoded: String) async -> Data? {
    await Task.detached(priority: .userInitiated) {
      let base64 = encoded.hasPrefix("data:") ? encoded.split(separator: ",", maxSplits: 1).last.map(String.init) ?? "" : encoded
      guard let data = Data(base64Encoded: base64, options: .ignoreUnknownCharacters) else { return nil }
      if data.count <= maxBytes, data.starts(with: [0xFF, 0xD8]) { return data }
      guard let source = CGImageSourceCreateWithData(data as CFData, nil) else { return nil }
      for (side, quality) in [(1024, 0.72), (768, 0.64), (640, 0.54), (480, 0.45)] as [(Int, CGFloat)] {
        guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, [
          kCGImageSourceCreateThumbnailFromImageAlways: true,
          kCGImageSourceCreateThumbnailWithTransform: true,
          kCGImageSourceThumbnailMaxPixelSize: side,
        ] as CFDictionary) else { return nil }
        if let jpeg = UIImage(cgImage: image).jpegData(compressionQuality: quality), jpeg.count <= maxBytes { return jpeg }
      }
      return nil
    }.value
  }
}
