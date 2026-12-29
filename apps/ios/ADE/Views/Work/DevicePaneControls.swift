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

// MARK: - Boot screen

/// An app being built for the device while it boots (or before its picture is up).
struct DeviceBootBuild {
  /// "Building the app".
  let label: String
  /// On this phone's clock.
  let startedAt: Date
  /// What the build said last.
  let line: String?
  /// Its whole log.
  let logLink: URL?
}

/// The one screen between Start and the live picture, the twin of the desktop's
/// `DeviceLoadingCard`: the device's outline waking up, and one card with every
/// step of the wait. An app that builds meanwhile is the first of those steps,
/// with its clock and its newest line, never a second box.
struct DeviceBootView: View {
  enum Step { case booting, streaming }

  /// `iphone`, `ipad` or `watch`; anything else draws a phone.
  var family: String? = nil
  /// The mark of the device's own system.
  var mark = "apple.logo"
  let name: String
  var subtitle: String? = nil
  let step: Step
  var bootingLabel = "Booting device"
  var streamingLabel = "Connecting video"
  /// Said once the boot passes a minute; nil never says it.
  var slowNote: String? = nil
  var build: DeviceBootBuild? = nil

  /// Counted from the first show, not the step: the person pressed Start once.
  @State private var shownAt = Date()

  /// Past this the wait stops looking normal, as on the desktop.
  private static let slowAfter: TimeInterval = 60
  /// A shorter wait needs no stopwatch.
  private static let elapsedAfter: TimeInterval = 5

  var body: some View {
    GeometryReader { proxy in
      ScrollView {
        VStack(spacing: 18) {
          if proxy.size.height >= 340 {
            DeviceBootOutline(
              family: family,
              symbol: build == nil ? mark : "hammer.fill",
              height: min(max(proxy.size.height * 0.36, 120), 264)
            )
          }
          VStack(spacing: 3) {
            Text(name)
              .font(.headline)
              .foregroundStyle(ADEColor.textPrimary)
            if let subtitle, !subtitle.isEmpty {
              Text(subtitle)
                .font(.footnote)
                .foregroundStyle(ADEColor.textSecondary)
            }
          }
          .multilineTextAlignment(.center)
          TimelineView(.periodic(from: shownAt, by: 1)) { context in
            steps(now: context.date)
          }
        }
        .frame(maxWidth: 360)
        .padding(.horizontal, 20)
        .padding(.vertical, 16)
        .frame(maxWidth: .infinity, minHeight: proxy.size.height)
      }
      .scrollBounceBehavior(.basedOnSize)
    }
    .accessibilityElement(children: .contain)
    .accessibilityIdentifier("DeviceBoot")
  }

  private func steps(now: Date) -> some View {
    let waited = now.timeIntervalSince(shownAt)
    let elapsed = waited >= Self.elapsedAfter ? formatHoldElapsed(from: shownAt, to: now) : nil
    return VStack(alignment: .leading, spacing: 0) {
      if let build {
        DeviceBootStepRow(
          state: .active,
          label: build.label,
          clock: formatHoldElapsed(from: build.startedAt, to: now),
          detail: build.line,
          link: build.logLink
        )
        divider
      }
      DeviceBootStepRow(
        state: step == .booting ? .active : .done,
        label: step == .booting ? bootingLabel : "Device booted",
        clock: step == .booting ? elapsed : nil
      )
      divider
      DeviceBootStepRow(
        state: step == .streaming ? .active : .waiting,
        label: streamingLabel,
        clock: step == .streaming ? elapsed : nil
      )
      if let slowNote, step == .booting, waited >= Self.slowAfter {
        divider
        Text(slowNote)
          .font(.footnote)
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
          .padding(.vertical, 10)
          .accessibilityIdentifier("DeviceBoot.Slow")
      }
    }
    .padding(.horizontal, ADEKit.inset)
    .padding(.vertical, 4)
    .adeKitCard(padding: nil)
  }

  private var divider: some View {
    Rectangle().fill(ADEKit.rule).frame(height: 1)
  }
}

private struct DeviceBootStepRow: View {
  enum State { case done, active, waiting }

  let state: State
  let label: String
  var clock: String? = nil
  var detail: String? = nil
  var link: URL? = nil

