import os
import SwiftUI

/// Where the fold of an iPhone Duo's inner display sits right now, in the
/// coordinate space of the view that read it.
///
/// A fold only exists while the device is partly folded. Flat open, closed,
/// and every device without a hinge report `.none`.
enum DuoFold: Equatable {
  case none
  /// Book: the fold is a vertical line, with a page on each side.
  case sideBySide(CGRect)
  /// Laptop: the fold is a horizontal line, with a top and a bottom half.
  /// (Tent is not here: it stands the phone on its front screen, held
  /// sideways, and the inner display is off.)
  case stacked(CGRect)

  var frame: CGRect? {
    switch self {
    case .none: return nil
    case .sideBySide(let rect), .stacked(let rect): return rect
    }
  }

  var isStacked: Bool {
    if case .stacked = self { return true }
    return false
  }
}

/// The large-screen layout facts every Duo-aware view reads from the
/// environment: is there room for desktop-style panes, and is the screen
/// folded. Set once at the root with `.duoLayoutRoot()`.
///
/// Held by reference, one per layout. For a while after a launch SwiftUI
/// compares this value's raw memory, and an empty fold and hinge angle leave
/// whatever was there before: every tab was drawn again on each open and Back.
@dynamicMemberLookup
struct DuoLayout: Equatable {
  struct Facts: Equatable {
    /// Room for panes: the Duo's inner display, or an iPad. The outer display
    /// and every other iPhone keep the phone layout, in both orientations. iOS
    /// calls the largest iPhones regular width while they are held sideways
    /// (with a compact height), and following that rebuilt the whole app as the
    /// iPad layout on every turn.
    var isWide = false
    /// The fold, in the root view's coordinate space.
    var fold: DuoFold = .none
    /// The hinge angle in degrees, or nil on a device without a hinge.
    var hingeAngle: Double?
    /// The display has a fold at all (the Duo's inner display), folded or flat.
    /// False on an iPad, the outer display and every other iPhone.
    var hasFold = false
    /// A wide window that is wider than tall. False on a phone held sideways:
    /// this whole value goes to every screen of every tab, and nothing in a
    /// phone's layout turns with it. What does reads `\.windowIsLandscape`.
    var isLandscape = false
    /// The Duo's closed outer display, held upright: a camera and clock column
    /// along the trailing edge, with the tab bar and a screen's controls in it.
    var hasEdgeRail = false
    /// That display in either orientation. Both are facts of the display, read
    /// here once so a screen's first frame already has its controls in place.
    var hasSideRail = false

    /// Something else stands along the curved edge (Activity's column), so
    /// the screen under it does not reach the edge and gets no edge bar.
    var edgeBarYielded = false
  }

  private final class Held: Sendable {
    let facts: Facts
    init(_ facts: Facts) { self.facts = facts }
  }

  /// The last few layouts: a fold passes through many, and the tabs keep two.
  private static let recent = OSAllocatedUnfairLock(initialState: [Held]())

  private static func held(_ facts: Facts) -> Held {
    recent.withLock { recent in
      if let same = recent.last(where: { $0.facts == facts }) { return same }
      let new = Held(facts)
      recent.append(new)
      if recent.count > 8 { recent.removeFirst() }
      return new
    }
  }

  private var held: Held

  init(_ facts: Facts = Facts()) { held = Self.held(facts) }

  subscript<Fact>(dynamicMember fact: WritableKeyPath<Facts, Fact>) -> Fact {
    get { held.facts[keyPath: fact] }
    set {
      var facts = held.facts
      facts[keyPath: fact] = newValue
      held = Self.held(facts)
    }
  }

  static func == (lhs: DuoLayout, rhs: DuoLayout) -> Bool {
    lhs.held === rhs.held || lhs.held.facts == rhs.held.facts
  }

  /// iOS draws the trailing column's toolbar as the vertical bar on the
  /// display's curved right edge: the Duo's inner display, held landscape.
  /// Never on an iPad (same size class, no fold), never held upright, and not
  /// for a screen a column beside it has pushed off the edge.
  var hasEdgeBar: Bool { self.isWide && self.hasFold && self.isLandscape && !self.edgeBarYielded }

