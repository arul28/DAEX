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
    engine = (record["engine"] as? String).flatMap(Engine.init) ?? .auto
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
      "enabled": enabled, "engine": engine.rawValue, "personality": personality.rawValue,
      "customPersonality": customPersonality, "voice": voice, "voiceExplicit": voiceExplicit,
      "geminiVoice": geminiVoice, "soundCues": soundCues, "preferredName": preferredName,
      "updates": updates.rawValue, "language": language,
    ]
  }

  /// `stored` with only the fields that differ from `previous` replaced.
  func merged(into stored: Any?, changedFrom previous: VoicePreferences) -> [String: Any] {
    var out = (stored as? [String: Any]) ?? [:]
    let before = previous.wire
    for (key, value) in wire where !((before[key] as? NSObject)?.isEqual(value) ?? false) || out[key] == nil {
      out[key] = value
    }
    return out
  }
}

/// Decides when a quiet call hangs up. Only real silence counts: nobody is
/// talking, and nothing is on its way that would make the voice talk.
struct VoiceSilenceRule: Equatable {
  /// Same as desktop (`voiceCallConnection.ts`).
  static let hangUpAfter: TimeInterval = 30
  static let warnBefore: TimeInterval = 10
  /// The end of a silent call even while an agent works or the person is muted.
  static let ceiling: TimeInterval = 10 * 60

  enum Verdict: Equatable {
    case keep
    /// Seconds left; the tone plays once on entering this.
    case warn(Int)
    case hangUp(VoiceEndReason)
  }

  /// The last moment anyone spoke or a turn moved.
  private(set) var lastSound: Date

  init(startedAt: Date) { lastSound = startedAt }

  mutating func heard(at now: Date) { lastSound = max(lastSound, now) }

  /// - Parameters:
  ///   - answerPending: a lookup runs, or an agent works and will report back.
  ///   - muted: the person muted the call to keep it open.
  func verdict(now: Date, answerPending: Bool, muted: Bool) -> Verdict {
    let silent = now.timeIntervalSince(lastSound)
    if silent >= Self.ceiling { return .hangUp(.ceilingTimeout) }
    if answerPending || muted { return .keep }
    let left = Self.hangUpAfter - silent
    if left <= 0 { return .hangUp(.idleTimeout) }
    return left <= Self.warnBefore ? .warn(Int(left.rounded(.up))) : .keep
  }
}
