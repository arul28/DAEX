import SwiftUI
import UIKit

// The Duo's windows for Files, CTO, Activity, Linear and Settings.
//
// Each surface keeps its phone layout on the outer display and every other
// iPhone. On the inner display it gets the two-page grammar of
// `.ade/cache/duo/briefs/DESIGN.md`: a book fold is the boundary between its
// parts held landscape, a laptop fold held portrait. Every control of the
// detail part sits in the system toolbar, so held landscape it lands in the
// edge bar along the curved trailing edge and held portrait in the top bar.
//
// Nothing here fetches on its own: each window reuses the view models, reads
// and actions of the phone screen it replaces, with their machine scope.

// MARK: - Presentations

/// How the app root presents Settings, Activity and Linear.
///
/// Compact: the sheets the phone has always used. Inner display: Settings is a
/// full-screen two-column window held landscape (a sheet held upright, where a
/// split view would overlay its list). Activity occupies the trailing page
/// of a book, a 360pt column on a flat landscape display or a sheet held
/// upright. Linear is a full-screen window in both holds.
struct DuoWindowPresentations: ViewModifier {
  let syncService: SyncService
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  let appUpdateAdvisor: AppUpdateAdvisor

  @Environment(\.duoLayout) private var duo
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @ObservedObject private var chrome = DuoShellChrome.shared
  /// Settings adapts its contents as the phone folds. Keep its presenter
  /// stable until dismissal so an open desktop never loses its stream.
  @State private var settingsAsCover: Bool?
  @State private var settingsOpenPage: String?
  /// Linear's presenter, kept until it is dismissed for the same reason: the
  /// other one is another window, back at its first page and loading again.
  @State private var linearAsCover: Bool?
  /// Activity was opened as a sheet and stays one: turned to landscape, the
  /// column would close it and open it again. (Opened as the column, it has to
  /// become a sheet where there is no room beside the app.)
  @State private var activityAsSheet = false
  /// `postureIsWideLandscape`, taken without animation: a window the posture
  /// changes is there in its new form, not sliding in. Nil on the first frame.
  @State private var laidOutWideLandscape: Bool?

  private var postureIsWideLandscape: Bool { duo.isWide && duo.isLandscape }
  private var wideLandscape: Bool { laidOutWideLandscape ?? postureIsWideLandscape }
  /// Activity as the app-wide trailing column: held landscape, unless the
  /// Hub's two pages are up, which show it in their right page instead.
  private var activityColumn: Bool { wideLandscape && !activityAsSheet && !chrome.hubHostsActivity }
  /// Activity as a sheet: held upright or on a phone, unless the Hub hosts it.
  private var activitySheet: Bool { (!wideLandscape || activityAsSheet) && !chrome.hubHostsActivity }
  /// Settings' two columns: held landscape only. Upright the window is under
  /// ~700pt wide, where a split view lays its list over a dimmed page instead
  /// of beside it, so Settings stays the sheet there.
  private var settingsWindow: Bool { settingsAsCover ?? wideLandscape }
  private var linearWindow: Bool { linearAsCover ?? duo.isWide }

  private var motion: Animation? {
    reduceMotion ? nil : .spring(response: 0.35, dampingFraction: 0.86)
  }

  func body(content: Content) -> some View {
    let showsInspector = activityColumn && syncService.attentionDrawerPresented
    let book: CGRect? = {
      if showsInspector, case .sideBySide(let rect) = duo.fold { return rect }
      return nil
    }()
    // Activity's trailing column is a sibling of the app, not an overlay: the
    // app gives up the width, so its own edge bar steps aside and the column
    // (along the curved edge now) carries Done and its menu there.
    HStack(spacing: 0) {
      content
        // The column takes the curved edge, so the app beside it lays its
        // controls out in top bars instead of an edge bar it no longer reaches.
        .transformEnvironment(\.duoLayout) { layout in
          layout.edgeBarYielded = layout.edgeBarYielded || showsInspector
        }
        .frame(width: book?.minX)
      if showsInspector {
        DuoSeam(axis: .vertical, foldRect: book)
          .ignoresSafeArea(.container, edges: .vertical)
        ActivityDrawerSheet(onCloseInspector: { syncService.attentionDrawerPresented = false })
          .environmentObject(syncService)
          .environmentObject(syncService.attentionDrawer)
          .frame(minWidth: 0, maxWidth: .infinity)
          .frame(width: book == nil ? 360 : nil)
          .transition(.move(edge: .trailing))
      }
    }
    // Only slide on a continuous display. A book changes pages in place.
    .animation(activityColumn && duo.fold == .none ? motion : nil, value: syncService.attentionDrawerPresented)
    .sheet(isPresented: shown(syncService.bindings.settingsPresented, when: !settingsWindow), onDismiss: { rootSheetDismissed("settings") }) {
      settings
    }
    .fullScreenCover(isPresented: shown(syncService.bindings.settingsPresented, when: settingsWindow), onDismiss: { rootSheetDismissed("settings") }) {
      settings
    }
    // Settings opens on its list each time it is opened.
    .onChange(of: syncService.settingsPresented, initial: true) { _, presented in
      settingsAsCover = presented ? wideLandscape : nil
      if !presented { settingsOpenPage = nil }
    }
    .onChange(of: syncService.settingsRequestedPage, initial: true) { _, page in
      guard let page else { return }
      settingsOpenPage = page
      syncService.settingsRequestedPage = nil
    }
    .onChange(of: syncService.linearPanePresented, initial: true) { _, presented in
      linearAsCover = presented ? duo.isWide : nil
    }
    .onChange(of: syncService.attentionDrawerPresented, initial: true) { _, presented in
      activityAsSheet = presented && !wideLandscape && !chrome.hubHostsActivity
    }
    .onChange(of: postureIsWideLandscape, initial: true) { _, wide in
      adeWithoutAnimation {
        laidOutWideLandscape = wide
        if !wide, syncService.attentionDrawerPresented, !chrome.hubHostsActivity { activityAsSheet = true }
      }
    }
    .sheet(isPresented: shown(syncService.bindings.attentionDrawerPresented, when: activitySheet), onDismiss: { rootSheetDismissed("activity") }) {
      ActivityDrawerSheet()
        .environmentObject(syncService)
        .environmentObject(syncService.attentionDrawer)
        .laneShareRootSheet("activity")
    }
    .sheet(isPresented: shown(syncService.bindings.linearPanePresented, when: !linearWindow), onDismiss: { rootSheetDismissed("linear") }) {
      linear
    }
    .fullScreenCover(isPresented: shown(syncService.bindings.linearPanePresented, when: linearWindow), onDismiss: { rootSheetDismissed("linear") }) {
      linear
    }
  }

