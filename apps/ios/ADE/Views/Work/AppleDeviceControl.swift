import CoreGraphics
import CoreMotion
import Foundation
import SwiftUI
import UIKit

// MARK: - Modes

/// What a touch on the simulator's picture does.
///
/// Watching is the default and the state the viewer falls back to whenever it
/// cannot be sure a touch would land where the person meant: backgrounded,
/// disconnected, stalled, or the device claimed by an agent's chat. A touch
/// that travels from a pocket to someone's Mac is worse than useless, so
/// controlling is something a person asks for and the viewer gives back.
enum AppleDeviceViewerMode: Equatable {
  case watching
  case controlling
}

/// Why the viewer cannot offer Control right now, in the words it shows.
///
/// Nil from `appleDeviceControlBlocker` means Control may be offered. Ordered
/// by what the person can do about it: an update, then a claim they can see,
/// then a picture that is not live yet.
func appleDeviceControlBlocker(
  hostSupportsControl: Bool,
  hasTicket: Bool,
  pointMetrics: CGSize?,
  ownsDevice: Bool,
  owner: AppleDeviceStatusOwner?,
  streaming: Bool
) -> String? {
  // Both are an older Mac: no input commands, or a ticket without points.
  // No ticket at all is not one: the stream has not started (or the Mac
  // refused it, and the viewer already shows why), so nothing is known yet.
  let hasMetrics = pointMetrics.map { $0.width > 0 && $0.height > 0 } ?? false
  guard hostSupportsControl, hasMetrics || !hasTicket else {
    return "Update \(Brand.name) on your Mac to control its simulator from here."
  }
  guard ownsDevice else {
    return "This simulator isn't this lane's own, so it's watch-only."
  }
  if let label = appleDeviceOwnerLabel(owner) {
    return "\(label) is driving this simulator. You can watch."
  }
  guard streaming, hasMetrics else {
    return "Control turns on once the picture is live."
  }
  return nil
}

/// The claim that keeps this viewer from driving, or nil when there is none.
///
/// A claim by the chat the viewer was opened from is not one: that chat's own
/// desktop pane may drive its device, and so may its viewer. The host applies
/// the same rule to the `chatSessionId` the input carries.
func appleDeviceForeignOwner(
  _ owner: AppleDeviceStatusOwner?,
  viewerChatSessionId: String?
) -> AppleDeviceStatusOwner? {
  guard let owner, let claimant = owner.chatSessionId, !claimant.isEmpty else { return nil }
  if deviceClaimIsViewerChat(claimant, viewerChatSessionId: viewerChatSessionId) { return nil }
  return owner
}

/// Whether a device claim is the viewer's own chat. A chat's calls on another
/// machine are recorded there as `remote:<its machine's device>:<chat id>`
/// (desktop `foreignCallerSessionId`), so the simulator or emulator of its
/// work copy there is claimed under that id, not the bare chat id.
func deviceClaimIsViewerChat(_ claimant: String, viewerChatSessionId: String?) -> Bool {
  guard let viewer = viewerChatSessionId?.trimmingCharacters(in: .whitespacesAndNewlines), !viewer.isEmpty else {
    return false
  }
  if claimant == viewer { return true }
  let parts = claimant.split(separator: ":", omittingEmptySubsequences: false)
  return parts.count == 3 && parts[0] == "remote" && !parts[1].isEmpty && parts[2] == viewer
}

/// The chat id the viewer's touches carry. The host takes input only under the
/// claim's exact id, so the viewer's chat working through another machine
/// (`remote:<device>:<chat id>`) drives its device there under that id.
func appleDeviceInputChatSessionId(
  _ owner: AppleDeviceStatusOwner?,
  viewerChatSessionId: String?
) -> String? {
  if let claimant = owner?.chatSessionId, claimant != viewerChatSessionId,
     deviceClaimIsViewerChat(claimant, viewerChatSessionId: viewerChatSessionId) {
    return claimant
  }
  return viewerChatSessionId
}

// MARK: - Geometry

/// How far the phone turns the picture, clockwise, to make it readable.
///
/// Display only: nothing about the device on the Mac changes. It still matters
/// to a touch, which lands on the turned picture and has to be turned back
/// before it means a point on the device.
enum AppleDisplayRotation: Int, Equatable {
  case upright = 0
  case clockwise = 90
  case upsideDown = 180
  case counterclockwise = 270

  var isSideways: Bool { self == .clockwise || self == .counterclockwise }

  var degrees: Double { Double(rawValue) }

  /// This turn, then `other`.
  func adding(_ other: AppleDisplayRotation) -> AppleDisplayRotation {
    AppleDisplayRotation(rawValue: (rawValue + other.rawValue) % 360) ?? .upright
  }

  /// How far to turn a Duo's live panel so its picture reads upright, from how
  /// the guest says the picture sits on the framebuffer (the stream's posture
  /// note). The desktop's `appleScreenRotation`: a frame that already arrives
  /// wide has been turned for us and is not turned again.
  static func guestTurn(displayOrientation: String?, framePixels: CGSize) -> AppleDisplayRotation {
    guard let displayOrientation, framePixels.height >= framePixels.width else { return .upright }
    switch displayOrientation {
    case "landscape-left": return .clockwise
    case "landscape-right": return .counterclockwise
    case "portrait-upside-down": return .upsideDown
    default: return .upright
    }
  }

  /// How far a tall raw frame turns to sit on the phone's glass the way the
  /// panel itself scans, from where the glass's own "down" points in the
  /// window. Drawn so, the frame does not move on the glass when the window
  /// turns under it.
  static func glassTurn(down: CGVector) -> AppleDisplayRotation {
    if abs(down.dx) > abs(down.dy) { return down.dx < 0 ? .clockwise : .counterclockwise }
    return down.dy < 0 ? .upsideDown : .upright
  }

