import SwiftUI

// MARK: - Profile (Activity, Apps, Memory, Computer)

enum BotProfileTab: String, CaseIterable, Hashable {
  case activity, apps, memory, computer
  var title: String {
    switch self {
    case .activity: return "Activity"
    case .apps: return "Apps"
    case .memory: return "Memory"
    case .computer: return "Computer"
    }
  }
}

struct BotProfileSheet: View {
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }
  let bot: BotSummary
  let home: BotHomeView
  @ObservedObject var model: BotPageModel
  let status: String
  let working: Bool
  let liveStep: String?
  var initialTab: BotProfileTab? = nil
  let onOpenSettings: () -> Void
  @State private var tab: BotProfileTab = .activity
  @State private var previewProof: BotOutputProof?
  @Environment(\.openURL) private var openURL

  var body: some View {
    ScrollView {
      VStack(spacing: 0) {
        VStack(spacing: 6) {
          BotAvatarView(look: bot.look, size: 96, state: home.offline ? .still : (working ? .thinking : .still), offline: home.offline, label: "\(bot.name), \(status.lowercased())")
          Text(bot.name)
            .font(.system(.title3, design: .rounded).weight(.bold))
            .foregroundStyle(ADEColor.textPrimary)
            .lineLimit(1)
          Text(status)
            .font(.subheadline)
            .foregroundStyle(ADEColor.textSecondary)
            .lineLimit(1)
        }
        .padding(.top, 22)
        ADEKitSegmented(selection: $tab, options: BotProfileTab.allCases.map { ($0, $0.title) })
          .padding(.top, 16)
        VStack(alignment: .leading, spacing: 0) {
          switch tab {
          case .activity: activity
          case .apps: BotAppsPart(bot: bot, home: home, isFixture: model.isFixture)
          case .memory: memory
          case .computer: computer
          }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.top, 8)
        Color.clear.frame(height: 24)
      }
      .padding(.horizontal, 20)
    }
    .scrollBounceBehavior(.basedOnSize)
    .onAppear { if let initialTab { tab = initialTab } }
    .task(id: tab) { await load(tab) }
    .sheet(item: $previewProof) { proof in
      BotProofPreviewSheet(bot: bot, home: home, proof: proof)
    }
  }

  @MainActor
  private func load(_ tab: BotProfileTab) async {
    switch tab {
    case .activity:
      await model.loadActivity(bot, sync: syncService)
      await model.loadMemory(bot, sync: syncService)
    case .memory:
      await model.loadMemory(bot, sync: syncService)
    case .computer:
      await model.loadComputer(bot, sync: syncService)
    case .apps:
      break
    }
  }

  /// One sentence for a part the home has to answer while it can't.
  private var unreachableLine: String? {
    if home.offline { return "Its work is on \(home.label). It shows here once that computer is back." }
    if home.resting { return "Its chats and routines show here while its computer is awake." }
    return nil
  }

  @ViewBuilder
  private var activity: some View {
    if let unreachableLine, home.offline {
      CtoEmptyLine(symbol: "cup.and.saucer", text: unreachableLine)
    } else {
      CtoSectionTitle(title: "Now")
      let open = model.children.filter { $0.endedAt == nil && $0.status != "ended" && ($0.status == "active" || $0.awaitingInput == true) }
      if working {
        HStack(spacing: 10) {
          BotAvatarView(look: bot.look, size: 20)
          Text(liveStep ?? "Working")
            .font(.subheadline)
            .foregroundStyle(ADEColor.textPrimary)
            .lineLimit(1)
        }
        .frame(minHeight: 36)
      }
      if !open.isEmpty {
        ADESettingsRows {
          ForEach(open.prefix(6), id: \.sessionId) { child in
            HStack(spacing: 10) {
              WorkProviderBareLogo(provider: child.provider, fallbackSymbol: providerIcon(child.provider), tint: providerTint(child.provider), size: 15)
                .frame(width: 24)
              Text(child.title?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmptyOrNil ?? "Untitled chat")
                .font(.subheadline)
                .foregroundStyle(ADEColor.textPrimary)
                .lineLimit(1)
              Spacer(minLength: 8)
              ADEKitTag(text: child.awaitingInput == true ? "Needs you" : "Working", tone: child.awaitingInput == true ? .warn : .ok)
            }
            .padding(.horizontal, ADEKit.inset)
            .frame(minHeight: 44)
          }
        }
      } else if let readError = model.errors["children"], !working {
        BotReadFailedLine(what: "what's running", error: readError) { await model.loadActivity(bot, sync: syncService) }
      } else if !working {
        CtoEmptyLine(symbol: "cup.and.saucer", text: model.loading.contains("children") ? "Loading…" : "Nothing running")
      }
      if model.needs.isEmpty, model.errors["children"] == nil, let readError = model.errors["needs"] {
        BotReadFailedLine(what: "what's waiting on you", error: readError) { await model.loadActivity(bot, sync: syncService) }
      }
      if !model.needs.isEmpty {
        CtoSectionTitle(title: "Waiting on you", count: model.needs.count)
        ADESettingsRows {
          ForEach(model.needs) { need in
            VStack(alignment: .leading, spacing: 2) {
              Text(need.line)
                .font(.subheadline)
                .foregroundStyle(ADEColor.textPrimary)
                .lineLimit(2)
              Text(need.childTitle)
                .font(.footnote)
                .foregroundStyle(ADEColor.textMuted)
                .lineLimit(1)
            }
            .padding(.horizontal, ADEKit.inset)
            .padding(.vertical, 9)
          }
        }
      }
      outputs
      if home.live {
        CtoSectionTitle(title: "Open work")
        let items = (model.memory?.openWork ?? []).filter { $0.doneAt == nil }
        if model.memory == nil, let readError = model.errors["memory"] {
          BotReadFailedLine(what: "open work", error: readError) { await model.loadMemory(bot, sync: syncService) }
        } else if items.isEmpty {
          CtoEmptyLine(symbol: "checklist", text: "Nothing open")
        } else {
          ADESettingsRows {
            ForEach(items.prefix(6)) { item in
              Text(item.title ?? item.text)
                .font(.subheadline)
                .foregroundStyle(ADEColor.textPrimary)
                .lineLimit(2)
                .padding(.horizontal, ADEKit.inset)
                .padding(.vertical, 10)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
          }
        }
      } else if let unreachableLine {
        CtoEmptyLine(symbol: "cup.and.saucer", text: unreachableLine)
      }
    }
  }

  /// Its open PRs and its proof, as the desktop's Activity shows them.
  @ViewBuilder
  private var outputs: some View {
    if model.outputs == nil, let readError = model.errors["outputs"] {
      BotReadFailedLine(what: "its PRs and proof", error: readError) { await model.loadActivity(bot, sync: syncService) }
    }
    let openPrs = model.outputs?.openPrs ?? []
    if !openPrs.isEmpty {
      CtoSectionTitle(title: "PRs", count: openPrs.count)
      ADESettingsRows {
        ForEach(openPrs) { pr in
          Button {
            if let link = pr.githubUrl, let url = URL(string: link) { openURL(url) }
          } label: {
            outputRow(
              symbol: "arrow.triangle.pull",
              title: pr.title?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmptyOrNil ?? "PR #\(pr.githubPrNumber ?? 0)",
              detail: "\(pr.state == "draft" ? "Draft" : "Open") · #\(pr.githubPrNumber ?? 0)",
              when: pr.updatedAt)
          }
          .buttonStyle(.plain)
          .disabled(pr.githubUrl == nil)
          .accessibilityHint("Opens the pull request")
        }
      }
    }
    let proof = model.outputs?.proof ?? []
    if !proof.isEmpty {
      CtoSectionTitle(title: "Proof", count: proof.count)
      ADESettingsRows {
        ForEach(proof.prefix(6)) { item in
          Button { previewProof = item } label: {
            outputRow(symbol: item.symbol, title: item.title?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmptyOrNil ?? item.kindWord, detail: item.kindWord, when: item.createdAt)
          }
          .buttonStyle(.plain)
        }
      }
      if proof.count > 6 {
        Text("+\(proof.count - 6) more")
          .font(.footnote)
          .foregroundStyle(ADEColor.textMuted)
          .padding(.top, 6)
      }
    }
  }

  private func outputRow(symbol: String, title: String, detail: String, when: String?) -> some View {
    HStack(spacing: 10) {
      Image(systemName: symbol)
        .font(.system(size: 14, weight: .medium))
        .foregroundStyle(ADEColor.accent)
        .frame(width: 24)
      VStack(alignment: .leading, spacing: 1) {
        Text(title)
          .font(.subheadline)
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(1)
        Text(detail)
          .font(.footnote)
          .foregroundStyle(ADEColor.textMuted)
          .lineLimit(1)
      }
      Spacer(minLength: 8)
      if let when {
        Text(relativeTimestampCompact(when))
          .font(.footnote)
          .foregroundStyle(ADEColor.textMuted)
      }
    }
    .padding(.horizontal, ADEKit.inset)
    .frame(minHeight: 48)
    .contentShape(Rectangle())
  }

  @ViewBuilder
  private var memory: some View {
    if let unreachableLine, !home.live {
      CtoEmptyLine(symbol: "bookmark", text: unreachableLine)
    } else {
      CtoSectionTitle(title: "Notes") {
        Button("Edit", action: onOpenSettings)
          .font(.footnote.weight(.semibold))
      }
      let lines = (model.memory?.memory ?? "")
        .split(separator: "\n")
        .map { $0.trimmingCharacters(in: .whitespaces) }
        .filter { !$0.isEmpty && !$0.hasPrefix("#") }
        .map { $0.hasPrefix("- ") ? String($0.dropFirst(2)) : $0 }
      if model.memory == nil, let readError = model.errors["memory"] {
        BotReadFailedLine(what: "notes", error: readError) { await model.loadMemory(bot, sync: syncService) }
      } else if lines.isEmpty {
        CtoEmptyLine(
          symbol: "bookmark",
          text: model.loading.contains("memory") ? "Loading…" : "No notes yet",
          hint: model.loading.contains("memory") ? nil : "Tell \(bot.name) something worth keeping"
        )
      } else {
        ADESettingsRows {
          ForEach(Array(lines.prefix(30).enumerated()), id: \.offset) { _, line in
            Text(line)
              .font(.subheadline)
              .foregroundStyle(ADEColor.textPrimary)
              .padding(.horizontal, ADEKit.inset)
              .padding(.vertical, 9)
              .frame(maxWidth: .infinity, alignment: .leading)
          }
        }
      }
      if model.memory != nil, let error = model.errors["memory"] {
        ADESettingsNotice(message: error, tone: .crit).padding(.top, 10)
      }
    }
  }

  @ViewBuilder
  private var computer: some View {
    if home.offline {
      CtoEmptyLine(symbol: "display", text: "\(home.label) is offline.")
    } else if home.resting || model.computer?.resting == true {
      savedComputer
    } else if !home.live {
      CtoEmptyLine(symbol: "display", text: "Nothing open", hint: "It shows what \(bot.name) has open while its computer is awake.")
    } else if let error = model.errors["computer"] {
      BotReadFailedLine(what: "what it has open", error: error) { await model.loadComputer(bot, sync: syncService) }
    } else if let snapshot = model.computer {
      let uses = snapshot.listedUses
      if snapshot.screen == nil && uses.isEmpty {
        CtoEmptyLine(symbol: "display", text: "Nothing open")
      } else {
        if let screen = snapshot.screen {
          BotScreenWatchSection(
            bot: bot,
            homeLabel: home.label,
            screen: screen,
            machineKey: syncService.botScreenMachineKey(bot),
            fixture: model.isFixture
          )
          // A rebuilt screen (another owner, a new size) is a new viewer.
          .id("\(screen.ownerId)|\(screen.width)x\(screen.height)")
        }
        if !uses.isEmpty {
          CtoSectionTitle(title: "Open now")
          toolRows(uses, saved: false)
        }
      }
    } else {
      CtoEmptyLine(symbol: "display", text: "Loading…")
    }
  }

  /// A resting DAEX Cloud scout: what its computer had open at its last save,
  /// from the account copy. A record, never live, and it never wakes it.
  @ViewBuilder
  private var savedComputer: some View {
    if let uses = model.savedToolUse, !uses.isEmpty {
      CtoSectionTitle(title: "Last had open")
      toolRows(uses, saved: true)
      Text("Its live view opens while its \(Brand.cloudName) computer works.")
        .font(.footnote)
        .foregroundStyle(ADEColor.textMuted)
        .fixedSize(horizontal: false, vertical: true)
        .padding(.top, 8)
    } else if let readError = model.errors["saved"] {
      BotReadFailedLine(what: "what it last had open", error: readError) { await model.loadComputer(bot, sync: syncService) }
    } else {
      CtoEmptyLine(
        symbol: "display",
        text: model.savedToolUse == nil ? "Loading…" : "Nothing open",
        hint: "What it opens shows here while its \(Brand.cloudName) computer works."
      )
    }
  }

  private func toolRows(_ uses: [SessionToolUse], saved: Bool) -> some View {
    ADESettingsRows {
      ForEach(uses, id: \.self) { use in
        HStack(spacing: 10) {
          Group {
            switch sessionToolUseGlyph(use) {
            case .symbol(let name): Image(systemName: name)
            case .asset(let name): Image(name).renderingMode(.template).resizable().scaledToFit().frame(width: 15, height: 15)
            case .simulator, .cloudPhone: Image(systemName: "iphone")
            }
          }
          .font(.system(size: 14))
          .foregroundStyle(ADEColor.textSecondary)
          .frame(width: 24)
          VStack(alignment: .leading, spacing: 1) {
            Text(sessionToolUseLabel(use))
              .font(.subheadline)
              .foregroundStyle(ADEColor.textPrimary)
              .lineLimit(1)
            Text(!saved && use.held ? "Held now" : "Used \(relativeTimestamp(use.lastUsedAt))")
              .font(.footnote)
              .foregroundStyle(ADEColor.textMuted)
          }
          Spacer(minLength: 0)
        }
        .padding(.horizontal, ADEKit.inset)
        .frame(minHeight: 48)
      }
    }
  }
}

