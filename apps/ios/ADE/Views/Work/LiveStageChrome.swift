import SwiftUI
import UIKit

// What the live stage draws around a stream: the aspect-fit rule, a screen
// viewer's frame, the floating menu button and its panel, the passing hint.
// Where the stream goes and when is `LiveStage.swift`.

// MARK: - Fitting a picture

/// The stage's one aspect-fit rule, so the picture, the pane that hugs it,
/// and the button beside it agree to the point.
enum LiveStageFit {
  /// The centred rect a picture of `aspect` (width over height) takes inside
  /// `box`.
  static func rect(aspect: CGFloat, in box: CGSize) -> CGRect {
    let width = min(box.width, box.height * aspect)
    let height = width / aspect
    return CGRect(x: (box.width - width) / 2, y: (box.height - height) / 2, width: width, height: height)
  }
}

// MARK: - A screen viewer's frame

/// The frame a screen viewer (Mac Desktop, App Control) draws in: the
/// backdrop (a tap on it opens the menu), the picture placed on the stage
/// and turned when the person asked, the passing hint at the foot, and the
/// floating menu button. The simulator draws its own frame: its picture maps
/// touches and holds for Control itself.
struct LiveStageScreenFrame<Picture: View, Panel: View>: View {
  let presentation: LiveStagePresentation
  /// What the menu button keeps clear of; nil reads this view's safe area.
  var chromeInsets: EdgeInsets?
  /// The person's quarter turn (`LiveStageTurns`).
  var turned = false
  var hint: String?
  var symbolName = "ellipsis"
  /// The button's orange ring: this phone holds the screen.
  var alert = false
  @Binding var menuOpen: Bool
  var onBackdropTap: () -> Void
  @ViewBuilder var picture: () -> Picture
  @ViewBuilder var panel: () -> Panel

  @Environment(\.liveStageHidesStatusBar) private var hidesStatusBar

  var body: some View {
    GeometryReader { proxy in
      let insets = chromeInsets ?? proxy.safeAreaInsets
      ZStack(alignment: .topLeading) {
        // A tap around the picture opens the menu too.
        LiveStageBackdrop(presentation: presentation)
          // Keep the hinge and translucent keyboard on the same background.
          .ignoresSafeArea(.keyboard)
          .contentShape(Rectangle())
          .onTapGesture(perform: onBackdropTap)
        placedPicture(size: proxy.size)
        if let hint {
          VStack {
            Spacer(minLength: 0)
            LiveStageHintChip(text: hint)
              .padding(.bottom, insets.bottom + 20)
          }
          .frame(width: proxy.size.width, height: proxy.size.height)
          .allowsHitTesting(false)
        }
        LiveStageMenuButton(
          container: proxy.size,
          insets: insets,
          storageKey: LiveStageButtonSpot.storageKey(presentation: presentation, size: proxy.size),
          symbolName: symbolName,
          alert: alert,
          isOpen: $menuOpen,
          panel: panel
        )
        .frame(width: proxy.size.width, height: proxy.size.height)
      }
      .frame(width: proxy.size.width, height: proxy.size.height)
      .animation(.easeOut(duration: 0.18), value: hint)
    }
    // Over the pane it runs top to bottom but never sideways under the edge
    // bar; full screen it runs edge to edge.
    .ignoresSafeArea(.container, edges: presentation.isPane ? .vertical : .all)
    .environment(\.colorScheme, .dark)
    .statusBarHidden(hidesStatusBar || presentation.isFullScreen)
  }

  /// Over the pane the picture keeps a little room and its own corners;
  /// full screen it runs edge to edge. The page runs under the rest.
  private func placedPicture(size: CGSize) -> some View {
    let gap = presentation.pictureGap
    let container = CGSize(width: max(0, size.width - gap * 2), height: max(0, size.height - gap * 2))
    let inner = turned ? CGSize(width: container.height, height: container.width) : container
    return picture()
      .frame(width: inner.width, height: inner.height)
      .livePictureViewport()
      .liveStageQuarterTurn(turned, in: container)
      .position(x: gap + container.width / 2, y: gap + container.height / 2)
      .frame(width: size.width, height: size.height)
  }
}

// MARK: - The menu button

/// Where the floating menu button rests, as fractions of the stage, and on
/// which side. Remembered per stage shape, so it stays where it was put.
struct LiveStageButtonSpot: Equatable {
  /// Where a viewer's button spot is stored: per stage (pane or full screen)
  /// and its shape.
  static func storageKey(presentation: LiveStagePresentation, size: CGSize) -> String {
    "ade.liveStage.button.\(presentation.isPane ? "pane" : "full").\(size.width > size.height ? "wide" : "tall")"
  }

  /// Trailing edge (false: leading).
  var trailing = true
  /// The button's centre, 0 at the top of the stage, 1 at the bottom.
  var y: CGFloat = 0.12
  /// Pushed half off the edge, out of the way.
  var tucked = false

  var stored: String { "\(trailing ? "t" : "l"),\(y),\(tucked ? 1 : 0)" }

  init(trailing: Bool = true, y: CGFloat = 0.12, tucked: Bool = false) {
    self.trailing = trailing
    self.y = y
    self.tucked = tucked
  }

  init?(stored: String) {
    let parts = stored.split(separator: ",")
    guard parts.count == 3, let y = Double(parts[1]) else { return nil }
    trailing = parts[0] == "t"
    self.y = min(max(CGFloat(y), 0), 1)
    tucked = parts[2] == "1"
  }

  /// The picture's frame when it leaves room for the button on both sides of
  /// it (a phone in a wide pane): the button then rests beside the picture,
  /// in the empty space, rather than at the stage's edge over it.
  static func besidePicture(container: CGSize, insets: EdgeInsets, aspect: CGFloat?, gap: CGFloat) -> CGRect? {
    guard let aspect, aspect.isFinite, aspect > 0 else { return nil }
    let box = CGSize(width: container.width - gap * 2, height: container.height - gap * 2)
    guard box.width > 0, box.height > 0 else { return nil }
    let picture = LiveStageFit.rect(aspect: aspect, in: box).offsetBy(dx: gap, dy: gap)
    let room: CGFloat = 46 + 12 * 2
    guard picture.minX - insets.leading >= room,
          container.width - insets.trailing - picture.maxX >= room else { return nil }
    return picture
  }
}

/// The one control drawn over a live stream: a small glass button that opens
/// the stream's menu. It can be dragged anywhere along either side and snaps
/// to the nearest one; pushed past the edge it tucks half away. It fades
/// while nobody touches it. Touches on it never reach the device.
///
/// When the picture leaves empty space on both sides, the button rests in it,
/// against the picture (left of it to begin with), its menu opens away from
/// the picture, and the stream's passing hint sits beside it.
struct LiveStageMenuButton<Panel: View>: View {
  /// The stage's size, the button's own coordinate space.
  let container: CGSize
  /// What the button keeps clear of (the notch, the home indicator).
  let insets: EdgeInsets
  /// Remembers the spot under this key.
  let storageKey: String
  let symbolName: String
  /// Drawn with a warning ring (Control is on).
  var alert = false
  /// Small red dot on the top-trailing edge (recording or unseen error).
  var badge = false
  /// Initial vertical resting fraction (0 top, 1 bottom) before the user moves it.
  var defaultY: CGFloat = 0.12
  /// The drawn picture's shape and its gap to the stage, to find the empty
  /// space beside it.
  var pictureAspect: CGFloat? = nil
  var pictureGap: CGFloat = 0
  /// A passing line drawn beside the button (only while it rests beside the
  /// picture; otherwise the viewer draws it).
  var note: String? = nil
  @Binding var isOpen: Bool
  @ViewBuilder var panel: () -> Panel

