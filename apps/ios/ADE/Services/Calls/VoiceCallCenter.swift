import AVFoundation
import CallKit
import Combine
import Intents
import StoreKit
import UIKit
import WebRTC

/// The one voice call on this phone: who it is with, how iOS sees it (CallKit)
/// and where its sound goes.
@MainActor
final class VoiceCallCenter: NSObject, ObservableObject {
  static let shared = VoiceCallCenter()
  /// The activity iOS opens the app with to make a call.
  static let startCallActivity = "INStartCallIntent"

  /// Who a call is with, as the screens and iOS name them.
  struct Party: Equatable, Identifiable {
    var target: VoiceCallTarget
    var name: String
    var look: BotLook?
    var address: String
    /// How long to wait for the chat's computer to connect.
    var patience: TimeInterval
    var id: VoiceCallTarget { target }
  }

  struct ActiveCall: Identifiable {
    let id = UUID()
    var party: Party
    let session: VoiceCallSession
  }

  struct Problem: Equatable, Identifiable {
    let id = UUID()
    var title: String
    var message: String
    /// Set when the person can call again from the message.
    var target: VoiceCallTarget?
    var opensSettings = false
  }

  enum Output: Equatable {
    case receiver, speaker
    /// AirPods, a car, a headset.
    case accessory(name: String)
  }

  @Published private(set) var current: ActiveCall?
  /// The full page is up. False during a call: the pill shows instead.
  @Published var showsPage = false
  /// A call asked for while another one runs: nothing switches without a yes.
  @Published var switchRequest: Party?
  @Published var problem: Problem?
  @Published private(set) var output = Output.receiver
  /// There is more than the phone itself to play on, so the button opens the list.
  @Published private(set) var hasAccessories = false

  weak var dictation: DictationController?
  /// Runs when a call that kept the app awake in the background is over.
  var onReleaseBackground: (() -> Void)?

  // Both made with the first call: most launches make none, and apps may not
  // use CallKit in China.
  private lazy var provider: CXProvider = {
    let configuration = CXProviderConfiguration()
    configuration.maximumCallGroups = 1
    configuration.maximumCallsPerCallGroup = 1
    configuration.supportsVideo = false
    configuration.supportedHandleTypes = [.emailAddress]
    configuration.includesCallsInRecents = true
    configuration.iconTemplateImageData = Self.callIcon()
    let provider = CXProvider(configuration: configuration)
    provider.setDelegate(self, queue: .main)
    return provider
  }()
  private lazy var controller = CXCallController()
  private lazy var rtcAudio: RTCAudioSession = {
    let audio = RTCAudioSession.sharedInstance()
    // CallKit turns the audio on. WebRTC must not take it before.
    audio.useManualAudio = true
    audio.isAudioEnabled = false
    return audio
  }()
  private var usesCallKit = true
  private var audioIsActive = false
  /// The app turned the audio on, not CallKit, so the app turns it off.
  private var ownsAudio = false
  /// Default to speaker when no AirPods, Bluetooth or CarPlay is connected.
  private var wantsSpeaker = true
  private var starting = false
  /// CallKit asked for the end itself, so it needs no report of it.
  private var endedBySystem = false
  private var systemEnd: Task<Void, Never>?
  private var settling = 0
  private var holdsBackground = false
  /// The app's question whether to wake the person's own computer, while the
  /// call waits for that computer.
  private var wakeQuestion: AnyCancellable?
  private var wakeStage: SyncMachineWakeRequest.Stage?

  private override init() {
    super.init()
    NotificationCenter.default.addObserver(
      forName: AVAudioSession.routeChangeNotification, object: nil, queue: .main
    ) { [weak self] notification in
      let reason = (notification.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt)
        .flatMap(AVAudioSession.RouteChangeReason.init(rawValue:))
      MainActor.assumeIsolated {
        guard let self else { return }
        let session = AVAudioSession.sharedInstance()
        switch reason {
        case .override:
          if let port = session.currentRoute.outputs.first?.portType, port == .builtInSpeaker || port == .builtInReceiver {
            self.wantsSpeaker = port == .builtInSpeaker
          }
        case .oldDeviceUnavailable, .categoryChange:
          if self.audioIsActive { self.applySpeakerIfBuiltIn(session) }
        default: break
        }
        self.readOutput()
      }
    }
  }

