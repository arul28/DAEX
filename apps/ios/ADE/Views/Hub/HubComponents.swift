import PhotosUI
import SwiftUI
import UIKit

// Visual building blocks for the all-projects hub: the toolbar, project cards
// (collapsible) with their lanes (collapsible) and chat rows, and the
// empty/connecting states. The bottom composer lives in HubComposerDrawer.swift.

// MARK: - Toolbar

/// What the Hub's toolbar buttons do and show. One value for every form of
/// the toolbar, so the phone, the outer display and the inner display's edge
/// bar can never disagree about a badge or an action.
struct HubToolbarActions {
  var chatsAvailable = false
  var chatsAttentionCount = 0
  var onAdd: () -> Void = {}
  var onOpenChats: () -> Void = {}
  var onOpenActivity: () -> Void = {}
  var onOpenSettings: () -> Void = {}
}

/// The Hub's header on the Duo's inner display held landscape, where the right
/// page's bar is the edge bar: the same items, glyphs and grouping as
/// `HubHeaderRow` (the header everywhere else), split between the pages.
///
/// - `.rail`: the rail's top belongs to the right page, so Activity and Chats
///   (which open there) head it; nothing sits at its bottom. The Hub is above
///   every project, so it never carries the app tabs.
/// - `.projectsPage`: the projects page's header keeps Settings and Add (the
///   caller adds the title).
struct HubToolbar: ToolbarContent {
  enum Form { case rail, projectsPage }

  let form: Form
  let actions: HubToolbarActions

  var body: some ToolbarContent {
    switch form {
    case .rail:
      ToolbarItemGroup(placement: .topBarTrailing) {
        HubActivityToolbarButton(action: actions.onOpenActivity)
        chatsButton
      }
    case .projectsPage:
      ToolbarItem(placement: .topBarTrailing) { settingsButton }
      ToolbarSpacer(.fixed, placement: .topBarTrailing)
      ToolbarItem(placement: .topBarTrailing) { addButton }
    }
  }

  private var addButton: some View {
    Button(action: actions.onAdd) {
      Label("Add project", systemImage: "plus")
    }
    .tint(ADEColor.textPrimary)
    .accessibilityHint("Adds a project from one of your machines.")
  }

  private var settingsButton: some View {
    Button(action: actions.onOpenSettings) {
      Label("Settings", systemImage: "gearshape")
    }
    .tint(ADEColor.textPrimary)
  }

  // Scouts and the project-less chats live behind a toolbar button rather
  // than a card in the list (M13); the badge counts what needs the person.
  private var chatsButton: some View {
    Button(action: actions.onOpenChats) {
      Label { Text(Brand.botsTabLabel) } icon: { Image(uiImage: BotsIconArt.cluster(size: 16)) }
    }
    .badge(actions.chatsAvailable ? actions.chatsAttentionCount : 0)
    .tint(ADEColor.textPrimary)
    .disabled(!actions.chatsAvailable)
    .accessibilityLabel(actions.chatsAttentionCount > 0
      ? "\(Brand.botsTabLabel), \(actions.chatsAttentionCount) need attention"
      : Brand.botsTabLabel)
    .accessibilityHint("Opens your \(Brand.botsNoun) and the chats that aren't linked to a project.")
  }
}

extension View {
  /// The Hub's single stack keeps its header across the top. The Duo's closed
  /// outer display would otherwise turn the bar into a vertical rail along its
  /// curved edge, which put the header's icons in a column of their own and
  /// cost the grid, the filters and the composer that width. `isOn` is a value,
  /// not a condition around the stack: that would build it again on a fold.
  @ViewBuilder
  func hubHeaderStaysOnTop(_ isOn: Bool = true) -> some View {
    #if compiler(>=6.4) && !ADE_IOS_SDK_27_0
    if #available(iOS 27.1, *) {
      toolbarVerticalBehavior(isOn ? .disabled : .automatic)
    } else {
      self
    }
    #else
    self
    #endif
  }
}

extension View {
  /// For the Hub's column whose last view is the composer: on a display with
  /// a home indicator the composer's box sits as far above the bottom edge as
  /// a bottom bar does (the edge bar's concentric inset) instead of on top of
  /// the whole safe area, and the list above it runs down to meet it. The
  /// keyboard still pushes the column up. `isActive` false changes nothing: the
  /// edge bar has its own (`duoEdgeBarAlignedBottom`), and a turn between the
  /// two must keep the composer.
  func hubComposerAtScreenBottom(isActive: Bool = true) -> some View {
    modifier(HubComposerScreenBottom(isActive: isActive))
  }

  /// Keeps a header row out of the status bar, and off the screen's top edge
  /// where there is no status bar. Some displays (the Duo's) draw the clock
  /// beside the navigation bar's row, inside the top safe area's height; a
  /// row of our own goes under it instead.
  func hubHeaderClearsStatusBar() -> some View {
    modifier(HubStatusBarClearance())
  }
}

private struct HubHeaderInlineKey: EnvironmentKey {
  static let defaultValue = false
}

extension EnvironmentValues {
  /// The Hub's header sits in the status bar's band beside the clock (the
  /// Duo's outer display, upright), so its row draws compact.
  var hubHeaderInline: Bool {
    get { self[HubHeaderInlineKey.self] }
    set { self[HubHeaderInlineKey.self] = newValue }
  }
  /// The header row's tier, for the title it hosts (`HubConnectionMenu`).
  @Entry var hubHeaderTier: HubHeaderTier = .full
}

@MainActor
private func hubKeyWindowScene() -> UIWindowScene? {
  let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
  return scenes.first { $0.activationState == .foregroundActive } ?? scenes.first
}

extension View {
  /// Sets `up` while the software keyboard covers the bottom of the screen:
  /// the view's bottom safe area then runs far past what the window keeps
  /// there (a home indicator, or the outer display's camera held sideways).
  /// A hardware keyboard's short bar does not count. Read from the layout, so
  /// a keyboard that a popover or a pose change hid never leaves it set.
  func hubReadsSoftwareKeyboard(_ up: Binding<Bool>) -> some View {
    onGeometryChange(for: Bool.self) { proxy in
      let windowInset = hubKeyWindowScene()?.windows.first?.safeAreaInsets.bottom ?? 0
      return proxy.safeAreaInsets.bottom > max(100, windowInset + 60)
    } action: { value in
      guard value != up.wrappedValue else { return }
      withAnimation(.easeOut(duration: 0.2)) { up.wrappedValue = value }
    }
  }
}

private struct HubComposerScreenBottom: ViewModifier {
  /// What the display keeps at the bottom: a home indicator (the column runs
  /// past it), and on the Duo's outer display held landscape the camera in
  /// the bottom-trailing corner, which the composer's end keeps clear of.
  private struct Bottom: Equatable {
    var homeIndicator = false
    var cornerCamera = false
  }

  let isActive: Bool
  /// Read before the first layout: the window is up by then.
  @State private var bottom = HubComposerScreenBottom.reading() ?? Bottom()

  func body(content: Content) -> some View {
    let pastIndicator = isActive && bottom.homeIndicator
    content
      .padding(.bottom, pastIndicator ? max(0, DuoEdgeBar.bottomInset - HubInlineComposer.bottomPadding) : 0)
      .environment(\.hubComposerCornerClearance, isActive && bottom.cornerCamera ? HubComposerScreenBottom.cameraClearance : 0)
      .ignoresSafeArea(.container, edges: pastIndicator ? .bottom : [])
      .onGeometryChange(for: CGSize.self) { $0.size } action: { _ in
        if let next = HubComposerScreenBottom.reading(), next != bottom { bottom = next }
      }
  }

  @MainActor
  private static func reading() -> Bottom? {
    guard let window = hubKeyWindowScene()?.windows.first else { return nil }
    let inset = window.safeAreaInsets.bottom
    let landscape = window.bounds.width > window.bounds.height
    // Held landscape an iPhone's home indicator takes ~21pt; a far deeper
    // bottom inset is the outer display's camera, in its corner.
    return Bottom(
      homeIndicator: inset > DuoEdgeBar.bottomInset,
      cornerCamera: landscape && inset > 60
    )
  }

  /// From the screen's trailing edge to clear of the outer display's camera,
  /// held landscape (measured: the camera spans ~32–68pt in from the edge).
  static let cameraClearance: CGFloat = 64
}

private struct HubComposerCornerClearanceKey: EnvironmentKey {
  static let defaultValue: CGFloat = 0
}

extension EnvironmentValues {
  /// How far the composer's trailing end stays in from its column's edge,
  /// clear of a camera in the screen's bottom corner (`hubComposerAtScreenBottom`).
  var hubComposerCornerClearance: CGFloat {
    get { self[HubComposerCornerClearanceKey.self] }
    set { self[HubComposerCornerClearanceKey.self] = newValue }
  }
}

/// The composer, its trailing end kept clear of a camera in the screen's
/// bottom corner.
struct HubComposerClearsCorner<Content: View>: View {
  @ViewBuilder var content: () -> Content
  @Environment(\.hubComposerCornerClearance) private var clearance

  var body: some View {
    content().padding(.trailing, clearance)
  }
}

/// What the Hub's header measured on each display, so the Hub built again (a
/// fold, a project closed) has its header in place on its first frame. The
/// live reading still corrects it.
@MainActor
final class HubHeaderPlace {
  static let shared = HubHeaderPlace()

  struct Reading {
    /// The band beside the clock (`hubStatusBandReading`), nil for a row of its own.
    var band: CGSize?
    var clearance: CGFloat = 0
  }

  /// By the window's size: a display, and how it is held.
  private var readings: [String: Reading] = [:]

  private var key: String? {
    guard let size = hubKeyWindowScene()?.windows.first?.bounds.size else { return nil }
    return "\(Int(size.width))x\(Int(size.height))"
  }

  var reading: Reading { key.flatMap { readings[$0] } ?? Reading() }

  func note(_ change: (inout Reading) -> Void) {
    guard let key else { return }
    change(&readings[key, default: Reading()])
  }
}

private struct HubStatusBarClearance: ViewModifier {
  @State private var clearance = HubHeaderPlace.shared.reading.clearance

  func body(content: Content) -> some View {
    content
      .padding(.top, clearance)
      .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { frame in
        let status = hubKeyWindowScene()?.statusBarManager?.statusBarFrame ?? .zero
        let underStatus = status.isEmpty ? 0 : status.maxY - frame.minY
        let offEdge = 8 - frame.minY
        let next = max(0, underStatus, offEdge)
        guard abs(next - clearance) > 0.5 else { return }
        clearance = next
        HubHeaderPlace.shared.note { $0.clearance = next }
      }
  }
}

/// Activity, badged with what needs the user. Its own view so the badge
/// follows the drawer without redrawing the screen that hosts it.
struct HubActivityToolbarButton: View {
  @EnvironmentObject private var drawer: ActivityDrawerModel
  let action: () -> Void

