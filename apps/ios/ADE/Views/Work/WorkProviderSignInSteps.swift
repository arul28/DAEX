import CoreImage.CIFilterBuiltins
import SwiftUI
import UIKit

/// The parts every phone sign-in shows (Cloud 4, the desktop's
/// `signInSheetParts.tsx`): the account note, then three steps (ADE started
/// the sign-in; approve in your browser, with the code, its QR and Open
/// sign-in page; ADE checks the sign-in). The Settings sheet
/// (`ProviderSignInSheet`) and the chat's card in the composer's place
/// (`WorkProviderSignInCard`) draw the same parts over the same controller,
/// which runs the provider's own sign-in on the machine it was given.

func providerSignInAccountNote(provider: String, expected: String?) -> String {
  let label = workProviderSignInLabel(provider)
  if let expected, !expected.isEmpty {
    return "Pick \(expected) when \(label) opens."
  }
  return "\(label) opens in your browser so you can pick an account."
}

/// A sign-in link as a QR code, so another device can open it.
func providerSignInQRImage(_ text: String) -> UIImage? {
  let filter = CIFilter.qrCodeGenerator()
  filter.message = Data(text.utf8)
  filter.correctionLevel = "M"
  guard let output = filter.outputImage?.transformed(by: CGAffineTransform(scaleX: 8, y: 8)),
        let image = CIContext().createCGImage(output, from: output.extent) else { return nil }
  return UIImage(cgImage: image)
}

/// The three steps, each with its state, and the approve step's controls.
struct ProviderSignInStepList: View {
  @SavedSetting(StreamerMode.key) private var streamerMode = false
  @ObservedObject var controller: WorkProviderSignInController
  @Binding var code: String
  /// The chat card is narrower and quieter than the sheet.
  var compact = false
  @State private var copied = false
  @FocusState private var codeFocused: Bool

  private enum StepState { case done, active, upcoming, failed }

  private var label: String { workProviderSignInLabel(controller.provider) }
  private var linkHost: String? {
    controller.url.flatMap { URL(string: $0)?.host }.map { $0.replacingOccurrences(of: "www.", with: "") }
  }

  private var states: [StepState] {
    switch controller.phase {
    case .idle: return [.upcoming, .upcoming, .upcoming]
    case .starting: return [.active, .upcoming, .upcoming]
    case .waiting: return [.done, .active, .upcoming]
    case .verifying: return [.done, .done, .active]
    case .done: return [.done, .done, .done]
    case .failed:
      // The step it stopped on: the start, or the approve once a link was shown.
      return controller.url == nil ? [.failed, .upcoming, .upcoming] : [.done, .failed, .upcoming]
    }
  }

  var body: some View {
    VStack(alignment: .leading, spacing: compact ? 8 : 12) {
      step(0, "\(Brand.name) started the sign-in", detail: nil)
      step(1, "Approve in your browser", detail: linkHost.map { "on \($0)" })
      if states[1] == .active {
        approveControls
          .padding(.leading, 30)
      }
      step(2, "\(Brand.name) checks the sign-in", detail: nil)
    }
    .onChange(of: controller.awaitingCode) { _, awaiting in
      if awaiting { codeFocused = true }
    }
    // A code works once: none stays in the field after its sign-in moved on.
    .onChange(of: controller.phase) { _, phase in
      if phase != .waiting { code = "" }
    }
  }

