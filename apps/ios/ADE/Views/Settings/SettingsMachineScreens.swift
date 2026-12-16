import SwiftUI

// A connected computer's lane screens, straight from its card: pick a lane,
// and the selected viewer opens full screen. The viewer keeps its own
// rules (watching never starts a screen; Start, Take over and Stop show only
// where the computer allows them), so this list adds no control of its own.

/// One lane whose screen can be opened.
struct SettingsMachineLaneScreen: Identifiable, Equatable {
  /// The lane id that also names its machine (`workRemoteLaneId`), so each
  /// call goes to this computer even if the phone's main computer changes.
  let id: String
  let name: String
  let project: RemoteRosterProject
  let working: Int
  let needsYou: Int
  let lastActivityAt: String

  static func == (lhs: Self, rhs: Self) -> Bool { lhs.id == rhs.id }
}

private enum MachineScreenKind: String, CaseIterable {
  case desktop = "Desktop"
  case simulator = "iOS"
  case android = "Android"

  @MainActor
  func available(on service: SyncService, laneId: String) -> Bool {
    switch self {
    case .desktop:
      return service.supportsWorkToolsState(laneId: laneId) && service.supportsMacDesktopStream(laneId: laneId)
    case .simulator:
      return service.supportsAppleDeviceStatus(laneId: laneId) && service.supportsAppleDeviceStream(laneId: laneId)
    case .android:
      return service.supportsAndroidDevice(laneId: laneId)
    }
  }
}

@MainActor
private func machineScreenKinds(_ machine: SettingsMachine, using service: SyncService) -> [MachineScreenKind] {
  guard machine.isLive, let key = machine.machineKey,
        let lane = machine.projects.lazy.compactMap(\.lanes.first).first
  else { return [] }
  let laneId = workRemoteLaneId(machineKey: key, laneId: lane.id)
  return MachineScreenKind.allCases.filter { $0.available(on: service, laneId: laneId) }
}

@MainActor
func settingsMachineOffersScreens(_ machine: SettingsMachine, syncService: SyncService) -> Bool {
  !machineScreenKinds(machine, using: syncService).isEmpty
}

/// The machine's lanes: those that need the person or work now first, then the
/// most recently active.
func settingsMachineLaneScreens(_ machine: SettingsMachine) -> [SettingsMachineLaneScreen] {
  guard let key = machine.machineKey else { return [] }
  let lanes = machine.projects.flatMap { project -> [SettingsMachineLaneScreen] in
    var working: [String: Int] = [:]
    var needsYou: [String: Int] = [:]
    var latest: [String: String] = [:]
    for chat in project.chats where chat.archived != true {
      if chat.countsTowardRunning { working[chat.laneId, default: 0] += 1 }
      if chat.needsAttention { needsYou[chat.laneId, default: 0] += 1 }
      if let at = chat.lastActivityAt, at > latest[chat.laneId, default: ""] { latest[chat.laneId] = at }
    }
    return project.lanes.map { lane in
      SettingsMachineLaneScreen(
        id: workRemoteLaneId(machineKey: key, laneId: lane.id),
        name: lane.name,
        project: project,
        working: working[lane.id] ?? 0,
        needsYou: needsYou[lane.id] ?? 0,
        lastActivityAt: latest[lane.id] ?? ""
      )
    }
  }
  return lanes.sorted { lhs, rhs in
    let lhsActive = lhs.working + lhs.needsYou > 0
    let rhsActive = rhs.working + rhs.needsYou > 0
    if lhsActive != rhsActive { return lhsActive }
    if lhs.lastActivityAt != rhs.lastActivityAt { return lhs.lastActivityAt > rhs.lastActivityAt }
    return lhs.name.localizedCaseInsensitiveCompare(rhs.name) == .orderedAscending
  }
}

struct SettingsMachineScreensSheet: View {
  let syncService: SyncService
  let machineName: String
  /// Read once when the sheet opens, so a row never moves under a thumb.
  @State private var lanes: [SettingsMachineLaneScreen]
  @State private var search = ""
  @State private var desktops: [String: WorkToolsMacDesktopState] = [:]
  private let kinds: [MachineScreenKind]
  @State private var kind: MachineScreenKind
  @State private var screen: LiveStage.Session?
  @State private var unavailable = false
  @Environment(\.dismiss) private var dismiss

  /// How many of the top lanes are asked whether their screen is on.
  private static let checkedLaneCount = 6

