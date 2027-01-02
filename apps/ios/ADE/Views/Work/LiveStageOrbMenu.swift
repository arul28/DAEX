import CoreGraphics
import SwiftUI

// MARK: - Unified 6-Slot Floating Orb Menu

/// Status dot tint in the Floating Orb menu header.
enum LiveStageOrbStatusTone: Equatable {
  case live
  case controlling
  case attention
  case neutral

  var color: Color {
    switch self {
    case .live: return ADEColor.success
    case .controlling: return ADEColor.warning
    case .attention: return ADEColor.danger
    case .neutral: return Color.white.opacity(0.45)
    }
  }
}

/// Slot 2 of `LiveStageOrbMenu`: the single unmistakable primary CTA
/// (`Take over` / `Stop control` / `Return to agent` / `Start` / `Reconnect` /
/// `Keep on`, or an inline watch-only notice).
enum LiveStageOrbHero {
  case primary(
    title: String,
    symbol: String,
    tint: Color = ADEColor.accentBright,
    busy: Bool = false,
    disabled: Bool = false,
    identifier: String? = nil,
    hint: String = "",
    action: () -> Void
  )
  case controlling(
    title: String,
    symbol: String,
    busy: Bool = false,
    identifier: String? = nil,
    hint: String = "",
    action: () -> Void
  )
  case notice(String)
  case none
}

/// One primary action tile in Slot 4 of `LiveStageOrbMenu`.
struct LiveStageOrbTile: Identifiable {
  let id: String
  let title: String
  let systemImage: String
  var isOn = false
  var busy = false
  var dimmed = false
  var tint: Color = .white
  var dismissesMenu = true
  var identifier: String? = nil
  var hint: String = ""
  let action: () -> Void
}

/// Shared edge-to-edge stage and typing-bar geometry for Floating Orb device viewers.
enum LiveStageOrbStageLayout {
  static func resolve(
    container: CGSize,
    insets: EdgeInsets,
    pictureGap: CGFloat,
    showsKeyboardBar: Bool
  ) -> (stage: CGRect, keyboard: CGRect) {
    let base = CGRect(
      x: pictureGap,
      y: pictureGap,
      width: max(0, container.width - pictureGap * 2),
      height: max(0, container.height - pictureGap * 2)
    )
    let keyboard = CGRect(
      x: insets.leading,
      y: max(0, container.height - max(insets.bottom, 6) - DeviceControlLayout.fieldHeight),
      width: max(0, container.width - insets.leading - insets.trailing),
      height: DeviceControlLayout.fieldHeight
    )
    guard showsKeyboardBar else { return (base, keyboard) }
    let fieldTop = max(0, keyboard.minY - 6)
    let stage = CGRect(x: base.minX, y: base.minY, width: base.width, height: max(0, fieldTop - base.minY))
    return (stage, keyboard)
  }
}

/// Shared Floating Orb header, hero CTA, and watching tile builders used by both
/// `AppleDeviceViewer` and `AndroidDeviceViewer`.
enum LiveStageDeviceOrbBuilder {
  static func statusTone(
    deviceOff: Bool,
    starting: Bool,
    hasAttention: Bool,
    controlling: Bool,
    streaming: Bool
  ) -> LiveStageOrbStatusTone {
    if deviceOff || starting { return .neutral }
    if hasAttention { return .attention }
    if controlling { return .controlling }
    return streaming ? .live : .neutral
  }

  static func subtitle(
    starting: Bool,
    deviceOff: Bool,
    building: Bool,
    controlling: Bool,
    agentWaiting: Bool,
    foreignOwner: String?,
    machineName: String?,
    extra: String? = nil
  ) -> String {
    if starting { return "Starting…" }
    if deviceOff { return "Off" }
    if building { return "Building…" }
    var parts: [String] = []
    if controlling {
      parts.append("Controlling")
    } else if agentWaiting {
      parts.append("Agent waiting")
    } else if let foreignOwner {
      parts.append("Used by \(foreignOwner)")
    } else {
      parts.append("Watching")
    }
    if let machineName, !machineName.isEmpty { parts.append(machineName) }
    if let extra, !extra.isEmpty { parts.append(extra) }
    return parts.joined(separator: " · ")
  }

  /// "Take over" only from someone: with no agent on the device, the person just controls it.
  static func controlTitle(deviceNoun: String, agentDriving: Bool) -> String {
    agentDriving ? "Take over" : "Control \(deviceNoun)"
  }

