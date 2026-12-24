import SwiftUI

/// The running call at the top of the app, while its page is swiped away.
struct VoiceCallPill: View {
  /// A sheet's grabber needs more room than the status bar does.
  var topPadding: CGFloat = 4
  @ObservedObject private var center = VoiceCallCenter.shared
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    Group {
      if let call = center.current, !center.showsPage {
        Live(call: call, center: center)
          .padding(.horizontal, 12)
          .padding(.top, topPadding)
          .padding(.bottom, 6)
          .frame(maxWidth: .infinity)
          .background(ADEColor.pageBackground.ignoresSafeArea(edges: .top))
          .transition(.move(edge: .top).combined(with: .opacity))
      }
    }
    .frame(maxWidth: .infinity)
    .animation(reduceMotion ? nil : .spring(duration: 0.32), value: center.showsPage)
    .animation(reduceMotion ? nil : .spring(duration: 0.32), value: center.current?.id)
  }

  private struct Live: View {
    let call: VoiceCallCenter.ActiveCall
    let center: VoiceCallCenter
    @ObservedObject var session: VoiceCallSession

    init(call: VoiceCallCenter.ActiveCall, center: VoiceCallCenter) {
      self.call = call
      self.center = center
      session = call.session
    }

    var body: some View {
      VoiceCallPillBar(
        face: VoiceCallFace(party: call.party, session: session),
        onOpen: { center.showsPage = true },
        onMute: center.toggleMute,
        onEnd: center.hangUp
      )
    }
  }
}

extension View {
  /// The running call at the top of a sheet, which covers the app's own pill.
  /// Above the content, not a safe area inset: that leaves the sheet's
  /// navigation bar where it is, under the pill.
  func voiceCallPillOnTop() -> some View {
    VStack(spacing: 0) {
      VoiceCallPill(topPadding: 14)
      self
    }
  }
}

struct VoiceCallPillBar: View {
  let face: VoiceCallFace
  let onOpen: () -> Void
  let onMute: () -> Void
  let onEnd: () -> Void

  var body: some View {
    HStack(spacing: 4) {
      Button(action: onOpen) {
        HStack(spacing: 9) {
          VoiceCallAvatar(face: face, size: 30)
          Text(face.name)
            .font(.system(.subheadline, design: .rounded).weight(.semibold))
            .foregroundStyle(ADEColor.textPrimary)
            .lineLimit(1)
          Group {
            if let startedAt = face.startedAt {
              VoiceCallTime(since: startedAt)
            } else {
              Text(face.doing)
            }
          }
          .font(.subheadline)
          .foregroundStyle(face.notice == nil ? ADEColor.textSecondary : ADEColor.warningText)
          .fixedSize()
          Spacer(minLength: 0)
        }
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityLabel("Call with \(face.name)")
      .accessibilityValue(face.notice ?? face.doing)
      .accessibilityHint("Opens the call.")

      round("mic.slash.fill", glyph: face.muted ? ADEColor.pageBackground : ADEColor.textPrimary,
            fill: face.muted ? ADEColor.textPrimary : ADEColor.textPrimary.opacity(0.1), action: onMute)
        .accessibilityLabel(face.muted ? "Unmute" : "Mute")
      round("phone.down.fill", glyph: .white, fill: ADEColor.danger, action: onEnd)
        .accessibilityLabel("End call")
    }
    .padding(.leading, 7)
    .padding(.trailing, 3)
    .frame(maxWidth: 420, minHeight: 46)
    .dynamicTypeSize(...DynamicTypeSize.xxLarge)
    .workChatGlass(in: Capsule(style: .continuous))
    .contentShape(Capsule())
  }

  private func round(_ symbol: String, glyph: Color, fill: Color, action: @escaping () -> Void) -> some View {
    Button {
      ADEHaptics.light()
      action()
    } label: {
      Image(systemName: symbol)
        .font(.system(size: 14, weight: .semibold))
        .foregroundStyle(glyph)
        .frame(width: 32, height: 32)
        .background(fill, in: Circle())
        .frame(width: 40, height: 44)
        .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
  }
}
