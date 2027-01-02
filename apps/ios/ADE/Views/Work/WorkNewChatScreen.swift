import CryptoKit
import Foundation
import SwiftUI
import os

private let workAutoLaneNamingLog = Logger(subsystem: "com.ade.ios", category: "AutoLaneNaming")

struct WorkAutoLaneNameSuggestion {
  let name: String
  let hostApplied: Bool
}


@MainActor
protocol WorkAutoLaneNamingClient: AnyObject {
  func supportsRemoteAction(_ action: String) -> Bool

  func suggestLaneName(
    laneId: String,
    prompt: String,
    modelId: String,
    fallbackName: String,
    temporaryBranch: String?,
    attachments: [AgentChatFileRef],
    targetProjectId: String?,
    targetProjectRootPath: String?
  ) async throws -> WorkAutoLaneNameSuggestion

  func renameLane(
    _ laneId: String,
    name: String,
    targetProjectId: String?,
    targetProjectRootPath: String?
  ) async throws
}

extension SyncService: WorkAutoLaneNamingClient {}

enum WorkAutoLaneNamingSurface: String {
  case workNewChat = "work_new_chat"
  case hubComposer = "hub_composer"
}

enum WorkAutoLaneNamingOutcome: Equatable {
  case missingModel
  case keptFallback
  case renamed(String)
  case suggestFailed(String)
  case renameFailed(String)
}

struct WorkProjectCommandScope: Equatable {
  let projectId: String?
  let projectRootPath: String?
}

private func workNonEmptyScopeValue(_ value: String?) -> String? {
  let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
  return trimmed.isEmpty ? nil : trimmed
}

private func workShellProjectRootCandidate(from path: String?) -> String? {
  guard let normalized = syncNormalizedProjectRootScope(path) else { return nil }
  if let range = normalized.range(of: "/.daex/worktrees/") ?? normalized.range(of: "/.ade/worktrees/") {
    return String(normalized[..<range.lowerBound])
  }
  return normalized
}

private func workUniqueRoots(_ roots: [String?]) -> [String] {
  var seen = Set<String>()
  return roots.compactMap { root in
    guard let root, !seen.contains(root) else { return nil }
    seen.insert(root)
    return root
  }
}

private func workAutoLaneNamingErrorIsTransient(_ message: String) -> Bool {
  let value = message.lowercased()
  let permanentMarkers = [
    "disabled", "not authenticated", "no authenticated", "unsupported",
    "capability", "invalid structured", "invalid output", "manual",
    "branch safety",
  ]
  if permanentMarkers.contains(where: { value.contains($0) }) {
    return false
  }
  return ["timeout", "timed out", "temporar", "rate limit", "connection", "unavailable"]
    .contains { value.contains($0) }
}

func workShellProjectScope(
  for lane: LaneSummary,
  projects: [MobileProjectSummary]
) -> WorkProjectCommandScope {
  let laneProjectId = workNonEmptyScopeValue(lane.projectId)
  let projectById = laneProjectId.flatMap { id in projects.first { $0.id == id } }
  let expectedRoots = workUniqueRoots([
    workShellProjectRootCandidate(from: lane.attachedRootPath),
    workShellProjectRootCandidate(from: lane.worktreePath),
  ])

  let projectByLanePath = projects.first { project in
    guard let root = syncNormalizedProjectRootScope(project.rootPath) else { return false }
    return expectedRoots.contains(root)
  }

  let project = laneProjectId == nil ? projectByLanePath : projectById
  let projectId = laneProjectId ?? project?.id
  let rootPath = syncNormalizedProjectRootScope(project?.rootPath)

  return WorkProjectCommandScope(projectId: projectId, projectRootPath: rootPath)
}

@discardableResult
@MainActor
func workRunAutoLaneAiRename(
  laneId: String,
  opener: String,
  fallbackName: String,
  modelId: String,
  temporaryBranch: String? = nil,
  attachments: [AgentChatFileRef] = [],
  syncService: WorkAutoLaneNamingClient,
  surface: WorkAutoLaneNamingSurface,
  targetProjectId: String? = nil,
  targetProjectRootPath: String? = nil,
  maxAttempts: Int = 2,
  retryDelayNanoseconds: UInt64 = 750_000_000,
  refreshLanes: (@MainActor () async -> Void)? = nil
) async -> WorkAutoLaneNamingOutcome {
  let trimmedModelId = modelId.trimmingCharacters(in: .whitespacesAndNewlines)
  guard !trimmedModelId.isEmpty else {
    workAutoLaneNamingLog.error(
      "auto_lane_naming_skipped_missing_model surface=\(surface.rawValue, privacy: .public) lane=\(laneId, privacy: .public)"
    )
    return .missingModel
  }

  let actionAdvertised = syncService.supportsRemoteAction("lanes.suggestName")
  workAutoLaneNamingLog.notice(
    "auto_lane_naming_start surface=\(surface.rawValue, privacy: .public) lane=\(laneId, privacy: .public) model=\(trimmedModelId, privacy: .public) targetProject=\(targetProjectId ?? "active", privacy: .public) advertised=\(actionAdvertised, privacy: .public)"
  )

  let attempts = max(1, maxAttempts)
  for attempt in 1...attempts {
    do {
      workAutoLaneNamingLog.notice(
        "auto_lane_naming_suggest_attempt surface=\(surface.rawValue, privacy: .public) lane=\(laneId, privacy: .public) attempt=\(attempt, privacy: .public)"
      )
      let suggestion = try await syncService.suggestLaneName(
        laneId: laneId,
        prompt: opener,
        modelId: trimmedModelId,
        fallbackName: fallbackName,
        temporaryBranch: temporaryBranch,
        attachments: attachments,
        targetProjectId: targetProjectId,
        targetProjectRootPath: targetProjectRootPath
      )
      let suggested = suggestion.name.trimmingCharacters(in: .whitespacesAndNewlines)

      if suggestion.hostApplied {
        if let refreshLanes {
          await refreshLanes()
        }
        return suggested.isEmpty || suggested == fallbackName
          ? .keptFallback
          : .renamed(suggested)
      }

      guard !suggested.isEmpty, suggested != fallbackName else {
        workAutoLaneNamingLog.notice(
          "auto_lane_naming_kept_fallback surface=\(surface.rawValue, privacy: .public) lane=\(laneId, privacy: .public) attempt=\(attempt, privacy: .public)"
        )
        return .keptFallback
      }

      do {
        try await syncService.renameLane(
          laneId,
          name: suggested,
          targetProjectId: targetProjectId,
          targetProjectRootPath: targetProjectRootPath
        )
        workAutoLaneNamingLog.notice(
          "auto_lane_naming_renamed surface=\(surface.rawValue, privacy: .public) lane=\(laneId, privacy: .public) name=\(suggested, privacy: .public)"
        )
        if let refreshLanes {
          await refreshLanes()
        }
        return .renamed(suggested)
      } catch {
        let message = error.localizedDescription
        workAutoLaneNamingLog.error(
          "auto_lane_naming_rename_failed surface=\(surface.rawValue, privacy: .public) lane=\(laneId, privacy: .public) error=\(message, privacy: .public)"
        )
        return .renameFailed(message)
      }
    } catch {
      let message = error.localizedDescription
      if attempt < attempts && workAutoLaneNamingErrorIsTransient(message) {
        workAutoLaneNamingLog.warning(
          "auto_lane_naming_suggest_retrying surface=\(surface.rawValue, privacy: .public) lane=\(laneId, privacy: .public) attempt=\(attempt, privacy: .public) error=\(message, privacy: .public)"
        )
        if retryDelayNanoseconds > 0 {
          try? await Task.sleep(nanoseconds: retryDelayNanoseconds)
        }
        continue
      }
      workAutoLaneNamingLog.error(
        "auto_lane_naming_suggest_failed surface=\(surface.rawValue, privacy: .public) lane=\(laneId, privacy: .public) attempts=\(attempt, privacy: .public) error=\(message, privacy: .public)"
      )
      return .suggestFailed(message)
    }
  }

  return .suggestFailed("Auto lane naming did not complete.")
}

enum WorkNewSessionMode: String, CaseIterable, Identifiable {
  case chat
  case cli

  var id: String { rawValue }

  var title: String {
    switch self {
    case .chat: return "Chat"
    case .cli: return "CLI"
    }
  }

  var systemImage: String {
    switch self {
    case .chat: return "bubble.left.and.bubble.right"
    case .cli: return "chevron.left.forwardslash.chevron.right"
    }
  }

  var accessibilityDescription: String {
    switch self {
    case .chat: return "In-app chat agent"
    case .cli: return "Terminal CLI agent"
    }
  }
}

/// What a new start can be picked as. A Lead is an in-app chat that runs other
/// chats, so it keeps every chat rule (`WorkNewSessionMode.chat`) and only adds
/// its Lead config. It is one start's choice, never the project's remembered mode.
enum WorkStartChoice: String, Identifiable {
  case chat
  case cli
  case lead

  init(mode: WorkNewSessionMode, isLead: Bool) {
    self = mode == .cli ? .cli : isLead ? .lead : .chat
  }

  /// Lead only where the computer can take one.
  static func offered(lead: Bool) -> [WorkStartChoice] { lead ? [.chat, .cli, .lead] : [.chat, .cli] }

  var id: String { rawValue }
  var mode: WorkNewSessionMode { self == .cli ? .cli : .chat }
  var title: String { self == .lead ? "Lead" : mode.title }
  var systemImage: String { self == .lead ? "person.2" : mode.systemImage }
  var accessibilityDescription: String { self == .lead ? "Runs other chats for you" : mode.accessibilityDescription }
}

func workQueuedNewSessionConsumesOpeningDraft(_ mode: WorkNewSessionMode) -> Bool {
  // CLI start is atomic: its queued payload already contains initialInput.
  // Chat creation queues only the empty session, so its separate opener must
  // remain in the composer until the real session materializes.
  mode == .cli
}

extension WorkNewSessionMode {
  /// The access picker's surface for this start.
  var runtimeModeSurface: WorkRuntimeModeSurface { self == .cli ? .cli : .chat }
}

/// Per-project "last explicitly chosen" Chat vs CLI interface for the new-session
/// composers. Restored as the default when the composer opens so the choice
/// survives app restarts, project switches, and launching a session — desktop
/// keeps the same choice per project in `WorkProjectViewState.draftKind`.
/// Written ONLY on an explicit pick in the Chat/CLI menu, never by
/// programmatic model-availability fallbacks, so a stored CLI choice that a
/// restored chat-only model can't honor drops to chat for that session without
/// discarding the preference. Shared between the in-project New Chat screen and
/// the all-projects hub composer.
enum WorkNewSessionModePreferences {
  /// Versioned map of projectId → mode raw value, so a future field change can
  /// migrate rather than mis-decode.
  private static let storageKey = "ade.work.newSessionModeByProject.v1"
  private static var defaults: UserDefaults { ADESharedContainer.defaults }

  private static func normalizedProjectId(_ projectId: String?) -> String? {
    let trimmed = projectId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    return trimmed.isEmpty ? nil : trimmed
  }

  /// The last explicitly chosen interface for this project, or nil when the user
  /// has not picked one yet (the caller then defaults to `.chat`).
  static func load(projectId: String?) -> WorkNewSessionMode? {
    guard let key = normalizedProjectId(projectId) else { return nil }
    let map = defaults.dictionary(forKey: storageKey) as? [String: String]
    guard let raw = map?[key] else { return nil }
    return WorkNewSessionMode(rawValue: raw)
  }

  /// Persists the user's explicit interface choice for this project. No-op when
  /// the project id is unknown so a nil-scope session can't clobber a good record.
  static func save(_ mode: WorkNewSessionMode, projectId: String?) {
    guard let key = normalizedProjectId(projectId) else { return }
    var map = (defaults.dictionary(forKey: storageKey) as? [String: String]) ?? [:]
    map[key] = mode.rawValue
    defaults.set(map, forKey: storageKey)
  }

  /// Resolves the interface to actually use for a session given a stored choice
  /// and the current model: honors the stored choice but drops a CLI preference
  /// to chat when the model can't run in CLI. Pure — reads and writes no store —
  /// so it is safe to reuse from init and from live per-project switches without
  /// ever overwriting an explicit menu choice.
  static func resolvedMode(
    stored: WorkNewSessionMode?,
    modelId: String,
    provider: String
  ) -> WorkNewSessionMode {
    guard let stored else { return .chat }
    if stored == .cli,
       !workModelAllowedForAvailabilityMode(modelId: modelId, provider: provider, mode: .cli) {
      return .chat
    }
    return stored
  }
}

/// Desktop `ModeSwitcherPills` parity: compact Chat/CLI/Lead toggle for the nav bar.
struct WorkSessionTypeSwitcher: View {
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  let selection: WorkStartChoice
  let leadAvailable: Bool
  /// Fired only on an explicit user tap that changes the selection (never on a
  /// programmatic seed/restore), so callers can persist the choice without a
  /// restore or availability fallback overwriting the stored preference.
  let onSelect: (WorkStartChoice) -> Void

  var body: some View {
    // Desktop's start-mode switch (`ModeSwitcherPills`): a capsule track with
    // a capsule thumb under the selection.
    HStack(spacing: 4) {
      ForEach(WorkStartChoice.offered(lead: leadAvailable)) { mode in
        let isSelected = selection == mode
        Button {
          guard !isSelected else { return }
          withAnimation(reduceMotion ? nil : .snappy(duration: 0.16)) {
            onSelect(mode)
          }
        } label: {
          HStack(spacing: 6) {
            Image(systemName: mode.systemImage)
              .font(.system(size: 11.5, weight: .medium))
            Text(mode.title)
              .font(.system(size: 13, weight: isSelected ? .semibold : .medium))
          }
          .foregroundStyle(isSelected ? ADEColor.textPrimary : ADEColor.textSecondary)
          .padding(.horizontal, 14)
          .frame(minHeight: 30)
          .background {
            if isSelected {
              Capsule(style: .continuous)
                .fill(ADEKit.surface)
                .overlay(Capsule(style: .continuous).strokeBorder(ADEKit.edge, lineWidth: 0.75))
            }
          }
          .contentShape(Capsule(style: .continuous))
        }
        .buttonStyle(.plain)
        .accessibilityLabel(mode.title)
        .accessibilityHint(mode.accessibilityDescription)
        .accessibilityAddTraits(isSelected ? [.isSelected] : [])
      }
    }
    .padding(3)
    .background(ADEKit.track, in: Capsule(style: .continuous))
    .accessibilityElement(children: .contain)
    .accessibilityLabel("Session type")
  }
}

/// What a new start is: a chat or an agent CLI (kept for the project), or one
/// of the two that begin at once, a shell and an imported session. The Hub's
/// composer has it beside the model. New Chat has Chat and CLI at its top, and
/// puts only `startRows` in the composer's menu.
struct WorkStartModeMenu: View {
  /// A row that acts at once. A blocked one stays, dimmed, and says why.
  struct Start {
    /// Nil while it can start.
    var blocked: String?
    let action: () -> Void
  }

  let mode: WorkStartChoice
  let leadAvailable: Bool
  let disabled: Bool
  /// Only an explicit pick calls this, so the caller can keep the choice.
  let onSelect: (WorkStartChoice) -> Void
  let shell: Start
  let importSession: Start
  private(set) var showsTitle = true

  @ScaledMetric(relativeTo: .caption) private var chevronSize: CGFloat = 9

  /// The same menu with its icon alone, for a narrow toolbar.
  var iconOnly: Self {
    var copy = self
    copy.showsTitle = false
    return copy
  }

  init(
    mode: WorkStartChoice,
    leadAvailable: Bool,
    disabled: Bool,
    onSelect: @escaping (WorkStartChoice) -> Void,
    shell: Start,
    importSession: Start
  ) {
    self.mode = mode
    self.leadAvailable = leadAvailable
    self.disabled = disabled
    self.onSelect = onSelect
    self.shell = shell
    self.importSession = importSession
  }

  var body: some View {
    ADEMenu {
      Picker("Start as", selection: Binding(
        get: { mode },
        set: { if $0 != mode { onSelect($0) } }
      )) {
        ForEach(WorkStartChoice.offered(lead: leadAvailable)) { mode in
          Label(mode.title, systemImage: mode.systemImage).tag(mode)
        }
      }
      .pickerStyle(.inline)
      .labelsHidden()
      startRows
    } label: {
      HStack(spacing: 5) {
        Image(systemName: mode.systemImage)
          .font(.caption.weight(.medium))
        if showsTitle {
          Text(mode.title)
            .font(.caption.weight(.semibold))
            .lineLimit(1)
            .fixedSize()
        }
        Image(systemName: "chevron.down")
          .font(.system(size: chevronSize, weight: .bold))
          .foregroundStyle(ADEColor.textMuted)
      }
      .foregroundStyle(ADEColor.textSecondary)
      .padding(.horizontal, 4)
      .frame(minHeight: 28)
      // A finger's height around the drawn row.
      .contentShape(Rectangle().inset(by: -8))
    }
    .disabled(disabled)
    .accessibilityLabel("Start as")
    .accessibilityValue(mode.title)
    .accessibilityHint(mode.accessibilityDescription)
    .accessibilityIdentifier("start-mode")
  }

  /// Shell and Import session.
  var startRows: some View {
    Section {
      startRow("Shell", symbol: "terminal", start: shell)
      startRow("Import session", symbol: "square.and.arrow.down", start: importSession)
    }
    .disabled(disabled)
  }

  private func startRow(_ title: String, symbol: String, start: Start) -> some View {
    Button(action: start.action) {
      Text(title)
      if let blocked = start.blocked { Text(blocked) }
      Image(systemName: symbol)
    }
    .disabled(start.blocked != nil)
  }
}

/// `yyyyMMdd-HHmmss` stamp for generic auto-created lane fallback names.
private let workAutoLaneNameFormatter: DateFormatter = {
  let formatter = DateFormatter()
  formatter.locale = Locale(identifier: "en_US_POSIX")
  formatter.dateFormat = "yyyyMMdd-HHmmss"
  return formatter
}()

private let workGenericLaneFallbackName = "parallel-task"

private let workLaneFallbackStopwords: Set<String> = [
  "a", "an", "and", "are", "as", "at", "be", "been", "being", "but",
  "can", "chat", "context", "could", "did", "do", "does", "for", "from",
  "had", "has", "have", "help", "how", "i", "if", "im", "in", "into",
  "is", "it", "just", "let", "make", "me", "my", "of", "on", "please",
  "pls", "prompt", "the", "this", "though", "thought", "to", "use", "we",
  "with", "wrong", "you",
]

private let workNamingTlds: Set<String> = [
  "com", "org", "io", "net", "dev", "app", "co", "ai", "gov", "edu", "sh", "xyz", "me",
]

private let workBareDomainPattern = "\\b([a-z0-9][a-z0-9-]*)\\.(?:" +
  workNamingTlds.sorted().map(NSRegularExpression.escapedPattern(for:)).joined(separator: "|") +
  ")\\b"

func workAutoLaneGenericSuffix(date: Date = Date()) -> String {
  workAutoLaneNameFormatter.string(from: date)
}

func workDeterministicAutoLaneName(from prompt: String, genericSuffix: String? = nil) -> String {
  let collapsed = workCleanPromptForNaming(prompt)
  guard !collapsed.isEmpty else {
    return "New Development Lane"
  }
  let priorityWords = workPriorityLaneNamingWords(cleanedPrompt: collapsed)
  if !priorityWords.isEmpty {
    return workReadableLaneTitle(words: priorityWords)
  }
  let tokens = workRegexMatches(
    in: collapsed.lowercased(),
    pattern: #"[a-z0-9]+"#
  )
  let meaningfulWords = Array(tokens
    .filter { $0.count > 1 && !workLaneFallbackStopwords.contains($0) }
    .prefix(5))
  let fallbackWords = Array(tokens
    .filter { $0.count > 1 }
    .prefix(4))
  let words = meaningfulWords.isEmpty ? fallbackWords : meaningfulWords
  let slug = workSlugify(words.joined(separator: "-"))
  if !slug.isEmpty {
    return workReadableLaneTitle(words: Array(slug.split(separator: "-").map(String.init).prefix(6)))
  }
  return "New Development Lane"
}

private func workReadableLaneTitle(words: [String]) -> String {
  let preserved = [
    "ade": "ADE", "github": "GitHub", "ios": "iOS", "macos": "macOS",
    "codex": "Codex", "openai": "OpenAI", "oauth": "OAuth",
  ]
  return words.map { word in
    preserved[word] ?? word.prefix(1).uppercased() + String(word.dropFirst())
  }.joined(separator: " ")
}

