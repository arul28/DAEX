import CoreGraphics
import XCTest
@testable import ADENotchHelperCore

/// The stage's two contracts: the wire it shares with DAEX and the Windows
/// helper, and the gate that no input passes after a person takes over.
/// Headless: no window, no display, no event.
final class CopilotStageTests: XCTestCase {
    func testTheWireCarriesDrawingsAndRefusesWhatItCannotDoExactly() {
        XCTAssertEqual(
            CopilotCommand.parse(line: #"{"type":"ring","id":"a","x":-40,"y":12.5,"width":80,"height":24,"label":"1. Click\nSettings","tone":"amber"}"#),
            .ring(id: "a", rect: CGRect(x: -40, y: 12.5, width: 80, height: 24), label: "1. Click Settings", tone: .amber),
            "a display left of the main one has negative points, and a label is one line"
        )
        XCTAssertEqual(
            CopilotCommand.parse(line: #"{"type":"act","id":"b","epoch":7,"op":"press","key":"S","modifiers":["cmd","shift"]}"#),
            .act(id: "b", epoch: 7, .press(key: "s", modifiers: [.cmd, .shift]))
        )
        for refused in [
            #"{"type":"act","id":"b","op":"click","x":1,"y":2}"#, // no epoch: planned before any brake
            #"{"type":"act","id":"b","epoch":0,"op":"click","x":1,"y":2}"#,
            #"{"type":"act","id":"b","epoch":1,"op":"press","key":"w","modifiers":["hyper"]}"#, // would press a bare W
            #"{"type":"act","id":"b","epoch":1,"op":"click","x":1e9,"y":2}"#,
            #"{"type":"start","tag":0,"latchPath":"/tmp/x","brakePid":99}"#, // tag 0 is what a hand carries
            #"{"type":"start","tag":5,"latchPath":"/tmp/x"}"#, // no brake process
            #"{"type":"ring","id":"a","x":0,"y":0,"width":0,"height":9}"#,
            "not json",
        ] { XCTAssertNil(CopilotCommand.parse(line: refused), refused) }
    }

    func testTheStageNamesItsWindowsSoNoCaptureContainsItsOwnDrawing() throws {
        let line = CopilotStageEvent.windows([41, 977]).line
        XCTAssertEqual(line, #"{"type":"windows","windowIds":[41,977]}"# + "\n")
    }

    func testCopilotWindowsAmbiguityAndDevBundleIds() {
        let candidates = [
            CopilotAppCandidate(name: "Google Chrome", bundleId: "com.google.Chrome", pid: 101, aliases: ["Chrome"]),
            CopilotAppCandidate(name: "Google Chrome", bundleId: "com.google.Chrome.canary", pid: 102, aliases: ["Chrome"]),
            CopilotAppCandidate(name: "Visual Studio Code", bundleId: "com.microsoft.VSCode", pid: 103, aliases: ["Code"]),
        ]
        XCTAssertEqual(
            CopilotWindowMatcher.match(wanted: "Chrome", candidates: candidates),
            .ambiguous([candidates[0], candidates[1]]),
            "multiple running/installed matches must return structured ambiguity instead of app_missing"
        )
        XCTAssertEqual(
            CopilotWindowMatcher.match(wanted: "com.microsoft.VSCode", candidates: candidates),
            .unique(candidates[2])
        )
        XCTAssertEqual(
            CopilotWindowMatcher.match(wanted: "Code.app", candidates: candidates),
            .unique(candidates[2])
        )
        XCTAssertEqual(CopilotWindowMatcher.match(wanted: "MissingApp", candidates: candidates), .missing)
        XCTAssertTrue(CopilotWindowMatcher.isDaex("dev.ade.desktop"))
        XCTAssertTrue(CopilotWindowMatcher.isDaex("dev.daex.desktop"))
        XCTAssertTrue(CopilotWindowMatcher.isForbidden("dev.daex.notch"))
        XCTAssertFalse(CopilotWindowMatcher.isDaex("com.apple.Safari"))
    }

    func testCopilotDrawingRingBoundsClamping() {
        let canvas = CGSize(width: 1440, height: 900)
        // Edge-adjacent rect: expanded ring + halo margin must stay strictly inside canvas bounds.
        let edge = CopilotGeometry.clampRingRect(CGRect(x: 2, y: 2, width: 40, height: 24), inset: 7, margin: 10, canvasSize: canvas)
        XCTAssertTrue(edge.visible)
        XCTAssertTrue(edge.clipped)
        XCTAssertEqual(edge.state, "clipped")
        XCTAssertGreaterThanOrEqual(edge.rect.minX, 10)
        XCTAssertGreaterThanOrEqual(edge.rect.minY, 10)
        XCTAssertLessThanOrEqual(edge.rect.maxX, canvas.width - 10)
        XCTAssertLessThanOrEqual(edge.rect.maxY, canvas.height - 10)

        // Interior rect: unclipped.
        let inner = CopilotGeometry.clampRingRect(CGRect(x: 300, y: 200, width: 100, height: 40), inset: 7, margin: 10, canvasSize: canvas)
        XCTAssertTrue(inner.visible)
        XCTAssertFalse(inner.clipped)
        XCTAssertEqual(inner.state, "visible")
        XCTAssertEqual(inner.rect, CGRect(x: 293, y: 193, width: 114, height: 54))

        // Completely off-screen rect.
        let off = CopilotGeometry.clampRingRect(CGRect(x: 2000, y: 2000, width: 40, height: 20), inset: 7, margin: 10, canvasSize: canvas)
        XCTAssertFalse(off.visible)
        XCTAssertTrue(off.clipped)
        XCTAssertEqual(off.state, "off_screen")
    }

    func testWireParsesStrokesDragAndTypingFocusGuards() {
        XCTAssertEqual(
            CopilotCommand.parse(line: #"{"type":"strokes","id":"s1","strokes":[[[10,20],[30,40]]],"width":4,"tone":"emerald"}"#),
            .strokes(id: "s1", strokes: [[CGPoint(x: 10, y: 20), CGPoint(x: 30, y: 40)]], width: 4, label: nil, tone: .emerald)
        )
        XCTAssertEqual(
            CopilotCommand.parse(line: #"{"type":"strokes","id":"s2","points":[[0,0],[50,50]],"strokeWidth":99,"label":"Draw\nhere"}"#),
            .strokes(id: "s2", strokes: [[CGPoint(x: 0, y: 0), CGPoint(x: 50, y: 50)]], width: 24, label: "Draw here", tone: .cyan)
        )
        XCTAssertEqual(
            CopilotCommand.parse(line: #"{"type":"strokes","id":"s3","points":[{"x":-10,"y":5},{"x":20,"y":15}],"width":0.2}"#),
            .strokes(id: "s3", strokes: [[CGPoint(x: -10, y: 5), CGPoint(x: 20, y: 15)]], width: 1, label: nil, tone: .cyan)
        )
        XCTAssertEqual(
            CopilotCommand.parse(line: #"{"type":"act","id":"d1","epoch":2,"op":"drag","points":[[10,20],[50,60],[90,80]]}"#),
            .act(id: "d1", epoch: 2, .drag(points: [CGPoint(x: 10, y: 20), CGPoint(x: 50, y: 60), CGPoint(x: 90, y: 80)], modifiers: []))
        )
        XCTAssertEqual(
            CopilotCommand.parse(line: #"{"type":"act","id":"d2","epoch":2,"op":"drag","fromX":5,"fromY":10,"x":25,"y":30}"#),
            .act(id: "d2", epoch: 2, .drag(points: [CGPoint(x: 5, y: 10), CGPoint(x: 25, y: 30)], modifiers: []))
        )
        XCTAssertEqual(
            CopilotCommand.parse(line: #"{"type":"act","id":"t1","epoch":3,"op":"type","text":"hi","pid":4242,"windowId":77,"requireEditable":true}"#),
            .act(id: "t1", epoch: 3, .type("hi", expectedPid: 4242, expectedWindowId: 77, requireEditable: true))
        )
        XCTAssertEqual(CopilotCommand.parse(line: #"{"type":"ripple","x":-20,"y":40,"tone":"crimson"}"#), .ripple(at: CGPoint(x: -20, y: 40), tone: .crimson))
        XCTAssertEqual(CopilotCommand.parse(line: #"{"type":"clear"}"#), .clear(id: nil))
        XCTAssertEqual(CopilotCommand.parse(line: #"{"type":"clear","id":"s1"}"#), .clear(id: "s1"))
        XCTAssertNil(CopilotCommand.parse(line: #"{"type":"say","label":"   \n\t  "}"#))
        XCTAssertNil(CopilotCommand.parse(line: #"{"type":"strokes","id":"s4","points":[[1,2,3],[4,5]]}"#))
    }

    /// 200 rounds: one thread posts as fast as it can, another stops the epoch
    /// at a random moment. Nothing may post after the stop returns.
    func testFuzzNothingPostsAfterAPersonTakesOver() throws {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try Data(count: 8).write(to: file)
        defer { try? FileManager.default.removeItem(at: file) }
        let latch = try XCTUnwrap(CopilotLatchReader(path: file.path))
        let brake = try XCTUnwrap(FileHandle(forWritingTo: file))
        let gate = CopilotGate { latch.stoppedEpoch >= $0 }

        for epoch in UInt64(1)...200 {
            XCTAssertTrue(gate.open(epoch: epoch))
            let stop = Stop()
            let running = DispatchGroup()
            let started = DispatchSemaphore(value: 0)
            DispatchQueue.global(qos: .userInteractive).async(group: running) {
                for attempt in 0..<4_000 {
                    // Read first: a gesture that was already going out when the hand moved is not stray.
                    let stoppedBefore = stop.done
                    let posted = gate.post(epoch: epoch) {}
                    if posted, stoppedBefore { stop.stray += 1 }
                    if attempt == 0 { started.signal() }
                }
            }
            started.wait()
            usleep(UInt32.random(in: 0...200))
            var word = Int64(epoch).littleEndian
            try brake.seek(toOffset: 0)
            try brake.write(contentsOf: Data(bytes: &word, count: 8))
            stop.done = true
            running.wait()
            XCTAssertEqual(stop.stray, 0, "round \(epoch)")
            XCTAssertFalse(gate.post(epoch: epoch) { XCTFail("posted after the stop") })
            XCTAssertFalse(gate.open(epoch: epoch), "a stopped epoch never opens again")
        }
    }

    private final class Stop: @unchecked Sendable {
        private let lock = NSLock()
        private var flag = false
        var stray = 0
        var done: Bool {
            get { lock.withLock { flag } }
            set { lock.withLock { flag = newValue } }
        }
    }
}