  var body: some View {
    Button(action: action) {
      Label("Activity", systemImage: "bell")
    }
    // Monochrome, like the rest of the bar; colour is for the badge.
    .tint(ADEColor.textPrimary)
    .badge(drawer.unreadCount)
    .accessibilityLabel(
      drawer.unreadCount > 0
        ? "Activity, \(drawer.unreadCount) \(drawer.unreadCount == 1 ? "item needs" : "items need") you"
        : "Activity"
    )
    .accessibilityHint("Opens the Activity drawer.")
  }
}

/// The signed-in account's picture. Opens Settings, where the account lives.
struct HubAccountButton: View {
  @SavedSetting(StreamerMode.key) private var streamerMode = false
  let identity: AccountIdentity
  let action: () -> Void

  var body: some View {
    Button(action: action) {
      AccountAvatar(identity: identity)
        .scaleEffect(34.0 / 44.0)
        .frame(width: 34, height: 34)
    }
    .buttonStyle(.plain)
    .accessibilityLabel(streamerMode ? "Account" : "Account: \(identity.displayName)")
    .accessibilityHint("Opens Settings.")
  }
}

// MARK: - Connection

/// What the Hub's title says about the connection: the machine (or how many),
/// its state, and a project switching in.
struct HubConnectionStatus: Equatable {
  var tone: ADEKitTone
  var label: String
  var spokenState: String
  /// A project switching in replaces the label with progress.
  var switchingProjectName: String?
  /// Live machines, for the compact title's count (`HubHeaderRow` beside the
  /// clock), which shows a machine glyph instead of the label.
  var machineCount = 1

  var accessibilityLabel: String {
    if let switchingProjectName { return "Opening \(switchingProjectName)" }
    return "Machine connection: \(label), \(spokenState)"
  }
}

@MainActor
func hubConnectionStatus(
  syncService: SyncService,
  machineFleet: MachineFleet,
  account: AccountService
) -> HubConnectionStatus {
  let health = syncService.connectionHealth
  let tone: ADEKitTone = switch health.transport {
  case .connected: health.load == .strained ? .warn : .ok
  case .connecting: .warn
  case .unreachable: .crit
  case .disconnected: .neutral
  }
  let transportWord = switch health.transport {
  case .connected: "Connected"
  case .connecting: "Connecting…"
  case .unreachable: "Unreachable"
  case .disconnected: "Offline"
  }
  let spokenState = switch health.transport {
  case .connected: "connected"
  case .connecting: "connecting"
  case .unreachable: "unreachable"
  case .disconnected: "offline"
  }
  // The machine we're attached to, or — while an attempt is in flight or has
  // just failed — the one that attempt targeted.
  let machineName = syncConnectionSubjectMachineName(
    transport: health.transport,
    attemptMachineName: syncService.connectAttemptTarget.flatMap {
      accountMachinePresentationName(
        hostIdentity: $0.machineIdentity,
        fallback: $0.machineName,
        machines: account.machines
      )
    },
    hostDisplayName: syncService.workspaceMachineAccountName
  )
  // The Hub reflects all live links, even with the current checkout offline.
  let peers = machineFleet.machines.filter { $0.state == .live }
  let liveCount = (health.transport == .connected ? 1 : 0) + peers.count
  let onlyPeersLive = !peers.isEmpty && health.transport != .connected
  // Signed in with no computer of the person's own (the account's list is
  // loaded): chats run on ADE Cloud, so there is nothing to be offline.
  let cloudOnly = liveCount == 0 && health.transport == .disconnected
    && account.identity != nil
    && account.machinesState == .loaded
    && !syncService.accountHasOwnComputer(account.machines)
  let label = liveCount > 1
    ? "\(liveCount) computers"
    : onlyPeersLive ? peers.first?.name ?? "Connected"
    : cloudOnly ? "\(Brand.cloudName)" : machineName ?? transportWord
  let switching = syncService.isProjectSwitching
    ? syncService.projects.first(where: { syncService.isSwitchingProject($0) })?.displayName
    : nil
  return HubConnectionStatus(
    tone: onlyPeersLive ? .ok : tone,
    label: label,
    spokenState: onlyPeersLive ? "connected" : cloudOnly ? "no computer of your own" : spokenState,
    switchingProjectName: switching,
    machineCount: liveCount
  )
}

/// The Hub's title: the brand, then the connection, as one button that opens
/// the Hub's machines (`HubMachinesSheet`).
struct HubConnectionMenu: View {
  let status: HubConnectionStatus
  /// Every machine with its state, which VoiceOver reads as the button's value.
  let machines: [DuoHomeMachine]
  let onOpenSettings: () -> Void
  @Environment(\.hubHeaderInline) private var inline
  @Environment(\.hubHeaderTier) private var tier

  var body: some View {
    Button(action: onOpenSettings) {
      if inline {
        // Beside the clock there is room for the machine's glyph, not its
        // name. The header row's tier says what else fits (the wordmark, the
        // count); it picks the tier, so the label does not measure itself.
        compactLabel(showsBrand: tier.showsBrand, showsCount: tier.showsMachineCount)
      } else {
        // Drop the brand first, then switch to the glyph and count before
        // a machine name or the word "computers" would be truncated.
        ViewThatFits(in: .horizontal) {
          labelRow(showsBrand: true)
          labelRow(showsBrand: false)
          compactLabel(showsBrand: false, showsCount: true)
          compactLabel(showsBrand: false, showsCount: false)
        }
      }
    }
    .buttonStyle(.plain)
    .accessibilityLabel(status.accessibilityLabel)
    .accessibilityValue(machines.map { "\($0.name), \($0.statusWord)" }.joined(separator: ". "))
    .accessibilityHint("Opens your machines.")
  }

  private var brandMark: some View {
    Image("BrandMark")
      .resizable()
      .renderingMode(.original)
      .interpolation(.high)
      .aspectRatio(contentMode: .fit)
      .frame(width: 22, height: 22)
      .accessibilityHidden(true)
  }

  /// The machines as the glyph the lane and Work chips use: the status dot,
  /// a computer, and how many when there is more than one.
  private func compactLabel(showsBrand: Bool, showsCount: Bool) -> some View {
    HStack(spacing: showsCount ? 6 : 4) {
      if showsBrand { brandMark }
      if status.switchingProjectName != nil {
        ProgressView().controlSize(.mini)
      } else {
        ADEKitDot(tone: status.tone, size: 7)
      }
      Image(systemName: "desktopcomputer")
        .font(.system(size: 16, weight: .medium))
      if showsCount, status.machineCount > 1 {
        Text("\(status.machineCount)")
          .font(.subheadline.weight(.semibold).monospacedDigit())
      }
    }
    .foregroundStyle(ADEColor.textPrimary)
    .lineLimit(1)
    .fixedSize()
    .padding(.horizontal, showsCount ? 4 : 2)
    .frame(minWidth: 40, minHeight: 40)
    .contentShape(Rectangle())
  }

  private func labelRow(showsBrand: Bool) -> some View {
      HStack(spacing: 8) {
        if showsBrand { brandMark }
        Group {
          if let switching = status.switchingProjectName {
            HStack(spacing: 6) {
              ProgressView().controlSize(.mini)
              Text("Opening \(switching)…")
            }
            .id("switching")
          } else {
            HStack(spacing: 6) {
              ADEKitDot(tone: status.tone, size: 7)
              Text(status.label)
            }
            .id("machine")
          }
        }
        .font(.subheadline.weight(.semibold))
        .foregroundStyle(ADEColor.textPrimary)
        .lineLimit(1)
        .transition(.opacity)
      }
      .fixedSize(horizontal: true, vertical: false)
      .padding(.horizontal, 4)
      .animation(.easeInOut(duration: 0.25), value: status.switchingProjectName)
  }
}

/// `HubConnectionMenu` over the live connection and fleet.
struct HubLiveConnectionMenu: View {
  let onOpenMachines: () -> Void
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }
  @EnvironmentObject private var machineFleet: MachineFleet
  @ObservedObject private var account = AccountService.shared

  var body: some View {
    HubConnectionMenu(
      status: hubConnectionStatus(syncService: syncService, machineFleet: machineFleet, account: account),
      machines: duoHomeMachines(syncService: syncService, fleet: machineFleet),
      onOpenSettings: onOpenMachines
    )
  }
}

// MARK: - Project card

struct HubProjectPresentation: Equatable, Identifiable {
  let project: MobileProjectSummary
  let isActive: Bool
  let isSwitching: Bool
  let isLoading: Bool
  let laneCount: Int
  let chatCount: Int
  let lanes: [HubLanePresentation]
  /// Chats on this project awaiting input, and chats currently producing. Both
  /// were computed by the roster and used only as a sort tiebreak until now.
  let attentionCount: Int
  let runningCount: Int
  /// "6 lanes", and nothing else. The chat clause that used to follow it said
  /// the same thing twice: the header already draws a glyph-and-count per state,
  /// and those sum to the chat count, so "6 lanes · 7 chats" printed a total
  /// beside its own breakdown.
  let metaLine: String
  /// The meta line is a note ("No agents"), so the card
  /// has no agents to count and says nothing about them.
  let metaLineIsNote: Bool
  /// "2 need you · 3 working", or nil when the project is quiet — the same
  /// tally the card header renders, written out.
  ///
  /// No longer what the header draws: it shows `HubStateSummary` (glyph +
  /// count), whose VoiceOver line is composed from the canonical state labels so
  /// the project card and the lane header below it speak identically. This stays
  /// as the sentence form for a caller that wants words, and because the counts
  /// reaching the card at all is a locked contract.
  let statusLine: String?
  /// Chats of this project a paged roster has not loaded (`rosterChatPagesV1`).
  /// They are all Done chats: the host keeps every other chat in the roster.
  let olderChatCount: Int
  fileprivate let renderSignature: Int
  fileprivate let tileSignature: Int

  var id: String { project.id }

  /// The card header's glyph-and-count summary: the whole project's chats,
  /// broken down by state.
  ///
  /// Tallied from the lane tree rather than from `attentionCount` /
  /// `runningCount`, which are the only two totals the roster projects — those
  /// two can say how many are waiting or running but never that the rest are
  /// idle, so a project with nothing live rendered no summary and, once the chat
  /// clause left `metaLine`, nothing at all.
  ///
  /// Collapse-safe by construction: the tree is built from the roster in
  /// `buildHubProjectPresentation`, so folding the card away changes what is
  /// drawn and never what is counted. Child rows are counted too — see
  /// `HubChatRowPresentation.accumulateStateTally`.
  let stateCounts: [HubStateCount]

