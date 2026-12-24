import SwiftUI

// MARK: - Agent list

/// The chats in one status across every project, as one card that fills the
/// room it is given and scrolls inside itself (a soft fade at the bottom while
/// more rows wait below). The filter row above names the status and its
/// count, so the card has no header of its own.
struct DuoAgentList: View {
  let filter: HubRosterFilter
  let items: [DuoNeedsYouItem]
  let onOpen: (DuoNeedsYouItem) -> Void
  /// Reads these chats from the phone's own copy before a tap opens one: the
  /// first rows, and at once the row under a finger.
  var onWarm: ([DuoNeedsYouItem], TaskPriority) -> Void = { _, _ in }
  @Environment(\.hubAwayMachines) private var awayMachines

  var body: some View {
    Group {
      if items.isEmpty {
        DuoHomeWidgetEmptyState(
          symbol: filter == .needsYou ? "checkmark" : filter.systemImage,
          title: filter == .needsYou ? "All clear" : filter.emptyTitle,
          message: filter == .needsYou ? "No agents need your attention." : filter.emptyMessage,
          tint: filter == .needsYou ? ADEColor.success : (filter.tone.map(activityToneColor) ?? ADEColor.textMuted)
        )
      } else {
        let computers = hubAgentRowComputers(items, away: awayMachines)
        DuoWidgetList {
          LazyVStack(spacing: 0) {
            ForEach(Array(items.enumerated()), id: \.element.id) { index, item in
              VStack(spacing: 0) {
                DuoWidgetChatRow(
                  item: item,
                  computer: computers[item.id],
                  action: { onOpen(item) },
                  onTouchDown: { onWarm([item], .userInitiated) }
                )
                if index < items.count - 1 {
                  Divider()
                    .padding(.leading, DuoWidgetRowMetrics.textInset)
                }
              }
            }
          }
          .padding(.top, 6)
        }
        // A new status starts at its top.
        .id(filter)
      }
    }
    .onChange(of: items.prefix(6).map(\.id), initial: true) { _, _ in
      onWarm(Array(items.prefix(6)), .utility)
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
    .adeKitCard(padding: nil, radius: 22)
  }
}

/// A widget's scrolling body. While rows continue below the card's edge the
/// last visible one fades out instead of being cut mid-line; at the end of
/// the list (or when everything fits) nothing fades. The fade is the card's own
/// colour over the rows: a mask draws the whole list twice on every frame.
struct DuoWidgetList<Content: View>: View {
  @ViewBuilder var content: () -> Content
  @State private var hasMoreBelow = false

  var body: some View {
    ScrollView {
      content()
        .padding(.bottom, 6)
    }
    .scrollBounceBehavior(.basedOnSize)
    .scrollIndicators(.hidden)
    .onScrollGeometryChange(for: Bool.self) { geometry in
      geometry.contentOffset.y + geometry.containerSize.height < geometry.contentSize.height - 8
    } action: { _, more in
      hasMoreBelow = more
    }
    .overlay(alignment: .bottom) {
      LinearGradient(colors: [ADEKit.surface.opacity(0), ADEKit.surface], startPoint: .top, endPoint: .bottom)
        .frame(height: 36)
        .opacity(hasMoreBelow ? 1 : 0)
        .allowsHitTesting(false)
    }
  }
}

/// A quiet card or an unselected detail. Keep the text measure short on iPad
/// and let the content scroll if a keyboard or large type leaves little height.
struct DuoHomeWidgetEmptyState: View {
  let symbol: String
  let title: String
  let message: String
  var tint: Color = ADEColor.success

