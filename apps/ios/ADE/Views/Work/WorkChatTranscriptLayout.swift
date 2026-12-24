import UIKit

/// The transcript's rows, one under the other, at the heights they draw at.
///
/// A list layout starts every row at the same guess (44 pt) and learns its real
/// height when the row comes on screen. Scrolling up a thread of long messages,
/// that meant a dozen cells built for a gap one message fills, several layout
/// passes to sort it out, and the text pushed down by the difference. Here a
/// row that was ever measured (on screen, while the reader was idle, or just
/// ahead of a scroll) is laid out at that height from the start, and any other
/// at the thread's own average.
///
/// It moves rows, never the reader: `WorkChatTranscriptController` keeps their
/// place in the layout pass that follows.
final class WorkChatTranscriptLayout: UICollectionViewLayout {
  /// The rows, in order. Asked for whenever the collection view's rows change.
  var rowIds: (() -> [String])?
  /// Measured heights at a width, one per row; nil where a row has none.
  var measuredHeights: ((_ rowIds: [String], _ width: CGFloat) -> [CGFloat?])?

  /// While new rows go in: the row the reader is on, and where its top is on
  /// screen. Without it the collection view builds the rows that land at the
  /// old offset, and then the right ones again.
  var heldRow: (id: String, offsetFromViewportTop: CGFloat)?

  private var ids: [String] = []
  private var heights: [CGFloat] = []
  /// Each row's top, and the end of the last one.
  private var tops: [CGFloat] = [0]
  private var width: CGFloat = 0
  private var needsHeights = true

  /// For the first rows of a thread nothing is known about.
  private static let firstEstimate: CGFloat = 120
  private static let estimateRange: ClosedRange<CGFloat> = 60...260
  /// Under a pixel is the same height.
  private static let sameHeight: CGFloat = 0.1

  override var collectionViewContentSize: CGSize {
    CGSize(width: width, height: tops[tops.count - 1])
  }

  override func prepare() {
    super.prepare()
    guard let collectionView else { return }
    let width = collectionView.bounds.width
    guard needsHeights || width != self.width else { return }
    needsHeights = false
    self.width = width
    rebuild()
  }

  private func rebuild() {
    let next = rowIds?() ?? []
    let measured = measuredHeights?(next, width) ?? []
    // A row whose content changed keeps its height until it is measured again.
    let last = Dictionary(zip(ids, heights), uniquingKeysWith: { first, _ in first })
    var known: CGFloat = 0
    var knownCount = 0
    for case let height? in measured {
      known += height
      knownCount += 1
    }
    let estimate = knownCount == 0
      ? Self.firstEstimate
      : min(max(known / CGFloat(knownCount), Self.estimateRange.lowerBound), Self.estimateRange.upperBound).rounded()
    ids = next
    heights = next.enumerated().map { index, id in
      (index < measured.count ? measured[index] : nil) ?? last[id] ?? estimate
    }
    stack(from: 0)
  }

  private func stack(from first: Int) {
    var y = first == 0 ? 0 : tops[first]
    tops.removeSubrange(first...)
    tops.reserveCapacity(heights.count + 1)
    tops.append(y)
    for index in first..<heights.count {
      y += heights[index]
      tops.append(y)
    }
  }

  /// A height learned off screen. True when it changes the layout; the caller
  /// invalidates it once for all the rows it measured.
  func setHeight(_ height: CGFloat, ofRow rowId: String, at index: Int) -> Bool {
    guard index < ids.count, ids[index] == rowId, abs(heights[index] - height) > Self.sameHeight else { return false }
    heights[index] = height
    stack(from: index)
    return true
  }

  override func layoutAttributesForElements(in rect: CGRect) -> [UICollectionViewLayoutAttributes]? {
    // The first row that ends below the top of the area.
    var low = 0
    var high = heights.count
    while low < high {
      let middle = (low + high) / 2
      if tops[middle + 1] > rect.minY { high = middle } else { low = middle + 1 }
    }
    var result: [UICollectionViewLayoutAttributes] = []
    while low < heights.count, tops[low] < rect.maxY {
      result.append(attributes(at: low))
      low += 1
    }
    return result
  }

  override func layoutAttributesForItem(at indexPath: IndexPath) -> UICollectionViewLayoutAttributes? {
    guard indexPath.section == 0, indexPath.item < heights.count else { return nil }
    return attributes(at: indexPath.item)
  }

  private func attributes(at index: Int) -> UICollectionViewLayoutAttributes {
    let attributes = UICollectionViewLayoutAttributes(forCellWith: IndexPath(item: index, section: 0))
    attributes.frame = CGRect(x: 0, y: tops[index], width: width, height: heights[index])
    return attributes
  }

  override func targetContentOffset(forProposedContentOffset proposedContentOffset: CGPoint) -> CGPoint {
    guard let heldRow, let index = ids.firstIndex(of: heldRow.id) else { return proposedContentOffset }
    return CGPoint(x: proposedContentOffset.x, y: tops[index] - heldRow.offsetFromViewportTop)
  }

  override func shouldInvalidateLayout(forBoundsChange newBounds: CGRect) -> Bool {
    newBounds.width != width
  }

  override func shouldInvalidateLayout(
    forPreferredLayoutAttributes preferredAttributes: UICollectionViewLayoutAttributes,
    withOriginalAttributes originalAttributes: UICollectionViewLayoutAttributes
  ) -> Bool {
    let index = preferredAttributes.indexPath.item
    return index < heights.count && abs(heights[index] - preferredAttributes.frame.height) > Self.sameHeight
  }

  override func invalidationContext(
    forPreferredLayoutAttributes preferredAttributes: UICollectionViewLayoutAttributes,
    withOriginalAttributes originalAttributes: UICollectionViewLayoutAttributes
  ) -> UICollectionViewLayoutInvalidationContext {
    let index = preferredAttributes.indexPath.item
    if index < heights.count {
      heights[index] = preferredAttributes.frame.height
      stack(from: index)
    }
    return super.invalidationContext(
      forPreferredLayoutAttributes: preferredAttributes,
      withOriginalAttributes: originalAttributes
    )
  }

  override func invalidateLayout(with context: UICollectionViewLayoutInvalidationContext) {
    if context.invalidateEverything || context.invalidateDataSourceCounts { needsHeights = true }
    super.invalidateLayout(with: context)
  }

  /// Rows that come and go with a new size or under a moving prompt box are
  /// simply there: the default fades them.
  override func initialLayoutAttributesForAppearingItem(at itemIndexPath: IndexPath) -> UICollectionViewLayoutAttributes? {
    layoutAttributesForItem(at: itemIndexPath)
  }

  override func finalLayoutAttributesForDisappearingItem(at itemIndexPath: IndexPath) -> UICollectionViewLayoutAttributes? {
    layoutAttributesForItem(at: itemIndexPath)
  }
}
