import SwiftUI

/// A desktop belongs to a computer. There is no project routing or offline
/// queue on this path, even when the person switches projects mid-session.
struct MachineDesktopHost: Hashable {
  let key: String

  /// The socket is up this instant: what a stream starts and stops by.
  @MainActor
  func connected(_ service: SyncService) -> Bool {
    if key == service.focusedMachineKey { return service.connectionState == .connected }
    return service.machineFleet?.hasLink(key) == true
  }

  /// Whether a call may go out: one made while the computer is dialed again
  /// after a return to the app waits for that dial.
  @MainActor
  private func canAsk(_ service: SyncService) -> Bool {
    if key == service.focusedMachineKey { return service.canAskForLiveRequests() }
    return service.machineFleet?.isLive(key) == true
  }

  @MainActor
  func supported(_ service: SyncService) -> Bool {
    if key == service.focusedMachineKey { return service.supportsMachineDesktop }
    return service.machineFleet?.connection(for: key)?.supportsMachineDesktop == true
  }

  @MainActor
  func call(_ operation: String, _ args: [String: Any] = [:], using service: SyncService) async throws -> Any {
    let action = "machineDesktop.\(operation)"
    // An install runs apt-get update, the packages, then a browser on the
    // computer, each allowed 10 minutes there: wait for all three.
    let installs = operation == "setup" && args["allowPrompt"] as? Bool == true
    // The Windows helper types one character at a time and waits up to 120 s.
    // Keep the input queue waiting for that call before sending the next key.
    let typing = operation == "input" && (args["call"] as? [String: Any])?["kind"] as? String == "type"
    let timeout: UInt64
    switch operation {
    case "windows": timeout = 2_000_000_000 // Close must offer Keep running even on a slow host.
    case "streamUnsubscribe": timeout = 1_500_000_000
    default: timeout = installs ? 1_860_000_000_000 : (operation == "start" || typing) ? 150_000_000_000 : 20_000_000_000
    }
    guard canAsk(service) else { throw DesktopFailure("Reconnect to this computer to continue.") }
    if key != service.focusedMachineKey {
      guard let connection = service.machineFleet?.connection(for: key) else {
        throw DesktopFailure("This computer disconnected.")
      }
      return try await connection.sendCommand(
        action: action, args: args, projectId: nil, projectRootPath: nil, timeoutNanoseconds: timeout
      )
    }
    return try await service.sendCommand(
      action: action, args: args, disconnectOnTimeout: false, timeoutNanoseconds: timeout,
      fallbackToActiveProjectScope: false, attemptedLiveFailurePolicy: .preserveForManualRetry,
      queueWhenOffline: false
    )
  }

  /// Linux only. `install: false` reports what is missing and changes
  /// nothing. `install: true` needs the person's yes first.
  @MainActor
  fileprivate func setUp(install: Bool, using service: SyncService) async throws -> MachineDesktopSetup {
    let raw = try await call("setup", ["allowPrompt": install], using: service)
    return try service.decode(raw, as: MachineDesktopSetup.self)
  }
}

private struct MachineDesktopSetup: Decodable {
  let installed: Bool
  /// The computer cannot finish alone (sudo wants a password, for example).
  let needsUser: Bool?
  let command, message: String?
  /// A report only. Absent from an older computer.
  let browserMissing: Bool?
}

private struct DesktopFailure: LocalizedError {
  let errorDescription: String?
  init(_ message: String) { errorDescription = message }
}

struct MachineDesktopTarget: Hashable {
  let host: MachineDesktopHost
  let id: String

  @MainActor
  func call(_ action: String, _ args: [String: Any] = [:], using service: SyncService) async throws -> Any {
    var payload = args
    payload["sessionId"] = id
    return try await host.call(action, payload, using: service)
  }

  @MainActor
  func subscribe(_ subscription: String, using service: SyncService) async throws -> MacDesktopStreamSubscribeResult {
    let raw = try await call("streamSubscribe", [
      "subscriptionId": subscription, "acknowledgements": true,
      "viewerLabel": MacDesktopLiveSession.defaultViewerLabel()
    ], using: service)
    return try service.decode(raw, as: MacDesktopStreamSubscribeResult.self)
  }

