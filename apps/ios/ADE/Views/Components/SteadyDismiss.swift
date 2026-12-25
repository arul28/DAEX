import SwiftUI

/// `\.dismiss` for a large screen. SwiftUI hands out a new one on each push
/// and pop, and a view that reads it is drawn again for that: a whole chat, on
/// its way in and on its way out. This is read beside the screen instead.
@MainActor
final class SteadyDismiss {
  fileprivate var action: DismissAction?

  func callAsFunction() { action?() }
}

private struct SteadyDismissReader: ViewModifier {
  @Environment(\.dismiss) private var action
  let dismiss: SteadyDismiss

  func body(content: Content) -> some View {
    let _ = (dismiss.action = action)
    content
  }
}

extension View {
  /// On the root of the screen that owns `dismiss`.
  func fills(_ dismiss: SteadyDismiss) -> some View {
    modifier(SteadyDismissReader(dismiss: dismiss))
  }
}
