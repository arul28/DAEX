import Foundation

/// Who a call reaches: a scout, or one project chat.
enum VoiceCallTarget: Hashable {
  case scout(botId: String)
  case chat(sessionId: String)
}

/// The voice backend a call runs on. Mirrors `VoiceEngine` in
/// `apps/desktop/src/shared/codexVoice.ts`.
enum VoiceEngine: String, Equatable {
  /// Gemini Live 1, included in a paid plan.
  case daex
  /// GPT-Live on the person's own ChatGPT sign-in.
  case codex
}

struct VoiceEnginePlan: Equatable {
  var primary: VoiceEngine?
  var fallback: VoiceEngine?
}

/// Desktop `resolveVoiceEngine`: which backend to try, and which one next.
func resolveVoiceEngine(_ preference: VoicePreferences.Engine, daexReady: Bool, codexReady: Bool) -> VoiceEnginePlan {
  let order: [VoiceEngine] = preference == .codex ? [.codex, .daex] : [.daex, .codex]
  let ready = order.filter { $0 == .daex ? daexReady : codexReady }
  return VoiceEnginePlan(primary: ready.first, fallback: ready.count > 1 ? ready[1] : nil)
}

/// Why a call ended. The raw values are the ones `chat.stopGeminiVoice` takes.
enum VoiceEndReason: String {
  case user
  case voice
  case idleTimeout = "idle_timeout"
  case ceilingTimeout = "ceiling_timeout"
  case error
}

struct VoiceCaption: Identifiable, Equatable {
  enum Role: String { case user, assistant }
  var id: String
  var role: Role
  var text: String
  var final: Bool
}

/// The account's voice settings (`codexVoice`), shared with desktop and web.
///
/// The stored object is kept whole: a value or field this build does not know
/// must survive a change made here (`merged(into:)`), or an older phone would
/// undo a newer desktop's choice on every device.
struct VoicePreferences: Equatable {
  enum Engine: String, CaseIterable { case auto, daex, codex }
  enum Personality: String, CaseIterable { case playful, calm, focused, coach, custom }
  enum Updates: String, CaseIterable { case chatty, balanced, quiet }

  static let accountKey = "codexVoice"
  static let defaultGeminiVoice = "Fola"
  static let defaultCodexVoice = "cove"
  static let geminiVoices = [
    "Fola", "Zephyr", "Puck", "Charon", "Kore", "Fenrir", "Aoede", "Leda", "Orus", "Sulafat", "Achird",
    "Vindemiatrix", "Callirrhoe", "Autonoe", "Enceladus", "Iapetus", "Umbriel", "Algieba", "Despina", "Erinome",
    "Algenib", "Rasalgethi", "Laomedeia", "Achernar", "Alnilam", "Schedar", "Gacrux", "Pulcherrima",
    "Zubenelgenubi", "Sadachbia", "Sadaltager",
  ]
  static let codexVoices = [
    "cove", "juniper", "maple", "spruce", "ember", "vale", "breeze", "arbor", "sol", "aube", "bubbie", "haetsal",
    "hanul", "himari", "leher", "miko", "neer", "porto", "rindo", "rio", "rivage", "selva", "sonna", "tinta", "viola",
  ]

  var enabled = true
  var engine = Engine.auto
  var personality = Personality.playful
  var customPersonality = ""
  var voice = VoicePreferences.defaultCodexVoice
  var voiceExplicit = false
  var geminiVoice = VoicePreferences.defaultGeminiVoice
  var soundCues = true
  var preferredName = ""
  var updates = Updates.balanced
  var language = ""

  init() {}

