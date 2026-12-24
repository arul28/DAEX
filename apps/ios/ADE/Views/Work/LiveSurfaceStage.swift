import SwiftUI
import UIKit

/// One act of a finger on a live picture. Points are fractions of the unturned
/// picture, and a scroll is the finger's own travel in the same fractions.
enum LiveSurfaceAct: Equatable {
  /// The first finger landed.
  case began
  case tap(CGPoint)
  /// The second click of a double click, right after a `tap` at that point.
  case doubleTap(CGPoint)
  case secondaryTap(CGPoint)
  /// The page follows the finger: travel down shows what is above.
  case scroll(at: CGPoint, by: CGSize)
  /// A held press that moves, as it happens (`LiveSurfaceTouchRules.liveDrag`).
  case dragBegan(CGPoint)
  case dragMoved(CGPoint)
  case dragEnded(CGPoint)
  case dragCancelled
  /// The whole path of a drag, once the finger lifts.
  case drag([CGPoint])
}

/// What the picture takes from a finger right now.
struct LiveSurfaceTouchRules: Equatable {
  var controlling = false
  /// A held finger that moves drags. Without it a hold only right-clicks.
  var canDrag = true
  /// Input travels as it happens: a drag is a live press, and a flicked page
  /// keeps going.
  var liveDrag = false
}

/// A fixture screen opens with the orb's menu showing
/// (`-adePreviewOpenStageMenu`). Never outside a debug build.
let liveSurfacePreviewOpensMenu: Bool = {
  #if DEBUG
  return ProcessInfo.processInfo.arguments.contains("-adePreviewOpenStageMenu")
  #else
  return false
  #endif
}()

/// One passing line over the picture.
@MainActor
final class LiveSurfaceHint: ObservableObject {
  @Published private(set) var text: String?
  private var task: Task<Void, Never>?

  func flash(_ text: String, seconds: Double = 2.4) {
    self.text = text
    task?.cancel()
    task = Task { [weak self] in
      try? await Task.sleep(for: .seconds(seconds))
      guard !Task.isCancelled else { return }
      self?.text = nil
    }
  }

  func stop() { task?.cancel() }
}

/// A row of a stage's menus with the system's own check mark.
struct LiveSurfaceChoice: View {
  let title: String
  var systemImage: String?
  let on: Bool
  let pick: () -> Void

  var body: some View {
    Toggle(isOn: Binding(get: { on }, set: { _ in pick() })) {
      if let systemImage { Label(title, systemImage: systemImage) } else { Text(title) }
    }
  }
}

/// The rows of More that are about this phone's own view of the picture.
struct LiveSurfaceViewRows: View {
  /// The unturned picture's shape, and the room it is drawn in.
  let aspect: CGFloat?
  let stageSize: CGSize
  let turnKey: String
  /// Only video has a speed.
  let offersSpeed: Bool
  @ObservedObject private var turns = LiveStageTurns.shared
  /// One switch for all live viewers: the person asked for the readout, not
  /// for one kind of picture.
  @SavedSetting("ade.appleViewer.showsSpeed") private var showsSpeed = false
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    if turnHelps {
      LiveSurfaceChoice(title: "Turn picture", systemImage: "rotate.right", on: turns.isTurned(turnKey)) {
        withAnimation(reduceMotion ? nil : .spring(response: 0.34, dampingFraction: 0.82)) { turns.toggle(turnKey) }
      }
    }
    if offersSpeed {
      LiveSurfaceChoice(title: "Stream speed", systemImage: "speedometer", on: showsSpeed) { showsSpeed.toggle() }
    }
  }

  /// A wide picture on an upright phone is small: turned, it fills the screen.
  private var turnHelps: Bool {
    turns.isTurned(turnKey) || ((aspect ?? 1) > 1.2 && stageSize.height > stageSize.width * 1.2)
  }
}

extension LiveStageOrbTile {
  /// Undoes a zoom. `whole` is what it shows again.
  static func fit(_ whole: String, action: @escaping () -> Void) -> LiveStageOrbTile {
    LiveStageOrbTile(
      id: "fit", title: "Fit", systemImage: "arrow.down.right.and.arrow.up.left", hint: "Shows the whole \(whole) again.",
      action: action
    )
  }
}

extension Binding where Value == MacDesktopZoom {
  func reset(reduceMotion: Bool) {
    withAnimation(reduceMotion ? nil : .spring(response: 0.32, dampingFraction: 0.86)) { wrappedValue = .identity }
  }
}

