/// The accessibility tree, and everything an agent can do without touching the
/// user's pointer.
///
/// This is the default input path for the whole feature, and the reason a lane
/// can drive an app while the person at the Mac keeps typing somewhere else:
/// `AXUIElementPerformAction` and `AXUIElementSetAttributeValue` act on one
/// element inside one process. They move no pointer, steal no focus, and need
/// no lease.
///
/// Keyboard is the one place that needed a judgement call. Some elements — a
/// canvas, a terminal view, an Electron text area — expose no settable
/// `AXValue`, so "type" has nothing to set. Those fall back to `CGEvent`
/// keyboard events posted with `CGEventPostToPid`, which is *process-targeted*:
/// the event is delivered to that application's event queue and never enters
/// the window server's global stream. That is why it is allowed here without an
/// input lease, while everything in `RealInput.swift` is not. The distinction is
/// the whole safety story of this file; do not "simplify" a
/// `CGEventPostToPid` into a `CGEventPost`.
///
/// Frames are reported in global screen points — the same plane
/// `DisplayPlacement.origin` uses — so a point on the stream and a point on an
/// element are the same kind of number.

import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import ADEDesktopDriverCore

struct ObservedElement {
    var index: Int
    var handle: String
    var role: String
    var subrole: String?
    var title: String?
    var label: String?
    var value: String?
    var identifier: String?
    var help: String?
    var enabled: Bool
    var focused: Bool
    var actions: [String]
    var frame: CGRect
    var windowId: CGWindowID?
    var pid: pid_t
    var parentIndex: Int?

    /// `MacDesktopElement`, field for field.
    func asJSON() -> [String: JSONValue] {
        [
            "index": .int(index),
            "handle": .string(handle),
            "role": .string(role),
            "subrole": subrole.map(JSONValue.string) ?? .null,
            "title": title.map(JSONValue.string) ?? .null,
            "label": label.map(JSONValue.string) ?? .null,
            "value": value.map(JSONValue.string) ?? .null,
            "identifier": identifier.map(JSONValue.string) ?? .null,
            "help": help.map(JSONValue.string) ?? .null,
            "enabled": .bool(enabled),
            "focused": .bool(focused),
            "actions": .array(actions.map(JSONValue.string)),
            "frame": .object([
                "x": .double(Double(frame.origin.x)),
                "y": .double(Double(frame.origin.y)),
                "width": .double(Double(frame.width)),
                "height": .double(Double(frame.height)),
            ]),
            "center": .object([
                "x": .double(Double(frame.midX)),
                "y": .double(Double(frame.midY)),
            ]),
            "windowId": windowId.map { JSONValue.int(Int($0)) } ?? .null,
            "pid": .int(Int(pid)),
            "parentIndex": parentIndex.map(JSONValue.int) ?? .null,
        ]
    }

    /// What `text` targeting matches against.
    func matches(text: String) -> Bool {
        let needle = text.lowercased()
        for candidate in [title, label, value, identifier] {
            if let candidate, candidate.lowercased().contains(needle) { return true }
        }
        return false
    }

    /// Whether one of its names is exactly `text`, ignoring case and the
    /// spaces around it.
    func matchesExactly(text: String) -> Bool {
        let needle = text.trimmingCharacters(in: .whitespaces).lowercased()
        return [title, label, value, identifier].contains { candidate in
            candidate?.trimmingCharacters(in: .whitespaces).lowercased() == needle
        }
    }

    /// The offset `text` targeting picks: an exact name with an action, then
    /// any match with an action (the Windows driver's order), then, with no
    /// action anywhere, an exact name before a partial one; walk order breaks
    /// ties. A window titled "Save Probe" comes before its own "Save" button in
    /// the walk, and a click on "Save" must reach the button.
    static func bestTextMatch(in records: [ObservedElement], text: String) -> Int? {
        var best: (offset: Int, rank: Int)? = nil
        for (offset, record) in records.enumerated() {
            let exact = record.matchesExactly(text: text)
            guard exact || record.matches(text: text) else { continue }
            let rank = (record.actions.isEmpty ? 2 : 0) + (exact ? 0 : 1)
            if best.map({ rank < $0.rank }) ?? true { best = (offset, rank) }
            if rank == 0 { break }
        }
        return best?.offset
    }
}

struct ObservationResult {
    let id: String
    let elements: [ObservedElement]
    let elementCount: Int
    let truncated: Bool
    /// Why the walk returned less than the tree holds, or nil for a complete
    /// walk. `.timeout` and `.stalled` mean part of the display was never read.
    let truncatedReason: WalkStop?
    /// Apps that stopped answering during this walk, or were skipped because
    /// they had stopped answering just before it.
    let stalledApps: [String]
    let walkMs: Int
}

/// One walk's attribute reads: a memory of whether any read timed out, and
/// the walk's deadline.
///
/// Once one read times out, every later read through the same reader answers
/// nil without asking. A stalled app answers the next call as slowly as the
/// last, so the second timeout would only double the cost of learning nothing.
/// The deadline covers the other slow case: an app that answers every call,
/// just slowly, would otherwise keep one element's dozen reads going long
/// after the walk's budget was spent.
struct AXWalkReader {
    let deadline: Date
    private let deadlineAbsolute: CFAbsoluteTime
    private(set) var timedOut = false
    private(set) var outOfTime = false

    init(deadline: Date) {
        self.deadline = deadline
        self.deadlineAbsolute = deadline.timeIntervalSinceReferenceDate
    }

    // Only a walk reader is scoped to one node. The dialog button search
    // reuses a reader across elements and keeps using individual reads.
    private static let attributes = [
        kAXRoleAttribute, kAXSubroleAttribute, kAXTitleAttribute, kAXDescriptionAttribute,
        kAXValueAttribute, kAXIdentifierAttribute, kAXHelpAttribute, kAXEnabledAttribute,
        kAXFocusedAttribute, kAXPositionAttribute, kAXSizeAttribute, kAXChildrenAttribute,
    ]
    private static let attributesCF: CFArray = attributes as CFArray

    private static let roleIndex = 0
    private static let subroleIndex = 1
    private static let titleIndex = 2
    private static let descriptionIndex = 3
    private static let valueIndex = 4
    private static let identifierIndex = 5
    private static let helpIndex = 6
    private static let enabledIndex = 7
    private static let focusedIndex = 8
    private static let positionIndex = 9
    private static let sizeIndex = 10
    private static let childrenIndex = 11

    private var batchValues: [AnyObject]?

    mutating func readNode(_ element: AXUIElement) {
        guard CFAbsoluteTimeGetCurrent() < deadlineAbsolute else { outOfTime = true; return }
        var values: CFArray?
        let result = AXUIElementCopyMultipleAttributeValues(element, Self.attributesCF, [], &values)
        if AXCallResult.classify(rawError: result.rawValue) == .timedOut {
            timedOut = true
            return
        }
        // Older providers may reject the whole operation. A successful
        // result carries per-attribute NSNull/AXError placeholders instead.
        guard result == .success, let values = values as? [AnyObject],
              values.count == Self.attributes.count else { return }
        batchValues = values
    }

    private mutating func unwrapBatchSlot(_ slot: AnyObject) -> CFTypeRef? {
        if slot is NSNull { return nil }
        if CFGetTypeID(slot) == AXValueGetTypeID() {
            let value = slot as! AXValue
            if AXValueGetType(value) == .axError {
                var error = AXError.success
                if AXValueGetValue(value, .axError, &error),
                   AXCallResult.classify(rawError: error.rawValue) == .timedOut {
                    timedOut = true
                }
                return nil
            }
        }
        return slot
    }

