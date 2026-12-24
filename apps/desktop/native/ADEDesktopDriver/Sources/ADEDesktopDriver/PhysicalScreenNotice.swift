/// The sharing notice: a visible native menu bar item (`NSStatusItem`) for as
/// long as this Mac's own screen is shared, with a menu showing the current
/// sharing status and the "Stop sharing" action.
///
/// It is not optional and never uses a floating overlay window that could
/// intercept clicks over the workspace. The mode refuses to share when the
/// status item cannot be shown, and ends the session if it disappears.

import AppKit
import Foundation

final class PhysicalScreenNotice: NSObject, NSMenuDelegate {
    private(set) var menuOpen = false

    func menuWillOpen(_ menu: NSMenu) { menuOpen = true }
    func menuDidClose(_ menu: NSMenu) { menuOpen = false }

    private static let maxMenuStatusLength = 120

    private var statusItem: NSStatusItem?
    private var menu: NSMenu?
    private var statusMenuItem: NSMenuItem?
    private var stopMenuItem: NSMenuItem?
    private var text = ""
    private let onStop: () -> Void

    init(onStop: @escaping () -> Void) {
        self.onStop = onStop
    }

    deinit {
        if Thread.isMainThread { close() }
    }

    /// Displays a person can look at: never a lane's virtual display.
    static func realScreens(fitted: CGDirectDisplayID? = nil) -> [NSScreen] {
        NSScreen.screens.filter { screen in
            guard let number = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber else { return false }
            return number.uint32Value == fitted || !VirtualDisplayIdentity.isADEDisplay(number.uint32Value)
        }
    }

    /// Shows or updates the native menu bar notice. Fails closed (returns false)
    /// when no real display or visible status item is available.
    @discardableResult
    func show(_ message: String, fit: PhysicalScreenFit.Route? = nil) -> Bool {
        if let fit, !fit.valid || !PhysicalScreenFit.screenPresent(fit.source) {
            close()
            return false
        }
        guard !Self.realScreens(fitted: fit?.source).isEmpty,
              NSStatusBar.system.thickness > 0
        else {
            close()
            return false
        }
        if statusItem == nil {
            guard installStatusItem(message: message) else {
                close()
                return false
            }
        } else {
            updateStatusItem(message: message)
        }
        guard isShowing else {
            close()
            return false
        }
        return true
    }

    var isShowing: Bool {
        guard NSStatusBar.system.thickness > 0,
              let item = statusItem,
              item.isVisible,
              let button = item.button,
              !button.isHidden,
              button.alphaValue > 0,
              button.window != nil,
              let menu,
              item.menu === menu,
              let stopMenuItem,
              stopMenuItem.menu === menu,
              stopMenuItem.isEnabled,
              stopMenuItem.target === self
        else { return false }
        return true
    }

    func close() {
        if let statusItem {
            statusItem.menu = nil
            NSStatusBar.system.removeStatusItem(statusItem)
        }
        statusItem = nil
        menuOpen = false
        menu = nil
        statusMenuItem = nil
        stopMenuItem = nil
        text = ""
    }

    @objc private func stopPressed() { onStop() }

    private func installStatusItem(message: String) -> Bool {
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        // Not removable by Cmd-drag; sharing ends if the indicator goes away.
        item.behavior = []
        item.autosaveName = nil
        item.isVisible = true

        guard let button = item.button else {
            NSStatusBar.system.removeStatusItem(item)
            return false
        }

        button.image = Self.makeStatusImage()
        button.imagePosition = .imageLeading
        button.title = "DAEX"
        button.toolTip = message
        button.setAccessibilityLabel(message)

        let menu = NSMenu(title: "DAEX screen sharing")
        menu.autoenablesItems = false
        menu.delegate = self

        let statusRow = NSMenuItem(title: Self.menuStatusTitle(message), action: nil, keyEquivalent: "")
        statusRow.isEnabled = false
        menu.addItem(statusRow)
        menu.addItem(.separator())

        let stopRow = NSMenuItem(title: "Stop sharing", action: #selector(stopPressed), keyEquivalent: "")
        stopRow.target = self
        stopRow.isEnabled = true
        menu.addItem(stopRow)

        item.menu = menu
        button.layoutSubtreeIfNeeded()
        button.window?.layoutIfNeeded()

        self.statusItem = item
        self.menu = menu
        self.statusMenuItem = statusRow
        self.stopMenuItem = stopRow
        self.text = message
        return true
    }

    private func updateStatusItem(message: String) {
        let menuTitle = Self.menuStatusTitle(message)
        guard message != text || statusMenuItem?.title != menuTitle else { return }
        text = message
        statusMenuItem?.title = menuTitle
        statusItem?.button?.toolTip = message
        statusItem?.button?.setAccessibilityLabel(message)
    }

    private static func menuStatusTitle(_ message: String) -> String {
        guard message.count > maxMenuStatusLength else { return message }
        return String(message.prefix(maxMenuStatusLength - 1)) + "…"
    }

    private static func makeStatusImage() -> NSImage {
        if let symbol = NSImage(systemSymbolName: "record.circle.fill", accessibilityDescription: "DAEX screen sharing") {
            let config = NSImage.SymbolConfiguration(pointSize: 12, weight: .semibold)
                .applying(NSImage.SymbolConfiguration(hierarchicalColor: .systemRed))
            if let configured = symbol.withSymbolConfiguration(config) {
                configured.isTemplate = false
                return configured
            }
        }
        let image = NSImage(size: NSSize(width: 12, height: 12), flipped: false) { rect in
            NSColor.systemRed.setFill()
            NSBezierPath(ovalIn: rect.insetBy(dx: 2, dy: 2)).fill()
            return true
        }
        image.isTemplate = false
        return image
    }
}
