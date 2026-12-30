import SwiftUI
import UIKit

// MARK: - Row model

/// What a transcript row is, for the parts of the pipeline that do not care
/// what it draws: a stable identity, and a revision that changes whenever its
/// rendered content does.
struct WorkChatTranscriptRow: Identifiable, Hashable {
  enum Kind: Hashable {
    case overview
    case olderHistory
    case emptyState
    /// Index into the presentation's `renderEntries`.
    case entry(index: Int)
    /// A message ADE Cloud holds for the chat (`WorkCloudHeldThread`), by id.
    case cloudHeld(messageId: String)
    case streamingStatus
    /// The place under a finished reply of an ADE Cloud chat where one
    /// sponsored card (or the one-time question) can show (`WorkSponsoredReplySlot`).
    case sponsored
    /// The bottom gutter that reserves room for the floating badge chips.
    case tail
  }

  let id: String
  let kind: Kind
  /// Bumped whenever this row's own content changes. Deliberately *not* part
  /// of `Hashable`'s identity contribution for the data source — a content
  /// change must reconfigure the row, never delete and re-insert it, or the
  /// measured height and the reader's anchor go with it.
  let revision: Int
  /// Measured on every ask, never from the height cache nor off screen. For a
  /// row whose drawn content follows shared state its revision only catches
  /// up with one hop later (a sponsored card takes and gives up the app's one
  /// card place through `CloudSponsoredStore`): a height measured in that gap
  /// was stored under the wrong key and answered from the cache afterwards,
  /// so the card drew over the row above and under the prompt box.
  var measuresLive = false
  /// When the row's entry happened: how the nearest row is found once the one
  /// the reader was on is gone. Not something the row draws.
  var time: String? = nil

  static func == (lhs: Self, rhs: Self) -> Bool {
    lhs.id == rhs.id && lhs.kind == rhs.kind && lhs.revision == rhs.revision && lhs.measuresLive == rhs.measuresLive
  }

  func hash(into hasher: inout Hasher) {
    hasher.combine(id)
  }
}

/// Only the latest pending frame can replace the committed rows. The row
/// index and the diffable operations are derived from the same transition.
struct WorkChatTranscriptUpdates {
  typealias Frame = (rows: [WorkChatTranscriptRow], content: Int, interaction: Int)
  private var pending: Frame?
  private(set) var lastRows: [WorkChatTranscriptRow] = []
  private(set) var rowsById: [String: WorkChatTranscriptRow] = [:]
  private(set) var orderedRowIds: [String] = []

  /// True when the caller needs to schedule a drain.
  mutating func enqueue(_ rows: [WorkChatTranscriptRow], content: Int, interaction: Int) -> Bool {
    let schedule = pending == nil
    pending = (rows, content, interaction)
    return schedule
  }

  mutating func cancel() { pending = nil }

  var hasPending: Bool { pending != nil }

  /// The newest message on screen (the working line and the gutter are not one).
  var lastEntryRowId: String? {
    lastRows.last { row in
      if case .entry = row.kind { return true }
      return false
    }?.id
  }

  mutating func take() -> Frame? {
    defer { pending = nil }
    return pending
  }

  struct Change {
    let incremental: Bool
    let changed: [String]
    let inserted: [String]
    let before: String?
  }

  mutating func replace(with incoming: [WorkChatTranscriptRow]) -> Change {
    // The producer keeps a permanent gutter at the end. Validate the
    // entire prefix and suffix before mutating anything, including uniqueness
    // against old ids and within the inserted slice.
    let gutter = lastRows.last?.kind == .tail ? 1 : 0
    let insertion = lastRows.count - gutter
    var incremental = !lastRows.isEmpty && incoming.count >= lastRows.count
      && incoming.suffix(gutter).elementsEqual(lastRows.suffix(gutter))
    var changedRows: [WorkChatTranscriptRow] = []
    if incremental {
      for index in 0..<insertion {
        let row = incoming[index]
        guard row.id == lastRows[index].id else { incremental = false; break }
        if row != lastRows[index] { changedRows.append(row) }
      }
    }
    var inserted: [String] = []
    if incremental, incoming.count > lastRows.count {
      inserted = incoming[insertion..<(incoming.count - gutter)].map(\.id)
      incremental = Set(inserted).count == inserted.count && inserted.allSatisfy { rowsById[$0] == nil }
    }
    var rows = incoming
    if !incremental {
      // Split messages can collide. Keep the first row before building
      // either the dictionary or the diffable snapshot.
      var seen = Set<String>()
      rows = incoming.filter { seen.insert($0.id).inserted }
      changedRows = rows.compactMap { row in
        guard let previous = rowsById[row.id] else { return nil }
        return previous.revision == row.revision ? nil : row
      }
    }
    let changedRowIds = changedRows.map(\.id)
    let before = gutter == 1 ? lastRows.last?.id : nil
    if incremental {
      for row in changedRows { rowsById[row.id] = row }
      if !inserted.isEmpty {
        for row in rows[insertion..<(insertion + inserted.count)] { rowsById[row.id] = row }
        orderedRowIds.insert(contentsOf: inserted, at: insertion)
      }
    } else {
      rowsById = Dictionary(uniqueKeysWithValues: rows.map { ($0.id, $0) })
      orderedRowIds = rows.map(\.id)
    }
    lastRows = rows
    return Change(
      incremental: incremental, changed: changedRowIds,
      inserted: incremental ? inserted : [], before: incremental ? before : nil
    )
  }
}

/// Scroll geometry the transcript's *product* behaviour needs: paging older
/// history in, and knowing whether the whole thread fits on screen. Nothing
/// here decides a scroll write.
struct WorkChatTranscriptGeometry: Equatable {
  let distanceFromTop: CGFloat
  let distanceFromBottom: CGFloat
  let contentFitsViewport: Bool
  /// The height available for scrolling above the last screen, in screens.
  /// Nil until the collection has real bounds and measured content.
  let scrollbackScreens: CGFloat?
  let pullingPastTop: Bool
  let dragGeneration: Int
}

// MARK: - Cell environment

/// SyncService for transcript cells, without the subscription.
///
/// `@EnvironmentObject` re-renders every view that declares it on every
/// SyncService publish (~15/s on a connected phone), and inside a
/// `UIHostingConfiguration` cell that re-render lands mid-scroll. Cells only
/// need SyncService to *do* something (fetch a full tool result, spend a reset
/// credit, open an attachment), so they hold a plain reference that never
/// invalidates them. What a cell draws arrives through its row, whose
/// revision reconfigures the cell when it changes.
struct WorkSyncServiceReference: Equatable {
  private weak var explicit: SyncService?

  init(_ service: SyncService? = nil) {
    explicit = service
  }

  /// Falls back to the process-wide instance, so a view that renders both in a
  /// cell and in an ordinary SwiftUI hierarchy (the composer's attachment
  /// tray) needs no second injection.
  @MainActor var service: SyncService? {
    explicit ?? SyncService.shared
  }

  static func == (lhs: Self, rhs: Self) -> Bool {
    lhs.explicit === rhs.explicit
  }
}

private struct WorkSyncServiceReferenceKey: EnvironmentKey {
  static let defaultValue = WorkSyncServiceReference()
}

extension EnvironmentValues {
  /// Read with `@Environment(\.workSyncService)` in any view that can render
  /// inside a transcript cell, instead of `@EnvironmentObject SyncService`.
  var workSyncService: WorkSyncServiceReference {
    get { self[WorkSyncServiceReferenceKey.self] }
    set { self[WorkSyncServiceReferenceKey.self] = newValue }
  }
}

// MARK: - Height cache

/// `(rowId, revision, width)`. `revision` is the row's effective revision:
/// its own content revision combined with the transcript-wide one (the
/// provider, and the text size the heights were measured at) — both move
/// independently, so they are hashed together rather than summed. Streaming
/// state, proof, in-flight actions and the viewport height are per-row inputs
/// already folded into the row's own revision, so a keyboard show/hide
/// re-measures only the rows that read the viewport height.
struct WorkChatTranscriptHeightKey: Hashable {
  let rowId: String
  let revision: Int
  let width: CGFloat

  init(rowId: String, width: CGFloat, rowRevision: Int, contentRevision: Int) {
    self.rowId = rowId
    self.width = width
    var hasher = Hasher()
    hasher.combine(rowRevision)
    hasher.combine(contentRevision)
    self.revision = hasher.finalize()
  }
}

/// Measured row heights, keyed by row id + effective revision + width.
///
/// The cache is what keeps a re-measurement off the screen. A row that scrolls
/// back into view at the same width and revision is restored to the height the
/// layout already believes it has, so the pass produces no content-size change
/// and nothing under the reader moves.
///
/// Owned by the chat (`ChatThreadModel.transcriptHeights`), so a chat opened
/// again, or drawn by a new view after a fold, lays out with known heights.
final class WorkChatTranscriptHeightCache {
  private var heights: [WorkChatTranscriptHeightKey: CGFloat] = [:]
  /// Rows that changed size with no new revision: something inside them opened
  /// or loaded, which a new view starts without.
  private var resizedByContent = Set<WorkChatTranscriptHeightKey>()

  func height(for key: WorkChatTranscriptHeightKey) -> CGFloat? {
    heights[key]
  }

  func store(_ height: CGFloat, for key: WorkChatTranscriptHeightKey, resizedByContent resized: Bool = false) {
    guard height > 0 else { return }
    if resized, let known = heights[key], abs(known - height) > 0.5 { resizedByContent.insert(key) }
    heights[key] = height
  }