    private mutating func slot(_ index: Int, element: AXUIElement, attribute: String) -> CFTypeRef? {
        guard !timedOut, !outOfTime else { return nil }
        if let batchValues {
            return unwrapBatchSlot(batchValues[index])
        }
        return copy(element, attribute)
    }

    mutating func copy(_ element: AXUIElement, _ attribute: String) -> CFTypeRef? {
        guard !timedOut, !outOfTime else { return nil }
        if let batchValues, let idx = Self.attributes.firstIndex(of: attribute) {
            return unwrapBatchSlot(batchValues[idx])
        }
        if CFAbsoluteTimeGetCurrent() >= deadlineAbsolute {
            outOfTime = true
            return nil
        }
        var value: CFTypeRef?
        let result = AXUIElementCopyAttributeValue(element, attribute as CFString, &value)
        switch AXCallResult.classify(rawError: result.rawValue) {
        case .ok:
            return value
        case .timedOut:
            timedOut = true
            return nil
        case .failed:
            return nil
        }
    }

    mutating func string(_ element: AXUIElement, _ attribute: String) -> String? {
        copy(element, attribute) as? String
    }

    mutating func bool(_ element: AXUIElement, _ attribute: String) -> Bool? {
        (copy(element, attribute) as? NSNumber)?.boolValue
    }

    mutating func role(_ element: AXUIElement) -> String? {
        slot(Self.roleIndex, element: element, attribute: kAXRoleAttribute) as? String
    }

    mutating func subrole(_ element: AXUIElement) -> String? {
        slot(Self.subroleIndex, element: element, attribute: kAXSubroleAttribute) as? String
    }

    mutating func title(_ element: AXUIElement) -> String? {
        slot(Self.titleIndex, element: element, attribute: kAXTitleAttribute) as? String
    }

    mutating func label(_ element: AXUIElement) -> String? {
        slot(Self.descriptionIndex, element: element, attribute: kAXDescriptionAttribute) as? String
    }

    mutating func identifier(_ element: AXUIElement) -> String? {
        slot(Self.identifierIndex, element: element, attribute: kAXIdentifierAttribute) as? String
    }

    mutating func help(_ element: AXUIElement) -> String? {
        slot(Self.helpIndex, element: element, attribute: kAXHelpAttribute) as? String
    }

    mutating func enabled(_ element: AXUIElement) -> Bool? {
        (slot(Self.enabledIndex, element: element, attribute: kAXEnabledAttribute) as? NSNumber)?.boolValue
    }

    mutating func focused(_ element: AXUIElement) -> Bool? {
        (slot(Self.focusedIndex, element: element, attribute: kAXFocusedAttribute) as? NSNumber)?.boolValue
    }

    mutating func value(_ element: AXUIElement) -> String? {
        let value = slot(Self.valueIndex, element: element, attribute: kAXValueAttribute)
        if let text = value as? String { return text }
        if let number = value as? NSNumber { return number.stringValue }
        return nil
    }

    mutating func actions(_ element: AXUIElement) -> [String] {
        guard !timedOut, !outOfTime else { return [] }
        if CFAbsoluteTimeGetCurrent() >= deadlineAbsolute {
            outOfTime = true
            return []
        }
        var names: CFArray?
        let result = AXUIElementCopyActionNames(element, &names)
        if AXCallResult.classify(rawError: result.rawValue) == .timedOut {
            timedOut = true
            return []
        }
        return result == .success ? (names as? [String] ?? []) : []
    }

    mutating func frame(_ element: AXUIElement) -> CGRect? {
        guard let position = slot(Self.positionIndex, element: element, attribute: kAXPositionAttribute),
              let size = slot(Self.sizeIndex, element: element, attribute: kAXSizeAttribute),
              CFGetTypeID(position) == AXValueGetTypeID(),
              CFGetTypeID(size) == AXValueGetTypeID()
        else { return nil }
        var origin = CGPoint.zero
        var extent = CGSize.zero
        // swiftlint:disable:next force_cast
        guard AXValueGetValue(position as! AXValue, .cgPoint, &origin),
              AXValueGetValue(size as! AXValue, .cgSize, &extent) else { return nil }
        return CGRect(origin: origin, size: extent)
    }

    mutating func children(_ element: AXUIElement, role: String? = nil) -> [AXUIElement] {
        let all = slot(Self.childrenIndex, element: element, attribute: kAXChildrenAttribute) as? [AXUIElement] ?? []
        let isLongList = all.count > 100
            || role == kAXTableRole
            || role == kAXOutlineRole
            || role == kAXListRole
        guard isLongList else { return all }
        // Read visible rows/children first on long lists so node caps and time
        // budgets spend themselves on on-screen items before off-screen ones,
        // while keeping the remaining children in O(n) order so `observe`
        // accurately marks `truncated` if budgets run out.
        var prioritized: [AXUIElement] = []
        if let header = copy(element, kAXHeaderAttribute),
           CFGetTypeID(header) == AXUIElementGetTypeID() {
            prioritized.append(header as! AXUIElement)
        }
        if let visibleRows = copy(element, kAXVisibleRowsAttribute) as? [AXUIElement], !visibleRows.isEmpty {
            prioritized.append(contentsOf: visibleRows)
        } else if let visibleChildren = copy(element, kAXVisibleChildrenAttribute) as? [AXUIElement], !visibleChildren.isEmpty {
            prioritized.append(contentsOf: visibleChildren)
        }
        guard !prioritized.isEmpty else { return all }
        var seenByHash: [CFHashCode: [AXUIElement]] = [:]
        seenByHash.reserveCapacity(prioritized.count)
        var ordered: [AXUIElement] = []
        ordered.reserveCapacity(all.count)
        func appendUnique(_ child: AXUIElement) {
            let h = CFHash(child)
            if let bucket = seenByHash[h], bucket.contains(where: { CFEqual($0, child) }) {
                return
            }
            seenByHash[h, default: []].append(child)
            ordered.append(child)
        }
        for child in prioritized { appendUnique(child) }
        for child in all { appendUnique(child) }
        return ordered
    }
}

final class AccessibilityDriver {
    /// Hard ceiling on the walk, independent of the caller's `limit`.
    ///
    /// The cap on returned elements does not bound the *walk*: a Finder window
    /// with a long list still has thousands of nodes underneath it, and an
    /// unbounded depth-first walk of an Electron app can take minutes. This
    /// bounds the visiting; the time budget bounds the waiting.
    static let maxVisitedNodes = 6_000
    static let maxDepth = 24
    /// See `AXWalkBudget.maxForeignNodes`.
    static let maxForeignNodes = 3_000

    private let handles: HandleRegistry
    private let log: (String) -> Void
    private var elementsByObservation: [String: [AXUIElement]] = [:]
    private var recordsByObservation: [String: [ObservedElement]] = [:]
    private var manualAxPids: Set<pid_t> = []
    private let lock = NSRecursiveLock()
    private var sequence = 0