  /// The window orientation that stands the same way up as the guest's
  /// picture. A raw frame that already arrives wide is a landscape picture
  /// with no turn to read a side from, so either landscape fits it.
  func windowMask(framePixels: CGSize) -> UIInterfaceOrientationMask {
    guard framePixels.height >= framePixels.width else { return .landscape }
    switch self {
    case .upright: return .portrait
    case .clockwise: return .landscapeLeft
    case .upsideDown: return .portraitUpsideDown
    case .counterclockwise: return .landscapeRight
    }
  }
}

enum AppleDeviceTouchMapping {
  /// A picture this close to its container's shape fills it: the difference is
  /// rounding in the encoder's size, and would show as a sliver of black.
  static let snapTolerance: CGFloat = 0.015

  /// The aspect-fit rect a `content`-sized picture takes inside `container`,
  /// once it is turned by `rotation`. This is the box the person sees. With
  /// `snapsToFill`, a picture within `snapTolerance` of the container's shape
  /// takes all of it.
  static func pictureRect(
    container: CGSize,
    content: CGSize,
    rotation: AppleDisplayRotation,
    snapsToFill: Bool = false
  ) -> CGRect? {
    guard container.width > 0, container.height > 0 else { return nil }
    guard content.width > 0, content.height > 0 else { return nil }
    let drawn = rotation.isSideways ? CGSize(width: content.height, height: content.width) : content
    let aspect = drawn.width / drawn.height
    if snapsToFill, abs(aspect * container.height / container.width - 1) < snapTolerance {
      return CGRect(origin: .zero, size: container)
    }
    return LiveStageFit.rect(aspect: aspect, in: container)
  }

  /// A point inside the drawn picture, back to the same point on the RAW
  /// frame, both as 0...1 fractions.
  ///
  /// The inverse of the turn: a quarter clockwise puts the raw frame's
  /// top-left at the drawn picture's top-right. Mirrors
  /// `appleViewToFrameFraction` on the desktop.
  static func frameFraction(of point: CGPoint, in picture: CGRect, rotation: AppleDisplayRotation) -> CGPoint? {
    guard picture.width > 0, picture.height > 0 else { return nil }
    // Clamped rather than refused: a drag that leaves the picture should end
    // at the edge, not vanish and leave the device holding a touch.
    let x = min(max((point.x - picture.minX) / picture.width, 0), 1)
    let y = min(max((point.y - picture.minY) / picture.height, 0), 1)
    switch rotation {
    case .upright:
      return CGPoint(x: x, y: y)
    case .clockwise:
      return CGPoint(x: y, y: 1 - x)
    case .upsideDown:
      return CGPoint(x: 1 - x, y: 1 - y)
    case .counterclockwise:
      return CGPoint(x: 1 - y, y: x)
    }
  }

  /// Device POINTS for a fraction of the raw frame.
  ///
  /// `metrics` is the helper's own point size: the helper divides every touch
  /// by it to get back to a fraction of the frame, so this is the one product
  /// that lands where the finger was, whatever way up the picture is.
  static func devicePoint(frameFraction: CGPoint, metrics: CGSize) -> CGPoint {
    CGPoint(x: frameFraction.x * metrics.width, y: frameFraction.y * metrics.height)
  }

  /// The helper's current point metrics.
  ///
  /// The stream's config record carries the helper's metrics in PIXELS, and
  /// it is re-sent whenever they change — a Duo folding to its other panel.
  /// The ticket fixes the points-per-pixel ratio, which a fold does not
  /// change. A decoded frame size is deliberately not used: an app drawing
  /// landscape turns the framebuffer while the helper's metrics, and so the
  /// meaning of a touch, stay portrait.
  static func pointMetrics(
    configPixels: CGSize?,
    ticketPixels: CGSize?,
    ticketPoints: CGSize?
  ) -> CGSize? {
    guard
      let ticketPoints, ticketPoints.width > 0, ticketPoints.height > 0
    else { return nil }
    guard
      let configPixels, configPixels.width > 0, configPixels.height > 0,
      let ticketPixels, ticketPixels.width > 0, ticketPixels.height > 0
    else { return ticketPoints }
    return CGSize(
      width: configPixels.width * ticketPoints.width / ticketPixels.width,
      height: configPixels.height * ticketPoints.height / ticketPixels.height
    )
  }
}

// MARK: - Physical orientation, the glass and the window

/// 4-way physical orientation of the phone chassis, named in DAEX's wire
/// vocabulary (`portrait`, `portrait-upside-down`, `landscape-left`, `landscape-right`).
enum ApplePhysicalOrientation: String, Equatable {
  case portrait = "portrait"
  case portraitUpsideDown = "portrait-upside-down"
  case landscapeLeft = "landscape-left"
  case landscapeRight = "landscape-right"

  var isLandscape: Bool { self == .landscapeLeft || self == .landscapeRight }

  /// Converts UIKit's current scene interface orientation back to physical
  /// chassis orientation. The Duo's inner display is mounted a quarter turn from
  /// the cover, matching desktop `APPLE_DUO_INNER_ORIENTATION`.
  static func from(interfaceOrientation: UIInterfaceOrientation, isInnerDisplay: Bool) -> ApplePhysicalOrientation {
    if isInnerDisplay {
      switch interfaceOrientation {
      case .landscapeLeft: return .portrait
      case .portraitUpsideDown: return .landscapeLeft
      case .landscapeRight: return .portraitUpsideDown
      case .portrait: return .landscapeRight
      default: return .portrait
      }
    }
    switch interfaceOrientation {
    case .portraitUpsideDown: return .portraitUpsideDown
    case .landscapeLeft: return .landscapeLeft
    case .landscapeRight: return .landscapeRight
    default: return .portrait
    }
  }

