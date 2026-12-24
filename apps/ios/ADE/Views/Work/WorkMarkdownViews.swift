import SwiftUI
import UIKit
import AVKit
import Synchronization

/// The one definition of chat text sizes. Every size is a Dynamic Type text
/// style, so accessibility sizes keep scaling; the chat simply sits one step
/// below the system `.body` (17 pt → `.callout` 16 pt at the default size) to
/// fit more of an answer on a phone line.
enum WorkChatTypography {
  /// Assistant markdown prose, list items, and user message bubbles.
  static let body: Font = .callout
  /// Inline code runs: monospaced, one style below `body` so the wider mono
  /// glyphs read at the same weight without raising the line height.
  static let inlineCode: Font = .system(.subheadline, design: .monospaced)
  static let inlineCodeBackground: Color = ADEColor.textPrimary.opacity(0.07)
  /// Markdown table cells (dense by design).
  static let tableCell: Font = .footnote
  static let tableHeader: Font = .footnote.weight(.semibold)
  /// Chips an agent's text names: one fixed size and weight, never bold,
  /// italic or heading-sized from the text around them (desktop: medium,
  /// not-italic, 11/14 of the chat size).
  static let chip: Font = .footnote.weight(.medium)

  /// Section headings step clearly above the body (`callout`), semibold like
  /// the desktop's. Level 3 used to be `callout` bold — body size — so a
  /// `###` section read as a bold sentence.
  static func heading(level: Int) -> Font {
    switch level {
    case 1: return .title2.weight(.semibold)
    case 2: return .title3.weight(.semibold)
    case 3: return .headline
    default: return .callout.weight(.semibold)
    }
  }

  /// Extra space above a heading that follows other content, on top of the
  /// block spacing, so a section never sits flush against the paragraph above.
  static func headingTopSpacing(level: Int) -> CGFloat {
    switch level {
    case 1: return 12
    case 2: return 10
    case 3: return 8
    default: return 6
    }
  }
}

/// Overrides the text colour of rendered markdown, for a surface that is not
/// the transcript canvas — a user bubble's accent gradient wants white text.
private struct WorkMarkdownForegroundKey: EnvironmentKey {
  static let defaultValue: Color? = nil
}

extension EnvironmentValues {
  var workMarkdownForeground: Color? {
    get { self[WorkMarkdownForegroundKey.self] }
    set { self[WorkMarkdownForegroundKey.self] = newValue }
  }
}

/// Owner of one chat surface's team board sheet so transcript text runs do not
/// each mount a `.sheet` modifier.
@MainActor
final class WorkTeamBoardPresenter: ObservableObject {
  @Published var isPresented = false

  func present(sessionId: String) {
    guard workTeamBoardServed(sessionId: sessionId) else { return }
    isPresented = true
  }
}

private struct WorkTeamBoardKey: EnvironmentKey {
  static let defaultValue: WorkTeamBoardPresenter? = nil
}

extension EnvironmentValues {
  var workTeamBoard: WorkTeamBoardPresenter? {
    get { self[WorkTeamBoardKey.self] }
    set { self[WorkTeamBoardKey.self] = newValue }
  }
}

struct WorkInlineMarkdownText: View {
  let text: String
  /// Set on the one block that is still growing, so its throwaway revisions
  /// stay out of the shared inline-markdown cache.
  var isStreamingTail = false

  /// Timestamps the reader tapped to see as the agent wrote them.
  @State private var revealedTimes: Set<String> = []
  /// Narrowly bumped only when matchable entity identities change
  /// (`structurePublisher`), or when a lane/chat this paragraph actually
  /// references updates its live facts (`factsPublisher`). Avoids holding
  /// `@ObservedObject WorkThreadEntityDirectory.shared` on every leaf paragraph.
  @State private var entityVersion = 0
  @Environment(\.workMarkdownForeground) private var foregroundOverride
  @Environment(\.workSkillInstructions) private var skillInstructions
  @Environment(\.workTeamBoardSessionId) private var teamBoardSessionId
  @Environment(\.workTeamBoard) private var teamBoard

  var body: some View {
    let _ = entityVersion
    let directory = WorkThreadEntityDirectory.shared
    let rendered = workThreadEntityRenderResult(
      text,
      intermediate: isStreamingTail,
      lookup: directory.lookup,
      lookupRevision: directory.structureRevision,
      revealedTimes: revealedTimes,
      tintChips: foregroundOverride == nil
    )
    Text(rendered.attributed)
      .foregroundStyle(foregroundOverride ?? ADEColor.textPrimary)
      .tint(foregroundOverride ?? ADEColor.accentText)
      .frame(maxWidth: .infinity, alignment: .leading)
      .textSelection(.enabled)
      // Selectable text also takes touches about 15 points above itself. A tap
      // on the last line of the list item over it then missed that line's link.
      .contentShape(Rectangle())
      .background {
        if rendered.mayContainEntity {
          WorkThreadEntityObserver(
            referencedEntityKeys: rendered.referencedEntityKeys,
            entityVersion: $entityVersion
          )
        }
      }
      .environment(\.openURL, OpenURLAction { url in
        if let raw = workThreadTimeRaw(from: url) {
          if revealedTimes.contains(raw) {
            revealedTimes.remove(raw)
          } else {
            revealedTimes.insert(raw)
          }
          return .handled
        }
        if let name = workSkillName(from: url) {
          skillInstructions?.present(name: name)
          return .handled
        }
        // Antigravity's own Swarm UI link opens the chat's team board.
        if workIsSwarmBoardLink(url) {
          if let teamBoardSessionId { teamBoard?.present(sessionId: teamBoardSessionId) }
          return .handled
        }
        return workOpenChipURL(url)
      })
  }
}

