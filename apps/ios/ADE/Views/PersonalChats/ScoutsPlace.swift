import SwiftUI

/// What the Scouts page had open, for a launch after iOS ended the app.
private enum ScoutsRoute: Codable, Equatable {
  case scout(id: String)
  case chat(sessionId: String, machineKey: String?)

  init(_ selection: ScoutsSelection) {
    switch selection {
    case .scout(let id): self = .scout(id: id)
    case .chat(let entry): self = .chat(sessionId: entry.summary.sessionId, machineKey: entry.machineKey)
    }
  }
}

/// Both Scouts pages in one saved entry, so what one saves leaves the other's alone.
private struct ScoutsRoutes: Codable {
  var tab: ScoutsRoute?
  var hub: ScoutsRoute?

  subscript(page: ScoutsPlace.Page) -> ScoutsRoute? {
    get { page == .tab ? tab : hub }
    set { if page == .tab { tab = newValue } else { hub = newValue } }
  }
}

/// One page over the Scouts list.
enum ScoutsStep: Hashable {
  case open(ScoutsSelection)
  case newChat
  /// The CTO of an open project whose machine is from before scouts.
  case legacyCto
}

/// The list's own search, filter and scroll. Apart from the page, so typing
/// draws only the list again.
@MainActor
final class ScoutsListState: ObservableObject {
  @Published var searchText = ""
  /// The Scouts header's search, opened from its icon when the row is too
  /// narrow to hold the field (a small phone, a large text size).
  @Published var searchOpen = false
  @Published var showsArchived = false
  private let scouts = ListPlace()
  private let chats = ListPlace()

  /// The row each of the two lists was left on.
  func place(of part: ScoutsPart) -> ListPlace {
    part == .scouts ? scouts : chats
  }
}

/// What is open on a Scouts page. Built once per page, before its first
/// frame, so a restored chat is what that frame shows. It outlives the phone's
/// and the wide display's views, so a fold keeps everything in it.
@MainActor
final class ScoutsPlace: ObservableObject {
  /// The two Scouts pages. Each opens where it was left itself: the project's
  /// can be mounted under the Hub's.
  enum Page {
    /// The Scouts tab of an open project.
    case tab
    /// The page over the Hub.
    case hub
  }

  let page: Page

  @Published var selection: ScoutsSelection? {
    didSet {
      guard selection != oldValue else { return }
      if let scoutPage, selection != .scout(scoutPage.botId) { self.scoutPage = nil }
      save()
    }
  }
  /// The page the list itself opened: New chat, or an older machine's CTO.
  @Published private(set) var over: ScoutsStep?
  @Published var newScoutPresented = false
  /// The plain chat "Make this a scout" is open for.
  @Published var adoptChat: PersonalChatRowEntry?
  @Published private(set) var list = ScoutsListState()
  private(set) var newChat = PersonalChatDraft()
  private var scoutPage: ScoutPageState?

  init(_ page: Page) {
    self.page = page
    selection = Self.restored(page)
  }

  // MARK: The pages over the list

  /// What is pushed over the list. A wide display shows the open scout or chat
  /// beside it instead.
  func steps(isWide: Bool) -> [ScoutsStep] {
    let open = isWide ? nil : selection.map(ScoutsStep.open)
    return [open, over].compactMap { $0 }
  }

  /// The stack went back.
  func setSteps(_ next: [ScoutsStep], isWide: Bool) {
    for step in steps(isWide: isWide) where !next.contains(step) {
      if case .open = step {
        selection = nil
      } else {
        if step == .newChat { newChat.isOver = true }
        over = nil
      }
    }
  }

  func openNewChat() {
    // Words a link's page took the place of are still there. An empty one is
    // made again: its model is the last one picked anywhere.
    if newChat.isOver || newChat.text.isEmpty { newChat = PersonalChatDraft() }
    over = .newChat
  }

  func openLegacyCto() {
    over = .legacyCto
  }

  /// The New chat page's chat started: it is what is open now, unless the
  /// person left the page while it was starting.
  func showCreated(_ entry: PersonalChatRowEntry, from draft: PersonalChatDraft) {
    draft.isOver = true
    guard over == .newChat, newChat === draft else { return }
    adeWithoutAnimation {
      over = nil
      selection = .chat(entry)
    }
  }

