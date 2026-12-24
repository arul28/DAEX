import Combine
import SwiftUI
import UIKit

/// Use the final keyboard frame. The keyboard layout guide can keep the
/// laptop's taller reserved area after unfolding, even after re-opening it.
@MainActor
private func desktopKeyboardFrame(_ notification: Notification) -> CGRect {
  guard let end = notification.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect,
        let scene = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene })
          .first(where: { $0.activationState == .foregroundActive }),
        let window = scene.keyWindow else { return .zero }
  let visible = window.convert(end, from: scene.screen.coordinateSpace).intersection(window.bounds)
  guard !visible.isNull, visible.maxY >= window.bounds.maxY - 2 else { return .zero }
  return visible.integral
}

// The lane screen's takeover surface on the phone: the picture, zoomable in
// every mode, and below it (or beside it, or across the Duo's fold) the deck:
// a precision trackpad with its two buttons, keys, modifiers, shortcuts and
// the phone's keyboard. The rules are `MacDesktopInput.swift`.

// MARK: - The stage

/// The picture and, while this phone holds the screen, the deck.
///
/// Watching, the picture zooms (pinch, pan, double-tap) and a tap opens the
/// menu, as before. Taking over keeps the zoom: two fingers on the picture
/// still pinch and pan, and every touch maps through the zoom to the point
/// the person sees. In Trackpad mode one finger on the picture pans it and a
/// tap puts the pointer there; in Touch mode the finger is the pointer, a
/// hold right-clicks. The pointer's mark follows the trackpad, and a zoomed
/// picture pans to keep it in view.
///
/// A lost lease (renew refused, input refused, Return to agent, the app
/// leaving the foreground, the connection dropping) takes the deck away and
/// drops whatever was queued.
struct MacDesktopTakeoverStage<ControlHalfHeader: View, WatchingControlHalf: View>: View {
  let laneId: String
  let display: WorkToolsMacDesktopDisplay
  @ObservedObject var session: MacDesktopLiveSession
  @ObservedObject var lease: MacDesktopControlHolder
  let family: MacDesktopHostFamily
  @Binding var inputMode: MacDesktopInputMode
  var cornerRadius: CGFloat
  /// What the deck keeps clear of (notch, home indicator, the pane's system
  /// edge), in the window's orientation. The stage above ignores the safe
  /// area, so the viewer passes it; nil reads this view's own.
  var insets: EdgeInsets?
  /// Trailing safe-area clearance (only when no outer vertical rail owns it).
  var trailingDeckSafeInset: CGFloat = 0
  var externalKeyboardOn: Binding<Bool>? = nil
  var externalShortcutsOpen: Binding<Bool>? = nil
  /// Binding for Duo laptop combined (pad + shortcut buttons) vs full-lower trackpad.
  var externalLaptopCombinedPad: Binding<Bool>? = nil
  /// True when `controlHalfHeader` already embeds `MacDesktopLaptopModePicker`.
  var laptopHeaderHandlesModes: Bool = false
  var showsControlHalfWhenWatching: Bool = false
  var onTap: () -> Void
  @ViewBuilder var controlHalfHeader: () -> ControlHalfHeader
  @ViewBuilder var watchingControlHalf: () -> WatchingControlHalf
  #if DEBUG
  var previewControlling: Bool?
  var previewHeading: String = "Lane screen"

