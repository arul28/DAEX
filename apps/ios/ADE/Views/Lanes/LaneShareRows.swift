import SwiftUI
import UIKit

// The Share sheet's rows (`LaneShareSheet.swift`) and the pieces every lane
// sharing screen shares: the role language (glyph, hue, ink), the spring role
// selector, the role menu and pill, the monogram with its live ring, a request
// to answer, a person's row, the access picker, the risk line and the More
// options link. Shared with Settings › Sharing and the guest's screens.
//
// One idea carries every surface: a role's hue is how much it trusts. View is
// quiet, Feedback wears the DAEX accent, Collaborate turns amber because it
// starts agent turns. The selector's thumb, the pills, the link sheet's glow
// and the guest's header all say the role in that same colour.

// MARK: - Role language

extension LaneShareRole {
  /// The role's glyph, wherever a role shows.
  var symbol: String {
    switch self {
    case .view: return "eye"
    case .feedback: return "bubble.left.and.text.bubble.right"
    case .collaborate: return "person.2"
    }
  }

  /// The role's hue, for fills, glows and the selector's thumb.
  var tint: Color {
    switch self {
    case .view: return ADEColor.textSecondary
    case .feedback: return ADEColor.accent
    case .collaborate: return ADEColor.warning
    }
  }

  /// The role's colour for small text (AA on light surfaces).
  var ink: Color {
    switch self {
    case .view: return ADEColor.textPrimary
    case .feedback: return ADEColor.accentText
    case .collaborate: return ADEColor.warningText
    }
  }

  /// The role a title names ("View", "Feedback", "Collaborate"), for rows that hold only a title.
  init?(title: String) {
    guard let match = LaneShareRole.allCases.first(where: { $0.title == title }) else { return nil }
    self = match
  }
}

/// The springs and haptics of lane sharing, so every surface moves alike.
enum LaneShareMotion {
  /// A choice settling: the role thumb, a tab.
  static var select: Animation { .spring(response: 0.30, dampingFraction: 0.78) }
  /// Something opening in place: a warning, a suggestion, a row.
  static var reveal: Animation { .spring(response: 0.32, dampingFraction: 0.82) }
  /// One state becoming another: Request access into Request sent.
  static var morph: Animation { .spring(response: 0.42, dampingFraction: 0.80) }

  /// The tick of a selection changing.
  @MainActor
  static func selectionHaptic() {
    #if !targetEnvironment(simulator)
    UISelectionFeedbackGenerator().selectionChanged()
    #endif
  }
}

/// A slow breath (opacity and scale) for a sign of life: someone here now, a
/// request waiting. Still with Reduce Motion, and while the app is not in front.
struct LaneShareBreathing: ViewModifier {
  var active = true
  var low: Double = 0.4
  var scale: CGFloat = 1
  var period: Double = 1.6
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.scenePhase) private var scenePhase

  @ViewBuilder
  func body(content: Content) -> some View {
    if active && ADEMotion.allowsAnimation(reduceMotion: reduceMotion, scenePhase: scenePhase) {
      let low = self.low
      let scale = self.scale
      let period = self.period
      content.phaseAnimator([false, true]) { view, exhaled in
        view
          .opacity(exhaled ? low : 1)
          .scaleEffect(exhaled ? scale : 1)
      } animation: { _ in .easeInOut(duration: period) }
    } else {
      content
    }
  }
}

extension View {
  /// Breathes while `active` (see `LaneShareBreathing`).
  func laneShareBreathing(_ active: Bool = true, low: Double = 0.4, scale: CGFloat = 1, period: Double = 1.6) -> some View {
    modifier(LaneShareBreathing(active: active, low: low, scale: scale, period: period))
  }
}

/// The kit's capsule button with a spring press: it gives a little under the
/// finger and settles back, so the primary actions feel physical.
struct LaneShareTactileButtonStyle: ButtonStyle {
  var prominent = false
  var tone: ADEKitTone = .neutral
  var wide = false
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  func makeBody(configuration: Configuration) -> some View {
    ADEKitButtonStyle(prominent: prominent, tone: tone, wide: wide)
      .makeBody(configuration: configuration)
      .scaleEffect(configuration.isPressed && !reduceMotion ? 0.97 : 1)
      .animation(reduceMotion ? nil : .spring(response: 0.24, dampingFraction: 0.68), value: configuration.isPressed)
  }
}

