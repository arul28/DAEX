import SwiftUI
import UIKit

/// This controller lives for one sheet and never creates a Work session.
@MainActor
private final class ClaudeLoginTerminal: ObservableObject {
  @Published var terminal = TerminalSessionController()
  @Published var link: URL?
  @Published var status = "Starting Claude…"
  @Published var signedIn = false
  @Published var email: String?
  @Published var ready = false
  private var output = ""
  private var pending = ""
  private var size: (Int, Int)?
  private var verifyAt = Date.distantPast

  func focus() {
    verifyAt = .distantPast
    if ready { terminal.makeTerminalView().becomeFirstResponder() }
  }

  private func append(_ text: String) {
    output = String((output + text).suffix(131072))
    let clean = output
      .replacingOccurrences(of: #"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)"#, with: "", options: .regularExpression)
      .replacingOccurrences(of: #"\x1b\[[0-?]*[ -/]*[@-~]"#, with: "", options: .regularExpression)
      .replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
    let lines = clean.components(separatedBy: "\n")
    for i in lines.indices.reversed() {
      guard let match = lines[i].range(of: #"https://[^\s<>"']*"#, options: [.regularExpression, .caseInsensitive]) else { continue }
      var raw = String(lines[i][match])
      var j = i + 1
      while j < lines.count {
        let part = lines[j].trimmingCharacters(in: .whitespaces)
        guard part.range(of: #"^[\w%&+./=?#~:-]+$"#, options: .regularExpression) != nil else { break }
        raw += part
        j += 1
      }
      guard j < lines.count - 1 || (j < lines.count && !lines[j].isEmpty),
            raw.range(of: #"%[\da-f]?$"#, options: [.regularExpression, .caseInsensitive]) == nil,
            let url = URL(string: raw), let host = url.host?.lowercased(), url.query != nil,
            url.user == nil, url.password == nil, url.port == nil,
            ["claude.ai", "anthropic.com"].contains(where: { host == $0 || host.hasSuffix("." + $0) }),
            url.path.contains("auth") || url.path.contains("login") else { continue }
      link = url
      return
    }
  }

  func run(host: ProviderAccountsHost, instanceId: String?) async {
    ready = false
    signedIn = false
    email = nil
    output = ""
    link = nil
    pending = ""
    size = nil
    status = "Starting Claude…"
    terminal = TerminalSessionController()
    terminal.configureAuth(input: { [weak self] in self?.pending += $0 },
                           resize: { [weak self] in self?.size = ($0, $1) },
                           output: { [weak self] in self?.append($0) })
    let id: String
    do {
      id = try await host.createAuthTerminal(instanceId: instanceId, cols: 56, rows: 24)
    } catch {
      if !Task.isCancelled { status = "Couldn’t start Claude. Reconnect and tap Restart." }
      return
    }
    defer { Task { try? await host.authTerminal(id, ["dispose": true]) } }
    guard !Task.isCancelled else { return }
    var offset = 0
    var exitChecks = 0
    ready = true
    focus()
    while !Task.isCancelled {
      var request: [String: Any] = ["offset": offset]
      if let (cols, rows) = size { request["cols"] = cols; request["rows"] = rows; size = nil }
      if !pending.isEmpty { request["data"] = pending; pending = "" }
      if Date() >= verifyAt {
        request["verify"] = true
        verifyAt = Date().addingTimeInterval(2)
      }
      do {
        let frame = try await host.authTerminal(id, request)
        guard !Task.isCancelled else { return }
        status = "Waiting for Claude to confirm sign-in…"
        if let text = frame["output"] as? String, !text.isEmpty { terminal.feedAuth(text) }
        offset = frame["offset"] as? Int ?? offset
        if frame["verified"] as? Bool == true {
          email = frame["email"] as? String
          ready = false
          signedIn = true
          return
        }
        if let code = frame["exitCode"] as? Int {
          if request["verify"] == nil { verifyAt = .distantPast; continue }
          exitChecks += 1
          if code != 0 || exitChecks >= 3 {
            ready = false
            status = "Sign-in ended. Tap Restart for a new link."
            return
          }
        }
      } catch {
        guard !Task.isCancelled else { return }
        status = "Reconnecting…"
      }
      try? await Task.sleep(for: .milliseconds(180))
    }
  }
}

struct ClaudeTerminalSignInSheet: View {
  let host: ProviderAccountsHost
  let machineName: String
  var instanceId: String? = nil
  var expectedEmail: String? = nil
  let onSignedIn: (String?) -> Void
  @Environment(\.dismiss) private var dismiss
  @Environment(\.scenePhase) private var scenePhase
  @StateObject private var login = ClaudeLoginTerminal()
  @State private var attempt = 0
  @State private var addingKey = false
  @State private var hasStrings = UIPasteboard.general.hasStrings
  @SavedSetting(StreamerMode.key) private var streamerMode = false
  private let accent = Color(red: 217 / 255, green: 119 / 255, blue: 87 / 255)

  private func finish() {
    dismiss()
    onSignedIn(login.email)
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      HStack {
        WorkProviderLogo(provider: "claude", tint: accent, size: 32)
        VStack(alignment: .leading) {
          Text("Sign in to Claude").font(.headline)
          Text(machineName).font(.caption).foregroundStyle(.secondary)
        }
        Spacer()
        Button { dismiss() } label: { Image(systemName: "xmark") }.accessibilityLabel("Close")
      }
      if login.signedIn {
        Spacer()
        if let expectedEmail, let email = login.email, email.lowercased() != expectedEmail.lowercased() {
          Text(streamerMode ? "A different account signed in." : "Signed in as \(email) instead of \(expectedEmail).")
          HStack {
            Button("Try again") { attempt += 1 }
            Button("Keep", action: finish).buttonStyle(.borderedProminent)
          }
        } else {
          Label("Signed in to Claude", systemImage: "checkmark.circle.fill").foregroundStyle(.green)
            .task {
              try? await Task.sleep(for: .milliseconds(1400))
              if !Task.isCancelled { finish() }
            }
        }
        Spacer()
      } else {
        if let expectedEmail, !streamerMode { Text("Use \(expectedEmail)").font(.caption).foregroundStyle(.secondary) }
        HStack {
          Link("Open claude.ai", destination: login.link ?? URL(string: "https://claude.ai")!)
            .buttonStyle(.borderedProminent)
          Button("Copy") { UIPasteboard.general.string = login.link?.absoluteString }.buttonStyle(.bordered)
        }
        .disabled(login.link == nil || !login.ready)
        SwiftTermSessionView(controller: login.terminal)
          .id(ObjectIdentifier(login.terminal))
          .adeReplayMasked()
          .frame(maxWidth: .infinity, maxHeight: .infinity)
          .clipShape(RoundedRectangle(cornerRadius: 10))
        HStack(alignment: .firstTextBaseline, spacing: 12) {
          Text(login.status)
          Spacer(minLength: 0)
          Button("Use API key instead") { addingKey = true }
            .fixedSize(horizontal: true, vertical: false)
        }
        .font(.caption)
        .foregroundStyle(.secondary)
      }
    }
    .padding(.horizontal, 14)
    .padding(.top, 20)
    .tint(accent)
    .safeAreaInset(edge: .bottom) {
      if !login.signedIn {
        ViewThatFits(in: .horizontal) {
          keys
          ScrollView(.horizontal, showsIndicators: false) { keys }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(.bar)
      }
    }
    .presentationDetents([.large])
    .onChange(of: scenePhase) { _, phase in
      if phase == .active { hasStrings = UIPasteboard.general.hasStrings; login.focus() }
    }
    .onReceive(NotificationCenter.default.publisher(for: UIPasteboard.changedNotification)) { _ in
      hasStrings = UIPasteboard.general.hasStrings
    }
    .sheet(isPresented: $addingKey) {
      ProviderSignInKeySheet(provider: "claude", host: host, onSaved: { dismiss() })
    }
    .task(id: addingKey ? nil : attempt) {
      if !addingKey { await login.run(host: host, instanceId: instanceId) }
    }
  }

  private var keys: some View {
    HStack(spacing: 5) {
      Group {
        Button("Paste into terminal") {
          login.terminal.pasteFromClipboard()
          login.focus()
        }
        .buttonStyle(.borderedProminent).buttonBorderShape(.capsule)
        .tint(hasStrings ? accent : Color.secondary)
        Button("↵") { login.terminal.enqueueInput("\r") }.accessibilityLabel("Return")
        Button("↑") { login.terminal.enqueueInput("\u{1b}[A") }.accessibilityLabel("Up")
        Button("↓") { login.terminal.enqueueInput("\u{1b}[B") }.accessibilityLabel("Down")
        Button("Focus") { login.focus() }
      }.disabled(!login.ready)
      Button("Restart") { attempt += 1 }
    }
    .buttonStyle(.bordered).controlSize(.small).font(.caption.weight(.semibold))
  }
}