  /// The view that drew the rows is gone, and what its rows held open with it.
  func viewClosed() {
    for key in resizedByContent { heights[key] = nil }
    resizedByContent.removeAll()
  }

  /// Drop every entry no live row can ask for again.
  ///
  /// Filtering on the row id alone was not enough: the revision is part of the
  /// key and moves on live state, card expansion, and width changes, so a row
  /// that simply stays in the transcript kept one entry per revision it was
  /// ever measured at — the cache grew for the whole session. An entry
  /// survives only while its row is still present AND still at that revision.
  func prune(keeping live: [String: WorkChatTranscriptRow], contentRevision: Int) {
    guard heights.count > 4096 else { return }
    heights = heights.filter { key, _ in
      guard let rowRevision = live[key.rowId]?.revision else { return false }
      return WorkChatTranscriptHeightKey(
        rowId: key.rowId,
        width: key.width,
        rowRevision: rowRevision,
        contentRevision: contentRevision
      ).revision == key.revision
    }
  }
}

// MARK: - Cell

final class WorkChatTranscriptCell: UICollectionViewCell {
  var cacheKey: WorkChatTranscriptHeightKey?
  weak var heightCache: WorkChatTranscriptHeightCache?

  /// The hosted SwiftUI content changed size on its own — an attachment
  /// thumbnail landed, a badge appeared, the text reflowed — with no new row
  /// revision. `UIHostingConfiguration` reports that by invalidating the
  /// cell's intrinsic size, and UIKit then re-asks for the cell's height.
  /// That re-ask must measure: answering it from the cache (same key, old
  /// height) left the row drawing over its neighbour until something else
  /// re-measured it.
  private(set) var contentSizeInvalidated = false

  /// See the cell registration: a transcript row never pads for the window's
  /// safe area.
  override var safeAreaInsets: UIEdgeInsets { .zero }

  /// True from a configure until the cell's first layout pass finishes (and
  /// the run loop turns), with a short fallback: `UIHostingConfiguration`
  /// invalidates its intrinsic size while laying out freshly configured content
  /// that was already measured into `heightCache`. Releasing on the first
  /// `DispatchQueue.main.async` after configure fired before prefetched cells
  /// laid out, causing ~75 redundant mid-scroll re-measures per fling.
  private var settlingConfiguration = false
  private var hasLaidOutSinceConfigure = false
  private var settleGeneration = 0

  override func invalidateIntrinsicContentSize() {
    if !settlingConfiguration {
      contentSizeInvalidated = true
    }
    super.invalidateIntrinsicContentSize()
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    if settlingConfiguration, !hasLaidOutSinceConfigure, bounds.width > 0 {
      hasLaidOutSinceConfigure = true
      let gen = settleGeneration
      DispatchQueue.main.async { [weak self] in
        guard let self, self.settleGeneration == gen else { return }
        self.settlingConfiguration = false
      }
    }
  }

  /// See `WorkChatTranscriptCellTurnMeasures`: the cap that keeps a re-ask
  /// from nesting layout passes until UIKit asserts (ADE-IOS-30).
  private var turnMeasures = WorkChatTranscriptCellTurnMeasures()
  private var turnEndScheduled = false

  private func scheduleTurnEnd() {
    guard !turnEndScheduled else { return }
    turnEndScheduled = true
    DispatchQueue.main.async { [weak self] in
      guard let self else { return }
      self.turnEndScheduled = false
      if self.turnMeasures.endTurn() { self.invalidateIntrinsicContentSize() }
    }
  }

  /// A fresh configuration is looked up in the cache by its own key; any
  /// invalidation the configure itself raises is about that same content.
  func didConfigure() {
    contentSizeInvalidated = false
    turnMeasures.configured()
    settlingConfiguration = true
    hasLaidOutSinceConfigure = false
    settleGeneration &+= 1
    let gen = settleGeneration
    // Safety fallback if a configured cell never runs `layoutSubviews`.
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) { [weak self] in
      guard let self, self.settleGeneration == gen else { return }
      self.settlingConfiguration = false
    }
  }

  override func preferredLayoutAttributesFitting(
    _ layoutAttributes: UICollectionViewLayoutAttributes
  ) -> UICollectionViewLayoutAttributes {
    if !contentSizeInvalidated,
       let cacheKey,
       cacheKey.width == layoutAttributes.frame.width,
       let cached = heightCache?.height(for: cacheKey) {
      ScrollDiagnostics.shared.count(.transcriptCellCacheHit)
      let attributes = layoutAttributes
      attributes.frame.size.height = cached
      return attributes
    }
    let width = layoutAttributes.frame.width
    if let held = turnMeasures.heldHeight(width: width) {
      contentSizeInvalidated = false
      scheduleTurnEnd()
      let attributes = layoutAttributes
      attributes.frame.size.height = held
      return attributes
    }
    let resizedByContent = contentSizeInvalidated
    if resizedByContent { ScrollDiagnostics.shared.count(.transcriptCellRemeasure) }
    contentSizeInvalidated = false
    let measureStart = CACurrentMediaTime()
    let measured = layoutAttributes
    measured.frame.size.height = ScrollDiagnostics.shared.measure(.transcriptCellMeasure) {
      height(atWidth: width)
    }
    measured.frame.size.height = turnMeasures.record(measured.frame.height, width: width)
    scheduleTurnEnd()
    // Name the rows that cost more than a frame to measure (the older-page
    // prepend spikes are single 25-55 ms measurements).
    let measureMs = (CACurrentMediaTime() - measureStart) * 1000
    if measureMs > 16, ScrollDiagnostics.isEnabled {
      ScrollDiagnostics.shared.event("thread.slowMeasure", [
        "row": String((cacheKey?.rowId ?? "?").prefix(80)),
        "ms": Int(measureMs),
        "height": Int(measured.frame.height),
      ])
    }
    if let cacheKey, cacheKey.width == measured.frame.width {
      heightCache?.store(measured.frame.height, for: cacheKey, resizedByContent: resizedByContent)
    }
    return measured
  }

  /// The height the row draws at in a column this wide.
  func height(atWidth width: CGFloat) -> CGFloat {
    systemLayoutSizeFitting(
      CGSize(width: width, height: UIView.layoutFittingCompressedSize.height),
      withHorizontalFittingPriority: .required,
      verticalFittingPriority: .fittingSizeLevel
    ).height
  }

}

/// A collection view that says when it has finished laying out.
///
/// `UIViewController.viewDidLayoutSubviews` does not cover this: a cell
/// self-sizing away from its estimate re-lays the collection view without ever
/// changing the controller's view bounds, and that pass is exactly the one
/// that can move a row above the reader.
final class WorkChatTranscriptCollectionViewBody: UICollectionView {
  var onWillLayout: (() -> Void)?
  var onDidLayout: (() -> Void)?

  override func layoutSubviews() {
    onWillLayout?()
    super.layoutSubviews()
    onDidLayout?()
  }
}

// MARK: - Scroller handle

/// The SwiftUI side's handle on the transcript.
///
/// Replaces `ScrollViewProxy`, which had to be threaded through every row
/// builder just so one card could bring itself above the keyboard.
@MainActor
final class WorkChatTranscriptScroller {
  fileprivate weak var controller: WorkChatTranscriptController?

  /// Newer rows are on their way in: where the reader is says nothing yet about
  /// how much is above them.
  var awaitsRows: Bool { controller?.awaitsRows == true }

  /// Where the reader is right now, for the product decisions that need it
  /// outside a scroll frame (continuing an automatic history pull that landed
  /// no rows, and therefore produced no layout pass to observe).
  var currentGeometry: WorkChatTranscriptGeometry? { controller?.currentGeometry }

  func requestGeometry() {
    controller?.publishGeometry()
  }

  func scrollToLatest(animated: Bool, reason: String) {
    controller?.drainPendingRows(forScroll: true)
    controller?.jumpToLatest(animated: animated, reason: reason)
  }

  /// Before the bubble of a new send: what an earlier one showed says nothing
  /// about it (that one may have failed, or was never waited for).
  func sendStarts() {
    controller?.sentBubbleShown = false
  }

  /// A send the machine accepted. Its bubble already brought the thread down
  /// when it was sent (`showSentMessage`); only a send that shows no bubble of
  /// its own still has to.
  func messageAccepted(animated: Bool) {
    guard controller?.takeShownSend() != true else { return }
    scrollToLatest(animated: animated, reason: "composer-sent")
  }

  /// `forKeyboard`: something in the row took the focus. Brought into view now
  /// and again with the keyboard, in the keyboard's own animation.
  func scrollRowIntoView(id: String, forKeyboard: Bool = false, reason: String) {
    controller?.drainPendingRows(forScroll: true)
    controller?.scrollRowIntoView(id: id, forKeyboard: forKeyboard, reason: reason)
  }

  func scrollToRow(id: String, reason: String) {
    controller?.drainPendingRows(forScroll: true)
    controller?.scrollToRow(id: id, reason: reason)
  }

  /// How far the content's end is below a row's bottom edge (its cell, margins
  /// included), or nil while the row isn't in the list. A layout lookup, no
  /// measuring: read on a geometry pass to place something drawn in that row.
  func contentBelowRow(id: String) -> CGFloat? {
    guard let controller, controller.isViewLoaded, let collectionView = controller.collectionView,
          let indexPath = controller.dataSource?.indexPath(for: id),
          let frame = collectionView.layoutAttributesForItem(at: indexPath)?.frame else { return nil }
    return max(0, collectionView.contentSize.height - frame.maxY)
  }

