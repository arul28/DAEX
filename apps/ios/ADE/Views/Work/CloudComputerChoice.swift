import SwiftUI

// The computer a new DAEX Cloud lane starts: Linux and its size, or a Mac.
// The sizes in the Run on sheet, and the page with every size.
// Every number is the server's catalog's; the phone only words it.

/// What a send on DAEX Cloud starts, before it starts: Linux and its size, or
/// a Mac. Every number is the server's catalog's. The Run on pill says its
/// word; the Run on sheet picks it.
struct CloudComputerChoice {
  /// Nil: the account is offered no Mac, so the menu lists only Linux sizes.
  let offer: CloudMacOffer?
  /// The catalog's Linux sizes, smallest first; empty before it is read.
  let tiers: [CloudPhoneTier]
  @Binding var mac: Bool
  /// The Linux size the start asks for (`cloudDefaultStartSizeId` until picked).
  @Binding var sizeId: String
  /// The person chose the size: the start sends `picked`, so the server
  /// never moves it to a bigger one on its own.
  @Binding var sizePicked: Bool
  let words: CloudBalanceWords
  /// Every credit the account can spend now; nil before the account is read.
  let leftMilli: Int?
  /// Why the picked model can't run on the Mac, while the Mac is picked.
  let refusal: String?
  /// Both prices under Pricing v3, as the DAEX Cloud page and the Mac's page read them.
  let ad: CloudAdPriceWords?
  /// The account isn't read yet: the sizes hold their place, not pressable.
  var loading = false

  var onMac: CloudMacOffer? { mac ? offer : nil }
  var current: CloudPhoneTier? { tiers.first { $0.id == sizeId } ?? tiers.first { $0.id == cloudDefaultStartSizeId } }
  /// Anything to pick: a size or the Mac.
  var hasChoices: Bool { !tiers.isEmpty || offer != nil }
  /// The pill's word: "Mac", else the size ("Small").
  var label: String { onMac != nil ? "Mac" : current?.label ?? "Small" }

  func pick(_ tier: CloudPhoneTier) {
    sizeId = tier.id
    sizePicked = true
    mac = false
  }
}

/// The new computer's shape and price on one line ("2 CPU, 4 GB, Free"), or
/// why the picked model can't run on the Mac.
struct CloudComputerSpecLine: View {
  let choice: CloudComputerChoice

  var body: some View {
    Group {
      if choice.onMac != nil, let refusal = choice.refusal {
        Text(refusal)
          .foregroundStyle(ADEColor.warning)
      } else if let words {
        Text(words)
          .foregroundStyle(ADEColor.textSecondary)
          .contentTransition(.numericText())
      }
    }
    .font(.footnote.monospacedDigit())
    .fixedSize(horizontal: false, vertical: true)
    .adeInspectable("Cloud.StartLine")
  }

  private var words: String? {
    if let offer = choice.onMac { return CloudStartWords.mac(offer, words: choice.words, ad: choice.ad) }
    return choice.current.map { CloudStartWords.linux($0, words: choice.words, ad: choice.ad) }
  }
}

/// The new computer's size inside DAEX Cloud's row: the three usual sizes,
/// then an arrow to the full page. A bigger size or the Mac, once picked
/// there, names the arrow's part.
struct CloudSizeChips: View {
  let choice: CloudComputerChoice
  let onShowAll: () -> Void

  @ObservedObject private var cloudStore = AccountCloudStore.shared
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Namespace private var selection

  private var shown: [CloudPhoneTier] { Array(choice.tiers.prefix(3)) }
  /// The pick when it is not one of the three: "X-Large", "Mac".
  private var otherPick: String? {
    if choice.onMac != nil { return choice.label }
    guard let current = choice.current, !shown.contains(where: { $0.id == current.id }) else { return nil }
    return current.label
  }

