import SwiftUI

/// A destination in New Chat. A nil routing key denotes the open checkout.
struct WorkNewChatMachineOption: Identifiable, Equatable {
  let machineKey: String?
  let name: String
  let symbol: String
  let isLive: Bool
  /// Why ADE Cloud can't start work now (blocked, out of hours): the
  /// server's sentence. The option still shows; it is off for new work.
  var refusal: String? = nil
  /// True when the refusal is specifically the free-plan GitHub hold: tapping
  /// the row connects or switches GitHub directly instead of leaving a dead-end disabled row.
  var needsGitHubForFreeCredits: Bool = false
  /// True when `needsGitHubForFreeCredits` is caused by a connected GitHub account
  /// that is `used` or `too_new` (so tapping must open the account switcher).
  var switchesGitHubForFreeCredits: Bool = false
  var isCloud: Bool { machineKey == ADECloudMachine.id }
  var id: String { machineKey ?? workOpenCheckoutFilterId }
}

/// Why DAEX Cloud is off for a project that is only a folder on a computer:
/// DAEX Cloud has no address to copy it from.
let workNewChatLocalProjectCloudRefusal = "Publish or sync this project from its computer to run on \(Brand.cloudName)."

/// The sentence above when the open project has no address DAEX Cloud can
/// copy. Nil when DAEX Cloud can run it, and while that is not known yet.
@MainActor
func workNewChatProjectCloudRefusal(syncService: SyncService) -> String? {
  if let project = syncService.activeAccountProjectForCloud {
    return project.canonicalCloudOrigin == nil ? workNewChatLocalProjectCloudRefusal : nil
  }
  // A folder the account does not list: a repository can still be added to it.
  guard AccountProjectStore.shared.hasList, !syncService.isAccountProjectScope,
        syncService.activeProject?.isKnownNotOnGitHub == true else { return nil }
  return workNewChatLocalProjectCloudRefusal
}

/// The ADE Cloud option. Always listed, also before the account server
/// answers: every account has ADE Cloud. `projectRefusal`: why it can't run
/// the open project at all, which no plan or sign-in changes.
@MainActor
func workNewChatCloudOption(
  store: AccountCloudStore = .shared,
  projectRefusal: String? = nil
) -> WorkNewChatMachineOption {
  let refusal = projectRefusal ?? store.startRefusal(.unknown)
  let needsGitHub = projectRefusal == nil && store.isBlockedByFreeCreditsGitHubHold(.unknown)
  let switchesGitHub = needsGitHub && store.account?.hasSwitchableGitHubHold == true
  return WorkNewChatMachineOption(
    machineKey: ADECloudMachine.id,
    name: ADECloudMachine.name,
    symbol: ADECloudMachine.symbol,
    isLive: true,
    // The size is not picked yet: only what stops every size turns the pick off.
    refusal: refusal,
    needsGitHubForFreeCredits: needsGitHub,
    switchesGitHubForFreeCredits: switchesGitHub
  )
}

/// Whether the page starts on ADE Cloud: the tabs show a project no
/// computer of the person's own serves, the open copy is on an ADE Cloud
/// computer (it holds its one lane, so a new lane gets its own computer
/// through the account, never a lane on that computer), or the account has
/// no computer of its own. Never for a project DAEX Cloud can't run.
@MainActor
func workNewChatPrefersCloud(syncService: SyncService) -> Bool {
  if workNewChatProjectCloudRefusal(syncService: syncService) != nil { return false }
  if syncService.isAccountProjectScope { return true }
  if syncService.isCloudFleetKey(syncService.workspaceMachineKey) { return true }
  return syncService.cloudServerReadFinished && !syncService.accountHasOwnComputer(AccountService.shared.machines)
    && syncService.activeProject != nil && !syncService.presentedLink.showsLive
}

