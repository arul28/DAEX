import SwiftUI

/// What is left today of the account's DAEX Free Models: one percentage for
/// metered models, and when it is full again, in the person's own time. It is read
/// again when it opens and every 10 seconds while it is on screen. The
/// desktop's `FreeModelsDayBar`.
struct WorkFreeModelsDayBar: View {
  @Environment(\.scenePhase) private var scenePhase

  let usage: CloudFreeModelsUsage
  let syncService: SyncService
  var hasNoBarModels = false
  /// Names the bar where it sits among others (the DAEX Cloud card).
  var title: String? = nil
  var color: Color = ADEKit.fill
  var text: Color = ADEColor.textPrimary
  var secondaryText: Color = ADEColor.textSecondary

  var body: some View {
    let now = usage.at(Date())
    let available = now.leftPercent == 0 && hasNoBarModels ? "DeepSeek & GLM are still Unlimited" : nil
    let left = "\(now.leftPercent)% left\(title == nil ? " today" : "")"
    let resets = "Resets at \(workAdeFreeResetTime(now.resets))"
    VStack(alignment: .leading, spacing: 8) {
      ViewThatFits(in: .horizontal) {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
          if let title {
            titleText(title)
          } else {
            ADEEyebrow("Daily allowance · Ad-supported")
          }
          leftText(left)
          Spacer(minLength: 8)
          resetText(resets)
        }
        VStack(alignment: .leading, spacing: 3) {
          if let title {
            titleText(title)
          } else {
            ADEEyebrow("Daily allowance · Ad-supported")
          }
          HStack(alignment: .firstTextBaseline, spacing: 8) {
            leftText(left)
            Spacer(minLength: 8)
            resetText(resets)
          }
        }
      }
      ADEKitMeter(
        fraction: Double(now.leftPercent) / 100,
        color: ADEUsagePressure.color(percentLeft: Double(now.leftPercent), fallback: color),
        height: 6
      )
      if let available {
        HStack(spacing: 5) {
          Image(systemName: "checkmark.circle.fill")
            .font(.system(size: 11.5, weight: .semibold))
            .accessibilityHidden(true)
          Text(available)
            .font(.caption.weight(.semibold))
            .fixedSize(horizontal: false, vertical: true)
        }
        .foregroundStyle(ADEColor.success)
        .padding(.top, 1)
      }
    }
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(title ?? "\(Brand.name) Free Models")
    .accessibilityValue([left, resets, available].compactMap { $0 }.joined(separator: ". "))
    .task(id: scenePhase) {
      guard scenePhase == .active else { return }
      while !Task.isCancelled {
        await AccountCloudStore.shared.refreshFreeModelsUsage(using: syncService)
        try? await Task.sleep(for: .seconds(10))
      }
    }
  }

  private func titleText(_ title: String) -> some View {
    Text(title).font(.system(size: 12.5, weight: .medium)).foregroundStyle(text).lineLimit(1)
  }

  private func leftText(_ left: String) -> some View {
    Text(left).font(.system(size: 12.5, weight: title == nil ? .medium : .regular)).monospacedDigit()
      .foregroundStyle(title == nil ? text : secondaryText).lineLimit(1)
  }

  private func resetText(_ resets: String) -> some View {
    Text(resets).font(.system(size: 12)).monospacedDigit().foregroundStyle(secondaryText).lineLimit(1)
  }
}
