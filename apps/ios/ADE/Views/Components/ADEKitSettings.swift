import Foundation
import SwiftUI

// The settings pieces of ADEKit: the page, sections, rows and links every
// Settings page is built from, after the desktop's `SettingsModern.tsx` and
// `SettingsRows.tsx`, so the phone's pages read like the desktop's.

extension EnvironmentValues {
  /// Opt in where the page can reflow its controls below larger labels.
  @Entry var adaptiveSettingsText = false
}

// MARK: - Settings page (desktop ModernPage / ModernSection / ModernRows / ModernRow)

/// One calm scrolling column of sections on the page background, under a
/// compact inline bar title and the page's one-line description, as the
/// desktop's settings pages open ("Chat" / "How the chat transcript reads…").
///
/// `maxWidth` keeps the column at a reading width on a wide window (the Duo
/// open) and centers it; pass `nil` for a page that fills the width, such as a
/// grid. `showsBarTitle: false` keeps the title for VoiceOver and the back
/// button but draws nothing in the bar, for a page whose hero shows the name.
/// Pass `backdrop: nil` for the plain page colour.
struct ADESettingsPage<Content: View>: View {
  let title: String
  var subtitle: String?
  var scrollToId: String? = nil
  var onScrolled: (() -> Void)? = nil
  var maxWidth: CGFloat? = ADESettingsPageLayout.readingWidth
  var showsBarTitle: Bool = true
  var backdrop: ADEBackdropStyle? = .subtle
  @ViewBuilder var content: () -> Content
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    ScrollViewReader { proxy in
      ScrollView {
        VStack(alignment: .leading, spacing: ADEKit.sectionGap) {
          if let subtitle, !subtitle.isEmpty {
            ADESettingsPageIntro(text: subtitle)
          }
          content()
        }
        .frame(maxWidth: maxWidth ?? .infinity, alignment: .leading)
        .frame(maxWidth: .infinity)
        .padding(.horizontal, 16)
        .padding(.top, showsBarTitle ? ADESettingsPageLayout.topInset : 2)
        .padding(.bottom, 36)
      }
      .scrollIndicators(.hidden)
      .onAppear { scrollIfRequested(proxy) }
      .onChange(of: scrollToId) { _, _ in scrollIfRequested(proxy) }
      .onChange(of: SettingsLinkFocus.shared.drawn) { _, drawn in
        if drawn { scroll(proxy, to: SettingsLinkFocus.scrollId) { SettingsLinkFocus.shared.finish() } }
      }
    }
    .background {
      if let backdrop {
        ADEAtmosphericBackdrop(style: backdrop)
      } else {
        ADEColor.pageBackground.ignoresSafeArea()
      }
    }
    .adeSettingsPageTitle(title, showsBarTitle: showsBarTitle)
  }

  private func scrollIfRequested(_ proxy: ScrollViewProxy) {
    guard let target = scrollToId, !target.isEmpty else { return }
    scroll(proxy, to: target, then: onScrolled)
  }

  private func scroll(_ proxy: ScrollViewProxy, to target: String, then done: (() -> Void)? = nil) {
    DispatchQueue.main.async {
      if reduceMotion {
        proxy.scrollTo(target, anchor: .top)
      } else {
        withAnimation(.easeInOut(duration: 0.25)) {
          proxy.scrollTo(target, anchor: .top)
        }
      }
      done?()
    }
  }
}

/// The heading or row a settings link names, by its title on this phone. The
/// page scrolls to it once, when it is first drawn: many rows wait for a
/// computer's answer.
@MainActor @Observable
final class SettingsLinkFocus {
  static let shared = SettingsLinkFocus()
  static let scrollId = "settings-link-focus"
  private(set) var titles: Set<String> = []
  fileprivate(set) var drawn = false

  func request(_ titles: Set<String>) {
    drawn = false
    self.titles = titles
  }

  /// Once: a row drawn again later (a refresh, Back) must not scroll. The
  /// scroll still needs its target, so this waits until it ends.
  fileprivate func finish() {
    let done = titles
    Task {
      try? await Task.sleep(for: .milliseconds(500))
      if titles == done { request([]) }
    }
  }
}

struct SettingsLinkTarget: ViewModifier {
  let title: String?

  func body(content: Content) -> some View {
    content.background(alignment: .top) {
      if let title, SettingsLinkFocus.shared.titles.contains(title) {
        Color.clear
          .frame(height: 1)
          .id(SettingsLinkFocus.scrollId)
          .onAppear { SettingsLinkFocus.shared.drawn = true }
      }
    }
  }
}

/// The shared measures of a settings page's column.
enum ADESettingsPageLayout {
  /// The widest a single-column page reads well; wider windows center it.
  static let readingWidth: CGFloat = 720
  /// The gap under the inline bar before the first line of the page.
  static let topInset: CGFloat = 4
}

private let adeShortRelativeFormatterLock = NSLock()
private let adeShortRelativeFormatter: RelativeDateTimeFormatter = {
  let formatter = RelativeDateTimeFormatter()
  formatter.unitsStyle = .short
  return formatter
}()

/// Short relative timestamp shared across Settings rows ("just now", "2m ago").
func adeShortRelativeTime(_ date: Date) -> String {
  let age = abs(Date().timeIntervalSince(date))
  guard age >= 5 else { return "just now" }
  adeShortRelativeFormatterLock.lock()
  defer { adeShortRelativeFormatterLock.unlock() }
  return adeShortRelativeFormatter.localizedString(for: date, relativeTo: Date())
}

/// The page's one-line description, at the top of the page under the inline
/// bar title: the desktop's compact muted 13pt line, not a paragraph.
struct ADESettingsPageIntro: View {
  let text: String

  var body: some View {
    Text(text)
      .font(.system(size: 13))
      .foregroundStyle(ADEColor.textSecondary)
      .fixedSize(horizontal: false, vertical: true)
      .frame(maxWidth: .infinity, alignment: .leading)
      // Introduces the first section, so it sits closer to it than the gap
      // between two sections.
      .padding(.bottom, -6)
  }
}

extension ADESettingsPage {
  /// One of Settings' pages, under its compact inline title.
  init(
    route: SettingsRoute,
    scrollToId: String? = nil,
    onScrolled: (() -> Void)? = nil,
    maxWidth: CGFloat? = ADESettingsPageLayout.readingWidth,
    showsBarTitle: Bool = true,
    backdrop: ADEBackdropStyle? = .subtle,
    @ViewBuilder content: @escaping () -> Content
  ) {
    self.init(
      title: route.title,
      subtitle: nil,
      scrollToId: scrollToId,
      onScrolled: onScrolled,
      maxWidth: maxWidth,
      showsBarTitle: showsBarTitle,
      backdrop: backdrop,
      content: content
    )
  }
}

