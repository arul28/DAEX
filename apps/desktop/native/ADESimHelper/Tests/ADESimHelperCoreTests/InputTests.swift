import XCTest
@testable import ADESimHelperCore

final class DeviceMetricsTests: XCTestCase {
    /// iPhone 17 Pro: 402x874 points at 3x.
    private let iPhone = DeviceMetrics(pointWidth: 402, pointHeight: 874, scale: 3)

    func testReportsPixelsFromPointsAndScale() {
        XCTAssertEqual(iPhone.pixelWidth, 1206)
        XCTAssertEqual(iPhone.pixelHeight, 2622)
    }

    /// The vendored HID layer wants 0..1 fractions, NOT pixels — it ignores the
    /// screenWidth/screenHeight arguments it takes, which is the easy way to get
    /// this wrong.
    func testNormalisesDevicePointsToFractions() {
        let centre = iPhone.normalize(DevicePoint(x: 201, y: 437))
        XCTAssertEqual(centre.x, 0.5, accuracy: 0.0001)
        XCTAssertEqual(centre.y, 0.5, accuracy: 0.0001)
    }

    /// A drag that runs off the edge is a real gesture; an out-of-range
    /// fraction makes the simulator drop the whole touch.
    func testClampsRatherThanDroppingOffScreenPoints() {
        let over = iPhone.normalize(DevicePoint(x: 5_000, y: -20))
        XCTAssertEqual(over.x, 1)
        XCTAssertEqual(over.y, 0)
    }

    func testDerivesMetricsFromAFramebufferWhenCoreSimulatorWillNotSay() {
        let derived = DeviceMetrics.fromPixels(width: 1206, height: 2622, assumedScale: 3)
        XCTAssertEqual(derived.pointWidth, 402, accuracy: 0.0001)
        XCTAssertEqual(derived.pointHeight, 874, accuracy: 0.0001)
        XCTAssertEqual(derived.pixelWidth, 1206)
    }

    func testAZeroScaleDoesNotProduceInfinitePoints() {
        let derived = DeviceMetrics.fromPixels(width: 100, height: 200, assumedScale: 0)
        XCTAssertEqual(derived.scale, 1)
        XCTAssertEqual(derived.pointWidth, 100)
    }
}

final class KeyboardUsageTests: XCTestCase {
    func testMapsLettersToContiguousUsages() {
        XCTAssertEqual(KeyboardUsage.stroke(for: "a"), .init(usage: 0x04, shifted: false))
        XCTAssertEqual(KeyboardUsage.stroke(for: "z"), .init(usage: 0x1D, shifted: false))
    }

    /// Zero is 0x27, AFTER nine — not before one. Laying the digits out
    /// contiguously from "0" is the classic HID table bug.
    func testDigitsHandleZeroCorrectly() {
        XCTAssertEqual(KeyboardUsage.stroke(for: "1"), .init(usage: 0x1E, shifted: false))
        XCTAssertEqual(KeyboardUsage.stroke(for: "9"), .init(usage: 0x26, shifted: false))
        XCTAssertEqual(KeyboardUsage.stroke(for: "0"), .init(usage: 0x27, shifted: false))
    }

    func testShiftedCharactersReuseTheirBaseKey() {
        XCTAssertEqual(KeyboardUsage.stroke(for: "A"), .init(usage: 0x04, shifted: true))
        XCTAssertEqual(KeyboardUsage.stroke(for: "!"), .init(usage: 0x1E, shifted: true))
        XCTAssertEqual(KeyboardUsage.stroke(for: ")"), .init(usage: 0x27, shifted: true))
        XCTAssertEqual(KeyboardUsage.stroke(for: "?"), .init(usage: 0x38, shifted: true))
    }

    func testWhitespaceAndReturn() {
        XCTAssertEqual(KeyboardUsage.stroke(for: " ")?.usage, 0x2C)
        XCTAssertEqual(KeyboardUsage.stroke(for: "\n")?.usage, KeyboardUsage.returnKey)
        XCTAssertEqual(KeyboardUsage.stroke(for: "\t")?.usage, 0x2B)
    }

