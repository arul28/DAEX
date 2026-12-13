import SwiftUI
import UIKit

/// Detail screen for one cloud agent: identity, run state, ownership, and the
/// action bar (Open in ADE / Stop / Pull into lane / Open on cursor.com).
/// Every action executes host-side through SyncService.
struct CursorCloudAgentDetailScreen: View {
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }
  @Environment(\.dynamicTypeSize) private var typeSize

  let entry: CursorCloudFleetEntry

  private enum ArtifactState {
    case loading, loaded([CursorCloudArtifactSummary]), failed(String)
  }

  @State private var busy = false
  @State private var message: String?
  @State private var successMessage: String?
  @State private var artifactState: ArtifactState = .loading
  @State private var artifactAttempt = 0
  @State private var latestRun: CursorCloudRunSummary?
  @State private var liveUrlCopied = false

  private var displayStatus: String {
    if entry.agent.isArchived { return "archived" }
    guard let raw = latestRun?.status.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !raw.isEmpty else {
      return entry.displayStatus
    }
    switch raw {
    case "completed", "succeeded", "success", "done": return "finished"
    case "failed", "failure", "cancelled", "canceled": return "error"
    default: return raw
    }
  }

  private var displayBranch: String? {
    latestRun?.primaryBranch ?? entry.branch
  }

  private var displayPrUrl: String? {
    latestRun?.primaryPrUrl ?? entry.prUrl
  }

  private var displayModelId: String? {
    latestRun?.modelId ?? entry.modelId
  }

  private var hasActiveRun: Bool {
    !entry.agent.isArchived && (displayStatus == "running" || displayStatus == "creating")
  }

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 16) {
        header
        factsCard
        let summary = entry.agent.summary
        if !summary.isEmpty && summary != entry.agent.name {
          VStack(alignment: .leading, spacing: 6) {
            sectionLabel("Summary")
            Text(summary)
              .font(.body)
              .lineSpacing(4)
              .foregroundStyle(ADEColor.textPrimary)
              .textSelection(.enabled)
          }
          .adeKitCard()
        }
        liveUpdatesCard
        artifactsCard
        if let message {
          Text(message)
            .font(.subheadline)
            .foregroundStyle(ADEColor.dangerText)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(12)
            .background(ADEColor.danger.opacity(0.08), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        }
        if let successMessage {
          Text(successMessage)
            .font(.subheadline)
            .foregroundStyle(ADEColor.successText)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(12)
            .background(ADEColor.success.opacity(0.08), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        }
      }
      .padding(16)
      .padding(.bottom, 32)
      .frame(maxWidth: 800)
      .frame(maxWidth: .infinity)
    }
    .scrollContentBackground(.hidden)
    .adeAtmosphericBackground(.subtle, accent: CursorCloudBrand.primary)
    .navigationTitle(entry.agent.name.isEmpty ? "Cloud agent" : entry.agent.name)
    .navigationBarTitleDisplayMode(.inline)
    .safeAreaInset(edge: .bottom) { actionBar }
    .task(id: "\(entry.agent.agentId)-\(artifactAttempt)") { await loadArtifacts() }
    .task(id: entry.agent.agentId) {
      await loadLatestRun()
      // Cursor's relay tells the host about terminal status changes. iOS does
      // not receive the desktop-only IPC push, so keep an open detail fresh
      // with a short, cancellable run-status refresh independent of artifacts.
      while !Task.isCancelled {
        do {
          try await Task.sleep(nanoseconds: 8_000_000_000)
        } catch {
          break
        }
        if !Task.isCancelled { await loadLatestRun() }
      }
    }
  }

  // MARK: Sections

  private var header: some View {
    VStack(alignment: .leading, spacing: 12) {
      HStack(spacing: 10) {
        CursorCloudMark(size: 20)
          .accessibilityHidden(true)
        CursorCloudStatusChip(status: displayStatus)
        Spacer(minLength: 0)
        if let age = cursorCloudRelativeAge(entry.agent.lastActivityDate) {
          Text(age)
            .font(.caption.monospacedDigit())
            .foregroundStyle(ADEColor.textSecondary)
        }
      }
      Text(entry.agent.name.isEmpty ? String(entry.agent.agentId.prefix(14)) : entry.agent.name)
        .font(.title2.weight(.semibold))
        .foregroundStyle(ADEColor.textPrimary)
        .accessibilityAddTraits(.isHeader)
    }
    .adeKitCard(padding: 18)
  }

  private var factsCard: some View {
    VStack(alignment: .leading, spacing: 12) {
      if let repo = entry.agent.repos?.first, !repo.isEmpty {
        factRow("Repo", repo)
      }
      if let branch = displayBranch, !branch.isEmpty {
        factRow("Branch", branch, monospaced: true)
      }
      if let model = displayModelId { factRow("Model", model) }
      if let lane = entry.ownership.laneName {
        factRow("Lane", lane)
      } else {
        factRow("Linked", "Unlinked — not started from a \(Brand.name) chat")
      }
      if let issue = entry.ownership.linearIssueId { factRow("Linear", issue) }
      if let prUrl = displayPrUrl, let url = URL(string: prUrl) {
        Divider()
        Link(destination: url) {
          Label("Open pull request", systemImage: "arrow.up.right")
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(ADEColor.accentText)
        }
      }
    }
    .adeKitCard(padding: 16)
  }

  @ViewBuilder
  private var liveUpdatesCard: some View {
    if let liveUrl = entry.agent.webUrl, !liveUrl.isEmpty {
      VStack(alignment: .leading, spacing: 8) {
        sectionLabel("Live updates")
        let layout = typeSize.isAccessibilitySize
          ? AnyLayout(VStackLayout(alignment: .leading, spacing: 8))
          : AnyLayout(HStackLayout(spacing: 8))
        layout {
          Text(liveUrl)
            .font(.footnote.monospaced())
            .foregroundStyle(ADEColor.textSecondary)
            .lineLimit(typeSize.isAccessibilitySize ? nil : 2)
            .truncationMode(.middle)
            .textSelection(.enabled)
          if !typeSize.isAccessibilitySize { Spacer(minLength: 0) }
          Button {
            UIPasteboard.general.string = liveUrl
            liveUrlCopied = true
          } label: {
            Label(liveUrlCopied ? "Copied" : "Copy", systemImage: liveUrlCopied ? "checkmark" : "doc.on.doc")
              .font(.caption.weight(.semibold))
          }
          .buttonStyle(.bordered)
          .tint(ADEColor.accentText)
          .fixedSize()
        }
      }
      .adeKitCard()
    }
  }

  @ViewBuilder
  private var artifactsCard: some View {
    switch artifactState {
    case .loading:
      ADELoadingStateView(title: "Loading artifacts")
    case .failed(let reason):
      ADEEmptyStateView(
        symbol: "doc.badge.ellipsis", title: "Couldn’t load artifacts",
        message: reason, tint: ADEColor.warning
      ) {
        Button("Retry") { artifactAttempt += 1 }
          .buttonStyle(ADEKitButtonStyle())
      }
    case .loaded(let artifacts):
      VStack(alignment: .leading, spacing: 12) {
        sectionLabel("Artifacts / diff")
        if artifacts.isEmpty {
          Text("No artifacts reported by Cursor yet.")
            .font(.subheadline)
            .foregroundStyle(ADEColor.textSecondary)
        } else {
          ForEach(artifacts) { artifact in
            HStack(spacing: 8) {
              Image(systemName: "doc.text")
                .foregroundStyle(ADEColor.accentText)
                .accessibilityHidden(true)
              Text(artifact.path)
                .font(.footnote.monospaced())
                .foregroundStyle(ADEColor.textPrimary)
                .lineLimit(2)
                .truncationMode(.middle)
                .textSelection(.enabled)
              Spacer(minLength: 0)
              if let size = artifact.sizeBytes {
                Text(ByteCountFormatter.string(fromByteCount: Int64(size), countStyle: .file))
                  .font(.caption.monospacedDigit())
                  .foregroundStyle(ADEColor.textSecondary)
              }
            }
          }
        }
      }
      .adeKitCard()
    }
  }

  private func factRow(_ label: String, _ value: String, monospaced: Bool = false) -> some View {
    let stacked = typeSize.isAccessibilitySize
    let layout = stacked
      ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4))
      : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 12))
    return layout {
      Text(label)
        .font(.footnote.weight(.medium))
        .foregroundStyle(ADEColor.textSecondary)
        .frame(width: stacked ? nil : 72, alignment: .leading)
      Text(value)
        .font(monospaced ? .footnote.monospaced() : .subheadline)
        .foregroundStyle(ADEColor.textPrimary)
        .frame(maxWidth: .infinity, alignment: .leading)
        .textSelection(.enabled)
    }
  }

  private func sectionLabel(_ text: String) -> some View {
    Text(text)
      .font(.headline)
      .foregroundStyle(ADEColor.textPrimary)
      .accessibilityAddTraits(.isHeader)
  }

  // MARK: Actions

  private var actionBar: some View {
    ViewThatFits(in: .horizontal) {
      HStack(spacing: 8) {
        primaryAction
        secondaryActions
      }
      VStack(spacing: 8) {
        primaryAction
        HStack(spacing: 8) { secondaryActions }
      }
    }
    .padding(.horizontal, 16)
    .frame(maxWidth: 800)
    .frame(maxWidth: .infinity)
    .padding(.vertical, 10)
    .background(.ultraThinMaterial)
  }

  private var primaryAction: some View {
    Button {
      Task {
        if entry.agent.isArchived { await unarchive() } else { await openInAde() }
      }
    } label: {
      HStack(spacing: 6) {
        if entry.agent.isArchived {
          Label("Unarchive", systemImage: "archivebox")
        } else {
          Text("Open in \(Brand.name)")
        }
      }
      .font(.subheadline.weight(.semibold))
      .frame(maxWidth: .infinity, minHeight: 32)
    }
    .buttonStyle(.borderedProminent)
    .tint(ADEColor.accentDeep)
    .disabled(busy)
  }

  @ViewBuilder
  private var secondaryActions: some View {
    if hasActiveRun {
      Button(role: .destructive) {
        Task { await stop() }
      } label: {
        Label("Stop", systemImage: "stop.fill")
          .frame(minHeight: 32)
      }
      .buttonStyle(.bordered)
      .tint(ADEColor.dangerText)
      .disabled(busy)
    }
    if displayStatus == "finished" && !entry.agent.isArchived {
      Button {
        Task { await pull() }
      } label: {
        Label("Pull into lane", systemImage: "arrow.down.to.line")
          .frame(minHeight: 32)
      }
      .buttonStyle(.bordered)
      .tint(ADEColor.accentText)
      .disabled(busy)
    }
    if let webUrl = entry.agent.webUrl.flatMap(URL.init(string:)) {
      Link(destination: webUrl) {
        Image(systemName: "arrow.up.forward.square")
          .frame(minHeight: 32)
      }
      .buttonStyle(.bordered)
      .tint(ADEColor.textPrimary)
      .accessibilityLabel("Open on cursor.com")
    }
  }

  // MARK: Host calls

  private func loadLatestRun() async {
    do {
      let result = try await syncService.fetchCursorCloudRuns(agentId: entry.agent.agentId)
      guard !Task.isCancelled else { return }
      latestRun = result.items.first
    } catch {
      // Keep the fleet status on older hosts and during transient failures.
    }
  }

  private func loadArtifacts() async {
    if case .loaded = artifactState { return }
    artifactState = .loading
    do {
      let result = try await syncService.fetchCursorCloudArtifacts(agentId: entry.agent.agentId)
      guard !Task.isCancelled else { return }
      artifactState = .loaded(result)
    } catch {
      guard !Task.isCancelled else { return }
      artifactState = .failed(SyncUserFacingError.message(for: error))
    }
  }

  private func unarchive() async {
    busy = true
    message = nil
    successMessage = nil
    defer { busy = false }
    do {
      try await syncService.unarchiveCursorCloudAgent(agentId: entry.agent.agentId)
      successMessage = "Agent unarchived."
    } catch {
      message = error.localizedDescription
    }
  }

  private func openInAde() async {
    busy = true
    message = nil
    successMessage = nil
    defer { busy = false }
    do {
      var laneName = entry.ownership.laneName
      let laneId: String
      if let linked = entry.ownership.laneId {
        laneId = linked
      } else {
        let resolved = try await syncService.resolveCursorCloudLane(agentId: entry.agent.agentId)
        laneId = resolved.laneId
        laneName = resolved.laneName
      }
      _ = try await syncService.openCursorCloudChat(
        agentId: entry.agent.agentId,
        laneId: laneId
      )
      successMessage = "Opened as a cloud chat in lane '\(laneName ?? "lane")' on your machine."
    } catch {
      message = error.localizedDescription
    }
  }

  private func stop() async {
    busy = true
    message = nil
    successMessage = nil
    defer { busy = false }
    do {
      let result = try await syncService.stopCursorCloudAgent(agentId: entry.agent.agentId)
      if result["queued"] == true {
        message = "The stop request was queued on your machine — it will cancel shortly."
      } else if (result["stopped"] ?? true) == false {
        message = "The run could not be stopped on your machine."
      } else {
        successMessage = "Stop requested — the run is being cancelled."
      }
    } catch {
      message = error.localizedDescription
    }
  }

  private func pull() async {
    busy = true
    message = nil
    successMessage = nil
    defer { busy = false }
    do {
      let result = try await syncService.pullCursorCloudAgentIntoLane(agentId: entry.agent.agentId)
      successMessage = result.status == "created_lane"
        ? "Created lane '\(result.laneName)' and merged \(result.mergedBranch)."
        : "Merged \(result.mergedBranch) into '\(result.laneName)'."
    } catch {
      message = error.localizedDescription
    }
  }
}