  var isInCall: Bool { current != nil }

  /// The brand mark as the mask iOS draws on its call screen: 40 points square.
  private static func callIcon() -> Data? {
    guard let glyph = UIImage(named: "BrandGlyph") else { return nil }
    let format = UIGraphicsImageRendererFormat()
    format.scale = 3
    format.opaque = false
    return UIGraphicsImageRenderer(size: CGSize(width: 40, height: 40), format: format)
      .pngData { _ in glyph.draw(in: CGRect(x: 0, y: 0, width: 40, height: 40)) }
  }

  // MARK: Starting

  /// Calls `target`. The page opens at once; with another call running the
  /// person is asked first. A call from outside the app may open it cold, so it
  /// waits longer for the chat's computer than a tap beside the chat does.
  func call(_ target: VoiceCallTarget, title: String? = nil, patience: TimeInterval = 10) {
    if let current, current.party.target == target {
      showsPage = true
      return
    }
    var party = party(for: target, title: title)
    party.patience = patience
    guard current == nil else {
      switchRequest = party
      return
    }
    guard !starting else { return }
    starting = true
    Task {
      defer { starting = false }
      await begin(party)
    }
  }

  /// The person agreed to leave the running call for this one.
  func switchCall(to party: Party) {
    switchRequest = nil
    hangUp()
    guard !starting else { return }
    starting = true
    Task {
      defer { starting = false }
      await begin(party)
    }
  }

  private func party(for target: VoiceCallTarget, title: String?) -> Party {
    switch target {
    case .scout(let botId):
      let bot = BotsStore.shared.bot(botId)
      let name = bot?.name ?? title ?? Brand.botNoun
      return Party(
        target: target, name: name, look: bot?.look,
        address: VoiceCallAddress.address(scoutId: bot?.id ?? botId, name: name), patience: 10
      )
    case .chat(let sessionId):
      return Party(
        target: target, name: nonEmptyTrimmed(title) ?? chatTitle(sessionId) ?? "Chat",
        address: VoiceCallAddress.address(sessionId: sessionId), patience: 10
      )
    }
  }

  private func chatTitle(_ sessionId: String) -> String? {
    let sync = SyncService.shared
    return nonEmptyTrimmed(sync?.chatSummaryCache[sessionId]?.title)
      ?? nonEmptyTrimmed(sync?.remoteMachineRosterChat(sessionId: sessionId)?.title)
      ?? nonEmptyTrimmed(sync?.localSession(id: sessionId)?.title)
      ?? CalledChats.find(idSuffix: VoiceCallAddress.chatSuffix(sessionId))?.title
  }

