import SwiftUI

// The Work tools pane: the chat's live tools (and its Chat Info, Proof and Pull
// Request pages) beside the thread on the Duo's inner display. See
// DuoWorkSplit.swift for the columns around it.

/// One surface the Work tools pane can show for a chat.
///
/// Two kinds. The five lane **tools** mirror the composer's lane tool chips
/// exactly (the Tools menu lists them). The **pages** are Chat info (desktop's
/// chat actions drawer), its Proof, and the chat's Pull Request. A tab exists
/// only while its surface exists, the same availability the pills and menu
/// items use.
///
/// Declaration order is the order the tools appear in the Tools menu.
enum DuoToolTab: String, CaseIterable, Identifiable, Hashable {
  case git
  case files
  case proof
  case simulator
  /// The account's DAEX Cloud iPhone (`ios@cloud`), on `LiveStage`.
  case cloudIphone
  /// The lane's Android emulator.
  case android
  case macDesktop
  case browser
  case appControl
  case chatInfo
  case pr
  /// Opening a pull request for the chat's lane (desktop opens it where the
  /// PR shows).
  case createPr

  var id: String { rawValue }

  var title: String {
    switch self {
    case .git: return "Git"
    case .files: return "Files"
    case .proof: return "Proof"
    case .simulator: return "iOS"
    case .cloudIphone: return "\(Brand.cloudName) iPhone"
    case .android: return "Android"
    case .macDesktop: return "Desktop"
    case .appControl: return "App Control"
    case .browser: return "Browser"
    case .chatInfo: return "Chat Info"
    case .pr: return "Pull Request"
    case .createPr: return "New Pull Request"
    }
  }

  var symbolName: String {
    switch self {
    case .git: return "arrow.triangle.branch"
    case .files: return "folder.fill"
    case .proof: return "photo.on.rectangle.angled"
    case .simulator: return "apple.logo"
    case .cloudIphone: return "iphone.gen3"
    case .android: return "smartphone"
    case .macDesktop: return "desktopcomputer"
    case .appControl: return "macwindow"
    case .browser: return "globe"
    // Desktop's chat actions drawer toggle (Phosphor TreeStructure).
    case .chatInfo: return "flowchart"
    case .pr: return "arrow.triangle.pull"
    case .createPr: return "plus"
    }
  }

  /// A lane tool, switched in the pane header, as opposed to a chat page.
  var isTool: Bool {
    switch self {
    case .git, .files, .proof, .simulator, .cloudIphone, .android, .macDesktop, .appControl, .browser: return true
    case .chatInfo, .pr, .createPr: return false
    }
  }

  /// A live phone stream whose portrait aspect sets the beside-chat pane width.
  var isLivePhone: Bool {
    switch self {
    case .simulator, .cloudIphone, .android: return true
    default: return false
    }
  }

  /// Shown on the live stage (`LiveStage`) rather than drawn by the pane.
  /// The lane's screen and App Control are live when the host streams them or
  /// when explicitly targeting a remote host stream; otherwise the pane shows
  /// their sheet, with its header.
  func isLiveStage(seed: DuoToolSeed, isRemoteTarget: Bool = false) -> Bool {
    switch self {
    case .simulator, .cloudIphone, .android: return true
    case .macDesktop: return isRemoteTarget || seed.macDesktopStream
    case .appControl: return isRemoteTarget || seed.appControlStream
    case .browser: return seed.browserStream
    default: return false
    }
  }

}

extension WorkToolChip {
  /// The pane tab this chip opens on a wide display.
  var duoToolTab: DuoToolTab {
    switch kind {
    case .simulator: return .simulator
    case .android: return .android
    case .macDesktop: return .macDesktop
    case .browser: return .browser
    case .appControl: return .appControl
    }
  }
}

/// The lane state a tool tab was opened with, so its viewer has a first frame
/// instead of an empty one. Captured from the chips' own poll: the lane tools
/// model is the only poller, and a viewer opened from the pane continues from
/// here.
struct DuoToolSeed: Equatable {
  var appleStatus: AppleDeviceStatus?
  var macDesktop: WorkToolsMacDesktopState?
  var appControl: WorkToolsAppControlState?
  var appControlStream = false
  var macDesktopStream = false
  /// The lane's tools, for the browser's tabs.
  var laneState: WorkToolsLaneState?
  /// The host serves live pictures of a browser tab.
  var browserStream = false
  var androidStatus: AndroidDeviceStatus?
  var cloudIphoneStatus: CloudIphoneStatus?
}

