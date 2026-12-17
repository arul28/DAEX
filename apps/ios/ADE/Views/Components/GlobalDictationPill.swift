import SwiftUI

/// A top-of-app capture indicator that keeps voice capture visible across every
/// tab, mirroring the desktop's global header pill. The in-composer
/// `LiveDictationView` only exists while the originating composer is on screen; this
/// popup restores an in-app presence so the user can always see the timer and a
/// waveform and tap Done / Cancel without returning to the composer.
///
/// It observes the injected app-level `DictationController` and shows itself
/// whenever startup, recording, or finalizing is in flight and the composer
/// that started it is not on screen. It never shows the words: they belong to
/// that composer's chat.
struct GlobalDictationPill: View {
  @EnvironmentObject private var controller: DictationController
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  private var isPresented: Bool {
    // The offscreen pill has no dune. Keep it out of a quick start so its
    // label and timer don't flash while the inline control is appearing.
    !controller.activeTargetIsVisible && (controller.showsStartupLabel || controller.isRecording || controller.isFinishing)
  }

  var body: some View {
    VStack(spacing: 8) {
      if isPresented {
        GlobalMeteredRecordingPill(
          meter: controller.meter,
          isStarting: controller.recordingPillIsStarting,
          isFinishing: controller.isFinishing,
          startupLabel: controller.recordingPillStartupLabel,
          onCancel: { controller.cancelRecording(origin: .globalPill) },
          onDone: { controller.finishRecording(origin: .globalPill) }
        )
        .frame(maxWidth: 360)
        .padding(.top, 6)
        .shadow(color: Color.black.opacity(0.18), radius: 10, x: 0, y: 4)
        .transition(.identity)
      }

      if let notice = controller.notice {
        DictationNoticePill(message: notice.message, symbol: notice.symbol)
          .transition(.move(edge: .top).combined(with: .opacity))
      }
    }
    .frame(maxWidth: .infinity)
    .padding(.horizontal, 16)
    .padding(.bottom, (isPresented || controller.notice != nil) ? 8 : 0)
    .animation(reduceMotion ? nil : .linear(duration: 0.05), value: isPresented)
    .animation(reduceMotion ? nil : .easeOut(duration: 0.18), value: controller.notice)
  }
}

private struct GlobalMeteredRecordingPill: View {
  @ObservedObject var meter: DictationController.MeterModel
  let isStarting: Bool
  let isFinishing: Bool
  let startupLabel: String
  let onCancel: () -> Void
  let onDone: () -> Void

  var body: some View {
    RecordingPill(
      elapsedTime: meter.elapsedTime,
      audioLevel: meter.audioLevel,
      isStarting: isStarting,
      isFinishing: isFinishing,
      startupLabel: startupLabel,
      reminder: meter.isSilent ? dictationSilenceReminder : nil,
      onCancel: onCancel,
      onDone: onDone
    )
  }
}

private struct DictationNoticePill: View {
  let message: String
  let symbol: String

  var body: some View {
    HStack(spacing: 6) {
      Image(systemName: symbol)
        .font(.system(size: 11, weight: .semibold))
      Text(message)
        .font(.caption.weight(.semibold))
    }
    .foregroundStyle(ADEColor.textPrimary)
    .padding(.horizontal, 12)
    .padding(.vertical, 7)
    .background(
      Capsule(style: .continuous)
        .fill(ADEColor.surfaceBackground)
    )
    .overlay(
      Capsule(style: .continuous)
        .stroke(ADEColor.border.opacity(0.35), lineWidth: 0.8)
    )
    .shadow(color: Color.black.opacity(0.14), radius: 8, x: 0, y: 3)
    .accessibilityLabel(message)
  }
}
