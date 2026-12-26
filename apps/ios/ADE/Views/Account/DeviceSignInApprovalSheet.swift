import AuthenticationServices
import SwiftUI

/// Drives one approval of a sign-in for another computer: read what the
/// computer is called, approve, open Clerk's one-time sign-in in a web sheet,
/// and close the sheet when the computer has its session.
@MainActor
final class DeviceSignInApprovalModel: NSObject, ObservableObject, ASWebAuthenticationPresentationContextProviding {
  enum Phase: Equatable {
    case loading
    case ready(machineName: String?)
    case approving(machineName: String?)
    /// The computer has its session, or collects it at its next poll.
    case approved(machineName: String?)
    case problem(DeviceSignInApprovalError)
  }

  @Published private(set) var phase: Phase = .loading

  /// Retained for the lifetime of the presentation.
  private var webSession: ASWebAuthenticationSession?
  private var statusPoll: Task<Void, Never>?

  private static let statusPollInterval: Duration = .seconds(2)

  deinit {
    statusPoll?.cancel()
  }

  private var client: DeviceSignInApprovalClient? {
    AccountConfig.directoryBaseURL.map { DeviceSignInApprovalClient(baseURL: $0) }
  }

  /// The browser page for this code, for the cases this phone cannot finish.
  func browserPageURL(for request: DeviceSignInRequest) -> URL? {
    client?.browserPageURL(userCode: request.userCode)
  }

  func load(_ request: DeviceSignInRequest, account: AccountService) async {
    phase = .loading
    // A scan can start the app from closed. Until the account is restored
    // there is no token, and that is not the same as signed out: the sheet
    // loads again when the account is ready.
    guard account.phase != .loading else { return }
    guard let client else {
      phase = .problem(.unavailable)
      return
    }
    guard let token = await account.sessionToken() else {
      phase = .problem(.signedOut)
      return
    }
    do {
      let preview = try await client.preview(userCode: request.userCode, token: token)
      switch preview.status {
      case .pending: phase = .ready(machineName: preview.machineName)
      case .approved: phase = .approved(machineName: nil)
      case .started: phase = .problem(.alreadyUsed)
      case .failed: phase = .problem(.unfinished)
      }
    } catch {
      phase = .problem(Self.approvalError(error))
    }
  }

  func approve(_ request: DeviceSignInRequest, account: AccountService) async {
    guard case .ready(let machineName) = phase, let client else { return }
    phase = .approving(machineName: machineName)
    guard let token = await account.sessionToken() else {
      phase = .problem(.signedOut)
      return
    }
    let signInURL: URL
    do {
      signInURL = try await client.approve(userCode: request.userCode, token: token)
    } catch {
      phase = .problem(Self.approvalError(error))
      return
    }
    // From here the directory holds the code for this sign-in, and the web
    // sheet is the only way to finish it. So it always opens, and the sheet
    // under it cannot be dismissed while the approval is in flight.
    // The sheet has no callback to wait on: the sign-in ends on a page of the
    // directory. So the directory is asked whether the computer is signed in,
    // and the sheet is closed when it says yes.
    statusPoll = Task { [weak self] in
      while !Task.isCancelled {
        try? await Task.sleep(for: Self.statusPollInterval)
        guard let self, !Task.isCancelled else { return }
        if await self.isApproved(request, client: client, account: account) {
          self.phase = .approved(machineName: machineName)
          self.webSession?.cancel()
          return
        }
      }
    }
    await presentWebSheet(url: signInURL)
    statusPoll?.cancel()
    statusPoll = nil
    webSession = nil
    if case .approved = phase { return }
    // The person closed the web sheet. They may have finished first.
    phase = await isApproved(request, client: client, account: account)
      ? .approved(machineName: machineName)
      : .problem(.unfinished)
  }

  private func isApproved(
    _ request: DeviceSignInRequest,
    client: DeviceSignInApprovalClient,
    account: AccountService
  ) async -> Bool {
    guard let token = await account.sessionToken() else { return false }
    return (try? await client.preview(userCode: request.userCode, token: token))?.status == .approved
  }

