import SwiftUI
import UIKit

// Where a list or a page was left, for views that are built again: a fold, a
// turn into another layout, a second visit. SwiftUI keeps a scroll position
// only for as long as the scroll view lives.

/// Keeps whole only the last few of one kind of heavy page (a PR's patches, a
/// file's text) in `ScreenMemory`, which holds many more of the light ones.
/// It holds no keys of its own: they change with the project's scope.
@MainActor
struct ScreenMemoryShortlist {
  let limit: Int

  func store<Value>(_ value: Value, _ screen: String, scope: String) {
    ScreenMemory.shared.store(value, screen, scope: scope)
    ScreenMemory.shared.keepNewest(limit, of: Value.self)
  }
}

/// The last few answers of one kind, by what was asked.
struct RecentValues<Key: Hashable, Value> {
  let limit: Int
  private var values: [Key: Value] = [:]
  /// Oldest first.
  private var order: [Key] = []

  init(limit: Int) { self.limit = limit }

  subscript(key: Key) -> Value? { values[key] }

  mutating func remember(_ value: Value, for key: Key) {
    values[key] = value
    order.removeAll { $0 == key }
    order.append(key)
    while order.count > limit { values[order.removeFirst()] = nil }
  }

  mutating func removeAll() {
    values = [:]
    order = []
  }
}

/// The row a `List` was left on. Kept by whoever outlives the list.
@MainActor
final class ListPlace {
  /// The first row on screen when the last scroll ended; nil at the top.
  var topRow: String? {
    didSet {
      guard topRow != oldValue, let saved else { return }
      AppRestorationStore.shared.setRoute(topRow.map { SavedListRow(id: $0) }, for: saved.slot, scope: saved.scope)
    }
  }

  /// Where a later launch finds it. Nil: kept in memory only.
  private var saved: (slot: AppRestorationStore.Slot, scope: String)?

  /// Keeps it for the next launch, and starts where the last one left it.
  func keep(as slot: AppRestorationStore.Slot, scope: String) {
    saved = nil
    if topRow == nil {
      topRow = AppRestorationStore.shared.route(slot, scope: scope, as: SavedListRow.self)?.id
    }
    saved = (slot, scope)
  }
}

/// A list's place, as a later launch finds it (`AppRestorationStore`).
struct SavedListRow: Codable, Equatable {
  var id: String
  /// Its distance from the top of the list, for a list that keeps the line too.
  var y: Double?
}

/// The rows one live list has on screen. Each list has its own: the rows of a
/// list being taken down must not leave the set of the one that replaces it.
@MainActor
final class ListRowsOnScreen {
  fileprivate var ids: Set<String> = []
  fileprivate var isPlaced = false
  fileprivate var width: CGFloat = 0

  fileprivate func first(in rows: [String]) -> String? {
    guard let index = rows.firstIndex(where: { ids.contains($0) }), index > 0 else { return nil }
    return rows[index]
  }
}

/// Opens the `List` in `content` on the row it was left on, keeps that row at
/// the top when the width changes, and notes the row each scroll ends on. Rows
/// report themselves with `listPlaceRow`.
struct ListPlaceKeeper<Content: View>: View {
  let place: ListPlace
  /// Every row's id, in the order the list shows them.
  let rows: () -> [String]
  @ViewBuilder let content: (ScrollViewProxy, ListRowsOnScreen) -> Content

  @State private var onScreen = ListRowsOnScreen()

  var body: some View {
    ScrollViewReader { proxy in
      content(proxy, onScreen)
        .onScrollPhaseChange { _, phase in
          guard phase == .idle else { return }
          place.topRow = onScreen.first(in: rows())
        }
        .onAppear {
          // A tab shown again still has its own offset.
          guard !onScreen.isPlaced else { return }
          onScreen.isPlaced = true
          scrollToPlace(proxy)
        }
        .onGeometryChange(for: CGFloat.self, of: { $0.size.width }) { width in
          let turned = onScreen.width > 0 && width > 0 && abs(onScreen.width - width) > 0.5
          if width > 0 { onScreen.width = width }
          if turned { scrollToPlace(proxy) }
        }
    }
  }

  private func scrollToPlace(_ proxy: ScrollViewProxy) {
    guard let row = place.topRow else { return }
    adeWithoutAnimation { proxy.scrollTo(row, anchor: .top) }
  }
}

extension View {
  /// Reports a row of a `ListPlaceKeeper`'s list as on screen. `id` is the id
  /// the row has in its `ForEach`.
  func listPlaceRow(_ id: String, in onScreen: ListRowsOnScreen) -> some View {
    onAppear { onScreen.ids.insert(id) }
      .onDisappear { onScreen.ids.remove(id) }
  }
}

/// Finds the vertical `UIScrollView` its content is in, for a page that has to
/// be put back on an exact line. Goes in the background of something inside
/// the scroll view.
struct ScrollViewFinder: UIViewRepresentable {
  /// The scroll view, once it is on screen.
  @MainActor
  final class Link {
    fileprivate(set) weak var scrollView: UIScrollView?

    /// How far the page is scrolled from its top, under any bar over it.
    var contentY: CGFloat? {
      guard let scrollView else { return nil }
      return scrollView.contentOffset.y + scrollView.adjustedContentInset.top
    }

    /// Puts `y` at the top, as far as the page reaches. Never under a finger.
    func scroll(toContentY y: CGFloat) {
      guard let scrollView, !scrollView.isTracking, !scrollView.isDragging, !scrollView.isDecelerating else { return }
      let inset = scrollView.adjustedContentInset
      let lowest = max(-inset.top, scrollView.contentSize.height + inset.bottom - scrollView.bounds.height)
      let target = min(max(-inset.top, y - inset.top), lowest)
      guard abs(scrollView.contentOffset.y - target) > 0.5 else { return }
      scrollView.setContentOffset(CGPoint(x: scrollView.contentOffset.x, y: target), animated: false)
    }
  }

  let link: Link

  func makeUIView(context: Context) -> FinderView {
    let view = FinderView()
    view.link = link
    view.isUserInteractionEnabled = false
    view.isAccessibilityElement = false
    return view
  }

  func updateUIView(_ view: FinderView, context: Context) {
    view.link = link
    view.find()
  }

  final class FinderView: UIView {
    var link: Link?

    override func didMoveToWindow() {
      super.didMoveToWindow()
      find()
    }

    func find() {
      guard window != nil else { return }
      var ancestor = superview
      while let view = ancestor {
        if let scrollView = view as? UIScrollView {
          link?.scrollView = scrollView
          return
        }
        ancestor = view.superview
      }
    }
  }
}
