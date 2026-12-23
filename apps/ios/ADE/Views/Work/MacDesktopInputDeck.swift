import SwiftUI
import UIKit

// MARK: - The control deck

/// The control deck under (or beside) the picture.
///
/// One quiet graphite panel. Touch mode stays minimal (or zero-dock on Duo
/// where the right rail hosts mode/keyboard/shortcuts). Trackpad mode keeps
/// the pad tall and places only essential controls inline, with a dedicated
/// Shortcuts & Keys sheet for everything else so no button is ever clipped.
struct MacDesktopInputDeck: View {
  @ObservedObject var input: MacDesktopTakeoverInput
  let family: MacDesktopHostFamily
  @Binding var inputMode: MacDesktopInputMode
  @Binding var speed: MacDesktopPointerSpeed
  @Binding var keyboardOn: Bool
  var compact: Bool
  var isTouchBar: Bool = false
  var trailing: Bool
  var laptopSplit: Bool = false
  var bookFold: Bool = false
  /// True when the Duo right action rail already hosts Keyboard and Hide.
  var railHandlesChrome: Bool = false
  /// Extra trailing safe-area clearance (only when no outer vertical rail owns it).
  var trailingContentInset: CGFloat = 0
  /// Optional compact header placed at the top of the laptop split's right column
  /// so the trackpad on the left spans 100% of the bottom half height.
  var laptopRightHeader: AnyView? = nil
  var onOpenShortcuts: () -> Void
  var onSendText: () -> Void
  var onHide: (() -> Void)?

  private var sideInset: CGFloat { trailing ? 8 : MacDesktopDeckStyle.inset }
  private var trailingEdgePadding: CGFloat {
    trailing ? max(sideInset, trailingContentInset) : sideInset
  }

  var body: some View {
    GeometryReader { proxy in
      Group {
        if isTouchBar {
          touchDockBody(size: proxy.size)
        } else if laptopSplit && !compact && proxy.size.width >= 460 {
          laptopSplitBody(size: proxy.size)
        } else if trailing {
          trailingColumnBody(size: proxy.size)
        } else {
          bottomDeckBody(size: proxy.size)
        }
      }
      .frame(width: proxy.size.width, height: proxy.size.height, alignment: .top)
    }
    .background(MacDesktopDeckStyle.panel)
    .overlay(alignment: trailing ? .leading : .top) {
      Rectangle()
        .fill(Color.white.opacity(0.08))
        .frame(width: trailing ? 0.5 : nil, height: trailing ? nil : 0.5)
    }
  }

  // MARK: - Slim flat Touch bar (non-Duo portrait/landscape)

  private func touchDockBody(size: CGSize) -> some View {
    HStack(spacing: 8) {
      labeledModePicker(compact: size.width < 360)
      Spacer(minLength: 4)
      if size.width >= 560 {
        HStack(spacing: 6) {
          ForEach(Array(family.modifiers.prefix(2)), id: \.self) { modifier in
            MacDesktopModifierToggle(
              label: family.label(modifier),
              name: family.accessibilityName(modifier),
              on: input.latched.contains(modifier)
            ) { input.toggle(modifier) }
          }
          MacDesktopKeyButton(key: .escape, action: { input.key("escape") }, repeatAction: {})
          MacDesktopKeyButton(key: family == .mac ? .returnKey : .enter, action: { input.key("return") }, repeatAction: {})
        }
      }
      moreShortcutsButton(showTitle: size.width >= 330, title: "Shortcuts", expands: false)
      if !railHandlesChrome {
        keyboardButton
        if let onHide { hideDeckButton(onHide) }
      }
    }
    .padding(.horizontal, MacDesktopDeckStyle.inset)
    .frame(width: size.width, height: size.height, alignment: .center)
  }

  // MARK: - Portrait / bottom layout (Trackpad or Keyboard-up or Laptop Touch)

  private func bottomDeckBody(size: CGSize) -> some View {
    let innerWidth = max(0, size.width - MacDesktopDeckStyle.inset * 2)
    let inlineSpeed = !railHandlesChrome && inputMode == .trackpad && !compact && innerWidth >= 326
    return VStack(spacing: MacDesktopDeckStyle.rowGap) {
      if !railHandlesChrome {
        toolbar(
          availableWidth: innerWidth,
          includeHide: onHide != nil,
          includeKeyboard: true,
          inlineSpeed: inlineSpeed
        )
        .padding(.horizontal, MacDesktopDeckStyle.inset)
      }

      if !compact {
        MacDesktopTrackpadPad(
          input: input,
          glow: input.glow,
          cornerSpeed: inlineSpeed ? nil : $speed
        )
        .frame(maxHeight: .infinity)
        .padding(.horizontal, MacDesktopDeckStyle.inset)
      }

      if laptopSplit && compact && size.height >= 200 {
        adaptiveWrappedPanel(
          columns: size.width >= 520 ? 8 : 4,
          shortcutColumns: size.width >= 520 ? 4 : 2,
          showAllKeys: true
        )
        .padding(.horizontal, MacDesktopDeckStyle.inset)
      } else if keyboardOn {
        keysScrollStrip
      } else {
        fittedKeysRow(width: innerWidth)
          .padding(.horizontal, MacDesktopDeckStyle.inset)
        fittedShortcutsStrip(width: innerWidth)
          .padding(.horizontal, MacDesktopDeckStyle.inset)
      }
    }
    .padding(.vertical, MacDesktopDeckStyle.verticalPadding)
  }

