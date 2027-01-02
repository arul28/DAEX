import SwiftUI
import UIKit

/// Thin loader that ensures the CTO chat session exists on the host, then hands
/// the resulting summary straight to `WorkSessionDestinationView` so the CTO tab
/// reuses the Work chat pipeline verbatim.
struct CtoSessionDestinationView: View {
  enum LoadState {
    case loading
    case ready(AgentChatSessionSummary)
    case failed(String)
  }

  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }
  /// A home that signs in again (`ctoHomeOfflineCopy`).
  @ObservedObject private var computerActions = CloudComputerActions.shared

  var navigationChrome: WorkSessionNavigationChrome = .pushedDetail
  var title = "CTO"
  /// The CTO's live state: the header pill reads it, the thread writes it.
  var live: CtoLiveModel? = nil
  var store: CtoStore? = nil

  @State private var state: LoadState
  /// The CTO's account copy, read once while its home can't answer.
  @StateObject private var accountCopy = CtoAccountCopyModel()
  @State private var ensureTask: Task<Void, Never>?
  @State private var ensured = false

  init(
    navigationChrome: WorkSessionNavigationChrome = .pushedDetail,
    title: String = "CTO",
    live: CtoLiveModel? = nil,
    store: CtoStore? = nil
  ) {
    self.navigationChrome = navigationChrome
    self.title = title
    self.live = live
    self.store = store
    _state = State(initialValue: Self.rememberedSession().map(LoadState.ready) ?? .loading)
  }

  /// The chat this CTO had last, so its thread opens at once while
  /// `ensureCtoSession` checks it. Only for a CTO on the machine the phone works
  /// on: a chat on another machine has to be registered there first, and
  /// `ensureCtoSession` does that.
  private static func rememberedSession() -> AgentChatSessionSummary? {
    let sync = SyncMenuSafePublisher.shared.service
    guard sync.ctoHomeMachineKey == nil || sync.ctoHomeMachineKey == sync.workspaceMachineKey else { return nil }
    return ScreenMemory.shared.value("cto-session", scope: sync.ctoMemoryScope)
  }

  var body: some View {
    content
      .adeScreenBackground()
      .adeNavigationGlass()
      .tint(live?.look.ctoAccent ?? ADEColor.ctoAccent)
      .environment(\.ctoLiveModel, live)
      .environment(\.ctoStore, store)
      .task {
        await MainActor.run { startEnsureSession(force: false) }
      }
      .onDisappear {
        ensureTask?.cancel()
        ensureTask = nil
      }
  }

  @ViewBuilder
  private var content: some View {
    switch state {
    case .loading:
      loadingView
    case .failed(let message):
      failureView(message: message)
    case .ready(let summary):
      WorkSessionDestinationView(
        sessionId: summary.sessionId,
        initialOpeningPrompt: nil,
        initialSession: makeCtoSession(from: summary),
        initialChatSummary: summary,
        isLive: isLive,
        navigationChrome: navigationChrome,
        showsLaneActions: false,
        navigationTitleOverride: navigationTitle,
        compactComposer: true,
        // The CTO never queues: new input redirects the running turn. The host
        // enforces this (steer queue cap of zero on the identity session); this
        // keeps the composer menu from offering a wait it would not honor.
        liveRedirectOnlySends: true
      )
      // The chat opened from memory can be replaced by another one: a new
      // thread, never the new id in the old chat's view.
      .id(summary.sessionId)
      .environmentObject(syncService)
    }
  }

  private var loadingView: some View {
    CtoStateCard(look: live?.look, name: title, state: .thinking, line: "Waking up…")
      .ctoSessionNavigationChrome(mode: navigationChrome, title: navigationTitle)
  }

  @ViewBuilder
  private func failureView(message: String) -> some View {
    // Offline is the asleep avatar, not a red card.
    if syncService.presentedConnectionState.isHostUnreachable || syncService.ctoHomeIsOffline {
      let copy = ctoHomeOfflineCopy(sync: syncService)
      CtoStateCard(
        look: live?.look,
        name: title,
        state: .asleep,
        line: copy.line,
        message: copy.message,
        actionTitle: copy.actionTitle,
        action: {
          Task {
            await syncService.reconnectCtoHome()
            await startEnsureSession(force: true)
          }
        }
      )
      .safeAreaInset(edge: .bottom, spacing: 0) {
        CtoAccountCopyEntry(name: title, model: accountCopy)
      }
      .ctoSessionNavigationChrome(mode: navigationChrome, title: navigationTitle)
    } else {
      CtoStateCard(
        look: live?.look,
        name: title,
        state: .error,
        line: "Couldn't open the chat",
        detail: message,
        actionTitle: "Try again",
        action: { Task { @MainActor in startEnsureSession(force: true) } }
      )
      .ctoSessionNavigationChrome(mode: navigationChrome, title: navigationTitle)
    }
  }

  private var navigationTitle: String { title }

  private var isLive: Bool {
    let workStatus = syncService.status(for: .work)
    return workStatus.phase == .ready
      && syncService.presentedConnectionState == .connected
  }

  /// Cancels any in-flight ensure and starts a fresh one. Without this guard,
  /// rapid retry taps or a `.task` re-entry could run two concurrent ensure
  /// calls and race to overwrite `state`.
  @MainActor
  private func startEnsureSession(force: Bool) {
    if !force, ensured { return }
    ensureTask?.cancel()
    let known: AgentChatSessionSummary? = if case .ready(let summary) = state { summary } else { nil }
    if let known { adopt(known) } else { state = .loading }
    let task = Task { @MainActor in
      let scope = syncService.ctoMemoryScope
      do {
        let summary = try await syncService.ensureCtoSession()
        guard !Task.isCancelled else { return }
        state = .ready(summary)
        ensured = true
        adopt(summary)
        if scope == syncService.ctoMemoryScope {
          ScreenMemory.shared.store(summary, "cto-session", scope: scope)
        }
      } catch {
        // The thread on screen stays; it says itself when it can't send.
        guard !Task.isCancelled, known == nil else { return }
        state = .failed(error.localizedDescription)
      }
    }
    ensureTask = task
  }

  private func adopt(_ summary: AgentChatSessionSummary) {
    if live?.sessionId != summary.sessionId { live?.sessionId = summary.sessionId }
    store?.bind(sessionId: summary.sessionId, homeMachineKey: syncService.ctoHomeMachineKey)
    if store?.ctoSession != summary { store?.ctoSession = summary }
  }

  /// Builds a lightweight `TerminalSessionSummary` from an `AgentChatSessionSummary`
  /// so the existing `WorkSessionDestinationView` can render the chat. Mirrors
  /// the shape used by `WorkRootScreen.makeOptimisticSession` — the Work layer
  /// later refreshes this via `syncService.fetchSessions()` once the session
  /// lands in the shared session list.
  private func makeCtoSession(from summary: AgentChatSessionSummary) -> TerminalSessionSummary {
    // Use a human-readable lane label for the shared Work header. CTO chats pass
    // `showsLaneActions: false`, because their synthetic lane ids are not real
    // Lanes tab destinations.
    TerminalSessionSummary(
      id: summary.sessionId,
      laneId: summary.laneId,
      laneName: "CTO",
      ptyId: nil,
      tracked: true,
      pinned: false,
      manuallyNamed: nil,
      goal: summary.goal,
      toolType: toolTypeForProvider(summary.provider),
      title: summary.title ?? "CTO",
      status: summary.endedAt == nil ? "running" : "completed",
      startedAt: summary.startedAt,
      endedAt: summary.endedAt,
      exitCode: nil,
      transcriptPath: "",
      headShaStart: nil,
      headShaEnd: nil,
      lastOutputPreview: summary.lastOutputPreview,
      summary: summary.summary,
      runtimeState: normalizedRuntimeState(for: summary),
      resumeCommand: nil,
      resumeMetadata: nil,
      chatIdleSinceAt: summary.idleSinceAt
    )
  }
}

private extension View {
  func ctoSessionNavigationChrome(mode: WorkSessionNavigationChrome, title: String) -> some View {
    modifier(CtoSessionNavigationChrome(mode: mode, title: title))
  }
}

private struct CtoSessionNavigationChrome: ViewModifier {
  let mode: WorkSessionNavigationChrome
  let title: String
  @Environment(\.duoLayout) private var duo

  func body(content: Content) -> some View {
    switch mode {
    case .pushedDetail:
      content
        .navigationTitle(title)
        .navigationBarTitleDisplayMode(.inline)
        // The tabs as the thread itself has them, so they don't change when it
        // arrives.
        .toolbar(duo.hasEdgeRail ? .automatic : .hidden, for: .tabBar)
        .adeRootTabBarHidden(!duo.hasEdgeRail)
    case .column:
      // A column chat keeps the root tabs and has no stack to push a title
      // onto; the Work header already names it.
      content
    case .embedded:
      content
    }
  }
}