  private var settings: some View {
    ConnectionSettingsView(syncService: syncService, openPage: $settingsOpenPage)
      .environmentObject(appUpdateAdvisor)
      // A cloud lane's delete asked from a page pushed inside Settings opens
      // over this sheet. A host on the pushed page itself leaves on the push
      // (`onDisappear`), and the root under this sheet can't present.
      .cloudLaneActionsHost()
      .laneShareRootSheet("settings")
  }

  private var linear: some View {
    LinearPaneSheet(syncService: syncService, isWindow: linearWindow)
      .environmentObject(syncService)
      .laneShareRootSheet("linear")
  }

  /// A root sheet has fully closed: a guest link or lane waiting on it presents now.
  @MainActor private func rootSheetDismissed(_ name: String) {
    LaneShareGuestPresenter.shared.rootSheetDismissed(name)
  }

  /// One flag, two presentations: this one shows the flag only while
  /// `condition` holds. A presentation the posture just switched away from may
  /// report itself dismissed; that write is dropped so the flag carries over to
  /// the other presentation instead of closing the surface.
  private func shown(_ flag: Binding<Bool>, when condition: Bool) -> Binding<Bool> {
    Binding(
      get: { condition && flag.wrappedValue },
      set: { newValue in
        guard newValue || condition else { return }
        flag.wrappedValue = newValue
      }
    )
  }
}

// MARK: - Activity

/// The Activity column's bucket: Sessions or Inbox, with counts, as a native
/// segmented control.
struct DuoActivityInspectorFilters: View {
  @EnvironmentObject private var drawer: ActivityDrawerModel
  @Binding var bucket: ActivityBucket

  var body: some View {
    Picker("Activity", selection: $bucket) {
      ForEach(ActivityBucket.allCases, id: \.self) { value in
        let count = drawer.rows(in: value).count
        Text(count > 0 ? "\(value.title) \(count)" : value.title)
          .tag(value)
      }
    }
    .pickerStyle(.segmented)
    .padding(.horizontal, 16)
    .padding(.top, 6)
    .padding(.bottom, 10)
  }
}

/// Desktop's column chips (All, Needs you, Working, Waiting, Done) with their
/// counts, as a toolbar menu: five full labels never fit a 360pt segmented
/// control, and a menu never truncates them.
struct DuoActivityStateMenu: View {
  @EnvironmentObject private var drawer: ActivityDrawerModel

  private var selection: Binding<HubRosterFilter> {
    Binding(
      get: { HubRosterFilter(column: drawer.stateFilter) },
      set: { drawer.stateFilter = $0.column }
    )
  }

  var body: some View {
    let counts = HubRosterFilter.counts(from: drawer.columnCounts)
    ADEMenu {
      Picker("Agent state", selection: selection) {
        ForEach(HubRosterFilter.allCases) { filter in
          Label(
            "\(filter.title)  \(counts[filter] ?? 0)",
            systemImage: filter.column?.systemImage ?? "square.grid.2x2"
          )
          .tag(filter)
        }
      }
      .pickerStyle(.inline)
    } label: {
      Label(
        selection.wrappedValue == .all ? "Filter" : selection.wrappedValue.title,
        systemImage: selection.wrappedValue == .all
          ? "line.3.horizontal.decrease"
          : "line.3.horizontal.decrease.circle.fill"
      )
    }
    .accessibilityLabel("Show \(selection.wrappedValue.title)")
    .accessibilityHint("Shows only the sessions in that state.")
  }
}

// MARK: - Settings

/// Settings at any width. Held landscape on the inner display: Apple Settings'
/// two columns, the settings list on the left and the page a row opens on the
/// right (a book fold puts each on its own page). Everywhere else it is the
/// phone's one stack, the page pushed over the list.
///
/// The page's stack is the same one in both: a turn or a fold brings the list
/// in beside it or puts it under it, and the open page, everything pushed on
/// it and its scroll stay.
struct DuoSettingsSplit<Sidebar: View, Page: View>: View {
  /// Closes Settings. Its button sits on the page column, the trailing stack,
  /// so held landscape iOS puts it at the top of the edge bar under the
  /// thumb; the list column carries none.
  let onClose: () -> Void
  /// The row whose page the right column opens on.
  let landingTitle: String
  /// The open row; nil is the list alone (never beside a page column).
  let openPage: Binding<String?>
  @ViewBuilder var sidebar: () -> Sidebar
  /// The page for a picked row's title. Built on every pass, not kept from
  /// the tap, so the page shows what its values are now.
  @ViewBuilder var page: (String) -> Page

