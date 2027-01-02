import SwiftUI
import UIKit

/// The account's Claude and ChatGPT subscriptions for every Cloud computer
/// (`CloudPlanProvider`), as the screens read them. The account server decides.
@MainActor enum CloudPlan {
  private static var saved: CloudAccountSignIns? { AccountCloudLaunchStore.shared.planSignIns }

  /// Whether this provider's subscription runs in Cloud Chat, and one sign-in can serve every Cloud computer.
  static func isOn(_ provider: String?) -> Bool { saved?.planOn(provider) == true }
  /// Whether a saved sign-in can start a Cloud chat now.
  static func runs(_ plan: CloudPlanProvider) -> Bool { isOn(plan.rawValue) && saved?.planRuns(plan) == true }
  /// Whether ChatGPT ended the only sign-ins saved.
  static func ended(_ plan: CloudPlanProvider) -> Bool { holds(plan) && !runs(plan) && isOn(plan.rawValue) }
  /// Whether anything is saved, also while the switch is off.
  static func holds(_ plan: CloudPlanProvider) -> Bool { saved?.planRow(plan)?.saved == true || !accounts(plan).isEmpty }
  /// The accounts added next to the main one.
  static func accounts(_ plan: CloudPlanProvider) -> [CloudPlanAccount] { saved?.planRow(plan)?.accounts ?? [] }
  /// The account a chat moves to for "Use subscription": the main one while it works, else an added one.
  static func chatAccount(_ plan: CloudPlanProvider) -> String {
    guard let row = saved?.planRow(plan), !row.saved || row.needsSignIn else { return plan.rawValue }
    return row.accounts.first { !$0.needsSignIn }?.id ?? plan.rawValue
  }
  /// The sharing switch does not cover a subscription saved for every Cloud computer, so its Off line says what does.
  static func sharingOff(_ line: String) -> String {
    let names = CloudPlanProvider.allCases.filter { runs($0) }.map(\.accountName)
    return names.isEmpty ? line
      : "\(line) Your \(names.joined(separator: " and ")) sign-in saved for all Cloud computers still works there until you disconnect it."
  }
  /// Settings keeps Disconnect for a saved sign-in while the switch is off.
  static func showsInSettings(_ plan: CloudPlanProvider) -> Bool { isOn(plan.rawValue) || holds(plan) }

  /// The plan that can sign this account of a Cloud computer in, or nil: the
  /// switch is off, or someone made that account on the computer itself.
  static func offered(_ provider: String?, instanceId: String?) -> CloudPlanProvider? {
    guard isOn(provider), let plan = provider.flatMap(CloudPlanProvider.init(rawValue:)), plan.savedId(for: instanceId) != nil else { return nil }
    return plan
  }

  /// What a job that runs without the person says about the subscription.
  static func unattendedLine(_ plan: CloudPlanProvider) -> String {
    if runs(plan) { return "Runs on your \(plan.accountName) subscription." }
    return ended(plan)
      ? "\(plan.accountName) ended your sign-in. Connect it again so this can run without you."
      : "Connect \(plan.accountName) once for all your Cloud computers, so this can run without you."
  }
}

/// Every subscription's connection, for a settings card. Empty while both switches are off and nothing is saved.
struct CloudPlanConnections: View {
  let syncService: SyncService
  @ObservedObject private var launches = AccountCloudLaunchStore.shared

  var body: some View {
    // The stack is there with no rows too, so the first open reads whether there are any.
    VStack(alignment: .leading, spacing: 0) {
      ForEach(CloudPlanProvider.allCases.filter { CloudPlan.showsInSettings($0) }) { plan in
        CloudPlanConnection(plan: plan, syncService: syncService).padding(14)
        ADESettingsHairline()
      }
    }
    .task { await launches.loadCatalogIfNeeded(using: syncService) }
  }
}

/// One subscription's connection on its own sheet, for a notice that asks for it.
struct CloudPlanSheet: View {
  let plan: CloudPlanProvider
  @Environment(\.dismiss) private var dismiss

  var body: some View {
    NavigationStack {
      ADESettingsPage(title: "\(plan.accountName) on \(Brand.cloudName)") {
        CloudPlanConnection(plan: plan, syncService: SyncMenuSafePublisher.shared.service) { dismiss() }
          .adeKitCard()
      }
      .toolbar {
        ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
      }
    }
  }
}

/// Signs a Claude or ChatGPT subscription in for every Cloud computer, and
/// lists what is saved. Nothing here is sent through a chat message.
struct CloudPlanConnection: View {
  @SavedSetting(StreamerMode.key) private var streamerMode = false
  let plan: CloudPlanProvider
  let syncService: SyncService
  var inChat = false
  /// In a chat: the account it uses on its computer.
  var instanceId: String? = nil
  var onSaved: @MainActor () async -> Void = {}
  @ObservedObject private var launches = AccountCloudLaunchStore.shared
  @State private var editing = false
  @State private var removing = false
  /// The account the form or the Disconnect question is about. Nil: the main one.
  @State private var picked: Target?
  @State private var adding = false
  /// Kept until it is used, so a code step closed and opened again shows the same code.
  @State private var newId = ""
  @State private var name = ""
  @State private var token = ""
  @State private var saving = false
  @State private var notice: String?
  @State private var error: String?
  @State private var submitted = false
  @State private var dismissed = false
  @State private var copiedCommand = false

  private struct Target: Equatable, Identifiable {
    var id: String
    var name: String
    var needsSignIn = false
  }

  private var isCodex: Bool { plan == .codex }
  private var row: CloudAccountSignIn? { launches.planSignIns?.planRow(plan) }
  private var main: Target { Target(id: plan.mainId, name: row?.name ?? plan.accountName, needsSignIn: row?.needsSignIn == true) }
  private var target: Target { picked ?? main }
  private var saved: Bool { row?.saved == true }
  private var locked: Bool { !CloudPlan.isOn(plan.rawValue) }
  private var unreadable: Bool { launches.planSignIns == nil && (launches.accountSignIns?.unknown == true || launches.signInsError != nil) }
  private var added: [CloudPlanAccount] { row?.accounts ?? [] }
  private var listed: [Target] {
    (saved ? [main] : []) + added.map { Target(id: $0.id, name: $0.name, needsSignIn: $0.needsSignIn) }
  }
  /// A single Claude token has no name to list. A ChatGPT account has its email.
  private var showsList: Bool { !added.isEmpty || (isCodex && saved) }
  /// The saved account this chat's sign-in would use.
  private var chatTarget: Target {
    let id = plan.savedId(for: instanceId) ?? plan.mainId
    return listed.first { $0.id == id } ?? Target(id: id, name: plan.accountName)
  }
  private var heldForChat: Bool { listed.contains { $0.id == chatTarget.id } }

