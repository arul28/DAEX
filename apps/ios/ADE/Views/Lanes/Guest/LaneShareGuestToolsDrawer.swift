import os
import SwiftUI

private let laneShareToolsLog = Logger(subsystem: "com.ade.ios", category: "laneShareGuestTools")

// The shared lane's tools on the phone: chats, git, files, CLI and move, in
// one segmented sheet (like the Work tools drawer). Mirrors the panes of
// desktop `LaneShareGuestPage.tsx`; each tab shows only what the guest's
// rights allow, and every read goes over the guest connection.

struct LaneShareGuestToolsDrawer: View {
  let onMove: () -> Void
  @Environment(\.dismiss) private var dismiss
  @State private var tab: Tab = .chats

  private var store: LaneShareGuestStore { .shared }

  enum Tab: String, CaseIterable, Identifiable {
    case chats, git, files, cli, move
    var id: String { rawValue }
    var title: String {
      switch self {
      case .chats: return "Chats"
      case .git: return "Git"
      case .files: return "Files"
      case .cli: return "CLI"
      case .move: return "Move"
      }
    }
    var symbol: String {
      switch self {
      case .chats: return "bubble.left.and.bubble.right"
      case .git: return "arrow.triangle.branch"
      case .files: return "doc.text"
      case .cli: return "terminal"
      case .move: return "arrow.left.arrow.right"
      }
    }
  }

  private var tabs: [Tab] {
    let rights = store.rights
    var tabs: [Tab] = [.chats]
    if rights?.tool("git") == true || rights?.tool("diff") == true || rights?.tool("pr") == true {
      tabs.append(.git)
    }
    if rights?.tool("file") == true { tabs.append(.files) }
    if rights?.see.cliSessions == true || rights?.see.shells == true { tabs.append(.cli) }
    if store.guestState?.mayMove == true || store.activeMove != nil { tabs.append(.move) }
    return tabs
  }

  var body: some View {
    NavigationStack {
      VStack(spacing: 0) {
        if tabs.count > 1 {
          LaneShareGuestToolTabs(selection: $tab, tabs: tabs)
            .padding(.horizontal, 16)
            .padding(.top, 6)
            .padding(.bottom, 4)
        }
        Group {
          switch tab {
          case .chats: LaneShareGuestChatsTab(onPicked: { dismiss() })
          case .git: LaneShareGuestGitTab()
          case .files: LaneShareGuestFilesTab()
          case .cli: LaneShareGuestCliTab()
          case .move: LaneShareGuestMoveTab(onMove: onMove)
          }
        }
        .transition(.opacity)
      }
      .animation(.easeInOut(duration: 0.18), value: tab)
      .background(ADEColor.pageBackground)
      .navigationTitle(store.activeLaneName)
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button(role: .close) { dismiss() }
        }
      }
    }
    .presentationDetents([.medium, .large])
    .presentationDragIndicator(.visible)
    .onChange(of: tabs, initial: true) { _, next in
      if !next.contains(tab) { tab = .chats }
    }
  }
}

