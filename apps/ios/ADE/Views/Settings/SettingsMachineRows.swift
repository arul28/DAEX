import SwiftUI

// MARK: - List

/// The "Older · N" fold under Available: computers not seen for a week,
/// folded as on desktop. The Settings list and its preview both use it.
struct SettingsMachineOlderGroup<Row: View>: View {
  let older: [SettingsMachine]
  @ViewBuilder let row: (SettingsMachine) -> Row

  var body: some View {
    DisclosureGroup {
      VStack(spacing: 0) {
        ForEach(older) { machine in
          ADESettingsHairline()
          row(machine)
        }
      }
    } label: {
      Text("Older · \(older.count)")
        .font(.subheadline)
        .foregroundStyle(ADEColor.textSecondary)
    }
    .tint(ADEColor.textMuted)
    .padding(.horizontal, ADEKit.inset)
    .padding(.vertical, 10)
  }
}

/// Keep fixture and connected dashboards on the same search, grouping and counts.
struct SettingsMachineGroups<Card: View, Row: View>: View {
  let machines: [SettingsMachine]
  @Binding var query: String
  let updateOrigin: String?
  let needsAttention: (SettingsMachine) -> Bool
  let card: (SettingsMachine, Bool) -> Card
  let row: (SettingsMachine) -> Row

  /// Online now, or already on its way: not one to list as asleep or offline.
  private func opensNow(_ machine: SettingsMachine) -> Bool {
    (machine.online && !machine.isAsleep) || machine.isWaking || machine.updating != nil || needsAttention(machine)
  }

  var body: some View {
    let term = query.trimmingCharacters(in: .whitespacesAndNewlines)
    let results = SettingsMachineSearch.matches(machines, term: term)
    let sections = settingsMachineSections(results) { !term.isEmpty || needsAttention($0) }
    let ready = sections.available.filter { opensNow($0) }
    let resting = sections.available.filter { !opensNow($0) }
    Group {
      if machines.count > 5 || !query.isEmpty {
        SettingsMachineSearch(query: $query)
      }
      if !term.isEmpty && results.isEmpty {
        ContentUnavailableView.search(text: term)
      }
      if term.isEmpty || !sections.connected.isEmpty {
        ADESettingsSection(
          "Connections",
          hint: !term.isEmpty || sections.connected.isEmpty ? nil : "\(machines.filter(\.isLive).count) of \(MachineFleet.liveMachineLimit) live",
          trailing: {
            if let updateOrigin { SettingsMachineUpdateAllButton(machines: sections.connected, origin: updateOrigin) }
          }
        ) {
          if sections.connected.isEmpty {
            ADESettingsRows {
              ADESettingsRow("No computer connected", hint: machines.isEmpty ? "Add your first computer to work from this phone." : "Connect one below.")
            }
          } else {
            ADESettingsRows {
              ForEach(sections.connected) { machine in
                card(machine, machine.id == sections.connected.first?.id)
              }
            }
          }
        }
      }
      if !ready.isEmpty {
        ADESettingsSection("Other computers") {
          ADESettingsRows {
            ForEach(ready) { machine in row(machine) }
          }
        }
      }
      if !resting.isEmpty || !sections.older.isEmpty {
        ADESettingsSection("Asleep or offline") {
          ADESettingsRows {
            ForEach(resting) { machine in row(machine) }
            if !sections.older.isEmpty {
              SettingsMachineOlderGroup(older: sections.older) { machine in row(machine) }
            }
          }
        }
      }
    }
  }
}

/// The machine dashboard: connected computers as cards, then those one tap
/// connects, then those asleep or offline. Settings > Machines and the Hub's
/// Machines sheet both show it.
struct SettingsMachineSections: View {
  let syncService: SyncService
  @ObservedObject var controller: SettingsMachineController
  /// Wiped and forgotten computers, and the way into DAEX Cloud. Off on the
  /// Hub's sheet, which is for what the person can use now.
  var showsManagement = true
  @State private var screensMachine: SettingsMachine?
  @State private var query = ""
  @ObservedObject private var account = AccountService.shared
  @ObservedObject private var hidden = HiddenMachineStore.shared
  @ObservedObject private var bots = BotsStore.shared
  @EnvironmentObject private var fleet: MachineFleet