  /// An address is never read out on a shared screen.
  private func shown(_ account: Target) -> String {
    guard streamerMode, let index = listed.firstIndex(where: { $0.id == account.id }) else { return account.name }
    return "\(plan.accountName) account \(index + 1)"
  }

  private var statusLine: String {
    if unreadable { return "Couldn’t check your saved sign-ins." }
    if locked {
      return isCodex
        ? "Saved ChatGPT sign-ins are off right now. Sign in on each Cloud computer."
        : "Setup tokens are off right now. Sign in on each Cloud computer."
    }
    if listed.isEmpty { return "Sign in once for every Cloud computer." }
    return CloudPlan.runs(plan) ? "On all your Cloud computers" : "Sign in again to use it on your Cloud computers."
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      if !inChat {
        HStack(spacing: 9) {
          WorkProviderLogo(provider: plan.rawValue, tint: providerTint(plan.rawValue), size: 22)
          VStack(alignment: .leading, spacing: 2) {
            Text("\(plan.accountName) subscription").font(.subheadline.weight(.semibold))
            Text(statusLine).font(.caption).foregroundStyle(.secondary)
          }
        }
      }
      if submitted {
        Label(isCodex ? "ChatGPT connected. Waiting for Codex…" : "Token saved. Waiting for Claude Code…", systemImage: "checkmark.circle")
      } else if editing {
        Button("Back", systemImage: "chevron.left") { reset() }
        if isCodex {
          CodexPlanCodeStep(accountId: target.id, syncService: syncService) { await finishCodex($0) }
        } else {
          claudeForm
        }
      } else if unreadable {
        Text("Couldn’t read your sign-ins.").font(.caption).foregroundStyle(ADEColor.danger)
        Button("Try again") {
          Task {
            launches.signInsMayHaveChanged()
            await launches.loadCatalogIfNeeded(using: syncService)
          }
        }.buttonStyle(ADEKitButtonStyle())
      } else if inChat {
        Button { edit(chatTarget) } label: {
          Label(heldForChat ? (isCodex ? "Sign in to ChatGPT again" : "Replace Cloud setup token") : "All my \(Brand.cloudName) computers", systemImage: "cloud")
        }.buttonStyle(ADEKitButtonStyle(prominent: false))
        if let url = URL(string: isCodex ? "https://chatgpt.com" : "https://claude.ai/login") {
          Link("New to \(plan.accountName)? Create an account ↗", destination: url).font(.footnote)
        }
        Text("Set up once for future Cloud computers. Your personal sign-ins stay separate.")
          .font(.caption).foregroundStyle(.secondary)
      } else if showsList {
        ForEach(listed) { account in accountRow(account) }
        if !locked { addButton }
      } else {
        if !locked {
          Button { edit(nil) } label: {
            Label(saved ? "Replace Cloud setup token" : "Connect", systemImage: "cloud")
          }.buttonStyle(ADEKitButtonStyle(prominent: !saved))
        }
        if saved {
          if !locked { addButton }
          Button("Disconnect", role: .destructive) {
            picked = nil
            removing = true
          }
        }
      }
      if let notice { Text(notice).font(.caption).foregroundStyle(.secondary) }
      if let error { Text(error).font(.caption).foregroundStyle(ADEColor.danger) }
    }
    .disabled(saving)
    .alert("Disconnect \(shown(target)) from \(Brand.cloudName)?", isPresented: $removing) {
      Button("Cancel", role: .cancel) {}
      Button("Disconnect", role: .destructive) { Task { await update(remove: true) } }
    } message: {
      Text(isCodex
        ? "Codex signs out of this account on every Cloud computer. Sign-ins you made on a computer stay connected."
        : "New chats won't use this token. Separate computer sign-ins stay connected.")
    }
    .task { await launches.loadCatalogIfNeeded(using: syncService) }
    .onChange(of: launches.accountGeneration) { _, _ in
      reset()
      newId = ""
      submitted = false
    }
    .onAppear { dismissed = false }
    .onDisappear {
      token = ""
      dismissed = true
    }
  }

  private func accountRow(_ account: Target) -> some View {
    HStack {
      VStack(alignment: .leading, spacing: 1) {
        Text(shown(account)).font(.subheadline).lineLimit(1).truncationMode(.middle)
        if account.needsSignIn {
          Text("Sign-in ended").font(.caption).foregroundStyle(ADEColor.warning)
        } else if account.id == plan.mainId, listed.count > 1 {
          Text("Default").font(.caption).foregroundStyle(.secondary)
        }
      }
      Spacer()
      Menu {
        if !locked {
          Button(isCodex ? "Sign in again" : "Replace token", systemImage: "arrow.triangle.2.circlepath") { edit(account) }
        }
        Button("Disconnect", systemImage: "trash", role: .destructive) {
          picked = account
          removing = true
        }
      } label: {
        Image(systemName: "ellipsis").frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
      }
      .accessibilityLabel("\(shown(account)) options")
    }
  }

  @ViewBuilder private var claudeForm: some View {
    if adding {
      Text("1   Name this account").font(.subheadline.weight(.semibold))
      TextField("Work", text: $name).textFieldStyle(.roundedBorder).autocorrectionDisabled()
    } else if target.id != plan.mainId {
      Text("Replace \(shown(target))’s token").font(.subheadline.weight(.semibold))
    }
    Text("\(adding ? 2 : 1)   Run this in Terminal on your computer").font(.subheadline.weight(.semibold))
    HStack {
      Text("claude setup-token").font(.caption.monospaced()).textSelection(.enabled)
      Spacer()
      Button {
        UIPasteboard.general.string = "claude setup-token"
        copiedCommand = true
        Task {
          try? await Task.sleep(for: .seconds(1.5))
          copiedCommand = false
        }
      } label: {
        Image(systemName: copiedCommand ? "checkmark" : "doc.on.doc")
          .frame(minWidth: 44, minHeight: 44)
          .contentShape(Rectangle())
      }
      .accessibilityLabel(copiedCommand ? "Copied" : "Copy")
    }
    Text(target.id == plan.mainId ? "Sign in through your browser. Copy the token from Terminal." : "Sign in with this Claude account in your browser. Copy the token from Terminal.")
      .font(.caption).foregroundStyle(.secondary)
    Text("\(adding ? 3 : 2)   Paste your setup token").font(.subheadline.weight(.semibold))
    SecureField("Setup token", text: $token)
      .textInputAutocapitalization(.never).autocorrectionDisabled().textFieldStyle(.roundedBorder)
      .privacySensitive()
    Text("Encrypted for \(Brand.cloudName) only. Never added to messages.")
      .font(.caption).foregroundStyle(.secondary)
    Button(saving ? "Saving…" : inChat ? "Connect and continue" : "Save for Cloud") {
      Task { await update(remove: false) }
    }.buttonStyle(ADEKitButtonStyle(prominent: true)).disabled(token.isEmpty || (adding && name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty))
    if inChat {
      DisclosureGroup("Finish on my computer") {
        Text("Open Settings → \(Brand.cloudName) → Claude subscription on your computer. Return to this chat after connecting.")
          .font(.caption).foregroundStyle(.secondary)
      }.font(.footnote)
    }
  }

  @ViewBuilder private var addButton: some View {
    if !saved {
      Button("Connect your main account", systemImage: "plus") { edit(nil) }
    } else if added.count < CloudPlanAccount.limit - 1 {
      Button("Add another account", systemImage: "plus") {
        if newId.isEmpty { newId = CloudPlanAccount.newId(plan) }
        edit(Target(id: newId, name: ""), adding: true)
      }
    }
  }

  private func edit(_ account: Target?, adding: Bool = false) {
    reset()
    picked = account
    self.adding = adding
    editing = true
  }

  private func reset() {
    editing = false
    adding = false
    picked = nil
    name = ""
    token = ""
    notice = nil
    error = nil
    copiedCommand = false
  }

  /// ChatGPT said yes and the account server holds the sign-in, as `savedAs`.
  @MainActor private func finishCodex(_ savedAs: String) async {
    let asked = target.id
    let already = savedAs != asked
    if savedAs == newId { newId = "" }
    reset()
    if already {
      notice = inChat
        ? "This ChatGPT account was already connected. Its sign-in is renewed. To use it here, choose it in the model picker."
        : "This ChatGPT account was already connected. Its sign-in is renewed."
    }
    submitted = inChat && !already
    guard !dismissed, !(inChat && already) else { return }
    await onSaved()
  }

  /// Saves a Claude token or disconnects an account.
  @MainActor private func update(remove: Bool) async {
    guard !saving else { return }
    let value = token.trimmingCharacters(in: .whitespacesAndNewlines)
    guard remove || value.range(of: "^sk-ant-oat01-[A-Za-z0-9_-]{32,4096}$", options: .regularExpression) != nil else {
      error = "Paste the whole token from claude setup-token."
      return
    }
    let target = target
    let label = name.trimmingCharacters(in: .whitespacesAndNewlines)
    guard remove || !adding || (1...40).contains(label.utf16.count) else {
      error = "Give this account a name of up to 40 characters."
      return
    }
    let owner = AccountService.shared.currentPairingAuthorization
    let stamp = launches.signInsStamp()
    saving = true
    token = ""
    error = nil
    defer { saving = false }
    do {
      guard let client = await syncService.cloudServerClient(), owner == AccountService.shared.currentPairingAuthorization else {
        error = "Sign in to \(Brand.name) again."
        return
      }
      let reply = try await (remove ? client.removeAccountSignIn(target.id) : client.saveAccountSignIn(target.id, key: value, name: adding ? label : nil))
      guard owner == AccountService.shared.currentPairingAuthorization else { return }
      guard !reply.unknown, reply.planSaved(plan, id: target.id) == !remove else {
        error = "Couldn’t verify the change. Try again."
        return
      }
      launches.noteAccountSignIns(reply, savedAt: stamp)
      if target.id == newId { newId = "" }
      reset()
      picked = nil
      guard !remove else { return }
      submitted = inChat
      // "Not now" during the save keeps the token but must not send the waiting message.
      guard !dismissed else { return }
      await onSaved()
    } catch {
      // The token is never part of the report.
      CrashReporting.capture(error, context: ["operation": remove ? "cloud_plan_remove" : "cloud_plan_save", "provider": plan.rawValue])
      self.error = "Couldn’t save this change. Check your connection and try again."
    }
  }
}

