import Combine
import OSLog
import SwiftUI
import UIKit

private let cloudPaneLog = Logger(subsystem: "com.ade.ios", category: "cloud-pane")

/// The phone's ADE Cloud page: the mirror of the desktop's Settings › ADE
/// Cloud dashboard (`settings/cloudDashboard/CloudDashboard.tsx`), in the
/// same order and words, drawn with ADEKit (flat, cheap in lists):
///
/// 1. the plan, hours left (of N, resets <UTC date>), earned hours, extra
///    hours, the forecast, disk and computers;
/// 2. every lane and every computer the account pays for (a computer with no
///    lane says "No lane"): size, disk, state, last run;
/// 3. the plans side by side (what each includes, the current one marked);
/// 4. the sizes (CPU, memory, disk limit, what it runs, rate, how long the
///    hours left last there);
/// 5. the sign-ins cloud computers use, one row per provider;
/// 6. what agents are always allowed to start.
///
/// App Store rule: the iPhone app never offers to buy or change a plan, shows
/// no price, links to no checkout and says nowhere where to change a plan.
/// The plans card says only what each plan includes.
///
/// Two ways in, both behind `sync.cloudAvailable && sync.cloudSupported`:
/// Work › ⋯ › ADE Cloud (this sheet) and Settings › ADE Cloud
/// (`CloudSettingsPage`). Reads go to the machine the phone is connected to
/// (`cloud.read`); with none, the phone reads the account server itself. A
/// computer's actions (sleep, wake, size, free, clear caches, keep, update,
/// delete) work with no computer of the person's own: they go to the account
/// server with the phone's own sign-in, the same routes the desktop uses
/// (sleep, wake and a no-lane delete still go through a connected machine's
/// `cloud.write`). The account's ADE Cloud is the same from any device.
///
/// Layouts: on a phone and the Duo's outer display, one page that pushes a
/// computer. On the inner display held as a book, the page on the left and
/// the computer on the right; held as a laptop, what you read on the top half
/// and what you tap on the bottom half. A computer the person opened stays
/// open through a fold or a turn, with what is pushed on its page.
struct CloudPaneSheet: View {
  @StateObject private var store: CloudPaneStore
  /// The computer the person opened, by id; its page is the same one pushed
  /// over the dashboard and beside it.
  @State private var path: [String] = []
  /// Counts the computers picked over an open one; each gets a stack of its own.
  @State private var picks = 0
  @Environment(\.dismiss) private var dismiss
  @Environment(\.duoLayout) private var duo

  init(syncService: SyncService) {
    _store = StateObject(wrappedValue: CloudPaneStore(syncService: syncService))
  }

  #if DEBUG
  init(store: CloudPaneStore) {
    _store = StateObject(wrappedValue: store)
  }
  #endif

  var body: some View {
    DuoLocalFoldReader { fold, size, landscape in
      let family = duo.family(landscape: landscape)
      let isLaptop = family == .tall && fold.isStacked
      ZStack {
        // Behind the laptop layout, not gone: held flat again, the phone shows
        // the same page at the same place.
        pages(beside: family == .wide, fold: fold, size: size)
          .opacity(isLaptop ? 0 : 1)
          .allowsHitTesting(!isLaptop)
          .accessibilityHidden(isLaptop)
        if isLaptop { laptopLayout(fold: fold) }
      }
    }
    .task { await store.load() }
    .cloudLaneActionsHost()
  }

  /// The dashboard and the open computer: beside each other, or one pushed
  /// over the other.
  private func pages(beside: Bool, fold: DuoFold, size: CGSize) -> some View {
    let listWidth: CGFloat = {
      if case .sideBySide(let rect) = fold, rect.minX > 240 { return rect.minX }
      return min(380, size.width * 0.42)
    }()
    return HStack(spacing: 0) {
      if beside {
        NavigationStack {
          CloudDashboardScreen(store: store, onClose: { dismiss() }, pushes: false, onOpenComputer: { openComputer($0, beside: true) })
        }
        .frame(width: listWidth)
        DuoSeam(axis: .vertical, foldRect: fold.frame)
      }
      NavigationStack(path: $path) {
        Group {
          if !beside {
            CloudDashboardScreen(store: store, onClose: { dismiss() }, pushes: true, onOpenComputer: { openComputer($0, beside: false) })
          } else if path.isEmpty {
            firstComputer
          } else {
            // Under the open computer's page, never seen.
            ADEColor.pageBackground.ignoresSafeArea()
          }
        }
        .navigationDestination(for: String.self) { id in
          CloudMachineScreen(store: store, instanceId: id, pops: !beside)
            // Beside the dashboard there is nothing to go back to.
            .navigationBarBackButtonHidden(beside)
        }
      }
      .id(picks)
    }
    // The open computer was deleted, or moved to a new one: the page beside the
    // list follows the row that is selected now.
    .onChange(of: store.selectedId) { _, id in
      guard beside, !path.isEmpty, path.first != id else { return }
      picks += 1
      path = id.map { [$0] } ?? []
    }
  }

  /// Beside the dashboard before the person opened a computer.
  @ViewBuilder
  private var firstComputer: some View {
    if let id = store.selectedId {
      CloudMachineScreen(store: store, instanceId: id, pops: false)
    } else if store.phase == .loading {
      ADELoadingStateView(title: "Loading computer…")
        .adeAtmosphericBackground(.subtle, accent: CloudBrandColor.mark)
    } else {
      CloudPickPrompt()
    }
  }

  private func openComputer(_ id: String, beside: Bool) {
    // A new stack shows the computer at once, without what was pushed on the
    // last one's page.
    if beside || !path.isEmpty { picks += 1 }
    path = [id]
    store.selectedId = id
  }

