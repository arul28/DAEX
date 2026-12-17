import SwiftUI

// MARK: - Unified Machines list

/// Selection in the two-column Duo Machines view.
enum MachinesListSelection: Hashable {
  case machine(String)
  case cloud
}

/// Summary facts for the single flat DAEX Cloud row in the Machines list.
struct MachinesCloudSummary: Equatable {
  let computerCount: Int
  let awakeCount: Int
  let creditsText: String?
  let canOpenPage: Bool

  var title: String {
    if computerCount > 0 {
      let computers = computerCount == 1 ? "1 cloud computer" : "\(computerCount) cloud computers"
      if let creditsText { return "\(computers) · \(creditsText)" }
      return computers
    }
    if let creditsText { return "\(ADECloudMachine.name) · \(creditsText)" }
    return ADECloudMachine.name
  }

  var subtitle: String {
    guard computerCount > 0 else { return "No cloud computers yet · wakes when you send work" }
    if awakeCount > 0 {
      return "\(awakeCount) awake · wakes when you send it work"
    }
    return "Asleep · wakes when you send it work"
  }

  @MainActor
  static func live(
    syncService: SyncService,
    account: AccountService,
    cloudStore: AccountCloudStore
  ) -> MachinesCloudSummary? {
    guard account.isSignedIn else { return nil }
    let computers = syncService.cloudServerInstances
    let lanes = account.machines.filter { settingsMachineIsCloud($0, syncService: syncService) }.count
    let count = max(computers.count, lanes)
    let awake = computers.filter(\.isAwake).count
    let credits = cloudStore.account?.displayHoursLeftMilli.map {
      CloudBalanceWords(cloudStore.account).amount($0)
    }
    return MachinesCloudSummary(
      computerCount: count,
      awakeCount: awake,
      creditsText: credits,
      canOpenPage: syncService.cloudSettingsOffered
    )
  }
}

/// Whether this iOS build itself runs on the Beta track.
private var adeCurrentAppIsBetaTrack: Bool {
  adeVersionIsBetaTrack(Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String)
}

extension SettingsMachine {
  /// Show the trailing Beta tag only when this computer is on Beta and the
  /// iOS app itself is not on Beta. Otherwise keep the inline install label.
  var showsTrailingBetaTag: Bool {
    let machineIsBeta = runsBeta || install == AccountMachineInstallChannel.beta.displayName
    return machineIsBeta && !adeCurrentAppIsBetaTrack
  }

  /// Inline install tag shown beside the title (dev home path, Alpha, etc.).
  /// Plain Beta uses the trailing warning tag instead of repeating inline.
  var inlineInstallTag: String? {
    guard let tag = installTag else { return nil }
    if showsTrailingBetaTag, tag.caseInsensitiveCompare("Beta") == .orderedSame { return nil }
    return tag
  }
}

/// Flat "Older · N" fold under Asleep or offline for computers not seen in > 7 days.
struct SettingsMachineOlderGroup<Row: View>: View {
  let older: [SettingsMachine]
  @ViewBuilder let row: (SettingsMachine) -> Row

  var body: some View {
    DisclosureGroup {
      VStack(alignment: .leading, spacing: 0) {
        ForEach(older) { machine in
          MachinesListHairline()
          row(machine)
        }
      }
    } label: {
      Text("Older · \(older.count)")
        .font(.subheadline)
        .foregroundStyle(ADEColor.textSecondary)
    }
    .tint(ADEColor.textMuted)
    .padding(.horizontal, 16)
    .padding(.vertical, 10)
  }
}

struct MachinesListHairline: View {
  @ScaledMetric(relativeTo: .body) private var avatarSize: CGFloat = SettingsMachineRow.iconSize

  var body: some View {
    Rectangle()
      .fill(ADEFlat.hairline)
      .frame(height: 0.75)
      .padding(.leading, 16 + min(avatarSize, 54) + SettingsMachineRow.iconSpacing)
  }
}

