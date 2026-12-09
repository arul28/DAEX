import SwiftUI

// DAEX Cloud's machine card on the phone: one hero per kind of computer
// (Linux, Mac, iPhone), the live meters under it, the Mac's lifecycle rail and
// the inspector grid. The lane status sheet, the computer page and the Cloud
// iPhone sheet draw these same views. Everything here is drawn once and holds
// still (`CloudBrand.swift`'s rule): no idle animation and no timers, so an
// open card costs nothing until its data changes.

// MARK: - What a card shows

enum CloudMachineKind: Equatable {
  case linux, mac, iphone
}

/// The hero's facts, as plain words. Every number carries its label.
struct CloudMachineHero: Equatable {
  var kind: CloudMachineKind
  /// A Linux size's id, for the rising-fill size cloud.
  var tierId: String? = nil
  /// The iPhone model's id (`iphone`, `iphone-pro-max`, `iphone-duo`, `ipad`).
  var device: String? = nil
  /// "X-Large · 4 vCPU · 16 GB", "Mac · 6 CPU · 8 GB", "iPhone 17 Pro".
  var title: String
  /// The lane's name, or a quiet line under the title.
  var subtitle: String? = nil
  /// "Awake", "Stopped", "Waking…".
  var stateText: String
  var stateTone: ADEKitTone
  /// "Up 18m · 1 agent running": the run in one line.
  var run: String? = nil
  /// Agents work now: the run line's dot is lamp gold.
  var agentsLit = false
  /// One quiet sentence at the foot: why it has the price it has now.
  var note: String? = nil
}

/// One live meter: CPU, memory, disk (a Mac: its drive).
struct CloudTelemetryMeter: Equatable, Identifiable {
  let key: String
  /// "CPU", "Memory", "Disk".
  let label: String
  /// "24%", "6.4 GB".
  let value: String
  /// "4 cores", "of 16 GB".
  var detail: String? = nil
  /// How full, 0...1; nil draws no bar.
  var fraction: Double? = nil
  /// The recent history, oldest first, each 0...1: a sparkline when two or more.
  var history: [Double] = []
  /// The disk's parts as shares of the whole disk, largest first.
  var segments: [Double] = []
  /// A mark on the bar (a Mac's slow-start line), 0...1.
  var tick: Double? = nil
  var tone: ADEKitTone = .neutral
  /// The meter for VoiceOver: "CPU 24 percent, 4 cores".
  let spoken: String
  var id: String { key }
}

/// One fact of the inspector: a label, its value, and a copy on tap for ids.
struct CloudInspectorFact: Equatable, Identifiable {
  let key: String
  let label: String
  let value: String
  var tone: ADEKitTone = .neutral
  var copyable = false
  var id: String { key }
}

// MARK: - The hero

/// The kind's hero card: its mark, what it is, its state and the run, with
/// why it has its price at the foot. The price itself is the "Rate now" tile
/// under the meters (desktop's card). Static: gradients and shapes only.
struct CloudMachineHeroCard: View {
  let hero: CloudMachineHero
  /// "Manage ads" at the foot: opens the DAEX Cloud page. Nil hides it.
  var manageAds: (() -> Void)? = nil
  @Environment(\.dynamicTypeSize) private var dynamicTypeSize

  private static let radius: CGFloat = 20

