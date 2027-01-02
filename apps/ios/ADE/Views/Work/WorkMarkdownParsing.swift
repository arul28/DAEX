import Foundation
import SwiftUI
import UIKit
import AVKit

/// Box-drawing and block glyphs that mark fixed-column layout art. Both raw
/// question previews and Markdown-aware assistant previews share this set.
let workWireframeGlyphs: Set<Character> = [
  "│", "┌", "┐", "└", "┘", "├", "┤", "┼", "─",
  "╭", "╮", "╰", "╯", "║", "═", "╔", "╗", "╚", "╝", "╠", "╣", "╬",
  "▌", "▐", "█", "▓", "▒", "░", "▢", "▣", "□", "■",
]

/// True when a line has an interior run of 3+ spaces/tabs between two
/// non-whitespace characters — the fixed-column layout signal.
func workLineHasAlignedColumnGap<S: StringProtocol>(_ line: S) -> Bool {
  var sawNonWhitespace = false
  var whitespaceRun = 0
  for character in line {
    if character == " " || character == "\t" {
      if sawNonWhitespace { whitespaceRun += 1 }
    } else {
      if whitespaceRun >= 3 { return true }
      sawNonWhitespace = true
      whitespaceRun = 0
    }
  }
  return false
}

/// Whether an assistant answer should render as one fixed-column block rather
/// than parsed Markdown. Fenced code and Markdown table rows are deliberately
/// ignored: their dedicated block renderers already preserve alignment.
/// Incremental state for the fixed-column classifier used by a live assistant
/// response. A cached `false` classification is not safe by itself: a later
/// delta can complete a second aligned row, or add a wireframe glyph outside a
/// fence. Keeping the line scanner's state on the message makes both cases
/// cheap and exact without rescanning the growing response.
struct WorkStreamingMonospacedClassifierState: Equatable {
  private(set) var insideFence = false
  /// The opening marker for the currently unclosed fence, when the streamed
  /// text ends inside one. Tail previews can reuse this bounded piece of
  /// metadata instead of rescanning the entire response to reconstruct it.
  private(set) var openFenceMarker: String? = nil
  private(set) var proseLineCount = 0
  private(set) var alignedColumnLineCount = 0
  private(set) var hasWireframeGlyph = false
  // Keep only the facts needed to classify the unfinished line. Retaining the
  // whole line here made `usesMonospacedRendering` copy and rescan an ever
  // growing one-line response on every token batch — exactly the O(n) loop the
  // streaming path is meant to remove.
  private var pendingHasNonWhitespace = false
  private var pendingWhitespaceRun = 0
  private var pendingHasAlignedColumnGap = false
  private var pendingHasWireframeGlyph = false
  private var pendingHasPipe = false
  private var pendingFencePrefixLength = 0
  private var pendingFenceCandidate = true
  private var pendingFenceMarker = ""

  init(text: String = "") {
    append(text)
  }

  mutating func append(_ text: String) {
    guard !text.isEmpty else { return }

    for character in text {
      if character == "\n" {
        processCompleteLine()
      } else {
        processCharacter(character)
      }
    }
  }

  var usesMonospacedRendering: Bool {
    guard !insideFence, pendingHasNonWhitespace else {
      return hasWireframeGlyph
    }
    let pendingIsFence = pendingFenceCandidate && pendingFencePrefixLength >= 3
    guard !pendingIsFence else { return hasWireframeGlyph }

    let pendingProseLineCount = proseLineCount + 1
    let pendingAlignedColumnLineCount = alignedColumnLineCount
      + (!pendingHasPipe && pendingHasAlignedColumnGap ? 1 : 0)
    return hasWireframeGlyph
      || pendingHasWireframeGlyph
      || (pendingAlignedColumnLineCount >= 2
        && pendingAlignedColumnLineCount * 2 >= pendingProseLineCount)
  }

  private mutating func processCharacter(_ character: Character) {
    let isHorizontalWhitespace = character == " " || character == "\t"
    let isWhitespace = character.isWhitespace

    if !pendingHasNonWhitespace {
      guard !isWhitespace else { return }
      pendingHasNonWhitespace = true
      if character == "`" {
        pendingFencePrefixLength = 1
        pendingFenceMarker = "`"
      } else {
        pendingFenceCandidate = false
      }
    } else if pendingFenceCandidate {
      if pendingFencePrefixLength < 3 {
        if character == "`" {
          pendingFencePrefixLength += 1
          pendingFenceMarker.append(character)
        } else {
          pendingFenceCandidate = false
          pendingFenceMarker = ""
        }
      } else {
        // The parser treats any trimmed line beginning with three backticks as
        // a fence, so retain the (usually tiny) language suffix as well.
        pendingFenceMarker.append(character)
      }
    }

    if character == "|" {
      pendingHasPipe = true
    }
    if workWireframeGlyphs.contains(character) {
      pendingHasWireframeGlyph = true
    }

    if isHorizontalWhitespace {
      pendingWhitespaceRun += 1
    } else {
      if pendingWhitespaceRun >= 3 {
        pendingHasAlignedColumnGap = true
      }
      pendingWhitespaceRun = 0
    }
  }

  private mutating func processCompleteLine() {
    let isFence = pendingFenceCandidate && pendingFencePrefixLength >= 3
    if isFence {
      if insideFence {
        insideFence = false
        openFenceMarker = nil
      } else {
        insideFence = true
        openFenceMarker = pendingFenceMarker.trimmingCharacters(in: .whitespaces)
      }
      resetPendingLine()
      return
    }
    guard !insideFence, pendingHasNonWhitespace else {
      resetPendingLine()
      return
    }

    if pendingHasWireframeGlyph {
      hasWireframeGlyph = true
    }
    proseLineCount += 1
    if !pendingHasPipe, pendingHasAlignedColumnGap {
      alignedColumnLineCount += 1
    }
    resetPendingLine()
  }

  private mutating func resetPendingLine() {
    pendingHasNonWhitespace = false
    pendingWhitespaceRun = 0
    pendingHasAlignedColumnGap = false
    pendingHasWireframeGlyph = false
    pendingHasPipe = false
    pendingFencePrefixLength = 0
    pendingFenceCandidate = true
    pendingFenceMarker = ""
  }
}

func workAssistantMessageUsesMonospacedPreview(_ text: String) -> Bool {
  WorkStreamingMonospacedClassifierState(text: text).usesMonospacedRendering
}

func workMarkdownTrailingBacktickRun(_ text: String) -> Int {
  var count = 0
  for character in text.reversed() {
    guard character == "`" else { break }
    count += 1
  }
  return count
}

/// The marker column a list row reserves, shared by every sibling of one list
/// level so item text starts at one x. Ordered columns are sized to the widest
/// number of that sibling group (in monospaced digits); bullet columns are a
/// fixed one-glyph slot whose glyph varies by depth.
enum WorkMarkdownListMarkerColumn: Equatable {
  case bullet(depth: Int)
  case ordered(digits: Int)

  var cacheKey: String {
    switch self {
    case .bullet(let depth): return "b\(depth)"
    case .ordered(let digits): return "o\(digits)"
    }
  }
}

/// One rendered row of a (possibly nested) Markdown list.
///
/// Lists are stored flat, in reading order, rather than as a tree: a long list
/// must still split into bounded render blocks (`workMarkdownListItemsPerRenderBlock`),
/// and a flat row carries everything it needs to draw itself — the marker
/// columns of its ancestors (for indentation that lines up exactly under each
/// parent's text) and its own column — no matter which chunk it lands in.
struct WorkMarkdownListItem: Equatable {
  enum Marker: Equatable {
    case bullet
    case ordered(Int)
    /// A continuation paragraph of the item above it at the same level: drawn
    /// aligned with that item's text, with no marker of its own.
    case continuation
  }

  let marker: Marker
  /// This row's own marker column (for a continuation, its owning item's).
  let column: WorkMarkdownListMarkerColumn
  /// Marker columns of the enclosing items, outermost first.
  let ancestors: [WorkMarkdownListMarkerColumn]
  let text: String

  var depth: Int { ancestors.count }

  /// The visible marker, or nil for a continuation row.
  var markerLabel: String? {
    switch marker {
    case .bullet: return workMarkdownBulletGlyph(depth: depth)
    case .ordered(let number): return "\(number)."
    case .continuation: return nil
    }
  }

  var cacheKey: String {
    let markerKey: String
    switch marker {
    case .bullet: markerKey = "-"
    case .ordered(let number): markerKey = "\(number)."
    case .continuation: markerKey = "+"
    }
    let path = (ancestors + [column]).map(\.cacheKey).joined(separator: ",")
    return "\(path)\u{001D}\(markerKey)\u{001D}\(text)"
  }
}

/// Bullet glyph for a nesting depth: filled and hollow discs, alternating.
/// (The small square U+25AA has no glyph in the system text font on iOS and
/// rendered as a missing-glyph box.)
func workMarkdownBulletGlyph(depth: Int) -> String {
  depth.isMultiple(of: 2) ? "\u{2022}" : "\u{25E6}"
}

/// Invisible text that sizes a marker column: the widest marker the column
/// can hold, so every sibling's text starts at the same x under Dynamic Type.
func workMarkdownListMarkerPlaceholder(_ column: WorkMarkdownListMarkerColumn) -> String {
  switch column {
  case .bullet: return "0"
  case .ordered(let digits): return String(repeating: "0", count: max(1, digits)) + "."
  }
}

enum WorkMarkdownBlockKind: Equatable {
  case paragraph(String)
  case heading(Int, String)
  /// A list run (ordered, unordered, or mixed when nested), flattened into
  /// rows. See `WorkMarkdownListItem`.
  case list([WorkMarkdownListItem])
  case blockquote([String])
  /// `alignments` holds one entry per header, read from the separator row
  /// (`:--`, `:-:`, `--:`); a table built in code may leave it empty.
  case table(headers: [String], rows: [[String]], alignments: [WorkMarkdownTableAlignment] = [])
  case code(language: String?, code: String)
  case rule
  /// `![caption](ade-proof://<artifactId>)` on its own line.
  case proofCitation(artifactId: String, caption: String)
  /// A ```proof-compare fence that names a before and an after artifact.
  case proofCompare(WorkProofCompare)

  var cacheKey: String {
    switch self {
    case .paragraph(let text):
      return "paragraph|\(text)"
    case .heading(let level, let text):
      return "heading|\(level)|\(text)"
    case .list(let items):
      return "list|\(items.map(\.cacheKey).joined(separator: "\u{001F}"))"
    case .blockquote(let lines):
      return "blockquote|\(lines.joined(separator: "\u{001F}"))"
    case .table(let headers, let rows, let alignments):
      let rowDigest = rows.map { $0.joined(separator: "\u{001F}") }.joined(separator: "\u{001E}")
      let alignmentDigest = alignments.map(\.rawValue).joined(separator: ",")
      return "table|\(headers.joined(separator: "\u{001F}"))|\(rowDigest)|\(alignmentDigest)"
    case .code(let language, let code):
      return "code|\(language ?? "")|\(code)"
    case .rule:
      return "rule"
    case .proofCitation(let artifactId, let caption):
      return "proofCitation|\(artifactId)|\(caption)"
    case .proofCompare(let compare):
      return "proofCompare|\(compare.before.artifactId)|\(compare.before.label)|\(compare.after.artifactId)|\(compare.after.label)|\(compare.caption)"
    }
  }

