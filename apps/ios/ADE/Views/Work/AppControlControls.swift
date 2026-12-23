import SwiftUI

// What the App Control viewer offers beyond taps, scrolls and typing, and the
// host replies those offers read. Every one of them is feature-detected: an
// older host leaves the subscribe reply's `control` out and registers none of
// the commands, and the viewer simply does not show them.

// MARK: - Host replies

/// What this host's `appControl.input` takes beyond tap, scroll, text and the
/// eight plain keys. Sent in the subscribe reply; nil from an older host.
struct AppControlControlCapabilities: Codable, Equatable {
  var kinds: [String]
  /// Host key names, plain or in a shortcut.
  var keys: [String]
  var modifiers: [String]
  /// Characters a shortcut may end in.
  var chordCharacters: String
  var maxDragPoints: Int

  func supports(_ kind: String) -> Bool { kinds.contains(kind) }

  /// What live input takes, on every host that has it.
  static let live = AppControlControlCapabilities(
    kinds: ["tap", "doubleTap", "secondaryTap", "drag", "scroll", "text", "key"],
    keys: ["Enter", "Tab", "Backspace", "Escape", "ArrowLeft", "ArrowUp", "ArrowRight", "ArrowDown",
           "Delete", "Home", "End", "PageUp", "PageDown", "Space"],
    modifiers: ["Meta", "Control", "Alt", "Shift"],
    chordCharacters: "abcdefghijklmnopqrstuvwxyz0123456789[]\\-=,./;'`",
    maxDragPoints: 64
  )
}

/// One window of the watched app.
struct AppControlSyncWindow: Codable, Equatable, Identifiable {
  var id: String
  var title: String?
  var active: Bool
}

/// The `appControl.windows` and `appControl.switchWindow` reply.
struct AppControlWindowsResult: Codable, Equatable {
  var sessionId: String
  var activeTargetId: String?
  var windows: [AppControlSyncWindow]
  /// Nil from an older host, which then gets no size menu.
  var pageSize: AppControlPageSize?
}

/// Whether the watched window's page takes a size, and the one in effect. The
/// host holds it, so a viewer opened later still offers "Original size".
struct AppControlPageSize: Codable, Equatable {
  var supported: Bool
  var resized: Bool
  var width: Int?
  var height: Int?
}

/// The `appControl.resizeWindow` reply.
struct AppControlResizeWindowResult: Codable, Equatable {
  var ok: Bool
  var width: Int?
  var height: Int?
  /// True while a size is set that "Original size" can undo.
  var resized: Bool
}

/// The `appControl.logs` reply: the app's recent console lines and failed
/// requests, newest last. Request URLs arrive without their query.
struct AppControlLogsResult: Codable, Equatable {
  struct ConsoleLine: Codable, Equatable {
    var level: String
    var message: String
    var source: String?
    var timestamp: String
  }

  struct FailedRequest: Codable, Equatable {
    var url: String
    var method: String?
    var statusCode: Int?
    var error: String?
    var durationMs: Double?
    var endedAt: String
  }

  var capturedAt: String
  var pendingRequestCount: Int
  var console: [ConsoleLine]
  var network: [FailedRequest]
}

// MARK: - Shortcuts

/// A key from the viewer's Shortcuts menu. `primary` is the computer's own
/// command key: Meta (⌘) on a Mac, Control on Windows and Linux.
struct AppControlShortcut: Identifiable, Equatable {
  enum Hold: Equatable {
    case none
    case primary
    case primaryShift
    case shift
  }

  let id: String
  let title: String
  let symbol: String
  /// Host key name or chord character.
  let key: String
  let hold: Hold

  func modifiers(primary: String) -> [String] {
    switch hold {
    case .none: return []
    case .primary: return [primary]
    case .primaryShift: return [primary, "Shift"]
    case .shift: return ["Shift"]
    }
  }

  /// "⌘C" on a Mac, "Ctrl+C" elsewhere, for the menu row's second line.
  func keyLabel(primaryIsCommand: Bool) -> String {
    let name: String = {
      switch key {
      case "Escape": return "Esc"
      case "PageUp": return "Page Up"
      case "PageDown": return "Page Down"
      default: return key.count == 1 ? key.uppercased() : key
      }
    }()
    switch hold {
    case .none: return name
    case .shift: return primaryIsCommand ? "⇧\(name)" : "Shift+\(name)"
    case .primary: return primaryIsCommand ? "⌘\(name)" : "Ctrl+\(name)"
    case .primaryShift: return primaryIsCommand ? "⇧⌘\(name)" : "Ctrl+Shift+\(name)"
    }
  }

