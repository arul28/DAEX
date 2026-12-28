import SwiftUI

/// Settings › Providers for a person with no computer of their own: what
/// each coding agent needs on ADE Cloud, from the account server
/// (`GET /cloud/models`, `GET /cloud/sign-ins`). API keys save to the account
/// vault (`PUT /cloud/sign-ins/:id`), and every later cloud computer reads
/// them. The web shows the same list (`AccountCloudProvidersPanel.tsx`).
struct SettingsCloudAccountProviders: View {
  let syncService: SyncService
  @ObservedObject private var launches = AccountCloudLaunchStore.shared
  @ObservedObject private var apiConnections = ApiConnectionsStore.shared
  @State private var signIns: CloudAccountSignIns?
  @State private var signInsError: String?
  /// Saves from several rows at once: only the newest reply lands, and the
  /// list reads again once every overlapping save has ended.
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
    ADESettingsSection("Providers on \(Brand.cloudName)", hint: "Sign-ins and keys available to your cloud computers.") {
      if let error = launches.catalogError, launches.catalog == nil {
        ADESettingsNotice(
          message: "Couldn't load the providers. \(error)",
          tone: .crit,
          actionTitle: "Try again",
          // Labelled: an unlabelled trailing closure binds to `dismiss`, so
          // the Try again button did nothing and an × ran the retry.
          action: { Task { await launches.loadCatalogIfNeeded(using: syncService) } }
        )
      }
      if let signInsError {
        ADESettingsNotice(
          message: "Couldn't read your saved keys. \(signInsError)",
          tone: .crit,
          actionTitle: "Try again",
          action: { Task { await loadSignIns() } }
        )
      }
      if let catalog = launches.catalog {
        ADESettingsRows {
          ForEach(catalog.providers, id: \.provider) { provider in
            SettingsCloudProviderRow(
              syncService: syncService,
              provider: provider,
              hasSharedConnection: hasSharedConnection,
              signIn: signIns?.signIns.first { $0.providers.contains(provider.provider) },
              vaultUnknown: signIns?.unknown == true,
              carried: signIns?.carried[provider.provider],
              beginSave: beginSave,
              finishSave: finishSave
            )
          }
        }
      } else if launches.catalogError == nil {
        ADESettingsRows {
          ADESettingsLoadingRow(title: "Loading the providers…")
        }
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
      async let catalog: Void = launches.loadCatalogIfNeeded(using: syncService)
      async let keys: Void = loadSignIns()
      _ = await (catalog, keys)
    }
  }

  private func beginSave() -> SettingsCloudKeySave {
    saveGeneration += 1
    savesOut += 1
    if savesOut > 1 { savesOverlapped = true }
    return SettingsCloudKeySave(generation: saveGeneration, stamp: launches.signInsStamp())
  }

  private func finishSave(_ reply: CloudAccountSignIns?, save: SettingsCloudKeySave) {
    savesOut -= 1
    if let reply, save.generation == saveGeneration {
      signIns = reply
      // The new chat's free default reads the same answer (`workCloudNothingSignedIn`).
      launches.noteAccountSignIns(reply, savedAt: save.stamp)
    }
    guard savesOut == 0, savesOverlapped else { return }
    savesOverlapped = false
    Task { await loadSignIns() }
  }

  private func loadSignIns() async {
    let stamp = launches.signInsStamp()
    guard let client = await syncService.cloudServerClient() else {
      signInsError = "Sign in to \(Brand.name) again to see your saved keys."
      return
    }
    do {
      let read = try await client.accountSignIns()
      signIns = read
      launches.noteAccountSignIns(read, readAt: stamp)
      signInsError = nil
    } catch {
      signInsError = cloudServerFailureMessage(error)
    }
  }
}

/// One key save: the view's save counter and the store's sign-in stamp when it started.
private struct SettingsCloudKeySave {
  let generation: Int
  let stamp: AccountSignInsStamp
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
  private var perComputer: Bool { provider.provider == "claude" || provider.remoteSignIn == "terminal" }
  private var isCodex: Bool { provider.provider == "codex" }
  private var saved: Bool { signIn?.saved == true }
  private var hasConnection: Bool {
    provider.provider == "opencode" && (hasSharedConnection ?? provider.models.contains { $0.id.hasPrefix("opencode/daex-") })
  }

  private var status: (text: String, tone: ADEKitTone) {
    if perComputer { return ("Per computer", .neutral) }
    if isCodex {
      return saved ? ("Key saved", .ok) : ("Per computer", .neutral)
    }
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
    if perComputer { return "Not shared. Sign in on each cloud computer" }
    if isCodex {
      return saved
        ? "\(signIn?.keyName ?? "OpenAI API key") saved to your account. ChatGPT sign-ins stay on each cloud computer."
        : "ChatGPT sign-ins stay on each cloud computer. Or save an OpenAI API key for API usage."
    }
    if hasConnection { return "Uses the API connections you share with \(Brand.cloudName). OpenRouter is optional." }
    if provider.provider == "opencode", !saved { return "Share an API connection above or add an OpenRouter key." }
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
        Text(provider.label)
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
      if !perComputer, (provider.remoteSignIn == "api_key" || isCodex), let signIn {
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
      guard let client = await syncService.cloudServerClient() else {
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
