import SwiftUI

// The controls of the simulator's and the emulator's live view. One list of
// items draws as a compact bar under or beside the picture, or as a grid on
// the free half of a folded Duo. What does not fit goes to the More menu, so
// every item is in exactly one place and every pose has all of them.

// MARK: - Items

struct DeviceControlItem: Identifiable {
  let id: String
  let title: String
  let symbol: String
  var tint: Color = .white
  var isOn = false
  /// Not available now. A tap still runs `action`, which says why.
  var dimmed = false
  var busy = false
  /// The bar writes the title beside the symbol when it has room.
  var showsTitle = false
  /// The order items leave a short bar: the highest first. 0 never leaves.
  var priority = 0
  /// False: only the fold's grid has room for it; the bar leaves it to More.
  var inBar = true
  var hint = ""
  var identifier: String?
  let action: () -> Void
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
  let onHide: () -> Void
  let onClose: () -> Void
  let closeID: String
  /// The More menu's rows, after the items that did not fit.
  @ViewBuilder let more: () -> More

  var body: some View {
    switch layout.placement {
    case .bottom:
      bar(axis: .horizontal, length: layout.controls.width - 12)
    case .side:
      bar(axis: .vertical, length: layout.controls.height - 12)
    case .half:
      half
    }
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

  // MARK: Folded half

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
    .opacity(item.dimmed ? 0.4 : 1)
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
        if recording {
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

private struct DeviceControlPressStyle: ButtonStyle {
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