/// The ONE pure flat Machines list shared by Hub, Settings, and DEBUG previews.
/// Flat rows with hairlines on the ambient page background, never card-filled groups.
struct MachinesListContent<Row: View, CloudRow: View>: View {
  let machines: [SettingsMachine]
  @Binding var query: String
  var isLoading = false
  var isSignedOut = false
  var updateOrigin: String?
  var needsAttention: (SettingsMachine) -> Bool = { _ in false }
  var wipes: [AccountMachineWipe] = []
  var forgotten: [AccountForgottenMachine] = []
  var showingAgainKeys: Set<String> = []
  var onShowAgain: ((AccountForgottenMachine) -> Void)?
  var onAdd: (() -> Void)?
  var onSignIn: (() -> Void)?
  @ViewBuilder let row: (SettingsMachine) -> Row
  @ViewBuilder let cloudRow: () -> CloudRow

  @State private var forgottenExpanded = false

  private func opensNow(_ machine: SettingsMachine) -> Bool {
    (machine.online && !machine.isAsleep)
      || machine.isWaking
      || machine.updating != nil
      || needsAttention(machine)
  }

  var body: some View {
    let term = query.trimmingCharacters(in: .whitespacesAndNewlines)
    let results = SettingsMachineSearch.matches(machines, term: term)
    let sections = settingsMachineSections(results) { !term.isEmpty || needsAttention($0) }
    let available = sections.available.filter { opensNow($0) }
    let resting = sections.available.filter { !opensNow($0) }
    let liveCount = machines.filter(\.isLive).count

    LazyVStack(alignment: .leading, spacing: 0) {
      if machines.count > 8 || !query.isEmpty {
        SettingsMachineSearch(query: $query)
          .padding(.horizontal, 16)
          .padding(.top, 4)
          .padding(.bottom, 12)
      }

      if isLoading && machines.isEmpty {
        ADEFlatSectionHeader("Connected")
          .padding(.horizontal, 16)
          .padding(.top, 12)
          .padding(.bottom, 4)
        ForEach(0..<3, id: \.self) { index in
          if index > 0 { MachinesListHairline() }
          MachinesListSkeletonRow()
        }
      } else if isSignedOut && machines.isEmpty {
        if let onSignIn {
          Button(action: onSignIn) {
            HStack(spacing: SettingsMachineRow.iconSpacing) {
              ADESettingsIconTile(symbol: "person.crop.circle", tint: .accent, size: SettingsMachineRow.iconSize)
              Text("Sign in to see your computers")
                .font(.body.weight(.semibold))
                .foregroundStyle(ADEColor.textPrimary)
              Spacer(minLength: 8)
              ADESettingsChevron()
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
            .frame(maxWidth: .infinity, minHeight: 56, alignment: .leading)
            .contentShape(Rectangle())
          }
          .buttonStyle(ADEKitRowButtonStyle())
        }
        emptyState
      } else if machines.isEmpty {
        emptyState
      } else if !term.isEmpty && results.isEmpty {
        ContentUnavailableView.search(text: term)
          .padding(.top, 28)
      } else {
        if !sections.connected.isEmpty {
          ADEFlatSectionHeader(
            "Connected",
            detail: term.isEmpty ? "\(liveCount) of \(MachineFleet.liveMachineLimit) live" : nil
          ) {
            if let updateOrigin {
              SettingsMachineUpdateAllButton(machines: sections.connected, origin: updateOrigin)
            }
          }
          .padding(.horizontal, 16)
          .padding(.top, 12)
          .padding(.bottom, 4)

          ForEach(sections.connected) { machine in
            if machine.id != sections.connected.first?.id { MachinesListHairline() }
            row(machine)
          }
        }

        if !available.isEmpty {
          ADEFlatSectionHeader("Available")
            .padding(.horizontal, 16)
            .padding(.top, sections.connected.isEmpty ? 12 : 22)
            .padding(.bottom, 4)

          ForEach(available) { machine in
            if machine.id != available.first?.id { MachinesListHairline() }
            row(machine)
          }
        }

        if !resting.isEmpty || !sections.older.isEmpty {
          ADEFlatSectionHeader("Asleep or offline")
            .padding(.horizontal, 16)
            .padding(.top, (sections.connected.isEmpty && available.isEmpty) ? 12 : 22)
            .padding(.bottom, 4)

          ForEach(resting) { machine in
            if machine.id != resting.first?.id { MachinesListHairline() }
            row(machine)
          }
          if !sections.older.isEmpty {
            if !resting.isEmpty { MachinesListHairline() }
            SettingsMachineOlderGroup(older: sections.older) { machine in row(machine) }
          }
        }
      }

      if term.isEmpty {
        cloudRow()

        if !wipes.isEmpty {
          ADEFlatSectionHeader("Signed out and wiped")
            .padding(.horizontal, 16)
            .padding(.top, 22)
            .padding(.bottom, 4)
          ForEach(wipes) { wipe in
            if wipe.id != wipes.first?.id { MachinesListHairline() }
            HStack(spacing: SettingsMachineRow.iconSpacing) {
              ADESettingsIconTile(
                symbol: wipe.state == "wiped" ? "checkmark.shield" : "hourglass",
                tint: .slate,
                size: SettingsMachineRow.iconSize
              )
              VStack(alignment: .leading, spacing: 2) {
                Text(wipe.displayName)
                  .font(.body.weight(.semibold))
                  .foregroundStyle(ADEColor.textPrimary)
                Text(wipe.statusLine)
                  .font(.subheadline)
                  .foregroundStyle(ADEColor.textSecondary)
              }
              Spacer(minLength: 0)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 10)
            .frame(maxWidth: .infinity, minHeight: 56, alignment: .leading)
          }
        }

        if !forgotten.isEmpty {
          ADEFlatSectionHeader(AccountMachineActionCopy.forgottenHeading(forgotten.count)) {
            Button(forgottenExpanded ? "Hide" : "Show") { forgottenExpanded.toggle() }
              .font(.footnote.weight(.semibold))
              .foregroundStyle(ADEColor.accentText)
              .buttonStyle(.plain)
              .frame(minHeight: 32)
              .accessibilityLabel(forgottenExpanded ? "Hide forgotten computers" : "Show forgotten computers")
          }
          .padding(.horizontal, 16)
          .padding(.top, 22)
          .padding(.bottom, 4)

          if forgottenExpanded {
            Text("Still signed in. Hidden from your machine list on every device.")
              .font(.footnote)
              .foregroundStyle(ADEColor.textSecondary)
              .padding(.horizontal, 16)
              .padding(.bottom, 6)

            ForEach(forgotten) { machine in
              if machine.id != forgotten.first?.id { MachinesListHairline() }
              HStack(spacing: SettingsMachineRow.iconSpacing) {
                ADESettingsIconTile(symbol: "desktopcomputer", tint: .slate, size: SettingsMachineRow.iconSize)
                VStack(alignment: .leading, spacing: 2) {
                  Text(machine.displayName)
                    .font(.body.weight(.semibold))
                    .foregroundStyle(ADEColor.textPrimary)
                  Text("Forgotten \(machine.forgottenDate.formatted(date: .abbreviated, time: .omitted))")
                    .font(.subheadline)
                    .foregroundStyle(ADEColor.textSecondary)
                }
                Spacer(minLength: 8)
                if showingAgainKeys.contains(machine.machineKey) {
                  ProgressView().controlSize(.small)
                } else if let onShowAgain {
                  Button(AccountMachineActionCopy.showAgainLabel) { onShowAgain(machine) }
                    .buttonStyle(ADEKitButtonStyle())
                    .fixedSize()
                }
              }
              .padding(.horizontal, 16)
              .padding(.vertical, 10)
              .frame(maxWidth: .infinity, minHeight: 56, alignment: .leading)
            }
          }
        }
      }
    }
    .padding(.bottom, 28)
  }

  private var emptyState: some View {
    ContentUnavailableView {
      Label("No computers yet", systemImage: "desktopcomputer")
    } description: {
      Text("Add your first computer to view screens and work from this phone.")
    } actions: {
      if let onAdd {
        Button("Add a computer", action: onAdd)
          .buttonStyle(ADEKitButtonStyle(prominent: true))
      }
    }
    .padding(.vertical, 24)
  }
}

private struct MachinesListSkeletonRow: View {
  @ScaledMetric(relativeTo: .body) private var avatarSize: CGFloat = SettingsMachineRow.iconSize

