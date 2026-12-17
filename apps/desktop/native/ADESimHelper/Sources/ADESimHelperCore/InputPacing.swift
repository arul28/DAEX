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

    public init(changed: Bool, finalHash: Int?, samples: Int) {
        self.changed = changed
        self.finalHash = finalHash
        self.samples = samples
    }
}

/// Compares post-input frames against a pre-input baseline with optional motion
/// settle checking so rubber-band bounce-backs (e.g. Photos edge swipe) do not
/// report false-positive `observed` changes.
public enum InputEffectPoller {
    /// Default wait budget for post-input observation (400 ms).
    public static let defaultBudgetMs = 400
    /// Default motion settle window for swipes and scrolls (120 ms).
    public static let defaultSwipeSettleMs = 120
    public static let defaultPollIntervalMs = 16

    public static func waitForEffect(
        before: Int,
        budgetMs: Int = defaultBudgetMs,
        settleMs: Int = 0,
        pollIntervalMs: Int = defaultPollIntervalMs,
        nowMs: @Sendable () -> Double,
        sleepMs: @Sendable (Int) async throws -> Void,
        readHash: @Sendable () async -> Int?
    ) async -> InputEffectCheck {
        let start = nowMs()
        let deadline = start + Double(max(0, budgetMs))
        var samples = 0
        var lastHash: Int? = nil
        var stableSince = start
        var sawTransientChange = false

        while true {
            guard let current = await readHash() else {
                return InputEffectCheck(changed: lastHash != nil && lastHash != before, finalHash: lastHash, samples: samples)
            }
            samples += 1
            let now = nowMs()

            if settleMs <= 0 {
                if current != before || now >= deadline {
                    return InputEffectCheck(changed: current != before, finalHash: current, samples: samples)
                }
            } else {
                if current != before {
                    sawTransientChange = true
                }
                if lastHash != current {
                    lastHash = current
                    stableSince = now
                }
                let stableFor = now - stableSince
                // Exit early once a real non-baseline frame has held steady for `settleMs`.
                if current != before && stableFor >= Double(settleMs) {
                    return InputEffectCheck(changed: true, finalHash: current, samples: samples)
                }
                // Exit early if a transient bounce returned to baseline and stayed there for `settleMs`.
                if sawTransientChange && current == before && stableFor >= Double(settleMs) {
                    return InputEffectCheck(changed: false, finalHash: current, samples: samples)
                }
                if now >= deadline {
                    return InputEffectCheck(changed: current != before, finalHash: current, samples: samples)
                }
            }

            let remaining = deadline - now
            if remaining <= 0 {
                return InputEffectCheck(changed: current != before, finalHash: current, samples: samples)
            }
            let wait = min(max(1, pollIntervalMs), max(1, Int(remaining.rounded(.up))))
            do {
                try await sleepMs(wait)
            } catch {
                return InputEffectCheck(changed: current != before, finalHash: current, samples: samples)
            }
        }
    }
}
