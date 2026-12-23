import CoreGraphics
import Foundation
import SwiftUI

/// How this viewer's touches and folds reach the device.
enum AppleLiveInput {
  /// As sync commands: an older host, or one that refused.
  case unavailable
  /// The host was asked and has not answered. Touches are commands until then.
  case asking
  /// On the video socket.
  case active
}

/// A device viewer's touches and hinge on the video socket, for the simulator
/// and the emulator alike.
///
/// The host takes them only from a viewer that holds its control lease. The
/// lease is asked for over sync, which knows who the phone is and may refuse
/// it, and it runs out on its own: this asks again while the person controls.
/// Without one, each finger is a command, as before.
@MainActor
final class DeviceLiveInput {
  /// One question to the host. Built when it is asked, so that giving the lease
  /// back still goes out after the viewer is gone.
  typealias Grant = (_ viewerId: String, _ revoke: Bool) -> (() async -> Bool)?

  private(set) var state: AppleLiveInput = .unavailable {
    didSet {
      onChange(state)
      followPhone()
    }
  }
  /// The finger as commands, for a host without live input.
  let commands: AppleLiveTouchSender

  private let gesture: AppleLiveGestureSender
  private let hinge: AppleLiveHingeMirror
  private let grant: Grant
  private let onChange: (AppleLiveInput) -> Void

  private var leaseTask: Task<Void, Never>?
  /// Fires at the host lease's hard deadline so a hung renewal cannot leave
  /// `state == .active` after the host has already expired the grant.
  private var leaseExpiryTask: Task<Void, Never>?
  /// Whose lease `leaseTask` asks for. The host names each socket anew.
  private var leaseViewerId: String?

  /// The gesture under the finger went out on the socket. It ends the way it
  /// began, whatever happens to the lease meanwhile.
  private var gestureIsLive = false
  /// The phone's own fold. Published nowhere: it changes with every sensor
  /// reading and nothing on screen draws it.
  private var phoneHold = ApplePhoneHold()
  private var mirrorsPhone = false
  /// `phoneHold.angle` came from the sensor since the phone began to lead.
  private var readHinge = false

  /// The host forgets a lease after `leaseLength`. Two renewals fit in it.
  private static let leaseLength: Duration = .seconds(30)
  private static let leaseRenewal: Duration = .seconds(15)
  private static let leaseRetry: Duration = .seconds(3)

  init(
    socket: @escaping () -> AppleStreamSocket?,
    commands: AppleLiveTouchSender,
    hinge: AppleLiveHingeMirror.Output,
    grant: @escaping Grant,
    onChange: @escaping (AppleLiveInput) -> Void
  ) {
    self.commands = commands
    self.grant = grant
    self.onChange = onChange
    self.hinge = AppleLiveHingeMirror(output: hinge)
    gesture = AppleLiveGestureSender { gestureId, phase, screenId, samples in
      socket()?.sendLiveTouch(gestureId: gestureId, phase: phase, screenId: screenId, samples: samples)
    }
  }

  // MARK: Lease

  /// Asks the host to take this viewer's touches and folds on the video
  /// socket, and asks again every `leaseRenewal`. `ticket` is the running
  /// stream's while the person controls, else nil.
  func start(ticket: AppleStreamTicket?) {
    stopAsking()
    guard let ticket, ticket.liveInput == true, let viewerId = ticket.viewerId, !viewerId.isEmpty else {
      drop(to: .unavailable)
      return
    }
    if leaseViewerId != viewerId || state != .active { drop(to: .asking) }
    leaseViewerId = viewerId
    leaseTask = Task { [weak self] in
      let clock = ContinuousClock()
      var ends: ContinuousClock.Instant?
      while !Task.isCancelled {
        // Counted from before the question, so the phone's idea of the end is
        // never later than the host's.
        let asked = clock.now
        let granted = await self?.ask(viewerId) ?? false
        guard !Task.isCancelled, let self else { return }
        if granted {
          let deadline = asked + Self.leaseLength
          ends = deadline
          armExpiry(at: deadline, clock: clock)
          if state != .active { state = .active }
        } else if ends.map({ clock.now + Self.leaseRetry >= $0 }) ?? true {
          ends = nil
          drop(to: .unavailable)
        }
        try? await Task.sleep(for: granted || ends == nil ? Self.leaseRenewal : Self.leaseRetry)
      }
    }
  }

  /// The socket is gone, and the lease with it. The next one asks again.
  func suspend() {
    stopAsking()
    if state == .active { drop(to: .asking) }
  }

  /// Gives the lease back: the host lifts a finger that is still down.
  func end() {
    stopAsking()
    drop(to: .unavailable)
    guard let viewerId = leaseViewerId else { return }
    leaseViewerId = nil
    guard let revoke = grant(viewerId, true) else { return }
    Task { _ = await revoke() }
  }

  private func ask(_ viewerId: String) async -> Bool {
    await grant(viewerId, false)?() ?? false
  }

  private func stopAsking() {
    leaseTask?.cancel()
    leaseTask = nil
    leaseExpiryTask?.cancel()
    leaseExpiryTask = nil
  }

