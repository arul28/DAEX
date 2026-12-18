import SwiftUI

// MARK: - Rail-Triggered Beside-Chat Popover Overlay

/// Presents `DevicePaneControlsPopover` over a beside-chat phone pane when
/// toggled from the Duo chat rail (with zero floating opener button over the
/// phone at rest). Tapping outside dismisses without touching the device.
struct DevicePanePopoverOverlay<Popover: View>: View {
  let isOpen: Bool
  let container: CGSize
  let insets: EdgeInsets
  let onDismiss: () -> Void
  @ViewBuilder let popover: () -> Popover

  var body: some View {
    ZStack(alignment: .topTrailing) {
      if isOpen {
        Color.black.opacity(0.001)
          .frame(width: container.width, height: container.height)
          .contentShape(Rectangle())
          .onTapGesture(perform: onDismiss)
          .accessibilityHidden(true)

        popover()
          .frame(
            maxWidth: max(0, min(280, container.width - insets.leading - insets.trailing - 16)),
            maxHeight: max(180, container.height - insets.top - insets.bottom - 20)
          )
          .padding(.top, insets.top + 12)
          .padding(.trailing, insets.trailing + 8)
          .transition(.scale(scale: 0.9, anchor: .topTrailing).combined(with: .opacity))
      }
    }
    .frame(width: container.width, height: container.height, alignment: .topTrailing)
    .animation(.spring(response: 0.28, dampingFraction: 0.84), value: isOpen)
  }
}

// MARK: - Beside-Chat Pane Popover

/// Compact Liquid Glass controls popover opened from the stage opener in a
/// beside-chat or above-chat pane. Never steals width from the phone or draws a
/// second vertical rail next to the Duo edge bar.
struct DevicePaneControlsPopover<More: View>: View {
  let title: String
  var subtitle: String? = nil
  let items: [DeviceControlItem]
  var recording = false
  var hasBadge = false
  var statusHint: String? = nil
  let canExpand: Bool
  let onExpand: () -> Void
  let onDismiss: () -> Void
  let onClose: () -> Void
  let closeID: String
  @ViewBuilder let more: () -> More

  private var lead: DeviceControlItem? { items.first(where: { $0.id == "lead" }) }
  private var actions: [DeviceControlItem] { items.filter { $0.id != "lead" } }