/// A code for ChatGPT's page, asked for when the step opens and read until
/// ChatGPT answers. The account server keeps the sign-in: no login is on this phone.
private struct CodexPlanCodeStep: View {
  @SavedSetting(StreamerMode.key) private var streamerMode = false
  let accountId: String
  let syncService: SyncService
  let onDone: @MainActor (String) async -> Void
  @Environment(\.openURL) private var openURL
  @Environment(\.scenePhase) private var scenePhase
  @State private var code: CodexPlanSignIn?
  @State private var problem: String?
  @State private var attempt = 0
  @State private var sleepTask: Task<Void, Never>?
  @State private var copiedCode = false

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      if let problem {
        Text(problem).font(.footnote).foregroundStyle(ADEColor.danger)
        Button("Get a new code") { attempt += 1 }.buttonStyle(ADEKitButtonStyle())
      } else if let code {
        Text("1   Copy this code").font(.subheadline.weight(.semibold))
        HStack {
          Text(streamerMode ? StreamerMode.hidden : code.userCode)
            .font(.title3.weight(.semibold).monospaced())
            .streamerSelection(streamerMode, value: code.userCode, label: "Copy code")
            .accessibilityLabel(streamerMode ? "Code hidden" : "Sign-in code \(code.userCode)")
          Spacer()
          Button {
            UIPasteboard.general.string = code.userCode
            copiedCode = true
            Task {
              try? await Task.sleep(for: .seconds(1.5))
              copiedCode = false
            }
          } label: {
            Image(systemName: copiedCode ? "checkmark" : "doc.on.doc")
              .frame(minWidth: 44, minHeight: 44)
              .contentShape(Rectangle())
          }
          .accessibilityLabel(copiedCode ? "Copied" : "Copy the code")
        }
        Text("2   Enter it on ChatGPT’s page").font(.subheadline.weight(.semibold))
        if let url = URL(string: code.verificationUrl) {
          Button("Open ChatGPT", systemImage: "arrow.up.right.square") { openURL(url) }
            .buttonStyle(ADEKitButtonStyle(prominent: true))
        }
        HStack(spacing: 6) {
          ProgressView().controlSize(.mini)
          Text("This finishes by itself when you come back.").font(.caption).foregroundStyle(.secondary)
        }
        Text("ChatGPT refuses the code? Turn on device code sign-in for Codex in ChatGPT › Settings › Security. In a workspace, an admin may have to allow it.")
          .font(.caption).foregroundStyle(.secondary)
      } else {
        HStack(spacing: 6) {
          ProgressView().controlSize(.mini)
          Text("Getting a code from ChatGPT…").font(.caption).foregroundStyle(.secondary)
        }
      }
    }
    .task(id: "\(accountId)|\(attempt)") { await run() }
    .onChange(of: scenePhase) { _, phase in
      if phase == .active { sleepTask?.cancel() }
    }
    .onDisappear { sleepTask?.cancel() }
  }

  /// Only a refusal of this sign-in ends it, not a busy server or a dropped link.
  private static func canAskAgain(_ failure: CloudServerClient.Failure) -> Bool {
    switch failure {
    case .unauthorized: false
    case .unreadable, .transport: true
    case .refused(let code, _, _): code == "rate_limited" || code == "try_again"
    case .server(let status, _): ![400, 401, 403, 404, 409, 410].contains(status)
    default: false
    }
  }

  @MainActor private func run() async {
    code = nil
    problem = nil
    copiedCode = false
    let owner = AccountService.shared.currentPairingAuthorization
    let launches = AccountCloudLaunchStore.shared
    do {
      guard let client = await syncService.cloudServerClient() else {
        problem = "Sign in to \(Brand.name) again."
        return
      }
      let started = try await client.startCodexPlanSignIn(accountId)
      try Task.checkCancellation()
      guard owner == AccountService.shared.currentPairingAuthorization else { return }
      code = started
      var backoff = 0
      while true {
        let waitSeconds = min(30.0, max(2.0, started.intervalSec) * Double(1 << backoff))
        let wait = Task<Void, Never> { _ = try? await Task.sleep(for: .seconds(waitSeconds)) }
        sleepTask = wait
        await withTaskCancellationHandler {
          await wait.value
        } onCancel: {
          wait.cancel()
        }
        sleepTask = nil
        try Task.checkCancellation()
        guard owner == AccountService.shared.currentPairingAuthorization else { return }
        let status: CodexPlanSignInStatus
        do {
          status = try await client.readCodexPlanSignIn(accountId, signInId: started.signInId)
          backoff = 0
        } catch let failure as CloudServerClient.Failure where Self.canAskAgain(failure) {
          // No answer yet, as after the phone slept: back off and try again.
          backoff = min(backoff + 1, 4)
          continue
        }
        guard owner == AccountService.shared.currentPairingAuthorization else { return }
        switch status.state {
        case "waiting": continue
        case "done":
          let stamp = launches.signInsStamp()
          do {
            let rows = try await client.accountSignIns()
            guard owner == AccountService.shared.currentPairingAuthorization else { return }
            launches.noteAccountSignIns(rows, savedAt: stamp)
          } catch {
            CrashReporting.capture(error, context: ["operation": "codex_plan_refresh_after_sign_in"])
            guard owner == AccountService.shared.currentPairingAuthorization else { return }
            launches.signInsMayHaveChanged()
            await launches.loadCatalogIfNeeded(using: syncService)
          }
          guard owner == AccountService.shared.currentPairingAuthorization else { return }
          await onDone(status.accountId ?? accountId)
          return
        default:
          code = nil
          problem = status.message ?? "This code has expired."
          return
        }
      }
    } catch is CancellationError {
      return
    } catch {
      guard !Task.isCancelled else { return }
      let hadCode = code != nil
      code = nil
      if hadCode, let failure = error as? CloudServerClient.Failure, failure == .noAccess {
        problem = "This code has expired."
      } else {
        problem = cloudServerFailureMessage(error)
      }
    }
  }
}

