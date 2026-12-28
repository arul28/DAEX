import SwiftUI

private func dedupeProjectKeys(_ list: [String]) -> [String] {
  dedupeScopeKeys(list, transform: IntegrationProjectsScope.normalizeProjectKey)
}

private func shortProjectKeyLabel(_ key: String) -> String {
  let lower = key.lowercased()
  if lower.hasPrefix("repo:") {
    return String(key.dropFirst("repo:".count))
  }
  if lower.hasPrefix("local:") {
    return String(key.dropFirst("local:".count))
  }
  return key
}

private struct PreparedProjectEntry: Identifiable, Equatable {
  let id: String
  let primaryKey: String
  let scopeKeySet: Set<String>
  let title: String
  let subtitle: String
  let searchText: String
}

private struct PreparedProjectIndex {
  let entries: [PreparedProjectEntry]
  let knownKeySet: Set<String>

  init(projects: [AccountProject]) {
    var entries: [PreparedProjectEntry] = []
    entries.reserveCapacity(projects.count)
    var knownKeySet = Set<String>()

    for project in projects {
      let keys = project.mcpScopeKeys
      let keySet = Set(keys)
      knownKeySet.formUnion(keySet)
      let aliasSearch = keys.map(shortProjectKeyLabel).joined(separator: " ")
      let searchText = "\(project.shownName) \(project.name) \(project.addressLabel) \(aliasSearch)".lowercased()
      entries.append(PreparedProjectEntry(
        id: project.id,
        primaryKey: project.mcpPrimaryScopeKey,
        scopeKeySet: keySet,
        title: project.shownName,
        subtitle: project.addressLabel,
        searchText: searchText
      ))
    }

    self.entries = entries
    self.knownKeySet = knownKeySet
  }
}

private struct ScopeProjectRow: View {
  let title: String
  let subtitle: String
  let checked: Bool
  let disabled: Bool
  let action: () -> Void

  var body: some View {
    Button(action: action) {
      ADESettingsRow(title: title, hint: subtitle) {
        Image(systemName: checked ? "checkmark.circle.fill" : "circle")
          .font(.system(size: 20))
          .foregroundStyle(checked ? ADEColor.accent : ADEColor.textMuted.opacity(0.6))
          .accessibilityHidden(true)
      }
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .disabled(disabled)
    .sensoryFeedback(.selection, trigger: checked)
    .accessibilityValue(checked ? "Included" : "Excluded")
    .accessibilityAddTraits(checked ? [.isSelected] : [])
  }
}

// MARK: - Projects scope picker page

/// Pushed picker screen for choosing which projects can use an MCP server or
/// connected app. Stages all edits locally until deliberate Apply (Cancel discards),
/// matches desktop explicit mode behavior, preserves unknown project keys, enforces
/// the 128-project cap without truncation, and round-trips hidden `personalChats`
/// cleanly based on the current committed scope.
struct SettingsMcpProjectsPickerPage: View {
  let title: String
  let knownProjects: [AccountProject]
  let scope: IntegrationProjectsScope
  /// Direct MCP connections hide the personal chats control (not promised)
  /// while preserving any existing `personalChats` value when appropriate.
  let hidePersonalChats: Bool
  var disabled = false
  let onSave: (IntegrationProjectsScope) -> Void

  @Environment(\.dismiss) private var dismiss
  @State private var committedScope: IntegrationProjectsScope
  @State private var draftMode: IntegrationProjectsMode
  @State private var draftProjects: [String]
  /// Visible personal-chats toggle state (used only when `!hidePersonalChats`).
  @State private var draftPersonalChats: Bool
  @State private var searchQuery = ""
  @State private var limitError: String?
  @State private var projectIndex: PreparedProjectIndex?

  init(
    title: String = "Projects",
    knownProjects: [AccountProject],
    scope: IntegrationProjectsScope,
    hidePersonalChats: Bool = false,
    disabled: Bool = false,
    onSave: @escaping (IntegrationProjectsScope) -> Void
  ) {
    self.title = title
    self.knownProjects = knownProjects
    self.scope = scope
    self.hidePersonalChats = hidePersonalChats
    self.disabled = disabled
    self.onSave = onSave
    let normalized = IntegrationProjectsScope(
      projectsMode: scope.projectsMode,
      projects: scope.projects,
      personalChats: scope.personalChats
    )
    _committedScope = State(initialValue: normalized)
    _draftMode = State(initialValue: normalized.projectsMode)
    _draftProjects = State(initialValue: normalized.projects)
    _draftPersonalChats = State(initialValue: normalized.allowsPersonalChats)
  }