  private func laptopLayout(fold: DuoFold) -> some View {
    let topHeight = fold.frame?.minY ?? 320
    return VStack(spacing: 0) {
      NavigationStack {
        ScrollView {
          Group {
            if let machine = store.selected {
              CloudMachineFacts(store: store, machine: machine)
            } else if store.phase == .loading && store.account == nil {
              ADELoadingStateView(title: "Loading \(Brand.cloudName)…")
                .containerRelativeFrame(.vertical) { height, _ in max(0, height - 32) }
            } else {
              VStack(alignment: .leading, spacing: 16) {
                CloudHero(store: store, showsBillingNotice: true)
                CloudCodeRow(store: store)
                // The Free Models switch and its daily allowance, as on the full page.
                CloudFreeModelsCard(pageAccount: store.account, syncService: store.syncService)
              }
            }
          }
          .frame(maxWidth: ADESettingsPageLayout.readingWidth)
          .frame(maxWidth: .infinity)
          .padding(16)
        }
        .scrollIndicators(.hidden)
        .adeAtmosphericBackground(.sheet, accent: CloudBrandColor.mark)
        .navigationTitle(store.selected.map { store.displayName(for: $0) } ?? "\(Brand.cloudName)")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
          ToolbarItem(placement: .topBarTrailing) {
            Button(role: .close) { dismiss() }
              .accessibilityLabel("Close \(Brand.cloudName)")
          }
        }
      }
      .frame(height: topHeight)
      DuoSeam(axis: .horizontal, foldRect: fold.frame)
      // Its own stack, so an asleep lane's "Open its work" pushes the lane's
      // saved work into this half. The bar shows only on that pushed page.
      NavigationStack {
        ScrollView {
          VStack(alignment: .leading, spacing: 14) {
            if let machine = store.selected {
              CloudMachineControls(store: store, machine: machine)
            }
            ADEEyebrow("Lanes and computers")
            CloudMachineChips(store: store) { openComputer($0, beside: false) }
          }
          .frame(maxWidth: ADESettingsPageLayout.readingWidth, alignment: .leading)
          .frame(maxWidth: .infinity)
          .padding(16)
        }
        .scrollIndicators(.hidden)
        .adeAtmosphericBackground(.subtle, accent: CloudBrandColor.mark)
        .toolbar(.hidden, for: .navigationBar)
      }
    }
  }
}

/// Settings › ADE Cloud: the same page, pushed in Settings' own stack (the
/// desktop's sidebar tab). Settings shows the row only with access.
struct CloudSettingsPage: View {
  @StateObject private var store: CloudPaneStore

  init(syncService: SyncService) {
    _store = StateObject(wrappedValue: CloudPaneStore(syncService: syncService))
  }

  var body: some View {
    // The dashboard caps its content inside the full-width scroll view, including in Settings.
    CloudDashboardScreen(store: store, onClose: nil, pushes: true)
      .settingsPageClose()
      .task { await store.load() }
      .cloudLaneActionsHost()
  }
}

/// A cloud lane's "Manage computer": the same `CloudMachineScreen` as ADE
/// Cloud's dashboard, for one computer. It shows the computer's state, size,
/// disk and last run; opens the lane's work (at rest when the computer is
/// asleep); sleeps or wakes it; changes its size; frees its computer (the
/// lane stays); clears its caches; deletes the lane (with its computer, from
/// the account, no wake); and downloads the lane's saved work. All of it
/// works with no computer of the person's own.
struct CloudLaneManageSheet: View {
  @StateObject private var store: CloudPaneStore
  let instanceId: String
  let showsOpenWork: Bool
  @Environment(\.dismiss) private var dismiss

  init(syncService: SyncService, instanceId: String, showsOpenWork: Bool = true) {
    _store = StateObject(wrappedValue: CloudPaneStore(syncService: syncService))
    self.instanceId = instanceId
    self.showsOpenWork = showsOpenWork
  }

  var body: some View {
    NavigationStack {
      CloudMachineScreen(store: store, instanceId: instanceId, showsOpenWork: showsOpenWork)
        .toolbar {
          // The trailing side, as Settings' close: on the Duo it sits on the edge bar.
          ToolbarItem(placement: .topBarTrailing) {
            Button(role: .close) { dismiss() }
              .accessibilityLabel("Close")
          }
        }
    }
    .task { await store.load() }
    .cloudLaneActionsHost()
  }
}

// MARK: - Store

@MainActor
final class CloudPaneStore: ObservableObject {
  enum Phase: Equatable { case loading, loaded, failed(String) }

  @Published private(set) var phase: Phase = .loading
  @Published private(set) var machines: [CloudPhoneMachine] = []
  @Published private(set) var account: CloudPhoneAccount?
  /// The saved always-allow rules; nil before the read.
  @Published private(set) var alwaysAllow: [CloudAgentAlwaysAllowRule]? {
    didSet { if alwaysAllow != nil { alwaysAllowError = nil } }
  }
  /// Why the always-allow rules could not be read; the card shows it in
  /// place of "Reading…". Nil once they are read.
  @Published private(set) var alwaysAllowError: String?
  /// Why saving or removing an always-allow rule failed; shown only on the
  /// Always allowed list, separate from computer-action errors.
  @Published var alwaysAllowActionError: String?
  /// The account's sign-ins (`providerLogins.status`); nil before the read,
  /// on an older machine, or when it can't be read.
  @Published private(set) var signIns: ProviderLoginsPhoneStatus?
  @Published private(set) var signInsUnreadable = false
  @Published private(set) var signInsSaving = false
  /// The computer a two-pane layout shows; the first one until the person picks.
  @Published var selectedId: String?
  /// An action running on a computer, by instance id (its buttons wait).
  @Published private(set) var busy: Set<String> = []
  @Published var actionError: String?
  /// One clock per read: "ran 3 h ago" moves when the list is read again.
  @Published private(set) var now = Date()
  /// Bumped by each pull to refresh: cards with reads of their own read again.
  @Published private(set) var refreshes = 0

  let syncService: SyncService

  /// Fixture screens (`-adePreviewScreen duo-cloud…`) hold their data and read nothing.
  private var isFixture = false
  private var signInsWatch: AnyCancellable?
  /// Bumped by each sign-ins read and write: only the newest one's answer lands.
  private var signInsRequest = 0

  /// The cards `AccountCloudStore` and the computer list don't hold, as they
  /// were last read (`ScreenMemory`), so the page opens whole.
  private struct Known {
    var alwaysAllow: [CloudAgentAlwaysAllowRule]?
    var signIns: ProviderLoginsPhoneStatus?
  }

  /// Whose answers they are; nil for a fixture, which keeps nothing.
  private var memoryScope: String?

