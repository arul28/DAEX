/// `ade-desktop-driver --physical-screen`: one shared real display or window.
///
/// A separate mode of the same signed binary, so macOS applies the grants the
/// person already gave DAEX and nothing new is packaged. It is a process of its
/// own, with its own short list of ops: the lane driver does not know them, and
/// this mode does not know the lanes'. No lane, agent or lane-share path starts
/// it; only `machineDesktopPhysicalDriver.ts` does.
///
/// Rules, checked here as well as in the brain:
/// - Nothing is listed or captured without the consent record of a person at
///   this Mac. It is read again twice a second and before every input, and the
///   process exits when it is gone or lapsed.
/// - The menu bar sharing notice is visible before the first frame and until
///   the end.
/// - One target for the life of the process. Input that would reach anything
///   else is refused (`PhysicalInputGate`).
/// - macOS grants are never requested from reads. Only an explicit
///   `physical.requestPermission` (`allowPrompt: true`) with local consent and
///   an unlocked console may prompt and open the matching System Settings pane
///   when a grant is missing. A locked Mac takes no input.
/// - Frames leave on the inherited pipe (fd 3) only.
///
/// `--physical-consent` is the other entry: it asks the person at this Mac for
/// Touch ID or their password and answers one JSON line.

import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import LocalAuthentication
import ADEDesktopDriverCore

enum PhysicalScreenMode {
    static let protocolVersion = 1

    /// Takes over the process when one of its flags is present.
    static func runIfRequested(_ arguments: [String]) {
        if arguments.contains("--physical-consent") {
            askForConsent(control: arguments.contains("--control"))
        }
        guard arguments.contains("--physical-screen") else { return }
        guard let flag = arguments.firstIndex(of: "--consent-file"), arguments.indices.contains(flag + 1) else {
            FileHandle.standardError.write(Data("--physical-screen needs --consent-file <path>\n".utf8))
            exit(64)
        }
        let session = PhysicalScreenSession(consentPath: arguments[flag + 1])
        withExtendedLifetime(session) { session.run() }
        exit(0)
    }

    /// Proof that the owner of this Mac is at it: the system's own Touch ID or
    /// password sheet. A remote shell, an agent or a synthetic click cannot
    /// answer it, and a Mac with no one signed in at its screen refuses.
    private static func askForConsent(control: Bool) -> Never {
        NSApplication.shared.setActivationPolicy(.accessory)
        let context = LAContext()
        let done = ValueBox<(Bool, String?)>()
        var unavailable: NSError?
        if sessionLocked() {
            done.set((false, "This Mac is locked."))
        } else if context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &unavailable) {
            let reason = control
                ? "let your paired DAEX devices see and control this Mac's screen"
                : "let your paired DAEX devices see this Mac's screen"
            context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason) { ok, error in
                done.set((ok, ok ? nil : error?.localizedDescription ?? "It was not confirmed."))
            }
        } else {
            done.set((false, unavailable?.localizedDescription ?? "This Mac cannot confirm its owner."))
        }
        RunLoopPump.wait(until: { done.value != nil }, timeout: 120)
        let (ok, message) = done.value ?? (false, "No one confirmed it in time.")
        if !ok { context.invalidate() }
        let answer: [String: JSONValue] = [
            "physicalConsent": .int(protocolVersion),
            "ok": .bool(ok),
            "control": .bool(control),
            "message": message.map { .string($0) } ?? .null,
        ]
        if let data = try? JSONEncoder().encode(JSONValue.object(answer)) {
            FileHandle.standardOutput.write(data + Data([0x0A]))
        }
        exit(ok ? 0 : 1)
    }

    /// Locked, or another user is on the screen. No session at all counts too.
    static func sessionLocked() -> Bool {
        guard let session = CGSessionCopyCurrentDictionary() as? [String: Any] else { return true }
        if (session["CGSSessionScreenIsLocked"] as? NSNumber)?.boolValue == true { return true }
        return (session["kCGSSessionOnConsoleKey"] as? NSNumber)?.boolValue != true
    }
}

final class PhysicalScreenSession: NSObject {
    /// The key `RealInput` and the lease store file this session under.
    private static let leaseKey = "physical-screen"
    private static let checkInterval: TimeInterval = 0.5
    /// How long a click on a covered window waits for it to come forward.
    private static let raiseWait: TimeInterval = 0.6

    private let consentPath: String
    private let output = OutputWriter()
    private let leases = InputLeaseStore()
    private lazy var input = RealInput(leases: leases, atomicShortcuts: true, log: log)
    private lazy var notice = PhysicalScreenNotice { [weak self] in self?.stopPressed() }
    private lazy var pipe = PhysicalRecordPipe(fileDescriptor: 3) { [weak self] in
        DispatchQueue.main.async { self?.end("pipe_closed") }
    }
    private lazy var capture = PhysicalScreenCapture(
        pipe: pipe,
        log: log,
        onStopped: { [weak self] message in
            DispatchQueue.main.async { self?.end("capture_stopped", message: message) }
        }
    )

    private var target: PhysicalScreenTarget?
    private var targetName: String?
    private var targetPid: pid_t?
    /// The real display the target is on (a window's, by its centre).
    private var targetDisplay: CGDirectDisplayID?
    private var frame = CGRect.zero
    private var scale = 1.0
    private var locked = false
    private var accessibilityGranted = false
    private var viewer = "A paired device"
    /// The device holding control, by the label its lease came with. Named on
    /// the notice only while that lease is live.
    private var controller: (holderId: String, label: String)?
    private lazy var displayHost = VirtualDisplayHost(log: log)
    private var fit: PhysicalScreenFit?
    private var changingDisplay = false
    private var streaming = false
    private var restarting = false
    /// A drag, or text, is being posted: everything else waits its turn.
    private var posting = false
    private var ended = false
    private var timer: Timer?
    private var lastWindowRefresh: TimeInterval = 0
    private var lastCoveredLog: (key: String, uptime: TimeInterval)?
    private var backstop: DispatchSourceTimer?
    private var activity: NSObjectProtocol?

