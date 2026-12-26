import SwiftUI
import UIKit

/// Plain-English setup or fix instructions shown in a sheet instead of a grey
/// paragraph inside a row.
struct MachineScreensRemedy: Identifiable {
  struct CommandItem: Identifiable {
    let id = UUID()
    let label: String
    let command: String
  }

  let id = UUID()
  let title: String
  let summary: String
  var steps: [String] = []
  var commands: [CommandItem] = []
  var canRefresh = true
}

/// Maps host capability reasons into short, plain-English row status lines and
/// actionable setup/remedy sheets without changing the permission model.
enum MachineScreensCopy {
  static func normalizedPlatform(_ options: MachineDisplayOptions, machine: SettingsMachine) -> SettingsMachinePlatform {
    if let raw = options.platform {
      let resolved = SettingsMachinePlatform(reported: raw, name: machine.title)
      if resolved != .unknown { return resolved }
    }
    return machine.platform
  }

  // Older hosts return the raw driver message, sometimes wrapped in an RPC error.
  static func isPrivateWindowsSessionBusy(_ message: String) -> Bool {
    message.localizedCaseInsensitiveContains("Another private Windows session is signed in")
      || message.contains("WINDOWS_DESKTOP_HELD")
  }

  static let privateWindowsSessionBusy = "The separate Windows desktop is in use. Try again when that session ends."

  static func idleMinutes(_ options: MachineDisplayOptions) -> Int {
    max(1, options.idleTimeoutMs / 60_000)
  }

  static func sessionDisplayTitle(
    _ session: MachineDisplaySession, platform: SettingsMachinePlatform, targets: MachineDisplayTargets?
  ) -> String {
    if platform == .windows, session.kind == "physical" {
      guard let targets, targets.displays.count > 1, let id = session.target?.id else { return "Shared screen" }
      return targets.displays.first { $0.id == id }?.name ?? "Shared screen"
    }
    let raw = session.label.trimmingCharacters(in: .whitespacesAndNewlines)
    if raw.isEmpty || raw.localizedCaseInsensitiveContains("private desktop") {
      if session.kind == "physical" { return "Shared screen" }
      switch platform {
      case .mac: return "Extra display"
      case .windows: return "Windows desktop"
      case .linux: return "Separate Linux desktop"
      case .unknown: return "Temporary display"
      }
    }
    return raw
  }

  static func sessionDetail(_ session: MachineDisplaySession, platform: SettingsMachinePlatform) -> String? {
    if session.state != "running" { return session.state.capitalized }
    var parts: [String] = []
    if let display = session.display {
      parts.append("\(display.width) × \(display.height)")
    }
    if session.kind == "physical" {
      if session.viewOnly == true { parts.append("View only") }
      if session.locked == true { parts.append("Locked") }
    } else {
      switch platform {
      case .mac: parts.append("Extra monitor")
      case .windows: parts.append("Temporary session")
      case .linux: parts.append("Separate desktop")
      case .unknown: parts.append("Temporary display")
      }
    }
    return parts.isEmpty ? nil : parts.joined(separator: " · ")
  }

  static let openSettingsActionTitle = "Open Settings on Mac"

  static func waitingForPermissionStatus(_ permission: MachinePhysicalPermission) -> String {
    "Waiting for \(permission.displayName) on the Mac…"
  }

  /// The host decides whether a physical display can be opened. Keep the next
  /// step beside the screen action instead of sending the phone to a setup sheet.
  static func screenHint(
    _ physical: MachineDisplayOptions.Availability,
    platform: SettingsMachinePlatform
  ) -> (title: String, detail: String) {
    let reason = physical.reason?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let lower = reason.lowercased()
    if physical.isLocked {
      return ("Screen locked", "Unlock the computer to view its screen.")
    }
    if platform == .windows, lower.contains("console") || lower.contains("disconnected") || lower.contains("remote desktop") {
      return ("Screen unavailable", "Sign in directly on the PC and open \(Brand.name) there.")
    }
    if physical.enabled == false {
      if platform == .windows {
        return ("Screen sharing off", "In \(Brand.name) on the PC, press Ctrl + Shift + F12 and choose View Only or View and Control.")
      }
      return ("Screen sharing off", "On this Mac, open \(Brand.name) → Connections → Phone → Screen Sharing.")
    }
    if platform == .mac, physical.needsScreenRecording || physical.setupRequired == true || lower.contains("screen recording") {
      if physical.requestablePermission(for: .screenRecording, platform: platform) != nil {
        return ("Screen Recording required", "Allow \(Brand.name) in System Settings on the Mac to view its screen.")
      }
      return ("Screen Recording required", "On the Mac, allow \(Brand.name) in System Settings → Privacy & Security → Screen & System Audio Recording.")
    }
    return ("Screen unavailable", reason.isEmpty ? "Check the connection to this computer." : reason)
  }

