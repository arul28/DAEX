import SwiftUI
import UIKit

// The lane screen's takeover input on the phone: the rules (trackpad
// gestures, pointer speed, scroll lines, zoom-aware mapping, the deck's
// layout, keys and shortcuts), the ordered sender, and the UIKit touch and
// key surfaces. The deck itself is `MacDesktopInputDeck.swift`.
//
// Everything goes out through the `macDesktop.input` wire kinds (`move`,
// `click`, `scroll`, `type`, `press`, `drag`, `releaseInput`, and on newer
// hosts `mouseDown`/`mouseUp`). A drag or a ⌘-click holds the host's button
// where the host can (`MacDesktopPressRelay` in `MacDesktopInputHold.swift`);
// elsewhere a drag moves the pointer live and the host performs the press,
// move and release when the finger lifts.

// MARK: - How the finger drives the screen

/// Trackpad: the finger moves a pointer from the deck below the picture, and
/// the picture stays free to zoom and pan. Touch: the finger on the picture
/// is the pointer. Remembered across viewers.
enum MacDesktopInputMode: String, CaseIterable {
  case trackpad
  case touch

  static let storageKey = "ade.macDesktop.inputMode"
}

/// Pointer speed, chosen in the deck. Remembered across viewers.
enum MacDesktopPointerSpeed: String, CaseIterable {
  case precise
  case normal
  case fast

  static let storageKey = "ade.macDesktop.pointerSpeed"

  var multiplier: Double {
    switch self {
    case .precise: return 0.6
    case .normal: return 1
    case .fast: return 1.6
    }
  }

  var title: String {
    switch self {
    case .precise: return "Precise"
    case .normal: return "Normal"
    case .fast: return "Fast"
    }
  }

  var next: MacDesktopPointerSpeed {
    switch self {
    case .precise: return .normal
    case .normal: return .fast
    case .fast: return .precise
    }
  }
}

// MARK: - Pointer math

enum MacDesktopPointerMath {
  /// Host points per finger point at a finger speed, in points per second.
  /// Slow strokes stay under 1:1 so one point on a 4K display is reachable;
  /// a flick crosses the screen. Zoomed in, the pointer slows with the
  /// picture so it keeps pace with what the person sees.
  static func gain(speed: Double, zoom: CGFloat, multiplier: Double) -> Double {
    let slow = 60.0
    let quick = 1400.0
    let t = min(max((speed - slow) / (quick - slow), 0), 1)
    let eased = t * t * (3 - 2 * t)
    let base = 0.75 + 2.6 * eased
    let zoomScale = 1 / Double(max(zoom, 1)).squareRoot()
    return base * zoomScale * max(multiplier, 0.1)
  }

  /// A display-local point kept on the display, edges inclusive.
  static func clamp(_ point: MacDesktopPoint, width: Double, height: Double) -> MacDesktopPoint {
    MacDesktopPoint(x: min(max(point.x, 0), max(width, 0)), y: min(max(point.y, 0), max(height, 0)))
  }
}

/// Two-finger travel to scroll lines on one axis. The axis locks on the first
/// few points of a gesture so a vertical swipe never leaks sideways. Natural
/// scrolling: the content follows the fingers, the way the phone scrolls.
struct MacDesktopScrollAccumulator {
  static let pointsPerLine: CGFloat = 11
  static let lockTravel: CGFloat = 6

  enum Axis { case vertical, horizontal }

  private(set) var axis: Axis?
  private var pending: CGSize = .zero
  private var travel: CGSize = .zero

  mutating func reset() {
    axis = nil
    pending = .zero
    travel = .zero
  }

  /// Adds finger travel and returns whole lines to send, if any.
  mutating func add(_ delta: CGSize) -> (direction: String, amount: Int)? {
    travel.width += abs(delta.width)
    travel.height += abs(delta.height)
    if axis == nil {
      guard max(travel.width, travel.height) >= Self.lockTravel else {
        pending.width += delta.width
        pending.height += delta.height
        return nil
      }
      axis = travel.height >= travel.width ? .vertical : .horizontal
    }
    pending.width += delta.width
    pending.height += delta.height
    switch axis {
    case .vertical:
      let lines = Int(pending.height / Self.pointsPerLine)
      guard lines != 0 else { return nil }
      pending.height -= CGFloat(lines) * Self.pointsPerLine
      pending.width = 0
      // Fingers up (negative) shows what is further down.
      return (lines < 0 ? "down" : "up", abs(lines))
    case .horizontal:
      let lines = Int(pending.width / Self.pointsPerLine)
      guard lines != 0 else { return nil }
      pending.width -= CGFloat(lines) * Self.pointsPerLine
      pending.height = 0
      return (lines < 0 ? "right" : "left", abs(lines))
    case nil:
      return nil
    }
  }
}

// MARK: - Trackpad gestures

/// What the trackpad surface asks for, after its gesture rules.
enum MacDesktopTrackpadIntent: Equatable {
  /// Move the pointer by finger points, at a finger speed (points/second).
  case pointer(dx: CGFloat, dy: CGFloat, speed: Double)
  case click(button: String, count: Int)
  /// Two-finger travel since the last sample, in finger points.
  case scroll(dx: CGFloat, dy: CGFloat)
  /// The fingers left after a scroll, with their speed for the glide.
  case scrollEnded(velocity: CGVector)
  /// Tap, then touch again and move: a press that follows the pointer.
  case dragBegan
  case dragEnded
  case dragCancelled
}

