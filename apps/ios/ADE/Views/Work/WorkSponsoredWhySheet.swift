import SwiftUI
import UIKit

// MARK: - "Why am I seeing this?" sheet

/// The source of a card can be a cloud lane outside the chat displaying it.
struct WorkSponsoredWhyContext: Equatable {
  enum Kind { case cloud, freeModels, phone, timed, routed }

  let kind: Kind
  var chatId: String?
  var chatTitle: String?
  var isCurrentChat = false
  var proved = false

  static func resolve(
    freeModels: CloudFreeModelsState?,
    holdsPhone: Bool,
    instanceId: String?,
    chatId: String?,
    chatTitle: String?,
    timed: Bool = false,
    isCurrentChat: Bool = true
  ) -> WorkSponsoredWhyContext {
    let kind: Kind
    if freeModels != nil { kind = .freeModels }
    else if instanceId == nil && holdsPhone { kind = .phone }
    else { kind = timed ? .timed : .cloud }
    return Self(kind: kind, chatId: chatId, chatTitle: chatTitle, isCurrentChat: isCurrentChat)
  }

  var sourceURL: URL? {
    guard !isCurrentChat,
          let id = chatId?.trimmingCharacters(in: .whitespacesAndNewlines),
          id != "sidebar",
          !id.hasPrefix("sidebar:"),
          ADEDeepLinkURLParsing.isValidOpaqueId(id) else { return nil }
    return URL(string: workSessionDeepLink(sessionId: id, laneId: nil, form: .ade))
  }
}

/// Tiny `?` button placed beside the hide button on every sponsored card.
struct WorkSponsoredWhyButton: View {
  let context: WorkSponsoredWhyContext
  /// Compact circular style beside the corner close button.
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
    .workSponsoredWhySheet(isPresented: $open, context: context)
  }
}

/// Wait for the sheet to close before the router changes chats or opens Settings.
private struct WorkSponsoredWhyPresentation: ViewModifier {
  @Binding var isPresented: Bool
  let context: WorkSponsoredWhyContext
  @State private var destination: URL?

  func body(content: Content) -> some View {
    content.sheet(isPresented: $isPresented, onDismiss: {
      guard let url = destination else { return }
      destination = nil
      DeepLinkRouter.shared.handle(url)
    }) {
      WorkSponsoredWhySheet(context: context) { destination = $0 }
    }
  }
}

extension View {
  func workSponsoredWhySheet(isPresented: Binding<Bool>, context: WorkSponsoredWhyContext) -> some View {
    modifier(WorkSponsoredWhyPresentation(isPresented: isPresented, context: context))
  }
}

struct WorkSponsoredWhySheet: View {
  let context: WorkSponsoredWhyContext
  let onNavigate: (URL) -> Void
  @Environment(\.dismiss) private var dismiss
  @State private var contentHeight: CGFloat = 390

  private var headerSymbol: String {
    switch context.kind {
    case .freeModels: return "sparkles"
    case .phone: return "iphone"
    case .timed: return "clock"
    case .routed: return "arrow.branch"
    case .cloud: return "cloud"
    }
  }

  private var headerTint: ADESettingsTint {
    switch context.kind {
    case .freeModels: return .green
    case .phone: return .blue
    case .timed: return .accent
    case .routed: return .violet
    case .cloud: return .violet
    }
  }

  private var headerTitle: String {
    switch context.kind {
    case .freeModels: return "\(Brand.name) Free Models"
    case .phone: return "\(Brand.cloudName) iPhone"
    case .timed: return "Active \(Brand.cloudName) turn"
    case .routed: return "\(Brand.cloudName) lane"
    case .cloud: return "\(Brand.cloudName) computer"
    }
  }

  private var explanation: String {
    switch context.kind {
    case .freeModels: return "Ads cover the cost of running \(Brand.name) Free Models in this chat."
    case .phone: return "This chat uses a \(Brand.cloudName) iPhone with ads turned on."
    case .timed: return "Ads refresh periodically while a long turn runs on \(Brand.cloudName)."
    case .routed:
      let lane = context.chatTitle ?? "a lane started here"
      let source = "For \(lane) on \(Brand.cloudName)."
      return context.proved ? "\(source) This card keeps the lane at the price with ads." : source
    case .cloud: return "This session runs on a \(Brand.cloudName) computer with ads turned on."
    }
  }

  private var optOut: String {
    context.kind == .freeModels
      ? "Turn off Free Models to stop these ads."
      : "Turn off ads in \(Brand.cloudName) settings."
  }

  private var fittedDetent: PresentationDetent {
    .height(max(350, min(contentHeight + 76, 560)))
  }

