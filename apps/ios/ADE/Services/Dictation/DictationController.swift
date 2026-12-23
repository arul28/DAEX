import AVFoundation
import Combine
import Foundation
import SwiftUI
import UIKit

/// App-level singleton that owns the **single** `SpeechDictationService` and
/// routes dictated text back into whichever composer owns the microphone.
///
/// Lifting capture above any individual composer is what lets recording survive
/// navigation: the user can start dictating in the Work composer, switch tabs,
/// and finish from the global in-app pill. Only one recording exists at a time.
///
/// ## Insertion target
/// The controller does not know how to mutate a specific composer's text, so
/// each composer registers an *insertion target* (its draft binding + the
/// per-composer `DictationInsertionCoordinator`) while it is mounted. On finish
/// the controller transcribes, then routes the text to the composer that
/// started the recording, and only to that one: words spoken to one chat never
/// enter another chat's draft. If that composer is gone, the text goes to the
/// clipboard and a notice says so.
@MainActor
final class DictationController: ObservableObject {
    enum FinishOrigin {
        case composer
        case globalPill
    }

    struct DictationNotice: Identifiable, Equatable {
        let id = UUID()
        let message: String
        let symbol: String
    }

    /// The one capture service. Composers observe this for `isRecording`,
    /// `audioLevel`, and `elapsedTime` so the in-app recording pills reflect
    /// the same global state.
    let service: SpeechDictationService

    /// True from the moment Done is tapped until insertion completes. Mirrors
    /// the old per-composer `coordinator.isFinishing` but lives globally so the
    /// global pill and whichever composer is on screen both show the finalizing
    /// state.
    @Published private(set) var isFinishing = false

    /// Identifier of the composer that currently owns the mic, if any. Used to
    /// scope the recording pill so only the originating composer expands it.
    @Published private(set) var activeTargetId: String?
    /// True when the composer that started the active recording is registered on
    /// screen. The global top pill hides in that state because the inline pill is
    /// already visible and owns the same controls.
    @Published private(set) var activeTargetIsVisible = false
    /// Feedback for failed starts, interruptions and clipboard recovery.
    @Published private(set) var notice: DictationNotice?

    /// High-frequency waveform & timer publisher kept off the root
    /// `DictationController` so 30–60Hz audio level updates only re-render the
    /// active recording pill, never root screens or composers holding
    /// `@EnvironmentObject var dictationController`.
    @MainActor
    final class MeterModel: ObservableObject {
        @Published fileprivate(set) var audioLevel: Float = 0
        @Published fileprivate(set) var elapsedTime: TimeInterval = 0
        /// No new word for a while: remind the user that the mic is still open.
        @Published fileprivate(set) var isSilent = false
    }

    let meter = MeterModel()

    /// The words of the recording in progress. Only the composer that owns the
    /// recording shows them.
    var transcript: DictationLiveTranscript { service.transcript }

    @Published private(set) var isRecording = false
    @Published private(set) var isPreparing = false

    /// Delay only the status text, so a quick start doesn't flash "Starting".
    @Published private var isStartupVisible = false
    private static let startupFeedbackDelay: Duration = .milliseconds(450)

    var showsStartupLabel: Bool { isStartupVisible || isPreparing }

    /// Show the dune and Cancel as soon as the tap claims a composer.
    var isPresentingRecording: Bool {
        activeTargetId != nil
    }

    var recordingPillIsStarting: Bool {
        !isRecording && !isFinishing
    }

    var recordingPillStartupLabel: String {
        isPreparing ? "Preparing..." : "Starting..."
    }

    private let glossary: VoiceGlossary

    // MARK: - Insertion target

    /// A registered composer that can receive dictated text. The closure
    /// performs the deterministic clean + smart-spacing insert
    /// against that composer's own draft binding and coordinator.
    private struct InsertionTarget {
        /// The composer view that registered. A chat's composer can appear again
        /// before its old view is gone, and the old one must not remove it.
        let owner: UUID
        let insert: (_ rawTranscript: String) -> Void
        var isVisible: Bool
    }
    private var insertionTargets: [String: InsertionTarget] = [:]
    /// The newest start, so a late result of an older one changes nothing.
    private var startAttempt = 0
    private var startupFeedbackTask: Task<Void, Never>?

    private var noticeTask: Task<Void, Never>?
    private var cancellables = Set<AnyCancellable>()

    // MARK: - Init

