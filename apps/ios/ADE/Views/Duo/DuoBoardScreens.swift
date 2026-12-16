import SwiftUI

// MARK: - Board screens

/// One screen a board card opens: what it is, and where it opens.
private struct DuoBoardScreen: Identifiable {
  enum Destination {
    /// The live stage, full screen over the board.
    case stage(LiveStage.Seed, laneId: String)
    /// The tool's own sheet, for one with no live stream to the phone.
    case sheet(WorkToolsSheet.Tool)
  }

  let use: SessionToolUse
  let destination: Destination

  var id: String { "\(use.tool)|\(use.machineKey ?? "")" }
  /// The whole name, for VoiceOver and the menu: "iOS Simulator · iPhone 17 Pro".
  var name: String { sessionToolUseLabel(use) }
  /// What a narrow card shows beside the tool's glyph: the device, when known.
  var shortName: String {
    let target = use.target?.trimmingCharacters(in: .whitespaces) ?? ""
    return target.isEmpty ? sessionToolUseName(use) : target
  }
  var verb: String {
    if case .stage = destination { return "Watch" }
    return "Open"
  }
}

/// The foot of a board card whose session uses a screen now: "iPhone 17 Pro,
/// Watch". It opens that screen without opening the chat first.
///
/// It reads only the session's synced tool-use record and what the connected
/// machine already said it supports. Nothing is asked of the machine until the
/// tap, and a screen this phone cannot open gets no button.
struct DuoBoardScreenRow: View {
  let session: TerminalSessionSummary
  let uses: [SessionToolUse]
  let remoteWork: [AgentChatRemoteWorkUse]?
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @Environment(\.dynamicTypeSize) private var typeSize
  @State private var presentedSheet: WorkToolsSheet.Tool?

  private var syncService: SyncService { syncPublishes.service }

  var body: some View {
    let screens = uses.compactMap(screen)
    if !screens.isEmpty {
      VStack(spacing: 0) {
        Divider()
        if screens.count == 1, let only = screens.first {
          Button { open(only) } label: {
            label(uses: [only.use], name: only.shortName, verb: only.verb)
          }
          .buttonStyle(.plain)
          .accessibilityLabel("\(only.verb) \(only.name), used by \(session.title)")
        } else {
          ADEMenu {
            ForEach(screens) { screen in
              Button("\(screen.verb) \(screen.name)") { open(screen) }
            }
          } label: {
            label(uses: screens.map(\.use), name: "\(screens.count) screens", verb: "Choose")
          }
          .accessibilityLabel("Choose from \(screens.count) screens used by \(session.title)")
        }
      }
      .accessibilityIdentifier("Duo.Work.Board.Screens")
      .sheet(isPresented: Binding(
        get: { presentedSheet != nil },
        set: { if !$0 { presentedSheet = nil } }
      )) {
        if let presentedSheet {
          WorkToolsSheet(laneId: session.laneId, tool: presentedSheet)
            .presentationDetents([.medium, .large])
            .presentationDragIndicator(.visible)
        }
      }
    }
  }

  private func label(uses: [SessionToolUse], name: String, verb: String) -> some View {
    HStack(spacing: 8) {
      WorkSessionToolUseMarks(uses: uses, limit: 3)
      Text(name)
        .foregroundStyle(ADEColor.textPrimary)
        .lineLimit(typeSize.isAccessibilitySize ? 2 : 1)
        .frame(maxWidth: .infinity, alignment: .leading)
      Text(verb)
        .fontWeight(.semibold)
        .foregroundStyle(ADEColor.accent)
        .fixedSize()
    }
    .font(.footnote)
    .padding(.horizontal, 4)
    .frame(minHeight: 44)
    .contentShape(Rectangle())
  }