  static func hero(
    deviceNoun: String,
    idPrefix: String,
    starting: Bool,
    deviceOff: Bool,
    canStart: Bool,
    startTitle: String,
    offReason: String,
    offersReconnect: Bool,
    controlling: Bool,
    heldByAgent: Bool,
    agentWaiting: Bool,
    agentDriving: Bool,
    holdReason: String?,
    controlBlocker: String?,
    onStart: @escaping () -> Void,
    onReconnect: @escaping () -> Void,
    onStopControl: @escaping () -> Void,
    onTakeOver: @escaping () -> Void
  ) -> LiveStageOrbHero {
    if starting {
      return .primary(title: "Starting…", symbol: "power", busy: true, identifier: "\(idPrefix).Start", action: {})
    }
    if deviceOff {
      if canStart {
        return .primary(
          title: startTitle,
          symbol: "play.fill",
          identifier: "\(idPrefix).Start",
          hint: "Boots the \(deviceNoun) and opens its screen.",
          action: onStart
        )
      }
      return .notice(offReason)
    }
    if offersReconnect {
      return .primary(
        title: "Reconnect",
        symbol: "arrow.clockwise",
        identifier: "\(idPrefix).Reconnect",
        hint: "Reconnects to the \(deviceNoun) stream.",
        action: onReconnect
      )
    }
    if controlling {
      return .controlling(
        title: heldByAgent ? "Return to agent" : "Stop control",
        symbol: heldByAgent ? "arrow.uturn.backward" : "hand.raised.slash",
        identifier: "\(idPrefix).StopControl",
        hint: "Your touches stop going to the \(deviceNoun).",
        action: onStopControl
      )
    }
    if !agentWaiting, let controlBlocker {
      return .notice(controlBlocker)
    }
    return .primary(
      title: agentWaiting ? "Take over · Agent waiting" : controlTitle(deviceNoun: deviceNoun, agentDriving: agentDriving),
      symbol: agentWaiting ? "hand.wave.fill" : "hand.point.up.left.fill",
      tint: agentWaiting ? ADEColor.warning : ADEColor.accentBright,
      identifier: "\(idPrefix).TakeControl",
      hint: (agentWaiting ? holdReason : nil) ?? "Your touches go to the \(deviceNoun).",
      action: onTakeOver
    )
  }

  static func rotateTile(
    deviceNoun: String,
    busy: Bool,
    blocked: String?,
    onBlocked: @escaping (String) -> Void,
    onRotate: @escaping () -> Void
  ) -> LiveStageOrbTile {
    LiveStageOrbTile(
      id: "rotate",
      title: "Rotate",
      systemImage: "rectangle.landscape.rotate",
      busy: busy,
      dimmed: blocked != nil,
      dismissesMenu: false,
      hint: blocked ?? "Rotates the \(deviceNoun)."
    ) {
      if let blocked {
        onBlocked(blocked)
      } else {
        onRotate()
      }
    }
  }

  static func watchingTiles(
    deviceNoun: String,
    idPrefix: String,
    canInspect: Bool,
    inspectBlocker: String?,
    rotateTile: LiveStageOrbTile,
    logBlocked: String?,
    onBlocked: @escaping (String) -> Void,
    onInspect: @escaping () -> Void,
    onShowLog: @escaping () -> Void
  ) -> [LiveStageOrbTile] {
    [
      LiveStageOrbTile(
        id: "inspect",
        title: "Inspect",
        systemImage: "viewfinder",
        dimmed: inspectBlocker != nil,
        identifier: "\(idPrefix).Inspect",
        hint: inspectBlocker ?? "Freezes the picture so you can pick an element and add it to the chat."
      ) {
        if canInspect {
          onInspect()
        } else {
          onBlocked(inspectBlocker ?? "Inspect needs the live picture.")
        }
      },
      rotateTile,
      LiveStageOrbTile(
        id: "log",
        title: "App log",
        systemImage: "text.alignleft",
        dimmed: logBlocked != nil,
        hint: logBlocked ?? "View the \(deviceNoun)'s app log."
      ) {
        if let logBlocked {
          onBlocked(logBlocked)
        } else {
          onShowLog()
        }
      },
    ]
  }
}

