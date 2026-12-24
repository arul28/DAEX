import SwiftUI

// MARK: - Card

/// The App Control card in the Work tools sheet. Shaped like the macOS card:
/// chips, the live picture (which carries its own error line), and Watch.
struct AppControlCard: View {
  let laneId: String
  let appControl: WorkToolsAppControlState?
  /// Bumped after each tools poll; a stopped stream retries on it.
  let refreshTick: Int
  @Binding var viewerPresented: Bool

  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }
  @Environment(\.scenePhase) private var scenePhase

  @State private var liveSession: AppControlLiveSession?

  var body: some View {
    ADEKitCard(title: "App Control", hint: subtitle) {
      if let appControl {
        VStack(alignment: .leading, spacing: 10) {
          chips(appControl)
          stage
          watchButton
        }
        .frame(maxWidth: .infinity, alignment: .leading)
      } else {
        Text("No app is attached in this lane.")
          .font(.footnote)
          .foregroundStyle(ADEColor.textSecondary)
          .frame(maxWidth: .infinity, alignment: .leading)
      }
    }
    .onAppear { updateLiveLifecycle() }
    .onDisappear { stopLiveSession() }
    .onChange(of: scenePhase) { _, _ in updateLiveLifecycle() }
    // Every transition, from the service itself: through the menu-safe
    // publisher a drop and reconnect under an open menu could coalesce
    // into no change, and the stream would not restart.
    .onReceive(syncService.$connectionState.removeDuplicates().receive(on: DispatchQueue.main)) { _ in updateLiveLifecycle() }
    .onChange(of: isLiveCapable) { _, _ in updateLiveLifecycle() }
    .onChange(of: viewerPresented) { _, _ in updateLiveLifecycle() }
    .dropsHeldPicture(using: syncService) {
      guard liveSession?.phase == .paused else { return }
      stopLiveSession()
      updateLiveLifecycle()
    }
    .onChange(of: refreshTick) { _, _ in retryEndedSessionIfNeeded() }
    .fullScreenCover(isPresented: $viewerPresented) {
      AppControlViewer(laneId: laneId, initialState: appControl)
    }
  }

  /// "cdp · Live", the driver and the session's state in a word.
  private var subtitle: String? {
    guard let appControl else { return nil }
    return "\(appControl.driver) · \(appControlStatusLabel(appControl.status))"
  }

  /// One "App" chip. The host's app name is often the launch command
  /// ("npm start"), which is not a name, so the phone never shows it.
  private func chips(_ appControl: WorkToolsAppControlState) -> some View {
    HStack(spacing: 6) {
      appControlChip(text: appControlTagLabel, systemImage: "macwindow")
      Spacer(minLength: 0)
    }
  }

  private func appControlChip(text: String, systemImage: String) -> some View {
    Label(text, systemImage: systemImage)
      .font(.caption)
      .foregroundStyle(ADEColor.textSecondary)
      .lineLimit(1)
      .padding(.horizontal, 8)
      .padding(.vertical, 4)
      .background(Capsule().fill(ADEColor.textPrimary.opacity(0.08)))
      .overlay(Capsule().stroke(ADEColor.textMuted.opacity(0.25), lineWidth: 1))
  }

  @ViewBuilder
  private var stage: some View {
    if let liveSession {
      AppControlLivePicture(
        session: liveSession,
        live: appControlIsLive(appControl),
        offline: !syncService.presentedLink.showsLive
      )
        .onTapGesture {
          ADEHaptics.light()
          viewerPresented = true
        }
    } else {
      placeholder
    }
  }

  /// Same dark slot the macOS card draws when it has no picture.
  private var placeholder: some View {
    let canWatch = syncService.supportsAppControlStream
    let caption = viewerPresented
      ? "Watching full screen"
      : canWatch ? "Tap to watch" : "Live view isn't available from this machine."
    return Button {
      ADEHaptics.light()
      viewerPresented = true
    } label: {
      ZStack {
        RoundedRectangle(cornerRadius: 12, style: .continuous)
          .fill(Color.black.opacity(0.35))
        VStack(spacing: 6) {
          Image(systemName: "macwindow")
            .font(.title3)
            .foregroundStyle(ADEColor.textMuted)
          Text(caption)
            .font(.caption2)
            .foregroundStyle(ADEColor.textMuted)
            .multilineTextAlignment(.center)
        }
        .padding(.horizontal, 12)
        VStack {
          HStack {
            Spacer(minLength: 0)
            AppControlLiveTag(live: appControlIsLive(appControl))
          }
          Spacer(minLength: 0)
        }
        .padding(8)
      }
      .frame(height: 140)
      .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
      .contentShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
    }
    .buttonStyle(.plain)
    .disabled(!canWatch)
    .accessibilityLabel("Watch this lane's App Control app")
    .accessibilityHint("Opens the app full screen")
  }

  @ViewBuilder
  private var watchButton: some View {
    if syncService.supportsAppControlStream {
      Button {
        ADEHaptics.light()
        viewerPresented = true
      } label: {
        Label("Watch", systemImage: "play.fill")
          .font(.footnote.weight(.semibold))
          .foregroundStyle(ADEColor.textPrimary)
          .padding(.horizontal, 14)
          .padding(.vertical, 8)
          .frame(minHeight: 44)
          .background(Capsule().fill(ADEColor.textPrimary.opacity(0.1)))
      }
      .buttonStyle(.plain)
      .accessibilityHint("Opens the app full screen")
    }
  }

  // MARK: Live lifecycle

  private var isLiveCapable: Bool {
    syncService.supportsAppControlStream && appControl != nil
  }

  /// Control Center only covers the app, so the picture keeps running under it.
  private var canStream: Bool {
    scenePhase != .background && syncService.connectionState == .connected
  }

  /// A trip to the background, a dropped connection and the open viewer pause
  /// the card: its last picture stays, marked as not live.
  private func updateLiveLifecycle() {
    // What the computer can do is known only while it is connected.
    guard appControl != nil, !canStream || syncService.supportsAppControlStream else {
      stopLiveSession()
      return
    }
    guard canStream, !viewerPresented else {
      if let session = liveSession, session.hasFrame { session.pause(using: syncService) } else { stopLiveSession() }
      return
    }
    startLiveSessionIfNeeded()
  }

  private func startLiveSessionIfNeeded() {
    if let session = liveSession {
      guard session.phase == .paused else { return }
      Task { await session.start(using: syncService) }
      return
    }
    let session = AppControlLiveSession(
      laneId: laneId,
      subscriptionId: workLiveStreamSubscriptionId(deviceId: syncService.deviceId, kind: "app-control", laneId: laneId),
      viewerLabel: MacDesktopLiveSession.defaultViewerLabel()
    )
    liveSession = session
    Task { await session.start(using: syncService) }
  }

  private func stopLiveSession() {
    guard let session = liveSession else { return }
    session.stop(using: syncService)
    liveSession = nil
  }

  /// The host ended the subscription (it restarted, or its fan-out went away).
  /// Subscribe again on the next poll while the card is still up.
  private func retryEndedSessionIfNeeded() {
    guard let session = liveSession else { return }
    switch session.phase {
    case .ended, .failed: break
    default: return
    }
    guard isLiveCapable, !viewerPresented, canStream else { return }
    Task { await session.start(using: syncService) }
  }
}

/// What every App Control tag on the phone says: the card chip, the lane chip
/// and the viewer's title. Just "App"; the status goes in its own tag.
let appControlTagLabel = "App"

/// The app's session status in a word, for the chip when it is not live.
func appControlStatusLabel(_ status: String) -> String {
  switch status {
  case "connected": return "Live"
  case "starting", "running": return "Starting"
  case "stopping": return "Stopping"
  case "exited", "stopped": return "Off"
  case "failed": return "Failed"
  default: return status.isEmpty ? "Off" : status.capitalized
  }
}