  static func controlHint(
    _ physical: MachineDisplayOptions.Availability,
    platform: SettingsMachinePlatform
  ) -> String {
    if platform == .windows {
      return "In \(Brand.name) on the PC, press Ctrl + Shift + F12 and choose View and Control."
    }
    if platform == .mac,
       physical.needsAccessibility || physical.reason?.localizedCaseInsensitiveContains("accessibility") == true {
      if physical.requestablePermission(for: .accessibility, platform: platform) != nil {
        return "You can view now. Allow Accessibility for \(Brand.name) in System Settings on the Mac to control it."
      }
      return "To control the Mac, allow \(Brand.name) in System Settings → Privacy & Security → Accessibility."
    }
    return "On the computer, open \(Brand.name) → Connections → Phone → Screen Sharing and choose View and Control."
  }

  /// Concise 1-line status + action label + remedy sheet for an extra/temporary
  /// display when blocked or needing setup on Mac, Windows, or Linux.
  static func temporaryDisplayBlocked(
    platform: SettingsMachinePlatform,
    reason: String,
    setupRequired: Bool,
    machineName: String
  ) -> (line: String, actionLabel: String, accentAction: Bool, remedy: MachineScreensRemedy) {
    let trimmed = reason.trimmingCharacters(in: .whitespacesAndNewlines)
    let lower = trimmed.lowercased()

    switch platform {
    case .windows:
      if lower.contains("locked") {
        return (
          line: "This PC is locked — unlock it there first",
          actionLabel: "How to fix",
          accentAction: false,
          remedy: MachineScreensRemedy(
            title: "Unlock \(machineName)",
            summary: "\(machineName) is locked right now.",
            steps: [
              "Unlock \(machineName) at the PC.",
              "Come back here and tap Refresh."
            ]
          )
        )
      }
      if lower.contains("disconnected") || lower.contains("remote desktop") || lower.contains("console") {
        return (
          line: "Open \(Brand.name) on this PC",
          actionLabel: "How to fix",
          accentAction: false,
          remedy: MachineScreensRemedy(
            title: "Open \(Brand.name) locally",
            summary: "\(Brand.name) is running in a disconnected or remote session. Sign in on the PC itself to share its desktop.",
            steps: [
              "Sign in directly on the PC with its keyboard and screen.",
              "Open \(Brand.name) there.",
              "Come back here and tap Refresh."
            ]
          )
        )
      }
      if setupRequired || lower.contains("not set up") || lower.contains("setup") {
        return (
          line: "One-time setup needed on this PC",
          actionLabel: "Set up",
          accentAction: true,
          remedy: MachineScreensRemedy(
            title: "Set up \(machineName)",
            summary: "Turn on Windows desktop access once at \(machineName) so your phone can open a temporary desktop session.",
            steps: [
              "At \(machineName), open \(Brand.name) and finish Windows desktop setup, or run the command below in a terminal there.",
              "Approve the Windows setup prompt on \(machineName).",
              "Come back here and tap Refresh."
            ],
            commands: [
              .init(label: "Run on this PC", command: "daex screen setup --allow-prompt")
            ]
          )
        )
      }
      if lower.contains("pro, enterprise") || lower.contains("edition") {
        return (
          line: "Requires Windows Pro, Enterprise, or Education",
          actionLabel: "Details",
          accentAction: false,
          remedy: MachineScreensRemedy(
            title: "Unsupported Windows edition",
            summary: "Windows Home doesn’t support opening a separate remote desktop session. Windows Pro, Enterprise, or Education is required.",
            canRefresh: false
          )
        )
      }
      if isPrivateWindowsSessionBusy(trimmed) || lower.contains("another lane") || lower.contains("using") || lower.contains("busy") {
        return (
          line: "The separate Windows desktop is in use",
          actionLabel: "Details",
          accentAction: false,
          remedy: MachineScreensRemedy(
            title: "Windows desktop is busy",
            summary: privateWindowsSessionBusy
          )
        )
      }
      return (
        line: shorten(trimmed, fallback: "Windows desktop isn’t available right now"),
        actionLabel: "How to fix",
        accentAction: false,
        remedy: MachineScreensRemedy(
          title: "Windows desktop unavailable",
          summary: trimmed.isEmpty ? "This PC can’t open a temporary desktop right now." : trimmed,
          steps: ["Check \(Brand.name) on \(machineName), then tap Refresh."]
        )
      )

    case .mac:
      if setupRequired || lower.contains("screen recording") || lower.contains("accessibility") {
        return (
          line: "Needs Screen Recording & Accessibility on this Mac",
          actionLabel: "How to fix",
          accentAction: true,
          remedy: MachineScreensRemedy(
            title: "Allow Mac permissions",
            summary: "Before \(Brand.name) can add a temporary extra display on \(machineName), allow Screen Recording and Accessibility in macOS settings.",
            steps: [
              "On \(machineName), open System Settings → Privacy & Security → Screen & System Audio Recording and turn on \(Brand.name).",
              "In Privacy & Security → Accessibility, turn on \(Brand.name).",
              "Come back here and tap Refresh."
            ]
          )
        )
      }
      if lower.contains("cloud") {
        return (
          line: "This Cloud Mac already uses its main screen",
          actionLabel: "Details",
          accentAction: false,
          remedy: MachineScreensRemedy(
            title: "Extra display not needed",
            summary: "A \(Brand.cloudName) Mac gives your session its primary screen directly, so an extra virtual monitor isn’t used here.",
            canRefresh: false
          )
        )
      }
      return (
        line: shorten(trimmed, fallback: "Extra display isn’t available on this Mac"),
        actionLabel: "How to fix",
        accentAction: false,
        remedy: MachineScreensRemedy(
          title: "Extra display unavailable",
          summary: trimmed.isEmpty ? "This Mac can’t add a temporary display right now." : trimmed,
          steps: ["Check \(Brand.name) on \(machineName), then tap Refresh."]
        )
      )

    case .linux, .unknown:
      return (
        line: shorten(trimmed, fallback: "Virtual display isn’t available right now"),
        actionLabel: "How to fix",
        accentAction: false,
        remedy: MachineScreensRemedy(
          title: "Virtual display unavailable",
          summary: trimmed.isEmpty ? "This computer can’t open a virtual display right now." : trimmed,
          steps: ["Check \(Brand.name) on \(machineName), then tap Refresh."]
        )
      )
    }
  }