  private func step(_ index: Int, _ title: String, detail: String?) -> some View {
    let state = states[index]
    return HStack(alignment: .center, spacing: 10) {
      ZStack {
        Circle()
          .fill(state == .done ? ADEColor.success : state == .active ? ADEColor.accent.opacity(0.16) : state == .failed ? ADEColor.danger.opacity(0.16) : ADEKit.track)
          .frame(width: 20, height: 20)
        switch state {
        case .done:
          Image(systemName: "checkmark").font(.system(size: 9, weight: .bold)).foregroundStyle(.white)
        case .active where index == 2 || (index == 0 && controller.phase == .starting):
          ProgressView().controlSize(.mini)
        case .failed:
          Image(systemName: "xmark").font(.system(size: 9, weight: .bold)).foregroundStyle(ADEColor.danger)
        default:
          Text("\(index + 1)")
            .font(.system(size: 10.5, weight: .semibold, design: .rounded))
            .foregroundStyle(state == .active ? ADEColor.accent : ADEColor.textMuted)
        }
      }
      HStack(spacing: 4) {
        Text(title)
          .font(.system(size: compact ? 13 : 14, weight: state == .active ? .semibold : .regular))
          .foregroundStyle(state == .upcoming ? ADEColor.textMuted : ADEColor.textPrimary)
        if let detail, state != .upcoming {
          Text(detail)
            .font(.system(size: compact ? 12 : 13))
            .foregroundStyle(ADEColor.textMuted)
            .lineLimit(1)
        }
      }
      Spacer(minLength: 0)
    }
    .accessibilityElement(children: .combine)
    .accessibilityLabel("Step \(index + 1), \(title), \(stateWord(state))")
  }

  private func stateWord(_ state: StepState) -> String {
    switch state {
    case .done: return "done"
    case .active: return "now"
    case .upcoming: return "next"
    case .failed: return "stopped"
    }
  }