  @Environment(\.duoLayout) private var duo
  private var selection: String? {
    get { openPage.wrappedValue }
    nonmutating set { openPage.wrappedValue = newValue }
  }
  /// Counts the picks; each one rebuilds the right column's stack.
  @State private var picks = 0

  var body: some View {
    DuoLocalFoldReader { fold, size, landscape in
      let split = duo.isWide && landscape && !fold.isStacked
      // Two stacks side by side, not a `NavigationSplitView`: the split
      // owns its page column's pushes and keeps one on top across a new
      // stack, so a picked row could not replace a pushed page.
      HStack(spacing: 0) {
        if split {
          NavigationStack {
            sidebar()
              .duoLeadingColumnContent()
              // A small title, as a split view's list column has.
              .navigationBarTitleDisplayMode(.inline)
              .environment(\.duoSettingsSelection, selectionBinding)
              .environment(\.duoSettingsShow, DuoSettingsShowAction { title in
                selection = title
                picks += 1
              })
          }
          // The list column carries no Close (its page column does), and
          // its rows hand their pages over rather than push.
          .environment(\.settingsClose, nil)
          .frame(width: sidebarWidth(fold: fold, size: size))
          DuoSeam(axis: .vertical, foldRect: fold.frame)
            .ignoresSafeArea(.container, edges: .vertical)
        }
        // Every page in this stack, and every page it pushes, carries
        // Close (`settingsPageClose`). A pick beside the list gives the stack
        // a new identity, so a page the last row pushed goes with it, even
        // when the same row is picked again.
        StackOpensWithPages(path: path(split: split)) {
          Group {
            if split {
              // Under a page always, so it is never seen.
              ADEColor.pageBackground.ignoresSafeArea()
            } else {
              sidebar()
                .environment(\.settingsRootPush, SettingsRootPushAction { selection = $0 })
            }
          }
          .navigationDestination(for: String.self) { title in
            page(title)
              .environment(\.settingsRootPush, nil)
              // Beside the list there is nothing to go back to.
              .navigationBarBackButtonHidden(split)
          }
        }
        .id(picks)
        .environment(\.settingsClose, onClose)
        .modifier(SettingsBarOnTop(isOn: !duo.isWide))
      }
      // The page beside the list is the open one from here on, so a fold keeps it.
      .onChange(of: split, initial: true) { _, split in
        if split, selection == nil { selection = landingTitle }
      }
    }
  }

  private func path(split: Bool) -> Binding<[String]> {
    Binding(
      get: { split ? [selection ?? landingTitle] : (selection.map { [$0] } ?? []) },
      set: { next in
        guard !split, selection != next.first else { return }
        selection = next.first
      }
    )
  }

  private var selectionBinding: Binding<String?> {
    Binding(
      get: { selection ?? landingTitle },
      set: { selection = $0 }
    )
  }

  private func sidebarWidth(fold: DuoFold, size: CGSize) -> CGFloat {
    if case .sideBySide(let rect) = fold {
      return max(0, min(rect.minX, size.width))
    }
    return min(340, size.width * 0.38)
  }
}

/// On the Duo's outer display the bar stays across the top, as the Hub's does
/// (`hubHeaderStaysOnTop`), instead of a rail that costs the list its width. A
/// value, not a condition around the stack: that would build it again on a fold.
private struct SettingsBarOnTop: ViewModifier {
  let isOn: Bool

  func body(content: Content) -> some View {
    #if compiler(>=6.4) && !ADE_IOS_SDK_27_0
    if #available(iOS 27.1, *) {
      content.toolbarVerticalBehavior(isOn ? .disabled : .automatic)
    } else {
      content
    }
    #else
    content
    #endif
  }
}

/// Opens a Settings root row's page by pushing its title on a stack the
/// caller keeps, so the open page outlives a pose change.
struct SettingsRootPushAction: Equatable {
  let push: (String) -> Void

  func callAsFunction(_ title: String) { push(title) }

  static func == (_: Self, _: Self) -> Bool { true }
}

extension EnvironmentValues {
  /// Pushes a Settings root row's page by title. Nil outside the root list.
  @Entry var settingsRootPush: SettingsRootPushAction? = nil
}

extension EnvironmentValues {
  /// The two-column Settings window's selected row (by title). Nil outside it.
  @Entry var duoSettingsSelection: Binding<String?>? = nil
  /// Shows the page for a row's title in the two-column Settings window's
  /// right column. Nil outside its list column, where rows push as usual.
  @Entry var duoSettingsShow: DuoSettingsShowAction? = nil
}

/// `duoSettingsShow`'s action. It writes only the window's own state, so one
/// action equals the next and a redraw of the window does not redraw each row.
struct DuoSettingsShowAction: Equatable {
  let show: (String) -> Void

  func callAsFunction(_ title: String) { show(title) }

  static func == (_: Self, _: Self) -> Bool { true }
}

extension EnvironmentValues {
  /// Closes Settings, for every page of a Settings stack: set on the stack,
  /// read by `settingsPageClose()`. Nil outside Settings and on the Duo's
  /// list column, which carries no Close of its own.
  @Entry var settingsClose: (() -> Void)? = nil
}

extension View {
  /// Settings' close button, the standard close role, on the trailing side of
  /// the page's bar, so every Settings page can be closed, not only the list.
  /// Held landscape in the Duo's right column that is the edge bar.
  func settingsPageClose() -> some View {
    modifier(SettingsPageCloseItem())
  }
}

