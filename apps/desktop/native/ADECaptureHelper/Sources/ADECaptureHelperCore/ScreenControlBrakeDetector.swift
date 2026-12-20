import Foundation

/// Which physical input stops the screen control.
public enum ScreenControlBrakePolicy: String, Sendable {
    /// DAEX only draws. The person is meant to use their mouse, so only a
    /// double Escape ends it.
    case teach
    /// A consequence countdown is up and no input can be posted. The mouse is
    /// free, because Cancel and Allow are clicked with it.
    case review
    /// DAEX may post input. Any hand on the mouse or the keyboard stops it.
    case acting
}

public enum ScreenControlBrakeCause: String, Sendable {
    case mouseMove = "mouse_move"
    case click
    case scroll
    case key
    case doubleEscape = "double_escape"
    /// The event tap died. The brake fails closed: no brake, no input.
    case brakeLost = "brake_lost"
}

public enum ScreenControlPhysicalInput: Equatable, Sendable {
    case move(dx: Double, dy: Double)
    case click
    case scroll
    case key(code: Int64, repeated: Bool)
    case modifierDown
}

/// Decides when a physical event is a person taking over. Pure and
/// allocation-free: it runs in the event tap's callback.
///
/// `epoch` numbers each arming. A trip is final for its epoch, so a late event
/// can never stop, or revive, a later one.
public struct ScreenControlBrakeDetector: Sendable {
    /// A desk bump moves a mouse a few points; a hand moves it further.
    public static let moveThreshold = 6.0
    /// Movement this far apart does not add up.
    public static let moveQuietSeconds = 0.5
    public static let doubleEscapeSeconds = 1.0
    static let escapeKeyCode: Int64 = 53

    public private(set) var policy: ScreenControlBrakePolicy?
    public private(set) var epoch: UInt64 = 0
    /// When a person last touched the mouse or the keyboard, armed or not.
    public private(set) var lastPhysicalAt: Double

    private var travelX = 0.0
    private var travelY = 0.0
    private var lastMoveAt = -Double.infinity
    private var lastEscapeAt = -Double.infinity

    public init(lastPhysicalAt: Double) {
        self.lastPhysicalAt = lastPhysicalAt
    }

    public mutating func arm(epoch: UInt64, policy: ScreenControlBrakePolicy) {
        self.epoch = epoch
        self.policy = policy
        travelX = 0
        travelY = 0
        lastMoveAt = -.infinity
        lastEscapeAt = -.infinity
    }

    public mutating func disarm() {
        policy = nil
    }

    /// Feed one event. `synthetic` is true only for events that carry the
    /// session's tag. Returns the cause once per arming, then stays quiet.
    public mutating func consume(_ input: ScreenControlPhysicalInput, synthetic: Bool, at now: Double) -> ScreenControlBrakeCause? {
        if synthetic { return nil }
        lastPhysicalAt = now
        guard let policy, let cause = judge(input, policy: policy, at: now) else { return nil }
        self.policy = nil
        return cause
    }

    private mutating func judge(_ input: ScreenControlPhysicalInput, policy: ScreenControlBrakePolicy, at now: Double) -> ScreenControlBrakeCause? {
        switch input {
        case let .move(dx, dy):
            if now - lastMoveAt > Self.moveQuietSeconds {
                travelX = 0
                travelY = 0
            }
            lastMoveAt = now
            travelX += dx
            travelY += dy
            return policy == .acting && (travelX * travelX + travelY * travelY).squareRoot() > Self.moveThreshold ? .mouseMove : nil
        case .click:
            return policy == .acting ? .click : nil
        case .scroll:
            return policy == .acting ? .scroll : nil
        case .modifierDown:
            return policy == .acting ? .key : nil
        case let .key(code, repeated):
            if code == Self.escapeKeyCode, !repeated {
                let double = now - lastEscapeAt <= Self.doubleEscapeSeconds
                lastEscapeAt = now
                if double { return .doubleEscape }
            } else {
                lastEscapeAt = -.infinity
            }
            return policy == .teach ? nil : .key
        }
    }
}