  private func begin(_ party: Party) async {
    guard let sync = SyncService.shared else { return }
    // iOS starts a call only for an app on screen. One that isn't within 20
    // seconds was a stale tap.
    guard await appIsActive(within: 20) else { return }
    // Said before iOS asks for the microphone. A computer paired by code needs
    // no account for its own chats.
    var needsAccount = true
    if case .chat = party.target { needsAccount = !sync.hasPairedHost }
    if needsAccount, await !isSignedIn() {
      problem = Problem(title: "You're signed out", message: VoiceAccountClient.Refusal.signedOut.localizedDescription, target: nil)
      return
    }
    // A link, a contact card and Recents still dial with calls turned off.
    if !VoicePreferencesStore.shared.value.enabled { await VoicePreferencesStore.shared.refresh() }
    guard VoicePreferencesStore.shared.value.enabled else {
      problem = Problem(title: "Voice calls are off", message: "Turn them on in Settings › Voice.", target: nil)
      return
    }
    guard await AVAudioApplication.requestRecordPermission() else {
      problem = Problem(
        title: "\(Brand.name) can't hear you",
        message: "Allow the microphone for \(Brand.name) in Settings, then call again.",
        target: nil, opensSettings: true
      )
      return
    }
    guard current == nil else { return }
    await dictation?.yieldToCall()
    // iOS takes one call at a time, so the one before this has to be gone first.
    await systemEnd?.value
    systemEnd = nil
    // Apps may not use the system call screen in China.
    usesCallKit = await Storefront.current?.countryCode != "CHN"
    // iOS refuses a call from an app that has no provider yet.
    if usesCallKit { _ = provider }
    let session = VoiceCallSession(target: party.target, preferences: VoicePreferencesStore.shared.value, patience: party.patience, sync: sync)
    let call = ActiveCall(party: party, session: session)
    let callId = call.id
    session.onLive = { [weak self] in self?.wentLive(callId) }
    session.onEnded = { [weak self] reason, error in self?.ended(callId, reason: reason, error: error) }
    session.onSettled = { [weak self] in self?.settled() }
    current = call
    endedBySystem = false
    wantsSpeaker = true
    settling += 1
    showsPage = true
    wakeStage = nil
    wakeQuestion = sync.$pendingMachineWake.map { $0?.stage }.removeDuplicates()
      .sink { [weak self] stage in self?.wakeQuestionChanged(stage) }
    configureAudio()
    if case .chat(let sessionId) = party.target { CalledChats.remember(sessionId: sessionId, title: party.name) }
    ProductAnalytics.shared.captureFeature(.voiceCall, outcome: .started)

    if usesCallKit {
      let action = CXStartCallAction(call: call.id, handle: CXHandle(type: .emailAddress, value: party.address))
      do {
        try await controller.request(CXTransaction(action: action))
        return
      } catch {
        CrashReporting.capture(error, context: ["area": "voice_call", "op": "callkit_start"])
        usesCallKit = false
      }
    }
    guard current?.id == call.id else { return }
    activateAudio()
    session.start()
  }

  /// The question is a sheet of the app, under the call page: the page steps
  /// aside for it. "Not now" ends the call.
  private func wakeQuestionChanged(_ stage: SyncMachineWakeRequest.Stage?) {
    guard let call = current, call.session.phase == .connecting else { return }
    let before = wakeStage
    wakeStage = stage
    if stage != nil {
      showsPage = false
    } else if before == .waking {
      showsPage = true
    } else if before != nil {
      hangUp()
    }
  }

  /// A call can open the app cold, before it has read who is signed in.
  private func isSignedIn() async -> Bool {
    let deadline = Date().addingTimeInterval(20)
    while AccountService.shared.phase == .loading, Date() < deadline { try? await Task.sleep(nanoseconds: 200_000_000) }
    return AccountService.shared.isSignedIn
  }

  private func appIsActive(within seconds: Double) async -> Bool {
    let deadline = Date().addingTimeInterval(seconds)
    while UIApplication.shared.applicationState != .active {
      guard Date() < deadline else { return false }
      try? await Task.sleep(nanoseconds: 200_000_000)
    }
    return true
  }

  // MARK: Controls

  func hangUp() { current?.session.end(.user) }

  func toggleMute() {
    guard let call = current else { return }
    let muted = !call.session.muted
    guard usesCallKit else { return call.session.setMuted(muted) }
    // Through CallKit, so its own screen shows the same.
    let action = CXSetMutedCallAction(call: call.id, muted: muted)
    Task {
      do { try await controller.request(CXTransaction(action: action)) } catch { call.session.setMuted(muted) }
    }
  }

  /// Between the ear and the speaker. With AirPods or a car the list opens instead.
  func toggleSpeaker() {
    let toSpeaker = output != .speaker
    wantsSpeaker = toSpeaker
    try? AVAudioSession.sharedInstance().overrideOutputAudioPort(toSpeaker ? .speaker : .none)
    readOutput()
  }

  // MARK: What the call reports

  private func wentLive(_ id: UUID) {
    guard var call = current, call.id == id else { return }
    wakeQuestion = nil
    // A chat opened from a link may have had no title when the call was dialed.
    let known = party(for: call.party.target, title: nil)
    if known.name != call.party.name, known.name != "Chat" {
      call.party = known
      current = call
      if case .chat(let sessionId) = known.target { CalledChats.remember(sessionId: sessionId, title: known.name) }
      if usesCallKit { reportName(of: call) }
    }
    if usesCallKit { provider.reportOutgoingCall(with: id, connectedAt: Date()) }
    donate(call.party)
  }