/// Lightweight inline markdown for table cells: shares the table's single
/// `openURL` handler and `revealedTimes` state instead of mounting per-cell
/// handlers and sheets.
private struct WorkTableCellMarkdownText: View {
  let text: String
  var isStreamingTail = false
  let revealedTimes: Set<String>
  @State private var entityVersion = 0
  @Environment(\.workMarkdownForeground) private var foregroundOverride

  var body: some View {
    let _ = entityVersion
    let directory = WorkThreadEntityDirectory.shared
    let rendered = workThreadEntityRenderResult(
      text,
      intermediate: isStreamingTail,
      lookup: directory.lookup,
      lookupRevision: directory.structureRevision,
      revealedTimes: revealedTimes,
      tintChips: foregroundOverride == nil
    )
    Text(rendered.attributed)
      .foregroundStyle(foregroundOverride ?? ADEColor.textPrimary)
      .tint(foregroundOverride ?? ADEColor.accentText)
      .frame(maxWidth: .infinity, alignment: .leading)
      .textSelection(.enabled)
      .contentShape(Rectangle())
      .background {
        if rendered.mayContainEntity {
          WorkThreadEntityObserver(
            referencedEntityKeys: rendered.referencedEntityKeys,
            entityVersion: $entityVersion
          )
        }
      }
  }
}

/// Subscribes a candidate paragraph to structural entity-directory changes
/// without observing ephemeral `session.live` / `title` / `colorHex` churn.
private struct WorkThreadEntityObserver: View {
  let referencedEntityKeys: Set<String>
  @Binding var entityVersion: Int

  var body: some View {
    Color.clear
      .frame(width: 0, height: 0)
      .accessibilityHidden(true)
      .onReceive(WorkThreadEntityDirectory.shared.structurePublisher) { _ in
        entityVersion &+= 1
      }
      .background {
        if !referencedEntityKeys.isEmpty {
          WorkThreadEntityFactsObserver(
            referencedEntityKeys: referencedEntityKeys,
            entityVersion: $entityVersion
          )
        }
      }
  }
}

/// Mounted ONLY for paragraphs that actually contain a lane or chat chip, and
/// wakes the paragraph ONLY when one of its own referenced keys changes.
private struct WorkThreadEntityFactsObserver: View {
  let referencedEntityKeys: Set<String>
  @Binding var entityVersion: Int

  var body: some View {
    Color.clear
      .frame(width: 0, height: 0)
      .accessibilityHidden(true)
      .onReceive(WorkThreadEntityDirectory.shared.factsPublisher) { changedKeys in
        if !changedKeys.isDisjoint(with: referencedEntityKeys) {
          entityVersion &+= 1
        }
      }
  }
}

// MARK: - Thread entities in agent text

/// The scheme a timestamp run links to. Never leaves the view: the
/// `openURL` handler above toggles local time / original text on a tap.
private let workThreadTimeScheme = "ade-thread-time"

func workThreadTimeRaw(from url: URL) -> String? {
  guard url.scheme?.lowercased() == workThreadTimeScheme else { return nil }
  return URLComponents(url: url, resolvingAgainstBaseURL: false)?
    .queryItems?
    .first(where: { $0.name == "raw" })?
    .value
}

private let workThreadTimeSameDayFormatter: DateFormatter = {
  let formatter = DateFormatter()
  formatter.setLocalizedDateFormatFromTemplate("jmmss")
  return formatter
}()

private let workThreadTimeOtherDayFormatter: DateFormatter = {
  let formatter = DateFormatter()
  formatter.setLocalizedDateFormatFromTemplate("MMMdjmm")
  return formatter
}()

private let workThreadTimeRangeFormatter: DateIntervalFormatter = {
  let formatter = DateIntervalFormatter()
  formatter.dateStyle = .none
  formatter.timeStyle = .short
  return formatter
}()

private let workThreadTimeDayFormatter: DateFormatter = {
  let formatter = DateFormatter()
  formatter.setLocalizedDateFormatFromTemplate("MMMd")
  return formatter
}()

/// A zoned timestamp in the reader's local time: the time alone today, the
/// date and time otherwise. A range converts BOTH ends ("9:52 – 10:24 PM",
/// "Sep 30, 9:52 – 10:24 PM"). Mirrors `formatThreadTimestamp` on the desktop.
func workFormatThreadTimestamp(_ date: Date, end: Date? = nil, now: Date = Date()) -> String {
  let sameDay = Calendar.current.isDate(date, inSameDayAs: now)
  if let end {
    let range = workThreadTimeRangeFormatter.string(from: date, to: end)
    return sameDay ? range : "\(workThreadTimeDayFormatter.string(from: date)), \(range)"
  }
  return sameDay
    ? workThreadTimeSameDayFormatter.string(from: date)
    : workThreadTimeOtherDayFormatter.string(from: date)
}

private final class WorkThreadEntityCacheBox: Sendable {
  let value: AttributedString
  /// Lane/chat keys (`"lane:<id>"`, `"chat:<id>"`) referenced in this render.
  /// Empty for negative matches and static chips (PRs, commits, skills, etc.).
  let referencedEntityKeys: Set<String>
  /// Snapshot of live facts for each referenced key when cached, compared
  /// directly via `Equatable` on cache hit without allocating strings.
  let referencedFacts: [String: WorkThreadEntityFacts?]
  /// True when a future directory structure change could change the matches.
  let mayContainEntity: Bool

