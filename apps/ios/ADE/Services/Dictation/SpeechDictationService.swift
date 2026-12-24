@preconcurrency import AVFoundation
import Foundation
import Speech
import SwiftUI

/// The words of the recording in progress. A separate object from the service
/// so a new word redraws only the live text, never a screen that holds the
/// dictation controller.
@MainActor
final class DictationLiveTranscript: ObservableObject {
  struct Words: Equatable {
    /// Finalized words after cleanup: exactly what Done inserts for them.
    var settled = ""
    /// The recognizer's current guess for the newest words. It can change.
    var tentative = ""

    var isEmpty: Bool { settled.isEmpty && tentative.isEmpty }
  }

  @Published private(set) var words = Words()

  private let glossary: VoiceGlossary
  private var finalized = ""
  private var volatile = ""

  init(glossary: VoiceGlossary = .shared) {
    self.glossary = glossary
  }

  /// Everything heard. It keeps the newest guess when the recognizer stopped
  /// before it finalized those words, so an error never drops them.
  var raw: String {
    (finalized + volatile).trimmingCharacters(in: .whitespacesAndNewlines)
  }

  func reset() {
    finalized = ""
    volatile = ""
    if !words.isEmpty { words = Words() }
  }

  /// A final result replaces the guess before it. A guess replaces the last one.
  func apply(_ text: String, isFinal: Bool) {
    var next = words
    if isFinal {
      finalized += text
      volatile = ""
      next.settled = DictationCleanup.clean(
        finalized,
        glossary: glossary.forLanguage(DictationLanguage.activeLanguageCode)
      )
    } else {
      volatile = text
    }
    let guess = volatile.trimmingCharacters(in: .whitespacesAndNewlines)
    // Cleanup trims the settled words, so put back the space the recognizer
    // had between them. Languages without spaces have none to put back.
    let spaced = volatile.first?.isWhitespace == true || finalized.last?.isWhitespace == true
    next.tentative = guess.isEmpty ? "" : (spaced && !next.settled.isEmpty ? " " + guess : guess)
    if next != words { words = next }
  }
}

/// On-device dictation capture built on the iOS 26 Speech framework
/// (`SpeechAnalyzer` + `SpeechTranscriber`), NOT the legacy
/// `SFSpeechRecognizer` streaming API.
///
/// `start()` opens the microphone first and the recognizer second. Audio from
/// that gap waits in a stream, so the first words are kept. While recording,
/// `transcript` shows the words as they are recognized. `stop()` finalizes the
/// analyzer and returns the full transcript.
///
/// Glossary `contextualTerms` are fed to the analyzer's `AnalysisContext`
/// (`contextualStrings`) to bias recognition toward ADE/dev vocabulary.
///
/// All published state is mutated on the main actor; the audio tap hops back to
/// the main actor to publish levels and forwards buffers to the analyzer.
@MainActor
final class SpeechDictationService: ObservableObject {
  /// Authorization state surfaced to the UI so it can show an "enable in
  /// Settings" prompt when speech or microphone access is denied.
  enum AuthorizationState: Equatable {
    /// Not yet requested — call `requestAuthorization()`.
    case notDetermined
    /// Both microphone and speech recognition are granted.
    case authorized
    /// At least one permission was denied/restricted — route the user to
    /// Settings.
    case denied
  }

  /// High-level errors the UI can react to. `transcriptionUnavailable` covers
  /// missing locale assets / unsupported configuration.
  enum DictationError: Error, Equatable {
    case notAuthorized
    case transcriptionUnavailable
    case audioSessionFailed
  }

  // MARK: - Published state

  @Published private(set) var isRecording = false
  @Published private(set) var isStarting = false
  @Published private(set) var elapsedTime: TimeInterval = 0
  /// Normalized 0...1 input amplitude (RMS) for the waveform. 0 when idle.
  @Published private(set) var audioLevel: Float = 0
  @Published private(set) var authorizationState: AuthorizationState = .notDetermined
  /// Set while locale assets are downloading so the UI can show a spinner.
  @Published private(set) var isPreparing = false
  /// True after `silenceReminderDelay` without a new word.
  @Published private(set) var isSilent = false

  /// False once the system stopped the microphone under a recording.
  var hasOpenCapture: Bool { recording?.engine != nil }
  var isCapturing: Bool { recording?.engine?.isRunning == true }