  init(
    laneId: String,
    display: WorkToolsMacDesktopDisplay,
    session: MacDesktopLiveSession,
    lease: MacDesktopControlHolder,
    family: MacDesktopHostFamily,
    inputMode: Binding<MacDesktopInputMode>,
    cornerRadius: CGFloat,
    insets: EdgeInsets? = nil,
    trailingDeckSafeInset: CGFloat = 0,
    externalKeyboardOn: Binding<Bool>? = nil,
    externalShortcutsOpen: Binding<Bool>? = nil,
    externalLaptopCombinedPad: Binding<Bool>? = nil,
    laptopHeaderHandlesModes: Bool = false,
    showsControlHalfWhenWatching: Bool = false,
    onTap: @escaping () -> Void,
    previewControlling: Bool? = nil,
    previewHeading: String = "Lane screen",
    @ViewBuilder controlHalfHeader: @escaping () -> ControlHalfHeader,
    @ViewBuilder watchingControlHalf: @escaping () -> WatchingControlHalf
  ) {
    self.laneId = laneId
    self.display = display
    self._session = ObservedObject(wrappedValue: session)
    self._lease = ObservedObject(wrappedValue: lease)
    self.family = family
    self._inputMode = inputMode
    self.cornerRadius = cornerRadius
    self.insets = insets
    self.trailingDeckSafeInset = trailingDeckSafeInset
    self.externalKeyboardOn = externalKeyboardOn
    self.externalShortcutsOpen = externalShortcutsOpen
    self.externalLaptopCombinedPad = externalLaptopCombinedPad
    self.laptopHeaderHandlesModes = laptopHeaderHandlesModes
    self.showsControlHalfWhenWatching = showsControlHalfWhenWatching
    self.onTap = onTap
    self.previewControlling = previewControlling
    self.previewHeading = previewHeading
    self.controlHalfHeader = controlHalfHeader
    self.watchingControlHalf = watchingControlHalf
  }
  #else
  init(
    laneId: String,
    display: WorkToolsMacDesktopDisplay,
    session: MacDesktopLiveSession,
    lease: MacDesktopControlHolder,
    family: MacDesktopHostFamily,
    inputMode: Binding<MacDesktopInputMode>,
    cornerRadius: CGFloat,
    insets: EdgeInsets? = nil,
    trailingDeckSafeInset: CGFloat = 0,
    externalKeyboardOn: Binding<Bool>? = nil,
    externalShortcutsOpen: Binding<Bool>? = nil,
    externalLaptopCombinedPad: Binding<Bool>? = nil,
    laptopHeaderHandlesModes: Bool = false,
    showsControlHalfWhenWatching: Bool = false,
    onTap: @escaping () -> Void,
    @ViewBuilder controlHalfHeader: @escaping () -> ControlHalfHeader,
    @ViewBuilder watchingControlHalf: @escaping () -> WatchingControlHalf
  ) {
    self.laneId = laneId
    self.display = display
    self._session = ObservedObject(wrappedValue: session)
    self._lease = ObservedObject(wrappedValue: lease)
    self.family = family
    self._inputMode = inputMode
    self.cornerRadius = cornerRadius
    self.insets = insets
    self.trailingDeckSafeInset = trailingDeckSafeInset
    self.externalKeyboardOn = externalKeyboardOn
    self.externalShortcutsOpen = externalShortcutsOpen
    self.externalLaptopCombinedPad = externalLaptopCombinedPad
    self.laptopHeaderHandlesModes = laptopHeaderHandlesModes
    self.showsControlHalfWhenWatching = showsControlHalfWhenWatching
    self.onTap = onTap
    self.controlHalfHeader = controlHalfHeader
    self.watchingControlHalf = watchingControlHalf
  }
  #endif

  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }
  @Environment(\.scenePhase) private var scenePhase
  @Environment(\.duoLayout) private var duo
  @Environment(\.liveStagePictureTurned) private var turned
  @SavedSetting(MacDesktopPointerSpeed.storageKey) private var speedRaw = MacDesktopPointerSpeed.normal.rawValue

  @StateObject private var input = MacDesktopTakeoverInput()
  @State private var keyboardFrame: CGRect = .zero
  @State private var zoom = MacDesktopZoom.identity
  @State private var box: CGSize = .zero
  @State private var region: CGSize = .zero
  @State private var keyboardOn = false
  @State private var shortcutsOpen = false
  @State private var laptopCombinedPad = false
  @State private var composingText = false
  @State private var controlEntryFlash = false
  @State private var flashTask: Task<Void, Never>?
  @State private var pictureTouch = MacDesktopPictureTouchState()
  @FocusState private var hardwareFocus: Bool

  private var keyboardBinding: Binding<Bool> { externalKeyboardOn ?? $keyboardOn }
  private var shortcutsBinding: Binding<Bool> { externalShortcutsOpen ?? $shortcutsOpen }
  private var laptopCombinedPadBinding: Binding<Bool> { externalLaptopCombinedPad ?? $laptopCombinedPad }
  private var isKeyboardOn: Bool { keyboardBinding.wrappedValue }

  private var activeLaptopMode: MacDesktopLaptopMode {
    MacDesktopLaptopModeLogic.activeMode(
      keyboardOn: isKeyboardOn,
      inputMode: inputMode,
      combinedPad: laptopCombinedPadBinding.wrappedValue
    )
  }

  private func selectLaptopMode(_ mode: MacDesktopLaptopMode) {
    MacDesktopLaptopModeLogic.apply(
      mode,
      inputMode: $inputMode,
      keyboardOn: keyboardBinding,
      combinedPad: laptopCombinedPadBinding
    )
  }

  private var controlling: Bool {
    #if DEBUG
    if let previewControlling { return previewControlling }
    #endif
    return lease.controlling && (lease.machineDesktop == nil || session.phase == .live)
  }

  /// A keyboard's keys go to the computer, but not while the phone's own
  /// keyboard or the Send text field takes them.
  private var takesHardwareKeys: Bool { controlling && !isKeyboardOn && !composingText }

  private var isPreview: Bool {
    #if DEBUG
    previewControlling != nil
    #else
    false
    #endif
  }

  /// The insets in the stage's own frame. A picture turned a quarter
  /// (clockwise) has its top along the window's trailing edge.
  private func stageInsets(_ proxy: GeometryProxy) -> EdgeInsets {
    var window = insets ?? proxy.safeAreaInsets
    if isKeyboardOn { window.bottom = 0 }
    guard turned else { return window }
    return EdgeInsets(top: window.trailing, leading: window.top, bottom: window.leading, trailing: window.bottom)
  }
  private var speed: MacDesktopPointerSpeed { MacDesktopPointerSpeed(rawValue: speedRaw) ?? .normal }
  private var geometry: MacDesktopDisplayGeometry? { macDesktopDisplayGeometry(display) }
  private var mapping: MacDesktopZoomMapping { MacDesktopZoomMapping(region: region, box: box, zoom: zoom) }
  private static var settle: Animation { .spring(response: 0.30, dampingFraction: 0.88) }

  var body: some View {
    GeometryReader { proxy in
      let insets = stageInsets(proxy)
      let stageFrame = proxy.frame(in: .global)
      let measuredOverlap = isKeyboardOn ? stageFrame.intersection(keyboardFrame).height : 0
      let directFold = turned ? .none : DuoFoldReading.fold(in: proxy)
      let hasFold = !turned && (directFold.frame != nil || duo.fold.frame != nil)
      let keepsFoldHalf = showsControlHalfWhenWatching && hasFold
      let showsDeckRegion = controlling || keepsFoldHalf
      let usesSafeBounds = showsDeckRegion
      let safe = CGSize(
        width: max(0, proxy.size.width - (usesSafeBounds ? insets.leading + insets.trailing : 0)),
        height: max(0, proxy.size.height - (usesSafeBounds ? insets.top + insets.bottom : 0))
      )
      let rawContainer = usesSafeBounds ? safe : proxy.size
      let unobscuredHeight = max(
        rawContainer.height,
        proxy.sizeWithSafeAreas.height - (usesSafeBounds ? insets.top : 0)
      )
      let foldRect = localFold(proxy, direct: directFold, insets: usesSafeBounds ? insets : EdgeInsets())
      // Decide where the trackpad goes independently of the incoming video.
      // Otherwise resizing the Mac can change the layout and resize it again.
      let fitsDisplay = session.machineDesktop != nil && session.wantsVirtualDisplay && session.displayMode != nil
      let fitLayout = MacDesktopDeckLayout.make(
        container: rawContainer,
        aspect: rawContainer.width / max(1, rawContainer.height),
        showsDeck: showsDeckRegion,
        wantsTrackpad: inputMode == .trackpad,
        keyboardUp: false,
        fold: foldRect,
        trailingInset: trailingDeckSafeInset,
        unobscuredHeight: unobscuredHeight,
        fitsVirtualDisplay: fitsDisplay
      )
      let initialLayout = fitsDisplay && !isKeyboardOn ? fitLayout : MacDesktopDeckLayout.make(
        container: rawContainer,
        aspect: session.aspectRatio,
        showsDeck: showsDeckRegion,
        wantsTrackpad: inputMode == .trackpad,
        keyboardUp: isKeyboardOn,
        fold: foldRect,
        trailingInset: trailingDeckSafeInset,
        unobscuredHeight: unobscuredHeight
      )
      // Outside laptop posture, lift the deck cleanly above a docked keyboard
      // when an embedded pane did not shrink its own bounds for the keyboard.
      let layout: MacDesktopDeckLayout = (!initialLayout.isLaptopFold && measuredOverlap > 0)
        ? MacDesktopDeckLayout.make(
          container: CGSize(width: rawContainer.width, height: max(0, rawContainer.height - measuredOverlap)),
          aspect: session.aspectRatio,
          showsDeck: showsDeckRegion,
          wantsTrackpad: inputMode == .trackpad,
          keyboardUp: isKeyboardOn,
          fold: foldRect,
          trailingInset: trailingDeckSafeInset,
          unobscuredHeight: unobscuredHeight
        )
        : initialLayout
      let origin = usesSafeBounds ? CGPoint(x: insets.leading, y: insets.top) : .zero
      let pictureTrailingInset: CGFloat = (layout.placement != .trailing && !layout.isLaptopFold) ? trailingDeckSafeInset : 0
      let pictureSize = CGSize(
        width: max(0, layout.picture.width - pictureTrailingInset),
        height: layout.picture.height
      )
      // A capture restart can briefly hide the trackpad while we still
      // hold control. That temporary full-width area isn't a new target.
      let waitingForPicture = lease.controlling && !controlling
      let stableViewport = !waitingForPicture && (layout.isLaptopFold || !isKeyboardOn)
      let viewport = stableViewport ? (layout.isLaptopFold ? fitLayout.picture.size : pictureSize) : nil
      ZStack(alignment: .topLeading) {
        pictureRegion(size: pictureSize)
          .allowsHitTesting(!session.remappingInput)
          // Report the whole panel before aspect fitting, including while
          // watching. The laptop keyboard occupies only the lower half.
          .onChange(of: viewport, initial: true) { _, size in
            guard session.machineDesktop != nil, let size, size.width > 0, size.height > 0,
                  session.displayViewport != size else { return }
            session.displayViewport = size
          }
          .offset(x: origin.x + layout.picture.minX, y: origin.y + layout.picture.minY)
        if layout.placement != .none {
          if layout.isLaptopFold {
            let laptopKeyboardInset = min(layout.deck.height, max(0, measuredOverlap))
            // Prioritize the laptop chrome & one-tap mode strip above all lower
            // content even when only ~80 pt (or an over-reported keyboard inset)
            // sits between the fold midpoint and the visible keys.
            let stripClearance = min(layout.foldTopClearance, max(0, layout.deck.height - 44))
            let minStripBand = min(layout.deck.height, stripClearance + 44)
            let laptopVisibleHeight = max(minStripBand, layout.deck.height - laptopKeyboardInset)
            VStack(spacing: 0) {
              if stripClearance > 0 {
                Color.clear
                  .frame(height: stripClearance)
              }
              controlHalfHeader()
                .fixedSize(horizontal: false, vertical: true)
                .layoutPriority(2)
              if controlling {
                MacDesktopInputDeck(
                  input: input,
                  family: family,
                  speed: Binding(get: { speed }, set: { speedRaw = $0.rawValue }),
                  keyboardOn: keyboardBinding,
                  compact: layout.compact,
                  trailing: false,
                  laptopSplit: true,
                  trailingContentInset: 0,
                  laptopMode: activeLaptopMode,
                  laptopHeaderHandlesModes: laptopHeaderHandlesModes,
                  onSelectLaptopMode: { selectLaptopMode($0) },
                  onOpenShortcuts: { shortcutsBinding.wrappedValue = true },
                  onSendText: { keyboardBinding.wrappedValue = false; composingText = true }
                )
                .allowsHitTesting(!session.remappingInput)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
              } else {
                watchingControlHalf()
                  .frame(maxWidth: .infinity, maxHeight: .infinity)
              }
            }
            .frame(width: layout.deck.width, height: laptopVisibleHeight, alignment: .top)
            .clipped()
            .frame(width: layout.deck.width, height: layout.deck.height, alignment: .top)
            .background(MacDesktopDeckStyle.panel)
            .overlay(alignment: .top) {
              Rectangle()
                .fill(Color.white.opacity(0.08))
                .frame(height: 0.5)
            }
            .clipped()
            .offset(x: origin.x + layout.deck.minX, y: origin.y + layout.deck.minY)
          } else {
            VStack(spacing: 0) {
              if layout.isFoldSplit || (showsControlHalfWhenWatching && hasFold) {
                controlHalfHeader()
              }
              if controlling {
                MacDesktopInputDeck(
                  input: input,
                  family: family,
                  speed: Binding(get: { speed }, set: { speedRaw = $0.rawValue }),
                  keyboardOn: keyboardBinding,
                  compact: layout.compact,
                  trailing: layout.placement == .trailing,
                  laptopSplit: false,
                  trailingContentInset: layout.placement == .trailing ? trailingDeckSafeInset : 0,
                  onOpenShortcuts: { shortcutsBinding.wrappedValue = true },
                  onSendText: { keyboardBinding.wrappedValue = false; composingText = true }
                )
                .allowsHitTesting(!session.remappingInput)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
              } else {
                watchingControlHalf()
                  .frame(maxWidth: .infinity, maxHeight: .infinity)
              }
            }
            .frame(width: layout.deck.width, height: layout.deck.height, alignment: .top)
            .clipped()
            .offset(x: origin.x + layout.deck.minX, y: origin.y + layout.deck.minY)
          }
        }
      }
      .frame(width: proxy.size.width, height: proxy.size.height, alignment: .topLeading)
      .onChange(of: proxy.size.width > proxy.size.height) { _, _ in resetSurfaceInput() }
    }
    .sheet(isPresented: $composingText) {
      DesktopTextSheet { text in
        guard controlling else { return }
        input.latched = []
        input.send(.type(text))
      }
      .presentationDetents([.medium, .large])
    }
    .sheet(isPresented: shortcutsBinding) {
      MacDesktopShortcutsSheet(
        family: family,
        latched: input.latched,
        onToggleModifier: { input.toggle($0) },
        onKey: { input.key($0) },
        onRepeatKey: { input.repeatKey($0) },
        onShortcut: { shortcut in
          input.shortcut(shortcut)
          shortcutsBinding.wrappedValue = false
        },
        onSendText: {
          shortcutsBinding.wrappedValue = false
          keyboardBinding.wrappedValue = false
          composingText = true
        }
      )
      .disabled(!controlling)
      .presentationDetents([.medium, .large])
    }
    .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillChangeFrameNotification)
      .merge(with: NotificationCenter.default.publisher(for: UIResponder.keyboardDidChangeFrameNotification))) {
      keyboardFrame = desktopKeyboardFrame($0)
    }
    .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillHideNotification)) { _ in
      keyboardFrame = .zero
    }
    .background {
      MacDesktopKeyCapture(
        wantsKeyboard: controlling && isKeyboardOn,
        onText: { input.type($0) },
        onKey: { name, modifiers in input.key(name, extra: modifiers) },
        onEscape: { returnNow() },
        onFocusChange: { focused in
          // A paused picture deliberately resigns first responder. Keep the
          // selected keyboard mode until the picture returns or control ends.
          if !focused, controlling, isKeyboardOn { keyboardBinding.wrappedValue = false }
        }
      )
      .frame(width: 1, height: 1)
      .opacity(0.01)
      .accessibilityHidden(true)
    }
    .focusable(takesHardwareKeys)
    .focusEffectDisabled()
    .focused($hardwareFocus)
    .onKeyPress(phases: [.down, .repeat]) { press in hardwareKey(press) }
    .onAppear { configure() }
    .onChange(of: session.liveDrag) { _, supported in input.liveDrag = supported }
    .onChange(of: session.orderedInput) { _, supported in input.orderedClicks = supported }
    .onChange(of: display) { _, _ in
      input.display = geometry
      if lease.physicalShare {
        zoom = .identity
      }
    }
    .onChange(of: session.remappingInput) { _, remapping in
      if remapping {
        pictureTouch.resetGesture()
        input.suspendInput()
      } else if controlling {
        input.display = geometry
        input.begin()
      }
    }
    .onChange(of: speedRaw) { _, _ in input.speedMultiplier = speed.multiplier }
    .onChange(of: zoom.scale) { _, scale in input.zoomScale = scale }
    .onChange(of: duo.fold.isStacked) { _, _ in resetSurfaceInput() }
    .onChange(of: lease.controlling) { _, held in
      // The lease can end while the picture is already paused.
      if !held, !isPreview { keyboardBinding.wrappedValue = false }
    }
    .onChange(of: takesHardwareKeys) { _, takes in hardwareFocus = takes }
    .onChange(of: controlling) { _, next in controlChanged(next) }
    .task(id: controlling ? session.cursorSubscription : nil) {
      guard !isPreview, controlling, let id = session.cursorSubscription, let target = lease.machineDesktop,
            !Task.isCancelled else { return }
      _ = try? await target.call("streamSubscribe", [
        "subscriptionId": id, "controllerId": lease.token, "localCursor": true
      ], using: syncService)
    }
    .onChange(of: inputMode) { _, _ in resetSurfaceInput() }
    .onChange(of: turned) { _, _ in resetSurfaceInput() }
    .task(id: lease.holderId) {
      guard !isPreview else { return }
      await lease.heartbeat(laneId: laneId, using: syncService)
    }
    .onDisappear {
      flashTask?.cancel()
      flashTask = nil
      input.onPointerMoved = nil
      pictureTouch.resetGesture()
      releaseNow()
    }
    .onChange(of: scenePhase) { _, phase in
      switch phase {
      case .background:
        releaseNow()
      case .inactive:
        // Keep the control lease alive across brief `.inactive` transitions
        // (Duo fold/unfold, Control Center, system sheets), but immediately
        // cancel gestures and lift any held mouse button so nothing sticks.
        pictureTouch.resetGesture()
        input.cancelActiveInput()
      case .active:
        break
      @unknown default:
        pictureTouch.resetGesture()
        input.cancelActiveInput()
      }
    }
    .onChange(of: syncService.isLaneMachineConnected(laneId: laneId)) { _, connected in
      guard !isPreview, lease.machineDesktop == nil else { return }
      if !connected { releaseNow() }
    }
  }

  // MARK: Picture

  private func pictureRegion(size: CGSize) -> some View {
    ZStack {
      picture
      .background(
        GeometryReader { proxy in
          Color.clear
            .onAppear { if box != proxy.size { box = proxy.size } }
            .onChange(of: proxy.size) { _, next in if box != next { box = next } }
        }
      )
      .livePictureZoom(enabled: !controlling, zoom: $zoom, resetsWhenDisabled: false, onTap: onTap)
    }
    .frame(width: size.width, height: size.height)
    .environment(\.livePictureViewport, size)
    .clipped()
    .overlay {
      if controlling {
        MacDesktopTouchSurface(
          onBegan: { pictureBegan($0, at: $1) },
          onMoved: { pictureMoved($0, at: $1) },
          onEnded: { pictureEnded($0, at: $1) },
          onCancelled: { pictureCancelled() },
          onModifiers: { input.hardwareModifiers = macDesktopWireModifiers($0) }
        )
        .accessibilityLabel(inputMode == .touch
          ? "This lane's screen. Your finger is the pointer."
          : "This lane's screen. Pinch to zoom, tap to put the pointer there.")
      }
    }
    .overlay {
      if controlling, inputMode == .trackpad || session.cursorSubscription != nil, let geometry {
        MacDesktopPointerMarkView(mark: input.mark, mapping: mapping, display: geometry, dragging: input.dragging)
          .allowsHitTesting(false)
      }
    }
    .overlay {
      if controlEntryFlash {
        RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
          .strokeBorder(ADEColor.accent.opacity(0.45), lineWidth: 2)
          .allowsHitTesting(false)
          .transition(.opacity)
      }
    }
    .onAppear { if region != size { region = size } }
    .onChange(of: size) { _, next in if region != next { region = next } }
  }

  @ViewBuilder
  private var picture: some View {
    #if DEBUG
    if isPreview {
      MacDesktopPreviewPicture(heading: previewHeading)
        .frame(maxWidth: .infinity)
        .aspectRatio(session.aspectRatio, contentMode: .fit)
        .liveStageReportsAspect(session.aspectRatio)
        .clipShape(RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
    } else {
      livePicture
    }
    #else
    livePicture
    #endif
  }

  private var livePicture: some View {
    MacDesktopLivePicture(
      session: session,
      placeholder: nil,
      showsWaitingStatus: false,
      cornerRadius: cornerRadius
    )
  }

  /// The Duo's fold in this view's own space, or nil (no fold, or the
  /// picture is drawn a quarter turn round and the fold runs the other way).
  /// Reads the live division region in `proxy`'s own coordinate space first so
  /// full-screen covers never drift from the root window's top safe area.
  private func localFold(_ proxy: GeometryProxy, direct: DuoFold, insets: EdgeInsets) -> CGRect? {
    guard !turned else { return nil }
    if let directFrame = direct.frame {
      return directFrame.offsetBy(dx: -insets.leading, dy: -insets.top)
    }
    guard let fold = duo.fold.frame else { return nil }
    let frame = proxy.frame(in: .global)
    return fold.offsetBy(dx: -frame.minX - insets.leading, dy: -frame.minY - insets.top)
  }

  // MARK: Lifecycle

  private func configure() {
    input.display = geometry
    input.speedMultiplier = speed.multiplier
    input.zoomScale = zoom.scale
    #if DEBUG
    if isPreview {
      input.configure(laneId: laneId, holder: lease) { _, _ in }
    } else {
      configureLiveInput()
    }
    #else
    configureLiveInput()
    #endif
    input.onPointerMoved = { [weak input] point in
      guard let input, let display = input.display else { return }
      followPointer(point, display: display)
    }
    if controlling { controlChanged(true) }
  }

  private func configureLiveInput() {
    let machineDesktop = lease.machineDesktop
    input.orderedClicks = session.orderedInput
    input.liveDrag = session.liveDrag
    input.configure(laneId: laneId, holder: lease) { [weak session] lane, call in
      let service = SyncMenuSafePublisher.shared.service
      if let machineDesktop {
        // A menu action or queued key can race the SwiftUI phase update.
        // Allow only cleanup while the picture is unavailable.
        let kind = call["kind"] as? String
        guard (session?.phase == .live && session?.remappingInput == false)
          || kind == "mouseUp" || kind == "releaseInput" else { return }
        let started = ProcessInfo.processInfo.systemUptime
        let subscription = session?.subscriptionId
        if let timing = try await machineDesktop.input(call, using: service),
           let session, subscription == session.subscriptionId, session.phase == .live {
          session.noteInput(queuedMs: call["queueMs"] as? Double ?? 0, started: started,
                            hostMs: timing.elapsed, finishedMs: timing.finished)
        }
      } else {
        try await service.macDesktopInput(laneId: lane, call: call)
      }
    }
  }

  private func controlChanged(_ next: Bool) {
    pictureTouch.resetGesture()
    flashTask?.cancel()
    flashTask = nil
    if next {
      input.display = geometry
      input.begin()
      hardwareFocus = takesHardwareKeys
      withAnimation(.easeIn(duration: 0.12)) { controlEntryFlash = true }
      flashTask = Task { @MainActor in
        try? await Task.sleep(for: .milliseconds(600))
        guard !Task.isCancelled else { return }
        withAnimation(.easeOut(duration: 0.25)) { controlEntryFlash = false }
      }
    } else {
      controlEntryFlash = false
      if lease.machineDesktop != nil && lease.controlling {
        // Keep the heartbeat alive through an encoder restart, but lift
        // held buttons and suspend input until the next visible frame.
        input.suspendInput()
      } else {
        input.reset()
        keyboardBinding.wrappedValue = false
      }
      shortcutsBinding.wrappedValue = false
      composingText = false
      hardwareFocus = false
    }
  }

  private func returnNow() {
    releaseNow()
    lease.onReturn?()
  }

  private func releaseNow() {
    input.reset()
    guard !isPreview else { return }
    lease.release(laneId: laneId, using: syncService)
  }

  private func followPointer(_ point: MacDesktopPoint, display: MacDesktopDisplayGeometry) {
    guard zoom.isZoomed, let spot = mapping.regionPoint(fromDisplayLocal: point, display: display) else { return }
    let next = mapping.following(regionPoint: spot)
    if next != zoom { zoom = next }
  }

  // MARK: Hardware keyboard

  private func hardwareKey(_ press: KeyPress) -> KeyPress.Result {
    guard takesHardwareKeys else { return .ignored }
    if press.key == .escape {
      returnNow()
      return .handled
    }
    // A held key's repeat waits for nothing: while earlier input is still
    // going out it is skipped, so a slow link does not keep acting after
    // the key comes up. The first press always goes.
    if press.phase == .repeat, input.isBusy { return .handled }
    var modifiers: [String] = []
    if press.modifiers.contains(.command) { modifiers.append("cmd") }
    if press.modifiers.contains(.shift) { modifiers.append("shift") }
    if press.modifiers.contains(.option) { modifiers.append("option") }
    if press.modifiers.contains(.control) { modifiers.append("control") }
    let chord = modifiers.contains("cmd") || modifiers.contains("control") || modifiers.contains("option")
    if let named = macDesktopNamedKey(press.key) {
      input.key(named, extra: modifiers)
      return .handled
    }
    let characters = press.characters
    guard !characters.isEmpty else { return .ignored }
    if chord {
      guard characters.count == 1 else { return .ignored }
      input.key(characters.lowercased(), extra: modifiers)
    } else {
      input.type(characters)
    }
    return .handled
  }

  // MARK: Picture touches

  private func pictureBegan(_ samples: [MacDesktopTouchSample], at time: TimeInterval) {
    let state = pictureTouch
    let first = state.touches.isEmpty
    for sample in samples { state.touches[sample.id] = sample.location }
    if first {
      state.startedAt = time
      state.start = samples.first?.location ?? .zero
      state.travel = 0
      state.multi = false
      state.longPressFired = false
      state.panZoom = zoom
    }
    if state.touches.count >= 2 {
      if !state.multi {
        state.multi = true
        state.lastTap = nil
        state.longPress?.cancel()
        // A second finger makes it a pinch: a press under way comes up.
        if input.isPressing { input.pressCancelled() }
      }
      basePinch()
      return
    }
    guard first, inputMode == .touch, let geometry else { return }
    let point = mapping.displayPoint(fromRegion: state.start, display: geometry)
    state.pressFrom = point
    state.lastPoint = point
    guard let point else { return }
    // Click and drag already carry their own coordinates. Wait for intent
    // so landing a pinch never sends speculative pointer movement.
    state.longPress = Task { @MainActor in
      try? await Task.sleep(for: .milliseconds(520))
      guard !Task.isCancelled, !state.multi, state.travel < MacDesktopTrackpadInterpreter.tapSlop, !state.touches.isEmpty else { return }
      state.longPressFired = true
      input.markPointer(atGlobal: point)
      ADEHaptics.medium()
      input.send(.press(point, button: "right", count: 1))
    }
  }

  private func basePinch() {
    let state = pictureTouch
    let pair = state.touches.keys.sorted().prefix(2).compactMap { state.touches[$0] }
    guard pair.count == 2 else { return }
    state.pinchZoom = zoom
    state.pinchDistance = max(hypot(pair[0].x - pair[1].x, pair[0].y - pair[1].y), 1)
    state.pinchCentroid = CGPoint(x: (pair[0].x + pair[1].x) / 2, y: (pair[0].y + pair[1].y) / 2)
  }

  private func pictureMoved(_ samples: [MacDesktopTouchSample], at time: TimeInterval) {
    let state = pictureTouch
    for sample in samples {
      guard let previous = state.touches[sample.id] else { continue }
      state.travel += hypot(sample.location.x - previous.x, sample.location.y - previous.y)
      state.touches[sample.id] = sample.location
    }
    if state.multi {
      guard state.touches.count >= 2 else { return }
      let pair = state.touches.keys.sorted().prefix(2).compactMap { state.touches[$0] }
      guard pair.count == 2 else { return }
      let distance = max(hypot(pair[0].x - pair[1].x, pair[0].y - pair[1].y), 1)
      let centroid = CGPoint(x: (pair[0].x + pair[1].x) / 2, y: (pair[0].y + pair[1].y) / 2)
      // Translate and magnify together before clamping. Clamping each
      // separately makes the picture walk away from fingers near an edge.
      let requested = state.pinchZoom.scale * distance / state.pinchDistance
      let scale = MacDesktopZoom.clampScale(requested)
      let ratio = scale / state.pinchZoom.scale
      let moved = CGSize(
        width: centroid.x - region.width / 2 - (state.pinchCentroid.x - region.width / 2 - state.pinchZoom.offset.width) * ratio,
        height: centroid.y - region.height / 2 - (state.pinchCentroid.y - region.height / 2 - state.pinchZoom.offset.height) * ratio
      )
      zoom = MacDesktopZoom(scale: scale, offset: MacDesktopZoom.clampOffset(moved, scale: scale, in: box, viewport: region))
      // Reversing at either zoom limit should move the picture immediately.
      if requested != scale { basePinch() }
      return
    }
    guard let location = samples.first?.location else { return }
    switch inputMode {
    case .touch:
      if state.travel > MacDesktopTrackpadInterpreter.tapSlop { state.longPress?.cancel() }
      guard !state.longPressFired, let geometry,
            let point = mapping.displayPoint(fromRegion: location, display: geometry) else { return }
      state.lastPoint = point
      // Past the tap slop the finger is dragging: the button goes down where
      // it landed, and every move after drags (held on hosts that can).
      if !input.isPressing, state.travel > MacDesktopTrackpadInterpreter.tapSlop, let from = state.pressFrom {
        guard !state.dragStarted else { return }
        state.dragStarted = true
        input.pressBegan(atGlobal: from)
      }
      if input.isPressing {
        input.markPointer(atGlobal: point)
        input.pressMoved(toGlobal: point)
      }
    case .trackpad:
      guard state.travel > MacDesktopTrackpadInterpreter.tapSlop, state.panZoom.isZoomed else { return }
      zoom = state.panZoom.panned(
        by: CGSize(width: location.x - state.start.x, height: location.y - state.start.y),
        in: box,
        viewport: region
      )
    }
  }

  private func pictureEnded(_ ids: [Int], at time: TimeInterval) {
    let state = pictureTouch
    let ending = ids.compactMap { state.touches[$0] }.first
    for id in ids { state.touches.removeValue(forKey: id) }
    if state.multi, state.touches.count >= 2 {
      basePinch()
      return
    }
    guard state.touches.isEmpty else { return }
    defer { state.resetGesture() }
    if state.multi {
      withAnimation(Self.settle) { zoom = zoom.afterPinch(in: box, viewport: region) }
      return
    }
    let location = ending ?? state.start
    let tapped = state.travel <= MacDesktopTrackpadInterpreter.tapSlop
      && time - state.startedAt <= MacDesktopTrackpadInterpreter.tapDuration * 1.6
    let double = tapped && state.lastTap.map {
      time - $0.time <= MacDesktopTrackpadInterpreter.doubleTapGap
        && hypot($0.location.x - location.x, $0.location.y - location.y) <= MacDesktopTrackpadInterpreter.doubleTapDistance
    } == true
    switch inputMode {
    case .touch:
      guard !state.longPressFired, let geometry else { return }
      guard let point = mapping.displayPoint(fromRegion: location, display: geometry) ?? state.lastPoint else {
        if input.isPressing { input.pressCancelled() }
        return
      }
      input.markPointer(atGlobal: point)
      if input.isPressing {
        input.pressEnded(atGlobal: point)
      } else if !state.dragStarted, state.pressFrom != nil {
        input.click(atGlobal: point, button: "left", count: 1)
      }
    case .trackpad:
      guard tapped else { return }
      if double {
        state.lastTap = nil
        let boxOrigin = CGPoint(x: (region.width - box.width) / 2, y: (region.height - box.height) / 2)
        let at = CGPoint(x: location.x - boxOrigin.x, y: location.y - boxOrigin.y)
        withAnimation(Self.settle) { zoom = zoom.toggled(at: at, in: box, viewport: region) }
      } else {
        state.lastTap = (time, location)
        if let geometry, let point = mapping.displayPoint(fromRegion: location, display: geometry) {
          ADEHaptics.light()
          input.place(atGlobal: point)
        }
      }
    }
  }

  private func resetSurfaceInput() {
    pictureTouch.resetGesture()
    pictureTouch.lastTap = nil
    input.cancelActiveInput()
  }

  private func pictureCancelled() {
    let wasPinching = pictureTouch.multi
    pictureTouch.resetGesture()
    if inputMode == .touch, input.isPressing { input.pressCancelled() }
    if wasPinching {
      withAnimation(Self.settle) { zoom = zoom.afterPinch(in: box, viewport: region) }
    }
  }
}