  init(_ value: AttributedString, referencedFacts: [String: WorkThreadEntityFacts?], mayContainEntity: Bool) {
    self.value = value
    self.referencedEntityKeys = Set(referencedFacts.keys)
    self.referencedFacts = referencedFacts
    self.mayContainEntity = mayContainEntity
  }
}

struct WorkThreadEntityRenderResult {
  let attributed: AttributedString
  let referencedEntityKeys: Set<String>
  let mayContainEntity: Bool
}

/// Decorated renders of completed blocks, keyed by text and structural lookup
/// revision, so a transcript pass re-runs neither markdown parsing nor entity
/// regexes for a block it already drew.
private let workThreadEntityCache: Mutex<NSCache<NSString, WorkThreadEntityCacheBox>> = {
  let cache = NSCache<NSString, WorkThreadEntityCacheBox>()
  cache.countLimit = 1024
  cache.totalCostLimit = 8 * 1024 * 1024
  return Mutex(cache)
}()

func workPurgeThreadEntityCache() {
  workThreadEntityCache.withLock { $0.removeAllObjects() }
}

#if DEBUG
/// Counts full cache-miss parses (markdown + entity scan) in
/// `workThreadEntityRenderResult` so tests can assert zero redundant parses on
/// cache hits and across unrelated `session.live` changes.
private let workThreadEntityMisses = Mutex(0)
var workThreadEntityParseMissCount: Int { workThreadEntityMisses.withLock { $0 } }

func workResetThreadEntityCacheForTesting() {
  workThreadEntityCache.withLock { $0.removeAllObjects() }
  workThreadEntityMisses.withLock { $0 = 0 }
}

func workThreadEntityCacheHolds(
  _ text: String,
  lookupRevision: Int,
  tintChips: Bool = true,
  revealedTimes: Set<String> = []
) -> Bool {
  let keys = workThreadEntityCacheKeys(
    text,
    lookupRevision: lookupRevision,
    tintChips: tintChips,
    revealedTimes: revealedTimes
  )
  return workThreadEntityCache.withLock {
    $0.object(forKey: keys.anyRevision) != nil || $0.object(forKey: keys.ofRevision) != nil
  }
}
#endif

/// The two keys a text can be kept under: for good (`anyRevision`), or, when
/// what its chips are depends on the lanes, chats and teams this phone knows,
/// for one revision of those.
private func workThreadEntityCacheKeys(
  _ text: String,
  lookupRevision: Int,
  tintChips: Bool,
  revealedTimes: Set<String>
) -> (anyRevision: NSString, ofRevision: NSString) {
  // The local day is part of the key: a timestamp formatted "today" as a bare
  // time must gain its date after midnight, not stay cached as today's.
  let day = Int(Calendar.current.startOfDay(for: Date()).timeIntervalSince1970)
  let revealed = revealedTimes.isEmpty ? "" : revealedTimes.sorted().joined(separator: "\u{1}")
  let digest = workStableDigest(text)
  let rest = "\(day):\(tintChips ? 1 : 0):\(revealed)"
  return ("\(digest):-1:\(rest)" as NSString, "\(digest):\(lookupRevision):\(rest)" as NSString)
}

func workTextMayContainThreadEntity(_ text: String) -> Bool {
  if text.contains("`") || text.contains("-") || text.contains("#") || text.contains("@") {
    return true
  }
  guard text.contains("://") else { return false }
  return text.range(of: "ade://", options: .caseInsensitive) != nil
    || text.range(of: "daex://", options: .caseInsensitive) != nil
}