/// A count waiting on this person, in the accent with a breathing dot ("2 waiting").
struct LaneShareWaitingChip: View {
  let count: Int

  var body: some View {
    HStack(spacing: 6) {
      LaneSharePresenceDot(tone: .accent, size: 6)
      Text(count == 1 ? "1 waiting" : "\(count) waiting")
        .font(.system(size: 12, weight: .semibold))
        .monospacedDigit()
        .foregroundStyle(ADEColor.accentText)
    }
    .padding(.horizontal, 9)
    .padding(.vertical, 4)
    .background(Capsule().fill(ADEColor.accent.opacity(0.11)))
    .opacity(count > 0 ? 1 : 0)
    .accessibilityHidden(count == 0)
  }
}

/// A presence dot: emerald with a soft breathing halo while live, a quiet grey when not.
struct LaneSharePresenceDot: View {
  var live = true
  var tone: ADEKitTone? = nil
  var size: CGFloat = 7

  var body: some View {
    let color = tone?.color ?? (live ? ADEColor.success : ADEColor.textMuted.opacity(0.55))
    Circle()
      .fill(color)
      .frame(width: size, height: size)
      .background {
        if live {
          Circle()
            .fill(color.opacity(0.32))
            .frame(width: size * 2.4, height: size * 2.4)
            .laneShareBreathing(low: 0, scale: 0.5, period: 1.5)
        }
      }
      .accessibilityHidden(true)
  }
}

// MARK: - Role selector

/// View | Feedback | Collaborate as one tactile instrument: a quiet track, and
/// a raised thumb that springs between roles, carrying a whisper of the role's
/// hue. Each segment pairs the role's glyph with its name. Used by the Share
/// sheet, a person's screen, Settings › Sharing (default access) and the
/// guest's "ask for more" and move sheets.
struct LaneShareRolePicker: View {
  @Binding var selection: LaneShareRole?
  var roles: [LaneShareRole] = LaneShareRole.allCases
  var disabled = false
  var allowReselect = false
  @Namespace private var thumb
  @Environment(\.isEnabled) private var isEnabled
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    let enabled = isEnabled && !disabled
    HStack(spacing: 2) {
      ForEach(roles) { role in
        segment(role, enabled: enabled)
      }
    }
    .padding(3)
    .background(ADEKit.track, in: RoundedRectangle(cornerRadius: 13, style: .continuous))
    .opacity(enabled ? 1 : 0.5)
    .animation(reduceMotion ? .easeInOut(duration: 0.15) : LaneShareMotion.select, value: selection)
    .accessibilityElement(children: .contain)
    .accessibilityLabel("Access")
  }

  private func segment(_ role: LaneShareRole, enabled: Bool) -> some View {
    let selected = selection == role
    return Button {
      guard enabled, allowReselect || selection != role else { return }
      LaneShareMotion.selectionHaptic()
      selection = role
    } label: {
      HStack(spacing: 6) {
        Image(systemName: role.symbol)
          .font(.system(size: 12, weight: .semibold))
          .symbolRenderingMode(.hierarchical)
        Text(role.title)
          .font(.system(size: 13.5, weight: selected ? .semibold : .medium))
          .lineLimit(1)
          .minimumScaleFactor(0.8)
      }
      .foregroundStyle(selected ? role.ink : ADEColor.textSecondary)
      .padding(.horizontal, 6)
      .frame(maxWidth: .infinity, minHeight: 38)
      .background {
        if selected {
          LaneShareRoleThumb(role: role)
            .matchedGeometryEffect(id: "roleThumb", in: thumb)
        }
      }
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .disabled(!enabled)
    .accessibilityLabel(role.title)
    .accessibilityHint(role.hint)
    .accessibilityAddTraits(selected ? [.isSelected] : [])
  }
}

/// The selector's raised thumb: the card plane, a whisper of the role's hue,
/// a hairline in it and a soft lift.
private struct LaneShareRoleThumb: View {
  let role: LaneShareRole
  @Environment(\.colorScheme) private var scheme

