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

    func testWindowActsTargetAnExactWindowAndNeverAcceptAPathForAnApp() {
        XCTAssertEqual(
            CopilotCommand.parse(line: #"{"type":"act","id":"w1","epoch":4,"op":"window","action":"tile","app":"Safari","placement":"left","windowId":9921}"#),
            .act(id: "w1", epoch: 4, .window(action: "tile", app: "Safari", placement: "left", windowId: 9921))
        )
        XCTAssertEqual(
            CopilotCommand.parse(line: #"{"type":"act","id":"w2","epoch":4,"op":"window","action":"close","windowId":77}"#),
            .act(id: "w2", epoch: 4, .window(action: "close", app: nil, placement: nil, windowId: 77)),
            "an exact windowId may stand in for the app; the helper resolves and re-checks its owner"
        )
        XCTAssertEqual(
            CopilotCommand.parse(line: #"{"type":"act","id":"w3","epoch":4,"op":"window","action":"new_window","app":"Safari","placement":"left"}"#),
            .act(id: "w3", epoch: 4, .window(action: "new_window", app: "Safari", placement: "left", windowId: nil))
        )
        XCTAssertEqual(
            CopilotCommand.parse(line: #"{"type":"act","id":"w4","epoch":4,"op":"window","action":"focus","app":"Safari","placement":"left"}"#),
            .act(id: "w4", epoch: 4, .window(action: "focus", app: "Safari", placement: nil, windowId: nil))
        )
        for action in ["open", "focus", "minimize", "unfullscreen", "quit"] {
            XCTAssertNotNil(CopilotCommand.parse(line: #"{"type":"act","id":"w","epoch":1,"op":"window","action":"\#(action)","app":"Notes"}"#), action)
        }
        for refused in [
            #"{"type":"act","id":"w","epoch":1,"op":"window","action":"close"}"#, // neither app nor window
            #"{"type":"act","id":"w","epoch":1,"op":"window","action":"close","app":"","windowId":5}"#, // an app, if named, is a real name
            #"{"type":"act","id":"w","epoch":1,"op":"window","action":"open","app":"/Applications/Safari.app","windowId":5}"#,
            #"{"type":"act","id":"w","epoch":1,"op":"window","action":"open","app":"../Safari"}"#,
            #"{"type":"act","id":"w","epoch":1,"op":"window","action":"kill","app":"Safari"}"#,
            #"{"type":"act","id":"w","epoch":1,"op":"window","action":"tile","app":"Safari","placement":"middle"}"#,
            #"{"type":"act","id":"w","epoch":1,"op":"window","action":"focus","windowId":0}"#,
        ] { XCTAssertNil(CopilotCommand.parse(line: refused), refused) }

        let display = CGRect(x: 0, y: 0, width: 2560, height: 1440)
        XCTAssertEqual(CopilotGeometry.windowRegion(CGRect(x: 0, y: 25, width: 1280, height: 1415), display: display), "left")
        XCTAssertEqual(CopilotGeometry.windowRegion(CGRect(x: 1280, y: 25, width: 1280, height: 1415), display: display), "right")
        XCTAssertEqual(CopilotGeometry.windowRegion(CGRect(x: 0, y: 25, width: 2560, height: 1415), display: display), "full")
        XCTAssertEqual(CopilotGeometry.windowRegion(CGRect(x: 640, y: 200, width: 1280, height: 900), display: display), "center")
        XCTAssertEqual(CopilotGeometry.windowRegion(CGRect(x: -2560 + 1280, y: 0, width: 1280, height: 1400), display: CGRect(x: -2560, y: 0, width: 2560, height: 1440)), "right")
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
        XCTAssertFalse(CopilotWindowMatcher.isForbidden("dev.ade.desktop"))
        XCTAssertFalse(CopilotWindowMatcher.isForbidden("dev.daex.desktop"))
        XCTAssertFalse(CopilotWindowMatcher.isForbidden("DAEX"))
        XCTAssertTrue(CopilotWindowMatcher.isForbidden("dev.daex.notch"))
        XCTAssertTrue(CopilotWindowMatcher.isForbidden("ade-notch-helper"))
        XCTAssertTrue(CopilotWindowMatcher.isForbidden("1Password"))
        XCTAssertFalse(CopilotWindowMatcher.isForbidden("com.apple.Safari"))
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

    func testWireParsesExpectedWindowIdAcrossInputOpsAndProvenanceCommands() {
        XCTAssertEqual(
            CopilotCommand.parse(line: #"{"type":"act","id":"t2","epoch":5,"op":"type","text":"abc","expectedPid":1234,"expectedWindowId":8801,"requireEditable":true}"#),
            .act(id: "t2", epoch: 5, .type("abc", expectedPid: 1234, expectedWindowId: 8801, requireEditable: true))
        )
        XCTAssertEqual(
            CopilotCommand.parse(line: #"{"type":"act","id":"p1","epoch":5,"op":"press","key":"return","expectedPid":1234,"expectedWindowId":8801}"#),
            .act(id: "p1", epoch: 5, .press(key: "return", modifiers: [], expectedPid: 1234, expectedWindowId: 8801))
        )
        XCTAssertEqual(
            CopilotCommand.parse(line: #"{"type":"act","id":"c1","epoch":5,"op":"click","x":120,"y":240,"expectedPid":1234,"expectedWindowId":8801}"#),
            .act(id: "c1", epoch: 5, .click(at: CGPoint(x: 120, y: 240), right: false, count: 1, modifiers: [], expectedPid: 1234, expectedWindowId: 8801))
        )
        XCTAssertEqual(
            CopilotCommand.parse(line: #"{"type":"act","id":"c2","epoch":5,"op":"click","x":120,"y":240,"pid":1234,"windowId":8802}"#),
            .act(id: "c2", epoch: 5, .click(at: CGPoint(x: 120, y: 240), right: false, count: 1, modifiers: [], expectedPid: 1234, expectedWindowId: 8802))
        )
        XCTAssertEqual(
            CopilotCommand.parse(line: #"{"type":"act","id":"d3","epoch":5,"op":"drag","points":[[10,20],[30,40]],"expectedPid":1234,"expectedWindowId":8801}"#),
            .act(id: "d3", epoch: 5, .drag(points: [CGPoint(x: 10, y: 20), CGPoint(x: 30, y: 40)], modifiers: [], expectedPid: 1234, expectedWindowId: 8801))
        )
        XCTAssertEqual(
            CopilotCommand.parse(line: #"{"type":"act","id":"sc1","epoch":5,"op":"scroll","x":50,"y":60,"dx":0,"dy":-6,"expectedPid":1234,"expectedWindowId":8801}"#),
            .act(id: "sc1", epoch: 5, .scroll(at: CGPoint(x: 50, y: 60), dx: 0, dy: -6, expectedPid: 1234, expectedWindowId: 8801))
        )
        XCTAssertEqual(
            CopilotCommand.parse(line: #"{"type":"start","id":"st1","tag":42,"latchPath":"/tmp/latch","brakePid":999}"#),
            .start(tag: 42, latchPath: "/tmp/latch", brakePid: 999, id: "st1")
        )
        XCTAssertEqual(
            CopilotCommand.parse(line: #"{"type":"status","id":"stat1"}"#),
            .status(id: "stat1")
        )
    }

    func testFocusGuardFailsClosedOnWindowMismatchAndNilActiveWindow() {
        // Keyboard guard: nil activeWindowId MUST fail closed when expectedWindowId is specified.
        XCTAssertEqual(
            CopilotFocusGuard.verifyKeyboard(
                frontPid: 500, frontProtected: false, activeWindowId: nil,
                expectedPid: 500, expectedWindowId: 777, requireEditable: false, isEditable: { true }
            ),
            "focus_mismatch"
        )
        // Keyboard guard: sibling window with same PID but different windowId MUST fail closed.
        XCTAssertEqual(
            CopilotFocusGuard.verifyKeyboard(
                frontPid: 500, frontProtected: false, activeWindowId: 778,
                expectedPid: 500, expectedWindowId: 777, requireEditable: false, isEditable: { true }
            ),
            "focus_mismatch"
        )
        // Keyboard guard: exact PID + windowId succeeds.
        XCTAssertNil(
            CopilotFocusGuard.verifyKeyboard(
                frontPid: 500, frontProtected: false, activeWindowId: 777,
                expectedPid: 500, expectedWindowId: 777, requireEditable: true, isEditable: { true }
            )
        )
        // Pointer guard: decoy window under stale coordinates returns focus_mismatch + diagnostics.
        let decoy = CopilotFocusGuard.verifyPointerHit(
            hitOwner: "com.ade.desktop", hitPid: 999, hitWindowId: 111,
            expectedPid: 500, expectedWindowId: 777
        )
        XCTAssertEqual(decoy?.code, "focus_mismatch")
        XCTAssertEqual(decoy?.fields["hitOwner"] as? String, "com.ade.desktop")
        XCTAssertEqual(decoy?.fields["hitPid"] as? Int32, 999)
        XCTAssertEqual(decoy?.fields["hitWindowId"] as? UInt32, 111)
        XCTAssertEqual(decoy?.fields["expectedPid"] as? Int32, 500)
        XCTAssertEqual(decoy?.fields["expectedWindowId"] as? UInt32, 777)
        // Pointer guard: nil hit window fails closed when expectedWindowId is supplied.
        let missing = CopilotFocusGuard.verifyPointerHit(
            hitOwner: nil, hitPid: nil, hitWindowId: nil,
            expectedPid: nil, expectedWindowId: 777
        )
        XCTAssertEqual(missing?.code, "focus_mismatch")
        // Pointer guard: exact match passes.
        XCTAssertNil(
            CopilotFocusGuard.verifyPointerHit(
                hitOwner: "com.apple.Safari", hitPid: 500, hitWindowId: 777,
                expectedPid: 500, expectedWindowId: 777
            )
        )
    }

    func testLayerAboveZeroMenuAndPopoverHitTestAndFailClosedOcclusion() {
        let point = CGPoint(x: 420, y: 260)
        let screen = CGRect(x: 0, y: 0, width: 1440, height: 900)
        let ownPid: Int32 = 9001

        let safariLayer0 = CopilotWindowCandidate(
            windowId: 2000, pid: 200, layer: 0,
            bounds: CGRect(x: 0, y: 25, width: 1440, height: 875),
            owner: "com.apple.Safari", bundleId: "com.apple.Safari"
        )
        let textEditLayer0 = CopilotWindowCandidate(
            windowId: 1000, pid: 100, layer: 0,
            bounds: CGRect(x: 40, y: 60, width: 640, height: 500),
            owner: "com.apple.TextEdit", bundleId: "com.apple.TextEdit"
        )
        let textEditNSMenu = CopilotWindowCandidate(
            windowId: 1050, pid: 100, layer: 101,
            bounds: CGRect(x: 340, y: 180, width: 200, height: 220),
            owner: "com.apple.TextEdit", bundleId: "com.apple.TextEdit"
        )
        let textEditPopover = CopilotWindowCandidate(
            windowId: 1040, pid: 100, layer: 8,
            bounds: CGRect(x: 300, y: 150, width: 320, height: 240),
            owner: "com.apple.TextEdit", bundleId: "com.apple.TextEdit"
        )
        let ownOverlay = CopilotWindowCandidate(
            windowId: 9900, pid: ownPid, layer: 1000,
            bounds: screen, owner: "dev.daex.notch", bundleId: "dev.daex.notch"
        )
        let transparentOverlay = CopilotWindowCandidate(
            windowId: 9901, pid: 333, layer: 25,
            bounds: screen, alpha: 0.0, owner: "com.example.Overlay", bundleId: "com.example.Overlay"
        )
        let tinyChrome = CopilotWindowCandidate(
            windowId: 9902, pid: 100, layer: 25,
            bounds: CGRect(x: 418, y: 258, width: 8, height: 8),
            owner: "com.apple.TextEdit", bundleId: "com.apple.TextEdit"
        )
        let systemChrome = CopilotWindowCandidate(
            windowId: 9903, pid: 77, layer: 25,
            bounds: CGRect(x: 0, y: 0, width: 1440, height: 300),
            owner: "com.apple.controlcenter", bundleId: "com.apple.controlcenter"
        )

        // 1. Active-PID NSMenu (layer 101) floating over Safari (layer 0) beats Safari, skipping own/transparent/tiny/system overlays.
        let menuHit = CopilotFocusGuard.hitTestWindow(
            at: point,
            windows: [ownOverlay, transparentOverlay, tinyChrome, systemChrome, textEditNSMenu, safariLayer0],
            frontmostPid: 100,
            ownPid: ownPid,
            screenBounds: screen
        )
        XCTAssertEqual(menuHit, CopilotWindowHit(owner: "com.apple.TextEdit", pid: 100, windowId: 1050, layer: 101))
        XCTAssertNil(
            CopilotFocusGuard.verifyPointerHit(
                hitOwner: menuHit?.owner, hitPid: menuHit?.pid, hitWindowId: menuHit?.windowId,
                expectedPid: 100, expectedWindowId: 1050
            )
        )

        // 2. Active-PID NSPopover / NSSavePanel sheet (layer 8) floating over Safari (layer 0) beats Safari.
        let popoverHit = CopilotFocusGuard.hitTestWindow(
            at: point,
            windows: [ownOverlay, textEditPopover, safariLayer0],
            frontmostPid: 100,
            ownPid: ownPid,
            screenBounds: screen
        )
        XCTAssertEqual(popoverHit, CopilotWindowHit(owner: "com.apple.TextEdit", pid: 100, windowId: 1040, layer: 8))

        // 3. Open AppKit NSMenu (layer 101) from sandboxed open/save XPC service beats background Safari (layer 0).
        let xpcSaveMenu = CopilotWindowCandidate(
            windowId: 5050, pid: 555, layer: 101,
            bounds: CGRect(x: 340, y: 180, width: 200, height: 220),
            owner: "com.apple.appkit.xpc.openAndSavePanelService",
            bundleId: "com.apple.appkit.xpc.openAndSavePanelService"
        )
        let xpcHit = CopilotFocusGuard.hitTestWindow(
            at: point,
            windows: [xpcSaveMenu, safariLayer0],
            frontmostPid: 100,
            ownPid: ownPid,
            screenBounds: screen
        )
        XCTAssertEqual(xpcHit, CopilotWindowHit(owner: "com.apple.appkit.xpc.openAndSavePanelService", pid: 555, windowId: 5050, layer: 101))

        // 4. Cross-app layer == 0 occlusion MUST fail closed (Safari in front of TextEdit -> hits Safari -> focus_mismatch).
        let occludedHit = CopilotFocusGuard.hitTestWindow(
            at: point,
            windows: [ownOverlay, safariLayer0, textEditLayer0],
            frontmostPid: 100,
            ownPid: ownPid,
            screenBounds: screen
        )
        XCTAssertEqual(occludedHit, CopilotWindowHit(owner: "com.apple.Safari", pid: 200, windowId: 2000, layer: 0))
        let mismatch = CopilotFocusGuard.verifyPointerHit(
            hitOwner: occludedHit?.owner, hitPid: occludedHit?.pid, hitWindowId: occludedHit?.windowId,
            expectedPid: 100, expectedWindowId: 1000
        )
        XCTAssertEqual(mismatch?.code, "focus_mismatch")
        XCTAssertEqual(mismatch?.fields["hitPid"] as? Int32, 200)

        // 5. Protected app at layer > 0 (e.g. 1Password Quick Access / SecurityAgent) floating over Safari MUST fail closed!
        let onePasswordPopup = CopilotWindowCandidate(
            windowId: 7700, pid: 700, layer: 25,
            bounds: CGRect(x: 280, y: 180, width: 420, height: 200),
            owner: "com.agilebits.onepassword7", bundleId: "com.agilebits.onepassword7",
            isProtected: true
        )
        let protectedHit = CopilotFocusGuard.hitTestWindow(
            at: point,
            windows: [onePasswordPopup, safariLayer0],
            frontmostPid: 200,
            ownPid: ownPid,
            screenBounds: screen
        )
        XCTAssertEqual(protectedHit, CopilotWindowHit(owner: "com.agilebits.onepassword7", pid: 700, windowId: 7700, layer: 25))
        XCTAssertEqual(
            CopilotFocusGuard.verifyPointerHit(
                hitOwner: protectedHit?.owner, hitPid: protectedHit?.pid, hitWindowId: protectedHit?.windowId,
                expectedPid: 200, expectedWindowId: 2000
            )?.code,
            "focus_mismatch"
        )
    }

    func testVerifyPointerHitMenuBarXpcPanelAndSamePidLayerPopups() {
        // 1. Top menu bar: allowed when frontmostPid == expectedPid and no occluding window covers it.
        XCTAssertNil(
            CopilotFocusGuard.verifyPointerHit(
                hitOwner: nil, hitPid: nil, hitWindowId: nil,
                expectedPid: 100, expectedWindowId: 1000,
                hitLayer: nil, frontmostPid: 100, frontProtected: false, isMenuBarPoint: true
            )
        )
        // Top menu bar MUST fail closed when another app stole focus (frontmostPid != expectedPid).
        XCTAssertEqual(
            CopilotFocusGuard.verifyPointerHit(
                hitOwner: nil, hitPid: nil, hitWindowId: nil,
                expectedPid: 100, expectedWindowId: 1000,
                hitLayer: nil, frontmostPid: 200, frontProtected: false, isMenuBarPoint: true
            )?.code,
            "focus_mismatch"
        )
        // Top menu bar MUST fail closed when frontmost app is protected.
        XCTAssertEqual(
            CopilotFocusGuard.verifyPointerHit(
                hitOwner: nil, hitPid: nil, hitWindowId: nil,
                expectedPid: 100, expectedWindowId: 1000,
                hitLayer: nil, frontmostPid: 100, frontProtected: true, isMenuBarPoint: true
            )?.code,
            "focus_mismatch"
        )
        // Top menu bar MUST fail closed when an occluding window covers it (hitWindowId != nil).
        XCTAssertEqual(
            CopilotFocusGuard.verifyPointerHit(
                hitOwner: "com.apple.Safari", hitPid: 200, hitWindowId: 2000,
                expectedPid: 100, expectedWindowId: 1000,
                hitLayer: 0, frontmostPid: 100, frontProtected: false, isMenuBarPoint: true
            )?.code,
            "focus_mismatch"
        )

        // 2. Apple XPC openAndSavePanelService popup at layer 101: allowed when frontmostPid == expectedPid.
        XCTAssertNil(
            CopilotFocusGuard.verifyPointerHit(
                hitOwner: "com.apple.appkit.xpc.openAndSavePanelService", hitPid: 555, hitWindowId: 81,
                expectedPid: 100, expectedWindowId: 1000,
                hitLayer: 101, frontmostPid: 100, frontProtected: false, isMenuBarPoint: false
            )
        )
        // XPC openAndSavePanelService MUST fail closed when another app stole focus (frontmostPid != expectedPid).
        XCTAssertEqual(
            CopilotFocusGuard.verifyPointerHit(
                hitOwner: "com.apple.appkit.xpc.openAndSavePanelService", hitPid: 555, hitWindowId: 81,
                expectedPid: 100, expectedWindowId: 1000,
                hitLayer: 101, frontmostPid: 200, frontProtected: false, isMenuBarPoint: false
            )?.code,
            "focus_mismatch"
        )
        // XPC openAndSavePanelService MUST fail closed at layer == 0.
        XCTAssertEqual(
            CopilotFocusGuard.verifyPointerHit(
                hitOwner: "com.apple.appkit.xpc.openAndSavePanelService", hitPid: 555, hitWindowId: 81,
                expectedPid: 100, expectedWindowId: 1000,
                hitLayer: 0, frontmostPid: 100, frontProtected: false, isMenuBarPoint: false
            )?.code,
            "focus_mismatch"
        )

        // 3. Same-PID layer 101 NSMenu when hitWindowId != expectedWindowId: allowed when frontmost matches.
        XCTAssertNil(
            CopilotFocusGuard.verifyPointerHit(
                hitOwner: "com.apple.TextEdit", hitPid: 100, hitWindowId: 1050,
                expectedPid: 100, expectedWindowId: 1000,
                hitLayer: 101, frontmostPid: 100, frontProtected: false, isMenuBarPoint: false
            )
        )
        // Same-PID layer 0 sibling window (A5) MUST still fail closed!
        XCTAssertEqual(
            CopilotFocusGuard.verifyPointerHit(
                hitOwner: "com.apple.TextEdit", hitPid: 100, hitWindowId: 1001,
                expectedPid: 100, expectedWindowId: 1000,
                hitLayer: 0, frontmostPid: 100, frontProtected: false, isMenuBarPoint: false
            )?.code,
            "focus_mismatch"
        )
        // Cross-PID layer 101 popup MUST fail closed!
        XCTAssertEqual(
            CopilotFocusGuard.verifyPointerHit(
                hitOwner: "com.apple.Safari", hitPid: 200, hitWindowId: 2050,
                expectedPid: 100, expectedWindowId: 1000,
                hitLayer: 101, frontmostPid: 100, frontProtected: false, isMenuBarPoint: false
            )?.code,
            "focus_mismatch"
        )
        // Protected app at layer > 0 MUST fail closed even if frontmost matches expectedPid.
        XCTAssertEqual(
            CopilotFocusGuard.verifyPointerHit(
                hitOwner: "com.agilebits.onepassword7", hitPid: 700, hitWindowId: 7700,
                expectedPid: 100, expectedWindowId: 1000,
                hitLayer: 101, frontmostPid: 100, frontProtected: false, isMenuBarPoint: false
            )?.code,
            "focus_mismatch"
        )
    }

    func testKeyboardKeysAndModifierCoverage() {
        // Tab vs Backtab (Shift+Tab)
        let tab = CopilotKeys.resolve("tab")
        XCTAssertEqual(tab?.code, 48)
        XCTAssertEqual(tab?.impliedModifiers, [])

        let backtab = CopilotKeys.resolve("backtab")
        XCTAssertEqual(backtab?.code, 48)
        XCTAssertEqual(backtab?.impliedModifiers, [.shift])
        XCTAssertEqual(
            CopilotCommand.parse(line: #"{"type":"act","id":"k1","epoch":1,"op":"press","key":"backtab"}"#),
            .act(id: "k1", epoch: 1, .press(key: "backtab", modifiers: []))
        )

        // Full modifier chords and aliases
        XCTAssertEqual(
            CopilotCommand.parse(line: #"{"type":"act","id":"k2","epoch":1,"op":"press","key":"[","modifiers":["command","shift","alt","ctrl"]}"#),
            .act(id: "k2", epoch: 1, .press(key: "[", modifiers: [.cmd, .shift, .option, .control]))
        )

        // Navigation, function, bracket, arrow, and digit keys
        for key in [
            "home", "end", "pageup", "pagedown", "forwarddelete", "forward_delete",
            "left", "right", "up", "down", "[", "]", "0", "1", "9",
            "f1", "f2", "f3", "f4", "f5", "f6", "f7", "f8", "f9", "f10", "f11", "f12",
        ] {
            XCTAssertNotNil(CopilotKeys.code(key), "expected keycode for \(key)")
        }
        // Shifted symbol key `+` resolves to `kVK_ANSI_Equal` (24) with implied `.shift`.
        let plus = CopilotKeys.resolve("+")
        XCTAssertEqual(plus?.code, 24)
        XCTAssertEqual(plus?.impliedModifiers, [.shift])
    }

    func testKnownAppleCryptexBundleLookupAndExactPrecedence() {
        XCTAssertEqual(CopilotWindowMatcher.knownAppleBundleId(for: "Safari"), "com.apple.Safari")
        XCTAssertEqual(CopilotWindowMatcher.knownAppleBundleId(for: "Safari.app"), "com.apple.Safari")
        XCTAssertEqual(CopilotWindowMatcher.knownAppleBundleId(for: "Notes"), "com.apple.Notes")
        XCTAssertEqual(CopilotWindowMatcher.knownAppleBundleId(for: "Finder"), "com.apple.finder")
        XCTAssertEqual(CopilotWindowMatcher.knownAppleBundleId(for: "System Settings"), "com.apple.systempreferences")
        XCTAssertNil(CopilotWindowMatcher.knownAppleBundleId(for: "DAEX"))

        // Exact matcher must NOT fuzzily match Safari Technology Preview when "Safari" is requested.
        let running = [
            CopilotAppCandidate(name: "Safari Technology Preview", bundleId: "com.apple.SafariTechnologyPreview", pid: 401),
        ]
        XCTAssertEqual(CopilotWindowMatcher.matchExact(wanted: "Safari", candidates: running), .missing)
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

    func testCopyScreenshotWireAndNonSecurityScreenCapture() {
        XCTAssertEqual(
            CopilotCommand.parse(line: #"{"type":"copy_screenshot","id":"cs1","path":"/tmp/look-1.png","x":100,"y":200,"width":400,"height":300,"savePath":"/Users/a/Desktop/card.png"}"#),
            .copyScreenshot(id: "cs1", path: "/tmp/look-1.png", crop: CGRect(x: 100, y: 200, width: 400, height: 300), savePath: "/Users/a/Desktop/card.png")
        )
        XCTAssertEqual(
            CopilotCommand.parse(line: #"{"type":"copy_screenshot","id":"cs2","path":"/tmp/look-1.png"}"#),
            .copyScreenshot(id: "cs2", path: "/tmp/look-1.png", crop: nil, savePath: nil)
        )
        XCTAssertNil(CopilotCommand.parse(line: #"{"type":"copy_screenshot","id":"cs3","path":"../etc/passwd"}"#))
        XCTAssertNil(CopilotCommand.parse(line: #"{"type":"copy_screenshot","id":"cs4","path":"/tmp/look.png","savePath":"/tmp/../bad.png"}"#))
        XCTAssertFalse(CopilotWindowMatcher.isForbidden("com.apple.screencaptureui"))
        XCTAssertTrue(CopilotWindowMatcher.isForbidden("com.apple.SecurityAgent"))
        XCTAssertTrue(CopilotWindowMatcher.isForbidden("com.agilebits.onepassword7"))
    }

    func testAmbientFloatingOverlayFilterSkipsNotchWidgetsAndPreservesRealPopups() {
        let screen = CGRect(x: 0, y: 0, width: 1512, height: 982)
        // NotchNook idle hover canvas (layer=25, accessory, inactive, 1512x250 @ y=-1) -> MUST skip!
        XCTAssertTrue(CopilotFocusGuard.isAmbientFloatingOverlay(
            layer: 25, bounds: CGRect(x: 0, y: -1, width: 1512, height: 250), screen: screen,
            isRegularApp: false, isAppActive: false, isActiveOwner: false, bundleId: "lo.cafe.NotchNook"
        ))
        // Compact top notch pill strip (300x36 @ y=0, accessory, inactive) -> MUST skip!
        XCTAssertTrue(CopilotFocusGuard.isAmbientFloatingOverlay(
            layer: 25, bounds: CGRect(x: 600, y: 0, width: 300, height: 36), screen: screen,
            isRegularApp: false, isAppActive: false, isActiveOwner: false, bundleId: "com.example.NotchWidget"
        ))
        // Open NSMenu (layer=101) -> NEVER skip!
        XCTAssertFalse(CopilotFocusGuard.isAmbientFloatingOverlay(
            layer: 101, bounds: CGRect(x: 0, y: 0, width: 1512, height: 250), screen: screen,
            isRegularApp: false, isAppActive: false, isActiveOwner: false, bundleId: "com.apple.TextEdit"
        ))
        // Active Spotlight / Raycast launcher -> NEVER skip!
        XCTAssertFalse(CopilotFocusGuard.isAmbientFloatingOverlay(
            layer: 23, bounds: CGRect(x: 416, y: 160, width: 680, height: 430), screen: screen,
            isRegularApp: false, isAppActive: true, isActiveOwner: false, bundleId: "com.apple.Spotlight"
        ))
        // Narrow menu-bar popover (CleanMyMac/Pearcleaner dropdown) -> NEVER skip!
        XCTAssertFalse(CopilotFocusGuard.isAmbientFloatingOverlay(
            layer: 25, bounds: CGRect(x: 1080, y: 34, width: 360, height: 420), screen: screen,
            isRegularApp: false, isAppActive: false, isActiveOwner: false, bundleId: "com.macpaw.CleanMyMac"
        ))
        // XPC openAndSavePanelService -> NEVER skip!
        XCTAssertFalse(CopilotFocusGuard.isAmbientFloatingOverlay(
            layer: 25, bounds: CGRect(x: 0, y: 0, width: 1512, height: 250), screen: screen,
            isRegularApp: false, isAppActive: false, isActiveOwner: false, bundleId: "com.apple.appkit.xpc.openAndSavePanelService"
        ))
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
