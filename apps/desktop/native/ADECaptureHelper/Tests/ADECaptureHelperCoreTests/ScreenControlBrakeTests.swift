import XCTest
@testable import ADECaptureHelperCore

/// The safety contract of the screen control's brake: what counts as a person, and
/// that a stop is final. No event tap and no real input: pure state.
final class ScreenControlBrakeTests: XCTestCase {
    private func armed(_ policy: ScreenControlBrakePolicy, epoch: UInt64 = 1) -> ScreenControlBrakeDetector {
        var detector = ScreenControlBrakeDetector(lastPhysicalAt: 0)
        detector.arm(epoch: epoch, policy: policy)
        return detector
    }

    func testEveryHandStopsAnActingScreenControlAndADeskBumpDoesNot() {
        for (input, cause) in [
            (ScreenControlPhysicalInput.click, ScreenControlBrakeCause.click), (.scroll, .scroll),
            (.key(code: 0, repeated: false), .key), (.modifierDown, .key), (.move(dx: 5, dy: 5), .mouseMove),
        ] {
            var detector = armed(.acting)
            XCTAssertEqual(detector.consume(input, synthetic: false, at: 1), cause)
        }
        var bump = armed(.acting)
        XCTAssertNil(bump.consume(.move(dx: 6, dy: 0), synthetic: false, at: 1), "six points is the limit, not past it")
        XCTAssertNil(bump.consume(.move(dx: 6, dy: 0), synthetic: false, at: 2), "a second bump later starts again")
        XCTAssertEqual(bump.consume(.move(dx: 1, dy: 0), synthetic: false, at: 2.1), .mouseMove, "a slow hand adds up")
    }

    func testTeachingLeavesTheMouseToThePersonAndOnlyDoubleEscapeEndsIt() {
        var detector = armed(.teach)
        for input in [ScreenControlPhysicalInput.click, .scroll, .move(dx: 400, dy: 0), .modifierDown, .key(code: 0, repeated: false)] {
            XCTAssertNil(detector.consume(input, synthetic: false, at: 1))
        }
        XCTAssertNil(detector.consume(.key(code: 53, repeated: false), synthetic: false, at: 2))
        XCTAssertNil(detector.consume(.key(code: 53, repeated: true), synthetic: false, at: 2.2), "holding Escape is one press")
        XCTAssertNil(detector.consume(.key(code: 53, repeated: false), synthetic: false, at: 3.5), "too far apart")
        XCTAssertEqual(detector.consume(.key(code: 53, repeated: false), synthetic: false, at: 4.4), .doubleEscape)
    }

    func testReviewLetsTheMouseReachTheButtonsAndAnyKeyStopsIt() {
        var detector = armed(.review)
        XCTAssertNil(detector.consume(.move(dx: 300, dy: 80), synthetic: false, at: 1))
        XCTAssertNil(detector.consume(.click, synthetic: false, at: 1.1))
        XCTAssertEqual(detector.consume(.key(code: 53, repeated: false), synthetic: false, at: 1.2), .key)
    }

    /// 200 random sessions of DAEX's own input with a hand somewhere in them:
    /// never a stop before the hand, always one at it, and none after it.
    func testFuzzStopsExactlyAtTheFirstHandAndOnlyOnce() {
        var random = SystemRandomNumberGenerator()
        for round in 0..<200 {
            var detector = armed(.acting, epoch: UInt64(round + 1))
            let hand = Int.random(in: 0..<40, using: &random)
            var stops: [Int] = []
            var now = 1.0
            for step in 0..<60 {
                now += Double.random(in: 0.0001...0.2, using: &random)
                let physical = step == hand || (step > hand && Bool.random(using: &random))
                let input: ScreenControlPhysicalInput = [
                    .click, .scroll, .key(code: Int64.random(in: 0...120, using: &random), repeated: false),
                    .move(dx: Double.random(in: 7...900, using: &random), dy: Double.random(in: -900...900, using: &random)),
                ].randomElement(using: &random)!
                if detector.consume(input, synthetic: !physical, at: now) != nil { stops.append(step) }
            }
            XCTAssertEqual(stops, [hand], "round \(round)")
            XCTAssertNil(detector.policy, "a stopped brake stays stopped until it is armed again")
        }
    }

    func testTheLatchNeverMovesBackAndRefusesALinkedFile() throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        let file = folder.appendingPathComponent("latch")
        try Data(count: 8).write(to: file)
        let latch = try XCTUnwrap(ScreenControlLatchWriter(path: file.path))
        latch.trip(epoch: 7)
        latch.trip(epoch: 3)
        XCTAssertEqual(try Data(contentsOf: file), Data([7, 0, 0, 0, 0, 0, 0, 0]))

        let link = folder.appendingPathComponent("link")
        try FileManager.default.createSymbolicLink(at: link, withDestinationURL: file)
        XCTAssertNil(ScreenControlLatchWriter(path: link.path))
    }
}