  @MainActor
  func unsubscribe(_ subscription: String, using service: SyncService) async {
    _ = try? await host.call("streamUnsubscribe", ["subscriptionId": subscription], using: service)
  }

  @MainActor
  func take(_ token: String, using service: SyncService) async throws {
    let raw = try await call("takeControl", [
      "controllerId": token, "controllerLabel": MacDesktopLiveSession.defaultViewerLabel()
    ], using: service)
    guard (raw as? [String: Any])?["holderIsYou"] as? Bool == true else {
      throw DesktopFailure("Another device has control.")
    }
  }

  @MainActor
  func renew(_ token: String, using service: SyncService) async throws -> Bool {
    let raw = try await call("renewLease", ["controllerId": token], using: service)
    return (raw as? [String: Any])?["holderIsYou"] as? Bool == true
  }

  @MainActor
  func release(_ token: String, using service: SyncService) async {
    _ = try? await call("returnControl", ["controllerId": token], using: service)
  }

  @MainActor
  func input(_ event: [String: Any], using service: SyncService) async throws {
    guard let kind = event["kind"] as? String, var args = event["args"] as? [String: Any] else {
      throw DesktopFailure("Unrecognized input.")
    }
    for key in ["laneId", "mode", "silent"] { args.removeValue(forKey: key) }
    _ = try await call("input", ["call": ["kind": kind, "args": args]], using: service)
  }
}

struct MachineDisplaySession: Decodable, Identifiable {
  struct Display: Decodable { let width, height: Int }
  struct Target: Decodable { let type: String; let id: Int }
  let sessionId, kind, label, state, platform: String
  let display: Display?
  let viewOnly, locked: Bool?
  var target: Target? = nil
  var id: String { sessionId }
}

struct MachineDisplayOptions: Decodable {
  struct Availability: Decodable {
    let supported: Bool
    let reason: String?
    let enabled, control, setupRequired, fitSupported: Bool?
    let targets: [String]?
    /// This computer takes a file from this phone.
    var sendFile: MachineDesktopFileLimits? = nil
  }
  let platform: String?
  let sessions: [MachineDisplaySession]
  let maxSessions: Int
  let idleTimeoutMs: Int
  let `private`, physical: Availability

  /// What the extra/temporary display action can do now.
  enum PrivateState: Equatable {
    case ready
    /// Linux can install what is missing, after the person agrees.
    case needsSetup
    /// Only a person at the computer can clear it.
    case blocked(String)
  }

  var privateState: PrivateState {
    let reason = `private`.reason?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    guard `private`.supported else {
      return .blocked(reason.isEmpty ? "Temporary displays are unavailable on this computer." : reason)
    }
    if `private`.setupRequired == true {
      // The Linux reason is written for an agent, so the row uses its own words.
      if platform == "linux" { return .needsSetup }
      return .blocked(reason.isEmpty ? "Finish setup at this computer first." : reason)
    }
    return reason.isEmpty ? .ready : .blocked(reason)
  }

  var resolutions: [String] {
    (`private`.fitSupported == true ? ["fit"] : []) + ["1080p", "1440p"]
  }

  func preferredResolution(_ pick: String? = nil) -> String {
    let choices = resolutions
    return pick.flatMap { choices.contains($0) ? $0 : nil } ?? choices[0]
  }
}

/// The space a desktop gets on this device, and the desktop size that reads
/// best in it while the trackpad is up.
struct MachineDesktopRoom: Equatable {
  /// The safe area, which is what the takeover stage lays out in.
  var size: CGSize = .zero
  /// The active fold, in the same space.
  var fold: CGRect?

  /// One point on this device shows this much of a desktop point at best:
  /// 13-point text then reads at about 10.
  private static let comfortableScale: CGFloat = 0.75

  /// Even whole points, 960...1920 by 600...1440. The size is fixed when the
  /// desktop starts, so the shape stays between 16:10 and 4:3: a taller
  /// desktop fills an upright phone but shrinks to a strip after a turn or a
  /// fold. Within that range the most readable shape wins, then the roomiest.
  var fit: (width: Int, height: Int) {
    var best = (readable: -1, area: CGFloat(0), size: CGSize(width: 960, height: 600))
    for height in stride(from: CGFloat(600), through: 720, by: 8) {
      let scale = pictureScale(CGSize(width: 960, height: height))
      let grow = min(max(scale / Self.comfortableScale, 1), 2)
      let size = CGSize(width: 960 * grow, height: height * grow)
      let readable = Int(min(scale, Self.comfortableScale) * 100)
      let area = size.width * size.height
      if (readable, area) > (best.readable, best.area) { best = (readable, area, size) }
    }
    return (Self.even(best.size.width, in: 960...1920), Self.even(best.size.height, in: 600...1440))
  }