  private static func shorten(_ text: String, fallback: String) -> String {
    let cleaned = text
      .replacingOccurrences(of: "private desktop", with: "temporary display", options: .caseInsensitive)
      .replacingOccurrences(of: "private screen", with: "temporary display", options: .caseInsensitive)
      .trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleaned.isEmpty else { return fallback }
    if cleaned.count <= 60 { return cleaned }
    let firstSentence = cleaned.split(separator: ".").first.map(String.init) ?? cleaned
    if firstSentence.count <= 60 { return firstSentence }
    return String(firstSentence.prefix(57)).trimmingCharacters(in: .whitespaces) + "…"
  }
}

/// Plain-English setup and troubleshooting sheet with copyable commands and Refresh.
struct MachineScreensRemedySheet: View {
  let remedy: MachineScreensRemedy
  let onRefresh: () -> Void
  @Environment(\.dismiss) private var dismiss
  @State private var copiedCommand: String?

  var body: some View {
    NavigationStack {
      ScrollView {
        VStack(alignment: .leading, spacing: 18) {
          Text(remedy.summary)
            .font(.body)
            .foregroundStyle(ADEColor.textPrimary)
            .fixedSize(horizontal: false, vertical: true)

          if !remedy.steps.isEmpty {
            VStack(alignment: .leading, spacing: 10) {
              ADEFlatSectionHeader("Steps")
              ForEach(Array(remedy.steps.enumerated()), id: \.offset) { index, step in
                HStack(alignment: .top, spacing: 10) {
                  Text("\(index + 1).")
                    .font(.subheadline.weight(.semibold).monospacedDigit())
                    .foregroundStyle(ADEColor.accentText)
                    .frame(width: 18, alignment: .leading)
                  Text(step)
                    .font(.subheadline)
                    .foregroundStyle(ADEColor.textSecondary)
                    .fixedSize(horizontal: false, vertical: true)
                }
              }
            }
          }

          if !remedy.commands.isEmpty {
            VStack(alignment: .leading, spacing: 10) {
              ForEach(remedy.commands) { item in
                VStack(alignment: .leading, spacing: 6) {
                  Text(item.label)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(ADEColor.textSecondary)
                  HStack(spacing: 10) {
                    Text(item.command)
                      .font(.adeMono(12.5))
                      .foregroundStyle(ADEColor.textPrimary)
                      .textSelection(.enabled)
                      .frame(maxWidth: .infinity, alignment: .leading)
                    Button {
                      UIPasteboard.general.string = item.command
                      copiedCommand = item.command
                      ADEHaptics.light()
                    } label: {
                      Label(
                        copiedCommand == item.command ? "Copied" : "Copy",
                        systemImage: copiedCommand == item.command ? "checkmark" : "doc.on.doc"
                      )
                      .font(.footnote.weight(.semibold))
                      .foregroundStyle(ADEColor.accentText)
                      .frame(minHeight: 44)
                    }
                    .buttonStyle(.plain)
                    .fixedSize()
                  }
                  .padding(.horizontal, 12)
                  .padding(.vertical, 6)
                  .background(ADEKit.track, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                }
              }
            }
          }

          if remedy.canRefresh {
            Button("Refresh") { onRefresh() }
              .buttonStyle(ADEKitButtonStyle(prominent: true, wide: true))
              .padding(.top, 4)
          }
        }
        .padding(20)
      }
      .adeAtmosphericBackground(.ambient)
      .navigationTitle(remedy.title)
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button(role: .close) { dismiss() }
        }
      }
    }
    .presentationDetents([.fraction(0.72), .large])
  }
}