  func openScout(_ id: String, sync: SyncService, fleet: MachineFleet, isWide: Bool) {
    // Its own computer starts dialing on the tap, while the page opens.
    if let bot = BotsStore.shared.bot(id) {
      let home = sync.botHomeView(bot)
      if home.kind == .machine, !home.live, let key = home.fleetKey {
        fleet.ensureLive(machineKey: key)
      }
    }
    if !isWide, over != nil { over = nil }
    selection = .scout(id)
  }

  /// What the open scout's page holds; nil once another page took its place.
  func scoutPage(_ id: String, fixture: BotScreenFixture? = nil) -> ScoutPageState? {
    guard selection == .scout(id) else { return nil }
    if let scoutPage { return scoutPage }
    let page = ScoutPageState(botId: id, fixture: fixture)
    scoutPage = page
    return page
  }

  // MARK: The page over the Hub

  /// Opened by the person: the list starts plain.
  func startOver() {
    list = ScoutsListState()
    newChat = PersonalChatDraft()
    // A link can take the Hub away with a page open here: the next launch must
    // not reopen that one.
    save()
  }

  func close() {
    if selection != nil { selection = nil }
    if over != nil { over = nil }
  }

  // MARK: Saved

  private func save() {
    guard !Self.isPreview else { return }
    let scope = Self.scope
    var routes = AppRestorationStore.shared.route(.scouts, scope: scope, as: ScoutsRoutes.self) ?? ScoutsRoutes()
    routes[page] = selection.map(ScoutsRoute.init)
    let isEmpty = routes.tab == nil && routes.hub == nil
    AppRestorationStore.shared.setRoute(isEmpty ? nil : routes, for: .scouts, scope: scope)
  }

  /// The tab opens on a scout or a chat, not on its list.
  static var tabOpensOnPage: Bool { restored(.tab) != nil }

  private static func restored(_ page: Page) -> ScoutsSelection? {
    // The Hub's page starts at its list, but for the one a launch reopens.
    guard !isPreview, page == .tab || HubCardsModel.shared.reopensScouts,
          let route = AppRestorationStore.shared.route(.scouts, scope: scope, as: ScoutsRoutes.self)?[page] else { return nil }
    switch route {
    case .scout(let id):
      return BotsStore.shared.bot(id) == nil ? nil : .scout(id)
    case .chat(let sessionId, let machineKey):
      // Only a chat this phone still has a copy of: the page needs its row.
      return SyncService.shared
        .flatMap { PersonalChatsModel.shared.savedEntry(sessionId: sessionId, machineKey: machineKey, sync: $0) }
        .map { .chat($0) }
    }
  }

  /// The account the pages belong to. At a cold launch its session may still
  /// be restoring; the phone's last signed-in owner names it until then.
  private static var scope: String {
    "account:" + (AccountService.shared.identity?.userId
      ?? UserDefaults.standard.string(forKey: AccountService.localDataOwnerKey)
      ?? "none")
  }

  private static var isPreview: Bool {
    #if DEBUG
    return ADEPreviewScreen.requested != nil
    #else
    return false
    #endif
  }
}

/// One page pushed over the Scouts list.
struct ScoutsStepPage: View {
  let step: ScoutsStep
  let place: ScoutsPlace
  var fixture: BotScreenFixture? = nil

  var body: some View {
    switch step {
    case .open(.scout(let id)):
      BotScreen(botId: id, fixture: fixture, page: place.scoutPage(id, fixture: fixture), showsPanels: false)
        .id(id)
    case .open(.chat(let entry)):
      PersonalChatDestination(summary: entry.summary, machineKey: entry.machineKey)
    case .newChat:
      PersonalChatNewScreen(draft: place.newChat, showsPanels: false) { place.showCreated($0, from: $1) }
        .id(ObjectIdentifier(place.newChat))
    case .legacyCto:
      CtoRootScreen()
    }
  }
}