  /// How large the stage draws a desktop of this size beside the full deck.
  /// While folded, the smaller of folded and flat.
  private func pictureScale(_ desktop: CGSize) -> CGFloat {
    let folds: [CGRect?] = fold == nil ? [nil] : [nil, fold]
    return folds.map { fold in
      let picture = MacDesktopDeckLayout.make(
        container: size, aspect: desktop.width / desktop.height, showsDeck: true,
        wantsTrackpad: true, keyboardUp: false, fold: fold
      ).picture
      return min(picture.width / desktop.width, picture.height / desktop.height)
    }.min() ?? 0
  }

  private static func even(_ value: CGFloat, in range: ClosedRange<Int>) -> Int {
    min(max(Int(value / 2) * 2, range.lowerBound), range.upperBound)
  }
}

struct MachineDisplayTargets: Decodable {
  struct Display: Decodable, Identifiable {
    let id, width, height: Int
    let name: String
    let primary: Bool
  }
  struct Window: Decodable, Identifiable {
    let id: Int
    let appName, title: String?
  }
  let displays: [Display]
  let windows: [Window]

  var mainDisplay: Display? {
    displays.first(where: \.primary) ?? displays.first
  }
}

enum MachineDesktopSetupOutcome {
  case installed
  case needsUser(MachineScreensRemedy)
  case failed(String)
}

/// Shared host calls for loading capabilities/targets, running Linux setup,
/// and starting/switching displays.
@MainActor
enum MachineDesktopOperations {
  static func runSetup(
    host: MachineDesktopHost,
    service: SyncService,
    machineTitle: String
  ) async throws -> MachineDesktopSetupOutcome {
    let result = try await host.setUp(install: true, using: service)
    guard !Task.isCancelled else { throw CancellationError() }
    guard result.installed else {
      let message = result.message ?? "Setup didn’t finish on \(machineTitle)."
      if result.needsUser == true, let command = result.command, !command.isEmpty {
        return .needsUser(MachineScreensRemedy(
          title: "Finish setup on \(machineTitle)",
          summary: message,
          steps: [
            "Run the command below on \(machineTitle).",
            "Come back here and tap Refresh."
          ],
          commands: [.init(label: "Run on this computer", command: command)]
        ))
      }
      return .failed(message)
    }
    return .installed
  }

  static func fetchCapabilities(
    host: MachineDesktopHost,
    service: SyncService
  ) async throws -> (options: MachineDisplayOptions, targets: MachineDisplayTargets?) {
    let raw = try await host.call("capabilities", using: service)
    let result = try service.decode(raw, as: MachineDisplayOptions.self)
    guard !Task.isCancelled else { throw CancellationError() }
    if result.physical.supported, result.physical.enabled == true,
       result.physical.setupRequired != true, result.physical.targets?.isEmpty == false {
      let response = try await host.call("targets", using: service)
      guard !Task.isCancelled else { throw CancellationError() }
      let decodedTargets = try service.decode(response, as: MachineDisplayTargets.self)
      return (result, decodedTargets)
    }
    return (result, nil)
  }