  /// The phone is a Duo, whichever of its displays is in use.
  @MainActor
  var isDuo: Bool { self.hasFold || self.hasSideRail || DuoFoldMemory.isKnown }

  /// How far the hinge is bent away from flat, 0 (flat or closed) to 1
  /// (folded to a right angle). Drives the fold's depth effects.
  var bend: Double {
    guard let hingeAngle = self.hingeAngle, hingeAngle > 0, hingeAngle < 180 else { return 0 }
    return min(1, max(0, (180 - hingeAngle) / 90))
  }
}

private struct DuoLayoutKey: EnvironmentKey {
  static let defaultValue = DuoLayout()
}

private struct WindowIsLandscapeKey: EnvironmentKey {
  static let defaultValue = false
}

private struct TabIsActiveKey: EnvironmentKey {
  static let defaultValue = true
}

/// The desktop needs the full window even when opened from a narrow Settings
/// column. Keep continuous geometry changes out of the layout every tab reads.
struct DesktopWindowGeometry: Equatable {
  var size: CGSize = .zero
  var insets = EdgeInsets()
}

extension EnvironmentValues {
  @Entry var desktopWindowGeometry = DesktopWindowGeometry()

  var duoLayout: DuoLayout {
    get { self[DuoLayoutKey.self] }
    set { self[DuoLayoutKey.self] = newValue }
  }

  /// The window is wider than tall, on any device.
  var windowIsLandscape: Bool {
    get { self[WindowIsLandscapeKey.self] }
    set { self[WindowIsLandscapeKey.self] = newValue }
  }

  /// The tab this view is in is the selected one. Read it in the smallest view
  /// or modifier that starts and stops work with it: passed down as a value it
  /// redraws both whole tabs on every switch.
  var tabIsActive: Bool {
    get { self[TabIsActiveKey.self] }
    set { self[TabIsActiveKey.self] = newValue }
  }
}

/// Runs `body` with every implicit animation off, including the one a sheet or
/// a cover would run for its own presentation (`disablesAnimations`).
///
/// A rotation, a fold and a tap on a notification are all states the app has to
/// simply *be* in. Animating towards one is what reads as a flash or a stutter:
/// the next geometry frame arrives mid-spring and the layout chases two targets
/// at once, and a deep link that animates each of its steps shows the user
/// every screen it passes through instead of the one they asked for.
///
/// Use it for posture-driven and deep-link writes only. A write the user made
/// (a sidebar button, a tap on a row) still animates.
@MainActor
func adeWithoutAnimation<Result>(_ body: () throws -> Result) rethrows -> Result {
  var transaction = Transaction(animation: nil)
  transaction.disablesAnimations = true
  return try withTransaction(transaction, body)
}

/// The next step of the main thread, with every change made before it applied.
///
/// SwiftUI applies all changes of one step together, the way the first of them
/// asked for. An ordinary write before `adeWithoutAnimation` in the same step,
/// from anywhere in the app, makes a page slide in after all. A page that must
/// simply be there waits for this first. `Task.yield()` can stay in the step.
@MainActor
func adeNextStep() async {
  await withCheckedContinuation { next in
    DispatchQueue.main.async { next.resume() }
  }
}

extension View {
  /// Publishes `\.duoLayout` to everything below. Apply once, at the root of a
  /// window, so the fold frame is in full-window coordinates.
  func duoLayoutRoot() -> some View {
    modifier(DuoLayoutRootModifier())
  }
}

/// A tab that is one navigation stack on a phone and columns on a wide
/// display, given the one to draw.
///
/// The stacks change one step after `\.duoLayout`, in the same update. The old
/// ones first take their buttons off the bars themselves: replaced at once,
/// they left a dead ⋯ on the Duo's outer display where the page's Back button
/// belongs.
struct DuoLayoutSwitch<Content: View>: View {
  @Environment(\.duoLayout) private var duo
  @State private var laidOutWide: Bool?
  @ViewBuilder let content: (_ isWide: Bool) -> Content

  var body: some View {
    Group { content(laidOutWide ?? duo.isWide) }
      .onChange(of: duo.isWide, initial: true) { _, wide in
        adeWithoutAnimation { laidOutWide = wide }
      }
  }
}