  /// Computes `workStableDigest(cacheKey)` in one streaming FNV-1a pass
  /// without allocating intermediate joined/interpolated strings.
  fileprivate func stableDigest() -> String {
    if case .rule = self {
      return workRuleBlockDigest
    }
    var hasher = WorkFNV1aHasher()
    switch self {
    case .paragraph(let text):
      hasher.combine(ascii: "paragraph|")
      hasher.combine(text)
    case .heading(let level, let text):
      hasher.combine(ascii: "heading|")
      hasher.combine(asciiDecimal: level)
      hasher.combine(byte: 0x7C)
      hasher.combine(text)
    case .list(let items):
      hasher.combine(ascii: "list|")
      for (index, item) in items.enumerated() {
        if index > 0 { hasher.combine(byte: 0x1F) }
        for (ancestorIndex, ancestor) in item.ancestors.enumerated() {
          if ancestorIndex > 0 { hasher.combine(byte: 0x2C) }
          hasher.combine(ancestor)
        }
        if !item.ancestors.isEmpty { hasher.combine(byte: 0x2C) }
        hasher.combine(item.column)
        hasher.combine(byte: 0x1D)
        switch item.marker {
        case .bullet:
          hasher.combine(byte: 0x2D)
        case .ordered(let number):
          hasher.combine(asciiDecimal: number)
          hasher.combine(byte: 0x2E)
        case .continuation:
          hasher.combine(byte: 0x2B)
        }
        hasher.combine(byte: 0x1D)
        hasher.combine(item.text)
      }
    case .blockquote(let lines):
      hasher.combine(ascii: "blockquote|")
      for (index, line) in lines.enumerated() {
        if index > 0 { hasher.combine(byte: 0x1F) }
        hasher.combine(line)
      }
    case .table(let headers, let rows, let alignments):
      hasher.combine(ascii: "table|")
      for (index, header) in headers.enumerated() {
        if index > 0 { hasher.combine(byte: 0x1F) }
        hasher.combine(header)
      }
      hasher.combine(byte: 0x7C)
      for (rowIndex, row) in rows.enumerated() {
        if rowIndex > 0 { hasher.combine(byte: 0x1E) }
        for (cellIndex, cell) in row.enumerated() {
          if cellIndex > 0 { hasher.combine(byte: 0x1F) }
          hasher.combine(cell)
        }
      }
      hasher.combine(byte: 0x7C)
      for (index, alignment) in alignments.enumerated() {
        if index > 0 { hasher.combine(byte: 0x2C) }
        hasher.combine(alignment.rawValue)
      }
    case .code(let language, let code):
      hasher.combine(ascii: "code|")
      if let language {
        hasher.combine(language)
      }
      hasher.combine(byte: 0x7C)
      hasher.combine(code)
    case .rule:
      return workRuleBlockDigest
    case .proofCitation(let artifactId, let caption):
      hasher.combine(ascii: "proofCitation|")
      hasher.combine(artifactId)
      hasher.combine(byte: 0x7C)
      hasher.combine(caption)
    case .proofCompare(let compare):
      hasher.combine(ascii: "proofCompare|")
      hasher.combine(compare.before.artifactId)
      hasher.combine(byte: 0x7C)
      hasher.combine(compare.before.label)
      hasher.combine(byte: 0x7C)
      hasher.combine(compare.after.artifactId)
      hasher.combine(byte: 0x7C)
      hasher.combine(compare.after.label)
      hasher.combine(byte: 0x7C)
      hasher.combine(compare.caption)
    }
    return hasher.finalizeHex()
  }
}

/// One side of a ```proof-compare block. Mirrors `ProofCompareSide` in
/// proofCitation.ts.
struct WorkProofCompareSide: Equatable {
  let artifactId: String
  let label: String
}

struct WorkProofCompare: Equatable {
  let before: WorkProofCompareSide
  let after: WorkProofCompareSide
  let caption: String
}

let workProofCompareFenceLanguage = "proof-compare"

private let workProofArtifactIdPattern = try! NSRegularExpression(pattern: "^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$")
private let workProofCitationLinePattern = try! NSRegularExpression(
  pattern: #"^!\[([^\]]*)\]\(\s*<?ade-proof:/{0,2}([^/?#\s>)]+)/?>?\s*\)$"#,
  options: [.caseInsensitive]
)

private func workIsProofArtifactId(_ value: String) -> Bool {
  workProofArtifactIdPattern.firstMatch(in: value, range: NSRange(value.startIndex..., in: value)) != nil
}

/// The artifact id an `ade-proof://<id>` token names, or a bare id.
func workProofArtifactId(fromToken token: String) -> String? {
  var value = token.trimmingCharacters(in: .whitespaces)
  if value.lowercased().hasPrefix("ade-proof:") {
    value = String(value.dropFirst("ade-proof:".count))
    while value.hasPrefix("/") { value.removeFirst() }
    while value.hasSuffix("/") { value.removeLast() }
  }
  let decoded = value.removingPercentEncoding ?? value
  return workIsProofArtifactId(decoded) ? decoded : nil
}

/// A line that is only a proof citation: `![caption](ade-proof://<id>)`.
func workProofCitation(fromLine line: String) -> (artifactId: String, caption: String)? {
  let trimmed = line.trimmingCharacters(in: .whitespaces)
  guard trimmed.hasPrefix("!["),
        let match = workProofCitationLinePattern.firstMatch(in: trimmed, range: NSRange(trimmed.startIndex..., in: trimmed)),
        let captionRange = Range(match.range(at: 1), in: trimmed),
        let idRange = Range(match.range(at: 2), in: trimmed),
        let artifactId = workProofArtifactId(fromToken: String(trimmed[idRange]))
  else { return nil }
  return (artifactId, String(trimmed[captionRange]).trimmingCharacters(in: .whitespaces))
}

/// Reads a ```proof-compare body. Nil unless both sides name an id, so a
/// half-written block renders as the code it is.
func workParseProofCompare(_ code: String) -> WorkProofCompare? {
  var before: WorkProofCompareSide?
  var after: WorkProofCompareSide?
  var caption = ""
  for rawLine in code.split(separator: "\n", omittingEmptySubsequences: false) {
    let line = rawLine.trimmingCharacters(in: .whitespaces)
    guard let colon = line.firstIndex(of: ":") else { continue }
    let key = line[..<colon].trimmingCharacters(in: .whitespaces).lowercased()
    let rest = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
    if key == "caption" {
      caption = rest
      continue
    }
    guard key == "before" || key == "after" else { continue }
    var words = rest.split(separator: " ", omittingEmptySubsequences: true).map(String.init)
    guard let token = words.first, let artifactId = workProofArtifactId(fromToken: token) else { continue }
    words.removeFirst()
    var label = words.joined(separator: " ")
    while let first = label.first, "-–—:|".contains(first) {
      label.removeFirst()
      label = label.trimmingCharacters(in: .whitespaces)
    }
    let side = WorkProofCompareSide(artifactId: artifactId, label: label)
    if key == "before" { before = side } else { after = side }
  }
  guard let before, let after else { return nil }
  return WorkProofCompare(before: before, after: after, caption: caption)
}

struct WorkMarkdownBlock: Identifiable, Equatable {
  /// Position-stable within its message: `markdown-block-<index>`.
  ///
  /// Deliberately NOT content-derived. The id used to carry a digest of the
  /// block's text, so every streaming delta and every "Show more" step handed
  /// the `LazyVStack` a brand-new identity for a row that was still the same
  /// row — destroying reuse and re-creating the whole subtree instead of
  /// updating it. Content changes are detected through `digest` / `kind`.
  let id: String
  let kind: WorkMarkdownBlockKind
  /// Digest of `kind.cacheKey`, computed once at parse time. Change detection
  /// (Equatable, presentation signatures) reads this instead of rebuilding and
  /// re-hashing the block's full text on every refresh.
  let digest: String

  init(id: String, kind: WorkMarkdownBlockKind, digest: String? = nil) {
    self.id = id
    self.kind = kind
    self.digest = digest ?? kind.stableDigest()
  }
}

/// `digest` is `workStableDigest(markdown)` when the caller already has it
/// (the fold stamps it on finished messages); it saves hashing the whole text
/// on every presentation build.
func parseMarkdownBlocks(_ markdown: String, digest: String? = nil) -> [WorkMarkdownBlock] {
  let key = (digest ?? workStableDigest(markdown)) as NSString
  if let cached = workMarkdownBlocksCache.object(forKey: key) {
    return cached.value
  }

  let parsed = parseMarkdownBlocksInternal(markdown)
  workMarkdownBlocksCache.setObject(
    WorkMarkdownBlocksCacheBox(parsed),
    forKey: key,
    cost: max(1, markdown.utf8.count * 2)
  )
  return parsed
}

/// Block parsing for the actively-streaming assistant preview.
///
/// The caller deliberately supplies only the bounded head/tail slice that can
/// be rendered in the transcript. Re-scanning that slice is predictable and
/// safe; attempting to find a stable boundary in the growing authoritative
/// response added a second full-text scan and copied a prefix on every delta,
/// while tail slices can change their boundary as the response grows. Keep a
/// tiny per-message cache for repeated SwiftUI evaluations, and let the normal
/// parser remain the single source of truth for block identities.
func parseMarkdownBlocksForStreaming(_ markdown: String, cacheKey: String) -> [WorkMarkdownBlock] {
  parseMarkdownBlocksForStreaming(markdown, cacheKey: cacheKey, appendOnly: true)
}

