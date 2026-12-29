import SwiftUI

/// Counterpart of CloudComputerList. Opening a provider reads the account
/// directory only. Only an explicit tap on an awake row can connect a host.
struct SettingsProviderCloudComputers: View {
  private struct Selection: Equatable {
    let instance: String
    let machine: String
  }

  let syncService: SyncService
  /// Nil for Antigravity, which keeps one sign-in on each computer.
  let provider: ProviderAccountProvider?
  /// Antigravity's sheet, held by the page.
  var antigravityRoute: Binding<AntigravitySheetRoute?> = .constant(nil)
  var onChanged: () -> Void = {}
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @EnvironmentObject private var fleet: MachineFleet
  @StateObject private var directory = ProviderAccountsMachineDirectory()
  @State private var selected: Selection?
  @State private var reading = true
  @State private var failed = false
  @State private var refresh = 0
  @State private var attempt = 0
  @State private var connecting = false
  /// Antigravity's explicit wake of a sleeping computer.
  @State private var askingToWake: CloudServerInstance?
  @State private var waking: String?
  @State private var wakeFailed: String?
  @State private var wakeTask: Task<Void, Never>?

  private func canWake(_ computer: CloudServerInstance) -> Bool {
    provider == nil && computer.isResting && computer.machineKey != nil && computer.unavailable == nil
      && !computer.signedOut && !computer.pastDue && !computer.isUpdating && !computer.macStopping && !computer.isStopping
  }

  private func supported(_ host: ProviderAccountsHost) -> Bool {
    provider == nil ? host.supportsProviderAccountsAction(settingsProviderSignInAction(.antigravity)) : host.supportsProviderAccounts
  }

  private static func name(_ computer: CloudServerInstance) -> String {
    computer.laneName ?? computer.name ?? Brand.cloudName
  }

  private var computers: [CloudServerInstance] {
    #if DEBUG
    if ApiConnectionsStore.shared.previewing {
      return [
        CloudServerInstance(id: "preview-1", name: "Website", status: "sleeping", pastDue: false, metadata: [:]),
        CloudServerInstance(id: "preview-2", name: "Mobile app", status: "sleeping", pastDue: false, metadata: [:])
      ]
    }
    #endif
    return syncService.cloudServerInstances.filter { !$0.isGone && !$0.isBorrowed && $0.botId == nil }
      .sorted { $0.isAwake && !$1.isAwake }
  }

  private func available(_ computer: CloudServerInstance) -> Bool {
    computer.isAwake && computer.machineKey != nil && computer.unavailable == nil &&
      !computer.signedOut && !computer.pastDue && !computer.isUpdating && !computer.macStopping
  }

  private func status(_ computer: CloudServerInstance) -> String {
    if let message = computer.unavailable { return message }
    if computer.signedOut { return "Signed out of \(Brand.name)" }
    if computer.pastDue { return "Payment required" }
    if computer.macStopping || computer.idleSaving || computer.isStopping { return "Going to sleep" }
    if computer.isUpdating { return "Updating" }
    if computer.isComingUp { return "Starting" }
    if computer.status == "failed" { return "Unavailable" }
    if computer.isResting { return "Sleeping" }
    return available(computer) ? "Awake" : "Connecting"
  }