private func workCleanPromptForNaming(_ prompt: String) -> String {
  var value = WorkAttachmentTokenGrammar.stripTokens(in: prompt)
  value = value.replacingOccurrences(of: #"```[\s\S]*?```"#, with: " ", options: .regularExpression)
  value = value.replacingOccurrences(of: #"`([^`]+)`"#, with: "$1", options: .regularExpression)
  value = workReplacingRegexMatches(in: value, pattern: #"\b[a-z][a-z0-9+.-]*://\S+"#) { match in
    " \(workNamingTokens(fromURLText: match)) "
  }
  value = value.replacingOccurrences(
    of: workBareDomainPattern,
    with: " $1 ",
    options: [.regularExpression, .caseInsensitive]
  )
  value = value.replacingOccurrences(
    of: #"\b(?:ok so|okay so|correct me if i'?m wrong|correct me if im wrong|correct if i'?m wrong|correct if im wrong|if i'?m wrong|if im wrong|please|pls|kindly|can you|could you|would you|will you|help me|i need(?: you)? to|i want(?: you)? to|i'?d like(?: you)? to|let'?s|lets|we need to|take a look at|have a look at|take a look|look at|look into|check out|go over|show me|give me|tell me about|use context skill|use the context skill)\b"#,
    with: " ",
    options: [.regularExpression, .caseInsensitive]
  )
  value = value.replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
  return value.trimmingCharacters(in: .whitespacesAndNewlines)
}

private func workNamingTokens(fromURLText urlText: String) -> String {
  let withoutScheme = urlText.replacingOccurrences(
    of: #"^[a-z][a-z0-9+.-]*://"#,
    with: "",
    options: [.regularExpression, .caseInsensitive]
  )
  let segments = withoutScheme
    .components(separatedBy: CharacterSet(charactersIn: "/?#&="))
    .filter { !$0.isEmpty }
  guard let host = segments.first else { return "" }
  let hostLabels = host
    .split(separator: ".")
    .map(String.init)
    .filter { label in
      let normalized = label.lowercased()
      return !normalized.isEmpty && normalized != "www" && !workNamingTlds.contains(normalized)
    }
  let pathLabels = segments.dropFirst().filter { !$0.isEmpty && $0.count <= 24 }
  return (hostLabels + pathLabels).joined(separator: " ")
}

private func workPriorityLaneNamingWords(cleanedPrompt: String) -> [String] {
  let normalized = cleanedPrompt
    .lowercased()
    .replacingOccurrences(of: #"[^a-z0-9]+"#, with: " ", options: .regularExpression)
    .trimmingCharacters(in: .whitespacesAndNewlines)
  guard !normalized.isEmpty else { return [] }
  let provider = ["claude", "codex", "muse", "grok", "droid", "opencode", "pi"].first {
    workRegexContains(normalized, pattern: #"\b\#($0)\b"#)
  } ?? (workRegexContains(normalized, pattern: #"\bopen code\b"#) ? "opencode" : nil)
  guard let provider else { return [] }
  let mentionsAuth = workRegexContains(
    normalized,
    pattern: #"\b(auth|authenticate|authentication|credential|credentials|creds|oauth)\b"#
  )
  let mentionsLogin = workRegexContains(normalized, pattern: #"\b(log\s+in|login(?!\s+history)|signin|sign\s*in)\b"#)
  let mentionsUiControl = workRegexContains(normalized, pattern: #"\b(button|cta|call to action|chip|banner)\b"#)
  guard mentionsAuth || mentionsLogin else { return [] }
  guard mentionsLogin || mentionsUiControl else { return [] }
  var words = [provider, "auth"]
  if mentionsLogin {
    words.append("login")
  }
  if mentionsUiControl {
    words.append("button")
  }
  var seen: Set<String> = []
  return words.filter { seen.insert($0).inserted }.prefix(5).map { $0 }
}

private func workGenericLaneFallback(genericSuffix: String?) -> String {
  guard let suffix = workNormalizeGenericLaneSuffix(genericSuffix) else {
    return workGenericLaneFallbackName
  }
  return "\(workGenericLaneFallbackName)-\(suffix)"
}

private func workNormalizeGenericLaneSuffix(_ raw: String?) -> String? {
  let normalized = workSlugify((raw ?? "").lowercased())
  let clipped = String(normalized.prefix(24))
    .trimmingCharacters(in: CharacterSet(charactersIn: "-"))
  return clipped.isEmpty ? nil : clipped
}

private func workSlugify(_ value: String) -> String {
  value
    .replacingOccurrences(of: #"[^a-z0-9-]+"#, with: "-", options: .regularExpression)
    .replacingOccurrences(of: #"-+"#, with: "-", options: .regularExpression)
    .trimmingCharacters(in: CharacterSet(charactersIn: "-"))
}

private func workRegexContains(_ value: String, pattern: String) -> Bool {
  guard let regex = try? NSRegularExpression(pattern: pattern) else { return false }
  let range = NSRange(value.startIndex..<value.endIndex, in: value)
  return regex.firstMatch(in: value, range: range) != nil
}

private func workRegexMatches(in value: String, pattern: String) -> [String] {
  guard let regex = try? NSRegularExpression(pattern: pattern) else { return [] }
  let range = NSRange(value.startIndex..<value.endIndex, in: value)
  return regex.matches(in: value, range: range).compactMap { match in
    guard let tokenRange = Range(match.range, in: value) else { return nil }
    return String(value[tokenRange])
  }
}

private func workReplacingRegexMatches(
  in value: String,
  pattern: String,
  transform: (String) -> String
) -> String {
  guard let regex = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive]) else {
    return value
  }
  let nsValue = value as NSString
  let matches = regex.matches(in: value, range: NSRange(location: 0, length: nsValue.length))
  guard !matches.isEmpty else { return value }
  var result = ""
  var cursor = 0
  for match in matches {
    let range = match.range
    if range.location > cursor {
      result += nsValue.substring(with: NSRange(location: cursor, length: range.location - cursor))
    }
    result += transform(nsValue.substring(with: range))
    cursor = range.location + range.length
  }
  if cursor < nsValue.length {
    result += nsValue.substring(from: cursor)
  }
  return result
}

/// Progressive-disclosure tiers for the new-chat header. The screen picks one
/// from the measured height left for the scrollable header after the pinned
/// start pills and the (growable) composer have taken their space, never from
/// keyboard notifications, so composer growth and the keyboard collapse the
/// header the same way.
enum WorkNewChatHeaderTier: Int, Comparable {
  /// Nothing but the pinned rows fit.
  case hidden = 0
  /// Usage carousel only.
  case compact = 1
  /// Welcome, action chips and usage carousel.
  case full = 2

  static func < (lhs: Self, rhs: Self) -> Bool { lhs.rawValue < rhs.rawValue }

  var showsBranding: Bool { self == .full }
  var showsUsageCarousel: Bool { self >= .compact }

  /// Minimum scroll-area height each tier needs, richest first.
  private static let thresholds: [(tier: Self, minHeight: CGFloat)] = [
    (.full, 300),
    (.compact, 190),
  ]

  /// Extra height required to step *up* a tier, so revealing content that then
  /// re-consumes the height cannot flip the tier back and forth.
  private static let hysteresis: CGFloat = 24

  static func resolve(available: CGFloat, current: Self) -> Self {
    for entry in thresholds {
      let bound = entry.tier > current ? entry.minHeight + hysteresis : entry.minHeight
      if available >= bound { return entry.tier }
    }
    return .hidden
  }
}

/// The welcome and usage panel yield space to the pinned start pills and
/// composer as the keyboard opens or the draft grows.
struct WorkNewChatScreen: View {
  @SavedSetting(StreamerMode.key) private var streamerMode = false
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  var syncService: SyncService { syncPublishes.service }
  @EnvironmentObject var machineFleet: MachineFleet
  @State private var dismiss = SteadyDismiss()
  /// Where a start this page runs gets its machine (`WorkPhoneLaunchSource`).
  @Environment(\.workPhoneLaunchSource) var phoneLaunchSource

  let lanes: [LaneSummary]
  let preferredLaneId: String?
  /// The opened page this is (`WorkNewChatRoute.id`), so a fold or an unfold
  /// that builds it again keeps its picks.
  let pageId: UUID?
  /// The active project: the scope of the per-project Chat/CLI preference and
  /// of every read here. The left pill can switch it while the page is open.
  let activeProjectId: String?
  let activeProjectRootPath: String?
  let onStarted: @MainActor (AgentChatSessionSummary, String, Bool, String?, [AgentChatFileRef]) async -> Void
  let onCliStarted: @MainActor (TerminalSessionSummary) async -> Void
  let onChatImported: @MainActor (AgentChatSessionSummary) async -> Void
  let onRefreshLanes: @MainActor () async -> Void
  /// A new chat into an auto-created lane went through the host-owned launch:
  /// open the chat (session id = launch id) right away; the host is still
  /// setting the lane up.
  let onLaunchStarted: @MainActor (ChatLaunchSnapshot) async -> Void
  /// A chat started on ADE Cloud: open its page (its launch id), which shows
  /// the setup steps and becomes the chat once its computer runs it.
  let onCloudLaunchStarted: @MainActor (String) async -> Void

  @State var selectedLaneId: String = ""
  @ObservedObject var cloudLaunches = AccountCloudLaunchStore.shared
  @ObservedObject var cloudStore = AccountCloudStore.shared
  /// The machine the chat starts on. Nil = the computer running the open checkout.
  @State var selectedMachineKey: String?
  /// This copy of the page looked for its picks (`WorkNewChatPoseCarry`).
  @State private var poseCarryChecked = false
  /// Mac picked for a new cloud lane (the Run on sheet); Linux each time the screen opens.
  @State private var cloudMac = false
  /// The Linux size a new cloud lane asks for (the Run on sheet), Small each time the screen opens.
  @State private var cloudSizeId = cloudDefaultStartSizeId
  /// The person chose `cloudSizeId` in the menu: the start says `picked`, so
  /// the server keeps it as chosen.
  @State private var cloudSizePicked = false
  /// The pills' sheets are open. Held here, not in the pills, so an iPhone
  /// Duo unfold that draws the pills again keeps them open.
  @State private var placePresented = false
  /// The open project's icon, as the place sheet shows it: a copy on a
  /// computer can have one where DAEX Cloud has none.
  @State private var placeIcon: String?
  @State private var runOnPresented = false
  /// A project of another computer that is being opened: what the pills show,
  /// and Send waits, until that computer answers.
  @State private var openingPlace: WorkNewChatOpenTarget?
  /// A project whose computer did not answer: the pills keep showing it and
  /// Send waits, until a retry reaches it or the person picks another place.
  @State private var unreachedPlace: WorkNewChatOpenTarget?
  /// A computer without the project: Send copies the project there first.
  @State private var copyFirst: WorkCopyFirstPick?
  /// The copy Send asks the person to confirm. The message stays in the composer.
  @State private var copySheet: WorkCopyFirstPick?
  /// Goes up when the project's new copy is open and the message can go.
  @State private var resumeSend = 0
  /// This copy of the page (`WorkNewChatPoseCarry.layoutId`).
  @State private var layoutId = UUID()
  @State private var importPresented = false
  /// That machine's lanes (namespaced ids), when it is not the workspace owner one.
  @State private var remoteLanes: [LaneSummary] = []
  @State private var remoteLanesLoading = false
  /// The newest read of a computer's lanes; an older one changes nothing.
  @State private var remoteLanesGeneration = 0
  /// Goes up with every lane the person picks, so a read that began before
  /// the pick does not replace it.
  @State private var lanePickGeneration = 0
  /// Set when the chosen model has no account on the chosen machine.
  @State private var machineModelHint: String?
  @State var provider: String = "claude"
  /// Empty until a saved pick, the machine's defaults or a free default fills it:
  /// a new person with no provider never sees Claude picked while catalogs load.
  @State var modelId: String = ""
  /// The first message, kept here so the model picker's actions edit it.
  @StateObject private var firstMessage = WorkNewChatFirstMessage()
  /// A step of this copy's own start runs. Controls read `isSending`.
  @State var busy: Bool = false
  /// The message being sent. It outlives this copy of the page, so a fold
  /// during a start that fails keeps the message and its files.
  @StateObject var pendingSubmission: WorkPendingSubmissionStore
  /// Owns a send when the page has no route id (previews).
  @State private var fallbackPageId = UUID()
  @State var errorMessage: String?
  @State private var modelPickerPresented = false
  @State private var modelPickerInitialMode: WorkModelPickerMode = .use
  @State private var pendingTagReplaceRange: NSRange? = nil
  @StateObject private var cloudSuggestions = WorkComposerSuggestionController()
  @State private var grokCloudDraftPayer: WorkGrokCloudDraftPayer? = nil
  /// The DAEX Free Models sheet a first message opened.
  @State private var cloudFreeModelsAsk: WorkCloudFreeModelsAsk?
  /// The DAEX Free Model a send stopped on because ads are off. While the
  /// composer has it, `WorkFreeModelsAdsOffCard` shows and the free default moves nothing.
  @State private var adsOffModelId: String?
  /// Goes up when Turn ads on worked: the message in the box goes.
  @State private var sendAfterAdsOn = 0
  @Environment(\.duoLayout) private var duoLayout
  @State var runtimeMode: String = "full-auto"
  @State var reasoningEffort: String = ""
  @State var codexFastMode: Bool = false
  /// The account's Fast permission, from the host's launch defaults. False
  /// leaves the picker's toggle disabled; this screen never edits the account.
  @State private var fastModeAllowed: Bool = false
  /// Copilot's context tier and Auto profile for the chat about to be created.
  @State var copilotContextTier: String = "default"
  @State var copilotAutoTier: String? = nil
  /// The catalog option the picker handed us, kept so fast-tier support is read
  /// from the live host-advertised model (its `serviceTiers`) rather than
  /// re-derived from the curated iOS catalog — which can miss a freshly
  /// advertised fast model and wrongly hide the toggle.
  @State var selectedModelOption: WorkModelOption?
  /// The connected machine's saved Custom harnesses
  /// (`account.getMachineInventory`). Empty against a host that does not
  /// advertise the action, which hides the picker's Custom section.
  @State private var harnessPresets: [SyncMachineInventoryPreset] = []
  /// The Custom harness the next launch runs under, when the user picked one
  /// from the Custom section. Cleared by any manual model choice.
  @State var selectedPreset: SyncMachineInventoryPreset?
  /// The selected provider's real accounts on the chosen machine, from the
  /// account commands (Claude and Codex only). Not the machine inventory's
  /// sign-in rows: those include a provider's own logins (OpenCode's Anthropic,
  /// OpenAI…), which no launch can switch to.
  @State private var launchAccountState = WorkLaunchAccountState()
  /// The accounts and keys this chat can start on, and the one it does.
  @StateObject var payers = WorkPayerModel()
  /// Issues the next launch starts with, from the menu's issue-context section.
  @State var launchIssues: [WorkLaunchIssue] = []
  @State private var linearIssuePickerPresented = false
  @State private var githubIssuePickerPresented = false
  /// The preset id the persisted composer preference last sent with. Resolved
  /// against the connected machine's list once it arrives, then dropped, so a
  /// relaunch keeps the harness the user chose instead of silently falling back
  /// to the machine's default sign-in.
  @State private var restoredPresetId: String?
  @State var sessionMode: WorkNewSessionMode = .chat
  /// The person picked Lead for this start (`startChoice` says whether it holds).
  @State var picksLead = false
  @State var shellLaunchBusy: Bool = false
  @State private var queuedShellLaneIds = Set<String>()
  @State private var usageRefreshRevision = 0
  /// Progressive header collapse driven by the measured height left for the
  /// scroll area, not by keyboard notifications, so a grown composer collapses
  /// the header exactly like the keyboard does.
  @State private var headerTier: WorkNewChatHeaderTier = .full
  /// Full scroll-view height and the floating controls' height; the header
  /// tier is chosen from what is left between them.
  @State private var scrollAreaHeight: CGFloat = 0
  @State private var bottomControlsHeight: CGFloat = 0
  /// The headline and the action chips, as laid out.
  @State private var headlineHeight: CGFloat = 0
  /// Composer keyboard focus, hoisted out of the composer bar so a pill's
  /// sheet can park it and restore it on dismiss.
  @State private var composerFocused: Bool = false
  @State private var composerFocusedBeforeSheet: Bool = false
  /// Where "New lane" starts ("from origin/main"), read the first time the
  /// place sheet opens, never on page load.
  @State private var newLaneStartDetail: String?
  /// The project and computer that detail was asked for.
  @State private var newLaneStartScope: WorkNewChatStartScope?
  /// The selection the screen opened on, so the host's launch defaults only
  /// replace it while the user has not picked anything here yet.
  private let openingSelection: WorkComposerPreferences.Selection
  private let cloudCliDraft: WorkCloudCliDraft?
  @State private var hostLaunchDefaultsChecked = false
  /// A newer version of the composer's model the chosen machine runs
  /// (ADE-300), and that machine's models, read with it. Only suggested:
  /// ADE never changes the model itself.
  @State private var modelUpgrade: WorkModelUpgrade?
  @State private var modelUpgradeAvailable: [String] = []
  /// An older version picked by hand: its pair is turned down once the
  /// machine's list is read (`refreshModelUpgrade`).
  @State private var modelUpgradeHandPicked: String?
  @State private var modelUpgradeHandPickedScope: String?
  /// The machine and mode the offer was read for (`modelUpgradeScope`): a
  /// suggestion from one list never shows, or switches, on another.
  @State private var modelUpgradeReadScope: String?
  /// The free model ADE started this chat on because nothing is signed in on
  /// the chosen machine. ADE chose it, not the person, so it is never saved as
  /// the remembered model; any pick here clears it.
  @State private var freeDefaultSelection: WorkComposerPreferences.Selection?
  /// The person picked a model or a harness on this page.
  @State private var modelPickedByPerson = false
  /// The chosen machine's free-models answer, and the free model it would
  /// start on (for the "Use a free model" action beside the account hint).
  @State private var freeModelsStatus: WorkFreeModelsStatus?
  @State private var freeDefaultModelId: String?
  /// Tells the page when a machine's free models were read again.
  @ObservedObject private var freeModelsStore = WorkFreeModelsStatusStore.shared
  /// Lives as long as this copy of the page does (`WorkNewChatPoseCarry`).
  @StateObject private var pageLifetime = WorkNewChatPageLifetime()

  init(
    lanes: [LaneSummary],
    preferredLaneId: String?,
    pageId: UUID? = nil,
    cloudCliDraft: WorkCloudCliDraft? = nil,
    activeProjectId: String?,
    activeProjectRootPath: String?,
    onStarted: @escaping @MainActor (AgentChatSessionSummary, String, Bool, String?, [AgentChatFileRef]) async -> Void,
    onCliStarted: @escaping @MainActor (TerminalSessionSummary) async -> Void,
    onChatImported: @escaping @MainActor (AgentChatSessionSummary) async -> Void = { _ in },
    onRefreshLanes: @escaping @MainActor () async -> Void,
    onLaunchStarted: @escaping @MainActor (ChatLaunchSnapshot) async -> Void = { _ in },
    // Required: a host that drops it would clear the composer and open nothing.
    onCloudLaunchStarted: @escaping @MainActor (String) async -> Void
  ) {
    self.lanes = lanes
    self.preferredLaneId = preferredLaneId
    self.pageId = pageId
    self.activeProjectId = activeProjectId
    self.activeProjectRootPath = activeProjectRootPath
    self.onStarted = onStarted
    self.onCliStarted = onCliStarted
    self.onChatImported = onChatImported
    self.onRefreshLanes = onRefreshLanes
    self.onLaunchStarted = onLaunchStarted
    self.onCloudLaunchStarted = onCloudLaunchStarted
    // Restore the last-used model + access mode so a fresh New Chat screen opens
    // on the user's most recent choices. Seeding the @State initial values here
    // (rather than assigning in onAppear) avoids the provider/model onChange
    // handlers firing and resetting runtimeMode back to the provider default.
    var restoredProvider = "claude"
    var restoredModelId = ""
    // A subscription repair opens an empty draft. Never seed it with the
    // last chat's preset, paid key, permission override or message.
    // A fold can rebuild this page after the person changed the draft.
    let carried = cloudCliDraft != nil && pageId != nil && WorkNewChatPoseCarry.shared.pageId == pageId
      ? WorkNewChatPoseCarry.shared.picks : nil
    let saved = carried?.selection ?? cloudCliDraft.map {
      WorkComposerPreferences.Selection(
        provider: $0.provider, modelId: $0.modelId, runtimeMode: workDefaultRuntimeMode(provider: $0.provider),
        reasoningEffort: "", codexFastMode: false
      )
    } ?? WorkComposerPreferences.load()
    self.cloudCliDraft = cloudCliDraft
    _pendingSubmission = StateObject(wrappedValue: cloudCliDraft?.submissionStore() ?? WorkNewChatPendingSubmission.shared)
    if let cloudCliDraft {
      _selectedMachineKey = State(initialValue: cloudCliDraft.routingKey)
      _selectedLaneId = State(initialValue: cloudCliDraft.laneId)
      _modelPickedByPerson = State(initialValue: true)
    }
    if let saved {
      restoredProvider = saved.provider
      restoredModelId = saved.modelId
      _provider = State(initialValue: saved.provider)
      _modelId = State(initialValue: saved.modelId)
      _runtimeMode = State(initialValue: saved.runtimeMode)
      _reasoningEffort = State(initialValue: saved.reasoningEffort)
      _codexFastMode = State(initialValue: saved.codexFastMode)
      _restoredPresetId = State(initialValue: saved.presetId)
    }
    // Restore the last explicitly chosen Chat/CLI interface for this project so
    // the choice survives app restarts, project switches, and launching a
    // session. Seeding the initial @State here (not onAppear) keeps the
    // sessionMode onChange from firing and resetting runtimeMode to the provider
    // default. A stored CLI choice is only honored when the restored model can
    // actually run in CLI; otherwise the session opens on chat WITHOUT rewriting
    // the stored preference (a later menu pick overwrites it).
    _sessionMode = State(initialValue: WorkNewSessionModePreferences.resolvedMode(
      stored: cloudCliDraft == nil ? WorkNewSessionModePreferences.load(projectId: activeProjectId) : carried?.mode ?? .cli,
      modelId: restoredModelId,
      provider: restoredProvider
    ))
    openingSelection = WorkComposerPreferences.Selection(
      provider: restoredProvider,
      modelId: restoredModelId,
      runtimeMode: saved?.runtimeMode ?? workDefaultRuntimeMode(provider: restoredProvider),
      reasoningEffort: saved?.reasoningEffort ?? "",
      codexFastMode: saved?.codexFastMode ?? false
    )
  }

  /// Open a new chat on what this machine used last, from any client. Only a
  /// chat on the workspace owner, and only before the user picks anything here.
  @MainActor
  private func applyHostLaunchDefaults() async {
    guard !hostLaunchDefaultsChecked else { return }
    hostLaunchDefaultsChecked = true
    // Permission is independent of whether the launch defaults apply to this
    // composer (CLI mode, another machine, a preset, a changed selection).
    fastModeAllowed = await syncService.getFastModeEnabled()
    guard let defaults = await syncService.fetchChatLaunchDefaults() else { return }
    guard sessionMode == .chat, selectedMachineKey == nil, composerSelection == openingSelection,
          payers.payer?.byPerson != true else { return }
    // A persisted Custom harness is the user's own last choice and outranks the
    // machine's launch defaults. Hold the defaults until that preset has been
    // resolved or proven gone (which clears `restoredPresetId`), so the two
    // async loads cannot fight over the composer.
    guard restoredPresetId == nil else { return }
    selectedModelOption = nil
    provider = workNormalizedChatProvider(defaults.provider)
    modelId = defaults.modelId
    reasoningEffort = defaults.reasoningEffort ?? ""
    copilotContextTier = workCopilotContextTier(defaults.copilotContextTier)
    copilotAutoTier = defaults.copilotAutoTier
    // Fast is opt-in per chat. The host's launch defaults no longer carry it,
    // and an older host that still does must not seed it here.
    codexFastMode = false
    fastModeAllowed = defaults.fastModeAllowed ?? fastModeAllowed
    let mode = workRuntimeMode(
      provider: defaults.provider,
      interactionMode: defaults.interactionMode,
      permissionMode: defaults.permissionMode,
      claudePermissionMode: defaults.claudePermissionMode,
      codexConfigSource: defaults.codexConfigSource,
      codexApprovalPolicy: defaults.codexApprovalPolicy,
      codexSandbox: defaults.codexSandbox,
      opencodePermissionMode: defaults.opencodePermissionMode,
      droidPermissionMode: defaults.droidPermissionMode,
      musePermissionMode: defaults.musePermissionMode,
      copilotPermissionMode: defaults.copilotPermissionMode,
      devinPermissionMode: defaults.devinPermissionMode
    )
    runtimeMode = mode.isEmpty ? workDefaultRuntimeMode(provider: provider) : mode
    checkModelOnMachine()
  }

  /// The live composer selection. Persisted as the app-wide "last used" choice
  /// whenever it changes (see `.onChange` in `body`) so the next New Chat —
  /// chat or CLI — restores it.
  var composerSelection: WorkComposerPreferences.Selection {
    WorkComposerPreferences.Selection(
      provider: provider,
      modelId: modelId,
      runtimeMode: runtimeMode,
      reasoningEffort: reasoningEffort,
      codexFastMode: codexFastMode,
      presetId: selectedPreset?.id
    )
  }

  /// Whether the synthetic "New lane" entry is the current selection.
  var isAutoCreateLane: Bool {
    selectedLaneId == workAutoCreateLaneSentinelId
  }

  /// A start runs here, or another copy of the page has one that is not
  /// accepted yet.
  var isSending: Bool { busy || pendingSubmission.isSubmitting }

  /// The start's computer can take a Lead. A start through DAEX Cloud's
  /// account and a project still to be copied can't.
  var leadStartAvailable: Bool {
    !isCloudSelected && copyFirst == nil && syncService.supportsLeadStart(machineKey: selectedMachineKey)
  }

  /// Chat, CLI or Lead, as Send starts it now.
  var startChoice: WorkStartChoice {
    WorkStartChoice(mode: sessionMode, isLead: picksLead && leadStartAvailable)
  }

  private func pickStart(_ choice: WorkStartChoice) {
    guard cloudCliDraft == nil else { return }
    sessionMode = choice.mode
    picksLead = choice == .lead
    if choice != .lead { WorkNewSessionModePreferences.save(choice.mode, projectId: activeProjectId) }
  }

  /// Whether the chat starts on ADE Cloud (through the account server).
  var isCloudSelected: Bool { selectedMachineKey == ADECloudMachine.id }

  /// The computer this chat starts on, as the account's saved choices name it.
  var payerPlace: WorkPayerPlace {
    .current(
      fleetKey: cloudCliDraft?.machineKey ?? selectedMachineKey ?? syncService.workspaceMachineKey, newCloudComputer: isCloudSelected,
      name: selectedMachineOption.name, sync: syncService
    )
  }

  /// The account or key the draft names. A Custom harness has its own.
  var draftPayer: WorkDraftPayer? {
    selectedPreset == nil ? payers.current(provider: provider, modelId: modelId) : nil
  }

  /// Why the draft can't start on its account or key, or nil.
  var payerProblem: WorkPayerProblem? {
    if let draft = cloudCliDraft {
      guard startPlaceIsReady, sessionMode == .cli, !picksLead, selectedPreset == nil,
            provider == draft.provider, modelId == draft.modelId else {
        return WorkPayerProblem(message: "Return to the original chat to check its lane and computer.", fix: .wait)
      }
      if payers.reading { return WorkPayerProblem(message: "Checking the CLI login…", fix: .wait) }
      guard let account = cloudCliAccount else {
        return WorkPayerProblem(message: "Couldn’t verify this chat’s CLI login.", fix: .retry)
      }
      if let stop = account.stop {
        return WorkPayerProblem(message: stop.reason, fix: stop.kind == .off ? .settings("Settings") : .retry)
      }
      guard let chosen = draftPayer, chosen.selection == account.selection, chosen.byPerson,
            chosen.machineKey == IntegrationWhereScope.cloudKey, let id = chosen.accountId,
            payerFields.instanceId == id, payerFields.disableAutomaticApiKey,
            payerFields.credentialId == nil, payerFields.connectionChoice != nil else {
        return WorkPayerProblem(message: "Use \(account.label) for this CLI?", fix: .pick)
      }
    }
    guard selectedPreset == nil else { return nil }
    if usesGrokCloudDraftPayer,
       let problem = WorkGrokCloudDraftPayer.staleProblem(
         selected: grokCloudDraftPayer,
         liveState: cloudKeyState,
         liveVersion: cloudLaunches.launchKeyVersion("grok")
       ) {
      return problem
    }
    return payers.problem(
      provider: provider, modelId: modelId, cli: sessionMode == .cli,
      automaticKey: isCloudTargetForSignIn && cloudCredentialId == "default"
    )
  }

  private var cloudCliAccount: WorkPayerOption? {
    guard let draft = cloudCliDraft else { return nil }
    return payers.cloudCliAccount(provider: draft.provider, instanceId: draft.instanceId, fleetKey: draft.machineKey)
  }

  @ViewBuilder
  private var cloudCliLogin: some View {
    let problem = payerProblem
    if !startPlaceIsReady {
      HStack {
        Text("Original lane unavailable.")
          .frame(maxWidth: .infinity, alignment: .leading)
        Button("Back") { dismiss() }
          .frame(minHeight: 44)
      }
      .font(.footnote)
    } else if let account = cloudCliAccount, problem == nil || problem?.fix == .pick {
      HStack(spacing: 8) {
        Label(account.label, systemImage: problem == nil ? "person.crop.circle.badge.checkmark" : "person.crop.circle")
          .lineLimit(1)
          .truncationMode(.middle)
          .frame(maxWidth: .infinity, alignment: .leading)
        if problem != nil {
          Button("Use login") {
            guard startPlaceIsReady, account == cloudCliAccount, account.stop == nil else { return }
            payers.pick(account, modelId: modelId, from: (provider, modelId))
          }
          .fontWeight(.semibold)
          .frame(minHeight: 44)
          .layoutPriority(1)
        }
      }
      .font(.footnote)
    } else if let problem {
      WorkPayerNote(
        problem: problem,
        onPick: { dismiss() },
        onRetry: { Task { await payers.refresh(payerPlace, host: selectedMachineHost, using: syncService, force: true) } },
        onSettings: { syncService.settingsPresented = true }
      )
    }
  }

  private var usesGrokCloudDraftPayer: Bool {
    isCloudTargetForSignIn && sessionMode == .chat && selectedPreset == nil && draftPayer?.isApi != true && provider == "grok"
  }

  /// What the next start sends for its account or key.
  var payerFields: WorkPayerFields {
    if usesGrokCloudDraftPayer {
      return WorkGrokCloudDraftPayer.fields(
        selected: grokCloudDraftPayer,
        liveState: cloudKeyState,
        liveVersion: cloudLaunches.launchKeyVersion("grok")
      )
    }
    return payers.fields(
      provider: provider, modelId: modelId, presetId: selectedPreset?.id, credentialId: cloudCredentialId,
      cloudKeyVersion: selectedCloudKeyVersion, disableAutomaticApiKey: googleSignInForCloudChat
    )
  }

  var cloudCredentialId: String? {
    if usesGrokCloudDraftPayer {
      return WorkGrokCloudDraftPayer.credentialId(selected: grokCloudDraftPayer, liveState: cloudKeyState)
    }
    return payers.credentialId(
      provider: provider, modelId: modelId, cli: sessionMode == .cli, onCloud: isCloudTargetForSignIn,
      modelCredential: workLaunchCredential(modelId, option: selectedModelOption, catalog: isCloudSelected ? cloudProviderEntry : nil),
      keyState: cloudKeyState
    )
  }

  private var isCloudTargetForSignIn: Bool {
    isCloudSelected || syncService.isCloudFleetKey(selectedMachineKey ?? syncService.workspaceMachineKey)
  }

  private func useCloudKeyOnce() {
    if provider == "grok" {
      guard let version = cloudLaunches.launchKeyVersion("grok") else {
        cloudLaunches.signInsMayHaveChanged()
        Task { await cloudLaunches.loadCatalogIfNeeded(using: syncService) }
        errorMessage = "Couldn’t confirm your xAI API key version. Try again."
        return
      }
      grokCloudDraftPayer = .explicitKey(version)
      return
    }
    payers.pickNativeKey(provider: provider, modelId: modelId, cli: sessionMode == .cli)
  }

  /// The subscription, also when a key was chosen or is the default here: in
  /// Chat while its plan is on, else in the CLI.
  private func useCloudSubscription() {
    let inChat = CloudPlan.isOn(provider)
    if inChat {
      let accountId = CloudPlanProvider(rawValue: provider).map(CloudPlan.chatAccount) ?? provider
      payers.pickAccount(accountId, provider: provider, modelId: modelId)
    } else {
      if draftPayer?.isAccount != true { payers.leaveDefault() }
      sessionMode = .cli
    }
  }

  var cloudRoute: WorkCloudChatRoute {
    WorkCloudChatRoute.resolve(
      onCloud: isCloudTargetForSignIn, provider: provider, credentialId: cloudCredentialId,
      presetId: selectedPreset?.id ?? draftPayer?.presetId, keyState: cloudKeyState,
      cli: sessionMode == .cli, accountId: draftPayer?.accountId
    )
  }

  var cloudCliBlocked: Bool { cloudRoute != .ready }

  private var cloudClaudeControls: some View {
    WorkCloudCliNoteView(
      provider: provider == "codex" ? "codex" : "claude",
      paused: cloudCliBlocked,
      onSwitchToCli: useCloudSubscription,
      onUseKey: cloudRoute == .chooseKey ? useCloudKeyOnce : nil,
      onRunLocallyAndCloud: {
        let choice = cloudPick.choice
        let target = choice?.onMac != nil
          ? WorkOffloadTarget(name: "\(Brand.cloudName) · Mac", token: "@cloud:mac")
          : WorkCloudOffload.linux(size: choice?.current?.id ?? cloudSizeId)
        offload(target, runLocally: true)
      },
      onSwitchModel: { modelPickerPresented = true }
    )
    .padding(.horizontal, 22)
  }

  private var cloudKeyState: CloudSignInKeyState {
    guard cloudLaunches.hasCurrentAccountSignIns else { return .unknown }
    return cloudLaunches.accountSignIns?.launchKeyState(provider) ?? .unknown
  }

  var selectedCloudKeyVersion: CloudKeyVersion? {
    guard isCloudTargetForSignIn, selectedPreset == nil, sessionMode == .chat, cloudCredentialId == "default" else { return nil }
    if usesGrokCloudDraftPayer {
      return WorkGrokCloudDraftPayer.pinnedCloudKeyVersion(
        selected: grokCloudDraftPayer,
        liveState: cloudKeyState,
        liveVersion: cloudLaunches.launchKeyVersion("grok")
      )
    }
    return cloudLaunches.launchKeyVersion(provider)
  }

  private var grokAutomaticKeyCaptureKey: String {
    "\(usesGrokCloudDraftPayer)|\(cloudKeyState)|\(cloudLaunches.launchKeyVersion("grok")?.value ?? "")"
  }

  private func captureAutomaticGrokCloudKeyIfNeeded() {
    guard usesGrokCloudDraftPayer else {
      if grokCloudDraftPayer != nil { grokCloudDraftPayer = nil }
      return
    }
    if grokCloudDraftPayer == nil, cloudKeyState == .automatic, let version = cloudLaunches.launchKeyVersion("grok") {
      grokCloudDraftPayer = .automaticKey(version)
    }
  }

  // Capture the chosen sign-in on this request. A later change to the
  // account default must never bill a draft shown as using Google or Grok Build.
  var googleSignInForCloudChat: Bool {
    isCloudTargetForSignIn && sessionMode == .chat && (provider == "antigravity" || provider == "grok") && cloudCredentialId == nil
  }

  private var cloudBillingNote: WorkCloudChatBillingNote? {
    guard isCloudTargetForSignIn, sessionMode == .chat, selectedPreset == nil, draftPayer?.isApi != true,
          ["claude", "codex", "antigravity", "grok"].contains(provider) else { return nil }
    let subscriptionChat = provider == "antigravity" || provider == "grok"
    let usingKey = cloudCredentialId == "default"
    guard usingKey || (subscriptionChat && (cloudKeyState == .explicit || cloudKeyState == .automatic)) else { return nil }
    return WorkCloudChatBillingNote(
      provider: provider,
      keyPicked: usingKey,
      onUseKey: useCloudKeyOnce,
      onUsePlan: {
        if provider == "antigravity" { payers.pickAccount("google", provider: provider, modelId: modelId) }
        else if provider == "grok" { grokCloudDraftPayer = .account }
        else { useCloudSubscription() }
      }
    )
  }

  private var offloadTargets: [WorkOffloadTarget] {
    var targets = [WorkOffloadTarget(name: "\(Brand.cloudName) · Linux", token: "@cloud:linux")]
    if cloudStore.account?.macOffer != nil {
      targets.append(WorkOffloadTarget(name: "\(Brand.cloudName) · Mac", token: "@cloud:mac"))
    }
    for machine in machineOptions where machine.isLive && !machine.isCloud {
      guard let key = machine.machineKey, key != syncService.workspaceMachineKey, !syncService.isCloudFleetKey(key) else { continue }
      let accountKey = AccountService.shared.accountMachineKey(forFleetKey: key) ?? key
      let device = AccountService.shared.machines.first { $0.machineKey == accountKey }?.deviceId
      let id = workMachineMentionId(machineKey: accountKey, deviceId: device)
      targets.append(WorkOffloadTarget(name: machine.name, token: "@mac:" + id, symbol: machine.symbol))
    }
    return targets
  }

  private func offload(_ target: WorkOffloadTarget, runLocally: Bool = false) {
    if runLocally {
      guard let own = machineOptions.first(where: { $0.machineKey == nil && $0.isLive && !workspaceIsCloudComputer })
        ?? machineOptions.first(where: { $0.isLive && !$0.isCloud && $0.machineKey != nil }) else {
        errorMessage = "Connect a computer to keep your chat there."
        return
      }
      selectMachine(own)
      sessionMode = .chat
    }
    let draft = firstMessage.text
    let token = target.token
    WorkComposerMentionTitleCache.remember(token: token, title: target.name)
    let line = "Offload relevant work to \(token).\n"
    firstMessage.text = draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? line : line + "\n" + draft
    if runOnPresented { composerFocusedBeforeSheet = true } else { composerFocused = true }
  }

  /// What DAEX Cloud's pick means for this start (`NewChatCloudPick`).
  var cloudPick: NewChatCloudPick {
    NewChatCloudPick(
      isCloud: isCloudSelected,
      isNewLane: isAutoCreateLane,
      cli: sessionMode == .cli,
      provider: provider,
      mac: $cloudMac,
      sizeId: $cloudSizeId,
      sizePicked: $cloudSizePicked,
      cloudStore: cloudStore,
      cloudLaunches: cloudLaunches,
      onApiConnection: draftPayer?.isApi == true
    )
  }

  /// The model ADE Cloud runs, from the server's catalog.
  var cloudProviderEntry: CloudCatalogProvider? {
    cloudLaunches.catalog?.providers.first { $0.provider == provider }
  }

  /// Where a chat on this cloud lane starts, when that is known without a
  /// wake; nil when its computer must wake first (the start's page does it).
  func cloudLaneRouteWithoutWake(_ lane: LaneSummary) -> CloudLaneChatRoute? {
    let parsed = workParseRemoteLaneId(lane.id)
    return syncService.routeNewChatToCloudLaneWithoutWake(
      fleetKey: parsed?.machineKey,
      laneId: parsed?.laneId ?? lane.id,
      laneName: lane.name,
      origin: cloudLaneOrigin
    )
  }

  /// Wakes the cloud lane's computer and answers its checkout; the first
  /// step of a start on a sleeping cloud lane.
  func wakeCloudLaneComputer(_ lane: LaneSummary) -> @MainActor () async -> CloudLaneChatRoute {
    let parsed = workParseRemoteLaneId(lane.id)
    let origin = cloudLaneOrigin
    let syncService = syncService
    return {
      await syncService.routeNewChatToCloudLane(
        fleetKey: parsed?.machineKey,
        laneId: parsed?.laneId ?? lane.id,
        laneName: lane.name,
        origin: origin
      )
    }
  }

  private var cloudLaneOrigin: String? {
    syncService.activeAccountProjectForCloud?.canonicalCloudOrigin
  }

  /// Why DAEX Cloud can't run the open project at all; nil when it can.
  var projectCloudRefusal: String? {
    workNewChatProjectCloudRefusal(syncService: syncService)
  }

  /// The open project is only on a computer that is away, and DAEX Cloud
  /// can't run it: nothing here can take the chat.
  private var hasNoStartPlace: Bool {
    selectedMachineKey == nil && openingPlace == nil && unreachedPlace == nil && copyFirst == nil
      && syncService.isAccountProjectScope && projectCloudRefusal != nil
  }

  /// The place the pills show can take the chat now.
  var startPlaceIsReady: Bool {
    if let draft = cloudCliDraft {
      guard let lane = selectedConcreteLane else { return false }
      if draft.workspace {
        let scope = workShellProjectScope(for: lane, projects: syncService.projects)
        guard (scope.projectId ?? activeProjectId) == draft.checkoutId else { return false }
      }
      return selectedMachineKey == draft.routingKey && selectedLaneId == draft.laneId
        && !isAutoCreateLane && !isCloudSelected
        && selectedMachineHost?.providerAccountsConnected == true
        && (draft.workspace ? syncService.canAskForLiveRequests() : machineFleet.isLive(draft.machineKey))
    }
    return openingPlace == nil && unreachedPlace == nil && !hasNoStartPlace
      && !(isCloudSelected && projectCloudRefusal != nil)
  }

  /// Fast on ADE Cloud is the catalog model's own flag, never this
  /// computer's Fast setting: the cloud computer runs it, not this one.
  var cloudModelRunsFast: Bool {
    cloudProviderEntry?.models.contains { $0.id == modelId && $0.fast } == true
  }

  /// The footnote under the composer while ADE Cloud is picked: why it
  /// can't start work now, what a model that signs in on the desktop needs,
  /// or that only a Small still runs at 0 credits. `warns` draws it orange.
  private var cloudFootnote: (text: String, warns: Bool)? {
    if isCloudSelected || hasNoStartPlace, let refusal = projectCloudRefusal { return (refusal, true) }
    guard isCloudSelected else { return nil }
    let pick = cloudPick
    if let refusal = cloudStore.startRefusal(pick.startSize) { return (refusal, true) }
    if let refusal = pick.sendRefusal { return (refusal, true) }
    if draftPayer?.isApi != true, cloudLaunches.catalog != nil, cloudProviderEntry?.models.contains(where: { $0.id == modelId }) != true {
      return ("Pick a model \(Brand.cloudName) runs.", false)
    }
    if let line = cloudStore.account.flatMap(cloudSmallStillRunsLine) { return (line, true) }
    return nil
  }

  /// The lanes of the chosen machine. An open cloud lane computer exists
  /// for its one lane: its main checkout is only the clone that lane came
  /// from, so it is left out (the desktop's rule, `crossMachineLanes.ts`).
  var visibleLanes: [LaneSummary] {
    if let cloudCliDraft {
      return cloudCliDraft.currentLane(sync: syncService, lanes: lanes).map { [$0] } ?? []
    }
    guard copyFirst == nil else { return [] }
    guard selectedMachineKey == nil else { return remoteLanes }
    return workspaceIsCloudComputer ? lanes.filter { $0.laneType != "primary" } : lanes
  }

  private var workspaceIsCloudComputer: Bool {
    syncService.isCloudFleetKey(syncService.workspaceMachineKey)
  }

  private var defaultNewSessionLane: LaneSummary? {
    if let preferredLaneId, let lane = visibleLanes.first(where: { $0.id == preferredLaneId }) {
      return lane
    }
    // A cloud lane computer has no main checkout listed: its own lane.
    return workNewChatPrimaryLane(visibleLanes) ?? (workspaceIsCloudComputer && selectedMachineKey == nil ? visibleLanes.first : nil)
  }

  private var selectedConcreteLane: LaneSummary? {
    guard !isAutoCreateLane else { return nil }
    return visibleLanes.first(where: { $0.id == selectedLaneId })
  }

  private var machineOptions: [WorkNewChatMachineOption] {
    #if DEBUG
    if ADEPreviewScreen.requested == .newChatCloud {
      return [WorkNewChatMachineOption(machineKey: nil, name: "Mac Studio", symbol: "macstudio", isLive: true), workNewChatCloudOption()]
    }
    #endif
    return workNewChatMachineOptions(syncService: syncService, fleet: machineFleet)
  }

  private var selectedMachineOption: WorkNewChatMachineOption {
    if let draft = cloudCliDraft {
      return WorkNewChatMachineOption(machineKey: draft.routingKey, name: Brand.cloudName, symbol: "cloud",
                                      isLive: selectedMachineHost?.providerAccountsConnected == true)
    }
    let options = machineOptions
    return options.first { $0.machineKey == selectedMachineKey } ?? options[0]
  }

  /// The chosen machine's checkout of the open repository (nil uses the open checkout):
  /// the one that holds the picked lane, else the main one.
  var selectedRemoteRepo: WorkRemoteMachineRepo? {
    if let draft = cloudCliDraft {
      guard !draft.workspace, let repo = syncService.remoteLaneRepo(laneId: draft.laneId),
            repo.machineKey == draft.machineKey, repo.projectId == draft.checkoutId else { return nil }
      return repo
    }
    return selectedMachineKey.flatMap(remoteRepo(machineKey:))
  }

  private func remoteRepo(machineKey: String) -> WorkRemoteMachineRepo? {
    // A lane two copies have, named by neither: the machine's main copy, whose
    // lanes the person then picks from.
    (workParseRemoteLaneId(selectedLaneId)?.machineKey == machineKey
      ? syncService.remoteLaneRepo(laneId: selectedLaneId) : nil)
      ?? syncService.remoteLaneRepo(machineKey: machineKey)
  }

  /// ADE Cloud takes files through the account server, so it needs no
  /// connected machine; any other target stages them on its machine.
  private var attachmentsAvailable: Bool {
    if isCloudSelected || copyFirst != nil { return true }
    if let selectedMachineKey {
      return machineFleet.connection(for: selectedMachineKey)?
        .commandDescriptor(for: "chat.saveTempAttachment")?.policy.allowsPhone == true
    }
    return syncService.supportsViewerRemoteAction("chat.saveTempAttachment")
  }

  var canUploadAttachments: Bool {
    // Send asks for the copy first; its computer is checked once it is open.
    isCloudSelected || copyFirst != nil || (attachmentsAvailable && selectedMachineLink.showsLive)
  }

  /// Fast mode only applies to in-app chat sessions on fast-tier models. The
  /// picker owns the control, but launch still gates the submitted value on the
  /// resolved session interface and model support.
  var fastModeSupported: Bool {
    guard sessionMode == .chat else { return false }
    if let option = selectedModelOption,
       workModelIdsEquivalent(option.id, modelId),
       option.supportsServiceTier("fast") {
      return true
    }
    return workComposerSupportsFastMode(modelId: modelId, provider: provider)
  }

  var body: some View {
    screenBody
      .fills(dismiss)
  }

  /// Pricing v3: the opening message a person sent here is that new chat's
  /// proof, like a message from its composer (`noteAdProofSent`), when the
  /// chat runs on a DAEX Cloud computer. Only where this screen sends the
  /// opener itself: an opener left for the chat screen counts there.
  func noteOpeningMessageSent(chatId: String, machineKey: String? = nil, laneId: String? = nil) {
    cloudNoteOpeningMessageSent(
      machineKey: machineKey ?? selectedMachineKey ?? syncService.workspaceMachineKey,
      chatId: chatId,
      laneId: laneId ?? (isAutoCreateLane ? nil : selectedLaneId),
      sync: syncService
    )
  }

  private var screenBody: some View {
    // Keep the start pills and composer over the same backdrop as the header.
    ScrollView {
      // Outer stack is unspaced so the collapsed carousel below contributes
      // neither height nor inter-item spacing.
      VStack(spacing: 0) {
        if headerTier.showsBranding {
          // The free height goes in equal parts above the logo, under it and
          // under the headline, so the logo is midway between the switcher
          // and the headline. What is left stays under the usage card.
          headerGap(minimum: Self.logoGap)
          ADEBrandGlyphHero(height: brandGlyphHeight, tint: ADEColor.textPrimary)
          headerGap(minimum: Self.logoGap)
          VStack(spacing: 12) {
            newChatHeadline
            sessionActionChips
          }
          .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { headlineHeight = $0 }
          headerGap(minimum: Self.usageCardGap)
        }

        // The carousel stays mounted at every tier and collapses to nothing
        // when the tier hides it: it owns `@State` stats behind a
        // `.task(id:)`, so removing it from the tree would refetch and flash
        // an empty card every time the header tier stepped back up.
        WorkUsageActivityCarousel(refreshRevision: usageRefreshRevision, maxHeight: usagePanelMaxHeight)
          .environmentObject(syncService)
          .padding(.top, usageCarouselTopPadding)
          .fixedSize(horizontal: false, vertical: true)
          .frame(maxHeight: headerTier.showsUsageCarousel ? nil : 0)
          .clipped()
          .opacity(headerTier.showsUsageCarousel ? 1 : 0)
          .allowsHitTesting(headerTier.showsUsageCarousel)
          .accessibilityHidden(!headerTier.showsUsageCarousel)

        Spacer(minLength: 0)
      }
      .frame(maxWidth: .infinity)
      .padding(.horizontal, 16)
      .padding(.top, headerTier.showsBranding ? 0 : 8)
      .padding(.bottom, headerTier == .compact ? 8 : 16)
      .frame(minHeight: headerTier.showsBranding ? max(0, scrollAreaHeight - bottomControlsHeight) : nil)
    }
    .frame(maxWidth: .infinity)
    .scrollBounceBehavior(.basedOnSize)
    .scrollDismissesKeyboard(.interactively)
    .refreshable {
      await MobileUsageQuotaStore.shared.load(using: syncService, refresh: true)
      usageRefreshRevision &+= 1
    }
    .animation(reduceMotion ? nil : .smooth(duration: 0.2), value: headerTier)
    .safeAreaInset(edge: .bottom, spacing: 0) {
      VStack(spacing: 8) {
        // Pinned: where the chat starts stays reachable no matter how tall the
        // composer grows or whether the keyboard is up. On the prompt box's
        // own left edge.
        startControls
          .padding(.horizontal, 10)

        if let cloudFootnote {
          Text(cloudFootnote.text)
            .font(.caption)
            .foregroundStyle(cloudFootnote.warns ? ADEColor.warning : ADEColor.textSecondary)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
            .modifier(WorkNewChatNotePlane())
            .padding(.horizontal, 14)
            .adeInspectable("Work.NewChat.CloudFootnote")
          if projectCloudRefusal != nil {
            // No sign-in and no ads change what this project needs.
            EmptyView()
          } else if cloudStore.isBlockedByFreeCreditsGitHubHold(cloudPick.startSize) {
            GitHubAuthRecoveryControls(
              forCloudLaunch: true,
              connectAccessibilityIdentifier: "Cloud.ConnectGitHub"
            )
              .frame(maxWidth: .infinity, alignment: .leading)
              .padding(.horizontal, 14)
          } else if let account = cloudStore.account, cloudAdsLetSmallRun(account, size: cloudPick.startSize) {
            CloudTurnOnAdsButton()
              .frame(maxWidth: .infinity, alignment: .leading)
              .padding(.horizontal, 14)
          }
        }

        if cloudCliDraft == nil { launchSelectionRow }

        if let errorMessage {
          Text(errorMessage)
            .font(.caption)
            .foregroundStyle(ADEColor.danger)
            .multilineTextAlignment(.center)
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
            .background(ADEKit.surface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(ADEKit.edge, lineWidth: 0.75))
            .padding(.horizontal, 20)
        }

        if adsOffHere {
          WorkFreeModelsAdsOffCard(
            modelId: modelId,
            disabled: isSending,
            onTurnAdsOn: turnFreeModelAdsOn,
            onUseZen: freeModelsZenId.map { zen in { useFreeModel(zen) } },
            onOtherModels: { modelPickerPresented = true }
          )
          .padding(.horizontal, 14)
        }

        VStack(spacing: 0) {
          if cloudCliDraft == nil, let upgrade = shownModelUpgrade {
            // A tab on the prompt box, inset from its sides.
            WorkModelUpgradeStrip(
              upgrade: upgrade,
              isBusy: isSending,
              fastOn: codexFastMode,
              provider: provider,
              onSwitch: { switchToNewerModelVersion(upgrade) },
              onDismiss: {
                WorkModelUpgradeMemory.dismiss(upgrade)
                modelUpgrade = nil
              }
            )
            .padding(.horizontal, 26)
            .transition(.opacity)
          }
          if cloudCliDraft != nil {
            cloudCliLogin
              .padding(.horizontal, 22)
          } else if let problem = payerProblem, problem.fix != .wait || !cloudCliBlocked {
            WorkPayerNote(
              problem: problem,
              onPick: { modelPickerPresented = true },
              onRetry: {
                if usesGrokCloudDraftPayer {
                  grokCloudDraftPayer = nil
                  cloudLaunches.signInsMayHaveChanged()
                  Task { await cloudLaunches.loadCatalogIfNeeded(using: syncService) }
                }
                Task { await payers.refresh(payerPlace, host: selectedMachineHost, using: syncService, force: true) }
              },
              onSettings: { syncService.settingsPresented = true }
            )
            .padding(.horizontal, 22)
          } else if let issue = cloudRoute.issue {
            WorkCloudKeyIssue(
              message: issue, onSwitchModel: { modelPickerPresented = true },
              onUseSubscription: provider == "claude" || provider == "codex" ? useCloudSubscription : nil,
              subscriptionInChat: CloudPlan.isOn(provider)
            ) {
              cloudLaunches.signInsMayHaveChanged()
              Task { await cloudLaunches.loadCatalogIfNeeded(using: syncService) }
            }
            .padding(.horizontal, 22)
          } else if cloudCliBlocked {
            cloudClaudeControls
          } else if let billingNote = cloudBillingNote {
            billingNote
              .padding(.horizontal, 22)
          }
          composerBar
        }
      }
      // Match the transcript column before the first send, including the
      // controls above the composer: the whole column, like the thread.
      .frame(maxWidth: .infinity)
      .animation(reduceMotion ? nil : .smooth(duration: 0.2), value: shownModelUpgrade)
      .padding(.bottom, 4)
      // Held landscape on the Duo, the prompt box's bottom lines up with the
      // edge bar's last capsule.
      .duoEdgeBarAlignedBottom(contentBottomPadding: 4)
      .onGeometryChange(for: CGFloat.self) { proxy in
        proxy.size.height
      } action: { height in
        bottomControlsHeight = height
        applyHeaderHeight()
      }
    }
    // Measured outside the inset, so this is the full height the page has;
    // the floating controls' own height is subtracted in `applyHeaderHeight`.
    .onGeometryChange(for: CGFloat.self) { proxy in
      proxy.size.height
    } action: { height in
      scrollAreaHeight = height
      applyHeaderHeight()
    }
    .adeAtmosphericBackground(.hero)
    .adeNavigationGlass()
    .navigationTitle("")
    .navigationBarTitleDisplayMode(.inline)
    .toolbar(.hidden, for: .tabBar)
    .adeRootTabBarHidden()
    .adeAnalyticsScreen(.workNewChat)
    // On a display whose bar runs down a curved edge (the Duo's closed outer
    // display), the system back button lands in that strip beside the prompt
    // box; Back belongs at the top. Every other phone keeps the system button.
    .navigationBarBackButtonHidden(duoLayout.hasEdgeRail)
    .adeInteractiveSwipeBack()
    .modifier(WorkNewChatTopBackButton(shown: duoLayout.hasEdgeRail) { dismiss() })
    .modifier(WorkNewChatTopSwitcher(
      selection: startChoice,
      leadAvailable: leadStartAvailable,
      busy: isSending,
      disabled: cloudCliDraft != nil || isSending || shellLaunchBusy,
      onSelect: pickStart
    ))
    // First: the page a fold or an unfold just built again keeps its picks.
    .onChange(of: poseCarry, initial: true) { _, next in
      let carry = WorkNewChatPoseCarry.shared
      if !poseCarryChecked {
        poseCarryChecked = true
        carry.layoutId = layoutId
        pageLifetime.hold(pageId)
        if let pageId, carry.pageId == pageId, let kept = carry.picks {
          restore(kept)
          return
        }
      }
      carry.pageId = pageId
      carry.picks = next
    }
    .task(id: isCloudTargetForSignIn) {
      if isCloudTargetForSignIn { await cloudLaunches.loadCatalogIfNeeded(using: syncService) }
    }
    .onAppear {
      // A sign-in or key may have changed since the last read: DAEX Cloud's next load reads them again.
      cloudLaunches.signInsMayHaveChanged()
      guard cloudCliDraft == nil else { return }
      if selectDefaultMachine() {
        // Keep the selected lane when opening from a Cloud checkout.
        if workspaceIsCloudComputer, let preferredLaneId, let key = syncService.workspaceMachineKey {
          let ids = [preferredLaneId, workRemoteLaneId(machineKey: key, laneId: preferredLaneId)]
          if let id = ids.first(where: { id in remoteLanes.contains { $0.id == id } }) { selectedLaneId = id }
        }
      }
      // A lane of another machine opens the page on that machine.
      if selectedMachineKey == nil, openingPlace == nil, copyFirst == nil,
         let preferredLaneId,
         let remote = workParseRemoteLaneId(preferredLaneId),
         remote.machineKey != syncService.workspaceMachineKey {
        selectedMachineKey = remote.machineKey
        selectedLaneId = preferredLaneId
        startRemoteLanesLoad(keepSelection: true)
      }
      if selectedLaneId.isEmpty {
        selectedLaneId = defaultNewSessionLane?.id ?? ""
      }
      #if DEBUG
      if ProcessInfo.processInfo.arguments.contains("-adePreviewFocusComposer") {
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) { composerFocused = true }
      }
      #endif
      if runtimeMode.isEmpty {
        runtimeMode = workDefaultRuntimeMode(provider: provider)
      }
    }
    .onChange(of: composerSelection) { _, newValue in
      // Persist the full selection without deriving one setting from another.
      // A free model ADE picked is not the person's choice: never remember it,
      // also after a change to another setting such as the access mode.
      // Nor is a saved API connection's model: its id means nothing without its key.
      guard cloudCliDraft == nil, !isOnFreeDefault, draftPayer?.isApi != true else { return }
      WorkComposerPreferences.save(newValue)
    }
    .modifier(WorkPayerSync(
      payers: payers, place: payerPlace, host: selectedMachineHost, sync: syncService,
      provider: provider, modelId: modelId, cli: sessionMode == .cli, projectId: activeProjectId,
      holds: cloudCliDraft != nil || isSending || selectedPreset != nil || isOnFreeDefault,
      onModel: showPayerModel(provider:modelId:),
      onDefaultsKnown: { if !modelPickedByPerson { checkModelOnMachine() } }
    ))
    // A machine with nothing signed in starts the chat on a free model.
    .task(id: freeDefaultTaskKey) { if cloudCliDraft == nil { await applyFreeDefaultIfNeeded() } }
    .task(id: WorkGrokCloudDraftPayer.consentScopeKey(
      provider: provider,
      machineKey: payerPlace.machineKey,
      isCloud: isCloudSelected,
      isCli: sessionMode == .cli,
      projectId: activeProjectId
    )) {
      grokCloudDraftPayer = nil
      captureAutomaticGrokCloudKeyIfNeeded()
      if isCloudTargetForSignIn, ["claude", "codex", "antigravity", "grok"].contains(provider) {
        await cloudLaunches.loadCatalogIfNeeded(using: syncService)
        captureAutomaticGrokCloudKeyIfNeeded()
      }
    }
    .onChange(of: grokAutomaticKeyCaptureKey, initial: true) { _, _ in
      captureAutomaticGrokCloudKeyIfNeeded()
    }
    .onChange(of: sessionMode) { _, mode in
      guard mode == .cli else { return }
      if workIsAdeFreeModel(modelId) {
        selectedPreset = nil
        selectedModelOption = nil
        reasoningEffort = ""
        codexFastMode = false
        modelId = ""
        if isCloudSelected {
          pickCloudModelIfNeeded()
        } else if let pick = workDefaultModelIdForAvailabilityMode(preferredProvider: provider, mode: .cli) {
          provider = pick.provider
          modelId = pick.modelId
        }
      }
      // The CLI start records Linear links only. A GitHub choice made in chat
      // mode must not ride the prompt with no session link behind it.
      launchIssues.removeAll { issue in
        if case .github = issue { return true }
        return false
      }
    }
    .task { await applyHostLaunchDefaults() }
    // "A newer version is out" for the composer's model on the chosen machine.
    .modifier(WorkModelUpgradeRefreshTask(key: modelUpgradeTaskKey) { await refreshModelUpgrade() })
    .task(id: launchAccountsTaskKey) { await loadLaunchAccounts() }
    .modifier(startSheets)
    .workCloudFreeModelsAsk($cloudFreeModelsAsk)
    .sheet(isPresented: $linearIssuePickerPresented) {
      WorkLinearIssuePickerSheet(syncService: syncService, onPick: addLinearLaunchIssue)
    }
    .sheet(isPresented: $githubIssuePickerPresented) {
      WorkGitHubIssuePickerSheet(syncService: syncService, onPick: addGitHubLaunchIssue)
    }
    .sheet(isPresented: $modelPickerPresented, onDismiss: {
      modelPickerInitialMode = .use
      pendingTagReplaceRange = nil
      cloudSuggestions.clearPendingBrowseMatch()
    }) {
      WorkModelPickerSheet(
        currentModelId: modelId,
        currentProvider: provider,
        messageActions: AnyView(WorkMessageActionsMenuButton(
          provider: provider,
          effort: reasoningEffort,
          readsUltrathink: workModelReadsUltrathink(runsHarness: selectedPreset != nil, modelId: modelId),
          draftState: firstMessage
        )),
        currentReasoningEffort: reasoningEffort,
        currentCodexFastMode: codexFastMode,
        // On ADE Cloud the catalog's flag decides at the start, not this computer's setting.
        fastModeAllowed: isCloudSelected ? true : fastModeAllowed,
        launchAvailabilityMode: sessionMode == .cli ? .cli : .chat,
        onSwitchToChat: { pickStart(.chat) },
        lanes: visibleLanes,
        // Custom harnesses are the connected host's own; another machine's list
        // (or ADE Cloud) would offer a preset this launch cannot resolve.
        harnessPresets: selectedMachineKey == nil ? harnessPresets : [],
        isBusy: false,
        onSelectPreset: { preset in
          modelPickedByPerson = true
          payers.pick(nil, modelId: preset.model, from: (provider, modelId))
          freeDefaultSelection = nil
          selectedPreset = preset
          selectedModelOption = nil
          modelId = preset.model
          provider = sessionMode == .chat
            ? workNormalizedChatProvider(preset.harness)
            : preset.harness
          if !reasoningEffort.isEmpty { reasoningEffort = "" }
          if codexFastMode { codexFastMode = false }
          machineModelHint = nil
          prefetchPickedAgent()
        },
        selectedPresetId: selectedPreset?.id,
        currentCopilotContextTier: copilotContextTier,
        currentCopilotAutoTier: copilotAutoTier,
        onSelectCopilotTiers: { context, auto in
          copilotContextTier = context
          copilotAutoTier = auto
        },
        // ADE Cloud lists its own models; an empty list until it arrives, never
        // the connected machine's.
        cloudCatalog: isCloudSelected ? (cloudLaunches.catalog ?? .pending) : nil,
        // Free models are read and downloaded on the chosen machine only.
        freeModelsMachine: selectedMachineHost.map { WorkFreeModelsMachine.host($0) } ?? .unreachable,
        // So is the main list: another computer's models, never the open one's.
        catalogMachine: pickerCatalogMachine,
        payers: payers,
        initialMode: modelPickerInitialMode,
        onTagModel: { option, pickedReasoning, runtimeProvider in
          cloudSuggestions.insertTaggedModel(
            option: option,
            effort: pickedReasoning,
            runtimeProvider: runtimeProvider,
            replacing: pendingTagReplaceRange
          )
          pendingTagReplaceRange = nil
        },
        onSelect: { option, pickedReasoning, runtimeProvider, pickedFastMode in
          modelPickedByPerson = true
          // An older version picked by hand turns its newer-version pair down.
          // The picker also reports effort and Fast changes on the current
          // model; those are not a pick and decline nothing.
          if !option.isDirectConnectionModel, option.id != modelId
            || ((pickedReasoning ?? "") == reasoningEffort && pickedFastMode == codexFastMode) {
            noteModelHandPicked(option.id)
          }
          freeDefaultSelection = nil
          selectedPreset = nil
          selectedModelOption = option
          modelId = option.id
          provider = option.isDirectConnectionModel
            // The model id is the connection's own: only its agent is known.
            ? runtimeProvider
            : sessionMode == .chat
              ? workNormalizedChatProvider(runtimeProvider)
              : workResolveCliProvider(for: option.id, provider: runtimeProvider) ?? runtimeProvider
          let nextReasoning = pickedReasoning ?? ""
          if nextReasoning != reasoningEffort { reasoningEffort = nextReasoning }
          if pickedFastMode != codexFastMode { codexFastMode = pickedFastMode }
          prefetchPickedAgent()
        }
      )
    }
    .task(id: syncService.workspaceHostInventoryMachineKey ?? "") {
      await loadHarnessPresets()
    }
  }

  /// Gets the picked model's agent ready on the chosen machine before the first
  /// message (desktop `useAgentToolPrefetch`). A new DAEX Cloud computer gets
  /// its agent when it starts.
  private func prefetchPickedAgent() {
    guard !isCloudSelected, let host = selectedMachineHost else { return }
    let pickedProvider = provider
    let cli = sessionMode == .cli
    Task { _ = await workPinnedToolStatus(provider: pickedProvider, host: host, picked: true, cli: cli) }
  }

  /// The chosen machine's connection: the workspace owner one, or the roster
  /// connection to another machine. Nil for ADE Cloud and for a machine the
  /// phone has no connection to.
  private var selectedMachineHost: ProviderAccountsHost? {
    if let draft = cloudCliDraft, draft.currentLane(sync: syncService, lanes: lanes) == nil { return nil }
    guard !isCloudSelected else { return nil }
    guard let selectedMachineKey else { return syncService }
    return machineFleet.connection(for: selectedMachineKey)
  }

  /// The computer the picker reads its main list from.
  private var pickerCatalogMachine: WorkFreeModelsMachine {
    guard selectedMachineKey != nil, !isCloudSelected else { return .automatic }
    guard let host = selectedMachineHost else { return .unreachable }
    return .host(host)
  }

  /// The chosen computer's link, as the page draws it.
  private var selectedMachineLink: SyncPresentedLink {
    guard let selectedMachineKey else { return syncService.presentedLink }
    return machineFleet.connection(for: selectedMachineKey)?.presentedLink ?? .offline
  }

  private var freeDefaultTaskKey: String {
    let phase = selectedMachineKey
      .flatMap { machineFleet.connection(for: $0) }
      .map { String(describing: $0.phase) }
      ?? String(describing: syncService.connectionState)
    // The socket can stay down while the page stops waiting for it.
    let link = selectedMachineLink.showsLive
    // A new free list (OpenCode finished downloading), a sign-in on this
    // machine and the end of a launch all run the free default again.
    // The machine itself, too: the project connection can move to another one.
    let host = selectedMachineHost
    let machine = host.map { WorkFreeModelsStatusStore.key(for: $0) } ?? (isCloudSelected ? "cloud" : "none")
    let generation = host.map { freeModelsStore.generation(for: $0) } ?? 0
    // DAEX Cloud: the account's answer arriving (sign-ins, the model list) runs it again.
    let cloud = isCloudSelected ? (cloudFreeDefaultModelId ?? "-") : ""
    return "\(machine)|\(phase)|\(link)|\(sessionMode)|\(generation)|\(isSending)|\(cloud)|\(keyOutranksFree)"
  }

  /// The person's own default for new chats is an API key: it needs no
  /// sign-in, so a computer without one gives no reason for a free model.
  private var keyOutranksFree: Bool {
    payers.paidDefault(provider: isOnFreeDefault ? openingSelection.provider : provider, at: payerPlace)
  }

  /// DAEX Cloud's free default for a new chat (`NewChatCloudPick.freeDefaultModelId`), while DAEX Cloud is picked.
  private var cloudFreeDefaultModelId: String? {
    isCloudSelected ? NewChatCloudPick.freeDefaultModelId(cloudStore: cloudStore, cloudLaunches: cloudLaunches) : nil
  }

  /// Nothing signed in on the chosen machine: start on its free default (the
  /// manifest's preferred free model it lists, else its first), unless the
  /// person already picked something here. A machine with a provider signed
  /// in, or an older one, leaves the page as it always was, and takes back a
  /// free model ADE chose for another machine.
  @MainActor
  private func applyFreeDefaultIfNeeded() async {
    guard !keyOutranksFree else {
      freeDefaultModelId = nil
      revertFreeDefaultUnlessBusy()
      return
    }
    guard let host = selectedMachineHost else {
      freeModelsStatus = nil
      freeDefaultModelId = nil
      // DAEX Cloud with nothing on the account to run a chat: its free default.
      if let pick = cloudFreeDefaultModelId {
        guard takesFreeDefault(pick) else { return }
        let selection = freeModelSelection(pick)
        freeDefaultSelection = selection
        applyFreeModelSelection(selection)
        return
      }
      revertFreeDefaultUnlessBusy()
      return
    }
    // A return to the app dials the computer again: the pick stays as it is,
    // and this runs once that dial ends.
    guard selectedMachineLink != .resuming else { return }
    let status = await WorkFreeModelsStatusStore.shared.status(for: host)
    guard !Task.isCancelled else { return }
    freeModelsStatus = status
    guard let status, status.nothingSignedIn else {
      freeDefaultModelId = nil
      revertFreeDefaultUnlessBusy()
      return
    }
    // A launch reads the composer, so nothing changes while one runs, and the
    // free list is not read either. The task runs again when it ends.
    guard !isSending else { return }
    let pick = await workFreeDefaultModelId(on: host, status: status)
    guard !Task.isCancelled else { return }
    freeDefaultModelId = pick
    // This machine has no free model to start on.
    guard let pick else {
      revertFreeDefaultUnlessBusy()
      return
    }
    guard takesFreeDefault(pick) else { return }
    let selection = freeModelSelection(pick)
    // Set before the fields change, so the save on change sees it.
    freeDefaultSelection = selection
    applyFreeModelSelection(selection)
  }

  /// The free default's rule, shared with the Hub (`NewChatCloudPick.takesFreeDefault`).
  private func takesFreeDefault(_ pick: String) -> Bool {
    // Ads off never switches the model by itself: the card offers it.
    guard !adsOffHere else { return false }
    return NewChatCloudPick.takesFreeDefault(
      pick, modelId: modelId, onFreeDefault: isOnFreeDefault, pickedByPerson: modelPickedByPerson,
      hasHarness: selectedPreset != nil || payers.payer?.byPerson == true || draftPayer.map { !$0.isAccount } == true,
      busy: isSending, sessionMode: sessionMode
    )
  }

  // MARK: Newer model version (ADE-300)

  private var modelUpgradeTaskKey: String {
    [modelId, modelUpgradeMachineKey, "\(sessionMode)", selectedPreset?.id ?? ""].joined(separator: "|")
  }

  /// The machine the chat launches on, by its key: the chosen one, else the
  /// workspace owner, so a change of checkout reads that host's list.
  private var modelUpgradeMachineKey: String {
    selectedMachineKey ?? syncService.workspaceMachineKey ?? workOpenCheckoutFilterId
  }

  /// The launch destination and session mode determine which model upgrades apply.
  private var modelUpgradeScope: String {
    "\(modelUpgradeMachineKey)|\(isCloudSelected ? "cloud" : "local")|\(sessionMode)"
  }

  /// The suggestion while the composer is still on the older version, read
  /// from the list of the machine and mode it launches on now.
  private var shownModelUpgrade: WorkModelUpgrade? {
    guard let modelUpgrade, modelUpgrade.fromModelId == modelId, selectedPreset == nil, draftPayer?.isApi != true,
          modelUpgradeReadScope == modelUpgradeScope else { return nil }
    return modelUpgrade
  }

  /// Reads the chosen machine's models and suggests the newest version of
  /// the composer's model it runs, unless that pair was turned down. Chat
  /// and CLI alike: the CLI launches with the composer's model too.
  @MainActor
  private func refreshModelUpgrade() async {
    let from = modelId
    let scope = modelUpgradeScope
    guard selectedPreset == nil, draftPayer?.isApi != true, workModelNewerVersionName(from) != nil else {
      modelUpgrade = nil
      return
    }
    guard let available = await modelUpgradeCandidates(), !Task.isCancelled,
          modelId == from, modelUpgradeScope == scope else {
      if !Task.isCancelled { modelUpgrade = nil }
      return
    }
    modelUpgradeAvailable = available
    if let picked = modelUpgradeHandPicked {
      if picked != from || modelUpgradeHandPickedScope != scope {
        // Another model or machine since the pick: it no longer answers this one.
        modelUpgradeHandPicked = nil
      } else if WorkModelUpgradeMemory.notePicked(from, available: available) {
        // Kept until a newer version is listed and the answer recorded.
        modelUpgradeHandPicked = nil
      }
    }
    modelUpgrade = WorkModelUpgradeMemory.suggestion(for: from, available: available)
    modelUpgradeReadScope = scope
  }

  /// A model picked by hand: when it is an older version, its pair is turned
  /// down, now if it is the one the strip offers for, else once the list is read.
  private func noteModelHandPicked(_ pickedId: String) {
    guard workModelNewerVersionName(pickedId) != nil else {
      modelUpgradeHandPicked = nil
      return
    }
    if let shown = shownModelUpgrade, shown.fromModelId == pickedId {
      WorkModelUpgradeMemory.dismiss(shown)
      modelUpgrade = nil
      modelUpgradeHandPicked = nil
    } else {
      modelUpgradeHandPicked = pickedId
      modelUpgradeHandPickedScope = modelUpgradeScope
    }
  }

  /// The models the chosen machine runs, from its own list. Nil for another
  /// machine: the phone holds no list for it, so nothing is suggested there.
  @MainActor
  private func modelUpgradeCandidates() async -> [String]? {
    if isCloudSelected {
      await cloudLaunches.loadCatalogIfNeeded(using: syncService)
      return cloudProviderEntry?.models.map(\.id)
    }
    guard selectedMachineKey == nil,
          let catalog = try? await syncService.getChatModelCatalog(mode: "cached") else { return nil }
    return workAvailableCatalogModelIds(catalog, mode: sessionMode == .cli ? .cli : .chat)
  }

  /// Switch: the same change a pick in the picker makes.
  private func switchToNewerModelVersion(_ upgrade: WorkModelUpgrade) {
    guard !isSending, modelId == upgrade.fromModelId, shownModelUpgrade == upgrade else { return }
    modelPickedByPerson = true
    modelUpgradeHandPicked = nil
    // A saved Custom harness still loading must not land over the switch.
    restoredPresetId = nil
    freeDefaultSelection = nil
    selectedPreset = nil
    selectedModelOption = nil
    modelId = upgrade.toModelId
    // Keep the thinking level when the newer version has it, read from the
    // list the successor came from: ADE Cloud's, or the machine's.
    if !reasoningEffort.isEmpty {
      if isCloudSelected {
        if let cloudModel = cloudProviderEntry?.models.first(where: { $0.id == upgrade.toModelId }),
           !cloudModel.reasoningTiers.contains(reasoningEffort) {
          reasoningEffort = cloudModel.defaultReasoningEffort ?? ""
        }
      } else if let entry = WorkModelMentionDirectory.shared.entry(for: upgrade.toModelId),
                !entry.reasoningTiers.isEmpty, !entry.reasoningTiers.contains(reasoningEffort) {
        reasoningEffort = entry.defaultEffort ?? ""
      }
    }
    modelUpgrade = nil
  }

  /// A free model's composer selection: OpenCode, its default mode, no effort.
  private func freeModelSelection(_ id: String) -> WorkComposerPreferences.Selection {
    WorkComposerPreferences.Selection(
      provider: "opencode",
      modelId: id,
      runtimeMode: workDefaultRuntimeMode(provider: "opencode"),
      reasoningEffort: "",
      codexFastMode: false
    )
  }

  /// A message waits here on a model whose ads are off (`WorkFreeModelsAdsOffCard`).
  private var adsOffHere: Bool {
    WorkFreeModelsAdsOffCard.shows(stoppedOn: adsOffModelId, modelId: modelId, freeModels: cloudStore.account?.freeModels)
  }

  /// OpenCode Zen's free model where this chat would run.
  private var freeModelsZenId: String? {
    NewChatCloudPick.zenModelId(onCloud: isCloudSelected, cloudLaunches: cloudLaunches)
  }

  /// Before a send: the DAEX Free Models question
  /// (`NewChatCloudPick.askFreeModelsIfNeeded`). False: send nothing; the
  /// draft stays, with the ads-off card or the sentence if any.
  @MainActor
  func askFreeModelsIfNeeded(turningOn: Bool = false) async -> Bool {
    guard sessionMode == .chat, workIsAdeFreeModel(modelId) else { return true }
    let asked = modelId
    let name = cloudProviderEntry?.models.first { $0.id == asked }?.displayName ?? prettyNewChatModelName(asked)
    busy = true
    let answer = await NewChatCloudPick.askFreeModelsIfNeeded(
      modelId: asked, modelName: name, turningOn: turningOn, cloudStore: cloudStore,
      zenModelId: { freeModelsZenId }, into: $cloudFreeModelsAsk
    )
    // Set before `busy` ends: a start ending runs the free default again.
    adsOffModelId = answer == .adsOff ? asked : (answer == .stop(nil) ? adsOffModelId : nil)
    busy = false
    switch answer {
    case .send:
      return true
    case .sendOn(let zen):
      modelPickedByPerson = true
      freeDefaultSelection = nil
      selectedPreset = nil
      applyFreeModelSelection(freeModelSelection(zen))
      return true
    case .adsOff:
      return false
    case .stop(let message):
      if let message { errorMessage = message }
      return false
    }
  }

  /// Turn ads on: the question again, then the message in the box goes.
  private func turnFreeModelAdsOn() {
    guard !isSending else { return }
    errorMessage = nil
    Task { @MainActor in
      if await askFreeModelsIfNeeded(turningOn: true) { sendAfterAdsOn += 1 }
    }
  }

  /// The model a saved API connection brings, or the one to go back to.
  private func showPayerModel(provider next: String, modelId nextModel: String) {
    selectedModelOption = nil
    provider = next
    modelId = nextModel
    reasoningEffort = ""
    codexFastMode = false
    machineModelHint = nil
  }

  /// Settings' default is read again for the next computer. A choice of the
  /// person stays, and says so when it can't be used there.
  private func dropDefaultPayer() {
    guard payers.payer?.byPerson == false, let base = payers.clear() else { return }
    showPayerModel(provider: base.provider, modelId: base.modelId)
  }

  private func applyFreeModelSelection(_ selection: WorkComposerPreferences.Selection) {
    selectedModelOption = nil
    provider = selection.provider
    modelId = selection.modelId
    runtimeMode = selection.runtimeMode
    reasoningEffort = selection.reasoningEffort
    codexFastMode = selection.codexFastMode
    machineModelHint = nil
  }

  /// The composer still runs the free model ADE chose. Another setting (the
  /// access mode) can change; the model stays ADE's choice until the person
  /// picks a model or a harness, which clears `freeDefaultSelection`.
  var isOnFreeDefault: Bool {
    guard let freeDefaultSelection, selectedPreset == nil else { return false }
    return provider == freeDefaultSelection.provider && modelId == freeDefaultSelection.modelId
  }

  /// Puts back what the page opened on when the free model ADE chose no
  /// longer applies (another machine, no machine, someone signed in).
  private func revertFreeDefault() {
    guard !adsOffHere else { return }
    guard isOnFreeDefault else {
      freeDefaultSelection = nil
      return
    }
    freeDefaultSelection = nil
    provider = openingSelection.provider
    modelId = openingSelection.modelId
    runtimeMode = openingSelection.runtimeMode
    reasoningEffort = openingSelection.reasoningEffort
    codexFastMode = openingSelection.codexFastMode
    checkModelOnMachine()
  }

  /// A launch reads the composer: the revert waits until it ends.
  private func revertFreeDefaultUnlessBusy() {
    guard !isSending else { return }
    revertFreeDefault()
  }

  /// A brand-new person whose chosen model has no account here: the hint
  /// offers the machine's free model instead.
  private var freeModelOfferId: String? {
    guard freeModelsStatus?.isNewPerson == true, sessionMode == .chat,
          let freeDefaultModelId, !workIsFreeModel(modelId) else { return nil }
    return freeDefaultModelId
  }

  private func useFreeModel(_ id: String) {
    // A launch in progress keeps the model it started with.
    guard !isSending else { return }
    modelPickedByPerson = true
    payers.pick(nil, modelId: id, from: (provider, modelId))
    freeDefaultSelection = nil
    selectedPreset = nil
    applyFreeModelSelection(freeModelSelection(id))
  }

  /// Little height above the composer: a smaller logo and headline.
  private var brandingIsCompact: Bool {
    scrollAreaHeight > 0 && scrollAreaHeight - bottomControlsHeight < 370
  }

  private var brandGlyphHeight: CGFloat { brandingIsCompact ? 30 : 44 }

  /// The least space above and below the logo, and above the usage card.
  private static let logoGap: CGFloat = 8
  private static let usageCardGap: CGFloat = 16

  /// A part of the page's free height, up to a limit so a tall screen keeps
  /// the logo and the headline together.
  private func headerGap(minimum: CGFloat) -> some View {
    Color.clear
      .frame(minHeight: minimum, maxHeight: 56)
      .accessibilityHidden(true)
  }

  private var newChatHeadlineText: String {
    switch startChoice {
    case .chat: return "What would you like to work on?"
    case .cli: return "Start a CLI session"
    case .lead: return "What should your Lead run?"
    }
  }

  private var newChatHeadline: some View {
    Text(newChatHeadlineText)
      .font(brandingIsCompact ? .headline : .title3.weight(.semibold))
      .foregroundStyle(ADEColor.textPrimary)
      .multilineTextAlignment(.center)
      .fixedSize(horizontal: false, vertical: true)
      .accessibilityAddTraits(.isHeader)
      .frame(maxWidth: .infinity)
  }

  /// The two pills, and what the picked computer can't run under them.
  private var startControls: some View {
    VStack(alignment: .leading, spacing: 6) {
      let asked = openingPlace ?? unreachedPlace
      WorkStartPills(
        place: .init(
          project: asked?.entry.name ?? syncService.activeProject?.displayName,
          iconDataUrl: asked == nil ? placeIcon : asked?.entry.iconDataUrl,
          lane: isAutoCreateLane ? "New lane" : selectedConcreteLane?.displayName ?? (remoteLanesLoading ? "\u{2026}" : "Select lane")
        ),
        runOn: runOnPill,
        disabled: cloudCliDraft != nil || isSending || openingPlace != nil,
        onPlace: { openSheet($placePresented) },
        onRunOn: { openSheet($runOnPresented) }
      )
      if cloudCliDraft != nil {
        Text("Separate CLI. History and draft stay in chat.")
          .font(.caption)
          .foregroundStyle(ADEColor.textSecondary)
          .frame(maxWidth: .infinity, alignment: .leading)
          .padding(.horizontal, 12)
      } else if let unreachedPlace {
        unreachedNote(unreachedPlace)
      } else if let machineModelHint {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
          Text(machineModelHint)
            .font(.caption)
            .foregroundStyle(ADEColor.warning)
            .lineLimit(2)
          if let freeId = freeModelOfferId {
            Button("Use a free model") { useFreeModel(freeId) }
              .font(.caption.weight(.semibold))
              .foregroundStyle(ADEColor.accent)
              .buttonStyle(.plain)
              .fixedSize()
              .disabled(isSending)
              .accessibilityIdentifier("Work.NewChat.UseFreeModel")
          }
        }
        .modifier(WorkNewChatNotePlane())
        .padding(.horizontal, 4)
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
  }

  private var runOnPill: WorkStartPills.RunOn {
    if let asked = openingPlace ?? unreachedPlace {
      return .init(name: asked.copy.machineName, symbol: asked.machineSymbol, isLive: false)
    }
    if let copyFirst {
      return .init(name: copyFirst.candidate.name, symbol: copyFirst.candidate.symbol, isLive: copyFirst.candidate.isLive)
    }
    if hasNoStartPlace { return .init(name: "Select computer", symbol: "desktopcomputer", isLive: false) }
    let machine = selectedMachineOption
    return machine.isCloud
      ? .init(name: "Cloud", symbol: machine.symbol, detail: cloudPick.choice?.label)
      : .init(name: machine.name, symbol: machine.symbol, isLive: machine.isLive)
  }

  /// The asked computer did not answer: try it again, or move the chat to
  /// DAEX Cloud, which happens only on this tap.
  private func unreachedNote(_ place: WorkNewChatOpenTarget) -> some View {
    let cloud = workNewChatCloudOption(projectRefusal: projectCloudRefusal)
    return HStack(alignment: .firstTextBaseline, spacing: 10) {
      Text("Can\u{2019}t reach \(place.copy.machineName) right now.")
        .font(.caption)
        .foregroundStyle(ADEColor.warning)
        .lineLimit(2)
      Button("Try again") { openOnComputer(place) }
        .font(.caption.weight(.semibold))
        .foregroundStyle(ADEColor.accent)
        .buttonStyle(.plain)
        .fixedSize()
        .accessibilityIdentifier("Work.NewChat.RetryComputer")
      if cloud.refusal == nil {
        Button("Use \(Brand.cloudName)") { selectMachine(cloud) }
          .font(.caption.weight(.semibold))
          .foregroundStyle(ADEColor.accent)
          .buttonStyle(.plain)
          .fixedSize()
          .accessibilityIdentifier("Work.NewChat.UseCloud")
      }
    }
    .modifier(WorkNewChatNotePlane())
    .padding(.horizontal, 4)
  }

  private var poseCarry: WorkNewChatPoseCarry.Picks {
    WorkNewChatPoseCarry.Picks(
      machineKey: selectedMachineKey,
      laneId: selectedLaneId,
      picksLead: picksLead,
      cloudMac: cloudMac,
      cloudSizeId: cloudSizeId,
      cloudSizePicked: cloudSizePicked,
      placePresented: placePresented,
      runOnPresented: runOnPresented,
      text: firstMessage.text,
      issues: launchIssues,
      modelPickedByPerson: modelPickedByPerson,
      adsOffModelId: adsOffModelId == modelId ? adsOffModelId : nil,
      hostLaunchDefaultsChecked: hostLaunchDefaultsChecked,
      fastModeAllowed: fastModeAllowed,
      opening: openingPlace,
      unreached: unreachedPlace,
      payer: payers.payer,
      selection: composerSelection,
      mode: sessionMode,
      leftDefaultPayer: payers.leftDefault,
      copyFirst: copyFirst,
      copySheet: copySheet
    )
  }

  /// Puts back what the page showed before the pose changed.
  private func restore(_ kept: WorkNewChatPoseCarry.Picks) {
    if cloudCliDraft != nil {
      payers.restore(kept.payer, leftDefault: kept.leftDefaultPayer)
      if firstMessage.text.isEmpty { firstMessage.text = kept.text }
      return
    }
    picksLead = kept.picksLead
    if kept.machineKey == ADECloudMachine.id {
      selectMachine(workNewChatCloudOption())
    } else if let key = kept.machineKey {
      selectedMachineKey = key
      if kept.unreached == nil, kept.copyFirst == nil { startRemoteLanesLoad(keepSelection: true) }
    } else {
      selectedMachineKey = nil
    }
    unreachedPlace = kept.unreached
    copyFirst = kept.copyFirst
    copySheet = kept.copySheet
    payers.restore(kept.payer, leftDefault: kept.leftDefaultPayer)
    // Never saved as the last model, so this copy of the page did not open on it.
    if let payer = kept.payer, payer.isApi {
      showPayerModel(provider: payer.harness.rawValue, modelId: kept.selection.modelId)
    }
    // The copy of the page before this one began this open: follow the same one.
    if let target = kept.opening, let open = WorkNewChatPoseCarry.shared.openTask, open.target == target {
      follow(open.task, to: target)
    }
    if !kept.laneId.isEmpty { selectedLaneId = kept.laneId }
    cloudMac = kept.cloudMac
    cloudSizeId = kept.cloudSizeId
    cloudSizePicked = kept.cloudSizePicked
    placePresented = kept.placePresented
    runOnPresented = kept.runOnPresented
    if firstMessage.text.isEmpty { firstMessage.text = kept.text }
    launchIssues = kept.issues
    // The computer's launch defaults never replace a model picked before.
    modelPickedByPerson = kept.modelPickedByPerson
    if let stopped = kept.adsOffModelId {
      // The message waits on this model: the free default would put this copy on another one.
      adsOffModelId = stopped
      let selection = freeModelSelection(stopped)
      freeDefaultSelection = selection
      applyFreeModelSelection(selection)
    }
    hostLaunchDefaultsChecked = kept.hostLaunchDefaultsChecked
    fastModeAllowed = kept.fastModeAllowed
  }

  /// A new machine: its lanes and accounts. A machine that is not connected is
  /// reconnected; its lanes load once it is live.
  private func selectMachine(_ option: WorkNewChatMachineOption) {
    // A send in flight has already read its machine, account and issues. Only
    // this copy's own: one built during a send still restores its place.
    guard !busy else { return }
    errorMessage = nil
    if option.isCloud, let refusal = projectCloudRefusal {
      errorMessage = refusal
      return
    }
    if let place = unreachedPlace {
      // The same computer again is a retry of the project there.
      guard option.machineKey != place.machineKey else {
        openOnComputer(place)
        return
      }
      unreachedPlace = nil
    }
    let leavesCopyFirst = copyFirst != nil
    copyFirst = nil
    guard option.machineKey != selectedMachineKey || leavesCopyFirst else {
      // DAEX Cloud picked again: a new lane there, as the first pick gives.
      if option.isCloud { selectedLaneId = workAutoCreateLaneSentinelId }
      return
    }
    if selectedMachineKey != option.machineKey { selectedModelOption = nil }
    selectedMachineKey = option.machineKey
    // Issue links name things on the previous machine; they may not ride
    // along to the next launch.
    dropDefaultPayer()
    launchIssues.removeAll()
    launchAccountState.clear()
    let keepsAutoCreate = isAutoCreateLane
    if option.isCloud {
      // ADE Cloud: a new cloud lane by default, or one of the project's
      // cloud lanes. Its models come from the server's catalog.
      selectedPreset = nil
      clearRemoteLanes()
      remoteLanes = cloudLanes
      selectedLaneId = workAutoCreateLaneSentinelId
      machineModelHint = nil
      Task {
        await cloudLaunches.loadCatalogIfNeeded(using: syncService)
        pickCloudModelIfNeeded()
      }
      return
    }
    if option.machineKey == nil {
      clearRemoteLanes()
      selectedLaneId = keepsAutoCreate ? workAutoCreateLaneSentinelId : (workNewChatPrimaryLane(lanes)?.id ?? "")
    } else {
      // A saved Custom harness resolves against the machine that owns its key
      // and sign-in. Another machine's picker hides presets for exactly that
      // reason, so a selection made on the workspace owner must not ride along.
      selectedPreset = nil
      selectedLaneId = keepsAutoCreate ? workAutoCreateLaneSentinelId : ""
      startRemoteLanesLoad(keepSelection: keepsAutoCreate)
    }
    checkModelOnMachine()
  }

  /// Keeps the model on one ADE Cloud runs: the last cloud pick, else the
  /// catalog's default.
  private func pickCloudModelIfNeeded() {
    guard isCloudSelected, !payers.keepsModel(provider: provider, modelId: modelId, at: payerPlace),
          cloudProviderEntry?.models.contains(where: { $0.id == modelId }) != true,
          let pick = cloudLaunches.defaultModel(cli: sessionMode == .cli) else { return }
    provider = pick.provider
    modelId = pick.modelId
    reasoningEffort = ""
    codexFastMode = false
  }

  /// DAEX Cloud's lanes of the open project.
  private var cloudLanes: [LaneSummary] {
    workNewChatCloudLanes(
      listed: syncService.cloudLanesForActiveProject(),
      workspaceCloudKey: workspaceIsCloudComputer ? syncService.workspaceMachineKey : nil,
      workspaceLanes: lanes
    )
  }

  /// The lanes shown belong to a computer or a project just left: they go at
  /// once, and a read still in progress for them changes nothing.
  private func clearRemoteLanes() {
    remoteLanesGeneration &+= 1
    remoteLanes = []
    remoteLanesLoading = false
  }

  /// The open project as it is now, with the computer whose lanes are read.
  /// A nil key: the open one.
  private func startScope(machineKey: String?) -> WorkNewChatStartScope {
    WorkNewChatStartScope(
      projectId: syncService.activeProjectId ?? syncService.activeAccountProjectForCloud?.id,
      root: syncService.activeProjectRootPath,
      machineKey: machineKey ?? syncService.workspaceMachineKey
    )
  }

  /// Reads the picked computer's lanes, in place of the ones shown.
  private func startRemoteLanesLoad(keepSelection: Bool) {
    clearRemoteLanes()
    guard let key = selectedMachineKey, key != ADECloudMachine.id else { return }
    remoteLanesLoading = true
    let generation = remoteLanesGeneration
    let lanePick = lanePickGeneration
    let scope = startScope(machineKey: key)
    Task { @MainActor in
      await loadRemoteLanes(
        key: key, generation: generation, scope: scope, keepSelection: keepSelection, lanePick: lanePick
      )
      if remoteLanesGeneration == generation { remoteLanesLoading = false }
    }
  }

  @MainActor
  private func loadRemoteLanes(
    key: String,
    generation: Int,
    scope: WorkNewChatStartScope,
    keepSelection: Bool,
    lanePick: Int
  ) async {
    func isCurrent() -> Bool {
      remoteLanesGeneration == generation && selectedMachineKey == key && startScope(machineKey: key) == scope
    }
    // A machine that is not connected is connected now (reading its lanes never wakes a cloud computer).
    let live = await machineFleet.connect(machineKey: key, wake: false)
    guard isCurrent() else { return }
    guard let repo = remoteRepo(machineKey: key) else {
      errorMessage = "That machine has no checkout of this project."
      return
    }
    guard live else {
      errorMessage = "Can’t reach \(repo.machineName) right now."
      return
    }
    do {
      let snapshots = try await syncService.fetchRemoteLaneSnapshots(
        repo: repo,
        timeoutNanoseconds: LaneRemoteMachinesModel.readTimeoutNanoseconds
      )
      guard isCurrent() else { return }
      let read = syncService.pickerLanes(snapshots.map(\.lane), in: repo)
      remoteLanes = read
      // The picked lane's id names its copy only while another one has it too:
      // it can gain or lose that name in this read.
      if let picked = workParseRemoteLaneId(selectedLaneId), picked.machineKey == key,
         picked.checkoutProjectId == nil || picked.checkoutProjectId == repo.projectId,
         let now = read.first(where: { workParseRemoteLaneId($0.id)?.laneId == picked.laneId }) {
        selectedLaneId = now.id
      }
      // A lane picked since the read began is newer than what the caller asked.
      let keeps = keepSelection || lanePickGeneration != lanePick
      if !keeps || !read.contains(where: { $0.id == selectedLaneId }) && !isAutoCreateLane {
        selectedLaneId = workNewChatPrimaryLane(read)?.id ?? ""
      }
    } catch {
      guard isCurrent() else { return }
      errorMessage = "Can’t read \(repo.machineName)’s lanes: \(error.localizedDescription)"
    }
  }

  /// The connected machine's saved Custom harnesses. Silent on any failure:
  /// a host that does not advertise the action, or is offline, simply shows no
  /// Custom section.
  @MainActor
  private func loadHarnessPresets() async {
    guard syncService.supportsRemoteAction("account.getMachineInventory"),
          let machineKey = syncService.workspaceHostInventoryMachineKey,
          !machineKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    else {
      harnessPresets = []
      return
    }
    do {
      let detail = try await syncService.fetchMachineInventory(machineKey: machineKey)
      harnessPresets = detail.presets
      resolveRestoredPreset()
      if let selectedPreset, !detail.presets.contains(where: { $0.id == selectedPreset.id }) {
        self.selectedPreset = nil
      }
    } catch {
      harnessPresets = []
    }
  }

  /// The account provider the chosen model runs on, when that provider keeps
  /// real accounts. A Custom harness names its own sign-in, so it has no account
  /// to pick.
  private var launchAccountProvider: ProviderAccountProvider? {
    guard selectedPreset == nil, draftPayer?.isApi != true else { return nil }
    guard let cliProvider = workResolveCliProvider(for: modelId, provider: provider) else { return nil }
    return ProviderAccountProvider(rawValue: cliProvider.lowercased())
  }

  /// The signed-in accounts the chosen machine can run this model on. The
  /// choice appears when there is a real one: more than one, or one that is
  /// not the machine's default.
  private var launchAccountChoices: [ProviderAccount] {
    launchAccountState.choices
  }

  private var hasSavedDefault: Bool {
    ConnectionHarness(rawValue: provider).flatMap { payers.harness($0, cli: sessionMode == .cli)?.defaultSelection } != nil
  }

  private var launchAccountsScope: String {
    WorkLaunchAccountState.scope(
      provider: launchAccountProvider,
      machineKey: selectedMachineKey
    )
  }

  private var launchAccountsTaskKey: String {
    let hostPhase = selectedMachineKey
      .flatMap { machineFleet.connection(for: $0) }
      .map { String(describing: $0.phase) } ?? "none"
    return "\(launchAccountsScope)|\(hostPhase)"
  }

  /// Adds a picked issue to the launch, once per issue. Split out of the
  /// sheet closures so the screen's modifier chain stays checkable.
  private func addLinearLaunchIssue(_ issue: NormalizedLinearIssue) {
    let picked = WorkLaunchIssue.linear(issue)
    if !launchIssues.contains(where: { $0.id == picked.id }) {
      launchIssues.append(picked)
    }
    linearIssuePickerPresented = false
  }

  private func addGitHubLaunchIssue(_ issue: GitHubIssueRow, repo: GitHubRepoRefDTO) {
    let picked = WorkLaunchIssue.github(issue, owner: repo.owner, repo: repo.name)
    if !launchIssues.contains(where: { $0.id == picked.id }) {
      launchIssues.append(picked)
    }
    githubIssuePickerPresented = false
  }

  /// The chosen machine's real accounts for the model's provider. Read from the
  /// account commands, not the machine inventory: the inventory also lists a
  /// provider's own CLI logins (OpenCode's Anthropic, OpenAI…), which are not
  /// accounts any launch can switch to.
  @MainActor
  private func loadLaunchAccounts() async {
    let machineKey = payerPlace.machineKey
    let answered = await launchAccountState.load(
      provider: launchAccountProvider,
      machineKey: selectedMachineKey,
      machineFleet: machineFleet,
      syncService: syncService
    )
    // A read that failed, was cancelled or belongs to another provider or
    // computer says nothing about the pick.
    guard answered, machineKey == payerPlace.machineKey, launchAccountState.loadedScope == launchAccountsScope else { return }
    // Signed out of the account, only this read knows the choices: a pick that
    // is no longer one is dropped, so the pill names what the launch sends.
    if payerPlace.signedIn == false, let picked = draftPayer?.accountId,
       !launchAccountChoices.contains(where: { $0.id == picked }) {
      payers.clear()
    }
  }

  /// A new-chat issue row calls a host attach command, not just the tracker
  /// reader. An older host that can list Linear/GitHub cannot record the link,
  /// so the row must be absent rather than silently pretend it worked.
  /// On DAEX Cloud the issues ride the first message
  /// (`contextAttachments`), and the chat's computer links them; Linear reads
  /// through the account when no computer answers for the project.
  private var canAttachLinearLaunchIssue: Bool {
    if isCloudSelected { return true }
    return selectedMachineKey == nil && copyFirst == nil
      && syncService.canInvokeRemoteAction("lanes.attachLinearIssueToSession")
  }

  private var canAttachGitHubLaunchIssue: Bool {
    guard sessionMode == .chat else { return false }
    if isCloudSelected { return true }
    return selectedMachineKey == nil && copyFirst == nil
      && syncService.canInvokeRemoteAction("lanes.attachGitHubIssueToSession")
  }

  /// GitHub issues are read through this phone's computer for the project:
  /// on DAEX Cloud with none online, the menu says so.
  private var cloudGitHubIssuesNeedComputer: Bool {
    isCloudSelected && sessionMode == .chat && !githubIssuesAvailable
  }

  private var githubIssuesAvailable: Bool {
    // The issue pickers read the workspace owner's project. A chat on another
    // machine would show that machine's repo, so the phone offers no issue
    // context there until its pickers are machine-scoped.
    guard canAttachGitHubLaunchIssue,
          syncService.supportsGitHubIssuesPane,
          let projectId = activeProjectId
    else { return false }
    return syncService.githubIssuesMenuProjectIds.contains(projectId)
  }

  /// What the next launch carries beyond the lane and the prompt: the account
  /// it runs on and the issues it starts with. Only the picks that are set draw
  /// a pill; the controls themselves live in the composer's ⋯ menu.
  @ViewBuilder
  private var launchSelectionRow: some View {
    let payer = selectedPreset == nil
      ? payers.shown(provider: provider, modelId: modelId, cli: sessionMode == .cli) : nil
    if payer != nil || !launchIssues.isEmpty {
      ScrollView(.horizontal, showsIndicators: false) {
        HStack(spacing: 8) {
          if let payer {
            WorkPayerPill(label: payer.label, isAccount: draftPayer?.isAccount == true) { modelPickerPresented = true }
          }
          ForEach(launchIssues) { issue in
            Button {
              launchIssues.removeAll { $0.id == issue.id }
            } label: {
              launchOptionPill(systemImage: issue.symbolName, title: issue.identifier)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Remove \(issue.providerLabel) issue \(issue.identifier)")
          }
        }
        .padding(.horizontal, 10)
      }
    }
  }

  /// The account the launch runs on, as one row that opens a submenu: the
  /// full email addresses would otherwise fill the ⋯ menu.
  @ViewBuilder
  private var launchAccountMenu: some View {
    let accounts = launchAccountChoices
    // ADE Cloud signs its computer in with your logins; there is no machine
    // account list to pick from.
    if !isCloudSelected, launchAccountState.error || !accounts.isEmpty {
      Section {
        ADEMenu {
          Button {
            // Settings' default for new chats comes back by itself, if there is one.
            payers.clear()
          } label: {
            launchMenuRow(
              hasSavedDefault ? "Your default" : "Machine default",
              subtitle: hasSavedDefault ? "From Settings" : "Picked by the machine",
              checked: draftPayer?.byPerson != true
            )
          }
          Section {
            if let failure = launchAccountState.failure {
              if failure == .retryable {
                Button {
                  Task { await loadLaunchAccounts() }
                } label: {
                  Label("Couldn't load accounts. Retry", systemImage: "arrow.clockwise")
                }
                .accessibilityIdentifier("Work.NewChat.AccountRetry")
              } else {
                Text("Accounts aren't available on this machine.")
              }
            } else {
              ForEach(accounts) { account in
                Button {
                  payers.pickAccount(account.id, provider: provider, modelId: modelId, email: account.email)
                } label: {
                  launchAccountMenuRow(account, checked: draftPayer?.byPerson == true && draftPayer?.accountId == account.id)
                }
              }
            }
          }
        } label: {
          Label {
            Text("Account")
            Text(payers.shown(provider: provider, modelId: modelId, cli: sessionMode == .cli)?.label ?? "Machine default")
          } icon: {
            Image(systemName: "person.crop.circle")
          }
        }
        .accessibilityIdentifier("Work.NewChat.AccountMenu")
      }
    }
  }

  /// The launch options, drawn by the composer's ⋯ menu: which account the run
  /// starts on, and the issues it starts with.
  @ViewBuilder
  private var launchOptionsMenu: some View {
    // Chat and CLI are at the top of the page; these two start at once.
    startModeMenu.startRows
    launchAccountMenu
    WorkLaunchIssueMenuSection(
      linearAvailable: canAttachLinearLaunchIssue && syncService.linearConnected,
      githubAvailable: githubIssuesAvailable,
      githubNeedsComputer: cloudGitHubIssuesNeedComputer,
      issues: $launchIssues,
      identifierPrefix: "Work.NewChat",
      onPickLinear: { linearIssuePickerPresented = true },
      onPickGitHub: { githubIssuePickerPresented = true }
    )
  }

  @ViewBuilder
  private func launchMenuRow(_ title: String, subtitle: String? = nil, checked: Bool) -> some View {
    if checked {
      Label(title, systemImage: "checkmark")
    } else {
      Text(title)
    }
    if let subtitle { Text(subtitle) }
  }

  /// An email reads as its name with the domain beneath it, so a long
  /// address no longer wraps mid-word in a narrow menu.
  private func launchAccountMenuRow(_ account: ProviderAccount, checked: Bool) -> some View {
    let (title, domain) = streamerMode ? (account.anonymousName, nil) : account.menuNameParts
    var details = [domain].compactMap { $0 }
    if account.isDefault { details.append("machine default") }
    return launchMenuRow(
      title,
      subtitle: details.isEmpty ? nil : details.joined(separator: " · "),
      checked: checked
    )
  }

  private func launchOptionPill(systemImage: String, title: String) -> some View {
    HStack(spacing: 5) {
      Image(systemName: systemImage)
        .font(.system(size: 11, weight: .semibold))
      Text(title)
        .font(.system(size: 12, weight: .semibold))
        .lineLimit(1)
    }
    .foregroundStyle(ADEColor.textSecondary)
    .padding(.horizontal, 11)
    .frame(minHeight: 30)
    .adeKitPill()
  }

  /// Re-adopt the harness the last send ran under, once the machine's list
  /// proves the preset still exists and is bound. A manual pick already made
  /// while the fetch was in flight wins, and a preset only belongs to the
  /// workspace owner — the picker hides them for any other machine for the same
  /// reason.
  @MainActor
  private func resolveRestoredPreset() {
    guard selectedMachineKey == nil,
          selectedPreset == nil,
          selectedModelOption == nil,
          payers.payer?.byPerson != true,
          let restoredPresetId else { return }
    self.restoredPresetId = nil
    guard let preset = harnessPresets.first(where: { $0.id == restoredPresetId && $0.bound }) else { return }
    selectedPreset = preset
    modelId = preset.model
    provider = sessionMode == .chat
      ? workNormalizedChatProvider(preset.harness)
      : preset.harness
    machineModelHint = nil
  }

  /// The chosen model needs an account on the chosen machine. When that
  /// machine has none for the model's provider, pick its first provider's
  /// default model and say so.
  private func checkModelOnMachine() {
    guard cloudCliDraft == nil else { return }
    machineModelHint = nil
    // A free model needs no account: it runs in the machine's OpenCode.
    if workIsFreeModel(modelId) { return }
    // The account's defaults say whether an API key runs this model: read them
    // first. `WorkPayerSync` checks again when they are here.
    let place = payerPlace
    guard payers.defaultsKnown(at: place) || modelId.isEmpty, !payers.keepsModel(provider: provider, modelId: modelId, at: place) else { return }
    let machineName = selectedMachineOption.name
    let mode: WorkLaunchAvailabilityMode = sessionMode == .cli ? .cli : .chat
    switch workNewChatModelCheck(
      machineKey: selectedMachineKey ?? syncService.workspaceMachineKey,
      provider: provider,
      mode: mode
    ) {
    case .fits:
      return
    case .noAccount:
      machineModelHint = "\(machineName) has no account for this model."
    case .fallback(let fallbackModelId, let fallbackProvider):
      // No model yet (a fresh page): take the machine's quietly, no hint.
      let hadModel = !modelId.isEmpty
      let previous = prettyNewChatModelName(modelId)
      // The machine cannot run the preset's model; a preset whose model no
      // longer matches must not ride along with the launch.
      selectedPreset = nil
      selectedModelOption = nil
      modelId = fallbackModelId
      provider = sessionMode == .chat ? workNormalizedChatProvider(fallbackProvider) : fallbackProvider
      machineModelHint = hadModel ? "\(machineName) has no account for \(previous). Using \(prettyNewChatModelName(fallbackModelId))." : nil
    }
  }

  /// Parks composer focus while a pill's sheet is up; `sheetClosed` puts it
  /// back once the sheet is gone, but only if the composer had it.
  private func openSheet(_ presented: Binding<Bool>) {
    composerFocusedBeforeSheet = composerFocused
    composerFocused = false
    presented.wrappedValue = true
  }

  private func sheetClosed() {
    guard composerFocusedBeforeSheet else { return }
    composerFocusedBeforeSheet = false
    composerFocused = true
  }

  // MARK: Project and lane

  private var activeProjectIcon: String? {
    let own = syncService.activeProject?.iconDataUrl
    return syncService.activeAccountProjectForCloud.map { $0.shownIcon(own) } ?? own
  }

  /// The two pills' sheets and the import page. A modifier of its own: the
  /// screen's chain is already as long as the type checker takes.
  private var startSheets: WorkNewChatStartSheets {
    WorkNewChatStartSheets(
      placePresented: $placePresented,
      runOnPresented: $runOnPresented,
      importPresented: $importPresented,
      projectId: activeProjectId,
      iconKey: "\(syncService.activeProject?.id ?? "")|\(syncService.rosterRevision)",
      computer: cloudPick.choice,
      onClosed: sheetClosed,
      onProjectChanged: projectChanged,
      // Built from the whole list, so read once per change, not per keystroke.
      onIconChanged: { placeIcon = openEntry(in: projectEntries)?.iconDataUrl ?? activeProjectIcon },
      onPlaceOpened: loadNewLaneStartDetailIfNeeded,
      missingLanesKey: missingLanesKey,
      onMissingLanes: onRefreshLanes,
      runOnRows: { runOnRows },
      onPickRunOn: pickRunOn,
      offloadTargets: offloadTargets,
      onOffload: { offload($0) },
      place: { AnyView(placeSheet) },
      importPage: { AnyView(importPage) },
      copySheet: $copySheet,
      onCopied: copyIsReady
    )
  }

  /// Another project is open under the page: what it read for the last one goes.
  private func projectChanged() {
    guard cloudCliDraft == nil else { return }
    newLaneStartDetail = nil
    newLaneStartScope = nil
    if placePresented { loadNewLaneStartDetailIfNeeded() }
    // An open this page began settles the place itself when it ends.
    guard openingPlace == nil, !busy else { return }
    if let copyFirst {
      // The copy itself can open the new folder of this same project.
      if let id = syncService.activeAccountProjectForCloud?.id, id != copyFirst.project.id { startOver() }
    } else if unreachedPlace != nil {
      // Still the project that did not answer, unless a computer's is open now.
      guard syncService.activeProjectId != nil else { return }
      startOver()
    } else if isCloudSelected {
      guard projectCloudRefusal == nil else {
        startOver()
        return
      }
      clearRemoteLanes()
      remoteLanes = cloudLanes
      if !isAutoCreateLane, selectedConcreteLane == nil { selectedLaneId = workAutoCreateLaneSentinelId }
    } else if selectedMachineKey != nil {
      startRemoteLanesLoad(keepSelection: isAutoCreateLane)
    }
  }

  /// Set while a project this page changed to has no lanes here yet, and new
  /// with each change of its rows: the Work list under the page reads nothing.
  private var missingLanesKey: String? {
    guard lanes.isEmpty, pageId != nil, WorkNewChatPoseCarry.shared.projectChangePageId == pageId,
          let id = syncService.activeProjectId else { return nil }
    return "\(id)|\(syncService.isAttached)|\(syncService.workProjectionRevision)"
  }

  private var projectEntries: [HubComposerProjectEntry] {
    hubComposerEntries(syncService: syncService, fleet: machineFleet, isPicked: isOpenCopy)
  }

  private func isOpenCopy(_ copy: HubComposerCopy) -> Bool {
    copy.machineKey == nil && copy.project.id == syncService.activeProjectId
  }

  private func openEntry(in entries: [HubComposerProjectEntry]) -> HubComposerProjectEntry? {
    let accountId = syncService.activeAccountProjectForCloud?.id
    return entries.first { $0.accountProjectId != nil && $0.accountProjectId == accountId }
      ?? entries.first { $0.copies.contains(where: isOpenCopy) }
  }

  private var placeSheet: some View {
    let entries = projectEntries
    let open = openEntry(in: entries)
    var projects = entries.map { entry in
      WorkStartPlaceProject(id: entry.id, name: entry.name, iconDataUrl: entry.iconDataUrl, isSelected: entry.id == open?.id)
    }
    // The open project is always listed, also while its computer is away.
    if open == nil, let active = syncService.activeProject {
      projects.insert(
        WorkStartPlaceProject(id: active.id, name: active.displayName, iconDataUrl: activeProjectIcon, isSelected: true),
        at: 0
      )
    }
    return WorkStartPlaceSheet(
      projects: projects,
      lanes: [.new(
        startDetail: newLaneStartScope == startScope(machineKey: nil) ? newLaneStartDetail : nil,
        isSelected: isAutoCreateLane || openingPlace != nil
      )]
        // Until a project that opens answers, the lanes here are the last one's.
        + (openingPlace == nil ? visibleLanes : []).map { .existing($0, isSelected: $0.id == selectedLaneId) },
      lanesLoading: remoteLanesLoading || openingPlace != nil,
      onPickProject: { id in
        guard let entry = entries.first(where: { $0.id == id }), let copy = hubComposerDefaultCopy(entry) else { return }
        openProject(copy, of: entry)
      },
      onPickLane: { id in
        lanePickGeneration &+= 1
        selectedLaneId = id
      }
    )
  }

  /// Opens another project under this page: the message, the model and the
  /// mode stay; the lane and the computer start over for that project.
  private func openProject(_ copy: HubComposerCopy, of entry: HubComposerProjectEntry) {
    guard !isSending, openingPlace == nil else { return }
    if !copy.isCloud, let key = copy.machineKey {
      openOnComputer(WorkNewChatOpenTarget(
        copy: copy, entry: entry, machineKey: key,
        machineSymbol: machineSymbol(machineKey: key, name: copy.machineName)
      ))
      return
    }
    WorkNewChatPoseCarry.shared.projectChangePageId = pageId
    if copy.isCloud, let accountId = entry.accountProjectId {
      syncService.openAccountProjectScope(accountId)
      startOver()
    } else {
      syncService.selectProject(copy.project, accountProjectId: entry.accountProjectId)
      startOver()
    }
  }

  /// Opens the project on its computer and waits for that computer.
  private func openOnComputer(_ target: WorkNewChatOpenTarget, thenSend: Bool = false) {
    guard !isSending, openingPlace == nil else { return }
    let carry = WorkNewChatPoseCarry.shared
    carry.copiedSend = thenSend ? .init(target: target, accountUserId: AccountProjectStore.shared.activeUserId) : nil
    carry.projectChangePageId = pageId
    errorMessage = nil
    unreachedPlace = nil
    follow(carry.open(target, using: syncService), to: target)
  }

  private func follow(_ open: Task<WorkNewChatOpenResult, Never>, to target: WorkNewChatOpenTarget) {
    openingPlace = target
    Task { @MainActor in
      let result = await open.value
      guard openingPlace == target else { return }
      openingPlace = nil
      switch result {
      case .reached:
        startOver()
        sendAfterCopy(target)
      case .unreached:
        keepUnreached(target)
      case .elsewhere:
        // The Hub is up with its own notice, or another project opened.
        if !syncService.projectHubPresented { startOver() }
      }
    }
  }

  // MARK: Copy first

  /// A computer without the project: a new lane there, once Send copied the
  /// project to it.
  private func pickCopyFirst(_ candidate: StartOnCandidate, of project: AccountProject) {
    guard !isSending, openingPlace == nil else { return }
    clearPlacePicks()
    selectedPreset = nil
    selectedMachineKey = candidate.fleetKey == syncService.workspaceMachineKey
      ? nil : candidate.fleetKey ?? candidate.accountMachineKey
    copyFirst = WorkCopyFirstPick(
      project: project, candidate: candidate, accountUserId: AccountProjectStore.shared.activeUserId
    )
  }

  /// The project is on the picked computer: opens it there, then sends. A
  /// changed account, project or pick sends nothing, and the message stays.
  private func copyIsReady(_ pick: WorkCopyFirstPick, folder: MobileProjectSummary, phoneKey: String) {
    let carry = WorkNewChatPoseCarry.shared
    // A fold built the page again: its own sheet finds the folder.
    guard carry.layoutId == layoutId else { return }
    copySheet = nil
    let openId = syncService.activeAccountProjectForCloud?.id
    guard copyFirst == pick, pick.isCurrent,
          openId == pick.project.id || (openId == nil && syncService.activeProjectId == folder.id) else {
      errorMessage = "The project or the computer changed, so nothing was sent. Pick a computer, then send again."
      return
    }
    let copy = HubComposerCopy(
      machineKey: phoneKey, machineName: pick.candidate.name,
      accountMachineKey: pick.candidate.accountMachineKey, project: folder
    )
    openOnComputer(
      WorkNewChatOpenTarget(
        copy: copy,
        entry: HubComposerProjectEntry(
          id: pick.project.id, accountProjectId: pick.project.id, name: pick.project.shownName,
          iconDataUrl: pick.project.shownIcon(folder.iconDataUrl), copies: [copy]
        ),
        machineKey: phoneKey,
        machineSymbol: pick.candidate.symbol
      ),
      thenSend: true
    )
  }

  /// The new copy is open: the message that waited for it goes there.
  private func sendAfterCopy(_ target: WorkNewChatOpenTarget) {
    guard cloudCliDraft == nil else { return }
    let carry = WorkNewChatPoseCarry.shared
    guard let waiting = carry.copiedSend, carry.layoutId == layoutId else { return }
    carry.copiedSend = nil
    let root = syncNormalizedProjectRootScope(target.copy.project.rootPath)
    let isOpen = syncService.activeProjectId == target.copy.project.id
      || (root != nil && syncNormalizedProjectRootScope(syncService.activeProjectRootPath) == root)
    guard waiting.target == target, waiting.accountUserId == AccountProjectStore.shared.activeUserId,
          selectedMachineKey == nil, syncService.workspaceMachineKey == target.machineKey, isOpen else {
      noteCopiedWithoutSend()
      return
    }
    // The computer can't run the picked model: the hint says so, and the
    // person decides.
    guard machineModelHint == nil else { return }
    resumeSend += 1
  }

  private func noteCopiedWithoutSend() {
    errorMessage = "The project is copied. Check where the chat starts, then send your message."
  }

  /// The computer did not answer: the pills keep it, for a new lane there.
  /// DAEX Cloud is the person's own choice, never what this falls back to.
  private func keepUnreached(_ target: WorkNewChatOpenTarget) {
    clearPlacePicks()
    selectedPreset = nil
    selectedMachineKey = target.machineKey
    unreachedPlace = target
  }

  /// A new lane, and nothing that names the previous project or its computer.
  private func clearPlacePicks() {
    selectedModelOption = nil
    errorMessage = nil
    machineModelHint = nil
    unreachedPlace = nil
    copyFirst = nil
    clearRemoteLanes()
    selectedLaneId = workAutoCreateLaneSentinelId
    dropDefaultPayer()
    launchIssues.removeAll()
    launchAccountState.clear()
  }

  /// The place a page with no pick starts on, when that is not the open
  /// computer: DAEX Cloud, or, for a project DAEX Cloud can't run, another
  /// computer that has it. True when it picked one.
  @discardableResult
  private func selectDefaultMachine() -> Bool {
    guard selectedMachineKey == nil, openingPlace == nil, unreachedPlace == nil, copyFirst == nil else { return false }
    if workNewChatPrefersCloud(syncService: syncService) {
      selectMachine(workNewChatCloudOption())
      return true
    }
    guard syncService.isAccountProjectScope, let own = machineOptions.first(where: { !$0.isCloud }) else { return false }
    selectMachine(own)
    return true
  }

  /// A new lane on the project's own computer, or on DAEX Cloud when none
  /// serves it.
  private func startOver() {
    clearPlacePicks()
    selectedMachineKey = nil
    if !selectDefaultMachine() { checkModelOnMachine() }
  }

  // MARK: Run on

  /// The open project's folders on connected computers, and the ones among
  /// them no machine option stands for: a computer's second folder.
  private var projectFolders: (entry: HubComposerProjectEntry, all: [HubComposerCopy], second: [HubComposerCopy])? {
    guard let entry = openEntry(in: projectEntries) else { return nil }
    let all = entry.copies.filter { !$0.isCloud }
    return (entry, all, all.filter { $0.project.id != optionProjectId(machineKey: $0.machineKey) })
  }

  /// The folder a machine option starts in.
  private func optionProjectId(machineKey: String?) -> String? {
    guard let machineKey else { return syncService.activeProjectId }
    return syncService.remoteLaneRepo(machineKey: machineKey)?.projectId
  }

  private var runOnRows: [WorkRunOnRow] {
    let options = machineOptions
    let folders = projectFolders
    func folder(_ copy: HubComposerCopy?) -> String? {
      copy.flatMap { hubComposerFolderLabel($0, among: folders?.all ?? []) }
    }
    func folderRows(_ copies: [HubComposerCopy]) -> [WorkRunOnRow] {
      copies.map { copy in
        WorkRunOnRow(
          id: copy.id, name: copy.machineName,
          symbol: machineSymbol(machineKey: copy.machineKey ?? syncService.workspaceMachineKey, name: copy.machineName),
          detail: folder(copy) ?? "Connected"
        )
      }
    }
    let second = folders?.second ?? []
    let machines = options.flatMap { option in
      let isSelected = option.machineKey == selectedMachineKey && copyFirst == nil
      let detail: String? = if let refusal = option.refusal {
        refusal
      } else if option.isCloud {
        // A new lane reads its computer's size; a lane there has its own.
        !isSelected ? "A new lane on its own computer"
          : isAutoCreateLane ? nil : selectedConcreteLane.map { "In \($0.displayName)" }
      } else {
        !option.isLive ? "Not connected. Tap to connect." : folder(folders?.all.first {
          $0.machineKey == option.machineKey && $0.project.id == optionProjectId(machineKey: option.machineKey)
        }) ?? "Connected"
      }
      let row = WorkRunOnRow(
        id: option.id, name: option.name, symbol: option.symbol, detail: detail,
        isCloud: option.isCloud, isSelected: isSelected,
        isDisabled: option.refusal != nil && !option.needsGitHubForFreeCredits,
        warns: option.refusal != nil,
        staysOpen: option.isCloud && !option.needsGitHubForFreeCredits
      )
      // The computer's other folders of the project, right under it.
      return [row] + folderRows(second.filter { $0.machineKey == option.machineKey })
    }
    return machines
      + folderRows(second.filter { copy in !options.contains { $0.machineKey == copy.machineKey } })
      + workCopyFirstRows(copyFirstMachines(options), beside: options.map(\.name), pickedId: copyFirst?.candidate.id)
  }

  /// The computers a copy of the open project can go to first.
  private func copyFirstMachines(_ options: [WorkNewChatMachineOption]) -> [StartOnCandidate] {
    guard let project = syncService.activeAccountProjectForCloud else { return [] }
    return workCopyFirstMachines(
      for: project, syncService: syncService,
      listed: Set(options.map { $0.machineKey ?? syncService.workspaceMachineKey ?? "" })
    )
  }

  private func pickRunOn(_ row: WorkRunOnRow) {
    guard let option = machineOptions.first(where: { $0.id == row.id }) else {
      // A second folder is another checkout: the page opens it.
      if let folders = projectFolders, let copy = folders.second.first(where: { $0.id == row.id }) {
        openProject(copy, of: folders.entry)
      } else if let project = syncService.activeAccountProjectForCloud,
                let candidate = copyFirstMachines(machineOptions).first(where: { workCopyFirstRowId($0) == row.id }) {
        pickCopyFirst(candidate, of: project)
      }
      return
    }
    if option.needsGitHubForFreeCredits {
      // Picked all the same: the page then says what the hold is.
      selectMachine(option)
      Task {
        if option.switchesGitHubForFreeCredits {
          await GitHubAccountConnection.shared.switchAccount(forCloudLaunch: true)
        } else {
          await GitHubAccountConnection.shared.connect(forCloudLaunch: true)
        }
      }
    } else {
      selectMachine(option)
    }
  }

  // MARK: Chat, CLI, shell, import

  private var startModeMenu: WorkStartModeMenu {
    WorkStartModeMenu(
      mode: startChoice,
      leadAvailable: leadStartAvailable,
      disabled: isSending || shellLaunchBusy,
      onSelect: pickStart,
      shell: .init(
        blocked: shellBlocked,
        action: { if let lane = shellLane { Task { await launchShell(in: lane) } } }
      ),
      importSession: .init(
        blocked: importLane == nil ? "Needs a computer with this project" : nil,
        action: { importPresented = true }
      )
    )
  }

  /// A shell opens in a lane that exists on the workspace owner.
  private var shellLane: LaneSummary? {
    selectedMachineKey == nil ? selectedConcreteLane : nil
  }

  private var shellBlocked: String? {
    if let shellLane { return queuedShellLaneIds.contains(shellLane.id) ? "Queued" : nil }
    guard selectedMachineKey == nil else {
      return syncService.isAccountProjectScope ? "Needs a computer with this project" : "Only on \(syncService.workspaceMachineDisplayName)"
    }
    return "Pick a lane first"
  }

  /// Where the import browser starts: the picked lane on a live computer, else
  /// the open checkout. Another computer's sessions can be imported too.
  private var importLane: LaneSummary? {
    if !isCloudSelected, selectedMachineKey != nil, let lane = selectedConcreteLane {
      return lane
    }
    guard !syncService.isAccountProjectScope, !workspaceIsCloudComputer else { return nil }
    return shellLane ?? workNewChatPrimaryLane(lanes)
  }

  @ViewBuilder
  private var importPage: some View {
    if let importLane {
      WorkImportSessionScreen(
        lane: importLane,
        lanes: selectedMachineKey == nil ? visibleLanes : lanes,
        machineKey: selectedMachineKey,
        machineLanes: visibleLanes,
        onCliImported: onCliStarted,
        onChatImported: onChatImported
      )
      .environmentObject(syncService)
    }
  }

  /// The project's new-lane start, read once per project and only while the host
  /// answers. A slow answer never drops the connection: the line is a hint.
  private func loadNewLaneStartDetailIfNeeded() {
    let scope = startScope(machineKey: nil)
    guard newLaneStartScope != scope, syncService.canAskForLiveRequests() else { return }
    newLaneStartDetail = nil
    newLaneStartScope = scope
    let projectId = syncService.activeProjectId
    Task { @MainActor in
      let snapshot = try? await syncService.loadNewLaneDefaults(
        targetProjectId: projectId,
        targetProjectRootPath: scope.root,
        disconnectOnTimeout: false
      )
      // A newer read owns the line now.
      guard newLaneStartScope == scope else { return }
      if let snapshot, startScope(machineKey: nil) == scope {
        newLaneStartDetail = workNewLaneStartDetail(snapshot)
      } else {
        // No answer, or one for a project or computer just left: ask again
        // on the next open.
        newLaneStartScope = nil
      }
    }
  }

  /// Gap above the usage carousel when it is the only header content. Under
  /// the headline, `headerGap` gives the space.
  private var usageCarouselTopPadding: CGFloat {
    headerTier == .compact ? 2 : 0
  }

  /// The least height the logo, the headline and the gaps around them take.
  private var brandingMinHeight: CGFloat {
    guard headerTier.showsBranding else { return 0 }
    return brandGlyphHeight + headlineHeight + 2 * Self.logoGap + Self.usageCardGap
  }

  /// The page never scrolls: the usage panel gets exactly the height left
  /// between the header and the floating pills (content taller than that
  /// scrolls inside the panel), so the panel can no longer run under the
  /// pills. Nil until the page has been measured.
  private var usagePanelMaxHeight: CGFloat? {
    guard scrollAreaHeight > 0, bottomControlsHeight > 0 else { return nil }
    let pagePadding: CGFloat = (headerTier.showsBranding ? 0 : 8) + (headerTier == .compact ? 8 : 16)
    let remaining = scrollAreaHeight - bottomControlsHeight - brandingMinHeight
      - usageCarouselTopPadding - pagePadding - 1
    return max(120, remaining)
  }

  /// Steps the header tier from the height left above the floating controls,
  /// with a small deadband so freeing height by hiding content cannot
  /// immediately re-show it and start an oscillation.
  private func applyHeaderHeight() {
    let available = scrollAreaHeight - bottomControlsHeight
    guard scrollAreaHeight > 0, available > 0 else { return }
    let next = WorkNewChatHeaderTier.resolve(available: available, current: headerTier)
    if next != headerTier { headerTier = next }
  }

  /// Shell and Import session, as quiet neutral pills (desktop's launch-shelf
  /// ghost buttons). Only offered for a concrete lane — both act on an
  /// existing worktree.
  @ViewBuilder
  private var sessionActionChips: some View {
    if !isCloudSelected, let lane = selectedConcreteLane {
      let chipsDisabled = isSending || shellLaunchBusy
      let shellQueued = queuedShellLaneIds.contains(lane.id)
      let shellDisabled = chipsDisabled || shellQueued
      HStack(spacing: 8) {
        // Another machine's shells do not start from the phone; its sessions
        // can still be imported.
        if selectedMachineKey == nil {
          Button {
            Task { await launchShell(in: lane) }
          } label: {
            shellSessionAffordance(isBusy: shellLaunchBusy, isQueued: shellQueued, disabled: shellDisabled)
          }
          .buttonStyle(.plain)
          .disabled(shellDisabled)
        }

        Button { importPresented = true } label: {
          importSessionAffordance(disabled: chipsDisabled)
        }
        .buttonStyle(.plain)
        .disabled(chipsDisabled)
      }
    }
  }

  private func quietChip(
    systemImage: String?,
    title: String,
    disabled: Bool,
    showsProgress: Bool = false
  ) -> some View {
    HStack(spacing: 6) {
      if showsProgress {
        ProgressView()
          .controlSize(.mini)
      } else if let systemImage {
        Image(systemName: systemImage)
          .font(.system(size: 12, weight: .medium))
      }
      Text(title)
        .font(.system(size: 13, weight: .medium))
    }
    .foregroundStyle(ADEColor.textSecondary)
    .padding(.horizontal, 12)
    .frame(minHeight: 32)
    .background(ADEKit.track, in: Capsule(style: .continuous))
    .contentShape(Capsule(style: .continuous))
    .opacity(disabled && !showsProgress ? 0.5 : 1)
    .frame(minHeight: 44)
  }

  private func shellSessionAffordance(isBusy: Bool, isQueued: Bool, disabled: Bool) -> some View {
    quietChip(
      systemImage: isQueued ? "clock.badge.checkmark" : "terminal",
      title: isBusy ? "Starting shell" : (isQueued ? "Shell queued" : "Shell"),
      disabled: disabled,
      showsProgress: isBusy
    )
    .accessibilityLabel(isBusy ? "Starting shell" : (isQueued ? "Shell queued" : "Open shell"))
  }

  private func importSessionAffordance(disabled: Bool) -> some View {
    quietChip(systemImage: "square.and.arrow.down", title: "Import session", disabled: disabled)
  }

  @ViewBuilder
  private var composerBar: some View {
    WorkNewChatComposerBar(
      firstMessage: firstMessage,
      pendingSubmission: pendingSubmission,
      draftKey: cloudCliDraft?.draftKey ?? WorkComposerDraftStore.workNewChatKey,
      mentionDestination: WorkMentionDestination(
        place: payerPlace, host: selectedMachineHost, cloudCatalog: isCloudSelected ? cloudLaunches.catalog : nil
      ),
      mentionPayers: payers,
      draftScopeProjectId: activeProjectId,
      draftScopeProjectRootPath: activeProjectRootPath,
      sessionMode: sessionMode,
      provider: $provider,
      modelId: modelId,
      modelName: selectedPreset?.name ?? prettyNewChatModelName(modelId),
      modelBrandKey: modelBrandKey,
      preset: selectedPreset,
      busy: isSending,
      // Send stays off while ADE Cloud can't take this start (the web's rule).
      cloudClaudePaused: cloudCliBlocked,
      canStart: !cloudCliBlocked && payerProblem == nil && !isSending && !shellLaunchBusy && startPlaceIsReady && (isAutoCreateLane || !selectedLaneId.isEmpty) && !modelId.isEmpty && cloudPick.sendRefusal == nil,
      attachmentsAvailable: attachmentsAvailable,
      canUploadAttachments: canUploadAttachments,
      runtimeMode: $runtimeMode,
      reasoningEffort: $reasoningEffort,
      codexFastMode: $codexFastMode,
      fastModeAllowed: isCloudSelected ? cloudModelRunsFast : fastModeAllowed,
      composerFocused: $composerFocused,
      cloudSuggestions: cloudSuggestions,
      onOpenModelPicker: cloudCliDraft == nil ? {
        modelPickerInitialMode = .use
        pendingTagReplaceRange = nil
        modelPickerPresented = true
      } : nil,
      onBrowseModelsForTagging: { range in
        pendingTagReplaceRange = range
        modelPickerInitialMode = .tag
        modelPickerPresented = true
      },
      launchMenu: cloudCliDraft == nil ? AnyView(launchOptionsMenu) : nil,
      resumeSend: resumeSend,
      onResumeBlocked: noteCopiedWithoutSend,
      sendAfterAdsOn: sendAfterAdsOn,
      onSend: send(text:attachments:),
      onTakeFailed: takeFailedSubmission(before:)
    )
  }

  private var submissionOwner: UUID { pageId ?? fallbackPageId }

  /// Sends the message. The shared store holds it, on disk too, until the
  /// start is accepted; a failure gives it to the composer on screen then.
  /// False: nothing was sent, and the composer keeps the message.
  @MainActor
  private func send(text: String, attachments: [WorkChatInputAttachment]) -> Bool {
    errorMessage = nil
    if cloudCliDraft != nil, let problem = payerProblem {
      errorMessage = problem.message
      return false
    }
    if let copyFirst {
      copySheet = copyFirst
      return false
    }
    let id = pendingSubmission.begin(
      owner: submissionOwner, text: text, attachments: attachments, issues: launchIssues
    )
    Task {
      guard let submission = pendingSubmission.submission(id) else { return }
      if await submit(submission) {
        // The choice was for this chat only.
        if let base = payers.clear() { showPayerModel(provider: base.provider, modelId: base.modelId) }
        pendingSubmission.accept(id)
      } else {
        pendingSubmission.fail(id, message: errorMessage)
      }
    }
    return true
  }

  /// The message that did not start, for this composer, with the reason.
  @MainActor
  private func takeFailedSubmission(
    before typed: WorkComposerDraftStore.ComposerContent
  ) -> WorkComposerDraftStore.ComposerContent? {
    guard let (failed, content) = pendingSubmission.takeFailed(before: typed) else { return nil }
    // Issues are this page's own picks. A page opened later starts without them.
    if failed.owner == submissionOwner {
      launchIssues = failed.issues + launchIssues.filter { issue in !failed.issues.contains { $0.id == issue.id } }
    }
    let reasons = [failed.failure?.message, workChatInputLimitMessage(content.attachments)].compactMap { $0 }
    if !reasons.isEmpty { errorMessage = reasons.joined(separator: " ") }
    return content
  }

  private func prettyNewChatModelName(_ model: String) -> String {
    let trimmed = workConnectionModelName(model.trimmingCharacters(in: .whitespacesAndNewlines))
    guard !trimmed.isEmpty else { return "Model" }
    // The live host catalog names the model the same way the desktop picker
    // does ("DeepSeek V4.1 Flash"). Only when it has never been seen does the
    // label fall back to a prettified id — never the raw route.
    if let entry = WorkModelMentionDirectory.shared.entry(for: trimmed) {
      let title = entry.title.trimmingCharacters(in: .whitespacesAndNewlines)
      if !title.isEmpty { return title }
    }
    if let option = selectedModelOption, workModelIdsEquivalent(option.id, trimmed) {
      let name = option.displayName.trimmingCharacters(in: .whitespacesAndNewlines)
      if !name.isEmpty { return name }
    }
    if let known = workKnownModelDisplayName(trimmed) {
      return known
    }
    if let pretty = workPrettyModelNameFromId(trimmed) {
      return pretty
    }
    return trimmed
  }

  /// The mark the composer's model pill wears. A gateway model (OpenCode Go's
  /// DeepSeek) is branded by its maker, not by the runtime that routes it; the
  /// catalog directory carries that resolution once the picker has loaded.
  private var modelBrandKey: String {
    if let entry = WorkModelMentionDirectory.shared.entry(for: modelId) {
      return entry.brandKey
    }
    return provider
  }

  @MainActor
  private func launchShell(in lane: LaneSummary) async {
    guard !isSending && !shellLaunchBusy else { return }
    shellLaunchBusy = true
    errorMessage = nil
    defer { shellLaunchBusy = false }

    do {
      let scope = workShellProjectScope(
        for: lane,
        projects: syncService.projects
      )
      let result = try await syncService.startShellSession(
        laneId: lane.id,
        targetProjectId: scope.projectId,
        targetProjectRootPath: scope.projectRootPath
      )
      if let session = result.session {
        await onCliStarted(session)
      } else {
        await onCliStarted(TerminalSessionSummary(
          id: result.sessionId,
          laneId: lane.id,
          laneName: lane.name,
          ptyId: result.ptyId,
          tracked: true,
          pinned: false,
          manuallyNamed: nil,
          goal: nil,
          toolType: "shell",
          title: "Shell",
          status: "running",
          startedAt: workDateFormatter.string(from: Date()),
          endedAt: nil,
          exitCode: nil,
          transcriptPath: "",
          headShaStart: nil,
          headShaEnd: nil,
          lastOutputPreview: nil,
          summary: nil,
          runtimeState: "running",
          resumeCommand: nil,
          resumeMetadata: nil,
          chatIdleSinceAt: nil
        ))
      }
    } catch is QueuedRemoteCommandError {
      ADEHaptics.medium()
      queuedShellLaneIds.insert(lane.id)
      errorMessage = nil
    } catch {
      ADEHaptics.error()
      errorMessage = error.localizedDescription
    }
  }
}

private struct WorkNewChatComposerBar: View {
  /// The first message (the start screen keeps it for the model picker's actions).
  @ObservedObject var firstMessage: WorkNewChatFirstMessage
  @ObservedObject var pendingSubmission: WorkPendingSubmissionStore
  let draftKey: String
  let mentionDestination: WorkMentionDestination
  let mentionPayers: WorkPayerModel
  /// The project the drafts this composer opens belong to, so a draft listed
  /// or scheduled here targets the project the user is looking at.
  let draftScopeProjectId: String?
  let draftScopeProjectRootPath: String?
  let sessionMode: WorkNewSessionMode
  @Binding var provider: String
  let modelId: String
  let modelName: String
  /// The model pill's mark, resolved upstream of the gateway route.
  let modelBrandKey: String
  /// A selected Custom harness, whose own mark and accent replace the provider
  /// mark while the composer runs on it.
  let preset: SyncMachineInventoryPreset?
  let busy: Bool
  let cloudClaudePaused: Bool
  let canStart: Bool
  let attachmentsAvailable: Bool
  let canUploadAttachments: Bool
  @Binding var runtimeMode: String
  @Binding var reasoningEffort: String
  @Binding var codexFastMode: Bool
  /// The account's Fast permission; false draws the muted bolt and disables the
  /// picker's switch without offering a dead toggle.
  let fastModeAllowed: Bool
  /// Owned by the screen so a pill's sheet can park and restore keyboard focus.
  @Binding var composerFocused: Bool
  @ObservedObject var cloudSuggestions: WorkComposerSuggestionController
  let onOpenModelPicker: (() -> Void)?
  let onBrowseModelsForTagging: ((NSRange?) -> Void)?
  /// Launch options the ⋯ menu draws (account, issue context), owned by the
  /// screen so the picks survive the composer's own state.
  var launchMenu: AnyView? = nil
  /// Goes up when a message that waited for a copy of its project can go.
  var resumeSend = 0
  /// The message can't go after all: it stays here.
  var onResumeBlocked: () -> Void = {}
  /// Goes up when ads were turned on for the message that waits here.
  var sendAfterAdsOn = 0
  /// False when nothing was sent: the message stays here.
  let onSend: @MainActor (String, [WorkChatInputAttachment]) -> Bool
  /// Takes back a message whose start failed, joined with what is typed here.
  let onTakeFailed: @MainActor (WorkComposerDraftStore.ComposerContent) -> WorkComposerDraftStore.ComposerContent?

  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }
  private var draft: String {
    get { firstMessage.text }
    nonmutating set { firstMessage.text = newValue }
  }
  @State private var attachments: [WorkChatInputAttachment] = []
  /// Set by a tap on an image or file pill; the tray opens that preview.
  @State private var attachmentPreviewRequest: UUID?
  @State private var presentedPicker: WorkComposerPicker?
  private let dictationTargetId = "work-new-chat-screen"

  private var canSend: Bool {
    workChatInputCanSend(
      text: draft,
      attachments: attachments,
      baseEnabled: canStart,
      canUploadAttachments: canUploadAttachments
    )
  }

  private var runtimeOptions: [WorkRuntimeModeOption] {
    workRuntimeModeOptions(provider: provider, surface: sessionMode.runtimeModeSurface)
  }

  /// The pick as this start shows and sends it (Devin's Normal is Ask in a chat).
  private var shownRuntimeMode: String {
    workRuntimeModeShown(provider: provider, mode: runtimeMode, surface: sessionMode.runtimeModeSurface)
  }

  private var placeholder: String {
    "Type to vibecode…"
  }

  @MainActor
  private func dispatch() {
    guard canSend else { return }
    composerFocused = false
    guard onSend(draft, attachments) else { return }
    draft = ""
    attachments.removeAll()
  }

  /// Puts a message that did not start back in this composer.
  @MainActor
  private func takeFailedSubmission() {
    guard let restored = onTakeFailed(.init(text: draft, attachments: attachments)) else { return }
    draft = restored.text
    attachments = restored.attachments
  }

  var body: some View {
    let showsStrip = cloudSuggestions.isVisible || cloudSuggestions.editingSegment != nil
    VStack(spacing: showsStrip ? 6 : 0) {
      WorkComposerSuggestionStrip(controller: cloudSuggestions)
        .frame(maxHeight: showsStrip ? 204 : 0)
        .padding(.horizontal, showsStrip ? 10 : 0)
      messageField
    }
    .onAppear {
      cloudSuggestions.onBrowseModels = onBrowseModelsForTagging
    }
    .onChange(of: mentionDestination, initial: true) { _, next in
      cloudSuggestions.bindModels(to: next, using: syncService, payers: mentionPayers, offersCloudTargets: true)
      cloudSuggestions.onBrowseModels = onBrowseModelsForTagging
    }
  }

  private var messageField: some View {
    ADEPlainGlassComposer(
      text: $firstMessage.text,
      isFocused: $composerFocused,
      attachments: $attachments,
      placeholder: placeholder,
      acceptsPastedImages: attachmentsAvailable,
      reservedAttachmentCount: pendingSubmission.reservedAttachmentCount,
      sendEnabled: canSend && !busy,
      sending: busy,
      disabledSendAccessibilityLabel: cloudClaudePaused
        ? "Choose a sign-in or model for this Cloud chat before sending."
        : "Enter a message to send",
      cloudSuggestions: cloudSuggestions,
      dictationTargetId: dictationTargetId,
      onSend: { dispatch() },
      menu: { startDictation in
        WorkComposerOverflowButton(
          presentedPicker: $presentedPicker,
          draft: $firstMessage.text,
          attachments: $attachments,
          canCompose: !busy,
          attachmentsAvailable: attachmentsAvailable,
          onDictate: startDictation,
          draftsAvailable: syncService.canInvokeRemoteAction("chat.listDrafts", targetProjectId: draftScopeProjectId),
          scheduleAvailable: syncService.canInvokeRemoteAction("chat.createDraft", targetProjectId: draftScopeProjectId),
          scope: WorkDraftScope(
            projectId: draftScopeProjectId,
            projectRootPath: draftScopeProjectRootPath
          ),
          provider: provider,
          modelId: modelId,
          runtimeMode: runtimeMode,
          extraMenuContent: launchMenu
        )
      },
      controls: {
        // No scroll: a long model name ends in "…" beside Send, never cut.
        WorkComposerControlsRow(
          provider: provider,
          modelDisplayName: modelName,
          modelBrandKey: modelBrandKey,
          preset: preset,
          reasoningEffort: reasoningEffort,
          currentMode: shownRuntimeMode,
          modeOptions: runtimeOptions,
          modeLabel: workRuntimeModeLabel(provider: provider, mode: runtimeMode, surface: sessionMode.runtimeModeSurface),
          fastModeEnabled: codexFastMode,
          fastModeAllowed: fastModeAllowed,
          onOpenModelPicker: onOpenModelPicker,
          onSelectMode: { runtimeMode = $0 }
        )
        .layoutPriority(-1)
      }
    )
    .padding(.horizontal, 10)
    .workChatAttachmentPicker(
      isPresented: $presentedPicker.isPresenting(.photos),
      attachments: $attachments,
      onDismiss: { composerFocused = true }
    )
    .workPersistedDraft($firstMessage.text, key: draftKey)
    .workPersistedDraftAttachments($attachments, key: draftKey)
    // A start that failed, here or in the copy of the page before this one.
    .onChange(of: pendingSubmission.failedSubmissionId, initial: true) { _, failed in
      if failed != nil { takeFailedSubmission() }
    }
    .onChange(of: resumeSend) { _, _ in
      if canSend, !busy { dispatch() } else { onResumeBlocked() }
    }
    .onChange(of: sendAfterAdsOn) { _, _ in dispatch() }
    .workChatFileAttachmentPickers(
      presentedPicker: $presentedPicker,
      attachments: $attachments,
      onDismiss: {}
    )
  }

  /// Primary foreground launch button — the compact arrow-in-circle send glyph
  /// shared with the in-session composer (desktop parity), navigating into the
  /// new live chat.
  private var foregroundSendButton: some View {
    ADEComposerSendButton(
      enabled: canSend && !busy,
      sending: busy,
      accessibilityLabelText: "Send",
      disabledAccessibilityLabel: "Enter a message to send"
    ) {
      dispatch()
    }
  }

}

/// The sheets of the page's two pills, and the import page its menu opens.
private struct WorkNewChatStartSheets: ViewModifier {
  @Binding var placePresented: Bool
  @Binding var runOnPresented: Bool
  @Binding var importPresented: Bool
  let projectId: String?
  let iconKey: String
  let computer: CloudComputerChoice?
  let onClosed: () -> Void
  let onProjectChanged: () -> Void
  let onIconChanged: () -> Void
  let onPlaceOpened: () -> Void
  let missingLanesKey: String?
  let onMissingLanes: @MainActor () async -> Void
  let runOnRows: () -> [WorkRunOnRow]
  let onPickRunOn: (WorkRunOnRow) -> Void
  let offloadTargets: [WorkOffloadTarget]
  let onOffload: (WorkOffloadTarget) -> Void
  let place: () -> AnyView
  let importPage: () -> AnyView
  @Binding var copySheet: WorkCopyFirstPick?
  let onCopied: (WorkCopyFirstPick, MobileProjectSummary, String) -> Void

  func body(content: Content) -> some View {
    content
      .workCopyFirstSheet($copySheet, onCopied: onCopied)
      .sheet(isPresented: $placePresented, onDismiss: onClosed) { place() }
      .workRunOnSheet(
        isPresented: $runOnPresented, computer: computer, onDismiss: onClosed,
        rows: runOnRows, onPick: onPickRunOn, offloadTargets: offloadTargets, onOffload: onOffload
      )
      .navigationDestination(isPresented: $importPresented) { importPage() }
      .onChange(of: placePresented) { _, isOpen in
        if isOpen { onPlaceOpened() }
      }
      .onChange(of: projectId) { _, _ in onProjectChanged() }
      .onChange(of: iconKey, initial: true) { _, _ in onIconChanged() }
      .task(id: missingLanesKey) {
        guard missingLanesKey != nil else { return }
        // A project change writes its rows in bursts: read once per burst.
        try? await Task.sleep(for: .milliseconds(300))
        guard !Task.isCancelled else { return }
        await onMissingLanes()
      }
  }
}

/// Back as a top-leading item that stays in the top row (never moves into a
/// vertical edge bar). Only where the system back button would land there.
private struct WorkNewChatTopBackButton: ViewModifier {
  let shown: Bool
  let action: () -> Void

  func body(content: Content) -> some View {
    if !shown {
      content
    } else {
      #if compiler(>=6.4) && !ADE_IOS_SDK_27_0
      if #available(iOS 27.1, *) {
        content.toolbar {
          ToolbarItem(placement: .topBarLeading) { button }
            .axisBehavior(.horizontalOnly)
        }
      } else {
        content.toolbar {
          ToolbarItem(placement: .topBarLeading) { button }
        }
      }
      #else
      content.toolbar {
        ToolbarItem(placement: .topBarLeading) { button }
      }
      #endif
    }
  }

  private var button: some View {
    Button("Back", systemImage: "chevron.left", action: action)
      .accessibilityIdentifier("Work.NewChat.Back")
  }
}

/// Chat, CLI or Lead, centered in the page's top row. On a display with a vertical
/// edge bar it stays there too, beside Back: the bar down the edge has no room
/// for words.
private struct WorkNewChatTopSwitcher: ViewModifier {
  let selection: WorkStartChoice
  let leadAvailable: Bool
  let busy: Bool
  let disabled: Bool
  let onSelect: (WorkStartChoice) -> Void

  func body(content: Content) -> some View {
    #if compiler(>=6.4) && !ADE_IOS_SDK_27_0
    if #available(iOS 27.1, *) {
      content.toolbar {
        ToolbarItem(placement: .principal) { switcher }
          .axisBehavior(.horizontalOnly)
      }
    } else {
      content.toolbar {
        ToolbarItem(placement: .principal) { switcher }
      }
    }
    #else
    content.toolbar {
      ToolbarItem(placement: .principal) { switcher }
    }
    #endif
  }

  // The busy spinner is in the same item: a trailing item of its own left an
  // empty glass circle over the composer when it went away.
  private var switcher: some View {
    WorkSessionTypeSwitcher(selection: selection, leadAvailable: leadAvailable, onSelect: onSelect)
      .disabled(disabled)
      .overlay(alignment: .trailing) {
        if busy {
          ProgressView()
            .controlSize(.small)
            .offset(x: 28)
        }
      }
  }
}

/// The plane behind a note over the page's picture, so its small text stays
/// easy to read on the bright part of the sky.
private struct WorkNewChatNotePlane: ViewModifier {
  func body(content: Content) -> some View {
    let shape = RoundedRectangle(cornerRadius: 12, style: .continuous)
    content
      .padding(.horizontal, 12)
      .padding(.vertical, 6)
      .background(ADEKit.surface, in: shape)
      .overlay(shape.strokeBorder(ADEKit.edge, lineWidth: 0.75))
  }
}

/// The project, its folder and the computer a read was made for. The answer
/// counts only while all three are the same.
struct WorkNewChatStartScope: Equatable {
  let projectId: String?
  let root: String?
  let machineKey: String?
}

/// A project New Chat opens on another computer.
struct WorkNewChatOpenTarget: Equatable {
  let copy: HubComposerCopy
  let entry: HubComposerProjectEntry
  let machineKey: String
  let machineSymbol: String
}

enum WorkNewChatOpenResult {
  /// The computer is the open one now, with the project.
  case reached
  /// It did not answer. The project's tabs stay open.
  case unreached
  /// The phone shows the Hub or another project now.
  case elsewhere
}

/// One copy of the page, from its first layout until SwiftUI drops it. A fold
/// drops one copy and builds another; a closed page has none.
final class WorkNewChatPageLifetime: ObservableObject {
  private var pageId: UUID?

  @MainActor
  func hold(_ pageId: UUID?) {
    guard self.pageId == nil, let pageId else { return }
    self.pageId = pageId
    WorkNewChatPoseCarry.shared.hold(pageId)
  }

  deinit {
    guard let pageId else { return }
    Task { @MainActor in WorkNewChatPoseCarry.shared.release(pageId) }
  }
}

/// A separate, empty CLI on an existing Cloud checkout. A new Cloud
/// computer (or a new lane on one) is never a substitute for this target.
struct WorkCloudCliDraft: Hashable {
  let provider: String
  let modelId: String
  let instanceId: String?
  let machineKey: String
  let laneId: String
  let checkoutId: String
  let workspace: Bool
  let accountProjectId: String
  let userId: String
  let sessionId: String

  var routingKey: String? { workspace ? nil : machineKey }

  @MainActor
  init?(provider: String, modelId: String, instanceId: String?, sessionId: String,
        machineKey: String, laneId: String, sync: SyncService) {
    guard provider == "claude" || provider == "codex",
          nonEmptyTrimmed(modelId) == modelId, nonEmptyTrimmed(instanceId) == instanceId,
          nonEmptyTrimmed(sessionId) == sessionId, nonEmptyTrimmed(machineKey) == machineKey,
          workResolveCliProvider(for: modelId, provider: provider) == provider,
          workModelAllowedForAvailabilityMode(modelId: modelId, provider: provider, mode: .cli),
          sync.isCloudFleetKey(machineKey), machineKey != ADECloudMachine.id,
          let user = AccountService.shared.identity?.userId,
          let project = sync.activeAccountProjectForCloud,
          let lane = Self.lane(laneId, on: machineKey) else { return nil }

    let workspace = machineKey == sync.workspaceMachineKey
    if workspace {
      guard let id = sync.activeProjectId, lane.checkoutProjectId == nil || lane.checkoutProjectId == id else { return nil }
      checkoutId = id
      self.laneId = lane.laneId
    } else {
      let routed = workRemoteLaneId(machineKey: machineKey, laneId: lane.laneId, checkoutProjectId: lane.checkoutProjectId)
      guard let repo = sync.remoteLaneRepo(laneId: routed), repo.machineKey == machineKey,
            lane.checkoutProjectId == nil || lane.checkoutProjectId == repo.projectId,
            repo.lanes.contains(where: { $0.id == lane.laneId }) else { return nil }
      checkoutId = repo.projectId
      self.laneId = routed
    }
    self.workspace = workspace
    self.machineKey = machineKey
    self.provider = provider
    self.modelId = modelId
    self.instanceId = instanceId
    self.userId = user
    self.sessionId = sessionId
    accountProjectId = project.id
  }

  static func lane(_ id: String, on machineKey: String) -> WorkRemoteLaneRef? {
    let lane = workParseRemoteLaneId(id) ?? WorkRemoteLaneRef(machineKey: machineKey, laneId: id)
    guard lane.machineKey == machineKey, nonEmptyTrimmed(lane.laneId) == lane.laneId,
          !isWorkRemoteLaneId(lane.laneId), lane.laneId != "saved-chats",
          lane.laneId != workAutoCreateLaneSentinelId else { return nil }
    return lane
  }

  @MainActor
  func currentLane(sync: SyncService, lanes: [LaneSummary]) -> LaneSummary? {
    guard AccountService.shared.identity?.userId == userId,
          sync.activeAccountProjectForCloud?.id == accountProjectId, sync.isCloudFleetKey(machineKey),
          sync.cloudServerInstance(fleetKey: machineKey)?.isGone == false,
          workspace == (sync.workspaceMachineKey == machineKey) else { return nil }
    if workspace {
      guard sync.activeProjectId == checkoutId else { return nil }
      return lanes.first { $0.id == laneId }
    }
    guard let repo = sync.remoteLaneRepo(laneId: laneId), repo.machineKey == machineKey, repo.projectId == checkoutId,
          let raw = workParseRemoteLaneId(laneId)?.laneId, let lane = repo.lanes.first(where: { $0.id == raw }) else { return nil }
    var result = lane.asLaneSummary()
    result.id = laneId
    return result
  }

  // The ordinary New Chat draft and its in-flight send belong to a different composer.
  var draftKey: String {
    let parts = [userId, accountProjectId, machineKey, checkoutId, laneId, sessionId, provider, modelId, instanceId ?? ""]
    return "work-cloud-cli-" + parts.map { "\($0.utf8.count)-\($0)" }.joined()
  }

  /// A fold can build a second copy during the first one's Send.
  @MainActor private static let pending = NSMapTable<NSString, WorkPendingSubmissionStore>.strongToWeakObjects()

  @MainActor
  func submissionStore() -> WorkPendingSubmissionStore {
    let key = draftKey as NSString
    if let existing = Self.pending.object(forKey: key) { return existing }
    let store = WorkPendingSubmissionStore(heldKey: draftKey + "-sending", draftKey: draftKey)
    Self.pending.setObject(store, forKey: key)
    return store
  }
}

extension EnvironmentValues {
  @Entry var workOpenCloudCliDraft: ((WorkCloudCliDraft) -> Void)? = nil
}

struct WorkNewChatRoute: Hashable {
  /// One opened page, the same through every fold and unfold.
  let id = UUID()
  let preferredLaneId: String?
  var cloudCliDraft: WorkCloudCliDraft? = nil
}

/// The open new-chat page's picks. Each pose lays out its own copy of the page
/// (a fold builds more than one), and a copy starts from these when they are
/// its page's. A page opened anew starts fresh, and a closed one leaves nothing.
@MainActor
final class WorkNewChatPoseCarry {
  static let shared = WorkNewChatPoseCarry()

  struct Picks: Equatable {
    var machineKey: String?
    var laneId: String
    var picksLead: Bool
    var cloudMac: Bool
    var cloudSizeId: String
    var cloudSizePicked: Bool
    var placePresented: Bool
    var runOnPresented: Bool
    var text: String
    var issues: [WorkLaunchIssue]
    var modelPickedByPerson: Bool
    var adsOffModelId: String?
    var hostLaunchDefaultsChecked: Bool
    var fastModeAllowed: Bool
    var opening: WorkNewChatOpenTarget?
    var unreached: WorkNewChatOpenTarget?
    var payer: WorkDraftPayer?
    var selection: WorkComposerPreferences.Selection
    var mode: WorkNewSessionMode
    var leftDefaultPayer: Bool
    var copyFirst: WorkCopyFirstPick?
    var copySheet: WorkCopyFirstPick?
  }

  /// A send that waits until the project's new copy is open on its computer.
  struct CopiedSend {
    let target: WorkNewChatOpenTarget
    let accountUserId: String?
  }

  var pageId: UUID?
  var picks: Picks?
  /// The newest copy of the page: only it acts on a copy that ended.
  var layoutId: UUID?
  var copiedSend: CopiedSend?
  /// The newest open of a project on another computer, for the copy of the
  /// page that began it and for one built meanwhile.
  private(set) var openTask: (target: WorkNewChatOpenTarget, task: Task<WorkNewChatOpenResult, Never>)?
  /// How many copies of each page SwiftUI holds (`WorkNewChatPageLifetime`).
  private var copies: [UUID: Int] = [:]
  /// The page whose own picker last changed the open project. The Work list
  /// keeps that page through the change (`WorkRootListScreen.workListScope`).
  var projectChangePageId: UUID?

  /// Opens the project, then says whether its computer answered.
  func open(_ target: WorkNewChatOpenTarget, using sync: SyncService) -> Task<WorkNewChatOpenResult, Never> {
    let task = Task { @MainActor () -> WorkNewChatOpenResult in
      // A failure of an earlier try is not this one's answer.
      if sync.projectOpenFailure?.machineKey == target.machineKey { sync.projectOpenFailure = nil }
      await sync.openProject(
        target.copy.project, onMachine: target.machineKey, accountProjectId: target.entry.accountProjectId
      )
      let failed = sync.projectOpenFailure?.machineKey == target.machineKey
      if !failed, sync.workspaceMachineKey == target.machineKey { return .reached }
      // The Hub shows the failure itself when it is up.
      if sync.projectHubPresented { return .elsewhere }
      if failed {
        sync.projectOpenFailure = nil
        return .unreached
      }
      let showsTarget = sync.activeProjectId == nil && target.entry.accountProjectId != nil
        && sync.activeAccountProjectForCloud?.id == target.entry.accountProjectId
      return showsTarget ? .unreached : .elsewhere
    }
    openTask = (target, task)
    return task
  }

  func hold(_ pageId: UUID) {
    copies[pageId, default: 0] += 1
  }

  /// A copy of the page is gone. A fold can drop the old copy before it builds
  /// the new one, so the picks go only when no copy comes back.
  func release(_ pageId: UUID) {
    let left = (copies[pageId] ?? 1) - 1
    guard left <= 0 else {
      copies[pageId] = left
      return
    }
    copies[pageId] = nil
    Task { @MainActor in
      try? await Task.sleep(for: .seconds(3))
      if copies[pageId] == nil { forget(pageId) }
    }
  }

  private func forget(_ closed: UUID) {
    if pageId == closed {
      pageId = nil
      picks = nil
      openTask = nil
      layoutId = nil
      copiedSend = nil
    }
    if projectChangePageId == closed { projectChangePageId = nil }
  }

  /// The account left this phone: the message, the issues and the projects
  /// here are its own.
  func clearAll() {
    pageId = nil
    picks = nil
    openTask = nil
    copiedSend = nil
    projectChangePageId = nil
  }
}

/// A machine's Primary lane, else its first lane.
func workNewChatPrimaryLane(_ lanes: [LaneSummary]) -> LaneSummary? {
  lanes.first { $0.laneType == "primary" }
    ?? lanes.first { $0.name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "primary" }
    ?? lanes.first
}
