/// Finding windows, moving them onto a lane's display, and keeping them there.
///
/// Enumeration is CoreGraphics (`CGWindowListCopyWindowInfo`), because that is
/// the only list that includes windows the user cannot see. Moving is
/// Accessibility (`kAXPositionAttribute`), because that is the only way to move
/// another process's window without being that process.
///
/// The two APIs do not share an identifier, which is the awkward part of this
/// file: CoreGraphics knows a `CGWindowID`, Accessibility knows an
/// `AXUIElement`. `_AXUIElementGetWindow` bridges them and is private, so it is
/// resolved with `dlsym` and there is a title-and-frame fallback for the day it
/// disappears.
///
/// Window ids die with their process. Nothing here caches one across a relaunch,
/// and the service must not either.

import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import ADEDesktopDriverCore

struct DesktopWindow {
    var id: CGWindowID
    var pid: pid_t
    var appName: String
    var bundleId: String?
    var title: String?
    var frame: CGRect
    var laneId: String?
    var origin: String
    var onDisplayId: CGDirectDisplayID?
    var minimized: Bool
    var singleInstance: Bool
    /// The window-server layer: 0 for an ordinary window, 3 for a floating
    /// palette, 8 for an app-modal alert or panel. See `WindowLayerPolicy`.
    var layer: Int = 0
    /// The window a sheet is attached to, for a sheet entry. A sheet moves
    /// with its parent and its buttons are in its parent's tree, so it is
    /// claimed through the parent and never parked on its own.
    var sheetOf: CGWindowID? = nil
    /// The app's icon, base64 PNG. Carried by the first window of each bundle
    /// id in a listing and nil on the rest — see `WindowControl.appIconBase64`.
    var iconPng: String? = nil

    /// `MacDesktopWindow`, field for field.
    func asJSON() -> [String: JSONValue] {
        // Built in steps with explicit types: one chained literal timed out
        // the type checker on the release runners.
        let frameJSON: [String: JSONValue] = [
            "x": .double(Double(frame.origin.x)),
            "y": .double(Double(frame.origin.y)),
            "width": .double(Double(frame.width)),
            "height": .double(Double(frame.height)),
        ]
        var json: [String: JSONValue] = [
            "id": .int(Int(id)),
            "pid": .int(Int(pid)),
            "appName": .string(appName),
            "bundleId": bundleId.map(JSONValue.string) ?? .null,
            "title": title.map(JSONValue.string) ?? .null,
            "frame": .object(frameJSON),
            "laneId": laneId.map(JSONValue.string) ?? .null,
            "origin": .string(origin),
            "onDisplayId": onDisplayId.map { JSONValue.int(Int($0)) } ?? .null,
            "minimized": .bool(minimized),
            "singleInstance": .bool(singleInstance),
            "layer": .int(layer),
        ]
        // Omitted rather than sent as null on every row that does not carry
        // one: a listing is mostly rows without an icon.
        if let iconPng { json["iconPng"] = .string(iconPng) }
        if let sheetOf { json["sheetOf"] = .int(Int(sheetOf)) }
        return json
    }
}

/// A lane app's new window the watcher could not move onto the lane's display.
struct OffLaneWindow {
    var laneId: String
    var pid: pid_t
    var appName: String
    var title: String?
    var reason: String

    func warning(windowId: CGWindowID) -> String {
        let name = title.map { "\(appName) (\"\($0)\")" } ?? appName
        return "Window \(windowId) of \(name) is on the user's display, and DAEX could not move it to this lane (\(reason)). Ask the user to close it or drag it onto this lane's screen."
    }
}

/// `_AXUIElementGetWindow`, resolved at runtime.
///
/// Private, and the only direct CGWindowID → AXUIElement bridge that exists.
/// When it cannot be resolved, `WindowControl` falls back to matching an app's
/// AX windows by title and frame, which is right almost always and ambiguous
/// for two identical untitled windows — a trade the alternative (no parking at
/// all) loses.
enum AXWindowBridge {
    private typealias GetWindow = @convention(c) (AXUIElement, UnsafeMutablePointer<CGWindowID>) -> AXError
    private static let getWindow: GetWindow? = {
        let rtldDefault = UnsafeMutableRawPointer(bitPattern: -2)
        guard let symbol = dlsym(rtldDefault, "_AXUIElementGetWindow") else { return nil }
        return unsafeBitCast(symbol, to: GetWindow.self)
    }()

    static var isAvailable: Bool { getWindow != nil }

    static func windowId(of element: AXUIElement) -> CGWindowID? {
        guard let getWindow else { return nil }
        var value: CGWindowID = 0
        guard getWindow(element, &value) == .success, value != 0 else { return nil }
        return value
    }
}

/// `responsibility_get_pid_responsible_for_pid`, resolved at runtime.
///
/// Private, and the only thing that names the app a system service works for: launchd
/// starts the service, so its parent process does not tell. An app that a shell or DAEX
/// started has that one as its responsible process, and its services do too.
enum ResponsibleProcess {
    private typealias GetPid = @convention(c) (pid_t) -> pid_t
    private static let getPid: GetPid? = {
        let rtldDefault = UnsafeMutableRawPointer(bitPattern: -2)
        guard let symbol = dlsym(rtldDefault, "responsibility_get_pid_responsible_for_pid") else { return nil }
        return unsafeBitCast(symbol, to: GetPid.self)
    }()

    /// The process that a process works for, or nil when it works for none.
    static func pid(of pid: pid_t) -> pid_t? {
        guard let host = getPid?(pid), host > 0, host != pid else { return nil }
        return host
    }
}

/// What an app answered when asked for its windows.
enum AXWindowsRead {
    case listed([AXUIElement])
    /// It timed out, now or just before; `stalledApps` names it.
    case stalled
    case refused(Int32)
}

final class WindowControl {
    /// Apps that refuse to run twice. Checked against the bundle's own
    /// `LSMultipleInstancesProhibited` first; this list is the backstop for the
    /// well-known ones that do not declare it.
    static let knownSingleInstanceBundleIds: Set<String> = [
        "com.apple.dt.Xcode",
        "com.apple.iphonesimulator",
        "com.apple.CoreSimulator.SimulatorTrampoline",
        "com.apple.finder",
        "com.apple.Safari",
        "com.tinyspeck.slackmacgap",
        "com.apple.Terminal",
        "com.apple.systempreferences",
    ]

    /// How many times a window that leaves its display is dragged back before
    /// the driver stops fighting it and says so.
    static let maxReparkAttempts = 3

    let ownership: OwnershipRegistry
    let log: (String) -> Void
    let emit: (DriverEvent) -> Void

    /// "Is a real drag holding the mouse button right now?"
    ///
    /// Injected rather than reached for: the watcher's 1-second sweep runs on
    /// the same run loop the drag loop pumps, so without this the sweep can
    /// move a window — possibly the one under the pointer — in the middle of a
    /// gesture. Set by `DriverRuntime`; defaults to "no" so the watcher is
    /// still testable on its own.
    var isGestureInFlight: () -> Bool = { false }

    /// bundle id → base64 PNG, or nil when that app has no readable icon.
    ///
    /// Held for the driver's lifetime: an app's icon does not change while it
    /// is running, and re-rendering eight PNGs on every refresh of a picker
    /// that refreshes on every `windows-changed` is pure waste.
    private var iconCache: [String: String?] = [:]
    private var singleInstanceCache: [String: Bool] = [:]

    private var originalFrames: [CGWindowID: CGRect] = [:]
    var reparkAttempts: [CGWindowID: Int] = [:]
    private var windowOrigins: [CGWindowID: String] = [:]
    /// The app of each held window, for when the window server names it no more.
    private var windowPids: [CGWindowID: pid_t] = [:]
    var observers: [pid_t: AXObserver] = [:]
    /// The watched pids, and which of their windows the sweep still has to
    /// park. See `NewWindowTracker`.
    let newWindows = NewWindowTracker()
    /// The app instances each lane started. Only these quit when the lane's
    /// display goes away.
    let launchedApps = LaunchedAppRegistry()
    /// The lanes being stopped right now. `launch` and `park` refuse them;
    /// `DriverRuntime` sets it around every stop and checks it for captures.
    let stopGate = LaneStopGate()
    /// True while a sweep runs. A park inside a sweep pumps the run loop, and
    /// the poll timer or an observer callback would otherwise start a second
    /// sweep inside the first one.
    var isSweeping = false
    var pollTimer: Timer?
    /// New windows of a lane's apps that the watcher could not move off the
    /// user's screen, by window id. Read by `observe` as a warning, and
    /// dropped as soon as the window ends or reaches the lane's display.
    var offLaneWindows: [CGWindowID: OffLaneWindow] = [:]
    /// A window that left the screen while a lane held it, with the original
    /// frame and origin preserved so re-parking it on return does not overwrite
    /// its home frame with the lane's display frame.
    struct HiddenWindowHold {
        var laneId: String
        var pid: pid_t
        var originalFrame: CGRect?
        var origin: String?
    }

    /// The windows that left the screen while a lane held them, but did not end: a palette
    /// that its app hides, or a window on another Space. See `returnHiddenWindows`.
    var hiddenWindows: [CGWindowID: HiddenWindowHold] = [:]
    private var placements: [String: DisplayPlacement] = [:]
    private var displayIds: [String: CGDirectDisplayID] = [:]
    /// Lanes bound to the Mac's primary display (DAEX Cloud Mac). Their
    /// display is the only screen there is, so a release or a stop leaves
    /// their windows where they are instead of moving them "home".
    private var primaryDisplayLanes: Set<String> = []
    /// laneId → which of the lane's displays `placements` describes. See
    /// `LanePlacement`: a park compares it across its wait.
    private var placementGenerations: [String: UInt64] = [:]
    private var nextPlacementGeneration: UInt64 = 1
    /// The windows that a park waits for. Their lane does not have them yet.
    private var parking: Set<CGWindowID> = []
    let lock = NSRecursiveLock()
    /// Each app's sheets, kept while it shows the same windows. See `knownSheets`.
    private var sheetMaps: [pid_t: SheetMap] = [:]
    /// The user's apps that were asked for their page; see `PageContents.swift`.
    var pageRequests: [pid_t: String] = [:]