  var body: some View {
    let rows = computers
    let picked = rows.first { $0.id == selected?.instance && $0.machineKey == selected?.machine && available($0) }
    ADESettingsSection(
      "Cloud computers",
      hint: "Sign in to \(provider?.title ?? "Antigravity") separately on each computer.",
      trailing: {
        Button { refresh += 1 } label: { Image(systemName: "arrow.clockwise") }
          .buttonStyle(ADEKitButtonStyle())
          .accessibilityLabel("Refresh cloud computers")
          .disabled(reading)
      }
    ) {
      if failed {
        ADESettingsNotice(message: "Couldn't check your cloud computers. Refresh to try again.", tone: .warn)
      }
      ADESettingsRows {
        if rows.isEmpty && reading {
          ADESettingsLoadingRow(title: "Checking cloud computers…")
        } else if rows.isEmpty && !failed {
          ADESettingsRow("Your cloud computers will appear here when you start a Cloud chat.")
        }
        ForEach(rows, id: \.id) { computer in
          let name = Self.name(computer)
          if available(computer), let key = computer.machineKey, !failed {
            let expanded = picked?.id == computer.id
            Button { selected = expanded ? nil : Selection(instance: computer.id, machine: key) } label: {
              ADESettingsRow(title: name, hint: status(computer), symbol: "cloud.fill", tint: .violet) {
                Image(systemName: expanded ? "chevron.up" : "chevron.down")
                  .font(.caption.bold()).foregroundStyle(ADEColor.textMuted)
              }
            }
            .buttonStyle(ADEKitRowButtonStyle())
          } else if waking == computer.id || canWake(computer) {
            ADESettingsRow(title: name, hint: wakeFailed == computer.id ? "Couldn't wake it. Try again." : status(computer), symbol: "moon.fill") {
              Button(waking == computer.id ? "Waking…" : "Wake and sign in") { askingToWake = computer }
                .buttonStyle(ADEKitButtonStyle())
                .disabled(waking != nil || failed)
                .accessibilityLabel("Wake \(name) and sign in to Antigravity")
            }
          } else {
            ADESettingsRow(title: name, hint: status(computer), symbol: computer.isResting ? "moon.fill" : "cloud.fill") {
              EmptyView()
            }
          }
        }
      }
      if let computer = picked, let selected {
        let host = failed ? nil : liveHost(computer)
        let name = Self.name(computer)
        let machine = host.map { directory.machine(id: selected.machine, name: name, host: $0) }
          ?? retainedMachine(selected)
        if !failed && (host == nil || host.map(supported) == false) {
          accountControls(computer)
        }
        if provider == nil {
          if machine != nil, host.map(supported) != false {
            AntigravityComputerSection(machineName: name, host: host, route: antigravityRoute, onChanged: onChanged)
              .id(selected.machine)
          }
        } else if let provider, let machine, host?.supportsProviderAccounts != false {
          // Keep the sign-in sheet in place across a short socket reconnect.
          // A cached section is read-only and scoped to the exact selection.
          ProviderAccountsInlineSection(
            provider: provider, machine: machine, store: machine.store(for: provider),
            machineName: name, canChange: host?.canChangeProviderAccounts == true
          )
          .id(selected.machine)
          .disabled(host == nil)
        }
      }
    }
    .onChange(of: picked?.id) { _, current in
      if current == nil && !failed { selected = nil }
    }
    .alert(
      "Wake \(askingToWake.map(Self.name) ?? "this computer")?",
      isPresented: Binding(get: { askingToWake != nil }, set: { if !$0 { askingToWake = nil } }),
      presenting: askingToWake
    ) { computer in
      Button("Wake and sign in") { wake(computer) }
      Button("Cancel", role: .cancel) {}
    } message: { _ in
      Text("Antigravity signs in on that computer, so it has to be on. \(CloudBalanceWords(AccountCloudStore.shared.account).wakingUses)")
    }
    // The page closed during the wake: no sign-in opens on another screen.
    .onDisappear { wakeTask?.cancel() }
    .task(id: refresh) {
      #if DEBUG
      if ApiConnectionsStore.shared.previewing { reading = false; return }
      #endif
      reading = true
      syncService.refreshCloudServerIfStale(force: refresh > 0)
      await syncService.cloudServerReadTask?.value
      guard !Task.isCancelled else { return }
      failed = syncService.cloudServerLastReadFailed
      reading = false
    }
    .task(id: "\(picked?.id ?? "")|\(attempt)") {
      guard let computer = picked, !failed, liveHost(computer) == nil else { connecting = false; return }
      connecting = true
      _ = await syncService.connectLaunchedCloudComputer(
        instanceId: computer.id, chatId: nil, origin: nil, wake: false
      )
      if !Task.isCancelled { connecting = false }
    }
  }

  private func wake(_ computer: CloudServerInstance) {
    guard waking == nil, let key = computer.machineKey else { return }
    waking = computer.id
    wakeFailed = nil
    wakeTask = Task {
      let host = await syncService.claudeAuthHost(instanceId: computer.id, wake: true)
      waking = nil
      guard !Task.isCancelled else { return }
      guard let host, host.providerAccountsConnected else {
        wakeFailed = computer.id
        return
      }
      selected = Selection(instance: computer.id, machine: key)
      // An older computer shows its own "update" line in the opened row.
      guard supported(host), antigravityRoute.wrappedValue == nil else { return }
      antigravityRoute.wrappedValue = AntigravitySheetRoute(step: .google, host: host, machineName: Self.name(computer))
    }
  }