  var body: some View {
    NavigationStack {
      ScrollView {
        VStack(alignment: .leading, spacing: 18) {
          headerCard
          sourceSection
          controlsSection
        }
        .padding(.horizontal, 16)
        .padding(.top, 12)
        .padding(.bottom, 22)
        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height in
          if height > 0 { contentHeight = height }
        }
      }
      .scrollBounceBehavior(.basedOnSize)
      .background(ADEColor.pageBackground.ignoresSafeArea())
      .navigationTitle("Why am I seeing this?")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .confirmationAction) {
          Button("Done") { dismiss() }
            .fontWeight(.semibold)
        }
      }
    }
    .presentationDetents([fittedDetent, .large])
    .presentationDragIndicator(.visible)
  }

  private var headerCard: some View {
    HStack(alignment: .top, spacing: 12) {
      ADESettingsIconTile(symbol: headerSymbol, tint: headerTint, size: 38, solid: true)
      VStack(alignment: .leading, spacing: 3) {
        Text(headerTitle)
          .font(.subheadline.weight(.semibold))
          .foregroundStyle(ADEColor.textPrimary)
        Text(explanation)
          .font(.footnote)
          .foregroundStyle(ADEColor.textSecondary)
          .lineSpacing(1.5)
          .fixedSize(horizontal: false, vertical: true)
      }
      Spacer(minLength: 0)
    }
    .adeKitCard(padding: 14)
    .accessibilityElement(children: .combine)
  }

  private var sourceSection: some View {
    VStack(alignment: .leading, spacing: 8) {
      ADEEyebrow("Shown for")
        .padding(.horizontal, 4)
      ADESettingsRows {
        if let url = context.sourceURL {
          Button {
            ADEHaptics.light()
            onNavigate(url)
            dismiss()
          } label: {
            sourceRow(linked: true)
          }
          .buttonStyle(ADEKitRowButtonStyle())
          .accessibilityHint("Open source session")
        } else {
          sourceRow(linked: false)
        }
      }
    }
  }

  private func sourceRow(linked: Bool) -> some View {
    let routed = context.kind == .routed
    let title = context.chatTitle?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    return HStack(spacing: 12) {
      ADESettingsIconTile(symbol: routed ? "cloud" : "bubble.left", tint: .accent, size: 32)
      VStack(alignment: .leading, spacing: 2) {
        Text(title.isEmpty ? (routed ? "\(Brand.cloudName) lane" : "This chat") : title)
          .font(.subheadline.weight(.semibold))
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(2)
        Text(routed ? "Source lane" : "Source session")
          .font(.caption)
          .foregroundStyle(ADEColor.textSecondary)
      }
      Spacer(minLength: 6)
      if linked {
        HStack(spacing: 3) {
          Text("Open")
            .font(.caption.weight(.semibold))
          Image(systemName: "chevron.right")
            .font(.system(size: 10.5, weight: .semibold))
        }
        .foregroundStyle(ADEColor.accentText)
        .padding(.horizontal, 9)
        .padding(.vertical, 5)
        .background(ADEColor.accent.opacity(0.12), in: Capsule(style: .continuous))
        .accessibilityHidden(true)
      } else if context.isCurrentChat {
        ADEKitTag(text: "Current session", tone: .neutral, keepsCase: true)
      }
    }
    .padding(.horizontal, 14)
    .padding(.vertical, 12)
    .contentShape(Rectangle())
    .accessibilityElement(children: .combine)
  }

  private var controlsSection: some View {
    VStack(alignment: .leading, spacing: 8) {
      ADEEyebrow("Controls")
        .padding(.horizontal, 4)
      ADESettingsRows {
        Button {
          ADEHaptics.light()
          if let url = URL(string: "ade://settings/integrations.ade-cloud") {
            onNavigate(url)
            dismiss()
          }
        } label: {
          HStack(spacing: 12) {
            ADESettingsIconTile(symbol: "slider.horizontal.3", tint: .slate, size: 30)
            VStack(alignment: .leading, spacing: 2) {
              Text("Manage ads in Settings")
                .font(.subheadline.weight(.medium))
                .foregroundStyle(ADEColor.textPrimary)
              Text(optOut)
                .font(.caption)
                .foregroundStyle(ADEColor.textSecondary)
                .lineLimit(2)
            }
            Spacer(minLength: 6)
            ADESettingsChevron()
          }
          .padding(.horizontal, 14)
          .padding(.vertical, 11)
          .contentShape(Rectangle())
        }
        .buttonStyle(ADEKitRowButtonStyle())

        // Inline cards override openURL to handle their own ad links.
        Button {
          ADEHaptics.light()
          if let url = URL(string: "https://daex.dev/privacy#sponsored") {
            UIApplication.shared.open(url)
          }
        } label: {
          HStack(spacing: 12) {
            ADESettingsIconTile(symbol: "hand.raised", tint: .blue, size: 30)
            VStack(alignment: .leading, spacing: 2) {
              Text("How ad privacy works")
                .font(.subheadline.weight(.medium))
                .foregroundStyle(ADEColor.textPrimary)
              Text("See what \(Brand.name) shares with ad partners.")
                .font(.caption)
                .foregroundStyle(ADEColor.textSecondary)
                .lineLimit(2)
            }
            Spacer(minLength: 6)
            Image(systemName: "arrow.up.right")
              .font(.system(size: 11.5, weight: .semibold))
              .foregroundStyle(ADEColor.textMuted)
              .accessibilityHidden(true)
          }
          .padding(.horizontal, 14)
          .padding(.vertical, 11)
          .contentShape(Rectangle())
        }
        .buttonStyle(ADEKitRowButtonStyle())
        .accessibilityAddTraits(.isLink)
      }
    }
  }
}
