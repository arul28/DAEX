import SwiftUI
import UIKit
import AVKit

// Owns the Work session row card: `WorkSessionRow` and its private layout/title/status
// leaf views, plus the preview-line helpers (`workSessionRowPreviewSource`,
// `workLinkifiedPreview`, `workPreviewLinkTokenRegex`) and the
// `WorkSessionRowRenderSignature` equality shim.
//
// Split out of `WorkRootComponents.swift`, which keeps the surrounding list chrome:
// filters/chips, the sidebar section header, the running banner, the
// `WorkSessionListRow` action shell (swipe + context menus), the child-shell section,
// provider logos, the lane PR indicator and `WorkTag`.

/// The compact second line shared by every native Work session row.
///
/// Keep this precedence identical to the desktop card:
/// explicit ask → agent note → sanitized last output → summary → goal.
/// Output intentionally wins over the older AI summary so a failed/missing
/// status-note write still leaves the user with the freshest truthful line.
///
/// Returns the provenance alongside the text, because whether a `#123` in the
/// line is a real reference depends entirely on who wrote it: only `ask` and
/// `note` are prose an agent aimed at the reader, so only those two linkify.
/// Terminal output, a rolled-up summary and a goal are machine-shaped text where
/// the same token is far more often a coincidence than a link. Mirrors the
/// desktop `SessionCard.tsx:174-179` split.
func workSessionRowPreviewSource(
  session: TerminalSessionSummary,
  chatSummary: AgentChatSessionSummary?,
  isSettled: Bool
) -> WorkSessionPreviewLine? {
  let primaryText = chatSummary?.title ?? session.title

  func inlineText(_ raw: String?, terminalOutput: Bool = false) -> String? {
    guard let raw else { return nil }
    return WorkInlinePreviewCache.shared.text(raw, terminalOutput: terminalOutput) {
      let rendered = terminalOutput ? sanitizeTerminalOutputForDisplay(raw) : raw
      guard let normalized = workSessionPreviewText(rendered) else { return nil }
      let inline = workSummarizeInlineText(normalized, maxChars: 120)
      return inline.isEmpty ? nil : inline
    }
  }

  if session.attentionRequestedAt?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false,
     let message = inlineText(session.attentionMessage) {
    return WorkSessionPreviewLine(text: message, linkify: true, source: .ask)
  }
  let statusNote = session.isLead ? workLeadRowLine(session: session, summary: chatSummary) : session.statusNote
  if let note = inlineText(statusNote) {
    return WorkSessionPreviewLine(
      text: isSettled ? "Done: \(note)" : note,
      linkify: true,
      source: .note
    )
  }
  for rawOutput in [chatSummary?.lastOutputPreview, session.lastOutputPreview] {
    if let output = inlineText(rawOutput, terminalOutput: true), output != primaryText {
      return WorkSessionPreviewLine(text: output, linkify: false, source: .output)
    }
  }
  for rawSummary in [chatSummary?.summary, session.summary] {
    if let summary = inlineText(rawSummary), summary != primaryText {
      return WorkSessionPreviewLine(text: summary, linkify: false, source: .summary)
    }
  }
  for rawGoal in [chatSummary?.goal, session.goal] {
    if let goal = inlineText(rawGoal), goal != primaryText {
      return WorkSessionPreviewLine(text: goal, linkify: false, source: .goal)
    }
  }
  return nil
}

/// A row's preview line by its raw text. Every Work row works out its preview
/// on every list pass, and the cleanup (escape codes, repeated stream text,
/// the cut to one line) gives the same line for the same text, so a pass looks
/// it up instead of doing it again for all rows. Kept small: it is emptied
/// when full.
private final class WorkInlinePreviewCache: @unchecked Sendable {
  static let shared = WorkInlinePreviewCache()

  private struct Key: Hashable {
    let raw: String
    let terminalOutput: Bool
  }

  private let lock = NSLock()
  private var lines: [Key: String?] = [:]
  private let limit = 1_024

  func text(_ raw: String, terminalOutput: Bool, make: () -> String?) -> String? {
    let key = Key(raw: raw, terminalOutput: terminalOutput)
    lock.lock()
    if let known = lines[key] {
      lock.unlock()
      return known
    }
    lock.unlock()
    let line = make()
    lock.lock()
    if lines.count >= limit { lines.removeAll(keepingCapacity: true) }
    lines[key] = .some(line)
    lock.unlock()
    return line
  }
}

/// The two reference shapes ADE's own prose uses: `#123` is a pull request and
/// `ABC-123` is a Linear issue. Same pair the desktop card matches with
/// `PREVIEW_LINK_TOKEN` (`SessionCard.tsx:211-213`).
///
/// `\b` in front of the Linear shape is what keeps it from firing inside a
/// longer word — a boundary only exists where a non-word character precedes the
/// first capital, so `xABC-1` and `ABCDEFGH-1` are both left alone.
private let workPreviewLinkTokenRegex = try? NSRegularExpression(
  pattern: "#\\d+|\\b[A-Z]{2,6}-\\d+\\b"
)

/// Marks `#123` / `ABC-123` inside a preview line so they read as references
/// rather than as ordinary words swallowed by the italic muted run.
///
/// **These tokens are deliberately NOT tappable, and the styling is chosen to
/// say so.** Desktop makes them links because it has a pointer and a hover
/// state; on iOS the whole row is a `Button` whose label this text sits inside,
/// and a tappable range inside a `Button` label never receives the tap — SwiftUI
/// hands the gesture to the button. The documented fix is to demote the row from
/// a `Button` to `.contentShape(Rectangle())` plus a tap gesture, which is a
/// change to the primary open gesture of every Work row and cannot be proven
/// from reading alone. Rather than ship link affordances that silently do
/// nothing, the tokens get weight and a contrast step and nothing else: no
/// underline, no accent hue, no touch target. If the row is ever converted, the
/// routing already exists and needs no new callback chain —
/// `SyncService.shared?.requestedPrNavigation = PrNavigationRequest(prNumber:)`
/// and `requestedLinearIssueNavigation = LinearIssueNavigationRequest(identifier:)`,
/// exactly what `DeepLinkRouter` assigns (`:405-430`, `:602-612`).
func workLinkifiedPreview(_ text: String, linkify: Bool) -> AttributedString {
  guard linkify, let regex = workPreviewLinkTokenRegex else { return AttributedString(text) }
  let matches = regex.matches(in: text, range: NSRange(text.startIndex..., in: text))
  guard !matches.isEmpty else { return AttributedString(text) }

  // Built by concatenation rather than by converting UTF-16 match offsets into
  // `AttributedString.Index` values: preview text is arbitrary agent prose, and
  // index arithmetic across those two representations traps on the emoji and
  // combining marks that prose actually contains.
  var result = AttributedString()
  var cursor = text.startIndex
  for match in matches {
    guard let range = Range(match.range, in: text), range.lowerBound >= cursor else { continue }
    result += AttributedString(String(text[cursor..<range.lowerBound]))
    var token = AttributedString(String(text[range]))
    // Weight first, hue second. A token has to be legible for a reader who
    // cannot separate it from the muted text by colour, so the difference is
    // carried by the run's weight and only reinforced by the contrast step.
    token.font = .caption2.italic().weight(.semibold)
    token.foregroundColor = ADEColor.textSecondary
    result += token
    cursor = range.upperBound
  }
  result += AttributedString(String(text[cursor...]))
  return result
}

/// The chat's live goal for its Work row (desktop `projectActiveGoal`): read
/// off the chat summary when the phone has one, since database-backed rows
/// drop the host's `activeGoal` projection; the wire row's copy otherwise.
func workSessionActiveGoal(
  session: TerminalSessionSummary,
  summary: AgentChatSessionSummary?
) -> SessionActiveGoal? {
  guard let summary else { return session.activeGoal }
  // The shared record wins when the brain sends it (desktop `chatGoalFromSnapshot`);
  // a reached goal leaves the row.
  if let shared = summary.chatGoal, shared.isLive {
    guard shared.status != "reached" else { return nil }
    return SessionActiveGoal(provider: summary.provider, objective: shared.objective, status: shared.status)
  }
  if let codex = summary.codexGoal, codex.isLive {
    return SessionActiveGoal(
      provider: "codex",
      objective: codex.objective?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "",
      status: codex.status ?? "active"
    )
  }
  let condition = summary.claudeGoal?.condition.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
  if !condition.isEmpty {
    return SessionActiveGoal(provider: "claude", objective: condition, status: "active")
  }
  return session.activeGoal
}

