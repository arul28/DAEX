import AuthenticationServices
import SwiftUI
import UIKit

/// Outcome of a worker-bounce Linear OAuth attempt from the phone.
enum LinearOAuthOutcome {
  /// Token exchanged + stored on the desktop; carries the fresh status.
  case connected(LinearConnectionStatus)
  /// User dismissed the `ASWebAuthenticationSession` (`.canceledLogin`).
  case canceled
  /// A user-facing failure message (Linear error, transport error, or a
  /// disconnected status coming back from the desktop). Drives the "use an API
  /// key instead" fallback UX.
  case failed(String)
}

/// What a Linear sign-in connects.
enum LinearOAuthTarget {
  /// The project a page is about. It must still be the open one, because the
  /// computer connects the project that is open there.
  case project(SyncService.OpenProject)
  /// A chat's project, on the chat's computer.
  case chat(String)

  var chatSessionId: String? {
    if case let .chat(id) = self { return id }
    return nil
  }

  @MainActor
  func isStillThere(_ sync: SyncService) -> Bool {
    guard case let .project(project) = self else { return true }
    return sync.isSameProject(project, shared: sync.projectConnectionsAreShared)
  }
}

let linearOtherProjectOpened = "Another project is open now. Open Linear again to connect it."

/// Drives the phone side of the worker-bounce OAuth flow:
///
///   `startLinearMobileOAuth()` (desktop mints PKCE session)
///     → open `authorizeUrl` in `ASWebAuthenticationSession(callbackURLScheme:"ade")`
///     → capture `ade://linear-oauth?code&state` in-session
///     → `completeLinearMobileOAuth(...)` (desktop exchanges + stores the token)
///
/// The authorization code is PKCE-bound to a verifier that never leaves the
/// desktop, so it is useless in transit. The callback is captured by the web
/// auth session itself, so it never reaches `DeepLinkRouter` (which ignores the
/// `linear-oauth` host anyway).
@MainActor
final class LinearOAuthRunner: NSObject, ObservableObject, ASWebAuthenticationPresentationContextProviding {
  @Published private(set) var isRunning = false

  /// Retained for the lifetime of the presentation so the callback fires.
  private var webSession: ASWebAuthenticationSession?

  func connect(using sync: SyncService, for target: LinearOAuthTarget) async -> LinearOAuthOutcome {
    guard !isRunning else { return .canceled }
    guard target.isStillThere(sync) else { return .failed(linearOtherProjectOpened) }
    let chatSessionId = target.chatSessionId
    isRunning = true
    defer { isRunning = false }

    let session: LinearMobileOAuthSession
    do {
      session = try await sync.startLinearMobileOAuth(chatSessionId: chatSessionId)
    } catch {
      return .failed(SyncUserFacingError.message(for: error))
    }

    guard let authorizeUrl = URL(string: session.authorizeUrl),
          authorizeUrl.scheme?.lowercased() == "https",
          let host = authorizeUrl.host?.trimmingCharacters(in: .whitespacesAndNewlines),
          !host.isEmpty else {
      return .failed("Linear returned an invalid sign-in link.")
    }

    let callback: URL
    do {
      callback = try await presentWebAuth(url: authorizeUrl)
    } catch let error as ASWebAuthenticationSessionError where error.code == .canceledLogin {
      return .canceled
    } catch {
      return .failed(SyncUserFacingError.message(for: error))
    }

    let params = LinearOAuthCallback(url: callback)
    if let errorMessage = params.errorMessage {
      return .failed(errorMessage)
    }
    guard let code = params.code, !code.isEmpty,
          let state = params.state, !state.isEmpty else {
      return .failed("Linear sign-in didn\u{2019}t return an authorization code.")
    }
    // The person was in the browser: a link can have opened another project.
    guard target.isStillThere(sync) else { return .failed(linearOtherProjectOpened) }

    do {
      // A chat's computer can be another one than the workspace owner, whose link
      // the wait looks at.
      let status = try await retryTransientSignInTransport(host: chatSessionId == nil ? sync : nil) {
        try await sync.completeLinearMobileOAuth(
          sessionId: session.sessionId,
          code: code,
          state: state,
          chatSessionId: chatSessionId
        )
      }
      // A failed exchange can still come back `connected: true` when a prior
      // token survives (the desktop preserves it rather than wiping the UI) —
      // but with the failure reason in `message`. Treat any non-empty message
      // as a failure so a reconnect that didn't actually re-auth never shows a
      // success confirmation. A genuine success carries no message.
      let failureMessage = status.message?.trimmingCharacters(in: .whitespacesAndNewlines)
      if let failureMessage, !failureMessage.isEmpty {
        return .failed(failureMessage)
      }
      if status.connected {
        return .connected(status)
      }
      return .failed("Couldn\u{2019}t finish connecting to Linear.")
    } catch {
      return .failed(SyncUserFacingError.message(for: error))
    }
  }

  private func presentWebAuth(url: URL) async throws -> URL {
    defer { self.webSession = nil }
    return try await withCheckedThrowingContinuation { continuation in
      // The completion and a failed `start()` can both end this wait, so
      // whichever comes second must not resume it again.
      let once = WebAuthResumeOnce(continuation)
      let webSession = ASWebAuthenticationSession(
        url: url,
        callbackURLScheme: "ade"
      ) { callbackURL, error in
        if let error {
          once.resume(with: .failure(error))
        } else if let callbackURL {
          once.resume(with: .success(callbackURL))
        } else {
          once.resume(with: .failure(ASWebAuthenticationSessionError(.canceledLogin)))
        }
      }
      // Reuse an existing Linear login when present rather than an ephemeral
      // session, so the user often lands straight on the authorize screen.
      webSession.prefersEphemeralWebBrowserSession = false
      webSession.presentationContextProvider = self
      self.webSession = webSession
      if !webSession.start() {
        once.resume(with: .failure(ASWebAuthenticationSessionError(.canceledLogin)))
      }
    }
  }

  nonisolated func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
    MainActor.assumeIsolated { adeWebAuthPresentationAnchor() }
  }
}

/// Parses the `ade://linear-oauth?...` callback the Worker bounces back.
private struct LinearOAuthCallback {
  let code: String?
  let state: String?
  let error: String?
  let errorDescription: String?

  init(url: URL) {
    let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
    func value(_ name: String) -> String? {
      // URLComponents already percent-decodes query-item values; decoding again
      // would corrupt an opaque code/state that contains a literal %XX sequence.
      items.first(where: { $0.name == name })?.value
    }
    code = value("code")
    state = value("state")
    error = value("error")
    errorDescription = value("error_description")
  }

  /// A user-facing message when Linear reported an error, else nil.
  var errorMessage: String? {
    guard let error, !error.isEmpty else { return nil }
    if let description = errorDescription, !description.isEmpty {
      return description
    }
    return "Linear sign-in failed (\(error))."
  }
}