    /// Reported, not silently dropped: a field typed with the emoji missing
    /// looks almost right, which is the worst possible failure.
    func testReportsCharactersWithNoHidUsage() {
        let (strokes, unsupported) = KeyboardUsage.usages(for: "ok👍é")
        XCTAssertEqual(strokes.count, 2)
        XCTAssertEqual(unsupported, ["👍", "é"])
    }

    func testMapsAWholeAsciiString() {
        let (strokes, unsupported) = KeyboardUsage.usages(for: "Hi There 42!")
        XCTAssertTrue(unsupported.isEmpty)
        XCTAssertEqual(strokes.count, 12)
        XCTAssertTrue(strokes[0].shifted)   // H
        XCTAssertFalse(strokes[1].shifted)  // i
    }
}

final class SimButtonTests: XCTestCase {
    func testNamedButtonsGoThroughTheVendoredEventSources() {
        XCTAssertEqual(SimButton.resolve("home"), .named("home"))
        XCTAssertEqual(SimButton.resolve("lock"), .named("lock"))
        XCTAssertEqual(SimButton.resolve("siri"), .named("siri"))
    }

    /// Volume has no Indigo event source, so it has to travel as a raw HID
    /// Consumer-page usage instead.
    func testVolumeTravelsAsConsumerPageHid() {
        XCTAssertEqual(SimButton.resolve("volume-up"), .hid(page: 0x0C, usage: 0xE9))
        XCTAssertEqual(SimButton.resolve("volume-down"), .hid(page: 0x0C, usage: 0xEA))
        XCTAssertEqual(SimButton.resolve("volume_up"), .hid(page: 0x0C, usage: 0xE9))
    }

    func testUnknownButtonsAreRefusedNotGuessed() {
        XCTAssertNil(SimButton.resolve("eject"))
        XCTAssertNil(SimButton.resolve(""))
    }
}

final class FrameStreamServerTests: XCTestCase {
    /// The renderer's `fetch` carries an `authorization` header from another
    /// origin, so the browser preflights with OPTIONS. Without a CORS answer
    /// every in-app reader fails with "Failed to fetch" while curl works.
    func testAnswersTheCorsPreflightAndLabelsEveryResponse() throws {
        let server = try FrameStreamServer(path: "/video")
        let port = try server.start()
        defer { server.stop() }

        let preflight = try Self.rawRequest(port: port, "OPTIONS /video HTTP/1.1\r\nHost: 127.0.0.1\r\nOrigin: http://localhost:5173\r\nAccess-Control-Request-Method: GET\r\nAccess-Control-Request-Headers: authorization\r\n\r\n")
        XCTAssertTrue(preflight.hasPrefix("HTTP/1.1 204"), preflight)
        XCTAssertTrue(preflight.contains("Access-Control-Allow-Origin: *"), preflight)
        XCTAssertTrue(preflight.lowercased().contains("access-control-allow-headers: authorization"), preflight)

        let forbidden = try Self.rawRequest(port: port, "GET /video HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n")
        XCTAssertTrue(forbidden.hasPrefix("HTTP/1.1 403"), forbidden)
        // The status must be readable by the browser, not an opaque failure.
        XCTAssertTrue(forbidden.contains("Access-Control-Allow-Origin: *"), forbidden)
    }