/// Append-only variant used by the live assistant tail.
///
/// Two O(delta) fast paths avoid rescanning the full growing message on every
/// token batch while remaining 100% identical to `parseMarkdownBlocksInternal`:
/// 1. Single-paragraph plain prose (no line breaks or Markdown punctuation)
///    appends directly onto the last bounded prose row.
/// 2. Multi-block Markdown freezes all settled leading blocks up to the last
///    immutable block boundary (closed fence, heading, rule, citation,
///    blockquote, table, list, or paragraph terminated by a finalized line)
///    and parses ONLY the active tail slice, preserving exact block IDs and
///    precomputed digests.
///
/// The prefix guard is required because transport de-duplication can rewrite a
/// message under the same cache key; any rewrite falls back to a full parse.
func parseMarkdownBlocksForStreaming(
  _ markdown: String,
  cacheKey: String,
  appendOnly: Bool
) -> [WorkMarkdownBlock] {
  enum LookupOutcome {
    case hit([WorkMarkdownBlock])
    case incremental(
      settledBoundaryUTF8Count: Int,
      settledBlockCount: Int,
      generation: UInt64,
      purgeGeneration: UInt64
    )
    case fullParse(generation: UInt64?, purgeGeneration: UInt64)
  }

  let markdownUTF8Count = markdown.utf8.count
  let outcome: LookupOutcome = workStreamingMarkdownCache.withLock { cache in
    let purgeGeneration = cache.purgeGeneration
    guard let entry = cache.entryUnlocked(forKey: cacheKey) else {
      return .fullParse(generation: nil, purgeGeneration: purgeGeneration)
    }
    if entry.appendBoundaryUTF8Count == markdownUTF8Count,
       workString(markdown, equalsUTF8: entry.fullText)
    {
      return .hit(entry.blocks)
    }
    if appendOnly,
       markdownUTF8Count > entry.appendBoundaryUTF8Count,
       workString(markdown, hasUTF8Prefix: entry.fullText)
    {
      if entry.isPlainProse,
         let appended = workStreamingAppendText(
           from: markdown,
           afterUTF8Count: entry.appendBoundaryUTF8Count
         )
      {
        var blocks: [WorkMarkdownBlock] = []
        swap(&blocks, &entry.blocks)
        workAppendPlainProseInPlace(
          &blocks,
          replacingTrailingWhitespace: entry.trailingWhitespace,
          appendedText: entry.trailingWhitespace + appended
        )
        entry.fullText = markdown
        entry.blocks = blocks
        entry.appendBoundaryUTF8Count = markdownUTF8Count
        entry.trailingWhitespace = workTrailingWhitespace(in: markdown)
        entry.generation = cache.nextGenerationUnlocked()
        return .hit(blocks)
      }
      // Multi-block streaming fast path: reuse all frozen leading blocks and parse
      // only the active tail starting at `settledBoundaryUTF8Count`. Requires the
      // entire previous `fullText` to match byte-for-byte as a prefix so rewrites
      // that change the lookahead establishing the cut (e.g. indenting a line after
      // a list) always fall back to a full parse.
      if entry.settledBoundaryUTF8Count > 0 {
        return .incremental(
          settledBoundaryUTF8Count: entry.settledBoundaryUTF8Count,
          settledBlockCount: entry.settledBlockCount,
          generation: entry.generation,
          purgeGeneration: purgeGeneration
        )
      }
    }
    return .fullParse(generation: entry.generation, purgeGeneration: purgeGeneration)
  }

  let expectedGeneration: UInt64?
  let capturedPurgeGeneration: UInt64
  switch outcome {
  case .hit(let blocks):
    return blocks
  case .incremental(
    let settledBoundaryUTF8Count,
    let settledBlockCount,
    let generation,
    let purgeGeneration
  ):
    expectedGeneration = generation
    capturedPurgeGeneration = purgeGeneration
    let tailStart = markdown.utf8.index(
      markdown.utf8.startIndex,
      offsetBy: settledBoundaryUTF8Count
    )
    let tailParsed = parseMarkdownBlocksIncremental(
      markdown[tailStart...],
      baseBlockIndex: settledBlockCount
    )
    let committed: [WorkMarkdownBlock]? = workStreamingMarkdownCache.withLock { cache in
      guard cache.purgeGeneration == capturedPurgeGeneration,
            let entry = cache.entryUnlocked(forKey: cacheKey),
            entry.generation == generation
      else { return nil }
      var combined: [WorkMarkdownBlock] = []
      swap(&combined, &entry.blocks)
      if combined.count > settledBlockCount {
        combined.removeLast(combined.count - settledBlockCount)
      }
      combined.append(contentsOf: tailParsed.blocks)
      entry.fullText = markdown
      entry.blocks = combined
      entry.isPlainProse = false
      entry.trailingWhitespace = ""
      entry.appendBoundaryUTF8Count = markdownUTF8Count
      entry.settledBlockCount = settledBlockCount + tailParsed.settledBlockCount
      entry.settledBoundaryUTF8Count = settledBoundaryUTF8Count + tailParsed.settledUTF8Length
      entry.generation = cache.nextGenerationUnlocked()
      return combined
    }
    if let committed {
      return committed
    }
  case .fullParse(let generation, let purgeGeneration):
    expectedGeneration = generation
    capturedPurgeGeneration = purgeGeneration
  }

  let parsed = parseMarkdownBlocksIncremental(markdown[...], baseBlockIndex: 0)
  let blocks = parsed.blocks
  let isPlainProse = parsed.settledUTF8Length == 0 && workIsPlainProse(markdown, blocks: blocks)
  let trailingWhitespace = parsed.settledUTF8Length == 0 ? workTrailingWhitespace(in: markdown) : ""
  workStreamingMarkdownCache.withLock { cache in
    // A rewrite or restarted stream may be shorter. Only a concurrent
    // update to this entry, eviction or a purge invalidates the write.
    guard cache.purgeGeneration == capturedPurgeGeneration else { return }
    let existing = cache.entryUnlocked(forKey: cacheKey)
    guard existing?.generation == expectedGeneration else { return }
    let generation = cache.nextGenerationUnlocked()
    if let existing {
      existing.fullText = markdown
      existing.blocks = blocks
      existing.isPlainProse = isPlainProse
      existing.trailingWhitespace = trailingWhitespace
      existing.appendBoundaryUTF8Count = markdownUTF8Count
      existing.settledBlockCount = parsed.settledBlockCount
      existing.settledBoundaryUTF8Count = parsed.settledUTF8Length
      existing.generation = generation
    } else {
      cache.storeUnlocked(
        WorkStreamingMarkdownEntry(
          fullText: markdown,
          blocks: blocks,
          isPlainProse: isPlainProse,
          trailingWhitespace: trailingWhitespace,
          settledBlockCount: parsed.settledBlockCount,
          settledBoundaryUTF8Count: parsed.settledUTF8Length,
          generation: generation
        ),
        forKey: cacheKey
      )
    }
  }
  return blocks
}

/// Fast byte-exact UTF-8 equality check (stricter than Unicode-normalized `==`,
/// so canonical-equivalent strings with distinct UTF-8 bytes never share a
/// byte-derived block digest).
private func workString(_ lhs: String, equalsUTF8 rhs: String) -> Bool {
  lhs.utf8.count == rhs.utf8.count && workString(lhs, hasUTF8Prefix: rhs)
}

/// Fast byte-exact UTF-8 prefix check. Stricter than Unicode-normalized
/// `String.hasPrefix`, which is ideal for cache validation: any byte rewrite
/// falls back safely to a full parse, while normal appends hit SIMD `memcmp`.
private func workString(_ string: String, hasUTF8Prefix prefix: String) -> Bool {
  let prefixCount = prefix.utf8.count
  guard string.utf8.count >= prefixCount else { return false }
  if prefixCount == 0 { return true }
  if let fastResult = string.utf8.withContiguousStorageIfAvailable({ haystack -> Bool? in
    prefix.utf8.withContiguousStorageIfAvailable { needle in
      guard haystack.count >= needle.count,
            let hBase = haystack.baseAddress,
            let nBase = needle.baseAddress
      else { return false }
      return memcmp(hBase, nBase, needle.count) == 0
    }
  }) ?? nil {
    return fastResult
  }
  return string.utf8.prefix(prefixCount).elementsEqual(prefix.utf8)
}

/// The append-only fast path is deliberately narrower than Markdown parsing:
/// one paragraph, no line breaks, and no punctuation that can change block or
/// inline interpretation. A cache hit is therefore safe to update by replacing
/// only the last bounded prose row; headings, lists, links, tables, and fences
/// all use `parseMarkdownBlocksInternal` instead.
private let workPlainProseMarkdownPunctuation: Set<Character> = [
  "#", "*", "_", "`", "[", "]", "|", ">", "~", "\\", "<",
]

private func workIsPlainProse(_ text: String, blocks: [WorkMarkdownBlock]) -> Bool {
  guard !text.isEmpty,
        !text.contains(where: { $0 == "\n" || $0 == "\r" }),
        !blocks.isEmpty,
        blocks.allSatisfy({
          if case .paragraph = $0.kind { return true }
          return false
        })
  else { return false }

  return workHasPlainProseCharacters(text)
}

private func workHasPlainProseCharacters(_ text: String) -> Bool {
  let markerText = text.drop { $0.isWhitespace }
  if markerText.hasPrefix("#") || markerText.hasPrefix(">") || markerText.hasPrefix("-") || markerText.hasPrefix("+") {
    return false
  }
  if markerText.first?.isNumber == true {
    var index = markerText.startIndex
    while index < markerText.endIndex, markerText[index].isNumber {
      index = markerText.index(after: index)
    }
    // A streaming delta can leave an ordered-list marker split across
    // updates: `"1"` then `". item"`, or `"1."` then `" item"`. Do not
    // cache either partial marker as settled prose, otherwise the append
    // fast path cannot recover the ordered-list block that the full parser
    // would produce.
    if index == markerText.endIndex {
      return false
    }
    if index < markerText.endIndex, markerText[index] == "." {
      let afterDot = markerText.index(after: index)
      if afterDot == markerText.endIndex || markerText[afterDot].isWhitespace {
        return false
      }
    }
  }

  // These characters are enough to enter a Markdown construct in the parser
  // or in AttributedString's inline parser. Being conservative is important:
  // a false negative only takes the existing safe path, while a false positive
  // could change a block's kind or text.
  return !text.contains(where: { workPlainProseMarkdownPunctuation.contains($0) })
}

private func workTrailingWhitespace(in text: String) -> String {
  var start = text.endIndex
  while start > text.startIndex {
    let previous = text.index(before: start)
    guard text[previous].isWhitespace else { break }
    start = previous
  }
  return String(text[start...])
}

private func workStreamingAppendText(
  from markdown: String,
  afterUTF8Count appendBoundaryUTF8Count: Int
) -> String? {
  guard markdown.utf8.count > appendBoundaryUTF8Count else { return nil }
  let start = markdown.utf8.index(
    markdown.utf8.startIndex,
    offsetBy: appendBoundaryUTF8Count
  )
  let appended = String(markdown[start...])
  guard workHasPlainProseCharacters(appended),
        !appended.contains(where: { $0 == "\n" || $0 == "\r" }) else { return nil }
  return appended
}

private func workAppendPlainProseInPlace(
  _ blocks: inout [WorkMarkdownBlock],
  replacingTrailingWhitespace: String,
  appendedText: String
) {
  guard !appendedText.isEmpty,
        let last = blocks.last,
        case .paragraph(let lastText) = last.kind
  else { return }

  let baseCount = blocks.count - 1
  let settledLastText: String
  if !replacingTrailingWhitespace.isEmpty,
     lastText.hasSuffix(replacingTrailingWhitespace) {
    settledLastText = String(lastText.dropLast(replacingTrailingWhitespace.count))
  } else {
    settledLastText = lastText
  }
  // The canonical parser trims paragraph-edge whitespace. Keep source
  // whitespace in the cache as the next token's append boundary, but do not
  // render it while it is still trailing. Interior spaces remain lossless.
  let candidate = settledLastText + appendedText
  let trailingWhitespace = workTrailingWhitespace(in: candidate)
  let renderedCandidate = trailingWhitespace.isEmpty
    ? candidate
    : String(candidate.dropLast(trailingWhitespace.count))
  let replacement = workBoundedProseChunks(renderedCandidate)
  blocks.removeLast()
  if replacement.count > 1 {
    blocks.reserveCapacity(baseCount + replacement.count)
  }
  for (offset, chunk) in replacement.enumerated() {
    blocks.append(WorkMarkdownBlock(
      id: "markdown-block-\(baseCount + offset)",
      kind: .paragraph(chunk)
    ))
  }
}

/// Most characters a single rendered prose row may carry.
///
/// This is a layout budget, not a reading one. The transcript is a `LazyVStack`,
/// which estimates the height of every row it has not realized from the ones it
/// has. A row that is many screens tall poisons that estimate: placing the
/// stack with it realizes a different set of rows, the new set has a different
/// average height, the new average moves the estimate, and the moved estimate
/// changes the placement again. With one ordinary-sized row among giants the
/// two never agree, so the view graph re-runs on every run-loop pass forever —
/// the main thread pinned at 100%, the transcript frozen mid-turn, and no way
/// out except leaving the chat.
///
/// An agent that formats its prose normally never reaches this: blank lines
/// already end a paragraph. It is the unbroken wall of text — a long numbered
/// answer written as one paragraph — that produces the outlier, and that is
/// exactly the shape a streaming turn grows into.
///
/// 1,600 characters is roughly a screenful of prose on an iPhone, so a split
/// reads as the paragraph break the text was missing. The budget is counted in
/// characters, not bytes, because row height follows glyphs.
let workMarkdownProseRowCharacterLimit = 1_600

/// Maximum list items in one rendered markdown block.
///
/// A list is itself a SwiftUI `VStack` inside the transcript's lazy stack. A
/// long numbered answer can therefore bypass the prose-row character budget
/// and create one multi-screen child row, bringing back the lazy-placement
/// feedback loop that the prose splitter prevents. Keeping the block to a
/// small, predictable number of items preserves the list's reading order while
/// giving the outer transcript several normal-sized rows to estimate.
let workMarkdownListItemsPerRenderBlock = 16

