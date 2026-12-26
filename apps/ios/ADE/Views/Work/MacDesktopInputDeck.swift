import SwiftUI
import UIKit

// MARK: - Duo laptop posture input modes

/// The four one-tap input modes for the iPhone Duo laptop posture.
enum MacDesktopLaptopMode: String, CaseIterable, Identifiable {
  /// Full-lower-area precision trackpad.
  case trackpad
  /// Software keyboard in the lower half with quick keys above it.
  case keyboard
  /// Trackpad paired with modifiers, essential keys, and shortcut buttons.
  case combined
  /// Direct finger touch on the top desktop, with keys and shortcuts below.
  case touch

  var id: String { rawValue }

  var title: String {
    switch self {
    case .trackpad: return "Trackpad"
    case .keyboard: return "Keyboard"
    case .combined: return "Pad + Keys"
    case .touch: return "Touch"
    }
  }

  var systemImage: String {
    switch self {
    case .trackpad: return "rectangle.and.hand.point.up.left"
    case .keyboard: return "keyboard"
    case .combined: return "rectangle.split.2x1"
    case .touch: return "hand.point.up.left"
    }
  }

  var accessibilityLabel: String {
    switch self {
    case .trackpad: return "Full trackpad"
    case .keyboard: return "Keyboard"
    case .combined: return "Trackpad and shortcuts"
    case .touch: return "Direct touch"
    }
  }
}

/// Shared resolution and one-tap transition rules for Duo laptop input modes
/// across `MachineDesktopPlayer`, `MacDesktopViewer`, and `MacDesktopTakeoverStage`.
enum MacDesktopLaptopModeLogic {
  static func activeMode(
    keyboardOn: Bool,
    inputMode: MacDesktopInputMode,
    combinedPad: Bool
  ) -> MacDesktopLaptopMode {
    if keyboardOn { return .keyboard }
    if inputMode == .touch { return .touch }
    return combinedPad ? .combined : .trackpad
  }

  static func apply(
    _ mode: MacDesktopLaptopMode,
    inputMode: Binding<MacDesktopInputMode>,
    keyboardOn: Binding<Bool>,
    combinedPad: Binding<Bool>
  ) {
    withAnimation(.spring(response: 0.28, dampingFraction: 0.88)) {
      switch mode {
      case .trackpad:
        combinedPad.wrappedValue = false
        inputMode.wrappedValue = .trackpad
        keyboardOn.wrappedValue = false
      case .keyboard:
        keyboardOn.wrappedValue.toggle()
      case .combined:
        combinedPad.wrappedValue = true
        inputMode.wrappedValue = .trackpad
        keyboardOn.wrappedValue = false
      case .touch:
        inputMode.wrappedValue = .touch
        keyboardOn.wrappedValue = false
      }
    }
  }
}

/// Keep the same hit areas and selection across the top bar and fold strip.
struct MacDesktopLaptopModePicker: View {
  let selected: MacDesktopLaptopMode
  var laptop = true
  let onSelect: (MacDesktopLaptopMode) -> Void

  var body: some View {
    ViewThatFits(in: .horizontal) {
      row(width: 100, icons: true, labels: true)
      row(width: 78, icons: false, labels: true)
      row(width: 44, icons: true, labels: false)
      row(width: 32, icons: true, labels: false)
    }
    .padding(2)
    .background(Color.white.opacity(0.09), in: Capsule())
  }