    private static func rawRequest(port: UInt16, _ request: String) throws -> String {
        let sock = socket(AF_INET, SOCK_STREAM, 0)
        XCTAssertGreaterThanOrEqual(sock, 0)
        defer { close(sock) }
        var addr = sockaddr_in()
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = port.bigEndian
        addr.sin_addr.s_addr = inet_addr("127.0.0.1")
        let rc = withUnsafePointer(to: &addr) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(sock, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) }
        }
        XCTAssertEqual(rc, 0, "connect failed: \(errno)")
        let bytes = Array(request.utf8)
        XCTAssertEqual(send(sock, bytes, bytes.count, 0), bytes.count)
        var buffer = [UInt8](repeating: 0, count: 4096)
        var received = Data()
        let deadline = Date().addingTimeInterval(3)
        while Date() < deadline {
            let n = recv(sock, &buffer, buffer.count, 0)
            if n <= 0 { break }
            received.append(buffer, count: n)
            if received.count > 8, String(decoding: received, as: UTF8.self).contains("\r\n\r\n") { break }
        }
        return String(decoding: received, as: UTF8.self)
    }

    func testTokensAreLongAndUnique() {
        let first = FrameStreamServer.randomToken()
        let second = FrameStreamServer.randomToken()
        XCTAssertEqual(first.count, 64)
        XCTAssertNotEqual(first, second)
    }

    func testConstantTimeComparison() {
        XCTAssertTrue(FrameStreamServer.constantTimeEquals("abc", "abc"))
        XCTAssertFalse(FrameStreamServer.constantTimeEquals("abc", "abd"))
        // Length must not short-circuit into a match.
        XCTAssertFalse(FrameStreamServer.constantTimeEquals("abc", "abcd"))
        XCTAssertFalse(FrameStreamServer.constantTimeEquals("", "a"))
        XCTAssertTrue(FrameStreamServer.constantTimeEquals("", ""))
    }

    func testBindsToLoopbackOnAnEphemeralPort() throws {
        let server = try FrameStreamServer()
        let port = try server.start()
        defer { server.stop() }
        XCTAssertGreaterThan(port, 0)
        XCTAssertTrue(server.url.hasPrefix("http://127.0.0.1:"), server.url)
        XCTAssertTrue(server.url.hasSuffix("/ios-simulator-video"), server.url)
        XCTAssertEqual(server.readerCount, 0)
    }
}

final class InputPacingAndEffectTests: XCTestCase {
    func testSwipePacerStepsAtHighRateWithCrispReleaseVelocity() {
        let points = SwipePacer.planSwipe(
            start: DevicePoint(x: 330, y: 430, space: .screen),
            end: DevicePoint(x: 70, y: 430, space: .screen),
            durationMs: 180
        )
        // 180ms at ~100Hz -> 18 move steps + 1 start point = 19 points.
        XCTAssertGreaterThanOrEqual(points.count, 13)
        XCTAssertLessThanOrEqual(points.count, 25)
        XCTAssertEqual(points.first?.x ?? -1, 330, accuracy: 0.001)
        XCTAssertEqual(points.first?.atMs, 0)
        XCTAssertEqual(points.last?.x ?? -1, 70, accuracy: 0.001)
        XCTAssertEqual(points.last?.atMs, 180)
        // Last two points must have non-zero movement (no stationary end dwell).
        let penult = points[points.count - 2]
        let last = points[points.count - 1]
        XCTAssertGreaterThan(abs(last.x - penult.x), 5.0)
    }

    /// A foldable's scroll is a finger drag. Its deltas arrive in pixels, as on
    /// every other device, and the finger moves in points.
    func testAFoldableScrollMovesPixelsAsPointsAndStopsBeforeTheLift() {
        let duo = DeviceMetrics(pointWidth: 700, pointHeight: 500, scale: 3)
        func travel(_ strokes: [[DevicePoint]]) -> (x: Double, y: Double) {
            strokes.reduce((0, 0)) { ($0.0 + $1.last!.x - $1[0].x, $0.1 + $1.last!.y - $1[0].y) }
        }
        let down = ScrollDrag.plan(deltaX: 0, deltaY: 480, anchor: nil, metrics: duo)
        XCTAssertEqual(down.count, 1)
        XCTAssertEqual(travel(down).y, -160, accuracy: 0.01)
        XCTAssertEqual(travel(down).x, 0, accuracy: 0.01)
        let last = down[0].suffix(2).map(\.y)
        XCTAssertLessThan(abs(last[1] - last[0]), 4, "the finger still moves when it lifts")

        // Longer than the panel, from an anchor at its edge: several strokes,
        // the whole distance, never a finger outside the content area.
        for anchor in [nil, DevicePoint(x: 2, y: 2), DevicePoint(x: 699, y: 499)] {
            let long = ScrollDrag.plan(deltaX: 0, deltaY: -3_000, anchor: anchor, metrics: duo)
            XCTAssertGreaterThan(long.count, 1)
            XCTAssertEqual(travel(long).y, 1_000, accuracy: 0.01)
            XCTAssertTrue(long.joined().allSatisfy { (24...676).contains($0.x) && (96...436).contains($0.y) })
        }
        XCTAssertEqual(ScrollDrag.plan(deltaX: 0, deltaY: 0, anchor: nil, metrics: duo).count, 0)

        // The finger lands on the anchor, on the sheet and not on the map
        // behind it, and a scroll the panel is too short for takes more strokes.
        for deltaY in [-300.0, -1_200] {
            let sheet = ScrollDrag.plan(deltaX: 0, deltaY: deltaY, anchor: DevicePoint(x: 350, y: 300), metrics: duo)
            XCTAssertTrue(sheet.allSatisfy { $0[0] == DevicePoint(x: 350, y: 300) })
            XCTAssertEqual(travel(sheet).y, -deltaY / 3, accuracy: 0.01)
        }
        // A short scroll still moves further than a tap may.
        XCTAssertGreaterThan(-travel(ScrollDrag.plan(deltaX: 0, deltaY: 24, anchor: nil, metrics: duo)).y, 10)
    }