  /// Returns when the sheet closes, whoever closed it.
  private func presentWebSheet(url: URL) async {
    await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
      // The completion and a failed `start()` can both end this wait, so
      // whichever comes second must not resume it again.
      let once = WebAuthResumeOnce(continuation)
      // No page of this sign-in redirects to the callback scheme, so the
      // completion fires only when the sheet is closed.
      let session = ASWebAuthenticationSession(url: url, callbackURLScheme: "ade") { _, _ in
        once.resume()
      }
      // The one-time ticket signs the account in, so nothing is reused, and
      // nothing of this sign-in stays in the browser afterwards.
      session.prefersEphemeralWebBrowserSession = true
      session.presentationContextProvider = self
      webSession = session
      if !session.start() {
        webSession = nil
        once.resume()
      }
    }
  }

  private static func approvalError(_ error: Error) -> DeviceSignInApprovalError {
    (error as? DeviceSignInApprovalError) ?? .failed
  }

  nonisolated func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
    MainActor.assumeIsolated { adeWebAuthPresentationAnchor() }
  }
}

/// Sheet shown when this phone opens the sign-in link of another computer (the
/// QR code that `ade connect` and the desktop sign-in card show). The phone
/// already has the account, so the person approves here and types no password
/// on the other computer.
struct DeviceSignInApprovalSheet: View {
  @SavedSetting(StreamerMode.key) private var streamerMode = false
  let request: DeviceSignInRequest
  let onDismiss: () -> Void