    /// Enables Chromium/Electron/WebKit accessibility trees lazily (once per PID)
    /// so private lane Mac desktops and Cloud Mac VMs always see full web/Electron DOMs.
    private func enableManualAccessibilityIfNeeded(pid: pid_t) {
        lock.lock()
        let already = manualAxPids.contains(pid)
        if !already { manualAxPids.insert(pid) }
        lock.unlock()
        guard !already, pid > 0 else { return }
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 0.2)
        _ = AXUIElementSetAttributeValue(app, "AXManualAccessibility" as CFString, kCFBooleanTrue)
        _ = AXUIElementSetAttributeValue(app, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)
    }

    init(handles: HandleRegistry, log: @escaping (String) -> Void) {
        self.handles = handles
        self.log = log
    }

    // -----------------------------------------------------------------------
    // Observation
    // -----------------------------------------------------------------------

    /// Walks the tree for one window, or for every window in `windows`, for at
    /// most `timeBudget` seconds.
    ///
    /// Never fails and never runs long. An app that stops answering ends its
    /// own part of the walk after one short timeout and is skipped by later
    /// walks for a cooldown; a walk that runs out of time returns what it read,
    /// with `truncatedReason` saying so. Breadth-first, so what is cut is the
    /// deepest part of the tree, not a whole window.
    func observe(
        windows: [DesktopWindow],
        limit: Int,
        windowControl: WindowControl,
        timeBudget: TimeInterval
    ) -> ObservationResult {
        lock.lock()
        sequence += 1
        let observationId = "\(Int(Date().timeIntervalSince1970 * 1000))-\(sequence)"
        lock.unlock()

        var budget = AXWalkBudget(
            startedAt: Date(),
            timeBudget: timeBudget,
            maxNodes: Self.maxVisitedNodes,
            maxForeignNodes: Self.maxForeignNodes
        )
        var records: [ObservedElement] = []
        var elements: [AXUIElement] = []
        var total = 0
        // A sheet listed as its own window is walked as a root; its parent's
        // walk then skips it, or every one of its elements would appear twice.
        var walkedSheets: [AXUIElement] = []
        // Reuse `kAXWindowsAttribute` reads across multiple windows of the same app.
        var axWindowsByPid: [pid_t: [AXUIElement]?] = [:]

        windowLoop: for window in windows {
            if budget.remaining(now: Date()) <= 0 {
                budget.expire()
                break
            }
            if budget.isStalled(pid: window.pid) { continue }
            if windowControl.stalls.isStalled(pid: window.pid) {
                budget.noteStall(pid: window.pid, appName: window.appName)
                continue
            }
            enableManualAccessibilityIfNeeded(pid: window.pid)
            let cachedElements: [AXUIElement]?
            if let existing = axWindowsByPid[window.pid] {
                cachedElements = existing
            } else {
                let fetched = windowControl.axWindowElements(pid: window.pid)
                axWindowsByPid[window.pid] = fetched
                cachedElements = fetched
            }
            guard let root = windowControl.axWindow(for: window, cachedElements: cachedElements) else {
                // The lookup itself is where a stalled app is usually found.
                if windowControl.stalls.isStalled(pid: window.pid) {
                    budget.noteStall(pid: window.pid, appName: window.appName)
                }
                continue
            }
            if window.sheetOf != nil { walkedSheets.append(root) }
            var queue: [(element: AXUIElement, parentIndex: Int?, depth: Int, pid: pid_t)] = [
                (root, nil, 0, window.pid),
            ]
            var head = 0
            while head < queue.count {
                let node = queue[head]
                head += 1
                if budget.isStalled(pid: node.pid) { continue }
                guard budget.admitNode(now: Date()) else { break windowLoop }
                let timeout = budget.readTimeout(now: Date())
                AXUIElementSetMessagingTimeout(node.element, timeout.seconds)
                var reader = AXWalkReader(deadline: budget.deadline)
                reader.readNode(node.element)
                let described = describe(
                    node.element,
                    reader: &reader,
                    index: records.count,
                    parentIndex: node.parentIndex,
                    observationId: observationId,
                    window: window,
                    pid: node.pid
                )
                let children = described != nil && node.depth < Self.maxDepth
                    ? reader.children(node.element, role: described?.role)
                    : []
                if reader.outOfTime || (reader.timedOut && !timeout.isFull) {
                    budget.expire()
                    break windowLoop
                }
                if reader.timedOut {
                    let appName = node.pid == window.pid
                        ? window.appName
                        : NSRunningApplication(processIdentifier: node.pid)?.localizedName ?? "pid \(node.pid)"
                    budget.noteStall(pid: node.pid, appName: appName)
                    windowControl.noteStall(pid: node.pid, during: "an observation walk")
                    continue
                }
                guard let record = described else { continue }
                // Elide only inert wrappers, never their children. Keep
                // named, focused and actionable controls even in scroll views.
                let wrapper = ["AXGroup", "AXHostingView", "AXSplitter"].contains(record.role)
                    && !record.focused && record.actions.isEmpty
                    && [record.title, record.label, record.value, record.identifier, record.help]
                        .allSatisfy { $0?.isEmpty != false }
                var parent = node.parentIndex
                if !wrapper { total += 1 }
                if !wrapper && records.count < limit {
                    parent = records.count
                    records.append(record)
                    // A handle outlives the walk: the click or type that uses
                    // it must get the ordinary timeout, not the walk's
                    // (possibly shortened) read timeout.
                    AXUIElementSetMessagingTimeout(node.element, AXTimeouts.global)
                    elements.append(node.element)
                } else if !wrapper && total > records.count {
                    // Once we have filled `limit` elements and verified at
                    // least one more non-wrapper element exists, stop walking
                    // instead of spending thousands of AX IPCs just to count
                    // truncated tail nodes.
                    break windowLoop
                }
                for child in children {
                    if !walkedSheets.isEmpty, node.depth == 0,
                       walkedSheets.contains(where: { CFEqual($0, child) }) { continue }
                    var childPid: pid_t = node.pid
                    AXUIElementGetPid(child, &childPid)
                    guard budget.admitChild(pid: childPid, windowPid: window.pid) else { continue }
                    queue.append((child, parent, node.depth + 1, childPid))
                }
            }
        }

        // Bounded top macOS menu bar & open AXMenu dropdown discovery (25ms cap) for the
        // frontmost observed app so agents on private Mac desktops & Cloud Macs can see and
        // click top menu items (e.g. Format -> Make Plain Text, File -> Export).
        if records.count < limit,
           let leadWindow = windows.first,
           !budget.isStalled(pid: leadWindow.pid),
           !windowControl.stalls.isStalled(pid: leadWindow.pid),
           budget.remaining(now: Date()) > 0.02,
           NSWorkspace.shared.frontmostApplication?.processIdentifier == leadWindow.pid {
            observeMenuBar(
                for: leadWindow,
                observationId: observationId,
                deadline: min(budget.deadline, Date().addingTimeInterval(0.025)),
                limit: limit,
                records: &records,
                elements: &elements,
                total: &total
            )
        }

        lock.lock()
        elementsByObservation[observationId] = elements
        recordsByObservation[observationId] = records
        for dropped in handles.record(observationId: observationId, elementCount: records.count) {
            elementsByObservation.removeValue(forKey: dropped)
            recordsByObservation.removeValue(forKey: dropped)
        }
        lock.unlock()

        let reason = budget.stopReason(limitHit: total > records.count)
        return ObservationResult(
            id: observationId,
            elements: records,
            elementCount: total,
            truncated: reason != nil,
            truncatedReason: reason,
            stalledApps: budget.stalled.map(\.appName),
            walkMs: budget.elapsedMs(now: Date())
        )
    }

    /// Walks the frontmost app's top macOS menu bar (`kAXMenuBarAttribute`) and any
    /// currently open `AXMenu` dropdown within a strict short deadline.
    private func observeMenuBar(
        for window: DesktopWindow,
        observationId: String,
        deadline: Date,
        limit: Int,
        records: inout [ObservedElement],
        elements: inout [AXUIElement],
        total: inout Int
    ) {
        let appElement = AXUIElementCreateApplication(window.pid)
        AXUIElementSetMessagingTimeout(appElement, 0.025)
        var rawMenuBar: CFTypeRef?
        guard AXUIElementCopyAttributeValue(appElement, kAXMenuBarAttribute as CFString, &rawMenuBar) == .success,
              let rawMenuBar,
              CFGetTypeID(rawMenuBar) == AXUIElementGetTypeID()
        else { return }
        // swiftlint:disable:next force_cast
        let menuBar = rawMenuBar as! AXUIElement
        var reader = AXWalkReader(deadline: deadline)
        guard let topItems = reader.copy(menuBar, kAXChildrenAttribute) as? [AXUIElement], !topItems.isEmpty else { return }

        var topAdded = 0
        for item in topItems {
            if records.count >= limit || Date() >= deadline || topAdded >= 16 { break }
            AXUIElementSetMessagingTimeout(item, 0.02)
            var itemReader = AXWalkReader(deadline: deadline)
            itemReader.readNode(item)
            if itemReader.timedOut || itemReader.outOfTime { break }
            guard let record = describe(
                item,
                reader: &itemReader,
                index: records.count,
                parentIndex: nil,
                observationId: observationId,
                window: window,
                pid: window.pid
            ) else { continue }
            let name = (record.title ?? record.label ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            guard !name.isEmpty, name != "Apple", record.frame.width > 1, record.frame.height > 1 else { continue }

            let barItemIndex = records.count
            total += 1
            records.append(record)
            AXUIElementSetMessagingTimeout(item, AXTimeouts.global)
            elements.append(item)
            topAdded += 1

            // Walk any currently open AXMenu dropdown attached to this menu bar item.
            let menuChildren = itemReader.children(item, role: record.role)
            for menu in menuChildren {
                if records.count >= limit || Date() >= deadline { break }
                var menuReader = AXWalkReader(deadline: deadline)
                guard menuReader.role(menu) == kAXMenuRole else { continue }
                let entries = menuReader.copy(menu, kAXChildrenAttribute) as? [AXUIElement] ?? []
                for entry in entries {
                    if records.count >= limit || Date() >= deadline { break }
                    AXUIElementSetMessagingTimeout(entry, 0.02)
                    var entryReader = AXWalkReader(deadline: deadline)
                    entryReader.readNode(entry)
                    if entryReader.timedOut || entryReader.outOfTime { break }
                    guard let entryRecord = describe(
                        entry,
                        reader: &entryReader,
                        index: records.count,
                        parentIndex: barItemIndex,
                        observationId: observationId,
                        window: window,
                        pid: window.pid
                    ) else { continue }
                    let entryName = (entryRecord.title ?? entryRecord.label ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    guard !entryName.isEmpty, entryRecord.frame.width > 1, entryRecord.frame.height > 1 else { continue }
                    total += 1
                    records.append(entryRecord)
                    AXUIElementSetMessagingTimeout(entry, AXTimeouts.global)
                    elements.append(entry)
                }
            }
        }
    }

    func records(forObservation observationId: String) -> [ObservedElement] {
        lock.lock()
        defer { lock.unlock() }
        return recordsByObservation[observationId] ?? []
    }

    var newestObservationId: String? { handles.newestObservationId }

    /// Resolves a handle to the element it was minted for, refusing a stale one.
    func element(forHandle handle: String) throws -> (element: AXUIElement, record: ObservedElement) {
        let resolved: ResolvedHandle
        do {
            resolved = try handles.resolve(handle)
        } catch let error as HandleError {
            throw error.driverError
        }
        lock.lock()
        defer { lock.unlock() }
        guard let elements = elementsByObservation[resolved.observationId],
              let records = recordsByObservation[resolved.observationId],
              resolved.index < elements.count,
              resolved.index < records.count
        else {
            throw HandleError.expired(handle).driverError
        }
        return (elements[resolved.index], records[resolved.index])
    }

    /// Case-insensitive match over the newest observation.
    func element(matchingText text: String) throws -> (element: AXUIElement, record: ObservedElement) {
        guard let observationId = handles.newestObservationId else {
            throw DriverError(
                code: DriverErrorCode.handleExpired,
                message: "Nothing has been observed yet. Observe before targeting by text."
            )
        }
        lock.lock()
        let elements = elementsByObservation[observationId] ?? []
        let records = recordsByObservation[observationId] ?? []
        lock.unlock()
        if let offset = ObservedElement.bestTextMatch(in: records, text: text), offset < elements.count {
            return (elements[offset], records[offset])
        }
        throw DriverError(
            code: DriverErrorCode.windowNotFound,
            message: "No element matching \"\(text)\" in the latest observation."
        )
    }

    /// The element the newest observation saw holding keyboard focus: where
    /// `type` with no target goes, as a person's typing would.
    func focusedElementInNewestObservation() throws -> (element: AXUIElement, record: ObservedElement) {
        guard let observationId = handles.newestObservationId else {
            throw DriverError(
                code: DriverErrorCode.handleExpired,
                message: "Nothing has been observed yet. Observe first, or name a target."
            )
        }
        lock.lock()
        let elements = elementsByObservation[observationId] ?? []
        let records = recordsByObservation[observationId] ?? []
        lock.unlock()
        for (offset, record) in records.enumerated() where record.focused {
            guard offset < elements.count else { continue }
            return (elements[offset], record)
        }
        throw DriverError(
            code: DriverErrorCode.invalidArgument,
            message: "Nothing has keyboard focus in the latest observation. Name a target: a handle from observe, or --target \"<label>\"."
        )
    }

    private static func children(of element: AXUIElement) -> [AXUIElement] {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, kAXChildrenAttribute as CFString, &value) == .success,
              let children = value as? [AXUIElement]
        else { return [] }
        return children
    }

    private func describe(
        _ element: AXUIElement,
        reader: inout AXWalkReader,
        index: Int,
        parentIndex: Int?,
        observationId: String,
        window: DesktopWindow,
        pid: pid_t
    ) -> ObservedElement? {
        guard let role = reader.role(element) else { return nil }
        let subrole = reader.subrole(element)
        let redactedValue = subrole == "AXSecureTextField" ? nil : reader.value(element)
        let record = ObservedElement(
            index: index,
            handle: HandleRegistry.handle(observationId: observationId, index: index),
            role: role,
            subrole: subrole,
            title: reader.title(element),
            label: reader.label(element),
            value: redactedValue,
            identifier: reader.identifier(element),
            help: reader.help(element),
            enabled: reader.enabled(element) ?? true,
            focused: reader.focused(element) ?? false,
            actions: reader.actions(element),
            frame: reader.frame(element) ?? .zero,
            windowId: window.id,
            pid: pid,
            parentIndex: parentIndex
        )
        // A record half-read before a timeout is not a record: its empty
        // fields would read as facts about the element.
        return reader.timedOut || reader.outOfTime ? nil : record
    }

    static func stringValue(of element: AXUIElement) -> String? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, kAXValueAttribute as CFString, &value) == .success,
              let value
        else { return nil }
        if let text = value as? String { return text }
        if let number = value as? NSNumber { return number.stringValue }
        return nil
    }

    // -----------------------------------------------------------------------
    // Actions
    // -----------------------------------------------------------------------

    /// The first non-empty of title, label and value, for messages. An empty
    /// title is common (web text keeps its words in the value), and quoting
    /// it as `""` named nothing.
    static func displayName(of record: ObservedElement) -> String {
        for candidate in [record.title, record.label, record.value] {
            if let text = candidate?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty {
                return text.count > 60 ? String(text.prefix(59)) + "…" : text
            }
        }
        return "untitled"
    }

    /// The actions a left click tries first, by role.
    ///
    /// Not every clickable thing answers `AXPress`: a menu bar item wants
    /// `AXShowMenu`, and a sheet's default button sometimes only answers
    /// `AXConfirm`. Controls whose press IS a menu (menu bar items, menu and
    /// pop-up buttons) keep `AXShowMenu`; everywhere else it opens a context
    /// menu that a left click never does.
    static func clickPreferredActions(forRole role: String) -> [String] {
        switch role {
        case kAXMenuBarItemRole, kAXMenuButtonRole, kAXPopUpButtonRole:
            return ["AXPress", "AXShowMenu"]
        case kAXTextFieldRole, kAXTextAreaRole:
            return ["AXPress", "AXConfirm"]
        default:
            return ["AXPress", "AXConfirm", "AXOpen"]
        }
    }

    /// The actions a left click never performs as a last resort, whatever the
    /// element says it can do.
    static let clickNeverActions: Set<String> = [
        "AXShowAlternateUI", "AXShowDefaultUI", "AXShowMenu",
        "AXCancel", "AXDecrement", "AXIncrement", "AXScrollToVisible",
    ]

    /// Recheck the cached AX object, never substitute another action or a
    /// pointer event. An indeterminate delivery must stop the whole batch.
    func guardedPress(_ element: AXUIElement, record: ObservedElement) -> Bool {
        guard let focused = focusedWindow(pid: record.pid),
              let owner = Self.elementAttribute(element, kAXWindowAttribute),
              CFEqual(focused, owner), AXWindowBridge.windowId(of: owner) == record.windowId else { return false }
        var reader = AXWalkReader(deadline: Date().addingTimeInterval(Double(AXTimeouts.walkRead)))
        // Read just the window children to catch an attached sheet without
        // enumerating every process and window on the machine again.
        guard let observationId = newestObservationId,
              let window = records(forObservation: observationId).first(where: {
                  $0.role == kAXWindowRole && $0.windowId == record.windowId
              }),
              reader.string(owner, kAXTitleAttribute) == window.title,
              reader.bool(owner, kAXMinimizedAttribute) == false,
              reader.bool(owner, kAXModalAttribute) != true,
              let children = reader.copy(owner, kAXChildrenAttribute) as? [AXUIElement] else { return false }
        for child in children {
            guard let role = reader.string(child, kAXRoleAttribute),
                  role != kAXSheetRole,
                  role != "AXHeading", role != "AXNavigationBar",
                  reader.string(child, kAXSubroleAttribute) != kAXDialogSubrole else { return false }
            if role == kAXToolbarRole {
                guard reader.string(child, kAXTitleAttribute) == nil,
                      reader.string(child, kAXDescriptionAttribute) == nil,
                      reader.string(child, kAXIdentifierAttribute) == nil else { return false }
            }
        }
        reader.readNode(element)
        guard reader.string(element, kAXRoleAttribute) == kAXButtonRole,
              reader.bool(element, kAXEnabledAttribute) == true,
              reader.string(element, kAXIdentifierAttribute) == record.identifier,
              reader.string(element, kAXTitleAttribute) == record.title,
              reader.string(element, kAXDescriptionAttribute) == record.label,
              reader.value(element) == record.value,
              !reader.timedOut, !reader.outOfTime else { return false }
        return AXUIElementPerformAction(element, kAXPressAction as CFString) == .success
    }

    /// Roles whose selection in macOS sidebars, tables, and Open/Save file
    /// pickers is controlled by setting `kAXSelectedAttribute = true` rather
    /// than performing `AXPress`.
    static func isSelectableItem(role: String, subrole: String?) -> Bool {
        role == kAXRowRole || role == "AXOutlineRow" || role == kAXCellRole || subrole == "AXOutlineRow"
    }

    /// Selects a row or cell by setting `kAXSelectedAttribute = true` when
    /// settable, then reading back `kAXSelectedAttribute` to verify that
    /// selection actually took effect before claiming success.
    private static func selectElement(_ element: AXUIElement) -> Bool {
        var settable: DarwinBoolean = false
        guard AXUIElementIsAttributeSettable(element, kAXSelectedAttribute as CFString, &settable) == .success,
              settable.boolValue else { return false }
        let selected = AXUIElementSetAttributeValue(element, kAXSelectedAttribute as CFString, kCFBooleanTrue)
        guard AXCallResult.wasDelivered(rawError: selected.rawValue) else { return false }
        var readBack: CFTypeRef?
        if AXUIElementCopyAttributeValue(element, kAXSelectedAttribute as CFString, &readBack) == .success,
           let confirmed = (readBack as? NSNumber)?.boolValue {
            return confirmed
        }
        return false
    }

    /// A press, with a per-role fallback.
    ///
    /// Trying the element's own action list beats guessing when no preferred
    /// action answers.
    func click(_ element: AXUIElement, record: ObservedElement) throws {
        // `NSOpenPanel` / `NSSavePanel` sidebar items and file-list rows
        // (`AXRow`, `AXOutlineRow`, `AXCell`) select via `AXSelected = true`
        // rather than `AXPress`. Confirm selection by reading back `AXSelected`
        // before falling back to action perform.
        if Self.isSelectableItem(role: record.role, subrole: record.subrole) {
            if Self.selectElement(element) { return }
            if record.role == kAXCellRole,
               let parent = Self.elementAttribute(element, kAXParentAttribute),
               let parentRole = WindowControl.stringAttribute(parent, kAXRoleAttribute),
               parentRole == kAXRowRole || parentRole == "AXOutlineRow",
               Self.selectElement(parent) {
                return
            }
        }
        // A timed-out perform was delivered: see `AXCallResult.wasDelivered`.
        // Trying the next action after one would press the element twice.
        for action in Self.clickPreferredActions(forRole: record.role) where record.actions.contains(action) {
            if Self.perform(element, action) { return }
        }
        // A click on a text field or area means "put the caret here". It has
        // no press, and its action list often offers only `AXShowMenu`, so the
        // last resort below would open the context menu instead.
        if record.role == kAXTextFieldRole || record.role == kAXTextAreaRole || record.role == kAXComboBoxRole {
            let focused = AXUIElementSetAttributeValue(element, kAXFocusedAttribute as CFString, kCFBooleanTrue)
            if AXCallResult.wasDelivered(rawError: focused.rawValue) { return }
        }
        // Last resort: whatever the element says it can do, in its own order,
        // except the actions a left click never performs.
        for action in record.actions where !Self.clickNeverActions.contains(action) {
            if Self.perform(element, action) { return }
        }
        throw DriverError(
            code: DriverErrorCode.invalidArgument,
            message: "\(record.role) \"\(Self.displayName(of: record))\" answered no press action."
        )
    }

    /// True when the value reached the app, including a set whose reply timed
    /// out: typing it again as key events would enter the text twice.
    func setValue(_ element: AXUIElement, to text: String) -> Bool {
        let result = AXUIElementSetAttributeValue(element, kAXValueAttribute as CFString, text as CFTypeRef)
        return AXCallResult.wasDelivered(rawError: result.rawValue)
    }

    private static func perform(_ element: AXUIElement, _ action: String) -> Bool {
        AXCallResult.wasDelivered(rawError: AXUIElementPerformAction(element, action as CFString).rawValue)
    }

    /// `type`, in the order that disturbs the least.
    ///
    /// Setting `AXValue` is instantaneous and invisible to the rest of the
    /// machine. Only when the element has no settable value does this reach for
    /// process-targeted key events.
    func type(
        _ element: AXUIElement,
        record: ObservedElement,
        text: String,
        clear: Bool,
        paceMs: Int = 0,
        shouldContinue: () -> Bool = { true }
    ) throws {
        _ = AXUIElementSetAttributeValue(element, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        var isSettable: DarwinBoolean = false
        AXUIElementIsAttributeSettable(element, kAXValueAttribute as CFString, &isSettable)
        if isSettable.boolValue {
            let existing = clear ? "" : (Self.stringValue(of: element) ?? "")
            // Empty text with `clear` is a plain value write, paced or not.
            if paceMs > 0 && !text.isEmpty {
                // A recording is running: the value grows a character at a
                // time, so the video shows typing rather than a paste.
                var typed = ""
                for character in text {
                    if !typed.isEmpty { try Self.stopIfTakenOver(shouldContinue, typed: typed.count, of: text.count) }
                    guard setValue(element, to: existing + typed + String(character)) else { break }
                    typed.append(character)
                    RunLoopPump.typingPause(paceMs)
                }
                if typed.count == text.count { return }
                // Posting the whole text now would type the part already in
                // the field a second time.
                if !typed.isEmpty {
                    throw DriverError(
                        code: DriverErrorCode.internalError,
                        message: "The field stopped accepting text after \(typed.count) of \(text.count) characters; observe it before typing again."
                    )
                }
            } else if setValue(element, to: existing + text) {
                return
            }
        }
        // Posting is process-wide. If focus did not move to the requested
        // field, select-all and text would land in a different responder.
        guard let focused = Self.elementAttribute(Self.shortReadApp(record.pid), kAXFocusedUIElementAttribute),
              CFEqual(focused, element), hasEditingFocus(pid: record.pid) else {
            throw DriverError(code: DriverErrorCode.noWindow, message: "The requested text field did not take keyboard focus. Click it before typing.")
        }
        if clear {
            // Select-all then type over it: the only "clear" a value-less
            // element understands.
            try postKey(pid: record.pid, keyCode: KeyCodes.table["a"]!, modifiers: [.maskCommand])
        }
        try postText(pid: record.pid, text: text, paceMs: paceMs, shouldContinue: shouldContinue)
    }

    /// Paced typing pumps the run loop, so someone can take control between
    /// two keys; their app then must not get the rest of the agent's text.
    static func stopIfTakenOver(_ shouldContinue: () -> Bool, typed: Int, of total: Int) throws {
        guard !shouldContinue() else { return }
        throw DriverError(
            code: DriverErrorCode.userHasControl,
            message: "Typing stopped after \(typed) of \(total) characters: someone took control of this screen."
        )
    }

    /// Presses a window's own close button. The way ⌘W reaches a single-tab lane window:
    /// a key posted to an app that is not active never runs its menu shortcut.
    func closeWindow(_ window: AXUIElement) -> Bool {
        guard let button = Self.elementAttribute(window, kAXCloseButtonAttribute) else { return false }
        return Self.perform(button, kAXPressAction)
    }

    /// True when `window` contains an `AXTabGroup` with more than one tab
    /// (`AXTabs` attribute or `AXRadioButton`/`AXTab` children). Used so ⌘W on
    /// a multi-tab browser/app window never clicks the window's red close button.
    func hasMultipleTabs(in window: AXUIElement) -> Bool {
        findMultiTabGroup(in: window) != nil
    }

    /// Closes only the active tab of a multi-tab window by pressing the
    /// selected tab's own close button, when exposed through Accessibility.
    func closeActiveTab(in window: AXUIElement) -> Bool {
        guard let (_, tabs) = findMultiTabGroup(in: window) else { return false }
        let selected = tabs.first { tab in
            AXUIElementSetMessagingTimeout(tab, AXTimeouts.walkRead)
            var value: CFTypeRef?
            if AXUIElementCopyAttributeValue(tab, kAXValueAttribute as CFString, &value) == .success,
               let num = value as? NSNumber, num.boolValue {
                return true
            }
            var sel: CFTypeRef?
            if AXUIElementCopyAttributeValue(tab, kAXSelectedAttribute as CFString, &sel) == .success,
               let num = sel as? NSNumber, num.boolValue {
                return true
            }
            return false
        }
        guard let activeTab = selected else { return false }
        var queue: [(AXUIElement, Int)] = [(activeTab, 0)]
        var visited = 0
        while !queue.isEmpty, visited < 40 {
            let (node, depth) = queue.removeFirst()
            visited += 1
            AXUIElementSetMessagingTimeout(node, AXTimeouts.walkRead)
            if depth > 0, WindowControl.stringAttribute(node, kAXRoleAttribute) == kAXButtonRole {
                let subrole = WindowControl.stringAttribute(node, kAXSubroleAttribute) ?? ""
                let title = (WindowControl.stringAttribute(node, kAXTitleAttribute) ?? "").lowercased()
                let desc = (WindowControl.stringAttribute(node, kAXDescriptionAttribute) ?? "").lowercased()
                let ident = (WindowControl.stringAttribute(node, kAXIdentifierAttribute) ?? "").lowercased()
                if subrole == kAXCloseButtonSubrole
                    || title.contains("close")
                    || desc.contains("close")
                    || ident.contains("close") {
                    return Self.perform(node, kAXPressAction)
                }
            }
            guard depth < 2 else { continue }
            for child in Self.children(of: node) {
                queue.append((child, depth + 1))
            }
        }
        return false
    }

    /// Shallow BFS for the first `AXTabGroup` in `window` with more than one tab.
    private func findMultiTabGroup(in window: AXUIElement) -> (AXUIElement, [AXUIElement])? {
        var reader = AXWalkReader(deadline: Date().addingTimeInterval(AXTimeouts.dialogButtonSearch))
        var queue: [(AXUIElement, Int)] = [(window, 0)]
        var visited = 0
        while !queue.isEmpty, visited < 300, !reader.timedOut, !reader.outOfTime {
            let (node, depth) = queue.removeFirst()
            visited += 1
            AXUIElementSetMessagingTimeout(node, AXTimeouts.walkRead)
            let role = reader.string(node, kAXRoleAttribute)
            if role == kAXTabGroupRole {
                var tabs: [AXUIElement] = []
                if let attrTabs = reader.copy(node, kAXTabsAttribute) as? [AXUIElement], !attrTabs.isEmpty {
                    tabs = attrTabs
                } else {
                    for child in reader.children(node) {
                        AXUIElementSetMessagingTimeout(child, AXTimeouts.walkRead)
                        let childRole = reader.string(child, kAXRoleAttribute)
                        if childRole == kAXRadioButtonRole || childRole == "AXTab" {
                            tabs.append(child)
                        }
                    }
                }
                if tabs.count > 1 {
                    return (node, tabs)
                }
            }
            guard depth < 6 else { continue }
            for child in reader.children(node) {
                queue.append((child, depth + 1))
            }
        }
        return nil
    }

    /// An attribute whose value is another element (a window's close button,
    /// an app's focused window), or nil when it is unset or not an element.
    private static func elementAttribute(_ element: AXUIElement, _ attribute: String) -> AXUIElement? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success,
              let value, CFGetTypeID(value) == AXUIElementGetTypeID()
        else { return nil }
        return (value as! AXUIElement)
    }

    /// The app's focused window, through Accessibility.
    func focusedWindow(pid: pid_t) -> AXUIElement? {
        Self.elementAttribute(Self.shortReadApp(pid), kAXFocusedWindowAttribute)
    }

    /// The app's element with a walk's short read timeout: the reads behind a
    /// key press must not stack the 2-second global timeout on a slow app.
    private static func shortReadApp(_ pid: pid_t) -> AXUIElement {
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, AXTimeouts.walkRead)
        return app
    }

    /// Escape and Return on a dialog, worked the way a person's key works
    /// them: the dialog's Cancel or default button, pressed. A key posted to
    /// the app never reaches a panel whose content another process draws
    /// (the Open and Save panels on macOS 27), so Escape left the panel up and
    /// the app modal behind it. A sheet on the window ("Replace?" on a Save
    /// panel) takes the key first, as it does for a person: while it is up
    /// the window under it answers nothing. Answers the button's title, or nil
    /// when there is no such enabled button and the key is posted.
    func pressDialogButton(in window: AXUIElement, pid: pid_t, key: String) -> String? {
        let name = key.lowercased()
        let cancel = name == "escape" || name == "esc"
        guard cancel || name == "return" || name == "enter" else { return nil }
        // Return in a multi-line text view is a new line, as it is for a person.
        if !cancel, Self.focusedRole(pid: pid) == kAXTextAreaRole { return nil }
        AXUIElementSetMessagingTimeout(window, AXTimeouts.walkRead)
        let sheets = Self.children(of: window).filter {
            WindowControl.stringAttribute($0, kAXRoleAttribute) == "AXSheet"
        }
        // The newest sheet is the one on top.
        let dialog = sheets.last ?? window
        guard let button = Self.dialogButton(in: dialog, cancel: cancel, isSheet: !sheets.isEmpty) else { return nil }
        var enabled: CFTypeRef?
        if AXUIElementCopyAttributeValue(button, kAXEnabledAttribute as CFString, &enabled) == .success,
           (enabled as? NSNumber)?.boolValue == false {
            return nil
        }
        guard Self.perform(button, kAXPressAction) else { return nil }
        return WindowControl.stringAttribute(button, kAXTitleAttribute) ?? (cancel ? "Cancel" : "OK")
    }

    /// The role of the app's focused element, through Accessibility.
    private static func focusedRole(pid: pid_t) -> String? {
        elementAttribute(shortReadApp(pid), kAXFocusedUIElementAttribute)
            .flatMap { WindowControl.stringAttribute($0, kAXRoleAttribute) }
    }

    /// A plain web page or window is not evidence that an edit shortcut has a
    /// handler, though browser/window navigation shortcuts (`Cmd+L/T/R/F/N`,
    /// tab jumps) work on focused web areas and windows. Lists, canvases and
    /// focused controls also receive these keys.
    func hasKeyResponder(pid: pid_t, key: String) -> Bool {
        if hasEditingFocus(pid: pid) { return true }
        guard let role = Self.focusedRole(pid: pid) else { return false }
        if ["AXList", "AXTable", "AXOutline", "AXRow", "AXCell", "AXBrowser",
            "AXGrid", "AXCanvas", "AXImage", "AXLayoutArea", "AXGroup"].contains(role) { return true }
        if ["AXWebArea", "AXWindow", "AXScrollArea", "AXTabGroup"].contains(role)
            && ["l", "t", "r", "f", "n", "[", "]", "1", "2", "3", "4", "5", "6", "7", "8", "9"].contains(key) {
            return true
        }
        return ["enter", "return"].contains(key)
            && ["AXButton", "AXLink", "AXMenuItem", "AXCheckBox", "AXRadioButton", "AXPopUpButton"].contains(role)
    }

    // A window can be key while its page has no first responder for editing.
    func hasEditingFocus(pid: pid_t) -> Bool {
        guard let field = Self.elementAttribute(Self.shortReadApp(pid), kAXFocusedUIElementAttribute) else { return false }
        AXUIElementSetMessagingTimeout(field, AXTimeouts.walkRead)
        let role = WindowControl.stringAttribute(field, kAXRoleAttribute) ?? ""
        if [kAXTextFieldRole, kAXTextAreaRole, kAXComboBoxRole, "AXSearchField"].contains(role) { return true }
        var writable: DarwinBoolean = false
        return AXUIElementIsAttributeSettable(field, kAXSelectedTextAttribute as CFString, &writable) == .success && writable.boolValue
    }

    /// The dialog's button for Escape (cancel) or Return (default): its own
    /// attribute (an alert, a sheet), then the Open and Save panels' fixed
    /// identifiers, `CancelButton` and `OKButton`, which hold in every
    /// language. An alert sheet's Cancel has neither, so on a sheet Escape
    /// also takes a button titled Cancel.
    private static func dialogButton(in dialog: AXUIElement, cancel: Bool, isSheet: Bool) -> AXUIElement? {
        if let button = elementAttribute(dialog, cancel ? kAXCancelButtonAttribute : kAXDefaultButtonAttribute) {
            return button
        }
        let identifier = cancel ? "CancelButton" : "OKButton"
        // The panels keep their buttons near the top of the tree, before
        // the file browser's hundreds of rows: a shallow walk, capped in
        // elements and in time, with short reads.
        var reader = AXWalkReader(deadline: Date().addingTimeInterval(AXTimeouts.dialogButtonSearch))
        var queue: [(AXUIElement, Int)] = [(dialog, 0)]
        var visited = 0
        var titled: AXUIElement?
        while !queue.isEmpty, visited < 200, !reader.timedOut, !reader.outOfTime {
            let (element, depth) = queue.removeFirst()
            visited += 1
            AXUIElementSetMessagingTimeout(element, AXTimeouts.walkRead)
            if reader.string(element, kAXRoleAttribute) == kAXButtonRole {
                if reader.string(element, "AXIdentifier") == identifier { return element }
                if cancel, isSheet, titled == nil,
                   reader.string(element, kAXTitleAttribute)?.lowercased() == "cancel" {
                    titled = element
                }
            }
            guard depth < 3 else { continue }
            let children = reader.copy(element, kAXChildrenAttribute) as? [AXUIElement] ?? []
            queue.append(contentsOf: children.map { ($0, depth + 1) })
        }
        return titled
    }

    /// One key, by name, to one process.
    func press(pid: pid_t, key: String, modifiers: [String]) throws {
        guard let resolved = KeyCodes.resolve(key) else {
            throw DriverError(
                code: DriverErrorCode.invalidArgument,
                message: "\"\(key)\" is not a key this driver knows. Use a name like return, tab, escape, f5, or a single character."
            )
        }
        var flags = KeyCodes.flags(for: modifiers)
        if resolved.shift { flags.insert(.maskShift) }
        try postKey(pid: pid, keyCode: resolved.code, modifiers: flags)
    }

    /// Scroll, accessibility-first.
    func scroll(
        _ element: AXUIElement,
        record: ObservedElement,
        direction: String,
        amount: Int
    ) throws {
        if record.actions.contains("AXScrollToVisible"),
           AXUIElementPerformAction(element, "AXScrollToVisible" as CFString) == .success,
           direction == "visible" {
            return
        }
        try scrollNearest(from: element, pid: record.pid, direction: direction, amount: amount)
    }

    /// A scroll with no observed target: "scroll whatever this app is showing".
    ///
    /// `ade mac-desktop scroll down` is documented to scroll the display, so a
    /// caller that never observed still has to get a scroll. The app's focused
    /// window stands in for the element, and the wheel fallback below is the
    /// same process-targeted post the element path ends in.
    func scroll(pid: pid_t, direction: String, amount: Int) throws {
        let root = focusedWindow(pid: pid) ?? AXUIElementCreateApplication(pid)
        try scrollNearest(from: root, pid: pid, direction: direction, amount: amount)
    }

    private func scrollNearest(
        from element: AXUIElement,
        pid: pid_t,
        direction: String,
        amount: Int
    ) throws {
        if let scrollBar = findScrollBar(from: element, direction: direction),
           let current = Self.stringValue(of: scrollBar).flatMap(Double.init) {
            let step = 0.1 * Double(max(1, amount))
            let next = max(0, min(1, direction == "down" || direction == "right" ? current + step : current - step))
            if AXUIElementSetAttributeValue(scrollBar, kAXValueAttribute as CFString, NSNumber(value: next)) == .success {
                return
            }
        }
        // Process-targeted scroll wheel. Same rule as the keyboard fallback:
        // delivered to this pid's event queue, not to the window server.
        let lines = Int32(max(1, amount))
        let (deltaY, deltaX): (Int32, Int32)
        switch direction {
        case "up": (deltaY, deltaX) = (lines, 0)
        case "down": (deltaY, deltaX) = (-lines, 0)
        case "left": (deltaY, deltaX) = (0, lines)
        default: (deltaY, deltaX) = (0, -lines)
        }
        guard let event = CGEvent(
            scrollWheelEvent2Source: nil,
            units: .line,
            wheelCount: 2,
            wheel1: deltaY,
            wheel2: deltaX,
            wheel3: 0
        ) else {
            throw DriverError(code: DriverErrorCode.internalError, message: "Could not build a scroll event.")
        }
        event.postToPid(pid)
    }

    private func findScrollBar(from element: AXUIElement, direction: String) -> AXUIElement? {
        var current: AXUIElement? = element
        var depth = 0
        while let node = current, depth < 8 {
            for child in Self.children(of: node) {
                guard WindowControl.stringAttribute(child, kAXRoleAttribute) == kAXScrollAreaRole else { continue }
                for grandchild in Self.children(of: child)
                where WindowControl.stringAttribute(grandchild, kAXRoleAttribute) == kAXScrollBarRole {
                    let orientation = WindowControl.stringAttribute(grandchild, kAXOrientationAttribute)
                    let wantsVertical = direction == "up" || direction == "down"
                    let isVertical = orientation == (kAXVerticalOrientationValue as String)
                    if wantsVertical == isVertical { return grandchild }
                }
            }
            var parent: CFTypeRef?
            guard AXUIElementCopyAttributeValue(node, kAXParentAttribute as CFString, &parent) == .success else {
                return nil
            }
            // swiftlint:disable:next force_cast
            current = parent.map { ($0 as! AXUIElement) }
            depth += 1
        }
        return nil
    }

    // -----------------------------------------------------------------------
    // Process-targeted keyboard
    // -----------------------------------------------------------------------

    /// Posts a key down/up pair to one process.
    ///
    /// `postToPid`, never `post(tap:)`. See the note at the top of this file:
    /// this is what makes keyboard input safe without the lease, and a change to
    /// a global post here would silently give every accessibility caller the
    /// user's keyboard.
    func postKey(pid: pid_t, keyCode: CGKeyCode, modifiers: CGEventFlags) throws {
        guard let down = CGEvent(keyboardEventSource: nil, virtualKey: keyCode, keyDown: true),
              let up = CGEvent(keyboardEventSource: nil, virtualKey: keyCode, keyDown: false)
        else {
            throw DriverError(code: DriverErrorCode.internalError, message: "Could not build a key event.")
        }
        down.flags = modifiers
        up.flags = modifiers
        down.postToPid(pid)
        up.postToPid(pid)
    }

    /// Types a string as unicode key events, so layouts and emoji survive.
    func postText(pid: pid_t, text: String, paceMs: Int = 0, shouldContinue: () -> Bool = { true }) throws {
        for (index, character) in text.enumerated() {
            if index > 0 {
                RunLoopPump.typingPause(paceMs)
                try Self.stopIfTakenOver(shouldContinue, typed: index, of: text.count)
            }
            var utf16 = Array(String(character).utf16)
            guard let down = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true),
                  let up = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false)
            else {
                throw DriverError(code: DriverErrorCode.internalError, message: "Could not build a key event.")
            }
            down.keyboardSetUnicodeString(stringLength: utf16.count, unicodeString: &utf16)
            up.keyboardSetUnicodeString(stringLength: utf16.count, unicodeString: &utf16)
            down.postToPid(pid)
            up.postToPid(pid)
        }
    }
}

