import SwiftUI

/// Shared Duo right-rail posture rules used by `MachineDesktopPlayer` and
/// fullscreen `MacDesktopViewer`.
enum MacDesktopChromeLayout {
  static let barHeight: CGFloat = 46

  /// Keep the desktop above the controls when the inner display opens flat
  /// in portrait. Changing the viewport here would restart capture on the Mac.
  /// An active hinge always supplies its own bounds and control clearance.
  static func machineLayout(in device: DuoLayout, size: CGSize) -> DuoLayout {
    guard device.hasFold, device.fold.frame == nil, size.width > 0,
          size.height > size.width, size.height >= 2 * MacDesktopDeckLayout.fullDeckMinHeight else {
      return device
    }
    var layout = device
    layout.fold = .stacked(CGRect(x: 0, y: size.height / 2, width: size.width, height: 0))
    return layout
  }

  /// Match the first (watching) frame of the full-screen player. A fold
  /// moves the controls to the other panel, leaving the picture unobstructed.
  static func initialPicture(in device: DuoLayout, geometry: DesktopWindowGeometry) -> CGSize {
    let window = geometry.size
    let safe = geometry.insets
    let duo = machineLayout(in: device, size: window)
    let rail = usesVerticalRightRail(size: window, safe: safe, duo: duo)
    let header = rail || duo.fold.frame != nil ? 0 : barHeight + (duo.hasFold ? 0 : safe.top)
    let stage = CGSize(width: max(0, window.width - (rail ? safe.trailing : 0)),
                       height: max(0, window.height - header))
    return MacDesktopDeckLayout.make(
      container: stage, aspect: stage.width / max(1, stage.height), showsDeck: duo.fold.frame != nil,
      wantsTrackpad: false, keyboardUp: false, fold: duo.fold.frame, fitsVirtualDisplay: true
    ).picture.size
  }

  /// True on iPhone Duo surfaces with a dedicated right safe gutter (inner
  /// flat/book landscape, cover upright, cover landscape). False on laptop fold
  /// and non-Duo iPhones/iPads.
  static func usesVerticalRightRail(size: CGSize, safe: EdgeInsets, duo: DuoLayout) -> Bool {
    guard !duo.fold.isStacked, safe.trailing >= 44 else { return false }
    return duo.hasFold || size.height >= size.width || safe.leading < 20
  }

  /// Vertical clearance inside the right rail so buttons never touch the
  /// Duo's clock or Wi-Fi ring.
  static func railClockClearance(size: CGSize, safe: EdgeInsets, duo: DuoLayout) -> CGFloat {
    if size.height < 480 && size.width > size.height {
      return max(6, safe.top)
    }
    if !duo.hasFold && size.height > size.width {
      return min(182, (size.height * 0.275).rounded())
    }
    return min(132, max(116, (size.height * 0.18).rounded()))
  }
}

/// Chrome surfaces shared by `MachineDesktopPlayer` and `MacDesktopViewer`:
/// - `MachineDesktopVerticalRail`: compact vertical action rail living inside
///   the existing iPhone Duo right safe gutter under the clock (zero 2nd inset).
/// - `MachineDesktopLaptopStrip`: unified full-width control and one-tap input
///   mode strip at the top of the laptop fold's lower half, below the hinge.
/// - `MachineDesktopHorizontalBar`: compact top bar for non-Duo iPhones, iPads,
///   and embedded Work thread panes.
struct MachineDesktopPlayerChromeModel {
  /// What the close button does. Its icon, tint and label follow from this.
  enum CloseAction {
    /// Stops the share of a computer's own screen.
    case stopShare
    /// Closes a temporary display.
    case closeTemporaryDisplay
    /// Closes the viewer only.
    case closeViewer

    var accessibilityLabel: String {
      switch self {
      case .stopShare: return "Stop"
      case .closeTemporaryDisplay: return "Close temporary display"
      case .closeViewer: return "Close"
      }
    }
  }

  struct SecondaryAction {
    let systemImage: String
    let title: String
    let caption: String?
    let accessibilityLabel: String
    let identifier: String
    let disabled: Bool
    let action: () -> Void
  }

  let name: String
  let displayTitle: String
  let isTemporaryDisplay: Bool
  let isPlaying: Bool
  let canControl: Bool
  let isControlling: Bool
  let isControlBusy: Bool
  let isLocked: Bool
  let closeBusy: Bool
  let actionBusy: Bool
  let sendingFile: Bool
  let canSendFile: Bool
  let isBookFold: Bool
  let laptopMode: MacDesktopLaptopMode
  var showsClose: Bool = true
  let closeAction: CloseAction
  var closeIdentifier: String = "MachineDesktopPlayer.Close"
  var secondaryAction: SecondaryAction? = nil
  var showsInputControls: Bool = true
  var isRecording: Bool = false
  var controlDisabled: Bool = false

