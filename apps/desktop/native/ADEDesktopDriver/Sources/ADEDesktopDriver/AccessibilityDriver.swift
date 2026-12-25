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

    /// The position of the element that keys go to, of `pid` when it is given.
    ///
    /// The walk goes front to back, a sheet before the window it blocks, so the
    /// first focused element names the app, and a sheet that has it keeps it.
    /// Every other window of an app that is not in front can report a focused
    /// element, and keys go to the key window, so that window's comes first.
    /// A clicked web page also reports its scroll area and its web area as
    /// focused, above the field that has the caret. So the innermost focused
    /// element is the answer: the first one alone was the scroll area, and
    /// typing into that took the caret away.
    static func keyboardFocus(
        in records: [ObservedElement],
        pid: pid_t? = nil,
        keyWindow: (pid_t) -> CGWindowID?
    ) -> Int? {
        let focused = records.indices.filter { records[$0].focused && (pid == nil || records[$0].pid == pid) }
        guard var found = focused.first else { return nil }
        let offsets = Dictionary(records.enumerated().map { ($1.index, $0) }, uniquingKeysWith: { first, _ in first })
        /// The element, then everything it is in, up to its window.
        func path(_ offset: Int) -> [Int] {
            var path = [offset]
            while path.count <= records.count, let parent = records[path[path.count - 1]].parentIndex.flatMap({ offsets[$0] }) {
                path.append(parent)
            }
            return path
        }
        let app = records[found].pid
        if !path(found).contains(where: { records[$0].role == kAXSheetRole }), let key = keyWindow(app) {
            found = focused.first { records[$0].pid == app && records[$0].windowId == key } ?? found
        }
        // The walk lists a parent before its children, so one pass goes inwards.
        for offset in focused where offset > found && path(offset).contains(found) {
            found = offset
        }
        return found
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

    /// Roles a person types into: as good a target as a button, whatever
    /// actions they list.
    static let typedRoles: Set<String> = [kAXTextFieldRole, kAXTextAreaRole, kAXComboBoxRole, "AXSearchField"]
    private static let pressActions: Set<String> = ["AXPress", "AXConfirm", "AXOpen", "AXPick"]

    /// Something a click or typing is for. Any element of a web page lists
    /// `AXShowMenu` and `AXScrollToVisible`, so an action alone says nothing.
    var isControl: Bool {
        Self.typedRoles.contains(role) || actions.contains(where: Self.pressActions.contains)
    }

    /// The offset `text` targeting picks: a control with exactly that name,
    /// then any control that matches (the Windows driver's order), then the
    /// same for an element with another action, then, with no action anywhere,
    /// an exact name before a partial one; walk order breaks ties. A window
    /// titled "Save Probe" comes before its own "Save" button in the walk, and
    /// a form named "Login" before its "Login" button; a click on the name must
    /// reach the button.
    static func bestTextMatch(in records: [ObservedElement], text: String) -> Int? {
        var best: (offset: Int, rank: Int)? = nil
        for (offset, record) in records.enumerated() {
            let exact = record.matchesExactly(text: text)
            guard exact || record.matches(text: text) else { continue }
            let rank = (record.isControl ? 0 : record.actions.isEmpty ? 4 : 2) + (exact ? 0 : 1)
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
    /// Windows on the display that gave no elements, other than those of a
    /// stalled app.
    let unreadWindows: [UnreadWindow]
    let walkMs: Int
}

/// Where a pointer click at a point goes now.
struct PointerHit {
    let windowId: CGWindowID
    /// Every window that can be seen at the same moment.
    let onScreen: Set<CGWindowID>
    /// The process that draws the window at the point.
    let drawnBy: pid_t
    /// Whether the click goes past another window of its app, such as the popover of
    /// another lane. See `WindowHitTest.isBehindItsApp`.
    var isBehindItsApp = false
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

    mutating func element(_ element: AXUIElement, _ attribute: String) -> AXUIElement? {
        copy(element, attribute).flatMap { CFGetTypeID($0) == AXUIElementGetTypeID() ? ($0 as! AXUIElement) : nil }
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
    /// The clock of `windowIds(around:at:rows:)`. The reads of an element use the real one.
    private let now: () -> Date
    /// What Accessibility finds at a point in an app. Throws when the app does not answer.
    private let hitTest: (pid_t, CGPoint) throws -> AXUIElement?
    private var elementsByObservation: [String: [AXUIElement]] = [:]
    /// The page field of each app that `type` or a click last gave the
    /// keyboard; see `pageFocus`. When it is not ready, the field did not get
    /// it: a pointer click still can, and then its page shows the focus.
    private var lastPageFields: [pid_t: (element: AXUIElement, isReady: Bool)] = [:]
    private var recordsByObservation: [String: [ObservedElement]] = [:]
    private let lock = NSRecursiveLock()
    private var sequence = 0

    init(
        handles: HandleRegistry,
        log: @escaping (String) -> Void,
        now: @escaping () -> Date = Date.init,
        hitTest: @escaping (pid_t, CGPoint) throws -> AXUIElement? = AccessibilityDriver.element(pid:at:)
    ) {
        self.handles = handles
        self.log = log
        self.now = now
        self.hitTest = hitTest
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
        laneId: String,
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
        var axWindowsByPid: [pid_t: AXWindowsRead] = [:]
        var unread: [UnreadWindow] = []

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
            let listing = axWindowsByPid[window.pid] ?? windowControl.readAXWindows(pid: window.pid)
            axWindowsByPid[window.pid] = listing
            let listed: [AXUIElement]
            switch listing {
            case .listed(let elements):
                listed = elements
            case .stalled:
                budget.noteStall(pid: window.pid, appName: window.appName)
                continue
            case .refused(let code):
                unread.append(UnreadWindow(appName: window.appName, title: window.title, reason: .refused(code)))
                continue
            }
            guard let root = windowControl.axWindow(for: window, cachedElements: listed) else {
                // The lookup itself is where a stalled app is usually found.
                if windowControl.stalls.isStalled(pid: window.pid) {
                    budget.noteStall(pid: window.pid, appName: window.appName)
                } else {
                    unread.append(UnreadWindow(appName: window.appName, title: window.title, reason: .notListed))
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
                guard let record = described else {
                    if node.depth == 0 {
                        unread.append(UnreadWindow(appName: window.appName, title: window.title, reason: .noElements))
                    }
                    continue
                }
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

        lock.lock()
        elementsByObservation[observationId] = elements
        recordsByObservation[observationId] = records
        // The pointer click gave the field the keyboard after all.
        for (pid, last) in lastPageFields where !last.isReady {
            guard let index = elements.firstIndex(where: { CFEqual($0, last.element) }) else { continue }
            lastPageFields[pid]?.isReady = records[index].focused && Self.pageHadFocus(around: index, in: records)
        }
        for dropped in handles.record(laneId: laneId, observationId: observationId, elementCount: records.count) {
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
            unreadWindows: unread,
            walkMs: budget.elapsedMs(now: Date())
        )
    }

    func records(forObservation observationId: String) -> [ObservedElement] {
        lock.lock()
        defer { lock.unlock() }
        return recordsByObservation[observationId] ?? []
    }

    /// The lane ended: its observations go, with the elements they hold.
    func forget(laneId: String) {
        let dropped = handles.forget(laneId: laneId)
        lock.lock()
        for observationId in dropped {
            elementsByObservation.removeValue(forKey: observationId)
            recordsByObservation.removeValue(forKey: observationId)
        }
        lock.unlock()
    }

    /// Resolves a handle to the element it was minted for, refusing a stale one.
    func element(forHandle handle: String, laneId: String) throws -> (element: AXUIElement, record: ObservedElement) {
        let resolved: ResolvedHandle
        do {
            resolved = try handles.resolve(handle, laneId: laneId)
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

    /// Case-insensitive match over the lane's newest observation.
    func element(matchingText text: String, laneId: String) throws -> (element: AXUIElement, record: ObservedElement) {
        guard let observationId = handles.newestObservationId(laneId: laneId) else {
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

    /// The element the lane's newest observation saw holding keyboard focus: where
    /// `type` with no target goes, as a person's typing would.
    func focusedElementInNewestObservation(laneId: String) throws -> (element: AXUIElement, record: ObservedElement) {
        guard let observationId = handles.newestObservationId(laneId: laneId) else {
            throw DriverError(
                code: DriverErrorCode.handleExpired,
                message: "Nothing has been observed yet. Observe first, or name a target."
            )
        }
        lock.lock()
        let elements = elementsByObservation[observationId] ?? []
        let records = recordsByObservation[observationId] ?? []
        lock.unlock()
        if let offset = ObservedElement.keyboardFocus(in: records, keyWindow: keyWindowId), offset < elements.count {
            return (elements[offset], records[offset])
        }
        throw DriverError(
            code: DriverErrorCode.invalidArgument,
            message: "Nothing has keyboard focus in the latest observation. Name a target: a handle from observe, or --target \"<label>\"."
        )
    }

    /// The window that an app's keys go to.
    func keyWindowId(pid: pid_t) -> CGWindowID? { focusedWindow(pid: pid).flatMap(AXWindowBridge.windowId(of:)) }

    /// The window that an app's keys go to, then those that it belongs to. A window that
    /// a lane holds (`isHeld`) belongs to no other, and the app is asked no more. Empty
    /// when the app does not tell, also when it stops answering on the way: a popover
    /// with no known window can be of any lane.
    func keyWindowIds(pid: pid_t, isHeld: (CGWindowID) -> Bool) -> [CGWindowID] {
        guard let key = focusedWindow(pid: pid) else { return [] }
        AXUIElementSetMessagingTimeout(key, AXTimeouts.walkRead)
        guard let id = AXWindowBridge.windowId(of: key) else { return [] }
        return isHeld(id) ? [id] : Self.windowIds(from: key).told ?? []
    }

    /// The windows that a window belongs to, itself included. The window server does not
    /// tell whose popover or menu it is, so its app is asked what is in it. The app
    /// finds only its front window at a point: another one that covers the point leaves
    /// a corner free, or hides the whole window. A menu can name only the window that it
    /// belongs to, but the point can be in a round corner, which shows the window below.
    /// So when nothing names the window itself, only what all its free corners agree on
    /// counts. An element of a window behind it, and of no menu, was found through it and
    /// tells nothing. Empty when the app does not tell in time, and nil when it hangs.
    func windowIds(
        around window: WindowHitCandidate, at point: CGPoint, rows: [WindowHitTest.WindowServerRow]
    ) -> [CGWindowID]? {
        // The time of one short timeout is for all points: a slow app is not a hung one.
        let timeout = TimeInterval(AXTimeouts.walkRead), deadline = now().addingTimeInterval(timeout)
        let behind = Set(rows.drop { $0.windowId != window.windowId }.dropFirst().map(\.windowId))
        func ids(at point: CGPoint) -> WindowIds {
            let asked = now()
            guard asked < deadline else { return .outOfTime }
            var found: AXUIElement?, waitsFor = timeout
            // The timer of a call that timed out can end it a little early. An app also
            // fails such a call at once, and then it does not hang.
            do { found = try hitTest(window.pid, point) } catch { waitsFor *= 0.8 }
            let answered = now()
            if found == nil, answered.timeIntervalSince(asked) >= waitsFor { return .timedOut }
            guard answered < deadline else { return .outOfTime }
            guard let found else { return .ids([]) }
            if let id = AXWindowBridge.windowId(of: found), behind.contains(id), !Self.isOfMenu(found) { return .ids([]) }
            return Self.windowIds(from: found, deadline: deadline)
        }
        // Inside the round corners and the arrow of a popover, where its app finds nothing.
        let inner = window.frame.insetBy(dx: min(20, window.frame.width / 4), dy: min(20, window.frame.height / 4))
        let corners = [inner.minX, inner.maxX].flatMap { x in [inner.minY, inner.maxY].map { CGPoint(x: x, y: $0) } }
        var atCorners: [[CGWindowID]] = []
        for (index, place) in ([point] + corners).enumerated() {
            switch ids(at: place) {
            case .timedOut: return nil
            case .outOfTime: return []
            case .ids(let ids) where ids.contains(window.windowId): return ids
            // What is in a window in front says nothing about this one.
            case .ids where index == 0 || WindowHitTest.isBehindItsApp(window, at: place, in: rows): continue
            case .ids(let ids): atCorners.append(ids)
            }
        }
        guard let inside = atCorners.first, atCorners.allSatisfy({ Set($0) == Set(inside) }) else { return [] }
        return inside
    }

    private static func isOfMenu(_ element: AXUIElement) -> Bool {
        AXUIElementSetMessagingTimeout(element, AXTimeouts.walkRead)
        let role = WindowControl.stringAttribute(element, kAXRoleAttribute)
        return [kAXMenuRole, kAXMenuItemRole, kAXMenuBarRole, kAXMenuBarItemRole].contains(role)
    }

    /// What an app tells about the windows that an element belongs to. One that had no
    /// time left did not answer: that is not the same as an element of no window.
    private enum WindowIds {
        case ids([CGWindowID]), outOfTime, timedOut

        var told: [CGWindowID]? {
            if case .ids(let ids) = self { return ids }
            return nil
        }
    }

    /// The window of an element, then the windows that it belongs to: a popover or a
    /// sheet names the window that it hangs from, which can be a popover too. Each menu
    /// of a menu is two steps, and a wrong tree can lead back to its start. The menu bar
    /// is of the key window, where its commands go.
    private static func windowIds(
        from element: AXUIElement, deadline: Date = Date().addingTimeInterval(AXTimeouts.dialogButtonSearch)
    ) -> WindowIds {
        var reader = AXWalkReader(deadline: deadline)
        AXUIElementSetMessagingTimeout(element, AXTimeouts.walkRead)
        var ids = AXWindowBridge.windowId(of: element).map { [$0] } ?? []
        var step = [element], seen = Set(step)
        for _ in 0..<10 where !step.isEmpty {
            var next: [AXUIElement] = []
            for node in step {
                let parent = reader.element(node, kAXParentAttribute)
                if let parent { AXUIElementSetMessagingTimeout(parent, AXTimeouts.walkRead) }
                let isMenuBar = reader.string(node, kAXRoleAttribute) == kAXMenuBarRole
                for owner in [
                    parent, reader.element(node, kAXWindowAttribute), reader.element(node, kAXTopLevelUIElementAttribute),
                    isMenuBar ? parent.flatMap { reader.element($0, kAXFocusedWindowAttribute) } : nil,
                ] {
                    guard let owner, seen.insert(owner).inserted else { continue }
                    AXUIElementSetMessagingTimeout(owner, AXTimeouts.walkRead)
                    next.append(owner)
                }
                guard !reader.timedOut else { return .timedOut }
                guard !reader.outOfTime else { return .outOfTime }
            }
            for id in next.compactMap(AXWindowBridge.windowId(of:)) where !ids.contains(id) { ids.append(id) }
            step = next
        }
        return .ids(ids)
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
    func guardedPress(_ element: AXUIElement, record: ObservedElement, laneId: String) -> Bool {
        guard let focused = focusedWindow(pid: record.pid),
              let owner = Self.elementAttribute(element, kAXWindowAttribute),
              CFEqual(focused, owner), AXWindowBridge.windowId(of: owner) == record.windowId else { return false }
        var reader = AXWalkReader(deadline: Date().addingTimeInterval(Double(AXTimeouts.walkRead)))
        // Read just the window children to catch an attached sheet without
        // enumerating every process and window on the machine again.
        guard let observationId = handles.newestObservationId(laneId: laneId),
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
    /// `makeKeyWindow` is nil while the user works in that app: their window
    /// keeps the keyboard, so there is nothing to wait for. Only a click on a
    /// text field reads it. `pointerHit` answers where the caller's pointer
    /// click at a point goes.
    func click(
        _ element: AXUIElement,
        record: ObservedElement,
        makeKeyWindow: @autoclosure () -> (() -> Void)? = nil,
        pointerHit: (CGPoint) -> PointerHit?
    ) throws {
        if ObservedElement.typedRoles.contains(record.role) {
            return try clickTextField(element, record: record, makeKeyWindow: makeKeyWindow(), pointerHit: pointerHit)
        }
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
        // Last resort: whatever the element says it can do, in its own order,
        // except the actions a left click never performs.
        for action in record.actions where !Self.clickNeverActions.contains(action) {
            if Self.perform(element, action) { return }
        }
        throw Self.pressRefusal(for: record)
    }

    /// A click on a text field means "put the caret here". Its `AXConfirm` is
    /// its Return key: a click on a password field submitted the form.
    private func clickTextField(
        _ element: AXUIElement,
        record: ObservedElement,
        makeKeyWindow: (() -> Void)?,
        pointerHit: (CGPoint) -> PointerHit?
    ) throws {
        // A field that takes no focus, such as a disabled one, still answers a
        // focus, and in a page a press, with success.
        var settable: DarwinBoolean = false
        let answer = AXUIElementIsAttributeSettable(element, kAXFocusedAttribute as CFString, &settable)
        // Each question to an app that hangs takes a second or more, and every
        // lane waits for the answer.
        guard answer != .cannotComplete else { throw Self.hangRefusal }
        let takesFocus = settable.boolValue
        func press() -> Bool { record.actions.contains(kAXPressAction) && Self.perform(element, kAXPressAction) }

        // A mouse click gives the field its window's keyboard, then the page
        // hears the click. `AXPress` sends the click alone: a text area got no
        // caret, and the next text went into the field, or the window, that had
        // the keyboard before.
        let page = Self.webKitPage(of: element)
        var before: AXUIElement?
        if let page {
            before = takesFocus ? keyboardElement(pid: record.pid) : nil
            let taken = takesFocus
                ? takeKeyboard(element, in: page, pid: record.pid, makeKeyWindow: makeKeyWindow) : .nothing
            notePageField(element, pid: record.pid, isReady: taken == .keyboard)
            if taken != .nothing {
                _ = press()
                return
            }
        } else if takesFocus, clickOtherField(
            element, record: record, makeKeyWindow: makeKeyWindow, pointerHit: pointerHit
        ) {
            return
        }
        // A field that takes a focus has given a dialog that was just answered
        // its moment to go.
        guard Self.settles(within: takesFocus ? 0 : 0.5, { !isBelowDialog(element, pid: record.pid) }) else {
            throw Self.dialogRefusal
        }
        if takesFocus, let page, Self.isFocused(page) {
            // The field gave the focus to its own input, and the page has heard
            // no click. It has the keyboard, so it hears a press.
            if Self.hasInside(element, { $1.bool($0, kAXFocusedAttribute) == true }), press() { return }
            // The page moved the focus on, to a date picker that it opened. The
            // click is done, and a second one could close the picker. The page
            // itself is no proof that the focus stayed, unless the app names it.
            // With no name, a field that something covers can be below a dialog
            // of the page.
            let named = Self.focusedElement(pid: record.pid), after = keyboardElement(pid: record.pid)
            let hasStayed = after == page ? named == page : after != nil && after == before
            if !hasStayed, named != nil || isReachable(element, record: record, pointerHit: pointerHit) { return }
        }
        // In a window that is not key, a pointer click only makes it key. A field
        // outside WebKit that takes a focus has tried this already.
        if page != nil || !takesFocus, let makeKeyWindow, !hasKeyWindow(element, record: record) {
            makeKeyWindow()
            _ = Self.settles(within: 0.5) { isInKeyWindow(element, pid: record.pid) }
        }
        // `AXPress` answers with success here too, and the address bar keeps
        // the keyboard. The pointer can still take it.
        let isReachable = isReachable(element, record: record, pointerHit: pointerHit)
        // When something covers a field that never takes the keyboard, or the
        // user works in its app, a WebKit page still hears a press. It hears none
        // on a disabled field, or on a box around a field.
        if page != nil, !takesFocus, !isReachable || makeKeyWindow == nil, Self.isTrue(element, kAXEnabledAttribute),
           !Self.hasInside(element, { ObservedElement.typedRoles.contains($1.string($0, kAXRoleAttribute) ?? "") }),
           press() { return }
        throw Self.pointerRefusal(for: record, isReachable: isReachable)
    }

    /// Whether a pointer click on an element goes to it, and not to what covers
    /// it, such as a button of an alert. The pointer goes to the centre of the
    /// element where its observation saw it. A focus, or the scroll here, moves
    /// the page, so the observation gets the new place.
    private func isReachable(
        _ element: AXUIElement, record: ObservedElement, pointerHit: (CGPoint) -> PointerHit?
    ) -> Bool {
        func isInFront() -> Bool {
            guard let frame = WindowControl.frame(of: element) else { return false }
            let center = CGPoint(x: frame.midX, y: frame.midY)
            // An app finds only the panel itself at a point in an Open panel.
            guard let front = pointerHit(center), let found = try? hitTest(front.drawnBy, center) else { return false }
            // Accessibility looks through the windows of other apps, and through
            // some of the app's own, such as the one of Siri beside a text field.
            // Only the window that the pointer click goes to tells what covers.
            var drawnBy = Self.windowId(around: found, onScreen: front.onScreen) ?? record.windowId
            if front.isBehindItsApp, drawnBy != front.windowId {
                // The app finds only its front window there, such as the popover of
                // another lane, and the click goes past that to the one below. An
                // entry of a menu names the window that the menu belongs to.
                drawnBy = record.windowId
            } else if !Self.isInside(found, element) {
                return false
            }
            guard front.windowId == drawnBy else { return false }
            lock.lock()
            for (id, records) in recordsByObservation where records.indices.contains(record.index)
                && records[record.index].handle == record.handle {
                recordsByObservation[id]?[record.index].frame = frame
            }
            lock.unlock()
            return true
        }
        let scroll = "AXScrollToVisible"
        return isInFront()
            || record.actions.contains(scroll) && Self.perform(element, scroll) && Self.settles(within: 0.3, isInFront)
    }

    /// The hidden window that draws what an app finds at a point of a panel, or nil when a
    /// window on the screen draws it. An element that names no window has a parent that
    /// does. When another window of the app is in front there, the app finds what is in
    /// that one: only an element that names this panel is in this panel.
    func hiddenWindowId(
        in panel: WindowHitCandidate, at point: CGPoint, rows: [WindowHitTest.WindowServerRow]
    ) -> CGWindowID? {
        var current = try? hitTest(panel.pid, point)
        for _ in 0..<80 {
            guard let node = current else { return nil }
            if let id = AXWindowBridge.windowId(of: node) {
                guard !rows.contains(where: { $0.windowId == id }),
                      !WindowHitTest.isBehindItsApp(panel, at: point, in: rows)
                        || Self.windowIds(from: node).told?.contains(panel.windowId) == true else { return nil }
                return id
            }
            AXUIElementSetMessagingTimeout(node, AXTimeouts.walkRead)
            current = Self.elementAttribute(node, kAXParentAttribute)
        }
        return nil
    }

    /// The innermost element of an app at a point, which another window can cover.
    private static func element(pid: pid_t, at point: CGPoint) throws -> AXUIElement? {
        var found: AXUIElement?
        let result = AXUIElementCopyElementAtPosition(shortReadApp(pid), Float(point.x), Float(point.y), &found)
        guard AXCallResult.classify(rawError: result.rawValue) != .timedOut else { throw NoAnswer() }
        if let found { AXUIElementSetMessagingTimeout(found, AXTimeouts.walkRead) }
        return found
    }

    struct NoAnswer: Error {}

    /// The window server's window that draws an element. A native element in a
    /// popover knows it, but names the window below as its window and as its top
    /// level. An element of a WebKit page does not know it, but its top level does.
    /// One in an Open or Save panel names the hidden window of the service, but its
    /// top level is the panel that the person sees.
    private static func windowId(around element: AXUIElement, onScreen: Set<CGWindowID>) -> CGWindowID? {
        if let own = AXWindowBridge.windowId(of: element), onScreen.contains(own) { return own }
        return topLevel(of: element).flatMap(AXWindowBridge.windowId(of:))
    }

    /// The window or sheet an element is in. A field in the Open or Save panel
    /// of a sandboxed app names none, but its parents lead to it. `AXWindow` comes
    /// last: a native field in a sheet names the window below there.
    private static func topLevel(of element: AXUIElement) -> AXUIElement? {
        if let named = elementAttribute(element, kAXTopLevelUIElementAttribute) { return named }
        var current = elementAttribute(element, kAXParentAttribute)
        for _ in 0..<80 {
            guard let node = current else { break }
            AXUIElementSetMessagingTimeout(node, AXTimeouts.walkRead)
            let role = WindowControl.stringAttribute(node, kAXRoleAttribute)
            if role == kAXWindowRole || role == kAXSheetRole { return node }
            current = elementAttribute(node, kAXParentAttribute)
        }
        return elementAttribute(element, kAXWindowAttribute)
    }

    private static func isInside(_ inner: AXUIElement, _ element: AXUIElement) -> Bool {
        var current: AXUIElement? = inner
        for _ in 0..<80 {
            guard let node = current else { return false }
            if CFEqual(node, element) { return true }
            AXUIElementSetMessagingTimeout(node, AXTimeouts.walkRead)
            current = elementAttribute(node, kAXParentAttribute)
        }
        return false
    }

    /// Whether some part of an element matches, such as the input in a box that
    /// is the combo box. A stalled app ends the search.
    private static func hasInside(_ element: AXUIElement, _ matches: (AXUIElement, inout AXWalkReader) -> Bool) -> Bool {
        var reader = AXWalkReader(deadline: Date().addingTimeInterval(AXTimeouts.dialogButtonSearch))
        var queue = reader.children(element), next = 0
        while next < min(queue.count, 60), !reader.timedOut, !reader.outOfTime {
            let node = queue[next]
            next += 1
            AXUIElementSetMessagingTimeout(node, AXTimeouts.walkRead)
            if matches(node, &reader) { return true }
            queue += reader.children(node)
        }
        return false
    }

    /// Why a click on a text field did not work. The pointer comes next, but
    /// never when it would press what covers the field.
    private static func pointerRefusal(for record: ObservedElement, isReachable: Bool) -> DriverError {
        if isReachable { return pressRefusal(for: record) }
        return DriverError(
            code: DriverErrorCode.focusRequired,
            message: "\(record.role) \"\(displayName(of: record))\" did not take the click, and something covers it or it is out of view. "
                + "Observe, close what covers it or scroll to it, then click it again."
        )
    }

    /// The `invalidArgument` that makes `click` fall back to the pointer.
    private static func pressRefusal(for record: ObservedElement) -> DriverError {
        DriverError(
            code: DriverErrorCode.invalidArgument,
            message: "\(record.role) \"\(displayName(of: record))\" answered no press action."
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
    /// process-targeted key events. They go to the key window of the app, so the
    /// window of the field must be that one: another lane, or the user, lost the text
    /// of their window to a field that only had the focus of its own.
    func type(
        _ element: AXUIElement,
        record: ObservedElement,
        text: String,
        clear: Bool,
        paceMs: Int = 0,
        makeKeyWindow: @escaping () -> Void = {},
        shouldContinue: () -> Bool = { true }
    ) throws {
        if let page = Self.webKitPage(of: element) {
            return try typeInPage(
                element, in: page, record: record, text: text, clear: clear, paceMs: paceMs,
                makeKeyWindow: makeKeyWindow, shouldContinue: shouldContinue
            )
        }
        /// The key that follows, such as Return, goes to the field. A new focus selects all
        /// that is in it, and a key would replace that.
        func leaveCaretAtEnd() {
            guard !(Self.isFocused(element) && hasKeyWindow(element, record: record)),
                  takeFocus(element, record: record, makeKeyWindow: makeKeyWindow),
                  Self.settles(within: 0.25, { Self.isFocused(element) }),
                  let length = Self.stringValue(of: element)?.utf16.count else { return }
            Self.selectText(of: element, from: length, length: 0)
        }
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
                if typed.count == text.count { return leaveCaretAtEnd() }
                // Posting the whole text now would type the part already in
                // the field a second time.
                if !typed.isEmpty {
                    throw DriverError(
                        code: DriverErrorCode.internalError,
                        message: "The field stopped accepting text after \(typed.count) of \(text.count) characters; observe it before typing again."
                    )
                }
            } else if setValue(element, to: existing + text) {
                return leaveCaretAtEnd()
            }
        }
        // Posting is process-wide. If focus did not move to the requested
        // field, select-all and text would land in a different responder. Chromium
        // names the field as focused while another window has the keys.
        guard takeFocus(element, record: record, makeKeyWindow: makeKeyWindow),
              Self.settles(within: 0.25, { Self.focusedElement(pid: record.pid) == element }),
              hasEditingFocus(pid: record.pid), hasKeyWindow(element, record: record) else {
            throw keyboardRefusal(for: element, pid: record.pid)
        }
        if clear {
            // Select-all then type over it: the only "clear" a value-less
            // element understands.
            try postKey(pid: record.pid, keyCode: KeyCodes.table["a"]!, modifiers: [.maskCommand])
        }
        try postText(pid: record.pid, text: text, paceMs: paceMs, shouldContinue: shouldContinue)
    }

    /// Gives a field that WebKit does not draw the focus of its window, once that has the
    /// keys of its app. False when it does not get them: `makeKeyWindow` does nothing while
    /// the user or another lane has the keyboard of the app.
    private func takeFocus(_ element: AXUIElement, record: ObservedElement, makeKeyWindow: () -> Void) -> Bool {
        if !hasKeyWindow(element, record: record) {
            makeKeyWindow()
            guard Self.settles(within: 0.5, { hasKeyWindow(element, record: record) }) else { return false }
        }
        _ = AXUIElementSetAttributeValue(element, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        return true
    }

    // -----------------------------------------------------------------------
    // Fields of a WebKit page (Safari, and any app with a web view)
    // -----------------------------------------------------------------------

    /// The page an element is in, when WebKit draws it.
    ///
    /// Setting `AXValue` there shows the text and tells the page nothing: no
    /// `input` event. A sign-in form then still holds an empty password, and
    /// its button does nothing. Chromium and Firefox send the event themselves,
    /// so they keep the value write.
    static func webKitPage(of element: AXUIElement) -> AXUIElement? {
        guard let page = webPage(of: element) else { return nil }
        var names: CFArray?
        guard AXUIElementCopyAttributeNames(page, &names) == .success,
              (names as? [String])?.contains("AXPreventKeyboardDOMEventDispatch") == true else { return nil }
        return page
    }

    /// The page an element is in, whatever draws it.
    private static func webPage(of element: AXUIElement) -> AXUIElement? {
        var current: AXUIElement? = element
        for _ in 0..<80 {
            guard let node = current else { return nil }
            AXUIElementSetMessagingTimeout(node, AXTimeouts.walkRead)
            if WindowControl.stringAttribute(node, kAXRoleAttribute) == "AXWebArea" { return node }
            current = elementAttribute(node, kAXParentAttribute)
        }
        return nil
    }

    /// Types into a page's field with keys, as a person does, and answers only
    /// once the field shows that something arrived.
    private func typeInPage(
        _ element: AXUIElement,
        in page: AXUIElement,
        record: ObservedElement,
        text: String,
        clear: Bool,
        paceMs: Int,
        makeKeyWindow: @escaping () -> Void,
        shouldContinue: () -> Bool
    ) throws {
        let isReady = takeKeyboard(element, in: page, pid: record.pid, makeKeyWindow: makeKeyWindow) == .keyboard
        notePageField(element, pid: record.pid, isReady: isReady)
        guard isReady else { throw keyboardRefusal(for: element, pid: record.pid) }
        // A password reads as one bullet per character: enough to count.
        var before = Self.stringValue(of: element)
        if clear, let held = before, !held.isEmpty {
            Self.selectText(of: element, from: 0, length: held.utf16.count)
            try postKey(pid: record.pid, keyCode: KeyCodes.table["delete"]!, modifiers: [])
            guard Self.settles({ Self.stringValue(of: element) != held }) else {
                throw DriverError(code: DriverErrorCode.internalError, message: "The field kept its old text. Click it, then type again.")
            }
            before = Self.stringValue(of: element)
        }
        guard !text.isEmpty else { return }
        // Focus alone can leave the caret at the start, or everything selected.
        if let length = before?.utf16.count { Self.selectText(of: element, from: length, length: 0) }
        try postText(pid: record.pid, text: text, paceMs: paceMs, newLineIsShiftReturn: true, shouldContinue: shouldContinue)
        // An editor that gives no value cannot be checked.
        guard let before else { return }
        let whole = before.count + text.count
        // The page may format, shorten or move on from what it gets (a card
        // number, a one-digit code box), so only silence is a failure.
        if Self.settles({ (Self.stringValue(of: element)?.count ?? 0) >= whole }) { return }
        guard Self.stringValue(of: element) != before else {
            throw DriverError(
                code: DriverErrorCode.internalError,
                message: "The page did not take the text: the field did not change. Click the field, then type again."
            )
        }
    }

    /// Gives the field its window's keyboard. An app that is not in front names
    /// no focused element, so the field and its page are asked. Keys go to the
    /// app's key window, so that must be the field's own window: never another
    /// one of the same app, which can be the user's. With no `makeKeyWindow`
    /// that other window keeps the keyboard.
    private func takeKeyboard(
        _ element: AXUIElement, in page: AXUIElement, pid: pid_t, makeKeyWindow: (() -> Void)?
    ) -> Taken {
        // A dialog keeps the keyboard, and a focus sent below it still blurs
        // the field. One that was just answered takes a moment to go.
        guard Self.settles(within: 0.5, { Self.isFocused(page) || !isBelowDialog(element, pid: pid) }) else { return .nothing }
        func holds() -> Bool {
            guard isInKeyWindow(element, pid: pid) else { return false }
            if let focused = Self.focusedElement(pid: pid) {
                if CFEqual(focused, element) { return true }
                // With a list open, WebKit names its active option.
                guard Self.webKitPage(of: focused) == page else { return false }
            }
            return Self.hasCaret(element, in: page)
        }
        guard let makeKeyWindow else {
            // The page shows no focus outside the key window.
            if !isInKeyWindow(element, pid: pid) {
                return Self.isFocused(element) || Self.focus(element, in: page) ? .pageFocus : .nothing
            }
            return Self.focus(element, in: page) && Self.settles(within: 0.25, holds) ? .keyboard : .nothing
        }
        // A page in a window that is not key has no focus to show, and shows
        // it a moment after. A field that may have the caret waits for that.
        // False when the user works in another window of the app and keeps it.
        func takeWindow() -> Bool {
            makeKeyWindow()
            guard Self.settles(within: 0.5, { isInKeyWindow(element, pid: pid) }) else { return false }
            if Self.isFocused(element) { _ = Self.settles(within: 0.25) { Self.isFocused(page) } }
            return true
        }
        if !isInKeyWindow(element, pid: pid) || (Self.isFocused(element) && !Self.isFocused(page)) {
            guard takeWindow() else { return .nothing }
        }
        _ = Self.focus(element, in: page)
        if Self.settles(within: 0.25, holds) { return .keyboard }
        // The app can have lost the front since. The field gets no second focus:
        // a slow page can still have the first on its way, and another page
        // moved it on, to a date picker that would close.
        return takeWindow() && Self.settles(within: 0.5, holds) ? .keyboard : .nothing
    }

    /// What `takeKeyboard` got for a field of a page. In a window that is not key,
    /// the page can focus the field while the address bar keeps the keyboard.
    private enum Taken { case nothing, pageFocus, keyboard }

    /// Clicks a field that WebKit does not draw, and that takes a focus. AppKit
    /// answers a focus with success in a window that is not key too, and the key
    /// window keeps the keyboard. So the app is asked where the focus is, and
    /// only then comes the press that the field may list. False when the field
    /// did not get the keyboard.
    private func clickOtherField(
        _ element: AXUIElement,
        record: ObservedElement,
        makeKeyWindow: (() -> Void)?,
        pointerHit: (CGPoint) -> PointerHit?
    ) -> Bool {
        let pid = record.pid, page = Self.webPage(of: element)
        guard Self.settles(within: 0.5, { !isBelowDialog(element, pid: pid) }) else { return false }
        func holds() -> Bool {
            // While the user works in another window of the app, this means only
            // that a page focused the field.
            guard isInKeyWindow(element, pid: pid) else {
                return makeKeyWindow == nil && page != nil && Self.isFocused(element)
            }
            // A field stays the focus of its page while the address bar has the
            // keyboard, so there only the app's own answer is a proof.
            guard let focused = Self.focusedElement(pid: pid) else { return page == nil && Self.isFocused(element) }
            // With a list open, Chromium names its active option.
            return Self.isInside(focused, element)
                || page != nil && Self.webPage(of: focused) == page && Self.isFocused(element)
        }
        if !holds() {
            let isKey = isInKeyWindow(element, pid: pid)
            // An app in the background can have no key window at all. It still
            // names one, but no focused element: a Save panel took no focus then.
            if let makeKeyWindow, !isKey || Self.focusedElement(pid: pid) == nil {
                makeKeyWindow()
                guard Self.settles(within: 0.5, { isInKeyWindow(element, pid: pid) }) else { return false }
            } else if !isKey, page == nil {
                return false
            }
            let before = isInKeyWindow(element, pid: pid) ? Self.focusedElement(pid: pid) : nil
            let wasInFront = before != nil && isReachable(element, record: record, pointerHit: pointerHit)
            let focus = AXUIElementSetAttributeValue(element, kAXFocusedAttribute as CFString, kCFBooleanTrue)
            guard AXCallResult.wasDelivered(rawError: focus.rawValue) else { return false }
            guard Self.settles(within: 0.25, holds) else {
                // The field can move the focus on, to a date picker that it
                // opened. The click is done then, and a second one could close
                // the picker. A dialog that covers the field moves the focus
                // too. After a refusal, the old field or what is around this one
                // has the focus.
                guard wasInFront, isInKeyWindow(element, pid: pid),
                      let after = Self.focusedElement(pid: pid) else { return false }
                return after != before && !Self.isInside(element, after)
            }
        }
        if record.actions.contains(kAXPressAction), Self.isTrue(element, kAXEnabledAttribute) {
            _ = Self.perform(element, kAXPressAction)
        }
        return true
    }

    /// Whether an element's window has its app's keys.
    private func isInKeyWindow(_ element: AXUIElement, pid: pid_t) -> Bool {
        focusedWindow(pid: pid).map { Self.isInWindow($0, element) } ?? false
    }

    /// `isInKeyWindow`, also for a field in a popover: that can name itself as its window,
    /// and the app names the one below, where the observation saw the field.
    private func hasKeyWindow(_ element: AXUIElement, record: ObservedElement) -> Bool {
        isInKeyWindow(element, pid: record.pid)
            || record.windowId != nil && record.windowId == keyWindowId(pid: record.pid)
    }

    private static func isInWindow(_ window: AXUIElement, _ element: AXUIElement) -> Bool {
        topLevel(of: element) == window
    }

    /// Gives a field the focus, unless it has the caret of its page. WebKit
    /// takes the focus from a field that has it before it gives it back, and a
    /// name field that saves on blur closed before its text came. False when
    /// the field refused.
    private static func focus(_ element: AXUIElement, in page: AXUIElement) -> Bool {
        if hasCaret(element, in: page) { return true }
        let focused = AXUIElementSetAttributeValue(element, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        return AXCallResult.wasDelivered(rawError: focused.rawValue)
    }

    /// Whether a field has the keyboard of its key window. The page is asked
    /// too, because a field stays its document's focused element while the
    /// address bar or a sheet has the keyboard.
    private static func hasCaret(_ element: AXUIElement, in page: AXUIElement) -> Bool {
        isFocused(element) && isFocused(page)
    }

    /// Why a field did not take the keyboard.
    private func keyboardRefusal(for element: AXUIElement, pid: pid_t) -> DriverError {
        if isBelowDialog(element, pid: pid) { return Self.dialogRefusal }
        return DriverError(
            code: DriverErrorCode.focusRequired,
            message: "The requested text field did not take keyboard focus. Click it before typing."
        )
    }

    /// While a dialog is on the window of a field ("Save this password?"),
    /// another click on the field changes nothing.
    private static let dialogRefusal = DriverError(
        code: DriverErrorCode.focusRequired,
        message: "A dialog on this window has the keyboard. Answer it first: click one of its buttons or press escape. Then type."
    )

    private static let hangRefusal = DriverError(
        code: DriverErrorCode.focusRequired,
        message: "The app did not answer, so the text field got no click. Observe the app again, then click."
    )

    /// Whether a sheet, or an alert that blocks its app, keeps the keyboard.
    private func isBelowDialog(_ element: AXUIElement, pid: pid_t) -> Bool {
        if Self.hasSheet(over: element) { return true }
        guard let keyWindow = focusedWindow(pid: pid), let window = Self.topLevel(of: element) else { return false }
        return window != keyWindow && Self.isTrue(keyWindow, kAXModalAttribute)
    }

    /// Whether a sheet covers the element.
    private static func hasSheet(over element: AXUIElement) -> Bool {
        guard let top = topLevel(of: element) else { return false }
        AXUIElementSetMessagingTimeout(top, AXTimeouts.walkRead)
        // The reader stops at the first read that an app does not answer.
        var reader = AXWalkReader(deadline: Date().addingTimeInterval(AXTimeouts.dialogButtonSearch))
        return children(of: top).contains {
            AXUIElementSetMessagingTimeout($0, AXTimeouts.walkRead)
            return reader.string($0, kAXRoleAttribute) == kAXSheetRole
        }
    }

    private static func isFocused(_ element: AXUIElement) -> Bool { isTrue(element, kAXFocusedAttribute) }

    private static func isTrue(_ element: AXUIElement, _ attribute: String) -> Bool {
        var value: CFTypeRef?
        return AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success
            && (value as? NSNumber)?.boolValue == true
    }

    private static func selectText(of element: AXUIElement, from location: Int, length: Int) {
        var range = CFRange(location: location, length: length)
        guard let value = AXValueCreate(.cfRange, &range) else { return }
        _ = AXUIElementSetAttributeValue(element, kAXSelectedTextRangeAttribute as CFString, value)
    }

    /// Waits for a page to take what it was sent. It sleeps rather than running
    /// the loop, so no other request moves the focus in between.
    private static func settles(within seconds: TimeInterval = 1, _ condition: () -> Bool) -> Bool {
        let deadline = Date().addingTimeInterval(seconds)
        while !condition() {
            guard Date() < deadline else { return false }
            usleep(20_000)
        }
        return true
    }

    /// What has the app's keyboard, as far as Accessibility shows it. With a
    /// list open, WebKit names its active option, but the field has the caret.
    private func keyboardElement(pid: pid_t) -> AXUIElement? {
        guard let focused = Self.focusedElement(pid: pid) else { return pageFocus(pid: pid) }
        // A field in a page behind keeps its page's focus, so it must be the same page.
        if let last = lastPageFields[pid], last.isReady, last.element != focused,
           let page = Self.webKitPage(of: focused), Self.webKitPage(of: last.element) == page,
           Self.hasCaret(last.element, in: page) { return last.element }
        return focused
    }

    /// What has the keyboard in an app that is not in front, which names no
    /// focused element itself: the page field last typed into or clicked, or
    /// what its lane's newest observation saw focused, while it still is.
    private func pageFocus(pid: pid_t) -> AXUIElement? {
        guard let keyWindow = focusedWindow(pid: pid) else { return nil }
        let keyWindowId = AXWindowBridge.windowId(of: keyWindow)
        let last = lastPageFields[pid]
        // A field stays its page's focus while the address bar has the
        // keyboard. Proof is that the driver gave it the keyboard, or that its
        // page showed the focus with it.
        var candidates: [(element: AXUIElement, isProved: Bool)] = last.map { [($0.element, $0.isReady)] } ?? []
        lock.lock()
        for observationId in handles.newestObservationIds {
            let records = recordsByObservation[observationId] ?? []
            guard let index = ObservedElement.keyboardFocus(in: records, pid: pid, keyWindow: { _ in keyWindowId }),
                  let element = elementsByObservation[observationId]?[index] else { continue }
            // This observation is older than a click that failed.
            let isStale = last?.isReady == false && last?.element == element
            candidates.append((element, !isStale && Self.pageHadFocus(around: index, in: records)))
        }
        lock.unlock()
        return candidates.first { element, isProved in
            AXUIElementSetMessagingTimeout(element, AXTimeouts.walkRead)
            // A handle keeps the ordinary timeout for its next click or type.
            defer { AXUIElementSetMessagingTimeout(element, AXTimeouts.global) }
            return Self.getsKeys(element, in: keyWindow)
                && (isProved || Self.webKitPage(of: element).map(Self.isFocused) ?? true)
        }?.element
    }

    /// Whether an observation saw the page around an element with the focus.
    private static func pageHadFocus(around index: Int, in records: [ObservedElement]) -> Bool {
        var current: Int? = index
        while let offset = current, records.indices.contains(offset) {
            if records[offset].role == "AXWebArea" { return records[offset].focused }
            current = records[offset].parentIndex.flatMap { $0 < offset ? $0 : nil }
        }
        return false
    }

    /// Whether a field that had the focus still gets the keys of its app, whose
    /// key window is given. A page shows no focus while its app is not active,
    /// but its field still gets them. Only a sheet, or another key window such
    /// as an alert, proves that it does not: a field behind keeps its page's focus.
    private static func getsKeys(_ element: AXUIElement, in keyWindow: AXUIElement) -> Bool {
        isFocused(element) && isInWindow(keyWindow, element) && !hasSheet(over: element)
    }

    /// Notes the page field that a key that follows goes to; `pageFocus` checks
    /// that it still does. A field that did not get the keyboard, such as a
    /// disabled one, takes no key from an earlier one whose page still has it.
    private func notePageField(_ element: AXUIElement, pid: pid_t, isReady: Bool) {
        if !isReady, let last = lastPageFields[pid]?.element, last != element,
           let keyWindow = focusedWindow(pid: pid), Self.getsKeys(last, in: keyWindow),
           Self.webKitPage(of: last).map(Self.isFocused) == true { return }
        lastPageFields[pid] = (element, isReady)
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

    /// The app's focused element, which an app in the background may not name.
    private static func focusedElement(pid: pid_t) -> AXUIElement? {
        let focused = elementAttribute(shortReadApp(pid), kAXFocusedUIElementAttribute)
        if let focused { AXUIElementSetMessagingTimeout(focused, AXTimeouts.walkRead) }
        return focused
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
        if !cancel, focusedRole(pid: pid) == kAXTextAreaRole { return nil }
        AXUIElementSetMessagingTimeout(window, AXTimeouts.walkRead)
        let sheets = Self.children(of: window).filter {
            WindowControl.stringAttribute($0, kAXRoleAttribute) == "AXSheet"
        }
        // The newest sheet is the one on top.
        let dialog = sheets.last ?? window
        let isSheet = !sheets.isEmpty || WindowControl.stringAttribute(window, kAXRoleAttribute) == kAXSheetRole
        guard let button = Self.dialogButton(in: dialog, cancel: cancel, isSheet: isSheet) else { return nil }
        var enabled: CFTypeRef?
        if AXUIElementCopyAttributeValue(button, kAXEnabledAttribute as CFString, &enabled) == .success,
           (enabled as? NSNumber)?.boolValue == false {
            return nil
        }
        guard Self.perform(button, kAXPressAction) else { return nil }
        return WindowControl.stringAttribute(button, kAXTitleAttribute) ?? (cancel ? "Cancel" : "OK")
    }

    /// The role of the app's focused element, through Accessibility.
    private func focusedRole(pid: pid_t) -> String? {
        keyboardElement(pid: pid).flatMap { WindowControl.stringAttribute($0, kAXRoleAttribute) }
    }

    /// A plain web page or window is not evidence that an edit shortcut has a
    /// handler, though browser/window navigation shortcuts (`Cmd+L/T/R/F/N`,
    /// tab jumps) work on focused web areas and windows. Lists, canvases and
    /// focused controls also receive these keys.
    func hasKeyResponder(pid: pid_t, key: String) -> Bool {
        if hasEditingFocus(pid: pid) { return true }
        guard let role = focusedRole(pid: pid) else { return false }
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
        guard let field = keyboardElement(pid: pid) else { return false }
        let role = WindowControl.stringAttribute(field, kAXRoleAttribute) ?? ""
        if ObservedElement.typedRoles.contains(role) { return true }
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
        guard let keyCode = KeyCodes.code(for: key) else {
            if KeyCodes.isTyped(key, modifiers: modifiers) {
                return try postText(pid: pid, text: key)
            }
            throw DriverError(
                code: DriverErrorCode.invalidArgument,
                message: "\"\(key)\" is not a key this driver knows. Use a name like return, tab, escape, f5, or a single character."
            )
        }
        try postKey(pid: pid, keyCode: keyCode, modifiers: KeyCodes.flags(for: modifiers))
    }

    /// Brings an observed element into view. True when that is all a scroll asked for.
    func scrollToVisible(_ element: AXUIElement, record: ObservedElement, direction: String) -> Bool {
        record.actions.contains("AXScrollToVisible")
            && AXUIElementPerformAction(element, "AXScrollToVisible" as CFString) == .success
            && direction == "visible"
    }

    /// Moves the nearest scroll bar around an element, or in a window. False when there is
    /// none that takes a value: the wheel can still scroll there.
    func moveScrollBar(near element: AXUIElement, direction: String, amount: Int) -> Bool {
        guard let scrollBar = findScrollBar(from: element, direction: direction),
              let current = Self.stringValue(of: scrollBar).flatMap(Double.init) else { return false }
        let step = 0.1 * Double(max(1, amount))
        let next = max(0, min(1, direction == "down" || direction == "right" ? current + step : current - step))
        return AXUIElementSetAttributeValue(scrollBar, kAXValueAttribute as CFString, NSNumber(value: next)) == .success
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
            current = Self.elementAttribute(node, kAXParentAttribute)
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
    /// `newLineIsShiftReturn`: in a page a bare Return can submit the form or
    /// send the message, and a new line must stay in the text.
    func postText(pid: pid_t, text: String, paceMs: Int = 0, newLineIsShiftReturn: Bool = false, shouldContinue: () -> Bool = { true }) throws {
        for (index, character) in text.enumerated() {
            if index > 0 {
                RunLoopPump.typingPause(paceMs)
                try Self.stopIfTakenOver(shouldContinue, typed: index, of: text.count)
            }
            if newLineIsShiftReturn, character.isNewline {
                try postKey(pid: pid, keyCode: KeyCodes.table["return"]!, modifiers: [.maskShift])
                continue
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
    /// `_`, `?`, `é`: a character with no key of its own here is typed as text.
    static func isTyped(_ key: String, modifiers: [String]) -> Bool {
        key.count == 1 && flags(for: modifiers).subtracting(.maskShift).isEmpty
    }

    static let table: [String: CGKeyCode] = [
        "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
        "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17,
        "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26,
        "-": 27, "8": 28, "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35,
        "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43, "/": 44, "n": 45,
        "m": 46, ".": 47, "`": 50,
        "return": 36, "enter": 36, "tab": 48, "space": 49, "delete": 51, "backspace": 51,
        "escape": 53, "esc": 53, "forwarddelete": 117,
        "left": 123, "right": 124, "down": 125, "up": 126,
        "arrowleft": 123, "arrowright": 124, "arrowdown": 125, "arrowup": 126,
        "control": 59, "ctrl": 59, "shift": 56, "command": 55, "cmd": 55, "meta": 55,
        "option": 58, "alt": 58, "capslock": 57,
        "home": 115, "end": 119, "pageup": 116, "pagedown": 121,
        "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97, "f7": 98, "f8": 100,
        "f9": 101, "f10": 109, "f11": 103, "f12": 111,
    ]

    static func code(for key: String) -> CGKeyCode? {
        let normalized = key.lowercased().replacingOccurrences(of: "_", with: "")
        if let code = table[normalized] { return code }
        if key.count == 1, let code = table[String(key.lowercased())] { return code }
        return nil
    }

    static func flags(for modifiers: [String]) -> CGEventFlags {
        var flags: CGEventFlags = []
        for modifier in modifiers {
            switch modifier.lowercased() {
            case "cmd", "command", "meta": flags.insert(.maskCommand)
            case "shift": flags.insert(.maskShift)
            case "option", "alt": flags.insert(.maskAlternate)
            case "control", "ctrl": flags.insert(.maskControl)
            default: break
            }
        }
        return flags
    }
}
