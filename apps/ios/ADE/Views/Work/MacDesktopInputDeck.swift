import SwiftUI
import UIKit

/// The control deck under (or beside) the picture.
///
/// One quiet graphite panel. The trackpad is the one thing that draws the
/// eye: a fine dot field that brightens under each finger, with its two
/// buttons along the bottom edge like a laptop's. Orange appears only for
/// what this phone is holding: a latched modifier, a held press.
struct MacDesktopInputDeck: View {
  @ObservedObject var input: MacDesktopTakeoverInput
  let family: MacDesktopHostFamily
  @Binding var inputMode: MacDesktopInputMode
  @Binding var speed: MacDesktopPointerSpeed
  @Binding var keyboardOn: Bool
  var compact: Bool
  var trailing: Bool
  var onHide: () -> Void
  @State private var composing = false

  var body: some View {
    VStack(spacing: MacDesktopDeckStyle.rowGap) {
      toolbar
        .padding(.horizontal, MacDesktopDeckStyle.inset)
      if !compact {
        MacDesktopTrackpadPad(input: input, glow: input.glow)
          .frame(maxHeight: .infinity)
          .padding(.horizontal, MacDesktopDeckStyle.inset)
      }
      // The two strips scroll edge to edge, and rest on the same inset as
      // the toolbar and trackpad above them.
      keysRow
      shortcutsRow
    }
    .sheet(isPresented: $composing) {
      DesktopTextSheet { text in
        input.latched = []
        input.send(.type(text))
      }
      .presentationDetents([.medium, .large])
    }
    .padding(.vertical, MacDesktopDeckStyle.inset - 2)
    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: compact ? .bottom : .top)
    .background(MacDesktopDeckStyle.panel)
    .overlay(alignment: trailing ? .leading : .top) {
      Rectangle()
        .fill(Color.white.opacity(0.08))
        .frame(width: trailing ? 0.5 : nil, height: trailing ? nil : 0.5)
    }
  }

  private var toolbar: some View {
    HStack(spacing: 6) {
      modePicker
      if inputMode == .trackpad, !compact {
        MacDesktopDeckChip(systemImage: "gauge.with.dots.needle.50percent", title: speed.title, iconOnly: trailing) {
          speed = speed.next
        }
        .accessibilityLabel("Pointer speed, \(speed.title)")
        .accessibilityHint("Changes how far the pointer moves")
      }
      Spacer(minLength: 4)
      MacDesktopDeckIconButton(
        systemImage: keyboardOn ? "keyboard.chevron.compact.down" : "keyboard",
        on: keyboardOn
      ) {
        keyboardOn.toggle()
      }
      .accessibilityLabel(keyboardOn ? "Hide keyboard" : "Type on the screen")
      MacDesktopDeckIconButton(systemImage: trailing ? "chevron.right" : "chevron.down", on: false, action: {
        keyboardOn = false
        onHide()
      })
      .accessibilityLabel("Hide the trackpad and keys")
    }
    .frame(height: MacDesktopDeckStyle.control)
  }

  private var modePicker: some View {
    HStack(spacing: 2) {
      modeSegment(.trackpad, systemImage: "rectangle.and.hand.point.up.left", title: "Trackpad")
      modeSegment(.touch, systemImage: "hand.point.up.left", title: "Touch")
    }
    .padding(2)
    .background(Color.white.opacity(0.07), in: Capsule())
  }

  private func modeSegment(_ mode: MacDesktopInputMode, systemImage: String, title: String) -> some View {
    let selected = inputMode == mode
    return Button {
      guard !selected else { return }
      ADEHaptics.light()
      inputMode = mode
    } label: {
      HStack(spacing: 5) {
        Image(systemName: systemImage)
          .font(.system(size: 12, weight: .semibold))
        // Beside the picture the deck is narrow: icons only, named for VoiceOver.
        if !trailing {
          Text(title)
            .font(.caption.weight(.semibold))
            .lineLimit(1)
        }
      }
      .foregroundStyle(selected ? Color.black : Color.white.opacity(0.7))
      .padding(.horizontal, trailing ? 9 : 10)
      .frame(height: MacDesktopDeckStyle.control - 4)
      .background(selected ? Color.white.opacity(0.92) : Color.clear, in: Capsule())
    }
    .buttonStyle(.plain)
    .accessibilityLabel(title)
    .accessibilityAddTraits(selected ? .isSelected : [])
  }

  private var keysRow: some View {
    ScrollView(.horizontal, showsIndicators: false) {
      HStack(spacing: 6) {
        ForEach(family.modifiers, id: \.self) { modifier in
          MacDesktopModifierToggle(
            label: family.label(modifier),
            name: family.accessibilityName(modifier),
            on: input.latched.contains(modifier)
          ) {
            input.toggle(modifier)
          }
        }
        Rectangle()
          .fill(Color.white.opacity(0.12))
          .frame(width: 1, height: 20)
          .padding(.horizontal, 4)
        ForEach(family.keys) { key in
          MacDesktopKeyButton(key: key, action: { input.key(key.key) }, repeatAction: { input.repeatKey(key.key) })
        }
      }
      .padding(.vertical, 2)
    }
    .contentMargins(.horizontal, MacDesktopDeckStyle.inset, for: .scrollContent)
    .frame(height: 40)
  }

  private var shortcutsRow: some View {
    ScrollView(.horizontal, showsIndicators: false) {
      HStack(spacing: 6) {
        ForEach(MacDesktopShortcut.list(for: family)) { shortcut in
          MacDesktopDeckChip(systemImage: shortcut.symbol, title: shortcut.title) {
            input.shortcut(shortcut)
          }
          .accessibilityHint(shortcutHint(shortcut))
          if shortcut.key == "v" && shortcut.modifiers == ["cmd"] {
            MacDesktopDeckChip(systemImage: "text.bubble", title: "Send text") {
              keyboardOn = false
              composing = true
            }
            .accessibilityHint("Review text from this device before typing it on the computer")
          }
        }
      }
    }
    .contentMargins(.horizontal, MacDesktopDeckStyle.inset, for: .scrollContent)
    .frame(height: MacDesktopDeckStyle.control)
  }

  private func shortcutHint(_ shortcut: MacDesktopShortcut) -> String {
    let names = shortcut.modifiers.compactMap { MacDesktopModifierKey(rawValue: $0) }.map { family.accessibilityName($0) }
    return "Presses \((names + [shortcut.key.uppercased()]).joined(separator: " "))"
  }
}