  var body: some View {
    let shape = RoundedRectangle(cornerRadius: 10, style: .continuous)
    let dark = scheme == .dark
    let washed = role != .view
    shape
      .fill(ADEKit.surface)
      .overlay(shape.fill(role.tint.opacity(washed ? (dark ? 0.16 : 0.09) : 0)))
      .overlay(shape.strokeBorder(washed ? role.tint.opacity(dark ? 0.42 : 0.30) : ADEKit.edge, lineWidth: 0.75))
      .shadow(color: .black.opacity(dark ? 0.40 : 0.07), radius: 5, y: 2)
      .shadow(color: washed ? role.tint.opacity(dark ? 0.22 : 0.12) : .clear, radius: 8, y: 2)
  }
}

// MARK: - Role menu and pill

/// The role as a small tinted pill with its glyph and a chevron, each role's
/// one-line meaning in the menu.
struct LaneShareRoleMenu: View {
  let role: LaneShareRole?
  /// Rights set by hand in More options.
  var custom = false
  /// A smaller capsule, for a request row's answer.
  var compact = false
  var disabled = false
  let onPick: (LaneShareRole) -> Void

  var body: some View {
    ADEMenu {
      ForEach(LaneShareRole.allCases) { option in
        Button {
          LaneShareMotion.selectionHaptic()
          onPick(option)
        } label: {
          if option == role {
            Label { Text(option.title); Text(option.hint) } icon: { Image(systemName: "checkmark") }
          } else {
            Label { Text(option.title); Text(option.hint) } icon: { Image(systemName: option.symbol) }
          }
        }
      }
    } label: {
      HStack(spacing: 5) {
        if let role {
          Image(systemName: role.symbol)
            .font(.system(size: compact ? 10.5 : 11.5, weight: .semibold))
        }
        Text(role?.title ?? "Custom")
          .contentTransition(.interpolate)
        Image(systemName: "chevron.up.chevron.down")
          .font(.system(size: 9, weight: .bold))
          .opacity(0.7)
      }
      .font(.system(size: compact ? 13 : 14, weight: .semibold))
      .foregroundStyle(role?.ink ?? ADEColor.textPrimary)
      .padding(.horizontal, compact ? 10 : 12)
      .frame(minHeight: compact ? 32 : 34)
      .fixedSize()
      .background(Capsule().fill((role == nil || role == .view ? ADEColor.textPrimary : (role?.tint ?? ADEColor.textPrimary)).opacity(role == nil || role == .view ? 0.06 : 0.12)))
      .contentShape(Capsule())
      .animation(LaneShareMotion.select, value: role)
    }
    .disabled(disabled)
    .accessibilityLabel("Access: \(role?.title ?? "Custom")")
  }
}

/// A role as a small capsule in its own hue: quiet for View, the accent for
/// Feedback, amber for Collaborate. Any other title (Owner, Comment, Custom)
/// reads neutral, or amber when `emphasized`.
struct LaneShareRoleBadge: View {
  let title: String
  var emphasized = false
  var showsSymbol = false

  var body: some View {
    let role = LaneShareRole(title: title)
    let quiet = (role == nil || role == .view) && !emphasized
    let tint = role?.tint ?? ADEColor.warning
    let ink = role?.ink ?? ADEColor.warningText
    HStack(spacing: 4) {
      if showsSymbol, let role {
        Image(systemName: role.symbol)
          .font(.system(size: 9.5, weight: .bold))
      }
      Text(title)
    }
    .font(.system(size: 11.5, weight: .semibold))
    .foregroundStyle(quiet ? ADEColor.textSecondary : ink)
    .padding(.horizontal, 8)
    .padding(.vertical, 3.5)
    .background(Capsule().fill(quiet ? ADEColor.textPrimary.opacity(0.06) : tint.opacity(0.13)))
    .fixedSize()
    .accessibilityLabel(role == nil ? title : "\(title) access")
  }
}

// MARK: - Monogram

/// A person's initials on a hue drawn from who they are (the computer draws
/// the same one). A breathing emerald ring while they are here now; a dashed
/// outline while an invite waits; `ringed` adds a crisp edge for a hero avatar.
struct LaneShareMonogramView: View {
  @Environment(\.colorScheme) private var colorScheme
  let name: String
  let seed: String
  var size: CGFloat = 32
  var here = false
  var pending = false
  var ringed = false

