import SwiftUI

/// An object the screens watch, whose answers are mostly the ones it holds.
protocol PublishesOnlyChanges: AnyObject {}

extension PublishesOnlyChanges {
  /// Writes a value only when it differs: an equal one would still redraw every
  /// screen that watches this object.
  func publishIfChanged<Value: Equatable>(_ field: ReferenceWritableKeyPath<Self, Value>, _ value: Value) {
    if self[keyPath: field] != value { self[keyPath: field] = value }
  }
}

/// A screen or a row that is drawn again only when it differs from the one that
/// is on screen.
///
/// `.equatable()` alone does not promise that. SwiftUI gets a type's `==` ready
/// in the background and compares raw memory until it is: a view that holds a
/// closure or the first value of a `StateObject` is never the same bytes, so
/// after a launch, and for longer on a busy phone, each publish drew every
/// hidden tab again. It also asks at every step of the tree, about 30 times a
/// row. One reference compares right from the start, and costs one pointer.
struct SteadyView<Content: View & Equatable>: View {
  fileprivate let held: SteadyViewBox<Content>

  var body: some View { held.content }
}

fileprivate final class SteadyViewBox<Content> {
  let content: Content
  init(_ content: Content) { self.content = content }
}

/// What a screen drew last, kept in the `@State` of the view that builds it:
/// `steady(Page(...))` in place of `Page(...).equatable()`.
@MainActor
final class SteadyViewHolder<Content: View & Equatable> {
  /// Weak: the view on screen keeps it. A row's actions hold the list that made
  /// them, and that list holds this.
  private weak var last: SteadyViewBox<Content>?

  func callAsFunction(_ next: Content) -> SteadyView<Content> {
    if let last, last.content == next { return SteadyView(held: last) }
    let box = SteadyViewBox(next)
    last = box
    return SteadyView(held: box)
  }
}

/// What a screen's shell read last, for a tab that stays as it was while hidden.
@MainActor
final class LastDrawn<Value> {
  var value: Value?
}

/// `SteadyViewHolder` for the rows of a list, by row id.
@MainActor
final class SteadyRowsHolder<ID: Hashable, Content: View & Equatable> {
  private struct Weak {
    weak var box: SteadyViewBox<Content>?
  }

  /// A row can be in the list twice (pinned, and under its lane), each its own.
  private var rows: [ID: [Weak]] = [:]
  private var sweepAt = 128

  func callAsFunction(_ id: ID, _ next: Content) -> SteadyView<Content> {
    var held = rows[id] ?? []
    if let same = held.lazy.compactMap(\.box).first(where: { $0.content == next }) {
      return SteadyView(held: same)
    }
    let box = SteadyViewBox(next)
    held.removeAll { $0.box == nil }
    held.append(Weak(box: box))
    rows[id] = held
    if rows.count > sweepAt {
      rows = rows.filter { $0.value.contains { $0.box != nil } }
      sweepAt = max(128, rows.count * 2)
    }
    return SteadyView(held: box)
  }
}