  init(
    project: MobileProjectSummary,
    isActive: Bool,
    isSwitching: Bool,
    isLoading: Bool,
    laneCount: Int,
    chatCount: Int,
    lanes: [HubLanePresentation],
    attentionCount: Int = 0,
    runningCount: Int = 0,
    olderChatCount: Int = 0,
    note: String? = nil,
    /// A saved card keeps only its newest rows, so it brings its counts.
    stateCounts: [HubStateCount]? = nil
  ) {
    self.project = project
    self.olderChatCount = olderChatCount
    self.isActive = isActive
    self.isSwitching = isSwitching
    self.isLoading = isLoading
    self.laneCount = laneCount
    self.chatCount = chatCount
    self.lanes = lanes
    self.attentionCount = attentionCount
    self.runningCount = runningCount
    // An account project no reachable machine shows says where it is
    // instead of a lane count it cannot know.
    let metaLine = note ?? "\(laneCount) lane\(laneCount == 1 ? "" : "s")"
    self.metaLine = metaLine
    self.metaLineIsNote = note != nil
    let counts = stateCounts ?? {
      var tally: [ActivityBoardColumn: Int] = [:]
      for lane in lanes { lane.accumulateStateTally(into: &tally) }
      if olderChatCount > 0 { tally[.done, default: 0] += olderChatCount }
      return hubTreeStateCounts(tally)
    }()
    self.stateCounts = counts
    var tile = Hasher()
    tile.combine(project.id)
    tile.combine(project.displayName)
    tile.combine(project.rootPath)
    combineHubProjectIconSignature(project.iconDataUrl, into: &tile)
    tile.combine(isActive)
    tile.combine(isSwitching)
    tile.combine(metaLine)
    tile.combine(note != nil)
    tile.combine(counts)
    self.tileSignature = tile.finalize()
    self.statusLine = hubProjectStatusLine(
      attentionCount: attentionCount,
      runningCount: runningCount
    )
    self.renderSignature = hubProjectRenderSignature(
      project: project,
      isActive: isActive,
      isSwitching: isSwitching,
      isLoading: isLoading,
      laneCount: laneCount,
      chatCount: chatCount,
      lanes: lanes,
      attentionCount: attentionCount,
      runningCount: runningCount
    ) &* 31 &+ olderChatCount &+ (note?.hashValue ?? 0)
  }

  static func == (lhs: HubProjectPresentation, rhs: HubProjectPresentation) -> Bool {
    lhs.renderSignature == rhs.renderSignature
  }

  /// A tile shows counts, not chats: a chat's new time, title or preview
  /// changes the card and leaves its tile as it is.
  func drawsSameTile(as other: HubProjectPresentation) -> Bool {
    tileSignature == other.tileSignature
  }

  /// The same card under another name and icon: an account project's card
  /// shows the account's name, not the folder name of the machine that
  /// happened to come first.
  func showing(name: String, iconDataUrl: String?) -> HubProjectPresentation {
    guard name != project.displayName || iconDataUrl != project.iconDataUrl else { return self }
    var renamed = project
    renamed.displayName = name
    renamed.iconDataUrl = iconDataUrl
    return HubProjectPresentation(
      project: renamed,
      isActive: isActive,
      isSwitching: isSwitching,
      isLoading: isLoading,
      laneCount: laneCount,
      chatCount: chatCount,
      lanes: lanes,
      attentionCount: attentionCount,
      runningCount: runningCount,
      olderChatCount: olderChatCount,
      note: metaLineIsNote ? metaLine : nil,
      stateCounts: stateCounts
    )
  }
}

struct HubLanePresentation: Equatable, Identifiable {
  let lane: RemoteRosterLane
  let rows: [HubChatRowPresentation]
  let totalCount: Int
  fileprivate let renderSignature: Int

  var id: String { lane.id }

  /// The lane header's glyph-and-count summary: one clause per state present,
  /// resting bands included.
  ///
  /// Every state, not just the live ones, because this summary is now the only
  /// thing the divider says about its rows — the total that used to sit beside
  /// it is gone. Dropping `done` here would leave a lane of quiet
  /// chats with a blank header instead of the count it used to carry.
  ///
  /// Computed rather than stored, and deliberately outside `renderSignature`:
  /// every input is a row `boardState`, which each row's own signature already
  /// covers, so a stored copy could only ever be a second thing to keep in sync.
  var stateCounts: [HubStateCount] {
    var tally: [ActivityBoardColumn: Int] = [:]
    accumulateStateTally(into: &tally)
    return hubTreeStateCounts(tally)
  }

  /// Adds this lane's whole subtree to a running tally, so the project card can
  /// sum its lanes instead of re-walking the tree with its own rules and
  /// arriving at a number the divider below it contradicts.
  func accumulateStateTally(into tally: inout [ActivityBoardColumn: Int]) {
    for row in rows { row.accumulateStateTally(into: &tally) }
  }

  init(
    lane: RemoteRosterLane,
    rows: [HubChatRowPresentation],
    totalCount: Int
  ) {
    self.lane = lane
    self.rows = rows
    self.totalCount = totalCount
    self.renderSignature = hubLaneRenderSignature(
      lane: lane,
      rows: rows,
      totalCount: totalCount
    )
  }

  static func == (lhs: HubLanePresentation, rhs: HubLanePresentation) -> Bool {
    lhs.renderSignature == rhs.renderSignature
  }
}

struct HubChatRowPresentation: Equatable, Identifiable {
  let chat: RemoteRosterChat
  let title: String
  let preview: String?
  let providerKey: String?
  let activityLabel: String?
  let statusString: String
  /// Which board column this row is in — the four states the Activity drawer,
  /// the widgets and the Live Activity all count by.
  ///
  /// Derived from the chat and its lane, not from `statusString`: that string
  /// files a failed session under the same "ended" bucket as a clean one, and
  /// cannot see the lane's pull request.
  let boardState: HubChatBoardState
  let childRows: [HubChatRowPresentation]
  fileprivate let renderSignature: Int

  var id: String { chat.id }
  var childCount: Int { childRows.count }

  /// Adds this row and everything nested under it to a header's tally.
  ///
  /// Children are counted even though the tree does not draw them: a CLI session
  /// spawned from a chat is folded into its parent row, so counting only the
  /// top level is how a run that needs you goes unreported on both the lane
  /// divider and the project card.
  func accumulateStateTally(into tally: inout [ActivityBoardColumn: Int]) {
    tally[boardState.column, default: 0] += 1
    for child in childRows { child.accumulateStateTally(into: &tally) }
  }

  init(
    chat: RemoteRosterChat,
    lane: RemoteRosterLane?,
    title: String,
    preview: String?,
    providerKey: String?,
    activityLabel: String?,
    statusString: String,
    childRows: [HubChatRowPresentation],
    now: Date = Date()
  ) {
    self.chat = chat
    self.title = title
    self.preview = preview
    self.providerKey = providerKey
    self.activityLabel = activityLabel
    self.statusString = statusString
    // Not an init parameter: it is a pure function of the chat and its lane,
    // and a caller that could pass a different one is a caller that could make
    // the mark disagree with the row it sits on.
    let boardState = hubChatBoardState(chat, lane: lane, now: now)
    self.boardState = boardState
    self.childRows = childRows
    self.renderSignature = hubChatRowRenderSignature(
      chat: chat,
      title: title,
      preview: preview,
      providerKey: providerKey,
      activityLabel: activityLabel,
      statusString: statusString,
      boardState: boardState,
      childRows: childRows
    )
  }

  static func make(
    chat: RemoteRosterChat,
    lane: RemoteRosterLane? = nil,
    childRows: [HubChatRowPresentation] = [],
    now: Date? = nil,
    minuteBucket: Int? = nil
  ) -> HubChatRowPresentation {
    let resolvedNow = now ?? Date()
    let resolvedBucket = minuteBucket ?? hubMinuteBucket(resolvedNow)
    let trimmedTitle = hubTrimmedNonEmpty(chat.title)
    let trimmedPreview = hubTrimmedNonEmpty(chat.preview)
    return HubChatRowPresentation(
      chat: chat,
      lane: lane,
      title: trimmedTitle ?? "Untitled chat",
      preview: trimmedPreview,
      providerKey: chat.providerKey,
      activityLabel: hubRelativeTimestamp(chat.lastActivityAt, now: resolvedNow, minuteBucket: resolvedBucket),
      statusString: chat.normalizedStatusString,
      childRows: childRows,
      now: resolvedNow
    )
  }

  static func == (lhs: HubChatRowPresentation, rhs: HubChatRowPresentation) -> Bool {
    lhs.renderSignature == rhs.renderSignature
  }
}

private func hubTrimmedNonEmpty(_ raw: String?) -> String? {
  guard let raw, !raw.isEmpty else { return nil }
  let trimmed = (raw.first?.isWhitespace == true || raw.last?.isWhitespace == true)
    ? raw.trimmingCharacters(in: .whitespacesAndNewlines)
    : raw
  return trimmed.isEmpty ? nil : trimmed
}

private func hubProjectRenderSignature(
  project: MobileProjectSummary,
  isActive: Bool,
  isSwitching: Bool,
  isLoading: Bool,
  laneCount: Int,
  chatCount: Int,
  lanes: [HubLanePresentation],
  attentionCount: Int,
  runningCount: Int
) -> Int {
  var hasher = Hasher()
  hasher.combine(attentionCount)
  hasher.combine(runningCount)
  hasher.combine(project.id)
  hasher.combine(project.displayName)
  combineHubProjectIconSignature(project.iconDataUrl, into: &hasher)
  hasher.combine(project.laneCount)
  hasher.combine(project.isOpen)
  hasher.combine(isActive)
  hasher.combine(isSwitching)
  hasher.combine(isLoading)
  hasher.combine(laneCount)
  hasher.combine(chatCount)
  hasher.combine(lanes.count)
  for lane in lanes { hasher.combine(lane.renderSignature) }
  return hasher.finalize()
}

/// Sentence-case, count-first, and silent when there is nothing to report —
/// "0 need you" is filler that trains people to stop reading the line.
func hubProjectStatusLine(attentionCount: Int, runningCount: Int) -> String? {
  var clauses: [String] = []
  if attentionCount > 0 { clauses.append("\(attentionCount) need you") }
  if runningCount > 0 { clauses.append("\(runningCount) working") }
  return clauses.isEmpty ? nil : clauses.joined(separator: " · ")
}

private func combineHubProjectIconSignature(_ dataUrl: String?, into hasher: inout Hasher) {
  guard let dataUrl, !dataUrl.isEmpty else {
    hasher.combine(0)
    return
  }
  let byteCount = dataUrl.utf8.count
  hasher.combine(byteCount)
  hasher.combine(dataUrl.prefix(32))
  if byteCount > 32 {
    hasher.combine(dataUrl.suffix(32))
  }
}