  private func remember() {
    guard let memoryScope, memoryScope == syncService.accountComputerScope else { return }
    ScreenMemory.shared.store(
      Known(alwaysAllow: alwaysAllow, signIns: signIns),
      "cloud-pane",
      scope: memoryScope
    )
  }

  init(syncService: SyncService) {
    self.syncService = syncService
    let scope = syncService.accountComputerScope
    memoryScope = scope
    isDirect = Self.readsDirect(syncService)
    if let known: Known = ScreenMemory.shared.value("cloud-pane", scope: scope) {
      alwaysAllow = known.alwaysAllow
      signIns = known.signIns
    }
    // The last known state at once (the app's own account read and computer
    // list, both from the account server); `load` reads the page again.
    account = AccountCloudStore.shared.account
    let known = syncService.cloudServerInstances.filter { !$0.isGone }.compactMap(cloudPhoneMachine(from:))
    if !known.isEmpty {
      machines = Self.ordered(known, now: now)
      selectedId = machines.first?.instanceId
    }
    // A sign-in saved or applied on the machine shows at once (its push), not on the next open.
    signInsWatch = syncService.$providerLoginsRevision
      .dropFirst()
      .removeDuplicates()
      .sink { [weak self] _ in
        Task { @MainActor in await self?.reloadSignIns() }
      }
  }

  #if DEBUG
  init(syncService: SyncService, fixtureList: CloudPhoneList, alwaysAllow: [CloudAgentAlwaysAllowRule], signIns: ProviderLoginsPhoneStatus? = nil, now: Date = Date()) {
    self.syncService = syncService
    isFixture = true
    machines = CloudPaneStore.ordered(fixtureList.machines, now: now)
    account = fixtureList.account
    self.alwaysAllow = alwaysAllow
    self.signIns = signIns
    self.now = now
    selectedId = machines.first?.instanceId
    phase = .loaded
  }
  #endif

  var selected: CloudPhoneMachine? {
    machines.first { $0.instanceId == selectedId } ?? machines.first
  }

  func machine(_ id: String) -> CloudPhoneMachine? { machines.first { $0.instanceId == id } }

  /// Display name for a computer on the Cloud page: for a borrowed computer,
  /// uses its borrowing chat's title when this phone knows it.
  func displayName(for machine: CloudPhoneMachine) -> String {
    let chatTitle = machine.runnerChatId.flatMap { syncService.cloudChatTitle(chatId: $0) }
    return machine.displayName(chatTitle: chatTitle)
  }

  /// The sizes the account is offered.
  var tiers: [CloudPhoneTier] { cloudPhoneTiers(account?.catalog) }
  /// Every size in the catalog, for a computer that already runs at one.
  var allSizes: [CloudPhoneTier] { cloudAllSizes(account?.catalog) }
  /// The account's unit (`CloudBalanceWords`).
  var words: CloudBalanceWords { CloudBalanceWords(account) }
  /// The hours left now, earned hours too (what the sizes card counts); nil before the account is read or during a GitHub hold.
  var hoursLeftMilli: Int? { account?.displayHoursLeftMilli }

  /// The phone may change things on this machine (a controlling device).
  var canWrite: Bool { syncService.canInvokeRemoteAction("cloud.write") }

  /// No connected computer runs this page: the phone reads the account
  /// server itself (`/cloud/account`, `/cloud/instances`, `/cloud/limits`,
  /// `/cloud/sign-ins`), and acts on each computer there too.
  @Published private(set) var isDirect = false
  /// Why the direct read of the account's computers failed; nil once it worked.
  @Published private(set) var instancesError: String?
  /// The revision of the always-allow rules a direct write names (`ifRevision`).
  /// Rules kept from the last visit or read through a computer have none
  /// (`knowsAlwaysAllowRevision`); nil is also the server's, with nothing saved.
  private var alwaysAllowRevision: String?
  private var knowsAlwaysAllowRevision = false
  /// Counts the starts and ends of direct writes: a read that began before one
  /// is older than what it changed.
  private var alwaysAllowWrites = 0

  /// The person may remove always-allow rules: through a connected
  /// computer, or straight on the account with their own sign-in.
  var canWriteAlwaysAllow: Bool { isDirect || canWrite }

  /// Whether this page reads the account server itself.
  static func readsDirect(_ sync: SyncService) -> Bool {
    // A link that dials again on a return to the app answers in a moment.
    !sync.cloudSupported || sync.presentedConnectionState != .connected
  }

  func reload() async {
    if isFixture { return }
    await readPage()
    // A computer with no lane may be one a scout just moved to: until the scouts say so, it reads as nobody's.
    let scouts = BotsStore.shared
    if machines.contains(where: { $0.noLane && scouts.cloudScout(instanceId: $0.instanceId, machineKey: $0.machineKey) == nil }) {
      await scouts.reload()
    }
  }

  private func readPage() async {
    if Self.readsDirect(syncService) {
      await reloadDirect()
      return
    }
    isDirect = false
    instancesError = nil
    do {
      // The full list: each computer's lane, size, disk parts and last run,
      // and the whole account. An older brain ignores `detail` and sends its
      // summary, which the page shows with fewer facts.
      let list = try await syncService.cloudRead("list", args: ["detail": "full"], as: CloudPhoneList.self)
      now = Date()
      machines = Self.ordered(list.machines, now: now)
      CloudLaneComputerLabels.note(list.machines)
      account = list.account
      if selectedId == nil || machine(selectedId!) == nil { selectedId = machines.first?.instanceId }
      phase = .loaded
    } catch {
      // The computer can't answer for the account: read it directly. With a
      // sign-in, also over a list already shown: the computer that answered
      // before may be the one that just went to sleep, and its old row
      // would keep showing it awake.
      if machines.isEmpty || AccountService.shared.isSignedIn {
        await reloadDirect()
        return
      }
    }
    await readAlwaysAllowThroughComputer()
    await reloadSignIns()
  }

  /// A pull to refresh: the page, and each card's own read.
  func refresh() async {
    refreshes += 1
    await reload()
    await loadMoves()
  }

  /// The page's first read, then the moves once (a move started on another device shows).
  func load() async {
    await reload()
    await loadMoves()
  }

