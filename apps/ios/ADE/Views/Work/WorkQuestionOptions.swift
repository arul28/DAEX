import SwiftUI

// What the answers on a question card show besides their words, all read from
// what the agent sent: Claude sends a picture with a choice, Codex only a line
// of text. Desktop twin: `shared/questionOptions.ts`; keep the two in step.

// MARK: - Words

extension WorkPendingQuestionOption {
  /// Claude, Codex and Antigravity mark their own pick inside the label: the
  /// same choice with that read into the flag. `value`, which the agent gets
  /// back, is never touched.
  func readingPickMark() -> WorkPendingQuestionOption {
    let words = label
      .replacing(/^\s*[(\[](?i:recommended)[)\]]\s*|\s*[(\[](?i:recommended)[)\]]\s*$/, with: "")
      .trimmingCharacters(in: .whitespacesAndNewlines)
    guard !words.isEmpty, words != label.trimmingCharacters(in: .whitespacesAndNewlines) else { return self }
    return WorkPendingQuestionOption(
      label: words, value: value, description: description, recommended: true, preview: preview, previewFormat: previewFormat
    )
  }

  var isPictured: Bool { !(preview ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
}

/// How a choice reads on the card: its words without a color's code, and the
/// colors it names.
struct WorkOptionFace: Equatable {
  let label: String
  let colors: [UInt32]
  /// The codes taken out of the label, as written.
  let colorCode: String?

  init(_ option: WorkPendingQuestionOption) {
    let words = option.label.trimmingCharacters(in: .whitespacesAndNewlines)
    let inLabel = Self.hexColors(in: words)
    let name = inLabel.isEmpty ? words : words
      .replacing(Self.hexColor, with: "")
      .replacing(/[(\[][\s,\/]*[)\]]/, with: "")
      .replacing(/[\s,:\/–-]+$/, with: "")
      .replacing(/\s{2,}/, with: " ")
      .trimmingCharacters(in: .whitespaces)
    label = name.isEmpty ? words : name
    colorCode = name.isEmpty || inLabel.isEmpty ? nil : inLabel.joined(separator: " ")
    var seen: [UInt32] = []
    for code in inLabel.isEmpty ? Self.hexColors(in: option.description ?? "") : inLabel {
      let digits = code.dropFirst()
      let full = digits.count == 3 ? digits.map { "\($0)\($0)" }.joined() : String(digits)
      if let color = UInt32(full, radix: 16), !seen.contains(color) { seen.append(color) }
    }
    colors = Array(seen.prefix(5))
  }

  /// `#4F46E5`, or a short `#fff`. Three digits alone are an issue number.
  private static var hexColor: Regex<Substring> {
    /#(?:[0-9A-Fa-f]{6}|(?=[0-9A-Fa-f]{0,2}[A-Fa-f])[0-9A-Fa-f]{3})(?![0-9A-Za-z])/
  }

  private static func hexColors(in text: String) -> [String] {
    text.contains("#") ? text.matches(of: hexColor).map { String($0.output) } : []
  }
}

/// How the answers are laid out, by what they carry.
enum WorkAnswerLayout: Equatable {
  /// A choice has a picture: each is its picture, with its words under it.
  case pictures
  /// More pictures than fit side by side: one line each, and "View" opens its picture.
  case list
  /// A choice has a line about it.
  case tiles
  /// Short words only: replies, side by side.
  case bubbles
  /// Long words only.
  case rows

  static func of(_ options: [WorkPendingQuestionOption]) -> WorkAnswerLayout {
    if options.contains(where: \.isPictured) { return options.count > 3 ? .list : .pictures }
    if options.contains(where: { !($0.description ?? "").isEmpty }) { return .tiles }
    return options.allSatisfy { WorkOptionFace($0).label.count <= 42 } ? .bubbles : .rows
  }
}

extension WorkPendingQuestion {
  /// Its header, unless the host made one up ("Question 2") because the agent sent none.
  var ownHeader: String? {
    guard let header = header?.trimmingCharacters(in: .whitespacesAndNewlines), !header.isEmpty,
          header.wholeMatch(of: /(?i)question( \d+)?/) == nil else { return nil }
    return header
  }

  /// Its tab: the header, else what was answered, else its number.
  func tabName(index: Int, picks: Set<String>, note: String) -> String {
    if let ownHeader { return ownHeader }
    let picked = options.filter { picks.contains($0.value) }.map { WorkOptionFace($0).label }.joined(separator: ", ")
    if !picked.isEmpty { return picked }
    let typed = isSecret ? "" : note.trimmingCharacters(in: .whitespacesAndNewlines).prefix { !$0.isNewline }
    return typed.isEmpty ? "Question \(index + 1)" : String(typed)
  }

  /// What the text field is for right now (desktop `notePlaceholder`).
  func notePlaceholder(hasPick: Bool, isNarrow: Bool = false) -> String {
    if hasPick { return "Add a note" }
    if let placeholder { return placeholder }
    return options.isEmpty ? "Your answer" : isNarrow ? "Or type…" : "Or type an answer"
  }
}

// MARK: - The real thing a choice names

/// A real tool's logo, from the desktop app's own list. A name that starts
/// with "=" counts only when it is the whole answer.
struct WorkToolLogo: Decodable {
  let id: String
  let names: [String]
  let color: String
  let path: String

  /// Read with the first question that has choices.
  @MainActor static let all: [WorkToolLogo] = {
    struct File: Decodable { let logos: [WorkToolLogo] }
    guard let url = Bundle.main.url(forResource: "toolLogos", withExtension: "json"),
          let data = try? Data(contentsOf: url), let file = try? JSONDecoder().decode(File.self, from: data) else {
      assertionFailure("toolLogos.json is not in the app")
      return []
    }
    return file.logos
  }()

  /// The first tool an answer names. Case matters: "React" is one, "react to it" is not.
  static func named(by label: String, in logos: [WorkToolLogo]) -> WorkToolLogo? {
    let whole = label.replacing(/\s+v?\d[\d.]*$/, with: "")
    var found: (logo: WorkToolLogo, at: String.Index, length: Int)?
    for logo in logos {
      for name in logo.names {
        if name.hasPrefix("=") {
          if whole == name.dropFirst() { return logo }
          continue
        }
        guard let range = label.range(of: name),
              range.lowerBound == label.startIndex || !isWordCharacter(label[label.index(before: range.lowerBound)]),
              range.upperBound == label.endIndex || !isWordCharacter(label[range.upperBound]) else { continue }
        if let best = found, best.at < range.lowerBound || (best.at == range.lowerBound && best.length >= name.count) { continue }
        found = (logo, range.lowerBound, name.count)
      }
    }
    return found?.logo
  }

  private static func isWordCharacter(_ character: Character) -> Bool {
    character.isASCII && (character.isLetter || character.isNumber)
  }
}

/// An answer that starts with a model or its maker wears that provider's logo.
func workProviderNamed(by label: String) -> String? {
  if label.prefixMatch(of: /(Claude|Opus|Sonnet|Haiku|Fable)\b/) != nil { return "claude" }
  if label.prefixMatch(of: /(Codex\b|GPT-\d)/) != nil { return "codex" }
  return label.prefixMatch(of: /(Gemini|Grok|Kimi|Qwen|DeepSeek)\b/).map { $0.output.1.lowercased() }
}

/// What an answer does, by its first word (desktop `ACTIONS`).
struct WorkOptionAction {
  let symbol: String
  let color: UInt32

  static func of(_ label: String) -> WorkOptionAction? {
    let word = label.prefixMatch(of: /(?i)(try again|roll back|re-run|don['’]t|[a-z]+)(?![a-z])/).map { $0.output.1.lowercased() }
    switch word {
    case "delete", "remove", "discard", "drop", "erase", "clear": return .init(symbol: "trash.fill", color: 0xD2353C)
    case "keep", "save", "leave": return .init(symbol: "bookmark.fill", color: 0x5647CF)
    case "yes", "allow", "approve", "accept", "ok", "okay", "sure", "confirm": return .init(symbol: "checkmark", color: 0x17804A)
    case "no", "not", "don't", "don’t", "deny", "reject", "cancel", "stop", "skip", "never": return .init(symbol: "xmark", color: 0x5A5470)
    case "wait", "later", "snooze", "pause", "hold": return .init(symbol: "clock.fill", color: 0xA86108)
    case "merge": return .init(symbol: "arrow.triangle.merge", color: 0x7A3EC4)
    case "ship", "deploy", "release", "publish", "launch": return .init(symbol: "paperplane.fill", color: 0x7A3EC4)
    case "retry", "try again", "restart", "rerun", "re-run", "refresh": return .init(symbol: "arrow.clockwise", color: 0x1A6FD6)
    case "undo", "revert", "restore", "roll back": return .init(symbol: "arrow.uturn.backward", color: 0xA86108)
    case "edit", "change", "rename", "rewrite", "fix", "update": return .init(symbol: "pencil", color: 0x1A6FD6)
    case "add", "create", "new", "make": return .init(symbol: "plus", color: 0x17804A)
    case "run", "start", "continue", "go": return .init(symbol: "play.fill", color: 0x17804A)
    case "review", "look", "show", "open", "view", "check": return .init(symbol: "eye.fill", color: 0x1A6FD6)
    default: return nil
    }
  }

  /// Every choice is something to do, so each wears its action: a list with only some of them reads as uneven.
  static func isEvery(_ options: [WorkPendingQuestionOption]) -> Bool {
    options.count > 1 && options.allSatisfy { of(WorkOptionFace($0).label) != nil }
  }
}

extension WorkPendingQuestionOption {
  /// Something is gone for good once this is sent.
  var deletes: Bool { WorkOptionAction.of(label)?.symbol == "trash.fill" }
}

/// The colors a choice names, a model's logo or a tool's; with `showsAction`,
/// else what it does. Nothing where it names none: nothing is guessed.
struct WorkOptionGlyph: View {
  let face: WorkOptionFace
  var size: CGFloat = 32
  var showsAction = false
  var isPicked = false
  /// Around a swatch, so a color stays apart from the tile it is on.
  var edge: Color = ADEColor.textPrimary.opacity(0.24)

  var body: some View {
    let shape = RoundedRectangle(cornerRadius: size * 0.29, style: .continuous)
    if !face.colors.isEmpty {
      HStack(spacing: 0) {
        ForEach(face.colors, id: \.self) { color in
          settingsProviderHexColor(color).frame(width: face.colors.count == 1 ? size : size / 2)
        }
      }
      .frame(height: size)
      .clipShape(shape)
      .overlay(shape.strokeBorder(edge, lineWidth: 1))
      .accessibilityHidden(true)
    } else if let provider = workProviderNamed(by: face.label) {
      ADEBrandTile(brand: .provider(provider), size: size)
    } else if let logo = WorkToolLogo.named(by: face.label, in: WorkToolLogo.all),
              let color = UInt32(logo.color.dropFirst(), radix: 16) {
      settingsProviderHexColor(color)
        .frame(width: size, height: size)
        .overlay {
          WorkToolLogoShape(path: logo.path)
            .fill(WorkCardContrast.ratio(0xFFFFFF, color) >= 2 ? .white : settingsProviderHexColor(0x17171A))
            .frame(width: size * 0.62, height: size * 0.62)
        }
        .clipShape(shape)
        .overlay(shape.strokeBorder(.white.opacity(0.16), lineWidth: 1))
        .accessibilityHidden(true)
    } else if showsAction, let action = WorkOptionAction.of(face.label) {
      let color = settingsProviderHexColor(action.color)
      Image(systemName: action.symbol)
        .font(.system(size: size * 0.45, weight: .bold))
        .foregroundStyle(color)
        .frame(width: size, height: size)
        .background(isPicked ? .white : color.opacity(0.14), in: shape)
        .accessibilityHidden(true)
    }
  }
}

/// A logo drawn on a 24-point grid.
private struct WorkToolLogoShape: Shape {
  let path: String

  func path(in rect: CGRect) -> Path {
    (SvgPathParser.parseStrict(path, maxLength: SvgPathParser.bundledMaxLength) ?? Path()).applying(
      CGAffineTransform(translationX: rect.minX, y: rect.minY).scaledBy(x: rect.width / 24, y: rect.height / 24)
    )
  }
}

/// WCAG contrast between two solid colors.
enum WorkCardContrast {
  static func luminance(_ hex: UInt32) -> Double {
    let parts = [16, 8, 0].map { shift -> Double in
      let part = Double((hex >> UInt32(shift)) & 0xFF) / 255
      return part <= 0.03928 ? part / 12.92 : pow((part + 0.055) / 1.055, 2.4)
    }
    return 0.2126 * parts[0] + 0.7152 * parts[1] + 0.0722 * parts[2]
  }

  static func ratio(_ a: UInt32, _ b: UInt32) -> Double {
    let (one, two) = (luminance(a), luminance(b))
    return (max(one, two) + 0.05) / (min(one, two) + 0.05)
  }
}