  /// The results stream closed while the mic was still open.
  var onRecognitionEnded: (() -> Void)?

  /// The words of the recording in progress.
  let transcript: DictationLiveTranscript

  // MARK: - Availability

  /// True whenever on-device transcription is supported on this build/OS.
  /// Gating the mic on this lets older OSes / SDKs hide the affordance entirely
  /// rather than surfacing a broken control.
  static var isAvailable: Bool { SpeechTranscriber.isAvailable }

  // MARK: - Private speech/audio state

  /// A long pause to think is normal; a forgotten recording is longer.
  private static let silenceReminderDelay: TimeInterval = 8

  /// A tap buffer on its way to the recognizer. The tap copies it, and only
  /// the analyzer's input sequence reads the copy.
  private struct CapturedAudio: @unchecked Sendable {
    let buffer: AVAudioPCMBuffer
  }

  /// One recording's engine and recognizer. Each start makes its own, so the
  /// end of one recording can never stop the next one.
  @MainActor
  private final class Recording {
    /// Made again for every capture: an engine keeps the input format it first
    /// read, and once the mic's sample rate moved (AirPods, the keyboard's own
    /// dictation, a call) installing a tap with it throws an Objective-C
    /// exception that kills the app (ADE-IOS-3B).
    var engine: AVAudioEngine?
    var audio: AsyncStream<CapturedAudio>.Continuation?
    var analyzer: SpeechAnalyzer?
    var results: Task<Void, Never>?
    var resultsEnded = false
  }

  private let glossary: VoiceGlossary
  private var recording: Recording?
  private var timerTask: Task<Void, Never>?
  private var startGeneration = 0
  private var lastWordAt = Date()

  /// Exponential moving average of the raw RMS level. Smooths the per-buffer
  /// amplitude so the published `audioLevel` rises/falls without spiky jumps,
  /// which keeps the waveform readable when the steady display tick samples it.
  private var smoothedLevel: Float = 0

  // MARK: - Init

  init(glossary: VoiceGlossary = .shared) {
    self.glossary = glossary
    self.transcript = DictationLiveTranscript(glossary: glossary)
    self.authorizationState = Self.currentAuthorizationState()
  }

  // MARK: - Authorization

  /// Snapshot the current authorization without prompting.
  private static func currentAuthorizationState() -> AuthorizationState {
    let speech = SFSpeechRecognizer.authorizationStatus()
    let mic = AVAudioApplication.shared.recordPermission
    switch (speech, mic) {
    case (.authorized, .granted):
      return .authorized
    case (.denied, _), (.restricted, _), (_, .denied):
      return .denied
    default:
      return .notDetermined
    }
  }

  /// Request both microphone and speech-recognition permission, updating
  /// `authorizationState`. Returns true only when both are granted.
  @discardableResult
  func requestAuthorization() async -> Bool {
    let speechGranted = await withCheckedContinuation { continuation in
      SFSpeechRecognizer.requestAuthorization { status in
        continuation.resume(returning: status == .authorized)
      }
    }
    let micGranted = await AVAudioApplication.requestRecordPermission()

    let granted = speechGranted && micGranted
    authorizationState = granted ? .authorized : .denied
    return granted
  }

  // MARK: - Recording lifecycle

  /// Begin capture + streaming transcription. Throws if unauthorized or the
  /// analyzer/audio session can't be configured.
  func start() async throws {
    guard !isRecording, !isStarting else { return }
    guard Self.isAvailable else { throw DictationError.transcriptionUnavailable }
    startGeneration += 1
    let generation = startGeneration
    isStarting = true
    transcript.reset()
    defer {
      if startGeneration == generation {
        isStarting = false
      }
    }

    authorizationState = Self.currentAuthorizationState()
    if authorizationState != .authorized {
      let granted = await requestAuthorization()
      try checkStartStillCurrent(generation)
      guard granted else { throw DictationError.notAuthorized }
    }

    let recording = Recording()
    self.recording = recording
    do {
      try await begin(recording, generation: generation)
      // A route change can stop the engine while the analyzer is starting.
      guard isCapturing else { throw DictationError.audioSessionFailed }
      guard !recording.resultsEnded else { throw DictationError.transcriptionUnavailable }
    } catch {
      // `cancel()` already released a start it ended, and a newer start may
      // own the audio session by now. Release only what this start still owns.
      if self.recording === recording {
        discard(recording)
      }
      throw error
    }
    isRecording = true
  }