/// Splits a list into bounded render blocks without dropping or reordering
/// rows. Every row carries its own marker and indentation, so a chunk may
/// begin anywhere — even among the children of an item in the previous chunk.
func workBoundedListItemChunks<Item>(
  _ items: [Item],
  limit: Int = workMarkdownListItemsPerRenderBlock
) -> [[Item]] {
  guard !items.isEmpty else { return [] }
  guard limit > 0, items.count > limit else { return [items] }

  var chunks: [[Item]] = []
  chunks.reserveCapacity((items.count + limit - 1) / limit)
  var offset = 0
  while offset < items.count {
    let end = min(offset + limit, items.count)
    chunks.append(Array(items[offset..<end]))
    offset = end
  }
  return chunks
}

/// Splits one oversized paragraph into rows of comparable height.
///
/// Every cut is decided from the front, out of text that is already present, so
/// a paragraph that is still streaming keeps every chunk but its last
/// byte-identical from delta to delta: same text, same digest, same
/// `markdown-block-<n>` id, and a hit in `markdownAttributedString`'s cache
/// instead of a fresh `AttributedString(markdown:)` per row per delta. Only the
/// last chunk changes, and the number of chunks only ever grows.
///
/// A cut never lands inside an inline span, because a row that renders a stray
/// `**` is worse than a row that is too tall. That rule is applied to each cut
/// on its own rather than to the split as a whole — an unclosed `` ` `` in the
/// tail the agent is still typing must not retract cuts already made ahead of
/// it. Retracting them collapses the paragraph back to a single block and
/// restores it a few tokens later, renumbering every block in the message
/// twice, which is the churn this split exists to remove.
func workBoundedProseChunks(
  _ text: String,
  limit: Int = workMarkdownProseRowCharacterLimit
) -> [String] {
  // A string's UTF-8 count is never below its character count, so this lets
  // through everything that could exceed the budget and nothing that cannot,
  // without paying for grapheme breaking on the short paragraphs that are the
  // overwhelming majority.
  guard limit > 1, text.utf8.count > limit else { return [text] }

  var chunks: [String] = []
  var start = text.startIndex
  while let ceiling = text.index(start, offsetBy: limit, limitedBy: text.endIndex) {
    // Never cut in the first half of the budget: a paragraph made of one
    // enormous unbroken token would otherwise be shredded into slivers.
    let floor = text.index(start, offsetBy: limit / 2, limitedBy: ceiling) ?? ceiling
    guard let cut = workProseChunkCut(in: text, from: start, floor: floor, ceiling: ceiling) else {
      break
    }
    // Keep the delimiter in the chunk that owns it. `appendParagraph` has
    // already trimmed the paragraph's outer whitespace; trimming each piece
    // here would silently drop the separator between two rendered rows and
    // would make this helper impossible to reason about as a lossless split.
    let chunk = String(text[start..<cut])
    if !chunk.isEmpty { chunks.append(chunk) }
    start = cut
  }

  guard !chunks.isEmpty else { return [text] }
  let remainder = String(text[start...])
  if !remainder.isEmpty { chunks.append(remainder) }
  return chunks.count > 1 ? chunks : [text]
}

/// Where the chunk beginning at `start` ends, or nil when the rest of the text
/// has to stay in one piece.
///
/// One forward pass carries the inline-markup state, so asking whether a
/// candidate boundary is balanced costs nothing per candidate. Preference
/// inside the budget window matches a reader's: end of a line, then end of a
/// sentence, then any word gap — the last one that fits, so rows stay full.
///
/// Failing all three, the cut goes at the budget's own edge. Prose with no word
/// gap in an entire 800-character window is either a script that does not
/// separate words — Japanese, Chinese, Thai — or a pasted blob, and both break
/// between characters anyway. Without this the budget would apply to English
/// and to nothing else.
///
/// The edge is only usable while the markup there is balanced. When it is not,
/// the text is inside a span that has not closed yet, so the scan keeps going
/// past the budget and takes the FIRST balanced boundary after it: appends can
/// only add boundaries later than that one, so the cut settles the moment it is
/// chosen. An incomplete link destination is the exception: if input ends
/// while that destination is still open, the hard edge bounds the malformed
/// row rather than allowing it to grow without limit. A valid long destination
/// still waits for its closing boundary.
private func workProseChunkCut(
  in text: String,
  from start: String.Index,
  floor: String.Index,
  ceiling: String.Index
) -> String.Index? {
  var markup = WorkInlineMarkupBalance()
  var sentenceEnd: String.Index?
  var wordGap: String.Index?
  var budgetEdge: String.Index?
  var overflow: String.Index?
  var hardLinkDestinationEdge: String.Index?

  var index = start
  var previous: Character?
  while index < text.endIndex {
    let character = text[index]
    let boundary = text.index(after: index)
    let next = boundary < text.endIndex ? text[boundary] : nil
    markup.consume(character, previous: previous, next: next)

    if boundary <= ceiling {
      if boundary == ceiling, markup.isBalanced {
        budgetEdge = boundary
      }
      if boundary == ceiling, markup.hasOpenLinkDestination {
        hardLinkDestinationEdge = boundary
      }
      if character == " " || character == "\n", markup.isBalanced, boundary >= floor {
        wordGap = boundary
        if character == "\n" || previous == "." || previous == "!" || previous == "?" {
          sentenceEnd = boundary
        }
      }
    } else {
      if markup.hasOpenLinkDestination, hardLinkDestinationEdge == nil {
        // The link destination may begin just after the frozen budget edge
        // (for example, `[` is inside the window but `](` is not). Remember
        // the edge as soon as that malformed destination becomes observable;
        // otherwise an unfinished link can grow without a bounded row.
        hardLinkDestinationEdge = ceiling
      }
      // Everything past the budget is a last resort, and reading any of it
      // would tie this cut to text that has not finished arriving. Stop as soon
      // as the frozen window has answered.
      if sentenceEnd != nil || wordGap != nil || budgetEdge != nil { break }
      if character == " " || character == "\n", markup.isBalanced {
        overflow = boundary
        break
      }
    }

    previous = character
    index = boundary
  }
  let hardCut = markup.hasOpenLinkDestination ? hardLinkDestinationEdge : nil
  return sentenceEnd ?? wordGap ?? budgetEdge ?? overflow ?? hardCut
}

/// Running parity of the inline delimiters a cut must not land between.
///
/// Deliberately counting rather than parsing: the only question is "could this
/// position be inside a span", and an odd number of open delimiter runs answers
/// yes. Runs, not characters — `**bold**` is two delimiters, not four, and a
/// chunk carrying only the opening `**` has to read as odd.
///
/// Underscores are left out: they sit inside ordinary identifiers far more
/// often than they open emphasis, and counting them would refuse nearly every
/// cut.
private struct WorkInlineMarkupBalance {
  private var backtickRuns = 0
  private var emphasisRuns = 0
  private var brackets = 0
  private var linkDestinationDepth = 0
  private var linkDestinationPending = false
  private var linkDestinationAngleDelimited = false
  private var linkDestinationFirstCharacter = false
  private var linkDestinationEscapePending = false
  private var beforeEmphasisRun: Character?

  var isBalanced: Bool {
    backtickRuns.isMultiple(of: 2)
      && emphasisRuns.isMultiple(of: 2)
      && brackets == 0
      && linkDestinationDepth == 0
      && !linkDestinationPending
  }

  var hasOpenLinkDestination: Bool {
    linkDestinationDepth > 0
  }

  mutating func consume(_ character: Character, previous: Character?, next: Character?) {
    if linkDestinationDepth > 0 {
      if linkDestinationEscapePending {
        linkDestinationEscapePending = false
        return
      }
      if character == "\\" {
        linkDestinationEscapePending = true
        return
      }
      if linkDestinationFirstCharacter {
        linkDestinationFirstCharacter = false
        if character == "<" {
          linkDestinationAngleDelimited = true
          return
        }
      }
      if linkDestinationAngleDelimited {
        if character == ">" {
          linkDestinationDepth = 0
          linkDestinationAngleDelimited = false
        }
        return
      }
      if character == "(" {
        linkDestinationDepth += 1
      } else if character == ")" {
        linkDestinationDepth = max(0, linkDestinationDepth - 1)
      }
      return
    }
    if linkDestinationPending {
      if character == "(" {
        linkDestinationDepth = 1
        linkDestinationPending = false
        linkDestinationAngleDelimited = false
        linkDestinationFirstCharacter = true
        return
      }
      linkDestinationPending = false
    }

    switch character {
    case "`":
      if previous != "`" { backtickRuns += 1 }
    case "*":
      if previous != "*" { beforeEmphasisRun = previous }
      guard next != "*" else { break }
      // CommonMark's flanking rule, reduced to the part that matters here: a
      // run padded by whitespace on both sides opens nothing — "2 * 3" is
      // arithmetic. Counting it would leave the parity wrong for the entire
      // rest of the paragraph, and one stray asterisk would cost every later
      // cut, handing the transcript back the giant row.
      let opens = !(next?.isWhitespace ?? true)
      let closes = !(beforeEmphasisRun?.isWhitespace ?? true)
      if opens || closes { emphasisRuns += 1 }
    case "[":
      brackets += 1
    case "]":
      // A close with no open is malformed text, not a span. Clamping stops one
      // stray "]" from making every later boundary read as unbalanced.
      if brackets > 0 {
        brackets -= 1
        if brackets == 0 {
          // A link destination starts only when the next character is `(`;
          // keep this pending so nested parentheses in the URL cannot become
          // an accidental prose cut.
          linkDestinationPending = true
        }
      }
    default:
      break
    }
  }
}

private struct WorkIncrementalMarkdownParseResult {
  let blocks: [WorkMarkdownBlock]
  let settledBlockCount: Int
  let settledUTF8Length: Int
}

private struct WorkMarkdownSourceLine {
  let raw: Substring
  let trimmed: Substring
  let endUTF8Offset: Int
}

/// Zero-copy trim matching `CharacterSet.whitespaces` (`' '`, `'\t'`, and
/// Unicode `Zs` space separators) without bridging to Foundation `NSString`.
@inline(__always)
private func workTrimHorizontalWhitespace(_ text: Substring) -> Substring {
  let utf8 = text.utf8
  var start = utf8.startIndex
  var end = utf8.endIndex
  while start < end {
    let byte = utf8[start]
    if byte == 0x20 || byte == 0x09 {
      start = utf8.index(after: start)
    } else if byte < 0x80 {
      break
    } else {
      let scalar = text.unicodeScalars[start]
      if scalar.properties.generalCategory == .spaceSeparator {
        start = text.unicodeScalars.index(after: start)
      } else {
        break
      }
    }
  }
  while end > start {
    let prev = utf8.index(before: end)
    let byte = utf8[prev]
    if byte == 0x20 || byte == 0x09 {
      end = prev
    } else if byte < 0x80 {
      break
    } else {
      let scalarStart = text.unicodeScalars.index(before: end)
      let scalar = text.unicodeScalars[scalarStart]
      if scalar.properties.generalCategory == .spaceSeparator {
        end = scalarStart
      } else {
        break
      }
    }
  }
  return text[start..<end]
}

/// Zero-copy trim matching `CharacterSet.whitespacesAndNewlines` without
/// bridging to Foundation `NSString`.
@inline(__always)
private func workTrimWhitespaceAndNewlines(_ text: Substring) -> Substring {
  let utf8 = text.utf8
  var start = utf8.startIndex
  var end = utf8.endIndex
  while start < end {
    let byte = utf8[start]
    if byte == 0x20 || (byte >= 0x09 && byte <= 0x0D) {
      start = utf8.index(after: start)
    } else if byte < 0x80 {
      break
    } else {
      let scalar = text.unicodeScalars[start]
      if scalar.properties.isWhitespace {
        start = text.unicodeScalars.index(after: start)
      } else {
        break
      }
    }
  }
  while end > start {
    let prev = utf8.index(before: end)
    let byte = utf8[prev]
    if byte == 0x20 || (byte >= 0x09 && byte <= 0x0D) {
      end = prev
    } else if byte < 0x80 {
      break
    } else {
      let scalarStart = text.unicodeScalars.index(before: end)
      let scalar = text.unicodeScalars[scalarStart]
      if scalar.properties.isWhitespace {
        end = scalarStart
      } else {
        break
      }
    }
  }
  return text[start..<end]
}