private let machineChoiceSpacing: CGFloat = 12

struct MachineScreensSkeletonRow: View {
  @ScaledMetric(relativeTo: .body) private var iconSize: CGFloat = 38

  var body: some View {
    HStack(spacing: machineChoiceSpacing) {
      RoundedRectangle(cornerRadius: 8, style: .continuous)
        .fill(ADEColor.textPrimary.opacity(0.14))
        .frame(width: min(iconSize, 54), height: min(iconSize, 54))
      VStack(alignment: .leading, spacing: 6) {
        RoundedRectangle(cornerRadius: 4, style: .continuous)
          .fill(ADEColor.textPrimary.opacity(0.16))
          .frame(width: 140, height: 14)
        RoundedRectangle(cornerRadius: 4, style: .continuous)
          .fill(ADEColor.textPrimary.opacity(0.12))
          .frame(width: 200, height: 11)
      }
      Spacer(minLength: 0)
    }
    .opacity(0.4)
    .padding(.vertical, 10)
    .frame(maxWidth: .infinity, minHeight: 56, alignment: .leading)
    .accessibilityHidden(true)
  }
}

/// One choice on the screens section, in the same row shape as the machine picker.
struct MachineChoiceLabel: View {
  let machine: SettingsMachine
  /// Nil draws the computer's own glyph, the one the person tapped to get here.
  let symbol: String?
  let title: String
  var detail: String?
  var busy = false
  var busyDetail = "Connecting…"
  var chevron = true
  @Environment(\.colorScheme) private var scheme
  @Environment(\.colorSchemeContrast) private var contrast
  @ScaledMetric(relativeTo: .body) private var iconSize: CGFloat = 38

  var body: some View {
    let size = min(iconSize, 54)
    HStack(spacing: machineChoiceSpacing) {
      Group {
        if let symbol {
          Image(systemName: symbol)
            .symbolRenderingMode(.monochrome)
            .font(.system(size: size * 0.55))
            .foregroundStyle(settingsMachineInk(machine.colorKey, scheme: scheme, contrast: contrast))
            .accessibilityHidden(true)
        } else {
          SettingsMachineAvatar(machine: machine, size: size)
        }
      }
      .frame(width: size, height: size)
      VStack(alignment: .leading, spacing: 3) {
        Text(title).font(.body.weight(.semibold)).foregroundStyle(ADEColor.textPrimary)
        if let detail = busy ? busyDetail : detail {
          Text(detail).font(.subheadline).foregroundStyle(ADEColor.textSecondary)
        }
      }
      .fixedSize(horizontal: false, vertical: true)
      Spacer(minLength: 0)
      if busy {
        ProgressView()
      } else if chevron {
        Image(systemName: "chevron.right").font(.footnote.weight(.semibold))
          .foregroundStyle(ADEColor.textMuted).accessibilityHidden(true)
      }
    }
    .multilineTextAlignment(.leading)
    .padding(.vertical, 10)
    .frame(maxWidth: .infinity, minHeight: 56, alignment: .leading)
    .contentShape(Rectangle())
  }
}