    func testAdvanceIndexDropsStaleIntermediateMovesButNeverFinalPoint() {
        let waypoints = [
            ScheduledTouchPoint(x: 0, y: 0, atMs: 0),
            ScheduledTouchPoint(x: 25, y: 0, atMs: 10),
            ScheduledTouchPoint(x: 50, y: 0, atMs: 20),
            ScheduledTouchPoint(x: 75, y: 0, atMs: 30),
            ScheduledTouchPoint(x: 100, y: 0, atMs: 40),
        ]
        // At elapsed 80ms, waypoints 1, 2, 3 are all stale; index jumps to 3 (or 4) without dropping final point 4.
        let (nextIdx, dropped) = SwipePacer.advanceIndex(from: 1, waypoints: waypoints, elapsedMs: 80)
        XCTAssertGreaterThan(dropped, 0)
        XCTAssertLessThanOrEqual(nextIdx, waypoints.count - 1)
        XCTAssertEqual(waypoints.last?.x, 100)
    }

    func testFrameHashMasksTopStatusBarBand() {
        let width = 100
        let height = 200
        let bytesPerRow = width * 4
        let bufferA = [UInt8](repeating: 42, count: height * bytesPerRow)
        var bufferB = bufferA
        // Modify pixels inside top 6% status bar (rows 0..11) — hash MUST stay identical.
        for row in 0..<12 {
            bufferB[row * bytesPerRow + 10] = 255
        }
        let hashA = bufferA.withUnsafeBytes { ptr in
            FrameHashMask.hashBGRA(baseAddress: ptr.baseAddress!, width: width, height: height, bytesPerRow: bytesPerRow)
        }
        let hashB = bufferB.withUnsafeBytes { ptr in
            FrameHashMask.hashBGRA(baseAddress: ptr.baseAddress!, width: width, height: height, bytesPerRow: bytesPerRow)
        }
        XCTAssertNotNil(hashA)
        XCTAssertEqual(hashA, hashB, "Clock/status-bar pixel changes in top 6% must not alter frame hash")

        // Modify a pixel well below status bar (row 50) — hash MUST change.
        bufferB[50 * bytesPerRow + 10] = 200
        let hashC = bufferB.withUnsafeBytes { ptr in
            FrameHashMask.hashBGRA(baseAddress: ptr.baseAddress!, width: width, height: height, bytesPerRow: bytesPerRow)
        }
        XCTAssertNotEqual(hashA, hashC, "Content pixel changes below status bar must alter frame hash")
    }

    func testRubberBandSnapBackDoesNotFalsePositiveAsObserved() async {
        // Simulates Photos edge swipe: baseline 10 -> bounce 11, 12 -> snaps back to 10 and stays at 10.
        final class FakeClock: @unchecked Sendable {
            var ms: Double = 0
            var idx = 0
            let seq = [11, 12, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10]
        }
        let clock = FakeClock()
        let result = await InputEffectPoller.waitForEffect(
            before: 10,
            budgetMs: 400,
            settleMs: 120,
            pollIntervalMs: 16,
            nowMs: { clock.ms },
            sleepMs: { step in clock.ms += Double(step) },
            readHash: {
                let value = clock.seq[min(clock.idx, clock.seq.count - 1)]
                clock.idx += 1
                return value
            }
        )
        XCTAssertFalse(result.changed, "Rubber-band snap-back must not report observed change")
        XCTAssertEqual(result.finalHash, 10)
        // Early-exited once settled back at baseline, well under 400ms.
        XCTAssertLessThan(clock.ms, 300)
    }

