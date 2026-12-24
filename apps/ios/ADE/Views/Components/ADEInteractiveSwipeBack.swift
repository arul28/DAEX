import SwiftUI
import UIKit

extension View {
  /// The system's swipe back, for a pushed page that draws its own header.
  /// UIKit turns that gesture off with the navigation bar or its back button;
  /// this turns it on for this page alone, so the page follows the finger and
  /// can be let go. It does nothing at the root of a stack or in a column.
  ///
  /// `closeCover` is for a page that can also be the root of a full-screen
  /// cover, which has no page to swipe back to: the same swipe closes the cover.
  func adeInteractiveSwipeBack(isEnabled: Bool = true, closeCover: (() -> Void)? = nil) -> some View {
    background {
      ADESwipeBackAnchor(isEnabled: isEnabled, closeCover: closeCover)
        .frame(width: 0, height: 0)
        .accessibilityHidden(true)
    }
  }
}

private struct ADESwipeBackAnchor: UIViewControllerRepresentable {
  let isEnabled: Bool
  let closeCover: (() -> Void)?

  func makeUIViewController(context: Context) -> ADESwipeBackAnchorController {
    ADESwipeBackAnchorController()
  }

  func updateUIViewController(_ controller: ADESwipeBackAnchorController, context: Context) {
    controller.isSwipeEnabled = isEnabled
    controller.closeCover = closeCover
  }

  static func dismantleUIViewController(_ controller: ADESwipeBackAnchorController, coordinator: ()) {
    controller.leave()
  }
}

/// An empty child of the page, there to find the stack the page is in.
private final class ADESwipeBackAnchorController: UIViewController, UIGestureRecognizerDelegate {
  var isSwipeEnabled = true
  var closeCover: (() -> Void)?
  private weak var stack: ADESwipeBackStack?
  private var coverPan: UIScreenEdgePanGestureRecognizer?

  override func loadView() {
    view = UIView()
    view.isUserInteractionEnabled = false
  }

  override func didMove(toParent parent: UIViewController?) {
    super.didMove(toParent: parent)
    if parent != nil { join() }
  }

  override func viewWillAppear(_ animated: Bool) {
    super.viewWillAppear(animated)
    join()
  }

  /// The page is set on its stack before or after this child is added,
  /// depending on how SwiftUI builds it, so both moments try.
  private func join() {
    guard let navigation = navigationController else { return }
    var page: UIViewController = self
    while let parent = page.parent, parent !== navigation { page = parent }
    guard page.parent === navigation else { return }
    let stack = ADESwipeBackStack.of(navigation)
    stack.add(self, page: page)
    self.stack = stack
    addCoverPanIfNeeded(navigation, page: page)
  }

  func leave() {
    stack?.remove(self)
    if let coverPan { coverPan.view?.removeGestureRecognizer(coverPan) }
    coverPan = nil
  }

  private func addCoverPanIfNeeded(_ navigation: UINavigationController, page: UIViewController) {
    guard coverPan == nil, closeCover != nil, navigation.viewControllers.first === page,
          navigation.presentingViewController != nil else { return }
    let pan = UIScreenEdgePanGestureRecognizer(target: self, action: #selector(coverPanned(_:)))
    pan.edges = navigation.view.effectiveUserInterfaceLayoutDirection == .rightToLeft ? .right : .left
    pan.delegate = self
    navigation.view.addGestureRecognizer(pan)
    coverPan = pan
  }

  @objc private func coverPanned(_ pan: UIScreenEdgePanGestureRecognizer) {
    guard pan.state == .ended, let view = pan.view else { return }
    let direction: CGFloat = pan.edges == .right ? -1 : 1
    let moved = pan.translation(in: view).x * direction
    let thrown = moved + pan.velocity(in: view).x * direction * 0.15
    guard moved > 24, max(moved, thrown) > view.bounds.width * 0.3 else { return }
    closeCover?()
  }

  func gestureRecognizerShouldBegin(_ recognizer: UIGestureRecognizer) -> Bool {
    isSwipeEnabled && navigationController?.viewControllers.count == 1
  }

  func gestureRecognizer(
    _ recognizer: UIGestureRecognizer,
    shouldBeRequiredToFailBy other: UIGestureRecognizer
  ) -> Bool {
    adeIsScrollPan(other)
  }
}

/// The delegate of one navigation controller's pop gesture. For a page that
/// asked for the gesture it answers itself; for every other page it hands each
/// question to the delegate UIKit set.
@MainActor
private final class ADESwipeBackStack: NSObject, UIGestureRecognizerDelegate {
  private static var associationKey: UInt8 = 0