  /// A card finished expanding or collapsing.
  func noteDisclosureSettled() {
    controller?.noteDisclosureSettled()
  }

  #if DEBUG
  /// Scroll-bench fixture only: drives the same delegate sequence a finger
  /// drag does, so the follow latch releases exactly as it would for a reader.
  func benchSimulateUserScroll(by deltaY: CGFloat) {
    guard let controller, let collectionView = controller.collectionView else { return }
    controller.scrollViewWillBeginDragging(collectionView)
    let minOffset = -collectionView.contentInset.top
    collectionView.contentOffset.y = max(minOffset, collectionView.contentOffset.y - deltaY)
    controller.scrollViewDidScroll(collectionView)
    controller.scrollViewDidEndDragging(collectionView, willDecelerate: false)
  }
  #endif
}

// MARK: - Representable

/// The Work chat transcript.
///
/// A `UICollectionView` rather than `ScrollView` + `LazyVStack` for one
/// reason: UIKit compensates its own content offset when a cell self-sizes to
/// something other than its estimate, so a row re-measuring above the viewport
/// does not move the row the reader is looking at. A `LazyVStack` has no such
/// writer, which is where 88% of this transcript's measured displacement came
/// from.
struct WorkChatTranscriptCollectionView: UIViewControllerRepresentable {
  /// Whose rows these are. Holds the measured heights and the reader's place.
  let thread: ChatThreadModel
  let rows: [WorkChatTranscriptRow]
  /// Bumped when anything shared by every row changes. Part of every row's
  /// height-cache key.
  let contentRevision: Int
  /// Bumped when live interaction state that rows draw changes (host live,
  /// host unreachable, an action in flight). Reconfigures only the visible
  /// cells and is deliberately NOT part of any height-cache key: these flip
  /// enabled/disabled states, not layout, so no row is re-measured for them.
  var interactionRevision: Int = 0
  /// `ChatThreadFrame.catchUpCount` of the frame these rows are from.
  var catchUpCount: Int = 0
  let topInset: CGFloat
  /// The part of the top inset, from the screen edge, where nothing of the
  /// thread shows (0...1). It fades in over the rest.
  var topFadeSolidEnd: CGFloat = 0.45
  let bottomInset: CGFloat
  let scroller: WorkChatTranscriptScroller
  /// The row's view, or nil when the row is not in the model the SwiftUI side
  /// holds right now (a layout pass can dequeue a cell between the thread
  /// publishing a new frame and the next `apply`). A nil row draws nothing and
  /// is neither measured into the height cache nor left stale: the next apply
  /// reconfigures it.
  let rowContent: (WorkChatTranscriptRow) -> AnyView?
  let onFollowChange: (Bool) -> Void
  let onGeometryChange: (WorkChatTranscriptGeometry) -> Void
  let onViewportChange: (CGSize) -> Void
  /// Called after every snapshot apply that changed something, with the row
  /// count now on screen. Feeds the `thread.open.firstPaint` and
  /// `thread.delta.onScreen` signposts.
  var onRowsApplied: ((Int) -> Void)? = nil
  /// The reader stays on the last message they saw, with this many rows below
  /// it that arrived while the app was away.
  var onMissedRowsBelow: ((Int) -> Void)? = nil

  func makeUIViewController(context: Context) -> WorkChatTranscriptController {
    let controller = WorkChatTranscriptController()
    connect(controller)
    return controller
  }

  private func connect(_ controller: WorkChatTranscriptController) {
    scroller.controller = controller
    controller.rowContent = rowContent
    controller.onFollowChange = onFollowChange
    controller.onGeometryChange = onGeometryChange
    controller.onViewportChange = onViewportChange
    controller.onRowsApplied = onRowsApplied
    controller.onMissedRowsBelow = onMissedRowsBelow
    controller.bind(thread)
  }

  func updateUIViewController(_ controller: WorkChatTranscriptController, context: Context) {
    connect(controller)
    controller.topFadeSolidEnd = topFadeSolidEnd
    if context.transaction.animation != nil, controller.insetsDiffer(top: topInset, bottom: bottomInset) {
      context.animate { controller.setContentInsets(top: topInset, bottom: bottomInset) }
    } else {
      controller.setContentInsets(top: topInset, bottom: bottomInset)
    }
    controller.catchUpCount = catchUpCount
    controller.enqueue(
      rows: rows,
      contentRevision: contentRevision,
      interactionRevision: interactionRevision
    )
  }

  /// True while `updateUIViewController` applies rows. Row content read here
  /// (cells configure synchronously inside the apply) must not register
  /// observation dependencies on the representable; see
  /// `WorkChatSessionView.frame`.
  @MainActor static var isApplyingRows = false

  static func dismantleUIViewController(
    _ controller: WorkChatTranscriptController,
    coordinator: ()
  ) {
    controller.teardown()
  }
}

// MARK: - Controller

@MainActor
final class WorkChatTranscriptController: UIViewController {
  enum Section: Hashable { case main }

  private(set) var collectionView: UICollectionView!
  private let layout = WorkChatTranscriptLayout()
  var dataSource: UICollectionViewDiffableDataSource<Section, String>!
  /// The chat on screen. It owns the measured heights and the reader's place;
  /// this controller is only the view that draws it now.
  private(set) var thread: ChatThreadModel?
  private(set) var heightCache = WorkChatTranscriptHeightCache()

  var follow = WorkChatFollowState.initial

  var rowContent: ((WorkChatTranscriptRow) -> AnyView?)?
  /// Rows whose cell was configured while the row was unresolvable; the next
  /// apply reconfigures them even if nothing else changed.
  var unresolvedRowIds = Set<String>()
  var onFollowChange: ((Bool) -> Void)?
  var onGeometryChange: ((WorkChatTranscriptGeometry) -> Void)?
  var onViewportChange: ((CGSize) -> Void)?
  var onRowsApplied: ((Int) -> Void)?
  var onMissedRowsBelow: ((Int) -> Void)?

  private var updates = WorkChatTranscriptUpdates()
  var rowsById: [String: WorkChatTranscriptRow] { updates.rowsById }
  var orderedRowIds: [String] { updates.orderedRowIds }
  var awaitsRows: Bool { updates.hasPending }
  var contentRevision = 0
  var interactionRevision = 0
  var hasAppliedFirstNonEmptySnapshot = false {
    // A reset may happen between enqueue and the main queue drain.
    didSet { if !hasAppliedFirstNonEmptySnapshot { updates.cancel() } }
  }

  /// Set whenever the content changed while following; consumed by the next
  /// layout pass. Not a retry ladder — it is armed by a content change and
  /// cleared by the pass that acts on it.
  var followPinNeeded = false
  /// Suppresses the follow pin while a user-initiated jump animation runs, so
  /// the animation is not cancelled by the pin it is heading towards.
  var animatingToLatest = false
  var lastBoundsSize: CGSize = .zero
  var lastContentHeight: CGFloat = 0
  /// The offset to put back across a viewport resize while not following.
  var stableOffsetY: CGFloat = 0
  /// The row the reader is on, and where it sits, sampled continuously while
  /// not following. A cell re-measuring is not always inside a snapshot apply
  /// — a reconfigured cell measures on a later pass — so the anchor has to be
  /// something the next layout pass can restore to, not something captured
  /// once per update.
  var liveAnchor: Anchor?
  /// The place being put back right now: a chat opening where it was left, a
  /// new size, rows that replaced the ones on screen. Asserted in every layout
  /// pass of the turn, because each pass measures rows around the place and
  /// moves it again; after that turn `liveAnchor` keeps it.
  var heldPlace: ChatReaderPlace?
  private var heldPlaceReleaseScheduled = false
  var geometryIsOnItsWay = false
  var dragGeneration = 0
  /// What a reader at the tail saw when the app left the screen.
  struct LastSeen {
    let newestRowId: String
    let place: ChatReaderPlace
  }
  var lastSeen: LastSeen?
  var catchUpCount = 0
  private var appliedCatchUpCount: Int?
  /// The reader sent a message from up in the history: the apply that brings
  /// its bubble goes to it.
  var jumpsWithNextRows = false
  var sentBubbleShown = false
  /// The keyboard or a rotation is moving: an inset that changes meanwhile
  /// moves with it.
  private var insetMotion: InsetMotion?
  private var keyboardIsUp = false
  /// A row whose text field took the focus, to bring up with the keyboard.
  var revealWithKeyboard: String?
  var settleWorkItem: DispatchWorkItem?
  /// Set while a tap on the status bar takes the reader to the top. There is no
  /// finger and no fling, so nothing else says the offset is on its way: a row
  /// kept in place meanwhile would pull the reader back to it.
  var topArrivalWorkItem: DispatchWorkItem?
  var isGoingToTop: Bool { topArrivalWorkItem != nil }
  /// Where the tail was the last time the reader, with the finger already up,
  /// was on it. Nil while a finger is down and once the reader leaves it. See
  /// `readerIsAtEnd`.
  var releasedTailOffsetY: CGFloat?
  /// Set between UIKit's begin and end of a drag. Not `isTracking`, which a
  /// touch that only stops a fling also raises.
  var readerFingerIsDown = false
  /// A scroll write inside a layout pass can re-enter the pass.
  var isHandlingLayoutPass = false
  /// A restore is a scroll write, and a scroll write lays out.
  var isRestoringAnchor = false