  /// Classifies a normalized CoreMotion gravity vector `(gx, gy, gz)` with
  /// hysteresis so flat placement (`|gz| > 0.80`) or shallow tilts never flap.
  static func from(
    gravityX gx: Double,
    gravityY gy: Double,
    gravityZ gz: Double,
    current: ApplePhysicalOrientation?
  ) -> ApplePhysicalOrientation? {
    // Lying flat on a table: keep the last known orientation.
    if abs(gz) > 0.80 { return current }
    let threshold = 0.68
    if gy <= -threshold { return .portrait }
    if gy >= threshold { return .portraitUpsideDown }
    if gx >= threshold { return .landscapeLeft }
    if gx <= -threshold { return .landscapeRight }
    return current
  }
}

/// Turns the active `UIWindowScene`, whatever Orientation Lock says, via
/// `ADEOrientationLock.mask` + `requestGeometryUpdate`.
@MainActor
enum LiveStageSceneOrientation {
  static func currentInterfaceOrientation() -> UIInterfaceOrientation {
    activeScene()?.effectiveGeometry.interfaceOrientation ?? .portrait
  }

  fileprivate static func apply(_ mask: UIInterfaceOrientationMask) {
    // SwiftUI's controllers do not list upside down on a phone, and UIKit
    // raises an exception when the app and a controller share no orientation.
    // Portrait stays allowed beside it; a window that then stays upright is
    // still drawn right, because the picture is pinned to the glass.
    ADEOrientationLock.mask = mask == .portraitUpsideDown ? [.portrait, .portraitUpsideDown] : mask
    guard let scene = activeScene() else { return }
    refreshControllers(of: scene)
    let preferences = UIWindowScene.GeometryPreferences.iOS(interfaceOrientations: mask)
    // A refused turn leaves the window where it is. There is nothing to show.
    scene.requestGeometryUpdate(preferences, errorHandler: { _ in })
  }

  fileprivate static func restore() {
    ADEOrientationLock.mask = .all
    if let scene = activeScene() { refreshControllers(of: scene) }
  }

  private static func refreshControllers(of scene: UIWindowScene) {
    for window in scene.windows {
      var controller = window.rootViewController
      while let current = controller {
        current.setNeedsUpdateOfSupportedInterfaceOrientations()
        controller = current.presentedViewController
      }
    }
  }

  private static func activeScene() -> UIWindowScene? {
    let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
    return scenes.first { $0.activationState == .foregroundActive } ?? scenes.first
  }
}

/// One viewer's stage as it sits in the hand: where the physical glass is
/// under the window, and which way the window must stand while the phone drives
/// the simulator. It puts the window back only when it turned it itself, so it
/// never clears another viewer's lock.
@MainActor
final class LiveStageGlass: ObservableObject {
  /// The last turn seen. Published because a half turn of the window resizes
  /// nothing, and so redraws nothing by itself.
  @Published private var seen: AppleDisplayRotation = .upright
  /// The picture is pinned to the glass, so a turning window must not animate:
  /// the picture would swing with it and swing back.
  var pinned = false
  fileprivate weak var window: UIWindow?
  private var windowMask: UIInterfaceOrientationMask?

  /// How far a tall raw frame turns now to sit on the glass 1:1. Read live: the
  /// layout that a rotation causes must already use the new value.
  var turn: AppleDisplayRotation {
    guard let window, let glass = window.windowScene?.screen.fixedCoordinateSpace else { return seen }
    let origin = glass.convert(CGPoint.zero, to: window)
    let down = glass.convert(CGPoint(x: 0, y: 1), to: window)
    return .glassTurn(down: CGVector(dx: down.x - origin.x, dy: down.y - origin.y))
  }

  /// Redraws the stage if the window turned since the last look.
  func look() {
    let next = turn
    if next != seen { seen = next }
  }

  /// Holds the window at `mask`; nil gives it back to the phone.
  func holdWindow(_ mask: UIInterfaceOrientationMask?) {
    guard mask != windowMask else { return }
    windowMask = mask
    if let mask {
      LiveStageSceneOrientation.apply(mask)
    } else {
      LiveStageSceneOrientation.restore()
    }
  }
}

/// Tells `LiveStageGlass` which window the stage is in and when it turns.
struct LiveStageGlassProbe: UIViewControllerRepresentable {
  let glass: LiveStageGlass

  func makeUIViewController(context: Context) -> LiveStageGlassProbeController {
    LiveStageGlassProbeController(glass: glass)
  }

  func updateUIViewController(_ controller: LiveStageGlassProbeController, context: Context) {}
}

final class LiveStageGlassProbeController: UIViewController {
  /// Animations come back after this long even if the turn never reports its
  /// end: nothing else in the app may stay without them.
  private static let turnLimit: TimeInterval = 0.8

  private let glass: LiveStageGlass
  private var animationsHeld = false
  /// A half turn changes no size, so nothing below lays out for it.
  private var geometry: NSKeyValueObservation?
  private weak var followed: UIWindowScene?

  init(glass: LiveStageGlass) {
    self.glass = glass
    super.init(nibName: nil, bundle: nil)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = .clear
    view.isUserInteractionEnabled = false
  }

  override func viewDidLayoutSubviews() {
    super.viewDidLayoutSubviews()
    noteWindow()
  }

  override func viewSafeAreaInsetsDidChange() {
    super.viewSafeAreaInsetsDidChange()
    noteWindow()
  }

  override func viewDidDisappear(_ animated: Bool) {
    super.viewDidDisappear(animated)
    releaseAnimations()
  }