  /// The person's own spot, once they have moved it.
  @State private var stored: LiveStageButtonSpot?
  @State private var dragOffset: CGSize = .zero
  @State private var dragging = false
  /// Prevents a late `onEnded` after `cancelDrag()` (e.g. scene deactivation
  /// mid-drag) from falling through into the tap / untuck branches.
  @State private var dragCancelled = false
  @GestureState private var gestureActive = false
  @State private var awake = true
  /// Non-reactive holder so cancelling/scheduling the fade timer never
  /// invalidates SwiftUI state during a drag.
  @State private var sleepTimer = LiveStageButtonSleepTimer()
  /// Stationary coordinate space for `DragGesture` (unique per button instance
  /// so side-by-side comparison viewers cannot collide).
  @State private var stageSpace = UUID()
  @State private var panelSize: CGSize = .zero
  @State private var noteSize: CGSize = .zero
  @Environment(\.scenePhase) private var scenePhase

  private static var size: CGFloat { 46 }
  private static var margin: CGFloat { 12 }

  private var beside: CGRect? {
    LiveStageButtonSpot.besidePicture(container: container, insets: insets, aspect: pictureAspect, gap: pictureGap)
  }

  /// Beside a picture it starts on the left of it; over one, trailing at `defaultY`.
  private var spot: LiveStageButtonSpot {
    stored ?? LiveStageButtonSpot(trailing: beside == nil, y: defaultY)
  }

  /// The menu opens away from the picture when the button rests beside it,
  /// and inward from the stage's edge otherwise.
  private var opensLeft: Bool { beside == nil ? spot.trailing : !spot.trailing }

  var body: some View {
    let center = restingCenter
    ZStack(alignment: .topLeading) {
      if let note, !isOpen, !dragging {
        noteChip(note, button: center)
      }
      if isOpen {
        // A tap anywhere else puts the menu away, and goes no further: it
        // must not land on the device behind it.
        Color.black.opacity(0.001)
          .frame(width: container.width, height: container.height)
          .contentShape(Rectangle())
          .onTapGesture { setOpen(false) }
          .accessibilityHidden(true)
        panel()
          .frame(
            maxWidth: max(0, min(308, container.width - insets.leading - insets.trailing - 16)),
            maxHeight: max(180, container.height - insets.top - insets.bottom - 20)
          )
          .onGeometryChange(for: CGSize.self) { $0.size } action: { panelSize = $0 }
          .position(panelCenter(button: center))
          .transition(.scale(scale: 0.85, anchor: opensLeft ? .topTrailing : .topLeading).combined(with: .opacity))
      }
      button
        .position(center)
        .offset(dragOffset)
    }
    .frame(width: container.width, height: container.height, alignment: .topLeading)
    .coordinateSpace(.named(stageSpace))
    .animation(.spring(response: 0.3, dampingFraction: 0.82), value: isOpen)
    .animation(.easeOut(duration: 0.18), value: note)
    .onAppear {
      if let saved = UserDefaults.standard.string(forKey: storageKey),
         let restored = LiveStageButtonSpot(stored: saved) {
        stored = restored
      }
      wake()
    }
    .onChange(of: alert) { _, _ in wake() }
    .onChange(of: gestureActive) { _, active in
      guard !active else { return }
      if dragging {
        cancelDrag(markInterrupted: false)
      } else if !sleepTimer.isScheduled {
        wake()
      }
      dragCancelled = false
    }
    .onChange(of: scenePhase) { _, phase in
      if phase != .active, dragging {
        cancelDrag(markInterrupted: gestureActive)
      }
    }
    .onDisappear {
      sleepTimer.cancel()
      if dragging {
        dragging = false
        dragOffset = .zero
      }
      dragCancelled = false
    }
  }

  private var button: some View {
    Image(systemName: symbolName)
      .font(.system(size: 18, weight: .semibold))
      .foregroundStyle(alert ? ADEColor.warning : Color.white)
      .frame(width: Self.size, height: Self.size)
      .background(Color.black.opacity(0.35), in: Circle())
      .glassEffect(.regular.interactive(), in: Circle())
      .overlay {
        Circle()
          .strokeBorder(alert ? ADEColor.warning : Color.white.opacity(0.25), lineWidth: alert ? 2 : 1)
      }
      .overlay(alignment: .topTrailing) {
        if badge {
          Circle()
            .fill(ADEColor.danger)
            .frame(width: 9, height: 9)
            .overlay(Circle().strokeBorder(Color.black.opacity(0.65), lineWidth: 1.5))
            .offset(x: -2, y: 2)
        }
      }
      .shadow(color: .black.opacity(0.35), radius: 8, y: 3)
      .scaleEffect(dragging ? 1.12 : 1)
      .opacity(awake || isOpen || dragging ? 1 : (spot.tucked ? 0.58 : 0.78))
      .contentShape(Circle())
      .gesture(
        // Measure in the stationary stage coordinate space: a `.local` drag
        // on a view moved by `.position`/`.offset` feeds its own motion back
        // into `translation`, causing half-speed trailing and oscillation.
        DragGesture(minimumDistance: 0, coordinateSpace: .named(stageSpace))
          .updating($gestureActive) { _, state, _ in
            if !state { state = true }
          }
          .onChanged { value in
            guard !dragCancelled else { return }
            if dragging {
              dragOffset = value.translation
              return
            }
            holdAwake()
            if hypot(value.translation.width, value.translation.height) > 6 {
              dragging = true
              if isOpen { setOpen(false) }
              dragOffset = value.translation
            }
          }
          .onEnded { value in
            if dragCancelled {
              dragCancelled = false
              return
            }
            if dragging {
              drop(at: CGPoint(
                x: restingCenter.x + value.translation.width,
                y: restingCenter.y + value.translation.height
              ))
            } else if spot.tucked {
              // A tap on a tucked button brings it back first.
              var next = spot
              next.tucked = false
              withAnimation(.spring(response: 0.32, dampingFraction: 0.8)) { stored = next }
              save()
              wake()
            } else {
              ADEHaptics.light()
              setOpen(!isOpen)
            }
          }
      )
      .accessibilityElement()
      .accessibilityLabel("Stream controls")
      .accessibilityHint("Opens the menu: control, keyboard, placement, close. Drag to move it.")
      .accessibilityAddTraits(.isButton)
      .accessibilityAction { setOpen(!isOpen) }
      .accessibilityIdentifier("LiveStage.Menu")
  }

  /// The resting centre for the current spot.
  private var restingCenter: CGPoint {
    let half = Self.size / 2
    let top = insets.top + Self.margin + half
    let bottom = max(top, container.height - insets.bottom - Self.margin - half)
    let y = top + (bottom - top) * spot.y
    let x: CGFloat
    if spot.tucked {
      x = spot.trailing ? container.width - half * 0.35 : half * 0.35
    } else if let beside {
      x = spot.trailing ? beside.maxX + Self.margin + half : beside.minX - Self.margin - half
    } else {
      x = spot.trailing
        ? container.width - insets.trailing - Self.margin - half
        : insets.leading + Self.margin + half
    }
    return CGPoint(x: x, y: y)
  }