@inline(__always)
private func workIsMarkdownRule(_ trimmed: Substring) -> Bool {
  guard trimmed.utf8.count == 3 else { return false }
  return trimmed == "---" || trimmed == "***" || trimmed == "___"
}

@inline(__always)
private func workDecimalDigitCount(_ value: Int) -> Int {
  if value == 0 { return 1 }
  var digits = value < 0 ? 1 : 0
  var mag = UInt64(value.magnitude)
  while mag > 0 {
    mag /= 10
    digits += 1
  }
  return digits
}

/// Splits `markdown` into zero-copy lines matching `replacingOccurrences(of: "\r\n", with: "\n")
/// .split(separator: "\n", omittingEmptySubsequences: false)` while recording
/// the exact UTF-8 byte offset right after each line's terminating `\n`.
private func workSplitMarkdownLinesWithUTF8Ends(
  _ markdown: Substring
) -> [WorkMarkdownSourceLine] {
  let utf8 = markdown.utf8
  var result: [WorkMarkdownSourceLine] = []
  result.reserveCapacity(max(4, utf8.count / 32 + 1))

  let baseStart = utf8.startIndex
  let usedFastPath = utf8.withContiguousStorageIfAvailable { buffer -> Bool in
    var lineStartOffset = 0
    var i = 0
    let count = buffer.count
    while i < count {
      if buffer[i] == 0x0A { // '\n'
        let contentEndOffset = (i > lineStartOffset && buffer[i - 1] == 0x0D) ? i - 1 : i
        let lineStart = utf8.index(baseStart, offsetBy: lineStartOffset)
        let contentEnd = utf8.index(baseStart, offsetBy: contentEndOffset)
        let raw = markdown[lineStart..<contentEnd]
        result.append(WorkMarkdownSourceLine(
          raw: raw,
          trimmed: workTrimHorizontalWhitespace(raw),
          endUTF8Offset: i + 1
        ))
        lineStartOffset = i + 1
      }
      i += 1
    }
    let lineStart = utf8.index(baseStart, offsetBy: lineStartOffset)
    let raw = markdown[lineStart..<utf8.endIndex]
    result.append(WorkMarkdownSourceLine(
      raw: raw,
      trimmed: workTrimHorizontalWhitespace(raw),
      endUTF8Offset: count
    ))
    return true
  }

  if usedFastPath == nil {
    var lineStart = baseStart
    var cursor = baseStart
    var byteOffset = 0
    while cursor < utf8.endIndex {
      let byte = utf8[cursor]
      let next = utf8.index(after: cursor)
      byteOffset += 1
      if byte == 0x0A { // '\n'
        var contentEnd = cursor
        if contentEnd > lineStart {
          let prev = utf8.index(before: contentEnd)
          if utf8[prev] == 0x0D { // '\r' in "\r\n"
            contentEnd = prev
          }
        }
        let raw = markdown[lineStart..<contentEnd]
        result.append(WorkMarkdownSourceLine(
          raw: raw,
          trimmed: workTrimHorizontalWhitespace(raw),
          endUTF8Offset: byteOffset
        ))
        lineStart = next
      }
      cursor = next
    }
    let raw = markdown[lineStart..<utf8.endIndex]
    result.append(WorkMarkdownSourceLine(
      raw: raw,
      trimmed: workTrimHorizontalWhitespace(raw),
      endUTF8Offset: byteOffset
    ))
  }

  return result
}

private func parseMarkdownBlocksInternal(_ markdown: String) -> [WorkMarkdownBlock] {
  parseMarkdownBlocksIncremental(markdown[...], baseBlockIndex: 0).blocks
}

private func parseMarkdownBlocksIncremental(
  _ markdown: Substring,
  baseBlockIndex: Int
) -> WorkIncrementalMarkdownParseResult {
  let lines = workSplitMarkdownLinesWithUTF8Ends(markdown)
  let lastLineIndex = lines.count - 1
  var index = 0
  var blocks: [WorkMarkdownBlock] = []
  var settledBlockCount = 0
  var settledUTF8Length = 0
  var stillSettling = true

  func appendBlock(_ kind: WorkMarkdownBlockKind) {
    blocks.append(WorkMarkdownBlock(id: "markdown-block-\(baseBlockIndex + blocks.count)", kind: kind))
  }

  func appendParagraphText(_ raw: Substring) {
    let trimmedText = workTrimWhitespaceAndNewlines(raw)
    if !trimmedText.isEmpty {
      // One paragraph can still become several rows: see
      // `workBoundedProseChunks` for why a single multi-screen row is not
      // something the transcript's `LazyVStack` can survive.
      for chunk in workBoundedProseChunks(String(trimmedText)) {
        appendBlock(.paragraph(chunk))
      }
    }
  }

  func appendParagraphRange(_ range: Range<Int>) {
    let count = range.count
    guard count > 0 else { return }
    if count == 1 {
      appendParagraphText(lines[range.lowerBound].raw)
      return
    }
    var joined = ""
    var totalUTF8 = count - 1
    for i in range {
      totalUTF8 += lines[i].raw.utf8.count
    }
    joined.reserveCapacity(totalUTF8)
    for i in range {
      if i > range.lowerBound { joined.append("\n") }
      joined.append(contentsOf: lines[i].raw)
    }
    let trimmedText = workTrimWhitespaceAndNewlines(joined[...])
    guard !trimmedText.isEmpty else { return }
    let text = trimmedText.startIndex == joined.startIndex && trimmedText.endIndex == joined.endIndex
      ? joined
      : String(trimmedText)
    for chunk in workBoundedProseChunks(text) {
      appendBlock(.paragraph(chunk))
    }
  }

  func appendListBlocks(_ items: [WorkMarkdownListItem]) {
    for chunk in workBoundedListItemChunks(items) {
      appendBlock(.list(chunk))
    }
  }

  while index < lines.count {
    let startLine = index
    let trimmed = lines[index].trimmed

    if trimmed.isEmpty {
      index += 1
      if stillSettling && startLine < lastLineIndex {
        settledBlockCount = blocks.count
        settledUTF8Length = lines[startLine].endUTF8Offset
      } else {
        stillSettling = false
      }
      continue
    }

    let firstByte = trimmed.utf8[trimmed.utf8.startIndex]

    if firstByte == 0x60, trimmed.hasPrefix("```") {
      let language = workTrimWhitespaceAndNewlines(trimmed.dropFirst(3))
      index += 1
      let codeStart = index
      while index < lines.count,
            !(lines[index].trimmed.utf8.first == 0x60 && lines[index].trimmed.hasPrefix("```"))
      {
        index += 1
      }
      let codeEnd = index
      var closingLineIndex: Int? = nil
      if index < lines.count {
        closingLineIndex = index
        index += 1
      }
      let code: String
      let codeLineCount = codeEnd - codeStart
      if codeLineCount == 0 {
        code = ""
      } else if codeLineCount == 1 {
        code = String(lines[codeStart].raw)
      } else {
        var joined = ""
        var totalUTF8 = codeLineCount - 1
        for i in codeStart..<codeEnd {
          totalUTF8 += lines[i].raw.utf8.count
        }
        joined.reserveCapacity(totalUTF8)
        for i in codeStart..<codeEnd {
          if i > codeStart { joined.append("\n") }
          joined.append(contentsOf: lines[i].raw)
        }
        code = joined
      }
      if language.utf8.count == workProofCompareFenceLanguage.utf8.count,
         language.lowercased() == workProofCompareFenceLanguage,
         let compare = workParseProofCompare(code)
      {
        appendBlock(.proofCompare(compare))
      } else {
        appendBlock(.code(language: language.isEmpty ? nil : String(language), code: code))
      }
      if stillSettling, let closeLine = closingLineIndex, closeLine < lastLineIndex {
        settledBlockCount = blocks.count
        settledUTF8Length = lines[closeLine].endUTF8Offset
      } else {
        stillSettling = false
      }
      continue
    }

    if firstByte == 0x21, trimmed.hasPrefix("!["), let citation = workProofCitation(fromLine: String(trimmed)) {
      appendBlock(.proofCitation(artifactId: citation.artifactId, caption: citation.caption))
      index += 1
      if stillSettling && startLine < lastLineIndex {
        settledBlockCount = blocks.count
        settledUTF8Length = lines[startLine].endUTF8Offset
      } else {
        stillSettling = false
      }
      continue
    }

    if firstByte == 0x23,
       let heading = trimmed.firstIndex(where: { $0 != "#" }),
       heading > trimmed.startIndex
    {
      let level = trimmed.utf8.distance(from: trimmed.startIndex, to: heading)
      let text = String(workTrimHorizontalWhitespace(trimmed[heading...]))
      appendBlock(.heading(level, text))
      index += 1
      if stillSettling && startLine < lastLineIndex {
        settledBlockCount = blocks.count
        settledUTF8Length = lines[startLine].endUTF8Offset
      } else {
        stillSettling = false
      }
      continue
    }

    if workIsMarkdownRule(trimmed) {
      appendBlock(.rule)
      index += 1
      if stillSettling && startLine < lastLineIndex {
        settledBlockCount = blocks.count
        settledUTF8Length = lines[startLine].endUTF8Offset
      } else {
        stillSettling = false
      }
      continue
    }

    if firstByte == 0x3E, trimmed.hasPrefix(">") {
      var quoteLines: [String] = []
      while index < lines.count {
        let value = lines[index].trimmed
        guard value.utf8.first == 0x3E, value.hasPrefix(">") else { break }
        quoteLines.append(String(workTrimHorizontalWhitespace(value.dropFirst())))
        index += 1
      }
      appendBlock(.blockquote(quoteLines))
      if stillSettling && index < lastLineIndex && index > startLine {
        settledBlockCount = blocks.count
        settledUTF8Length = lines[index - 1].endUTF8Offset
      } else {
        stillSettling = false
      }
      continue
    }

    if workIsMarkdownTableHeader(lines: lines, index: index) {
      let headers = splitMarkdownTableRow(lines[index].raw)
      let alignments = workMarkdownTableAlignments(
        separatorRow: String(lines[index + 1].raw),
        columnCount: headers.count
      )
      index += 2
      var rows: [[String]] = []
      while index < lines.count,
            lines[index].raw.utf8.contains(0x7C),
            lines[index].raw.contains("|")
      {
        rows.append(splitMarkdownTableRow(lines[index].raw))
        index += 1
      }
      appendBlock(.table(headers: headers, rows: rows, alignments: alignments))
      if stillSettling && index < lastLineIndex && index > startLine {
        settledBlockCount = blocks.count
        settledUTF8Length = lines[index - 1].endUTF8Offset
      } else {
        stillSettling = false
      }
      continue
    }

    if let firstListItem = workParseMarkdownListLineItem(trimmed) {
      let list = workParseMarkdownListRun(
        startingAt: index,
        in: lines,
        firstItem: firstListItem
      )
      if list.items.count == 1,
         case .ordered = list.items[0].marker,
         trimmed.utf8.count > workMarkdownProseRowCharacterLimit,
         workLooksLikeInlineNumberedProse(String(trimmed)) {
        // A model sometimes emits a numbered narrative on one physical line:
        // `1. First sentence. 2. Second sentence.` Markdown sees that as one
        // ordered-list item, but rendering it as one item recreates the giant
        // LazyVStack row this parser bounds for prose. Preserve the source
        // markers and let the prose splitter turn it into stable rows.
        appendParagraphText(trimmed)
      } else {
        appendListBlocks(list.items)
      }
      index = list.nextIndex
      if stillSettling && index < lastLineIndex && index > startLine {
        var terminatorSettled = !lines[index].trimmed.isEmpty
        if !terminatorSettled {
          var probe = index + 1
          while probe < lines.count, lines[probe].trimmed.isEmpty {
            probe += 1
          }
          // A list run can continue across blank lines if followed by an
          // indented item/continuation; settle only once the non-empty line
          // that proved the list ended is itself already terminated by `\n`.
          terminatorSettled = probe < lastLineIndex
        }
        if terminatorSettled {
          settledBlockCount = blocks.count
          settledUTF8Length = lines[index - 1].endUTF8Offset
        } else {
          stillSettling = false
        }
      } else {
        stillSettling = false
      }
      continue
    }

    // `lines[startLine]` already failed every non-paragraph block check above,
    // so it belongs to this paragraph and the scan continues from `startLine + 1`.
    let paragraphStart = startLine
    index = startLine + 1
    var brokeOnTableHeader = false
    while index < lines.count {
      let value = lines[index].trimmed
      if value.isEmpty {
        break
      }
      let valueFirstByte = value.utf8[value.utf8.startIndex]
      if (valueFirstByte == 0x60 && value.hasPrefix("```"))
        || (valueFirstByte == 0x3E && value.hasPrefix(">"))
        || workIsAnyMarkdownListItem(value)
        || workIsMarkdownRule(value)
      {
        break
      }
      if workIsMarkdownTableHeader(lines: lines, index: index) {
        brokeOnTableHeader = true
        break
      }
      // A citation line is its own block, never part of a paragraph.
      if valueFirstByte == 0x21, value.hasPrefix("!["), workProofCitation(fromLine: String(value)) != nil {
        break
      }
      // Only break for REAL headings (hashes followed by text). A line of
      // only '#' characters is not matched by the heading branch above, so
      // breaking on it here would leave `index` unadvanced and spin this
      // parser forever — streaming snapshots routinely end mid-heading
      // (e.g. the text so far is exactly "#").
      if valueFirstByte == 0x23,
         value.hasPrefix("#"),
         value.contains(where: { $0 != "#" })
      {
        break
      }
      index += 1
    }
    appendParagraphRange(paragraphStart..<index)
    if stillSettling
      && index < lastLineIndex
      && index > startLine
      && (!brokeOnTableHeader || index + 1 < lastLineIndex)
    {
      settledBlockCount = blocks.count
      settledUTF8Length = lines[index - 1].endUTF8Offset
    } else {
      stillSettling = false
    }
  }

  return WorkIncrementalMarkdownParseResult(
    blocks: blocks,
    settledBlockCount: settledBlockCount,
    settledUTF8Length: settledUTF8Length
  )
}

