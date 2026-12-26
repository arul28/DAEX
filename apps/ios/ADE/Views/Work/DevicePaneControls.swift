import SwiftUI

// MARK: - Phone-Shaped Empty / Off / Booting / Error State

/// Centered phone-proportioned surface shown when the device is off, booting,
/// unavailable, or needs reconnection. Keeps copy strictly human (title + one
/// short line + one action) with zero raw CLI output and never overlaps chrome.
struct DeviceStagePlaceholder: View {
  let symbol: String
  let title: String
  var detail: String? = nil
  var busy = false
  var actionTitle: String? = nil
  var actionSymbol: String? = nil
  var actionIdentifier: String? = nil
  var onAction: (() -> Void)? = nil
  var aspect: CGFloat = 0.46

  var body: some View {
    GeometryReader { proxy in
      let fitted = LiveStageFit.rect(aspect: aspect, in: proxy.size)
      let cornerRadius = min(fitted.width, fitted.height) * 0.095
      let compactWidth = fitted.width < 230
      ZStack {
        RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
          .fill(Color.black)
          .overlay {
            RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
              .strokeBorder(Color.white.opacity(busy ? 0.22 : 0.14), lineWidth: 1)
          }

        VStack(spacing: 12) {
          if busy {
            ProgressView()
              .controlSize(.regular)
              .tint(.white)
          } else {
            Image(systemName: symbol)
              .font(.system(size: compactWidth ? 24 : 28, weight: .light))
              .foregroundStyle(.white.opacity(0.42))
          }

          VStack(spacing: 5) {
            Text(title)
              .font((compactWidth ? Font.subheadline : Font.headline).weight(.semibold))
              .foregroundStyle(.white)
              .multilineTextAlignment(.center)
              .lineLimit(2)
              .minimumScaleFactor(0.85)
            if let detail, !detail.isEmpty {
              Text(detail)
                .font(.footnote)
                .foregroundStyle(.white.opacity(0.62))
                .multilineTextAlignment(.center)
                .lineLimit(3)
                .fixedSize(horizontal: false, vertical: true)
            }
          }

          if !busy, let actionTitle, let onAction {
            Button {
              ADEHaptics.light()
              onAction()
            } label: {
              HStack(spacing: 6) {
                if let actionSymbol {
                  Image(systemName: actionSymbol)
                    .font(.system(size: 13, weight: .semibold))
                }
                Text(actionTitle)
                  .font(.subheadline.weight(.semibold))
                  .lineLimit(1)
              }
              .foregroundStyle(.black)
              .padding(.horizontal, 20)
              .frame(minHeight: 44)
              .background(ADEColor.accentBright, in: Capsule())
            }
            .buttonStyle(DeviceControlPressStyle())
            .padding(.top, 4)
            .accessibilityIdentifier(actionIdentifier ?? "DevicePlaceholder.Action")
          }
        }
        .padding(.horizontal, compactWidth ? 18 : 26)
      }
      .frame(width: fitted.width, height: fitted.height)
      .position(x: fitted.midX, y: fitted.midY)
    }
  }
}