extension View {
  /// The settings page title bar: a compact inline title, the glass bar, and
  /// Close where the stack has one. For a page that draws its own scroll view
  /// or List instead of `ADESettingsPage`, with `ADESettingsPageIntro` first in it.
  ///
  /// `showsBarTitle: false` (or an empty title) leaves the bar empty while
  /// `navigationTitle` still names the page for VoiceOver and the back button.
  func adeSettingsPageTitle(_ title: String, showsBarTitle: Bool = true) -> some View {
    adeNavigationGlass()
      .navigationTitle(title)
      .modifier(ADESettingsTitleDisplay(title: title, showsBarTitle: showsBarTitle && !title.isEmpty))
      .settingsPageClose()
  }
}

/// Settings titles sit inline in the bar: a large title spent ~90pt of each
/// page on its name. At the accessibility text sizes the inline title cuts a
/// long name to "Deleted & arc…", so there the page draws its own large title,
/// which wraps; the bar keeps `navigationTitle` for the collapsed title.
private struct ADESettingsTitleDisplay: ViewModifier {
  let title: String
  let showsBarTitle: Bool
  @Environment(\.dynamicTypeSize) private var dynamicTypeSize

  func body(content: Content) -> some View {
    if !showsBarTitle {
      content
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
          // A principal item replaces the bar's title; the page's hero
          // already shows the name.
          ToolbarItem(placement: .principal) {
            Color.clear.frame(width: 1, height: 1).accessibilityHidden(true)
          }
        }
    } else if dynamicTypeSize.isAccessibilitySize {
      content
        .navigationBarTitleDisplayMode(.large)
        .toolbar {
          ToolbarItem(placement: .largeTitle) {
            Text(title)
              .font(.largeTitle.weight(.bold))
              .foregroundStyle(ADEColor.textPrimary)
              .lineLimit(3)
              .minimumScaleFactor(0.75)
              .fixedSize(horizontal: false, vertical: true)
              .frame(maxWidth: .infinity, alignment: .leading)
              .accessibilityAddTraits(.isHeader)
          }
        }
    } else {
      content.navigationBarTitleDisplayMode(.inline)
    }
  }
}

/// The desktop settings tones (`SETTINGS_TONES` in `SettingsRows.tsx`): one
/// hue per kind of thing, mixed down to a soft tile behind its glyph, so a long
/// page scans by shape and colour the same way on both.
enum ADESettingsTint: Equatable {
  case accent, blue, green, amber, red, violet, pink, teal, orange, slate

  var color: Color {
    switch self {
    case .accent: return ADEColor.accent
    case .blue: return Color(red: 0x5B / 255, green: 0x8C / 255, blue: 1)
    case .green: return Color(red: 0x34 / 255, green: 0xC7 / 255, blue: 0x7B / 255)
    case .amber: return Color(red: 0xF5 / 255, green: 0xA5 / 255, blue: 0x24 / 255)
    case .red: return Color(red: 0xF0 / 255, green: 0x61 / 255, blue: 0x6D / 255)
    case .violet: return Color(red: 0xA7 / 255, green: 0x8B / 255, blue: 0xFA / 255)
    case .pink: return Color(red: 0xEC / 255, green: 0x6F / 255, blue: 0xB0 / 255)
    case .teal: return Color(red: 0x2B / 255, green: 0xC2 / 255, blue: 0xB2 / 255)
    case .orange: return Color(red: 0xF2 / 255, green: 0x84 / 255, blue: 0x4B / 255)
    case .slate: return Color(red: 0x8C / 255, green: 0x93 / 255, blue: 0xA8 / 255)
    }
  }
}

/// A glyph on a tile of its tone. Soft (desktop `SettingsRowIcon`): 15% of
/// the tone behind it, a 22% edge. Solid: a white glyph on the tone's
/// gradient, as a settings list's rows carry them, so each page is found by
/// colour and shape before its name.
struct ADESettingsIconTile: View {
  let symbol: String
  var tint: ADESettingsTint = .accent
  var size: CGFloat = 30
  var solid = false

  var body: some View {
    if solid {
      let shape = RoundedRectangle(cornerRadius: size * 0.27, style: .continuous)
      Image(systemName: symbol)
        .symbolVariant(.fill)
        .font(.system(size: size * 0.5, weight: .semibold))
        .foregroundStyle(.white)
        .frame(width: size, height: size)
        .background(
          LinearGradient(colors: [tint.color, tint.color.mix(with: .black, by: 0.22)], startPoint: .top, endPoint: .bottom),
          in: shape
        )
        .overlay(shape.strokeBorder(Color.white.opacity(0.14), lineWidth: 0.75))
        .accessibilityHidden(true)
    } else {
      let shape = RoundedRectangle(cornerRadius: size * 0.3, style: .continuous)
      Image(systemName: symbol)
        .font(.system(size: size * 0.5, weight: .medium))
        .foregroundStyle(tint.color)
        .frame(width: size, height: size)
        .background(tint.color.opacity(0.15), in: shape)
        .overlay(shape.strokeBorder(tint.color.opacity(0.22), lineWidth: 1))
        .accessibilityHidden(true)
    }
  }
}

/// A section: title, at most one hint line, an optional trailing control, then
/// its content (usually `ADESettingsRows`).
struct ADESettingsSection<Content: View, Trailing: View>: View {
  var title: String?
  var hint: String?
  /// A tinted tile before the heading (desktop `ModernSection` `icon`).
  var symbol: String?
  var tint: ADESettingsTint = .accent
  @ViewBuilder var trailing: () -> Trailing
  @ViewBuilder var content: () -> Content

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      if title != nil || hint != nil {
        ADESettingsHeader(title: title, hint: hint, symbol: symbol, tint: tint, trailing: trailing)
          .modifier(SettingsLinkTarget(title: title))
      }
      content()
    }
    .frame(maxWidth: .infinity, alignment: .leading)
  }
}

extension ADESettingsSection where Trailing == EmptyView {
  init(_ title: String? = nil, hint: String? = nil, symbol: String? = nil, tint: ADESettingsTint = .accent, @ViewBuilder content: @escaping () -> Content) {
    self.init(title: title, hint: hint, symbol: symbol, tint: tint, trailing: { EmptyView() }, content: content)
  }
}