private struct SettingsPageCloseItem: ViewModifier {
  @Environment(\.settingsClose) private var close

  func body(content: Content) -> some View {
    content.toolbar {
      if let close {
        ToolbarItem(placement: .topBarTrailing) {
          Button(role: .close, action: close)
            .accessibilityLabel("Close settings")
        }
      }
    }
  }
}

// MARK: - Linear

/// Linear in every form it takes. On the inner display it is desktop's three
/// panes: held landscape, the views rail and the issue list share the leading
/// column and the selected issue fills the detail column (one page each when
/// book-folded). A roomy portrait iPad keeps that layout. A narrow upright
/// window or a laptop fold puts the issues above the detail. Everywhere else
/// it is the phone's one stack, the issue pushed over the list.
///
/// The selected issue is the first `.issue` route of the pane's own path, and
/// its stack is the same one in every form: a fold or a turn moves the list
/// beside it, above it or under it, and the open issue, the launch pushed on
/// it and what is typed there stay.
struct DuoLinearWindow<IssueList: View, Destination: View>: View {
  @ObservedObject var store: LinearPaneStore
  @Binding var path: [LinearRoute]
  /// Room for the issues beside or above the open one.
  let showsColumns: Bool
  @ViewBuilder var issueList: () -> IssueList
  @ViewBuilder var destination: (LinearRoute) -> Destination

  @Environment(\.duoLayout) private var duo
  @State private var listPath: [LinearRoute] = []
  /// Counts the issues picked in the list; each one gets a stack of its own.
  @State private var picks = 0

  var body: some View {
    DuoLocalFoldReader { fold, size, landscape in
      let flatLeadingWidth = min(420, size.width * 0.44)
      let sideBySide = switch fold {
      case .sideBySide: true
      case .stacked: false
      case .none: landscape || flatLeadingWidth >= 360
      }
      // Folded, the list is exactly one page: the detail begins at the far
      // edge of the reserved region, even as its width changes.
      let listWidth = fold.frame.map { max(0, min($0.minX, size.width)) } ?? flatLeadingWidth
      let listHeight = fold.frame.map { max(0, min($0.minY, size.height)) } ?? floor(size.height * 0.5)
      let columns = sideBySide ? AnyLayout(HStackLayout(spacing: 0)) : AnyLayout(VStackLayout(spacing: 0))
      columns {
        if showsColumns {
          issuesColumn(sideBySide: sideBySide)
            .frame(width: sideBySide ? listWidth : nil, height: sideBySide ? nil : listHeight)
          seam(sideBySide: sideBySide, foldRect: fold.frame)
        }
        openStack
          .frame(maxWidth: .infinity, maxHeight: .infinity)
      }
    }
    .environment(\.linearIssueSelection, showsColumns
      ? LinearIssueSelection(selectedIssueId: selectedIssue?.id, select: { select($0) })
      : LinearIssueSelection())
    .onChange(of: showsColumns) { _, columns in
      guard !columns else { return }
      // The page pushed on the list stays open where the list has no column.
      // With Linear disconnected it goes: the list's place asks to connect.
      adeWithoutAnimation {
        if !duo.isWide { path += listPath }
        listPath = []
      }
    }
  }

  private var selectedIssue: NormalizedLinearIssue? {
    guard case .issue(let issue)? = path.first else { return nil }
    return issue
  }

  private func select(_ issue: NormalizedLinearIssue) {
    if path.first == .issue(issue) {
      withAnimation(.spring(response: 0.35, dampingFraction: 0.86)) { path = [.issue(issue)] }
    } else {
      // A new stack shows the issue at once instead of sliding it over the last one.
      picks += 1
      path = [.issue(issue)]
    }
  }

  // A divider lies along the stack it is in.
  @ViewBuilder
  private func seam(sideBySide: Bool, foldRect: CGRect?) -> some View {
    if sideBySide {
      HStack(spacing: 0) { DuoSeam(axis: .vertical, foldRect: foldRect) }
        .ignoresSafeArea(.container, edges: .vertical)
    } else {
      VStack(spacing: 0) { DuoSeam(axis: .horizontal, foldRect: foldRect) }
        .ignoresSafeArea(.container, edges: .horizontal)
    }
  }

  /// The rail and the list, in a stack of their own so the list's gear can
  /// still push the connection screen.
  private func issuesColumn(sideBySide: Bool) -> some View {
    NavigationStack(path: $listPath) {
      HStack(alignment: .top, spacing: 0) {
        DuoLinearViewsRail(store: store)
          .padding(.leading, 8)
          .padding(.trailing, 4)
          .padding(.vertical, 8)
        issueList()
      }
      // As `duoLeadingColumnContent`, only while the column ends at a divider.
      .ignoresSafeArea(.container, edges: sideBySide ? .trailing : [])
      .background(ADEColor.pageBackground.ignoresSafeArea())
      .navigationDestination(for: LinearRoute.self) { route in
        destination(route)
      }
    }
  }

  private var openStack: some View {
    NavigationStack(path: openPath) {
      Group {
        if showsColumns {
          ContentUnavailableView(
            "Select an issue",
            systemImage: "list.bullet.rectangle",
            description: Text("Pick an issue to read it here, then launch it into a lane.")
          )
          .background(ADEColor.pageBackground.ignoresSafeArea())
        } else {
          issueList()
        }
      }
      .navigationDestination(for: LinearRoute.self) { route in
        destination(route)
          // Beside the list there is nothing to go back to.
          .navigationBarBackButtonHidden(showsColumns && selectedIssue != nil && route == path.first)
      }
    }
    .id(picks)
  }