  /// Gap between rows, matching the transcript's former `LazyVStack` spacing.
  /// Each cell carries half of it above and below its content.
  static let rowSpacing: CGFloat = 14
  let rowSpacing = WorkChatTranscriptController.rowSpacing

  var diagnosticsScrollKey: String { "thread-\(ObjectIdentifier(self).hashValue)" }

  override func viewDidAppear(_ animated: Bool) {
    super.viewDidAppear(animated)
    ScrollDiagnostics.shared.enter(.thread)
    hasAppeared = true
    takeThreadBack()
    schedulePremeasure()
  }

  override func viewDidDisappear(_ animated: Bool) {
    super.viewDidDisappear(animated)
    hasAppeared = false
    ScrollDiagnostics.shared.scrollEnded(diagnosticsScrollKey)
    ScrollDiagnostics.shared.leave(.thread)
  }

  override func viewDidLoad() {
    super.viewDidLoad()
    layout.rowIds = { [weak self] in self?.laidOutRowIds ?? [] }
    layout.measuredHeights = { [weak self] ids, width in self?.measuredHeights(of: ids, width: width) ?? [] }
    let collectionView = WorkChatTranscriptCollectionViewBody(
      frame: .zero,
      collectionViewLayout: layout
    )
    collectionView.backgroundColor = .clear
    collectionView.showsVerticalScrollIndicator = false
    collectionView.showsHorizontalScrollIndicator = false
    collectionView.alwaysBounceVertical = true
    collectionView.keyboardDismissMode = .interactive
    collectionView.contentInsetAdjustmentBehavior = .never
    // Under a native bar (the Duo's wide column) the header capsules float
    // over the thread: a soft edge, never the hard band iOS picks for a bar
    // with wide items. The thread's own fade does the rest.
    if #available(iOS 26.0, *) {
      collectionView.topEdgeEffect.style = .soft
    }
    collectionView.delegate = self
    collectionView.onWillLayout = { [weak self] in self?.layoutWorkDepth += 1 }
    collectionView.onDidLayout = { [weak self] in
      guard let self else { return }
      self.handleLayoutPass()
      self.layoutWorkDepth -= 1
    }
    collectionView.translatesAutoresizingMaskIntoConstraints = false
    view.addSubview(collectionView)
    NSLayoutConstraint.activate([
      collectionView.topAnchor.constraint(equalTo: view.topAnchor),
      collectionView.bottomAnchor.constraint(equalTo: view.bottomAnchor),
      collectionView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
      collectionView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
    ])
    self.collectionView = collectionView
    installEdgeFades()
    let center = NotificationCenter.default
    center.addObserver(
      self, selector: #selector(keyboardWillChangeFrame(_:)),
      name: UIResponder.keyboardWillChangeFrameNotification, object: nil
    )
    center.addObserver(
      self, selector: #selector(appDidEnterBackground),
      name: UIApplication.didEnterBackgroundNotification, object: nil
    )
    center.addObserver(
      self, selector: #selector(appWillEnterForeground),
      name: UIApplication.willEnterForegroundNotification, object: nil
    )

    let registration = UICollectionView.CellRegistration<WorkChatTranscriptCell, String> {
      [weak self] cell, _, rowId in
      guard let self else { return }
      let configureStart = CACurrentMediaTime()
      defer { ScrollDiagnostics.shared.record(.transcriptCellConfigure, since: configureStart) }
      guard let resolved = self.configure(cell, rowId: rowId) else { return }
      if resolved {
        self.unresolvedRowIds.remove(rowId)
      } else {
        self.unresolvedRowIds.insert(rowId)
      }
    }

