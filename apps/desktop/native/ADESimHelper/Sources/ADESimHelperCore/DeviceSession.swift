import Foundation
import CoreVideo
import CoreGraphics
import ImageIO
import UniformTypeIdentifiers

/// Everything ADE owns for ONE simulator: its capture engine, its HID client,
/// its stream server and its geometry.
///
/// One session per device, and nothing shared between them beyond the vendored
/// framework load. That is what lets a single helper process drive two booted
/// simulators at once: a stall on one device's encoder cannot reach the other's,
/// because they share no queue, no socket and no encoder state.
public actor DeviceSession {
    public let udid: String
    public private(set) var metrics: DeviceMetrics

    private let hid = HIDInjector()
    private var hidReady = false
    /// Foldable devices only (the iPhone Duo): CoreDevice input, and the panel
    /// capture and input follow. A yes is kept for the session; a no is asked
    /// again after `foldableRecheckInterval`, because CoreDevice can fail the
    /// question for a Duo that is still coming up, and that path (the legacy
    /// Indigo inner target) can abort `backboardd` on a Duo.
    private var foldable: FoldableInput?
    private var foldableCheckedAt: ContinuousClock.Instant?
    private static let foldableRecheckInterval: Duration = .seconds(10)
    private var activeScreenID: UInt32?
    /// Per-panel guest orientation (`portrait`, `landscape_left`, …) updated from
    /// CoreDevice posture events so each encoded frame carries its own exact panel rotation.
    private var displayOrientationsByScreen: [UInt32: String] = [:]
    /// Each panel's metrics, measured from its framebuffer while streaming or
    /// read once from `simctl io enumerate` for input without a stream.
    private var panelMetrics: [UInt32: DeviceMetrics] = [:]
    private var engine: CaptureEngine?
    /// Persistent headless IOSurface capture for fast `inputFrameHash` polling
    /// when no live video stream is running (avoids re-wiring IO ports every 16ms).
    private var stillCapture: FrameCapture?
    private struct StreamEndpoint {
        let generation: UInt64
        let server: FrameStreamServer
        var handle: CaptureEngine.VideoConsumerHandle
        var codec: H264Encoder.VideoCodec
        var scale: Double
        var maxLongEdge: Int?
        var bitrateKbps: Int?
        var parameterSetsAnnexB: Data?
        var codecString: String?
    }
    private var nextStreamGeneration: UInt64 = 0
    private var streams: [StreamProfile: StreamEndpoint] = [:]
    private var recording: RecordingSession?
    /// True when capture exists only because a recording asked for it, so
    /// `record-stop` can put the device back the way it found it.
    private var captureOwnedByRecording = false
    /// The person's finger on this device. A scripted gesture takes the glass
    /// from it for as long as it runs.
    private let livePlayer: LiveTouchPlayer?
    /// A `touch` or `multi-touch` that began and has not ended.
    private var scriptedFingerDown = false

    /// Lock-backed snapshot for zero-actor-hop live touch resolution so a finger
    /// touching down never waits behind 60 fps `handleEncoded` or posture reads.
    private struct FastTouchSnapshot: Sendable {
        var foldable: FoldableInput?
        var activeScreenID: UInt32?
        var panelMetrics: [UInt32: DeviceMetrics] = [:]
        var metrics: DeviceMetrics
    }
    private nonisolated let fastTouchLock = NSLock()
    private nonisolated(unsafe) var fastTouchSnapshot: FastTouchSnapshot

    init(udid: String, metrics: DeviceMetrics, livePlayer: LiveTouchPlayer?) {
        self.udid = udid
        self.metrics = metrics
        self.livePlayer = livePlayer
        self.fastTouchSnapshot = FastTouchSnapshot(metrics: metrics)
    }

    private func syncFastTouch() {
        let snapshot = FastTouchSnapshot(
            foldable: foldable,
            activeScreenID: activeScreenID,
            panelMetrics: panelMetrics,
            metrics: metrics
        )
        fastTouchLock.withLock { fastTouchSnapshot = snapshot }
    }

    private static func makeFoldableLiveTouchTarget(
        foldable: FoldableInput,
        screenID: UInt32,
        panel: DeviceMetrics
    ) -> LiveTouchTarget {
        LiveTouchTarget(
            pointWidth: panel.pointWidth,
            pointHeight: panel.pointHeight
        ) { phase, points, lifted, edge, timestamp in
            do {
                try await foldable.touch(
                    phase: phase,
                    screenID: screenID,
                    points: points,
                    edge: edge.rawValue,
                    timestamp: timestamp,
                    liftedPoints: lifted
                )
            } catch {
                fputs("[hid] Live touch \(phase.rawValue) failed: \(error)\n", stderr)
            }
        }
    }

    /// Synchronous, lock-only live touch target when foldable input & panel
    /// geometry are already warm. Returns nil on first touch or non-foldables.
    nonisolated func fastLiveTouchTarget(screenID requested: UInt32?) -> LiveTouchTarget? {
        let snap = fastTouchLock.withLock { fastTouchSnapshot }
        guard let foldable = snap.foldable else { return nil }
        let known = [DuoScreen.cover, DuoScreen.inner]
        let screenID = requested.flatMap { known.contains($0) || snap.panelMetrics[$0] != nil ? $0 : nil }
            ?? snap.activeScreenID
        guard let screenID else { return nil }
        let panel = snap.panelMetrics[screenID] ?? snap.metrics
        return Self.makeFoldableLiveTouchTarget(foldable: foldable, screenID: screenID, panel: panel)
    }

    public init(udid: String, metrics: DeviceMetrics) {
        self.init(udid: udid, metrics: metrics, livePlayer: nil)
    }

    /// Bring up HID lazily, and only once.
    ///
    /// `setup` dlsyms the Indigo entry points and resolves the SimDevice, which
    /// is wasted work for a session that only ever streams. Doing it on first
    /// input also means a device that cannot accept input still streams fine.
    private func ensureHID() async throws {
        guard !hidReady else { return }
        try await hid.setup(deviceUDID: udid)
        hidReady = true
    }

    // MARK: - Capture

    public struct StartedCapture: Sendable {
        public let url: String
        public let token: String
        public let metrics: DeviceMetrics
    }

    public func startCapture(
        fps: Int,
        scale: Double,
        bitrateKbps: Int? = nil,
        profile: StreamProfile = .local,
        codec requestedCodecName: String? = nil,
        maxLongEdge: Int? = nil
    ) async throws -> StartedCapture {
        let desiredCodec: H264Encoder.VideoCodec = requestedCodecName?.lowercased() == "hevc" ? .hevc : .h264

        if var existing = streams[profile], let engine {
            // Idempotent: a second `capture-start` for the same profile keeps its
            // server and connected readers alive. Bitrate updates apply live in
            // VideoToolbox without tearing down VTCompressionSession; only a
            // codec/geometry change swaps the consumer for this profile alone.
            let geometryChanged = (requestedCodecName != nil && existing.codec != desiredCodec)
                || (maxLongEdge != nil && existing.maxLongEdge != maxLongEdge)
                || (abs(existing.scale - scale) > 0.01 && scale < 1)
            if geometryChanged {
                let nextBitrate = bitrateKbps.map(Self.streamCap) ?? existing.bitrateKbps
                let nextCodec = requestedCodecName != nil ? desiredCodec : existing.codec
                let nextMaxEdge = maxLongEdge ?? existing.maxLongEdge
                let oldHandle = existing.handle
                nextStreamGeneration &+= 1
                let generation = nextStreamGeneration
                // Install the new generation BEFORE awaiting `oldHandle.stop()` so
                // any in-flight encoded frame from the retiring consumer is ignored.
                streams[profile] = StreamEndpoint(
                    generation: generation,
                    server: existing.server,
                    handle: oldHandle,
                    codec: nextCodec,
                    scale: scale,
                    maxLongEdge: nextMaxEdge,
                    bitrateKbps: nextBitrate,
                    parameterSetsAnnexB: nil,
                    codecString: nil
                )
                await oldHandle.stop()
                guard streams[profile]?.generation == generation else {
                    return StartedCapture(url: existing.server.url, token: existing.server.token, metrics: metrics)
                }
                let nextHandle = await makeConsumer(
                    engine: engine,
                    profile: profile,
                    generation: generation,
                    codec: nextCodec,
                    fps: fps,
                    scale: scale,
                    maxLongEdge: nextMaxEdge,
                    bitrateKbps: nextBitrate
                )
                if var current = streams[profile], current.generation == generation {
                    current.handle = nextHandle
                    streams[profile] = current
                } else {
                    await nextHandle.stop()
                }
            } else if let bitrateKbps {
                let cap = Self.streamCap(bitrateKbps)
                if cap != existing.bitrateKbps {
                    existing.bitrateKbps = cap
                    streams[profile] = existing
                    await existing.handle.setBitrateKbps(cap)
                }
            }
            return StartedCapture(url: existing.server.url, token: existing.server.token, metrics: metrics)
        }

        let initialCap = bitrateKbps.flatMap(Self.streamCap)
        let activeEngine: CaptureEngine
        if let existingEngine = engine {
            activeEngine = existingEngine
            captureOwnedByRecording = false
        } else {
            // Live video capture owns its own IOSurface wiring; drop any headless
            // stillCapture so we do not keep duplicate framebuffer descriptors open.
            await closeStillCapture()
            let newEngine = CaptureEngine(deviceUDID: udid)
            try await newEngine.start()
            self.engine = newEngine
            activeScreenID = nil
            syncFastTouch()
            activeEngine = newEngine
            // Pre-warm CoreDevice foldable HID capability and authoritative
            // active panel so the very first touch pays zero XPC/setup cost
            // and never targets a dark inactive panel.
            Task { [weak self] in
                guard let self, let foldable = await self.foldableInput() else { return }
                try? await foldable.setup()
                if await self.activeScreenID == nil {
                    await self.followLivePanel()
                }
            }
        }

        let path = profile == .remote ? "/ios-simulator-video-remote" : "/ios-simulator-video"
        let server = try FrameStreamServer(path: path)
        _ = try server.start()
        server.onReaderAttached = { [weak self] in
            guard let self else { return }
            Task { _ = await self.forceKeyframe(profile: profile) }
        }
        nextStreamGeneration &+= 1
        let generation = nextStreamGeneration
        let handle = await makeConsumer(
            engine: activeEngine,
            profile: profile,
            generation: generation,
            codec: desiredCodec,
            fps: fps,
            scale: scale,
            maxLongEdge: maxLongEdge,
            bitrateKbps: initialCap
        )
        streams[profile] = StreamEndpoint(
            generation: generation,
            server: server,
            handle: handle,
            codec: desiredCodec,
            scale: scale,
            maxLongEdge: maxLongEdge,
            bitrateKbps: initialCap,
            parameterSetsAnnexB: nil,
            codecString: nil
        )

        // The framebuffer is authoritative about pixels; CoreSimulator is
        // authoritative about points. Prefer the device type's answer and fall
        // back to the framebuffer only when it had none.
        let size = await activeEngine.screenSize
        if size.width > 0, size.height > 0, metrics.pointWidth <= 0 {
            metrics = DeviceMetrics.fromPixels(
                width: size.width,
                height: size.height,
                assumedScale: metrics.scale
            )
            syncFastTouch()
        }

        return StartedCapture(url: server.url, token: server.token, metrics: metrics)
    }

    /// Ask one (or all) active stream profile encoders to emit a keyframe immediately
    /// without destroying `VTCompressionSession` or disrupting other viewers.
    public func forceKeyframe(profile: StreamProfile? = nil) async -> Bool {
        if let profile {
            guard let endpoint = streams[profile] else { return false }
            await endpoint.handle.requestKeyframe()
            return true
        }
        guard !streams.isEmpty else { return false }
        for endpoint in streams.values {
            await endpoint.handle.requestKeyframe()
        }
        return true
    }

    /// 0 on the wire means "no cap": the encoder's own default.
    private static func streamCap(_ bitrateKbps: Int) -> Int? {
        bitrateKbps == 0 ? nil : bitrateKbps
    }

    private func makeConsumer(
        engine: CaptureEngine,
        profile: StreamProfile,
        generation: UInt64,
        codec: H264Encoder.VideoCodec,
        fps: Int,
        scale: Double,
        maxLongEdge: Int?,
        bitrateKbps: Int?
    ) async -> CaptureEngine.VideoConsumerHandle {
        await engine.addVideoConsumer(
            codec: codec,
            fps: fps,
            scale: scale,
            maxLongEdge: maxLongEdge,
            bitrateKbps: bitrateKbps,
            // A keyframe holds a slow link for as long as many small frames do.
            // A remote viewer gets one when it joins, when the panel changes and
            // when the relay asks, and none on a timer.
            periodicKeyframes: profile != .remote,
            onFrame: { [weak self] dimensions, encoded, frameScreenID in
                await self?.handleEncoded(
                    profile: profile,
                    generation: generation,
                    dimensions: dimensions,
                    encoded: encoded,
                    frameScreenID: frameScreenID
                )
            }
        )
    }

    private func handleEncoded(
        profile: StreamProfile,
        generation: UInt64,
        dimensions: Dimensions,
        encoded: H264Encoder.Encoded,
        frameScreenID: UInt32?
    ) {
        guard var endpoint = streams[profile], endpoint.generation == generation else { return }
        // The live panel measures itself if the switch to it could not.
        if let frameScreenID, frameScreenID == activeScreenID, foldable != nil, panelMetrics[frameScreenID] == nil {
            _ = measure(frameScreenID, as: dimensions)
        }

        if let paramSets = encoded.parameterSetsAnnexB, let codecStr = encoded.codecString {
            endpoint.parameterSetsAnnexB = paramSets
            endpoint.codecString = codecStr
            streams[profile] = endpoint
            // Report authoritative framebuffer metrics (not downscaled encode size)
            // so touch point mapping (`configPixels * ticketPoints / ticketPixels`)
            // stays exact at any encode scale. Only fall back to IOSurface
            // dimensions on foldables (whose panel framebuffers stay panel-native
            // and can switch before `applyActiveScreen` populates `panelMetrics`);
            // rigid iPhones rotate their IOSurface in landscape while keeping
            // fixed portrait touch coordinates in `metrics`.
            let panelSize: DeviceMetrics
            if let frameScreenID, let measured = panelMetrics[frameScreenID] {
                panelSize = measured
            } else if foldable != nil, dimensions.width > 0, dimensions.height > 0 {
                panelSize = DeviceMetrics.fromPixels(
                    width: dimensions.width,
                    height: dimensions.height,
                    assumedScale: metrics.scale
                )
            } else {
                panelSize = metrics
            }
            endpoint.server.setConfiguration(
                codec: codecStr,
                width: panelSize.pixelWidth,
                height: panelSize.pixelHeight
            )
        }

        let keyframe = encoded.kind == .keyframe
        guard var unit = AnnexB.fromAVCC(encoded.avcc) else { return }
        if keyframe, let paramSets = endpoint.parameterSetsAnnexB {
            // Prefix VPS/SPS/PPS inline to every keyframe so decoders configured
            // without a `description` (web + iOS) can always start or recover immediately.
            unit = paramSets + unit
        }

        // Stamp per-frame rotation + screenID atomically into header bytes 6..7.
        // Using the frame's own `frameScreenID` guarantees a frame from panel A
        // finishing in VideoToolbox never inherits panel B's orientation.
        let resolvedScreenID = frameScreenID ?? activeScreenID
        let orientation = resolvedScreenID.flatMap { displayOrientationsByScreen[$0] }
        let rotationTurns: UInt8?
        let wireScreenID: UInt8?
        if foldable != nil || resolvedScreenID != nil {
            let turns = Self.rotationTurns(
                orientation: orientation,
                width: dimensions.width,
                height: dimensions.height
            )
            rotationTurns = UInt8(turns & 0x03)
            wireScreenID = resolvedScreenID.map { UInt8(min($0, 255)) } ?? 0
        } else {
            rotationTurns = nil
            wireScreenID = nil
        }

        endpoint.server.broadcast(
            accessUnit: unit,
            keyframe: keyframe,
            rotationQuarterTurns: rotationTurns,
            screenID: wireScreenID
        )
    }

    /// Tear down one stream profile (or all when `profile == nil`), keeping the
    /// shared `CaptureEngine` alive while another profile or a recording still needs it.
    public func stopCaptureUnlessRecording(profile: StreamProfile? = nil) async -> Bool {
        if let profile {
            if let endpoint = streams.removeValue(forKey: profile) {
                await endpoint.handle.stop()
                endpoint.server.stop()
            }
            if !streams.isEmpty { return false }
            if recording != nil {
                captureOwnedByRecording = true
                return false
            }
            await stopCapture()
            return true
        }
        if recording != nil {
            captureOwnedByRecording = true
            let all = streams
            streams.removeAll()
            for endpoint in all.values {
                await endpoint.handle.stop()
                endpoint.server.stop()
            }
            return false
        }
        await stopCapture()
        return true
    }

    public func closeStillCapture() async {
        await stillCapture?.stop()
        stillCapture = nil
        lastScreenshotTurns = nil
        lastScreenshotScreenID = nil
        lastScreenshotOrientation = nil
    }

    public func stopCapture() async {
        let all = streams
        streams.removeAll()
        for endpoint in all.values {
            await endpoint.handle.stop()
            endpoint.server.stop()
        }
        await engine?.stop()
        engine = nil
        await closeStillCapture()
        // The next engine starts on the largest surface; forget the panel so
        // the next posture read applies it to that engine.
        activeScreenID = nil
        syncFastTouch()
    }

    public var isCapturing: Bool { engine != nil }

    public var readerCount: Int {
        streams.values.reduce(0) { $0 + $1.server.readerCount }
    }

    // MARK: - Recording

    /// Start writing an MP4 of this device.
    ///
    /// Starts capture if nothing else has: a recording must not depend on
    /// somebody having the live view open, because the agent case — drive the
    /// device headlessly, hand the user a video afterwards — has no viewer by
    /// definition.
    public func startRecording(
        path: String,
        overlays: Bool,
        fps: Int,
        accentColor: String?,
        idleCompression: Bool = true
    ) async throws {
        guard recording == nil else { throw SessionError.alreadyRecording }

        if engine == nil {
            _ = try await startCapture(fps: fps, scale: 1, bitrateKbps: nil)
            captureOwnedByRecording = true
            // The engine starts on the largest surface, which on a folded
            // foldable is the dark inner panel: every frame of the file would
            // be black, at a size nobody is looking at. The runtime starts
            // the posture watcher after this, so a fold mid-recording still
            // moves the capture with it.
            await followLivePanel()
        }
        guard let engine else { throw SessionError.notCapturing }

        let session = RecordingSession(
            path: path,
            fps: fps,
            overlays: overlays,
            accent: RecordingOverlay.parseColour(accentColor) ?? RecordingOverlay.defaultAccent,
            idleCompression: idleCompression
        )
        // Before `start`, which begins the pacer and the frame consumer: a
        // frame composited with the turn still at zero would be drawn sideways
        // and, worse, would fix the file's size for the whole recording.
        if await isFoldable() { await session.setScreenTurns(await readScreenTurns(nil)) }
        do {
            try await session.start(engine: engine)
        } catch {
            if captureOwnedByRecording {
                await stopCapture()
                captureOwnedByRecording = false
            }
            throw error
        }
        recording = session
    }

    public func stopRecording() async throws -> FinishedRecording {
        guard let session = recording else { throw SessionError.notRecording }
        recording = nil
        do {
            let finished = try await session.stop()
            await releaseRecordingCapture()
            return finished
        } catch {
            await releaseRecordingCapture()
            throw error
        }
    }

    /// Give back the capture the recording borrowed, unless a viewer arrived
    /// while it ran.
    private func releaseRecordingCapture() async {
        guard captureOwnedByRecording else { return }
        captureOwnedByRecording = false
        // A viewer may have attached while the recording ran; tearing capture
        // down under it would blank the live column for no reason.
        guard recording == nil, readerCount == 0 else { return }
        await stopCapture()
    }

    public var isRecording: Bool { recording != nil }

    /// Note a tap for the recording's overlay. Silently ignored when nothing is
    /// recording — ADE sends these alongside every injected input and should
    /// not have to track whether a recording is live.
    public func overlayTap(point: DevicePoint) async {
        // Normalised here, against the panel showing now: the recording holds
        // no metrics of its own, so a tap after a fold lands on the panel the
        // viewer is looking at rather than the one the recording started on.
        guard let recording else { return }
        await recording.noteTap(normalized: metrics.normalize(point))
    }

    public func overlayText(_ text: String) async {
        await recording?.noteText(text)
    }

    // MARK: - Foldables

    /// The CoreDevice input path, for a device with a hinge; nil for every other device.
    ///
    /// `forceRecheck` skips the "no" window for a caller that cannot live with
    /// a stale answer. It costs nothing for a device CoreDevice has already
    /// answered about — the bridge caches a successful yes or no and only the
    /// failed question is asked again.
    private func foldableInput(forceRecheck: Bool = false) async -> FoldableInput? {
        if let foldable { return foldable }
        let now = ContinuousClock.now
        if !forceRecheck, let checkedAt = foldableCheckedAt, now - checkedAt < Self.foldableRecheckInterval { return nil }
        foldableCheckedAt = now
        if await CoreDeviceBridge.shared.supportsHingeAngle(udid: udid) {
            foldable = FoldableInput(udid: udid)
            syncFastTouch()
        }
        return foldable
    }

    public func isFoldable() async -> Bool {
        await foldableInput() != nil
    }

    /// Point a capture that is not following the posture watcher yet at the
    /// panel CoreDevice reports active.
    ///
    /// A capture engine starts on the device's largest surface, which on a
    /// folded Duo is the dark inner panel, so anything that starts reading
    /// frames before the watcher is behind it — a screenshot right after a
    /// fold, a recording that starts its own capture — has to ask once.
    /// A no-op for a device with no hinge.
    private func followLivePanel() async {
        // A fresh hinge question, not the cached "no": CoreDevice can fail it
        // for a Duo that is still coming up, and a recording that accepts that
        // answer writes its whole file on the dark panel — the runtime's own
        // `isFoldable()` then skips the posture watcher too, so nothing later
        // in the recording puts it right.
        guard
            await foldableInput(forceRecheck: true) != nil,
            let live = await DevicePosture.displays(udid: udid).first(where: \.active)
        else { return }
        _ = await applyActiveScreen(live.screenID)
    }

    /// Tell a running recording how the live panel stands now.
    ///
    /// Separate from `applyActiveScreen` because the panel does not have to
    /// change for the answer to: a Duo turned in the hand reports a new
    /// orientation for the same screen, and a recording that kept the old turn
    /// would write the rest of the file on its side.
    public func refreshRecordingScreenTurns() async {
        guard let recording, await isFoldable() else { return }
        await recording.setScreenTurns(await readScreenTurns(nil))
    }

    /// Update per-panel guest orientations from CoreDevice posture reads so
    /// in-band frame headers stamp each panel's exact rotation at encode time.
    func updateDisplayPosture(displays: [DevicePosture.Display], readAt: ContinuousClock.Instant) {
        // Reads overlap; one that began earlier knows less.
        if let panelsReadAt, readAt < panelsReadAt { return }
        panelsReadAt = readAt
        // Newer than any hint a command left behind.
        hintedOrientation = nil
        hintedOrientationAt = nil
        for display in displays {
            if let orientation = display.orientation {
                displayOrientationsByScreen[display.screenID] = orientation
            }
        }
    }

    private var panelsReadAt: ContinuousClock.Instant?

    /// A watcher reports every fold and turn of this device from now on, so what
    /// the session knows about its panels stays true without asking.
    func followPosture() { postureFollowed = true }

    private var postureFollowed = false

    /// Record a panel's size, and make it the session's when it is the live one.
    /// Returns the metrics when the session's changed.
    private func measure(_ screenID: UInt32, as size: Dimensions) -> DeviceMetrics? {
        let measured = DeviceMetrics.fromPixels(width: size.width, height: size.height, assumedScale: metrics.scale)
        panelMetrics[screenID] = measured
        defer { syncFastTouch() }
        guard screenID == activeScreenID, measured != metrics else { return nil }
        metrics = measured
        return measured
    }

    /// The panel CoreDevice reports active: capture it, route input to it, and
    /// measure it. Returns the panel's metrics when they changed, else nil.
    public func applyActiveScreen(_ screenID: UInt32?) async -> DeviceMetrics? {
        guard let screenID, screenID != activeScreenID else { return nil }
        activeScreenID = screenID
        // Publish immediately before awaiting panel metrics so live touches
        // arriving right after a fold never target the previous panel.
        syncFastTouch()
        defer { syncFastTouch() }
        guard let engine else {
            if let known = panelMetrics[screenID] { metrics = known }
            return nil
        }
        // Both panels usually keep a surface, so the first look answers. A panel
        // that is only now lighting up gets half a second.
        var size = await engine.frameCapture.panelSize(screenID: screenID)
        let clock = ContinuousClock()
        let deadline = clock.now + .milliseconds(500)
        while size == nil, clock.now < deadline {
            try? await clock.sleep(for: .milliseconds(5))
            // Folded again meanwhile: the newer call owns the panel.
            guard activeScreenID == screenID else { return nil }
            size = await engine.frameCapture.panelSize(screenID: screenID)
        }
        guard activeScreenID == screenID else { return nil }
        let changed = size.flatMap { measure(screenID, as: $0) }
        if let size {
            // Before the switch, so the new panel's first keyframe already goes
            // out under its own configuration and no second one is needed.
            for endpoint in streams.values {
                guard let codecString = endpoint.codecString else { continue }
                endpoint.server.setConfiguration(codec: codecString, width: size.width, height: size.height)
            }
        }
        for endpoint in streams.values { await endpoint.handle.armKeyframe() }
        guard activeScreenID == screenID else { return nil }
        // Emits the new panel's frame at once.
        await engine.setPreferredScreen(screenID)
        return changed
    }

    /// Pre-seed panel metrics and active display from already-observed IOSurface
    /// dimensions + cached CoreDevice display info so headless input on a foldable
    /// never shells out to `xcrun simctl io enumerate` or duplicates display XPC.
    func hintActiveDisplay(screenID: UInt32?, orientation: String?, pixelWidth: Int?, pixelHeight: Int?) {
        if let screenID {
            activeScreenID = screenID
            if let pixelWidth, let pixelHeight, pixelWidth > 0, pixelHeight > 0 {
                let measured = DeviceMetrics.fromPixels(width: pixelWidth, height: pixelHeight, assumedScale: metrics.scale)
                panelMetrics[screenID] = measured
                if engine == nil { metrics = measured }
            }
        }
        if let orientation {
            hintedOrientation = orientation
            hintedOrientationAt = .now
            if let screenID { displayOrientationsByScreen[screenID] = orientation }
        }
        syncFastTouch()
    }

    private var hintedOrientation: String?
    private var hintedOrientationAt: ContinuousClock.Instant?

    private var hintIsFresh: Bool {
        hintedOrientationAt.map { ContinuousClock.now - $0 < .milliseconds(500) } ?? false
    }

    /**
     * Which panel a gesture is on, from what the session knows. Asks CoreDevice
     * only when nothing keeps that current: input without a stream (a caller
     * that only taps), where no watcher follows the device. Prefer the live
     * IOSurface's own dimensions (~2 ms) before falling back to `simctl io
     * enumerate`.
     */
    private func resolvePanelForInput() async -> [DevicePosture.Display]? {
        if let active = activeScreenID, panelMetrics[active] != nil, postureFollowed || hintIsFresh {
            if engine == nil, let measured = panelMetrics[active] { metrics = measured }
            return nil
        }
        if engine != nil, activeScreenID != nil { return nil }
        let displays = await readDisplays()
        guard let active = displays.first(where: \.active)?.screenID else { return displays }
        activeScreenID = active
        if panelMetrics[active] == nil {
            if let stamp = await currentFrameStamp(preferredScreenID: active), stamp.width > 0, stamp.height > 0 {
                panelMetrics[active] = DeviceMetrics.fromPixels(width: stamp.width, height: stamp.height, assumedScale: metrics.scale)
            } else {
                let udid = self.udid
                let sizes = await Task.detached { DevicePosture.panelPixelSizes(udid: udid) }.value
                for (screen, size) in sizes {
                    panelMetrics[screen] = DeviceMetrics.fromPixels(width: size.width, height: size.height, assumedScale: metrics.scale)
                }
            }
        }
        if engine == nil, let measured = panelMetrics[active] { metrics = measured }
        syncFastTouch()
        return displays
    }

    /// Ask CoreDevice about the panels, and keep a foldable's answer.
    private func readDisplays() async -> [DevicePosture.Display] {
        let readAt = ContinuousClock.now
        let displays = await DevicePosture.displays(udid: udid)
        if foldable != nil { updateDisplayPosture(displays: displays, readAt: readAt) }
        return displays
    }

    /// The live screen's picture, in quarter turns clockwise on its
    /// framebuffer (the pane's `appleScreenRotation`). Read when a
    /// screen-space gesture begins and kept until its end, so a turn or a fold
    /// mid-gesture cannot bend it.
    private var screenTurns = 0

    private func readScreenTurns(_ known: [DevicePosture.Display]?) async -> Int {
        // A frame that already arrives wide has been turned for us.
        if metrics.pointWidth > metrics.pointHeight { return 0 }
        let orientation: String?
        if let known {
            let live = known.first(where: \.active) ?? known.first(where: { $0.screenID == 1 })
            orientation = live?.orientation
        } else if hintIsFresh {
            orientation = hintedOrientation
        } else if postureFollowed, let active = activeScreenID, let followed = displayOrientationsByScreen[active] {
            orientation = followed
            // An app can turn its own picture with the phone still, which no
            // watcher reports. Learn it beside this gesture, for the next one.
            Task { _ = await readDisplays() }
        } else {
            let displays = await readDisplays()
            let live = displays.first(where: \.active) ?? displays.first(where: { $0.screenID == 1 })
            orientation = live?.orientation
        }
        switch orientation {
        case "landscape_left": return 1
        case "landscape_right": return 3
        case "portrait_upside_down": return 2
        default: return 0
        }
    }

    /// A point an agent measured on the picture iOS shows, onto the panel's
    /// framebuffer, which is what CoreDevice's digitizer reads. The inverse
    /// of the pane's turn (`appleViewToFrameFraction`), in points: a
    /// sideways picture is the frame's height wide.
    private func toFrame(_ point: DevicePoint) -> DevicePoint {
        guard point.space == .screen else { return point }
        let width = metrics.pointWidth
        let height = metrics.pointHeight
        switch screenTurns {
        case 1: return DevicePoint(x: point.y, y: height - point.x)
        case 2: return DevicePoint(x: width - point.x, y: height - point.y)
        case 3: return DevicePoint(x: width - point.y, y: point.x)
        default: return DevicePoint(x: point.x, y: point.y)
        }
    }

    /// What a gesture needs settled before its first point: a foldable's live
    /// panel (its size is the frame's) and, for screen-space input, how the
    /// picture sits. One display read serves both.
    private func beginGesture(screenSpace: Bool) async {
        let displays = await foldableInput() != nil ? await resolvePanelForInput() : nil
        if screenSpace { screenTurns = await readScreenTurns(displays) }
    }

    /// Onto the frame, settling the gesture at its begin.
    private func framePoints(_ phase: TouchPhase, _ points: [DevicePoint]) async -> [DevicePoint] {
        if phase == .begin { await beginGesture(screenSpace: points.contains(where: { $0.space == .screen })) }
        return points.map(toFrame)
    }

    private func foldableTouch(_ phase: TouchPhase, _ points: [DevicePoint]) async throws -> Bool {
        guard let foldable = await foldableInput() else { return false }
        try await foldable.touch(
            phase: phase,
            screenID: activeScreenID ?? DuoScreen.cover,
            points: points.map { metrics.normalize($0) }
        )
        return true
    }

    // MARK: - Input

    /// Where a live gesture goes, from what the session already knows: a finger
    /// that touches down does not wait for CoreDevice to describe the panels.
    func liveTouchTarget(screenID requested: UInt32?) async throws -> LiveTouchTarget {
        if let foldable = await foldableInput() {
            _ = await resolvePanelForInput()
            // The panel the person was looking at, unless there is no such panel.
            let known = [DuoScreen.cover, DuoScreen.inner]
            let screenID = requested.flatMap { known.contains($0) || panelMetrics[$0] != nil ? $0 : nil }
                ?? activeScreenID ?? DuoScreen.cover
            let panel = panelMetrics[screenID] ?? metrics
            syncFastTouch()
            return Self.makeFoldableLiveTouchTarget(foldable: foldable, screenID: screenID, panel: panel)
        }
        try await ensureHID()
        let (hid, metrics) = (hid, metrics)
        return LiveTouchTarget(
            pointWidth: metrics.pointWidth,
            pointHeight: metrics.pointHeight
        ) { phase, points, lifted, edge, _ in
            func send(_ phase: TouchPhase, _ points: [CGPoint]) async {
                if points.count > 1 {
                    await hid.sendMultiTouch(
                        type: phase.hidType,
                        x1: points[0].x, y1: points[0].y, x2: points[1].x, y2: points[1].y,
                        screenWidth: metrics.pixelWidth, screenHeight: metrics.pixelHeight
                    )
                } else if let point = points.first {
                    await hid.sendTouch(
                        type: phase.hidType, x: point.x, y: point.y,
                        screenWidth: metrics.pixelWidth, screenHeight: metrics.pixelHeight,
                        edge: edge.rawValue
                    )
                }
            }
            // This path has no way to lift one finger of two: the pair lifts and
            // the one that stays touches down again.
            if !lifted.isEmpty {
                await send(.end, points + lifted)
                if phase != .end { await send(.begin, points) }
            } else {
                await send(phase, points)
            }
        }
    }

    /// Run a scripted gesture with the live finger off the glass.
    private func withGlass<T>(_ body: () async throws -> T) async throws -> T {
        await livePlayer?.beginScript()
        do {
            let result = try await body()
            await livePlayer?.endScript()
            return result
        } catch {
            await livePlayer?.endScript()
            throw error
        }
    }

    /// The same for a gesture sent one phase at a time: the glass is taken at its
    /// begin and given back at its end, or when a phase fails.
    private func withGlass(_ phase: TouchPhase, _ body: () async throws -> Void) async throws {
        if phase == .begin, !scriptedFingerDown {
            scriptedFingerDown = true
            await livePlayer?.beginScript()
        }
        var failure: Error?
        do { try await body() } catch { failure = error }
        if phase == .end || failure != nil, scriptedFingerDown {
            scriptedFingerDown = false
            await livePlayer?.endScript()
        }
        if let failure { throw failure }
    }

    public func touch(phase: TouchPhase, point: DevicePoint) async throws {
        try await withGlass(phase) { try await sendScriptedTouch(phase: phase, point: point) }
    }

    private func sendScriptedTouch(phase: TouchPhase, point: DevicePoint) async throws {
        let point = await framePoints(phase, [point])[0]
        if try await foldableTouch(phase, [point]) { return }
        try await ensureHID()
        let normalized = metrics.normalize(point)
        await hid.sendTouch(
            type: phase.hidType,
            x: normalized.x,
            y: normalized.y,
            screenWidth: metrics.pixelWidth,
            screenHeight: metrics.pixelHeight
        )
    }

    public func multiTouch(phase: TouchPhase, first: DevicePoint, second: DevicePoint) async throws {
        try await withGlass(phase) { try await sendScriptedMultiTouch(phase: phase, first: first, second: second) }
    }

    private func sendScriptedMultiTouch(phase: TouchPhase, first: DevicePoint, second: DevicePoint) async throws {
        let points = await framePoints(phase, [first, second])
        let (first, second) = (points[0], points[1])
        if try await foldableTouch(phase, [first, second]) { return }
        try await ensureHID()
        let a = metrics.normalize(first)
        let b = metrics.normalize(second)
        await hid.sendMultiTouch(
            type: phase.hidType,
            x1: a.x, y1: a.y, x2: b.x, y2: b.y,
            screenWidth: metrics.pixelWidth,
            screenHeight: metrics.pixelHeight
        )
    }

    /// Single-IPC native paced swipe (60–120Hz stepping, crisp release velocity).
    public func swipe(start: DevicePoint, end: DevicePoint, durationMs: Int) async throws -> (dispatchMs: Int, droppedMoves: Int, pointCount: Int) {
        let scheduled = SwipePacer.planSwipe(start: start, end: end, durationMs: durationMs)
        return try await withGlass { try await runScheduledPath(scheduled, space: start.space) }
    }

    /// Bounded multi-point continuous touch path with guaranteed touch-up.
    public func touchPath(points: [TouchPathPoint], space: PointSpace, durationMs: Int?) async throws -> (dispatchMs: Int, droppedMoves: Int, pointCount: Int) {
        let scheduled = SwipePacer.schedulePath(points, durationMs: durationMs)
        return try await withGlass { try await runScheduledPath(scheduled, space: space) }
    }

    private func runScheduledPath(_ scheduled: [ScheduledTouchPoint], space: PointSpace) async throws -> (dispatchMs: Int, droppedMoves: Int, pointCount: Int) {
        guard !scheduled.isEmpty else { return (0, 0, 0) }
        await beginGesture(screenSpace: space == .screen)
        let frameScheduled = scheduled.map { waypoint -> ScheduledTouchPoint in
            let pt = toFrame(DevicePoint(x: waypoint.x, y: waypoint.y, space: space))
            return ScheduledTouchPoint(x: pt.x, y: pt.y, atMs: waypoint.atMs)
        }
        if await foldableInput() != nil {
            let clock = ContinuousClock()
            let started = clock.now
            var droppedMoves = 0
            let first = frameScheduled[0]
            var last = first
            _ = try await foldableTouch(.begin, [DevicePoint(x: first.x, y: first.y)])
            do {
                var index = 1
                while index < frameScheduled.count {
                    let elapsed = started.duration(to: clock.now)
                    let elapsedMs = Double(elapsed.components.seconds) * 1_000.0 + Double(elapsed.components.attoseconds) / 1e15
                    let (nextIndex, dropped) = SwipePacer.advanceIndex(from: index, waypoints: frameScheduled, elapsedMs: elapsedMs)
                    droppedMoves += dropped
                    index = nextIndex
                    let point = frameScheduled[index]
                    let waitMs = Double(point.atMs) - elapsedMs
                    if waitMs > 0.5 {
                        try? await Task.sleep(for: .milliseconds(Int(waitMs.rounded(.up))))
                    }
                    _ = try await foldableTouch(.move, [DevicePoint(x: point.x, y: point.y)])
                    last = point
                    index += 1
                }
            } catch {
                _ = try? await foldableTouch(.end, [DevicePoint(x: last.x, y: last.y)])
                throw error
            }
            _ = try await foldableTouch(.end, [DevicePoint(x: last.x, y: last.y)])
            let total = started.duration(to: clock.now)
            let dispatchMs = max(0, Int((Double(total.components.seconds) * 1_000.0 + Double(total.components.attoseconds) / 1e15).rounded()))
            return (dispatchMs, droppedMoves, frameScheduled.count)
        }
        try await ensureHID()
        let normalized = frameScheduled.map { waypoint -> ScheduledTouchPoint in
            let norm = metrics.normalize(DevicePoint(x: waypoint.x, y: waypoint.y))
            return ScheduledTouchPoint(x: norm.x, y: norm.y, atMs: waypoint.atMs)
        }
        let result = await hid.sendTouchPath(points: normalized)
        return (result.dispatchMs, result.droppedMoves, frameScheduled.count)
    }

    public func button(_ name: String) async throws {
        try await ensureHID()
        guard let button = SimButton.resolve(name) else {
            throw SessionError.unsupportedButton(name)
        }
        switch button {
        case let .named(value):
            await hid.sendButton(button: value, deviceUDID: udid)
        case let .hid(page, usage):
            await hid.sendButtonHID(page: page, usage: usage, phase: "press")
        }
    }

    public func key(phase: KeyPhase, usage: Int) async throws {
        if let foldable = await foldableInput() {
            try await foldable.key(usage: UInt32(usage), down: phase == .down)
            return
        }
        try await ensureHID()
        await hid.sendKey(type: phase.rawValue, usage: UInt32(usage))
    }

    /// Type a string as a key sequence.
    ///
    /// Reports the characters it could not map rather than dropping them
    /// silently: a caller that asked for an emoji needs to know it did not
    /// arrive, because the field it is typing into will look almost right.
    public func type(text: String, paceMs: Int = 0, clear: Bool = false) async throws -> [Character] {
        // The keyboard stack needs a brief inter-key gap so CoreDevice/Indigo
        // HID events don't outrun iOS's TextInput queue and drop tail chars.
        let foldable = await foldableInput()
        if foldable == nil {
            try await ensureHID()
        }
        let gapNs = UInt64(max(foldable != nil ? 22 : 12, paceMs)) * 1_000_000
        // Modifier keys (Shift/Cmd) over CoreDevice HID / Indigo need a brief
        // settle window around the modified keystroke so iOS applies Shift/Cmd
        // cleanly instead of dropping `@` or uppercase letters.
        let keyHoldNs: UInt64 = 6_000_000
        let modifierSettleNs: UInt64 = foldable != nil ? 10_000_000 : keyHoldNs
        let sendKey: (UInt32, Bool) async throws -> Void = { usage, down in
            if let foldable {
                try await foldable.key(usage: usage, down: down)
            } else {
                await self.hid.sendKey(type: down ? "down" : "up", usage: usage)
            }
        }
        let sendStroke: (UInt32, UInt32?) async throws -> Void = { usage, modifier in
            if let modifier {
                try await sendKey(modifier, true)
                do {
                    try? await Task.sleep(nanoseconds: modifierSettleNs)
                    try await sendKey(usage, true)
                    if foldable != nil {
                        try? await Task.sleep(nanoseconds: keyHoldNs)
                    }
                    try await sendKey(usage, false)
                    try? await Task.sleep(nanoseconds: modifierSettleNs)
                    try await sendKey(modifier, false)
                } catch {
                    try? await sendKey(modifier, false)
                    throw error
                }
            } else {
                try await sendKey(usage, true)
                if foldable != nil {
                    try? await Task.sleep(nanoseconds: keyHoldNs)
                }
                try await sendKey(usage, false)
            }
            // The simulator's keyboard stack drops keys delivered faster than
            // it processes them; a short gap is the difference between the
            // typed string and a truncated one.
            try? await Task.sleep(nanoseconds: gapNs)
        }
        if clear {
            try await sendStroke(KeyboardUsage.keyA, KeyboardUsage.leftGUI)
            try await sendStroke(KeyboardUsage.deleteOrBackspace, nil)
        }
        let (strokes, unsupported) = KeyboardUsage.usages(for: text)
        for stroke in strokes {
            try await sendStroke(stroke.usage, stroke.shifted ? KeyboardUsage.leftShift : nil)
        }
        return unsupported
    }

    public func scroll(deltaX: Double, deltaY: Double, anchor: DevicePoint?, space: PointSpace = .frame) async throws {
        try await withGlass { try await sendScroll(deltaX: deltaX, deltaY: deltaY, anchor: anchor, space: space) }
    }

    private func sendScroll(deltaX: Double, deltaY: Double, anchor: DevicePoint?, space: PointSpace) async throws {
        // A screen-space scroll is turned onto the frame first, its direction
        // included.
        var deltaX = deltaX
        var deltaY = deltaY
        var anchor = anchor
        await beginGesture(screenSpace: space == .screen)
        if space == .screen {
            anchor = anchor.map(toFrame)
            switch screenTurns {
            case 1: (deltaX, deltaY) = (deltaY, -deltaX)
            case 2: (deltaX, deltaY) = (-deltaX, -deltaY)
            case 3: (deltaX, deltaY) = (-deltaY, deltaX)
            default: break
            }
        }
        if await foldableInput() != nil {
            // CoreDevice's digitizer has no wheel: scroll is a short drag the
            // other way, clamped inside the safe content area so drags never
            // start or end inside the iOS status bar / Dynamic Island / Control
            // Center / Home Indicator.
            let minX = min(24.0, metrics.pointWidth * 0.1)
            let maxX = max(minX, metrics.pointWidth - 24.0)
            let minY = min(96.0, metrics.pointHeight * 0.2)
            let maxY = max(minY, metrics.pointHeight - 64.0)
            let clampX: (Double) -> Double = { min(max($0, minX), maxX) }
            let clampY: (Double) -> Double = { min(max($0, minY), maxY) }
            let defaultStartY: Double = deltaY > 0
                ? min(maxY, metrics.pointHeight * 0.72)
                : (deltaY < 0 ? max(minY, metrics.pointHeight * 0.28) : metrics.pointHeight / 2)
            let rawStart = anchor ?? DevicePoint(x: metrics.pointWidth / 2, y: defaultStartY)
            let start = DevicePoint(x: clampX(rawStart.x), y: clampY(rawStart.y))
            let end = DevicePoint(x: clampX(start.x - deltaX), y: clampY(start.y - deltaY))
            let steps = 8
            _ = try await foldableTouch(.begin, [start])
            for step in 1...steps {
                let t = Double(step) / Double(steps)
                try? await Task.sleep(nanoseconds: 16_000_000)
                _ = try await foldableTouch(.move, [DevicePoint(
                    x: start.x + (end.x - start.x) * t,
                    y: start.y + (end.y - start.y) * t
                )])
            }
            // Brief dwell before lifting the finger so iOS UIScrollView does not
            // fling with high inertial velocity and swallow the following tap.
            try? await Task.sleep(nanoseconds: 60_000_000)
            _ = try await foldableTouch(.end, [end])
            return
        }
        try await ensureHID()
        let normalized = anchor.map { metrics.normalize($0) }
        await hid.sendScroll(
            dx: deltaX,
            dy: deltaY,
            anchorX: normalized.map { Double($0.x) },
            anchorY: normalized.map { Double($0.y) },
            screenWidth: metrics.pixelWidth,
            screenHeight: metrics.pixelHeight
        )
    }

    public func orientation(_ value: Int) async throws -> Bool {
        try await ensureHID()
        return await hid.sendOrientation(orientation: UInt32(value))
    }

    // MARK: - Screenshot & Frame Stamps

    public struct ScreenshotCapture: Sendable {
        public let width: Int
        public let height: Int
        public let unchanged: Bool
        public let frameSeq: UInt64
        public let hash: Int
    }

    private func ensureStillCapture() -> FrameCapture {
        if let existing = stillCapture { return existing }
        let created = FrameCapture()
        stillCapture = created
        return created
    }

    /// Current IOSurface stamp (live stream if active, else persistent headless
    /// `stillCapture` — ~2 ms with seed-skip, zero IO port churn).
    func currentFrameStamp(preferredScreenID: UInt32? = nil) async -> FrameCapture.FrameStamp? {
        if let engine {
            return await engine.frameCapture.frameStamp()
        }
        let targetScreen = preferredScreenID ?? activeScreenID
        return await ensureStillCapture().stillStampPersistent(udid: udid, screenID: targetScreen)
    }

    func inputFrameHash(preferredScreenID: UInt32? = nil) async -> Int? {
        await currentFrameStamp(preferredScreenID: preferredScreenID)?.hash
    }

    func frameStamp(preferredScreenID: UInt32? = nil) async -> FrameCapture.FrameStamp? {
        await currentFrameStamp(preferredScreenID: preferredScreenID)
    }

    private var lastScreenshotTurns: Int?
    private var lastScreenshotScreenID: UInt32?
    private var lastScreenshotOrientation: String?

    /// Direct IOSurface screenshot with optional unchanged-frame short-circuit
    /// and in-memory CoreGraphics rotation so the output PNG is always interface-oriented.
    public func screenshot(
        path: String,
        ifUnchangedHash: Int? = nil,
        ifUnchangedSeq: UInt64? = nil,
        preferredScreenID: UInt32? = nil,
        orientation: String? = nil,
        rotationTurns: Int? = nil
    ) async throws -> ScreenshotCapture {
        if let preferredScreenID {
            activeScreenID = preferredScreenID
            syncFastTouch()
        } else if await isFoldable(), activeScreenID == nil {
            await followLivePanel()
        }
        let capture = engine?.frameCapture ?? ensureStillCapture()
        let normalizedOrientation = orientation?.replacingOccurrences(of: "-", with: "_") ?? ""
        let canReuseUnchanged = lastScreenshotScreenID == activeScreenID
            && lastScreenshotOrientation == normalizedOrientation
            && (rotationTurns == nil || lastScreenshotTurns == (((rotationTurns ?? 0) % 4) + 4) % 4)
        var result = try await capture.snapshotPersistent(
            udid: udid,
            screenID: activeScreenID,
            ifUnchangedHash: canReuseUnchanged ? ifUnchangedHash : nil,
            ifUnchangedSeq: canReuseUnchanged ? ifUnchangedSeq : nil
        )
        if case let .unchanged(stamp) = result {
            let computedTurns = rotationTurns.map { (($0 % 4) + 4) % 4 }
                ?? Self.rotationTurns(orientation: orientation, width: stamp.width, height: stamp.height)
            if lastScreenshotTurns == computedTurns {
                let outW = computedTurns % 2 == 1 ? stamp.height : stamp.width
                let outH = computedTurns % 2 == 1 ? stamp.width : stamp.height
                return ScreenshotCapture(
                    width: outW,
                    height: outH,
                    unchanged: true,
                    frameSeq: stamp.frameSeq,
                    hash: stamp.hash
                )
            }
            result = try await capture.snapshotPersistent(
                udid: udid,
                screenID: activeScreenID,
                ifUnchangedHash: nil,
                ifUnchangedSeq: nil
            )
        }
        guard case let .image(rawImage, stamp) = result else {
            throw SessionError.screenshotFailed("Unexpected unchanged snapshot without baseline.")
        }
        let turns = rotationTurns.map { (($0 % 4) + 4) % 4 }
            ?? Self.rotationTurns(orientation: orientation, width: rawImage.width, height: rawImage.height)
        let image = Self.rotateImage(rawImage, turns: turns) ?? rawImage
        let url = URL(fileURLWithPath: path)
        try FileManager.default.createDirectory(
            at: url.deletingLastPathComponent(),
            withIntermediateDirectories: true
        )
        guard let destination = CGImageDestinationCreateWithURL(
            url as CFURL, UTType.png.identifier as CFString, 1, nil
        ) else { throw SessionError.screenshotFailed("The screenshot path could not be opened for writing.") }
        CGImageDestinationAddImage(destination, image, nil)
        guard CGImageDestinationFinalize(destination) else {
            throw SessionError.screenshotFailed("The screenshot could not be written.")
        }
        lastScreenshotTurns = turns
        lastScreenshotScreenID = activeScreenID
        lastScreenshotOrientation = normalizedOrientation
        return ScreenshotCapture(
            width: image.width,
            height: image.height,
            unchanged: false,
            frameSeq: stamp.frameSeq,
            hash: stamp.hash
        )
    }

    static func rotationTurns(orientation: String?, width: Int, height: Int) -> Int {
        // A framebuffer that already arrives wide has been turned for us.
        if width > height { return 0 }
        switch orientation?.replacingOccurrences(of: "-", with: "_") {
        case "landscape_left": return 1
        case "landscape_right": return 3
        case "portrait_upside_down": return 2
        default: return 0
        }
    }

    /// Rotate a framebuffer CGImage clockwise by `turns` quarter-turns (0–3)
    /// to match interface orientation (`RecordingSession`'s exact transform).
    private static func rotateImage(_ image: CGImage, turns: Int) -> CGImage? {
        let normalized = ((turns % 4) + 4) % 4
        guard normalized != 0 else { return image }
        let outWidth = normalized % 2 == 1 ? image.height : image.width
        let outHeight = normalized % 2 == 1 ? image.width : image.height
        let bitmapInfo = CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue
        let preferredSpace = image.colorSpace ?? CGColorSpaceCreateDeviceRGB()
        let ctx = CGContext(
            data: nil,
            width: outWidth,
            height: outHeight,
            bitsPerComponent: 8,
            bytesPerRow: 0,
            space: preferredSpace,
            bitmapInfo: bitmapInfo
        ) ?? CGContext(
            data: nil,
            width: outWidth,
            height: outHeight,
            bitsPerComponent: 8,
            bytesPerRow: 0,
            space: CGColorSpaceCreateDeviceRGB(),
            bitmapInfo: bitmapInfo
        )
        guard let ctx else { return nil }
        ctx.translateBy(x: CGFloat(outWidth) / 2, y: CGFloat(outHeight) / 2)
        ctx.rotate(by: -Double(normalized) * .pi / 2)
        ctx.draw(image, in: CGRect(
            x: -CGFloat(image.width) / 2,
            y: -CGFloat(image.height) / 2,
            width: CGFloat(image.width),
            height: CGFloat(image.height)
        ))
        return ctx.makeImage()
    }

    public enum SessionError: Error, LocalizedError {
        case notCapturing
        case unsupportedButton(String)
        case screenshotFailed(String)
        case alreadyRecording
        case notRecording

        public var errorDescription: String? {
            switch self {
            case .alreadyRecording:
                return "This device is already recording."
            case .notRecording:
                return "This device is not recording."
            case .notCapturing:
                return "Start capture on this device before taking a screenshot."
            case let .unsupportedButton(name):
                return "`\(name)` is not a button this helper can press."
            case let .screenshotFailed(message):
                return message
            }
        }
    }
}
