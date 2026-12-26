import SwiftUI

/// A `NavigationStack` that can first appear with pages open: a fold moved them
/// to it, or a launch reopened them.
///
/// Changing the tab bar in the same update makes iOS lay the new stack out
/// before its pages are in. It then reports the stack's root as shown, which
/// SwiftUI takes for the way back and writes as an empty path: the open chat
/// was gone after closing the Duo. Nobody can have gone back in a stack that
/// is only just there, so the pages stay, and the stack gets them again.
struct StackOpensWithPages<Path, Root: View>: View {
  private final class Opening {
    private var startedWithPages: Bool?
    private var windowStartedAt: ContinuousClock.Instant?

    /// Arms the initial-layout guard once, when the stack first becomes visible
    /// (so hidden `TabView` tabs and slow launches get their full window, while
    /// stacks that first appear empty never swallow a later pop).
    func beginWindowIfNeeded(hasPages: Bool) {
      if startedWithPages == nil { startedWithPages = hasPages }
      if windowStartedAt == nil { windowStartedAt = .now }
    }

    var isUnderWay: Bool {
      guard startedWithPages != false else { return false }
      guard let started = windowStartedAt else { return true }
      return started.duration(to: .now) < .milliseconds(350)
    }
  }

  private let path: Binding<Path>
  private let count: (Path) -> Int
  private let stack: (Binding<Path>) -> NavigationStack<Path, Root>
  @State private var opening = Opening()
  /// What the stack said it shows, until it is given `path` again.
  @State private var reported: Path?

  init(path: Binding<Path>, @ViewBuilder root: () -> Root) where Path == NavigationPath {
    let root = root()
    self.path = path
    count = { $0.count }
    stack = { NavigationStack(path: $0) { root } }
  }

  init(path: Binding<Path>, @ViewBuilder root: () -> Root)
  where Path: MutableCollection & RandomAccessCollection & RangeReplaceableCollection, Path.Element: Hashable {
    let root = root()
    self.path = path
    count = { $0.count }
    stack = { NavigationStack(path: $0) { root } }
  }

  var body: some View {
    let reported = reported
    let hasPages = count(path.wrappedValue) > 0
    stack(Binding(
      get: { reported ?? path.wrappedValue },
      set: { next in
        guard opening.isUnderWay, count(next) < count(path.wrappedValue) else {
          path.wrappedValue = next
          return
        }
        self.reported = next
      }
    ))
    // In the same update, so the root is on screen for no frame.
    .onChange(of: reported == nil) { _, isGiven in
      guard !isGiven else { return }
      adeWithoutAnimation { self.reported = nil }
    }
    .background {
      StackOpeningWatcher(hasPages: hasPages, onActive: opening.beginWindowIfNeeded)
        .frame(width: 0, height: 0)
        .accessibilityHidden(true)
    }
  }
}

/// Reads `\.tabIsActive` beside the stack so tab switches never redraw the stack
/// itself, arming the opening window on first visible appearance.
private struct StackOpeningWatcher: View {
  @Environment(\.tabIsActive) private var tabIsActive
  let hasPages: Bool
  let onActive: (Bool) -> Void

  var body: some View {
    Color.clear
      .onChange(of: tabIsActive, initial: true) { _, active in
        if active { onActive(hasPages) }
      }
      .onAppear {
        if tabIsActive { onActive(hasPages) }
      }
  }
}