/// Refresh only checks capabilities. It cannot free an occupied Windows session.
struct MachineScreenFailureNotice: View {
  let message: String
  var retry: (() -> Void)?

  var body: some View {
    if MachineScreensCopy.isPrivateWindowsSessionBusy(message) {
      Label(MachineScreensCopy.privateWindowsSessionBusy, systemImage: "info.circle")
        .font(.subheadline)
        .foregroundStyle(ADEColor.textSecondary)
        .fixedSize(horizontal: false, vertical: true)
    } else {
      ADEFlatInlineNotice(message: message, tint: ADEColor.danger, retry: retry)
    }
  }
}

/// Shared between the machine page and the screen picker.
struct MachineScreenHint: View {
  let title: String
  let detail: String
  let loading: Bool
  var actionTitle: String? = nil
  var actionBusy = false
  var actionStatus: String? = nil
  var action: (() -> Void)? = nil
  let refresh: () -> Void

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      HStack(alignment: .center, spacing: 12) {
        VStack(alignment: .leading, spacing: 5) {
          Text(title).font(.headline).foregroundStyle(ADEColor.textPrimary)
          Text(detail)
            .font(.subheadline)
            .foregroundStyle(ADEColor.textSecondary)
            .fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        Button(action: refresh) {
          Group {
            if loading { ProgressView() }
            else { Image(systemName: "arrow.clockwise").font(.body.weight(.semibold)) }
          }
          .frame(width: 44, height: 44)
          .background(ADEColor.accent.opacity(0.10), in: Circle())
        }
        .buttonStyle(.plain)
        .foregroundStyle(ADEColor.accentText)
        .accessibilityLabel("Refresh screen access")
        .disabled(loading || actionBusy)
      }

      if let actionTitle, let action {
        VStack(alignment: .leading, spacing: 8) {
          Button(action: action) {
            HStack(spacing: 6) {
              if actionBusy {
                ProgressView().controlSize(.small)
              } else {
                Image(systemName: "gearshape")
              }
              Text(actionTitle)
            }
          }
          .buttonStyle(ADEKitButtonStyle(tone: .accent, adaptive: true))
          .disabled(actionBusy || loading)

          if let actionStatus {
            HStack(spacing: 6) {
              ProgressView().controlSize(.mini)
              Text(actionStatus)
                .font(.caption)
                .foregroundStyle(ADEColor.textSecondary)
                .fixedSize(horizontal: false, vertical: true)
            }
          }
        }
      }
    }
    .padding(16)
    .background(ADEColor.surfaceBackground, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
  }
}

struct MachineOpenScreenButton: View {
  let title: String
  var symbol = "display"
  var detail: String?
  var busy = false
  let action: () -> Void

  var body: some View {
    let shape = RoundedRectangle(cornerRadius: 21, style: .continuous)
    Button(action: action) {
      VStack(alignment: .leading, spacing: 18) {
        HStack {
          Image(systemName: symbol)
            .font(.system(size: 32, weight: .medium))
          Spacer()
          Group {
            if busy { ProgressView().tint(.white) }
            else { Image(systemName: "arrow.up.right").font(.title3.weight(.semibold)) }
          }
          .frame(width: 40, height: 40)
          .background(.white.opacity(0.19), in: Circle())
        }
        .accessibilityHidden(true)
        VStack(alignment: .leading, spacing: 4) {
          Text(busy ? "Opening screen…" : title)
            .font(.title2.bold())
          if let detail, !busy {
            Text(detail).font(.subheadline).foregroundStyle(.white.opacity(0.93))
          }
        }
        .fixedSize(horizontal: false, vertical: true)
        .multilineTextAlignment(.leading)
      }
      .foregroundStyle(.white)
      .padding(20)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(
        LinearGradient(colors: [ADEColor.accent, ADEColor.accent.mix(with: .black, by: 0.32)],
                       startPoint: .topTrailing, endPoint: .bottomLeading),
        in: shape
      )
      .contentShape(shape)
    }
    .buttonStyle(ADEPressableCardStyle())
    .disabled(busy)
  }
}