  // MARK: - Landscape / Book trailing column (Tall Trackpad + tight aligned footer)

  private func trailingColumnBody(size: CGSize) -> some View {
    let contentWidth = max(0, size.width - sideInset - trailingEdgePadding)
    let showSpeedInline = !railHandlesChrome && inputMode == .trackpad && !compact && contentWidth >= 304
    let isShort = size.height < 430
    let fitsSecondKeyRow = size.height >= 540
    let fitsTwoShortcutRows = size.height >= 450
    return VStack(spacing: isShort ? 6 : MacDesktopDeckStyle.rowGap) {
      if !railHandlesChrome {
        toolbar(
          availableWidth: contentWidth,
          includeHide: onHide != nil,
          includeKeyboard: true,
          inlineSpeed: showSpeedInline
        )
      }

      if !compact {
        MacDesktopTrackpadPad(
          input: input,
          glow: input.glow,
          cornerSpeed: showSpeedInline ? nil : $speed
        )
        .frame(minHeight: isShort ? 156 : 220, maxHeight: .infinity)
      }

      if compact {
        adaptiveWrappedPanel(columns: 4, shortcutColumns: contentWidth >= 210 ? 2 : 1, showAllKeys: true)
      } else {
        VStack(spacing: 6) {
          modifiersRow
          if !isShort {
            essentialKeysBlock(twoRows: fitsSecondKeyRow)
          }
          compactShortcutsBlock(twoRows: fitsTwoShortcutRows, width: contentWidth)
        }
      }
    }
    .padding(.leading, sideInset)
    .padding(.trailing, trailingEdgePadding)
    .padding(.vertical, isShort ? 6 : MacDesktopDeckStyle.verticalPadding)
  }

  // MARK: - Laptop fold split (Full-height Trackpad left ~58%, controls + keys right ~42%)

  private func laptopSplitBody(size: CGSize) -> some View {
    let controlsHeight = size.height
    // Grow the four shortcut rows together when the full laptop deck fits.
    let shortcutHeight = min(44, MacDesktopDeckStyle.control + max(0, controlsHeight - 462) / 4)
    let leftWidth = (size.width * 0.58).rounded()
    let rightWidth = max(0, size.width - leftWidth - 1)
    let rightInnerWidth = max(0, rightWidth - 20)
    return HStack(spacing: 0) {
      // Full-height trackpad on the left — zero top chrome stealing its height.
      MacDesktopTrackpadPad(
        input: input,
        glow: input.glow,
        cornerSpeed: $speed
      )
      .frame(maxWidth: .infinity, maxHeight: .infinity)
      .padding(10)
      .frame(width: leftWidth, height: size.height)

      Rectangle()
        .fill(Color.white.opacity(0.08))
        .frame(width: 0.5)

      VStack(spacing: controlsHeight >= 420 ? 12 : 8) {
        if let laptopRightHeader {
          laptopRightHeader
        }
        HStack(spacing: 6) {
          labeledModePicker(compact: rightInnerWidth < 250)
          Spacer(minLength: 4)
          keyboardButton
        }
        .frame(height: MacDesktopDeckStyle.control)

        Spacer(minLength: 0)
        modifiersRow
        essentialKeysBlock(twoRows: controlsHeight >= 280)
        Spacer(minLength: 0)
        compactShortcutsBlock(
          twoRows: controlsHeight >= 250, width: rightInnerWidth,
          extraRows: controlsHeight >= 420 ? 2 : (controlsHeight >= 365 ? 1 : 0),
          rowHeight: shortcutHeight
        )
      }
      .environment(\.desktopKeyHeight, controlsHeight >= 435 ? 48 : 34)
      .padding(10)
      .frame(width: rightWidth, height: size.height)
    }
  }

  // MARK: - Toolbar (always-labeled Touch | Trackpad)

  private func toolbar(
    availableWidth: CGFloat,
    includeHide: Bool,
    includeKeyboard: Bool,
    inlineSpeed: Bool
  ) -> some View {
    HStack(spacing: 6) {
      labeledModePicker(compact: availableWidth < 275)
      if inlineSpeed {
        MacDesktopSpeedMenu(speed: $speed, showTitle: availableWidth >= 248, compactCorner: false)
      }
      Spacer(minLength: 2)
      if includeKeyboard { keyboardButton }
      if includeHide, let onHide { hideDeckButton(onHide) }
    }
    .frame(height: MacDesktopDeckStyle.control)
  }

