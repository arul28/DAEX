import SwiftUI
import Combine

/// A desktop belongs to a computer. There is no project routing or offline
/// queue on this path, even when the person switches projects mid-session.
struct MachineDesktopHost: Hashable {
  let key: String

  @MainActor
  func connected(_ service: SyncService) -> Bool {
    if key == service.focusedMachineKey { return service.connectionState == .connected }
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
    let timeout: UInt64 = installs ? 1_860_000_000_000 : (operation == "start" || typing) ? 150_000_000_000 : 20_000_000_000
    guard connected(service) else { throw DesktopFailure("Reconnect to this computer to continue.") }
    if key != service.focusedMachineKey {
      guard let connection = service.machineFleet?.connection(for: key), connection.isLive else {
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

private struct MachineDisplaySession: Decodable, Identifiable {
  struct Display: Decodable { let width, height: Int }
  let sessionId, kind, label, state, platform: String
  let display: Display?
  let viewOnly, locked: Bool?
  var id: String { sessionId }
}

private struct MachineDisplayOptions: Decodable {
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

  /// What "New private desktop" can do now.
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
      return .blocked(reason.isEmpty ? "Private desktops are unavailable on this computer." : reason)
    }
    if `private`.setupRequired == true {
      // The Linux reason is written for an agent, so the row uses its own words.
      if platform == "linux" { return .needsSetup }
      return .blocked(reason.isEmpty ? "Finish setup at this computer first." : reason)
    }
    return reason.isEmpty ? .ready : .blocked(reason)
  }
}

/// The space a desktop gets on this device, and the desktop size that reads
/// best in it while the trackpad is up.
private struct MachineDesktopRoom: Equatable {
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

private struct MachineDisplayTargets: Decodable {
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
}

struct MachineDesktopScreen: View {
  let machine: SettingsMachine
  let service: SyncService
  #if DEBUG
  var preview = false
  @State private var sample: LiveStage.Session?
  #else
  private var preview: Bool { false }
  #endif
  @State private var targets: MachineDisplayTargets?
  @Environment(\.dismiss) private var dismiss
  @State private var options: MachineDisplayOptions?
  @State private var selected: MachineDisplaySession?
  @State private var failure: String?
  @State private var loading = false
  /// The person's own pick; nil uses the computer's default choice.
  @State private var size: String?
  @State private var room = MachineDesktopRoom()
  /// The command a person runs at the computer when setup cannot finish alone.
  @State private var setupCommand: String?
  @State private var confirmSetup = false
  @State private var setup: Task<Void, Never>?
  /// The row that shows the spinner while its desktop starts.
  @State private var starting: String?
  @State private var choosingWindow = false
  @Environment(\.dynamicTypeSize) private var typeSize
  @Environment(\.duoLayout) private var duo

  var body: some View {
    GeometryReader { proxy in
      let frame = proxy.frame(in: .global)
      screen.onChange(of: MachineDesktopRoom(
        size: proxy.size, fold: duo.fold.frame?.offsetBy(dx: -frame.minX, dy: -frame.minY)
      ), initial: true) { _, next in room = next }
    }
    // An install goes on at the computer, but nothing opens for a closed page.
    .onDisappear { setup?.cancel() }
  }

  private var screen: some View {
    NavigationStack {
      Group {
        if let key = machine.machineKey {
          let host = MachineDesktopHost(key: key)
          if let selected, let display = selected.display {
            MachineDesktopPlayer(
              target: .init(host: host, id: selected.id), name: machine.title,
              desktop: selected, display: display, fileLimits: options?.private.sendFile, service: service,
              onStopped: { self.selected = nil; options = nil }, close: { dismiss() }
            )
            .id(selected.id)
            .toolbar(.hidden, for: .navigationBar)
          } else if !preview && !host.supported(service) {
            ContentUnavailableView("Desktop unavailable", systemImage: "display",
              description: Text("Update \(Brand.name) on \(machine.title) and pair this phone again."))
              .toolbar { Button(role: .close) { dismiss() } }
          } else {
            chooser(host)
              .navigationTitle(machine.title)
              .navigationBarTitleDisplayMode(.large)
              .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button(role: .close) { dismiss() } }
                ToolbarItem(placement: .topBarTrailing) {
                  Button("Refresh", systemImage: "arrow.clockwise") { Task { await load(host) } }
                    .disabled(loading)
                }
              }
              .task { if options == nil { await load(host) } }
          }
        } else {
          ContentUnavailableView("Pair this computer first", systemImage: "desktopcomputer")
            .toolbar { Button(role: .close) { dismiss() } }
        }
      }
    }
    #if DEBUG
    .fullScreenCover(item: $sample) { MachineLiveScreen(session: $0) }
    #endif
  }

  private func chooser(_ host: MachineDesktopHost) -> some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 0) {
        if let failure {
          VStack(alignment: .leading, spacing: 10) {
            Text(failure).foregroundStyle(ADEColor.textPrimary).textSelection(.enabled)
            HStack(spacing: 20) {
              Button("Try again") { Task { await load(host) } }
                .disabled(loading)
              if let setupCommand {
                Button("Copy command") { UIPasteboard.general.string = setupCommand }
              }
            }
            .fontWeight(.medium)
          }
          .padding(.vertical, 16)
        }
        if let options {
          if !options.sessions.isEmpty {
            header("Resume")
            ForEach(options.sessions) { item in
              if item.id != options.sessions.first?.id { MachineChoiceDivider() }
              Button { selected = item } label: {
                MachineChoiceLabel(
                  machine: machine, symbol: item.kind == "private" ? "rectangle.on.rectangle" : "display",
                  title: item.label, detail: item.state == "running" ? nil : item.state.capitalized
                )
              }
              .disabled(item.state != "running" || item.display == nil || loading)
            }
            header("Open")
          }
          if options.sessions.contains(where: { $0.kind == "physical" }) {
            note("End the current screen share to choose a different display or window.")
          } else {
            screens(options, host)
          }
          if options.sessions.filter({ $0.kind == "private" }).count < options.maxSessions {
            if targets != nil || options.physical.supported { MachineChoiceDivider() }
            privateDesktop(options, host)
          }
        }
      }
      .buttonStyle(.plain)
      .frame(maxWidth: 640, alignment: .leading)
      .frame(maxWidth: .infinity, alignment: .leading)
      .scenePadding(.horizontal)
      .padding(.bottom, 28)
    }
    // The asset accent is too dark for text on the dark backdrop.
    .tint(ADEColor.accentText)
    .adeAtmosphericBackground(.ambient)
    .overlay { if loading && options == nil { ProgressView("Connecting…") } }
    .refreshable { await load(host) }
    .navigationDestination(isPresented: $choosingWindow) { windowList(host) }
  }

  private func header(_ title: String) -> some View {
    Text(title)
      .font(.subheadline.weight(.medium))
      .foregroundStyle(ADEColor.textSecondary)
      .accessibilityAddTraits(.isHeader)
      .padding(.top, 20)
      .padding(.bottom, 4)
  }

  private func note(_ text: String) -> some View {
    Text(text)
      .font(.callout)
      .foregroundStyle(ADEColor.textSecondary)
      .textSelection(.enabled)
      .padding(.vertical, 16)
  }

  @ViewBuilder
  private func screens(_ options: MachineDisplayOptions, _ host: MachineDesktopHost) -> some View {
    if let targets {
      ForEach(targets.displays) { screen in
        if screen.id != targets.displays.first?.id { MachineChoiceDivider() }
        Button {
          Task { await start(host, kind: "physical", source: "display", id: screen.id, row: "display-\(screen.id)") }
        } label: {
          MachineChoiceLabel(
            machine: machine, symbol: screen.primary ? nil : "display", title: screen.name,
            detail: detail(screen, among: targets.displays, viewOnly: options.physical.control == false),
            busy: starting == "display-\(screen.id)"
          )
        }
        .disabled(loading)
      }
      if !targets.windows.isEmpty {
        if !targets.displays.isEmpty { MachineChoiceDivider() }
        Button { choosingWindow = true } label: {
          MachineChoiceLabel(machine: machine, symbol: "macwindow.on.rectangle", title: "App window",
                             busy: starting == "window")
        }
        .disabled(loading)
      }
      if targets.displays.isEmpty && targets.windows.isEmpty { note("No screens to share right now.") }
    } else if options.physical.supported, let reason = options.physical.reason {
      note(reason)
    }
  }

  /// One display needs only its name. Size appears when it tells two apart.
  private func detail(_ screen: MachineDisplayTargets.Display, among all: [MachineDisplayTargets.Display],
                      viewOnly: Bool) -> String? {
    var parts: [String] = []
    if all.count > 1 { parts.append(screen.primary ? "Main display" : "\(screen.width) × \(screen.height)") }
    if viewOnly { parts.append("View only") }
    return parts.isEmpty ? nil : parts.joined(separator: ", ")
  }

  @ViewBuilder
  private func privateDesktop(_ options: MachineDisplayOptions, _ host: MachineDesktopHost) -> some View {
    let state = options.privateState
    let layout = typeSize.isAccessibilitySize
      ? AnyLayout(VStackLayout(alignment: .leading, spacing: 0)) : AnyLayout(HStackLayout(spacing: 8))
    layout {
      Button {
        if state == .needsSetup { confirmSetup = true } else {
          Task { await start(host, kind: "private", row: "private") }
        }
      } label: {
        MachineChoiceLabel(
          machine: machine, symbol: "rectangle.badge.plus",
          title: state == .needsSetup ? "Set up private desktop" : "New private desktop",
          detail: privateDetail(state, options), busy: starting == "private" || starting == "setup",
          busyDetail: starting == "setup" ? "Installing, this can take a few minutes" : "Connecting…",
          chevron: false
        )
      }
      .confirmationDialog("Set up a desktop on \(machine.title)?", isPresented: $confirmSetup,
                          titleVisibility: .visible) {
        Button("Set up") { setup = Task { await setUp(host) } }
        Button("Cancel", role: .cancel) {}
      } message: {
        Text("\(Brand.name) will install missing desktop packages and a browser, then open the desktop.")
      }
      if state == .ready || state == .needsSetup {
        Picker("Resolution", selection: Binding { resolution(options) } set: { size = $0 }) {
          ForEach(resolutions(options), id: \.self) { Text($0 == "fit" ? "Fit" : $0) }
        }
        .pickerStyle(.menu)
        .labelsHidden()
        .fixedSize()
        .frame(minHeight: 44)
      }
    }
    .disabled(loading || (state != .ready && state != .needsSetup))
  }

  private func privateDetail(_ state: MachineDisplayOptions.PrivateState, _ options: MachineDisplayOptions) -> String {
    switch state {
    case .ready: "Stops after \(max(1, options.idleTimeoutMs / 60_000)) min away"
    case .needsSetup: "Requires Linux packages"
    case .blocked(let reason): reason
    }
  }

  private func resolutions(_ options: MachineDisplayOptions) -> [String] {
    (options.private.fitSupported == true ? ["fit"] : []) + ["1080p", "1440p"]
  }

  private func resolution(_ options: MachineDisplayOptions) -> String {
    let choices = resolutions(options)
    return size.flatMap { choices.contains($0) ? $0 : nil } ?? choices[0]
  }

  private func windowList(_ host: MachineDesktopHost) -> some View {
    let windows = targets?.windows ?? []
    return ScrollView {
      LazyVStack(alignment: .leading, spacing: 0) {
        ForEach(windows) { window in
          if window.id != windows.first?.id { Divider() }
          Button {
            // Go back first, so the chooser shows the progress and any failure.
            choosingWindow = false
            Task { await start(host, kind: "physical", source: "window", id: window.id, row: "window") }
          } label: {
            VStack(alignment: .leading, spacing: 3) {
              Text(window.appName ?? "Window").font(.body.weight(.medium)).foregroundStyle(ADEColor.textPrimary)
              if let title = window.title, !title.isEmpty, title != window.appName {
                Text(title).font(.subheadline).foregroundStyle(ADEColor.textSecondary).lineLimit(2)
              }
            }
            .padding(.vertical, 10)
            .frame(maxWidth: .infinity, minHeight: 60, alignment: .leading)
            .contentShape(Rectangle())
          }
          .disabled(loading)
        }
      }
      .buttonStyle(.plain)
      .frame(maxWidth: 640, alignment: .leading)
      .frame(maxWidth: .infinity, alignment: .leading)
      .scenePadding(.horizontal)
      .padding(.bottom, 28)
    }
    .adeAtmosphericBackground(.ambient)
    .navigationTitle("App window")
    .navigationBarTitleDisplayMode(.large)
  }

  private func load(_ host: MachineDesktopHost) async {
    guard !loading else { return }
    failure = nil
    setupCommand = nil
    loading = true
    defer { loading = false }
    do {
      #if DEBUG
      if preview {
        // A Linux fixture opens on the setup row.
        let platform = machine.platformHint ?? "darwin"
        options = .init(platform: platform, sessions: [], maxSessions: 1, idleTimeoutMs: 900_000,
                        private: .init(supported: true, reason: nil, enabled: nil, control: nil,
                                       setupRequired: platform == "linux", fitSupported: true, targets: nil),
                        physical: .init(supported: platform == "darwin", reason: nil, enabled: true, control: true,
                                        setupRequired: false, fitSupported: nil, targets: ["display", "window"]))
        guard platform == "darwin" else { return }
        targets = .init(displays: [.init(id: 1, width: 1728, height: 1117, name: "Built-in Display", primary: true)],
                        windows: [.init(id: 2, appName: "Safari", title: "Dashboard")])
        return
      }
      #endif
      let raw = try await host.call("capabilities", using: service)
      let result = try service.decode(raw, as: MachineDisplayOptions.self)
      guard !Task.isCancelled else { return }
      // Show both answers together, so the rows do not move after they appear.
      defer { if !Task.isCancelled { options = result } }
      if result.physical.supported, result.physical.enabled == true,
         result.physical.setupRequired != true, result.physical.targets?.isEmpty == false {
        let response = try await host.call("targets", using: service)
        guard !Task.isCancelled else { return }
        targets = try service.decode(response, as: MachineDisplayTargets.self)
      } else {
        targets = nil
      }
    } catch {
      targets = nil
      failure = error.localizedDescription
    }
  }

  /// Runs after the person agreed in the dialog, then opens the desktop.
  private func setUp(_ host: MachineDesktopHost) async {
    #if DEBUG
    if preview { return await start(host, kind: "private", row: "private") }
    #endif
    guard !loading else { return }
    loading = true
    starting = "setup"
    failure = nil
    setupCommand = nil
    do {
      defer { loading = false; starting = nil }
      let result = try await host.setUp(install: true, using: service)
      guard result.installed else {
        failure = result.message ?? "Setup didn’t finish on \(machine.title)."
        if result.needsUser == true { setupCommand = result.command }
        return
      }
    } catch {
      failure = error.localizedDescription
      return
    }
    guard !Task.isCancelled else { return }
    await load(host)
    guard !Task.isCancelled, failure == nil else { return }
    guard options?.privateState == .ready else {
      failure = "Setup finished, but this computer still can’t open a private desktop."
      return
    }
    await start(host, kind: "private", row: "private")
  }

  private func start(_ host: MachineDesktopHost, kind: String, source: String? = nil, id: Int? = nil,
                     row: String) async {
    #if DEBUG
    if preview {
      sample = LiveStage.Session(seed: .macDesktop(nil), laneId: machine.id,
                                 chatSessionId: nil, fromPane: false, preview: .macDesktop(.watching))
      return
    }
    #endif
    guard !loading else { return }
    loading = true
    starting = row
    failure = nil
    setupCommand = nil
    defer { loading = false; starting = nil }
    do {
      var args: [String: Any] = ["kind": kind]
      if kind == "private", let options {
        let choice = resolution(options)
        args["resolution"] = choice
        if choice == "fit" {
          // Measured once, here. A fold or a turn later never resizes it.
          let fit = room.fit
          args["fit"] = ["width": fit.width, "height": fit.height]
        }
      }
      if let source, let id {
        args["target"] = ["type": source, "id": id] as [String: Any]
        args["viewerLabel"] = MacDesktopLiveSession.defaultViewerLabel()
      }
      let raw = try await host.call("start", args, using: service)
      let item = try service.decode(raw, as: MachineDisplaySession.self)
      guard item.state == "running", item.display != nil else {
        throw DesktopFailure("The display isn’t ready yet. Refresh to check its status.")
      }
      selected = item
    } catch { failure = error.localizedDescription }
  }
}