extension ADESettingsSection {
  init(_ title: String?, hint: String? = nil, symbol: String? = nil, tint: ADESettingsTint = .accent, @ViewBuilder trailing: @escaping () -> Trailing, @ViewBuilder content: @escaping () -> Content) {
    self.init(title: title, hint: hint, symbol: symbol, tint: tint, trailing: trailing, content: content)
  }
}

/// Groups rows in one panel with hairline dividers between them. Each direct
/// child (including each `ForEach` element) is one row.
struct ADESettingsRows<Content: View>: View {
  @ViewBuilder var content: () -> Content

  var body: some View {
    ADESettingsDividedRows(content: content)
      .adeKitCard(padding: nil)
  }
}

/// Rows with hairlines between them and no panel of their own: the rows of
/// `ADESettingsRows`, and those a fold inside one opens.
struct ADESettingsDividedRows<Content: View>: View {
  @ViewBuilder var content: () -> Content

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      Group(subviews: content()) { subviews in
        ForEach(Array(subviews.enumerated()), id: \.element.id) { index, subview in
          if index > 0 { ADESettingsHairline() }
          subview
        }
      }
    }
  }
}

/// A fold that is one row of `ADESettingsRows`: a full-width header with the
/// kit's quiet chevron, then its content edge to edge. The system style draws
/// a bright chevron and insets the rows inside a second time.
struct ADESettingsDisclosureStyle: DisclosureGroupStyle {
  func makeBody(configuration: Configuration) -> some View {
    ADESettingsDisclosureBody(configuration: configuration)
  }
}

private struct ADESettingsDisclosureBody: View {
  let configuration: DisclosureGroupStyleConfiguration
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.scenePhase) private var scenePhase

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      Button {
        withAnimation(ADEMotion.animation(.snappy(duration: 0.22), reduceMotion: reduceMotion, scenePhase: scenePhase)) {
          configuration.isExpanded.toggle()
        }
      } label: {
        HStack(spacing: 12) {
          configuration.label
          Spacer(minLength: 8)
          Image(systemName: "chevron.down")
            .font(.system(size: 12, weight: .semibold))
            .foregroundStyle(ADEColor.textMuted)
            .rotationEffect(.degrees(configuration.isExpanded ? 180 : 0))
            .accessibilityHidden(true)
        }
        .padding(.horizontal, ADEKit.inset)
        .padding(.vertical, 10)
        .frame(maxWidth: .infinity, minHeight: 48, alignment: .leading)
      }
      .buttonStyle(ADEKitRowButtonStyle())
      .accessibilityValue(configuration.isExpanded ? "Expanded" : "Collapsed")
      if configuration.isExpanded {
        ADESettingsHairline()
        configuration.content
      }
    }
  }
}

/// The rule between two rows of one card, inset to the rows' text.
struct ADESettingsHairline: View {
  @Environment(\.pixelLength) private var pixel

  var body: some View {
    Rectangle()
      .fill(ADEKit.edge)
      .frame(height: pixel)
      .padding(.leading, ADEKit.inset)
      .accessibilityHidden(true)
  }
}

/// One settings row: optional icon, title, optional hint, then the control.
struct ADESettingsRow<Control: View>: View {
  @Environment(\.adaptiveSettingsText) private var adaptive
  @Environment(\.dynamicTypeSize) private var textSize
  let title: String
  var hint: String?
  var symbol: String?
  var titleColor: Color = ADEColor.textPrimary
  /// The tone of the symbol's tile (desktop `ModernRow` `tone`).
  var tint: ADESettingsTint = .slate
  /// The control gets its full width before the text, so a long hint cannot
  /// squeeze a menu's label to "…". Off for a long value, which should give
  /// way to the title instead.
  var sizesControlFirst = true
  /// 32 where the row shares a card with account rows, so their text lines up.
  var symbolSize: CGFloat = 28
  /// Account names can differ only at the end. Allow those rows to wrap in full.
  var titleLineLimit: Int? = 2
  /// Nil lets a hint that must be read in full wrap as far as it needs.
  var hintLineLimit: Int? = 3
  @ViewBuilder var control: () -> Control

  var body: some View {
    let stack = adaptive && textSize.isAccessibilitySize && symbol == nil
    let layout = stack
      ? AnyLayout(VStackLayout(alignment: .leading, spacing: 8))
      : AnyLayout(HStackLayout(spacing: 12))
    layout {
      if let symbol {
        ADESettingsIconTile(symbol: symbol, tint: tint, size: symbolSize)
      }
      VStack(alignment: .leading, spacing: 2) {
        Text(title)
          .font(adaptive ? .subheadline : .system(size: 15))
          .foregroundStyle(titleColor)
          .lineLimit(adaptive && textSize.isAccessibilitySize ? nil : titleLineLimit)
          .fixedSize(horizontal: false, vertical: titleLineLimit == nil || (adaptive && textSize.isAccessibilitySize))
        if let hint, !hint.isEmpty {
          Text(hint)
            .font(adaptive ? .footnote : .system(size: 12.5))
            .foregroundStyle(ADEColor.textSecondary)
            .lineLimit(adaptive && textSize.isAccessibilitySize ? nil : hintLineLimit)
            .fixedSize(horizontal: false, vertical: true)
        }
      }
      // The text takes the row's room before the spacer does; otherwise a
      // hint wrapped at half the row with empty space beside it.
      .layoutPriority(1)
      if !stack { Spacer(minLength: 8) }
      control()
        .layoutPriority(sizesControlFirst ? 2 : 0)
    }
    .padding(.horizontal, ADEKit.inset)
    .padding(.vertical, 11)
    .frame(maxWidth: .infinity, minHeight: 48, alignment: .leading)
    .modifier(SettingsLinkTarget(title: title))
  }
}

extension ADESettingsRow where Control == EmptyView {
  init(_ title: String, hint: String? = nil, symbol: String? = nil, titleColor: Color = ADEColor.textPrimary, tint: ADESettingsTint = .slate) {
    self.init(title: title, hint: hint, symbol: symbol, titleColor: titleColor, tint: tint, control: { EmptyView() })
  }
}

/// A read-only fact: label on the left, value on the right (mono for ids).
struct ADESettingsValueRow: View {
  let title: String
  let value: String
  var hint: String?
  var symbol: String?
  var mono = false
  var tone: ADEKitTone?
  var tint: ADESettingsTint = .slate

