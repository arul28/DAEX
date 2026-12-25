import Foundation

/// A single point along a multi-point continuous touch path, in device points.
public struct TouchPathPoint: Equatable, Sendable {
    public var x: Double
    public var y: Double
    /// Milliseconds from gesture start (`begin` is at 0). Nil means evenly spaced over `durationMs`.
    public var atMs: Int?

    public init(x: Double, y: Double, atMs: Int? = nil) {
        self.x = x
        self.y = y
        self.atMs = atMs
    }
}

/// A resolved waypoint with a concrete non-decreasing timestamp in milliseconds.
public struct ScheduledTouchPoint: Equatable, Sendable {
    public var x: Double
    public var y: Double
    public var atMs: Int

    public init(x: Double, y: Double, atMs: Int) {
        self.x = x
        self.y = y
        self.atMs = atMs
    }
}

/// Pure pacing and stale-move coalescing for native single-IPC swipes and touch paths.
public enum SwipePacer {
    /// Target interval between move events (~100 Hz, inside the 60–120 Hz band).
    public static let targetStepMs = 10
    public static let minSwipeDurationMs = 48
    public static let maxDurationMs = 10_000
    public static let maxPathPoints = 1_000
    public static let minSteps = 4
    public static let maxSteps = 120

    /// Build evenly spaced waypoints from `start` (`t = 0`) to `end` (`t = durationMs`).
    /// Never appends a stationary dwell point at `end`, preserving crisp release velocity.
    public static func planSwipe(
        start: DevicePoint,
        end: DevicePoint,
        durationMs: Int
    ) -> [ScheduledTouchPoint] {
        let clampedMs = max(minSwipeDurationMs, min(maxDurationMs, durationMs))
        let steps = max(minSteps, min(maxSteps, Int((Double(clampedMs) / Double(targetStepMs)).rounded())))
        var points: [ScheduledTouchPoint] = []
        points.reserveCapacity(steps + 1)
        points.append(ScheduledTouchPoint(x: start.x, y: start.y, atMs: 0))
        for step in 1...steps {
            let t = Double(step) / Double(steps)
            let x = start.x + (end.x - start.x) * t
            let y = start.y + (end.y - start.y) * t
            let atMs = Int((Double(clampedMs) * t).rounded())
            points.append(ScheduledTouchPoint(x: x, y: y, atMs: atMs))
        }
        return points
    }

    /// Resolve caller-supplied waypoints into monotonically non-decreasing scheduled timestamps.
    public static func schedulePath(
        _ rawPoints: [TouchPathPoint],
        durationMs: Int?
    ) -> [ScheduledTouchPoint] {
        guard rawPoints.count >= 2 else {
            return rawPoints.map { ScheduledTouchPoint(x: $0.x, y: $0.y, atMs: max(0, $0.atMs ?? 0)) }
        }
        let hasExplicitTimes = rawPoints.contains { $0.atMs != nil }
        let fallbackTotalMs = max(16, min(maxDurationMs, durationMs ?? max(minSwipeDurationMs, (rawPoints.count - 1) * targetStepMs)))
        let lastIndex = rawPoints.count - 1
        var out: [ScheduledTouchPoint] = []
        out.reserveCapacity(rawPoints.count)
        var previousMs = 0
        for (index, point) in rawPoints.enumerated() {
            let proposed: Int
            if let explicit = point.atMs {
                proposed = max(0, min(maxDurationMs, explicit))
            } else if !hasExplicitTimes {
                proposed = Int((Double(fallbackTotalMs) * Double(index) / Double(lastIndex)).rounded())
            } else {
                proposed = index == 0 ? 0 : previousMs + targetStepMs
            }
            let clamped = max(previousMs, min(maxDurationMs, proposed))
            previousMs = clamped
            out.append(ScheduledTouchPoint(x: point.x, y: point.y, atMs: clamped))
        }
        return out
    }

    /// When pacing falls behind schedule, skip intermediate moves that are already
    /// stale by more than one frame while NEVER skipping the final waypoint.
    public static func advanceIndex(
        from index: Int,
        waypoints: [ScheduledTouchPoint],
        elapsedMs: Double,
        staleMarginMs: Double = 16
    ) -> (nextIndex: Int, dropped: Int) {
        let lastIndex = waypoints.count - 1
        guard index < lastIndex else { return (index, 0) }
        var cursor = index
        while cursor < lastIndex - 1 {
            let nextDue = Double(waypoints[cursor + 1].atMs)
            if elapsedMs >= nextDue + staleMarginMs {
                cursor += 1
            } else {
                break
            }
        }
        return (cursor, cursor - index)
    }
}