// The provider sign-in step a DAEX Cloud launch or a woken chat waits on,
// and the words around it. Showing it never wakes a computer.

/// Shared by a pending launch, a sign-in hold and a child waiting on its Lead.
struct ClaudeSignInCard<Content: View>: View {
  var provider: String = "claude"
  var machineName: String = Brand.cloudName
  var showsDescription = true
  var onClose: (() -> Void)? = nil
  var heading: String? = nil
  @ViewBuilder let content: () -> Content

  private var label: String { provider == "codex" ? "Codex" : "Claude" }

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      HStack(spacing: 9) {
        WorkProviderLogo(provider: provider, tint: providerTint(provider), size: 22)
        Text(heading ?? "Sign in to \(label)").font(.subheadline.weight(.semibold))
        Spacer(minLength: 0)
        if let onClose {
          Button(action: onClose) {
            Image(systemName: "xmark").font(.caption.bold()).frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
          }
          .accessibilityLabel("Not now")
        }
      }
      .foregroundStyle(.white)
      .padding(.horizontal, 14).frame(minHeight: 46)
      .background(LinearGradient(colors: [Color(white: 0.15), Color(white: 0.09)], startPoint: .topLeading, endPoint: .bottomTrailing))
      VStack(alignment: .leading, spacing: 10) {
        if showsDescription {
          Text("Sign in on \(machineName) to continue.")
            .font(.footnote).foregroundStyle(ADEColor.textSecondary)
        }
        content()
      }
      .padding(14)
    }
    .adeKitCard(padding: nil)
  }
}

/// An expired sign-in has no reusable code. Only a person can wake the
/// original computer, sign in there and then choose to run the saved prompt.
struct CloudCliRecoveryCard: View {
  let recovery: CloudCliRecovery
  let sync: SyncService
  @ObservedObject private var launches = AccountCloudLaunchStore.shared
  @State private var target: CloudCliSignInTarget?
  @State private var confirmWake = false
  @State private var showLogin = false
  @State private var verified = false
  @State private var problem: String?
  @State private var task: Task<Void, Never>?

  private var submitted: Bool { launches.submittedCliRecoveries.contains(recovery.launchId) }
  private var provider: String { recovery.login.provider }
  private var heading: String? {
    if submitted { return "Check the CLI" }
    return verified ? "Signed in to \(provider == "codex" ? "Codex" : "Claude")" : nil
  }