  override func viewWillTransition(to size: CGSize, with coordinator: any UIViewControllerTransitionCoordinator) {
    let window = view.window?.bounds.size ?? .zero
    let turns = abs(size.width - window.height) < 1 && abs(size.height - window.width) < 1
    // Without the animation the window and the picture both take their new
    // places in one frame, which on the glass is no movement at all.
    if glass.pinned, turns, UIView.areAnimationsEnabled {
      animationsHeld = true
      UIView.setAnimationsEnabled(false)
      DispatchQueue.main.asyncAfter(deadline: .now() + Self.turnLimit) { [self] in releaseAnimations() }
    }
    super.viewWillTransition(to: size, with: coordinator)
    coordinator.animate(alongsideTransition: nil) { [self] _ in
      releaseAnimations()
      noteWindow()
    }
  }

  private func releaseAnimations() {
    guard animationsHeld else { return }
    animationsHeld = false
    UIView.setAnimationsEnabled(true)
  }

  private func noteWindow() {
    if let window = view.window {
      glass.window = window
      if let scene = window.windowScene, scene !== followed {
        followed = scene
        geometry = scene.observe(\.effectiveGeometry) { [weak glass] _, _ in
          DispatchQueue.main.async { glass?.look() }
        }
      }
    }
    // Not in place: this runs inside a layout pass, which must not publish.
    DispatchQueue.main.async { [glass] in glass.look() }
  }
}

/// Reads how the phone is held, 4 ways, from CoreMotion while a viewer is full
/// screen, whatever Orientation Lock says.
///
/// A sensor only. The simulator is told how the phone is held, its guest
/// decides whether to turn, and the window follows the guest
/// (`LiveStageGlass`). A window that followed gravity instead would turn under
/// an app that stays portrait, and letterbox it.
@MainActor
final class LiveStageGravityOrientationObserver: ObservableObject {
  @Published private(set) var orientation: ApplePhysicalOrientation?

  private let motion = CMMotionManager()
  private var active = false

  func update(active: Bool, isInnerDisplay: Bool) {
    guard active != self.active else { return }
    if active {
      start(isInnerDisplay: isInnerDisplay)
    } else {
      stop()
    }
  }

  func stop() {
    active = false
    if motion.isDeviceMotionActive {
      motion.stopDeviceMotionUpdates()
    }
  }

  private func start(isInnerDisplay: Bool) {
    active = true
    if orientation == nil {
      orientation = ApplePhysicalOrientation.from(
        interfaceOrientation: LiveStageSceneOrientation.currentInterfaceOrientation(),
        isInnerDisplay: isInnerDisplay
      )
    }
    guard motion.isDeviceMotionAvailable else { return }
    motion.deviceMotionUpdateInterval = 0.1
    motion.startDeviceMotionUpdates(to: .main) { [weak self] data, _ in
      guard let self, let gravity = data?.gravity else { return }
      Task { @MainActor [weak self] in
        self?.handleGravity(x: gravity.x, y: gravity.y, z: gravity.z)
      }
    }
  }

  private func handleGravity(x: Double, y: Double, z: Double) {
    guard active else { return }
    guard let next = ApplePhysicalOrientation.from(gravityX: x, gravityY: y, gravityZ: z, current: orientation),
          next != orientation else { return }
    orientation = next
  }

  deinit {
    if motion.isDeviceMotionActive {
      motion.stopDeviceMotionUpdates()
    }
  }
}

// MARK: - Fold mirroring

/// Where a Duo simulator should be folded to match the phone in the person's
/// hand, while they control it: closed, tent, or open at the phone's hinge
/// angle, turned so its live picture runs the way the phone's does.
struct AppleFoldTarget: Equatable {
  /// A Device Hub pose (`tent`), or nil for a raw angle.
  var pose: String?
  /// The hinge, in degrees, when there is no pose.
  var angle: Double?
  /// The 4-way physical orientation to send atomically alongside the fold.
  var askedOrientation: String?
  /// Which panel this target expects to light (`"inner"` or `"cover"`).
  var expectedScreen: String?

  /// True for intermediate hinge angles or Tent (debounced so fast open/close
  /// motions commit cleanly to 0° or 180° without triggering intermediate poses).
  var isPartialOrTent: Bool {
    if pose == "tent" { return true }
    if let angle { return angle > 0 && angle < 180 }
    return false
  }

  /// Whether the live panel's picture runs wider than tall for this target.
  var wantsWidePicture: Bool? {
    guard let askedOrientation else { return nil }
    let chassisPortrait = askedOrientation == "portrait" || askedOrientation == "portrait-upside-down"
    if expectedScreen == "cover" { return !chassisPortrait }
    // Inner panel is mounted 90° from the chassis: upright chassis is wide.
    return chassisPortrait
  }

  /// Intent-based fold target using full 4-way physical orientation:
  /// - Inner display: >= 160° snaps cleanly to flat 180° (eliminating 5° hand-hold
  ///   network spam); partial angles quantize to 15° steps in 75°...150°.
  /// - Cover display: only 50°...125° requests Tent; holding a closed cover sideways
  ///   or closing past 25° stays cleanly closed (`angle: 0`) with 4-way rotation.
  static func mirroring(
    isInnerDisplay: Bool,
    physicalOrientation: ApplePhysicalOrientation,
    hingeAngle: Double?,
    phoneFolds: Bool
  ) -> AppleFoldTarget? {
    guard phoneFolds else { return nil }
    if isInnerDisplay {
      let resolvedAngle: Double
      if let hingeAngle, hingeAngle < 160 {
        let clamped = min(150, max(75, hingeAngle))
        resolvedAngle = (clamped / 15).rounded() * 15
      } else {
        resolvedAngle = 180
      }
      return AppleFoldTarget(
        pose: nil,
        angle: resolvedAngle,
        askedOrientation: physicalOrientation.rawValue,
        expectedScreen: "inner"
      )
    }
    if let hingeAngle, (50...125).contains(hingeAngle) {
      return AppleFoldTarget(pose: "tent", angle: nil, askedOrientation: nil, expectedScreen: "cover")
    }
    return AppleFoldTarget(
      pose: nil,
      angle: 0,
      askedOrientation: physicalOrientation.rawValue,
      expectedScreen: "cover"
    )
  }