/// What the Work tab's tools pane is showing, and whether it is up.
///
/// One model per Work root, shared by the sessions column (it collapses while
/// this is open, like the desktop sidebar), the chat's pills and its Tools /
/// Chat info buttons (they open it), and the destination (it lays the pane out
/// beside the thread). The pane shows ONE surface at a time; another tool is
/// one tap away on the Tools button or its pill.
@MainActor
final class DuoWorkPaneModel: ObservableObject {
  @Published private(set) var isOpen = false
  @Published private(set) var tab: DuoToolTab?
  /// Optional explicit target lane (e.g. a remote Mac Studio simulator opened
  /// from the Now Live pill or docked from Full Screen). Nil uses unified target
  /// resolution (`workDrawerResolveTarget`).
  @Published private(set) var targetLaneId: String?
  /// True only when `targetLaneId` explicitly targets a remote machine lane
  /// (distinct from an explicit local lane override).
  @Published private(set) var targetIsRemote = false
  #if DEBUG
  /// Preview-only count signaling when fixture tool chips finished seeding.
  @Published private(set) var previewToolChipCount: Int = 0
  #endif
  @Published private(set) var seed = DuoToolSeed()
  /// Where the pane grows from: the corner nearest the pill or button that
  /// opened it, so it reads as coming out of what was tapped.
  @Published private(set) var origin: UnitPoint = .topTrailing
  /// The last state the chips reported, so a tool opened from the Tools menu
  /// starts where a chip tap would have. Not published: it only seeds the
  /// next open.
  private var chipSeed = DuoToolSeed()
  /// Runs just before the pane appears or goes, in the same transaction, so
  /// the Work root can cede (or hand back) the sessions column without a
  /// frame where list, chat and pane all claim their full widths.
  var willChangeOpen: ((Bool) -> Void)?

  /// True when the pane is open on Desktop's full-pane Bento Card Grid home.
  var showsGrid: Bool { isOpen && tab == nil }

  /// Opens the pane directly onto Desktop's full-pane Bento Card Grid (always
  /// reachable from Tools, even when one or more tools/streams are running).
  func openGrid(origin: UnitPoint = .topTrailing) {
    if showsLiveStage || LiveStage.shared.session?.fromPane == true {
      LiveStage.shared.end()
    }
    if !isOpen, self.origin != origin { self.origin = origin }
    if tab != nil { tab = nil }
    if targetLaneId != nil { targetLaneId = nil }
    if targetIsRemote { targetIsRemote = false }
    if !isOpen {
      willChangeOpen?(true)
      isOpen = true
    }
  }

  /// Returns from the currently open tool to the Bento Card Grid without closing
  /// the pane or disturbing the chat's scroll position.
  func backToGrid() {
    openGrid(origin: origin)
  }

  /// Clears any pinned target lane override after the user explicitly switches
  /// device sources so Source switches and folds honor the newly picked host.
  func clearTargetLaneOverride() {
    if targetLaneId != nil { targetLaneId = nil }
    if targetIsRemote { targetIsRemote = false }
  }

  /// Opens a tool or page directly. The pane appears if it was closed, and
  /// switches cleanly if it was open or on the grid.
  func open(
    _ tab: DuoToolTab,
    seed: DuoToolSeed? = nil,
    targetLaneId: String? = nil,
    targetIsRemote: Bool = false,
    origin: UnitPoint = .topTrailing
  ) {
    let next = seed ?? (tab.isTool ? chipSeed : DuoToolSeed())
    if self.seed != next { self.seed = next }
    if !isOpen, self.origin != origin { self.origin = origin }
    if self.targetLaneId != targetLaneId { self.targetLaneId = targetLaneId }
    if self.targetIsRemote != targetIsRemote { self.targetIsRemote = targetIsRemote }
    if self.tab != tab { self.tab = tab }
    if !isOpen {
      willChangeOpen?(true)
      isOpen = true
    }
  }

  /// Opens the tool a lane tool chip stands for, seeded from the chip's poll
  /// (including remote devices like Mac Studio on a Windows chat).
  /// Passes an explicit `targetLaneId` for both local and remote chips so a
  /// persisted remote/Cloud preference never hijacks an explicit pill tap.
  func open(
    chip: WorkToolChip,
    tools: WorkLaneToolsModel,
    localLaneId: String,
    macDesktopStream: Bool,
    origin: UnitPoint = .topTrailing
  ) {
    if let remote = chip.remote {
      let read = tools.remoteReads[remote.laneId]
      open(
        chip.duoToolTab,
        seed: DuoToolSeed(
          appleStatus: read?.apple,
          macDesktop: read?.macDesktop,
          appControl: nil,
          appControlStream: false,
          macDesktopStream: macDesktopStream,
          androidStatus: read?.android
        ),
        targetLaneId: remote.laneId,
        targetIsRemote: true,
        origin: origin
      )
      return
    }
    open(chip.duoToolTab, seed: DuoToolSeed(
      appleStatus: tools.appleStatus,
      macDesktop: tools.macDesktopState,
      appControl: tools.appControlState,
      appControlStream: tools.appControlStream,
      macDesktopStream: macDesktopStream,
      androidStatus: tools.androidStatus
    ), targetLaneId: localLaneId.isEmpty ? nil : localLaneId, targetIsRemote: false, origin: origin)
  }

  /// True while the pane shows the Tools grid or one of the lane tools.
  var showsTool: Bool { isOpen && (showsGrid || (tab?.isTool ?? false)) }