extension View {
  /// For a root tab's content: while another tab is on screen it keeps the
  /// layout it was left in, and takes the new one once the fold or turn is
  /// over, in `turn` order. Every visited tab stays mounted, and laid out
  /// together they froze the unfold for as long as all of them took.
  func duoLayoutOfTab(isActive: Bool, turn: Int) -> some View {
    modifier(DuoTabLayout(isActive: isActive, turn: turn))
  }
}

private struct DuoTabLayout: ViewModifier {
  private final class Shown { var layout: DuoLayout? }

  let isActive: Bool
  let turn: Int
  @Environment(\.duoLayout) private var duo
  @State private var shown = Shown()
  @State private var caughtUp = 0

  private struct Wait: Equatable {
    let layout: DuoLayout
    let isActive: Bool
  }

  func body(content: Content) -> some View {
    let _ = caughtUp
    let layout = isActive ? duo : shown.layout ?? duo
    let _ = shown.layout = layout
    content
      .environment(\.duoLayout, layout)
      .task(id: Wait(layout: duo, isActive: isActive)) {
        guard !isActive, shown.layout != duo else { return }
        try? await Task.sleep(for: .milliseconds(600 + 150 * turn))
        // Only between touches: this mode does not run while a list scrolls.
        await withCheckedContinuation { next in
          RunLoop.main.perform(inModes: [.default]) { next.resume() }
        }
        guard !Task.isCancelled else { return }
        shown.layout = duo
        adeWithoutAnimation { caughtUp += 1 }
      }
  }
}

private struct DuoLayoutRootModifier: ViewModifier {
  @Environment(\.horizontalSizeClass) private var horizontalSizeClass
  @Environment(\.verticalSizeClass) private var verticalSizeClass
  @State private var hingeAngle: Double?
  /// The fold, held rather than read straight out of the geometry, for two
  /// reasons. Its rect moves continuously while the hinge bends and while the
  /// window resizes through a rotation, and every one of those frames rewrote
  /// `\.duoLayout` and re-rendered every screen that reads it. And the write
  /// has to leave whatever animation is running alone: taken inside the
  /// rotation's own transaction, a structural swap (one column to two) was
  /// dragged into that spring, which is the mid-rotation stutter.
  @State private var fold: DuoFold = .none

  func body(content: Content) -> some View {
    GeometryReader { proxy in
      let reportsFold = DuoFoldReading.hasFold(in: proxy)
      let hasFold = reportsFold || DuoFoldMemory.hasFold(windowOf: proxy.sizeWithSafeAreas)
      let isWide = horizontalSizeClass == .regular && (verticalSizeClass == .regular || hasFold)
      let isLandscape = proxy.isLandscapeIgnoringKeyboard
      content
        .environment(\.windowIsLandscape, isLandscape)
        .environment(\.desktopWindowGeometry, DesktopWindowGeometry(
          size: proxy.sizeWithSafeAreas, insets: proxy.safeAreaInsets
        ))
        .environment(\.duoLayout, DuoLayout(DuoLayout.Facts(
          isWide: isWide,
          fold: fold,
          hingeAngle: hingeAngle,
          // Read live: both are stable (a display either has a fold or does
          // not; landscape flips once), and the edge bar depends on them, so
          // holding them would cost a frame of the wrong chrome at launch.
          hasFold: hasFold,
          isLandscape: isWide && isLandscape,
          hasEdgeRail: workDisplayHasEdgeRail(proxy),
          hasSideRail: workDisplayHasSideRail(proxy)
        )))
        .onGeometryChange(for: DuoFold.self) { proxy in
          DuoFoldReading.fold(in: proxy)
        } action: { next in
          adeWithoutAnimation { fold = next }
        }
        .onChange(of: reportsFold, initial: true) { _, reportsFold in
          if reportsFold { DuoFoldMemory.note(windowOf: proxy.sizeWithSafeAreas) }
        }
    }
    .modifier(DuoHingeObserver(angle: $hingeAngle))
  }
}

extension GeometryProxy {
  /// The view's whole frame, safe areas included. The keyboard is a safe
  /// area: it shrinks `size` and leaves this as it was.
  var sizeWithSafeAreas: CGSize {
    let insets = safeAreaInsets
    return CGSize(
      width: size.width + insets.leading + insets.trailing,
      height: size.height + insets.top + insets.bottom
    )
  }