  var body: some View {
    let machines = settingsMachines(syncService: syncService, account: account, fleet: fleet, hidden: hidden)
    VStack(alignment: .leading, spacing: ADEKit.sectionGap) {
      SettingsMachineGroups(
        machines: machines, query: $query, updateOrigin: Self.updateOrigin,
        needsAttention: needsAttention, card: card, row: row
      )
      let term = query.trimmingCharacters(in: .whitespacesAndNewlines)
      if showsManagement && term.isEmpty {
        SettingsCloudMachineRow()
        if !account.machineWipes.isEmpty {
          // Signed-out computers are off the account; the server says how far each wipe got.
          ADESettingsSection("Signed out and wiped", symbol: "lock.slash", tint: .slate) {
            ADESettingsRows {
              ForEach(account.machineWipes) { wipe in
                ADESettingsRow(wipe.displayName, hint: wipe.statusLine, symbol: wipe.state == "wiped" ? "checkmark.shield" : "hourglass")
              }
            }
          }
        }
        if !account.forgottenMachines.isEmpty {
          SettingsForgottenMachinesSection(controller: controller, forgotten: account.forgottenMachines)
        }
      } else if term.isEmpty && account.isSignedIn {
        ADESettingsRows { SettingsCloudMachineRow(inSection: false) }
      }
    }
    .onAppear {
      controller.bind(syncService: syncService, fleet: fleet)
    }
    .task { await account.loadMachines() }
    .task {
      await MachineUpdateStore.shared.refreshLatestBuilds()
      if bots.bots.isEmpty {
        await bots.reload()
      }
    }
    .machineUpdateConfirmation(origin: Self.updateOrigin)
    .sheet(item: $screensMachine) { machine in
      SettingsMachineScreensSheet(machine: machine, syncService: syncService)
    }
    .onChange(of: machines.filter(\.isLive).map(\.id)) { _, liveIds in
      controller.retireErrors(liveMachineIds: liveIds)
    }
  }

  static let updateOrigin = "settings.machines"

  private func needsAttention(_ machine: SettingsMachine) -> Bool {
    controller.busyMachineIds.contains(machine.id) || controller.errors[machine.id] != nil
  }

  private func card(_ machine: SettingsMachine, prominent: Bool) -> some View {
    SettingsMachineCard(
      machine: machine,
      prominent: prominent,
      busy: controller.busyMachineIds.contains(machine.id),
      error: controller.errors[machine.id],
      updateOrigin: Self.updateOrigin,
      onOpenScreens: settingsMachineOffersScreens(machine, syncService: syncService) ? { screensMachine = machine } : nil,
      screensSummary: settingsMachineScreensSummary(machine, syncService: syncService),
      onDisconnect: { controller.disconnect(machine) },
      onRetry: { controller.retry(machine) }
    ) {
      SettingsMachinePage(syncService: syncService, controller: controller, machineId: machine.id)
    }
  }

  private func row(_ machine: SettingsMachine) -> some View {
    SettingsMachineListRow(
      machine: machine,
      busy: controller.busyMachineIds.contains(machine.id),
      error: controller.errors[machine.id],
      updateOrigin: Self.updateOrigin,
      onConnect: { controller.connect(machine) },
      onRetry: { controller.retry(machine) }
    ) {
      SettingsMachinePage(syncService: syncService, controller: controller, machineId: machine.id)
    }
  }
}

/// "Forgotten computers (n)": machines someone chose Forget for, on any
/// device. They are still signed in; "Show again" lists one once more.
/// Collapsed until opened, so the list leads with machines in use.
struct SettingsForgottenMachinesSection: View {
  @ObservedObject var controller: SettingsMachineController
  let forgotten: [AccountForgottenMachine]
  @State private var expanded = false