  private func retainedMachine(_ selection: Selection) -> ProviderAccountsMachine? {
    guard let previous = directory.lastKnown(id: selection.machine) else { return nil }
    if previous.host === syncService,
       syncService.workspaceMachineKey != syncService.cloudFleetKey(accountMachineKey: selection.machine) {
      return nil
    }
    return previous
  }

  private func liveHost(_ computer: CloudServerInstance) -> ProviderAccountsHost? {
    guard available(computer), let key = computer.machineKey,
          let current = syncService.cloudServerInstances.first(where: { $0.id == computer.id }),
          current.machineKey == key, available(current),
          let host = syncService.connectedProviderHost(instanceId: computer.id),
          host.providerAccountsConnected else { return nil }
    return host
  }

  @ViewBuilder private func accountControls(_ computer: CloudServerInstance) -> some View {
    if let host = liveHost(computer), !supported(host) {
      ADESettingsNotice(message: SettingsPageCopy.updateADE(on: Self.name(computer)), tone: .neutral)
    } else if connecting {
      ADESettingsLoadingRow(title: "Connecting…")
    } else {
      ADESettingsNotice(message: "This computer isn't connected.", tone: .neutral,
                        actionTitle: "Retry", action: { attempt += 1 })
    }
  }
}

/// Account keys belong on their provider's detail page and work without a live computer.
struct SettingsCloudProviderAccess: View {
  let syncService: SyncService
  let provider: CloudCatalogProvider
  @ObservedObject private var launches = AccountCloudLaunchStore.shared
  @ObservedObject private var apiConnections = ApiConnectionsStore.shared
  @State private var signIns: CloudAccountSignIns?
  @State private var signInsError: String?
  @State private var saveGeneration = 0
  @State private var savesOut = 0
  @State private var savesOverlapped = false
  #if DEBUG
  /// Fixture screens show these sign-ins and read nothing.
  var fixtureSignIns: CloudAccountSignIns?
  #endif

  var body: some View {
    let hasSharedConnection: Bool? = apiConnections.hasLoaded && apiConnections.loadError == nil
      ? apiConnections.connections.contains { $0.whereScope.allowsCloud } : nil
    let keys = signIns ?? launches.accountSignIns
    ADESettingsSection("\(Brand.cloudName) access") {
      if let signInsError {
        ADESettingsNotice(
          message: "Couldn't read your saved keys. \(signInsError)",
          tone: .crit,
          actionTitle: "Try again",
          action: { Task { await loadSignIns() } }
        )
      } else if keys?.unknown == true {
        ADESettingsNotice(
          message: "Couldn't check your saved keys right now.",
          tone: .warn,
          actionTitle: "Try again",
          action: { Task { await loadSignIns() } }
        )
      }
      ADESettingsRows {
        SettingsCloudProviderRow(
          syncService: syncService,
          provider: provider,
          hasSharedConnection: hasSharedConnection,
          signIn: keys?.signIns.first { $0.providers.contains(provider.provider) },
          vaultUnknown: keys == nil || keys?.unknown == true,
          carried: keys?.carried[provider.provider],
          beginSave: beginSave,
          finishSave: finishSave
        )
      }
    }
    .task {
      #if DEBUG
      if apiConnections.previewing {
        signIns = ApiConnectionPreview.signIns
        return
      }
      if let fixtureSignIns {
        signIns = fixtureSignIns
        return
      }
      #endif
      if launches.accountSignIns == nil || launches.accountSignIns?.unknown == true {
        await loadSignIns()
      }
    }
  }

  private func beginSave() -> SettingsCloudKeySave {
    saveGeneration += 1
    savesOut += 1
    if savesOut > 1 { savesOverlapped = true }
    return SettingsCloudKeySave(generation: saveGeneration, stamp: launches.signInsStamp(), owner: AccountService.shared.currentPairingAuthorization)
  }

