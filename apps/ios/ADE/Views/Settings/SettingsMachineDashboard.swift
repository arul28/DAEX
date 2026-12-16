import SwiftUI

// The parts of the machine dashboard that Settings > Machines and the Hub's
// Machines sheet share: the machine's tile and presence dot (the desktop's
// `MachineIdentity.tsx`), the connected machine's card, the Add bar, and the
// limit question.

// MARK: - State

/// Where a machine stands, before a failed action is weighed in. `presence`
/// turns it into the dot and the words' tone.
enum SettingsMachineScreenState: Equatable {
  case live, connecting, ready, asleep, offline, updating, problem
}

extension SettingsMachine {
  func screenState(busy: Bool = false, failed: Bool = false) -> SettingsMachineScreenState {
    if isLive { return .live }
    if busy || isWaking { return .connecting }
    if updating != nil { return .updating }
    if failed { return .problem }
    switch link {
    case .primary(_, let connecting):
      if connecting { return .connecting }
      return isAsleep ? .asleep : .problem
    case .connected(let state, _):
      switch state {
      case .live: return .live
      case .connecting: return .connecting
      case .offline: return isAsleep ? .asleep : .problem
      case .needsUpdate, .needsAttention: return .problem
      case .paused, .inactive: return .ready
      }
    case .available:
      if isAsleep { return .asleep }
      return online ? .ready : .offline
    }
  }

  /// A paired machine can be dialled even when it is missing from discovery.
  var canConnect: Bool { online || isPaired }

  var retrySpokenLabel: String { "Retry connecting to \(title)" }

  /// A connected-set machine the person can ask for again.
  var offersRetry: Bool {
    isConnectedSet && !isLive && (gaveUp || subtitleIsProblem || screenState() == .asleep)
  }

  var workingCount: Int { projects.reduce(0) { $0 + $1.runningCount } }
  var needsYouCount: Int { projects.reduce(0) { $0 + $1.attentionCount } }
}

// MARK: - Identity

/// What a machine runs, from what it reports (desktop `machinePlatform`):
/// the account's platform first, then its name.
enum SettingsMachinePlatform: Equatable {
  case mac, windows, linux, unknown

  init(reported: String?, name: String) {
    let value = reported?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
    if !value.isEmpty, value != "unknown" {
      // The desktop's order: "darwin" also contains "win".
      if value.range(of: "darwin|mac|osx|apple", options: .regularExpression) != nil { self = .mac; return }
      if value.contains("win") { self = .windows; return }
      if value.range(of: "linux|ubuntu|debian|fedora|arch", options: .regularExpression) != nil { self = .linux; return }
    }
    // A name only counts as a whole word, so "Edwin's PC" is not Windows.
    let lower = name.lowercased()
    if lower.range(of: "mac|\\bimac\\b|\\bapple\\b", options: .regularExpression) != nil { self = .mac; return }
    if lower.range(of: "\\bwindows\\b|\\bwin\\d*\\b", options: .regularExpression) != nil { self = .windows; return }
    if lower.range(of: "\\b(linux|ubuntu|debian|fedora)\\b", options: .regularExpression) != nil { self = .linux; return }
    self = .unknown
  }

  var label: String {
    switch self {
    case .mac: return "Mac"
    case .windows: return "Windows"
    case .linux: return "Linux"
    case .unknown: return "Computer"
    }
  }
}

/// The shape of the computer (desktop `machineFormFactor`): the name splits
/// Mac desktops apart, then a battery means a laptop.
enum SettingsMachineFormFactor: Equatable {
  case laptop, box, allInOne, desktop

  init(name: String, hasBattery: Bool?, symbol: String) {
    func has(_ pattern: String) -> Bool { name.range(of: pattern, options: [.regularExpression, .caseInsensitive]) != nil }
    if !has("macbook"), has("mac\\s*studio|mac\\s*mini|mac\\s*pro\\b") { self = .box; return }
    if has("\\bimac\\b") { self = .allInOne; return }
    if has("macbook|laptop|notebook|thinkpad|surface\\s*laptop") { self = .laptop; return }
    if let hasBattery { self = hasBattery ? .laptop : .desktop; return }
    self = symbol.contains("laptop") ? .laptop : .desktop
  }