    func testGenuineSettledSwipeEarlyExitsAsObserved() async {
        final class FakeClock: @unchecked Sendable {
            var ms: Double = 0
            var idx = 0
            let seq = [11, 12, 20, 20, 20, 20, 20, 20, 20, 20, 20, 20]
        }
        let clock = FakeClock()
        let result = await InputEffectPoller.waitForEffect(
            before: 10,
            budgetMs: 400,
            settleMs: 120,
            pollIntervalMs: 16,
            nowMs: { clock.ms },
            sleepMs: { step in clock.ms += Double(step) },
            readHash: {
                let value = clock.seq[min(clock.idx, clock.seq.count - 1)]
                clock.idx += 1
                return value
            }
        )
        XCTAssertTrue(result.changed)
        XCTAssertEqual(result.finalHash, 20)
        XCTAssertLessThan(clock.ms, 300)
    }

    func testAccessibilitySearchMatchesAnyRolePastCap() {
        let search = AccessibilitySearch(["label": "Privacy", "type": "Cell"])
        XCTAssertTrue(search.matchesAnyRole(["type": "Cell", "AXLabel": "Privacy & Security"]))
        XCTAssertFalse(search.matchesAnyRole(["type": "Cell", "AXLabel": "Privately"]))
        XCTAssertFalse(search.matchesAnyRole(["type": "Button", "AXLabel": "Privacy"]))
    }

    func testTapExitsOnceItsChangeSettlesAndNeverSaysNoChangeEarly() async {
        // Snappy tap: changes on frame 2 and stabilizes for 2 consecutive frames -> exits in ~64ms (well under 400ms).
        final class TapClock: @unchecked Sendable {
            var ms: Double = 0
            var idx = 0
            let seq = [10, 20, 20, 20, 20]
        }
        let tapClock = TapClock()
        let tapResult = await InputEffectPoller.waitForEffect(
            before: 10,
            budgetMs: 400,
            settleMs: 0,
            pollIntervalMs: 16,
            adaptiveSettleMs: InputEffectPoller.defaultTapMinSettleMs,
            minStableFrames: 2,
            nowMs: { tapClock.ms },
            sleepMs: { step in tapClock.ms += Double(step) },
            readHash: {
                let value = tapClock.seq[min(tapClock.idx, tapClock.seq.count - 1)]
                tapClock.idx += 1
                return value
            }
        )
        XCTAssertTrue(tapResult.changed)
        XCTAssertEqual(tapResult.finalHash, 20)
        XCTAssertLessThanOrEqual(tapResult.elapsedMs, 80)

        // Active push-navigation animation on tap (every frame distinct): exits in ~64ms once 3 distinct frames confirm transition.
        final class PushClock: @unchecked Sendable {
            var ms: Double = 0
            var idx = 0
            let seq = [10, 21, 22, 23, 24, 25, 26]
        }
        let pushClock = PushClock()
        let pushResult = await InputEffectPoller.waitForEffect(
            before: 10,
            budgetMs: 400,
            settleMs: 0,
            pollIntervalMs: 16,
            adaptiveSettleMs: InputEffectPoller.defaultTapMinSettleMs,
            minStableFrames: 2,
            allowActiveTransitionExit: true,
            nowMs: { pushClock.ms },
            sleepMs: { step in pushClock.ms += Double(step) },
            readHash: {
                let value = pushClock.seq[min(pushClock.idx, pushClock.seq.count - 1)]
                pushClock.idx += 1
                return value
            }
        )
        XCTAssertTrue(pushResult.changed)
        XCTAssertLessThanOrEqual(pushResult.elapsedMs, 80)

        // A highlight that fades back to the baseline is not "no change": an app
        // that answers 600 ms later is still observed, and only a screen that
        // stays put for the whole window is called unchanged.
        final class LateClock: @unchecked Sendable {
            var ms: Double = 0
            let answersAt: Double
            let animates: Bool
            init(answersAt: Double, animates: Bool = false) {
                self.answersAt = answersAt
                self.animates = animates
            }
            func hash() -> Int {
                if ms >= answersAt { return animates ? 20 + Int(ms) : 20 }
                return ms < 32 ? 11 + Int(ms) : 10
            }
        }
        func tap(_ clock: LateClock) async -> InputEffectCheck {
            await InputEffectPoller.waitForEffect(
                before: 10,
                budgetMs: InputEffectPoller.defaultTapBudgetMs,
                settleMs: 0,
                pollIntervalMs: 16,
                adaptiveSettleMs: InputEffectPoller.defaultTapMinSettleMs,
                nowMs: { clock.ms },
                sleepMs: { step in clock.ms += Double(step) },
                readHash: { clock.hash() }
            )
        }
        let late = await tap(LateClock(answersAt: 600))
        XCTAssertTrue(late.changed)
        XCTAssertLessThan(late.elapsedMs, 700)
        // Still moving (a switch's spring): the change is answered, not waited out.
        let moving = await tap(LateClock(answersAt: 0, animates: true))
        XCTAssertTrue(moving.changed)
        XCTAssertLessThan(moving.elapsedMs, 450)
        let never = await tap(LateClock(answersAt: .infinity))
        XCTAssertFalse(never.changed)
        XCTAssertGreaterThanOrEqual(never.elapsedMs, InputEffectPoller.defaultTapBudgetMs)
    }

