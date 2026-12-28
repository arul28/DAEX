import SwiftUI
import UIKit

func claudeLoginURL(in output: String) -> URL? {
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
    guard j < lines.count,
          j < lines.count - 1 || !lines[j].trimmingCharacters(in: .whitespaces).isEmpty,
          raw.range(of: #"%[\da-f]?$"#, options: [.regularExpression, .caseInsensitive]) == nil,
          let url = URL(string: raw), let host = url.host?.lowercased(), url.query != nil,
          url.user == nil, url.password == nil, url.port == nil,
          ["claude.ai", "anthropic.com"].contains(where: { host == $0 || host.hasSuffix("." + $0) }),
          url.path.contains("auth") || url.path.contains("login") else { continue }
    return url
  }
  return nil
}

func codexDeviceAuthPrompt(in output: String) -> (url: URL?, code: String?) {
  let normalized = output
    .replacingOccurrences(of: #"\x1b\[\d*(?:;\d*)?[Hf]"#, with: "\n", options: .regularExpression)
    .replacingOccurrences(of: #"\x1b\[\d*[ABEFde]"#, with: "\n", options: .regularExpression)
    .replacingOccurrences(of: #"\x1b\[\d*[CDGa`]"#, with: " ", options: .regularExpression)
    .replacingOccurrences(of: #"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)"#, with: "", options: .regularExpression)
    .replacingOccurrences(of: #"\x1b\[[0-?]*[ -/]*[@-~]"#, with: "", options: .regularExpression)
    .replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
  let lines = normalized.components(separatedBy: "\n")
  let codeExact = #"^[A-Z0-9]{4}-[A-Z0-9]{4,6}$"#

  var foundURL: URL?
  for i in lines.indices.reversed() where i < lines.count - 1 {
    guard let match = lines[i].range(of: #"https://[^\s<>"']*"#, options: [.regularExpression, .caseInsensitive]) else { continue }
    var raw = String(lines[i][match])
    var j = i + 1
    while j < lines.count {
      let part = lines[j].trimmingCharacters(in: .whitespaces)
      guard !part.isEmpty,
            part.range(of: codeExact, options: .regularExpression) == nil,
            part.range(of: #"^[\w%&+./=?#~:-]+$"#, options: .regularExpression) != nil else { break }
      raw += part
      j += 1
    }
    guard j < lines.count,
          j < lines.count - 1 || !lines[j].trimmingCharacters(in: .whitespaces).isEmpty,
          raw.range(of: #"%[\da-f]?$"#, options: [.regularExpression, .caseInsensitive]) == nil else { continue }
    raw = raw.replacingOccurrences(of: #"[).,;\]]+$"#, with: "", options: .regularExpression)
    guard let url = URL(string: raw), let host = url.host?.lowercased(),
          url.user == nil, url.password == nil, url.port == nil,
          ["openai.com", "chatgpt.com"].contains(where: { host == $0 || host.hasSuffix("." + $0) }),
          host.hasPrefix("auth.") || url.path.range(of: #"(?:device|auth|login|codex|oauth)"#, options: [.regularExpression, .caseInsensitive]) != nil else {
      continue
    }
    foundURL = url
    break
  }

  var foundCode: String?
  if lines.count > 1 {
    let completed = lines.dropLast().joined(separator: "\n")
      .replacingOccurrences(of: #"https://[^\s<>"']+"#, with: " ", options: [.regularExpression, .caseInsensitive])
    if let regex = try? NSRegularExpression(pattern: #"\b[A-Z0-9]{4}-[A-Z0-9]{4,6}\b"#) {
      let range = NSRange(completed.startIndex..., in: completed)
      if let last = regex.matches(in: completed, range: range).last,
         let swiftRange = Range(last.range, in: completed) {
        foundCode = String(completed[swiftRange])
      }
    }
  }
  if foundCode == nil, let foundURL, let comps = URLComponents(url: foundURL, resolvingAgainstBaseURL: false) {
    if let param = comps.queryItems?.first(where: { $0.name == "user_code" })?.value?.trimmingCharacters(in: .whitespaces),
       param.range(of: codeExact, options: .regularExpression) != nil {
      foundCode = param
    }
  }
  return (foundURL, foundCode)
}

func isStaleProviderAccountError(_ error: Error) -> Bool {
  error.localizedDescription.range(
    of: #"This (?:Claude|Codex) account is no longer available\."#,
    options: [.regularExpression, .caseInsensitive]
  ) != nil
}

func translateAuthTerminalStartError(provider: String, error: Error, fallback: String) -> String {
  let message = error.localizedDescription.trimmingCharacters(in: .whitespacesAndNewlines)
  let nsError = error as NSError
  let code = nsError.userInfo["ADEErrorCode"] as? String
  let unsupported = code == "unsupported_action"
    || message.range(of: #"Choose a Claude account on this computer\."#, options: [.regularExpression, .caseInsensitive]) != nil
    || message.range(of: #"cannot do this from the phone yet|unknown action"#, options: [.regularExpression, .caseInsensitive]) != nil
  if provider == "codex", unsupported {
    return "That computer runs an older \(Brand.name) that can’t sign in to Codex here. Update \(Brand.name) on it, then try again."
  }
  return message.isEmpty ? fallback : message
}

func lastMeaningfulCliErrorLine(in output: String) -> String? {
  let clean = output
    .replacingOccurrences(of: #"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)"#, with: "", options: .regularExpression)
    .replacingOccurrences(of: #"\x1b\[[0-?]*[ -/]*[@-~]"#, with: "", options: .regularExpression)
    .replacingOccurrences(of: "\r\n", with: "\n")
    .replacingOccurrences(of: "\r", with: "\n")
  let noisePattern = #"^(?:[─━═│┃┌┐└┘├┤┬┴┼╭╮╰╯•·▪▫▸▹▻►⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏\s]+|https?://\S+|[A-Z0-9]{4}-[A-Z0-9]{4,6}|follow these steps.*|1\.\s*open.*|2\.\s*enter.*|enter this one-time code.*|device codes are a common phishing target.*|never share this code.*|continue only if.*|welcome to codex.*|openai.s command-line coding agent|successfully logged in.*|waiting for.*|press enter.*)$"#
  for rawLine in clean.components(separatedBy: "\n").reversed() {
    let line = rawLine
      .trimmingCharacters(in: .whitespacesAndNewlines)
      .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
    if line.count < 4 { continue }
    if line.range(of: noisePattern, options: [.regularExpression, .caseInsensitive]) != nil { continue }
    return line.count > 220 ? String(line.prefix(219)) + "…" : line
  }
  return nil
}

/// Only when the Codex CLI itself says that device-code sign-in was refused:
/// never on a host error (sleep, connection, older app), a network error or a
/// plain exit. Mirrors `signInTransport.ts`.
func isCodexDeviceSettingsHintRelevant(failureKind: String, message: String) -> Bool {
  guard failureKind == "cli-exit", message.range(
    of: #"error sending request|connection|network|dns|certificate|timed? ?out|status:? (?:429|5\d\d)"#,
    options: [.regularExpression, .caseInsensitive]
  ) == nil else { return false }
  return message.range(
    of: #"device.?code|device.?auth|\b403\b|forbidden|disabled|security settings|not enabled|not allowed"#,
    options: [.regularExpression, .caseInsensitive]
  ) != nil
}

/// This controller lives for one sheet and never creates a Work session.
@MainActor
private final class ClaudeLoginTerminal: ObservableObject {
  @Published var terminal = TerminalSessionController()
  @Published var link: URL?
  @Published var deviceCode: String?
  @Published var status = "Starting Claude…"
  @Published var failed = false
  @Published var failureKind = "host-error"
  @Published var signedIn = false
  @Published var email: String?
  @Published var ready = false
  private var provider = "claude"
  private var output = ""
  private var pending = ""
  private var size: (Int, Int)?
  private var verifyAt = Date.distantPast

  private var label: String { provider == "codex" ? "Codex" : "Claude" }

  func focus() {
    verifyAt = .distantPast
    if ready && provider != "codex" { terminal.makeTerminalView().becomeFirstResponder() }
  }

  private func append(_ text: String) {
    output = String((output + text).suffix(131072))
    if provider == "codex" {
      let parsed = codexDeviceAuthPrompt(in: output)
      if let parsedURL = parsed.url { link = parsedURL }
      if let parsedCode = parsed.code { deviceCode = parsedCode }
    } else {
      link = claudeLoginURL(in: output)
    }
  }

  func run(provider: String, host: ProviderAccountsHost, instanceId: String?, fallbackToDefaultAccount: Bool = false) async {
    self.provider = provider
    ready = false
    failed = false
    failureKind = "host-error"
    signedIn = false
    email = nil
    output = ""
    link = nil
    deviceCode = nil
    pending = ""
    size = nil
    status = "Starting \(label)…"
    terminal = TerminalSessionController()
    terminal.configureAuth(input: { [weak self] in self?.pending += $0 },
                           resize: { [weak self] in self?.size = ($0, $1) },
                           output: { [weak self] in self?.append($0) })
    let id: String
    do {
      do {
        id = try await host.createAuthTerminal(provider: provider, instanceId: instanceId, cols: 56, rows: 24)
      } catch {
        if fallbackToDefaultAccount, instanceId != nil, isStaleProviderAccountError(error) {
          id = try await host.createAuthTerminal(provider: provider, instanceId: nil, cols: 56, rows: 24)
        } else {
          throw error
        }
      }
    } catch {
      if !Task.isCancelled {
        failed = true
        failureKind = "host-error"
        status = translateAuthTerminalStartError(
          provider: provider,
          error: error,
          fallback: "Couldn’t start \(label). Reconnect and tap Restart."
        )
      }
      return
    }
    defer { Task { try? await host.authTerminal(id, ["dispose": true]) } }
    guard !Task.isCancelled else { return }
    var offset = 0
    var exitChecks = 0
    var inputSeq = 1
    var batch = ""
    ready = true
    focus()
    while !Task.isCancelled {
      var request: [String: Any] = ["offset": offset]
      if let (cols, rows) = size { request["cols"] = cols; request["rows"] = rows; size = nil }
      // New keystrokes wait behind an unacknowledged batch, even across reconnects.
      if batch.isEmpty { batch = pending; pending = "" }
      if !batch.isEmpty { request["data"] = batch; request["inputSeq"] = inputSeq }
      if Date() >= verifyAt {
        request["verify"] = true
        verifyAt = Date().addingTimeInterval(2)
      }
      do {
        let frame = try await host.authTerminal(id, request)
        guard !Task.isCancelled else { return }
        if !batch.isEmpty { batch = ""; inputSeq += 1 }
        status = "Waiting for \(label) to confirm sign-in…"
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
            failed = true
            failureKind = "cli-exit"
            // -1 is a terminal that is gone and 0 a login that ended well: neither printed an error.
            status = (code > 0 ? lastMeaningfulCliErrorLine(in: output) : nil) ?? "\(label) didn’t finish signing in. Tap Restart for a new link."
            return
          }
        }
      } catch {
        guard !Task.isCancelled else { return }
        status = batch.isEmpty && pending.isEmpty ? "Reconnecting…" : "Connection lost. Retrying your input…"
      }
      try? await Task.sleep(for: .milliseconds(180))
    }
  }
}

struct ClaudeTerminalSignInSheet: View {
  var provider: String = "claude"
  let host: ProviderAccountsHost
  let machineName: String
  var instanceId: String? = nil
  var expectedEmail: String? = nil
  /// False on subscription-only `cli-login:` parent cards where saving an API key cannot release the held CLI.
  var allowApiKey: Bool = true
  /// True for chat/strip/launch recovery so a stale account id falls back once to the machine's default account.
  var fallbackToDefaultAccount: Bool = false
  var onKeySaved: (() -> Void)? = nil
  let onSignedIn: (String?) -> Void
  @Environment(\.dismiss) private var dismiss
  @Environment(\.scenePhase) private var scenePhase
  @StateObject private var login = ClaudeLoginTerminal()
  @State private var attempt = 0
  @State private var finished = false
  @State private var addingKey = false
  @State private var showCodexTerminal = false
  @State private var copiedCode = false
  @State private var hasStrings = UIPasteboard.general.hasStrings
  @SavedSetting(StreamerMode.key) private var streamerMode = false

  private var isCodex: Bool { provider == "codex" }
  private var providerLabel: String { isCodex ? "Codex" : "Claude" }
  private var accent: Color {
    isCodex ? providerTint("codex") : Color(red: 217 / 255, green: 119 / 255, blue: 87 / 255)
  }

  private var matchesAccount: Bool {
    guard let expectedEmail, let email = login.email else { return true }
    return expectedEmail.caseInsensitiveCompare(email) == .orderedSame
  }

  private func finish(keep: Bool = false, savedKey: Bool = false, close: Bool = true) {
    guard !finished else { return }
    finished = true
    if savedKey {
      if let onKeySaved { onKeySaved() } else { onSignedIn(nil) }
    } else if login.signedIn && (keep || matchesAccount) {
      onSignedIn(login.email)
    }
    if close { dismiss() }
  }

  var body: some View {
    let terminalVisible = login.ready && (!isCodex || (showCodexTerminal && !streamerMode))
    VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 6) {
        WorkProviderLogo(provider: provider, tint: accent, size: 24)
        Text("Sign in to \(providerLabel)").font(.subheadline.weight(.semibold)).fixedSize()
        Text("on \(machineName)").font(.caption).foregroundStyle(.secondary).lineLimit(1)
        Spacer(minLength: 0)
        Button { finish() } label: {
          Image(systemName: "xmark").font(.caption.weight(.bold)).frame(width: 30, height: 30)
            .background(.quaternary, in: Circle())
        }
        .foregroundStyle(.secondary).accessibilityLabel("Close")
      }
      if login.signedIn {
        Spacer()
        if let expectedEmail, let email = login.email, email.lowercased() != expectedEmail.lowercased() {
          Text(streamerMode ? "A different account signed in." : "Signed in as \(email) instead of \(expectedEmail).")
          HStack {
            Button("Try again") { attempt += 1 }
            Button("Keep") { finish(keep: true) }.buttonStyle(.borderedProminent)
          }
        } else {
          Label("Signed in to \(providerLabel)", systemImage: "checkmark.circle.fill").foregroundStyle(.green)
            .task {
              try? await Task.sleep(for: .milliseconds(1400))
              if !Task.isCancelled { finish() }
            }
        }
        Spacer()
      } else if login.failed {
        VStack(alignment: .leading, spacing: 10) {
          Text(login.status)
            .font(.subheadline)
            .foregroundStyle(ADEColor.dangerText)
            .fixedSize(horizontal: false, vertical: true)
          if isCodex && isCodexDeviceSettingsHintRelevant(failureKind: login.failureKind, message: login.status) {
            Text("If device code login is disabled, turn it on in [ChatGPT security settings](https://chatgpt.com/#settings/Security) (workspace admins manage this on Business/Enterprise), then tap Restart.")
              .font(.caption)
              .foregroundStyle(.secondary)
              .fixedSize(horizontal: false, vertical: true)
          }
          HStack(spacing: 12) {
            Button("Restart sign-in") { attempt += 1 }
              .buttonStyle(.borderedProminent)
            if allowApiKey {
              Button("Use API key instead") { addingKey = true }
                .font(.caption)
                .foregroundStyle(.secondary)
            }
          }
        }
        .padding(.top, 8)
        Spacer(minLength: 0)
      } else if !login.ready {
        HStack(spacing: 8) {
          ProgressView().controlSize(.small)
          Text(login.status)
            .font(.subheadline)
            .foregroundStyle(.secondary)
        }
        .padding(.top, 12)
        Spacer(minLength: 0)
      } else {
        if let expectedEmail, !streamerMode { Text("Use \(expectedEmail)").font(.caption).foregroundStyle(.secondary) }
        HStack(spacing: 8) {
          Link(destination: login.link ?? URL(string: isCodex ? "https://auth.openai.com/codex/device" : "https://claude.ai")!) {
            Label("Start sign-in", systemImage: "arrow.up.right.square")
              .fixedSize().frame(height: 20)
              .foregroundStyle(isCodex ? .white : Color(red: 25 / 255, green: 17 / 255, blue: 14 / 255))
          }
          .buttonStyle(.borderedProminent).buttonBorderShape(.capsule)
          .disabled(login.link == nil || !login.ready)
          Button { UIPasteboard.general.string = login.link?.absoluteString } label: {
            Image(systemName: "doc.on.doc").frame(height: 20)
          }
          .accessibilityLabel("Copy link").buttonStyle(.bordered).buttonBorderShape(.capsule)
          .disabled(login.link == nil || !login.ready)
          Spacer(minLength: 0)
          if allowApiKey {
            Button("Use API key instead") { addingKey = true }
              .font(.caption).foregroundStyle(.secondary)
          }
        }
        .font(.subheadline.weight(.medium)).controlSize(.small)
        if isCodex {
          Button {
            guard let code = login.deviceCode else { return }
            UIPasteboard.general.string = code
            copiedCode = true
            Task {
              try? await Task.sleep(for: .milliseconds(1600))
              copiedCode = false
            }
          } label: {
            HStack(spacing: 8) {
              Text(login.deviceCode == nil
                ? "Waiting for code…"
                : streamerMode ? "Code hidden · Tap to copy" : login.deviceCode!)
                .font(.system(size: login.deviceCode == nil || streamerMode ? 14 : 20, weight: .semibold, design: .monospaced))
              Image(systemName: copiedCode ? "checkmark" : "doc.on.doc")
                .font(.caption.weight(.semibold))
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(accent.opacity(0.1), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(accent.opacity(0.35), lineWidth: 1))
          }
          .buttonStyle(.plain)
          .disabled(login.deviceCode == nil)
          .accessibilityLabel(login.deviceCode.map { streamerMode ? "Copy device code (hidden in streamer mode)" : "Copy device code \($0)" } ?? "Waiting for device code")

          Text("Device code login must be turned on in [ChatGPT security settings](https://chatgpt.com/#settings/Security) (workspace admins manage this on Business/Enterprise).")
            .font(.caption)
            .foregroundStyle(.secondary)
            .fixedSize(horizontal: false, vertical: true)

          if !streamerMode {
            Button {
              withAnimation(.easeInOut(duration: 0.15)) { showCodexTerminal.toggle() }
            } label: {
              Label(showCodexTerminal ? "Hide terminal" : "Show terminal",
                    systemImage: showCodexTerminal ? "chevron.down" : "chevron.right")
                .font(.caption.weight(.medium))
                .foregroundStyle(.secondary)
            }
            .buttonStyle(.plain)
          }
        }
        if terminalVisible {
          SwiftTermSessionView(controller: login.terminal)
            .id(ObjectIdentifier(login.terminal))
            .adeReplayMasked()
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .padding(9)
            .background(.black, in: RoundedRectangle(cornerRadius: 10))
        } else {
          Spacer(minLength: 0)
        }
      }
    }
    .padding(.horizontal, 12)
    .padding(.top, 12)
    .safeAreaInset(edge: .bottom) {
      if !login.signedIn && !login.failed && login.ready {
        if terminalVisible {
          TerminalSessionKeyBar(controller: login.terminal, pasteboardHasStrings: hasStrings,
                                status: login.status, ready: login.ready, pasteTint: accent, restart: { attempt += 1 })
        } else {
          HStack(spacing: 8) {
            Text(login.status).font(.caption).foregroundStyle(.secondary).lineLimit(1)
            Spacer(minLength: 0)
            Button("Restart") { attempt += 1 }.font(.caption.weight(.medium))
          }
          .padding(.horizontal, 14)
          .padding(.vertical, 10)
          .background(.bar)
        }
      }
    }
    .tint(accent)
    .presentationDetents([.large])
    .onChange(of: scenePhase) { _, phase in
      if phase == .active { hasStrings = UIPasteboard.general.hasStrings; login.focus() }
    }
    .onReceive(NotificationCenter.default.publisher(for: UIPasteboard.changedNotification)) { _ in
      hasStrings = UIPasteboard.general.hasStrings
    }
    .sheet(isPresented: $addingKey) {
      ProviderSignInKeySheet(provider: provider, host: host, onSaved: { finish(savedKey: true) })
    }
    .onDisappear { if login.signedIn { finish(close: false) } }
    .task(id: addingKey ? nil : attempt) {
      if !addingKey {
        await login.run(
          provider: provider,
          host: host,
          instanceId: instanceId,
          fallbackToDefaultAccount: fallbackToDefaultAccount
        )
      }
    }
  }
}