  var label: String {
    switch self {
    case .laptop: return "laptop"
    case .allInOne: return "all-in-one"
    case .box, .desktop: return "desktop"
    }
  }
}

extension SettingsMachine {
  var platform: SettingsMachinePlatform {
    SettingsMachinePlatform(reported: platformHint ?? account?.platform, name: title)
  }

  var formFactor: SettingsMachineFormFactor {
    let battery: Bool? = account?.power.map { $0.batteryPercent != nil }
      ?? (detail?.localizedCaseInsensitiveContains("battery") == true ? true : nil)
    return SettingsMachineFormFactor(name: title, hasBattery: battery, symbol: symbol)
  }

  /// The key the machine's color comes from: the account's machine key, as
  /// the desktop's account rows use, so one computer wears one color on the
  /// laptop, the desktop and the phone.
  var colorKey: String { account?.machineKey ?? machineKey ?? id }

  /// "Mac laptop", "Windows desktop", for VoiceOver.
  var kindLabel: String { "\(platform.label) \(formFactor.label)" }

  /// The install line, unless it is the plain stable install: "DAEX" under
  /// every name in the DAEX app said nothing.
  var shownInstall: String? {
    guard let install, install != AccountMachineInstallChannel.stable.displayName else { return nil }
    return install
  }

  /// The install in a word or two, for the tag beside a duplicate name:
  /// "Beta" or "Alpha" for a channel (the brand is the app you are in), and
  /// a home folder's own name for a dev install ("~/.ade-dev-first-run" →
  /// "dev-first-run"). Short enough that it never needs truncating.
  var installTag: String? {
    guard let install = shownInstall else { return nil }
    if installIsPath {
      var base = (install as NSString).lastPathComponent
      while base.hasPrefix(".") { base.removeFirst() }
      for prefix in ["ade-", "daex-"] where base.lowercased().hasPrefix(prefix) && base.count > prefix.count {
        base = String(base.dropFirst(prefix.count))
        break
      }
      return base.isEmpty ? install : base
    }
    for brand in [Brand.name, Brand.formerName] where install.hasPrefix("\(brand) ") {
      return String(install.dropFirst(brand.count + 1))
    }
    return install
  }
}

/// A machine's color, legible on the page: the desktop's hue in dark mode,
/// a deeper shade of it on the light page (lime and amber are too faint on
/// white), deeper still with Increase Contrast.
func settingsMachineInk(_ key: String, scheme: ColorScheme, contrast: ColorSchemeContrast) -> Color {
  let hex = settingsMachineColors[Int(settingsMachineColorHash(key) % UInt32(settingsMachineColors.count))]
  let deepen: Double = scheme == .dark ? 0 : (contrast == .increased ? 0.45 : 0.3)
  let lift: Double = scheme == .dark && contrast == .increased ? 0.2 : 0
  func channel(_ shift: UInt32) -> Double {
    let value = Double((hex >> shift) & 0xFF) / 255
    return value * (1 - deepen) + (1 - value) * lift
  }
  return Color(red: channel(16), green: channel(8), blue: channel(0))
}

/// The computer as a thin outline in the desktop's 24-unit grid
/// (`DeviceGlyph`). `faint` draws only the lines the desktop draws at half
/// strength.
private struct SettingsMachineDeviceOutline: Shape {
  let formFactor: SettingsMachineFormFactor
  var faint = false

