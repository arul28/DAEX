import Foundation

/// Routes NDJSON commands to per-device sessions.
///
/// This is the replacement for upstream's `sim-module.swift`. Upstream binds the
/// same capture and HID code into the Node process as an N-API addon; ADE runs
/// it as a child process instead, so that a crash inside CoreSimulator (which is
/// reached through KVC and `objc_msgSend`, against private frameworks, on an OS
/// that moves them between releases) kills a helper ADE restarts rather than the
/// Electron main process.
public actor SimHelperRuntime {
    private var sessions: [String: DeviceSession] = [:]
    private struct CachedTree {
        let hash: Int
        let surface: UInt32
        let width: Int
        let height: Int
        let screenID: UInt32?
        let orientation: String?
        let query: [String: String]?
        let payload: [String: Any]
        let captured = ContinuousClock.now
    }
    private var trees: [String: CachedTree] = [:]
    private struct CachedDisplayContext {
        let isFoldable: Bool
        let displays: [DevicePosture.Display]
        let captured: ContinuousClock.Instant
    }
    private var displayContexts: [String: CachedDisplayContext] = [:]
    private static let displayContextTTL: Duration = .milliseconds(500)
    private static let treeCacheTTL: Duration = .milliseconds(1500)
    private let postureWatchers = DevicePostureWatchers()
    private let emit: @Sendable (SimHelperEvent) -> Void
    /// How a new session learns its device's geometry. Injected so a test can
    /// build sessions without CoreSimulator; production always asks it.
    private let metricsLookup: @Sendable (String) -> DeviceMetrics?

    public init(
        emit: @escaping @Sendable (SimHelperEvent) -> Void,
        metricsLookup: @escaping @Sendable (String) -> DeviceMetrics? = { SimDeviceLookup.metrics(udid: $0) }
    ) {
        self.emit = emit
        self.metricsLookup = metricsLookup
    }

    /// Handle one line. Returns false when the helper should exit.
    public func handle(line: String) async -> Bool {
        await handle(SimHelperCommandParser.parse(line: line))
    }

    public func handle(_ parsed: Result<SimHelperCommand, SimHelperParseFailure>) async -> Bool {
        switch parsed {
        case let .failure(failure):
            switch failure {
            case .unusable:
                // Nothing to correlate a reply to, so there is nobody to tell.
                break
            case let .invalid(id, message):
                emit(.error(id: id, code: "invalid-command", message: message))
            case let .unknownCommand(id, type):
                emit(.error(id: id, code: "unknown-command", message: "This helper does not implement `\(type)`."))
            }
            return true
        case let .success(command):
            if case let .quit(id) = command {
                await shutdown()
                emit(.ok(id: id, payload: [:]))
                return false
            }
            await run(command)
            return true
        }
    }

    /// Follow a foldable's pose: the session's capture and input track the
    /// active panel, and ADE hears every change (with the panel's new size when
    /// it changed) as `posture-changed`. A no-op for a device with no hinge.
    private func watchPosture(udid: String) async -> Bool {
        let session = sessions[udid]
        let started = await postureWatchers.start(udid: udid) { [weak self] state in
            guard let self else { return }
            Task { await self.postureChanged(udid: udid, state: state) }
        }
        // Always apply the current pose, also when the watcher already ran: a
        // capture that restarted (the last viewer left and one came back) has
        // a fresh engine that knows nothing about the active panel.
        if started, session != nil {
            await postureChanged(udid: udid, state: await DevicePosture.read(udid: udid))
        }
        return started
    }

    /// A Duo can answer "no hinge" while CoreDevice is still coming up, so a
    /// capture started then never began watching. The first posture command
    /// that finds a hinge on a streaming device starts the watch (a watch
    /// already running is left as it is).
    private func watchPostureIfStreaming(udid: String) async {
        guard sessions[udid] != nil, !(await postureWatchers.isWatching(udid: udid)) else { return }
        _ = await watchPosture(udid: udid)
    }

    private func postureChanged(udid: String, state: DevicePosture.State) async {
        displayContexts[udid] = CachedDisplayContext(
            isFoldable: state.supported,
            displays: state.displays,
            captured: .now
        )
        trees[udid] = nil
        var payload = state.payload
        if let session = sessions[udid] {
            _ = await session.applyActiveScreen(state.activeScreenID)
            // After the panel, the turn: a recording follows both, and a
            // device turned without folding changes only the second.
            await session.refreshRecordingScreenTurns()
            let metrics = await session.metrics
            payload["pointWidth"] = metrics.pointWidth
            payload["pointHeight"] = metrics.pointHeight
            payload["pixelWidth"] = metrics.pixelWidth
            payload["pixelHeight"] = metrics.pixelHeight
        }
        emit(.postureChanged(udid: udid, state: payload))
    }

    public func shutdown() async {
        await postureWatchers.stopAll()
        let all = Array(sessions.values)
        sessions.removeAll()
        for session in all {
            await tearDown(session, announceCapture: false)
        }
    }

    /// Drop everything held for one device, so the next command builds a
    /// fresh session. Returns false when there was nothing to drop.
    ///
    /// Why this exists: a session's HID client (`HIDInjector.setup`, done once
    /// per session) and its capture engine are bound to the boot they were
    /// built against. Proven live on 2026-09-23: a lane simulator was powered
    /// off and booted again under a helper that stayed up, and every tap after
    /// the reboot answered `ok` in ~11 ms while the screen never changed.
    /// Killing only the helper made the same taps land at once. ADE sends
    /// `device-reset` before it powers a device off and after it boots one,
    /// which is the same cure without taking every other device's stream down.
    public func resetDevice(_ udid: String) async -> Bool {
        // CoreDevice's capability handles (the Duo's digitizer and keyboard
        // services) belong to one boot too; the next session must look them up
        // again rather than reuse a dead boot's.
        await CoreDeviceBridge.shared.resetForNewCapture(udid: udid)
        // A new boot numbers its windows anew.
        WindowPlacement.forget(udid: udid)
        trees[udid] = nil
        displayContexts[udid] = nil
        // Removed before the teardown awaits, so anything that reaches the
        // actor in between gets a new session rather than the dying one.
        guard let session = sessions.removeValue(forKey: udid) else { return false }
        await tearDown(session, announceCapture: true)
        return true
    }

    /// Whether a session exists for this device. For tests and diagnostics.
    public func hasSession(for udid: String) -> Bool {
        sessions[udid] != nil
    }

    /// Finish a session's recording and stop its capture.
    ///
    /// `announceCapture` is false only on process shutdown, where the pipe is
    /// closing and ADE's own supervisor is what reports the stream gone.
    private func tearDown(_ session: DeviceSession, announceCapture: Bool) async {
        // Finish the MP4 before dropping the device: an abandoned
        // AVAssetWriter leaves an unplayable file, which is worse than no
        // file because ADE has already told the user a recording exists.
        if await session.isRecording {
            if let finished = try? await session.stopRecording() {
                emit(.recordStopped(udid: session.udid, finished: finished))
            }
        }
        let wasCapturing = await session.isCapturing
        await session.stopCapture()
        await session.closeStillCapture()
        // Said out loud so a lane still streaming this device stops showing a
        // live view whose socket just closed.
        if announceCapture, wasCapturing {
            emit(.captureStopped(udid: session.udid, reason: "device-reset"))
        }
        // The HID client goes with the session: nothing else holds the
        // `DeviceSession`, and its `HIDInjector` is only reachable through it.
    }

    // MARK: - private

    /// Get or create the session for a device.
    ///
    /// Creating one is cheap (no capture, no HID setup — both are lazy), so
    /// there is no reason to make `capture-start` a precondition for input. A
    /// caller that only wants to tap should not have to stream.
    private func session(for udid: String) throws -> DeviceSession {
        if let existing = sessions[udid] { return existing }
        guard let metrics = metricsLookup(udid) else {
            throw RuntimeError.unknownDevice(udid)
        }
        let session = DeviceSession(udid: udid, metrics: metrics)
        sessions[udid] = session
        return session
    }

    private func run(_ command: SimHelperCommand) async {
        let id = command.id
        do {
            switch command {
            case .listDevices:
                emit(.ok(id: id, payload: ["devices": SimDeviceLookup.list().map(\.payload)]))

            case let .captureStart(_, udid, fps, scale, bitrateKbps):
                displayContexts[udid] = nil
                let session = try session(for: udid)
                let started = try await session.startCapture(fps: fps, scale: scale, bitrateKbps: bitrateKbps)
                // A foldable streams its active panel, so pick it before the
                // first metrics go out and keep following it after.
                if await session.isFoldable() { _ = await watchPosture(udid: udid) }
                let metrics = await session.metrics
                emit(.captureStarted(
                    id: id,
                    udid: udid,
                    url: started.url,
                    token: started.token,
                    pointWidth: metrics.pointWidth,
                    pointHeight: metrics.pointHeight,
                    pixelWidth: metrics.pixelWidth,
                    pixelHeight: metrics.pixelHeight,
                    scale: metrics.scale
                ))

            case let .captureStop(_, udid):
                trees[udid] = nil
                var stopped = true
                if let session = sessions[udid] {
                    stopped = await session.stopCaptureUnlessRecording()
                }
                emit(.ok(id: id, payload: ["stopped": stopped]))
                if stopped {
                    emit(.captureStopped(udid: udid, reason: "requested"))
                }

            case let .touch(_, udid, phase, point):
                if phase == .end { trees[udid] = nil }
                try await session(for: udid).touch(phase: phase, point: point)
                emit(.ok(id: id, payload: [:]))

            case let .multiTouch(_, udid, phase, first, second):
                if phase == .end { trees[udid] = nil }
                try await session(for: udid).multiTouch(phase: phase, first: first, second: second)
                emit(.ok(id: id, payload: [:]))

            case let .swipe(_, udid, start, end, durationMs, checkEffect):
                trees[udid] = nil
                let session = try session(for: udid)
                let beforeStamp = await prepareInputSession(session, udid: udid, needStamp: checkEffect)
                let result = try await session.swipe(start: start, end: end, durationMs: durationMs)
                var payload: [String: Any] = [
                    "swiped": true,
                    "points": result.pointCount,
                    "dispatchMs": result.dispatchMs,
                    "droppedMoves": result.droppedMoves,
                ]
                if let before = beforeStamp?.hash {
                    let effect = await pollEffect(
                        session: session,
                        before: before,
                        budgetMs: InputEffectPoller.defaultBudgetMs,
                        settleMs: InputEffectPoller.defaultSwipeSettleMs,
                        adaptiveSettleMs: InputEffectPoller.defaultAdaptiveSwipeMinSettleMs
                    )
                    payload["changed"] = effect.changed
                    payload["elapsedMs"] = effect.elapsedMs
                }
                emit(.ok(id: id, payload: payload))

            case let .touchPath(_, udid, points, space, durationMs, checkEffect):
                trees[udid] = nil
                let session = try session(for: udid)
                let beforeStamp = await prepareInputSession(session, udid: udid, needStamp: checkEffect)
                let result = try await session.touchPath(points: points, space: space, durationMs: durationMs)
                var payload: [String: Any] = [
                    "points": result.pointCount,
                    "dispatchMs": result.dispatchMs,
                    "droppedMoves": result.droppedMoves,
                ]
                if let before = beforeStamp?.hash {
                    let effect = await pollEffect(
                        session: session,
                        before: before,
                        budgetMs: InputEffectPoller.defaultBudgetMs,
                        settleMs: InputEffectPoller.defaultSwipeSettleMs,
                        adaptiveSettleMs: InputEffectPoller.defaultAdaptiveSwipeMinSettleMs
                    )
                    payload["changed"] = effect.changed
                    payload["elapsedMs"] = effect.elapsedMs
                }
                emit(.ok(id: id, payload: payload))

            case let .button(_, udid, name):
                trees[udid] = nil
                try await session(for: udid).button(name)
                emit(.ok(id: id, payload: [:]))

            case let .key(_, udid, phase, usage):
                if phase == .up { trees[udid] = nil }
                try await session(for: udid).key(phase: phase, usage: usage)
                emit(.ok(id: id, payload: [:]))

            case let .type(_, udid, text, paceMs):
                trees[udid] = nil
                let unsupported = try await session(for: udid).type(text: text, paceMs: paceMs)
                emit(.ok(id: id, payload: [
                    "typed": text.count - unsupported.count,
                    "unsupported": unsupported.map(String.init),
                ]))

            case let .scroll(_, udid, deltaX, deltaY, anchor, space, checkEffect):
                trees[udid] = nil
                let session = try session(for: udid)
                let beforeStamp = await prepareInputSession(session, udid: udid, needStamp: checkEffect)
                try await session.scroll(deltaX: deltaX, deltaY: deltaY, anchor: anchor, space: space)
                var payload: [String: Any] = ["scrolled": true]
                if let before = beforeStamp?.hash {
                    let effect = await pollEffect(
                        session: session,
                        before: before,
                        budgetMs: InputEffectPoller.defaultBudgetMs,
                        settleMs: InputEffectPoller.defaultSwipeSettleMs,
                        adaptiveSettleMs: InputEffectPoller.defaultAdaptiveSwipeMinSettleMs
                    )
                    payload["changed"] = effect.changed
                    payload["elapsedMs"] = effect.elapsedMs
                }
                emit(.ok(id: id, payload: payload))

            case let .orientation(_, udid, value):
                trees[udid] = nil
                displayContexts[udid] = nil
                // A foldable turns through CoreDevice; everything else keeps
                // the GSEvent path.
                let applied: Bool
                // The session caches the answer, a "no" included.
                if try await session(for: udid).isFoldable() {
                    applied = await DevicePosture.setOrientation(udid: udid, value: value)
                    if applied { await watchPostureIfStreaming(udid: udid) }
                } else {
                    applied = try await session(for: udid).orientation(value)
                }
                // Reported rather than thrown: the GSEvent path needs
                // Simulator.app running, and "the device did not rotate" is a
                // state ADE should show, not an error it should retry.
                emit(.ok(id: id, payload: ["applied": applied]))

            case let .posture(_, udid, pose, angle):
                trees[udid] = nil
                displayContexts[udid] = nil
                let applied = await DevicePosture.apply(udid: udid, pose: pose, angle: angle)
                // Reported, not thrown: "this device has no hinge" is a state.
                emit(.ok(id: id, payload: ["applied": applied]))
                if applied { await watchPostureIfStreaming(udid: udid) }

            case let .postureGet(_, udid):
                let state = await DevicePosture.read(udid: udid)
                displayContexts[udid] = CachedDisplayContext(
                    isFoldable: state.supported,
                    displays: state.displays,
                    captured: .now
                )
                emit(.ok(id: id, payload: state.payload))
                if state.supported { await watchPostureIfStreaming(udid: udid) }

            case let .inputFrame(_, udid, before, timeoutMs, settleMs):
                let session = try session(for: udid)
                var payload: [String: Any] = [:]
                if let before, let beforeInt = Int(before) {
                    let effect = await pollEffect(
                        session: session,
                        before: beforeInt,
                        budgetMs: timeoutMs ?? InputEffectPoller.defaultBudgetMs,
                        settleMs: settleMs ?? 0
                    )
                    if let finalHash = effect.finalHash {
                        payload["hash"] = String(finalHash)
                        payload["changed"] = effect.changed
                        payload["elapsedMs"] = effect.elapsedMs
                    }
                } else if let stamp = await session.currentFrameStamp() {
                    payload["hash"] = String(stamp.hash)
                    payload["frameSeq"] = stamp.frameSeq
                }
                emit(.ok(id: id, payload: payload))

            case let .tap(_, udid, point, checkEffect):
                trees[udid] = nil
                let session = try session(for: udid)
                let beforeStamp = await prepareInputSession(session, udid: udid, needStamp: checkEffect)
                try await session.touch(phase: .begin, point: point)
                try await session.touch(phase: .end, point: point)
                var payload: [String: Any] = ["tapped": true]
                if let before = beforeStamp?.hash {
                    let effect = await pollEffect(
                        session: session,
                        before: before,
                        budgetMs: InputEffectPoller.defaultBudgetMs,
                        settleMs: 0,
                        adaptiveSettleMs: InputEffectPoller.defaultTapMinSettleMs,
                        allowActiveTransitionExit: true
                    )
                    payload["changed"] = effect.changed
                    payload["elapsedMs"] = effect.elapsedMs
                    if let finalHash = effect.finalHash { payload["hash"] = String(finalHash) }
                }
                if let stamp = await session.currentFrameStamp() {
                    payload["frameSeq"] = stamp.frameSeq
                }
                emit(.ok(id: id, payload: payload))

            case let .checkedTap(_, udid, point):
                trees[udid] = nil
                let session = try session(for: udid)
                let beforeStamp = await prepareInputSession(session, udid: udid, needStamp: true)
                try await session.touch(phase: .begin, point: point)
                try await session.touch(phase: .end, point: point)
                // Adaptive early-exit settle: exits as soon as 2 consecutive
                // post-change frames stabilize (~50–100 ms for snappy taps) or
                // 3 distinct post-change frames confirm an active push animation,
                // while still allowing up to 400 ms for delayed transitions.
                var payload: [String: Any] = ["tapped": true]
                if let before = beforeStamp?.hash {
                    let effect = await pollEffect(
                        session: session,
                        before: before,
                        budgetMs: InputEffectPoller.defaultBudgetMs,
                        settleMs: 0,
                        adaptiveSettleMs: InputEffectPoller.defaultTapMinSettleMs,
                        allowActiveTransitionExit: true
                    )
                    payload["changed"] = effect.changed
                    payload["elapsedMs"] = effect.elapsedMs
                    if let finalHash = effect.finalHash { payload["hash"] = String(finalHash) }
                }
                if let stamp = await session.currentFrameStamp() {
                    payload["frameSeq"] = stamp.frameSeq
                }
                emit(.ok(id: id, payload: payload))

            case let .settle(_, udid, quietMs, timeoutMs, waitForChange):
                let session = try session(for: udid)
                let ctx = await displayContext(udid: udid)
                let activeScreenID = ctx.isFoldable ? ctx.displays.first(where: \.active)?.screenID : nil
                let clock = ContinuousClock()
                let origin = clock.now
                let result = await FrameSettler.waitForSettle(
                    quietMs: quietMs,
                    timeoutMs: timeoutMs,
                    waitForChange: waitForChange,
                    pollIntervalMs: FrameSettler.defaultPollIntervalMs,
                    nowMs: {
                        let d = origin.duration(to: clock.now)
                        return Double(d.components.seconds) * 1_000.0 + Double(d.components.attoseconds) / 1e15
                    },
                    sleepMs: { ms in
                        try await Task.sleep(for: .milliseconds(ms))
                    },
                    readStamp: {
                        guard let stamp = await session.currentFrameStamp(preferredScreenID: activeScreenID) else { return nil }
                        return FrameStampSample(hash: stamp.hash, frameSeq: stamp.frameSeq)
                    }
                )
                var payload: [String: Any] = [
                    "settled": result.settled,
                    "changed": result.changed,
                    "elapsedMs": result.elapsedMs,
                    "changes": result.changes,
                    "quietMs": result.quietMs,
                ]
                if let hash = result.hash { payload["hash"] = String(hash) }
                if let seq = result.frameSeq { payload["frameSeq"] = seq }
                emit(.ok(id: id, payload: payload))

            case let .watchFrame(_, udid, sinceHash, sinceSeq, timeoutMs, settleMs):
                let session = try session(for: udid)
                let ctx = await displayContext(udid: udid)
                let activeScreenID = ctx.isFoldable ? ctx.displays.first(where: \.active)?.screenID : nil
                let clock = ContinuousClock()
                let origin = clock.now
                let result = await FrameSettler.waitForChange(
                    sinceHash: sinceHash,
                    sinceSeq: sinceSeq,
                    timeoutMs: timeoutMs,
                    settleMs: settleMs,
                    pollIntervalMs: FrameSettler.defaultPollIntervalMs,
                    nowMs: {
                        let d = origin.duration(to: clock.now)
                        return Double(d.components.seconds) * 1_000.0 + Double(d.components.attoseconds) / 1e15
                    },
                    sleepMs: { ms in
                        try await Task.sleep(for: .milliseconds(ms))
                    },
                    readStamp: {
                        guard let stamp = await session.currentFrameStamp(preferredScreenID: activeScreenID) else { return nil }
                        return FrameStampSample(hash: stamp.hash, frameSeq: stamp.frameSeq)
                    }
                )
                var payload: [String: Any] = [
                    "changed": result.changed,
                    "settled": result.settled,
                    "elapsedMs": result.elapsedMs,
                ]
                if let hash = result.hash { payload["hash"] = String(hash) }
                if let seq = result.frameSeq { payload["frameSeq"] = seq }
                emit(.ok(id: id, payload: payload))

            case let .axDescribe(_, udid), let .axFind(_, udid, _):
                let query: [String: String]?
                if case let .axFind(_, _, criteria) = command { query = criteria } else { query = nil }
                let ctx = await displayContext(udid: udid)
                let display = Self.accessibilityDisplay(from: ctx)
                let activeScreenID = ctx.isFoldable ? display.id : nil
                // Read persistent IOSurface stamp (works both with live stream AND headless!)
                // before doing the AX tree walk, so repeated reads on unchanged pixels
                // return in ~2–4 ms on BOTH rigid and foldable devices.
                let activeSession = try? session(for: udid)
                let stamp = await activeSession?.currentFrameStamp(preferredScreenID: activeScreenID)
                if let stamp, let cached = trees[udid],
                   cached.hash == stamp.hash,
                   cached.surface == stamp.surface,
                   cached.width == stamp.width,
                   cached.height == stamp.height,
                   cached.screenID == stamp.screenID,
                   cached.orientation == display.orientation,
                   cached.query == nil || cached.query == query,
                   ContinuousClock.now - cached.captured < Self.treeCacheTTL {
                    emit(.ok(id: id, payload: cached.payload))
                    return
                }
                trees[udid] = nil
                let metrics = await displayMetrics(udid)
                let displaySize = metrics.map { CGSize(width: $0.pointWidth, height: $0.pointHeight) }
                let screenTurn = Self.rigidScreenTurn(from: ctx, displaySize: displaySize)
                let description = try await offMainThread {
                    SimFrameworks.load()
                    return try AccessibilityBridge.shared.describeUI(
                        udid: udid,
                        displayId: display.id,
                        displayOrientation: display.orientation,
                        displaySize: displaySize,
                        screenTurn: screenTurn,
                        query: query
                    )
                }
                // `truncated` says the walk stopped at a cap, so a reader
                // knows elements may be missing rather than absent.
                var payload: [String: Any] = [
                    "tree": String(decoding: description.json, as: UTF8.self),
                    "truncated": !description.truncatedBy.isEmpty,
                    "truncatedBy": description.truncatedBy,
                    "limits": AccessibilityBridge.limits,
                    "unplaced": description.unplaced,
                ]
                if let stamp {
                    payload["frameSeq"] = stamp.frameSeq
                    payload["frameHash"] = String(stamp.hash)
                }
                // Populate screen geometry for BOTH rigid and foldable devices so
                // `apple snapshot` never triggers a fallback `simctl io screenshot`
                // just to learn screen dimensions.
                let resolvedScreen: (width: Double, height: Double, scale: Double)?
                if let size = screenTurn?.screen, let metrics, metrics.scale > 0 {
                    resolvedScreen = (Double(size.width), Double(size.height), metrics.scale)
                } else if let metrics, metrics.scale > 0 {
                    if let stamp, stamp.width > 0, stamp.height > 0 {
                        let rawW = Double(stamp.width) / metrics.scale
                        let rawH = Double(stamp.height) / metrics.scale
                        let turns = Self.rotationTurns(orientation: display.orientation, width: stamp.width, height: stamp.height)
                        let w = turns % 2 == 1 ? rawH : rawW
                        let h = turns % 2 == 1 ? rawW : rawH
                        resolvedScreen = (w, h, metrics.scale)
                    } else if metrics.pointWidth > 0, metrics.pointHeight > 0 {
                        resolvedScreen = (metrics.pointWidth, metrics.pointHeight, metrics.scale)
                    } else {
                        resolvedScreen = nil
                    }
                } else {
                    resolvedScreen = nil
                }
                if let screen = resolvedScreen {
                    payload["pointWidth"] = screen.width
                    payload["pointHeight"] = screen.height
                    payload["scale"] = screen.scale
                    // A walk across a transition belongs to neither frame.
                    if let stamp, description.populated, description.truncatedBy.isEmpty,
                       !description.unplaced,
                       await activeSession?.currentFrameStamp(preferredScreenID: activeScreenID) == stamp {
                        trees[udid] = CachedTree(
                            hash: stamp.hash,
                            surface: stamp.surface,
                            width: stamp.width,
                            height: stamp.height,
                            screenID: stamp.screenID,
                            orientation: display.orientation,
                            query: query,
                            payload: payload
                        )
                    }
                }
                emit(.ok(id: id, payload: payload))

            case let .axHit(_, udid, x, y):
                let ctx = await displayContext(udid: udid)
                let display = Self.accessibilityDisplay(from: ctx)
                let displaySize = await displayPointSize(udid)
                let screenTurn = Self.rigidScreenTurn(from: ctx, displaySize: displaySize)
                let json = try await offMainThread {
                    SimFrameworks.load()
                    return try AccessibilityBridge.shared.describeElement(
                        udid: udid,
                        x: x,
                        y: y,
                        displayId: display.id,
                        displayOrientation: display.orientation,
                        displaySize: displaySize,
                        screenTurn: screenTurn
                    )
                }
                // `hit` is what tells this answer from an older helper's full
                // tree (which ignores the command and is never asked it).
                emit(.ok(id: id, payload: [
                    "hit": true,
                    "tree": json.map { String(decoding: $0, as: UTF8.self) } ?? NSNull(),
                ]))

            case let .axFocused(_, udid):
                let ctx = await displayContext(udid: udid)
                let display = Self.accessibilityDisplay(from: ctx)
                let displaySize = await displayPointSize(udid)
                let screenTurn = Self.rigidScreenTurn(from: ctx, displaySize: displaySize)
                let focus = try await offMainThread {
                    SimFrameworks.load()
                    return try AccessibilityBridge.shared.focusedElement(
                        udid: udid,
                        displayId: display.id,
                        displaySize: displaySize,
                        screenTurn: screenTurn
                    )
                }
                emit(.ok(id: id, payload: [
                    "supported": focus.supported,
                    "element": focus.element ?? NSNull(),
                ]))

            case let .axFrontmost(_, udid):
                let info = try await offMainThread {
                    SimFrameworks.load()
                    return try AccessibilityBridge.shared.frontmostApp(udid: udid)
                }
                emit(.ok(id: id, payload: ["app": info]))

            case let .screenshot(_, udid, path, ifUnchangedHash, ifUnchangedSeq):
                let session = try session(for: udid)
                let ctx = await displayContext(udid: udid)
                let liveDisplay = ctx.displays.first(where: \.active)
                    ?? ctx.displays.first(where: { $0.screenID == 1 })
                    ?? ctx.displays.first
                let preferredScreenID = ctx.isFoldable ? liveDisplay?.screenID : nil
                let stampBefore = await session.currentFrameStamp(preferredScreenID: preferredScreenID)
                let sessionMetrics = await session.metrics
                let rawWidth = stampBefore?.width ?? sessionMetrics.pixelWidth
                let rawHeight = stampBefore?.height ?? sessionMetrics.pixelHeight
                let turns = Self.rotationTurns(orientation: liveDisplay?.orientation, width: rawWidth, height: rawHeight)
                let capture = try await session.screenshot(
                    path: path,
                    ifUnchangedHash: ifUnchangedHash,
                    ifUnchangedSeq: ifUnchangedSeq,
                    preferredScreenID: preferredScreenID,
                    rotationTurns: turns
                )
                emit(.ok(id: id, payload: [
                    "screenAligned": true,
                    "unchanged": capture.unchanged,
                    "path": path,
                    "width": capture.width,
                    "height": capture.height,
                    "frameSeq": capture.frameSeq,
                    "hash": String(capture.hash),
                ]))

            case let .recordStart(_, udid, path, overlays, fps, accentColor, idleCompression):
                let session = try session(for: udid)
                try await session.startRecording(
                    path: path,
                    overlays: overlays,
                    fps: fps,
                    accentColor: accentColor,
                    idleCompression: idleCompression
                )
                // A foldable records its active panel (`startRecording`
                // picked it), so keep following folds for the length of the
                // recording, the way `capture-start` does.
                if await session.isFoldable() { _ = await watchPosture(udid: udid) }
                // Echoed so ADE can tell this helper from an older one, which
                // ignores the field and records at wall-clock time.
                emit(.ok(id: id, payload: ["path": path, "idleCompression": idleCompression]))
                emit(.recordStarted(id: id, udid: udid, path: path))

            case let .recordStop(_, udid):
                guard let session = sessions[udid] else {
                    throw DeviceSession.SessionError.notRecording
                }
                let finished = try await session.stopRecording()
                emit(.ok(id: id, payload: finished.payload))
                emit(.recordStopped(udid: udid, finished: finished))

            case let .overlayTap(_, udid, point):
                // No `session(for:)`: an overlay note for a device that is not
                // recording is a no-op, and creating a session to discard the
                // note would resolve a device lookup on every injected tap.
                await sessions[udid]?.overlayTap(point: point)
                emit(.ok(id: id, payload: [:]))

            case let .overlayText(_, udid, text, secure):
                if !secure {
                    await sessions[udid]?.overlayText(text)
                }
                emit(.ok(id: id, payload: ["shown": !secure]))

            case let .deviceReset(_, udid):
                // An absent device is a success, not an error: ADE sends this
                // best effort around every power change, usually for a device
                // this helper has never driven.
                let reset = await resetDevice(udid)
                await postureWatchers.stop(udid: udid)
                emit(.ok(id: id, payload: ["reset": reset]))

            case .quit:
                // Intercepted in `handle` so the reply lands after teardown.
                break
            }
        } catch {
            emit(.error(id: id, code: code(for: error), message: message(for: error)))
        }
    }

    /// Run a blocking CoreSimulator call off the cooperative pool.
    ///
    /// `AccessibilityBridge` talks to the device synchronously and can block for
    /// hundreds of milliseconds. On the cooperative pool that starves every
    /// other device's capture; Swift concurrency has no thread to spare.
    /// How a rigid device's picture sits on its framebuffer (an iPad or iPhone
    /// held landscape): the turn the touch path reads (CoreDevice's display
    /// list), for the accessibility reads, which hit-test in the framebuffer's
    /// points and get SpringBoard's frames in them. Nil for a foldable (its
    /// panels keep their own path) or when the size is unknown.
    /// Cached CoreDevice display & hinge lookup (500 ms TTL, invalidated on
    /// orientation/posture/reset) so `ax-describe`, `ax-find`, `ax-hit`, and
    /// `screenshot` share ONE CoreDevice XPC read instead of two per command.
    private func displayContext(udid: String) async -> CachedDisplayContext {
        if let cached = displayContexts[udid], ContinuousClock.now - cached.captured < Self.displayContextTTL {
            return cached
        }
        let isFoldable = await CoreDeviceBridge.shared.supportsHingeAngle(udid: udid)
        let displays = await DevicePosture.displays(udid: udid)
        let fresh = CachedDisplayContext(isFoldable: isFoldable, displays: displays, captured: .now)
        displayContexts[udid] = fresh
        return fresh
    }

    private static func accessibilityDisplay(from ctx: CachedDisplayContext) -> (id: UInt32, orientation: String?) {
        guard ctx.isFoldable, let live = ctx.displays.first(where: \.active) else { return (0, nil) }
        return (live.screenID, live.orientation)
    }

    private static func rigidScreenTurn(from ctx: CachedDisplayContext, displaySize: CGSize?) -> ScreenTurn? {
        guard !ctx.isFoldable, let size = displaySize, size.width > 1, size.height > 1 else { return nil }
        // A frame that already arrives wide has been turned for us.
        if size.width > size.height { return ScreenTurn(turns: 0, frame: size) }
        let live = ctx.displays.first(where: \.active) ?? ctx.displays.first(where: { $0.screenID == 1 }) ?? ctx.displays.first
        return ScreenTurn(orientation: live?.orientation, frame: size)
    }

    private static func rotationTurns(orientation: String?, width: Int, height: Int) -> Int {
        // A framebuffer that already arrives wide has been turned for us.
        if width > height { return 0 }
        switch orientation?.replacingOccurrences(of: "-", with: "_") {
        case "landscape_left": return 1
        case "landscape_right": return 3
        case "portrait_upside_down": return 2
        default: return 0
        }
    }

    /// Each device's screen in points, from its device type (which never
    /// changes), read once per device.
    private var knownMetrics: [String: DeviceMetrics] = [:]

    /// The device's screen in points: how the accessibility reads tell a
    /// window from a full-screen app. A running session's metrics follow a
    /// foldable's live panel; with none, the device type's, without making a
    /// session just to ask. Nil when neither is known, and then no window
    /// placement runs.
    private func displayPointSize(_ udid: String) async -> CGSize? {
        guard let metrics = await displayMetrics(udid) else { return nil }
        return CGSize(width: metrics.pointWidth, height: metrics.pointHeight)
    }

    private func displayMetrics(_ udid: String) async -> DeviceMetrics? {
        if let session = sessions[udid] { return await session.metrics }
        if let known = knownMetrics[udid] { return known }
        guard let metrics = metricsLookup(udid) else { return nil }
        knownMetrics[udid] = metrics
        return metrics
    }

    // The shared AX bridge holds per-read rotation and process state. Only
    // these synchronous walks must serialize. Capture and HID stay per device.
    private static let accessibilityQueue = DispatchQueue(label: "ADESimHelper.accessibility", qos: .userInitiated)

    private func offMainThread<T: Sendable>(_ body: @escaping @Sendable () throws -> T) async throws -> T {
        try await withCheckedThrowingContinuation { continuation in
            Self.accessibilityQueue.async {
                do {
                    continuation.resume(returning: try body())
                } catch {
                    continuation.resume(throwing: error)
                }
            }
        }
    }

    /// Hint the session with cached display context + live IOSurface size so
    /// headless gestures on foldables never spawn `xcrun simctl io enumerate`
    /// or repeat CoreDevice display XPC lookups.
    private func prepareInputSession(_ session: DeviceSession, udid: String, needStamp: Bool) async -> FrameCapture.FrameStamp? {
        let ctx = await displayContext(udid: udid)
        let live = ctx.displays.first(where: \.active)
            ?? ctx.displays.first(where: { $0.screenID == 1 })
            ?? ctx.displays.first
        let preferredScreenID = ctx.isFoldable ? live?.screenID : nil
        let stamp = (needStamp || ctx.isFoldable) ? await session.currentFrameStamp(preferredScreenID: preferredScreenID) : nil
        await session.hintActiveDisplay(
            screenID: preferredScreenID,
            orientation: live?.orientation,
            pixelWidth: stamp?.width,
            pixelHeight: stamp?.height
        )
        return needStamp ? stamp : nil
    }

    private func pollEffect(
        session: DeviceSession,
        before: Int,
        budgetMs: Int,
        settleMs: Int,
        adaptiveSettleMs: Int? = nil,
        minStableFrames: Int = InputEffectPoller.defaultMinStableFrames,
        allowActiveTransitionExit: Bool = false
    ) async -> InputEffectCheck {
        let clock = ContinuousClock()
        let origin = clock.now
        return await InputEffectPoller.waitForEffect(
            before: before,
            budgetMs: budgetMs,
            settleMs: settleMs,
            pollIntervalMs: InputEffectPoller.defaultPollIntervalMs,
            adaptiveSettleMs: adaptiveSettleMs,
            minStableFrames: minStableFrames,
            allowActiveTransitionExit: allowActiveTransitionExit,
            nowMs: {
                let d = origin.duration(to: clock.now)
                return Double(d.components.seconds) * 1_000.0 + Double(d.components.attoseconds) / 1e15
            },
            sleepMs: { ms in
                try await Task.sleep(for: .milliseconds(ms))
            },
            readHash: {
                await session.inputFrameHash()
            }
        )
    }

    private func code(for error: Error) -> String {
        switch error {
        case RuntimeError.unknownDevice: return "unknown-device"
        case DeviceSession.SessionError.notCapturing: return "not-capturing"
        case DeviceSession.SessionError.unsupportedButton: return "unsupported-button"
        case DeviceSession.SessionError.screenshotFailed: return "screenshot-failed"
        case DeviceSession.SessionError.alreadyRecording: return "already-recording"
        case DeviceSession.SessionError.notRecording: return "not-recording"
        case RecordingSession.RecordingError.noFrames: return "record-no-frames"
        case RecordingSession.RecordingError.writerUnavailable: return "record-write-failed"
        default: return "failed"
        }
    }

    private func message(for error: Error) -> String {
        (error as? LocalizedError)?.errorDescription ?? (error as NSError).localizedDescription
    }

    public enum RuntimeError: Error, LocalizedError, Equatable {
        case unknownDevice(String)

        public var errorDescription: String? {
            switch self {
            case let .unknownDevice(udid):
                return "No simulator with UDID \(udid) is in the default device set."
            }
        }
    }
}
