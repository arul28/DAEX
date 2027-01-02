import SwiftUI
import UIKit
import AVKit

let workChatBottomAnchorSpacerHeight: CGFloat = 1
let workChatContentBottomGutterHeight: CGFloat = 2
let workChatSubagentActivePopupHeight: CGFloat = 34
/// Layout height of the composer chip strip, excluding the gap below it.
let workChatComposerChipRowHeight: CGFloat = 32
/// Gap between the floating badge chip row (and the jump-to-latest button in
/// line with it) and the top of the composer.
let workChatFloatingBadgeRowBottomPadding: CGFloat = 6
/// Space between the composer card and the bottom safe-area edge.
let workChatComposerBottomGap: CGFloat = 4

extension View {
  /// Keep the draft, attachment uploads and focus state mounted. Only the
  /// terminal reserves the hidden bar's height to keep its PTY size stable.
  func workComposerHidden(_ hidden: Bool, reserveSpace: Bool = false) -> some View {
    frame(height: hidden && !reserveSpace ? 0 : nil)
      .opacity(hidden ? 0 : 1)
      .allowsHitTesting(!hidden)
      .accessibilityHidden(hidden)
  }
}

private struct WorkCompactEdgeRailKey: EnvironmentKey {
  static let defaultValue = false
}

extension EnvironmentValues {
  /// The phone layout is on a display with a vertical edge rail (the Duo's
  /// closed outer display, upright): the chat's composer lines up with the
  /// rail's last capsule, as it does on the inner display.
  var workCompactEdgeRail: Bool {
    get { self[WorkCompactEdgeRailKey.self] }
    set { self[WorkCompactEdgeRailKey.self] = newValue }
  }
}
let workChatColumnCoordinateSpace = "work-chat-column"

/// DEBUG screenshots only: `-adePreviewReconnecting` shows the reconnecting
/// notice on a live chat, so its place above the prompt box can be checked
/// without cutting the machine's connection.
#if DEBUG
let workChatPreviewForcesReconnecting = ProcessInfo.processInfo.arguments.contains("-adePreviewReconnecting")
#else
let workChatPreviewForcesReconnecting = false
#endif
/// How much of the transcript's empty tail (tail row + row spacing) may sit
/// under the bottom chrome.
let workChatTranscriptTailTuck: CGFloat = 18

func workChatRectsNearlyEqual(_ lhs: CGRect, _ rhs: CGRect) -> Bool {
  abs(lhs.minX - rhs.minX) <= 0.5 && abs(lhs.minY - rhs.minY) <= 0.5
    && abs(lhs.width - rhs.width) <= 0.5 && abs(lhs.height - rhs.height) <= 0.5
}
let workChatOlderHistoryTriggerDistance: CGFloat = 240
let workChatOlderHistoryRearmDistance: CGFloat = 420
let workChatOlderHistoryScrollableDistance: CGFloat = 1

/// A reveal of older entries that are already in memory, with the rows it began
/// from: the frame that answers it tells whether any row landed above them.
struct OlderRowsReveal {
  let visibleCount: Int
  let firstRowId: String?
  let rowCount: Int

  let prefilling: Bool

  init(visibleCount: Int, renderEntries: [WorkTimelineRenderEntry], prefilling: Bool = false) {
    self.prefilling = prefilling
    self.visibleCount = visibleCount
    firstRowId = renderEntries.first?.id
    rowCount = renderEntries.count
  }
}

/// The composer ⋯'s Issue context section, handed down to the composer's menu.
/// Always equal: `run` only presents a sheet, and a rebuilt closure must not
/// redraw the prompt box.
struct WorkChatAttachIssueAction: Equatable {
  let run: () -> Void

  static func == (lhs: WorkChatAttachIssueAction, rhs: WorkChatAttachIssueAction) -> Bool { true }
}

private struct WorkChatAttachIssueKey: EnvironmentKey {
  static let defaultValue: WorkChatAttachIssueAction? = nil
}

private struct WorkChatAttachGitHubIssueKey: EnvironmentKey {
  static let defaultValue: WorkChatAttachIssueAction? = nil
}

extension EnvironmentValues {
  var workChatAttachIssue: WorkChatAttachIssueAction? {
    get { self[WorkChatAttachIssueKey.self] }
    set { self[WorkChatAttachIssueKey.self] = newValue }
  }
  var workChatAttachGitHubIssue: WorkChatAttachIssueAction? {
    get { self[WorkChatAttachGitHubIssueKey.self] }
    set { self[WorkChatAttachGitHubIssueKey.self] = newValue }
  }
}

/// Why an older-history host request could not be dispatched even though the
/// engine still reports `hasOlderHistory == true`.
enum WorkChatOlderHistoryDeferralReason: Equatable, Sendable {
  /// Disk-cached reopen still waiting for the first live host snapshot to
  /// establish the log cursor / protocol version.
  case awaitingHostSnapshot
  /// Another older-history or boundary-page load is already in flight.
  case alreadyLoading
  /// Host snapshot arrived, but reported neither a sequence nor a byte cursor.
  case noCursor
}

enum ChatThreadOlderHostRequestStart: Equatable, Sendable {
  case request(ChatThreadOlderRequest)
  case noOlderHistory
  case deferred(WorkChatOlderHistoryDeferralReason)
}

struct WorkChatOlderHistoryLoadResult: Equatable {
  let succeeded: Bool
  let hasMoreHistory: Bool
  let addedTimelineEntries: Bool
  /// Non-nil when the engine still reports older history, but no host page
  /// could be issued yet.
  let deferralReason: WorkChatOlderHistoryDeferralReason?

  var requestDeferred: Bool { deferralReason != nil }

  static let failed = WorkChatOlderHistoryLoadResult(
    succeeded: false,
    hasMoreHistory: false,
    addedTimelineEntries: false,
    deferralReason: nil
  )

  static func loaded(hasMoreHistory: Bool, addedTimelineEntries: Bool) -> Self {
    WorkChatOlderHistoryLoadResult(
      succeeded: true,
      hasMoreHistory: hasMoreHistory,
      addedTimelineEntries: addedTimelineEntries,
      deferralReason: nil
    )
  }

  static func deferred(
    hasMoreHistory: Bool,
    reason: WorkChatOlderHistoryDeferralReason = .awaitingHostSnapshot
  ) -> Self {
    WorkChatOlderHistoryLoadResult(
      succeeded: true,
      hasMoreHistory: hasMoreHistory,
      addedTimelineEntries: false,
      deferralReason: reason
    )
  }
}

/// Why the chat timeline is empty. `timeline.isEmpty` alone cannot tell a
/// genuinely empty chat from one whose transcript request is still in flight
/// or was dropped, and rendering "No chat messages yet" for the latter two is
/// a false negative the user cannot distinguish from data loss.
enum WorkChatTranscriptLoadState: Hashable {
  case idle
  case loading
  case failed(String)
}

/// Copy for a failed transcript load. A transport error can arrive empty or as
/// whitespace; falling back keeps the failure state from reading like a blank
/// card, which is the exact ambiguity this state exists to remove.
func workChatTranscriptFailureMessage(_ message: String) -> String {
  let trimmed = message.trimmingCharacters(in: .whitespacesAndNewlines)
  guard !trimmed.isEmpty else {
    return "The machine didn’t answer the transcript request."
  }
  return trimmed
}

/// Chat-shaped loading chrome. Replaces the old spinner inside a glass card,
/// which read as a blank sheet with a throbber in the middle.
struct WorkChatTranscriptSkeleton: View {
  var accessibilityLabelText = "Loading transcript"

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      HStack {
        ADESkeletonView(width: 168, height: 36, cornerRadius: 16)
        Spacer(minLength: 48)
      }
      HStack {
        Spacer(minLength: 64)
        ADESkeletonView(width: 132, height: 28, cornerRadius: 14)
      }
      HStack {
        ADESkeletonView(width: 210, height: 52, cornerRadius: 16)
        Spacer(minLength: 36)
      }
      HStack {
        Spacer(minLength: 80)
        ADESkeletonView(width: 96, height: 24, cornerRadius: 12)
      }
    }
    .padding(.top, 8)
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(accessibilityLabelText)
    .accessibilityAddTraits(.updatesFrequently)
  }
}

struct WorkChatOpeningSessionPlaceholder: View {
  var body: some View {
    WorkChatTranscriptSkeleton()
      .padding(.horizontal, 16)
      .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)
      .adeAtmosphericBackground(.subtle)
  }
}

/// Stands in for a chat no machine is known for yet: the destination's header
/// stays on top (title and machine) and a centred "Connecting to <machine>…"
/// line fills the thread. It draws no prompt box: the only one is the chat's.
struct WorkChatConnectingFrame: View {
  let machineName: String?
  /// Messages ADE Cloud holds for the chat: drawn in the thread's place,
  /// with the connecting line above them, until the chat loads.
  var held: WorkCloudHeldThread? = nil
  var sessionId: String = ""
  /// Replaces the connecting line (no spinner): the chat is not on the
  /// phone, so nothing is loading.
  var unavailableNotice: String? = nil
  /// The CTO and personal chats keep a reading width; a Work chat's frame
  /// uses the whole column, like the chat that replaces it.
  var readableWidth = false

  private var connectingText: String {
    guard let machineName = machineName?.trimmingCharacters(in: .whitespacesAndNewlines),
          !machineName.isEmpty else { return "Connecting…" }
    return "Connecting to \(machineName)…"
  }

  var body: some View {
    VStack(spacing: 0) {
      if let held {
        heldStatusLine
        // No composer here yet to take a failed message back: Put back waits
        // for the chat to load (Dismiss and Cancel still work).
        CloudHeldMessagesStandalone(thread: { var thread = held; thread.onPutBack = nil; return thread }(), sessionId: sessionId)
      } else {
        centredConnectingLine
      }
    }
    .frame(maxWidth: readableWidth ? workChatReadableWidth : .infinity)
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .adeAtmosphericBackground(.subtle)
    .adeInspectable("Work.Chat.Connecting")
  }

  private var heldStatusLine: some View {
    HStack(spacing: 8) {
      if unavailableNotice == nil {
        ProgressView()
          .controlSize(.small)
      }
      Text(unavailableNotice ?? connectingText)
        .font(.footnote.weight(.medium))
        .foregroundStyle(ADEColor.textSecondary)
        .fixedSize(horizontal: false, vertical: true)
    }
    .frame(maxWidth: .infinity)
    .padding(.horizontal, 16)
    .padding(.vertical, 8)
    .accessibilityElement(children: .combine)
  }

  @ViewBuilder
  private var centredConnectingLine: some View {
    if let unavailableNotice {
      ADEEmptyStateView(
        symbol: "wifi.slash",
        title: "Chat unavailable",
        message: unavailableNotice,
        centered: true
      )
      .frame(maxWidth: workChatBodyWidth)
      .padding(.horizontal, 16)
    } else {
      ADELoadingStateView(title: connectingText)
        .accessibilityAddTraits(.updatesFrequently)
    }
  }

}

/// The line at the top of a screen while the ADE Cloud computer its work
/// lives on wakes: the computer starts, and its chats and lanes answer once
/// it is up.
struct CloudComputerWakeBanner: View {
  let machineName: String
  var titleOverride: String? = nil
  var subtitleOverride: String? = nil
  var updating: Bool = false
  /// False inside a list that already insets its cards (the Hub).
  var insetsFromEdges = true
  var onCheckStatus: (() -> Void)? = nil
  @State private var isSlowWake = false

  var body: some View {
    HStack(spacing: 10) {
      ProgressView()
        .controlSize(.small)
      VStack(alignment: .leading, spacing: 1) {
        Text(titleOverride ?? (updating ? "Updating and waking \(machineName)…" : "Waking \(machineName)…"))
          .font(.subheadline.weight(.semibold))
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(1)
        Text(isSlowWake
          ? "Still starting — sometimes takes up to 2 minutes."
          : (subtitleOverride ?? (updating ? "It is installing an update before starting." : "A cloud computer can take a minute to start.")))
          .font(.caption)
          .foregroundStyle(ADEColor.textSecondary)
          .lineLimit(2)
      }
      Spacer(minLength: 0)
      if isSlowWake, let onCheckStatus {
        Button("Check status", action: onCheckStatus)
          .font(.subheadline.weight(.semibold))
          .buttonStyle(.borderless)
          .foregroundStyle(ADEColor.accent)
          .adeInspectable("CloudComputer.Waking.CheckStatus")
      }
    }
    .padding(.horizontal, 14)
    .padding(.vertical, 10)
    .workChatGlass(in: RoundedRectangle(cornerRadius: 14, style: .continuous))
    .padding(.horizontal, insetsFromEdges ? 12 : 0)
    .padding(.top, insetsFromEdges ? 6 : 0)
    .accessibilityElement(children: isSlowWake && onCheckStatus != nil ? .contain : .combine)
    .accessibilityAddTraits(.updatesFrequently)
    .adeInspectable("CloudComputer.Waking")
    .task(id: "\(machineName)#\(titleOverride ?? "")") {
      isSlowWake = false
      do { try await Task.sleep(for: cloudSlowWakeThreshold) } catch { return }
      if !Task.isCancelled { isSlowWake = true }
    }
  }
}

/// The line at the top of a screen when a wake of the ADE Cloud computer
/// its work lives on failed: what went wrong, and one action. The rows stay
/// listed; the person tries again or closes the line.
struct CloudComputerWakeFailedBanner: View {
  enum Action {
    case retry(() -> Void)
    case dismiss(() -> Void)
    case retryAndDismiss(retry: () -> Void, dismiss: () -> Void)
    case custom(title: String, run: () -> Void)
    /// A state the person can't close (the account can't start work now).
    case none
  }

  let message: String
  let action: Action
  /// False inside a list that already insets its cards (the Hub).
  var insetsFromEdges = true

  var body: some View {
    HStack(alignment: .center, spacing: 10) {
      Image(systemName: "exclamationmark.icloud")
        .font(.system(size: 15, weight: .semibold))
        .foregroundStyle(ADEColor.warning)
        .accessibilityHidden(true)
      Text(message)
        .font(.subheadline)
        .foregroundStyle(ADEColor.textPrimary)
        .lineLimit(3)
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: .infinity, alignment: .leading)
      switch action {
      case .retry(let retry):
        Button("Try again", action: retry)
          .font(.subheadline.weight(.semibold))
          .buttonStyle(.borderless)
          .foregroundStyle(ADEColor.accent)
          .adeInspectable("CloudComputer.WakeFailed.Retry")
      case .retryAndDismiss(let retry, let dismiss):
        HStack(spacing: 6) {
          Button("Try again", action: retry)
            .font(.subheadline.weight(.semibold))
            .buttonStyle(.borderless)
            .foregroundStyle(ADEColor.accent)
            .adeInspectable("CloudComputer.WakeFailed.Retry")
          Button(action: dismiss) {
            Image(systemName: "xmark")
              .font(.system(size: 12, weight: .semibold))
              .foregroundStyle(ADEColor.textSecondary)
              .frame(width: 28, height: 28)
              .contentShape(Rectangle())
          }
          .buttonStyle(.borderless)
          .accessibilityLabel("Close")
          .adeInspectable("CloudComputer.WakeFailed.Close")
        }
      case .custom(let title, let run):
        Button(title, action: run)
          .font(.subheadline.weight(.semibold))
          .buttonStyle(.borderless)
          .foregroundStyle(ADEColor.accent)
          .adeInspectable("CloudComputer.WakeFailed.Action")
      case .none:
        EmptyView()
      case .dismiss(let dismiss):
        Button(action: dismiss) {
          Image(systemName: "xmark")
            .font(.system(size: 12, weight: .semibold))
            .foregroundStyle(ADEColor.textSecondary)
            .frame(width: 28, height: 28)
            .contentShape(Rectangle())
        }
        .buttonStyle(.borderless)
        .accessibilityLabel("Close")
        .adeInspectable("CloudComputer.WakeFailed.Close")
      }
    }
    .padding(.horizontal, 14)
    .padding(.vertical, 10)
    .workChatGlass(in: RoundedRectangle(cornerRadius: 14, style: .continuous))
    .padding(.horizontal, insetsFromEdges ? 12 : 0)
    .padding(.top, insetsFromEdges ? 6 : 0)
    .accessibilityElement(children: .contain)
    .adeInspectable("CloudComputer.WakeFailed")
  }
}

/// The top line of the Work list, which belongs to no single machine: the
/// last failed wake with a Close button. A wake in progress is not listed
/// here; the chat it opens says so.
struct CloudComputerWakeStatusLine: View {
  let failure: (fleetKey: String, message: String)?
  let onDismissFailure: (String) -> Void

  var body: some View {
    if let failure {
      CloudComputerWakeFailedBanner(message: failure.message, action: .dismiss { onDismissFailure(failure.fleetKey) })
    }
  }
}

extension View {
  /// Shows work that lives on an ADE Cloud computer without waking it:
  /// the computer's state (asleep, waking, deleted, refused) and the idle
  /// cleanup's "deleting soon" notice sit at the top. Reading never wakes a
  /// computer; only doing (a send, a terminal, a Git action) does. A
  /// computer the server lists awake is connected with no wake, and
  /// `onAwake` runs once it answers. Any other machine changes nothing.
  /// `context` says what a deleted computer's line offers: a chat's next
  /// message, or a lane page's New computer.
  /// `restingStateInHeader`: the screen's header and composer show asleep
  /// (`CloudLaneHeaderStateButton`), so waking, failed wake, refusal,
  /// deleted and deleting-soon notices take a line here.
  func showsCloudLaneState(
    fleetKey: String?,
    context: CloudLaneLineContext = .chat,
    restingStateInHeader: Bool = false,
    onAwake: (() async -> Void)? = nil
  ) -> some View {
    modifier(CloudLaneStateModifier(fleetKey: fleetKey, context: context, restingStateInHeader: restingStateInHeader, onAwake: onAwake))
  }
}

private struct CloudLaneStateModifier: ViewModifier {
  let fleetKey: String?
  let context: CloudLaneLineContext
  let restingStateInHeader: Bool
  let onAwake: (() async -> Void)?

  // Two small views watch the sync service, not this modifier: it wraps a whole
  // chat or lane page, which must not run again for every sync message.
  func body(content: Content) -> some View {
    content
      .safeAreaInset(edge: .top, spacing: 0) {
        CloudLaneStateLinesHost(fleetKey: fleetKey, context: context, showsRestingState: !restingStateInHeader)
      }
      .background(CloudLaneAutoConnect(fleetKey: fleetKey, onAwake: onAwake))
  }
}

private struct CloudLaneStateLinesHost: View {
  let fleetKey: String?
  let context: CloudLaneLineContext
  let showsRestingState: Bool
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared

  var body: some View {
    if syncPublishes.service.isCloudFleetKey(fleetKey) {
      CloudLaneStateLines(fleetKey: fleetKey, context: context, showsRestingState: showsRestingState)
    }
  }
}

/// Connects to a DAEX Cloud computer the server says is awake.
private struct CloudLaneAutoConnect: View {
  let fleetKey: String?
  let onAwake: (() async -> Void)?
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @Environment(\.scenePhase) private var scenePhase

  /// The server's word on the computer: the connect below runs again when it changes.
  private var serverStatus: String {
    syncPublishes.service.cloudServerInstance(fleetKey: fleetKey)?.status ?? ""
  }

  /// A text to its scout wakes the computer: up by the server's word, its
  /// DAEX can still be starting, so the connect is tried until it answers.
  private var textWakes: Bool { syncPublishes.service.scoutTextWakeMatches(fleetKey: fleetKey) }
  /// Incremented ONLY when `textWakes` transitions `false -> true` so ending
  /// the 90 s waking line never restarts the `.task` into a non-text-wake connect.
  @State private var textWakeStartCount = 0

  var body: some View {
    Color.clear
      .onChange(of: scenePhase) { _, next in
        guard next == .active, let fleetKey, let sync = SyncService.shared, sync.isCloudFleetKey(fleetKey) else { return }
        // Returning from background mid-wake: refresh the account's server list
        // (never wakes) so a computer that finished waking connects right away.
        sync.refreshCloudServerIfStale(force: false)
      }
      .onChange(of: textWakes) { wasWaking, nowWaking in
        if !wasWaking, nowWaking {
          textWakeStartCount &+= 1
        }
      }
      .task(id: "\(fleetKey ?? "")#\(serverStatus)#\(scenePhase == .active)#\(textWakeStartCount)") {
        guard scenePhase == .active,
              let fleetKey,
              let sync = SyncService.shared,
              sync.isCloudFleetKey(fleetKey),
              // Awake by the server's word: connect, never wake.
              sync.cloudServerInstance(fleetKey: fleetKey)?.isAwake == true
        else { return }
        guard fleetKey == sync.workspaceMachineKey
          ? sync.connectionState != .connected
          : sync.machineFleet?.hasLink(fleetKey) == false
        else { return }
        while !Task.isCancelled {
          let connected: Bool
          if fleetKey == sync.workspaceMachineKey {
            if sync.connectionState != .connected {
              guard !sync.autoReconnectPausedByUser else { return }
              await sync.reconnectIfPossible(userInitiated: false)
            }
            connected = sync.connectionState == .connected
          } else {
            connected = await sync.machineFleet?.connect(machineKey: fleetKey, timeout: .seconds(10), wake: false) ?? false
          }
          guard !Task.isCancelled else { return }
          if connected {
            await onAwake?()
            return
          }
          guard sync.scoutTextWakeMatches(fleetKey: fleetKey) else { return }
          // It can be back at a new address.
          await AccountService.shared.loadMachines()
          try? await Task.sleep(for: .seconds(2))
        }
      }
  }
}


/// `distanceFromTop` is how far the reader has scrolled from the first row, so
/// it grows downward — the inverse of the geometry-probe `topY` this used to
/// take, which was published from a per-frame `GeometryReader` riding the
/// header row.
///
/// `hasError` scopes to the host page that failed, not to scroll-back as a
/// whole. Buffered entries are already on the phone and cost no network, so a
/// dropped history page must not strand the reader on top of history they
/// already have — that combination is what turned one timed-out page into a
/// transcript that would not scroll again.
/// Cap on back-to-back older pages that add no rows, so a transcript of one
/// enormous turn cannot pull its whole history in one burst.
let workChatOlderHistoryEmptyPageChainLimit = 8
/// Passive reads per open, including pages that contained only background
/// work. A reader can always ask for more, even in a very large Lead.
let workChatHistoryPrefillLimit = 3

func workChatShouldRequestOlderHistory(
  distanceFromTop: CGFloat,
  triggerArmed: Bool,
  loading: Bool,
  hasError: Bool,
  hasBufferedEntries: Bool,
  hasHostHistory: Bool,
  triggerDistance: CGFloat = workChatOlderHistoryTriggerDistance
) -> Bool {
  guard distanceFromTop <= triggerDistance,
        triggerArmed,
        !loading
  else { return false }
  if hasBufferedEntries { return true }
  return !hasError && hasHostHistory
}

/// Keeps pulling while the transcript is still too short to scroll.
///
/// The buffered-entry bypass matters more here than at the scroll trigger: a
/// transcript that fits the viewport cannot be scrolled, so the reader has no
/// way to re-arm anything. Letting a failed host page block the local reveal
/// there leaves buffered history unreachable by any gesture at all.
func workChatShouldContinueAutomaticOlderHistory(
  distanceFromBottom: CGFloat,
  contentFitsViewport: Bool,
  loading: Bool,
  hasError: Bool,
  hasBufferedEntries: Bool,
  hasHostHistory: Bool
) -> Bool {
  guard contentFitsViewport,
        distanceFromBottom <= workChatOlderHistoryScrollableDistance,
        !loading
  else { return false }
  if hasBufferedEntries { return true }
  return !hasError && hasHostHistory
}

/// Key driving automatic older-history backfill when the loaded transcript tail
/// renders zero visible timeline rows (e.g. a long tool-heavy live turn whose
/// opening prompt fell outside the 256 KiB tail while its tool rows moved onto
/// the working indicator). Returns nil once visible rows appear, the initial
/// load is not idle, no older history is available, a fetch failed, or the
/// automatic empty-page cap was reached (keeping explicit Retry / Load earlier
/// controls instead of spinning).
func workChatEmptyThreadBackfillKey(
  sessionId: String,
  timelineCount: Int,
  transcriptLoadState: WorkChatTranscriptLoadState,
  canRequestOlderHistory: Bool,
  hasOlderHistoryError: Bool,
  isLive: Bool = true,
  emptyPageChainLimitReached: Bool = false,
  awaitingHostSnapshot: Bool = false
) -> String? {
  guard isLive,
        timelineCount == 0,
        transcriptLoadState == .idle,
        canRequestOlderHistory,
        !hasOlderHistoryError,
        !emptyPageChainLimitReached,
        !awaitingHostSnapshot
  else { return nil }
  return sessionId
}

struct WorkChatSummaryRenderContext: Equatable {
  let currentTurnId: String?
  let compactionIdleMode: String
  /// Idle time after which the chat's prompt cache is gone: the lifetime Claude wrote, or an hour when unknown.
  let compactFirstIdleSeconds: TimeInterval
  /// When the cache lifetime started, when the host reported it; the turn end stands in otherwise.
  let promptCacheSince: Date?
  let compactFirstMinTokens: Int
  let compactFirstSupported: Bool
  let manualCompactAvailable: Bool
  let isAvailable: Bool
  let provider: String
  let model: String
  let modelId: String?
  let reasoningEffort: String
  let effectiveFastMode: Bool
  /// The account's Fast permission, from the host. False locks the bolt.
  let fastModeAllowed: Bool
  let runtimeMode: String
  /// False while the summary is a roster stand-in: its access mode is unknown.
  let accessModeKnown: Bool
  let fastModeSupported: Bool
  let idleSinceAt: String?
  let endedAt: String?
  let lastOutputPreview: String?
  let requestedCwd: String?
  let modelLabel: String
  let contextWindowFallback: Int?
  let claudeGoal: AgentChatClaudeGoal?
  let codexGoal: AgentChatCodexGoal?
  /// The shared goal record (`ChatGoal`) of every other provider with goals.
  var chatGoal: ChatGoal? = nil
  /// Copilot's context tier, Auto profile, and whether a profile change is still pending.
  let copilotContextTier: String
  let copilotAutoTier: String?
  let copilotAutoTierPending: Bool
  let spawnKind: AgentChatSpawnKind?
  let orchestrationParentSessionId: String?
  let orchestrationParentReachable: Bool?
  let subagentTakeoverPromptShownAt: String?
  let parentTitle: String?
  /// The real scout that started this chat, when one did. Drives the live mini
  /// Scout avatar and live name on the lineage breadcrumb and takeover banner.
  let parentBotId: String?
  /// The host's own count of what is still blocking this chat. The only thing
  /// that can rescue a pending-input card the transcript swept without a
  /// `pending_input_resolved` receipt — see `WorkPendingInputQueue.resolved(_:)`.
  let pendingInputItemId: String?
  let activeBackgroundTaskCount: Int?
  /// "Effort pending" / "Fast mode pending" / "Settings pending" while the host
  /// holds a setting change until background work ends; nil otherwise.
  let pendingSettings: WorkPendingSettingsChipModel?
  /// Live usage-limit resume state, already normalized (and back-filled from the
  /// deprecated `usageLimitParkedUntil` mirror for older hosts). Non-nil is the
  /// one and only reason the resume pill renders.
  let usageLimitResume: WorkUsageLimitResumeModel?
  /// This chat's move to another machine, when there is one (drives the card
  /// above the composer and the first-send confirmation).
  let crossMachineHandoff: AgentChatCrossMachineHandoffRecord?
  /// Batch move waiting for approval in this chat, projected by the host.
  let crossMachineBatchApproval: AgentChatCrossMachineBatchMoveApproval?
  /// This chat is a side chat (`/side`): read-only, on its main chat's
  /// provider, so the composer shows no access controls and its model picker
  /// offers only that provider's models.
  var isSideChat = false
  /// The chat runs a custom harness (`presetId`): it reads "ultrathink" only
  /// when its source model is a Claude one (desktop `sourceReadsUltrathink`).
  var runsHarness = false
  /// A side chat whose model is fixed: it answers through the main chat's own
  /// session (Copilot opened mid-turn), or runs on a Custom provider, which
  /// picks the model. Desktop `sideChatModelFixed`.
  var sideChatModelFixed = false
  /// The composer offers `/side` (a Work chat on a provider that can fork).
  var offersSideChat = false
  /// A fallback moved the chat to the model it is on (`fellBackToModelId`):
  /// the newer-version strip would offer back the model that just failed.
  var modelFellBack = false
  /// The key state of a chat on paid OpenCode Zen or Go. A Fast chat's names the
  /// model it launches, not the summary's. A preset or key of its own pays instead.
  var openCodeRecovery: AgentChatOpenCodeRecovery?
  /// The chat's work copies on other machines whose simulator, emulator or
  /// screen it drives (`workRemoteWorkDevices`): their pills sit beside the
  /// lane's own tools.
  var remoteDevices: [WorkRemoteWorkDevice] = []

  init(_ summary: AgentChatSessionSummary?, parentTitle: String? = nil, parentBotId: String? = nil) {
    self.currentTurnId = summary?.status == "active" ? summary?.currentTurnId : nil
    guard let summary else {
      self.compactionIdleMode = "ask"
      self.compactFirstIdleSeconds = 3600
      self.promptCacheSince = nil
      self.compactFirstMinTokens = 200_000
      self.compactFirstSupported = false
      self.manualCompactAvailable = false
      self.isAvailable = false
      self.provider = ""
      self.model = ""
      self.modelId = nil
      self.reasoningEffort = ""
      self.effectiveFastMode = false
      self.fastModeAllowed = true
      self.accessModeKnown = false
      self.runtimeMode = ""
      self.fastModeSupported = false
      self.idleSinceAt = nil
      self.endedAt = nil
      self.lastOutputPreview = nil
      self.requestedCwd = nil
      self.modelLabel = "Model"
      self.contextWindowFallback = nil
      self.claudeGoal = nil
      self.codexGoal = nil
      self.copilotContextTier = "default"
      self.copilotAutoTier = nil
      self.copilotAutoTierPending = false
      self.spawnKind = nil
      self.orchestrationParentSessionId = nil
      self.orchestrationParentReachable = nil
      self.subagentTakeoverPromptShownAt = nil
      self.parentTitle = nil
      self.parentBotId = nil
      self.pendingInputItemId = nil
      self.activeBackgroundTaskCount = nil
      self.pendingSettings = nil
      self.usageLimitResume = nil
      self.crossMachineHandoff = nil
      self.crossMachineBatchApproval = nil
      return
    }

    self.compactionIdleMode = summary.compactionIdleMode ?? "ask"
    // The brain resolves the window (Claude's measured 5m/1h, OpenAI's 30m, an
    // hour when the model's vendor is unknown); older brains send only the cache.
    self.compactFirstIdleSeconds = summary.compactFirstIdleMs.map { TimeInterval($0) / 1000 }
      ?? (summary.promptCache?.ttl == "5m" ? 300 : 3600)
    self.promptCacheSince = summary.promptCache?.since.flatMap(workParsedDate)
    self.compactFirstMinTokens = summary.compactFirstMinTokens ?? 200_000
    self.compactFirstSupported = summary.compactionIdleMode != nil
    self.manualCompactAvailable = summary.manualCompactAvailable == true
    self.isAvailable = true
    self.provider = summary.provider
    self.model = summary.model
    self.modelId = summary.modelId
    self.reasoningEffort = summary.reasoningEffort ?? ""
    self.effectiveFastMode = summary.effectiveFastMode
    self.fastModeAllowed = summary.effectiveFastModeAllowed
    self.accessModeKnown = summary.rosterDerived != true
    self.runtimeMode = workInitialRuntimeMode(summary)
    self.fastModeSupported = workChatComposerSupportsFastMode(summary)
    self.idleSinceAt = summary.idleSinceAt
    self.endedAt = summary.endedAt
    self.lastOutputPreview = summary.lastOutputPreview
    self.requestedCwd = summary.requestedCwd
    self.modelLabel = prettyWorkChatModelName(summary.model)
    self.contextWindowFallback = workContextWindowFallback(modelId: summary.modelId, model: summary.model)
    self.claudeGoal = summary.claudeGoal
    self.codexGoal = summary.codexGoal
    self.chatGoal = summary.chatGoal
    self.copilotContextTier = workCopilotContextTier(summary.copilotContextTier)
    self.copilotAutoTier = summary.copilotAutoTier
    self.copilotAutoTierPending = summary.copilotAutoTierPending == true
    self.spawnKind = summary.spawnKind
    self.orchestrationParentSessionId = summary.orchestrationParentSessionId
    self.orchestrationParentReachable = summary.orchestrationParentReachable
    self.subagentTakeoverPromptShownAt = summary.subagentTakeoverPromptShownAt
    self.parentTitle = parentTitle
    self.parentBotId = nonEmptyTrimmed(parentBotId)
    self.pendingInputItemId = summary.pendingInputItemId
    self.activeBackgroundTaskCount = summary.activeBackgroundTaskCount
    self.pendingSettings = workPendingSettingsChip(
      effortChange: summary.reasoningEffortChange,
      heldSettings: summary.pendingSettingsAfterBackground
    )
    // Not on a DAEX Free Model: the failed turn's card says which limit it was,
    // when it is over and what to do, and the pill knows none of that.
    self.usageLimitResume = workIsAdeFreeModel(summary.modelId) ? nil : workUsageLimitResumeModel(for: summary)
    self.crossMachineHandoff = summary.crossMachineHandoff
    self.crossMachineBatchApproval = summary.crossMachineBatchApproval
    self.isSideChat = summary.sideChatParentSessionId?
      .trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
    self.sideChatModelFixed = self.isSideChat
      && (summary.sideChatAsksMain == true || summary.presetId?.isEmpty == false)
    self.runsHarness = summary.presetId?.isEmpty == false
    self.remoteDevices = workRemoteWorkDevices(summary.remoteWork)
    self.openCodeRecovery = summary.presetId?.isEmpty == false || summary.credentialId?.isEmpty == false
      ? nil : summary.openCodeRecovery
    self.modelFellBack = summary.fellBackToModelId.map { workModelIdsEquivalent($0, summary.modelId ?? summary.model) } ?? false
  }

  var currentModelId: String {
    modelId ?? model
  }
}

struct WorkChatSessionRenderContext: Equatable {
  let id: String
  let laneId: String
  let providerFallback: String?
  let chatIdleSinceAt: String?
  let endedAt: String?
  let lastOutputPreview: String?
  let normalizedStatus: String
  /// Session-row fallback for the chat summary's `pendingInputItemId`, used the
  /// same way `workSessionCanonicalState` already prefers the summary and falls
  /// back to the row.
  let pendingInputItemId: String?

  init(_ session: TerminalSessionSummary) {
    self.id = session.id
    self.laneId = session.laneId
    self.providerFallback = workChatProviderFamilyFromToolType(session.toolType)
    self.chatIdleSinceAt = session.chatIdleSinceAt
    self.endedAt = session.endedAt
    self.lastOutputPreview = session.lastOutputPreview
    self.normalizedStatus = normalizedWorkChatSessionStatus(session: session, summary: nil)
    self.pendingInputItemId = session.pendingInputItemId
  }
}

/// Injects SyncService as an environment object when one exists, for the
/// sheets a transcript cell presents. The chat view holds only a
/// non-observing reference, so it cannot use `.environmentObject` directly.
private struct WorkOptionalSyncServiceObject: ViewModifier {
  let service: SyncService?

  func body(content: Content) -> some View {
    if let service {
      content.environmentObject(service)
    } else {
      content
    }
  }
}

/// Optimistic reaction overrides for one assistant message key before the host event lands.
struct WorkAssistantReactionOverride: Equatable, Hashable {
  /// `nil` = no whole-message override; `.some(nil)` = optimistic removal; `.some(emoji)` = optimistic emoji.
  var whole: String?? = nil
  /// Per-part overrides by part id (`nil` value = optimistic removal).
  var parts: [String: WorkAssistantPartReaction?] = [:]

  var isEmpty: Bool { whole == nil && parts.isEmpty }
}

/// Live values a transcript row reads beyond its own render entry. Each one
/// is folded only into the revisions of the rows that draw it, so a streaming
/// flip, an in-flight action or a keyboard resize reconfigures those rows and
/// leaves every other row's cell and cached height alone.
struct WorkChatTranscriptRowInputs: Equatable {
  var streamingAssistantMessageId: String?
  var isStreamingTurn: Bool
  var liveTurnEntryIds: Set<String>
  var latestReasoningCardId: String?
  var latestTurnEndTurnId: String?
  var viewportHeightBucket: Int
  /// The reader's card open/closed overrides. Each row folds in only the
  /// overrides for ids it draws (see `workTimelineEntryExpansionSignature`),
  /// so opening one card re-measures that card's row and nothing else.
  var cardExpansion = WorkCardExpansionState()
  /// The person's reactions not yet in the transcript, by reaction key. Each
  /// row folds in only the one for its own answer.
  var assistantReactionOverrides: [String: WorkAssistantReactionOverride] = [:]
  /// Row briefly highlighted after tapping a scout's `↩ <preview>` reply-to link.
  var highlightedReplyEntryId: String? = nil
  /// `ChatThreadFrame.rowProofIds`, and what each of those proofs looks like
  /// now. A row folds in only the proofs it draws.
  var rowProofIds: [String: [String]] = [:]
  var proofRevisions: [String: Int] = [:]
  /// Every proof of the chat, for a turn line with an open tool list.
  var allProofRevision = 0
  /// The usage-limit pill is up, which hides the quota card saying the same.
  var hasUsageLimitResume = false
  /// `WorkChatSessionView.freeModelAdsNeedYes`, which changes a refused turn's buttons.
  var freeModelAdsNeedYes = false
  /// `WorkChatSessionView.cloudComputerAtRest`, which rests a live CI card.
  var cloudComputerAtRest = false
  /// Per-turn CTO spawn/chip overlay signatures (empty for non-CTO chats).
  var ctoTurnOverlaySignatureByTurnId: [String: Int] = [:]
  /// Signature of inputs drawn by `WorkModelSelectionPendingCard`.
  var modelPickerCardSignature = 0
}

/// The optimistic reaction a row draws for its answer, if there is one.
private func workAssistantReactionOverride(
  _ entry: WorkTimelineRenderEntry,
  overrides: [String: WorkAssistantReactionOverride]
) -> WorkAssistantReactionOverride? {
  guard !overrides.isEmpty else { return nil }
  let key: String?
  switch entry.payload {
  case .assistantMarkdownBlock(let model): key = model.reaction.key
  case .assistantMonospaced(let model): key = model.reaction.key
  case .entry(let timelineEntry):
    if case .message(let message) = timelineEntry.payload, message.role == "assistant" {
      key = message.assistantReactionKey
    } else {
      key = nil
    }
  case .userSegment: key = nil
  }
  return key.flatMap { overrides[$0] }
}

/// The part of the reader's expansion overrides that one timeline entry
/// draws: the entry's own id, its card's id, for the grouped panels its
/// members' and files' ids, and for a turn line its proof and tools/files lists
/// (plus the rows opened inside them). Nil when none apply, so an untouched
/// row's revision is exactly its base.
func workTimelineEntryExpansionSignature(
  _ entry: WorkTimelineEntry,
  expansion: WorkCardExpansionState
) -> Int? {
  guard !expansion.expandedIds.isEmpty || !expansion.collapsedIds.isEmpty else { return nil }
  var owned: Set<String> = [entry.id]
  var ownedPrefix: String?
  func ownTurnWork(_ turnKey: String) {
    owned.insert(workTurnWorkExpansionId(.tools, turnKey: turnKey))
    owned.insert(workTurnWorkExpansionId(.files, turnKey: turnKey))
    ownedPrefix = workTurnWorkItemExpansionPrefix(turnKey: turnKey)
  }
  switch entry.payload {
  case .toolCard(let card): owned.insert(card.id)
  case .commandCard(let card): owned.insert(card.id)
  case .fileChangeCard(let card): owned.insert(card.id)
  case .subagentStoppedGroup(let model): owned.insert(model.id)
  case .eventCard(let card): owned.insert(card.id)
  case .adeCard(let card): owned.insert(card.id)
  case .backgroundJobRun(let run): owned.insert(run.id)
  case .turnFold(let model):
    owned.insert(model.id)
    ownTurnWork(model.turnEndTurnId ?? model.turnId)
  case .turnEndMarker(let marker):
    ownTurnWork(marker.turnId)
  case .toolGroup(let group):
    owned.insert(group.id)
    for member in group.members { owned.insert(member.id) }
  case .changedFiles(let group):
    owned.insert(group.id)
    for file in group.files { owned.insert(file.id) }
  default:
    break
  }
  var expanded = expansion.expandedIds.intersection(owned)
  if let ownedPrefix {
    for id in expansion.expandedIds where id.hasPrefix(ownedPrefix) { expanded.insert(id) }
  }
  let collapsed = expansion.collapsedIds.intersection(owned)
  guard !expanded.isEmpty || !collapsed.isEmpty else { return nil }
  var hasher = Hasher()
  for id in expanded.sorted() { hasher.combine(id) }
  hasher.combine(0)
  for id in collapsed.sorted() { hasher.combine(id) }
  return hasher.finalize()
}

/// A row's full revision: the engine's content revision (`base`) plus only
/// the live inputs this row's view actually reads.
func workChatTranscriptRowRevision(
  _ entry: WorkTimelineRenderEntry,
  base: Int,
  inputs: WorkChatTranscriptRowInputs
) -> Int {
  var hasher = Hasher()
  var touched = false
  if let reaction = workAssistantReactionOverride(entry, overrides: inputs.assistantReactionOverrides) {
    // A pick not yet in the transcript adds/updates/removes pills under its answer.
    hasher.combine("reaction")
    hasher.combine(reaction)
    touched = true
  }
  if inputs.highlightedReplyEntryId == entry.sourceEntryId {
    hasher.combine("reply-highlight")
    touched = true
  }
  if let proofIds = inputs.rowProofIds[entry.id] {
    hasher.combine("proof")
    for id in proofIds { hasher.combine(inputs.proofRevisions[id]) }
    touched = true
  }
  guard case .entry(let timelineEntry) = entry.payload else {
    // Assistant markdown/monospace rows carry their own streaming flag in the
    // model, which is already in `base`.
    guard touched else { return base }
    hasher.combine(base)
    return hasher.finalize()
  }
  if let expansion = workTimelineEntryExpansionSignature(timelineEntry, expansion: inputs.cardExpansion) {
    hasher.combine("expansion")
    hasher.combine(expansion)
    switch timelineEntry.payload {
    case .turnFold, .turnEndMarker: hasher.combine(inputs.allProofRevision)
    default: break
    }
    touched = true
  }
  if inputs.liveTurnEntryIds.contains(timelineEntry.id) {
    // Keep-open-while-live cards (plans, ADE cards) change with the turn.
    hasher.combine("live")
    touched = true
  }
  switch timelineEntry.payload {
  case .message(let message):
    if message.id == inputs.streamingAssistantMessageId {
      hasher.combine("streaming")
      touched = true
    }
  case .eventCard(let card):
    if card.kind == "reasoning", card.id == inputs.latestReasoningCardId, inputs.isStreamingTurn {
      hasher.combine("reasoning-live")
      touched = true
    }
    if card.freeModelRefusal == .consent, inputs.freeModelAdsNeedYes {
      hasher.combine("ads-need-yes")
      touched = true
    }
  case .pendingQuestion:
    // An in-flight action is an interaction change (see
    // `transcriptInteractionRevision`), not part of this row's revision.
    hasher.combine(inputs.viewportHeightBucket)
    touched = true
  case .pendingModelSelection:
    hasher.combine("model-picker-card")
    hasher.combine(inputs.modelPickerCardSignature)
    touched = true
  case .subagent(let row):
    if let turnId = row.snapshot.turnId, let sig = inputs.ctoTurnOverlaySignatureByTurnId[turnId] {
      hasher.combine("cto-overlay")
      hasher.combine(sig)
      touched = true
    }
  case .subagentGrid(let model):
    if let turnId = model.rows.first?.snapshot.turnId, let sig = inputs.ctoTurnOverlaySignatureByTurnId[turnId] {
      hasher.combine("cto-overlay")
      hasher.combine(sig)
      touched = true
    }
  case .subagentStoppedGroup(let model):
    if let turnId = model.rows.first?.snapshot.turnId, let sig = inputs.ctoTurnOverlaySignatureByTurnId[turnId] {
      hasher.combine("cto-overlay")
      hasher.combine(sig)
      touched = true
    }
  case .toolGroup(let group):
    if let turnId = group.turnId, let sig = inputs.ctoTurnOverlaySignatureByTurnId[turnId] {
      hasher.combine("cto-overlay")
      hasher.combine(sig)
      touched = true
    }
  case .turnEndMarker(let marker):
    if let sig = inputs.ctoTurnOverlaySignatureByTurnId[marker.turnId] {
      hasher.combine("cto-overlay")
      hasher.combine(sig)
      touched = true
    }
  case .adeCard(let card):
    if card.variant == "claude_session_quota", inputs.hasUsageLimitResume {
      hasher.combine("usage-limit-resume")
      touched = true
    }
    if workAdeCardIsAtRest(card, computerAtRest: inputs.cloudComputerAtRest) {
      hasher.combine("at-rest")
      touched = true
    }
  default:
    break
  }
  guard touched else { return base }
  hasher.combine(base)
  return hasher.finalize()
}

/// Reference-type action container for `WorkChatSessionView`.
///
/// Holding the ~70 chat/composer/card action closures in one stable class
/// instance (mutated in place by `WorkSessionDestinationContent` on re-render)
/// lets `WorkChatSessionView` conform to `Equatable` and skip `body` evaluation
/// on unrelated background publishes while still refreshing closure captures
/// whenever the destination genuinely re-renders.
///
/// Optional closures are tracked via `availabilityMask` (snapshotted as a value
/// property on `WorkChatSessionView`), so any host-capability or action flip
/// between `nil` and non-`nil` always invalidates `Equatable`.
final class WorkChatSessionActions {
  var onReviewCloudKey: (() -> Void)?
  var onUseGrokSignIn: (@MainActor () async -> Void)?
  /// Moves a Cloud chat from an API key that failed to the Claude or ChatGPT subscription.
  var onUsePlan: (@MainActor () async -> Void)?
  /// Opens the Claude or ChatGPT Cloud subscription sheet when the switch is on but no subscription is signed in yet.
  var onConnectPlan: (() -> Void)?
  var onUndoHeldModel: (() -> Void)?
  var onOpenCloudCliDraft: (() -> Void)?
  var onOpenLane: (() -> Void)?
  var onSend: @MainActor (String, [WorkChatInputAttachment], WorkActiveSendMode) async -> Bool
  var onSendWithCompaction: (@MainActor (String, [WorkChatInputAttachment], WorkActiveSendMode, Bool) async -> Bool)?
  var onSteerPlainText: (@MainActor (String) async -> Bool)?
  var onInterrupt: @MainActor (AgentChatStopMode) async -> Void
  var onRestoreCancelledQueue: (@MainActor (String) async -> Void)?
  var onSetUsageLimitAutoContinue: (@MainActor (Bool) async -> Void)?
  var onResumeUsageLimitNow: (@MainActor () async -> Void)?
  var onContinueUsageLimitOnAlternate: (@MainActor () async -> Void)?
  var onStopSubagentTask: (@MainActor (String) async -> Void)?
  var onBackgroundCommand: (@MainActor (String) async -> Void)?
  var onSelectSubagent: (@MainActor (WorkSubagentSnapshot) async -> Void)?
  var onOpenRemoteSpawnedChat: (@MainActor (CtoRemoteSpawn) -> Void)?
  /// Opens a Lead's child chat, or Chat Info on it when the phone can't route to it.
  var onOpenLeadThread: (@MainActor (WorkSubagentSnapshot) -> Void)?
  var onOpenSubagentDetail: (@MainActor (WorkSubagentSnapshot) async -> Void)?
  var childChatTitle: (@MainActor (String) -> String?)?
  var onApproveRequest: @MainActor (String, AgentChatApprovalDecision, String?) async -> Void
  var onImplementPlanInNewChat: (@MainActor (String) async -> Void)?
  var onRespondToQuestion: @MainActor (String, String, AgentChatInputAnswerValue?, String?) async -> Void
  var onSubmitQuestionAnswers: @MainActor (String, [String: AgentChatInputAnswerValue], String?) async -> Void
  var onDeclineQuestion: @MainActor (String) async -> Void
  var onDismissQuestion: (@MainActor (String) async -> Void)?
  var onRespondToPermission: @MainActor (String, AgentChatApprovalDecision) async -> Void
  var onAnswerAgentCard: (@MainActor (String, AgentChatApprovalDecision, [String: AgentChatInputAnswerValue]?, String?) async -> Void)?
  var onRetryLoad: @MainActor () async -> Void
  var onOpenFile: @MainActor (String) async -> Void
  var onOpenPr: @MainActor (Int) async -> Void
  var onLoadArtifact: WorkArtifactLoader
  var onRefreshArtifacts: @MainActor () async -> Void
  var onResolveMissingProof: (@MainActor (String) async -> Void)?
  var onCancelSteer: @MainActor (String) async -> Void
  var onEditSteer: @MainActor (String, String) async -> Void
  var onDispatchSteerInline: (@MainActor (String) async -> Void)?
  var onDispatchSteerInterrupt: (@MainActor (String) async -> Void)?
  var onMoveSteer: (@MainActor (String, Int) async -> Void)?
  var onSelectModel: @MainActor (String, String?) async -> Bool
  /// The same pick on another account or key of the chat's computer.
  var onSelectPayer: @MainActor (String, String?, WorkPayerChange) async -> Bool = { _, _, _ in false }
  /// Turn ads on (DAEX Free Models): true once the stopped message may go.
  var onTurnFreeModelAdsOn: @MainActor () async -> Bool = { false }
  var onSelectRuntimeMode: @MainActor (String) async -> Bool
  var onSelectEffort: @MainActor (String) async -> Void
  var onSelectCodexFastMode: @MainActor (Bool) async -> Bool
  var onSelectCopilotTiers: @MainActor (String, String?) async -> Bool
  var onOpenParentSession: (() -> Void)?
  var onOpenChildSession: (@MainActor (String) -> Void)?
  var loadModelUpgradeCandidates: (@MainActor () async -> [String]?)?
  var onLoadOlderTranscript: (@MainActor () async -> WorkChatOlderHistoryLoadResult)?
  var onOpenChatInfo: (() -> Void)?
  var onForkChatInLane: (@MainActor () async -> Void)?
  var onOpenPrDetails: (() -> Void)?
  var onSetPrWatch: ((String?) -> Void)?
  var onSetCodexGoal: ((String) -> Void)?
  var onSetCodexGoalPaused: ((Bool) -> Void)?
  var onMarkCodexGoalOutcome: ((String) -> Void)?
  var onClearCodexGoal: (() -> Void)?
  var onEditChatGoal: ((String) -> Void)?
  var onSetChatGoalPaused: ((Bool) -> Void)?
  var onClearChatGoal: (() -> Void)?
  var onRecoverCodexTurn: (@MainActor (String, String, String) async throws -> String)?
  var onRunUnprocessedMessage: (@MainActor (WorkChatMessage) async throws -> Void)?
  var onEditUnprocessedMessage: (@MainActor (WorkChatMessage) async throws -> Void)?
  var onDismissUnprocessedMessage: (@MainActor (WorkChatMessage) async throws -> Void)?
  var onRetryTranscript: (() -> Void)?
  var onTakeOverSubagent: (@MainActor () async -> Void)?
  var onKeepReportingSubagent: (@MainActor () async -> Void)?
  var onUpdateThreadComment: (@MainActor (String, String?, Bool?) async throws -> Void)?
  var onDeleteThreadComment: (@MainActor (String) async throws -> Void)?
  var onCreateThreadComment: (@MainActor (WorkThreadCommentDraft) async throws -> Void)?
  var crossMachineHandoffActions: WorkCrossMachineHandoffActions?
  var crossMachineBatchMoveApprovalActions: WorkCrossMachineBatchMoveApprovalActions?
  var onAttachIssue: (() -> Void)?
  var onAttachGitHubIssue: (() -> Void)?
  var onOpenSideChat: (() -> Void)?
  var onReactToAssistantMessage: (@MainActor (_ targetKey: String, _ emoji: String?, _ part: WorkChatReactionPart?) async throws -> Void)?
  var onWakeCloudComputer: (() -> Void)?
  var onMakeLead: (@MainActor () async -> Void)?
  /// Nil when the phone cannot change this chat's OpenCode key.
  var openCodeKey: WorkOpenCodeKeyActions?

  init(
    onOpenLane: (() -> Void)? = nil,
    onSend: @escaping @MainActor (String, [WorkChatInputAttachment], WorkActiveSendMode) async -> Bool = { _, _, _ in false },
    onSendWithCompaction: (@MainActor (String, [WorkChatInputAttachment], WorkActiveSendMode, Bool) async -> Bool)? = nil,
    onSteerPlainText: (@MainActor (String) async -> Bool)? = nil,
    onInterrupt: @escaping @MainActor (AgentChatStopMode) async -> Void = { _ in },
    onRestoreCancelledQueue: (@MainActor (String) async -> Void)? = nil,
    onSetUsageLimitAutoContinue: (@MainActor (Bool) async -> Void)? = nil,
    onResumeUsageLimitNow: (@MainActor () async -> Void)? = nil,
    onContinueUsageLimitOnAlternate: (@MainActor () async -> Void)? = nil,
    onStopSubagentTask: (@MainActor (String) async -> Void)? = nil,
    onBackgroundCommand: (@MainActor (String) async -> Void)? = nil,
    onSelectSubagent: (@MainActor (WorkSubagentSnapshot) async -> Void)? = nil,
    onOpenRemoteSpawnedChat: (@MainActor (CtoRemoteSpawn) -> Void)? = nil,
    onOpenSubagentDetail: (@MainActor (WorkSubagentSnapshot) async -> Void)? = nil,
    childChatTitle: (@MainActor (String) -> String?)? = nil,
    onApproveRequest: @escaping @MainActor (String, AgentChatApprovalDecision, String?) async -> Void = { _, _, _ in },
    onImplementPlanInNewChat: (@MainActor (String) async -> Void)? = nil,
    onRespondToQuestion: @escaping @MainActor (String, String, AgentChatInputAnswerValue?, String?) async -> Void = { _, _, _, _ in },
    onSubmitQuestionAnswers: @escaping @MainActor (String, [String: AgentChatInputAnswerValue], String?) async -> Void = { _, _, _ in },
    onDeclineQuestion: @escaping @MainActor (String) async -> Void = { _ in },
    onDismissQuestion: (@MainActor (String) async -> Void)? = nil,
    onRespondToPermission: @escaping @MainActor (String, AgentChatApprovalDecision) async -> Void = { _, _ in },
    onAnswerAgentCard: (@MainActor (String, AgentChatApprovalDecision, [String: AgentChatInputAnswerValue]?, String?) async -> Void)? = nil,
    onRetryLoad: @escaping @MainActor () async -> Void = {},
    onOpenFile: @escaping @MainActor (String) async -> Void = { _ in },
    onOpenPr: @escaping @MainActor (Int) async -> Void = { _ in },
    onLoadArtifact: @escaping WorkArtifactLoader = { _, _ in },
    onRefreshArtifacts: @escaping @MainActor () async -> Void = {},
    onResolveMissingProof: (@MainActor (String) async -> Void)? = nil,
    onCancelSteer: @escaping @MainActor (String) async -> Void = { _ in },
    onEditSteer: @escaping @MainActor (String, String) async -> Void = { _, _ in },
    onDispatchSteerInline: (@MainActor (String) async -> Void)? = nil,
    onDispatchSteerInterrupt: (@MainActor (String) async -> Void)? = nil,
    onMoveSteer: (@MainActor (String, Int) async -> Void)? = nil,
    onSelectModel: @escaping @MainActor (String, String?) async -> Bool = { _, _ in false },
    onSelectRuntimeMode: @escaping @MainActor (String) async -> Bool = { _ in false },
    onSelectEffort: @escaping @MainActor (String) async -> Void = { _ in },
    onSelectCodexFastMode: @escaping @MainActor (Bool) async -> Bool = { _ in false },
    onSelectCopilotTiers: @escaping @MainActor (String, String?) async -> Bool = { _, _ in false },
    onOpenParentSession: (() -> Void)? = nil,
    loadModelUpgradeCandidates: (@MainActor () async -> [String]?)? = nil,
    onLoadOlderTranscript: (@MainActor () async -> WorkChatOlderHistoryLoadResult)? = nil,
    onOpenChatInfo: (() -> Void)? = nil,
    onForkChatInLane: (@MainActor () async -> Void)? = nil,
    onOpenPrDetails: (() -> Void)? = nil,
    onSetPrWatch: ((String?) -> Void)? = nil,
    onSetCodexGoal: ((String) -> Void)? = nil,
    onSetCodexGoalPaused: ((Bool) -> Void)? = nil,
    onMarkCodexGoalOutcome: ((String) -> Void)? = nil,
    onClearCodexGoal: (() -> Void)? = nil,
    onEditChatGoal: ((String) -> Void)? = nil,
    onSetChatGoalPaused: ((Bool) -> Void)? = nil,
    onClearChatGoal: (() -> Void)? = nil,
    onRecoverCodexTurn: (@MainActor (String, String, String) async throws -> String)? = nil,
    onRunUnprocessedMessage: (@MainActor (WorkChatMessage) async throws -> Void)? = nil,
    onEditUnprocessedMessage: (@MainActor (WorkChatMessage) async throws -> Void)? = nil,
    onDismissUnprocessedMessage: (@MainActor (WorkChatMessage) async throws -> Void)? = nil,
    onRetryTranscript: (() -> Void)? = nil,
    onTakeOverSubagent: (@MainActor () async -> Void)? = nil,
    onKeepReportingSubagent: (@MainActor () async -> Void)? = nil,
    onUpdateThreadComment: (@MainActor (String, String?, Bool?) async throws -> Void)? = nil,
    onDeleteThreadComment: (@MainActor (String) async throws -> Void)? = nil,
    onCreateThreadComment: (@MainActor (WorkThreadCommentDraft) async throws -> Void)? = nil,
    crossMachineHandoffActions: WorkCrossMachineHandoffActions? = nil,
    crossMachineBatchMoveApprovalActions: WorkCrossMachineBatchMoveApprovalActions? = nil,
    onAttachIssue: (() -> Void)? = nil,
    onAttachGitHubIssue: (() -> Void)? = nil,
    onOpenSideChat: (() -> Void)? = nil,
    onReactToAssistantMessage: (@MainActor (_ targetKey: String, _ emoji: String?, _ part: WorkChatReactionPart?) async throws -> Void)? = nil,
    onWakeCloudComputer: (() -> Void)? = nil,
    onMakeLead: (@MainActor () async -> Void)? = nil
  ) {
    self.onOpenLane = onOpenLane
    self.onSend = onSend
    self.onSendWithCompaction = onSendWithCompaction
    self.onSteerPlainText = onSteerPlainText
    self.onInterrupt = onInterrupt
    self.onRestoreCancelledQueue = onRestoreCancelledQueue
    self.onSetUsageLimitAutoContinue = onSetUsageLimitAutoContinue
    self.onResumeUsageLimitNow = onResumeUsageLimitNow
    self.onContinueUsageLimitOnAlternate = onContinueUsageLimitOnAlternate
    self.onStopSubagentTask = onStopSubagentTask
    self.onBackgroundCommand = onBackgroundCommand
    self.onSelectSubagent = onSelectSubagent
    self.onOpenRemoteSpawnedChat = onOpenRemoteSpawnedChat
    self.onOpenSubagentDetail = onOpenSubagentDetail
    self.childChatTitle = childChatTitle
    self.onApproveRequest = onApproveRequest
    self.onImplementPlanInNewChat = onImplementPlanInNewChat
    self.onRespondToQuestion = onRespondToQuestion
    self.onSubmitQuestionAnswers = onSubmitQuestionAnswers
    self.onDeclineQuestion = onDeclineQuestion
    self.onDismissQuestion = onDismissQuestion
    self.onRespondToPermission = onRespondToPermission
    self.onAnswerAgentCard = onAnswerAgentCard
    self.onRetryLoad = onRetryLoad
    self.onOpenFile = onOpenFile
    self.onOpenPr = onOpenPr
    self.onLoadArtifact = onLoadArtifact
    self.onRefreshArtifacts = onRefreshArtifacts
    self.onResolveMissingProof = onResolveMissingProof
    self.onCancelSteer = onCancelSteer
    self.onEditSteer = onEditSteer
    self.onDispatchSteerInline = onDispatchSteerInline
    self.onDispatchSteerInterrupt = onDispatchSteerInterrupt
    self.onMoveSteer = onMoveSteer
    self.onSelectModel = onSelectModel
    self.onSelectRuntimeMode = onSelectRuntimeMode
    self.onSelectEffort = onSelectEffort
    self.onSelectCodexFastMode = onSelectCodexFastMode
    self.onSelectCopilotTiers = onSelectCopilotTiers
    self.onOpenParentSession = onOpenParentSession
    self.loadModelUpgradeCandidates = loadModelUpgradeCandidates
    self.onLoadOlderTranscript = onLoadOlderTranscript
    self.onOpenChatInfo = onOpenChatInfo
    self.onForkChatInLane = onForkChatInLane
    self.onOpenPrDetails = onOpenPrDetails
    self.onSetPrWatch = onSetPrWatch
    self.onSetCodexGoal = onSetCodexGoal
    self.onSetCodexGoalPaused = onSetCodexGoalPaused
    self.onMarkCodexGoalOutcome = onMarkCodexGoalOutcome
    self.onClearCodexGoal = onClearCodexGoal
    self.onEditChatGoal = onEditChatGoal
    self.onSetChatGoalPaused = onSetChatGoalPaused
    self.onClearChatGoal = onClearChatGoal
    self.onRecoverCodexTurn = onRecoverCodexTurn
    self.onRunUnprocessedMessage = onRunUnprocessedMessage
    self.onEditUnprocessedMessage = onEditUnprocessedMessage
    self.onDismissUnprocessedMessage = onDismissUnprocessedMessage
    self.onRetryTranscript = onRetryTranscript
    self.onTakeOverSubagent = onTakeOverSubagent
    self.onKeepReportingSubagent = onKeepReportingSubagent
    self.onUpdateThreadComment = onUpdateThreadComment
    self.onDeleteThreadComment = onDeleteThreadComment
    self.onCreateThreadComment = onCreateThreadComment
    self.crossMachineHandoffActions = crossMachineHandoffActions
    self.crossMachineBatchMoveApprovalActions = crossMachineBatchMoveApprovalActions
    self.onAttachIssue = onAttachIssue
    self.onAttachGitHubIssue = onAttachGitHubIssue
    self.onOpenSideChat = onOpenSideChat
    self.onReactToAssistantMessage = onReactToAssistantMessage
    self.onWakeCloudComputer = onWakeCloudComputer
    self.onMakeLead = onMakeLead
  }

  /// Bitmask of all 52 optional action closures so `WorkChatSessionView: Equatable`
  /// catches every nil <-> non-nil capability transition without comparing closures.
  var availabilityMask: UInt64 {
    var mask: UInt64 = 0
    if onOpenLane != nil { mask |= 1 << 0 }
    if onSendWithCompaction != nil { mask |= 1 << 1 }
    if onSteerPlainText != nil { mask |= 1 << 2 }
    if onRestoreCancelledQueue != nil { mask |= 1 << 3 }
    if onSetUsageLimitAutoContinue != nil { mask |= 1 << 4 }
    if onResumeUsageLimitNow != nil { mask |= 1 << 5 }
    if onContinueUsageLimitOnAlternate != nil { mask |= 1 << 6 }
    if onStopSubagentTask != nil { mask |= 1 << 7 }
    if onBackgroundCommand != nil { mask |= 1 << 8 }
    if onSelectSubagent != nil { mask |= 1 << 9 }
    if onOpenRemoteSpawnedChat != nil { mask |= 1 << 10 }
    if onOpenSubagentDetail != nil { mask |= 1 << 11 }
    if childChatTitle != nil { mask |= 1 << 12 }
    if onImplementPlanInNewChat != nil { mask |= 1 << 13 }
    if onDismissQuestion != nil { mask |= 1 << 14 }
    if onAnswerAgentCard != nil { mask |= 1 << 15 }
    if onResolveMissingProof != nil { mask |= 1 << 16 }
    if onDispatchSteerInline != nil { mask |= 1 << 17 }
    if onDispatchSteerInterrupt != nil { mask |= 1 << 18 }
    if onMoveSteer != nil { mask |= 1 << 19 }
    if onOpenParentSession != nil { mask |= 1 << 20 }
    if loadModelUpgradeCandidates != nil { mask |= 1 << 21 }
    if onLoadOlderTranscript != nil { mask |= 1 << 22 }
    if onOpenChatInfo != nil { mask |= 1 << 23 }
    if onForkChatInLane != nil { mask |= 1 << 24 }
    if onOpenPrDetails != nil { mask |= 1 << 25 }
    if onSetPrWatch != nil { mask |= 1 << 26 }
    if onSetCodexGoal != nil { mask |= 1 << 27 }
    if onSetCodexGoalPaused != nil { mask |= 1 << 28 }
    if onMarkCodexGoalOutcome != nil { mask |= 1 << 29 }
    if onClearCodexGoal != nil { mask |= 1 << 30 }
    if onEditChatGoal != nil { mask |= 1 << 31 }
    if onSetChatGoalPaused != nil { mask |= 1 << 32 }
    if onClearChatGoal != nil { mask |= 1 << 33 }
    if onRecoverCodexTurn != nil { mask |= 1 << 34 }
    if onRunUnprocessedMessage != nil { mask |= 1 << 35 }
    if onEditUnprocessedMessage != nil { mask |= 1 << 36 }
    if onDismissUnprocessedMessage != nil { mask |= 1 << 37 }
    if onRetryTranscript != nil { mask |= 1 << 38 }
    if onTakeOverSubagent != nil { mask |= 1 << 39 }
    if onKeepReportingSubagent != nil { mask |= 1 << 40 }
    if onUpdateThreadComment != nil { mask |= 1 << 41 }
    if onDeleteThreadComment != nil { mask |= 1 << 42 }
    if onCreateThreadComment != nil { mask |= 1 << 43 }
    if crossMachineHandoffActions != nil { mask |= 1 << 44 }
    if crossMachineBatchMoveApprovalActions != nil { mask |= 1 << 45 }
    if onAttachIssue != nil { mask |= 1 << 46 }
    if onAttachGitHubIssue != nil { mask |= 1 << 47 }
    if onOpenSideChat != nil { mask |= 1 << 48 }
    if onReactToAssistantMessage != nil { mask |= 1 << 49 }
    if onWakeCloudComputer != nil { mask |= 1 << 50 }
    if onMakeLead != nil { mask |= 1 << 51 }
    if onOpenChildSession != nil { mask |= 1 << 52 }
    if onOpenCloudCliDraft != nil { mask |= 1 << 53 }
    if onUndoHeldModel != nil { mask |= 1 << 54 }
    if openCodeKey != nil { mask |= 1 << 55 }
    if onUseGrokSignIn != nil { mask |= 1 << 56 }
    if onUsePlan != nil { mask |= 1 << 57 }
    if onConnectPlan != nil { mask |= 1 << 58 }
    return mask
  }
}

struct WorkChatSessionView: View, Equatable {
  @Environment(\.accessibilityReduceMotion) var reduceMotion
  /// A non-observing handle, NOT `@EnvironmentObject`: SyncService publishes
  /// ~15 times a second on a connected phone, and observing it here re-ran
  /// this body — and rebuilt every transcript row — on each publish. The one
  /// SyncService value this view draws arrives as
  /// `suppressDomainHydrationNotices` from the destination, which observes it.
  @Environment(\.workSyncService) private var syncServiceReference
  @Environment(\.workHeldTools) private var heldTools

  let session: WorkChatSessionRenderContext
  let chatSummaryContext: WorkChatSummaryRenderContext
  /// The thread engine's main-actor face. Every transcript-derived value this
  /// view draws (timeline, presentation, pending inputs, streaming state) is a
  /// field of `thread.frame`, folded off the main actor.
  let thread: ChatThreadModel
  let artifacts: [ComputerUseArtifactSummary]
  let cardExpansionSnapshot: WorkCardExpansionState
  let cardExpansionRenderSignature: Int
  let artifactContentRenderSignature: Int
  let artifactDrawerPresentedSnapshot: Bool
  let sendingSnapshot: Bool
  let errorMessageSnapshot: String?
  @Binding var cardExpansion: WorkCardExpansionState
  @Binding var artifactContent: [String: WorkLoadedArtifactContent]
  @Binding var fullscreenImage: WorkFullscreenImage?
  @Binding var artifactDrawerPresented: Bool
  let artifactRefreshInFlight: Bool
  let artifactRefreshError: String?
  @Binding var sending: Bool
  @Binding var errorMessage: String?
  @State var sessionActionCount = 0
  @State var bulkAccept = WorkBulkAccept()
  var actionInFlight: Bool { sessionActionCount > 0 || bulkAccept.running }
  @State var isNearBottom = true
  @State var unreadBelowCount = 0
  @State var lastTimelineTailId: String?
  /// The CTO thread's drawn row ids at the last timeline change: its "new
  /// messages below" counts only rows it newly draws, not the hidden work
  /// (and not a page shift that drops an old row as a new one arrives).
  @State var lastCtoDrawnRowIds: Set<String> = []
  /// The digest line's height, grown with Dynamic Type like its caption.
  @ScaledMetric(relativeTo: .caption) var ctoDigestHeight: CGFloat = ctoDigestLineHeight
  @State var scrollViewportHeight: CGFloat = ChatThreadModel.lastViewportHeight
  @State private var chatContainerHeight: CGFloat = 0
  @State private var composerBaseHeight: CGFloat = 48
  @State private var blockedNoticeHeight: CGFloat = 0
  @State private var badgeRowHasContent = false
  /// The pills' own width, and the width of the row they are in. A Lead's
  /// status shares the row only while both fit (`leadStatusSharesPillRow`).
  @State private var badgeRowPillsWidth: CGFloat = 0
  @State private var composerRowWidth: CGFloat = 0
  /// The Now Live pill draws from its own store; this counts it among the pills.
  @State private var nowLivePillShown = false
  @Environment(\.dynamicTypeSize) private var dynamicTypeSize
  /// The transcript's frame in the chat column's space. It extends under the
  /// header and the composer; the insets are derived from how far.
  @State var transcriptFrameInColumn: CGRect = .zero
  /// A sign-in card the person dismissed, by the failed turn (or the
  /// before-send reason) it was for.
  @State var dismissedSignInFailureId: String?
  /// A refused OpenCode key the person put away or replaced, by its failed turn.
  @State var settledOpenCodeRefusalId: String?
  /// Whether the machine says the chat's agent has no login, read when the
  /// chat opens (desktop reads the same status for its before-send card).
  /// Keyed, so another provider's or machine's answer never stands in while a
  /// new read runs. Until it is in, `WorkSignedOutAgents` has the last one.
  @State var providerLoginAnswer: WorkProviderLoginAnswer?
  /// The free model the sign-in card offers a brand-new person on the chat's
  /// machine, or nil (someone signed in there before, or no free models).
  @State var signInFreeModelId: String?
  /// A "Use a free model" switch is running: another tap does nothing, so a
  /// stopped turn is sent once.
  @State var signInFreeModelSwitching = false
  @State var bottomChromeMinY: CGFloat = 0
  @State var transcriptSafeInsets = EdgeInsets()
  /// The transcript's handle on its own `UICollectionView`. Replaces the
  /// `ScrollViewProxy` that used to be threaded through every row builder.
  @State var transcriptScroller = WorkChatTranscriptScroller()
  /// What the scenes in this transcript reach the chat through: the timeline,
  /// to see whether the reader answered, and the prompt box.
  @State var sceneBridge = WorkSceneChatBridge()
  @State var contextUsageViewModelCache = WorkContextUsageViewModelCache()
  /// One presentation host for every box in this transcript. Boxes reach it
  /// through `\.workOutputViewer` rather than each carrying its own cover.
  @StateObject var outputViewer = WorkOutputViewerModel()
  /// The one text-selection sheet for this chat's transcript rows.
  @StateObject var textSelection = WorkMessageTextSelectionModel()
  /// The skill chip sheet: one per chat surface, asked for by chips in cells.
  @StateObject var skillInstructions = WorkSkillInstructionsModel()
  /// The team board sheet: one per chat surface, asked for by Swarm links in cells.
  @StateObject var teamBoard = WorkTeamBoardPresenter()
  @State var composerSettingMutationInFlight = false
  @State var composerSettingMutationGeneration = 0
  @State var pendingCodexFastMode: Bool?
  @State var scrollStateSessionId: String?
  @State var olderHistoryLoadInFlight = false
  @State var olderHistoryLoadError: String?
  @State var olderHistoryTriggerArmed = true
  @State var olderHistoryPrefillCount = 0
  @State var olderHistoryPullRetryDragGeneration: Int? = nil
  /// Consecutive older pages that added no timeline rows (see
  /// `requestEarlierTimelineEntries`).
  @State var olderHistoryEmptyPageChain = 0
  /// Set when automatic older-history paging hit `workChatOlderHistoryEmptyPageChainLimit`
  /// without yielding a visible row, so the empty state stops chaining and
  /// offers an explicit Load earlier button instead of spinning.
  @State var olderHistoryEmptyPageChainLimitReached = false
  /// Set when a disk-cached frame reported older history before the first live
  /// host snapshot arrived to supply a cursor; clears as soon as a host frame
  /// lands so automatic backfill resumes without burning the empty-page cap.
  @State var olderHistoryAwaitingHostSnapshot = false
  /// The reveal of buffered history under way; cleared when a frame with at
  /// least that many entries lands.
  @State var olderRevealRequested: OlderRowsReveal?
  @State var olderHistoryAutomaticContinuationPending = false
  @State var olderHistoryLoadTask: Task<Void, Never>?
  let isLive: Bool
  /// The chat's ADE Cloud computer sleeps with its card kept: an answer goes
  /// through and wakes it, so cards stay answerable with no live link.
  var answersWakeCloudComputer = false
  /// A waiting card (question, approval, permission) can take an answer now.
  var pendingInputAnswerable: Bool { isLive || answersWakeCloudComputer }
  let hostUnreachable: Bool
  /// `SyncService.shouldSuppressDomainHydrationNotices`, read by the caller.
  var suppressDomainHydrationNotices = false
  /// The error card's title when the error is not a load failure (a card answer's).
  var errorNoticeTitle: String?
  let canComposeMessages: Bool
  let canSendMessages: Bool
  let sendWillQueue: Bool
  let sendWillQueueIsReconnect: Bool
  let activeSendModesAvailable: Bool
  let queueAwareStopAvailable: Bool
  let transportHealth: SyncTransportHealth
  let composerDraftRestore: WorkChatComposerDraftRestore?
  var inputLockMessage: String? = nil
  /// Why a send can't go now, from the chat's host screen (an ADE Cloud
  /// chat whose deleted computer ADE can't make again). The composer can't
  /// send and says this; the same sentence is the line above the chat.
  var sendBlockedReason: String? = nil
  var cloudBillingFailure: WorkBillingFailure? = nil
  /// Read through `CloudPlan`; here so the sign-in offers follow the account's switches.
  var cloudPlans: [CloudPlanProvider] = []
  /// Stable reference box for action closures so `WorkChatSessionView: Equatable`
  /// skips `body` when parent re-evaluates with identical data and capabilities.
  let actions: WorkChatSessionActions
  /// Value-type snapshot of `actions.availabilityMask` at construction time so
  /// in-place closure box updates still trip `Equatable` when an optional
  /// capability flips between `nil` and non-`nil`.
  var actionsAvailabilityMask: UInt64
  /// Cited proof the chat's list does not hold, found on the chat's host by id.
  var citedProofArtifacts: [String: ComputerUseArtifactSummary] = [:]
  /// Per-id failure messages from missing-proof lookups so citations show a
  /// Retry card instead of falsely claiming the proof does not exist.
  var missingProofErrors: [String: String] = [:]
  /// Bumped when connectivity, proof capability, or ownership recovers so
  /// failed citations automatically re-try.
  var proofRetryGeneration: Int = 0
  /// Owning machine + project/bot + chat for scoping proof media caches and
  /// rebinding citations cleanly across ownership changes.
  var proofOwnerKey: WorkChatProofOwnerKey? = nil

  var resolvedSessionStatus: String? = nil
  /// Set while the chat's ADE Cloud computer is not awake: the picker lists
  /// ADE Cloud's models instead of asking a machine the chat is not on.
  var modelPickerCloudCatalog: CloudModelCatalog? = nil
  var modelPickerTargetKey: String? = nil
  /// Target project on the workspace owner for `chat.modelCatalog` when this
  /// chat belongs to a different project/checkout than the open tab (or while
  /// an account project is focused). Nil for personal chats, remote-machine
  /// chats, and chats in the workspace owner's active open project.
  var modelPickerCatalogProject: SyncCatalogProject? = nil
  var lanes: [LaneSummary] = []
  var lanesRenderSignature: Int = 0
  var subagentSnapshots: [WorkSubagentSnapshot] = []
  var subagentSnapshotsRenderSignature: Int = 0
  var scheduledWorkSnapshots: [WorkScheduledWorkSnapshot] = []
  var scheduledWorkSnapshotsRenderSignature: Int = 0
  /// What the Chat info pill says, or nil when it should not show: only while
  /// a subagent or background work is running, or proof was filed.
  var chatInfoPill: WorkChatInfoPillModel? = nil
  var prBadge: WorkChatPrBadgeModel? = nil
  /// PR Watch / Ship for the chat's open PR. Nil hides the chip (no open PR,
  /// or a host without `prs.setChatWatch`).
  var prWatch: WorkChatPrWatchModel? = nil
  var compactComposer = false
  /// The CTO identity session, which may never queue: the host rewrites a
  /// queued delivery on that session into the provider's first live-redirect
  /// mode, so a "send after turn" entry in the composer menu would promise a
  /// wait the brain never honors. Deliberately its own flag rather than a
  /// second meaning for `showsLaneActions`, which only governs lane/PR chrome.
  var liveRedirectOnlySends = false
  /// The chat's brain takes every steer mode its provider profile lists
  /// (`WorkActiveSendCapability.forProfileHost`).
  var hostHasProviderProfiles = false
  var isPersonalChat: Bool = false
  var attachmentsAvailable: Bool = true
  var personalModelCatalogAvailable: Bool = true
  var personalSessionUpdatesAvailable: Bool = true
  /// The machine that owns a personal chat; nil for the workspace owner.
  var personalMachineKey: String? = nil
  /// Whether the transcript this chat is showing has actually arrived. An empty
  /// timeline is the same shape for a brand-new chat, a transcript request still
  /// in flight, and a `chat_subscribe` that was dropped and will never be
  /// answered — only this tells the empty state which of the three it is.
  /// Defaults to `.idle` so callers that have not wired a real load state keep
  /// today's behaviour instead of silently claiming a chat is loading.
  var transcriptLoadState: WorkChatTranscriptLoadState = .idle
  /// False for a read-only quick look: no sign-in card there.
  var providerSignInAllowed: Bool = true
  /// The connection to the chat's machine, where a signed-out agent signs in
  /// again. Nil when the phone cannot reach that machine.
  var providerSignInHost: ProviderAccountsHost? = nil
  /// The chat's machine, by name, for the sign-in card.
  var providerSignInMachineName: String = "this computer"
  /// The Claude or Codex account the chat runs as; nil is the machine's default.
  var providerSignInInstanceId: String? = nil
  /// Kept for existing callers. Sign-in uses the chat's own host on every computer.
  var providerSignInIsAdeCloud: Bool = false
  var cloudChatUsesKey = false
  /// The chat's DAEX Cloud computer, which the sign-in card wakes on a tap.
  var providerSignInCloudInstanceId: String? = nil
  var adeCloudSignInReadHosts: [ProviderAccountsHost] = []
  /// The chat's pending thread comments. Empty on a host that predates them.
  var threadComments: [ChatThreadComment] = []
  /// Which of them still save, or were refused.
  var threadCommentSaveStates: [String: ThreadCommentSaveState] = [:]
  /// The wide display's tools column. When set, a lane tool chip opens the
  /// chip's tool as a pane tab instead of a full-screen cover, and the chip's
  /// own poll is the pane's only state source. Nil on every pushed chat.
  var duoPane: DuoWorkPaneModel? = nil
  /// A book-folded Duo chat keeps its composer to the trailing page.
  @Environment(\.duoComposerLeadingInset) private var duoComposerLeadingInset
  @Environment(\.workCompactEdgeRail) private var workCompactEdgeRail
  @Environment(\.duoLayout) private var composerDuoLayout

  /// The tools pane is open beside this chat. Its tools are then in the pane's
  /// toolbar, so the composer drops its lane tool chips (never the chat's own).
  var duoPaneOpen = false
  /// Hands the lane tool chips up to the destination's header menus.
  var toolsRelay: WorkChatToolsRelay? = nil
  /// Narrow, non-observed reference to the chat's "Now Live" floating pill store.
  /// Observed ONLY by the leaf `WorkNowLiveFloatingPill` so stream polls NEVER
  /// invalidate `WorkChatSessionView.body` or the transcript.
  var livePillStore: WorkNowLivePillStore? = nil
  /// False for read-only cross-project chats, personal chats, and side chats
  /// where Work Tools must not poll or mutate device sources.
  var workToolsEnabled: Bool = true
  /// Set on the CTO thread only. Its turns draw calm: quiet chips for state
  /// changes instead of the turn-end line, one working line while it runs.
  /// Every other chat leaves it nil and renders exactly as before.
  var ctoLive: CtoLiveModel? = nil
  /// Set on a Lead's chat only. Its live status sits above the composer
  /// (`leadWorkingFooter`) instead of in the thread.
  var leadConfig: SessionLeadConfig? = nil
  /// The Lead's own status line, for its footer.
  var leadStatusNote: String? = nil
  /// What the Lead waits for on its own (`workSessionWaitsLine`).
  var leadWaitsLine: String? = nil
  /// Genuine unresolved failure line for the Lead or its helpers; outranks pure passive waits.
  var leadFailureLine: String? = nil
  /// Compact unresolved failure tag shown alongside active work when needed.
  var leadFailureShortTag: String? = nil
  /// The Lead's computer sleeps or is gone: nothing here says what it does now.
  var leadComputerAway = false
  /// Set when this chat runs enough threads to be offered to become a Lead.
  var leadPromotion: WorkLeadPromotionOffer? = nil
  /// True when older transcript history can be paged from the account server
  /// while the chat's computer is asleep (`chatSendsThroughCloudAccount`).
  var canPageOlderHistoryWhileOffline: Bool = false
  /// True for an open-checkout bot/scout chat while an account project tab is
  /// active: its model picker queries `personalChats.modelCatalog` instead of
  /// hitting the account-project refusal on `chat.modelCatalog`.
  var modelPickerUsesPersonalScope: Bool = false
  /// The person's reactions shown before their machine's event arrives, by
  /// reaction key. Pruned once the transcript shows the same state.
  @State var assistantReactionOverrides: [String: WorkAssistantReactionOverride] = [:]
  /// Briefly highlighted entry id after tapping a scout's `↩ <preview>` link.
  @State var highlightedReplyEntryId: String? = nil
  /// Pending reply-to target while older history is loading.
  @State var pendingReplyJumpTargetKey: String? = nil
  /// Bounded number of older transcript pages fetched while seeking a reply-to target.
  @State var pendingReplyJumpPagesLoaded = 0
  /// Guards against overlapping older-page loads during a reply-to jump.
  @State var pendingReplyJumpLoading = false
  @State var pendingReplyJumpAwaitingHostSnapshot = false
  /// A refused reaction says why here.
  @State var reactionToast: ADEToastMessage?
  /// The CTO thread's "Waiting on you" card shows (it stands above the pill
  /// row, so the jump-to-latest button keeps a row of its own).
  @State var ctoNeedsShown = false
  /// The "Waiting on you" card is open (the digest line at the top opens it).
  @State var ctoNeedsOpen = false
  /// The digest line ("1 needs you · 2 working") shows at the top.
  @State var ctoDigestShown = false
  @State var ctoVisibleEntriesCache = CtoVisibleEntriesCache()
  /// Messages ADE Cloud holds for this chat while its computer is asleep:
  /// drawn after the transcript as the person's own messages, with the
  /// working line while the server moves them. Nil for any other chat.
  var cloudHeld: WorkCloudHeldThread? = nil
  /// The ADE Cloud lane computer this chat runs on, when the account's
  /// sponsored cards may show (`AccountCloudStore` `sponsored.ads`, not
  /// declined). Nil for a chat on the person's own machines, and wherever
  /// the host doesn't set it. Read through `sponsoredChatInstanceId`.
  var sponsoredInstanceId: String? = nil
  /// The account's ADE Free Models state, when this chat runs an ADE Free
  /// Model the person agreed to (on any machine). Nil otherwise, and wherever
  /// the host doesn't set it. Read through `sponsoredChatFreeModels`.
  var sponsoredFreeModels: CloudFreeModelsState? = nil
  /// The DAEX Free Model the last send stopped on because ads are off, while
  /// the chat still has it and they still are: the card above the prompt box.
  var adsOffModelId: String? = nil
  /// Pricing v3: this chat holds (or recently held) the live cloud iPhone (`cloudHeldPhoneId`), so
  /// it shows ads on any machine. False wherever the host doesn't set it.
  var sponsoredHoldsPhone = false
  /// Human-readable title for the "Why am I seeing this?" sheet.
  var sponsoredChatTitle: String? = nil
  /// This chat's DAEX Cloud lane state, when it lives on a cloud computer.
  var cloudLaneState: CloudLaneState? = nil
  /// A scout's chat: when the text came that wakes its computer now. Nil once its turn runs.
  var scoutTextedAt: Date? = nil
  /// Nothing from the chat's DAEX Cloud computer updates its cards now: it is
  /// asleep, waking, deleted, refused or signed out.
  var cloudComputerAtRest: Bool { cloudLaneState.map { $0 != .awake } ?? false }
  /// Mac phase / stopping / unavailable facts for this chat's cloud computer.
  var cloudComputerWords: CloudLaneComputerWords = CloudLaneComputerWords()
  /// True when a replacement computer is being created for a deleted lane computer.
  var isStartingReplacementCloudComputer = false
  /// True when the last account-server read failed while this cloud chat is resting.
  var cloudServerOffline = false
  var headerConnectionState: WorkChatHeaderConnectionState = .connected
  /// False in Duo `.embedded` mode where `WorkChatGlassHeader` is not drawn.
  var showsHeaderReconnectPill = true
  /// Where the place under the last reply sits on screen. `@State`, not
  /// observed: only the slot redraws when it moves.
  @State var sponsoredSlot = WorkSponsoredSlotModel()
  /// The card the sponsored slot last placed, as a key: the reply row an
  /// inline line ends is re-measured (a new row revision) when it changes.
  @State var sponsoredPlacedKey: String?
  /// What the slot under the reply draws, as a key: its row is re-measured when it changes.
  @State var sponsoredShownKey: String?
  /// What the inline line at the reply's end draws, as a key: that reply row is re-measured when it changes.
  @State var sponsoredInlineShownKey: String?
  /// The CTO greeting's starters: fills the composer with the text.

  @State private var threadCommentsSheetPresented = false
  /// Compact first for the next send: nil follows the offer's own default.
  /// Lives here, not in the composer, so its pill can ride the one pill row.
  @State private var compactFirstChoice: Bool? = nil
  /// Bumped when an idle chat's prompt-cache expiry timer fires so the pill row
  /// surfaces `WorkCompactFirstPill` even when `.equatable()` skips parent renders.
  @State private var compactFirstExpiryTick: UInt64 = 0
  /// Bumped when the held-settings chip is hidden (`WorkHiddenPendingSettings`).
  @State private var pendingSettingsHideTick: UInt64 = 0
  /// Bumped when a live CI card goes to rest by time alone (`nextCiCardRest`):
  /// no frame and no input changes then, so nothing else draws its row again.
  @State private var ciCardRestTick: UInt64 = 0
  /// A thread link ("3 proof filed") opens the proof drawer narrowed to the
  /// records it counted. Dismissing the drawer clears it, so every other way
  /// in opens on everything.
  @State var proofDrawerFocus: WorkProofDrawerFocus?
  @StateObject var handoffSendGate = WorkHandoffSendGate()
  @State var steerEditDrafts: [String: String] = [:]
  /// The composer's draft, held without watching it (typing must not redraw
  /// this screen); the model picker's actions control watches it itself.
  @State var composerDraftRef = WorkComposerDraftRef()
  struct ModelPickerRequest: Identifiable {
    let id = UUID()
    var provider: String?
    var preferNonFreeDefault = false
    var initialMode: WorkModelPickerMode = .use
    var tagReplaceRange: NSRange? = nil
  }
  @State var modelPickerRequest: ModelPickerRequest?
  @State var accountSignInSheetPresented = false
  /// Mirrors `AccountService.shared.isSignedIn` via a deduplicated publisher so
  /// error cards drop their `Sign in` button immediately when sign-in completes
  /// without subscribing the chat body to unrelated account refreshes.
  @State var isAccountSignedIn = AccountService.shared.isSignedIn
  /// The Copilot tiers the picker reported for the selection in progress.
  @State var pickedCopilotTiers: (String, String?)? = nil
  @State var toolActivitySheet: WorkToolActivitySheetSelection?
  @State var modelUpdateInFlight = false
  private struct ModelPick {
    let scope: [String?]
    let chat: WorkOpenChatPayer?
    let model: WorkModelOption
    let provider: String
    let change: WorkPayerChange
    let effort: String
    let fast: Bool
    let tiers: (String, String?)?
  }

  private struct GrokBillingPick {
    let scope: [String?]
    let modelId: String
    let connection: ChatSessionConnection
    let effort: String?
  }

  @State private var pickGeneration = 0
  @State private var retryPick: ModelPick?
  @State private var retryGrokBillingPick: GrokBillingPick?
  @State private var pickFailure: String?
  /// A newer version of the chat's model its machine runs (ADE-300), and
  /// that machine's models, read with it. Only suggested: an open chat keeps
  /// its model until the person switches.
  @State var modelUpgradeOffer: WorkModelUpgrade?
  @State var modelUpgradeAvailable: [String] = []
  /// An older version picked by hand in the picker: its pair is turned down
  /// once the chat's machine's list is read (`refreshModelUpgradeOffer`).
  @State var modelUpgradeHandPicked: String?
  /// Bumped each time a NEW blocking pending input arrives so the body can fire
  /// a single light haptic — keeps a question/plan gate from being missed.
  @State var blockingPendingHapticToken = 0
  /// Last blocking pending-input id we reacted to, so re-renders that keep the
  /// same gate open don't re-fire the haptic or re-scroll.
  @State var lastBlockingPendingInputId: String?
  /// Light haptic when a Claude session-quota card first appears.
  @State var quotaCardHapticToken = 0
  @State var lastLiveQuotaCardId: String?
  @State var pendingStrip = WorkPendingStripState()
  @State var pendingDrafts = WorkPendingDrafts()
  /// The sync facts the prompt box draws.
  var composerSync = WorkComposerSyncInputs()
  /// Non-observed fallback pill store used only when a caller doesn't pass one
  /// (e.g., standalone previews). Held via `@State` so updates never invalidate
  /// `WorkChatSessionView.body`.
  @State private var fallbackLivePillStore = WorkNowLivePillStore()
  private var activeLivePillStore: WorkNowLivePillStore { livePillStore ?? fallbackLivePillStore }
  #if DEBUG
  /// Fixture seam: installs these chips instead of polling the sync socket.
  var previewLaneTools: WorkLaneToolsPreview? = nil
  #endif

  // MARK: - Action Closure Forwarding

  var onOpenLane: (() -> Void)? {
    get { actions.onOpenLane }
    set { actions.onOpenLane = newValue; actionsAvailabilityMask = actions.availabilityMask }
  }
  var onSend: @MainActor (String, [WorkChatInputAttachment], WorkActiveSendMode) async -> Bool {
    get { actions.onSend }
    set { actions.onSend = newValue }
  }
  var onSendWithCompaction: (@MainActor (String, [WorkChatInputAttachment], WorkActiveSendMode, Bool) async -> Bool)? {
    get { actions.onSendWithCompaction }
    set { actions.onSendWithCompaction = newValue; actionsAvailabilityMask = actions.availabilityMask }
  }
  var onSteerPlainText: (@MainActor (String) async -> Bool)? {
    get { actions.onSteerPlainText }
    set { actions.onSteerPlainText = newValue; actionsAvailabilityMask = actions.availabilityMask }
  }
  var onInterrupt: @MainActor (AgentChatStopMode) async -> Void {
    get { actions.onInterrupt }
    set { actions.onInterrupt = newValue }
  }
  var onRestoreCancelledQueue: (@MainActor (String) async -> Void)? {
    get { actions.onRestoreCancelledQueue }
    set { actions.onRestoreCancelledQueue = newValue; actionsAvailabilityMask = actions.availabilityMask }
  }
  var onSetUsageLimitAutoContinue: (@MainActor (Bool) async -> Void)? {
    get { actions.onSetUsageLimitAutoContinue }
    set { actions.onSetUsageLimitAutoContinue = newValue; actionsAvailabilityMask = actions.availabilityMask }
  }
  var onResumeUsageLimitNow: (@MainActor () async -> Void)? {
    get { actions.onResumeUsageLimitNow }
    set { actions.onResumeUsageLimitNow = newValue; actionsAvailabilityMask = actions.availabilityMask }
  }
  var onContinueUsageLimitOnAlternate: (@MainActor () async -> Void)? {
    get { actions.onContinueUsageLimitOnAlternate }
    set { actions.onContinueUsageLimitOnAlternate = newValue; actionsAvailabilityMask = actions.availabilityMask }
  }
  var onStopSubagentTask: (@MainActor (String) async -> Void)? {
    get { actions.onStopSubagentTask }
    set { actions.onStopSubagentTask = newValue; actionsAvailabilityMask = actions.availabilityMask }
  }
  var onBackgroundCommand: (@MainActor (String) async -> Void)? {
    get { actions.onBackgroundCommand }
    set { actions.onBackgroundCommand = newValue; actionsAvailabilityMask = actions.availabilityMask }
  }
  var onSelectSubagent: (@MainActor (WorkSubagentSnapshot) async -> Void)? {
    get { actions.onSelectSubagent }
    set { actions.onSelectSubagent = newValue; actionsAvailabilityMask = actions.availabilityMask }
  }
  var onOpenRemoteSpawnedChat: (@MainActor (CtoRemoteSpawn) -> Void)? {
    get { actions.onOpenRemoteSpawnedChat }
    set { actions.onOpenRemoteSpawnedChat = newValue; actionsAvailabilityMask = actions.availabilityMask }
  }
  var onOpenSubagentDetail: (@MainActor (WorkSubagentSnapshot) async -> Void)? {
    get { actions.onOpenSubagentDetail }
    set { actions.onOpenSubagentDetail = newValue; actionsAvailabilityMask = actions.availabilityMask }
  }
  var childChatTitle: (@MainActor (String) -> String?)? {
    get { actions.childChatTitle }
    set { actions.childChatTitle = newValue; actionsAvailabilityMask = actions.availabilityMask }
  }
  var onApproveRequest: @MainActor (String, AgentChatApprovalDecision, String?) async -> Void {
    get { actions.onApproveRequest }
    set { actions.onApproveRequest = newValue }
  }
  var onImplementPlanInNewChat: (@MainActor (String) async -> Void)? {
    get { actions.onImplementPlanInNewChat }
    set { actions.onImplementPlanInNewChat = newValue; actionsAvailabilityMask = actions.availabilityMask }
  }
  var onRespondToQuestion: @MainActor (String, String, AgentChatInputAnswerValue?, String?) async -> Void {
    get { actions.onRespondToQuestion }
    set { actions.onRespondToQuestion = newValue }
  }
  var onSubmitQuestionAnswers: @MainActor (String, [String: AgentChatInputAnswerValue], String?) async -> Void {
    get { actions.onSubmitQuestionAnswers }
    set { actions.onSubmitQuestionAnswers = newValue }
  }
  var onDeclineQuestion: @MainActor (String) async -> Void {
    get { actions.onDeclineQuestion }
    set { actions.onDeclineQuestion = newValue }
  }
  var onDismissQuestion: (@MainActor (String) async -> Void)? {
    get { actions.onDismissQuestion }
    set { actions.onDismissQuestion = newValue; actionsAvailabilityMask = actions.availabilityMask }
  }
  var onRespondToPermission: @MainActor (String, AgentChatApprovalDecision) async -> Void {
    get { actions.onRespondToPermission }
    set { actions.onRespondToPermission = newValue }
  }
  var onAnswerAgentCard: (@MainActor (String, AgentChatApprovalDecision, [String: AgentChatInputAnswerValue]?, String?) async -> Void)? {
    get { actions.onAnswerAgentCard }
    set { actions.onAnswerAgentCard = newValue; actionsAvailabilityMask = actions.availabilityMask }
  }
  var onRetryLoad: @MainActor () async -> Void {
    get { actions.onRetryLoad }
    set { actions.onRetryLoad = newValue }
  }
  var onOpenFile: @MainActor (String) async -> Void {
    get { actions.onOpenFile }
    set { actions.onOpenFile = newValue }
  }
  var onOpenPr: @MainActor (Int) async -> Void {
    get { actions.onOpenPr }
    set { actions.onOpenPr = newValue }
  }
  var onLoadArtifact: WorkArtifactLoader {
    get { actions.onLoadArtifact }
    set { actions.onLoadArtifact = newValue }
  }
  var onRefreshArtifacts: @MainActor () async -> Void {
    get { actions.onRefreshArtifacts }
    set { actions.onRefreshArtifacts = newValue }
  }
  var onResolveMissingProof: (@MainActor (String) async -> Void)? {
    get { actions.onResolveMissingProof }
    set { actions.onResolveMissingProof = newValue; actionsAvailabilityMask = actions.availabilityMask }
  }
  var onCancelSteer: @MainActor (String) async -> Void {
    get { actions.onCancelSteer }
    set { actions.onCancelSteer = newValue }
  }
  var onEditSteer: @MainActor (String, String) async -> Void {
    get { actions.onEditSteer }
    set { actions.onEditSteer = newValue }
  }
  var onDispatchSteerInline: (@MainActor (String) async -> Void)? {
    get { actions.onDispatchSteerInline }
    set { actions.onDispatchSteerInline = newValue; actionsAvailabilityMask = actions.availabilityMask }
  }
  var onDispatchSteerInterrupt: (@MainActor (String) async -> Void)? {
    get { actions.onDispatchSteerInterrupt }
    set { actions.onDispatchSteerInterrupt = newValue; actionsAvailabilityMask = actions.availabilityMask }
  }
  var onMoveSteer: (@MainActor (String, Int) async -> Void)? {
    get { actions.onMoveSteer }
    set { actions.onMoveSteer = newValue; actionsAvailabilityMask = actions.availabilityMask }
  }
  var onSelectModel: @MainActor (String, String?) async -> Bool {
    get { actions.onSelectModel }
    set { actions.onSelectModel = newValue }
  }
  var onTurnFreeModelAdsOn: @MainActor () async -> Bool {
    get { actions.onTurnFreeModelAdsOn }
    set { actions.onTurnFreeModelAdsOn = newValue }
  }
  var onSelectRuntimeMode: @MainActor (String) async -> Bool {
    get { actions.onSelectRuntimeMode }
    set { actions.onSelectRuntimeMode = newValue }
  }
  var onSelectEffort: @MainActor (String) async -> Void {
    get { actions.onSelectEffort }
    set { actions.onSelectEffort = newValue }
  }
  var onSelectCodexFastMode: @MainActor (Bool) async -> Bool {
    get { actions.onSelectCodexFastMode }
    set { actions.onSelectCodexFastMode = newValue }
  }
  var onSelectCopilotTiers: @MainActor (String, String?) async -> Bool {
    get { actions.onSelectCopilotTiers }
    set { actions.onSelectCopilotTiers = newValue }
  }
  var onOpenParentSession: (() -> Void)? {
    get { actions.onOpenParentSession }
    set { actions.onOpenParentSession = newValue; actionsAvailabilityMask = actions.availabilityMask }
  }
  var loadModelUpgradeCandidates: (@MainActor () async -> [String]?)? {
    get { actions.loadModelUpgradeCandidates }
    set { actions.loadModelUpgradeCandidates = newValue; actionsAvailabilityMask = actions.availabilityMask }
  }
  var onLoadOlderTranscript: (@MainActor () async -> WorkChatOlderHistoryLoadResult)? {
    get { actions.onLoadOlderTranscript }
    set { actions.onLoadOlderTranscript = newValue; actionsAvailabilityMask = actions.availabilityMask }
  }
  var onOpenChatInfo: (() -> Void)? {
    get { actions.onOpenChatInfo }
    set { actions.onOpenChatInfo = newValue; actionsAvailabilityMask = actions.availabilityMask }
  }
  var onForkChatInLane: (@MainActor () async -> Void)? {
    get { actions.onForkChatInLane }
    set { actions.onForkChatInLane = newValue; actionsAvailabilityMask = actions.availabilityMask }
  }
  var onOpenPrDetails: (() -> Void)? {
    get { actions.onOpenPrDetails }
    set { actions.onOpenPrDetails = newValue; actionsAvailabilityMask = actions.availabilityMask }
  }
  var onSetPrWatch: ((String?) -> Void)? {
    get { actions.onSetPrWatch }
    set { actions.onSetPrWatch = newValue; actionsAvailabilityMask = actions.availabilityMask }
  }
  var onSetCodexGoal: ((String) -> Void)? {
    get { actions.onSetCodexGoal }
    set { actions.onSetCodexGoal = newValue; actionsAvailabilityMask = actions.availabilityMask }
  }
  var onSetCodexGoalPaused: ((Bool) -> Void)? {
    get { actions.onSetCodexGoalPaused }
    set { actions.onSetCodexGoalPaused = newValue; actionsAvailabilityMask = actions.availabilityMask }
  }
  var onMarkCodexGoalOutcome: ((String) -> Void)? {
    get { actions.onMarkCodexGoalOutcome }
    set { actions.onMarkCodexGoalOutcome = newValue; actionsAvailabilityMask = actions.availabilityMask }
  }
  var onClearCodexGoal: (() -> Void)? {
    get { actions.onClearCodexGoal }
    set { actions.onClearCodexGoal = newValue; actionsAvailabilityMask = actions.availabilityMask }
  }
  var onEditChatGoal: ((String) -> Void)? {
    get { actions.onEditChatGoal }
    set { actions.onEditChatGoal = newValue; actionsAvailabilityMask = actions.availabilityMask }
  }
  var onSetChatGoalPaused: ((Bool) -> Void)? {
    get { actions.onSetChatGoalPaused }
    set { actions.onSetChatGoalPaused = newValue; actionsAvailabilityMask = actions.availabilityMask }
  }
  var onClearChatGoal: (() -> Void)? {
    get { actions.onClearChatGoal }
    set { actions.onClearChatGoal = newValue; actionsAvailabilityMask = actions.availabilityMask }
  }
  var onRecoverCodexTurn: (@MainActor (String, String, String) async throws -> String)? {
    get { actions.onRecoverCodexTurn }
    set { actions.onRecoverCodexTurn = newValue; actionsAvailabilityMask = actions.availabilityMask }
  }
  var onRunUnprocessedMessage: (@MainActor (WorkChatMessage) async throws -> Void)? {
    get { actions.onRunUnprocessedMessage }
    set { actions.onRunUnprocessedMessage = newValue; actionsAvailabilityMask = actions.availabilityMask }
  }
  var onEditUnprocessedMessage: (@MainActor (WorkChatMessage) async throws -> Void)? {
    get { actions.onEditUnprocessedMessage }
    set { actions.onEditUnprocessedMessage = newValue; actionsAvailabilityMask = actions.availabilityMask }
  }
  var onDismissUnprocessedMessage: (@MainActor (WorkChatMessage) async throws -> Void)? {
    get { actions.onDismissUnprocessedMessage }
    set { actions.onDismissUnprocessedMessage = newValue; actionsAvailabilityMask = actions.availabilityMask }
  }
  var onRetryTranscript: (() -> Void)? {
    get { actions.onRetryTranscript }
    set { actions.onRetryTranscript = newValue; actionsAvailabilityMask = actions.availabilityMask }
  }
  var onTakeOverSubagent: (@MainActor () async -> Void)? {
    get { actions.onTakeOverSubagent }
    set { actions.onTakeOverSubagent = newValue; actionsAvailabilityMask = actions.availabilityMask }
  }
  var onKeepReportingSubagent: (@MainActor () async -> Void)? {
    get { actions.onKeepReportingSubagent }
    set { actions.onKeepReportingSubagent = newValue; actionsAvailabilityMask = actions.availabilityMask }
  }
  var onUpdateThreadComment: (@MainActor (String, String?, Bool?) async throws -> Void)? {
    get { actions.onUpdateThreadComment }
    set { actions.onUpdateThreadComment = newValue; actionsAvailabilityMask = actions.availabilityMask }
  }
  var onDeleteThreadComment: (@MainActor (String) async throws -> Void)? {
    get { actions.onDeleteThreadComment }
    set { actions.onDeleteThreadComment = newValue; actionsAvailabilityMask = actions.availabilityMask }
  }
  var onCreateThreadComment: (@MainActor (WorkThreadCommentDraft) async throws -> Void)? {
    get { actions.onCreateThreadComment }
    set { actions.onCreateThreadComment = newValue; actionsAvailabilityMask = actions.availabilityMask }
  }
  var crossMachineHandoffActions: WorkCrossMachineHandoffActions? {
    get { actions.crossMachineHandoffActions }
    set { actions.crossMachineHandoffActions = newValue; actionsAvailabilityMask = actions.availabilityMask }
  }
  var crossMachineBatchMoveApprovalActions: WorkCrossMachineBatchMoveApprovalActions? {
    get { actions.crossMachineBatchMoveApprovalActions }
    set { actions.crossMachineBatchMoveApprovalActions = newValue; actionsAvailabilityMask = actions.availabilityMask }
  }
  var onAttachIssue: (() -> Void)? {
    get { actions.onAttachIssue }
    set { actions.onAttachIssue = newValue; actionsAvailabilityMask = actions.availabilityMask }
  }
  var onAttachGitHubIssue: (() -> Void)? {
    get { actions.onAttachGitHubIssue }
    set { actions.onAttachGitHubIssue = newValue; actionsAvailabilityMask = actions.availabilityMask }
  }
  var onOpenSideChat: (() -> Void)? {
    get { actions.onOpenSideChat }
    set { actions.onOpenSideChat = newValue; actionsAvailabilityMask = actions.availabilityMask }
  }
  var onReactToAssistantMessage: (@MainActor (_ targetKey: String, _ emoji: String?, _ part: WorkChatReactionPart?) async throws -> Void)? {
    get { actions.onReactToAssistantMessage }
    set { actions.onReactToAssistantMessage = newValue; actionsAvailabilityMask = actions.availabilityMask }
  }
  var onWakeCloudComputer: (() -> Void)? {
    get { actions.onWakeCloudComputer }
    set { actions.onWakeCloudComputer = newValue; actionsAvailabilityMask = actions.availabilityMask }
  }
  var onMakeLead: (@MainActor () async -> Void)? {
    get { actions.onMakeLead }
    set { actions.onMakeLead = newValue; actionsAvailabilityMask = actions.availabilityMask }
  }

  static func == (lhs: WorkChatSessionView, rhs: WorkChatSessionView) -> Bool {
    guard lhs.session == rhs.session,
          lhs.chatSummaryContext == rhs.chatSummaryContext,
          lhs.thread === rhs.thread,
          lhs.actions === rhs.actions,
          lhs.actionsAvailabilityMask == rhs.actionsAvailabilityMask,
          lhs.cardExpansionRenderSignature == rhs.cardExpansionRenderSignature,
          lhs.artifactContentRenderSignature == rhs.artifactContentRenderSignature,
          lhs.artifactDrawerPresentedSnapshot == rhs.artifactDrawerPresentedSnapshot,
          lhs.sendingSnapshot == rhs.sendingSnapshot,
          lhs.errorMessageSnapshot == rhs.errorMessageSnapshot,
          lhs.artifactRefreshInFlight == rhs.artifactRefreshInFlight,
          lhs.artifactRefreshError == rhs.artifactRefreshError,
          lhs.isLive == rhs.isLive,
          lhs.answersWakeCloudComputer == rhs.answersWakeCloudComputer,
          lhs.hostUnreachable == rhs.hostUnreachable,
          lhs.suppressDomainHydrationNotices == rhs.suppressDomainHydrationNotices,
          lhs.errorNoticeTitle == rhs.errorNoticeTitle,
          lhs.canComposeMessages == rhs.canComposeMessages,
          lhs.canSendMessages == rhs.canSendMessages,
          lhs.sendWillQueue == rhs.sendWillQueue,
          lhs.sendWillQueueIsReconnect == rhs.sendWillQueueIsReconnect,
          lhs.activeSendModesAvailable == rhs.activeSendModesAvailable,
          lhs.queueAwareStopAvailable == rhs.queueAwareStopAvailable,
          lhs.transportHealth == rhs.transportHealth,
          lhs.composerDraftRestore == rhs.composerDraftRestore,
          lhs.composerSync == rhs.composerSync,
          lhs.inputLockMessage == rhs.inputLockMessage,
          lhs.sendBlockedReason == rhs.sendBlockedReason,
          lhs.cloudBillingFailure == rhs.cloudBillingFailure,
          lhs.cloudPlans == rhs.cloudPlans,
          lhs.resolvedSessionStatus == rhs.resolvedSessionStatus,
          lhs.modelPickerCloudCatalog == rhs.modelPickerCloudCatalog,
          lhs.modelPickerTargetKey == rhs.modelPickerTargetKey,
          lhs.modelPickerCatalogProject == rhs.modelPickerCatalogProject,
          lhs.lanesRenderSignature == rhs.lanesRenderSignature,
          lhs.lanes.count == rhs.lanes.count,
          lhs.subagentSnapshotsRenderSignature == rhs.subagentSnapshotsRenderSignature,
          lhs.subagentSnapshots.count == rhs.subagentSnapshots.count,
          lhs.scheduledWorkSnapshotsRenderSignature == rhs.scheduledWorkSnapshotsRenderSignature,
          lhs.scheduledWorkSnapshots.count == rhs.scheduledWorkSnapshots.count,
          lhs.chatInfoPill == rhs.chatInfoPill,
          lhs.prBadge == rhs.prBadge,
          lhs.prWatch == rhs.prWatch,
          lhs.compactComposer == rhs.compactComposer,
          lhs.liveRedirectOnlySends == rhs.liveRedirectOnlySends,
          lhs.hostHasProviderProfiles == rhs.hostHasProviderProfiles,
          lhs.isPersonalChat == rhs.isPersonalChat,
          lhs.attachmentsAvailable == rhs.attachmentsAvailable,
          lhs.personalModelCatalogAvailable == rhs.personalModelCatalogAvailable,
          lhs.personalSessionUpdatesAvailable == rhs.personalSessionUpdatesAvailable,
          lhs.personalMachineKey == rhs.personalMachineKey,
          lhs.transcriptLoadState == rhs.transcriptLoadState,
          lhs.providerSignInAllowed == rhs.providerSignInAllowed,
          lhs.providerSignInHost === rhs.providerSignInHost,
          lhs.providerSignInMachineName == rhs.providerSignInMachineName,
          lhs.providerSignInInstanceId == rhs.providerSignInInstanceId,
          lhs.providerSignInIsAdeCloud == rhs.providerSignInIsAdeCloud,
          lhs.cloudChatUsesKey == rhs.cloudChatUsesKey,
          lhs.providerSignInCloudInstanceId == rhs.providerSignInCloudInstanceId,
          lhs.adeCloudSignInReadHosts.elementsEqual(rhs.adeCloudSignInReadHosts) { $0 === $1 },
          lhs.duoPane === rhs.duoPane,
          lhs.duoPaneOpen == rhs.duoPaneOpen,
          lhs.toolsRelay === rhs.toolsRelay,
          lhs.livePillStore === rhs.livePillStore,
          lhs.workToolsEnabled == rhs.workToolsEnabled,
          lhs.ctoLive === rhs.ctoLive,
          lhs.leadConfig == rhs.leadConfig,
          lhs.leadStatusNote == rhs.leadStatusNote,
          lhs.leadWaitsLine == rhs.leadWaitsLine,
          lhs.leadFailureLine == rhs.leadFailureLine,
          lhs.leadFailureShortTag == rhs.leadFailureShortTag,
          lhs.leadComputerAway == rhs.leadComputerAway,
          lhs.leadPromotion == rhs.leadPromotion,
          lhs.canPageOlderHistoryWhileOffline == rhs.canPageOlderHistoryWhileOffline,
          lhs.modelPickerUsesPersonalScope == rhs.modelPickerUsesPersonalScope,
          lhs.sponsoredInstanceId == rhs.sponsoredInstanceId,
          lhs.sponsoredFreeModels == rhs.sponsoredFreeModels,
          lhs.adsOffModelId == rhs.adsOffModelId,
          lhs.sponsoredHoldsPhone == rhs.sponsoredHoldsPhone,
          lhs.sponsoredChatTitle == rhs.sponsoredChatTitle,
          lhs.cloudLaneState == rhs.cloudLaneState,
          lhs.scoutTextedAt == rhs.scoutTextedAt,
          lhs.cloudComputerWords == rhs.cloudComputerWords,
          lhs.isStartingReplacementCloudComputer == rhs.isStartingReplacementCloudComputer,
          lhs.cloudServerOffline == rhs.cloudServerOffline,
          lhs.headerConnectionState == rhs.headerConnectionState,
          lhs.showsHeaderReconnectPill == rhs.showsHeaderReconnectPill,
          (lhs.cloudHeld == nil) == (rhs.cloudHeld == nil),
          lhs.cloudHeld?.messages == rhs.cloudHeld?.messages,
          (lhs.cloudHeld?.onPutBack == nil) == (rhs.cloudHeld?.onPutBack == nil),
          lhs.cardExpansionSnapshot == rhs.cardExpansionSnapshot,
          lhs.artifacts == rhs.artifacts,
          lhs.citedProofArtifacts == rhs.citedProofArtifacts,
          lhs.missingProofErrors == rhs.missingProofErrors,
          lhs.proofRetryGeneration == rhs.proofRetryGeneration,
          lhs.proofOwnerKey == rhs.proofOwnerKey,
          lhs.threadComments == rhs.threadComments,
          lhs.threadCommentSaveStates == rhs.threadCommentSaveStates
    else { return false }
    #if DEBUG
    if (lhs.previewLaneTools == nil) != (rhs.previewLaneTools == nil) {
      return false
    }
    #endif
    return true
  }

  var sessionStatus: String {
    resolvedSessionStatus ?? session.normalizedStatus
  }

  private var transcriptModelId: String {
    chatSummaryContext.currentModelId
  }

  private var transcriptModelLabel: String {
    chatSummaryContext.modelLabel
  }

  /// The newest frame the engine applied. Nil only before the first fold of a
  /// chat with nothing on disk.
  /// Tracked everywhere except inside the transcript's row apply: cells are
  /// configured (and row content built) synchronously inside
  /// `updateUIViewController`, where SwiftUI records every observable read as
  /// a dependency of the representable itself. Tracking `frame` there made
  /// each new frame update the representable twice — once through `body`,
  /// once through that stray dependency — for a second `apply` with nothing
  /// to do. `body` already depends on `frame`, and new rows carry new
  /// revisions, so the rows lose nothing.
  var frame: ChatThreadFrame? {
    WorkChatTranscriptCollectionView.isApplyingRows ? thread.untrackedFrame : thread.frame
  }

  var timelineSnapshot: WorkChatTimelineSnapshot { frame?.snapshot ?? .empty }

  var timelinePresentation: WorkTimelinePresentation { frame?.presentation ?? .empty }

  var turnToolActivity: WorkTurnToolActivityIndex { frame?.turnToolActivity ?? .empty }

  /// Read-only: the engine's folded transcript, for the few surfaces that
  /// still scan it (queue recovery, context usage, the activity clock).
  var transcript: [WorkChatEnvelope] { frame?.transcript ?? [] }

  /// Single source of truth for "the assistant is generating right now",
  /// computed by the engine from the transcript, the host's turn hint, and the
  /// session row (all fed in as overlays). Drives the activity indicator, the
  /// composer stop button, and the streaming-markdown fast path.
  var isStreamingTurn: Bool { frame?.isStreamingTurn ?? false }

  private func handleSessionIdChange() {
    pickGeneration &+= 1
    modelUpdateInFlight = false
    retryPick = nil
    retryGrokBillingPick = nil
    pickFailure = nil
    pickedCopilotTiers = nil
    modelPickerRequest = nil
    handoffSendGate.answer(.cancel)
    providerLoginAnswer = nil
  }

  /// The sign-in card to show, keyed so a dismissed one stays hidden until a
  /// new reason brings it back: the failed turn whose signed-out agent it is
  /// for, else the machine's word that the agent has no login yet.
  /// The CTO greeting's starters need a prompt box on screen to land in.
  var ctoStartersEnabled: Bool { canComposeMessages && shownProviderSignIn == nil }

  /// Archived legacy Cursor chats stay read-only across the composer,
  /// error cards, sign-in cards, and model picker.
  var isRetiredCursorChat: Bool {
    workIsRetiredCursorChat(provider: chatSummaryContext.provider, toolType: session.providerFallback)
  }

  // CLI login status cannot resolve an API-key failure or unlock a native
  // Cloud subscription in Chat. Keep device and approval actions independent.
  private var canOfferProviderLogin: Bool {
    guard !isRetiredCursorChat, providerSignInAllowed, !isPersonalChat, cloudBillingFailure == nil else { return false }
    guard providerSignInIsAdeCloud else { return true }
    switch chatSummaryContext.provider {
    case "claude", "codex": return CloudPlan.isOn(chatSummaryContext.provider) && !cloudChatUsesKey
    case "antigravity": return !cloudChatUsesKey
    default: return true
    }
  }

  var shownProviderSignIn: (key: String, reason: WorkProviderSignInReason)? {
    // A sign-in is no way back for a paid OpenCode chat: that needs a key.
    guard canOfferProviderLogin, !isStreamingTurn, chatSummaryContext.openCodeRecovery == nil else { return nil }
    let shown: (key: String, reason: WorkProviderSignInReason)
    if let id = workLatestSignInFailure(transcript, provider: chatSummaryContext.provider) {
      shown = (id, .failedTurn)
    } else if !(providerSignInIsAdeCloud && CloudPlan.isOn(chatSummaryContext.provider)),
              let key = providerSignInCardKey, providerIsSignedOutBeforeSend(key) {
      shown = ("\(key):no-login", .noLogin)
    } else {
      return nil
    }
    return shown.key == dismissedSignInFailureId ? nil : shown
  }

  /// The refused turn, while no newer turn followed it.
  private var openCodeRefusalId: String? {
    // A chat that waits for a key is not on the key that failed.
    guard let recovery = chatSummaryContext.openCodeRecovery, recovery.state != "reconnect" else { return nil }
    return workOpenCodeKeyRefusal(transcript, reconnectedAt: recovery.reconnectedAt)
  }

  /// Another reason that stops this chat comes first: a key would not help it.
  var openCodeKeyNeed: WorkOpenCodeKeyNeed? {
    guard let recovery = chatSummaryContext.openCodeRecovery, !isStreamingTurn, composerBlockedNotice == nil else { return nil }
    let refusal = openCodeRefusalId
    return WorkOpenCodeKeyNeed(recovery, refused: refusal != nil && refusal != settledOpenCodeRefusalId)
  }

  @ViewBuilder
  private var openCodeKeyCard: some View {
    if let need = openCodeKeyNeed, let recovery = chatSummaryContext.openCodeRecovery {
      WorkOpenCodeKeyCard(
        need: need,
        recovery: recovery,
        refused: openCodeRefusalId != nil,
        machineName: providerSignInIsAdeCloud ? Brand.cloudName : providerSignInMachineName,
        // A side chat answers with its main chat's session, so it can't take a key of its own.
        actions: chatSummaryContext.isSideChat ? nil : actions.openCodeKey,
        unavailable: chatSummaryContext.isSideChat
          ? "Choose a key in the main chat. Then open a new side chat."
          : "Choose another model to continue this chat.",
        onDismiss: need.blocksSend ? nil : { settledOpenCodeRefusalId = openCodeRefusalId },
        onReconnected: { settledOpenCodeRefusalId = openCodeRefusalId }
      )
    }
  }

  private func providerIsSignedOutBeforeSend(_ cardKey: String) -> Bool {
    if let answer = providerLoginAnswer, answer.cardKey == cardKey { return answer.signedOut }
    guard !answersWakeCloudComputer, let host = providerSignInHost else { return false }
    return WorkSignedOutAgents.remembers(chatSummaryContext.provider, on: host)
  }

  /// Stable identity of the before-send sign-in card for this machine and
  /// provider. Does NOT include `providerAccountsConnected`, so a transient
  /// disconnect (such as switching to Safari mid-sign-in) never changes the
  /// card's `.id` or unmounts it and cancels the running flow.
  var providerSignInCardKey: String? {
    guard canOfferProviderLogin, let host = providerSignInHost,
          workProviderSignInKind(chatSummaryContext.provider) != .settings else { return nil }
    return "\(ObjectIdentifier(host)):\(chatSummaryContext.provider)"
  }

  /// Task key that re-probes `ai.getStatus` whenever the machine connects or
  /// reconnects.
  var providerSignInStatusKey: String? {
    guard let cardKey = providerSignInCardKey, let host = providerSignInHost else { return nil }
    return "\(cardKey):\(host.providerAccountsConnected)"
  }

  /// Reads the agent's login on the chat's machine, once per chat and machine.
  /// Best effort: an older or unreachable machine shows no card before a send,
  /// and the card still comes after a send that fails.
  func refreshProviderSignedOutBeforeSend() async {
    // Switching to a resting DAEX Cloud chat (or any chat without a live host)
    // skips live AI status probes AND clears any previous machine's auth state
    // so a stale "no-login" never blocks Send on a sleeping cloud chat.
    guard !answersWakeCloudComputer,
          let cardKey = providerSignInCardKey,
          let host = providerSignInHost else {
      providerLoginAnswer = nil
      return
    }
    guard host.providerAccountsConnected else {
      // Clear stale state from a different machine/provider, but preserve a
      // live card for this machine+provider while the phone temporarily
      // disconnects (e.g. backgrounding into Safari to approve OAuth).
      if providerLoginAnswer?.cardKey != cardKey {
        providerLoginAnswer = nil
      }
      return
    }
    let provider = chatSummaryContext.provider
    let generation = WorkFreeModelsStatusStore.shared.generation(for: host)
    let status: Any?
    if let bundled = syncServiceReference.service?.cachedBundledAiStatus(for: host, sessionId: session.id) {
      status = bundled
    } else {
      status = try? await host.runProviderAccountsCommand("ai.getStatus", args: [:])
    }
    guard !Task.isCancelled else { return }
    // A failed/transient probe keeps the last definite answer so a reconnect
    // blip never drops an active sign-in card.
    guard let status else { return }
    // The same answer carries the machine's free models; keep it for the card.
    WorkFreeModelsStatusStore.shared.record(aiStatus: status, for: host, readAtGeneration: generation)
    let signedOut = workProviderSignedOutBeforeSend(status, provider: provider)
    providerLoginAnswer = WorkProviderLoginAnswer(cardKey: cardKey, signedOut: signedOut)
    WorkSignedOutAgents.record(provider, signedOut: signedOut, on: host)
  }

  /// A brand-new person's sign-in card also offers the chat machine's free
  /// default. Read for the card on screen, on the chat's own machine.
  /// The card, its machine and that machine's connection: a reconnect reads
  /// the offer again.
  var signInFreeModelOfferKey: String? {
    guard let signIn = shownProviderSignIn else { return nil }
    let machine = providerSignInHost.map { WorkFreeModelsStatusStore.key(for: $0) } ?? ""
    return "\(signIn.key)|\(machine)|\(providerSignInHost?.providerAccountsConnected == true)"
  }

  func refreshSignInFreeModelOffer() async {
    guard shownProviderSignIn != nil, let host = providerSignInHost, host.providerAccountsConnected,
          let status = await WorkFreeModelsStatusStore.shared.status(for: host), status.isNewPerson else {
      signInFreeModelId = nil
      return
    }
    let id = await workFreeDefaultModelId(on: host, status: status)
    guard !Task.isCancelled else { return }
    signInFreeModelId = id
  }

  /// "Use a free model": the chat moves to the free model, the card goes,
  /// and a turn that stopped on the sign-in sends again on it.
  func useFreeModelFromSignIn(_ modelId: String, signIn: (key: String, reason: WorkProviderSignInReason)) {
    guard !signInFreeModelSwitching else { return }
    signInFreeModelSwitching = true
    Task { @MainActor in
      defer { signInFreeModelSwitching = false }
      // A switch that failed shows its error and keeps the card: a resend
      // would run on the signed-out model again.
      guard await onSelectModel(modelId, nil) else { return }
      dismissedSignInFailureId = signIn.key
      if signIn.reason == .failedTurn { resendAfterSignIn() }
    }
  }

  /// Finds the starting user prompt for `turnId` (excluding queued/cancelled
  /// follow-ups). When `allowFallback` is true (used by post-sign-in resend),
  /// falls back to the latest non-queued user message in the transcript.
  private func retryableUserMessage(
    turnId: String?,
    allowFallback: Bool
  ) -> (String, [AgentChatFileRef])? {
    let targetTurnId = normalizedWorkTurnId(turnId)
    var matchedTurnPrompt: (String, [AgentChatFileRef])?
    var latestFallback: (String, [AgentChatFileRef])?
    for envelope in transcript {
      guard case .userMessage(let text, let attachments, let msgTurnId, let steerId, let deliveryState, _) = envelope.event else {
        continue
      }
      if let steerId, !steerId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        continue
      }
      let normalizedState = deliveryState?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
      if normalizedState == "queued" || normalizedState == "cancelled" || normalizedState == "canceled" {
        continue
      }
      guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || attachments?.isEmpty == false else {
        continue
      }
      let candidate = (text, attachments ?? [])
      latestFallback = candidate
      if let targetTurnId, matchedTurnPrompt == nil, normalizedWorkTurnId(msgTurnId) == targetTurnId {
        matchedTurnPrompt = candidate
      }
    }
    if let matchedTurnPrompt {
      return matchedTurnPrompt
    }
    return allowFallback ? latestFallback : nil
  }

  /// True when the transcript has a confirmed starting user prompt for `turnId`
  /// that this error card's `Retry` pill can safely resend.
  func hasRetryableUserPrompt(forTurnId turnId: String?) -> Bool {
    retryableUserMessage(turnId: turnId, allowFallback: false) != nil
  }

  /// Resends the user prompt that started `turnId` (or the latest non-queued
  /// prompt when `allowFallback` is true), running through the cross-machine
  /// handoff confirmation when needed and preserving host-held files.
  func retryFailedTurn(
    turnId: String?,
    allowFallback: Bool = false,
    onFinished: ((Bool) -> Void)? = nil
  ) {
    guard let (text, refs) = retryableUserMessage(turnId: turnId, allowFallback: allowFallback) else {
      onFinished?(false)
      return
    }
    let attachments = refs.map { ref in
      WorkChatInputAttachment(
        filename: workChatAttachmentDisplayName(ref),
        mimeType: ref.type == "image" ? "image/jpeg" : "application/octet-stream",
        kind: workChatAttachmentRefKind(ref),
        hostRef: ref,
        state: .ready
      )
    }
    let gate = crossMachineSendGate
    Task { @MainActor in
      if let gate, !(await gate(text)) {
        onFinished?(false)
        return
      }
      let delivered = await onSend(text, attachments, .queue)
      composerDraftRef.actions.noteStopped(delivered ? nil : {
        retryFailedTurn(turnId: turnId, allowFallback: allowFallback, onFinished: onFinished)
      })
      onFinished?(delivered)
    }
  }

  /// Turn ads on, then `resend` once the message may go.
  func turnFreeModelAdsOn(then resend: (() -> Void)?) {
    let turnOn = onTurnFreeModelAdsOn
    Task { @MainActor in
      if await turnOn() { resend?() }
    }
  }

  /// OpenCode Zen's free model for this chat; the person sends.
  func useOpenCodeZen() {
    guard !modelUpdateInFlight else { return }
    modelUpdateInFlight = true
    Task { @MainActor in
      defer { modelUpdateInFlight = false }
      _ = await onSelectModel(workFreeModelFallbackDefaultId, "opencode")
    }
  }

  /// The turn that stopped on the sign-in sends again by itself, with the
  /// files it carried (the machine still holds them).
  /// `onFinished` gets whether the host took the message; a failed send keeps
  /// the card that offered it, so the person can try again.
  func resendAfterSignIn(onFinished: ((Bool) -> Void)? = nil) {
    retryFailedTurn(turnId: nil, allowFallback: true, onFinished: onFinished)
  }

  var shouldShowInterruptControl: Bool {
    isStreamingTurn && timelineSnapshot.transcriptHasInterruptibleActivity
  }

  /// Canonical pending inputs, reconciled by the engine against the host's own
  /// pending-input id (summary first, session row fallback). Without that join
  /// a blocking gate whose asker outlived its turn vanishes from the strip while
  /// the host still counts it. Desktop parity: `resolvedPendingInputsBySession`.
  var canonicalPendingInputs: [WorkPendingInputItem] {
    frame?.canonicalPendingInputs ?? []
  }

  /// Canonical open pending inputs minus the ones the user just answered
  /// (`ChatThreadOverlays.answeredOccurrenceByItemId`), so the strip
  /// advances to the next request without waiting for the host round-trip.
  var pendingInputs: [WorkPendingInputItem] {
    frame?.pendingInputs ?? []
  }

  /// A receipt or sweep and a new request with the same ID can arrive in one frame.
  var canonicalPendingInputSignature: [String] {
    canonicalPendingInputs.compactMap { timelineSnapshot.pendingInputQueue.occurrenceByItemId[$0.itemId] }
  }

  func pendingInputIdentity(_ item: WorkPendingInputItem) -> String {
    let occurrence = timelineSnapshot.pendingInputQueue.occurrenceByItemId[item.itemId] ?? item.itemId
    return "\(item.id)#\(occurrence)"
  }

  var pendingSteers: [WorkPendingSteerModel] {
    frame?.pendingSteers ?? []
  }

  /// The same per-provider table the composer's send-mode picker uses, read
  /// once here for the staged-message strip's detail sheet so the two surfaces
  /// can never disagree about what this provider can do with a staged message.
  var stagedSteerCapability: WorkActiveSendCapability {
    workChatActiveSendCapability(
      provider: chatSummaryContext.provider,
      liveRedirectOnly: liveRedirectOnlySends,
      runsInCloud: false,
      hostSupportsOpenCodeSteer: syncServiceReference.service?.supportsOpenCodeInboxSteer ?? false,
      hostHasProviderProfiles: hostHasProviderProfiles
    )
  }

  var pendingSections: WorkPendingSections {
    WorkPendingSections(pendingInputs, identity: pendingInputIdentity)
  }

  var chatSurfaceHeight: CGFloat {
    workChatUsableHeight(
      containerHeight: chatContainerHeight, viewportHeight: scrollViewportHeight,
      topInset: transcriptTopInset, safeInsets: transcriptSafeInsets
    )
  }

  private var composerPillRowEmpty: Bool {
    composerFeedback == nil && !isChatReconnectingOrOffline && !jumpToLatestVisible
      && !showsComposerBadgeChips && !badgeRowHasContent
  }

  private var pendingCardBudget: WorkPendingCardBudget {
    let blocked = composerBlockedNotice != nil
    let hidden = hasPendingInputGate
    return workPendingCardBudget(
      pendingInputs, identity: pendingInputIdentity, strip: pendingStrip,
      height: chatSurfaceHeight, composerHeight: hidden ? 0 : composerBaseHeight,
      bottomGap: compactRailAligned ? DuoEdgeBar.bottomInset : workChatComposerBottomGap,
      noticeHeight: blocked ? blockedNoticeHeight : nil,
      emptyPillRow: blocked && composerPillRowEmpty,
      hasPillRow: !(hidden && composerPillRowEmpty)
    )
  }

  // The notice and the expanded card must use the same preferred size,
  // including when an Apple plan takes the place of a standard question.
  var pendingInputMaxHeight: CGFloat { pendingCardBudget.cardMaxHeight }

  var bulkAcceptScope: WorkBulkAccept.Scope? {
    guard pendingInputAnswerable, thread.key.sessionId == session.id else { return nil }
    return .init(sessionId: session.id, thread: ObjectIdentifier(thread))
  }

  var bulkAcceptPlan: WorkBulkAcceptPlan? {
    guard let frame = thread.frame, !frame.sessionDeleted else { return nil }
    return WorkBulkAcceptPlan(
      sessionId: thread.key.sessionId, canonicalHead: frame.canonicalPendingInputs.first,
      visible: frame.pendingInputs, occurrences: frame.snapshot.pendingInputQueue.occurrenceByItemId,
      answered: thread.overlays.answeredOccurrenceByItemId
    )
  }

  var hasPendingInputGate: Bool {
    workChatComposerBlocksFreeformInput(pendingInputs)
  }

  var composerPlaceholderText: String {
    ctoLive?.composerPlaceholder ?? "Type to vibecode..."
  }

  /// A card that asks for the person, and whether it can be answered now. Both
  /// in one value, so a card that arrived offline is announced when the link
  /// is back.
  struct CardArrival: Equatable {
    let id: String?
    let answerable: Bool
  }

  /// Stable id of the first blocking pending input awaiting a reply, or nil when
  /// none is open. Drives the arrival haptic + elevate-into-view so a blocking
  /// question/plan gate can't be silently missed. A lost link does not clear it:
  /// the same question after a reconnect is not a new one.
  var blockingPendingInputId: String? {
    pendingInputs.first(where: { $0.blocksComposer }).map(pendingInputIdentity)
  }

  var liveClaudeQuotaCardId: String? {
    // Suppressed card, suppressed haptic: the pill is not an arrival to buzz for.
    guard chatSummaryContext.usageLimitResume == nil else { return nil }
    for entry in timelineSnapshot.timeline {
      if case .adeCard(let card) = entry.payload,
         card.variant == "claude_session_quota",
         !card.isTerminal {
        return card.id
      }
    }
    return nil
  }

  @MainActor
  func handleLiveQuotaCardChange(_ card: CardArrival) {
    guard let id = card.id, card.answerable, id != lastLiveQuotaCardId else { return }
    lastLiveQuotaCardId = id
    quotaCardHapticToken &+= 1
  }

  /// React to a newly-arrived blocking pending input: fire one light haptic.
  /// All pending inputs now render in the consolidated strip pinned above the
  /// composer, so none require a transcript scroll. An offline read-only card
  /// isn't actionable, so it does not buzz and is not recorded: it does once it
  /// can be answered. The last id stays when the card goes away for a moment,
  /// so one question never buzzes twice.
  @MainActor
  func handleBlockingPendingInputChange(_ card: CardArrival) {
    guard let id = card.id, card.answerable, id != lastBlockingPendingInputId else { return }
    lastBlockingPendingInputId = id
    blockingPendingHapticToken &+= 1
  }

  @MainActor
  private func runComposerSettingMutation(
    onFailure: @MainActor @escaping () -> Void = {},
    operation: @MainActor @escaping () async -> Bool
  ) {
    let generation = composerSettingMutationGeneration + 1
    composerSettingMutationGeneration = generation
    composerSettingMutationInFlight = true

    Task { @MainActor in
      let succeeded = await operation()
      guard generation == composerSettingMutationGeneration else { return }
      composerSettingMutationInFlight = false
      if !succeeded {
        onFailure()
      }
    }
  }

  var toolCards: [WorkToolCardModel] {
    timelineSnapshot.toolCards
  }

  var eventCards: [WorkEventCardModel] {
    timelineSnapshot.eventCards
  }

  var commandCards: [WorkCommandCardModel] {
    timelineSnapshot.commandCards
  }

  var fileChangeCards: [WorkFileChangeCardModel] {
    timelineSnapshot.fileChangeCards
  }

  var timeline: [WorkTimelineEntry] {
    timelineSnapshot.timeline
  }

  var visibleTimeline: [WorkTimelineEntry] {
    timelinePresentation.visibleEntries
  }

  private var ctoVisibleSnapshot: (entries: [WorkTimelineRenderEntry], spawns: CtoTurnTrackedSpawns) {
    ctoVisibleEntriesCache.snapshot(
      key: frame.map { "\(session.id)#\($0.revision)" },
      visibleEntries: visibleTimeline,
      renderEntries: timelinePresentation.renderEntries,
      activity: turnToolActivity
    )
  }

  var ctoTurnTrackedSpawns: CtoTurnTrackedSpawns {
    guard ctoLive != nil else { return .empty }
    return ctoVisibleSnapshot.spawns
  }

  var visibleTimelineRenderEntries: [WorkTimelineRenderEntry] {
    let entries = timelinePresentation.renderEntries
    guard ctoLive != nil else { return entries }
    // The CTO thread shows its replies, not its work: drop the rows here, not
    // in the row view, so they leave no empty row (and its spacing) behind.
    return ctoVisibleSnapshot.entries
  }

  var latestScrollTargetId: String {
    // The bottom sentinel is the same view used for scroll metrics. Pinning to a
    // markdown block or streaming row can leave the sentinel below the viewport,
    // which looks like a blank tail and keeps the Latest pill stale.
    "chat-end"
  }

  var hiddenTimelineCount: Int {
    timelinePresentation.hiddenCount
  }

  /// Number of transcript rows actually drawn in the list: `visibleTimelineRenderEntries.count`
  /// for CTO chats (which filter out internal tool/bookkeeping rows) and
  /// `timelinePresentation.timelineCount` for ordinary Work chats.
  var visibleTranscriptRowCount: Int {
    ctoLive != nil ? visibleTimelineRenderEntries.count : timelinePresentation.timelineCount
  }

  /// Set once per chat while its first page came reduced on a weak link and
  /// older history waits on the host; drives the background prefetch.
  var weakLinkPrefetchKey: String? {
    guard syncServiceReference.service?.chatFirstPageIsReducedForWeakLink == true,
          frame?.hasOlderHistory == true,
          visibleTranscriptRowCount > 0
    else { return nil }
    return session.id
  }

  /// Whether this chat can currently page older history: live machine link,
  /// resting cloud chat (whose older pages come from the account server),
  /// buffered entries already in memory above the paging window, or older
  /// rows still on local disk.
  var canPageOlderHistoryNow: Bool {
    isLive || canPageOlderHistoryWhileOffline || frame?.diskHoldsOlderRows == true || hiddenTimelineCount > 0
  }

  var canRevealOrRequestOlderHistory: Bool {
    hiddenTimelineCount > 0 || canRequestOlderTranscriptHistory
  }

  /// Set while the loaded tail has zero visible timeline rows even though
  /// older history is still available (`ADE-IOS-42`); drives automatic
  /// backfill instead of flashing the empty greeting.
  var emptyThreadBackfillKey: String? {
    workChatEmptyThreadBackfillKey(
      sessionId: session.id,
      timelineCount: visibleTranscriptRowCount,
      transcriptLoadState: transcriptLoadState,
      canRequestOlderHistory: canRevealOrRequestOlderHistory,
      hasOlderHistoryError: olderHistoryLoadError != nil,
      isLive: canPageOlderHistoryNow,
      emptyPageChainLimitReached: olderHistoryEmptyPageChainLimitReached,
      awaitingHostSnapshot: olderHistoryAwaitingHostSnapshot
    )
  }

  /// Where the picker reads the accounts and keys this chat can move to. Nil
  /// for a side chat, which stays on its main chat's, and for a computer that
  /// can't answer: a pick then changes the model only.
  private var openChatPayersSync: SyncService? {
    guard !chatSummaryContext.isSideChat, modelPickerCloudCatalog == nil, !isPersonalChat || !modelPickerUsesPersonalScope,
          providerSignInHost?.providerAccountsConnected == true,
          pickerHostKey == pickerMachineKey else { return nil }
    return syncServiceReference.service
  }

  private var pickerHostKey: String? {
    (providerSignInHost as? MachineConnection)?.machineKey ?? syncServiceReference.service?.workspaceMachineKey
  }

  private var pickerMachineKey: String? { modelPickerTargetKey ?? pickerHostKey }

  private var pickerScope: [String?] {
    [session.id, pickerMachineKey, AccountService.shared.identity?.userId]
  }

  /// A retry is a new press on the same choice, never a lookup of a new default.
  private func applyPick(_ pick: ModelPick, payers: WorkPayerModel) {
    guard !modelUpdateInFlight else {
      // Two taps can arrive before SwiftUI disables the rows. Don't queue
      // a billing change behind the first one or lose the second choice.
      retryPick = pick
      pickFailure = "Still applying the first change."
      return
    }
    retryPick = nil
    retryGrokBillingPick = nil
    let option = pick.model
    guard pick.scope == pickerScope else {
      pickFailure = "Computer or account changed. Choose again."
      return
    }
    let change: WorkPayerChange
    if let payer = option.payer {
      if payers.reading || payers.place == nil {
        retryPick = pick
        pickFailure = "Checking accounts and keys. Try again shortly."
        return
      }
      guard payers.openChat != nil, payers.place?.fleetKey == pickerMachineKey,
            let current = payers.harness(payer.harness, cli: false)?.option(payer.selection),
            current.selection == payer.selection, current.stop == nil,
            let fresh = payers.change(to: current, modelId: option.id),
            fresh == pick.change || (fresh == .model && payers.openChat?.selection == current.selection) else {
        pickFailure = "Account or key changed. Choose again."
        return
      }
      // A successful switch followed by a failed setting only needs that setting.
      change = fresh
    } else {
      guard let fresh = payers.change(to: nil, modelId: option.id),
            workCanRetryBareModelPick(
              pickedChat: pick.chat,
              currentChat: payers.openChat,
              pickedChange: pick.change,
              freshChange: fresh,
              targetModelId: option.id,
              targetProvider: pick.provider
            ) else {
        pickFailure = "Chat changed. Choose the model again."
        return
      }
      change = fresh
    }
    pickFailure = nil
    modelUpdateInFlight = true
    let generation = pickGeneration
    Task { @MainActor in
      guard generation == pickGeneration else { return }
      defer { if generation == pickGeneration { modelUpdateInFlight = false } }
      @MainActor func failed() {
        guard generation == pickGeneration else { return }
        if retryPick == nil { retryPick = pick }
        pickFailure = errorMessage ?? "Couldn’t apply this change."
      }
      let sameModel = pick.provider == chatSummaryContext.provider
        && workModelIdsEquivalent(option.id, chatSummaryContext.currentModelId)
      if change != .model {
        guard await actions.onSelectPayer(option.id, pick.provider, change) else {
          failed()
          return
        }
        guard generation == pickGeneration else { return }
        modelUpgradeHandPicked = nil
      } else if !sameModel {
        noteModelHandPicked(option.id)
        guard await onSelectModel(option.id, pick.provider) else {
          guard generation == pickGeneration else { return }
          modelUpgradeHandPicked = nil
          failed()
          return
        }
      } else if pick.effort == chatSummaryContext.reasoningEffort, pick.fast == chatSummaryContext.effectiveFastMode {
        dismissModelUpgradeOffer()
      }
      guard generation == pickGeneration, !Task.isCancelled, option.payer?.kind != .api else { return }
      if pick.effort != chatSummaryContext.reasoningEffort {
        await onSelectEffort(pick.effort)
        if errorMessage != nil {
          failed()
          return
        }
      }
      guard generation == pickGeneration, !Task.isCancelled else { return }
      if pick.fast != chatSummaryContext.effectiveFastMode, !(await onSelectCodexFastMode(pick.fast)) {
        failed()
        return
      }
      guard generation == pickGeneration, !Task.isCancelled else { return }
      if let tiers = pick.tiers,
         tiers.0 != chatSummaryContext.copilotContextTier || tiers.1 != chatSummaryContext.copilotAutoTier,
         !(await onSelectCopilotTiers(tiers.0, tiers.1)) {
        failed()
      }
    }
  }

  /// Applies an explicit Grok Build billing switch (`account:grok` or
  /// `key:xai:default` + pinned `keyVersion`) on the chat's own live computer.
  /// Never wakes a sleeping computer and never auto-sends.
  private func applyGrokBillingPick(_ pick: GrokBillingPick, payers: WorkPayerModel) {
    guard !modelUpdateInFlight else {
      retryGrokBillingPick = pick
      pickFailure = "Still applying the first change."
      return
    }
    retryPick = nil
    retryGrokBillingPick = nil
    guard pick.scope == pickerScope else {
      pickFailure = "Computer or account changed. Choose again."
      return
    }
    if payers.reading || payers.place == nil {
      retryGrokBillingPick = pick
      pickFailure = "Checking accounts and keys. Try again shortly."
      return
    }
    guard payers.place?.fleetKey == pickerMachineKey else {
      pickFailure = "Computer or account changed. Choose again."
      return
    }
    let liveHost = providerSignInHost?.providerAccountsConnected == true && modelPickerCloudCatalog == nil
    let validation = WorkPayerModel.validateGrokBillingSwitch(
      connection: pick.connection,
      modelId: pick.modelId,
      openChat: payers.openChat,
      state: payers.grokBillingState(),
      isLiveHost: liveHost
    )
    let change: WorkPayerChange?
    switch validation {
    case .unchanged:
      change = nil
    case .rejected(let reason):
      pickFailure = reason
      return
    case .apply(let resolved):
      change = resolved
    }
    let needsEffort = pick.effort.map { $0 != chatSummaryContext.reasoningEffort } ?? false
    if change == nil && !needsEffort {
      pickFailure = nil
      return
    }
    pickFailure = nil
    modelUpdateInFlight = true
    let generation = pickGeneration
    Task { @MainActor in
      guard generation == pickGeneration else { return }
      defer { if generation == pickGeneration { modelUpdateInFlight = false } }
      if let change {
        guard await actions.onSelectPayer(pick.modelId, "grok", change) else {
          guard generation == pickGeneration else { return }
          if retryGrokBillingPick == nil { retryGrokBillingPick = pick }
          pickFailure = errorMessage ?? "Couldn’t apply this billing change."
          return
        }
        guard generation == pickGeneration else { return }
        modelUpgradeHandPicked = nil
      }
      guard generation == pickGeneration, !Task.isCancelled else { return }
      if let effort = pick.effort, effort != chatSummaryContext.reasoningEffort {
        await onSelectEffort(effort)
        if errorMessage != nil {
          guard generation == pickGeneration else { return }
          if retryGrokBillingPick == nil { retryGrokBillingPick = pick }
          pickFailure = errorMessage ?? "Couldn’t apply reasoning effort."
          return
        }
      }
    }
  }

  private var wakeForPayerChange: (() -> Void)? {
    guard !chatSummaryContext.isSideChat, modelPickerCloudCatalog != nil || answersWakeCloudComputer else { return nil }
    if let onWakeCloudComputer { return onWakeCloudComputer }
    guard answersWakeCloudComputer, let sync = syncServiceReference.service else { return nil }
    return { [sessionId = session.id] in
      Task { await sync.wakeSavedCloudChatComputer(sessionId: sessionId, reason: .userButton) }
    }
  }

  /// The chat's own machine for every model picker opened from this chat.
  var modelPickerMachine: WorkFreeModelsMachine {
    isPersonalChat
      ? .automatic
      : (providerSignInHost.map { WorkFreeModelsMachine.host($0) } ?? .unreachable)
  }

  private var showsEmptyThreadBackfillSkeleton: Bool {
    guard transcriptLoadState == .idle else { return false }
    if olderHistoryLoadInFlight { return true }
    guard canPageOlderHistoryNow,
          canRevealOrRequestOlderHistory,
          olderHistoryLoadError == nil,
          !olderHistoryEmptyPageChainLimitReached
    else { return false }
    return true
  }

  var canRequestOlderTranscriptHistory: Bool {
    (frame?.hasOlderHistory ?? false) && onLoadOlderTranscript != nil
  }

  var composerInputGate: WorkComposerInputGate {
    workChatComposerInputGate(
      canComposeMessages: canComposeMessages,
      canSendMessages: canSendMessages,
      sending: sending,
      sendWillQueue: sendWillQueue,
      hasPendingInputGate: hasPendingInputGate
    )
  }

  var canCompose: Bool {
    // Typing stays available so users can draft while disconnected or while
    // a turn is running, except when a blocking pending-input card is open —
    // those replies must go through the structured card the runtime is awaiting.
    composerInputGate.canCompose
  }

  var canSend: Bool {
    // Existing chats accept messages while live, and can still accept them
    // during reconnects when desktop advertised chat.send as queueable. Pending
    // input is gated separately so the host receives a structured answer.
    !modelUpdateInFlight && sendBlockedReason == nil && composerInputGate.canSend && openCodeKeyNeed?.blocksSend != true
  }

  /// True while this chat's link is actively reconnecting or offline (excluding
  /// intentionally sleeping/resting DAEX Cloud computers, which show their own
  /// computer-power state). Used to move reconnect status into the top header
  /// pill, suppress non-urgent bottom promo tabs, and show the whisper-quiet
  /// draft caption only when a draft actually exists.
  var isChatReconnectingOrOffline: Bool {
    if workChatPreviewForcesReconnecting { return true }
    return headerConnectionState != .connected || sendWillQueueIsReconnect
  }

  /// Why nothing can be sent in this chat. It stands in full over the pill row:
  /// it can be long, it stays, and the person acts on it somewhere else.
  var composerBlockedNotice: String? {
    inputLockMessage ?? sendBlockedReason
  }

  /// A short notice for the pill row. A send shows on its own bubble and on
  /// the send button, not here.
  var composerFeedback: String? {
    guard composerBlockedNotice == nil else { return nil }
    // A resting DAEX Cloud computer isn't reconnecting: its own line instead.
    // Reconnecting/offline lives flush in the top navigation pill whenever the
    // header is drawn, never as a floating box over the thread.
    let sendsThroughAccount = syncServiceReference.service?.chatSendsThroughCloudAccount(sessionId: session.id) == true
    if sendsThroughAccount || cloudLaneState != nil, !cloudServerOffline {
      if cloudLaneState != .awake { return cloudRestingComposerFeedback }
      // Up, with no link to this phone yet: a send still goes, through the account.
      if sendsThroughAccount { return nil }
    }
    if isChatReconnectingOrOffline {
      if showsHeaderReconnectPill {
        return nil
      }
      return headerConnectionState == .offline
        ? "Offline · draft stays here."
        : "Reconnecting…"
    }
    if !canSendMessages {
      // Still opening: there is nothing to wait for yet.
      guard canComposeMessages else { return nil }
      return "Waiting for the machine before sending."
    }
    let blockingPendingInputs = pendingInputs.filter(\.blocksComposer)
    if blockingPendingInputs.count <= 1 {
      return nil
    }
    return "Answer or decline the prompts above first."
  }

  /// The Chat info pill: shown only while something is going on (a subagent
  /// or background work running, or proof filed), not for every chat that
  /// ever had a subagent. Never on the CTO thread: its spawn rows and digest
  /// line say what runs, and its proof stays in Chat Info (header button).
  var showsComposerChatInfoBadge: Bool {
    ctoLive == nil && inputLockMessage == nil && chatInfoPill != nil && onOpenChatInfo != nil
  }

  var showsComposerPrBadge: Bool {
    inputLockMessage == nil && prBadge != nil && onOpenPrDetails != nil
  }

  /// Visual stream pills now render via the isolated leaf `WorkNowLiveFloatingPill`
  /// above the composer instead of the noisy multi-chip row, so this stays false.
  var showsComposerLaneToolChips: Bool { false }

  /// The thread-comments chip: only while the chat has at least one comment
  /// and the host can edit and delete them.
  var showsComposerThreadCommentsChip: Bool {
    inputLockMessage == nil
      && !threadComments.isEmpty
      && onUpdateThreadComment != nil
      && onDeleteThreadComment != nil
  }

  /// True when a send would carry comments, so an empty field may still send.
  var hasSendableThreadComments: Bool {
    showsComposerThreadCommentsChip && !workSendableThreadComments(threadComments, states: threadCommentSaveStates).isEmpty
  }

  /// The regular badges. Now Live can also appear independently in the row.
  var showsComposerBadgeChips: Bool {
    showsComposerChatInfoBadge || showsComposerPrBadge || showsComposerLaneToolChips
      || showsComposerThreadCommentsChip || showsComposerCompactFirstPill || showsComposerSideChatChip
      || showsComposerPendingSettingsChip || shownModelUpgradeOffer != nil
  }

  /// A setting change the host holds until the chat's background work ends.
  var showsComposerPendingSettingsChip: Bool {
    _ = pendingSettingsHideTick
    guard inputLockMessage == nil, let pending = chatSummaryContext.pendingSettings else { return false }
    return !WorkHiddenPendingSettings.isHidden(pending, sessionId: session.id)
  }

  /// The Side chat chip: only for a chat that has a side chat.
  var showsComposerSideChatChip: Bool {
    inputLockMessage == nil && onOpenSideChat != nil
  }

  /// Compact first, once the prompt cache has expired (desktop's chip).
  var showsComposerCompactFirstPill: Bool {
    _ = compactFirstExpiryTick
    guard inputLockMessage == nil, onSendWithCompaction != nil,
          let offer = composerCompactFirstOffer else { return false }
    return offer.isEligible(at: Date())
  }

  private var compactFirstOfferExpiryKey: WorkCompactFirstOffer? {
    guard inputLockMessage == nil, onSendWithCompaction != nil else { return nil }
    return composerCompactFirstOffer
  }

  /// The floating pills (desktop's floating previews), one row directly above
  /// the composer, on every device: a pill per running lane tool, Chat info
  /// while something is going on, the chat's PR, and its thread comments.
  /// A pill opens exactly what the matching ⋯ item opens; on a wide display
  /// that is the tools pane beside the thread, and the pill of what the pane
  /// shows renders selected. The row scrolls sideways when it overflows and
  /// never narrows the prompt box.
  @ViewBuilder
  func composerBadgeChipRow(sharesRow: Bool = false) -> some View {
    DuoPaneReader(pane: duoPane, read: { $0.isOpen ? $0.tab : nil }, fallback: nil) { selected in
      let chips = HStack(spacing: 8) {
        // First: the single calm Now Live pill (inline on the one pill row, never stacked!).
        if workToolsEnabled && inputLockMessage == nil && !isPersonalChat && !chatSummaryContext.isSideChat {
          WorkNowLiveFloatingPill(store: activeLivePillStore) { item in
            toolsRelay?.openStream(item)
          }
        }
        // Chips that change what the next send carries.
        if showsComposerCompactFirstPill, let offer = composerCompactFirstOffer {
          WorkCompactFirstPill(offer: offer, choice: $compactFirstChoice, inRow: true)
        }
        if showsComposerSideChatChip, let onOpenSideChat {
          WorkSideChatChip(onOpen: onOpenSideChat)
        }
        if showsComposerThreadCommentsChip {
          WorkThreadCommentsChip(comments: threadComments, saveStates: threadCommentSaveStates) {
            ADEHaptics.light()
            threadCommentsSheetPresented = true
          }
        }
        if showsComposerChatInfoBadge, let chatInfoPill, let onOpenChatInfo {
          WorkChatInfoActivePopup(model: chatInfoPill, isSelected: pillSelection(.chatInfo, selected)) {
            if selected == .chatInfo { duoPane?.close() } else { onOpenChatInfo() }
          }
        }
        if showsComposerPrBadge, let prBadge, let onOpenPrDetails {
          WorkChatPrActivePopup(badge: prBadge, isSelected: pillSelection(.pr, selected)) {
            if selected == .pr { duoPane?.close() } else { onOpenPrDetails() }
          }
        }
        if showsComposerPendingSettingsChip, let pendingSettings = chatSummaryContext.pendingSettings {
          WorkPendingSettingsChip(model: pendingSettings) {
            WorkHiddenPendingSettings.hide(pendingSettings, sessionId: session.id)
            pendingSettingsHideTick &+= 1
          }
        }
        // Last: it is read from the machine after the chat opens, so it moves
        // no other pill when it comes.
        if let upgrade = shownModelUpgradeOffer {
          WorkModelUpgradeStrip(
            upgrade: upgrade,
            isBusy: modelUpdateInFlight,
            fastOn: chatSummaryContext.effectiveFastMode,
            provider: chatSummaryContext.provider,
            inRow: true,
            onSwitch: switchToNewerModelVersion,
            onDismiss: dismissModelUpgradeOffer
          )
        }
      }
      // Now Live observes its own store. Read only the room the mounted chips
      // take, so a new stream can restore even a collapsed empty row.
      .onGeometryChange(for: CGFloat.self) { $0.size.width.rounded(.up) } action: { width in
        badgeRowPillsWidth = width
        badgeRowHasContent = width > 0
      }
      // The common case fits, and a plain HStack leaves the rest of the
      // row non-interactive — important now that the row floats over the
      // transcript, since a full-width horizontal ScrollView would swallow
      // vertical drags in that band. A row that overflows gets the scroller,
      // and then the band is genuinely its own.
      ViewThatFits(in: .horizontal) {
        chips
        ScrollView(.horizontal, showsIndicators: false) {
          chips.padding(.trailing, 40)
        }
        .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
        // More pills past the edge fade out rather than being cut mid-pill.
        .mask {
          HStack(spacing: 0) {
            Color.black
            // Wide enough that the cut pill reads as fading, not clipped.
            LinearGradient(colors: [.black, .clear], startPoint: .leading, endPoint: .trailing)
              .frame(width: 48)
          }
        }
      }
      // Beside a Lead's status the one pill keeps its size; the status gives way.
      .fixedSize(horizontal: sharesRow, vertical: false)
      .frame(maxWidth: sharesRow ? nil : .infinity, alignment: .leading)
      .frame(height: workChatComposerChipRowHeight, alignment: .leading)
    }
  }

  /// How many floating pills the row draws now.
  private var composerPillCount: Int {
    let nowLive = nowLivePillShown && workToolsEnabled && inputLockMessage == nil
      && !isPersonalChat && !chatSummaryContext.isSideChat
    return [
      nowLive, showsComposerCompactFirstPill, showsComposerSideChatChip, showsComposerThreadCommentsChip,
      showsComposerChatInfoBadge, showsComposerPrBadge, showsComposerPendingSettingsChip,
      shownModelUpgradeOffer != nil,
    ].count { $0 }
  }

  /// A Lead's status and a single pill are one row. Two or more pills, a
  /// notice in the pill row, large text, or a pill too wide to leave the
  /// status readable room put the status on its own line above.
  private var leadStatusSharesPillRow: Bool {
    guard !dynamicTypeSize.isAccessibilitySize,
          composerPillCount <= 1, composerFeedback == nil,
          composerBlockedNotice != nil || !isChatReconnectingOrOffline,
          leadFooterLine != nil
    else { return false }
    // The jump button comes and goes as the person scrolls, so its room is
    // always kept: scrolling must never move the row.
    let room = composerRowWidth - badgeRowPillsWidth - (workChatComposerChipRowHeight + 16)
    return composerRowWidth <= 0 || room >= 160
  }

  /// Nil on the phone (a pill opens a sheet); on a wide display, whether the
  /// pane shows this pill's surface.
  private func pillSelection(_ tab: DuoToolTab, _ selected: DuoToolTab?) -> Bool? {
    duoPane == nil ? nil : selected == tab
  }

  /// A lane tool pill's selection. A device on another machine is never the
  /// pane's tab: it opens on the live stage from every layout.
  private func toolChipSelection(_ chip: WorkToolChip, _ selected: DuoToolTab?) -> Bool? {
    guard chip.remote == nil else { return duoPane == nil ? nil : false }
    return pillSelection(chip.duoToolTab, selected)
  }

  @ViewBuilder
  var sessionOverviewSection: some View {
    // When live, approval_request cards (tool approval gates) render at the
    // top — structured questions, permission gates, and plan approvals get
    // their inline treatment in the timeline instead.
    //
    // When offline, we no longer stack "Reconnect to respond" banners here.
    // The top bar already signals "Offline" and the
    // pending cards themselves stay visible in the timeline in a read-only
    // state, so duplicating the reconnect nag at the top added noise
    // without new information.
    // Tool/file-change approval gates now render as a pinned badge directly
    // above the composer (see `composerInset`), mirroring the plan-ready badge,
    // so the Accept / Decline actions are always in reach instead of scrolled
    // off the top of the transcript.

    // Only a chat that reports back names its parent, except a Scout-started
    // peer chat which still shows "Started by <Scout>" (matching desktop
    // `AgentChatPane`).
    if showsLineageBreadcrumb, let onOpenParentSession {
      WorkSubagentLineageBreadcrumb(
        reporting: chatSummaryContext.spawnKind == .subagent,
        parentTitle: chatSummaryContext.parentTitle,
        parentBotId: chatSummaryContext.parentBotId,
        onOpen: onOpenParentSession
      )
    }

    // Connection-caused failures are communicated via the top-right gear, but
    // cached/offline chat actions still need their own visible errors.
    if let errorMessageSnapshot, !hostUnreachable, !suppressDomainHydrationNotices {
      ADEInstructionErrorCard(
        title: errorNoticeTitle ?? "Couldn't load this chat",
        message: errorMessageSnapshot,
        retryTitle: "Retry",
        retry: { Task { await onRetryLoad() } }
      )
      .frame(maxWidth: workChatBodyWidth)
      .frame(maxWidth: .infinity, alignment: .leading)
    }
  }

  /// Opens the chat's model picker, or nil where its model can't change.
  var openModelPicker: (() -> Void)? {
    isRetiredCursorChat
      || !chatSummaryContext.isAvailable
      || chatSummaryContext.sideChatModelFixed
      || (isPersonalChat && (!personalModelCatalogAvailable || !personalSessionUpdatesAvailable))
      ? nil
      : { modelPickerRequest = ModelPickerRequest() }
  }

  var olderHistoryHeaderRowVisible: Bool {
    visibleTranscriptRowCount > 0 && (hiddenTimelineCount > 0 || canRequestOlderTranscriptHistory)
  }

  /// The earlier-messages affordance that leads the transcript: a spinner
  /// while a page is in flight, a retry row when one failed, and an invisible
  /// 1pt placeholder otherwise so the row's identity — and therefore its cell
  /// and its measured height — survives the state changing under it.
  @ViewBuilder
  var olderHistoryHeaderRow: some View {
    Group {
      if olderHistoryLoadInFlight {
        HStack(spacing: 8) {
          ProgressView()
            .controlSize(.small)
          Text("Loading earlier messages…")
        }
        .frame(maxWidth: .infinity, minHeight: 28)
      } else if let olderHistoryLoadError {
        Button {
          olderHistoryEmptyPageChain = 0
          requestEarlierTimelineEntries(
            automatically: olderHistoryAutomaticContinuationPending
          )
        } label: {
          Label("Couldn’t load earlier messages · Retry", systemImage: "arrow.clockwise")
            .frame(maxWidth: .infinity, minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .foregroundStyle(ADEColor.accent)
        .accessibilityHint(olderHistoryLoadError)
      } else if olderHistoryEmptyPageChainLimitReached, canRevealOrRequestOlderHistory {
        Button {
          olderHistoryEmptyPageChain = 0
          requestEarlierTimelineEntries(automatically: true)
        } label: {
          Label("Load earlier messages", systemImage: "arrow.clockwise")
            .frame(maxWidth: .infinity, minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .foregroundStyle(ADEColor.accent)
      } else {
        Color.clear
          .frame(height: 1)
          .accessibilityHidden(true)
      }
    }
    .font(.footnote.weight(.semibold))
  }

  private var showsLineageBreadcrumb: Bool {
    guard onOpenParentSession != nil else { return false }
    let parentId = chatSummaryContext.orchestrationParentSessionId?
      .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    guard !parentId.isEmpty, parentId != session.id else { return false }
    if chatSummaryContext.spawnKind == .subagent { return true }
    return chatSummaryContext.spawnKind == .peer && chatSummaryContext.parentBotId != nil
  }

  /// Whether the overview band above the transcript has anything to say. It is
  /// a row in the collection view, so "renders nothing" has to be decided
  /// before the row exists rather than by an `EmptyView` occupying a cell.
  var sessionOverviewHasContent: Bool {
    let hasError = errorMessageSnapshot != nil
      && !hostUnreachable
      && !suppressDomainHydrationNotices
    return showsLineageBreadcrumb || hasError
  }

  /// The chips and the composer are reserved by the transcript's bottom
  /// content inset (see `transcriptBottomInset`), not by this row.
  var tailGutterHeight: CGFloat {
    workChatContentBottomGutterHeight
      + workChatBottomAnchorSpacerHeight
  }

  // A self-sizing cell gets no proposed height. Reserve the visible space
  // only when this is the sole body row. Both it and the tail have margins.
  private var emptyTranscriptMinHeight: CGFloat {
    guard !sessionOverviewHasContent, !olderHistoryHeaderRowVisible,
          cloudHeld?.messages.isEmpty != false, !showsStreamingStatus, sponsoredSlotTurn == nil
    else { return 0 }
    let margins = 2 * WorkChatTranscriptController.rowSpacing
    return max(0, (transcriptVisibleHeight - margins - tailGutterHeight).rounded(.down))
  }

  /// The transcript, as rows. Identity here is the collection view's identity:
  /// a row keeps its cell, and therefore its measured height and the reader's
  /// place, for as long as this id is in the list.
  var transcriptRows: [WorkChatTranscriptRow] {
    _ = ciCardRestTick
    var rows: [WorkChatTranscriptRow] = []
    let sponsoredTurn = sponsoredSlotTurn
    let sponsoredInlineHost = sponsoredTurn.flatMap { self.sponsoredInlineHost(for: $0) }
    // A cache for the cells this apply configures, not state: nothing observes it.
    sponsoredSlot.inlineHost = sponsoredInlineHost
    if sessionOverviewHasContent {
      var hasher = Hasher()
      hasher.combine(errorMessageSnapshot)
      hasher.combine(errorNoticeTitle)
      hasher.combine(chatSummaryContext.parentTitle)
      hasher.combine(chatSummaryContext.parentBotId)
      hasher.combine(chatSummaryContext.orchestrationParentSessionId)
      hasher.combine(chatSummaryContext.orchestrationParentReachable)
      hasher.combine(chatSummaryContext.spawnKind)
      hasher.combine(onOpenParentSession != nil)
      hasher.combine(hostUnreachable)
      hasher.combine(suppressDomainHydrationNotices)
      rows.append(
        WorkChatTranscriptRow(id: "chat-overview", kind: .overview, revision: hasher.finalize())
      )
    }
    if olderHistoryHeaderRowVisible {
      var hasher = Hasher()
      hasher.combine(olderHistoryLoadInFlight)
      hasher.combine(olderHistoryLoadError)
      hasher.combine(olderHistoryEmptyPageChainLimitReached)
      hasher.combine(canRevealOrRequestOlderHistory)
      rows.append(
        WorkChatTranscriptRow(id: "chat-older-history", kind: .olderHistory, revision: hasher.finalize())
      )
    }
    if visibleTranscriptRowCount == 0 {
      // A held message drawn below is the chat's first message: no
      // "No chat messages yet" above it (loading, older-history backfill, and
      // a failed load still show).
      let heldIsTheFirstMessage: Bool = {
        guard case .idle = transcriptLoadState else { return false }
        guard !(canPageOlderHistoryNow && canRevealOrRequestOlderHistory), !olderHistoryLoadInFlight else { return false }
        return !(cloudHeld?.messages.isEmpty ?? true)
      }()
      if !heldIsTheFirstMessage {
        var hasher = Hasher()
        hasher.combine(transcriptLoadState)
        hasher.combine(emptyTranscriptMinHeight)
        hasher.combine(isLive)
        hasher.combine(canPageOlderHistoryNow)
        hasher.combine(canRevealOrRequestOlderHistory)
        hasher.combine(cloudLaneState)
        hasher.combine(cloudComputerWords)
        hasher.combine(isStartingReplacementCloudComputer)
        hasher.combine(cloudServerOffline)
        hasher.combine(sendBlockedReason)
        hasher.combine(ctoLive.map(ObjectIdentifier.init))
        hasher.combine(ctoStartersEnabled)
        hasher.combine(olderHistoryLoadInFlight)
        hasher.combine(olderHistoryLoadError)
        hasher.combine(olderHistoryEmptyPageChainLimitReached)
        hasher.combine(onRetryTranscript != nil)
        hasher.combine(onWakeCloudComputer != nil)
        rows.append(
          WorkChatTranscriptRow(id: "chat-empty-state", kind: .emptyState, revision: hasher.finalize())
        )
      }
    } else {
      let entries = visibleTimelineRenderEntries
      let rowRevisions = frame?.rowRevisions ?? [:]
      let inputs = transcriptRowInputs
      rows.reserveCapacity(entries.count + 4)
      for index in entries.indices {
        let entry = entries[index]
        let base = rowRevisions[entry.id] ?? workChatTranscriptRowRevision(entry)
        var revision = workChatTranscriptRowRevision(entry, base: base, inputs: inputs)
        let carriesInlineAd = entry.id == sponsoredInlineHost?.rowId
        if carriesInlineAd {
          // The reply that ends the finished turn carries the inline sponsored line's place.
          var hasher = Hasher()
          hasher.combine(revision)
          hasher.combine("sponsored-inline")
          hasher.combine(sponsoredPlacedKey)
          hasher.combine(sponsoredInlineShownKey)
          revision = hasher.finalize()
        }
        rows.append(
          WorkChatTranscriptRow(
            id: entry.id,
            kind: .entry(index: index),
            revision: revision,
            // Its inline sponsored line draws and goes with the card's place.
            measuresLive: carriesInlineAd && sponsoredPlacedKey != nil,
            time: entry.timestamp
          )
        )
      }
    }
    let heldMessages = cloudHeld?.messages ?? []
    for message in heldMessages {
      rows.append(
        WorkChatTranscriptRow(
          id: "cloud-held-\(message.messageId)",
          kind: .cloudHeld(messageId: message.messageId),
          revision: WorkCloudHeldThread.revision(
            message,
            heldBySignIn: cloudQueuedHeldBySignIn(message, in: heldMessages)
          )
        )
      )
    }
    if let sponsored = sponsoredTurn {
      var hasher = Hasher()
      hasher.combine(sponsored.turnId)
      // Where the card can draw besides under the reply.
      hasher.combine(sponsoredDockAvailable)
      hasher.combine(sponsoredInlineHost?.rowId)
      hasher.combine(sponsoredShownKey)
      rows.append(
        // Its card draws and goes with the app's one card place, ahead of this revision.
        WorkChatTranscriptRow(id: "chat-sponsored", kind: .sponsored, revision: hasher.finalize(), measuresLive: true)
      )
    }
    if showsStreamingStatusRow {
      var hasher = Hasher()
      hasher.combine(isStreamingTurn)
      hasher.combine(turnToolActivity.active?.count ?? 0)
      // A step finishing changes the working line's step words without
      // changing the count.
      for member in turnToolActivity.active?.members ?? [] {
        switch member {
        case .tool(let card): hasher.combine(card.status)
        case .command(let card): hasher.combine(card.status)
        case .fileChange(let card): hasher.combine(card.status)
        }
      }
      hasher.combine(frame?.activityPresentation?.label)
      hasher.combine(frame?.activityPresentation?.detail)
      // The held working line's clock and phase text: waking vs starting agent.
      hasher.combine(cloudHeld?.workingSince)
      if let heldProgress = cloudHeldProgress {
        hasher.combine(heldProgress.label)
        hasher.combine(heldProgress.detail)
      }
      if showsScoutTextWake {
        hasher.combine(scoutTextedAt)
        hasher.combine(isLive)
      }
      rows.append(
        WorkChatTranscriptRow(
          id: "chat-streaming-status",
          kind: .streamingStatus,
          revision: hasher.finalize()
        )
      )
    }
    rows.append(
      WorkChatTranscriptRow(
        id: "chat-end",
        kind: .tail,
        revision: Int(tailGutterHeight.rounded())
      )
    )
    return rows
  }

  /// The chat's own proof that a citation can show. A record without its file is
  /// looked for on the other computers instead.
  private var citableArtifactsById: [String: ComputerUseArtifactSummary] {
    Dictionary(
      artifacts.lazy.filter { $0.fileIsGone != true }.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first }
    )
  }

  /// What each proof the rows cite looks like now: its record, its loaded
  /// picture, and the shape of its box. An `ade-proof://` citation renders once
  /// its artifact arrives, and only the rows that cite it change with it.
  private var citedProofRevisions: [String: Int] {
    guard let rowProofIds = frame?.rowProofIds, !rowProofIds.isEmpty else { return [:] }
    let records = citableArtifactsById
    var revisions: [String: Int] = [:]
    for id in rowProofIds.values.joined() where revisions[id] == nil {
      let record = records[id] ?? citedProofArtifacts[id]
      let content = artifactContent[id]
      var hasher = Hasher()
      hasher.combine(record)
      hasher.combine(proofOwnerKey)
      if record == nil {
        hasher.combine(missingProofErrors[id])
        hasher.combine(artifactRefreshError)
        hasher.combine(proofRetryGeneration)
      } else if content == nil {
        hasher.combine(proofRetryGeneration)
      }
      workCombineLoadedArtifactContent(content, into: &hasher)
      hasher.combine(thread.proofBoxes.aspect(of: id, loaded: content?.pictureSize))
      revisions[id] = hasher.finalize()
    }
    return revisions
  }

  /// All of the chat's proof at once: a turn line whose tool list is open can
  /// draw any of it.
  private var allProofRevision: Int {
    guard !cardExpansionSnapshot.expandedIds.isEmpty else { return 0 }
    var hasher = Hasher()
    hasher.combine(artifactContentRenderSignature)
    for artifact in artifacts {
      hasher.combine(artifact.id)
      hasher.combine(artifact.uri)
      hasher.combine(artifact.fileIsGone)
    }
    for id in citedProofArtifacts.keys.sorted() {
      hasher.combine(id)
      hasher.combine(citedProofArtifacts[id]?.uri)
    }
    return hasher.finalize()
  }

  /// Everything a row draws that is not in its own revision: shared state the
  /// whole transcript reads. A change here reconfigures every row and throws
  /// away every measured height, so it is only what changes rarely. Streaming
  /// state, proof, card expansion and the viewport height are NOT here: they
  /// are per-row inputs (`transcriptRowInputs`), so only the rows that draw
  /// them change. The host/action state rows draw as enabled or disabled is the
  /// separate `transcriptInteractionRevision`, which never touches a height key.
  var transcriptContentRevision: Int {
    var hasher = Hasher()
    hasher.combine(chatSummaryContext.provider)
    return hasher.finalize()
  }

  /// Live interaction state rows draw as enabled/disabled or busy: a change
  /// reconfigures the visible cells without re-measuring any row.
  var transcriptInteractionRevision: Int {
    var hasher = Hasher()
    hasher.combine(isLive)
    hasher.combine(answersWakeCloudComputer)
    hasher.combine(hostUnreachable)
    hasher.combine(actionInFlight)
    hasher.combine(sendingSnapshot)
    hasher.combine(canSend)
    hasher.combine(isStreamingTurn)
    hasher.combine(isAccountSignedIn)
    // Whether an answer's long press and pill can react.
    hasher.combine(onReactToAssistantMessage != nil)
    hasher.combine(onRetryTranscript != nil)
    hasher.combine(onWakeCloudComputer != nil)
    return hasher.finalize()
  }

  private var ctoTurnOverlaySignatureByTurnId: [String: Int] {
    guard let ctoLive else { return [:] }
    let spawns = ctoTurnTrackedSpawns
    let turnIds = Set(spawns.trackedByTurnAndSession.keys)
      .union(spawns.suppressedSessionIdsByTurn.keys)
      .union(turnToolActivity.completedByTurnId.keys)
    guard !turnIds.isEmpty else { return [:] }
    let accent = ctoLive.look.ctoAccent
    var result: [String: Int] = [:]
    result.reserveCapacity(turnIds.count)
    for turnId in turnIds {
      var hasher = Hasher()
      hasher.combine(accent)
      if let tracked = spawns.trackedByTurnAndSession[turnId] {
        for sessionId in tracked.keys.sorted() {
          hasher.combine(sessionId)
          hasher.combine(tracked[sessionId])
        }
      }
      if let suppressed = spawns.suppressedSessionIdsByTurn[turnId] {
        for sessionId in suppressed.sorted() {
          hasher.combine(sessionId)
        }
      }
      if let completed = turnToolActivity.completedByTurnId[turnId] {
        hasher.combine(completed.id)
        hasher.combine(completed.count)
      }
      result[turnId] = hasher.finalize()
    }
    return result
  }

  private var modelPickerCardSignature: Int {
    var hasher = Hasher()
    hasher.combine(chatSummaryContext.fastModeAllowed)
    hasher.combine(isPersonalChat)
    hasher.combine(modelPickerUsesPersonalScope)
    hasher.combine(personalMachineKey)
    hasher.combine(modelPickerCatalogProject?.id)
    hasher.combine(modelPickerCatalogProject?.rootPath)
    hasher.combine(modelPickerCloudCatalog != nil)
    hasher.combine(modelPickerCloudCatalog?.version)
    hasher.combine(modelPickerCloudCatalog?.providers.count)
    hasher.combine(providerSignInHost.map(ObjectIdentifier.init))
    hasher.combine(session.id)
    return hasher.finalize()
  }

  /// The live values individual rows read beyond their own content.
  var transcriptRowInputs: WorkChatTranscriptRowInputs {
    WorkChatTranscriptRowInputs(
      streamingAssistantMessageId: streamingAssistantMessageId,
      isStreamingTurn: isStreamingTurn,
      liveTurnEntryIds: isStreamingTurn ? timelineSnapshot.liveTurnEntryIds : [],
      latestReasoningCardId: frame?.latestReasoningCardId,
      latestTurnEndTurnId: timelineSnapshot.latestTurnEndTurnId,
      viewportHeightBucket: Int(transcriptVisibleHeight.rounded()),
      cardExpansion: cardExpansionSnapshot,
      assistantReactionOverrides: assistantReactionOverrides,
      highlightedReplyEntryId: highlightedReplyEntryId,
      rowProofIds: frame?.rowProofIds ?? [:],
      proofRevisions: citedProofRevisions,
      allProofRevision: allProofRevision,
      hasUsageLimitResume: chatSummaryContext.usageLimitResume != nil,
      freeModelAdsNeedYes: freeModelAdsNeedYes,
      cloudComputerAtRest: cloudComputerAtRest,
      ctoTurnOverlaySignatureByTurnId: ctoTurnOverlaySignatureByTurnId,
      modelPickerCardSignature: modelPickerCardSignature
    )
  }

  @ViewBuilder
  func transcriptRowView(_ row: WorkChatTranscriptRow) -> some View {
    switch row.kind {
    case .overview:
      sessionOverviewSection
    case .olderHistory:
      olderHistoryHeaderRow
    case .emptyState:
      // The newest messages land over the prompt box: so does their skeleton.
      transcriptEmptyStateSection
        .frame(
          minHeight: emptyTranscriptMinHeight,
          alignment: (transcriptLoadState == .loading || showsEmptyThreadBackfillSkeleton) ? .bottom : .center
        )
    case .entry(let index):
      let entries = visibleTimelineRenderEntries
      if index < entries.count {
        let entry = entries[index]
        if let host = sponsoredSlot.inlineHost, host.rowId == entry.id {
          // The finished turn's last reply: an inline sponsored line may end it.
          VStack(alignment: .leading, spacing: 0) {
            timelineRenderEntryView(
              for: entry,
              streamingAssistantMessageId: streamingAssistantMessageId
            )
            WorkSponsoredInlineOutlet(
              sessionId: session.id,
              turnId: host.turnId,
              slot: sponsoredSlot,
              instanceId: sponsoredChatInstanceId,
              freeModels: sponsoredChatFreeModels,
              holdsPhone: sponsoredChatHoldsPhone,
              chatTitle: sponsoredChatTitle
            )
          }
        } else {
          timelineRenderEntryView(
            for: entry,
            streamingAssistantMessageId: streamingAssistantMessageId
          )
        }
      }
    case .cloudHeld(let messageId):
      if let cloudHeld, let message = cloudHeld.messages.first(where: { $0.messageId == messageId }) {
        CloudHeldMessageRow(message: message, thread: cloudHeld)
      }
    case .streamingStatus:
      streamingStatusSection
    case .sponsored:
      if sponsoredChatShowsCards, let turn = sponsoredSlotTurn {
        // Keep `sponsoredChatInstanceId` on Free Models chats running on a cloud computer so Pricing v3 gets the proof.
        let freeModels = sponsoredChatFreeModels
        WorkSponsoredReplySlot(
          instanceId: sponsoredChatInstanceId,
          sessionId: session.id,
          turn: turn,
          slot: sponsoredSlot,
          dockAvailable: sponsoredDockAvailable,
          inlineHostRowId: sponsoredSlot.inlineHost?.rowId,
          freeModels: freeModels,
          holdsPhone: sponsoredChatHoldsPhone,
          chatTitle: sponsoredChatTitle
        )
      }
    case .tail:
      Color.clear
        .frame(height: tailGutterHeight)
        .accessibilityHidden(true)
    }
  }

  /// The ADE Cloud computer of a chat that may show a sponsored card: includes
  /// projectless/personal cloud chats and `peer` spawned Work chats, while
  /// keeping subagents that report to a parent blocked.
  var sponsoredChatInstanceId: String? {
    // Until the chat's summary is read, its lineage is unknown: no card yet.
    guard let sponsoredInstanceId, chatSummaryContext.isAvailable,
          !workChatReportsToParent(
            spawnKind: chatSummaryContext.spawnKind,
            parentSessionId: chatSummaryContext.orchestrationParentSessionId
          ) else { return nil }
    return sponsoredInstanceId
  }

  /// The ADE Free Models state of a chat that shows their cards: a chat of
  /// its own, also one under a parent it does not report to (the desktop's
  /// rule, `chatReportsToParent`). Never a chat that reports to its parent:
  /// the brain refuses its turns, so it sends no "seen" report and shows no
  /// card. Personal chats count: they are on any machine too.
  var sponsoredChatFreeModels: CloudFreeModelsState? {
    guard let sponsoredFreeModels, chatSummaryContext.isAvailable,
          !workChatReportsToParent(
            spawnKind: chatSummaryContext.spawnKind,
            parentSessionId: chatSummaryContext.orchestrationParentSessionId
          ) else { return nil }
    return sponsoredFreeModels
  }

  /// The chat still runs a DAEX Free Model the account has not agreed to: a turn
  /// refused for it offers Turn ads on. Once agreed, that old card only retries.
  var freeModelAdsNeedYes: Bool {
    sponsoredFreeModels == nil && workIsAdeFreeModel(chatSummaryContext.currentModelId)
  }

  /// A chat that may show sponsored cards: an ADE Cloud chat, a Free Models chat, or one holding Cloud iPhone.
  var sponsoredChatShowsCards: Bool { sponsoredChatFreeModels != nil || sponsoredChatInstanceId != nil || sponsoredChatHoldsPhone }

  /// A chat on any machine holding (or recently holding) the cloud iPhone shows ads (Pricing v3): never a subagent's view.
  var sponsoredChatHoldsPhone: Bool {
    sponsoredHoldsPhone && chatSummaryContext.isAvailable
      && !workChatReportsToParent(
        spawnKind: chatSummaryContext.spawnKind,
        parentSessionId: chatSummaryContext.orchestrationParentSessionId
      )
      && cloudPricing() != nil && cloudChatAdsMayShow()
  }

  /// The prompt box is on screen (no sign-in card stands in for it), so a
  /// sponsored card can dock above it.
  var sponsoredDockAvailable: Bool { shownProviderSignIn == nil }

  /// The currently running turn with `turnId`, used for parallel `phase: "send"` warming and `phase: "timed"` cards.
  var sponsoredSentTurn: CloudSponsoredSentTurn? {
    guard sponsoredChatShowsCards, showsStreamingStatus else { return nil }
    return cloudSponsoredSentTurn(transcript)
  }

  /// The transcript row whose reply ends the finished turn: the inline
  /// sponsored line goes at its end. Scans back from the last row only to
  /// that turn's last reply; nil when the turn's last text isn't a reply row.
  func sponsoredInlineHost(for turn: CloudSponsoredTurn) -> (rowId: String, turnId: String)? {
    func own(_ turnId: String?) -> Bool {
      let id = turnId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      return id.isEmpty || id == turn.turnId
    }
    for entry in visibleTimelineRenderEntries.reversed() {
      switch entry.payload {
      case .assistantMarkdownBlock(let model):
        return own(model.turnId) ? (entry.id, turn.turnId) : nil
      case .assistantMonospaced(let model):
        return own(model.turnId) ? (entry.id, turn.turnId) : nil
      case .userSegment:
        return nil
      case .entry(let timelineEntry):
        guard case .message(let message) = timelineEntry.payload else { continue }
        if message.role == "assistant" { return own(message.turnId) ? (entry.id, turn.turnId) : nil }
        if message.role == "user" { return nil }
      }
    }
    return nil
  }

  /// The finished turn the sponsored slot goes under, scanned only between
  /// turns and only in a chat that can show one: nil while a turn streams,
  /// while ADE Cloud holds a message, after a failed or stopped turn, and
  /// while the chat waits on the person (a question, approval or permission
  /// is open). A turn can end with its prompt still open: a Claude
  /// background turn (`claude-idle-…`) ended by a sleep and a wake keeps the
  /// card open and the composer hidden until the person answers.
  var sponsoredSlotTurn: CloudSponsoredTurn? {
    guard sponsoredChatShowsCards, !showsStreamingStatus, cloudHeld?.messages.isEmpty ?? true, pendingInputs.isEmpty,
          let turn = cloudSponsoredLastFinishedTurn(
            transcript,
            pausedRecovery: sponsoredFreeModels != nil,
            historyBefore: frame?.hasOlderHistory == true,
            allowStoppedLongTurn: sponsoredChatInstanceId != nil || sponsoredChatHoldsPhone
          ), turn.isFresh() else { return nil }
    return turn
  }

  /// What an empty timeline is allowed to claim.
  ///
  /// "No chat messages yet" is an assertion about the host's state, so it may
  /// only be shown once the transcript has actually been answered. While the
  /// request is in flight — or after it failed or was dropped — the pane says
  /// so instead, because a confident empty state there is indistinguishable
  /// from data loss to the person holding the phone.
  @ViewBuilder
  var transcriptEmptyStateSection: some View {
    switch transcriptLoadState {
    case .loading:
      WorkChatTranscriptSkeleton()
        .frame(maxWidth: .infinity)
        .adeInspectable("Work.Chat.Transcript.Loading")
    case .failed(let message):
      ADEEmptyStateView(
        symbol: "exclamationmark.triangle",
        title: "Couldn’t load the transcript",
        message: workChatTranscriptFailureMessage(message),
        tint: ADEColor.warning,
        centered: true
      ) {
        if let onRetryTranscript {
          Button(action: onRetryTranscript) {
            Label("Retry", systemImage: "arrow.clockwise")
              .frame(minHeight: 44)
          }
          .buttonStyle(ADEKitButtonStyle(prominent: true))
          .accessibilityLabel("Retry loading the transcript")
        }
      }
      .frame(maxWidth: workChatBodyWidth)
      .frame(maxWidth: .infinity)
      .adeInspectable("Work.Chat.Transcript.LoadFailed")
    case .idle:
      // A working chat whose 256 KiB tail missed the user prompt while live
      // turn tool rows moved onto the working indicator still has older
      // history on disk or on the machine (`ADE-IOS-42`). Show the loading
      // skeleton or explicit retry/load control instead of the empty greeting.
      if showsEmptyThreadBackfillSkeleton {
        WorkChatTranscriptSkeleton()
          .frame(maxWidth: .infinity)
          .adeInspectable("Work.Chat.Transcript.Loading")
      } else if canPageOlderHistoryNow, let olderHistoryLoadError, canRevealOrRequestOlderHistory {
        ADEEmptyStateView(
          symbol: "exclamationmark.triangle",
          title: "Couldn’t load earlier messages",
          message: olderHistoryLoadError,
          tint: ADEColor.warning,
          centered: true
        ) {
          Button {
            olderHistoryEmptyPageChain = 0
            requestEarlierTimelineEntries(automatically: true)
          } label: {
            Label("Retry", systemImage: "arrow.clockwise")
              .frame(minHeight: 44)
          }
          .buttonStyle(ADEKitButtonStyle(prominent: true))
          .accessibilityLabel("Retry loading earlier messages")
        }
        .frame(maxWidth: workChatBodyWidth)
        .frame(maxWidth: .infinity)
        .adeInspectable("Work.Chat.Transcript.OlderHistoryFailed")
      } else if canPageOlderHistoryNow, canRevealOrRequestOlderHistory, olderHistoryEmptyPageChainLimitReached {
        ADEEmptyStateView(
          symbol: "clock.arrow.circlepath",
          title: "Earlier messages are on the machine",
          message: "Load another page to see the start of this turn.",
          centered: true
        ) {
          Button {
            olderHistoryEmptyPageChain = 0
            requestEarlierTimelineEntries(automatically: true)
          } label: {
            Label("Load earlier messages", systemImage: "arrow.clockwise")
              .frame(minHeight: 44)
          }
          .buttonStyle(ADEKitButtonStyle(prominent: true))
        }
        .frame(maxWidth: workChatBodyWidth)
        .frame(maxWidth: .infinity)
        .adeInspectable("Work.Chat.Transcript.LoadEarlier")
      } else if let ctoLive, isLive {
        // Offline, the empty thread means "not loaded", not "no history": the
        // reconnect copy below says so, not the greeting.
        // The CTO's empty thread: it says hi and offers a start.
        // A starter goes into the prompt box once, like a scene's reply: an
        // event, not held state, so a composer that remounts later (after a
        // sign-in card) keeps whatever the person typed since.
        CtoGreetingView(live: ctoLive, onPick: ctoStartersEnabled ? { [sessionId = session.id] text in
          WorkSceneReplyCenter.replies.send(WorkSceneReplyRequest(sessionId: sessionId, text: text))
        } : nil)
      } else if !isLive, let cloudLaneState {
        cloudEmptyStateSection(for: cloudLaneState)
      } else {
        ADEEmptyStateView(
          symbol: "bubble.left.and.bubble.right",
          title: isLive ? "What would you like to work on?" : "Chat history is offline",
          message: isLive
            ? "Send a message to start this chat."
            : "Reconnect to load the latest chat history from the machine.",
          centered: true
        )
        .frame(maxWidth: workChatBodyWidth)
        .frame(maxWidth: .infinity)
      }
    }
  }

  /// The CTO thread's live facts, for its header pill and profile.
  var ctoLiveFacts: WorkCtoLiveFacts? {
    guard ctoLive != nil else { return nil }
    let active = isStreamingTurn
    return WorkCtoLiveFacts(
      active: active,
      streaming: active && streamingAssistantMessageId != nil,
      awaiting: !pendingInputs.isEmpty,
      step: active ? ctoLatestStepWords(turnToolActivity.active?.members ?? []) : nil
    )
  }

  /// The working line shows: a turn runs, or a held message or a text is on its way.
  var showsStreamingStatus: Bool {
    isStreamingTurn || cloudHeld?.isWorking == true || showsScoutTextWake
  }

  /// A text from the person's phone wakes the scout's computer: the working
  /// line says so. A message sent from DAEX has its own words there. Never
  /// spins when the cloud computer is refused, unavailable, lost, deleted, or signed out.
  var showsScoutTextWake: Bool {
    ctoLive != nil
      && scoutTextedAt != nil
      && !isStreamingTurn
      && cloudHeld?.isWorking != true
      && (cloudLaneState == nil || cloudLaneState == .waking || cloudLaneState == .awake)
  }

  private var waitingForTerminalSignInProvider: String? {
    for input in pendingInputs {
      if case .question(let model) = input, let signIn = model.claudeCloudSignIn {
        return signIn["provider"] == "codex" ? "codex" : "claude"
      }
    }
    return nil
  }

  private var waitingForClaudeSignIn: Bool {
    waitingForTerminalSignInProvider != nil
  }

  /// The working line's own row. A Lead's turn shows above the composer; its
  /// row stays only for a held message, which has no turn yet.
  private var showsStreamingStatusRow: Bool {
    waitingForClaudeSignIn || (leadConfig == nil ? showsStreamingStatus : cloudHeldStartingOnly)
  }

  /// A Lead's crew at work right now.
  private var leadActiveCrew: [WorkSubagentSnapshot] {
    guard leadConfig != nil else { return [] }
    return workChatInfoSubagents(subagentSnapshots).filter { $0.status == .running && !$0.needsInput && $0.childWaitsLine == nil }
  }

  /// The Lead's child chats that wait for the person and have no card here.
  private var leadWaitingThreads: [WorkSubagentSnapshot] {
    subagentSnapshots.filter { $0.needsInput && !$0.hasOpenCard && workChatInfoChildSessionId($0) != nil }
  }

  /// What a Lead at rest with a real watch or waiting helper waits for. Returns
  /// nil when truly idle so the thread follows ordinary post-message behavior
  /// with no custom Done or "Waiting for your next message" footer.
  private var leadRestingLine: String? {
    guard !leadComputerAway else { return nil }
    if let leadWaitsLine { return leadWaitsLine }
    let threads = subagentSnapshots.filter { workChatInfoChildSessionId($0) != nil }
    let waits = threads.compactMap(\.childWaitsLine)
    if waits.count > 1 { return "Waiting on \(waits.count) helpers" }
    if let only = waits.first {
      return only == workNextCheckWaitsLine ? "Waiting for a helper's next check" : only
    }
    return nil
  }

  /// One quiet line above the composer while the Lead or its crew works, and at
  /// rest what the Lead waits for. Over an open card only for another chat that
  /// waits without one: the card already says what is needed.
  @ViewBuilder
  private var leadWorkingFooter: some View {
    if let leadConfig, let line = leadFooterLine {
      let tap = leadFooterTap(waiting: line.waiting)
      WorkLeadWorkingFooter(
        lead: leadConfig,
        seed: session.id,
        status: line.status,
        waitingCount: line.waiting.count,
        asks: line.waiting.first?.childAsk,
        atRest: !line.working && !line.failed,
        failed: line.failed,
        failureTag: line.working ? leadFailureShortTag : nil,
        hint: tap.hint,
        onOpen: tap.action
      )
      .transition(.opacity)
    }
  }

  /// What a thread that waits for the person asks, as VoiceOver says it.
  private var leadSpokenRequest: String? {
    guard let line = leadFooterLine, let first = line.waiting.first else { return nil }
    return WorkLeadWorkingFooter.spokenRequest(
      status: line.status, waitingCount: line.waiting.count, asks: first.childAsk
    )
  }

  /// What the Lead's status says now; nil while it says nothing.
  private var leadFooterLine: (status: String, waiting: [WorkSubagentSnapshot], working: Bool, failed: Bool)? {
    guard leadConfig != nil, !waitingForClaudeSignIn else { return nil }
    let waiting = leadWaitingThreads
    guard !waiting.isEmpty || !pendingInputs.contains(where: \.blocksComposer) else { return nil }
    let working = workLeadStatusLine(
      isLeadRunning: isStreamingTurn,
      step: workLeadLiveStep(turnToolActivity.active?.members ?? []),
      statusNote: leadStatusNote,
      crew: leadActiveCrew
    )
    let failureWhenIdle = waiting.isEmpty && working == nil ? leadFailureLine : nil
    guard let status = waiting.first.map(workSubagentMeaningfulName) ?? working ?? failureWhenIdle ?? leadRestingLine
    else { return nil }
    return (status, waiting, working != nil, failureWhenIdle != nil)
  }

  private func leadFooterTap(waiting: [WorkSubagentSnapshot]) -> (hint: String, action: (() -> Void)?) {
    if waiting.count == 1 { return ("Opens the chat", { actions.onOpenLeadThread?(waiting[0]) }) }
    if waiting.isEmpty, isStreamingTurn, turnToolActivity.active != nil {
      return ("Shows the steps", { toolActivitySheet = .active })
    }
    return ("Opens Chat Info", onOpenChatInfo)
  }

  /// No turn runs yet, but a message DAEX Cloud holds is on its way (the
  /// computer wakes for it): the composer offers Stop, as the desktop's
  /// starting state does.
  var cloudHeldStartingOnly: Bool {
    !isStreamingTurn && cloudHeld?.isWorking == true
  }

  /// Stop. While only held messages are on their way, it takes back the ones
  /// still queued; when one already reached the computer, it also stops the
  /// turn that message starts (none started yet is not an error).
  @MainActor
  func interruptOrTakeBackCloudHeld(_ mode: AgentChatStopMode) async {
    guard cloudHeldStartingOnly, let held = cloudHeld else {
      await onInterrupt(mode)
      return
    }
    let priorError = errorMessage
    let takeBack = await held.takeBackQueued()
    if !takeBack.nothingReachedComputer {
      await onInterrupt(mode)
      if let nextError = errorMessage, nextError != priorError,
         nextError.range(of: #"no active turn|nothing to (stop|interrupt)|not running"#, options: [.regularExpression, .caseInsensitive]) != nil {
        $errorMessage.wrappedValue = priorError
      }
    }
    if let failure = takeBack.failure, errorMessage == priorError {
      $errorMessage.wrappedValue = "\(Brand.name) couldn't take the message back. \(failure)"
    }
  }

  /// One stand-in user message at the held send's time, so the working
  /// line's clock starts at the send, not at the transcript's last row.
  var cloudHeldWorkingAnchor: [WorkChatEnvelope] {
    cloudHeld?.workingAnchor(sessionId: session.id) ?? []
  }

  @ViewBuilder
  var streamingStatusSection: some View {
    if let signInProvider = waitingForTerminalSignInProvider {
      Text("Waiting for \(signInProvider == "codex" ? "Codex" : "Claude") sign-in")
        .font(.footnote).foregroundStyle(ADEColor.textSecondary)
    } else if isStreamingTurn, let ctoLive {
      CtoWorkingLine(
        look: ctoLive.look,
        members: turnToolActivity.active?.members ?? [],
        streamingText: streamingAssistantMessageId != nil,
        startedAt: ctoLive.turnStartedAt,
        onOpenSteps: turnToolActivity.active.map { _ in
          { toolActivitySheet = .active }
        }
      )
      .id("chat-streaming-status")
      .frame(maxWidth: .infinity, alignment: .leading)
    } else if showsScoutTextWake, let ctoLive {
      CtoWorkingLine(
        look: ctoLive.look,
        members: [],
        streamingText: false,
        words: isLive ? "Reading your text…" : "Got your text, waking up…",
        startedAt: scoutTextedAt
      )
      .id("chat-streaming-status")
      .frame(maxWidth: .infinity, alignment: .leading)
    } else if let progress = cloudHeldProgress {
      // A message DAEX Cloud holds is on its way: show the actual phase
      // (waking computer, starting new computer, starting agent), timed from the send.
      WorkActivityIndicator(
        transcript: [],
        precomputedPresentation: WorkActivityIndicator.Presentation(
          label: progress.label,
          detail: progress.detail,
          tint: ADEColor.accent
        ),
        precomputedTurnStartTimestamp: cloudHeld?.workingSince.map(workDateFormatter.string(from:)),
        isStreaming: true
      )
      .id("chat-streaming-status")
      .frame(maxWidth: .infinity, alignment: .leading)
    } else if isStreamingTurn {
      WorkActivityIndicator(
        transcript: [],
        precomputedPresentation: frame?.activityPresentation,
        precomputedTurnStartTimestamp: frame?.activeTurnStartTimestamp,
        isStreaming: true,
        toolCount: turnToolActivity.active?.count ?? 0,
        onOpenActivity: turnToolActivity.active.map { _ in
          { toolActivitySheet = .active }
        },
        agentSetupHost: providerSignInHost,
        agentSetupProvider: chatSummaryContext.provider
      )
      .id("chat-streaming-status")
      .frame(maxWidth: .infinity, alignment: .leading)
    }
  }

  /// The composer's context meter (desktop `ContextUsageDial`). Recomputed
  /// only when the engine's `usageRevision` moves (a `tokens`, `done` or
  /// compaction row), never per streamed delta.
  var composerContextMeter: WorkComposerContextMeterModel? {
    guard let usage = contextUsageViewModelCache.value(
      sessionId: session.id,
      transcript: transcript,
      transcriptRenderSignature: frame?.usageRevision ?? 0,
      provider: chatSummaryContext.provider,
      fallbackContextWindow: chatSummaryContext.contextWindowFallback
    ) else { return nil }
    let compact = workResolveContextCompactControl(
      provider: chatSummaryContext.provider,
      usageState: usage.state,
      canSend: canSendMessages,
      pendingInput: hasPendingInputGate,
      turnBusy: sending || sendingSnapshot || actionInFlight || isStreamingTurn || sessionStatus == "active",
      compactAvailableOnChat: chatSummaryContext.manualCompactAvailable
    )
    return WorkComposerContextMeterModel(
      usage: usage,
      modelLabel: chatSummaryContext.modelLabel,
      compact: compact,
      sessionId: session.id
    )
  }

  var composerCompactFirstOffer: WorkCompactFirstOffer? {
    // The CTO never offers: its brain moves it to a fresh thread on its own.
    guard ctoLive == nil,
          chatSummaryContext.compactFirstSupported, chatSummaryContext.compactionIdleMode != "never",
          // OpenCode only offers `/compact` when its server lists the command.
          !workManualCompactDependsOnChat(chatSummaryContext.provider) || chatSummaryContext.manualCompactAvailable,
          !hasPendingInputGate, !isStreamingTurn, sessionStatus != "active",
          // A queued message is about to send on its own; the offer would only flash.
          pendingSteers.isEmpty,
          let usage = composerContextMeter?.usage, usage.state == .measured, usage.isContextSnapshot,
          let context = usage.usedTokens, context >= chatSummaryContext.compactFirstMinTokens else { return nil }
    let current = transcript.suffix(from: transcript.lastIndex(where: { $0.event.startsNewProviderContext }) ?? transcript.startIndex)
    guard let lastDoneIndex = current.lastIndex(where: { if case .done = $0.event { return true }; return false }),
          let ended = workParsedDate(current[lastDoneIndex].timestamp) else { return nil }
    let post = current.reversed().lazy.compactMap { entry -> Int? in
      guard case .contextCompact(let summary, false, let tokens, _, _) = entry.event,
            !workCompactSummaryHeader(summary).contains("state:failed") else { return nil }
      return tokens
    }.first
    // A `since` older than the last turn's start is from an earlier turn (the
    // summary has not caught up); that turn restarted the cache, so its end is nearer.
    // The start of the turn that `lastDoneIndex` ended, as desktop's `lastFinishedTurnMs`.
    let started = current[..<lastDoneIndex].last(where: { if case .status("started", _, _) = $0.event { return true }; return false })
      .flatMap { workParsedDate($0.timestamp) }
    var since = chatSummaryContext.provider == "claude" ? (chatSummaryContext.promptCacheSince ?? ended) : ended
    if let started, since < started { since = ended }
    return WorkCompactFirstOffer(endedAt: since, contextTokens: context, estimatedPostTokens: post ?? max(5_000, Int(Double(context) * 0.02)), mode: chatSummaryContext.compactionIdleMode, idleSeconds: chatSummaryContext.compactFirstIdleSeconds)
  }

  /// The chat's goal for the composer chip: the transcript's live Claude goal
  /// wins over the summary's, and a Codex chat reads its `thread/goal`.
  var composerGoal: WorkChatGoalModel? {
    let claude: AgentChatClaudeGoal? = frame.map(\.claudeGoal) ?? chatSummaryContext.claudeGoal
    let shared: ChatGoal? = frame.map(\.chatGoal) ?? chatSummaryContext.chatGoal
    return workChatGoalModel(
      provider: chatSummaryContext.provider,
      claudeGoal: claude,
      codexGoal: chatSummaryContext.codexGoal,
      chatGoal: shared
    )
  }

  /// The goal chip's controls per engine: Claude's `/goal` message, Codex's
  /// `thread/goal` actions, or the shared `chat.*Goal` actions gated by the
  /// provider's goal row.
  func goalEditAction(_ goal: WorkChatGoalModel) -> ((String) -> Void)? {
    switch goal.provider {
    case .claude: return { condition in sendClaudeGoalCommand(condition) }
    case .codex: return onSetCodexGoal
    case .chat: return goal.controls?.edit == true ? onEditChatGoal : nil
    }
  }

  func goalClearAction(_ goal: WorkChatGoalModel) -> (() -> Void)? {
    switch goal.provider {
    case .claude: return { sendClaudeGoalCommand("clear") }
    case .codex: return onClearCodexGoal
    case .chat: return goal.controls?.clear == true ? onClearChatGoal : nil
    }
  }

  func goalPauseAction(_ goal: WorkChatGoalModel) -> ((Bool) -> Void)? {
    switch goal.provider {
    case .claude: return nil
    case .codex: return onSetCodexGoalPaused
    case .chat: return goal.controls?.pauseResume == true ? onSetChatGoalPaused : nil
    }
  }

  /// Marking the goal reached or blocked by hand: Codex's `markOutcome` only.
  func goalOutcomeAction(_ goal: WorkChatGoalModel) -> ((String) -> Void)? {
    goal.provider == .codex ? onMarkCodexGoalOutcome : nil
  }

  /// Claude's goal lives in its own `/goal` command, sent like a typed one
  /// between turns (desktop `sendClaudeGoalCommand`).
  func sendClaudeGoalCommand(_ argument: String) {
    Task { @MainActor in
      if await !onSend("/goal \(argument)", [], .queue), $errorMessage.wrappedValue == nil {
        $errorMessage.wrappedValue = "Couldn't send the goal change to the chat."
      }
    }
  }

  /// After a move the work lives on the other machine, so a send here asks
  /// where it goes: "Continue on <machine>" copies the message and opens that
  /// chat; "Work here instead" records `resumedHere` (acknowledge) and sends
  /// here, after which sends go straight through.
  var crossMachineSendGate: (@MainActor (String) async -> Bool)? {
    let record = chatSummaryContext.crossMachineHandoff
    guard let actions = crossMachineHandoffActions,
          let record,
          workCrossMachineHandoffNeedsSendConfirmation(record)
    else { return nil }
    let gate = handoffSendGate
    let branch = lanes.first { $0.id == session.laneId }?.branchRef
      .replacingOccurrences(of: "refs/heads/", with: "")
    let machine = record.sendsElsewhere?.targetMachineName ?? record.machineLabel
    return { text in
      switch await gate.ask(machine: machine, branch: branch) {
      case .workHere:
        // Sending here proceeds only once "working here" is recorded.
        return await actions.acknowledge()
      case .continueThere:
        // This phone can't send to a chat on another machine from here, so
        // the words travel by clipboard into the chat that opens; the draft
        // stays put too.
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty { UIPasteboard.general.string = trimmed }
        actions.open()
        return false
      case .cancel:
        return false
      }
    }
  }

  // Sign-in can grow from one button to account instructions, a QR code
  // and a text field. Keep those reachable on a short display or at large type.
  private func signInPanel<Content: View>(@ViewBuilder content: () -> Content) -> some View {
    WorkPendingInputHeightBoundedCard(maxHeight: pendingInputMaxHeight) {
      content()
        .background(ADEKit.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .padding(1)
    }
    .frame(maxWidth: workChatBodyWidth)
  }

  /// The prompt box's callbacks for this pass (see `WorkChatComposerActions`).
  private func refreshComposerActions() {
    let actions = composerDraftRef.actions
    guard actions.isOnScreen else { return }
    actions.compactContext = { [onSend, $errorMessage] in
      Task { @MainActor in
        // Most send failures set their own message; the rest (a send
        // already in flight) would otherwise fail silently.
        if await !onSend("/compact", [], .queue), $errorMessage.wrappedValue == nil {
          $errorMessage.wrappedValue = "Couldn’t start compacting. Try again."
        }
      }
    }
    actions.interrupt = { mode in
      await runSessionAction {
        await interruptOrTakeBackCloudHeld(mode)
      }
    }
    actions.openModelPicker = openModelPicker
    actions.openModelPickerForTagging = { range in
      modelPickerRequest = ModelPickerRequest(initialMode: .tag, tagReplaceRange: range)
    }
    actions.selectRuntimeMode = { mode in
      runComposerSettingMutation {
        await onSelectRuntimeMode(mode)
      }
    }
    actions.prefetchAgent = providerSignInHost.map { host in
      { provider in Task { _ = await workPinnedToolStatus(provider: provider, host: host, picked: true) } }
    }
    actions.send = onSend
    actions.sendWithCompaction = onSendWithCompaction
    actions.sendStarts = { transcriptScroller.sendStarts() }
    actions.sent = {
      transcriptScroller.messageAccepted(animated: !reduceMotion)
    }
    actions.sendGate = crossMachineSendGate
  }

  /// Notices, pending input, and the composer share the same bottom stack.
  private var composerStack: some View {
    let queueRecovery = workAvailableQueueRecovery(from: transcript)
    let budget = pendingCardBudget
    refreshComposerActions()
    return VStack(spacing: 10) {
      // The redundant ENDED/RUNNING status pill row has been retired. Chat
      // lifecycle controls live outside the composer; this space is reserved
      // for pending input and send feedback.
      if let goal = composerGoal {
        WorkChatGoalChip(
          goal: goal,
          turnActive: sessionStatus == "active" || isStreamingTurn,
          onEdit: goalEditAction(goal),
          onClear: goalClearAction(goal),
          onSetPaused: goalPauseAction(goal),
          onMarkOutcome: goalOutcomeAction(goal)
        )
        .workChatGlass(in: Capsule(style: .continuous))
        .frame(maxWidth: .infinity, alignment: .leading)
      }

      if !pendingSteers.isEmpty {
        WorkQueuedSteerStrip(
          steers: pendingSteers,
          drafts: $steerEditDrafts,
          busy: actionInFlight,
          isLive: isLive,
          capability: stagedSteerCapability,
          turnActive: sessionStatus == "active",
          onCancel: { steerId in
            await runSessionAction {
              await onCancelSteer(steerId)
              steerEditDrafts.removeValue(forKey: steerId)
            }
          },
          onSaveEdit: { steerId, text in
            await runSessionAction {
              await onEditSteer(steerId, text)
              steerEditDrafts.removeValue(forKey: steerId)
            }
          },
          onDispatchInline: onDispatchSteerInline.map { dispatch in
            { steerId in
              await runSessionAction {
                await dispatch(steerId)
                steerEditDrafts.removeValue(forKey: steerId)
                transcriptScroller.scrollToLatest(animated: !reduceMotion, reason: "steer-dispatched")
                unreadBelowCount = 0
              }
            }
          },
          onDispatchInterrupt: onDispatchSteerInterrupt.map { dispatch in
            { steerId in
              await runSessionAction {
                await dispatch(steerId)
                steerEditDrafts.removeValue(forKey: steerId)
                transcriptScroller.scrollToLatest(animated: !reduceMotion, reason: "steer-dispatched")
                unreadBelowCount = 0
              }
            }
          },
          onMove: onMoveSteer.map { move in
            { steerId, toIndex in
              await runSessionAction { await move(steerId, toIndex) }
            }
          }
        )
      }

      if let composerBlockedNotice {
        blockedNotice(composerBlockedNotice, maxHeight: budget.noticeMaxHeight)
      }

      consolidatedPendingStripSection

      if let recovery = queueRecovery,
         let onRestoreCancelledQueue {
        WorkQueueRecoveryBanner(
          recovery: recovery,
          restoring: actionInFlight,
          enabled: !hostUnreachable && !actionInFlight,
          onRestore: {
            await runSessionAction {
              await onRestoreCancelledQueue(recovery.recoveryId)
            }
          }
        )
        .workChatGlass(in: RoundedRectangle(cornerRadius: 10, style: .continuous))
      }

      if let usageLimitResume = chatSummaryContext.usageLimitResume {
        WorkUsageLimitResumePill(
          model: usageLimitResume,
          enabled: !hostUnreachable && !actionInFlight,
          onResumeNow: onResumeUsageLimitNow.map { resume in
            { await runSessionAction { await resume() } }
          },
          onContinueOnAccount: onContinueUsageLimitOnAlternate.map { continueOnAccount in
            { await runSessionAction { await continueOnAccount() } }
          },
          onFork: onForkChatInLane.map { fork in
            { await runSessionAction { await fork() } }
          },
          onSetAutoContinue: onSetUsageLimitAutoContinue.map { set in
            { enabled in await runSessionAction { await set(enabled) } }
          }
        )
        .workChatGlass(in: RoundedRectangle(cornerRadius: 12, style: .continuous))
      }

      if let record = chatSummaryContext.crossMachineHandoff,
         let model = workCrossMachineHandoffCardModel(record) {
        WorkCrossMachineHandoffCard(
          record: record,
          model: model,
          enabled: !hostUnreachable,
          actions: crossMachineHandoffActions
        )
        .workChatGlass(in: RoundedRectangle(cornerRadius: 12, style: .continuous))
      }

      if let approval = chatSummaryContext.crossMachineBatchApproval, !approval.batchId.isEmpty {
        WorkCrossMachineBatchMoveApprovalBanner(
          approval: approval,
          enabled: !hostUnreachable,
          actions: crossMachineBatchMoveApprovalActions
        )
        .workChatGlass(in: RoundedRectangle(cornerRadius: 12, style: .continuous))
      }

      if chatSummaryContext.spawnKind == .subagent,
         let parentId = chatSummaryContext.orchestrationParentSessionId,
         !parentId.isEmpty,
         chatSummaryContext.orchestrationParentReachable != false,
         chatSummaryContext.subagentTakeoverPromptShownAt == nil,
         onTakeOverSubagent != nil || onKeepReportingSubagent != nil {
        WorkSubagentTakeoverBanner(
          parentTitle: chatSummaryContext.parentTitle,
          parentBotId: chatSummaryContext.parentBotId,
          takeOverEnabled: onTakeOverSubagent != nil && !actionInFlight && !hostUnreachable,
          keepReportingEnabled: onKeepReportingSubagent != nil && !actionInFlight && !hostUnreachable,
          onTakeOver: {
            guard let onTakeOverSubagent else { return }
            await runSessionAction { await onTakeOverSubagent() }
          },
          onKeepReporting: {
            guard let onKeepReportingSubagent else { return }
            await runSessionAction { await onKeepReportingSubagent() }
          }
        )
      }

      if ctoLive != nil {
        // The CTO's children that need the person ("Waiting on you").
        CtoWaitingOnYouSlot(open: ctoNeedsOpen)
      }

      if showsFloatingCloudErrorBanner, let errorText = errorMessageSnapshot {
        floatingCloudErrorBanner(errorText)
      }

      if let leadPromotion, let onMakeLead {
        WorkLeadPromotionCard(
          sessionId: session.id,
          offer: leadPromotion,
          enabled: !hostUnreachable,
          onMakeLead: onMakeLead
        )
        // `SavedSetting` keeps the key it was built with.
        .id(session.id)
      }

      openCodeKeyCard

      let collapseEmptyRow = budget.collapseEmptyRow || (hasPendingInputGate && composerPillRowEmpty)
      let sharesRow = !collapseEmptyRow && leadStatusSharesPillRow
      if !sharesRow { leadWorkingFooter }

      composerControls(collapseEmptyRow: collapseEmptyRow, leadStatusInRow: sharesRow)
        // Here, not on the status: that moves between two rows, and a move is no new request.
        .onChange(of: leadSpokenRequest, initial: true) { _, request in
          if let request { AccessibilityNotification.Announcement(request).post() }
        }
    }
  }

  private func composerControls(collapseEmptyRow: Bool, leadStatusInRow: Bool) -> some View {
    VStack(spacing: collapseEmptyRow ? 0 : 10) {
      composerPillRow(leadStatusInRow: leadStatusInRow)
        // What a waiting thread asks takes a second line, so a shared row can grow.
        .frame(minHeight: collapseEmptyRow ? 0 : workChatComposerChipRowHeight)
        .frame(height: leadStatusInRow ? nil : collapseEmptyRow ? 0 : workChatComposerChipRowHeight)
        // Always the full width, whatever is in the row: the row's layout reads it.
        .frame(maxWidth: .infinity, alignment: .leading)
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { composerRowWidth = $0 }
        .onReceive(activeLivePillStore.objectWillChange.receive(on: RunLoop.main)) { _ in syncNowLivePillShown() }
        .onAppear(perform: syncNowLivePillShown)

      if let signIn = shownProviderSignIn {
        // The chat's agent is signed out on its machine: the sign-in card
        // takes the composer's place until the machine reads the login back.
        signInPanel {
          WorkProviderSignInCard(
            provider: chatSummaryContext.provider,
            machineName: providerSignInMachineName,
            host: providerSignInHost,
            instanceId: providerSignInInstanceId,
            cloudInstanceId: providerSignInCloudInstanceId,
            keyPlace: .init(
              name: providerSignInMachineName,
              scopeKey: providerSignInIsAdeCloud ? IntegrationWhereScope.cloudKey : pickerHostKey,
              isCloud: providerSignInIsAdeCloud
            ),
            reason: signIn.reason,
            onSignedIn: {
              dismissedSignInFailureId = signIn.key
              if let key = providerSignInCardKey, let host = providerSignInHost {
                providerLoginAnswer = WorkProviderLoginAnswer(cardKey: key, signedOut: false)
                WorkSignedOutAgents.record(chatSummaryContext.provider, signedOut: false, on: host)
              }
              // Nothing was sent before a no-login card, so nothing sends again.
              if signIn.reason == .failedTurn { resendAfterSignIn() }
            },
            onDismiss: { dismissedSignInFailureId = signIn.key },
            onUseFreeModel: signInFreeModelId.map { modelId in
              { useFreeModelFromSignIn(modelId, signIn: signIn) }
            }
          )
        }
        .id(signIn.key)
      } else {
        VStack(spacing: 0) {
          // An ADE Cloud / Cloud iPhone / Free Models / routed chat's sponsored card docked above the prompt box; takes no room otherwise.
          WorkSponsoredDockSlot(
            instanceId: sponsoredChatInstanceId,
            sessionId: session.id,
            turnActive: showsStreamingStatus,
            waitingOnPerson: !pendingInputs.isEmpty,
            turn: sponsoredSlotTurn,
            slot: sponsoredSlot,
            freeModels: sponsoredChatFreeModels,
            holdsPhone: sponsoredChatHoldsPhone,
            chatTitle: sponsoredChatTitle,
            thread: thread,
            sentTurn: sponsoredSentTurn
          )
          // An ADE Free Models chat whose account is locked or throttled: one calm line.
          if let freeModels = sponsoredChatFreeModels {
            WorkFreeModelsChatNotice(state: freeModels)
          }
          if let adsOffModelId {
            WorkFreeModelsAdsOffCard(
              modelId: adsOffModelId,
              disabled: sendingSnapshot,
              onTurnAdsOn: { turnFreeModelAdsOn(then: composerDraftRef.actions.resendStopped) },
              onUseZen: openModelPicker == nil ? nil : { useOpenCodeZen() },
              onOtherModels: openModelPicker
            )
            .padding(.bottom, 8)
          }
          WorkChatComposerCard(
            draftRef: composerDraftRef,
            sync: composerSync,
            chatSummary: chatSummaryContext,
            contextMeter: composerContextMeter,
            compactFirstOffer: composerCompactFirstOffer,
            compactFirstChoice: $compactFirstChoice,
            sessionId: session.id,
            isPersonalChat: isPersonalChat,
            laneId: session.laneId,
            dictationTargetId: "work-chat:\(session.id)",
            composerPlaceholder: composerPlaceholderText,
            canCompose: canCompose,
            canSend: canSend && !composerSettingMutationInFlight,
            attachmentsAvailable: attachmentsAvailable,
            // A chat on a sleeping ADE Cloud computer takes files too: they go
            // to the account with the held message.
            canUploadAttachments: (isLive && attachmentsAvailable)
              || syncServiceReference.service?.chatSendsThroughCloudAccount(sessionId: session.id) == true,
            sending: sending && !sendWillQueue,
            settingsMutationInFlight: composerSettingMutationInFlight,
            codexFastModeOverride: pendingCodexFastMode,
            composerDraftRestore: composerDraftRestore,
            draftPersistenceKey: WorkComposerDraftStore.chatKey(sessionId: session.id),
            liveRedirectOnlySends: liveRedirectOnlySends,
            // Show Stop while a live turn has current transcript activity. The
            // broader live hint can lag after `done`; this stricter gate keeps the
            // composer from showing Stop after the completed-turn separator appears.
            showInterrupt: shouldShowInterruptControl || cloudHeldStartingOnly,
            activeSendModesAvailable: activeSendModesAvailable,
            queueAwareStopAvailable: queueAwareStopAvailable,
            interruptInFlight: actionInFlight,
            canOpenModelPicker: openModelPicker != nil,
            canSelectRuntimeMode: chatSummaryContext.isAvailable
              && !chatSummaryContext.isSideChat
              && !(isPersonalChat && !personalSessionUpdatesAvailable),
            hasSendableThreadComments: hasSendableThreadComments,
            hostHasProviderProfiles: hostHasProviderProfiles,
            adsOff: adsOffModelId != nil
          )
          .equatable()
          .environment(\.workMentionDestination, WorkMentionDestination.chat(
            sync: syncServiceReference.service, host: providerSignInHost, sessionId: session.id,
            project: modelPickerCatalogProject, personal: isPersonalChat || modelPickerUsesPersonalScope,
            cloudCatalog: modelPickerCloudCatalog
          ))
          .workComposerHidden(hasPendingInputGate)
          .onChange(of: hasPendingInputGate) { _, hidden in
            if hidden { composerDraftRef.state?.isFocused = false }
          }
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height in
          guard !hasPendingInputGate, height > 0, abs(composerBaseHeight - height) > 0.5 else { return }
          adeWithoutAnimation { composerBaseHeight = height }
        }
      }
    }
  }

  @ViewBuilder
  var composerInset: some View {
    if isRetiredCursorChat {
      VStack(spacing: 8) {
        Text("This chat is read-only.").font(.subheadline).foregroundStyle(.secondary)
        if let fork = onForkChatInLane {
          Button("Continue in Grok Build") { Task { await fork() } }
            .buttonStyle(.bordered)
        }
      }
      .frame(maxWidth: .infinity)
      .padding(.vertical, 12)
    } else {
      activeComposerInset
    }
  }

  private var activeComposerInset: some View {
    composerStack
    .padding(.horizontal, compactComposer ? 12 : 16)
    // CTO thread only (no-op elsewhere): keeps "Waiting on you" fresh.
    .ctoNeedsFeed(
      sessionId: session.id,
      turnActive: isStreamingTurn,
      eventToken: transcript.count,
      open: ctoNeedsOpen,
      shown: $ctoNeedsShown
    )
    // Whether the sign-in card stands in for the composer before a send.
    .task(id: providerSignInStatusKey) {
      await refreshProviderSignedOutBeforeSend()
    }
    .task(id: signInFreeModelOfferKey) {
      await refreshSignInFreeModelOffer()
    }
    // Applied: the same change held again later shows its chip again.
    .task(id: "\(session.id):\(chatSummaryContext.isAvailable && chatSummaryContext.pendingSettings == nil)") {
      guard chatSummaryContext.isAvailable, chatSummaryContext.pendingSettings == nil else { return }
      WorkHiddenPendingSettings.forget(sessionId: session.id)
    }
    .task(id: compactFirstOfferExpiryKey) {
      guard let offer = compactFirstOfferExpiryKey else { return }
      let expiresAt = offer.endedAt.addingTimeInterval(offer.idleSeconds)
      while !Task.isCancelled {
        let remaining = expiresAt.timeIntervalSinceNow
        if remaining <= 0 {
          compactFirstExpiryTick &+= 1
          return
        }
        try? await Task.sleep(for: .seconds(min(remaining, 60)))
      }
    }
    .onAppear {
      composerDraftRef.actions.appear()
      refreshComposerActions()
    }
    .onDisappear { composerDraftRef.actions.disappear() }
    // A prompt left open when the chat goes away would strand its send
    // forever; answer it for the person.
    .onDisappear { handoffSendGate.answer(.cancel) }
    .onChange(of: composerBlockedNotice) { _, notice in
      if notice == nil { blockedNoticeHeight = 0 }
    }
    .onChange(of: session.id) { _, _ in handleSessionIdChange() }
    .workHandoffSendAlert(handoffSendGate)
  }

  /// The transcript.
  ///
  /// A `UICollectionView` behind `WorkChatTranscriptCollectionView`, not a
  /// `ScrollView` + `LazyVStack`: UIKit compensates its own content offset
  /// when a cell self-sizes away from its estimate, so a row re-measuring
  /// above the viewport does not move the row the reader is looking at.
  /// The chat's proof, for `ade-proof://` citations in its answers.
  private var proofCitationContext: WorkProofCitationContext {
    WorkProofCitationContext(
      artifactsById: citableArtifactsById,
      lookup: { [syncServiceReference, citedProofArtifacts, sessionId = session.id] id in
        citedProofArtifacts[id]
          ?? syncServiceReference.service?.cachedOwnerProofArtifact(sessionId: sessionId, artifactId: id)
          ?? syncServiceReference.service?.proofOwnerElsewhere(sessionId: sessionId, artifactId: id)?.artifact
      },
      content: artifactContent,
      load: onLoadArtifact,
      resolveMissing: onResolveMissingProof,
      savedProof: { [syncServiceReference, sessionId = session.id] id, fresh in
        await syncServiceReference.service?.savedCloudChatProof(sessionId: sessionId, artifactId: id, fresh: fresh)
      },
      helperProof: { [syncServiceReference, sessionId = session.id] id, fresh in
        await syncServiceReference.service?.helperCloudChatProof(sessionId: sessionId, artifactId: id, fresh: fresh)
      },
      wakeComputer: { [syncServiceReference, sessionId = session.id] in
        await syncServiceReference.service?.wakeSavedCloudChatComputer(sessionId: sessionId, reason: .userButton)
      },
      // Live and reachable: a link that drops turns this false, and the citations ask the account again.
      linkLive: isLive,
      boxes: thread.proofBoxes,
      metadataError: artifactRefreshError,
      missingErrors: missingProofErrors,
      ownerKey: proofOwnerKey,
      retryGeneration: proofRetryGeneration
    )
  }

  private var nextCiCardRest: Date? {
    _ = ciCardRestTick
    return workNextCiCardRest(in: visibleTimelineRenderEntries, computerAtRest: cloudComputerAtRest)
  }

  @ViewBuilder
  private var transcriptView: some View {
    // Read before the rows: a card that rests between the two is then drawn
    // twice, never missed.
    let cardRestsAt = nextCiCardRest
    WorkChatTranscriptCollectionView(
      thread: thread,
      rows: transcriptRows,
      contentRevision: transcriptContentRevision,
      interactionRevision: transcriptInteractionRevision,
      catchUpCount: frame?.catchUpCount ?? 0,
      topInset: transcriptTopInset,
      topFadeSolidEnd: transcriptTopFadeSolidEnd,
      bottomInset: transcriptBottomInset,
      scroller: transcriptScroller,
      rowContent: { requested in
        // A layout pass can dequeue a cell after the thread published a new
        // frame but before `apply` has the rows for it, so the row's index may
        // point at another entry by now (a prepend, a fold). Resolve by id;
        // nil (the row is gone) draws nothing and is reconfigured by the
        // next apply rather than measured into the height cache.
        sceneBridge.sessionId = session.id
        sceneBridge.canReply = canComposeMessages
        sceneBridge.timeline = { [thread] in thread.untrackedFrame?.snapshot.timeline ?? [] }
        var row = requested
        if case .entry(let index) = requested.kind {
          let entries = visibleTimelineRenderEntries
          if index >= entries.count || entries[index].id != requested.id {
            guard let actual = entries.firstIndex(where: { $0.id == requested.id }) else {
              return nil
            }
            row = WorkChatTranscriptRow(
              id: requested.id,
              kind: .entry(index: actual),
              revision: requested.revision
            )
          }
        }
        return AnyView(
          transcriptRowView(row)
            // Cells read SyncService through this non-observing reference, so
            // a publish never re-renders a cell mid-scroll. The object is still
            // injected, but only for sheets a cell presents (the attachment
            // preview); no view inside a cell declares `@EnvironmentObject`.
            .environment(\.workSyncService, WorkSyncServiceReference(syncServiceReference.service))
            .modifier(WorkOptionalSyncServiceObject(service: syncServiceReference.service))
            .environment(\.workOutputViewer, outputViewer)
            .environment(\.workMessageTextSelection, textSelection)
            .environment(\.workSkillInstructions, skillInstructions)
            .environment(\.workTeamBoardSessionId, session.id)
            .environment(\.workTeamBoard, teamBoard)
            .environment(\.workProofCitations, proofCitationContext)
            .environment(\.workSceneBridge, sceneBridge)
            .environment(\.workHeldTools, heldTools)
            .environment(\.workChatAccentHexOverride, ctoLive.map { CtoResolvedLook($0.look).hex })
            .environment(\.workCtoDisplayName, ctoLive?.name)
            .environment(\.workAssistantReactions, assistantReactionContext)
            .environment(\.workReplyJump, replyJumpContext)
            .modifier(
              WorkChatTranscriptEnvironmentModifier(
                provider: chatSummaryContext.provider,
                modelId: transcriptModelId,
                modelLabel: transcriptModelLabel,
                laneId: session.laneId,
                requestedCwd: chatSummaryContext.requestedCwd,
                isPersonalChat: isPersonalChat,
                sessionId: session.id
              )
            )
        )
      },
      onFollowChange: { following in
        guard isNearBottom != following else { return }
        isNearBottom = following
      },
      onGeometryChange: { geometry in
        handleTranscriptGeometry(geometry)
      },
      onViewportChange: { size in
        if size.height > 0, abs(scrollViewportHeight - size.height) > 1 {
          // Never part of an animation that is running: the empty chat's row
          // is as tall as this, and would drift to its place.
          adeWithoutAnimation { scrollViewportHeight = size.height }
          ChatThreadModel.lastViewportHeight = size.height
        }
        if size.width > 0, abs(thread.overlays.viewportWidth - size.width) > 1 {
          thread.updateOverlays { $0.viewportWidth = size.width }
        }
      },
      onRowsApplied: { _ in
        ChatThreadSignposts.noteRowsOnScreen(
          sessionId: session.id,
          hasTimelineRows: visibleTranscriptRowCount > 0
        )
      },
      onMissedRowsBelow: { unreadBelowCount = max(unreadBelowCount, $0) }
    )
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    // One sleep to that moment, and none without a live card. It repeats only
    // when the clock was set back meanwhile.
    .task(id: cardRestsAt) {
      guard let cardRestsAt else { return }
      while cardRestsAt.timeIntervalSinceNow > 0 {
        do { try await Task.sleep(for: .seconds(cardRestsAt.timeIntervalSinceNow)) } catch { return }
      }
      ciCardRestTick &+= 1
    }
  }

  /// Product-level reactions to where the reader is. Never decides a scroll
  /// write — that authority belongs to the follow latch inside the collection
  /// view, and to the one function there that performs them.
  @MainActor
  private func handleTranscriptGeometry(_ geometry: WorkChatTranscriptGeometry) {
    continueAutomaticOlderHistoryIfNeeded(
      distanceFromBottom: geometry.distanceFromBottom,
      contentFitsViewport: geometry.contentFitsViewport
    )
    requestOlderHistoryIfScrolledNearTop(geometry)
    prefillShortTranscriptIfNeeded(geometry)
    if sponsoredChatShowsCards {
      sponsoredSlot.update(
        distanceFromBottom: geometry.distanceFromBottom,
        // Below the card: its cell's bottom margin, then the gutter cell with both of its margins.
        tail: tailGutterHeight + WorkChatTranscriptController.rowSpacing * 1.5,
        visibleHeight: transcriptVisibleHeight
      )
      // The end of the reply an inline line goes at: its row's bottom, less the cell's margin.
      let inlineBelow = sponsoredSlot.inlineHost.flatMap { transcriptScroller.contentBelowRow(id: $0.rowId) }
      sponsoredSlot.updateInline(
        distanceFromBottom: geometry.distanceFromBottom,
        below: inlineBelow.map { $0 + WorkChatTranscriptController.rowSpacing / 2 },
        visibleHeight: transcriptVisibleHeight
      )
    }
  }

  /// The thread's width. A Work chat uses the whole column on every device;
  /// the CTO chat (the one carrying `ctoLive`) and personal chats keep their
  /// reading width, as the CTO's other pages do.
  private var chatColumnMaxWidth: CGFloat {
    ctoLive == nil && !isPersonalChat ? .infinity : workChatReadableWidth
  }

  /// Layout half of the chat column (structure + geometry preferences).
  /// Split from `body` so the type-checker sees bounded expressions; the
  /// behavior chain (onChange/sheet/task) stays in `body`.
  ///
  /// The thread is the whole surface and every control floats on top of it:
  /// the transcript runs under the glass header (it ignores the top safe area,
  /// which the header's inset is part of) and under the composer, and gets the
  /// covered bands back as content insets measured from the real chrome — so
  /// the first and last messages can still scroll fully clear.
  @ViewBuilder
  fileprivate var chatColumn: some View {
    // Only the safe-area-respecting base sets the column size. Neither a tall
    // prompt nor the edge-to-edge transcript can enlarge its own budget.
    Color.clear.frame(maxWidth: .infinity, maxHeight: .infinity)
    .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height in
      guard abs(chatContainerHeight - height) > 0.5 else { return }
      adeWithoutAnimation { chatContainerHeight = height }
    }
    .overlay {
      transcriptView
        // Keyboard included: the transcript always spans the screen, and the
        // keyboard (like the composer) is just more bottom inset. A keyboard
        // show/hide is then an inset change, which the transcript makes in the
        // keyboard's own animation (see `setContentInsets`).
        // In the Duo's wide column the header is the rail's glass title
        // capsule, and the thread scrolls under it the same way.
        .ignoresSafeArea(edges: [.top, .bottom])
        // The Work chat takes the whole column; the CTO keeps a reading width.
        .frame(maxWidth: chatColumnMaxWidth)
        .frame(maxWidth: .infinity)
        // The proxy reports the layout frame; the bands the transcript was
        // allowed to grow into (header + status bar above, home indicator or
        // keyboard below) come back as its safe-area insets.
        .onGeometryChange(for: CGRect.self) { proxy in
          proxy.frame(in: .named(workChatColumnCoordinateSpace))
        } action: { frame in
          if !workChatRectsNearlyEqual(transcriptFrameInColumn, frame) {
            transcriptFrameInColumn = frame
          }
        }
        .onGeometryChange(for: EdgeInsets.self) { proxy in
          proxy.safeAreaInsets
        } action: { insets in
          if abs(insets.top - transcriptSafeInsets.top) > 0.5
            || abs(insets.bottom - transcriptSafeInsets.bottom) > 0.5 {
            transcriptSafeInsets = insets
          }
        }
    }
    .overlay(alignment: .bottom) {
      bottomChrome
        .frame(maxWidth: chatColumnMaxWidth)
        .onGeometryChange(for: CGFloat.self) { proxy in
          proxy.frame(in: .named(workChatColumnCoordinateSpace)).minY
        } action: { minY in
          if abs(bottomChromeMinY - minY) > 0.5 {
            bottomChromeMinY = minY
          }
        }
    }
    .overlay(alignment: .top) {
      if let ctoLive {
        // The CTO thread's digest ("1 needs you · 2 working"), right under the
        // header; the thread's top inset makes room for it.
        CtoDigestSlot(
          live: ctoLive,
          open: ctoNeedsOpen,
          onToggle: { withAnimation(reduceMotion ? nil : .snappy(duration: 0.2)) { ctoNeedsOpen.toggle() } },
          shown: $ctoDigestShown
        )
        // The thread's own leading edge.
        .padding(.horizontal, 16)
        .frame(maxWidth: chatColumnMaxWidth, alignment: .leading)
        .padding(.top, max(0, transcriptHeaderInset - transcriptSafeInsets.top - 2))
      }
    }
    .coordinateSpace(.named(workChatColumnCoordinateSpace))
    .background(workChatCanvasBackground.ignoresSafeArea())
    .adeNavigationGlass()
    #if DEBUG
    .task { await benchScrollBackIfRequested() }
    .onChange(of: transcriptBottomInset) { _, inset in
      WorkChatScrollTrace.note(
        "chrome insets top=\(Int(transcriptTopInset)) bottom=\(Int(inset)) safeTop=\(Int(transcriptSafeInsets.top)) safeBottom=\(Int(transcriptSafeInsets.bottom)) chromeMinY=\(Int(bottomChromeMinY))"
      )
    }
    #endif
  }

  #if DEBUG
  /// Scroll-bench fixture: `-adeBenchScrollBack <n>` drags the reader about
  /// n×80pt up from the tail once the opening pin has settled, so the
  /// "not following" chrome (the jump-to-latest button) can be captured.
  @MainActor
  private func benchScrollBackIfRequested() async {
    let arguments = ProcessInfo.processInfo.arguments
    guard let index = arguments.firstIndex(of: "-adeBenchScrollBack"),
          arguments.index(after: index) < arguments.endIndex,
          let rowsBack = Int(arguments[arguments.index(after: index)]) else { return }
    try? await Task.sleep(for: .milliseconds(3000))
    transcriptScroller.benchSimulateUserScroll(by: CGFloat(rowsBack) * 80)
  }
  #endif

  /// Everything that floats over the bottom of the thread: the composer
  /// stack, whose last rows are the pill row (with the jump-to-latest button
  /// at its trailing end) and the prompt box.
  private var bottomChrome: some View {
    WorkChatSessionComposerPart(view: { self })
      .fixedSize(horizontal: false, vertical: true)
      .padding(.bottom, workChatComposerBottomGap)
      .padding(.leading, duoComposerLeadingInset)
      // Held landscape on the Duo, the prompt box's bottom lines up with the
      // bottom of the edge bar's last capsule.
      .duoEdgeBarAlignedBottom(contentBottomPadding: workChatComposerBottomGap)
      // The closed outer display's rail: the same line, from the window's
      // bottom edge rather than the home indicator's safe area.
      .padding(.bottom, compactRailAligned ? DuoEdgeBar.bottomInset - workChatComposerBottomGap : 0)
      .ignoresSafeArea(.container, edges: compactRailAligned ? .bottom : [])
      // A soft scroll edge under the floating chrome: the thread fades out
      // above the pills and is gone behind and below the prompt box, instead
      // of reading through the glass (no slab, no hard line).
      .background(alignment: .bottom) {
        LinearGradient(
          stops: [
            .init(color: workChatCanvasBackground.opacity(0), location: 0),
            .init(color: workChatCanvasBackground.opacity(0.82), location: 0.3),
            .init(color: workChatCanvasBackground, location: 0.6),
          ],
          startPoint: .top,
          endPoint: .bottom
        )
        .padding(.top, -28)
        .ignoresSafeArea(.container, edges: .bottom)
        .allowsHitTesting(false)
      }
  }

  private var compactRailAligned: Bool {
    workCompactEdgeRail && !composerDuoLayout.hasEdgeBar
  }

  var jumpToLatestVisible: Bool {
    guard visibleTranscriptRowCount > 0 else { return false }
    // Before this view took over the chat's scroll state, the chat knows.
    let isAboveTail = scrollStateSessionId == session.id ? !isNearBottom : thread.readerPlace != nil
    return unreadBelowCount > 0 || isAboveTail
  }

  private var jumpToLatestButton: some View {
    WorkJumpToLatestPill(count: unreadBelowCount) {
      unreadBelowCount = 0
      transcriptScroller.scrollToLatest(animated: !reduceMotion, reason: "jump-to-latest-pill")
    }
    .transition(reduceMotion ? .identity : .scale(scale: 0.6).combined(with: .opacity))
  }

  /// Keep the pill row mounted even when a tight blocked chat reclaims the gap.
  /// A Lead's status leads the row when it shares it (`leadStatusSharesPillRow`).
  private func composerPillRow(leadStatusInRow: Bool) -> some View {
    HStack(alignment: .center, spacing: 8) {
      if leadStatusInRow { leadWorkingFooter }
      if let composerFeedback {
        composerFeedbackNotice(composerFeedback, inline: true)
      } else if composerBlockedNotice == nil, isChatReconnectingOrOffline {
        WorkComposerDraftKeptNotice(draftRef: composerDraftRef)
      }
      composerBadgeChipRow(sharesRow: leadStatusInRow)
      if jumpToLatestVisible {
        jumpToLatestButton
      }
    }
    // Only what comes and goes inside the row is animated, never the chrome.
    .animation(reduceMotion ? nil : .easeInOut(duration: 0.18), value: composerPillRowKey)
  }

  private func syncNowLivePillShown() {
    let shown = activeLivePillStore.isPillVisible
    if nowLivePillShown != shown { nowLivePillShown = shown }
  }

  private var composerPillRowKey: [Bool] {
    [
      composerFeedback != nil,
      showsComposerCompactFirstPill,
      showsComposerSideChatChip,
      showsComposerThreadCommentsChip,
      showsComposerChatInfoBadge,
      showsComposerPrBadge,
      showsComposerPendingSettingsChip,
      shownModelUpgradeOffer != nil,
      jumpToLatestVisible,
    ]
  }

  @ViewBuilder
  private func billingActions(_ reason: WorkBillingFailure) -> some View {
    if let undo = actions.onUndoHeldModel {
      Button(action: undo) {
        Text("Undo pick").frame(minHeight: 44).contentShape(Rectangle())
      }
    }
    if reason == .subscription, let open = actions.onOpenCloudCliDraft {
      Button {
        composerDraftRef.state?.flushDraft()
        open()
      } label: {
        Text("New CLI draft").frame(minHeight: 44).contentShape(Rectangle())
      }
    }
    if let wakeForPayerChange {
      Button(action: wakeForPayerChange) {
        Text("Wake computer").frame(minHeight: 44).contentShape(Rectangle())
      }
    }
    if reason != .subscription, let useSignIn = actions.onUseGrokSignIn ?? actions.onUsePlan {
      Button {
        guard !modelUpdateInFlight else { return }
        modelUpdateInFlight = true
        Task { @MainActor in
          defer { modelUpdateInFlight = false }
          await useSignIn()
        }
      } label: {
        Text(actions.onUseGrokSignIn == nil ? "Use subscription" : "Use Grok Build sign-in").frame(minHeight: 44).contentShape(Rectangle())
      }
      .disabled(modelUpdateInFlight)
      .accessibilityIdentifier(actions.onUseGrokSignIn == nil ? "Work.Chat.Billing.UseSubscription" : "Work.Chat.Billing.UseGrokSignIn")
    }
    if reason != .subscription, actions.onUseGrokSignIn == nil, actions.onUsePlan == nil, let connect = actions.onConnectPlan {
      Button(action: connect) {
        Text("Connect subscription").frame(minHeight: 44).contentShape(Rectangle())
      }
      .accessibilityIdentifier("Work.Chat.Billing.ConnectSubscription")
    }
    if reason != .subscription, let review = actions.onReviewCloudKey {
      Button(action: review) {
        Text("Provider settings").frame(minHeight: 44).contentShape(Rectangle())
      }
    }
    if let openModelPicker {
      Button(action: openModelPicker) {
        Text("Switch model").frame(minHeight: 44).contentShape(Rectangle())
      }
    }
  }

  @ViewBuilder
  private func blockedNotice(_ text: String, maxHeight: CGFloat?) -> some View {
    let notice = Group {
      if inputLockMessage == nil, let cloudBillingFailure {
        VStack(alignment: .leading, spacing: 0) {
          Text(text)
            .font(.footnote)
            .foregroundStyle(ADEColor.textPrimary)
            .fixedSize(horizontal: false, vertical: true)
            .accessibilityIdentifier("Work.Chat.Composer.Notice")
          ViewThatFits(in: .horizontal) {
            HStack(spacing: 18) { billingActions(cloudBillingFailure) }
              .fixedSize(horizontal: true, vertical: false)
            VStack(alignment: .leading, spacing: 0) { billingActions(cloudBillingFailure) }
          }
          .font(.footnote.weight(.semibold))
        }
        .buttonStyle(.borderless)
        .padding(.horizontal, 12)
        .padding(.top, 10)
        .workChatGlass(in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .frame(maxWidth: .infinity, alignment: .leading)
      } else {
        composerFeedbackNotice(text)
      }
    }
      .fixedSize(horizontal: false, vertical: true)
      .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height in
        guard abs(blockedNoticeHeight - height) > 0.5 else { return }
        adeWithoutAnimation { blockedNoticeHeight = height }
      }
    if let maxHeight {
      ScrollView { notice }
        .frame(height: maxHeight)
        .scrollBounceBehavior(.basedOnSize)
    } else {
      notice
    }
  }

  /// Send notices (asleep computer, awaiting-input gate, etc.): a small glass
  /// caption at the leading edge. Reconnecting/offline status lives flush in
  /// the top navigation pill instead.
  /// `inline` is the pill row's form: it stays inside the row's height.
  func composerFeedbackNotice(_ text: String, inline: Bool = false) -> some View {
    Text(text)
      .font(.caption2)
      .lineLimit(inline ? 2 : nil)
      .minimumScaleFactor(inline ? 0.8 : 1)
      // Stops with the prompt box under it, not at twice its size.
      .dynamicTypeSize(...workComposerMaxDynamicType)
      .foregroundStyle(sessionStatus == "awaiting-input" ? ADEColor.warning : ADEColor.textMuted)
      .multilineTextAlignment(.leading)
      .padding(.horizontal, 10)
      .padding(.vertical, inline ? 2 : (sessionStatus == "awaiting-input" ? 7 : 5))
      .frame(minHeight: inline ? 24 : nil)
      .background(
        Group {
          if sessionStatus == "awaiting-input" {
            RoundedRectangle(cornerRadius: 10, style: .continuous)
              .fill(ADEColor.warning.opacity(0.08))
          }
        }
      )
      // Floats over the thread like every other control: its own glass,
      // no band behind the composer stack.
      .workChatGlass(in: RoundedRectangle(cornerRadius: 10, style: .continuous))
      // Beside pills the notice leaves them room; alone it takes what it needs.
      .frame(maxWidth: inline ? (showsComposerBadgeChips ? 260 : nil) : .infinity, alignment: .leading)
      .layoutPriority(inline ? 1 : 0)
      .accessibilityIdentifier("Work.Chat.Composer.Notice")
  }

  /// Band the header covers at the top of the transcript: the status bar and
  /// header the transcript grew under.
  var transcriptTopInset: CGFloat {
    transcriptHeaderInset + (ctoLive != nil && ctoDigestShown ? ctoDigestHeight : 0)
  }

  /// How far down the top fade nothing of the thread shows: past the CTO
  /// digest line, so the line never sits over a message.
  var transcriptTopFadeSolidEnd: CGFloat {
    guard ctoLive != nil, ctoDigestShown, transcriptTopInset > 0 else { return 0.45 }
    return max(0.45, (transcriptTopInset - 4) / transcriptTopInset)
  }

  /// The header's part of `transcriptTopInset`; the CTO digest line sits
  /// right under it.
  var transcriptHeaderInset: CGFloat {
    // The Duo column's thread starts under a native bar, whose scroll-edge
    // effect softens the first few points; the first message starts clear of it.
    // A phone held landscape reports no top band, yet the header's capsules
    // still float there: start the thread below them so the first message
    // can scroll clear (it sat under the title).
    let floatingHeader: CGFloat = duoPane == nil && transcriptSafeInsets.top < 30 ? 62 : 0
    return max(duoPane == nil ? 9 : 22, transcriptSafeInsets.top.rounded() + 6, floatingHeader)
  }

  /// Band the composer stack (chips included) covers at the bottom: the
  /// home-indicator or keyboard band the transcript grew under, plus the
  /// chrome above it.
  var transcriptBottomInset: CGFloat {
    // Before this view has measured its chrome: what it covered last time, so
    // the first layout is already the final one.
    guard transcriptFrameInColumn.height > 0, bottomChromeMinY > 0 else {
      return thread.restingBottomInset ?? ChatThreadModel.lastRestingBottomInset ?? 9
    }
    let chromeHeight = max(0, transcriptFrameInColumn.maxY - bottomChromeMinY)
    // The tail row and the list's own row spacing already put ~17pt under the
    // last row; letting that band tuck under the pill row keeps the working row
    // (or the last message) a small, even gap above it instead of a hole. The
    // same with an empty row: a pill that comes late must not move the thread.
    return max(9, (transcriptSafeInsets.bottom + chromeHeight).rounded() - workChatTranscriptTailTuck)
  }

  /// The part of the transcript viewport that is not under chrome.
  var transcriptVisibleHeight: CGFloat {
    max(0, scrollViewportHeight - transcriptTopInset - transcriptBottomInset)
  }

  /// The first slice can be hundreds of KB of tool events and a single
  /// visible reply. Wait for measured rows, then use the normal disk-first
  /// pager until the conversation fills the screen. In a Lead, keep another
  /// screen and a half ready for the first swipe. A saved reading position
  /// and a manual scroll continue to use the regular anchored paging path.
  @MainActor
  private func prefillShortTranscriptIfNeeded(_ geometry: WorkChatTranscriptGeometry) {
    guard olderHistoryPrefillCount < workChatHistoryPrefillLimit,
          isNearBottom, !geometry.pullingPastTop, !transcriptScroller.awaitsRows,
          let screens = geometry.scrollbackScreens,
          geometry.contentFitsViewport || (thread.overlays.summary.isLead && screens < 1.5),
          transcriptLoadState == .idle, visibleTranscriptRowCount > 0,
          canPageOlderHistoryNow, canRevealOrRequestOlderHistory,
          !olderHistoryLoadInFlight, olderRevealRequested == nil,
          olderHistoryLoadError == nil, !olderHistoryEmptyPageChainLimitReached,
          !olderHistoryAwaitingHostSnapshot, olderHistoryTriggerArmed
    else { return }
    olderHistoryPrefillCount += 1
    requestEarlierTimelineEntries(prefilling: true)
  }

  /// Older-history scroll-back trigger, driven by the shared scroll sample.
  @MainActor
  private func requestOlderHistoryIfScrolledNearTop(_ geometry: WorkChatTranscriptGeometry) {
    let distanceFromTop = geometry.distanceFromTop
    // About one and a half screens before the top, so a fling never runs into
    // the edge of what is shown and a host page has time to arrive. It re-arms
    // the same distance further out.
    let triggerDistance = max(workChatOlderHistoryTriggerDistance, scrollViewportHeight * 1.5)
    let rearmDistance = triggerDistance + (workChatOlderHistoryRearmDistance - workChatOlderHistoryTriggerDistance)
    if distanceFromTop > rearmDistance {
      if !olderHistoryTriggerArmed {
        olderHistoryTriggerArmed = true
      }
      // Scrolling back down past the re-arm distance retires the previous
      // failure. A dropped history page is almost always a transient host
      // timeout, and latching it until someone finds the retry row means the
      // next approach to the top does nothing at all — the transcript reads as
      // frozen. Clearing it here keeps the retry gesture the same one the
      // reader already makes, and cannot spin: a fresh attempt still costs a
      // full round trip past `workChatOlderHistoryRearmDistance`.
      if olderHistoryLoadError != nil {
        olderHistoryLoadError = nil
      }
    }
    // Pulling a short conversation down leaves it at the bottom as well as
    // the top. The reader can still page back without sending a message, and
    // each new finger drag retires a prior load error and re-arms once so a
    // single drag bouncing around the overscroll threshold cannot spin offline.
    if geometry.pullingPastTop,
       olderHistoryLoadError != nil,
       olderHistoryPullRetryDragGeneration != geometry.dragGeneration {
      olderHistoryPullRetryDragGeneration = geometry.dragGeneration
      olderHistoryLoadError = nil
      olderHistoryTriggerArmed = true
    }
    guard !isNearBottom || geometry.pullingPastTop, !transcriptScroller.awaitsRows,
          canPageOlderHistoryNow, !olderHistoryAwaitingHostSnapshot else { return }
    guard workChatShouldRequestOlderHistory(
      distanceFromTop: distanceFromTop,
      triggerArmed: olderHistoryTriggerArmed,
      loading: olderHistoryLoadInFlight,
      hasError: olderHistoryLoadError != nil,
      hasBufferedEntries: hiddenTimelineCount > 0,
      hasHostHistory: canRequestOlderTranscriptHistory,
      triggerDistance: triggerDistance
    ) else { return }
    olderHistoryTriggerArmed = false
    requestEarlierTimelineEntries(automatically: true)
  }

  /// Timeline/scroll change handlers, evaluated in their own SwiftUI update
  /// (`WorkChatSessionScrollHandlersPart`) so `chatColumn` does not stay live
  /// on the main-thread stack underneath them.
  fileprivate var workChatScrollHandlers: some View {
    WorkChatSessionColumnPart(view: { self })
        // A weak link's first page is about the last turn (see
        // `syncWeakLinkChatSubscriptionMaxBytes`). Once it is on screen, the next
        // older page loads in the background into the paging buffer, so scrolling
        // up reveals rows that are already here: no wait, no jump, no gap.
        .task(id: weakLinkPrefetchKey) {
          guard weakLinkPrefetchKey != nil else { return }
          try? await Task.sleep(nanoseconds: 600_000_000)
          guard !Task.isCancelled,
                canRequestOlderTranscriptHistory,
                olderHistoryPrefillCount == 0,
                !olderHistoryLoadInFlight,
                let onLoadOlderTranscript
          else { return }
          olderHistoryLoadInFlight = true
          _ = await onLoadOlderTranscript()
          olderHistoryLoadInFlight = false
        }
        .task(id: emptyThreadBackfillKey) {
          guard emptyThreadBackfillKey != nil else { return }
          requestEarlierTimelineEntries(automatically: true)
        }
        .onChange(of: isLive) { wasLive, nowLive in
          guard !wasLive, nowLive,
                visibleTranscriptRowCount == 0,
                canRevealOrRequestOlderHistory
          else { return }
          if olderHistoryLoadError != nil || olderHistoryEmptyPageChainLimitReached {
            olderHistoryLoadError = nil
            olderHistoryEmptyPageChain = 0
            olderHistoryEmptyPageChainLimitReached = false
          }
          if olderHistoryAwaitingHostSnapshot,
             frame?.hostSnapshotReceived == true {
            olderHistoryAwaitingHostSnapshot = false
          }
        }
        .onChange(of: timelinePresentation.timelineCount) { oldCount, newCount in
          let previousTailId = lastTimelineTailId
          let nextTailId = timelinePresentation.timelineLastId
          lastTimelineTailId = nextTailId
          var delta = newCount - oldCount
          if ctoLive != nil {
            let drawn = Set(visibleTimelineRenderEntries.map(\.id))
            delta = min(delta, drawn.subtracting(lastCtoDrawnRowIds).count)
            lastCtoDrawnRowIds = drawn
          }
          // The first rows of a chat that opens, and a replaced history, are
          // the same conversation, not new messages.
          guard delta > 0, oldCount > 0, frame?.didResetHistory != true else { return }
          // Older-page prepends grow the timeline above the viewport — the
          // newest entry stays put. Don't autoscroll to the bottom or flag
          // the prepended entries as "new messages below".
          if let previousTailId, previousTailId == nextTailId {
            return
          }
          if isNearBottom {
            // Following: the collection view pins to the tail after the
            // snapshot that carries these rows. Nothing to do here.
          } else {
            let nextCount = unreadBelowCount + delta
            if unreadBelowCount == 0 {
              withAnimation(ADEMotion.standard(reduceMotion: reduceMotion)) {
                unreadBelowCount = nextCount
              }
            } else {
              unreadBelowCount = nextCount
            }
          }
        }
        .onChange(of: timelinePresentation.timelineLastId) { oldTailId, newTailId in
          guard oldTailId != newTailId else { return }
          lastTimelineTailId = newTailId
          // A new message may be the reader answering a scene on screen.
          sceneBridge.timelineChanged()
        }
        .onChange(of: isNearBottom) { _, nearBottom in
          guard nearBottom, unreadBelowCount > 0 else { return }
          withAnimation(ADEMotion.quick(reduceMotion: reduceMotion)) {
            unreadBelowCount = 0
          }
        }
        // The turn ending is the single collapse trigger. Dropping every
        // override here is what makes the finished turn fold to one line each,
        // and what stops a "keep this shut while it runs" tap from outliving
        // the run it was about.
        .onChange(of: isStreamingTurn) { wasStreaming, isStreaming in
          guard wasStreaming, !isStreaming else { return }
          cardExpansion.clearForTurnEnd()
        }
        // A card finished opening or closing. The latch re-reads where the
        // reader ended up; it never moves them on its own.
        // A fold opening or closing reaches the engine as an overlay change
        // (`expandedTurnIds`), which rebuilds the presentation off-main.
        .onChange(of: cardExpansionRenderSignature) { _, _ in
          transcriptScroller.noteDisclosureSettled()
        }
  }

  /// Session lifecycle handlers and column-level environments/pollers,
  /// evaluated in their own SwiftUI update (`WorkChatSessionLifecyclePart`).
  fileprivate var workChatLifecycleHandlers: some View {
    WorkChatSessionScrollHandlersPart(view: { self })
        .onAppear {
          bulkAccept.bind(bulkAcceptScope)
          prepareScrollStateForCurrentSessionIfNeeded(reason: "appear")
          // Seed the blocking-input tracker so an already-open gate on first
          // render doesn't re-fire the haptic, but a gate that arrives later does.
          lastBlockingPendingInputId = blockingPendingInputId
        }
        .onChange(of: bulkAcceptScope) { _, scope in bulkAccept.bind(scope) }
        .onDisappear {
          bulkAccept.bind(nil)
          pendingDrafts.retain([])
          pendingDrafts = WorkPendingDrafts()
          pendingStrip = WorkPendingStripState()
          olderHistoryLoadTask?.cancel()
          olderHistoryLoadTask = nil
          olderHistoryLoadInFlight = false
          olderHistoryLoadError = nil
          olderHistoryAutomaticContinuationPending = false
          olderHistoryEmptyPageChain = 0
          olderHistoryPrefillCount = 0
          olderHistoryPullRetryDragGeneration = nil
          olderHistoryEmptyPageChainLimitReached = false
          olderHistoryAwaitingHostSnapshot = false
          olderHistoryTriggerArmed = true
        }
        .onChange(of: frame?.revision) { _, _ in
          handleFrameApplied()
        }
        .onChange(of: chatSummaryContext.effectiveFastMode) { _, newValue in
          if let pendingCodexFastMode, pendingCodexFastMode == newValue {
            self.pendingCodexFastMode = nil
          }
        }
        .onChange(of: session.id) { _, _ in
          pendingCodexFastMode = nil
          modelUpgradeHandPicked = nil
          lastBlockingPendingInputId = nil
          blockingPendingHapticToken = 0
          lastLiveQuotaCardId = nil
          quotaCardHapticToken = 0
          pendingStrip = WorkPendingStripState()
          pendingDrafts.retain([])
          pendingDrafts = WorkPendingDrafts()
          composerSettingMutationInFlight = false
          composerSettingMutationGeneration &+= 1
          resetScrollStateForCurrentSession(reason: "session-change")
          toolActivitySheet = nil
        }
        // Keep observing when the final card leaves the strip, including
        // during an optimistic hide while its canonical record is still live.
        .onChange(of: pendingSections, initial: true) { _, queue in
          pendingStrip = pendingStrip.resolved(for: queue)
        }
        .onChange(of: canonicalPendingInputSignature) { _, canonical in
          pendingDrafts.retain(canonical)
          reconcileOptimisticallyAnsweredInputs()
        }
        .onChange(of: CardArrival(id: blockingPendingInputId, answerable: isLive)) { _, card in
          handleBlockingPendingInputChange(card)
        }
        .onChange(of: CardArrival(id: liveClaudeQuotaCardId, answerable: isLive)) { _, card in
          handleLiveQuotaCardChange(card)
        }
        .onChange(of: ctoLiveFacts, initial: true) { _, facts in
          publishCtoLiveFacts(facts)
        }
        .modifier(WorkModelUpgradeRefreshTask(key: modelUpgradeTaskKey) { await refreshModelUpgradeOffer() })
        .background(laneToolsPollerHost)
        .environment(\.workChatAttachIssue, onAttachIssue.map(WorkChatAttachIssueAction.init))
        .environment(\.workChatAttachGitHubIssue, onAttachGitHubIssue.map(WorkChatAttachIssueAction.init))
        // Someone watches this ADE Cloud chat + parallel `send` / background `prefetch` warming.
        .background(WorkSponsoredViewerBeacon(
          instanceId: sponsoredChatInstanceId,
          slot: sponsoredSlot,
          freeModelsChatId: sponsoredChatFreeModels == nil ? nil : session.id,
          unansweredFreeModelsChatId: freeModelAdsNeedYes ? session.id : nil,
          chatId: sponsoredChatShowsCards ? session.id : nil,
          holdsPhone: sponsoredChatHoldsPhone,
          sentTurn: sponsoredSentTurn,
          finishedTurn: sponsoredSlotTurn,
          freeModels: sponsoredChatFreeModels,
          dockAvailable: sponsoredDockAvailable && pendingInputs.isEmpty
        ))
        .onReceive(sponsoredSlot.$placed) { placed in
          let key = placed?.key
          if sponsoredPlacedKey != key { sponsoredPlacedKey = key }
        }
        .onReceive(sponsoredSlot.$shownKey) { key in
          if sponsoredShownKey != key { sponsoredShownKey = key }
        }
        .onReceive(sponsoredSlot.$inlineShownKey) { key in
          if sponsoredInlineShownKey != key { sponsoredInlineShownKey = key }
        }
  }

  /// Hands the CTO thread's turn facts to its live model (header pill,
  /// profile). The turn's start is read off the transcript once, when the
  /// turn begins, never per streamed delta.
  @MainActor
  private func publishCtoLiveFacts(_ facts: WorkCtoLiveFacts?) {
    guard let ctoLive, let facts else { return }
    if facts.active {
      if ctoLive.turnStartedAt == nil {
        ctoLive.turnStartedAt = (frame?.activeTurnStartTimestamp
          ?? WorkActivityIndicator.activeTurnStartTimestamp(from: transcript))
          .flatMap(workActivityTimestamp) ?? Date()
      }
    } else if ctoLive.turnStartedAt != nil {
      ctoLive.turnStartedAt = nil
    }
    ctoLive.applyTurn(active: facts.active, streaming: facts.streaming, awaiting: facts.awaiting, step: facts.step, failed: false)
  }

  /// Per-frame bookkeeping that is not rendering. A history reset needs none:
  /// the transcript swaps the rows and keeps the reader's place itself.
  @MainActor
  private func handleFrameApplied() {
    guard let frame else { return }
    if olderHistoryAwaitingHostSnapshot, frame.hostSnapshotReceived {
      olderHistoryAwaitingHostSnapshot = false
      olderHistoryTriggerArmed = true
      transcriptScroller.requestGeometry()
    }
    if pendingReplyJumpAwaitingHostSnapshot, frame.hostSnapshotReceived {
      pendingReplyJumpAwaitingHostSnapshot = false
      continuePendingReplyJump()
    }
    // A reveal of buffered (already loaded) history is on screen: arm the
    // trigger again, the way a finished host page does. Without this a long
    // thread, whose older rows are mostly already in memory, stopped at the
    // top after the first reveal.
    if let requested = olderRevealRequested, frame.visibleTimelineCount >= requested.visibleCount {
      olderRevealRequested = nil
      olderHistoryTriggerArmed = true
      let entries = ctoLive != nil ? visibleTimelineRenderEntries : frame.presentation.renderEntries
      let rowsAdded = requested.firstRowId.flatMap { firstId in
        entries.firstIndex { $0.id == firstId }
      } ?? (entries.count - requested.rowCount)
      ScrollDiagnostics.shared.event("thread.olderReveal", [
        "visible": frame.visibleTimelineCount,
        "rowsAdded": rowsAdded,
        "hidden": hiddenTimelineCount,
        "hasMore": frame.hasOlderHistory,
      ])
      if requested.prefilling {
        transcriptScroller.requestGeometry()
        return
      }
      // Revealed rows that added nothing above (they joined a folded turn)
      // leave the reader parked at the top: continue, capped.
      if rowsAdded <= 0,
         hiddenTimelineCount > 0 || canRequestOlderTranscriptHistory {
        if olderHistoryEmptyPageChain < workChatOlderHistoryEmptyPageChainLimit {
          olderHistoryEmptyPageChain += 1
          olderHistoryTriggerArmed = false
          requestEarlierTimelineEntries(automatically: true)
        } else {
          olderHistoryTriggerArmed = false
          olderHistoryEmptyPageChain = 0
          olderHistoryEmptyPageChainLimitReached = true
        }
      } else {
        olderHistoryEmptyPageChain = 0
      }
    }
  }

  /// Skill chips in this chat open their instructions from this chat's own
  /// machine, so the capability is asked of that machine, per chat.
  private func bindSkillInstructions() {
    let sessionId = session.id
    let reference = syncServiceReference
    skillInstructions.isSupported = { reference.service?.supportsSkillInstructions(sessionId: sessionId) ?? false }
  }

  /// Haptics, covers, and transcript-level sheets, evaluated in their own
  /// SwiftUI update (`WorkChatSessionFeedbackPart`) so they do not stack on top
  /// of `body` and `chatColumn` on the 1 MB phone main thread.
  fileprivate var workChatFeedbackAndCovers: some View {
    WorkChatSessionLifecyclePart(view: { self })
        .sensoryFeedback(.impact(weight: .light), trigger: blockingPendingHapticToken)
        .sensoryFeedback(.impact(weight: .light), trigger: quotaCardHapticToken)
        .environment(\.workOutputViewer, outputViewer)
        .fullScreenCover(item: $outputViewer.request) { request in
          WorkOutputViewerScreen(request: request)
        }
        .environment(\.workSkillInstructions, skillInstructions)
        .environment(\.workTeamBoardSessionId, session.id)
        .environment(\.workTeamBoard, teamBoard)
        .adeToast($reactionToast)
        .onChange(of: timelinePresentation.signature) { _, _ in
          pruneAssistantReactionOverrides()
          resolvePendingReplyJumpIfLoaded()
        }
        .onChange(of: session.id) { _, _ in
          assistantReactionOverrides = [:]
          highlightedReplyEntryId = nil
          pendingReplyJumpTargetKey = nil
          pendingReplyJumpPagesLoaded = 0
          pendingReplyJumpLoading = false
          pendingReplyJumpAwaitingHostSnapshot = false
        }
        .onAppear { bindSkillInstructions() }
        .onChange(of: session.id) { _, _ in bindSkillInstructions() }
        .sheet(item: $skillInstructions.request) { request in
          WorkSkillInstructionsSheet(
            sessionId: session.id,
            name: request.name,
            service: syncServiceReference.service
          )
          .presentationDetents([.medium, .large])
          .presentationDragIndicator(.visible)
        }
        .sheet(isPresented: $teamBoard.isPresented) {
          WorkTeamBoardView(sessionId: session.id, syncService: SyncMenuSafePublisher.shared.service)
        }
        .sheet(isPresented: $artifactDrawerPresented, onDismiss: { proofDrawerFocus = nil }) {
          WorkProofSheet(
            artifacts: artifacts,
            transcript: transcript,
            artifactContent: $artifactContent,
            isRefreshing: artifactRefreshInFlight,
            refreshError: artifactRefreshError,
            onRefresh: onRefreshArtifacts,
            onLoadArtifact: onLoadArtifact,
            focus: proofDrawerFocus,
            onClearFocus: { proofDrawerFocus = nil }
          )
          .presentationDetents([.medium, .large])
          .presentationDragIndicator(.visible)
        }
  }

  /// The other chat sheets: selection, comments, sign-in, model picker, turn
  /// activity.
  fileprivate var workChatSheets: some View {
    WorkChatSessionFeedbackPart(view: { self })
        .onAppear { textSelection.canComment = onCreateThreadComment != nil }
        .onChange(of: onCreateThreadComment != nil) { _, available in textSelection.canComment = available }
        .onChange(of: session.id) { _, _ in textSelection.intent = nil }
        .sheet(item: $textSelection.intent) { intent in
          messageTextSelectionSheet(intent)
        }
        .sheet(isPresented: $threadCommentsSheetPresented) {
          let commentSessionId = session.id
          let service = syncServiceReference.service
          WorkThreadCommentsSheet(
            comments: threadComments,
            onUpdate: onUpdateThreadComment,
            onDelete: onDeleteThreadComment,
            saveStates: threadCommentSaveStates,
            resolveSettledId: { id in service?.resolveSettledThreadCommentId(id) ?? id },
            onRetrySave: { id in service?.retryFailedThreadComment(sessionId: commentSessionId, commentId: id) }
          )
        }
        .sheet(isPresented: $accountSignInSheetPresented) {
          AccountSignInView(finishesOnSignIn: true)
        }
        .onReceive(AccountService.shared.$phase.map { $0 == .signedIn }.removeDuplicates()) { signedIn in
          isAccountSignedIn = signedIn
        }
        .sheet(item: $modelPickerRequest, onDismiss: {
          composerDraftRef.actions.clearPendingBrowseMatch?()
        }) { request in
          let currentModelId = chatSummaryContext.currentModelId
          let pickerMachine = modelPickerMachine
          WorkOpenChatPayers(
            sync: openChatPayersSync, sessionId: session.id,
            // The same computer as `host`: its own link, or the workspace's.
            machineKey: pickerMachineKey,
            machineName: providerSignInMachineName, host: providerSignInHost
          ) { payers in
            WorkModelPickerSheet(
              currentModelId: currentModelId,
              currentProvider: chatSummaryContext.provider,
              initialProvider: request.provider,
              preferNonFreeDefault: request.preferNonFreeDefault,
              // The chat's own agent and effort: a model picked here but not
              // yet taken by the chat does not change them.
              messageActions: composerDraftRef.state.map { draft in
                AnyView(WorkMessageActionsMenuButton(
                  provider: chatSummaryContext.provider,
                  effort: chatSummaryContext.reasoningEffort,
                  // A side chat is a read-only helper: Ultrathink only (as on desktop).
                  ultrathinkOnly: chatSummaryContext.isSideChat,
                  readsUltrathink: workModelReadsUltrathink(
                    runsHarness: chatSummaryContext.runsHarness,
                    modelId: chatSummaryContext.currentModelId
                  ),
                  draftState: draft
                ))
              },
              currentReasoningEffort: chatSummaryContext.reasoningEffort,
              currentCodexFastMode: chatSummaryContext.effectiveFastMode,
              fastModeAllowed: chatSummaryContext.fastModeAllowed,
              lanes: lanes,
              commandScope: (isPersonalChat || modelPickerUsesPersonalScope) ? .personal : .project,
              personalMachineKey: personalMachineKey,
              catalogProject: (isPersonalChat || modelPickerUsesPersonalScope) ? nil : modelPickerCatalogProject,
              isBusy: modelUpdateInFlight,
              // A side chat stays on its main chat's provider (the brain refuses
              // any other): offer only that provider's models.
              runtimeProviderLock: chatSummaryContext.isSideChat ? chatSummaryContext.provider : nil,
              currentCopilotContextTier: chatSummaryContext.copilotContextTier,
              currentCopilotAutoTier: chatSummaryContext.copilotAutoTier,
              copilotAutoTierPending: chatSummaryContext.copilotAutoTierPending,
              onSelectCopilotTiers: { context, auto in pickedCopilotTiers = (context, auto) },
              cloudCatalog: modelPickerCloudCatalog,
              restingCloudChatId: modelPickerCloudCatalog == nil ? nil : session.id,
              onWakeForPayerChange: wakeForPayerChange,
              // The chat's own machine: both the catalog and free models come from
              // the chat's computer, never the focused tab's computer (`ADE-IOS-45`).
              freeModelsMachine: pickerMachine,
              catalogMachine: pickerMachine,
              adeFreeModelsBlockedInChat: workChatReportsToParent(
                spawnKind: chatSummaryContext.spawnKind,
                parentSessionId: chatSummaryContext.orchestrationParentSessionId
              ),
              payers: payers,
              existingCloudChat: providerSignInIsAdeCloud || modelPickerCloudCatalog != nil,
              selectionFailure: pickFailure,
              retryLabel: retryPick.map { pick in
                [pick.model.payer?.label, pick.model.displayName].compactMap { $0 }.joined(separator: " · ")
              } ?? retryGrokBillingPick.map { pick in
                let billing = pick.connection.id == "account:grok" ? "Grok Build" : "xAI API key"
                let modelName = workKnownModelDisplayName(pick.modelId) ?? workPrettyModelNameFromId(pick.modelId) ?? pick.modelId
                return "\(billing) · \(modelName)"
              },
              retrySelection: retryPick.map { pick in
                { applyPick(pick, payers: payers) }
              } ?? retryGrokBillingPick.map { pick in
                { applyGrokBillingPick(pick, payers: payers) }
              },
              initialMode: request.initialMode,
              onTagModel: { option, effort, provider in
                composerDraftRef.actions.insertTaggedModel?(option, effort, provider, request.tagReplaceRange)
              },
              onSelectGrokBilling: (!chatSummaryContext.isSideChat && !isRetiredCursorChat && openChatPayersSync != nil)
                ? { connection, modelId, effort in
                  let pick = GrokBillingPick(scope: pickerScope, modelId: modelId, connection: connection, effort: effort)
                  applyGrokBillingPick(pick, payers: payers)
                }
                : nil,
              onSelect: { option, effort, provider, fast in
                let tiers = pickedCopilotTiers
                pickedCopilotTiers = nil
                guard let change = payers.change(to: option.payer, modelId: option.id) else {
                  retryPick = nil
                  pickFailure = "Couldn’t verify this account or key. Choose again."
                  return
                }
                let pick = ModelPick(
                  scope: pickerScope, chat: payers.openChat, model: option, provider: provider, change: change,
                  effort: effort ?? "", fast: fast, tiers: tiers
                )
                applyPick(pick, payers: payers)
              }
            )
          }
          // Never leave a sleeping computer's picker attached to stale live payers.
          .id(pickerScope + [openChatPayersSync == nil ? "offline" : "live"])
        }
        .sheet(item: $toolActivitySheet) { selection in
          let tools = toolActivityGroup(for: selection)
          let files = toolActivityFiles(for: selection)
          if tools != nil || files != nil {
            WorkTurnActivitySheet(group: tools, files: files)
              .presentationDetents([.medium, .large])
              .presentationDragIndicator(.visible)
          }
        }
  }

  /// Built through small non-generic views (`WorkChatSession*Part`), one SwiftUI
  /// update each, so their stack frames do not add up on a phone's 1 MB main
  /// thread. See `WorkSessionDestinationContent.body`.
  var body: some View {
    let _ = ScrollDiagnostics.shared.count(.threadViewBody)
    // Read here too, so a new frame runs this body and not only its parts (see
    // `WorkSessionDestinationContent.body`).
    let _ = frame?.revision
    WorkChatSessionSheetsPart(view: { self })
  }

  /// Isolated background poller host: owns `WorkLaneToolsModel` and feeds
  /// `WorkNowLivePillStore` so 10 s tool polls NEVER trigger a `WorkChatSessionView.body`
  /// re-evaluation during chat scrolling.
  private var laneToolsPollerHost: some View {
    #if DEBUG
    WorkLaneToolsIsolatedPoller(
      laneId: session.laneId,
      chatSessionId: session.id,
      enabled: workToolsEnabled && !isPersonalChat && !chatSummaryContext.isSideChat,
      remoteDevices: chatSummaryContext.remoteDevices,
      duoPane: duoPane,
      relay: toolsRelay,
      livePillStore: activeLivePillStore,
      preview: previewLaneTools
    )
    #else
    WorkLaneToolsIsolatedPoller(
      laneId: session.laneId,
      chatSessionId: session.id,
      enabled: workToolsEnabled && !isPersonalChat && !chatSummaryContext.isSideChat,
      remoteDevices: chatSummaryContext.remoteDevices,
      duoPane: duoPane,
      relay: toolsRelay,
      livePillStore: activeLivePillStore
    )
    #endif
  }
}

/// Non-generic `View` boundaries for `WorkChatSessionView` so each modifier
/// slice runs in its own SwiftUI update with no state of its own.
private struct WorkChatSessionComposerPart: View {
  let view: () -> WorkChatSessionView
  var body: some View { view().composerInset }
}

private struct WorkChatSessionColumnPart: View {
  let view: () -> WorkChatSessionView
  var body: some View { view().chatColumn }
}

private struct WorkChatSessionScrollHandlersPart: View {
  let view: () -> WorkChatSessionView
  var body: some View { view().workChatScrollHandlers }
}

private struct WorkChatSessionLifecyclePart: View {
  let view: () -> WorkChatSessionView
  var body: some View { view().workChatLifecycleHandlers }
}

private struct WorkChatSessionFeedbackPart: View {
  let view: () -> WorkChatSessionView
  var body: some View { view().workChatFeedbackAndCovers }
}

private struct WorkChatSessionSheetsPart: View {
  let view: () -> WorkChatSessionView
  var body: some View { view().workChatSheets }
}

/// Lightweight identity passed to SwiftUI's `ForEach` for the transcript.
///
/// `WorkTimelineRenderEntry` intentionally carries the render payload, which
/// can include an entire assistant response and its streaming classifier. If
/// `ForEach` iterates that value type directly, SwiftUI copies the payload just
/// to read `Identifiable.id` while reconciling rows. A long chat can therefore
/// spend its layout budget copying markdown instead of drawing the viewport.
/// Keep the heavy array captured once and reconcile only these tiny references.
private struct WorkTimelineRenderRowReference: Identifiable {
  let id: String
  let index: Int
}

private extension WorkChatSessionView {
  func toolActivityGroup(for selection: WorkToolActivitySheetSelection) -> WorkToolGroupModel? {
    switch selection {
    case .active:
      return turnToolActivity.active
    case .completed(let turnId):
      return turnToolActivity.completedByTurnId[turnId]
    }
  }

  func toolActivityFiles(for selection: WorkToolActivitySheetSelection) -> WorkChangedFilesGroupModel? {
    switch selection {
    case .active:
      return nil
    case .completed(let turnId):
      return turnToolActivity.completedFilesByTurnId[turnId]
    }
  }
}

func workLoadedArtifactContentRenderSignature(_ content: [String: WorkLoadedArtifactContent]) -> Int {
  var hasher = Hasher()
  hasher.combine(content.count)
  for key in content.keys.sorted() {
    hasher.combine(key)
    workCombineLoadedArtifactContent(content[key], into: &hasher)
  }
  return hasher.finalize()
}

func workCombineLoadedArtifactContent(_ content: WorkLoadedArtifactContent?, into hasher: inout Hasher) {
  guard let content else { return }
  switch content {
  case .image(let image):
    hasher.combine("image")
    hasher.combine(Int(image.size.width.rounded()))
    hasher.combine(Int(image.size.height.rounded()))
    hasher.combine(Int(image.scale.rounded()))
  case .video(let url):
    hasher.combine("video")
    hasher.combine(url.absoluteString)
  case .videoOnDemand(let sizeBytes):
    hasher.combine("videoOnDemand")
    hasher.combine(sizeBytes)
  case .remoteURL(let url):
    hasher.combine("remoteURL")
    hasher.combine(url.absoluteString)
  case .text(let text):
    hasher.combine("text")
    hasher.combine(text.utf8.count)
    hasher.combine(text.hashValue)
  case .error(let message):
    hasher.combine("error")
    hasher.combine(message)
  }
}

func workSubagentSnapshotsRenderSignature(_ snapshots: [WorkSubagentSnapshot]) -> Int {
  var hasher = Hasher()
  hasher.combine(snapshots.count)
  for snapshot in snapshots {
    hasher.combine(snapshot.taskId)
    hasher.combine(snapshot.agentId)
    hasher.combine(snapshot.agentType)
    hasher.combine(snapshot.parentToolUseId)
    hasher.combine(snapshot.description)
    hasher.combine(snapshot.background)
    hasher.combine(snapshot.status)
    hasher.combine(snapshot.lastToolName)
    hasher.combine(snapshot.latestSummary)
    hasher.combine(snapshot.turnId)
    hasher.combine(snapshot.startedAt)
    hasher.combine(snapshot.updatedAt)
    hasher.combine(snapshot.spawnKind.map { String(describing: $0) })
    hasher.combine(snapshot.parentAgentId)
    hasher.combine(snapshot.spawnDepth ?? Int.min)
    hasher.combine(snapshot.resourceLinks)
    hasher.combine(snapshot.stopSource)
    hasher.combine(snapshot.stopReason)
    hasher.combine(snapshot.resultLanded)
    hasher.combine(snapshot.lastActivity)
    hasher.combine(snapshot.needsInput)
    hasher.combine(snapshot.childAsk)
    hasher.combine(snapshot.hasOpenCard)
    hasher.combine(snapshot.childStatusNote)
    hasher.combine(snapshot.childWaitsLine)
  }
  return hasher.finalize()
}

func workScheduledWorkSnapshotsRenderSignature(_ snapshots: [WorkScheduledWorkSnapshot]) -> Int {
  var hasher = Hasher()
  hasher.combine(snapshots.count)
  for snapshot in snapshots {
    hasher.combine(snapshot.id)
    hasher.combine(snapshot.kind)
    hasher.combine(snapshot.status)
    hasher.combine(snapshot.origin)
    hasher.combine(snapshot.title)
    hasher.combine(snapshot.summary)
    hasher.combine(snapshot.prompt)
    hasher.combine(snapshot.reason)
    hasher.combine(snapshot.cron)
    hasher.combine(snapshot.nextRunAt)
    hasher.combine(snapshot.lastRunAt)
    hasher.combine(snapshot.recurring)
    hasher.combine(snapshot.durable)
    hasher.combine(snapshot.sourceToolUseId)
    hasher.combine(snapshot.sourceTaskId)
    hasher.combine(snapshot.turnId)
    hasher.combine(snapshot.error)
    hasher.combine(snapshot.createdAt)
    hasher.combine(snapshot.updatedAt)
  }
  return hasher.finalize()
}

func workLaneListRenderSignature(_ lanes: [LaneSummary]) -> Int {
  var hasher = Hasher()
  hasher.combine(lanes.count)
  for lane in lanes {
    hasher.combine(lane.id)
    hasher.combine(lane.name)
    hasher.combine(lane.color)
    hasher.combine(lane.icon)
    hasher.combine(lane.status.dirty)
    hasher.combine(lane.status.ahead)
    hasher.combine(lane.status.behind)
  }
  return hasher.finalize()
}

/// The container already ends above the keyboard and starts below the safe
/// top. Only the edge-to-edge transcript fallback needs both insets removed.
func workChatUsableHeight(
  containerHeight: CGFloat, viewportHeight: CGFloat, topInset: CGFloat, safeInsets: EdgeInsets
) -> CGFloat {
  guard containerHeight > 0 else { return max(240, viewportHeight - topInset - safeInsets.bottom) }
  return max(0, containerHeight - max(0, topInset - safeInsets.top))
}

struct WorkPendingCardBudget {
  let cardMaxHeight: CGFloat
  var noticeMaxHeight: CGFloat?
  var collapseEmptyRow = false
}

/// Only the enclosing surface and controls outside the card constrain its
/// height. Measuring the remaining transcript would create a feedback loop.
func workPendingCardBudget(
  _ pendingInputs: [WorkPendingInputItem], identity pendingInputIdentity: (WorkPendingInputItem) -> String,
  strip pendingStrip: WorkPendingStripState, height: CGFloat, composerHeight: CGFloat,
  bottomGap: CGFloat, noticeHeight: CGFloat? = nil, emptyPillRow: Bool = false, hasPillRow: Bool = true
) -> WorkPendingCardBudget {
  let sections = WorkPendingSections(pendingInputs, identity: pendingInputIdentity)
  let state = pendingStrip.resolved(for: sections)
  let selected = state.expanded.flatMap { state.selected[$0] }
  let secondary: CGFloat = sections.bothCoexist ? 44 : 0
  let preferred: CGFloat
  if let selected,
     case .question(let model)? = pendingInputs.first(where: { pendingInputIdentity($0) == selected }),
     model.applePlanCard != nil {
    preferred = workApplePlanMaxHeight(chatSurfaceHeight: height, secondaryHeaderReserve: secondary)
  } else {
    preferred = workPendingInputMaxHeight(chatSurfaceHeight: height, secondaryHeaderReserve: secondary)
  }
  guard selected != nil else { return WorkPendingCardBudget(cardMaxHeight: preferred) }
  return workPendingCardBudget(
    usableHeight: height, preferred: preferred, composerHeight: composerHeight,
    bottomGap: bottomGap, secondaryHeaderReserve: secondary, noticeHeight: noticeHeight,
    emptyPillRow: emptyPillRow, hasPillRow: hasPillRow
  )
}

/// A chat may collapse an empty pill row for a notice or a gate. Terminals never
/// render that row, so they reserve neither its height nor its gap.
func workPendingCardBudget(
  usableHeight: CGFloat, preferred: CGFloat, composerHeight: CGFloat,
  bottomGap: CGFloat, secondaryHeaderReserve: CGFloat, noticeHeight: CGFloat?, emptyPillRow: Bool,
  hasPillRow: Bool = true
) -> WorkPendingCardBudget {
  let gap: CGFloat = 10
  let header: CGFloat = 36 + 4
  let pill = hasPillRow ? workChatComposerChipRowHeight + gap : 0
  let fixed = header + secondaryHeaderReserve + composerHeight + bottomGap + gap
  let room = usableHeight - fixed - pill
  guard let noticeHeight else { return WorkPendingCardBudget(cardMaxHeight: min(preferred, max(1, room))) }
  let collapse = hasPillRow && emptyPillRow && noticeHeight + gap + preferred > room
  let available = room + (collapse ? pill : 0) - gap
  // Aim for two 48 pt rows, then scroll the notice. If visible pills leave
  // less than 80 pt, keep a header-sized scroll target for the question.
  let targetCardHeight: CGFloat = 2 * 48 + gap
  let cap = min(max(44, available - targetCardHeight), max(1, available - 36))
  let notice = min(noticeHeight, cap)
  return WorkPendingCardBudget(
    cardMaxHeight: min(preferred, max(1, available - notice)),
    noticeMaxHeight: noticeHeight > cap ? cap : nil,
    collapseEmptyRow: collapse
  )
}

/// Preferred sizes for the strip and previews. The actual controls above
/// and below the strip set a separate hard limit.
func workPendingInputMaxHeight(chatSurfaceHeight: CGFloat, secondaryHeaderReserve: CGFloat = 0) -> CGFloat {
  let available = max(0, chatSurfaceHeight - 110 - secondaryHeaderReserve)
  let floor: CGFloat = secondaryHeaderReserve > 0 ? 140 : 160
  return max(floor, min(available * 0.82, chatSurfaceHeight * 0.62 - secondaryHeaderReserve))
}

func workApplePlanMaxHeight(chatSurfaceHeight: CGFloat, secondaryHeaderReserve: CGFloat = 0) -> CGFloat {
  let available = max(0, chatSurfaceHeight - 110 - secondaryHeaderReserve)
  let floor: CGFloat = secondaryHeaderReserve > 0 ? 140 : 160
  return max(floor, min(available - 8, chatSurfaceHeight * 0.85 - secondaryHeaderReserve))
}

/// Budget for the inline-in-transcript question card, which is bounded by the
/// transcript viewport rather than the whole surface (the composer sits below
/// that viewport either way, so there is nothing to reserve for it). Kept beside
/// `workPendingInputMaxHeight` so the two rules' divergence is deliberate and
/// visible instead of an inline literal drifting on its own.
func workInlinePendingInputMaxHeight(transcriptViewportHeight: CGFloat) -> CGFloat {
  max(240, transcriptViewportHeight * 0.62)
}

/// Flat transcript canvas. Desktop parity: a single dark #0f0f11 fill behind
/// the agent prose — no card, no gradient. Light mode keeps the app's warm
/// paper tone so the chat doesn't look out of place there.
/// A readable measure for the chat-adjacent pages (CTO, scouts, settings).
/// The Work chat itself — thread, composer, new-chat draft and its loading
/// frames — uses the whole column on every device: a phone and the Duo's split
/// already have little room, and an iPad should not pay a wide empty band on
/// either side.
let workChatReadableWidth: CGFloat = 760

/// The chat body's stacked column: cards, empty states and the composer's
/// inner controls stay this wide inside the chat column.
let workChatBodyWidth: CGFloat = 540

let workChatCanvasBackground = Color(uiColor: UIColor { traits in
  traits.userInterfaceStyle == .dark
    ? UIColor(red: 0x0f / 255.0, green: 0x0f / 255.0, blue: 0x11 / 255.0, alpha: 1)
    : UIColor(red: 0xf5 / 255.0, green: 0xf3 / 255.0, blue: 0xf0 / 255.0, alpha: 1)
})



func mergeWorkPendingSteers(
  optimistic: [WorkPendingSteerModel],
  canonical: [WorkPendingSteerModel]
) -> [WorkPendingSteerModel] {
  guard !optimistic.isEmpty else { return canonical }
  guard !canonical.isEmpty else { return optimistic }
  var seen = Set<String>()
  var result: [WorkPendingSteerModel] = []
  for steer in optimistic + canonical {
    guard seen.insert(steer.id).inserted else { continue }
    result.append(steer)
  }
  return result
}

/// The send-mode capability a composer renders, with the CTO's no-queue rule
/// applied. Hand mirror of the desktop's `activeTurnSendModesForProvider` in
/// `AgentChatComposer.tsx`: the per-provider table stays untouched and the
/// filter is presentation only.
///
/// `liveRedirectOnly` is the CTO identity session. Every CTO-eligible provider
/// (see `ctoLiveRedirectProviders`) has at least one live-redirect mode, so the
/// filtered list is never empty there; if some other caller ever reaches this
/// path queue-only, keep its real menu rather than render an empty one. Mode
/// order is preserved, and `defaultMode` is `modes.first`, so dropping queue
/// also moves the default onto the first remaining mode.
func workChatActiveSendCapability(
  provider: String,
  liveRedirectOnly: Bool,
  runsInCloud: Bool = false,
  hostSupportsOpenCodeSteer: Bool,
  hostHasProviderProfiles: Bool = false
) -> WorkActiveSendCapability {
  let capability = WorkActiveSendCapability.forSession(
    provider: provider,
    runsInCloud: runsInCloud,
    hostSupportsOpenCodeSteer: hostSupportsOpenCodeSteer,
    hostHasProviderProfiles: hostHasProviderProfiles
  )
  guard liveRedirectOnly else { return capability }
  let liveRedirectModes = capability.modes.filter { $0 != .queue }
  guard !liveRedirectModes.isEmpty else { return capability }
  return WorkActiveSendCapability(
    modes: liveRedirectModes,
    agentLabel: capability.agentLabel,
    interruptContinues: capability.interruptContinues,
    inlineCarriesAttachments: capability.inlineCarriesAttachments
  )
}

/// What the prompt box asks the chat to do, in one object the chat refreshes
/// every time it draws. The box skips a redraw when its inputs are equal, so it
/// must not hold the closures of an older pass.
@MainActor
final class WorkChatComposerActions {
  /// The closures hold the chat, and the chat holds this object, so they are
  /// kept only while the chat is on screen.
  private(set) var isOnScreen = false
  var compactContext: () -> Void = {}
  var interrupt: @MainActor (AgentChatStopMode) async -> Void = { _ in }
  var openModelPicker: (() -> Void)?
  var openModelPickerForTagging: ((NSRange?) -> Void)?
  var insertTaggedModel: ((WorkModelOption, String?, String, NSRange?) -> Void)?
  var clearPendingBrowseMatch: (() -> Void)?
  var selectRuntimeMode: ((String) -> Void)?
  /// Gets a provider's agent ready on the chat's machine. Nil when the phone
  /// has no connection to it, or it rests.
  var prefetchAgent: ((String) -> Void)?
  var send: @MainActor (String, [WorkChatInputAttachment], WorkActiveSendMode) async -> Bool = { _, _, _ in false }
  var sendWithCompaction: (@MainActor (String, [WorkChatInputAttachment], WorkActiveSendMode, Bool) async -> Bool)?
  /// A send begins; `sent` follows when the machine took it.
  var sendStarts: () -> Void = {}
  var sent: () -> Void = {}
  /// Asked BEFORE the field is emptied (a chat that continues on another
  /// machine asks where the message goes). False keeps the draft untouched
  /// and shows no failure, because nothing was sent.
  var sendGate: (@MainActor (String) async -> Bool)?
  /// Sends the last message that did not go again (Turn ads on, `WorkFreeModelsAdsOffCard`).
  private(set) var resendStopped: (() -> Void)?

  /// `resend` sends the message that did not go; nil once one went. Not kept
  /// off screen (`isOnScreen`): a send can end after the chat closed.
  func noteStopped(_ resend: (() -> Void)?) {
    resendStopped = isOnScreen ? resend : nil
  }

  func appear() { isOnScreen = true }

  func disappear() {
    isOnScreen = false
    compactContext = {}
    interrupt = { _ in }
    openModelPicker = nil
    openModelPickerForTagging = nil
    insertTaggedModel = nil
    clearPendingBrowseMatch = nil
    selectRuntimeMode = nil
    prefetchAgent = nil
    send = { _, _, _ in false }
    sendWithCompaction = nil
    sendStarts = {}
    sent = {}
    sendGate = nil
    resendStopped = nil
  }
}

/// What the prompt box draws from the sync service. Taken with the chat's other
/// sync facts (`WorkSessionDestinationSyncInputs`): the box does not observe
/// the service, so a message about another chat never redraws it.
struct WorkComposerSyncInputs: Equatable {
  var hostSupportsOpenCodeSteer = false
  var canListDrafts = false
  var canCreateDraft = false
  /// The host takes the chunked file route, so a big paste may become a file.
  var takesFileAttachments = false
  /// This chat's spawned chats that are working now, read off the summary
  /// cache the Work list fills. The child-chat Stop choices appear only while
  /// there is one to stop, and only on a host that knows them: an older host
  /// reads an unknown mode as the default and would leave the children running.
  /// Child-chat stop modes shipped with `chat.restartSession`.
  var activeChildChatCount = 0

  @MainActor
  static func capture(syncService: SyncService, sessionId: String) -> WorkComposerSyncInputs {
    let parentId = sessionId.trimmingCharacters(in: .whitespacesAndNewlines)
    var children = 0
    if !parentId.isEmpty, syncService.supportsChatRemoteAction("chat.restartSession", sessionId: parentId) {
      for summary in syncService.chatSummaryCache.values
      where summary.orchestrationParentSessionId == parentId && summary.status == "active" {
        children += 1
      }
    }
    return WorkComposerSyncInputs(
      hostSupportsOpenCodeSteer: syncService.supportsOpenCodeInboxSteer,
      canListDrafts: syncService.canInvokeChatRemoteAction("chat.listDrafts", sessionId: sessionId),
      canCreateDraft: syncService.canInvokeChatRemoteAction("chat.createDraft", sessionId: sessionId),
      takesFileAttachments: syncService.supportsViewerRemoteAction(workChatFileAttachmentHostAction),
      activeChildChatCount: children
    )
  }
}

/// Everything the prompt box draws, compared so that a streamed word or a sync
/// message that changes none of it does not run the box again.
private struct WorkChatComposerCard: View, Equatable {
  let draftRef: WorkComposerDraftRef
  let sync: WorkComposerSyncInputs
  let chatSummary: WorkChatSummaryRenderContext
  /// The context meter rides the composer, as on desktop.
  let contextMeter: WorkComposerContextMeterModel?
  var compactFirstOffer: WorkCompactFirstOffer? = nil
  @Binding var compactFirstChoice: Bool?
  let sessionId: String
  let isPersonalChat: Bool
  let laneId: String
  let dictationTargetId: String
  let composerPlaceholder: String
  let canCompose: Bool
  let canSend: Bool
  let attachmentsAvailable: Bool
  let canUploadAttachments: Bool
  let sending: Bool
  let settingsMutationInFlight: Bool
  let codexFastModeOverride: Bool?
  let composerDraftRestore: WorkChatComposerDraftRestore?
  let draftPersistenceKey: String
  let liveRedirectOnlySends: Bool
  /// True while the assistant is streaming a response. Swaps the Send button
  /// Desktop parity: red bordered stop control in the composer while a turn is
  /// active (`border-red-500/25 bg-red-500/[0.08] text-red-400/80`).
  /// old full-width yellow slab that used to sit under the header.
  let showInterrupt: Bool
  let activeSendModesAvailable: Bool
  let queueAwareStopAvailable: Bool
  let interruptInFlight: Bool
  let canOpenModelPicker: Bool
  let canSelectRuntimeMode: Bool
  /// Pending thread comments will ride the next send, so an empty field may
  /// still send.
  var hasSendableThreadComments = false
  /// See `WorkChatSessionView.hostHasProviderProfiles`.
  var hostHasProviderProfiles = false
  /// The ads-off card above says why nothing was sent: no "Couldn't send" row with it.
  var adsOff = false

  static func == (lhs: WorkChatComposerCard, rhs: WorkChatComposerCard) -> Bool {
    lhs.draftRef === rhs.draftRef
      && lhs.sync == rhs.sync
      && lhs.chatSummary == rhs.chatSummary
      && lhs.contextMeter == rhs.contextMeter
      && lhs.compactFirstOffer == rhs.compactFirstOffer
      && lhs.sessionId == rhs.sessionId
      && lhs.isPersonalChat == rhs.isPersonalChat
      && lhs.laneId == rhs.laneId
      && lhs.dictationTargetId == rhs.dictationTargetId
      && lhs.composerPlaceholder == rhs.composerPlaceholder
      && lhs.canCompose == rhs.canCompose
      && lhs.canSend == rhs.canSend
      && lhs.attachmentsAvailable == rhs.attachmentsAvailable
      && lhs.canUploadAttachments == rhs.canUploadAttachments
      && lhs.sending == rhs.sending
      && lhs.settingsMutationInFlight == rhs.settingsMutationInFlight
      && lhs.codexFastModeOverride == rhs.codexFastModeOverride
      && lhs.composerDraftRestore == rhs.composerDraftRestore
      && lhs.draftPersistenceKey == rhs.draftPersistenceKey
      && lhs.liveRedirectOnlySends == rhs.liveRedirectOnlySends
      && lhs.showInterrupt == rhs.showInterrupt
      && lhs.activeSendModesAvailable == rhs.activeSendModesAvailable
      && lhs.queueAwareStopAvailable == rhs.queueAwareStopAvailable
      && lhs.interruptInFlight == rhs.interruptInFlight
      && lhs.canOpenModelPicker == rhs.canOpenModelPicker
      && lhs.canSelectRuntimeMode == rhs.canSelectRuntimeMode
      && lhs.hasSendableThreadComments == rhs.hasSendableThreadComments
      && lhs.hostHasProviderProfiles == rhs.hostHasProviderProfiles
      && lhs.adsOff == rhs.adsOff
  }

  var body: some View {
    WorkChatComposerDraftInput(
      draftRef: draftRef,
      sync: sync,
      chatSummary: chatSummary,
      contextMeter: contextMeter,
      compactFirstOffer: compactFirstOffer,
      compactFirstChoice: $compactFirstChoice,
      sessionId: sessionId,
      isPersonalChat: isPersonalChat,
      laneId: laneId,
      dictationTargetId: dictationTargetId,
      composerPlaceholder: composerPlaceholder,
      canCompose: canCompose,
      canSend: canSend,
      attachmentsAvailable: attachmentsAvailable,
      canUploadAttachments: canUploadAttachments,
      sending: sending,
      settingsMutationInFlight: settingsMutationInFlight,
      codexFastModeOverride: codexFastModeOverride,
      composerDraftRestore: composerDraftRestore,
      draftPersistenceKey: draftPersistenceKey,
      liveRedirectOnlySends: liveRedirectOnlySends,
      showInterrupt: showInterrupt,
      activeSendModesAvailable: activeSendModesAvailable,
      queueAwareStopAvailable: queueAwareStopAvailable,
      interruptInFlight: interruptInFlight,
      canOpenModelPicker: canOpenModelPicker,
      canSelectRuntimeMode: canSelectRuntimeMode,
      hasSendableThreadComments: hasSendableThreadComments,
      hostHasProviderProfiles: hostHasProviderProfiles,
      adsOff: adsOff,
      // The saved draft is in the field on its first frame.
      draftState: WorkChatComposerDraftState.opened(persistenceKey: draftPersistenceKey)
    )
  }
}

private struct WorkChatComposerDraftInput: View {
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.workChatAttachIssue) private var onAttachIssue
  @Environment(\.workChatAttachGitHubIssue) private var onAttachGitHubIssue
  @Environment(\.workChatComposerMachineName) private var machineName
  @Environment(\.workMentionDestination) private var mentionDestination
  @Environment(\.workChatComposerLaneMove) private var laneMove
  @Environment(\.verticalSizeClass) private var verticalSizeClass
  let draftRef: WorkComposerDraftRef
  let sync: WorkComposerSyncInputs
  let chatSummary: WorkChatSummaryRenderContext
  let contextMeter: WorkComposerContextMeterModel?
  var compactFirstOffer: WorkCompactFirstOffer? = nil
  @Binding var compactFirstChoice: Bool?
  let sessionId: String
  let isPersonalChat: Bool
  let laneId: String
  let dictationTargetId: String
  let composerPlaceholder: String
  let canCompose: Bool
  let canSend: Bool
  let attachmentsAvailable: Bool
  let canUploadAttachments: Bool
  let sending: Bool
  let settingsMutationInFlight: Bool
  let codexFastModeOverride: Bool?
  let composerDraftRestore: WorkChatComposerDraftRestore?
  /// Key this chat's unsent text is persisted under, so leaving and coming back
  /// restores it (matching desktop). Empty disables persistence.
  let draftPersistenceKey: String
  /// CTO session: the queue mode is filtered out of this composer's menu. See
  /// `workChatActiveSendCapability`.
  let liveRedirectOnlySends: Bool
  let showInterrupt: Bool
  let activeSendModesAvailable: Bool
  let queueAwareStopAvailable: Bool
  let interruptInFlight: Bool
  let canOpenModelPicker: Bool
  let canSelectRuntimeMode: Bool
  /// Pending thread comments will ride the next send, so an empty field may
  /// still send.
  var hasSendableThreadComments = false
  /// See `WorkChatSessionView.hostHasProviderProfiles`.
  var hostHasProviderProfiles = false
  /// The ads-off card above says why nothing was sent: no "Couldn't send" row with it.
  var adsOff = false

  /// For actions only. What the box draws from the service is in `sync`.
  private var syncService: SyncService { SyncMenuSafePublisher.shared.service }
  private var actions: WorkChatComposerActions { draftRef.actions }
  @Environment(\.colorScheme) private var colorScheme
  @StateObject var draftState: WorkChatComposerDraftState
  @StateObject private var suggestionController = WorkComposerSuggestionController()
  @StateObject private var dictationCoordinator = DictationInsertionCoordinator()
  @EnvironmentObject private var dictationController: DictationController
  private var isDictating: Bool {
    dictationController.activeTargetId == dictationTargetId && dictationController.isPresentingRecording
  }
  @State private var inputAttachments: [WorkChatInputAttachment] = []
  /// Set by a tap on an image or file pill; the tray opens that preview.
  @State private var attachmentPreviewRequest: UUID?
  @State private var presentedPicker: WorkComposerPicker?
  /// Collapsed composer: the keyboard is down and the card is one capsule —
  /// [⋯ menu] [one-line field] [send / stop]. It follows focus: the field
  /// losing focus folds the card, gaining it unfolds it to the full composer
  /// with its controls row. A view mode only — nothing is unstaged. The
  /// compact (CTO) composer keeps its own single-row layout and only folds on
  /// the swipe.
  @State private var composerCollapsed = true
  /// Refs restored from the persisted draft are adopted once, not on every
  /// re-render of the same key.
  @State private var restoredDraftKey = ""
  /// The key whose saved attachments are being brought back right now. The
  /// tray is not that draft's yet, so nothing may be persisted over it.
  @State private var restoringDraftKey: String?
  /// The newest `restoreDraftAttachments` run. A run that finishes after a
  /// newer one started (for the same chat, too) touches neither key above.
  @State private var restoreAttemptToken: UUID?
  /// Set when `unresolvedRestoreKey`'s restore brought a ref back that the
  /// host could not answer. While the tray still matches the restored set
  /// (`unresolvedRestoreSignature`), no autosave rewrites that stored entry:
  /// it is the copy that still names every slot. Any change to the tray, a
  /// send, or leaving the chat ends the hold.
  @State private var unresolvedRestoreKey: String?
  @State private var unresolvedRestoreSignature: String?
  @State private var stopMode: AgentChatStopMode = .stopAndClear
  @State private var activeSendMode: WorkActiveSendMode = .inline
  /// Set when a send came back unsent. Drives the one retry row above the
  /// field; cleared by the next attempt and by a chat switch.
  @State private var sendFailureNotice: String?
  /// Mode the failed send used, so Retry repeats that send rather than
  /// silently downgrading an interrupt to a staged message.
  @State private var lastSendMode: WorkActiveSendMode = .queue
  /// True while this composer is the one on screen. An inspect handoff with no
  /// session id (a viewer opened outside a chat) goes to the visible chat of
  /// its lane, and only that one.
  @State private var isOnScreen = false

  /// Answers one Live Inspect request against this draft. Nothing is sent:
  /// an insert appends its text block and attaches its picture (all or
  /// nothing), a remove takes back exactly what an insert added, and a
  /// replace swaps the picture for the marked-up one. The first matching
  /// composer claims the request and replies; see `LiveInspectComposerHandoff`.
  private func acceptLiveInspectHandoff(_ handoff: LiveInspectComposerHandoff) {
    let chatId = sessionId.trimmingCharacters(in: .whitespacesAndNewlines)
    let handoffChatId = handoff.sessionId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let matchesChat = !handoffChatId.isEmpty && handoffChatId == chatId
    let matchesVisibleLane = handoffChatId.isEmpty
      && isOnScreen
      && !laneId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      && handoff.laneId == laneId
    guard matchesChat || matchesVisibleLane, handoff.claim() else { return }

    switch handoff.request {
    case .insert(let text, let image, let attachmentId):
      var next = inputAttachments
      next.removeAll { $0.filename == "attachment-limit" }
      if let image {
        guard attachmentsAvailable, !restoringThisDraft else { return handoff.reply(.attachmentsUnavailable) }
        guard next.count < workChatInputAttachmentLimit else { return handoff.reply(.attachmentLimit) }
        guard let attachment = liveInspectAttachment(image, id: attachmentId ?? UUID()) else {
          return handoff.reply(.attachmentsUnavailable)
        }
        next.append(attachment)
        inputAttachments = next
      }
      let block = text.trimmingCharacters(in: .whitespacesAndNewlines)
      if !block.isEmpty {
        draftState.text = draftState.trimmedText.isEmpty ? block : draftState.text + "\n\n" + block
      }
      if composerCollapsed { applyFold(.expand) }
      handoff.reply(.attached)

    case .remove(let text, let attachmentId):
      if let attachmentId {
        inputAttachments.removeAll { $0.id == attachmentId }
      }
      if let block = text?.trimmingCharacters(in: .whitespacesAndNewlines), !block.isEmpty {
        draftState.text = liveInspectTextRemovingBlock(block, from: draftState.text)
      }
      handoff.reply(.removed)

    case .replaceImage(let replacing, let image, let attachmentId):
      guard attachmentsAvailable else { return handoff.reply(.attachmentsUnavailable) }
      var next = inputAttachments
      next.removeAll { $0.filename == "attachment-limit" }
      let index = next.firstIndex { $0.id == replacing }
      guard index != nil || next.count < workChatInputAttachmentLimit else {
        return handoff.reply(.attachmentLimit)
      }
      guard let attachment = liveInspectAttachment(image, id: attachmentId) else {
        return handoff.reply(.attachmentsUnavailable)
      }
      if let index {
        next[index] = attachment
      } else {
        next.append(attachment)
      }
      inputAttachments = next
      handoff.reply(.attached)
    }
  }

  private func liveInspectAttachment(_ image: UIImage, id: UUID) -> WorkChatInputAttachment? {
    workChatInputAttachment(from: image, filename: "inspect-\(id.uuidString.prefix(8)).jpg", id: id)
  }

  private var hasSendableDraftOrAttachment: Bool {
    draftState.hasSendableText || !workChatInputReadyAttachments(inputAttachments).isEmpty
      || hasSendableThreadComments
  }

  /// One capability lookup for the whole active-turn send affordance. See
  /// `WorkActiveSendCapability` for the table it mirrors, and
  /// `workChatActiveSendCapability` for the CTO's no-queue filter.
  private var activeSendCapability: WorkActiveSendCapability {
    workChatActiveSendCapability(
      provider: chatSummary.provider,
      liveRedirectOnly: liveRedirectOnlySends,
      runsInCloud: false,
      hostSupportsOpenCodeSteer: sync.hostSupportsOpenCodeSteer,
      hostHasProviderProfiles: hostHasProviderProfiles
    )
    // A draft the live turn cannot carry is not
    // offered "Send during turn"; the default falls to "Send after turn".
    .withholdingInline(forAttachmentTypes: inputAttachmentTypes)
  }

  private var inputAttachmentTypes: [String] {
    inputAttachments.map { $0.kind.rawValue }
  }

  /// Why this draft cannot be sent during the turn, shown in the send hint.
  private var draftInlineBlockedReason: String? {
    guard showInterrupt else { return nil }
    return WorkActiveSendCapability.forProvider(chatSummary.provider)
      .inlineAttachmentBlockReason(attachmentTypes: inputAttachmentTypes)
  }

  /// Derived rather than stored, so switching providers can never leave a mode
  /// selected that the new provider cannot honor.
  private var effectiveActiveSendMode: WorkActiveSendMode {
    activeSendCapability.modes.contains(activeSendMode)
      ? activeSendMode
      : activeSendCapability.defaultMode
  }

  /// A single mode is not a choice: queue-only providers get the plain send
  /// button, matching the desktop composer.
  private var activeSendModePickerVisible: Bool {
    // A CTO draft with attachments can be left with interrupt alone. It
    // still needs the split button: the plain button stages, which the CTO
    // turns into the inline send its attachments cannot take.
    activeSendModesAvailable
      && (activeSendCapability.modes.count > 1
        || (draftInlineBlockedReason != nil && !activeSendCapability.modes.contains(.queue)))
  }

  /// Where this chat's remembered send mode lives. Blank for the projectless
  /// "new chat" composers, which have no session to remember against.
  private var activeSendModeStorageKey: String {
    WorkActiveSendModeStore.chatKey(sessionId: sessionId)
  }

  /// Restores the remembered mode for this chat, falling back to the provider
  /// default when nothing is stored or the stored mode is one this provider
  /// cannot honor.
  private func restoreActiveSendMode() {
    let remembered = WorkActiveSendModeStore.load(activeSendModeStorageKey)
    activeSendMode = remembered.flatMap { mode in
      activeSendCapability.modes.contains(mode) ? mode : nil
    } ?? activeSendCapability.defaultMode
  }

  private var activeSendAgentLabel: String { activeSendCapability.agentLabel }

  private var activeSendInterruptContinues: Bool { activeSendCapability.interruptContinues }

  private func activeSendModeTitle(_ mode: WorkActiveSendMode) -> String {
    switch mode {
    case .queue: return "Send after turn"
    case .interrupt: return activeSendInterruptContinues ? "Interrupt & continue" : "Interrupt & send"
    case .inline: return "Send during turn"
    }
  }

  private func activeSendModeIcon(_ mode: WorkActiveSendMode) -> String {
    switch mode {
    case .queue: return "clock"
    case .interrupt: return "bolt.fill"
    case .inline: return "arrow.turn.down.right"
    }
  }

  private var draftsAvailable: Bool {
    !isPersonalChat && sync.canListDrafts
  }

  /// The fold is a gesture, not a control: a downward swipe anywhere on the
  /// card puts the keyboard away and folds the field to one line, and an upward
  /// swipe (or a tap into the field, or on the compact tray) brings both back.
  /// The old dedicated button cost the composer a whole row above the field,
  /// and a keyboard toolbar item cannot work here at all — a toolbar is scoped
  /// to the view that mounts it, and it disappears with the keyboard, which is
  /// exactly when the user needs the way back.
  private var foldState: WorkComposerFoldState {
    WorkComposerFoldState(collapsed: composerCollapsed, focused: draftState.isFocused)
  }

  /// Applies a fold intent. The height change rides one spring; the focus
  /// change is deliberately outside it, because the keyboard runs its own
  /// animation and driving it from here animates the fold twice.
  private func applyFold(_ intent: WorkComposerFoldIntent) {
    let next = workComposerFoldTransition(foldState, intent: intent, canCompose: canCompose)
    if next.collapsed != composerCollapsed {
      withAnimation(reduceMotion ? nil : workComposerFoldAnimation) {
        composerCollapsed = next.collapsed
      }
    }
    if next.focused != draftState.isFocused {
      draftState.isFocused = next.focused
    }
  }

  /// Whether a big text paste may become a file here: the host must take the
  /// chunked file route, and personal chats are images-only.
  private var acceptsPastedFiles: Bool {
    canAttachNow
      && attachmentsAvailable
      && !isPersonalChat
      && sync.takesFileAttachments
  }

  /// The folded one-line capsule. The CTO (compact) composer folds the same
  /// way now.
  private var showsFoldedCapsule: Bool {
    composerCollapsed
  }

  /// This chat's saved attachments are still coming back. The field may
  /// already show the saved text, but the tray is not the draft's yet.
  private var restoringThisDraft: Bool {
    restoringDraftKey != nil && restoringDraftKey == draftPersistenceKey
  }

  /// No send (or retry) while the draft restores: it would send the
  /// half-restored tray and write that over the saved draft.
  private var canSendNow: Bool {
    canSend && !restoringThisDraft
  }

  /// No new attachment while the draft restores: a tile staged now would be
  /// numbered against the empty tray, so its `[Image #k]` would collide with
  /// the saved text's, and it could push a saved slot past the limit.
  private var canAttachNow: Bool {
    canCompose && !restoringThisDraft
  }

  private var sendEnabled: Bool {
    workChatInputCanSend(
      text: draftState.text,
      attachments: inputAttachments,
      baseEnabled: canSendNow,
      canUploadAttachments: canUploadAttachments,
      hasSendableThreadComments: hasSendableThreadComments
    )
  }

  /// The composer's one send path, shared by the send button and the retry row.
  ///
  /// Order matters: the outgoing text and attachments are written to this
  /// chat's stored draft BEFORE the field and tray are emptied, and only
  /// released once the host confirms. A send that hangs or fails therefore
  /// leaves the message recoverable — leaving the chat mid-send used to discard
  /// it entirely.
  @MainActor
  private func performSend(mode: WorkActiveSendMode) {
    guard sendEnabled else { return }
    // The keyboard can hold an autocorrect it has not applied. Ending editing
    // applies it and publishes the text, so the send reads the final words.
    UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
    if let sendGate = actions.sendGate {
      let text = draftState.text
      Task { @MainActor in
        guard await sendGate(text) else { return }
        sendNow(mode: mode)
      }
      return
    }
    sendNow(mode: mode)
  }

  @MainActor
  private func sendNow(mode: WorkActiveSendMode) {
    guard sendEnabled else { return }
    let key = draftPersistenceKey
    let pendingSend = draftState.beginPendingSend()
    let originalText = pendingSend.text
    let outgoingAttachments = workChatInputReadyAttachments(inputAttachments)
    let text = workChatOutgoingText(originalText, attachmentCount: outgoingAttachments.count)
    let restoredAttachments = inputAttachments
    // A send writes the tray it sends, so an unresolved restore's hold ends.
    clearUnresolvedRestoreHold()
    // The text was numbered against the whole tray; text and numbering go in
    // one write so a restore after a failed send renumbers correctly.
    workChatPersistComposerAttachments(
      outgoingAttachments,
      numberedAs: restoredAttachments,
      text: originalText,
      for: key
    )
    inputAttachments.removeAll()
    sendFailureNotice = nil
    lastSendMode = mode
    // Taken now: leaving the chat right after the tap must not lose the send.
    let send = actions.send
    let sendWithCompaction = actions.sendWithCompaction
    actions.sendStarts()
    Task { @MainActor in
      let sent: Bool
      if let offer = compactFirstOffer, offer.isEligible(at: Date()), let sendWithCompaction {
        let enabled = compactFirstChoice ?? (offer.mode == "always")
        compactFirstChoice = nil
        sent = await sendWithCompaction(text, outgoingAttachments, mode, enabled)
      } else {
        sent = await send(text, outgoingAttachments, mode)
      }
      // Drops the stored draft only on a confirmed send; a failure keeps it, so
      // the composer copy below and the stored copy stay the same message.
      draftState.finishPendingSend(pendingSend, sent: sent)
      if sent {
        // The refs were consumed by the send; drop the upload tracking so a
        // later attachment can never reuse a sent message's ref.
        WorkComposerAttachmentUploads.shared.release(restoredAttachments.map(\.id))
        WorkImageAnnotationOriginals.shared.forget(restoredAttachments.map(\.id))
        actions.noteStopped(nil)
        actions.sent()
      } else {
        inputAttachments = restoredAttachments
        draftState.restoreUnsentText(originalText)
        actions.noteStopped { performSend(mode: mode) }
        sendFailureNotice = workChatAttachmentUploadTimedOutMessage
      }
    }
  }

  /// One plain sentence and a tap target, directly above the field the message
  /// was just restored into.
  @ViewBuilder
  private var sendFailureRow: some View {
    if let sendFailureNotice, !adsOff {
      Button {
        performSend(mode: lastSendMode)
      } label: {
        HStack(spacing: 6) {
          Image(systemName: "exclamationmark.triangle.fill")
            .font(.caption2)
          Text(sendFailureNotice)
            .font(.caption)
          Spacer(minLength: 0)
        }
        .foregroundStyle(ADEColor.danger)
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
          ADEColor.danger.opacity(0.12),
          in: RoundedRectangle(cornerRadius: 8, style: .continuous)
        )
      }
      .buttonStyle(.plain)
      .disabled(!canSendNow)
      .accessibilityIdentifier("Work.Chat.Composer.SendFailure")
      .accessibilityLabel(sendFailureNotice)
      .accessibilityHint("Sends this message again")
    }
  }

  private var attachmentTray: some View {
    WorkChatInputAttachmentTray(
      attachments: $inputAttachments,
      compact: composerCollapsed,
      onExpand: { applyFold(.expand) },
      chatSessionId: sessionId.isEmpty ? nil : sessionId,
      openRequest: $attachmentPreviewRequest,
      draftKey: draftPersistenceKey.isEmpty ? nil : draftPersistenceKey
    )
  }

  /// Text lines the field may grow to.
  ///
  /// Deliberately NOT tied to the fold: re-measuring the `UITextView` mid-fold
  /// re-lays the whole draft out on a background hop that lands outside the
  /// animation, which is what made a long draft fold in steps. The folded card
  /// clips the same measured field instead (`collapsed:` below).
  /// Fewer lines before the field scrolls in a short window, so a long
  /// draft never takes the thread's whole height.
  private var composerMaxLines: Int { verticalSizeClass == .compact ? 3 : 6 }

  /// The app's one prompt box (`ADEGlassComposerCard`): folded to
  /// [⋯][one-line field][send/stop], unfolded on focus to the field plus the
  /// model/access controls row. The CTO's composer is this same card.
  var body: some View {
    // Nothing is stacked over the card here: pills and notices ride the chat's
    // one pill row (`composerPillRow`).
    ADEGlassComposerCard(
      collapsed: showsFoldedCapsule,
      isDictating: isDictating,
      // No send-mode hint under the draft: the mode lives in "Stop and send
      // settings", and the line only took room from the prompt.
      hint: nil,
      onFold: { intent in
        // The card's simultaneous drag also sees swipes inside the results.
        guard !suggestionController.isVisible, suggestionController.editingSegment == nil else { return }
        applyFold(intent)
      },
      accessory: {
        sendFailureRow

        if !composerCollapsed {
          WorkComposerSuggestionStrip(controller: suggestionController)
            .animation(reduceMotion ? nil : .smooth(duration: 0.16), value: suggestionController.isVisible)
        }

        attachmentTray
      },
      field: {
        WorkChatComposerTextField(
          draftState: draftState,
          controller: suggestionController,
          canCompose: canCompose,
          placeholder: composerPlaceholder,
          acceptsPastedImages: canCompose && attachmentsAvailable && !restoringThisDraft,
          onPasteImages: { images in
            workChatInputPasteImages(images, into: $inputAttachments)
          },
          attachments: $inputAttachments,
          acceptsPastedFiles: acceptsPastedFiles,
          onOpenAttachment: { attachmentPreviewRequest = $0 },
          maxLines: composerMaxLines,
          collapsed: composerCollapsed,
          onFoldSwipeDown: { applyFold(.collapse) }
        )
      },
      menu: {
        composerOverflowMenu()
      },
      controls: {
        // A side chat stays read-only: its strip offers the model (its main
        // chat's provider only) and no mode or access controls.
        WorkComposerChipStrip(
          chatSummary: chatSummary,
          settingsMutationInFlight: settingsMutationInFlight,
          codexFastModeOverride: codexFastModeOverride,
          onOpenModelPicker: canOpenModelPicker ? { [actions] in actions.openModelPicker?() } : nil,
          onSelectRuntimeMode: canSelectRuntimeMode ? { [actions] mode in actions.selectRuntimeMode?(mode) } : nil,
          // The computer button's icon stays when the model name is cut.
          roomAfter: machineName == nil ? 0 : 16
        )

        DictationRawUndoChip(coordinator: dictationCoordinator, draft: $draftState.text)

        if !isDictating, let machineName {
          WorkComposerMachineTag(name: machineName, onMove: laneMove?.open)
        }
      },
      trailing: {
        if !isDictating, let contextMeter {
          WorkComposerContextMeter(
            model: contextMeter,
            onCompact: contextMeter.compact == .ready ? { [actions] in actions.compactContext() } : nil
          )
        }

        composerDictationControl

        if !isDictating {
          sendOrInterruptControls()
        }
      }
    )
    .onAppear {
      configureSuggestionController()
      draftRef.state = draftState
    }
    // The notice about an unsent draft stands in the pill row, outside this box.
    .onChange(of: draftState.trimmedText.isEmpty, initial: true) { _, isEmpty in
      if draftRef.hasUnsentText == isEmpty { draftRef.hasUnsentText = !isEmpty }
    }
    #if DEBUG
    // Scroll-bench fixture: `-adeBenchFocusComposer` raises the keyboard once
    // the thread has settled, so the expanded composer can be captured.
    .task {
      guard ProcessInfo.processInfo.arguments.contains("-adeBenchFocusComposer") else { return }
      try? await Task.sleep(for: .milliseconds(3500))
      applyFold(.expand)
    }
    #endif
    // Bind before applying a restore: `bind` only seeds an empty field, so a
    // failed-send restore that runs first would be preserved either way, but
    // binding first keeps the persisted key correct for the very first autosave.
    .task(id: draftPersistenceKey) {
      stopMode = AgentChatStopMode(rawValue: UserDefaults.standard.string(forKey: "\(draftPersistenceKey).stopMode") ?? "")
        ?? WorkChatStopCapability.defaultMode
      restoreActiveSendMode()
      draftState.bind(persistenceKey: draftPersistenceKey)
    }
    .task(id: composerDraftRestore?.id) {
      draftState.applyRestore(composerDraftRestore)
    }
    // A keystroke in a chat on an ADE Cloud computer keeps that computer
    // awake (`SyncService.noteChatTyping`). Only a focused field counts: a
    // restored or seeded draft is not typing, and a chat left open sends nothing.
    .onReceive(draftState.$text.dropFirst()) { text in
      guard draftState.isFocused, !isPersonalChat, let composerChatSessionId,
            !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
      syncService.noteChatTyping(sessionId: composerChatSessionId, modelId: chatSummary.currentModelId)
    }
    // A scene's button put a reply in this chat's prompt box. Never sent here.
    .onReceive(WorkSceneReplyCenter.replies) { request in
      guard request.sessionId == sessionId else { return }
      draftState.applySceneReply(request.text)
    }
    // Live Inspect's "Add to chat" (and its Undo, and Done's marked-up
    // picture) land here: this chat's composer answers when the handoff names
    // this chat, or when it names only this lane and this is the chat on screen.
    .onReceive(NotificationCenter.default.publisher(for: .liveInspectComposerHandoff)) { notification in
      guard let handoff = notification.object as? LiveInspectComposerHandoff else { return }
      acceptLiveInspectHandoff(handoff)
    }
    .onAppear { isOnScreen = true }
    .onDisappear { isOnScreen = false }
    // The 400ms autosave debounce can't survive a navigation pop; flush here so
    // backing out of a chat mid-sentence keeps the sentence.
    .onDisappear { draftState.flushDraft() }
    // A provider change is: the new runtime may have no inline channel at all,
    // so anything it cannot honor snaps back to that provider's default.
    .onChange(of: chatSummary.provider) { _, _ in
      if !activeSendCapability.modes.contains(activeSendMode) {
        activeSendMode = activeSendCapability.defaultMode
      }
      configureSuggestionController()
    }
    .onChange(of: mentionDestination, initial: true) { _, next in
      suggestionController.bindModels(to: next, using: syncService)
    }
    .onChange(of: laneId) { _, _ in configureSuggestionController() }
    .onChange(of: sessionId) { _, _ in configureSuggestionController() }
    .onChange(of: chatSummary.offersSideChat) { _, _ in configureSuggestionController() }
    .workChatAttachmentPicker(
      isPresented: $presentedPicker.isPresenting(.photos),
      attachments: $inputAttachments,
      onDismiss: { applyFold(.expand) }
    )
    .workChatFileAttachmentPickers(
      presentedPicker: $presentedPicker,
      attachments: $inputAttachments,
      onDismiss: { applyFold(.expand) }
    )
    // Typing is the escape from the collapsed state, so it is never a mode the
    // user has to work out how to leave.
    .onChange(of: draftState.isFocused) { _, focused in
      // The full composer is the keyboard-up state; putting the keyboard away
      // (a scroll, a sheet, the swipe) folds it back to the capsule.
      let collapsed = !focused
      guard collapsed != composerCollapsed else { return }
      withAnimation(reduceMotion ? nil : workComposerFoldAnimation) { composerCollapsed = collapsed }
    }
    // Stage every ready attachment on the host the moment it lands, then persist
    // the refs. Uploading on attach is what makes the draft persistable (refs,
    // not bytes) and what lets the send button stay live while bytes are still
    // moving.
    .task(id: attachmentSignature) {
      beginAttachmentUploads()
      // Persist now, before any upload lands: a new tile keeps its place and
      // id on disk (as cached bytes) even if the app dies mid-upload. The
      // write below swaps in the host ref under the same id.
      persistDraftAttachments(for: draftPersistenceKey)
      for attachment in inputAttachments where attachment.isReady && attachment.hostRef == nil {
        _ = await WorkComposerAttachmentUploads.shared.resolve(attachment.id)
      }
      guard !Task.isCancelled else { return }
      persistDraftAttachments(for: draftPersistenceKey)
    }
    // Ads turned on, or another model picked: the row would name a failure that is over.
    .onChange(of: adsOff) { _, off in
      if !off { sendFailureNotice = nil }
    }
    .task(id: draftPersistenceKey) {
      // A failure notice belongs to the chat it happened in.
      sendFailureNotice = nil
      await restoreDraftAttachments()
    }
    // A navigation pop beats the upload wait above; write what is known now so
    // backing out mid-upload still keeps the attachment.
    .onDisappear { persistDraftAttachments(for: draftPersistenceKey) }
  }

  /// Changes when an attachment is added, removed, or finishes preparing —
  /// the three moments an upload or a re-persist is owed.
  private var attachmentSignature: String { workChatAttachmentSignature(inputAttachments) }

  private var composerChatSessionId: String? {
    sessionId.isEmpty ? nil : sessionId
  }

  @MainActor
  private func beginAttachmentUploads() {
    guard canUploadAttachments else { return }
    // No live link to upload to: the send carries the bytes to the account.
    if let composerChatSessionId, syncService.chatSendsThroughCloudAccount(sessionId: composerChatSessionId) { return }
    for attachment in inputAttachments where attachment.isReady && attachment.hostRef == nil {
      WorkComposerAttachmentUploads.shared.begin(
        attachment,
        syncService: syncService,
        chatSessionId: composerChatSessionId,
        projectId: nil,
        projectRootPath: nil
      )
    }
  }

  /// Writes refs for everything the host already holds, and bytes (to the
  /// purgeable cache) only for what it does not — the offline leg.
  ///
  /// Skipped while a send for this key is still in flight: the send already
  /// wrote the outgoing set and then emptied the tray, so running this again
  /// would persist that emptiness over the very payload the user must get back
  /// if the send never confirms.
  ///
  /// Also skipped while the tray does not hold `key`'s draft yet (before its
  /// restore ran, or while it is still running): persisting the empty tray of
  /// a freshly mounted composer would wipe the very draft about to come back.
  /// And skipped while an unresolved restore's hold stands for `key`
  /// (`unresolvedRestoreHolds`): the stored entry still names the slots the
  /// host could not answer, and rewriting it from the tray would drop them.
  ///
  /// The text goes in the same write when this composer's text is `key`'s.
  @MainActor
  private func persistDraftAttachments(for key: String) {
    guard !draftState.isSendInFlight(for: key),
          restoredDraftKey == key,
          restoringDraftKey != key,
          !unresolvedRestoreHolds(for: key) else { return }
    // The one place annotation originals are dropped (besides a confirmed
    // send): this chat's originals whose image is no longer staged here.
    // Behind the same guards, so an unconfirmed send's emptied tray does not
    // cost its images their revert; scoped to `key`, so another chat's
    // originals are never touched.
    WorkImageAnnotationOriginals.shared.retain(only: Set(inputAttachments.map(\.id)), forOwner: key)
    workChatPersistComposerAttachments(
      inputAttachments,
      text: draftState.boundPersistenceKey == key ? draftState.text : nil,
      for: key
    )
  }

  /// Restores the staged attachments for this chat one slot at a time, in the
  /// order they were staged and under the ids they had: each slot from its
  /// host ref, or from its own cached bytes when that one ref is gone, or as a
  /// ref-only tile when the host could not be reached. Tokens in the text
  /// follow (`[Image #k]` is renumbered around a slot saved nowhere), and the
  /// result is written back at once so the stored text and numbering agree
  /// again — unless a ref went unresolved, when the stored entry is left
  /// exactly as it was for the host to answer next time.
  ///
  /// A cancelled restore (the key changed, the view went away) touches
  /// nothing: the stored entry stays whole and the next run starts over.
  @MainActor
  private func restoreDraftAttachments() async {
    let key = draftPersistenceKey
    guard restoredDraftKey != key else { return }
    let attemptToken = UUID()
    restoreAttemptToken = attemptToken
    let previousKey = restoredDraftKey
    if !previousKey.isEmpty, previousKey != key {
      // The visible attachments belong to the chat we just left. Flush them
      // under that key and clear, exactly as `bind` does for the text. Not the
      // text: the field may already show the new chat's.
      if !draftState.isSendInFlight(for: previousKey),
         restoringDraftKey != previousKey,
         !unresolvedRestoreHolds(for: previousKey) {
        workChatPersistComposerAttachments(inputAttachments, for: previousKey)
      }
      // Keep upload entries alive across navigation. Cancelling this local
      // Task does not abort the host's chunked command, so releasing here
      // would let the restored draft start a duplicate upload under the same
      // bytes. The persisted id lets the next composer reuse the entry; the
      // bounded tracker drops old entries when it reaches its cap.
      inputAttachments = []
    }
    // A hold belongs to the tray that was restored; this tray is another.
    clearUnresolvedRestoreHold()
    // Any older run is superseded by this one's token and will not clear its
    // own marker, so this run drops it once the old tray is flushed.
    restoringDraftKey = nil
    restoredDraftKey = key
    guard !key.isEmpty, inputAttachments.isEmpty,
          let entry = WorkComposerDraftStore.loadEntry(key),
          !entry.attachments.isEmpty || !entry.localFiles.isEmpty || !entry.attachmentOrder.isEmpty
    else { return }
    restoringDraftKey = key
    let service = syncService
    let chatSessionId = composerChatSessionId
    let owner = entry.attachmentOwner
    let restore: WorkChatDraftAttachmentRestore
    do {
      restore = try await workChatRestoreDraftAttachments(entry, for: key) { ref, id in
        try await workChatInputAttachment(
          fromRef: ref,
          id: id,
          syncService: service,
          chatSessionId: chatSessionId,
          projectId: owner?.projectId,
          projectRootPath: owner?.rootPath
        )
      }
    } catch {
      // Only cancellation reaches here. Mark `key` as never restored (not
      // `previousKey`: that tray was already flushed and cleared, and naming
      // it again would flush the empty tray over its draft), so no autosave
      // can write over the stored entry and the next run restores it again.
      abandonDraftRestore(key, attemptToken: attemptToken)
      return
    }
    // A newer run owns the keys and the tray now.
    guard restoreAttemptToken == attemptToken else { return }
    if restoringDraftKey == key { restoringDraftKey = nil }
    guard !Task.isCancelled else {
      abandonDraftRestore(key, attemptToken: attemptToken)
      return
    }
    guard draftPersistenceKey == key, restoredDraftKey == key else { return }
    // Attaching is off while the restore runs (`canAttachNow`), so `current`
    // is normally empty. Anything that still arrived stays, after the
    // restored tiles; past the limit, the newest arrivals give way to the
    // saved slots and the limit notice says so, rather than dropping either
    // silently.
    let current = inputAttachments.filter { !workChatInputAttachmentIsLimitNotice($0) }
    let currentIds = Set(current.map(\.id))
    let combined = restore.attachments.filter { !currentIds.contains($0.id) } + current
    var merged = Array(combined.prefix(workChatInputAttachmentLimit))
    if combined.count > workChatInputAttachmentLimit {
      merged.append(WorkChatInputAttachment(
        filename: "attachment-limit",
        state: .failed("You can attach up to \(workChatInputAttachmentLimit) attachments at a time.")
      ))
    }
    // The saved text was numbered against the saved slots. If the field does
    // not hold it yet, the store's copy is renumbered and `bind` picks it up.
    // A field that gained tiles meanwhile also holds their tokens, numbered
    // against a different tray; renumbering by the saved numbering would move
    // those onto saved slots, so that text is left exactly as written.
    let textIsBound = draftState.boundPersistenceKey == key
    let previousText = textIsBound ? draftState.text : entry.text
    let renumbered: String
    if textIsBound {
      renumbered = current.isEmpty ? restore.renumberedText(draftState.text, against: merged) : draftState.text
      if renumbered != draftState.text {
        draftState.text = renumbered
      }
    } else {
      renumbered = restore.renumberedText(entry.text, against: merged)
    }
    if merged.map(\.id) != inputAttachments.map(\.id) {
      inputAttachments = merged
    }
    // An unresolved ref came back as a ref-only tile, so the tray still names
    // every saved slot; but the stored entry is the copy that must survive,
    // so it is not rewritten from a restore that could not reach the host,
    // now or by the autosave the new tray signature starts. Exception: when a
    // cache-only slot was dropped and the text was renumbered, save the
    // renumbered text with its matching ordinal map and the preserved ref-only
    // tiles in one write, so the text autosave cannot pair new ordinals with
    // the stale map on the next reopen.
    if restore.hasUnresolvedRefs {
      unresolvedRestoreKey = key
      unresolvedRestoreSignature = workChatAttachmentSignature(merged)
      if (renumbered != entry.text || renumbered != previousText), !draftState.isSendInFlight(for: key) {
        workChatPersistComposerAttachments(
          merged,
          text: renumbered,
          owner: entry.attachmentOwner,
          for: key
        )
      }
      return
    }
    guard !draftState.isSendInFlight(for: key) else { return }
    workChatPersistComposerAttachments(merged, text: renumbered, owner: entry.attachmentOwner, for: key)
  }

  /// Whether `key`'s stored entry must not be rewritten from the tray yet:
  /// an unresolved restore for `key` is on screen and the tray is still
  /// exactly what it brought back. The first change to the tray ends the
  /// hold, and that change is persisted as usual.
  @MainActor
  private func unresolvedRestoreHolds(for key: String) -> Bool {
    guard let holdKey = unresolvedRestoreKey, holdKey == key else { return false }
    if workChatAttachmentSignature(inputAttachments) == unresolvedRestoreSignature { return true }
    clearUnresolvedRestoreHold()
    return false
  }

  @MainActor
  private func clearUnresolvedRestoreHold() {
    unresolvedRestoreKey = nil
    unresolvedRestoreSignature = nil
  }

  @MainActor
  private func abandonDraftRestore(_ key: String, attemptToken: UUID) {
    // A late cancelled run must not undo a newer run for the same key.
    guard restoreAttemptToken == attemptToken else { return }
    if restoringDraftKey == key { restoringDraftKey = nil }
    if restoredDraftKey == key { restoredDraftKey = "" }
  }

  private func composerOverflowMenu() -> some View {
    WorkComposerOverflowButton(
      presentedPicker: $presentedPicker,
      draft: $draftState.text,
      attachments: $inputAttachments,
      canCompose: canCompose && !settingsMutationInFlight,
      canAttach: canAttachNow && !settingsMutationInFlight,
      attachmentsAvailable: attachmentsAvailable,
      onDictate: { dictationCoordinator.requestStart() },
      draftsAvailable: draftsAvailable,
      scheduleAvailable: !isPersonalChat && sync.canCreateDraft,
      scope: WorkDraftScope(chatSessionId: sessionId),
      provider: chatSummary.provider,
      modelId: chatSummary.currentModelId,
      // The render context already carries this: its `runtimeMode` is
      // `workInitialRuntimeMode` of the summary it was built from.
      runtimeMode: chatSummary.runtimeMode,
      extraMenuContent: AnyView(composerExtraMenuContent)
    )
  }

  @ViewBuilder
  private var composerExtraMenuContent: some View {
    stopAndSendSettingsMenu
    if onAttachIssue != nil || onAttachGitHubIssue != nil {
      Section("Issue context") {
        if let onAttachIssue {
          Button(action: onAttachIssue.run) {
            Label("Linear issue…", systemImage: "circle.dashed")
          }
        }
        if let onAttachGitHubIssue {
          Button(action: onAttachGitHubIssue.run) {
            Label("GitHub issue…", systemImage: "smallcircle.filled.circle")
          }
        }
      }
    }
  }

  /// Mirrors `providerSupportsStopModeChoice` on desktop: every provider gets
  /// the choice menu, which disables what that provider cannot honour and says
  /// why (`WorkChatStopCapability.unsupportedReason`). Host-gated on
  /// `chat.interruptWithQueueMode`, since an older brain only knows one stop.
  private var queueAwareStop: Bool {
    !chatSummary.provider.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && queueAwareStopAvailable
  }

  private var stopJobCount: Int { chatSummary.activeBackgroundTaskCount ?? 0 }

  private var activeChildChatCount: Int { sync.activeChildChatCount }

  /// The mode one tap of Stop uses: the remembered choice, unless this chat
  /// cannot honour it right now (desktop `effectiveStopMode`).
  private var effectiveStopMode: AgentChatStopMode {
    guard queueAwareStop else { return .stopAndClear }
    return WorkChatStopCapability.effectiveMode(
      stopMode,
      provider: chatSummary.provider,
      childChatCount: activeChildChatCount
    )
  }

  /// Send modes this chat can choose between. A single mode is still listed
  /// (checked), so the submenu always says what a send during a turn does.
  private var stopAndSendSettingsSendModes: [WorkActiveSendMode] {
    activeSendModePickerVisible ? activeSendCapability.modes : [effectiveActiveSendMode]
  }

  /// Stop modes this chat lists: the full table (child-chat modes only while a
  /// child chat is working) when the host takes a stop mode, otherwise the one
  /// plain stop. Modes the provider cannot honour stay listed, disabled.
  private var stopAndSendSettingsStopModes: [AgentChatStopMode] {
    queueAwareStop ? WorkChatStopCapability.visibleModes(childChatCount: activeChildChatCount) : [.stopAndClear]
  }

  private var stopAndSendSettingsCurrentStopMode: AgentChatStopMode {
    effectiveStopMode
  }

  /// The last thing in the "⋯" menu, active turn or not: one "Stop and send
  /// settings" submenu holding a Send and a Stop submenu. Each lists only the
  /// modes this chat supports (the same capability gates the send and stop
  /// buttons use) with a checkmark on the current choice. Model and access are
  /// not here — they live in the expanded composer's controls row.
  ///
  /// The overflow menu opens upward from the composer and iOS lays menu items
  /// out nearest-first, so leading this content puts it at the menu's bottom.
  @ViewBuilder
  private var stopAndSendSettingsMenu: some View {
    Section {
      ADEMenu {
        // Written bottom-up: the menu opens upward from the composer and iOS
        // lays items out nearest-first, so this reads Send, then Stop, each
        // listing its modes in table order.
        // Buttons, not a Picker: a mode the provider cannot honour is listed
        // disabled with the reason under it, as on desktop.
        ADEMenu {
          let current = stopAndSendSettingsCurrentStopMode
          let childCount = activeChildChatCount
          ForEach(stopAndSendSettingsStopModes.reversed(), id: \.self) { mode in
            let copy = WorkChatStopCapability.copy(mode: mode, jobCount: stopJobCount, childChatCount: childCount)
            let reason = WorkChatStopCapability.unsupportedReason(provider: chatSummary.provider, mode: mode)
            Button {
              if queueAwareStop { rememberStopMode(mode) }
            } label: {
              Label {
                Text(copy.title)
                if let reason { Text(reason) }
              } icon: {
                Image(systemName: mode == current ? "checkmark" : WorkChatStopCapability.systemImage(for: mode))
              }
            }
            .disabled(queueAwareStop && reason != nil)
          }
        } label: {
          Label("Stop", systemImage: "stop.circle")
        }
        .accessibilityIdentifier("Work.Chat.Composer.StopSettings")

        Picker(selection: Binding(
          get: { effectiveActiveSendMode },
          set: { mode in
            activeSendMode = mode
            WorkActiveSendModeStore.save(mode, for: activeSendModeStorageKey)
          }
        )) {
          ForEach(stopAndSendSettingsSendModes.reversed(), id: \.self) { mode in
            Label(activeSendModeTitle(mode), systemImage: activeSendModeIcon(mode)).tag(mode)
          }
        } label: {
          Label("Send", systemImage: "paperplane")
        }
        .pickerStyle(.menu)
        .accessibilityIdentifier("Work.Chat.Composer.SendSettings")
      } label: {
        Label("Stop and send settings", systemImage: "slider.horizontal.3")
      }
      .accessibilityIdentifier("Work.Chat.Composer.StopAndSendSettings")
    }
  }

  private func rememberStopMode(_ mode: AgentChatStopMode) {
    stopMode = mode
    UserDefaults.standard.set(mode.rawValue, forKey: "\(draftPersistenceKey).stopMode")
  }

  private var composerDictationControl: some View {
    DictationMicButton(
      draft: $draftState.text,
      coordinator: dictationCoordinator,
      targetId: dictationTargetId,
      showsIdleButton: false
    )
    .frame(maxWidth: isDictating ? .infinity : nil)
  }

  @ViewBuilder
  private func sendOrInterruptControls() -> some View {
    if showInterrupt {
      if hasSendableDraftOrAttachment {
        stopButton()
        if activeSendModePickerVisible {
          activeTurnSendButton()
        } else {
          WorkChatComposerSendButton(
            draftState: draftState,
            attachments: $inputAttachments,
            canSend: canSendNow,
            canUploadAttachments: canUploadAttachments,
            sending: sending,
            accessibilityLabelText: "Stage message",
            hasSendableThreadComments: hasSendableThreadComments,
            action: { performSend(mode: .queue) }
          )
        }
      } else {
        stopButton()
      }
    } else {
      WorkChatComposerSendButton(
        draftState: draftState,
        attachments: $inputAttachments,
        canSend: canSendNow,
        canUploadAttachments: canUploadAttachments,
        sending: sending,
        hasSendableThreadComments: hasSendableThreadComments,
        action: { performSend(mode: .queue) }
      )
    }
  }

  /// The send button during a turn: its glyph says which mode it will use.
  /// The mode itself is chosen in the "⋯" menu's "Stop and send settings".
  private func activeTurnSendButton() -> some View {
    WorkChatComposerSendButton(
      draftState: draftState,
      attachments: $inputAttachments,
      canSend: canSendNow,
      canUploadAttachments: canUploadAttachments,
      sending: sending,
      accessibilityLabelText: activeSendModeTitle(effectiveActiveSendMode),
      systemImageName: activeSendModeIcon(effectiveActiveSendMode),
      hasSendableThreadComments: hasSendableThreadComments,
      action: { performSend(mode: effectiveActiveSendMode) }
    )
  }

  private func configureSuggestionController() {
    suggestionController.provider = chatSummary.provider
    suggestionController.offersSideChat = chatSummary.offersSideChat
    suggestionController.laneId = laneId.isEmpty ? nil : laneId
    suggestionController.syncService = syncService
    suggestionController.prefetchAgent = { [actions] provider in actions.prefetchAgent?(provider) }
    suggestionController.sessionId = sessionId.isEmpty ? nil : sessionId
    suggestionController.onBrowseModels = { [actions] range in
      actions.openModelPickerForTagging?(range)
    }
    actions.insertTaggedModel = { [weak suggestionController] option, effort, provider, range in
      suggestionController?.insertTaggedModel(
        option: option,
        effort: effort,
        runtimeProvider: provider,
        replacing: range
      )
    }
    actions.clearPendingBrowseMatch = { [weak suggestionController] in
      suggestionController?.clearPendingBrowseMatch()
    }
  }

  /// Red stop circle, the desktop's colour
  /// (`border-red-500/25 bg-red-500/[0.08] text-red-400`). One tap stops with
  /// the remembered mode; the mode is chosen in the "⋯" menu's "Stop and send
  /// settings".
  @ViewBuilder
  private func stopButton() -> some View {
    let mode: AgentChatStopMode = effectiveStopMode
    let title = queueAwareStop
      ? WorkChatStopCapability.copy(mode: mode, jobCount: stopJobCount, childChatCount: activeChildChatCount).title
      : (interruptInFlight ? "Interrupting turn" : "Stop turn")
    WorkComposerStopButton(interruptInFlight: interruptInFlight, title: title) {
      await actions.interrupt(mode)
    }
    .adeInspectable(
      "Work.Chat.Composer.StopButton",
      metadata: [
        "label": title,
        "role": "button"
      ]
    )
  }
}

struct WorkComposerStopButton: View {
  let interruptInFlight: Bool
  let title: String
  let interrupt: @MainActor () async -> Void
  @State private var stopHapticToken = 0

  var body: some View {
    Button {
      stopHapticToken &+= 1
      Task { await interrupt() }
    } label: {
      ZStack {
        if interruptInFlight {
          ProgressView()
            .controlSize(.mini)
            .tint(ADEColor.danger)
        } else {
          Image(systemName: "stop.fill")
            .font(.system(size: 11, weight: .bold))
            .foregroundStyle(ADEColor.danger)
        }
      }
      .frame(width: 32, height: 32)
      .background(ADEColor.danger.opacity(0.14), in: Circle())
      .overlay(Circle().stroke(ADEColor.danger.opacity(0.35), lineWidth: 1))
      .contentShape(Circle())
    }
    .buttonStyle(.plain)
    .disabled(interruptInFlight)
    .accessibilityLabel(title)
    .sensoryFeedback(.impact(weight: .medium), trigger: stopHapticToken)
  }
}

/// A subagent's chat still reports to its parent: take it over, or leave it.
/// The prompt cards' solid card, sky and buttons, kept short because the
/// prompt box stays usable under it (desktop `ChatSubagentTakeoverCard`).
struct WorkSubagentTakeoverBanner: View {
  var subject = "chat"
  let parentTitle: String?
  var parentBotId: String? = nil
  let takeOverEnabled: Bool
  let keepReportingEnabled: Bool
  let onTakeOver: @MainActor () async -> Void
  let onKeepReporting: @MainActor () async -> Void

  private var plainLine: String {
    if let named = parentTitle?.trimmingCharacters(in: .whitespacesAndNewlines), !named.isEmpty {
      return "Reports to \"\(named)\""
    }
    return "Reports to its parent"
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      HStack(spacing: 12) {
        TextingSky(image: "TextingSkyStrip")
          .frame(width: 42, height: 42)
          .overlay {
            Image(systemName: "hand.raised.fill")
              .font(.system(size: 18, weight: .semibold))
              .foregroundStyle(.white)
          }
          .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
          .accessibilityHidden(true)

        VStack(alignment: .leading, spacing: 2) {
          Text("Take over this \(subject)?")
            .font(.headline)
            .foregroundStyle(ADEColor.textPrimary)
            .fixedSize(horizontal: false, vertical: true)
          Group {
            if let botId = nonEmptyTrimmed(parentBotId) {
              WorkScoutTakeoverDetail(botId: botId)
            } else {
              Text(plainLine)
            }
          }
          .font(.subheadline)
          .foregroundStyle(ADEColor.textSecondary)
          .lineLimit(2)
        }
      }
      .accessibilityElement(children: .combine)

      // Side by side where they fit: a large text size stacks them.
      ViewThatFits(in: .horizontal) {
        HStack(spacing: 8) { actions }
        VStack(spacing: 8) { actions }
      }
    }
    .workPromptCard(raised: false)
    .accessibilityElement(children: .contain)
  }

  @ViewBuilder
  private var actions: some View {
    Button("Take over") { Task { await onTakeOver() } }
      .buttonStyle(WorkPromptButtonStyle(kind: .primary, wide: true))
      .disabled(!takeOverEnabled)
    Button("Keep reporting") { Task { await onKeepReporting() } }
      .buttonStyle(WorkPromptButtonStyle(wide: true))
      .disabled(!keepReportingEnabled)
  }
}

private struct WorkScoutTakeoverDetail: View {
  let botId: String
  @ObservedObject private var store = BotsStore.shared

  var body: some View {
    let scout = workResolveParentScoutDisplay(botId: botId, store: store)
    HStack(spacing: 6) {
      if let look = scout.look {
        BotAvatarView(look: look, size: 16, state: .still)
      }
      Text("Reports to \(scout.displayName)")
    }
  }
}

struct WorkSubagentLineageBreadcrumb: View {
  var reporting = true
  let parentTitle: String?
  var parentBotId: String? = nil
  let onOpen: () -> Void

  private var sourceLabel: String {
    let trimmed = parentTitle?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    return trimmed.isEmpty ? "its parent chat" : trimmed
  }

  var body: some View {
    if let botId = nonEmptyTrimmed(parentBotId) {
      WorkScoutLineageBreadcrumb(reporting: reporting, botId: botId, onOpen: onOpen)
    } else {
      Button(action: onOpen) {
        HStack(spacing: 8) {
          Image(systemName: "arrow.turn.up.left")
            .font(.caption.weight(.semibold))
            .foregroundStyle(ADEColor.accent)

          VStack(alignment: .leading, spacing: 1) {
            Text(reporting ? "Reporting to" : "Started by")
              .font(.caption2.weight(.semibold))
              .foregroundStyle(ADEColor.accent)
            Text(sourceLabel)
              .font(.caption)
              .foregroundStyle(ADEColor.textSecondary)
              .lineLimit(1)
              .truncationMode(.tail)
          }

          Spacer(minLength: 4)

          Image(systemName: "chevron.right")
            .font(.caption2.weight(.bold))
            .foregroundStyle(ADEColor.textMuted)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
        .background(ADEColor.cardBackground.opacity(0.62), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
          RoundedRectangle(cornerRadius: 12, style: .continuous)
            .stroke(ADEColor.accent.opacity(0.18), lineWidth: 1)
        )
        .contentShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
      }
      .buttonStyle(.plain)
      .accessibilityLabel(reporting ? "Reporting to \(sourceLabel)" : "Started by \(sourceLabel)")
      .accessibilityHint("Opens the parent session.")
    }
  }
}

private struct WorkScoutLineageBreadcrumb: View {
  let reporting: Bool
  let botId: String
  let onOpen: () -> Void
  @ObservedObject private var store = BotsStore.shared

  var body: some View {
    let scout = workResolveParentScoutDisplay(botId: botId, store: store)
    let spokenTarget = scout.fullName ?? "a \(Brand.botNoun.lowercased())"
    Button(action: onOpen) {
      HStack(spacing: 8) {
        if let look = scout.look {
          BotAvatarView(look: look, size: 20, state: .still)
        } else {
          Image(systemName: "arrow.turn.up.left")
            .font(.caption.weight(.semibold))
            .foregroundStyle(ADEColor.accent)
        }

        VStack(alignment: .leading, spacing: 1) {
          Text(reporting ? "Reporting to" : "Started by")
            .font(.caption2.weight(.semibold))
            .foregroundStyle(ADEColor.accent)
          Text(scout.displayName)
            .font(.caption)
            .foregroundStyle(ADEColor.textSecondary)
            .lineLimit(1)
            .truncationMode(.tail)
        }

        Spacer(minLength: 4)

        Image(systemName: "chevron.right")
          .font(.caption2.weight(.bold))
          .foregroundStyle(ADEColor.textMuted)
      }
      .padding(.horizontal, 12)
      .padding(.vertical, 9)
      .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
      .background(ADEColor.cardBackground.opacity(0.62), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
      .overlay(
        RoundedRectangle(cornerRadius: 12, style: .continuous)
          .stroke(ADEColor.accent.opacity(0.18), lineWidth: 1)
      )
      .contentShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
    }
    .buttonStyle(.plain)
    .accessibilityLabel(reporting ? "Reporting to \(spokenTarget)" : "Started by \(spokenTarget)")
    .accessibilityHint("Opens \(spokenTarget).")
  }
}

private struct WorkQueueRecoveryBanner: View {
  let recovery: WorkQueueRecoveryModel
  let restoring: Bool
  let enabled: Bool
  let onRestore: @MainActor () async -> Void

  var body: some View {
    HStack(spacing: 10) {
      Image(systemName: "arrow.uturn.backward.circle.fill")
        .font(.body)
        .foregroundStyle(ADEColor.warning)

      Text("\(recovery.messageCount) queued message\(recovery.messageCount == 1 ? "" : "s") cancelled")
        .font(.caption)
        .foregroundStyle(ADEColor.textSecondary)
        .fixedSize(horizontal: false, vertical: true)

      Spacer(minLength: 4)

      Button {
        Task { await onRestore() }
      } label: {
        Group {
          if restoring {
            ProgressView()
              .controlSize(.small)
          } else {
            Text("Undo")
              .font(.caption.weight(.semibold))
          }
        }
        .frame(minWidth: 44, minHeight: 44)
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .foregroundStyle(ADEColor.accent)
      .disabled(!enabled)
      .accessibilityLabel(
        restoring
          ? "Restoring cancelled queue"
          : (enabled ? "Undo queue cancellation" : "Queue restoration unavailable")
      )
      .accessibilityHint("Restores the cancelled messages to Claude’s queue")
    }
    .padding(.leading, 12)
    .padding(.trailing, 4)
    .background(ADEColor.warning.opacity(0.07), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    .overlay {
      RoundedRectangle(cornerRadius: 10, style: .continuous)
        .stroke(ADEColor.warning.opacity(0.18), lineWidth: 1)
    }
  }
}

struct WorkChatComposerDraftRestore: Equatable, Identifiable {
  let id: UUID
  let text: String
  let replacesExistingDraft: Bool

  init(
    text: String,
    id: UUID = UUID(),
    replacesExistingDraft: Bool = false
  ) {
    self.id = id
    self.text = text
    self.replacesExistingDraft = replacesExistingDraft
  }
}

/// One send's claim on a composer's persisted draft.
///
/// Queued steering lets a second message leave the composer while the first is
/// still unconfirmed, so "there is a send in flight for this key" is not enough
/// to decide who may clear the stored text and attachments. The token names the
/// individual send; `finishPendingSend` only releases the store when the token
/// that settled is the newest one for its key.
///
/// `token` is nil when the composer had no persistence key at send time — that
/// send stored nothing, so it has nothing to release.
struct WorkChatComposerPendingSend: Equatable {
  let token: UUID?
  let key: String
  let text: String
}

/// A plain (not observed) handle on the composer's draft object.
@MainActor
final class WorkComposerDraftRef: ObservableObject {
  weak var state: WorkChatComposerDraftState?
  let actions = WorkChatComposerActions()
  /// The field holds words not sent yet. Only the pill row's notice watches
  /// it, so typing still redraws nothing around the box.
  @Published var hasUnsentText = false
}

final class WorkChatComposerDraftState: ObservableObject {
  @Published var text = "" {
    didSet {
      guard text != oldValue else { return }
      scheduleAutosave()
    }
  }
  @Published var isFocused = false
  private var appliedRestoreId: UUID?
  private var lastSceneReply: String?
  /// Surface this composer's draft is persisted under. Empty means "don't
  /// persist" (the key is unresolved), which is the safe default.
  private var persistenceKey = ""
  /// The draft key the visible text belongs to. An attachment write that also
  /// carries the text checks this first, so it never stores one chat's text
  /// under another chat's key.
  var boundPersistenceKey: String { persistenceKey }
  private var autosaveTask: Task<Void, Never>?
  /// Sends that have left the composer but have not been confirmed by the host
  /// yet, oldest first. While a key appears here the stored draft belongs to a
  /// send — autosave must not overwrite it with the emptied field.
  ///
  /// This is a list rather than one key because queued steering lets the
  /// composer accept a second message while the first is still unconfirmed.
  /// Both sends would otherwise share one marker, and whichever settled first
  /// would clear the other's persisted text and attachments.
  private var pendingSends: [WorkChatComposerPendingSend] = []

  /// True while any send still owns this composer's stored draft.
  private var hasPendingSendForCurrentKey: Bool {
    !persistenceKey.isEmpty && pendingSends.contains { $0.key == persistenceKey }
  }

  var trimmedText: String {
    text.trimmingCharacters(in: .whitespacesAndNewlines)
  }

  /// A composer that already holds the chat's saved text, so the first frame
  /// has its final words and height.
  @MainActor
  static func opened(persistenceKey key: String) -> WorkChatComposerDraftState {
    let state = WorkChatComposerDraftState()
    state.bind(persistenceKey: key)
    return state
  }

  /// Point this composer at a chat's stored draft. The composer view is reused
  /// across session switches, so the outgoing chat's text is flushed under its
  /// own key before the new one is loaded — otherwise switching chats would
  /// either lose a draft or write it into the wrong conversation.
  @MainActor
  func bind(persistenceKey key: String) {
    guard persistenceKey != key else { return }
    // A blank previous key means this is the first bind of a freshly mounted
    // composer; anything else is the view being reused for a different chat.
    let isFirstBind = persistenceKey.isEmpty
    flushDraft()
    persistenceKey = key
    lastSceneReply = nil
    let stored = key.isEmpty ? "" : WorkComposerDraftStore.load(key)

    guard !isFirstBind else {
      // First mount: whatever is already in the field wins. A failed send
      // restores its text here, and that is fresher than anything on disk.
      guard trimmedText.isEmpty, !stored.isEmpty else { return }
      text = stored
      return
    }

    // Session switch: the visible text belongs to the chat we just left, and it
    // has already been flushed under that chat's key. It must NOT survive into
    // this one — leaving it would show one conversation's draft in another,
    // autosave it over the destination's own stored draft on the next
    // keystroke, and put the wrong message one tap from being sent.
    if text != stored {
      text = stored
    }
  }

  /// Write the draft now, cancelling any pending debounce. Called when the chat
  /// is torn down — the case the debounce would otherwise miss.
  @MainActor
  func flushDraft() {
    autosaveTask?.cancel()
    autosaveTask = nil
    guard !persistenceKey.isEmpty, !hasPendingSendForCurrentKey else { return }
    WorkComposerDraftStore.save(text, for: persistenceKey)
  }

  /// Keystroke debounce: each edit restarts the timer, so a burst of typing
  /// costs one write instead of one per character.
  private func scheduleAutosave() {
    // Only the key whose send is unconfirmed stands down; another chat's
    // composer must keep autosaving normally.
    guard !persistenceKey.isEmpty, !hasPendingSendForCurrentKey else { return }
    autosaveTask?.cancel()
    let key = persistenceKey
    let value = text
    autosaveTask = Task { @MainActor in
      try? await Task.sleep(for: workDraftAutosaveDebounce)
      guard !Task.isCancelled else { return }
      WorkComposerDraftStore.save(value, for: key)
    }
  }

  var hasSendableText: Bool {
    !trimmedText.isEmpty
  }

  /// Takes the text out of the field and hands ownership of the stored draft to
  /// the send.
  ///
  /// The stored copy is deliberately NOT dropped here. A send can hang (an
  /// attachment upload that never lands, a host that never answers) or fail,
  /// and clearing at tap time meant leaving the chat in that window destroyed
  /// the message — text and attachments — with nothing on screen to show for
  /// it. It is dropped in `finishPendingSend(sent:)` once the host has actually
  /// taken the message. The cost is the reverse case: a force-quit between the
  /// host accepting and this returning restores an already-sent message as a
  /// draft, which is what `SyncRequestTimeout.chatSendMessage` already tells
  /// the user to check the transcript for.
  func beginPendingSend() -> WorkChatComposerPendingSend {
    let value = trimmedText
    isFocused = false
    // The pick goes out with this message; the next draft starts with none.
    lastSceneReply = nil
    autosaveTask?.cancel()
    autosaveTask = nil
    var issued = WorkChatComposerPendingSend(token: nil, key: "", text: value)
    if !persistenceKey.isEmpty {
      issued = WorkChatComposerPendingSend(token: UUID(), key: persistenceKey, text: value)
      pendingSends.append(issued)
      WorkComposerDraftStore.save(value, for: persistenceKey)
    }
    text = ""
    return issued
  }

  /// Releases the stored draft back to the composer — dropping it when the host
  /// took the message, keeping it when it did not.
  func finishPendingSend(_ send: WorkChatComposerPendingSend, sent: Bool) {
    guard let token = send.token,
          let index = pendingSends.firstIndex(where: { $0.token == token })
    else { return }
    let key = pendingSends[index].key
    // Only the newest send for a key owns that key's stored payload. An older
    // send settling first must leave the newer one's text and attachments
    // alone — clearing them is exactly how a back-to-back send used to lose the
    // second message when the first one confirmed.
    let ownsStoredDraft = !pendingSends[(index + 1)...].contains { $0.key == key }
    pendingSends.remove(at: index)
    guard ownsStoredDraft, sent else { return }
    WorkComposerDraftStore.clear(key)
    // Anything typed while the send was in flight was held out of the store by
    // the guard above; write it now that the key is free again.
    if key == persistenceKey, !hasPendingSendForCurrentKey, !trimmedText.isEmpty {
      WorkComposerDraftStore.save(text, for: persistenceKey)
    }
  }

  /// Whether an unconfirmed send owns this key's stored draft.
  func isSendInFlight(for key: String) -> Bool {
    !key.isEmpty && pendingSends.contains { $0.key == key }
  }

  func restoreUnsentText(_ value: String) {
    let currentDraft = trimmedText
    if currentDraft != value {
      if currentDraft.isEmpty {
        text = value
      } else {
        text = "\(value)\n\(text)"
      }
    }
    isFocused = true
  }

  /// A reply a scene offered. It joins the draft and is never sent: the reader
  /// can add to it. Picking another option swaps the earlier pick for the new
  /// one, and anything the reader typed stays (desktop: `handleSceneReply`).
  func applySceneReply(_ reply: String) {
    let previous = lastSceneReply
    lastSceneReply = reply
    // The pick was added at the end, so look for it from the end.
    if let previous, let range = text.range(of: previous, options: .backwards) {
      text.replaceSubrange(range, with: reply)
    } else if trimmedText.isEmpty {
      text = reply
    } else {
      text += (text.hasSuffix("\n") ? "" : "\n") + reply
    }
  }

  func applyRestore(_ restore: WorkChatComposerDraftRestore?) {
    guard let restore, appliedRestoreId != restore.id else { return }
    appliedRestoreId = restore.id
    if restore.replacesExistingDraft {
      text = restore.text
      isFocused = true
    } else {
      restoreUnsentText(restore.text)
    }
  }
}

private struct WorkChatComposerTextField: View {
  @ObservedObject var draftState: WorkChatComposerDraftState
  @ObservedObject var controller: WorkComposerSuggestionController
  let canCompose: Bool
  let placeholder: String
  var acceptsPastedImages = true
  var onPasteImages: (([UIImage]) -> Void)? = nil
  var attachments: Binding<[WorkChatInputAttachment]>? = nil
  var acceptsPastedFiles = false
  var onOpenAttachment: ((UUID) -> Void)? = nil
  var maxLines = 6
  /// Folded composer: the field is cut to its first line.
  var collapsed = false
  /// The field's own downward scroll pan asks the composer to fold.
  var onFoldSwipeDown: (() -> Void)? = nil

  var body: some View {
    WorkComposerFoldedFieldLayout(collapsed: collapsed) {
      WorkComposerTextView(
        draftState: draftState,
        controller: controller,
        canCompose: canCompose,
        placeholder: placeholder,
        acceptsPastedImages: acceptsPastedImages,
        onPasteImages: onPasteImages,
        attachments: attachments,
        acceptsPastedFiles: acceptsPastedFiles,
        onOpenAttachment: onOpenAttachment,
        maxLines: maxLines,
        collapsed: collapsed,
        onFoldSwipeDown: onFoldSwipeDown
      )
    }
    .clipped()
    .frame(maxWidth: .infinity, alignment: .leading)
  }
}

private struct WorkChatComposerSendButton: View {
  @ObservedObject var draftState: WorkChatComposerDraftState
  @Binding var attachments: [WorkChatInputAttachment]
  let canSend: Bool
  let canUploadAttachments: Bool
  let sending: Bool
  var accessibilityLabelText = "Send message"
  var systemImageName = "arrow.up"
  var minimumTapTargetSize: CGFloat = 34
  /// The disc. 34pt in the chat composer; the active-turn split control keeps
  /// it at its 32pt row height.
  var diameter: CGFloat = 34
  var hasSendableThreadComments = false
  /// The send itself lives on the composer, not here: the retry row runs the
  /// exact same action, and two copies of "clear the field, stage, restore on
  /// failure" is how the two drift apart.
  let action: @MainActor () -> Void

  private var sendEnabled: Bool {
    workChatInputCanSend(
      text: draftState.text,
      attachments: attachments,
      baseEnabled: canSend,
      canUploadAttachments: canUploadAttachments,
      hasSendableThreadComments: hasSendableThreadComments
    )
  }

  var body: some View {
    ADEComposerSendButton(
      enabled: sendEnabled,
      sending: sending,
      accessibilityLabelText: accessibilityLabelText,
      systemImageName: systemImageName,
      minimumTapTargetSize: minimumTapTargetSize,
      diameter: diameter
    ) {
      action()
    }
    .adeInspectable(
      "Work.Chat.Composer.SendButton",
      metadata: [
        "label": sending ? "Sending message" : accessibilityLabelText,
        "role": "button"
      ]
    )
  }
}

/// "Move this lane to" from the open chat's machine label. Two actions with
/// the same key are the same, so a chat update that rebuilds the closure
/// does not redraw the prompt box.
struct WorkComposerLaneMoveAction: Equatable {
  let key: String
  let open: () -> Void

  static func == (lhs: WorkComposerLaneMoveAction, rhs: WorkComposerLaneMoveAction) -> Bool {
    lhs.key == rhs.key
  }
}

extension EnvironmentValues {
  /// The computer the open chat runs on, for its prompt box. Nil elsewhere.
  @Entry var workChatComposerMachineName: String? = nil
  /// Opens the move of the open chat's lane. Nil when its lane can't move.
  @Entry var workChatComposerLaneMove: WorkComposerLaneMoveAction? = nil
}

/// The open chat's computer, quiet in the prompt box's control row: where a
/// message sent here runs. When the chat's lane can move, a tap opens "Move
/// this lane to"; otherwise it is only a label (the chat header names it too).
struct WorkComposerMachineTag: View {
  let name: String
  var onMove: (() -> Void)? = nil

  var body: some View {
    if let onMove {
      Button {
        ADEHaptics.light()
        onMove()
      } label: {
        label(movable: true)
          .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityHint("Moves this lane to another computer")
      .adeInspectable("Work.Chat.Composer.MachineTag")
    } else {
      label(movable: false)
    }
  }

  private func label(movable: Bool) -> some View {
    // The model chip keeps its room first. A narrow composer shows only the
    // computer icon, and none where not even that fits (Stop and Send both
    // there on a small screen): the chat's header names the computer too.
    ViewThatFits(in: .horizontal) {
      HStack(spacing: 4) {
        icon
        Text(name)
          .font(.system(size: 12, weight: .medium))
          .lineLimit(1)
          .fixedSize()
        if movable {
          Image(systemName: "chevron.up.chevron.down")
            .font(.system(size: 9, weight: .semibold))
        }
      }
      icon
      Color.clear.frame(width: 0, height: 0)
    }
    .foregroundStyle(ADEColor.textMuted)
    .padding(.horizontal, 4)
    .frame(minHeight: 28)
    .layoutPriority(-1)
    .accessibilityElement(children: .ignore)
    .accessibilityLabel("Runs on \(name)")
  }

  private var icon: some View {
    Image(systemName: "desktopcomputer")
      .font(.system(size: 12, weight: .medium))
  }
}