  var body: some View {
    ClaudeSignInCard(provider: provider, showsDescription: false, heading: heading) {
      if submitted {
        Text(task == nil ? "Couldn’t confirm whether the CLI started. Check Work before starting another session." : "Checking the CLI…")
          .font(.footnote)
        Button("Check status") {
          task = Task {
            await launches.refresh(recovery.launchId, using: sync)
            task = nil
          }
        }
      } else {
        Text(verified ? "Continue your original request on this computer." : "Sign-in didn’t finish, so the CLI hasn’t started. Your request is saved.")
          .font(.footnote)
        if let problem { Text(problem).font(.footnote).foregroundStyle(ADEColor.warning) }
        Button(verified ? "Continue in CLI" : "Wake and sign in") {
          if verified, let target {
            task = Task {
              let usable = await launches.continueSignedInCli(target, using: sync)
              if !submitted {
                verified = usable
                problem = usable
                  ? "The CLI didn’t start. Continue again, or sign in again."
                  : "Couldn’t confirm the original launch. Check the lane before signing in again."
              }
              task = nil
            }
          } else {
            confirmWake = true
          }
        }
        .buttonStyle(ADEKitButtonStyle(prominent: true))
        if verified, problem != nil {
          Button("Sign in again") { confirmWake = true }
        }
        if task != nil { ProgressView().controlSize(.small) }
      }
    }
    .disabled(task != nil)
    .alert("Connect to the original computer?", isPresented: $confirmWake) {
      Button("Cancel", role: .cancel) {}
      Button("Connect and sign in") {
        problem = nil
        verified = false
        task = Task {
          defer { task = nil }
          guard let destination = await launches.connectForCliSignIn(recovery, using: sync) else {
            problem = "Couldn’t verify the original computer or its support for CLI recovery. Check the lane and its DAEX version."
            return
          }
          target = destination
          showLogin = true
        }
      }
    } message: {
      Text("If asleep, this computer will wake and may use credits. You can review your request after signing in.")
    }
    .sheet(isPresented: $showLogin) {
      if let target {
        ClaudeTerminalSignInSheet(provider: provider, host: target.host, machineName: Brand.cloudName,
          instanceId: recovery.login.providerInstanceId, allowApiKey: false, fallbackToDefaultAccount: false) { _ in
          verified = true
        }
      }
    }
    .onDisappear { task?.cancel() }
  }
}

/// A sign-in that the Cloud launch flow cannot complete remotely.
func cloudDesktopSignInSentence(label: String) -> String {
  "\(label) signs in on each computer. \(Brand.name) no longer copies its login."
}

/// The sentence under the sign-in step's title, by kind (the same on every
/// client): what to do with the link or the code. `api_key` and `desktop`
/// keep their own lines (the computer's `reason`, the desktop sentence).
func cloudSignInLead(_ signIn: CloudLaunchSignIn) -> String? {
  switch signIn.kind {
  case "url_paste":
    return signIn.needsPastedCode ? "Open sign-in, then paste the code it shows here." : nil
  case "device":
    return signIn.userCode == nil ? nil : "Open the page and type this code:"
  default:
    return nil
  }
}

/// What the person does for the provider sign-in a launch or a woken chat
/// waits on (`CloudLaunchSignIn`). The same step on every client. A code or
/// a link is never logged or kept: the field clears once the code is sent.
struct CloudSignInStepDetail: View {
  @SavedSetting(StreamerMode.key) private var streamerMode = false
  let signIn: CloudLaunchSignIn
  let instanceId: String?
  /// The launch this step belongs to: it enables "Start with a free model instead".
  /// Nil for a woken chat's step.
  var launchId: String? = nil
  let isCli: Bool
  /// The code or key went through: read the launch or the chat again.
  var onDone: @MainActor () async -> Void = {}

  /// What came of the last code sent.
  enum CodeState: Equatable {
    case idle
    case checking
    case refused(String)
    case unavailable(String)
    case accepted
    case sent
  }

  /// The note under "Start with a free model instead" (`cloudSignInStepWords` on desktop):
  /// a DAEX Free Model shows ads, OpenCode Zen's none.
  static let daexFreeModelNote = "Free · includes ads"
  static let zenFreeModelNote = "Free · no ads"

  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @ObservedObject private var launches = AccountCloudLaunchStore.shared
  private var syncService: SyncService { syncPublishes.service }
  @Environment(\.openURL) private var openURL
  @State private var value = ""
  @State private var error: String?
  @State private var codeState: CodeState
  @State private var freeModelBusy = false
  @State private var freeModelError: String?
  @State private var consentOpen = false
  @State private var attempt = UUID()
  private struct Choice {
    let provider: String
    let modelId: String
    let label: String
    let expectedCloudKeyVersion: CloudKeyVersion?
  }
  @State private var billingChoice: Choice?
  @State private var consentChoice: Choice?
  private var entry: AccountCloudLaunchStore.Entry? {
    launches.entries.first { $0.launchId == launchId }
  }
  @State private var terminalHost: ProviderAccountsHost?
  @State private var showTerminal = false
  @State private var connecting = false
  @State private var verified = false
  @State private var copiedDeviceCode = false
  private var isTerminal: Bool { signIn.kind == "terminal" || signIn.provider == "claude" || signIn.provider == "codex" }
  private var terminalProvider: String { signIn.provider == "codex" ? "codex" : "claude" }
  private var terminalLabel: String { terminalProvider == "codex" ? "Codex" : "Claude" }
  /// Dropped on send: the keyboard would hide the answer under the field.
  @FocusState private var fieldFocused: Bool

  init(signIn: CloudLaunchSignIn, instanceId: String?, launchId: String? = nil, isCli: Bool = false, codeState: CodeState = .idle, consentOpen: Bool = false, onDone: @escaping @MainActor () async -> Void = {}) {
    self.signIn = signIn
    self.instanceId = instanceId
    self.launchId = launchId
    self.isCli = isCli
    self.onDone = onDone
    _codeState = State(initialValue: codeState)
    _consentOpen = State(initialValue: consentOpen)
  }

  // Fixed instructions from the account service. Other reasons may include
  // a provider's raw output, including a previous or reformatted code.
  private static let restartMessages: Set<String> = [
    "The sign-in page changed. Open it again.",
    "The code expired. Open the page again and type the new code.",
    "That code didn't work. Open sign-in again and paste the new code.",
    CloudSignInCodeOutcome.refusalFallback
  ]

  private static let accessUnread = "Couldn't check Free Models access. Check your account and try again."