/// The drawer's tabs as one tactile track: a raised thumb springs between
/// them, each tab its glyph and name.
private struct LaneShareGuestToolTabs: View {
  @Binding var selection: LaneShareGuestToolsDrawer.Tab
  let tabs: [LaneShareGuestToolsDrawer.Tab]
  @Namespace private var thumb
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.colorScheme) private var colorScheme

  var body: some View {
    HStack(spacing: 2) {
      ForEach(tabs) { tab in
        let selected = tab == selection
        Button {
          guard !selected else { return }
          LaneShareMotion.selectionHaptic()
          selection = tab
        } label: {
          HStack(spacing: 5) {
            Image(systemName: tab.symbol)
              .font(.system(size: 11, weight: .semibold))
            Text(tab.title)
              .font(.system(size: 12.5, weight: selected ? .semibold : .medium))
          }
          .lineLimit(1)
          .minimumScaleFactor(0.75)
          .foregroundStyle(selected ? ADEColor.textPrimary : ADEColor.textSecondary)
          .padding(.horizontal, 4)
          .frame(maxWidth: .infinity, minHeight: 34)
          .background {
            if selected {
              let shape = RoundedRectangle(cornerRadius: 9, style: .continuous)
              shape
                .fill(ADEKit.surface)
                .overlay(shape.strokeBorder(ADEKit.edge, lineWidth: 0.75))
                .shadow(color: .black.opacity(colorScheme == .dark ? 0.4 : 0.07), radius: 5, y: 2)
                .matchedGeometryEffect(id: "toolThumb", in: thumb)
            }
          }
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(tab.title)
        .accessibilityAddTraits(selected ? [.isSelected] : [])
      }
    }
    .padding(3)
    .background(ADEKit.track, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    .animation(reduceMotion ? .easeInOut(duration: 0.15) : LaneShareMotion.select, value: selection)
  }
}

// MARK: - Chats

private struct LaneShareGuestChatsTab: View {
  let onPicked: () -> Void
  @State private var starting = false
  @State private var errorText: String?

  private var store: LaneShareGuestStore { .shared }

  var body: some View {
    List {
      if store.chatSessions.isEmpty {
        Text("No chats yet.")
          .font(.system(size: 14))
          .foregroundStyle(ADEColor.textSecondary)
          .adeSettingsListRow()
      }
      ForEach(store.chatSessions) { session in
        let current = session.sessionId == store.activeChatSessionId
        Button {
          LaneShareMotion.selectionHaptic()
          store.selectChatSession(session.sessionId)
          onPicked()
        } label: {
          HStack(spacing: 12) {
            Image(systemName: session.kind == .subagent ? "arrow.triangle.branch" : "bubble.left")
              .font(.system(size: 13, weight: .semibold))
              .foregroundStyle(current ? ADEColor.accent : ADEColor.textSecondary)
              .frame(width: 32, height: 32)
              .background(Circle().fill((current ? ADEColor.accent : ADEColor.textPrimary).opacity(current ? 0.12 : 0.05)))
            VStack(alignment: .leading, spacing: 2) {
              Text(session.title.isEmpty ? "Chat" : session.title)
                .font(.system(size: 15, weight: current ? .semibold : .regular))
                .foregroundStyle(ADEColor.textPrimary)
                .lineLimit(1)
              HStack(spacing: 6) {
                if session.active {
                  LaneSharePresenceDot(size: 5)
                }
                Text(session.statusLabel)
                  .font(.system(size: 12))
                  .foregroundStyle(session.active ? ADEColor.successText : ADEColor.textSecondary)
              }
            }
            Spacer(minLength: 6)
            if let model = workKnownModelDisplayName(session.modelId) {
              Text(model)
                .font(.system(size: 11.5, weight: .medium))
                .foregroundStyle(ADEColor.textSecondary)
                .lineLimit(1)
                .padding(.horizontal, 8)
                .padding(.vertical, 3)
                .background(Capsule().fill(ADEColor.textPrimary.opacity(0.06)))
            }
            if current {
              Image(systemName: "checkmark")
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(ADEColor.accent)
            }
          }
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .adeSettingsListRow()
      }
      if store.rights?.run.startChats == true {
        Button {
          Task { await newChat() }
        } label: {
          Label(starting ? "Starting…" : "New chat", systemImage: "plus.bubble")
            .font(.system(size: 15, weight: .medium))
            .foregroundStyle(ADEColor.accentText)
        }
        .disabled(starting)
        .adeSettingsListRow()
      }
      if let errorText {
        Text(errorText)
          .font(.footnote)
          .foregroundStyle(ADEColor.warningText)
      }
    }
    .adeSettingsList()
    .refreshable {
      do {
        _ = try await store.refreshSessions()
      } catch {
        laneShareToolsLog.warning("guest tools drawer refreshSessions failed: \(error.localizedDescription, privacy: .public)")
      }
    }
  }

  private func newChat() async {
    starting = true
    defer { starting = false }
    do {
      try await store.startNewChat(
        modelId: store.allowedModels.first,
        reasoningEffort: store.allowedReasoningLevels.first,
        permissionMode: store.allowedPermissionModes.first
      )
      onPicked()
    } catch {
      errorText = laneShareGuestProblemFromError(error).message
    }
  }
}

// MARK: - Files

private struct LaneShareGuestFilesTab: View {
  @State private var query = ""
  @State private var mode: SearchMode = .name
  @State private var nameHits: [LaneShareGuestQuickOpenEntry] = []
  @State private var textHits: [LaneShareGuestFileSearchMatch] = []
  @State private var errorText: String?
  @State private var loading = false

  private var store: LaneShareGuestStore { .shared }

  enum SearchMode: String, CaseIterable {
    case name = "Name"
    case text = "Text"
  }

  var body: some View {
    List {
      Section {
        ADEKitSegmented(selection: $mode, options: SearchMode.allCases.map { (value: $0, title: $0.rawValue) })
          .listRowBackground(Color.clear)
          .listRowInsets(EdgeInsets(top: 0, leading: 0, bottom: 0, trailing: 0))
      }
      if trimmedQuery.isEmpty {
        if loading && store.fileTree.isEmpty {
          HStack { Spacer(); ProgressView(); Spacer() }
        }
        ForEach(store.fileTree) { node in
          LaneShareGuestTreeRow(node: node, depth: 0)
        }
      } else if mode == .name {
        ForEach(nameHits) { hit in
          NavigationLink {
            LaneShareGuestFileViewer(path: hit.path)
          } label: {
            VStack(alignment: .leading, spacing: 2) {
              Text(hit.name)
                .font(.system(size: 14))
                .foregroundStyle(ADEColor.textPrimary)
              Text(hit.path)
                .font(.system(size: 11.5, design: .monospaced))
                .foregroundStyle(ADEColor.textMuted)
                .lineLimit(1)
                .truncationMode(.head)
            }
          }
        }
      } else {
        ForEach(textHits) { hit in
          NavigationLink {
            LaneShareGuestFileViewer(path: hit.path, line: hit.line)
          } label: {
            VStack(alignment: .leading, spacing: 2) {
              Text("\(hit.path):\(hit.line)")
                .font(.system(size: 11.5, design: .monospaced))
                .foregroundStyle(ADEColor.textMuted)
                .lineLimit(1)
                .truncationMode(.head)
              Text(hit.preview.trimmingCharacters(in: .whitespaces))
                .font(.system(size: 13, design: .monospaced))
                .foregroundStyle(ADEColor.textPrimary)
                .lineLimit(2)
            }
          }
        }
      }
      if let errorText {
        Text(errorText)
          .font(.footnote)
          .foregroundStyle(ADEColor.warningText)
      }
    }
    .adeSettingsList()
    .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: mode == .name ? "Go to file" : "Search in files")
    .task {
      guard store.fileTree.isEmpty else { return }
      loading = true
      defer { loading = false }
      do {
        try await store.loadFileTree()
      } catch {
        errorText = laneShareGuestProblemFromError(error).message
      }
    }
    .task(id: "\(mode.rawValue)|\(trimmedQuery)") {
      let expectedQuery = trimmedQuery
      let expectedMode = mode
      guard !expectedQuery.isEmpty else {
        nameHits = []
        textHits = []
        errorText = nil
        return
      }
      try? await Task.sleep(for: .milliseconds(250))
      guard !Task.isCancelled, trimmedQuery == expectedQuery, mode == expectedMode else { return }
      do {
        if expectedMode == .name {
          let hits = try await store.quickOpenFiles(query: expectedQuery)
          guard !Task.isCancelled, trimmedQuery == expectedQuery, mode == expectedMode else { return }
          nameHits = hits
        } else {
          let hits = try await store.searchFiles(query: expectedQuery)
          guard !Task.isCancelled, trimmedQuery == expectedQuery, mode == expectedMode else { return }
          textHits = hits
        }
        errorText = nil
      } catch {
        guard !Task.isCancelled, trimmedQuery == expectedQuery, mode == expectedMode else { return }
        errorText = laneShareGuestProblemFromError(error).message
      }
    }
  }

  private var trimmedQuery: String { query.trimmingCharacters(in: .whitespacesAndNewlines) }
}

/// A folder opens in place (children read on demand); a file opens the viewer.
private struct LaneShareGuestTreeRow: View {
  let node: FileTreeNode
  let depth: Int
  @State private var expanded = false
  @State private var children: [FileTreeNode]?
  @State private var loadError: String?

  private var store: LaneShareGuestStore { .shared }
  private var isFolder: Bool { node.type == "directory" || node.type == "dir" || node.type == "folder" }

  var body: some View {
    if isFolder {
      Button {
        expanded.toggle()
        if expanded && children == nil {
          Task { await loadChildren() }
        }
      } label: {
        label(symbol: expanded ? "folder.fill" : "folder", chevron: expanded ? "chevron.down" : "chevron.right")
      }
      .buttonStyle(.plain)
      if expanded {
        if let children {
          ForEach(children) { child in
            LaneShareGuestTreeRow(node: child, depth: depth + 1)
          }
        } else if let loadError {
          HStack(spacing: 8) {
            Text(loadError)
              .font(.caption)
              .foregroundStyle(ADEColor.warningText)
            Spacer(minLength: 4)
            Button("Retry") {
              Task { await loadChildren() }
            }
            .font(.caption.weight(.semibold))
            .buttonStyle(.plain)
            .foregroundStyle(ADEColor.accentText)
          }
          .padding(.leading, CGFloat(depth + 1) * 14)
        } else {
          ProgressView().padding(.leading, CGFloat(depth + 1) * 14)
        }
      }
    } else {
      NavigationLink {
        LaneShareGuestFileViewer(path: node.path)
      } label: {
        label(symbol: "doc.text", chevron: nil)
      }
    }
  }

  private func loadChildren() async {
    loadError = nil
    if let inline = node.children, !inline.isEmpty {
      children = inline
      return
    }
    do {
      children = try await store.listFileTreeChildren(parentPath: node.path)
    } catch {
      laneShareToolsLog.warning("listFileTreeChildren failed path=\(node.path, privacy: .public) error=\(error.localizedDescription, privacy: .public)")
      loadError = laneShareGuestProblemFromError(error).message
    }
  }

  private func label(symbol: String, chevron: String?) -> some View {
    HStack(spacing: 8) {
      if let chevron {
        Image(systemName: chevron)
          .font(.system(size: 9, weight: .bold))
          .foregroundStyle(ADEColor.textMuted)
          .frame(width: 10)
      } else {
        Color.clear.frame(width: 10, height: 1)
      }
      Image(systemName: symbol)
        .font(.system(size: 13))
        .foregroundStyle(isFolder ? ADEColor.accent : ADEColor.textMuted)
      Text(node.name)
        .font(.system(size: 14))
        .foregroundStyle(ADEColor.textPrimary)
        .lineLimit(1)
      Spacer(minLength: 0)
    }
    .padding(.leading, CGFloat(depth) * 14)
    .contentShape(Rectangle())
  }
}

/// A read-only file, with line numbers.
private struct LaneShareGuestFileViewer: View {
  let path: String
  var line: Int? = nil
  @State private var blob: SyncFileBlob?
  @State private var errorText: String?

  private var store: LaneShareGuestStore { .shared }

  var body: some View {
    Group {
      if let blob {
        if blob.isBinary || blob.contentOmitted == true {
          Text(blob.omittedReason ?? "Cannot display file as text.")
            .foregroundStyle(ADEColor.textMuted)
            .padding()
        } else {
          let allLines = blob.content.split(separator: "\n", omittingEmptySubsequences: false)
          let maxVisibleLines = 6_000
          let startIndex: Int = {
            guard allLines.count > maxVisibleLines, let targetLine = line, targetLine > 0 else { return 0 }
            let targetZero = min(targetLine - 1, allLines.count - 1)
            let half = maxVisibleLines / 2
            return max(0, min(targetZero - half, allLines.count - maxVisibleLines))
          }()
          let endIndex = min(allLines.count, startIndex + maxVisibleLines)
          let visibleLines = allLines[startIndex..<endIndex].enumerated().map {
            (lineNumber: startIndex + $0.offset + 1, text: $0.element)
          }
          ScrollViewReader { proxy in
            ScrollView([.vertical, .horizontal]) {
              LazyVStack(alignment: .leading, spacing: 0) {
                ForEach(visibleLines, id: \.lineNumber) { entry in
                  let current = entry.lineNumber == line
                  HStack(alignment: .firstTextBaseline, spacing: 12) {
                    Text("\(entry.lineNumber)")
                      .font(.system(size: 11, weight: current ? .semibold : .regular, design: .monospaced))
                      .foregroundStyle(current ? ADEColor.accentText : ADEColor.textMuted.opacity(0.8))
                      .frame(width: 40, alignment: .trailing)
                    Text(entry.text.isEmpty ? " " : String(entry.text))
                      .font(.system(size: 12, design: .monospaced))
                      .foregroundStyle(ADEColor.textPrimary)
                  }
                  .padding(.horizontal, 8)
                  .padding(.vertical, 0.5)
                  .frame(maxWidth: .infinity, alignment: .leading)
                  .background(current ? ADEColor.accent.opacity(0.12) : Color.clear)
                  .overlay(alignment: .leading) {
                    if current {
                      Rectangle().fill(ADEColor.accent).frame(width: 2.5)
                    }
                  }
                  .id(entry.lineNumber)
                }
              }
              .padding(.vertical, 10)
              .textSelection(.enabled)
            }
            .background(ADEColor.recessedBackground)
            .onAppear {
              if let line { proxy.scrollTo(line, anchor: .center) }
            }
          }
        }
      } else if let errorText {
        Text(errorText)
          .foregroundStyle(ADEColor.warningText)
          .padding()
      } else {
        ProgressView()
      }
    }
    .background(ADEColor.pageBackground)
    .navigationTitle((path as NSString).lastPathComponent)
    .navigationBarTitleDisplayMode(.inline)
    .task {
      do {
        blob = try await store.readFile(path: path)
      } catch {
        errorText = laneShareGuestProblemFromError(error).message
      }
    }
  }
}

// MARK: - CLI

private struct LaneShareGuestCliTab: View {
  private var store: LaneShareGuestStore { .shared }

  var body: some View {
    let sessions = store.cliSessions + store.shellSessions
    List {
      if sessions.isEmpty {
        Text("No terminals yet.")
          .font(.system(size: 14))
          .foregroundStyle(ADEColor.textSecondary)
          .adeSettingsListRow()
      }
      ForEach(sessions) { session in
        let running = session.statusLabel == "Running"
        NavigationLink {
          LaneShareGuestTerminalView(session: session)
        } label: {
          HStack(spacing: 12) {
            Image(systemName: session.kind == .shell ? "terminal" : "apple.terminal")
              .font(.system(size: 13, weight: .semibold))
              .foregroundStyle(ADEColor.textSecondary)
              .frame(width: 32, height: 32)
              .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(ADEColor.textPrimary.opacity(0.06)))
            VStack(alignment: .leading, spacing: 2) {
              Text(session.title.isEmpty ? "Terminal" : session.title)
                .font(.system(size: 15, weight: .medium))
                .foregroundStyle(ADEColor.textPrimary)
                .lineLimit(1)
              HStack(spacing: 6) {
                if running { LaneSharePresenceDot(size: 5) }
                Text(session.statusLabel)
                  .font(.system(size: 12))
                  .foregroundStyle(running ? ADEColor.successText : ADEColor.textSecondary)
              }
            }
            Spacer(minLength: 0)
          }
        }
        .adeSettingsListRow()
      }
    }
    .adeSettingsList()
    .refreshable {
      do {
        _ = try await store.refreshSessions()
      } catch {
        laneShareToolsLog.warning("guest tools drawer refreshSessions failed: \(error.localizedDescription, privacy: .public)")
      }
    }
  }
}

