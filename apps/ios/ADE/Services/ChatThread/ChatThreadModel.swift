import Foundation
import Observation
import QuartzCore
import UIKit

/// The transcript that draws a chat, for the moves that start outside it.
@MainActor
protocol ChatThreadTranscript: AnyObject {
  /// The reader sent a message and its bubble is in the next frame.
  func showSentMessage()
  func showNewest()
}

/// The first frame an engine made, for the screen that opens on it. Frames reach
/// the model over the main actor, and that is busy with the very layout that
/// needs this one: without it a saved chat drew a placeholder first.
final class ChatThreadSavedFrame: @unchecked Sendable {
  private let condition = NSCondition()
  private var frame: ChatThreadFrame?
  private var isOver = false

  func offer(_ next: ChatThreadFrame) {
    condition.lock()
    defer { condition.unlock() }
    guard !isOver, frame == nil else { return }
    frame = next
    condition.signal()
  }

  /// Once. Waits at most `seconds` for a disk read that is still running.
  func take(within seconds: TimeInterval) -> ChatThreadFrame? {
    condition.lock()
    defer { condition.unlock() }
    let limit = Date(timeIntervalSinceNow: seconds)
    while frame == nil, !isOver, condition.wait(until: limit) {}
    isOver = true
    defer { frame = nil }
    return frame
  }

  /// A frame arrived the usual way: this one is not needed any more.
  func close() {
    condition.lock()
    defer { condition.unlock() }
    isOver = true
    frame = nil
  }
}

/// The main-actor face of one `ChatThreadEngine`. Holds the newest frame;
/// SwiftUI observes `frame` and nothing else.
///
/// Frames are applied at most once per display frame. A frame that arrives
/// while the thread is idle (nothing applied within the last display frame)
/// applies at once; frames that arrive in a burst wait for the shared
/// `ChatThreadFrameCoalescer`. Urgent frames (turn started/ended, pending
/// input appeared/resolved, local echo, optimistic steer) always apply
/// immediately.
@Observable
@MainActor
final class ChatThreadModel {
  private(set) var frame: ChatThreadFrame?
  /// `frame` without observation tracking, for reads made while the transcript
  /// collection view applies rows (see `WorkChatTranscriptCollectionView
  /// .isApplyingRows`). Always equal to `frame`.
  @ObservationIgnored private(set) var untrackedFrame: ChatThreadFrame?

  let key: ChatThreadKey
  @ObservationIgnored let engine: ChatThreadEngine
  @ObservationIgnored let engineInstanceId: UInt64
  @ObservationIgnored weak var registry: ChatThreadRegistry?
  @ObservationIgnored private var pendingFrame: ChatThreadFrame?
  @ObservationIgnored private var savedFrame: ChatThreadSavedFrame?
  /// `CACurrentMediaTime()` of the last apply, for the idle fast path.
  @ObservationIgnored private var lastAppliedAt: CFTimeInterval = 0
  @ObservationIgnored private var latestOverlays: ChatThreadOverlays?
  @ObservationIgnored private var overlayDrainTask: Task<Void, Never>?
  /// The last overlays handed to the engine. Several views own different
  /// fields (the destination owns echoes and summary, the transcript owns the
  /// paging window and answered inputs), so they edit this value in place.
  @ObservationIgnored private(set) var overlays = ChatThreadOverlays()

  // What the chat keeps while no view draws it. A view goes with every Back,
  // fold and unfold; its successor takes these and lands on the same row, at
  // heights already measured.

  @ObservationIgnored let transcriptHeights = WorkChatTranscriptHeightCache()
  @ObservationIgnored let proofBoxes = WorkProofBoxes()
  /// Nil while the reader follows the newest message.
  @ObservationIgnored private(set) var readerPlace: ChatReaderPlace?
  /// The band the composer covered, keyboard away: the inset of the first
  /// layout, before the new view has measured its own.
  @ObservationIgnored var restingBottomInset: CGFloat?
  /// The same for a chat opened for the first time, and the height of the
  /// whole transcript. Saved as the app leaves the screen: a launch lays the
  /// open chat out before it has measured either.
  static var lastRestingBottomInset: CGFloat? = savedFirstLayout?.first
  static var lastViewportHeight: CGFloat = savedFirstLayout?.last ?? 0