  var body: some View {
    let mono = LaneShareMonogram(name: name, seed: seed)
    let dark = colorScheme == .dark
    ZStack {
      if pending {
        Circle()
          .strokeBorder(ADEColor.textMuted.opacity(0.7), style: StrokeStyle(lineWidth: 1, dash: [3, 2]))
      } else {
        Circle().fill(
          LinearGradient(
            colors: [
              Color(hue: mono.hue, saturation: dark ? 0.40 : 0.18, brightness: dark ? 0.48 : 0.97),
              Color(hue: mono.hue, saturation: dark ? 0.50 : 0.28, brightness: dark ? 0.36 : 0.90),
            ],
            startPoint: .top,
            endPoint: .bottom
          )
        )
      }
      Text(mono.initials)
        .font(.system(size: size * 0.38, weight: .semibold))
        .foregroundStyle(pending ? ADEColor.textSecondary : Color(hue: mono.hue, saturation: dark ? 0.18 : 0.7, brightness: dark ? 0.96 : 0.42))
    }
    .frame(width: size, height: size)
    .overlay {
      if ringed && !pending {
        Circle().strokeBorder(ADEColor.textPrimary.opacity(dark ? 0.16 : 0.08), lineWidth: 1)
      }
    }
    .overlay {
      if here {
        Circle()
          .strokeBorder(ADEColor.success, lineWidth: 2)
          .padding(-3.5)
          .laneShareBreathing(low: 0.35, scale: 1.07, period: 1.7)
      }
    }
    .accessibilityHidden(true)
  }
}

struct LaneSharePersonRoute: Hashable {
  let grantId: String
}

// MARK: - Requests

/// Someone asking, in clear typographic layers: their monogram, the name with
/// how long ago on the right, what they ask for, their note behind a hairline,
/// then the role to give, a quiet ✕ and Let in.
struct LaneShareRequestRow: View {
  let request: LaneShareRequest
  /// Which lane, where the list spans lanes (Settings › Sharing).
  var context: String? = nil
  let busy: Bool
  let disabled: Bool
  /// The lane's computer is not live: Let in waits for it ("Open on <machine>"); ✕ still works.
  var offlineMachineName: String? = nil
  /// The lane's computer is live, but belongs to another project ("Open <project>"); ✕ still works.
  var differentProjectName: String? = nil
  /// True when the request targets the repository's primary (main) checkout.
  var isPrimaryLane: Bool = false
  let onApprove: (LaneShareRole?) -> Void
  let onDeny: () -> Void
  @State private var role: LaneShareRole

  init(
    request: LaneShareRequest,
    context: String? = nil,
    busy: Bool,
    disabled: Bool,
    offlineMachineName: String? = nil,
    differentProjectName: String? = nil,
    isPrimaryLane: Bool = false,
    onApprove: @escaping (LaneShareRole?) -> Void,
    onDeny: @escaping () -> Void
  ) {
    self.request = request
    self.context = context
    self.busy = busy
    self.disabled = disabled
    self.offlineMachineName = offlineMachineName
    self.differentProjectName = differentProjectName
    self.isPrimaryLane = isPrimaryLane
    self.onApprove = onApprove
    self.onDeny = onDeny
    _role = State(initialValue: LaneShareRole(preset: request.wantedPreset) ?? .feedback)
  }