private func hubLaneRenderSignature(
  lane: RemoteRosterLane,
  rows: [HubChatRowPresentation],
  totalCount: Int
) -> Int {
  var hasher = Hasher()
  hasher.combine(lane.id)
  hasher.combine(lane.name)
  hasher.combine(lane.color)
  hasher.combine(lane.icon)
  hasher.combine(lane.emoji)
  hasher.combine(totalCount)
  hasher.combine(rows.count)
  for row in rows { hasher.combine(row.renderSignature) }
  return hasher.finalize()
}

private func hubChatRowRenderSignature(
  chat: RemoteRosterChat,
  title: String,
  preview: String?,
  providerKey: String?,
  activityLabel: String?,
  statusString: String,
  boardState: HubChatBoardState,
  childRows: [HubChatRowPresentation]
) -> Int {
  var hasher = Hasher()
  hasher.combine(chat.id)
  hasher.combine(chat.laneId)
  hasher.combine(chat.chatSessionId)
  hasher.combine(title)
  hasher.combine(preview)
  hasher.combine(providerKey)
  hasher.combine(activityLabel)
  hasher.combine(statusString)
  // Hashed on its own even though `statusString` is here: the two states that
  // string cannot tell apart — a clean end and a failed one — are the two whose
  // marks differ most, so a run that crashed under a row that had ended would
  // keep the wrong glyph until some unrelated field moved.
  hasher.combine(boardState)
  hasher.combine(chat.pinned)
  hasher.combine(chat.archived)
  hasher.combine(chat.lastActivityAt)
  hasher.combine(chat.snoozedUntil)
  hasher.combine(chat.snoozedAt)
  hasher.combine(chat.launchRail)
  hasher.combine(childRows.count)
  for child in childRows { hasher.combine(child.renderSignature) }
  return hasher.finalize()
}

func buildHubProjectPresentation(
  project: MobileProjectSummary,
  roster: RemoteRosterProject?,
  isActive: Bool,
  isSwitching: Bool
) -> HubProjectPresentation {
  guard let roster else {
    return makeHubProjectPresentation(project: project, roster: nil, isActive: isActive, isSwitching: isSwitching)
  }
  let now = Date()
  let minuteBucket = hubMinuteBucket(now)
  // Rows' "2m ago" labels are minute-bucketed (`hubRelativeTimestamp`), so a
  // card built from the same inputs in the same minute is the same card.
  let key = HubProjectPresentationMemoKey(
    project: project,
    roster: roster,
    isActive: isActive,
    isSwitching: isSwitching,
    minuteBucket: minuteBucket
  )
  return hubProjectPresentationMemo.value(id: project.id, key: key, isFresh: { $0.isFresh(at: now) }) {
    HubClockBoundValue(
      value: makeHubProjectPresentation(
        project: project,
        roster: roster,
        isActive: isActive,
        isSwitching: isSwitching,
        now: now,
        minuteBucket: minuteBucket
      ),
      chats: roster.chats,
      now: now
    )
  }.value
}

func hubResetPresentationMemoCache() {
  hubProjectPresentationMemo.removeAll()
}

/// The last card per project id: a Hub rebuild asks for every card, and a
/// roster delta changes one.
private let hubProjectPresentationMemo = WorkKeyedLastValueMemo<
  HubProjectPresentationMemoKey,
  HubClockBoundValue<HubProjectPresentation>
>(capacity: 256)

/// A value derived from chats whose board state also reads the clock: a
/// snooze ends or a scheduled wake passes (`hubChatBoardState`). It is
/// fresh from when it was made until the earliest such moment still ahead
/// then; a clock set back before it was made also makes it stale.
struct HubClockBoundValue<Value> {
  let value: Value
  let madeAt: Date
  let validUntil: Date?

  init(value: Value, chats: [RemoteRosterChat], now: Date) {
    self.value = value
    madeAt = now
    var earliest: Date?
    for index in chats.indices {
      // Matching `isSessionSnoozed` and `workScheduledWakeIsPending`.
      if chats[index].lead == nil,
         let rawSnooze = chats[index].snoozedUntil,
         let snoozeEnds = workParsedDate(rawSnooze),
         snoozeEnds > now {
        if let current = earliest {
          if snoozeEnds < current { earliest = snoozeEnds }
        } else {
          earliest = snoozeEnds
        }
      }
      if let rawWake = chats[index].nextWakeAt,
         let wakeAt = workParsedDate(rawWake) {
        let wakeLapses = wakeAt.addingTimeInterval(120)
        if wakeLapses > now {
          if let current = earliest {
            if wakeLapses < current { earliest = wakeLapses }
          } else {
            earliest = wakeLapses
          }
        }
      }
    }
    validUntil = earliest
  }

  func isFresh(at now: Date) -> Bool {
    now >= madeAt && validUntil.map { now < $0 } ?? true
  }
}

private struct HubProjectPresentationMemoKey: Equatable {
  let project: MobileProjectSummary
  let roster: RemoteRosterProject
  let isActive: Bool
  let isSwitching: Bool
  let minuteBucket: Int
}

/// The minute `hubRelativeTimestamp` labels are computed for.
func hubMinuteBucket(_ now: Date = Date()) -> Int {
  Int(now.timeIntervalSince1970 / 60)
}

private func makeHubProjectPresentation(
  project: MobileProjectSummary,
  roster: RemoteRosterProject?,
  isActive: Bool,
  isSwitching: Bool,
  now: Date = Date(),
  minuteBucket: Int? = nil
) -> HubProjectPresentation {
  guard let roster else {
    return HubProjectPresentation(
      project: project,
      isActive: isActive,
      isSwitching: isSwitching,
      isLoading: isActive,
      laneCount: project.laneCount,
      chatCount: 0,
      lanes: []
    )
  }

  let bucket = minuteBucket ?? hubMinuteBucket(now)
  let safeRoster = roster.excludingIdentityChats()
  var laneById: [String: RemoteRosterLane] = [:]
  laneById.reserveCapacity(safeRoster.lanes.count)
  for lane in safeRoster.lanes {
    laneById[lane.id] = lane
  }

  // Single pass to gather visible chat indices and classify chat-tool rows
  // once (avoiding repeated `isChatTool` calls and intermediate arrays).
  let allChats = safeRoster.chats
  var visibleIndices: [Int] = []
  visibleIndices.reserveCapacity(allChats.count)
  var visibleIsChatTool: [Bool] = []
  visibleIsChatTool.reserveCapacity(allChats.count)
  var chatToolIds = Set<String>()
  chatToolIds.reserveCapacity(allChats.count)
  for index in allChats.indices {
    if allChats[index].archived != true, laneById[allChats[index].laneId] != nil {
      let isChat = allChats[index].isChatTool
      visibleIndices.append(index)
      visibleIsChatTool.append(isChat)
      if isChat { chatToolIds.insert(allChats[index].id) }
    }
  }

  // A row is a child only when it is a non-chat-tool row whose parent is a
  // visible chat-tool row. Everything else (including standalone CLI rows that
  // have no valid chat parent) must remain a top-level entry so it stays visible.
  var childIndicesByParentId: [String: [Int]] = [:]
  var topLevelIndicesByLane: [String: [Int]] = [:]
  topLevelIndicesByLane.reserveCapacity(safeRoster.lanes.count)
  for offset in visibleIndices.indices {
    let chatIndex = visibleIndices[offset]
    let isChat = visibleIsChatTool[offset]
    if !isChat,
       let rawParent = allChats[chatIndex].chatSessionId,
       let parentId = hubTrimmedNonEmpty(rawParent),
       parentId != allChats[chatIndex].id,
       chatToolIds.contains(parentId) {
      // Key matches `visibleChats.filter(isChildRow)` grouped by `chatSessionId ?? ""`,
      // and `chatToolIds.contains(parentId)` only matches trimmed ids equal to `chat.id`.
      childIndicesByParentId[rawParent, default: []].append(chatIndex)
    } else {
      topLevelIndicesByLane[allChats[chatIndex].laneId, default: []].append(chatIndex)
    }
  }

  func sortChatIndicesDescendingIfNeeded(_ indices: inout [Int]) {
    guard indices.count > 1 else { return }
    var alreadySorted = true
    var prev = allChats[indices[0]].lastActivityAt ?? ""
    for pos in 1..<indices.count {
      let current = allChats[indices[pos]].lastActivityAt ?? ""
      if current > prev {
        alreadySorted = false
        break
      }
      prev = current
    }
    if !alreadySorted {
      indices.sort { (allChats[$0].lastActivityAt ?? "") > (allChats[$1].lastActivityAt ?? "") }
    }
  }

  var childRowsByParentId: [String: [HubChatRowPresentation]] = [:]
  if !childIndicesByParentId.isEmpty {
    childRowsByParentId.reserveCapacity(childIndicesByParentId.count)
    for (parentId, indices) in childIndicesByParentId {
      var childIndices = indices
      sortChatIndicesDescendingIfNeeded(&childIndices)
      var rows: [HubChatRowPresentation] = []
      rows.reserveCapacity(childIndices.count)
      for chatIndex in childIndices {
        let chat = allChats[chatIndex]
        rows.append(HubChatRowPresentation.make(
          chat: chat,
          lane: laneById[chat.laneId],
          now: now,
          minuteBucket: bucket
        ))
      }
      childRowsByParentId[parentId] = rows
    }
  }

  var lanes: [HubLanePresentation] = []
  lanes.reserveCapacity(safeRoster.lanes.count)
  var chatCount = 0
  var attentionCount = 0
  var runningCount = 0
  for lane in safeRoster.lanes {
    guard var laneChatIndices = topLevelIndicesByLane[lane.id], !laneChatIndices.isEmpty else { continue }
    sortChatIndicesDescendingIfNeeded(&laneChatIndices)
    var rows: [HubChatRowPresentation] = []
    rows.reserveCapacity(laneChatIndices.count)
    for chatIndex in laneChatIndices {
      let chat = allChats[chatIndex]
      let row = HubChatRowPresentation.make(
        chat: chat,
        lane: lane,
        childRows: childRowsByParentId[chat.id] ?? [],
        now: now,
        minuteBucket: bucket
      )
      switch row.boardState.column {
      case .needsYou: attentionCount += 1
      case .working: runningCount += 1
      case .waiting, .done: break
      }
      rows.append(row)
    }
    chatCount += rows.count
    lanes.append(HubLanePresentation(
      lane: lane,
      rows: rows,
      totalCount: rows.count
    ))
  }

  return HubProjectPresentation(
    project: project,
    isActive: isActive,
    isSwitching: isSwitching,
    isLoading: false,
    laneCount: safeRoster.lanes.count,
    chatCount: chatCount,
    lanes: lanes,
    attentionCount: attentionCount,
    runningCount: runningCount,
    olderChatCount: roster.unloadedChatCount
  )
}