/// Detects the common malformed-but-readable form of a numbered narrative.
/// Markdown's line-oriented list grammar treats the whole line as one item;
/// the extra number markers show that the author meant sentence numbers, not a
/// single list item containing an unbounded wall of text.
func workLooksLikeInlineNumberedProse(_ line: String) -> Bool {
  guard line.count > workMarkdownProseRowCharacterLimit else { return false }

  func marker(at start: String.Index) -> (number: Int, next: String.Index)? {
    var cursor = start
    guard cursor < line.endIndex, line[cursor].isNumber else { return nil }
    while cursor < line.endIndex, line[cursor].isNumber {
      cursor = line.index(after: cursor)
    }
    guard cursor < line.endIndex, line[cursor] == "." else { return nil }
    guard let number = Int(line[start..<cursor]) else { return nil }
    cursor = line.index(after: cursor)
    guard cursor < line.endIndex, line[cursor].isWhitespace else { return nil }
    return (number, line.index(after: cursor))
  }

  guard let first = marker(at: line.startIndex) else { return false }
  let expectedNextNumber = first.number.addingReportingOverflow(1)
  guard !expectedNextNumber.overflow else { return false }

  var index = first.next
  while index < line.endIndex {
    if line[index].isWhitespace {
      let candidate = line.index(after: index)
      if let next = marker(at: candidate), next.number == expectedNextNumber.partialValue {
        return true
      }
    }
    index = line.index(after: index)
  }
  return false
}

/// Leading indentation of a source line in columns (a tab counts as four).
func workMarkdownLineIndent(_ line: String) -> Int {
  workMarkdownLineIndent(line[...])
}

@inline(__always)
private func workMarkdownLineIndent(_ line: Substring) -> Int {
  var width = 0
  for byte in line.utf8 {
    if byte == 0x20 {
      width += 1
    } else if byte == 0x09 {
      width += 4
    } else if byte < 0x80 || width == 0 {
      return width
    } else {
      var exact = 0
      for character in line {
        if character == " " {
          exact += 1
        } else if character == "\t" {
          exact += 4
        } else {
          break
        }
      }
      return exact
    }
  }
  return width
}

@inline(__always)
private func workAdvanceRegexWhitespace(in text: Substring, from start: String.Index) -> String.Index? {
  let utf8 = text.utf8
  let end = utf8.endIndex
  var cursor = start
  while cursor < end {
    let byte = utf8[cursor]
    if byte == 0x20 || (byte >= 0x09 && byte <= 0x0D) {
      cursor = utf8.index(after: cursor)
    } else if byte < 0x80 {
      break
    } else {
      let scalar = text.unicodeScalars[cursor]
      if scalar.properties.isWhitespace {
        cursor = text.unicodeScalars.index(after: cursor)
      } else {
        break
      }
    }
  }
  return cursor > start ? cursor : nil
}

@inline(__always)
private func workFormatListItemText(_ rawText: Substring) -> String {
  let utf8 = rawText.utf8
  if utf8.count >= 4, utf8[utf8.startIndex] == 0x5B { // '['
    // GFM task lists: render the checkbox marker as a glyph instead of leaking
    // literal "[ ]" / "[x]" into the prose (desktop's remark-gfm renders real
    // checkboxes for these).
    if rawText.hasPrefix("[ ] ") {
      return "☐ " + rawText.dropFirst(4)
    }
    if rawText.hasPrefix("[x] ") || rawText.hasPrefix("[X] ") {
      return "☑ " + rawText.dropFirst(4)
    }
  }
  return String(rawText)
}

private func workParseUnicodeOrderedListLineItem(
  _ trimmed: Substring
) -> (ordered: Bool, number: Int?, text: String)? {
  let scalars = trimmed.unicodeScalars
  var cursor = scalars.startIndex
  while cursor < scalars.endIndex, scalars[cursor].properties.generalCategory == .decimalNumber {
    cursor = scalars.index(after: cursor)
  }
  guard cursor > scalars.startIndex,
        cursor < scalars.endIndex,
        scalars[cursor] == "."
  else { return nil }
  let afterDot = scalars.index(after: cursor)
  guard let textStart = workAdvanceRegexWhitespace(in: trimmed, from: afterDot) else {
    return nil
  }
  let number = Int(trimmed[scalars.startIndex..<cursor])
  return (true, number, workFormatListItemText(trimmed[textStart...]))
}

/// A list-item line, already trimmed: its kind, source number, and text.
/// Matches `^[-*+]\s+` (unordered) and `^\d+\.\s+` (ordered) directly on UTF-8
/// without `NSCache`, `NSString` bridging, or ICU `NSRegularExpression`.
private func workParseMarkdownListLineItem(
  _ trimmed: Substring
) -> (ordered: Bool, number: Int?, text: String)? {
  let utf8 = trimmed.utf8
  guard let firstByte = utf8.first else { return nil }

  if firstByte == 0x2D || firstByte == 0x2A || firstByte == 0x2B { // '-', '*', '+'
    let afterMarker = utf8.index(after: utf8.startIndex)
    guard let textStart = workAdvanceRegexWhitespace(in: trimmed, from: afterMarker) else {
      return nil
    }
    return (false, nil, workFormatListItemText(trimmed[textStart...]))
  }

  if firstByte >= 0x30 && firstByte <= 0x39 { // '0'...'9'
    var cursor = utf8.startIndex
    var value = 0
    var digitCount = 0
    while cursor < utf8.endIndex {
      let byte = utf8[cursor]
      if byte >= 0x30 && byte <= 0x39 {
        if digitCount < 18 {
          value = value * 10 + Int(byte - 0x30)
        }
        digitCount += 1
        cursor = utf8.index(after: cursor)
      } else if byte >= 0x80 {
        return workParseUnicodeOrderedListLineItem(trimmed)
      } else {
        break
      }
    }
    guard cursor < utf8.endIndex, utf8[cursor] == 0x2E else { return nil } // '.'
    let afterDot = utf8.index(after: cursor)
    guard let textStart = workAdvanceRegexWhitespace(in: trimmed, from: afterDot) else {
      return nil
    }
    let number: Int? = digitCount <= 18 ? value : Int(trimmed[utf8.startIndex..<cursor])
    return (true, number, workFormatListItemText(trimmed[textStart...]))
  }

  if firstByte >= 0x80 {
    return workParseUnicodeOrderedListLineItem(trimmed)
  }

  return nil
}

@inline(__always)
private func workIsUnorderedListItem(_ text: Substring) -> Bool {
  let utf8 = text.utf8
  guard let firstByte = utf8.first,
        firstByte == 0x2D || firstByte == 0x2A || firstByte == 0x2B
  else { return false }
  let afterMarker = utf8.index(after: utf8.startIndex)
  return workAdvanceRegexWhitespace(in: text, from: afterMarker) != nil
}

@inline(__always)
private func workIsOrderedListItem(_ text: Substring) -> Bool {
  let utf8 = text.utf8
  guard let firstByte = utf8.first else { return false }
  if firstByte >= 0x30 && firstByte <= 0x39 {
    var cursor = utf8.startIndex
    while cursor < utf8.endIndex {
      let byte = utf8[cursor]
      if byte >= 0x30 && byte <= 0x39 {
        cursor = utf8.index(after: cursor)
      } else if byte >= 0x80 {
        return workParseUnicodeOrderedListLineItem(text) != nil
      } else {
        break
      }
    }
    guard cursor < utf8.endIndex, utf8[cursor] == 0x2E else { return false }
    let afterDot = utf8.index(after: cursor)
    return workAdvanceRegexWhitespace(in: text, from: afterDot) != nil
  }
  if firstByte >= 0x80 {
    return workParseUnicodeOrderedListLineItem(text) != nil
  }
  return false
}

@inline(__always)
private func workIsAnyMarkdownListItem(_ text: Substring) -> Bool {
  workIsUnorderedListItem(text) || workIsOrderedListItem(text)
}

/// A bare marker with no text yet (`-`, `*`, `12`, `12.`). Streaming snapshots
/// routinely end on one while the next sub-item is being typed; treating it as
/// continuation text would flash a stray "-" line under the parent item.
private func workMarkdownIsBareListMarker(_ trimmed: Substring) -> Bool {
  if trimmed == "-" || trimmed == "*" || trimmed == "+" { return true }
  let digits = trimmed.hasSuffix(".") ? trimmed.dropLast() : trimmed
  return !digits.isEmpty && digits.count <= 9 && digits.allSatisfy(\.isNumber)
}

