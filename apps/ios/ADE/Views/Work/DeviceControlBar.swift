import SwiftUI

// The controls of the simulator's and the emulator's live view. One list of
// items draws as a compact bar on phones, as a floating glass popover in a
// beside-chat pane (never a second vertical rail), or as a spacious labeled
// Control Center beside/below the phone on a wide or folded Duo.

// MARK: - Items

/// Logical section a device control belongs to inside the expanded Control Center.
enum DeviceControlGroup: String, Equatable {
  case navigation
  case device
  case inspect

  var title: String {
    switch self {
    case .navigation: return "Navigation"
    case .device: return "Device"
    case .inspect: return "Inspect"
    }
  }
}

struct DeviceControlItem: Identifiable {
  let id: String
  let title: String
  let symbol: String
  var tint: Color = .white
  var isOn = false
  /// True when this lead item represents active Control mode ("Stop control" /
  /// "Return to agent") so pill styling never guesses from tint/symbol names.
  var isControlling = false
  /// Not available now. A tap still runs `action`, which says why.
  var dimmed = false
  var busy = false
  /// The bar writes the title beside the symbol when it has room.
  var showsTitle = false
  /// The order items leave a short bar: the highest first. 0 never leaves.
  var priority = 0
  /// False: only the Control Center / popover has room for it; the bar leaves it to More.
  var inBar = true
  /// Section in the expanded Control Center.
  var group: DeviceControlGroup = .device
  var hint = ""
  var identifier: String?
  let action: () -> Void
}

/// Metadata that enriches the expanded Control Center (device identity, live
/// telemetry leaf, building progress, inline typing, and transient status hints).
struct DeviceControlCenterMeta {
  var title: String
  var subtitle: String? = nil
  var hostLabel: String? = nil
  var speedStore: AppleStreamSpeedStore? = nil
  var isStreaming = false
  var isBuilding = false
  var isControlling = false
  var isOff = false
  var isBooting = false
  /// True when tapping `⌄` docks back into the chat's tools pane rather than
  /// hiding controls to full-bleed.
  var canCollapseToPane = false
  /// Red indicator dot on the More button (active recording or unseen app error).
  var hasBadge = false
  /// Transient status line shown cleanly inside the Control Center column
  /// instead of covering the live device screen.
  var statusHint: String? = nil
  var typePlaceholder = "Type on the device…"
  var onType: ((String) -> Void)? = nil
}

/// Which items a bar of one length shows.
struct DeviceControlFit {
  static let slot: CGFloat = 44
  static let titledSlot: CGFloat = 164
  static let padding: CGFloat = 8

  let shown: [DeviceControlItem]
  let overflow: [DeviceControlItem]
  let titled: Bool

  /// `fixed` is how many controls always stand at the end (More, Hide, Close).
  init(items: [DeviceControlItem], length: CGFloat, titles: Bool, fixed: Int) {
    var shown = items.filter(\.inBar)
    var titled = titles
    func needed() -> CGFloat {
      shown.reduce(CGFloat(fixed) * Self.slot + Self.padding) {
        $0 + (titled && $1.showsTitle ? Self.titledSlot : Self.slot)
      }
    }
    while needed() > length {
      // First the items that are only convenient, then the title, then keys.
      if let last = shown.max(by: { $0.priority < $1.priority }), last.priority > 1 {
        shown.removeAll { $0.id == last.id }
      } else if titled, shown.contains(where: \.showsTitle) {
        titled = false
      } else if let last = shown.max(by: { $0.priority < $1.priority }), last.priority > 0 {
        shown.removeAll { $0.id == last.id }
      } else {
        break
      }
    }
    let kept = Set(shown.map(\.id))
    self.shown = shown
    self.titled = titled
    overflow = items.filter { !kept.contains($0.id) }
  }
}

/// The items that did not fit, as the first rows of the More menu.
struct DeviceControlOverflowRows: View {
  let items: [DeviceControlItem]

  var body: some View {
    ForEach(items) { item in
      Button(action: item.action) {
        Label(item.title, systemImage: item.symbol)
      }
      .disabled(item.dimmed || item.busy)
      .accessibilityIdentifier(item.identifier ?? "DeviceControls.\(item.id)")
    }
  }
}