  /// Wider than tall, measured on the view's whole frame. With the keyboard
  /// up, an upright phone's `size` goes wider than tall, and a layout that
  /// changed with it would drop the keyboard, grow back, and loop.
  var isLandscapeIgnoringKeyboard: Bool {
    let whole = sizeWithSafeAreas
    return whole.width > whole.height
  }
}

/// Reads the active fold from a geometry proxy. Shared by the root and by
/// panes that need the fold in their own coordinate space.
enum DuoFoldReading {
  static func fold(in proxy: GeometryProxy) -> DuoFold {
    #if compiler(>=6.4) && !ADE_IOS_SDK_27_0
    guard #available(iOS 27.1, *) else { return .none }
    let regions = proxy.reservedRegions(kind: .division)
    guard let region = regions.first(where: { $0.isActive }) else { return .none }
    // Whole points, enclosing: the sensor reports the region's rect to a
    // fraction of a point and it never holds still in the hand, so the raw
    // rect changed `\.duoLayout` on every frame of a bend. Enclosing rather
    // than nearest so the rounding never shrinks the area controls must clear.
    let frame = region.frame.integral
    return frame.width >= frame.height ? .stacked(frame) : .sideBySide(frame)
    #else
    return .none
    #endif
  }

  /// Whether the display has a fold, active or not: the Duo's inner display
  /// reports its (inactive) division even while flat.
  static func hasFold(in proxy: GeometryProxy) -> Bool {
    #if compiler(>=6.4) && !ADE_IOS_SDK_27_0
    guard #available(iOS 27.1, *) else { return false }
    return !proxy.reservedRegions(kind: .division, options: .includeInactive).isEmpty
    #else
    return false
    #endif
  }
}

/// The size of the display that has a fold, from an earlier run. iOS names the
/// fold only some 0.4 s after a launch's first frame, and until then the inner
/// display got an iPad's bars: one tab menu, which then opened into the edge
/// bar's tabs.
@MainActor
private enum DuoFoldMemory {
  private static let defaultsKey = "ade.duo.foldDisplaySize"
  private static var known = UserDefaults.standard.array(forKey: defaultsKey) as? [Double]

  static func hasFold(windowOf size: CGSize) -> Bool {
    known.map { $0 == sides(size) } ?? false
  }

  static func note(windowOf size: CGSize) {
    let sides = sides(size)
    guard known != sides else { return }
    known = sides
    UserDefaults.standard.set(sides, forKey: defaultsKey)
  }

  /// This phone has shown a display with a fold.
  static var isKnown: Bool { known != nil }

  /// The same held upright and on its side.
  private static func sides(_ size: CGSize) -> [Double] {
    [Double(size.width), Double(size.height)].map { ($0 * 2).rounded() / 2 }.sorted()
  }
}

// MARK: - Edge bar alignment

/// The Duo's edge bar, as far as content has to line up with it.
///
/// iOS insets the bar concentrically into the display's bottom-right corner:
/// the bottom of its last capsule sits as far above the window's bottom edge
/// as its right side sits in from the window's right edge. Measured on the
/// inner display, open flat and book-folded: 24pt both ways.
enum DuoEdgeBar {
  /// From the window's bottom edge to the bottom of the bar's last capsule.
  static let bottomInset: CGFloat = 24
}

extension View {
  /// Lines the bottom of a column's last view (its composer) up with the
  /// bottom of the edge bar's last capsule while the edge bar is showing (the
  /// Duo's inner display held landscape); elsewhere it changes nothing.
  ///
  /// Apply it to the column itself — the stack whose last child is the
  /// composer, filling the edge bar's column — not to the composer: the
  /// column then runs to the window's bottom edge (past the home indicator's
  /// safe area, which the bar ignores too) and stops `DuoEdgeBar.bottomInset`
  /// above it, so nothing above the composer loses height.
  ///
  /// `contentBottomPadding` is the padding the composer already draws under
  /// its visible box (`HubInlineComposer.bottomPadding`), so the box, not the
  /// padding, lines up. Identity never changes with the posture, so a draft
  /// survives a rotation. The keyboard still pushes the column up.
  func duoEdgeBarAlignedBottom(contentBottomPadding: CGFloat = 0) -> some View {
    modifier(DuoEdgeBarAlignedBottom(contentBottomPadding: contentBottomPadding))
  }
}

