import Combine
import SwiftUI
import UIKit

/// Verified layout state for the Phone / Desktop responsive viewport toggle.
enum WorkToolsBrowserViewportState: Equatable {
  /// Steady state before a switch or when no viewport request is active.
  case idle
  /// Waiting for the host to apply the requested layout and deliver a fresh frame.
  case applying(isPhone: Bool)
  /// Host confirmed `viewportApplied == true` for the requested layout.
  case applied(isPhone: Bool)
  /// Host or access/agent policy prevented the layout switch, with an actionable reason.
  case blocked(String)
}

/// Where the live browser is drawn: on the live stage, or inside the tools drawer.
struct WorkToolsBrowserStageHost: Equatable {
  var chatSessionId: String?
  var presentation: LiveStagePresentation = .fullScreen
  /// What the orb keeps clear of; nil reads the view's own safe area.
  var chromeInsets: EdgeInsets?
}

/// What stands in the page's place while there is no picture of it.
struct WorkToolsBrowserStandIn {
  enum Action {
    /// Opens the tabs and dev servers.
    case tabs
    /// Loads the failed page again, taking over first when needed.
    case reload
    case reconnect
  }

  var title: String
  var detail: String?
  var busy = false
  var action: (kind: Action, title: String, symbol: String)?
}

/// The live view of one desktop browser tab: the page edge to edge, the
/// floating orb over it, and nothing else (`LiveSurfaceStage`).
///
/// `WorkToolsSheet` owns the tab's state, the agent handoff and the page
/// layout; this view draws the page and turns fingers and the orb into acts.
/// Live video carries them on its own socket (`LiveSurfaceModel`). For a
/// computer without it, `still` is the newest picture and each act is a
/// `WorkToolsBrowserTabInputEvent`.
struct WorkToolsBrowserLiveCard: View {
  let host: WorkToolsBrowserStageHost
  @ObservedObject var surface: LiveSurfaceModel
  /// An older computer's newest picture of the tab, or a fixture's.
  let still: UIImage?
  let standIn: WorkToolsBrowserStandIn?
  let laneId: String
  let title: String?
  let url: String?
  let machineName: String
  let isLoading: Bool
  /// The host lets this phone send input and request remote viewport changes.
  let canControl: Bool
  let inControl: Bool
  /// True while an agent takeover / hand-back request is in flight.
  let controlBusy: Bool
  /// Taking over paused an agent: control goes back to it, not just away.
  let pausedAgent: Bool
  /// An agent is driving this tab now.
  let agentBrowsing: Bool
  /// Why the agent waits for the person (a sign-in), if it does.
  let handoffReason: String?
  /// Routes Take over / Stop control through the sheet, so an agent's handoff
  /// is verified first. The second value reloads the page once in control.
  let setControl: (Bool, Bool) -> Void
  let send: (WorkToolsBrowserTabInputEvent) -> Void
  /// Phone layout on (`true`) or Desktop (`false`). Nil: the host has one layout.
  let phoneSize: Bool?
  let viewportState: WorkToolsBrowserViewportState
  let selectViewport: (Bool) -> Void
  /// Transient control or input notice.
  let notice: String?
  /// The person read the notices in the open menu.
  let clearNotices: () -> Void
  let navigation: WorkToolsBrowserTabFrame.Navigation?
  let tabCount: Int
  let devServerCount: Int
  let openTabs: () -> Void
  let reconnect: () -> Void
  /// Moves the browser from the drawer to the live stage. Nil on the stage.
  var openStage: (() -> Void)?
  let onPageSize: (CGSize) -> Void
  let onClose: () -> Void

