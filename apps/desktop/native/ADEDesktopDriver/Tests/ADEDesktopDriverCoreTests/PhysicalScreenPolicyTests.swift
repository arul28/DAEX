import XCTest
@testable import ADEDesktopDriverCore

/// The gates of the physical-screen mode: who allowed it, and what input may
/// reach. No test here starts a capture, posts an event or lists a window.
final class PhysicalScreenPolicyTests: XCTestCase {
    private let now = Date(timeIntervalSince1970: 1_700_000_000)

    private func consent(_ json: String) -> PhysicalScreenConsent? {
        PhysicalScreenConsent.parse(Data(json.utf8), now: now)
    }

    func testOnlyACompleteUnexpiredRecordIsConsent() {
        XCTAssertEqual(
            consent(#"{"version":1,"allow":true,"control":false,"expiresAtMs":null}"#),
            PhysicalScreenConsent(control: false, expiresAtMs: nil)
        )
        XCTAssertEqual(consent(#"{"version":1,"allow":true,"control":true,"expiresAtMs":1700000001000}"#)?.control, true)
        for refused in [
            "", "{}", #"{"allow":true}"#,
            #"{"version":1,"allow":false,"control":true,"expiresAtMs":null}"#,
            #"{"version":1,"allow":"true","control":true,"expiresAtMs":null}"#,
            #"{"version":1,"allow":true,"control":true}"#,
            #"{"version":1,"allow":true,"control":true,"expiresAtMs":"never"}"#,
            #"{"version":1,"allow":true,"control":true,"expiresAtMs":1700000000000}"#,
            #"{"version":2,"allow":true,"control":true,"expiresAtMs":null}"#,
        ] {
            XCTAssertNil(consent(refused), refused)
        }
    }

    func testPointsStayOnTheTarget() {
        let frame = CGRect(x: -1920, y: 100, width: 1920, height: 1080)
        XCTAssertEqual(PhysicalInputGate.globalPoint(x: 0, y: 0, in: frame), CGPoint(x: -1920, y: 100))
        // The far edge is the next display's first pixel.
        XCTAssertEqual(PhysicalInputGate.globalPoint(x: 1920, y: 1080, in: frame), CGPoint(x: -1, y: 1179))
        XCTAssertNil(PhysicalInputGate.globalPoint(x: 1921, y: 0, in: frame))
        XCTAssertNil(PhysicalInputGate.globalPoint(x: -1, y: 0, in: frame))
        XCTAssertNil(PhysicalInputGate.globalPoint(x: .nan, y: 0, in: frame))
    }

    func testPointerReachesOnlyTheSelectedWindowAndNeverTheNotice() {
        func allows(_ target: PhysicalScreenTarget, _ hit: PhysicalInputGate.Hit?) -> Bool {
            PhysicalInputGate.allowsPointer(target: target, hit: hit, targetPid: 50, attached: [8], ownPid: 99)
        }
        let window = PhysicalScreenTarget.window(7)
        XCTAssertTrue(allows(window, .init(windowId: 7, pid: 50, layer: 0)))
        XCTAssertTrue(allows(window, .init(windowId: 8, pid: 50, layer: 0)), "its sheet")
        XCTAssertTrue(allows(window, .init(windowId: 9, pid: 50, layer: 101)), "its app's menu")
        XCTAssertFalse(allows(window, .init(windowId: 9, pid: 50, layer: 0)), "another window of the app")
        XCTAssertFalse(allows(window, .init(windowId: 10, pid: 51, layer: 101)), "another app")
        XCTAssertFalse(allows(window, nil))
        XCTAssertTrue(allows(.display(1), .init(windowId: 10, pid: 51, layer: 0)))
        XCTAssertFalse(allows(.display(1), .init(windowId: 3, pid: 99, layer: 25)), "the sharing notice")
    }

    func testAWindowSharesPictureHoldsExactlyWhatAClickCanReach() {
        let frame = CGRect(x: 100, y: 100, width: 800, height: 600)
        func row(_ id: UInt32, pid: Int32, layer: Int, alpha: Double = 1, at rect: CGRect = CGRect(x: 200, y: 200, width: 100, height: 100)) -> PhysicalInputGate.Listing {
            .init(windowId: id, pid: pid, layer: layer, alpha: alpha, frame: rect)
        }
        let shown = PhysicalInputGate.pictureWindows(
            targetId: 7, targetPid: 50, targetFrame: frame, attached: [8],
            onScreen: [
                row(7, pid: 50, layer: 0, at: frame),
                row(8, pid: 50, layer: 0),
                row(9, pid: 50, layer: 101),
                row(11, pid: 50, layer: 0),
                row(12, pid: 51, layer: 101),
                row(13, pid: 50, layer: 101, alpha: 0),
                row(14, pid: 50, layer: 101, at: CGRect(x: 2000, y: 0, width: 50, height: 50)),
                row(15, pid: 99, layer: 25),
            ],
            ownPid: 99
        )
        // The window, its sheet and its app's menu over it; never another window
        // of the app, another app, a hidden or far-off menu, or the notice.
        XCTAssertEqual(shown, [7, 8, 9])
        XCTAssertEqual(
            PhysicalInputGate.sourceRect(frame: CGRect(x: -1500, y: 120, width: 800, height: 600), displayBounds: CGRect(x: -1920, y: 0, width: 1920, height: 1080)),
            CGRect(x: 420, y: 120, width: 800, height: 600)
        )
    }

    func testKeysNeedTheFocusInsideTheTarget() {
        let frame = CGRect(x: 0, y: 0, width: 1000, height: 800)
        func allows(
            _ target: PhysicalScreenTarget,
            pid: Int32? = 50,
            window: UInt32? = 7,
            focused: CGRect? = CGRect(x: 10, y: 10, width: 100, height: 100),
            displays: Int = 2
        ) -> Bool {
            PhysicalInputGate.allowsKeys(
                target: target, frontmostPid: pid, focusedWindowId: window, focusedFrame: focused,
                targetPid: 50, attached: [8], targetFrame: frame, displayCount: displays
            )
        }
        XCTAssertTrue(allows(.window(7)))
        XCTAssertTrue(allows(.window(7), window: 8))
        XCTAssertFalse(allows(.window(7), window: 9))
        XCTAssertFalse(allows(.window(7), window: nil))
        XCTAssertFalse(allows(.window(7), pid: 51))
        XCTAssertTrue(allows(.display(1)))
        XCTAssertFalse(allows(.display(1), focused: CGRect(x: 1500, y: 10, width: 100, height: 100)))
        XCTAssertFalse(allows(.display(1), focused: nil))
        XCTAssertTrue(allows(.display(1), focused: nil, displays: 1))
    }
}