  /// Stop capture, finalize transcription, and return the full raw transcript.
  /// Safe to call when not recording (returns an empty string).
  @discardableResult
  func stop() async -> String {
    guard isRecording, let recording else { return "" }
    isRecording = false
    resetMeters()
    endCapture(recording)

    do {
      if recording.resultsEnded {
        await recording.analyzer?.cancelAndFinishNow()
      } else {
        try await recording.analyzer?.finalizeAndFinishThroughEndOfInput()
      }
    } catch {
      // Ends the results stream, so the wait below always returns.
      await recording.analyzer?.cancelAndFinishNow()
    }
    // Wait for the results to drain so the last words are in the transcript.
    await recording.results?.value
    self.recording = nil
    return transcript.raw
  }

  /// Cancel the current recording without producing a transcript. Everything
  /// but the recognizer's own shutdown is done on return, so a new recording
  /// can start at once.
  func cancel() {
    guard isRecording || isStarting || isPreparing else { return }
    startGeneration += 1
    isRecording = false
    isStarting = false
    isPreparing = false
    elapsedTime = 0
    resetMeters()
    if let recording {
      discard(recording)
    }
    transcript.reset()
  }

  /// Release a recording whose words are not wanted.
  private func discard(_ recording: Recording) {
    self.recording = nil
    resetMeters()
    endCapture(recording)
    recording.results?.cancel()
    if let analyzer = recording.analyzer {
      Task { await analyzer.cancelAndFinishNow() }
    }
  }

  // MARK: - Timer

  /// Counts the recording's time and notices when no new word has come for a
  /// while. Words are the signal, not loudness: a noisy room is never quiet.
  private func startTimer(from start: Date) {
    timerTask?.cancel()
    lastWordAt = start
    elapsedTime = 0
    isSilent = false
    timerTask = Task { [weak self] in
      while !Task.isCancelled {
        try? await Task.sleep(nanoseconds: 200_000_000)
        guard !Task.isCancelled, let self else { return }
        let now = Date()
        self.elapsedTime = now.timeIntervalSince(start)
        let silent = self.isRecording && now.timeIntervalSince(self.lastWordAt) >= Self.silenceReminderDelay
        if silent != self.isSilent { self.isSilent = silent }
      }
    }
  }

  private func resetMeters() {
    timerTask?.cancel()
    timerTask = nil
    isSilent = false
    audioLevel = 0
    smoothedLevel = 0
  }

  // MARK: - Audio session

  private func configureAudioSession() throws {
    let session = AVAudioSession.sharedInstance()
    do {
      try session.setCategory(.playAndRecord, mode: .measurement, options: [.duckOthers, .defaultToSpeaker])
      try session.setActive(true, options: .notifyOthersOnDeactivation)
    } catch {
      throw DictationError.audioSessionFailed
    }
  }

  private func deactivateAudioSession() {
    try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
  }

  private func checkStartStillCurrent(_ generation: Int) throws {
    guard startGeneration == generation, isStarting else { throw CancellationError() }
  }

  /// Compute a normalized RMS level (0...1) from a captured buffer for the
  /// waveform. Uses a simple log-ish scaling so quiet speech is still visible.
  nonisolated private static func rmsLevel(of buffer: AVAudioPCMBuffer) -> Float {
    guard let channelData = buffer.floatChannelData else { return 0 }
    let channelCount = Int(buffer.format.channelCount)
    let frameLength = Int(buffer.frameLength)
    guard frameLength > 0 else { return 0 }

    var sumSquares: Float = 0
    for channel in 0..<channelCount {
      let samples = channelData[channel]
      for frame in 0..<frameLength {
        let sample = samples[frame]
        sumSquares += sample * sample
      }
    }
    let meanSquare = sumSquares / Float(frameLength * max(channelCount, 1))
    let rms = sqrt(meanSquare)
    // Speech RMS is small (~0.01–0.1). Apply a strong gain AND a <1 power curve
    // so quiet/medium speech is lifted into a clearly visible range — otherwise
    // the bars barely move and it reads as "not lighting up". Loud speech
    // saturates near 1.
    let gained = min(1, max(0, rms * 16))
    let normalized = pow(gained, 0.6)
    return normalized
  }