  var body: some View {
    DuoLocalFoldReader { fold, size, _ in
      // A full-height detail (Lanes or PRs) can span the horizontal fold.
      // Center its prompt on the upper display, clear of the hinge.
      let height = if case .stacked(let rect) = fold, rect.minY > 0 {
        min(size.height, rect.minY)
      } else {
        size.height
      }
      ScrollView {
        VStack(spacing: 14) {
          Image(systemName: symbol)
            .font(.title2.weight(.medium))
            .foregroundStyle(tint)
            .frame(minWidth: 54, minHeight: 54)
            .background(tint.opacity(0.10), in: Circle())
            .overlay(Circle().strokeBorder(tint.opacity(0.16), lineWidth: 1))
            .accessibilityHidden(true)
          VStack(spacing: 6) {
            Text(title)
              .font(.headline)
              .foregroundStyle(ADEColor.textPrimary)
            Text(message)
              .font(.subheadline)
              .foregroundStyle(ADEColor.textSecondary)
          }
        }
        .multilineTextAlignment(.center)
        .frame(maxWidth: 300)
        .padding(20)
        .frame(maxWidth: .infinity, minHeight: height)
        .accessibilityElement(children: .combine)
      }
      .scrollBounceBehavior(.basedOnSize)
      .frame(height: height)
    }
  }
}

// MARK: - Two pages

/// The Duo's page grammar for a screen with two parts: side by side held
/// landscape, stacked held portrait. A fold makes each part exactly one page;
/// flat, the parts split the screen evenly with a hairline seam.
///
/// One layout for both, not two stacks: a fold or a turn moves the parts and
/// keeps their scroll, what they have open and what is typed in them.
struct DuoTwoPages<First: View, Second: View>: View {
  enum Arrangement {
    /// Side by side when wider than tall, stacked otherwise.
    case automatic
  }

  var fold: Arrangement = .automatic
  /// The share the first part takes when the screen is flat, 0…1.
  var flatShare: CGFloat = 0.5
  /// Keep the parts side by side when the screen is taller than wide, as long
  /// as it is not folded laptop: upright and flat, the inner display
  /// (or an iPad) is the same two columns, just narrower.
  var sideBySideWhenUpright = false
  /// In laptop mode the keyboard can cover the lower page. Give that page
  /// the available height; the first part waits out of view.
  var collapseTop = false
  @ViewBuilder var first: () -> First
  @ViewBuilder var second: () -> Second

  var body: some View {
    DuoLocalFoldReader { fold, size, landscape in
      // The keyboard can leave the fold outside this reader's bounds.
      let sideBySide = switch fold {
      case .sideBySide: true
      case .stacked: false
      case .none: !collapseTop && (landscape || sideBySideWhenUpright)
      }
      let length = sideBySide ? size.width : size.height
      let edge = sideBySide ? fold.frame?.minX : fold.frame?.minY
      let firstHidden = collapseTop && !sideBySide
      DuoPanesLayout(
        sideBySide: sideBySide,
        firstLength: edge.map { max(0, min($0, length)) } ?? floor(length * flatShare),
        firstHidden: firstHidden
      ) {
        ZStack { first() }
          .frame(maxWidth: .infinity, maxHeight: .infinity)
          .opacity(firstHidden ? 0 : 1)
          .allowsHitTesting(!firstHidden)
          .accessibilityHidden(firstHidden)
          .layoutValue(key: DuoPanesLayout.Slot.self, value: .first)
        if !firstHidden {
          DuoPaneSeam(sideBySide: sideBySide, foldRect: fold.frame)
            .layoutValue(key: DuoPanesLayout.Slot.self, value: .seam)
        }
        ZStack { second() }
          .frame(maxWidth: .infinity, maxHeight: .infinity)
          .layoutValue(key: DuoPanesLayout.Slot.self, value: .second)
      }
    }
  }
}

/// Two parts beside each other, or one above the other, with a seam between
/// them. A layout, not two stacks, so neither part is built again when the
/// display changes shape. On a phone (`isWide` false) each part fills the page.
struct DuoPanesLayout: Layout {
  struct Slot: LayoutValueKey {
    enum Value { case first, seam, second }
    static let defaultValue = Value.first
  }

