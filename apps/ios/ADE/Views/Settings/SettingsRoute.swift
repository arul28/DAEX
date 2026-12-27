import SwiftUI

/// Settings' pages, in the desktop sidebar's order and under its group names
/// (`SETTINGS_TABS` / `SETTINGS_GROUPS` in
/// `apps/desktop/src/shared/settingsManifest.ts`), so a person who learns one
/// finds the other in the same place. Three differences, all because a phone
/// reaches its work through a computer:
///
/// - Machines and DAEX Cloud come first, in the unnamed group with General,
///   where Apple Settings puts the thing the rest depends on. The desktop's
///   unnamed group opens on General for the same reason.
/// - Account has no row of its own: the profile header at the top of the list
///   opens it, as Apple Settings' own header does. The group keeps the row
///   only where the header cannot draw itself.
/// - Spend cap has no row either. The desktop keeps it on Project › Providers;
///   on the phone it lives inside Usage, which the desktop describes as "what
///   you use and spend, and the most agents may spend", so it is reachable
///   with no project open and does not take a line of the list.
///
/// A desktop page the phone cannot reach (Keyboard, the desktop's own
/// Browser, ADE MCP, This project, Disk space, Simulators) is left out rather
/// than shown empty: the machine has no command a phone may call for it.
///
/// The cases are in the order the list draws them, group by group, so adding
/// one puts it where it reads rather than where the enum happened to end.
enum SettingsRoute: String, CaseIterable, Identifiable, Hashable {
  // The unnamed first group: what every other page works through.
  case machines
  /// The account's ADE Cloud (the desktop's own sidebar tab). Listed only
  /// with access (`cloudAvailable && cloudSupported`).
  case adeCloud
  /// The account's synced projects and where their checkouts live across machines.
  case projects
  case general

  // You. The profile header opens Account, so its row shows only where the
  // header cannot draw itself.
  case account
  case usage
  case notifications
  case appearance

  // Agents.
  case chat
  /// Voice calls and dictation (the desktop's Agents › Voice).
  case voice
  case providers
  case integrations
  /// The account's vault: its logins, codes and secrets, read on this phone
  /// (the desktop's Agents › Passwords & Secrets).
  case passwords

  // Project.
  case lanes
  /// The lanes of the open project this account shares with other people,
  /// from every live computer with the project (the desktop's Sharing page,
  /// for the open project: each computer answers for its own lanes).
  case sharing
  /// What agents may spend on the open project (the desktop's Project ›
  /// Providers spend cap; the cap follows the account, so the phone edits it).
  /// Not a row of the list — Usage opens it — but a real route, so every
  /// `ade://settings/agents.budget` ever shipped still lands on it.
  case agents
  /// Recently deleted and the archive, from every live computer with the
  /// project (the desktop's Deleted & Archived page).
  case deletedArchived

  // Diagnostics.
  case advanced

  var id: String { rawValue }

  /// The desktop page this one is (`SETTINGS_TAB_IDS`), the id a settings link
  /// names. Nil for a page that is one card on the desktop.
  var desktopPage: String? {
    switch self {
    case .general: return "general"
    case .account, .agents: return nil
    case .usage: return "stats"
    case .chat: return "chat"
    case .voice: return "voice"
    case .providers: return "agents"
    case .integrations: return "integrations"
    case .passwords: return "passwords"
    case .adeCloud: return "ade-cloud"
    case .projects: return "projects"
    case .notifications: return "notifications"
    case .appearance: return "appearance"
    case .lanes: return "lanes-git"
    case .sharing: return "sharing"
    case .deletedArchived: return "deleted"
    case .machines: return "machines"
    case .advanced: return "advanced"
    }
  }

  /// What a link to this page names.
  var linkId: String {
    switch self {
    case .account: return "account.profile"
    case .agents: return "agents.budget"
    default: return desktopPage ?? rawValue
    }
  }

  var title: String {
    switch self {
    case .general: return "General"
    case .account: return "Account"
    case .usage: return "Usage"
    case .chat: return "Chat"
    case .voice: return "Voice"
    case .providers: return "Providers"
    case .integrations: return "Integrations"
    case .passwords: return "Passwords & Secrets"
    case .adeCloud: return Brand.cloudName
    case .projects: return "Projects"
    case .notifications: return "Notifications"
    case .appearance: return "Appearance"
    case .lanes: return "Lanes"
    case .sharing: return "Sharing"
    case .agents: return "Spend cap"
    case .deletedArchived: return "Deleted & Archived"
    case .machines: return "Machines"
    case .advanced: return "Advanced"
    }
  }