  /// Editing. These reach the page itself; a shortcut that only the app's own
  /// menu bar handles (⌘N, ⌘Q, ⌘W) does not reach an Electron app this way.
  static let editing: [AppControlShortcut] = [
    AppControlShortcut(id: "selectAll", title: "Select all", symbol: "selection.pin.in.out", key: "a", hold: .primary),
    AppControlShortcut(id: "copy", title: "Copy", symbol: "doc.on.doc", key: "c", hold: .primary),
    AppControlShortcut(id: "cut", title: "Cut", symbol: "scissors", key: "x", hold: .primary),
    AppControlShortcut(id: "paste", title: "Paste", symbol: "doc.on.clipboard", key: "v", hold: .primary),
    AppControlShortcut(id: "undo", title: "Undo", symbol: "arrow.uturn.backward", key: "z", hold: .primary),
    AppControlShortcut(id: "redo", title: "Redo", symbol: "arrow.uturn.forward", key: "z", hold: .primaryShift),
    AppControlShortcut(id: "find", title: "Find", symbol: "magnifyingglass", key: "f", hold: .primary),
    AppControlShortcut(id: "save", title: "Save", symbol: "square.and.arrow.down", key: "s", hold: .primary),
  ]

  /// Keys the phone's keyboard lacks.
  static let keys: [AppControlShortcut] = [
    AppControlShortcut(id: "tab", title: "Tab", symbol: "arrow.right.to.line", key: "Tab", hold: .none),
    AppControlShortcut(id: "shiftTab", title: "Back tab", symbol: "arrow.left.to.line", key: "Tab", hold: .shift),
    AppControlShortcut(id: "delete", title: "Delete forward", symbol: "delete.right", key: "Delete", hold: .none),
    AppControlShortcut(id: "home", title: "Home", symbol: "arrow.up.to.line", key: "Home", hold: .none),
    AppControlShortcut(id: "end", title: "End", symbol: "arrow.down.to.line", key: "End", hold: .none),
    AppControlShortcut(id: "pageUp", title: "Page up", symbol: "chevron.up.2", key: "PageUp", hold: .none),
    AppControlShortcut(id: "pageDown", title: "Page down", symbol: "chevron.down.2", key: "PageDown", hold: .none),
  ]

  /// Arrow keys, for a list or an editor the phone's keyboard cannot reach.
  static let arrows: [AppControlShortcut] = [
    AppControlShortcut(id: "up", title: "Up", symbol: "arrow.up", key: "ArrowUp", hold: .none),
    AppControlShortcut(id: "down", title: "Down", symbol: "arrow.down", key: "ArrowDown", hold: .none),
    AppControlShortcut(id: "left", title: "Left", symbol: "arrow.left", key: "ArrowLeft", hold: .none),
    AppControlShortcut(id: "right", title: "Right", symbol: "arrow.right", key: "ArrowRight", hold: .none),
  ]

  /// Whether this host presses it: an older one only the first eight keys, plain.
  func available(with capabilities: AppControlControlCapabilities?) -> Bool {
    guard let capabilities else { return hold == .none && AppControlKeys.basic.contains(key) }
    if key.count == 1 { return hold != .none && capabilities.chordCharacters.contains(key) }
    return capabilities.keys.contains(key)
  }
}

// MARK: - Page sizes

/// Sizes for checking the app's layout at a phone, tablet or laptop width. The
/// page lays out at the size; the app's window on the computer stays as it is.
/// "Original size" puts the page back.
struct AppControlSizePreset: Identifiable, Equatable {
  let id: String
  let title: String
  let symbol: String
  let size: CGSize

  var detail: String { "\(Int(size.width)) × \(Int(size.height))" }