  var isWide = true
  let sideBySide: Bool
  /// The first part's width beside the second, or its height above it.
  let firstLength: CGFloat
  /// Put away: it keeps its size (its rows and scroll with it), off to the side.
  let firstHidden: Bool

  func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
    proposal.replacingUnspecifiedDimensions()
  }

  func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
    var used: CGFloat = 0
    func place(_ subview: LayoutSubview, at offset: CGFloat, length: CGFloat?) {
      subview.place(
        at: CGPoint(x: bounds.minX + (sideBySide ? offset : 0), y: bounds.minY + (sideBySide ? 0 : offset)),
        proposal: ProposedViewSize(
          width: sideBySide ? length : bounds.width,
          height: sideBySide ? bounds.height : length
        )
      )
    }
    for subview in subviews {
      guard isWide else {
        subview.place(at: bounds.origin, proposal: ProposedViewSize(bounds.size))
        continue
      }
      switch subview[Slot.self] {
      case .first:
        place(subview, at: firstHidden ? -firstLength : 0, length: firstLength)
        if !firstHidden { used = firstLength }
      case .seam:
        let size = subview.sizeThatFits(ProposedViewSize(
          width: sideBySide ? nil : bounds.width, height: sideBySide ? bounds.height : nil
        ))
        place(subview, at: used, length: nil)
        used += sideBySide ? size.width : size.height
      case .second:
        place(subview, at: used, length: max(0, (sideBySide ? bounds.width : bounds.height) - used))
      }
    }
  }
}

// MARK: - Overview list pieces (the CTO overview uses these too)

/// A section header in the overview's inset-grouped lists: the title, its
/// count, and one trailing text action, the way Apple's own lists do it.
struct DuoOverviewSectionHeader: View {
  let title: String
  var count: Int?
  var actionTitle: String?
  var action: () -> Void = {}

  var body: some View {
    HStack(alignment: .firstTextBaseline, spacing: 6) {
      Text(title)
      if let count {
        Text("\(count)")
          .monospacedDigit()
          .foregroundStyle(.tertiary)
      }
      Spacer(minLength: 8)
      if let actionTitle {
        Button(actionTitle, action: action)
          .font(.subheadline)
          .textCase(nil)
          .buttonStyle(.borderless)
      }
    }
  }
}

struct DuoOverviewQuietRow: View {
  let symbol: String
  let title: String
  let detail: String

  var body: some View {
    Label {
      VStack(alignment: .leading, spacing: 2) {
        Text(title)
          .foregroundStyle(ADEColor.textPrimary)
        Text(detail)
          .font(.footnote)
          .foregroundStyle(ADEColor.textSecondary)
      }
    } icon: {
      Image(systemName: symbol)
        .foregroundStyle(ADEColor.success)
    }
    .accessibilityElement(children: .combine)
  }
}

// MARK: - Widget rows (dense)

enum DuoWidgetRowMetrics {
  /// Where a row's text starts: the divider's leading inset.
  static let textInset: CGFloat = 44
}

/// One chat in the Needs you widget: the state glyph, the title (up to two lines),
/// project · lane under it, and how long ago. The glyph carries the state (a
/// red triangle is a failure); the row speaks the word. Taps open the chat.
struct DuoWidgetChatRow: View {
  let item: DuoNeedsYouItem
  /// Its computer does not answer (`hubAgentRowComputers`).
  var computer: WorkRowComputer?
  let action: () -> Void
  var onTouchDown: () -> Void = {}

  private var context: String {
    let project = item.project.displayName
    guard let lane = item.lane?.name.trimmingCharacters(in: .whitespacesAndNewlines),
          !lane.isEmpty else { return project }
    return "\(project) · \(lane)"
  }