  private func ended(_ id: UUID, reason: VoiceEndReason, error: String?) {
    guard let call = current, call.id == id else { return }
    ProductAnalytics.shared.captureFeature(.voiceCall, outcome: error == nil ? .completed : .failed)
    if usesCallKit, !endedBySystem {
      if reason == .user {
        systemEnd = Task { try? await controller.request(CXTransaction(action: CXEndCallAction(call: id))) }
      } else {
        provider.reportCall(with: id, endedAt: Date(), reason: error == nil ? .remoteEnded : .failed)
      }
    }
    UIDevice.current.isProximityMonitoringEnabled = false
    wakeQuestion = nil
    current = nil
    showsPage = false
    if let error {
      problem = Problem(title: "Call ended", message: error, target: call.party.target)
    }
    // After the last tone.
    Task {
      try? await Task.sleep(nanoseconds: 350_000_000)
      guard current == nil else { return }
      rtcAudio.isAudioEnabled = false
      if ownsAudio { deactivateAudio() }
      releaseCategory()
    }
  }

  private func settled() {
    settling = max(0, settling - 1)
    if settling == 0 { SyncService.shared?.machineFleet?.holdForCall(nil) }
    releaseBackgroundIfDone()
  }

  /// The app went to the background. True: a call is running, and what it runs
  /// on must stay up until `onReleaseBackground`.
  func holdBackground() -> Bool {
    guard current != nil || settling > 0 else { return false }
    holdsBackground = true
    return true
  }

  /// The app is in front again, so there is nothing left to release.
  func returnedToFront() { holdsBackground = false }

  private func releaseBackgroundIfDone() {
    guard holdsBackground, current == nil, settling == 0 else { return }
    holdsBackground = false
    onReleaseBackground?()
  }

  /// Reports calls an earlier launch was closed in the middle of. Not during a
  /// call: that one's own report is still being written.
  func settleLeftovers() async {
    guard current == nil, !starting, settling == 0 else { return }
    await VoiceUsageLedger.settleLeftovers()
  }

  /// Ends a live call and waits, a few seconds at most, for its last reports:
  /// after the sign-out nothing can send them.
  func endBeforeSignOut() async {
    switchRequest = nil
    hangUp()
    let deadline = Date().addingTimeInterval(4)
    while settling > 0, Date() < deadline { try? await Task.sleep(nanoseconds: 100_000_000) }
  }

  /// The person signed out: the call and what this phone knows of calls belong to them.
  func accountLeft() {
    hangUp()
    switchRequest = nil
    problem = nil
    CalledChats.forget()
    VoicePreferencesStore.shared.reset()
    INInteraction.deleteAll(completion: nil)
  }

  // MARK: Contacts, Recents and Siri

  /// A tap on a row in Recents, on a contact card's call button, or in Siri.
  /// Goes through the link route, so the chat opens behind the call.
  func handle(_ activity: NSUserActivity) {
    guard !ClientUpdateGateStore.shared.isPhoneBlocked else { return }
    let contacts: [INPerson]?
    switch activity.interaction?.intent {
    case let intent as INStartCallIntent: contacts = intent.contacts
    default: contacts = nil
    }
    guard let value = contacts?.compactMap({ $0.personHandle?.value }).first(where: { VoiceCallAddress($0) != nil }),
          let address = VoiceCallAddress(value) else {
      problem = Problem(title: "Can't call that", message: "Open the chat in \(Brand.name) and call from there.", target: nil)
      return
    }
    Task {
      do {
        DeepLinkRouter.shared.handle(try await find(address).link)
      } catch {
        problem = Problem(title: "Can't call that", message: error.localizedDescription, target: nil)
      }
    }
  }

