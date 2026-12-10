import SwiftUI

// MARK: - Tester provider pick

/// "Cloud iPhone provider (testers)": a tester's pick of who runs their ADE
/// Cloud iPhones, Auto (the server's order), NoMac or Revyl. Shown only in
/// ADE's Beta and Debug builds, and only to an account the server sends
/// `phone.providerChoice` to (the iPhone's beta list). The pick is the
/// account's, so it goes to the account server with the account's own
/// sign-in and no machine; the next phone starts there, a running one keeps
/// its own. A refusal shows the server's sentence.
struct CloudPhoneProviderPicker: View {
  let account: CloudPhoneAccount
  let syncService: SyncService
  /// After a save: a page whose account came through a computer reads it again.
  var onSaved: () async -> Void = {}
  /// The pick while it saves, and until the account read shows it.
  @State private var pending: String?
  @State private var saving = false
  @State private var error: String?

  static let choices: [(value: String, title: String)] = [("auto", "Auto"), ("nomac", "NoMac"), ("revyl", "Revyl")]

  /// Only ADE's Beta and Debug builds offer the pick; the App Store build never does.
  static var buildOffersPick: Bool {
    #if ADE_BETA_APP || DEBUG
    true
    #else
    false
    #endif
  }

  static func shows(_ account: CloudPhoneAccount?) -> Bool {
    buildOffersPick && account?.phone?.providerChoice != nil
  }

  private var choice: String { account.phone?.providerChoice ?? "auto" }

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 8) {
        Text("Cloud iPhone provider (testers)")
          .font(.system(size: 13, weight: .semibold))
          .foregroundStyle(ADEColor.textPrimary)
          .fixedSize(horizontal: false, vertical: true)
        Spacer(minLength: 0)
        if saving { ProgressView().controlSize(.small) }
      }
      ADEKitSegmented(
        selection: Binding(get: { pending ?? choice }, set: { save($0) }),
        options: Self.choices
      )
      .disabled(saving)
      .accessibilityLabel("Cloud iPhone provider")
      Text("The next phone starts there. A phone that's running keeps its own.")
        .font(.system(size: 12))
        .foregroundStyle(ADEColor.textMuted)
        .fixedSize(horizontal: false, vertical: true)
      if let error {
        Text(error)
          .font(.system(size: 12.5))
          .foregroundStyle(ADEColor.danger)
          .fixedSize(horizontal: false, vertical: true)
      }
    }
    .onChange(of: choice) { _, now in
      if now == pending { pending = nil }
    }
  }

  private func save(_ provider: String) {
    guard !saving, provider != (pending ?? choice) else { return }
    saving = true
    error = nil
    pending = provider
    ADEHaptics.light()
    Task {
      if let failure = await AccountCloudStore.shared.setPhoneProvider(provider, using: syncService) {
        error = failure
        pending = nil
        ADEHaptics.error()
      } else {
        await onSaved()
        if choice == provider { pending = nil }
      }
      saving = false
    }
  }
}