/// The keyboard's way to the surface.
struct LiveSurfaceKeys {
  let text: (String) -> Void
  /// A key by `MacDesktopKeyCapture`'s name, with its held modifiers.
  let key: (String, [String]) -> Void
}

/// The one full-height stage of the App Control and browser viewers: an edge
/// to edge picture, the floating orb over it, and nothing else.
///
/// Watching, a tap opens or closes the orb's menu, a double tap zooms, one
/// finger moves a zoomed picture, two pinch, and a finger held still fills a
/// ring and takes over. Controlling, a tap clicks, a quick second one
/// double-clicks, one finger scrolls, and a held finger right-clicks or, moved,
/// drags. Two fingers still zoom only the phone's picture, so a zoomed picture
/// is a precise one.
struct LiveSurfaceStage<Picture: View, Placeholder: View, Panel: View>: View {
  let presentation: LiveStagePresentation
  /// What the orb keeps clear of; nil reads this view's safe area.
  var chromeInsets: EdgeInsets?
  /// The unturned picture's shape. Nil: there is none, and `placeholder` shows.
  let aspect: CGFloat?
  var turned = false
  let rules: LiveSurfaceTouchRules
  /// "app", "page": what VoiceOver calls the picture.
  let noun: String
  let hint: String?
  /// Nil hides the frame rate over the picture.
  var speedStore: AppleStreamSpeedStore?
  var badge = false
  /// A thin moving line at the top: the page is loading.
  var loading = false
  /// Full screen, the picture starts under the camera housing: a page's own
  /// top bar would be cut off there.
  var clearsTop = false
  @Binding var zoom: MacDesktopZoom
  @Binding var menuOpen: Bool
  @Binding var keyboardOn: Bool
  let keys: LiveSurfaceKeys
  let act: (LiveSurfaceAct) -> Void
  let onTakeOver: () -> Void
  let onStopControl: () -> Void
  /// The picture's room in points. A keyboard does not change it.
  var onStageSize: ((CGSize) -> Void)?
  @ViewBuilder let picture: () -> Picture
  @ViewBuilder let placeholder: () -> Placeholder
  @ViewBuilder let panel: () -> Panel

  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.liveStageEmbeddedInDrawer) private var inDrawer
  @State private var finger = LiveSurfaceFinger()
  @State private var holdMark: (point: CGPoint, armed: Bool)?
  @State private var takeOverRing: CGPoint?
  @State private var takeOverProgress: CGFloat = 0
  @State private var trail: [CGPoint] = []
  @State private var touchMarks: [AppleTouchMark] = []
  /// The stage's height without a keyboard.
  @State private var fullHeight: CGFloat = 0
  /// Where the finger last clicked: the keyboard may not cover it.
  @State private var pressedAt: CGPoint?

  private var controlling: Bool { rules.controlling }
  private var typing: Bool { controlling && keyboardOn }
  private var hasPicture: Bool { aspect != nil }
  private var drawnAspect: CGFloat? {
    guard let aspect, aspect.isFinite, aspect > 0 else { return nil }
    return turned ? 1 / aspect : aspect
  }

  /// Over the pane it runs top to bottom but never sideways under the edge
  /// bar; in the tools drawer it starts under the drawer's own bar; full screen
  /// it runs edge to edge.
  private var bleed: Edge.Set {
    guard presentation.isPane else { return .all }
    return inDrawer ? .bottom : .vertical
  }

  private static var stripHeight: CGFloat { DeviceControlLayout.fieldHeight }

  var body: some View {
    GeometryReader { proxy in
      let safe = chromeInsets ?? proxy.safeAreaInsets
      let insets = orbInsets(safe)
      let box = stageBox(proxy.size, insets: safe)
      let shown = proxy.size.height - (typing ? Self.stripHeight : 0)
      let mapping = mapping(in: box, visibleBottom: shown)
      ZStack(alignment: .topLeading) {
        LiveStageBackdrop(presentation: presentation)
          .ignoresSafeArea(.keyboard)
        if hasPicture, let mapping {
          stage(mapping: mapping, size: proxy.size)
        } else {
          placeholder()
            .frame(width: box.width, height: box.height)
            .position(x: box.midX, y: box.midY)
        }
        if loading, hasPicture {
          LiveSurfaceLoadingLine()
            .frame(width: box.width, height: 2)
            .position(x: box.midX, y: box.minY + 1)
            .transition(.opacity)
        }
        overlays(insets: insets, size: CGSize(width: proxy.size.width, height: shown))
        if typing {
          typingStrip(insets: safe)
            .frame(width: proxy.size.width, height: Self.stripHeight)
            .position(x: proxy.size.width / 2, y: proxy.size.height - Self.stripHeight / 2)
            .transition(reduceMotion ? .opacity : .move(edge: .bottom).combined(with: .opacity))
        }
        LiveStageMenuButton(
          container: proxy.size,
          insets: insets,
          storageKey: LiveStageButtonSpot.storageKey(presentation: presentation, size: proxy.size),
          symbolName: controlling ? "hand.point.up.left.fill" : "ellipsis",
          alert: controlling,
          badge: badge,
          defaultY: presentation.isPane ? 0.88 : 0.14,
          pictureAspect: hasPicture ? drawnAspect : nil,
          pictureGap: presentation.pictureGap,
          isOpen: $menuOpen
        ) {
          panel()
        }
        .frame(width: proxy.size.width, height: proxy.size.height)
      }
      .frame(width: proxy.size.width, height: proxy.size.height)
      .animation(.easeOut(duration: 0.18), value: hint)
      .animation(.easeOut(duration: 0.18), value: loading)
      .animation(.easeOut(duration: 0.22), value: proxy.size.height)
      .animation(.easeOut(duration: 0.2), value: typing)
      .onChange(of: box.size, initial: true) { _, size in onStageSize?(size) }
    }
    .background {
      Color.clear
        .ignoresSafeArea(.keyboard)
        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { fullHeight = $0 }
    }
    .ignoresSafeArea(.container, edges: bleed)
    .environment(\.colorScheme, .dark)
    .defersSystemGestures(on: controlling ? .all : [])
    .persistentSystemOverlays(presentation.isFullScreen && (controlling || !menuOpen) ? .hidden : .automatic)
    .background {
      if controlling {
        MacDesktopKeyCapture(
          wantsKeyboard: keyboardOn,
          onText: keys.text,
          onKey: keys.key,
          onEscape: { keys.key("escape", []) },
          onFocusChange: { focused in if !focused, keyboardOn { keyboardOn = false } }
        )
        .frame(width: 1, height: 1)
        .opacity(0.01)
        .accessibilityHidden(true)
      }
    }
    .onChange(of: rules, initial: true) { previous, next in
      finger.touches.controlling = next.controlling
      finger.touches.canDrag = next.canDrag
      guard previous.controlling != next.controlling else { return }
      clearTouches()
      if next.controlling {
        menuOpen = false
      } else {
        keyboardOn = false
        pressedAt = nil
      }
    }
    // A new picture size or a turn changes what a point on it means.
    .onChange(of: aspect) { previous, next in
      guard let previous, let next, abs(previous - next) > 0.01 else { return }
      zoom = .identity
    }
    .onChange(of: turned) { _, _ in zoom = .identity }
    .onDisappear { clearTouches() }
  }

  // MARK: Layout

  /// The orb stays above the typing keys, which stand on the keyboard.
  private func orbInsets(_ safe: EdgeInsets) -> EdgeInsets {
    var insets = safe
    if typing { insets.bottom = Self.stripHeight }
    return insets
  }

  private func stageBox(_ size: CGSize, insets: EdgeInsets) -> CGRect {
    let gap = presentation.pictureGap
    let top = clearsTop && presentation.isFullScreen ? max(gap, insets.top) : gap
    let height = max(size.height, fullHeight)
    return CGRect(x: gap, y: top, width: max(0, size.width - gap * 2), height: max(0, height - top - gap))
  }

  /// The picture fitted in the stage. A keyboard never shrinks it: it moves up,
  /// into the room that is left when it fits there, else as far as the last
  /// click needs.
  private func mapping(in box: CGRect, visibleBottom: CGFloat) -> AppControlStageMapping? {
    guard let drawnAspect, box.width > 0, box.height > 0 else { return nil }
    var rect = LiveStageFit.rect(aspect: drawnAspect, in: box.size).offsetBy(dx: box.minX, dy: box.minY)
    let covered = rect.maxY - visibleBottom
    if covered > 0, visibleBottom < box.maxY {
      if rect.height <= visibleBottom - box.minY {
        rect.origin.y = box.minY + (visibleBottom - box.minY - rect.height) / 2
      } else {
        // Room for the field under the finger and the line below it.
        let needed = rect.minY + (pressedAt?.y ?? 1) * rect.height + 56 - visibleBottom
        rect.origin.y -= min(max(needed, 0), covered)
      }
    }
    return AppControlStageMapping(rect: rect, turned: turned, zoom: zoom)
  }

  private func stage(mapping: AppControlStageMapping, size: CGSize) -> some View {
    let rect = mapping.rect
    let corners = presentation.cornerRadius(for: rect.size)
    let content = mapping.contentSize
    return ZStack(alignment: .topLeading) {
      picture()
        .frame(width: content.width, height: content.height)
        .clipShape(RoundedRectangle(cornerRadius: corners, style: .continuous))
        .rotationEffect(.degrees(turned ? 90 : 0))
        .frame(width: rect.width, height: rect.height)
        .scaleEffect(zoom.scale)
        .offset(zoom.offset)
        .position(x: rect.midX, y: rect.midY)
        .allowsHitTesting(false)
      if controlling, presentation.isPane {
        RoundedRectangle(cornerRadius: corners * zoom.scale, style: .continuous)
          .strokeBorder(ADEColor.warning.opacity(0.85), lineWidth: 2)
          .frame(width: rect.width * zoom.scale, height: rect.height * zoom.scale)
          .position(x: rect.midX + zoom.offset.width, y: rect.midY + zoom.offset.height)
          .allowsHitTesting(false)
      }
      ForEach(touchMarks) { mark in
        Circle()
          .fill(Color.white.opacity(0.35))
          .overlay(Circle().strokeBorder(Color.white.opacity(0.8), lineWidth: 1.5))
          .frame(width: 30, height: 30)
          .position(mark.location)
          .transition(.scale(scale: 0.4).combined(with: .opacity))
          .allowsHitTesting(false)
      }
      if trail.count >= 2 { AppControlDragTrail(points: trail) }
      if let holdMark {
        AppControlHoldMark(armed: holdMark.armed)
          .position(holdMark.point)
          .animation(.easeOut(duration: 0.15), value: holdMark.armed)
      }
      if let takeOverRing {
        LiveStageHoldRing(progress: takeOverProgress)
          .position(takeOverRing)
          .transition(.scale(scale: 0.6).combined(with: .opacity))
          .allowsHitTesting(false)
      }
      MacDesktopTouchSurface(
        onBegan: { samples, time in began(samples, at: time, mapping: mapping, viewport: size) },
        onMoved: { samples, time in
          apply(finger.touches.moved(samples, at: time), at: time, mapping: mapping, viewport: size)
        },
        onEnded: { ids, time in
          cancelHold()
          apply(finger.touches.ended(ids, at: time), at: time, mapping: mapping, viewport: size)
          if !finger.touches.isActive { holdMark = nil }
        },
        onCancelled: {
          cancelHold()
          apply(finger.touches.cancelled(), at: 0, mapping: mapping, viewport: size)
          holdMark = nil
        }
      )
      .frame(width: size.width, height: size.height)
    }
    .frame(width: size.width, height: size.height)
    .clipped()
    .accessibilityElement()
    .accessibilityLabel(controlling ? "The \(noun)'s picture. Your touches drive it." : "The \(noun)'s picture. View only.")
    .accessibilityHint(controlling ? "" : (menuOpen ? "Double-tap to close stream controls." : "Double-tap to open stream controls."))
    .accessibilityAddTraits(controlling ? .allowsDirectInteraction : .isButton)
    .accessibilityAction { if !controlling { menuOpen.toggle() } }
    .accessibilityAction(named: controlling ? "Stop control" : "Take over") {
      if controlling { onStopControl() } else { onTakeOver() }
    }
    .accessibilityIdentifier("LiveSurface.Picture")
  }

  private func overlays(insets: EdgeInsets, size: CGSize) -> some View {
    VStack(spacing: 0) {
      if let speedStore, hasPicture {
        LiveStageSpeedOverlay(store: speedStore)
          .padding(.top, insets.top + 10)
          .transition(.opacity)
      }
      Spacer(minLength: 0)
      if !menuOpen, let hint {
        LiveStageHintChip(text: hint)
          .padding(.bottom, (typing ? 0 : max(insets.bottom, 10)) + 12)
      }
    }
    .frame(width: size.width, height: max(0, size.height))
    .allowsHitTesting(false)
  }

  /// The keys a phone's keyboard lacks, on it, and only while it is up.
  private func typingStrip(insets: EdgeInsets) -> some View {
    HStack(spacing: 8) {
      ScrollView(.horizontal, showsIndicators: false) {
        HStack(spacing: 8) {
          LiveStageRoundButton(systemName: "escape", label: "Escape") { keys.key("escape", []) }
          LiveStageRoundButton(systemName: "arrow.right.to.line", label: "Tab") { keys.key("tab", []) }
          LiveStageRoundButton(systemName: "arrow.left", label: "Left") { keys.key("left", []) }
          LiveStageRoundButton(systemName: "arrow.up", label: "Up") { keys.key("up", []) }
          LiveStageRoundButton(systemName: "arrow.down", label: "Down") { keys.key("down", []) }
          LiveStageRoundButton(systemName: "arrow.right", label: "Right") { keys.key("right", []) }
        }
      }
      LiveStageRoundButton(systemName: "keyboard.chevron.compact.down", label: "Hide keyboard") { keyboardOn = false }
    }
    .padding(.leading, insets.leading + 12)
    .padding(.trailing, insets.trailing + 12)
    .frame(maxHeight: .infinity)
    .background(Color.black.opacity(0.82))
  }

  // MARK: Touches

  private func began(
    _ samples: [MacDesktopTouchSample],
    at time: TimeInterval,
    mapping: AppControlStageMapping,
    viewport: CGSize
  ) {
    let first = !finger.touches.isActive
    // A finger on a page that still glides stops it, and does nothing else.
    let stopsGlide = first && finger.stopGlide()
    if first { act(.began) }
    apply(finger.touches.began(samples, at: time), at: time, mapping: mapping, viewport: viewport)
    cancelHold()
    guard first, samples.count == 1, let point = samples.first?.location else {
      holdMark = nil
      return
    }
    if stopsGlide {
      finger.touches.ignoresTap()
      return
    }
    if controlling {
      guard mapping.contentPoint(fromStage: point) != nil else { return }
      holdMark = (point, false)
      finger.holdTask = Task { @MainActor in
        try? await Task.sleep(for: .seconds(AppControlTouchInterpreter.holdDuration))
        guard !Task.isCancelled else { return }
        holdTick(mapping: mapping, viewport: viewport)
      }
    } else {
      finger.holdTask = Task { @MainActor in
        try? await Task.sleep(for: .seconds(LiveStageTouch.holdRingDelay))
        guard !Task.isCancelled else { return }
        let rest = AppControlTouchInterpreter.takeOverDuration - LiveStageTouch.holdRingDelay
        takeOverProgress = 0
        withAnimation(.easeOut(duration: 0.12)) { takeOverRing = point }
        withAnimation(.linear(duration: rest)) { takeOverProgress = 1 }
        try? await Task.sleep(for: .seconds(rest))
        guard !Task.isCancelled else { return }
        holdTick(mapping: mapping, viewport: viewport)
      }
    }
  }

  private func holdTick(mapping: AppControlStageMapping, viewport: CGSize) {
    let now = ProcessInfo.processInfo.systemUptime
    apply(finger.touches.holdTick(at: now), at: now, mapping: mapping, viewport: viewport)
  }

  private func cancelHold() {
    finger.holdTask?.cancel()
    finger.holdTask = nil
    if takeOverRing != nil {
      withAnimation(.easeOut(duration: 0.12)) { takeOverRing = nil }
    }
  }

  private func fraction(_ point: CGPoint, _ mapping: AppControlStageMapping) -> CGPoint? {
    mapping.contentPoint(fromStage: point).map { mapping.fraction($0) }
  }

  private func apply(
    _ intents: [AppControlTouchInterpreter.Intent],
    at time: TimeInterval,
    mapping: AppControlStageMapping,
    viewport: CGSize
  ) {
    for intent in intents {
      switch intent {
      case .tap(let point):
        if controlling {
          guard let place = fraction(point, mapping) else { continue }
          pressedAt = turned ? nil : place
          addTouchMark(at: point)
          act(.tap(place))
        } else if menuOpen {
          menuOpen = false
        } else {
          // Waits out a second tap, which zooms instead.
          finger.tapTask?.cancel()
          finger.tapTask = Task { @MainActor in
            try? await Task.sleep(for: .seconds(AppControlTouchInterpreter.doubleTapGap))
            guard !Task.isCancelled else { return }
            menuOpen = true
          }
        }
      case .doubleTap(let point):
        if controlling {
          guard let place = fraction(point, mapping) else { continue }
          addTouchMark(at: point)
          act(.doubleTap(place))
        } else {
          finger.tapTask?.cancel()
          withAnimation(settle) {
            zoom = zoom.toggled(at: mapping.rectLocal(point), in: mapping.rect.size, viewport: viewport)
          }
        }
      case .secondaryTap(let point):
        holdMark = nil
        guard controlling, let place = fraction(point, mapping) else { continue }
        addTouchMark(at: point)
        act(.secondaryTap(place))
      case .takeOver:
        withAnimation(.easeOut(duration: 0.12)) { takeOverRing = nil }
        ADEHaptics.medium()
        onTakeOver()
      case .holdArmed(let point):
        ADEHaptics.medium()
        holdMark = (point, true)
      case .scroll(let from, let delta):
        holdMark = nil
        guard controlling, let place = fraction(from, mapping) else { continue }
        let travel = mapping.fractionDelta(fromStage: delta)
        finger.noteScroll(travel, at: time)
        act(.scroll(at: place, by: travel))
      case .scrollEnded(let from):
        guard controlling, rules.liveDrag, let place = fraction(from, mapping) else { continue }
        finger.glide(from: time, in: mapping.contentSize) { act(.scroll(at: place, by: $0)) }
      case .dragMoved(let points):
        holdMark = nil
        guard controlling, let start = points.first, let current = points.last else { continue }
        guard rules.liveDrag else {
          trail = points
          continue
        }
        if !finger.dragging {
          guard let place = fraction(start, mapping) else { continue }
          finger.dragging = true
          act(.dragBegan(place))
        }
        act(.dragMoved(mapping.fraction(mapping.clampedContentPoint(fromStage: current))))
      case .dragEnded(let points):
        trail = []
        let wasLive = finger.dragging
        finger.dragging = false
        guard let start = points.first, let end = points.last else { continue }
        if wasLive {
          act(.dragEnded(mapping.fraction(mapping.clampedContentPoint(fromStage: end))))
        } else if controlling, !rules.liveDrag, mapping.contentPoint(fromStage: start) != nil {
          act(.drag(points.map { mapping.fraction(mapping.clampedContentPoint(fromStage: $0)) }))
        }
      case .dragCancelled:
        trail = []
        holdMark = nil
        cancelDrag()
      case .pinchBegan(let distance, let centroid):
        cancelHold()
        holdMark = nil
        finger.tapTask?.cancel()
        finger.pinchBase = (zoom, distance, centroid)
      case .pinchChanged(let distance, let centroid):
        guard let base = finger.pinchBase else { continue }
        let scaled = base.zoom.magnified(
          by: distance / base.distance,
          around: mapping.rectLocal(base.centroid),
          in: mapping.rect.size,
          viewport: viewport
        )
        zoom = MacDesktopZoom(
          scale: scaled.scale,
          offset: MacDesktopZoom.clampOffset(
            CGSize(
              width: scaled.offset.width + centroid.x - base.centroid.x,
              height: scaled.offset.height + centroid.y - base.centroid.y
            ),
            scale: scaled.scale, in: mapping.rect.size, viewport: viewport
          )
        )
      case .pinchEnded:
        finger.pinchBase = nil
        settleZoom(in: mapping.rect.size, viewport: viewport)
      case .pan(let delta):
        cancelHold()
        zoom = zoom.panned(by: delta, in: mapping.rect.size, viewport: viewport)
      case .panEnded:
        settleZoom(in: mapping.rect.size, viewport: viewport)
      }
    }
  }

  private var settle: Animation? { reduceMotion ? nil : .spring(response: 0.32, dampingFraction: 0.86) }

  private func settleZoom(in size: CGSize, viewport: CGSize) {
    withAnimation(settle) { zoom = zoom.settled(in: size, viewport: viewport) }
  }

  private func addTouchMark(at point: CGPoint) {
    let mark = AppleTouchMark(location: point)
    withAnimation(.easeOut(duration: 0.12)) { touchMarks.append(mark) }
    Task { @MainActor in
      try? await Task.sleep(for: .milliseconds(360))
      withAnimation(.easeOut(duration: 0.2)) { touchMarks.removeAll { $0.id == mark.id } }
    }
  }

  private func cancelDrag() {
    guard finger.dragging else { return }
    finger.dragging = false
    act(.dragCancelled)
  }

  /// Lifts whatever is down: control changed hands, or the stage went away.
  private func clearTouches() {
    cancelDrag()
    finger.reset()
    holdMark = nil
    trail = []
    takeOverRing = nil
  }
}