    init(consentPath: String) {
        self.consentPath = consentPath
    }

    func run() {
        signal(SIGPIPE, SIG_IGN)
        let application = NSApplication.shared
        application.setActivationPolicy(.accessory)
        AXUIElementSetMessagingTimeout(AXUIElementCreateSystemWide(), AXTimeouts.global)
        readRequests()
        application.run()
    }

    private func log(_ line: String) {
        FileHandle.standardError.write(Data("[physical-screen] \(line)\n".utf8))
    }

    // MARK: Requests

    private func readRequests() {
        let thread = Thread { [weak self] in
            while let line = readLine(strippingNewline: true) {
                guard !line.isEmpty else { continue }
                self?.performOnMain(#selector(PhysicalScreenSession.accept(_:)), line as NSString)
            }
            self?.performOnMain(#selector(PhysicalScreenSession.inputClosed), nil)
            // The brain is gone. Nothing may keep sharing for it.
            Thread.sleep(forTimeInterval: 2)
            exit(0)
        }
        thread.name = "ade-desktop-driver.physical-stdin"
        thread.start()
    }

    private func performOnMain(_ selector: Selector, _ argument: NSObject?) {
        perform(selector, on: .main, with: argument, waitUntilDone: false, modes: [RunLoop.Mode.common.rawValue])
    }

    @objc private func inputClosed() { end("brain_closed") }

    @objc private func accept(_ line: NSString) {
        let text = line as String
        guard case .request(let request) = try? DriverInputDecoder.decode(line: text) else {
            if let id = DriverInputDecoder.requestId(inLine: text) {
                output.write(.reply(.failure(id: id, code: DriverErrorCode.protocolError, message: "Malformed request.")))
            }
            return
        }
        do {
            output.write(.reply(.success(id: request.id, result: try handle(request))))
        } catch let error as DriverError {
            output.write(.reply(.failure(id: request.id, error: error)))
        } catch {
            output.write(.reply(.failure(id: request.id, code: DriverErrorCode.internalError, message: error.localizedDescription)))
        }
    }

    private func handle(_ request: DriverRequest) throws -> [String: JSONValue] {
        if changingDisplay && request.op != "physical.lease.clear" {
            throw DriverError(code: PhysicalScreenErrorCode.busy, message: "The display is changing size.")
        }
        switch request.op {
        case "physical.hello":
            return [
                "protocol": .int(PhysicalScreenMode.protocolVersion),
                "permissions": .object(Permissions.snapshot()),
                "fitSupported": .bool(displayHost.isVirtualDisplayAvailable),
                "liveFitSupported": .bool(displayHost.isVirtualDisplayAvailable),
                "canRequestPermissions": .bool(true),
                "canSetCursor": .bool(true),
                "liveDrag": .bool(true),
                "locked": .bool(PhysicalScreenMode.sessionLocked()),
            ]
        case "physical.requestPermission":
            return try requestPermission(request)
        case "physical.targets":
            try requireConsent()
            try requireScreenRecording()
            return listTargets()
        case "physical.open":
            return try open(request)
        case "physical.status":
            return try snapshot()
        case "physical.notice":
            if let name = request.string("viewer"), !name.isEmpty { viewer = String(name.prefix(64)) }
            try showNotice()
            return [:]
        case "physical.stream.start":
            if !streaming, !restarting, !posting, let size = request.object("fit"),
               case .display(let original) = target {
                try beginFit(original, size: size)
            }
            do {
                try startStream()
                return try snapshot()
            } catch {
                guard !streaming, fit != nil, !ended else { throw error }
                try restoreFit()
                try startStream()
                return try snapshot()
            }
        case "physical.stream.display":
            return try changeDisplay(request)
        case "physical.stream.audio":
            try requireConsent()
            guard case .display = target, streaming, !restarting,
                  let enabled = request.bool("enabled") else {
                throw notAllowed("Audio needs a shared Mac display.")
            }
            if enabled { try requireUnlocked(); try requireScreenRecording() }
            do {
                restarting = true
                defer { restarting = false }
                try capture.setAudio(enabled)
            } catch {
                if !enabled || capture.audioEnabled { end("capture_stopped") }
                throw error
            }
            do { try showNotice() } catch {
                end("notice_lost")
                throw error
            }
            return ["enabled": .bool(capture.audioEnabled)]
        case "physical.stream.stop":
            input.cleanupLane(laneId: Self.leaseKey)
            streaming = false
            capture.stop()
            try restoreFit()
            try showNotice()
            return try snapshot()
        case "physical.stream.keyframe":
            capture.requestKeyframe()
            return [:]
        case "physical.stream.rate":
            capture.setRate(fps: request.int("fps") ?? 30, bitrateKbps: request.int("bitrateKbps"))
            return [:]
        case "physical.stream.cursor":
            try requireConsent()
            guard let visible = request.bool("visible") else {
                throw DriverError(
                    code: DriverErrorCode.invalidArgument,
                    message: "physical.stream.cursor needs a boolean \"visible\"."
                )
            }
            capture.setCursorVisible(visible)
            return ["visible": .bool(visible)]
        case "physical.lease.set":
            let consent = try requireConsent()
            guard consent.control else { throw notAllowed("This Mac only allows viewing.") }
            guard target != nil else { throw gone() }
            try requireAccessibility()
            try requireUnlocked()
            let holderId = try request.requireString("holderId")
            leases.set(InputLease(
                laneId: Self.leaseKey,
                holderId: holderId,
                expiresAtMs: try request.requireDouble("expiresAtMs")
            ))
            input.leaseChanged(laneId: Self.leaseKey, holderId: holderId)
            if let label = request.string("label"), !label.isEmpty {
                controller = (holderId, String(label.prefix(64)))
            } else if controller?.holderId != holderId {
                controller = nil
            }
            // The person at the Mac sees who is in control now, not at the next check.
            try? showNotice()
            return [:]
        case "physical.lease.clear":
            input.cleanupLane(laneId: Self.leaseKey)
            leases.clear(laneId: Self.leaseKey)
            controller = nil
            try? showNotice()
            return [:]
        case "physical.input":
            do {
                return try post(request)
            } catch {
                // A rejected move or lift (overlay, geometry change, lock)
                // must never leave the previous valid press down.
                if let holder = request.string("holderId"),
                   input.heldButtons.held(laneId: Self.leaseKey)?.holderId == holder {
                    input.cleanupLane(laneId: Self.leaseKey)
                }
                throw error
            }
        default:
            throw DriverError(code: DriverErrorCode.unknownOp, message: "Unknown operation \(request.op).")
        }
    }

    // MARK: Consent and state

    private func notAllowed(_ message: String) -> DriverError {
        DriverError(code: PhysicalScreenErrorCode.notAllowed, message: message)
    }

    private func gone() -> DriverError {
        DriverError(code: PhysicalScreenErrorCode.targetGone, message: "That display or window is gone.")
    }

    @discardableResult
    private func requireConsent() throws -> PhysicalScreenConsent {
        guard !ended, let consent = PhysicalScreenConsent.read(path: consentPath) else {
            throw notAllowed("Sharing this Mac's screen is off.")
        }
        return consent
    }

    private func requireScreenRecording() throws {
        guard CGPreflightScreenCaptureAccess() else {
            throw DriverError(
                code: PhysicalScreenErrorCode.permission,
                message: "Allow Screen Recording for DAEX in System Settings on this Mac."
            )
        }
    }

    private func requireAccessibility() throws {
        guard AXIsProcessTrustedWithOptions(nil) else {
            throw DriverError(
                code: PhysicalScreenErrorCode.permission,
                message: "Allow Accessibility for DAEX in System Settings on this Mac."
            )
        }
    }

    private func requireUnlocked() throws {
        guard !PhysicalScreenMode.sessionLocked() else {
            throw DriverError(code: PhysicalScreenErrorCode.locked, message: "This Mac is locked. Unlock it at the Mac first.")
        }
    }

    private enum PhysicalPermission: String {
        case screenRecording
        case accessibility

        var settingsURL: URL? {
            switch self {
            case .screenRecording:
                return URL(string: "x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_ScreenCapture")
            case .accessibility:
                return URL(string: "x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_Accessibility")
            }
        }
    }

    /// Asks macOS for a missing Screen Recording or Accessibility grant and
    /// opens the matching System Settings pane so the person at this Mac can
    /// enable it. Never prompts from reads, without consent, on a locked or
    /// off-console Mac, or when the grant is already present.
    private func requestPermission(_ request: DriverRequest) throws -> [String: JSONValue] {
        let consent = try requireConsent()
        let raw = try request.requireString("permission")
        guard let permission = PhysicalPermission(rawValue: raw) else {
            throw DriverError(
                code: DriverErrorCode.invalidArgument,
                message: "permission must be \"screenRecording\" or \"accessibility\"."
            )
        }
        guard request.bool("allowPrompt") == true else {
            throw DriverError(
                code: DriverErrorCode.invalidArgument,
                message: "physical.requestPermission requires allowPrompt: true."
            )
        }
        if permission == .accessibility {
            guard consent.control else {
                throw notAllowed("This Mac only allows viewing.")
            }
        }
        try requireUnlocked()

        let before = Permissions.snapshot()
        if before[permission.rawValue]?.stringValue == "granted" {
            return [
                "permission": .string(permission.rawValue),
                "granted": .bool(true),
                "prompted": .bool(false),
                "openedSettings": .bool(false),
                "permissions": .object(before),
            ]
        }

        _ = Permissions.request(which: permission.rawValue, allowPrompt: true)
        let after = Permissions.snapshot()
        let grantedNow = after[permission.rawValue]?.stringValue == "granted"
        let openedSettings = !grantedNow && (permission.settingsURL.map { NSWorkspace.shared.open($0) } ?? false)
        return [
            "permission": .string(permission.rawValue),
            "granted": .bool(grantedNow),
            "prompted": .bool(true),
            "openedSettings": .bool(openedSettings),
            "permissions": .object(after),
        ]
    }

    /// The controlling device's name while its lease is live.
    private func controllerName() -> String? {
        guard let controller, let lease = leases.lease(forLane: Self.leaseKey),
              lease.holderId == controller.holderId, lease.isValid(now: Date())
        else { return nil }
        return controller.label
    }

    private func showNotice() throws {
        let consent = try requireConsent()
        let what: String
        if case .window = target { what = "one window (\(targetName ?? "app"))" } else { what = "this screen" }
        let message: String
        if consent.control, let controlling = controllerName() {
            message = "DAEX: \(controlling) is controlling \(what)"
        } else {
            message = "DAEX: \(viewer) \(consent.control ? "can see and control" : "can see") \(what)"
        }
        let messageWithAudio = capture.audioEnabled ? "System audio · " + message : message
        guard notice.show(messageWithAudio, fit: fit?.route) else {
            throw DriverError(
                code: PhysicalScreenErrorCode.noNotice,
                message: "The Mac couldn’t show Stop Sharing in the menu bar."
            )
        }
    }

    /// The person at the Mac ended it: that also turns the permission off, or
    /// the same device could start again at once.
    private func stopPressed() {
        try? FileManager.default.removeItem(atPath: consentPath)
        end("stopped_at_mac")
    }

    private func end(_ reason: String, message: String? = nil) {
        guard !ended else { return }
        ended = true
        input.cleanupLane(laneId: Self.leaseKey)
        leases.clear(laneId: Self.leaseKey)
        capture.stop()
        fit?.restore()
        fit = nil
        notice.close()
        var fields: [String: JSONValue] = ["reason": .string(reason)]
        if let message { fields["message"] = .string(message) }
        output.write(.event(DriverEvent(event: "physical.ended", fields: fields)))
        finishWhenIdle()
    }

    /// A drag in flight lifts its button first: its next step sees the lease
    /// gone and releases.
    private func finishWhenIdle() {
        guard posting else { exit(0) }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) { [weak self] in self?.finishWhenIdle() }
    }

    private func startChecks() {
        let timer = Timer(timeInterval: Self.checkInterval, repeats: true) { [weak self] _ in self?.check() }
        RunLoop.main.add(timer, forMode: .common)
        self.timer = timer
        // For a main thread stuck in a system call: a revoke still ends the process.
        let backstop = DispatchSource.makeTimerSource(queue: .global(qos: .userInitiated))
        var misses = 0
        let path = consentPath
        backstop.schedule(deadline: .now() + 1, repeating: 1)
        backstop.setEventHandler {
            misses = PhysicalScreenConsent.read(path: path) == nil ? misses + 1 : 0
            if misses >= 3 { _exit(0) }
        }
        backstop.resume()
        self.backstop = backstop
    }

    private func check() {
        guard !ended, let target else { return }
        guard let consent = PhysicalScreenConsent.read(path: consentPath) else { return end("revoked") }
        guard !changingDisplay else { return }
        let nowAccessible = AXIsProcessTrusted()
        if fit != nil && (!consent.control || PhysicalScreenMode.sessionLocked() || !nowAccessible) {
            return end("revoked")
        }
        guard let current = locate(target) else { return end("target_lost") }
        // Recheck the local Stop sharing control after display changes.
        if (try? showNotice()) == nil { return end("notice_lost") }

        let nowLocked = PhysicalScreenMode.sessionLocked()
        let resized = abs(current.frame.width - frame.width) >= 1 || abs(current.frame.height - frame.height) >= 1
            || current.scale != scale
        // A window dragged to another display is captured from that one.
        let movedDisplay = current.display != targetDisplay
        let movedWindow = current.frame.origin != frame.origin
        let changed = resized || nowLocked != locked || nowAccessible != accessibilityGranted
        accessibilityGranted = nowAccessible
        if nowLocked || !consent.control || !nowAccessible {
            leases.clear(laneId: Self.leaseKey)
        }
        if resized || movedDisplay || leases.lease(forLane: Self.leaseKey)?.isValid(now: Date()) != true {
            input.cleanupLane(laneId: Self.leaseKey)
        }
        frame = current.frame
        scale = current.scale
        targetDisplay = current.display
        locked = nowLocked
        if resized || movedDisplay, streaming, !restarting {
            do { try startStream() } catch { return end("capture_stopped", message: describe(error)) }
        } else if movedWindow || ProcessInfo.processInfo.systemUptime - lastWindowRefresh >= 2 {
            // Keep consent and lock checks frequent. Only walk accessibility
            // on input, window movement or a slower refresh for local edits.
            refreshPicture()
        }
        if changed, !ended, let fields = try? snapshot() {
            output.write(.event(DriverEvent(event: "physical.changed", fields: fields)))
        }
    }

    private func describe(_ error: Error) -> String {
        (error as? DriverError)?.message ?? error.localizedDescription
    }

    private func snapshot() throws -> [String: JSONValue] {
        guard target != nil else { throw gone() }
        return [
            "width": .double(frame.width.rounded()),
            "height": .double(frame.height.rounded()),
            "scale": .double(scale),
            "name": targetName.map { .string($0) } ?? .null,
            "locked": .bool(locked),
            "accessibilityGranted": .bool(accessibilityGranted),
            "systemAudioAvailable": .bool(capture.supportsAudio),
            "displayMode": .string(fit?.route.valid == true ? "virtual" : "shared"),
        ]
    }

    // MARK: Targets

    private struct Located {
        let frame: CGRect
        let scale: Double
        let pid: pid_t?
        let name: String?
        let display: CGDirectDisplayID?
    }

    private struct WindowRow {
        let id: UInt32
        let pid: pid_t
        let layer: Int
        let alpha: Double
        let frame: CGRect
        let app: String?
        let title: String?
    }

    private static func realDisplays() -> [CGDirectDisplayID] {
        OneScreenMode.onlineDisplays().filter { id in
            !VirtualDisplayIdentity.isADEDisplay(id)
                // The copies in a mirror set show the same picture.
                && CGDisplayMirrorsDisplay(id) == kCGNullDirectDisplay
        }
    }

    private static func scale(of id: CGDirectDisplayID) -> Double {
        guard let mode = CGDisplayCopyDisplayMode(id), mode.width > 0 else { return 1 }
        return Double(mode.pixelWidth) / Double(mode.width)
    }

    private static func windowRows(_ options: CGWindowListOption, _ id: CGWindowID = kCGNullWindowID) -> [WindowRow] {
        guard let list = CGWindowListCopyWindowInfo(options, id) as? [[String: Any]] else { return [] }
        return list.compactMap { info in
            guard let number = info[kCGWindowNumber as String] as? NSNumber,
                  let pid = info[kCGWindowOwnerPID as String] as? NSNumber,
                  let bounds = info[kCGWindowBounds as String] as? NSDictionary,
                  let frame = CGRect(dictionaryRepresentation: bounds)
            else { return nil }
            return WindowRow(
                id: number.uint32Value,
                pid: pid.int32Value,
                layer: (info[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0,
                alpha: (info[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1,
                frame: frame,
                app: info[kCGWindowOwnerName as String] as? String,
                title: info[kCGWindowName as String] as? String
            )
        }
    }

    /// The real display a window is on. Nil on a lane's display, or on none.
    private static func realDisplay(for frame: CGRect) -> CGDirectDisplayID? {
        let center = CGPoint(x: frame.midX, y: frame.midY)
        var ids = [CGDirectDisplayID](repeating: 0, count: 8)
        var count: UInt32 = 0
        CGGetDisplaysWithPoint(center, UInt32(ids.count), &ids, &count)
        let under = ids.prefix(Int(count))
        guard !under.contains(where: VirtualDisplayIdentity.isADEDisplay) else { return nil }
        let real = realDisplays()
        // The frame is also the input coordinate space. A partial crop would
        // show a different region than the one receiving touches.
        return under.first { real.contains($0) && CGDisplayBounds($0).contains(frame) }
    }

    private func listTargets() -> [String: JSONValue] {
        let names = Dictionary(
            NSScreen.screens.compactMap { screen -> (UInt32, String)? in
                (screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)
                    .map { ($0.uint32Value, screen.localizedName) }
            },
            uniquingKeysWith: { first, _ in first }
        )
        var displays = Self.realDisplays().enumerated().map { index, id -> JSONValue in
            let bounds = CGDisplayBounds(id)
            return .object([
                "id": .int(Int(id)),
                "name": .string(names[id] ?? "Display \(index + 1)"),
                "width": .double(bounds.width),
                "height": .double(bounds.height),
                "scale": .double(Self.scale(of: id)),
                "primary": .bool(CGDisplayIsMain(id) != 0),
            ])
        }
        if let route = fit?.route, route.valid {
            displays.insert(.object([
                "id": .int(Int(route.original)), "name": .string(targetName ?? "Display"),
                "width": .double(frame.width), "height": .double(frame.height),
                "scale": .double(scale), "primary": .bool(true),
            ]), at: 0)
        }
        let windows = Self.windowRows([.optionOnScreenOnly, .excludeDesktopElements])
            .filter(isShareable)
            .prefix(200)
            .compactMap { row -> JSONValue? in
                // The chooser still lists the original screen's windows. Opening
                // one revalidates its frame after the mirror has been removed.
                let display: CGDirectDisplayID
                if let route = fit?.route, route.valid, frame.contains(row.frame) {
                    display = route.original
                } else if let real = Self.realDisplay(for: row.frame) {
                    display = real
                } else { return nil }
                return .object([
                    "id": .int(Int(row.id)),
                    "appName": row.app.map { .string($0) } ?? .null,
                    "title": row.title.flatMap { $0.isEmpty ? nil : .string($0) } ?? .null,
                    "width": .double(row.frame.width),
                    "height": .double(row.frame.height),
                    "displayId": .int(Int(display)),
                ])
            }
        return ["displays": .array(displays), "windows": .array(Array(windows))]
    }

    /// An ordinary app window of a size a person would pick.
    private func isShareable(_ row: WindowRow) -> Bool {
        row.layer == 0 && row.alpha > 0 && row.pid != getpid() && row.frame.width >= 100 && row.frame.height >= 60
    }

    private func locate(_ target: PhysicalScreenTarget) -> Located? {
        switch target {
        case .display(let id):
            if let route = fit?.route {
                guard id == route.original, route.valid else { return nil }
                return Located(frame: CGDisplayBounds(route.source), scale: Self.scale(of: route.source),
                               pid: nil, name: targetName, display: route.source)
            }
            guard Self.realDisplays().contains(id) else { return nil }
            let bounds = CGDisplayBounds(id)
            guard bounds.width >= 1, bounds.height >= 1 else { return nil }
            let name = NSScreen.screens.first {
                ($0.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value == id
            }?.localizedName
            return Located(frame: bounds, scale: Self.scale(of: id), pid: nil, name: name ?? targetName ?? "Display", display: id)
        case .window(let id):
            guard let row = Self.windowRows(.optionIncludingWindow, id).first(where: { $0.id == id }),
                  isShareable(row), targetPid == nil || targetPid == row.pid,
                  let display = Self.realDisplay(for: row.frame)
            else { return nil }
            let title = row.title.flatMap { $0.isEmpty ? nil : $0 }
            return Located(
                frame: row.frame,
                scale: Self.scale(of: display),
                pid: row.pid,
                name: [row.app, title].compactMap { $0 }.joined(separator: " · "),
                display: display
            )
        }
    }

    // MARK: Open and stream

    private func open(_ request: DriverRequest) throws -> [String: JSONValue] {
        try requireConsent()
        try requireScreenRecording()
        try requireUnlocked()
        guard target == nil else {
            throw DriverError(code: PhysicalScreenErrorCode.busy, message: "This helper already shares something.")
        }
        guard let wanted = PhysicalScreenTarget.parse(request.object("target")) else {
            throw DriverError(code: DriverErrorCode.invalidArgument, message: "target needs a type and an id.")
        }
        guard let located = locate(wanted) else { throw gone() }
        if let name = request.string("viewer"), !name.isEmpty { viewer = String(name.prefix(64)) }
        target = wanted
        targetName = located.name
        targetPid = located.pid
        targetDisplay = located.display
        frame = located.frame
        scale = located.scale
        do {
            try showNotice()
        } catch {
            target = nil
            throw error
        }
        // A person is watching from elsewhere, so the display stays awake. This
        // does not unlock anything.
        activity = ProcessInfo.processInfo.beginActivity(
            options: [.idleDisplaySleepDisabled, .idleSystemSleepDisabled, .userInitiated],
            reason: "Sharing this screen with a paired device"
        )
        accessibilityGranted = AXIsProcessTrusted()
        startChecks()
        return try snapshot()
    }

    /// Stop reading the old display before removing it. Keep the same login,
    /// subscription, input lease and audio preference through the transition.
    private func changeDisplay(_ request: DriverRequest) throws -> [String: JSONValue] {
        let consent = try requireConsent()
        guard consent.control, streaming, !restarting, !posting, case .display(let original) = target,
              let lease = leases.lease(forLane: Self.leaseKey), lease.isValid(now: Date()),
              lease.holderId == request.string("holderId"), fit?.route.valid != false else {
            throw notAllowed("Take control of the shared display before resizing.")
        }
        try requireUnlocked()
        try requireAccessibility()
        try requireScreenRecording()
        let size = request.object("fit")
        if size == nil && fit == nil {
            var result = try snapshot()
            result["displayUnchanged"] = .bool(true)
            return result
        }
        input.cleanupLane(laneId: Self.leaseKey)
        let audio = capture.audioEnabled
        streaming = false
        capture.stop()
        do {
            try restoreFit()
            if let size, lease.isValid(now: Date()),
               leases.lease(forLane: Self.leaseKey)?.holderId == lease.holderId {
                try beginFit(original, size: size)
            }
            do {
                try startStream(audio: audio)
            } catch {
                guard fit != nil, !ended else { throw error }
                try restoreFit()
                try startStream(audio: audio)
            }
            return try snapshot()
        } catch {
            end("capture_stopped", message: describe(error))
            throw error
        }
    }

    private func beginFit(_ original: CGDirectDisplayID, size: [String: JSONValue]) throws {
        guard fit == nil else { return }
        try requireScreenRecording()
        try showNotice()
        changingDisplay = true
        defer { changingDisplay = false }
        fit = PhysicalScreenFit.begin(host: displayHost, original: original, size: size) {
            !self.ended && PhysicalScreenConsent.read(path: self.consentPath)?.control == true
                && !PhysicalScreenMode.sessionLocked() && AXIsProcessTrusted()
        }
        try refreshDisplay()
    }

    private func restoreFit() throws {
        guard let previous = fit else { return }
        changingDisplay = true
        defer { changingDisplay = false }
        fit = nil
        previous.restore()
        try refreshDisplay()
    }

    private func refreshDisplay() throws {
        guard let target, let current = locate(target) else { throw gone() }
        frame = current.frame
        scale = current.scale
        targetDisplay = current.display
        locked = PhysicalScreenMode.sessionLocked()
        try showNotice()
    }

    private func startStream(audio: Bool? = nil) throws {
        try requireConsent()
        guard let target else { throw gone() }
        guard !restarting else {
            throw DriverError(code: PhysicalScreenErrorCode.busy, message: "The picture is already starting.")
        }
        try showNotice()
        guard let region = pictureRegion(for: target) else { throw gone() }
        restarting = true
        streaming = true
        defer { restarting = false }
        do {
            try capture.start(region: region, scale: scale, audio: audio ?? capture.audioEnabled, consentPath: consentPath)
        } catch {
            streaming = false
            throw error
        }
        // Stopped, or revoked, while ScreenCaptureKit was starting.
        if ended || !streaming { capture.stop() }
    }

    /// What the picture shows now: the display, or the window with exactly the
    /// windows a click may reach (`PhysicalInputGate.pictureWindows`).
    private func pictureRegion(for target: PhysicalScreenTarget) -> PhysicalCaptureRegion? {
        switch target {
        case .display:
            guard let id = targetDisplay, locate(target)?.display == id else { return nil }
            return PhysicalCaptureRegion(displayId: id, window: nil, frame: frame, fit: fit?.route)
        case .window(let id):
            guard let display = targetDisplay, CGDisplayBounds(display).contains(frame) else { return nil }
            lastWindowRefresh = ProcessInfo.processInfo.systemUptime
            let onScreen = Self.windowRows([.optionOnScreenOnly, .excludeDesktopElements]).map {
                PhysicalInputGate.Listing(windowId: $0.id, pid: $0.pid, layer: $0.layer, alpha: $0.alpha, frame: $0.frame)
            }
            let shown = PhysicalInputGate.pictureWindows(
                targetId: id, targetPid: targetPid, targetFrame: frame,
                attached: attachedWindows(), onScreen: onScreen, ownPid: getpid()
            )
            return PhysicalCaptureRegion(displayId: display, window: (id, shown), frame: frame)
        }
    }

    /// Follows a window share's move, sheets and menus without a restart.
    private func refreshPicture() {
        guard !ended, streaming, !restarting, let target, case .window = target,
              let region = pictureRegion(for: target)
        else { return }
        capture.update(region: region)
    }

    /// A click or a drag often opens a menu or a sheet: show it soon, not at the next check.
    private func refreshPictureSoon() {
        guard case .window = target else { return }
        for delay in [0.12, 0.35] {
            DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in self?.refreshPicture() }
        }
    }

    // MARK: Input

    private func post(_ request: DriverRequest) throws -> [String: JSONValue] {
        let holderId = request.string("holderId")
        let kind = try request.requireString("kind")
        if kind == "releaseInput" {
            // Lift only our recorded press. A late cancellation must not
            // synthesize a mouse-up for the person sitting at the Mac.
            try input.releaseInput(laneId: Self.leaseKey, holderId: holderId, button: nil, home: nil)
            return [:]
        }
        guard try requireConsent().control else { throw notAllowed("This Mac only allows viewing.") }
        try requireAccessibility()
        try requireUnlocked()
        try input.authorize(laneId: Self.leaseKey, holderId: holderId)
        guard !notice.menuOpen else { throw covered(.pointerOwnNotice, kind: Self.safeInputKind(kind)) }
        guard !posting, !restarting else {
            throw DriverError(code: PhysicalScreenErrorCode.busy, message: "The last action is still running.")
        }
        guard let target, let located = locate(target) else { throw gone() }
        // Let the capture follow a move or resize before accepting input.
        let safeKind = Self.safeInputKind(kind)
        if located.display != targetDisplay {
            throw covered(.staleDisplay, kind: safeKind)
        }
        if located.frame != frame {
            throw covered(.staleFrame, kind: safeKind)
        }
        posting = true
        defer { posting = false }

        switch kind {
        case "mouseDown", "mouseUp":
            guard streaming, case .display = target, request.string("button") == "left",
                  (request.stringArray("modifiers") ?? []).isEmpty else {
                throw notAllowed("Live dragging needs a shared display and the left mouse button.")
            }
            let point = try globalPoint(request.fields)
            try requirePointer(at: point, raise: false, kind: kind)
            if kind == "mouseDown" {
                try input.buttonDown(laneId: Self.leaseKey, holderId: holderId, at: point, button: "left", modifiers: [])
            } else {
                try input.buttonUp(laneId: Self.leaseKey, holderId: holderId, at: point)
                refreshPictureSoon()
            }
        case "move":
            let point = try globalPoint(request.fields)
            try requirePointer(at: point, raise: false, kind: "move")
            try input.move(laneId: Self.leaseKey, holderId: holderId, to: point)
        case "click":
            let point = try globalPoint(request.fields)
            try requirePointer(at: point, raise: true, kind: "click")
            try input.click(
                laneId: Self.leaseKey, holderId: holderId, at: point,
                button: request.string("button") == "right" ? "right" : "left",
                // 2 selects a word, 3 a line or a paragraph.
                count: max(1, min(3, request.int("count") ?? 1))
            )
            refreshPictureSoon()
        case "scroll":
            let point = try globalPoint(request.fields)
            try requirePointer(at: point, raise: false, kind: "scroll")
            try input.scroll(
                laneId: Self.leaseKey, holderId: holderId, at: point,
                direction: try request.requireString("direction"), amount: request.int("amount") ?? 3
            )
        case "drag":
            let from = try globalPoint(request.object("from") ?? [:])
            let to = try globalPoint(request.object("to") ?? [:])
            try requirePointer(at: from, raise: true, kind: "drag")
            // The drop must reach the target too, not a window in front of it.
            try requirePointer(at: to, raise: false, kind: "drag")
            let bounds = frame
            try input.drag(
                laneId: Self.leaseKey, holderId: holderId, from: from, to: to,
                durationMs: max(0, min(5000, request.int("durationMs") ?? 250)),
                // The consent again at every step, and the bounds the drag began with.
                verify: { [weak self] point in
                    guard let self, !self.ended else { return DriverError(code: PhysicalScreenErrorCode.notAllowed, message: "Sharing ended.") }
                    if PhysicalScreenConsent.read(path: self.consentPath)?.control != true {
                        return self.notAllowed("Control of this Mac was turned off.")
                    }
                    return bounds.contains(point) ? nil : self.covered(.dragOutOfBounds, kind: "drag")
                }
            )
            refreshPictureSoon()
        case "press":
            try requireFocus(kind: "press")
            try input.key(
                laneId: Self.leaseKey, holderId: holderId,
                key: try request.requireString("key"), modifiers: request.stringArray("modifiers") ?? [],
                targetPid: keyPid()
            )
        case "type":
            let text = Array(try request.requireString("text"))
            // In short runs, so a focus that moves away stops the rest.
            for start in stride(from: 0, to: text.count, by: 32) {
                if start > 0 { RunLoopPump.wait(until: { false }, timeout: 0.01) }
                guard !ended, try requireConsent().control else { throw notAllowed("Control of this Mac was turned off.") }
                try requireFocus(kind: "type")
                try input.text(
                    laneId: Self.leaseKey, holderId: holderId,
                    text: String(text[start..<min(start + 32, text.count)]), targetPid: keyPid()
                )
            }
            if request.bool("submit") == true {
                try requireFocus(kind: "type")
                try input.key(laneId: Self.leaseKey, holderId: holderId, key: "return", modifiers: [], targetPid: keyPid())
            }
        default:
            throw DriverError(code: DriverErrorCode.invalidArgument, message: "Unknown input \(kind).")
        }
        return [:]
    }

    /// Safe diagnostic reasons for `physical_target_covered` — fixed categories
    /// only, never app names, window titles, PIDs, window IDs, coordinates, or
    /// keystrokes.
    private enum CoveredReason: String {
        case staleDisplay = "stale_geometry_display"
        case staleFrame = "stale_geometry_frame"
        case dragOutOfBounds = "stale_geometry_drag_bounds"
        case focusNoFrontmost = "focus_no_frontmost"
        case focusOtherApp = "focus_other_app"
        case focusNoWindow = "focus_no_window"
        case focusOtherWindow = "focus_other_window"
        case focusOtherDisplay = "focus_other_display"
        case pointerNoHit = "pointer_no_hit"
        case pointerOwnNotice = "pointer_own_notice"
        case pointerSameAppOtherWindow = "pointer_same_app_other_window"
        case pointerOtherApp = "pointer_other_app"
        case pointerOtherAppOverlay = "pointer_other_app_overlay"
        case pointerUnknown = "pointer_unknown"

        var userMessage: String {
            switch self {
            case .staleDisplay, .staleFrame, .dragOutOfBounds:
                return "The shared screen moved or resized. Nothing was sent."
            case .focusNoFrontmost, .focusOtherApp, .focusNoWindow, .focusOtherWindow, .focusOtherDisplay:
                return "Keyboard focus is outside the shared target. Nothing was sent."
            case .pointerNoHit, .pointerOwnNotice, .pointerSameAppOtherWindow, .pointerOtherApp, .pointerOtherAppOverlay, .pointerUnknown:
                return "Something else is in front there. Nothing was sent."
            }
        }
    }

    private static func safeInputKind(_ kind: String) -> String {
        switch kind {
        case "move", "click", "scroll", "drag", "press", "type", "releaseInput", "mouseDown", "mouseUp":
            return kind
        default:
            return "unknown"
        }
    }

    private func covered(_ reason: CoveredReason, kind: String) -> DriverError {
        let targetKind: String
        switch target {
        case .display: targetKind = "display"
        case .window: targetKind = "window"
        case nil: targetKind = "none"
        }
        let key = "\(reason.rawValue):\(kind):\(targetKind)"
        let now = ProcessInfo.processInfo.systemUptime
        if lastCoveredLog?.key != key || now - (lastCoveredLog?.uptime ?? 0) >= 1.0 {
            lastCoveredLog = (key, now)
            log("input refused (\(PhysicalScreenErrorCode.covered)): reason=\(reason.rawValue) kind=\(kind) target=\(targetKind)")
        }
        return DriverError(
            code: PhysicalScreenErrorCode.covered,
            message: reason.userMessage
        )
    }

    private func globalPoint(_ fields: [String: JSONValue]) throws -> CGPoint {
        guard let x = fields["x"]?.doubleValue, let y = fields["y"]?.doubleValue,
              let point = PhysicalInputGate.globalPoint(x: x, y: y, in: frame)
        else {
            throw DriverError(code: PhysicalScreenErrorCode.outside, message: "That point is outside the shared screen.")
        }
        return point
    }

    /// Keys for one window go to its app only, past no global shortcut.
    private func keyPid() -> pid_t? {
        if case .window = target { return targetPid }
        return nil
    }

    private func requirePointer(at point: CGPoint, raise: Bool, kind: String) throws {
        guard let reason = pointerBlockReason(at: point) else { return }
        if raise, case .window(let id) = target, let pid = targetPid, raiseWindow(id, pid: pid) {
            RunLoopPump.wait(until: { self.ended || self.pointerBlockReason(at: point) == nil }, timeout: Self.raiseWait)
            // The wait served other requests: everything is checked again.
            if ended { throw notAllowed("Sharing ended.") }
            guard try requireConsent().control else { throw notAllowed("Control of this Mac was turned off.") }
            guard let afterRaise = pointerBlockReason(at: point) else { return }
            throw covered(afterRaise, kind: kind)
        }
        throw covered(reason, kind: kind)
    }

    private func pointerBlockReason(at point: CGPoint) -> CoveredReason? {
        guard let target else { return .pointerUnknown }
        let currentHit = hit(at: point)
        let ownPid = getpid()
        if PhysicalInputGate.allowsPointer(
            target: target, hit: currentHit, targetPid: targetPid, attached: attachedWindows(), ownPid: ownPid
        ) {
            return nil
        }
        guard let currentHit else { return .pointerNoHit }
        if currentHit.pid == ownPid { return .pointerOwnNotice }
        if let targetPid, currentHit.pid == targetPid { return .pointerSameAppOtherWindow }
        return currentHit.layer > 0 ? .pointerOtherAppOverlay : .pointerOtherApp
    }

    /// The window server's answer to "what would a click here hit".
    private func hit(at point: CGPoint) -> PhysicalInputGate.Hit? {
        let primary = CGDisplayBounds(CGMainDisplayID())
        let number = NSWindow.windowNumber(
            at: NSPoint(x: point.x, y: primary.height - point.y),
            belowWindowWithWindowNumber: 0
        )
        guard number > 0, let id = UInt32(exactly: number),
              let row = Self.windowRows(.optionIncludingWindow, id).first(where: { $0.id == id })
        else { return nil }
        return .init(windowId: id, pid: row.pid, layer: row.layer)
    }

    private func axWindow(_ id: CGWindowID, pid: pid_t) -> AXUIElement? {
        elements(AXUIElementCreateApplication(pid), kAXWindowsAttribute).first { AXWindowBridge.windowId(of: $0) == id }
    }

    private func elements(_ element: AXUIElement, _ attribute: String) -> [AXUIElement] {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success else { return [] }
        return value as? [AXUIElement] ?? []
    }

    /// The target window's sheets.
    private func attachedWindows() -> Set<UInt32> {
        guard case .window(let id) = target, let pid = targetPid, let window = axWindow(id, pid: pid) else { return [] }
        return Set(elements(window, kAXChildrenAttribute).compactMap { child in
            var role: CFTypeRef?
            guard AXUIElementCopyAttributeValue(child, kAXRoleAttribute as CFString, &role) == .success,
                  role as? String == kAXSheetRole
            else { return nil }
            return AXWindowBridge.windowId(of: child)
        })
    }

    private func raiseWindow(_ id: CGWindowID, pid: pid_t) -> Bool {
        guard let window = axWindow(id, pid: pid), let app = NSRunningApplication(processIdentifier: pid) else { return false }
        app.activate()
        return AXUIElementPerformAction(window, kAXRaiseAction as CFString) == .success
    }

    private func requireFocus(kind: String) throws {
        guard let target else { throw gone() }
        let frontmost = NSWorkspace.shared.frontmostApplication?.processIdentifier
        var focusedId: CGWindowID?
        var focusedFrame: CGRect?
        if let frontmost {
            var value: CFTypeRef?
            let app = AXUIElementCreateApplication(frontmost)
            if AXUIElementCopyAttributeValue(app, kAXFocusedWindowAttribute as CFString, &value) == .success,
               let value, CFGetTypeID(value) == AXUIElementGetTypeID() {
                focusedId = AXWindowBridge.windowId(of: value as! AXUIElement)
                focusedFrame = focusedId.flatMap { id in
                    Self.windowRows(.optionIncludingWindow, id).first { $0.id == id }?.frame
                }
            }
        }
        guard PhysicalInputGate.allowsKeys(
            target: target, frontmostPid: frontmost, focusedWindowId: focusedId, focusedFrame: focusedFrame,
            targetPid: targetPid, attached: attachedWindows(), targetFrame: frame,
            // A lane's display counts: a key must not reach it.
            displayCount: onlineDisplayCount()
        ) else {
            throw covered(
                focusBlockReason(
                    target: target, frontmost: frontmost, focusedId: focusedId, focusedFrame: focusedFrame
                ),
                kind: kind
            )
        }
    }

    private func focusBlockReason(
        target: PhysicalScreenTarget,
        frontmost: pid_t?,
        focusedId: CGWindowID?,
        focusedFrame: CGRect?
    ) -> CoveredReason {
        guard let frontmost else { return .focusNoFrontmost }
        switch target {
        case .display:
            if focusedId == nil || focusedFrame == nil { return .focusNoWindow }
            return .focusOtherDisplay
        case .window:
            guard let targetPid, frontmost == targetPid else { return .focusOtherApp }
            if focusedId == nil { return .focusNoWindow }
            return .focusOtherWindow
        }
    }

    /// Unread counts as more than one: the check for a single display is the lenient one.
    private func onlineDisplayCount() -> Int {
        let count = OneScreenMode.onlineDisplays().count
        guard count > 0 else { return 2 }
        // A verified mirror pair is one input surface. Other lane displays still count.
        return count > 1 && fit?.route.valid == true ? count - 1 : count
    }
}
