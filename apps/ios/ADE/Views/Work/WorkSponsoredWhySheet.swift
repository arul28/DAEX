import SwiftUI
import UIKit

// MARK: - "Why am I seeing this?" sheet

/// Context describing why a specific sponsored card is shown so the `?` sheet
/// gives a friendly, accurate consumer-facing explanation for each scenario.
enum WorkSponsoredWhyContext: Equatable {
  case cloud(chatTitle: String?)
  case freeModels
  case phone(chatTitle: String?)
  case timed(chatTitle: String?)
  case routed(CloudSponsoredRouted, proved: Bool)

  /// Unified context resolver shared across reply, inline, and dock slots (mirrors desktop `whyContextFor`).
  static func resolve(
    freeModels: CloudFreeModelsState?,
    holdsPhone: Bool,
    instanceId: String?,
    chatTitle: String?,
    timed: Bool = false
  ) -> WorkSponsoredWhyContext {
    if freeModels != nil { return .freeModels }
    if instanceId == nil && holdsPhone { return .phone(chatTitle: chatTitle) }
    return timed ? .timed(chatTitle: chatTitle) : .cloud(chatTitle: chatTitle)
  }
}

/// Tiny `?` button placed beside the hide button on every sponsored card.
struct WorkSponsoredWhyButton: View {
  let context: WorkSponsoredWhyContext
  /// Compact circular badge style (used beside the corner `×` badge on Gravity cards).
  var badge = false
  @State private var open = false

  var body: some View {
    Button { open = true } label: {
      if badge {
        Text("?")
          .font(.system(size: 9.5, weight: .bold))
          .foregroundStyle(ADEColor.textSecondary)
          .frame(width: 22, height: 22)
          .background(ADEColor.raisedBackground, in: Circle())
          .overlay(Circle().strokeBorder(ADEColor.border, lineWidth: 0.75))
      } else {
        Image(systemName: "questionmark.circle")
          .font(.system(size: 12, weight: .medium))
          .foregroundStyle(ADEColor.textMuted)
          .frame(width: 26, height: 28)
          .contentShape(Rectangle())
      }
    }
    .buttonStyle(.plain)
    .accessibilityLabel("Why am I seeing this ad?")
    .sheet(isPresented: $open) {
      WorkSponsoredWhySheet(context: context)
    }
  }
}

/// Tailored, friendly explanation sheet explaining why this ad is shown, how
/// ad-supported pricing keeps DAEX affordable, and how to turn ads off anytime.
struct WorkSponsoredWhySheet: View {
  let context: WorkSponsoredWhyContext
  @Environment(\.dismiss) private var dismiss
  @ObservedObject private var accountStore = AccountCloudStore.shared

  private var isFreePlan: Bool { accountStore.account?.freeRulesApply == true }
  private var discountPct: Int { accountStore.account?.pricing?.ads.discountPct ?? 0 }
  private var timedMinutes: Int { max(1, accountStore.account?.sponsoredCards?.timed?.everyMinutes ?? 15) }

  private var heading: String {
    switch context {
    case .freeModels: return "Why you're seeing ads with \(Brand.name) Free Models"
    case .phone: return "Why you're seeing ads with \(Brand.cloudName) iPhone"
    case .timed: return "Why you're seeing a card during this run"
    case .routed: return "Why you're seeing a card for your cloud lane"
    case .cloud: return "Why you're seeing ads on \(Brand.cloudName)"
    }
  }

  private var scenarioLine: String {
    switch context {
    case .freeModels:
      return "This chat is using \(Brand.name) Free Models. Sponsored cards pay for the model calls so you can use them at no cost."
    case .phone(let title):
      let name = title?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      return name.isEmpty
        ? "This chat is running an iOS simulator on a \(Brand.cloudName) iPhone with ad-supported pricing turned on."
        : "“\(name)” is using a \(Brand.cloudName) iPhone with ad-supported pricing turned on."
    case .timed(let title):
      let name = title?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      return name.isEmpty
        ? "This chat has been running on \(Brand.cloudName) for over \(timedMinutes) minutes, so we show a quiet card here periodically while your agent works."
        : "“\(name)” has been running on \(Brand.cloudName) for over \(timedMinutes) minutes, so we show a quiet card periodically while your agent works."
    case .routed(let routed, let proved):
      let lane = cloudSponsoredLaneDisplayName(routed.laneName)
      let effect = proved
        ? "Showing a card here keeps that cloud computer on ad-supported pricing while you work."
        : "Your account has ad-supported pricing turned on for \(Brand.cloudName)."
      if let lane {
        return "Your agent started “\(lane)” on \(Brand.cloudName) from this chat. \(effect)"
      }
      return "Your agent started work on \(Brand.cloudName) from this chat. \(effect)"
    case .cloud(let title):
      let name = title?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      return name.isEmpty
        ? "This chat is running on a \(Brand.cloudName) computer with ad-supported pricing turned on."
        : "“\(name)” is running on a \(Brand.cloudName) computer with ad-supported pricing turned on."
    }
  }