private enum MacDesktopDeckStyle {
  /// One height for every toolbar control and shortcut chip.
  static let control: CGFloat = 32
  /// The panel's edge inset, shared by every row so their edges line up.
  static let inset: CGFloat = 12
  static let rowGap: CGFloat = 8
  static let panel = Color(red: 0.075, green: 0.078, blue: 0.086)
  static let pad = Color(red: 0.118, green: 0.122, blue: 0.133)
  static let key = Color.white.opacity(0.085)
  static let keyPressed = Color.white.opacity(0.2)
}

// MARK: - The trackpad

private struct MacDesktopTrackpadPad: View {
  @ObservedObject var input: MacDesktopTakeoverInput
  @ObservedObject var glow: MacDesktopTrackpadGlow
  @State private var touched = false
  @State private var leftHeld = false

  var body: some View {
    VStack(spacing: 0) {
      ZStack {
        MacDesktopDotField()
        Canvas { context, _ in
          for point in glow.points {
            let rect = CGRect(x: point.x - 46, y: point.y - 46, width: 92, height: 92)
            context.fill(
              Path(ellipseIn: rect),
              with: .radialGradient(
                Gradient(colors: [Color.white.opacity(0.2), Color.white.opacity(0)]),
                center: point,
                startRadius: 0,
                endRadius: 46
              )
            )
          }
        }
        .allowsHitTesting(false)
        if !touched {
          Text("Tap to click. Two fingers scroll or right-click.")
            .font(.caption)
            .foregroundStyle(.white.opacity(0.58))
            .multilineTextAlignment(.center)
            .padding(.horizontal, 20)
            .allowsHitTesting(false)
            .transition(.opacity)
        }
        MacDesktopTouchSurface(
          onBegan: { samples, time in
            if !touched { withAnimation(.easeOut(duration: 0.2)) { touched = true } }
            input.trackpadBegan(samples, at: time)
          },
          onMoved: { input.trackpadMoved($0, at: $1) },
          onEnded: { input.trackpadEnded($0, at: $1) },
          onCancelled: { input.trackpadCancelled() },
          onModifiers: { input.hardwareModifiers = macDesktopWireModifiers($0) }
        )
        .accessibilityLabel("Trackpad")
        .accessibilityHint("Move one finger to move the pointer. Tap to click.")
      }
      .frame(maxWidth: .infinity, maxHeight: .infinity)

      Rectangle()
        .fill(Color.white.opacity(0.07))
        .frame(height: 0.5)
      HStack(spacing: 0) {
        clickButton(title: "Click", systemImage: "cursorarrow.click", held: leftHeld)
          .gesture(
            DragGesture(minimumDistance: 0)
              .onChanged { _ in
                guard !leftHeld else { return }
                leftHeld = true
                input.leftButtonDown()
              }
              .onEnded { _ in
                leftHeld = false
                input.leftButtonUp()
              }
          )
          .accessibilityAddTraits(.isButton)
          .accessibilityAction { input.leftButtonDown(); input.leftButtonUp() }
          .accessibilityHint("Hold it and move the pointer to drag")
        Rectangle()
          .fill(Color.white.opacity(0.07))
          .frame(width: 0.5)
        clickButton(title: "Double", systemImage: "2.circle", held: false)
          .onTapGesture { input.doubleClick() }
          .accessibilityLabel("Double click")
          .accessibilityAddTraits(.isButton)
          .accessibilityAction { input.doubleClick() }
        Rectangle()
          .fill(Color.white.opacity(0.07))
          .frame(width: 0.5)
        clickButton(title: "Right click", systemImage: "contextualmenu.and.cursorarrow", held: false)
          .onTapGesture { input.rightClick() }
          .accessibilityAddTraits(.isButton)
          .accessibilityAction { input.rightClick() }
      }
      .frame(height: 44)
    }
    .background(MacDesktopDeckStyle.pad)
    .clipShape(RoundedRectangle(cornerRadius: 18, style: .continuous))
    .overlay(
      RoundedRectangle(cornerRadius: 18, style: .continuous)
        .strokeBorder(input.dragging ? ADEColor.warning.opacity(0.85) : Color.white.opacity(0.08), lineWidth: input.dragging ? 1.5 : 0.75)
    )
    .animation(.easeOut(duration: 0.15), value: input.dragging)
  }