// MARK: - Controls

struct DeviceControls<More: View>: View {
  let items: [DeviceControlItem]
  let layout: DeviceControlLayout
  /// The display behind the controls is black. Over a page of the app's own
  /// colours the grid has no ground, and the bar brings its own.
  var onBlack = true
  var recording = false
  var centerMeta: DeviceControlCenterMeta? = nil
  var focusInlineKeyboard: Binding<Bool> = .constant(false)
  let onHide: () -> Void
  let onClose: () -> Void
  let closeID: String
  /// The More menu's rows, after the items that did not fit.
  @ViewBuilder let more: () -> More

  @State private var inlineTyped = ""
  @FocusState private var inlineFocused: Bool

  var body: some View {
    switch layout.placement {
    case .bottom:
      bar(axis: .horizontal, length: layout.controls.width - 12)
    case .side:
      bar(axis: .vertical, length: layout.controls.height - 12)
    case .half:
      half
    case .controlCenter:
      controlCenter
    }
  }

  // MARK: Expanded Control Center (Duo flat, Book, Laptop)

  /// Expanded control layout: a compact, flush-aligned console column in the
  /// main space paired with a sleek vertical edge rail (`×`, `⌄`, `⋯`) along
  /// the right edge space (matching the Duo's vertical rail chrome with zero
  /// duplicate rail, zero disconnected circles, zero uppercase section headers,
  /// and zero jagged partial rows).
  @ViewBuilder
  private var controlCenter: some View {
    let area = layout.controls.size
    let meta = centerMeta
    let compactHeight = layout.stackedControlCenter || area.height < 380
    let hasBadge = recording || (meta?.hasBadge == true)
    let showsInlineTyping = (meta?.isControlling == true)
      && (meta?.onType != nil)
      && (!layout.stackedControlCenter || area.height >= 260 || inlineFocused)
    let lead = items.first(where: { $0.id == "lead" })
    // Omit the redundant Keyboard button when the inline typing field is visible.
    let visibleItems = items.filter { $0.id != "lead" && !(showsInlineTyping && $0.id == "keyboard") }
    let navItems = visibleItems.filter { $0.group == .navigation }
    let actionItems = visibleItems.filter { $0.group != .navigation }

    let railWidth: CGFloat = 52
    let railGap: CGFloat = 12
    let trailingPad: CGFloat = 10
    let consoleAvailable = max(200, area.width - railWidth - railGap - trailingPad - 12)
    let consoleWidth: CGFloat = layout.stackedControlCenter
      ? min(consoleAvailable, 500)
      : min(consoleAvailable, 316)
    let rowColumns = layout.stackedControlCenter && consoleWidth >= 360 ? 3 : 2
    let tileHeight: CGFloat = compactHeight ? 44 : 48

    let consoleContent = VStack(alignment: .leading, spacing: compactHeight ? 8 : 10) {
      if let meta {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
          Text(meta.title)
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(.white.opacity(0.92))
            .lineLimit(1)
          if let subtitle = meta.subtitle, !subtitle.isEmpty {
            Text("· \(subtitle)")
              .font(.footnote)
              .foregroundStyle(.white.opacity(0.52))
              .lineLimit(1)
          }
          Spacer(minLength: 4)
          if let speedStore = meta.speedStore, meta.isStreaming {
            DeviceControlSpeedFooter(hostLabel: nil, store: speedStore)
          } else if let host = meta.hostLabel, !host.isEmpty {
            Text(host)
              .font(.caption)
              .foregroundStyle(.white.opacity(0.45))
              .lineLimit(1)
          }
        }
        .padding(.horizontal, 2)
        .padding(.bottom, 2)
      }

      if let lead {
        controlCenterLeadButton(lead, compact: compactHeight)
      }

      if meta?.isBuilding == true {
        HStack(spacing: 8) {
          ProgressView()
            .controlSize(.mini)
            .tint(ADEColor.accentBright)
          Text("Building app…")
            .font(.caption.weight(.medium))
            .foregroundStyle(ADEColor.accentBright)
          Spacer(minLength: 0)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 7)
        .background(ADEColor.accent.opacity(0.14), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .transition(.opacity)
      }

      // Navigation keys when controlling: one flush equal-width hardware row.
      if !navItems.isEmpty {
        HStack(spacing: 8) {
          ForEach(navItems) { item in
            button(item) {
              controlCenterTile(
                item,
                height: compactHeight ? 44 : 46,
                centered: navItems.count >= 3
              )
            }
          }
        }
      }

      // Balanced uniform rounded-rect action rows: every row spans 100% of the
      // column width cleanly (an odd trailing item fills full width rather than
      // leaving a jagged hole).
      let rows = balancedRows(of: actionItems, maxPerRow: rowColumns)
      if !rows.isEmpty {
        VStack(spacing: 8) {
          ForEach(rows.indices, id: \.self) { rowIndex in
            let row = rows[rowIndex]
            HStack(spacing: 8) {
              ForEach(row) { item in
                button(item) {
                  controlCenterTile(item, height: tileHeight, centered: false)
                }
              }
            }
          }
        }
      }

      if let statusHint = meta?.statusHint, !statusHint.isEmpty {
        HStack(spacing: 8) {
          Image(systemName: "info.circle.fill")
            .font(.caption)
            .foregroundStyle(ADEColor.accentBright)
          Text(statusHint)
            .font(.caption.weight(.medium))
            .foregroundStyle(.white.opacity(0.9))
            .lineLimit(2)
            .multilineTextAlignment(.leading)
          Spacer(minLength: 0)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(Color.white.opacity(0.08), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .transition(.opacity)
      }

      if showsInlineTyping, let onType = meta?.onType {
        HStack(spacing: 8) {
          TextField(meta?.typePlaceholder ?? "Type on the device…", text: $inlineTyped)
            .accessibilityLabel(meta?.typePlaceholder ?? "Type on the device…")
            .font(.subheadline)
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            .focused($inlineFocused)
            .submitLabel(.send)
            .onSubmit {
              let text = inlineTyped
              inlineTyped = ""
              onType(text)
              inlineFocused = true
            }
            .padding(.horizontal, 14)
            .frame(minHeight: 44)
            .background(Color.white.opacity(0.09), in: RoundedRectangle(cornerRadius: 13, style: .continuous))
            .overlay(
              RoundedRectangle(cornerRadius: 13, style: .continuous)
                .strokeBorder(Color.white.opacity(0.08), lineWidth: 0.75)
            )
            .foregroundStyle(.white)
          Button {
            ADEHaptics.light()
            onType("\n")
          } label: {
            Image(systemName: "return")
              .font(.system(size: 15, weight: .semibold))
              .foregroundStyle(.white)
              .frame(width: 44, height: 44)
              .background(Color.white.opacity(0.09), in: RoundedRectangle(cornerRadius: 13, style: .continuous))
              .overlay(
                RoundedRectangle(cornerRadius: 13, style: .continuous)
                  .strokeBorder(Color.white.opacity(0.08), lineWidth: 0.75)
              )
          }
          .buttonStyle(DeviceControlPressStyle())
          .accessibilityLabel("Return")
        }
        .padding(.top, 2)
      }
    }
    .padding(.vertical, compactHeight ? 8 : 14)
    .frame(width: consoleWidth)

    HStack(spacing: 0) {
      // Keep one text field across keyboard resizes. Swapping to another
      // copy inside a scroll view resigns first responder mid-keystroke.
      ScrollView(.vertical, showsIndicators: false) {
        consoleContent
          .frame(minHeight: area.height)
      }
      .scrollBounceBehavior(.basedOnSize)
      .scrollDismissesKeyboard(.interactively)
      .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .center)

      expandedEdgeRail(
        canCollapseToPane: meta?.canCollapseToPane == true,
        hasBadge: hasBadge
      )
      .padding(.trailing, trailingPad)
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .onChange(of: focusInlineKeyboard.wrappedValue) { _, wantsFocus in
      if wantsFocus { inlineFocused = true }
    }
    .onChange(of: inlineFocused) { _, focused in
      if !focused, focusInlineKeyboard.wrappedValue {
        focusInlineKeyboard.wrappedValue = false
      }
    }
  }

  /// Splits items into even rows of `maxPerRow`. Any trailing item(s) form a
  /// clean full-width row via `HStack` so the grid never has a jagged gap.
  private func balancedRows(of list: [DeviceControlItem], maxPerRow: Int) -> [[DeviceControlItem]] {
    guard !list.isEmpty else { return [] }
    let step = max(1, maxPerRow)
    var rows: [[DeviceControlItem]] = []
    var index = 0
    while index < list.count {
      let end = min(index + step, list.count)
      rows.append(Array(list[index..<end]))
      index = end
    }
    return rows
  }

  /// Trailing vertical glass rail in the right edge space for expanded chrome
  /// (`×` Close, dock/hide, `⋯` More) — matches Duo's vertical rail rhythm
  /// without duplicating the system rail.
  private func expandedEdgeRail(canCollapseToPane: Bool, hasBadge: Bool) -> some View {
    VStack(spacing: 12) {
      VStack(spacing: 2) {
        expandedRailButton(
          symbol: "xmark",
          label: "Close viewer",
          identifier: closeID,
          action: onClose
        )
        expandedRailButton(
          symbol: canCollapseToPane ? "rectangle.righthalf.inset.filled" : "chevron.down",
          label: canCollapseToPane ? "Dock beside chat" : "Hide controls",
          identifier: "DeviceControls.Hide",
          action: onHide
        )
      }
      .padding(3)
      .background(Color.white.opacity(0.08), in: Capsule())
      .glassEffect(.regular, in: Capsule())

      ADEMenu {
        more()
      } label: {
        Image(systemName: "ellipsis")
          .font(.system(size: 16, weight: .semibold))
          .foregroundStyle(.white.opacity(0.92))
          .frame(width: 44, height: 44)
          .contentShape(Circle())
          .overlay(alignment: .topTrailing) {
            if hasBadge {
              Circle()
                .fill(ADEColor.danger)
                .frame(width: 8, height: 8)
                .overlay(Circle().strokeBorder(Color.black, lineWidth: 1.5))
                .offset(x: -6, y: 6)
            }
          }
      }
      .menuOrder(.fixed)
      .padding(3)
      .background(Color.white.opacity(0.08), in: Capsule())
      .glassEffect(.regular, in: Capsule())
      .accessibilityLabel("More")
      .accessibilityValue(recording ? "Recording" : (hasBadge ? "Needs attention" : ""))
      .accessibilityIdentifier("DeviceControls.More")
    }
  }

  private func expandedRailButton(
    symbol: String,
    label: String,
    identifier: String,
    action: @escaping () -> Void
  ) -> some View {
    Button {
      ADEHaptics.light()
      action()
    } label: {
      Image(systemName: symbol)
        .font(.system(size: 16, weight: .semibold))
        .foregroundStyle(.white.opacity(0.92))
        .frame(width: 44, height: 44)
        .contentShape(Circle())
    }
    .buttonStyle(DeviceControlPressStyle())
    .accessibilityLabel(label)
    .accessibilityIdentifier(identifier)
  }

  private func controlCenterLeadButton(_ lead: DeviceControlItem, compact: Bool) -> some View {
    let isControllingPill = lead.isControlling
    let fillColor: Color = {
      if isControllingPill { return ADEColor.warning.opacity(0.18) }
      if lead.tint == ADEColor.warning { return ADEColor.warning }
      return ADEColor.accentBright
    }()
    let foreground: Color = isControllingPill ? ADEColor.warning : .black

    return button(lead) {
      HStack(spacing: 8) {
        if lead.busy {
          ProgressView()
            .controlSize(.small)
            .tint(foreground)
        } else {
          Image(systemName: lead.symbol)
            .font(.system(size: compact ? 15 : 16, weight: .semibold))
        }
        Text(lead.title)
          .font(.system(size: compact ? 15 : 16, weight: .semibold))
          .lineLimit(1)
          .minimumScaleFactor(0.85)
      }
      .foregroundStyle(foreground)
      .frame(maxWidth: .infinity, minHeight: compact ? 44 : 48)
      .background(fillColor, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
      .overlay {
        if isControllingPill {
          RoundedRectangle(cornerRadius: 14, style: .continuous)
            .strokeBorder(ADEColor.warning.opacity(0.55), lineWidth: 1.5)
        }
      }
    }
  }

  private func controlCenterTile(
    _ item: DeviceControlItem,
    height: CGFloat,
    centered: Bool
  ) -> some View {
    HStack(spacing: 9) {
      if centered { Spacer(minLength: 0) }
      if item.busy {
        ProgressView()
          .controlSize(.small)
          .tint(.white)
          .frame(width: 20, height: 20)
      } else {
        Image(systemName: item.symbol)
          .font(.system(size: 15, weight: .medium))
          .foregroundStyle(item.isOn ? ADEColor.accentBright : item.tint.opacity(0.92))
          .frame(width: 20, height: 20)
      }
      Text(item.title)
        .font(.subheadline.weight(.medium))
        .foregroundStyle(item.isOn ? ADEColor.accentBright : (item.tint == .white ? Color.white.opacity(0.92) : item.tint))
        .lineLimit(1)
        .minimumScaleFactor(0.82)
      Spacer(minLength: 0)
    }
    .padding(.horizontal, centered ? 8 : 13)
    .frame(maxWidth: .infinity, minHeight: height, maxHeight: height)
    .background(
      item.isOn ? ADEColor.accent.opacity(0.22) : Color.white.opacity(0.09),
      in: RoundedRectangle(cornerRadius: 13, style: .continuous)
    )
    .overlay {
      RoundedRectangle(cornerRadius: 13, style: .continuous)
        .strokeBorder(
          item.isOn ? ADEColor.accentBright.opacity(0.75) : Color.white.opacity(0.08),
          lineWidth: item.isOn ? 1.25 : 0.75
        )
    }
    .contentShape(RoundedRectangle(cornerRadius: 13, style: .continuous))
    .dynamicTypeSize(...DynamicTypeSize.xLarge)
  }

  // MARK: Bar

  private func bar(axis: Axis, length: CGFloat) -> some View {
    let fit = DeviceControlFit(items: items, length: length, titles: axis == .horizontal, fixed: 3)
    let stack = axis == .horizontal
      ? AnyLayout(HStackLayout(spacing: 0))
      : AnyLayout(VStackLayout(spacing: 0))
    return stack {
      ForEach(fit.shown) { item in
        let titled = fit.titled && item.showsTitle
        button(item) {
          DeviceControlLabel(
            title: item.title, symbol: item.symbol, tint: item.tint,
            isOn: item.isOn, busy: item.busy, style: titled ? .titled : .symbol
          )
        }
      }
      moreMenu(fit.overflow, style: .symbol)
      hideButton(style: .symbol, symbol: axis == .horizontal ? "chevron.down" : "chevron.right")
      closeButton
    }
    .padding(DeviceControlFit.padding / 2)
    .background(Color.black.opacity(0.35), in: Capsule())
    .glassEffect(.regular, in: Capsule())
    .accessibilityElement(children: .contain)
    .accessibilityLabel("Device controls")
  }

  // MARK: Folded half (legacy / AppControl)

  private static var cell: CGSize { CGSize(width: 104, height: 108) }

  /// Keep the viewer actions together above the device keys. A short
  /// half (keyboard or comparison) falls back to a single compact bar.
  @ViewBuilder
  private var half: some View {
    let area = layout.controls.size
    let count = items.count  // lead moves to the header, More takes its place
    let columns = max(1, min(5, Int((area.width - 24) / Self.cell.width)))
    let rows = max(1, (count + columns - 1) / columns)
    let perRow = (count + rows - 1) / rows
    if onBlack, let lead = items.first, lead.id == "lead", area.width >= 270,
       CGFloat(rows) * Self.cell.height + 92 <= area.height {
      VStack(spacing: 20) {
        HStack(spacing: 8) {
          button(lead) {
            Label(lead.title, systemImage: lead.symbol)
              .font(.subheadline.weight(.semibold))
              .lineLimit(1)
              .minimumScaleFactor(0.8)
              .padding(.horizontal, 18)
              .frame(minHeight: 44)
              .foregroundStyle(.black)
              .background(lead.tint == .white ? ADEColor.accentBright : lead.tint, in: Capsule())
          }
          Spacer(minLength: 0)
          hideButton(style: .symbol, symbol: "chevron.down")
            .background(.white.opacity(0.12), in: Circle())
          closeButton.background(.white.opacity(0.12), in: Circle())
        }
        .padding(.horizontal, 12)
        VStack(spacing: 0) {
          ForEach(0..<rows, id: \.self) { row in
            HStack(spacing: 0) {
              ForEach(items.dropFirst().dropFirst(row * perRow).prefix(perRow)) { item in
                button(item) {
                  DeviceControlLabel(
                    title: item.title, symbol: item.symbol, tint: item.tint,
                    isOn: item.isOn, busy: item.busy, style: .cell
                  )
                }
              }
              if row == rows - 1 { moreMenu([], style: .cell) }
            }
          }
        }
      }
      .frame(width: min(area.width - 16, max(300, CGFloat(perRow) * Self.cell.width)))
      .accessibilityElement(children: .contain)
      .accessibilityLabel("Device controls")
    } else {
      bar(axis: .horizontal, length: area.width - 12)
    }
  }

  private var closeButton: some View {
    Button(action: onClose) {
      DeviceControlLabel(title: "Close", symbol: "xmark", style: .symbol)
    }
    .buttonStyle(DeviceControlPressStyle())
    .accessibilityLabel("Close viewer")
    .accessibilityIdentifier(closeID)
  }

  // MARK: Parts

  private func button(_ item: DeviceControlItem, @ViewBuilder label: () -> some View) -> some View {
    Button {
      ADEHaptics.light()
      item.action()
    } label: {
      label()
    }
    .buttonStyle(DeviceControlPressStyle())
    .disabled(item.busy)
    .opacity(item.dimmed ? 0.38 : 1)
    .accessibilityLabel(item.title)
    .accessibilityValue(item.busy ? "Working" : (item.dimmed ? "Not available" : ""))
    .accessibilityHint(item.hint)
    .accessibilityAddTraits(item.isOn ? .isSelected : [])
    .accessibilityShowsLargeContentViewer { Label(item.title, systemImage: item.symbol) }
    .accessibilityIdentifier(item.identifier ?? "DeviceControls.\(item.id)")
  }

  private func moreMenu(_ overflow: [DeviceControlItem], style: DeviceControlLabel.Style) -> some View {
    ADEMenu {
      if !overflow.isEmpty {
        Section { DeviceControlOverflowRows(items: overflow) }
      }
      more()
    } label: {
      DeviceControlLabel(
        title: "More", symbol: "ellipsis",
        // Work that the bar does not show still shows that it runs.
        busy: overflow.contains(where: \.busy),
        style: style
      )
      .overlay(alignment: .top) {
        if recording || centerMeta?.hasBadge == true {
          Circle()
            .fill(ADEColor.danger)
            .frame(width: 7, height: 7)
            .offset(x: 11, y: 10)
        }
      }
    }
    .menuOrder(.fixed)
    .accessibilityLabel("More")
    .accessibilityValue(recording ? "Recording" : "")
    .accessibilityShowsLargeContentViewer { Label("More", systemImage: "ellipsis") }
    .accessibilityIdentifier("DeviceControls.More")
  }

  private func hideButton(style: DeviceControlLabel.Style, symbol: String) -> some View {
    Button {
      ADEHaptics.light()
      onHide()
    } label: {
      DeviceControlLabel(title: "Hide", symbol: symbol, style: style)
    }
    .buttonStyle(DeviceControlPressStyle())
    .accessibilityLabel("Hide controls")
    .accessibilityShowsLargeContentViewer { Label("Hide controls", systemImage: symbol) }
    .accessibilityIdentifier("DeviceControls.Hide")
  }
}

// MARK: - Isolated Speed Telemetry Footer

/// Observes `AppleStreamSpeedStore` in its own leaf view so 4 Hz fps/rtt ticks
/// re-render ONLY this single caption line and never the Control Center buttons.
private struct DeviceControlSpeedFooter: View {
  let hostLabel: String?
  @ObservedObject var store: AppleStreamSpeedStore

  var body: some View {
    let parts = [
      hostLabel,
      store.speed.fps.map { "\($0) fps" },
      store.speed.rttMs.map { "\(Int($0.rounded())) ms" },
    ].compactMap { $0 }.filter { !$0.isEmpty }
    if !parts.isEmpty {
      Text(parts.joined(separator: " · "))
        .font(.caption.monospacedDigit())
        .foregroundStyle(.white.opacity(0.48))
        .lineLimit(1)
    }
  }
}

/// One control's face: the symbol alone, the symbol with its title beside it,
/// or the title under it in the fold's grid.
struct DeviceControlLabel: View {
  enum Style { case symbol, titled, cell }

  let title: String
  let symbol: String
  var tint: Color = .white
  var isOn = false
  var busy = false
  let style: Style

  var body: some View {
    Group {
      switch style {
      case .symbol:
        face.frame(width: DeviceControlFit.slot, height: DeviceControlFit.slot)
      case .titled:
        HStack(spacing: 7) {
          face
          Text(title)
            .font(.subheadline.weight(.semibold))
            .lineLimit(1)
            .minimumScaleFactor(0.75)
        }
        .padding(.horizontal, 10)
        .frame(width: DeviceControlFit.titledSlot, height: DeviceControlFit.slot)
      case .cell:
        VStack(spacing: 9) {
          face.frame(width: 58, height: 58)
            .background(tint.opacity(tint == .white ? 0.12 : 0.2), in: Circle())
          Text(title)
            .font(.footnote.weight(.medium))
            .foregroundStyle(tint == .white ? Color.white.opacity(0.9) : tint)
            .lineLimit(1)
            .minimumScaleFactor(0.75)
        }
        .frame(width: 104, height: 108)
      }
    }
    .foregroundStyle(tint)
    .contentShape(Rectangle())
    // The bar's slots do not grow; a long press shows the title large.
    .dynamicTypeSize(...DynamicTypeSize.xLarge)
  }

  @ViewBuilder
  private var face: some View {
    if busy {
      ProgressView()
        .controlSize(.small)
        .tint(.white)
    } else {
      Image(systemName: symbol)
        .font(.system(size: style == .cell ? 23 : 17, weight: .medium))
        .foregroundStyle(isOn ? Color.black : tint)
        .frame(width: 34, height: 34)
        .background(isOn ? Color.white : .clear, in: Circle())
    }
  }
}

struct DeviceControlPressStyle: ButtonStyle {
  func makeBody(configuration: Configuration) -> some View {
    configuration.label
      .opacity(configuration.isPressed ? 0.45 : 1)
  }
}

// MARK: - The tool hold

/// The chat's own hold on the device (`workTools`), as the controls read it:
/// an agent that waits for the person, or a hold the person has.
@MainActor
struct DeviceToolHold {
  let platform: DevicePlatform
  let sessionId: String?
  let laneId: String
  let store: WorkChatToolHoldsStore
  let syncService: SyncService

  private var kind: String { platform == .apple ? "ios" : "android" }

  private var record: WorkToolHoldRecord? {
    guard let sessionId = supportedSession else { return nil }
    return store.hold(sessionId: sessionId, kind: kind)
  }

  private var supportedSession: String? {
    guard let sessionId, !sessionId.isEmpty, syncService.supportsWorkToolHolds(sessionId: sessionId) else { return nil }
    return sessionId
  }

  var isHeld: Bool { record?.isHeld == true }
  var isWaiting: Bool { record?.isWaiting == true }
  var reason: String? { nonEmptyTrimmed(record?.reason) }

  func refresh() async {
    guard let sessionId = supportedSession else { return }
    await store.refresh(sessionId: sessionId, laneId: laneId, using: syncService)
  }

  func takeOver() async -> Bool {
    guard let sessionId = supportedSession else { return false }
    return await store.takeOver(sessionId: sessionId, kind: kind, laneId: laneId, using: syncService)
  }

  func handBack() {
    releaseServerToolHoldIfHeld(sessionId: sessionId, kind: kind, laneId: laneId, using: syncService)
  }
}
