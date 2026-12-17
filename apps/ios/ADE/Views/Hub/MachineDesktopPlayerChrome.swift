import SwiftUI

/// Chrome surfaces for `MachineDesktopPlayer`:
/// - `MachineDesktopVerticalRail`: compact vertical action rail living inside
///   the existing iPhone Duo right safe gutter under the clock (zero 2nd inset).
/// - `MachineDesktopLaptopStrip`: compact control strip embedded at the top of
///   the laptop fold's right keys column so the trackpad fills the full left half.
/// - `MachineDesktopHorizontalBar`: compact top bar for non-Duo iPhones & iPads.
struct MachineDesktopPlayerChromeModel {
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
  let isTouchMode: Bool
  let isBookFold: Bool
  let keyboardOn: Bool
  let deckHidden: Bool

  let onClose: () -> Void
  let onSwitchDisplay: () -> Void
  let onTakeControl: () -> Void
  let onStopControl: () -> Void
  let onToggleInputMode: () -> Void
  let onToggleKeyboard: () -> Void
  let onOpenShortcuts: () -> Void
  let onToggleDeckHidden: () -> Void
  let onSendFile: () -> Void
  let onOpenApp: (String) -> Void
  let onStopFromMenu: () -> Void
}

// MARK: - Duo vertical action rail

struct MachineDesktopVerticalRail: View {
  let model: MachineDesktopPlayerChromeModel
  let topPad: CGFloat
  let availableHeight: CGFloat
  let isLandscape: Bool

