import SwiftUI

let scopeSearchThreshold = 8

func dedupeScopeKeys(_ list: [String], transform: (String) -> String) -> [String] {
  var seen = Set<String>()
  var result: [String] = []
  result.reserveCapacity(list.count)
  for raw in list {
    let key = transform(raw)
    guard !key.isEmpty, seen.insert(key).inserted else { continue }
    result.append(key)
  }
  return result
}

private func dedupeMachineKeys(_ list: [String]) -> [String] {
  dedupeScopeKeys(list) { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
}

func sameMcpScopeKeys(_ lhs: [String], _ rhs: [String]) -> Bool {
  lhs.count == rhs.count && Set(lhs) == Set(rhs)
}

// MARK: - Pre-indexed scope lookup models

private struct PreparedMachineEntry: Identifiable, Equatable {
  let option: IntegrationMachineOption
  let searchText: String
  var id: String { option.key }
}

private struct PreparedMachineIndex {
  let entries: [PreparedMachineEntry]
  let knownKeys: Set<String>
  let namesByKey: [String: String]

  init(machines: [IntegrationMachineOption]) {
    var entries: [PreparedMachineEntry] = []
    entries.reserveCapacity(machines.count)
    var knownKeys = Set<String>()
    knownKeys.reserveCapacity(machines.count)
    var namesByKey: [String: String] = [:]
    namesByKey.reserveCapacity(machines.count)

    for machine in machines {
      knownKeys.insert(machine.key)
      namesByKey[machine.key] = machine.name
      var parts = [machine.name, machine.subtitle]
      if machine.isCloud { parts.append("\(Brand.cloudName) cloud") }
      if machine.keptSeparate { parts.append("kept separate") }
      entries.append(PreparedMachineEntry(
        option: machine,
        searchText: parts.joined(separator: " ").lowercased()
      ))
    }

    self.entries = entries
    self.knownKeys = knownKeys
    self.namesByKey = namesByKey
  }

  func summary(mode: IntegrationWhereMode, realKeys: [String]) -> String {
    switch mode {
    case .everywhere:
      return "All computers"
    case .only:
      if realKeys.isEmpty { return "None" }
      if realKeys.count == 1, let first = realKeys.first {
        return "Only \(resolveName(first))"
      }
      return "Only \(realKeys.count) computers"
    case .except:
      if realKeys.isEmpty { return "Pick to exclude" }
      if realKeys.count == 1, let first = realKeys.first {
        return "All except \(resolveName(first))"
      }
      return "All except \(realKeys.count) computers"
    }
  }

  private func resolveName(_ key: String) -> String {
    if let known = namesByKey[key] { return known }
    if key == IntegrationWhereScope.cloudKey { return Brand.cloudName }
    return "Removed computer"
  }
}

// MARK: - Shared scope picker subviews

struct ScopeSearchField: View {
  let placeholder: String
  @Binding var query: String

  var body: some View {
    HStack(spacing: 9) {
      Image(systemName: "magnifyingglass")
        .font(.system(size: 15))
        .foregroundStyle(ADEColor.textMuted)
        .accessibilityHidden(true)
      TextField(placeholder, text: $query)
        .font(.system(size: 15))
        .textInputAutocapitalization(.never)
        .autocorrectionDisabled(true)
      if !query.isEmpty {
        Button {
          query = ""
        } label: {
          Image(systemName: "xmark.circle.fill")
            .foregroundStyle(ADEColor.textMuted)
            .frame(width: 44, height: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Clear search")
        .padding(.trailing, -14)
      }
    }
    .padding(.horizontal, 14)
    .frame(minHeight: 42)
    .background(ADEKit.track, in: Capsule(style: .continuous))
  }
}

private struct ScopeComputerTile: View {
  let machine: IntegrationMachineOption
  let checked: Bool
  let lockedSeparate: Bool
  let disabled: Bool
  let action: () -> Void

  var body: some View {
    let shape = RoundedRectangle(cornerRadius: 12, style: .continuous)
    Button(action: action) {
      HStack(spacing: 12) {
        SettingsMachineIdentityTile(
          colorKey: machine.isCloud ? SettingsProvidersPage.cloudScopeId : machine.key,
          symbol: machine.symbol,
          size: 28,
          dimmed: !checked,
          isCloud: machine.isCloud
        )
        .accessibilityHidden(true)

        VStack(alignment: .leading, spacing: 2) {
          Text(machine.name)
            .font(.system(size: 14.5, weight: .semibold))
            .foregroundStyle(ADEColor.textPrimary)
            .lineLimit(1)
          Text(machine.keptSeparate ? "Kept separate" : machine.subtitle)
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
      .opacity(lockedSeparate ? 0.55 : 1)
      .contentShape(shape)
    }
    .buttonStyle(.plain)
    .disabled(disabled || lockedSeparate)
    .sensoryFeedback(.selection, trigger: checked)
    .accessibilityLabel(machine.name)
    .accessibilityValue(checked ? "Allowed" : "Excluded")
    .accessibilityHint(lockedSeparate ? "Kept separate. Switch to Only to include this computer." : "")
    .accessibilityAddTraits(checked ? [.isSelected] : [])
  }
}

private struct ScopeRemovedComputerRow: View {
  let isExcluded: Bool
  let disabled: Bool
  let onRemove: () -> Void

  var body: some View {
    HStack(spacing: 10) {
      Image(systemName: "desktopcomputer.trianglebadge.exclamationmark")
        .font(.system(size: 14, weight: .medium))
        .foregroundStyle(ADEColor.textMuted)
        .frame(width: 24)
        .accessibilityHidden(true)
      VStack(alignment: .leading, spacing: 1) {
        Text("Removed computer")
          .font(.system(size: 13.5, weight: .medium))
          .foregroundStyle(ADEColor.textPrimary)
        Text(isExcluded ? "Excluded from this connection" : "Included in this connection")
          .font(.system(size: 11.5))
          .foregroundStyle(ADEColor.textSecondary)
      }
      Spacer(minLength: 8)
      Button("Remove", action: onRemove)
        .font(.system(size: 12.5, weight: .semibold))
        .foregroundStyle(ADEColor.accent)
        .buttonStyle(.plain)
        .disabled(disabled)
        .accessibilityLabel("Remove missing computer from scope")
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 8)
    .background(ADEKit.track.opacity(0.45), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
  }
}

extension View {
  func scopePickerToolbar(
    canApply: Bool,
    onCancel: @escaping () -> Void,
    onApply: @escaping () -> Void
  ) -> some View {
    environment(\.settingsClose, nil)
      .navigationBarBackButtonHidden(true)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button("Cancel", action: onCancel)
        }
        ToolbarItem(placement: .confirmationAction) {
          Button("Apply", action: onApply)
            .disabled(!canApply)
        }
      }
  }
}

// MARK: - Computers scope grid

/// Computer availability picker with explicit All / All except / Only mode selection
/// (including future computers and DAEX Cloud) plus clickable computer tiles
/// (mirrors desktop `WhereScopePicker.tsx`).
struct SettingsMcpComputersGrid: View {
  enum CommitStyle: Equatable {
    /// Uses `.immediate` when a parent form observes `onValidityChange` (e.g. Add/Edit sheet)
    /// and `.explicitApply` for standalone live-saving callers (e.g. MCP detail page).
    case automatic
    /// Calls `onChange` on valid selection changes (never on empty uncommitted mode drafts).
    case immediate
    /// Stages edits locally with inline Cancel / Apply buttons so saves commit atomically.
    case explicitApply
    /// Stages edits locally without inline buttons for hosts that own Cancel / Apply toolbars.
    case external
  }

  let machines: [IntegrationMachineOption]
  let scope: IntegrationWhereScope
  var disabled = false
  /// Show vault-isolation copy (MCP servers hold synced credentials; Composio tokens stay on DAEX).
  var showsVaultSecurityHint = true
  /// Controls whether valid changes commit immediately or wait for explicit confirmation.
  var commitStyle: CommitStyle = .automatic
  /// Notifies a parent form (e.g. Add/Edit sheet) whether the current draft is valid to save.
  var onValidityChange: ((Bool) -> Void)? = nil
  /// Optional draft observer for external commit hosts (e.g. `SettingsComputersPickerPage`).
  var onDraftChange: ((IntegrationWhereScope?, Bool) -> Void)? = nil
  let onChange: (IntegrationWhereScope) -> Void

  @Environment(\.horizontalSizeClass) private var horizontalSizeClass
  @State private var draftMode: IntegrationWhereMode
  @State private var draftMachines: [String]
  @State private var searchQuery = ""
  @State private var limitError: String?
  @State private var machineIndex: PreparedMachineIndex?

  init(
    machines: [IntegrationMachineOption],
    scope: IntegrationWhereScope,
    disabled: Bool = false,
    showsVaultSecurityHint: Bool = true,
    commitStyle: CommitStyle = .automatic,
    onValidityChange: ((Bool) -> Void)? = nil,
    onDraftChange: ((IntegrationWhereScope?, Bool) -> Void)? = nil,
    onChange: @escaping (IntegrationWhereScope) -> Void
  ) {
    self.machines = machines
    self.scope = scope
    self.disabled = disabled
    self.showsVaultSecurityHint = showsVaultSecurityHint
    self.commitStyle = commitStyle
    self.onValidityChange = onValidityChange
    self.onDraftChange = onDraftChange
    self.onChange = onChange
    _draftMode = State(initialValue: scope.whereMode)
    _draftMachines = State(initialValue: scope.whereMode == .everywhere ? [] : dedupeMachineKeys(scope.machines))
  }

  private var effectiveCommitStyle: CommitStyle {
    commitStyle == .automatic
      ? (onValidityChange != nil ? .immediate : .explicitApply)
      : commitStyle
  }

  private var columns: [GridItem] {
    horizontalSizeClass == .regular
      ? [GridItem(.flexible(), spacing: 10), GridItem(.flexible(), spacing: 10)]
      : [GridItem(.flexible())]
  }

  private func candidateScope(mode: IntegrationWhereMode, machines list: [String]) -> IntegrationWhereScope? {
    let clean = mode == .everywhere ? [] : dedupeMachineKeys(list)
    let hasRealKeys = clean.contains { $0 != IntegrationWhereScope.asBeforeKey }
    switch mode {
    case .everywhere:
      return .everywhere
    case .only, .except:
      guard hasRealKeys, clean.count <= McpRegistryLimits.maxWhereMachines else { return nil }
      return IntegrationWhereScope(whereMode: mode, machines: clean)
    }
  }

  private func isSameWhereScope(_ lhs: IntegrationWhereScope, _ rhs: IntegrationWhereScope) -> Bool {
    lhs.whereMode == rhs.whereMode && sameMcpScopeKeys(lhs.machines, rhs.machines)
  }

  private func hasPendingChanges(
    mode: IntegrationWhereMode,
    machines list: [String],
    candidate: IntegrationWhereScope?
  ) -> Bool {
    guard let candidate else {
      return mode != scope.whereMode || !sameMcpScopeKeys(list, scope.machines)
    }
    return !isSameWhereScope(candidate, scope)
  }

  private func limitMessage(for mode: IntegrationWhereMode) -> String {
    mode == .only
      ? "Up to \(McpRegistryLimits.maxWhereMachines) computers can be listed in Only. Use All or All except instead."
      : "Up to \(McpRegistryLimits.maxWhereMachines) computers can be left out in All except. Use Only instead."
  }

  private func includesCloud(draftSet: Set<String>) -> Bool {
    switch draftMode {
    case .everywhere: return true
    case .only: return draftSet.contains(IntegrationWhereScope.cloudKey)
    case .except: return !draftSet.contains(IntegrationWhereScope.cloudKey)
    }
  }

  private func isTicked(_ machine: IntegrationMachineOption, draftSet: Set<String>) -> Bool {
    switch draftMode {
    case .everywhere: return !machine.keptSeparate
    case .only: return draftSet.contains(machine.key)
    case .except: return !machine.keptSeparate && !draftSet.contains(machine.key)
    }
  }

  private func footerMessage(
    activeLimitError: String?,
    isEmptyOnly: Bool,
    isEmptyExcept: Bool,
    allowsCloud: Bool
  ) -> String {
    if let activeLimitError { return activeLimitError }
    if isEmptyOnly {
      return "Select at least one computer so agents can use this connection."
    }
    if isEmptyExcept {
      return "Tap any computer above to leave it out. New computers still get it."
    }
    switch draftMode {
    case .everywhere:
      return showsVaultSecurityHint
        ? "Available on all current and future computers, including \(Brand.cloudName). Credentials sync encrypted to every computer."
        : "Available on all current and future computers, including \(Brand.cloudName)."
    case .except:
      if showsVaultSecurityHint {
        let excluded = allowsCloud ? "Excluded computers" : "Excluded computers and \(Brand.cloudName)"
        return "All current and future computers except those unchecked above. \(excluded) aren't sent credentials."
      }
      return allowsCloud
        ? "All current and future computers except those unchecked above."
        : "All current and future computers except those unchecked above (\(Brand.cloudName) is excluded)."
    case .only:
      if showsVaultSecurityHint {
        let excluded = allowsCloud ? "excluded computers" : "excluded computers and \(Brand.cloudName)"
        return "Credentials sync only to the selected computers (\(excluded) aren't sent them). New computers won't get it."
      }
      return allowsCloud
        ? "Only the selected computers can use this connection. New computers won't get it."
        : "Only the selected computers can use this connection (\(Brand.cloudName) is excluded). New computers won't get it."
    }
  }

  var body: some View {
    let index = machineIndex ?? PreparedMachineIndex(machines: machines)
    let draftSet = Set(draftMachines)
    let realKeys = draftMachines.filter { $0 != IntegrationWhereScope.asBeforeKey }
    let isEmptyOnly = draftMode == .only && realKeys.isEmpty
    let isEmptyExcept = draftMode == .except && realKeys.isEmpty
    let allowsCloud = includesCloud(draftSet: draftSet)
    let removedKeys: [String] = (draftMode == .everywhere || machines.isEmpty)
      ? []
      : realKeys.filter { $0 != IntegrationWhereScope.cloudKey && !index.knownKeys.contains($0) }

    let showSearch = machines.count >= scopeSearchThreshold
    let trimmedQuery = showSearch ? searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() : ""
    let visibleMachines = trimmedQuery.isEmpty
      ? index.entries
      : index.entries.filter { $0.searchText.contains(trimmedQuery) }
    let visibleRemovedKeys = trimmedQuery.isEmpty
      ? removedKeys
      : removedKeys.filter { "removed computer".contains(trimmedQuery) || $0.lowercased().contains(trimmedQuery) }

    let selectionBadge = index.summary(mode: draftMode, realKeys: realKeys)
    let activeLimitError = limitError ?? (
      draftMode != .everywhere && draftSet.count > McpRegistryLimits.maxWhereMachines
        ? limitMessage(for: draftMode)
        : nil
    )
    let hintText = footerMessage(
      activeLimitError: activeLimitError,
      isEmptyOnly: isEmptyOnly,
      isEmptyExcept: isEmptyExcept,
      allowsCloud: allowsCloud
    )
    let isWarningHint = activeLimitError != nil || isEmptyOnly
    let candidate = candidateScope(mode: draftMode, machines: draftMachines)
    let isDirty = hasPendingChanges(mode: draftMode, machines: draftMachines, candidate: candidate)

    VStack(alignment: .leading, spacing: 12) {
      HStack(alignment: .firstTextBaseline, spacing: 8) {
        Text("Use it on")
          .font(.system(size: 13.5, weight: .semibold))
          .foregroundStyle(ADEColor.textPrimary)
        Spacer(minLength: 8)
        Text(selectionBadge)
          .font(.system(size: 12.5, weight: .medium))
          .foregroundStyle(isEmptyOnly ? ADEColor.warning : ADEColor.textSecondary)
          .lineLimit(1)
      }

      Picker(
        "Computer scope",
        selection: Binding(
          get: { draftMode },
          set: { switchMode($0) }
        )
      ) {
        ForEach(IntegrationWhereMode.allCases, id: \.self) { mode in
          Text(mode.segmentLabel).tag(mode)
        }
      }
      .pickerStyle(.segmented)
      .disabled(disabled)
      .accessibilityLabel("Computer availability mode")

      if showSearch {
        ScopeSearchField(placeholder: "Search computers", query: $searchQuery)
      }

      if machines.isEmpty {
        Text("No computers yet.")
          .font(.system(size: 13))
          .foregroundStyle(ADEColor.textSecondary)
          .frame(maxWidth: .infinity, alignment: .leading)
          .padding(.vertical, 4)
      } else if visibleMachines.isEmpty && visibleRemovedKeys.isEmpty {
        HStack(spacing: 10) {
          Text("No matching computers.")
            .font(.system(size: 13))
            .foregroundStyle(ADEColor.textSecondary)
          Spacer(minLength: 8)
          if !searchQuery.isEmpty {
            Button("Clear") { searchQuery = "" }
              .buttonStyle(ADEKitButtonStyle())
          }
        }
        .padding(.vertical, 4)
      } else if !visibleMachines.isEmpty {
        LazyVGrid(columns: columns, spacing: 8) {
          ForEach(visibleMachines) { entry in
            let machine = entry.option
            ScopeComputerTile(
              machine: machine,
              checked: isTicked(machine, draftSet: draftSet),
              lockedSeparate: machine.keptSeparate && draftMode != .only,
              disabled: disabled
            ) {
              toggleMachine(machine)
            }
          }
        }
      }

      if !visibleRemovedKeys.isEmpty {
        VStack(alignment: .leading, spacing: 6) {
          ForEach(visibleRemovedKeys, id: \.self) { key in
            ScopeRemovedComputerRow(
              isExcluded: draftMode == .except,
              disabled: disabled
            ) {
              removeUnknown(key)
            }
          }
        }
      }

      if isWarningHint {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
          Image(systemName: "exclamationmark.triangle.fill")
            .font(.system(size: 11, weight: .semibold))
            .foregroundStyle(ADEColor.warning)
            .accessibilityHidden(true)
          Text(hintText)
            .font(.system(size: 12.5))
            .foregroundStyle(ADEColor.warning)
            .fixedSize(horizontal: false, vertical: true)
        }
      } else {
        Text(hintText)
          .font(.system(size: 12.5))
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
      }

      if effectiveCommitStyle == .explicitApply && isDirty {
        Rectangle()
          .fill(ADEKit.edge)
          .frame(height: 0.5)
          .accessibilityHidden(true)
        HStack(spacing: 10) {
          Button("Cancel", action: discardDraft)
            .buttonStyle(ADEKitButtonStyle())
            .disabled(disabled)

          Spacer(minLength: 8)

          Button("Apply", action: commitDraft)
            .buttonStyle(ADEKitButtonStyle(prominent: true))
            .disabled(disabled || candidate == nil)
        }
      }
    }
    .padding(ADEKit.inset)
    .adeKitCard(padding: nil)
    .opacity(disabled ? 0.65 : 1)
    .onChange(of: machines, initial: true) { _, next in
      machineIndex = PreparedMachineIndex(machines: next)
    }
    .onAppear {
      reportDraft(mode: draftMode, machines: draftMachines)
    }
    .onChange(of: scope) { _, next in
      let clean = next.whereMode == .everywhere ? [] : dedupeMachineKeys(next.machines)
      limitError = nil
      draftMode = next.whereMode
      draftMachines = clean
      reportDraft(mode: next.whereMode, machines: clean, overrideDirty: false)
    }
  }

  private func reportDraft(
    mode: IntegrationWhereMode,
    machines list: [String],
    overrideDirty: Bool? = nil
  ) {
    let candidate = candidateScope(mode: mode, machines: list)
    let dirty = overrideDirty ?? hasPendingChanges(mode: mode, machines: list, candidate: candidate)
    onValidityChange?(candidate != nil)
    onDraftChange?(candidate, dirty)
  }

  private func applyDraftUpdate(
    mode: IntegrationWhereMode,
    machines list: [String],
    allowImmediateCommit: Bool
  ) {
    let clean = mode == .everywhere ? [] : dedupeMachineKeys(list)
    draftMode = mode
    draftMachines = clean

    let candidate = candidateScope(mode: mode, machines: clean)
    let dirty = hasPendingChanges(mode: mode, machines: clean, candidate: candidate)
    onValidityChange?(candidate != nil)
    onDraftChange?(candidate, dirty)

    if effectiveCommitStyle == .immediate, allowImmediateCommit, let candidate, !isSameWhereScope(candidate, scope) {
      onChange(candidate)
    }
  }

  private func applyListChange(_ next: [String], in mode: IntegrationWhereMode) {
    if mode == .except && !next.contains(where: { $0 != IntegrationWhereScope.asBeforeKey }) {
      applyDraftUpdate(mode: .everywhere, machines: [], allowImmediateCommit: true)
    } else {
      // Stay in `.only` even if every known computer is selected so future computers stay excluded.
      applyDraftUpdate(mode: mode, machines: next, allowImmediateCommit: true)
    }
  }

  private func switchMode(_ nextMode: IntegrationWhereMode) {
    guard !disabled, nextMode != draftMode else { return }
    limitError = nil
    switch nextMode {
    case .everywhere:
      applyDraftUpdate(mode: .everywhere, machines: [], allowImmediateCommit: true)
    case .only, .except:
      // Restore saved list when returning to the saved mode; otherwise open an
      // empty uncommitted draft (never auto-select or call onChange early).
      let restored = scope.whereMode == nextMode ? scope.machines : []
      applyDraftUpdate(mode: nextMode, machines: restored, allowImmediateCommit: false)
    }
  }

  private func toggleMachine(_ machine: IntegrationMachineOption) {
    guard !disabled else { return }
    if draftMode == .everywhere {
      guard !machine.keptSeparate else { return }
      limitError = nil
      // Unchecking from All moves to All except [this computer], keeping future computers included.
      applyDraftUpdate(mode: .except, machines: [machine.key], allowImmediateCommit: true)
      return
    }
    if draftMode == .except && machine.keptSeparate { return }

    let alreadyListed = draftMachines.contains(machine.key)
    let next = alreadyListed
      ? draftMachines.filter { $0 != machine.key }
      : dedupeMachineKeys(draftMachines + [machine.key])
    if !alreadyListed && next.count > McpRegistryLimits.maxWhereMachines {
      limitError = limitMessage(for: draftMode)
      return
    }
    limitError = nil
    applyListChange(next, in: draftMode)
  }

  private func removeUnknown(_ key: String) {
    guard !disabled, draftMode != .everywhere else { return }
    limitError = nil
    applyListChange(draftMachines.filter { $0 != key }, in: draftMode)
  }

  private func discardDraft() {
    guard !disabled else { return }
    limitError = nil
    applyDraftUpdate(mode: scope.whereMode, machines: scope.machines, allowImmediateCommit: false)
  }

  private func commitDraft() {
    guard !disabled else { return }
    let clean = draftMode == .everywhere ? [] : dedupeMachineKeys(draftMachines)
    if draftMode != .everywhere && clean.count > McpRegistryLimits.maxWhereMachines {
      limitError = limitMessage(for: draftMode)
      return
    }
    guard let candidate = candidateScope(mode: draftMode, machines: clean) else { return }
    limitError = nil
    guard !isSameWhereScope(candidate, scope) else { return }
    onChange(candidate)
  }
}

// MARK: - Computers scope picker page

/// Pushed picker screen for choosing computers on a Composio connected app
/// (stages edits locally until deliberate Apply; Cancel discards).
struct SettingsComputersPickerPage: View {
  let title: String
  let machines: [IntegrationMachineOption]
  let scope: IntegrationWhereScope
  var disabled = false
  var showsVaultSecurityHint = false
  let onSave: (IntegrationWhereScope) -> Void

  @Environment(\.dismiss) private var dismiss
  @State private var stagedCandidate: IntegrationWhereScope?
  @State private var hasPendingChanges = false

  init(
    title: String = "Computers",
    machines: [IntegrationMachineOption],
    scope: IntegrationWhereScope,
    disabled: Bool = false,
    showsVaultSecurityHint: Bool = false,
    onSave: @escaping (IntegrationWhereScope) -> Void
  ) {
    self.title = title
    self.machines = machines
    self.scope = scope
    self.disabled = disabled
    self.showsVaultSecurityHint = showsVaultSecurityHint
    self.onSave = onSave
  }

  private var canApply: Bool {
    !disabled && hasPendingChanges && stagedCandidate != nil
  }

  var body: some View {
    ADESettingsPage(title: title) {
      SettingsMcpComputersGrid(
        machines: machines,
        scope: scope,
        disabled: disabled,
        showsVaultSecurityHint: showsVaultSecurityHint,
        commitStyle: .external,
        onDraftChange: { candidate, dirty in
          stagedCandidate = candidate
          hasPendingChanges = dirty
        }
      ) { _ in }
    }
    .scopePickerToolbar(
      canApply: canApply,
      onCancel: { dismiss() },
      onApply: {
        guard let candidate = stagedCandidate, hasPendingChanges else {
          dismiss()
          return
        }
        onSave(candidate)
        dismiss()
      }
    )
  }
}