    init(glossary: VoiceGlossary = .shared) {
        self.glossary = glossary
        self.service = SpeechDictationService(glossary: glossary)

        // Republish nested service state so SwiftUI views (which observe this
        // controller, not the inner service) actually re-render on changes. Both
        // live on the main actor, so each value arrives in the order it was set:
        // a queued copy could show the global pill after a recording ended.
        service.$audioLevel
            .sink { [weak self] value in self?.meter.audioLevel = value }
            .store(in: &cancellables)
        service.$elapsedTime
            .sink { [weak self] value in self?.meter.elapsedTime = value }
            .store(in: &cancellables)
        service.$isSilent
            .sink { [weak self] value in self?.meter.isSilent = value }
            .store(in: &cancellables)
        service.$isRecording
            .sink { [weak self] value in
                guard let self else { return }
                self.isRecording = value
                if value { self.hideStartupFeedback() }
            }
            .store(in: &cancellables)
        service.$isPreparing
            .sink { [weak self] value in self?.isPreparing = value }
            .store(in: &cancellables)

        service.onRecognitionEnded = { [weak self] in
            guard let self, !self.isFinishing else { return }
            self.showDictationNotice("Speech recognition stopped")
            self.finishRecording()
        }

        // A call, Siri or a lost headset stops the microphone. Finish then: the
        // words so far are kept, and no pill claims that it still listens.
        let interruptions = NotificationCenter.default
            .publisher(for: AVAudioSession.interruptionNotification)
            .filter {
                $0.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt
                    == AVAudioSession.InterruptionType.began.rawValue
            }
        interruptions
            .receive(on: DispatchQueue.main)
            .sink { [weak self] _ in self?.handleInterruption() }
            .store(in: &cancellables)
        NotificationCenter.default
            .publisher(for: .AVAudioEngineConfigurationChange)
            .receive(on: DispatchQueue.main)
            .sink { [weak self] _ in
                guard let self, !self.service.isCapturing else { return }
                self.handleInterruption()
            }
            .store(in: &cancellables)
    }

    private func handleInterruption() {
        if service.isRecording {
            finishRecording()
        } else if service.isStarting && service.hasOpenCapture {
            // Startup already owns the microphone, but not a running analyzer.
            // Don't cancel permission prompts or an offline asset download.
            cancelRecording()
            showDictationNotice("Dictation interrupted. Try again.")
        }
    }

    // MARK: - Target registration

    /// Called by a composer when its mic appears. Registers where a finished
    /// transcript can be inserted; the active recording target still controls
    /// which composer owns the inline recording UI.
    func registerInsertionTarget(
        id: String,
        owner: UUID,
        insert: @escaping (_ rawTranscript: String) -> Void
    ) {
        let existing = insertionTargets[id]
        let isVisible = existing?.owner == owner ? existing?.isVisible ?? true : true
        insertionTargets[id] = InsertionTarget(owner: owner, insert: insert, isVisible: isVisible)
        refreshActiveTargetVisibility()
    }

    /// Keeps visibility separate from registration. SwiftUI can keep a
    /// disappearing chat view alive during navigation transitions; geometry
    /// tells us when the inline pill has actually moved offscreen so the global
    /// pill can appear immediately.
    func updateInsertionTargetVisibility(id: String, owner: UUID, isVisible: Bool) {
        guard var target = insertionTargets[id], target.owner == owner, target.isVisible != isVisible else { return }
        target.isVisible = isVisible
        insertionTargets[id] = target
        refreshActiveTargetVisibility()
    }

    /// Called by a composer when it is torn down or shows another chat. Only
    /// clears the target if it still owns it, so a fast composer swap doesn't
    /// drop the new registration. The recording itself keeps going — a finish
    /// after this point falls back to clipboard-only.
    func unregisterInsertionTarget(id: String, owner: UUID) {
        guard insertionTargets[id]?.owner == owner else { return }
        insertionTargets.removeValue(forKey: id)
        refreshActiveTargetVisibility()
    }

    // MARK: - Recording lifecycle

    /// Begin recording on behalf of the composer identified by `targetId`.
    /// No-ops if a recording is already in flight (only one at a time).
    func startRecording(targetId: String) async {
        guard !service.isRecording, !service.isStarting, !service.isPreparing, !isFinishing else { return }
        guard !VoiceCallCenter.shared.isInCall else {
            showDictationNotice("Dictation waits until your call ends")
            return
        }
        startAttempt += 1
        let attempt = startAttempt
        activeTargetId = targetId
        refreshActiveTargetVisibility()
        showStartupFeedbackIfSlow()
        do {
            try await service.start()
            ProductAnalytics.shared.captureFeature(
                .voiceDictation,
                outcome: .started,
                source: .composer
            )
        } catch {
            // Ignore a previous start whose permission or download outlived Cancel.
            guard startAttempt == attempt, activeTargetId == targetId else { return }
            endRecordingState()
            switch error as? SpeechDictationService.DictationError {
            case .notAuthorized: showDictationNotice("Allow microphone and speech access in Settings")
            case .transcriptionUnavailable: showDictationNotice("Speech recognition unavailable")
            default: showDictationNotice("Couldn’t start dictation. Try again.")
            }
            ProductAnalytics.shared.captureFeature(
                .voiceDictation,
                outcome: .failed,
                source: .composer
            )
            CrashReporting.capture(error, context: ["area": "voice_dictation"])
            ProductAnalytics.shared.captureError(.voiceDictation)
            ADEHaptics.warning()
        }
    }