  private func labeledModePicker(compact: Bool) -> some View {
    HStack(spacing: 2) {
      modeSegment(.touch, systemImage: compact ? nil : "hand.point.up.left", title: "Touch", compact: compact)
      modeSegment(.trackpad, systemImage: compact ? nil : "rectangle.and.hand.point.up.left", title: "Trackpad", compact: compact)
    }
    .padding(2)
    .background(Color.white.opacity(0.09), in: Capsule())
  }

  private func modeSegment(
    _ mode: MacDesktopInputMode,
    systemImage: String?,
    title: String,
    compact: Bool
  ) -> some View {
    let selected = inputMode == mode
    return Button {
      guard !selected else { return }
      ADEHaptics.light()
      withAnimation(.spring(response: 0.28, dampingFraction: 0.88)) {
        inputMode = mode
      }
    } label: {
      HStack(spacing: 4) {
        if let systemImage {
          Image(systemName: systemImage).font(.system(size: 11, weight: .semibold))
        }
        Text(title).font(.system(size: compact ? 11.5 : 12, weight: .semibold)).lineLimit(1)
      }
      .fixedSize()
      .foregroundStyle(selected ? Color.black : Color.white.opacity(0.76))
      .padding(.horizontal, compact ? 9 : 10)
      .frame(height: MacDesktopDeckStyle.control - 4)
      .background(selected ? Color.white.opacity(0.94) : Color.clear, in: Capsule())
    }
    .buttonStyle(.plain)
    .accessibilityLabel(title)
    .accessibilityAddTraits(selected ? .isSelected : [])
    .accessibilityIdentifier("MacDesktopDeck.Mode.\(mode.rawValue)")
  }

  private var keyboardButton: some View {
    MacDesktopDeckIconButton(
      systemImage: keyboardOn ? "keyboard.chevron.compact.down" : "keyboard",
      on: keyboardOn
    ) { keyboardOn.toggle() }
    .accessibilityLabel(keyboardOn ? "Hide keyboard" : "Show keyboard")
    .accessibilityIdentifier("MacDesktopDeck.Keyboard")
  }

  private func hideDeckButton(_ action: @escaping () -> Void) -> some View {
    MacDesktopDeckIconButton(systemImage: trailing ? "chevron.right" : "chevron.down", on: false) {
      keyboardOn = false
      action()
    }
    .accessibilityLabel("Hide controls")
    .accessibilityIdentifier("MacDesktopDeck.Hide")
  }

  // MARK: - Essential keys & focused shortcuts (zero cutoffs, zero orphans)

  private var modifiersRow: some View {
    HStack(spacing: 6) {
      ForEach(family.modifiers, id: \.self) { modifier in
        MacDesktopModifierToggle(
          label: family.label(modifier),
          name: family.accessibilityName(modifier),
          on: input.latched.contains(modifier),
          expands: true
        ) { input.toggle(modifier) }
      }
    }
  }

  @ViewBuilder
  private func essentialKeysBlock(twoRows: Bool) -> some View {
    let deleteKey: MacDesktopDeckKey = family == .mac ? .delete : .backspace
    let enterKey: MacDesktopDeckKey = family == .mac ? .returnKey : .enter
    if twoRows {
      VStack(spacing: 6) {
        HStack(spacing: 6) {
          ForEach([MacDesktopDeckKey.escape, .tab, .left, .up]) { key in
            MacDesktopKeyButton(key: key, expands: true, action: { input.key(key.key) }, repeatAction: { input.repeatKey(key.key) })
          }
        }
        HStack(spacing: 6) {
          ForEach([MacDesktopDeckKey.down, .right, deleteKey, enterKey]) { key in
            MacDesktopKeyButton(key: key, expands: true, action: { input.key(key.key) }, repeatAction: { input.repeatKey(key.key) })
          }
        }
      }
    } else {
      HStack(spacing: 6) {
        ForEach([MacDesktopDeckKey.escape, .tab, deleteKey, enterKey]) { key in
          MacDesktopKeyButton(key: key, expands: true, action: { input.key(key.key) }, repeatAction: { input.repeatKey(key.key) })
        }
      }
    }
  }

  private var primaryShortcuts: (copy: MacDesktopShortcut, paste: MacDesktopShortcut) {
    let all = MacDesktopShortcut.list(for: family)
    return (all[0], all[1])
  }

