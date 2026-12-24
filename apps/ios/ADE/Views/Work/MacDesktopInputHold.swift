import Foundation

// A press that spans the pointer's travel (a drag, a ⌘-click, a ⇧-drag), held
// on the host when it can be and sent whole when it cannot.
//
// A host that knows `mouseDown`/`mouseUp` gets the button down where the press
// starts, the pointer's moves while it is held (it posts them as drags, so a
// selection or a dragged item follows the finger live), and the button up
// where the press ends. An older host, a Windows screen or a paired computer
// refuses the down; from then on a press goes out the old way, as one `drag`
// (or a plain click) when the finger lifts.
//
// Pure, with the host's answers handed in, so the rules are testable without
// a host. The takeover input sends what this returns, and the sender reports
// each down as it leaves (`downWentOut`) and as the host answers it
// (`downAnswered`), in order.

struct MacDesktopPressRelay {
  enum Support: Equatable {
    /// Nothing asked yet: the first press tries the held form.
    case unknown
    case held
    /// The host refused a held press as unsupported: presses go out whole.
    case atomic
  }

  struct Outcome: Equatable {
    var events: [MacDesktopControlEvent] = []
    /// For the person: a press that lost its keys on this host.
    var notice: String?
    /// The press ended here, not by the finger: the deck lets go of it.
    var endedPress = false
  }

  /// A press and release farther apart than this, in host points, is a drag.
  static let dragSlop: Double = 4
  static let modifiersUnsupportedNotice = "This computer can't hold keys with a click yet."

  private struct Press: Equatable {
    var serial: Int
    var from: MacDesktopPoint
    var last: MacDesktopPoint
    var button: String
    var modifiers: [String]
    /// The down went out (or is queued) as a held button.
    var held: Bool
  }

  private(set) var support: Support

  private let physicalShare: Bool
  var liveDrag = false

  init(physicalShare: Bool = false) {
    self.physicalShare = physicalShare
    // Never probe a physical desktop. Only a negotiated, unmodified drag
    // can hold a button. Other physical gestures always use a single call.
    support = physicalShare ? .atomic : .unknown
  }
  private var press: Press?
  private var nextSerial = 0
  /// Held downs enqueued and not yet sent, then sent and not yet answered.
  private var queuedDowns: [Int] = []
  private var inFlightDowns: [Int] = []
  /// Held presses whose finger lifted before the host answered their down.
  /// A refusal sends them whole.
  private var lifted: [(press: Press, end: MacDesktopPoint)] = []
  /// A held down was queued since the last panic release.
  private var heldSinceRelease = false

  var isPressing: Bool { press != nil }

  /// A down went out and its up has not: the host may have a button down,
  /// so the panic release must lift it.
  var hostMayHoldButton: Bool { press?.held == true }

  /// The press starts at the pointer. A press still going ends first.
  mutating func begin(at point: MacDesktopPoint, button: String = "left", modifiers: [String] = []) -> Outcome {
    var outcome = Outcome()
    if let current = press {
      outcome = end(at: current.last)
    }
    nextSerial += 1
    let held = physicalShare ? liveDrag && modifiers.isEmpty && button == "left" : support != .atomic
    press = Press(serial: nextSerial, from: point, last: point, button: button, modifiers: modifiers, held: held)
    if held {
      // Never replay a refused physical press as a new drag. By the
      // time its reply arrives the screen or permission may have changed.
      if !physicalShare { queuedDowns.append(nextSerial) }
      heldSinceRelease = true
      outcome.events.append(.buttonDown(point, button: button, modifiers: modifiers))
    }
    return outcome
  }

  /// The pointer moved during the press. The caller sends the move itself.
  mutating func moved(to point: MacDesktopPoint) {
    press?.last = point
  }

  /// The finger lifted at `point`.
  mutating func end(at point: MacDesktopPoint) -> Outcome {
    guard let current = press else { return Outcome() }
    press = nil
    guard current.held else { return Self.whole(current, to: point) }
    if isUnanswered(current.serial) { lifted.append((current, point)) }
    return Outcome(events: [.buttonUp(point, button: current.button)])
  }

  /// A click that holds keys: down and up at one point.
  mutating func click(at point: MacDesktopPoint, button: String, modifiers: [String]) -> Outcome {
    var outcome = begin(at: point, button: button, modifiers: modifiers)
    let ended = end(at: point)
    outcome.events += ended.events
    outcome.notice = ended.notice ?? outcome.notice
    return outcome
  }

  /// The sender put the oldest queued down on the wire.
  mutating func downWentOut() {
    guard !queuedDowns.isEmpty else { return }
    inFlightDowns.append(queuedDowns.removeFirst())
  }

  /// The host answered the oldest down on the wire. `unsupported`: it can
  /// never hold one, so later presses go out whole.
  mutating func downAnswered(refused: Bool, unsupported: Bool) -> Outcome {
    guard !inFlightDowns.isEmpty else { return Outcome() }
    let serial = inFlightDowns.removeFirst()
    guard refused else {
      support = .held
      lifted.removeAll { $0.press.serial == serial }
      return Outcome()
    }
    if unsupported { support = .atomic }
    if let index = lifted.firstIndex(where: { $0.press.serial == serial }) {
      let (refusedPress, end) = lifted.remove(at: index)
      return Self.whole(refusedPress, to: end)
    }
    if var current = press, current.serial == serial {
      // Still pressing: it goes out whole when the finger lifts.
      current.held = false
      press = current
    }
    return Outcome()
  }

  /// Queued input was dropped (the link fell behind), maybe an up with it.
  /// One panic release lifts whatever the host holds, and the press ends.
  mutating func dropped() -> Outcome {
    var outcome = Outcome()
    // Unsent downs never reach the host; their answers never come.
    queuedDowns = []
    lifted = []
    if press != nil {
      press = nil
      outcome.endedPress = true
    }
    if heldSinceRelease {
      heldSinceRelease = false
      outcome.events.append(.release(button: "left"))
    }
    return outcome
  }

  /// The system took the touches. A held button comes up where it is.
  mutating func cancel() -> Outcome {
    guard let current = press else { return Outcome() }
    press = nil
    return Outcome(events: current.held ? [.buttonUp(current.last, button: current.button)] : [], endedPress: true)
  }

  /// Control ended and the sender dropped everything. The holder's release
  /// lifts anything still down. What the host supports stays known.
  mutating func reset() {
    press = nil
    queuedDowns = []
    inFlightDowns = []
    lifted = []
    heldSinceRelease = false
  }

  private func isUnanswered(_ serial: Int) -> Bool {
    queuedDowns.contains(serial) || inFlightDowns.contains(serial)
  }

  /// The old way: one drag, or one click, when the finger lifts. A press that
  /// held keys cannot click without them, so it says so instead.
  private static func whole(_ press: Press, to point: MacDesktopPoint) -> Outcome {
    let travelled = abs(press.from.x - point.x) > dragSlop || abs(press.from.y - point.y) > dragSlop
    let notice = press.modifiers.isEmpty ? nil : modifiersUnsupportedNotice
    if travelled, press.button == "left" {
      return Outcome(events: [.drag(from: press.from, to: point)], notice: notice)
    }
    guard press.modifiers.isEmpty else { return Outcome(notice: notice) }
    return Outcome(events: [.press(point, button: press.button, count: 1)])
  }
}