/// "Goal: …" or "Goal (paused): …", the row glyph's spoken and long-press text.
func workSessionActiveGoalTitle(_ goal: SessionActiveGoal) -> String {
  let status = goal.status == "active" ? "" : " (\(goal.status.replacingOccurrences(of: "_", with: " ")))"
  return "Goal\(status): \(goal.objective)"
}

private struct WorkSessionRowRenderSignature: Equatable {
  let sessionId: String
  let title: String
  let provider: String?
  let symbolProvider: String?
  /// The providers a handed-off chat ran on, current last; empty otherwise.
  let providerStack: [String]
  let laneName: String
  let laneArchived: Bool
  let laneColor: String?
  /// The lane's glyph, which line 1 actually draws. Without it in the signature
  /// a lane icon changed from the manage sheet leaves every row of that lane
  /// wearing the old mark until some unrelated field moves.
  let laneIcon: LaneIcon?
  let laneEmoji: String?
  // Lane git state is captured ONLY on a `showsLaneIdentity` row — the one shape
  // that still draws it, because there is no lane header above it to own it
  // (a headerless singleton lane, or a cross-lane status/time section where each
  // row is a different lane anyway). Scoping it that way is what keeps the old
  // problem away: a lane-status poll used to invalidate every row of a lane
  // whether or not the row said anything about it. Only the three RENDERED
  // fields are held, so `rebaseInProgress` / `remoteBehind` churn invalidates
  // nothing.
  let laneDirty: Bool
  let laneAhead: Int
  let laneBehind: Int
  let activityTimestamp: String
  /// Its age as drawn ("5m"): it moves with the clock alone.
  let activityAge: String
  /// The whole preview line, not just its text: `linkify` and `source` are part
  /// of what gets rendered, so equality has to cover them or a note that becomes
  /// terminal output with identical text would keep its tappable ranges.
  let previewLine: WorkSessionPreviewLine?
  let pinned: Bool
  let pullRequestNumber: Int?
  let pullRequestState: String?
  let status: String
  let canonicalPhase: CanonicalSessionPhase
  /// The rendered capsule and dot, not just the phase behind them: the badge
  /// moves on its own when planning starts or stops, and the tone is what the
  /// dot is painted with. The WHOLE badge, because the compact row renders its
  /// label and tone — re-deriving it at body time would put a second, later
  /// clock outside the equality gate.
  let badge: SessionBadge?
  let rowTone: ActivityTone
  /// The status slot's rendered contents. The label is what the slot literally
  /// says — including a snooze's "wakes in 2h", which moves on its own while the
  /// phase behind it never changes — so the phase alone cannot stand in for it.
  ///
  /// `showsElapsed` is here; the elapsed VALUE deliberately is not. The ticker is
  /// rendered by a leaf `TimelineView` inside the slot, so a 1 Hz tick redraws
  /// one `Text` instead of invalidating every visible row.
  let statusLabel: String?
  let statusGlyph: ActivityGlyph?
  let statusElapsedSince: String?
  /// The slot's hue token, never a resolved `Color`: this signature is built on
  /// the detached presentation rebuild, and `ActivityTone` is a String-backed
  /// enum that crosses that boundary safely where a `Color` would not.
  let statusTone: ActivityTone?
  let showsElapsed: Bool
  let model: String?
  let isSubagent: Bool
  /// The real scout that started this row, if any. Held separately from
  /// `isSubagent` because a Scout badge REPLACES the generic subagent arrow on
  /// screen rather than sitting beside it — see `lineageMark`. Legacy rows with
  /// `parentIdentityKey == "cto"` and no `parentBotId` are NOT given a CTO pill.
  let parentBotId: String?
  /// The chat's live goal; drawn as a quiet glyph on line 1.
  let activeGoal: SessionActiveGoal?
  /// The chat has a side chat (`/side`); drawn as a small mark on line 1.
  let hasSideChat: Bool
  /// That side chat is answering now: the mark spins.
  let sideChatAnswering: Bool
  let showsLaneIdentity: Bool
  let settledAt: String?
  let statusNote: String?
  let attentionRequestedAt: String?
  let attentionMessage: String?
  let lastTurnFailedAt: String?
  let settleOverride: String?
  let snoozedUntil: String?
  // `snoozedAt` is the early-wake comparison baseline behind
  // `session.wokeMarker()`, which the row body renders. Without it a change
  // confined to that column leaves the stale woke marker on screen.
  let snoozedAt: String?
  let wokeAt: String?
  let wokeReason: String?
  // Deterministic inputs to the attention capsule, so a badge transition
  // (needs_you / failed) re-renders even when the display status is unchanged.
  let runtimeState: String
  let pendingInputItemId: String?
  let steeringInput: Bool
  let exitCode: Int?
  let isArchived: Bool
  let isMuted: Bool
  let isSelected: Bool
  let compact: Bool
  /// The parent's mark for its nested subagents. In the signature so a child
  /// turning needs-you (or a new child) repaints the parent row.
  let subagentMark: WorkNestedSubagentMark?
  /// Setup rail of a chat launch that still owns this row; nil otherwise.
  let launchRail: [ChatLaunchRailSegment]?
  let waitingOnSubagent: Bool
  /// The live tool-use marks (`liveSessionToolUse`). No clock in it: the rule
  /// reads only the row's turn state, so it is safe in this signature.
  let toolUse: [SessionToolUse]
  /// Lead state & avatar configuration so promotion, demotion, or avatar edits repaint the row.
  let lead: SessionLeadConfig?
  let leadAppearance: LeadAvatarAppearance
  /// The age in it is drawn by a leaf `TimelineView`, like the elapsed time.
  let computerNote: WorkComputerNote?
  /// "Waking": the row's DAEX Cloud computer is on its way.
  let computerStatus: String?

