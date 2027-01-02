import SwiftUI
import SwiftTerm
import UIKit

/// SwiftTerm's iOS view snaps the viewport to the bottom on every emitted
/// scroll event (i.e. each new output line). While the user is reading
/// scrollback we suppress that snap so streaming output cannot yank the view;
/// `resumeAutoScroll()` re-enables following and performs one snap-to-bottom.
final class ADESwiftTermView: TerminalView {
  private(set) var isReadOnly = false
  weak var readOnlyPinch: UIPinchGestureRecognizer?
  override var canBecomeFirstResponder: Bool { !isReadOnly && super.canBecomeFirstResponder }

  static func configured(fontSize: CGFloat, readOnly: Bool = false) -> ADESwiftTermView {
    let view = ADESwiftTermView(
      frame: CGRect(x: 0, y: 0, width: 390, height: 640),
      font: UIFont.monospacedSystemFont(ofSize: fontSize, weight: .regular)
    )
    // The SwiftUI key bar replaces SwiftTerm's stock accessory strip.
    view.inputAccessoryView = nil
    view.backgroundColor = .black
    view.nativeBackgroundColor = .black
    view.nativeForegroundColor = UIColor(white: 0.92, alpha: 1)
    view.keyboardAppearance = .dark
    view.changeScrollback(10_000)
    view.isReadOnly = readOnly
    if readOnly {
      view.allowMouseReporting = false
      view.contentInsetAdjustmentBehavior = .never
    }
    return view
  }

  var holdScrollOnOutput = false
  var onLayout: (() -> Void)?
  var onFocusChange: (() -> Void)?

  override func becomeFirstResponder() -> Bool {
    let accepted = super.becomeFirstResponder()
    if accepted { onFocusChange?() }
    return accepted
  }

  override func resignFirstResponder() -> Bool {
    let resigned = super.resignFirstResponder()
    if resigned { onFocusChange?() }
    return resigned
  }

  // Apps that enable mouse reporting (Claude Code, htop, …) scroll by
  // consuming wheel events, but SwiftTerm's iOS pan handler only synthesizes
  // press/drag/release — so panning a mouse-mode TUI did nothing. Translate
  // vertical pans into wheel events ourselves while mouse reporting is on,
  // and keep SwiftTerm's drag-event pan out of the way (taps still report).
  private let wheelPanGesture = UIPanGestureRecognizer()
  private var wheelPanResidual: CGFloat = 0
  /// Points of pan travel per synthesized wheel tick. Roughly half a cell:
  /// fine enough to feel direct, coarse enough not to flood the PTY.
  private var wheelTickStride: CGFloat {
    let rows = max(1, getTerminal().rows)
    return max(8, bounds.height / CGFloat(rows) / 2)
  }

  private var mouseReportingActive: Bool {
    getTerminal().mouseMode != .off
  }

  func installWheelPanGesture() {
    guard wheelPanGesture.view == nil else { return }
    wheelPanGesture.addTarget(self, action: #selector(handleWheelPan(_:)))
    wheelPanGesture.maximumNumberOfTouches = 1
    addGestureRecognizer(wheelPanGesture)
  }

  override func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
    if isReadOnly { return gestureRecognizer === panGestureRecognizer || gestureRecognizer === readOnlyPinch }
    if gestureRecognizer === wheelPanGesture {
      return mouseReportingActive
    }
    // While mouse reporting is on, suppress both SwiftTerm's drag-event pan
    // and the scroll view's own pan (a mouse-mode TUI has no scrollback to
    // move; rubber-banding under the wheel stream just adds noise).
    if mouseReportingActive, gestureRecognizer is UIPanGestureRecognizer {
      return false
    }
    return super.gestureRecognizerShouldBegin(gestureRecognizer)
  }

  @objc private func handleWheelPan(_ gesture: UIPanGestureRecognizer) {
    let terminal = getTerminal()
    guard terminal.mouseMode != .off else { return }
    switch gesture.state {
    case .began:
      wheelPanResidual = 0
    case .changed:
      let translation = gesture.translation(in: self).y + wheelPanResidual
      let stride = wheelTickStride
      let ticks = Int(translation / stride)
      guard ticks != 0 else { return }
      wheelPanResidual = translation - CGFloat(ticks) * stride
      gesture.setTranslation(.zero, in: self)
      // Finger moving down reveals earlier content → wheel up (button 4).
      let button = ticks > 0 ? 4 : 5
      let flags = terminal.encodeButton(button: button, release: false, shift: false, meta: false, control: false)
      let location = gesture.location(in: self)
      let col = max(0, min(terminal.cols - 1, Int(location.x / max(1, bounds.width / CGFloat(max(1, terminal.cols))))))
      let row = max(0, min(terminal.rows - 1, Int(location.y / max(1, bounds.height / CGFloat(max(1, terminal.rows))))))
      for _ in 0..<min(abs(ticks), 12) {
        terminal.sendEvent(buttonFlags: flags, x: col, y: row)
      }
    default:
      wheelPanResidual = 0
    }
  }

  override func scrolled(source terminal: Terminal, yDisp: Int) {
    guard !holdScrollOnOutput else { return }
    super.scrolled(source: terminal, yDisp: yDisp)
  }

