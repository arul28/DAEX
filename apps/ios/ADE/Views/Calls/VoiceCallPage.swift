import AVKit
import SwiftUI

/// What a call looks like at one moment, for the page and the pill.
struct VoiceCallFace: Equatable {
  var name: String
  var look: BotLook?
  var phase = VoiceCallSession.Phase.live
  var startedAt: Date?
  var speaking = false
  var working = false
  var muted = false
  var notice: String?
  var activity: VoiceCallSession.Activity?
  var captions: [VoiceCaption] = []

  /// One word for what the call is doing.
  var doing: String {
    if phase == .connecting { return "Calling…" }
    if speaking { return "Speaking" }
    if working { return "Working" }
    if muted { return "Muted" }
    return "Listening"
  }

  var tint: Color { look?.tintColor ?? ADEColor.accent }

  /// Who speaks in the captions. A project chat's name is a whole title.
  var speaker: String { look == nil ? Brand.name : name }
}

extension VoiceCallFace {
  @MainActor
  init(party: VoiceCallCenter.Party, session: VoiceCallSession) {
    self.init(
      name: party.name, look: party.look, phase: session.phase, startedAt: session.startedAt,
      speaking: session.speaking, working: session.working, muted: session.muted,
      notice: session.notice, activity: session.activity, captions: session.captions
    )
  }
}

/// How long the call has run: "0:42".
struct VoiceCallTime: View {
  let since: Date

  var body: some View {
    TimelineView(.periodic(from: since, by: 1)) { context in
      Text(Self.text(context.date.timeIntervalSince(since)))
        .monospacedDigit()
    }
  }

  static func text(_ elapsed: TimeInterval) -> String {
    let seconds = max(0, Int(elapsed))
    return String(format: "%d:%02d", seconds / 60, seconds % 60)
  }
}

/// The scout's face, or a mark for a project chat.
struct VoiceCallAvatar: View {
  let face: VoiceCallFace
  let size: CGFloat

  var body: some View {
    if let look = face.look {
      BotAvatarView(look: look, size: size, state: face.phase == .connecting || face.working ? .thinking : .idle)
    } else {
      Image(systemName: "bubble.left.fill")
        .font(.system(size: size * 0.42, weight: .semibold))
        .foregroundStyle(ADEColor.accentText)
        .frame(width: size, height: size)
        .background(ADEColor.accent.opacity(0.14), in: Circle())
        .accessibilityHidden(true)
    }
  }
}