  var body: some View {
    ADESettingsRow(title: title, hint: hint, symbol: symbol, tint: tint, sizesControlFirst: false) {
      Text(value)
        .font(mono ? .adeMono(12) : .system(size: 14))
        .foregroundStyle(tone?.color ?? ADEColor.textSecondary)
        .lineLimit(2)
        .multilineTextAlignment(.trailing)
        .truncationMode(.middle)
    }
    .accessibilityElement(children: .combine)
  }
}

/// A row with a switch. The whole row reads as the switch to VoiceOver.
struct ADESettingsToggleRow: View {
  let title: String
  var hint: String?
  @Binding var isOn: Bool
  var tint: Color = ADEColor.accent
  var disabled = false

  var body: some View {
    ADESettingsRow(title: title, hint: hint) {
      Toggle("", isOn: $isOn)
        .labelsHidden()
        .tint(tint)
        .disabled(disabled)
    }
    .accessibilityElement(children: .combine)
    .accessibilityLabel(title)
  }
}

/// The row a section shows while its values load.
struct ADESettingsLoadingRow: View {
  var title = "Loading…"

  var body: some View {
    HStack(spacing: 12) {
      ADELoadingIndicator(compact: true)
      Text(title)
        .font(.subheadline.weight(.medium))
        .foregroundStyle(ADEColor.textSecondary)
        .fixedSize(horizontal: false, vertical: true)
    }
    .padding(.horizontal, ADEKit.inset)
    .padding(.vertical, 11)
    .frame(maxWidth: .infinity, minHeight: 48, alignment: .leading)
  }
}

/// A menu's current choice, then the up-down chevrons that say it opens.
struct ADESettingsMenuLabel: View {
  @Environment(\.adaptiveSettingsText) private var adaptive
  let text: String

  var body: some View {
    HStack(spacing: 5) {
      Text(text)
        .font(adaptive ? .subheadline : .system(size: 14))
        .foregroundStyle(ADEColor.textSecondary)
        .lineLimit(adaptive ? 2 : 1)
      Image(systemName: "chevron.up.chevron.down")
        .font(.system(size: 11, weight: .semibold))
        .foregroundStyle(ADEColor.textMuted)
    }
    .contentShape(Rectangle())
  }
}

/// Opens a Settings page: pushes it, or on the Duo's list column shows it in
/// the page column beside the list (`duoSettingsShow`), which builds the page
/// for `title` itself so it stays live. There the row whose page is showing
/// draws the selection, as Apple Settings' sidebar does.
struct ADESettingsPageLink<Destination: View, Label: View>: View {
  let title: String
  var shape: ADEKitRowButtonStyle.Shape = .row
  @ViewBuilder var destination: () -> Destination
  /// The row, given whether it is the picked one and whether it pushes (and
  /// so carries a chevron).
  @ViewBuilder var label: (_ selected: Bool, _ pushes: Bool) -> Label
  @Environment(\.duoSettingsSelection) private var splitSelection
  @Environment(\.duoSettingsShow) private var splitShow
  @Environment(\.settingsRootPush) private var rootPush

  var body: some View {
    Group {
      if let splitShow {
        Button { splitShow(title) } label: { label(isSelected, false) }
      } else if shape == .sidebar, let rootPush {
        Button { rootPush(title) } label: { label(isSelected, true) }
      } else {
        NavigationLink { destination() } label: { label(isSelected, true) }
      }
    }
    .buttonStyle(ADEKitRowButtonStyle(shape: shape))
    .background {
      if isSelected {
        switch shape {
        case .sidebar: RoundedRectangle(cornerRadius: 9, style: .continuous).fill(ADEColor.accent.opacity(0.16))
        case .row: ADEColor.accent.opacity(0.14)
        }
      }
    }
    .accessibilityAddTraits(isSelected ? [.isSelected] : [])
  }

  private var isSelected: Bool { splitSelection?.wrappedValue == title }
}

/// A row that pushes a page: icon, title, optional value, chevron.
struct ADESettingsLink<Destination: View>: View {
  let title: String
  var hint: String?
  var symbol: String?
  var value: String?
  var tint: ADESettingsTint = .slate
  @ViewBuilder var destination: () -> Destination

  var body: some View {
    ADESettingsPageLink(title: title, destination: destination) { _, _ in
      ADESettingsRow(title: title, hint: hint, symbol: symbol, tint: tint) {
        HStack(spacing: 6) {
          if let value {
            Text(value)
              .font(.system(size: 14))
              .foregroundStyle(ADEColor.textMuted)
              .lineLimit(1)
          }
          ADESettingsChevron()
        }
      }
    }
  }
}

/// A row of the settings sidebar that opens its page: flat on the page, an
/// outline glyph, the picked row on a rounded accent plane.
struct ADESettingsSidebarLink<Destination: View>: View {
  let title: String
  var symbol: String?
  var tint: ADESettingsTint?
  var value: String?
  @ViewBuilder var destination: () -> Destination

  var body: some View {
    ADESettingsPageLink(title: title, shape: .sidebar, destination: destination) { selected, pushes in
      ADESettingsSidebarRow(title: title, symbol: symbol, tint: tint, value: value, selected: selected, showsChevron: pushes)
    }
  }
}

/// One row of the settings sidebar (desktop `SettingsSidebar`): outline glyph,
/// title, an optional quiet value. The picked row turns the accent colour.
struct ADESettingsSidebarRow: View {
  let title: String
  var symbol: String?
  /// Draws the symbol on a solid tile of this colour instead of as an outline.
  var tint: ADESettingsTint?
  var value: String?
  var selected = false
  /// A one-column stack pushes, so the row says so; the two-column window
  /// shows the page beside it instead.
  var showsChevron = true

  var body: some View {
    HStack(spacing: 12) {
      if let symbol, let tint {
        ADESettingsIconTile(symbol: symbol, tint: tint, solid: true)
      } else if let symbol {
        Image(systemName: symbol)
          .font(.system(size: 16, weight: .regular))
          .foregroundStyle(selected ? ADEColor.accent : ADEColor.textSecondary)
          .frame(width: 24)
      }
      Text(title)
        .font(.system(size: 16, weight: selected ? .semibold : .regular))
        .foregroundStyle(selected ? ADEColor.accent : ADEColor.textPrimary)
        .lineLimit(1)
      Spacer(minLength: 8)
      if let value {
        Text(value)
          .font(.system(size: 13.5))
          .foregroundStyle(ADEColor.textMuted)
          .lineLimit(1)
      }
      if showsChevron {
        ADESettingsChevron()
      }
    }
    .padding(.horizontal, 12)
    .frame(maxWidth: .infinity, minHeight: 46, alignment: .leading)
    .contentShape(Rectangle())
  }
}

