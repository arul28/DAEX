import Foundation

/// A window that is on the display but gave the walk no elements.
///
/// It used to be skipped without a word, so an observation of a visible app
/// came back empty and read as "nothing is there".
public struct UnreadWindow: Equatable, Sendable {
    public enum Reason: Equatable, Sendable {
        /// The app answered the request for its windows with this `AXError`.
        case refused(Int32)
        /// The app lists its windows, and this is not one of them.
        case notListed
        /// The window is listed, and describes nothing.
        case noElements
    }

    public let appName: String
    public let title: String?
    public let reason: Reason

    public init(appName: String, title: String?, reason: Reason) {
        self.appName = appName
        self.title = title
        self.reason = reason
    }

    private static let maxNamed = 3

    /// One line for the observation's `warnings`, or nil when all were read.
    public static func warning(_ windows: [UnreadWindow]) -> String? {
        guard !windows.isEmpty else { return nil }
        let named = windows.prefix(maxNamed).map { window -> String in
            let title = window.title.flatMap { $0.isEmpty ? nil : "\"\($0)\" " } ?? ""
            return "\(title)(\(window.appName)): \(window.why)"
        }
        let more = windows.count > maxNamed ? "; and \(windows.count - maxNamed) more" : ""
        return "Couldn't read \(windows.count == 1 ? "window" : "windows") \(named.joined(separator: "; "))\(more)."
    }

    private var why: String {
        switch reason {
        case .refused(let code): return "its app refused accessibility (AXError \(code))"
        case .notListed: return "its app does not list it to accessibility"
        case .noElements: return "it has no accessibility elements"
        }
    }
}