/// Deterministic BGRA frame hashing that masks out the top status-bar band
/// (~6% of display height: clock, battery, signal) so clock ticks never trigger
/// false-positive `observed` effects.
public enum FrameHashMask {
    public static let statusBarTopFraction: Double = 0.06

    public static func statusBarSkipRows(height: Int) -> Int {
        guard height >= 100 else { return 0 }
        let rows = Int((Double(height) * statusBarTopFraction).rounded(.up))
        return min(max(0, rows), height - 1)
    }

    public static func hashBGRA(
        baseAddress: UnsafeRawPointer,
        width: Int,
        height: Int,
        bytesPerRow: Int,
        maskStatusBar: Bool = true
    ) -> Int? {
        guard width > 0, height > 0, bytesPerRow >= width * 4 else { return nil }
        let skipRows = maskStatusBar ? statusBarSkipRows(height: height) : 0
        let remainingRows = height - skipRows
        guard remainingRows > 0 else { return nil }
        let offset = skipRows * bytesPerRow
        let count = remainingRows * bytesPerRow
        var hasher = Hasher()
        hasher.combine(width)
        hasher.combine(height)
        hasher.combine(skipRows)
        hasher.combine(bytes: UnsafeRawBufferPointer(start: baseAddress.advanced(by: offset), count: count))
        return hasher.finalize()
    }
}

/// Outcome of polling frames after an input event.
public struct InputEffectCheck: Equatable, Sendable {
    public let changed: Bool
    public let finalHash: Int?
    public let samples: Int
    public let elapsedMs: Int

    public init(changed: Bool, finalHash: Int?, samples: Int, elapsedMs: Int = 0) {
        self.changed = changed
        self.finalHash = finalHash
        self.samples = samples
        self.elapsedMs = elapsedMs
    }
}

/// Compares post-input frames against a pre-input baseline with adaptive early-exit
/// settle checking: snappy taps exit as soon as 2 consecutive post-change
/// frames stabilize (~50–120 ms), while still allowing up to `budgetMs` for slow
/// animations/transitions. A swipe that rubber-bands back to where it started is
/// "no change" as soon as it rests there. A tap never is: its first frames are
/// often a highlight that fades before the app has answered, so "no change" is
/// only said once the whole window has passed.
public enum InputEffectPoller {
    /// Default wait budget for post-input observation (400 ms).
    public static let defaultBudgetMs = 400
    /// How long a tap is watched before it is called "no change". Only a tap
    /// that changes nothing waits this long: one whose change is still moving
    /// (a switch's spring) is answered after `defaultBudgetMs`.
    public static let defaultTapBudgetMs = 800
    /// Default motion settle window for swipes and scrolls (120 ms).
    public static let defaultSwipeSettleMs = 120
    /// Adaptive early-exit minimum stable window for snappy taps (~32 ms = 2 stable frames).
    public static let defaultTapMinSettleMs = 32
    /// Consecutive matching post-change frames required before adaptive early exit.
    public static let defaultMinStableFrames = 2
    public static let defaultPollIntervalMs = 16