  init(
    session: TerminalSessionSummary,
    lane: LaneSummary?,
    pullRequest: LanePrTag?,
    chatSummary: AgentChatSessionSummary?,
    savedModel: String?,
    status: String,
    isArchived: Bool,
    isMuted: Bool,
    isSelected: Bool,
    compact: Bool,
    subagentMark: WorkNestedSubagentMark?,
    showsLaneIdentity: Bool,
    waitingOnSubagent: Bool,
    computerNote: WorkComputerNote?,
    computerStatus: String?
  ) {
    self.sessionId = session.id
    self.title = chatSummary?.title ?? session.title
    self.provider = chatSummary?.provider ?? session.toolType
    self.symbolProvider = chatSummary?.provider
    // The lane's shown name: the main checkout reads "Main checkout", never
    // its stored "Primary". Archived lanes carry their "· Archived" suffix on
    // headerless singleton cards just as on section headers.
    let baseLaneName = lane?.displayName ?? session.laneName
    self.laneArchived = lane?.archivedAt != nil
    self.laneName = self.laneArchived ? "\(baseLaneName) · Archived" : baseLaneName
    self.laneColor = lane?.color
    self.laneIcon = lane?.icon
    self.laneEmoji = lane?.emoji
    // Under a lane header the header states the lane's git state once; capturing
    // it here too would put it back on every row and re-invalidate them all.
    //
    // `!compact` is the other half of that gate, and it is load-bearing rather
    // than belt-and-braces: a compact row has no line 1 at all, and child shells
    // are always compact WITH `showsLaneIdentity` left at its default true. On
    // `showsLaneIdentity` alone, a lane-status poll would invalidate every child
    // shell in the lane to redraw state none of them draws.
    let drawsLaneGitState = showsLaneIdentity && !compact
    self.laneDirty = drawsLaneGitState && lane?.status.dirty == true
    // Ahead/behind arrows are not drawn on a card: they read as file-change
    // counts and repeated the lane header. Only the dirty dot stays.
    self.laneAhead = 0
    self.laneBehind = 0
    self.activityTimestamp = workSessionActivityTimestamp(session: session, summary: chatSummary)
    self.activityAge = relativeTimestampCompact(activityTimestamp)
    // One derivation, one clock. The phase, the capsule, the dot hue and the
    // status slot all fall out of a single canonical state; reaching for the
    // thin wrappers instead meant four passes AND four `Date()` values per row
    // per rebuild, so two of them could land on opposite sides of a stale or
    // snooze boundary and the row would paint a capsule from one instant beside
    // a status slot from another.
    let now = Date()
    let row = workSessionRowPresentation(
      session: session,
      summary: chatSummary,
      waitingOnSubagent: waitingOnSubagent,
      now: now
    )
    self.previewLine = workSessionRowPreviewSource(
      session: session,
      chatSummary: chatSummary,
      isSettled: row.phase == .settled
    )
    self.pinned = session.pinned
    self.pullRequestNumber = pullRequest?.githubPrNumber
    self.pullRequestState = pullRequest.map { lanePrStateLabel($0.state) }
    self.status = status
    self.canonicalPhase = row.phase
    self.badge = row.badge
    self.rowTone = row.tone
    self.statusLabel = row.status?.label
    self.statusGlyph = row.status?.glyph
    self.statusElapsedSince = row.status?.showsElapsed == true
      // An activity ("Testing") counts from when the session entered it, not
      // from the turn start; mirrors `sessionElapsedAnchor` on desktop.
      ? (row.status?.activityReportUpdatedAt ?? chatSummary?.currentTurnStartedAt ?? session.currentTurnStartedAt ?? self.activityTimestamp)
      : nil
    self.showsElapsed = row.status?.showsElapsed ?? false
    self.statusTone = row.status?.tone
    self.model = chatSummary?.model ?? savedModel
    self.providerStack = workModelHandoffProviderSequence(
      history: session.modelHandoffHistory,
      currentProvider: chatSummary?.provider ?? session.toolType
    )
    self.waitingOnSubagent = waitingOnSubagent
    // Same source as `workSpawnKind` in WorkSpawnNesting: the session row
    // carries the host projection, and the chat summary is a fallback when
    // the list has not hydrated it yet. The lineage glyph keys off this flag,
    // so reading only the summary dropped the mark for CLI `--type subagent`
    // rows and any chat whose summary is still empty.
    self.isSubagent = (session.spawnKind ?? chatSummary?.spawnKind) == .subagent
    // Read off the SESSION, never the chat summary: `parentBotId` is a host
    // projection carried on the session row, and the scout's own chat is
    // filtered out of every roster the phone holds.
    self.parentBotId = nonEmptyTrimmed(session.parentBotId)
    self.activeGoal = workSessionActiveGoal(session: session, summary: chatSummary)
    self.hasSideChat = (session.sideChatSessionId ?? chatSummary?.sideChatSessionId)?
      .trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
    self.sideChatAnswering = hasSideChat
      && (chatSummary?.sideChatAnswering ?? session.sideChatAnswering ?? false)
    self.showsLaneIdentity = showsLaneIdentity
    self.settledAt = session.settledAt
    self.statusNote = session.savedLeadLine ?? session.statusNote
    self.attentionRequestedAt = session.attentionRequestedAt
    self.attentionMessage = session.attentionMessage
    self.lastTurnFailedAt = session.lastTurnFailedAt
    self.settleOverride = session.settleOverride
    self.snoozedUntil = session.snoozedUntil
    self.snoozedAt = session.snoozedAt
    self.wokeAt = session.wokeAt
    self.wokeReason = session.wokeReason
    self.runtimeState = session.runtimeState
    self.pendingInputItemId = session.pendingInputItemId
    self.steeringInput = workCombineSteeringInput(
      session: session.steeringInput,
      chatSummary: chatSummary?.steeringInput
    )
    self.exitCode = session.exitCode
    self.isArchived = isArchived
    self.isMuted = isMuted
    self.isSelected = isSelected
    self.compact = compact
    self.subagentMark = subagentMark
    self.launchRail = compact ? nil : session.launchRail
    // A compact row has no line 1: it draws the marks on its one line (desktop parity).
    self.toolUse = liveSessionToolUse(session.toolUse, runtimeState: session.runtimeState, currentTurnStartedAt: session.currentTurnStartedAt)
    self.lead = session.lead
    self.leadAppearance = session.lead == nil
      ? .resting
      : leadAvatarAppearance(session: session, summary: chatSummary, crew: subagentMark, now: now)
    self.computerNote = computerNote
    // Not over a word that asks for the person, nor on a row that is put away.
    let isPutAway = row.phase == .settled || isArchived || session.isSnoozed(now: now)
    self.computerStatus = isPutAway || row.phase == .needsYou ? nil : computerStatus
  }

  var previewText: String? { previewLine?.text }
  var previewLinkify: Bool { previewLine?.linkify ?? false }
}

struct WorkSessionRow: View, Equatable {
  let session: TerminalSessionSummary
  let lane: LaneSummary?
  var pullRequest: LanePrTag? = nil
  let chatSummary: AgentChatSessionSummary?
  let status: String
  let isArchived: Bool
  var isMuted: Bool = false
  /// Open beside the list (the Duo, a wide iPad). A phone's list never marks
  /// the row it opened: the push would draw over a row being rebuilt.
  let isSelected: Bool
  var compact: Bool = false
  /// The parent's one mark for its nested subagents (count + worst state).
  var subagentMark: WorkNestedSubagentMark? = nil
  /// The singleton form: no lane header above this row, so the row shows the
  /// lane itself. Under a lane header the chip would just repeat the header.
  var showsLaneIdentity: Bool = true
  var waitingOnSubagent: Bool = false
  /// A card on the Duo's board: the time where the status would be, because
  /// the board's column is the status.
  var boardCard: Bool = false
  /// A row in the Duo's sessions column: the phone's card, with wider padding
  /// and the column's soft selection fill.
  var duoRow: Bool = false
  private let renderSignature: WorkSessionRowRenderSignature

  init(
    session: TerminalSessionSummary,
    lane: LaneSummary?,
    pullRequest: LanePrTag? = nil,
    chatSummary: AgentChatSessionSummary?,
    savedModel: String? = nil,
    status: String,
    isArchived: Bool,
    isMuted: Bool = false,
    isSelected: Bool,
    compact: Bool = false,
    subagentMark: WorkNestedSubagentMark? = nil,
    showsLaneIdentity: Bool = true,
    waitingOnSubagent: Bool = false,
    boardCard: Bool = false,
    duoRow: Bool = false,
    computerNote: WorkComputerNote? = nil,
    computerStatus: String? = nil
  ) {
    self.boardCard = boardCard
    self.duoRow = duoRow
    self.session = session
    self.lane = lane
    self.pullRequest = pullRequest
    self.chatSummary = chatSummary
    self.status = status
    self.isArchived = isArchived
    self.isMuted = isMuted
    self.isSelected = isSelected
    self.compact = compact
    self.subagentMark = subagentMark
    self.showsLaneIdentity = showsLaneIdentity
    self.waitingOnSubagent = waitingOnSubagent
    self.renderSignature = WorkSessionRowRenderSignature(
      session: session,
      lane: lane,
      pullRequest: pullRequest,
      chatSummary: chatSummary,
      savedModel: savedModel,
      status: status,
      isArchived: isArchived,
      isMuted: isMuted,
      isSelected: isSelected,
      compact: compact,
      subagentMark: subagentMark,
      showsLaneIdentity: showsLaneIdentity,
      waitingOnSubagent: waitingOnSubagent,
      computerNote: computerNote,
      computerStatus: computerStatus
    )
  }

  static func == (lhs: WorkSessionRow, rhs: WorkSessionRow) -> Bool {
    lhs.renderSignature == rhs.renderSignature
      && lhs.boardCard == rhs.boardCard
      && lhs.duoRow == rhs.duoRow
  }

  var body: some View {
    let _ = ScrollDiagnostics.shared.count(.workRowBody)
    // Read Dynamic Type below the equatable row, including in nested lists.
    WorkSessionRowLayoutSwitch(
      standard: {
        if compact {
          compactBody
        } else {
          standardBody
        }
      },
      accessible: { accessibleBody }
    )
  }

  private var compactProviderLogo: some View {
    providerMark(size: 20)
  }