/// Slot 3 of `LiveStageOrbMenu`: 1-tap `Beside · Above · Full` segmented pill,
/// always visible on Duo inner displays and iPads (never buried in More).
struct LiveStagePlacementStrip: View {
  let context: LiveStageContext
  let onPick: () -> Void
  @ObservedObject private var placements = LiveStagePlacements.shared
  @Environment(\.liveStagePresentation) private var presentation
  @Environment(\.liveStageCanDock) private var canDock
  @Environment(\.liveStageClose) private var stageClose
  @Environment(\.liveComparing) private var comparing

  private var choices: [LiveStageArrangement] {
    guard stageClose != nil, !comparing, canDock, context.choices.count > 1 else { return [] }
    return context.choices
  }

  var body: some View {
    if !choices.isEmpty {
      let preferred = placements.arrangement(for: context)
      let current = presentation.effectiveArrangement(fallback: preferred)
      HStack(spacing: 3) {
        ForEach(choices) { choice in
          let selected = choice == current
          Button {
            ADEHaptics.light()
            onPick()
            withAnimation(.spring(response: 0.42, dampingFraction: 0.86)) {
              LiveStage.shared.setPlacement(choice, for: context)
            }
          } label: {
            HStack(spacing: 4) {
              Image(systemName: choice.symbolName)
                .font(.system(size: 11, weight: .semibold))
              Text(choice.shortTitle)
                .font(.caption.weight(.semibold))
                .lineLimit(1)
            }
            .foregroundStyle(selected ? Color.white : Color.white.opacity(0.64))
            .frame(maxWidth: .infinity, minHeight: 34)
            .background(
              selected ? Color.white.opacity(0.18) : Color.clear,
              in: RoundedRectangle(cornerRadius: 9, style: .continuous)
            )
            .contentShape(RoundedRectangle(cornerRadius: 9, style: .continuous))
          }
          .buttonStyle(.plain)
          .accessibilityLabel(choice.title)
          .accessibilityAddTraits(selected ? .isSelected : [])
          .accessibilityIdentifier("LiveStage.Placement.\(choice.rawValue)")
        }
      }
      .padding(3)
      .background(Color.white.opacity(0.07), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
      .overlay {
        RoundedRectangle(cornerRadius: 12, style: .continuous)
          .strokeBorder(Color.white.opacity(0.10), lineWidth: 1)
      }
      .accessibilityElement(children: .contain)
      .accessibilityLabel("Placement")
      .accessibilityIdentifier("LiveStage.Placement")
    }
  }
}

/// Cohesive rounded row label for Slot 5 context pickers (`Fold pose`, `Source`,
/// `Display mode`, `Displays`, `Window`, `Page size`) and Slot 6 (`More`).
struct LiveStageOrbRowLabel: View {
  let title: String
  let systemImage: String
  var detail: String? = nil
  var tint: Color = .white
  var chevron: String = "chevron.up.chevron.down"
  var badge = false

  var body: some View {
    HStack(spacing: 9) {
      Image(systemName: systemImage)
        .font(.system(size: 13.5, weight: .semibold))
        .foregroundStyle(tint)
        .frame(width: 20)
      Text(title)
        .font(.subheadline.weight(.medium))
        .foregroundStyle(tint == .white ? Color.white : tint)
        .lineLimit(1)
      Spacer(minLength: 6)
      if let detail, !detail.isEmpty {
        Text(detail)
          .font(.caption.weight(.medium))
          .foregroundStyle(.white.opacity(0.58))
          .lineLimit(1)
      }
      if badge {
        Circle()
          .fill(ADEColor.danger)
          .frame(width: 7, height: 7)
      }
      if !chevron.isEmpty {
        Image(systemName: chevron)
          .font(.system(size: 10.5, weight: .semibold))
          .foregroundStyle(.white.opacity(0.45))
      }
    }
    .padding(.horizontal, 11)
    .frame(minHeight: 40)
    .background(Color.white.opacity(0.06), in: RoundedRectangle(cornerRadius: 11, style: .continuous))
    .overlay {
      RoundedRectangle(cornerRadius: 11, style: .continuous)
        .strokeBorder(Color.white.opacity(0.10), lineWidth: 1)
    }
    .contentShape(RoundedRectangle(cornerRadius: 11, style: .continuous))
  }
}

/// Isolated 4 Hz telemetry leaf for Slot 1's subtitle so live fps/ms updates
/// inside the open orb card never invalidate the parent viewer body.
private struct LiveStageOrbSpeedSubtitle: View {
  let base: String
  @ObservedObject var store: AppleStreamSpeedStore
  let isStreaming: Bool