  var body: some View {
    let large = dynamicTypeSize.isAccessibilitySize
    VStack(alignment: .leading, spacing: 10) {
      HStack(alignment: .center, spacing: 12) {
        if !large { badge }
        identity
        Spacer(minLength: 0)
      }
      // The run on the left, the state pill on the right; stacked when they don't fit.
      ViewThatFits(in: .horizontal) {
        HStack(alignment: .center, spacing: 8) {
          runLine
          Spacer(minLength: 8)
          CloudMachineStatePill(text: hero.stateText, tone: hero.stateTone)
        }
        VStack(alignment: .leading, spacing: 8) {
          CloudMachineStatePill(text: hero.stateText, tone: hero.stateTone)
          runLine
        }
      }
      if hero.note != nil || manageAds != nil {
        Rectangle()
          .fill(Color.white.opacity(0.12))
          .frame(height: 0.75)
          .accessibilityHidden(true)
        footRow
      }
    }
    .padding(16)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background { CloudMachineHeroBackground(kind: hero.kind) }
    .clipShape(RoundedRectangle(cornerRadius: Self.radius, style: .continuous))
    .overlay {
      RoundedRectangle(cornerRadius: Self.radius, style: .continuous)
        .strokeBorder(rim, lineWidth: hero.kind == .mac ? 1.25 : 0.75)
    }
    .environment(\.colorScheme, .dark)
  }

  private var rim: LinearGradient {
    switch hero.kind {
    case .mac:
      return LinearGradient(colors: [CloudBrandColor.violet.opacity(0.75), CloudBrandColor.rose.opacity(0.6), Color.white.opacity(0.18)], startPoint: .topLeading, endPoint: .bottomTrailing)
    case .linux, .iphone:
      return LinearGradient(colors: [Color.white.opacity(0.18), Color.white.opacity(0.06)], startPoint: .top, endPoint: .bottom)
    }
  }

  @ViewBuilder
  private var runLine: some View {
    if let run = hero.run {
      HStack(alignment: .firstTextBaseline, spacing: 6) {
        Circle()
          .fill(hero.agentsLit ? CloudBrandColor.lamp : CloudBrandColor.skyText2)
          .frame(width: 6, height: 6)
          .shadow(color: hero.agentsLit ? CloudBrandColor.lamp.opacity(0.7) : .clear, radius: 3)
          .alignmentGuide(.firstTextBaseline) { $0[.bottom] - 1 }
          .accessibilityHidden(true)
        Text(run)
          .font(.footnote.weight(.medium))
          .monospacedDigit()
          .foregroundStyle(CloudBrandColor.skyText)
          .lineLimit(dynamicTypeSize.isAccessibilitySize ? 3 : 1)
      }
      .fixedSize(horizontal: !dynamicTypeSize.isAccessibilitySize, vertical: false)
      .accessibilityElement(children: .combine)
    }
  }

  private var badge: some View {
    ZStack {
      RoundedRectangle(cornerRadius: 13, style: .continuous)
        .fill(Color.white.opacity(hero.kind == .mac ? 0.09 : 0.08))
      RoundedRectangle(cornerRadius: 13, style: .continuous)
        .strokeBorder(Color.white.opacity(0.14), lineWidth: 0.75)
      switch hero.kind {
      case .linux:
        CloudTuxBadge(size: 32)
      case .mac:
        Image(systemName: "apple.logo")
          .font(.system(size: 24, weight: .regular))
          .foregroundStyle(LinearGradient(colors: [Color.white, Color(white: 0.78)], startPoint: .top, endPoint: .bottom))
      case .iphone:
        CloudDeviceSilhouette(device: hero.device, height: 30)
      }
    }
    .frame(width: 46, height: 46)
    .overlay(alignment: .bottomTrailing) {
      if hero.kind == .linux, hero.tierId != nil {
        CloudSizeIcon(tierId: hero.tierId, height: 10, vivid: true)
          .padding(3)
          .background(Color.black.opacity(0.45), in: Capsule())
          .offset(x: 6, y: 5)
      }
    }
    .accessibilityHidden(true)
  }

  private var identity: some View {
    VStack(alignment: .leading, spacing: 3) {
      Text(hero.title)
        .font(.headline)
        .foregroundStyle(CloudBrandColor.skyText)
        .monospacedDigit()
        .fixedSize(horizontal: false, vertical: true)
      if let subtitle = hero.subtitle {
        Text(subtitle)
          .font(.footnote)
          .foregroundStyle(CloudBrandColor.skyText2)
          .lineLimit(dynamicTypeSize.isAccessibilitySize ? 3 : 2)
      }
    }
    .accessibilityElement(children: .combine)
  }