extension MacDesktopTakeoverStage where ControlHalfHeader == EmptyView, WatchingControlHalf == EmptyView {
  #if DEBUG
  init(
    laneId: String,
    display: WorkToolsMacDesktopDisplay,
    session: MacDesktopLiveSession,
    lease: MacDesktopControlHolder,
    family: MacDesktopHostFamily,
    inputMode: Binding<MacDesktopInputMode>,
    cornerRadius: CGFloat,
    insets: EdgeInsets? = nil,
    onTap: @escaping () -> Void,
    previewControlling: Bool? = nil,
    previewHeading: String = "Lane screen"
  ) {
    self.init(
      laneId: laneId,
      display: display,
      session: session,
      lease: lease,
      family: family,
      inputMode: inputMode,
      cornerRadius: cornerRadius,
      insets: insets,
      showsControlHalfWhenWatching: false,
      onTap: onTap,
      previewControlling: previewControlling,
      previewHeading: previewHeading,
      controlHalfHeader: { EmptyView() },
      watchingControlHalf: { EmptyView() }
    )
  }
  #else
  init(
    laneId: String,
    display: WorkToolsMacDesktopDisplay,
    session: MacDesktopLiveSession,
    lease: MacDesktopControlHolder,
    family: MacDesktopHostFamily,
    inputMode: Binding<MacDesktopInputMode>,
    cornerRadius: CGFloat,
    insets: EdgeInsets? = nil,
    onTap: @escaping () -> Void
  ) {
    self.init(
      laneId: laneId,
      display: display,
      session: session,
      lease: lease,
      family: family,
      inputMode: inputMode,
      cornerRadius: cornerRadius,
      insets: insets,
      showsControlHalfWhenWatching: false,
      onTap: onTap,
      controlHalfHeader: { EmptyView() },
      watchingControlHalf: { EmptyView() }
    )
  }
  #endif
}

