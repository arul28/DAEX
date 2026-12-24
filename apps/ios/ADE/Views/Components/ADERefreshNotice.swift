import SwiftUI

extension View {
  /// Says that a list could not be read again while its last rows stay on
  /// screen. It lies over the list's end, so it moves no row.
  func adeRefreshNotice(
    _ message: String?,
    actionTitle: String = "Retry",
    isRetrying: Bool = false,
    action: @escaping () -> Void
  ) -> some View {
    overlay(alignment: .bottom) {
      if let message {
        HStack(spacing: 10) {
          Image(systemName: "exclamationmark.triangle.fill")
            .foregroundStyle(ADEColor.warning)
            .accessibilityHidden(true)
          Text("Couldn\u{2019}t refresh. \(message)")
            .foregroundStyle(ADEColor.textPrimary)
            .lineLimit(2)
          Button(actionTitle, action: action)
            .fontWeight(.semibold)
            .tint(ADEColor.accentText)
            .disabled(isRetrying)
        }
        .font(.footnote)
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .glassEffect(.regular, in: .rect(cornerRadius: 18))
        .padding(.horizontal, 16)
        .padding(.bottom, 10)
      }
    }
  }
}