  private func finishSave(_ reply: CloudAccountSignIns?, save: SettingsCloudKeySave) {
    savesOut -= 1
    if let reply, save.generation == saveGeneration, save.owner == AccountService.shared.currentPairingAuthorization {
      signInsError = nil
      // The new chat's free default reads the same answer (`workCloudNothingSignedIn`).
      launches.noteAccountSignIns(reply, savedAt: save.stamp)
    }
    guard savesOut == 0, savesOverlapped else { return }
    savesOverlapped = false
    Task { await loadSignIns() }
  }

  private func loadSignIns() async {
    let stamp = launches.signInsStamp()
    let owner = AccountService.shared.currentPairingAuthorization
    let generation = saveGeneration
    func current() -> Bool {
      owner == AccountService.shared.currentPairingAuthorization && stamp == launches.signInsStamp() && generation == saveGeneration
    }
    guard let client = await syncService.cloudServerClient() else {
      guard current() else { return }
      signInsError = "Sign in to \(Brand.name) again to see your saved keys."
      return
    }
    do {
      let read = try await client.accountSignIns()
      guard current() else { return }
      launches.noteAccountSignIns(read, readAt: stamp)
      signInsError = nil
    } catch {
      guard current() else { return }
      signInsError = cloudServerFailureMessage(error)
    }
  }
}

/// One key save: the view's save counter and the store's sign-in stamp when it started.
private struct SettingsCloudKeySave {
  let generation: Int
  let stamp: AccountSignInsStamp
  let owner: AccountPairingAuthorization?
}

private struct SettingsCloudProviderRow: View {
  let syncService: SyncService
  let provider: CloudCatalogProvider
  let hasSharedConnection: Bool?
  let signIn: CloudAccountSignIn?
  let vaultUnknown: Bool
  /// Whether ADE desktop's sign-in reached ADE Cloud (a `desktop` provider); nil when unknown.
  let carried: Bool?
  let beginSave: () -> SettingsCloudKeySave
  let finishSave: (CloudAccountSignIns?, _ save: SettingsCloudKeySave) -> Void
  @Environment(\.openURL) private var openURL
  @State private var editing = false
  @State private var value = ""
  @State private var busy = false
  @State private var error: String?
  /// Dropped on save: the keyboard would hide the answer under the field.
  @FocusState private var fieldFocused: Bool

  // Older catalogs still describe Claude as a pasted pass. Subscription
  // sign-in belongs to the computer even if the account reports a saved item.
  private var perComputer: Bool {
    provider.provider == "claude" || provider.provider == "antigravity" || provider.remoteSignIn == "terminal"
  }
  private var isCodex: Bool { provider.provider == "codex" }
  private var isAntigravity: Bool { provider.provider == "antigravity" }
  /// The account sign-in stays on each computer, and a saved key is a second way.
  private var takesOptionalKey: Bool { isCodex || isAntigravity }
  private var saved: Bool { signIn?.saved == true }
  private var hasConnection: Bool {
    provider.provider == "opencode" && (hasSharedConnection ?? provider.models.contains { $0.id.hasPrefix("opencode/daex-") })
  }

  private var status: (text: String, tone: ADEKitTone) {
    if takesOptionalKey {
      return saved ? ("Key saved", .ok) : ("Per computer", .neutral)
    }
    if perComputer { return ("Per computer", .neutral) }
    if provider.provider == "opencode" && !saved && !hasConnection { return ("Optional", .neutral) }
    switch provider.remoteSignIn {
    case "desktop": return carried == true ? ("Signed in from \(Brand.name) desktop", .ok) : ("Sign in from \(Brand.name) desktop", .neutral)
    case "api_key":
      if hasConnection { return ("API connected", .ok) }
      if saved { return ("Key saved", .ok) }
      return vaultUnknown ? ("Couldn't check", .neutral) : ("Needs a key", .warn)
    default: return ("Signs in at your first chat", .neutral)
    }
  }

