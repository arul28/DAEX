import SwiftUI

/// Provider-style 2-column `"Use it on"` computer picker grid for iOS
/// (mirrors desktop `McpComputersGrid.tsx`). Works for both MCP servers and
/// Composio connected apps, with DAEX Cloud as a first-class toggleable tile.
struct SettingsMcpComputersGrid: View {
  let machines: [IntegrationMachineOption]
  let scope: IntegrationWhereScope
  var disabled = false
  /// Show vault-isolation copy (MCP servers hold synced credentials; Composio tokens stay on DAEX).
  var showsVaultSecurityHint = true
  let onChange: (IntegrationWhereScope) -> Void
  @Environment(\.horizontalSizeClass) private var horizontalSizeClass

  private var columns: [GridItem] {
    horizontalSizeClass == .regular
      ? [GridItem(.flexible(), spacing: 10), GridItem(.flexible(), spacing: 10)]
      : [GridItem(.flexible())]
  }

  private var selectedCount: Int {
    scope.selectedCount(in: machines)
  }

  private var allSelected: Bool {
    !machines.isEmpty && selectedCount == machines.count
  }

  private var includesCloud: Bool {
    scope.allowsCloud
  }

  private var selectionBadge: String {
    if allSelected { return "All computers" }
    if selectedCount == 0 { return "None" }
    if selectedCount == 1, let single = machines.first(where: { scope.allowsMachine($0.key) }) {
      return "Only \(single.name)"
    }
    return "\(selectedCount) of \(machines.count)"
  }

  private var securityHint: String {
    if selectedCount == 0 {
      return "Select at least one computer so agents can use this server."
    }
    if allSelected {
      return showsVaultSecurityHint
        ? "Available on all computers, including \(Brand.cloudName). New computers get it too."
        : "Available on all computers, including \(Brand.cloudName)."
    }
    if showsVaultSecurityHint {
      let excluded = includesCloud ? "excluded computers" : "excluded computers and \(Brand.cloudName)"
      return "Credentials sync only to the selected computers (\(excluded) aren't sent them). New computers don't get it."
    }
    return includesCloud
      ? "Only the selected computers and \(Brand.cloudName) can use this connection."
      : "Only the selected computers can use this connection. \(Brand.cloudName) is excluded."
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack(alignment: .firstTextBaseline, spacing: 8) {
        Text("Use it on")
          .font(.system(size: 13.5, weight: .semibold))
          .foregroundStyle(ADEColor.textPrimary)
        Spacer(minLength: 8)
        Text(selectionBadge)
          .font(.system(size: 12.5, weight: .medium))
          .foregroundStyle(selectedCount == 0 ? ADEColor.warning : ADEColor.textSecondary)
          .lineLimit(1)
        if !allSelected && !disabled {
          Button("Select all") {
            onChange(.everywhere)
          }
          .font(.system(size: 12.5, weight: .semibold))
          .foregroundStyle(ADEColor.accent)
          .buttonStyle(.plain)
        }
      }

      LazyVGrid(columns: columns, spacing: 8) {
        ForEach(machines) { machine in
          let checked = scope.allowsMachine(machine.key)
          Button {
            onChange(scope.toggling(machine.key, allOptions: machines))
          } label: {
            computerTile(machine: machine, checked: checked)
          }
          .buttonStyle(.plain)
          .disabled(disabled)
          .sensoryFeedback(.selection, trigger: checked)
          .accessibilityLabel(machine.name)
          .accessibilityValue(checked ? "Selected" : "Not selected")
          .accessibilityAddTraits(checked ? [.isSelected] : [])
        }
      }

      Text(securityHint)
        .font(.system(size: 12.5))
        .foregroundStyle(selectedCount == 0 ? ADEColor.warning : ADEColor.textSecondary)
        .fixedSize(horizontal: false, vertical: true)
    }
    .padding(ADEKit.inset)
    .adeKitCard(padding: nil)
    .opacity(disabled ? 0.65 : 1)
  }

  private func computerTile(machine: IntegrationMachineOption, checked: Bool) -> some View {
    let shape = RoundedRectangle(cornerRadius: 12, style: .continuous)
    return HStack(spacing: 12) {
      tileIcon(machine: machine, checked: checked)
      VStack(alignment: .leading, spacing: 2) {
        Text(machine.name)
          .font(.system(size: 14.5, weight: .semibold))
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(1)
        Text(machine.subtitle)
          .font(.system(size: 12))
          .foregroundStyle(ADEColor.textSecondary)
          .lineLimit(1)
      }
      .frame(maxWidth: .infinity, alignment: .leading)

      ZStack {
        RoundedRectangle(cornerRadius: 6, style: .continuous)
          .fill(checked ? ADEColor.accent : Color.clear)
          .overlay(
            RoundedRectangle(cornerRadius: 6, style: .continuous)
              .strokeBorder(checked ? ADEColor.accent : ADEColor.textMuted.opacity(0.45), lineWidth: 1.5)
          )
        if checked {
          Image(systemName: "checkmark")
            .font(.system(size: 11, weight: .bold))
            .foregroundStyle(Color.black.opacity(0.88))
        }
      }
      .frame(width: 21, height: 21)
      .accessibilityHidden(true)
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 10)
    .frame(maxWidth: .infinity, minHeight: 54, alignment: .leading)
    .background(checked ? ADEColor.accent.opacity(0.11) : ADEKit.track.opacity(0.45), in: shape)
    .overlay(shape.strokeBorder(checked ? ADEColor.accent.opacity(0.55) : ADEKit.rule, lineWidth: 1))
    .contentShape(shape)
  }

  @ViewBuilder
  private func tileIcon(machine: IntegrationMachineOption, checked: Bool) -> some View {
    if machine.isCloud {
      ADEBrandTile(brand: .cloud, size: 28, dimmed: !checked)
    } else {
      ADESettingsIconTile(
        symbol: machine.symbol,
        tint: checked ? .accent : .slate,
        size: 28
      )
    }
  }
}