  private var openPath: Binding<[LinearRoute]> {
    Binding(
      get: { path },
      set: { next in
        // The issue beside the list is changed there, never popped.
        guard !(showsColumns && selectedIssue != nil && next.isEmpty) else { return }
        path = next
      }
    )
  }
}

/// The issue the wide Linear window shows beside the list. The list's rows
/// select through this instead of pushing when it is set.
struct LinearIssueSelection {
  var selectedIssueId: String?
  var select: ((NormalizedLinearIssue) -> Void)?
}

extension EnvironmentValues {
  @Entry var linearIssueSelection = LinearIssueSelection()
}

/// An issue's two launches as toolbar items: Launch agent pinned and
/// prominent, New lane beside it.
struct DuoLinearLaunchToolbar: ToolbarContent {
  let issue: NormalizedLinearIssue

  var body: some ToolbarContent {
    #if compiler(>=6.4)
    if #available(iOS 27.0, *) {
      ToolbarItem(placement: .topBarPinnedTrailing) {
        launchAgent
      }
    } else {
      ToolbarItem(placement: .primaryAction) {
        launchAgent
      }
    }
    #else
    ToolbarItem(placement: .primaryAction) {
      launchAgent
    }
    #endif
    ToolbarItem(placement: .primaryAction) {
      NavigationLink(value: LinearRoute.launch(issue: issue, laneOnly: true)) {
        Label("New lane", systemImage: "link")
      }
    }
  }

  private var launchAgent: some View {
    NavigationLink(value: LinearRoute.launch(issue: issue, laneOnly: false)) {
      Label("Launch agent", systemImage: "play.fill")
    }
    .buttonStyle(.borderedProminent)
    .tint(LinearBrand.primaryBright)
  }
}

/// Desktop's views rail as a slim Liquid Glass capsule along the list's leading
/// edge: All issues, My issues, then the workspace's projects. Each bubble sets
/// the store's existing filters, so the list reloads the way it always does.
struct DuoLinearViewsRail: View {
  @ObservedObject var store: LinearPaneStore

  private enum Scope: Hashable {
    case all
    case mine
    case project(String)
  }

  private var current: Scope {
    if let projectId = store.projectId { return .project(projectId) }
    return store.assignedToMe ? .mine : .all
  }

  var body: some View {
    GlassEffectContainer {
      ScrollView(.vertical, showsIndicators: false) {
        VStack(spacing: 6) {
          bubble(.all, symbol: "square.stack.3d.up", title: "All issues")
          bubble(.mine, symbol: "person.crop.circle", title: "My issues")
          if !store.projects.isEmpty {
            Divider()
              .frame(width: 22)
              .padding(.vertical, 2)
            // A project is its folder in the project's own colour, like
            // desktop's rail; the name is the label and the tooltip.
            ForEach(store.projects) { project in
              bubble(
                .project(project.id),
                symbol: "folder.fill",
                title: project.name,
                tint: LaneColorPalette.displayColor(forHex: project.color, fallback: ADEColor.textSecondary)
              )
            }
          }
        }
        .padding(.vertical, 8)
      }
      .frame(width: 44)
      .fixedSize(horizontal: false, vertical: true)
      .glassEffect(.regular, in: .capsule)
    }
    .frame(maxHeight: .infinity, alignment: .top)
  }

  private func bubble(_ scope: Scope, symbol: String, title: String, tint: Color? = nil) -> some View {
    let selected = current == scope
    return Button {
      withAnimation(.spring(response: 0.35, dampingFraction: 0.86)) {
        select(scope)
      }
    } label: {
      ZStack {
        Circle()
          .fill(selected ? LinearBrand.primaryBright.opacity(0.22) : Color.clear)
        Image(systemName: symbol)
          .font(.system(size: 15, weight: .medium))
          .foregroundStyle(tint ?? (selected ? LinearBrand.primaryBright : ADEColor.textSecondary))
      }
      .frame(width: 34, height: 34)
      .contentShape(Circle())
    }
    .buttonStyle(.plain)
    .help(title)
    .accessibilityLabel(title)
    .accessibilityAddTraits(selected ? .isSelected : [])
  }

  private func select(_ scope: Scope) {
    switch scope {
    case .all:
      store.projectId = nil
      store.assignedToMe = false
    case .mine:
      store.projectId = nil
      store.assignedToMe = true
    case .project(let id):
      store.projectId = id
    }
  }
}

#if DEBUG
/// Fixture screens for this area, routed by `DuoPreviewRouter`.
enum DuoWindowsPreviews {
  @MainActor
  static func view(_ name: String) -> AnyView? {
    switch name {
    case "duo-files": return AnyView(DuoFilesFixture())
    case "duo-files-split": return AnyView(DuoFilesSplitFixture())
    case "duo-cto": return AnyView(BotsListPreviewScreen())
    case "duo-activity": return AnyView(DuoPresentationFixture(surface: .activity))
    case "duo-settings": return AnyView(DuoPresentationFixture(surface: .settings))
    case "duo-settings-usage": return AnyView(DuoPresentationFixture(surface: .settingsUsage))
    case "duo-settings-github-diagnostics": return AnyView(DuoGitHubDiagnosticsFixture(failed: false))
    case "duo-settings-github-diagnostics-error": return AnyView(DuoGitHubDiagnosticsFixture(failed: true))
    case "duo-linear": return AnyView(DuoLinearFixture())
    // The phone's one-column Linear list: groups, nested sub-issues, rings,
    // PR chips and a delegated agent (`-linearDisplay <grouping>` regroups).
    case "duo-linear-list": return AnyView(PhoneLinearListFixture())
    case "duo-github-issue": return AnyView(DuoGitHubIssueFixture())
    default: return nil
    }
  }
}