  private static let firstLayoutKey = "ade.chat.firstLayout.v1"
  private static var savedFirstLayout: [CGFloat]? {
    let saved = UserDefaults.standard.array(forKey: firstLayoutKey) as? [Double]
    return saved?.count == 2 ? saved?.map { CGFloat($0) } : nil
  }

  static func saveFirstLayout() {
    guard let inset = lastRestingBottomInset, lastViewportHeight > 0 else { return }
    UserDefaults.standard.set([Double(inset), Double(lastViewportHeight)], forKey: firstLayoutKey)
  }
  @ObservationIgnored weak var transcript: (any ChatThreadTranscript)?

  init(
    key: ChatThreadKey,
    engine: ChatThreadEngine,
    engineInstanceId: UInt64 = 0,
    registry: ChatThreadRegistry?,
    readerPlace: ChatReaderPlace? = nil,
    savedFrame: ChatThreadSavedFrame? = nil
  ) {
    self.key = key
    self.engine = engine
    self.engineInstanceId = engineInstanceId
    self.registry = registry
    self.readerPlace = readerPlace
    self.savedFrame = savedFrame
    overlays.readerIsAboveTail = readerPlace != nil
  }

  // MARK: Reader

  /// Whether the reader left the tail, told as it happens (a scroll may still
  /// be running): the paging window must hold still from then on.
  func readerFollows(_ follows: Bool) {
    updateOverlays { $0.readerIsAboveTail = !follows }
    if follows { setReaderPlace(nil) }
  }

  func setReaderPlace(_ place: ChatReaderPlace?) {
    guard place != readerPlace else { return }
    readerPlace = place
    registry?.readerPlaceChanged(place, of: self)
  }

  func openAtNewest() {
    readerFollows(true)
    transcript?.showNewest()
  }

  /// Edit some overlay fields and send the result when anything changed.
  /// Synchronous up to the engine hop, so a send handler that calls this
  /// before its first `await` gets the echo into the next frame.
  func updateOverlays(_ mutate: (inout ChatThreadOverlays) -> Void) {
    var next = overlays
    mutate(&next)
    guard next != overlays else { return }
    setOverlays(next)
  }

  /// Overlays from the view (echoes, optimistic steers, answered inputs,
  /// summary fields, viewport). Coalesced: only the newest value is sent, and
  /// the resulting frame applies without waiting for the display link.
  func setOverlays(_ overlays: ChatThreadOverlays) {
    // The bubble of a message sent just now, before the machine answered: the
    // thread goes to it at once, wherever the reader was.
    let known = Set(self.overlays.localEchoMessages.map(\.id))
    let sentNow = overlays.localEchoMessages.contains { echo in
      !known.contains(echo.id)
        && (workParsedDate(echo.timestamp).map { abs($0.timeIntervalSinceNow) < 5 } ?? false)
    }
    self.overlays = overlays
    latestOverlays = overlays
    if sentNow { transcript?.showSentMessage() }
    guard overlayDrainTask == nil else { return }
    overlayDrainTask = Task { @MainActor [weak self] in
      while let self, let next = self.latestOverlays {
        self.latestOverlays = nil
        if let frame = await self.engine.setOverlays(next) {
          self.apply(frame)
        }
      }
      self?.overlayDrainTask = nil
    }
  }

  func loadOlder() async -> WorkChatOlderHistoryLoadResult {
    guard let registry else { return .failed }
    return await registry.loadOlder(key)
  }

  func retry() {
    registry?.retry(key)
  }

  // MARK: Delivery