  private func drop(at point: CGPoint) {
    let half = Self.size / 2
    let top = insets.top + Self.margin + half
    let bottom = max(top + 1, container.height - insets.bottom - Self.margin - half)
    var next = spot
    next.trailing = point.x > (beside?.midX ?? container.width / 2)
    next.y = min(max((point.y - top) / (bottom - top), 0), 1)
    // Thrown at the edge: tuck it away.
    let edge = next.trailing ? container.width - point.x : point.x
    next.tucked = edge < half * 0.9
    withAnimation(.spring(response: 0.34, dampingFraction: 0.8)) {
      stored = next
      dragOffset = .zero
      dragging = false
    }
    ADEHaptics.light()
    save()
    wake()
  }

  private func cancelDrag(markInterrupted: Bool) {
    if markInterrupted { dragCancelled = true }
    withAnimation(.spring(response: 0.28, dampingFraction: 0.84)) {
      dragOffset = .zero
      dragging = false
    }
    wake()
  }

  private func setOpen(_ open: Bool) {
    withAnimation(.spring(response: 0.3, dampingFraction: 0.82)) { isOpen = open }
    wake()
  }

  /// Keeps the button at full strength while a touch is down without
  /// allocating or cancelling a sleep task on every drag sample.
  private func holdAwake() {
    sleepTimer.cancel()
    if !awake { withAnimation(.easeOut(duration: 0.2)) { awake = true } }
  }

  /// Full strength for a few seconds after anything happens, then faded.
  private func wake() {
    holdAwake()
    guard !dragging else { return }
    sleepTimer.schedule(after: .seconds(3)) {
      withAnimation(.easeInOut(duration: 0.6)) { awake = false }
    }
  }

  private func save() {
    UserDefaults.standard.set(spot.stored, forKey: storageKey)
  }

  /// The passing hint, on the button's outer side (under it when that side
  /// is too narrow), so it reads as the button's own line.
  private func noteChip(_ text: String, button: CGPoint) -> some View {
    let half = Self.size / 2
    let gap: CGFloat = 8
    let outerRoom = spot.trailing
      ? container.width - insets.trailing - gap - (button.x + half + gap)
      : button.x - half - gap - (insets.leading + gap)
    // One line beside the button, or under it rather than wrapped.
    let fitsBeside = outerRoom >= 270
    let width = noteSize == .zero ? CGSize(width: 200, height: 34) : noteSize
    var center: CGPoint
    if fitsBeside {
      center = CGPoint(
        x: spot.trailing ? button.x + half + gap + width.width / 2 : button.x - half - gap - width.width / 2,
        y: button.y
      )
    } else {
      center = CGPoint(x: button.x, y: button.y + half + gap + width.height / 2)
      let minX = insets.leading + gap + width.width / 2
      let maxX = container.width - insets.trailing - gap - width.width / 2
      center.x = maxX >= minX ? min(max(center.x, minX), maxX) : container.width / 2
    }
    return LiveStageHintChip(text: text, padded: false)
      .frame(maxWidth: max(140, fitsBeside ? outerRoom : container.width - insets.leading - insets.trailing - gap * 2))
      .fixedSize(horizontal: false, vertical: true)
      .onGeometryChange(for: CGSize.self) { $0.size } action: { noteSize = $0 }
      .position(center)
  }

  /// Beside the button, on the side with room, kept on the stage.
  private func panelCenter(button: CGPoint) -> CGPoint {
    let size = panelSize == .zero ? CGSize(width: 280, height: 320) : panelSize
    let gap: CGFloat = 10
    var x = opensLeft
      ? button.x - Self.size / 2 - gap - size.width / 2
      : button.x + Self.size / 2 + gap + size.width / 2
    // Too narrow beside it (an upright phone): under or over the button,
    // flush with its edge on the side the menu was opening toward.
    var y = button.y - Self.size / 2 + size.height / 2
    if x - size.width / 2 < insets.leading + 4 || x + size.width / 2 > container.width - insets.trailing - 4 {
      x = opensLeft ? button.x + Self.size / 2 - size.width / 2 : button.x - Self.size / 2 + size.width / 2
      y = button.y + Self.size / 2 + gap + size.height / 2
      if y + size.height / 2 > container.height - insets.bottom - 8 {
        y = button.y - Self.size / 2 - gap - size.height / 2
      }
    }
    let minY = insets.top + 8 + size.height / 2
    let maxY = container.height - insets.bottom - 8 - size.height / 2
    y = maxY >= minY ? min(max(y, minY), maxY) : container.height / 2
    let minX = insets.leading + 4 + size.width / 2
    let maxX = container.width - insets.trailing - 4 - size.width / 2
    x = maxX >= minX ? min(max(x, minX), maxX) : container.width / 2
    return CGPoint(x: x, y: y)
  }
}

/// Non-reactive timer handle for `LiveStageMenuButton`'s idle fade, so
/// cancelling or replacing the sleep task never invalidates SwiftUI view state.
private final class LiveStageButtonSleepTimer {
  private var task: Task<Void, Never>?

  var isScheduled: Bool { task != nil }

  deinit {
    task?.cancel()
  }

  func schedule(after delay: Duration, action: @escaping @MainActor () -> Void) {
    cancel()
    task = Task { @MainActor [weak self] in
      try? await Task.sleep(for: delay)
      guard !Task.isCancelled else { return }
      self?.task = nil
      action()
    }
  }

  func cancel() {
    task?.cancel()
    task = nil
  }
}

/// The menu the button opens: hugs its intrinsic height when it fits the
/// viewport (so it anchors tightly right beside the `⋯` trigger), and falls
/// back to vertical scrolling only when the container is shorter than the menu.
struct LiveStageMenuPanel<Content: View>: View {
  @ViewBuilder var content: () -> Content

  private var stackContent: some View {
    VStack(alignment: .leading, spacing: 4) {
      content()
    }
    .padding(10)
  }

  var body: some View {
    ViewThatFits(in: .vertical) {
      stackContent
      ScrollView(.vertical, showsIndicators: false) {
        stackContent
      }
      .scrollBounceBehavior(.basedOnSize)
    }
    .frame(maxWidth: 296)
    .background(Color(white: 0.09).opacity(0.90), in: RoundedRectangle(cornerRadius: 20, style: .continuous))
    .glassEffect(.regular, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
    .overlay {
      RoundedRectangle(cornerRadius: 20, style: .continuous)
        .strokeBorder(Color.white.opacity(0.14), lineWidth: 1)
    }
    .environment(\.colorScheme, .dark)
    .shadow(color: .black.opacity(0.32), radius: 14, y: 6)
  }
}

/// One row of the menu: a symbol, a title, and an optional trailing detail.
struct LiveStageMenuRow: View {
  let title: String
  let systemImage: String
  var detail: String?
  var tint: Color = .white
  var isOn = false
  var disabled = false
  let action: () -> Void

  var body: some View {
    Button {
      ADEHaptics.light()
      action()
    } label: {
      LiveStageMenuRowLabel(title: title, systemImage: systemImage, detail: detail, tint: tint, isOn: isOn)
    }
    .buttonStyle(.plain)
    .disabled(disabled)
    .opacity(disabled ? 0.4 : 1)
    .accessibilityAddTraits(isOn ? .isSelected : [])
  }
}

struct LiveStageMenuRowLabel: View {
  let title: String
  let systemImage: String
  var detail: String?
  var tint: Color = .white
  var isOn = false

