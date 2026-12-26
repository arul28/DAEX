import SwiftUI

// What the lane screen's live view (`MacDesktopViewer`) says in place of, or
// over, its picture: off, connecting, stopped or failed.

struct MacDesktopStageMessage: View {
  let text: String

  var body: some View {
    Text(text)
      .font(.footnote)
      .foregroundStyle(.white.opacity(0.85))
      .multilineTextAlignment(.center)
      .padding(.horizontal, 32)
  }
}

/// The one button of a card on the stage.
private struct MacDesktopStageButton: View {
  let title: String
  let action: () -> Void

  var body: some View {
    Button {
      ADEHaptics.light()
      action()
    } label: {
      Text(title)
        .font(.footnote.weight(.semibold))
        .foregroundStyle(.white)
        .padding(.horizontal, 18)
        .padding(.vertical, 9)
        .background(Color.white.opacity(0.16), in: Capsule())
    }
    .buttonStyle(.plain)
  }
}

/// The screen is off, and Start, like the Apple Off card.
struct MacDesktopOffCard: View {
  let message: String
  let starting: Bool
  let offersStart: Bool
  let connected: Bool
  let onStart: () -> Void

  var body: some View {
    VStack(spacing: 12) {
      if starting {
        ProgressView().tint(.white)
      }
      MacDesktopStageMessage(text: message)
      if !starting && offersStart {
        MacDesktopStageButton(title: "Start", action: onStart)
          .disabled(!connected)
          .accessibilityHint("Starts this lane's screen on its machine")
      }
    }
  }
}

/// Reconnect in the menu, shown only when the status card offers one. Its own
/// view so it observes the session's phase.
struct MacDesktopViewerReconnectRow: View {
  @ObservedObject var session: MacDesktopLiveSession
  let onReconnect: () -> Void

  var body: some View {
    if macDesktopViewerOverlay(phase: session.phase, hasFrame: session.hasFrame, hostError: nil)?.offersReconnect == true {
      LiveStageMenuRow(title: "Reconnect", systemImage: "arrow.clockwise", action: onReconnect)
    }
  }
}

/// The status card over the picture: connecting, stopped, or failed. Over an
/// old picture that only waits for a new frame it is a small tag, so the
/// picture stays readable.
struct MacDesktopViewerStatusOverlay: View {
  @ObservedObject var session: MacDesktopLiveSession
  let hostError: String?
  /// The computer is really gone, not on its way back.
  var offline = false
  let onReconnect: () -> Void

  var body: some View {
    if let overlay = macDesktopViewerOverlay(phase: session.phase, hasFrame: session.hasFrame, hostError: hostError, hostName: session.hostName) {
      if overlay.busy, session.hasFrame {
        LiveHeldPictureTag(offline: offline)
          .allowsHitTesting(false)
      } else {
        card(overlay)
      }
    }
  }

  private func card(_ overlay: MacDesktopViewerOverlay) -> some View {
    VStack(spacing: 12) {
      if overlay.busy {
        ProgressView().tint(.white)
      }
      MacDesktopStageMessage(text: overlay.message)
      if overlay.offersReconnect {
        MacDesktopStageButton(title: "Reconnect", action: onReconnect)
      }
    }
    .padding(.vertical, 18)
    .background(.black.opacity(0.55), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
    .padding(.horizontal, 24)
  }
}