  func resumeAutoScroll() {
    holdScrollOnOutput = false
    // super's implementation ignores yDisp: it re-syncs contentSize and pins
    // the viewport to the bottom of the scrollback.
    super.scrolled(source: getTerminal(), yDisp: 0)
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    onLayout?()
  }
}

/// Offline viewport only. No session controller, input delegate or PTY subscription.
/// The parent keys this view by the copy so a refresh starts with a clean grid.
struct SavedSwiftTermView: UIViewRepresentable {
  let text: String
  let format: String

  @MainActor
  final class Coordinator: NSObject {
    private var initialSize: CGFloat = 0
    private var scrollFraction: CGFloat = 1

    @objc func pinch(_ gesture: UIPinchGestureRecognizer) {
      guard let view = gesture.view as? ADESwiftTermView else { return }
      if gesture.state == .began {
        initialSize = view.font.pointSize
        let bottom = max(0, view.contentSize.height - view.bounds.height)
        scrollFraction = bottom == 0 || bottom - view.contentOffset.y <= 1 ? 1 : max(0, view.contentOffset.y / bottom)
      }
      guard gesture.state == .changed else { return }
      let stepped = (initialSize * gesture.scale * 2).rounded() / 2
      let size = min(TerminalSessionController.maxFontSize, max(TerminalSessionController.minFontSize, stepped))
      guard size != view.font.pointSize else { return }
      view.holdScrollOnOutput = true
      view.font = .monospacedSystemFont(ofSize: size, weight: .regular)
      // SwiftTerm's font setter resets the cursor and schedules a scroller
      // sync that snaps to the tail. Restore our anchor after that sync.
      view.getTerminal().hideCursor()
      DispatchQueue.main.async { [weak view, fraction = scrollFraction] in
        guard let view else { return }
        view.resumeAutoScroll()
        guard fraction < 1 else { return }
        let bottom = max(0, view.contentSize.height - view.bounds.height)
        view.setContentOffset(CGPoint(x: 0, y: bottom * fraction), animated: false)
      }
    }
  }

  func makeCoordinator() -> Coordinator { Coordinator() }

  func makeUIView(context: Context) -> ADESwiftTermView {
    let view = ADESwiftTermView.configured(fontSize: TerminalSessionController.defaultFontSize, readOnly: true)
    let pinch = UIPinchGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.pinch(_:)))
    view.readOnlyPinch = pinch
    view.panGestureRecognizer.maximumNumberOfTouches = 1
    view.addGestureRecognizer(pinch)
    view.onLayout = { [weak view] in
      guard let view, view.bounds.width > 10, view.bounds.height > 10 else { return }
      view.onLayout = nil
      let bytes = Self.displayBytes(text, ansi: format == "xterm")
      view.holdScrollOnOutput = true
      view.feed(byteArray: bytes[...])
      view.resumeAutoScroll()
    }
    return view
  }

  func updateUIView(_ uiView: ADESwiftTermView, context: Context) {}

  /// Same drawing-only policy as savedTerminalAnsi.ts. Consume entire control
  /// strings (including OSC 52) and reject mode changes and terminal queries.
  private static func displayBytes(_ text: String, ansi: Bool) -> [UInt8] {
    let input = Array(text.unicodeScalars)
    var result = "\u{1b}[?25l"
    result.reserveCapacity(text.utf8.count)
    var i = 0
    while i < input.count {
      let c = input[i]
      i += 1
      if c == "\n" && !ansi && result.utf8.last != 13 { result.append("\r") }
      if c == "\r" || c == "\n" || c == "\t" || (c.value >= 32 && !(127...159).contains(c.value)) {
        result.unicodeScalars.append(c)
        continue
      }
      let escaped = c.value == 27
      if escaped && i == input.count { break }
      let kind = escaped ? input[i] : c
      if escaped { i += 1 }
      if kind == "[" || kind.value == 155 {
        let start = i
        while i < input.count && (32...63).contains(input[i].value) { i += 1 }
        guard i < input.count, (64...126).contains(input[i].value) else { continue }
        let args = input[start..<i]
        let final = input[i]
        i += 1
        guard ansi else { continue }
        if "mABCDXHKJ".unicodeScalars.contains(final), args.allSatisfy({ (48...59).contains($0.value) }) {
          result.append("\u{1b}[")
          result.unicodeScalars.append(contentsOf: args)
          result.unicodeScalars.append(final)
        } else if final == "h", ["?47", "?1047", "?1049"].contains(String(String.UnicodeScalarView(args))) {
          result.append("\u{1b}[0m\r\n")
          if input[i...].starts(with: "\u{1b}[H".unicodeScalars) { i += 3 }
        }
      } else if escaped ? "]PX^_".unicodeScalars.contains(kind) : [144, 152, 157, 158, 159].contains(kind.value) {
        while i < input.count {
          let byte = input[i].value
          i += 1
          if byte == 7 || byte == 156 { break }
          if byte == 27 && i < input.count && input[i] == "\\" { i += 1; break }
        }
      } else if escaped && (32...47).contains(kind.value) {
        while i < input.count && (32...47).contains(input[i].value) { i += 1 }
        if i < input.count && (48...126).contains(input[i].value) { i += 1 }
      }
    }
    return Array(result.utf8)
  }
}