  /// The row's provider mark: the one logo, or for a chat that handed off
  /// between providers, the overlapped stack with the current one on top.
  @ViewBuilder
  private func providerMark(size: CGFloat) -> some View {
    if let lead = renderSignature.lead {
      LeadAvatarView(
        lead: lead,
        seed: leadAvatarSeed(title: renderSignature.title, sessionId: session.id),
        appearance: renderSignature.leadAppearance,
        size: size,
        animated: false
      )
    } else if renderSignature.providerStack.count > 1 {
      WorkProviderLogoStack(
        providers: renderSignature.providerStack,
        tint: providerTintColor,
        size: size
      )
    } else {
      WorkProviderBareLogo(
        provider: chatSummary?.provider ?? session.toolType,
        fallbackSymbol: sessionSymbol(session, provider: chatSummary?.provider),
        tint: providerTintColor,
        size: size
      )
    }
  }

  private var compactBody: some View {
    HStack(alignment: .center, spacing: 8) {
      quietCompactContents
    }
    .padding(.horizontal, 4)
    .padding(.vertical, 8)
    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
    // No surface of its own: rows sit flush on the page, like the standard
    // row. The only fill is the selection's.
    .background(surfaceFill, in: RoundedRectangle(cornerRadius: 11, style: .continuous))
    // With no fill, the whole row still has to take the tap.
    .contentShape(Rectangle())
    .accessibilityElement(children: .combine)
    .modifier(WorkSessionRowAccessibilityLabelModifier(botId: renderSignature.parentBotId) { store in
      accessibilityLabel(botsStore: store)
    })
    .opacity(shouldRecede ? 0.7 : 1)
  }

  @ViewBuilder
  private var quietCompactContents: some View {
    compactProviderLogo
    lineageMark(font: .caption2)
    compactTitle
    // A quiet row in a Workstream Group can come from any lane: name it, so
    // two chats with one title in two lanes stay apart.
    if showsLaneIdentity {
      Text(renderSignature.laneName)
        .font(.caption2.weight(.medium))
        .foregroundStyle(laneTint.opacity(0.85))
        .lineLimit(1)
        .truncationMode(.tail)
        .layoutPriority(-2)
    }
    if let note = renderSignature.computerNote {
      WorkComputerNoteText(note: note)
        .layoutPriority(-2)
    }
    // Settled rows sit under a Settled header that already says it, so a
    // "Done" capsule on each one repeats the section (desktop draws none).
    if let badge = capsuleBadge, !isSettled {
      WorkSessionStatusCapsule(badge: badge)
    }
    subagentMarkView
    Spacer(minLength: 6)
    if !renderSignature.toolUse.isEmpty {
      WorkSessionToolUseMarks(uses: renderSignature.toolUse)
    }
    if isPendingSyncCreation {
      compactPendingSyncLabel
    } else {
      Text(renderSignature.activityAge)
        .font(.caption2.monospacedDigit())
        .foregroundStyle(ADEColor.textMuted)
        .lineLimit(1)
    }
  }

  private var compactTitle: some View {
    Text(chatSummary?.title ?? session.title)
      .font(.caption.weight(.semibold))
      .foregroundStyle(ADEColor.textPrimary)
      .lineLimit(1)
      .truncationMode(.tail)
      // Desktop nested/quiet compact titles are `min-w-0 flex-1 truncate` so a
      // long name cannot shove the trailing logo and status off the card.
      .frame(minWidth: 0, alignment: .leading)
      .layoutPriority(-1)
  }

  private var compactPendingSyncLabel: some View {
    Text(renderSignature.statusLabel ?? workPendingChatCreationLabel(session))
      .font(.caption2.weight(.semibold))
      .foregroundStyle(ADEColor.textMuted)
      .lineLimit(1)
  }

  /// Whether the row has a line above its title. Only what the row is, or what
  /// the person did to it, may add that line: a mark that comes and goes with
  /// the work (a tool in use, a subagent, a goal, a side chat) joins whichever
  /// line is there, so a row never grows or shrinks while agents work.
  private var showsLineOne: Bool {
    showsLaneIdentity
      || renderSignature.pinned
      || renderSignature.isMuted
      || renderSignature.isSubagent
      || showsScoutLineage
  }

  /// Fixed semantic roles: the lane line (only on a row that has one), the
  /// title (which takes the trailing status slot when there is no lane line),
  /// and the latest word beside the provider's mark.
  private var standardBody: some View {
    sessionCardSurface {
      VStack(alignment: .leading, spacing: 3) {
        if showsLineOne {
          lineOne
        }
        lineTwo
        lineThree
      }
    }
  }

  @ViewBuilder
  private var lineOneTrailingSlot: some View {
    if boardCard, renderSignature.computerStatus == nil {
      // The board's column is the status; the card says when.
      Text(renderSignature.activityAge)
        .font(.caption2.monospacedDigit())
        .foregroundStyle(ADEColor.textMuted)
        .fixedSize()
    } else {
      statusSlot(wraps: false)
    }
  }

