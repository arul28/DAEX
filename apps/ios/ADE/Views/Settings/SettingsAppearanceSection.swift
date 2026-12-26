import SwiftUI

/// Local to this installation. Only affects presentation, never the underlying account or saved data.
enum StreamerMode {
  static let key = "ade.streamerMode"
  static let hidden = "••••••"

  // Notices and confirmations can be assembled outside a SwiftUI view.
  // Keep names and GitHub @handles distinct from email addresses.
  static func hidesAddress(_ label: String) -> Bool {
    guard label.contains("@"), UserDefaults.standard.bool(forKey: key) else { return false }
    // Keep a standalone @ in a display name visible, as well as @handles.
    return label.range(of: #"[^\s@]@[^\s@]"#, options: .regularExpression) != nil
  }

  static func participant(_ label: String) -> String {
    hidesAddress(label) ? hidden : label
  }

  /// A transfer can already be running when masking starts. Cover addresses
  /// in its stored messages at display time, including a previous owner.
  static func notice(_ text: String) -> String {
    guard text.contains("@"), UserDefaults.standard.bool(forKey: key) else { return text }
    return text.replacingOccurrences(
      of: #"[^\s@<>(),;:“”"]+@[\p{L}\p{N}._-]*[\p{L}\p{N}]"#,
      with: hidden,
      options: .regularExpression
    )
  }

  static func homePath(_ path: String) -> String {
    path.replacingOccurrences(
      of: #"^(?:[a-z]:[\\/]Users[\\/]|/(?:Users|home)/)[^\\/]+"#,
      with: "~",
      options: [.regularExpression, .caseInsensitive]
    )
  }
}

extension View {
  /// A long press must copy the original value, never a row of dots or a shortened path.
  @ViewBuilder
  func streamerSelection(_ masked: Bool, value: String, label: String) -> some View {
    if masked {
      self.textSelection(.disabled)
        .adeContextMenu {
          Button {
            UIPasteboard.general.string = value
            ADEHaptics.light()
          } label: {
            Label(label, systemImage: "doc.on.doc")
          }
        }
    } else {
      self.textSelection(.enabled)
    }
  }

  /// Keep editing and paste available while covering the field on screen.
  func streamerFieldMask(_ hide: Bool) -> some View {
    overlay {
      if hide {
        Text(StreamerMode.hidden)
          .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
          .background(ADEColor.pageBackground)
          .allowsHitTesting(false)
          .accessibilityHidden(true)
      }
    }
  }
}

/// Settings > Appearance: the three modes side by side, each a small phone
/// showing ADE in that mode, with a check under the one in use, as iOS's own
/// Display settings lay it out. Appearance is per device and never syncs.
struct SettingsAppearanceSection: View {
  @SavedSetting(StreamerMode.key) private var streamerMode = false
  @SavedSetting("ade.colorScheme") private var colorSchemeRaw: String = ADEColorSchemeChoice.system.rawValue
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.dynamicTypeSize) private var dynamicTypeSize

  private var choice: ADEColorSchemeChoice {
    ADEColorSchemeChoice(rawValue: colorSchemeRaw) ?? .system
  }

