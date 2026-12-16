/// The sharing notice: a small panel on every real display for as long as this
/// Mac's own screen is shared, with the one button that ends it.
///
/// It is not optional. The mode refuses to share when the notice cannot show,
/// and ends the session when it is no longer on screen.

import AppKit
import Foundation

final class PhysicalScreenNotice: NSObject {
    private final class NoticePanel: NSPanel {
        override var canBecomeKey: Bool { false }
        override var canBecomeMain: Bool { false }
    }

    private var panels: [NSPanel] = []
    private var screenFrames: [CGRect] = []
    private var text = ""
    private let onStop: () -> Void

    init(onStop: @escaping () -> Void) {
        self.onStop = onStop
    }

    /// Displays a person can look at: never a lane's virtual display.
    static func realScreens() -> [NSScreen] {
        NSScreen.screens.filter { screen in
            guard let number = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber else { return false }
            return !VirtualDisplayIdentity.isADEDisplay(number.uint32Value)
        }
    }

    /// Shows or updates the notice. False when no display can carry it.
    @discardableResult
    func show(_ message: String) -> Bool {
        let screens = Self.realScreens()
        let frames = screens.map(\.frame)
        if message != text || frames != screenFrames || panels.isEmpty {
            close()
            text = message
            screenFrames = frames
            panels = screens.map { makePanel(on: $0, message: message) }
        }
        for panel in panels { panel.orderFrontRegardless() }
        return isShowing
    }

    var isShowing: Bool { !panels.isEmpty && panels.allSatisfy(\.isVisible) }

    func close() {
        for panel in panels { panel.close() }
        panels = []
    }

    @objc private func stopPressed() { onStop() }

    private func makePanel(on screen: NSScreen, message: String) -> NSPanel {
        let dot = NSTextField(labelWithString: "●")
        dot.textColor = .systemRed
        dot.setAccessibilityElement(false)
        let label = NSTextField(labelWithString: message)
        label.font = .systemFont(ofSize: NSFont.systemFontSize, weight: .medium)
        label.lineBreakMode = .byTruncatingTail
        label.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        let stop = NSButton(title: "Stop sharing", target: self, action: #selector(stopPressed))
        stop.bezelStyle = .rounded
        stop.setContentCompressionResistancePriority(.required, for: .horizontal)

        let row = NSStackView(views: [dot, label, stop])
        row.orientation = .horizontal
        row.spacing = 8
        row.edgeInsets = NSEdgeInsets(top: 8, left: 14, bottom: 8, right: 10)

        let size = NSSize(
            width: min(row.fittingSize.width, screen.visibleFrame.width * 0.8),
            height: max(40, row.fittingSize.height)
        )
        let background = NSVisualEffectView(frame: NSRect(origin: .zero, size: size))
        background.material = .hudWindow
        background.state = .active
        background.wantsLayer = true
        background.layer?.cornerRadius = 12
        background.layer?.masksToBounds = true
        row.frame = background.bounds
        row.autoresizingMask = [.width, .height]
        background.addSubview(row)

        let origin = NSPoint(
            x: screen.visibleFrame.midX - size.width / 2,
            y: screen.visibleFrame.maxY - size.height - 8
        )
        let panel = NoticePanel(
            contentRect: NSRect(origin: origin, size: size),
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        panel.title = "DAEX screen sharing"
        panel.contentView = background
        panel.isReleasedWhenClosed = false
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.hidesOnDeactivate = false
        panel.isMovableByWindowBackground = true
        panel.level = .statusBar
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
        return panel
    }
}
