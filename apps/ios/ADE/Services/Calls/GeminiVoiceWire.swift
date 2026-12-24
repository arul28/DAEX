import Foundation

/// Gemini Live's messages on the call's `"events"` data channel. The shapes
/// come from Google's `InteractionWebRTCTransport`, which desktop uses
/// (`geminiVoiceTransport.ts`).
enum GeminiVoiceEvent: Equatable {
  case transcriptStart(id: String, role: VoiceCaption.Role)
  case transcriptDelta(id: String, text: String, interim: Bool)
  case transcriptStop(id: String)
  /// The person spoke over the voice.
  case interrupted
  case audio
  case toolCall(GeminiVoiceToolCall)
  case usage(GeminiVoiceUsage, cumulative: Bool)
  case reconnect
  /// Google ended the interaction, with its last totals when it sent any.
  case ended(GeminiVoiceUsage?)
  case failed(code: String, message: String)
}

struct GeminiVoiceToolCall: Equatable {
  var callId: String
  var name: String
  /// The arguments as JSON, so the event stays a plain value.
  var argumentsJSON: Data

  var arguments: [String: Any] {
    (try? JSONSerialization.jsonObject(with: argumentsJSON)) as? [String: Any] ?? [:]
  }
}

enum GeminiVoiceWire {
  /// One frame holds one event, or `{"events": [...]}`.
  static func events(in frame: Data) -> [GeminiVoiceEvent] {
    guard let object = (try? JSONSerialization.jsonObject(with: frame)) as? [String: Any] else { return [] }
    if let batch = object["events"] as? [[String: Any]] { return batch.compactMap(event) }
    return event(object).map { [$0] } ?? []
  }

  static func event(_ raw: [String: Any]) -> GeminiVoiceEvent? {
    let id = raw["transcript_id"] as? String ?? ""
    switch raw["event_type"] as? String {
    case "output.transcript.start":
      return id.isEmpty ? nil : .transcriptStart(id: id, role: (raw["source"] as? String) == "user" ? .user : .assistant)
    case "output.transcript.delta":
      guard !id.isEmpty else { return nil }
      return .transcriptDelta(
        id: id,
        text: raw["text"] as? String ?? "",
        interim: (raw["transcription_type"] as? String) == "interim"
      )
    case "output.transcript.stop":
      return id.isEmpty ? nil : .transcriptStop(id: id)
    case "output.interrupted":
      return .interrupted
    case "output.audio.start", "output.audio.append":
      return .audio
    case "function_call":
      guard let name = raw["name"] as? String, !name.isEmpty else { return nil }
      let callId = (raw["call_id"] as? String).flatMap { $0.isEmpty ? nil : $0 }
        ?? "call_\(Int(Date().timeIntervalSince1970 * 1000))"
      let arguments = raw["arguments"] as? [String: Any] ?? [:]
      return .toolCall(GeminiVoiceToolCall(
        callId: callId,
        name: name,
        argumentsJSON: (try? JSONSerialization.data(withJSONObject: arguments)) ?? Data("{}".utf8)
      ))
    case "usage_update":
      return .usage(GeminiVoiceUsage(raw: raw["usage"] as? [String: Any] ?? raw), cumulative: false)
    case "interaction.status_update":
      return (raw["usage"] as? [String: Any]).map { .usage(GeminiVoiceUsage(raw: $0), cumulative: true) }
    case "interaction.requires_reconnection":
      return .reconnect
    case "interaction.completed", "interaction.canceled", "interaction.cancelled":
      return .ended((raw["usage"] as? [String: Any]).map(GeminiVoiceUsage.init(raw:)))
    case "error":
      let error = raw["error"] as? [String: Any]
      let code = (error?["code"] as? String) ?? (error?["code"] as? NSNumber)?.stringValue ?? "unknown"
      return .failed(code: code, message: (error?["message"] as? String) ?? (raw["message"] as? String) ?? "")
    default:
      return nil
    }
  }

  // MARK: Sending

  static func input(_ text: String, mode: String) -> [String: Any] {
    ["event_type": "input", "mode": mode, "content": [["type": "text", "text": text]]]
  }

  static func videoFrame(jpeg: Data) -> [String: Any] {
    ["event_type": "input.video.append", "mime_type": "image/jpeg", "data": jpeg.base64EncodedString()]
  }

  /// A function result that fits `maxBytes`. Google waits for one answer per
  /// call, so a result too long to send becomes a short error the voice can
  /// say, never nothing.
  static func functionResult(callId: String, name: String, isError: Bool, result: Any, maxBytes: Int) -> Data? {
    func encode(_ isError: Bool, _ result: Any) -> Data? {
      let event: [String: Any] = [
        "event_type": "function_result", "call_id": callId, "name": name, "is_error": isError, "result": result,
      ]
      guard JSONSerialization.isValidJSONObject(event) else { return nil }
      return try? JSONSerialization.data(withJSONObject: event)
    }
    if let whole = encode(isError, result), whole.count <= maxBytes { return whole }
    return encode(true, ["error": "The answer is too long to read out. Tell the user to look at it in the chat."])
  }
}

/// Token counts for `/voice/usage`, as Google reports them. The cached count is
/// a part of the input counts; the server takes it out when it prices a call.
struct GeminiVoiceUsage: Equatable, Codable {
  var inputAudio = 0
  var inputVideo = 0
  var inputText = 0
  var cachedInput = 0
  var outputAudio = 0
  var outputText = 0
  /// Google searches the voice ran, which Google bills one by one.
  var searches = 0

  init() {}