  /// Backwards-compatible overload when only `isLandscape` is known.
  static func mirroring(
    isInnerDisplay: Bool,
    isLandscape: Bool,
    hingeAngle: Double?,
    phoneFolds: Bool
  ) -> AppleFoldTarget? {
    let physical: ApplePhysicalOrientation = isInnerDisplay
      ? (isLandscape ? .portrait : .landscapeLeft)
      : (isLandscape ? .landscapeLeft : .portrait)
    return mirroring(
      isInnerDisplay: isInnerDisplay,
      physicalOrientation: physical,
      hingeAngle: hingeAngle,
      phoneFolds: phoneFolds
    )
  }

  /// The fold half alone, to tell whether a new target moves the hinge.
  var fold: AppleFoldTarget { AppleFoldTarget(pose: pose, angle: angle, askedOrientation: nil, expectedScreen: expectedScreen) }
}

/// How the phone in the hand is folded and held.
struct ApplePhoneHold: Equatable {
  /// The hinge as the sensor reads it. Nil where the phone does not say, which
  /// on the cover screen means closed.
  var angle: Double?
  /// The inner display is the one that is on.
  var inner = false
  /// How the phone is held (`ApplePhysicalOrientation`).
  var orientation: String?

  var panel: String { inner ? "inner" : "cover" }
  /// Where the hinge ends up on this panel.
  var end: Double { inner ? 180 : 0 }
  /// The hinge, inside what the host takes.
  var degrees: Double { min(180, max(0, angle ?? end)) }
}

/// Moves a Duo simulator's hinge with the phone's own, as it moves: the raw
/// angle goes out on the video socket, with no debounce and no steps.
///
/// Two things happen only once the hinge rests. The cover screen propped
/// between 50 and 125 degrees is a tent, a pose of its own and not an angle.
/// And the two hinges change panel at slightly different angles, so a phone
/// that stops between them could leave the simulator on its other panel; that
/// one is folded all the way, by a command that answers.
@MainActor
final class AppleLiveHingeMirror {
  /// Sensor noise, in degrees. A hand never holds a hinge perfectly still.
  static let noise = 0.2
  /// How far a resting hinge may drift and still rest.
  static let steady = 2.0
  /// How far it must then move to be moving again.
  static let release = 6.0
  static let tentRange = 50.0...125.0
  static let tentAfter: TimeInterval = 0.32
  static let checkAfter: TimeInterval = 0.4
  /// A commanded fold takes this long to show in the stream.
  static let commitWait: TimeInterval = 1.5
  static let maxCommits = 3

  struct Output {
    var send: (_ angle: Double?, _ panel: String, _ orientation: String?, _ pose: String?) -> Void
    /// Folds with a command, all the way to the phone's end.
    var commit: (AppleFoldTarget) -> Void
    /// The panel that the stream shows now.
    var shownPanel: () -> String?
    /// The person moved the hinge, past any noise.
    var moved: () -> Void
  }

  /// What the simulator holds instead of the raw angle, until the hinge moves
  /// `release` degrees from where it rested.
  private enum Rest {
    case tent(at: Double)
    case end(at: Double)

    var angle: Double {
      switch self {
      case .tent(let angle), .end(let angle): return angle
      }
    }
  }

  private let output: Output
  private(set) var isRunning = false
  private var hold = ApplePhoneHold()
  /// The last angle that the sensor gave, for the moments when it gives none.
  private var lastAngle: Double?
  private var sent: ApplePhoneHold?
  private var rest: Rest?
  /// Where the hinge last really moved to, and when.
  private var anchor = 0.0
  private var movedAt: TimeInterval = 0
  private var commits = 0
  private var restTask: Task<Void, Never>?
  /// `restTask` waits for the simulator to fold, not for the hinge to rest.
  private var awaitsFold = false

  init(output: Output) {
    self.output = output
  }

  func start() {
    guard !isRunning else { return }
    isRunning = true
    noteMoved()
    stream()
  }

  func stop() {
    isRunning = false
    restTask?.cancel()
    restTask = nil
    awaitsFold = false
    rest = nil
    sent = nil
  }

  func update(_ next: ApplePhoneHold) {
    var next = next
    if let angle = next.angle {
      lastAngle = angle
    } else if next.inner, let lastAngle, lastAngle < 90 {
      // Folded shut, and the window has not moved to the cover screen yet.
      // Without this the simulator would swing open for that moment.
      next.angle = 0
    }
    let panelChanged = next.inner != hold.inner
    hold = next
    guard isRunning else { return }
    if panelChanged || abs(hold.degrees - anchor) > Self.steady { noteMoved() }
    if let held = rest {
      var letsGo = panelChanged || abs(hold.degrees - held.angle) > Self.release
      if case .tent = held, !Self.tentRange.contains(hold.degrees) { letsGo = true }
      if letsGo { rest = nil }
    }
    stream()
  }

  private func stream() {
    var next = hold
    switch rest {
    // Any raw angle would end the tent.
    case .tent: return
    case .end: next.angle = hold.end
    case nil: next.angle = hold.degrees
    }
    if let sent, sent.inner == next.inner, sent.orientation == next.orientation {
      let moved = abs(next.degrees - sent.degrees)
      let arrived = moved > 0 && (next.degrees == 0 || next.degrees == 180)
      guard moved >= Self.noise || arrived else { return }
    }
    sent = next
    output.send(next.angle, next.panel, next.orientation, nil)
  }