  /// True while the pane holds a live stream on the stage, which draws its
  /// own controls over the pane's whole height.
  var showsLiveStage: Bool {
    guard isOpen, let tab else { return false }
    if tab.isLiveStage(seed: seed, isRemoteTarget: targetIsRemote) { return true }
    return LiveStage.shared.session?.fromPane == true
  }

  /// A button or pill for one surface: opens it, or puts it away when it is
  /// already up.
  func toggle(_ tab: DuoToolTab, origin: UnitPoint = .topTrailing) {
    if isOpen, self.tab == tab {
      close()
    } else {
      open(tab, origin: origin)
    }
  }

  func close() {
    if showsLiveStage || LiveStage.shared.session?.fromPane == true {
      LiveStage.shared.end()
    }
    if isOpen {
      willChangeOpen?(false)
      isOpen = false
    }
    if tab != nil { tab = nil }
    if targetLaneId != nil { targetLaneId = nil }
    if targetIsRemote { targetIsRemote = false }
    if seed != DuoToolSeed() { seed = DuoToolSeed() }
  }

  /// Captures the latest polled seed from the chat's tool chips without
  /// publishing an unused tab array on every 10s poll.
  func setToolSeed(_ seed: DuoToolSeed, chipCount: Int) {
    chipSeed = seed
    #if DEBUG
    if previewToolChipCount != chipCount {
      previewToolChipCount = chipCount
    }
    #endif
  }
}

/// Reads one fact about the pane, for a view that is not otherwise observing
/// it: which surface it shows (the chat's pill row draws that pill
/// selected), or whether it holds a live stream on the stage. With no pane
/// (the phone) it reads `fallback`.
struct DuoPaneReader<Value, Content: View>: View {
  let pane: DuoWorkPaneModel?
  let read: (DuoWorkPaneModel) -> Value
  let fallback: Value
  @ViewBuilder var content: (Value) -> Content

  var body: some View {
    if let pane {
      Observed(pane: pane, read: read, content: content)
    } else {
      content(fallback)
    }
  }

  private struct Observed: View {
    @ObservedObject var pane: DuoWorkPaneModel
    let read: (DuoWorkPaneModel) -> Value
    let content: (Value) -> Content

    var body: some View {
      content(read(pane))
    }
  }
}

// MARK: - Pane header contributions

private struct DuoPaneControlsInBarKey: EnvironmentKey {
  static let defaultValue = false
}

extension EnvironmentValues {
  /// Only panes that install DuoPaneHeaderActionsKey can host a tool's toolbar.
  @Entry var hostsToolHeader = false

  /// The pane's controls are drawn by the system bar (the Duo's edge bar), not
  /// the pane's own header row: controls drop their own glass, and the
  /// Watch | Control pair stands vertically like the rest of the bar.
  var duoPaneControlsInBar: Bool {
    get { self[DuoPaneControlsInBarKey.self] }
    set { self[DuoPaneControlsInBarKey.self] = newValue }
  }
}

private struct DuoPaneActionsRowKey: EnvironmentKey {
  static let defaultValue = false
}

extension EnvironmentValues {
  /// With the controls on the edge bar, the pane still draws a few of them in
  /// its own top row: the ones that are not a single symbol (Watch | Control,
  /// the PR's watch chip). True for that row's copy of the controls.
  var duoPaneActionsRow: Bool {
    get { self[DuoPaneActionsRowKey.self] }
    set { self[DuoPaneActionsRowKey.self] = newValue }
  }
}

/// A pane control that stays in the pane's own top row when the rest move to
/// the edge bar (a capsule, not a single symbol).
struct DuoPaneRowOnly<Content: View>: View {
  @ViewBuilder let content: () -> Content
  @Environment(\.duoPaneControlsInBar) private var inBar
  @Environment(\.duoPaneActionsRow) private var row

  var body: some View {
    if !inBar || row {
      content()
    }
  }
}

/// What the open tool adds to the pane header: its actions (Inspect, Rotate,
/// Speed, Watch | Control…) and a one-line status ("iPhone 16 Pro · Watching").
///
/// The pane sits inside the chat column's navigation stack, so a toolbar item
/// declared by a viewer would land in the chat's rail. Viewers hand their
/// controls to the pane through these preferences instead; the pane draws them
/// in its own header row.
struct DuoPaneHeaderActions {
  let content: AnyView
  var replacesTitle = false
}

struct DuoPaneHeaderActionsKey: PreferenceKey {
  static var defaultValue: DuoPaneHeaderActions?
  static func reduce(value: inout DuoPaneHeaderActions?, nextValue: () -> DuoPaneHeaderActions?) {
    value = value ?? nextValue()
  }
}

struct DuoPaneHeaderStatusKey: PreferenceKey {
  static var defaultValue: String?
  static func reduce(value: inout String?, nextValue: () -> String?) {
    value = value ?? nextValue()
  }
}