  private weak var navigation: UINavigationController?
  private weak var system: UIGestureRecognizerDelegate?
  /// Page to its anchor. Both weak: a page that is gone asks for nothing.
  private let anchors = NSMapTable<UIViewController, ADESwipeBackAnchorController>.weakToWeakObjects()

  static func of(_ navigation: UINavigationController) -> ADESwipeBackStack {
    if let stack = objc_getAssociatedObject(navigation, &associationKey) as? ADESwipeBackStack { return stack }
    let stack = ADESwipeBackStack(navigation)
    objc_setAssociatedObject(navigation, &associationKey, stack, .OBJC_ASSOCIATION_RETAIN_NONATOMIC)
    return stack
  }

  private init(_ navigation: UINavigationController) {
    self.navigation = navigation
  }

  func add(_ anchor: ADESwipeBackAnchorController, page: UIViewController) {
    anchors.setObject(anchor, forKey: page)
    guard let pop = navigation?.interactivePopGestureRecognizer else { return }
    if pop.delegate !== self {
      system = pop.delegate
      pop.delegate = self
    }
    pop.isEnabled = true
  }

  func remove(_ anchor: ADESwipeBackAnchorController) {
    let pages = (anchors.keyEnumerator().allObjects as? [UIViewController]) ?? []
    for page in pages where anchors.object(forKey: page) === anchor {
      anchors.removeObject(forKey: page)
    }
  }

  private var topAnchor: ADESwipeBackAnchorController? {
    navigation?.topViewController.flatMap { anchors.object(forKey: $0) }
  }

  func gestureRecognizerShouldBegin(_ recognizer: UIGestureRecognizer) -> Bool {
    guard let navigation else { return false }
    let hasPageBelow = navigation.viewControllers.count > 1
    guard let topAnchor else {
      return system?.gestureRecognizerShouldBegin?(recognizer) ?? hasPageBelow
    }
    // A pop that starts while a push or another pop still runs leaves the
    // stack with a page that takes no touches.
    return topAnchor.isSwipeEnabled && hasPageBelow && navigation.transitionCoordinator == nil
  }

  func gestureRecognizer(_ recognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
    topAnchor != nil || system?.gestureRecognizer?(recognizer, shouldReceive: touch) ?? true
  }

  func gestureRecognizer(_ recognizer: UIGestureRecognizer, shouldReceive event: UIEvent) -> Bool {
    topAnchor != nil || system?.gestureRecognizer?(recognizer, shouldReceive: event) ?? true
  }

  func gestureRecognizer(
    _ recognizer: UIGestureRecognizer,
    shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer
  ) -> Bool {
    topAnchor == nil
      && system?.gestureRecognizer?(recognizer, shouldRecognizeSimultaneouslyWith: other) ?? false
  }

  func gestureRecognizer(
    _ recognizer: UIGestureRecognizer,
    shouldRequireFailureOf other: UIGestureRecognizer
  ) -> Bool {
    topAnchor == nil
      && system?.gestureRecognizer?(recognizer, shouldRequireFailureOf: other) ?? false
  }

  func gestureRecognizer(
    _ recognizer: UIGestureRecognizer,
    shouldBeRequiredToFailBy other: UIGestureRecognizer
  ) -> Bool {
    guard topAnchor != nil else {
      return system?.gestureRecognizer?(recognizer, shouldBeRequiredToFailBy: other) ?? false
    }
    return adeIsScrollPan(other)
  }
}

/// A swipe from the screen's edge goes back; one that starts anywhere else
/// scrolls the code block, table or thread under it. The edge gesture gives up
/// on the first touch away from the edge, so waiting for it costs no time.
@MainActor
private func adeIsScrollPan(_ recognizer: UIGestureRecognizer) -> Bool {
  (recognizer.view as? UIScrollView)?.panGestureRecognizer === recognizer
}