/// A heading over a run of sidebar rows ("You", "App", "Project: ADE").
struct ADESettingsSidebarGroupLabel: View {
  let text: String

  var body: some View {
    Text(text)
      .font(.system(size: 13, weight: .medium))
      .foregroundStyle(ADEColor.textMuted)
      .lineLimit(1)
      .padding(.horizontal, 12)
      .padding(.top, 14)
      .padding(.bottom, 2)
      .accessibilityAddTraits(.isHeader)
  }
}

/// The trailing chevron of a row that opens something.
struct ADESettingsChevron: View {
  var body: some View {
    Image(systemName: "chevron.right")
      .font(.system(size: 12, weight: .semibold))
      .foregroundStyle(ADEColor.textMuted.opacity(0.7))
      .accessibilityHidden(true)
  }
}

/// A tappable row that runs an action: accent text, or red for a destructive one.
struct ADESettingsActionRow: View {
  @Environment(\.adaptiveSettingsText) private var adaptive
  let title: String
  var symbol: String?
  var destructive = false
  var disabled = false
  let action: () -> Void

  var body: some View {
    Button(action: action) {
      HStack(spacing: 10) {
        if let symbol {
          Image(systemName: symbol)
            .font(.system(size: 14, weight: .medium))
            .frame(width: 22)
        }
        Text(title).font(adaptive ? .subheadline : .system(size: 15))
        Spacer(minLength: 0)
      }
      .foregroundStyle(destructive ? ADEColor.danger : ADEColor.accent)
      .padding(.horizontal, ADEKit.inset)
      .frame(maxWidth: .infinity, minHeight: 48, alignment: .leading)
    }
    .buttonStyle(ADEKitRowButtonStyle())
    .disabled(disabled)
  }
}

/// A one-line notice inside a section: a tone icon and a short message.
struct ADESettingsNotice: View {
  @Environment(\.adaptiveSettingsText) private var adaptive
  let message: String
  var tone: ADEKitTone = .warn
  var actionTitle: String?
  var action: (() -> Void)?
  /// An × that puts the notice away.
  var dismiss: (() -> Void)?

  var body: some View {
    HStack(alignment: .firstTextBaseline, spacing: 8) {
      Image(systemName: Self.symbol(for: tone))
        .font(adaptive ? .caption.weight(.semibold) : .system(size: 11, weight: .semibold))
        .foregroundStyle(tone.color)
      VStack(alignment: .leading, spacing: 6) {
        Text(message)
          .font(adaptive ? .footnote : .system(size: 13))
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
        if let actionTitle, let action {
          Button(actionTitle, action: action)
            .buttonStyle(ADEKitButtonStyle(adaptive: adaptive))
        }
      }
      Spacer(minLength: 0)
      if let dismiss {
        Button(action: dismiss) {
          Image(systemName: "xmark")
            .font(adaptive ? .caption.weight(.semibold) : .system(size: 11, weight: .semibold))
            .foregroundStyle(ADEColor.textMuted)
            .frame(width: adaptive ? 44 : 28, height: adaptive ? 44 : 28)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Dismiss")
      }
    }
    .padding(.horizontal, ADEKit.inset)
    .padding(.vertical, 11)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(tone.color.opacity(0.07), in: RoundedRectangle(cornerRadius: ADEKit.radius, style: .continuous))
    .accessibilityElement(children: .combine)
  }

  /// A neutral notice is information, not a warning, so it gets no triangle.
  private static func symbol(for tone: ADEKitTone) -> String {
    switch tone {
    case .crit: return "exclamationmark.octagon.fill"
    case .ok: return "checkmark.circle.fill"
    case .neutral: return "info.circle.fill"
    default: return "exclamationmark.triangle.fill"
    }
  }
}

// MARK: - Settings as a List

// For settings pages that need List-only behaviour (swipe actions, pull to
// refresh on a long list): the same panels, drawn by an inset-grouped List.

extension View {
  /// An inset-grouped `List` that reads like `ADESettingsPage` + `ADESettingsRows`.
  func adeSettingsList() -> some View {
    listStyle(.insetGrouped)
      // The same 16pt sides as `ADESettingsPage`: a regular-width window
      // widened the system's inset, so List pages ended further in than the
      // pages beside them. Plus the trailing safe area, so the rows still
      // stop at the Duo's edge bar.
      .duoInsetGroupedMargins(16)
      .scrollContentBackground(.hidden)
      .scrollIndicators(.hidden)
      .adeAtmosphericBackground(.subtle)
      .listSectionSpacing(22)
      .environment(\.defaultMinListRowHeight, 48)
  }

  /// One row of an `adeSettingsList()`: kit surface, kit rule between rows.
  func adeSettingsListRow(insets: EdgeInsets = EdgeInsets(top: 11, leading: ADEKit.inset, bottom: 11, trailing: ADEKit.inset)) -> some View {
    listRowBackground(ADEKit.surface)
      .listRowInsets(insets)
      .listRowSeparatorTint(ADEKit.rule)
  }
}

/// A settings section header: title, at most one hint line, optional trailing
/// control. Drawn above `ADESettingsRows`, or (`inList`) as a List section header.
struct ADESettingsHeader<Trailing: View>: View {
  @Environment(\.adaptiveSettingsText) private var adaptive
  @Environment(\.dynamicTypeSize) private var textSize
  var title: String?
  var hint: String?
  var symbol: String? = nil
  var tint: ADESettingsTint = .accent
  var inList = false
  @ViewBuilder var trailing: () -> Trailing

  var body: some View {
    let stack = adaptive && textSize.isAccessibilitySize && hint != nil && Trailing.self != EmptyView.self
    let layout = stack
      ? AnyLayout(VStackLayout(alignment: .leading, spacing: 8))
      : AnyLayout(HStackLayout(alignment: adaptive && hint == nil ? .center : .bottom, spacing: 8))
    layout {
      // A hint makes the heading two lines: the tile tops the first one.
      // Without one, the tile centres on the single title line.
      HStack(alignment: hint == nil ? .center : .top, spacing: 10) {
        if let symbol {
          ADESettingsIconTile(symbol: symbol, tint: tint, size: 28)
        }
        headingText
      }
      if !stack { Spacer(minLength: 8) }
      trailing()
    }
    .textCase(nil)
    .padding(.leading, inList ? -6 : (stack ? 0 : 4))
    .padding(.trailing, inList || adaptive ? 0 : 4)
    .padding(.bottom, inList ? 2 : 0)
    .accessibilityElement(children: .contain)
  }