  var body: some View {
    HStack(spacing: 12) {
      Image(systemName: systemImage)
        .font(.system(size: 15, weight: .semibold))
        .foregroundStyle(tint)
        .frame(width: 22)
      Text(title)
        .font(.subheadline.weight(.medium))
        .foregroundStyle(tint == .white ? Color.white : tint)
        .lineLimit(1)
      Spacer(minLength: 6)
      if let detail {
        Text(detail)
          .font(.footnote)
          .foregroundStyle(.white.opacity(0.55))
          .lineLimit(1)
      }
      if isOn {
        Image(systemName: "checkmark")
          .font(.system(size: 13, weight: .bold))
          .foregroundStyle(ADEColor.accent)
      }
    }
    .padding(.horizontal, 10)
    .frame(minHeight: 42)
    .contentShape(Rectangle())
  }
}

/// A row of small square buttons inside the menu (Home, keyboard…).
struct LiveStageMenuTile: View {
  let title: String
  let systemImage: String
  var isOn = false
  var disabled = false
  let action: () -> Void

  var body: some View {
    Button {
      ADEHaptics.light()
      action()
    } label: {
      LiveStageMenuTileLabel(title: title, systemImage: systemImage, isOn: isOn)
    }
    .buttonStyle(.plain)
    .disabled(disabled)
    .opacity(disabled ? 0.4 : 1)
    .accessibilityLabel(title)
    .accessibilityAddTraits(isOn ? .isSelected : [])
  }
}

struct LiveStageMenuTileLabel: View {
  let title: String
  let systemImage: String
  var isOn = false

  var body: some View {
    VStack(spacing: 4) {
      Image(systemName: systemImage)
        .font(.system(size: 16, weight: .semibold))
        .frame(height: 20)
      Text(title)
        .font(.system(size: 10, weight: .medium))
        .lineLimit(1)
        .minimumScaleFactor(0.8)
    }
    .foregroundStyle(isOn ? Color.black : Color.white)
    .frame(maxWidth: .infinity)
    .frame(height: 54)
    .background(isOn ? Color.white.opacity(0.9) : Color.white.opacity(0.1), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    .contentShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
  }
}

/// Shared high-contrast informational card shown inside device stream controls
/// when control is unavailable (e.g., watching another lane's simulator/emulator)
/// instead of a dim, unreadable disabled action row.
struct LiveStageWatchOnlyNotice: View {
  let blocker: String

  var body: some View {
    HStack(alignment: .top, spacing: 10) {
      Image(systemName: "eye.fill")
        .font(.system(size: 13, weight: .semibold))
        .foregroundStyle(.white.opacity(0.62))
        .frame(width: 22)
        .padding(.top, 2)
      VStack(alignment: .leading, spacing: 2) {
        Text("Watching only")
          .font(.subheadline.weight(.medium))
          .foregroundStyle(.white.opacity(0.82))
        Text(blocker)
          .font(.caption)
          .foregroundStyle(.white.opacity(0.62))
          .fixedSize(horizontal: false, vertical: true)
      }
      Spacer(minLength: 0)
    }
    .padding(.horizontal, 10)
    .padding(.vertical, 8)
    .background(Color.white.opacity(0.06), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
  }
}

/// The ring that fills under a finger held on the picture to take control.
struct LiveStageHoldRing: View {
  let progress: CGFloat

  var body: some View {
    ZStack {
      Circle()
        .fill(Color.black.opacity(0.35))
      Circle()
        .stroke(Color.white.opacity(0.25), lineWidth: 4)
      Circle()
        .trim(from: 0, to: progress)
        .stroke(ADEColor.warning, style: StrokeStyle(lineWidth: 4, lineCap: .round))
        .rotationEffect(.degrees(-90))
      Image(systemName: "hand.point.up.left.fill")
        .font(.system(size: 20, weight: .semibold))
        .foregroundStyle(.white)
    }
    .frame(width: 72, height: 72)
    .allowsHitTesting(false)
  }
}

/// One passing line over a live stream ("Controlling…", "Control ended."),
/// near the bottom of the stage. Never takes a touch.
struct LiveStageHintChip: View {
  let text: String
  /// Kept off the stage's sides (false: the caller places it).
  var padded = true

  var body: some View {
    Text(text)
      .font(.caption.weight(.semibold))
      .foregroundStyle(.white)
      .multilineTextAlignment(.center)
      .lineLimit(2)
      .truncationMode(.tail)
      .padding(.horizontal, 14)
      .padding(.vertical, 7)
      .background(Color(white: 0.14).opacity(0.94), in: Capsule())
      .overlay(Capsule().strokeBorder(Color.white.opacity(0.14), lineWidth: 1))
      .frame(maxWidth: 280)
      .padding(.horizontal, padded ? 16 : 0)
      .transition(.opacity)
      .allowsHitTesting(false)
  }
}

/// The menu's first lines: what is on stage and who drives it.
struct LiveStageMenuHeader: View {
  let title: String
  let detail: String
  var recording = false

  var body: some View {
    VStack(alignment: .leading, spacing: 2) {
      HStack(spacing: 6) {
        Text(title)
          .font(.subheadline.weight(.semibold))
          .foregroundStyle(.white)
          .lineLimit(1)
        if recording {
          Image(systemName: "record.circle")
            .font(.system(size: 12, weight: .semibold))
            .foregroundStyle(ADEColor.danger)
            .accessibilityLabel("Recording")
        }
      }
      Text(detail)
        .font(.caption)
        .foregroundStyle(.white.opacity(0.6))
        .lineLimit(2)
    }
    .padding(.horizontal, 10)
    .padding(.top, 4)
    .padding(.bottom, 6)
  }
}

/// Where the stream sits on this display: beside the chat, above it, or the
/// whole screen, remembered for the way the phone is held or folded. Displays
/// the ACTUAL effective presentation (never claims "Beside the chat" while
/// full screen) and docks seamlessly into the owning chat pane when switching
/// from Full screen to Beside or Above.
struct LiveStagePlacementMenu: View {
  let context: LiveStageContext
  let onPick: () -> Void
  @ObservedObject private var placements = LiveStagePlacements.shared
  @Environment(\.liveStagePresentation) private var presentation
  @Environment(\.liveStageCanDock) private var canDock

  private var availableChoices: [LiveStageArrangement] {
    if canDock { return context.choices }
    return [.fullScreen]
  }

  var body: some View {
    let preferred = placements.arrangement(for: context)
    let current = presentation.effectiveArrangement(fallback: preferred)
    if availableChoices.count > 1 {
      ADEMenu {
        ForEach(availableChoices) { choice in
          Button {
            onPick()
            withAnimation(.spring(response: 0.42, dampingFraction: 0.86)) {
              LiveStage.shared.setPlacement(choice, for: context)
            }
          } label: {
            if choice == current {
              Label(choice.title, systemImage: "checkmark")
            } else {
              Label(choice.title, systemImage: choice.symbolName)
            }
          }
        }
      } label: {
        LiveStageMenuRowLabel(title: "Placement", systemImage: current.symbolName, detail: current.title)
      }
      .accessibilityIdentifier("LiveStage.Placement")
    }
  }
}

// MARK: - Unified 6-Slot Floating Orb Menu

/// Status dot tint in the Floating Orb menu header.
enum LiveStageOrbStatusTone: Equatable {
  case live
  case controlling
  case attention
  case neutral