  var body: some View {
    HStack(spacing: 0) {
      if shown.isEmpty {
        ForEach(["Small", "Medium", "Large"], id: \.self) { word in
          chip(word, on: false, dimmed: true) {}
        }
        .redacted(reason: .placeholder)
        .disabled(true)
      }
      ForEach(shown) { tier in
        let on = choice.onMac == nil && choice.current?.id == tier.id
        let needsCredits = cloudTierRefusal(tier, cloudStore: cloudStore) != nil
        chip(tier.label, on: on, dimmed: needsCredits) {
          // A size with no credits for it: the full page says why.
          guard !needsCredits else { return onShowAll() }
          withAnimation(reduceMotion ? nil : .snappy(duration: 0.2)) { choice.pick(tier) }
        }
        .accessibilityIdentifier("run-on-size-\(tier.id)")
      }
      Button(action: onShowAll) {
        HStack(spacing: 4) {
          if let otherPick {
            Text(otherPick)
              .font(.footnote.weight(.semibold))
              .lineLimit(1)
              .fixedSize()
          }
          Image(systemName: "chevron.right")
            .font(.system(size: 11, weight: .semibold))
        }
        .foregroundStyle(otherPick == nil ? ADEColor.textSecondary : ADEColor.textPrimary)
        .padding(.horizontal, 12)
        .frame(minHeight: 34)
        .background { plane(on: otherPick != nil) }
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .disabled(!choice.hasChoices)
      .accessibilityLabel(choice.offer == nil ? "All sizes" : "All sizes and Mac")
      .accessibilityIdentifier("run-on-all-sizes")
    }
    .padding(3)
    .background(ADEKit.track, in: RoundedRectangle(cornerRadius: 11, style: .continuous))
    .sensoryFeedback(.selection, trigger: choice.sizeId)
    .accessibilityElement(children: .contain)
    .accessibilityLabel("Computer size")
  }

  private func chip(_ word: String, on: Bool, dimmed: Bool, action: @escaping () -> Void) -> some View {
    Button(action: action) {
      Text(word)
        .font(.footnote.weight(on ? .semibold : .medium))
        .foregroundStyle(on ? ADEColor.textPrimary : ADEColor.textSecondary)
        .lineLimit(1)
        .minimumScaleFactor(0.8)
        .opacity(dimmed ? 0.5 : 1)
        .frame(maxWidth: .infinity, minHeight: 34)
        .background { plane(on: on) }
        .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityHint(dimmed ? "Needs credits" : "")
    .accessibilityAddTraits(on ? .isSelected : [])
  }

  @ViewBuilder
  private func plane(on: Bool) -> some View {
    if on {
      RoundedRectangle(cornerRadius: 8, style: .continuous)
        .fill(ADEColor.accent.opacity(0.30))
        .matchedGeometryEffect(id: "size", in: selection)
    }
  }
}

/// A size this account can't start now while a Small still runs (no
/// credits for it): the server's sentence. When every size is refused the
/// composer says why, and the sizes stay as they are.
@MainActor
private func cloudTierRefusal(_ tier: CloudPhoneTier, cloudStore: AccountCloudStore) -> String? {
  guard cloudStore.startRefusal(.small) == nil else { return nil }
  return cloudStore.startRefusal(cloudStartSize(tierId: tier.id))
}

/// A press that answers at once: a small scale, springing back.
struct CloudPressStyle: ButtonStyle {
  var scale: CGFloat = 0.98
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  func makeBody(configuration: Configuration) -> some View {
    configuration.label
      .scaleEffect(configuration.isPressed && !reduceMotion ? scale : 1)
      .opacity(configuration.isPressed && reduceMotion ? 0.7 : 1)
      .animation(.snappy(duration: 0.16), value: configuration.isPressed)
  }
}

/// Every computer a new DAEX Cloud lane can start, one push from the Run on
/// sheet: Linux | Mac while a Mac is offered, then a row per Linux size
/// (shape, time left, price; what a Full computer runs) or the Mac. A pick
/// shows on the pill at once; the page stays open until Back or Done.
struct CloudComputerPage: View {
  let choice: CloudComputerChoice

  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.dynamicTypeSize) private var dynamicTypeSize
  @ObservedObject private var cloudStore = AccountCloudStore.shared
  @State private var macStopOpen = false
  @Namespace private var selection
  @ScaledMetric(relativeTo: .subheadline) private var rowIcon: CGFloat = 12

  private var onMac: CloudMacOffer? { choice.onMac }
  private var current: CloudPhoneTier? { choice.current }

  private var pickAnimation: Animation {
    reduceMotion ? .easeInOut(duration: 0.18) : .spring(.snappy(duration: 0.34, extraBounce: 0.06))
  }

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 14) {
        if choice.offer != nil { kindSwitch }
        ZStack(alignment: .top) {
          if let offer = onMac {
            macCard(offer)
              .transition(reduceMotion ? .opacity : .move(edge: .trailing).combined(with: .opacity))
          } else {
            sizeList
              .transition(reduceMotion ? .opacity : .move(edge: .leading).combined(with: .opacity))
          }
        }
        if let footnote {
          Text(footnote)
            .font(.caption)
            .foregroundStyle(ADEColor.textMuted)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.horizontal, 4)
            .transition(.opacity)
        }
      }
      .padding(16)
      // A readable measure on the wide inner display; the sheet's own width on a phone.
      .frame(maxWidth: 560)
      .frame(maxWidth: .infinity)
    }
    .scrollBounceBehavior(.basedOnSize)
    .background(ADEColor.pageBackground.ignoresSafeArea())
    .navigationTitle(choice.offer == nil ? "Computer size" : "New computer")
    .navigationBarTitleDisplayMode(.inline)
    .sensoryFeedback(.selection, trigger: choice.mac)
    .sensoryFeedback(.selection, trigger: choice.sizeId)
    .adeInspectable("Cloud.ComputerMenu")
  }

  private func price(_ tier: CloudPhoneTier) -> String {
    choice.ad?.rate(tier.ratePair) ?? choice.words.uses(tier)
  }

  // MARK: Linux | Mac

  private var kindSwitch: some View {
    HStack(spacing: 0) {
      kindSegment(mac: false)
      kindSegment(mac: true)
    }
    .padding(3)
    .background(ADEKit.track, in: Capsule(style: .continuous))
    .accessibilityElement(children: .contain)
    .accessibilityLabel("Linux or Mac")
  }

  private func kindSegment(mac: Bool) -> some View {
    let on = choice.mac == mac
    return Button {
      guard !on else { return }
      withAnimation(pickAnimation) { choice.mac = mac }
    } label: {
      HStack(spacing: 6) {
        CloudKindLogo(mac: mac, size: 14)
        Text(mac ? "Mac" : "Linux")
          .font(.subheadline.weight(.semibold))
      }
      .foregroundStyle(on ? ADEColor.textPrimary : ADEColor.textSecondary)
      .frame(maxWidth: .infinity, minHeight: 36)
      .background {
        if on {
          Capsule(style: .continuous)
            .fill(ADEColor.cardBackground)
            .overlay(Capsule(style: .continuous).strokeBorder(CloudBrandColor.mark.opacity(0.35), lineWidth: 1))
            .shadow(color: Color.black.opacity(0.12), radius: 3, y: 1)
            .matchedGeometryEffect(id: "kind", in: selection)
        }
      }
      .contentShape(Capsule(style: .continuous))
    }
    .buttonStyle(.plain)
    .accessibilityAddTraits(on ? .isSelected : [])
    .adeInspectable(mac ? "Cloud.ComputerMenu.Mac" : "Cloud.ComputerMenu.Linux")
  }

  // MARK: Linux sizes

  @ViewBuilder
  private var sizeList: some View {
    VStack(spacing: 8) {
      if choice.tiers.isEmpty {
        ForEach(0..<3, id: \.self) { _ in
          placeholderRow
        }
      } else {
        ForEach(choice.tiers) { tier in sizeRow(tier) }
      }
    }
  }

  private var placeholderRow: some View {
    VStack(alignment: .leading, spacing: 4) {
      Text("Medium  4 CPU · 8 GB")
        .font(.subheadline.weight(.semibold))
      Text("8 credits an hour")
        .font(.footnote)
    }
    .foregroundStyle(ADEColor.textSecondary)
    .redacted(reason: .placeholder)
    .padding(.horizontal, 14)
    .padding(.vertical, 12)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(ADEColor.cardBackground, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
    .accessibilityLabel("Loading sizes")
  }

  private func sizeRow(_ tier: CloudPhoneTier) -> some View {
    let chosen = onMac == nil && tier.id == current?.id
    let refusal = cloudTierRefusal(tier, cloudStore: cloudStore)
    let now = tier.atPriceNow(cloudPricing())
    let lasts = choice.leftMilli.map { now.hoursLeftLabel($0) }
    let shape = "\(tier.cpu) CPU · \(cloudGbText(tier.memoryGb)) GB"
    let stacks = dynamicTypeSize.isAccessibilitySize
    let indent = rowIcon * 1.5 + 10
    return Button {
      withAnimation(pickAnimation) { choice.pick(tier) }
    } label: {
      // The desktop row: name, shape, time left and the check on one line;
      // the price under it; a Full computer's tag and what it runs last.
      VStack(alignment: .leading, spacing: 4) {
        HStack(alignment: .center, spacing: 10) {
          CloudSizeIcon(tierId: tier.id, height: rowIcon)
          Text(tier.label)
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(ADEColor.textPrimary)
            .lineLimit(1)
            .layoutPriority(1)
          if !stacks {
            Text(shape)
              .font(.footnote.monospacedDigit())
              .foregroundStyle(ADEColor.textMuted)
              .lineLimit(1)
          }
          Spacer(minLength: 6)
          if refusal != nil {
            Text("Needs credits")
              .font(.footnote.weight(.semibold))
              .foregroundStyle(ADEColor.warning)
              .fixedSize()
          } else if let lasts {
            Text(lasts)
              .font(.footnote.weight(.semibold).monospacedDigit())
              .foregroundStyle(chosen ? CloudBrandColor.mark : ADEColor.textPrimary)
              .lineLimit(1)
              .fixedSize()
          }
          Image(systemName: "checkmark.circle.fill")
            .font(.system(size: 17, weight: .semibold))
            .foregroundStyle(CloudBrandColor.mark)
            .scaleEffect(chosen ? 1 : 0.3)
            .opacity(chosen ? 1 : 0)
            .accessibilityHidden(true)
        }
        VStack(alignment: .leading, spacing: 4) {
          if stacks {
            Text(shape)
              .font(.footnote.monospacedDigit())
              .foregroundStyle(ADEColor.textMuted)
          }
          Text(price(tier))
            .font(.footnote.monospacedDigit())
            .foregroundStyle(ADEColor.textSecondary)
            .fixedSize(horizontal: false, vertical: true)
          if tier.full {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
              Text("Full computer")
                .font(.caption2.weight(.semibold))
                .foregroundStyle(CloudBrandColor.mark)
                .padding(.horizontal, 6)
                .padding(.vertical, 2)
                .background(CloudBrandColor.violet.opacity(0.14), in: Capsule())
                .fixedSize()
              Text(tier.runs)
                .font(.footnote)
                .foregroundStyle(ADEColor.textSecondary)
                .fixedSize(horizontal: false, vertical: true)
            }
          }
        }
        .padding(.leading, indent)
      }
      .opacity(refusal == nil ? 1 : 0.55)
      .padding(.horizontal, 14)
      .padding(.vertical, 12)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background { rowPlane(chosen: chosen) }
      .contentShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
    }
    .buttonStyle(CloudPressStyle())
    .disabled(refusal != nil)
    .accessibilityElement(children: .combine)
    .accessibilityLabel("\(tier.label), \(shape)")
    .accessibilityValue([lasts.map { "\($0) left" }, price(tier)].compactMap { $0 }.joined(separator: ", "))
    .accessibilityAddTraits(chosen ? .isSelected : [])
    .accessibilityHint(refusal ?? "")
    .adeInspectable("Cloud.ComputerMenu.Size", metadata: ["size": tier.id])
  }

  /// The row's plane; the chosen one's violet highlight slides from row to row.
  private func rowPlane(chosen: Bool) -> some View {
    let shape = RoundedRectangle(cornerRadius: 14, style: .continuous)
    return ZStack {
      shape.fill(ADEColor.cardBackground)
      shape.strokeBorder(ADEKit.edge, lineWidth: 0.75)
      if chosen {
        shape
          .fill(CloudBrandColor.violet.opacity(0.12))
          .overlay(shape.strokeBorder(CloudBrandColor.mark.opacity(0.6), lineWidth: 1.25))
          .matchedGeometryEffect(id: "size", in: selection, isSource: true)
          .transition(.opacity)
      }
    }
  }

  /// Only while the size is the unpicked default: the server's rule
  /// (`startSizeOf`) may start a Medium for a project whose setup needed it.
  private var footnote: String? {
    guard onMac == nil, !choice.sizePicked, choice.sizeId == cloudDefaultStartSizeId, !choice.tiers.isEmpty else { return nil }
    let small = choice.tiers.first { $0.id == cloudDefaultStartSizeId }?.label ?? "Small"
    let medium = choice.tiers.first { $0.id == "medium" }?.label ?? "Medium"
    return "Default: \(small), or \(medium) if this project needed it."
  }

  // MARK: Mac

  private func macCard(_ offer: CloudMacOffer) -> some View {
    let shape = RoundedRectangle(cornerRadius: 14, style: .continuous)
    // As a size row: no credits for it while a Small still runs.
    let needsCredits = cloudStore.startRefusal(.small) == nil && cloudStore.startRefusal(.usesCredits) != nil
    return VStack(alignment: .leading, spacing: 6) {
      HStack(alignment: .center, spacing: 10) {
        CloudKindLogo(mac: true, size: rowIcon + 3)
          .foregroundStyle(ADEColor.textPrimary)
        Text(offer.label ?? "Mac")
          .font(.subheadline.weight(.semibold))
          .foregroundStyle(ADEColor.textPrimary)
          .layoutPriority(1)
        Spacer(minLength: 4)
        if needsCredits {
          Text("Needs credits")
            .font(.footnote.weight(.semibold))
            .foregroundStyle(ADEColor.warning)
            .fixedSize()
        }
        Image(systemName: "checkmark.circle.fill")
          .font(.system(size: 17, weight: .semibold))
          .foregroundStyle(CloudBrandColor.mark)
          .accessibilityHidden(true)
      }
      VStack(alignment: .leading, spacing: 6) {
        Text("macOS with Xcode and the Simulator.")
          .font(.footnote)
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
        // Why the picked model can't run on a Mac (the server's sentence).
        if let refused = choice.refusal {
          Text(refused)
            .font(.footnote)
            .foregroundStyle(ADEColor.warning)
            .fixedSize(horizontal: false, vertical: true)
        }
        if let keeps = offer.keeps {
          Button {
            withAnimation(reduceMotion ? nil : .snappy(duration: 0.22)) { macStopOpen.toggle() }
          } label: {
            HStack(spacing: 5) {
              Text("What stays when it stops")
                .font(.footnote.weight(.medium))
              Image(systemName: "chevron.down")
                .font(.caption2.weight(.bold))
                .rotationEffect(.degrees(macStopOpen ? 180 : 0))
            }
            .foregroundStyle(ADEColor.textSecondary)
            .padding(.vertical, 2)
            .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .accessibilityValue(macStopOpen ? "Open" : "Closed")
          if macStopOpen {
            Text(keeps)
              .font(.footnote)
              .foregroundStyle(ADEColor.textSecondary)
              .fixedSize(horizontal: false, vertical: true)
              .transition(.opacity)
          }
        }
      }
      .padding(.leading, rowIcon * 1.5 + 10)
    }
    .padding(.horizontal, 14)
    .padding(.vertical, 12)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background {
      ZStack {
        shape.fill(ADEColor.cardBackground)
        shape.fill(CloudBrandColor.violet.opacity(0.12))
        shape.strokeBorder(CloudBrandColor.mark.opacity(0.6), lineWidth: 1.25)
      }
    }
    .accessibilityElement(children: .contain)
    .adeInspectable("Cloud.ComputerMenu.MacCard")
  }

}