extension View {
  /// Hands this tool's controls and status line to the tools pane header.
  /// Inert outside the pane: nothing else reads these preferences.
  func duoPaneHeader<Actions: View>(
    status: String?,
    @ViewBuilder actions: () -> Actions
  ) -> some View {
    preference(key: DuoPaneHeaderActionsKey.self, value: DuoPaneHeaderActions(content: AnyView(actions())))
      .preference(key: DuoPaneHeaderStatusKey.self, value: status)
  }
}

/// One of the pane header's tool actions: a symbol on a small glass circle,
/// the same control the system draws for a toolbar item.
struct DuoPaneActionButton: View {
  let title: String
  let systemImage: String
  var isOn = false
  var role: ButtonRole?
  let action: () -> Void
  @Environment(\.duoPaneControlsInBar) private var inBar
  @Environment(\.duoPaneActionsRow) private var row

  var body: some View {
    if !(inBar && row) {
      buttonBody
    }
  }

  @ViewBuilder
  private var buttonBody: some View {
    let button = Button(role: role) {
      ADEHaptics.light()
      action()
    } label: {
      if inBar {
        // A bar item: the bar draws the glass; the label names it for the
        // bar's overflow menu and VoiceOver.
        Label(title, systemImage: systemImage)
          .symbolVariant(isOn ? .fill : .none)
      } else {
        Image(systemName: systemImage)
          .font(.system(size: 16, weight: .medium))
          .foregroundStyle(isOn ? ADEColor.accent : Color.primary)
          .frame(width: 22, height: 22)
      }
    }
    .accessibilityLabel(title)
    .accessibilityAddTraits(isOn ? .isSelected : [])
    if inBar {
      button
    } else {
      button
        .buttonStyle(.glass)
        .buttonBorderShape(.circle)
    }
  }
}

/// A menu among the pane's controls (hardware buttons, the PR's ⋯): a glass
/// circle in the pane header, a plain bar item on the edge bar.
struct DuoPaneActionMenu<Items: View>: View {
  let title: String
  let systemImage: String
  @ViewBuilder let items: () -> Items
  @Environment(\.duoPaneControlsInBar) private var inBar
  @Environment(\.duoPaneActionsRow) private var row

  var body: some View {
    if inBar && row {
      EmptyView()
    } else if inBar {
      ADEMenu {
        items()
      } label: {
        Label(title, systemImage: systemImage)
      }
    } else {
      ADEMenu {
        items()
      } label: {
        Image(systemName: systemImage)
          .font(.system(size: 16, weight: .medium))
          .frame(width: 22, height: 22)
      }
      .buttonStyle(.glass)
      .buttonBorderShape(.circle)
      .accessibilityLabel(title)
    }
  }
}

// MARK: - The pane

/// The tools pane: a header row, then the open tool or page filling the rest.
///
/// Plain content inside the chat column's stack (never a stack of its own: a
/// nested stack would take over the chat's title and rail). Its header is its
/// own row, not toolbar items, for the same reason: the surface's name, its
/// status line, and the open surface's own controls at the trailing end (a
/// tool's rotate and Watch | Control, the PR's ⋯).
///
/// Beside the chat, Close is the chat's toolbar's (the top of the edge bar,
/// or the top bar's trailing end), so the header has none. Stacked over the
/// chat (laptop, tent) the pane is a half of its own and draws its Close.
///
/// Content is supplied by the destination, which is where the chat's PR,
/// proof artifacts and chat info live, so a page reuses those views with
/// their own data instead of re-fetching anything at the pane level.
struct DuoToolsPane<GridContent: View, Content: View>: View {
  @ObservedObject var model: DuoWorkPaneModel
  @ViewBuilder var gridContent: () -> GridContent
  @ViewBuilder var content: (DuoToolTab, DuoToolSeed, String?) -> Content
  @State private var status: String?
  /// The surface draws its own controls over its whole height (the live
  /// stage), so the pane has no header row.
  @State private var hidesHeader = false
  @Environment(\.duoWorkFamily) private var family
  @Environment(\.duoLayout) private var duo

  /// Beside the chat: Close & Back-to-Grid live on the Duo edge rail when present.
  private var besideChat: Bool { family != .tall }

  /// On the edge bar the pane's header row is drawn by the chat's bar, on
  /// the title capsule's row (`DuoChatRail`): a row drawn by the pane under
  /// the bar's band could be seen but not tapped. The pane starts under it.
  private var edgeBrowser: Bool {
    besideChat && duo.hasEdgeBar && model.tab == .browser && !model.showsGrid
  }
  private var headerInBar: Bool { besideChat && duo.hasEdgeBar && !edgeBrowser }

  private var headerHeight: CGFloat { edgeBrowser ? 44 : 52 }
  private var statusHeight: CGFloat { 18 }