  var body: some View {
    HStack(alignment: .top, spacing: 12) {
      LaneShareMonogramView(name: request.participantLabel, seed: request.monogramSeed, size: 34, ringed: true)
      VStack(alignment: .leading, spacing: 8) {
        identity
        if let note = request.note?.trimmingCharacters(in: .whitespacesAndNewlines), !note.isEmpty {
          Text(note)
            .font(.system(size: 13.5))
            .foregroundStyle(ADEColor.textPrimary.opacity(0.85))
            .lineLimit(4)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.leading, 10)
            .overlay(alignment: .leading) {
              Capsule()
                .fill(ADEColor.textPrimary.opacity(0.16))
                .frame(width: 2)
            }
            .accessibilityLabel("Note: \(note)")
        }
        if offeredRole == .collaborate {
          HStack(alignment: .firstTextBaseline, spacing: 6) {
            Image(systemName: "bolt.fill")
              .font(.system(size: 10, weight: .bold))
              .foregroundStyle(ADEColor.warning)
              .accessibilityHidden(true)
            Text("Collaborate runs agent turns and starts chats.")
              .font(.system(size: 12.5))
              .foregroundStyle(ADEColor.warningText)
              .fixedSize(horizontal: false, vertical: true)
          }
          .transition(.opacity.combined(with: .move(edge: .top)))
          if isPrimaryLane {
            LaneShareMainCheckoutWarning()
              .transition(.opacity.combined(with: .move(edge: .top)))
          }
        }
        answer
      }
    }
    .padding(.vertical, 2)
    .animation(LaneShareMotion.reveal, value: role)
  }

  private var identity: some View {
    VStack(alignment: .leading, spacing: 2) {
      HStack(alignment: .firstTextBaseline, spacing: 8) {
        Text(request.participantLabel)
          .font(.system(size: 15, weight: .semibold))
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(1)
          .truncationMode(.middle)
        Spacer(minLength: 4)
        if let ago = laneShareShortAgo(request.createdAt) {
          Text(ago)
            .font(.system(size: 12, weight: .medium))
            .monospacedDigit()
            .foregroundStyle(ADEColor.textMuted)
        }
      }
      Text(askLine)
        .font(.system(size: 13))
        .foregroundStyle(ADEColor.textSecondary)
        .lineLimit(2)
        .truncationMode(.middle)
    }
    .accessibilityElement(children: .combine)
  }

  @ViewBuilder
  private var answer: some View {
    HStack(spacing: 8) {
      if StreamerMode.hidesAddress(request.who) {
        Text("Stop sharing your screen and turn off Streamer mode to verify this address.")
          .font(.footnote)
          .foregroundStyle(ADEColor.textSecondary)
        Spacer(minLength: 4)
        denyButton
      } else if let differentProjectName {
        Label(
          differentProjectName.isEmpty ? "Open project" : "Open \(differentProjectName)",
          systemImage: "folder"
        )
          .font(.system(size: 12.5, weight: .medium))
          .foregroundStyle(ADEColor.textMuted)
          .lineLimit(1)
        Spacer(minLength: 4)
        denyButton
      } else if let offlineMachineName {
        Label(
          offlineMachineName == "Computer offline" ? "Computer offline" : "Open on \(offlineMachineName)",
          systemImage: "moon.zzz"
        )
          .font(.system(size: 12.5, weight: .medium))
          .foregroundStyle(ADEColor.textMuted)
          .lineLimit(1)
        Spacer(minLength: 4)
        denyButton
      } else {
        if request.kind == "join" {
          LaneShareRoleMenu(role: role, compact: true, disabled: disabled) { role = $0 }
        }
        Spacer(minLength: 4)
        denyButton
        Button {
          onApprove(request.kind == "join" ? role : nil)
        } label: {
          HStack(spacing: 6) {
            if busy {
              ProgressView().controlSize(.small).tint(.white)
            }
            Text(approveTitle)
          }
          .padding(.horizontal, 4)
        }
        .buttonStyle(ADEKitButtonStyle(prominent: true))
        .fixedSize()
        .disabled(disabled)
        .accessibilityLabel(request.kind == "join" ? "Let \(request.participantLabel) in as \(role.title)" : approveTitle)
      }
    }
  }

  private var denyButton: some View {
    Button(action: onDeny) {
      Image(systemName: "xmark")
        .font(.system(size: 11, weight: .bold))
        .foregroundStyle(ADEColor.textSecondary)
        .frame(width: 32, height: 32)
        .background(Circle().fill(ADEColor.textPrimary.opacity(0.06)))
        .frame(width: 36, height: 36)
        .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .disabled(disabled)
    .accessibilityLabel("Deny \(request.participantLabel)")
  }

  /// "Asks to join", "Asks for Collaborate on checkout", "Asks to wake computer",
  /// naming the lane where the list spans lanes.
  private var askLine: String {
    let trimmed = context?.trimmingCharacters(in: .whitespacesAndNewlines)
    let lane = trimmed.flatMap { $0.isEmpty ? nil : $0 }
    switch request.kind {
    case "wake":
      return lane.map { "Asks to wake \($0)" } ?? "Asks to wake computer"
    case "upgrade":
      let wanted = LaneShareRole(preset: request.wantedPreset)?.title ?? "more access"
      return lane.map { "Asks for \(wanted) on \($0)" } ?? "Asks for \(wanted)"
    default:
      return lane.map { "Asks to join \($0)" } ?? "Asks to join"
    }
  }

  /// The role approving would give: the one picked for a join, the asked one for an upgrade.
  private var offeredRole: LaneShareRole? {
    switch request.kind {
    case "join": return role
    case "upgrade": return LaneShareRole(preset: request.wantedPreset)
    default: return nil
    }
  }

  /// A join lets them in; an upgrade names what it gives; a wake says what happens.
  private var approveTitle: String {
    switch request.kind {
    case "join": return "Let in"
    case "wake": return "Wake"
    default:
      if let wanted = LaneShareRole(preset: request.wantedPreset) { return "Grant \(wanted.title)" }
      return "Approve"
    }
  }
}