  /// The page from the account server, with this phone's own sign-in.
  private func reloadDirect() async {
    isDirect = true
    guard let client = await syncService.cloudServerClient() else {
      phase = .failed("Sign in to \(Brand.name) to see \(Brand.cloudName).")
      return
    }
    async let accountRead = AccountCloudStore.shared.readAccountForPage(client)
    // The computers' read keeps its failure: the lanes card shows the
    // server's sentence then, never "No cloud lanes yet".
    async let instancesRead: Result<[CloudServerInstance], Error> = {
      do { return .success(try await client.instances()) } catch { return .failure(error) }
    }()
    alwaysAllowError = nil
    let alwaysAllowWritesBefore = alwaysAllowWrites
    async let alwaysAllowRead = client.alwaysAllowed()
    let (account, instancesResult) = await (accountRead, instancesRead)
    // One list never forgets a computer (`cloudInstancesAfterList`): one it
    // leaves out stays until its own read answers 404 or deleted. The page's
    // first read starts from the phone's own list.
    var instances: [CloudServerInstance]?
    if let listed = try? instancesResult.get() {
      let previous = serverInstances.isEmpty ? syncService.cloudServerInstances : Array(serverInstances.values)
      instances = await cloudInstancesAfterList(previous: previous, listed: listed) { @MainActor id in
        await SyncService.cloudOwnRead(client, instanceId: id)
      }
    }
    if case .failure(let error) = instancesResult {
      instancesError = cloudPhoneWords(cloudServerFailureMessage(error)) ?? "\(Brand.cloudName) couldn't list your computers. Try again in a moment."
      cloudPaneLog.notice("cloud_pane read=instances failed error=\(CrashReporting.redactedErrorDescription(error), privacy: .public)")
    } else {
      instancesError = nil
    }
    now = Date()
    if let account { self.account = account }
    if let instances {
      let live = instances.filter { !$0.isGone }
      serverInstances = Dictionary(live.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
      let list = live.compactMap(cloudPhoneMachine(from:))
      machines = Self.ordered(list, now: now)
      if selectedId == nil || machine(selectedId!) == nil { selectedId = machines.first?.instanceId }
    }
    if account == nil, instances == nil {
      if machines.isEmpty, self.account == nil { phase = .failed("\(Brand.cloudName) didn't answer. Check the connection, then try again.") }
    } else {
      phase = .loaded
    }
    do {
      let state = try await alwaysAllowRead
      if alwaysAllowWritesBefore == alwaysAllowWrites { showAlwaysAllow(state) }
    } catch CloudServerClient.Failure.noAccess {
      // An older server has no such route.
      alwaysAllowError = "This \(Brand.cloudName) server can't show this list yet."
    } catch {
      alwaysAllowError = cloudServerFailureMessage(error)
      cloudPaneLog.notice("cloud_pane read=always_allow failed error=\(CrashReporting.redactedErrorDescription(error), privacy: .public)")
    }
    signIns = nil
  }

  /// The always-allow rules through the connected computer. A failed read
  /// gives the card its reason in place of "Reading…".
  private func readAlwaysAllowThroughComputer() async {
    alwaysAllowError = nil
    do {
      alwaysAllow = try await syncService.cloudRead("limits", as: CloudAlwaysAllowed.self).alwaysAllow
      knowsAlwaysAllowRevision = false
      remember()
    } catch {
      alwaysAllowError = cloudPhoneWords(error.localizedDescription) ?? "\(Brand.name) couldn't read this list."
      cloudPaneLog.notice("cloud_pane read=always_allow failed error=\(CrashReporting.redactedErrorDescription(error), privacy: .public)")
    }
  }

  /// Lanes first, then borrowed computers, then computers with no lane (awake and most recent first in each group).
  static func ordered(_ machines: [CloudPhoneMachine], now: Date) -> [CloudPhoneMachine] {
    func group(_ machine: CloudPhoneMachine) -> Int {
      if machine.lane != nil { return 0 }
      if machine.isBorrowed { return 1 }
      return machine.noLane ? 2 : 0
    }
    return machines.sorted { lhs, rhs in
      let lg = group(lhs), rg = group(rhs)
      if lg != rg { return lg < rg }
      if lhs.isAwake != rhs.isAwake { return lhs.isAwake }
      let left = lhs.lastActiveAtMs ?? 0
      let right = rhs.lastActiveAtMs ?? 0
      if left != right { return left > right }
      return lhs.displayName.localizedCaseInsensitiveCompare(rhs.displayName) == .orderedAscending
    }
  }

  func reloadSignIns() async {
    guard !isFixture else { return }
    guard syncService.supportsRemoteAction("providerLogins.status") else {
      signIns = nil
      return
    }
    signInsRequest += 1
    let request = signInsRequest
    do {
      let status = try await ProviderLoginsPhoneStatus.read(on: syncService)
      guard request == signInsRequest else { return }
      signIns = status
      signInsUnreadable = false
      remember()
    } catch {
      guard request == signInsRequest else { return }
      signInsUnreadable = signIns == nil
    }
  }

  /// "Share my sign-ins with ADE Cloud": the one switch for all.
  func setSignInsShared(_ on: Bool) async {
    guard !signInsSaving else { return }
    signInsSaving = true
    defer { signInsSaving = false }
    actionError = nil
    signInsRequest += 1
    let request = signInsRequest
    do {
      let status = try await ProviderLoginsPhoneStatus.write("setCloudAll", args: ["on": on], on: syncService)
      if request == signInsRequest { signIns = status }
    } catch {
      actionError = SyncUserFacingError.message(for: error)
      ADEHaptics.error()
    }
  }

  /// One write on a computer; the list reads again after it.
  func run(_ action: String, on machine: CloudPhoneMachine, args: [String: Any] = [:]) async {
    busy.insert(machine.instanceId)
    defer { busy.remove(machine.instanceId) }
    actionError = nil
    do {
      var input = args
      input["machine"] = machine.instanceId
      _ = try await syncService.cloudWrite(action, args: input, as: CloudPhoneAck.self)
      ADEHaptics.success()
    } catch {
      actionError = cloudPhoneWords(error.localizedDescription) ?? "\(Brand.cloudName) couldn't do that."
      ADEHaptics.error()
    }
    await reload()
  }

  // MARK: Actions on one computer

  /// The phone can act on a computer: through the connected computer's
  /// `cloud.write`, or with its own sign-in straight on the account server
  /// (no computer of the person's own needed).
  /// A fixture screen shows the actions too (they do nothing there).
  var canManage: Bool { isFixture || canWrite || AccountService.shared.isSignedIn }

  /// Every action asks the account server with the phone's own sign-in: it
  /// is the account's, the same from any device. Only a phone that isn't
  /// signed in to ADE sends sleep, wake and a no-lane delete through the
  /// connected computer. Through the computer, a sleep of that same computer
  /// never answered: it slept mid-call and the page kept showing it awake.
  private var writesThroughComputer: Bool { !isDirect && canWrite && !AccountService.shared.isSignedIn }

  /// The account server's rows from the last direct read, by id.
  @Published private(set) var serverInstances: [String: CloudServerInstance] = [:]

  /// The account server's row for a computer (its update facts): this page's
  /// last direct read, else the phone's own read of the account's computers.
  func serverInstance(_ instanceId: String) -> CloudServerInstance? {
    serverInstances[instanceId] ?? syncService.cloudServerInstances.first { $0.id == instanceId }
  }

  /// The scout a computer was made for: an older machine's list doesn't say, the phone's own does.
  func botId(of machine: CloudPhoneMachine) -> String? {
    machine.botId ?? serverInstance(machine.instanceId)?.botId
  }

  /// Macs this phone stopped (its own Stop now), for the stop's words.
  @Published private(set) var stoppedByYou: Set<String> = []

  func sleep(_ machine: CloudPhoneMachine) async {
    if machine.isMac { stoppedByYou.insert(machine.instanceId) }
    if writesThroughComputer { return await run("sleep", on: machine) }
    await act(on: machine) { client in
      try await client.sleep(instanceId: machine.instanceId)
      return nil
    }
  }

  func wake(_ machine: CloudPhoneMachine) async {
    stoppedByYou.remove(machine.instanceId)
    // The person's own Wake or Start (the computer's screen): Pricing v3 counts it as use.
    await cloudNotePersonStart(instanceId: machine.instanceId)
    if writesThroughComputer { return await run("wake", on: machine) }
    await act(on: machine) { client in
      try await client.start(instanceId: machine.instanceId)
      return nil
    }
  }

  /// "Sign in again" on a computer that lost its DAEX sign-in.
  func signIn(_ machine: CloudPhoneMachine) async {
    let sync = syncService
    await signInCloudComputerAgain(instanceId: machine.instanceId, name: machine.displayName, sync: sync)
    await reload()
  }

  /// Deletes a computer that holds no lane, and takes it off the account's machines.
  func deleteComputer(_ machine: CloudPhoneMachine) async {
    if !machine.isBorrowed {
      busy.insert(machine.instanceId)
      let refusal = await cloudScoutDeleteRefusal(instanceId: machine.instanceId, machineKey: machine.machineKey, botId: botId(of: machine))
      busy.remove(machine.instanceId)
      if let refusal {
        actionError = refusal
        ADEHaptics.error()
        return
      }
    }
    if writesThroughComputer {
      await run("delete", on: machine)
      if actionError == nil { CloudLaneActions.shared.deleted(instanceId: machine.instanceId) }
      return
    }
    await act(on: machine, title: "Deleted \(displayName(for: machine))", gone: true) { client in
      try await cloudDeleteComputer(instanceId: machine.instanceId, machineKey: machine.machineKey, isBorrowed: machine.isBorrowed, client: client)
    }
  }

  /// "Keep the lane, free its computer": the work is pushed, the computer
  /// goes, the lane and its chats stay. It takes minutes.
  func freeComputer(_ machine: CloudPhoneMachine) async {
    let name = machine.displayName
    var reason: String?
    let worked = await act(on: machine, title: CloudComputerActionWords.freed(name, mac: machine.isMac), failureTitle: CloudComputerActionWords.kept(name, mac: machine.isMac), gone: true) { client in
      let outcome = await client.freeLane(instanceId: machine.instanceId)
      if !outcome.ok { reason = cloudPhoneWords(outcome.message) }
      return outcome
    }
    freeFailures[machine.instanceId] = worked ? nil : (reason ?? "")
  }

  /// Computers whose free (push the work, then delete) failed this run, with
  /// the free's own reason ("" when it gave none): their page offers the
  /// plain delete, so a computer that can't push (a Mac that can't tell
  /// whether its agent works) can still go.
  @Published private(set) var freeFailures: [String: String] = [:]

  /// "Delete anyway" after a failed free: an account delete by the
  /// computer's id. It never wakes the computer and pushes nothing; the lane
  /// and its chats stay (the server takes the lane's branch from its row).
  func deleteWithoutSaving(_ machine: CloudPhoneMachine) async {
    let what = machine.isMac ? "the Mac of \(machine.displayName)" : "\(machine.displayName)'s computer"
    let next = machine.isMac ? "Your next message starts a new Mac." : "Your next message makes a new computer."
    let worked = await act(on: machine, title: "Deleted \(what)", gone: true) { client in
      guard try await client.deleteInstanceConfirmed(machine.instanceId, keepLane: machine.lane != nil) else {
        return CloudComputerOutcome(ok: false, message: "\(Brand.cloudName) took the delete but hasn't finished it yet. Check again in a minute; if it is still there, delete it again.")
      }
      return CloudComputerOutcome(ok: true, message: machine.lane != nil ? "The lane and its chats stay. \(next)" : "")
    }
    if worked { freeFailures[machine.instanceId] = nil }
  }

  /// A size of the same kind, now: the computer restarts on it.
  func changeSize(_ machine: CloudPhoneMachine, to tier: CloudPhoneTier) async {
    await act(on: machine, title: "Changing \(machine.displayName) to \(tier.label)") { client in
      await client.changeSize(instanceId: machine.instanceId, to: tier)
    }
  }

  /// Grows the disk of a Linux computer; it restarts on the bigger disk.
  func growDisk(_ machine: CloudPhoneMachine, toGb: Int) async {
    await act(on: machine, title: "Growing \(machine.displayName)'s disk to \(toGb) GB") { client in
      await client.growDisk(instanceId: machine.instanceId, toGb: toGb)
    }
  }

  func clearCaches(_ machine: CloudPhoneMachine) async {
    await act(on: machine, title: "Cleared caches on \(machine.displayName)") { client in
      await client.clearCaches(instanceId: machine.instanceId)
    }
  }

  /// "Delete anyway" for a computer the idle cleanup kept (ADE-223): an
  /// account call by its id. It never wakes the computer and saves or pushes
  /// nothing. A computer made for a lane keeps its lane and chats (the server
  /// takes the lane's branch from its own row); one with no lane gets a plain
  /// delete, since the server refuses to keep a lane it doesn't have.
  func deleteHeld(_ machine: CloudPhoneMachine, words: CloudIdleHeldWords) async {
    await act(on: machine, title: words.deletedTitle, gone: true) { client in
      guard try await client.deleteInstanceConfirmed(machine.instanceId, keepLane: words.hasLane, keepChats: !words.hasLane) else {
        return CloudComputerOutcome(ok: false, message: "Try again in a moment.")
      }
      return words.deletedDetail.map { CloudComputerOutcome(ok: true, message: $0) }
    }
  }

  /// "Keep it": the idle cleanup's clock starts again, with no wake.
  func keep(_ machine: CloudPhoneMachine) async {
    await act(on: machine, title: "Kept \(machine.displayName)") { _ in
      if let failure = await AccountCloudStore.shared.keep(instanceId: machine.instanceId, using: syncService) {
        return CloudComputerOutcome(ok: false, message: failure)
      }
      return CloudComputerOutcome(ok: true, message: "\(Brand.name) won't delete it for not being used. Its idle clock starts again.")
    }
  }

  /// Moves the computer to its channel's newest image; it restarts on it.
  func update(_ machine: CloudPhoneMachine) async {
    await act(on: machine, title: "Updating \(machine.displayName)") { _ in
      if let failure = await AccountCloudStore.shared.updateComputer(instanceId: machine.instanceId, using: syncService) {
        return CloudComputerOutcome(ok: false, message: failure)
      }
      return CloudComputerOutcome(ok: true, message: "It restarts and is back in a few minutes.")
    }
  }

  /// One action on a computer, straight on the account server with the
  /// phone's own sign-in. Its buttons wait meanwhile; a long one (a free
  /// pushes work for minutes) goes on for a while with the app in the
  /// background. It worked: a toast with its sentence (`title`). It didn't:
  /// the server's sentence in `actionError` (and a toast with `failureTitle`).
  /// `gone`: the computer is deleted after it worked, so its pages close and
  /// the phone's own list reads again. The page reads again after.
  @discardableResult
  private func act(
    on machine: CloudPhoneMachine,
    title: String? = nil,
    failureTitle: String? = nil,
    gone: Bool = false,
    _ body: (CloudServerClient) async throws -> CloudComputerOutcome?
  ) async -> Bool {
    let instanceId = machine.instanceId
    guard !busy.contains(instanceId) else { return false }
    busy.insert(instanceId)
    actionError = nil
    // One action per computer across every screen (the lane status sheet too),
    // kept running in the background until it ends.
    let outcome = await CloudComputerActions.shared.run(instanceId: instanceId, using: syncService) { client in
      try await body(client) ?? CloudComputerOutcome(ok: true, message: "")
    }
    guard let outcome else {
      busy.remove(instanceId)
      actionError = "Another action is still running on this computer."
      return false
    }
    let worked = outcome.ok
    if !worked {
      // The phone never points at a purchase (App Store rule).
      actionError = cloudPhoneWords(outcome.message) ?? "\(Brand.cloudName) couldn't do that."
      if let failureTitle { CloudLaneActions.shared.toast = ADEToastMessage(text: failureTitle, kind: .failure, detail: actionError) }
    } else if let title {
      CloudLaneActions.shared.toast = ADEToastMessage(text: title, detail: cloudPhoneWords(outcome.message))
    }
    if worked { ADEHaptics.success() } else { ADEHaptics.error() }
    busy.remove(instanceId)
    if worked && gone {
      CloudLaneActions.shared.deleted(instanceId: instanceId)
      await syncService.refreshCloudServerInstances()
    }
    await reload()
    return worked
  }

  // MARK: Moves to the other kind

  /// The moves this page shows, by move id: running ones, and failed ones
  /// until the person dismisses them. A finished move leaves once handled.
  @Published private(set) var moves: [String: CloudServerMove] = [:]
  /// The account server is older than the move route: a size of the other
  /// kind says why (a move needs ADE on a computer) and stays off.
  @Published private(set) var movesUnsupported = false
  /// When each move was last read, so two cards following one move read it once.
  private var moveReadAt: [String: Date] = [:]
  /// Each finished move's follow-up (lists read again, its toast), once.
  private var moveEndings: [String: Task<Void, Never>] = [:]
  /// Moves that ended well while this page followed them, by move id, once
  /// their follow-up ran: a computer's page goes on to the new computer.
  @Published private(set) var endedMoves: [String: CloudServerMove] = [:]
  /// Moves whose cancel is on its way (their Cancel waits).
  @Published private(set) var cancellingMoves: Set<String> = []

  /// The moves to show, oldest first.
  var shownMoves: [CloudServerMove] {
    moves.values.sorted { ($0.createdAt ?? 0, $0.moveId) < ($1.createdAt ?? 0, $1.moveId) }
  }

  /// The move this computer is part of (from it or onto it), one that isn't settled first.
  func move(for instanceId: String) -> CloudServerMove? { cloudMove(of: instanceId, in: moves.values) }

  /// The move that took this computer to a new one and ended well, once the
  /// lists show the new computer.
  func endedMove(from instanceId: String) -> CloudServerMove? {
    endedMoves.values.first { $0.sourceInstanceId == instanceId }
  }

  /// The computer is part of a move that runs, or failed and still settles which computer stays: its other actions wait.
  func isMoving(_ instanceId: String) -> Bool { move(for: instanceId)?.isSettled == false }

  /// The account's moves, once per open and per pull to refresh. Moves that
  /// ended well or were cancelled aren't news; a failed one shows its reason.
  func loadMoves() async {
    guard !isFixture, AccountService.shared.isSignedIn,
          let client = await syncService.cloudServerClient() else { return }
    do {
      let rows = try await client.moves()
      movesUnsupported = false
      for row in rows {
        if let known = moves[row.moveId] {
          await apply(row, was: known)
        } else if !row.isFinished || row.state == "failed" {
          moves[row.moveId] = row
        }
      }
    } catch CloudServerClient.Failure.noAccess {
      // An older server has no move routes; the POST says so when it's tried.
    } catch {
      cloudPaneLog.notice("cloud_pane read=moves failed error=\(CrashReporting.redactedErrorDescription(error), privacy: .public)")
    }
  }

  /// Starts the server's move of a computer to `tier`, of the other kind.
  func startMove(_ machine: CloudPhoneMachine, to tier: CloudPhoneTier) async {
    guard !isMoving(machine.instanceId) else { return }
    await act(
      on: machine,
      title: "Moving \(machine.displayName) to \(tier.full ? "a full computer" : "a standard computer")",
      failureTitle: "Couldn't move \(machine.displayName)"
    ) { client in
      do {
        let record = try await client.startMove(instanceId: machine.instanceId, to: tier.full ? "full" : "standard", size: cloudSizeFields(tier.id, in: allSizes), moveId: UUID().uuidString.lowercased())
        moves[record.moveId] = record
        moveReadAt[record.moveId] = Date()
        return CloudComputerOutcome(ok: true, message: record.message)
      } catch CloudServerClient.Failure.noAccess {
        movesUnsupported = true
        return CloudComputerOutcome(ok: false, message: cloudPhoneKindChangeReason(to: tier))
      }
    }
  }

  /// Cancels a move before its copy starts; the server's answer shows next.
  func cancelMove(_ move: CloudServerMove) async {
    guard !cancellingMoves.contains(move.moveId) else { return }
    cancellingMoves.insert(move.moveId)
    defer { cancellingMoves.remove(move.moveId) }
    guard let client = await syncService.cloudServerClient() else {
      actionError = "Sign in to \(Brand.name), then try again."
      return
    }
    do {
      try await client.cancelMove(move.moveId)
      ADEHaptics.success()
      if let fresh = try? await client.move(move.moveId) {
        await apply(fresh, was: moves[move.moveId])
      } else {
        moves[move.moveId] = nil
        CloudLaneActions.shared.toast = ADEToastMessage(text: "Cancelled the move", detail: "\(move.sourceName ?? "The computer") stays as it was.")
      }
    } catch {
      ADEHaptics.error()
      CloudLaneActions.shared.toast = ADEToastMessage(text: "Couldn't cancel the move", kind: .failure, detail: cloudPhoneWords(cloudServerFailureMessage(error)))
    }
  }

  /// A failed move the person has read, once the server settled it.
  func dismissMove(_ moveId: String) {
    guard let move = moves[moveId], move.isSettled else { return }
    moves[moveId] = nil
  }

  /// Follows one running move while a screen showing it is on screen: a
  /// read every 5 s, none once it ends or the screen's task is cancelled.
  /// Two screens following one move read it once.
  func followMove(_ moveId: String) async {
    while !Task.isCancelled {
      guard let current = moves[moveId], !current.isSettled else { return }
      try? await Task.sleep(for: .seconds(5))
      if Task.isCancelled { return }
      guard UIApplication.shared.applicationState == .active else { continue }
      if let last = moveReadAt[moveId], Date().timeIntervalSince(last) < 4 { continue }
      moveReadAt[moveId] = Date()
      guard let client = await syncService.cloudServerClient() else { continue }
      do {
        let fresh = try await client.move(moveId)
        // Dismissed during the read: it stays away.
        guard let was = moves[moveId] else { return }
        await apply(fresh, was: was)
      } catch CloudServerClient.Failure.noAccess {
        // The server keeps it no more.
        moves[moveId] = nil
        return
      } catch {
        // A read that didn't answer: the next round reads again.
      }
    }
  }

  /// A newer read of a move. The step to finished runs its follow-up once:
  /// done reads the computers and the account's machines again and says
  /// "Moved"; failed keeps the move to show its reason; cancelled leaves.
  private func apply(_ fresh: CloudServerMove, was: CloudServerMove?) async {
    moves[fresh.moveId] = fresh
    guard fresh.isSettled, was?.isSettled != true, moveEndings[fresh.moveId] == nil else {
      await moveEndings[fresh.moveId]?.value
      return
    }
    let ending = Task { @MainActor [weak self] in
      guard let self else { return }
      let name = fresh.sourceName ?? "The computer"
      switch fresh.state {
      case "done":
        await cloudReadAfterMove(sync: self.syncService)
        await self.reload()
        ADEHaptics.success()
        CloudLaneActions.shared.toast = ADEToastMessage(
          text: "Moved",
          detail: fresh.sourceDeleted == false
            ? "\(name) is on \(fresh.kindWords) now. \(Brand.name) couldn't delete the old computer; delete it from its page."
            : "\(name) is on \(fresh.kindWords) now. Its lane and chats came along."
        )
      case "failed":
        ADEHaptics.error()
        CloudLaneActions.shared.toast = ADEToastMessage(
          text: fresh.keptTargetId == nil ? "Couldn't move \(name)" : "The move stopped, and the new computer stays",
          kind: .failure,
          detail: cloudPhoneWords(fresh.error ?? fresh.message)
        )
        // The lane is the new computer's now.
        if fresh.keptTargetId != nil { await cloudReadAfterMove(sync: self.syncService) }
        await self.reload()
      default:
        CloudLaneActions.shared.toast = ADEToastMessage(text: "Cancelled the move", detail: cloudPhoneWords(fresh.message))
        await self.reload()
      }
    }
    moveEndings[fresh.moveId] = ending
    await ending.value
    if fresh.state == "done" { endedMoves[fresh.moveId] = fresh }
    if fresh.state != "failed" { moves[fresh.moveId] = nil }
  }

  /// Removes one saved always-allow rule from the account.
  func removeAlwaysAllow(id: String) async {
    // The write sends the rules that stay: they must be the account's, not the
    // last visit's.
    if isDirect, !knowsAlwaysAllowRevision, let client = await syncService.cloudServerClient() {
      try? await readAlwaysAllowRevisionIfNeeded(client)
    }
    await saveAlwaysAllow((alwaysAllow ?? []).filter { $0.id != id })
  }

  /// Removes all saved always-allow rules from the account.
  func clearAlwaysAllow() async {
    await saveAlwaysAllow([])
  }

  private func saveAlwaysAllow(_ rules: [CloudAgentAlwaysAllowRule]) async {
    alwaysAllowActionError = nil
    if isDirect {
      await saveAlwaysAllowDirect(rules)
      return
    }
    do {
      alwaysAllow = nil
      _ = try await syncService.cloudWrite("set_limits", args: ["alwaysAllow": rules.map(\.jsonDictionary)], as: CloudPhoneAck.self)
    } catch {
      alwaysAllowActionError = cloudPhoneWords(error.localizedDescription) ?? "\(Brand.cloudName) couldn't do that."
    }
    await readAlwaysAllowThroughComputer()
  }

  /// The account's own answer about its always-allow rules, and the revision
  /// the next direct write names.
  private func showAlwaysAllow(_ state: CloudAlwaysAllowState) {
    alwaysAllow = state.alwaysAllow
    alwaysAllowRevision = state.revision
    knowsAlwaysAllowRevision = true
    remember()
  }

  private func readAlwaysAllowRevisionIfNeeded(_ client: CloudServerClient) async throws {
    guard !knowsAlwaysAllowRevision else { return }
    showAlwaysAllow(try await client.alwaysAllowed())
  }

  /// One write on the account. Another device's newer write wins: the page
  /// reads the list again and says so.
  private func saveAlwaysAllowDirect(_ rules: [CloudAgentAlwaysAllowRule]) async {
    guard let client = await syncService.cloudServerClient() else {
      alwaysAllowActionError = "Sign in to \(Brand.name) again, then try again."
      return
    }
    alwaysAllowWrites += 1
    defer { alwaysAllowWrites += 1 }
    do {
      try await readAlwaysAllowRevisionIfNeeded(client)
      showAlwaysAllow(try await client.setAlwaysAllowed(rules, ifRevision: alwaysAllowRevision))
      ADEHaptics.success()
    } catch CloudServerClient.Failure.refused(let code, _, _) where code == "limits_changed" {
      alwaysAllowActionError = "This list changed on another device. Check it, then try again."
      if let state = try? await client.alwaysAllowed() { showAlwaysAllow(state) }
    } catch {
      alwaysAllowActionError = cloudServerFailureMessage(error)
      ADEHaptics.error()
    }
  }
}

/// A computer as the dashboard draws it, from the account server's row.
/// Nil for a row with no id.
/// The account server's computer status in the brain list's words
/// (`computerStateOf` on the server): "sleeping" read as "Needs a look".
func cloudPhoneMachineState(serverStatus status: String) -> String {
  switch status {
  case "running", "restarting": return "running"
  case "sleeping": return "asleep"
  case "waking", "provisioning", "updating": return "starting"
  default: return status
  }
}

func cloudPhoneMachine(from instance: CloudServerInstance) -> CloudPhoneMachine? {
  var object: [String: Any] = [
    "instanceId": instance.id,
    // A computer saving its work for the idle cleanup is on its way down.
    "state": instance.idleSaving ? "stopping" : cloudPhoneMachineState(serverStatus: instance.status),
  ]
  if let name = instance.name { object["name"] = name }
  if let machineKey = instance.machineKey { object["machineKey"] = machineKey }
  if let laneId = instance.laneId {
    var lane: [String: Any] = ["laneId": laneId, "laneName": instance.laneName ?? "Cloud lane"]
    if let origin = instance.projectOrigin { lane["projectOrigin"] = origin }
    object["lane"] = lane
  }
  object["pastDue"] = instance.pastDue
  // Its size, disk and last run: the computer page's facts, sizes and disk parts.
  if let type = instance.type { object["type"] = type }
  if let resources = instance.resources {
    object["resources"] = ["cpu": resources.cpu, "memoryGb": resources.memory, "diskGb": resources.disk]
  }
  if let lastActiveAt = instance.lastActiveAt { object["lastActiveAtMs"] = lastActiveAt }
  // The server's `created` is in seconds.
  if let created = instance.created { object["createdAtMs"] = created * 1000 }
  if let usage = instance.diskUsage,
     let data = try? JSONEncoder().encode(usage),
     let json = try? JSONSerialization.jsonObject(with: data) {
    object["diskUsage"] = json
  }
  // "Safe to delete" and the delete's warning read it.
  if let work = instance.laneWork {
    object["laneWork"] = ["unpushed": work.unpushed as Any? ?? NSNull(), "prState": work.prState as Any? ?? NSNull()]
  }
  // The Mac: its state, what the server refuses on it, and a computer it can't wake now.
  if instance.isMac {
    object["os"] = "mac"
    if let mac = instance.mac,
       let data = try? JSONEncoder().encode(mac),
       let json = try? JSONSerialization.jsonObject(with: data) {
      object["mac"] = json
    }
  }
  if !instance.unsupported.isEmpty { object["unsupported"] = instance.unsupported }
  if let unavailable = instance.unavailable { object["unavailable"] = unavailable }
  if instance.signedOut { object["signedOut"] = true }
  // What it used this period: the computer page's own line.
  if let usedMilli = instance.usedMilli { object["usedMilli"] = usedMilli }
  if instance.isUpdating { object["updating"] = true }
  if let runnerChatId = instance.runnerChatId { object["runnerChatId"] = runnerChatId }
  if let runnerProjectOrigin = instance.runnerProjectOrigin { object["runnerProjectOrigin"] = runnerProjectOrigin }
  if let runnerChatInstanceIds = instance.runnerChatInstanceIds { object["runnerChatInstanceIds"] = runnerChatInstanceIds }
  if let botId = instance.botId { object["botId"] = botId }
  guard let data = try? JSONSerialization.data(withJSONObject: object) else { return nil }
  return try? JSONDecoder().decode(CloudPhoneMachine.self, from: data)
}