    dataSource = UICollectionViewDiffableDataSource<Section, String>(
      collectionView: collectionView
    ) { collectionView, indexPath, rowId in
      collectionView.dequeueConfiguredReusableCell(
        using: registration,
        for: indexPath,
        item: rowId
      )
    }
  }

  /// Configures `cell` for `rowId`. Nil when the row is not in the model;
  /// otherwise whether its content resolved (see `rowContent`).
  @discardableResult
  func configure(_ cell: WorkChatTranscriptCell, rowId: String) -> Bool? {
    guard let row = rowsById[rowId] else { return nil }
    // The layout gives every item the full container width, so the
    // collection view's own width is the measurement width — the cell's is
    // still zero the first time it is configured.
    let width = collectionView.bounds.width
    let resolved = rowContent?(row)
    cell.heightCache = heightCache
    // A cell drawn without its row's content must not teach the cache a
    // height for that row: the key would outlive the placeholder. Nor may a
    // row measured live (`measuresLive`).
    //
    // Nor one measured before there is a width. SwiftUI runs the first
    // `updateUIViewController` — and so the first apply — before it lays the
    // representable out, so the first rows a thread opens with configure at a
    // bounds width of zero. Keyed at zero those heights are a measurement of
    // nothing, and the first real layout pass then has to throw every one of
    // them away: the first frame of an opening thread settled twice.
    cell.cacheKey = resolved == nil || row.measuresLive || width <= 0 ? nil : WorkChatTranscriptHeightKey(
      rowId: rowId,
      width: width,
      rowRevision: row.revision,
      contentRevision: heightRevision
    )
    cell.backgroundConfiguration = .clear()
    let content = resolved ?? AnyView(EmptyView())
    // The transcript runs edge to edge under the status bar, the floating
    // header and the keyboard, and a hosted cell pads its content by
    // whatever part of it overlaps the window's safe area: a row measured
    // up to 62 pt taller while it passed under the Dynamic Island, so rows
    // changed height as they scrolled past the top edge (the "paragraphs
    // jitter" symptom) and a row measured there drew over its neighbour.
    // The transcript's own content insets already reserve the chrome. The
    // cell reports no safe area (see `WorkChatTranscriptCell`); ignoring it
    // here as well keeps SwiftUI's own keyboard region out of the row.
    cell.contentConfiguration = UIHostingConfiguration { content.ignoresSafeArea() }
      .margins(.horizontal, 16)
      .margins(.vertical, rowSpacing / 2)
    cell.didConfigure()
    return resolved != nil
  }

  /// What every row's height depends on besides the row: the shared content
  /// revision, and the text size (heights outlive this view, and the text size
  /// can change while the chat is closed).
  var heightRevision: Int {
    var hasher = Hasher()
    hasher.combine(contentRevision)
    hasher.combine(traitCollection.preferredContentSizeCategory.rawValue)
    hasher.combine(traitCollection.legibilityWeight.rawValue)
    hasher.combine(traitCollection.displayScale)
    return hasher.finalize()
  }

  /// Takes over a chat: its heights, and its reader's place. Called on every
  /// update; only another chat (or the same one held by a new model) does work.
  func bind(_ thread: ChatThreadModel) {
    guard self.thread !== thread else { return }
    let replacesChat = self.thread != nil
    if replacesChat { leaveThread() }
    self.thread = thread
    thread.transcript = self
    heightCache = thread.transcriptHeights
    openThread()
    if replacesChat {
      emit { [weak self] in
        guard let self else { return }
        self.onFollowChange?(self.follow.following)
      }
    }
  }

  /// A chat opens at its newest message, or on the row its reader left.
  private func openThread() {
    hasAppliedFirstNonEmptySnapshot = false
    animatingToLatest = false
    settleWorkItem?.cancel()
    settleWorkItem = nil
    stopGoingToTop()
    releasedTailOffsetY = nil
    liveAnchor = nil
    lastSeen = nil
    appliedCatchUpCount = nil
    jumpsWithNextRows = false
    revealWithKeyboard = nil
    premeasureAttempted.removeAll()
    heldPlace = thread?.readerPlace
    follow = WorkChatFollowState(following: heldPlace == nil)
    followPinNeeded = follow.following
  }

  /// Another view drew this chat while this one was covered (the Hub over the
  /// tabs). The chat's moves go to the view on screen again, and it stands
  /// where the reader is now.
  private func takeThreadBack() {
    guard let thread, thread.transcript !== self else { return }
    thread.transcript = self
    stopGoingToTop()
    guard let place = thread.readerPlace else {
      if !follow.following { showNewest() }
      return
    }
    if follow.following { applyFollowEvent(.jumpToRow, reason: "place-taken-back") }
    heldPlace = place
    if hasAppliedFirstNonEmptySnapshot { assertHeldPlace(reason: "place-taken-back") }
    schedulePremeasure()
  }

  private func leaveThread() {
    // A scroll that had not come to rest has not saved its place yet.
    if !follow.following, follow.inUserSession || isGoingToTop { saveReaderPlace() }
    heightCache.viewClosed()
    thread?.proofBoxes.viewClosed()
    if thread?.transcript === self { thread?.transcript = nil }
  }

  func teardown() {
    updates.cancel()
    settleWorkItem?.cancel()
    settleWorkItem = nil
    leaveThread()
    stopGoingToTop()
    premeasureTicker.stop()
    sizingCell?.removeFromSuperview()
    sizingCell = nil
  }

  // MARK: Idle pre-measurement

  /// Rows the reader has not seen yet appear at the layout's estimate and
  /// measure themselves as they scroll in: that measure (up to ~18 ms for a
  /// long markdown answer on an iPhone 16 Pro) is the largest main-thread cost
  /// inside a scroll. While the reader is idle, the rows around the viewport
  /// are measured a few milliseconds per display frame into the same height
  /// cache the cells read, keyed by (rowId, revision, width), so they scroll in
  /// as cache hits. It starts once the chat is on screen: before that it would
  /// take the frames of the push that is still bringing it in. Not during a
  /// scroll: a row on screen measures and draws in one go, so measuring it
  /// first would do half of that twice.
  var sizingCell: WorkChatTranscriptCell?
  private let premeasureTicker = WorkChatPremeasureTicker()
  private var hasAppeared = false
  static let premeasureBudget: CFTimeInterval = 0.002
  /// Rows whose content did not resolve for the sizing cell; retried after the
  /// next apply.
  var premeasureSkipped = Set<String>()
  /// Keys already measured off screen, whatever the result: a row the cache
  /// declines to store (zero height) must not be measured again every turn.
  var premeasureAttempted = Set<WorkChatTranscriptHeightKey>()
  /// Rows the last apply changed. Below the viewport these are the live turn's
  /// rows, which change again on the next event: measuring them off screen
  /// would be thrown away 15 times a second.
  var lastChangedRowIds = Set<String>()
  /// Rows above the viewport to have measured (history the reader scrolls
  /// up into), and below it.
  let premeasureRadiusAbove = 150
  let premeasureRadiusBelow = 40

  var isReaderScrolling: Bool {
    collectionView.isTracking || collectionView.isDragging || collectionView.isDecelerating
  }

  func schedulePremeasure() {
    guard hasAppeared else { return }
    premeasureTicker.start { [weak self] in self?.premeasureStep() ?? false }
  }

  /// One frame's worth. False when there is nothing left to do now.
  private func premeasureStep() -> Bool {
    guard isViewLoaded, view.window != nil, !isReaderScrolling, !isGoingToTop, !animatingToLatest
    else { return false }
    let width = collectionView.bounds.width
    guard width > 0 else { return false }
    let started = CACurrentMediaTime()
    var moved = false
    var left = true
    repeat {
      guard let index = nextRowToPremeasure(width: width) else {
        left = false
        break
      }
      let rowId = orderedRowIds[index]
      if let height = measureOffScreen(rowId, width: width) {
        if height > 0, layout.setHeight(height, ofRow: rowId, at: index) { moved = true }
      } else {
        premeasureSkipped.insert(rowId)
      }
    } while CACurrentMediaTime() - started < Self.premeasureBudget
    // The layout pass this asks for keeps the reader where they are.
    if moved { layout.invalidateLayout(with: UICollectionViewLayoutInvalidationContext()) }
    if !left { revealBufferedHistoryIfNeeded() }
    return left
  }

  /// Reveals one buffered page while idle so pre-measuring can prepare it
  /// before a fling reaches it. Only edits the overlay: never triggers host
  /// loads or `olderRevealRequested`, and never grows the window at the tail
  /// while a turn streams.
  private func revealBufferedHistoryIfNeeded() {
    guard hasAppliedFirstNonEmptySnapshot, heldPlace == nil, !awaitsRows,
          let thread, let frame = thread.untrackedFrame,
          frame.presentation.hiddenCount > 0,
          !frame.isStreamingTurn || !follow.following,
          !follow.following || !currentGeometry.contentFitsViewport,
          thread.overlays.visibleTimelineCount <= frame.visibleTimelineCount
    else { return }
    let visible = collectionView.indexPathsForVisibleItems.map(\.item)
    guard let firstVisible = visible.min(), firstVisible < premeasureRadiusAbove else { return }
    let nextVisibleCount = frame.visibleTimelineCount + workTimelinePageSize
    thread.updateOverlays { $0.visibleTimelineCount = nextVisibleCount }
  }

  /// The rows the collection view holds now. `orderedRowIds` is a step ahead
  /// of it while new rows go in.
  private var laidOutRowIds: [String] {
    guard let collectionView, collectionView.numberOfSections > 0 else { return [] }
    return orderedRowIds.count == collectionView.numberOfItems(inSection: 0)
      ? orderedRowIds
      : dataSource.snapshot().itemIdentifiers
  }

  private func measuredHeights(of ids: [String], width: CGFloat) -> [CGFloat?] {
    let heightRevision = heightRevision
    return ids.map { id in
      guard let row = rowsById[id], !row.measuresLive else { return nil }
      return heightCache.height(for: WorkChatTranscriptHeightKey(
        rowId: id, width: width, rowRevision: row.revision, contentRevision: heightRevision
      ))
    }
  }

  /// A row's height, measured in the sizing cell and kept in the height cache.
  /// Nil when the row has no content to measure yet.
  private func measureOffScreen(_ rowId: String, width: CGFloat) -> CGFloat? {
    let cell = sizingCell ?? makeSizingCell()
    guard configure(cell, rowId: rowId) == true else { return nil }
    cell.frame = CGRect(x: 0, y: 0, width: width, height: 44)
    let height = ScrollDiagnostics.shared.measure(.transcriptPremeasure) {
      cell.height(atWidth: width)
    }
    if let key = cell.cacheKey {
      heightCache.store(height, for: key)
    }
    return height
  }

  func makeSizingCell() -> WorkChatTranscriptCell {
    let cell = WorkChatTranscriptCell(frame: .zero)
    // In the hierarchy (hidden) so it measures with the transcript's traits:
    // Dynamic Type, dark mode, display scale.
    cell.isHidden = true
    cell.isUserInteractionEnabled = false
    view.insertSubview(cell, at: 0)
    sizingCell = cell
    return cell
  }

  /// Nearest unmeasured row to the viewport, above first (the reader scrolls
  /// up into history far more than down).
  private func nextRowToPremeasure(width: CGFloat) -> Int? {
    let visible = collectionView.indexPathsForVisibleItems.map(\.item)
    guard let first = visible.min(), let last = visible.max() else { return nil }
    let heightRevision = heightRevision
    func needsMeasure(_ index: Int, below: Bool) -> Int? {
      guard index >= 0, index < orderedRowIds.count else { return nil }
      let rowId = orderedRowIds[index]
      // A live-measured row is never hosted in the sizing cell: a second
      // sponsored slot there would take and give up the card's place.
      guard let row = rowsById[rowId], !row.measuresLive, !premeasureSkipped.contains(rowId) else { return nil }
      if below, lastChangedRowIds.contains(rowId) { return nil }
      let key = WorkChatTranscriptHeightKey(
        rowId: rowId,
        width: width,
        rowRevision: row.revision,
        contentRevision: heightRevision
      )
      guard heightCache.height(for: key) == nil, premeasureAttempted.insert(key).inserted else {
        return nil
      }
      return index
    }
    for distance in 1...premeasureRadiusAbove {
      if let index = needsMeasure(first - distance, below: false) { return index }
      if distance <= premeasureRadiusBelow, let index = needsMeasure(last + distance, below: true) { return index }
    }
    return nil
  }

  // MARK: Edge fades

  var topEdgeBandHeight: NSLayoutConstraint?
  var bottomEdgeBandHeight: NSLayoutConstraint?
  var topEdgeFade: WorkChatEdgeFadeView?
  var bottomEdgeFade: WorkChatEdgeFadeView?

  /// The thread runs edge to edge under the floating header and composer.
  /// Text passing under the clock and the title capsule is softened by a
  /// progressive canvas-coloured fade over exactly the band each chrome
  /// reserves (its content inset) — still visible, never a solid band.
  ///
  /// Not the native `UIScrollEdgeElementContainerInteraction`: the chrome is
  /// SwiftUI floating above this representable, and stand-in containers
  /// registered for it produced no visible effect. Nor a mask, in SwiftUI or
  /// here: that draws the whole thread offscreen on every scrolled frame, and
  /// a gradient layer of the canvas colour looks the same and blends once.
  func installEdgeFades() {
    let top = WorkChatEdgeFadeView(edge: .top)
    let bottom = WorkChatEdgeFadeView(edge: .bottom)
    view.addSubview(top)
    view.addSubview(bottom)
    let topHeight = top.heightAnchor.constraint(equalToConstant: collectionView.contentInset.top)
    let bottomHeight = bottom.heightAnchor.constraint(equalToConstant: collectionView.contentInset.bottom)
    NSLayoutConstraint.activate([
      top.topAnchor.constraint(equalTo: view.topAnchor),
      top.leadingAnchor.constraint(equalTo: view.leadingAnchor),
      top.trailingAnchor.constraint(equalTo: view.trailingAnchor),
      topHeight,
      bottom.bottomAnchor.constraint(equalTo: view.bottomAnchor),
      bottom.leadingAnchor.constraint(equalTo: view.leadingAnchor),
      bottom.trailingAnchor.constraint(equalTo: view.trailingAnchor),
      bottomHeight,
    ])
    topEdgeBandHeight = topHeight
    bottomEdgeBandHeight = bottomHeight
    topEdgeFade = top
    bottomEdgeFade = bottom
  }

  /// See `WorkChatTranscriptCollectionView.topFadeSolidEnd`.
  var topFadeSolidEnd: CGFloat = 0.45 {
    didSet {
      guard topFadeSolidEnd != oldValue else { return }
      topEdgeFade?.solidEnd = topFadeSolidEnd
    }
  }

  // MARK: Insets

  struct InsetMotion {
    let endsAt: CFTimeInterval
    let options: UIView.AnimationOptions
    /// The keyboard lifts what is being read with it; a rotation does not.
    let liftsReader: Bool
  }

  @objc private func keyboardWillChangeFrame(_ notification: Notification) {
    guard let info = notification.userInfo,
          let end = info[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect,
          let screen = view.window?.windowScene?.screen
    else { return }
    keyboardIsUp = end.height > 0 && end.minY < screen.bounds.height - 1
    let duration = info[UIResponder.keyboardAnimationDurationUserInfoKey] as? Double ?? 0
    guard duration > 0 else { return }
    let curve = info[UIResponder.keyboardAnimationCurveUserInfoKey] as? UInt ?? 7
    insetMotion = InsetMotion(
      endsAt: CACurrentMediaTime() + duration,
      options: UIView.AnimationOptions(rawValue: curve << 16),
      liftsReader: true
    )
  }

  override func viewWillTransition(to size: CGSize, with coordinator: any UIViewControllerTransitionCoordinator) {
    super.viewWillTransition(to: size, with: coordinator)
    // The new insets are measured a moment after the new size.
    insetMotion = InsetMotion(
      endsAt: CACurrentMediaTime() + coordinator.transitionDuration,
      options: .curveEaseInOut,
      liftsReader: false
    )
  }

  func insetsDiffer(top: CGFloat, bottom: CGFloat) -> Bool {
    guard isViewLoaded else { return false }
    return abs(collectionView.contentInset.top - top) > 0.01
      || abs(collectionView.contentInset.bottom - bottom) > 0.01
  }

  func setContentInsets(top: CGFloat, bottom: CGFloat) {
    guard insetsDiffer(top: top, bottom: bottom) else { return }
    if !keyboardIsUp, bottom > 9 {
      thread?.restingBottomInset = bottom
      ChatThreadModel.lastRestingBottomInset = bottom
    }
    let insets = UIEdgeInsets(top: top, left: 0, bottom: bottom, right: 0)
    guard let motion = insetMotion, motion.endsAt > CACurrentMediaTime(),
          view.window != nil, lastBoundsSize.height > 0
    else {
      writeInsets(insets, liftsReader: false)
      return
    }
    UIView.animate(
      withDuration: motion.endsAt - CACurrentMediaTime(),
      delay: 0,
      options: motion.options.union([.beginFromCurrentState, .allowUserInteraction])
    ) {
      self.writeInsets(insets, liftsReader: motion.liftsReader)
      // Inside the animation, so rows on their way out stay until it ends. It
      // configures cells, like an apply does (see `isApplyingRows`).
      let wasApplying = WorkChatTranscriptCollectionView.isApplyingRows
      WorkChatTranscriptCollectionView.isApplyingRows = true
      self.view.layoutIfNeeded()
      WorkChatTranscriptCollectionView.isApplyingRows = wasApplying
    }
  }

  /// The inset and the offset it asks for, in one step: the thread and the
  /// prompt box over it never part.
  private func writeInsets(_ insets: UIEdgeInsets, liftsReader: Bool) {
    let before = collectionView.contentOffset.y
    let rise = insets.bottom - collectionView.contentInset.bottom
    layoutWorkDepth += 1
    collectionView.contentInset = insets
    collectionView.verticalScrollIndicatorInsets = insets
    layoutWorkDepth -= 1
    topEdgeBandHeight?.constant = insets.top
    bottomEdgeBandHeight?.constant = insets.bottom
    if follow.following { followPinNeeded = true }
    // The offset under a finger or a running fling is the reader's.
    guard hasAppliedFirstNonEmptySnapshot, lastBoundsSize.height > 0,
          !isReaderScrolling, !follow.inUserSession, !isGoingToTop, !animatingToLatest
    else { return }
    if follow.following {
      performScrollWrite(.pinToBottom(animated: false), reason: "inset-follow")
    } else if liftsReader {
      if let rowId = revealWithKeyboard {
        revealWithKeyboard = nil
        performScrollWrite(.revealRow(rowId, animated: false), reason: "inset-reveal")
      } else if abs(rise) > 0.5 {
        performScrollWrite(.setOffset(before + rise), reason: "inset-lift")
      }
      heldPlace = nil
      liveAnchor = captureAnchor()
      saveReaderPlace()
    } else {
      holdReaderPlace()
      assertHeldPlace(reason: "inset-place")
    }
  }

  // MARK: Away from the app

  @objc private func appDidEnterBackground() {
    // iOS may end the app before a fling comes to rest and saves its place.
    if !follow.following, follow.inUserSession || isGoingToTop { saveReaderPlace() }
    guard follow.following, view.window != nil,
          let newest = updates.lastEntryRowId, let anchor = captureAnchor()
    else {
      lastSeen = nil
      return
    }
    lastSeen = LastSeen(newestRowId: newest, place: place(of: anchor))
  }

  /// Rows can also land while the app is in the background, before it is
  /// suspended.
  @objc private func appWillEnterForeground() {
    if stayOnLastSeen() { assertHeldPlace(reason: "last-seen") }
  }

  /// The reader was at the tail and more than a screen came in while the app
  /// was away. Going to the new tail would skip all of it: they stay on what
  /// they saw last, with the way down on screen.
  private func stayOnLastSeen() -> Bool {
    guard let lastSeen, follow.following, !follow.inUserSession,
          let missed = messagesPastOneScreen(below: lastSeen.newestRowId)
    else { return false }
    self.lastSeen = nil
    applyFollowEvent(.missedMoreThanAScreen, reason: "catch-up")
    heldPlace = lastSeen.place
    thread?.setReaderPlace(lastSeen.place)
    emit { [weak self] in self?.onMissedRowsBelow?(missed) }
    return true
  }

  // MARK: The reader's place

  func saveReaderPlace() {
    guard !follow.following, let anchor = liveAnchor ?? captureAnchor() else { return }
    thread?.setReaderPlace(place(of: anchor))
  }

  private func place(of anchor: Anchor) -> ChatReaderPlace {
    ChatReaderPlace(
      rowId: anchor.rowId,
      // A row that is not a message (the working line) is below the newest one.
      timestamp: anchor.time ?? updates.lastRows.last { $0.time != nil }?.time,
      offsetFromTop: Double(anchor.offsetFromViewportTop),
      topInset: Double(collectionView.contentInset.top)
    )
  }

  /// Hold the row the reader is on through whatever moves next. Their saved
  /// place, not a new sample: turning a phone and turning it back then lands on
  /// the same row at the same height.
  func holdReaderPlace() {
    guard heldPlace == nil else { return }
    heldPlace = thread?.readerPlace ?? liveAnchor.map { place(of: $0) }
  }

  func assertHeldPlace(reason: String) {
    guard let place = heldPlace, !follow.following, !isReaderScrolling else { return }
    let bounds = collectionView.bounds
    // Not until there is a size, and the rows the place is in: the first apply
    // of a chat has neither.
    guard bounds.width > 0, bounds.height > 0 else { return }
    guard updates.lastEntryRowId != nil else {
      performScrollWrite(.setOffset(minContentOffsetY), reason: "place-waiting")
      return
    }
    guard let index = rowIndex(holding: place),
          let attributes = collectionView.layoutAttributesForItem(at: IndexPath(item: index, section: 0))
    else {
      // Nothing left to go by: a chat with no place is at its newest message.
      jumpToLatest(animated: false, reason: "place-lost")
      return
    }
    let insets = collectionView.contentInset
    var offset = CGFloat(place.offsetFromTop)
    // A row that began below the header must not begin under a taller one.
    if let top = place.topInset, place.offsetFromTop >= top - 0.5 { offset = max(offset, insets.top) }
    // A place taken on a taller screen can be below the end of this one.
    offset = min(offset, max(insets.top, bounds.height - insets.bottom - 44))
    performScrollWrite(.setOffset(attributes.frame.minY - offset), reason: reason)
    let rowId = orderedRowIds[index]
    liveAnchor = Anchor(
      rowId: rowId,
      rowMinY: attributes.frame.minY,
      offsetFromViewportTop: offset,
      time: rowsById[rowId]?.time
    )
    releaseHeldPlaceAfterThisTurn()
  }

  private func releaseHeldPlaceAfterThisTurn() {
    guard !heldPlaceReleaseScheduled else { return }
    heldPlaceReleaseScheduled = true
    DispatchQueue.main.async { [weak self] in
      guard let self else { return }
      self.heldPlaceReleaseScheduled = false
      guard self.heldPlace != nil else { return }
      self.collectionView.layoutIfNeeded()
      self.heldPlace = nil
      if !self.follow.following { self.liveAnchor = self.captureAnchor() }
      self.publishGeometry()
    }
  }

  /// The place's own row, or the first one from the same moment on.
  private func rowIndex(holding place: ChatReaderPlace) -> Int? {
    if let index = orderedRowIds.firstIndex(of: place.rowId) { return index }
    guard let time = place.timestamp else { return nil }
    var last: Int?
    for (index, rowId) in orderedRowIds.enumerated() {
      guard let rowTime = rowsById[rowId]?.time else { continue }
      if rowTime >= time { return index }
      last = index
    }
    return last
  }

  /// How many messages came in below `rowId`, when they are more than one
  /// screen; nil when they fit.
  private func messagesPastOneScreen(below rowId: String) -> Int? {
    let insets = collectionView.contentInset
    let room = collectionView.bounds.height - insets.top - insets.bottom
    let width = collectionView.bounds.width
    guard room > 0, width > 0, let index = orderedRowIds.firstIndex(of: rowId) else { return nil }
    var height: CGFloat = 0
    var count = 0
    for next in orderedRowIds[(index + 1)...] {
      guard let row = rowsById[next] else { continue }
      if case .entry = row.kind { count += 1 }
      guard height <= room, !row.measuresLive else { continue }
      let key = WorkChatTranscriptHeightKey(
        rowId: next, width: width, rowRevision: row.revision, contentRevision: heightRevision
      )
      height += heightCache.height(for: key) ?? measureOffScreen(next, width: width) ?? 0
    }
    return height > room && count > 0 ? count : nil
  }

  func takeShownSend() -> Bool {
    defer { sentBubbleShown = false }
    return sentBubbleShown
  }

  // MARK: Snapshot

  func enqueue(rows: [WorkChatTranscriptRow], contentRevision: Int, interactionRevision: Int) {
    guard isViewLoaded else { return }
    // First paint establishes geometry synchronously. After that, consume the
    // latest complete frame once per burst, including a return to the old frame.
    guard hasAppliedFirstNonEmptySnapshot else {
      apply(rows: rows, contentRevision: contentRevision, interactionRevision: interactionRevision)
      return
    }
    guard updates.enqueue(rows, content: contentRevision, interaction: interactionRevision) else { return }
    DispatchQueue.main.async { [weak self] in self?.drainPendingRows() }
  }

  /// Explicit scroll commands must see the newest row ids and geometry.
  fileprivate func drainPendingRows(forScroll: Bool = false) {
    guard let pending = updates.take() else { return }
    apply(rows: pending.rows, contentRevision: pending.content, interactionRevision: pending.interaction, forScroll: forScroll)
  }

  func apply(
    rows incoming: [WorkChatTranscriptRow],
    contentRevision revision: Int,
    interactionRevision nextInteractionRevision: Int = 0,
    forScroll: Bool = false
  ) {
    guard isViewLoaded else { return }
    let revisionChanged = revision != contentRevision
    let interactionChanged = nextInteractionRevision != interactionRevision
    // Array equality short-circuits shared storage. Fresh arrays require
    // checking every row revision: even a middle row can change independently.
    if hasAppliedFirstNonEmptySnapshot, !revisionChanged, !interactionChanged,
       unresolvedRowIds.isEmpty, incoming == updates.lastRows { return }
    WorkChatTranscriptCollectionView.isApplyingRows = true
    defer { WorkChatTranscriptCollectionView.isApplyingRows = false }
    let diagnosticsStart = CACurrentMediaTime()
    defer { ScrollDiagnostics.shared.record(.transcriptApply, since: diagnosticsStart) }
    layoutWorkDepth += 1
    isApplyingSnapshot = true
    defer {
      isApplyingSnapshot = false
      layoutWorkDepth -= 1
    }

    let caughtUp = appliedCatchUpCount.map { $0 != catchUpCount } ?? false
    appliedCatchUpCount = catchUpCount
    // Against the row order that is still on screen: the anchor is a row the
    // reader can see, and resolving it after the list is replaced would map
    // its index onto whatever the insert put there.
    var anchor = heldPlace == nil && !follow.following && !isGoingToTop ? captureAnchor() : nil
    let followAnchor = heldPlace == nil && follow.following && !isGoingToTop
      && hasAppliedFirstNonEmptySnapshot && !currentGeometry.contentFitsViewport
      ? captureAnchor() : nil
    let previousContentHeight = collectionView.contentSize.height
    // Not among the next rows (a turn that folded, a rewritten history): the
    // first row under it that is still there keeps the place, or else the
    // nearest one in time.
    let anchorIsLost = anchor.map { lost in !incoming.contains { $0.id == lost.rowId } } ?? false
    if anchorIsLost, let lost = anchor {
      let next = Set(incoming.map(\.id))
      anchor = visibleAnchors().first { $0.rowMinY > lost.rowMinY && next.contains($0.rowId) } ?? lost
    }

    contentRevision = revision
    interactionRevision = nextInteractionRevision
    let previousLastEntry = updates.lastEntryRowId
    let change = updates.replace(with: incoming)
    let changedRowIds = change.changed
    let hasNewMessage = updates.lastEntryRowId != previousLastEntry
    if caughtUp { _ = stayOnLastSeen() }
    // From here on the reader sees messages as they come.
    if caughtUp || (hasNewMessage && UIApplication.shared.applicationState == .active) { lastSeen = nil }
    var snapshot: NSDiffableDataSourceSnapshot<Section, String>
    if change.incremental {
      snapshot = dataSource.snapshot()
      if !change.inserted.isEmpty {
        if let before = change.before {
          snapshot.insertItems(change.inserted, beforeItem: before)
        } else {
          snapshot.appendItems(change.inserted, toSection: .main)
        }
      }
    } else {
      snapshot = NSDiffableDataSourceSnapshot()
      snapshot.appendSections([.main])
      snapshot.appendItems(orderedRowIds, toSection: .main)
    }
    if !change.incremental || revisionChanged || !changedRowIds.isEmpty {
      heightCache.prune(keeping: rowsById, contentRevision: heightRevision)
    }
    let nextIds = orderedRowIds
    let unresolved = unresolvedRowIds.filter { rowsById[$0] != nil }
    var reconfigure = changedRowIds
    if !unresolved.isEmpty {
      reconfigure.append(contentsOf: unresolved.subtracting(changedRowIds))
    }
    if revisionChanged || interactionChanged {
      // Rows on screen (and the few UIKit may have prepared next to them)
      // only: an off-screen row has no cell, configures fresh when it scrolls
      // in, and its height key carries the content revision, so it measures
      // anew. Reconfiguring every row of a long transcript on an artifact or
      // width change made UIKit diff all of them on the main thread, long
      // enough for the watchdog to kill the app.
      let alreadyReconfigured = Set(reconfigure)
      reconfigure.append(contentsOf: preparedRowIds(in: nextIds).filter {
        !alreadyReconfigured.contains($0)
      })
    }
    unresolvedRowIds.removeAll()
    if !reconfigure.isEmpty {
      snapshot.reconfigureItems(reconfigure)
      if ScrollDiagnostics.shared.isRunning {
        for _ in reconfigure { ScrollDiagnostics.shared.count(.transcriptReconfigure) }
      }
    }
    let heldAnchor = anchor ?? (!change.incremental ? followAnchor.flatMap { rowsById[$0.rowId] != nil ? $0 : nil } : nil)
    ScrollDiagnostics.shared.measure(.transcriptSnapshotApply) {
      isCommittingRows = true
      layout.heldRow = heldAnchor.map { ($0.rowId, $0.offsetFromViewportTop) }
      dataSource.apply(snapshot, animatingDifferences: false)
      layout.heldRow = nil
      isCommittingRows = false
    }
    // A settled follower pins from handleLayoutPass after UIKit measures.
    // First paint, active gestures and reader anchors need geometry now.
    let deferPin = !forScroll && hasAppliedFirstNonEmptySnapshot && follow.following
      && !follow.inUserSession && !animatingToLatest
    if deferPin {
      followPinNeeded = true
      collectionView.setNeedsLayout()
    } else {
      ScrollDiagnostics.shared.measure(.transcriptApplyLayout) {
        collectionView.layoutIfNeeded()
      }
    }

    let isFirstContent = !hasAppliedFirstNonEmptySnapshot && !nextIds.isEmpty
    if isFirstContent {
      hasAppliedFirstNonEmptySnapshot = true
    }

    WorkChatScrollTrace.contentSize(
      previousContent: previousContentHeight,
      nextContent: collectionView.contentSize.height,
      previousContainer: lastBoundsSize.height,
      nextContainer: collectionView.bounds.height,
      offsetY: collectionView.contentOffset.y,
      following: follow.following
    )

    if follow.following {
      // Appends while following land at the tail. Everything else the pass
      // moved is below the reader by construction.
      followPinNeeded = true
      if !deferPin, !animatingToLatest, !follow.inUserSession {
        performScrollWrite(
          .pinToBottom(animated: false),
          reason: isFirstContent ? "initial-content" : "content-append"
        )
      }
    } else if heldPlace != nil {
      assertHeldPlace(reason: isFirstContent ? "initial-place" : "place")
    } else if let anchor {
      if anchorIsLost, !isReaderScrolling {
        heldPlace = place(of: anchor)
        assertHeldPlace(reason: "place-nearest")
        saveReaderPlace()
      } else if !restoreAnchorIfMoved(anchor, reason: "anchor-restore", shiftDuringUserScroll: true) {
        // Content inserted or resized above the reader. The restore puts the
        // anchored row back where it was; UIKit already compensated whatever
        // it measured itself, and this covers the rest.
        liveAnchor = captureAnchor()
      }
    }
    if jumpsWithNextRows, hasNewMessage {
      jumpsWithNextRows = false
      jumpToLatest(animated: !UIAccessibility.isReduceMotionEnabled, reason: "message-sent")
    }
    lastContentHeight = collectionView.contentSize.height
    // Judged once the apply's own restore has run: the layout pass inside it
    // is an intermediate state, never composited.
    scheduleJumpProbe()
    premeasureSkipped.removeAll()
    if premeasureAttempted.count > 4096 { premeasureAttempted.removeAll() }
    lastChangedRowIds = Set(changedRowIds)
    schedulePremeasure()
    onRowsApplied?(nextIds.count)
    // A prepend on a short thread need not move the offset. Give paging a
    // post-apply measurement even when UIKit emits no scroll event.
    publishGeometry()
  }

  /// Margin of rows past each visible edge that may hold a prefetched cell.
  let preparedRowMargin = 12

  /// Ids of the rows on screen plus `preparedRowMargin` on each side, in the
  /// next row order. Visible index paths still refer to the order on screen,
  /// so the range is resolved by id.
  func preparedRowIds(in nextIds: [String]) -> [String] {
    let visibleIds = collectionView.indexPathsForVisibleItems.compactMap { indexPath in
      dataSource.itemIdentifier(for: indexPath)
    }
    guard !visibleIds.isEmpty, !nextIds.isEmpty else { return [] }
    let visible = Set(visibleIds)
    guard let first = nextIds.firstIndex(where: visible.contains),
          let last = nextIds.lastIndex(where: visible.contains) else { return [] }
    let lower = max(0, first - preparedRowMargin)
    let upper = min(nextIds.count - 1, last + preparedRowMargin)
    return Array(nextIds[lower...upper])
  }

  var jumpProbe: JumpProbe?
  var jumpProbeScheduled = false
  /// Offset the reader moved since `jumpProbe` was taken (see
  /// `noteObservedOffset`).
  var userScrollSinceProbe: CGFloat = 0
  var lastObservedOffsetY: CGFloat = .nan
  /// > 0 while the transcript itself is laying out, applying, or writing the
  /// offset: a `didScroll` raised in there is UIKit compensating a self-sizing
  /// row or one of our writes, never the reader.
  var layoutWorkDepth = 0
  var isApplyingSnapshot = false
  /// While the data source takes the new rows: `orderedRowIds` is already the
  /// new order, the layout may still be the old one.
  var isCommittingRows = false

  var lastFingerY: CGFloat?
}