  private var line: String {
    if isCodex {
      return saved
        ? "\(signIn?.keyName ?? "OpenAI API key") saved to your account. ChatGPT sign-ins stay on each cloud computer."
        : "ChatGPT sign-ins stay on each cloud computer. Or save an OpenAI API key for API usage."
    }
    if isAntigravity {
      return saved
        ? "\(signIn?.keyName ?? "Gemini API key") saved to your account and billed there. Google sign-ins stay on each cloud computer and take priority."
        : "Google sign-ins stay on each cloud computer. Or save a Gemini API key, billed to your Gemini API account."
    }
    if perComputer { return "Not shared. Sign in on each cloud computer" }
    if hasConnection { return "Uses the API connections you share with \(Brand.cloudName). OpenRouter is optional." }
    if provider.provider == "opencode", !saved { return "Share an API connection or add an OpenRouter key." }
    switch provider.remoteSignIn {
    case "desktop":
      return carried == true
        ? "Your \(Brand.name) desktop sign-in reached \(Brand.cloudName), so cloud chats can use it."
        : "This provider signs in only in \(Brand.name) desktop. Sign in there, and cloud chats can use it."
    case "api_key": return "\(signIn?.keyName ?? "An API key"), saved to your account."
    case "url_paste": return "Open the provider’s sign-in page and paste the code when prompted."
    default: return "The cloud computer shows a code. Enter it on the provider's page."
    }
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack(alignment: .center, spacing: 8) {
        Text(provider.provider == "opencode" ? "OpenRouter" : provider.label)
          .font(.system(size: 15, weight: .medium))
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(1)
        Spacer(minLength: 6)
        ADEKitTag(text: status.text, tone: status.tone, keepsCase: true)
      }
      Text(line)
        .font(.system(size: 12.5))
        .foregroundStyle(ADEColor.textSecondary)
        .fixedSize(horizontal: false, vertical: true)
      if (!perComputer && provider.remoteSignIn == "api_key") || takesOptionalKey, let signIn {
        if editing {
          HStack(spacing: 8) {
            SecureField(signIn.keyName, text: $value)
              .textInputAutocapitalization(.never)
              .autocorrectionDisabled()
              .font(.system(size: 14))
              .padding(.horizontal, 10)
              .frame(minHeight: 36)
              .background(ADEColor.recessedBackground, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
              .accessibilityLabel("\(signIn.keyName) for \(provider.label)")
              .focused($fieldFocused)
              .onSubmit(save)
            Button(busy ? "Saving…" : "Save", action: save)
              .buttonStyle(ADEKitButtonStyle(prominent: true))
              .disabled(busy || value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
          }
          HStack(spacing: 8) {
            Button("Cancel") {
              editing = false
              value = ""
            }
            .buttonStyle(ADEKitButtonStyle())
            if let link = signIn.keyUrl.flatMap(URL.init(string:)) {
              Button("Get a key") { openURL(link) }
                .buttonStyle(ADEKitButtonStyle())
            }
          }
        } else {
          HStack(spacing: 8) {
            Button(saved ? "Replace" : hasConnection ? "Add OpenRouter key" : "Add key") { editing = true }
              .buttonStyle(ADEKitButtonStyle())
            if saved {
              Button("Remove", action: remove)
                .buttonStyle(ADEKitButtonStyle(tone: .crit))
            }
          }
          .disabled(busy)
        }
      }
      if let error {
        Text("Couldn't save the key for \(provider.label). \(error)")
          .font(.system(size: 12.5))
          .foregroundStyle(ADEColor.danger)
          .fixedSize(horizontal: false, vertical: true)
      }
    }
    .padding(.vertical, 10)
    .padding(.horizontal, 14)
  }

  private func save() {
    let key = value.trimmingCharacters(in: .whitespacesAndNewlines)
    guard let signIn, !key.isEmpty, !busy else { return }
    run {
      try await $0.saveAccountSignIn(signIn.id, key: key)
    } then: {
      value = ""
      editing = false
    }
  }

  private func remove() {
    guard let signIn, !busy else { return }
    run { try await $0.removeAccountSignIn(signIn.id) } then: {}
  }

  private func run(_ call: @escaping (CloudServerClient) async throws -> CloudAccountSignIns, then done: @escaping () -> Void) {
    busy = true
    error = nil
    fieldFocused = false
    let ticket = beginSave()
    Task {
      var reply: CloudAccountSignIns?
      defer {
        busy = false
        finishSave(reply, ticket)
      }
      guard let client = await syncService.cloudServerClient(),
            ticket.owner == AccountService.shared.currentPairingAuthorization else {
        error = "Sign in to \(Brand.name) again, then try again."
        return
      }
      do {
        reply = try await call(client)
        done()
      } catch {
        self.error = cloudServerFailureMessage(error)
      }
    }
  }
}