  var body: some View {
    ADESettingsSection(
      "Mode",
      hint: "System follows your device’s appearance.",
      symbol: SettingsRoute.appearance.symbol,
      tint: SettingsRoute.appearance.tint
    ) {
      // The selection ring is drawn 4pt outside each phone, so the row needs
      // that much clearance on every side or the ring clips on the card's
      // edge and the top one reads thinner than the sides.
      let stacked = dynamicTypeSize.isAccessibilitySize
      let layout = stacked ? AnyLayout(VStackLayout(spacing: 18)) : AnyLayout(HStackLayout(alignment: .top, spacing: 14))
      layout {
        ForEach(ADEColorSchemeChoice.allCases) { option in
          SettingsThemeChoice(
            option: option,
            isSelected: choice == option,
            stacked: stacked,
            onTap: {
              guard choice != option else { return }
              ADEHaptics.light()
              withAnimation(reduceMotion ? nil : .snappy(duration: 0.2)) {
                colorSchemeRaw = option.rawValue
              }
            }
          )
        }
      }
      .padding(.horizontal, 16)
      .padding(.vertical, 18)
      .adeKitCard(padding: nil)
    }

    ADESettingsSection(
      "Screen sharing",
      hint: "Check chats, files and other apps before sharing.",
      symbol: "eye.slash",
      tint: SettingsRoute.appearance.tint
    ) {
      ADESettingsRows {
        ADESettingsToggleRow(
          title: "Streamer mode",
          hint: "Hide account details, home folders and pairing codes on this device.",
          isOn: $streamerMode
        )
        ADESettingsValueRow(
          title: "Example",
          value: streamerMode ? StreamerMode.hidden : "demo@example.com"
        )
      }
    }
  }
}

/// One mode: a small phone showing ADE in it, its name, and a check.
private struct SettingsThemeChoice: View {
  let option: ADEColorSchemeChoice
  let isSelected: Bool
  let stacked: Bool
  let onTap: () -> Void

  var body: some View {
    Button(action: onTap) {
      let layout = stacked ? AnyLayout(HStackLayout(spacing: 14)) : AnyLayout(VStackLayout(spacing: 10))
      layout {
        SettingsThemePhone(option: option)
          .frame(maxWidth: stacked ? 76 : 96)
          // The phone's own hairline, flush with the corner it is clipped to.
          .overlay(ADEKitRim(shape: RoundedRectangle(cornerRadius: 14, style: .continuous)))
          // The selection ring 4pt outside it, at 14 + 4 so its corners stay
          // concentric with the phone's instead of cutting across them. Always
          // drawn, clear when not picked, so picking one moves nothing — the
          // three cards used to shift as the ring grew out of the border.
          .overlay(
            RoundedRectangle(cornerRadius: 18, style: .continuous)
              .strokeBorder(isSelected ? ADEColor.accentText : .clear, lineWidth: 2)
              .padding(-4)
          )
        Text(option.label)
          .font(.subheadline.weight(isSelected ? .semibold : .regular))
          .foregroundStyle(isSelected ? ADEColor.accentText : ADEColor.textPrimary)
          .fixedSize(horizontal: false, vertical: true)
        if stacked { Spacer(minLength: 0) }
        Image(systemName: isSelected ? "checkmark.circle.fill" : "circle")
          .font(.system(size: 21, weight: .regular))
          .foregroundStyle(isSelected ? ADEColor.accentText : ADEColor.textMuted.opacity(0.7))
      }
      .frame(maxWidth: .infinity)
      .contentShape(Rectangle())
    }
    .buttonStyle(ADEPressableCardStyle())
    .accessibilityLabel("\(option.label) appearance")
    .accessibilityAddTraits(isSelected ? [.isSelected] : [])
  }
}

/// A small phone in one mode; System is split down the middle, light and dark.
private struct SettingsThemePhone: View {
  let option: ADEColorSchemeChoice

  var body: some View {
    Group {
      switch option {
      case .light: SettingsThemeMiniPage(dark: false)
      case .dark: SettingsThemeMiniPage(dark: true)
      case .system:
        SettingsThemeMiniPage(dark: false)
          .overlay {
            SettingsThemeMiniPage(dark: true)
              .mask { Rectangle().scaleEffect(x: 0.5, y: 1, anchor: .trailing) }
          }
      }
    }
    .aspectRatio(0.56, contentMode: .fit)
    .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
    .accessibilityHidden(true)
  }
}