  private func find(_ address: VoiceCallAddress) async throws -> VoiceCallTarget {
    let store = BotsStore.shared
    func scout(_ suffix: String) -> VoiceCallTarget? {
      VoiceCallAddress.scoutId(idSuffix: suffix, in: store.bots.map(\.id)).map { .scout(botId: $0) }
    }
    switch address {
    case .chat(let suffix):
      if let id = CalledChats.find(idSuffix: suffix)?.sessionId ?? SyncService.shared?.knownChatId(voiceSuffix: suffix) {
        return .chat(sessionId: id)
      }
      throw VoiceBrainLink.Unreachable(message: "This phone doesn't know that chat anymore. Open it in \(Brand.name) and call from there.")
    case .scout(let suffix):
      if let known = scout(suffix) { return known }
      // A new scout is not on this phone yet.
      guard await isSignedIn() else { throw VoiceAccountClient.Refusal.signedOut }
      await store.reload()
      if let known = scout(suffix) { return known }
      guard store.loaded, store.lastError == nil else {
        throw VoiceBrainLink.Unreachable(message: "Couldn't reach your \(Brand.name) account. Check your network and try again.")
      }
      throw VoiceBrainLink.Unreachable(message: "That \(Brand.botNoun) isn't in your \(Brand.name) account anymore.")
    }
  }

  /// Tells iOS who was called, so the contact card, Siri and the share sheet
  /// can offer the same call.
  private func donate(_ party: Party) {
    let person = INPerson(
      personHandle: INPersonHandle(value: party.address, type: .emailAddress),
      nameComponents: nil, displayName: party.name, image: nil, contactIdentifier: nil, customIdentifier: party.address
    )
    let intent = INStartCallIntent(
      callRecordFilter: nil, callRecordToCallBack: nil, audioRoute: .unknown,
      destinationType: .normal, contacts: [person], callCapability: .audioCall
    )
    let interaction = INInteraction(intent: intent, response: nil)
    interaction.direction = .outgoing
    interaction.donate(completion: nil)
  }

  private func reportName(of call: ActiveCall) {
    let update = CXCallUpdate()
    update.remoteHandle = CXHandle(type: .emailAddress, value: call.party.address)
    update.localizedCallerName = call.party.name
    update.supportsHolding = false
    update.supportsGrouping = false
    update.supportsUngrouping = false
    update.supportsDTMF = false
    update.hasVideo = false
    provider.reportCall(with: call.id, updated: update)
  }

  // MARK: Sound

  private func configureAudio() {
    let configuration = RTCAudioSessionConfiguration.webRTC()
    configuration.category = AVAudioSession.Category.playAndRecord.rawValue
    configuration.mode = AVAudioSession.Mode.voiceChat.rawValue
    configuration.categoryOptions = [.allowBluetoothHFP]
    RTCAudioSessionConfiguration.setWebRTC(configuration)
    let audio = rtcAudio
    audio.lockForConfiguration()
    defer { audio.unlockForConfiguration() }
    do { try audio.setConfiguration(configuration) } catch {
      CrashReporting.capture(error, context: ["area": "voice_call", "op": "audio_configuration"])
    }
  }

  /// Without CallKit the app turns the audio on itself.
  private func activateAudio() {
    guard !audioIsActive else { return }
    let audio = rtcAudio
    audio.lockForConfiguration()
    do { try audio.setActive(true) } catch {
      CrashReporting.capture(error, context: ["area": "voice_call", "op": "audio_activation"])
    }
    audio.unlockForConfiguration()
    audio.isAudioEnabled = true
    audioIsActive = true
    ownsAudio = true
    applySpeakerIfBuiltIn(AVAudioSession.sharedInstance())
    readOutput()
  }

  /// Starts on speaker when no AirPods, Bluetooth, CarPlay or headset is connected.
  private func applySpeakerIfBuiltIn(_ session: AVAudioSession) {
    guard wantsSpeaker, current != nil, session.currentRoute.outputs.first?.portType == .builtInReceiver else { return }
    try? session.overrideOutputAudioPort(.speaker)
  }

  private func deactivateAudio() {
    guard audioIsActive else { return }
    audioIsActive = false
    ownsAudio = false
    let audio = rtcAudio
    audio.lockForConfiguration()
    try? audio.setActive(false)
    audio.unlockForConfiguration()
  }

  /// Gives the sound back to the rest of the app: in the call's own mode a
  /// video would play from the ear speaker.
  private func releaseCategory() {
    let session = AVAudioSession.sharedInstance()
    guard current == nil, !audioIsActive, session.mode == .voiceChat else { return }
    try? session.setCategory(.soloAmbient, mode: .default, options: [])
  }