/// One touch as the surface saw it.
struct MacDesktopTouchSample: Equatable {
  var id: Int
  var location: CGPoint
}

/// The trackpad's gesture rules, with time handed in so they are pure.
///
/// One finger moves the pointer; a tap clicks; each tap sends just one click;
/// tap then touch and move drags; a two-finger tap right-clicks; two fingers
/// moving scroll. A finger joining or leaving re-bases the travel so the
/// pointer never jumps.
struct MacDesktopTrackpadInterpreter {
  static let tapSlop: CGFloat = 7
  static let tapDuration: TimeInterval = 0.28
  static let doubleTapGap: TimeInterval = 0.32
  static let doubleTapDistance: CGFloat = 28

  private enum Kind { case undecided, pointer, scroll, drag }

  private var touches: [Int: CGPoint] = [:]
  private var startedAt: TimeInterval = 0
  private var maxFingers = 0
  private var travel: CGFloat = 0
  private var kind: Kind = .undecided
  private var lastTap: (time: TimeInterval, location: CGPoint)?
  private var secondTouch = false
  private var startLocation: CGPoint = .zero
  private var lastSampleAt: TimeInterval = 0
  private var velocity: CGVector = .zero

  var isActive: Bool { !touches.isEmpty }

  mutating func began(_ samples: [MacDesktopTouchSample], at time: TimeInterval) -> [MacDesktopTrackpadIntent] {
    if touches.isEmpty {
      startedAt = time
      maxFingers = 0
      travel = 0
      kind = .undecided
      velocity = .zero
      startLocation = samples.first?.location ?? .zero
      if let lastTap, time - lastTap.time <= Self.doubleTapGap,
         Self.distance(lastTap.location, startLocation) <= Self.doubleTapDistance, samples.count == 1 {
        secondTouch = true
      } else {
        secondTouch = false
      }
    }
    for sample in samples { touches[sample.id] = sample.location }
    maxFingers = max(maxFingers, touches.count)
    lastSampleAt = time
    return []
  }

  mutating func moved(_ samples: [MacDesktopTouchSample], at time: TimeInterval) -> [MacDesktopTrackpadIntent] {
    var dx: CGFloat = 0
    var dy: CGFloat = 0
    var count: CGFloat = 0
    for sample in samples {
      guard let previous = touches[sample.id] else { continue }
      dx += sample.location.x - previous.x
      dy += sample.location.y - previous.y
      count += 1
      touches[sample.id] = sample.location
    }
    guard count > 0 else { return [] }
    dx /= count
    dy /= count
    let dt = max(time - lastSampleAt, 1.0 / 240)
    lastSampleAt = time
    let step = (dx * dx + dy * dy).squareRoot()
    travel += step
    // A light low-pass so one jittery sample does not throw the glide.
    velocity = CGVector(
      dx: velocity.dx * 0.4 + CGFloat(Double(dx) / dt) * 0.6,
      dy: velocity.dy * 0.4 + CGFloat(Double(dy) / dt) * 0.6
    )

    var intents: [MacDesktopTrackpadIntent] = []
    if kind == .undecided, travel > Self.tapSlop {
      if maxFingers >= 2 {
        kind = .scroll
      } else if secondTouch {
        kind = .drag
        intents.append(.dragBegan)
      } else {
        kind = .pointer
      }
    }
    switch kind {
    case .pointer, .drag:
      // A second finger landing mid-stroke does not turn it into a scroll.
      if touches.count == 1 || kind == .drag {
        intents.append(.pointer(dx: dx, dy: dy, speed: Double(step) / dt))
      }
    case .scroll:
      if touches.count >= 2 { intents.append(.scroll(dx: dx, dy: dy)) }
    case .undecided:
      break
    }
    return intents
  }

  mutating func ended(_ ids: [Int], at time: TimeInterval) -> [MacDesktopTrackpadIntent] {
    for id in ids { touches.removeValue(forKey: id) }
    guard touches.isEmpty else { return [] }
    let held = time - startedAt
    defer { secondTouch = false }
    switch kind {
    case .undecided:
      guard held <= Self.tapDuration else {
        lastTap = nil
        return []
      }
      if maxFingers >= 3 {
        lastTap = nil
        return []
      }
      if maxFingers == 2 {
        lastTap = nil
        return [.click(button: "right", count: 1)]
      }
      // The first tap already reached the host. A count of two here
      // would inject two more clicks. The deck also offers an atomic pair.
      lastTap = secondTouch ? nil : (time, startLocation)
      return [.click(button: "left", count: 1)]
    case .pointer:
      lastTap = nil
      return []
    case .scroll:
      lastTap = nil
      return [.scrollEnded(velocity: velocity)]
    case .drag:
      lastTap = nil
      return [.dragEnded]
    }
  }

  /// The system took the touches (a call came in, the view went away).
  mutating func cancelled() -> [MacDesktopTrackpadIntent] {
    let wasDragging = kind == .drag
    touches.removeAll()
    kind = .undecided
    secondTouch = false
    lastTap = nil
    return wasDragging ? [.dragCancelled] : []
  }

  private static func distance(_ a: CGPoint, _ b: CGPoint) -> CGFloat {
    let dx = a.x - b.x
    let dy = a.y - b.y
    return (dx * dx + dy * dy).squareRoot()
  }
}

// MARK: - Zoom-aware mapping