  static func startSession(
    host: MachineDesktopHost,
    service: SyncService,
    options: MachineDisplayOptions?,
    room: MachineDesktopRoom,
    kind: String,
    resolutionPick: String? = nil,
    source: String? = nil,
    id: Int? = nil,
    confirmedReplacement: String? = nil
  ) async throws -> MachineDisplaySession {
    if kind == "physical", let existing = options?.sessions.first(where: { $0.kind == "physical" }) {
      if let source, let id,
         existing.target?.type == source, existing.target?.id == id,
         existing.state == "running", existing.display != nil {
        return existing
      }
      guard confirmedReplacement == existing.sessionId else {
        throw DesktopFailure("The shared screen changed. Refresh and select it again.")
      }
      do {
        _ = try await host.call("stop", ["sessionId": existing.sessionId], using: service)
      } catch {
        let code = (error as NSError).userInfo["ADEErrorCode"] as? String
        if code != "MACHINE_DESKTOP_SESSION_NOT_FOUND" { throw error }
      }
      guard !Task.isCancelled else { throw CancellationError() }
    }
    var args: [String: Any] = ["kind": kind]
    if kind == "private", let options {
      let choice = options.preferredResolution(resolutionPick)
      args["resolution"] = choice
      if choice == "fit" {
        let fit = room.fit
        args["fit"] = ["width": fit.width, "height": fit.height]
      }
    }
    if let source, let id {
      args["target"] = ["type": source, "id": id] as [String: Any]
      args["viewerLabel"] = MacDesktopLiveSession.defaultViewerLabel()
    }
    let raw = try await host.call("start", args, using: service)
    guard !Task.isCancelled else { throw CancellationError() }
    let item = try service.decode(raw, as: MachineDisplaySession.self)
    guard item.state == "running", item.display != nil else {
      throw DesktopFailure("The display isn’t ready yet. Refresh to check its status.")
    }
    return item
  }
}

/// Embedded single-entry screen section for the unified per-computer page.
/// Opens the real main display (or resumes an active session, or adds on a
/// headless/non-physical host) directly into the viewer; secondary displays,
/// App window, and Add display live in the Displays selector inside the viewer.
struct MachineScreensSection: View {
  let machine: SettingsMachine
  let service: SyncService
  var viewportSize: CGSize = .zero
  var viewportFold: CGRect? = nil
  /// Incremented by the host page's pull-to-refresh or Refresh action.
  var refreshToken: Int = 0
  #if DEBUG
  var previewScenario: MachineScreensPreviewScenario? = nil
  #endif

  @State private var targets: MachineDisplayTargets?
  @State private var options: MachineDisplayOptions?
  @Environment(\.machineViewerRequest) private var machineViewerRequest
  @State private var localViewerRequest: MachineViewerRequest?
  @State private var failure: String?
  @State private var loading = false
  @State private var confirmSetup = false
  @State private var launchTask: Task<Void, Never>?
  @State private var launchGeneration: UInt64 = 0
  @State private var isPageActive = false
  @State private var starting = false
  @State private var settingUp = false
  @State private var remedy: MachineScreensRemedy?

  #if DEBUG
  private var isPreview: Bool { previewScenario != nil }
  #endif

  private var room: MachineDesktopRoom {
    let fallbackSize = viewportSize.width > 0 && viewportSize.height > 0
      ? viewportSize
      : CGSize(width: 393, height: 852)
    return MachineDesktopRoom(size: fallbackSize, fold: viewportFold)
  }

  private var effectiveHost: MachineDesktopHost? {
    if let key = machine.machineKey { return MachineDesktopHost(key: key) }
    #if DEBUG
    if previewScenario != nil { return MachineDesktopHost(key: "preview:\(machine.id)") }
    #endif
    return nil
  }

  var body: some View {
    let host = effectiveHost
    let viewerOpen = (machineViewerRequest ?? $localViewerRequest).wrappedValue != nil
    VStack(alignment: .leading, spacing: 0) {
      if let failure {
        ADEFlatInlineNotice(
          message: failure,
          tint: ADEColor.danger,
          retry: host.map { host in { Task { await load(host) } } }
        )
        .padding(.bottom, 12)
      }
      if loading && options == nil {
        ADEFlatSectionHeader("Screen")
          .padding(.bottom, 6)
        MachineScreensSkeletonRow()
      } else if let options, let host {
        let platform = MachineScreensCopy.normalizedPlatform(options, machine: machine)
        primaryScreenEntry(options, host: host, platform: platform)
      }
    }
    .tint(ADEColor.accentText)
    .onAppear { isPageActive = true }
    .onDisappear {
      isPageActive = false
      invalidatePendingLaunch()
    }
    .onChange(of: "\(machine.id)-\(effectiveHost?.key ?? "")") { _, _ in
      invalidatePendingLaunch()
    }
    // A fold can replace the original machine row behind the cover. Refresh
    // the row that's visible when the viewer closes, not the one that opened it.
    .task(id: "\(machine.id)-\(machine.machineKey ?? "")-\(refreshToken)-\(viewerOpen)") {
      guard !viewerOpen, let host = effectiveHost else { return }
      await load(host)
    }
    .sheet(item: $remedy) { item in
      MachineScreensRemedySheet(remedy: item) {
        remedy = nil
        if let host = effectiveHost {
          Task { await load(host) }
        }
      }
    }
    .fullScreenCover(item: $localViewerRequest) { request in
      request.content { localViewerRequest = nil }
    }
  }