  var symbol: String {
    switch self {
    case .general: return "gearshape"
    case .account: return "person.crop.circle"
    case .usage: return "chart.bar"
    case .chat: return "bubble.left"
    case .voice: return "waveform"
    case .providers: return "cpu"
    case .integrations: return "square.grid.2x2"
    case .passwords: return "key.fill"
    case .adeCloud: return "cloud"
    case .projects: return "folder"
    case .notifications: return "bell"
    case .appearance: return "circle.lefthalf.filled"
    case .lanes: return "arrow.triangle.branch"
    case .sharing: return "person.2"
    case .agents: return "dollarsign.circle"
    case .deletedArchived: return "clock.arrow.circlepath"
    case .machines: return "desktopcomputer"
    case .advanced: return "wrench.and.screwdriver"
    }
  }

  /// The colour of the page's tile in the settings list.
  var tint: ADESettingsTint {
    switch self {
    case .general: return .slate
    case .account: return .accent
    case .usage: return .green
    case .chat: return .blue
    case .voice: return .teal
    case .providers: return .violet
    case .integrations: return .orange
    case .passwords: return .amber
    case .adeCloud: return .blue
    case .projects: return .teal
    case .notifications: return .red
    case .appearance: return .teal
    case .lanes: return .amber
    case .sharing: return .violet
    case .agents: return .green
    case .deletedArchived: return .orange
    case .machines: return .pink
    case .advanced: return .slate
    }
  }

  var group: SettingsRouteGroup {
    switch self {
    case .machines, .adeCloud, .projects, .general: return .connections
    case .account, .usage, .notifications, .appearance: return .you
    case .chat, .voice, .providers, .integrations, .passwords: return .agents
    case .lanes, .sharing, .agents, .deletedArchived: return .projects
    case .advanced: return .diagnostics
    }
  }
}

/// The settings list's groups, after the desktop sidebar's (`SETTINGS_GROUPS`).
/// The first has no heading: its rows are what every other page works
/// through, so they sit right under the profile header — the desktop opens its
/// unnamed group on General for the same reason.
enum SettingsRouteGroup: CaseIterable {
  case connections, you, agents, projects, diagnostics

  var title: String? {
    switch self {
    case .connections: return nil
    case .you: return "You"
    case .agents: return "Agents"
    case .projects: return "Projects"
    case .diagnostics: return "Diagnostics"
    }
  }
}

extension View {
  /// A long press on a Settings row: Copy link, for the whole page.
  func settingsCopyLinkMenu(_ route: SettingsRoute, onCopied: @escaping (ADEToastMessage) -> Void) -> some View {
    contextMenu {
      Button {
        UIPasteboard.general.string = LaneDeeplinkHelpers.settingsLink(route.linkId)
        onCopied(ADEToastMessage(text: "Link copied"))
      } label: {
        Label("Copy link", systemImage: "link")
      }
    }
  }
}

// MARK: - Shared page pieces

/// A notice that is already inside a panel (`ADESettingsRows`, a
/// `.adeKitCard()`): the tone's glyph and the message as one more row of that
/// panel, with no second rounded surface drawn inside the first. A notice
/// standing on the page background keeps `ADESettingsNotice`, whose tinted
/// plane is what makes it read as a notice there.
struct SettingsInlineNotice: View {
  let message: String
  var tone: ADEKitTone = .warn
  var actionTitle: String?
  var action: (() -> Void)?
  /// An × that puts the notice away.
  var dismiss: (() -> Void)?
  /// False inside a panel that already pads its own contents (a
  /// `.adeKitCard()` with padding), so the line is not inset twice.
  var inset = true

