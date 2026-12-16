import SwiftUI

// The parts of the machine dashboard that Settings > Machines and the Hub's
// Machines sheet share: the drawn computer that shows a machine's state, the
// connected machine's card, the Add bar, and the limit question.

// MARK: - State

/// What a machine's drawn screen shows. The words beside it
/// (`SettingsMachine.subtitle`) always say the same thing.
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

/// A computer drawn in its own shape. Its screen is lit while the phone is
/// connected, faint while the computer is online, and dark otherwise.
struct SettingsMachineScreen: View {
  let symbol: String
  let state: SettingsMachineScreenState
  var size: CGFloat = 36

  private var isLaptop: Bool { symbol.contains("laptop") }

  var body: some View {
    let shape = RoundedRectangle(cornerRadius: size * 0.13, style: .continuous)
    VStack(spacing: 0) {
      shape
        .fill(fill)
        .overlay(shape.strokeBorder(edge, lineWidth: max(1, size * 0.04)))
        .overlay { mark }
        .frame(width: size * (isLaptop ? 0.82 : 1), height: size * 0.62)
      if isLaptop {
        Capsule()
          .fill(edge)
          .frame(width: size, height: max(2, size * 0.08))
          .padding(.top, 1)
      } else {
        Rectangle()
          .fill(edge)
          .frame(width: size * 0.1, height: size * 0.1)
        Capsule()
          .fill(edge)
          .frame(width: size * 0.4, height: max(2, size * 0.06))
      }
    }
    .frame(width: size, height: size)
    .accessibilityHidden(true)
  }

  private var fill: AnyShapeStyle {
    switch state {
    case .live:
      return AnyShapeStyle(LinearGradient(
        colors: [ADEColor.accentBright, ADEColor.accentDeep],
        startPoint: .topLeading,
        endPoint: .bottomTrailing
      ))
    case .ready, .connecting, .updating: return AnyShapeStyle(ADEColor.accent.opacity(0.14))
    case .problem: return AnyShapeStyle(ADEColor.warning.opacity(0.14))
    case .asleep, .offline: return AnyShapeStyle(ADEColor.recessedBackground)
    }
  }

  private var edge: Color {
    switch state {
    case .live: return ADEColor.accent
    case .ready, .connecting, .updating: return ADEColor.accent.opacity(0.55)
    case .problem: return ADEColor.warning.opacity(0.7)
    case .asleep, .offline: return ADEColor.textMuted.opacity(0.5)
    }
  }

  @ViewBuilder
  private var mark: some View {
    switch state {
    case .live, .ready, .offline: EmptyView()
    case .connecting: glyph("ellipsis", ADEColor.accentText)
    case .updating: glyph("arrow.down", ADEColor.accentText)
    case .asleep: glyph("moon.fill", ADEColor.textMuted)
    case .problem: glyph("exclamationmark", ADEColor.warningText)
    }
  }

  private func glyph(_ name: String, _ color: Color) -> some View {
    Image(systemName: name)
      .font(.system(size: size * 0.28, weight: .bold))
      .foregroundStyle(color)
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
      fact("\(working) working", "circle.dotted", ADEColor.workingText)
    }
    let projects = machine.projects.count
    fact("\(projects) project\(projects == 1 ? "" : "s")", "folder", ADEColor.textSecondary)
  }

  private func fact(_ text: String, _ symbol: String, _ color: Color) -> some View {
    HStack(spacing: 5) {
      Image(systemName: symbol).imageScale(.small).accessibilityHidden(true)
      Text(text).lineLimit(1)
    }
    .foregroundStyle(color)
    .fixedSize()
  }
}

// MARK: - Connected machine

/// A machine in the connected set. The main computer is a full card with its
/// activity and two wide actions; every other one is a compact row with the
/// same actions in a button and a menu.
struct SettingsMachineCard<Destination: View>: View {
  let machine: SettingsMachine
  let prominent: Bool
  var busy = false
  var error: SettingsMachineError?
  var updateOrigin: String?
  /// Opens the machine's lane screens; nil where it has none to open.
  var onOpenScreens: (() -> Void)?
  let onDisconnect: () -> Void
  let onRetry: () -> Void
  @ViewBuilder let destination: () -> Destination
  @ObservedObject private var updates = MachineUpdateStore.shared
  @Environment(\.dynamicTypeSize) private var typeSize