  /// Apply a short exponential moving average to the raw RMS before publishing
  /// so the waveform glides instead of spiking. A higher weight on the new
  /// sample keeps it responsive; the smoothing mainly tames single-buffer
  /// transients (clicks, plosives).
  private func publishLevel(_ raw: Float) {
    guard isRecording else { return }
    // Fast attack, slower release: the meter snaps up the instant you speak (so
    // it visibly lights up) and eases back down during pauses, instead of an
    // even average that stays low.
    let alpha: Float = raw > smoothedLevel ? 0.6 : 0.18
    smoothedLevel = smoothedLevel + alpha * (raw - smoothedLevel)
    audioLevel = smoothedLevel
  }

  // MARK: - SpeechAnalyzer implementation

  private func begin(_ recording: Recording, generation: Int) async throws {
    var audio = try startCapture(recording)
    startTimer(from: Date())

    let locale = await DictationLanguage.resolvedLocale()
    try checkStartStillCurrent(generation)
    DictationLanguage.noteActiveLocale(locale)
    let transcriber = SpeechTranscriber(locale: locale, preset: .progressiveTranscription)

    do {
      if let request = try await AssetInventory.assetInstallationRequest(supporting: [transcriber]) {
        try checkStartStillCurrent(generation)
        // A download can take minutes. Close the mic for it, then listen again
        // from the moment the language is ready.
        endCapture(recording)
        resetMeters()
        elapsedTime = 0
        isPreparing = true
        try await request.downloadAndInstall()
        try checkStartStillCurrent(generation)
        isPreparing = false
        audio = try startCapture(recording)
        startTimer(from: Date())
      }
      try await reserve(locale)
      try checkStartStillCurrent(generation)
    } catch {
      // A cancelled start already cleared this; a newer start may have set it.
      try checkStartStillCurrent(generation)
      isPreparing = false
      throw error is DictationError ? error : DictationError.transcriptionUnavailable
    }

    let analyzer = SpeechAnalyzer(modules: [transcriber])
    recording.analyzer = analyzer

    // Bias recognition toward ADE/dev vocabulary. Best-effort: if the platform
    // ignores contextual strings for this module the deterministic correction
    // pass still fixes technical terms.
    if !glossary.contextualTerms.isEmpty {
      let context = AnalysisContext()
      context.contextualStrings[.general] = glossary.contextualTerms
      try? await analyzer.setContext(context)
      try checkStartStillCurrent(generation)
    }

    guard let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [transcriber]) else {
      throw DictationError.transcriptionUnavailable
    }
    try checkStartStillCurrent(generation)

    recording.results = Task { [weak self] in
      do {
        for try await result in transcriber.results {
          guard let self, self.recording === recording else { return }
          self.lastWordAt = Date()
          self.transcript.apply(String(result.text.characters), isFinal: result.isFinal)
        }
      } catch {
        // Keep the partial text. An unexpected end and an error both need
        // the same teardown, but normal Done and Cancel already own it.
      }
      guard let self, self.recording === recording else { return }
      recording.resultsEnded = true
      if self.isRecording { self.onRecognitionEnded?() }
    }