private let machineChoiceSpacing: CGFloat = 12

/// One choice on the chooser, in the same row shape as the machine picker.
private struct MachineChoiceLabel: View {
  let machine: SettingsMachine
  /// Nil draws the computer's own glyph, the one the person tapped to get here.
  let symbol: String?
  let title: String
  var detail: String?
  var busy = false
  var busyDetail = "Connecting…"
  var chevron = true
  @Environment(\.colorScheme) private var scheme
  @Environment(\.colorSchemeContrast) private var contrast
  @ScaledMetric(relativeTo: .body) private var iconSize: CGFloat = 38

  var body: some View {
    let size = min(iconSize, 54)
    HStack(spacing: machineChoiceSpacing) {
      Group {
        if let symbol {
          Image(systemName: symbol)
            .symbolRenderingMode(.monochrome)
            .font(.system(size: size * 0.55))
            .foregroundStyle(settingsMachineInk(machine.colorKey, scheme: scheme, contrast: contrast))
            .accessibilityHidden(true)
        } else {
          SettingsMachineAvatar(machine: machine, size: size)
        }
      }
      .frame(width: size, height: size)
      VStack(alignment: .leading, spacing: 3) {
        Text(title).font(.body.weight(.medium)).foregroundStyle(ADEColor.textPrimary)
        if let detail = busy ? busyDetail : detail {
          Text(detail).font(.subheadline).foregroundStyle(ADEColor.textSecondary)
        }
      }
      .fixedSize(horizontal: false, vertical: true)
      Spacer(minLength: 0)
      if busy {
        ProgressView()
      } else if chevron {
        Image(systemName: "chevron.right").font(.footnote.weight(.semibold))
          .foregroundStyle(ADEColor.textMuted).accessibilityHidden(true)
      }
    }
    .multilineTextAlignment(.leading)
    .padding(.vertical, 10)
    .frame(maxWidth: .infinity, minHeight: 66, alignment: .leading)
    .contentShape(Rectangle())
  }
}