    public static func waitForEffect(
        before: Int,
        budgetMs: Int = defaultBudgetMs,
        settleMs: Int = 0,
        pollIntervalMs: Int = defaultPollIntervalMs,
        adaptiveSettleMs: Int? = nil,
        minStableFrames: Int = defaultMinStableFrames,
        allowActiveTransitionExit: Bool = false,
        nowMs: @Sendable () -> Double,
        sleepMs: @Sendable (Int) async throws -> Void,
        readHash: @Sendable () async -> Int?
    ) async -> InputEffectCheck {
        let start = nowMs()
        let deadline = start + Double(max(0, budgetMs))
        let requiredFrames = max(1, minStableFrames)
        var samples = 0
        var lastHash: Int? = nil
        var consecutiveSame = 0
        var distinctChangedFrames = 0
        var stableSince = start
        var sawTransientChange = false

        func finish(_ changed: Bool, _ finalHash: Int?) -> InputEffectCheck {
            let elapsed = max(0, Int((nowMs() - start).rounded()))
            return InputEffectCheck(changed: changed, finalHash: finalHash, samples: samples, elapsedMs: elapsed)
        }

        while true {
            guard let current = await readHash() else {
                return finish(lastHash != nil && lastHash != before, lastHash)
            }
            samples += 1
            let now = nowMs()

            if lastHash == current {
                consecutiveSame += 1
            } else {
                lastHash = current
                consecutiveSame = 1
                stableSince = now
                if current != before {
                    distinctChangedFrames += 1
                }
            }
            if current != before {
                sawTransientChange = true
            }

            if let adaptiveMs = adaptiveSettleMs {
                let stableFor = now - stableSince
                // Adaptive early exit: 2+ consecutive identical post-change frames
                // held for at least `adaptiveMs` confirms the UI updated cleanly.
                if current != before && consecutiveSame >= requiredFrames && stableFor >= Double(max(0, adaptiveMs)) {
                    return finish(true, current)
                }
                // For taps (which never rubber-band), 3+ distinct consecutive
                // non-baseline frames over >= 48 ms unambiguously confirm an
                // active transition animation (e.g. UINavigationController push)
                // without waiting out the full animation budget.
                if allowActiveTransitionExit && current != before && distinctChangedFrames >= 3 && (now - start) >= 48 {
                    return finish(true, current)
                }
                // Back at the baseline is not an answer here (a tap's highlight
                // fades before a slow app reacts): keep watching to the deadline.
                if now >= deadline || (current != before && now - start >= Double(defaultBudgetMs)) {
                    return finish(current != before, current)
                }
            } else if settleMs <= 0 {
                if current != before || now >= deadline {
                    return finish(current != before, current)
                }
            } else {
                let stableFor = now - stableSince
                // Exit early once a real non-baseline frame has held steady for `settleMs`.
                if current != before && stableFor >= Double(settleMs) {
                    return finish(true, current)
                }
                // Exit early if a transient bounce returned to baseline and stayed there for `settleMs`.
                if sawTransientChange && current == before && stableFor >= Double(settleMs) {
                    return finish(false, current)
                }
                if now >= deadline {
                    return finish(current != before, current)
                }
            }

            let remaining = deadline - now
            if remaining <= 0 {
                return finish(current != before, current)
            }
            let wait = min(max(1, pollIntervalMs), max(1, Int(remaining.rounded(.up))))
            do {
                try await sleepMs(wait)
            } catch {
                return finish(current != before, current)
            }
        }
    }
}

/// Minimal frame stamp sample consumed by `FrameSettler` (status-bar-masked hash + monotonic seq).
public struct FrameStampSample: Equatable, Sendable {
    public let hash: Int
    public let frameSeq: UInt64

    public init(hash: Int, frameSeq: UInt64) {
        self.hash = hash
        self.frameSeq = frameSeq
    }
}

/// Result of `apple settle`: waits for UI quiescence backed by status-bar-masked IOSurface hashing.
public struct FrameSettleResult: Equatable, Sendable {
    public let settled: Bool
    public let changed: Bool
    public let hash: Int?
    public let frameSeq: UInt64?
    public let elapsedMs: Int
    public let changes: Int
    public let quietMs: Int

    public init(
        settled: Bool,
        changed: Bool,
        hash: Int?,
        frameSeq: UInt64?,
        elapsedMs: Int,
        changes: Int,
        quietMs: Int
    ) {
        self.settled = settled
        self.changed = changed
        self.hash = hash
        self.frameSeq = frameSeq
        self.elapsedMs = elapsedMs
        self.changes = changes
        self.quietMs = quietMs
    }
}

/// Result of `apple watch`: waits for the next status-bar-masked frame change (and optional settle).
public struct FrameWatchResult: Equatable, Sendable {
    public let changed: Bool
    public let settled: Bool
    public let hash: Int?
    public let frameSeq: UInt64?
    public let elapsedMs: Int

    public init(
        changed: Bool,
        settled: Bool,
        hash: Int?,
        frameSeq: UInt64?,
        elapsedMs: Int
    ) {
        self.changed = changed
        self.settled = settled
        self.hash = hash
        self.frameSeq = frameSeq
        self.elapsedMs = elapsedMs
    }
}

/// Event-driven UI quiescence and frame-change waiter backed by `FrameCapture`
/// `frameSeq` + status-bar-masked pixel hashing.
public enum FrameSettler {
    public static let defaultQuietMs = 150
    public static let minQuietMs = 32
    public static let maxQuietMs = 5_000
    public static let defaultTimeoutMs = 5_000
    public static let minTimeoutMs = 50
    public static let maxTimeoutMs = 25_000
    public static let defaultPollIntervalMs = 16