/// Inline markdown with the ADE things an agent names drawn as chips: the
/// iOS half of `remarkThreadEntities` on the desktop.
///
/// Inline code spans and plain prose are matched by `WorkThreadEntityRules`;
/// existing links are never rewritten, except an `ade://` link this build
/// understands, which becomes the same pill. Code blocks never reach here.
/// "`lane-name` (`lane-id`)" names one lane twice, so the echo is dropped.
func workThreadEntityRenderResult(
  _ text: String,
  intermediate: Bool,
  lookup: WorkThreadEntityLookup,
  lookupRevision: Int,
  revealedTimes: Set<String>,
  tintChips: Bool = true
) -> WorkThreadEntityRenderResult {
  // Every shape the rules know needs one of these characters/schemes somewhere.
  guard workTextMayContainThreadEntity(text) else {
    return WorkThreadEntityRenderResult(
      attributed: markdownAttributedString(text, intermediate: intermediate),
      referencedEntityKeys: [],
      mayContainEntity: false
    )
  }
  // Check the decorated entity cache BEFORE parsing inline markdown so cache
  // hits do zero `markdownAttributedString` work and zero regex matching.
  // Streaming revisions bypass the cache, including the body digest and local-day lookup.
  let keys = intermediate ? nil : workThreadEntityCacheKeys(
    text,
    lookupRevision: lookupRevision,
    tintChips: tintChips,
    revealedTimes: revealedTimes
  )
  if let keys {
    let cached = workThreadEntityCache.withLock { cache in
      cache.object(forKey: keys.anyRevision) ?? cache.object(forKey: keys.ofRevision)
    }
    if let cached,
       cached.referencedFacts.isEmpty
         || cached.referencedFacts.allSatisfy({ lookup.facts(forKey: $0.key) == $0.value }) {
      return WorkThreadEntityRenderResult(
        attributed: cached.value,
        referencedEntityKeys: cached.referencedEntityKeys,
        mayContainEntity: cached.mayContainEntity
      )
    }
  }

  #if DEBUG
  workThreadEntityMisses.withLock { $0 &+= 1 }
  #endif
  let base = markdownAttributedString(text, intermediate: intermediate)
  let cacheCost = max(1, text.utf8.count * 4)

  enum Piece {
    case keep(AttributedString)
    case entity(WorkThreadEntity)

    var plain: String? {
      if case .keep(let value) = self { return String(value.characters) }
      return nil
    }
  }

  var pieces: [Piece] = []
  var changed = false
  var dependsOnLookup = false
  for (link, linkRange) in base.runs[\.link] {
    if let link {
      if let chip = WorkThreadEntityRules.adeLinkChip(link) {
        pieces.append(.entity(.chip(chip)))
        changed = true
      } else {
        pieces.append(.keep(AttributedString(base[linkRange])))
      }
      continue
    }
    for run in base[linkRange].runs {
      let slice = AttributedString(base[run.range])
      let plain = String(slice.characters)
      if (run.inlinePresentationIntent ?? []).contains(.code) {
        dependsOnLookup = true
        if let entity = WorkThreadEntityRules.matchInlineCode(plain, lookup: lookup) {
          pieces.append(.entity(entity))
          changed = true
        } else {
          pieces.append(.keep(slice))
        }
        continue
      }
      if !dependsOnLookup, WorkThreadEntityRules.proseMayDependOnLookup(plain) {
        dependsOnLookup = true
      }
      let matches = WorkThreadEntityRules.findProse(plain, lookup: lookup)
      guard !matches.isEmpty else {
        pieces.append(.keep(slice))
        continue
      }
      // A model's name comes with the model list, which can arrive later.
      if !dependsOnLookup {
        dependsOnLookup = matches.contains { match in
          if case .chip(let chip) = match.entity { return chip.kind == .model }
          return false
        }
      }
      changed = true
      let ns = plain as NSString
      var cursor = 0
      for match in matches {
        if match.range.location > cursor {
          let before = ns.substring(with: NSRange(location: cursor, length: match.range.location - cursor))
          pieces.append(.keep(AttributedString(before, attributes: run.attributes)))
        }
        pieces.append(.entity(match.entity))
        cursor = NSMaxRange(match.range)
      }
      if cursor < ns.length {
        pieces.append(.keep(AttributedString(ns.substring(from: cursor), attributes: run.attributes)))
      }
    }
  }
  guard changed else {
    let storeKey = dependsOnLookup ? keys?.ofRevision : keys?.anyRevision
    if let storeKey {
      let entry = WorkThreadEntityCacheBox(base, referencedFacts: [:], mayContainEntity: dependsOnLookup)
      workThreadEntityCache.withLock { $0.setObject(entry, forKey: storeKey, cost: cacheCost) }
    }
    return WorkThreadEntityRenderResult(
      attributed: base,
      referencedEntityKeys: [],
      mayContainEntity: dependsOnLookup
    )
  }

  // `lane-name` (`lane-id`): the chip already carries the id, so drop the
  // parenthesised echo and its closing paren.
  var index = 0
  while index + 3 < pieces.count {
    defer { index += 1 }
    guard case .entity(let first) = pieces[index], let entityKey = first.key,
          let open = pieces[index + 1].plain,
          open.last == "(", open.dropLast().allSatisfy(\.isWhitespace),
          case .entity(let echo) = pieces[index + 2], echo.key == entityKey,
          case .keep(let close) = pieces[index + 3], close.characters.first == ")"
    else { continue }
    var trimmed = close
    trimmed.characters.removeFirst()
    pieces[index + 3] = .keep(trimmed)
    pieces.removeSubrange((index + 1)...(index + 2))
  }

  var referencedFacts: [String: WorkThreadEntityFacts?] = [:]
  var out = AttributedString()
  for piece in pieces {
    switch piece {
    case .keep(let value):
      out.append(value)
    case .entity(.chip(let chip)):
      let chipFacts: WorkThreadEntityFacts?
      if let factKey = WorkThreadEntityLookup.entityFactKey(for: chip) {
        let resolved = lookup.facts(forKey: factKey)
        referencedFacts[factKey] = resolved
        chipFacts = resolved
      } else {
        chipFacts = nil
      }
      out.append(
        workChipPill(
          chip,
          facts: chipFacts,
          // The kind's colour, or the surrounding text colour on a surface
          // that sets its own (a user bubble drawn as markdown is white).
          foreground: tintChips ? workChipInk(chip, facts: chipFacts) : nil,
          font: WorkChatTypography.chip
        )
      )
    case .entity(.time(let date, let end, let raw)):
      var run = AttributedString(revealedTimes.contains(raw) ? raw : workFormatThreadTimestamp(date, end: end))
      run.foregroundColor = ADEColor.textPrimary
      run.underlineStyle = Text.LineStyle(pattern: .dot)
      var components = URLComponents()
      components.scheme = workThreadTimeScheme
      components.host = "toggle"
      components.queryItems = [URLQueryItem(name: "raw", value: raw)]
      run.link = components.url
      out.append(run)
    }
  }
  let referencedKeys: Set<String>
  let mayContainEntity = dependsOnLookup || !referencedFacts.isEmpty
  let storeKey = dependsOnLookup ? keys?.ofRevision : keys?.anyRevision
  if let storeKey {
    let entry = WorkThreadEntityCacheBox(out, referencedFacts: referencedFacts, mayContainEntity: mayContainEntity)
    workThreadEntityCache.withLock { $0.setObject(entry, forKey: storeKey, cost: cacheCost) }
    referencedKeys = entry.referencedEntityKeys
  } else {
    referencedKeys = Set(referencedFacts.keys)
  }
  return WorkThreadEntityRenderResult(
    attributed: out,
    referencedEntityKeys: referencedKeys,
    mayContainEntity: mayContainEntity
  )
}

