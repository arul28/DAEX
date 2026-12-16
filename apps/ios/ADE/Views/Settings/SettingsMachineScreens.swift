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

  /// The glyph beside a lane row and in the picker: the computer's desktop,
  /// an iPhone, or Android's own mark.
  @ViewBuilder
  var glyph: some View {
    switch self {
    case .desktop: Image(systemName: "display")
    case .simulator: Image(systemName: "iphone")
    case .android: Image("AndroidLogo").renderingMode(.template).resizable().scaledToFit()
    }
  }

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

/// The screens a machine can open, for the line under Open a screen
/// ("Desktop, iOS or Android"). Nil when it has none.
@MainActor
func settingsMachineScreensSummary(_ machine: SettingsMachine, syncService: SyncService) -> String? {
  settingsMachineScreensSummary(machineScreenKinds(machine, using: syncService).map(\.rawValue))
}

func settingsMachineScreensSummary(_ names: [String]) -> String? {
  switch names.count {
  case 0: return nil
  case 1: return "\(names[0]) screen"
  default: return names.dropLast().joined(separator: ", ") + " or " + names[names.count - 1]
  }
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
        name: lane.displayName,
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
  @State private var activeDesktopIDs: Set<String> = []
  private let kinds: [MachineScreenKind]
  @State private var kind: MachineScreenKind
  @State private var screen: LiveStage.Session?
  @State private var unavailable = false
  @Environment(\.dismiss) private var dismiss

  /// Limit status reads even on computers with many active projects.
  private static let checkedProjectCount = 6

  init(machine: SettingsMachine, syncService: SyncService) {
    self.syncService = syncService
    machineName = machine.title
    kinds = machineScreenKinds(machine, using: syncService)
    _kind = State(initialValue: kinds.first ?? .desktop)
    _lanes = State(initialValue: settingsMachineLaneScreens(machine))
  }

  #if DEBUG
  private var preview = false

  init(previewMachine machine: SettingsMachine, syncService: SyncService) {
    self.syncService = syncService
    machineName = machine.title
    kinds = MachineScreenKind.allCases
    _kind = State(initialValue: .desktop)
    let sample = settingsMachineLaneScreens(machine)
    _lanes = State(initialValue: sample)
    _activeDesktopIDs = State(initialValue: Set(sample.prefix(1).map(\.id)))
    preview = true
  }
  #endif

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
        if !shown.isEmpty {
          Section {
            ForEach(shown) { lane in
              Button { open(lane) } label: { row(lane) }
                .adeSettingsListRow()
                .accessibilityHint("Opens this lane's \(kind.rawValue) screen.")
            }
          } footer: {
            Text("Choose a lane to watch. Open the viewer menu to take control when available.")
          }
        }
      }
      .adeSettingsList()
      .overlay {
        if lanes.isEmpty {
          ContentUnavailableView(
            "No lanes yet",
            systemImage: "rectangle.stack",
            description: Text("Open a project on \(machineName) to watch its screens here.")
          )
          .allowsHitTesting(false)
        } else if shown.isEmpty {
          ContentUnavailableView.search(text: search).allowsHitTesting(false)
        }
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
    .task(id: kind == .desktop && screen == nil) {
      if kind == .desktop, screen == nil { await checkRunningProjects() }
    }
    .fullScreenCover(item: $screen) { MachineLiveScreen(session: $0) }
    .alert("Screen unavailable", isPresented: $unavailable) {
      Button("OK", role: .cancel) {}
    } message: {
      Text("Check your connection to \(machineName) and try again.")
    }
  }

  /// A lane: the screen's glyph (lit in the accent when that screen is on
  /// now), its name, and its project with what needs the person first.
  private func row(_ lane: SettingsMachineLaneScreen) -> some View {
    let on = kind == .desktop && activeDesktopIDs.contains(lane.id)
    return HStack(spacing: 12) {
      kind.glyph
        .font(.system(size: 15, weight: .semibold))
        .frame(width: 18, height: 18)
        .foregroundStyle(on ? ADEColor.accentText : ADEColor.textSecondary)
        .frame(width: 34, height: 34)
        .background(on ? ADEColor.accent.opacity(0.13) : ADEKit.track, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
        .accessibilityHidden(true)
      VStack(alignment: .leading, spacing: 2) {
        Text(lane.name)
          .font(.subheadline.weight(.semibold))
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(2)
        Text(detail(lane))
          .font(.footnote)
          .foregroundStyle(lane.needsYou > 0 ? ADEColor.warningText : ADEColor.textSecondary)
          .lineLimit(2)
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      if on {
        ADESettingsStatus(text: "On", tone: .ok)
          .accessibilityLabel("Screen is on")
      }
      ADESettingsChevron()
    }
    .frame(minHeight: 50)
    .contentShape(Rectangle())
  }

  private func detail(_ lane: SettingsMachineLaneScreen) -> String {
    var parts = [lane.project.displayName]
    if lane.needsYou > 0 { parts.append("\(lane.needsYou) \(lane.needsYou == 1 ? "needs" : "need") you") }
    if lane.working > 0 { parts.append("\(lane.working) working") }
    return parts.joined(separator: ", ")
  }

  private func open(_ lane: SettingsMachineLaneScreen) {
    let seed: LiveStage.Seed
    switch kind {
    case .desktop: seed = .macDesktop(nil)
    case .simulator: seed = .simulator(nil)
    case .android: seed = .android(nil)
    }
    #if DEBUG
    if preview {
      screen = LiveStage.Session(seed: seed, laneId: lane.id, chatSessionId: nil, fromPane: false,
                                 preview: WorkSessionDestinationView.liveStagePreview(seed.kind))
      return
    }
    #endif
    guard kind.available(on: syncService, laneId: lane.id) else {
      unavailable = true
      return
    }
    ADEHaptics.light()
    nameProject(of: lane)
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

  /// One status read covers every display in the project. It cannot launch
  /// the driver. Only opening a row subscribes to video or reads other tools.
  private func checkRunningProjects() async {
    #if DEBUG
    if preview { return }
    #endif
    var checked: Set<String> = []
    var active: Set<String> = []
    for lane in lanes where lane.project.booted {
      guard !Task.isCancelled, screen == nil, checked.count < Self.checkedProjectCount else { break }
      guard checked.insert(lane.project.projectId).inserted,
            let remote = workParseRemoteLaneId(lane.id) else { continue }
      nameProject(of: lane)
      guard let status = try? await syncService.macDesktopGetStatus(laneId: lane.id, startDriver: false)
      else { continue }
      for display in status.lanes ?? [] {
        active.insert(workRemoteLaneId(machineKey: remote.machineKey, laneId: display.laneId))
      }
      if status.display != nil { active.insert(lane.id) }
    }
    if !Task.isCancelled { activeDesktopIDs = active }
  }
}