    let converter = DictationBufferConverter()
    let input = audio.map { captured in
      AnalyzerInput(buffer: try converter.convert(captured.buffer, to: format))
    }
    try await analyzer.start(inputSequence: input)
    try checkStartStillCurrent(generation)
  }

  /// Open the microphone. The stream holds every buffer until the recognizer
  /// reads it, so speech from before the recognizer is ready is not lost.
  private func startCapture(_ recording: Recording) throws -> AsyncStream<CapturedAudio> {
    try configureAudioSession()
    let engine = AVAudioEngine()
    let inputFormat: AVAudioFormat
    do {
      inputFormat = try Self.tapFormat(for: engine.inputNode)
    } catch {
      deactivateAudioSession()
      throw error
    }
    // Bound the backlog if the speech service stops consuming audio. End
    // the stream on overflow so the recognizer can drain the accepted audio.
    let (stream, continuation) = AsyncStream<CapturedAudio>.makeStream(
      bufferingPolicy: .bufferingOldest(1536)
    )
    recording.engine = engine
    recording.audio = continuation

    // A smaller buffer means the tap fires more often (~20-40Hz at 44.1/48kHz),
    // so `audioLevel` is republished more frequently and the steady-tick
    // waveform always has fresh amplitude to interpolate toward.
    engine.inputNode.installTap(onBus: 0, bufferSize: 1024, format: inputFormat) { [weak self] buffer, _ in
      // The engine owns `buffer` only for this call, and the copy can wait.
      guard let copy = buffer.copy() as? AVAudioPCMBuffer,
            case .enqueued = continuation.yield(CapturedAudio(buffer: copy)) else {
        continuation.finish()
        return
      }
      let level = Self.rmsLevel(of: buffer)
      Task { @MainActor [weak self, weak recording] in
        guard let self, let recording, self.recording === recording else { return }
        self.publishLevel(level)
      }
    }
    engine.prepare()
    try engine.start()
    return stream
  }

  /// Close the microphone and release the audio session. The recognizer keeps
  /// the audio it was already given.
  private func endCapture(_ recording: Recording) {
    guard recording.engine != nil || recording.audio != nil else { return }
    if let engine = recording.engine {
      engine.inputNode.removeTap(onBus: 0)
      engine.stop()
    }
    recording.engine = nil
    recording.audio?.finish()
    recording.audio = nil
    deactivateAudioSession()
  }

  /// The tap must run at the hardware's sample rate: AVAudioEngine checks
  /// `format.sampleRate == inputHWFormat.sampleRate` with an exception Swift
  /// cannot catch. No input (rate 0) is a session failure, not a crash.
  private static func tapFormat(for inputNode: AVAudioInputNode) throws -> AVAudioFormat {
    let hardwareFormat = inputNode.inputFormat(forBus: 0)
    guard hardwareFormat.sampleRate > 0, hardwareFormat.channelCount > 0 else {
      throw DictationError.audioSessionFailed
    }
    let busFormat = inputNode.outputFormat(forBus: 0)
    if busFormat.sampleRate == hardwareFormat.sampleRate, busFormat.channelCount > 0 {
      return busFormat
    }
    guard let matched = AVAudioFormat(
      standardFormatWithSampleRate: hardwareFormat.sampleRate,
      channels: hardwareFormat.channelCount
    ) else {
      throw DictationError.audioSessionFailed
    }
    return matched
  }

  // MARK: - Locale / asset management

  /// Reserve the locale if this app has not reserved it yet.
  private func reserve(_ locale: Locale) async throws {
    let supported = await SpeechTranscriber.supportedLocales
    guard supported.contains(where: { $0.identifier(.bcp47) == locale.identifier(.bcp47) }) else {
      throw DictationError.transcriptionUnavailable
    }

    let reserved = await AssetInventory.reservedLocales
    if !reserved.contains(where: { $0.identifier(.bcp47) == locale.identifier(.bcp47) }) {
      // An app may hold only a few reserved languages. Picking another one in
      // Settings must not run out of them, so free one first.
      if reserved.count >= AssetInventory.maximumReservedLocales, let freed = reserved.first {
        _ = await AssetInventory.release(reservedLocale: freed)
      }
      try await AssetInventory.reserve(locale: locale)
    }
  }
}

/// Thin wrapper around `AVAudioConverter` that converts mic buffers to the
/// analyzer's preferred format. Mirrors the converter used by Apple's
/// SpeechAnalyzer samples; isolated here so the tap callback can call it
/// without touching main-actor state.
final class DictationBufferConverter: @unchecked Sendable {
  enum ConversionError: Error {
    case failedToCreateConverter
    case failedToCreateBuffer
    case conversionFailed(NSError?)
  }

  private var converter: AVAudioConverter?
  private var converterInputFormat: AVAudioFormat?
  private var converterOutputFormat: AVAudioFormat?

  func convert(_ buffer: AVAudioPCMBuffer, to format: AVAudioFormat) throws -> AVAudioPCMBuffer {
    let inputFormat = buffer.format
    guard inputFormat != format else { return buffer }

    let inputFormatChanged = converterInputFormat?.isEqual(inputFormat) != true
    let outputFormatChanged = converterOutputFormat?.isEqual(format) != true
    if converter == nil || inputFormatChanged || outputFormatChanged {
      converter = AVAudioConverter(from: inputFormat, to: format)
      converterInputFormat = inputFormat
      converterOutputFormat = format
      converter?.primeMethod = .none
    }
    guard let converter else { throw ConversionError.failedToCreateConverter }

    let ratio = converter.outputFormat.sampleRate / converter.inputFormat.sampleRate
    let scaledFrames = Double(buffer.frameLength) * ratio
    let frameCapacity = AVAudioFrameCount(scaledFrames.rounded(.up))
    guard let outputBuffer = AVAudioPCMBuffer(pcmFormat: converter.outputFormat, frameCapacity: frameCapacity) else {
      throw ConversionError.failedToCreateBuffer
    }

    var consumed = false
    var nsError: NSError?
    let status = converter.convert(to: outputBuffer, error: &nsError) { _, inputStatus in
      if consumed {
        inputStatus.pointee = .noDataNow
        return nil
      }
      consumed = true
      inputStatus.pointee = .haveData
      return buffer
    }

    guard status != .error else { throw ConversionError.conversionFailed(nsError) }
    return outputBuffer
  }
}