/// The scout's screen on its home: its windows, and Watch for the live view.
/// Watching never starts a screen (the home refuses one with none open); the
/// viewer unsubscribes when this leaves the screen or the app goes to the
/// background, and subscribes again when it comes back while still watching.
private struct BotScreenWatchSection: View {
  let bot: BotSummary
  let homeLabel: String
  let screen: BotComputerScreen
  /// The home's live link; nil while it can't be reached.
  let machineKey: String?
  /// The preview screens: Watch shows, nothing is called.
  var fixture = false

  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }
  @Environment(\.scenePhase) private var scenePhase
  @State private var watching = false
  @State private var session: MacDesktopLiveSession?
  @State private var subscriptionId = "bot-screen-\(UUID().uuidString.lowercased())"
  @State private var confirmClose = false
  @State private var closeError: String?

  private var canWatch: Bool {
    fixture || (machineKey.map { syncService.supportsBotScreen(machineKey: $0) } ?? false)
  }

  private var stateLine: String {
    var parts = ["\(screen.width) × \(screen.height)"]
    if screen.streaming { parts.append("Live") }
    if screen.recording { parts.append("Recording") }
    return parts.joined(separator: ", ")
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      CtoSectionTitle(title: screen.product) {
        if canWatch {
          Button(watching ? "Stop watching" : "Watch") { toggle() }
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(ADEColor.accent)
            .accessibilityHint(watching ? "Stops the live view." : "Shows \(bot.name)'s screen live.")
        }
      }
      Text(stateLine)
        .font(.footnote)
        .foregroundStyle(ADEColor.textMuted)
        .padding(.bottom, 8)
      if watching {
        Group {
          if let session {
            MacDesktopLivePicture(session: session)
          } else {
            // Paused while the app is away; it picks up again on return.
            RoundedRectangle(cornerRadius: 12, style: .continuous)
              .fill(Color.black.opacity(0.12))
              .aspectRatio(screen.height > 0 ? CGFloat(screen.width) / CGFloat(screen.height) : 16 / 9, contentMode: .fit)
          }
        }
        .accessibilityLabel("\(bot.name)'s screen")
        .padding(.bottom, 10)
      }
      if screen.windows.isEmpty {
        CtoEmptyLine(symbol: "macwindow", text: "No windows open")
      } else {
        ADESettingsRows {
          ForEach(screen.windows) { window in
            HStack(spacing: 10) {
              Image(systemName: "macwindow")
                .font(.system(size: 14))
                .foregroundStyle(ADEColor.textSecondary)
                .frame(width: 24)
              VStack(alignment: .leading, spacing: 1) {
                Text(window.shownTitle)
                  .font(.subheadline)
                  .foregroundStyle(ADEColor.textPrimary)
                  .lineLimit(1)
                Text(window.minimized ? "\(window.appName), minimized" : window.appName)
                  .font(.footnote)
                  .foregroundStyle(ADEColor.textMuted)
                  .lineLimit(1)
              }
              Spacer(minLength: 0)
            }
            .padding(.horizontal, ADEKit.inset)
            .frame(minHeight: 48)
            .opacity(window.minimized ? 0.7 : 1)
          }
        }
      }
      if !canWatch {
        Text(machineKey == nil
          ? "Its live view opens while \(homeLabel) is connected."
          : "Watching its screen from the phone needs a newer \(Brand.name) on \(homeLabel).")
          .font(.footnote)
          .foregroundStyle(ADEColor.textMuted)
          .fixedSize(horizontal: false, vertical: true)
          .padding(.top, 8)
      } else if watching, !fixture {
        Button("Close its screen", role: .destructive) { confirmClose = true }
          .font(.footnote.weight(.medium))
          .padding(.top, 10)
      }
      if let closeError {
        Text(closeError).font(.footnote).foregroundStyle(ADEColor.danger).padding(.top, 6)
      }
    }
    .confirmationDialog("Close \(bot.name)'s screen?", isPresented: $confirmClose, titleVisibility: .visible) {
      Button("Close screen", role: .destructive) { Task { await closeScreen() } }
    } message: {
      Text("Its windows close on \(homeLabel).")
    }
    .onDisappear {
      watching = false
      stopSession()
    }
    .onChange(of: scenePhase) { _, phase in
      if phase == .active {
        if watching { startSession() }
      } else if phase == .background {
        stopSession()
      }
    }
    .onChange(of: machineKey) { _, _ in
      // The home's link changed (a new socket or none): watch again on the new one.
      stopSession()
      if watching { startSession() }
    }
  }

  private func toggle() {
    ADEHaptics.light()
    if watching {
      watching = false
      stopSession()
    } else {
      watching = true
      startSession()
    }
  }

  private func startSession() {
    guard !fixture, session == nil, scenePhase == .active, let machineKey else { return }
    let mounted = mountBotScreenLiveSession(
      screen: .init(botId: bot.id, machineKey: machineKey, width: screen.width, height: screen.height),
      ownerId: screen.ownerId,
      subscriptionId: subscriptionId,
      hostName: homeLabel,
      using: syncService
    )
    session = mounted
    Task { await mounted.start(using: syncService) }
  }

  private func stopSession() {
    guard let session else { return }
    session.stop(using: syncService)
    self.session = nil
  }

  @MainActor
  private func closeScreen() async {
    guard let machineKey else { return }
    closeError = nil
    do {
      try await syncService.botScreenStop(botId: bot.id, machineKey: machineKey)
      watching = false
      stopSession()
    } catch {
      closeError = error.localizedDescription
    }
  }
}