private struct MachineChoiceDivider: View {
  @ScaledMetric(relativeTo: .body) private var iconSize: CGFloat = 38
  var body: some View { Divider().padding(.leading, min(iconSize, 54) + machineChoiceSpacing) }
}

private struct MachineDesktopPlayer: View {
  let target: MachineDesktopTarget
  let name: String
  let desktop: MachineDisplaySession
  @State private var display: MachineDisplaySession.Display
  let fileLimits: MachineDesktopFileLimits?
  let service: SyncService
  let onStopped: () -> Void
  let close: () -> Void
  @StateObject private var lease: MacDesktopControlHolder
  @StateObject private var fileSend = MachineDesktopFileSend()
  @Environment(\.scenePhase) private var phase
  @AppStorage(MacDesktopInputMode.storageKey) private var inputMode = MacDesktopInputMode.trackpad
  @ObservedObject private var publishes = SyncMenuSafePublisher.shared
  @State private var session: MacDesktopLiveSession?
  @State private var showControls = true
  @State private var playing = false
  @State private var controlAvailable = false
  @State private var locked = false
  @State private var refreshTarget: Task<Void, Never>?
  @EnvironmentObject private var fleet: MachineFleet
  @State private var confirmStop = false
  @State private var offerBrowser = false
  @State private var installing = false
  @State private var install: Task<Void, Never>?
  /// What a person runs at the computer when the install cannot finish alone.
  @State private var manual: (message: String, command: String)?
  @State private var failure: String?
  @State private var busy = false