// MARK: - Deck layout

/// Where the picture and the deck go on the stage while this phone has the
/// screen.
///
/// Full uncropped picture comes first:
/// - Duo laptop fold: picture takes the full top half, deck takes the bottom.
/// - Duo book fold: picture takes the full left page, deck takes the right.
/// - Flat Touch uses the entire stage, with controls in the host toolbar.
/// - Flat Landscape Trackpad: ~2/3 picture on the leading side, ~1/3 tall
///   trackpad column on the trailing side.
/// - Portrait Trackpad: full-width uncropped picture first, tall capped
///   trackpad deck below.
struct MacDesktopDeckLayout: Equatable {
  enum Placement: Equatable { case none, below, trailing }

  var picture: CGRect
  var deck: CGRect
  var placement: Placement
  /// Keys / bar only, no trackpad.
  var compact: Bool
  /// Horizontal fold split (picture on top half, deck on bottom half).
  var isLaptopFold: Bool = false
  /// Vertical fold split (picture on left page, deck on right page).
  var isBookFold: Bool = false
  /// Clearance from the fold midpoint (`deck.minY`) down to the bottom edge of
  /// the hardware division region so interactive controls stay clear of the curve.
  var foldTopClearance: CGFloat = 0

  var isFoldSplit: Bool { isLaptopFold || isBookFold }

