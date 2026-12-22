import XCTest
@testable import ADESimHelperCore

final class ProtocolTests: XCTestCase {
    private func parse(_ line: String) -> Result<SimHelperCommand, SimHelperParseFailure> {
        SimHelperCommandParser.parse(line: line)
    }

    private func command(_ line: String, file: StaticString = #filePath, line lineNumber: UInt = #line) throws -> SimHelperCommand {
        switch parse(line) {
        case let .success(command): return command
        case let .failure(failure):
            XCTFail("Expected a command, got \(failure)", file: file, line: lineNumber)
            throw XCTSkip("unreachable")
        }
    }

    func testParsesTouchInDevicePoints() throws {
        let parsed = try command(#"{"type":"touch","id":"a","udid":"U","phase":"begin","x":100,"y":250.5}"#)
        XCTAssertEqual(parsed, .touch(id: "a", udid: "U", phase: .begin, point: DevicePoint(x: 100, y: 250.5)))
        XCTAssertEqual(parsed.udid, "U")
        XCTAssertEqual(parsed.id, "a")

        // Which picture the point is on: a viewer's frame point by default (an
        // older ADE sends no `space`), an agent's screen point when it says so.
        guard case let .touch(_, _, _, framePoint) = parsed else { return XCTFail("Expected a touch") }
        XCTAssertEqual(framePoint.space, .frame)
        let screenTouch = try command(#"{"type":"touch","id":"b","udid":"U","phase":"begin","x":1,"y":2,"space":"screen"}"#)
        guard case let .touch(_, _, _, screenPoint) = screenTouch else { return XCTFail("Expected a touch") }
        XCTAssertEqual(screenPoint.space, .screen)
        guard case let .success(.scroll(_, _, _, _, anchor, scrollSpace, _)) = parse(
            #"{"type":"scroll","id":"c","udid":"U","deltaX":0,"deltaY":1,"anchorX":5,"anchorY":6,"space":"screen"}"#
        ) else { return XCTFail("Expected a scroll") }
        XCTAssertEqual(scrollSpace, .screen)
        XCTAssertEqual(anchor?.space, .screen)
        guard case .failure(.invalid) = parse(#"{"type":"touch","id":"d","udid":"U","phase":"begin","x":1,"y":2,"space":"picture"}"#) else {
            return XCTFail("An unknown space must be refused, not read as frame")
        }
    }

    func testParsesEveryCommandType() throws {
        let lines = [
            #"{"type":"list-devices","id":"1"}"#,
            #"{"type":"capture-start","id":"2","udid":"U","fps":30,"scale":0.5}"#,
            #"{"type":"capture-start","id":"2b","udid":"U","fps":60,"scale":1,"bitrateKbps":2500,"profile":"remote","codec":"hevc","maxLongEdge":1600}"#,
            #"{"type":"capture-stop","id":"3","udid":"U"}"#,
            #"{"type":"capture-stop","id":"3b","udid":"U","profile":"remote"}"#,
            #"{"type":"force-keyframe","id":"3c","udid":"U","profile":"remote"}"#,
            #"{"type":"touch","id":"4","udid":"U","phase":"end","x":1,"y":2}"#,
            #"{"type":"multi-touch","id":"5","udid":"U","phase":"move","x1":1,"y1":2,"x2":3,"y2":4}"#,
            #"{"type":"swipe","id":"18","udid":"U","startX":300,"startY":400,"endX":80,"endY":400,"durationMs":180,"space":"screen","checkEffect":true}"#,
            #"{"type":"touch-path","id":"19","udid":"U","points":[{"x":10,"y":20,"atMs":0},{"x":40,"y":60,"atMs":16},{"x":90,"y":120,"atMs":32}],"space":"screen","checkEffect":true}"#,
            #"{"type":"tap","id":"20","udid":"U","x":120,"y":240,"space":"screen","checkEffect":true}"#,
            #"{"type":"settle","id":"21","udid":"U","quietMs":120,"timeoutMs":3000,"waitForChange":true}"#,
            #"{"type":"watch-frame","id":"22","udid":"U","sinceHash":"42","timeoutMs":4000,"settleMs":80}"#,
            #"{"type":"screenshot","id":"23","udid":"U","path":"/tmp/b.png","ifUnchangedHash":"99","ifUnchangedSeq":7}"#,
            #"{"type":"button","id":"6","udid":"U","name":"home"}"#,
            #"{"type":"key","id":"7","udid":"U","phase":"down","usage":40}"#,
            #"{"type":"type","id":"8","udid":"U","text":"hi"}"#,
            #"{"type":"scroll","id":"9","udid":"U","deltaX":0,"deltaY":-120}"#,
            #"{"type":"orientation","id":"10","udid":"U","value":3}"#,
            #"{"type":"ax-describe","id":"11","udid":"U"}"#,
            #"{"type":"ax-hit","id":"16","udid":"U","x":10,"y":20}"#,
            #"{"type":"ax-focused","id":"17","udid":"U"}"#,
            #"{"type":"ax-frontmost","id":"12","udid":"U"}"#,
            #"{"type":"screenshot","id":"13","udid":"U","path":"/tmp/a.png"}"#,
            #"{"type":"device-reset","id":"15","udid":"U"}"#,
            #"{"type":"quit","id":"14"}"#,
        ]
        for line in lines {
            switch parse(line) {
            case .success:
                continue
            case let .failure(failure):
                XCTFail("\(line) failed to parse: \(failure)")
            }
        }
    }

    /// ADE sends this around every power change so a session bound to the old
    /// boot is rebuilt. It names a device like any other device command.
    func testParsesDeviceReset() throws {
        let parsed = try command(#"{"type":"device-reset","id":"r","udid":"U"}"#)
        XCTAssertEqual(parsed, .deviceReset(id: "r", udid: "U"))
        XCTAssertEqual(parsed.udid, "U")
        XCTAssertEqual(parsed.id, "r")

        guard case let .failure(.invalid(id, message)) = parse(#"{"type":"device-reset","id":"q"}"#) else {
            return XCTFail("Expected a device-reset with no udid to be invalid")
        }
        XCTAssertEqual(id, "q")
        XCTAssertTrue(message.contains("udid"), message)
    }

    /// Version skew must not wedge an older helper.
    func testUnknownCommandIsReportedNotFatal() {
        guard case let .failure(.unknownCommand(id, type)) = parse(#"{"type":"teleport","id":"z"}"#) else {
            return XCTFail("Expected unknownCommand")
        }
        XCTAssertEqual(id, "z")
        XCTAssertEqual(type, "teleport")
    }

    func testJunkIsUnusableRatherThanAnError() {
        for line in ["", "   ", "not json", "[1,2,3]", #"{"no":"type"}"#] {
            guard case .failure(.unusable) = parse(line) else {
                return XCTFail("Expected \(line) to be unusable")
            }
        }
    }

    func testMissingUdidIsInvalid() {
        guard case let .failure(.invalid(id, message)) = parse(#"{"type":"touch","id":"q","phase":"begin","x":1,"y":1}"#) else {
            return XCTFail("Expected invalid")
        }
        XCTAssertEqual(id, "q")
        XCTAssertTrue(message.contains("udid"), message)
    }

    func testRejectsOutOfRangeValues() {
        let bad = [
            #"{"type":"capture-start","id":"1","udid":"U","fps":0}"#,
            #"{"type":"capture-start","id":"1","udid":"U","scale":2}"#,
            #"{"type":"orientation","id":"1","udid":"U","value":9}"#,
            #"{"type":"key","id":"1","udid":"U","phase":"down","usage":0}"#,
            #"{"type":"touch","id":"1","udid":"U","phase":"sideways","x":1,"y":1}"#,
        ]
        for line in bad {
            guard case .failure(.invalid) = parse(line) else {
                return XCTFail("Expected \(line) to be invalid")
            }
        }
    }

    /// A remote viewer's cap reaches the encoder only if `capture-start` carries
    /// it; the field is optional so an older caller keeps the helper default.
    func testCaptureStartCarriesAnOptionalBitrateCap() {
        guard case let .success(.captureStart(_, _, _, _, bitrateKbps, profile, codec, maxLongEdge)) = parse(
            #"{"type":"capture-start","id":"1","udid":"U","bitrateKbps":2500}"#
        ) else { return XCTFail("Expected success") }
        XCTAssertEqual(bitrateKbps, 2500)
        XCTAssertEqual(profile, .local)
        XCTAssertNil(codec)
        XCTAssertNil(maxLongEdge)

        guard case let .success(.captureStart(_, _, _, _, absent, _, _, _)) = parse(
            #"{"type":"capture-start","id":"1","udid":"U"}"#
        ) else { return XCTFail("Expected success") }
        XCTAssertNil(absent)
    }

    /// 0 lifts a running cap once the last remote viewer has left.
    func testCaptureStartAcceptsZeroToRemoveTheCap() {
        guard case let .success(.captureStart(_, _, _, _, bitrateKbps, _, _, _)) = parse(
            #"{"type":"capture-start","id":"1","udid":"U","bitrateKbps":0}"#
        ) else { return XCTFail("Expected success") }
        XCTAssertEqual(bitrateKbps, 0)
    }

    func testCaptureStartAndPostureParseIsolatedProfileAndAtomicOrientation() throws {
        let remote = try command(
            #"{"type":"capture-start","id":"r1","udid":"U","fps":60,"scale":0.75,"bitrateKbps":2500,"profile":"remote","codec":"hevc","maxLongEdge":1600}"#
        )
        guard case let .captureStart(_, _, fps, scale, bitrateKbps, profile, codec, maxLongEdge) = remote else {
            return XCTFail("Expected captureStart")
        }
        XCTAssertEqual(fps, 60)
        XCTAssertEqual(scale, 0.75)
        XCTAssertEqual(bitrateKbps, 2500)
        XCTAssertEqual(profile, .remote)
        XCTAssertEqual(codec, "hevc")
        XCTAssertEqual(maxLongEdge, 1600)

        let idr = try command(#"{"type":"force-keyframe","id":"k1","udid":"U","profile":"remote"}"#)
        XCTAssertEqual(idr, .forceKeyframe(id: "k1", udid: "U", profile: .remote))

        let posture = try command(#"{"type":"posture","id":"p1","udid":"U","angle":180,"orientationValue":4}"#)
        XCTAssertEqual(posture, .posture(id: "p1", udid: "U", pose: nil, angle: 180, orientationValue: 4))

        guard case .failure(.invalid) = parse(#"{"type":"posture","id":"p2","udid":"U","angle":180,"orientationValue":9}"#) else {
            return XCTFail("Out-of-range orientationValue must fail")
        }
        guard case .failure(.invalid) = parse(#"{"type":"capture-start","id":"r2","udid":"U","profile":"cloud"}"#) else {
            return XCTFail("Unknown stream profile must fail")
        }
        guard case .failure(.invalid) = parse(#"{"type":"capture-start","id":"r3","udid":"U","codec":"vp9"}"#) else {
            return XCTFail("Unknown video codec must fail")
        }
    }

    func testParsesLiveHingeAndTouchWithoutAnId() throws {
        let hinge = try command(#"{"type":"hinge-live","udid":"U","angle":124.5,"orientationValue":1,"pose":null}"#)
        XCTAssertEqual(hinge, .hingeLive(id: "", udid: "U", angle: 124.5, orientationValue: 1, pose: nil))
        XCTAssertTrue(hinge.isLiveInput)
        // A pose is its own angle, and a sensor may read past an end.
        XCTAssertEqual(
            try command(#"{"type":"hinge-live","id":"h","udid":"U","angle":77,"pose":"book"}"#),
            .hingeLive(id: "h", udid: "U", angle: 90, orientationValue: nil, pose: "book")
        )
        XCTAssertEqual(
            try command(#"{"type":"hinge-live","udid":"U","angle":181.2}"#),
            .hingeLive(id: "", udid: "U", angle: 180, orientationValue: nil, pose: nil)
        )
        // What DAEX sends for a turn alone.
        XCTAssertEqual(
            try command(#"{"type":"hinge-live","udid":"U","orientationValue":3}"#),
            .hingeLive(id: "", udid: "U", angle: nil, orientationValue: 3, pose: nil)
        )

        let touch = try command(#"{"type":"touch-live","udid":"U","g":12,"p":"move","scr":3,"s":[[8.5,0.25,0.5],[16,0.25,1.4,0.5,0.75]]}"#)
        XCTAssertEqual(touch, .touchLive(id: "", udid: "U", batch: LiveTouchBatch(
            gesture: 12, phase: .move, screenID: 3,
            samples: [
                LiveTouchSample(atMs: 8.5, points: [CGPoint(x: 0.25, y: 0.5)]),
                LiveTouchSample(atMs: 16, points: [CGPoint(x: 0.25, y: 1), CGPoint(x: 0.5, y: 0.75)]),
            ]
        )))
        XCTAssertTrue(touch.isLiveInput)
        _ = try command(#"{"type":"touch-live","udid":"U","g":12,"p":"cancel","s":[]}"#)
        XCTAssertFalse(try command(#"{"type":"touch","id":"t","udid":"U","phase":"begin","x":1,"y":2}"#).isLiveInput)

        // Nobody waits for an answer to a line without an id, so a bad one is
        // dropped; with an id it is refused like any other command.
        for body in [
            #""type":"touch-live","udid":"U","g":1,"p":"begin","s":[]"#,
            #""type":"touch-live","udid":"U","g":1,"p":"move","s":[[1,0.5]]"#,
            #""type":"touch-live","udid":"U","g":1,"p":"move","s":[[-1,0.5,0.5]]"#,
            #""type":"touch-live","udid":"U","g":1,"p":"hover","s":[[1,0.5,0.5]]"#,
            #""type":"hinge-live","udid":"U","angle":90,"pose":"flat""#,
            #""type":"hinge-live","udid":"U""#,
            #""type":"hinge-live","udid":"U","angle":"wide","orientationValue":3"#,
        ] {
            guard case .failure(.unusable) = parse("{\(body)}") else { return XCTFail("\(body) must be dropped") }
            guard case .failure(.invalid) = parse("{\(body),\"id\":\"x\"}") else { return XCTFail("\(body) must be refused") }
        }
    }

    func testRejectsAnOutOfRangeBitrateCap() {
        for kbps in [1, 50, 99, 25_000] {
            guard case .failure(.invalid) = parse(
                #"{"type":"capture-start","id":"1","udid":"U","bitrateKbps":\#(kbps)}"#
            ) else {
                return XCTFail("Expected bitrateKbps \(kbps) to be invalid")
            }
        }
    }

    /// Half an anchor is a caller bug, not a request to centre.
    func testScrollRejectsHalfAnAnchor() {
        guard case .failure(.invalid) = parse(#"{"type":"scroll","id":"1","udid":"U","deltaX":0,"deltaY":1,"anchorX":5}"#) else {
            return XCTFail("Expected invalid")
        }
        guard case let .success(.scroll(_, _, _, _, anchor, _, _)) = parse(
            #"{"type":"scroll","id":"1","udid":"U","deltaX":0,"deltaY":1,"anchorX":5,"anchorY":6}"#
        ) else { return XCTFail("Expected success") }
        XCTAssertEqual(anchor, DevicePoint(x: 5, y: 6))
    }

    func testParsesSwipeAndTouchPathContracts() throws {
        let swipe = try command(#"{"type":"swipe","id":"s","udid":"U","startX":330,"startY":430,"endX":70,"endY":430,"durationMs":180,"space":"screen","checkEffect":true}"#)
        guard case let .swipe(_, _, start, end, durationMs, checkEffect) = swipe else {
            return XCTFail("Expected swipe")
        }
        XCTAssertEqual(start, DevicePoint(x: 330, y: 430, space: .screen))
        XCTAssertEqual(end, DevicePoint(x: 70, y: 430, space: .screen))
        XCTAssertEqual(durationMs, 180)
        XCTAssertTrue(checkEffect)

        let path = try command(#"{"type":"touch-path","id":"p","udid":"U","points":[{"x":10,"y":20,"atMs":0},{"x":50,"y":80,"atMs":24}],"space":"screen"}"#)
        guard case let .touchPath(_, _, points, space, _, _) = path else {
            return XCTFail("Expected touch-path")
        }
        XCTAssertEqual(space, .screen)
        XCTAssertEqual(points.count, 2)
        XCTAssertEqual(points[1].atMs, 24)

        // Fewer than 2 points must be refused.
        guard case .failure(.invalid) = parse(#"{"type":"touch-path","id":"bad","udid":"U","points":[{"x":1,"y":2}]}"#) else {
            return XCTFail("Expected touch-path with < 2 points to fail")
        }
    }

    func testEventsEncodeAsSingleNdjsonLines() throws {
        let events: [SimHelperEvent] = [
            .ready(pid: 42),
            .ok(id: "1", payload: ["typed": 3]),
            .error(id: "2", code: "failed", message: "nope"),
            .captureStopped(udid: "U", reason: "requested"),
        ]
        for event in events {
            let encoded = try XCTUnwrap(event.encoded())
            XCTAssertTrue(encoded.hasSuffix("\n"))
            XCTAssertEqual(encoded.filter { $0 == "\n" }.count, 1)
            let object = try JSONSerialization.jsonObject(
                with: Data(encoded.utf8)
            ) as? [String: Any]
            XCTAssertNotNil(object?["type"])
        }
    }

    func testReadyAdvertisesTheProtocolVersion() throws {
        let encoded = try XCTUnwrap(SimHelperEvent.ready(pid: 7).encoded())
        let object = try XCTUnwrap(
            JSONSerialization.jsonObject(with: Data(encoded.utf8)) as? [String: Any]
        )
        XCTAssertEqual(object["protocol"] as? Int, SimHelperProtocol.version)
        // ADE sends live input only to a helper that says it takes it.
        let capabilities = try XCTUnwrap(object["capabilities"] as? [String])
        XCTAssertTrue(Set(["liveHinge", "liveTouch"]).isSubset(of: capabilities))
    }

    func testOkPayloadIsMergedNotNested() throws {
        let encoded = try XCTUnwrap(SimHelperEvent.ok(id: "9", payload: ["path": "/tmp/x.png"]).encoded())
        let object = try XCTUnwrap(
            JSONSerialization.jsonObject(with: Data(encoded.utf8)) as? [String: Any]
        )
        XCTAssertEqual(object["path"] as? String, "/tmp/x.png")
        XCTAssertEqual(object["id"] as? String, "9")
    }

    func testOversizedNumbersInSettleWatchAndScreenshotDoNotTrap() throws {
        // Oversized timeout/quiet values clamp safely instead of trapping Int(...).
        let settleCmd = try command(#"{"type":"settle","id":"s1","udid":"U","quietMs":1e100,"timeoutMs":1e100}"#)
        guard case let .settle(_, _, quietMs, timeoutMs, _) = settleCmd else {
            return XCTFail("Expected settle")
        }
        XCTAssertEqual(quietMs, FrameSettler.maxQuietMs)
        XCTAssertEqual(timeoutMs, FrameSettler.maxTimeoutMs)
        XCTAssertTrue(settleCmd.isNonBlockingObserver)

        // Oversized sinceSeq / ifUnchangedSeq must return .invalid instead of trapping UInt64(...).
        guard case .failure(.invalid) = parse(#"{"type":"watch-frame","id":"w1","udid":"U","sinceSeq":1e100}"#) else {
            return XCTFail("Expected watch-frame with oversized sinceSeq to fail")
        }
        guard case .failure(.invalid) = parse(#"{"type":"screenshot","id":"sc1","udid":"U","path":"/tmp/x.png","ifUnchangedSeq":1e100}"#) else {
            return XCTFail("Expected screenshot with oversized ifUnchangedSeq to fail")
        }

        let watchCmd = try command(#"{"type":"watch-frame","id":"w2","udid":"U","sinceSeq":42,"timeoutMs":1e100,"settleMs":1e100}"#)
        guard case let .watchFrame(_, _, _, sinceSeq, watchTimeout, watchSettle) = watchCmd else {
            return XCTFail("Expected watch-frame")
        }
        XCTAssertEqual(sinceSeq, 42)
        XCTAssertEqual(watchTimeout, FrameSettler.maxTimeoutMs)
        XCTAssertEqual(watchSettle, FrameSettler.maxQuietMs)
        XCTAssertTrue(watchCmd.isNonBlockingObserver)

        let tapCmd = try command(#"{"type":"tap","id":"t1","udid":"U","x":10,"y":20}"#)
        XCTAssertFalse(tapCmd.isNonBlockingObserver)
    }
}