/// The mini page draws its own small world, so Settings keeps no dependency
/// on the Cloud palette: these are that palette's three preview colours.
private enum SettingsThemeMiniPalette {
  static let violetLight = Color(red: 0.769, green: 0.710, blue: 0.992) // #c4b5fd
  static let roseLight = Color(red: 0.957, green: 0.447, blue: 0.714) // #f472b6
  static let lampHot = Color(red: 1.0, green: 0.945, blue: 0.812) // #fff1cf
}

/// Both halves of System use the same geometry, down to the lines of the chats.
private struct SettingsThemeMiniPage: View {
  let dark: Bool

  var body: some View {
    let page = dark ? Color(red: 0.055, green: 0.045, blue: 0.12) : Color(red: 0.98, green: 0.965, blue: 0.92)
    let sky = dark ? Color(red: 0.25, green: 0.18, blue: 0.50) : Color(red: 0.94, green: 0.87, blue: 0.72)
    let card = dark ? Color(red: 0.15, green: 0.13, blue: 0.26) : Color.white
    let ink = dark ? Color.white.opacity(0.72) : Color.black.opacity(0.44)
    let faint = dark ? Color.white.opacity(0.24) : Color.black.opacity(0.14)
    let accent = dark ? SettingsThemeMiniPalette.violetLight : Color(red: 0.07, green: 0.49, blue: 0.36)
    ZStack {
      LinearGradient(colors: [sky, page, page], startPoint: .topLeading, endPoint: .bottom)
      RadialGradient(
        colors: [dark ? SettingsThemeMiniPalette.roseLight.opacity(0.26) : Color.white.opacity(0.9), .clear],
        center: UnitPoint(x: 0.84, y: 0.16), startRadius: 0, endRadius: 52
      )
      VStack(alignment: .leading, spacing: 7) {
        Capsule().fill(.black.opacity(0.72)).frame(width: 22, height: 5)
          .frame(maxWidth: .infinity)
        HStack(spacing: 4) {
          // The app's mark, as its icon draws it: the white glyph on deep violet.
          Image("BrandGlyph")
            .resizable()
            .renderingMode(.template)
            .scaledToFit()
            .foregroundStyle(.white)
            .padding(3)
            .frame(width: 18, height: 18)
            .background(
              LinearGradient(colors: [Color(red: 0.30, green: 0.18, blue: 0.55), Color(red: 0.10, green: 0.06, blue: 0.20)], startPoint: .top, endPoint: .bottom),
              in: RoundedRectangle(cornerRadius: 5, style: .continuous)
            )
          Spacer(minLength: 0)
          Image(systemName: dark ? "moon.stars.fill" : "sun.max.fill")
            .font(.system(size: 13, weight: .medium))
            .foregroundStyle(dark ? SettingsThemeMiniPalette.lampHot : Color(red: 0.83, green: 0.49, blue: 0.13))
        }
        Capsule().fill(ink).frame(height: 4).padding(.trailing, 16)
        miniCard(card: card, ink: ink, faint: faint, tag: accent)
        miniCard(card: card, ink: ink, faint: faint, tag: dark ? SettingsThemeMiniPalette.roseLight : Color.orange)
        Spacer(minLength: 0)
        Capsule()
          .fill(card)
          .frame(height: 12)
          .overlay(alignment: .trailing) {
            Circle().fill(accent).frame(width: 7, height: 7).padding(.trailing, 3)
          }
      }
      .padding(7)
    }
  }

  private func miniCard(card: Color, ink: Color, faint: Color, tag: Color) -> some View {
    HStack(spacing: 5) {
      RoundedRectangle(cornerRadius: 3, style: .continuous).fill(tag).frame(width: 10, height: 10)
      VStack(alignment: .leading, spacing: 3) {
        Capsule().fill(ink).frame(height: 3)
        Capsule().fill(faint).frame(height: 3).padding(.trailing, 10)
      }
    }
    .padding(5)
    .background(card, in: RoundedRectangle(cornerRadius: 5, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: 5, style: .continuous).strokeBorder(faint, lineWidth: 0.5))
  }
}