    private func showStartupFeedbackIfSlow() {
        startupFeedbackTask?.cancel()
        startupFeedbackTask = Task { [weak self] in
            // The system's permission question is its own feedback, so wait
            // until it is answered.
            repeat {
                try? await Task.sleep(for: Self.startupFeedbackDelay)
                guard !Task.isCancelled, let self, self.service.isStarting else { return }
            } while self?.service.authorizationState != .authorized
            self?.isStartupVisible = true
        }
    }

    private func hideStartupFeedback() {
        startupFeedbackTask?.cancel()
        startupFeedbackTask = nil
        if isStartupVisible { isStartupVisible = false }
    }

    /// The recording is over: no composer owns the mic and no pill shows.
    private func endRecordingState() {
        hideStartupFeedback()
        isFinishing = false
        activeTargetId = nil
        refreshActiveTargetVisibility()
    }

    /// Finish the active recording: transcribe, then insert into the registered
    /// target (or clipboard-only if it is gone).
    func finishRecording(origin: FinishOrigin = .composer) {
        guard service.isRecording, !isFinishing else { return }
        isFinishing = true
        Task { [weak self] in
            guard let self else { return }
            let raw = await self.service.stop()
            await MainActor.run {
                self.completeFinish(rawTranscript: raw, origin: origin)
            }
        }
    }

    /// A call takes the microphone: what was said so far still reaches the
    /// draft. Returns when the microphone is free.
    func yieldToCall() async {
        if service.isRecording, !isFinishing {
            isFinishing = true
            completeFinish(rawTranscript: await service.stop(), origin: .composer)
        } else {
            cancelRecording()
        }
    }

    /// Cancel the active recording without producing a transcript.
    func cancelRecording(origin: FinishOrigin = .composer) {
        guard service.isRecording || service.isStarting || service.isPreparing else { return }
        startAttempt += 1
        service.cancel()
        endRecordingState()
        ADEHaptics.warning()
        ProductAnalytics.shared.captureFeature(
            .voiceDictation,
            outcome: .cancelled,
            source: origin.analyticsSource
        )
    }

    private func completeFinish(rawTranscript raw: String, origin: FinishOrigin) {
        let target = activeTargetId.flatMap { insertionTargets[$0] }
        endRecordingState()

        guard !raw.isEmpty else {
            ProductAnalytics.shared.captureFeature(
                .voiceDictation,
                outcome: .failed,
                source: origin.analyticsSource
            )
            return
        }

        if let target {
            target.insert(raw)
        } else {
            // The composer that started this is gone: clean deterministically
            // and copy so the dictated input is still recoverable.
            let cleaned = DictationCleanup.clean(raw, glossary: glossary.forLanguage(DictationLanguage.activeLanguageCode))
            UIPasteboard.general.string = cleaned.isEmpty ? raw : cleaned
            ADEHaptics.success()
        }
        // The words went somewhere the user cannot see right now. Both paths
        // copy them, so say where to find them.
        if target?.isVisible != true {
            showDictationNotice("Input copied to clipboard", symbol: "doc.on.clipboard")
        }
        ProductAnalytics.shared.captureFeature(
            .voiceDictation,
            outcome: .completed,
            source: origin.analyticsSource
        )
    }

    private func refreshActiveTargetVisibility() {
        activeTargetIsVisible = activeTargetId.flatMap { insertionTargets[$0]?.isVisible } ?? false
    }

    private func showDictationNotice(_ message: String, symbol: String = "mic.slash") {
        let notice = DictationNotice(message: message, symbol: symbol)
        self.notice = notice
        noticeTask?.cancel()
        noticeTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 2_400_000_000)
            await MainActor.run {
                if self?.notice == notice {
                    self?.notice = nil
                }
            }
        }
    }

}

private extension DictationController.FinishOrigin {
    var analyticsSource: ADEAnalyticsSource {
        switch self {
        case .composer: return .composer
        case .globalPill: return .globalPill
        }
    }
}
