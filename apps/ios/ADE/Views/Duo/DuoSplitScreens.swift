import SwiftUI
import UIKit

// MARK: - The split frame

/// What a split's detail column reads about the split around it, and asks of
/// it: the layout family, whether the list column is folded behind a toggle,
/// and whether the detail wants the whole width for now (a PR's Files tab).
@Observable
final class DuoSplitModel {
  /// The family of the whole split, not of the detail column alone.
  var family: DuoFamily = .wide
  /// The list is folded away and the detail's sidebar toggle brings it back
  /// as an overlay.
  var listCollapsible = false
  /// The user has brought back the collapsed list.
  var listShown = false
  /// The detail asked for every column the screen has.
  private(set) var detailWantsFullWidth = false
  /// The split has been on screen: what changes from here on may move. A split
  /// that opens on a wide detail just is wide.
  @ObservationIgnored fileprivate var hasOpened = false

  /// Only what the person does moves, and only the columns do: the posture's
  /// own writes, and rows that change at the same moment, do not.
  static var motion: Animation? {
    UIAccessibility.isReduceMotionEnabled ? nil : .spring(response: 0.35, dampingFraction: 0.86)
  }

  func toggleList() {
    listShown.toggle()
  }

  func setDetailWantsFullWidth(_ wants: Bool) {
    guard detailWantsFullWidth != wants else { return }
    withAnimation(hasOpened ? Self.motion : nil) { detailWantsFullWidth = wants }
  }
}

extension EnvironmentValues {
  /// The split the view sits in, or nil outside one (the phone, a sheet).
  @Entry var duoSplit: DuoSplitModel? = nil
}

/// The detail column's sidebar toggle: shown only while the split can fold
/// its list away (held portrait, or a detail that took the width).
struct DuoSplitListToggle: ToolbarContent {
  let split: DuoSplitModel?
  @Environment(\.duoLayout) private var duo

  var body: some ToolbarContent {
    if let split, split.listCollapsible {
      ToolbarItem(placement: .topBarLeading) {
        // A phone has no sidebar: the list is the screen behind this one, so
        // the way to it is Back, as on Files.
        Button(
          duo.isWide ? (split.listShown ? "Hide list" : "Show list") : "Back",
          systemImage: duo.isWide ? "sidebar.left" : "chevron.backward"
        ) {
          withAnimation(DuoSplitModel.motion) { split.toggleList() }
        }
      }
    }
  }
}

/// The list-and-detail frame the Duo's inner display gives the Lanes, PRs and
/// Files tabs: a desktop-style list column on the left, the selected thing on
/// the right. The list keeps its width; the detail column takes the rest.
///
/// Book-folded, the column edge sits on the fold so each page keeps its own
/// pane, and the hinge is the only divider.
///
/// On adaptive screens (PRs, Lanes) the sidebar slides over the full-width
/// detail in portrait. Wide details can also request both pages. Both columns
/// keep their identity, the list while it is folded away too, so the open tab
/// and both scroll positions survive a fold, a turn and the sidebar button.
struct DuoSplitScaffold<ListColumn: View, DetailColumn: View>: View {
  /// The sidebar's width when the screen is not book-folded.
  var preferredListWidth: CGFloat = 320
  /// Below this the detail column stops being readable; the sidebar gives up
  /// the room first.
  var minimumDetailWidth: CGFloat = 360
  var adaptive = false
  /// Book-folded, the detail takes both pages (Lanes: dashboard | git).
  var detailTakesBothPages = false
  /// The selected row. Picking one closes the list's overlay.
  var selection: String? = nil
  /// Bumped on row activation so tapping the already-selected row also dismisses
  /// the portrait overlay.
  var selectionRevision: Int = 0
  /// Held landscape, ask the app shell to fold its sidebar away while this
  /// is true: list, detail and the edge bar need the whole display.
  var wantsWholeDisplay = false
  @ViewBuilder var list: (CGFloat) -> ListColumn
  @ViewBuilder var detail: () -> DetailColumn

  @Environment(\.duoLayout) private var duo
  @State private var model = DuoSplitModel()

  private struct Arrangement: Equatable {
    var family: DuoFamily
    var collapsible: Bool
    var hidesShellSidebar: Bool
  }