  static let fullDeckMinHeight: CGFloat = 256
  // One full-width accessory row, flush with the software keyboard.
  static let compactDeckHeight: CGFloat = 38 + 2 * MacDesktopDeckStyle.verticalPadding
  static let trailingMinWidth: CGFloat = 228
  static let trailingMaxWidth: CGFloat = 336
  /// The picture keeps at least this share of the stage's height in portrait.
  static let pictureMinShare: CGFloat = 0.40

  /// Match wide panels, including the Duo laptop half. For anything
  /// narrower than 4:3, keep the computer at a conventional 16:10.
  static func desktopHeight(in panel: CGSize) -> CGFloat {
    panel.width * 3 < panel.height * 4 ? panel.width * 10 / 16 : panel.height
  }

  static func make(
    container: CGSize,
    aspect: CGFloat,
    showsDeck: Bool,
    wantsTrackpad: Bool,
    keyboardUp: Bool,
    fold: CGRect?,
    trailingInset: CGFloat = 0,
    unobscuredHeight: CGFloat? = nil,
    fitsVirtualDisplay: Bool = false
  ) -> MacDesktopDeckLayout {
    let whole = CGRect(origin: .zero, size: container)
    // A flat upright phone has space for controls beneath the desktop.
    // While watching, leave the whole surface available to center the video.
    let spareHeight = container.height - desktopHeight(in: container)
    let upright = fitsVirtualDisplay && fold == nil && !keyboardUp
      && container.height > container.width && spareHeight >= fullDeckMinHeight
    guard showsDeck, container.width > 0, container.height > 0 else {
      return MacDesktopDeckLayout(picture: whole, deck: .zero, placement: .none, compact: true)
    }
    let ratio = aspect.isFinite && aspect > 0 ? aspect : 16.0 / 10.0
    let compact = keyboardUp || !wantsTrackpad
    let fullHeight = max(container.height, unobscuredHeight ?? container.height)

    if let fold {
      // Laptop posture: top half holds the full desktop right to the fold
      // midpoint, and the lower half holds all chrome and input. Never pull
      // the split upward or bail out when the software keyboard rises.
      if fold.width >= fold.height, fold.minY > 120, fold.minY < fullHeight,
         fullHeight - fold.maxY >= 126 {
        // The sensor encloses the hinge in whole points. Keep sub-point
        // movement around center from requesting a new Mac display size.
        let center = fullHeight / 2
        let midpoint = fitsVirtualDisplay && abs(fold.midY - center) <= 1 ? center : fold.midY
        let splitY = min(container.height, max(0, midpoint.rounded()))
        let bottomHeight = max(0, container.height - splitY)
        let foldClearance = max(0, ceil(fold.maxY - splitY))
        return MacDesktopDeckLayout(
          picture: CGRect(x: 0, y: 0, width: container.width, height: splitY),
          deck: CGRect(x: 0, y: splitY, width: container.width, height: bottomHeight),
          placement: bottomHeight > 0 ? .below : .none,
          compact: compact || bottomHeight < 210,
          isLaptopFold: true,
          foldTopClearance: foldClearance
        )
      }
      // Book posture: picture takes the full left page, deck takes the right.
      let splitX = fold.midX.rounded()
      if fold.intersects(whole), fold.height > fold.width, fold.minX > 160,
         container.width - fold.maxX > trailingMinWidth {
        return MacDesktopDeckLayout(
          picture: CGRect(x: 0, y: 0, width: splitX, height: container.height),
          deck: CGRect(x: splitX, y: 0, width: container.width - splitX, height: container.height),
          placement: .trailing,
          compact: compact,
          isBookFold: true
        )
      }
    }

    let below: (CGFloat) -> MacDesktopDeckLayout = { height in
      let clamped = max(0, min(height, container.height))
      return MacDesktopDeckLayout(
        picture: CGRect(x: 0, y: 0, width: container.width, height: container.height - clamped),
        deck: CGRect(x: 0, y: container.height - clamped, width: container.width, height: clamped),
        placement: .below,
        compact: compact || clamped < fullDeckMinHeight
      )
    }

    if upright { return below(spareHeight) }

    if keyboardUp {
      // Keep the same full-width picture when swapping the pad for the
      // system keyboard. Use any spare height for shortcuts above the keys.
      let spare = container.height - max(container.width / ratio, fullHeight * pictureMinShare)
      let accessory = min(192, max(compactDeckHeight, spare))
      return below(min(accessory, container.height * (1 - pictureMinShare)))
    }

    if !wantsTrackpad {
      return MacDesktopDeckLayout(picture: whole, deck: .zero, placement: .none, compact: true)
    }

    let trailing: () -> MacDesktopDeckLayout = {
      let usableWidth = max(0, container.width - trailingInset)
      let maxShareWidth = (usableWidth * 0.37).rounded()
      let desired = (usableWidth * 0.34).rounded()
      let minWidth = min(trailingMinWidth, maxShareWidth)
      let contentWidth = min(max(desired, minWidth), trailingMaxWidth, maxShareWidth)
      let totalDeckWidth = min(contentWidth + trailingInset, container.width * 0.44)
      return MacDesktopDeckLayout(
        picture: CGRect(x: 0, y: 0, width: container.width - totalDeckWidth, height: container.height),
        deck: CGRect(x: container.width - totalDeckWidth, y: 0, width: totalDeckWidth, height: container.height),
        placement: .trailing,
        compact: false
      )
    }

    if container.width > container.height * 1.12 {
      return trailing()
    }

    let fullWidthPictureHeight = container.width / ratio
    let roomBelow = container.height - fullWidthPictureHeight
    let maxBelowHeight = container.height * (1 - pictureMinShare)
    if roomBelow >= fullDeckMinHeight {
      return below(min(roomBelow, maxBelowHeight))
    }
    if container.width >= 560 {
      return trailing()
    }
    return below(min(fullDeckMinHeight, maxBelowHeight))
  }
}