/// The stage's fingers between two samples. A class, so a sample redraws
/// nothing by itself.
@MainActor
private final class LiveSurfaceFinger {
  var touches = AppControlTouchInterpreter()
  var pinchBase: (zoom: MacDesktopZoom, distance: CGFloat, centroid: CGPoint)?
  var holdTask: Task<Void, Never>?
  var tapTask: Task<Void, Never>?
  /// A live press is down.
  var dragging = false
  private var glideTask: Task<Void, Never>?
  private var recent: [(time: TimeInterval, travel: CGSize)] = []

  /// The last part of a scroll sets how fast the page leaves the finger.
  private static let velocityWindow: TimeInterval = 0.08
  /// What a phone's own scroll view keeps of its speed each millisecond.
  private static let decay = 0.998
  /// Points a second under which a glide is over, or never starts.
  private static let slowest: CGFloat = 24
  private static let startSpeed: CGFloat = 120

  func noteScroll(_ travel: CGSize, at time: TimeInterval) {
    recent.removeAll { time - $0.time > Self.velocityWindow }
    recent.append((time, travel))
  }

  /// Keeps the page moving after the finger left, slowing down.
  func glide(from time: TimeInterval, in size: CGSize, move: @escaping @MainActor (CGSize) -> Void) {
    let samples = recent.filter { time - $0.time <= Self.velocityWindow }
    recent = []
    guard samples.count >= 2, let first = samples.first else { return }
    let span = max(time - first.time, 1.0 / 120)
    // The first sample's travel was made before the window's clock started.
    let travel = samples.dropFirst().reduce(CGSize.zero) {
      CGSize(width: $0.width + $1.travel.width, height: $0.height + $1.travel.height)
    }
    let start = CGSize(width: travel.width / span, height: travel.height / span)
    guard Self.speed(start, in: size) >= Self.startSpeed else { return }
    glideTask?.cancel()
    glideTask = Task { @MainActor [weak self] in
      var velocity = start
      var last = ProcessInfo.processInfo.systemUptime
      while !Task.isCancelled, Self.speed(velocity, in: size) >= Self.slowest {
        try? await Task.sleep(for: .milliseconds(16))
        guard !Task.isCancelled else { return }
        let now = ProcessInfo.processInfo.systemUptime
        let elapsed = min(now - last, 0.1)
        last = now
        move(CGSize(width: velocity.width * elapsed, height: velocity.height * elapsed))
        let keep = pow(Self.decay, elapsed * 1000)
        velocity = CGSize(width: velocity.width * keep, height: velocity.height * keep)
      }
      self?.glideTask = nil
    }
  }