/// The start line's words (`CloudComputerSpecLine`): the shape and the price as
/// every price on the phone reads it, the Mac's by the minute and a size's by
/// the hour (the catalog's units). The pill says Linux or Mac and the size.
enum CloudStartWords {
  /// "6 CPU · 8 GB · 20 GB drive · 4 credits a minute with ads · 5 with no ads".
  static func mac(_ offer: CloudMacOffer, words: CloudBalanceWords, ad: CloudAdPriceWords?) -> String {
    "\(CloudMacWords.shapeText(offer)) · \(macPrice(offer, words: words, ad: ad))"
  }

  /// The Mac's price alone, for a line too narrow for the shape.
  static func macPrice(_ offer: CloudMacOffer, words: CloudBalanceWords, ad: CloudAdPriceWords?) -> String {
    CloudMacWords.rateText(offer, words: words, ad: ad)
  }

  /// "2 CPU · 4 GB · Free with ads · 1 credit an hour with no ads".
  static func linux(_ tier: CloudPhoneTier, words: CloudBalanceWords, ad: CloudAdPriceWords?) -> String {
    "\(tier.cpu) CPU · \(cloudGbText(tier.memoryGb)) GB · \(linuxPrice(tier, words: words, ad: ad))"
  }

  /// A size's price alone, for a line too narrow for the shape.
  static func linuxPrice(_ tier: CloudPhoneTier, words: CloudBalanceWords, ad: CloudAdPriceWords?) -> String {
    ad?.rate(tier.ratePair) ?? (tier.usesHours ? words.hourly(milli: tier.multiplierMilli) : "Free")
  }
}