  private let modes: [(mode: IntegrationProjectsMode, title: String, hint: String)] = [
    (.all, "All projects", "Every current and future project gets it."),
    (.except, "All with exceptions", "Uncheck projects to exclude them. New projects get access."),
    (.only, "Only selected projects", "Only checked projects get it. Future projects won't."),
  ]

  private var isEmptyOnly: Bool {
    draftMode == .only && draftProjects.isEmpty && (hidePersonalChats || !draftPersonalChats)
  }

  private var isEmptyExcept: Bool {
    draftMode == .except && draftProjects.isEmpty
  }

  private func resolvedPersonalChats(for nextMode: IntegrationProjectsMode) -> Bool? {
    guard hidePersonalChats else {
      return draftPersonalChats
    }
    // Preserve hidden explicit choices only while staying on the same side of `.only`
    // as the current committed scope; never widen personalChats when moving to `.only`,
    // and omit on wire when moving from `.only` to `.all`/`.except`.
    return (nextMode == .only) == (committedScope.projectsMode == .only)
      ? committedScope.personalChats
      : nil
  }

  private func nextPersonalForNonOnly() -> Bool {
    if committedScope.projectsMode != .only {
      return draftMode == .only ? committedScope.allowsPersonalChats : draftPersonalChats
    }
    return true
  }

  private var draftCandidate: IntegrationProjectsScope? {
    let clean = draftMode == .all ? [] : dedupeProjectKeys(draftProjects)
    let personal = resolvedPersonalChats(for: draftMode)
    switch draftMode {
    case .all:
      return IntegrationProjectsScope(projectsMode: .all, projects: [], personalChats: personal)
    case .except:
      guard !clean.isEmpty, clean.count <= McpRegistryLimits.maxProjectScopeKeys else { return nil }
      return IntegrationProjectsScope(projectsMode: .except, projects: clean, personalChats: personal)
    case .only:
      let allowPersonal = !hidePersonalChats && (personal ?? false)
      guard (!clean.isEmpty || allowPersonal), clean.count <= McpRegistryLimits.maxProjectScopeKeys else { return nil }
      return IntegrationProjectsScope(projectsMode: .only, projects: clean, personalChats: personal)
    }
  }

  private func isSameProjectScope(_ lhs: IntegrationProjectsScope, _ rhs: IntegrationProjectsScope) -> Bool {
    guard lhs.projectsMode == rhs.projectsMode, sameMcpScopeKeys(lhs.projects, rhs.projects) else {
      return false
    }
    return hidePersonalChats
      ? lhs.personalChats == rhs.personalChats
      : lhs.allowsPersonalChats == rhs.allowsPersonalChats
  }

  private func limitMessage(for mode: IntegrationProjectsMode) -> String {
    mode == .only
      ? "Up to \(McpRegistryLimits.maxProjectScopeKeys) projects can be listed in Only. Use All or All except instead."
      : "Up to \(McpRegistryLimits.maxProjectScopeKeys) projects can be left out in All except. Use Only instead."
  }

  private func hasPendingChanges(candidate: IntegrationProjectsScope?) -> Bool {
    guard let candidate else {
      if draftMode != committedScope.projectsMode || !sameMcpScopeKeys(draftProjects, committedScope.projects) {
        return true
      }
      return !hidePersonalChats && draftPersonalChats != committedScope.allowsPersonalChats
    }
    return !isSameProjectScope(candidate, committedScope)
  }

  private func isTicked(_ entry: PreparedProjectEntry, draftSet: Set<String>) -> Bool {
    switch draftMode {
    case .all: return true
    case .only: return !entry.scopeKeySet.isDisjoint(with: draftSet)
    case .except: return entry.scopeKeySet.isDisjoint(with: draftSet)
    }
  }

  private var projectsSectionHint: String {
    if isEmptyExcept {
      return "Tap any project below to exclude it. New projects still get it."
    }
    switch draftMode {
    case .all: return "All current and future projects are included. Tap one to exclude it."
    case .except: return "Checked projects and future projects are included."
    case .only: return "Checked projects are included. Future projects won't get it."
    }
  }