/// Where the picture sits on the stage while zoomed, and the two ways across:
/// a touch on the stage to a point in the unzoomed picture, and a host point
/// back to the stage (the pointer's mark, following the pointer).
///
/// `region` is the area the picture may fill; the unzoomed picture (`box`) is
/// centered in it. The zoom scales the picture about the box's center, then
/// moves it by its offset (`LivePictureZoom`).
struct MacDesktopZoomMapping: Equatable {
  var region: CGSize
  var box: CGSize
  var zoom: MacDesktopZoom

  private var boxOrigin: CGPoint {
    CGPoint(x: (region.width - box.width) / 2, y: (region.height - box.height) / 2)
  }

  /// A point on the stage to the unzoomed picture's own points. Nil while
  /// nothing is measured.
  func boxPoint(fromRegion point: CGPoint) -> CGPoint? {
    guard box.width > 0, box.height > 0, zoom.scale > 0 else { return nil }
    let origin = boxOrigin
    let center = CGPoint(x: box.width / 2, y: box.height / 2)
    let local = CGPoint(x: point.x - origin.x, y: point.y - origin.y)
    return CGPoint(
      x: center.x + (local.x - center.x - zoom.offset.width) / zoom.scale,
      y: center.y + (local.y - center.y - zoom.offset.height) / zoom.scale
    )
  }

  /// The unzoomed picture's point to where it is drawn on the stage.
  func regionPoint(fromBox point: CGPoint) -> CGPoint {
    let origin = boxOrigin
    let center = CGPoint(x: box.width / 2, y: box.height / 2)
    return CGPoint(
      x: origin.x + center.x + (point.x - center.x) * zoom.scale + zoom.offset.width,
      y: origin.y + center.y + (point.y - center.y) * zoom.scale + zoom.offset.height
    )
  }

  /// A stage point to the host's global plane, through the zoom and the
  /// letterbox. Nil off the display.
  func displayPoint(fromRegion point: CGPoint, display: MacDesktopDisplayGeometry) -> MacDesktopPoint? {
    guard let local = boxPoint(fromRegion: point) else { return nil }
    return MacDesktopGeometry.displayPoint(
      localX: Double(local.x),
      localY: Double(local.y),
      view: MacDesktopViewRect(width: Double(box.width), height: Double(box.height)),
      display: display
    )
  }

  /// A display-local host point to the stage.
  func regionPoint(fromDisplayLocal point: MacDesktopPoint, display: MacDesktopDisplayGeometry) -> CGPoint? {
    guard let local = MacDesktopGeometry.viewPoint(
      displayLocalX: point.x,
      displayLocalY: point.y,
      view: MacDesktopViewRect(width: Double(box.width), height: Double(box.height)),
      display: display
    ) else { return nil }
    return regionPoint(fromBox: CGPoint(x: local.x, y: local.y))
  }

  /// The zoom moved just enough to keep a stage point inside the stage, a
  /// margin in from its edges, and back inside its own limits. Unzoomed it
  /// never moves.
  func following(regionPoint point: CGPoint, margin: CGFloat = 36) -> MacDesktopZoom {
    guard zoom.isZoomed, region.width > margin * 2, region.height > margin * 2 else { return zoom }
    var offset = zoom.offset
    if point.x < margin { offset.width += margin - point.x }
    if point.x > region.width - margin { offset.width -= point.x - (region.width - margin) }
    if point.y < margin { offset.height += margin - point.y }
    if point.y > region.height - margin { offset.height -= point.y - (region.height - margin) }
    guard offset != zoom.offset else { return zoom }
    return MacDesktopZoom(
      scale: zoom.scale,
      offset: MacDesktopZoom.clampOffset(offset, scale: zoom.scale, in: box, viewport: region)
    )
  }
}

// MARK: - Deck layout

/// Where the picture and the deck go on the stage while this phone has the
/// screen.
///
/// A Duo folded like a laptop puts the picture on the top half and the deck
/// on the bottom; folded like a book, one page each. Otherwise the deck goes
/// below the picture when there is room for it, and beside it when the
/// picture fills the height (a phone held sideways). With the keyboard up the
/// deck shrinks to its keys and the picture takes the rest.
struct MacDesktopDeckLayout: Equatable {
  enum Placement: Equatable { case none, below, trailing }

  var picture: CGRect
  var deck: CGRect
  var placement: Placement
  /// Keys only, no trackpad.
  var compact: Bool

  static let fullDeckMinHeight: CGFloat = 280
  static let fullDeckIdealHeight: CGFloat = 420
  static let compactDeckHeight: CGFloat = 140
  static let trailingMinWidth: CGFloat = 196
  static let trailingIdealWidth: CGFloat = 300
  /// The picture keeps at least this share of the stage's height.
  static let pictureMinShare: CGFloat = 0.34