  private var needsRetry: Bool {
    !busy && (machine.offersRetry || (!machine.isLive && error != nil))
  }

  private var showsUpdate: Bool {
    updateOrigin != nil && (updates.isBusy(machine) || updates.target(for: machine) != nil)
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      if prominent {
        identityLink
        SettingsMachineActivityLine(machine: machine)
        if showsUpdate { updateLine }
        wideActions
      } else {
        let layout = typeSize.isAccessibilitySize
          ? AnyLayout(VStackLayout(alignment: .leading, spacing: 10))
          : AnyLayout(HStackLayout(spacing: 6))
        layout {
          identityLink
          HStack(spacing: 6) { compactActions }
        }
        if showsUpdate { updateLine }
      }
    }
    .adeKitCard()
  }

  private var identityLink: some View {
    NavigationLink(destination: destination) {
      HStack(spacing: prominent ? 14 : 12) {
        SettingsMachineScreen(
          symbol: machine.symbol,
          state: machine.screenState(busy: busy, failed: error != nil),
          size: prominent ? 52 : SettingsMachineRow.iconSize
        )
        VStack(alignment: .leading, spacing: 2) {
          HStack(spacing: 6) {
            Text(machine.title)
              .font(prominent ? .headline : .subheadline.weight(.medium))
              .foregroundStyle(ADEColor.textPrimary)
              .lineLimit(typeSize.isAccessibilitySize ? 3 : 1)
            if machine.showsBetaTag { ADEKitTag(text: "Beta", tone: .warn) }
          }
          SettingsMachineInstallLabel(machine: machine)
          SettingsMachineStateLine(machine: machine, error: error, text: stateText, showsDot: true)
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
  }

  private var stateText: String? {
    if busy, !machine.isLive { return "Connecting…" }
    return nil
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

  private var wideActions: some View {
    let layout = typeSize.isAccessibilitySize
      ? AnyLayout(VStackLayout(spacing: 10))
      : AnyLayout(HStackLayout(spacing: 10))
    return layout {
      if busy {
        ProgressView().frame(maxWidth: .infinity, minHeight: 46)
      } else {
        if needsRetry {
          Button("Retry", action: onRetry)
            .buttonStyle(ADEKitButtonStyle(prominent: true, wide: true))
            .accessibilityLabel(machine.retrySpokenLabel)
        } else if let onOpenScreens {
          Button(action: onOpenScreens) {
            Label("Open a screen", systemImage: "display")
          }
          .buttonStyle(ADEKitButtonStyle(prominent: true, wide: true))
          .accessibilityHint("Shows the lane screens on \(machine.title).")
        }
        Button("Disconnect", action: onDisconnect)
          .buttonStyle(ADEKitButtonStyle(wide: true))
          .accessibilityLabel("Disconnect \(machine.title)")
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
          .buttonStyle(ADEKitButtonStyle(tone: machine.isAsleep ? .neutral : .warn, adaptive: true))
          .accessibilityLabel(machine.retrySpokenLabel)
      } else if let onOpenScreens {
        Button(action: onOpenScreens) { iconTarget("display") }
          .buttonStyle(.plain)
          .accessibilityLabel("Open a screen on \(machine.title)")
      }
      ADEMenu {
        Button(action: onDisconnect) { Label("Disconnect", systemImage: "xmark.circle") }
      } label: {
        iconTarget("ellipsis")
      }
      .buttonStyle(.plain)
      .accessibilityLabel("Actions for \(machine.title)")
    }
  }

  private func iconTarget(_ symbol: String) -> some View {
    Image(systemName: symbol)
      .font(.system(size: 16, weight: .medium))
      .foregroundStyle(ADEColor.textPrimary)
      .frame(width: 44, height: 44)
      .background(ADEKit.track, in: Circle())
      .contentShape(Circle())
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
      Image(systemName: "magnifyingglass").foregroundStyle(ADEColor.textSecondary)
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
    .padding(.leading, 14)
    .frame(minHeight: 46)
    .background(ADEColor.recessedBackground, in: RoundedRectangle(cornerRadius: 14))
  }
}