  var color: Color {
    switch self {
    case .live: return ADEColor.success
    case .controlling: return ADEColor.warning
    case .attention: return ADEColor.danger
    case .neutral: return Color.white.opacity(0.45)
    }
  }
}

/// Slot 2 of `LiveStageOrbMenu`: the single unmistakable primary CTA
/// (`Take over` / `Stop control` / `Return to agent` / `Start` / `Reconnect` /
/// `Keep on`, or an inline watch-only notice).
enum LiveStageOrbHero {
  case primary(
    title: String,
    symbol: String,
    tint: Color = ADEColor.accentBright,
    busy: Bool = false,
    disabled: Bool = false,
    identifier: String? = nil,
    hint: String = "",
    action: () -> Void
  )
  case controlling(
    title: String,
    symbol: String,
    busy: Bool = false,
    identifier: String? = nil,
    hint: String = "",
    action: () -> Void
  )
  case notice(String)
  case none
}

/// One primary action tile in Slot 4 of `LiveStageOrbMenu`.
struct LiveStageOrbTile: Identifiable {
  let id: String
  let title: String
  let systemImage: String
  var isOn = false
  var busy = false
  var dimmed = false
  var tint: Color = .white
  var dismissesMenu = true
  var identifier: String? = nil
  var hint: String = ""
  let action: () -> Void
}

/// Slot 3 of `LiveStageOrbMenu`: 1-tap `Beside · Above · Full` segmented pill,
/// always visible on Duo inner displays and iPads (never buried in More).
struct LiveStagePlacementStrip: View {
  let context: LiveStageContext
  let onPick: () -> Void
  @ObservedObject private var placements = LiveStagePlacements.shared
  @Environment(\.liveStagePresentation) private var presentation
  @Environment(\.liveStageCanDock) private var canDock
  @Environment(\.liveStageClose) private var stageClose
  @Environment(\.liveComparing) private var comparing

  private var choices: [LiveStageArrangement] {
    guard stageClose != nil, !comparing, canDock, context.choices.count > 1 else { return [] }
    return context.choices
  }

  var body: some View {
    if !choices.isEmpty {
      let preferred = placements.arrangement(for: context)
      let current = presentation.effectiveArrangement(fallback: preferred)
      HStack(spacing: 3) {
        ForEach(choices) { choice in
          let selected = choice == current
          Button {
            ADEHaptics.light()
            onPick()
            withAnimation(.spring(response: 0.42, dampingFraction: 0.86)) {
              LiveStage.shared.setPlacement(choice, for: context)
            }
          } label: {
            HStack(spacing: 4) {
              Image(systemName: choice.symbolName)
                .font(.system(size: 11, weight: .semibold))
              Text(choice.shortTitle)
                .font(.caption.weight(.semibold))
                .lineLimit(1)
            }
            .foregroundStyle(selected ? Color.white : Color.white.opacity(0.64))
            .frame(maxWidth: .infinity, minHeight: 34)
            .background(
              selected ? Color.white.opacity(0.18) : Color.clear,
              in: RoundedRectangle(cornerRadius: 9, style: .continuous)
            )
            .contentShape(RoundedRectangle(cornerRadius: 9, style: .continuous))
          }
          .buttonStyle(.plain)
          .accessibilityLabel(choice.title)
          .accessibilityAddTraits(selected ? .isSelected : [])
          .accessibilityIdentifier("LiveStage.Placement.\(choice.rawValue)")
        }
      }
      .padding(3)
      .background(Color.white.opacity(0.07), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
      .overlay {
        RoundedRectangle(cornerRadius: 12, style: .continuous)
          .strokeBorder(Color.white.opacity(0.10), lineWidth: 1)
      }
      .accessibilityElement(children: .contain)
      .accessibilityLabel("Placement")
      .accessibilityIdentifier("LiveStage.Placement")
    }
  }
}

/// Cohesive rounded row label for Slot 5 context pickers (`Fold pose`, `Source`,
/// `Display mode`, `Displays`, `Window`, `Page size`) and Slot 6 (`More`).
struct LiveStageOrbRowLabel: View {
  let title: String
  let systemImage: String
  var detail: String? = nil
  var tint: Color = .white
  var chevron: String = "chevron.up.chevron.down"
  var badge = false

  var body: some View {
    HStack(spacing: 9) {
      Image(systemName: systemImage)
        .font(.system(size: 13.5, weight: .semibold))
        .foregroundStyle(tint)
        .frame(width: 20)
      Text(title)
        .font(.subheadline.weight(.medium))
        .foregroundStyle(tint == .white ? Color.white : tint)
        .lineLimit(1)
      Spacer(minLength: 6)
      if let detail, !detail.isEmpty {
        Text(detail)
          .font(.caption.weight(.medium))
          .foregroundStyle(.white.opacity(0.58))
          .lineLimit(1)
      }
      if badge {
        Circle()
          .fill(ADEColor.danger)
          .frame(width: 7, height: 7)
      }
      if !chevron.isEmpty {
        Image(systemName: chevron)
          .font(.system(size: 10.5, weight: .semibold))
          .foregroundStyle(.white.opacity(0.45))
      }
    }
    .padding(.horizontal, 11)
    .frame(minHeight: 40)
    .background(Color.white.opacity(0.06), in: RoundedRectangle(cornerRadius: 11, style: .continuous))
    .overlay {
      RoundedRectangle(cornerRadius: 11, style: .continuous)
        .strokeBorder(Color.white.opacity(0.10), lineWidth: 1)
    }
    .contentShape(RoundedRectangle(cornerRadius: 11, style: .continuous))
  }
}

/// Isolated 4 Hz telemetry leaf for Slot 1's subtitle so live fps/ms updates
/// inside the open orb card never invalidate the parent viewer body.
private struct LiveStageOrbSpeedSubtitle: View {
  let base: String
  @ObservedObject var store: AppleStreamSpeedStore
  let isStreaming: Bool

  var body: some View {
    let text: String = {
      guard isStreaming else { return base }
      var parts = [base]
      if let fps = store.speed.fps { parts.append("\(fps) fps") }
      if let rtt = store.speed.rttMs { parts.append("\(Int(rtt.rounded())) ms") }
      return parts.joined(separator: " · ")
    }()
    Text(text)
      .font(.caption)
      .foregroundStyle(.white.opacity(0.64))
      .lineLimit(1)
      .truncationMode(.tail)
  }
}

/// The unified 6-slot Floating Orb menu card shared across all live streams:
/// 1. Header (real target name, status dot + subtitle, top-right × Close)
/// 2. Hero CTA (`Take over` / `Stop control` / `Start` / `Reconnect` / `Keep on`)
/// 3. Always-on Placement segmented strip (`Beside · Above · Full`)
/// 4. 3–4 Contextual Primary Action Tiles
/// 5. 0–2 Active Context Rows (native iOS stacked `ADEMenu` pickers)
/// 6. Native iOS stacked `More` menu (and/or optional footer action)
struct LiveStageOrbMenu<ContextRows: View, MoreMenu: View, Footer: View>: View {
  let title: String
  let subtitle: String
  var statusTone: LiveStageOrbStatusTone = .live
  var recording = false
  var speedStore: AppleStreamSpeedStore? = nil
  var isStreaming = false
  let hero: LiveStageOrbHero
  var statusHint: String? = nil
  let placementContext: LiveStageContext
  let tiles: [LiveStageOrbTile]
  var hasMoreBadge = false
  var showsMore = true
  let closeID: String
  let closeLabel: String
  let onDismiss: () -> Void
  let onClose: () -> Void
  @ViewBuilder let contextRows: () -> ContextRows
  @ViewBuilder let more: () -> MoreMenu
  @ViewBuilder let footer: () -> Footer