  private func noteMoved() {
    anchor = hold.degrees
    movedAt = ProcessInfo.processInfo.systemUptime
    commits = 0
    if isRunning { output.moved() }
    guard restTask == nil || awaitsFold else { return }
    restTask?.cancel()
    awaitsFold = false
    restTask = Task { [weak self] in
      while !Task.isCancelled, let wait = self?.checkRest() {
        try? await Task.sleep(for: .seconds(wait))
      }
    }
  }

  /// One look at the hinge: how long until the next, or nil when it rests and
  /// the simulator agrees with it.
  private func checkRest() -> TimeInterval? {
    let still = ProcessInfo.processInfo.systemUptime - movedAt
    if still < Self.tentAfter { return Self.tentAfter - still }
    if rest == nil, !hold.inner, let angle = hold.angle, Self.tentRange.contains(angle) {
      rest = .tent(at: angle)
      sent = nil
      output.send(angle, hold.panel, nil, "tent")
      // The tent itself lights the cover. Look only after it had the time to,
      // or the check below would fold it shut.
      awaitsFold = true
      return Self.commitWait
    }
    if still < Self.checkAfter { return Self.checkAfter - still }
    if let shown = output.shownPanel(), shown != hold.panel, commits < Self.maxCommits {
      commits += 1
      rest = .end(at: hold.degrees)
      sent = nil
      output.commit(AppleFoldTarget(
        pose: nil,
        angle: hold.end,
        askedOrientation: hold.orientation,
        expectedScreen: hold.panel
      ))
      awaitsFold = true
      return Self.commitWait
    }
    awaitsFold = false
    restTask = nil
    return nil
  }
}

// MARK: - Gestures

/// What one control leaves the phone as. Device POINTS throughout.
enum AppleDeviceInput: Equatable {
  /// One phase of a live finger.
  case touch(phase: AppleTouchPhase, at: CGPoint, second: CGPoint? = nil)
  case tap(CGPoint)
  case drag(from: CGPoint, to: CGPoint, durationMs: Int)
  case type(String)
  /// A hardware button, by the helper's name (`home`, `lock`, …).
  case button(String)

  /// The sync command that carries it: `apple.input` for touches and text,
  /// the allowlisted `apple.invoke pressButton` for a button. Both carry the
  /// viewer's chat, which the host's ownership guard reads.
  func command(laneId: String, chatSessionId: String?) -> (action: String, args: [String: Any]) {
    var args: [String: Any] = ["laneId": laneId]
    if let chatSessionId { args["chatSessionId"] = chatSessionId }
    switch self {
    case .touch(let phase, let point, let second):
      if let second {
        args["x2"] = Self.round(second.x)
        args["y2"] = Self.round(second.y)
      }
      args["kind"] = "touch"
      args["phase"] = phase.rawValue
      args["x"] = Self.round(point.x)
      args["y"] = Self.round(point.y)
    case .tap(let point):
      args["kind"] = "tap"
      args["x"] = Self.round(point.x)
      args["y"] = Self.round(point.y)
    case .drag(let from, let to, let durationMs):
      args["kind"] = "drag"
      args["startX"] = Self.round(from.x)
      args["startY"] = Self.round(from.y)
      args["endX"] = Self.round(to.x)
      args["endY"] = Self.round(to.y)
      args["durationMs"] = durationMs
    case .type(let text):
      args["kind"] = "type"
      args["text"] = text
    case .button(let name):
      args["method"] = "pressButton"
      args["args"] = ["name": name]
      return ("apple.invoke", args)
    }
    return ("apple.input", args)
  }

  /// Device points to a tenth: finer than any finger, and short on the wire.
  private static func round(_ value: CGFloat) -> Double {
    (Double(value) * 10).rounded() / 10
  }
}

/// One finger on the picture, turned into ONE `apple.input` call.
///
/// The same rule as the desktop's `useAppleDeviceInput`: a press that did not
/// travel is a tap, one that did is a drag the Mac replays at its real
/// duration (so iOS reads a drag, not a flick). Sending a call per finger
/// sample would queue a trail of stale moves behind the finger on a slow link.
struct AppleDeviceGesture: Equatable {
  /// Travel, in device points, under which a gesture is a tap.
  static let tapSlopPoints: Double = 10
  static let minDragMs: Double = 60
  static let maxDragMs: Double = 2_000

  let start: CGPoint
  let startedAt: Date
  /// Sent as a live finger from its `begin`, so it must end the same way
  /// whatever happens to the stream meanwhile.
  var isLive = false
  private(set) var last: CGPoint
  private(set) var travel: Double = 0

  init(start: CGPoint, at date: Date) {
    self.start = start
    self.startedAt = date
    self.last = start
  }

  mutating func move(to point: CGPoint) {
    last = point
    travel = max(travel, hypot(point.x - start.x, point.y - start.y))
  }

  /// The finished gesture.
  func input(endingAt point: CGPoint, at date: Date) -> AppleDeviceInput {
    var finished = self
    finished.move(to: point)
    if finished.travel <= Self.tapSlopPoints {
      return .tap(finished.last)
    }
    let elapsed = date.timeIntervalSince(startedAt) * 1_000
    let durationMs = Int(min(Self.maxDragMs, max(Self.minDragMs, elapsed)).rounded())
    return .drag(from: start, to: finished.last, durationMs: durationMs)
  }
}

/// The phases of a live finger, as `apple.input` kind `touch` names them.
enum AppleTouchPhase: String, Equatable {
  case begin
  case move
  case end
}

/// The phone in the person's hand, as both device viewers see it.
enum PhoneInHand {
  /// Whether it folds. Sticky for the app's life: the front screen may not
  /// report the hinge.
  @MainActor static var folds = false
}