  /// Leading chrome glyphs, the lane and its git state (headerless rows only),
  /// subagent identity, then the one status slot hard against the trailing edge.
  ///
  /// The leading identity cluster is the only flexible child. Its lane text
  /// tail-truncates inside the width left after the fixed git/subagent/status
  /// affordances are measured, so the lane remains readable without allowing a
  /// long name to starve the status word.
  private var lineOne: some View {
    heldLine(.caption) {
      if renderSignature.pinned {
        // Muted, matching desktop: pinning is an ordering fact, not a state, and
        // accent belongs to interaction.
        Image(systemName: "pin.fill")
          .font(.caption2)
          .foregroundStyle(ADEColor.textMuted)
          .fixedSize()
      }
      if isMuted {
        Image(systemName: "bell.slash")
          .font(.caption2)
          .foregroundStyle(ADEColor.textMuted)
          .fixedSize()
      }
      goalAndSideChatMarks
      HStack(spacing: 5) {
        if showsLaneIdentity {
          laneChip
          laneGitState
          if let laneNote {
            WorkComputerNoteText(note: laneNote)
              .fixedSize()
          }
        }
        lineageMark(font: .caption2)
        subagentMarkView
      }
      .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)
      if !renderSignature.toolUse.isEmpty {
        WorkSessionToolUseMarks(uses: renderSignature.toolUse)
      }
      lineOneTrailingSlot
    }
  }

  @ViewBuilder
  private var goalAndSideChatMarks: some View {
    if let goal = renderSignature.activeGoal {
      // Amber while the goal is active, muted when paused or limited — the
      // same quiet glyph desktop's SessionCard draws.
      Image(systemName: "target")
        .font(.caption2.weight(.semibold))
        .foregroundStyle(goal.status == "active" ? ADEColor.warning : ADEColor.textMuted)
        .fixedSize()
        .accessibilityHidden(true)
    }
    if renderSignature.hasSideChat {
      // One box for both forms: the answering spinner is taller than the glyph.
      WorkSideChatPresenceMark(font: .caption2, answering: renderSignature.sideChatAnswering)
        .frame(width: 14, height: 14)
    }
  }

  /// A line as tall as its text would be at `font`, whichever marks are on it.
  private func heldLine<Content: View>(
    _ font: Font,
    @ViewBuilder _ content: () -> Content
  ) -> some View {
    ZStack(alignment: .leading) {
      Text(verbatim: " ")
        .font(font)
        .accessibilityHidden(true)
      HStack(spacing: 5, content: content)
    }
  }

  /// Lineage state on this row: a real Scout replaces the generic subagent
  /// arrow; legacy `parentIdentityKey == "cto"` rows without a `parentBotId`
  /// never show an outdated CTO badge (they keep the subagent arrow only if
  /// `isSubagent` is true).
  private var rowLineage: WorkSessionRowLineage {
    workSessionRowLineage(
      isSubagent: renderSignature.isSubagent,
      parentBotId: renderSignature.parentBotId
    )
  }

  private var showsScoutLineage: Bool {
    if case .scout = rowLineage { return true }
    return false
  }

  /// The parent's one mark for its nested subagents. The children are listed
  /// only in this chat's Chat Info, so the row says how many and the worst
  /// state among them, and nothing else.
  @ViewBuilder
  private var subagentMarkView: some View {
    if let mark = renderSignature.subagentMark {
      WorkNestedSubagentMarkLabel(mark: mark)
    }
  }

  /// Who spawned this row, as one mark.
  ///
  /// Informational, unlike desktop's chip, which is also a button to the scout's
  /// page. Row-internal navigation targets are not a shape this list has: the
  /// subagent glyph beside it has never been tappable, and the row's own tap
  /// target opens the session.
  ///
  /// `font` is a parameter rather than an outer modifier because the leaves set
  /// their own — an outer `.font` would lose to them — and the accessible
  /// layout draws this one size larger than the packed line-1 form does.
  @ViewBuilder
  private func lineageMark(font: Font, avatarSize: CGFloat = 14) -> some View {
    switch rowLineage {
    case .subagent:
      // The "reporting" arrow, the same mark as the chat's "Reporting to" link
      // and desktop's row glyph. Muted: lineage is identity, not status.
      Image(systemName: "arrow.turn.up.left")
        .font(font.weight(.semibold))
        .foregroundStyle(ADEColor.textMuted)
        .fixedSize()
        .accessibilityHidden(true)
    case .scout(let botId):
      WorkParentScoutBadge(botId: botId, font: font, avatarSize: avatarSize)
        .fixedSize()
        .accessibilityHidden(true)
    case .none:
      EmptyView()
    }
  }

  private var lineTwo: some View {
    HStack(alignment: .firstTextBaseline, spacing: 6) {
      titleView(lineLimit: boardCard ? 2 : 1)

      // Only on a headerless row. Under a lane header the PR already sits on the
      // header, so rendering it per row prints the same "#14 Open" down the
      // whole section. A board column is narrow, so there the PR moves to the
      // latest-word line and the title keeps the whole width.
      if showsLaneIdentity, !boardCard, let pullRequest {
        WorkLanePrIndicator(tag: pullRequest)
          .fixedSize()
      }

      if !showsLineOne {
        if hasLiveMarks { titleLineMarks }
        lineOneTrailingSlot
      }
    }
  }

  private var hasLiveMarks: Bool {
    renderSignature.activeGoal != nil
      || renderSignature.hasSideChat
      || renderSignature.subagentMark != nil
      || !renderSignature.toolUse.isEmpty
  }

  /// The live marks of a row with no lane line. All of them fit under the
  /// title's own height, so they take width from the title and never add any.
  private var titleLineMarks: some View {
    HStack(spacing: 5) {
      goalAndSideChatMarks
      subagentMarkView
      if !renderSignature.toolUse.isEmpty {
        WorkSessionToolUseMarks(uses: renderSignature.toolUse, limit: 2)
      }
    }
    .fixedSize()
    .alignmentGuide(.firstTextBaseline) { $0.height * 0.8 }
  }

  /// What became of the lane's computer stands beside the lane's name.
  private var laneNote: WorkComputerNote? {
    renderSignature.computerNote.flatMap { $0.isAboutLink ? nil : $0 }
  }

  /// The link's note takes the latest word's line: it needs the width, and the
  /// row keeps its height when the note comes and goes.
  private var linkNote: WorkComputerNote? {
    renderSignature.computerNote.flatMap { $0.isAboutLink ? $0 : nil }
  }

  private func linkNoteLine(_ note: WorkComputerNote, lineLimit: Int) -> some View {
    WorkComputerNoteText(note: note, lineLimit: lineLimit)
      .frame(maxWidth: .infinity, alignment: .leading)
  }

  private var lineThree: some View {
    HStack(spacing: 6) {
      if let linkNote {
        linkNoteLine(linkNote, lineLimit: 1)
      } else if renderSignature.previewText != nil {
        previewView(lineLimit: 1)
      } else {
        quietPreview(lineLimit: 1)
      }
      supplementaryLabels
      trailingProviderMark
    }
  }

  /// The preview line of a session that has said nothing yet, so its first
  /// words land in a line that is already there.
  private func quietPreview(lineLimit: Int) -> some View {
    Text(quietPreviewText)
      .font(.caption2)
      .foregroundStyle(ADEColor.textMuted)
      .lineLimit(lineLimit, reservesSpace: true)
      .truncationMode(.tail)
      .frame(maxWidth: .infinity, alignment: .leading)
  }

  private var quietPreviewText: String {
    if isPendingSyncCreation { return "Tap to view or copy prompt" }
    let model = shortModelLabel(renderSignature.model)
    return model.isEmpty ? shortProviderLabel(renderSignature.provider) : model
  }

  @ViewBuilder
  private var supplementaryLabels: some View {
    if !isPendingSyncCreation, isArchived {
      // Neutral, not amber. Archived is true but not actionable, and amber is
      // spent exclusively on "your move" — an amber chip here would compete
      // with the one status word that is allowed to claim a human.
      Text("Archived")
        .font(.caption2.monospaced().weight(.medium))
        .foregroundStyle(ADEColor.textMuted)
        .fixedSize()
    }

    if let exitCode = failedExitCode {
      Text("Exit \(exitCode)")
        .font(.caption2.monospaced().weight(.medium))
        .foregroundStyle(ADEColor.danger)
        .fixedSize()
    }

    // Only when nothing else claims this line: a board column is too narrow
    // for the PR beside Pending sync, ARCHIVED or an EXIT code.
    if boardCard, showsLaneIdentity, !isPendingSyncCreation, !isArchived,
       failedExitCode == nil, let pullRequest {
      WorkLanePrIndicator(tag: pullRequest)
        .fixedSize()
    }
  }

  private var trailingProviderMark: some View {
    providerMark(size: 18)
      .opacity(0.75)
      .fixedSize()
  }

  /// At accessibility sizes every element wants the full width, so competing for
  /// one line stops being honest. The row stacks instead: status first (it is
  /// what should be read first), then the title and preview at up to two lines,
  /// then the lane. The pin/mute glyphs and the EXIT chip leave the VISUAL row —
  /// they never leave `accessibilityLabel`, which is built from the raw session,
  /// not from what was rendered. The live marks share the first line, which is
  /// always there, and the preview keeps both its lines, so this layout holds
  /// its height as well.
  private var accessibleBody: some View {
    sessionCardSurface {
      VStack(alignment: .leading, spacing: 6) {
        heldLine(.callout) {
          trailingProviderMark
          subagentMarkView
          if !renderSignature.toolUse.isEmpty {
            WorkSessionToolUseMarks(uses: renderSignature.toolUse)
          }
        }
        statusSlot(wraps: true)

        titleView(lineLimit: 2)

        if let linkNote {
          linkNoteLine(linkNote, lineLimit: 2)
        } else if renderSignature.previewText != nil {
          previewView(lineLimit: 2)
        } else {
          quietPreview(lineLimit: 2)
        }

        // The accessible layout stacks what line 1 packs across, so it carries
        // the same lineage mark — at the larger size this layout uses
        // throughout, which is what the subagent glyph here already used.
        lineageMark(font: .caption, avatarSize: 16)

        if showsLaneIdentity && !compact {
          laneChip
          laneGitState
          if let laneNote {
            WorkComputerNoteText(note: laneNote)
          }
          if let pullRequest {
            WorkLanePrIndicator(tag: pullRequest)
          }
        }
      }
    }
  }

  /// The card's own horizontal padding. Section headers, lane cluster
  /// headings and group trailing counts read it too, so a header's text and
  /// its rows' text share one left edge and one right edge.
  static func cardHorizontalPadding(wide: Bool) -> CGFloat { wide ? 10 : 4 }

  /// Interaction owns the surface. Background, border and shadow are reserved
  /// for selection and press; state never spends them — and at rest there is
  /// no surface at all: rows sit flush on the page, separated by the list's
  /// hairlines, not by card edges.
  ///
  /// This card used to paint its whole body in the provider's brand hue
  /// (`providerTintColor.opacity(0.12)` fill, a 0.25 stroke), and `providerTint`
  /// maps Claude to amber — so every Claude row was already amber, and the amber
  /// "Needs you" badge that is supposed to mean *your move* stopped registering.
  /// Status now lives in exactly one place: the right-anchored slot on line 1.
  private func sessionCardSurface<Content: View>(@ViewBuilder _ content: () -> Content) -> some View {
    content()
      .padding(.horizontal, Self.cardHorizontalPadding(wide: duoRow))
      .padding(.vertical, duoRow ? 11 : 10)
      .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
      .background(surfaceFill, in: RoundedRectangle(cornerRadius: duoRow ? 14 : 12, style: .continuous))
      .contentShape(Rectangle())
      .overlay(alignment: .bottom) { launchRailLine }
      .accessibilityElement(children: .combine)
      .modifier(WorkSessionRowAccessibilityLabelModifier(botId: renderSignature.parentBotId) { store in
        accessibilityLabel(botsStore: store)
      })
      .adeInspectable(
        "Work.Session.Row",
        metadata: [
          "sessionId": session.id,
          "laneId": session.laneId,
          "laneName": session.laneName,
          "title": chatSummary?.title ?? session.title
        ]
      )
      .opacity(shouldRecede ? 0.7 : 1)
  }

  private var surfaceFill: Color {
    isSelected ? ADEColor.accent.opacity(duoRow ? 0.14 : 0.12) : .clear
  }

  /// Only filed rows with a timestamp alone recede. A usage limit can own
  /// the status slot even when its underlying session is idle.
  private var shouldRecede: Bool {
    renderSignature.statusLabel == nil && renderSignature.computerStatus == nil
  }

  /// The lane, stated once and only where nothing above the row states it.
  ///
  /// Tail truncation, never middle. Middle truncation at a negative layout
  /// priority turned a lane called "Ok Needs Closing Issue" into
  /// "Ok Need…osing Issue" — a name mangled into something the eye parses as a
  /// status string. The lane-coloured dot that sat beside it is gone for the same
  /// reason: a coloured dot on a row that also carries state reads as state.
  private var laneChip: some View {
    HStack(spacing: 3) {
      WorkLaneLogoMark(color: laneTint, laneIcon: renderSignature.laneIcon, emoji: renderSignature.laneEmoji, size: 11)
      Text(renderSignature.laneName)
        .font(.caption2.weight(.semibold))
        .foregroundStyle(laneTint)
        .lineLimit(1)
        .truncationMode(.tail)
    }
    .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)
  }

  /// Dirty / ahead / behind for the lane, on `showsLaneIdentity` rows only.
  ///
  /// A LANE header owns this fact wherever there is one — stating it once per
  /// lane instead of identically on every row of it is the whole point of moving
  /// it there. But a lane with exactly one top-level session renders a
  /// headerless `Section`, which is the common shape, and a status/time section
  /// spans lanes so its header cannot speak for any of them. In both cases the
  /// state would otherwise be unreachable anywhere in the Work tab. `laneChip`
  /// is rendered under exactly the same condition, so the two travel together
  /// and this can never print on every row of a lane again.
  ///
  /// Muted and `.fixedSize()`: this is context, not a call to action, and line 1
  /// still owes its elastic width to the leading identity cluster. Nothing is drawn
  /// when the worktree is clean and level — an always-present "0 ahead, 0
  /// behind" would be chrome. Colour never carries the meaning: the dot is
  /// accompanied by the arrow counts, and VoiceOver gets the words.
  @ViewBuilder
  private var laneGitState: some View {
    if laneGitStateIsNoteworthy {
      HStack(spacing: 5) {
        if renderSignature.laneDirty {
          Circle()
            .fill(ADEColor.warning.opacity(0.85))
            .frame(width: 5, height: 5)
        }
        if renderSignature.laneAhead > 0 {
          laneGitCountChip(symbol: "arrow.up", count: renderSignature.laneAhead)
        }
        if renderSignature.laneBehind > 0 {
          laneGitCountChip(symbol: "arrow.down", count: renderSignature.laneBehind)
        }
      }
      .foregroundStyle(ADEColor.textMuted)
      .fixedSize()
      .accessibilityElement(children: .ignore)
      .accessibilityLabel(laneGitStateAccessibilityLabel)
    }
  }

  private var laneGitStateIsNoteworthy: Bool {
    renderSignature.laneDirty || renderSignature.laneAhead > 0 || renderSignature.laneBehind > 0
  }

  private func laneGitCountChip(symbol: String, count: Int) -> some View {
    HStack(spacing: 1) {
      Image(systemName: symbol)
        // Sized off the caption text style rather than a fixed point size, so
        // the arrow grows with the count beside it under Dynamic Type.
        .font(.caption2.weight(.bold))
      Text("\(count)")
        .font(.caption2.monospacedDigit())
    }
  }

  private var laneGitStateAccessibilityLabel: String {
    var parts: [String] = []
    if renderSignature.laneDirty { parts.append("uncommitted changes") }
    if renderSignature.laneAhead > 0 { parts.append("\(renderSignature.laneAhead) ahead") }
    if renderSignature.laneBehind > 0 { parts.append("\(renderSignature.laneBehind) behind") }
    return parts.joined(separator: ", ")
  }

  private var laneTint: Color {
    if renderSignature.laneArchived { return ADEColor.textMuted }
    return LaneColorPalette.color(forHex: lane?.color) ?? ADEColor.textSecondary
  }

  /// Whether a title changing under the reader deserves the flash.
  ///
  /// The flash exists to explain a name that moved on its own — the agent's
  /// generated title replacing the seed. A person who just renamed their own
  /// chat needs no explanation, so a manual name suppresses it.
  ///
  /// Deliberately absent from `WorkSessionRowRenderSignature`: it changes only
  /// alongside a rename, which moves `title` and reopens the gate anyway, and a
  /// change confined to this flag has nothing to redraw.
  /// Only the session row carries the flag — `AgentChatSessionSummary` has no
  /// `manuallyNamed`, so there is nothing to fall back to.
  private var flashesOnRename: Bool {
    session.manuallyNamed != true
  }

  /// The row's ONE status slot. When there is no status word — settled, and only
  /// settled — the slot renders the compact timestamp instead, which is the same
  /// contract as desktop's `SessionStatusSlot` timestamp fallback: down in the
  /// quiet tail the section is the status, and "when" is the only thing left
  /// worth reading.
  @ViewBuilder
  private func statusSlot(wraps: Bool) -> some View {
    if let word = renderSignature.computerStatus {
      WorkSessionRowStatusSlot(
        label: word,
        tone: .blue,
        glyph: .working,
        showsElapsed: false,
        elapsedSince: nil,
        wraps: wraps
      )
    } else if let label = renderSignature.statusLabel, let tone = renderSignature.statusTone {
      WorkSessionRowStatusSlot(
        label: label,
        tone: tone,
        glyph: renderSignature.statusGlyph,
        showsElapsed: renderSignature.showsElapsed,
        elapsedSince: workParsedDate(renderSignature.statusElapsedSince),
        wraps: wraps,
        // The slot pulses once when this flips true underneath a reader who is
        // already looking at the row. Passing the phase rather than a trigger
        // keeps the decision in the leaf, which is the only view that knows
        // whether it was on screen for the transition.
        needsYou: renderSignature.canonicalPhase == .needsYou,
        steeringInput: renderSignature.steeringInput
      )
    } else {
      HStack(spacing: 4) {
        if isSettled {
          // Hollow, not filled: settled work is put away, and the ring says that
          // without spending a solid dot on it. Same treatment as before — it has
          // only moved from line 2 into the slot it belongs in.
          Circle()
            .strokeBorder(rowTint.opacity(0.7), lineWidth: 1)
            .frame(width: 6, height: 6)
        }
        Text(renderSignature.activityAge)
          .font(.caption2.monospacedDigit())
          .foregroundStyle(ADEColor.textMuted)
          .lineLimit(1)
      }
      .fixedSize(horizontal: !wraps, vertical: false)
    }
  }

  /// The title, shared by both bodies. Only the line limit differs between them
  /// — the accent and the rename flash are the same facts at every type size.
  private func titleView(lineLimit: Int) -> some View {
    WorkSessionRowTitle(
      title: chatSummary?.title ?? session.title,
      accent: laneTint,
      flashesOnRename: flashesOnRename,
      lineLimit: lineLimit
    )
  }

  /// A launch still setting up this row's lane: the shared segmented rail, the
  /// same one the setup card and desktop rows draw. It lies in the card's
  /// bottom padding, so the row keeps its height when the setup ends.
  @ViewBuilder
  private var launchRailLine: some View {
    if let rail = renderSignature.launchRail, !rail.isEmpty {
      WorkChatLaunchRowRail(segments: rail)
        .padding(.horizontal, Self.cardHorizontalPadding(wide: duoRow))
        .padding(.bottom, 3)
    }
  }

  /// The italic line-3 preview. Same reason as `titleView`: one place decides
  /// whether the preview linkifies, so the two bodies cannot drift on it.
  @ViewBuilder
  private func previewView(lineLimit: Int) -> some View {
    if let preview = renderSignature.previewText {
      Text(workLinkifiedPreview(preview, linkify: renderSignature.previewLinkify))
        .font(.caption2.italic())
        .foregroundStyle(ADEColor.textMuted)
        .lineLimit(lineLimit, reservesSpace: true)
        .truncationMode(.tail)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
  }

  /// 0 is success, and 130 (SIGINT) / 143 (SIGTERM) are how a person or ADE stops
  /// a runtime on purpose. Painting those red would make every deliberate stop
  /// look like a crash.
  private var failedExitCode: Int? {
    guard let code = renderSignature.exitCode, ![0, 130, 143].contains(code) else { return nil }
    return code
  }

  var providerTintColor: Color {
    providerTint(chatSummary?.provider ?? session.toolType)
  }

  /// The row's status capsule, in the full shared vocabulary — needs you,
  /// failed, stale, working, planning, done. Nil for the resting states, so the
  /// row never shifts layout to say that nothing is happening.
  ///
  /// Read from the signature, never re-derived. The signature is built on the
  /// detached presentation rebuild; deriving the same fact again here would run
  /// it on a LATER clock and outside the equality gate, so a row could show a
  /// capsule and a status slot that disagree across a stale boundary.
  var capsuleBadge: SessionBadge? { renderSignature.badge }

  /// Same rule as `capsuleBadge`: the phase the row was BUILT with, not a fresh
  /// one, so the settled ring and the status slot cannot disagree.
  var isSettled: Bool { renderSignature.canonicalPhase == .settled }

  var isPendingSyncCreation: Bool {
    workIsPendingChatCreationSession(session)
  }

  /// The phase hue, read through the shared tone table rather than the coarse
  /// four-value status string. Now spent on exactly one mark — the settled
  /// hollow ring in the status slot — since the row no longer carries a separate
  /// status dot that could tell a different story from the status word.
  var rowTint: Color {
    if isPendingSyncCreation { return ADEColor.textMuted }
    if isArchived { return ADEColor.warning }
    return ADEColor.activityText(for: renderSignature.rowTone)
  }

  /// Built from the raw session, never from what was rendered.
  ///
  /// That distinction is load-bearing now that the row sheds chrome under
  /// Dynamic Type and hides the lane chip and the PR under a section header: a
  /// fact that leaves the VISUAL row must not leave VoiceOver with it. Every
  /// clause below reads a model field, not a view.
  @MainActor
  var accessibilityLabel: String {
    accessibilityLabel(botsStore: nil)
  }

  @MainActor
  func accessibilityLabel(botsStore: BotsStore?) -> String {
    let effectiveStatus = renderSignature.computerStatus
      ?? renderSignature.statusLabel
      ?? sessionStatusLabel(for: status)
    var parts = [chatSummary?.title ?? session.title, renderSignature.laneName, effectiveStatus]
    if renderSignature.lead != nil {
      parts.append("Lead")
    }
    if renderSignature.steeringInput && renderSignature.statusGlyph == .working {
      parts.append("has a question")
    }
    // The glyphs are `accessibilityHidden`, so the lineage has to be stated
    // here or it is colour-and-shape-only meaning. "Started by <ScoutName>" is
    // the more specific answer and stands in for "subagent".
    switch rowLineage {
    case .scout(let botId):
      let scout = workResolveParentScoutDisplay(botId: botId, store: botsStore ?? .shared)
      parts.append(scout.startedByAccessibilityLabel)
    case .subagent:
      parts.append("reports to another chat")
    case .none:
      break
    }
    if let mark = renderSignature.subagentMark {
      parts.append(mark.accessibilityLabel)
    }
    if let tools = sessionToolUseAccessibilityText(renderSignature.toolUse) {
      parts.append(tools)
    }
    if let model = renderSignature.model, !model.isEmpty {
      parts.append(shortModelLabel(model))
    }
    // The stack's own label is swallowed by the combined row, so the handoff
    // history is said here, on every layout.
    if renderSignature.providerStack.count > 1 {
      parts.append("handed off: \(renderSignature.providerStack.map(providerLabel).joined(separator: " → "))")
    } else if let provider = renderSignature.provider, !provider.isEmpty {
      parts.append(providerLabel(provider))
    }
    if let goal = renderSignature.activeGoal {
      parts.append(workSessionActiveGoalTitle(goal))
    }
    if renderSignature.hasSideChat {
      parts.append((renderSignature.sideChatAnswering ? workSideChatAnsweringLabel : workSideChatPresenceLabel).lowercased())
    }
    if let pullRequest {
      parts.append("pull request #\(pullRequest.githubPrNumber), \(lanePrStateLabel(pullRequest.state))")
    }
    if let exitCode = failedExitCode {
      parts.append("exited with code \(exitCode)")
    }
    if session.pinned {
      parts.append("pinned")
    }
    if isMuted {
      parts.append("notifications muted")
    }
    if isArchived {
      parts.append("archived")
    }
    // The card combines its children and then overrides the label, so the git
    // chips' own label never reaches VoiceOver — it has to be stated here or the
    // dot would be colour-only meaning. Headerless rows only, matching what is
    // drawn: under a header the header says it.
    if showsLaneIdentity && laneGitStateIsNoteworthy {
      parts.append(laneGitStateAccessibilityLabel)
    }
    if let note = renderSignature.computerNote {
      parts.append(note.spoken(now: Date()))
    }
    if isSettled {
      parts.append("settled")
    }
    // Snooze and woke are NOT appended here. The status slot already speaks for
    // both — `workSessionStatusSlot` puts "wakes in 30m" or "Woke" in the slot
    // ahead of the phase — so `statusLabel` above is that sentence. Saying it
    // again read as "wakes in 30m, snoozed wakes in 30m" to VoiceOver, and it was
    // a third derivation of the same fact on a third clock.
    return parts.joined(separator: ", ")
  }
}