struct HubProjectCard: View, Equatable {
  let presentation: HubProjectPresentation
  let isCollapsed: Bool
  let collapsedLaneKeysSnapshot: Set<String>
  @Binding var collapsedLaneKeys: Set<String>
  var allowsCollapse: Bool = true
  let onToggleCollapse: () -> Void
  let onOpenProject: () -> Void
  let onOpenChat: (RemoteRosterChat, RemoteRosterLane?) -> Void
  let onViewLaneInWork: (RemoteRosterLane) -> Void
  let onViewLaneInLanes: (RemoteRosterLane) -> Void
  let onArchiveChat: (RemoteRosterChat) -> Void
  let onDeleteChat: (RemoteRosterChat) -> Void
  let onForget: () -> Void
  /// Loads the next page of older chats (`rosterChatPagesV1`); the footer row
  /// shows only when this is set and chats are left to load.
  var onLoadOlderChats: (() -> Void)? = nil

  private var project: MobileProjectSummary { presentation.project }
  private var hasExpandableContent: Bool { !presentation.lanes.isEmpty }

  var body: some View {
    // One quiet kit card per project: the project row on top, its lanes and
    // chats indented beneath a hairline when expanded.
    VStack(alignment: .leading, spacing: 0) {
      header

      if hasExpandableContent && !isCollapsed {
        Rectangle()
          .fill(ADEKit.rule)
          .frame(height: 0.75)
          .padding(.horizontal, 12)
        VStack(alignment: .leading, spacing: 6) {
          ForEach(presentation.lanes) { lanePresentation in
            HubLaneSection(
              project: project,
              presentation: lanePresentation,
              isCollapsed: collapsedLaneKeysSnapshot.contains(laneKey(lanePresentation.lane)),
              allowsCollapse: allowsCollapse,
              onToggle: { toggleLane(lanePresentation.lane) },
              onOpenChat: { chat in onOpenChat(chat, lanePresentation.lane) },
              onViewInWork: { onViewLaneInWork(lanePresentation.lane) },
              onViewInLanes: { onViewLaneInLanes(lanePresentation.lane) },
              onArchiveChat: onArchiveChat,
              onDeleteChat: onDeleteChat
            )
            .equatable()
          }
          if let onLoadOlderChats, presentation.olderChatCount > 0 {
            Button(action: onLoadOlderChats) {
              Text("Show older chats (\(presentation.olderChatCount))")
                .font(.system(size: 13, weight: .medium))
                .foregroundStyle(ADEColor.accent)
                .frame(maxWidth: .infinity, minHeight: 32, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityHint("Loads more of this project's finished chats.")
          }
        }
        .padding(.leading, 18)
        .padding(.trailing, 8)
        .padding(.vertical, 8)
      }
    }
    .adeKitCard(padding: nil)
    .overlay {
      // The accent marks the one selected thing: the project open on the phone.
      if presentation.isActive {
        RoundedRectangle(cornerRadius: ADEKit.radius, style: .continuous)
          .strokeBorder(ADEColor.accent.opacity(0.45), lineWidth: 1)
      }
    }
  }

  private var header: some View {
    HStack(spacing: 10) {
      if hasExpandableContent {
        Button(action: onToggleCollapse) {
          Image(systemName: isCollapsed ? "chevron.right" : "chevron.down")
            .font(.system(size: 10, weight: .semibold))
            .foregroundStyle(ADEColor.textMuted)
            .frame(width: 18, height: 28)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(!allowsCollapse)
        .accessibilityHidden(!allowsCollapse)
        .accessibilityLabel(isCollapsed ? "Expand project" : "Collapse project")
      } else {
        Color.clear
          .frame(width: 18, height: 28)
          .accessibilityHidden(true)
      }

      HubProjectIcon(iconDataUrl: project.iconDataUrl, isActive: presentation.isActive, size: 28, name: project.displayName)

      // Tapping the title area opens the full project tabs.
      Button(action: onOpenProject) {
        Text(project.displayName)
          .font(.system(size: 15.5, weight: .semibold))
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(1)
          .frame(maxWidth: .infinity, alignment: .leading)
          .contentShape(Rectangle())
      }
      .buttonStyle(.plain)

      // The state breakdown stacked over the lane count, on the trailing edge.
      VStack(alignment: .trailing, spacing: 2) {
        // Gated: a stack applies its spacing around an empty child.
        if !presentation.stateCounts.isEmpty {
          HubStateSummary(counts: presentation.stateCounts)
        }

        Text(presentation.metaLine)
          .font(.system(size: 11))
          .foregroundStyle(ADEColor.textMuted)
          .lineLimit(1)
          .fixedSize()
      }

      if presentation.isSwitching {
        ProgressView().controlSize(.small)
          .frame(width: 24, height: 28)
      } else {
        Button(action: onOpenProject) {
          ADESettingsChevron()
            .frame(width: 24, height: 28)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Open \(project.displayName)")
        .accessibilityHint("Opens the full project view.")
      }
    }
    .padding(.leading, 6)
    .padding(.trailing, 8)
    .padding(.vertical, 10)
    .contentShape(Rectangle())
    .adeContextMenu {
      Button { onOpenProject() } label: { Label("Open project", systemImage: "rectangle.stack") }
      Button(role: .destructive, action: onForget) { Label("Remove from list", systemImage: "trash") }
    }
  }

  private func laneKey(_ lane: RemoteRosterLane) -> String { "\(project.id)/\(lane.id)" }
  private func toggleLane(_ lane: RemoteRosterLane) {
    guard allowsCollapse else { return }
    let key = laneKey(lane)
    withAnimation(.easeOut(duration: 0.16)) {
      if collapsedLaneKeys.contains(key) { collapsedLaneKeys.remove(key) } else { collapsedLaneKeys.insert(key) }
    }
  }

  private var collapsedLaneSignature: [String] {
    let relevantKeys = presentation.lanes.map { laneKey($0.lane) }
    return relevantKeys.filter { collapsedLaneKeysSnapshot.contains($0) }.sorted()
  }

  static func == (lhs: HubProjectCard, rhs: HubProjectCard) -> Bool {
    lhs.presentation == rhs.presentation
      && lhs.isCollapsed == rhs.isCollapsed
      && lhs.allowsCollapse == rhs.allowsCollapse
      && lhs.collapsedLaneSignature == rhs.collapsedLaneSignature
  }
}

// MARK: - Project grid

/// The Hub's projects as a grid of square-ish tiles: two across on a phone and
/// the closed Duo, three (or more, as width allows) on the Duo's projects page
/// and an iPad. A tile opens its project; the Hub shows no lanes or chats.
enum HubProjectGridMetrics {
  /// The narrowest a tile gets before the grid drops a column.
  static let minTileWidth: CGFloat = 128
  static let spacing: CGFloat = 12
  static let tileHeight: CGFloat = 138
  /// A short screen (a phone held landscape): icon and name on one line.
  static let shortTileHeight: CGFloat = 96

  static func columns(for typeSize: DynamicTypeSize) -> [GridItem] {
    if typeSize.isAccessibilitySize { return [GridItem(.flexible(), alignment: .top)] }
    let minimum = typeSize >= .xxLarge ? 170 : minTileWidth
    return [GridItem(.adaptive(minimum: minimum), spacing: spacing, alignment: .top)]
  }
}

/// What a card says in place of its chevron while no computer that has its
/// folder answers.
enum HubFolderOfflineAction: Equatable {
  case reconnect
  /// The person disconnected the computer.
  case resume
  case reconnecting

  var title: String {
    switch self {
    case .reconnect: return "Reconnect"
    case .resume: return "Resume"
    case .reconnecting: return "Reconnecting\u{2026}"
    }
  }
}

private struct HubFolderOfflineLabel: View {
  let action: HubFolderOfflineAction

  var body: some View {
    HStack(spacing: 4) {
      if action == .reconnecting { ProgressView().controlSize(.mini) }
      Text(action.title)
        .font(.caption2.weight(.semibold))
        .foregroundStyle(ADEColor.textSecondary)
        .lineLimit(1)
    }
  }
}

/// One project as a grid tile, modelled on desktop's project cards: its icon,
/// its name and address, agent counts by state, lane count, and the open
/// chevron. A tile never counts computers: a project is one thing wherever its
/// folders are. Tapping the tile opens the project and its lanes and chats.
/// Long-press for Open, Publish to GitHub, Change icon, Move to top, Location
/// (with the project's other folders), Hide on this iPhone, and Remove.
struct HubProjectTile: View, Equatable {
  let presentation: HubProjectPresentation
  /// The line under the name: the project's GitHub `owner/name`, "Synced
  /// privately", or where a local folder is. Never a folder path. Nil shows
  /// none.
  var subtitle: String? = nil
  /// Nil while the list is not selecting; else whether this tile is ticked.
  /// While selecting, a tap ticks (the caller's `onOpenProject`) and the
  /// long-press menu is off.
  var selection: Bool? = nil
  /// Dims a folder's card while its computer does not answer. Nil for every
  /// account project: it always opens.
  var offlineAction: HubFolderOfflineAction? = nil
  /// The project's machines can store a new icon (`projectIcon` feature).
  var canChangeIcon = false
  var canMoveToTop = true
  /// A private project that is not on GitHub yet: "Publish to GitHub" shows.
  var canPublish = false
  /// An account project: "Location" opens where its folders are.
  var canShowLocation = false
  /// The card's account project. The menu actions name it, so a card whose
  /// project changes (a merge) must redraw them.
  var accountProjectId: String? = nil
  /// The project's other folders the phone knows (a second folder on a
  /// computer, or a copy on another one). The long-press menu opens each.
  var otherFolders: [HubTileFolder] = []
  let onOpenProject: () -> Void
  /// Opens one of `otherFolders` on its own computer.
  var onOpenFolder: (HubTileFolder) -> Void = { _ in }
  /// A picked image, already a small PNG, for every machine the project is on.
  let onChangeIcon: (Data) -> Void
  let onMoveToTop: () -> Void
  /// "Hide on this iPhone": only this phone stops showing it. Nil hides the
  /// item.
  var onHide: (() -> Void)? = nil
  /// "Remove…": the Remove sheet (a computer, all my computers, my
  /// account). Nil hides the item.
  var onRemove: (() -> Void)? = nil
  var onLocation: () -> Void = {}
  var onPublish: () -> Void = {}

  @State private var iconPickerShown = false
  @State private var pickedIcon: PhotosPickerItem?
  /// Read off the main thread on the first open (`ADEPhotoPickerFilter`).
  @State private var iconPickerFilter: PHPickerFilter?
  @Environment(\.verticalSizeClass) private var verticalSizeClass
  @Environment(\.dynamicTypeSize) private var typeSize

  private var isShort: Bool { verticalSizeClass == .compact && !typeSize.isAccessibilitySize }
  private var tileHeight: CGFloat { isShort ? HubProjectGridMetrics.shortTileHeight : HubProjectGridMetrics.tileHeight }
  private var project: MobileProjectSummary { presentation.project }
  private var rootPath: String? {
    let path = project.rootPath?.trimmingCharacters(in: .whitespacesAndNewlines)
    return path?.isEmpty == false ? path : nil
  }

  var body: some View {
    let counts = presentation.stateCounts
    Button(action: onOpenProject) {
      VStack(alignment: .leading, spacing: 0) {
        tileHeading
        Spacer(minLength: 6)
        tileFooter(counts: counts)
      }
      .padding(12)
      .frame(maxWidth: .infinity, minHeight: tileHeight, alignment: .topLeading)
      .adeKitCard(padding: nil)
      .overlay {
        // Board order gives an attention request precedence over running work.
        if let live = counts.first(where: { $0.column == .needsYou || $0.column == .working }) {
          let tint = activityToneColor(live.column.tone)
          RoundedRectangle(cornerRadius: ADEKit.radius, style: .continuous)
            .strokeBorder(
              LinearGradient(
                colors: [tint.opacity(0.82), tint.opacity(0)],
                startPoint: .top, endPoint: UnitPoint(x: 0.5, y: 0.24)
              ),
              lineWidth: 1.5
            )
            .allowsHitTesting(false)
        }
      }
      .overlay {
        // The accent marks the one selected thing: a ticked tile while the
        // list selects, else the project open on the phone.
        if selection == true {
          RoundedRectangle(cornerRadius: ADEKit.radius, style: .continuous)
            .strokeBorder(ADEColor.accent, lineWidth: 1.5)
        } else if selection == nil, presentation.isActive {
          RoundedRectangle(cornerRadius: ADEKit.radius, style: .continuous)
            .strokeBorder(ADEColor.accent.opacity(0.45), lineWidth: 1)
        }
      }
      .opacity(offlineAction == nil ? 1 : 0.6)
      .contentShape(.contextMenuPreview, RoundedRectangle(cornerRadius: ADEKit.radius, style: .continuous))
      .contentShape(RoundedRectangle(cornerRadius: ADEKit.radius, style: .continuous))
    }
    .buttonStyle(ADEPressableCardStyle())
    .accessibilityLabel(tileSpokenLabel(counts: counts))
    .accessibilityHint(tileHint)
    .accessibilityAddTraits(selection == true ? .isSelected : [])
    .adeContextMenu {
      if selection == nil {
        menuItems
      }
    }
    .photosPicker(
      isPresented: Binding(
        get: { iconPickerShown && iconPickerFilter != nil },
        set: { iconPickerShown = $0 }
      ),
      selection: $pickedIcon,
      matching: iconPickerFilter
    )
    .task(id: iconPickerShown) {
      guard iconPickerShown, iconPickerFilter == nil else { return }
      iconPickerFilter = await ADEPhotoPickerFilter.images()
    }
    .onChange(of: pickedIcon) { _, item in
      guard let item else { return }
      pickedIcon = nil
      Task {
        guard let data = try? await item.loadTransferable(type: Data.self),
              let png = hubProjectIconPNG(from: data) else { return }
        onChangeIcon(png)
      }
    }
  }

  @ViewBuilder
  private var folderButtons: some View {
    ForEach(otherFolders) { folder in
      Button { onOpenFolder(folder) } label: {
        Label(folder.label, systemImage: "folder")
      }
    }
  }

  @ViewBuilder
  private var menuItems: some View {
      Button(action: onOpenProject) {
        Label("Open", systemImage: "arrow.up.forward.app")
      }
      if canPublish {
        Button(action: onPublish) {
          Label("Publish to GitHub\u{2026}", systemImage: "arrow.up.circle")
        }
      }
      if canChangeIcon {
        Button { iconPickerShown = true } label: {
          Label("Change icon…", systemImage: "photo")
        }
      }
      if canMoveToTop {
        Button(action: onMoveToTop) {
          Label("Move to top", systemImage: "arrow.up.to.line")
        }
      }
      // The Location page shows an account project's paths.
      if let rootPath, !canShowLocation {
        Button {
          UIPasteboard.general.string = rootPath
        } label: {
          Label("Copy path", systemImage: "doc.on.doc")
        }
      }
      if canShowLocation, otherFolders.isEmpty {
        Button(action: onLocation) {
          Label("Location", systemImage: "folder")
        }
      } else if !otherFolders.isEmpty {
        ADEMenu {
          if canShowLocation {
            Button(action: onLocation) {
              Label("Show location", systemImage: "folder")
            }
            Section("Other folders") { folderButtons }
          } else {
            folderButtons
          }
        } label: {
          Label(canShowLocation ? "Location" : "Other folders", systemImage: "folder")
        }
      }
      if onHide != nil || onRemove != nil {
        Divider()
      }
      if let onHide {
        Button(action: onHide) {
          Label("Hide on this iPhone", systemImage: "eye.slash")
        }
      }
      if let onRemove {
        Button(role: .destructive, action: onRemove) {
          Label("Remove…", systemImage: "trash")
        }
      }
  }

  private var projectIcon: some View {
    HubProjectIcon(
      iconDataUrl: project.iconDataUrl,
      isActive: presentation.isActive,
      size: isShort ? 26 : 34,
      name: project.displayName
    )
  }

  private var projectName: some View {
    Text(project.displayName)
      .font(.subheadline.weight(.semibold))
      .foregroundStyle(ADEColor.textPrimary)
      .lineLimit(typeSize.isAccessibilitySize ? nil : (isShort ? 1 : 2))
      .multilineTextAlignment(.leading)
      .fixedSize(horizontal: false, vertical: true)
      .frame(maxWidth: .infinity, alignment: .leading)
  }

  @ViewBuilder
  private var tileHeading: some View {
    if isShort {
      HStack(spacing: 8) {
        projectIcon
        projectName
        if let selection { HubSelectionMark(selected: selection) }
      }
    } else {
      HStack(alignment: .top, spacing: 6) {
        projectIcon
        Spacer(minLength: 0)
        if let selection { HubSelectionMark(selected: selection) }
      }
      projectName.padding(.top, 8)
    }

    if let subtitle {
      Text(subtitle)
        .font(.caption)
        .foregroundStyle(ADEColor.textMuted)
        // An address shortens in its middle; "Only on <computer>" wraps.
        .lineLimit(typeSize.isAccessibilitySize ? nil : subtitle.contains("/") ? 1 : 2)
        .truncationMode(.middle)
        .multilineTextAlignment(.leading)
        .fixedSize(horizontal: false, vertical: true)
        .padding(.top, isShort ? 4 : 1)
    }
  }

  private func tileFooter(counts: [HubStateCount]) -> some View {
    VStack(alignment: .leading, spacing: 3) {
      if !counts.isEmpty {
        // Keep all four states visible by wrapping whole glyph/count pairs.
        LaneChipFlowLayout(spacing: 6, lineSpacing: 4) {
          ForEach(counts) { entry in
            HubStateSummary(counts: [entry])
          }
        }
      } else if !presentation.metaLineIsNote {
        Text("No agents")
          .font(.caption2.weight(.medium))
          .foregroundStyle(ADEColor.textMuted)
      }

      if let offlineAction, selection == nil, !presentation.isSwitching {
        // Wider than the chevron: on a narrow tile it takes the whole line.
        ViewThatFits(in: .horizontal) {
          HStack(alignment: .lastTextBaseline, spacing: 6) {
            Text(presentation.metaLine)
              .font(.caption2)
              .foregroundStyle(ADEColor.textMuted)
              .lineLimit(1)
            Spacer(minLength: 0)
            HubFolderOfflineLabel(action: offlineAction)
          }
          HubFolderOfflineLabel(action: offlineAction)
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
      } else {
        HStack(alignment: .lastTextBaseline, spacing: 6) {
          Text(presentation.metaLine)
            .font(.caption2)
            .foregroundStyle(ADEColor.textMuted)
            .multilineTextAlignment(.leading)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
          if presentation.isSwitching {
            ProgressView().controlSize(.small)
          } else if selection == nil {
            ADESettingsChevron()
          }
        }
      }
    }
  }

  private var tileHint: String {
    if selection != nil { return "Selects the project." }
    return offlineAction == nil ? "Opens the project." : "Connects its computer, then opens the project."
  }

  private func tileSpokenLabel(counts: [HubStateCount]) -> String {
    var parts = [project.displayName]
    if let subtitle { parts.append(subtitle) }
    if !counts.isEmpty { parts.append(hubStateSummaryLabel(counts)) }
    parts.append(presentation.metaLine)
    if let offlineAction { parts.append(offlineAction == .reconnecting ? offlineAction.title : "Offline") }
    return parts.joined(separator: ", ")
  }

  /// The closures are not compared, so they must look up what they act on when
  /// they run, never keep the card they were made with.
  static func == (lhs: HubProjectTile, rhs: HubProjectTile) -> Bool {
    lhs.presentation.drawsSameTile(as: rhs.presentation)
      && lhs.canChangeIcon == rhs.canChangeIcon
      && lhs.canMoveToTop == rhs.canMoveToTop
      && lhs.canPublish == rhs.canPublish
      && lhs.canShowLocation == rhs.canShowLocation
      && (lhs.onRemove == nil) == (rhs.onRemove == nil)
      && (lhs.onHide == nil) == (rhs.onHide == nil)
      && lhs.subtitle == rhs.subtitle
      && lhs.selection == rhs.selection
      && lhs.offlineAction == rhs.offlineAction
      && lhs.accountProjectId == rhs.accountProjectId
      && lhs.otherFolders == rhs.otherFolders
  }
}

/// One more folder of a Hub tile's project, for its long-press menu.
struct HubTileFolder: Equatable, Identifiable {
  /// The computer's key and the folder's id there.
  let id: String
  /// "ade-2 on MacBook Pro".
  let label: String
  /// The machine whose copy this is; nil for a Hub card (`openHubProject`
  /// finds its owner).
  let machineKey: String?
  /// What a tap opens: the Hub card, or that machine's own project.
  let project: MobileProjectSummary
}

/// The last part of a folder path, with `/` or `\` separators (a Windows
/// computer sends the second). Nil for an empty path.
func hubFolderName(_ rootPath: String?) -> String? {
  let parts = (rootPath ?? "").split(whereSeparator: { $0 == "/" || $0 == "\\" })
  return parts.last.map(String.init)
}

/// A picked photo as a project icon: square-cropped from the centre, at most
/// 64 pixels, as PNG, well under the 2 MB a host accepts inline, and the
/// same format every machine already renders.
func hubProjectIconPNG(from data: Data) -> Data? {
  guard let image = UIImage(data: data) else { return nil }
  let side = min(image.size.width, image.size.height)
  guard side > 0 else { return nil }
  let format = UIGraphicsImageRendererFormat()
  format.preferredRange = .standard
  format.scale = 1
  for edge in [CGFloat(64), 48, 32] {
    let target = min(edge, side)
    let renderer = UIGraphicsImageRenderer(size: CGSize(width: target, height: target), format: format)
    let scale = target / side
    let drawSize = CGSize(width: image.size.width * scale, height: image.size.height * scale)
    let png = renderer.pngData { _ in
      image.draw(in: CGRect(
        x: (target - drawSize.width) / 2,
        y: (target - drawSize.height) / 2,
        width: drawSize.width,
        height: drawSize.height
      ))
    }
    if 22 + 4 * ((png.count + 2) / 3) <= 24 * 1024 { return png }
  }
  return nil
}

struct HubProjectIcon: View {
  let iconDataUrl: String?
  let isActive: Bool
  var size: CGFloat = 22
  /// Callers without a named project keep the folder.
  var name: String? = nil

  var body: some View {
    if let image = projectIconImage(from: iconDataUrl) {
      Image(uiImage: image).projectIconStyle(size: size, cornerRadius: size * 0.24)
    } else if let name, let initial = name.first(where: { !$0.isWhitespace }) {
      HubProjectMonogram(name: name, initial: initial, size: size)
    } else {
      RoundedRectangle(cornerRadius: size * 0.24, style: .continuous)
        .fill(ADEKit.track)
        .frame(width: size, height: size)
        .overlay(
          Image(systemName: "folder")
            .font(.system(size: size * 0.46, weight: .regular))
            .foregroundStyle(isActive ? ADEColor.accent : ADEColor.textMuted)
        )
    }
  }
}

private struct HubProjectMonogram: View {
  let name: String
  let initial: Character
  let size: CGFloat
  @Environment(\.colorScheme) private var scheme

  // FNV-1a keeps a project's hue stable across launches and computers.
  private static let hues: [Double] = [199, 87, 263, 345, 30, 221, 161, 305, 9]

  var body: some View {
    let seed = name.utf8.reduce(UInt32(2_166_136_261)) { ($0 ^ UInt32($1)) &* 16_777_619 }
    let hue = Self.hues[Int(seed) % Self.hues.count] / 360
    let dark = scheme == .dark
    let ink = Color(hue: hue, saturation: dark ? 0.34 : 0.58, brightness: dark ? 1 : 0.40)
    let shape = RoundedRectangle(cornerRadius: size * 0.30, style: .continuous)
    Text(initial.uppercased())
      .font(.system(size: size * 0.52, weight: .semibold, design: .rounded))
      .lineLimit(1)
      .minimumScaleFactor(0.6)
      .foregroundStyle(ink)
      .frame(width: size, height: size)
      .background(ink.opacity(dark ? 0.14 : 0.10), in: shape)
      .overlay(ADEKitRim(shape: shape, tint: ink))
      .accessibilityHidden(true)
  }
}

// MARK: - Lane section

struct HubLaneSection: View, Equatable {
  let project: MobileProjectSummary
  let presentation: HubLanePresentation
  let isCollapsed: Bool
  var allowsCollapse: Bool = true
  let onToggle: () -> Void
  let onOpenChat: (RemoteRosterChat) -> Void
  let onViewInWork: () -> Void
  let onViewInLanes: () -> Void
  let onArchiveChat: (RemoteRosterChat) -> Void
  let onDeleteChat: (RemoteRosterChat) -> Void

  private var lane: RemoteRosterLane { presentation.lane }
  private var laneTint: Color { LaneColorPalette.displayColor(forHex: lane.color) }

  private var laneIcon: LaneIcon? { lane.icon.flatMap(LaneIcon.init(rawValue:)) }

  private var stateCounts: [HubStateCount] { presentation.stateCounts }

  var body: some View {
    // Mirrors the Work tab's lane section header: chevron, lane logo mark, and
    // the lane name in its own color, with the state breakdown on the trailing
    // edge.
    VStack(alignment: .leading, spacing: 4) {
      Button(action: onToggle) {
        HStack(spacing: 7) {
          Image(systemName: isCollapsed ? "chevron.right" : "chevron.down")
            .font(.system(size: 9, weight: .semibold))
            .foregroundStyle(ADEColor.textMuted)
            .frame(width: 10, alignment: .center)
          WorkLaneLogoMark(color: laneTint, laneIcon: laneIcon, emoji: lane.emoji, size: 11)
            .frame(width: 13, height: 13)
          Text(lane.displayName)
            .font(.system(size: 13, weight: .medium))
            .foregroundStyle(laneTint)
            .lineLimit(1)
          Spacer(minLength: 6)
          // The whole trailing edge, in the same glyph+count language as the
          // project header above it. It replaced a live summary followed by a
          // grey total capsule, which printed a breakdown and then its own sum
          // side by side and read as two competing numbers. Gated so a lane with
          // no rows does not pay the HStack's 8pt for an empty child.
          if !stateCounts.isEmpty {
            HubStateSummary(counts: stateCounts)
          }
        }
        .padding(.vertical, 5)
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .disabled(!allowsCollapse)
      .adeContextMenu {
        Button { onViewInWork() } label: { Label("View in Work tab", systemImage: "terminal") }
        Button { onViewInLanes() } label: { Label("View in Lanes tab", systemImage: "square.stack.3d.up") }
      }
      .zIndex(1)

      if !isCollapsed {
        VStack(alignment: .leading, spacing: 0) {
          ForEach(presentation.rows) { row in
            HubChatRow(
              row: row,
              laneTint: laneTint,
              onOpen: { onOpenChat(row.chat) },
              onArchive: { onArchiveChat(row.chat) },
              onDelete: { onDeleteChat(row.chat) }
            )
            .equatable()
          }
        }
        .padding(.leading, 10)
        .zIndex(0)
      }
    }
  }

  static func == (lhs: HubLaneSection, rhs: HubLaneSection) -> Bool {
    lhs.project.id == rhs.project.id
      && lhs.presentation == rhs.presentation
      && lhs.isCollapsed == rhs.isCollapsed
      && lhs.allowsCollapse == rhs.allowsCollapse
  }
}

// MARK: - Chat row

struct HubChatRow: View, Equatable {
  let row: HubChatRowPresentation
  let laneTint: Color
  var compact = false
  let onOpen: () -> Void
  let onArchive: () -> Void
  let onDelete: () -> Void
  /// A phone-width column (every iPhone, the Duo's outer display): the state
  /// shows as its glyph alone, so the chat's name gets the room. The word is
  /// still spoken (see the row's accessibility label).
  @Environment(\.horizontalSizeClass) private var horizontalSizeClass

  var body: some View {
    // Provider logo and chat name on the leading edge; state and time together
    // on the trailing edge.
    //
    // The state mark used to sit immediately after the provider logo, which put
    // two glyphs side by side saying different things and left the state
    // separated from the word and the timestamp it belongs with. All three
    // status facts now live in one trailing cluster, so the row reads
    // "who · what" then "how it is going".
    Button(action: onOpen) {
      HStack(spacing: 10) {
        WorkProviderBareLogo(provider: row.providerKey, fallbackSymbol: "terminal", tint: ADEColor.textSecondary, size: compact ? 15 : 17)

        VStack(alignment: .leading, spacing: 4) {
          Text(row.title)
            .font(.system(size: 14))
            .foregroundStyle(ADEColor.textPrimary)
            .lineLimit(1)
          // A chat still being launched into a new lane: the shared setup rail.
          if let rail = row.chat.launchRail, !rail.isEmpty {
            WorkChatLaunchRowRail(segments: rail)
          }
        }
        .frame(maxWidth: .infinity, alignment: .leading)

        // One cluster, tight spacing: word, mark, time. `.fixedSize()` on the
        // whole group is what stops a long chat name from eating the state —
        // the title's flexible frame above is the only child allowed to give.
        HStack(spacing: 5) {
          if horizontalSizeClass != .compact, let status = row.boardState.label {
            Text(status)
              .font(.system(size: 11, weight: .medium))
              .foregroundStyle(activityToneColor(row.boardState.tone))
              .lineLimit(1)
          }

          HubStateGlyph(state: row.boardState)

          HubChatActivityLabel(chatId: row.chat.id, fallbackAt: row.chat.lastActivityAt) { activity in
            Text(activity)
              .font(.adeMono(10.5))
              .foregroundStyle(ADEColor.textMuted)
          }
        }
        .fixedSize()
      }
      .padding(.horizontal, 6)
      .padding(.vertical, compact ? 5 : 7)
      .contentShape(Rectangle())
    }
    .buttonStyle(ADEKitRowButtonStyle())
    // Always the state word, including the resting ones the row shows as a glyph
    // alone. The button overrides its children's labels, so a mark with no word
    // beside it is silent unless the word is stated here.
    .accessibilityLabel("\(row.title), \(row.boardState.accessibilityLabel)")
    .accessibilityHint(row.chat.isChatTool ? "Opens chat." : "Opens session.")
    // The hub uses a scrolling LazyVStack (not a List), where SwiftUI
    // `.swipeActions` are unavailable — so pin/archive/close are offered through
    // a long-press context menu instead, routed to the chat's project.
    .adeContextMenu {
      if row.chat.isChatTool {
        Button { onOpen() } label: { Label("Open chat", systemImage: "bubble.left.and.bubble.right") }
        Button { onArchive() } label: { Label("Archive", systemImage: "archivebox") }
        Button(role: .destructive) { onDelete() } label: { Label("Close chat", systemImage: "xmark.circle") }
      } else {
        // CLI (terminal) sessions: `chat.archive` / `chat.delete` reject
        // non-chat sessions on the host, so only offer Open here.
        Button { onOpen() } label: { Label("Open session", systemImage: "terminal") }
      }
    }
  }

  static func == (lhs: HubChatRow, rhs: HubChatRow) -> Bool {
    lhs.row == rhs.row && lhs.compact == rhs.compact
  }
}

/// A chat row's activity time, kept current from `RosterChatLiveMetaStore`:
/// a streaming chat's time moves without a roster publish, so the row's own
/// presentation (built from the published roster) can be behind. Observes
/// only this chat's box.
struct HubChatActivityLabel<Label: View>: View {
  @ObservedObject private var live: RosterChatLiveMetaBox
  private let fallbackAt: String?
  private let label: (String) -> Label

  init(chatId: String, fallbackAt: String?, @ViewBuilder label: @escaping (String) -> Label) {
    _live = ObservedObject(wrappedValue: RosterChatLiveMetaStore.shared.box(for: chatId))
    self.fallbackAt = fallbackAt
    self.label = label
  }

  var body: some View {
    if let activity = hubRelativeTimestamp(live.lastActivityAt(fallback: fallbackAt)) {
      label(activity)
    }
  }
}

// MARK: - State cards

struct HubConnectingCard: View {
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }

  var body: some View {
    VStack(spacing: 16) {
      ADELoadingStateView(title: "Connecting to your computer…")
        .fixedSize(horizontal: false, vertical: true)
      if syncService.tailscaleOffHintVisible {
        ADETailscaleOffHintCard()
      }
    }
    .frame(maxWidth: 460)
    .frame(maxWidth: .infinity, maxHeight: .infinity)
  }
}

struct HubEmptyProjectsCard: View {
  var body: some View {
    ADEEmptyStateView(
      symbol: "folder.badge.plus",
      title: "No projects yet",
      message: "Add a project to start working from your phone.",
      centered: true
    )
  }
}

// MARK: - Centered page

/// One scrollable column while flat. When folded, each side can scroll
/// independently so expanding details never pushes controls into the hinge.
struct HubCenteredPage<Hero: View, Actions: View>: View {
  var maxWidth: CGFloat = 480
  var spacing: CGFloat = 24
  var splitWhenShort = false
  @ViewBuilder var hero: () -> Hero
  @ViewBuilder var actions: () -> Actions

  var body: some View {
    DuoLocalFoldReader { fold, size, landscape in
      switch fold {
      case .none where splitWhenShort && landscape && size.height < 470 && size.width >= 560:
        // Keep the welcome button in reach on a phone held sideways, including tent mode.
        HStack(spacing: 0) {
          pane { hero() }
          pane { actions() }
        }
      case .none:
        pane(centerInWindow: true) {
          VStack(spacing: spacing) {
            hero()
            actions()
          }
        }
      case .sideBySide, .stacked:
        // DuoTwoPages uses the local division's actual frame, including
        // its margins, to put actions on the trailing or lower display.
        DuoTwoPages {
          pane { hero() }
        } second: {
          pane { actions() }
        }
      }
    }
    // Recovery and update gates cover live tabs. The atmospheric backdrop
    // ignores taps, so cover the space between the scroll views as well.
    .background { Color.clear.contentShape(Rectangle()).ignoresSafeArea() }
  }

  private func pane<Content: View>(
    centerInWindow: Bool = false,
    @ViewBuilder content: @escaping () -> Content
  ) -> some View {
    GeometryReader { geometry in
      // Balance the asymmetric camera inset when centering across a flat Duo.
      let insets = geometry.safeAreaInsets
      let balance = centerInWindow ? insets.leading - insets.trailing : 0
      ScrollView {
        content()
          .fixedSize(horizontal: false, vertical: true)
          .frame(maxWidth: maxWidth)
          .padding(.horizontal, 22)
          .padding(.leading, max(0, -balance))
          .padding(.trailing, max(0, balance))
          .padding(.vertical, 24)
          .frame(maxWidth: .infinity, minHeight: geometry.size.height)
      }
      .scrollBounceBehavior(.basedOnSize)
    }
  }
}

// MARK: - No-machine state

struct HubNoMachineState: View {
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }
  @ObservedObject private var account = AccountService.shared
  var onConnectSuccess: () -> Void = {}

  var body: some View {
    let failed = syncService.presentedConnectionState == .error
    HubCenteredPage {
      VStack(spacing: 16) {
        ADEEmptyStateView(
          symbol: failed ? "wifi.exclamationmark" : "desktopcomputer",
          title: headline,
          message: message,
          tint: failed ? ADEColor.warning : ADEColor.accent,
          centered: true
        )
        if syncService.tailscaleOffHintVisible {
          ADETailscaleOffHintCard()
        }
      }
    } actions: {
      VStack(spacing: 24) {
        // One-tap cards for machines that are online right now — on your
        // account or previously paired — so a phone can jump back in
        // without opening Settings.
        HubQuickConnectSection(onConnectSuccess: onConnectSuccess)

        VStack(spacing: 4) {
          if hasSavedMachine {
            Button {
              Task { await syncService.reconnectIfPossible(userInitiated: true) }
            } label: {
              Label("Reconnect", systemImage: "arrow.clockwise")
            }
            .buttonStyle(ADEKitButtonStyle(prominent: true, wide: true))

            Button("Your computers") {
              syncService.presentSettings(.machines)
            }
            .font(.subheadline.weight(.medium))
            .foregroundStyle(ADEColor.textSecondary)
            .frame(minHeight: 44)
          } else {
            Button {
              syncService.presentSettings(.machines)
            } label: {
              Label("Connect a computer", systemImage: "link")
            }
            .buttonStyle(ADEKitButtonStyle(prominent: true, wide: true))
          }
        }
        .frame(maxWidth: 360)
      }
    }
    .toolbar {
      ToolbarItem(placement: .topBarLeading) {
        Image("BrandMark")
          .resizable()
          .scaledToFit()
          .frame(width: 34, height: 34)
          .accessibilityLabel(Brand.name)
      }
      .sharedBackgroundVisibility(.hidden)
      if let identity = account.identity {
        ToolbarItem(placement: .topBarTrailing) {
          HubAccountButton(identity: identity) {
            syncService.settingsPresented = true
          }
        }
        .sharedBackgroundVisibility(.hidden)
      }
    }
  }

  private var headline: String {
    switch syncService.presentedConnectionState {
    case .error:
      return statusText
    default:
      return hasSavedMachine ? statusText : "Connect a computer"
    }
  }

  private var message: String {
    if syncService.presentedConnectionState == .error {
      return "Check that \(Brand.name) is running on it and that both are online."
    }
    if hasSavedMachine {
      return "Reconnect to pick up your projects, lanes and chats where you left them."
    }
    return "\(Brand.name) runs your agents on your computer. Pair this phone to follow and steer them from anywhere."
  }

  /// A machine is "saved" when a pairing credential still exists for it —
  /// plain `.disconnected` with a saved machine must not read as unpaired.
  private var hasSavedMachine: Bool {
    syncService.canReconnectToSavedHost
  }

  /// The account's name for the machine when it has one ("windows"), as the
  /// hub pill names it. `account` is observed so a rename shows at once.
  private var machineDisplayName: String? {
    syncService.workspaceMachineAccountName
  }

  private var statusText: String {
    if syncService.presentedConnectionState == .error {
      let subject = syncConnectionSubjectMachineName(
        transport: .unreachable,
        attemptMachineName: syncService.connectAttemptTarget?.machineName,
        hostDisplayName: machineDisplayName
      )
      return "Cannot reach \(subject ?? "the computer")"
    }
    if hasSavedMachine {
      return "Disconnected from \(machineDisplayName ?? "the saved computer")"
    }
    return "No computer connected"
  }
}

// MARK: - Created toast (after a drawer send)

extension View {
  /// Shows `toast` over the bottom of the view. The animation stays inside the
  /// overlay, so the list under it never moves with the toast.
  func hubCreatedToast(_ toast: HubCreatedChat?, onOpen: @escaping (HubCreatedChat) -> Void, onDismiss: @escaping () -> Void) -> some View {
    overlay(alignment: .bottom) {
      ZStack(alignment: .bottom) {
        if let toast {
          HubCreatedToast(toast: toast, onOpen: { onOpen(toast) }, onDismiss: onDismiss)
            .padding(.horizontal, 16)
            .padding(.bottom, 78)
            .transition(.move(edge: .bottom).combined(with: .opacity))
        }
      }
      .animation(.spring(response: 0.35, dampingFraction: 0.85), value: toast)
    }
  }
}

struct HubCreatedToast: View {
  let toast: HubCreatedChat
  let onOpen: () -> Void
  let onDismiss: () -> Void

  var body: some View {
    HStack(spacing: 10) {
      Image(systemName: "checkmark.circle.fill")
        .font(.system(size: 16))
        .foregroundStyle(ADEColor.success)
      VStack(alignment: .leading, spacing: 1) {
        Text("\(toast.isCli ? "CLI session" : "Chat") created")
          .font(.system(size: 14, weight: .semibold))
          .foregroundStyle(ADEColor.textPrimary)
        Text("\(toast.projectName) · \(toast.laneName)")
          .font(.system(size: 12))
          .foregroundStyle(ADEColor.textSecondary)
          .lineLimit(1)
      }
      Spacer(minLength: 8)
      Button("Open", action: onOpen)
        .buttonStyle(ADEKitButtonStyle())
      Button(action: onDismiss) {
        Image(systemName: "xmark")
          .font(.system(size: 11, weight: .semibold))
          .foregroundStyle(ADEColor.textMuted)
          .frame(width: 28, height: 28)
          .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityLabel("Dismiss")
    }
    .padding(.leading, 14)
    .padding(.trailing, 8)
    .padding(.vertical, 10)
    .adeKitCard(padding: nil)
    // Floats over the list, so one soft shadow lifts it off the rows.
    .shadow(color: .black.opacity(0.12), radius: 10, y: 3)
  }
}

// MARK: - Helpers

private final class HubRelativeTimestampCache: @unchecked Sendable {
  static let shared = HubRelativeTimestampCache()

  private let lock = NSLock()
  private var cachedBucket: Int = Int.min
  private var labels: [String: String] = [:]
  private let limit = 4_096

  private let relativeFormatter: RelativeDateTimeFormatter = {
    let formatter = RelativeDateTimeFormatter()
    formatter.unitsStyle = .abbreviated
    return formatter
  }()

  func label(for value: String, now: Date, bucket: Int) -> String? {
    lock.lock()
    if cachedBucket == bucket, let hit = labels[value] {
      lock.unlock()
      return hit
    }
    lock.unlock()

    guard let date = RemoteRosterTimestamp.parseDate(value) else { return nil }

    // Clamped to the past. The host stamps `lastActivityAt` from its own clock,
    // so a phone running a second or two behind gets a future date and
    // `RelativeDateTimeFormatter` renders it "in 0s" — a live session reading as
    // though it starts in the future. Anything at or ahead of now is "now".
    let isNow = date >= now.addingTimeInterval(-1)
    lock.lock()
    let formatted = isNow ? "now" : relativeFormatter.localizedString(for: date, relativeTo: now)
    if cachedBucket != bucket {
      cachedBucket = bucket
      labels.removeAll(keepingCapacity: true)
    } else if labels.count >= limit {
      labels.removeAll(keepingCapacity: true)
    }
    labels[value] = formatted
    lock.unlock()
    return formatted
  }
}

func hubRelativeTimestamp(_ value: String?) -> String? {
  guard let value, !value.isEmpty else { return nil }
  let now = Date()
  return HubRelativeTimestampCache.shared.label(for: value, now: now, bucket: hubMinuteBucket(now))
}

func hubRelativeTimestamp(_ value: String?, now: Date, minuteBucket: Int) -> String? {
  guard let value, !value.isEmpty else { return nil }
  return HubRelativeTimestampCache.shared.label(for: value, now: now, bucket: minuteBucket)
}