  var body: some View {
    let tab = model.tab
    let showingGrid = model.showsGrid || tab == nil
    let suppressHeader = !showingGrid && hidesHeader

    ZStack {
      if showingGrid {
        WorkToolsPickerBackdropView()
      } else {
        ADEColor.pageBackground.ignoresSafeArea()
      }

      VStack(spacing: 0) {
        Color.clear
          .frame(height: headerInBar || suppressHeader ? 0 : headerHeight
            + (!showingGrid && status != nil && !besideChat ? statusHeight - 8 : 0))
        Group {
          if showingGrid {
            gridContent()
              .transition(.opacity)
          } else if let tab {
            content(tab, model.seed, model.targetLaneId)
              // A fresh viewer per tool + target lane: two tools never share a stream.
              .id("\(tab.rawValue)|\(model.targetLaneId ?? "")")
              // The surface's controls are drawn in this pane's header row.
              .environment(\.duoPaneControlsInBar, false)
              .environment(\.hostsToolHeader, true)
              .transition(.opacity)
          }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
      }
      // On stacked/laptop layouts without a top rail (`!besideChat && !duo.hasEdgeBar`),
      // keep a subtle floating Back-to-Tools button reachable when a live stream
      // hides the pane header. When `besideChat` is true, `DuoChatRail.closeSlot`
      // already provides the single authoritative Back-to-Tools button in the bar.
      .overlay(alignment: .topLeading) {
        if suppressHeader, !besideChat, !duo.hasEdgeBar {
          backToGridButton
            .padding(.top, 10)
            .padding(.leading, 12)
        }
      }
    }
    .animation(.snappy(duration: 0.2), value: showingGrid)
    // The pane's header floats over its content like the chat's: a soft
    // edge, never the hard band iOS picks under a bar with wide items.
    .scrollEdgeEffectStyle(.soft, for: .top)
    .overlayPreferenceValue(DuoPaneHeaderActionsKey.self, alignment: .top) { actions in
      if !headerInBar, !suppressHeader {
        header(tab: showingGrid ? nil : tab, showingGrid: showingGrid, actions: showingGrid ? nil : actions)
      }
    }
    .onPreferenceChange(DuoPaneHeaderStatusKey.self) { next in
      if status != next { status = next }
    }
    .onPreferenceChange(DuoPaneHidesHeaderKey.self) { next in
      if hidesHeader != next { hidesHeader = next }
    }
    .onChange(of: showingGrid) { _, isGrid in
      if isGrid {
        if hidesHeader { hidesHeader = false }
        if status != nil { status = nil }
      }
    }
    // Use the browser's own single row. The chat title otherwise imposes
    // the full navigation bar height on the page and its bottom safe inset.
    .ignoresSafeArea(.container, edges: edgeBrowser ? .vertical : [])
    .padding(.trailing, edgeBrowser ? -12 : 0)
    .accessibilityIdentifier("Duo.Work.ToolsPane")
  }

  @ViewBuilder
  private func header(tab: DuoToolTab?, showingGrid: Bool, actions: DuoPaneHeaderActions?) -> some View {
    if besideChat {
      sideHeader(tab: tab, showingGrid: showingGrid, actions: actions)
    } else {
      rowHeader(tab: tab, showingGrid: showingGrid, actions: actions)
    }
  }

  /// Beside the chat (iPad / Duo portrait without edge bar): unified tool-pane
  /// header with brand icon, title, status, and tool actions. Back-to-Tools &
  /// Close live exclusively in `DuoChatRail.closeSlot` so navigation is never
  /// duplicated.
  private func sideHeader(tab: DuoToolTab?, showingGrid: Bool, actions: DuoPaneHeaderActions?) -> some View {
    VStack(spacing: 0) {
      HStack(spacing: 10) {
        if !showingGrid, let tab, actions?.replacesTitle != true {
          WorkToolBrandMarkView(tab: WorkUnifiedToolTab(duoToolTab: tab), size: 19, colored: true)
        }
        DuoPaneHeaderRow(
          title: showingGrid ? "Tools" : tab?.title,
          status: showingGrid ? nil : status,
          actions: actions
        )
      }
      .frame(height: headerHeight)
      .padding(.horizontal, edgeBrowser ? 8 : 16)
      if !showingGrid {
        Divider()
          .opacity(0.35)
      }
    }
  }

  @ViewBuilder
  private func rowHeader(tab: DuoToolTab?, showingGrid: Bool, actions: DuoPaneHeaderActions?) -> some View {
    VStack(alignment: .leading, spacing: 0) {
      HStack(spacing: 8) {
        if !showingGrid {
          backToGridButton
        }
        if let actions, actions.replacesTitle {
          actions.content
        } else {
          Text(showingGrid ? "Tools" : (tab?.title ?? "Tools"))
            .font(.headline)
            .foregroundStyle(ADEColor.textPrimary)
            .lineLimit(1)
            .accessibilityAddTraits(.isHeader)
          Spacer(minLength: 8)
          if let actions {
            HStack(spacing: 6) { actions.content }
              .fixedSize()
          }
        }
        closeButton
      }
      .frame(height: headerHeight)
      // Tucked up under the name: the two read as one block.
      .padding(.bottom, !showingGrid && status != nil ? -8 : 0)
      if !showingGrid, let status {
        Text(status)
          .font(.footnote)
          .foregroundStyle(ADEColor.textSecondary)
          .lineLimit(1)
          .truncationMode(.tail)
          .frame(height: statusHeight, alignment: .top)
      }
    }
    .padding(.horizontal, 14)
  }

  private var backToGridButton: some View {
    DuoPaneActionButton(title: "Back to Tools", systemImage: "square.grid.2x2") {
      model.backToGrid()
    }
    .accessibilityIdentifier("Duo.Work.ToolsPane.BackToGrid")
  }

  private var closeButton: some View {
    DuoPaneActionButton(title: "Close", systemImage: "xmark") {
      model.close()
    }
    .accessibilityIdentifier("Duo.Work.ToolsPane.Close")
  }
}

/// The pane's header row beside the chat: the surface's name and its status
/// side by side, then its own controls at the trailing end ("Pull Request
/// #1852 · Merged … ⋯"). Drawn by the pane under a top bar, and by the chat's
/// bar itself on the edge bar.
struct DuoPaneHeaderRow: View {
  let title: String?
  let status: String?
  let actions: DuoPaneHeaderActions?