/// The call's full page: who, how long, what is being said, and Mute, Speaker
/// and End. Swiped down it becomes the pill.
struct VoiceCallPage: View {
  let face: VoiceCallFace
  let output: VoiceCallCenter.Output
  let hasAccessories: Bool
  let onShrink: () -> Void
  let onMute: () -> Void
  let onSpeaker: () -> Void
  let onEnd: () -> Void

  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.verticalSizeClass) private var height
  @Environment(\.dynamicTypeSize) private var typeSize
  @State private var drag: CGFloat = 0

  var body: some View {
    VStack(spacing: 0) {
      header
      captions
      footer
    }
    .frame(maxWidth: 560)
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .background { backdrop }
    .offset(y: drag)
    .accessibilityAction(.escape, onShrink)
  }

  private var header: some View {
    VStack(spacing: 0) {
      HStack {
        Button(action: onShrink) { WorkChatGlassCircleLabel(systemName: "chevron.down", glyphSize: 17) }
          .buttonStyle(.plain)
          .accessibilityLabel("Back to \(Brand.name)")
          .accessibilityHint("The call goes on.")
        Spacer()
      }
      if height != .compact {
        VoiceCallAvatar(face: face, size: 112)
          .background { CtoAvatarHalo(color: face.tint, diameter: 200) }
          .padding(.top, 8)
          .padding(.bottom, 16)
      }
      Text(face.name)
        .font(.system(.title2, design: .rounded).weight(.semibold))
        .foregroundStyle(ADEColor.textPrimary)
        .lineLimit(1)
        .truncationMode(.tail)
        .accessibilityAddTraits(.isHeader)
      status
        .font(.subheadline)
        .foregroundStyle(ADEColor.textSecondary)
        .padding(.top, 3)
      // Its line is always there, so nothing below moves when it comes or goes.
      Text(face.notice ?? " ")
        .font(.footnote.weight(.medium))
        .foregroundStyle(ADEColor.warningText)
        .multilineTextAlignment(.center)
        // Its end is what matters: the seconds left.
        .lineLimit(typeSize.isAccessibilitySize ? 2 : 1, reservesSpace: true)
        .minimumScaleFactor(0.8)
        .padding(.top, 8)
        .accessibilityHidden(face.notice == nil)
    }
    .padding(.horizontal, 20)
    .padding(.top, 8)
    .contentShape(Rectangle())
    .gesture(pull)
  }

  @ViewBuilder
  private var status: some View {
    HStack(spacing: 5) {
      if let startedAt = face.startedAt {
        VoiceCallTime(since: startedAt)
        Text("·").accessibilityHidden(true)
      }
      Text(face.doing)
    }
    .accessibilityElement(children: .combine)
  }

  private var captions: some View {
    ScrollView {
      LazyVStack(alignment: .leading, spacing: 14) {
        ForEach(face.captions) { line($0) }
      }
      .padding(.horizontal, 24)
      .padding(.vertical, 16)
    }
    .defaultScrollAnchor(.bottom)
    .scrollIndicators(.hidden)
    .frame(maxHeight: .infinity)
    .mask {
      VStack(spacing: 0) {
        LinearGradient(colors: [.clear, .black], startPoint: .top, endPoint: .bottom).frame(height: 24)
        Color.black
      }
    }
    .accessibilityLabel("Captions")
  }

  private func line(_ caption: VoiceCaption) -> some View {
    let mine = caption.role == .user
    return VStack(alignment: .leading, spacing: 2) {
      Text(mine ? "You" : face.speaker)
        .font(.caption.weight(.semibold))
        .foregroundStyle(mine ? ADEColor.textMuted : face.tint)
        .lineLimit(1)
      Text(caption.text)
        .font(.title3)
        .foregroundStyle(mine ? ADEColor.textSecondary : ADEColor.textPrimary)
        .fixedSize(horizontal: false, vertical: true)
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .accessibilityElement(children: .combine)
  }

  private var footer: some View {
    VStack(spacing: 18) {
      activity
      HStack(alignment: .top, spacing: 0) {
        VoiceCallButton(title: "Mute", symbol: "mic.slash.fill", on: face.muted, action: onMute)
          .accessibilityLabel(face.muted ? "Unmute" : "Mute")
        speaker
        VoiceCallButton(title: "End", symbol: "phone.down.fill", fill: ADEColor.danger, glyph: .white, action: onEnd)
          .accessibilityLabel("End call")
      }
      .frame(maxWidth: 340)
    }
    .padding(.horizontal, 24)
    .padding(.top, 10)
    .padding(.bottom, 20)
  }

  @ViewBuilder
  private var speaker: some View {
    if hasAccessories {
      VoiceCallButton(title: "Audio", symbol: outputSymbol, on: output != .receiver, action: {})
        .accessibilityHidden(true)
        .overlay(alignment: .top) {
          VoiceCallRoutePicker()
            .frame(width: VoiceCallButton.diameter, height: VoiceCallButton.diameter)
            .accessibilityLabel("Audio output")
            .accessibilityValue(outputName)
        }
    } else if UIDevice.current.userInterfaceIdiom == .phone {
      // An iPad has no ear speaker to switch from.
      VoiceCallButton(title: "Speaker", symbol: "speaker.wave.3.fill", on: output == .speaker, action: onSpeaker)
        .accessibilityAddTraits(output == .speaker ? .isSelected : [])
    }
  }

  private var outputSymbol: String {
    switch output {
    case .receiver: return "iphone"
    case .speaker: return "speaker.wave.3.fill"
    case .accessory: return "headphones"
    }
  }

  private var outputName: String {
    switch output {
    case .receiver: return "iPhone"
    case .speaker: return "Speaker"
    case .accessory(let name): return name
    }
  }

  private var activity: some View {
    HStack(spacing: 7) {
      if let activity = face.activity {
        if activity.running {
          ProgressView().controlSize(.mini)
        } else {
          Image(systemName: activity.failed ? "exclamationmark.circle" : "checkmark.circle")
            .foregroundStyle(activity.failed ? ADEColor.warningText : ADEColor.successText)
        }
        Text(activity.label).lineLimit(1).truncationMode(.tail)
      } else {
        Text(" ")
      }
    }
    .font(.footnote.weight(.medium))
    .foregroundStyle(ADEColor.textSecondary)
    .frame(minHeight: 20)
    .accessibilityElement(children: .combine)
    .accessibilityHidden(face.activity == nil)
  }

  private var backdrop: some View {
    ZStack(alignment: .top) {
      ADEColor.pageBackground
      LinearGradient(colors: [face.tint.opacity(0.13), face.tint.opacity(0)], startPoint: .top, endPoint: .bottom)
        .frame(height: 380)
    }
    .ignoresSafeArea()
  }

  private var pull: some Gesture {
    DragGesture(minimumDistance: 12)
      .onChanged { drag = max(0, $0.translation.height) }
      .onEnded { value in
        if value.translation.height > 110 || value.predictedEndTranslation.height > 320 {
          onShrink()
        } else {
          withAnimation(reduceMotion ? nil : .spring(duration: 0.3)) { drag = 0 }
        }
      }
  }
}

/// One of the call's round buttons, with its name under it.
struct VoiceCallButton: View {
  static let diameter: CGFloat = 70

  let title: String
  let symbol: String
  var on = false
  var fill: Color?
  var glyph: Color?
  let action: () -> Void

  var body: some View {
    Button {
      ADEHaptics.light()
      action()
    } label: {
      VStack(spacing: 8) {
        Image(systemName: symbol)
          .font(.system(size: 26, weight: .medium))
          .foregroundStyle(glyph ?? (on ? ADEColor.pageBackground : ADEColor.textPrimary))
          .frame(width: Self.diameter, height: Self.diameter)
          .background(fill ?? (on ? ADEColor.textPrimary : ADEColor.textPrimary.opacity(0.1)), in: Circle())
        Text(title)
          .font(.footnote.weight(.medium))
          .foregroundStyle(ADEColor.textSecondary)
          .lineLimit(1)
      }
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .frame(maxWidth: .infinity)
  }
}

/// iOS's own list of where sound can go, under the round Audio button.
private struct VoiceCallRoutePicker: UIViewRepresentable {
  func makeUIView(context: Context) -> AVRoutePickerView {
    let picker = AVRoutePickerView()
    picker.tintColor = .clear
    picker.activeTintColor = .clear
    picker.prioritizesVideoDevices = false
    return picker
  }

  func updateUIView(_ picker: AVRoutePickerView, context: Context) {}
}