/// The sheets of a Scouts page, and what opens a scout from outside its list
/// (a link, a chat made a scout). It sits behind the page, where a fold that
/// swaps the page's layout leaves an open sheet alone.
struct ScoutsPageHost: View {
  @ObservedObject var place: ScoutsPlace
  /// Its tab is the one shown. The Hub's page is only there while it is open.
  var isInFront = true
  let isWide: Bool
  #if DEBUG
  var isFixture = false
  var fixtureScout: ((String) -> BotScreenFixture?)? = nil
  #endif

  @ObservedObject private var bots = BotsStore.shared
  @EnvironmentObject private var machineFleet: MachineFleet
  private var syncService: SyncService { SyncMenuSafePublisher.shared.service }

  private struct Link: Equatable {
    var scoutId: String?
    var request: UUID?
    var isInFront: Bool
  }

  var body: some View {
    Color.clear
      .frame(width: 0, height: 0)
      .accessibilityHidden(true)
      .sheet(isPresented: $place.newScoutPresented) {
        NewBotSheet(store: bots) { openScout($0) }
          .environmentObject(machineFleet)
      }
      .sheet(item: $place.adoptChat) { entry in
        adoptSheet(entry)
      }
      .background {
        if case .scout(let id) = place.selection, let page = place.scoutPage(id, fixture: fixture(id)) {
          ScoutPagePanels(page: page, onGone: { place.selection = nil })
            .id(id)
        }
        if place.over == .newChat {
          PersonalChatModelPicker(draft: place.newChat)
        }
      }
      .onChange(
        of: Link(scoutId: bots.pendingScoutId, request: bots.openRequest?.id, isInFront: isInFront), initial: true
      ) { _, _ in
        openLinkedScout()
      }
      // A chat made a scout (from its row or its own ⋯): it leaves the list at
      // once, and the scout's page opens once the sheet or the chat has gone.
      .onReceive(NotificationCenter.default.publisher(for: .daexChatMadeScout)) { note in
        guard let sessionId = note.userInfo?["sessionId"] as? String,
              let botId = note.userInfo?["botId"] as? String else { return }
        PersonalChatsModel.shared.noteMadeScout(sessionId: sessionId)
        guard isShown else { return }
        Task { @MainActor in
          try? await Task.sleep(nanoseconds: 450_000_000)
          openScout(botId)
          await PersonalChatsModel.shared.refreshAfterWrite(sync: syncService, fleet: machineFleet)
        }
      }
  }

  /// Both Scouts pages can be mounted at once; only the one on screen opens things.
  private var isShown: Bool {
    isInFront && (place.page == .hub) == syncService.shouldShowProjectHub
  }

  /// A link named a scout (`daex://bot/<id>`). Its page takes it once the
  /// app has landed there (`openRequest` is cleared then).
  private func openLinkedScout() {
    guard isShown, bots.pendingScoutId != nil, bots.openRequest == nil else { return }
    Task { @MainActor in
      guard let id = await bots.takePendingScout() else { return }
      openScout(id)
    }
  }

  private func openScout(_ id: String) {
    place.openScout(id, sync: syncService, fleet: machineFleet, isWide: isWide)
  }

  private func fixture(_ id: String) -> BotScreenFixture? {
    #if DEBUG
    return fixtureScout?(id)
    #else
    return nil
    #endif
  }

  private func adoptSheet(_ entry: PersonalChatRowEntry) -> some View {
    let sheet = MakeScoutFromChatSheet(
      store: bots,
      sessionId: entry.summary.sessionId,
      chatTitle: entry.summary.title,
      machineKey: entry.machineKey,
      machineName: machineName(entry.machineKey),
      onMade: { _ in }
    )
    #if DEBUG
    var shown = sheet
    shown.isFixture = isFixture
    return shown
    #else
    return sheet
    #endif
  }

  /// The name of a chat's machine (`machineKey` nil for the focused one).
  private func machineName(_ machineKey: String?) -> String {
    if let machineKey, machineKey != syncService.focusedMachineKey,
       let name = machineFleet.machine(for: machineKey)?.name {
      return name
    }
    #if DEBUG
    if isFixture { return "Studio Mac" }
    #endif
    return syncService.focusedMachineAccountName ?? syncService.hostName
      ?? syncService.activeHostProfile?.hostName ?? "this computer"
  }
}
