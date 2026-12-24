import UIKit

/// When a finger last landed on the app. It watches from the windows
/// themselves and never blocks or delays a gesture.
@MainActor
enum LastTouch {
  private(set) static var at = Date.distantPast
  /// The keyboard has its own window, so the keys are no touches here.
  private(set) static var keyboardIsUp = false
  private static var watchesKeyboard = false

  /// Call again when a window may be new: each one is watched once.
  static func watch() {
    watchKeyboard()
    for case let scene as UIWindowScene in UIApplication.shared.connectedScenes {
      for window in scene.windows
      where window.gestureRecognizers?.contains(where: { $0 is Observer }) != true {
        window.addGestureRecognizer(Observer())
      }
    }
  }

  private static func watchKeyboard() {
    guard !watchesKeyboard else { return }
    watchesKeyboard = true
    for (name, isUp) in [
      (UIResponder.keyboardWillShowNotification, true), (UIResponder.keyboardWillHideNotification, false),
    ] {
      NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { _ in
        MainActor.assumeIsolated { keyboardIsUp = isUp }
      }
    }
  }

  private final class Observer: UIGestureRecognizer, UIGestureRecognizerDelegate {
    init() {
      super.init(target: nil, action: nil)
      cancelsTouchesInView = false
      delaysTouchesBegan = false
      delaysTouchesEnded = false
      delegate = self
    }

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
      LastTouch.at = Date()
      state = .failed
    }

    func gestureRecognizer(
      _ gestureRecognizer: UIGestureRecognizer,
      shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer
    ) -> Bool {
      true
    }
  }
}