  var body: some View {
    let text: String = {
      guard isStreaming else { return base }
      var parts = [base]
      if let fps = store.speed.fps { parts.append("\(fps) fps") }
      if let rtt = store.speed.rttMs { parts.append("\(Int(rtt.rounded())) ms") }
      return parts.joined(separator: " · ")
    }()
    Text(text)
      .font(.caption)
      .foregroundStyle(.white.opacity(0.64))
      .lineLimit(1)
      .truncationMode(.tail)
  }
}

/// The unified 6-slot Floating Orb menu card shared across all live streams:
/// 1. Header (real target name, status dot + subtitle)
/// 2. Hero CTA (`Take over` / `Stop control` / `Start` / `Reconnect` / `Keep on`)
/// 3. Always-on Placement segmented strip (`Beside · Above · Full`)
/// 4. 3–4 Contextual Primary Action Tiles
/// 5. 0–2 Active Context Rows (native iOS stacked `ADEMenu` pickers)
/// 6. Native iOS stacked `More` menu + explicit `Exit viewer` action
struct LiveStageOrbMenu<ContextRows: View, MoreMenu: View>: View {
  let title: String
  let subtitle: String
  var statusTone: LiveStageOrbStatusTone = .live
  var recording = false
  var speedStore: AppleStreamSpeedStore? = nil
  var isStreaming = false
  let hero: LiveStageOrbHero
  var statusHint: String? = nil
  let placementContext: LiveStageContext
  let tiles: [LiveStageOrbTile]
  var hasMoreBadge = false
  var showsMore = true
  let closeID: String
  let onDismiss: () -> Void
  let onClose: () -> Void
  @ViewBuilder let contextRows: () -> ContextRows
  @ViewBuilder let more: () -> MoreMenu

  var body: some View {
    LiveStageMenuPanel {
      VStack(alignment: .leading, spacing: 9) {
        headerSlot
        heroSlot
        if let statusHint, !statusHint.isEmpty {
          Text(statusHint)
            .font(.caption2.weight(.medium))
            .foregroundStyle(.white.opacity(0.84))
            .lineLimit(2)
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color.white.opacity(0.08), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        }
        LiveStagePlacementStrip(context: placementContext, onPick: onDismiss)
        if !tiles.isEmpty {
          tilesSlot
        }
        contextRows()
        if showsMore {
          ADEMenu {
            more()
          } label: {
            LiveStageOrbRowLabel(
              title: "More",
              systemImage: "ellipsis",
              tint: .white.opacity(0.86),
              chevron: "chevron.right",
              badge: recording || hasMoreBadge
            )
          }
          .menuOrder(.fixed)
          .accessibilityLabel("More")
          .accessibilityIdentifier("LiveStage.Orb.More")
        }
        Divider()
          .overlay(Color.white.opacity(0.10))
          .padding(.vertical, 1)
        exitSlot
      }
      .padding(2)
    }
  }