/// Parses one list run starting at `index`: the top-level items of one kind,
/// plus everything nested under them — sub-lists of either kind to any depth,
/// indented continuation lines (joined to their item), and indented
/// continuation paragraphs after a blank line (their own `.continuation` rows).
///
/// Indentation is read leniently because models are not consistent: a line is
/// a child of the item above when it is indented at least two columns past
/// that item's marker, and a sibling within one column of it. A blank line
/// followed by an unindented item ends the run, so loose top-level items stay
/// separate blocks as before; a blank line followed by an indented line keeps
/// the run going, so a blank-separated sub-list still nests under its parent.
func parseMarkdownListRun(startingAt index: Int, in lines: [String]) -> (items: [WorkMarkdownListItem], nextIndex: Int)? {
  guard index < lines.count else { return nil }
  let sourceLines = lines.map { line in
    let raw = line[...]
    return WorkMarkdownSourceLine(
      raw: raw,
      trimmed: workTrimHorizontalWhitespace(raw),
      endUTF8Offset: 0
    )
  }
  guard let firstItem = workParseMarkdownListLineItem(sourceLines[index].trimmed) else {
    return nil
  }
  return workParseMarkdownListRun(startingAt: index, in: sourceLines, firstItem: firstItem)
}

private func workParseMarkdownListRun(
  startingAt index: Int,
  in lines: [WorkMarkdownSourceLine],
  firstItem: (ordered: Bool, number: Int?, text: String)
) -> (items: [WorkMarkdownListItem], nextIndex: Int) {
  struct Group {
    let ordered: Bool
    let depth: Int
    var nextNumber: Int
    var maxDigits: Int
  }
  struct Level {
    var group: Int
    var markerIndent: Int
    /// Group ids from the outermost level down to this one.
    var path: [Int]
  }
  struct RawRow {
    let path: [Int]
    let marker: WorkMarkdownListItem.Marker
    var text: String
  }

  let baseIndent = workMarkdownLineIndent(lines[index].raw)
  var groups: [Group] = []
  var stack: [Level] = []
  var rows: [RawRow] = []
  var sawBlank = false

  func openGroup(ordered: Bool, number: Int?, depth: Int) -> Int {
    groups.append(Group(ordered: ordered, depth: depth, nextNumber: number ?? 1, maxDigits: 0))
    return groups.count - 1
  }

  func appendItem(ordered: Bool, text: String, level: Level) {
    let marker: WorkMarkdownListItem.Marker
    if ordered {
      let number = groups[level.group].nextNumber
      groups[level.group].nextNumber = number + 1
      groups[level.group].maxDigits = max(groups[level.group].maxDigits, workDecimalDigitCount(number))
      marker = .ordered(number)
    } else {
      marker = .bullet
    }
    rows.append(RawRow(path: level.path, marker: marker, text: text))
  }

  let firstGroup = openGroup(ordered: firstItem.ordered, number: firstItem.number, depth: 0)
  let firstLevel = Level(group: firstGroup, markerIndent: baseIndent, path: [firstGroup])
  stack.append(firstLevel)
  appendItem(ordered: firstItem.ordered, text: firstItem.text, level: firstLevel)
  var cursor = index + 1

  while cursor < lines.count {
    let line = lines[cursor]
    let trimmed = line.trimmed

    if trimmed.isEmpty {
      var next = cursor + 1
      while next < lines.count, lines[next].trimmed.isEmpty {
        next += 1
      }
      guard next < lines.count,
            workMarkdownLineIndent(lines[next].raw) >= baseIndent + 2,
            !(lines[next].trimmed.utf8.first == 0x60 && lines[next].trimmed.hasPrefix("```"))
      else { break }
      sawBlank = true
      cursor = next
      continue
    }

    let indent = workMarkdownLineIndent(line.raw)
    if let item = workParseMarkdownListLineItem(trimmed) {
      if indent >= stack[stack.count - 1].markerIndent + 2, !rows.isEmpty {
        let parent = stack[stack.count - 1]
        let group = openGroup(ordered: item.ordered, number: item.number, depth: stack.count)
        stack.append(Level(group: group, markerIndent: indent, path: parent.path + [group]))
      } else {
        while stack.count > 1, indent < stack[stack.count - 1].markerIndent - 1 {
          stack.removeLast()
        }
        let top = stack.count - 1
        if groups[stack[top].group].ordered != item.ordered {
          // A different marker kind at the top level is a new list, exactly as
          // before nesting existed; nested, it is a new sibling list under the
          // same parent.
          guard top > 0 else { break }
          let group = openGroup(ordered: item.ordered, number: item.number, depth: top)
          stack[top].group = group
          stack[top].path = stack[top - 1].path + [group]
        }
        stack[top].markerIndent = indent
      }
      appendItem(ordered: item.ordered, text: item.text, level: stack[stack.count - 1])
      sawBlank = false
      cursor += 1
      continue
    }

    // Unindented prose, or a fence at any indent, ends the list (a fenced
    // block keeps its own renderer).
    guard indent > baseIndent, !(trimmed.utf8.first == 0x60 && trimmed.hasPrefix("```")) else { break }
    if cursor == lines.count - 1, workMarkdownIsBareListMarker(trimmed) {
      cursor += 1
      break
    }
    var popped = false
    while stack.count > 1, indent <= stack[stack.count - 1].markerIndent {
      stack.removeLast()
      popped = true
    }
    let level = stack[stack.count - 1]
    if !sawBlank, !popped, !rows.isEmpty {
      rows[rows.count - 1].text += "\n"
      rows[rows.count - 1].text.append(contentsOf: trimmed)
    } else {
      rows.append(RawRow(path: level.path, marker: .continuation, text: String(trimmed)))
    }
    sawBlank = false
    cursor += 1
  }

  func column(_ group: Int) -> WorkMarkdownListMarkerColumn {
    let value = groups[group]
    return value.ordered ? .ordered(digits: max(1, value.maxDigits)) : .bullet(depth: value.depth)
  }
  let items = rows.map { row in
    WorkMarkdownListItem(
      marker: row.marker,
      column: column(row.path[row.path.count - 1]),
      ancestors: row.path.count == 1 ? [] : row.path.dropLast().map(column),
      text: row.text
    )
  }
  return (items, cursor)
}

func isMarkdownListItem(_ line: String, ordered: Bool) -> Bool {
  ordered ? workIsOrderedListItem(line[...]) : workIsUnorderedListItem(line[...])
}

@inline(__always)
private func workIsMarkdownTableSeparator(_ separator: Substring) -> Bool {
  var sawPipe = false
  for byte in separator.utf8 {
    if byte == 0x7C { // '|'
      sawPipe = true
    } else if byte != 0x2D && byte != 0x3A && byte != 0x20 { // '-', ':', ' '
      return false
    }
  }
  return sawPipe
}

@inline(__always)
private func workIsMarkdownTableHeader(lines: [WorkMarkdownSourceLine], index: Int) -> Bool {
  guard index + 1 < lines.count else { return false }
  let header = lines[index].raw
  guard header.utf8.contains(0x7C), header.contains("|") else { return false }
  return workIsMarkdownTableSeparator(lines[index + 1].trimmed)
}

func isMarkdownTableHeader(lines: [String], index: Int) -> Bool {
  guard index + 1 < lines.count else { return false }
  let header = lines[index]
  guard header.utf8.contains(0x7C), header.contains("|") else { return false }
  return workIsMarkdownTableSeparator(workTrimHorizontalWhitespace(lines[index + 1][...]))
}

func markdownListItemText(_ line: String, regex: NSRegularExpression) -> String? {
  let range = NSRange(location: 0, length: (line as NSString).length)
  guard let match = regex.firstMatch(in: line, options: [], range: range) else { return nil }
  var text = (line as NSString).substring(from: match.range.length)
  // GFM task lists: render the checkbox marker as a glyph instead of leaking
  // literal "[ ]" / "[x]" into the prose (desktop's remark-gfm renders real
  // checkboxes for these).
  if text.hasPrefix("[ ] ") {
    text = "☐ " + text.dropFirst(4)
  } else if text.hasPrefix("[x] ") || text.hasPrefix("[X] ") {
    text = "☑ " + text.dropFirst(4)
  }
  return text
}

func markdownOrderedListItemNumber(_ line: String) -> Int? {
  guard let parsed = workParseMarkdownListLineItem(line[...]), parsed.ordered else { return nil }
  return parsed.number
}

func workMarkdownListRegex(ordered: Bool) -> NSRegularExpression? {
  let pattern = ordered ? #"^\d+\.\s+"# : #"^[-*+]\s+"#
  return ADECodeRenderingCache.shared.regex(for: pattern)
}

func splitMarkdownTableRow(_ row: String) -> [String] {
  splitMarkdownTableRow(row[...])
}

private func splitMarkdownTableRow(_ row: Substring) -> [String] {
  var cells = row
    .split(separator: "|", omittingEmptySubsequences: false)
    .map { String(workTrimHorizontalWhitespace($0)) }
  if cells.first == "" {
    cells.removeFirst()
  }
  if cells.last == "" {
    cells.removeLast()
  }
  return cells
}

/// LRU cache for parsed markdown. Chat messages re-render on every transcript
/// change, and `AttributedString(markdown:)` is not cheap — caching saves us
/// from reparsing the same paragraph every frame during a streaming turn.
private final class WorkMarkdownCacheBox {
  let value: AttributedString
  init(_ value: AttributedString) { self.value = value }
}

private final class WorkMarkdownBlocksCacheBox: NSObject {
  let value: [WorkMarkdownBlock]

  init(_ value: [WorkMarkdownBlock]) {
    self.value = value
  }
}

private let workMarkdownCache: NSCache<NSString, WorkMarkdownCacheBox> = {
  let cache = NSCache<NSString, WorkMarkdownCacheBox>()
  cache.countLimit = 2_048
  cache.totalCostLimit = 8 * 1024 * 1024
  return cache
}()

private let workMarkdownBlocksCache: NSCache<NSString, WorkMarkdownBlocksCacheBox> = {
  let cache = NSCache<NSString, WorkMarkdownBlocksCacheBox>()
  cache.countLimit = 256
  cache.totalCostLimit = 4 * 1024 * 1024
  return cache
}()

/// Holds only the currently-streaming tail revisions, so they never evict
/// completed messages from `workMarkdownCache`. A handful of entries covers the
/// tail block plus the repeat body evaluations SwiftUI makes for the same text.
private let workStreamingInlineMarkdownCache: NSCache<NSString, WorkMarkdownCacheBox> = {
  let cache = NSCache<NSString, WorkMarkdownCacheBox>()
  cache.countLimit = 8
  return cache
}()

/// Per-message state for `parseMarkdownBlocksForStreaming`, keyed by message
/// id. Guarded by `workStreamingMarkdownCache`'s lock so append-only updates
/// can reuse the uniquely referenced `blocks` buffer in place (amortized
/// O(delta) instead of copying the entire settled prefix twice per delta),
/// while Swift's Array copy-on-write keeps any snapshot retained by a caller
/// immutable. Only one message streams at a time per session, so the LRU stays
/// tiny.
private final class WorkStreamingMarkdownEntry {
  var fullText: String
  var blocks: [WorkMarkdownBlock]
  var isPlainProse: Bool
  var trailingWhitespace: String
  var appendBoundaryUTF8Count: Int
  var settledBlockCount: Int
  var settledBoundaryUTF8Count: Int
  var generation: UInt64

  init(
    fullText: String,
    blocks: [WorkMarkdownBlock],
    isPlainProse: Bool = false,
    trailingWhitespace: String = "",
    settledBlockCount: Int = 0,
    settledBoundaryUTF8Count: Int = 0,
    generation: UInt64 = 1
  ) {
    self.fullText = fullText
    self.blocks = blocks
    self.isPlainProse = isPlainProse
    self.trailingWhitespace = trailingWhitespace
    self.appendBoundaryUTF8Count = fullText.utf8.count
    self.settledBlockCount = settledBlockCount
    self.settledBoundaryUTF8Count = settledBoundaryUTF8Count
    self.generation = generation
  }
}

private final class WorkStreamingMarkdownCache: @unchecked Sendable {
  private let lock = NSLock()
  private let maxEntries = 8
  private var entries: [String: WorkStreamingMarkdownEntry] = [:]
  private var order: [String] = []
  private var generationCounter: UInt64 = 0
  private(set) var purgeGeneration: UInt64 = 0