// MARK: - Edge fade

/// A touch-transparent gradient of the transcript canvas colour, strongest at
/// the screen edge and clear where the chrome's band ends. Reduce
/// Transparency makes it close to opaque, so controls sit on a calm surface.
final class WorkChatEdgeFadeView: UIView {
  private let edge: UIRectEdge
  private let gradient = CAGradientLayer()
  /// Top edge only: how far down the band (0...1) the canvas is solid. The
  /// thread is gone under the clock and the header's capsules, and comes back
  /// over the rest of the band.
  var solidEnd: CGFloat = 0.45 {
    didSet { if solidEnd != oldValue { refreshColors() } }
  }

  init(edge: UIRectEdge) {
    self.edge = edge
    super.init(frame: .zero)
    isUserInteractionEnabled = false
    translatesAutoresizingMaskIntoConstraints = false
    layer.addSublayer(gradient)
    NotificationCenter.default.addObserver(
      self,
      selector: #selector(refreshColors),
      name: UIAccessibility.reduceTransparencyStatusDidChangeNotification,
      object: nil
    )
    registerForTraitChanges([UITraitUserInterfaceStyle.self]) { (view: WorkChatEdgeFadeView, _) in
      view.refreshColors()
    }
    refreshColors()
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

  override func layoutSubviews() {
    super.layoutSubviews()
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    gradient.frame = bounds
    CATransaction.commit()
  }

  @objc private func refreshColors() {
    let canvas = UIColor(workChatCanvasBackground).resolvedColor(with: traitCollection)
    let isOpaque = UIAccessibility.isReduceTransparencyEnabled
    // Listed from the screen edge inward.
    let stops: [(CGFloat, CGFloat)] = edge == .top
      ? [(0, 1), (solidEnd, 1), ((1 + solidEnd) / 2, isOpaque ? 0.75 : 0.64), (1, 0)]
      : [(0, isOpaque ? 0.97 : 0.86), (0.45, isOpaque ? 0.9 : 0.55), (1, 0)]
    let ordered = edge == .top ? stops : stops.reversed().map { (1 - $0.0, $0.1) }
    gradient.colors = ordered.map { canvas.withAlphaComponent($0.1).cgColor }
    gradient.locations = ordered.map { NSNumber(value: Double($0.0)) }
    gradient.startPoint = CGPoint(x: 0.5, y: 0)
    gradient.endPoint = CGPoint(x: 0.5, y: 1)
  }
}

// MARK: - Pre-measure ticker

/// Runs one piece of idle work per display frame until it says there is none.
@MainActor
final class WorkChatPremeasureTicker {
  private var link: CADisplayLink?
  private var step: (() -> Bool)?