/// Fixture for Settings › Integrations › GitHub showing App repo-permission diagnostics
/// (all 5 GitHub-detectable causes, or an honest rate-limit failure with Retry).
private struct DuoGitHubDiagnosticsFixture: View {
  let failed: Bool
  @StateObject private var syncService = SyncService()

  init(failed: Bool) {
    self.failed = failed
    GitHubAccountConnection.shared.seedPreview(state: .connected(login: "octocat"))
    if failed {
      GitHubDirectClient.shared.repoDiagnosticsPreview = .failure(
        GitHubDirectError(kind: .rateLimited, retryAt: Date().addingTimeInterval(15 * 60))
      )
    } else {
      GitHubDirectClient.shared.repoDiagnosticsPreview = .success(
        GitHubDirectRepositoriesDiagnosis(
          checkedCount: 6,
          issues: [
            GitHubAppRepoPermissionIssue(
              owner: "acme-corp",
              name: "billing-api",
              fullName: "acme-corp/billing-api",
              cause: .appNotInstalled,
              accountType: "Organization",
              installationId: nil,
              missingPermissions: [],
              fixUrl: githubAppInstallURLString
            ),
            GitHubAppRepoPermissionIssue(
              owner: "design-org",
              name: "public-tokens",
              fullName: "design-org/public-tokens",
              cause: .repoNotSelected,
              accountType: "Organization",
              installationId: 42,
              missingPermissions: [],
              fixUrl: "https://github.com/organizations/design-org/settings/installations/42"
            ),
            GitHubAppRepoPermissionIssue(
              owner: "octocat",
              name: "sandbox",
              fullName: "octocat/sandbox",
              cause: .missingPermissions,
              accountType: "User",
              installationId: 43,
              missingPermissions: ["contents", "pull_requests"],
              fixUrl: "https://github.com/settings/installations/43"
            ),
            GitHubAppRepoPermissionIssue(
              owner: "enterprise-org",
              name: "core",
              fullName: "enterprise-org/core",
              cause: .orgApprovalPending,
              accountType: "Organization",
              installationId: 44,
              missingPermissions: ["contents", "pull_requests"],
              fixUrl: "https://github.com/organizations/enterprise-org/settings/installations/44"
            ),
            GitHubAppRepoPermissionIssue(
              owner: "legacy-org",
              name: "infra",
              fullName: "legacy-org/infra",
              cause: .installationSuspended,
              accountType: "Organization",
              installationId: 45,
              missingPermissions: [],
              fixUrl: "https://github.com/organizations/legacy-org/settings/installations/45"
            ),
          ],
          incomplete: false
        )
      )
    }
  }

  var body: some View {
    NavigationStack {
      SettingsIntegrationsPage(syncService: syncService, initialAnchor: "github")
    }
  }
}

// MARK: Files fixture

/// The real Files tab over an offline service whose database holds a lane
/// workspace, its folders and two files: Files reads cached rows when no
/// machine answers, so this renders exactly what a cached project shows.
private struct DuoFilesFixture: View {
  var body: some View {
    FilesRootScreen(
      isTabActive: true,
      selectedWorkspaceId: DuoWindowsFixtureData.workspace.id,
      navigationPath: [
        .editor(
          workspaceId: DuoWindowsFixtureData.workspace.id,
          relativePath: DuoWindowsFixtureData.openFilePath,
          focusLine: nil
        )
      ],
      selectedFileTransitionPath: DuoWindowsFixtureData.openFilePath
    )
    .environmentObject(DuoWindowsFixtureData.filesService)
  }
}

/// The Files window with two editor groups open ("Open to the Side"), over
/// the same cached workspace.
private struct DuoFilesSplitFixture: View {
  private var workspace: FilesWorkspace { DuoWindowsFixtureData.workspace }

  var body: some View {
    DuoFilesWindow(
      primary: DuoFilesEditorRef(workspaceId: workspace.id, path: DuoWindowsFixtureData.openFilePath),
      openPrimary: { _, _ in },
      onFind: {},
      tree: { _, _ in EmptyView() },
      editor: { ref, chrome in
        FilesDetailScreen(
          workspace: workspace,
          relativePath: ref.path,
          focusLine: nil,
          transitionNamespace: nil,
          navigateToDirectory: { _ in },
          duoChrome: chrome
        )
      },
      side: DuoFilesEditorRef(workspaceId: workspace.id, path: "apps/ios/ADE/Views/Duo/DuoShell.swift")
    )
    .environmentObject(DuoWindowsFixtureData.filesService)
  }
}

// MARK: Activity and Settings fixtures