  @ViewBuilder
  private func compactShortcutsBlock(
    twoRows: Bool, width: CGFloat, extraRows: Int = 0, rowHeight: CGFloat = MacDesktopDeckStyle.control
  ) -> some View {
    let pair = primaryShortcuts
    if twoRows {
      VStack(spacing: 6) {
        HStack(spacing: 6) {
          MacDesktopDeckChip(systemImage: pair.copy.symbol, title: pair.copy.title, expands: true, rowHeight: rowHeight) { input.shortcut(pair.copy) }
          MacDesktopDeckChip(systemImage: pair.paste.symbol, title: pair.paste.title, expands: true, rowHeight: rowHeight) { input.shortcut(pair.paste) }
        }
        if extraRows > 0 {
          let shortcuts = MacDesktopShortcut.list(for: family).dropFirst(2).prefix(2 * extraRows)
          LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 6), count: 2), spacing: 6) {
            ForEach(shortcuts) { shortcut in
              MacDesktopDeckChip(systemImage: shortcut.symbol, title: shortcut.title, expands: true, rowHeight: rowHeight) {
                input.shortcut(shortcut)
              }
            }
          }
        }
        HStack(spacing: 6) {
          MacDesktopDeckChip(systemImage: "text.bubble", title: "Send text", expands: true, rowHeight: rowHeight, action: onSendText)
          moreShortcutsButton(showTitle: true, title: "More…", expands: true, rowHeight: rowHeight)
        }
      }
    } else {
      let tight = width < 245
      HStack(spacing: 6) {
        MacDesktopDeckChip(systemImage: pair.copy.symbol, title: pair.copy.title, compact: tight, expands: true) { input.shortcut(pair.copy) }
        MacDesktopDeckChip(systemImage: pair.paste.symbol, title: pair.paste.title, compact: tight, expands: true) { input.shortcut(pair.paste) }
        moreShortcutsButton(showTitle: true, title: "More", compact: tight, expands: true)
      }
    }
  }

  private func fittedShortcutsStrip(width: CGFloat) -> some View {
    let pair = primaryShortcuts
    let tight = width < 330
    return HStack(spacing: 6) {
      MacDesktopDeckChip(systemImage: pair.copy.symbol, title: pair.copy.title, compact: tight, expands: true) { input.shortcut(pair.copy) }
      MacDesktopDeckChip(systemImage: pair.paste.symbol, title: pair.paste.title, compact: tight, expands: true) { input.shortcut(pair.paste) }
      MacDesktopDeckChip(systemImage: "text.bubble", title: tight ? "Text" : "Send text", compact: tight, expands: true, action: onSendText)
      moreShortcutsButton(showTitle: true, title: "More", compact: tight, expands: true)
    }
    .frame(height: MacDesktopDeckStyle.control)
  }

  private func fittedKeysRow(width: CGFloat) -> some View {
    let deleteKey: MacDesktopDeckKey = family == .mac ? .delete : .backspace
    let enterKey: MacDesktopDeckKey = family == .mac ? .returnKey : .enter
    let slotWidth: CGFloat = family == .mac ? 40 : 46
    let totalSlots = max(family.modifiers.count + 2, Int(((width - 9) + 6) / slotWidth))
    let keySlots = max(2, totalSlots - family.modifiers.count)
    let visibleKeys: [MacDesktopDeckKey] = {
      if keySlots >= 8 { return [.escape, .tab, .left, .up, .down, .right, deleteKey, enterKey] }
      if keySlots >= 4 { return [.escape, .tab, deleteKey, enterKey] }
      return Array([MacDesktopDeckKey.escape, deleteKey, enterKey].prefix(keySlots))
    }()
    return HStack(spacing: 5) {
      ForEach(family.modifiers, id: \.self) { modifier in
        MacDesktopModifierToggle(
          label: family.label(modifier),
          name: family.accessibilityName(modifier),
          on: input.latched.contains(modifier),
          expands: true
        ) { input.toggle(modifier) }
      }
      Rectangle().fill(Color.white.opacity(0.14)).frame(width: 1, height: 20).padding(.horizontal, 1)
      ForEach(visibleKeys) { key in
        MacDesktopKeyButton(key: key, expands: true, action: { input.key(key.key) }, repeatAction: { input.repeatKey(key.key) })
      }
    }
    .frame(height: 36)
  }

  private var keysScrollStrip: some View {
    ScrollView(.horizontal, showsIndicators: false) {
      HStack(spacing: 6) {
        ForEach(family.modifiers, id: \.self) { modifier in
          MacDesktopModifierToggle(label: family.label(modifier), name: family.accessibilityName(modifier), on: input.latched.contains(modifier)) {
            input.toggle(modifier)
          }
        }
        Rectangle().fill(Color.white.opacity(0.14)).frame(width: 1, height: 20).padding(.horizontal, 4)
        ForEach(family.keys) { key in
          MacDesktopKeyButton(key: key, action: { input.key(key.key) }, repeatAction: { input.repeatKey(key.key) })
        }
      }
      .padding(.vertical, 2)
    }
    .contentMargins(.horizontal, MacDesktopDeckStyle.stripMargin, for: .scrollContent)
    .horizontalEdgeFade(width: 12)
    .frame(height: 38)
  }

  private func adaptiveWrappedPanel(columns: Int, shortcutColumns: Int, showAllKeys: Bool) -> some View {
    let keyGrid = Array(repeating: GridItem(.flexible(), spacing: 6), count: max(1, columns))
    let chipGrid = Array(repeating: GridItem(.flexible(), spacing: 6), count: max(1, shortcutColumns))
    let pair = primaryShortcuts
    return ScrollView(.vertical, showsIndicators: false) {
      VStack(alignment: .leading, spacing: 8) {
        modifiersRow
        if showAllKeys {
          LazyVGrid(columns: keyGrid, spacing: 6) {
            ForEach(family.keys) { key in
              MacDesktopKeyButton(key: key, expands: true, action: { input.key(key.key) }, repeatAction: { input.repeatKey(key.key) })
            }
          }
        }
        LazyVGrid(columns: chipGrid, spacing: 6) {
          MacDesktopDeckChip(systemImage: pair.copy.symbol, title: pair.copy.title, expands: true) { input.shortcut(pair.copy) }
          MacDesktopDeckChip(systemImage: pair.paste.symbol, title: pair.paste.title, expands: true) { input.shortcut(pair.paste) }
          MacDesktopDeckChip(systemImage: "text.bubble", title: "Send text", expands: true, action: onSendText)
          moreShortcutsButton(showTitle: true, title: "More…", expands: true)
        }
      }
      .padding(.bottom, 2)
    }
  }

  private func moreShortcutsButton(
    showTitle: Bool, title: String, compact: Bool = false, expands: Bool,
    rowHeight: CGFloat = MacDesktopDeckStyle.control
  ) -> some View {
    Button { ADEHaptics.light(); onOpenShortcuts() } label: {
      HStack(spacing: compact ? 3 : 5) {
        Image(systemName: "command").font(.system(size: compact ? 10.5 : 11, weight: .semibold))
        if showTitle {
          Text(title).font(.system(size: compact ? 11 : 12, weight: .medium)).lineLimit(1).minimumScaleFactor(0.84)
        }
      }
      .foregroundStyle(.white.opacity(0.9))
      .padding(.horizontal, compact ? 7 : 10)
      .frame(maxWidth: expands ? .infinity : nil, minHeight: rowHeight, maxHeight: rowHeight)
      .background(Color.white.opacity(0.11), in: Capsule())
      .overlay(Capsule().strokeBorder(Color.white.opacity(0.12), lineWidth: 0.5))
    }
    .buttonStyle(.plain)
    .accessibilityLabel("More shortcuts and keys")
    .accessibilityIdentifier("MacDesktopDeck.MoreShortcuts")
  }
}

