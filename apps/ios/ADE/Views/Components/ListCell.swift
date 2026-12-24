import SwiftUI

/// One row of a `List`, whatever is inside it.
///
/// `List` asks each element of a `ForEach` how many rows it makes. For a fixed
/// view the type answers. For a `switch`, an `if`, an `AnyView`, an `.id()`, or
/// a modifier or view body that starts with an `if`, it does not, and `List`
/// then builds EVERY element to count them, off-screen ones too, on every
/// update: 1,000 chats were 2,000 row values to show 13. A container is always
/// one row, so only the rows on screen are built. (`LazyVStack` never counts.)
///
/// Row traits (`listRowInsets`, `listRowBackground`, `listRowSeparator`) do not
/// pass through a container: put them on the `ListCell`. `swipeActions` and
/// context menus do, and stay on the row itself. No `.id()` on it: `scrollTo`
/// finds a row by its `ForEach` id.
///
/// Not for an element that can be empty: that would leave a blank row. Filter
/// the data instead.
struct ListCell<Content: View>: View {
  @ViewBuilder let content: Content

  var body: some View {
    VStack(spacing: 0) { content }
  }
}