  // Gemini requires an explicit switch even after saving its key.
  private var isKey: Bool { signIn.kind == "api_key" && signIn.provider != "antigravity" }
  /// Only show a paid-wait charge sentence (free-wait copy reads like a bill).
  private var paidChargeSentence: String? {
    guard let charge = signIn.charge, !charge.free else { return nil }
    return charge.sentence
  }
  private var busy: Bool { codeState == .checking }
  /// The code field goes while a code is checked and once it is taken. A refused
  /// code, or a call that failed, brings it back with the text still in it.
  private var takesCode: Bool { signIn.needsPastedCode && !busy && codeState != .accepted }
  private var needsInput: Bool { isKey || takesCode }

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      if let pending = entry?.pendingSwitch {
        Label("Switched to \(pending.label)", systemImage: "checkmark.circle")
          .font(.caption).foregroundStyle(.green)
      } else if isTerminal {
        if verified {
          Label("Signed in to \(terminalLabel) · Waiting for setup…", systemImage: "checkmark.circle")
            .font(.caption).foregroundStyle(.green)
        } else {
          ClaudeSignInCard(provider: terminalProvider, showsDescription: false) { terminalStep }
        }
      } else if signIn.kind == "desktop" {
        line(cloudDesktopSignInSentence(label: signIn.label))
      } else {
        if let lead = cloudSignInLead(signIn), signIn.kind != "url_paste" || takesCode {
          line(lead)
          if signIn.kind == "device", let code = signIn.userCode {
            HStack(spacing: 8) {
              Text(streamerMode ? StreamerMode.hidden : code)
                .font(.headline.weight(.semibold).monospaced())
                .foregroundStyle(ADEColor.textPrimary)
                .streamerSelection(streamerMode, value: code, label: "Copy code")
                .accessibilityLabel(streamerMode ? "Code hidden" : "Sign-in code \(code)")
              Button {
                UIPasteboard.general.string = code
                copiedDeviceCode = true
                Task {
                  try? await Task.sleep(for: .seconds(1.5))
                  copiedDeviceCode = false
                }
              } label: {
                Image(systemName: copiedDeviceCode ? "checkmark" : "doc.on.doc")
                  .frame(minWidth: 44, minHeight: 44)
                  .contentShape(Rectangle())
              }
              .buttonStyle(ADEKitButtonStyle())
              .accessibilityLabel(copiedDeviceCode ? "Copied" : "Copy the code")
            }
          }
        }
        // url_paste and device: set only for a change of the link or the
        // code, or a start error. api_key: the instruction.
        if let reason = signIn.reason {
          if streamerMode && (!isKey || signIn.userCode != nil) && !Self.restartMessages.contains(reason) {
            line("Streamer mode hides the sign-in message.")
          } else {
            line(reason)
          }
        }
        if let link = signIn.url.flatMap(URL.init(string:)) {
          Button {
            openURL(link)
          } label: {
            Label("Open sign-in", systemImage: "arrow.up.right.square")
          }
          .buttonStyle(ADEKitButtonStyle())
        } else if (signIn.kind == "url_paste" || signIn.kind == "device"), signIn.userCode == nil, signIn.reason == nil {
          HStack(spacing: 6) {
            ProgressView().controlSize(.mini)
            line("Getting the sign-in link…")
          }
        }
        if needsInput {
          HStack(spacing: 8) {
            SecureField(isKey ? "API key" : "Code from the page", text: $value)
              .textInputAutocapitalization(.never)
              .autocorrectionDisabled()
              .font(.subheadline)
              .padding(.horizontal, 10)
              .frame(minHeight: 36)
              .background(ADEColor.recessedBackground, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
              .focused($fieldFocused)
              .onSubmit(submit)
            Button(isKey ? "Save" : "Send code", action: submit)
              .buttonStyle(ADEKitButtonStyle(prominent: true))
              .disabled(busy || value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
          }
          // A code or a key is short: the open pose keeps the field near it.
          .frame(maxWidth: 480, alignment: .leading)
        }
        codeLine
        // Opened again after a code went in: requires the link to have arrived (`isCloudSignInVerifying` on desktop).
        if signIn.kind == "url_paste", !signIn.needsPastedCode, signIn.jobId != nil, signIn.url != nil, signIn.reason == nil, codeState == .idle {
          HStack(spacing: 6) {
            ProgressView().controlSize(.mini)
            line("Waiting for \(signIn.label) to confirm it")
          }
        }
        if let error {
          line(streamerMode ? "Sign-in failed. Check your details and try again." : error, tone: ADEColor.danger)
        }
        waysOut
      }
      if entry?.pendingSwitch == nil {
        if !isTerminal { switchMenu }
        if let freeModelError { line(freeModelError, tone: ADEColor.danger) }
      }
    }
    .alert("Switch and send with an API key?", isPresented: Binding(
      get: { billingChoice != nil }, set: { if !$0 { billingChoice = nil } }
    ), presenting: billingChoice) { choice in
      Button("Cancel", role: .cancel) {}
      Button("Switch and send") { switchModel(choice) }
    } message: { choice in
      Text("This sends your waiting message to \(choice.label) using your saved \(choice.provider == "codex" ? "OpenAI" : choice.provider == "antigravity" ? "Gemini" : choice.provider == "grok" ? "xAI" : "Anthropic") API key. API usage is billed separately.")
    }
    .task(id: [launchId, signIn.provider]) {
      guard launchId != nil else { return }
      await launches.loadCatalogIfNeeded(using: syncService)
    }
    .onChange(of: entry?.shownModelId) { _, _ in billingChoice = nil }
    // A new link, job or code from the computer: the last code's result is over.
    .onChange(of: [launchId, instanceId] + signIn.attemptIdentity) { _, _ in
      attempt = UUID()
      billingChoice = nil
      codeState = .idle
      error = nil
      value = ""
      freeModelBusy = false
      freeModelError = nil
      consentOpen = false
      consentChoice = nil
      verified = false
      showTerminal = false
      terminalHost = nil
      connecting = false
    }
    // The same sign-in asks for a code again: the last one's answer is over.
    .onChange(of: signIn.needsPastedCode) { _, needsCode in
      if needsCode, codeState == .accepted || codeState == .sent { codeState = .idle }
    }
    .sheet(isPresented: $consentOpen) {
      let token = attempt
      if let modelId = consentChoice?.modelId ?? signIn.freeModel?.modelId,
         let label = consentChoice?.label ?? signIn.freeModel?.label {
        WorkFreeModelsGateSheet(modelId: modelId, modelName: label) {
          if let failure = await cloudSaveFreeModelsAnswer(CloudSponsoredState.granted) { return failure }
          resumeAfterConsent(token)
          return nil
        } onReady: {
          resumeAfterConsent(token)
        } onClose: {
          if token == attempt { consentOpen = false }
        } onDeclined: {
          guard token == attempt else { return }
          consentOpen = false
          // A no moves nothing by itself: the server then offers a free model without ads.
          freeModelError = "Ads are off, so \(label) can't start. Pick another model, or turn ads on in Settings › \(Brand.cloudName)."
          Task { await onDone() }
        }
      }
    }
  }