  func start(_ step: @escaping () -> Bool) {
    self.step = step
    if let link {
      link.isPaused = false
      return
    }
    let link = CADisplayLink(target: Proxy(owner: self), selector: #selector(Proxy.tick))
    link.preferredFrameRateRange = CAFrameRateRange(minimum: 30, maximum: 60, preferred: 60)
    // Not in `.common`: it waits out a scroll by itself.
    link.add(to: .main, forMode: .default)
    self.link = link
  }

  func stop() {
    link?.invalidate()
    link = nil
    step = nil
  }

  private func tick() {
    if step?() != true { link?.isPaused = true }
  }

  /// A display link keeps its target alive; this one does not keep the owner.
  @MainActor
  private final class Proxy: NSObject {
    weak var owner: WorkChatPremeasureTicker?
    init(owner: WorkChatPremeasureTicker) { self.owner = owner }
    @objc func tick() { owner?.tick() }
  }
}

// MARK: - Idle first-open pre-warm

/// Prepares first-time chat transcript and chrome view/font metadata in small
/// `.default`-mode slices while the Work list sits idle after launch. Starts
/// no subscriptions, reads, or focus and retains nothing after each slice.
@MainActor
enum WorkChatFirstOpenPrewarm {
  private static var started = false
  private static var cancelled = false
  private static var task: Task<Void, Never>?