private extension EnvironmentValues {
  @Entry var desktopKeyHeight: CGFloat = 34
}

private enum MacDesktopDeckStyle {
  static let control: CGFloat = 32
  static let inset: CGFloat = 12
  static let stripMargin: CGFloat = 14
  static let verticalPadding: CGFloat = 8
  static let rowGap: CGFloat = 8
  static let panel = Color(red: 0.075, green: 0.078, blue: 0.086)
  static let pad = Color(red: 0.118, green: 0.122, blue: 0.133)
  static let key = Color.white.opacity(0.085)
  static let keyPressed = Color.white.opacity(0.2)
}

private extension View {
  func horizontalEdgeFade(width: CGFloat) -> some View {
    mask {
      GeometryReader { proxy in
        let fraction = proxy.size.width > 0 ? min(0.18, width / proxy.size.width) : 0
        LinearGradient(
          stops: [
            .init(color: .clear, location: 0),
            .init(color: .black, location: fraction),
            .init(color: .black, location: max(fraction, 1 - fraction)),
            .init(color: .clear, location: 1),
          ],
          startPoint: .leading,
          endPoint: .trailing
        )
      }
    }
  }
}

// MARK: - Dedicated More Shortcuts & Keys sheet

struct MacDesktopShortcutsSheet: View {
  @Environment(\.dismiss) private var dismiss
  let family: MacDesktopHostFamily
  let latched: Set<MacDesktopModifierKey>
  let onToggleModifier: (MacDesktopModifierKey) -> Void
  let onKey: (String) -> Void
  let onRepeatKey: (String) -> Void
  let onShortcut: (MacDesktopShortcut) -> Void
  let onSendText: () -> Void

  private let shortcutColumns = Array(repeating: GridItem(.flexible(), spacing: 8), count: 2)
  private let keyColumns = Array(repeating: GridItem(.flexible(), spacing: 6), count: 4)