  private var headingText: some View {
    VStack(alignment: .leading, spacing: 2) {
      if let title {
        Text(title)
          .font(adaptive ? .subheadline.weight(.semibold) : .system(size: symbol == nil ? 15 : 16, weight: .semibold))
          .foregroundStyle(ADEColor.textPrimary)
      }
      if let hint {
        Text(hint)
          .font(adaptive ? .footnote : .system(size: 12.5))
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
      }
    }
  }
}

extension ADESettingsHeader where Trailing == EmptyView {
  /// A List section header (`adeSettingsList()`).
  init(_ title: String, hint: String? = nil) {
    self.init(title: title, hint: hint, inList: true, trailing: { EmptyView() })
  }
}

// MARK: - Brand tiles (desktop `providerBrand.tsx`, `integrationBrand.tsx`)

/// A maker's colours and logo, as the desktop's provider and integration
/// pages wear them: the banner's gradient behind the logo in the banner's
/// ink, so Claude reads as Claude before its name is read.
struct ADEBrand: Equatable {
  /// The banner gradient, top leading to bottom trailing.
  let colors: [Color]
  /// The logo. Nil draws `monogram` instead.
  let asset: String?
  /// The logo's ink. Nil keeps the logo's own colours (a full-colour mark).
  let ink: Color?
  var monogram: String? = nil
  /// The logo's share of the tile.
  var scale: CGFloat = 0.54
  /// The hairline at the tile's edge. A light tile needs a dark one.
  var edge: Color = Color.white.opacity(0.12)

  private static func rgb(_ hex: UInt32) -> Color {
    Color(red: Double((hex >> 16) & 0xFF) / 255, green: Double((hex >> 8) & 0xFF) / 255, blue: Double(hex & 0xFF) / 255)
  }

  private static func make(
    _ colors: [UInt32],
    _ asset: String?,
    ink: UInt32?,
    monogram: String? = nil,
    scale: CGFloat = 0.54,
    edge: Color = Color.white.opacity(0.12)
  ) -> ADEBrand {
    ADEBrand(colors: colors.map(rgb), asset: asset, ink: ink.map(rgb), monogram: monogram, scale: scale, edge: edge)
  }

  /// A coding agent, by any of its provider slugs ("claude", "claude-chat",
  /// "openai-codex", …), folded to the desktop's provider id first.
  static func provider(_ slug: String) -> ADEBrand {
    let id = ADESharedTheme.providerFamilyKey(for: slug)
    switch id {
    case "claude": return make([0xC9653F, 0xD97757, 0xE0896A], "ProviderClaude", ink: 0xFFF4EA)
    // Codex's mark is a gradient cloud on its own white plate, so the tile is
    // white too: any other colour shows the plate as a box inside the tile.
    case "codex": return make([0xFFFFFF, 0xFFFFFF], "ProviderCodex", ink: nil, scale: 0.84, edge: Color.black.opacity(0.08))
    case "cursor": return make([0x26262B, 0x0B0B0D], "ProviderCursor", ink: 0xF4F4F5)
    case "droid": return make([0x1C1C1C, 0x000000], "ProviderDroid", ink: nil, scale: 0.66)
    case "copilot": return make([0x7448FF, 0x2A00B8], "ProviderGitHub", ink: 0xFFFFFF)
    case "muse": return make([0xFFFFFF, 0xE9EEF5], "ProviderMuse", ink: nil, scale: 0.62)
    case "pi": return make([0x2C2C2C, 0x050505], "ProviderPi", ink: 0xFFFFFF, scale: 0.6)
    case "opencode": return make([0x2A2626, 0x131010], "ProviderOpenCode", ink: 0xF1ECEC)
    case "qwen": return make([0x7A4FE8, 0x615CED, 0x3F38D6], "ProviderQwen", ink: 0xFFFFFF)
    case "kimi": return make([0x1D4F94, 0x111214, 0x050506], "ProviderKimi", ink: 0xFFFFFF)
    case "grok": return make([0x3A3A3E, 0x0A0A0A, 0x000000], "ProviderXAI", ink: 0xFFFFFF)
    case "devin": return make([0x2A2A2C, 0x050505], "ProviderDevin", ink: 0xF2F2F2, scale: 0.66)
    // The ribbon carries Google's colors: an ink would paint over them.
    case "antigravity": return make([0x1B1C20, 0x0E0F12], "ProviderAntigravity", ink: nil, scale: 0.68)
    case "anthropic": return make([0xC9653F, 0xD97757, 0xE0896A], "ProviderAnthropic", ink: 0xFFF4EA)
    case "openai": return make([0x2A2A2F, 0x0B0B0D], "ProviderOpenAI", ink: 0xFFFFFF)
    case "google": return make([0xFFFFFF, 0xE8F0FE], "ProviderGemini", ink: nil, scale: 0.68, edge: Color.black.opacity(0.08))
    case "deepseek": return make([0xFFFFFF, 0xE9EDFF], "ProviderDeepSeek", ink: nil, scale: 0.62, edge: Color.black.opacity(0.08))
    case "zai": return make([0x2A2A2F, 0x0B0B0D], "ProviderZai", ink: 0xFFFFFF)
    // API provider marks from @lobehub/icons (see LobeHubIconsLicense in the asset catalog).
    case "openrouter": return make([0x6566F1, 0x4849C7], "ProviderOpenRouter", ink: 0xFFFFFF, scale: 0.66)
    case "mistral": return make([0xFFFFFF, 0xFFF2E5], "ProviderMistral", ink: nil, scale: 0.68, edge: Color.black.opacity(0.08))
    case "groq": return make([0xF55036, 0xD43C24], "ProviderGroq", ink: 0xFFFFFF, scale: 0.7)
    case "together": return make([0xFFFFFF, 0xF7F0FF], "ProviderTogether", ink: nil, scale: 0.62, edge: Color.black.opacity(0.08))
    case "azure": return make([0xFFFFFF, 0xE8F3FF], "ProviderAzure", ink: nil, scale: 0.62, edge: Color.black.opacity(0.08))
    default:
      return make([0x2A2A2F, 0x111114], nil, ink: 0xF2F2F3, monogram: id.first.map { String($0).uppercased() } ?? "?")
    }
  }

  /// An app the account connects. Its icon fills the tile; one without art in
  /// the bundle shows its first letter.
  static func connectedApp(slug: String, name: String) -> ADEBrand {
    let asset = "ComposioLogo_\(slug)"
    guard bundledIconExists(asset) else {
      let letter = name.trimmingCharacters(in: .whitespacesAndNewlines).first
      return make([0xFFFFFF, 0xEDEDF0], nil, ink: 0x3F3F46, monogram: letter.map { String($0).uppercased() } ?? "?")
    }
    // The art already covers the tile, so the edge needs a dark hairline.
    return make([0xFFFFFF, 0xFFFFFF], asset, ink: nil, scale: 1, edge: Color.black.opacity(0.08))
  }