/// A CLI's live transcript, and one typed line at a time when the host allows it.
private struct LaneShareGuestTerminalView: View {
  let session: LaneShareGuestSession
  @State private var line = ""
  @State private var errorText: String?
  @State private var sending = false

  private var store: LaneShareGuestStore { .shared }
  private var mayType: Bool { store.rights?.run.typeInCliSessions == true && session.kind == .cli }

  var body: some View {
    let transcript = laneShareGuestStripAnsi(store.terminalTranscriptBySession[session.sessionId] ?? "")
    let exitCode = store.terminalExitCodeBySession[session.sessionId]
    VStack(spacing: 0) {
      ScrollViewReader { proxy in
        ScrollView([.vertical, .horizontal]) {
          VStack(alignment: .leading, spacing: 0) {
            Text(transcript.isEmpty ? "Waiting for output…" : String(transcript.suffix(120_000)))
              .font(.system(size: 11.5, design: .monospaced))
              .lineSpacing(2)
              .foregroundStyle(transcript.isEmpty ? ADEColor.textMuted : ADEColor.textPrimary)
              .textSelection(.enabled)
              .padding(12)
            if let exitCode {
              Text("Exited with code \(exitCode)")
                .font(.system(size: 11.5))
                .foregroundStyle(ADEColor.textMuted)
                .padding(.horizontal, 12)
            }
            Color.clear.frame(height: 1).id("terminal-bottom")
          }
        }
        .defaultScrollAnchor(.bottom)
        .onChange(of: transcript.count) { _, _ in proxy.scrollTo("terminal-bottom", anchor: .bottom) }
      }
      .background(ADEColor.recessedBackground)
      inputBar
    }
    .navigationTitle(session.title.isEmpty ? "Terminal" : session.title)
    .navigationBarTitleDisplayMode(.inline)
    .onAppear { store.selectTerminalSession(session.sessionId) }
    .onDisappear {
      if store.activeTerminalSessionId == session.sessionId { store.selectTerminalSession(nil) }
    }
  }