  private var valueLine: String {
    if case .freeModels = context {
      return "Ads help pay for the AI model so you can chat for free on any computer."
    }
    if discountPct > 0 {
      return "Keeping ads on saves you \(discountPct)% on \(Brand.cloudName) computers and Cloud iPhone — it's how we keep cloud compute so affordable."
    }
    if isFreePlan {
      return "Ads help pay for the cloud servers so we can keep \(Brand.cloudName) Free available at no cost."
    }
    return "Keeping ads on lowers your \(Brand.cloudName) credit rate so your included cloud hours stretch much further."
  }

  private var optOutLine: String {
    if case .freeModels = context {
      return "You can turn off \(Brand.name) Free Models anytime in Settings › \(Brand.cloudName), or pick any other model in the model picker."
    }
    if isFreePlan {
      return "You can turn ads off anytime in Settings › \(Brand.cloudName). You can always keep using \(Brand.name) on your own computers for free with zero ads, or use your credits for ad-free cloud time."
    }
    return "You can turn ads off anytime in Settings › \(Brand.cloudName). Everything still works the same — your cloud computers and Cloud iPhone simply use the standard (non-ad) credit rate instead, and local chats never show ads."
  }

  private var privacyLine: String {
    if case .freeModels = context { return CloudFreeModelsState.whyReceives }
    return CloudAdPriceWords.dataLine
  }

  var body: some View {
    NavigationStack {
      ScrollView {
        VStack(alignment: .leading, spacing: 14) {
          HStack(spacing: 10) {
            Image(systemName: "megaphone.fill")
              .font(.system(size: 14, weight: .semibold))
              .foregroundStyle(ADEColor.accent)
              .frame(width: 34, height: 34)
              .background(ADEColor.accent.opacity(0.14), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
              .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
              Text(heading)
                .font(.system(size: 16, weight: .semibold))
                .foregroundStyle(ADEColor.textPrimary)
              Text("Sponsored cards help keep \(Brand.name) affordable")
                .font(.system(size: 12.5))
                .foregroundStyle(ADEColor.textMuted)
            }
          }

          VStack(alignment: .leading, spacing: 11) {
            row("sparkles", title: "Why this card is here", detail: scenarioLine)
            row("tag", title: "What it pays for", detail: valueLine)
            if case .freeModels = context {
              row("wifi.slash", title: "If no ad can be shown", detail: "Some of these models pause on that connection until one can.")
            }
            row("slider.horizontal.3", title: "How to turn ads off", detail: optOutLine)
            row("hand.raised", title: "Privacy", detail: privacyLine, fine: true)
          }
          .padding(13)
          .frame(maxWidth: .infinity, alignment: .leading)
          .background(ADEColor.textPrimary.opacity(0.03), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
          .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(ADEKit.edge, lineWidth: 0.75))
        }
        .padding(.horizontal, 18)
        .padding(.top, 10)
        .padding(.bottom, 16)
      }
      .safeAreaInset(edge: .bottom) {
        VStack(spacing: 8) {
          WorkSponsoredCTA(title: "Manage ads in Settings", primary: true, fill: true) {
            dismiss()
            if let url = URL(string: "ade://settings/integrations.ade-cloud") {
              DeepLinkRouter.shared.handle(url)
            }
          }
          HStack {
            Button {
              if let url = URL(string: "https://daex.dev/privacy#sponsored") { UIApplication.shared.open(url) }
            } label: {
              HStack(spacing: 3) {
                Text("How ads work")
                Image(systemName: "arrow.up.right").font(.system(size: 9, weight: .bold))
              }
              .font(.system(size: 12.5))
              .foregroundStyle(ADEColor.textMuted)
            }
            .buttonStyle(.plain)
            Spacer()
            Button("Got it") { dismiss() }
              .font(.system(size: 13, weight: .medium))
              .foregroundStyle(ADEColor.textSecondary)
          }
          .padding(.top, 2)
        }
        .padding(.horizontal, 18)
        .padding(.top, 10)
        .padding(.bottom, 12)
        .background(.ultraThinMaterial)
      }
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .topBarTrailing) {
          Button { dismiss() } label: {
            Image(systemName: "xmark")
              .font(.system(size: 12, weight: .semibold))
              .foregroundStyle(ADEColor.textSecondary)
          }
          .accessibilityLabel("Close")
        }
      }
    }
    .presentationDetents([.fraction(0.78), .large])
    .presentationDragIndicator(.visible)
  }

  private func row(_ symbol: String, title: String, detail: String, fine: Bool = false) -> some View {
    HStack(alignment: .top, spacing: 9) {
      Image(systemName: symbol)
        .font(.system(size: 12, weight: .medium))
        .foregroundStyle(ADEColor.textMuted)
        .frame(width: 16, height: 18)
        .accessibilityHidden(true)
      VStack(alignment: .leading, spacing: 2) {
        Text(title)
          .font(.system(size: 12.5, weight: .semibold))
          .foregroundStyle(ADEColor.textPrimary)
        Text(detail)
          .font(.system(size: fine ? 11.5 : 12.5))
          .foregroundStyle(fine ? ADEColor.textMuted : ADEColor.textSecondary)
          .lineSpacing(1.5)
          .fixedSize(horizontal: false, vertical: true)
      }
    }
  }
}