  var body: some View {
    if let actions, actions.replacesTitle {
      actions.content.environment(\.duoPaneControlsInBar, false)
    } else {
      HStack(spacing: 10) {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
          if let title {
            Text(title)
              .font(.headline)
              .foregroundStyle(ADEColor.textPrimary)
              .accessibilityAddTraits(.isHeader)
              .layoutPriority(1)
          }
          if let status {
            // Whole or not at all: a status cut to "iPh…ing" says nothing.
            ViewThatFits(in: .horizontal) {
              Text(status)
              Color.clear.frame(width: 0, height: 0)
            }
            .font(.subheadline)
            .foregroundStyle(ADEColor.textSecondary)
          }
        }
        Spacer(minLength: 8)
        if let actions {
          HStack(spacing: 6) { actions.content }
            .fixedSize()
            .environment(\.duoPaneControlsInBar, false)
        }
      }
      .lineLimit(1)
    }
  }
}

/// The chat column and the tools pane, laid out around the fold.
///
/// Side by side (every flat posture, held either way, and an iPad): the
/// thread runs from the column's leading edge to the display's hinge and the
/// pane from the hinge to the edge bar, flat or book-folded alike, so the
/// hinge is always the divider (an iPad, or the open display held upright,
/// splits on the window's middle). The pane grows out of the pill or button
/// that opened it.
///
/// Stacked (laptop and tent: hinge bent, fold across): the top half is always
/// the tool area, the thread with its composer the bottom half. With nothing
/// open the top half offers what can open there (`idle`).
struct DuoWorkChatPaneSplit<Chat: View, Tools: View, Idle: View>: View {
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.duoWorkFamily) private var family
  /// The window's right edge in global coordinates (past the edge bar).
  @State private var windowMaxX: CGFloat = 0
  let isOpen: Bool
  let origin: UnitPoint
  let chat: () -> Chat
  let tools: () -> Tools
  let idle: () -> Idle
  /// Stacked (laptop, upright) with nothing open, the top half shows what can
  /// open there. False for a chat made for the whole screen (the CTO): the
  /// thread takes the height until something opens.
  var showsIdle = true
  /// The pane, when it can hold a live stream: a stream placed "above the
  /// chat" stacks the halves on any posture.
  var stagePane: DuoWorkPaneModel?
  @ObservedObject private var placements = LiveStagePlacements.shared
  @ObservedObject private var picture = LiveStagePicture.shared
  @Environment(\.duoLayout) private var duo
  /// The chat's title, when the chat draws it itself (a stream above it).
  @Environment(\.duoChatInlineHeader) private var inlineHeader
  /// The window's full height (past the bars), which a live pane spans.
  @State private var windowHeight: CGFloat = 0

  init(
    isOpen: Bool,
    origin: UnitPoint = .topTrailing,
    showsIdle: Bool = true,
    stagePane: DuoWorkPaneModel? = nil,
    @ViewBuilder chat: @escaping () -> Chat,
    @ViewBuilder tools: @escaping () -> Tools,
    @ViewBuilder idle: @escaping () -> Idle
  ) {
    self.isOpen = isOpen
    self.origin = origin
    self.showsIdle = showsIdle
    self.stagePane = stagePane
    self.chat = chat
    self.tools = tools
    self.idle = idle
  }

  var body: some View {
    // The reader is always present and the thread always sits in the same slot
    // within a family, so opening a tool beside the chat does not re-create
    // the transcript (which would drop the reader's place).
    DuoPaneReader(pane: stagePane, read: \.showsLiveStage, fallback: false) { live in
      reader(stacked: placements.stacks(layout: duo, family: family, live: live), live: live)
    }
    .background {
      GeometryReader { full in
        Color.clear
          .onGeometryChange(for: CGFloat.self) { $0.frame(in: .global).maxX.rounded() } action: { maxX in
            if windowMaxX != maxX { windowMaxX = maxX }
          }
          .onGeometryChange(for: CGFloat.self) { $0.size.height.rounded() } action: { height in
            if windowHeight != height { windowHeight = height }
          }
      }
      .ignoresSafeArea()
    }
    .animation(DuoWorkMetrics.paneMotion(reduceMotion: reduceMotion), value: isOpen)
  }

  private func reader(stacked: Bool, live: Bool) -> some View {
    GeometryReader { proxy in
      // The window's middle in this area's coordinates. The area stops at the
      // edge bar (its trailing safe area), so the window's right edge is read
      // by a reader that ignores it.
      let hingeX: CGFloat? = windowMaxX > 0 ? windowMaxX / 2 - proxy.frame(in: .global).minX : nil
      layout(
        fold: DuoFoldReading.fold(in: proxy),
        hingeX: hingeX,
        size: proxy.size,
        topInset: proxy.safeAreaInsets.top,
        stacked: stacked,
        live: live
      )
    }
  }

  private var paneTransition: AnyTransition {
    reduceMotion
      ? .opacity
      : .asymmetric(
          insertion: .move(edge: .trailing).combined(with: .opacity),
          removal: .opacity
        )
  }

  @ViewBuilder
  private func layout(fold: DuoFold, hingeX: CGFloat?, size: CGSize, topInset: CGFloat, stacked: Bool, live: Bool) -> some View {
    if stacked {
      let split = DuoWorkMetrics.tallSplit(height: size.height, fold: fold)
      // Respect the physical fold or standard top split cleanly without shrinking
      // the pane unpredictably around a placeholder aspect.
      let top = split.top
      let topShown = isOpen || showsIdle
      VStack(spacing: 0) {
        ZStack {
          if isOpen {
            tools()
              .transition(.opacity)
          } else {
            idle()
              .transition(.opacity)
          }
        }
        .frame(maxWidth: .infinity)
        // A live stream runs up under the bar to the screen's top edge: its
        // half grows upward past the bar, so the chat below does not move.
        .frame(height: topShown ? top + (live && isOpen ? topInset : 0) : 0)
        .frame(height: topShown ? top : 0, alignment: .bottom)
        .clipped(antialiased: false, when: !(live && isOpen))
        DuoSeam(axis: .horizontal, foldRect: split.fold)
          .opacity(topShown ? 1 : 0)
          .frame(height: topShown ? nil : 0)
        chat()
          // The stream took the bar: the chat's title sits on its own half.
          .safeAreaInset(edge: .top, spacing: 0) {
            if live, isOpen, let inlineHeader {
              inlineHeader
                .padding(.horizontal, 16)
                .padding(.vertical, 8)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
          }
          .frame(maxWidth: .infinity, maxHeight: .infinity)
      }
    } else {
      // `size` is the room left of the edge bar (the bar is this area's
      // trailing safe area); the hinge is where the display folds.
      // Portrait live phone panes set their own aspect-matched width so the
      // phone runs flush at full window height with no bars, giving the rest
      // of the width to chat (never below `minChatWidth`). Landscape devices,
      // Desktop, Browser, Files and Git keep the hinge split.
      let fullHeight = windowHeight > 0 ? windowHeight : size.height
      let phoneAspect = picture.aspect ?? DuoWorkMetrics.defaultPhoneAspect
      let isPortraitPhonePane = isOpen
        && live
        && stagePane?.tab?.isLivePhone == true
        && phoneAspect > 0
        && phoneAspect <= 1.05
      let split = isPortraitPhonePane
        ? DuoWorkMetrics.livePhoneSplit(width: size.width, height: fullHeight, fold: fold, aspect: phoneAspect)
        : DuoWorkMetrics.wideSplit(width: size.width, fold: fold, hingeX: hingeX)
      let chatWidth = split.chat
      HStack(spacing: 0) {
        chat()
          // Exactly to the hinge or phone seam: a flexible chat beside a
          // flexible pane would be handed half the room regardless of aspect.
          .frame(width: isOpen ? chatWidth : nil)
          .frame(maxWidth: isOpen ? nil : .infinity, maxHeight: .infinity)
          // Alone across a book fold the composer sits under the thread it
          // writes to, the same width (it sat on the right page only, under
          // a thread spanning both). Work and CTO lay out the same.
          .environment(\.duoComposerLeadingInset, 0)
        if isOpen {
          DuoSeam(axis: .vertical, foldRect: split.fold)
          tools()
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .transition(paneTransition)
        }
      }
    }
  }
}