/// Owns the SwiftTerm view, its delegate wiring, the loaded transcript byte
/// window (for history paging), input coalescing, and scroll-pinning state for
/// the full-screen terminal session.
@MainActor
final class TerminalSessionController: NSObject, ObservableObject {
  @Published private(set) var isPinnedToBottom = true
  /// Live chunks received since the user scrolled up; drives "↓ Live N".
  @Published private(set) var liveChunksWhileScrolledUp = 0
  @Published private(set) var isLoadingHistory = false
  @Published private(set) var hasExited = false
  @Published private(set) var isResuming = false
  @Published private(set) var resumeError: String?
  @Published private(set) var isSubscribed = false
  @Published private(set) var hasPainted = false
  @Published private(set) var subscribeError: String?
  @Published private(set) var ctrlArmed = false
  @Published private(set) var hasKeyboardFocus = false
  @Published private(set) var bellPulse = 0
  /// Bumped when typed input is dropped because the host is unreachable.
  @Published private(set) var blockedInputPulse = 0
  @Published private(set) var inputStatusMessage: String?
  @Published private(set) var fontSize: CGFloat = TerminalSessionController.defaultFontSize

  static let defaultFontSize: CGFloat = 12
  fileprivate static let minFontSize: CGFloat = 8
  fileprivate static let maxFontSize: CGFloat = 20
  private static let transcriptByteCap = 4 * 1024 * 1024
  private static let maxQueuedEvents = 256

  @Published private(set) var cliTurn: TerminalCliTurn?
  private(set) var sessionId = ""
  /// The connection of the session's own machine: `SyncService` for the
  /// workspace owner, or that machine's light link.
  private weak var transport: TerminalStreamTransport?
  private var terminalView: ADESwiftTermView?

  // Loaded transcript window as raw bytes plus its host byte offsets. The
  // window is what gets re-fed into SwiftTerm on rebuilds (history prepends,
  // full-replace hydrations).
  private var transcript = Data()
  private var transcriptStartOffset: Int?
  private var transcriptEndOffset: Int?
  private var historyAtStart = false

  // True while SwiftTerm parses bytes that are history (a hydrate, a rebuild,
  // older pages). SwiftTerm acts on OSC 52 as it parses, synchronously inside
  // `feed`, so an old copy in replayed output would set the clipboard again.
  private var feedingHistory = false
  /// About 1 MiB of base64, the cap the desktop terminal uses.
  private static let maxClipboardCopyBytes = 768 * 1024

  private func feedHistory(_ view: TerminalView, _ bytes: ArraySlice<UInt8>) {
    feedingHistory = true
    defer { feedingHistory = false }
    view.feed(byteArray: bytes)
  }

  // Never feed bytes before the PTY has our real cols/rows: the hydrate
  // snapshot would wrap at the desktop width. Events queue until first layout.
  private var readyToFeed = false
  private var queuedEvents: [TerminalStreamEvent] = []

  // ~16ms input coalescing so rapid keystrokes ride a single envelope.
  private var pendingInput = ""
  private var inputFlushTask: Task<Void, Never>?

  private var lastSentSize: (cols: Int, rows: Int)?
  private var lastLayoutSize: CGSize = .zero
  private var pinchBaseFontSize: CGFloat = TerminalSessionController.defaultFontSize
  private var ctrlResetObserver: NSObjectProtocol?
  /// The owner token from the last attach. Only this token detaches the handler.
  private var streamToken: UUID?
  /// False while the connection no longer serves the session's machine (the
  /// focus moved, or the light link is down). Then the screen sends no
  /// resize, poll, resume or resubscribe.
  private var connectionServesSession = true

  // Hosts that stamp transcript offsets push live terminal_data; legacy hosts
  // (pre-offset brains) never push terminal output at all, so the screen
  // falls back to periodic tail refreshes until an offset proves otherwise.
  // nil = unknown (no snapshot seen yet).
  private var hostSupportsOffsets: Bool?
  private var legacyPollTask: Task<Void, Never>?
  private static let legacyPollIntervalNs: UInt64 = 2_000_000_000
  private static let legacyPollBudgetBytes = 192_000

  deinit {
    if let ctrlResetObserver {
      NotificationCenter.default.removeObserver(ctrlResetObserver)
    }
  }

  // MARK: - Lifecycle

  func activate(transport: TerminalStreamTransport, sessionId: String, sessionStatus: String) {
    // A second activate replaces this controller's own handler. It does not
    // stack a second entry that no deactivate removes.
    if let previousToken = streamToken, let previousTransport = self.transport {
      previousTransport.detachTerminalStream(sessionId: self.sessionId, token: previousToken)
    }
    self.transport = transport
    self.sessionId = sessionId
    let status = sessionStatus.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if status == "ended" || status == "exited" || status == "stopped" {
      hasExited = true
    }
    streamToken = transport.attachTerminalStream(sessionId: sessionId) { [weak self] event in
      self?.handleStreamEvent(event)
    }
    let resumeOffset = transcriptEndOffset
    Task { @MainActor [weak self] in
      guard let self else { return }
      await self.subscribeStream(sinceOffset: resumeOffset)
    }
  }

  func focusKeyboard() {
    guard !hasExited else { return }
    _ = terminalView?.becomeFirstResponder()
  }