  init(machine: SettingsMachine, syncService: SyncService) {
    self.syncService = syncService
    machineName = machine.title
    kinds = machineScreenKinds(machine, using: syncService)
    _kind = State(initialValue: kinds.first ?? .desktop)
    _lanes = State(initialValue: settingsMachineLaneScreens(machine))
  }

  private var shown: [SettingsMachineLaneScreen] {
    let query = search.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !query.isEmpty else { return lanes }
    return lanes.filter {
      $0.name.localizedCaseInsensitiveContains(query) || $0.project.displayName.localizedCaseInsensitiveContains(query)
    }
  }

  var body: some View {
    NavigationStack {
      List {
        if kinds.count > 1 {
          Picker("Screen", selection: $kind) {
            ForEach(kinds, id: \.self) { option in Text(option.rawValue).tag(option) }
          }
          .pickerStyle(.segmented)
          .listRowBackground(Color.clear)
          .listRowInsets(EdgeInsets())
        }
        Section {
          ForEach(shown) { lane in
            Button { open(lane) } label: { row(lane) }
              .adeSettingsListRow()
              .accessibilityHint("Opens this lane's screen.")
          }
        } footer: {
          Text("Choose a lane to watch its \(kind.rawValue) screen. Take control from the viewer menu when available.")
        }
      }
      .adeSettingsList()
      .overlay {
        if shown.isEmpty { ContentUnavailableView.search(text: search).allowsHitTesting(false) }
      }
      .searchable(text: $search, prompt: "Find a lane")
      .navigationTitle("Screens on \(machineName)")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .topBarTrailing) {
          Button(role: .close) { dismiss() }
            .accessibilityLabel("Close")
        }
      }
    }
    .task(id: kind) {
      if kind == .desktop { await checkTopLanes() }
    }
    .fullScreenCover(item: $screen) { MachineLiveScreen(session: $0) }
    .alert("Screen unavailable", isPresented: $unavailable) {
      Button("OK", role: .cancel) {}
    } message: {
      Text("Check your connection to \(machineName) and try again.")
    }
  }

  private func row(_ lane: SettingsMachineLaneScreen) -> some View {
    HStack(spacing: 12) {
      VStack(alignment: .leading, spacing: 2) {
        Text(lane.name)
          .font(.body)
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(2)
        Text(detail(lane))
          .font(.footnote)
          .foregroundStyle(lane.needsYou > 0 ? ADEColor.warningText : ADEColor.textSecondary)
          .lineLimit(2)
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      if kind == .desktop, desktops[lane.id]?.display != nil {
        ADESettingsStatus(text: "On", tone: .ok)
          .accessibilityLabel("Screen is on")
      }
      ADESettingsChevron()
    }
    .frame(minHeight: 44)
    .contentShape(Rectangle())
  }

  private func detail(_ lane: SettingsMachineLaneScreen) -> String {
    var parts = [lane.project.displayName]
    if lane.needsYou > 0 { parts.append("\(lane.needsYou) \(lane.needsYou == 1 ? "needs" : "need") you") }
    if lane.working > 0 { parts.append("\(lane.working) working") }
    return parts.joined(separator: ", ")
  }

  private func open(_ lane: SettingsMachineLaneScreen) {
    guard kind.available(on: syncService, laneId: lane.id) else {
      unavailable = true
      return
    }
    ADEHaptics.light()
    nameProject(of: lane)
    let seed: LiveStage.Seed
    switch kind {
    case .desktop: seed = .macDesktop(desktops[lane.id])
    case .simulator: seed = .simulator(nil)
    case .android: seed = .android(nil)
    }
    screen = LiveStage.Session(seed: seed, laneId: lane.id, chatSessionId: nil, fromPane: false)
  }

  /// Tells the router which project holds the lane. Without it, a lane call
  /// goes to the checkout of the project that is open on the phone.
  private func nameProject(of lane: SettingsMachineLaneScreen) {
    SyncRemoteWorkCopyProjects.shared.note(
      laneId: lane.id,
      project: .init(projectId: lane.project.projectId, rootPath: lane.project.rootPath)
    )
  }

  /// One read for each of the top lanes, one after the other. Only projects
  /// the computer already runs are asked, so opening this list starts nothing.
  private func checkTopLanes() async {
    for lane in lanes.filter(\.project.booted).prefix(Self.checkedLaneCount) {
      guard !Task.isCancelled, screen == nil else { return }
      guard desktops[lane.id] == nil else { continue }
      nameProject(of: lane)
      if let desktop = try? await syncService.fetchWorkToolsLaneState(laneId: lane.id).macDesktop {
        desktops[lane.id] = desktop
      }
    }
  }
}