  static func make(
    container: CGSize,
    aspect: CGFloat,
    showsDeck: Bool,
    wantsTrackpad: Bool,
    keyboardUp: Bool,
    fold: CGRect?
  ) -> MacDesktopDeckLayout {
    let whole = CGRect(origin: .zero, size: container)
    guard showsDeck, container.width > 0, container.height > 0 else {
      return MacDesktopDeckLayout(picture: whole, deck: .zero, placement: .none, compact: true)
    }
    let ratio = aspect.isFinite && aspect > 0 ? aspect : 16.0 / 10.0
    let compact = keyboardUp || !wantsTrackpad

    // The fold splits the stage when it crosses it and both sides are usable.
    if !keyboardUp, let fold, fold.intersects(whole) {
      if fold.width >= fold.height, fold.minY > 120, container.height - fold.maxY > compactDeckHeight {
        return MacDesktopDeckLayout(
          picture: CGRect(x: 0, y: 0, width: container.width, height: fold.minY),
          deck: CGRect(x: 0, y: fold.maxY, width: container.width, height: container.height - fold.maxY),
          placement: .below,
          compact: compact || container.height - fold.maxY < fullDeckMinHeight
        )
      }
      if fold.height > fold.width, fold.minX > 160, container.width - fold.maxX > trailingMinWidth {
        return MacDesktopDeckLayout(
          picture: CGRect(x: 0, y: 0, width: fold.minX, height: container.height),
          deck: CGRect(x: fold.maxX, y: 0, width: container.width - fold.maxX, height: container.height),
          placement: .trailing,
          compact: compact
        )
      }
    }

    let fittedHeight = container.width / ratio
    let roomBelow = container.height - fittedHeight
    let wanted = compact ? compactDeckHeight : fullDeckMinHeight
    let below: (CGFloat) -> MacDesktopDeckLayout = { height in
      MacDesktopDeckLayout(
        picture: CGRect(x: 0, y: 0, width: container.width, height: container.height - height),
        deck: CGRect(x: 0, y: container.height - height, width: container.width, height: height),
        placement: .below,
        compact: compact || height < fullDeckMinHeight
      )
    }
    if keyboardUp {
      return below(min(compactDeckHeight, container.height * (1 - pictureMinShare)))
    }
    if roomBelow >= wanted {
      let ideal = compact ? compactDeckHeight : fullDeckIdealHeight
      return below(min(max(roomBelow, wanted), max(ideal, roomBelow * 0.9), container.height * (1 - pictureMinShare)))
    }
    let fittedWidth = container.height * ratio
    let roomBeside = container.width - fittedWidth
    if roomBeside >= trailingMinWidth || container.width > container.height * 1.3 {
      let width = min(max(roomBeside, trailingMinWidth), trailingIdealWidth, container.width * 0.45)
      return MacDesktopDeckLayout(
        picture: CGRect(x: 0, y: 0, width: container.width - width, height: container.height),
        deck: CGRect(x: container.width - width, y: 0, width: width, height: container.height),
        placement: .trailing,
        compact: compact
      )
    }
    return below(min(wanted, container.height * (1 - pictureMinShare)))
  }
}

// MARK: - Keys and shortcuts

/// The host's family, for key names and shortcut labels. A Windows host maps
/// `cmd` to Ctrl and `option` to Alt itself.
enum MacDesktopHostFamily {
  case mac
  case windows
  case linux

  init(_ desktop: WorkToolsMacDesktopState?) {
    if desktop?.linuxDesktop != nil {
      self = .linux
    } else if desktop?.windowsDesktop != nil {
      self = .windows
    } else {
      self = .mac
    }
  }

  func label(_ modifier: MacDesktopModifierKey) -> String {
    switch (self, modifier) {
    case (.mac, .command): return "⌘"
    case (.mac, .option): return "⌥"
    case (.mac, .control): return "⌃"
    case (_, .command): return "Ctrl"
    case (_, .option): return "Alt"
    case (_, .control): return "Ctrl"
    case (_, .shift): return "⇧"
    case (.linux, .system): return "Super"
    case (_, .system): return "Win"
    }
  }

  func accessibilityName(_ modifier: MacDesktopModifierKey) -> String {
    switch (self, modifier) {
    case (.mac, _): return modifier.accessibilityName
    case (_, .command), (_, .control): return "Control"
    case (_, .option): return "Alt"
    case (_, .shift): return "Shift"
    case (.linux, .system): return "Super"
    case (_, .system): return "Windows key"
    }
  }

  /// The modifier toggles the deck offers. Off a Mac, `cmd` is already Ctrl,
  /// and the Windows (Super) key joins them.
  var modifiers: [MacDesktopModifierKey] {
    self == .mac ? [.command, .option, .control, .shift] : [.command, .option, .shift, .system]
  }

  /// The deck's key row, named the way this host's keyboard names them.
  var keys: [MacDesktopDeckKey] {
    switch self {
    case .mac:
      return MacDesktopDeckKey.row
    case .windows, .linux:
      return [.escape, .tab, .left, .up, .down, .right, .home, .end, .backspace, .forwardDelete, .enter]
    }
  }
}

enum MacDesktopModifierKey: String, CaseIterable, Hashable {
  case command = "cmd"
  case option
  case control
  case shift
  /// Windows / Super. Windows and Linux hosts only.
  case system = "win"

  var accessibilityName: String {
    switch self {
    case .command: return "Command"
    case .option: return "Option"
    case .control: return "Control"
    case .shift: return "Shift"
    case .system: return "Windows key"
    }
  }
}

/// A key the deck offers: a driver key name, drawn with a symbol or a label.
struct MacDesktopDeckKey: Identifiable, Hashable {
  var id: String { key }
  let key: String
  let symbol: String?
  let label: String
  /// Repeats while held (arrows, delete).
  var repeats = false

