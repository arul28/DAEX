/// The page of a Chromium app the user already runs (Slack, Google Chrome).
///
/// Such an app describes its window to accessibility, but its page only when
/// asked, so a claimed window listed its frame and nothing inside it. An app the
/// lane starts gets `BlankLaunch.chromiumPageContents` and needs none of this.

import AppKit
import ApplicationServices
import ADEDesktopDriverCore

extension WindowControl {
    /// Electron's own switch, then the one Chrome answers to. The second is
    /// VoiceOver's: it also makes Chrome animate its window moves, so it is
    /// never set on an app that took the first.
    private static let pageSwitches = ["AXManualAccessibility", "AXEnhancedUserInterface"]

    /// The page follows about two seconds later.
    func requestPageContents(pid: pid_t) {
        guard pageRequests[pid] == nil, !NSWorkspace.shared.isVoiceOverEnabled, !stalls.isStalled(pid: pid),
              let bundle = NSRunningApplication(processIdentifier: pid)?.bundleURL,
              Self.launchEngine(for: bundle, workspace: .shared) == .chromium else { return }
        for name in Self.pageSwitches {
            // Chrome answers "not implemented" to the one it acts on.
            let result = Self.setPageSwitch(name, pid: pid, on: true)
            guard result == .success || result == .notImplemented else { continue }
            pageRequests[pid] = name
            return
        }
    }

    /// The app is the user's alone again: it stops the extra work.
    func endPageRequest(pid: pid_t) {
        guard let name = pageRequests.removeValue(forKey: pid), !NSWorkspace.shared.isVoiceOverEnabled else { return }
        _ = Self.setPageSwitch(name, pid: pid, on: false)
    }

    private static func setPageSwitch(_ name: String, pid: pid_t, on: Bool) -> AXError {
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, AXTimeouts.walkRead)
        return AXUIElementSetAttributeValue(app, name as CFString, on ? kCFBooleanTrue : kCFBooleanFalse)
    }
}