  var body: some View {
    HStack(spacing: SettingsMachineRow.iconSpacing) {
      RoundedRectangle(cornerRadius: 8, style: .continuous)
        .fill(ADEColor.textPrimary.opacity(0.14))
        .frame(width: min(avatarSize, 54), height: min(avatarSize, 54))
      VStack(alignment: .leading, spacing: 6) {
        RoundedRectangle(cornerRadius: 4, style: .continuous)
          .fill(ADEColor.textPrimary.opacity(0.16))
          .frame(width: 132, height: 14)
        RoundedRectangle(cornerRadius: 4, style: .continuous)
          .fill(ADEColor.textPrimary.opacity(0.12))
          .frame(width: 188, height: 11)
      }
      Spacer(minLength: 0)
    }
    .opacity(0.4)
    .padding(.horizontal, 16)
    .padding(.vertical, 10)
    .frame(maxWidth: .infinity, minHeight: 56, alignment: .leading)
    .accessibilityHidden(true)
  }
}

/// Flat DAEX Cloud section + row used in the unified Machines list.
struct MachinesCloudFlatRow: View {
  let summary: MachinesCloudSummary
  var showsChevron = true
  var isSelected = false

  @ScaledMetric(relativeTo: .body) private var avatarSize: CGFloat = SettingsMachineRow.iconSize