private extension String {
  var nonEmptyOrNil: String? { isEmpty ? nil : self }
}

// MARK: - Proof preview

/// One proof item opened in place: a screenshot read from the home that filed
/// it (`chat.getImageDataUrl`, only while that home is live), else what it is.
struct BotProofPreviewSheet: View {
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  let bot: BotSummary
  let home: BotHomeView
  let proof: BotOutputProof
  @State private var image: UIImage?
  @State private var failed = false
  @Environment(\.dismiss) private var dismiss

  var body: some View {
    NavigationStack {
      ScrollView {
        VStack(alignment: .leading, spacing: 12) {
          if let image {
            Image(uiImage: image)
              .resizable()
              .scaledToFit()
              .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
              .accessibilityLabel(proof.title ?? "Screenshot")
          } else if proof.isPicture && home.live && !failed {
            ProgressView().frame(maxWidth: .infinity, minHeight: 160)
          } else {
            Text("\(proof.kindWord) filed on \(home.label).")
              .font(.subheadline)
              .foregroundStyle(ADEColor.textSecondary)
          }
          if let description = proof.description?.nonEmptyOrNil {
            Text(description)
              .font(.footnote)
              .foregroundStyle(ADEColor.textMuted)
          }
        }
        .padding(20)
      }
      .navigationTitle(proof.title?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmptyOrNil ?? proof.kindWord)
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
      }
    }
    .presentationDetents([.medium, .large])
    .task(id: proof.id) { await loadPicture() }
  }

  @MainActor
  private func loadPicture() async {
    guard proof.isPicture, home.live, let path = proof.uri else { return }
    do {
      let answer = try await syncPublishes.service.botsCall(bot, method: "chat.getImageDataUrl", args: ["path": path])
      guard let dataUrl = (answer as? [String: Any])?["dataUrl"] as? String,
            let data = WorkToolsSheet.decodeDataUrl(dataUrl),
            let decoded = UIImage(data: data) else {
        failed = true
        return
      }
      image = decoded
    } catch {
      failed = true
    }
  }
}