  func withLock<R>(_ body: (WorkStreamingMarkdownCache) -> R) -> R {
    lock.lock()
    defer { lock.unlock() }
    return body(self)
  }

  func nextGenerationUnlocked() -> UInt64 {
    generationCounter &+= 1
    return generationCounter
  }

  func entryUnlocked(forKey key: String) -> WorkStreamingMarkdownEntry? {
    guard let entry = entries[key] else { return nil }
    if order.last != key, let idx = order.firstIndex(of: key) {
      order.remove(at: idx)
      order.append(key)
    }
    return entry
  }

  func storeUnlocked(_ entry: WorkStreamingMarkdownEntry, forKey key: String) {
    entries[key] = entry
    if let idx = order.firstIndex(of: key) {
      order.remove(at: idx)
    }
    order.append(key)
    while order.count > maxEntries {
      let evicted = order.removeFirst()
      entries.removeValue(forKey: evicted)
    }
  }

  func removeAllObjects() {
    lock.lock()
    purgeGeneration &+= 1
    entries.removeAll(keepingCapacity: false)
    order.removeAll(keepingCapacity: false)
    lock.unlock()
  }
}

private let workStreamingMarkdownCache = WorkStreamingMarkdownCache()

private let workRuleBlockDigest = workStableDigest("rule")

private struct WorkFNV1aHasher {
  private var hash: UInt64 = 0xcbf29ce484222325

  @inline(__always)
  mutating func combine(byte: UInt8) {
    hash ^= UInt64(byte)
    hash &*= 0x100000001b3
  }

  @inline(__always)
  mutating func combine(ascii: StaticString) {
    var h = hash
    ascii.withUTF8Buffer { buffer in
      for byte in buffer {
        h ^= UInt64(byte)
        h &*= 0x100000001b3
      }
    }
    hash = h
  }

  @inline(__always)
  mutating func combine(_ string: String) {
    var h = hash
    let usedFastPath = string.utf8.withContiguousStorageIfAvailable { buffer -> Bool in
      for byte in buffer {
        h ^= UInt64(byte)
        h &*= 0x100000001b3
      }
      return true
    }
    if usedFastPath == nil {
      for byte in string.utf8 {
        h ^= UInt64(byte)
        h &*= 0x100000001b3
      }
    }
    hash = h
  }

  @inline(__always)
  mutating func combine(asciiDecimal value: Int) {
    if value == 0 {
      combine(byte: 0x30)
      return
    }
    if value < 0 {
      combine(byte: 0x2D)
    }
    var magnitude = UInt64(value.magnitude)
    var digits: (
      UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8,
      UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8
    ) = (0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0)
    var count = 0
    var h = hash
    withUnsafeMutableBytes(of: &digits) { raw in
      let buf = raw.bindMemory(to: UInt8.self)
      while magnitude > 0 {
        let q = magnitude / 10
        buf[count] = UInt8(0x30 + (magnitude - q * 10))
        count += 1
        magnitude = q
      }
      var i = count
      while i > 0 {
        i -= 1
        h ^= UInt64(buf[i])
        h &*= 0x100000001b3
      }
    }
    hash = h
  }

  @inline(__always)
  mutating func combine(_ column: WorkMarkdownListMarkerColumn) {
    switch column {
    case .bullet(let depth):
      combine(byte: 0x62)
      combine(asciiDecimal: depth)
    case .ordered(let digits):
      combine(byte: 0x6F)
      combine(asciiDecimal: digits)
    }
  }

  @inline(__always)
  func finalizeHex() -> String {
    String(hash, radix: 16, uppercase: false)
  }
}

/// Cheap content identity for in-memory render caches (markdown block digests,
/// preview identities). FNV-1a, not a cryptographic hash: it runs on every
/// block of every visible message on every presentation refresh, so cost
/// dominates and a collision only costs a redundant re-render.
///
/// Its counterpart is `workStableFileToken` (WorkComposerAttachmentStaging.swift),
/// which is SHA-256 because it names files and directories on disk from
/// attacker-influenceable keys. Keep the two separate: cheapening the disk
/// token, or making this one cryptographic, breaks the side that matters.
func workStableDigest(_ string: String) -> String {
  var hasher = WorkFNV1aHasher()
  hasher.combine(string)
  return hasher.finalizeHex()
}

/// Renders inline Markdown, with a separate lane for the revision that is still
/// growing.
///
/// `intermediate` marks the tail block of a streaming message: it is re-rendered
/// several times a second with text that will never be looked up again. Those
/// revisions used to land in the shared 256-entry cache, so one long turn could
/// insert hundreds of throwaway entries and evict every completed message —
/// scrolling back after a turn then re-parsed the whole transcript on the main
/// thread. Intermediate revisions now live in their own tiny cache and never
/// displace finished work; when the turn ends the same text comes back through
/// the normal path and is promoted into the shared cache.
func markdownAttributedString(_ text: String, intermediate: Bool = false) -> AttributedString {
  let key = workStableDigest(text) as NSString
  if let cached = workMarkdownCache.object(forKey: key) {
    return cached.value
  }
  if intermediate, let cached = workStreamingInlineMarkdownCache.object(forKey: key) {
    return cached.value
  }

  func store(_ value: AttributedString) {
    if intermediate {
      workStreamingInlineMarkdownCache.setObject(WorkMarkdownCacheBox(value), forKey: key)
    } else {
      workMarkdownCache.setObject(WorkMarkdownCacheBox(value), forKey: key, cost: max(1, text.utf8.count * 4))
    }
  }

  // Preserve line breaks so multi-line paragraphs render correctly — the
  // default `AttributedString(markdown:)` initializer collapses them.
  let options = AttributedString.MarkdownParsingOptions(
    interpretedSyntax: .inlineOnlyPreservingWhitespace
  )
  guard var attributed = try? AttributedString(markdown: text, options: options) else {
    let fallback = AttributedString(text)
    store(fallback)
    return fallback
  }

  // Inline code stays quiet: monospaced one text style below the body (mono
  // glyphs run wide, so this keeps the same visual weight and never grows the
  // line height), regular weight, body color, and a faint neutral wash. No
  // padding or pill shape — a long path must wrap exactly like prose.
  // Strikethrough intent is mapped explicitly — SwiftUI does not reliably
  // draw it from the presentation intent alone, which left ~~text~~ looking
  // like plain prose on mobile while desktop (remark-gfm) struck it through.
  for run in attributed.runs {
    let intent = run.inlinePresentationIntent ?? []
    let range = run.range
    if intent.contains(.strikethrough) {
      attributed[range].strikethroughStyle = .single
    }
    guard intent.contains(.code) else { continue }
    attributed[range].backgroundColor = WorkChatTypography.inlineCodeBackground
    attributed[range].font = WorkChatTypography.inlineCode
  }

  // GFM autolinks: desktop linkifies bare URLs via remark-gfm; Apple's
  // markdown parser only links explicit [text](url) syntax. Linkify bare
  // URLs when the parser produced none (results are LRU-cached, so the
  // detector does not run per frame during streaming).
  if text.contains("http"), attributed.runs.allSatisfy({ $0.link == nil }) {
    let plain = String(attributed.characters)
    if let detector = workSharedLinkDataDetector() {
      let matches = detector.matches(in: plain, options: [], range: NSRange(plain.startIndex..., in: plain))
      for match in matches {
        guard let url = match.url,
              let stringRange = Range(match.range, in: plain),
              let lower = AttributedString.Index(stringRange.lowerBound, within: attributed),
              let upper = AttributedString.Index(stringRange.upperBound, within: attributed)
        else { continue }
        attributed[lower..<upper].link = url
        attributed[lower..<upper].foregroundColor = ADEColor.accent
        attributed[lower..<upper].underlineStyle = .single
      }
    }
  }

  store(attributed)
  return attributed
}

private let workLinkDataDetectorThreadKey = "ADE.WorkMarkdownLinkDataDetector"

/// Per-thread cached `NSDataDetector(types: .link)` so inline Markdown parsing
/// avoids compiling a new detector on every uncached URL paragraph while staying
/// 100% thread-safe across MainActor and `ChatThreadEngine` worker threads.
private func workSharedLinkDataDetector() -> NSDataDetector? {
  let threadDictionary = Thread.current.threadDictionary
  if let existing = threadDictionary[workLinkDataDetectorThreadKey] as? NSDataDetector {
    return existing
  }
  guard let created = try? NSDataDetector(types: NSTextCheckingResult.CheckingType.link.rawValue) else {
    return nil
  }
  threadDictionary[workLinkDataDetectorThreadKey] = created
  return created
}

/// Whether the shared inline-markdown cache is currently holding a render for
/// `text`. Exists so the "streaming tail must not evict finished messages"
/// behaviour is directly assertable.
func workMarkdownSharedCacheHolds(_ text: String) -> Bool {
  workMarkdownCache.object(forKey: workStableDigest(text) as NSString) != nil
}

/// Drops every derived-render cache. Called on `didReceiveMemoryWarning`: these
/// hold parsed copies of the transcript, all of which can be rebuilt on demand.
func workPurgeMarkdownRenderCaches() {
  workMarkdownCache.removeAllObjects()
  workMarkdownBlocksCache.removeAllObjects()
  workStreamingMarkdownCache.removeAllObjects()
  workStreamingInlineMarkdownCache.removeAllObjects()
  workPurgeThreadEntityCache()
  workPurgeUserMarkdownCache()
}

// MARK: - Scene fences

/// The fence language desktop reserves for agent-authored generated UI.
/// Mirrors `SCENE_FENCE_LANGUAGE` in `apps/desktop/src/shared/chatScene.ts`.
let workSceneFenceLanguage = "scene"

/// True when a code fence's language marks it as a scene.
///
/// The FIRST whitespace-delimited token, not the whole info string. A fence
/// opened ```` ```scene generated ```` is a scene everywhere else — desktop
/// reads the language out of rehype's `language-scene` class, which is the
/// first word, and desktop splits on whitespace — so comparing the whole
/// string made the phone the one surface that dumped the raw HTML into the
/// transcript.
func workIsSceneFenceLanguage(_ language: String?) -> Bool {
  guard let language else { return false }
  let token = language
    .trimmingCharacters(in: .whitespacesAndNewlines)
    .split(maxSplits: 1, omittingEmptySubsequences: true, whereSeparator: { $0.isWhitespace })
    .first
  guard let token else { return false }
  return token.lowercased() == workSceneFenceLanguage
}

private let workSceneFenceProbe = try? NSRegularExpression(
  pattern: "^[ \\t]*```[ \\t]*scene\\b",
  options: [.anchorsMatchLines, .caseInsensitive]
)

/// True when this text may hold a scene the parser draws: the same fence
/// forms `workIsSceneFenceLanguage` accepts ("``` scene", "```Scene").
func workTextMayContainScene(_ text: String) -> Bool {
  guard text.contains("```"), let probe = workSceneFenceProbe else { return false }
  return probe.firstMatch(in: text, range: NSRange(location: 0, length: (text as NSString).length)) != nil
}

/// The title a scene declares in its leading `<!-- @scene title="…" -->` marker.
/// The marker itself is read by `workSceneMarker` (`WorkSceneDocument.swift`).
func workSceneFenceTitle(_ source: String) -> String? {
  workSceneMarker(lines: source.split(separator: "\n", omittingEmptySubsequences: false)).title
}

/// One line standing in for a scene on a surface that cannot run one. Mirrors
/// desktop `summarizeSceneFence` so the CLI and the phone all collapse
/// a scene the same way.
func workSummarizeSceneFence(_ source: String) -> String {
  "[scene: \(workSceneFenceTitle(source) ?? "generated view")]"
}