  var body: some View {
    Button(action: action) {
      HStack(spacing: 0) {
        HubStateGlyph(state: item.boardState, size: 12)
          .frame(width: DuoWidgetRowMetrics.textInset - 16, alignment: .center)
        VStack(alignment: .leading, spacing: 3) {
          HStack(alignment: .firstTextBaseline, spacing: 8) {
            // Two lines before it truncates: the column is narrow beside the
            // project grid (an iPad held portrait), and one line cut most
            // titles to a few words.
            Text(item.row.title)
              .font(.subheadline)
              .foregroundStyle(ADEColor.textPrimary)
              .lineLimit(2)
              .frame(maxWidth: .infinity, alignment: .leading)
            HubChatActivityLabel(chatId: item.row.chat.id, fallbackAt: item.row.chat.lastActivityAt) { activity in
              Text(activity)
                .font(.caption.monospacedDigit())
                .foregroundStyle(ADEColor.textMuted)
                .lineLimit(1)
                .fixedSize()
            }
          }
          Text(context)
            .font(.caption)
            .foregroundStyle(ADEColor.textSecondary)
            .lineLimit(1)
          if let note = computer?.note { WorkComputerNoteText(note: note) }
        }
      }
      .padding(.leading, 16)
      .padding(.trailing, 16)
      .padding(.vertical, 9)
      .frame(minHeight: 44)
      .opacity(computer?.rowOpacity ?? 1)
      .contentShape(Rectangle())
    }
    .buttonStyle(DuoWidgetRowButtonStyle(onTouchDown: onTouchDown))
    .accessibilityLabel("\(item.row.title), \(item.stateLabel ?? item.boardState.accessibilityLabel), \(context)")
    .accessibilityHint(computer?.hint ?? "Opens the chat.")
  }
}

/// One machine in the Machines widget, on one line: its glyph and name, then
/// a status dot and either how many agents run there or its state word. This phone's machine
/// carries the checkmark. The full summary (projects too) is spoken.
struct DuoWidgetMachineRow: View {
  let machine: DuoHomeMachine
  let action: () -> Void

  /// The dot's colour already says the machine is up, so a machine with
  /// agents running says how many; otherwise its state word.
  private var shortStatus: String {
    machine.workingCount > 0 ? "\(machine.workingCount) working" : machine.statusWord
  }

  var body: some View {
    Button(action: action) {
      HStack(spacing: 0) {
        Image(systemName: machineSymbol(machineKey: machine.isFocused ? nil : machine.id, name: machine.name))
          .font(.subheadline)
          .foregroundStyle(ADEColor.textSecondary)
          .frame(width: DuoWidgetRowMetrics.textInset - 16, alignment: .center)
        Text(machine.name)
          .font(.subheadline)
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(1)
        Spacer(minLength: 10)
        // A few words at most: it keeps its width and the name gives way.
        HStack(spacing: 5) {
          ADEKitDot(tone: machine.tone, size: 6)
          Text(shortStatus)
            .lineLimit(1)
        }
        .fixedSize()
        .font(.caption)
        .foregroundStyle(ADEColor.textSecondary)
        Image(systemName: "checkmark")
          .font(.caption.weight(.bold))
          .foregroundStyle(ADEColor.accent)
          .frame(width: 22, alignment: .trailing)
          .opacity(machine.isFocused ? 1 : 0)
          .accessibilityHidden(true)
      }
      .padding(.horizontal, 16)
      .frame(minHeight: 40)
      .contentShape(Rectangle())
    }
    .buttonStyle(DuoWidgetRowButtonStyle())
    .accessibilityLabel(
      machine.isFocused
        ? "\(machine.name), this phone's machine, \(machine.summary)"
        : "\(machine.name), \(machine.summary)"
    )
    .accessibilityHint("Opens connection settings.")
  }
}

/// A widget row's pressed state: the row's own band, briefly tinted.
private struct DuoWidgetRowButtonStyle: ButtonStyle {
  var onTouchDown: () -> Void = {}

  func makeBody(configuration: Configuration) -> some View {
    configuration.label
      .background(Color.primary.opacity(configuration.isPressed ? 0.06 : 0))
      .onChange(of: configuration.isPressed) { _, pressed in
        if pressed { onTouchDown() }
      }
  }
}