  /// Points a second of a velocity in fractions of the picture.
  private static func speed(_ velocity: CGSize, in size: CGSize) -> CGFloat {
    hypot(velocity.width * size.width, velocity.height * size.height)
  }

  /// True when a page was still moving.
  @discardableResult
  func stopGlide() -> Bool {
    guard let glideTask else { return false }
    glideTask.cancel()
    self.glideTask = nil
    return true
  }

  func reset() {
    holdTask?.cancel()
    holdTask = nil
    tapTask?.cancel()
    tapTask = nil
    stopGlide()
    _ = touches.cancelled()
    pinchBase = nil
    dragging = false
    recent = []
  }
}

/// A short bar that runs across the top while a page loads.
private struct LiveSurfaceLoadingLine: View {
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    GeometryReader { proxy in
      if reduceMotion {
        ADEColor.accentBright.opacity(0.8)
      } else {
        TimelineView(.animation) { timeline in
          let phase = timeline.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: 1.2) / 1.2
          let width = proxy.size.width * 0.35
          ADEColor.accentBright
            .frame(width: width)
            .offset(x: (proxy.size.width + width) * phase - width)
        }
      }
    }
    .clipped()
    .allowsHitTesting(false)
    .accessibilityElement()
    .accessibilityLabel("Loading page")
  }
}