  private func row(width: CGFloat, icons: Bool, labels: Bool) -> some View {
    let modes: [MacDesktopLaptopMode] = laptop ? MacDesktopLaptopMode.allCases : [.touch, .trackpad, .keyboard]
    return HStack(spacing: 2) {
      ForEach(modes) { mode in
        let active = selected == mode
        Button {
          guard !active || mode == .keyboard else { return }
          ADEHaptics.light()
          onSelect(mode)
        } label: {
          HStack(spacing: 4) {
            if icons { Image(systemName: mode.systemImage) }
            if labels { Text(mode.title).lineLimit(1).minimumScaleFactor(0.9) }
          }
          .font(.system(size: 11.5, weight: .semibold))
          .foregroundStyle(active ? Color.black : Color.white.opacity(0.78))
          .frame(width: width, height: 30)
          .background(active ? Color.white.opacity(0.94) : Color.clear, in: Capsule())
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(mode.accessibilityLabel)
        .accessibilityAddTraits(active ? .isSelected : [])
        .accessibilityIdentifier("MacDesktopLaptop.Mode.\(mode.rawValue)")
      }
    }
  }
}

// MARK: - The control deck

/// The control deck under (or beside) the picture.
///
/// The mode switcher lives in the shared viewer toolbar. The deck contains
/// only the active input surface and its keys.
struct MacDesktopInputDeck: View {
  @ObservedObject var input: MacDesktopTakeoverInput
  let family: MacDesktopHostFamily
  @Binding var speed: MacDesktopPointerSpeed
  @Binding var keyboardOn: Bool
  var compact: Bool
  var trailing: Bool
  var laptopSplit: Bool = false
  /// Extra trailing safe-area clearance (only when no outer vertical rail owns it).
  var trailingContentInset: CGFloat = 0
  /// Active one-tap input mode when in Duo laptop posture.
  var laptopMode: MacDesktopLaptopMode = .trackpad
  /// True when the laptop lower-half chrome bar already hosts `MacDesktopLaptopModePicker`.
  var laptopHeaderHandlesModes: Bool = false
  var onSelectLaptopMode: ((MacDesktopLaptopMode) -> Void)? = nil
  var onOpenShortcuts: () -> Void
  var onSendText: () -> Void

  private var sideInset: CGFloat { trailing ? 8 : MacDesktopDeckStyle.inset }
  private var trailingEdgePadding: CGFloat {
    trailing ? max(sideInset, trailingContentInset) : sideInset
  }