  private func clickButton(title: String, systemImage: String, held: Bool) -> some View {
    GeometryReader { bounds in
      ViewThatFits(in: .horizontal) {
        HStack(spacing: 5) {
          if bounds.size.width >= 105 {
            Image(systemName: systemImage)
              .font(.system(size: 13, weight: .medium))
          }
          Text(title).font(.caption.weight(.medium))
        }
        .fixedSize()
        Image(systemName: systemImage)
          .font(.system(size: 16, weight: .medium))
      }
      .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
    .foregroundStyle(held ? ADEColor.warning : Color.white.opacity(0.62))
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .background(held ? Color.white.opacity(0.08) : Color.clear)
    .contentShape(Rectangle())
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(title)
  }
}

/// The trackpad's surface: a fine, even dot field, the texture that makes it
/// read as a thing to touch rather than a blank box.
private struct MacDesktopDotField: View {
  var body: some View {
    Canvas { context, size in
      let spacing: CGFloat = 13
      let dot = CGSize(width: 1.4, height: 1.4)
      var y = spacing / 2
      while y < size.height {
        var x = spacing / 2
        while x < size.width {
          context.fill(Path(ellipseIn: CGRect(origin: CGPoint(x: x, y: y), size: dot)), with: .color(.white.opacity(0.075)))
          x += spacing
        }
        y += spacing
      }
    }
    .allowsHitTesting(false)
  }
}

// MARK: - Keys

private struct MacDesktopKeyButton: View {
  let key: MacDesktopDeckKey
  let action: () -> Void
  /// Each repeat while held; skips while earlier input is still going out.
  let repeatAction: () -> Void

  @State private var pressed = false
  @State private var repeater: Task<Void, Never>?

  var body: some View {
    Group {
      if let symbol = key.symbol {
        Image(systemName: symbol)
          .font(.system(size: 14, weight: .semibold))
      } else {
        Text(key.label)
          .font(.system(size: 14, weight: .semibold, design: .rounded))
      }
    }
    .foregroundStyle(.white.opacity(0.9))
    .frame(minWidth: 42, minHeight: 36)
    .padding(.horizontal, key.symbol == nil ? 4 : 0)
    .background(pressed ? MacDesktopDeckStyle.keyPressed : MacDesktopDeckStyle.key, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
    .contentShape(Rectangle())
    .gesture(
      DragGesture(minimumDistance: 0)
        .onChanged { _ in
          guard !pressed else { return }
          pressed = true
          ADEHaptics.light()
          action()
          guard key.repeats else { return }
          repeater = Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(420))
            while !Task.isCancelled {
              repeatAction()
              try? await Task.sleep(for: .milliseconds(75))
            }
          }
        }
        .onEnded { _ in
          pressed = false
          repeater?.cancel()
          repeater = nil
        }
    )
    .onDisappear {
      repeater?.cancel()
      repeater = nil
    }
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(key.label)
    .accessibilityAddTraits(.isButton)
    .accessibilityAction { action() }
  }
}