  func path(in rect: CGRect) -> Path {
    let unit = min(rect.width, rect.height) / 24
    func point(_ x: CGFloat, _ y: CGFloat) -> CGPoint { CGPoint(x: rect.minX + x * unit, y: rect.minY + y * unit) }
    func box(_ x: CGFloat, _ y: CGFloat, _ w: CGFloat, _ h: CGFloat, _ r: CGFloat) -> Path {
      Path(roundedRect: CGRect(origin: point(x, y), size: CGSize(width: w * unit, height: h * unit)), cornerRadius: r * unit, style: .continuous)
    }
    var path = Path()
    func line(_ points: [(CGFloat, CGFloat)]) {
      path.addLines(points.map { point($0.0, $0.1) })
    }
    switch (formFactor, faint) {
    case (.laptop, false):
      path.addPath(box(4.5, 5, 15, 11, 1.5))
      line([(2.5, 19), (21.5, 19)])
    case (.box, false):
      path.addPath(box(3.5, 8, 17, 11, 2.5))
    case (.box, true):
      line([(7.5, 21), (16.5, 21)])
    case (.allInOne, false):
      path.addPath(box(3, 3.5, 18, 13, 2))
      line([(10, 16.5), (9.5, 20.5), (14.5, 20.5), (14, 16.5)])
    case (.allInOne, true):
      line([(3, 13.5), (21, 13.5)])
    case (.desktop, false):
      path.addPath(box(3, 4, 18, 12, 1.5))
      line([(12, 16), (12, 20)])
      line([(8.5, 20), (15.5, 20)])
    case (.laptop, true), (.desktop, true):
      break
    }
    return path
  }
}

/// A platform's own mark: the Apple logo, the Windows logo or Tux, in the
/// surrounding foreground style. Nothing for an unknown platform.
struct SettingsMachinePlatformLogo: View {
  let platform: SettingsMachinePlatform
  var size: CGFloat

  var body: some View {
    Group {
      switch platform {
      case .mac: Image(systemName: "apple.logo").resizable().scaledToFit()
      case .windows: Image("WindowsLogo").renderingMode(.template).resizable().scaledToFit()
      case .linux: Image("LinuxLogo").renderingMode(.template).resizable().scaledToFit()
      case .unknown: EmptyView()
      }
    }
    .frame(width: size, height: size)
    .accessibilityHidden(true)
  }
}

/// The machine's tile, as on the desktop (`MachineAvatar`): the kind of
/// computer it is, outlined in its own color, with its platform's logo on the
/// screen, on a quiet square. The tile says which machine; the presence dot
/// beside the words says how it is. `dimmed` greys it for one that is away.
struct SettingsMachineAvatar: View {
  let colorKey: String
  let platform: SettingsMachinePlatform
  let formFactor: SettingsMachineFormFactor
  var size: CGFloat = 36
  var dimmed = false
  /// Read by VoiceOver ("Mac laptop") where no words beside the tile say the
  /// kind; nil keeps the tile silent inside a row that speaks for itself.
  var spokenKind: String?
  @Environment(\.colorScheme) private var scheme
  @Environment(\.colorSchemeContrast) private var contrast

  init(machine: SettingsMachine, size: CGFloat = 36, dimmed: Bool = false, speaksKind: Bool = false) {
    colorKey = machine.colorKey
    platform = machine.platform
    formFactor = machine.formFactor
    self.size = size
    self.dimmed = dimmed
    spokenKind = speaksKind ? machine.kindLabel : nil
  }

  var body: some View {
    let tile = RoundedRectangle(cornerRadius: size * 0.26, style: .continuous)
    let ink = dimmed ? ADEColor.textMuted : settingsMachineInk(colorKey, scheme: scheme, contrast: contrast)
    let drawing = size * 0.8
    let unit = drawing / 24
    let stroke = StrokeStyle(lineWidth: max(1, 1.5 * unit), lineCap: .round, lineJoin: .round)
    ZStack {
      tile.fill(ADEColor.textPrimary.opacity(0.04))
      tile.strokeBorder(ADEKit.edge, lineWidth: 1)
      ZStack(alignment: .topLeading) {
        SettingsMachineDeviceOutline(formFactor: formFactor).stroke(ink, style: stroke)
        SettingsMachineDeviceOutline(formFactor: formFactor, faint: true).stroke(ink.opacity(0.5), style: stroke)
        let face = logoFace
        SettingsMachinePlatformLogo(platform: platform, size: (face.logo * unit).rounded())
          .foregroundStyle(ink)
          .position(x: face.x * unit, y: face.y * unit)
      }
      .frame(width: drawing, height: drawing)
    }
    .frame(width: size, height: size)
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(spokenKind ?? "")
    .accessibilityAddTraits(.isImage)
    .accessibilityHidden(spokenKind == nil)
  }