  private func resumeAfterConsent(_ token: UUID) {
    guard token == attempt, consentOpen else { return }
    consentOpen = false
    if let consentChoice { switchModel(consentChoice, afterConsent: true) }
    else { startOnFreeModel(afterConsent: true) }
  }

  @ViewBuilder private var switchMenu: some View {
    if launchId != nil, let providers = launches.catalog?.providers {
      Menu("Switch model") {
        ForEach(providers, id: \.provider) { provider in
          let needsKey = !isCli && CloudPlanProvider(rawValue: provider.provider) != nil && !CloudPlan.isOn(provider.provider)
          let version = launches.launchKeyVersion(provider.provider)
          let eligible = !isCli && version != nil
          let models = provider.models.filter {
            ($0.id != entry?.shownModelId || needsKey || (provider.provider == "antigravity" && $0.credentialId == "default"))
              && (!isCli || !workIsAdeFreeModel($0.id))
              && (!needsKey || (eligible && ($0.credentialId == nil || $0.credentialId == "default")))
              // A Gemini model on its API key is offered only while that key is saved and usable.
              && ($0.credentialId != "default" || eligible)
          }
          if !models.isEmpty {
            Menu(provider.label) {
              ForEach(models, id: \.id) { model in
                Button(model.displayName) {
                  // With their plan off, Claude and Codex run on the key here; a Gemini model runs on it only when it is the keyed one. Either way it asks first.
                  let useKey = needsKey || model.credentialId == "default"
                  guard !useKey || version != nil else { return }
                  let next = Choice(provider: provider.provider, modelId: model.id, label: model.displayName,
                                    expectedCloudKeyVersion: useKey ? version : nil)
                  if useKey { billingChoice = next } else { switchModel(next) }
                }
              }
            }
          }
        }
        // With a plan on, its models above run on it. The saved key stays a separate, confirmed choice.
        ForEach(CloudPlanProvider.allCases) { plan in
          if !isCli, CloudPlan.isOn(plan.rawValue), let version = launches.launchKeyVersion(plan.rawValue),
             let keyed = providers.first(where: { $0.provider == plan.rawValue }), !keyed.models.isEmpty {
            Menu("\(keyed.label) on my API key") {
              ForEach(keyed.models, id: \.id) { model in
                Button(model.displayName) {
                  billingChoice = Choice(provider: plan.rawValue, modelId: model.id, label: model.displayName, expectedCloudKeyVersion: version)
                }
              }
            }
          }
        }
      }.font(.footnote).disabled(busy || freeModelBusy || connecting)
    }
  }

  private func switchModel(_ choice: Choice, afterConsent: Bool = false) {
    guard let launchId, !freeModelBusy else { return }
    let token = attempt
    freeModelBusy = true
    freeModelError = nil
    Task {
      defer { if token == attempt { freeModelBusy = false } }
      guard let allowed = await trackingAllows(choice.modelId) else {
        if token == attempt { freeModelError = Self.accessUnread }
        return
      }
      guard allowed else {
        guard token == attempt else { return }
        consentChoice = choice
        consentOpen = true
        return
      }
      guard token == attempt else { return }
      do {
        try await launches.switchModel(launchId, provider: choice.provider, modelId: choice.modelId, label: choice.label,
          expectedCloudKeyVersion: choice.expectedCloudKeyVersion, using: syncService)
      } catch CloudServerClient.Failure.refused(let code, _, _) where code == "free_models_consent" && !afterConsent {
        guard token == attempt else { return }
        consentChoice = choice
        consentOpen = true
      } catch {
        guard token == attempt else { return }
        freeModelError = cloudServerFailureMessage(error)
        if choice.expectedCloudKeyVersion != nil {
          launches.signInsMayHaveChanged()
          await launches.loadCatalogIfNeeded(using: syncService)
        }
      }
    }
  }

  /// With ads already on, Apple's question is all a DAEX Free Model still needs, and no sheet of ours
  /// asks it. False: tracking stays off, which the gate sheet explains. Nil: the account can't be
  /// read, so nothing starts.
  private func trackingAllows(_ modelId: String) async -> Bool? {
    guard workIsAdeFreeModel(modelId) else { return true }
    let sponsored = CloudSponsoredStore.shared
    sponsored.refreshTracking()
    if sponsored.tracking == CloudSponsoredTracking.authorized { return true }
    // Not read yet: whether ads are on decides who asks first, Apple or the sheet.
    if AccountCloudStore.shared.account == nil { await AccountCloudStore.shared.refreshFreeModelsUsage(using: syncService) }
    guard let account = AccountCloudStore.shared.account else { return nil }
    guard account.freeModels?.granted == true else { return true }
    await sponsored.askTrackingOnce()
    return sponsored.tracking == CloudSponsoredTracking.authorized
  }

  /// The subscription one sign-in can connect for every Cloud computer, this one included.
  private var cloudPlan: CloudPlanProvider? { CloudPlan.offered(terminalProvider, instanceId: signIn.providerInstanceId) }

  private var terminalStep: some View {
    VStack(alignment: .leading, spacing: 8) {
      if let sentence = paidChargeSentence {
        Text(sentence)
          .font(.caption)
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
      }
      if cloudPlan != nil { Text("Where should \(terminalLabel) stay signed in?").font(.subheadline.weight(.semibold)) }
      HStack {
        Button(connecting ? "Connecting…" : cloudPlan != nil ? "Only this computer" : "Sign in to \(terminalLabel)") {
          guard let instanceId else { return }
          connecting = true
          error = nil
          let token = attempt
          Task {
            let host = await syncService.claudeAuthHost(instanceId: instanceId)
            guard token == attempt else { return }
            connecting = false
            terminalHost = host
            if terminalHost == nil { error = "Waiting for the cloud computer to connect. Try again shortly." }
            else { showTerminal = true }
          }
        }
        .buttonStyle(ADEKitButtonStyle(prominent: true))
        .disabled(connecting || freeModelBusy || instanceId == nil)
        Spacer(minLength: 4)
        switchMenu
      }
      if let cloudPlan {
        CloudPlanConnection(plan: cloudPlan, syncService: syncService, inChat: true, instanceId: signIn.providerInstanceId, onSaved: onDone)
          .id([instanceId, launchId, signIn.providerInstanceId, String(launches.accountGeneration)])
      }
      if let error { line(error, tone: ADEColor.danger) }
    }
    .sheet(isPresented: $showTerminal) {
      let token = attempt
      if let terminalHost {
        let canUseApiKey = launchId != nil && (signIn.providerInstanceId == nil || signIn.providerInstanceId == terminalProvider)
        ClaudeTerminalSignInSheet(provider: terminalProvider, host: terminalHost, machineName: Brand.cloudName,
                                  instanceId: signIn.providerInstanceId, allowApiKey: canUseApiKey, onKeySaved: {
          guard token == attempt else { return }
          Task { await onDone() }
        }) { _ in
          guard token == attempt else { return }
          verified = true
          Task { await onDone() }
        }
      }
    }
  }

