import Combine
import SwiftUI
import UIKit

/// Holds the call page and the call's questions in a window of their own, so
/// they show over any open sheet and closing the page leaves the app as it was.
@MainActor
final class VoiceCallWindow {
  static let shared = VoiceCallWindow()

  private var window: UIWindow?
  private var subscription: AnyCancellable?
  private var hiding: Task<Void, Never>?

  func start(center: VoiceCallCenter = .shared) {
    guard subscription == nil else { return }
    subscription = Publishers.CombineLatest3(center.$showsPage, center.$switchRequest, center.$problem)
      .map { $0 || $1 != nil || $2 != nil }
      .removeDuplicates()
      .sink { [weak self] needed in
        Task { @MainActor in self?.show(needed) }
      }
  }

  private func show(_ needed: Bool) {
    hiding?.cancel()
    guard needed else {
      window?.isUserInteractionEnabled = false
      // The page slides out, or the alert fades, first.
      hiding = Task { [weak self] in
        try? await Task.sleep(nanoseconds: 450_000_000)
        guard !Task.isCancelled else { return }
        self?.window?.isHidden = true
        self?.window = nil
      }
      return
    }
    if let window {
      window.isUserInteractionEnabled = true
      return
    }
    let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
    guard let scene = scenes.first(where: { $0.activationState == .foregroundActive }) ?? scenes.first else { return }
    // A chat's keyboard would stay up over the page.
    UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
    let window = UIWindow(windowScene: scene)
    window.windowLevel = .normal + 1
    window.accessibilityViewIsModal = true
    let host = UIHostingController(rootView: VoiceCallWindowRoot())
    host.view.backgroundColor = .clear
    window.rootViewController = host
    window.isHidden = false
    self.window = window
  }
}

private struct VoiceCallWindowRoot: View {
  @ObservedObject private var center = VoiceCallCenter.shared
  @SavedSetting(ADEColorSchemeChoice.storageKey) private var schemeRaw: String = ADEColorSchemeChoice.system.rawValue
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.openURL) private var openURL
  /// False for the first frame, so the page slides in with its window.
  @State private var ready = false

  var body: some View {
    ZStack {
      if ready, center.showsPage, let call = center.current {
        VoiceCallLivePage(call: call, center: center)
          .transition(reduceMotion ? .opacity : .move(edge: .bottom))
      }
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .animation(reduceMotion ? .easeOut(duration: 0.2) : .spring(duration: 0.38), value: ready && center.showsPage)
    .preferredColorScheme((ADEColorSchemeChoice(rawValue: schemeRaw) ?? .system).preferredColorScheme)
    .onAppear { ready = true }
    .alert(
      center.switchRequest.map { "Call \($0.name)?" } ?? "",
      isPresented: Binding(get: { center.switchRequest != nil }, set: { if !$0 { center.switchRequest = nil } }),
      presenting: center.switchRequest
    ) { party in
      Button("Keep this call", role: .cancel) {}
      Button("End and call") { center.switchCall(to: party) }
    } message: { _ in
      Text("This ends your call with \(center.current?.party.name ?? "the other chat").")
    }
    .alert(
      center.problem?.title ?? "",
      isPresented: Binding(get: { center.problem != nil }, set: { if !$0 { center.problem = nil } }),
      presenting: center.problem
    ) { problem in
      if problem.opensSettings, let settings = URL(string: UIApplication.openSettingsURLString) {
        Button("Not now", role: .cancel) {}
        Button("Open Settings") { openURL(settings) }
      } else if let target = problem.target {
        Button("Close", role: .cancel) {}
        Button("Call again") { center.call(target) }
      } else {
        Button("OK", role: .cancel) {}
      }
    } message: { problem in
      Text(problem.message)
    }
  }
}

private struct VoiceCallLivePage: View {
  let call: VoiceCallCenter.ActiveCall
  @ObservedObject var center: VoiceCallCenter
  @ObservedObject var session: VoiceCallSession

  init(call: VoiceCallCenter.ActiveCall, center: VoiceCallCenter) {
    self.call = call
    self.center = center
    session = call.session
  }

  var body: some View {
    VoiceCallPage(
      face: VoiceCallFace(party: call.party, session: session),
      output: center.output,
      hasAccessories: center.hasAccessories,
      onShrink: { center.showsPage = false },
      onMute: center.toggleMute,
      onSpeaker: center.toggleSpeaker,
      onEnd: center.hangUp
    )
  }
}