  @ViewBuilder
  private var approveControls: some View {
    let link = workSignInPageURL(controller.url)
    VStack(alignment: .leading, spacing: 10) {
      if let deviceCode = controller.deviceCode {
        HStack(alignment: .center, spacing: 12) {
          Button {
            UIPasteboard.general.string = deviceCode
            ADEHaptics.light()
            copied = true
          } label: {
            VStack(alignment: .leading, spacing: 3) {
              Text(streamerMode ? StreamerMode.hidden : deviceCode)
                .font(.system(size: compact ? 20 : 26, weight: .semibold, design: .monospaced))
                .tracking(2)
                .foregroundStyle(ADEColor.textPrimary)
                .lineLimit(1)
                .minimumScaleFactor(0.6)
              Label(copied ? "Copied" : "Copy code", systemImage: copied ? "checkmark" : "doc.on.doc")
                .font(.system(size: 11.5, weight: .medium))
                .foregroundStyle(ADEColor.textSecondary)
            }
          }
          .buttonStyle(.plain)
          .accessibilityLabel(streamerMode ? "Copy the code" : "Copy the code \(deviceCode)")
          Spacer(minLength: 0)
          if !streamerMode, let url = controller.url, let qr = providerSignInQRImage(url) {
            Image(uiImage: qr)
              .interpolation(.none)
              .resizable()
              .frame(width: compact ? 64 : 88, height: compact ? 64 : 88)
              .padding(5)
              .background(Color.white, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
              .accessibilityLabel("QR code of the sign-in page")
          }
        }
      } else if !streamerMode, let url = controller.url, let qr = providerSignInQRImage(url), !compact {
        Image(uiImage: qr)
          .interpolation(.none)
          .resizable()
          .frame(width: 88, height: 88)
          .padding(5)
          .background(Color.white, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
          .accessibilityLabel("QR code of the sign-in page")
      }
      if let link {
        Button {
          // Opening the page copies the code too, so it pastes there.
          if let deviceCode = controller.deviceCode {
            UIPasteboard.general.string = deviceCode
            copied = true
          }
          UIApplication.shared.open(link)
        } label: {
          Label("Open sign-in page", systemImage: "arrow.up.right.square")
        }
        .buttonStyle(ADEKitButtonStyle(prominent: true, brand: providerTint(controller.provider)))
      }
      if controller.awaitingCode {
        HStack(spacing: 8) {
          TextField(controller.kind == .antigravity ? "Paste the code or address" : "Paste the code it shows", text: $code)
            .streamerFieldMask(streamerMode && !code.isEmpty)
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            .font(.adeMono(13))
            .focused($codeFocused)
            .submitLabel(.go)
            .onSubmit { Task { await controller.submit(code: code) } }
            .adeKitField(padding: 10)
          Button {
            if let pasted = UIPasteboard.general.string {
              code = pasted.trimmingCharacters(in: .whitespacesAndNewlines)
            }
            ADEHaptics.light()
          } label: {
            Image(systemName: "doc.on.clipboard")
              .font(.system(size: 13, weight: .semibold))
          }
          .buttonStyle(ADEKitButtonStyle())
          .accessibilityLabel("Paste from clipboard")
          Button {
            Task { await controller.submit(code: code) }
          } label: {
            if controller.submitting {
              ProgressView().controlSize(.small).tint(.white)
            } else {
              Text("Finish")
            }
          }
          .buttonStyle(ADEKitButtonStyle(prominent: true))
          .disabled(code.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || controller.submitting)
        }
      } else if controller.kind == .antigravity {
        Text("Getting Google's sign-in page…")
          .font(.system(size: 12))
          .foregroundStyle(ADEColor.textMuted)
      } else {
        Text(controller.deviceCode == nil
          ? "Approve on \(linkHost ?? "\(label)'s page"). This finishes by itself."
          : "Enter the code on \(linkHost ?? "\(label)'s page") and approve. This finishes by itself.")
          .font(.system(size: 12))
          .foregroundStyle(ADEColor.textMuted)
          .fixedSize(horizontal: false, vertical: true)
      }
      if controller.reconnecting {
        HStack(spacing: 6) {
          ProgressView().controlSize(.mini)
          Text("Reconnecting to your computer…")
            .font(.system(size: 12))
            .foregroundStyle(ADEColor.textMuted)
        }
      }
    }
  }
}

// MARK: - The Settings sheet

/// Settings › Providers › a provider › Sign in: a banner sheet with the steps,
/// for the machine the phone drives. The end states are "Signed in as …", or
/// in red "This is B, not A" with Keep B and Try again.
struct ProviderSignInSheet: View {
  @SavedSetting(StreamerMode.key) private var streamerMode = false
  let provider: String
  let machineName: String
  /// The account the person means to sign in as (a sign-in again), or nil.
  let expected: String?
  let readAccount: () async -> String?
  let onDone: () -> Void
  @StateObject private var controller: WorkProviderSignInController
  @Environment(\.dismiss) private var dismiss
  @Environment(\.scenePhase) private var scenePhase
  @State private var code = ""
  @State private var signedInAs: String?
  @State private var readDone = false
  @State private var kimiRegion = "global"
  @State private var spin = false
  @State private var addingKey = false
  @StateObject private var accountKeys = AccountProviderKeysStore()
  private let apiKeyHost: ProviderAccountsHost?
  private let keyPlace: AccountProviderApiKeySheet.Place

  init(
    provider: String,
    machineName: String,
    host: ProviderAccountsHost?,
    instanceId: String? = nil,
    keyPlace: AccountProviderApiKeySheet.Place? = nil,
    expected: String?,
    readAccount: @escaping () async -> String?,
    onDone: @escaping () -> Void
  ) {
    self.provider = provider
    self.machineName = machineName
    self.expected = expected
    self.readAccount = readAccount
    self.onDone = onDone
    self.apiKeyHost = host
    self.keyPlace = keyPlace ?? settingsProviderKeyPlace(for: host, machineName: machineName)
    _controller = StateObject(wrappedValue: WorkProviderSignInController(provider: provider, host: host, instanceId: instanceId))
  }

  #if DEBUG
  init(
    fixture controller: WorkProviderSignInController,
    machineName: String,
    expected: String?,
    signedInAs: String? = nil,
    apiKeyHost: ProviderAccountsHost? = nil,
    keyPlace: AccountProviderApiKeySheet.Place? = nil
  ) {
    self.provider = controller.provider
    self.machineName = machineName
    self.expected = expected
    self.readAccount = { signedInAs }
    self.onDone = {}
    self.apiKeyHost = apiKeyHost
    self.keyPlace = keyPlace ?? settingsProviderKeyPlace(for: apiKeyHost, machineName: machineName)
    _controller = StateObject(wrappedValue: controller)
    _signedInAs = State(initialValue: signedInAs)
    _readDone = State(initialValue: signedInAs != nil)
  }
  #endif

  private var label: String { workProviderSignInLabel(provider) }
  private var supportsGrokKeySheet: Bool {
    provider.lowercased() == "grok" && apiKeyHost != nil && controller.phase != .done
  }
  private var wrongAccount: Bool {
    guard let expected, let signedInAs else { return false }
    return expected.caseInsensitiveCompare(signedInAs) != .orderedSame
  }

  var body: some View {
    VStack(spacing: 0) {
      banner
      ScrollView {
        VStack(alignment: .leading, spacing: 18) {
          if controller.phase != .done {
            Text(providerSignInAccountNote(provider: provider, expected: streamerMode ? nil : expected))
              .font(.caption)
              .foregroundStyle(ADEColor.textSecondary)
              .fixedSize(horizontal: false, vertical: true)
          }
          ProviderSignInStepList(controller: controller, code: $code)
          if controller.phase == .done {
            endState
          } else if controller.phase == .failed {
            ADESettingsNotice(message: controller.message ?? "The sign-in did not finish. Try again.", tone: .crit, actionTitle: "Try again") {
              Task { await controller.start(kimiRegion: kimiRegion) }
            }
          } else if controller.phase == .idle {
            if provider == "kimi" {
              ADEKitSegmented(selection: $kimiRegion, options: [("global", "kimi.ai"), ("mainland-cn", "kimi.com (China)")])
            }
            Button("Start") { Task { await controller.start(kimiRegion: kimiRegion) } }
              .buttonStyle(ADEKitButtonStyle(prominent: true, wide: true, brand: providerTint(provider)))
          }
          if let message = controller.message, controller.phase != .failed, !message.isEmpty {
            Text(message).font(.system(size: 12.5)).foregroundStyle(ADEColor.danger)
          }
          if supportsGrokKeySheet {
            Divider().overlay(ADEKit.rule)
            Button {
              addingKey = true
            } label: {
              HStack(spacing: 8) {
                Image(systemName: "key.fill")
                  .font(.system(size: 13, weight: .semibold))
                Text(accountKeys.summary(for: .xai) == nil ? "Add xAI API key instead" : "Manage xAI API key")
                  .font(.system(size: 14, weight: .medium))
                Spacer(minLength: 0)
                ADESettingsChevron()
              }
              .foregroundStyle(ADEColor.textSecondary)
              .padding(.vertical, 6)
              .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
          }
        }
        .padding(20)
      }
    }
    .background(ADEColor.pageBackground.ignoresSafeArea())
    .task {
      if supportsGrokKeySheet, let apiKeyHost {
        await accountKeys.load(using: apiKeyHost)
      }
      // Kimi asks for its region first; every other provider starts at once.
      if controller.phase == .idle && provider != "kimi" { await controller.start() }
    }
    .sheet(isPresented: $addingKey) {
      if let apiKeyHost {
        if !accountKeys.loaded && !accountKeys.unsupported && accountKeys.errorMessage == nil {
          NavigationStack {
            ADELoadingStateView(title: "Checking saved xAI API key…")
              .navigationTitle("xAI API key")
              .navigationBarTitleDisplayMode(.inline)
              .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                  Button("Cancel") { addingKey = false }
                }
              }
          }
          .task { await accountKeys.load(using: apiKeyHost) }
        } else {
          AccountProviderApiKeySheet(
            provider: .xai,
            host: apiKeyHost,
            place: keyPlace,
            machineOptions: integrationMachineOptions(account: AccountService.shared, syncService: SyncMenuSafePublisher.shared.service),
            store: accountKeys,
            existing: accountKeys.summary(for: .xai),
            onSaved: { _ in
              controller.close()
              onDone()
              dismiss()
            }
          )
        }
      }
    }
    .onChange(of: controller.phase) { _, phase in
      guard phase == .done else { return }
      ADEHaptics.success()
      if !UIAccessibility.isReduceMotionEnabled {
        withAnimation(.easeInOut(duration: 0.6)) { spin = true }
      }
      Task {
        signedInAs = await readAccount()
        readDone = true
      }
    }
    .onAppear { controller.setSceneActive(scenePhase == .active) }
    .onChange(of: scenePhase) { _, next in
      controller.setSceneActive(next == .active)
    }
    .onDisappear {
      let succeeded = controller.phase == .done
      controller.close()
      if succeeded { onDone() }
    }
  }

  private var banner: some View {
    let providerBrand = SettingsProviderBrand.of(provider)
    let tileBrand = ADEBrand.provider(provider)
    return VStack(alignment: .leading, spacing: 0) {
      HStack(alignment: .top, spacing: 14) {
        ADEBrandTile(brand: tileBrand, size: 46)
          .rotationEffect(.degrees(spin ? 360 : 0))
        VStack(alignment: .leading, spacing: 3) {
          Text("Sign in to \(label)")
            .font(.system(size: 19, weight: .semibold))
            .foregroundStyle(providerBrand.ink)
            .fixedSize(horizontal: false, vertical: true)
          Text("on \(machineName)")
            .font(.system(size: 13, weight: .medium))
            .foregroundStyle(providerBrand.ink.opacity(0.82))
            .lineLimit(1)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        Button { dismiss() } label: {
          Image(systemName: "xmark")
            .font(.system(size: 12, weight: .bold))
            .foregroundStyle(providerBrand.ink)
            .frame(width: 30, height: 30)
            .background(
              providerBrand.lightBanner ? Color.black.opacity(0.10) : Color.white.opacity(0.18),
              in: Circle()
            )
        }
        .accessibilityLabel(controller.phase == .done ? "Close" : "Cancel the sign-in")
      }
      .padding(.horizontal, 20)
      .padding(.top, 18)
      .padding(.bottom, 18)
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .background { SettingsProviderBannerBackground(brand: providerBrand) }
  }

  @ViewBuilder
  private var endState: some View {
    if wrongAccount, let expected, let signedInAs {
      VStack(alignment: .leading, spacing: 10) {
        Text(streamerMode ? "You signed in to a different account." : "This is \(signedInAs), not \(expected).")
          .font(.system(size: 15, weight: .semibold))
          .foregroundStyle(ADEColor.danger)
        Text("\(label) on \(machineName) now uses \(streamerMode ? "that account" : signedInAs).")
          .font(.system(size: 13))
          .foregroundStyle(ADEColor.textSecondary)
        HStack(spacing: 10) {
          Button(streamerMode ? "Keep this account" : "Keep \(signedInAs)") { dismiss() }
            .buttonStyle(ADEKitButtonStyle())
          Button("Try again") {
            self.signedInAs = nil
            readDone = false
            Task { await controller.start(kimiRegion: kimiRegion) }
          }
          .buttonStyle(ADEKitButtonStyle(prominent: true))
        }
      }
      .adeKitCard()
    } else {
      HStack(spacing: 10) {
        Image(systemName: "checkmark.circle.fill")
          .font(.system(size: 22))
          .foregroundStyle(ADEColor.success)
        VStack(alignment: .leading, spacing: 2) {
          let visibleAccount = streamerMode ? nil : signedInAs
          Text(visibleAccount.map { "Signed in as \($0)" } ?? (readDone ? "Signed in" : "Signed in. Reading the account…"))
            .font(.system(size: 15, weight: .semibold))
            .foregroundStyle(ADEColor.textPrimary)
          Text("on \(machineName)")
            .font(.system(size: 12.5))
            .foregroundStyle(ADEColor.textSecondary)
        }
        Spacer(minLength: 0)
        Button("Done") { dismiss() }
          .buttonStyle(ADEKitButtonStyle(prominent: true))
      }
      .adeKitCard()
    }
  }
}