  var body: some View {
    NavigationStack {
      ScrollView {
        VStack(alignment: .leading, spacing: 18) {
          VStack(alignment: .leading, spacing: 8) {
            sectionTitle("Shortcuts")
            LazyVGrid(columns: shortcutColumns, spacing: 8) {
              shortcutTile(symbol: "text.bubble", title: "Send text", chord: nil, action: onSendText)
              ForEach(MacDesktopShortcut.list(for: family)) { shortcut in
                shortcutTile(symbol: shortcut.symbol, title: shortcut.title, chord: chordBadge(shortcut)) {
                  onShortcut(shortcut)
                }
              }
            }
          }
          VStack(alignment: .leading, spacing: 8) {
            sectionTitle("Modifiers & Keys")
            HStack(spacing: 6) {
              ForEach(family.modifiers, id: \.self) { modifier in
                MacDesktopModifierToggle(
                  label: family.label(modifier), name: family.accessibilityName(modifier),
                  on: latched.contains(modifier), expands: true
                ) { onToggleModifier(modifier) }
              }
            }
            LazyVGrid(columns: keyColumns, spacing: 6) {
              ForEach(family.keys) { key in
                MacDesktopKeyButton(key: key, expands: true, action: { onKey(key.key) }, repeatAction: { onRepeatKey(key.key) })
              }
            }
          }
        }
        .padding(16)
      }
      .background(MacDesktopDeckStyle.panel.ignoresSafeArea())
      .navigationTitle("Shortcuts & Keys")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
      }
    }
    .preferredColorScheme(.dark)
  }

  private func sectionTitle(_ title: String) -> some View {
    Text(title.uppercased()).font(.caption2.weight(.semibold)).tracking(0.6).foregroundStyle(.white.opacity(0.5))
  }

  private func shortcutTile(symbol: String, title: String, chord: String?, action: @escaping () -> Void) -> some View {
    Button { ADEHaptics.light(); action() } label: {
      HStack(spacing: 8) {
        Image(systemName: symbol).font(.system(size: 13, weight: .semibold)).foregroundStyle(.white.opacity(0.86)).frame(width: 20)
        Text(title).font(.subheadline.weight(.medium)).foregroundStyle(.white.opacity(0.92)).lineLimit(1).minimumScaleFactor(0.85)
        Spacer(minLength: 4)
        if let chord {
          Text(chord).font(.caption2.weight(.semibold)).foregroundStyle(.white.opacity(0.45)).lineLimit(1)
        }
      }
      .padding(.horizontal, 12)
      .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
      .background(Color.white.opacity(0.08), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    }
    .buttonStyle(.plain)
  }

  private func chordBadge(_ shortcut: MacDesktopShortcut) -> String {
    let mods = shortcut.modifiers.compactMap { MacDesktopModifierKey(rawValue: $0) }.map { family.label($0) }
    let keyLabel = shortcut.key == "space" ? "Space" : shortcut.key.uppercased()
    return (mods + [keyLabel]).joined(separator: family == .mac ? "" : "+")
  }
}

// MARK: - The trackpad

private struct MacDesktopTrackpadPad: View {
  @ObservedObject var input: MacDesktopTakeoverInput
  @ObservedObject var glow: MacDesktopTrackpadGlow
  var cornerSpeed: Binding<MacDesktopPointerSpeed>? = nil
  @State private var touched = false
  @State private var leftHeld = false

  var body: some View {
    VStack(spacing: 0) {
      ZStack(alignment: .topTrailing) {
        MacDesktopDotField()
        Canvas { context, _ in
          for point in glow.points {
            let rect = CGRect(x: point.x - 46, y: point.y - 46, width: 92, height: 92)
            context.fill(
              Path(ellipseIn: rect),
              with: .radialGradient(
                Gradient(colors: [Color.white.opacity(0.2), Color.white.opacity(0)]),
                center: point, startRadius: 0, endRadius: 46
              )
            )
          }
        }
        .allowsHitTesting(false)
        if !touched {
          Text("Tap to click · Two fingers scroll or right-click")
            .font(.caption)
            .foregroundStyle(.white.opacity(0.54))
            .multilineTextAlignment(.center)
            .padding(.horizontal, 16)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .allowsHitTesting(false)
            .transition(.opacity)
        }
        MacDesktopTouchSurface(
          onBegan: { samples, time in
            if !touched { withAnimation(.easeOut(duration: 0.2)) { touched = true } }
            input.trackpadBegan(samples, at: time)
          },
          onMoved: { input.trackpadMoved($0, at: $1) },
          onEnded: { input.trackpadEnded($0, at: $1) },
          onCancelled: { input.trackpadCancelled() },
          onModifiers: { input.hardwareModifiers = macDesktopWireModifiers($0) }
        )
        .accessibilityLabel("Trackpad")
        .accessibilityHint("Move one finger to move the pointer. Tap to click.")

        if let cornerSpeed {
          MacDesktopSpeedMenu(speed: cornerSpeed, showTitle: true, compactCorner: true)
            .padding(8)
        }
      }
      .frame(maxWidth: .infinity, maxHeight: .infinity)

      Rectangle().fill(Color.white.opacity(0.07)).frame(height: 0.5)
      HStack(spacing: 0) {
        clickButton(title: "Click", accessibilityTitle: "Click", systemImage: "cursorarrow.click", held: leftHeld)
          .gesture(
            DragGesture(minimumDistance: 0)
              .onChanged { _ in
                guard !leftHeld else { return }
                leftHeld = true
                input.leftButtonDown()
              }
              .onEnded { _ in
                guard leftHeld else { return }
                leftHeld = false
                input.leftButtonUp()
              }
          )
          .accessibilityAddTraits(.isButton)
          .accessibilityAction { input.leftButtonDown(); input.leftButtonUp() }
          .accessibilityHint("Hold it and move the pointer to drag")
        Rectangle().fill(Color.white.opacity(0.07)).frame(width: 0.5)
        clickButton(title: "Double", accessibilityTitle: "Double click", systemImage: "2.circle", held: false)
          .onTapGesture { input.doubleClick() }
          .accessibilityAddTraits(.isButton)
          .accessibilityAction { input.doubleClick() }
        Rectangle().fill(Color.white.opacity(0.07)).frame(width: 0.5)
        clickButton(title: "Right", accessibilityTitle: "Right click", systemImage: "contextualmenu.and.cursorarrow", held: false)
          .onTapGesture { input.rightClick() }
          .accessibilityAddTraits(.isButton)
          .accessibilityAction { input.rightClick() }
      }
      .frame(height: 44)
    }
    .background(MacDesktopDeckStyle.pad)
    .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
    .overlay(
      RoundedRectangle(cornerRadius: 16, style: .continuous)
        .strokeBorder(input.dragging ? ADEColor.warning.opacity(0.85) : Color.white.opacity(0.08), lineWidth: input.dragging ? 1.5 : 0.75)
    )
    .animation(.easeOut(duration: 0.15), value: input.dragging)
    .onChange(of: input.dragging) { _, dragging in if !dragging && leftHeld { leftHeld = false } }
    .onDisappear { if leftHeld { leftHeld = false; input.leftButtonUp() } }
  }

