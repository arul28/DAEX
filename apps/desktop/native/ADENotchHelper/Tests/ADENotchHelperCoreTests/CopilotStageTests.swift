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