  /// Whether the bundle holds one app's artwork. A SwiftUI body runs many
  /// times for every row, so each name is looked up once and kept.
  private static let bundledIconCacheLock = NSLock()
  private nonisolated(unsafe) static var bundledIconCache: [String: Bool] = [:]

  private static func bundledIconExists(_ asset: String) -> Bool {
    bundledIconCacheLock.lock()
    if let known = bundledIconCache[asset] {
      bundledIconCacheLock.unlock()
      return known
    }
    bundledIconCacheLock.unlock()
    let found = UIImage(named: asset) != nil
    bundledIconCacheLock.lock()
    bundledIconCache[asset] = found
    bundledIconCacheLock.unlock()
    return found
  }

  static let github = make([0xEFFCFF, 0xD8F8FF], "ProviderGitHub", ink: 0x24292F)
  static let linear = make([0x303C9A, 0x252D7C], "LinearLogo", ink: 0xFFFFFF, scale: 0.5)
  static let jira = make([0xEAFBFF, 0xDFF9FF], "BrandJira", ink: 0x2684FF, scale: 0.5)
  static let cloud = make([0x262626, 0x0A0A0A], "BrandCloud", ink: 0xFFFFFF, scale: 0.62)
}

/// A maker's tile: its banner gradient with its logo on it (desktop
/// `.ade-ca-mark`). `dimmed` greys it for a provider that is not set up.
struct ADEBrandTile: View {
  let brand: ADEBrand
  var size: CGFloat = 32
  var dimmed = false

  var body: some View {
    let shape = RoundedRectangle(cornerRadius: size * 0.27, style: .continuous)
    ZStack {
      LinearGradient(colors: brand.colors, startPoint: .topLeading, endPoint: .bottomTrailing)
      // A soft top light, as the desktop's banners have.
      LinearGradient(colors: [.white.opacity(0.16), .clear], startPoint: .top, endPoint: .center)
      logo
    }
    .frame(width: size, height: size)
    .clipShape(shape)
    .overlay(shape.strokeBorder(brand.edge, lineWidth: 0.75))
    .saturation(dimmed ? 0 : 1)
    .opacity(dimmed ? 0.55 : 1)
    .accessibilityHidden(true)
  }

  @ViewBuilder
  private var logo: some View {
    let side = size * brand.scale
    if let asset = brand.asset {
      if let ink = brand.ink {
        Image(asset).renderingMode(.template).resizable().scaledToFit()
          .foregroundStyle(ink)
          .frame(width: side, height: side)
      } else {
        Image(asset).renderingMode(.original).resizable().scaledToFit()
          .frame(width: side, height: side)
      }
    } else {
      Text(brand.monogram ?? "?")
        .font(.system(size: size * 0.46, weight: .bold, design: .rounded))
        .foregroundStyle(brand.ink ?? .white)
    }
  }
}

/// A few makers' tiles overlapping, as an avatar stack: "these are ready".
struct ADEBrandTileStack: View {
  let brands: [ADEBrand]
  var size: CGFloat = 26
  var limit = 5
  /// The color behind the stack, drawn around each tile.
  var ring: Color = ADEKit.surface

  var body: some View {
    HStack(spacing: -size * 0.3) {
      ForEach(Array(brands.prefix(limit).enumerated()), id: \.offset) { _, brand in
        ADEBrandTile(brand: brand, size: size)
          .overlay(
            RoundedRectangle(cornerRadius: size * 0.27 + 1.5, style: .continuous)
              .strokeBorder(ring, lineWidth: 1.5)
              .padding(-1.5)
          )
      }
      if brands.count > limit {
        Text("+\(brands.count - limit)")
          .font(.system(size: 11, weight: .semibold))
          .foregroundStyle(ADEColor.textSecondary)
          .frame(width: size, height: size)
          .background(ADEKit.track, in: RoundedRectangle(cornerRadius: size * 0.27, style: .continuous))
          .padding(.leading, size * 0.3 + 4)
      }
    }
    .accessibilityHidden(true)
  }
}

/// A status in sentence case after a dot (or a spinner while it is being
/// checked). Calm for a good state; the tone's colour for one that wants a tap.
struct ADESettingsStatus: View {
  let text: String
  var tone: ADEKitTone = .neutral
  var checking = false
  /// A row's trailing status keeps its full width. A status under a title
  /// (an integration card's) may be long, so it shortens in the middle.
  var truncates = false

  var body: some View {
    HStack(spacing: 6) {
      if checking {
        ProgressView().controlSize(.mini)
      } else {
        Circle().fill(tone.color).frame(width: 6, height: 6)
      }
      Text(text)
        .font(.system(size: 13.5, weight: tone == .warn || tone == .crit ? .medium : .regular))
        .foregroundStyle(textColor)
        .lineLimit(1)
        .truncationMode(.middle)
    }
    .fixedSize(horizontal: !truncates, vertical: false)
  }

  private var textColor: Color {
    switch tone {
    case .warn, .crit: return tone.color
    case .neutral: return ADEColor.textMuted
    default: return ADEColor.textSecondary
    }
  }
}

/// A page-level call to act: a tone tile, what is wrong in a few words, why
/// it matters, and the one button that fixes it, side by side.
struct ADESettingsCallout: View {
  let symbol: String
  var tone: ADEKitTone = .warn
  let title: String
  var detail: String?
  var actionTitle: String?
  var action: (() -> Void)?