  var body: some View {
    DuoLocalFoldReader { fold, size, landscape in
      let metrics = DuoSplitMetrics(
        fold: fold,
        size: size,
        preferredListWidth: preferredListWidth,
        minimumDetailWidth: minimumDetailWidth
      )
      let family = adaptive ? duo.family(landscape: landscape) : .wide
      let bookFolded: Bool = {
        if case .sideBySide = fold { return true }
        return false
      }()
      // A compact width (a phone, a narrow window) has room for one column:
      // the list folds behind the detail as it does held portrait.
      let collapsible = adaptive
        && (family != .wide || model.detailWantsFullWidth || (detailTakesBothPages && bookFolded))
      let arrangement = Arrangement(
        family: family,
        collapsible: collapsible,
        hidesShellSidebar: adaptive && wantsWholeDisplay && family == .wide
      )
      let isBeside = family == .wide && (!collapsible || model.listShown)
      let isOver = family != .wide && model.listShown
      let listWidth: CGFloat = switch family {
      case .wide: metrics.listWidth
      case .tall: min(preferredListWidth, size.width * 0.6)
      case .compact: size.width
      }

      ZStack(alignment: .leading) {
        // The detail beside the room the list takes, when it takes any.
        HStack(spacing: 0) {
          if isBeside {
            Color.clear.frame(width: listWidth)
            DuoSeam(axis: .vertical, foldRect: metrics.showsDividerRule ? nil : fold.frame)
              .ignoresSafeArea(.container, edges: .bottom)
          }
          detail()
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        }
        .allowsHitTesting(!isOver)
        .accessibilityHidden(isOver)

        if isOver {
          Button(action: hideList) {
            Color.black.opacity(0.18).ignoresSafeArea()
          }
          .buttonStyle(.plain)
          .accessibilityLabel("Hide list")
          .transition(.opacity)
          .zIndex(1)
        }

        list(listWidth)
          .frame(width: listWidth)
          .frame(maxHeight: .infinity, alignment: .top)
          .background {
            if family != .wide { ADEColor.pageBackground.ignoresSafeArea() }
          }
          .overlay(alignment: .trailing) {
            if family != .wide { Rectangle().fill(ADEKit.edge).frame(width: 1).ignoresSafeArea() }
          }
          .offset(x: isBeside || isOver ? 0 : -listWidth)
          // The app's own sidebar can be where it goes.
          .opacity(isBeside || isOver ? 1 : 0)
          // Out of reach, and a search field on it gives up the keyboard.
          .disabled(!isBeside && !isOver)
          .accessibilityHidden(!isBeside && !isOver)
          .accessibilityAction(.escape, hideList)
          .zIndex(2)
      }
      .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
      .background(ADEColor.pageBackground)
      // The posture decided this, so none of it animates: a spring sliding the
      // list in while the window is still resizing through the rotation is
      // what stuttered. The sidebar button's own toggle still animates.
      .onChange(of: arrangement, initial: true) { _, next in
        adeWithoutAnimation {
          model.family = next.family
          if model.listCollapsible != next.collapsible {
            model.listCollapsible = next.collapsible
            // Offer the list immediately when there's no selection.
            model.listShown = next.collapsible && next.family != .wide && selection == nil
          }
          if adaptive {
            DuoShellChrome.shared.setSidebarPreferredHidden(next.hidesShellSidebar)
          }
        }
      }
    }
    .environment(\.duoSplit, model)
    // No `.animation(_:value:)`: it would animate every write, including the
    // posture's. The writes that are the person's carry their own.
    .task { model.hasOpened = true }
    .onChange(of: selection) { _, _ in hideList() }
    .onChange(of: selectionRevision) { _, _ in hideList() }
    .onDisappear {
      if adaptive { DuoShellChrome.shared.setSidebarPreferredHidden(false) }
    }
  }

  private func hideList() {
    guard model.listShown else { return }
    withAnimation(DuoSplitModel.motion) { model.listShown = false }
  }
}

/// How wide each column is for one fold. A book fold hands the left page to
/// the sidebar and starts the detail past the hinge. Other postures keep a
/// normal sidebar width.
struct DuoSplitMetrics: Equatable {
  var listWidth: CGFloat
  /// The space between the columns: the hinge's own width when book-folded, so
  /// nothing is drawn across it.
  var gutterWidth: CGFloat
  /// A hairline between two columns that share one continuous screen. Book-
  /// folded, the hinge is the divider and no line is drawn.
  var showsDividerRule: Bool

  init(
    fold: DuoFold,
    size: CGSize,
    preferredListWidth: CGFloat = 320,
    minimumDetailWidth: CGFloat = 360
  ) {
    let available = max(0, size.width)
    if case .sideBySide(let rect) = fold, rect.minX > 0 {
      // The hardware owns the entire gutter, even on a narrow page.
      listWidth = min(rect.minX, available)
      gutterWidth = rect.width
      showsDividerRule = false
      return
    }
    let ceiling = max(200, available - minimumDetailWidth - 1)
    listWidth = min(max(preferredListWidth, 220), ceiling, available)
    gutterWidth = min(1, available)
    showsDividerRule = true
  }
}

/// What a detail column says before anything is selected. Calm on purpose: it
/// is a resting place, not an error. Its own stack, so the trailing column
/// still carries the edge bar and its app tabs.
struct DuoSplitPlaceholder: View {
  let symbol: String
  let title: String
  let message: String
  /// Activity and Settings with the tabs; a screen whose list column's ⋯
  /// carries them leaves them off the rail.
  var includesUtilities = true
  @Environment(\.duoSplit) private var split

  var body: some View {
    NavigationStack {
      DuoHomeWidgetEmptyState(symbol: symbol, title: title, message: message, tint: ADEColor.accent)
        .background(ADEColor.pageBackground.ignoresSafeArea())
        .toolbar {
          DuoSplitListToggle(split: split)
          DuoAppTabsToolbar(includesUtilities: includesUtilities)
        }
    }
  }
}