/// Watch | Control for a live viewer in the tools pane header: two symbols in
/// one glass capsule. Watching is the default and the selected half; Control
/// fills as it is held and takes over only after the full hold, the same 0.6 s
/// rule the full-screen viewer has. While controlling, the eye hands the
/// device back.
struct DuoWatchControlSwitch: View {
  let controlling: Bool
  /// Why Control cannot be taken right now (an agent holds the device, the
  /// host cannot take input…), or nil when it can.
  let controlBlocker: String?
  let holdDuration: Double
  @Binding var holdProgress: CGFloat
  let onBeginControl: () -> Void
  let onEndControl: () -> Void
  let onBlocked: () -> Void
  let onEarlyRelease: () -> Void
  @Environment(\.duoPaneControlsInBar) private var inBar
  @Environment(\.duoPaneActionsRow) private var row

  var body: some View {
    if inBar && !row {
      // The edge bar's items are single symbols; the switch stays a capsule
      // in the pane's own top row.
      EmptyView()
    } else {
      HStack(spacing: 0) { cells }
        .padding(.horizontal, 2)
        .glassEffect(.regular.interactive(), in: Capsule())
    }
  }

  private var controlEnabled: Bool { controlBlocker == nil }

  @ViewBuilder
  private var cells: some View {
    Button {
      ADEHaptics.light()
      if controlling { onEndControl() }
    } label: {
      Image(systemName: controlling ? "eye" : "eye.fill")
        .font(.system(size: 16, weight: .medium))
        .foregroundStyle(controlling ? Color.primary : ADEColor.accent)
        .frame(width: 40, height: 40)
        .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityLabel(controlling ? "Return to agent" : "Watching")
    .accessibilityAddTraits(controlling ? [] : .isSelected)

    controlCell
  }

  private var controlCell: some View {
    Image(systemName: controlling ? "hand.point.up.left.fill" : "hand.point.up.left")
      .font(.system(size: 16, weight: .medium))
      .foregroundStyle(controlling ? ADEColor.warning : (controlEnabled ? Color.primary : Color.secondary))
      .frame(width: 40, height: 40)
      .background {
        // The hold fills a ring around the hand, so the wait is visible.
        Circle()
          .trim(from: 0, to: holdProgress)
          .stroke(ADEColor.warning, style: StrokeStyle(lineWidth: 2.5, lineCap: .round))
          .rotationEffect(.degrees(-90))
          .frame(width: 32, height: 32)
      }
      .contentShape(Rectangle())
      .onLongPressGesture(
        minimumDuration: holdDuration,
        maximumDistance: 24,
        perform: {
          guard controlEnabled, !controlling else { return }
          holdProgress = 0
          ADEHaptics.success()
          onBeginControl()
        },
        onPressingChanged: { pressing in
          guard !controlling else { return }
          guard controlEnabled else {
            if pressing { onBlocked() }
            return
          }
          if pressing {
            ADEHaptics.light()
            withAnimation(.linear(duration: holdDuration)) { holdProgress = 1 }
          } else {
            onEarlyRelease()
            withAnimation(.easeOut(duration: 0.15)) { holdProgress = 0 }
          }
        }
      )
      .accessibilityElement()
      .accessibilityLabel(controlling ? "Controlling" : "Control")
      .accessibilityHint(controlBlocker.map { "Control is unavailable: \($0)" }
        ?? "Touch and hold to drive it with your touches.")
      .accessibilityAddTraits(controlling ? .isSelected : [])
      .accessibilityAction(named: "Take over") {
        guard controlEnabled, !controlling else { return }
        onBeginControl()
      }
  }
}

private extension View {
  @ViewBuilder
  func clipped(antialiased: Bool, when condition: Bool) -> some View {
    if condition { clipped(antialiased: antialiased) } else { self }
  }
}

extension DuoWorkMetrics {
  /// Default upright iPhone aspect ratio (402 / 874) used before the first
  /// decoded video frame arrives or while the device is off.
  static let defaultPhoneAspect: CGFloat = 0.46