/// Picks the session row's layout for the current Dynamic Type size.
///
/// A leaf rather than an `@Environment` read on `WorkSessionRow` itself: that row
/// is rendered through `.equatable()`, so an environment dependency declared up
/// there can be short-circuited by the equality check. Declared here, the
/// dependency belongs to a view whose body always re-evaluates when the trait
/// changes.
private struct WorkSessionRowLayoutSwitch<Standard: View, Accessible: View>: View {
  @Environment(\.dynamicTypeSize) private var dynamicTypeSize

  let standard: () -> Standard
  let accessible: () -> Accessible

  init(
    @ViewBuilder standard: @escaping () -> Standard,
    @ViewBuilder accessible: @escaping () -> Accessible
  ) {
    self.standard = standard
    self.accessible = accessible
  }

  var body: some View {
    if dynamicTypeSize.isAccessibilitySize {
      accessible()
    } else {
      standard()
    }
  }
}

/// The row's title, plus the one moment it needs to explain itself.
///
/// A chat is created with a seed name and renamed later by the agent that ran
/// it, so a reader watching the list sees a row's name change with no input of
/// their own. Desktop answers that by flashing the title's background in the
/// lane accent for about 900ms (`SessionCard.tsx:906-920`) — long enough to draw
/// the eye to what moved, short enough to leave nothing behind.
///
/// A leaf for the same reason the status slot is one: `WorkSessionRow` renders
/// through `.equatable()`, so the reduce-motion environment read and the
/// transient flash state both belong to a view that always re-evaluates rather
/// than to one whose body can be short-circuited. The `@State` survives across
/// updates because rows carry `.id(session.id)`, so SwiftUI keeps this view's
/// identity as long as the session stays in the list.
private struct WorkSessionRowTitle: View {
  let title: String
  /// The lane accent. The flash is the one place a lane hue touches the card
  /// body, and it is gone in under a second.
  let accent: Color
  /// False when the user named this chat themselves — see `flashesOnRename`.
  let flashesOnRename: Bool
  var lineLimit: Int = 1

  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var flashing = false