  /// What came of the code (or key) sent. It stays when the code field goes.
  @ViewBuilder private var codeLine: some View {
    switch codeState {
    case .idle:
      EmptyView()
    case .checking:
      HStack(spacing: 6) {
        ProgressView().controlSize(.mini)
        line(isKey ? "Saving the key…" : "Checking the code…")
      }
    case .unavailable(let instruction):
      line(instruction, tone: ADEColor.danger)
    case .refused(let reason):
      let hide = streamerMode && !Self.restartMessages.contains(reason)
      line(hide ? "Check the code and try again." : reason, tone: ADEColor.danger)
    case .accepted:
      line("Code accepted. Starting the chat…")
    case .sent:
      line(isKey ? "Key saved. The chat starts when the computer reads it." : "Code sent. The chat starts when the sign-in is done.")
    }
  }

  /// The ways past the step, each only when the server says so, and what the wait costs.
  @ViewBuilder private var waysOut: some View {
    if let freeModel = signIn.freeModel, launchId != nil {
      VStack(alignment: .leading, spacing: 3) {
        Button { startOnFreeModel() } label: {
          HStack(spacing: 6) {
            if freeModelBusy {
              ProgressView().controlSize(.mini)
            } else {
              Image(systemName: "sparkles")
                .font(.caption.weight(.semibold))
            }
            Text("Start with a free model instead")
          }
        }
        .buttonStyle(ADEKitButtonStyle())
        .disabled(freeModelBusy)
        // The server names a DAEX Free Model (ads) or OpenCode Zen's (none): `cloudSignInStepWords`.
        line(workIsAdeFreeModel(freeModel.modelId) ? Self.daexFreeModelNote : Self.zenFreeModelNote, muted: true)
      }
      .padding(.top, 2)
    }
    // Antigravity's Google sign-in stays on each computer: sharing can't pass this step.
    if !isTerminal && signIn.ownComputer && signIn.provider != "antigravity" {
      line("Signed in on your own computer? Turn on Share my sign-ins in Settings › \(Brand.cloudName), and this step goes away.", muted: true)
    }
    if let sentence = paidChargeSentence {
      line(sentence, muted: true)
    }
  }

  private func line(_ text: String, muted: Bool = false, tone: Color? = nil) -> some View {
    Text(text)
      .font(muted ? .caption : .footnote)
      .foregroundStyle(tone ?? (muted ? ADEColor.textMuted : ADEColor.textSecondary))
      .fixedSize(horizontal: false, vertical: true)
  }

  /// One request per tap. A consent refusal opens the sheet only when a fresh
  /// read of the account says there is no yes yet; a refusal right after a
  /// yes, or with the account still agreeing, shows a sentence and stops.
  private func startOnFreeModel(afterConsent: Bool = false) {
    guard let launchId, let freeModel = signIn.freeModel, !freeModelBusy else { return }
    freeModelBusy = true
    freeModelError = nil
    consentChoice = nil
    let token = attempt
    Task {
      defer { if token == attempt { freeModelBusy = false } }
      guard let allowed = await trackingAllows(freeModel.modelId) else {
        if token == attempt { freeModelError = Self.accessUnread }
        return
      }
      guard allowed else {
        if token == attempt { consentOpen = true }
        return
      }
      guard token == attempt else { return }
      let answer = await launches.startOnFreeModel(launchId, freeModel: freeModel, using: syncService)
      guard token == attempt else { return }
      switch answer {
      case .started: break
      case .failed(let message): freeModelError = message
      case .needsConsent(let message):
        // Refused again right after a yes: the server's sentence, and stop.
        guard !afterConsent else { freeModelError = message; return }
        let stuck = "\(Brand.name) couldn't start \(freeModel.label). Try again in a moment."
        if let client = await syncService.cloudServerClient(), let owner = AccountService.shared.currentPairingAuthorization {
          await AccountCloudStore.shared.refresh(client: client, owner: owner)
        }
        guard token == attempt else { return }
        guard let state = AccountCloudStore.shared.account?.freeModels, state.lists(freeModel.modelId) else {
          freeModelError = "\(Brand.name) Free Models aren't open for this account right now."
          return
        }
        guard !state.granted else { freeModelError = stuck; return }
        consentOpen = true
      }
    }
  }

  private func submit() {
    let text = value.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !text.isEmpty, !busy else { return }
    codeState = .checking
    error = nil
    fieldFocused = false
    let token = attempt
    Task {
      let client = await syncService.cloudServerClient()
      guard token == attempt else { return }
      guard let client else {
        codeState = .unavailable("Sign in to \(Brand.name) again, then try again.")
        return
      }
      do {
        if isKey {
          guard let signInId = signIn.signInId else {
            codeState = .unavailable("\(Brand.cloudName) didn't say which key to save.")
            return
          }
          _ = try await client.saveAccountSignIn(signInId, key: text)
          guard token == attempt else { return }
          codeState = .sent
        } else {
          guard let instanceId, let jobId = signIn.jobId else {
            codeState = .unavailable("The computer isn't ready for the code yet. Try again in a moment.")
            return
          }
          let answer = try await client.sendSignInCode(instanceId: instanceId, jobId: jobId, code: text)
          guard token == attempt else { return }
          switch answer {
          case .refused(let reason):
            codeState = .refused(reason)
            return
          case .accepted: codeState = .accepted
          case .sent: codeState = .sent
          }
        }
        value = ""
        await onDone()
      } catch {
        guard token == attempt else { return }
        codeState = .idle
        self.error = cloudServerFailureMessage(error)
      }
    }
  }
}

/// Where a person gets a Gemini API key.
let geminiApiKeyPage = URL(string: "https://aistudio.google.com/apikey")!