  static let all: [AppControlSizePreset] = [
    AppControlSizePreset(id: "phone", title: "Phone", symbol: "iphone", size: CGSize(width: 400, height: 860)),
    AppControlSizePreset(id: "tablet", title: "Tablet", symbol: "ipad", size: CGSize(width: 834, height: 1_112)),
    AppControlSizePreset(id: "laptop", title: "Laptop", symbol: "laptopcomputer", size: CGSize(width: 1_280, height: 800)),
    AppControlSizePreset(id: "desktop", title: "Desktop", symbol: "display", size: CGSize(width: 1_440, height: 900)),
  ]
}

/// The More menu's page sizes. Shown only where the host says the app takes one.
struct AppControlSizeMenu: View {
  let resized: Bool
  /// A preset, or nil for the page's own size.
  let pick: (AppControlSizePreset?) -> Void

  var body: some View {
    ADEMenu {
      ForEach(AppControlSizePreset.all) { preset in
        Button { pick(preset) } label: {
          Label(preset.title, systemImage: preset.symbol)
          Text(preset.detail)
        }
      }
      if resized {
        Button("Original size", systemImage: "arrow.uturn.backward") { pick(nil) }
      }
    } label: {
      Label("Page size", systemImage: "arrow.up.left.and.arrow.down.right")
    }
  }
}

/// The computer's command key for shortcuts: ⌘ on a Mac, Control elsewhere.
/// Unknown (an older host or no status yet) reads as a Mac, which DAEX
/// desktops mostly are.
func appControlPrimaryModifier(platform: String?) -> String {
  guard let platform = platform?.lowercased(), !platform.isEmpty else { return "Meta" }
  return platform == "darwin" ? "Meta" : "Control"
}

// MARK: - Trail

/// The drag the finger is drawing, before it is sent: a line from where the
/// hold armed to the finger, and a ring where it will let go. Drawn on the
/// stage, never on the app.
struct AppControlDragTrail: View {
  let points: [CGPoint]

  var body: some View {
    ZStack {
      Path { path in
        guard let first = points.first else { return }
        path.move(to: first)
        for point in points.dropFirst() { path.addLine(to: point) }
      }
      .stroke(ADEColor.warning, style: StrokeStyle(lineWidth: 3, lineCap: .round, lineJoin: .round))
      .shadow(color: .black.opacity(0.4), radius: 2)
      if let first = points.first {
        Circle()
          .fill(ADEColor.warning)
          .frame(width: 10, height: 10)
          .position(first)
      }
      if let last = points.last {
        Circle()
          .strokeBorder(ADEColor.warning, lineWidth: 2.5)
          .background(Circle().fill(Color.black.opacity(0.25)))
          .frame(width: 30, height: 30)
          .position(last)
      }
    }
    .allowsHitTesting(false)
    .accessibilityHidden(true)
  }
}

/// The ring a held finger fills before it arms a right-click or a drag.
struct AppControlHoldMark: View {
  let armed: Bool

  var body: some View {
    Circle()
      .strokeBorder(armed ? ADEColor.warning : Color.white.opacity(0.85), lineWidth: armed ? 3 : 1.5)
      .background(Circle().fill((armed ? ADEColor.warning : Color.white).opacity(0.18)))
      .frame(width: armed ? 46 : 34, height: armed ? 46 : 34)
      .allowsHitTesting(false)
      .accessibilityHidden(true)
  }
}

/// Editing shortcuts and device keys offered by the connected host.
struct AppControlShortcutsMenu: View {
  let control: AppControlInputController
  let primaryModifier: String
  let capabilities: AppControlControlCapabilities?

  var body: some View {
    ADEMenu {
      Section {
        ForEach(AppControlShortcut.editing) { shortcutRow($0) }
      }
      Section {
        ForEach(AppControlShortcut.keys) { shortcutRow($0) }
      }
      Section {
        ForEach(AppControlShortcut.arrows) { shortcutRow($0) }
      }
    } label: {
      Label("Shortcuts", systemImage: "command")
    }
    .menuOrder(.fixed)
  }

  private func shortcutRow(_ shortcut: AppControlShortcut) -> some View {
    Button {
      control.press(shortcut, primary: primaryModifier)
    } label: {
      Label(shortcut.title, systemImage: shortcut.symbol)
      Text(shortcut.keyLabel(primaryIsCommand: primaryModifier == "Meta"))
    }
    .disabled(!shortcut.available(with: capabilities))
  }
}