  private func openViewer(_ item: MachineDisplaySession?, host: MachineDesktopHost) {
    let presentation = machineViewerRequest ?? $localViewerRequest
    presentation.wrappedValue = MachineViewerRequest { close in
      viewerSheet(initial: item, host: host, close: close)
    }
  }

  private func viewerSheet(
    initial: MachineDisplaySession?, host: MachineDesktopHost, close: @escaping () -> Void
  ) -> MachineDesktopViewerSheet {
    #if DEBUG
    return MachineDesktopViewerSheet(
      machine: machine, host: host, service: service, initialSession: initial,
      initialOptions: options, initialTargets: targets, room: room,
      previewScenario: previewScenario, onCloseToMachine: close
    )
    #else
    return MachineDesktopViewerSheet(
      machine: machine, host: host, service: service, initialSession: initial,
      initialOptions: options, initialTargets: targets, room: room, onCloseToMachine: close
    )
    #endif
  }

  @ViewBuilder
  private func primaryScreenEntry(
    _ options: MachineDisplayOptions,
    host: MachineDesktopHost,
    platform: SettingsMachinePlatform
  ) -> some View {
    // Keep an existing physical share intact. A temporary display can be
    // resumed from Displays without displacing the Mac's own screen here.
    let candidates = options.sessions.filter { $0.kind == "physical" || targets?.mainDisplay == nil }
    let active = candidates.filter { $0.state == "running" && $0.display != nil }
    if let running = active.first(where: { $0.kind == "physical" }) ?? active.first {
      let title = MachineScreensCopy.sessionDisplayTitle(running, platform: platform)
      let detailParts = ["Resume", title, running.viewOnly == true ? "View only" : nil].compactMap { $0 }
      MachineOpenScreenButton(
        title: "Open screen",
        symbol: running.kind == "physical" ? "display" : "rectangle.on.rectangle",
        detail: detailParts.joined(separator: " · "),
        busy: starting
      ) {
        openViewer(running, host: host)
      }
    } else if !candidates.isEmpty {
      MachineOpenScreenButton(title: "Open screen", detail: "Starting…", busy: true) {}
    } else if platform == .mac || options.physical.supported {
      if let targets {
        if let main = targets.mainDisplay {
          let detail = options.physical.control == false ? "\(main.name) · View only" : main.name
          VStack(alignment: .leading, spacing: 6) {
            MachineOpenScreenButton(
              title: "Open screen",
              symbol: "display",
              detail: detail,
              busy: starting
            ) {
              beginLaunch(host: host) { generation in
                await start(host, kind: "physical", source: "display", id: main.id, generation: generation)
              }
            }
            if options.physical.control == false {
              viewOnlyHint(options.physical.reason ?? "")
            }
          }
        } else {
          // Headless host (no physical display attached): allow adding a temporary
          // display directly when ready, or surface why it is blocked.
          headlessOrPrivateEntry(options, host: host, platform: platform, headless: true)
        }
      } else if options.privateState == .ready && options.maxSessions > 0 {
        // A Mac can offer a temporary monitor while access to its own screens
        // is off. Keep both choices in Displays and wait for an explicit pick.
        MachineOpenScreenButton(
          title: "Open screen",
          detail: options.physical.supported ? "Set up screen sharing or add a display" : "Add a temporary display",
          busy: starting
        ) {
          openViewer(nil, host: host)
        }
      } else if options.physical.supported {
        let status = MachineScreensCopy.physicalStatus(options.physical, machineName: machine.title)
        ADEFlatSectionHeader("Screen")
          .padding(.bottom, 4)
        MachineBlockedScreenRow(
          machine: machine,
          symbol: options.physical.reason?.localizedCaseInsensitiveContains("locked") == true ? "lock" : "display",
          title: "This Mac’s screens",
          line: status.line,
          actionLabel: status.actionLabel,
          accentAction: status.accentAction
        ) {
          remedy = status.remedy
        }
      } else {
        ADEFlatSectionHeader("Screen")
          .padding(.bottom, 4)
        Text("This Mac doesn’t list real screens yet. Update \(Brand.name) on it.")
          .font(.footnote)
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
          .padding(.vertical, 8)
      }
    } else {
      headlessOrPrivateEntry(options, host: host, platform: platform, headless: false)
    }
  }