  @Environment(\.liveStageContext) private var stageContext
  @Environment(\.liveStageHidesStatusBar) private var hidesStatusBar
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.duoLayout) private var duo
  @ObservedObject private var turns = LiveStageTurns.shared
  @AppStorage("ade.appleViewer.showsSpeed") private var showsSpeed = false
  @State private var menuOpen = liveSurfacePreviewOpensMenu
  @State private var keyboardOn = false
  @State private var zoom = MacDesktopZoom.identity
  @State private var stageSize = CGSize.zero
  @State private var hint: String?
  @State private var hintTask: Task<Void, Never>?
  @State private var address = ""
  @State private var editingAddress = false

  private var isFullScreen: Bool { host.presentation.isFullScreen }
  private var turnKey: String { LiveStageTurns.key("browser", context: stageContext, layout: duo) }
  private var turned: Bool { turns.isTurned(turnKey) }

  private var pictureAspect: CGFloat? {
    guard standIn == nil else { return nil }
    if surface.showsLive { return surface.aspect }
    guard let size = still?.size, size.width > 0, size.height > 0 else { return nil }
    return size.width / size.height
  }

  var body: some View {
    LiveSurfaceStage(
      presentation: host.presentation,
      chromeInsets: host.chromeInsets,
      aspect: pictureAspect,
      turned: turned,
      rules: LiveSurfaceTouchRules(
        controlling: inControl, canDrag: surface.showsLive, liveDrag: surface.showsLive
      ),
      noun: "page",
      hint: hint,
      speedStore: showsSpeed && surface.showsLive ? surface.speedStore : nil,
      badge: needsAttention,
      loading: isLoading,
      clearsTop: true,
      zoom: $zoom,
      menuOpen: $menuOpen,
      keyboardOn: $keyboardOn,
      keys: LiveSurfaceKeys(text: type, key: press),
      act: perform,
      onTakeOver: takeOver,
      onStopControl: stopControl,
      onStageSize: { size in
        stageSize = size
        onPageSize(size)
      },
      picture: { picture },
      placeholder: { placeholder },
      panel: { orbMenuPanel }
    )
    .statusBarHidden(hidesStatusBar || isFullScreen)
    .alert("Open address", isPresented: $editingAddress) {
      TextField("https://", text: $address)
        .keyboardType(.URL)
        .textInputAutocapitalization(.never)
        .autocorrectionDisabled()
      Button("Cancel", role: .cancel) { address = "" }
      Button("Go") {
        if let destination, inControl { send(.navigate(destination)) }
        address = ""
      }.disabled(destination == nil)
    } message: {
      Text("This opens in the current tab on your computer.")
    }
    .onChange(of: inControl) { _, active in
      if active {
        flash("Tap to click. Drag to scroll.")
      } else {
        editingAddress = false
        address = ""
      }
    }
    .onChange(of: canControl) { _, allowed in
      if !allowed { setControl(false, false) }
    }
    .onChange(of: notice) { _, notice in
      if let notice, !notice.isEmpty { flash(notice, seconds: 4) }
    }
    .onChange(of: viewportState) { _, state in
      switch state {
      case .blocked(let reason): flash(reason, seconds: 4)
      case .applying(let isPhone): flash("Switching to the \(isPhone ? "phone" : "desktop") layout…")
      case .applied, .idle: break
      }
    }
    .onChange(of: handoffReason, initial: true) { _, reason in
      if let reason, !reason.isEmpty { flash("The agent needs you to sign in: \(reason)", seconds: 4) }
    }
    .onChange(of: menuOpen) { wasOpen, isOpen in
      if wasOpen, !isOpen { clearNotices() }
    }
    .onChange(of: host.presentation) { _, _ in menuOpen = false }
    .onDisappear { hintTask?.cancel() }
  }

  // MARK: - Picture

  @ViewBuilder
  private var picture: some View {
    if surface.showsLive {
      LiveSurfacePicture(surface: surface)
        .liveSurfaceDims(!surface.isLive)
    } else if let still {
      Image(uiImage: still)
        .resizable()
        .adeReplayMasked()
    }
  }

  private var placeholder: some View {
    let standIn = standIn ?? WorkToolsBrowserStandIn(title: "Opening \(siteLabel)…", busy: true)
    let action = standIn.action
    return DeviceStagePlaceholder(
      symbol: "globe",
      title: standIn.title,
      detail: standIn.detail,
      busy: standIn.busy || (action?.kind == .reload && controlBusy),
      actionTitle: action?.title,
      actionSymbol: action?.symbol,
      actionIdentifier: "WorkToolsBrowser.StandInAction",
      onAction: action.map { action in
        {
          switch action.kind {
          case .tabs: openTabs()
          case .reload: reload()
          case .reconnect: reconnect()
          }
        }
      },
      aspect: stageSize.height > 0 ? min(max(stageSize.width / stageSize.height, 0.46), 1.6) : 0.6
    )
  }

  // MARK: - Acts

  private func perform(_ act: LiveSurfaceAct) {
    guard inControl else { return }
    if surface.showsLive {
      surface.perform(act)
      return
    }
    switch act {
    case .tap(let point), .doubleTap(let point):
      ADEHaptics.light()
      send(.click(x: Double(point.x), y: Double(point.y)))
    case .secondaryTap:
      flash("Right-click needs a newer \(Brand.name) on the computer.")
    case .scroll(let point, let travel):
      // An older computer scrolls by the picture's own pixels, up and down only.
      let height = still.map { $0.size.height * $0.scale } ?? 0
      let deltaY = Double(-travel.height * height).rounded()
      if deltaY != 0 { send(.scroll(x: Double(point.x), y: Double(point.y), deltaY: deltaY)) }
    case .began, .drag, .dragBegan, .dragMoved, .dragEnded, .dragCancelled:
      break
    }
  }

  private func type(_ text: String) {
    guard inControl, !text.isEmpty else { return }
    if surface.showsLive { surface.type(text) } else { send(.text(text)) }
  }

  /// `name` is the key capture's.
  private func press(_ name: String, modifiers: [String]) {
    guard inControl else { return }
    if surface.showsLive {
      surface.pressCaptured(name, modifiers: modifiers)
      return
    }
    guard modifiers.allSatisfy({ $0 == "shift" }) else { return }
    if name == "space" {
      send(.text(" "))
    } else if let key = Self.legacyKeys[name] {
      send(.key(key))
    }
  }

  /// What `workTools.sendBrowserTabInput` presses, by the key capture's names.
  private static let legacyKeys: [String: String] = [
    "return": "Enter", "tab": "Tab", "backspace": "Backspace", "forwarddelete": "Delete",
    "up": "Up", "down": "Down", "left": "Left", "right": "Right",
  ]

  private func takeOver() {
    guard canControl else {
      ADEHaptics.warning()
      flash("This phone can only watch \(machineName).")
      return
    }
    setControl(true, false)
  }

  private func stopControl() {
    keyboardOn = false
    setControl(false, false)
  }

  private func reload() {
    if inControl { send(.history(.reload)) } else { setControl(true, true) }
  }

  private func paste() {
    guard let text = UIPasteboard.general.string, !text.isEmpty else {
      flash("The iPhone clipboard has no text.")
      return
    }
    let clipped = String(text.prefix(Self.maxPaste))
    type(clipped)
    if clipped.count < text.count { flash("Paste limited to the first \(clipped.count) characters.") }
  }

  private static let maxPaste = 1_000

  // MARK: - The orb

  private var siteLabel: String {
    if let url, let parts = URL(string: url), let host = parts.host, !host.isEmpty {
      return parts.port.map { "\(host):\($0)" } ?? host
    }
    return "the page"
  }

  private var orbTitle: String {
    if let title = title?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty { return title }
    return url == nil ? "Browser" : siteLabel
  }

  private var orbSubtitle: String {
    let mode = inControl ? "Controlling" : (agentWaits ? "Agent waiting" : (agentBrowsing ? "Agent browsing" : "Watching"))
    return url == nil ? "\(mode) · \(machineName)" : "\(mode) · \(siteLabel)"
  }

  private var agentWaits: Bool { handoffReason?.isEmpty == false && !inControl }
  private var blockedReason: String? {
    if case .blocked(let reason) = viewportState { return reason }
    return nil
  }
  private var needsAttention: Bool { agentWaits || notice?.isEmpty == false || blockedReason != nil }

  private var orbTone: LiveStageOrbStatusTone {
    if agentWaits { return .attention }
    if inControl { return .controlling }
    return pictureAspect == nil ? .neutral : .live
  }

  /// The lasting reason behind the badge, once the passing hint is gone.
  private var statusHint: String? {
    hint ?? notice ?? blockedReason ?? (agentWaits ? handoffReason.map { "The agent needs you to sign in: \($0)" } : nil)
  }

  private var orbHero: LiveStageOrbHero {
    if controlBusy {
      return .primary(
        title: inControl ? "Handing back…" : "Taking over…", symbol: "hand.point.up.left.fill", busy: true, action: {}
      )
    }
    if inControl {
      return .controlling(
        title: pausedAgent ? "Return to agent" : "Stop control",
        symbol: pausedAgent ? "arrow.uturn.backward" : "hand.raised.slash",
        identifier: "WorkToolsBrowser.ControlToggle",
        hint: "Your touches stop going to the page.",
        action: stopControl
      )
    }
    guard url != nil || pictureAspect != nil else { return .none }
    guard canControl else { return .notice("This phone can only watch \(machineName).") }
    return .primary(
      title: agentWaits ? "Take over · Agent waiting" : "Take over",
      symbol: agentWaits ? "hand.wave.fill" : "hand.point.up.left.fill",
      tint: agentWaits ? ADEColor.warning : ADEColor.accentBright,
      identifier: "WorkToolsBrowser.ControlToggle",
      hint: agentBrowsing ? "Pauses the agent. Your touches go to the page." : "Your touches go to the page.",
      action: takeOver
    )
  }

  private var orbTiles: [LiveStageOrbTile] {
    guard inControl else {
      var tiles = [
        LiveStageOrbTile(
          id: "tabs", title: tabCount == 1 ? "1 tab" : "\(tabCount) tabs", systemImage: "square.on.square",
          identifier: "WorkToolsBrowser.Tabs", hint: "Picks another tab or a dev server."
        ) { openTabs() },
        LiveStageOrbTile(
          id: "reload", title: "Reload", systemImage: "arrow.clockwise", dimmed: true,
          identifier: "WorkToolsBrowser.Reload", hint: "Take over to reload the page."
        ) { flash("Take over to reload the page.") },
      ]
      if let url, !url.isEmpty {
        tiles.append(LiveStageOrbTile(id: "copy", title: "Copy link", systemImage: "link") {
          UIPasteboard.general.string = url
          flash("Link copied.")
        })
      }
      if zoom.isZoomed { tiles.append(fitTile) }
      return tiles
    }
    return [
      LiveStageOrbTile(
        id: "back", title: "Back", systemImage: "chevron.left", dimmed: navigation?.back != true,
        dismissesMenu: false, identifier: "WorkToolsBrowser.Back"
      ) { if navigation?.back == true { send(.history(.back)) } },
      LiveStageOrbTile(
        id: "forward", title: "Forward", systemImage: "chevron.right", dimmed: navigation?.forward != true,
        dismissesMenu: false, identifier: "WorkToolsBrowser.Forward"
      ) { if navigation?.forward == true { send(.history(.forward)) } },
      LiveStageOrbTile(
        id: "reload", title: "Reload", systemImage: "arrow.clockwise", dimmed: navigation == nil,
        identifier: "WorkToolsBrowser.Reload"
      ) { if navigation != nil { reload() } },
      LiveStageOrbTile(
        id: "keyboard", title: "Keyboard", systemImage: "keyboard", isOn: keyboardOn,
        identifier: "WorkToolsBrowser.Keyboard", hint: "Types into the field you tapped in the page."
      ) { keyboardOn.toggle() },
    ]
  }

  private var fitTile: LiveStageOrbTile {
    LiveStageOrbTile(
      id: "fit", title: "Fit", systemImage: "arrow.down.right.and.arrow.up.left", hint: "Shows the whole page again."
    ) { resetZoom() }
  }

  private var orbMenuPanel: some View {
    LiveStageOrbMenu(
      title: orbTitle,
      subtitle: orbSubtitle,
      statusTone: orbTone,
      speedStore: surface.speedStore,
      isStreaming: surface.showsLive && surface.isLive,
      hero: orbHero,
      statusHint: statusHint,
      placementContext: stageContext,
      tiles: orbTiles,
      closeID: "WorkToolsBrowser.Close",
      onDismiss: { menuOpen = false },
      onClose: onClose
    ) {
      if inControl, navigation != nil {
        Button {
          ADEHaptics.light()
          menuOpen = false
          address = url ?? ""
          editingAddress = true
        } label: {
          LiveStageOrbRowLabel(title: "Address", systemImage: "globe", detail: siteLabel, chevron: "chevron.right")
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Edit address, \(siteLabel)")
        .accessibilityIdentifier("WorkToolsBrowser.Address")
      }
      if phoneSize != nil {
        ADEMenu {
          layoutChoices
        } label: {
          LiveStageOrbRowLabel(
            title: "Page layout",
            systemImage: phoneSize == true ? "iphone" : "desktopcomputer",
            detail: phoneSize == true ? "Phone" : "Desktop"
          )
        }
        .menuOrder(.fixed)
        .accessibilityIdentifier("WorkToolsBrowser.ViewportMenu")
      }
    } more: {
      moreMenu
    }
  }

  @ViewBuilder
  private var layoutChoices: some View {
    choice("Phone", systemImage: "iphone", on: phoneSize == true) { selectViewport(true) }
    choice("Desktop", systemImage: "desktopcomputer", on: phoneSize == false) { selectViewport(false) }
  }

  @ViewBuilder
  private var moreMenu: some View {
    Section {
      if inControl {
        Button("Paste from iPhone", systemImage: "doc.on.clipboard") {
          menuOpen = false
          paste()
        }
        .accessibilityHint("Types the iPhone's copied text into the page.")
        Button(tabCount == 1 ? "1 tab" : "\(tabCount) tabs", systemImage: "square.on.square") {
          menuOpen = false
          openTabs()
        }
        if let url, !url.isEmpty {
          Button("Copy link", systemImage: "link") {
            menuOpen = false
            UIPasteboard.general.string = url
            flash("Link copied.")
          }
        }
        if zoom.isZoomed {
          Button("Fit picture", systemImage: "arrow.down.right.and.arrow.up.left") {
            menuOpen = false
            resetZoom()
          }
        }
      }
      if devServerCount > 0 {
        Button("Dev servers (\(devServerCount))", systemImage: "server.rack") {
          menuOpen = false
          openTabs()
        }
      }
    }
    Section {
      if let openStage {
        Button("Full screen", systemImage: "arrow.up.left.and.arrow.down.right") {
          menuOpen = false
          openStage()
        }
      }
      if turnHelps {
        choice("Turn picture", systemImage: "rotate.right", on: turned) {
          withAnimation(reduceMotion ? nil : .spring(response: 0.34, dampingFraction: 0.82)) { turns.toggle(turnKey) }
        }
      }
      if surface.showsLive {
        choice("Stream speed", systemImage: "speedometer", on: showsSpeed) { showsSpeed.toggle() }
      }
      Button("Reconnect", systemImage: "arrow.clockwise") {
        menuOpen = false
        reconnect()
      }
    }
  }

  /// A page wider than an upright phone is small: turned, it fills the screen.
  private var turnHelps: Bool {
    turned || ((pictureAspect ?? 1) > 1.2 && stageSize.height > stageSize.width * 1.2)
  }

  /// A menu row with the system's own check mark.
  private func choice(_ title: String, systemImage: String, on: Bool, pick: @escaping () -> Void) -> some View {
    Toggle(isOn: Binding(get: { on }, set: { _ in pick() })) { Label(title, systemImage: systemImage) }
  }

  private func resetZoom() {
    withAnimation(reduceMotion ? nil : .spring(response: 0.32, dampingFraction: 0.86)) { zoom = .identity }
  }

  private func flash(_ text: String, seconds: Double = 2.4) {
    hint = text
    hintTask?.cancel()
    hintTask = Task { @MainActor in
      try? await Task.sleep(for: .seconds(seconds))
      guard !Task.isCancelled else { return }
      hint = nil
    }
  }

  private var destination: String? {
    let text = address.trimmingCharacters(in: .whitespacesAndNewlines)
    let local = text.range(of: #"^(localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::|/|$)"#,
                           options: [.regularExpression, .caseInsensitive]) != nil
    let candidate = text.contains("://") ? text : (local ? "http://" : "https://") + text
    guard let url = URL(string: candidate), let scheme = url.scheme?.lowercased(),
          ["http", "https"].contains(scheme), url.host?.isEmpty == false,
          url.user == nil, url.password == nil else { return nil }
    return url.absoluteString
  }
}