  var body: some View {
    HStack(alignment: .firstTextBaseline, spacing: 9) {
      Image(systemName: Self.symbol(for: tone))
        .font(.system(size: 12, weight: .semibold))
        .foregroundStyle(tone.color)
        .accessibilityHidden(true)
      VStack(alignment: .leading, spacing: 8) {
        Text(message)
          .font(.system(size: 13))
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
        if let actionTitle, let action {
          Button(actionTitle, action: action)
            .buttonStyle(ADEKitButtonStyle())
        }
      }
      Spacer(minLength: 0)
      if let dismiss {
        Button(action: dismiss) {
          Image(systemName: "xmark")
            .font(.system(size: 11, weight: .semibold))
            .foregroundStyle(ADEColor.textMuted)
            .frame(width: 28, height: 28)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Dismiss")
      }
    }
    .padding(.horizontal, inset ? ADEKit.inset : 0)
    .padding(.vertical, inset ? 11 : 0)
    .frame(maxWidth: .infinity, alignment: .leading)
    .accessibilityElement(children: .combine)
  }

  /// A neutral notice is information, not a warning, so it gets no triangle.
  private static func symbol(for tone: ADEKitTone) -> String {
    switch tone {
    case .crit: return "exclamationmark.octagon.fill"
    case .neutral: return "info.circle.fill"
    default: return "exclamationmark.triangle.fill"
    }
  }
}

/// One row of the settings root on a phone: the same page
/// `ADESettingsSidebarLink` opens, drawn as a row of an inset-grouped card
/// (Apple Settings' own shape) instead of a flat sidebar line.
///
/// It opens the page the way the root list does — through `settingsRootPush`,
/// so the stack that owns the path keeps owning it and a deep link and a tap
/// land in the same place — and pushes on its own anywhere else.
struct SettingsRootRowLink<Destination: View>: View {
  let title: String
  var symbol: String?
  var tint: ADESettingsTint = .slate
  /// A quiet value on the right, before the chevron.
  var value: String?
  @ViewBuilder var destination: () -> Destination
  @Environment(\.settingsRootPush) private var rootPush

  var body: some View {
    Group {
      if let rootPush {
        Button { rootPush(title) } label: { row }
      } else {
        NavigationLink { destination() } label: { row }
      }
    }
    .buttonStyle(ADEKitRowButtonStyle())
  }

  private var row: some View {
    HStack(spacing: 12) {
      if let symbol {
        ADESettingsIconTile(symbol: symbol, tint: tint, size: 29, solid: true)
      }
      Text(title)
        .font(.system(size: 16))
        .foregroundStyle(ADEColor.textPrimary)
        .lineLimit(1)
      Spacer(minLength: 8)
      if let value, !value.isEmpty {
        Text(value)
          .font(.system(size: 14))
          .foregroundStyle(ADEColor.textMuted)
          .lineLimit(1)
      }
      ADESettingsChevron()
    }
    .padding(.horizontal, ADEKit.inset)
    .padding(.vertical, 10)
    .frame(maxWidth: .infinity, minHeight: 50, alignment: .leading)
    .accessibilityElement(children: .combine)
    .accessibilityAddTraits(.isButton)
  }
}

// MARK: - Shared page copy

/// The notices and save toasts every machine-backed Settings page shows the
/// same way.
enum SettingsPageCopy {
  static let connectMachine = "Connect a machine to change these."
  static let openProject = "Open a project to change these."

  static func updateADE(on machine: String) -> String {
    "Update \(Brand.name) on \(machine) to change this here."
  }

  static func queued(on machine: String) -> String {
    "Saved. It reaches \(machine) when it reconnects."
  }

  /// Runs one optimistic save and returns the toast it ends with: none when
  /// the machine applied it, a note when the phone holds it until the machine
  /// is back, or `failure` and the reason after `revert` (given the reason)
  /// puts the control back.
  @MainActor
  static func commit(
    failure: String,
    on machine: String,
    revert: (_ reason: String) -> Void,
    _ write: () async throws -> SettingsWriteOutcome
  ) async -> ADEToastMessage? {
    do {
      return try await write() == .queued ? ADEToastMessage(text: queued(on: machine), kind: .info) : nil
    } catch {
      let reason = SyncUserFacingError.message(for: error)
      revert(reason)
      // The headline without its full stop; the reason goes on the line below.
      let headline = failure.hasSuffix(".") ? String(failure.dropLast()) : failure
      return ADEToastMessage(text: headline, kind: .failure, detail: reason)
    }
  }
}