  @ViewBuilder
  private func headlessOrPrivateEntry(
    _ options: MachineDisplayOptions,
    host: MachineDesktopHost,
    platform: SettingsMachinePlatform,
    headless: Bool
  ) -> some View {
    let idleMins = MachineScreensCopy.idleMinutes(options)
    switch options.privateState {
    case .ready:
      let detail: String = {
        if headless { return "No monitor attached · temporary display · closes after \(idleMins) min away" }
        switch platform {
        case .windows: return "Windows desktop · closes after \(idleMins) min away"
        case .linux: return "Virtual display · closes after \(idleMins) min away"
        case .mac, .unknown: return "Temporary display · closes after \(idleMins) min away"
        }
      }()
      MachineOpenScreenButton(
        title: "Open screen",
        symbol: "rectangle.badge.plus",
        detail: detail,
        busy: starting
      ) {
        beginLaunch(host: host) { generation in
          await start(host, kind: "private", generation: generation)
        }
      }

    case .needsSetup:
      ADEFlatSectionHeader("Screen")
        .padding(.bottom, 4)
      HStack(spacing: 12) {
        MachineChoiceLabel(
          machine: machine,
          symbol: "rectangle.badge.plus",
          title: "Set up Linux display",
          detail: "Needs desktop packages installed on this computer",
          busy: settingUp,
          busyDetail: "Installing… may take a few minutes",
          chevron: false
        )
        if !settingUp {
          Button("Set up") { confirmSetup = true }
            .buttonStyle(ADEKitButtonStyle(tone: .accent))
            .fixedSize()
            .disabled(loading)
        }
      }
      .alert(
        "Set up a display on \(machine.title)?",
        isPresented: $confirmSetup
      ) {
        Button("Set up") {
          beginLaunch(host: host) { generation in
            await setUp(host, generation: generation)
          }
        }
        Button("Cancel", role: .cancel) {}
      } message: {
        Text("\(Brand.name) will install missing Linux display packages and a browser, then open a temporary display.")
      }

    case .blocked(let reason):
      let info = MachineScreensCopy.temporaryDisplayBlocked(
        platform: platform,
        reason: reason,
        setupRequired: options.private.setupRequired == true,
        machineName: machine.title
      )
      let title: String = {
        switch platform {
        case .windows: return "Windows desktop"
        case .linux: return "Linux display"
        case .mac, .unknown: return "Display"
        }
      }()
      ADEFlatSectionHeader("Screen")
        .padding(.bottom, 4)
      MachineBlockedScreenRow(
        machine: machine,
        symbol: "rectangle.badge.plus",
        title: title,
        line: info.line,
        actionLabel: info.actionLabel,
        accentAction: info.accentAction
      ) {
        remedy = info.remedy
      }
    }
  }

  private func viewOnlyHint(_ reason: String) -> some View {
    let hintLine = reason.localizedCaseInsensitiveContains("accessibility")
      ? "View only — allow Accessibility on this Mac to control"
      : "View only — turn on control at this Mac to click or type"
    return HStack(spacing: 8) {
      Text(hintLine)
        .font(.footnote)
        .foregroundStyle(ADEColor.textSecondary)
        .fixedSize(horizontal: false, vertical: true)
      Spacer(minLength: 8)
      Button("How to allow") {
        remedy = MachineScreensCopy.physicalControlRemedy(machineName: machine.title, reason: reason)
      }
      .font(.footnote.weight(.semibold))
      .foregroundStyle(ADEColor.accentText)
      .buttonStyle(.plain)
      .frame(minHeight: 44)
    }
  }