  init(
    title: String,
    subtitle: String,
    statusTone: LiveStageOrbStatusTone = .live,
    recording: Bool = false,
    speedStore: AppleStreamSpeedStore? = nil,
    isStreaming: Bool = false,
    hero: LiveStageOrbHero,
    statusHint: String? = nil,
    placementContext: LiveStageContext,
    tiles: [LiveStageOrbTile],
    hasMoreBadge: Bool = false,
    showsMore: Bool = true,
    closeID: String,
    closeLabel: String = "Exit viewer",
    onDismiss: @escaping () -> Void,
    onClose: @escaping () -> Void,
    @ViewBuilder contextRows: @escaping () -> ContextRows,
    @ViewBuilder more: @escaping () -> MoreMenu,
    @ViewBuilder footer: @escaping () -> Footer = { EmptyView() }
  ) {
    self.title = title
    self.subtitle = subtitle
    self.statusTone = statusTone
    self.recording = recording
    self.speedStore = speedStore
    self.isStreaming = isStreaming
    self.hero = hero
    self.statusHint = statusHint
    self.placementContext = placementContext
    self.tiles = tiles
    self.hasMoreBadge = hasMoreBadge
    self.showsMore = showsMore
    self.closeID = closeID
    self.closeLabel = closeLabel
    self.onDismiss = onDismiss
    self.onClose = onClose
    self.contextRows = contextRows
    self.more = more
    self.footer = footer
  }

  var body: some View {
    LiveStageMenuPanel {
      VStack(alignment: .leading, spacing: 9) {
        headerSlot
        heroSlot
        if let statusHint, !statusHint.isEmpty {
          Text(statusHint)
            .font(.caption2.weight(.medium))
            .foregroundStyle(.white.opacity(0.84))
            .lineLimit(2)
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color.white.opacity(0.08), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        }
        LiveStagePlacementStrip(context: placementContext, onPick: onDismiss)
        if !tiles.isEmpty {
          tilesSlot
        }
        contextRows()
        if showsMore {
          ADEMenu {
            more()
          } label: {
            LiveStageOrbRowLabel(
              title: "More",
              systemImage: "ellipsis",
              tint: .white.opacity(0.86),
              chevron: "chevron.right",
              badge: recording || hasMoreBadge
            )
          }
          .menuOrder(.fixed)
          .accessibilityLabel("More")
          .accessibilityIdentifier("LiveStage.Orb.More")
        }
        footer()
        Divider()
          .overlay(Color.white.opacity(0.10))
          .padding(.vertical, 1)
        exitSlot
      }
      .padding(2)
    }
  }