  private func armExpiry(at deadline: ContinuousClock.Instant, clock: ContinuousClock) {
    leaseExpiryTask?.cancel()
    leaseExpiryTask = Task { [weak self] in
      try? await clock.sleep(until: deadline)
      guard !Task.isCancelled, let self else { return }
      if state == .active { drop(to: .unavailable) }
    }
  }

  private func drop(to next: AppleLiveInput) {
    if next != .active {
      leaseExpiryTask?.cancel()
      leaseExpiryTask = nil
    }
    gesture.cancel()
    // Also stops the hinge.
    if state != next { state = next }
  }

  // MARK: Fingers

  /// A gesture begins. False when it goes out as commands instead.
  func begin(_ sample: AppleLiveTouchSample, screenID: Int?) -> Bool {
    gestureIsLive = state == .active
    if gestureIsLive { gesture.begin(sample, screenID: screenID) }
    return gestureIsLive
  }

  func move(_ samples: [AppleLiveTouchSample]) -> Bool {
    if gestureIsLive { gesture.move(samples) }
    return gestureIsLive
  }

  /// The finger lifts. `cancelled` lifts it without a tap or a flick.
  func end(_ samples: [AppleLiveTouchSample], cancelled: Bool) -> Bool {
    guard gestureIsLive else { return false }
    if cancelled { gesture.cancel() } else { gesture.end(samples) }
    return true
  }

  // MARK: The phone's own fold

  /// The phone's hinge at the sensor's own rate. Publishes nothing.
  func phoneHinge(_ angle: Double?) {
    readHinge = true
    phoneHold.angle = angle
    hinge.update(phoneHold)
  }

  /// The sensor reports changes only, so `roundedAngle` stands in for the hinge
  /// until its first reading.
  func phoneHeld(_ lead: PhoneLead, roundedAngle: Double?) {
    if !lead.mirrors { readHinge = false }
    if !readHinge { phoneHold.angle = roundedAngle }
    phoneHold.inner = lead.inner
    phoneHold.orientation = lead.orientation
    mirrorsPhone = lead.mirrors
    hinge.update(phoneHold)
    followPhone()
  }

  /// The person picked a pose by hand. It stays until the phone's hinge really
  /// moves: sensor noise alone must not undo it.
  func keepPickedPose() {
    hinge.keepPickedPose()
  }

  private func followPhone() {
    if mirrorsPhone, state == .active { hinge.start() } else { hinge.stop() }
  }
}

/// How the phone in the hand leads a foldable device.
struct PhoneLead: Equatable {
  /// The phone's inner display is on.
  var inner: Bool
  /// How the phone is held, or nil for a device that does not turn with it.
  var orientation: String? = nil
  /// The device follows the phone now.
  var mirrors: Bool
}

extension View {
  /// Hands `live` the phone's hinge at the sensor's own rate, and how it is held.
  func phoneLeads(_ live: DeviceLiveInput, _ lead: PhoneLead, roundedAngle: Double?) -> some View {
    duoRawHinge(isEnabled: lead.mirrors) { angle in live.phoneHinge(angle) }
      .onChange(of: lead, initial: true) { _, next in live.phoneHeld(next, roundedAngle: roundedAngle) }
  }
}

// MARK: - A model that takes fingers

/// What the picture's touch surface needs of a device viewer's model. The two
/// models differ only in what a command's point is measured in.
@MainActor
protocol DeviceTouchModel: AnyObject {
  var live: DeviceLiveInput { get }
  var stream: AppleStreamSession { get }
  var mode: AppleDeviceViewerMode { get }
  /// The size that a command's points span, or nil before it is known.
  var commandSize: CGSize? { get }
  /// The panel under the finger, as the stream numbers it.
  var touchScreenID: Int? { get }
  /// The host takes a second finger.
  var usesMultiTouch: Bool { get }
  /// The person used a control: the idle clock starts again.
  func noteControlActivity()
}

extension DeviceTouchModel {
  /// The person used the picture. The latency clock runs from where the finger lands.
  private func noteTouch(begins: Bool) {
    noteControlActivity()
    if begins { stream.latency.gestureSent(at: Date()) }
  }

  /// A finger, or a pair, lands on the picture.
  func beginTouch(_ sample: AppleLiveTouchSample) {
    guard mode == .controlling else { return }
    guard live.begin(sample, screenID: touchScreenID) else { return command(.begin, sample) }
    noteTouch(begins: true)
  }

  /// Every point that the screen took since the last call, oldest first.
  func moveTouch(_ samples: [AppleLiveTouchSample]) {
    guard mode == .controlling, let last = samples.last else { return }
    guard live.move(samples) else { return command(.move, last) }
    noteTouch(begins: false)
  }

  /// The finger lifts. `samples` end where it did; a gesture the phone took
  /// back (`cancelled`) lifts without a tap or a flick.
  func endTouch(_ samples: [AppleLiveTouchSample], cancelled: Bool) {
    guard !live.end(samples, cancelled: cancelled) else { return }
    if let last = samples.last {
      command(.end, last)
    } else {
      live.commands.liftIfHeld()
    }
  }

