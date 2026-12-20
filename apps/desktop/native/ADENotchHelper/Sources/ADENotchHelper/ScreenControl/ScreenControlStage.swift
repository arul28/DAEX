import ADENotchHelperCore
import AppKit
import QuartzCore

/// `--screen-control-stage-v1`: draws on the person's own screen and posts the
/// screen control's guarded input. A child of DAEX; it ends when stdin closes.
///
///   --dry-run          no windows and no events (tests)
///   --display=<id>     also accept this DAEX virtual display (development)
///   --snapshot=<png>   draw the commands on stdin to a file, then exit

/// Never key, and a click never reaches it: 99.9% of the overlay is this.
private func overlayPanel(_ frame: NSRect, clickThrough: Bool) -> NotchPanel {
    let panel = NotchPanel(contentRect: frame, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
    panel.isOpaque = false
    panel.backgroundColor = .clear
    panel.hasShadow = false
    panel.level = clickThrough ? .screenSaver : NSWindow.Level(rawValue: NSWindow.Level.screenSaver.rawValue + 1)
    panel.ignoresMouseEvents = clickThrough
    panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
    panel.hidesOnDeactivate = false
    panel.isReleasedWhenClosed = false
    panel.animationBehavior = .none
    // Older capture calls honour this; ScreenCaptureKit needs the window list too.
    panel.sharingType = .none
    panel.setAccessibilityElement(false)
    return panel
}

/// A view that shows one layer and reports a person's click in its coordinates.
private final class ScreenControlLayerView: NSView {
    var onClick: ((CGPoint, _ byHand: Bool) -> Void)?
    var tag64: Int64 = 0

    init(_ content: CALayer) {
        super.init(frame: content.frame)
        layer = CALayer()
        wantsLayer = true
        layer?.addSublayer(content)
    }

    required init?(coder: NSCoder) { nil }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func mouseUp(with event: NSEvent) {
        guard let source = event.cgEvent, source.getIntegerValueField(.eventSourceUserData) != tag64 else { return }
        let at = convert(event.locationInWindow, from: nil)
        // Only hardware may allow; anything may cancel.
        onClick?(CGPoint(x: at.x, y: bounds.height - at.y), source.getIntegerValueField(.eventSourceUnixProcessID) == 0)
    }
}

@MainActor
final class ScreenControlStage {
    static let helperVersion = "2026-12-20-v14"

    private final class Screen {
        let bounds: CGRect
        let canvas: ScreenControlCanvas
        let panel: NotchPanel?
        init(bounds: CGRect, canvas: ScreenControlCanvas, panel: NotchPanel?) {
            self.bounds = bounds
            self.canvas = canvas
            self.panel = panel
        }
    }

    private let treeQueue = DispatchQueue(label: "com.ade.screen-control.tree", qos: .userInitiated)
    private let browserTabsQueue = DispatchQueue(label: "com.ade.screen-control.browserTabs", qos: .userInitiated)
    private let dryRun: Bool
    private let send: (ScreenControlStageEvent) -> Void
    private var screens: [CGDirectDisplayID: Screen] = [:]
    private var gate: ScreenControlGate?
    private var input: ScreenControlInput?
    private var tag: Int64 = 0
    private var border = (state: ScreenControlBorderState.off, display: CGDirectDisplayID?.none)
    private var watch: DispatchSourceTimer?
    private var review: (id: String, panel: NotchPanel?, timer: Timer)?
    private var closer: (panel: NotchPanel, id: String)?
    private var pointerMonitor: Any?
    private var screenObserver: NSObjectProtocol?
    private var themeAccent: CGColor?
    private var themeScoutName: String?

    init(dryRun: Bool, send: @escaping (ScreenControlStageEvent) -> Void) {
        self.dryRun = dryRun
        self.send = send
        screenObserver = NotificationCenter.default.addObserver(
            forName: NSApplication.didChangeScreenParametersNotification, object: nil, queue: .main
        ) { [weak self] _ in MainActor.assumeIsolated { self?.screensChanged() } }
    }

    /// The gate, for the reader thread: a close must not wait for the main queue.
    private(set) nonisolated(unsafe) var sharedGate: ScreenControlGate?

    private var provenanceFields: [String: Any] {
        [
            "helperVersion": Self.helperVersion,
            "helperPid": ProcessInfo.processInfo.processIdentifier,
        ]
    }

    func handle(_ command: ScreenControlCommand) {
        switch command {
        case let .start(tag, latchPath, brakePid, id): start(id: id, tag: tag, latchPath: latchPath, brakePid: brakePid)
        case let .theme(accentHex, scoutName):
            themeAccent = ScreenControlInk.hexColor(accentHex)
            themeScoutName = scoutName
            for screen in screens.values {
                screen.canvas.accentColor = themeAccent
                screen.canvas.scoutName = themeScoutName
            }
        case let .status(id):
            var fields = provenanceFields
            fields["started"] = gate != nil
            fields["gateOpen"] = gate?.isOpen ?? false
            send(.result(id: id, fields: fields))
        case let .ring(id, rect, label, tone):
            on(CGPoint(x: rect.midX, y: rect.midY)) { $0.canvas.ring(id: id, rect: rect.offsetBy(dx: -$0.bounds.minX, dy: -$0.bounds.minY), label: label, tone: tone) }
        case let .arrow(id, target, from, label, tone):
            on(target) { screen in
                let local = { (p: CGPoint) in CGPoint(x: p.x - screen.bounds.minX, y: p.y - screen.bounds.minY) }
                screen.canvas.arrow(id: id, target: local(target), from: from.map(local), label: label, tone: tone)
            }
        case let .strokes(id, strokes, width, label, tone):
            if let anchor = strokes.first?.first {
                on(anchor) { screen in
                    let localStrokes = strokes.map { stroke in
                        stroke.map { CGPoint(x: $0.x - screen.bounds.minX, y: $0.y - screen.bounds.minY) }
                    }
                    screen.canvas.strokes(id: id, strokes: localStrokes, width: width, label: label, tone: tone)
                }
            }
        case let .ripple(at, tone): ripple(at, tone)
        case let .cursor(to, seconds):
            guard let to else { return screens.values.forEach { $0.canvas.hideCursor() } }
            on(to) { screen in
                for other in screens.values where other !== screen { other.canvas.hideCursor() }
                screen.canvas.cursor(to: CGPoint(x: to.x - screen.bounds.minX, y: to.y - screen.bounds.minY), seconds: seconds, tone: .emerald)
            }
        case let .border(state, displayId): setBorder(state, displayId)
        case let .countdown(id, rect, hideTarget, label, detail, seconds, requireAllow):
            countdown(id: id, rect: rect, hideTarget: hideTarget, label: label, detail: detail, seconds: seconds, requireAllow: requireAllow)
        case let .clear(id):
            if id == nil || id == review?.id { endReview(nil) }
            for screen in screens.values { screen.canvas.clear(id) }
            hideCloser()
        case let .gate(epoch):
            if gate?.open(epoch: epoch) != true { tookOver(epoch) } else { watchLatch() }
        case .gateClose: gate?.close()
        case let .act(id, epoch, act):
            guard let input else { return send(.failed(id: id, code: "not_started")) }
            let send = send
            input.perform(act, epoch: epoch) { code, fields in
                send(code.map { .failed(id: id, code: $0, fields: fields) } ?? .result(id: id, fields: fields))
            }
        case let .tree(id, displayId, deadlineMs, pid, windowId):
            let send = send
            let deadline = CACurrentMediaTime() + Double(deadlineMs) / 1_000.0
            treeQueue.async { send(.result(id: id, fields: ScreenControlEyes.tree(displayId, deadline: deadline, preferredPid: pid, preferredWindowId: windowId))) }
        case let .say(label, displayId):
            let allowed = ScreenControlDisplays.all()
            let target = displayId.flatMap { allowed.contains($0) ? $0 : nil } ?? allowed.first { CGDisplayIsMain($0) != 0 }
            if let target { screen(target)?.canvas.say(label) }
        case let .inspect(id, at):
            let send = send
            DispatchQueue.global(qos: .userInteractive).async { send(.result(id: id, fields: ScreenControlEyes.inspect(at))) }
        case let .look(id, displayId, maxSide, path, ocrPath, scope, pid, windowId):
            let send = send
            Task.detached(priority: .userInitiated) {
                switch await ScreenControlEyes.look(displayId: displayId, maxSide: maxSide, path: path, ocrPath: ocrPath, scope: scope, preferredPid: pid, preferredWindowId: windowId) {
                case let .success(fields): send(.result(id: id, fields: fields))
                case let .failure(.code(code)): send(.failed(id: id, code: code))
                }
            }
        case let .copyScreenshot(id, path, crop, savePath):
            let send = send
            DispatchQueue.global(qos: .userInitiated).async {
                switch ScreenControlEyes.copyScreenshot(path: path, crop: crop, savePath: savePath) {
                case let .success(fields): send(.result(id: id, fields: fields))
                case let .failure(.code(code)): send(.failed(id: id, code: code))
                }
            }
        case let .browserTabs(id, apps):
            let send = send
            browserTabsQueue.async { send(.result(id: id, fields: ScreenControlEyes.browserTabs(apps: apps))) }
        case let .displays(id):
            var fields = provenanceFields
            fields["displays"] = ScreenControlDisplays.payload()
            send(.result(id: id, fields: fields))
        case .quit: NSApp.terminate(nil)
        }
    }

    private func start(id: String?, tag: Int64, latchPath: String, brakePid: Int32) {
        guard gate == nil else {
            if let id { send(.failed(id: id, code: "already_started", fields: provenanceFields)) }
            return
        }
        guard let latch = ScreenControlLatchReader(path: latchPath) else {
            if let id { send(.failed(id: id, code: "start_failed", fields: provenanceFields)) }
            return
        }
        self.tag = tag
        // No brake, no input: a dead brake stops every epoch.
        let gate = ScreenControlGate { epoch in latch.stoppedEpoch >= epoch || kill(brakePid, 0) != 0 }
        let input = ScreenControlInput(gate: gate, tag: tag, dryRun: dryRun)
        input.onClick = { [weak self] point in MainActor.assumeIsolated { self?.ripple(point, .emerald) } }
        self.gate = gate
        sharedGate = gate
        self.input = input
        if let id {
            send(.result(id: id, fields: provenanceFields))
        }
    }

    // MARK: Screens

    private func on(_ point: CGPoint, _ draw: (Screen) -> Void) {
        let ids = ScreenControlDisplays.all()
        guard let id = ids.first(where: { CGDisplayBounds($0).contains(point) }) ?? ids.first(where: { CGDisplayIsMain($0) != 0 }) else { return }
        if let screen = screen(id) { draw(screen) }
    }

    private func screen(_ id: CGDirectDisplayID) -> Screen? {
        if let known = screens[id] { return known }
        let bounds = CGDisplayBounds(id)
        guard bounds.width > 0 else { return nil }
        let native = NSScreen.screens.first { ($0.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value == id }
        let canvas = ScreenControlCanvas(size: bounds.size, scale: native?.backingScaleFactor ?? 2)
        canvas.accentColor = themeAccent
        canvas.scoutName = themeScoutName
        var panel: NotchPanel?
        if !dryRun {
            let made = overlayPanel(Self.cocoa(bounds), clickThrough: true)
            made.contentView = ScreenControlLayerView(canvas.root)
            panel = made
        }
        let screen = Screen(bounds: bounds, canvas: canvas, panel: panel)
        screens[id] = screen
        canvas.onEmptyChange = { [weak self, weak screen] in
            guard let self, let screen else { return }
            self.refresh(screen)
        }
        return screen
    }

    private func refresh(_ screen: Screen) {
        if let panel = screen.panel {
            if screen.canvas.isEmpty {
                panel.orderOut(nil)
            } else if !panel.isVisible {
                panel.orderFrontRegardless()
                panel.rejoinAllSpacesIfLost()
                reportWindows()
            }
        }
        watchPointer(screens.values.contains { !$0.canvas.annotations.isEmpty })
    }

    private func screensChanged() {
        for screen in screens.values { screen.panel?.close() }
        screens = [:]
        hideCloser()
        endReview("cancel")
        if border.state != .off { setBorder(border.state, nil) }
    }

    /// Quartz (y down from the main display's top) to Cocoa (y up).
    private static func cocoa(_ rect: CGRect) -> NSRect {
        let top = CGDisplayBounds(CGMainDisplayID()).height
        return NSRect(x: rect.minX, y: top - rect.maxY, width: rect.width, height: rect.height)
    }

    private func reportWindows() {
        let panels = screens.values.compactMap(\.panel) + [review?.panel, closer?.panel].compactMap { $0 }
        send(.windows(panels.compactMap { UInt32(exactly: $0.windowNumber) }.filter { $0 > 0 }.sorted()))
    }

    private func ripple(_ point: CGPoint, _ tone: ScreenControlTone) {
        on(point) { $0.canvas.ripple(at: CGPoint(x: point.x - $0.bounds.minX, y: point.y - $0.bounds.minY), tone: tone) }
    }

    private func setBorder(_ state: ScreenControlBorderState, _ displayId: CGDirectDisplayID?) {
        let ids = ScreenControlDisplays.all()
        let target = displayId.flatMap { ids.contains($0) ? $0 : nil } ?? border.display.flatMap { ids.contains($0) ? $0 : nil }
            ?? ids.first { CGDisplayIsMain($0) != 0 }
        if let old = border.display, old != target { screens[old]?.canvas.setBorder(.off) }
        border = (state == .takeover ? .off : state, target)
        if let target, state != .off || screens[target] != nil { screen(target)?.canvas.setBorder(state) }
    }

    // MARK: The brake, seen from here

    /// While the gate is open, reads the shared latch each 8 ms, so the red
    /// flash does not wait for DAEX. The gate itself reads it at every post.
    private func watchLatch() {
        guard watch == nil else { return }
        let timer = DispatchSource.makeTimerSource(flags: .strict, queue: .main)
        timer.schedule(deadline: .now(), repeating: .milliseconds(8), leeway: .milliseconds(1))
        timer.setEventHandler { [weak self] in
            MainActor.assumeIsolated {
                guard let self else { return }
                if let epoch = self.gate?.takeStop() {
                    self.tookOver(epoch)
                } else if self.gate?.isOpen != true {
                    self.watch?.cancel()
                    self.watch = nil
                }
            }
        }
        timer.resume()
        watch = timer
    }

    private func tookOver(_ epoch: UInt64) {
        watch?.cancel()
        watch = nil
        endReview(nil)
        for screen in screens.values { screen.canvas.clear(nil) }
        hideCloser()
        setBorder(.takeover, nil)
        send(.humanTakeover(epoch: epoch))
    }

    // MARK: Countdown

    private func countdown(id: String, rect: CGRect, hideTarget: Bool, label: String, detail: String?, seconds: Double, requireAllow: Bool) {
        endReview("cancel")
        on(CGPoint(x: rect.midX, y: rect.midY)) { screen in
            let local = rect.offsetBy(dx: -screen.bounds.minX, dy: -screen.bounds.minY)
            if !hideTarget { screen.canvas.ring(id: id, rect: local, label: nil, tone: .amber) }
            var panel: NotchPanel?
            let card = ScreenControlReviewCard(label: label, detail: detail, requireAllow: requireAllow, seconds: seconds, scale: screen.canvas.scale)
            if !dryRun {
                let below = rect.maxY + 18 + card.size.height <= screen.bounds.maxY - 8
                let frame = CGRect(
                    x: min(max(rect.midX - card.size.width / 2, screen.bounds.minX + 8), max(screen.bounds.minX + 8, screen.bounds.maxX - card.size.width - 8)),
                    y: below ? rect.maxY + 18 : max(screen.bounds.minY + 8, rect.minY - 18 - card.size.height),
                    width: card.size.width, height: card.size.height
                )
                let made = overlayPanel(Self.cocoa(frame), clickThrough: false)
                made.hasShadow = true
                let view = ScreenControlLayerView(card.layer)
                view.tag64 = tag
                view.onClick = { [weak self] point, byHand in
                    MainActor.assumeIsolated {
                        if card.cancel.insetBy(dx: -4, dy: -8).contains(point) { self?.endReview("cancel") }
                        else if byHand, card.allow.insetBy(dx: -4, dy: -8).contains(point) { self?.endReview("allow") }
                    }
                }
                made.contentView = view
                made.orderFrontRegardless()
                panel = made
            }
            card.start(seconds: seconds)
            let end = CACurrentMediaTime() + seconds
            let timer = Timer(timeInterval: 0.05, repeats: true) { [weak self] _ in
                MainActor.assumeIsolated {
                    let left = end - CACurrentMediaTime()
                    // Silence is a yes only when DAEX said so.
                    if left <= 0 { self?.endReview(requireAllow ? "cancel" : "expired") }
                    else if !requireAllow { card.show(secondsLeft: Int(left.rounded(.up))) }
                }
            }
            RunLoop.main.add(timer, forMode: .common)
            review = (id, panel, timer)
            reportWindows()
        }
    }

    /// Nil `choice`: DAEX already knows how it ended.
    private func endReview(_ choice: String?) {
        guard let current = review else { return }
        review = nil
        current.timer.invalidate()
        current.panel?.close()
        for screen in screens.values { screen.canvas.clear(current.id) }
        if let choice { send(.decision(id: current.id, choice: choice)) }
    }

    // MARK: The close button

    /// A click-through window hears no pointer, so a monitor looks for one
    /// near an annotation, only while there is an annotation.
    private func watchPointer(_ on: Bool) {
        if on, pointerMonitor == nil, !dryRun {
            pointerMonitor = NSEvent.addGlobalMonitorForEvents(matching: [.mouseMoved]) { [weak self] _ in
                MainActor.assumeIsolated { self?.pointerMoved() }
            }
        } else if !on, let monitor = pointerMonitor {
            NSEvent.removeMonitor(monitor)
            pointerMonitor = nil
            hideCloser()
        }
    }

    private func pointerMoved() {
        guard let at = CGEvent(source: nil)?.location else { return }
        for screen in screens.values where screen.bounds.contains(at) {
            let local = CGPoint(x: at.x - screen.bounds.minX, y: at.y - screen.bounds.minY)
            for (id, item) in screen.canvas.annotations where id != review?.id && item.hotArea.insetBy(dx: -14, dy: -14).contains(local) {
                if closer?.id != id { showCloser(id, CGPoint(x: item.closeAt.x + screen.bounds.minX, y: item.closeAt.y + screen.bounds.minY), scale: screen.canvas.scale) }
                return
            }
        }
        hideCloser()
    }

    private func showCloser(_ id: String, _ at: CGPoint, scale: CGFloat) {
        hideCloser()
        let side: CGFloat = 24
        let button = CALayer()
        button.frame = CGRect(x: 0, y: 0, width: side, height: side)
        let disc = ScreenControlInk.shape(CGPath(ellipseIn: CGRect(x: 2, y: 2, width: 20, height: 20), transform: nil), stroke: CGColor(gray: 1, alpha: 0.35), width: 1, fill: ScreenControlInk.panel, scale: scale)
        let cross = CGMutablePath()
        cross.move(to: CGPoint(x: 9, y: 9))
        cross.addLine(to: CGPoint(x: 15, y: 15))
        cross.move(to: CGPoint(x: 15, y: 9))
        cross.addLine(to: CGPoint(x: 9, y: 15))
        button.addSublayer(disc)
        button.addSublayer(ScreenControlInk.shape(cross, stroke: ScreenControlInk.white, width: 1.8, scale: scale))
        let panel = overlayPanel(Self.cocoa(CGRect(x: at.x - side / 2, y: at.y - side / 2, width: side, height: side)), clickThrough: false)
        let view = ScreenControlLayerView(button)
        view.tag64 = tag
        view.onClick = { [weak self] _, _ in
            MainActor.assumeIsolated {
                guard let self else { return }
                for screen in self.screens.values { screen.canvas.clear(id) }
                self.hideCloser()
                self.send(.closed(id: id))
            }
        }
        panel.contentView = view
        panel.orderFrontRegardless()
        closer = (panel, id)
        reportWindows()
    }

    private func hideCloser() {
        closer?.panel.close()
        closer = nil
    }
}

// MARK: - Entry

enum ScreenControlStageProcess {
    static let flag = "--screen-control-stage-v1"

    @MainActor
    static func run(_ arguments: [String]) -> Never {
        let value = { (name: String) in arguments.first { $0.hasPrefix(name + "=") }.map { String($0.dropFirst(name.count + 1)) } }
        ScreenControlDisplays.allowedVirtual = value("--display").flatMap { CGDirectDisplayID($0) }
        if let path = value("--snapshot") { exit(ScreenControlSnapshot.write(to: path) ? 0 : 1) }

        let app = NSApplication.shared
        app.setActivationPolicy(arguments.contains("--dry-run") ? .prohibited : .accessory)
        let output = DispatchQueue(label: "com.ade.screen-control.stdout")
        let stage = ScreenControlStage(dryRun: arguments.contains("--dry-run")) { event in
            let line = Data(event.line.utf8)
            output.async { FileHandle.standardOutput.write(line) }
        }
        Thread.detachNewThread {
            while let line = readLine(strippingNewline: true) {
                guard let command = ScreenControlCommand.parse(line: line) else {
                    // Never silently drop a request that expects an `id` reply — doing so deadlocks callers until timeout!
                    if let data = line.data(using: .utf8),
                       let raw = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                       let id = raw["id"] as? String, !id.isEmpty {
                        let isPressBadKey = (raw["op"] as? String) == "press"
                            && ((raw["key"] as? String).flatMap { rawKey -> Bool? in
                                let key = rawKey == " " ? " " : rawKey.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                                return (ScreenControlKeys.code(key) != nil || ScreenControlKeys.systemMediaCode(key) != nil) ? true : nil
                            } == nil)
                        let code = isPressBadKey ? "unknown_key" : "invalid_command"
                        let reply = Data(ScreenControlStageEvent.failed(id: id, code: code).line.utf8)
                        output.async { FileHandle.standardOutput.write(reply) }
                    }
                    continue
                }
                // Close at once, ahead of whatever the main queue still draws.
                if command == .gateClose { stage.sharedGate?.close() }
                DispatchQueue.main.async { MainActor.assumeIsolated { stage.handle(command) } }
            }
            // DAEX is gone: nothing may act, and nothing may stay drawn.
            stage.sharedGate?.close()
            DispatchQueue.main.async { NSApp.terminate(nil) }
        }
        app.run()
        exit(0)
    }
}

/// Draws commands to a PNG without a window, over a light and a dark half.
@MainActor
enum ScreenControlSnapshot {
    static func write(to path: String) -> Bool {
        let size = CGSize(width: 1_280, height: 800)
        let canvas = ScreenControlCanvas(size: size, scale: 2)
        var cards: [(ScreenControlReviewCard, CGPoint)] = []
        while let line = readLine(strippingNewline: true) {
            switch ScreenControlCommand.parse(line: line) {
            case let .ring(id, rect, label, tone): canvas.ring(id: id, rect: rect, label: label, tone: tone)
            case let .arrow(id, target, from, label, tone): canvas.arrow(id: id, target: target, from: from, label: label, tone: tone)
            case let .strokes(id, strokes, width, label, tone): canvas.strokes(id: id, strokes: strokes, width: width, label: label, tone: tone)
            case let .ripple(at, tone): canvas.ripple(at: at, tone: tone)
            case let .cursor(to?, _): canvas.cursor(to: to, seconds: 0, tone: .emerald)
            case let .say(label, _): canvas.say(label)
            case let .border(state, _): canvas.setBorder(state)
            case let .countdown(id, rect, hideTarget, label, detail, seconds, requireAllow):
                if !hideTarget { canvas.ring(id: id, rect: rect, label: nil, tone: .amber) }
                cards.append((ScreenControlReviewCard(label: label, detail: detail, requireAllow: requireAllow, seconds: seconds, scale: 2), CGPoint(x: rect.midX, y: rect.maxY + 18)))
            default: continue
            }
        }
        guard let context = CGContext(
            data: nil, width: Int(size.width * 2), height: Int(size.height * 2), bitsPerComponent: 8, bytesPerRow: 0,
            space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else { return false }
        context.scaleBy(x: 2, y: 2)
        context.setFillColor(gray: 0.96, alpha: 1)
        context.fill(CGRect(origin: .zero, size: size))
        context.setFillColor(CGColor(srgbRed: 0.10, green: 0.11, blue: 0.14, alpha: 1))
        context.fill(CGRect(x: size.width / 2, y: 0, width: size.width / 2, height: size.height))
        CATransaction.flush()
        // `render(in:)` ignores the flip of the layer it starts at, so start one above.
        let page = CALayer()
        page.frame = CGRect(origin: .zero, size: size)
        page.addSublayer(canvas.root)
        for (card, at) in cards {
            card.layer.position = CGPoint(x: at.x, y: size.height - at.y - card.size.height / 2)
            page.addSublayer(card.layer)
        }
        page.render(in: context)
        return context.makeImage().map { ScreenControlEyes.write($0, to: path) } ?? false
    }
}