  var body: some View {
    let tight = availableHeight < 370
    let showLabels = availableHeight >= 480
    let buttonSize: CGFloat = tight ? 32 : 36
    let gap: CGFloat = tight ? 5 : 8
    VStack(spacing: gap) {
      railButton(
        systemImage: "xmark",
        caption: nil,
        size: buttonSize,
        label: model.isTemporaryDisplay ? "Close temporary display" : "Close viewer",
        identifier: "MachineDesktopPlayer.Close",
        action: model.onClose
      )
      .disabled(model.closeBusy)

      railButton(
        systemImage: "rectangle.on.rectangle",
        caption: showLabels ? "Displays" : nil,
        size: buttonSize,
        label: "Switch display",
        identifier: "MachineDesktopPlayer.SwitchDisplay",
        action: model.onSwitchDisplay
      )
      .disabled(model.closeBusy)

      if model.isLocked {
        Image(systemName: "lock.fill")
          .font(.system(size: 12, weight: .semibold))
          .foregroundStyle(ADEColor.warning)
          .frame(width: buttonSize, height: 22)
          .accessibilityLabel("Screen locked")
      }

      if model.isControlling || (model.isPlaying && model.canControl) {
        verticalWatchControlSwitch(tight: tight)
      }

      if model.isControlling && model.isPlaying {
        Rectangle()
          .fill(Color.white.opacity(0.10))
          .frame(width: 24, height: 0.5)
          .padding(.vertical, 1)

        // One-tap Touch ↔ Trackpad toggle right in the rail.
        railButton(
          systemImage: model.isTouchMode ? "rectangle.and.hand.point.up.left" : "hand.point.up.left",
          caption: showLabels ? (model.isTouchMode ? "Trackpad" : "Touch") : nil,
          size: buttonSize,
          tint: .white.opacity(0.92),
          label: model.isTouchMode ? "Switch to Trackpad" : "Switch to Touch",
          identifier: "MachineDesktopRail.ModeToggle",
          action: model.onToggleInputMode
        )

        railButton(
          systemImage: model.keyboardOn ? "keyboard.chevron.compact.down" : "keyboard",
          caption: nil,
          size: buttonSize,
          highlighted: model.keyboardOn,
          label: model.keyboardOn ? "Hide keyboard" : "Show keyboard",
          identifier: "MacDesktopDeck.Keyboard",
          action: model.onToggleKeyboard
        )

        if model.isTouchMode || model.deckHidden {
          railButton(
            systemImage: "command",
            caption: showLabels ? "Keys" : nil,
            size: buttonSize,
            label: "More shortcuts and keys",
            identifier: "MacDesktopDeck.MoreShortcuts",
            action: model.onOpenShortcuts
          )
        } else if !model.isBookFold {
          railButton(
            systemImage: isLandscape ? "chevron.right" : "chevron.down",
            caption: nil,
            size: buttonSize,
            label: "Hide controls",
            identifier: "MacDesktopDeck.Hide",
            action: model.onToggleDeckHidden
          )
        }

        if !model.isTouchMode && model.deckHidden && !model.isBookFold {
          railButton(
            systemImage: "rectangle.bottomhalf.inset.filled",
            caption: nil,
            size: buttonSize,
            highlighted: true,
            label: "Show controls",
            identifier: "MacDesktopStage.ShowControls",
            action: model.onToggleDeckHidden
          )
        }
      }

      Spacer(minLength: 2)

      MachineDesktopActionsMenu(
        name: model.name,
        isPrivate: model.isTemporaryDisplay,
        sending: model.sendingFile,
        onSendFile: model.canSendFile ? model.onSendFile : nil,
        onOpen: model.onOpenApp,
        onSwitchDisplay: model.onSwitchDisplay,
        onStop: model.onStopFromMenu
      )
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

  private func verticalWatchControlSwitch(tight: Bool) -> some View {
    let w: CGFloat = tight ? 32 : 36
    let cellH: CGFloat = tight ? 27 : 30
    return VStack(spacing: 2) {
      Button {
        guard model.isControlling else { return }
        ADEHaptics.light()
        model.onStopControl()
      } label: {
        Image(systemName: model.isControlling ? "eye" : "eye.fill")
          .font(.system(size: tight ? 12 : 13, weight: .semibold))
          .foregroundStyle(model.isControlling ? Color.white.opacity(0.68) : Color.black)
          .frame(width: w - 4, height: cellH)
          .background(model.isControlling ? Color.clear : Color.white.opacity(0.92), in: Capsule())
      }
      .buttonStyle(.plain)
      .disabled(model.actionBusy)
      .accessibilityLabel(model.isControlling ? "Stop control" : "Watching")
      .accessibilityAddTraits(model.isControlling ? [] : .isSelected)
      .accessibilityIdentifier("MachineDesktopPlayer.Watch")

      Button {
        guard !model.isControlling else { return }
        ADEHaptics.light()
        model.onTakeControl()
      } label: {
        Group {
          if model.isControlBusy {
            ProgressView().controlSize(.mini).tint(.white)
          } else {
            Image(systemName: model.isControlling ? "hand.point.up.left.fill" : "hand.point.up.left")
              .font(.system(size: tight ? 12 : 13, weight: .semibold))
          }
        }
        .foregroundStyle(model.isControlling ? Color.white : Color.white.opacity(0.74))
        .frame(width: w - 4, height: cellH)
        .background(model.isControlling ? ADEColor.accent : Color.clear, in: Capsule())
      }
      .buttonStyle(.plain)
      .disabled(model.isControlBusy || model.actionBusy)
      .accessibilityLabel(model.isControlling ? "Controlling" : "Take control")
      .accessibilityAddTraits(model.isControlling ? .isSelected : [])
      .accessibilityIdentifier("MachineDesktopPlayer.Control")
    }
    .padding(2)
    .background(Color.white.opacity(0.10), in: Capsule())
    .frame(minWidth: 44)
    .contentShape(Rectangle())
  }
}

// MARK: - Laptop compact action strip

struct MachineDesktopLaptopStrip: View {
  let model: MachineDesktopPlayerChromeModel

  var body: some View {
    HStack(spacing: 6) {
      Button { model.onClose() } label: {
        Image(systemName: "xmark")
          .font(.system(size: 13, weight: .semibold))
          .foregroundStyle(.white.opacity(0.9))
          .frame(width: 32, height: 32)
          .background(Color.white.opacity(0.10), in: Circle())
      }
      .buttonStyle(.plain)
      .disabled(model.closeBusy)
      .accessibilityLabel(model.isTemporaryDisplay ? "Close temporary display" : "Close viewer")
      .accessibilityIdentifier("MachineDesktopPlayer.Close")

      MachineDesktopSwitchDisplayButton(disabled: model.closeBusy, action: model.onSwitchDisplay)
      Spacer(minLength: 4)
      if model.isControlling || (model.isPlaying && model.canControl) {
        MachineDesktopWatchControlPill(model: model)
      }

      MachineDesktopActionsMenu(
        name: model.name,
        isPrivate: model.isTemporaryDisplay,
        sending: model.sendingFile,
        onSendFile: model.canSendFile ? model.onSendFile : nil,
        onOpen: model.onOpenApp,
        onSwitchDisplay: model.onSwitchDisplay,
        onStop: model.onStopFromMenu
      )
      .disabled(model.actionBusy)
    }
    .frame(height: 36)
  }
}

// MARK: - Horizontal top bar (non-Duo iPhone / iPad)

struct MachineDesktopHorizontalBar: View {
  let model: MachineDesktopPlayerChromeModel
  let topPad: CGFloat
  let leadingPad: CGFloat
  let trailingPad: CGFloat

  var body: some View {
    HStack(spacing: 6) {
      Button { model.onClose() } label: {
        Image(systemName: "xmark")
          .font(.system(size: 13, weight: .semibold))
          .foregroundStyle(.white.opacity(0.9))
          .frame(width: 32, height: 32)
          .background(Color.white.opacity(0.10), in: Circle())
          .frame(minWidth: 34, minHeight: 40)
          .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .disabled(model.closeBusy)
      .accessibilityLabel(model.isTemporaryDisplay ? "Close temporary display" : "Close viewer")
      .accessibilityIdentifier("MachineDesktopPlayer.Close")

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
            if model.isControlling {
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
      .frame(minWidth: 88, alignment: .leading)
      .layoutPriority(1)

      Spacer(minLength: 4)

      MachineDesktopSwitchDisplayButton(disabled: model.closeBusy, action: model.onSwitchDisplay)

      if model.isControlling || (model.isPlaying && model.canControl) {
        MachineDesktopWatchControlPill(model: model)
      }

      MachineDesktopActionsMenu(
        name: model.name,
        isPrivate: model.isTemporaryDisplay,
        sending: model.sendingFile,
        onSendFile: model.canSendFile ? model.onSendFile : nil,
        onOpen: model.onOpenApp,
        onSwitchDisplay: model.onSwitchDisplay,
        onStop: model.onStopFromMenu
      )
      .disabled(model.actionBusy)
    }
    .padding(.leading, leadingPad)
    .padding(.trailing, trailingPad)
    .frame(height: 46)
    .padding(.top, topPad)
    .background(Color(red: 0.055, green: 0.058, blue: 0.068))
    .overlay(alignment: .bottom) {
      Rectangle().fill(Color.white.opacity(0.08)).frame(height: 0.5)
    }
  }
}

private struct MachineDesktopSwitchDisplayButton: View {
  let disabled: Bool
  let action: () -> Void

  var body: some View {
    Button { ADEHaptics.light(); action() } label: {
      ViewThatFits(in: .horizontal) {
        HStack(spacing: 5) {
          Image(systemName: "rectangle.on.rectangle").font(.system(size: 11.5, weight: .semibold))
          Text("Displays").font(.caption.weight(.semibold)).lineLimit(1)
        }
        .fixedSize()
        .foregroundStyle(.white.opacity(0.9))
        .padding(.horizontal, 10)
        .frame(height: 32)
        .background(Color.white.opacity(0.10), in: Capsule())

        Image(systemName: "rectangle.on.rectangle")
          .font(.system(size: 13, weight: .semibold))
          .foregroundStyle(.white.opacity(0.9))
          .frame(width: 32, height: 32)
          .background(Color.white.opacity(0.10), in: Circle())
      }
      .frame(minHeight: 40)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .disabled(disabled)
    .accessibilityLabel("Switch display")
    .accessibilityIdentifier("MachineDesktopPlayer.SwitchDisplay")
  }
}

private struct MachineDesktopWatchControlPill: View {
  let model: MachineDesktopPlayerChromeModel

  var body: some View {
    HStack(spacing: 2) {
      Button {
        guard model.isControlling else { return }
        ADEHaptics.light()
        model.onStopControl()
      } label: {
        Image(systemName: model.isControlling ? "eye" : "eye.fill")
          .font(.system(size: 12.5, weight: .semibold))
          .foregroundStyle(model.isControlling ? Color.white.opacity(0.68) : Color.black)
          .frame(width: 30, height: 28)
          .background(model.isControlling ? Color.clear : Color.white.opacity(0.92), in: Capsule())
      }
      .buttonStyle(.plain)
      .disabled(model.actionBusy)
      .accessibilityLabel(model.isControlling ? "Stop control" : "Watching")
      .accessibilityAddTraits(model.isControlling ? [] : .isSelected)
      .accessibilityIdentifier("MachineDesktopPlayer.Watch")

      Button {
        guard !model.isControlling else { return }
        ADEHaptics.light()
        model.onTakeControl()
      } label: {
        Group {
          if model.isControlBusy {
            ProgressView().controlSize(.mini).tint(.white)
          } else {
            Image(systemName: model.isControlling ? "hand.point.up.left.fill" : "hand.point.up.left")
              .font(.system(size: 12.5, weight: .semibold))
          }
        }
        .foregroundStyle(model.isControlling ? Color.white : Color.white.opacity(0.74))
        .frame(width: 30, height: 28)
        .background(model.isControlling ? ADEColor.accent : Color.clear, in: Capsule())
      }
      .buttonStyle(.plain)
      .disabled(model.isControlBusy || model.actionBusy)
      .accessibilityLabel(model.isControlling ? "Controlling" : "Take control")
      .accessibilityAddTraits(model.isControlling ? .isSelected : [])
      .accessibilityIdentifier("MachineDesktopPlayer.Control")
    }
    .padding(2)
    .background(Color.white.opacity(0.10), in: Capsule())
    .frame(minHeight: 40)
    .contentShape(Rectangle())
  }
}