  var body: some View {
    HStack(alignment: .firstTextBaseline, spacing: 10) {
      icon.frame(width: 16)
      VStack(alignment: .leading, spacing: 3) {
        Text(label)
          .font(.subheadline)
          .foregroundStyle(state == .active ? ADEColor.textPrimary : ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
          .accessibilityLabel(state == .done ? "\(label), done" : label)
        if let detail, !detail.isEmpty {
          Text(detail)
            .font(.caption.monospaced())
            .foregroundStyle(ADEColor.textSecondary)
            .lineLimit(2)
            .truncationMode(.middle)
        }
      }
      Spacer(minLength: 4)
      if let link {
        Link("Log", destination: link)
          .font(.footnote.weight(.semibold))
          .foregroundStyle(ADEColor.textPrimary)
      }
      if let clock {
        // It changes every second, so VoiceOver doesn't read it.
        Text(clock)
          .font(.footnote.monospacedDigit())
          .foregroundStyle(ADEColor.textSecondary)
          .accessibilityHidden(true)
      }
    }
    .padding(.vertical, 10)
  }

  @ViewBuilder
  private var icon: some View {
    switch state {
    case .active:
      ProgressView()
        .controlSize(.mini)
        .alignmentGuide(.firstTextBaseline) { $0[VerticalAlignment.center] + 5 }
        .accessibilityHidden(true)
    case .done:
      Image(systemName: "checkmark")
        .font(.caption.weight(.bold))
        .foregroundStyle(ADEColor.success)
        .accessibilityHidden(true)
    case .waiting:
      ADEKitDot(tone: .neutral)
        .alignmentGuide(.firstTextBaseline) { $0[VerticalAlignment.center] + 5 }
    }
  }
}

/// The outline: a hairline body and the glass inside it, lit from below. Its
/// own view, so the clock's ticks never restart its motion.
private struct DeviceBootOutline: View {
  let family: String?
  let symbol: String
  let height: CGFloat

  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var lit = false

  /// Width over height, corner over width, and bezel over width.
  private var shape: (aspect: CGFloat, corner: CGFloat, bezel: CGFloat) {
    switch family {
    case "ipad": return (834.0 / 1210, 0.1, 0.045)
    case "watch": return (416.0 / 496, 0.3, 0.06)
    default: return (402.0 / 874, 0.2, 0.04)
    }
  }

  var body: some View {
    let width = height * shape.aspect
    let bezel = width * shape.bezel
    let shell = RoundedRectangle(cornerRadius: width * shape.corner, style: .continuous)
    let glass = RoundedRectangle(cornerRadius: width * shape.corner - bezel, style: .continuous)
    ZStack {
      shell.fill(ADEColor.pageBackground)
      shell.fill(ADEColor.textPrimary.opacity(0.06))
      shell.strokeBorder(ADEColor.textPrimary.opacity(0.2), lineWidth: 1)
      ZStack {
        ADEColor.pageBackground
        EllipticalGradient(
          colors: [ADEColor.accent.opacity(0.5), ADEColor.accent.opacity(0)],
          center: UnitPoint(x: 0.5, y: 1.08),
          startRadiusFraction: 0,
          endRadiusFraction: 0.62
        )
        .opacity(reduceMotion ? 0.8 : (lit ? 1 : 0.45))
        VStack(spacing: 18) {
          Image(systemName: symbol)
            .font(.system(size: 28))
            .foregroundStyle(ADEColor.textPrimary.opacity(0.82))
          if !reduceMotion { bar }
        }
      }
      .clipShape(glass)
      .padding(bezel)
    }
    .frame(width: width, height: height)
    .onAppear {
      guard !reduceMotion else { return }
      withAnimation(.easeInOut(duration: 2.6).repeatForever(autoreverses: true)) { lit = true }
    }
    .accessibilityHidden(true)
  }

  private var bar: some View {
    Capsule()
      .fill(ADEKit.track)
      .frame(width: 52, height: 3)
      .overlay(alignment: .leading) {
        Capsule()
          .fill(ADEKit.fill)
          .frame(width: 21, height: 3)
          .phaseAnimator([false, true]) { view, moved in
            view.offset(x: moved ? 54 : -22)
          } animation: { moved in
            moved ? .easeInOut(duration: 1.5) : nil
          }
      }
      .clipShape(Capsule())
  }
}