  var body: some View {
    ADESettingsSection(
      AccountMachineActionCopy.forgottenHeading(forgotten.count),
      hint: expanded ? "Still signed in. Hidden from your machine list on every device." : nil,
      symbol: "eye.slash",
      tint: .slate,
      trailing: {
        Button(expanded ? "Hide" : "Show") { expanded.toggle() }
          .buttonStyle(ADEKitButtonStyle())
          .accessibilityLabel(expanded ? "Hide forgotten computers" : "Show forgotten computers")
      }
    ) {
      if expanded {
        ADESettingsRows {
          ForEach(forgotten) { machine in
            ADESettingsRow(
              title: machine.displayName,
              hint: "Forgotten \(machine.forgottenDate.formatted(date: .abbreviated, time: .omitted))",
              symbol: "desktopcomputer"
            ) {
              if controller.showingAgainKeys.contains(machine.machineKey) {
                ProgressView().controlSize(.small)
              } else {
                Button(AccountMachineActionCopy.showAgainLabel) { controller.showAgain(machine) }
                  .buttonStyle(ADEKitButtonStyle())
              }
            }
          }
        }
      }
    }
  }
}

/// One machine row in the Settings list, with its own tap target for Connect,
/// Retry or Update.
///
/// SwiftUI gives a button nested in another button's label no taps of its own:
/// the outer one takes them. Inside one `NavigationLink` the row's Connect
/// needed a long press or a second tap, and VoiceOver read one control where
/// there were two. So the link covers the machine's name and state, and the
/// control stands beside it. A row whose control is only a status word
/// ("Live", "Offline") keeps the whole row as one tap target, since there is
/// nothing beside the link to press.
struct SettingsMachineListRow<Destination: View>: View {
  let machine: SettingsMachine
  var busy = false
  var error: SettingsMachineError?
  /// Where an Update on this row asks from; nil leaves Update off the row.
  var updateOrigin: String?
  var onConnect: () -> Void = {}
  var onRetry: () -> Void = {}
  @ViewBuilder let destination: () -> Destination
  @ObservedObject private var updates = MachineUpdateStore.shared

  var body: some View {
    let control = SettingsMachineRowControl(
      machine: machine,
      busy: busy,
      error: error,
      updateOrigin: updateOrigin,
      onConnect: onConnect,
      onRetry: onRetry
    )
    if control.isButton(updates: updates) {
      HStack(spacing: 10) {
        NavigationLink(destination: destination) {
          SettingsMachineRow(machine: machine, busy: busy, error: error, showsControl: false)
        }
        .buttonStyle(ADEKitRowButtonStyle())
        // Its own tap target, outside the link, so one tap connects.
        control
          .fixedSize()
        ADESettingsChevron()
          .padding(.trailing, ADEKit.inset)
      }
    } else {
      NavigationLink(destination: destination) {
        SettingsMachineRow(
          machine: machine,
          busy: busy,
          error: error,
          updateOrigin: updateOrigin,
          onConnect: onConnect,
          onRetry: onRetry
        )
      }
      .buttonStyle(ADEKitRowButtonStyle())
    }
  }
}

/// One machine row: icon, computer name, the install, a state
/// line, and one trailing control (live dot, Connect, Retry or a spinner).
struct SettingsMachineRow: View {
  static let iconSize: CGFloat = 36
  static let iconSpacing: CGFloat = 12

  let machine: SettingsMachine
  var busy = false
  var error: SettingsMachineError?
  /// Where an Update on this row asks from; nil leaves Update off the row.
  var updateOrigin: String?
  var onConnect: () -> Void = {}
  var onRetry: () -> Void = {}
  /// False draws the row without its trailing control and chevron, for
  /// `SettingsMachineListRow`, which puts the control beside the row's link.
  var showsControl = true
  @ObservedObject private var updates = MachineUpdateStore.shared

  @ScaledMetric(relativeTo: .body) private var avatarSize: CGFloat = Self.iconSize