  var body: some View {
    Text(title)
      .font(.subheadline.weight(.semibold))
      .foregroundStyle(ADEColor.textPrimary)
      .lineLimit(lineLimit)
      .truncationMode(.tail)
      // Before the flexible frame, so the flash hugs the words instead of
      // painting the full row width behind a short title. A background never
      // participates in layout, so nothing here can move the card.
      .background {
        RoundedRectangle(cornerRadius: 4, style: .continuous)
          .fill(accent.opacity(flashing ? 0.3 : 0))
          .padding(.horizontal, -4)
          .padding(.vertical, -2)
          .allowsHitTesting(false)
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      .onChange(of: title) { _, _ in
        // Reduce motion takes the whole thing, not a shortened version of it:
        // there is no cross-fade and no flash, just the new title. A brief
        // colour wash IS the animation here, so softening it would still be one.
        guard flashesOnRename, !reduceMotion else { return }
        // Unanimated on, animated off. The wash should already be there when the
        // new title lands — fading it in would draw the eye after the change it
        // is supposed to announce.
        flashing = true
        withAnimation(ADEMotion.standard(reduceMotion: reduceMotion).delay(0.3)) {
          flashing = false
        }
      }
  }
}

/// The Work row's one status slot.
///
/// A separate leaf view for exactly one reason: the elapsed ticker.
/// `TimelineView(.periodic(by: 1))` re-evaluates only its own body, so a running
/// row redraws a single `Text` each second instead of invalidating every visible
/// row — which is why the elapsed VALUE is deliberately absent from
/// `WorkSessionRowRenderSignature` while `showsElapsed` is present.
/// The one status slot, shared with the Activity drawer.
///
/// Internal rather than private on purpose: the Activity rows render the same
/// anatomy as a Work session card, and a lookalike slot built next to this one
/// is precisely how the two surfaces came to describe one session with
/// different words, weights and tick behaviour.
struct WorkSessionRowStatusSlot: View {
  let label: String
  let tone: ActivityTone
  let glyph: ActivityGlyph?
  let showsElapsed: Bool
  /// Elapsed counts from when the session entered its activity ("Testing")
  /// when the row shows one, else from the chat summary's
  /// `currentTurnStartedAt`, matching desktop's `sessionElapsedAnchor`. Without
  /// either, iOS falls back to the row's activity timestamp; desktop and CLI
  /// fall back directly to last activity.
  let elapsedSince: Date?
  /// Accessibility sizes let the slot wrap instead of holding one line.
  var wraps: Bool = false
  /// The row is asking for a human right now. Only a TRANSITION into this state
  /// pulses; the steady state does nothing.
  var needsYou: Bool = false
  /// Live Codex steering pip. Shown only while the slot is the working glyph.
  var steeringInput: Bool = false

  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var pulsing = false