  /// Where the logo sits on the screen (or face), and how big, in the grid.
  private var logoFace: (x: CGFloat, y: CGFloat, logo: CGFloat) {
    switch formFactor {
    case .laptop: return (12, 10.5, 7.5)
    case .box: return (12, 13.5, 6.5)
    case .allInOne: return (12, 9, 7)
    case .desktop: return (12, 10, 8)
    }
  }
}

// MARK: - Presence

/// How a machine is, in one of six states the dot and the words share
/// (desktop `PresenceDot`, plus the phone's own live and problem cases).
enum SettingsMachinePresence: Equatable {
  /// Connected to this phone.
  case live
  /// Online and one tap from connecting.
  case online
  /// Connecting, waking or updating.
  case busy
  /// Asleep, offline or not seen lately.
  case away
  /// Connected set, but the link is in trouble or needs the person.
  case trouble
  /// The last action on it failed.
  case failed

}

extension SettingsMachine {
  func presence(busy: Bool = false, failed: Bool = false) -> SettingsMachinePresence {
    if failed && !isLive { return .failed }
    switch screenState(busy: busy) {
    case .live: return .live
    case .connecting, .updating: return .busy
    case .ready: return .online
    case .asleep, .offline: return .away
    case .problem:
      // A computer that is simply off is away, also in the connected set:
      // Retry beside it is the whole message. Trouble is kept for a link
      // that needs the person (an update, a refusal).
      switch link {
      case .primary: return .away
      case .connected(.offline, _): return .away
      default: return .trouble
      }
    }
  }
}

/// The status dot before a machine's state words. Live has a soft halo,
/// online is a plain dot, away is a hollow ring, and busy breathes unless
/// Reduce Motion is on.
struct SettingsMachinePresenceDot: View {
  let presence: SettingsMachinePresence
  var size: CGFloat = 7
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var breathing = false

  var body: some View {
    Group {
      switch presence {
      case .live:
        Circle().fill(ADEColor.success)
          .background(Circle().fill(ADEColor.success.opacity(0.2)).padding(-2.5))
      case .online:
        Circle().fill(ADEColor.success)
      case .busy:
        Circle().fill(ADEColor.accent)
          .opacity(breathing ? 0.35 : 1)
          .onAppear {
            guard !reduceMotion else { return }
            withAnimation(.easeInOut(duration: 0.9).repeatForever(autoreverses: true)) { breathing = true }
          }
      case .away:
        Circle().strokeBorder(ADEColor.textMuted, lineWidth: 1.5)
      case .trouble:
        Circle().fill(ADEColor.warning)
      case .failed:
        Circle().fill(ADEColor.danger)
      }
    }
    .frame(width: size, height: size)
    .padding(2.5)
    .accessibilityHidden(true)
  }
}

// MARK: - Activity

/// What runs on a live machine now. Nothing when it is quiet and has no projects.
struct SettingsMachineActivityLine: View {
  let machine: SettingsMachine

  var body: some View {
    if machine.isLive, !machine.projects.isEmpty {
      ViewThatFits(in: .horizontal) {
        HStack(spacing: 14) { facts }
        VStack(alignment: .leading, spacing: 4) { facts }
      }
      .font(.footnote)
      .accessibilityElement(children: .combine)
    }
  }

  @ViewBuilder
  private var facts: some View {
    let working = machine.workingCount
    let needsYou = machine.needsYouCount
    if needsYou > 0 {
      fact("\(needsYou) \(needsYou == 1 ? "needs" : "need") you", "hand.raised.fill", ADEColor.warningText)
    }
    if working > 0 {
      fact("\(working) working", "circle.dotted", ADEColor.textSecondary, icon: ADEColor.workingText)
    }
    let projects = machine.projects.count
    fact("\(projects) project\(projects == 1 ? "" : "s")", "folder", ADEColor.textSecondary)
  }

