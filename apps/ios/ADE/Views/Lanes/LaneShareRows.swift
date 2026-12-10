import SwiftUI
import UIKit

// The Share sheet's rows (`LaneShareSheet.swift`): the role menu, a request
// to answer, the monogram, a person's row, the access picker, the risk line
// and the More options link. Shared with Settings › Sharing.

/// The role as a word and a chevron, with each role's one-line meaning in the menu.
struct LaneShareRoleMenu: View {
  let role: LaneShareRole?
  /// Rights set by hand in More options.
  var custom = false
  var disabled = false
  let onPick: (LaneShareRole) -> Void

  var body: some View {
    ADEMenu {
      ForEach(LaneShareRole.allCases) { option in
        Button {
          onPick(option)
        } label: {
          if option == role {
            Label { Text(option.title); Text(option.hint) } icon: { Image(systemName: "checkmark") }
          } else {
            Text(option.title)
            Text(option.hint)
          }
        }
      }
    } label: {
      HStack(spacing: 4) {
        Text(role?.title ?? "Custom")
        Image(systemName: "chevron.down")
          .font(.system(size: 10, weight: .semibold))
      }
      .font(.system(size: 14, weight: .medium))
      .foregroundStyle(ADEColor.textPrimary)
      .padding(.horizontal, 10)
      .frame(minHeight: 32)
      .background(Capsule().fill(ADEColor.textPrimary.opacity(0.06)))
      .contentShape(Capsule())
    }
    .disabled(disabled)
    .accessibilityLabel("Access: \(role?.title ?? "Custom")")
  }
}

/// Someone asking: who, what they ask for, their note, and the answer.
struct LaneShareRequestRow: View {
  let request: LaneShareRequest
  /// Which lane and computer, where the list spans lanes (Settings › Sharing).
  var context: String? = nil
  let busy: Bool
  let disabled: Bool
  let onApprove: (LaneShareRole?) -> Void
  let onDeny: () -> Void
  @State private var role: LaneShareRole

  init(
    request: LaneShareRequest,
    context: String? = nil,
    busy: Bool,
    disabled: Bool,
    onApprove: @escaping (LaneShareRole?) -> Void,
    onDeny: @escaping () -> Void
  ) {
    self.request = request
    self.context = context
    self.busy = busy
    self.disabled = disabled
    self.onApprove = onApprove
    self.onDeny = onDeny
    _role = State(initialValue: LaneShareRole(preset: request.wantedPreset) ?? .feedback)
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack(alignment: .top, spacing: 12) {
        LaneShareMonogramView(name: request.who, seed: request.monogramSeed)
        VStack(alignment: .leading, spacing: 2) {
          Text(request.who)
            .font(.system(size: 15, weight: .medium))
            .foregroundStyle(ADEColor.textPrimary)
            .lineLimit(1)
          if let handle = request.handle {
            Text(handle)
              .font(.system(size: 12.5))
              .foregroundStyle(ADEColor.textSecondary)
              .lineLimit(1)
              .truncationMode(.middle)
          }
          Text(request.ask)
            .font(.system(size: 12.5))
            .foregroundStyle(ADEColor.textSecondary)
          if let context {
            // Not a Label: in a List its icon takes the row's icon column.
            HStack(spacing: 4) {
              Image(systemName: "arrow.triangle.branch")
                .font(.system(size: 11, weight: .medium))
                .accessibilityHidden(true)
              Text(context)
                .lineLimit(1)
                .truncationMode(.middle)
            }
            .font(.system(size: 12.5))
            .foregroundStyle(ADEColor.textSecondary)
          }
          if offeredRole == .collaborate {
            Text("Collaborate can send messages to this lane's agents and start chats.")
              .font(.system(size: 12.5))
              .foregroundStyle(ADEColor.warning)
              .fixedSize(horizontal: false, vertical: true)
          }
          if let note = request.note?.trimmingCharacters(in: .whitespacesAndNewlines), !note.isEmpty {
            Text("“\(note)”")
              .font(.system(size: 13.5))
              .foregroundStyle(ADEColor.textPrimary.opacity(0.85))
              .fixedSize(horizontal: false, vertical: true)
              .padding(.top, 4)
          }
        }
        Spacer(minLength: 0)
      }
      .accessibilityElement(children: .combine)
      HStack(spacing: 8) {
        Spacer(minLength: 0)
        Button("Deny", action: onDeny)
          .buttonStyle(ADEKitButtonStyle())
        if request.kind == "join" {
          LaneShareRoleMenu(role: role) { role = $0 }
          Button {
            onApprove(role)
          } label: {
            if busy { ProgressView().controlSize(.small).tint(.white) } else { Text("Let in") }
          }
          .buttonStyle(ADEKitButtonStyle(prominent: true))
          .accessibilityLabel("Let \(request.who) in as \(role.title)")
        } else {
          Button {
            onApprove(nil)
          } label: {
            if busy { ProgressView().controlSize(.small).tint(.white) } else { Text(approveTitle) }
          }
          .buttonStyle(ADEKitButtonStyle(prominent: true))
        }
      }
      .disabled(disabled)
    }
    .padding(.vertical, 2)
  }

  /// The role approving would give: the one picked for a join, the asked one for an upgrade.
  private var offeredRole: LaneShareRole? {
    switch request.kind {
    case "join": return role
    case "upgrade": return LaneShareRole(preset: request.wantedPreset)
    default: return nil
    }
  }

  /// An upgrade names what it gives; a wake says what happens.
  private var approveTitle: String {
    if request.kind == "wake" { return "Wake it" }
    if let wanted = LaneShareRole(preset: request.wantedPreset) { return "Give \(wanted.title)" }
    return "Allow"
  }
}