  /// Why it has its price, and Manage ads; stacked at the largest text sizes.
  private var footRow: some View {
    let layout = dynamicTypeSize.isAccessibilitySize
      ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4))
      : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 8))
    return layout {
      if let note = hero.note {
        Text(note)
          .font(.caption)
          .foregroundStyle(CloudBrandColor.skyText2)
          .fixedSize(horizontal: false, vertical: true)
      }
      if !dynamicTypeSize.isAccessibilitySize { Spacer(minLength: 8) }
      manageAdsLink
    }
  }

  @ViewBuilder
  private var manageAdsLink: some View {
    if let manageAds {
      Button {
        ADEHaptics.light()
        manageAds()
      } label: {
        HStack(spacing: 3) {
          Text("Manage ads")
          Image(systemName: "chevron.right").font(.caption2.weight(.bold)).accessibilityHidden(true)
        }
        .font(.footnote.weight(.semibold))
        .foregroundStyle(CloudBrandColor.violetLight)
        .frame(minHeight: 28)
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .fixedSize()
      .accessibilityHint("Opens the \(Brand.cloudName) page, where ads are turned on or off.")
    }
  }
}

/// The state in a small glass capsule on the hero: a dot and its word.
struct CloudMachineStatePill: View {
  let text: String
  let tone: ADEKitTone

  var body: some View {
    HStack(spacing: 6) {
      Circle()
        .fill(dot)
        .frame(width: 7, height: 7)
        .accessibilityHidden(true)
      Text(text)
        .font(.caption.weight(.semibold))
        .foregroundStyle(CloudBrandColor.skyText)
        .lineLimit(1)
    }
    .padding(.horizontal, 10)
    .frame(minHeight: 26)
    .background(Color.white.opacity(0.1), in: Capsule())
    .overlay(Capsule().strokeBorder(Color.white.opacity(0.16), lineWidth: 0.75))
    .fixedSize()
    .accessibilityElement(children: .combine)
    .accessibilityLabel("State: \(text)")
  }

  private var dot: Color {
    switch tone {
    case .ok: return CloudBrandColor.skyOn
    case .warn: return CloudBrandColor.lamp
    case .crit: return CloudBrandColor.roseLight
    case .neutral, .accent: return CloudBrandColor.skyText2
    }
  }
}

/// Each kind's sky. Linux: twilight violet with a lamp-gold glow. Mac:
/// brushed space graphite. iPhone: midnight glass into dusk rose.
struct CloudMachineHeroBackground: View {
  let kind: CloudMachineKind

  var body: some View {
    ZStack {
      switch kind {
      case .linux:
        LinearGradient(
          colors: [Color(red: 0.067, green: 0.051, blue: 0.180), Color(red: 0.165, green: 0.098, blue: 0.345), Color(red: 0.278, green: 0.137, blue: 0.420)],
          startPoint: .topLeading,
          endPoint: .bottomTrailing
        )
        RadialGradient(colors: [CloudBrandColor.violet.opacity(0.45), .clear], center: UnitPoint(x: 0.15, y: 0.0), startRadius: 0, endRadius: 220)
        RadialGradient(colors: [CloudBrandColor.lamp.opacity(0.16), .clear], center: UnitPoint(x: 0.95, y: 1.0), startRadius: 0, endRadius: 200)
        CloudHeroStars()
      case .mac:
        LinearGradient(
          colors: [Color(red: 0.200, green: 0.204, blue: 0.227), Color(red: 0.118, green: 0.122, blue: 0.137), Color(red: 0.165, green: 0.161, blue: 0.188)],
          startPoint: .top,
          endPoint: .bottom
        )
        CloudBrushedMetal()
        RadialGradient(colors: [CloudBrandColor.violet.opacity(0.20), .clear], center: UnitPoint(x: 0.0, y: 1.0), startRadius: 0, endRadius: 220)
        RadialGradient(colors: [CloudBrandColor.rose.opacity(0.14), .clear], center: UnitPoint(x: 1.0, y: 0.0), startRadius: 0, endRadius: 200)
      case .iphone:
        LinearGradient(
          colors: [Color(red: 0.039, green: 0.055, blue: 0.149), Color(red: 0.094, green: 0.098, blue: 0.282), Color(red: 0.400, green: 0.110, blue: 0.290)],
          startPoint: .topLeading,
          endPoint: .bottomTrailing
        )
        LinearGradient(colors: [Color.white.opacity(0.10), .clear], startPoint: .top, endPoint: UnitPoint(x: 0.5, y: 0.45))
      }
    }
    .allowsHitTesting(false)
    .accessibilityHidden(true)
  }
}