  private func fact(_ text: String, _ symbol: String, _ color: Color, icon: Color? = nil) -> some View {
    HStack(spacing: 5) {
      Image(systemName: symbol).imageScale(.small).foregroundStyle(icon ?? color).accessibilityHidden(true)
      Text(text).lineLimit(1).foregroundStyle(color)
    }
    .fixedSize()
  }
}

// MARK: - Connected machine

/// A machine in the connected set, as one row of the Connected group. The
/// main computer leads with its activity and one wide action (Open a screen,
/// or Retry); every other one is a compact row with the same action as a
/// round button. Disconnect is always one step back, in the row's menu.
struct SettingsMachineCard<Destination: View>: View {
  let machine: SettingsMachine
  let prominent: Bool
  var busy = false
  var error: SettingsMachineError?
  var updateOrigin: String?
  /// Opens the machine's lane screens; nil where it has none to open.
  var onOpenScreens: (() -> Void)?
  /// Which screens it can open ("Desktop, iOS"), under Open a screen.
  var screensSummary: String?
  let onDisconnect: () -> Void
  let onRetry: () -> Void
  @ViewBuilder let destination: () -> Destination
  @ObservedObject private var updates = MachineUpdateStore.shared
  @Environment(\.dynamicTypeSize) private var typeSize
  @ScaledMetric(relativeTo: .body) private var leadAvatar: CGFloat = 46
  @ScaledMetric(relativeTo: .body) private var rowAvatar: CGFloat = SettingsMachineRow.iconSize

  private var needsRetry: Bool {
    !busy && (machine.offersRetry || (!machine.isLive && error != nil))
  }

  private var showsUpdate: Bool {
    updateOrigin != nil && (updates.isBusy(machine) || updates.target(for: machine) != nil)
  }

  private var avatarSize: CGFloat { min(prominent ? leadAvatar : rowAvatar, 64) }