  private func readOutput() {
    let session = AVAudioSession.sharedInstance()
    let next: Output
    if let port = session.currentRoute.outputs.first {
      switch port.portType {
      case .builtInReceiver: next = .receiver
      case .builtInSpeaker: next = .speaker
      default: next = .accessory(name: port.portName)
      }
    } else {
      next = .receiver
    }
    if next != output { output = next }
    let accessories = (session.availableInputs ?? []).contains { $0.portType != .builtInMic }
    if accessories != hasAccessories { hasAccessories = accessories }
    // The screen goes dark at the ear, as in the Phone app.
    let nearEar = current != nil && next == .receiver
    if UIDevice.current.isProximityMonitoringEnabled != nearEar { UIDevice.current.isProximityMonitoringEnabled = nearEar }
  }
}

extension VoiceCallCenter: CXProviderDelegate {
  // The delegate queue is the main one.
  nonisolated func provider(_ provider: CXProvider, perform action: CXStartCallAction) {
    MainActor.assumeIsolated {
      guard let call = current, call.id == action.callUUID else { return action.fail() }
      configureAudio()
      provider.reportOutgoingCall(with: call.id, startedConnectingAt: Date())
      action.fulfill()
      reportName(of: call)
      call.session.start()
      // iOS turns the audio on a moment later. When it doesn't, the call would be silent.
      Task {
        try? await Task.sleep(nanoseconds: 3_000_000_000)
        guard current?.id == call.id, !audioIsActive else { return }
        CrashReporting.breadcrumb("voice_call", message: "audio not activated by CallKit")
        activateAudio()
      }
    }
  }

  nonisolated func provider(_ provider: CXProvider, perform action: CXEndCallAction) {
    MainActor.assumeIsolated {
      if let call = current, call.id == action.callUUID {
        endedBySystem = true
        call.session.end(.user)
      }
      action.fulfill()
    }
  }

  nonisolated func provider(_ provider: CXProvider, perform action: CXSetMutedCallAction) {
    MainActor.assumeIsolated {
      guard let call = current, call.id == action.callUUID else { return action.fail() }
      call.session.setMuted(action.isMuted)
      action.fulfill()
    }
  }

  nonisolated func provider(_ provider: CXProvider, didActivate audioSession: AVAudioSession) {
    MainActor.assumeIsolated {
      rtcAudio.audioSessionDidActivate(audioSession)
      rtcAudio.isAudioEnabled = current != nil
      audioIsActive = true
      ownsAudio = false
      applySpeakerIfBuiltIn(audioSession)
      readOutput()
    }
  }

  nonisolated func provider(_ provider: CXProvider, didDeactivate audioSession: AVAudioSession) {
    MainActor.assumeIsolated {
      rtcAudio.audioSessionDidDeactivate(audioSession)
      rtcAudio.isAudioEnabled = false
      audioIsActive = false
      releaseCategory()
    }
  }

  nonisolated func providerDidReset(_ provider: CXProvider) {
    MainActor.assumeIsolated {
      if audioIsActive {
        rtcAudio.audioSessionDidDeactivate(AVAudioSession.sharedInstance())
      }
      rtcAudio.isAudioEnabled = false
      audioIsActive = false
      ownsAudio = false
      endedBySystem = true
      hangUp()
      releaseCategory()
    }
  }
}

extension VoiceCallTarget {
  /// The link that opens the chat and calls it (`docs/features/deeplinks`).
  var link: URL {
    switch self {
    case .scout(let botId):
      return URL(string: "daex://call/bot/\(ADEDeepLinkURLParsing.encodedPathSegment(botId))")!
    case .chat(let sessionId):
      return URL(string: "daex://call/session/\(ADEDeepLinkURLParsing.encodedPathSegment(sessionId))")!
    }
  }

  /// The same on the web, for a contact card: it opens the app where it is installed.
  var webLink: URL {
    switch self {
    case .scout(let botId):
      return URL(string: "https://\(ADEDeepLinkURLParsing.canonicalWebHost)/open?type=call&bot=\(ADEDeepLinkURLParsing.encodedPathSegment(botId))")!
    case .chat(let sessionId):
      return URL(string: "https://\(ADEDeepLinkURLParsing.canonicalWebHost)/open?type=call&session=\(ADEDeepLinkURLParsing.encodedPathSegment(sessionId))")!
    }
  }
}