/// The app root's real presentation modifier over the Home fixture, with
/// Activity (fixture account snapshot) or Settings already open.
private struct DuoPresentationFixture: View {
  enum Surface { case activity, settings, settingsUsage }
  let surface: Surface

  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }
  @StateObject private var advisor = AppUpdateAdvisor()

  var body: some View {
    DuoPreviewRouter.view(named: "duo-home")
      .modifier(DuoWindowPresentations(syncService: syncService, appUpdateAdvisor: advisor))
      .environmentObject(syncService.attentionDrawer)
      .environment(\.adeResetCreditPreviewCanSpend, surface == .settingsUsage ? true : nil)
      .task {
        syncService.attentionDrawer.rebuild(from: ActivityPreviewData.snapshot)
        // After the first layout, so the root knows its posture, as it does
        // by the time a person taps anything.
        try? await Task.sleep(for: .milliseconds(400))
        switch surface {
        case .activity:
          syncService.attentionDrawerPresented = true
          // The drawer refreshes from the (signed-out) account as it opens;
          // put the fixture rows back once that has run.
          try? await Task.sleep(for: .seconds(2))
          syncService.attentionDrawer.rebuild(from: ActivityPreviewData.snapshot)
        case .settings:
          // Settle the account row the way launch does (no session on a bare
          // simulator, so the real "Sign in to ADE" row), not a spinner.
          await AccountService.shared.bootstrap()
          syncService.settingsPresented = true
        case .settingsUsage:
          MobileUsageQuotaStore.shared.pinPreviewSnapshot(ADEResetCreditRowsPreviewData.settingsSnapshot)
          await AccountService.shared.bootstrap()
          syncService.settingsPresented = true
        }
      }
  }
}

// MARK: GitHub issue fixture