  private var headerSlot: some View {
    VStack(alignment: .leading, spacing: 2) {
      HStack(spacing: 6) {
        Text(title)
          .font(.subheadline.weight(.semibold))
          .foregroundStyle(.white)
          .lineLimit(1)
        if recording {
          Image(systemName: "record.circle")
            .font(.system(size: 11.5, weight: .semibold))
            .foregroundStyle(ADEColor.danger)
            .accessibilityLabel("Recording")
        }
      }
      HStack(spacing: 5) {
        Circle()
          .fill(recording ? ADEColor.danger : statusTone.color)
          .frame(width: 6, height: 6)
        if let speedStore {
          LiveStageOrbSpeedSubtitle(base: subtitle, store: speedStore, isStreaming: isStreaming)
        } else {
          Text(subtitle)
            .font(.caption)
            .foregroundStyle(.white.opacity(0.64))
            .lineLimit(1)
            .truncationMode(.tail)
        }
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .padding(.horizontal, 4)
    .padding(.top, 2)
  }

  private var exitSlot: some View {
    Button {
      ADEHaptics.light()
      onDismiss()
      onClose()
    } label: {
      HStack(spacing: 8) {
        Image(systemName: "rectangle.portrait.and.arrow.right")
          .font(.system(size: 13.5, weight: .semibold))
          .frame(width: 18)
        Text("Exit viewer")
          .font(.subheadline.weight(.semibold))
          .lineLimit(1)
        Spacer(minLength: 4)
      }
      .foregroundStyle(ADEColor.danger)
      .padding(.horizontal, 12)
      .frame(maxWidth: .infinity, minHeight: 40)
      .background(ADEColor.danger.opacity(0.12), in: RoundedRectangle(cornerRadius: 11, style: .continuous))
      .overlay {
        RoundedRectangle(cornerRadius: 11, style: .continuous)
          .strokeBorder(ADEColor.danger.opacity(0.24), lineWidth: 1)
      }
      .contentShape(RoundedRectangle(cornerRadius: 11, style: .continuous))
    }
    .buttonStyle(.plain)
    .accessibilityLabel("Exit viewer")
    .accessibilityIdentifier(closeID)
  }

  @ViewBuilder
  private var heroSlot: some View {
    switch hero {
    case .primary(let title, let symbol, let tint, let busy, let disabled, let identifier, let hint, let action):
      Button {
        ADEHaptics.light()
        onDismiss()
        action()
      } label: {
        HStack(spacing: 7) {
          if busy {
            ProgressView().controlSize(.small).tint(.black)
          } else {
            Image(systemName: symbol).font(.system(size: 13.5, weight: .semibold))
          }
          Text(title)
            .font(.subheadline.weight(.semibold))
            .lineLimit(1)
        }
        .foregroundStyle(.black)
        .frame(maxWidth: .infinity, minHeight: 42)
        .background(tint, in: Capsule())
      }
      .buttonStyle(.plain)
      .disabled(busy || disabled)
      .opacity(disabled ? 0.42 : 1)
      .accessibilityLabel(title)
      .accessibilityHint(hint)
      .accessibilityIdentifier(identifier ?? "LiveStage.Orb.Hero")

    case .controlling(let title, let symbol, let busy, let identifier, let hint, let action):
      Button {
        ADEHaptics.light()
        onDismiss()
        action()
      } label: {
        HStack(spacing: 7) {
          if busy {
            ProgressView().controlSize(.small).tint(ADEColor.warning)
          } else {
            Image(systemName: symbol).font(.system(size: 13.5, weight: .semibold))
          }
          Text(title)
            .font(.subheadline.weight(.semibold))
            .lineLimit(1)
        }
        .foregroundStyle(ADEColor.warning)
        .frame(maxWidth: .infinity, minHeight: 42)
        .background(ADEColor.warning.opacity(0.18), in: Capsule())
        .overlay {
          Capsule().strokeBorder(ADEColor.warning.opacity(0.58), lineWidth: 1.4)
        }
      }
      .buttonStyle(.plain)
      .disabled(busy)
      .accessibilityLabel(title)
      .accessibilityHint(hint)
      .accessibilityIdentifier(identifier ?? "LiveStage.Orb.StopControl")

    case .notice(let blocker):
      LiveStageWatchOnlyNotice(blocker: blocker)

    case .none:
      EmptyView()
    }
  }

  private var tilesSlot: some View {
    HStack(spacing: 6) {
      ForEach(tiles) { tile in
        Button {
          ADEHaptics.light()
          if tile.dismissesMenu { onDismiss() }
          tile.action()
        } label: {
          VStack(spacing: 4) {
            if tile.busy {
              ProgressView()
                .controlSize(.small)
                .tint(tile.isOn ? .black : .white)
                .frame(height: 18)
            } else {
              Image(systemName: tile.systemImage)
                .font(.system(size: 15, weight: .semibold))
                .frame(height: 18)
            }
            Text(tile.title)
              .font(.system(size: 10.5, weight: .semibold))
              .lineLimit(1)
              .minimumScaleFactor(0.75)
          }
          .foregroundStyle(tile.isOn ? Color.black : tile.tint)
          .frame(maxWidth: .infinity)
          .frame(height: 54)
          .background(
            tile.isOn ? Color.white.opacity(0.92) : Color.white.opacity(0.09),
            in: RoundedRectangle(cornerRadius: 12, style: .continuous)
          )
          .overlay {
            if !tile.isOn {
              RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(Color.white.opacity(0.09), lineWidth: 1)
            }
          }
          .contentShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        }
        .buttonStyle(.plain)
        .disabled(tile.busy)
        .opacity(tile.dimmed ? 0.38 : 1)
        .accessibilityLabel(tile.title)
        .accessibilityHint(tile.hint)
        .accessibilityAddTraits(tile.isOn ? .isSelected : [])
        .accessibilityIdentifier(tile.identifier ?? "LiveStage.Orb.Tile.\(tile.id)")
      }
    }
  }
}