  var body: some View {
    HStack(spacing: SettingsMachineRow.iconSpacing) {
      ADESettingsIconTile(symbol: ADECloudMachine.symbol, tint: .slate, size: min(avatarSize, 54))
      VStack(alignment: .leading, spacing: 3) {
        Text(summary.title)
          .font(.body.weight(.semibold))
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(2)
        Text(summary.subtitle)
          .font(.subheadline)
          .foregroundStyle(ADEColor.textSecondary)
          .lineLimit(2)
      }
      .layoutPriority(1)
      Spacer(minLength: 8)
      if showsChevron && summary.canOpenPage {
        ADESettingsChevron()
      }
    }
    .padding(.horizontal, 16)
    .padding(.vertical, 10)
    .frame(maxWidth: .infinity, minHeight: 56, alignment: .leading)
    .background(isSelected ? ADEColor.accent.opacity(0.14) : Color.clear)
    .contentShape(Rectangle())
  }
}

/// The ONE live production Machines list used from both Hub and Settings.
/// Supports push navigation (phone, Duo cover, Settings) and selection mode
/// (Duo wide two-column split).
struct MachinesListView: View {
  let syncService: SyncService
  @ObservedObject var controller: SettingsMachineController
  var updateOrigin: String = MachinesListView.defaultUpdateOrigin
  /// When non-nil, row taps select into the split detail column instead of pushing.
  var selection: Binding<MachinesListSelection?>? = nil
  var onAdd: (() -> Void)? = nil
  var onSignIn: (() -> Void)? = nil

  @State private var query = ""
  @ObservedObject private var account = AccountService.shared
  @ObservedObject private var hidden = HiddenMachineStore.shared
  @ObservedObject private var bots = BotsStore.shared
  @ObservedObject private var cloudStore = AccountCloudStore.shared
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @EnvironmentObject private var fleet: MachineFleet

  static let defaultUpdateOrigin = "settings.machines"