  var body: some View {
    let index = projectIndex ?? PreparedProjectIndex(projects: knownProjects)
    let draftSet = Set(draftProjects)
    let removedKeys: [String] = knownProjects.isEmpty || draftMode == .all
      ? []
      : draftProjects.filter { !index.knownKeySet.contains($0) }

    let showSearch = knownProjects.count >= scopeSearchThreshold
    let trimmedQuery = showSearch ? searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() : ""
    let visibleProjects = trimmedQuery.isEmpty
      ? index.entries
      : index.entries.filter { $0.searchText.contains(trimmedQuery) }
    let visibleRemovedKeys = trimmedQuery.isEmpty
      ? removedKeys
      : removedKeys.filter {
          "removed project".contains(trimmedQuery) || shortProjectKeyLabel($0).lowercased().contains(trimmedQuery)
        }
    let firstVisibleProjectId = visibleProjects.first?.id
    let candidate = draftCandidate
    let canApply = !disabled && hasPendingChanges(candidate: candidate) && candidate != nil
    let activeLimitError = limitError ?? (
      draftMode != .all && draftSet.count > McpRegistryLimits.maxProjectScopeKeys
        ? limitMessage(for: draftMode)
        : nil
    )

    ADESettingsPage(title: title) {
      ADESettingsSection("Availability", symbol: "folder", tint: .blue) {
        ADESettingsRows {
          ForEach(modes, id: \.mode) { option in
            let selected = draftMode == option.mode
            Button {
              switchMode(option.mode)
            } label: {
              ADESettingsRow(title: option.title, hint: option.hint) {
                if selected {
                  Image(systemName: "checkmark")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(ADEColor.accent)
                    .accessibilityHidden(true)
                }
              }
              .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(disabled)
            .sensoryFeedback(.selection, trigger: selected)
            .accessibilityAddTraits(selected ? [.isSelected] : [])
          }
        }
      }

      if !hidePersonalChats {
        ADESettingsSection("Personal chats", symbol: "bubble.left.and.bubble.right", tint: .teal) {
          ADESettingsRows {
            ADESettingsToggleRow(
              title: "Allow in personal chats",
              hint: "Chats started outside a project repository.",
              isOn: $draftPersonalChats,
              disabled: disabled
            )
          }
        }
      }

      if let activeLimitError {
        ADESettingsNotice(message: activeLimitError, tone: .warn)
      } else if isEmptyOnly {
        ADESettingsNotice(
          message: hidePersonalChats
            ? "Select at least one project below."
            : "Select at least one project below, or allow personal chats.",
          tone: .warn
        )
      }

      ADESettingsSection(
        "Projects",
        hint: knownProjects.isEmpty
          ? "Add a project on your computer or in the Hub to pick it here."
          : projectsSectionHint,
        symbol: "list.bullet.rectangle",
        tint: .violet
      ) {
        if showSearch {
          ScopeSearchField(placeholder: "Search projects", query: $searchQuery)
        }

        if knownProjects.isEmpty {
          ADESettingsNotice(message: "No account projects found yet.", tone: .neutral)
        } else if visibleProjects.isEmpty {
          ADESettingsRows {
            ADESettingsRow(title: visibleRemovedKeys.isEmpty ? "No matching projects." : "No matching current projects.") {
              if !searchQuery.isEmpty {
                Button("Clear") { searchQuery = "" }
                  .buttonStyle(ADEKitButtonStyle())
              }
            }
          }
        } else {
          LazyVStack(alignment: .leading, spacing: 0) {
            ForEach(visibleProjects) { entry in
              if entry.id != firstVisibleProjectId {
                ADESettingsHairline()
              }
              ScopeProjectRow(
                title: entry.title,
                subtitle: entry.primaryKey.isEmpty ? "Publish this project before selecting it." : entry.subtitle,
                checked: isTicked(entry, draftSet: draftSet),
                disabled: disabled || entry.primaryKey.isEmpty
              ) {
                toggleProject(entry)
              }
            }
          }
          .adeKitCard(padding: nil)
        }
      }

      if !visibleRemovedKeys.isEmpty {
        ADESettingsSection(
          "Removed projects",
          hint: "Kept in this scope until you remove them.",
          symbol: "folder.badge.questionmark",
          tint: .slate
        ) {
          ADESettingsRows {
            ForEach(visibleRemovedKeys, id: \.self) { key in
              ADESettingsRow(
                title: "Removed project",
                hint: shortProjectKeyLabel(key)
              ) {
                Button("Remove") {
                  removeUnknown(key)
                }
                .buttonStyle(ADEKitButtonStyle())
                .disabled(disabled)
                .accessibilityLabel("Remove missing project from scope")
              }
            }
          }
        }
      }
    }
    .scopePickerToolbar(
      canApply: canApply,
      onCancel: { dismiss() },
      onApply: applyAndDismiss
    )
    .onChange(of: knownProjects, initial: true) { _, next in
      projectIndex = PreparedProjectIndex(projects: next)
    }
    .onChange(of: draftPersonalChats) { _, _ in
      // Never collapse empty `.except` to `.all` when toggling personal chats.
      limitError = nil
    }
    .onChange(of: scope) { _, next in
      let hadEdits = hasPendingChanges(candidate: draftCandidate)
      let normalized = IntegrationProjectsScope(
        projectsMode: next.projectsMode,
        projects: next.projects,
        personalChats: next.personalChats
      )
      committedScope = normalized
      if !hadEdits {
        draftMode = normalized.projectsMode
        draftProjects = normalized.projects
        draftPersonalChats = normalized.allowsPersonalChats
        limitError = nil
      }
    }
  }

  private func applyProjectList(_ next: [String]) {
    if draftMode == .except && next.isEmpty {
      draftMode = .all
      draftProjects = []
    } else {
      // Stay in `.only` even if every known project is selected so future projects stay excluded.
      draftProjects = next
    }
  }

  private func switchMode(_ nextMode: IntegrationProjectsMode) {
    guard !disabled, nextMode != draftMode else { return }
    limitError = nil
    switch nextMode {
    case .all:
      if !hidePersonalChats {
        draftPersonalChats = nextPersonalForNonOnly()
      }
      draftMode = .all
      draftProjects = []

    case .only, .except:
      if committedScope.projectsMode == nextMode {
        draftMode = nextMode
        draftProjects = committedScope.projects
        if !hidePersonalChats {
          draftPersonalChats = committedScope.allowsPersonalChats
        }
      } else {
        // Explicit Only / All except: empty uncommitted draft; never auto-select projects
        // and default Composio personal chats to false for Only, true for All/Except.
        if !hidePersonalChats {
          draftPersonalChats = nextMode == .only ? false : nextPersonalForNonOnly()
        }
        draftMode = nextMode
        draftProjects = []
      }
    }
  }

  private func toggleProject(_ entry: PreparedProjectEntry) {
    guard !disabled, !entry.primaryKey.isEmpty else { return }
    if draftMode == .all {
      // Unchecking a project from All moves directly to All except [that project].
      limitError = nil
      draftMode = .except
      draftProjects = [entry.primaryKey]
      return
    }

    let alreadyListed = draftProjects.contains { entry.scopeKeySet.contains($0) }
    let next: [String]
    if alreadyListed {
      next = draftProjects.filter { !entry.scopeKeySet.contains($0) }
    } else {
      next = dedupeProjectKeys(draftProjects + [entry.primaryKey])
      if next.count > McpRegistryLimits.maxProjectScopeKeys {
        limitError = limitMessage(for: draftMode)
        return
      }
    }
    limitError = nil
    applyProjectList(next)
  }

  private func removeUnknown(_ key: String) {
    guard !disabled else { return }
    limitError = nil
    let target = IntegrationProjectsScope.normalizeProjectKey(key)
    applyProjectList(draftProjects.filter { IntegrationProjectsScope.normalizeProjectKey($0) != target })
  }

  private func applyAndDismiss() {
    guard !disabled else { return }
    let clean = draftMode == .all ? [] : dedupeProjectKeys(draftProjects)
    if draftMode != .all && clean.count > McpRegistryLimits.maxProjectScopeKeys {
      limitError = limitMessage(for: draftMode)
      return
    }
    guard let candidate = draftCandidate, !isSameProjectScope(candidate, committedScope) else {
      dismiss()
      return
    }
    committedScope = candidate
    onSave(candidate)
    dismiss()
  }
}