// MARK: - Pointer mark, send text & hardware key helpers

func macDesktopNamedKey(_ key: KeyEquivalent) -> String? {
  switch key {
  case .return: return "return"
  case .tab: return "tab"
  case .delete: return "backspace"
  case .deleteForward: return "forwarddelete"
  case .space: return "space"
  case .leftArrow: return "left"
  case .rightArrow: return "right"
  case .upArrow: return "up"
  case .downArrow: return "down"
  case .home: return "home"
  case .end: return "end"
  case .pageUp: return "pageup"
  case .pageDown: return "pagedown"
  default: return nil
  }
}

struct MacDesktopPointerMarkView: View {
  @ObservedObject var mark: MacDesktopPointerMark
  let mapping: MacDesktopZoomMapping
  let display: MacDesktopDisplayGeometry
  let dragging: Bool

  var body: some View {
    GeometryReader { _ in
      if let cursor = mark.cursor, let spot = mapping.regionPoint(fromDisplayLocal: cursor, display: display) {
        ZStack {
          Circle().fill((dragging ? ADEColor.warning : Color.white).opacity(0.18)).frame(width: 26, height: 26)
          Circle().strokeBorder(dragging ? ADEColor.warning : Color.white, lineWidth: 1.5)
            .frame(width: 18, height: 18).shadow(color: .black.opacity(0.6), radius: 2)
          Circle().fill(dragging ? ADEColor.warning : Color.white).frame(width: 3, height: 3)
        }
        .position(spot)
        .transaction { $0.animation = nil }
      }
    }
  }
}
