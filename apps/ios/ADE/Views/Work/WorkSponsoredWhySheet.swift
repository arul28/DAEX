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

  private var explanation: String {
    switch context.kind {
    case .freeModels: return "This chat uses ad-supported \(Brand.name) Free Models."
    case .phone: return "This chat uses a \(Brand.cloudName) iPhone with ads enabled."
    case .timed: return "Ads appear periodically while this chat runs on \(Brand.cloudName)."
    case .routed: return "A lane started from this chat uses ad-supported \(Brand.cloudName) pricing."
    case .cloud: return "This chat runs on a \(Brand.cloudName) computer with ads enabled."
    }
  }

  private var optOut: String {
    context.kind == .freeModels
      ? "Turn off Free Models in Settings to stop these ads."
      : "Turn off ads in Settings under \(Brand.cloudName)."
  }

  var body: some View {
    NavigationStack {
      ScrollView {
        VStack(alignment: .leading, spacing: 16) {
          Text(explanation)
            .font(.subheadline)
            .foregroundStyle(ADEColor.textPrimary)
          if let url = context.sourceURL {
            Button {
              onNavigate(url)
              dismiss()
            } label: {
              sourceCard(linked: true)
            }
            .buttonStyle(.plain)
            .accessibilityHint("Open source chat")
          } else {
            sourceCard(linked: false)
          }
          Text(optOut)
            .font(.footnote)
            .foregroundStyle(ADEColor.textSecondary)
          // Inline cards override openURL to handle their own ad links.
          Button {
            if let url = URL(string: "https://daex.dev/privacy#sponsored") { UIApplication.shared.open(url) }
          } label: {
            Label("Privacy", systemImage: "arrow.up.right")
              .font(.footnote.weight(.medium))
              .foregroundStyle(ADEColor.accentText)
          }
          .accessibilityAddTraits(.isLink)
        }
        .padding(18)
      }
      .safeAreaInset(edge: .bottom) {
        WorkSponsoredCTA(title: "Manage ads in Settings", primary: true, fill: true) {
          if let url = URL(string: "ade://settings/integrations.ade-cloud") {
            onNavigate(url)
            dismiss()
          }
        }
        .padding(.horizontal, 18)
        .padding(.vertical, 12)
      }
      .navigationTitle("Why am I seeing this?")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .confirmationAction) {
          Button("Done") { dismiss() }
        }
      }
    }
    .presentationDetents([.medium, .large])
    .presentationDragIndicator(.visible)
  }

  private func sourceCard(linked: Bool) -> some View {
    let routed = context.kind == .routed
    let title = context.chatTitle?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    return HStack(spacing: 12) {
      Image(systemName: routed ? "cloud" : "bubble.left")
        .foregroundStyle(ADEColor.accentText)
        .accessibilityHidden(true)
      VStack(alignment: .leading, spacing: 3) {
        Text(routed ? "Source lane" : "Source chat")
          .font(.caption)
          .foregroundStyle(ADEColor.textSecondary)
        Text(title.isEmpty ? (routed ? "\(Brand.cloudName) lane" : "This chat") : title)
          .font(.subheadline.weight(.semibold))
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(2)
      }
      Spacer(minLength: 4)
      if linked {
        Image(systemName: "chevron.right")
          .font(.caption.weight(.semibold))
          .foregroundStyle(ADEColor.textMuted)
          .accessibilityHidden(true)
      } else if context.isCurrentChat {
        Text("This chat")
          .font(.caption2.weight(.medium))
          .foregroundStyle(ADEColor.textSecondary)
          .padding(.horizontal, 7)
          .padding(.vertical, 3)
          .background(ADEColor.textPrimary.opacity(0.06), in: Capsule())
      }
    }
    .padding(12)
    .background(ADEColor.raisedBackground, in: RoundedRectangle(cornerRadius: 12))
    .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(ADEKit.edge, lineWidth: 0.75))
    .contentShape(Rectangle())
    .accessibilityElement(children: .combine)
  }
}