/// A live finger, sent as commands as it moves.
///
/// `begin` and `end` are never dropped and never reordered; a `move` that has
/// not left yet is replaced by the newer one, because a finger is where it is
/// now, not the trail behind it. On a slow link the device sees fewer points
/// along the way, never stale ones after the finger has moved on.
///
/// While a finger is down, its point is repeated every `heartbeat`. A finger
/// held still sends nothing of its own, and the host lifts a finger it has
/// not heard about for a few seconds (the guard against a phone that drops
/// off the network mid-gesture), so a long press would otherwise be cut short.
@MainActor
final class AppleLiveTouchSender {
  static let heartbeat: Duration = .milliseconds(500)

  private var pending: [(phase: AppleTouchPhase, point: CGPoint, second: CGPoint?)] = []
  private var inFlight = 0
  private var heldPoint: CGPoint?
  private var heldSecond: CGPoint?
  private var heartbeatTask: Task<Void, Never>?
  private let movesInFlight: Int
  private let send: (AppleTouchPhase, CGPoint, CGPoint?) async -> Void

  /// `movesInFlight` is how many moves may wait for their answer at once. More
  /// than one needs a host that handles input in arrival order; there, only a
  /// move ever waits, and never one with a lift behind it. With one, each call
  /// waits for the answer to the one before it.
  init(movesInFlight: Int = 1, send: @escaping (AppleTouchPhase, CGPoint, CGPoint?) async -> Void) {
    self.movesInFlight = movesInFlight
    self.send = send
  }

  func push(_ phase: AppleTouchPhase, at point: CGPoint, second: CGPoint? = nil) {
    heldSecond = phase == .end ? nil : second
    switch phase {
    case .begin:
      heldPoint = point
      startHeartbeat()
    case .move:
      heldPoint = point
    case .end:
      heldPoint = nil
      heartbeatTask?.cancel()
      heartbeatTask = nil
    }
    enqueue(phase, at: point, second: second)
  }

  private func enqueue(_ phase: AppleTouchPhase, at point: CGPoint, second: CGPoint?) {
    if phase == .move, let last = pending.last, last.phase == .move {
      pending[pending.count - 1] = (phase, point, second)
    } else {
      pending.append((phase, point, second))
    }
    drain()
  }

  private func startHeartbeat() {
    heartbeatTask?.cancel()
    heartbeatTask = Task { [weak self] in
      while !Task.isCancelled {
        try? await Task.sleep(for: Self.heartbeat)
        guard !Task.isCancelled, let self, let point = self.heldPoint else { return }
        self.enqueue(.move, at: point, second: self.heldSecond)
      }
    }
  }

  private var mustWait: Bool {
    guard inFlight >= movesInFlight else { return false }
    return movesInFlight == 1 || (pending.count == 1 && pending[0].phase == .move)
  }

  private func drain() {
    while !pending.isEmpty, !mustWait {
      let next = pending.removeFirst()
      inFlight += 1
      Task {
        await send(next.phase, next.point, next.second)
        inFlight -= 1
        drain()
      }
    }
  }
}

/// Where one or two fingers were at one moment, as fractions of the raw frame.
struct AppleLiveTouchSample: Equatable {
  /// The clock of `UITouch.timestamp`.
  var at: TimeInterval
  var first: CGPoint
  var second: CGPoint?
}

/// One gesture on the video socket: every sample the screen took, with the time
/// it took it, so the simulator can replay the finger's real speed. A flick is
/// its last few samples; sent as bare points, it arrives as a slow drag.
///
/// Nothing here waits for an answer. A finger held still repeats its point, for
/// the same reason as `AppleLiveTouchSender`.
@MainActor
final class AppleLiveGestureSender {
  /// The most samples in one message.
  static let maxSamples = 16

  private struct Gesture {
    let id: Int
    let startedAt: TimeInterval
    let screenID: Int?
    var last: AppleLiveTouchSample
    var lastMs = 0.0
  }

  private var gesture: Gesture?
  private var count = 0
  private var heartbeatTask: Task<Void, Never>?
  private let send: (_ gestureId: Int, _ phase: String, _ screenId: Int?, _ samples: [[Double]]) -> Void

  init(send: @escaping (_ gestureId: Int, _ phase: String, _ screenId: Int?, _ samples: [[Double]]) -> Void) {
    self.send = send
  }

  func begin(_ sample: AppleLiveTouchSample, screenID: Int?) {
    cancel()
    count += 1
    gesture = Gesture(id: count, startedAt: sample.at, screenID: screenID, last: sample)
    post("begin", [sample])
    heartbeatTask = Task { [weak self] in
      while !Task.isCancelled {
        try? await Task.sleep(for: AppleLiveTouchSender.heartbeat)
        guard !Task.isCancelled, let self else { return }
        self.repeatIfStill()
      }
    }
  }

  func move(_ samples: [AppleLiveTouchSample]) {
    guard gesture != nil, !samples.isEmpty else { return }
    post("move", samples)
  }

  /// The finger lifted; `samples` end where it did.
  func end(_ samples: [AppleLiveTouchSample]) {
    guard let gesture else { return }
    post("end", samples.isEmpty ? [gesture.last] : samples)
    forget()
  }

  /// Lifts the finger without a tap or a flick.
  func cancel() {
    guard let gesture else { return }
    post("cancel", [gesture.last])
    forget()
  }

  /// The socket the gesture was on is gone, and the host lifted its finger
  /// with it. The rest of the gesture means nothing to the next one.
  func forget() {
    gesture = nil
    heartbeatTask?.cancel()
    heartbeatTask = nil
  }

  private func repeatIfStill() {
    guard var sample = gesture?.last else { return }
    let now = ProcessInfo.processInfo.systemUptime
    guard now - sample.at >= 0.4 else { return }
    sample.at = now
    post("move", [sample])
  }