  /// Chat | live portrait phone split: the phone fills the full window height
  /// and takes its exact aspect width (`round(height * aspect)`), giving the
  /// remainder to chat. Chat never shrinks below `minChatWidth` (340 pt); if
  /// the window is narrower, the phone shrinks cleanly to fit and centers
  /// vertically on black. On a book fold, the fold band remains the divider so
  /// the phone owns the right page.
  static func livePhoneSplit(
    width: CGFloat,
    height: CGFloat,
    fold: DuoFold,
    aspect: CGFloat
  ) -> (chat: CGFloat, fold: CGRect?) {
    if case .sideBySide(let rect) = fold,
       rect.minX >= minChatWidth,
       width - rect.maxX >= minPaneWidth {
      return (rect.minX, rect)
    }
    guard width > 0, height > 0, aspect > 0, aspect <= 1.05 else {
      return (floor(width / 2), nil)
    }
    let seam: CGFloat = 1
    let maxPane = max(0, width - minChatWidth - seam)
    let idealPane = (height * aspect).rounded()
    let pane = min(idealPane, maxPane)
    let chat = max(0, width - pane - seam)
    return (chat, nil)
  }
}

private struct DuoChatInlineHeaderKey: EnvironmentKey {
  static let defaultValue: AnyView? = nil
}

extension EnvironmentValues {
  /// The chat's title capsule, for the split to draw on the chat's own half
  /// while a live stream above it has the bar.
  var duoChatInlineHeader: AnyView? {
    get { self[DuoChatInlineHeaderKey.self] }
    set { self[DuoChatInlineHeaderKey.self] = newValue }
  }
}
