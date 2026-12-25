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
  @Namespace private var selection

  var body: some View {
    HStack(spacing: 0) {
      ForEach(kinds, id: \.self) { kind in segment(kind) }
    }
    .padding(3)
    .background(ADEKit.track, in: Capsule(style: .continuous))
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
      stepper
      facts
    }
    .opacity(isEnabled ? 1 : 0.55)
    .sensoryFeedback(.selection, trigger: selected.id)
    .adeInspectable("Cloud.SizeStepper", metadata: ["size": selected.id])
  }

  private func step(_ by: Int) {
    guard steps.indices.contains(at + by) else { return }
    withAnimation(reduceMotion ? nil : .snappy(duration: 0.2)) { onSelect(steps[at + by]) }
  }

  private func arrow(_ symbol: String, _ label: String, by: Int) -> some View {
    let on = steps.indices.contains(at + by)
    return Button { step(by) } label: {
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

  private var stepper: some View {
    HStack(spacing: 10) {
      arrow("chevron.left", "Smaller size", by: -1)
      VStack(spacing: 5) {
        Text("\(selected.cpu) CPU · \(cloudGbText(selected.memoryGb)) GB")
          .font(.title3.weight(.semibold).monospacedDigit())
          .foregroundStyle(ADEColor.textPrimary)
          .contentTransition(.numericText())
          .lineLimit(1)
          .minimumScaleFactor(0.7)
        HStack(spacing: 6) {
          CloudSizeIcon(tierId: selected.id, height: 10)
          Text(selected.nameBesideShape)
            .font(.footnote.weight(.medium))
            .foregroundStyle(ADEColor.textSecondary)
          if selected.id == currentId { ADEKitTag(text: "Current", tone: .ok) }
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
      .accessibilityLabel("\(selected.label), \(selected.specs.joined(separator: ", "))\(selected.id == currentId ? ", its size now" : "")")
      .accessibilityValue("Size \(at + 1) of \(steps.count)")
      .accessibilityAdjustableAction { direction in
        switch direction {
        case .increment: step(1)
        case .decrement: step(-1)
        @unknown default: break
        }
      }
      arrow("chevron.right", "Bigger size", by: 1)
    }
  }

  private var facts: some View {
    // Time left at the price paid now: the ad price while ads are on, but never for a computer a cloud chat borrowed.
    let now = ad?.adsCoverAnother == true ? selected : selected.atPriceNow(cloudPricing())
    let left = selected.isFreeOnlyWithAds(now: now) ? "Free in chats with ads" : now.hoursLine(leftMilli: leftMilli, words: words)
    let price = ad?.rate(selected.ratePair) ?? words.uses(selected)
    return VStack(alignment: .leading, spacing: 6) {
      if let refusal {
        fact("exclamationmark.triangle", refusal, tint: ADEColor.warningText)
      }
      // A size that uses no credits has no time left to tell: its price says it.
      if left != price { fact("clock", left) }
      fact("creditcard", price)
      if let max = selected.diskMaxGb { fact("internaldrive", "Disk up to \(cloudGbText(max)) GB") }
      fact(selected.full ? "shippingbox" : "terminal", selected.runsSentence)
    }
  }

  private func fact(_ symbol: String, _ text: String, tint: Color = ADEColor.textSecondary) -> some View {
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