/// Key names to virtual key codes.
///
/// ANSI layout codes, which is what `CGEvent(keyboardEventSource:virtualKey:)`
/// wants regardless of the user's layout — the layout is applied downstream.
enum KeyCodes {
    static let table: [String: CGKeyCode] = [
        "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
        "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17,
        "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26,
        "-": 27, "8": 28, "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35,
        "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43, "/": 44, "n": 45,
        "m": 46, ".": 47, "`": 50,
        "return": 36, "enter": 36, "tab": 48, "space": 49, " ": 49, "delete": 51, "backspace": 51,
        "escape": 53, "esc": 53, "forwarddelete": 117, "del": 117,
        "left": 123, "right": 124, "down": 125, "up": 126,
        "arrowleft": 123, "arrowright": 124, "arrowdown": 125, "arrowup": 126,
        "control": 59, "ctrl": 59, "shift": 56, "command": 55, "cmd": 55, "meta": 55,
        "option": 58, "alt": 58, "capslock": 57,
        "home": 115, "end": 119, "pageup": 116, "pagedown": 121,
        "minus": 27, "dash": 27, "hyphen": 27, "equal": 24, "equals": 24,
        "comma": 43, "period": 47, "dot": 47, "slash": 44, "backslash": 42,
        "semicolon": 41, "quote": 39, "apostrophe": 39, "backtick": 50, "grave": 50,
        "bracketleft": 33, "leftbracket": 33, "bracketright": 30, "rightbracket": 30,
        "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97, "f7": 98, "f8": 100,
        "f9": 101, "f10": 109, "f11": 103, "f12": 111, "f13": 105, "f14": 107, "f15": 113,
        "f16": 106, "f17": 64, "f18": 79, "f19": 80, "f20": 90,
    ]