/// The GitHub issue screen over one fixture issue whose title holds code.
private struct DuoGitHubIssueFixture: View {
  private static let repo = GitHubRepoRefDTO(owner: "octo", name: "kite")
  private static let issue = try? JSONDecoder().decode(GitHubIssueRow.self, from: Data(#"""
  {"number": 198, "title": "Document the Worker HTTP API in `docs/API.md`", "state": "open",
   "body": "List each route with its input and its answer.",
   "labels": [{"name": "docs", "color": "0e8a16"}], "assignees": [], "user": {"login": "octocat"},
   "created_at": "2026-12-01T10:00:00Z", "updated_at": "2026-12-02T10:00:00Z"}
  """#.utf8))

  @StateObject private var store = GitHubIssuesPaneStore(sync: SyncMenuSafePublisher.shared.service, repo: repo)

  var body: some View {
    NavigationStack {
      if let issue = Self.issue {
        GitHubIssueDetailScreen(repo: Self.repo, initial: issue, store: store, initialIsFresh: true)
      } else {
        Text("The fixture issue does not decode.")
      }
    }
  }
}

// MARK: Linear fixture

/// The wide Linear window with the real list, rail and issue detail over a
/// fixture workspace (the store reads through `LinearPaneSyncing`).
private struct DuoLinearFixture: View {
  @StateObject private var store = LinearPaneStore(sync: DuoLinearFixtureSync())
  @State private var path: [LinearRoute] = [.issue(DuoLinearFixtureSync.issues[1])]

  var body: some View {
    DuoLinearWindow(store: store, path: $path, showsColumns: true) {
      LinearIssueListScreen(store: store)
    } destination: { route in
      switch route {
      case let .issue(issue):
        LinearIssueDetailScreen(issue: issue, hasLane: issue.id == "lin-2")
      case let .launch(issue, laneOnly):
        LinearLaunchDestination(issue: issue, laneOnly: laneOnly)
      case .connection:
        LinearConnectionScreen(store: store)
      }
    }
    .tint(LinearBrand.primaryBright)
    .task { await store.start() }
  }
}

@MainActor
private final class DuoLinearFixtureSync: LinearPaneSyncing {
  var linearConnectionStatus: LinearConnectionStatus? = LinearConnectionStatus(
    connected: true,
    viewerId: "viewer",
    viewerName: "Arul",
    organizationName: "ADE"
  )

  static let projects = [
    LinearCatalogProject(id: "p-ios", name: "iOS", color: "#5e6ad2"),
    LinearCatalogProject(id: "p-desk", name: "Desktop", color: "#f2994a"),
    LinearCatalogProject(id: "p-sync", name: "Sync", color: "#4cb782"),
  ]

  static let issues: [NormalizedLinearIssue] = [
    issue("lin-1", "ADE-412", "Duo: edge bar for the Work tools pane", state: "In Progress", type: "started", project: "p-ios", priority: 2, assignee: "Arul"),
    issue("lin-2", "ADE-418", "Files window: open a second `EditorGroup`", state: "In Progress", type: "started", project: "p-ios", priority: 1, assignee: "Arul"),
    issue("lin-3", "ADE-377", "Brain reconnect drops the CTO thread", state: "Todo", type: "unstarted", project: "p-sync", priority: 1, assignee: nil),
    issue("lin-4", "ADE-390", "Lane dashboard: stack section", state: "Todo", type: "unstarted", project: "p-desk", priority: 3, assignee: "Arul"),
    issue("lin-5", "ADE-401", "Settings: two-column on the inner display", state: "Backlog", type: "backlog", project: "p-ios", priority: 4, assignee: nil),
    issue("lin-6", "ADE-355", "PR checks graph on phone", state: "Done", type: "completed", project: "p-ios", priority: 3, assignee: "Arul"),
  ]

  private static func issue(
    _ id: String,
    _ identifier: String,
    _ title: String,
    state: String,
    type: String,
    project: String,
    priority: Int,
    assignee: String?
  ) -> NormalizedLinearIssue {
    NormalizedLinearIssue(
      id: id,
      identifier: identifier,
      title: title,
      description: "The inner display should carry desktop's structure: \(title.lowercased()). Keep every control in the system toolbar so the edge bar holds it.",
      projectId: project,
      projectName: projects.first { $0.id == project }?.name,
      teamKey: "ADE",
      teamName: "ADE",
      stateName: state,
      stateType: type,
      priority: priority,
      priorityLabel: ["No priority", "Urgent", "High", "Medium", "Low"][priority],
      labels: ["iphone-duo"],
      assigneeId: assignee == nil ? nil : "viewer",
      assigneeName: assignee,
      createdAt: ISO8601DateFormatter().string(from: Date().addingTimeInterval(-86_400 * 3)),
      updatedAt: ISO8601DateFormatter().string(from: Date().addingTimeInterval(-3_600))
    )
  }

  func attachedLinearIssueIds() -> Set<String> { ["lin-2"] }

  func fetchLinearQuickView() async throws -> LinearQuickView {
    throw NSError(domain: "ADE", code: 17)
  }

  func fetchLinearIssuePickerData() async throws -> LinearIssuePickerData {
    LinearIssuePickerData(projects: Self.projects, users: [], states: [])
  }

  func searchLinearIssues(_ args: LinearIssueSearchArgs) async throws -> LinearIssueSearchResult {
    let matched = Self.issues.filter { issue in
      (args.projectId == nil || issue.projectId == args.projectId)
        && (args.assigneeId == nil || issue.assigneeId == args.assigneeId)
        && (args.stateTypes == nil || args.stateTypes!.contains(issue.stateType ?? ""))
    }
    return LinearIssueSearchResult(
      issues: matched,
      pageInfo: LinearIssueSearchResultPageInfo(hasNextPage: false, endCursor: nil)
    )
  }
}

// MARK: Fixture data

@MainActor
private enum DuoWindowsFixtureData {
  static let projectId = "duo-windows-project"
  static let openFilePath = "apps/ios/ADE/Views/Duo/DuoLayout.swift"

  /// The project's primary workspace: the cache scopes a lane workspace to
  /// lane rows, and the primary one only to the project's root.
  static let workspace = FilesWorkspace(
    id: "primary-ade",
    kind: "primary",
    laneId: nil,
    name: "main",
    branchRef: "main",
    rootPath: "/Users/arul/ADE",
    isReadOnlyByDefault: false
  )

  static let filesService: SyncService = {
    let base = FileManager.default.temporaryDirectory
      .appendingPathComponent("ade-duo-windows-fixture", isDirectory: true)
    try? FileManager.default.removeItem(at: base)
    let database = DatabaseService(baseURL: base)
    try? database.upsertMobileProjectCache(MobileProjectSummary(
      id: projectId,
      displayName: "ADE",
      rootPath: "/Users/arul/ADE",
      repoOwner: "arul28",
      repoName: "ADE",
      laneCount: 1,
      isAvailable: true,
      isCached: true
    ))
    database.setActiveProjectId(projectId)
    try? database.replaceFilesWorkspaces([workspace], expectedProjectId: projectId)
    for (folder, nodes) in folders {
      try? database.cacheDirectorySnapshot(workspaceId: workspace.id, parentPath: folder, includeHidden: true, nodes: nodes)
    }
    for (path, text) in files {
      try? database.cacheFileContentSnapshot(
        workspaceId: workspace.id,
        path: path,
        blob: SyncFileBlob(path: path, size: text.utf8.count, encoding: "utf8", isBinary: false, content: text, languageId: "swift")
      )
    }
    return SyncService(database: database)
  }()

  private static func node(_ path: String, file: Bool, status: String? = nil, size: Int? = nil) -> FileTreeNode {
    FileTreeNode(
      name: lastPathComponent(path),
      path: path,
      type: file ? "file" : "directory",
      hasChildren: file ? nil : true,
      children: nil,
      changeStatus: status,
      size: size
    )
  }

  static let folders: [String: [FileTreeNode]] = [
    "": [node("apps", file: false), node("docs", file: false), node("README.md", file: true, size: 4_210)],
    "apps/ios/ADE/Views/Duo": [
      node("apps/ios/ADE/Views/Duo/DuoHome.swift", file: true, status: "modified", size: 31_820),
      node("apps/ios/ADE/Views/Duo/DuoLayout.swift", file: true, size: 6_154),
      node("apps/ios/ADE/Views/Duo/DuoPreviews.swift", file: true, size: 1_620),
      node("apps/ios/ADE/Views/Duo/DuoShell.swift", file: true, status: "modified", size: 11_904),
      node("apps/ios/ADE/Views/Duo/DuoWindows.swift", file: true, status: "added", size: 48_330),
    ],
  ]

  static let files: [String: String] = [
    "apps/ios/ADE/Views/Duo/DuoLayout.swift": """
    import SwiftUI

    /// Where the fold of an iPhone Duo's inner display sits right now, in the
    /// coordinate space of the view that read it.
    enum DuoFold: Equatable {
      case none
      /// Book: the fold is a vertical line, with a page on each side.
      case sideBySide(CGRect)
      /// Laptop: the fold is a horizontal line.
      case stacked(CGRect)

      var frame: CGRect? {
        switch self {
        case .none: return nil
        case .sideBySide(let rect), .stacked(let rect): return rect
        }
      }
    }

    /// The three layout families every Duo-aware screen designs for.
    enum DuoFamily: Equatable {
      case compact
      case wide
      case tall
    }

    extension DuoLayout {
      func family(for size: CGSize) -> DuoFamily {
        guard isWide else { return .compact }
        return size.width > size.height ? .wide : .tall
      }
    }
    """,
    "apps/ios/ADE/Views/Duo/DuoShell.swift": """
    import SwiftUI

    /// The shell state a pane can set: whether the sidebar should get out of
    /// the way.
    @MainActor
    final class DuoShellChrome: ObservableObject {
      static let shared = DuoShellChrome()
      @Published var sidebarPreferredHidden = false

      func setSidebarPreferredHidden(_ hidden: Bool) {
        guard sidebarPreferredHidden != hidden else { return }
        sidebarPreferredHidden = hidden
      }
    }
    """,
  ]
}
#endif