  var body: some View {
    let presence = machine.presence(busy: busy, failed: error != nil)
    HStack(spacing: Self.iconSpacing) {
      SettingsMachineAvatar(machine: machine, size: min(avatarSize, 60), dimmed: presence == .away)
      VStack(alignment: .leading, spacing: 3) {
        SettingsMachineTitleLine(machine: machine)
        SettingsMachineStateLine(machine: machine, busy: busy, error: error)
      }
      .layoutPriority(1)
      Spacer(minLength: 8)
      if showsControl {
        // The control keeps its own width; the title truncates instead. Without
        // this a long title squeezed Connect into an empty pill and wrapped
        // "Offline" one letter per line.
        SettingsMachineRowControl(
          machine: machine,
          busy: busy,
          error: error,
          updateOrigin: updateOrigin,
          onConnect: onConnect,
          onRetry: onRetry
        )
        .fixedSize()
        ADESettingsChevron()
      }
    }
    .padding(.leading, ADEKit.inset)
    // Without the control the row ends at the inset the control stands in,
    // so `SettingsMachineListRow` leaves no double gap before it.
    .padding(.trailing, showsControl ? ADEKit.inset : 0)
    .padding(.vertical, 10)
    .frame(maxWidth: .infinity, minHeight: 56, alignment: .leading)
    .accessibilityElement(children: .combine)
  }
}

/// A machine row's one trailing control: a spinner, or the Connect / Retry /
/// Update button. The state itself is the presence dot and words under the
/// title, so a row never says it twice ("Live" beside "Live · …").
struct SettingsMachineRowControl: View {
  let machine: SettingsMachine
  var busy = false
  var error: SettingsMachineError?
  var updateOrigin: String?
  var onConnect: () -> Void = {}
  var onRetry: () -> Void = {}

  /// Whether this control is a button, and so needs a tap target of its own
  /// rather than the row's link. Read before the body draws, with the update
  /// store the caller already observes.
  func isButton(updates: MachineUpdateStore) -> Bool {
    if busy { return false }
    if updateOrigin != nil, updates.isBusy(machine) { return false }
    if updateOrigin != nil, updates.target(for: machine) != nil { return true }
    switch machine.link {
    case .primary(let live, let connecting):
      return !live && !connecting
    case .connected(let state, let gaveUp):
      switch state {
      case .live, .connecting: return false
      case .offline: return gaveUp
      case .needsUpdate, .needsAttention: return true
      default: return false
      }
    case .available:
      return machine.canConnect
    }
  }

  @ObservedObject private var updates = MachineUpdateStore.shared

  var body: some View {
    if busy {
      ProgressView().controlSize(.small)
    } else if let updateOrigin, updates.isBusy(machine) || updates.target(for: machine) != nil {
      // A live machine that is behind offers its update where "Live" stood.
      SettingsMachineUpdateControl(machine: machine, origin: updateOrigin)
    } else {
      switch machine.link {
      case .primary(let live, let connecting):
        if connecting && !live { ProgressView().controlSize(.small) }
        else if !live { retryButton }
      case .connected(let state, let gaveUp):
        switch state {
        case .connecting: ProgressView().controlSize(.small)
        case .offline where gaveUp: retryButton
        case .needsUpdate, .needsAttention: retryButton
        default: EmptyView()
        }
      case .available:
        if machine.canConnect {
          // After a failed connect the same action reads as a retry. The red
          // words under the title already say it failed: the button stays
          // neutral, so the row carries one alarm, not three.
          if error != nil {
            Button("Retry", action: onConnect)
              .buttonStyle(ADEKitButtonStyle())
              .accessibilityLabel("Retry connecting to \(machine.title)")
          } else {
            Button("Connect", action: onConnect)
              .buttonStyle(ADEKitButtonStyle())
              .accessibilityLabel("Connect to \(machine.title)")
          }
        }
      }
    }
  }

  private var retryButton: some View {
    Button("Retry", action: onRetry)
      .buttonStyle(ADEKitButtonStyle())
      .accessibilityLabel(machine.retrySpokenLabel)
  }
}

/// A machine's name, with a short install tag beside it when the computer
/// has more than the plain install ("Beta", "Alpha", "dev-first-run"). The
/// tag never truncates: when name and tag do not fit on one line, the tag
/// moves under the name instead of turning into "DAEX…".
struct SettingsMachineTitleLine: View {
  let machine: SettingsMachine
  var font: Font = .subheadline.weight(.semibold)
  @Environment(\.dynamicTypeSize) private var typeSize