  static let escape = MacDesktopDeckKey(key: "escape", symbol: nil, label: "esc")
  static let tab = MacDesktopDeckKey(key: "tab", symbol: "arrow.right.to.line", label: "Tab")
  static let left = MacDesktopDeckKey(key: "left", symbol: "arrow.left", label: "Left", repeats: true)
  static let up = MacDesktopDeckKey(key: "up", symbol: "arrow.up", label: "Up", repeats: true)
  static let down = MacDesktopDeckKey(key: "down", symbol: "arrow.down", label: "Down", repeats: true)
  static let right = MacDesktopDeckKey(key: "right", symbol: "arrow.right", label: "Right", repeats: true)
  static let returnKey = MacDesktopDeckKey(key: "return", symbol: "return", label: "Return")
  static let delete = MacDesktopDeckKey(key: "backspace", symbol: "delete.left", label: "Delete", repeats: true)
  static let backspace = MacDesktopDeckKey(key: "backspace", symbol: "delete.left", label: "Backspace", repeats: true)
  static let forwardDelete = MacDesktopDeckKey(key: "forwarddelete", symbol: nil, label: "Del", repeats: true)
  static let enter = MacDesktopDeckKey(key: "return", symbol: "return", label: "Enter")
  static let home = MacDesktopDeckKey(key: "home", symbol: nil, label: "Home")
  static let end = MacDesktopDeckKey(key: "end", symbol: nil, label: "End")

  static let row: [MacDesktopDeckKey] = [.escape, .tab, .left, .up, .down, .right, .delete, .returnKey]
}

/// A one-tap chord in the deck's shortcut strip.
struct MacDesktopShortcut: Identifiable, Hashable {
  var id: String { title }
  let title: String
  let symbol: String
  let key: String
  let modifiers: [String]

  static func list(for family: MacDesktopHostFamily) -> [MacDesktopShortcut] {
    switch family {
    case .mac:
      return [
        MacDesktopShortcut(title: "Copy", symbol: "doc.on.doc", key: "c", modifiers: ["cmd"]),
        MacDesktopShortcut(title: "Paste", symbol: "doc.on.clipboard", key: "v", modifiers: ["cmd"]),
        MacDesktopShortcut(title: "Undo", symbol: "arrow.uturn.backward", key: "z", modifiers: ["cmd"]),
        MacDesktopShortcut(title: "Select all", symbol: "selection.pin.in.out", key: "a", modifiers: ["cmd"]),
        MacDesktopShortcut(title: "Find", symbol: "magnifyingglass", key: "f", modifiers: ["cmd"]),
        MacDesktopShortcut(title: "Save", symbol: "square.and.arrow.down", key: "s", modifiers: ["cmd"]),
        MacDesktopShortcut(title: "Switch app", symbol: "rectangle.stack", key: "tab", modifiers: ["cmd"]),
        MacDesktopShortcut(title: "Spotlight", symbol: "sparkle.magnifyingglass", key: "space", modifiers: ["cmd"]),
        MacDesktopShortcut(title: "New tab", symbol: "plus.square.on.square", key: "t", modifiers: ["cmd"]),
        MacDesktopShortcut(title: "Close window", symbol: "xmark.square", key: "w", modifiers: ["cmd"]),
      ]
    case .windows:
      return [
        MacDesktopShortcut(title: "Copy", symbol: "doc.on.doc", key: "c", modifiers: ["cmd"]),
        MacDesktopShortcut(title: "Paste", symbol: "doc.on.clipboard", key: "v", modifiers: ["cmd"]),
        MacDesktopShortcut(title: "Undo", symbol: "arrow.uturn.backward", key: "z", modifiers: ["cmd"]),
        MacDesktopShortcut(title: "Select all", symbol: "selection.pin.in.out", key: "a", modifiers: ["cmd"]),
        MacDesktopShortcut(title: "Find", symbol: "magnifyingglass", key: "f", modifiers: ["cmd"]),
        MacDesktopShortcut(title: "Save", symbol: "square.and.arrow.down", key: "s", modifiers: ["cmd"]),
        MacDesktopShortcut(title: "Switch app", symbol: "rectangle.stack", key: "tab", modifiers: ["option"]),
        MacDesktopShortcut(title: "Start", symbol: "square.grid.2x2", key: "escape", modifiers: ["cmd"]),
        MacDesktopShortcut(title: "Show desktop", symbol: "menubar.dock.rectangle", key: "d", modifiers: ["win"]),
        MacDesktopShortcut(title: "Rename", symbol: "character.cursor.ibeam", key: "f2", modifiers: []),
        MacDesktopShortcut(title: "Refresh", symbol: "arrow.clockwise", key: "f5", modifiers: []),
        MacDesktopShortcut(title: "New tab", symbol: "plus.square.on.square", key: "t", modifiers: ["cmd"]),
        MacDesktopShortcut(title: "Close window", symbol: "xmark.square", key: "f4", modifiers: ["option"]),
      ]
    case .linux:
      return [
        MacDesktopShortcut(title: "Copy", symbol: "doc.on.doc", key: "c", modifiers: ["cmd"]),
        MacDesktopShortcut(title: "Paste", symbol: "doc.on.clipboard", key: "v", modifiers: ["cmd"]),
        MacDesktopShortcut(title: "Undo", symbol: "arrow.uturn.backward", key: "z", modifiers: ["cmd"]),
        MacDesktopShortcut(title: "Select all", symbol: "selection.pin.in.out", key: "a", modifiers: ["cmd"]),
        MacDesktopShortcut(title: "Find", symbol: "magnifyingglass", key: "f", modifiers: ["cmd"]),
        MacDesktopShortcut(title: "Save", symbol: "square.and.arrow.down", key: "s", modifiers: ["cmd"]),
        MacDesktopShortcut(title: "Switch app", symbol: "rectangle.stack", key: "tab", modifiers: ["option"]),
        MacDesktopShortcut(title: "Terminal paste", symbol: "terminal", key: "v", modifiers: ["cmd", "shift"]),
        MacDesktopShortcut(title: "Rename", symbol: "character.cursor.ibeam", key: "f2", modifiers: []),
        MacDesktopShortcut(title: "Refresh", symbol: "arrow.clockwise", key: "f5", modifiers: []),
        MacDesktopShortcut(title: "New tab", symbol: "plus.square.on.square", key: "t", modifiers: ["cmd"]),
        MacDesktopShortcut(title: "Close window", symbol: "xmark.square", key: "f4", modifiers: ["option"]),
      ]
    }
  }
}