  private func load(_ host: MachineDesktopHost) async {
    guard !loading else { return }
    failure = nil
    loading = true
    defer { loading = false }
    do {
      #if DEBUG
      if let previewScenario {
        let sample = previewScenario.fixture(for: machine)
        options = sample.options
        targets = sample.targets
        return
      }
      #endif
      let fetched = try await MachineDesktopOperations.fetchCapabilities(host: host, service: service)
      guard !Task.isCancelled else { return }
      options = fetched.options
      targets = fetched.targets
    } catch {
      guard !Task.isCancelled else { return }
      targets = nil
      failure = error.localizedDescription
    }
  }

  private func ownsLaunch(_ generation: UInt64, host: MachineDesktopHost) -> Bool {
    let viewerOpen = (machineViewerRequest ?? $localViewerRequest).wrappedValue != nil
    return !Task.isCancelled
      && isPageActive
      && !viewerOpen
      && launchGeneration == generation
      && effectiveHost == host
  }

  private func invalidatePendingLaunch() {
    launchGeneration &+= 1
    launchTask?.cancel()
    launchTask = nil
    if starting || settingUp {
      starting = false
      settingUp = false
      loading = false
    }
  }

  private func beginLaunch(
    host: MachineDesktopHost,
    operation: @escaping @MainActor (UInt64) async -> Void
  ) {
    guard isPageActive, effectiveHost == host else { return }
    #if DEBUG
    let allowWhileLoading = isPreview
    #else
    let allowWhileLoading = false
    #endif
    guard allowWhileLoading || !loading else { return }
    launchTask?.cancel()
    launchGeneration &+= 1
    let generation = launchGeneration
    launchTask = Task {
      await operation(generation)
      if launchGeneration == generation {
        launchTask = nil
      }
    }
  }

  /// Runs after the person agreed in the dialog, then opens the temporary display.
  private func setUp(_ host: MachineDesktopHost, generation: UInt64) async {
    guard ownsLaunch(generation, host: host) else { return }
    #if DEBUG
    if isPreview { return await start(host, kind: "private", generation: generation) }
    #endif
    guard !loading else { return }
    loading = true
    settingUp = true
    failure = nil
    let outcome: MachineDesktopSetupOutcome
    do {
      defer {
        if launchGeneration == generation {
          loading = false
          settingUp = false
        }
      }
      outcome = try await MachineDesktopOperations.runSetup(
        host: host, service: service, machineTitle: machine.title
      )
    } catch {
      guard ownsLaunch(generation, host: host) else { return }
      failure = error.localizedDescription
      return
    }
    guard ownsLaunch(generation, host: host) else { return }
    switch outcome {
    case .installed:
      break
    case .needsUser(let userRemedy):
      remedy = userRemedy
      return
    case .failed(let message):
      failure = message
      return
    }
    await load(host)
    guard ownsLaunch(generation, host: host), failure == nil else { return }
    guard options?.privateState == .ready else {
      failure = "Setup finished, but this computer still can’t start a display."
      return
    }
    await start(host, kind: "private", generation: generation)
  }

  private func start(
    _ host: MachineDesktopHost,
    kind: String,
    source: String? = nil,
    id: Int? = nil,
    generation: UInt64
  ) async {
    guard ownsLaunch(generation, host: host) else { return }
    #if DEBUG
    if isPreview {
      let display = targets?.displays.first { $0.id == id }
      let window = targets?.windows.first { $0.id == id }
      let item = MachineDisplaySession(
        sessionId: "preview-\(kind)-\(id ?? 0)", kind: kind,
        label: display?.name ?? window?.appName ?? "Temporary display",
        state: "running", platform: options?.platform ?? "darwin",
        display: .init(width: display?.width ?? 1440, height: display?.height ?? 900),
        viewOnly: kind == "physical" && options?.physical.control != true, locked: false,
        target: source.flatMap { src in id.map { .init(type: src, id: $0) } }
      )
      openViewer(item, host: host)
      return
    }
    #endif
    guard !loading else { return }
    loading = true
    starting = true
    failure = nil
    defer {
      if launchGeneration == generation {
        loading = false
        starting = false
      }
    }
    do {
      let item = try await MachineDesktopOperations.startSession(
        host: host, service: service, options: options, room: room,
        kind: kind, source: source, id: id
      )
      guard ownsLaunch(generation, host: host) else { return }
      openViewer(item, host: host)
    } catch {
      guard ownsLaunch(generation, host: host) else { return }
      failure = error.localizedDescription
    }
  }
}