    public static func waitForSettle(
        quietMs: Int = defaultQuietMs,
        timeoutMs: Int = defaultTimeoutMs,
        waitForChange: Bool = false,
        pollIntervalMs: Int = defaultPollIntervalMs,
        nowMs: @Sendable () -> Double,
        sleepMs: @Sendable (Int) async throws -> Void,
        readStamp: @Sendable () async -> FrameStampSample?
    ) async -> FrameSettleResult {
        let clampedQuiet = max(minQuietMs, min(maxQuietMs, quietMs))
        let clampedTimeout = max(minTimeoutMs, min(maxTimeoutMs, timeoutMs))
        let start = nowMs()
        let deadline = start + Double(clampedTimeout)

        var initialHash: Int? = nil
        var lastSample: FrameStampSample? = nil
        var consecutiveSame = 0
        var stableSince = start
        var changes = 0
        var sawChange = false

        func finish(_ settled: Bool) -> FrameSettleResult {
            let elapsed = max(0, Int((nowMs() - start).rounded()))
            return FrameSettleResult(
                settled: settled,
                changed: sawChange,
                hash: lastSample?.hash,
                frameSeq: lastSample?.frameSeq,
                elapsedMs: elapsed,
                changes: changes,
                quietMs: clampedQuiet
            )
        }

        while true {
            guard let sample = await readStamp() else {
                return finish(false)
            }
            let now = nowMs()
            if initialHash == nil {
                initialHash = sample.hash
                lastSample = sample
                consecutiveSame = 1
                stableSince = now
            } else if lastSample?.hash == sample.hash {
                lastSample = sample
                consecutiveSame += 1
            } else {
                lastSample = sample
                consecutiveSame = 1
                stableSince = now
                changes += 1
                if sample.hash != initialHash {
                    sawChange = true
                }
            }

            let stableFor = now - stableSince
            let changeSatisfied = !waitForChange || sawChange
            if changeSatisfied && consecutiveSame >= 2 && stableFor >= Double(clampedQuiet) {
                return finish(true)
            }
            if now >= deadline {
                return finish(false)
            }
            let remaining = deadline - now
            let wait = min(max(1, pollIntervalMs), max(1, Int(remaining.rounded(.up))))
            do {
                try await sleepMs(wait)
            } catch {
                return finish(false)
            }
        }
    }

    public static func waitForChange(
        sinceHash: Int? = nil,
        sinceSeq: UInt64? = nil,
        timeoutMs: Int = defaultTimeoutMs,
        settleMs: Int = 0,
        pollIntervalMs: Int = defaultPollIntervalMs,
        nowMs: @Sendable () -> Double,
        sleepMs: @Sendable (Int) async throws -> Void,
        readStamp: @Sendable () async -> FrameStampSample?
    ) async -> FrameWatchResult {
        let clampedTimeout = max(minTimeoutMs, min(maxTimeoutMs, timeoutMs))
        let clampedSettle = max(0, min(maxQuietMs, settleMs))
        let start = nowMs()
        let deadline = start + Double(clampedTimeout)

        var baselineHash = sinceHash
        let baselineSeq = sinceSeq
        var lastSample: FrameStampSample? = nil
        var consecutiveSame = 0
        var stableSince = start
        var changed = false

        func finish(changed: Bool, settled: Bool) -> FrameWatchResult {
            let elapsed = max(0, Int((nowMs() - start).rounded()))
            return FrameWatchResult(
                changed: changed,
                settled: settled,
                hash: lastSample?.hash,
                frameSeq: lastSample?.frameSeq,
                elapsedMs: elapsed
            )
        }

        while true {
            guard let sample = await readStamp() else {
                return finish(changed: changed, settled: false)
            }
            let now = nowMs()
            if baselineHash == nil && baselineSeq == nil {
                baselineHash = sample.hash
            }
            if lastSample?.hash == sample.hash {
                lastSample = sample
                consecutiveSame += 1
            } else {
                lastSample = sample
                consecutiveSame = 1
                stableSince = now
            }

            let hashChanged = baselineHash.map { sample.hash != $0 } ?? false
            let seqChanged = baselineHash == nil && baselineSeq.map { sample.frameSeq != $0 } ?? false
            if hashChanged || seqChanged {
                changed = true
            }

            if changed {
                if clampedSettle <= 0 {
                    return finish(changed: true, settled: true)
                }
                let stableFor = now - stableSince
                if consecutiveSame >= 2 && stableFor >= Double(clampedSettle) {
                    return finish(changed: true, settled: true)
                }
            }

            if now >= deadline {
                return finish(changed: changed, settled: changed && clampedSettle <= 0)
            }
            let remaining = deadline - now
            let wait = min(max(1, pollIntervalMs), max(1, Int(remaining.rounded(.up))))
            do {
                try await sleepMs(wait)
            } catch {
                return finish(changed: changed, settled: false)
            }
        }
    }
}