/// A hardware key press to a driver key name, or nil for a modifier on its
/// own (the chord is the next key, which carries the flags). Mirrors the
/// desktop pane's `macDesktopNamedKey`.
func macDesktopDriverKeyName(_ key: UIKey) -> String? {
  switch key.keyCode {
  case .keyboardReturnOrEnter, .keypadEnter: return "return"
  case .keyboardTab: return "tab"
  case .keyboardDeleteOrBackspace: return "backspace"
  case .keyboardDeleteForward: return "forwarddelete"
  case .keyboardEscape: return "escape"
  case .keyboardSpacebar: return "space"
  case .keyboardLeftArrow: return "left"
  case .keyboardRightArrow: return "right"
  case .keyboardUpArrow: return "up"
  case .keyboardDownArrow: return "down"
  case .keyboardHome: return "home"
  case .keyboardEnd: return "end"
  case .keyboardPageUp: return "pageup"
  case .keyboardPageDown: return "pagedown"
  case .keyboardF1: return "f1"
  case .keyboardF2: return "f2"
  case .keyboardF3: return "f3"
  case .keyboardF4: return "f4"
  case .keyboardF5: return "f5"
  case .keyboardF6: return "f6"
  case .keyboardF7: return "f7"
  case .keyboardF8: return "f8"
  case .keyboardF9: return "f9"
  case .keyboardF10: return "f10"
  case .keyboardF11: return "f11"
  case .keyboardF12: return "f12"
  case .keyboardLeftGUI, .keyboardRightGUI, .keyboardLeftShift, .keyboardRightShift,
       .keyboardLeftAlt, .keyboardRightAlt, .keyboardLeftControl, .keyboardRightControl,
       .keyboardCapsLock:
    return nil
  default:
    let characters = key.charactersIgnoringModifiers.lowercased()
    return characters.count == 1 ? characters : nil
  }
}

/// A hardware key's modifier flags on the wire.
func macDesktopWireModifiers(_ flags: UIKeyModifierFlags) -> [String] {
  var modifiers: [String] = []
  if flags.contains(.command) { modifiers.append("cmd") }
  if flags.contains(.shift) { modifiers.append("shift") }
  if flags.contains(.alternate) { modifiers.append("option") }
  if flags.contains(.control) { modifiers.append("control") }
  return modifiers
}

// MARK: - Ordered sender

/// Every takeover input goes through here, one call at a time and in order.
///
/// Pointer moves coalesce to the latest point, and back-to-back scrolls the
/// same way and typed text merge, so a slow link sends less rather than
/// queueing a trail behind the finger. Keys and clicks never merge, and are
/// only dropped with the whole backlog once it falls too far behind
/// (`LiveInputQueue`), which the person is told about.
/// A refusal that says the lease is gone stops everything and tells the
/// holder, so the deck goes away instead of typing into nothing.
@MainActor
final class MacDesktopInputSender {
  private let laneId: String
  private let controllerId: String
  private weak var holder: MacDesktopControlHolder?
  private let queue = LiveInputQueue<MacDesktopControlEvent>()
  private let send: @MainActor (String, [String: Any]) async throws -> Void
  /// Bumped by `cancelAll`, so an answer from before it reports nothing.
  private var generation = 0

  /// A held `buttonDown` left for the host, then its answer (nil: done).
  /// A refused held press is the relay's to settle, never a notice here.
  var onDownWentOut: (@MainActor () -> Void)?
  var onDownAnswered: (@MainActor (Error?) -> Void)?
  /// Unsent input was dropped because the link fell behind.
  var onDropped: (@MainActor () -> Void)?

  init(
    laneId: String,
    controllerId: String,
    holder: MacDesktopControlHolder,
    send: @escaping @MainActor (String, [String: Any]) async throws -> Void
  ) {
    self.laneId = laneId
    self.controllerId = controllerId
    self.holder = holder
    self.send = send
  }