  var body: some View {
    let service = syncPublishes.service
    let machines = settingsMachines(syncService: service, account: account, fleet: fleet, hidden: hidden)
    let cloud = MachinesCloudSummary.live(syncService: service, account: account, cloudStore: cloudStore)
    let isLoading = account.isSignedIn && (account.machinesState == .idle || account.machinesState == .loading)
    let isSignedOut = account.isConfigured && !account.isSignedIn

    ScrollView {
      MachinesListContent(
        machines: machines,
        query: $query,
        isLoading: isLoading,
        isSignedOut: isSignedOut,
        updateOrigin: updateOrigin,
        needsAttention: needsAttention,
        wipes: account.machineWipes,
        forgotten: account.forgottenMachines,
        showingAgainKeys: controller.showingAgainKeys,
        onShowAgain: { controller.showAgain($0) },
        onAdd: onAdd,
        onSignIn: onSignIn,
        row: { machine in machineRow(machine) },
        cloudRow: { cloudSection(cloud) }
      )
      .frame(maxWidth: selection == nil ? ADESettingsPageLayout.readingWidth : .infinity, alignment: .leading)
      .frame(maxWidth: .infinity)
    }
    .adeAtmosphericBackground(.ambient)
    .refreshable {
      await account.loadMachines()
      await MachineUpdateStore.shared.refreshLatestBuilds()
    }
    .onAppear {
      controller.bind(syncService: syncService, fleet: fleet)
      MachineUpdateStore.shared.bind(syncService: syncService, fleet: fleet)
    }
    .task { await account.loadMachines() }
    .task {
      await MachineUpdateStore.shared.refreshLatestBuilds()
      if bots.bots.isEmpty { await bots.reload() }
    }
    .machineUpdateConfirmation(origin: updateOrigin)
    .onChange(of: machines.filter(\.isLive).map(\.id)) { _, liveIds in
      controller.retireErrors(liveMachineIds: liveIds)
    }
  }

  private func needsAttention(_ machine: SettingsMachine) -> Bool {
    controller.busyMachineIds.contains(machine.id) || controller.errors[machine.id] != nil
  }

  @ViewBuilder
  private func machineRow(_ machine: SettingsMachine) -> some View {
    let busy = controller.busyMachineIds.contains(machine.id)
    let error = controller.errors[machine.id]
    if let selection {
      let isSelected = selection.wrappedValue == .machine(machine.id)
      MachinesSelectableListRow(
        machine: machine,
        busy: busy,
        error: error,
        updateOrigin: updateOrigin,
        isSelected: isSelected,
        onConnect: { controller.connect(machine) },
        onRetry: { controller.retry(machine) },
        onSelect: { selection.wrappedValue = .machine(machine.id) }
      )
    } else {
      SettingsMachineListRow(
        machine: machine,
        busy: busy,
        error: error,
        updateOrigin: updateOrigin,
        horizontalInset: 16,
        onConnect: { controller.connect(machine) },
        onRetry: { controller.retry(machine) }
      ) {
        SettingsMachinePage(syncService: syncService, controller: controller, machineId: machine.id)
      }
    }
  }