  private var headerSlot: some View {
    VStack(alignment: .leading, spacing: 2) {
      HStack(spacing: 6) {
        Text(title)
          .font(.subheadline.weight(.semibold))
          .foregroundStyle(.white)
          .lineLimit(1)
        if recording {
          Image(systemName: "record.circle")
            .font(.system(size: 11.5, weight: .semibold))
            .foregroundStyle(ADEColor.danger)
            .accessibilityLabel("Recording")
        }
      }
      HStack(spacing: 5) {
        Circle()
          .fill(recording ? ADEColor.danger : statusTone.color)
          .frame(width: 6, height: 6)
        if let speedStore {
          LiveStageOrbSpeedSubtitle(base: subtitle, store: speedStore, isStreaming: isStreaming)
        } else {
          Text(subtitle)
            .font(.caption)
            .foregroundStyle(.white.opacity(0.64))
            .lineLimit(1)
            .truncationMode(.tail)
        }
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .padding(.horizontal, 4)
    .padding(.top, 2)
  }

  private var exitSlot: some View {
    Button {
      ADEHaptics.light()
      onDismiss()
      onClose()
    } label: {
      HStack(spacing: 8) {
        Image(systemName: "rectangle.portrait.and.arrow.right")
          .font(.system(size: 13.5, weight: .semibold))
          .frame(width: 18)
        Text(closeLabel)
          .font(.subheadline.weight(.semibold))
          .lineLimit(1)
        Spacer(minLength: 4)
      }
      .foregroundStyle(ADEColor.danger)
      .padding(.horizontal, 12)
      .frame(maxWidth: .infinity, minHeight: 40)
      .background(ADEColor.danger.opacity(0.12), in: RoundedRectangle(cornerRadius: 11, style: .continuous))
      .overlay {
        RoundedRectangle(cornerRadius: 11, style: .continuous)
          .strokeBorder(ADEColor.danger.opacity(0.24), lineWidth: 1)
      }
      .contentShape(RoundedRectangle(cornerRadius: 11, style: .continuous))
    }
    .buttonStyle(.plain)
    .accessibilityLabel(closeLabel)
    .accessibilityIdentifier(closeID)
  }

  @ViewBuilder
  private var heroSlot: some View {
    switch hero {
    case .primary(let title, let symbol, let tint, let busy, let disabled, let identifier, let hint, let action):
      Button {
        ADEHaptics.light()
        onDismiss()
        action()
      } label: {
        HStack(spacing: 7) {
          if busy {
            ProgressView().controlSize(.small).tint(.black)
          } else {
            Image(systemName: symbol).font(.system(size: 13.5, weight: .semibold))
          }
          Text(title)
            .font(.subheadline.weight(.semibold))
            .lineLimit(1)
        }
        .foregroundStyle(.black)
        .frame(maxWidth: .infinity, minHeight: 42)
        .background(tint, in: Capsule())
      }
      .buttonStyle(.plain)
      .disabled(busy || disabled)
      .opacity(disabled ? 0.42 : 1)
      .accessibilityLabel(title)
      .accessibilityHint(hint)
      .accessibilityIdentifier(identifier ?? "LiveStage.Orb.Hero")

    case .controlling(let title, let symbol, let busy, let identifier, let hint, let action):
      Button {
        ADEHaptics.light()
        onDismiss()
        action()
      } label: {
        HStack(spacing: 7) {
          if busy {
            ProgressView().controlSize(.small).tint(ADEColor.warning)
          } else {
            Image(systemName: symbol).font(.system(size: 13.5, weight: .semibold))
          }
          Text(title)
            .font(.subheadline.weight(.semibold))
            .lineLimit(1)
        }
        .foregroundStyle(ADEColor.warning)
        .frame(maxWidth: .infinity, minHeight: 42)
        .background(ADEColor.warning.opacity(0.18), in: Capsule())
        .overlay {
          Capsule().strokeBorder(ADEColor.warning.opacity(0.58), lineWidth: 1.4)
        }
      }
      .buttonStyle(.plain)
      .disabled(busy)
      .accessibilityLabel(title)
      .accessibilityHint(hint)
      .accessibilityIdentifier(identifier ?? "LiveStage.Orb.StopControl")

    case .notice(let blocker):
      LiveStageWatchOnlyNotice(blocker: blocker)

    case .none:
      EmptyView()
    }
  }

  private var tilesSlot: some View {
    HStack(spacing: 6) {
      ForEach(tiles) { tile in
        Button {
          ADEHaptics.light()
          if tile.dismissesMenu { onDismiss() }
          tile.action()
        } label: {
          VStack(spacing: 4) {
            if tile.busy {
              ProgressView()
                .controlSize(.small)
                .tint(tile.isOn ? .black : .white)
                .frame(height: 18)
            } else {
              Image(systemName: tile.systemImage)
                .font(.system(size: 15, weight: .semibold))
                .frame(height: 18)
            }
            Text(tile.title)
              .font(.system(size: 10.5, weight: .semibold))
              .lineLimit(1)
              .minimumScaleFactor(0.75)
          }
          .foregroundStyle(tile.isOn ? Color.black : tile.tint)
          .frame(maxWidth: .infinity)
          .frame(height: 54)
          .background(
            tile.isOn ? Color.white.opacity(0.92) : Color.white.opacity(0.09),
            in: RoundedRectangle(cornerRadius: 12, style: .continuous)
          )
          .overlay {
            if !tile.isOn {
              RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(Color.white.opacity(0.09), lineWidth: 1)
            }
          }
          .contentShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        }
        .buttonStyle(.plain)
        .disabled(tile.busy)
        .opacity(tile.dimmed ? 0.38 : 1)
        .accessibilityLabel(tile.title)
        .accessibilityHint(tile.hint)
        .accessibilityAddTraits(tile.isOn ? .isSelected : [])
        .accessibilityIdentifier(tile.identifier ?? "LiveStage.Orb.Tile.\(tile.id)")
      }
    }
  }
}

/// The stage's backdrop in the app's own colours (the viewer above it is
/// drawn dark).
private struct LiveStageTransparentBackdropKey: EnvironmentKey {
  static let defaultValue = false
}

private struct LiveStageEmbeddedInDrawerKey: EnvironmentKey {
  static let defaultValue = false
}

extension EnvironmentValues {
  /// True when a viewer is embedded inside the Work Tools Drawer so the
  /// drawer's own violet-indigo mesh backdrop shows cleanly around the device
  /// instead of black letterbox bars.
  var liveStageTransparentBackdrop: Bool {
    get { self[LiveStageTransparentBackdropKey.self] }
    set { self[LiveStageTransparentBackdropKey.self] = newValue }
  }

  /// True when a viewer is embedded inside `WorkUnifiedToolsDrawer`, which
  /// already renders its own `WorkDeviceSourceBar` with live callbacks above
  /// the viewport (hides duplicate LiveStage-only source controls).
  var liveStageEmbeddedInDrawer: Bool {
    get { self[LiveStageEmbeddedInDrawerKey.self] }
    set { self[LiveStageEmbeddedInDrawerKey.self] = newValue }
  }
}

struct LiveStageBackdrop: View {
  let presentation: LiveStagePresentation
  @Environment(\.liveStageHostColorScheme) private var hostScheme
  @Environment(\.liveStageTransparentBackdrop) private var transparentBackdrop
  @Environment(\.colorScheme) private var scheme

  var body: some View {
    if transparentBackdrop {
      Color.clear
    } else {
      presentation.backdrop
        .environment(\.colorScheme, presentation.isPane ? (hostScheme ?? scheme) : scheme)
    }
  }
}

// MARK: - A device viewer's finger

/// What a device viewer's touch rules need of its model: the simulator's and
/// the emulator's both fit.
@MainActor
protocol LiveStageControlModel: AnyObject {
  var mode: AppleDeviceViewerMode { get }
  /// Why Control cannot be offered, or nil when it can.
  var controlBlocker: String? { get }
  func beginControl()
  func clearNotice()
}

extension AppleDeviceViewerModel: LiveStageControlModel {}
extension AndroidDeviceViewerModel: LiveStageControlModel {}

/// Where a finger touched the picture, drawn for a moment so the person sees
/// the touch land before the device's frame comes back.
struct AppleTouchMark: Identifiable, Equatable {
  let id = UUID()
  let location: CGPoint
}

enum LiveStageHintHaptic { case warning }

/// A device viewer's finger bookkeeping that nothing draws. A reference held
/// in `@State`, so a finger moving over the picture never re-runs the body.
final class LiveStageTouchTracker {
  var hintTask: Task<Void, Never>?
  var holdTask: Task<Void, Never>?
  /// The hold took control: the finger's lift is not a touch on the device.
  var holdFired = false
  var holdCancelled = false
  /// The gesture on the device while controlling.
  var gesture: AppleDeviceGesture?
  /// A touch that started off the picture: ignored until it lifts.
  var gestureIgnored = false

  func resetHold() {
    holdTask?.cancel()
    holdTask = nil
    holdFired = false
    holdCancelled = false
  }

  func cancelTasks() {
    hintTask?.cancel()
    resetHold()
  }
}

/// A device viewer's touch rules while watching, shared by the simulator and
/// the emulator: a tap opens the menu, holding the picture fills a ring and
/// takes control, a moved finger is nothing. Also the passing hint and the
/// touch marks.
///
/// Built per use from the viewer's own `@State` (each value its own state,
/// so each change keeps its own animation) and its tracker.
@MainActor
struct LiveStageTouch {
  @Binding var hint: String?
  /// A finger held on the picture while watching, filling toward Control.
  @Binding var holdLocation: CGPoint?
  @Binding var holdProgress: CGFloat
  @Binding var touchMarks: [AppleTouchMark]
  @Binding var menuOpen: Bool
  let tracker: LiveStageTouchTracker
  let model: any LiveStageControlModel

  /// Long enough that a thumb resting on the picture does not take control.
  static let holdToControl: Double = 0.6
  /// How long a finger rests before the ring shows: a tap never flashes it.
  static let holdRingDelay: Double = 0.15

  /// A finger on the picture while watching: held still, it takes control
  /// after `holdToControl`; moved, it is nothing.
  func watchingChanged(_ value: DragGesture.Value) {
    let travel = hypot(value.translation.width, value.translation.height)
    if tracker.holdTask == nil, !tracker.holdCancelled {
      guard model.controlBlocker == nil else {
        tracker.holdCancelled = true
        return
      }
      let location = value.startLocation
      tracker.holdTask = Task { @MainActor in
        try? await Task.sleep(for: .seconds(Self.holdRingDelay))
        guard !Task.isCancelled else { return }
        ADEHaptics.light()
        holdProgress = 0
        withAnimation(.easeOut(duration: 0.12)) { holdLocation = location }
        withAnimation(.linear(duration: Self.holdToControl - Self.holdRingDelay)) { holdProgress = 1 }
        try? await Task.sleep(for: .seconds(Self.holdToControl - Self.holdRingDelay))
        guard !Task.isCancelled else { return }
        tracker.holdFired = true
        withAnimation(.easeOut(duration: 0.15)) { holdLocation = nil }
        takeControl()
      }
    } else if travel > 20, !tracker.holdCancelled {
      cancelHold()
    }
  }

  func watchingEnded(_ value: DragGesture.Value) {
    let travel = hypot(value.translation.width, value.translation.height)
    let wasCancelled = tracker.holdCancelled
    let ringShown = holdLocation != nil
    cancelHold()
    tracker.holdCancelled = false
    guard travel < 12, !wasCancelled || model.controlBlocker != nil else { return }
    // Let go while the ring was filling: they meant to take control.
    if ringShown {
      flashHint("Hold a little longer to take over", haptic: nil)
      return
    }
    // A tap: the menu, which also says why Control is unavailable.
    ADEHaptics.light()
    withAnimation(.spring(response: 0.3, dampingFraction: 0.82)) { menuOpen.toggle() }
  }

  /// The finger that took control lifts: true when this lift was it, which
  /// is not a touch on the device.
  func liftAfterHold() -> Bool {
    guard tracker.holdFired else { return false }
    tracker.holdFired = false
    tracker.holdCancelled = false
    return true
  }

  func cancelHold() {
    tracker.holdTask?.cancel()
    tracker.holdTask = nil
    tracker.holdCancelled = true
    if holdLocation != nil {
      withAnimation(.easeOut(duration: 0.15)) {
        holdLocation = nil
        holdProgress = 0
      }
    }
  }

  func takeControl() {
    guard model.mode != .controlling else { return }
    if let blocker = model.controlBlocker {
      flashHint(blocker, haptic: .warning)
      return
    }
    ADEHaptics.success()
    model.beginControl()
    if model.mode == .controlling {
      menuOpen = false
      flashHint("You have control. Tap the orange orb to stop.", haptic: nil)
    }
  }

  func addTouchMark(at location: CGPoint) {
    let mark = AppleTouchMark(location: location)
    withAnimation(.easeOut(duration: 0.12)) { touchMarks.append(mark) }
    Task { @MainActor in
      try? await Task.sleep(for: .milliseconds(380))
      withAnimation(.easeOut(duration: 0.2)) { touchMarks.removeAll { $0.id == mark.id } }
    }
  }

  /// One line at a time, restarted on each call rather than queued, so
  /// hammering the screen does not stack timers.
  func flashHint(_ text: String, haptic: LiveStageHintHaptic?, seconds: Double = 2) {
    if haptic == .warning { ADEHaptics.warning() }
    hint = text
    tracker.hintTask?.cancel()
    tracker.hintTask = Task { @MainActor in
      try? await Task.sleep(for: .seconds(seconds))
      guard !Task.isCancelled else { return }
      hint = nil
      model.clearNotice()
    }
  }
}

// MARK: - A device viewer's overlays

/// Isolated observer leaf for `AppleStreamSpeedStore`, so 4 Hz telemetry ticks
/// re-render ONLY this tiny capsule and never the parent device viewer body.
struct LiveStageSpeedOverlay: View {
  @ObservedObject var store: AppleStreamSpeedStore

  var body: some View {
    LiveStageSpeedReadout(speed: store.speed)
  }
}

/// The speed readout's one line: frames, bitrate, round trip, tap to screen.
struct LiveStageSpeedReadout: View {
  let speed: AppleViewerSpeed

  var body: some View {
    HStack(spacing: 12) {
      speedCell("fps", speed.fps.map { "\($0)" })
      speedCell("video", speed.kbps.map { appleStreamBitrateLabel(kbps: $0) })
      speedCell("round trip", speed.rttMs.map { "\(Int($0.rounded())) ms" })
      speedCell("tap → screen", speed.tapToFrameMs.map { "\(Int($0.rounded())) ms" })
      if let skipped = speed.skipped, skipped > 0 {
        speedCell("skipped", "\(skipped)")
      }
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 6)
    .background(.black.opacity(0.6), in: Capsule())
    .allowsHitTesting(false)
    .accessibilityElement(children: .combine)
  }

  private func speedCell(_ label: String, _ value: String?) -> some View {
    VStack(spacing: 1) {
      Text(value ?? "–")
        .font(.caption.monospacedDigit().weight(.semibold))
        .foregroundStyle(.white)
      Text(label)
        .font(.system(size: 9))
        .foregroundStyle(.white.opacity(0.6))
    }
  }
}

/// The stream's status while it is not live, with Reconnect when that can
/// help. `detail` goes under the sentence.
struct LiveStageStatusCard<Detail: View>: View {
  let message: String
  let health: AppleStreamHealth
  let onReconnect: () -> Void
  @ViewBuilder var detail: () -> Detail

  var body: some View {
    VStack(spacing: 12) {
      if health.phase == .connecting || health.phase == .requestingTicket
        || health.phase == .reconnecting {
        ProgressView().tint(.white)
      }
      Text(message)
        .font(.footnote)
        .foregroundStyle(.white.opacity(0.85))
        .multilineTextAlignment(.center)
        .padding(.horizontal, 32)
      detail()
      if health.offersReconnect {
        Button {
          ADEHaptics.light()
          onReconnect()
        } label: {
          Text("Reconnect")
            .font(.footnote.weight(.semibold))
            .foregroundStyle(.white)
            .padding(.horizontal, 18)
            .padding(.vertical, 9)
            .background(Color.white.opacity(0.16), in: Capsule())
        }
        .buttonStyle(.plain)
      }
    }
    .padding(.vertical, 18)
    .background(.black.opacity(0.55), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
    .padding(.horizontal, 24)
  }
}

/// The bar a device viewer types through while controlling: the field, then
/// Return and Hide.
struct LiveStageKeyboardBar: View {
  let placeholder: LocalizedStringKey
  @Binding var text: String
  /// The bar is up (the viewer's own switch).
  @Binding var shown: Bool
  let focused: FocusState<Bool>.Binding
  let onType: (String) -> Void

  var body: some View {
    HStack(spacing: 8) {
      TextField(placeholder, text: $text)
        .textInputAutocapitalization(.never)
        .autocorrectionDisabled()
        .focused(focused)
        .submitLabel(.send)
        .onSubmit {
          onType(text)
          text = ""
          focused.wrappedValue = true
        }
        .padding(.horizontal, 14)
        .frame(minHeight: 42)
        .background(Color.white.opacity(0.12), in: Capsule())
        .foregroundStyle(.white)
      LiveStageRoundButton(systemName: "return", label: "Return") {
        onType("\n")
      }
      LiveStageRoundButton(systemName: "keyboard.chevron.compact.down", label: "Hide keyboard") {
        hide()
      }
    }
    .padding(.horizontal, 14)
    .frame(maxWidth: 560)
    .frame(maxWidth: .infinity)
  }

  private func hide() {
    focused.wrappedValue = false
    shown = false
  }
}

/// A round glass button on the keyboard bar.
struct LiveStageRoundButton: View {
  let systemName: String
  let label: String
  let action: () -> Void

  var body: some View {
    Button {
      ADEHaptics.light()
      action()
    } label: {
      Image(systemName: systemName)
        .font(.system(size: 15, weight: .semibold))
        .foregroundStyle(.white)
        .frame(width: 42, height: 42)
        .background(Color.white.opacity(0.12), in: Circle())
    }
    .buttonStyle(.plain)
    .accessibilityLabel(label)
  }
}

// MARK: - Still watching

extension View {
  /// Keeps the lane's DAEX Cloud computer awake while a person actively
  /// interacts with its live screen here: once a minute, only when the screen
  /// saw a real touch within the last 2.5 minutes (150 s), matching desktop/web.
  func notesLaneWatching(laneId: String, tool: String, using syncService: SyncService) -> some View {
    modifier(LaneWatchNote(laneId: laneId, tool: tool, syncService: syncService))
  }
}

private struct LaneWatchNote: ViewModifier {
  let laneId: String
  let tool: String
  let syncService: SyncService
  @State private var touches = LaneWatchTouches()

  func body(content: Content) -> some View {
    content
      .background(LaneWatchTouchReader(touches: touches).accessibilityHidden(true))
      .task(id: laneId) {
        touches.last = Date()
        while !Task.isCancelled {
          if Date().timeIntervalSince(touches.last) < 150 {
            await syncService.noteLaneWatching(laneId: laneId, tool: tool)
          }
          try? await Task.sleep(for: .seconds(60))
        }
      }
  }
}

private final class LaneWatchTouches {
  var last = Date()
}

/// Sees every touch in the window, also those in a cloud Mac's web page, and takes none.
private final class LaneWatchTouchObserver: UIGestureRecognizer {
  var touched: LaneWatchTouches?

  override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
    touched?.last = Date()
    state = .failed
  }

  override func canPrevent(_ preventedGestureRecognizer: UIGestureRecognizer) -> Bool { false }
  override func canBePrevented(by preventingGestureRecognizer: UIGestureRecognizer) -> Bool { false }
}

private struct LaneWatchTouchReader: UIViewRepresentable {
  let touches: LaneWatchTouches

  final class Reader: UIView {
    let observer = LaneWatchTouchObserver()

    override func willMove(toWindow newWindow: UIWindow?) {
      observer.view?.removeGestureRecognizer(observer)
      newWindow?.addGestureRecognizer(observer)
    }
  }

  func makeUIView(context: Context) -> Reader {
    let reader = Reader()
    reader.isUserInteractionEnabled = false
    reader.observer.touched = touches
    reader.observer.cancelsTouchesInView = false
    reader.observer.delaysTouchesEnded = false
    return reader
  }

  func updateUIView(_ reader: Reader, context: Context) {}
}