  func enqueue(_ event: MacDesktopControlEvent) {
    guard holder?.controlling == true else { return }
    let replacesPrevious: Bool
    if case .move = event { replacesPrevious = true } else { replacesPrevious = false }
    queue.enqueue(event, replacesPrevious: replacesPrevious, merge: Self.merge, send: { [weak self] next in
      guard let self else { return }
      guard self.holder?.controlling == true else {
        self.cancelAll()
        return
      }
      let call = MacDesktopControlWire.call(laneId: self.laneId, controllerId: self.controllerId, event: next)
      let generation = self.generation
      let isDown: Bool
      let isHeld: Bool
      switch next {
      case .buttonDown: isDown = true; isHeld = true
      case .buttonUp: isDown = false; isHeld = true
      default: isDown = false; isHeld = false
      }
      if isDown { self.onDownWentOut?() }
      do {
        try await self.send(self.laneId, call)
      } catch {
        guard isHeld, !macDesktopInputLostLease(error) else { throw error }
        if isDown, generation == self.generation { self.onDownAnswered?(error) }
        return
      }
      if isDown, generation == self.generation { self.onDownAnswered?(nil) }
    }, onFailure: { [weak self] error in
      // A single refused point or unsupported key leaves the lease intact.
      guard macDesktopInputLostLease(error) else { return }
      self?.cancelAll()
      self?.holder?.leaseLost(notice: "Control ended. The screen is back with its holder.")
    }, onOverflow: { [weak self] _ in
      // Control stays; the person sees why their last input did not land.
      self?.holder?.notice = "The connection fell behind. Unsent input was dropped."
      self?.onDropped?()
    })
  }

  /// A call is in flight or input is waiting. Key repeats skip while busy.
  var isBusy: Bool { queue.isBusy }

  func cancelAll() {
    generation += 1
    queue.cancelAll()
  }

  private static func merge(_ last: MacDesktopControlEvent, _ next: MacDesktopControlEvent) -> MacDesktopControlEvent? {
    switch (last, next) {
    case (.move, .move(let point)):
      return .move(point)
    case (.scroll(_, let a, let amountA), .scroll(let point, let b, let amountB)) where a == b && amountA + amountB <= 50:
      return .scroll(point, direction: b, amount: amountA + amountB)
    case (.type(let a), .type(let b)) where a.utf8.count + b.utf8.count < 2_000:
      return .type(a + b)
    default:
      return nil
    }
  }
}

/// The host cannot hold a button at all (an older host, a Windows screen, a
/// paired computer): later presses go out whole. A host that only cannot hold
/// keys with one (Linux) is a refusal, not this.
func macDesktopInputUnsupported(_ error: Error) -> Bool {
  let nsError = error as NSError
  let code = (nsError.userInfo["ADEErrorCode"] as? String ?? "").uppercased()
  let message = nsError.localizedDescription
  if message.contains("cannot hold keys") { return false }
  return code.contains("MAC_DESKTOP_UNSUPPORTED_PLATFORM")
    || message.contains("does not support 'mouseDown'")
    || message.contains("does not support 'mouseUp'")
    || message.contains("cannot hold a mouse button")
    || message.contains("is not a real-input command")
    || message.contains("is not an input command")
}

/// The host refused because this phone no longer holds the screen.
func macDesktopInputLostLease(_ error: Error) -> Bool {
  let nsError = error as NSError
  let code = (nsError.userInfo["ADEErrorCode"] as? String ?? "").uppercased()
  let message = nsError.localizedDescription.uppercased()
  let codes = ["MAC_DESKTOP_INPUT_LEASE_REQUIRED", "MAC_DESKTOP_USER_HAS_CONTROL", "MAC_DESKTOP_LEASE_HELD_BY_OTHER", "WINDOWS_DESKTOP_HELD"]
  return codes.contains { code.contains($0) || message.hasPrefix($0) }
}

// MARK: - UIKit surfaces

/// A view that reports raw touches, every finger, with no gesture
/// recognizers between: the trackpad's and the picture's rules are their own.
final class MacDesktopTouchView: UIView {
  var onBegan: (([MacDesktopTouchSample], TimeInterval) -> Void)?
  var onMoved: (([MacDesktopTouchSample], TimeInterval) -> Void)?
  var onEnded: (([Int], TimeInterval) -> Void)?
  var onCancelled: (() -> Void)?
  /// The hardware keyboard's held modifiers as a touch lands (⌘-tap).
  var onModifiers: ((UIKeyModifierFlags) -> Void)?

  override init(frame: CGRect) {
    super.init(frame: frame)
    isMultipleTouchEnabled = true
    isExclusiveTouch = false
    backgroundColor = .clear
  }

  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  private func samples(_ touches: Set<UITouch>) -> [MacDesktopTouchSample] {
    touches.map { MacDesktopTouchSample(id: ObjectIdentifier($0).hashValue, location: $0.location(in: self)) }
  }

  override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent?) {
    onModifiers?(event?.modifierFlags ?? [])
    onBegan?(samples(touches), event?.timestamp ?? ProcessInfo.processInfo.systemUptime)
  }

  override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent?) {
    // Coalesced touches give the stroke at the screen's full sample rate,
    // which is what makes a slow stroke land on the point it was aimed at.
    // Only the last sample of each finger is applied, after the earlier
    // ones in order.
    var steps: [[MacDesktopTouchSample]] = []
    for touch in touches {
      let id = ObjectIdentifier(touch).hashValue
      let coalesced = event?.coalescedTouches(for: touch) ?? [touch]
      for (index, sample) in coalesced.enumerated() {
        if steps.count <= index { steps.append([]) }
        steps[index].append(MacDesktopTouchSample(id: id, location: sample.location(in: self)))
      }
    }
    let time = event?.timestamp ?? ProcessInfo.processInfo.systemUptime
    for step in steps { onMoved?(step, time) }
  }

  override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent?) {
    onEnded?(touches.map { ObjectIdentifier($0).hashValue }, event?.timestamp ?? ProcessInfo.processInfo.systemUptime)
    onModifiers?([])
  }

  override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent?) {
    onModifiers?([])
    onCancelled?()
  }
}