/// A few fixed stars on the Linux sky: the same sky every time.
private struct CloudHeroStars: View {
  private static let stars: [(CGFloat, CGFloat, CGFloat)] = [
    (0.58, 0.10, 1.2), (0.70, 0.22, 1), (0.82, 0.08, 1.4), (0.90, 0.30, 1), (0.46, 0.18, 1), (0.76, 0.42, 1),
  ]

  var body: some View {
    Canvas { context, size in
      for (x, y, s) in Self.stars {
        context.fill(Path(ellipseIn: CGRect(x: x * size.width, y: y * size.height, width: s, height: s)), with: .color(.white.opacity(0.5)))
      }
    }
  }
}

/// Fine horizontal grain over the Mac's graphite: brushed metal, drawn once.
private struct CloudBrushedMetal: View {
  var body: some View {
    Canvas { context, size in
      var y: CGFloat = 0
      var index = 0
      while y < size.height {
        let alpha = index % 3 == 0 ? 0.045 : 0.022
        context.fill(Path(CGRect(x: 0, y: y, width: size.width, height: 0.5)), with: .color(.white.opacity(alpha)))
        y += 1.5
        index += 1
      }
    }
  }
}

// MARK: - Marks

/// DAEX Cloud Linux's badge: the classic full-colour Tux (`LinuxTux`, from
/// the Tux SVG by Larry Ewing, Simon Budig and Anja Gerwinski, made with The
/// GIMP; credited in `NOTICE`).
struct CloudTuxBadge: View {
  var size: CGFloat = 32

  var body: some View {
    Image("LinuxTux")
      .resizable()
      .interpolation(.high)
      .scaledToFit()
      .frame(width: size, height: size)
      .accessibilityHidden(true)
  }
}

/// The iPhone hero's device: an iPhone, a taller Pro Max, the Duo open on its
/// fold, or an iPad, as a lit outline with its screen and island.
struct CloudDeviceSilhouette: View {
  let device: String?
  var height: CGFloat = 30

  var body: some View {
    let aspect: CGFloat
    switch device {
    case "ipad": aspect = 0.72
    case "iphone-pro-max": aspect = 0.46
    case "iphone-duo": aspect = 0.92
    default: aspect = 0.49
    }
    let width = height * aspect
    let corner = height * (device == "ipad" ? 0.10 : 0.16)
    return ZStack {
      RoundedRectangle(cornerRadius: corner, style: .continuous)
        .fill(LinearGradient(colors: [Color(red: 0.18, green: 0.20, blue: 0.42), Color(red: 0.45, green: 0.16, blue: 0.36)], startPoint: .top, endPoint: .bottom))
      RoundedRectangle(cornerRadius: corner, style: .continuous)
        .strokeBorder(Color.white.opacity(0.85), lineWidth: max(1, height * 0.05))
      if device == "iphone-duo" {
        Rectangle()
          .fill(Color.white.opacity(0.45))
          .frame(width: max(0.75, height * 0.025), height: height * 0.86)
      }
      if device != "ipad" {
        Capsule()
          .fill(Color.white.opacity(0.85))
          .frame(width: (device == "iphone-duo" ? width / 2 : width) * 0.32, height: max(1.5, height * 0.06))
          .offset(x: device == "iphone-duo" ? width / 4 : 0, y: -height * 0.38)
      }
    }
    .frame(width: width, height: height)
    .accessibilityHidden(true)
  }
}

