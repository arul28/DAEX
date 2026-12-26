import CoreGraphics
import CoreMotion
import Foundation
import SwiftUI
import UIKit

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