/// List live computers first, then saved destinations, with DAEX Cloud grouped.
@MainActor
func workNewChatMachineOptions(syncService: SyncService, fleet: MachineFleet) -> [WorkNewChatMachineOption] {
  let workspaceOwnerName = syncService.workspaceMachineDisplayName
  var options: [WorkNewChatMachineOption] = []
  // An account project with no computer's copy: the workspace owner does
  // not hold it, so it is no option.
  // No computer known or connected: no phantom "This computer" to pick.
  if !syncService.isAccountProjectScope, !syncService.isCloudFleetKey(syncService.workspaceMachineKey),
     syncService.workspaceMachineKey != nil || syncService.presentedLink.showsLive {
    options.append(WorkNewChatMachineOption(
      machineKey: nil,
      name: workspaceOwnerName,
      symbol: machineSymbol(machineKey: syncService.workspaceMachineKey, name: workspaceOwnerName),
      isLive: syncService.presentedLink.showsLive
    ))
  }
  // One option a computer: it starts in the main checkout, the first of its.
  var listed = Set<String>()
  let others = syncService.remoteReposForActiveProject()
    .filter { !syncService.isCloudFleetKey($0.machineKey) && listed.insert($0.machineKey).inserted }
    .map { repo in
    WorkNewChatMachineOption(
      machineKey: repo.machineKey,
      name: repo.machineName,
      symbol: machineSymbol(machineKey: repo.machineKey, name: repo.machineName),
      isLive: fleet.isLive(repo.machineKey)
    )
  }
  options += others
  options.sort {
    if $0.isLive != $1.isLive { return $0.isLive }
    let order = $0.name.localizedCaseInsensitiveCompare($1.name)
    return order == .orderedSame ? $0.id < $1.id : order == .orderedAscending
  }
  let names = distinctMachineNames(options.map { option in
    (id: option.id, tagSource: option.machineKey ?? syncService.workspaceMachineKey ?? option.id, name: option.name)
  })
  let named = options.map { option in
    guard let name = names[option.id], name != option.name else { return option }
    return WorkNewChatMachineOption(machineKey: option.machineKey, name: name, symbol: option.symbol, isLive: option.isLive)
  }
  return named + [workNewChatCloudOption(projectRefusal: workNewChatProjectCloudRefusal(syncService: syncService))]
}

// MARK: - Copy the project first

/// A picked computer that does not hold the project yet, with the account and
/// the project it was picked for.
struct WorkCopyFirstPick: Equatable, Identifiable {
  let project: AccountProject
  let candidate: StartOnCandidate
  let accountUserId: String?

  var id: String { "\(project.id)|\(candidate.id)" }

  /// The same account is signed in and still has the project.
  @MainActor
  var isCurrent: Bool {
    let store = AccountProjectStore.shared
    return store.activeUserId == accountUserId && store.liveProjects.contains { $0.id == project.id }
  }
}

/// The online computers a copy of `project` can go to first (`StartOnCandidate.Kind.cloneFirst`),
/// without the ones the list already shows (`listed`, phone keys) and the ones
/// that hold a folder the account does not list yet.
@MainActor
func workCopyFirstMachines(for project: AccountProject, syncService: SyncService, listed: Set<String>) -> [StartOnCandidate] {
  syncService.startOnCandidates(for: project).filter { candidate in
    guard candidate.kind == .cloneFirst else { return false }
    guard let key = candidate.fleetKey else { return true }
    return !listed.contains(key) && !syncService.liveRosterHasFolder(of: project, phoneKey: key)
  }
}

func workCopyFirstRowId(_ candidate: StartOnCandidate) -> String { "copy-first:\(candidate.id)" }

/// Their Run on rows. A name another row shows gets a tag of its own.
func workCopyFirstRows(_ candidates: [StartOnCandidate], beside names: [String], pickedId: String?) -> [WorkRunOnRow] {
  let shown = distinctMachineNames(
    names.map { (id: "listed:\($0)", tagSource: $0, name: $0) }
      + candidates.map { (id: $0.id, tagSource: $0.accountMachineKey, name: $0.name) }
  )
  return candidates.map { candidate in
    WorkRunOnRow(
      id: workCopyFirstRowId(candidate), name: shown[candidate.id] ?? candidate.name, symbol: candidate.symbol,
      detail: "Copies the project first", isSelected: candidate.id == pickedId
    )
  }
}

extension View {
  /// The confirmation of a copy, on Send. A cancel or a swipe sends nothing.
  func workCopyFirstSheet(
    _ pick: Binding<WorkCopyFirstPick?>,
    onCopied: @escaping (WorkCopyFirstPick, MobileProjectSummary, String) -> Void
  ) -> some View {
    sheet(item: pick) { asked in
      PhoneCopySheet(
        project: asked.project,
        machineKey: asked.candidate.accountMachineKey,
        name: asked.candidate.name,
        onReady: { folder, phoneKey in onCopied(asked, folder, phoneKey) }
      )
    }
  }
}

/// The lanes the DAEX Cloud option lists: each cloud computer's that
/// the fleet lists, then the workspace cloud computer's own. The fleet never
/// lists the workspace owner, so without them its lanes left the picker (and
/// a lane vanished once its computer slept). Each id names its computer.
func workNewChatCloudLanes(listed: [LaneSummary], workspaceCloudKey: String?, workspaceLanes: [LaneSummary]) -> [LaneSummary] {
  guard let workspaceCloudKey else { return listed }
  var out = listed
  var seen = Set(listed.map { workParseRemoteLaneId($0.id)?.laneId ?? $0.id })
  for lane in workspaceLanes where lane.laneType != "primary" {
    guard seen.insert(lane.id).inserted else { continue }
    var summary = lane
    summary.id = workRemoteLaneId(machineKey: workspaceCloudKey, laneId: lane.id)
    out.append(summary)
  }
  return out
}