  /// The same finger as a command, in the device's own points.
  private func command(_ phase: AppleTouchPhase, _ sample: AppleLiveTouchSample) {
    guard let size = commandSize else {
      if phase == .end { live.commands.liftIfHeld() }
      return
    }
    touch(
      phase,
      at: AppleDeviceTouchMapping.devicePoint(frameFraction: sample.first, metrics: size),
      second: sample.second.map { AppleDeviceTouchMapping.devicePoint(frameFraction: $0, metrics: size) }
    )
  }

  /// A live finger on the picture, as commands. An `end` always goes out, so a
  /// finger is never left down.
  func touch(_ phase: AppleTouchPhase, at point: CGPoint, second: CGPoint? = nil) {
    guard mode == .controlling || phase == .end else { return }
    noteTouch(begins: phase == .begin)
    live.commands.push(phase, at: point, second: second)
  }
}

// MARK: - Surface

/// Contacts keep their original identities. Adding a second finger upgrades
/// the held gesture in place. Lifting either ends the pair, so the remaining
/// finger cannot become an accidental tap or drag.
///
/// Each sample keeps the time that the screen took it, the lift's included: a
/// flick is the speed of its last few samples.
struct DeviceTouchSurface: View {
  let model: any DeviceTouchModel
  let rect: CGRect
  let rotation: AppleDisplayRotation
  /// The device's display that is on. A gesture stays on the one it began on.
  let panel: String?
  let mark: (CGPoint) -> Void
  @Environment(\.scenePhase) private var scenePhase
  @State private var contacts = Contacts()

  /// How far beside the picture a finger may land and still count as on its
  /// edge: a swipe from the edge of the glass starts on the bezel.
  private static let edgeReach: CGFloat = 22

  private final class Contacts {
    var ids: [Int] = []
    /// Where each finger is, as a fraction of the raw frame.
    var points: [Int: CGPoint] = [:]
    var blocked: Set<Int> = []
  }

  var body: some View {
    MacDesktopTimedTouchSurface { phase, touches in
      switch phase {
      case .began: began(touches)
      case .moved: model.moveTouch(track(touches))
      case .ended: ended(touches)
      case .cancelled:
        finish()
        contacts.blocked.removeAll()
      }
    }
    .onChange(of: panel) { _, _ in finish() }
    .onChange(of: scenePhase) { _, phase in
      if phase != .active {
        finish()
        contacts.blocked.removeAll()
      }
    }
    .onDisappear { finish() }
  }

  private func began(_ touches: [MacDesktopTimedTouch]) {
    for touch in touches {
      if contacts.ids.contains(touch.id) {
        model.moveTouch(track([touch]))
        continue
      }
      guard contacts.blocked.isEmpty, contacts.ids.count < (model.usesMultiTouch ? 2 : 1),
            rect.insetBy(dx: -Self.edgeReach, dy: -Self.edgeReach).contains(touch.location)
      else {
        contacts.blocked.insert(touch.id)
        continue
      }
      contacts.ids.append(touch.id)
      let samples = track([touch])
      if contacts.ids.count == 1, let first = samples.first {
        model.beginTouch(first)
      } else {
        model.moveTouch(samples)
      }
      mark(touch.location)
    }
  }

  private func ended(_ touches: [MacDesktopTimedTouch]) {
    let lifted = Set(touches.map(\.id))
    if !lifted.isDisjoint(with: contacts.ids) {
      model.endTouch(track(touches), cancelled: false)
      forget()
    }
    contacts.blocked.subtract(lifted)
  }

  /// Ends the gesture where it is, without a tap or a flick.
  private func finish() {
    if let sample = sample(at: ProcessInfo.processInfo.systemUptime) {
      model.endTouch([sample], cancelled: true)
    }
    forget()
  }

  private func forget() {
    contacts.blocked.formUnion(contacts.ids)
    contacts.ids.removeAll()
    contacts.points.removeAll()
  }

  /// Moves the fingers through `touches`, oldest first. Two fingers that the
  /// screen took at the same moment make one sample.
  private func track(_ touches: [MacDesktopTimedTouch]) -> [AppleLiveTouchSample] {
    var samples: [AppleLiveTouchSample] = []
    for touch in touches where contacts.ids.contains(touch.id) {
      guard let point = AppleDeviceTouchMapping.frameFraction(of: touch.location, in: rect, rotation: rotation) else { continue }
      contacts.points[touch.id] = point
      guard let next = sample(at: touch.timestamp) else { continue }
      if samples.last?.at == next.at { samples.removeLast() }
      samples.append(next)
    }
    return samples
  }

  private func sample(at time: TimeInterval) -> AppleLiveTouchSample? {
    let points = contacts.ids.compactMap { contacts.points[$0] }
    guard let first = points.first else { return nil }
    return AppleLiveTouchSample(at: time, first: first, second: points.count == 2 ? points[1] : nil)
  }
}