// MARK: - Meters and tiles

/// Meters or tiles in even columns (three by default; the iPhone's grid is two).
/// Every cell in a row is as tall as the tallest, so their bars line up. At
/// the largest text sizes they stack.
struct CloudTelemetryStrip: View {
  let meters: [CloudTelemetryMeter]
  var columns = 3
  @Environment(\.dynamicTypeSize) private var dynamicTypeSize

  var body: some View {
    Group {
      if dynamicTypeSize.isAccessibilitySize {
        VStack(alignment: .leading, spacing: 10) {
          ForEach(meters) { CloudTelemetryCell(meter: $0) }
        }
      } else {
        let rows = stride(from: 0, to: meters.count, by: max(1, columns)).map { Array(meters[$0..<min($0 + columns, meters.count)]) }
        Grid(horizontalSpacing: 8, verticalSpacing: 8) {
          ForEach(Array(rows.enumerated()), id: \.offset) { _, row in
            GridRow {
              ForEach(row) { meter in
                CloudTelemetryCell(meter: meter)
                  .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
              }
              // A short last row keeps its cells the width of the others.
              ForEach(row.count..<max(row.count, columns), id: \.self) { _ in Color.clear.frame(maxWidth: .infinity) }
            }
          }
        }
      }
    }
    .adeInspectable("CloudLane.Telemetry")
  }
}

private struct CloudTelemetryCell: View {
  let meter: CloudTelemetryMeter

  private var tint: Color {
    meter.tone == .neutral || meter.tone == .ok ? CloudBrandColor.mark : meter.tone.color
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      Text(meter.label)
        .font(.caption2.weight(.semibold))
        .textCase(.uppercase)
        .kerning(0.4)
        .foregroundStyle(ADEColor.textMuted)
        .lineLimit(2)
      // A wrapped value takes the slack, so the graphics and sub lines line up.
      Text(meter.value)
        .font(.headline)
        .monospacedDigit()
        .foregroundStyle(meter.tone == .neutral || meter.tone == .ok ? ADEColor.textPrimary : meter.tone.color)
        .fixedSize(horizontal: false, vertical: true)
      Spacer(minLength: 0)
      graphic
        .frame(height: meter.history.count >= 2 ? 22 : 6)
      if let detail = meter.detail {
        Text(detail)
          .font(.caption2)
          .monospacedDigit()
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
      }
    }
    .padding(10)
    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    .adeKitCard(padding: nil, radius: 12)
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(meter.spoken)
  }

  @ViewBuilder
  private var graphic: some View {
    if meter.history.count >= 2 {
      ZStack {
        CloudSparkline(values: meter.history, closed: true)
          .fill(LinearGradient(colors: [tint.opacity(0.26), tint.opacity(0.02)], startPoint: .top, endPoint: .bottom))
        CloudSparkline(values: meter.history)
          .stroke(tint, style: StrokeStyle(lineWidth: 1.5, lineCap: .round, lineJoin: .round))
      }
    } else if meter.segments.count > 1 || meter.tick != nil {
      CloudSegmentBar(segments: meter.segments.isEmpty ? [meter.fraction ?? 0] : meter.segments, tick: meter.tick)
    } else if let fraction = meter.fraction ?? meter.segments.first {
      ADEKitMeter(fraction: fraction, color: tint, height: 6)
    } else {
      Color.clear
    }
  }
}

/// A line through `values` (each 0...1, oldest first) across the box; closed
/// down to the base for the fill under it.
struct CloudSparkline: Shape {
  let values: [Double]
  var closed = false