/// Pushed picker screen for choosing which projects (and personal chats) can
/// use an MCP server or connected app.
struct SettingsMcpProjectsPickerPage: View {
  let title: String
  let knownProjects: [AccountProject]
  @State private var scope: IntegrationProjectsScope
  let onSave: (IntegrationProjectsScope) -> Void

  init(
    title: String = "Projects",
    knownProjects: [AccountProject],
    scope: IntegrationProjectsScope,
    onSave: @escaping (IntegrationProjectsScope) -> Void
  ) {
    self.title = title
    self.knownProjects = knownProjects
    _scope = State(initialValue: scope)
    self.onSave = onSave
  }

  private let modes: [(id: String, title: String, hint: String)] = [
    ("all", "All projects", "Every project gets it, including new ones."),
    ("only", "Only selected projects", "Only the projects you pick below."),
    ("except", "All except selected", "Every project except the ones you pick below."),
  ]

  var body: some View {
    ADESettingsPage(title: title, subtitle: "Choose which projects can use this integration.") {
      ADESettingsSection("Availability", symbol: "folder", tint: .blue) {
        ADESettingsRows {
          ForEach(modes, id: \.id) { option in
            let selected = scope.mode == option.id
            Button {
              applyMode(option.id)
            } label: {
              ADESettingsRow(title: option.title, hint: option.hint) {
                if selected {
                  Image(systemName: "checkmark")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(ADEColor.accent)
                }
              }
            }
            .buttonStyle(.plain)
            .accessibilityAddTraits(selected ? [.isSelected] : [])
          }
        }
      }

      ADESettingsSection("Personal chats", symbol: "bubble.left.and.bubble.right", tint: .teal) {
        ADESettingsRows {
          ADESettingsToggleRow(
            title: "Allow in personal chats",
            hint: "Chats started outside a project repository.",
            isOn: Binding(
              get: { scope.allowsPersonalChats },
              set: { next in
                var updated = scope
                updated.personalChats = next
                commit(updated)
              }
            )
          )
        }
      }

      if scope.mode != "all" {
        ADESettingsSection(
          scope.mode == "only" ? "Included projects" : "Excluded projects",
          hint: knownProjects.isEmpty ? "Add a project on your computer or in the Hub to pick it here." : nil,
          symbol: "list.bullet.rectangle",
          tint: .violet
        ) {
          if knownProjects.isEmpty {
            ADESettingsNotice(message: "No account projects found yet.", tone: .neutral)
          } else {
            ADESettingsRows {
              ForEach(knownProjects) { project in
                let key = project.repoKey.lowercased()
                let picked = scope.projects.contains(key)
                Button {
                  toggleProject(key)
                } label: {
                  ADESettingsRow(title: project.name, hint: project.addressLabel) {
                    Image(systemName: picked ? "checkmark.circle.fill" : "circle")
                      .font(.system(size: 20))
                      .foregroundStyle(picked ? ADEColor.accent : ADEColor.textMuted.opacity(0.6))
                  }
                }
                .buttonStyle(.plain)
                .sensoryFeedback(.selection, trigger: picked)
                .accessibilityAddTraits(picked ? [.isSelected] : [])
              }
            }
          }
        }
      }
    }
  }

  private func applyMode(_ mode: String) {
    let personal: Bool = {
      if mode == "only" { return false }
      return true
    }()
    let next = IntegrationProjectsScope(
      mode: mode,
      projects: mode == "all" ? [] : scope.projects,
      personalChats: personal
    )
    commit(next)
  }

  private func toggleProject(_ key: String) {
    var list = scope.projects
    if let idx = list.firstIndex(of: key) {
      list.remove(at: idx)
    } else {
      list.append(key)
    }
    let next = IntegrationProjectsScope(mode: scope.mode, projects: list, personalChats: scope.allowsPersonalChats)
    commit(next)
  }

  private func commit(_ next: IntegrationProjectsScope) {
    scope = next
    onSave(next)
  }
}

/// Pushed picker screen for choosing computers on a Composio connected app
/// (uses the same provider-style `"Use it on"` tile grid as MCP servers).
struct SettingsComputersPickerPage: View {
  let title: String
  let machines: [IntegrationMachineOption]
  @State private var scope: IntegrationWhereScope
  var showsVaultSecurityHint = false
  let onSave: (IntegrationWhereScope) -> Void

  init(
    title: String = "Computers",
    machines: [IntegrationMachineOption],
    scope: IntegrationWhereScope,
    showsVaultSecurityHint: Bool = false,
    onSave: @escaping (IntegrationWhereScope) -> Void
  ) {
    self.title = title
    self.machines = machines
    _scope = State(initialValue: scope)
    self.showsVaultSecurityHint = showsVaultSecurityHint
    self.onSave = onSave
  }

  var body: some View {
    ADESettingsPage(title: title, subtitle: "Choose which computers and \(Brand.cloudName) can use this connection.") {
      SettingsMcpComputersGrid(
        machines: machines,
        scope: scope,
        showsVaultSecurityHint: showsVaultSecurityHint
      ) { next in
        scope = next
        onSave(next)
      }
    }
  }
}