  let onClose: () -> Void
  let onTakeControl: () -> Void
  let onStopControl: () -> Void
  let onOpenShortcuts: () -> Void
  let onSelectLaptopMode: (MacDesktopLaptopMode) -> Void
  let onSendFile: () -> Void
  let onOpenApp: (String) -> Void
  var soundSession: MacDesktopLiveSession? = nil

  var flatMode: MacDesktopLaptopMode { laptopMode == .combined ? .trackpad : laptopMode }
  var showsModes: Bool { isControlling && isPlaying && showsInputControls }
  var stopsShare: Bool { closeAction == .stopShare }
  var closeTint: Color { stopsShare ? ADEColor.danger : .white.opacity(0.9) }
}

// MARK: - Duo vertical action rail

struct MachineDesktopVerticalRail<ActionsMenu: View>: View {
  let model: MachineDesktopPlayerChromeModel
  let topPad: CGFloat
  let availableHeight: CGFloat
  @ViewBuilder var actionsMenu: () -> ActionsMenu

  var body: some View {
    let tight = availableHeight < 370
    let showLabels = availableHeight >= 480
    let buttonSize: CGFloat = tight ? 32 : 36
    let gap: CGFloat = tight ? 5 : 8
    VStack(spacing: gap) {
      if model.showsClose {
        railButton(
          systemImage: model.stopsShare ? "stop.fill" : "xmark",
          caption: model.stopsShare ? "Stop" : nil,
          size: buttonSize,
          tint: model.closeTint,
          label: model.closeAction.accessibilityLabel,
          identifier: model.closeIdentifier,
          action: model.onClose
        )
        .disabled(model.closeBusy)
      }

      if let secondary = model.secondaryAction {
        railButton(
          systemImage: secondary.systemImage,
          caption: showLabels ? secondary.caption : nil,
          size: buttonSize,
          label: secondary.accessibilityLabel,
          identifier: secondary.identifier,
          action: secondary.action
        )
        .disabled(secondary.disabled)
      }

      if model.isLocked {
        Image(systemName: "lock.fill")
          .font(.system(size: 12, weight: .semibold))
          .foregroundStyle(ADEColor.warning)
          .frame(width: buttonSize, height: 22)
          .accessibilityLabel("Screen locked")
      }

      if model.isControlling || (!model.isBookFold && model.isPlaying && model.canControl) {
        MachineDesktopControlButton(model: model, compact: true)
      }

      if model.showsModes {
        Rectangle()
          .fill(Color.white.opacity(0.10))
          .frame(width: 24, height: 0.5)

        ForEach([MacDesktopLaptopMode.touch, .trackpad, .keyboard]) { mode in
          railButton(
            systemImage: mode.systemImage,
            caption: showLabels ? mode.title : nil,
            size: buttonSize,
            highlighted: model.flatMode == mode,
            label: mode.accessibilityLabel,
            identifier: "MacDesktopRail.\(mode.rawValue)",
            action: { model.onSelectLaptopMode(mode) }
          )
        }
        if model.flatMode != .trackpad && !model.isBookFold {
          railButton(
            systemImage: "command",
            caption: showLabels ? "Keys" : nil,
            size: buttonSize,
            label: "Shortcuts and keys",
            identifier: "MacDesktopDeck.MoreShortcuts",
            action: model.onOpenShortcuts
          )
        }
      }

      Spacer(minLength: 2)

      actionsMenu()
        .disabled(model.actionBusy)
    }
    .padding(.top, topPad)
    .padding(.bottom, tight ? 6 : 12)
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .background(Color(red: 0.055, green: 0.058, blue: 0.068))
    .overlay(alignment: .leading) {
      Rectangle()
        .fill(Color.white.opacity(0.08))
        .frame(width: 0.5)
    }
  }