  func path(in rect: CGRect) -> Path {
    var path = Path()
    guard values.count >= 2 else { return path }
    let step = rect.width / CGFloat(values.count - 1)
    func point(_ index: Int) -> CGPoint {
      let v = min(1, max(0, values[index]))
      // A hair of room at top and bottom so the stroke never clips.
      return CGPoint(x: rect.minX + CGFloat(index) * step, y: rect.maxY - 1 - CGFloat(v) * (rect.height - 2))
    }
    path.move(to: point(0))
    for index in 1..<values.count { path.addLine(to: point(index)) }
    if closed {
      path.addLine(to: CGPoint(x: rect.maxX, y: rect.maxY))
      path.addLine(to: CGPoint(x: rect.minX, y: rect.maxY))
      path.closeSubpath()
    }
    return path
  }
}

/// The colours of a disk's parts, in order: the bar and its legend use the same ones.
enum CloudDiskColors {
  static let all: [Color] = [CloudBrandColor.mark, CloudBrandColor.roseLight, CloudBrandColor.lampText, ADEColor.textMuted]
  static func color(_ index: Int) -> Color { all[min(index, all.count - 1)] }
}

/// A bar in parts (each a share of the whole, in order, in the disk colours),
/// with an optional mark (a Mac's slow-start line).
struct CloudSegmentBar: View {
  let segments: [Double]
  var tick: Double? = nil
  var height: CGFloat = 6

  var body: some View {
    GeometryReader { proxy in
      let width = proxy.size.width
      ZStack(alignment: .leading) {
        Capsule().fill(ADEKit.track)
        HStack(spacing: 1) {
          ForEach(Array(segments.enumerated()), id: \.offset) { index, share in
            Rectangle()
              .fill(CloudDiskColors.color(index))
              .frame(width: max(0, width * min(1, max(0, share)) - 1))
          }
        }
        .clipShape(Capsule())
        if let tick, tick > 0, tick < 1 {
          Rectangle()
            .fill(ADEColor.textPrimary.opacity(0.7))
            .frame(width: 1.5, height: height + 6)
            .offset(x: width * tick - 0.75)
        }
      }
    }
    .frame(height: height)
    .accessibilityHidden(true)
  }
}

/// What uses the disk: one bar in parts and an even legend under it, one
/// column per part in the bar's colours. "Clear" sits on the column that
/// holds the caches, when they can be cleared now.
struct CloudDiskLegendView: View {
  let parts: [CloudDiskLegendPart]
  /// Clears the caches; nil shows no "Clear".
  var clear: (() -> Void)? = nil
  var clearing = false
  @Environment(\.dynamicTypeSize) private var dynamicTypeSize

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      CloudSegmentBar(segments: parts.map(\.share), height: 8)
      let layout = dynamicTypeSize.isAccessibilitySize
        ? AnyLayout(VStackLayout(alignment: .leading, spacing: 8))
        : AnyLayout(HStackLayout(alignment: .top, spacing: 8))
      layout {
        ForEach(Array(parts.enumerated()), id: \.element.id) { index, part in
          VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 5) {
              Circle().fill(CloudDiskColors.color(index)).frame(width: 7, height: 7).accessibilityHidden(true)
              // One line, shrunk a little before it truncates: a narrow column never breaks a word.
              Text(part.label)
                .font(.caption)
                .foregroundStyle(ADEColor.textSecondary)
                .lineLimit(dynamicTypeSize.isAccessibilitySize ? 2 : 1)
                .minimumScaleFactor(0.75)
                .truncationMode(.middle)
            }
            Text(cloudGb(part.gb))
              .font(.footnote.weight(.semibold))
              .monospacedDigit()
              .foregroundStyle(ADEColor.textPrimary)
            if part.clearable, let clear, part.id == firstClearable {
              Button {
                ADEHaptics.light()
                clear()
              } label: {
                Text(clearing ? "Clearing…" : "Clear")
                  .font(.caption.weight(.semibold))
                  .foregroundStyle(CloudBrandColor.mark)
                  .frame(minHeight: 28, alignment: .leading)
                  .contentShape(Rectangle())
              }
              .buttonStyle(.plain)
              .disabled(clearing)
              .accessibilityLabel("Clear caches")
            }
          }
          .frame(maxWidth: .infinity, alignment: .topLeading)
          .accessibilityElement(children: .contain)
        }
      }
    }
  }

  private var firstClearable: String? { parts.first { $0.clearable }?.id }
}