  init(raw: [String: Any]) {
    func count(_ value: Any?) -> Int { Swift.max(0, (value as? NSNumber)?.intValue ?? 0) }
    func sum(_ key: String, _ matches: (String) -> Bool = { _ in true }) -> Int {
      ((raw[key] as? [[String: Any]]) ?? []).reduce(0) { total, item in
        matches((item["modality"] as? String ?? "").lowercased()) ? total + count(item["tokens"]) : total
      }
    }
    let isAudio: (String) -> Bool = { $0.contains("audio") }
    let isVideo: (String) -> Bool = { $0.contains("video") || $0.contains("image") }
    let isText: (String) -> Bool = { !isAudio($0) && !isVideo($0) }

    inputAudio = sum("input_tokens_by_modality", isAudio)
    inputVideo = sum("input_tokens_by_modality", isVideo)
    inputText = sum("input_tokens_by_modality", isText)
    if inputAudio + inputVideo + inputText == 0 { inputText = count(raw["total_input_tokens"]) }
    cachedInput = raw["total_cached_tokens"] == nil ? sum("cached_tokens_by_modality") : count(raw["total_cached_tokens"])
    outputAudio = sum("output_tokens_by_modality", isAudio)
    outputText = sum("output_tokens_by_modality", isText) + count(raw["total_thought_tokens"])
    if outputAudio + outputText == 0 { outputText = count(raw["total_output_tokens"]) }
    searches = ((raw["grounding_tool_count"] as? [[String: Any]]) ?? []).reduce(0) { total, item in
      (item["type"] as? String) == "google_search" ? total + count(item["count"]) : total
    }
  }

  static func + (a: Self, b: Self) -> Self {
    var out = a
    out.inputAudio += b.inputAudio
    out.inputVideo += b.inputVideo
    out.inputText += b.inputText
    out.cachedInput += b.cachedInput
    out.outputAudio += b.outputAudio
    out.outputText += b.outputText
    out.searches += b.searches
    return out
  }

  /// The larger of each count.
  func max(_ other: Self) -> Self {
    var out = self
    out.inputAudio = Swift.max(inputAudio, other.inputAudio)
    out.inputVideo = Swift.max(inputVideo, other.inputVideo)
    out.inputText = Swift.max(inputText, other.inputText)
    out.cachedInput = Swift.max(cachedInput, other.cachedInput)
    out.outputAudio = Swift.max(outputAudio, other.outputAudio)
    out.outputText = Swift.max(outputText, other.outputText)
    out.searches = Swift.max(searches, other.searches)
    return out
  }
}

/// Google sends steps (`usage_update`) and running totals. The two are never
/// added up: a total can arrive before the step it already holds.
struct GeminiVoiceUsageMeter: Equatable {
  private var steps = GeminiVoiceUsage()
  private var total = GeminiVoiceUsage()
  private var isFinal = false

  mutating func add(_ usage: GeminiVoiceUsage, cumulative: Bool) {
    if cumulative { total = total.max(usage) } else { steps = steps + usage }
  }

  /// The totals Google closes a call with.
  mutating func finish(_ usage: GeminiVoiceUsage?) {
    guard let usage else { return }
    total = total.max(usage)
    isFinal = total != GeminiVoiceUsage()
  }

  /// A dropped call never got its last total, so the steps after it still count.
  var usage: GeminiVoiceUsage { isFinal ? total : total.max(steps) }
}

/// The captions on the call page, and the finished lines the chat's record keeps.
struct GeminiVoiceTranscript: Equatable {
  struct Line: Equatable {
    var seq: Int
    var role: VoiceCaption.Role
    var text: String
  }

  static let shownCaptions = 60

  private(set) var captions: [VoiceCaption] = []
  /// Finished lines the brain has not confirmed. `seq` starts at 1 and lets
  /// the brain drop a line it already has.
  private(set) var unsent: [Line] = []
  private var nextSeq = 1
  private var open: [String: (role: VoiceCaption.Role, text: String)] = [:]
  private var openOrder: [String] = []

  static func == (a: Self, b: Self) -> Bool {
    a.captions == b.captions && a.unsent == b.unsent && a.openOrder == b.openOrder
  }

  mutating func start(id: String, role: VoiceCaption.Role) {
    if open[id] == nil { openOrder.append(id) }
    open[id] = (role, "")
  }

  /// Returns who is speaking.
  @discardableResult
  mutating func append(id: String, text: String, interim: Bool) -> VoiceCaption.Role {
    if open[id] == nil { start(id: id, role: .assistant) }
    let role = open[id]!.role
    let spoken = open[id]!.text + text
    // An interim text is a guess the next message replaces, so it is shown, not kept.
    if !interim { open[id]!.text = spoken }
    show(id: id, role: role, text: spoken, final: false)
    return role
  }

  mutating func stop(id: String) {
    guard let line = open.removeValue(forKey: id) else { return }
    openOrder.removeAll { $0 == id }
    let text = line.text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !text.isEmpty else { return }
    show(id: id, role: line.role, text: text, final: true)
    unsent.append(Line(seq: nextSeq, role: line.role, text: String(text.prefix(16_000))))
    nextSeq += 1
  }

  /// A hang-up in the middle of a sentence keeps the words so far.
  mutating func stopAll() {
    for id in openOrder { stop(id: id) }
  }

  mutating func confirm(through seq: Int) {
    unsent.removeAll { $0.seq <= seq }
  }

  private mutating func show(id: String, role: VoiceCaption.Role, text: String, final: Bool) {
    let shown = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !shown.isEmpty else { return }
    let caption = VoiceCaption(id: id, role: role, text: shown, final: final)
    if let index = captions.firstIndex(where: { $0.id == id }) {
      captions[index] = caption
    } else {
      captions.append(caption)
      captions.removeFirst(max(0, captions.count - Self.shownCaptions))
    }
  }
}
