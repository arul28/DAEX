import SwiftUI
import UIKit

/// Starts `TabsAhead` once the tabs are up, and again when `tabs` changes.
///
/// Not on a Duo: iOS draws the buttons of every tab's stack on one bar along
/// its edge there, and after a fold that bar kept those of the tabs built
/// behind the open one. An iPad was never measured, so it stays as it was.
struct TabsBuiltAhead<Item: Equatable>: ViewModifier {
  /// The tabs in the order of the bar.
  let tabs: [Item]
  /// True for a tab that opens on a page it was left on.
  let opensOnPage: @MainActor (Item) -> Bool
  @Environment(\.duoLayout) private var duo

  private struct Key: Equatable {
    let tabs: [Item]
    let builds: Bool
  }

  func body(content: Content) -> some View {
    let builds = UIDevice.current.userInterfaceIdiom == .phone && !duo.isDuo
    content.activeSceneTask(id: Key(tabs: tabs, builds: builds)) {
      guard builds else { return }
      await TabsAhead.build { index in
        tabs.indices.contains(index) && !opensOnPage(tabs[index])
      }
    }
  }
}

/// Builds the tabs nobody opened yet while the phone is idle.
///
/// iOS makes a tab's screen on its first visit, so that tap waited for all of
/// it (about a quarter of a second for Lanes). A tab built ahead reads what the
/// phone holds and draws its first frame.
///
/// SwiftUI counts that as "appeared" for a moment, so what a tab's first page
/// starts must follow `\.tabIsActive` (`activeTabTask`, `onActiveTabChange`).
/// A page over it (a chat, a lane, a PR) starts too much for that: it clears
/// its notifications and tells the computer it is open. A tab that opens on one
/// is left for its first visit.
@MainActor
enum TabsAhead {
  /// Ends when every tab that `mayBuild` is built.
  static func build(mayBuild: (Int) -> Bool) async {
    // Before the wait: it must not miss a keyboard that comes up meanwhile.
    LastTouch.watch()
    try? await Task.sleep(for: .seconds(2))
    var tried: Set<ObjectIdentifier> = []
    var wait = 0.3
    while !Task.isCancelled, !ProcessInfo.processInfo.isLowPowerModeEnabled {
      LastTouch.watch()
      guard let tabs = tabController() else { return }
      // A new tab brings the bar back over a page that hides it (a chat), and
      // no tab can be tapped there.
      if tabs.isTabBarHidden {
        try? await Task.sleep(for: .seconds(1))
        continue
      }
      guard let screen = screens(of: tabs).enumerated().first(where: { index, screen in
        !isDrawn(screen) && !tried.contains(ObjectIdentifier(screen)) && mayBuild(index)
      })?.element else { return }
      if await isIdle() {
        await onIdleRunLoop {
          guard !Task.isCancelled, !isDrawn(screen) else { return }
          draw(screen, in: tabs)
        }
        tried.insert(ObjectIdentifier(screen))
        wait = 0.3
      } else {
        // A reply that streams for minutes must not be asked about all along.
        wait = min(wait * 1.5, 5)
      }
      try? await Task.sleep(for: .seconds(wait))
    }
  }

  private static func screens(of tabs: UITabBarController) -> [UIViewController] {
    tabs.tabs.isEmpty ? tabs.viewControllers ?? [] : tabs.tabs.compactMap(\.viewController)
  }

  /// iOS can load a tab's view long before SwiftUI puts anything in it.
  private static func isDrawn(_ screen: UIViewController) -> Bool {
    screen.viewIfLoaded?.subviews.isEmpty == false
  }

  private static func draw(_ screen: UIViewController, in tabs: UITabBarController) {
    let start = CACurrentMediaTime()
    // SwiftUI draws only what is in a window, so it goes behind the open tab and
    // out again, before anything reaches the display.
    UIView.performWithoutAnimation {
      screen.view.frame = tabs.view.bounds
      tabs.view.insertSubview(screen.view, at: 0)
      screen.view.layoutIfNeeded()
      screen.view.removeFromSuperview()
    }
    ScrollDiagnostics.shared.event("tabAhead", ["ms": Int((CACurrentMediaTime() - start) * 1000), "title": screen.tab?.title ?? ""])
  }

  /// Nobody touched the phone for a moment or is typing, and the main thread
  /// has next to nothing to do: no animation, no reply that streams in, no list
  /// that fills.
  private static func isIdle() async -> Bool {
    guard isUntouched() else { return false }
    let load = MainThreadLoad()
    try? await Task.sleep(for: .milliseconds(400))
    return load.end() < 0.1 && isUntouched()
  }

  private static func isUntouched() -> Bool {
    Date().timeIntervalSince(LastTouch.at) > 1.5 && !LastTouch.keyboardIsUp
  }

  /// Not while a list scrolls: its run loop mode is another one.
  private static func onIdleRunLoop(_ work: @escaping @MainActor () -> Void) async {
    await withCheckedContinuation { continuation in
      RunLoop.main.perform(inModes: [.default]) {
        MainActor.assumeIsolated(work)
        continuation.resume()
      }
    }
  }

  private static func tabController() -> UITabBarController? {
    for case let scene as UIWindowScene in UIApplication.shared.connectedScenes {
      for window in scene.windows {
        if let tabs = window.rootViewController.flatMap(UITabBarController.first(in:)) { return tabs }
      }
    }
    return nil
  }
}

extension UITabBarController {
  static func first(in controller: UIViewController) -> UITabBarController? {
    if let tabs = controller as? UITabBarController { return tabs }
    for child in controller.children {
      if let tabs = first(in: child) { return tabs }
    }
    return nil
  }
}

/// How much of the time between its start and its end the main thread worked.
@MainActor
private final class MainThreadLoad {
  private var observer: CFRunLoopObserver?
  private let start = CACurrentMediaTime()
  private var wokeAt: CFTimeInterval?
  private var busy: CFTimeInterval = 0

  init() {
    let activities: CFRunLoopActivity = [.beforeWaiting, .afterWaiting]
    observer = CFRunLoopObserverCreateWithHandler(nil, activities.rawValue, true, 0) { [weak self] _, activity in
      MainActor.assumeIsolated { self?.note(activity) }
    }
    CFRunLoopAddObserver(CFRunLoopGetMain(), observer, .commonModes)
  }

  private func note(_ activity: CFRunLoopActivity) {
    let now = CACurrentMediaTime()
    if activity == .afterWaiting {
      wokeAt = now
    } else if let since = wokeAt {
      busy += now - since
      wokeAt = nil
    }
  }

  func end() -> Double {
    if let observer { CFRunLoopRemoveObserver(CFRunLoopGetMain(), observer, .commonModes) }
    observer = nil
    return busy / max(CACurrentMediaTime() - start, 0.001)
  }
}