  private func clickButton(title: String, accessibilityTitle: String, systemImage: String, held: Bool) -> some View {
    GeometryReader { bounds in
      ViewThatFits(in: .horizontal) {
        HStack(spacing: 5) {
          if bounds.size.width >= 96 { Image(systemName: systemImage).font(.system(size: 12, weight: .medium)) }
          Text(title).font(.caption.weight(.medium)).lineLimit(1)
        }
        .fixedSize()
        Image(systemName: systemImage).font(.system(size: 15, weight: .medium))
      }
      .padding(.horizontal, 4)
      .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
    .foregroundStyle(held ? ADEColor.warning : Color.white.opacity(0.68))
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .background(held ? Color.white.opacity(0.08) : Color.clear)
    .contentShape(Rectangle())
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(accessibilityTitle)
  }
}

private struct MacDesktopDotField: View {
  var body: some View {
    Canvas { context, size in
      let spacing: CGFloat = 13
      let dot = CGSize(width: 1.4, height: 1.4)
      var y = spacing / 2
      while y < size.height {
        var x = spacing / 2
        while x < size.width {
          context.fill(Path(ellipseIn: CGRect(origin: CGPoint(x: x, y: y), size: dot)), with: .color(.white.opacity(0.075)))
          x += spacing
        }
        y += spacing
      }
    }
    .allowsHitTesting(false)
  }
}

// MARK: - Keys & chips

private struct MacDesktopKeyButton: View {
  @Environment(\.desktopKeyHeight) private var keyHeight
  let key: MacDesktopDeckKey
  var expands = false
  let action: () -> Void
  let repeatAction: () -> Void

  @State private var pressed = false
  @State private var repeater: Task<Void, Never>?

  var body: some View {
    Group {
      if let symbol = key.symbol {
        Image(systemName: symbol).font(.system(size: 13.5, weight: .semibold))
      } else {
        Text(key.label).font(.system(size: 13, weight: .semibold, design: .rounded)).lineLimit(1).minimumScaleFactor(0.8)
      }
    }
    .foregroundStyle(.white.opacity(0.9))
    .frame(minWidth: expands ? 0 : 40, maxWidth: expands ? .infinity : nil, minHeight: keyHeight)
    .padding(.horizontal, key.symbol == nil ? 4 : 0)
    .background(pressed ? MacDesktopDeckStyle.keyPressed : MacDesktopDeckStyle.key, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
    .contentShape(Rectangle())
    .gesture(
      DragGesture(minimumDistance: 0)
        .onChanged { _ in
          guard !pressed else { return }
          pressed = true
          ADEHaptics.light()
          action()
          guard key.repeats else { return }
          repeater = Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(420))
            while !Task.isCancelled { repeatAction(); try? await Task.sleep(for: .milliseconds(75)) }
          }
        }
        .onEnded { _ in pressed = false; repeater?.cancel(); repeater = nil }
    )
    .onDisappear { repeater?.cancel(); repeater = nil }
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(key.label)
    .accessibilityAddTraits(.isButton)
    .accessibilityAction { action() }
  }
}

private struct MacDesktopModifierToggle: View {
  @Environment(\.desktopKeyHeight) private var keyHeight
  let label: String
  let name: String
  let on: Bool
  var expands = false
  let action: () -> Void

  var body: some View {
    Button { ADEHaptics.light(); action() } label: {
      Text(label)
        .font(.system(size: label.count > 1 ? 12.5 : 15.5, weight: .semibold, design: .rounded))
        .lineLimit(1).minimumScaleFactor(0.8)
        .foregroundStyle(on ? Color.black : Color.white.opacity(0.9))
        .frame(minWidth: expands ? 0 : 38, maxWidth: expands ? .infinity : nil, minHeight: keyHeight)
        .padding(.horizontal, label.count > 1 ? 6 : 0)
        .background(on ? ADEColor.warning : MacDesktopDeckStyle.key, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
    }
    .buttonStyle(.plain)
    .accessibilityLabel(name)
    .accessibilityValue(on ? "On for the next key or click" : "Off")
    .accessibilityAddTraits(on ? .isSelected : [])
  }
}

private struct MacDesktopDeckChip: View {
  let systemImage: String
  let title: String
  var compact = false
  var expands = false
  var rowHeight: CGFloat = MacDesktopDeckStyle.control
  let action: () -> Void