    func testFrameSettlerWaitsForQuiescenceAndWatchDetectsChange() async {
        final class SeqClock: @unchecked Sendable {
            var ms: Double = 0
            var idx = 0
            let stamps: [FrameStampSample]
            init(_ stamps: [FrameStampSample]) { self.stamps = stamps }
            func next() -> FrameStampSample {
                let s = stamps[min(idx, stamps.count - 1)]
                idx += 1
                return s
            }
        }
        // Screen animates (10 -> 11 -> 12) then stabilizes at 12.
        let settleClock = SeqClock([
            .init(hash: 10, frameSeq: 1),
            .init(hash: 11, frameSeq: 2),
            .init(hash: 12, frameSeq: 3),
            .init(hash: 12, frameSeq: 3),
            .init(hash: 12, frameSeq: 3),
            .init(hash: 12, frameSeq: 3),
            .init(hash: 12, frameSeq: 3),
            .init(hash: 12, frameSeq: 3),
        ])
        let settled = await FrameSettler.waitForSettle(
            quietMs: 64,
            timeoutMs: 1_000,
            waitForChange: true,
            pollIntervalMs: 16,
            nowMs: { settleClock.ms },
            sleepMs: { step in settleClock.ms += Double(step) },
            readStamp: { settleClock.next() }
        )
        XCTAssertTrue(settled.settled)
        XCTAssertTrue(settled.changed)
        XCTAssertEqual(settled.hash, 12)
        XCTAssertEqual(settled.frameSeq, 3)
        XCTAssertEqual(settled.changes, 2)

        // Watch waits for frame change from baseline hash 10 and settles at 20.
        let watchClock = SeqClock([
            .init(hash: 10, frameSeq: 1),
            .init(hash: 10, frameSeq: 1),
            .init(hash: 20, frameSeq: 2),
            .init(hash: 20, frameSeq: 2),
            .init(hash: 20, frameSeq: 2),
            .init(hash: 20, frameSeq: 2),
        ])
        let watched = await FrameSettler.waitForChange(
            sinceHash: 10,
            timeoutMs: 1_000,
            settleMs: 32,
            pollIntervalMs: 16,
            nowMs: { watchClock.ms },
            sleepMs: { step in watchClock.ms += Double(step) },
            readStamp: { watchClock.next() }
        )
        XCTAssertTrue(watched.changed)
        XCTAssertTrue(watched.settled)
        XCTAssertEqual(watched.hash, 20)
        XCTAssertEqual(watched.frameSeq, 2)
    }
}