  var body: some View {
    let columns = Array(repeating: GridItem(.flexible(), spacing: 6), count: 3)
    LiveStageMenuPanel {
      VStack(alignment: .leading, spacing: 10) {
        HStack(spacing: 6) {
          VStack(alignment: .leading, spacing: 1) {
            Text(title)
              .font(.subheadline.weight(.semibold))
              .foregroundStyle(.white)
              .lineLimit(1)
            if let subtitle, !subtitle.isEmpty {
              Text(subtitle)
                .font(.caption2)
                .foregroundStyle(.white.opacity(0.58))
                .lineLimit(1)
            }
          }
          Spacer(minLength: 4)
          if canExpand {
            Button {
              ADEHaptics.light()
              onDismiss()
              onExpand()
            } label: {
              Image(systemName: "arrow.up.left.and.arrow.down.right")
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(.white)
                .frame(width: 36, height: 36)
                .background(Color.white.opacity(0.12), in: Circle())
            }
            .buttonStyle(DeviceControlPressStyle())
            .frame(minWidth: 44, minHeight: 44)
            .contentShape(Rectangle())
            .accessibilityLabel("Expand to full screen")
            .accessibilityIdentifier("DeviceControls.Expand")
          }
          Button {
            ADEHaptics.light()
            onDismiss()
            onClose()
          } label: {
            Image(systemName: "xmark")
              .font(.system(size: 13, weight: .semibold))
              .foregroundStyle(.white)
              .frame(width: 36, height: 36)
              .background(Color.white.opacity(0.12), in: Circle())
          }
          .buttonStyle(DeviceControlPressStyle())
          .frame(minWidth: 44, minHeight: 44)
          .contentShape(Rectangle())
          .accessibilityLabel("Close viewer")
          .accessibilityIdentifier(closeID)
        }
        .padding(.horizontal, 4)

        if let lead {
          let isControllingPill = lead.isControlling
          let fill: Color = isControllingPill
            ? ADEColor.warning.opacity(0.2)
            : (lead.tint == ADEColor.warning ? ADEColor.warning : ADEColor.accentBright)
          let fg: Color = isControllingPill ? ADEColor.warning : .black
          Button {
            ADEHaptics.light()
            onDismiss()
            lead.action()
          } label: {
            HStack(spacing: 7) {
              if lead.busy {
                ProgressView().controlSize(.small).tint(fg)
              } else {
                Image(systemName: lead.symbol).font(.system(size: 14, weight: .semibold))
              }
              Text(lead.title)
                .font(.subheadline.weight(.semibold))
                .lineLimit(1)
            }
            .foregroundStyle(fg)
            .frame(maxWidth: .infinity, minHeight: 44)
            .background(fill, in: Capsule())
            .overlay {
              if isControllingPill {
                Capsule().strokeBorder(ADEColor.warning.opacity(0.55), lineWidth: 1.5)
              }
            }
          }
          .buttonStyle(DeviceControlPressStyle())
          .disabled(lead.busy)
          .opacity(lead.dimmed ? 0.42 : 1)
          .accessibilityLabel(lead.title)
          .accessibilityHint(lead.hint)
          .accessibilityIdentifier(lead.identifier ?? "DeviceControls.\(lead.id)")
        }

        if let statusHint, !statusHint.isEmpty {
          Text(statusHint)
            .font(.caption2.weight(.medium))
            .foregroundStyle(.white.opacity(0.82))
            .lineLimit(2)
            .padding(.horizontal, 8)
            .padding(.vertical, 6)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color.white.opacity(0.08), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        }

        LazyVGrid(columns: columns, spacing: 6) {
          ForEach(actions) { item in
            Button {
              ADEHaptics.light()
              if item.id != "rotate" { onDismiss() }
              item.action()
            } label: {
              VStack(spacing: 4) {
                if item.busy {
                  ProgressView()
                    .controlSize(.small)
                    .tint(.white)
                    .frame(height: 20)
                } else {
                  Image(systemName: item.symbol)
                    .font(.system(size: 15, weight: .semibold))
                    .frame(height: 20)
                }
                Text(item.title)
                  .font(.system(size: 10, weight: .medium))
                  .lineLimit(1)
                  .minimumScaleFactor(0.75)
              }
              .foregroundStyle(item.isOn ? Color.black : item.tint)
              .frame(maxWidth: .infinity)
              .frame(height: 54)
              .background(
                item.isOn ? Color.white.opacity(0.92) : Color.white.opacity(0.10),
                in: RoundedRectangle(cornerRadius: 12, style: .continuous)
              )
              .contentShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
            }
            .buttonStyle(DeviceControlPressStyle())
            .disabled(item.busy)
            .opacity(item.dimmed ? 0.38 : 1)
            .accessibilityLabel(item.title)
            .accessibilityHint(item.hint)
            .accessibilityIdentifier(item.identifier ?? "DeviceControls.\(item.id)")
          }

          ADEMenu {
            more()
          } label: {
            ZStack(alignment: .topTrailing) {
              LiveStageMenuTileLabel(title: "More", systemImage: "ellipsis")
              if recording || hasBadge {
                Circle()
                  .fill(ADEColor.danger)
                  .frame(width: 7, height: 7)
                  .padding(6)
              }
            }
          }
          .menuOrder(.fixed)
          .accessibilityLabel("More")
          .accessibilityIdentifier("DeviceControls.More")
        }
      }
    }
  }
}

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