  var body: some View {
    Button { ADEHaptics.light(); action() } label: {
      HStack(spacing: compact ? 3 : 5) {
        Image(systemName: systemImage).font(.system(size: compact ? 10 : 11, weight: .semibold))
        Text(title).font(.system(size: compact ? 11 : 12, weight: .medium)).lineLimit(1).minimumScaleFactor(0.82)
      }
      .foregroundStyle(.white.opacity(0.84))
      .padding(.horizontal, compact ? 6 : 9)
      .frame(maxWidth: expands ? .infinity : nil, minHeight: rowHeight, maxHeight: rowHeight)
      .background(Color.white.opacity(0.07), in: Capsule())
      .overlay(Capsule().strokeBorder(Color.white.opacity(0.08), lineWidth: 0.5))
    }
    .buttonStyle(.plain)
  }
}

private struct MacDesktopDeckIconButton: View {
  let systemImage: String
  let on: Bool
  let action: () -> Void

  var body: some View {
    Button { ADEHaptics.light(); action() } label: {
      Image(systemName: systemImage)
        .font(.system(size: 13.5, weight: .semibold))
        .foregroundStyle(on ? Color.black : Color.white.opacity(0.86))
        .frame(width: 32, height: MacDesktopDeckStyle.control)
        .background(on ? Color.white.opacity(0.94) : Color.white.opacity(0.09), in: Capsule())
    }
    .buttonStyle(.plain)
  }
}

private struct MacDesktopSpeedMenu: View {
  @Binding var speed: MacDesktopPointerSpeed
  let showTitle: Bool
  let compactCorner: Bool

  var body: some View {
    ADEMenu {
      ForEach(MacDesktopPointerSpeed.allCases, id: \.self) { option in
        Button { ADEHaptics.light(); speed = option } label: {
          if speed == option { Label(option.title, systemImage: "checkmark") } else { Text(option.title) }
        }
      }
    } label: {
      HStack(spacing: compactCorner ? 3 : 4) {
        Image(systemName: "gauge.with.dots.needle.50percent")
          .font(.system(size: compactCorner ? 10 : 11, weight: .semibold))
        if showTitle {
          Text(speed.title).font(.system(size: compactCorner ? 10.5 : 12, weight: .medium)).lineLimit(1)
        }
        Image(systemName: "chevron.down").font(.system(size: compactCorner ? 8 : 9, weight: .bold)).opacity(0.68)
      }
      .fixedSize()
      .foregroundStyle(.white.opacity(compactCorner ? 0.76 : 0.84))
      .padding(.horizontal, compactCorner ? 8 : (showTitle ? 9 : 8))
      .frame(height: compactCorner ? 24 : MacDesktopDeckStyle.control)
      .background(compactCorner ? Color.black.opacity(0.34) : Color.white.opacity(0.08), in: Capsule())
      .overlay(Capsule().strokeBorder(Color.white.opacity(compactCorner ? 0.1 : 0.08), lineWidth: 0.5))
    }
    .buttonStyle(.plain)
    .accessibilityLabel("Pointer speed, \(speed.title)")
    .accessibilityHint("Choose Precise, Normal, or Fast pointer movement")
    .accessibilityIdentifier("MacDesktopDeck.Speed")
  }
}

struct DesktopTextSheet: View {
  @Environment(\.dismiss) private var dismiss
  @State private var draft = ""
  @FocusState private var isEditing: Bool
  let onSend: (String) -> Void

  var body: some View {
    NavigationStack {
      VStack(alignment: .leading, spacing: 12) {
        Text("Text goes to the active field on the computer.")
          .font(.callout).foregroundStyle(.secondary)
        TextEditor(text: $draft)
          .autocorrectionDisabled()
          .textInputAutocapitalization(.never)
          .scrollContentBackground(.hidden)
          .padding(6)
          .background(.quaternary, in: .rect(cornerRadius: 12))
          .accessibilityLabel("Text to send")
          .focused($isEditing)
        HStack {
          PasteButton(payloadType: String.self) { draft = $0.joined(separator: "\n") }
          Spacer()
          if tooLong {
            Text("Shorten to 4,000 bytes").foregroundStyle(.red)
          } else if draft.contains(where: \.isNewline) {
            Text("Line breaks can run commands.").foregroundStyle(.secondary)
          }
        }
        .font(.footnote)
      }
      .padding()
      .onAppear { isEditing = true }
      .navigationTitle("Send text")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
        ToolbarItem(placement: .confirmationAction) {
          Button("Send") { onSend(draft); dismiss() }.disabled(draft.isEmpty || tooLong)
        }
      }
    }
  }

  private var tooLong: Bool { draft.utf8.count > 4_000 }
}