/// Ties the browser's live video to the sheet that shows it: what it watches,
/// the once-a-second clock, and control in both directions.
struct WorkToolsBrowserSurfaceLifecycle: ViewModifier {
  @ObservedObject var surface: LiveSurfaceModel
  /// The live stage shows the browser. Otherwise this does nothing.
  let active: Bool
  let key: String
  let inControl: Bool
  let connection: AnyPublisher<RemoteConnectionState, Never>
  let update: () -> Void
  let onControlLost: (LiveSurfaceModel.ControlLoss) -> Void

  func body(content: Content) -> some View {
    content
      .onChange(of: key, initial: true) { _, _ in if active { update() } }
      .onChange(of: inControl) { _, controls in
        guard active else { return }
        if controls {
          if surface.showsLive { surface.takeControl() }
        } else {
          surface.endControl()
        }
      }
      // The video came while an older kind of control was on.
      .onChange(of: surface.showsLive) { _, live in
        if active, live, inControl { surface.takeControl() }
      }
      .onReceive(connection.receive(on: DispatchQueue.main)) { state in
        guard active, state == .connected else { return }
        update()
        surface.connectionReturned()
      }
      .onAppear { surface.onControlLost = onControlLost }
      .task(id: active) {
        guard active else { return }
        while !Task.isCancelled {
          try? await Task.sleep(for: .seconds(1))
          guard !Task.isCancelled else { return }
          surface.tick()
        }
      }
  }
}

/// Ceiling on one live frame. These are JPEGs a few hundred KB at most; the cap
/// bounds what a malformed payload can make the phone allocate several times a
/// second.
private let workToolsLiveFrameMaxBytes = 6 * 1024 * 1024

/// Turns a `data:image/jpeg;base64,…` URL into a display-ready image. Runs off
/// the main thread and decodes directly from the UTF-8 slice without copying
/// multi-MB base64 strings.
func workToolsDecodeLiveFrame(_ dataUrl: String) -> UIImage? {
  guard dataUrl.hasPrefix("data:"), let comma = dataUrl.firstIndex(of: ",") else { return nil }
  let payload = dataUrl[dataUrl.index(after: comma)...]
  let utf8Count = payload.utf8.count
  guard ((utf8Count + 3) / 4) * 3 <= workToolsLiveFrameMaxBytes,
        let data = Data(base64Encoded: Data(payload.utf8)),
        let image = UIImage(data: data)
  else { return nil }
  return image.preparingForDisplay() ?? image
}