/// A person's initials on a hue drawn from who they are (the computer draws
/// the same one). A ring when they are here now; a dashed outline while an
/// invite waits.
struct LaneShareMonogramView: View {
  @Environment(\.colorScheme) private var colorScheme
  let name: String
  let seed: String
  var size: CGFloat = 32
  var here = false
  var pending = false

  var body: some View {
    let mono = LaneShareMonogram(name: name, seed: seed)
    let dark = colorScheme == .dark
    ZStack {
      if pending {
        Circle()
          .strokeBorder(ADEColor.textMuted.opacity(0.7), style: StrokeStyle(lineWidth: 1, dash: [3, 2]))
      } else {
        Circle().fill(Color(hue: mono.hue, saturation: dark ? 0.45 : 0.22, brightness: dark ? 0.42 : 0.94))
      }
      Text(mono.initials)
        .font(.system(size: size * 0.38, weight: .semibold))
        .foregroundStyle(pending ? ADEColor.textSecondary : Color(hue: mono.hue, saturation: dark ? 0.18 : 0.7, brightness: dark ? 0.96 : 0.42))
    }
    .frame(width: size, height: size)
    .overlay {
      if here {
        Circle().strokeBorder(ADEColor.success, lineWidth: 2).padding(-3.5)
      }
    }
    .accessibilityHidden(true)
  }
}

struct LaneSharePersonRoute: Hashable {
  let grantId: String
}

// MARK: - Rows and lines

/// One person with access: the address, then state, access level, end date
/// and messages left today on one quiet line.
struct LaneSharePersonRow: View {
  let entry: LaneShareGivenEntry
  let access: String
  /// Stopped on the machine; the account directory has not recorded it yet.
  var revokePending = false

  var body: some View {
    HStack(spacing: 12) {
      LaneShareMonogramView(
        name: entry.displayName,
        seed: entry.monogramSeed,
        here: entry.isHereNow,
        pending: entry.state == "pending"
      )
      VStack(alignment: .leading, spacing: 1) {
        Text(entry.displayName)
          .font(.system(size: 15, weight: .medium))
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(1)
        if let handle = entry.displayHandle {
          Text(handle)
            .font(.system(size: 12.5))
            .foregroundStyle(ADEColor.textSecondary)
            .lineLimit(1)
            .truncationMode(.middle)
        }
        Text(statusLine)
          .font(.system(size: 12.5))
          .foregroundStyle(statusTone)
          .lineLimit(1)
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      Text(access)
        .font(.system(size: 13.5, weight: .medium))
        .foregroundStyle(ADEColor.textSecondary)
        .fixedSize()
    }
    .accessibilityElement(children: .combine)
  }

  /// Presence ("Here now", "Last seen 3 h ago", an invite's time left), and who made it when an agent did.
  private var statusLine: String {
    if revokePending { return "Removed here. Remove again to finish." }
    var parts: [String] = []
    // The lane's own state (deleted, paused) and missing rights come before presence or an invite's time.
    let label = entry.stateLabel()
    if entry.laneState == "missing" || (entry.laneState == "archived" && entry.isLive) || entry.needsRights {
      parts.append(label.text)
    } else if entry.isHereNow {
      parts.append("Here now")
    } else if entry.state == "pending", let expires = entry.inviteExpiresAt {
      let hours = max(1, Int(((expires / 1000) - Date().timeIntervalSince1970) / 3600))
      parts.append(entry.inviteExpired() ? "Invite expired" : "Invited, \(hours) h left to accept")
    } else if let seen = entry.lastSeenAt {
      parts.append("Last seen \(Date(timeIntervalSince1970: seen / 1000).formatted(.relative(presentation: .named)))")
    } else {
      parts.append(label.text)
    }
    // The end date and messages left are on the person's page; the row stays one line.
    if entry.createdBy == "agent" { parts.append("Made by an agent") }
    return parts.joined(separator: ", ")
  }

  private var statusTone: Color {
    if revokePending { return ADEColor.warning }
    return entry.isHereNow ? ADEColor.success : ADEColor.textSecondary
  }
}

extension LaneShareTone {
  var kitTone: ADEKitTone {
    switch self {
    case .neutral: return .neutral
    case .ok: return .ok
    case .warn: return .warn
    case .crit: return .crit
    }
  }
}

/// View, Feedback, Collaborate (the computer's roles). Rights that match
/// none, or an older Comment share, show as a fourth, current choice.
struct LaneShareAccessPicker: View {
  @Binding var rights: LaneShareRights
  var disabled = false