  @ViewBuilder
  private var inputBar: some View {
    if mayType {
      if store.cliTyping.available {
        VStack(alignment: .leading, spacing: 4) {
          HStack(spacing: 8) {
            HStack(spacing: 8) {
              Text("›")
                .font(.system(size: 15, weight: .semibold, design: .monospaced))
                .foregroundStyle(ADEColor.accent)
                .accessibilityHidden(true)
              TextField("Type a line", text: $line)
                .font(.system(size: 14, design: .monospaced))
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .submitLabel(.send)
                .onSubmit { Task { await send() } }
            }
            .padding(.horizontal, 12)
            .frame(minHeight: 40)
            .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(ADEColor.recessedBackground))
            .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(ADEKit.edge, lineWidth: 0.75))
            Button {
              Task { await send() }
            } label: {
              Image(systemName: "return")
                .font(.system(size: 14, weight: .bold))
                .foregroundStyle(.white)
                .frame(width: 36, height: 36)
                .background(Circle().fill(line.isEmpty ? ADEColor.textMuted.opacity(0.35) : ADEColor.accent))
                .contentShape(Circle())
            }
            .buttonStyle(.plain)
            .disabled(sending || line.isEmpty)
            .animation(LaneShareMotion.select, value: line.isEmpty)
            .accessibilityLabel("Send line")
          }
          if let errorText {
            Text(errorText)
              .font(.caption)
              .foregroundStyle(ADEColor.warningText)
          }
        }
        .padding(10)
        .background(.bar)
      } else {
        Text("CLI typing isn't available on this computer.")
          .font(.system(size: 12))
          .foregroundStyle(ADEColor.textMuted)
          .frame(maxWidth: .infinity)
          .padding(10)
          .background(.bar)
      }
    }
  }

  private func send() async {
    guard !line.isEmpty, !sending else { return }
    sending = true
    defer { sending = false }
    do {
      try await store.sendTerminalLine(sessionId: session.sessionId, line: line)
      line = ""
      errorText = nil
    } catch {
      errorText = laneShareGuestProblemFromError(error).message
    }
  }
}