    /// Apps that stopped answering the Accessibility API recently. Shared with
    /// the observation walk, so a stall one of them sees is skipped by the
    /// other instead of paid for again. See `AXWalkBudget.swift`.
    let stalls: AXStallRegistry
    /// The window server's entries for a set of options, front to back.
    let windowInfo: (CGWindowListOption) -> [[String: Any]]
    /// The active displays and their global frames.
    private let activeDisplays: () -> [(id: CGDirectDisplayID, bounds: CGRect)]
    private let runningApplication: (pid_t) -> NSRunningApplication?
    private let responsibleProcess: (pid_t) -> pid_t?

    init(
        ownership: OwnershipRegistry,
        log: @escaping (String) -> Void,
        emit: @escaping (DriverEvent) -> Void,
        stalls: AXStallRegistry = AXStallRegistry(),
        windowInfo: @escaping (CGWindowListOption) -> [[String: Any]] = {
            CGWindowListCopyWindowInfo($0, kCGNullWindowID) as? [[String: Any]] ?? []
        },
        activeDisplays: @escaping () -> [(id: CGDirectDisplayID, bounds: CGRect)] = WindowControl.activeDisplayBounds,
        runningApplication: @escaping (pid_t) -> NSRunningApplication? = { NSRunningApplication(processIdentifier: $0) },
        responsibleProcess: @escaping (pid_t) -> pid_t? = ResponsibleProcess.pid(of:)
    ) {
        self.ownership = ownership
        self.log = log
        self.emit = emit
        self.stalls = stalls
        self.windowInfo = windowInfo
        self.activeDisplays = activeDisplays
        self.runningApplication = runningApplication
        self.responsibleProcess = responsibleProcess
    }

    // -----------------------------------------------------------------------
    // Lane display bookkeeping
    // -----------------------------------------------------------------------

    /// `isPrimaryDisplay` nil keeps what the lane already was: a display that
    /// moved is still the same kind of display.
    func setPlacement(
        laneId: String,
        placement: DisplayPlacement,
        displayId: CGDirectDisplayID,
        isPrimaryDisplay: Bool? = nil
    ) {
        lock.lock()
        defer { lock.unlock() }
        if let isPrimaryDisplay {
            if isPrimaryDisplay {
                primaryDisplayLanes.insert(laneId)
            } else {
                primaryDisplayLanes.remove(laneId)
            }
        }
        // A repeat `display.create` hands back the lane's existing display;
        // that is the same display, not a new generation of it.
        let unchanged = placements[laneId] == placement
            && displayIds[laneId] == displayId
            && placementGenerations[laneId] != nil
        placements[laneId] = placement
        displayIds[laneId] = displayId
        if !unchanged {
            placementGenerations[laneId] = nextPlacementGeneration
            nextPlacementGeneration += 1
        }
    }

    /// The lane's display moved: every window the lane holds on the old rect
    /// moves by the same offset, so the layout survives, and the placement
    /// follows. The sweep's escape check is the backstop for a window this
    /// misses, and it reads the new placement.
    func displayMoved(laneId: String, from old: DisplayPlacement, to new: DisplayPlacement, displayId: CGDirectDisplayID) {
        let dx = new.origin.x - old.origin.x
        let dy = new.origin.y - old.origin.y
        let held = Set(ownership.windows(forLane: laneId).map { CGWindowID($0.windowId) })
        var moved = 0
        for window in listWindows(windowIds: held) where !window.minimized && old.frame.intersects(window.frame) {
            guard let element = axWindow(for: window) else { continue }
            if Self.setFrame(element, window.frame.offsetBy(dx: dx, dy: dy)) { moved += 1 }
        }
        setPlacement(laneId: laneId, placement: new, displayId: displayId)
        log("lane \(laneId)'s display moved from \(old.origin) to \(new.origin); moved \(moved) of its windows with it")
        emitWindowsChanged(laneId: laneId)
    }

    func clearPlacement(laneId: String) {
        lock.lock()
        placements.removeValue(forKey: laneId)
        displayIds.removeValue(forKey: laneId)
        primaryDisplayLanes.remove(laneId)
        placementGenerations.removeValue(forKey: laneId)
        hiddenWindows = hiddenWindows.filter { $0.value.laneId != laneId }
        lock.unlock()
        for (pid, lane) in newWindows.watchedPids where lane == laneId {
            stopWatching(pid: pid, forLane: laneId)
        }
    }