struct WorkMarkdownRenderer: View {
  let markdown: String
  /// Non-nil while this markdown is still receiving streaming deltas. Routes
  /// block parsing through the bounded streaming parser, which caches the
  /// latest preview under this key instead of asking the whole-text cache to
  /// retain throwaway revisions. Completed messages keep the default
  /// whole-text cache path.
  var streamingCacheKey: String? = nil

  private var blocks: [WorkMarkdownBlock] {
    if let streamingCacheKey {
      return parseMarkdownBlocksForStreaming(markdown, cacheKey: streamingCacheKey)
    }
    return parseMarkdownBlocks(markdown)
  }

  var body: some View {
    let blocks = self.blocks
    // Only the last block of a streaming message is still growing; everything
    // above it is final and belongs in the shared caches.
    let streamingTailId = streamingCacheKey == nil ? nil : blocks.last?.id
    let firstBlockId = blocks.first?.id
    VStack(alignment: .leading, spacing: 10) {
      ForEach(blocks) { block in
        WorkMarkdownBlockView(
          block: block,
          isStreamingTail: block.id == streamingTailId,
          isMessageStreaming: streamingCacheKey != nil
        )
        .padding(.top, block.id == firstBlockId ? 0 : workMarkdownHeadingTopSpacing(block))
      }
    }
  }
}

private func workMarkdownHeadingTopSpacing(_ block: WorkMarkdownBlock) -> CGFloat {
  guard case .heading(let level, _) = block.kind else { return 0 }
  return WorkChatTypography.headingTopSpacing(level: level)
}

struct WorkMarkdownBlockView: View {
  let block: WorkMarkdownBlock
  var isStreamingTail = false
  /// The whole message is still streaming (not only this block). A Markdown
  /// fence offers its Preview only once the reply is done.
  var isMessageStreaming = false

  var body: some View {
    // Headings and table cells set their own font closer to the text, which
    // wins over this block-wide default.
    content.font(WorkChatTypography.body)
  }

  @ViewBuilder
  private var content: some View {
    switch block.kind {
    case .paragraph(let text):
      WorkInlineMarkdownText(text: text, isStreamingTail: isStreamingTail)
    case .heading(let level, let text):
      WorkInlineMarkdownText(text: text, isStreamingTail: isStreamingTail)
        .font(WorkChatTypography.heading(level: level))
    case .list(let items):
      VStack(alignment: .leading, spacing: 6) {
        ForEach(Array(items.enumerated()), id: \.offset) { _, item in
          WorkMarkdownListRow(item: item, isStreamingTail: isStreamingTail)
        }
      }
    case .blockquote(let lines):
      WorkMarkdownQuote(lines: lines, isStreamingTail: isStreamingTail)
    case .table(let headers, let rows, let alignments):
      WorkMarkdownTable(headers: headers, rows: rows, alignments: alignments, isStreamingTail: isStreamingTail)
    case .code(let language, let code):
      if workIsSceneFenceLanguage(language) {
        // A scene runs for real, in a web view of its own (`WorkSceneView`).
        WorkSceneView(source: code, isStreaming: isStreamingTail)
      } else {
        WorkCodeBlockView(language: language, code: code, isStreaming: isMessageStreaming || isStreamingTail)
      }
    case .rule:
      // Room on each side, as the desktop gives a reply's divider, so it
      // never sits flush against the text around it.
      Divider().padding(.vertical, 8)
    case .proofCitation(let artifactId, let caption):
      WorkProofCitationView(artifactId: artifactId, caption: caption)
        // Its saved-proof state belongs to this id, never to the row's place.
        .id(artifactId)
    case .proofCompare(let compare):
      WorkProofCompareView(compare: compare)
    }
  }
}

private struct WorkMarkdownQuote: View {
  let lines: [String]
  let isStreamingTail: Bool
  @Environment(\.workMarkdownForeground) private var foreground

  var body: some View {
    let tint = foreground ?? ADEColor.accentText
    VStack(alignment: .leading, spacing: 6) {
      ForEach(lines.indices, id: \.self) { index in
        WorkInlineMarkdownText(text: lines[index], isStreamingTail: isStreamingTail)
      }
    }
    .padding(.leading, 16)
    .padding(.trailing, 12)
    .padding(.vertical, 11)
    .background(tint.opacity(0.055), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    .overlay(alignment: .leading) {
      Capsule().fill(tint).frame(width: 3).padding(.vertical, 5)
    }
  }
}

/// One row of a (possibly nested) list: invisible copies of each ancestor's
/// marker column indent it so it starts exactly under its parent's text, then
/// its own fixed-width, trailing-aligned marker column, then the text.
struct WorkMarkdownListRow: View {
  let item: WorkMarkdownListItem
  var isStreamingTail = false

