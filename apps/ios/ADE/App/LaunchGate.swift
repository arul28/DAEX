import SwiftUI
import UIKit

/// What the whole app runs on. Made for its first screen, or before it, when a
/// push starts the app with no screen.
@MainActor
enum AppServices {
  static let sync = SyncService()
  static let fleet = MachineFleet()
}

/// iOS names the notification or link that started the app only after a first
/// frame, and before the app turns active. So that frame is the launch picture
/// once more, and the next one is the app, opened on what was tapped: never
/// first what the last session left, which then changes.
struct LaunchGate<Content: View>: View {
  @ViewBuilder let content: () -> Content
  @State private var isOpen: Bool
  /// The launch picture over the first screen, which it fades from.
  @State private var isCovered: Bool

  init(@ViewBuilder content: @escaping () -> Content) {
    self.content = content
    let startsOpen = LaunchGateState.isOpen || UIApplication.shared.applicationState == .active
    _isOpen = State(initialValue: startsOpen)
    _isCovered = State(initialValue: !startsOpen)
  }

  var body: some View {
    if isOpen {
      let _ = LaunchGateState.isOpen = true
      content()
        .onAppear {
          LaunchGateState.contentAppeared()
          // From the frame that shows it: making that one takes longer than
          // the fade.
          DispatchQueue.main.async { isCovered = false }
        }
        .overlay {
          launchPicture
            .opacity(isCovered ? 1 : 0)
            .animation(.easeOut(duration: 0.2), value: isCovered)
            .allowsHitTesting(false)
            .accessibilityHidden(true)
        }
    } else {
      launchPicture
        .onReceive(NotificationCenter.default.publisher(for: UIScene.didActivateNotification)) { _ in
          isOpen = true
        }
        // A push started the app and it stays in the background: its screen is
        // made there, ready for when the person comes.
        .task {
          try? await Task.sleep(for: .seconds(1))
          isOpen = true
        }
    }
  }

  private var launchPicture: some View {
    Color("LaunchBackground").ignoresSafeArea()
  }
}

@MainActor
enum LaunchGateState {
  /// The first screen is made, or being made: what it opens on is decided.
  fileprivate(set) static var isOpen = false {
    didSet {
      if isOpen && !oldValue {
        ADEHangContext.shared.noteStage(.firstRender)
        CrashReporting.breadcrumb("launch", message: "first screen build started")
      }
    }
  }
  private static var isShown = false
  private static var waiting: [() -> Void] = []

  /// Runs `work` once the first screen can take what it asks for.
  static func whenShown(_ work: @escaping () -> Void) {
    if isShown { work() } else { waiting.append(work) }
  }

  fileprivate static func contentAppeared() {
    guard !isShown else { return }
    isShown = true
    let work = waiting
    waiting = []
    work.forEach { $0() }
  }
}
