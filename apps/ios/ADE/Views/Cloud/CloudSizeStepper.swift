import SwiftUI

// The one size picker of a DAEX Cloud computer: its kind (Standard, Full, and
// a Mac where one is offered), then ◀ ▶ through that kind's sizes. New chats,
// Scouts and a computer's page all use it.

/// A kind of computer to pick.
enum CloudComputerKind: Hashable {
  case linux(CloudSizeKind)
  case mac

  var label: String {
    switch self {
    case .linux(let kind): return kind.label
    case .mac: return "Mac"
    }
  }
}

/// Standard | Full | Mac: only the kinds given.
struct CloudKindSwitch: View {
  let kinds: [CloudComputerKind]
  let selected: CloudComputerKind?
  let onSelect: (CloudComputerKind) -> Void
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.dynamicTypeSize) private var dynamicTypeSize
  @Namespace private var selection

  var body: some View {
    // One under the other at the largest text sizes, where the words don't fit side by side.
    let layout = dynamicTypeSize.isAccessibilitySize ? AnyLayout(VStackLayout(spacing: 0)) : AnyLayout(HStackLayout(spacing: 0))
    layout {
      ForEach(kinds, id: \.self) { kind in segment(kind) }
    }
    .padding(3)
    // Half the height of the one-row switch, so it is a capsule there.
    .background(ADEKit.track, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
    .accessibilityElement(children: .contain)
    .accessibilityLabel("Kind of computer")
  }

  private func segment(_ kind: CloudComputerKind) -> some View {
    let on = kind == selected
    return Button {
      guard !on else { return }
      withAnimation(reduceMotion ? .easeInOut(duration: 0.18) : .spring(.snappy(duration: 0.34, extraBounce: 0.06))) { onSelect(kind) }
    } label: {
      HStack(spacing: 6) {
        CloudKindLogo(mac: kind == .mac, size: 14)
        Text(kind.label)
          .font(.subheadline.weight(.semibold))
          .lineLimit(1)
          .minimumScaleFactor(0.7)
      }
      .foregroundStyle(on ? ADEColor.textPrimary : ADEColor.textSecondary)
      .frame(maxWidth: .infinity, minHeight: 38)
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
    .adeInspectable("Cloud.Kind.\(kind.label)")
  }
}

/// ◀ size ▶ through one kind's sizes, with what the shown one costs, how long
/// the credits last on it, its disk and what it runs. A step picks at once.
struct CloudSizeStepper: View {
  /// Every size to pick from, of both kinds (`cloudPickerSizes`).
  let sizes: [CloudPhoneTier]
  let selected: CloudPhoneTier
  /// The size the computer runs at now, marked Current; nil before there is one.
  var currentId: String? = nil
  /// What that size costs this computer now ("4 credits an hour"), said beside it while another one shows.
  var currentRate: String? = nil
  /// Standard | Full above it, and the size each was last on. Nil where the page has its own switch with a Mac.
  var memory: Binding<CloudSizeMemory>? = nil
  let words: CloudBalanceWords
  let leftMilli: Int?
  /// Both prices under Pricing v3.
  let ad: CloudAdPriceWords?
  /// Why this size can't start now, in a sentence.
  var refusal: String? = nil
  let onSelect: (CloudPhoneTier) -> Void
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.dynamicTypeSize) private var dynamicTypeSize
  @Environment(\.isEnabled) private var isEnabled

  private var steps: [CloudPhoneTier] { sizes.filter { $0.kind == selected.kind } }
  private var at: Int { steps.firstIndex { $0.id == selected.id } ?? 0 }
  private var kinds: [CloudSizeKind] { CloudSizeKind.allCases.filter { kind in sizes.contains { $0.kind == kind } } }

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      if let memory, kinds.count > 1 {
        CloudKindSwitch(kinds: kinds.map(CloudComputerKind.linux), selected: .linux(selected.kind)) { kind in
          guard case .linux(let kind) = kind, let next = memory.wrappedValue.size(in: kind, from: selected, of: sizes) else { return }
          onSelect(next)
        }
      }
      if let nowLine {
        Text(nowLine)
          .font(.footnote.monospacedDigit())
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
      }
      stepper
      facts
    }
    .opacity(isEnabled ? 1 : 0.55)
    .sensoryFeedback(.selection, trigger: selected.id)
    .adeInspectable("Cloud.SizeStepper", metadata: ["size": selected.id])
  }

  /// "Now: Medium, 1 credit an hour" while another size shows: what the change is from.
  private var nowLine: String? {
    guard let currentId, currentId != selected.id, let current = sizes.first(where: { $0.id == currentId }) else { return nil }
    return "Now: \([current.label, currentRate].compactMap { $0 }.joined(separator: ", "))"
  }

  private func priceText(_ size: CloudPhoneTier) -> String { ad?.rate(size.ratePair) ?? words.uses(size) }

  /// "Medium, 4 CPU, 8 GB memory, 1 credit an hour, size 2 of 4".
  private func spoken(_ size: CloudPhoneTier) -> String {
    let named = size.isTier ? [size.label] + size.specs : [size.label]
    let place = steps.firstIndex { $0.id == size.id }.map { "size \($0 + 1) of \(steps.count)" }
    return (named + [priceText(size), size.id == currentId ? "its size now" : nil, place]).compactMap { $0 }.joined(separator: ", ")
  }

  @discardableResult
  private func step(_ by: Int) -> CloudPhoneTier? {
    guard steps.indices.contains(at + by) else { return nil }
    let next = steps[at + by]
    withAnimation(reduceMotion ? nil : .snappy(duration: 0.2)) { onSelect(next) }
    return next
  }

  private func arrow(_ symbol: String, _ label: String, by: Int) -> some View {
    let on = steps.indices.contains(at + by)
    return Button {
      // VoiceOver stays on the arrow, so it is told what the tap picked.
      if let next = step(by) { AccessibilityNotification.Announcement(spoken(next)).post() }
    } label: {
      Image(systemName: symbol)
        .font(.system(size: 14, weight: .bold))
        .foregroundStyle(on ? ADEColor.textPrimary : ADEColor.textMuted.opacity(0.5))
        .frame(width: 44, height: 44)
        .background(ADEKit.track, in: Circle())
        .contentShape(Circle())
    }
    .buttonStyle(CloudPressStyle(scale: 0.92))
    .disabled(!on)
    .accessibilityLabel(label)
  }

  @ViewBuilder
  private var stepper: some View {
    let smaller = arrow("chevron.left", "Smaller size", by: -1)
    let bigger = arrow("chevron.right", "Bigger size", by: 1)
    if dynamicTypeSize.isAccessibilitySize {
      // The size takes the whole width; the arrows go under it.
      VStack(spacing: 10) {
        shownSize
        HStack(spacing: 24) { smaller; bigger }
      }
    } else {
      HStack(spacing: 10) { smaller; shownSize; bigger }
    }
  }

  private var shownSize: some View {
    let largeText = dynamicTypeSize.isAccessibilitySize
    let current = selected.id == currentId
    return VStack(spacing: 5) {
      Text("\(selected.cpu) CPU · \(cloudGbText(selected.memoryGb)) GB")
        .font(.title3.weight(.semibold).monospacedDigit())
        .foregroundStyle(ADEColor.textPrimary)
        .contentTransition(.numericText())
        .multilineTextAlignment(.center)
        .lineLimit(largeText ? nil : 1)
        .minimumScaleFactor(largeText ? 1 : 0.7)
      // A size with no name of its own shows only its shape: the kind is said above it.
      let layout = largeText ? AnyLayout(VStackLayout(spacing: 6)) : AnyLayout(HStackLayout(spacing: 6))
      layout {
        CloudSizeIcon(tierId: selected.id, height: 10)
        if let name = selected.tierName {
          Text(name)
            .font(.footnote.weight(.medium))
            .foregroundStyle(ADEColor.textSecondary)
        }
        if current { ADEKitTag(text: "Current", tone: .ok) }
      }
      if steps.count > 1 {
        HStack(spacing: 5) {
          ForEach(steps) { size in
            Circle()
              .fill(size.id == selected.id ? CloudBrandColor.mark : ADEColor.textMuted.opacity(0.35))
              .frame(width: 5, height: 5)
          }
        }
        .padding(.top, 2)
      }
    }
    .frame(maxWidth: .infinity)
    .accessibilityElement(children: .ignore)
    .accessibilityLabel("Computer size")
    .accessibilityValue(spoken(selected))
    .accessibilityAdjustableAction { direction in
      switch direction {
      case .increment: step(1)
      case .decrement: step(-1)
      @unknown default: break
      }
    }
  }

  private var facts: some View {
    // Time left at the price paid now: the ad price while ads are on, but never for a computer a cloud chat borrowed.
    let now = ad?.adsCoverAnother == true ? selected : selected.atPriceNow(cloudPricing())
    let left = selected.isFreeOnlyWithAds(now: now) ? "Free in chats with ads" : now.hoursLine(leftMilli: leftMilli, words: words)
    let price = priceText(selected)
    return VStack(alignment: .leading, spacing: 6) {
      if let refusal {
        CloudSizeFact(symbol: "exclamationmark.triangle", text: refusal, tint: ADEColor.warningText)
      }
      // A size that uses no credits has no time left to tell: its price says it.
      if left != price { CloudSizeFact(symbol: "clock", text: left) }
      CloudSizeFact(symbol: "creditcard", text: price)
      if let max = selected.diskMaxGb { CloudSizeFact(symbol: "internaldrive", text: "Disk up to \(cloudGbText(max)) GB") }
      CloudSizeFact(symbol: selected.full ? "shippingbox" : "terminal", text: selected.runsSentence)
    }
  }
}

/// One line under a size, or under the Mac beside them: its time left, price, disk or what it runs.
struct CloudSizeFact: View {
  let symbol: String
  let text: String
  var tint: Color = ADEColor.textSecondary

  var body: some View {
    HStack(alignment: .firstTextBaseline, spacing: 8) {
      Image(systemName: symbol)
        .font(.system(size: 11, weight: .medium))
        .foregroundStyle(tint == ADEColor.textSecondary ? ADEColor.textMuted : tint)
        .frame(width: 16)
        .accessibilityHidden(true)
      Text(text)
        .font(.footnote.monospacedDigit())
        .foregroundStyle(tint)
        .fixedSize(horizontal: false, vertical: true)
    }
  }
}