    /// Keys that require `.maskShift` on an ANSI keyboard (symbols and `backtab`).
    static let shiftedTable: [String: CGKeyCode] = [
        "backtab": 48, "plus": 24, "+": 24, "underscore": 27, "_": 27,
        "!": 18, "@": 19, "#": 20, "$": 21, "%": 23, "^": 22, "&": 26, "*": 28, "(": 25, ")": 29,
        "{": 33, "}": 30, "|": 42, ":": 41, "\"": 39, "<": 43, ">": 47, "?": 44, "~": 50,
    ]

    /// macOS NX_KEYTYPE_* media/volume codes (posted as `.systemDefined` subtype 8).
    static let mediaTable: [String: Int32] = [
        "media_play": 16, "mediaplay": 16, "play_pause": 16, "playpause": 16,
        "media_next": 17, "medianext": 17, "next_track": 17,
        "media_prev": 18, "mediaprev": 18, "previous_track": 18,
        "volume_up": 0, "volumeup": 0, "volume_down": 1, "volumedown": 1,
        "volume_mute": 7, "volumemute": 7, "mute": 7,
    ]

    static func resolve(_ key: String) -> (code: CGKeyCode, shift: Bool)? {
        if key == " " { return (49, false) }
        if let shifted = shiftedTable[key] { return (shifted, true) }
        let normalized = key.trimmingCharacters(in: .whitespacesAndNewlines).lowercased().replacingOccurrences(of: "_", with: "")
        if let shifted = shiftedTable[normalized] { return (shifted, true) }
        if let code = table[normalized] { return (code, false) }
        if key.count == 1 {
            let lower = key.lowercased()
            if let code = table[lower] {
                let isUpper = key != lower && key == key.uppercased()
                return (code, isUpper)
            }
        }
        return nil
    }

    static func code(for key: String) -> CGKeyCode? {
        resolve(key)?.code
    }

    static func systemMediaCode(for key: String) -> Int32? {
        let trimmed = key.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return mediaTable[trimmed] ?? mediaTable[trimmed.replacingOccurrences(of: "_", with: "")]
    }

    static func flags(for modifiers: [String]) -> CGEventFlags {
        var flags: CGEventFlags = []
        for modifier in modifiers {
            switch modifier.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
            case "cmd", "command", "meta", "super", "⌘": flags.insert(.maskCommand)
            case "shift", "⇧": flags.insert(.maskShift)
            case "option", "opt", "alt", "⌥": flags.insert(.maskAlternate)
            case "control", "ctrl", "ctl", "⌃": flags.insert(.maskControl)
            default: break
            }
        }
        return flags
    }
}