  init(target: MachineDesktopTarget, name: String, desktop: MachineDisplaySession,
       display: MachineDisplaySession.Display, fileLimits: MachineDesktopFileLimits?, service: SyncService,
       onStopped: @escaping () -> Void, close: @escaping () -> Void) {
    self.target = target
    self.name = name
    self.desktop = desktop
    _display = State(initialValue: display)
    self.fileLimits = fileLimits
    self.service = service
    self.onStopped = onStopped
    self.close = close
    _lease = StateObject(wrappedValue: MacDesktopControlHolder(machineDesktop: target))
  }

  /// Used only to observe connectivity in the shared gesture surface. No
  /// transport call uses a lane id for a machine session.
  private var routingKey: String { workRemoteLaneId(machineKey: target.host.key, laneId: target.id) }

  private var active: Bool {
    phase == .active && (target.host.key == publishes.service.focusedMachineKey
      ? publishes.service.connectionState == .connected : fleet.isLive(target.host.key))
  }

  var body: some View {
    GeometryReader { safe in
      ZStack(alignment: .topTrailing) {
        Color.black.ignoresSafeArea()
        if let session {
          MacDesktopTakeoverStage(
            laneId: routingKey,
            display: .init(name: name, width: display.width, height: display.height,
                           mode: "virtual", origin: .init(x: 0, y: 0)),
            session: session, lease: lease,
            family: desktop.platform == "win32" ? .windows : desktop.platform == "linux" ? .linux : .mac,
            inputMode: $inputMode, cornerRadius: 0, insets: safe.safeAreaInsets,
            onTap: { showControls.toggle() }
          )
          .ignoresSafeArea(.container)
          .overlay {
            MacDesktopViewerStatusOverlay(session: session, hostError: nil) {
              Task { await session.reconnect(using: service) }
            }
          }
          .onReceive(session.$phase.removeDuplicates()) { newPhase in
            if case .ended = newPhase {
              detach()
              onStopped()
              return
            }
            playing = newPhase == .live
            if !playing {
              showControls = true
              if lease.controlling || lease.busy { release() }
            }
          }
          .onReceive(session.$pictureWidth.combineLatest(session.$pictureHeight)
            .removeDuplicates { $0.0 == $1.0 && $0.1 == $1.1 }) { width, height in
              guard desktop.kind == "physical", width != nil, height != nil else { return }
              refreshGeometry(session)
          }
        } else {
          ProgressView("Waiting for \(name)…").tint(.white)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        if showControls || lease.controlling || session == nil {
          controls.padding(10)
        }
        if let status = fileSend.status {
          MachineDesktopFileStatus(status: status, onCancel: { fileSend.cancel() },
                                   onDismiss: { fileSend.dismissStatus() })
            .frame(maxWidth: .infinity, alignment: .center)
            .padding(.top, 68)
        } else if let message = failure ?? lease.errorText ?? lease.notice {
          Button {
            failure = nil
            lease.errorText = nil
            lease.notice = nil
          } label: {
            Text(message).font(.callout).padding(12).background(.regularMaterial, in: .rect(cornerRadius: 14))
          }
          .buttonStyle(.plain)
          .foregroundStyle(.primary)
          .frame(maxWidth: .infinity, alignment: .center)
          .padding(.top, 68)
        } else if installing {
          Text("Installing a browser, this can take a few minutes").font(.callout).padding(12)
            .background(.regularMaterial, in: .rect(cornerRadius: 14))
            .frame(maxWidth: .infinity, alignment: .center)
            .padding(.top, 68)
        }
      }
    }
    .preferredColorScheme(.dark)
    .task(id: active) {
      if !active { detach(); return }
      guard session == nil else { return }
      let next = MacDesktopLiveSession(
        laneId: routingKey, subscriptionId: UUID().uuidString, viewerLabel: MacDesktopLiveSession.defaultViewerLabel(),
        hostName: name, machineDesktop: target
      )
      session = next
      service.registerMacDesktopStream(
        machineKey: target.host.key, subscriptionId: next.subscriptionId, survivesProjectSwitch: true,
        onRecord: { [weak next] in next?.consume($0) }, onEnded: { [weak next] in next?.noteEnded($0) }
      )
      await next.start(using: service)
    }
    .task(id: playing && active && desktop.kind == "physical") {
      guard playing && active && desktop.kind == "physical" else { return }
      while !Task.isCancelled {
        do { try await Task.sleep(for: .seconds(3)) } catch { return }
        guard let session, refreshTarget == nil else { continue }
        refreshGeometry(session, resize: false)
      }
    }
    .onDisappear {
      install?.cancel()
      detach()
    }
    .onChange(of: failure) { _, error in
      if error != nil { fileSend.dismissStatus() }
    }
    .onChange(of: lease.controlling) { _, controlling in
      // One message says that control ended.
      if !controlling {
        if fileSend.controlEnded() { lease.notice = nil }
        else { fileSend.dismissStatus() }
      }
    }
    .machineDesktopFileSend(fileSend, computer: name, route: { fileRoute })
    .confirmationDialog(desktop.kind == "private" ? "Stop this private desktop?" : "Stop sharing for everyone?",
                        isPresented: $confirmStop, titleVisibility: .visible) {
      Button(desktop.kind == "private" ? "Stop desktop" : "Stop sharing", role: .destructive) { perform("stop") }
    } message: {
      Text(desktop.kind == "private" ? "Apps on this display may close. Save your work first."
           : "This ends the current share on every device. To leave just this viewer, use Close.")
    }
    .confirmationDialog("Install a browser on \(name)?", isPresented: $offerBrowser, titleVisibility: .visible) {
      Button("Install browser") { installBrowser() }
    } message: {
      Text("\(name) has no browser. \(Brand.name) installs one, and any other package a desktop needs, then opens it here.")
    }
    .alert("Finish at \(name)", isPresented: Binding { manual != nil } set: { if !$0 { manual = nil } },
           presenting: manual) { manual in
      Button("Copy command") { UIPasteboard.general.string = manual.command }
      Button("OK", role: .cancel) {}
    } message: { Text($0.message) }
  }

  private var controls: some View {
    HStack(spacing: 8) {
      Button(role: .close, action: close).accessibilityLabel("Close viewer")
      if locked { Text("Mac locked").font(.callout).foregroundStyle(.white) }
      if playing && (desktop.kind == "private" || controlAvailable) {
        Button(lease.controlling ? "Stop control" : "Control") {
          if lease.controlling { release() }
          else { Task { await lease.take(laneId: routingKey, using: service) } }
        }
        .disabled(lease.busy || busy)
      }
      MachineDesktopActionsMenu(
        name: name, isPrivate: desktop.kind == "private", sending: fileSend.isSending,
        onSendFile: fileRoute == nil ? nil : { if fileRoute != nil { fileSend.pick() } },
        onOpen: { perform("open", targetName: $0) }, onStop: { confirmStop = true }
      )
      .disabled(busy)
    }
    .buttonStyle(.glass)
  }

  /// Where a file may go now: a private desktop this phone controls, on a
  /// computer that takes files. Control that ended and came back is a new route.
  private var fileRoute: MachineDesktopFileRoute? {
    guard let fileLimits, desktop.kind == "private", active, playing, lease.controlling else { return nil }
    let takenAt = lease.takenAt
    return .init(
      limits: fileLimits, controllerId: lease.token,
      call: { [target, service] in try await target.call($0, $1, using: service) },
      stillAllowed: { [lease] in lease.controlling && lease.takenAt == takenAt }
    )
  }

  /// The Linux launcher accepts these aliases directly. macOS resolves
  /// bundle identifiers and Windows uses executable names.
  private func appTarget(_ name: String) -> String {
    switch desktop.platform {
    case "darwin":
      return ["browser": "com.apple.Safari", "terminal": "com.apple.Terminal", "files": "com.apple.finder"][name] ?? name
    case "win32":
      return ["browser": "msedge.exe", "terminal": "cmd.exe", "files": "explorer.exe"][name] ?? name
    default: return name
    }
  }

  private func perform(_ action: String, targetName: String? = nil) {
    guard !busy else { return }
    busy = true
    Task {
      defer { busy = false }
      do {
        _ = try await target.call(action, targetName.map { ["target": appTarget($0)] } ?? [:], using: service)
        if action == "stop" { detach(); onStopped() }
      } catch {
        let message = error.localizedDescription
        // A Linux server often has no browser. Ask the computer, which only
        // reports here, and offer the install it would run.
        if targetName == "browser", desktop.platform == "linux",
           let report = try? await target.host.setUp(install: false, using: service),
           report.browserMissing == true, report.command != nil {
          offerBrowser = true
        } else {
          failure = message
        }
      }
    }
  }

  /// Runs after the person agreed in the dialog, then opens the browser.
  private func installBrowser() {
    guard !busy else { return }
    busy = true
    installing = true
    failure = nil
    install = Task {
      defer { busy = false; installing = false }
      do {
        let result = try await target.host.setUp(install: true, using: service)
        guard result.installed else {
          let message = result.message ?? "The browser install didn’t finish on \(name)."
          if result.needsUser == true, let command = result.command { manual = (message, command) } else { failure = message }
          return
        }
        guard !Task.isCancelled else { return }
        _ = try await target.call("open", ["target": appTarget("browser")], using: service)
      } catch {
        if !Task.isCancelled { failure = error.localizedDescription }
      }
    }
  }

  /// Encoded pixels need not be points. Suspend input until we have the
  /// host's current local coordinate space after a display or window resize.
  private func refreshGeometry(_ current: MacDesktopLiveSession, resize: Bool = true) {
    refreshTarget?.cancel()
    if resize {
      controlAvailable = false
      if lease.controlling || lease.busy { release() }
    }
    refreshTarget = Task {
      defer { if !Task.isCancelled { refreshTarget = nil } }
      do {
        let raw = try await target.call("status", using: service)
        guard !Task.isCancelled, current === session else { return }
        let info = try service.decode(raw, as: MachineDisplaySession.self)
        guard info.id == target.id, let size = info.display else { return }
        let changed = display.width != size.width || display.height != size.height
        locked = info.locked == true
        controlAvailable = info.viewOnly == false && !locked
        if (changed || !controlAvailable) && (lease.controlling || lease.busy) { release() }
        if changed { display = size }
      } catch {
        if resize, !Task.isCancelled { failure = error.localizedDescription }
      }
    }
  }

  private func release() { lease.release(laneId: routingKey, using: service) }

  private func detach() {
    refreshTarget?.cancel()
    refreshTarget = nil
    locked = false
    playing = false
    controlAvailable = false
    fileSend.controlEnded()
    release()
    session?.stop(using: service)
    session = nil
  }
}
