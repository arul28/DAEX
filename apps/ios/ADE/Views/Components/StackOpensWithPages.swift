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
    let startedWithPages: Bool
    let startedAt = ContinuousClock.now
    var ended = false

    init(startedWithPages: Bool) {
      self.startedWithPages = startedWithPages
    }

    /// Only a stack that first appeared with pages already open can suffer the
    /// spurious empty-path report, and only during its initial layout window.
    /// Bounding by monotonic time ensures pops can never be swallowed forever
    /// if `NavigationStack.onAppear` does not fire.
    var isUnderWay: Bool {
      startedWithPages && !ended && startedAt.duration(to: .now) < .milliseconds(350)
    }
  }

  private let path: Binding<Path>
  private let count: (Path) -> Int
  private let stack: (Binding<Path>) -> NavigationStack<Path, Root>
  @State private var opening: Opening
  /// What the stack said it shows, until it is given `path` again.
  @State private var reported: Path?

  init(path: Binding<Path>, @ViewBuilder root: () -> Root) where Path == NavigationPath {
    let root = root()
    self.path = path
    count = { $0.count }
    stack = { NavigationStack(path: $0) { root } }
    _opening = State(initialValue: Opening(startedWithPages: path.wrappedValue.count > 0))
  }

  init(path: Binding<Path>, @ViewBuilder root: () -> Root)
  where Path: MutableCollection & RandomAccessCollection & RangeReplaceableCollection, Path.Element: Hashable {
    let root = root()
    self.path = path
    count = { $0.count }
    stack = { NavigationStack(path: $0) { root } }
    _opening = State(initialValue: Opening(startedWithPages: path.wrappedValue.count > 0))
  }

  var body: some View {
    let reported = reported
    let _ = path.wrappedValue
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
    .onAppear {
      let opening = opening
      guard opening.startedWithPages, !opening.ended else { return }
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { opening.ended = true }
    }
  }
}