/// A wheel-like scroll as finger drags, for a digitizer that has no wheel (a
/// foldable's CoreDevice input).
public enum ScrollDrag {
    static let steps = 14
    static let maxStrokes = 8
    /// iOS reads a finger that moved less than 10 points as a tap.
    static let minTravel = 12.0

    /// The finger's positions for each stroke, one move apart: touch down on the
    /// first, lift on the last.
    ///
    /// The deltas are framebuffer pixels, as on the wheel path, and the
    /// positions are device points. A scroll longer than the room takes several
    /// strokes. Every stroke starts slowly, because iOS drops what the finger
    /// moved before it saw a drag, and slows down to a stop, so the list does
    /// not glide on after the lift and swallow the next tap.
    ///
    /// With an `anchor`, the finger lands there: iOS scrolls the view under the
    /// touch, so another start would move the map behind a bottom sheet. It
    /// starts elsewhere only when the anchor leaves too little room.
    public static func plan(
        deltaX: Double,
        deltaY: Double,
        anchor: DevicePoint?,
        metrics: DeviceMetrics
    ) -> [[DevicePoint]] {
        let scale = metrics.scale > 0 ? metrics.scale : 1
        // The finger moves opposite to the content.
        var travelX = -deltaX / scale
        var travelY = -deltaY / scale
        guard travelX.isFinite, travelY.isFinite, travelX != 0 || travelY != 0 else { return [] }
        if max(abs(travelX), abs(travelY)) < minTravel {
            if abs(travelX) > abs(travelY) {
                travelX = travelX < 0 ? -minTravel : minTravel
            } else {
                travelY = travelY < 0 ? -minTravel : minTravel
            }
        }
        // Inside the content area: a drag that starts or ends in the status bar,
        // the Dynamic Island or the Home Indicator opens a system surface.
        let minX = min(24.0, metrics.pointWidth * 0.1)
        let maxX = max(minX + 1, metrics.pointWidth - 24.0)
        let minY = min(96.0, metrics.pointHeight * 0.2)
        let maxY = max(minY + 1, metrics.pointHeight - 64.0)
        let spans = max(
            abs(travelX) / room(for: travelX, from: anchor?.x, low: minX, high: maxX),
            abs(travelY) / room(for: travelY, from: anchor?.y, low: minY, high: maxY)
        )
        let strokes = max(1, Int(min(spans, Double(maxStrokes)).rounded(.up)))
        let x = axis(travelX / Double(strokes), anchor: anchor?.x, center: metrics.pointWidth / 2, low: minX, high: maxX)
        let y = axis(travelY / Double(strokes), anchor: anchor?.y, center: metrics.pointHeight / 2, low: minY, high: maxY)
        let stroke = (0...steps).map { step -> DevicePoint in
            let at = Double(step) / Double(steps)
            let t = at * at * (3 - 2 * at)
            return DevicePoint(x: x.start + x.travel * t, y: y.start + y.travel * t)
        }
        return Array(repeating: stroke, count: strokes)
    }

    /// How far one stroke can go on this axis: from the anchor to the edge it
    /// moves to, but never less than a quarter of the area.
    private static func room(for travel: Double, from anchor: Double?, low: Double, high: Double) -> Double {
        let whole = (high - low) * 0.85
        guard let anchor else { return whole }
        let start = min(max(anchor, low), high)
        return min(whole, max(travel > 0 ? high - start : start - low, (high - low) / 4))
    }

    /// One axis of a stroke: from the anchor, or centered without one, moved
    /// only as far as the whole travel needs.
    private static func axis(
        _ travel: Double,
        anchor: Double?,
        center: Double,
        low: Double,
        high: Double
    ) -> (start: Double, travel: Double) {
        let travel = min(max(travel, low - high), high - low)
        let start = min(max(anchor ?? center - travel / 2, low - min(travel, 0)), high - max(travel, 0))
        return (start, travel)
    }
}