// MARK: - Dictation language

/// Which language dictation listens for. Automatic, the default, follows the
/// phone's preferred languages and takes the first one the on-device
/// transcriber supports; Settings › Voice › Dictation can pick one instead.
/// Saved on this phone only, like Appearance.
enum DictationLanguage {
  /// `UserDefaults` key: empty is Automatic, otherwise a BCP 47 identifier.
  static let storageKey = "ade.dictation.locale.v1"
  /// The language of the last recording, so cleanup knows whether the English
  /// fillers apply to its transcript.
  private static let activeLanguageKey = "ade.dictation.activeLanguage.v1"
  /// Used when none of the phone's languages can be transcribed.
  static let fallbackIdentifier = "en-US"

  static var savedChoice: String {
    UserDefaults.standard.string(forKey: storageKey) ?? ""
  }

  /// The language code ("en", "de") of the last recording; nil before the
  /// first one.
  static var activeLanguageCode: String? {
    UserDefaults.standard.string(forKey: activeLanguageKey)
  }

  static func noteActiveLocale(_ locale: Locale) {
    UserDefaults.standard.set(locale.language.languageCode?.identifier, forKey: activeLanguageKey)
  }

  /// The locale the next recording uses.
  @available(iOS 26.0, *)
  static func resolvedLocale() async -> Locale {
    let supported = await SpeechTranscriber.supportedLocales
    return bestLocale(choice: savedChoice, preferredLanguages: Locale.preferredLanguages, supported: supported)
      ?? Locale(identifier: fallbackIdentifier)
  }

  /// The saved choice when it can still be transcribed, else the first of the
  /// phone's preferred languages that can, else US English.
  static func bestLocale(choice: String, preferredLanguages: [String], supported: [Locale]) -> Locale? {
    if !choice.isEmpty, let saved = match(choice, in: supported) { return saved }
    for preferred in preferredLanguages {
      if let found = match(preferred, in: supported) { return found }
    }
    return match(fallbackIdentifier, in: supported)
  }

  /// "es-MX" finds es-MX; failing that, the same language (and script) in its
  /// likeliest region ("zh-Hant" → zh-TW, "fr" → fr-FR), then in the phone's
  /// region, then any locale of that language.
  static func match(_ identifier: String, in supported: [Locale]) -> Locale? {
    let wanted = Locale(identifier: identifier)
    let wantedTag = wanted.identifier(.bcp47)
    if let exact = supported.first(where: { $0.identifier(.bcp47) == wantedTag }) { return exact }
    guard let language = wanted.language.languageCode else { return nil }
    let languageMatches = supported
      .filter { $0.language.languageCode == language }
      .sorted { $0.identifier(.bcp47) < $1.identifier(.bcp47) }
    guard !languageMatches.isEmpty else { return nil }
    // Traditional Chinese stays Traditional (zh-Hant-HK never lands on zh-CN).
    func script(_ locale: Locale) -> Locale.Script? {
      Locale.Language(identifier: locale.language.maximalIdentifier).script
    }
    let wantedScript = script(wanted)
    let sameScript = languageMatches.filter { script($0) == wantedScript }
    let sameLanguage = sameScript.isEmpty ? languageMatches : sameScript
    let likelyRegion = Locale.Language(identifier: wanted.language.maximalIdentifier).region
    for region in [wanted.region, likelyRegion, Locale.current.region].compactMap({ $0 }) {
      if let found = sameLanguage.first(where: { $0.region == region }) { return found }
    }
    return sameLanguage.first
  }

  /// "German (Germany)", in the phone's own language.
  static func displayName(_ locale: Locale) -> String {
    Locale.current.localizedString(forIdentifier: locale.identifier) ?? locale.identifier(.bcp47)
  }
}