  private static let columnGap: CGFloat = 8

  var body: some View {
    HStack(alignment: .firstTextBaseline, spacing: Self.columnGap) {
      ForEach(Array(item.ancestors.enumerated()), id: \.offset) { _, column in
        WorkMarkdownListMarkerView(column: column, label: nil)
      }
      WorkMarkdownListMarkerView(column: item.column, label: item.markerLabel)
      WorkInlineMarkdownText(text: item.text, isStreamingTail: isStreamingTail)
    }
  }
}

/// A marker column sized by an invisible placeholder of the widest marker the
/// column holds, so it tracks Dynamic Type without a hard-coded width.
struct WorkMarkdownListMarkerView: View {
  let column: WorkMarkdownListMarkerColumn
  /// The visible marker, or nil for an indentation-only slot.
  let label: String?
  @Environment(\.workMarkdownForeground) private var foregroundOverride

  var body: some View {
    Text(workMarkdownListMarkerPlaceholder(column))
      .monospacedDigit()
      .hidden()
      .overlay(alignment: alignment) {
        if let label {
          Text(label)
            .monospacedDigit()
            .foregroundStyle(foregroundOverride ?? ADEColor.accentText)
            .fixedSize()
        }
      }
      .accessibilityHidden(label == nil)
  }

  private var alignment: Alignment {
    if case .bullet = column { return .center }
    return .trailing
  }
}

struct WorkMarkdownTable: View {
  let headers: [String]
  let rows: [[String]]
  var alignments: [WorkMarkdownTableAlignment] = []
  /// Cells of a still-growing table are throwaway revisions like any other
  /// streaming tail; without this they land in the shared completed-message
  /// cache and evict it, which is the eviction bug this branch fixes for prose.
  var isStreamingTail = false

  @Environment(\.workMarkdownTableCopyInHostMenu) private var copyInHostMenu

  var body: some View {
    let grid = ScrollView(.horizontal, showsIndicators: false) {
      WorkMarkdownTableGrid(headers: headers, rows: rows, isStreamingTail: isStreamingTail)
    }
    if copyInHostMenu {
      // The reply's own long-press menu carries the copy items.
      grid
    } else {
      grid.adeContextMenu {
        WorkMarkdownTableCopyMenuItems(headers: headers, rows: rows, alignments: alignments)
      }
    }
  }
}

private struct WorkMarkdownTableCopyInHostMenuKey: EnvironmentKey {
  static let defaultValue = false
}

extension EnvironmentValues {
  /// Set on a reply block whose own long-press menu already offers the table's
  /// copy items, so the table does not put a second menu over it.
  var workMarkdownTableCopyInHostMenu: Bool {
    get { self[WorkMarkdownTableCopyInHostMenuKey.self] }
    set { self[WorkMarkdownTableCopyInHostMenuKey.self] = newValue }
  }
}

/// A table's copy items: the table in the three shapes people paste it in.
struct WorkMarkdownTableCopyMenuItems: View {
  let headers: [String]
  let rows: [[String]]
  var alignments: [WorkMarkdownTableAlignment] = []

  @Environment(\.colorScheme) private var colorScheme
  @Environment(\.displayScale) private var displayScale

  var body: some View {
    Button {
      UIPasteboard.general.string = workMarkdownTableMarkdown(headers: headers, rows: rows, alignments: alignments)
      ADEHaptics.light()
    } label: {
      Label("Copy as Markdown", systemImage: "doc.plaintext")
    }
    Button {
      UIPasteboard.general.string = workMarkdownTableAlignedText(headers: headers, rows: rows, alignments: alignments)
      ADEHaptics.light()
    } label: {
      Label("Copy as Text", systemImage: "text.alignleft")
    }
    Button {
      copyAsImage()
    } label: {
      Label("Copy as Image", systemImage: "photo")
    }
  }

  /// Renders the whole table, columns scrolled out of view included, at the
  /// screen's scale in the current theme, and puts the PNG on the pasteboard.
  @MainActor
  private func copyAsImage() {
    let content = WorkMarkdownTableGrid(headers: headers, rows: rows, isStreamingTail: false)
      .font(WorkChatTypography.body)
      .padding(12)
      .background(workChatCanvasBackground)
      .environment(\.colorScheme, colorScheme)
    // Layout only, no bitmap: the table's size in points, so the scale is
    // capped before anything is drawn and the image is rendered once.
    let pointSize = UIHostingController(rootView: content).sizeThatFits(
      in: CGSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
    )
    let renderer = ImageRenderer(content: content)
    renderer.scale = workMarkdownTableImageScale(
      width: pointSize.width,
      height: pointSize.height,
      displayScale: displayScale
    )
    guard let png = renderer.uiImage?.pngData() else {
      UINotificationFeedbackGenerator().notificationOccurred(.error)
      return
    }
    UIPasteboard.general.setData(png, forPasteboardType: "public.png")
    ADEHaptics.light()
  }
}

/// The screen's scale (at most 3x), lowered until the image fits the pixel
/// budget and the longest side a bitmap may have, whatever the table's shape.
/// Same limits as desktop `tablePngScale`. A table too big to draw even
/// at the floor scale is still capped, never drawn past the budget's order.
private func workMarkdownTableImageScale(width: CGFloat, height: CGFloat, displayScale: CGFloat) -> CGFloat {
  let maxPixels: CGFloat = 16_777_216
  let maxSide: CGFloat = 16_384
  let width = max(1, width.isFinite ? width : maxSide)
  let height = max(1, height.isFinite ? height : maxSide)
  let scale = min(
    min(max(displayScale, 1), 3),
    maxSide / width,
    maxSide / height,
    (maxPixels / (width * height)).squareRoot()
  )
  return max(0.05, scale)
}

/// The table's grid and surface: drawn in the transcript and, unscrolled, into
/// the image Copy as Image makes.
private struct WorkMarkdownTableGrid: View {
  let headers: [String]
  let rows: [[String]]
  var isStreamingTail = false