  @EnvironmentObject private var accountService: AccountService
  @Environment(\.openURL) private var openURL
  @Environment(\.colorScheme) private var scheme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.scenePhase) private var scenePhase
  @StateObject private var model = DeviceSignInApprovalModel()

  var body: some View {
    ScrollView {
      VStack(spacing: 22) {
        VStack(spacing: 14) {
          ADEBrandGlyphHero()
          if model.phase == .loading {
            ADELoadingStateView(title: title, subtitle: detail)
          } else {
            header
          }
        }
        switch model.phase {
        case .ready(let name), .approving(let name):
          computerCard(name)
        default:
          EmptyView()
        }
        VStack(spacing: 12) { actions }
      }
      .frame(maxWidth: 400)
      .padding(.horizontal, 24)
      .padding(.vertical, 36)
      .frame(maxWidth: .infinity)
    }
    .defaultScrollAnchor(.center, for: .alignment)
    .scrollBounceBehavior(.basedOnSize)
    .background {
      ADELandingMistLayer()
    }
    .adeAtmosphericBackground(.sheet)
    .presentationDetents([.height(560), .large])
    .presentationDragIndicator(.visible)
    // While the approval is in flight the sheet stays: closing it then would
    // leave a sign-in open with nothing on screen that explains it.
    .interactiveDismissDisabled(isApproving)
    .task(id: LoadTrigger(userCode: request.userCode, accountReady: accountService.phase != .loading)) {
      await model.load(request, account: accountService)
    }
  }

  /// The sheet loads once for a code, and once more when the account finishes
  /// restoring after a cold start.
  private struct LoadTrigger: Equatable {
    let userCode: String
    let accountReady: Bool
  }

  private var isApproving: Bool {
    if case .approving = model.phase { return true }
    return false
  }

  private var header: some View {
    VStack(spacing: 8) {
      HStack(spacing: 8) {
        if case .approved = model.phase {
          Image(systemName: "checkmark.circle.fill")
            .foregroundStyle(ADEColor.successText)
            .accessibilityHidden(true)
        } else if case .problem = model.phase {
          Image(systemName: "exclamationmark.triangle")
            .foregroundStyle(ADEColor.warningText)
            .accessibilityHidden(true)
        }
        Text(title)
          .foregroundStyle(ADEColor.textPrimary)
          .accessibilityAddTraits(.isHeader)
      }
      .font(.title2.bold())
      Text(detail)
        .font(.subheadline)
        .foregroundStyle(ADEColor.textSecondary)
    }
    .multilineTextAlignment(.center)
    .fixedSize(horizontal: false, vertical: true)
  }

  private var title: String {
    switch model.phase {
    case .loading: return "Checking this sign-in…"
    case .ready, .approving: return "Sign in on another computer?"
    case .approved: return "Approved"
    case .problem(.signedOut): return "Sign in on this phone first"
    case .problem: return "This sign-in did not work"
    }
  }

  private var detail: String {
    switch model.phase {
    case .loading:
      return streamerMode ? "Code hidden" : "Code \(request.userCode)"
    case .ready, .approving:
      if streamerMode {
        return "Stop sharing your screen and turn off Streamer mode in Appearance to compare the codes before approving this computer."
      }
      return "Approve only if you started this sign-in and the code matches the one on your computer. That computer gets full access to your \(Brand.name) account."
    case .approved(let machineName):
      return "\(machineName ?? "That computer") signs in to your \(Brand.name) account in a few seconds."
    case .problem(let problem):
      switch problem {
      case .signedOut:
        return "Sign in to \(Brand.name) on this phone, then scan the code again. You can also continue in the browser."
      case .notFound:
        return "\(Brand.name) did not find this code. Start the sign-in again on the computer."
      case .expired:
        return "This code expired. Start the sign-in again on the computer."
      case .alreadyUsed:
        return "This code was already used. Start the sign-in again on the computer."
      case .otherAccount:
        return "This cloud computer belongs to another \(Brand.name) account. Use that account to approve it."
      case .unavailable:
        return "\(Brand.name) cannot approve this here right now. Continue in the browser."
      case .unfinished:
        return "The sign-in was not finished. Start it again on the computer."
      case .rateLimited:
        return "Too many tries in a short time. Wait a minute, then try again."
      case .failed:
        return "\(Brand.name) could not reach your account. Check the connection, then try again."
      }
    }
  }

  @ViewBuilder
  private var actions: some View {
    switch model.phase {
    case .loading:
      closeButton("Cancel")
    case .ready, .approving:
      approveButton(busy: isApproving)
      Button(role: .cancel, action: onDismiss) {
        Text("Deny")
          .foregroundStyle(scheme == .dark ? ADEColor.dangerText.mix(with: .white, by: 0.22) : ADEColor.dangerText)
      }
      .buttonStyle(ADEKitButtonStyle(wide: true))
      .disabled(isApproving)
      .accessibilityHint("Closes this request without approving the sign-in.")
    case .approved:
      closeButton("Done", prominent: true)
    case .problem(let problem):
      if problem == .failed || problem == .rateLimited {
        Button("Try again") {
          Task { await model.load(request, account: accountService) }
        }
        .buttonStyle(ADEKitButtonStyle(prominent: true, wide: true, brand: ADEColor.accentDeep))
      }
      if problem == .signedOut || problem == .unavailable,
         let browserPage = model.browserPageURL(for: request) {
        Button("Continue in the browser") {
          openURL(browserPage)
          onDismiss()
        }
        .buttonStyle(ADEKitButtonStyle(prominent: true, wide: true, brand: ADEColor.accentDeep))
      }
      closeButton("Close")
    }
  }

  private func computerCard(_ machineName: String?) -> some View {
    VStack(alignment: .leading, spacing: 12) {
      HStack(spacing: 12) {
        ADESettingsIconTile(symbol: "desktopcomputer", tint: .slate, size: 36)
        VStack(alignment: .leading, spacing: 2) {
          Text("Computer")
            .font(.caption)
            .foregroundStyle(ADEColor.textSecondary)
          Text(machineName ?? "A computer")
            .font(.headline)
            .lineLimit(2)
            .truncationMode(.middle)
        }
      }
      .accessibilityElement(children: .combine)
      Divider().padding(.leading, 48)
      HStack(spacing: 12) {
        ADESettingsIconTile(symbol: "number", tint: .accent, size: 36)
        VStack(alignment: .leading, spacing: 2) {
          Text("Code")
            .font(.caption)
            .foregroundStyle(ADEColor.textSecondary)
          Text(streamerMode ? StreamerMode.hidden : request.userCode)
            .font(.system(.title2, design: .monospaced).weight(.semibold))
            .tracking(1.5)
            .lineLimit(1)
            .minimumScaleFactor(0.6)
        }
      }
      .accessibilityElement(children: .combine)
      .accessibilityLabel(streamerMode ? "Code hidden" : "Code \(request.userCode)")
    }
    .foregroundStyle(ADEColor.textPrimary)
    .adeKitCard()
  }

  private func approveButton(busy: Bool) -> some View {
    Button {
      Task { await model.approve(request, account: accountService) }
    } label: {
      HStack(spacing: 8) {
        if busy && ADEMotion.allowsAnimation(reduceMotion: reduceMotion, scenePhase: scenePhase) {
          ProgressView()
            .progressViewStyle(.circular)
            .controlSize(.small)
            .tint(.white)
        }
        Text(busy ? "Approving…" : "Approve")
      }
    }
    .buttonStyle(ADEKitButtonStyle(prominent: true, wide: true, brand: ADEColor.accentDeep))
    .disabled(busy || streamerMode)
  }

  private func closeButton(_ title: String, prominent: Bool = false) -> some View {
    Button(action: onDismiss) {
      Text(title)
    }
    .buttonStyle(ADEKitButtonStyle(prominent: prominent, wide: true, brand: ADEColor.accentDeep))
  }
}