private struct MacDesktopModifierToggle: View {
  let label: String
  let name: String
  let on: Bool
  let action: () -> Void

  var body: some View {
    Button {
      ADEHaptics.light()
      action()
    } label: {
      Text(label)
        .font(.system(size: label.count > 1 ? 13 : 16, weight: .semibold, design: .rounded))
        .foregroundStyle(on ? Color.black : Color.white.opacity(0.9))
        .frame(minWidth: 40, minHeight: 36)
        .padding(.horizontal, label.count > 1 ? 6 : 0)
        .background(on ? ADEColor.warning : MacDesktopDeckStyle.key, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
    }
    .buttonStyle(.plain)
    .accessibilityLabel(name)
    .accessibilityValue(on ? "On for the next key or click" : "Off")
    .accessibilityAddTraits(on ? .isSelected : [])
  }
}

private struct MacDesktopDeckChip: View {
  let systemImage: String
  let title: String
  var iconOnly = false
  let action: () -> Void

  var body: some View {
    Button {
      ADEHaptics.light()
      action()
    } label: {
      HStack(spacing: 5) {
        Image(systemName: systemImage)
          .font(.system(size: 11, weight: .semibold))
        if !iconOnly {
          Text(title)
            .font(.caption.weight(.medium))
            .lineLimit(1)
        }
      }
      .foregroundStyle(.white.opacity(0.78))
      .padding(.horizontal, iconOnly ? 10 : 12)
      .frame(height: MacDesktopDeckStyle.control)
      .background(Color.white.opacity(0.06), in: Capsule())
      .overlay(Capsule().strokeBorder(Color.white.opacity(0.07), lineWidth: 0.5))
    }
    .buttonStyle(.plain)
  }
}

private struct MacDesktopDeckIconButton: View {
  let systemImage: String
  let on: Bool
  let action: () -> Void

  var body: some View {
    Button {
      ADEHaptics.light()
      action()
    } label: {
      Image(systemName: systemImage)
        .font(.system(size: 14, weight: .semibold))
        .foregroundStyle(on ? Color.black : Color.white.opacity(0.85))
        .frame(width: 34, height: MacDesktopDeckStyle.control)
        .background(on ? Color.white.opacity(0.92) : Color.white.opacity(0.07), in: Capsule())
    }
    .buttonStyle(.plain)
  }
}

/// Keep the computer's Paste shortcut independent of this device's clipboard.
/// Only an explicit Send types the draft. A handback removes the deck and sheet.
private struct DesktopTextSheet: View {
  @Environment(\.dismiss) private var dismiss
  @State private var draft = ""
  let onSend: (String) -> Void

  var body: some View {
    NavigationStack {
      VStack(alignment: .leading, spacing: 12) {
        Text("Text goes to the active field on the computer.")
          .font(.callout).foregroundStyle(.secondary)
        TextEditor(text: $draft)
          .autocorrectionDisabled()
          .textInputAutocapitalization(.never)
          .scrollContentBackground(.hidden)
          .padding(6)
          .background(.quaternary, in: .rect(cornerRadius: 12))
          .accessibilityLabel("Text to send")
        HStack {
          PasteButton(payloadType: String.self) { strings in
            draft = strings.joined(separator: "\n")
          }
          Spacer()
          if tooLong {
            Text("Shorten to 4,000 bytes").foregroundStyle(.red)
          } else if draft.contains(where: \.isNewline) {
            Text("Line breaks can run commands.").foregroundStyle(.secondary)
          }
        }
        .font(.footnote)
      }
      .padding()
      .navigationTitle("Send text")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
        ToolbarItem(placement: .confirmationAction) {
          Button("Send") {
            onSend(draft)
            dismiss()
          }
          .disabled(draft.isEmpty || tooLong)
        }
      }
    }
  }

  private var tooLong: Bool { draft.utf8.count > 4_000 }
}