  private func post(_ phase: String, _ samples: [AppleLiveTouchSample]) {
    guard var current = gesture else { return }
    var rows: [[Double]] = []
    for sample in samples {
      current.lastMs = max(current.lastMs, (sample.at - current.startedAt) * 1_000)
      current.last = sample
      var row = [Self.round(current.lastMs, 100), Self.round(sample.first.x, 100_000), Self.round(sample.first.y, 100_000)]
      if let second = sample.second {
        row += [Self.round(second.x, 100_000), Self.round(second.y, 100_000)]
      }
      rows.append(row)
    }
    gesture = current
    // Everything before the last message of a long batch is movement. A
    // `begin` is one sample, so it is never split.
    while rows.count > Self.maxSamples {
      send(current.id, "move", current.screenID, Array(rows.prefix(Self.maxSamples)))
      rows.removeFirst(Self.maxSamples)
    }
    send(current.id, phase, current.screenID, rows)
  }

  private static func round(_ value: Double, _ steps: Double) -> Double {
    (value * steps).rounded() / steps
  }
}

/// Sends one value at a time and keeps only the newest value that waits, so
/// a hinge swung quickly sends where it is, not every step it passed.
/// `send` returns false to stop; a value that arrives later starts again.
@MainActor
final class LatestOnlySender<Value> {
  private var pending: Value?
  private var busy = false
  private let send: (Value) async -> Bool

  init(send: @escaping (Value) async -> Bool) {
    self.send = send
  }

  func push(_ value: Value) {
    pending = value
    guard !busy else { return }
    busy = true
    Task { await drain() }
  }

  /// Drops the value that waits, if any. A send in flight still finishes.
  func cancel() {
    pending = nil
  }

  private func drain() async {
    defer { busy = false }
    while let next = pending {
      pending = nil
      guard await send(next) else { return }
    }
  }
}

// MARK: - Speed

/// Tap-to-picture latency, measured on the phone.
///
/// The phone cannot see pixels (the decoder renders straight to the display
/// layer, by design), so "the picture changed" is read from the stream itself.
/// An idle simulator is captured at a 5 fps floor with tiny delta frames; a
/// change on screen starts a burst of frames a display refresh apart, and its
/// frames are several times the recent size. The first frame after a gesture
/// that shows either ends the sample. Measured on the Mac's own helper, both
/// signals fire on the first changed frame. A gesture that changes nothing on
/// screen produces no sample, and times out after `window` instead of lying.
struct AppleTapLatencyProbe {
  /// A frame this much larger than the recent average is a change on screen.
  static let changeFactor: Double = 3
  /// And at least this big: a near-empty frame doubling is still noise.
  static let minChangeBytes: Int = 1_500
  /// Frames closer than this are a burst, not the idle floor (~200 ms apart).
  static let burstGap: TimeInterval = 0.1
  static let window: TimeInterval = 2

  private var pendingSince: Date?
  /// Whether the stream was at its idle floor when the gesture left, which is
  /// the only time a burst means "this gesture changed the screen".
  private var idleAtSend = false
  private var lastFrameAt: Date?
  private var lastGap: TimeInterval?
  /// Exponential average of recent delta-frame sizes.
  private var averageBytes: Double = 0
  private var samples: [Double] = []

  /// A gesture just left the phone.
  mutating func gestureSent(at date: Date) {
    pendingSince = date
    let sinceLast = lastFrameAt.map { date.timeIntervalSince($0) } ?? .infinity
    idleAtSend = sinceLast >= Self.burstGap && (lastGap ?? .infinity) >= Self.burstGap
  }

  /// A decoded frame. Returns the latency in ms when it ends a sample.
  mutating func frame(bytes: Int, keyframe: Bool, at date: Date) -> Double? {
    let gap = lastFrameAt.map { date.timeIntervalSince($0) }
    defer {
      lastFrameAt = date
      lastGap = gap
      // Keyframes are large for their own reasons, and would teach the
      // average that every frame is a change.
      if !keyframe {
        averageBytes = averageBytes == 0 ? Double(bytes) : averageBytes * 0.9 + Double(bytes) * 0.1
      }
    }
    guard let since = pendingSince else { return nil }
    let elapsed = date.timeIntervalSince(since)
    if elapsed > Self.window {
      pendingSince = nil
      return nil
    }
    let threshold = max(Double(Self.minChangeBytes), averageBytes * Self.changeFactor)
    let burst = idleAtSend && (gap ?? .infinity) < Self.burstGap
    guard keyframe || burst || Double(bytes) >= threshold else { return nil }
    pendingSince = nil
    let ms = elapsed * 1_000
    samples.append(ms)
    if samples.count > 50 { samples.removeFirst(samples.count - 50) }
    return ms
  }

  /// The median of the recent samples, which one stray sample cannot move.
  var medianMs: Double? {
    guard !samples.isEmpty else { return nil }
    let sorted = samples.sorted()
    let mid = sorted.count / 2
    return sorted.count % 2 == 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid]
  }
}

/// Frames and bytes per second over a sliding second, for the speed readout.
struct AppleStreamRateMeter {
  private var events: [(at: Date, bytes: Int)] = []

  mutating func record(bytes: Int, at date: Date) {
    events.append((date, bytes))
    trim(now: date)
  }

  mutating func trim(now: Date) {
    let cutoff = now.addingTimeInterval(-1)
    if let firstKept = events.firstIndex(where: { $0.at >= cutoff }) {
      if firstKept > 0 { events.removeFirst(firstKept) }
    } else {
      events.removeAll()
    }
  }

  var framesPerSecond: Int { events.count }

  var kilobitsPerSecond: Double {
    Double(events.reduce(0) { $0 + $1.bytes }) * 8 / 1_000
  }
}