  var body: some View {
    HStack(spacing: 3) {
      if let glyph {
        // Sized via the text style, not a point size, so the mark scales with
        // the label it sits beside.
        Image(systemName: glyph.systemImage)
          .font(.caption2.weight(.semibold))
      }
      if showsElapsed, let elapsedSince {
        TimelineView(.periodic(from: .now, by: 1)) { context in
          Text(tickerLabel(since: elapsedSince, now: context.date))
            .font(.caption2.weight(.semibold).monospacedDigit())
        }
      } else {
        Text(label)
          .font(.caption2.weight(.semibold))
      }
      if steeringInput, glyph == .working {
        Text("?")
          .font(.caption2.weight(.semibold))
          .accessibilityLabel("has a question")
      }
    }
    .foregroundStyle(ADEColor.activityText(for: tone))
    .lineLimit(wraps ? 2 : 1)
    // The word always shows: it is the deliverable, and the glyph set is
    // deliberately partial (snoozed and woke have no glyph).
    .fixedSize(horizontal: !wraps, vertical: false)
    // `scaleEffect` and not a size or padding change: it is drawn, not laid out,
    // so a pulsing row cannot nudge line 1's width and re-truncate the lane name
    // beside it.
    .scaleEffect(pulsing ? 1.12 : 1)
    .onChange(of: needsYou) { wasNeedsYou, isNeedsYou in
      // ONE pulse, on the way in only. `onChange` never fires on first
      // appearance, which is the whole reason the trigger lives here instead of
      // in an `onAppear` comparison: a row scrolled into view already in
      // needs-you is not news, it is just the list.
      //
      // A row arriving from settled misses this, because settled resolves to a
      // nil presentation and renders the timestamp branch instead — the slot is
      // constructed fresh and has no previous value to differ from. Accepted:
      // the alternative is a trigger in the parent, which would put transient
      // animation state behind the row's equality gate.
      guard isNeedsYou, !wasNeedsYou, !reduceMotion else { return }
      // `emphasis`, never `ADEMotion.pulse` — that one is `repeatForever` and
      // would leave the row breathing for as long as it is on screen.
      withAnimation(ADEMotion.emphasis(reduceMotion: reduceMotion)) { pulsing = true }
      withAnimation(ADEMotion.quick(reduceMotion: reduceMotion).delay(0.22)) { pulsing = false }
    }
  }

  private func tickerLabel(since: Date, now: Date) -> String {
    let elapsed = ActivityRowPresentation.formatDuration(now.timeIntervalSince(since))
    if let elapsed {
      return "\(label) \(elapsed)"
    }
    return label
  }
}

/// What lineage badge a Work row displays. A real Scout (`parentBotId != nil`)
/// replaces the generic subagent arrow; legacy rows without a `parentBotId`
/// keep the subagent arrow only when `isSubagent` is true and never show a CTO
/// pill or brain icon.
enum WorkSessionRowLineage: Equatable {
  case none
  case subagent
  case scout(botId: String)
}

func workSessionRowLineage(
  isSubagent: Bool,
  parentBotId: String?
) -> WorkSessionRowLineage {
  if let botId = nonEmptyTrimmed(parentBotId) {
    return .scout(botId: botId)
  }
  return isSubagent ? .subagent : .none
}

/// Resolved live display details for a real Scout parent (`parentBotId`).
struct WorkParentScoutDisplay: Equatable {
  let botId: String
  let look: BotLook?
  let fullName: String?
  let displayName: String
  let startedByAccessibilityLabel: String
}

@MainActor
func workResolveParentScoutDisplay(
  botId: String,
  store: BotsStore = .shared
) -> WorkParentScoutDisplay {
  let bot = store.bot(botId)
  let fullName = nonEmptyTrimmed(bot?.name)
  let displayName = fullName ?? Brand.botNoun
  // Never substitute another Scout's face (e.g. `BotsIconArt.frontLooks(1)`)
  // while `BotsStore` is still loading or if the Scout was deleted.
  let look: BotLook? = bot?.look
  let startedBy = fullName.map { "started by \($0)" } ?? "started by a \(Brand.botNoun.lowercased())"
  return WorkParentScoutDisplay(
    botId: botId,
    look: look,
    fullName: fullName,
    displayName: displayName,
    startedByAccessibilityLabel: startedBy
  )
}

/// Live mini Scout mascot icon for a Work row.
/// Its own leaf view observing `BotsStore.shared`, so only Scout-child rows
/// follow Scout look changes in real time while non-Scout rows stay behind
/// `WorkSessionRow`'s equality gate.
struct WorkParentScoutBadge: View {
  let botId: String
  var font: Font = .caption2
  var avatarSize: CGFloat = 14
  @ObservedObject private var store = BotsStore.shared

  var body: some View {
    let scout = workResolveParentScoutDisplay(botId: botId, store: store)
    if let look = scout.look {
      BotAvatarView(look: look, size: avatarSize, state: .still)
    } else {
      Image(systemName: "arrow.turn.up.left")
        .font(font.weight(.semibold))
        .foregroundStyle(ADEColor.textMuted)
    }
  }
}

/// Keeps VoiceOver's "started by <ScoutName>" live on Scout-child rows without
/// making non-Scout rows subscribe to `BotsStore.shared`.
private struct WorkSessionRowAccessibilityLabelModifier: ViewModifier {
  let botId: String?
  let makeLabel: @MainActor (BotsStore?) -> String

  func body(content: Content) -> some View {
    if botId != nil {
      content.modifier(LiveScoutLabel(makeLabel: makeLabel))
    } else {
      content.accessibilityLabel(makeLabel(nil))
    }
  }

  private struct LiveScoutLabel: ViewModifier {
    let makeLabel: @MainActor (BotsStore?) -> String
    @ObservedObject private var store = BotsStore.shared

    func body(content: Content) -> some View {
      content.accessibilityLabel(makeLabel(store))
    }
  }
}