  /// For a screen about to draw this chat for the first time: the saved
  /// transcript, if its read ends within `seconds`.
  func showSavedFrame(within seconds: TimeInterval) {
    guard frame == nil, let savedFrame else { return }
    self.savedFrame = nil
    let start = CACurrentMediaTime()
    let saved = savedFrame.take(within: seconds)
    ScrollDiagnostics.shared.event("thread.savedFrame", [
      "ms": Int((CACurrentMediaTime() - start) * 1_000),
      "rows": saved?.presentation.renderEntries.count ?? -1,
    ])
    if let saved { receive(saved) }
  }

  /// Called by the registry for every frame the engine emits.
  func receive(_ frame: ChatThreadFrame) {
    guard !frame.ingestDiagnostics.awaitingBoundaryPage else { return }
    guard frame.revision > (self.frame?.revision ?? 0) else { return }
    if frame.isUrgent {
      pendingFrame = nil
      apply(frame)
      return
    }
    if let pendingFrame, pendingFrame.revision >= frame.revision { return }
    // Idle thread: waiting for the next display-link tick only adds latency,
    // so the first frame after a quiet display frame applies now. Frames in a
    // burst still coalesce to one apply per display frame.
    if pendingFrame == nil,
       CACurrentMediaTime() - lastAppliedAt >= ChatThreadFrameCoalescer.displayFrameInterval {
      apply(frame)
      return
    }
    pendingFrame = frame
    ChatThreadFrameCoalescer.shared.enqueue(self)
  }

  /// Display-link tick: apply the newest pending frame.
  func applyPendingFrame() {
    guard let pendingFrame else { return }
    self.pendingFrame = nil
    apply(pendingFrame)
  }

  var hasPendingFrame: Bool { pendingFrame != nil }

  private func apply(_ next: ChatThreadFrame) {
    guard !next.ingestDiagnostics.awaitingBoundaryPage else { return }
    guard next.revision > (frame?.revision ?? 0) else { return }
    let state = chatThreadSignposter.beginInterval("thread.apply", id: chatThreadSignposter.makeSignpostID())
    lastAppliedAt = CACurrentMediaTime()
    savedFrame?.close()
    savedFrame = nil
    frame = next
    untrackedFrame = next
    chatThreadSignposter.endInterval("thread.apply", state)
    // Its rows are not here to go back to: the chat opens at its newest message.
    if let lost = next.lostPlace, lost == readerPlace { openAtNewest() }
    registry?.frameApplied(next, key: key, engineInstanceId: engineInstanceId)
  }
}

/// One `CADisplayLink` shared by every model. Runs only while some model has
/// a pending frame.
@MainActor
final class ChatThreadFrameCoalescer {
  static let shared = ChatThreadFrameCoalescer()

  /// One frame of the main display (8.3 ms on a 120 Hz ProMotion phone).
  static let displayFrameInterval: CFTimeInterval =
    1.0 / Double(max(60, UIScreen.main.maximumFramesPerSecond))

  private var pending: [ObjectIdentifier: ChatThreadModel] = [:]
  private var displayLink: CADisplayLink?
  private lazy var proxy = ChatThreadDisplayLinkProxy(owner: self)

  func enqueue(_ model: ChatThreadModel) {
    pending[ObjectIdentifier(model)] = model
    if let displayLink {
      displayLink.isPaused = false
      return
    }
    let link = CADisplayLink(target: proxy, selector: #selector(ChatThreadDisplayLinkProxy.tick(_:)))
    link.add(to: .main, forMode: .common)
    displayLink = link
  }

  /// Apply every pending frame now (tests, or before a synchronous read).
  func flushAll() {
    let models = pending.values
    pending.removeAll()
    for model in models { model.applyPendingFrame() }
    displayLink?.isPaused = true
  }

  fileprivate func tick() {
    flushAll()
  }
}

@MainActor
private final class ChatThreadDisplayLinkProxy: NSObject {
  weak var owner: ChatThreadFrameCoalescer?

  init(owner: ChatThreadFrameCoalescer) {
    self.owner = owner
  }

  @objc func tick(_ link: CADisplayLink) {
    owner?.tick()
  }
}