  /// Widest a column may grow before its cells wrap. A cell with a long
  /// sentence would otherwise lay out on one line as wide as the sentence.
  private let maxColumnWidth: CGFloat = 260
  @State private var revealedTimes: Set<String> = []
  @Environment(\.pixelLength) private var pixel
  @Environment(\.workSkillInstructions) private var skillInstructions
  @Environment(\.workTeamBoardSessionId) private var teamBoardSessionId
  @Environment(\.workTeamBoard) private var teamBoard

  var body: some View {
    let shape = RoundedRectangle(cornerRadius: 12, style: .continuous)
    WorkMarkdownTableLayout(columns: max(1, headers.count), maxColumnWidth: maxColumnWidth) {
      ForEach(headers.indices, id: \.self) { index in
        cell(headers[index], font: WorkChatTypography.tableHeader, isHeader: true)
      }
      ForEach(rows.indices, id: \.self) { rowIndex in
        let row = rows[rowIndex]
        ForEach(headers.indices, id: \.self) { index in
          cell(index < row.count ? row[index] : "", font: WorkChatTypography.tableCell, isHeader: false)
        }
      }
    }
    // The table has its own opaque surface even inside a tinted user bubble.
    .environment(\.workMarkdownForeground, nil)
    .environment(\.openURL, OpenURLAction { url in
      if let raw = workThreadTimeRaw(from: url) {
        if revealedTimes.contains(raw) {
          revealedTimes.remove(raw)
        } else {
          revealedTimes.insert(raw)
        }
        return .handled
      }
      if let name = workSkillName(from: url) {
        skillInstructions?.present(name: name)
        return .handled
      }
      if workIsSwarmBoardLink(url) {
        if let teamBoardSessionId { teamBoard?.present(sessionId: teamBoardSessionId) }
        return .handled
      }
      return workOpenChipURL(url)
    })
    // Preserve intrinsic width for both the scroller and the PNG renderer.
    .background(ADEKit.surface)
    .clipShape(shape)
    .overlay(ADEKitRim(shape: shape))
  }

  private func cell(_ text: String, font: Font, isHeader: Bool) -> some View {
    WorkTableCellMarkdownText(text: text, isStreamingTail: isStreamingTail, revealedTimes: revealedTimes)
      .font(font)
      .padding(.horizontal, 12)
      .padding(.vertical, isHeader ? 10 : 9)
      .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
      .background(isHeader ? ADEColor.accentText.opacity(0.085) : Color.clear)
      .overlay(alignment: .top) {
        if !isHeader {
          Rectangle()
            .fill(ADEColor.textPrimary.opacity(0.14))
            .frame(height: pixel)
        }
      }
  }
}

/// Table grid for markdown tables.
///
/// A column is as wide as its widest cell, up to `maxColumnWidth`; a cell over
/// that wraps. Each row is then as tall as its tallest cell at the column
/// width. SwiftUI's `Grid` measures cells at their ideal (one-line) size inside
/// a horizontal scroll view, so a wrapped cell drew over the next row.
struct WorkMarkdownTableLayout: Layout {
  let columns: Int
  let maxColumnWidth: CGFloat
  var minColumnWidth: CGFloat = 64

  struct Cache {
    var widths: [CGFloat] = []
    var rowHeights: [CGFloat] = []
    var size: CGSize = .zero
  }

  func makeCache(subviews: Subviews) -> Cache {
    measure(subviews)
  }

  func updateCache(_ cache: inout Cache, subviews: Subviews) {
    cache = measure(subviews)
  }

  func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout Cache) -> CGSize {
    cache.size
  }

  func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout Cache) {
    var y = bounds.minY
    for (rowIndex, height) in cache.rowHeights.enumerated() {
      var x = bounds.minX
      for column in 0..<columns {
        let index = rowIndex * columns + column
        guard index < subviews.count else { break }
        let width = cache.widths[column]
        subviews[index].place(
          at: CGPoint(x: x, y: y),
          anchor: .topLeading,
          proposal: ProposedViewSize(width: width, height: height)
        )
        x += width
      }
      y += height
    }
  }

  private func measure(_ subviews: Subviews) -> Cache {
    guard columns > 0, !subviews.isEmpty else { return Cache() }
    var widths = Array(repeating: minColumnWidth, count: columns)
    var idealSizes: [CGSize] = []
    idealSizes.reserveCapacity(subviews.count)
    for (index, subview) in subviews.enumerated() {
      let ideal = subview.sizeThatFits(.unspecified)
      idealSizes.append(ideal)
      let column = index % columns
      widths[column] = max(widths[column], min(ideal.width.rounded(.up), maxColumnWidth))
    }
    let rowCount = (subviews.count + columns - 1) / columns
    var heights: [CGFloat] = []
    heights.reserveCapacity(rowCount)
    for row in 0..<rowCount {
      var height: CGFloat = 0
      for column in 0..<columns {
        let index = row * columns + column
        guard index < subviews.count else { break }
        let ideal = idealSizes[index]
        let cellHeight: CGFloat
        if ideal.width <= widths[column] {
          cellHeight = ideal.height
        } else {
          cellHeight = subviews[index].sizeThatFits(ProposedViewSize(width: widths[column], height: nil)).height
        }
        height = max(height, cellHeight.rounded(.up))
      }
      heights.append(height)
    }
    let size = CGSize(width: widths.reduce(0, +), height: heights.reduce(0, +))
    return Cache(widths: widths, rowHeights: heights, size: size)
  }
}