  var body: some View {
    let shape = RoundedRectangle(cornerRadius: ADEKit.radius, style: .continuous)
    HStack(alignment: .center, spacing: 12) {
      Image(systemName: symbol)
        .symbolVariant(.fill)
        .font(.system(size: 16, weight: .semibold))
        .foregroundStyle(tone.color)
        .frame(width: 36, height: 36)
        .background(tone.color.opacity(0.16), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .accessibilityHidden(true)
      VStack(alignment: .leading, spacing: 2) {
        Text(title)
          .font(.system(size: 15, weight: .semibold))
          .foregroundStyle(ADEColor.textPrimary)
        if let detail {
          Text(detail)
            .font(.system(size: 13))
            .foregroundStyle(ADEColor.textSecondary)
            .fixedSize(horizontal: false, vertical: true)
        }
      }
      .layoutPriority(1)
      Spacer(minLength: 8)
      if let actionTitle, let action {
        Button(actionTitle, action: action)
          .buttonStyle(ADEKitButtonStyle(prominent: true, brand: tone == .neutral ? nil : tone.color))
          .fixedSize()
      }
    }
    .padding(ADEKit.inset)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(tone.color.opacity(0.08), in: shape)
    .overlay(shape.strokeBorder(tone.color.opacity(0.28), lineWidth: 0.75))
    .accessibilityElement(children: .combine)
  }
}

// MARK: - Shared settings rows and states

/// Defer expensive row content until it approaches the viewport. Each ID
/// represents one child, including its separator. No card: the caller puts
/// this inside its own card or padding.
struct ADEDividedLazyRows<Item, ID: Hashable, Row: View>: View {
  let items: [Item]
  let id: KeyPath<Item, ID>
  @ViewBuilder var row: (Item) -> Row

  var body: some View {
    let firstID = items.first?[keyPath: id]
    LazyVStack(alignment: .leading, spacing: 0) {
      ForEach(items, id: id) { item in
        VStack(alignment: .leading, spacing: 0) {
          if item[keyPath: id] != firstID { ADESettingsHairline() }
          row(item)
        }
      }
    }
  }
}

/// `ADEDividedLazyRows` in the standard settings card.
struct SettingsLazyRows<Item, ID: Hashable, Row: View>: View {
  let items: [Item]
  let id: KeyPath<Item, ID>
  @ViewBuilder var row: (Item) -> Row

  var body: some View {
    ADEDividedLazyRows(items: items, id: id, row: row)
      .adeKitCard(padding: nil)
  }
}

/// The app catalogue and model list use the same search control.
struct SettingsConnectionSearchField: View {
  @Environment(\.adaptiveSettingsText) private var adaptive
  let placeholder: String
  @Binding var text: String
  let clearLabel: String

  var body: some View {
    HStack(spacing: 9) {
      Image(systemName: "magnifyingglass")
        .font(adaptive ? .subheadline : .system(size: 15))
        .foregroundStyle(ADEColor.textSecondary)
        .accessibilityHidden(true)
      TextField(placeholder, text: $text, prompt: Text(placeholder).foregroundStyle(ADEColor.textSecondary))
        .font(adaptive ? .callout : .system(size: 16))
        .foregroundStyle(ADEColor.textPrimary)
        .textInputAutocapitalization(.never)
        .autocorrectionDisabled()
        .submitLabel(.search)
      if !text.isEmpty {
        Button { text = "" } label: {
          Image(systemName: "xmark.circle.fill")
            .foregroundStyle(ADEColor.textSecondary)
            .frame(width: 44, height: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(clearLabel)
        .padding(.trailing, -ADEKit.inset)
      }
    }
    .padding(.horizontal, ADEKit.inset)
    .frame(minHeight: 44)
    .background(ADEKit.track, in: Capsule(style: .continuous))
  }
}

/// Settings rows that line up with the 36pt app and provider marks.
struct SettingsIconRow<Control: View>: View {
  let title: String
  var hint: String?
  let symbol: String
  var tint: ADESettingsTint = .slate
  var titleFont: Font = .subheadline.weight(.medium)
  var titleColor: Color = ADEColor.textPrimary
  var hintFont: Font = .footnote
  @ViewBuilder var control: () -> Control

  var body: some View {
    HStack(spacing: 12) {
      ADESettingsIconTile(symbol: symbol, tint: tint, size: 36)
      VStack(alignment: .leading, spacing: 3) {
        Text(title)
          .font(titleFont)
          .foregroundStyle(titleColor)
          .lineLimit(2)
        if let hint, !hint.isEmpty {
          Text(hint)
            .font(hintFont)
            .foregroundStyle(ADEColor.textSecondary)
            .fixedSize(horizontal: false, vertical: true)
        }
      }
      .multilineTextAlignment(.leading)
      .frame(maxWidth: .infinity, alignment: .leading)
      control().layoutPriority(1)
    }
    .padding(.horizontal, ADEKit.inset)
    .padding(.vertical, 11)
  }
}

extension SettingsIconRow where Control == EmptyView {
  init(
    _ title: String, hint: String? = nil, symbol: String, tint: ADESettingsTint = .slate,
    titleColor: Color = ADEColor.textPrimary, hintFont: Font = .footnote
  ) {
    self.init(title: title, hint: hint, symbol: symbol, tint: tint, titleColor: titleColor, hintFont: hintFont) {
      EmptyView()
    }
  }
}

extension ADEKitTone {
  var textColor: Color {
    switch self {
    case .neutral: return ADEColor.textSecondary
    case .ok: return ADEColor.successText
    case .warn: return ADEColor.warningText
    case .crit: return ADEColor.dangerText
    case .accent: return ADEColor.accentText
    }
  }
}

struct SettingsConnectionPill: View {
  let text: String
  let tone: ADEKitTone

  var body: some View {
    HStack(spacing: 5) {
      if tone == .ok {
        Image(systemName: "checkmark").accessibilityHidden(true)
      }
      Text(text)
        .lineLimit(1)
        .truncationMode(.middle)
    }
    .font(.caption.weight(.semibold))
    .foregroundStyle(tone.textColor)
    .padding(.horizontal, 9)
    .padding(.vertical, 4)
    .background(tone.color.opacity(0.10), in: Capsule())
  }
}

/// A failed read can be retried without replaying sign-in or a write.
struct SettingsReadErrorCard: View {
  let title: String
  let message: String
  var retryTitle = "Retry"
  let retry: () -> Void

  var body: some View {
    ADEEmptyStateView(
      symbol: "exclamationmark.triangle", title: title, message: message, tint: ADEColor.warning
    ) {
      Button(retryTitle, action: retry)
        .buttonStyle(ADEKitButtonStyle(prominent: true, wide: true, brand: ADEColor.accentDeep))
        .frame(maxWidth: 220)
    }
  }
}

/// The round X of a small sheet that has no navigation bar. In a bar, use
/// `Button(role: .close)`: outside one that draws the word "Close".
struct ADESheetCloseButton: View {
  let action: () -> Void

  var body: some View {
    Button(action: action) {
      Image(systemName: "xmark")
        .font(.system(size: 14, weight: .semibold))
        .foregroundStyle(ADEColor.textSecondary)
        .frame(width: 26, height: 30)
    }
    .buttonStyle(.glass)
    .buttonBorderShape(.circle)
    .accessibilityLabel("Close")
  }
}