  private func railButton(
    systemImage: String,
    caption: String?,
    size: CGFloat,
    highlighted: Bool = false,
    tint: Color = .white.opacity(0.9),
    label: String,
    identifier: String,
    action: @escaping () -> Void
  ) -> some View {
    Button {
      ADEHaptics.light()
      action()
    } label: {
      VStack(spacing: 2) {
        Image(systemName: systemImage)
          .font(.system(size: size * 0.40, weight: .semibold))
          .foregroundStyle(highlighted ? Color.black : tint)
          .frame(width: size, height: size)
          .background(highlighted ? Color.white.opacity(0.94) : Color.white.opacity(0.10), in: Circle())
        if let caption {
          Text(caption)
            .font(.system(size: 9, weight: .medium))
            .foregroundStyle(.white.opacity(0.64))
            .lineLimit(1)
        }
      }
      .frame(minWidth: 44, minHeight: size)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityLabel(label)
    .accessibilityIdentifier(identifier)
  }

}

extension MachineDesktopVerticalRail where ActionsMenu == MachineDesktopActionsMenu {
  init(
    model: MachineDesktopPlayerChromeModel,
    topPad: CGFloat,
    availableHeight: CGFloat
  ) {
    self.model = model
    self.topPad = topPad
    self.availableHeight = availableHeight
    self.actionsMenu = {
      MachineDesktopActionsMenu(
        name: model.name,
        isPrivate: model.isTemporaryDisplay,
        sending: model.sendingFile,
        onSendFile: model.canSendFile ? model.onSendFile : nil,
        onOpen: model.onOpenApp,
        soundSession: model.soundSession,
        controlling: model.isControlling
      )
    }
  }
}

// MARK: - Laptop lower-half chrome & one-tap mode strip

struct MachineDesktopLaptopStrip<ActionsMenu: View>: View {
  let model: MachineDesktopPlayerChromeModel
  @ViewBuilder var actionsMenu: () -> ActionsMenu

  var body: some View {
    HStack(spacing: 6) {
      if model.showsClose {
        Button { model.onClose() } label: {
          Image(systemName: model.stopsShare ? "stop.fill" : "xmark")
            .font(.system(size: 13, weight: .semibold))
            .foregroundStyle(model.closeTint)
            .frame(width: 32, height: 32)
            .background(Color.white.opacity(0.10), in: Circle())
            .frame(minWidth: 34, minHeight: 40)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(model.closeBusy)
        .accessibilityLabel(model.closeAction.accessibilityLabel)
        .accessibilityIdentifier(model.closeIdentifier)
      }

      if let secondary = model.secondaryAction {
        MachineDesktopSecondaryActionButton(action: secondary)
      }

      Spacer(minLength: 4)

      if model.showsModes {
        MacDesktopLaptopModePicker(
          selected: model.laptopMode,
          onSelect: model.onSelectLaptopMode
        )
        .layoutPriority(1)
      } else {
        statusTitle
      }

      Spacer(minLength: 4)

      if model.isLocked && model.isControlling {
        Image(systemName: "lock.fill")
          .font(.system(size: 12, weight: .semibold))
          .foregroundStyle(ADEColor.warning)
          .frame(width: 24, height: 32)
          .accessibilityLabel("Screen locked")
      }

      if model.isControlling {
        MachineDesktopControlButton(model: model, compact: true)
      }

      actionsMenu()
        .disabled(model.actionBusy)
    }
    .padding(.horizontal, 12)
    .frame(height: 44)
    .background(Color(red: 0.055, green: 0.058, blue: 0.068))
    .overlay(alignment: .bottom) {
      Rectangle().fill(Color.white.opacity(0.08)).frame(height: 0.5)
    }
  }

  private var statusTitle: some View {
    HStack(spacing: 6) {
      if model.isLocked {
        Image(systemName: "lock.fill")
          .font(.system(size: 10.5, weight: .semibold))
          .foregroundStyle(ADEColor.warning)
      } else if model.isRecording {
        Circle()
          .fill(ADEColor.danger)
          .frame(width: 6, height: 6)
      } else if model.isControlling {
        Circle()
          .fill(ADEColor.accent)
          .frame(width: 6, height: 6)
      }
      Text(model.name)
        .font(.system(size: 13.5, weight: .semibold))
        .foregroundStyle(.white)
        .lineLimit(1)
      Text("·")
        .font(.system(size: 13, weight: .semibold))
        .foregroundStyle(.white.opacity(0.35))
      Text(model.isLocked ? "Screen locked" : model.displayTitle)
        .font(.system(size: 12.5, weight: .medium))
        .foregroundStyle(model.isLocked ? ADEColor.warning : .white.opacity(0.64))
        .lineLimit(1)
    }
    .minimumScaleFactor(0.84)
  }
}

extension MachineDesktopLaptopStrip where ActionsMenu == MachineDesktopActionsMenu {
  init(model: MachineDesktopPlayerChromeModel) {
    self.model = model
    self.actionsMenu = {
      MachineDesktopActionsMenu(
        name: model.name,
        isPrivate: model.isTemporaryDisplay,
        sending: model.sendingFile,
        onSendFile: model.canSendFile ? model.onSendFile : nil,
        onOpen: model.onOpenApp,
        soundSession: model.soundSession,
        controlling: model.isControlling
      )
    }
  }
}

// MARK: - Horizontal top bar (non-Duo iPhone / iPad / embedded Work pane)

struct MachineDesktopHorizontalBar<ActionsMenu: View>: View {
  let model: MachineDesktopPlayerChromeModel
  let topPad: CGFloat
  let leadingPad: CGFloat
  let trailingPad: CGFloat
  @ViewBuilder var actionsMenu: () -> ActionsMenu