// MARK: - People

/// One person with access: their monogram (a breathing ring while here), the
/// name, one plain status ("Here now", "Invite open for 19 h", "Seen 3h ago")
/// and their role in its hue. The address shows only when there is no name.
struct LaneSharePersonRow: View {
  let entry: LaneShareGivenEntry
  let access: String
  /// Stopped on the machine; the account directory has not recorded it yet.
  var revokePending = false

  var body: some View {
    let live = entry.isHereNow && !revokePending
    HStack(spacing: 12) {
      LaneShareMonogramView(
        name: StreamerMode.participant(entry.displayName),
        seed: entry.monogramSeed,
        size: 34,
        here: live,
        pending: entry.state == "pending",
        ringed: true
      )
      VStack(alignment: .leading, spacing: 2) {
        Text(StreamerMode.participant(entry.displayName))
          .font(.system(size: 15, weight: .semibold))
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(1)
          .truncationMode(.middle)
        Text(statusLine)
          .font(.system(size: 12.5, weight: live ? .medium : .regular))
          .foregroundStyle(statusTone)
          .lineLimit(1)
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      LaneShareRoleBadge(title: access, emphasized: access == LaneShareRole.collaborate.title, showsSymbol: true)
    }
    .padding(.vertical, 2)
    .accessibilityElement(children: .combine)
  }

  /// Presence ("Here now", "Seen 3h ago", an invite's time left), and who made it when an agent did.
  private var statusLine: String {
    if revokePending { return "Removed locally. Tap to retry." }
    var status: String
    let label = entry.stateLabel()
    if entry.laneState == "missing" || (entry.laneState == "archived" && entry.isLive) || entry.needsRights {
      status = label.text
    } else if entry.isHereNow {
      status = "Here now"
    } else if entry.state == "pending", let expires = entry.inviteExpiresAt {
      let hours = max(1, Int(((expires / 1000) - Date().timeIntervalSince1970) / 3600))
      status = entry.inviteExpired() ? "Invite expired" : "Invite expires in \(hours)h"
    } else if entry.state == "pending" {
      status = "Invited"
    } else if let ago = laneShareShortAgo(entry.lastSeenAt) {
      status = ago == "now" ? "Seen just now" : "Seen \(ago) ago"
    } else {
      status = label.text
    }
    if entry.createdBy == "agent" { status += " · Agent" }
    return status
  }

  private var statusTone: Color {
    if revokePending || entry.inviteExpired() { return ADEColor.warningText }
    return entry.isHereNow ? ADEColor.successText : ADEColor.textSecondary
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

/// The spring role selector over a person's rights. Rights that match none of
/// the three roles (an older Comment share, rights set by hand) leave the thumb
/// off and say so; picking a role starts over from it.
struct LaneShareAccessPicker: View {
  @Binding var rights: LaneShareRights
  var disabled = false

  var body: some View {
    let current = rights.matchingPreset
    let role = LaneShareRole(preset: current?.rawValue)
    VStack(alignment: .leading, spacing: 10) {
      LaneShareRolePicker(
        selection: Binding(
          get: { LaneShareRole(preset: rights.matchingPreset?.rawValue) },
          set: { next in
            guard let next else { return }
            rights = rights.withPreset(next.preset)
          }
        ),
        disabled: disabled
      )
      Text(role?.hint ?? "\(current?.title ?? "Custom") access. Pick a role to reset.")
        .font(.system(size: 12.5))
        .foregroundStyle(ADEColor.textSecondary)
        .fixedSize(horizontal: false, vertical: true)
        .contentTransition(.opacity)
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
      HStack(spacing: 12) {
        Image(systemName: "slider.horizontal.3")
          .font(.system(size: 13, weight: .semibold))
          .foregroundStyle(ADEColor.textSecondary)
          .frame(width: 30, height: 30)
          .background(Circle().fill(ADEColor.textPrimary.opacity(0.06)))
          .accessibilityHidden(true)
        VStack(alignment: .leading, spacing: 2) {
          Text("More options")
            .font(.system(size: 15, weight: .medium))
            .foregroundStyle(ADEColor.textPrimary)
          Text(summary)
            .font(.system(size: 12.5))
            .foregroundStyle(ADEColor.textSecondary)
            .lineLimit(2)
        }
      }
    }
  }

  private var summary: String {
    var parts: [String] = []
    if rights.limits.endsAt != nil { parts.append(laneShareEndText(rights.limits.endsAt)) }
    if rights.privacy.hideMachines { parts.append("Machines hidden") }
    if rights.privacy.hideModels { parts.append("Models hidden") }
    return parts.isEmpty ? "Expiration, privacy, and permissions" : parts.joined(separator: " · ")
  }
}

extension LaneShareRequest {
  /// Use the same name before, during and after a request decision.
  var participantLabel: String { StreamerMode.participant(who) }
}

/// The toast after a request is answered. A wake the cloud refused (credits,
/// the awake limit) is said as such: the request is answered, the computer stays asleep.
func laneShareDecisionToast(_ request: LaneShareRequest, approve: Bool, wake: String?) -> ADEToastMessage {
  guard approve else {
    return ADEToastMessage(text: "Request denied", kind: .info, detail: "\(request.participantLabel) can ask again tomorrow.")
  }
  if request.kind == "upgrade" {
    return ADEToastMessage(text: "Updated \(request.participantLabel)'s access", kind: .success)
  }
  guard request.kind == "wake" else { return ADEToastMessage(text: "\(request.participantLabel) is in", kind: .success) }
  switch wake {
  case "refused":
    return ADEToastMessage(text: "Couldn’t wake computer", kind: .failure, detail: "\(Brand.name) Cloud couldn’t wake it (check credits or awake limit).")
  case "awake":
    return ADEToastMessage(text: "Already awake", kind: .info)
  case "not_cloud":
    return ADEToastMessage(text: "Not a cloud computer", kind: .info, detail: "Wake it manually; \(request.participantLabel) can connect once it’s online.")
  default:
    return ADEToastMessage(text: "Waking computer for \(request.participantLabel)", kind: .success)
  }
}

// MARK: - Small shared pieces

/// "now", "2m", "3h", "4d" since an epoch-ms time; nil without one.
func laneShareShortAgo(_ epochMs: Double?, now: Date = Date()) -> String? {
  guard let epochMs, epochMs > 0, epochMs.isFinite else { return nil }
  let seconds = max(0, now.timeIntervalSince1970 - epochMs / 1000)
  if seconds < 60 { return "now" }
  if seconds < 3600 { return "\(Int(seconds / 60))m" }
  if seconds < 86_400 { return "\(Int(seconds / 3600))h" }
  return "\(Int(seconds / 86_400))d"
}

extension LaneShareRights {
  /// These rights let a guest start agent turns or drive a CLI here.
  var startsAgentWork: Bool {
    speak.send || speak.steer || run.startChats || run.startCliSessions || run.typeInCliSessions
  }
}

/// The main-checkout note for a share whose rights start agent work: a slim
/// amber rule on the leading edge over a faint wash, never a heavy box.
struct LaneShareMainCheckoutWarning: View {
  var body: some View {
    HStack(alignment: .firstTextBaseline, spacing: 9) {
      Image(systemName: "exclamationmark.triangle.fill")
        .font(.system(size: 11.5, weight: .semibold))
        .foregroundStyle(ADEColor.warning)
        .accessibilityHidden(true)
      VStack(alignment: .leading, spacing: 2) {
        Text("Main checkout")
          .font(.system(size: 13, weight: .semibold))
          .foregroundStyle(ADEColor.warningText)
        Text("Agents run in your repo root, not an isolated lane.")
          .font(.system(size: 12.5))
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
      }
    }
    .padding(.leading, 13)
    .padding(.trailing, 10)
    .padding(.vertical, 9)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(ADEColor.warning.opacity(0.07), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    .overlay(alignment: .leading) {
      Capsule()
        .fill(ADEColor.warning)
        .frame(width: 3)
        .padding(.vertical, 7)
    }
    .accessibilityElement(children: .combine)
  }
}

/// What a role lets someone do, airy and open: its glyph in a soft halo of
/// the role's hue, its name and one line. No box around it. Used by the
/// guest's link sheet and access sheet.
struct LaneShareAccessStrip: View {
  let role: LaneShareRole?
  /// The directory's preset title when it is not one of the three roles.
  var fallbackTitle = "Custom access"

  var body: some View {
    let tint = role?.tint ?? ADEColor.textSecondary
    HStack(alignment: .center, spacing: 12) {
      Image(systemName: role?.symbol ?? "slider.horizontal.3")
        .font(.system(size: 14, weight: .semibold))
        .symbolRenderingMode(.hierarchical)
        .foregroundStyle(tint)
        .frame(width: 36, height: 36)
        .background(Circle().fill(tint.opacity(0.12)))
        .accessibilityHidden(true)
      VStack(alignment: .leading, spacing: 2) {
        Text(role?.title ?? fallbackTitle)
          .font(.system(size: 15, weight: .semibold))
          .foregroundStyle(role?.ink ?? ADEColor.textPrimary)
        Text(role?.hint ?? "Access set by the owner.")
          .font(.system(size: 13))
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
      }
      Spacer(minLength: 0)
    }
    .accessibilityElement(children: .combine)
  }
}

// MARK: - Menu entry points

extension SyncService {
  /// The share target a menu offers for `lane` (primary checkouts too), or nil
  /// when the phone can't share it now: archived, its computer not live, or a
  /// computer that takes no shares from the phone.
  func laneShareMenuTarget(for lane: LaneSummary) -> LaneShareTarget? {
    guard canShareLane(lane, workspaceLinkLive: presentedConnectionState == .connected) else { return nil }
    return laneShareTarget(for: lane)
  }

  /// The same for a chat's lane.
  func laneShareMenuTarget(for lane: LaneShareChatLane) -> LaneShareTarget? {
    lane.isArchived ? nil : laneShareMenuTarget(laneId: lane.laneId, laneName: lane.name, isPrimary: lane.isPrimary)
  }

  /// The same for a lane known only by id and name (a chat opened outside Work).
  func laneShareMenuTarget(laneId: String, laneName: String, isPrimary: Bool) -> LaneShareTarget? {
    guard let target = laneShareTarget(laneId: laneId, laneName: laneName, isPrimary: isPrimary),
          laneShareMachineIsLive(target.machine, workspaceLinkLive: presentedConnectionState == .connected),
          supportsLaneSharing(on: target.machine) else { return nil }
    return target
  }
}

/// "Share lane…", or "Manage sharing…" once the lane is shared: opens the
/// lane's share sheet after the menu closes.
struct LaneShareMenuButton: View {
  let target: LaneShareTarget

  var body: some View {
    let sync = SyncMenuSafePublisher.shared.service
    let shared = LaneShareStatusStore.shared.shares(laneId: target.laneId, on: target.machine, sync: sync).contains(where: \.isLive)
    Button {
      LaneSharePresenter.shared.present(target, fromMenu: true)
    } label: {
      Label(shared ? "Manage sharing…" : "Share lane…", systemImage: "person.2")
    }
  }
}

private struct LaneShareMenuTargetKey: EnvironmentKey {
  static var defaultValue: LaneShareTarget? { nil }
}

extension EnvironmentValues {
  /// The open chat's lane, when the phone can share it: the chat's ⋯ offers
  /// Share lane… with it where the Work list's row menu is not used.
  var laneShareMenuTarget: LaneShareTarget? {
    get { self[LaneShareMenuTargetKey.self] }
    set { self[LaneShareMenuTargetKey.self] = newValue }
  }
}
