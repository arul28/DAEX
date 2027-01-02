import AuthenticationServices
import UIKit

/// The window an `ASWebAuthenticationSession` presents over: the key window of
/// the scene in front. Every web sign-in sheet in the app anchors here.
@MainActor
func adeWebAuthPresentationAnchor() -> ASPresentationAnchor {
  let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
  let activeScene = scenes.first { $0.activationState == .foregroundActive }
    ?? scenes.first { $0.activationState == .foregroundInactive }
    ?? scenes.first
  if let window = activeScene?.keyWindow ?? activeScene?.windows.first(where: { !$0.isHidden }) ?? activeScene?.windows.first {
    return window
  }
  return scenes.compactMap(\.keyWindow).first
    ?? scenes.flatMap(\.windows).first(where: { !$0.isHidden })
    ?? ASPresentationAnchor()
}

/// Runs native Sign in with Apple using DAEX's scene-aware presentation anchor
/// (`adeWebAuthPresentationAnchor`) and retains the `ASAuthorizationController`
/// strongly until completion. ClerkKit's built-in `SignInWithAppleHelper` uses
/// deprecated `UIApplication.shared.windows` (which can fall back to an
/// unattached `ASPresentationAnchor()` in multi-scene SwiftUI apps and fail
/// immediately with `ASAuthorizationError.unknown` / code 1000).
@MainActor
final class NativeAppleSignInCoordinator: NSObject, ASAuthorizationControllerDelegate, ASAuthorizationControllerPresentationContextProviding {
  private static var activeCoordinator: NativeAppleSignInCoordinator?

  private var controller: ASAuthorizationController?
  private var resumeOnce: WebAuthResumeOnce<ASAuthorizationAppleIDCredential, Error>?

  static func requestCredential(
    requestedScopes: [ASAuthorization.Scope] = [.email, .fullName]
  ) async throws -> ASAuthorizationAppleIDCredential {
    let coordinator = NativeAppleSignInCoordinator()
    activeCoordinator = coordinator
    defer {
      if activeCoordinator === coordinator {
        activeCoordinator = nil
      }
    }
    return try await coordinator.start(requestedScopes: requestedScopes)
  }

  private func start(requestedScopes: [ASAuthorization.Scope]) async throws -> ASAuthorizationAppleIDCredential {
    try await withCheckedThrowingContinuation { continuation in
      let once = WebAuthResumeOnce(continuation)
      self.resumeOnce = once
      let provider = ASAuthorizationAppleIDProvider()
      let request = provider.createRequest()
      request.requestedScopes = requestedScopes
      // Clerk refuses an Apple token without a one-time nonce (`authorization_invalid`).
      request.nonce = UUID().uuidString
      let controller = ASAuthorizationController(authorizationRequests: [request])
      controller.delegate = self
      controller.presentationContextProvider = self
      self.controller = controller
      controller.performRequests()
    }
  }

  nonisolated func presentationAnchor(for controller: ASAuthorizationController) -> ASPresentationAnchor {
    MainActor.assumeIsolated { adeWebAuthPresentationAnchor() }
  }

  nonisolated func authorizationController(
    controller: ASAuthorizationController,
    didCompleteWithAuthorization authorization: ASAuthorization
  ) {
    Task { @MainActor in
      self.controller = nil
      guard let credential = authorization.credential as? ASAuthorizationAppleIDCredential else {
        self.resumeOnce?.resume(with: .failure(AccountError.message("Unable to get your Apple ID credential.")))
        return
      }
      self.resumeOnce?.resume(with: .success(credential))
    }
  }

  nonisolated func authorizationController(
    controller: ASAuthorizationController,
    didCompleteWithError error: Error
  ) {
    Task { @MainActor in
      self.controller = nil
      self.resumeOnce?.resume(with: .failure(error))
    }
  }
}

/// Resumes a web sign-in sheet's continuation once. The sheet's completion
/// handler and a failed `start()` can both report the end of the same sheet
/// (the completion can still fire after `start()` returned false), and a
/// second `resume` on a checked continuation traps. The first caller wins;
/// later calls do nothing.
final class WebAuthResumeOnce<T, Failure: Error>: @unchecked Sendable {
  private let lock = NSLock()
  private var continuation: CheckedContinuation<T, Failure>?

  init(_ continuation: CheckedContinuation<T, Failure>) {
    self.continuation = continuation
  }

  func resume(with result: Result<T, Failure>) {
    lock.lock()
    let continuation = self.continuation
    self.continuation = nil
    lock.unlock()
    continuation?.resume(with: result)
  }
}

extension WebAuthResumeOnce where T == Void, Failure == Never {
  func resume() { resume(with: .success(())) }
}