/// Clear, readable row for a disabled, setup-needed, or blocked screen state:
/// title + one concise plain-English line + a trailing Setup / How to fix cue
/// opening the remedy sheet.
struct MachineBlockedScreenRow: View {
  let machine: SettingsMachine
  let symbol: String
  let title: String
  let line: String
  let actionLabel: String
  let accentAction: Bool
  let onAction: () -> Void

  var body: some View {
    Button(action: onAction) {
      HStack(spacing: 10) {
        MachineChoiceLabel(
          machine: machine,
          symbol: symbol,
          title: title,
          detail: line,
          chevron: false
        )
        Group {
          if accentAction {
            Text(actionLabel)
              .font(.subheadline.weight(.semibold))
              .foregroundStyle(ADEColor.accentText)
              .padding(.horizontal, 12)
              .frame(minHeight: 34)
              .background(ADEColor.accent.opacity(0.14), in: Capsule(style: .continuous))
              .frame(minHeight: 44)
          } else {
            HStack(spacing: 4) {
              Text(actionLabel)
                .font(.footnote.weight(.medium))
              Image(systemName: "info.circle")
                .font(.subheadline)
            }
            .foregroundStyle(ADEColor.textSecondary)
            .frame(minHeight: 44)
          }
        }
        .fixedSize()
      }
      .padding(14)
      .background(ADEColor.accent.opacity(0.07), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
      .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(ADEColor.accent.opacity(0.16)))
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityElement(children: .combine)
    .accessibilityLabel("\(title), \(line). \(actionLabel)")
  }
}

struct MachineChoiceDivider: View {
  @ScaledMetric(relativeTo: .body) private var iconSize: CGFloat = 38
  var body: some View { Divider().padding(.leading, min(iconSize, 54) + machineChoiceSpacing) }
}

#if DEBUG
/// Sample screen states for DEBUG previews using the real production
/// `MachineScreensSection` view.
enum MachineScreensPreviewScenario: Equatable {
  case macReady
  case macSharingOff
  case macPermissionsMissing
  case macWithOpenSession
  case windowsRemoteDesktopBlocked
  case windowsSetupRequired
  case windowsReady
  case linuxNeedsSetup
  case linuxReady

  static func defaultFor(_ machine: SettingsMachine) -> MachineScreensPreviewScenario {
    switch machine.platform {
    case .windows:
      return .windowsReady
    case .linux:
      return .linuxNeedsSetup
    case .mac, .unknown:
      return .macReady
    }
  }