  /// The host already restarted the agent. Rejoin its appended transcript
  /// without issuing another resume command.
  func reattachAfterRestart() {
    hasExited = false
    retrySubscribe()
  }

  func retrySubscribe() {
    guard connectionServesSession else { return }
    subscribeError = nil
    Task { @MainActor [weak self] in
      guard let self else { return }
      await self.subscribeStream(sinceOffset: self.transcriptEndOffset)
    }
  }

  private func subscribeStream(sinceOffset: Int?) async {
    guard let transport, !sessionId.isEmpty else { return }
    do {
      try await transport.subscribeTerminalStream(sessionId: sessionId, sinceOffset: sinceOffset)
      isSubscribed = true
      subscribeError = nil
      startLegacyPollingIfNeeded()
    } catch {
      isSubscribed = false
      subscribeError = (error as NSError).localizedDescription
    }
  }

  func deactivate() {
    inputFlushTask?.cancel()
    inputFlushTask = nil
    pendingInput = ""
    legacyPollTask?.cancel()
    legacyPollTask = nil
    guard let transport, !sessionId.isEmpty else { return }
    transport.detachTerminalStream(sessionId: sessionId, token: streamToken)
    streamToken = nil
    isSubscribed = false
    let id = sessionId
    Task { @MainActor in
      // Pop-then-repush of the same session can order the old screen's
      // disappear after the new screen's subscribe; unsubscribing then would
      // sever the new screen's live stream (and trigger the host's
      // desktop-size restore). Skip when another screen owns the handler.
      guard !transport.hasTerminalStream(sessionId: id) else { return }
      try? await transport.unsubscribeTerminal(sessionId: id)
    }
  }

  /// Relaunch an ended/orphaned session's runtime and re-attach the stream.
  func resume() {
    guard !isResuming, let transport, !sessionId.isEmpty else { return }
    guard connectionServesSession else {
      resumeError = "Not connected to this session's computer."
      return
    }
    isResuming = true
    resumeError = nil
    ADEHaptics.medium()
    let id = sessionId
    let terminal = terminalView?.getTerminal()
    let cols = terminal.map(\.cols)
    let rows = terminal.map(\.rows)
    Task { @MainActor [weak self] in
      defer { self?.isResuming = false }
      guard let self else { return }
      do {
        _ = try await transport.resumeCliSession(sessionId: id, cols: cols, rows: rows)
        guard self.sessionId == id, transport.hasTerminalStream(sessionId: id) else { return }
        self.hasExited = false
        // The relaunched PTY appends to the same transcript; resume the
        // stream exactly after what's already rendered.
        try? await transport.subscribeTerminalStream(sessionId: id, sinceOffset: self.transcriptEndOffset)
        self.isSubscribed = true
        self.startLegacyPollingIfNeeded()
      } catch {
        self.resumeError = (error as NSError).localizedDescription
      }
    }
  }

  /// Pre-offset hosts never push terminal_data (their PTY→sync bridge only
  /// existed in the Electron desktop), so without this loop the screen would
  /// freeze on its first snapshot forever. Polls a modest tail and stops the
  /// moment any snapshot/chunk proves the host stamps offsets.
  private func startLegacyPollingIfNeeded() {
    guard hostSupportsOffsets != true, legacyPollTask == nil else { return }
    legacyPollTask = Task { @MainActor [weak self] in
      defer { self?.legacyPollTask = nil }
      while let self, !Task.isCancelled {
        try? await Task.sleep(nanoseconds: Self.legacyPollIntervalNs)
        if Task.isCancelled { return }
        if self.hostSupportsOffsets == true || self.hasExited { return }
        guard let transport = self.transport, self.isSubscribed, self.readyToFeed,
              self.connectionServesSession else { continue }
        // Don't yank the viewport out from under a reader: replace-hydrates
        // re-pin to the bottom.
        guard self.isPinnedToBottom else { continue }
        try? await transport.refreshTerminalSnapshot(
          sessionId: self.sessionId,
          maxBytes: Self.legacyPollBudgetBytes,
          sinceOffset: nil
        )
      }
    }
  }

  func handleConnectionChange(isConnected: Bool) {
    connectionServesSession = isConnected
    if !isConnected { cliTurn = nil }
    if isConnected, let transport,
       transport.hasTerminalStream(sessionId: sessionId) {
      // The sync layer re-subscribes with sinceOffset on reconnect; we only
      // need to re-assert the phone's PTY size. The attached stream handler
      // persists across transport teardown, unlike the confirmed-subscription
      // set, and uniquely represents this active full-screen terminal. A
      // failed resubscribe keeps its error until a snapshot or Retry.
      isSubscribed = subscribeError == nil
      lastSentSize = nil
      if let terminal = terminalView?.getTerminal() {
        sendResizeIfNeeded(cols: terminal.cols, rows: terminal.rows)
      }
      // The reconnect may have landed on a different (possibly older) host.
      hostSupportsOffsets = nil
      startLegacyPollingIfNeeded()
    } else {
      isSubscribed = false
    }
  }

  // MARK: - Terminal view

  // Private logins never subscribe to the session transport or hydrate history.
  private var authInput: ((String) -> Void)?
  private var authResize: ((Int, Int) -> Void)?
  private var authOutput: ((String) -> Void)?