  /// The main computer's wide action, when it has one to offer.
  private var hasLeadAction: Bool { busy || needsRetry || onOpenScreens != nil }

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      if prominent {
        if hasLeadAction {
          identityLink
        } else {
          HStack(spacing: 8) {
            identityLink
            moreMenu(side: 44)
          }
        }
        if machine.isLive, !machine.projects.isEmpty {
          SettingsMachineActivityLine(machine: machine)
            .padding(.leading, typeSize.isAccessibilitySize ? 0 : avatarSize + 12)
        }
        if showsUpdate { updateLine }
        if hasLeadAction { leadActions }
      } else {
        let layout = typeSize.isAccessibilitySize
          ? AnyLayout(VStackLayout(alignment: .leading, spacing: 10))
          : AnyLayout(HStackLayout(spacing: 8))
        layout {
          identityLink
          HStack(spacing: 8) { compactActions }
        }
        if showsUpdate { updateLine }
      }
    }
    .padding(.horizontal, ADEKit.inset)
    .padding(.vertical, prominent ? 14 : 10)
    .frame(maxWidth: .infinity, alignment: .leading)
  }

  private var identityLink: some View {
    NavigationLink(destination: destination) {
      HStack(spacing: 12) {
        SettingsMachineAvatar(
          machine: machine,
          size: avatarSize,
          dimmed: machine.presence(busy: busy, failed: error != nil) == .away
        )
        VStack(alignment: .leading, spacing: 3) {
          SettingsMachineTitleLine(machine: machine, font: prominent ? .headline : .subheadline.weight(.semibold))
          SettingsMachineStateLine(machine: machine, busy: busy, error: error)
        }
        .layoutPriority(1)
        Spacer(minLength: 4)
        if prominent { ADESettingsChevron() }
      }
      .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityHint("Shows this computer's details.")
    .accessibilityAction(named: "Disconnect", onDisconnect)
  }

  @ViewBuilder
  private var updateLine: some View {
    if let updateOrigin {
      HStack(spacing: 8) {
        if let target = updates.target(for: machine), !updates.isBusy(machine) {
          Text("\(Brand.name) \(target.targetVersion) is ready")
            .font(.footnote)
            .foregroundStyle(ADEColor.textSecondary)
        }
        Spacer(minLength: 0)
        SettingsMachineUpdateControl(machine: machine, origin: updateOrigin)
          .frame(minHeight: 44)
      }
    }
  }

  /// One wide action and the menu beside it, the same height.
  @ViewBuilder
  private var leadActions: some View {
    if busy {
      ProgressView()
        .frame(maxWidth: .infinity, minHeight: SettingsMachinePrimaryButton.minHeight)
    } else {
      HStack(spacing: 10) {
        if needsRetry {
          SettingsMachinePrimaryButton(title: "Retry", symbol: "arrow.clockwise", action: onRetry)
            .accessibilityLabel(machine.retrySpokenLabel)
        } else if let onOpenScreens {
          SettingsMachinePrimaryButton(title: "Open a screen", symbol: "display", detail: screensSummary, action: onOpenScreens)
            .accessibilityHint("Shows the lane screens on \(machine.title).")
        }
        moreMenu(side: SettingsMachinePrimaryButton.minHeight, square: true)
      }
    }
  }

  @ViewBuilder
  private var compactActions: some View {
    if busy {
      ProgressView().frame(width: 44, height: 44)
    } else {
      if needsRetry {
        Button("Retry", action: onRetry)
          .buttonStyle(ADEKitButtonStyle())
          .fixedSize()
          .accessibilityLabel(machine.retrySpokenLabel)
      } else if let onOpenScreens {
        Button(action: onOpenScreens) {
          Image(systemName: "display")
            .font(.system(size: 16, weight: .semibold))
            .foregroundStyle(ADEColor.accentText)
            .frame(width: 44, height: 44)
            .background(ADEColor.accent.opacity(0.13), in: Circle())
            .contentShape(Circle())
        }
        .buttonStyle(ADEPressableCardStyle())
        .accessibilityLabel("Open a screen on \(machine.title)")
      }
      moreMenu(side: 44)
    }
  }

  private func moreMenu(side: CGFloat, square: Bool = false) -> some View {
    ADEMenu {
      Button(action: onDisconnect) { Label("Disconnect", systemImage: "xmark.circle") }
    } label: {
      Image(systemName: "ellipsis")
        .font(.system(size: 16, weight: .semibold))
        .foregroundStyle(ADEColor.textSecondary)
        .frame(width: side, height: side)
        .background(ADEKit.track, in: square ? AnyShape(RoundedRectangle(cornerRadius: 14, style: .continuous)) : AnyShape(Circle()))
        .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityLabel("More for \(machine.title)")
  }
}

/// The one action a machine leads with: a filled tile in the accent, its
/// glyph in a light disc, and an optional line saying what it opens. Taller
/// than a pill so it reads as the thing to do here, not one choice of two.
struct SettingsMachinePrimaryButton: View {
  static let minHeight: CGFloat = 54

  let title: String
  let symbol: String
  var detail: String?
  let action: () -> Void

  var body: some View {
    let shape = RoundedRectangle(cornerRadius: 14, style: .continuous)
    Button(action: action) {
      HStack(spacing: 12) {
        Image(systemName: symbol)
          .font(.body.weight(.semibold))
          .frame(width: 32, height: 32)
          .background(Color.white.opacity(0.2), in: Circle())
          .accessibilityHidden(true)
        VStack(alignment: .leading, spacing: 1) {
          Text(title)
            .font(.body.weight(.semibold))
          if let detail {
            Text(detail)
              .font(.caption)
              .foregroundStyle(Color.white.opacity(0.86))
          }
        }
        .lineLimit(2)
        .multilineTextAlignment(.leading)
        Spacer(minLength: 0)
      }
      .foregroundStyle(Color.white)
      .padding(.horizontal, 11)
      .padding(.vertical, 8)
      .frame(maxWidth: .infinity, minHeight: Self.minHeight, alignment: .leading)
      .background(ADEColor.accent, in: shape)
      .contentShape(shape)
    }
    .buttonStyle(ADEPressableCardStyle())
  }
}

// MARK: - Add a computer

/// The ways to add a computer, in one button at the bottom of the page.
struct SettingsMachineAddBar: View {
  let snapshot: SettingsPairingSnapshot
  @Binding var presentedSheet: SettingsPairSheetRoute?

  private var nearbyTitle: String {
    let count = snapshot.discoveredHostCount
    return count > 0 ? "Find a nearby computer (\(count) found)" : "Find a nearby computer"
  }

  var body: some View {
    ADEMenu {
      Button { presentedSheet = .ssh } label: { Label("Set up with SSH", systemImage: "terminal") }
      Button { presentedSheet = .discover } label: { Label(nearbyTitle, systemImage: "wifi") }
      Button { presentedSheet = .scan } label: { Label("Scan a pairing code", systemImage: "qrcode.viewfinder") }
    } label: {
      SettingsMachineBarLabel(title: "Add a computer", symbol: "plus")
    }
    .buttonStyle(.plain)
    .padding(.horizontal, 16)
    .padding(.vertical, 8)
    .frame(maxWidth: .infinity)
  }
}

/// The bottom bar's glass capsule, the same in Settings and on the Hub.
struct SettingsMachineBarLabel: View {
  let title: String
  let symbol: String

  var body: some View {
    Label(title, systemImage: symbol)
      .font(.body.weight(.semibold))
      .foregroundStyle(ADEColor.textPrimary)
      .padding(.horizontal, 22)
      .frame(minHeight: 50)
      .contentShape(Capsule())
      .glassEffect(.regular.interactive(), in: .capsule)
  }
}

// MARK: - Live limit

private struct SettingsMachineLimitDialog: ViewModifier {
  @ObservedObject var controller: SettingsMachineController

  func body(content: Content) -> some View {
    content.confirmationDialog(
      controller.limitPrompt.map { "Connect \($0.target.name)?" } ?? "",
      isPresented: Binding(
        get: { controller.limitPrompt != nil },
        set: { if !$0 { controller.limitPrompt = nil } }
      ),
      titleVisibility: .visible,
      presenting: controller.limitPrompt
    ) { prompt in
      ForEach(prompt.candidates, id: \.key) { candidate in
        Button("Disconnect \(candidate.name)") {
          controller.resolveLimit(disconnecting: candidate.key, then: prompt.target)
        }
      }
      Button("Cancel", role: .cancel) {}
    } message: { _ in
      Text("The phone keeps \(MachineFleet.liveMachineLimit) computers live at a time. Pick one to disconnect.")
    }
  }
}

extension View {
  /// Asks which computer to disconnect when one more does not fit.
  func settingsMachineLimitDialog(_ controller: SettingsMachineController) -> some View {
    modifier(SettingsMachineLimitDialog(controller: controller))
  }
}

struct SettingsMachineSearch: View {
  @Binding var query: String

  static func matches(_ machines: [SettingsMachine], term: String) -> [SettingsMachine] {
    term.isEmpty ? machines : machines.filter { machine in
      machine.name.localizedCaseInsensitiveContains(term)
        || machine.title.localizedCaseInsensitiveContains(term)
        || machine.install?.localizedCaseInsensitiveContains(term) == true
        || machine.projects.contains { $0.displayName.localizedCaseInsensitiveContains(term) }
    }
  }

  var body: some View {
    HStack {
      Image(systemName: "magnifyingglass").foregroundStyle(ADEColor.textSecondary).accessibilityHidden(true)
      TextField("Find a computer or project", text: $query)
        .autocorrectionDisabled()
        .textInputAutocapitalization(.never)
      if !query.isEmpty {
        Button { query = "" } label: {
          Image(systemName: "xmark.circle.fill")
            .foregroundStyle(ADEColor.textSecondary)
            .frame(width: 44, height: 44)
        }
        .accessibilityLabel("Clear search")
      }
    }
    .padding(.leading, 12)
    .frame(minHeight: 44)
    .background(ADEKit.track, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
  }
}