  static func scheduleIfNeeded() {
    guard !started, !cancelled else { return }
    started = true
    task = Task { @MainActor in
      // Let the Work list settle before doing any idle work.
      try? await Task.sleep(for: .milliseconds(1_000))
      guard !cancelled, !Task.isCancelled else { return }
      let steps: [@MainActor () -> Void] = [
        warmCellAndLayout,
        warmMarkdownParse,
        warmInlineMarkdown,
        warmMarkdownView,
        warmCodeBlock,
        warmTable,
        warmUserAndTurnEnd,
        warmHeaderAndChrome,
      ]
      for work in steps {
        guard !cancelled, !Task.isCancelled else { break }
        await runInDefaultRunLoopMode {
          guard !cancelled else { return }
          work()
        }
        try? await Task.sleep(for: .milliseconds(40))
      }
      task = nil
    }
  }

  static func cancel() {
    cancelled = true
    task?.cancel()
    task = nil
  }

  private static func runInDefaultRunLoopMode(_ block: @escaping @MainActor () -> Void) async {
    await withCheckedContinuation { continuation in
      let rl = CFRunLoopGetMain()
      CFRunLoopPerformBlock(rl, CFRunLoopMode.defaultMode.rawValue) {
        MainActor.assumeIsolated {
          block()
        }
        continuation.resume()
      }
      CFRunLoopWakeUp(rl)
    }
  }

  private static func measureTemporaryCell<Content: View>(width: CGFloat = 370, @ViewBuilder _ content: () -> Content) {
    let cell = WorkChatTranscriptCell(frame: CGRect(x: 0, y: 0, width: width, height: 44))
    cell.contentConfiguration = UIHostingConfiguration { content().ignoresSafeArea() }
      .margins(.horizontal, 16)
      .margins(.vertical, WorkChatTranscriptController.rowSpacing / 2)
    _ = cell.height(atWidth: width)
    cell.contentConfiguration = nil
  }

  private static func warmCellAndLayout() {
    let layout = WorkChatTranscriptLayout()
    let cv = WorkChatTranscriptCollectionViewBody(frame: CGRect(x: 0, y: 0, width: 370, height: 600), collectionViewLayout: layout)
    cv.layoutIfNeeded()
    measureTemporaryCell {
      Text("Warm").font(WorkChatTypography.body)
    }
  }

  private static func warmMarkdownParse() {
    _ = parseMarkdownBlocks("Warm **bold** text.")
    _ = markdownAttributedString("Warm **bold** and *italic* prose.", intermediate: false)
  }

  private static func warmInlineMarkdown() {
    measureTemporaryCell {
      WorkInlineMarkdownText(text: "Warm **bold** prose.")
    }
  }

  private static func warmMarkdownView() {
    measureTemporaryCell {
      WorkMarkdownRenderer(markdown: "Warm **bold** and *italic* prose.")
    }
  }

  private static func warmCodeBlock() {
    measureTemporaryCell {
      WorkMarkdownRenderer(markdown: "```swift\nlet x = 1\n```")
    }
  }

  private static func warmTable() {
    measureTemporaryCell {
      WorkMarkdownRenderer(markdown: "| A | B |\n| - | - |\n| 1 | 2 |")
    }
  }

  private static func warmUserAndTurnEnd() {
    let marker = WorkTurnEndMarker(
      turnId: "warm",
      time: "2026-01-01T00:00:00Z",
      workedDurationLabel: "2s",
      status: "completed",
      terminalReasonLabel: nil,
      provider: "claude",
      modelLabel: "Claude",
      modelId: nil
    )
    measureTemporaryCell {
      VStack(alignment: .leading, spacing: 8) {
        WorkUserMessageRowLayout {
          Text("Warm").font(WorkChatTypography.body).padding(12)
        }
        WorkTurnEndMarkerView(marker: marker)
      }
    }
  }

  private static func warmHeaderAndChrome() {
    measureTemporaryCell {
      VStack(spacing: 8) {
        WorkChatGlassHeader(title: "Warm", subtitle: "Studio", onBack: {}) {
          EmptyView()
        }
        HStack {
          ADEComposerSendButton(
            enabled: false,
            sending: false,
            accessibilityLabelText: "Send",
            systemImageName: "arrow.up",
            minimumTapTargetSize: 40,
            diameter: 34
          ) {}
          WorkJumpToLatestPill(count: 1) {}
        }
      }
    }
  }
}