  func configureAuth(input: @escaping (String) -> Void, resize: @escaping (Int, Int) -> Void,
                     output: @escaping (String) -> Void) {
    fontSize = 11
    authInput = input
    authResize = resize
    authOutput = output
  }

  func feedAuth(_ text: String) {
    guard let authOutput else { return }
    makeTerminalView().feed(byteArray: Array(text.utf8)[...])
    authOutput(text)
  }

  func makeTerminalView() -> ADESwiftTermView {
    if let terminalView {
      return terminalView
    }
    let view = ADESwiftTermView.configured(fontSize: fontSize)
    view.terminalDelegate = self
    view.delegate = self
    view.installWheelPanGesture()
    // A hardware keyboard can focus SwiftTerm without any keyboard-show
    // notification. Read the settled responder after SwiftUI swaps inputs.
    view.onFocusChange = { [weak self] in
      Task { @MainActor [weak self] in
        guard let self else { return }
        let focused = self.terminalView?.isFirstResponder == true
        if self.hasKeyboardFocus != focused { self.hasKeyboardFocus = focused }
      }
    }
    view.onLayout = { [weak self] in
      self?.handleTerminalLayout()
    }
    view.addGestureRecognizer(UIPinchGestureRecognizer(target: self, action: #selector(handlePinch(_:))))
    // SwiftTerm auto-resets controlModifier after the next key; mirror that
    // into the latched-Ctrl chip.
    ctrlResetObserver = NotificationCenter.default.addObserver(
      forName: Notification.Name("SwiftTerm.TerminalView.controlModifierReset"),
      object: view,
      queue: .main
    ) { [weak self] _ in
      MainActor.assumeIsolated {
        self?.ctrlArmed = false
      }
    }
    terminalView = view
    return view
  }

  private func handleTerminalLayout() {
    guard let view = terminalView, view.bounds.width > 10, view.bounds.height > 10 else { return }
    let terminal = view.getTerminal()
    guard terminal.cols > 1, terminal.rows > 1 else { return }
    // Resize the PTY BEFORE the first feed so hydrated content wraps for the
    // phone's viewport, not the desktop's.
    sendResizeIfNeeded(cols: terminal.cols, rows: terminal.rows)
    beginFeeding()
    // A layout-driven resize (keyboard show/hide, key bar, rotation) must
    // never strand a pinned viewport above the live tail: SwiftTerm only
    // re-snaps when cols/rows change, and a TUI repainting in place emits no
    // scroll events afterward to self-heal. A reader who scrolled up keeps
    // their spot (and the Live pill).
    if view.bounds.size != lastLayoutSize {
      lastLayoutSize = view.bounds.size
      reassertLiveTailIfPinned()
    }
  }

  // MARK: - Stream events

  private func beginFeeding() {
    guard !readyToFeed else { return }
    readyToFeed = true
    let queued = queuedEvents
    queuedEvents = []
    queued.forEach(applyStreamEvent)
  }

  private func handleStreamEvent(_ event: TerminalStreamEvent) {
    // Record subscription state on receipt. Painting queued bytes at first
    // layout must not clear a newer subscription failure.
    switch event {
    case .hydrate(_, let replacing, _, let endOffset, _):
      markStreamLive()
      noteHostOffsetCapability(endOffset != nil)
      if !readyToFeed, replacing { queuedEvents.removeAll() }
    case .chunk(_, let endOffset):
      noteHostOffsetCapability(endOffset != nil)
    default:
      applyStreamEvent(event)
      return
    }
    if !readyToFeed {
      queuedEvents.append(event)
      if queuedEvents.count > Self.maxQueuedEvents {
        if case .hydrate(_, true, _, _, _) = queuedEvents[0] {
          queuedEvents.remove(at: 1)
        } else {
          queuedEvents.removeFirst()
        }
      }
      return
    }
    applyStreamEvent(event)
  }

  private func applyStreamEvent(_ event: TerminalStreamEvent) {
    switch event {
    case .hydrate(let text, let replacing, let startOffset, let endOffset, let paintFromScreen):
      if replacing {
        let bytes = Data(text.utf8)
        // Legacy polling refetches the same tail every cycle; rebuilding on an
        // unchanged tail would flicker the screen every poll.
        if !paintFromScreen, endOffset == nil, !bytes.isEmpty, transcript == bytes || (transcript.count > bytes.count && transcript.suffix(bytes.count) == bytes) {
          return
        }
        transcriptStartOffset = startOffset
        transcriptEndOffset = endOffset
        if paintFromScreen {
          // CSI is not a transcript window. Paging older log bytes in front of
          // it would corrupt the alt-screen paint.
          transcript = Data()
          historyAtStart = true
        } else {
          transcript = bytes
          historyAtStart = startOffset == 0
        }
        rebuildTerminal(feed: bytes)
        if !bytes.isEmpty { markPainted() }
      } else {
        appendBytes(Data(text.utf8), endOffset: endOffset, countsAsLive: false)
      }
    case .cliTurn(let turn):
      cliTurn = turn
    case .chunk(let text, let endOffset):
      appendBytes(Data(text.utf8), endOffset: endOffset, countsAsLive: true)
    case .live:
      markStreamLive()
      if hasExited { hasExited = false }
      if resumeError != nil { resumeError = nil }
    case .exit:
      cliTurn = nil
      hasExited = true
      // Drop the keyboard: input has nowhere to go and the resume bar
      // replaces the key bar.
      _ = terminalView?.resignFirstResponder()
    case .inputFailure(let message):
      inputStatusMessage = message
      blockedInputPulse += 1
    case .subscribeFailure(let message):
      isSubscribed = false
      subscribeError = message
    case .resumed:
      markStreamLive()
    }
  }

  // A `@Published` write wakes every observer even when the value is the same,
  // and the screen and its message bar re-rendered for each chunk. Write only
  // a change.
  private func markPainted() {
    if !hasPainted { hasPainted = true }
  }

  private func markStreamLive() {
    if inputStatusMessage != nil { inputStatusMessage = nil }
    if !isSubscribed { isSubscribed = true }
    if subscribeError != nil { subscribeError = nil }
  }

  private func noteHostOffsetCapability(_ supportsOffsets: Bool) {
    if supportsOffsets {
      hostSupportsOffsets = true
    } else if hostSupportsOffsets == nil {
      hostSupportsOffsets = false
    }
  }

  private func appendBytes(_ bytes: Data, endOffset: Int?, countsAsLive: Bool) {
    if let endOffset {
      transcriptEndOffset = endOffset
    }
    guard !bytes.isEmpty else { return }
    transcript.append(bytes)
    enforceTranscriptCap()
    if let view = terminalView {
      if countsAsLive {
        view.feed(byteArray: [UInt8](bytes)[...])
      } else {
        feedHistory(view, [UInt8](bytes)[...])
      }
    }
    markPainted()
    if countsAsLive, !isPinnedToBottom {
      liveChunksWhileScrolledUp += 1
    }
  }

  private func enforceTranscriptCap() {
    guard transcript.count > Self.transcriptByteCap else { return }
    // Drop well below the cap so steady output doesn't re-trim every chunk.
    let target = Self.transcriptByteCap - 512 * 1024
    let dropCount = transcript.count - target
    transcript.removeFirst(dropCount)
    if let start = transcriptStartOffset {
      transcriptStartOffset = start + dropCount
    }
    historyAtStart = false
  }

  private func rebuildTerminal(feed bytes: Data? = nil) {
    guard let view = terminalView else { return }
    view.holdScrollOnOutput = false
    view.getTerminal().resetToInitialState()
    let payload = bytes ?? transcript
    if !payload.isEmpty {
      feedHistory(view, [UInt8](payload)[...])
    }
    isPinnedToBottom = true
    liveChunksWhileScrolledUp = 0
    view.resumeAutoScroll()
  }

  // MARK: - History paging

  func loadOlderHistoryIfNeeded() {
    guard !isLoadingHistory, !historyAtStart else { return }
    guard let transport else { return }
    guard let startOffset = transcriptStartOffset, startOffset > 0 else { return }
    guard transcript.count < Self.transcriptByteCap else { return }
    isLoadingHistory = true
    let id = sessionId
    Task { @MainActor [weak self] in
      defer { self?.isLoadingHistory = false }
      guard let self else { return }
      do {
        let slice = try await transport.fetchTerminalHistory(
          sessionId: id,
          beforeOffset: startOffset,
          maxBytes: syncTerminalHistoryMaxBytes
        )
        // A replace-hydration may have landed while the fetch was in flight;
        // prepending stale bytes would corrupt the window.
        guard self.transcriptStartOffset == startOffset, slice.endOffset == startOffset else { return }
        if !slice.data.isEmpty {
          self.transcript = Data(slice.data.utf8) + self.transcript
          self.transcriptStartOffset = slice.startOffset
          self.rebuildPreservingViewport()
        }
        self.historyAtStart = slice.atStart
      } catch {
        // Older host (no terminal_history) or transient failure: stop paging
        // for this screen session instead of hammering the socket.
        self.historyAtStart = true
      }
    }
  }

  /// SwiftTerm has no prepend; after splicing older bytes in front we reset
  /// and re-feed the whole window (it parses MBs in milliseconds), then shift
  /// the content offset by the growth so the previously-topmost content stays
  /// visible.
  private func rebuildPreservingViewport() {
    guard let view = terminalView else { return }
    let oldHeight = view.contentSize.height
    let oldOffsetY = view.contentOffset.y
    view.holdScrollOnOutput = false
    view.getTerminal().resetToInitialState()
    if !transcript.isEmpty {
      feedHistory(view, [UInt8](transcript)[...])
    }
    DispatchQueue.main.async { [weak self] in
      guard let self, let view = self.terminalView else { return }
      let grown = max(0, view.contentSize.height - oldHeight)
      view.holdScrollOnOutput = true
      self.isPinnedToBottom = false
      view.contentOffset = CGPoint(x: 0, y: max(0, oldOffsetY + grown))
    }
  }

  // MARK: - Input

  var canSendInput: Bool {
    guard let transport else { return false }
    return transport.canAcceptTerminalInput(sessionId: sessionId) && !hasExited
  }

  func enqueueInput(_ text: String) {
    if let authInput { authInput(text); return }
    guard !text.isEmpty else { return }
    guard canSendInput else {
      if !hasExited {
        blockedInputPulse += 1
      }
      return
    }
    pendingInput += text
    scheduleInputFlush()
    if !isPinnedToBottom {
      scrollToLive()
    }
  }

  func sendKeySequence(_ data: String) {
    ADEHaptics.light()
    enqueueInput(data)
  }

  func dismissKeyboard() {
    ADEHaptics.light()
    _ = terminalView?.resignFirstResponder()
  }

  func toggleCtrl() {
    guard let view = terminalView else { return }
    view.controlModifier.toggle()
    ctrlArmed = view.controlModifier
    ADEHaptics.medium()
    if ctrlArmed {
      _ = view.becomeFirstResponder()
    }
  }

  var pasteboardHasStrings: Bool {
    UIPasteboard.general.hasStrings
  }

  func pasteFromClipboard() {
    guard authInput != nil || canSendInput else {
      blockedInputPulse += 1
      return
    }
    ADEHaptics.light()
    // Routes through SwiftTerm, which wraps in ESC[200~ … ESC[201~ whenever
    // the host application enabled bracketed paste.
    terminalView?.paste(nil)
  }

  /// Leading + trailing flush: the first keystroke of a burst goes out
  /// immediately (single taps shouldn't pay the batch window), follow-ups
  /// within 16ms coalesce into one trailing envelope.
  private func scheduleInputFlush() {
    guard inputFlushTask == nil else { return }
    flushPendingInputNow()
    inputFlushTask = Task { @MainActor [weak self] in
      try? await Task.sleep(nanoseconds: 16_000_000)
      guard let self, !Task.isCancelled else { return }
      self.inputFlushTask = nil
      self.flushPendingInputNow()
    }
  }

  private func flushPendingInputNow() {
    let buffered = pendingInput
    pendingInput = ""
    guard !buffered.isEmpty else { return }
    guard let submission = transport?.sendTerminalInput(
      sessionId: sessionId,
      data: buffered
    ) else { return }
    applyInputSubmission(submission)
  }

  private func applyInputSubmission(_ submission: SyncTerminalInputSubmission) {
    switch submission {
    case .rejected(let message):
      inputStatusMessage = message
      blockedInputPulse += 1
    case .awaitingAcknowledgement, .queuedUntilReady, .sentToLegacyHost:
      // A prior timeout/rejection should not label a later, unrelated blocked
      // keystroke after the stream has recovered.
      inputStatusMessage = nil
    }
  }

  #if DEBUG
  var previewGrid: String {
    guard let grid = terminalView?.getTerminal() else { return "Sizing…" }
    return "\(grid.cols) × \(grid.rows), \(terminalView?.isFirstResponder == true ? "focused" : "unfocused")"
  }
  func showPreview(_ text: String) {
    handleStreamEvent(.hydrate(
      text: text, replacing: true, startOffset: 0, endOffset: text.utf8.count, paintFromScreen: false
    ))
  }

  func handleStreamEventForTesting(_ event: TerminalStreamEvent) {
    handleStreamEvent(event)
  }

  func finishFirstLayoutForTesting() {
    beginFeeding()
  }

  func handleInputSubmissionForTesting(_ submission: SyncTerminalInputSubmission) {
    applyInputSubmission(submission)
  }
  #endif

  private func sendResizeIfNeeded(cols: Int, rows: Int) {
    if let authResize { authResize(cols, rows); return }
    guard cols > 1, rows > 1, connectionServesSession else { return }
    if let lastSentSize, lastSentSize.cols == cols, lastSentSize.rows == rows {
      return
    }
    lastSentSize = (cols, rows)
    transport?.sendTerminalResize(sessionId: sessionId, cols: cols, rows: rows)
  }

  // MARK: - Scroll pinning

  func scrollToLive() {
    liveChunksWhileScrolledUp = 0
    isPinnedToBottom = true
    terminalView?.resumeAutoScroll()
  }

  /// Keep a bottom-pinned viewport glued to the live tail across geometry
  /// changes the user didn't scroll (keyboard resize, pinch-zoom font
  /// change). Deferred one runloop so it lands after SwiftTerm's own
  /// (also deferred) scroller sync for the same change. Never fires while the
  /// user is actively dragging or decelerating into scrollback.
  private func reassertLiveTailIfPinned() {
    guard isPinnedToBottom, let view = terminalView, !view.isDragging, !view.isDecelerating else { return }
    DispatchQueue.main.async { [weak self] in
      guard let self,
            self.isPinnedToBottom,
            let view = self.terminalView,
            !view.isDragging,
            !view.isDecelerating else { return }
      view.resumeAutoScroll()
    }
  }

  /// How close (in points) the viewport bottom must be to the content bottom
  /// to still count as resting at the live tail — roughly two cell rows.
  nonisolated private static let liveTailSlack: CGFloat = 32

  /// Pure pin predicate for `updatePinState`. A keyboard-driven shrink lowers
  /// `viewportHeight` and can flip this to false with an unchanged offset —
  /// which is exactly why only user-driven scroll callbacks may consult it,
  /// and layout events re-assert the tail instead.
  nonisolated static func isAtLiveTail(offsetY: CGFloat, viewportHeight: CGFloat, contentHeight: CGFloat) -> Bool {
    offsetY + viewportHeight >= contentHeight - liveTailSlack
  }

  private func updatePinState() {
    guard let view = terminalView else { return }
    let nearBottom = Self.isAtLiveTail(
      offsetY: view.contentOffset.y,
      viewportHeight: view.bounds.height,
      contentHeight: view.contentSize.height
    )
    if nearBottom {
      if !isPinnedToBottom {
        isPinnedToBottom = true
        liveChunksWhileScrolledUp = 0
      }
      view.holdScrollOnOutput = false
    } else {
      if isPinnedToBottom {
        isPinnedToBottom = false
      }
      view.holdScrollOnOutput = true
    }
  }

  private func settleScroll() {
    updatePinState()
    if isPinnedToBottom {
      terminalView?.resumeAutoScroll()
    }
  }

  // MARK: - Pinch zoom

  @objc private func handlePinch(_ gesture: UIPinchGestureRecognizer) {
    switch gesture.state {
    case .began:
      pinchBaseFontSize = fontSize
    case .changed:
      let next = min(max(pinchBaseFontSize * gesture.scale, authInput == nil ? Self.minFontSize : 9), authInput == nil ? Self.maxFontSize : 16)
      if abs(next - fontSize) >= 0.5 {
        fontSize = next
        // Font change recomputes cell metrics + cols/rows inside SwiftTerm,
        // which fires sizeChanged → sendTerminalResize.
        terminalView?.font = UIFont.monospacedSystemFont(ofSize: next, weight: .regular)
        // New cell metrics change content height without a bounds change;
        // SwiftTerm only re-snaps if rows/cols moved, so hold the tail here.
        reassertLiveTailIfPinned()
      }
    default:
      break
    }
  }

  fileprivate func handleBell() {
    UIImpactFeedbackGenerator(style: .rigid).impactOccurred()
    bellPulse += 1
  }
}

// MARK: - TerminalViewDelegate

extension TerminalSessionController: TerminalViewDelegate {
  nonisolated func send(source: TerminalView, data: ArraySlice<UInt8>) {
    let text = String(bytes: data, encoding: .utf8) ?? String(decoding: data, as: UTF8.self)
    MainActor.assumeIsolated {
      enqueueInput(text)
    }
  }

  nonisolated func sizeChanged(source: TerminalView, newCols: Int, newRows: Int) {
    MainActor.assumeIsolated {
      sendResizeIfNeeded(cols: newCols, rows: newRows)
    }
  }

  nonisolated func requestOpenLink(source: TerminalView, link: String, params: [String: String]) {
    guard let url = URL(string: link), url.scheme?.lowercased().hasPrefix("http") == true else { return }
    MainActor.assumeIsolated {
      workOpenWebLink(url)
    }
  }

  nonisolated func bell(source: TerminalView) {
    MainActor.assumeIsolated {
      handleBell()
    }
  }

  nonisolated func clipboardCopy(source: TerminalView, content: Data) {
    let text = String(bytes: content, encoding: .utf8) ?? String(decoding: content, as: UTF8.self)
    MainActor.assumeIsolated {
      // Replayed history never copies again, and an oversized copy is dropped.
      guard authInput == nil, !feedingHistory, !content.isEmpty, content.count <= Self.maxClipboardCopyBytes else { return }
      UIPasteboard.general.string = text
    }
  }

  nonisolated func setTerminalTitle(source: TerminalView, title: String) {}
  nonisolated func hostCurrentDirectoryUpdate(source: TerminalView, directory: String?) {}
  nonisolated func scrolled(source: TerminalView, position: Double) {}
  nonisolated func iTermContent(source: TerminalView, content: ArraySlice<UInt8>) {}
  nonisolated func rangeChanged(source: TerminalView, startY: Int, endY: Int) {}
}

// MARK: - UIScrollViewDelegate (TerminalView is a UIScrollView)

extension TerminalSessionController: UIScrollViewDelegate {
  func scrollViewDidScroll(_ scrollView: UIScrollView) {
    guard scrollView === terminalView else { return }
    // Ignore programmatic offset changes (SwiftTerm's own bottom snaps).
    // isDragging, not isTracking: a stationary tap-to-focus also tracks, and
    // a programmatic snap landing during that tap must not be misread as a
    // user scroll while keyboard layout is in flight.
    guard scrollView.isDragging || scrollView.isDecelerating else { return }
    updatePinState()
    if scrollView.contentOffset.y < 160 {
      loadOlderHistoryIfNeeded()
    }
  }

  func scrollViewDidEndDragging(_ scrollView: UIScrollView, willDecelerate decelerate: Bool) {
    guard scrollView === terminalView, !decelerate else { return }
    settleScroll()
  }

  func scrollViewDidEndDecelerating(_ scrollView: UIScrollView) {
    guard scrollView === terminalView else { return }
    settleScroll()
  }
}

// MARK: - SwiftUI wrapper

struct SwiftTermSessionView: UIViewRepresentable {
  @ObservedObject var controller: TerminalSessionController

  func makeUIView(context: Context) -> ADESwiftTermView {
    controller.makeTerminalView()
  }

  func updateUIView(_ uiView: ADESwiftTermView, context: Context) {}
}