  var body: some View {
    GeometryReader { proxy in
      Group {
        if laptopSplit {
          laptopDeckBody(size: proxy.size)
        } else if trailing && compact {
          companionKeysPanel(
            size: proxy.size,
            hintSymbol: keyboardOn ? "keyboard" : "hand.point.up.left",
            hintText: keyboardOn ? "Use these keys with the keyboard below" : "Touch the desktop directly · Pinch to zoom"
          )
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
      if !laptopSplit {
        Rectangle()
          .fill(Color.white.opacity(0.08))
          .frame(width: trailing ? 0.5 : nil, height: trailing ? nil : 0.5)
      }
    }
  }

  private func bottomDeckBody(size: CGSize) -> some View {
    let width = max(0, size.width - MacDesktopDeckStyle.inset * 2)
    return VStack(spacing: MacDesktopDeckStyle.rowGap) {
      if !compact {
        MacDesktopTrackpadPad(input: input, glow: input.glow, cornerSpeed: $speed)
          .frame(maxHeight: .infinity)
          .padding(.horizontal, MacDesktopDeckStyle.inset)
      }
      if keyboardOn {
        keyboardShelf(size: size)
      } else {
        fittedKeysRow(width: width).padding(.horizontal, MacDesktopDeckStyle.inset)
        fittedShortcutsStrip(width: width).padding(.horizontal, MacDesktopDeckStyle.inset)
      }
    }
    .padding(.vertical, MacDesktopDeckStyle.verticalPadding)
    .frame(maxHeight: .infinity, alignment: .center)
  }

  @ViewBuilder
  private func keyboardShelf(size: CGSize) -> some View {
    let width = max(0, size.width - MacDesktopDeckStyle.inset * 2)
    let available = max(0, size.height - MacDesktopDeckStyle.verticalPadding * 2)
    if available >= 120 {
      let twoRows = available >= 156
      let count: CGFloat = twoRows ? 4 : 3
      let height = floor((available - (count - 1) * 6) / count)
      VStack(spacing: 6) {
        modifiersRow
        laptopEssentialKeysBlock(twoRows: twoRows, rowGap: 6)
        keyboardShortcuts(width: width, height: height)
      }
      .environment(\.desktopKeyHeight, height)
      .padding(.horizontal, MacDesktopDeckStyle.inset)
    } else {
      quickKeys(width: width)
      if available >= 78 {
        keyboardShortcuts(width: width, height: 32)
          .padding(.horizontal, MacDesktopDeckStyle.inset)
      }
    }
  }

  private func keyboardShortcuts(width: CGFloat, height: CGFloat) -> some View {
    HStack(spacing: 6) {
      ForEach(MacDesktopShortcut.list(for: family).prefix(width >= 520 ? 6 : 4)) { shortcut in
        MacDesktopDeckChip(systemImage: shortcut.symbol, title: shortcut.title,
                           compact: width < 410, expands: true, rowHeight: height) {
          input.shortcut(shortcut)
        }
      }
    }
  }

  @ViewBuilder
  private func quickKeys(width: CGFloat) -> some View {
    if width >= (family == .mac ? 500 : 568) {
      fittedKeysRow(width: width)
        .padding(.horizontal, MacDesktopDeckStyle.inset)
    } else {
      keysScrollStrip
    }
  }

  // MARK: - Landscape / Book trailing column (Tall Trackpad + tight aligned footer)

  private func trailingColumnBody(size: CGSize) -> some View {
    let contentWidth = max(0, size.width - sideInset - trailingEdgePadding)
    let isShort = size.height < 430
    let fitsSecondKeyRow = size.height >= 540
    let fitsTwoShortcutRows = size.height >= 450
    return VStack(spacing: isShort ? 6 : MacDesktopDeckStyle.rowGap) {
      MacDesktopTrackpadPad(input: input, glow: input.glow, cornerSpeed: $speed)
        .frame(minHeight: isShort ? 156 : 220, maxHeight: .infinity)
      VStack(spacing: 6) {
        modifiersRow
        if !isShort {
          essentialKeysBlock(twoRows: fitsSecondKeyRow)
        }
        compactShortcutsBlock(twoRows: fitsTwoShortcutRows, width: contentWidth)
      }
    }
    .padding(.leading, sideInset)
    .padding(.trailing, trailingEdgePadding)
    .padding(.vertical, isShort ? 6 : MacDesktopDeckStyle.verticalPadding)
  }

  // MARK: - Duo laptop posture deck (Trackpad / Keyboard / Combined / Direct Touch)

  private func laptopDeckBody(size: CGSize) -> some View {
    let showsInlineModes = !laptopHeaderHandlesModes && onSelectLaptopMode != nil && size.height >= 40
    let modeBarHeight: CGFloat = showsInlineModes ? 44 : 0
    let bodyHeight = max(0, size.height - modeBarHeight)
    return VStack(spacing: 0) {
      if showsInlineModes, let onSelectLaptopMode {
        HStack {
          Spacer(minLength: 0)
          MacDesktopLaptopModePicker(selected: laptopMode, onSelect: onSelectLaptopMode)
          Spacer(minLength: 0)
        }
        .padding(.horizontal, MacDesktopDeckStyle.inset)
        .frame(height: modeBarHeight)
        .fixedSize(horizontal: false, vertical: true)
        .layoutPriority(2)
        .overlay(alignment: .bottom) {
          Rectangle().fill(Color.white.opacity(0.08)).frame(height: 0.5)
        }
      }

      if bodyHeight > 0 {
        switch laptopMode {
        case .trackpad:
          laptopFullTrackpadBody(size: CGSize(width: size.width, height: bodyHeight))
        case .keyboard:
          laptopKeyboardBody(size: CGSize(width: size.width, height: bodyHeight))
        case .combined:
          laptopCombinedBody(size: CGSize(width: size.width, height: bodyHeight))
        case .touch:
          laptopDirectTouchBody(size: CGSize(width: size.width, height: bodyHeight))
        }
      }
    }
    .frame(width: size.width, height: size.height, alignment: .top)
  }

  private func laptopFullTrackpadBody(size: CGSize) -> some View {
    MacDesktopTrackpadPad(
      input: input,
      glow: input.glow,
      cornerSpeed: $speed
    )
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .padding(size.height >= 160 ? 10 : 6)
    .frame(width: size.width, height: size.height)
  }

  @ViewBuilder
  private func laptopKeyboardBody(size: CGSize) -> some View {
    let innerWidth = max(0, size.width - MacDesktopDeckStyle.inset * 2)
    if size.height < 40 {
      Color.clear
        .frame(width: size.width, height: size.height)
    } else if size.height < 176 {
      // Software keyboard fills the lower portion; sit quick keys cleanly above it.
      VStack(spacing: 6) {
        quickKeys(width: innerWidth)
        if size.height >= 86 {
          fittedShortcutsStrip(width: innerWidth)
            .padding(.horizontal, MacDesktopDeckStyle.inset)
        }
      }
      .padding(.vertical, 4)
      .frame(width: size.width, height: size.height, alignment: .center)
    } else {
      // Hardware or undocked keyboard: use the full lower deck for keys and shortcuts.
      companionKeysPanel(
        size: size,
        hintSymbol: "keyboard",
        hintText: "Keyboard active · Tap modifiers, keys, or shortcuts below"
      )
    }
  }

  @ViewBuilder
  private func laptopCombinedBody(size: CGSize) -> some View {
    if size.width >= 460 && size.height >= 180 {
      let leftWidth = (size.width * 0.58).rounded()
      let rightWidth = max(0, size.width - leftWidth - 1)
      let pad: CGFloat = 10
      let rightInnerWidth = max(0, rightWidth - pad * 2)
      let innerHeight = max(0, size.height - pad * 2)
      let twoKeyRows = innerHeight >= 230
      let keyRows = 1 + (twoKeyRows ? 2 : 1)
      let rowGap: CGFloat = innerHeight >= 280 ? 7 : 6
      let sectionGap: CGFloat = innerHeight >= 280 ? 11 : 7
      let maxShortcutRows = min(5, max(1, (MacDesktopShortcut.list(for: family).count / 2) + 1))
      let rowHeightFor: (Int) -> CGFloat = { sRows in
        let rows = keyRows + sRows
        let gaps = CGFloat(max(0, rows - 2)) * rowGap + sectionGap
        return floor((innerHeight - gaps) / CGFloat(rows))
      }
      let shortcutRows = (1...maxShortcutRows).last(where: { rowHeightFor($0) >= 36 }) ?? 1
      let rowHeight = max(32, min(52, rowHeightFor(shortcutRows)))

      HStack(spacing: 0) {
        MacDesktopTrackpadPad(
          input: input,
          glow: input.glow,
          cornerSpeed: $speed
        )
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .padding(pad)
        .frame(width: leftWidth, height: size.height)

        Rectangle()
          .fill(Color.white.opacity(0.08))
          .frame(width: 0.5)

        VStack(spacing: 0) {
          VStack(spacing: rowGap) {
            modifiersRow
            laptopEssentialKeysBlock(twoRows: twoKeyRows, rowGap: rowGap)
          }

          Rectangle()
            .fill(Color.white.opacity(0.08))
            .frame(height: 0.5)
            .frame(height: sectionGap)

          laptopCombinedShortcutsBlock(
            rowCount: shortcutRows,
            width: rightInnerWidth,
            rowHeight: rowHeight,
            rowGap: rowGap
          )
        }
        .environment(\.desktopKeyHeight, rowHeight)
        .padding(pad)
        .frame(width: rightWidth, height: size.height, alignment: .center)
      }
    } else {
      let innerWidth = max(0, size.width - MacDesktopDeckStyle.inset * 2)
      VStack(spacing: 6) {
        if size.height >= 160 {
          MacDesktopTrackpadPad(input: input, glow: input.glow, cornerSpeed: $speed)
            .frame(maxHeight: .infinity)
            .padding(.horizontal, MacDesktopDeckStyle.inset)
        }
        fittedKeysRow(width: innerWidth)
          .padding(.horizontal, MacDesktopDeckStyle.inset)
        if size.height >= 96 {
          fittedShortcutsStrip(width: innerWidth)
            .padding(.horizontal, MacDesktopDeckStyle.inset)
        }
      }
      .padding(.vertical, 8)
      .frame(width: size.width, height: size.height, alignment: .top)
    }
  }

  private func laptopDirectTouchBody(size: CGSize) -> some View {
    companionKeysPanel(
      size: size,
      hintSymbol: "hand.point.up.left",
      hintText: "Touch the desktop above directly · Pinch with two fingers to zoom"
    )
  }

  @ViewBuilder
  private func companionKeysPanel(size: CGSize, hintSymbol: String, hintText: String) -> some View {
    let wide = size.width >= 520
    let shortcutColumns = wide ? 4 : 2
    let vPad: CGFloat = size.height >= 260 ? 10 : 8
    let innerWidth = max(0, size.width - MacDesktopDeckStyle.inset * 2)
    let innerHeight = max(0, size.height - vPad * 2)
    let showHint = innerHeight >= 210
    let showSectionLabels = innerHeight >= 295
    let twoKeyRows = innerHeight >= 235
    let keyRows = 1 + (twoKeyRows ? 2 : 1)
    let rowGap: CGFloat = innerHeight >= 310 ? 8 : 6
    let colGap: CGFloat = wide ? 8 : 6
    let sectionGap: CGFloat = showSectionLabels ? 10 : 8
    let hintBlockHeight: CGFloat = showHint ? 22 : 0
    let labelsBlockHeight: CGFloat = showSectionLabels ? 36 : 0
    let allShortcuts = MacDesktopShortcut.list(for: family)
    let maxShortcutRows = min(
      wide ? 3 : 6,
      max(1, Int(ceil(Double(allShortcuts.count + 2) / Double(shortcutColumns))))
    )
    let rowHeightFor: (Int) -> CGFloat = { sRows in
      let rows = keyRows + sRows
      let innerRowGaps = CGFloat(max(0, keyRows - 1) + max(0, sRows - 1)) * rowGap
      let chrome = hintBlockHeight + labelsBlockHeight + sectionGap + innerRowGaps
      return floor((innerHeight - chrome) / CGFloat(rows))
    }
    let shortcutRows = (1...maxShortcutRows).last(where: { rowHeightFor($0) >= 34 }) ?? 1
    let rawRowHeight = rowHeightFor(shortcutRows)
    let needsScroll = rawRowHeight < 32
    let rowHeight = max(34, min(54, rawRowHeight))
    let tileWidth = (innerWidth - CGFloat(shortcutColumns - 1) * colGap) / CGFloat(shortcutColumns)
    let showChord = tileWidth >= (family == .mac ? 136 : 175)

    let content = VStack(alignment: .leading, spacing: 0) {
      if showHint {
        HStack(spacing: 6) {
          Image(systemName: hintSymbol)
            .font(.system(size: 11.5, weight: .semibold))
          Text(hintText)
            .font(.caption)
            .lineLimit(1)
            .minimumScaleFactor(0.85)
        }
        .foregroundStyle(.white.opacity(0.56))
        .frame(maxWidth: .infinity, alignment: .center)
        .frame(height: 16)
        .padding(.bottom, 6)
      }

      if showSectionLabels {
        laptopSectionHeader("Modifiers & Keys")
          .frame(height: 13, alignment: .leading)
          .padding(.bottom, 5)
      }

      VStack(spacing: rowGap) {
        modifiersRow
        laptopCompanionKeyRows(twoRows: twoKeyRows, wide: wide, rowGap: rowGap)
      }

      Rectangle()
        .fill(Color.white.opacity(0.08))
        .frame(height: 0.5)
        .frame(height: sectionGap)

      if showSectionLabels {
        laptopSectionHeader("Shortcuts & Actions")
          .frame(height: 13, alignment: .leading)
          .padding(.bottom, 5)
      }

      laptopCompanionShortcutRows(
        rowCount: shortcutRows,
        columns: shortcutColumns,
        rowHeight: rowHeight,
        rowGap: rowGap,
        colGap: colGap,
        showChord: showChord
      )
    }
    .environment(\.desktopKeyHeight, rowHeight)
    .padding(.horizontal, MacDesktopDeckStyle.inset)
    .padding(.vertical, vPad)

    if needsScroll {
      ScrollView(.vertical, showsIndicators: false) {
        content
      }
      .frame(width: size.width, height: size.height, alignment: .top)
    } else {
      content
        .frame(width: size.width, height: size.height, alignment: .center)
    }
  }

  private func laptopSectionHeader(_ title: String) -> some View {
    Text(title.uppercased())
      .font(.system(size: 10, weight: .semibold))
      .tracking(0.6)
      .foregroundStyle(.white.opacity(0.42))
      .lineLimit(1)
  }

  @ViewBuilder
  private func laptopEssentialKeysBlock(twoRows: Bool, rowGap: CGFloat) -> some View {
    let deleteKey: MacDesktopDeckKey = family == .mac ? .delete : .backspace
    let enterKey: MacDesktopDeckKey = family == .mac ? .returnKey : .enter
    if twoRows {
      VStack(spacing: rowGap) {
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

  @ViewBuilder
  private func laptopCombinedShortcutsBlock(
    rowCount: Int,
    width: CGFloat,
    rowHeight: CGFloat,
    rowGap: CGFloat
  ) -> some View {
    let all = MacDesktopShortcut.list(for: family)
    if rowCount <= 1 {
      let tight = width < 245
      let pair = primaryShortcuts
      HStack(spacing: 6) {
        MacDesktopDeckChip(systemImage: pair.copy.symbol, title: pair.copy.title, compact: tight, expands: true, rowHeight: rowHeight) {
          input.shortcut(pair.copy)
        }
        MacDesktopDeckChip(systemImage: pair.paste.symbol, title: pair.paste.title, compact: tight, expands: true, rowHeight: rowHeight) {
          input.shortcut(pair.paste)
        }
        moreShortcutsButton(showTitle: true, title: "More", compact: tight, expands: true, rowHeight: rowHeight)
      }
    } else {
      let pairCount = max(1, min(rowCount - 1, all.count / 2))
      VStack(spacing: rowGap) {
        ForEach(0..<pairCount, id: \.self) { row in
          let first = all[row * 2]
          let second = all[row * 2 + 1]
          HStack(spacing: 6) {
            MacDesktopDeckChip(systemImage: first.symbol, title: first.title, expands: true, rowHeight: rowHeight) {
              input.shortcut(first)
            }
            MacDesktopDeckChip(systemImage: second.symbol, title: second.title, expands: true, rowHeight: rowHeight) {
              input.shortcut(second)
            }
          }
        }
        HStack(spacing: 6) {
          MacDesktopDeckChip(systemImage: "text.bubble", title: "Send text", expands: true, rowHeight: rowHeight, action: onSendText)
          moreShortcutsButton(showTitle: true, title: "More…", expands: true, rowHeight: rowHeight)
        }
      }
    }
  }

  @ViewBuilder
  private func laptopCompanionKeyRows(twoRows: Bool, wide: Bool, rowGap: CGFloat) -> some View {
    if twoRows {
      let actionKeys: [MacDesktopDeckKey] = family == .mac
        ? [.escape, .tab, .delete, .returnKey]
        : [.escape, .tab, .backspace, .forwardDelete, .enter]
      let navigationKeys: [MacDesktopDeckKey] = family == .mac
        ? [.left, .up, .down, .right]
        : [.home, .end, .left, .up, .down, .right]
      VStack(spacing: rowGap) {
        HStack(spacing: 6) {
          ForEach(actionKeys) { key in
            MacDesktopKeyButton(key: key, expands: true, action: { input.key(key.key) }, repeatAction: { input.repeatKey(key.key) })
          }
        }
        HStack(spacing: 6) {
          ForEach(navigationKeys) { key in
            MacDesktopKeyButton(key: key, expands: true, action: { input.key(key.key) }, repeatAction: { input.repeatKey(key.key) })
          }
        }
      }
    } else {
      let deleteKey: MacDesktopDeckKey = family == .mac ? .delete : .backspace
      let enterKey: MacDesktopDeckKey = family == .mac ? .returnKey : .enter
      let keys: [MacDesktopDeckKey] = wide
        ? [.escape, .tab, .left, .up, .down, .right, deleteKey, enterKey]
        : [.escape, .tab, deleteKey, enterKey]
      HStack(spacing: 6) {
        ForEach(keys) { key in
          MacDesktopKeyButton(key: key, expands: true, action: { input.key(key.key) }, repeatAction: { input.repeatKey(key.key) })
        }
      }
    }
  }

  private enum LaptopCompanionAction: Identifiable {
    case shortcut(MacDesktopShortcut)
    case sendText
    case more

    var id: String {
      switch self {
      case .shortcut(let s): return "shortcut-\(s.id)"
      case .sendText: return "action-send-text"
      case .more: return "action-more"
      }
    }
  }

  @ViewBuilder
  private func laptopCompanionShortcutRows(
    rowCount: Int,
    columns: Int,
    rowHeight: CGFloat,
    rowGap: CGFloat,
    colGap: CGFloat,
    showChord: Bool
  ) -> some View {
    let totalSlots = max(columns, rowCount * columns)
    let reserveActions = totalSlots >= 4 ? 2 : 1
    let shortcuts = Array(MacDesktopShortcut.list(for: family).prefix(max(0, totalSlots - reserveActions)))
    let items: [LaptopCompanionAction] = {
      var list = shortcuts.map(LaptopCompanionAction.shortcut)
      if reserveActions == 2 { list.append(.sendText) }
      list.append(.more)
      return list
    }()
    let rows = stride(from: 0, to: items.count, by: columns).map { start in
      Array(items[start..<min(start + columns, items.count)])
    }
    VStack(spacing: rowGap) {
      ForEach(Array(rows.enumerated()), id: \.offset) { _, rowItems in
        HStack(spacing: colGap) {
          ForEach(rowItems) { item in
            switch item {
            case .shortcut(let shortcut):
              let badge = showChord ? laptopChordBadge(shortcut) : nil
              laptopActionTile(
                symbol: shortcut.symbol,
                title: shortcut.title,
                chord: badge,
                leadingAligned: showChord,
                prominent: false,
                rowHeight: rowHeight
              ) { input.shortcut(shortcut) }
            case .sendText:
              laptopActionTile(
                symbol: "text.bubble",
                title: "Send text",
                chord: nil,
                leadingAligned: showChord,
                prominent: false,
                rowHeight: rowHeight,
                action: onSendText
              )
            case .more:
              laptopActionTile(
                symbol: "command",
                title: "More…",
                chord: nil,
                leadingAligned: showChord,
                prominent: true,
                rowHeight: rowHeight,
                action: onOpenShortcuts
              )
              .accessibilityLabel("More shortcuts and keys")
              .accessibilityIdentifier("MacDesktopDeck.MoreShortcuts")
            }
          }
        }
      }
    }
  }

  private func laptopActionTile(
    symbol: String,
    title: String,
    chord: String?,
    leadingAligned: Bool,
    prominent: Bool,
    rowHeight: CGFloat,
    action: @escaping () -> Void
  ) -> some View {
    Button { ADEHaptics.light(); action() } label: {
      HStack(spacing: 6) {
        Image(systemName: symbol)
          .font(.system(size: 12, weight: .semibold))
          .foregroundStyle(.white.opacity(prominent ? 0.92 : 0.84))
        Text(title)
          .font(.system(size: 12.5, weight: .medium))
          .foregroundStyle(.white.opacity(prominent ? 0.94 : 0.88))
          .lineLimit(1)
          .minimumScaleFactor(0.82)
        if let chord {
          Spacer(minLength: 4)
          Text(chord)
            .font(.system(size: 10.5, weight: .semibold, design: .rounded))
            .foregroundStyle(.white.opacity(0.42))
            .lineLimit(1)
        }
      }
      .padding(.horizontal, 10)
      .frame(
        maxWidth: .infinity,
        minHeight: rowHeight,
        maxHeight: rowHeight,
        alignment: leadingAligned ? .leading : .center
      )
      .background(
        Color.white.opacity(prominent ? 0.11 : 0.075),
        in: RoundedRectangle(cornerRadius: 11, style: .continuous)
      )
      .overlay(
        RoundedRectangle(cornerRadius: 11, style: .continuous)
          .strokeBorder(Color.white.opacity(prominent ? 0.14 : 0.08), lineWidth: 0.5)
      )
    }
    .buttonStyle(.plain)
  }

  private func laptopChordBadge(_ shortcut: MacDesktopShortcut) -> String? {
    let mods = shortcut.modifiers.compactMap { MacDesktopModifierKey(rawValue: $0) }.map { family.label($0) }
    let keyLabel: String = {
      switch shortcut.key {
      case "space": return "Space"
      case "tab": return "Tab"
      case "escape": return "Esc"
      default: return shortcut.key.uppercased()
      }
    }()
    let joined = (mods + [keyLabel]).joined(separator: family == .mac ? "" : "+")
    return joined.count <= 7 ? joined : nil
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
    twoRows: Bool, width: CGFloat
  ) -> some View {
    let pair = primaryShortcuts
    if twoRows {
      VStack(spacing: 6) {
        HStack(spacing: 6) {
          MacDesktopDeckChip(systemImage: pair.copy.symbol, title: pair.copy.title, expands: true) { input.shortcut(pair.copy) }
          MacDesktopDeckChip(systemImage: pair.paste.symbol, title: pair.paste.title, expands: true) { input.shortcut(pair.paste) }
        }
        HStack(spacing: 6) {
          MacDesktopDeckChip(systemImage: "text.bubble", title: "Send text", expands: true, action: onSendText)
          moreShortcutsButton(showTitle: true, title: "More…", expands: true)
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

enum MacDesktopDeckStyle {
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