private let laneShareGuestAnsiPattern = try? NSRegularExpression(
  pattern: "\u{1B}(?:\\[[0-?]*[ -/]*[@-~]|\\][^\u{07}\u{1B}]*(?:\u{07}|\u{1B}\\\\)|[@-Z\\\\-_])"
)

/// Terminal text without color and cursor codes.
func laneShareGuestStripAnsi(_ text: String) -> String {
  guard !text.isEmpty, text.contains("\u{1B}"), let pattern = laneShareGuestAnsiPattern else {
    return text.replacingOccurrences(of: "\r\n", with: "\n")
  }
  let range = NSRange(text.startIndex..., in: text)
  return pattern.stringByReplacingMatches(in: text, range: range, withTemplate: "")
    .replacingOccurrences(of: "\r\n", with: "\n")
}

// MARK: - Move

private struct LaneShareGuestMoveTab: View {
  let onMove: () -> Void

  private var store: LaneShareGuestStore { .shared }

  var body: some View {
    List {
      Section {
        HStack(alignment: .top, spacing: 12) {
          Image(systemName: "arrow.left.arrow.right")
            .font(.system(size: 13, weight: .semibold))
            .foregroundStyle(ADEColor.accent)
            .frame(width: 32, height: 32)
            .background(Circle().fill(ADEColor.accent.opacity(0.12)))
            .accessibilityHidden(true)
          if let move = store.activeMove, !move.stage.isFinal {
            Text(move.direction == .toGuest
              ? "\(StreamerMode.participant(move.starterName ?? store.activeOwnerName)) wants to move “\(move.chatTitle ?? "a chat")” to you"
              : "Moving “\(move.chatTitle ?? "a chat")” to \(store.visibleOwnerName)")
              .font(.system(size: 14.5, weight: .medium))
              .foregroundStyle(ADEColor.textPrimary)
              .fixedSize(horizontal: false, vertical: true)
          } else {
            Text("Move a chat with its branch and history between computers.")
              .font(.system(size: 14))
              .foregroundStyle(ADEColor.textSecondary)
              .fixedSize(horizontal: false, vertical: true)
          }
        }
        .adeSettingsListRow()
        Button {
          ADEHaptics.light()
          onMove()
        } label: {
          Text("Move chat")
        }
        .buttonStyle(LaneShareTactileButtonStyle(prominent: true, wide: true))
        .listRowBackground(Color.clear)
        .listRowInsets(EdgeInsets(top: 4, leading: 0, bottom: 0, trailing: 0))
      }
      if let outcome = store.moveOutcomeMessage {
        Label(StreamerMode.notice(outcome), systemImage: "checkmark.circle.fill")
          .font(.footnote)
          .foregroundStyle(ADEColor.successText)
          .listRowBackground(Color.clear)
      }
    }
    .adeSettingsList()
  }
}