  @ViewBuilder
  private func cloudSection(_ summary: MachinesCloudSummary?) -> some View {
    if let summary {
      ADEFlatSectionHeader(ADECloudMachine.name)
        .padding(.horizontal, 16)
        .padding(.top, 22)
        .padding(.bottom, 4)

      if let selection {
        let isSelected = selection.wrappedValue == .cloud
        if summary.canOpenPage {
          Button { selection.wrappedValue = .cloud } label: {
            MachinesCloudFlatRow(summary: summary, showsChevron: false, isSelected: isSelected)
          }
          .buttonStyle(.plain)
          .adeInspectable("Settings.Machines.ADECloud")
        } else {
          MachinesCloudFlatRow(summary: summary, showsChevron: false)
            .adeInspectable("Settings.Machines.ADECloud")
        }
      } else if summary.canOpenPage {
        NavigationLink {
          CloudSettingsPage(syncService: syncService)
        } label: {
          MachinesCloudFlatRow(summary: summary, showsChevron: true)
        }
        .buttonStyle(ADEKitRowButtonStyle())
        .adeInspectable("Settings.Machines.ADECloud")
      } else {
        MachinesCloudFlatRow(summary: summary, showsChevron: false)
          .adeInspectable("Settings.Machines.ADECloud")
      }
    }
  }
}

/// Selection-mode row for the two-column Duo Machines list, keeping inline
/// Connect / Retry / Update as independent tap targets beside the row tap.
struct MachinesSelectableListRow: View {
  let machine: SettingsMachine
  var busy = false
  var error: SettingsMachineError?
  var updateOrigin: String?
  var isSelected = false
  var onConnect: () -> Void = {}
  var onRetry: () -> Void = {}
  let onSelect: () -> Void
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
    Group {
      if control.isButton(updates: updates) {
        HStack(spacing: 10) {
          Button(action: onSelect) {
            SettingsMachineRow(
              machine: machine,
              busy: busy,
              error: error,
              showsControl: false,
              showsChevron: false,
              horizontalInset: 16
            )
          }
          .buttonStyle(.plain)
          control
            .fixedSize()
            .padding(.trailing, 16)
        }
      } else {
        Button(action: onSelect) {
          SettingsMachineRow(
            machine: machine,
            busy: busy,
            error: error,
            updateOrigin: updateOrigin,
            onConnect: onConnect,
            onRetry: onRetry,
            showsChevron: false,
            horizontalInset: 16
          )
        }
        .buttonStyle(.plain)
      }
    }
    .background(isSelected ? ADEColor.accent.opacity(0.14) : Color.clear)
  }
}

/// One machine row in the list, with its own tap target for Connect, Retry or Update.
struct SettingsMachineListRow<Destination: View>: View {
  let machine: SettingsMachine
  var busy = false
  var error: SettingsMachineError?
  /// Where an Update on this row asks from; nil leaves Update off the row.
  var updateOrigin: String?
  var horizontalInset: CGFloat = ADEKit.inset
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
          SettingsMachineRow(
            machine: machine,
            busy: busy,
            error: error,
            showsControl: false,
            showsChevron: false,
            horizontalInset: horizontalInset
          )
        }
        .buttonStyle(ADEKitRowButtonStyle())
        control
          .fixedSize()
        ADESettingsChevron()
          .padding(.trailing, horizontalInset)
      }
    } else {
      NavigationLink(destination: destination) {
        SettingsMachineRow(
          machine: machine,
          busy: busy,
          error: error,
          updateOrigin: updateOrigin,
          onConnect: onConnect,
          onRetry: onRetry,
          horizontalInset: horizontalInset
        )
      }
      .buttonStyle(ADEKitRowButtonStyle())
    }
  }
}

/// One flat machine row: 38 pt OS avatar, title + optional install tag,
/// status dot + facts line, trailing Beta tag (when channel differs), and one
/// trailing control (spinner, Connect, Retry, Update, or chevron).
struct SettingsMachineRow: View {
  static let iconSize: CGFloat = 38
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
  var showsChevron = true
  var horizontalInset: CGFloat = ADEKit.inset
  @ObservedObject private var updates = MachineUpdateStore.shared

  @ScaledMetric(relativeTo: .body) private var avatarSize: CGFloat = Self.iconSize