  private var options: [(value: String, title: String)] {
    var list = LaneShareRole.allCases.map { (value: $0.preset.rawValue, title: $0.title) }
    let current = rights.matchingPreset
    if LaneShareRole(preset: current?.rawValue) == nil {
      list.append((value: current?.rawValue ?? "custom", title: current?.title ?? "Custom"))
    }
    return list
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      Text("Access")
        .font(.system(size: 12.5, weight: .medium))
        .foregroundStyle(ADEColor.textSecondary)
      ADEKitSegmented(
        selection: Binding(
          get: { rights.matchingPreset?.rawValue ?? "custom" },
          set: { value in
            guard let preset = LaneSharePreset(rawValue: value) else { return }
            rights = rights.withPreset(preset)
          }
        ),
        options: options
      )
      .disabled(disabled)
      .accessibilityLabel("Access level")
      if rights.matchingPreset == nil {
        Text("Custom access, set in More options. Pick a level to start over from it.")
          .font(.system(size: 12.5))
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
      }
    }
  }
}

/// The risk of a rights object as one line: a dot, the level, and what it means.
struct LaneShareRiskLine: View {
  let rights: LaneShareRights

  var body: some View {
    let risk = rights.risk
    let tone: ADEKitTone = risk.level == .high ? .crit : risk.level == .medium ? .warn : .ok
    HStack(alignment: .firstTextBaseline, spacing: 8) {
      Circle()
        .fill(tone.color)
        .frame(width: 7, height: 7)
        .alignmentGuide(.firstTextBaseline) { $0[.bottom] - 1 }
        .accessibilityHidden(true)
      let title = Text(risk.level.title).font(.system(size: 13, weight: .semibold)).foregroundColor(tone.color)
      let detail = Text(rights.riskDetail).font(.system(size: 13)).foregroundColor(ADEColor.textSecondary)
      Text("\(title)  \(detail)")
        .fixedSize(horizontal: false, vertical: true)
    }
    .accessibilityElement(children: .combine)
  }
}

/// "More options", with what is set there today.
struct LaneShareMoreOptionsLink: View {
  @Binding var rights: LaneShareRights
  let cliTyping: LaneShareCliTyping?
  var disabled = false

  var body: some View {
    NavigationLink {
      LaneShareRightsEditor(rights: $rights, cliTyping: cliTyping, disabled: disabled)
    } label: {
      VStack(alignment: .leading, spacing: 2) {
        Text("More options")
          .font(.system(size: 15))
          .foregroundStyle(ADEColor.textPrimary)
        Text(summary)
          .font(.system(size: 12.5))
          .foregroundStyle(ADEColor.textSecondary)
          .lineLimit(2)
      }
    }
  }

  private var summary: String {
    [
      laneShareEndText(rights.limits.endsAt),
      rights.privacy.hideMachines ? "machines hidden" : nil,
      rights.privacy.hideModels ? "models hidden" : nil,
      "every right",
    ].compactMap { $0 }.joined(separator: ", ")
  }
}

/// The toast after a request is answered. A wake the cloud refused (credits,
/// the awake limit) is said as such: the request is answered, the computer stays asleep.
func laneShareDecisionToast(_ request: LaneShareRequest, approve: Bool, wake: String?) -> ADEToastMessage {
  guard approve else {
    return ADEToastMessage(text: "Denied", kind: .info, detail: "\(request.who) can ask again tomorrow.")
  }
  guard request.kind == "wake" else { return ADEToastMessage(text: "\(request.who) is in", kind: .success) }
  switch wake {
  case "refused":
    return ADEToastMessage(text: "The computer didn’t wake", kind: .failure, detail: "\(Brand.name) Cloud refused the wake (credits or the awake limit).")
  case "awake":
    return ADEToastMessage(text: "It’s already awake", kind: .info)
  case "not_cloud":
    return ADEToastMessage(text: "Not a cloud computer", kind: .info, detail: "Turn it on yourself; \(request.who) gets in when it’s back.")
  default:
    return ADEToastMessage(text: "Waking it for \(request.who)", kind: .success)
  }
}