private struct DuoEdgeBarAlignedBottom: ViewModifier {
  let contentBottomPadding: CGFloat
  @Environment(\.duoLayout) private var duo

  func body(content: Content) -> some View {
    let active = duo.hasEdgeBar
    content
      .padding(.bottom, active ? max(0, DuoEdgeBar.bottomInset - contentBottomPadding) : 0)
      // Measured from the window's edge, not the home indicator's safe area.
      .ignoresSafeArea(.container, edges: active ? .bottom : [])
  }
}

private struct DuoHingeObserver: ViewModifier {
  @Binding var angle: Double?
  static let angleStep = 5.0

  func body(content: Content) -> some View {
    #if compiler(>=6.4) && !ADE_IOS_SDK_27_0
    if #available(iOS 27.1, *) {
      content.onHingeChange { _, context in
        // Only once it has moved `angleStep`. The sensor reports every
        // fraction of a degree, and an open phone in the hand never holds
        // still: each new value changed `\.duoLayout` and re-rendered the
        // whole app (the unfolded Duo felt laggy, the folded one did not).
        // Nothing reads the angle finer (`bend` picks a family and shades
        // the fold).
        guard let raw = context.hinge?.angle.degrees else {
          if angle != nil { angle = nil }
          return
        }
        // On a `angleStep` grid, flat (180) included, so leaving flat moves
        // the angle as soon as the hinge passes the first step. Hysteresis
        // keeps a hinge held on a step's boundary from flipping between two.
        let next = (raw / Self.angleStep).rounded() * Self.angleStep
        if let angle, angle == next || abs(raw - angle) < Self.angleStep * 0.6 { return }
        angle = next
      }
    } else {
      content
    }
    #else
    content
    #endif
  }
}

extension View {
  /// The hinge angle at the sensor's own rate and precision, nil when the
  /// phone does not say. For a sink that draws nothing: a view that kept this
  /// in its state would render on every fraction of a degree, which is what
  /// `\.duoLayout`'s 5 degree steps are there to prevent.
  func duoRawHinge(isEnabled: Bool, _ sink: @escaping (Double?) -> Void) -> some View {
    modifier(DuoRawHingeObserver(isEnabled: isEnabled, sink: sink))
  }
}

private struct DuoRawHingeObserver: ViewModifier {
  let isEnabled: Bool
  let sink: (Double?) -> Void

  func body(content: Content) -> some View {
    #if compiler(>=6.4) && !ADE_IOS_SDK_27_0
    if #available(iOS 27.1, *) {
      content.onHingeChange(isEnabled: isEnabled) { _, context in
        sink(context.hinge?.angle.degrees)
      }
    } else {
      content
    }
    #else
    content
    #endif
  }
}

/// The fold as seen by one pane, in that pane's own coordinates. Use it for a
/// pane that has to keep a control off the fold or draw along it.
struct DuoLocalFoldReader<Content: View>: View {
  /// The fold, the area's size, and whether the area is held landscape.
  /// Decide wide or tall from the flag, not from the size: the keyboard
  /// shortens the size, and an upright area is not landscape while it is up.
  @ViewBuilder var content: (DuoFold, CGSize, Bool) -> Content

  var body: some View {
    GeometryReader { proxy in
      content(DuoFoldReading.fold(in: proxy), proxy.size, proxy.isLandscapeIgnoringKeyboard)
    }
  }
}

// MARK: - Families and the seam

/// The three layout families every Duo-aware screen designs for. See
/// `.ade/cache/duo/briefs/DESIGN.md` §0.
enum DuoFamily: Equatable {
  /// The outer display and every other iPhone: today's phone layout.
  case compact
  /// The inner display held landscape (open wide, or book-folded).
  case wide
  /// The inner display held portrait (open tall, or laptop).
  case tall
}