  var body: some View {
    let presence = machine.presence(busy: busy, failed: error != nil)
    let showsSpinner = busy
      || machine.screenState(busy: busy) == .connecting
      || (updateOrigin != nil && updates.isBusy(machine))
    HStack(spacing: Self.iconSpacing) {
      SettingsMachineAvatar(machine: machine, size: min(avatarSize, 54), dimmed: presence == .away)
      VStack(alignment: .leading, spacing: 3) {
        SettingsMachineTitleLine(machine: machine, font: .body.weight(.semibold))
        SettingsMachineStateLine(machine: machine, busy: busy, error: error)
      }
      .layoutPriority(1)
      Spacer(minLength: 8)
      if machine.showsTrailingBetaTag {
        ADEKitTag(text: "Beta", tone: .warn)
          .fixedSize()
      }
      if showsControl {
        SettingsMachineRowControl(
          machine: machine,
          busy: busy,
          error: error,
          updateOrigin: updateOrigin,
          onConnect: onConnect,
          onRetry: onRetry
        )
        .fixedSize()
        if showsChevron && !showsSpinner {
          ADESettingsChevron()
        }
      }
    }
    .padding(.leading, horizontalInset)
    .padding(.trailing, showsControl ? horizontalInset : 0)
    .padding(.vertical, 10)
    .frame(maxWidth: .infinity, minHeight: 56, alignment: .leading)
    .contentShape(Rectangle())
    .accessibilityElement(children: .combine)
  }
}

/// A machine row's one trailing control: a spinner, or the Connect / Retry /
/// Update button.
struct SettingsMachineRowControl: View {
  let machine: SettingsMachine
  var busy = false
  var error: SettingsMachineError?
  var updateOrigin: String?
  var onConnect: () -> Void = {}
  var onRetry: () -> Void = {}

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

/// A machine's name, with an optional non-Beta install tag beside it (dev folder,
/// Alpha). The Beta channel tag sits on the trailing side before the chevron.
struct SettingsMachineTitleLine: View {
  let machine: SettingsMachine
  var font: Font = .body.weight(.semibold)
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
    if let tag = machine.inlineInstallTag {
      SettingsMachineInstallTag(text: tag, isFolder: machine.installIsPath)
        .accessibilityLabel("Install: \(machine.install ?? tag)")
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

/// The one-line state under a machine's title: the 7 pt presence dot, then
/// state and facts ("Live · Local network · 55% battery", "Connecting…",
/// "Last seen 2d ago"). Failed actions appear in danger text.
struct SettingsMachineStateLine: View {
  let machine: SettingsMachine
  var busy = false
  var error: SettingsMachineError?
  var text: String? = nil

  var body: some View {
    let presence = machine.presence(busy: busy, failed: error != nil)
    let isError = error != nil && !machine.isLive
    let parts = words
    HStack(alignment: .firstTextBaseline, spacing: 5) {
      SettingsMachinePresenceDot(presence: presence)
        .alignmentGuide(.firstTextBaseline) { $0[VerticalAlignment.center] + 4 }
      ViewThatFits(in: .horizontal) {
        line(parts.joined(separator: " · "), isError: isError).fixedSize(horizontal: true, vertical: false)
        line(parts.prefix(2).joined(separator: " · "), isError: isError).fixedSize(horizontal: true, vertical: false)
        line(parts.prefix(2).joined(separator: " · "), limit: 2, isError: isError).fixedSize(horizontal: false, vertical: true)
      }
    }
    .accessibilityElement(children: .combine)
  }

  private func line(_ value: String, limit: Int = 1, isError: Bool) -> some View {
    Text(value)
      .font(.subheadline)
      .foregroundStyle(isError ? ADEColor.dangerText : ADEColor.textSecondary)
      .lineLimit(limit)
  }

  /// The state word first, then each fact.
  private var words: [String] {
    if let text { return [text] }
    if let error, !machine.isLive { return [error.summary] }
    if busy, !machine.isLive { return ["Connecting…"] }
    var facts = machine.subtitle.components(separatedBy: " · ")
    if let index = facts.firstIndex(where: { $0.contains("% battery") }),
       let percent = Int(facts[index].prefix(while: { $0.isNumber })), percent <= 20 {
      facts.insert(facts.remove(at: index), at: 0)
    }
    guard machine.isLive else { return facts }
    return facts == ["Connected"] ? ["Live"] : ["Live"] + facts
  }
}
