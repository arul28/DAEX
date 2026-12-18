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

  static func idleMinutes(_ options: MachineDisplayOptions) -> Int {
    max(1, options.idleTimeoutMs / 60_000)
  }

  static func sessionDisplayTitle(_ session: MachineDisplaySession, platform: SettingsMachinePlatform) -> String {
    let raw = session.label.trimmingCharacters(in: .whitespacesAndNewlines)
    if raw.isEmpty || raw.localizedCaseInsensitiveContains("private desktop") {
      if session.kind == "physical" { return "Shared screen" }
      switch platform {
      case .mac: return "Extra display"
      case .windows: return "Windows desktop"
      case .linux: return "Virtual display"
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
      case .linux, .unknown: parts.append("Temporary display")
      }
    }
    return parts.isEmpty ? nil : parts.joined(separator: " · ")
  }

  /// Concise 1-line status + action label + remedy sheet for a Mac's real screens
  /// when they cannot be listed yet (sharing off, permission missing, locked).
  static func physicalStatus(
    _ physical: MachineDisplayOptions.Availability,
    machineName: String
  ) -> (line: String, actionLabel: String, accentAction: Bool, remedy: MachineScreensRemedy) {
    let reason = physical.reason?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let lower = reason.lowercased()

    if physical.enabled == false {
      return (
        line: "Off on this Mac — turn on there to view or control",
        actionLabel: "Set up",
        accentAction: true,
        remedy: MachineScreensRemedy(
          title: "Share \(machineName)’s screens",
          summary: "For privacy, sharing your Mac’s real screens is always turned on at the Mac with Touch ID or your password. You can stop sharing from the Mac at any time.",
          steps: [
            "Open Terminal on \(machineName) and run one of the commands below.",
            "Approve the Touch ID or password prompt on your Mac.",
            "Come back here and tap Refresh."
          ],
          commands: [
            .init(label: "View and control", command: "daex machines share-screen on --control"),
            .init(label: "View only", command: "daex machines share-screen on")
          ]
        )
      )
    }

    if physical.setupRequired == true || lower.contains("screen recording") {
      return (
        line: "Needs Screen Recording permission on this Mac",
        actionLabel: "How to fix",
        accentAction: true,
        remedy: MachineScreensRemedy(
          title: "Allow Screen Recording",
          summary: "macOS requires Screen Recording permission before \(Brand.name) can show \(machineName)’s screens.",
          steps: [
            "On \(machineName), open System Settings → Privacy & Security → Screen & System Audio Recording.",
            "Turn on \(Brand.name).",
            "To click and type too, turn on \(Brand.name) under Privacy & Security → Accessibility.",
            "Come back here and tap Refresh."
          ]
        )
      )
    }

    if lower.contains("locked") {
      return (
        line: "This Mac is locked — unlock it there first",
        actionLabel: "How to fix",
        accentAction: false,
        remedy: MachineScreensRemedy(
          title: "Unlock \(machineName)",
          summary: "\(machineName) is locked right now, so its screen cannot be viewed or controlled.",
          steps: [
            "Unlock \(machineName) at the keyboard or with Touch ID.",
            "Come back here and tap Refresh."
          ]
        )
      )
    }

    let short = shorten(reason, fallback: "Screens aren’t available on this Mac right now")
    return (
      line: short,
      actionLabel: "How to fix",
      accentAction: false,
      remedy: MachineScreensRemedy(
        title: "Screens unavailable",
        summary: reason.isEmpty ? "This Mac isn’t sharing its screens right now." : reason,
        steps: ["Check \(Brand.name) on \(machineName), then tap Refresh."]
      )
    )
  }

  static func physicalControlRemedy(machineName: String, reason: String) -> MachineScreensRemedy {
    let lower = reason.lowercased()
    if lower.contains("accessibility") {
      return MachineScreensRemedy(
        title: "Allow control on \(machineName)",
        summary: "You can watch \(machineName)’s screens now. To click and type, allow Accessibility in macOS settings.",
        steps: [
          "On \(machineName), open System Settings → Privacy & Security → Accessibility.",
          "Turn on \(Brand.name).",
          "Come back here and tap Refresh."
        ]
      )
    }
    return MachineScreensRemedy(
      title: "Allow control on \(machineName)",
      summary: "Screen sharing on \(machineName) is currently set to view only. Turn on control at the Mac with Touch ID or your password.",
      steps: [
        "Run this command in Terminal on \(machineName):",
        "Approve the Touch ID or password prompt on your Mac, then tap Refresh."
      ],
      commands: [
        .init(label: "View and control", command: "daex machines share-screen on --control")
      ]
    )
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
      if lower.contains("remote desktop") || lower.contains("console") {
        return (
          line: "Open \(Brand.name) on this PC",
          actionLabel: "How to fix",
          accentAction: false,
          remedy: MachineScreensRemedy(
            title: "Open \(Brand.name) locally",
            summary: "\(Brand.name) is running in Remote Desktop or another Windows session. To start a separate desktop for your phone, \(Brand.name) needs to run on the PC’s own screen.",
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
      if lower.contains("another lane") || lower.contains("using") || lower.contains("busy") {
        return (
          line: "Another session is already using this PC’s desktop",
          actionLabel: "Details",
          accentAction: false,
          remedy: MachineScreensRemedy(
            title: "Windows desktop is busy",
            summary: "Windows can run one separate desktop session at a time on \(machineName). Stop the other running session first, then tap Refresh."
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

/// Primary single-entry button on the computer page ("Open screen"), matching
/// `SettingsMachinePrimaryButton` with an inline spinner while starting.
struct MachineOpenScreenButton: View {
  let title: String
  var symbol = "display"
  var detail: String?
  var busy = false
  let action: () -> Void

  var body: some View {
    let shape = RoundedRectangle(cornerRadius: 14, style: .continuous)
    Button(action: action) {
      HStack(spacing: 12) {
        Group {
          if busy {
            ProgressView()
              .tint(.white)
          } else {
            Image(systemName: symbol)
              .font(.body.weight(.semibold))
          }
        }
        .frame(width: 32, height: 32)
        .background(Color.white.opacity(0.2), in: Circle())
        .accessibilityHidden(true)
        VStack(alignment: .leading, spacing: 1) {
          Text(busy ? "Opening screen…" : title)
            .font(.body.weight(.semibold))
          if let detail, !busy {
            Text(detail)
              .font(.caption)
              .foregroundStyle(Color.white.opacity(0.86))
          }
        }
        .lineLimit(2)
        .multilineTextAlignment(.leading)
        Spacer(minLength: 0)
      }
      .foregroundStyle(Color.white)
      .padding(.horizontal, 11)
      .padding(.vertical, 8)
      .frame(maxWidth: .infinity, minHeight: SettingsMachinePrimaryButton.minHeight, alignment: .leading)
      .background(ADEColor.accent, in: shape)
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
      return .windowsRemoteDesktopBlocked
    case .linux:
      return .linuxNeedsSetup
    case .mac, .unknown:
      if machine.title.localizedCaseInsensitiveContains("Studio") { return .macSharingOff }
      return .macReady
    }
  }

  func fixture(for machine: SettingsMachine) -> (options: MachineDisplayOptions, targets: MachineDisplayTargets?) {
    switch self {
    case .macReady:
      return (
        options: .init(
          platform: "darwin", sessions: [], maxSessions: 2, idleTimeoutMs: 900_000,
          private: .init(supported: true, reason: nil, enabled: nil, control: nil, setupRequired: false, fitSupported: true, targets: nil),
          physical: .init(supported: true, reason: nil, enabled: true, control: true, setupRequired: false, fitSupported: nil, targets: ["display", "window"])
        ),
        targets: .init(
          displays: [
            .init(id: 1, width: 1728, height: 1117, name: "Built-in Display", primary: true),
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
          physical: .init(supported: true, reason: "Allow Screen Recording for DAEX in System Settings on that Mac.", enabled: true, control: true, setupRequired: true, fitSupported: nil, targets: ["display", "window"])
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
          physical: .init(supported: false, reason: "Sharing a computer's own screen works only on a Mac for now.", enabled: false, control: false, setupRequired: false, fitSupported: nil, targets: [])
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
          physical: .init(supported: false, reason: nil, enabled: false, control: false, setupRequired: false, fitSupported: nil, targets: [])
        ),
        targets: nil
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