extension DuoLayout {
  /// The family for the area a caller lays out (not the screen), from
  /// whether that area is landscape (`isLandscapeIgnoringKeyboard`).
  func family(landscape: Bool) -> DuoFamily {
    guard self.isWide else { return .compact }
    return landscape ? .wide : .tall
  }
}

/// The seam between two parts that a turn or a fold puts beside or above each
/// other. A `Divider` lies along the stack it is in and does not learn the
/// axis of a `Layout`, so each direction gets a stack of its own.
struct DuoPaneSeam: View {
  let sideBySide: Bool
  let foldRect: CGRect?
  /// Under the bars and the home indicator too.
  var reachesEdges = true

  var body: some View {
    if sideBySide {
      HStack(spacing: 0) { DuoSeam(axis: .vertical, foldRect: foldRect) }
        .ignoresSafeArea(.container, edges: reachesEdges ? .vertical : [])
    } else {
      VStack(spacing: 0) { DuoSeam(axis: .horizontal, foldRect: foldRect) }
        .ignoresSafeArea(.container, edges: reachesEdges ? .horizontal : [])
    }
  }
}

/// The boundary between two columns or two halves. Flat, it is a hairline;
/// folded, it is empty space exactly the fold's size, so the hinge itself is
/// the divider. A bend-scaled gradient gives the fold its depth. Never a control
/// surface.
struct DuoSeam: View {
  enum Axis {
    /// Between two side-by-side columns.
    case vertical
    /// Between a top half and a bottom half.
    case horizontal
  }

  let axis: Axis
  /// The fold this seam stands on, or nil when the screen is flat.
  var foldRect: CGRect?

  @Environment(\.duoLayout) private var duo

  var body: some View {
    Group {
      if let foldRect {
        let thickness = axis == .vertical ? foldRect.width : foldRect.height
        // Taper to the page color at both edges. Keep the highlight and
        // depth inside the reserved band, with no shadow on either page.
        LinearGradient(
          stops: [
            .init(color: .clear, location: 0),
            .init(color: .white.opacity(0.035), location: 0.22),
            .init(color: .black.opacity(0.10), location: 0.5),
            .init(color: .black.opacity(0.025), location: 0.78),
            .init(color: .clear, location: 1),
          ],
          startPoint: axis == .vertical ? .leading : .top,
          endPoint: axis == .vertical ? .trailing : .bottom
        )
        .opacity(0.35 + 0.65 * duo.bend)
        .frame(
          width: axis == .vertical ? thickness : nil,
          height: axis == .horizontal ? thickness : nil
        )
      } else {
        Divider()
      }
    }
    .accessibilityHidden(true)
    .allowsHitTesting(false)
  }
}

// MARK: - Leading columns

extension View {
  /// For the content of a NavigationStack that is NOT the right-most column.
  /// Held landscape on the Duo, iOS gives every stack's content a trailing
  /// safe-area inset the width of the vertical edge bar, even a left column
  /// that never touches it, so a list stopped well short of its divider.
  /// (Turning the vertical bar off on that stack instead switches the whole
  /// window to a bottom bar.) Only call this inside a column that ends at a
  /// divider, never on the right-most column.
  func duoLeadingColumnContent() -> some View {
    ignoresSafeArea(.container, edges: .trailing)
  }
}

// MARK: - Inset-grouped detail lists

extension View {
  /// The sides an inset-grouped list in a detail column shares with the
  /// header above it, `side` on each side, and on the trailing side the
  /// window's trailing safe area on top: a list's own content margins
  /// replace the safe area, so held landscape on the Duo its rows ran under
  /// the edge bar. Apply it in place of `.contentMargins(.horizontal, …)`.
  func duoInsetGroupedMargins(_ side: CGFloat = 16) -> some View {
    modifier(DuoInsetGroupedMargins(side: side))
  }
}

private struct DuoInsetGroupedMargins: ViewModifier {
  let side: CGFloat
  @State private var insets = EdgeInsets()

  func body(content: Content) -> some View {
    content
      .contentMargins(.leading, side + insets.leading, for: .scrollContent)
      .contentMargins(.trailing, side + insets.trailing, for: .scrollContent)
      .onGeometryChange(for: EdgeInsets.self) { proxy in
        proxy.safeAreaInsets
      } action: { next in
        insets = next
      }
  }
}