/// The name each machine shows in a picker, told apart when two share one.
/// Two of a person's computers often carry the same name (a Mac set up from
/// another keeps "Arul's Mac Studio"), and a picker listing it twice gives no
/// way to choose. Unique names come back as they are; within a group that
/// shares a name (case and spacing aside), each gets the end of its machine
/// key in brackets, long enough to tell them apart. Keyed by `id`. Tracks
/// `distinctMachineNames` on the desktop (`shared/machineIdentity.ts`); every
/// machine a phone lists is another computer, so none reads "This computer".
func distinctMachineNames(_ machines: [(id: String, tagSource: String, name: String)]) -> [String: String] {
  let groups = Dictionary(grouping: machines) { $0.name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
  var names: [String: String] = [:]
  for group in groups.values {
    guard group.count > 1 else {
      for machine in group { names[machine.id] = machine.name }
      continue
    }
    let plain = group.map { String($0.tagSource.filter { $0.isASCII && ($0.isLetter || $0.isNumber) }).lowercased() }
    var length = 4
    var tags = plain.map { String($0.suffix(length)) }
    while Set(tags).count < tags.count, length < 32 {
      length += 2
      tags = plain.map { String($0.suffix(length)) }
    }
    for (index, machine) in group.enumerated() { names[machine.id] = "\(machine.name.trimmingCharacters(in: .whitespacesAndNewlines)) (\(tags[index]))" }
  }
  return machineNamesWithoutClashes(machines, names)
}

/// A label made in one group can match a name in another ("Studio (abcd)"
/// made for one of two Studios, beside a machine named "Studio (abcd)"). One
/// label of each clash is kept (one shown as it is named, when there is one)
/// and the rest take their whole key, which no other machine shares.
private func machineNamesWithoutClashes(_ machines: [(id: String, tagSource: String, name: String)], _ start: [String: String]) -> [String: String] {
  var names = start
  let byId = Dictionary(machines.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
  let clashes = Dictionary(grouping: names.keys.sorted()) { (names[$0] ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
    .values.filter { $0.count > 1 }
  for ids in clashes {
    let keep = ids.first { names[$0] == byId[$0]?.name } ?? ids[0]
    for id in ids where id != keep {
      let tag = String((byId[id]?.tagSource ?? id).filter { $0.isASCII && ($0.isLetter || $0.isNumber) }).lowercased()
      names[id] = "\((byId[id]?.name ?? id).trimmingCharacters(in: .whitespacesAndNewlines)) (\(tag))"
    }
  }
  return names
}

/// Provider families with an account on the machine, from its account
/// inventory. Nil when the machine did not publish one (nothing to check).
func workNewChatProvidersWithAccounts(_ inventory: AccountMachineInventorySummary?) -> Set<String>? {
  guard let inventory, !inventory.providers.isEmpty else { return nil }
  return Set(inventory.providers.filter { $0.accounts > 0 }.map { providerFamilyKey($0.provider) })
}

/// Whether the chosen model can run on the chosen machine.
enum WorkNewChatModelCheck: Equatable {
  /// The machine has an account for the model's provider, or said nothing.
  case fits
  /// It has none, and no provider of its own has a default model.
  case noAccount
  /// It has none; its first provider's default model runs there.
  case fallback(modelId: String, provider: String)
}

/// A model needs an account on the machine that runs the chat. Reads the
/// machine's account inventory (`machineKey` is its fleet key).
@MainActor
func workNewChatModelCheck(machineKey: String?, provider: String, mode: WorkCursorAvailabilityMode) -> WorkNewChatModelCheck {
  guard let machine = AccountService.shared.machine(forFleetKey: machineKey),
        let available = workNewChatProvidersWithAccounts(machine.inventory),
        !available.contains(providerFamilyKey(provider))
  else { return .fits }
  guard let fallbackProvider = available.sorted().first,
        let fallback = workDefaultModelIdForAvailabilityMode(preferredProvider: fallbackProvider, mode: mode),
        available.contains(providerFamilyKey(fallback.provider))
  else { return .noAccount }
  return .fallback(modelId: fallback.modelId, provider: fallback.provider)
}

/// The machine dropdown beside the lane dropdown: the same solid kit capsule
/// the Hub composer's destination control uses. Its text and icons follow the
/// text size (capped, so a pill never outgrows a row).
struct WorkNewChatMachineDropdown: View {
  let options: [WorkNewChatMachineOption]
  let selected: WorkNewChatMachineOption
  let onSelect: (WorkNewChatMachineOption) -> Void

  @ScaledMetric(relativeTo: .subheadline) private var scaledText: CGFloat = 13

  /// 13 pt at the default size, up to `workPillMaxTextSize`.
  private var textSize: CGFloat { min(scaledText, workPillMaxTextSize) }
  private var scale: CGFloat { textSize / 13 }
  private var pillHeight: CGFloat { (34 * scale).rounded() }

  var body: some View {
    let singleCloudOnly = options.count == 1 && selected.isCloud && selected.refusal == nil
    Group {
      if singleCloudOnly {
        machineLabel(showChevron: false)
          .accessibilityLabel("Machine")
          .accessibilityValue(selected.name)
      } else {
        ADEMenu {
          let connected = options.filter { !$0.isCloud && $0.isLive }
          if !connected.isEmpty {
            Section("Connected") {
              ForEach(connected) { option in
                Button {
                  onSelect(option)
                } label: {
                  Label(option.name, systemImage: option.symbol)
                }
              }
            }
          }
          // ADE Cloud is always here. When free credits are held for GitHub,
          // tapping connects GitHub right away instead of a disabled dead end.
          ForEach(options.filter(\.isCloud)) { option in
            Section {
              if option.needsGitHubForFreeCredits {
                Button {
                  onSelect(option)
                  Task { @MainActor in
                    if option.switchesGitHubForFreeCredits {
                      await GitHubAccountConnection.shared.switchAccount(forCloudLaunch: true)
                    } else {
                      await GitHubAccountConnection.shared.connect(forCloudLaunch: true)
                    }
                  }
                } label: {
                  Label {
                    Text(option.name)
                    Text(option.switchesGitHubForFreeCredits
                      ? "Tap to switch GitHub account for free cloud computers"
                      : "Tap to connect GitHub for free cloud computers")
                  } icon: {
                    Image(systemName: option.symbol)
                  }
                }
              } else {
                Button {
                  onSelect(option)
                } label: {
                  if let refusal = option.refusal {
                    Label {
                      Text(option.name)
                      Text(refusal)
                    } icon: {
                      Image(systemName: option.symbol)
                    }
                  } else {
                    Label(option.name, systemImage: option.symbol)
                  }
                }
                .disabled(option.refusal != nil)
              }
            }
          }
          let notLive = options.filter { !$0.isLive && !$0.isCloud }
          if !notLive.isEmpty {
            Section("Not connected · tap to reconnect") {
              ForEach(notLive) { option in
                Button {
                  onSelect(option)
                } label: {
                  Label(option.name, systemImage: option.symbol)
                }
              }
            }
          }
        } label: {
          machineLabel(showChevron: true)
        }
        .buttonStyle(WorkPillPressStyle(pillHeight: pillHeight))
        .accessibilityLabel("Machine")
        .accessibilityValue(selected.name)
        .accessibilityHint("Choose where this chat runs.")
      }
    }
    .background { WorkPillPlane(height: pillHeight) }
    .frame(minHeight: pillHeight)
    .adeInspectable("Work.NewChat.MachinePill")
  }

  private func machineLabel(showChevron: Bool) -> some View {
    HStack(spacing: (6 * scale).rounded()) {
      Image(systemName: selected.symbol)
        .font(.system(size: (11 * scale).rounded(), weight: .semibold))
        .foregroundStyle(selected.isLive ? ADEColor.textSecondary : ADEColor.textMuted)
      Text(selected.name)
        .font(.system(size: textSize, weight: .semibold))
        // As wide as the name, up to 140: the pill hugs "This computer"
        // instead of stretching, so the lane pill sits right beside it.
        .frame(maxWidth: 140 * scale, alignment: .leading)
        .fixedSize(horizontal: true, vertical: false)
        .foregroundStyle(selected.isLive ? ADEColor.textPrimary : ADEColor.textMuted)
        .lineLimit(1)
      if showChevron {
        Image(systemName: "chevron.up.chevron.down")
          .font(.system(size: (9 * scale).rounded(), weight: .semibold))
          .foregroundStyle(ADEColor.textMuted)
      }
    }
    .padding(.horizontal, (12 * scale).rounded())
    .frame(minHeight: pillHeight)
    .contentShape(Rectangle())
  }
}

/// The New chat pills in rows: each at its ideal width while it fits beside
/// the one before; a pill with less room than `minWidth` (or its ideal width,
/// if smaller) starts the next row, and the last pill on a row takes the
/// squeeze. At the largest text sizes (`wrapsBeforeCutting`) a pill that
/// would be cut starts a row of its own instead. One
/// layout for every arrangement, so no pill is rebuilt (and no menu loses its
/// state) when the row wraps.
struct WorkPillWrapLayout: Layout {
  var spacing: CGFloat = 6
  var lineSpacing: CGFloat = 8
  var minWidth: CGFloat = 120
  /// A pill narrower than its ideal width starts the next row.
  var wrapsBeforeCutting = false

  private func frames(width proposed: CGFloat?, subviews: Subviews) -> (frames: [CGRect], size: CGSize) {
    let ideals = subviews.map { $0.sizeThatFits(.unspecified) }
    let width = proposed ?? (ideals.reduce(0) { $0 + $1.width } + spacing * CGFloat(max(0, ideals.count - 1)))
    var frames: [CGRect] = []
    var rows: [[Int]] = [[]]
    var x: CGFloat = 0
    var y: CGFloat = 0
    var rowHeight: CGFloat = 0
    for (index, ideal) in ideals.enumerated() {
      if x > 0, width - x < (wrapsBeforeCutting ? ideal.width : min(ideal.width, minWidth)) {
        y += rowHeight + lineSpacing
        x = 0
        rowHeight = 0
        rows.append([])
      }
      let w = min(ideal.width, max(0, width - x))
      let h = subviews[index].sizeThatFits(ProposedViewSize(width: w, height: nil)).height
      frames.append(CGRect(x: x, y: y, width: w, height: h))
      rows[rows.count - 1].append(index)
      rowHeight = max(rowHeight, h)
      x += w + spacing
    }
    // Center each pill on its row.
    for row in rows {
      let top = row.map { frames[$0].minY }.min() ?? 0
      let height = row.map { frames[$0].height }.max() ?? 0
      for index in row { frames[index].origin.y = top + (height - frames[index].height) / 2 }
    }
    return (frames, CGSize(width: width, height: y + rowHeight))
  }

  func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
    frames(width: proposal.width, subviews: subviews).size
  }

  func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
    for (index, frame) in frames(width: bounds.width, subviews: subviews).frames.enumerated() {
      subviews[index].place(
        at: CGPoint(x: bounds.minX + frame.minX, y: bounds.minY + frame.minY),
        proposal: ProposedViewSize(width: frame.width, height: frame.height)
      )
    }
  }
}

/// The kit capsule a start pill sits on.
struct WorkPillPlane: View {
  let height: CGFloat

  var body: some View {
    Capsule(style: .continuous)
      .fill(ADEKit.surface)
      .overlay(Capsule(style: .continuous).strokeBorder(ADEKit.edge, lineWidth: 0.75))
      .frame(height: height)
  }
}

/// A start pill when pressed: its capsule lights.
struct WorkPillPressStyle: ButtonStyle {
  var pillHeight: CGFloat = 34

  func makeBody(configuration: Configuration) -> some View {
    configuration.label
      .background {
        Capsule(style: .continuous)
          .fill(ADEColor.textPrimary.opacity(configuration.isPressed ? 0.09 : 0))
          .frame(height: pillHeight)
      }
      .animation(.easeOut(duration: configuration.isPressed ? 0.05 : 0.2), value: configuration.isPressed)
  }
}

// MARK: - The two start pills (the Hub's composer and Work's new chat)

/// Where a new chat starts, as two pills right above the prompt box: the
/// project and its lane, then the computer. Each opens its own sheet
/// (`WorkStartPlaceSheet`, `WorkRunOnSheet`).
struct WorkStartPills: View {
  struct Place: Equatable {
    /// Nil while none is picked.
    var project: String?
    var iconDataUrl: String?
    /// Nil while the first message makes the project ("New project").
    var lane: String?
    var isNewProject = false
  }

  struct RunOn: Equatable {
    var name: String
    var symbol: String
    /// A new DAEX Cloud lane's computer: "Small", "Mac".
    var detail: String?
    var isLive = true
  }

  let place: Place
  let runOn: RunOn
  let disabled: Bool
  let onPlace: () -> Void
  let onRunOn: () -> Void

  @Environment(\.dynamicTypeSize) private var dynamicTypeSize
  @ScaledMetric(relativeTo: .subheadline) private var scaledText: CGFloat = 13.5

  private var textSize: CGFloat { min(scaledText, workPillMaxTextSize) }
  private var scale: CGFloat { textSize / 13.5 }
  private var pillHeight: CGFloat { (36 * scale).rounded() }

  var body: some View {
    // At the largest text sizes each pill takes its own row.
    let layout = dynamicTypeSize.isAccessibilitySize
      ? AnyLayout(VStackLayout(alignment: .leading, spacing: 8))
      : AnyLayout(HStackLayout(spacing: 8))
    layout {
      pill(action: onPlace) {
        if place.isNewProject {
          Image(systemName: "plus")
            .font(.system(size: textSize, weight: .semibold))
            .foregroundStyle(ADEColor.accentText)
        } else if let project = place.project {
          HubProjectIcon(iconDataUrl: place.iconDataUrl, isActive: false, size: (18 * scale).rounded(), name: project)
        } else {
          Image(systemName: "folder")
            .font(.system(size: (12.5 * scale).rounded(), weight: .semibold))
            .foregroundStyle(ADEColor.textMuted)
        }
        words(place.project ?? "Select project", detail: place.lane)
      }
      .accessibilityLabel("Project and lane")
      .accessibilityValue([place.project, place.lane].compactMap { $0 }.joined(separator: ", "))
      .accessibilityHint("Choose the project and lane for this chat.")
      .accessibilityIdentifier("start-pill-place")

      // The computer keeps its words; a long lane name gives way first.
      pill(action: onRunOn) {
        Image(systemName: runOn.symbol)
          .font(.system(size: (12.5 * scale).rounded(), weight: .semibold))
          .foregroundStyle(runOn.isLive ? ADEColor.accentText : ADEColor.textMuted)
        words(runOn.name, detail: runOn.detail)
      }
      .layoutPriority(1)
      .accessibilityLabel("Run on")
      .accessibilityValue([runOn.name, runOn.detail].compactMap { $0 }.joined(separator: ", "))
      .accessibilityHint("Choose the computer this chat runs on.")
      .accessibilityIdentifier("start-pill-run-on")
    }
    // However long the names are, the row reports the container's width.
    .frame(maxWidth: .infinity, alignment: .leading)
    .disabled(disabled)
  }

  private func pill<Content: View>(action: @escaping () -> Void, @ViewBuilder content: () -> Content) -> some View {
    Button(action: action) {
      HStack(spacing: (7 * scale).rounded()) {
        content()
        Image(systemName: "chevron.down")
          .font(.system(size: (10 * scale).rounded(), weight: .semibold))
          .foregroundStyle(ADEColor.textMuted)
      }
      .padding(.horizontal, (12 * scale).rounded())
      .frame(height: pillHeight)
      // A finger's 44 points, past the drawn capsule.
      .contentShape(Rectangle().inset(by: -4))
    }
    .buttonStyle(WorkPillPressStyle(pillHeight: pillHeight))
    .background { WorkPillPlane(height: pillHeight) }
  }

  /// "DAEX", a dot, "New lane": the second word gives way first.
  @ViewBuilder
  private func words(_ title: String, detail: String?) -> some View {
    Text(title)
      .font(.system(size: textSize, weight: .semibold))
      .foregroundStyle(ADEColor.textPrimary)
      .lineLimit(1)
      .layoutPriority(1)
    if let detail {
      Text(verbatim: "\u{00B7}")
        .font(.system(size: textSize, weight: .semibold))
        .foregroundStyle(ADEColor.textMuted)
      Text(detail)
        .font(.system(size: textSize, weight: .medium))
        .foregroundStyle(ADEColor.textSecondary)
        .lineLimit(1)
    }
  }
}

// MARK: - Run on

/// One computer of the Run on sheet, or DAEX Cloud.
struct WorkRunOnRow: Identifiable, Equatable {
  let id: String
  let name: String
  let symbol: String
  /// Its state, the folder when the computer holds two of the project, or
  /// why it can't take this chat.
  var detail: String?
  var isCloud = false
  var isSelected = false
  var isDisabled = false
  var warns = false
  /// The sheet stays after a pick: DAEX Cloud has sizes to choose, and an
  /// offline computer connects first.
  var staysOpen = false
}

/// Offloading inserts a mention and leaves the selected computer alone.
struct WorkOffloadTarget: Identifiable {
  let name: String
  let token: String
  var symbol: String = "desktopcomputer"
  var id: String { token }
}

/// The same choices back Run on, the editable tag and the label saved in a message.
enum WorkCloudOffload {
  static func parts(_ id: String) -> [String] {
    if id == "mac" { return [Brand.cloudName, "Mac"] }
    let base = [Brand.cloudName, "Linux"]
    guard id.hasPrefix("linux?size=") else { return base }
    let key = String(id.dropFirst("linux?size=".count))
    guard let shape = cloudShape(ofKey: key), let kind = shape.kind else { return base }
    let name = cloudPhoneTierLabel(id: key) ?? "\(shape.cpu) CPU · \(cloudGbText(shape.memoryGb)) GB"
    return base + [kind.label, name]
  }

  static func linux(size: String) -> WorkOffloadTarget {
    let id = "linux?size=\(size)"
    return WorkOffloadTarget(name: parts(id).joined(separator: " · "), token: "@cloud:" + id)
  }

  /// Keep typed @ suggestions local, including while the chat's computer is asleep.
  @MainActor static func suggestions(query: String, account: CloudPhoneAccount?) -> [WorkComposerSuggestion] {
    guard let account else { return [] }
    let words = query.lowercased().split { $0.isWhitespace || $0 == ":" }
    var rows: [WorkComposerSuggestion] = []
    func add(_ title: String, _ subtitle: String, _ token: String) {
      let search = "\(title) \(subtitle)".lowercased()
      guard words.allSatisfy({ search.contains($0) }) else { return }
      rows.append(WorkComposerSuggestion(id: "mention:\(token)", kind: .at, title: title,
        subtitle: subtitle, insertText: token, mentionKind: .cloud))
    }
    if let mac = account.macOffer {
      let price = CloudAdPriceWords(account)?.compactRate(CloudMacWords.ratePair(mac), unit: .minute)
        ?? CloudStartWords.macPrice(mac, words: CloudBalanceWords(account), ad: nil)
      add("\(Brand.cloudName) · Mac", "\(CloudMacWords.shapeText(mac)) · \(price)", "@cloud:mac")
    }
    for tier in cloudPhoneTiers(account.catalog) {
      add("\(Brand.cloudName) · Linux · \(tier.kind.label)",
          "\(tier.shortLabel) · \(detail(tier, account: account))", linux(size: tier.id).token)
    }
    return rows
  }

  @MainActor static func detail(_ tier: CloudPhoneTier, account: CloudPhoneAccount?) -> String {
    let rate = CloudAdPriceWords(account)?.compactRate(tier.ratePair) ?? CloudBalanceWords(account).uses(tier)
    return tier.isTier ? "\(tier.cpu) CPU · \(cloudGbText(tier.memoryGb)) GB · \(rate)" : rate
  }
}

struct WorkRunOnSheet: View {
  let rows: [WorkRunOnRow]
  /// The computer a new DAEX Cloud lane starts; nil unless that is picked.
  let computer: CloudComputerChoice?
  let onPick: (WorkRunOnRow) -> Void
  var offloadTargets: [WorkOffloadTarget] = []
  var onOffload: (WorkOffloadTarget) -> Void = { _ in }

  @Environment(\.dismiss) private var dismiss
  @Environment(\.colorScheme) private var colorScheme
  @State private var contentHeight: CGFloat = 320
  @State private var showsAllSizes = false
  @ObservedObject private var cloud = AccountCloudStore.shared

  var body: some View {
    NavigationStack {
      ScrollView {
        VStack(spacing: 10) {
          if offloadTargets.isEmpty {
            ADESettingsRows { ForEach(rows) { machineRow($0) } }
          } else {
            let computers = rows.filter { !$0.isCloud }
            if !computers.isEmpty {
              ADESettingsRows { ForEach(computers) { machineRow($0) } }
            }
            cloudSection
          }
        }
        .padding(.horizontal, 16)
        .padding(.top, 8)
        .padding(.bottom, 20)
        .frame(maxWidth: 560)
        .frame(maxWidth: .infinity)
        .onGeometryChange(for: CGFloat.self, of: { $0.size.height }) { contentHeight = $0 }
      }
      .scrollIndicators(.hidden)
      .scrollBounceBehavior(.basedOnSize)
      .background(ADEColor.pageBackground.ignoresSafeArea())
      .navigationTitle("Run on")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .confirmationAction) {
          Button("Done") { dismiss() }
        }
      }
      .navigationDestination(isPresented: $showsAllSizes) {
        if let computer {
          CloudComputerPage(choice: computer)
            .toolbar {
              ToolbarItem(placement: .confirmationAction) {
                Button("Done") { dismiss() }
              }
            }
        }
      }
    }
    .presentationDetents(showsAllSizes ? [.large] : [.height(contentHeight + 76), .large])
    .presentationDragIndicator(.visible)
    .adeInspectable("Work.RunOn")
  }

  private func machineRow(_ row: WorkRunOnRow) -> some View {
    VStack(alignment: .leading, spacing: 0) {
      rowButton(row)
      if row.isCloud, row.isSelected, let computer {
        CloudSizeChips(choice: computer, onShowAll: { showsAllSizes = true })
          .padding(.leading, ADEKit.inset + 36)
          .padding(.trailing, ADEKit.inset)
          .padding(.bottom, 12)
      }
    }
    .background(row.isSelected ? ADEColor.accent.opacity(0.10) : Color.clear)
  }

  private func pickOffload(_ target: WorkOffloadTarget) {
    onOffload(target)
    dismiss()
  }

  private var cloudSection: some View {
    VStack(spacing: 0) {
      if let cloud = rows.first(where: \.isCloud) {
        machineRow(cloud)
        ADESettingsHairline()
      }
      Menu {
        Section("Let agents offload tasks to Cloud or your computers") {
          ForEach(offloadTargets) { target in
            if target.token == "@cloud:linux" {
              Menu {
                let tiers = cloudPhoneTiers(cloud.account?.catalog)
                ForEach(CloudSizeKind.allCases, id: \.rawValue) { kind in
                  let sizes = tiers.filter { $0.kind == kind }
                  if !sizes.isEmpty {
                    Section(kind.label) {
                      ForEach(sizes) { tier in
                        Button {
                          pickOffload(WorkCloudOffload.linux(size: tier.id))
                        } label: {
                          Label(tier.shortLabel, systemImage: tier.symbol)
                          Text(WorkCloudOffload.detail(tier, account: cloud.account))
                        }
                      }
                    }
                  }
                }
              } label: { Label(target.name, systemImage: "cloud.fill") }
              .disabled(cloudPhoneTiers(cloud.account?.catalog).isEmpty)
            } else {
              Button { pickOffload(target) } label: {
                Label(target.name, systemImage: target.token == "@cloud:mac" ? "apple.logo" : target.symbol)
                if target.token.hasPrefix("@mac:") { Text("Online") }
                if target.token == "@cloud:mac", let offer = cloud.account?.macOffer {
                  Text(CloudStartWords.mac(offer, words: CloudBalanceWords(cloud.account), ad: CloudAdPriceWords(cloud.account)))
                }
              }
            }
          }
        }
      } label: {
        HStack(spacing: 12) {
          Image(systemName: "icloud.and.arrow.up")
            .font(.system(size: 17))
            .foregroundStyle(ADEColor.accentText)
            .frame(width: 24)
          VStack(alignment: .leading, spacing: 2) {
            Text("Offload work to…").font(.body.weight(.medium)).foregroundStyle(ADEColor.textPrimary)
            Text("Cloud or your computers").font(.footnote).foregroundStyle(ADEColor.textSecondary)
          }
          .frame(maxWidth: .infinity, alignment: .leading)
          Image(systemName: "chevron.right")
            .font(.footnote.weight(.semibold))
            .foregroundStyle(ADEColor.textSecondary)
        }
        .padding(.horizontal, ADEKit.inset)
        .padding(.vertical, 10)
        .frame(minHeight: 54)
        .contentShape(Rectangle())
      }
      .buttonStyle(ADEKitRowButtonStyle())
    }
    .background {
      TextingSky(image: "TextingSkyStrip")
        .overlay {
          LinearGradient(
            colors: colorScheme == .dark
              ? [settingsProviderHexColor(0x100E1C).opacity(0.68), settingsProviderHexColor(0x131022).opacity(0.84)]
              : [Color.white.opacity(0.80), Color.white.opacity(0.90)],
            startPoint: .topLeading, endPoint: .bottomTrailing
          )
        }
        .allowsHitTesting(false)
    }
    .adeKitCard(padding: nil)
  }

  private func rowButton(_ row: WorkRunOnRow) -> some View {
    Button {
      onPick(row)
      if !row.staysOpen { dismiss() }
    } label: {
      HStack(spacing: 12) {
        Image(systemName: row.symbol)
          .font(.system(size: 17, weight: .regular))
          .foregroundStyle(row.isCloud ? ADEColor.accentText : ADEColor.textSecondary)
          .frame(width: 24)
        VStack(alignment: .leading, spacing: 2) {
          Text(row.name)
            .font(.body.weight(row.isSelected ? .semibold : row.isCloud ? .medium : .regular))
            .foregroundStyle(ADEColor.textPrimary)
            .lineLimit(1)
          if let computer, row.isCloud, row.isSelected, row.detail == nil {
            CloudComputerSpecLine(choice: computer)
          } else if let detail = row.detail {
            Text(detail)
              .font(.footnote)
              .foregroundStyle(row.warns ? ADEColor.warning : ADEColor.textSecondary)
              .fixedSize(horizontal: false, vertical: true)
          }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        Image(systemName: "checkmark")
          .font(.system(size: 15, weight: .semibold))
          .foregroundStyle(ADEColor.accentText)
          .opacity(row.isSelected ? 1 : 0)
          .accessibilityHidden(true)
      }
      .padding(.horizontal, ADEKit.inset)
      .padding(.vertical, 10)
      .frame(minHeight: 54)
    }
    .buttonStyle(ADEKitRowButtonStyle())
    .disabled(row.isDisabled)
    .accessibilityAddTraits(row.isSelected ? .isSelected : [])
    .accessibilityIdentifier("run-on-\(row.id)")
  }
}

extension View {
  /// The Run on sheet, held by the screen that owns the pick: an iPhone Duo
  /// unfold draws the pills again, and a sheet they held would close.
  func workRunOnSheet(
    isPresented: Binding<Bool>,
    computer: CloudComputerChoice?,
    onDismiss: @escaping () -> Void = {},
    rows: @escaping () -> [WorkRunOnRow],
    onPick: @escaping (WorkRunOnRow) -> Void,
    offloadTargets: [WorkOffloadTarget] = [],
    onOffload: @escaping (WorkOffloadTarget) -> Void = { _ in }
  ) -> some View {
    sheet(isPresented: isPresented, onDismiss: onDismiss) {
      WorkRunOnSheet(rows: rows(), computer: computer, onPick: onPick, offloadTargets: offloadTargets, onOffload: onOffload)
    }
  }
}