  private func open(_ screen: DuoBoardScreen) {
    switch screen.destination {
    case .sheet(let tool):
      presentedSheet = tool
    case .stage(let seed, let laneId):
      let isChat = isChatSession(session)
      let sessionId = session.id
      LiveStage.shared.open(
        seed,
        laneId: laneId,
        chatSessionId: isChat ? sessionId : nil,
        fromPane: false,
        onClose: nil,
        preview: WorkSessionDestinationView.fixtureStagePreview(seed.kind),
        // While the turn runs, a new source is asked of the agent, as it is
        // from the open chat.
        sourceContext: isChat ? LiveStageSourceContext(
          chatLaneId: session.laneId,
          remoteDevices: workRemoteWorkDevices(remoteWork),
          isAgentTurnActive: session.runtimeState == "running",
          onAskAgent: { message in
            Task { _ = try? await SyncService.shared?.steerChatSession(sessionId: sessionId, text: message) }
          }
        ) : nil
      )
    }
  }

  /// Where a use opens on this phone, or nil when it cannot open here.
  private func screen(_ use: SessionToolUse) -> DuoBoardScreen? {
    #if DEBUG
    // A fixture board has no machine; its streams are drawn stand-ins.
    if WorkRootPreviewFixture.active != nil {
      return stageSeed(use).map { DuoBoardScreen(use: use, destination: .stage($0, laneId: session.laneId)) }
    }
    #endif
    if use.tool == "cloud-iphone" {
      return DuoBoardScreen(
        use: use,
        destination: .stage(.cloudIphone(CloudIphoneLiveStore.shared.latestStatus), laneId: session.laneId)
      )
    }
    let laneId: String
    if use.machineKey != nil {
      guard let remoteLaneId = remoteLaneId(use) else { return nil }
      laneId = remoteLaneId
    } else {
      laneId = session.laneId
    }
    guard !laneId.isEmpty, syncService.isLaneMachineConnected(laneId: laneId) else { return nil }
    if streams(use, laneId: laneId), let seed = stageSeed(use) {
      return DuoBoardScreen(use: use, destination: .stage(seed, laneId: laneId))
    }
    // The sheets read the chat's own lane, so another machine's tool has none.
    guard use.machineKey == nil, syncService.supportsWorkToolsState(laneId: laneId) else { return nil }
    switch use.tool {
    case "browser": return DuoBoardScreen(use: use, destination: .sheet(.browser))
    case "app-control": return DuoBoardScreen(use: use, destination: .sheet(.appControl))
    case "desktop": return DuoBoardScreen(use: use, destination: .sheet(.macDesktop))
    default: return nil
    }
  }

  private func stageSeed(_ use: SessionToolUse) -> LiveStage.Seed? {
    switch use.tool {
    case "ios-simulator": return .simulator(nil)
    case "android-emulator": return .android(nil)
    case "desktop": return .macDesktop(nil)
    case "app-control": return .appControl(nil)
    default: return nil
    }
  }

  private func streams(_ use: SessionToolUse, laneId: String) -> Bool {
    switch use.tool {
    case "ios-simulator": return syncService.supportsAppleDeviceStream(laneId: laneId)
    case "android-emulator": return syncService.supportsAndroidDevice(laneId: laneId)
    case "desktop": return syncService.supportsMacDesktopStream(laneId: laneId)
    case "app-control":
      // App Control frames reach the phone only from the focused machine.
      let machineKey = workParseRemoteLaneId(laneId)?.machineKey
      return use.machineKey == nil
        && (machineKey == nil || machineKey == syncService.focusedMachineKey)
        && syncService.supportsAppControlStream
    default: return false
    }
  }

  /// The chat's work copy on the use's machine that drives this kind of device.
  private func remoteLaneId(_ use: SessionToolUse) -> String? {
    workRemoteWorkDevices(remoteWork).first { device in
      guard device.machineKey == use.machineKey else { return false }
      switch use.tool {
      case "ios-simulator": return device.simulator
      case "android-emulator": return device.android
      case "desktop": return device.desktop
      default: return false
      }
    }
    .flatMap { syncService.registerRemoteWorkCopyLane($0) }
  }
}