struct MacDesktopTouchSurface: UIViewRepresentable {
  var onBegan: ([MacDesktopTouchSample], TimeInterval) -> Void
  var onMoved: ([MacDesktopTouchSample], TimeInterval) -> Void
  var onEnded: ([Int], TimeInterval) -> Void
  var onCancelled: () -> Void
  var onModifiers: ((UIKeyModifierFlags) -> Void)? = nil

  func makeUIView(context: Context) -> MacDesktopTouchView {
    let view = MacDesktopTouchView()
    update(view)
    return view
  }

  func updateUIView(_ uiView: MacDesktopTouchView, context: Context) {
    update(uiView)
  }

  private func update(_ view: MacDesktopTouchView) {
    view.onBegan = onBegan
    view.onMoved = onMoved
    view.onEnded = onEnded
    view.onCancelled = onCancelled
    view.onModifiers = onModifiers
  }
}

/// The phone's keyboard, typing straight onto the lane's screen.
///
/// Becomes first responder while the deck's keyboard key is on, which raises
/// the system keyboard. Letters go out as text (IME and dictation output
/// arrive whole), Delete and Return as keys. A hardware keyboard's chords
/// (⌘C, arrows) go out as keys with their modifiers; Esc stays the way out of
/// control, as everywhere else on the picture.
final class MacDesktopKeyCaptureView: UIView, UIKeyInput {
  var onText: ((String) -> Void)?
  var onKey: ((String, [String]) -> Void)?
  var onEscape: (() -> Void)?
  var onFocusChange: ((Bool) -> Void)?
  var wantsKeyboard = false {
    didSet {
      if wantsKeyboard {
        // Let SwiftUI release hardware focus before UIKit claims it. Doing
        // both in one update immediately dismisses the software keyboard.
        DispatchQueue.main.async { [weak self] in self?.syncFirstResponder() }
      } else {
        syncFirstResponder()
      }
    }
  }

  var autocorrectionType: UITextAutocorrectionType = .no
  var autocapitalizationType: UITextAutocapitalizationType = .none
  var spellCheckingType: UITextSpellCheckingType = .no
  var smartQuotesType: UITextSmartQuotesType = .no
  var smartDashesType: UITextSmartDashesType = .no
  var smartInsertDeleteType: UITextSmartInsertDeleteType = .no
  var keyboardAppearance: UIKeyboardAppearance = .dark
  var returnKeyType: UIReturnKeyType = .default

  override var canBecomeFirstResponder: Bool { true }
  var hasText: Bool { true }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    syncFirstResponder()
  }

  private func syncFirstResponder() {
    guard window != nil else { return }
    if wantsKeyboard, !isFirstResponder {
      if becomeFirstResponder() { onFocusChange?(true) }
    } else if !wantsKeyboard, isFirstResponder {
      if resignFirstResponder() { onFocusChange?(false) }
    }
  }

  override func resignFirstResponder() -> Bool {
    let resigned = super.resignFirstResponder()
    if resigned, wantsKeyboard {
      // The system took the keyboard (another field, a sheet): say so.
      onFocusChange?(false)
    }
    return resigned
  }

  func insertText(_ text: String) {
    if text == "\n" {
      onKey?("return", [])
    } else if text == "\t" {
      onKey?("tab", [])
    } else if !text.isEmpty {
      onText?(text)
    }
  }

  func deleteBackward() {
    onKey?("backspace", [])
  }

  override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
    var unhandled = Set<UIPress>()
    for press in presses {
      guard let key = press.key else {
        unhandled.insert(press)
        continue
      }
      if key.keyCode == .keyboardEscape {
        onEscape?()
        continue
      }
      let modifiers = macDesktopWireModifiers(key.modifierFlags)
      let chord = modifiers.contains("cmd") || modifiers.contains("control") || modifiers.contains("option")
      // Printable keys without a chord reach `insertText` through the
      // responder chain; chords and named keys go out here.
      guard let named = macDesktopDriverKeyName(key), chord || named.count > 1 else {
        unhandled.insert(press)
        continue
      }
      onKey?(named, modifiers)
    }
    if !unhandled.isEmpty { super.pressesBegan(unhandled, with: event) }
  }
}

struct MacDesktopKeyCapture: UIViewRepresentable {
  var wantsKeyboard: Bool
  var onText: (String) -> Void
  var onKey: (String, [String]) -> Void
  var onEscape: () -> Void
  var onFocusChange: (Bool) -> Void

  func makeUIView(context: Context) -> MacDesktopKeyCaptureView {
    let view = MacDesktopKeyCaptureView()
    update(view)
    return view
  }

  func updateUIView(_ uiView: MacDesktopKeyCaptureView, context: Context) {
    update(uiView)
  }

  static func dismantleUIView(_ uiView: MacDesktopKeyCaptureView, coordinator: ()) {
    uiView.onFocusChange = nil
    uiView.wantsKeyboard = false
  }

  private func update(_ view: MacDesktopKeyCaptureView) {
    view.onText = onText
    view.onKey = onKey
    view.onEscape = onEscape
    view.onFocusChange = onFocusChange
    if view.wantsKeyboard != wantsKeyboard { view.wantsKeyboard = wantsKeyboard }
  }
}