  func fixture(for machine: SettingsMachine) -> (options: MachineDisplayOptions, targets: MachineDisplayTargets?) {
    switch self {
    case .macReady:
      let desktop = machine.symbol == "desktopcomputer"
      return (
        options: .init(
          platform: "darwin", sessions: [], maxSessions: 2, idleTimeoutMs: 900_000,
          private: .init(supported: true, reason: nil, enabled: nil, control: nil, setupRequired: false, fitSupported: true, targets: nil),
          physical: .init(supported: true, reason: nil, enabled: true, control: true, setupRequired: false, fitSupported: nil, targets: ["display", "window"])
        ),
        targets: .init(
          displays: [
            .init(id: 1, width: desktop ? 5120 : 1728, height: desktop ? 1440 : 1117,
                  name: desktop ? "Ultrawide" : "Built-in Display", primary: true),
            .init(id: 2, width: 2560, height: 1440, name: "Studio Display", primary: false)
          ],
          windows: [
            .init(id: 10, appName: "Safari", title: "Dashboard"),
            .init(id: 11, appName: "Terminal", title: "zsh — DAEX")
          ]
        )
      )
    case .macSharingOff:
      return (
        options: .init(
          platform: "darwin", sessions: [], maxSessions: 2, idleTimeoutMs: 900_000,
          private: .init(supported: true, reason: nil, enabled: nil, control: nil, setupRequired: false, fitSupported: true, targets: nil),
          physical: .init(supported: true, reason: "Off. Turn it on at the computer: daex machines share-screen on", enabled: false, control: false, setupRequired: false, fitSupported: nil, targets: ["display", "window"])
        ),
        targets: nil
      )
    case .macPermissionsMissing:
      return (
        options: .init(
          platform: "darwin", sessions: [], maxSessions: 2, idleTimeoutMs: 900_000,
          private: .init(supported: true, reason: "Allow Screen Recording and Accessibility for DAEX on this Mac first.", enabled: nil, control: nil, setupRequired: true, fitSupported: true, targets: nil),
          physical: .init(
            supported: true,
            reason: "Allow Screen Recording for DAEX in System Settings on that Mac.",
            enabled: true,
            control: true,
            setupRequired: true,
            fitSupported: nil,
            targets: ["display", "window"],
            missingPermissions: ["screenRecording"],
            canRequestPermissions: true
          )
        ),
        targets: nil
      )
    case .macWithOpenSession:
      return (
        options: .init(
          platform: "darwin",
          sessions: [
            .init(sessionId: "mdesk-sample1", kind: "private", label: "\(machine.title) display", state: "running", platform: "darwin", display: .init(width: 1440, height: 960), viewOnly: false, locked: false)
          ],
          maxSessions: 2, idleTimeoutMs: 900_000,
          private: .init(supported: true, reason: nil, enabled: nil, control: nil, setupRequired: false, fitSupported: true, targets: nil),
          physical: .init(supported: true, reason: nil, enabled: true, control: false, setupRequired: false, fitSupported: nil, targets: ["display", "window"])
        ),
        targets: .init(
          displays: [.init(id: 1, width: 1728, height: 1117, name: "Built-in Display", primary: true)],
          windows: [.init(id: 10, appName: "Safari", title: "Dashboard")]
        )
      )
    case .windowsRemoteDesktopBlocked:
      return (
        options: .init(
          platform: "win32", sessions: [], maxSessions: 1, idleTimeoutMs: 900_000,
          private: .init(
            supported: true,
            reason: "\(Brand.name) is running in a Remote Desktop or other session, not on this PC's console, so it cannot start a private screen.",
            enabled: nil, control: nil, setupRequired: false, fitSupported: false, targets: nil
          ),
          physical: .init(supported: true, reason: "Sign in at this PC’s console.", enabled: false, control: false, setupRequired: false, fitSupported: nil, targets: ["display"])
        ),
        targets: nil
      )
    case .windowsSetupRequired:
      return (
        options: .init(
          platform: "win32", sessions: [], maxSessions: 1, idleTimeoutMs: 900_000,
          private: .init(supported: true, reason: "Private screens are not set up on this PC yet.", enabled: nil, control: nil, setupRequired: true, fitSupported: false, targets: nil),
          physical: .init(supported: false, reason: nil, enabled: false, control: false, setupRequired: false, fitSupported: nil, targets: [])
        ),
        targets: nil
      )
    case .windowsReady:
      return (
        options: .init(
          platform: "win32", sessions: [], maxSessions: 1, idleTimeoutMs: 900_000,
          private: .init(supported: true, reason: nil, enabled: nil, control: nil, setupRequired: false, fitSupported: true, targets: nil),
          physical: .init(supported: true, reason: nil, enabled: true, control: true, setupRequired: false, fitSupported: nil, targets: ["display"])
        ),
        targets: .init(
          displays: [.init(id: 1, width: 2560, height: 1440, name: "Main Display", primary: true)],
          windows: []
        )
      )
    case .linuxNeedsSetup:
      return (
        options: .init(
          platform: "linux", sessions: [], maxSessions: 2, idleTimeoutMs: 900_000,
          private: .init(supported: true, reason: nil, enabled: nil, control: nil, setupRequired: true, fitSupported: true, targets: nil),
          physical: .init(supported: false, reason: nil, enabled: false, control: false, setupRequired: false, fitSupported: nil, targets: [])
        ),
        targets: nil
      )
    case .linuxReady:
      return (
        options: .init(
          platform: "linux", sessions: [], maxSessions: 2, idleTimeoutMs: 900_000,
          private: .init(supported: true, reason: nil, enabled: nil, control: nil, setupRequired: false, fitSupported: true, targets: nil),
          physical: .init(supported: false, reason: nil, enabled: false, control: false, setupRequired: false, fitSupported: nil, targets: [])
        ),
        targets: nil
      )
    }
  }
}
#endif