  /// Desktop `normalizeCodexVoicePreferences`.
  init(stored: Any?) {
    guard let record = stored as? [String: Any] else { return }
    func text(_ key: String, _ limit: Int) -> String {
      String(((record[key] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines).prefix(limit))
    }
    enabled = (record["enabled"] as? Bool) != false
    // v1.2.148 to v1.2.151 saved `daex` for everyone, so without the mark that
    // the person picked it, it reads as `auto`.
    let savedEngine = (record["engine"] as? String).flatMap(Engine.init) ?? .auto
    engine = savedEngine == .daex && (record["engineExplicit"] as? Bool) != true ? .auto : savedEngine
    personality = (record["personality"] as? String).flatMap(Personality.init) ?? .playful
    customPersonality = text("customPersonality", 600)
    let savedVoice = text("voice", 64)
    let explicit = (record["voiceExplicit"] as? Bool) == true && !savedVoice.isEmpty
    voice = explicit || Self.codexVoices.contains(savedVoice) ? savedVoice : Self.defaultCodexVoice
    voiceExplicit = explicit || (record["voiceExplicit"] == nil && voice != Self.defaultCodexVoice)
    let savedGemini = text("geminiVoice", 64)
    geminiVoice = Self.geminiVoices.contains(savedGemini) ? savedGemini : Self.defaultGeminiVoice
    soundCues = (record["soundCues"] as? Bool) != false
    preferredName = text("preferredName", 60)
    updates = (record["updates"] as? String).flatMap(Updates.init) ?? .balanced
    language = text("language", 60)
  }

  /// The JSON a brain's `preferences` argument takes.
  var wire: [String: Any] {
    [
      "enabled": enabled, "engine": engine.rawValue, "engineExplicit": engine == .daex,
      "personality": personality.rawValue,
      "customPersonality": customPersonality, "voice": voice, "voiceExplicit": voiceExplicit,
      "geminiVoice": geminiVoice, "soundCues": soundCues, "preferredName": preferredName,
      "updates": updates.rawValue, "language": language,
    ]
  }

  /// Keys whose wire values differ from `previous`.
  func changedKeys(from previous: VoicePreferences) -> Set<String> {
    let before = previous.wire
    var keys = Set<String>()
    for (key, value) in wire where !((before[key] as? NSObject)?.isEqual(value) ?? false) {
      keys.insert(key)
    }
    return keys
  }

  /// `stored` with only `keys` (and any missing keys) replaced from this value.
  func merged(into stored: Any?, keys: Set<String>) -> [String: Any] {
    var out = (stored as? [String: Any]) ?? [:]
    for (key, value) in wire where keys.contains(key) || out[key] == nil {
      out[key] = value
    }
    return out
  }

  /// `stored` with only the fields that differ from `previous` replaced.
  func merged(into stored: Any?, changedFrom previous: VoicePreferences) -> [String: Any] {
    merged(into: stored, keys: changedKeys(from: previous))
  }
}

/// Decides when a call ends by itself: after real silence, or at the length
/// limit. Only real silence counts: nobody is talking, and nothing is on its
/// way that would make the voice talk. Mirrors desktop `voiceCallConnection.ts`.
struct VoiceCallClock: Equatable {
  static let hangUpAfter: TimeInterval = 30
  static let warnBefore: TimeInterval = 10
  /// Desktop `VOICE_CALL_LIMIT_MS` and `VOICE_CALL_WARNING_MS`.
  static let limit: TimeInterval = 10 * 60
  static let warning: TimeInterval = 9 * 60
  /// How long a brain that ends the call at the limit itself may be late.
  static let brainMargin: TimeInterval = 5

  enum Verdict: Equatable {
    case keep
    /// Seconds until the silence ends the call.
    case quiet(Int)
    /// Seconds until the length limit ends it.
    case lastMinute(Int)
    case hangUp(VoiceEndReason)
  }

  let startedAt: Date
  /// The length the brain announced. Nil: an older brain, so this phone has the
  /// voice say the warning and ends the call.
  let brainLimit: TimeInterval?
  private(set) var warned = false
  /// The last moment that was not silence.
  private var notIdleAt: Date

  init(startedAt: Date, brainLimit: TimeInterval? = nil) {
    self.startedAt = startedAt
    self.brainLimit = brainLimit
    notIdleAt = startedAt
  }

  /// Someone spoke, or an answer is still on its way.
  mutating func notIdle(at now: Date) { notIdleAt = max(notIdleAt, now) }

  /// Has the voice say the warning, once, when that is up to this phone. A
  /// `send` that failed is tried again.
  mutating func warn(now: Date, send: () -> Bool) {
    guard brainLimit == nil, !warned, now.timeIntervalSince(startedAt) >= Self.warning else { return }
    warned = send()
  }

  func verdict(now: Date) -> Verdict {
    let length = brainLimit ?? Self.limit
    let left = length - now.timeIntervalSince(startedAt)
    if left <= (brainLimit == nil ? 0 : -Self.brainMargin) { return .hangUp(.ceilingTimeout) }
    let quietLeft = Self.hangUpAfter - now.timeIntervalSince(notIdleAt)
    if quietLeft <= 0 { return .hangUp(.idleTimeout) }
    if quietLeft <= Self.warnBefore { return .quiet(Int(quietLeft.rounded(.up))) }
    if left <= Self.limit - Self.warning { return .lastMinute(max(0, Int(left.rounded(.up)))) }
    return .keep
  }
}