  var body: some View {
    if typeSize.isAccessibilitySize {
      VStack(alignment: .leading, spacing: 3) {
        title.lineLimit(3)
        tags
      }
    } else {
      ViewThatFits(in: .horizontal) {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
          title.lineLimit(1)
          tags
        }
        .fixedSize(horizontal: true, vertical: false)
        VStack(alignment: .leading, spacing: 3) {
          title.lineLimit(1)
          tags
        }
      }
    }
  }

  private var title: some View {
    Text(machine.title)
      .font(font)
      .foregroundStyle(ADEColor.textPrimary)
  }

  @ViewBuilder
  private var tags: some View {
    if machine.installTag != nil || machine.showsBetaTag {
      HStack(spacing: 5) {
        if let tag = machine.installTag {
          SettingsMachineInstallTag(text: tag, isFolder: machine.installIsPath)
            .accessibilityLabel("Install: \(machine.install ?? tag)")
        }
        if machine.showsBetaTag {
          ADEKitTag(text: "Beta", tone: .warn)
        }
      }
    }
  }
}

/// The install tag: a quiet neutral pill, with a folder glyph when the
/// install is a home folder rather than a channel.
struct SettingsMachineInstallTag: View {
  let text: String
  var isFolder = false

  var body: some View {
    HStack(spacing: 3) {
      if isFolder {
        Image(systemName: "folder")
          .font(.system(size: 9, weight: .semibold))
          .accessibilityHidden(true)
      }
      Text(text)
        .font(.caption.weight(.medium))
        .lineLimit(1)
    }
    .foregroundStyle(ADEColor.textSecondary)
    .padding(.horizontal, 6)
    .frame(minHeight: 18)
    .background(ADEKit.track, in: RoundedRectangle(cornerRadius: 5, style: .continuous))
    .fixedSize()
  }
}

/// The one-line state under a machine's title: the presence dot, then the
/// words, starting with the state ("Live · Local network", "Online · 82%
/// battery", "Asleep"). Colour is the dot's alone; the words stay quiet. When
/// the whole line does not fit, it keeps the state and the first fact
/// ("Live · Local network") rather than wrapping. A failed action replaces
/// the words with a short failure, so a row never reads "Online" next to an
/// error; the page carries the full explanation.
struct SettingsMachineStateLine: View {
  let machine: SettingsMachine
  var busy = false
  var error: SettingsMachineError?
  var text: String? = nil

  var body: some View {
    let presence = machine.presence(busy: busy, failed: error != nil)
    let parts = words
    HStack(alignment: .firstTextBaseline, spacing: 5) {
      SettingsMachinePresenceDot(presence: presence)
        .alignmentGuide(.firstTextBaseline) { $0[VerticalAlignment.center] + 4 }
      ViewThatFits(in: .horizontal) {
        line(parts.joined(separator: " · ")).fixedSize(horizontal: true, vertical: false)
        line(parts.prefix(2).joined(separator: " · ")).fixedSize(horizontal: true, vertical: false)
        line(parts.prefix(2).joined(separator: " · "), limit: 2).fixedSize(horizontal: false, vertical: true)
      }
    }
    .accessibilityElement(children: .combine)
  }

  private func line(_ value: String, limit: Int = 1) -> some View {
    Text(value)
      .font(.footnote)
      .foregroundStyle(ADEColor.textSecondary)
      .lineLimit(limit)
  }

  /// The state word first, then each fact.
  private var words: [String] {
    if let text { return [text] }
    if let error, !machine.isLive { return [error.summary] }
    if busy, !machine.isLive { return ["Connecting…"] }
    var facts = machine.subtitle.components(separatedBy: " · ")
    // On a narrow row, keep a low battery visible before the network route.
    if let index = facts.firstIndex(where: { $0.contains("% battery") }),
       let percent = Int(facts[index].prefix(while: { $0.isNumber })), percent <= 20 {
      facts.insert(facts.remove(at: index), at: 0)
    }
    guard machine.isLive else { return facts }
    return facts == ["Connected"] ? ["Live"] : ["Live"] + facts
  }
}