  var body: some View {
    HStack(spacing: 6) {
      if model.showsClose {
        Button { model.onClose() } label: {
          Image(systemName: model.stopsShare ? "stop.fill" : "xmark")
            .font(.system(size: 13, weight: .semibold))
            .foregroundStyle(model.closeTint)
            .frame(width: 32, height: 32)
            .background(Color.white.opacity(0.10), in: Circle())
            .frame(minWidth: 34, minHeight: 40)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(model.closeBusy)
        .accessibilityLabel(model.closeAction.accessibilityLabel)
        .accessibilityIdentifier(model.closeIdentifier)
      }

      if model.showsModes {
        Spacer(minLength: 0)
        MacDesktopLaptopModePicker(
          selected: model.flatMode,
          laptop: false,
          onSelect: model.onSelectLaptopMode
        )
        .layoutPriority(1)
      } else {
        VStack(alignment: .leading, spacing: 1) {
          Text(model.name)
            .font(.system(size: 14, weight: .semibold))
            .foregroundStyle(.white)
            .lineLimit(1)
            .minimumScaleFactor(0.84)
          HStack(spacing: 4) {
            if model.isLocked {
              Image(systemName: "lock.fill")
                .font(.system(size: 9, weight: .semibold))
                .foregroundStyle(ADEColor.warning)
              Text("Screen locked")
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(ADEColor.warning)
                .lineLimit(1)
                .minimumScaleFactor(0.84)
            } else {
              if model.isRecording {
                Circle().fill(ADEColor.danger).frame(width: 5.5, height: 5.5)
              } else if model.isControlling {
                Circle().fill(ADEColor.accent).frame(width: 5.5, height: 5.5)
              }
              Text(model.displayTitle)
                .font(.system(size: 11))
                .foregroundStyle(model.isControlling ? ADEColor.accent : .white.opacity(0.64))
                .lineLimit(1)
                .minimumScaleFactor(0.84)
            }
          }
        }
        .frame(minWidth: 60, alignment: .leading)
      }

      Spacer(minLength: 4)

      if let secondary = model.secondaryAction {
        MachineDesktopSecondaryActionButton(action: secondary)
      }

      if model.showsModes && model.flatMode != .trackpad && !model.isBookFold {
        Button(action: model.onOpenShortcuts) {
          Image(systemName: "command")
            .font(.system(size: 14, weight: .semibold))
            .foregroundStyle(.white)
            .frame(width: 32, height: 32)
            .background(Color.white.opacity(0.10), in: Circle())
            .frame(minHeight: 40)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Shortcuts and keys")
      }
      if model.isControlling || (!model.isBookFold && model.isPlaying && model.canControl) {
        MachineDesktopControlButton(model: model, compact: false)
      }

      actionsMenu()
        .disabled(model.actionBusy)
    }
    .padding(.leading, leadingPad)
    .padding(.trailing, trailingPad)
    .frame(height: MacDesktopChromeLayout.barHeight)
    .padding(.top, topPad)
    .background(Color(red: 0.055, green: 0.058, blue: 0.068))
    .overlay(alignment: .bottom) {
      Rectangle().fill(Color.white.opacity(0.08)).frame(height: 0.5)
    }
  }
}

extension MachineDesktopHorizontalBar where ActionsMenu == MachineDesktopActionsMenu {
  init(
    model: MachineDesktopPlayerChromeModel,
    topPad: CGFloat,
    leadingPad: CGFloat,
    trailingPad: CGFloat
  ) {
    self.model = model
    self.topPad = topPad
    self.leadingPad = leadingPad
    self.trailingPad = trailingPad
    self.actionsMenu = {
      MachineDesktopActionsMenu(
        name: model.name,
        isPrivate: model.isTemporaryDisplay,
        sending: model.sendingFile,
        onSendFile: model.canSendFile ? model.onSendFile : nil,
        onOpen: model.onOpenApp,
        soundSession: model.soundSession,
        controlling: model.isControlling
      )
    }
  }
}

// MARK: - Shared folded watching half panel

struct MacDesktopWatchingHalfPanel: View {
  let title: String
  let subtitle: String
  var primaryTitle: String? = nil
  var primarySystemImage: String = "hand.point.up.left.fill"
  var primaryDisabled: Bool = false
  var onPrimary: (() -> Void)? = nil
  var secondaryTitle: String? = nil
  var secondarySystemImage: String = "rectangle.on.rectangle"
  var secondaryDisabled: Bool = false
  var onSecondary: (() -> Void)? = nil

  var body: some View {
    VStack(spacing: 14) {
      Spacer(minLength: 0)
      VStack(spacing: 4) {
        Text(title)
          .font(.headline)
          .foregroundStyle(.white)
        Text(subtitle)
          .font(.subheadline)
          .foregroundStyle(.white.opacity(0.62))
          .multilineTextAlignment(.center)
      }
      .padding(.horizontal, 24)

      HStack(spacing: 10) {
        if let primaryTitle, let onPrimary {
          Button {
            ADEHaptics.light()
            onPrimary()
          } label: {
            Label(primaryTitle, systemImage: primarySystemImage)
              .font(.subheadline.weight(.semibold))
              .foregroundStyle(.white)
              .padding(.horizontal, 18)
              .frame(height: 44)
              .background(ADEColor.accent, in: Capsule())
          }
          .buttonStyle(.plain)
          .disabled(primaryDisabled)
        }
        if let secondaryTitle, let onSecondary {
          Button {
            ADEHaptics.light()
            onSecondary()
          } label: {
            Label(secondaryTitle, systemImage: secondarySystemImage)
              .font(.subheadline.weight(.medium))
              .foregroundStyle(.white.opacity(0.9))
              .padding(.horizontal, 16)
              .frame(height: 44)
              .background(Color.white.opacity(0.10), in: Capsule())
          }
          .buttonStyle(.plain)
          .disabled(secondaryDisabled)
        }
      }
      Spacer(minLength: 0)
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .background(MacDesktopDeckStyle.panel)
  }
}

private struct MachineDesktopSecondaryActionButton: View {
  let action: MachineDesktopPlayerChromeModel.SecondaryAction

  var body: some View {
    Button { ADEHaptics.light(); action.action() } label: {
      ViewThatFits(in: .horizontal) {
        HStack(spacing: 5) {
          Image(systemName: action.systemImage).font(.system(size: 11.5, weight: .semibold))
          Text(action.title).font(.caption.weight(.semibold)).lineLimit(1)
        }
        .fixedSize()
        .foregroundStyle(.white.opacity(0.9))
        .padding(.horizontal, 10)
        .frame(height: 32)
        .background(Color.white.opacity(0.10), in: Capsule())

        Image(systemName: action.systemImage)
          .font(.system(size: 13, weight: .semibold))
          .foregroundStyle(.white.opacity(0.9))
          .frame(width: 32, height: 32)
          .background(Color.white.opacity(0.10), in: Circle())
      }
      .frame(minHeight: 40)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .disabled(action.disabled)
    .accessibilityLabel(action.accessibilityLabel)
    .accessibilityIdentifier(action.identifier)
  }
}

/// Offer the action the viewer can take, without a second inactive button.
private struct MachineDesktopControlButton: View {
  let model: MachineDesktopPlayerChromeModel
  let compact: Bool

  var body: some View {
    let active = model.isControlling
    Button {
      ADEHaptics.light()
      if active { model.onStopControl() } else { model.onTakeControl() }
    } label: {
      HStack(spacing: 5) {
        if model.isControlBusy {
          ProgressView().controlSize(.mini).tint(.white)
        } else {
          Image(systemName: active ? "eye" : "hand.point.up.left.fill")
        }
        if !active && !compact { Text("Take control").lineLimit(1) }
      }
      .font(.system(size: 13, weight: .semibold))
      .foregroundStyle(.white)
      .padding(.horizontal, active || compact ? 0 : 10)
      .frame(minWidth: 32, minHeight: 32)
      .background(active ? Color.white.opacity(0.10) : ADEColor.accent, in: Capsule())
      .frame(minHeight: 40)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .disabled(model.isControlBusy || model.actionBusy || (!active && model.controlDisabled))
    .accessibilityLabel(active ? "Switch to view only" : "Take control")
    .accessibilityIdentifier(active ? "MachineDesktopPlayer.Watch" : "MachineDesktopPlayer.Control")
  }
}