// MARK: - Mac lifecycle

/// A Mac's way up or down in four steps: Queue, Booting, On, then Saving drive
/// (while it stops) or Drive vaulted. The steps before `step` are lit.
struct CloudMacLifecycleRail: View {
  let step: CloudMacLifecycleStep

  var body: some View {
    let current = step.rawValue
    let steps = CloudMacLifecycleStep.allCases
    HStack(alignment: .top, spacing: 0) {
      ForEach(steps, id: \.self) { item in
        let index = item.rawValue
        VStack(spacing: 5) {
          HStack(spacing: 0) {
            Rectangle()
              .fill(index == 0 ? .clear : (index <= current ? CloudBrandColor.mark : ADEKit.track))
              .frame(height: 2)
            Circle()
              .fill(index <= current ? CloudBrandColor.mark : ADEKit.track)
              .frame(width: index == current ? 11 : 8, height: index == current ? 11 : 8)
              .overlay(Circle().strokeBorder(index == current ? CloudBrandColor.roseLight : .clear, lineWidth: 2))
            Rectangle()
              .fill(index == steps.count - 1 ? .clear : (index < current ? CloudBrandColor.mark : ADEKit.track))
              .frame(height: 2)
          }
          Text(item.label(saving: step == .drive))
            .font(.caption2.weight(index == current ? .semibold : .regular))
            .foregroundStyle(index == current ? ADEColor.textPrimary : ADEColor.textMuted)
            .multilineTextAlignment(.center)
            .fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity)
      }
    }
    .accessibilityElement(children: .ignore)
    .accessibilityLabel("Mac: \(step.label(saving: step == .drive)), step \(current + 1) of \(steps.count)")
  }
}

// MARK: - Inspector

/// An inspector behind a row: its title, a turning chevron, and its content
/// when open. Reduce Motion opens it without the animation.
struct CloudInspectorDisclosure<Content: View>: View {
  let title: String
  @Binding var open: Bool
  @ViewBuilder var content: () -> Content
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      Button {
        if reduceMotion { open.toggle() } else { withAnimation(.snappy(duration: 0.2)) { open.toggle() } }
      } label: {
        HStack(spacing: 10) {
          Image(systemName: "list.bullet.rectangle")
            .font(.body.weight(.medium))
            .foregroundStyle(ADEColor.textSecondary)
            .frame(width: 24)
            .accessibilityHidden(true)
          Text(title).font(.body).foregroundStyle(ADEColor.textPrimary)
          Spacer(minLength: 8)
          Image(systemName: "chevron.right")
            .font(.caption.weight(.bold))
            .foregroundStyle(ADEColor.textMuted)
            .rotationEffect(.degrees(open ? 90 : 0))
            .accessibilityHidden(true)
        }
        .padding(.horizontal, ADEKit.inset)
        .frame(maxWidth: .infinity, minHeight: 48, alignment: .leading)
        .contentShape(Rectangle())
      }
      .buttonStyle(ADEKitRowButtonStyle())
      .accessibilityValue(open ? "Open" : "Closed")
      if open {
        content().transition(.opacity)
      }
    }
    .adeKitCard(padding: nil)
  }
}