/// How deep a Markdown fence's Preview may nest another Markdown fence's
/// Preview. A reply that quotes Markdown inside Markdown stops offering a
/// Preview past this depth instead of rendering without bound.
private let workMarkdownPreviewMaxDepth = 1

private struct WorkMarkdownPreviewDepthKey: EnvironmentKey {
  static let defaultValue = 0
}

extension EnvironmentValues {
  /// How many Markdown fence Previews this view sits inside.
  var workMarkdownPreviewDepth: Int {
    get { self[WorkMarkdownPreviewDepthKey.self] }
    set { self[WorkMarkdownPreviewDepthKey.self] = newValue }
  }
}

/// The language a code fence is highlighted as.
func workCodeBlockLanguage(_ language: String?) -> FilesLanguage {
  FilesLanguage.detect(languageId: language, filePath: "snippet.\(language ?? "txt")")
}

/// A ```markdown or ```md fence, any case.
func workIsMarkdownFenceLanguage(_ language: String?) -> Bool {
  guard let language = language?.trimmingCharacters(in: .whitespaces).lowercased() else { return false }
  return language == "markdown" || language == "md"
}

struct WorkCodeBlockView: View {
  let language: String?
  let code: String
  /// The reply is still streaming: a Markdown fence stays in Code view until
  /// it is done, so a half-written block never flashes rendered.
  var isStreaming = false

  @State private var showsPreview = false
  @Environment(\.workMarkdownPreviewDepth) private var previewDepth

  var detectedLanguage: FilesLanguage {
    workCodeBlockLanguage(language)
  }

  private var offersPreview: Bool {
    workIsMarkdownFenceLanguage(language) && previewDepth < workMarkdownPreviewMaxDepth
  }

  var body: some View {
    let detected = detectedLanguage
    let label = (language.flatMap { $0.isEmpty ? nil : $0 } ?? detected.displayName).uppercased()
    let canPreview = !isStreaming && offersPreview
    let previewShown = canPreview && showsPreview

    VStack(alignment: .leading, spacing: 0) {
      HStack(spacing: 8) {
        Text(label)
          .font(.caption2.monospaced().weight(.semibold))
          .foregroundStyle(ADEColor.textSecondary)
          .lineLimit(1)
          .truncationMode(.middle)
          .padding(.horizontal, 8)
          .padding(.vertical, 4)
          .background(ADEKit.track, in: Capsule())
        Spacer(minLength: 0)
        if canPreview {
          Button {
            showsPreview.toggle()
          } label: {
            Text(previewShown ? "Code" : "Preview")
              .font(.caption.weight(.semibold))
              .foregroundStyle(ADEColor.accentText)
              .frame(minWidth: 44, minHeight: 44)
              .contentShape(Rectangle())
          }
          .buttonStyle(ADEPressableCardStyle())
          .accessibilityLabel(previewShown ? "Show Markdown source" : "Show rendered Markdown")
        }
        WorkOpenFullOutputButton(
          title: "Code · \(label.lowercased())",
          text: code,
          kind: .code,
          languageId: language
        )
        WorkCodeCopyButton(code: code)
      }
      .padding(.leading, 12)
      .padding(.trailing, 6)
      Divider()
      if previewShown {
        WorkMarkdownRenderer(markdown: code)
          .environment(\.workMarkdownPreviewDepth, previewDepth + 1)
          .environment(\.workMarkdownForeground, nil)
          .frame(maxWidth: .infinity, alignment: .leading)
          .padding(12)
      } else {
        ScrollView(.horizontal, showsIndicators: false) {
          Text(SyntaxHighlighter.highlightedAttributedString(code, as: detected))
            .lineSpacing(2)
            .textSelection(.enabled)
            .padding(12)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(ADEColor.recessedBackground)
      }
    }
    .adeKitCard(padding: nil)
  }
}

/// Keep clipboard feedback local so it never re-highlights the snippet.
private struct WorkCodeCopyButton: View {
  let code: String
  @State private var copied = false

  var body: some View {
    Button {
      // Always the source, in either view.
      UIPasteboard.general.string = code
      guard !copied else { return }
      copied = true
      Task { @MainActor in
        try? await Task.sleep(for: .milliseconds(1_400))
        copied = false
      }
    } label: {
      Image(systemName: copied ? "checkmark" : "doc.on.doc")
        .font(.footnote.weight(.semibold))
        .foregroundStyle(copied ? ADEColor.successText : ADEColor.accentText)
        .frame(width: 32, height: 30)
        .background(ADEKit.track, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        .frame(width: 44, height: 44)
        .contentShape(Rectangle())
    }
    .buttonStyle(ADEPressableCardStyle())
    .accessibilityLabel(copied ? "Copied to clipboard" : "Copy code")
  }
}