    /// Whether the lane is bound to the Mac's primary display.
    func isPrimaryDisplayLane(_ laneId: String) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return primaryDisplayLanes.contains(laneId)
    }

    /// Whether `frame` touches any lane's display.
    func isOnLaneDisplay(_ frame: CGRect) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return placements.values.contains { $0.frame.intersects(frame) }
    }

    func placement(forLane laneId: String) -> DisplayPlacement? {
        lock.lock()
        defer { lock.unlock() }
        return placements[laneId]
    }

    /// The lane's display with its id and generation, read in one go.
    func lanePlacement(forLane laneId: String) -> LanePlacement? {
        lock.lock()
        defer { lock.unlock() }
        guard let placement = placements[laneId],
              let displayId = displayIds[laneId],
              let generation = placementGenerations[laneId]
        else { return nil }
        return LanePlacement(placement: placement, displayId: displayId, generation: generation)
    }

    // -----------------------------------------------------------------------
    // Enumeration
    // -----------------------------------------------------------------------

    /// The windows in scope, as `MacDesktopWindow` rows.
    ///
    /// Every filter is applied to the window server's entry before the one
    /// Accessibility read a listing can make (see `WindowListScope`). Only
    /// the claim picker lists with no filter at all: the watcher and every
    /// lookup by id pass one, so a sweep never asks an unrelated app for its
    /// windows.
    func listWindows(
        laneId: String? = nil,
        pid: pid_t? = nil,
        windowIds: Set<CGWindowID>? = nil
    ) -> [DesktopWindow] {
        let raw = windowInfo([.optionAll, .excludeDesktopElements])
        let scope = WindowListScope(laneId: laneId, pid: pid, windowIds: windowIds)
        lock.lock()
        let laneDisplay = laneId.flatMap { displayIds[$0] }
        let neighbors = laneDisplay == nil ? [] : displayIds.filter { $0.key != laneId && $0.value == laneDisplay }.map(\.key)
        let origins = windowOrigins
        lock.unlock()
        // The apps a lane launched or holds a window of: only theirs are
        // listed at a panel layer. See `WindowLayerPolicy`. The watch alone does not
        // tell: it can end while a lane still holds a window of the app. A lane's own
        // listing asks for that lane only: the alert of an app of another lane on the
        // same display is not this one's to see or to answer. A watch of an app that the
        // lane did not launch, and holds no window of, tells nothing either.
        func apps(ofLanes isIncluded: (String) -> Bool) -> Set<pid_t> {
            let watched = newWindows.watchedPids.filter { pid, watcher in
                isIncluded(watcher) && (laneId == nil || newWindows.isLaunched(pid: pid))
            }.keys
            return Set(watched).union(Self.apps(of: ownership.all.filter { isIncluded($0.laneId) }, in: raw).map(\.pid))
        }
        let lanePids = apps { laneId == nil || $0 == laneId }
        // Not a `lazy var`: the Swift compiler of the release build refuses one that calls a
        // local function which uses `self`.
        let neighborPids = neighbors.isEmpty ? [] : apps(ofLanes: neighbors.contains).subtracting(lanePids)
        var windows: [DesktopWindow] = []
        // One AX read per app, at most, and only for apps that have an entry the
        // window server says is not on screen. See `axWindowMinimizedState`.
        var axStateByPid: [pid_t: [CGWindowID: Bool]?] = [:]
        // The sheets of each app that this listing asked for them.
        var sheetsRead: [pid_t: [CGWindowID: CGWindowID]] = [:]
        // What each app shows below the menu band: the frames that a sheet could
        // hang from.
        lazy var shownByPid = Self.shownWindows(raw)
        /// The window that an on-screen entry hangs from as a sheet. The app is
        /// asked only when the entry sits where a sheet would.
        func sheetParent(of windowId: CGWindowID, frame: CGRect, pid: pid_t) -> CGWindowID? {
            let shown = shownByPid[pid] ?? [:]
            let others = shown.filter { $0.key != windowId }.map(\.value)
            guard WindowLayerPolicy.couldBeSheet(frame: frame, otherWindowFrames: others) else { return nil }
            if let read = sheetsRead[pid] { return read[windowId] }
            if let known = knownSheets(pid: pid, shown: shown, candidate: windowId) { return known[windowId] }
            let read = readSheets(pid: pid, shown: shown)
            sheetsRead[pid] = read
            return read[windowId]
        }
        // One icon per app per reply: the renderer joins it across the app's
        // other rows, so forty windows of eight apps cost eight PNGs.
        var iconSentFor: Set<String> = []
        // Snapshot active display bounds once per listing instead of querying
        // WindowServer (`CGGetActiveDisplayList` + `CGDisplayBounds`) for every
        // entry in `raw`.
        let activeDisplays = activeDisplays()
        // Reuse `NSRunningApplication` lookups across windows of the same pid.
        var runningAppsByPid: [pid_t: NSRunningApplication?] = [:]
        func runningApp(for pid: pid_t) -> NSRunningApplication? {
            if let cached = runningAppsByPid[pid] { return cached }
            let app = runningApplication(pid)
            runningAppsByPid[pid] = app
            return app
        }
        for entry in raw {
            guard let layer = entry[kCGWindowLayer as String] as? Int else { continue }
            guard let windowNumber = entry[kCGWindowNumber as String] as? UInt32 else { continue }
            guard let ownerPid = entry[kCGWindowOwnerPID as String] as? Int32 else { continue }
            if let pid, ownerPid != pid { continue }
            let windowId = CGWindowID(windowNumber)
            if let windowIds, !windowIds.contains(windowId) { continue }
            // Nothing from the menu band up, whoever owns it. The rest of the
            // layer rule needs the owner, read below.
            guard layer >= 0, layer < WindowLayerPolicy.menuBand else { continue }
            // And the claim picker's whole-Mac listing never pays the owner
            // lookups below for another app's palettes.
            if layer != 0, laneId == nil, windowIds == nil, !lanePids.contains(ownerPid) { continue }
            let ownedBy = ownership.owner(ofWindow: Int(windowId))
            // A lane's list is what it holds and what is ON its display that no
            // other lane holds: a window the user dragged there by hand is an
            // app on that desktop too, and the Apps list read "No apps" while
            // Finder sat in the picture.
            // Ownership still decides what the driver may move or release.
            let boundsDict = entry[kCGWindowBounds as String] as? [String: Any]
            let frame = boundsDict.flatMap { CGRect(dictionaryRepresentation: $0 as CFDictionary) } ?? .zero
            let needsDisplay = laneId != nil && ownedBy == nil
            let entryDisplayId = needsDisplay ? Self.displayId(containing: frame, in: activeDisplays) : nil
            guard scope.admits(
                windowId: windowId,
                ownerPid: ownerPid,
                ownedBy: ownedBy,
                displayId: entryDisplayId,
                laneDisplayId: laneDisplay
            ) else { continue }
            let application = runningApp(for: ownerPid)
            let bundleId = application?.bundleIdentifier
            // Only in a lane's listing, where the scope has already kept just
            // what sits on the lane's display: the panel service's windows on
            // the user's screen are another app's business.
            let isOpenSavePanel = laneId != nil && WindowLayerPolicy.isOpenSavePanelService(bundleId: bundleId)
            // On a display that lanes share, the panel is of the lanes of its app: each
            // other lane read its files, and pressed its buttons. One shell can have started
            // the apps of two lanes, and then nothing tells whose panel it is.
            let panelApp = isOpenSavePanel ? responsibleProcess(ownerPid) : nil
            if isOpenSavePanel, !neighbors.isEmpty {
                func canShowPanel(_ pid: pid_t) -> Bool { pid == panelApp || responsibleProcess(pid) == panelApp }
                guard panelApp != nil, lanePids.contains(where: canShowPanel),
                      !neighborPids.contains(where: canShowPanel) else { continue }
            }
            // An app that another lane launched, and that this one has no window of, is not
            // asked for its sheets: one that hangs held up this lane.
            if let laneId, !lanePids.contains(ownerPid),
               let launcher = launcher(ofApp: ownerPid), launcher != laneId { continue }
            guard WindowLayerPolicy.admits(
                layer: layer,
                ownerIsLaneApp: lanePids.contains(ownerPid),
                // In the listing of a lane an id names no window of the app of another one.
                lookupById: windowIds != nil && laneId == nil,
                isOpenSavePanelInLaneListing: isOpenSavePanel
            ) else { continue }
            let appName = (entry[kCGWindowOwnerName as String] as? String)
                ?? application?.localizedName
                ?? "Unknown"
            let onScreen = (entry[kCGWindowIsOnscreen as String] as? Bool) ?? false
            let title = (entry[kCGWindowName as String] as? String).flatMap { $0.isEmpty ? nil : $0 }
            // The Open/Save panel service is an untitled background process,
            // so the "a person would recognise it" rule would drop the panel
            // an agent most needs to see.
            guard Self.isUserWindow(
                title: title,
                frame: frame,
                pid: ownerPid,
                application: application
            ) || (isOpenSavePanel && frame.width > 0 && frame.height > 0) else { continue }
            var sheetOf: CGWindowID?
            if layer != 0 {
                // Above layer 0 an app also keeps surfaces that are not
                // windows: tooltips, popover chrome, hidden panels it reuses.
                // Only an on-screen entry that the app publishes as an
                // Accessibility window (or a sheet attached to one) is a panel
                // a lane can see, park or press keys into; without the bridge
                // there is no telling. See `WindowLayerPolicy.panelAdmission`.
                guard onScreen else { continue }
                let state: [CGWindowID: Bool]?
                if let cached = axStateByPid[ownerPid] {
                    state = cached
                } else {
                    state = axWindowMinimizedState(pid: ownerPid)
                    axStateByPid[ownerPid] = state
                }
                switch WindowLayerPolicy.panelAdmission(
                    layer: layer,
                    axKnown: state != nil,
                    isAXWindow: state?[windowId] != nil,
                    // Also asked for a window of an app, which can publish its sheet as one,
                    // and for an app that stalls: it can have told before.
                    sheetParent: sheetParent(of: windowId, frame: frame, pid: ownerPid),
                    ownerIsLaneApp: lanePids.contains(ownerPid),
                    isPanelSized: WindowLayerPolicy.isPanelSized(frame)
                ) {
                case .window: break
                case .sheet(let parent): sheetOf = parent
                case .none: continue
                }
            } else if onScreen, ownedBy == nil, !scope.isUnscoped {
                // A sheet has the layer of its window: 0 on an ordinary one. No lane
                // needs to hold that window: the user can drag it onto a lane's display.
                // The scope keeps the other apps of the Mac out of this.
                sheetOf = sheetParent(of: windowId, frame: frame, pid: ownerPid)
            }
            // Nothing tells whose a new sheet is while its app hangs.
            if let laneId, ownedBy == nil, sheetOf == nil, stalls.isStalled(pid: ownerPid),
               WindowLayerPolicy.couldBeSheet(
                   frame: frame,
                   otherWindowFrames: (shownByPid[ownerPid] ?? [:]).filter {
                       ownership.owner(ofWindow: Int($0.key)).map { $0 != laneId } == true
                   }.map(\.value)
               ) { continue }
            // Lanes on a DAEX Cloud Mac share the primary display.
            if let laneId, let owner = lane(ofWindow: windowId, sheetOf: sheetOf, pid: panelApp ?? ownerPid),
               owner != laneId { continue }
            /*
              Off screen is three different facts, and reporting them as one is
              what put an app in the claim picker twice.

              `kCGWindowIsOnscreen` is false for a minimized window, for a
              hidden app's windows, AND for the surfaces an app keeps at layer 0
              that are not windows at all: the full-desktop-width 30px menu bar
              strip it publishes once per display, and its 500x500 / 64x64
              scratch planes. Those pass `isUserWindow` (their owner is a
              `.regular` app) and used to be listed as extra untitled
              "minimized" rows of the same app — a second Activity Monitor, a
              second Music, three Grok Bots.

              The Accessibility API is the one list that contains only real
              windows, so an off-screen entry has to appear there to survive,
              and its `AXMinimized` — not the window server's visibility — is
              what "minimized" means. An app that cannot be read through AX at
              all keeps the old reading, because an empty picker is worse than
              an over-full one.
            */
            var minimized = false
            if !onScreen {
                let state: [CGWindowID: Bool]?
                if let cached = axStateByPid[ownerPid] {
                    state = cached
                } else {
                    state = axWindowMinimizedState(pid: ownerPid)
                    axStateByPid[ownerPid] = state
                }
                if let state {
                    guard let isMinimized = state[windowId] else { continue }
                    minimized = isMinimized
                } else {
                    minimized = true
                }
            }
            // A window this lane does not own, and that is not on screen, is
            // not on this desktop — whatever its last frame says. Listing it
            // filled the Apps list with rows for windows nobody could see:
            // four untitled "minimized" Tailscale rows and four Messages, for
            // a display showing one Finder window. An OWNED window keeps its
            // minimized row, because ADE parked it here and the person can
            // still release it.
            if let laneId, ownedBy != laneId, minimized { continue }
            var iconPng: String?
            let iconKey = bundleId ?? appName
            if !iconSentFor.contains(iconKey),
               let icon = appIconBase64(bundleId: bundleId, application: application) {
                iconSentFor.insert(iconKey)
                iconPng = icon
            }
            windows.append(
                DesktopWindow(
                    id: windowId,
                    pid: ownerPid,
                    appName: appName,
                    bundleId: bundleId,
                    title: title,
                    frame: frame,
                    laneId: ownedBy,
                    origin: origins[windowId] ?? "adopted",
                    onDisplayId: entryDisplayId ?? Self.displayId(containing: frame, in: activeDisplays),
                    minimized: minimized,
                    singleInstance: isSingleInstanceCached(bundleId: bundleId, application: application),
                    layer: layer,
                    sheetOf: sheetOf,
                    iconPng: iconPng
                )
            )
        }
        return windows.sorted { $0.id < $1.id }
    }

    /// The app's icon as a 32x32 base64 PNG, cached by bundle id.
    ///
    /// `.regular` apps only: an agent or a view service has no icon a person
    /// would recognise, and the list does not show those as apps anyway.
    func appIconBase64(bundleId: String?, application: NSRunningApplication?) -> String? {
        guard let bundleId, let application, application.activationPolicy == .regular else { return nil }
        lock.lock()
        defer { lock.unlock() }
        if let cached = iconCache[bundleId] { return cached }
        let encoded = application.bundleURL.flatMap {
            Self.pngBase64(icon: NSWorkspace.shared.icon(forFile: $0.path), side: 32)
        }
        iconCache[bundleId] = encoded
        return encoded
    }

    /// Draw an `NSImage` at a fixed size and encode it as PNG.
    ///
    /// Drawn into an explicit `NSBitmapImageRep` rather than through
    /// `lockFocus()`: that one needs a window server context on the calling
    /// thread, and this runs wherever a `window.list` request was dispatched.
    static func pngBase64(icon: NSImage, side: Int) -> String? {
        guard let rep = NSBitmapImageRep(
            bitmapDataPlanes: nil,
            pixelsWide: side,
            pixelsHigh: side,
            bitsPerSample: 8,
            samplesPerPixel: 4,
            hasAlpha: true,
            isPlanar: false,
            colorSpaceName: .deviceRGB,
            bytesPerRow: 0,
            bitsPerPixel: 0
        ), let context = NSGraphicsContext(bitmapImageRep: rep) else { return nil }
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = context
        context.imageInterpolation = .high
        icon.draw(in: NSRect(x: 0, y: 0, width: side, height: side))
        context.flushGraphics()
        NSGraphicsContext.restoreGraphicsState()
        return rep.representation(using: .png, properties: [:])?.base64EncodedString()
    }

    /// One app's real windows, and which of them are minimized.
    ///
    /// `nil` — not an empty dictionary — when the app cannot be read: no
    /// Accessibility trust, an app that publishes no `AXWindows`, an app that
    /// stopped answering, or a system without the private `CGWindowID` bridge. The caller must treat that as
    /// "no opinion" and keep the window server's answer, because a `nil` read
    /// mistaken for "this app has no windows" hides every window it owns.
    private func axWindowMinimizedState(pid: pid_t) -> [CGWindowID: Bool]? {
        guard AXWindowBridge.isAvailable else { return nil }
        guard let elements = axWindowElements(pid: pid),
              !elements.isEmpty
        else { return nil }
        var state: [CGWindowID: Bool] = [:]
        for element in elements {
            guard let id = AXWindowBridge.windowId(of: element) else { continue }
            var minimizedValue: CFTypeRef?
            AXUIElementSetMessagingTimeout(element, AXTimeouts.walkRead)
            let read = AXUIElementCopyAttributeValue(element, kAXMinimizedAttribute as CFString, &minimizedValue)
            if AXCallResult.classify(rawError: read.rawValue) == .timedOut {
                noteStall(pid: pid, during: "reading a window's minimized state")
                return nil
            }
            state[id] = read == .success && (minimizedValue as? Bool ?? false)
        }
        // Every element answered without an id is the bridge failing on this
        // app rather than the app having no windows.
        return state.isEmpty ? nil : state
    }

    /// What each app has on screen below the menu band in one window-server listing.
    private static func shownWindows(_ raw: [[String: Any]]) -> [pid_t: [CGWindowID: CGRect]] {
        var shown: [pid_t: [CGWindowID: CGRect]] = [:]
        for entry in raw where (entry[kCGWindowIsOnscreen as String] as? Bool) == true {
            guard let layer = entry[kCGWindowLayer as String] as? Int, layer >= 0, layer < WindowLayerPolicy.menuBand,
                  let windowNumber = entry[kCGWindowNumber as String] as? UInt32,
                  let ownerPid = entry[kCGWindowOwnerPID as String] as? Int32 else { continue }
            let boundsDict = entry[kCGWindowBounds as String] as? [String: Any]
            shown[ownerPid, default: [:]][CGWindowID(windowNumber)]
                = boundsDict.flatMap { CGRect(dictionaryRepresentation: $0 as CFDictionary) } ?? .zero
        }
        return shown
    }

    /// One app's sheets: sheet window id → the id of the window it hangs from.
    private struct SheetMap {
        /// What the app had on screen. An app hides a panel and shows it again as
        /// the sheet of another window, so only the same windows at the same
        /// places have the same sheets.
        let shown: [CGWindowID: CGRect]
        let parents: [CGWindowID: CGWindowID]
        /// The ids of its ordinary windows, which are no sheets.
        let windows: Set<CGWindowID>
        /// When the app first showed this.
        let since: Date
    }

    /// How long an entry that is not (yet) one of the app's sheets is asked
    /// about again: an app publishes a new sheet to Accessibility a moment
    /// after the window server lists it.
    private static let sheetPublishGrace: TimeInterval = 3

    /// The cached sheets of an app, so the watcher's sweep every second does not
    /// read the children and roles of every window of an app that keeps a popover
    /// open. Nil when the app must be asked: it shows something else now, or it
    /// shows the `candidate` for so short a time that it may not have published it.
    private func knownSheets(
        pid: pid_t, shown: [CGWindowID: CGRect], candidate: CGWindowID
    ) -> [CGWindowID: CGWindowID]? {
        lock.lock()
        defer { lock.unlock() }
        guard let map = sheetMaps[pid], map.shown == shown,
              map.parents[candidate] != nil || map.windows.contains(candidate)
                || Date().timeIntervalSince(map.since) >= Self.sheetPublishGrace else { return nil }
        return map.parents
    }

    /// Resolves sheet → parent window mappings from scanned windows, excluding
    /// any entry that is itself a sheet (either listed as a child sheet or
    /// carrying `AXSheet` role).
    private static func sheetParents(
        from below: [(window: CGWindowID, sheets: [CGWindowID])],
        nonSheetWindows: Set<CGWindowID>
    ) -> [CGWindowID: CGWindowID] {
        let sheets = Set(below.flatMap(\.sheets))
        return below.filter { entry in
            !sheets.contains(entry.window) && nonSheetWindows.contains(entry.window)
        }.reduce(into: [CGWindowID: CGWindowID]()) { parents, entry in
            for sheet in entry.sheets { parents[sheet] = entry.window }
        }
    }

    /// Asks an app for its sheets. A sheet (`AXSheet`) is a child of its window in
    /// the Accessibility tree, not one of the app's `AXWindows`, though the window
    /// server lists it as a window of its own.
    private func readSheets(pid: pid_t, shown: [CGWindowID: CGRect]) -> [CGWindowID: CGWindowID] {
        lock.lock()
        let last = sheetMaps[pid]
        lock.unlock()
        // What an app that stops answering told before is used now and not cached:
        // the next listing after the cooldown asks it again. A sheet that is no longer
        // over its window can be the sheet of another one now.
        let known = (last?.parents ?? [:]).filter { sheet, parent in
            guard let frame = shown[sheet], let window = shown[parent] else { return false }
            return WindowLayerPolicy.couldBeSheet(frame: frame, otherWindowFrames: [window])
        }
        guard AXWindowBridge.isAvailable, let elements = axWindowElements(pid: pid) else { return known }
        let windows = elements.compactMap { element in AXWindowBridge.windowId(of: element).map { (element, $0) } }
        var windowIds: Set<CGWindowID> = []
        var below: [(window: CGWindowID, sheets: [CGWindowID])] = []
        func partialResult(unscannedFrom index: Int) -> [CGWindowID: CGWindowID] {
            // Preserve valid sheet mappings already discovered from earlier
            // windows in this pass without caching the incomplete scan.
            // Exclude windows already known to be sheets and any scanned
            // window positioned as a sheet of an unscanned window so an
            // `AXWindow`-role sheet scanned before a timed-out parent
            // cannot claim a nested sheet (and bypass the stall guard).
            let unscannedFrames = windows[index...].compactMap { shown[$0.1] }
            let safeParents = windowIds.subtracting(known.keys).filter { id in
                shown[id].map {
                    !WindowLayerPolicy.couldBeSheet(frame: $0, otherWindowFrames: unscannedFrames)
                } ?? true
            }
            let partial = Self.sheetParents(
                from: below,
                nonSheetWindows: safeParents
            )
            return known.merging(partial) { _, fresh in fresh }
        }
        for (index, (window, windowId)) in windows.enumerated() {
            guard let sheets = sheets(below: window, pid: pid) else {
                return partialResult(unscannedFrom: index)
            }
            below.append((windowId, sheets.map(\.id).filter { $0 != windowId }))
            // An app can list a new sheet before the window of it does.
            AXUIElementSetMessagingTimeout(window, AXTimeouts.walkRead)
            var roleValue: CFTypeRef?
            let roleStatus = AXUIElementCopyAttributeValue(window, kAXRoleAttribute as CFString, &roleValue)
            if AXCallResult.classify(rawError: roleStatus.rawValue) == .timedOut {
                noteStall(pid: pid, during: "reading a window's role")
                return partialResult(unscannedFrom: index)
            }
            if (roleValue as? String) != kAXSheetRole {
                windowIds.insert(windowId)
            }
        }
        // Some apps list a sheet among their windows too. It is no parent: what hangs from
        // it hangs from its window as well.
        let parents = Self.sheetParents(from: below, nonSheetWindows: windowIds)
        lock.lock()
        defer { lock.unlock() }
        sheetMaps[pid] = SheetMap(shown: shown, parents: parents, windows: windowIds, since: last.flatMap { $0.shown == shown ? $0.since : nil } ?? Date())
        // Apps that quit leave their map behind; sweep them out now and then.
        if sheetMaps.count > 32 {
            sheetMaps = sheetMaps.filter { kill($0.key, 0) == 0 }
        }
        return parents
    }

    /// Every sheet that hangs from a window, nested ones too: "Replace?" hangs from
    /// a Save sheet. Each is visited once, because a wrong tree can have a sheet in
    /// itself. Nil when the app stops answering, after one short timeout.
    private func sheets(below window: AXUIElement, pid: pid_t) -> [(id: CGWindowID, element: AXUIElement)]? {
        var found: [(id: CGWindowID, element: AXUIElement)] = [], queue = [window]
        var reader = AXWalkReader(deadline: .distantFuture)
        while let parent = queue.popLast() {
            AXUIElementSetMessagingTimeout(parent, AXTimeouts.walkRead)
            for child in reader.children(parent) {
                AXUIElementSetMessagingTimeout(child, AXTimeouts.walkRead)
                guard reader.string(child, kAXRoleAttribute) == kAXSheetRole, let id = AXWindowBridge.windowId(of: child),
                      !found.contains(where: { $0.id == id }) else { continue }
                found.append((id, child))
                queue.append(child)
            }
            guard !reader.timedOut else {
                noteStall(pid: pid, during: "reading a window's sheets")
                return nil
            }
        }
        return found
    }

    /// Whether a CoreGraphics entry is a window a person could point at.
    ///
    /// `CGWindowListCopyWindowInfo` answers with everything the window server
    /// knows, and on a normal Mac most of that is not a window: XPC view
    /// services (`CursorUIViewService` alone contributed thirteen rows to the
    /// claim picker), zero-size scratch surfaces, and windows belonging to a
    /// process that has since exited. Three rules cut them:
    ///
    /// * the owner must still be running — a dead pid's window can never be
    ///   claimed, only fail;
    /// * the window must have a size — a 0x0 surface is bookkeeping;
    /// * it must either carry a title or belong to a `.regular` app. An
    ///   accessory or prohibited process (a view service, an agent) with no
    ///   title has nothing a user would recognise in a list.
    static func isUserWindow(
        title: String?,
        frame: CGRect,
        pid: pid_t,
        application: NSRunningApplication?
    ) -> Bool {
        if let application {
            if application.isTerminated { return false }
        } else if kill(pid, 0) != 0 {
            return false
        }
        if frame.width <= 0 || frame.height <= 0 { return false }
        if let title, !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return true }
        return application?.activationPolicy == .regular
    }

    /// Why `park` found no window. A window id the window server still lists
    /// is a panel the driver cannot take (a floating palette or panel above
    /// layer 0 that its app does not publish through Accessibility, such as
    /// a frameless Electron window); "No window" for it read as a stale id.
    private static func windowNotFoundMessage(_ windowId: CGWindowID) -> String {
        let listed = (CGWindowListCopyWindowInfo([.optionIncludingWindow], windowId) as? [[String: Any]])?.first
        // On screen only: a hidden app's palette is dropped for being hidden.
        guard let listed, let layer = listed[kCGWindowLayer as String] as? Int,
              layer > 0, layer < WindowLayerPolicy.menuBand,
              (listed[kCGWindowIsOnscreen as String] as? Bool) == true else {
            return "No window \(windowId) on this Mac. Window ids die with their process; list again."
        }
        let app = (listed[kCGWindowOwnerName as String] as? String) ?? "its app"
        return "Window \(windowId) is a panel of \(app) at window layer \(layer) that \(app) does not publish through "
            + "Accessibility, so DAEX cannot claim or move it. Move it from the app itself, or open it while the "
            + "app runs on the lane's screen."
    }

    /// One window by id. Scoped to that id, so the lookup reads only its
    /// own app through Accessibility, and only when it is off screen or can be a sheet.
    func window(withId windowId: CGWindowID) -> DesktopWindow? {
        listWindows(windowIds: [windowId]).first
    }

    /// The window of the macOS service that draws the files and the buttons of an Open
    /// or Save panel; nil for any other window. It is hidden, has the frame of the
    /// panel, and the first element in the panel names it. The panel passes no posted
    /// event on: a click on a file did nothing.
    func panelService(behind panel: WindowHitCandidate) -> WindowHitCandidate? {
        guard let listed = window(withId: panel.windowId), let element = axWindow(for: listed) else { return nil }
        AXUIElementSetMessagingTimeout(element, AXTimeouts.walkRead)
        var children: CFArray?
        guard AXUIElementCopyAttributeValues(element, kAXChildrenAttribute as CFString, 0, 1, &children) == .success,
              let content = (children as? [AXUIElement])?.first,
              let id = AXWindowBridge.windowId(of: content), id != panel.windowId,
              let owner = hiddenWindow(id)?.pid,
              WindowLayerPolicy.isOpenSavePanelService(bundleId: runningApplication(owner)?.bundleIdentifier)
        else { return nil }
        return WindowHitCandidate(pid: owner, frame: panel.frame, windowId: id)
    }

    /// A window by its id. The window server names no window that is off screen when it
    /// is asked for that one alone.
    func hiddenWindow(_ id: CGWindowID) -> WindowHitCandidate? {
        guard let entry = windowInfo([.optionAll, .excludeDesktopElements])
                .first(where: { $0[kCGWindowNumber as String] as? UInt32 == id }),
              let owner = entry[kCGWindowOwnerPID as String] as? pid_t,
              let bounds = entry[kCGWindowBounds as String] as? [String: Any],
              let frame = CGRect(dictionaryRepresentation: bounds as CFDictionary) else { return nil }
        return WindowHitCandidate(pid: owner, frame: frame, windowId: id)
    }

    /// Whether another lane with the same display holds a window of an app, or launched it
    /// and waits for the first one. Only then can a popover of the app on that display be
    /// of another lane.
    func sharesApp(_ pid: pid_t, onDisplayOf laneId: String) -> Bool {
        lock.lock()
        let displays = displayIds
        lock.unlock()
        guard let display = displays[laneId] else { return false }
        if let launcher = launcher(ofApp: pid), launcher != laneId, displays[launcher] == display { return true }
        let others = ownership.all.filter { $0.laneId != laneId && displays[$0.laneId] == display }
        return !holds(others, ofApp: pid).isEmpty
    }

    /// The lane that launched an app and did not give it to the user.
    private func launcher(ofApp pid: pid_t) -> String? {
        launchedApps.laneId(forPid: pid) ?? (newWindows.isLaunched(pid: pid) ? newWindows.laneId(forPid: pid) : nil)
    }

    /// The lane that a window is of. No lane holds a sheet: it is of the lane that holds its
    /// window. One that nobody holds, such as a new window that waits to be parked, is of
    /// the lane that launched its app.
    private func lane(ofWindow windowId: CGWindowID, sheetOf: CGWindowID?, pid: pid_t) -> String? {
        ownership.owner(ofWindow: Int(windowId))
            ?? sheetOf.flatMap { ownership.owner(ofWindow: Int($0)) }
            ?? launcher(ofApp: pid)
    }

    /// The lane, besides one, that took a window of an app last and still holds it.
    func lastHolder(ofApp pid: pid_t, besides laneId: String) -> String? {
        lock.lock()
        let taken = ownership.all.filter { $0.laneId != laneId && !parking.contains(CGWindowID($0.windowId)) }
        lock.unlock()
        return holds(taken, ofApp: pid).max { $0.holdSerial < $1.holdSerial }?.laneId
    }

    private func holds(_ holds: [WindowOwnership], ofApp pid: pid_t) -> [WindowOwnership] {
        guard !holds.isEmpty else { return [] }
        return Self.apps(of: holds, in: windowInfo([.optionAll, .excludeDesktopElements]))
            .filter { $0.pid == pid }.map(\.hold)
    }

    /// The app of each held window. A hold does not know it, but the window server's
    /// entry does.
    private static func apps(
        of holds: [WindowOwnership], in entries: [[String: Any]]
    ) -> [(pid: pid_t, hold: WindowOwnership)] {
        let holds = Dictionary(uniqueKeysWithValues: holds.map { (UInt32($0.windowId), $0) })
        guard !holds.isEmpty else { return [] }
        return entries.compactMap { entry in
            guard let hold = (entry[kCGWindowNumber as String] as? UInt32).flatMap({ holds[$0] }),
                  let pid = entry[kCGWindowOwnerPID as String] as? pid_t else { return nil }
            return (pid, hold)
        }
    }

    /// Whether one of these windows is of another lane; see `lane(ofWindow:sheetOf:pid:)`.
    func isHeldByAnotherLane(_ ids: [CGWindowID], than laneId: String) -> Bool {
        let owners = Dictionary(uniqueKeysWithValues: ownership.all.map { (CGWindowID($0.windowId), $0.laneId) })
        guard !ids.contains(where: { owners[$0].map { $0 != laneId } == true }) else { return true }
        lock.lock()
        let isAlone = displayIds.keys.allSatisfy { $0 == laneId }
        lock.unlock()
        let unowned = Set(ids.filter { owners[$0] == nil })
        return !isAlone && !unowned.isEmpty && listWindows(windowIds: unowned).contains {
            lane(ofWindow: $0.id, sheetOf: $0.sheetOf, pid: $0.pid).map { $0 != laneId } == true
        }
    }

    /// Whether a frame is on a lane's display: its centre is, or it hangs over an
    /// edge that no other display is behind.
    func isOnDisplay(ofLane laneId: String, _ frame: CGRect) -> Bool {
        guard let display = placement(forLane: laneId)?.frame else { return false }
        return display.contains(CGPoint(x: frame.midX, y: frame.midY))
            || display.intersects(frame) && displayId(containing: frame) == nil
    }

    static func activeDisplayBounds() -> [(id: CGDirectDisplayID, bounds: CGRect)] {
        var displays = [CGDirectDisplayID](repeating: 0, count: 16)
        var count: UInt32 = 0
        guard CGGetActiveDisplayList(16, &displays, &count) == .success else { return [] }
        var result: [(id: CGDirectDisplayID, bounds: CGRect)] = []
        result.reserveCapacity(Int(count))
        for index in 0..<Int(count) {
            let id = displays[index]
            result.append((id: id, bounds: CGDisplayBounds(id)))
        }
        return result
    }

    private static func displayId(
        containing frame: CGRect,
        in displays: [(id: CGDirectDisplayID, bounds: CGRect)]
    ) -> CGDirectDisplayID? {
        guard frame.width > 0 else { return nil }
        let point = CGPoint(x: frame.midX, y: frame.midY)
        for display in displays where display.bounds.contains(point) {
            return display.id
        }
        return nil
    }

    private func displayId(containing frame: CGRect) -> CGDirectDisplayID? {
        Self.displayId(containing: frame, in: activeDisplays())
    }

    private func isSingleInstanceCached(bundleId: String?, application: NSRunningApplication?) -> Bool {
        guard let bundleId else { return false }
        if Self.knownSingleInstanceBundleIds.contains(bundleId) { return true }
        lock.lock()
        if let cached = singleInstanceCache[bundleId] {
            lock.unlock()
            return cached
        }
        lock.unlock()
        let value = Self.isSingleInstance(bundleId: bundleId, application: application)
        lock.lock()
        singleInstanceCache[bundleId] = value
        lock.unlock()
        return value
    }

    static func isSingleInstance(bundleId: String?, application: NSRunningApplication?) -> Bool {
        guard let bundleId else { return false }
        if knownSingleInstanceBundleIds.contains(bundleId) { return true }
        guard let url = application?.bundleURL, let bundle = Bundle(url: url) else { return false }
        return (bundle.object(forInfoDictionaryKey: "LSMultipleInstancesProhibited") as? Bool) ?? false
    }

    // -----------------------------------------------------------------------
    // The CGWindowID → AXUIElement bridge
    // -----------------------------------------------------------------------

    /// An app's `AXWindows`, read with the walk's short timeout, or nil.
    ///
    /// Every lookup of a window by id starts here, from the watcher's sweep to
    /// `observe`, so this is where a stalled app is noticed and then skipped:
    /// the read is not even attempted while the app is cooling down, and a read
    /// that times out puts it there. Without that, a sweep every second paid a
    /// full timeout per window of a stalled app on the main thread.
    func axWindowElements(pid: pid_t) -> [AXUIElement]? {
        guard case .listed(let elements) = readAXWindows(pid: pid) else { return nil }
        return elements
    }

    /// `axWindowElements` with the reason it had none, for a reader that has to
    /// say why a window is missing from what it returned.
    func readAXWindows(pid: pid_t) -> AXWindowsRead {
        if stalls.isStalled(pid: pid) { return .stalled }
        let application = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(application, AXTimeouts.walkRead)
        var value: CFTypeRef?
        let result = AXUIElementCopyAttributeValue(application, kAXWindowsAttribute as CFString, &value)
        if AXCallResult.classify(rawError: result.rawValue) == .timedOut {
            noteStall(pid: pid, during: "reading its windows")
            return .stalled
        }
        guard result == .success else { return .refused(result.rawValue) }
        return .listed(value as? [AXUIElement] ?? [])
    }

    /// Records a stall, and logs it only when it is new.
    func noteStall(pid: pid_t, during activity: String) {
        guard stalls.noteStall(pid: pid) else { return }
        let appName = NSRunningApplication(processIdentifier: pid)?.localizedName ?? "pid \(pid)"
        log("\(appName) did not answer accessibility within \(AXTimeouts.walkRead)s while \(activity); skipping it for \(Int(stalls.cooldown))s")
    }

    func axWindow(for window: DesktopWindow, cachedElements: [AXUIElement]? = nil) -> AXUIElement? {
        guard let elements = cachedElements ?? axWindowElements(pid: window.pid) else { return nil }

        let named = elements.map { (element: $0, id: AXWindowBridge.windowId(of: $0)) }
        if let own = named.first(where: { $0.id == window.id }) { return own.element }
        // A sheet is a child of its parent window, not one of `AXWindows`.
        if let parentId = window.sheetOf {
            guard let parent = named.first(where: { $0.id == parentId }) else { return nil }
            return sheets(below: parent.element, pid: window.pid)?.first { $0.id == window.id }?.element
        }
        // Fallback: title first, then frame. Two identical untitled windows in
        // one app are genuinely ambiguous here, and that is reported by picking
        // nothing rather than picking wrong. An element that names a window is that
        // one and no other: a new window has no element yet, and a park of it moved
        // the user's window with the same title. When one unidentified window
        // matches the title, also verify no identified sibling shares that title
        // so filtering out identified windows cannot make an unrelated window look unique.
        let unnamed = named.filter { $0.id == nil }.map(\.element)
        guard !unnamed.isEmpty else { return nil }
        if let title = window.title, !title.isEmpty {
            let identified = named.compactMap { $0.id != nil ? $0.element : nil }
            let result = Self.resolveUniqueTitleMatch(
                targetTitle: title,
                unnamed: unnamed,
                identified: identified,
                readTitle: Self.readTitle
            )
            if result.timedOut {
                noteStall(pid: window.pid, during: "reading a window's title")
                return nil
            }
            if let matched = result.match { return matched }
        }
        var frameReader = AXWalkReader(deadline: .distantFuture)
        var matching: [AXUIElement] = []
        for element in unnamed {
            AXUIElementSetMessagingTimeout(element, AXTimeouts.walkRead)
            let frame = frameReader.frame(element)
            if frameReader.timedOut {
                noteStall(pid: window.pid, during: "reading a window's frame")
                return nil
            }
            guard let frame else { continue }
            if abs(frame.origin.x - window.frame.origin.x) < 2
                && abs(frame.origin.y - window.frame.origin.y) < 2
                && abs(frame.width - window.frame.width) < 2
                && abs(frame.height - window.frame.height) < 2 {
                matching.append(element)
            }
        }
        return matching.count == 1 ? matching[0] : nil
    }

    enum TitleReadResult: Equatable {
        case value(String)
        case noTitle
        case unreadable(timedOut: Bool)
    }

    /// Reads `kAXTitleAttribute`, distinguishing an untitled window (`.noValue` /
    /// `.attributeUnsupported`) from a failed or timed-out accessibility read.
    private static func readTitle(_ element: AXUIElement) -> TitleReadResult {
        AXUIElementSetMessagingTimeout(element, AXTimeouts.walkRead)
        var value: CFTypeRef?
        let status = AXUIElementCopyAttributeValue(element, kAXTitleAttribute as CFString, &value)
        switch status {
        case .success:
            if let title = value as? String { return .value(title) }
            return .unreadable(timedOut: false)
        case .noValue, .attributeUnsupported:
            return .noTitle
        default:
            return .unreadable(timedOut: AXCallResult.classify(rawError: status.rawValue) == .timedOut)
        }
    }

    /// Matches a unique unidentified window by title only when every unidentified
    /// window and every identified sibling's title could be reliably read (so a
    /// failed or timed-out read never makes an unrelated window look uniquely titled).
    static func resolveUniqueTitleMatch<T>(
        targetTitle: String,
        unnamed: [T],
        identified: [T],
        readTitle: (T) -> TitleReadResult
    ) -> (match: T?, timedOut: Bool) {
        var titled: [T] = []
        for element in unnamed {
            switch readTitle(element) {
            case .value(let candidate) where candidate == targetTitle:
                titled.append(element)
            case .value, .noTitle:
                break
            case .unreadable(let timedOut):
                return (nil, timedOut)
            }
        }
        guard titled.count == 1 else { return (nil, false) }
        for sibling in identified {
            switch readTitle(sibling) {
            case .value(let candidate) where candidate == targetTitle:
                return (nil, false)
            case .value, .noTitle:
                break
            case .unreadable(let timedOut):
                return (nil, timedOut)
            }
        }
        return (titled[0], false)
    }

    /// `axWindow`, but patient.
    ///
    /// A window appears in `CGWindowListCopyWindowInfo` before its application
    /// has published it to the Accessibility API. The pid watcher looks exactly
    /// in that gap — a new TextEdit document was seen roughly 200 ms before it
    /// had an element — so a single failed lookup means "not yet", not "not
    /// permitted". Retrying on `WindowReadiness.backoffMs` closes the race; the
    /// failure that survives it is classified, so a slow app never produces a
    /// permission error the user cannot act on.
    func axWindowWhenReady(for window: DesktopWindow) -> Result<AXUIElement, WindowReadinessFailure> {
        var attempt = 0
        while let delay = WindowReadiness.delaySeconds(beforeAttempt: attempt) {
            // A stalled app is not a slow one: every retry would pay the same
            // timeout again. "Not ready" keeps it on the watch list, and the
            // next sweep after the cooldown tries again.
            if stalls.isStalled(pid: window.pid) { return .failure(.notReady) }
            if delay > 0 {
                // The run loop keeps turning: the app publishing the window is
                // answering on the main thread too, and sleeping outright would
                // starve the very work being waited for.
                RunLoop.current.run(until: Date().addingTimeInterval(delay))
            }
            if let element = axWindow(for: window) {
                if attempt > 0 {
                    log("window \(window.id) became reachable on attempt \(attempt + 1)")
                }
                return .success(element)
            }
            attempt += 1
        }
        return .failure(WindowReadinessFailure.classify(isProcessTrusted: AXIsProcessTrusted()))
    }

    static func stringAttribute(_ element: AXUIElement, _ attribute: String) -> String? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success else { return nil }
        return value as? String
    }

    static func frame(of element: AXUIElement) -> CGRect? {
        // The reader checks the type of what the app answers.
        var reader = AXWalkReader(deadline: .distantFuture)
        return reader.frame(element)
    }

    @discardableResult
    static func setFrame(_ element: AXUIElement, _ frame: CGRect) -> Bool {
        var origin = frame.origin
        var size = frame.size
        guard let positionValue = AXValueCreate(.cgPoint, &origin),
              let sizeValue = AXValueCreate(.cgSize, &size)
        else { return false }
        // Size first: a window that cannot fit the display should be shrunk
        // before it is moved, or the move lands it half off the right edge.
        let sizeResult = AXUIElementSetAttributeValue(element, kAXSizeAttribute as CFString, sizeValue)
        let positionResult = AXUIElementSetAttributeValue(element, kAXPositionAttribute as CFString, positionValue)
        return positionResult == .success || sizeResult == .success
    }

    // -----------------------------------------------------------------------
    // Parking
    // -----------------------------------------------------------------------

    func park(
        laneId: String,
        windowId: CGWindowID,
        origin: String = "claimed",
        originalFrame: CGRect? = nil
    ) throws -> DesktopWindow {
        if let refusal = stopGate.refusal(laneId: laneId, action: "take a window") { throw refusal }
        guard let placementAtStart = lanePlacement(forLane: laneId) else {
            throw DriverError(
                code: DriverErrorCode.noDisplay,
                message: "Lane \(laneId) has no display. Start one before parking a window."
            )
        }
        guard let window = window(withId: windowId) else {
            throw DriverError(
                code: DriverErrorCode.windowNotFound,
                message: Self.windowNotFoundMessage(windowId)
            )
        }
        // A sheet goes where its window goes, and cannot be moved alone: the
        // claim is of the window it is attached to. One this lane already
        // holds is answered as it is, unmoved.
        if let parentId = window.sheetOf, parentId != windowId {
            if ownership.owner(ofWindow: Int(parentId)) == laneId, let parent = self.window(withId: parentId) {
                return parent
            }
            return try park(laneId: laneId, windowId: parentId, origin: origin)
        }
        // A window of an app another lane launched is that lane's: its stop
        // quits the app, and the window with it.
        if let refusal = launchedApps.refusal(pid: window.pid, laneId: laneId, appName: window.appName) {
            throw refusal
        }
        // macOS draws a sandboxed app's Open and Save panels in its own
        // service process and places them over the app's window itself. A
        // move through Accessibility is undone or ignored, and taking the
        // service would make every app's next panel the lane's.
        if WindowLayerPolicy.isOpenSavePanelService(bundleId: window.bundleId) {
            throw DriverError(
                code: DriverErrorCode.invalidArgument,
                message: "Window \(windowId) is a macOS Open/Save panel, drawn by the system for another app, and DAEX cannot move it. Cancel it, put the app's window on the lane's display, and open the panel again: it opens over that window."
            )
        }
        let hold: WindowOwnership
        do {
            hold = try ownership.park(
                laneId: laneId,
                windowId: Int(windowId),
                bundleId: window.bundleId,
                singleInstance: window.singleInstance
            )
        } catch let error as OwnershipError {
            throw error.driverError
        }

        lock.lock()
        if originalFrames[windowId] == nil {
            originalFrames[windowId] = originalFrame ?? window.frame
        }
        windowOrigins[windowId] = origin
        windowPids[windowId] = window.pid
        reparkAttempts[windowId] = 0
        hiddenWindows.removeValue(forKey: windowId)
        parking.insert(windowId)
        lock.unlock()

        let element: AXUIElement
        let ready = axWindowWhenReady(for: window)
        lock.lock()
        parking.remove(windowId)
        lock.unlock()
        switch ready {
        case .success(let resolved):
            element = resolved
        case .failure(let failure):
            // The wait pumped the run loop, so the same re-check as the
            // success path decides what happened. A refusal is the real
            // answer (a lane that stopped or lost its display ends the sweep
            // through `ParkRecheck.isLaneGone`). Either way the hold is dropped
            // only while it is still the take this park made: a release and a
            // re-park inside the wait made a newer one, and a stopping lane's
            // own stop sends its windows home.
            let isOwnHold = ownership.isCurrentHold(hold)
            switch ParkRecheck.decide(
                laneId: laneId,
                windowId: Int(windowId),
                ownerNow: ownership.owner(ofWindow: Int(windowId)),
                placementAtStart: placementAtStart,
                placementNow: lanePlacement(forLane: laneId),
                isStopping: stopGate.isStopping(laneId)
            ) {
            case .proceed:
                if isOwnHold { _ = forgetParked(windowId: windowId) }
                throw failure.driverError(windowId: Int(windowId))
            case .refuse(let error, let dropHold):
                if dropHold && isOwnHold { _ = forgetParked(windowId: windowId) }
                throw error
            }
        }
        // The wait pumped the run loop, and a stop, a release, another lane's
        // claim or a stop-and-start of this lane can have run inside it. The
        // frame and the display id both come from the placement read here.
        let current: LanePlacement
        switch ParkRecheck.decide(
            laneId: laneId,
            windowId: Int(windowId),
            ownerNow: ownership.owner(ofWindow: Int(windowId)),
            placementAtStart: placementAtStart,
            placementNow: lanePlacement(forLane: laneId),
            isStopping: stopGate.isStopping(laneId)
        ) {
        case .proceed(let placementNow):
            current = placementNow
        case .refuse(let error, let dropHold):
            if dropHold && ownership.isCurrentHold(hold) { forgetParked(windowId: windowId) }
            throw error
        }
        let placement = current.placement
        let index = ownership.windows(forLane: laneId).count - 1
        let size = CGSize(
            width: min(window.frame.width > 0 ? window.frame.width : placement.width, placement.width),
            height: min(window.frame.height > 0 ? window.frame.height : placement.height, placement.height)
        )
        let target = Geometry.cascadeFrame(index: max(0, index), size: size, display: placement)
        // A panel that already opened on the lane's display stays where its
        // app put it, over the window it belongs to; only one that opened on
        // the user's screen is moved.
        let keepFrame = window.layer != 0 && placement.frame.contains(window.frame)
        if !keepFrame {
            _ = Self.setFrame(element, target)
        }

        var parked = window
        parked.laneId = laneId
        parked.frame = Self.frame(of: element) ?? (keepFrame ? window.frame : target)
        parked.origin = origin
        parked.onDisplayId = current.displayId
        startWatching(pid: window.pid, laneId: laneId, launched: launchedApps.isLaunched(pid: window.pid, byLane: laneId))
        newWindows.noteParked(pid: window.pid, windowId: windowId)
        emitWindowsChanged(laneId: laneId)
        return parked
    }

    /// What `release` gave back to the user.
    struct ReleaseResult {
        /// The window that was asked for, where it is now, or nil when it
        /// had already ended.
        var window: DesktopWindow?
        /// Every window that left the lane: the one asked for, and for a
        /// launched app every other window of that instance that no other lane holds.
        var releasedWindowIds: [CGWindowID]
        /// The launched app instance the user now owns, if the release handed
        /// one over. The lane no longer watches it and `stop` never quits it.
        var handedOverPid: pid_t?
    }

    /// Releases one window of a lane: the `window.unpark` request, the pane's
    /// Release button, and a window that keeps leaving the lane's display.
    ///
    /// A window of an app the lane launched hands the whole instance to the
    /// user (see `WindowRelease`). The pid leaves the watch and the launched
    /// set BEFORE its windows move, because the move fires the app's
    /// `AXObserver`, and a sweep in between would park them again. A window
    /// the user claimed goes back alone, and its app stops being watched when
    /// the lane holds none of its other windows. Nil when no lane holds the
    /// window.
    @discardableResult
    func release(windowId: CGWindowID) -> ReleaseResult? {
        guard let record = ownership.ownership(ofWindow: Int(windowId)) else { return nil }
        let laneId = record.laneId
        let current = window(withId: windowId)
        lock.lock()
        // The hidden windows of the app stay with the user too.
        if let pid = current?.pid ?? windowPids[windowId] {
            hiddenWindows = hiddenWindows.filter { $0.value.laneId != laneId || $0.value.pid != pid }
        }
        lock.unlock()
        guard let window = current else {
            // The window ended; only the hold on it is left to drop.
            forgetEnded(windowId: windowId, laneId: laneId)
            emitWindowsChanged(laneId: laneId)
            return ReleaseResult(window: nil, releasedWindowIds: [windowId], handedOverPid: nil)
        }
        let pid = window.pid
        let otherWindowsHeld = listWindows(pid: pid)
            .filter { $0.id != windowId && $0.laneId == laneId }
            .count
        let plan = WindowRelease.plan(
            launchedByLane: launchedApps.isLaunched(pid: pid, byLane: laneId),
            otherWindowsHeld: otherWindowsHeld
        )
        switch plan {
        case .handOverApp:
            stopWatching(pid: pid)
            launchedApps.markReleased(pid: pid)
            var released = moveWindowsToMainScreen(pid: pid, laneId: laneId)
            if !released.contains(windowId) {
                // Not in the pid's listing any more (it ended between the two
                // reads): the hold still goes.
                forgetParked(windowId: windowId)
                released.insert(windowId, at: 0)
            }
            log("released \(window.appName) (pid \(pid)) to the user with \(released.count) window(s); lane \(laneId) no longer watches or quits it")
            // A lane can take a window of the app before this one adopts the app back.
            if let next = lastHolder(ofApp: pid, besides: laneId) {
                startWatching(pid: pid, laneId: next, launched: false)
            }
            emitWindowsChanged(laneId: laneId)
            var now = self.window(withId: windowId) ?? window
            now.laneId = nil
            return ReleaseResult(window: now, releasedWindowIds: released, handedOverPid: pid)
        case .returnWindow(let stopWatchingApp):
            let original = forgetParked(windowId: windowId)
            var returned = window
            if let element = axWindow(for: window) {
                let target = homeFrame(for: window, original: original, laneId: laneId)
                Self.unminimize(element, if: window.minimized)
                _ = Self.setFrame(element, target)
                returned.frame = Self.frame(of: element) ?? target
            }
            if stopWatchingApp { stopWatching(pid: pid, forLane: laneId) }
            returned.laneId = nil
            returned.minimized = false
            returned.onDisplayId = displayId(containing: returned.frame)
            emitWindowsChanged(laneId: laneId)
            return ReleaseResult(window: returned, releasedWindowIds: [windowId], handedOverPid: nil)
        }
    }

    /// Drops a lane's hold on a window that ended. The lane's watch of an app that the
    /// user started ends with the last window that the lane holds of it: a watch that
    /// stayed parked the next windows of the user or of another lane.
    @discardableResult
    func forgetEnded(windowId: CGWindowID, laneId: String) -> (originalFrame: CGRect?, origin: String?) {
        lock.lock()
        let pid = windowPids[windowId]
        let origin = windowOrigins[windowId]
        lock.unlock()
        let originalFrame = forgetParked(windowId: windowId)
        guard let pid, !newWindows.isLaunched(pid: pid),
              holds(ownership.windows(forLane: laneId), ofApp: pid).isEmpty else {
            return (originalFrame, origin)
        }
        stopWatching(pid: pid, forLane: laneId)
        return (originalFrame, origin)
    }

    /// Drops the lane's hold on a window and the driver's notes about it.
    /// Returns the frame the window had when it was parked, if known.
    @discardableResult
    private func forgetParked(windowId: CGWindowID) -> CGRect? {
        ownership.unpark(windowId: Int(windowId))
        lock.lock()
        defer { lock.unlock() }
        reparkAttempts.removeValue(forKey: windowId)
        windowOrigins.removeValue(forKey: windowId)
        windowPids.removeValue(forKey: windowId)
        return originalFrames.removeValue(forKey: windowId)
    }

    /// Where a released window goes: back to the real screen it was claimed
    /// from, or else the top left of the main screen.
    ///
    /// Release means "put it back on my screen", so a frame that is still on
    /// the lane's display is no destination at all. `originalFrames` records
    /// where a window was when it was PARKED, and an app that ADE opened for
    /// the lane was already on the lane's display at that moment. Restoring
    /// that frame moved the window from where it was to exactly where it was,
    /// which is why the button looked dead.
    ///
    /// A lane on the primary display (DAEX Cloud Mac) has no other screen to
    /// send the window to: it stays where it is.
    private func homeFrame(for window: DesktopWindow, original: CGRect?, laneId: String) -> CGRect {
        lock.lock()
        let laneDisplay = displayIds[laneId]
        let onPrimary = primaryDisplayLanes.contains(laneId)
        lock.unlock()
        if onPrimary { return window.frame }
        if let original {
            let host = displayId(containing: original)
            if host != nil, host != laneDisplay { return original }
        }
        let main = Self.mainScreenPlacement()
        return Geometry.cascadeFrame(
            index: 0,
            size: CGSize(width: min(window.frame.width, main.width), height: min(window.frame.height, main.height)),
            display: main
        )
    }

    static func mainScreenPlacement() -> DisplayPlacement {
        let bounds = CGDisplayBounds(CGMainDisplayID())
        return DisplayPlacement(origin: bounds.origin, width: bounds.width, height: bounds.height, scale: 1)
    }

    /// A released window comes back where the user can see it. A minimized
    /// window cannot be moved at all: its frame stays where it was, and it
    /// came back as a Dock tile rather than a window.
    static func unminimize(_ element: AXUIElement, if minimized: Bool) {
        guard minimized else { return }
        AXUIElementSetAttributeValue(element, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
    }

    /// Returns every window a lane still holds to the user's screen. Runs
    /// when the lane's display goes away, after its launched apps quit, so
    /// what is left is windows the user claimed and the windows of any app
    /// that could not be quit.
    @discardableResult
    func releaseLane(_ laneId: String) -> Int {
        let held = ownership.windows(forLane: laneId)
        let live = Dictionary(
            listWindows(windowIds: Set(held.map { CGWindowID($0.windowId) })).map { ($0.id, $0) },
            uniquingKeysWith: { first, _ in first }
        )
        for record in held {
            let windowId = CGWindowID(record.windowId)
            let original = forgetParked(windowId: windowId)
            guard let window = live[windowId], let element = axWindow(for: window) else { continue }
            Self.unminimize(element, if: window.minimized)
            _ = Self.setFrame(element, homeFrame(for: window, original: original, laneId: laneId))
        }
        clearPlacement(laneId: laneId)
        return held.count
    }

    /// How long `stop` lets the lane's apps quit on their own before it
    /// force-quits the rest. A healthy app quits in well under a second; one
    /// that shows a save or confirm dialog never quits on its own.
    static let quitGrace: TimeInterval = 3

    /// How long a force quit gets to take effect before the app is reported
    /// as one that would not quit.
    static let forceQuitWait: TimeInterval = 1

    /// The grace period when the driver exits. Shorter than `quitGrace`: a
    /// client that restarts the driver sends SIGKILL two seconds after its
    /// SIGTERM (`RESTART_TERM_GRACE_MS`), and a kill in the middle of the
    /// wait would leave the lane's apps asked to quit but never forced.
    static let exitQuitGrace: TimeInterval = 1.5

    /// Quits every app instance the lane launched, and force-quits any that
    /// is still running after `quitGrace`.
    ///
    /// The rule for an intentional stop, and for the display going away for
    /// any other reason: everything the lane opened goes with it, unsaved
    /// work included. Every app the lane opens is a blank copy that holds only
    /// what was done on the lane, and a copy left on the user's screen after
    /// its lane is gone is an app nobody owns. Only instances in
    /// `launchedApps` are quit. An instance the user started is never quit,
    /// even when the lane claimed one of its windows, and an instance the user
    /// took with Release has left `launchedApps`.
    func quitLaunchedApps(laneId: String) -> LaneQuitReport {
        quit(apps: launchedApps.forgetLane(laneId), grace: Self.quitGrace)
    }

    /// Every lane's apps at once, for a driver that is exiting because ADE
    /// quit: one grace period for all of them, not one per lane.
    ///
    /// `duringGrace` runs after every app was asked to quit and before the
    /// wait, and its time counts against the grace. Shutdown finalises its
    /// recordings there: the client sends SIGKILL two seconds after SIGTERM,
    /// and finalising first pushed the force quit past that kill, which left
    /// an app with a save dialog on the user's screen after ADE was gone.
    func quitAllLaunchedApps(duringGrace: () -> Void = {}) -> LaneQuitReport {
        let lanes = Set(launchedApps.all.map(\.laneId))
        return quit(
            apps: lanes.sorted().flatMap { launchedApps.forgetLane($0) },
            grace: Self.exitQuitGrace,
            duringGrace: duringGrace
        )
    }

    private func quit(
        apps: [LaunchedAppRegistry.App],
        grace: TimeInterval,
        duringGrace: () -> Void = {}
    ) -> LaneQuitReport {
        guard !apps.isEmpty else {
            duringGrace()
            return .empty
        }
        var asked: [pid_t: NSRunningApplication] = [:]
        for app in apps {
            // Unwatched first: a save sheet or a last window the app shows
            // while it quits must not be parked again.
            stopWatching(pid: app.pid)
            guard let running = NSRunningApplication(processIdentifier: app.pid),
                  !running.isTerminated else { continue }
            asked[app.pid] = running
            if !running.terminate() {
                log("\(app.appName) (pid \(app.pid)) refused the request to quit")
            }
        }
        let graceEnds = Date().addingTimeInterval(grace)
        duringGrace()
        let isGone: (pid_t) -> Bool = { pid in
            (asked[pid]?.isTerminated ?? true) || kill(pid, 0) != 0
        }
        RunLoopPump.wait(
            until: { asked.keys.allSatisfy(isGone) },
            timeout: max(0, graceEnds.timeIntervalSinceNow)
        )
        let stayed = apps.filter { asked[$0.pid] != nil && !isGone($0.pid) }
        for app in stayed {
            log("\(app.appName) (pid \(app.pid)) did not quit within \(grace)s; force-quitting it")
            if asked[app.pid]?.forceTerminate() != true {
                // A raw kill is by pid, and the pid may have been reused
                // since the app was asked to quit: only the same app dies.
                let current = NSRunningApplication(processIdentifier: app.pid)
                guard app.isStillRunning(
                    currentBundleId: current?.bundleIdentifier,
                    isTerminated: current?.isTerminated ?? true,
                    hasProcess: current != nil
                ) else {
                    log("pid \(app.pid) is no longer \(app.appName); not sending it SIGKILL")
                    continue
                }
                kill(app.pid, SIGKILL)
            }
        }
        if !stayed.isEmpty {
            RunLoopPump.wait(until: { stayed.allSatisfy { isGone($0.pid) } }, timeout: Self.forceQuitWait)
        }
        let stillRunning = Set(asked.keys.filter { !isGone($0) })
        let report = LaneQuitReport.settle(
            apps: apps.filter { asked[$0.pid] != nil },
            stillRunning: stillRunning
        )
        // Not expected: a force quit ends any app this user may signal. An
        // app that survives it must not vanish with the display.
        for app in apps where stillRunning.contains(app.pid) {
            let moved = moveWindowsToMainScreen(pid: app.pid, laneId: app.laneId)
            log("\(app.appName) (pid \(app.pid)) survived a force quit; moved \(moved.count) window(s) to the main screen")
        }
        if !report.quit.isEmpty {
            log("quit \(report.quit.joined(separator: ", "))")
        }
        return report
    }

    /// Moves every window of `pid` that the lane holds, or that sits on the
    /// lane's display and no lane holds, to the user's main screen, and drops the
    /// lane's hold on them. Returns the windows that left the lane, without the sheets,
    /// which go with their windows.
    @discardableResult
    func moveWindowsToMainScreen(pid: pid_t, laneId: String) -> [CGWindowID] {
        let main = Self.mainScreenPlacement()
        lock.lock()
        let laneDisplay = displayIds[laneId]
        // Already on the main screen: the windows are let go of, not moved.
        let onPrimary = primaryDisplayLanes.contains(laneId)
        lock.unlock()
        var left: [CGWindowID] = []
        var moved = 0
        for window in listWindows(pid: pid) {
            let owner = ownership.owner(ofWindow: Int(window.id)), owned = owner == laneId
            guard owned || (owner == nil && laneDisplay != nil && window.onDisplayId == laneDisplay) else { continue }
            if owned { forgetParked(windowId: window.id) }
            // A sheet moves and leaves with its window, which another lane can hold.
            guard window.sheetOf == nil else { continue }
            left.append(window.id)
            guard let element = axWindow(for: window) else { continue }
            let size = CGSize(
                width: min(window.frame.width, main.width),
                height: min(window.frame.height, main.height)
            )
            Self.unminimize(element, if: window.minimized)
            if onPrimary { continue }
            if Self.setFrame(element, Geometry.cascadeFrame(index: moved, size: size, display: main)) {
                moved += 1
            }
        }
        return left
    }

    /// `present`: bring the lane's windows to the user's main display, or send
    /// them back.
    @discardableResult
    func present(laneId: String, destination: String) -> Int {
        let held = ownership.windows(forLane: laneId)
        guard !held.isEmpty else { return 0 }
        let mainBounds = CGDisplayBounds(CGMainDisplayID())
        let placement = placement(forLane: laneId)
        var moved = 0
        for (index, record) in held.enumerated() {
            let windowId = CGWindowID(record.windowId)
            guard let window = window(withId: windowId), let element = axWindow(for: window) else { continue }
            let target: CGRect
            if destination == "main" {
                let size = CGSize(
                    width: min(window.frame.width, mainBounds.width),
                    height: min(window.frame.height, mainBounds.height)
                )
                target = Geometry.cascadeFrame(
                    index: index,
                    size: size,
                    display: DisplayPlacement(
                        origin: mainBounds.origin,
                        width: mainBounds.width,
                        height: mainBounds.height,
                        scale: 1
                    )
                )
            } else if let placement {
                target = Geometry.cascadeFrame(index: index, size: window.frame.size, display: placement)
            } else {
                continue
            }
            if Self.setFrame(element, target) { moved += 1 }
        }
        emitWindowsChanged(laneId: laneId)
        return moved
    }

    func emitWindowsChanged(laneId: String) {
        let windows = listWindows(laneId: laneId)
        emit(
            DriverEvent(
                event: "windows-changed",
                fields: [
                    "laneId": .string(laneId),
                    "windows": .array(windows.map { .object($0.asJSON()) }),
                ]
            )
        )
    }

    static func resolveTarget(_ target: String, workspace: NSWorkspace) -> URL? {
        if let url = URL(string: target), let scheme = url.scheme, scheme != "file", !scheme.isEmpty {
            return url
        }
        if target.hasPrefix("/") || target.hasPrefix("~") {
            let expanded = (target as NSString).expandingTildeInPath
            if FileManager.default.fileExists(atPath: expanded) {
                return URL(fileURLWithPath: expanded)
            }
        }
        if target.contains("."), let url = workspace.urlForApplication(withBundleIdentifier: target) {
            return url
        }
        let name = target.hasSuffix(".app") ? target : "\(target).app"
        for directory in ["/Applications", "/System/Applications", "/System/Applications/Utilities",
                          NSHomeDirectory() + "/Applications"] {
            let candidate = "\(directory)/\(name)"
            if FileManager.default.fileExists(atPath: candidate) {
                return URL(fileURLWithPath: candidate)
            }
        }
        return nil
    }
}