/// The inspector's facts in two aligned columns; a copyable fact copies on tap.
struct CloudInspectorGrid: View {
  let facts: [CloudInspectorFact]
  var onCopy: (CloudInspectorFact) -> Void = { _ in }
  @Environment(\.dynamicTypeSize) private var dynamicTypeSize

  var body: some View {
    if dynamicTypeSize.isAccessibilitySize {
      VStack(alignment: .leading, spacing: 10) {
        ForEach(facts) { fact in
          VStack(alignment: .leading, spacing: 2) {
            label(fact)
            value(fact)
          }
          .accessibilityElement(children: .combine)
        }
      }
    } else {
      Grid(alignment: .leadingFirstTextBaseline, horizontalSpacing: 14, verticalSpacing: 8) {
        ForEach(facts) { fact in
          GridRow {
            label(fact)
            value(fact)
          }
          .accessibilityElement(children: .combine)
        }
      }
    }
  }

  private func label(_ fact: CloudInspectorFact) -> some View {
    Text(fact.label)
      .font(.footnote)
      .foregroundStyle(ADEColor.textMuted)
      .fixedSize(horizontal: false, vertical: true)
  }

  @ViewBuilder
  private func value(_ fact: CloudInspectorFact) -> some View {
    let text = Text(fact.value)
      .font(fact.copyable ? .adeMono(12.5) : .footnote)
      .monospacedDigit()
      .foregroundStyle(fact.tone == .neutral ? ADEColor.textPrimary : fact.tone.color)
      .lineLimit(fact.copyable ? 1 : 3)
      .truncationMode(.middle)
      .frame(maxWidth: .infinity, alignment: .leading)
    if fact.copyable {
      Button {
        ADEHaptics.light()
        UIPasteboard.general.string = fact.value
        onCopy(fact)
      } label: {
        HStack(spacing: 6) {
          text
          Image(systemName: "doc.on.doc")
            .font(.caption2)
            .foregroundStyle(ADEColor.textMuted)
            .accessibilityHidden(true)
        }
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityHint("Copies it.")
    } else {
      text
    }
  }
}

// MARK: - Thumb buttons

/// One of the big buttons under the hero (48pt or more), in equal widths:
/// Resize, Grow disk, Sleep or Wake; View screen, Stop or Start. `compact`
/// puts the mark over the title, for a row of three on a phone.
struct CloudThumbButton: View {
  let title: String
  let symbol: String
  var prominent = false
  var busy = false
  var compact = false
  var tone: ADEKitTone = .neutral
  let action: () -> Void

  var body: some View {
    Button(action: action) {
      let layout = compact ? AnyLayout(VStackLayout(spacing: 3)) : AnyLayout(HStackLayout(spacing: 7))
      layout {
        Image(systemName: symbol)
          .font(.body.weight(.semibold))
          .accessibilityHidden(true)
        Text(title)
          .font((compact ? Font.footnote : Font.body).weight(.semibold))
          .lineLimit(2)
          .multilineTextAlignment(.center)
      }
      .foregroundStyle(prominent ? Color.white : (tone == .neutral ? ADEColor.textPrimary : tone.color))
      .padding(.horizontal, compact ? 8 : 14)
      .padding(.vertical, compact ? 8 : 10)
      .frame(maxWidth: .infinity, minHeight: 48)
      .background {
        let shape = RoundedRectangle(cornerRadius: compact ? 16 : 24, style: .continuous)
        if prominent { shape.fill(CloudBrandColor.button) } else { shape.fill(ADEKit.surface) }
      }
      .overlay(RoundedRectangle(cornerRadius: compact ? 16 : 24, style: .continuous).strokeBorder(prominent ? Color.white.opacity(0.18) : ADEKit.edge, lineWidth: 0.75))
      .contentShape(RoundedRectangle(cornerRadius: compact ? 16 : 24, style: .continuous))
      .opacity(busy ? 0.6 : 1)
    }
    .buttonStyle(.plain)
    .disabled(busy)
  }
}
