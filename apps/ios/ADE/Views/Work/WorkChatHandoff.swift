import SwiftUI

/// Cross-talk between chats and scouts, as the transcript shows it. The same
/// rules as desktop `apps/desktop/src/shared/chatHandoff.ts`; keep them in step.
///
/// - The receiver's side: a message another chat, scout, agent or the CTO sent
///   (`metadata.sentBy`, `metadata.agentRelay`) draws an "Asked by …" line
///   above it, with a way to that thread, and without the sender note DAEX
///   puts above it for the agent.
/// - The asker's side: an `askBot` / `bots_ask` call draws a handoff card
///   (`WorkScoutAskCard`) whose state comes from the call, the scout's reply
///   (`metadata.botReply` with the same `requestId`) and the scout's status.
///
/// Everything reads what the host already stamped on the transcript; nothing
/// here sends or polls anything.

/// The first words of the note DAEX puts above a message another agent sent
/// (desktop `MESSAGE_SOURCE_NOTE_PREFIXES`). The agent reads it; a person never should.
let workMessageSourceNotePrefixes = [
  "DAEX note: another agent sent this message, not the person in this chat.",
  "DAEX note: this message came through DAEX from a terminal",
  "DAEX note: sent through DAEX MCP by",
  "DAEX note: the CTO chat sent this message",
  "DAEX note: a question from",
  "ADE note: another agent sent this message, not the person in this chat.",
  "ADE note: this message came through ADE from a terminal",
]

/// The text without the sender note at its start (desktop `withoutMessageSourceNote`).
func workWithoutMessageSourceNote(_ text: String) -> String {
  var rest = text
  for _ in 0..<3 {
    guard workMessageSourceNotePrefixes.contains(where: { rest.hasPrefix($0) }),
          let end = rest.range(of: "\n\n") else { return rest }
    rest = String(rest[end.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
  }
  return rest
}

/// `remote:<device id>:<chat id | "terminal">`, the id a target records for a
/// caller on another computer (desktop `parseForeignCallerSessionId`).
func workParseForeignCallerSessionId(_ value: String?) -> (peerDeviceId: String, chatSessionId: String?)? {
  let raw = value?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
  guard raw.hasPrefix("remote:") else { return nil }
  let parts = raw.dropFirst("remote:".count).split(separator: ":", omittingEmptySubsequences: false).map(String.init)
  let allowed = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-")
  func valid(_ segment: String) -> Bool {
    !segment.isEmpty && segment.count <= 128 && segment.unicodeScalars.allSatisfy { allowed.contains($0) }
  }
  guard parts.count == 2, valid(parts[0]), valid(parts[1]) else { return nil }
  return (parts[0], parts[1] == "terminal" ? nil : parts[1])
}

/// Who sent a `user_message` the person in this chat did not write (desktop `ChatProvenance`).
struct WorkChatProvenance: Equatable, Hashable {
  enum Source: String { case bot, chat, cto, agent, terminal }

  var source: Source
  /// "Asked by" or "Sent by".
  var verb: String
  var name: String?
  var botId: String?
  /// The sender's thread on its own computer.
  var sessionId: String?
  /// The asking chat's computer (`sentBy.machineKey`); the line compares it
  /// with the computer this chat is on.
  var senderMachineKey: String?
  /// A caller on another computer, by device id (`agentRelay` from `remote:…`).
  var remoteDeviceId: String?

  /// Reads `metadata`; nil for the person's own message and for a scout's answer (`botReply`).
  init?(metadata: [String: Any]) {
    if let reply = metadata["botReply"], !(reply is NSNull) { return nil }
    if let relay = metadata["agentRelay"] as? [String: Any],
       let from = nonEmptyTrimmed(relay["fromSessionId"] as? String) {
      self.init(relayFrom: from, relayTitle: relay["fromTitle"] as? String)
      return
    }
    guard let sentBy = metadata["sentBy"] as? [String: Any] else { return nil }
    self.init(
      sentByKind: sentBy["kind"] as? String,
      botId: sentBy["botId"] as? String,
      name: sentBy["name"] as? String,
      title: sentBy["title"] as? String,
      sessionId: sentBy["sessionId"] as? String,
      machineKey: sentBy["machineKey"] as? String
    )
  }

  init(relayFrom from: String, relayTitle: String?) {
    let foreign = workParseForeignCallerSessionId(from)
    if let foreign, foreign.chatSessionId == nil {
      self.init(source: .terminal, verb: "Sent by", remoteDeviceId: foreign.peerDeviceId)
      return
    }
    self.init(
      source: .agent,
      verb: "Sent by",
      name: nonEmptyTrimmed(relayTitle),
      sessionId: foreign.map { $0.chatSessionId } ?? from,
      remoteDeviceId: foreign?.peerDeviceId
    )
  }

  init?(sentByKind kind: String?, botId: String?, name: String?, title: String?, sessionId: String?, machineKey: String?) {
    switch kind {
    case "bot":
      guard let botId = nonEmptyTrimmed(botId) else { return nil }
      self.init(source: .bot, verb: "Asked by", name: nonEmptyTrimmed(name), botId: botId, sessionId: nonEmptyTrimmed(sessionId))
    case "chat":
      let sessionId = nonEmptyTrimmed(sessionId)
      self.init(
        source: sessionId == nil ? .terminal : .chat,
        verb: "Asked by",
        name: sessionId == nil ? nil : nonEmptyTrimmed(title),
        sessionId: sessionId,
        senderMachineKey: nonEmptyTrimmed(machineKey)
      )
    case "cto":
      self.init(source: .cto, verb: "Sent by", sessionId: nonEmptyTrimmed(sessionId))
    default:
      return nil
    }
  }

  init(source: Source, verb: String, name: String? = nil, botId: String? = nil, sessionId: String? = nil, senderMachineKey: String? = nil, remoteDeviceId: String? = nil) {
    self.source = source
    self.verb = verb
    self.name = name
    self.botId = botId
    self.sessionId = sessionId
    self.senderMachineKey = senderMachineKey
    self.remoteDeviceId = remoteDeviceId
  }
}

/// A message another scout, chat, agent or terminal sent, on one line: who
/// sent it (face or icon, name, their computer when it is another one), the
/// first line of the text, and a way to the sender's thread; a tap opens the
/// whole text (desktop `FoldedMessageRow` with `useChatProvenanceView`). A
/// scout opens on a push, so Back returns here; a chat on this computer opens
/// through the app's chat link; a sender on another computer has no link.
/// Reads only the row and the stores the app already follows.
struct WorkProvenanceMessageRow: View {
  let provenance: WorkChatProvenance
  let text: String
  @Environment(\.workChatSessionId) private var chatSessionId
  @Environment(\.openURL) private var openURL
  @ObservedObject private var bots = BotsStore.shared
  @ObservedObject private var account = AccountService.shared
  @State private var isExpanded = false

  /// The computer the sender is on, when it is not the one this chat is on.
  private var remoteMachineName: String? {
    if let deviceId = provenance.remoteDeviceId {
      let machine = account.machines.first { $0.deviceId == deviceId || $0.machineKey == deviceId }
      return machineLabel(machine)
    }
    guard let senderKey = provenance.senderMachineKey else { return nil }
    let hostFleetKey = chatSessionId.flatMap { SyncService.shared?.chatThreadKey(for: $0)?.machineKey }
    // Unknown host: say nothing rather than call a local sender remote.
    guard let hostKey = account.machine(forFleetKey: hostFleetKey)?.machineKey, hostKey != senderKey else { return nil }
    return machineLabel(account.machines.first { $0.machineKey == senderKey })
  }

  private func machineLabel(_ machine: AccountMachine?) -> String {
    nonEmptyTrimmed(machine?.customName) ?? nonEmptyTrimmed(machine?.name) ?? "another computer"
  }

  private var bot: BotSummary? { provenance.botId.flatMap { bots.bot($0) } }
  /// The registry is read and has no such scout: it was deleted.
  private var botGone: Bool { provenance.source == .bot && bots.loaded && bot == nil }

  private var name: String {
    switch provenance.source {
    case .bot: return bot?.name ?? provenance.name ?? "a \(Brand.botNoun)"
    case .cto: return "your CTO"
    case .terminal: return "a terminal"
    case .chat, .agent: return "“\(provenance.name ?? "another chat")”"
    }
  }

  private var preview: String {
    let line = text.split(whereSeparator: \.isNewline).first.map(String.init) ?? text
    return line.trimmingCharacters(in: .whitespacesAndNewlines)
  }

  var body: some View {
    let remote = remoteMachineName
    HStack(spacing: 0) {
      Spacer(minLength: 0)
      VStack(alignment: .leading, spacing: 0) {
        HStack(spacing: 6) {
          Button {
            withAnimation(.easeOut(duration: 0.15)) { isExpanded.toggle() }
          } label: {
            HStack(spacing: 6) {
              icon
              Text(name)
                .fontWeight(.medium)
                .foregroundStyle(ADEColor.textSecondary)
                .lineLimit(1)
                .layoutPriority(2)
              if let remote {
                Text("(\(remote))").foregroundStyle(ADEColor.textMuted).lineLimit(1).layoutPriority(1)
              }
              if botGone {
                Text("(deleted)").foregroundStyle(ADEColor.textMuted).lineLimit(1).layoutPriority(1)
              }
              if !isExpanded, !preview.isEmpty {
                Text(preview).foregroundStyle(ADEColor.textMuted).lineLimit(1)
              }
              Spacer(minLength: 0)
            }
            .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          openLink(remote: remote != nil)
          Image(systemName: "chevron.right")
            .font(.caption2.weight(.semibold))
            .foregroundStyle(ADEColor.textMuted.opacity(0.6))
            .rotationEffect(.degrees(isExpanded ? 90 : 0))
            .accessibilityHidden(true)
        }
        .font(.caption)
        .padding(.horizontal, 12)
        .padding(.vertical, 7)
        if isExpanded {
          Divider().opacity(0.5)
          Text(text)
            .font(.subheadline)
            .foregroundStyle(ADEColor.textPrimary)
            .textSelection(.enabled)
            .fixedSize(horizontal: false, vertical: true)
            .padding(12)
        }
      }
      .background(ADEColor.surfaceBackground.opacity(0.55), in: RoundedRectangle(cornerRadius: isExpanded ? 14 : 18, style: .continuous))
      .overlay(
        RoundedRectangle(cornerRadius: isExpanded ? 14 : 18, style: .continuous)
          .stroke(ADEColor.glassBorder, lineWidth: 0.8)
      )
    }
    .accessibilityElement(children: .contain)
    .accessibilityLabel("\(provenance.verb) \(name)\(remote.map { " on \($0)" } ?? ""): \(isExpanded ? text : preview)")
    .adeInspectable("Work.Chat.ProvenanceRow", metadata: ["source": provenance.source.rawValue])
  }

  @ViewBuilder private var icon: some View {
    switch provenance.source {
    case .bot:
      BotAvatarView(look: bot?.look ?? defaultBotLookFor(provenance.botId ?? "scout"), size: 16, state: .still)
    case .cto:
      Image(systemName: "crown").foregroundStyle(ADEColor.textMuted)
    case .terminal:
      Image(systemName: "terminal").foregroundStyle(ADEColor.textMuted)
    case .chat, .agent:
      Image(systemName: "bubble.left").foregroundStyle(ADEColor.textMuted)
    }
  }

  @ViewBuilder private func openLink(remote: Bool) -> some View {
    // Not to the scout whose own thread this already is.
    if provenance.source == .bot, let botId = provenance.botId, !botGone,
       !(chatSessionId != nil && bot?.status?.sessionId == chatSessionId) {
      NavigationLink {
        BotScreen(botId: botId)
      } label: {
        Image(systemName: "arrow.up.right.square").foregroundStyle(ADEColor.textMuted)
      }
      .buttonStyle(.plain)
      .accessibilityLabel("Open \(name)'s thread")
    } else if provenance.source == .chat || provenance.source == .agent,
              let sessionId = provenance.sessionId, !remote, provenance.remoteDeviceId == nil,
              let url = URL(string: LaneDeeplinkHelpers.sessionLink(sessionId: sessionId, laneId: nil, form: .ade)) {
      Button { openURL(url) } label: {
        Image(systemName: "arrow.up.right.square").foregroundStyle(ADEColor.textMuted)
      }
      .buttonStyle(.plain)
      .accessibilityLabel("Open \(name)'s thread")
    }
  }
}

/// Beside the person's bubble when the CTO sent it for them: a small crown,
/// so the bubble needs no line of its own above it.
struct WorkCtoSentBadge: View {
  var body: some View {
    HStack(spacing: 3) {
      Image(systemName: "crown")
      Text("CTO")
    }
    .font(.caption2)
    .foregroundStyle(ADEColor.textMuted)
    .accessibilityLabel("Sent by your CTO")
  }
}

// MARK: - The asker's side

/// A tool that asks a scout (desktop `isScoutAskTool`), by its base name.
func workIsScoutAskTool(_ toolName: String) -> Bool {
  let base = ctoToolBaseName(toolName)
  return base == "askBot" || base == "bots_ask"
}

/// Tool results arrive as objects, JSON text, or MCP text blocks (bare or in
/// `{ content }`) (desktop `toolResultRecord`).
func workHandoffJSONRecord(_ value: Any?) -> [String: Any]? {
  if let text = value as? String {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard trimmed.hasPrefix("{") || trimmed.hasPrefix("["), let data = trimmed.data(using: .utf8),
          let parsed = try? JSONSerialization.jsonObject(with: data) else { return nil }
    return workHandoffJSONRecord(parsed)
  }
  let blocks = (value as? [Any]) ?? ((value as? [String: Any])?["content"] as? [Any])
  if let blocks {
    let text = blocks.lazy.compactMap { $0 as? [String: Any] }.first { $0["type"] as? String == "text" }?["text"]
    let inner = (text as? String).flatMap { workHandoffJSONRecord($0) }
    if inner != nil || value is [Any] { return inner }
  }
  return value as? [String: Any]
}

/// What an ask call says (desktop `ScoutAskCall`).
struct WorkScoutAskCall: Hashable {
  var isBotsAsk: Bool
  var botId: String?
  var botName: String?
  var question: String
  var requestId: String?
  var queuedCloud: Bool
  /// `bots_ask`: `answered`, `timed_out` or `refused`.
  var waitState: String?
  var answer: String?
  var error: String?

  init?(toolName: String, argsText: String?, resultText: String?, failed: Bool) {
    guard workIsScoutAskTool(toolName) else { return nil }
    isBotsAsk = ctoToolBaseName(toolName) == "bots_ask"
    let input = workHandoffJSONRecord(argsText) ?? [:]
    let botRef = nonEmptyTrimmed((isBotsAsk ? input["bot"] : input["botId"]) as? String)
      ?? nonEmptyTrimmed(input["botId"] as? String) ?? nonEmptyTrimmed(input["bot"] as? String)
    let output = workHandoffJSONRecord(resultText)
    botId = nonEmptyTrimmed(output?["botId"] as? String) ?? (BotRegistry.isBotId(botRef) ? botRef : nil)
    botName = nonEmptyTrimmed(output?["name"] as? String) ?? (BotRegistry.isBotId(botRef) ? nil : botRef)
    question = nonEmptyTrimmed(input["text"] as? String) ?? ""
    requestId = nonEmptyTrimmed(output?["requestId"] as? String)
    queuedCloud = output?["delivery"] as? String == "queued_cloud"
    let state = output?["state"] as? String
    waitState = ["answered", "timed_out", "refused"].contains(state ?? "") ? state : nil
    answer = nonEmptyTrimmed(output?["answer"] as? String)
    let because = nonEmptyTrimmed(output?["error"] as? String) ?? nonEmptyTrimmed(output?["message"] as? String)
    if output?["success"] as? Bool == false || waitState == "refused" {
      error = because ?? "The scout could not take it."
    } else if failed {
      error = because ?? (output == nil ? nonEmptyTrimmed(resultText) : nil) ?? "The ask did not go."
    } else {
      error = nil
    }
  }
}

/// A scout's answer to an ask, as the asking chat got it (desktop `ScoutAskReply`).
struct WorkScoutAskReply: Hashable {
  var outcome: String
  var text: String
}

/// The replies a timeline holds, by request id; a repeat keeps the newest
/// (desktop `readScoutAskReplies`), so a card never shows two.
func workScoutAskReplies(_ timeline: [WorkTimelineEntry]) -> [String: WorkScoutAskReply] {
  var replies: [String: WorkScoutAskReply] = [:]
  for entry in timeline {
    guard case .message(let message) = entry.payload, let author = message.botAuthor, author.reply,
          let requestId = author.requestId else { continue }
    let outcome = author.outcome == "failed" || author.outcome == "no_reply" ? (author.outcome ?? "answered") : "answered"
    replies[requestId] = WorkScoutAskReply(outcome: outcome, text: workScoutReplyAnswerText(message.markdown))
  }
  return replies
}

/// The answer without the host's "X answered your ask:" lead (desktop `scoutReplyAnswerText`).
func workScoutReplyAnswerText(_ text: String) -> String {
  let pattern = #"^[^\n]{0,200} answered your ask:\r?\n\r?\n"#
  guard let range = text.range(of: pattern, options: .regularExpression) else {
    return text.trimmingCharacters(in: .whitespacesAndNewlines)
  }
  return String(text[range.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
}

/// One ask in a tool cluster, with its reply when it came.
struct WorkScoutAskItem: Hashable, Identifiable {
  let id: String
  let running: Bool
  /// When the ask was made (its tool row's start).
  let startedAt: String
  let call: WorkScoutAskCall
  let reply: WorkScoutAskReply?
}

/// An ask still waiting after a day with no reply goes quiet ("No answer
/// yet"); nothing is checked or sent either way (desktop `STALE_ASK_MS`).
let workStaleScoutAskInterval: TimeInterval = 24 * 60 * 60

func workScoutAskItems(_ members: [WorkToolGroupMember], replies: [String: WorkScoutAskReply]) -> [WorkScoutAskItem] {
  members.compactMap { member in
    guard case .tool(let card) = member,
          let call = WorkScoutAskCall(toolName: card.toolName, argsText: card.argsText, resultText: card.resultText, failed: card.status == .failed)
    else { return nil }
    return WorkScoutAskItem(id: card.id, running: card.status == .running, startedAt: card.startedAt, call: call, reply: call.requestId.flatMap { replies[$0] })
  }
}

enum WorkScoutHandoffState: String {
  case sending, waking, working, needsYou, replied, noReply, failed, notSent
}

/// One ask's state (desktop `scoutAskHandoff`). `status`: the scout's live
/// status; it only colours an ask still waiting.
func workScoutAskHandoff(_ item: WorkScoutAskItem, status: BotStatus?) -> (state: WorkScoutHandoffState, answer: String?, reason: String?, activity: String?) {
  let call = item.call
  if let error = call.error { return (.notSent, nil, error, nil) }
  if call.isBotsAsk, !item.running, call.waitState == "answered" {
    return call.answer.map { (.replied, $0, nil, nil) } ?? (.noReply, nil, nil, nil)
  }
  if let reply = item.reply {
    if reply.outcome == "failed" { return (.failed, nil, "Its turn failed before it answered.", nil) }
    if reply.outcome == "no_reply" || reply.text.isEmpty { return (.noReply, nil, nil, nil) }
    return (.replied, reply.text, nil, nil)
  }
  if item.running, !call.isBotsAsk { return (.sending, nil, nil, nil) }
  let note = call.isBotsAsk && call.waitState == "timed_out" ? "Stopped waiting after 10 minutes; its answer will be in its thread." : nil
  if status?.needsYou == true { return (.needsYou, nil, note, nil) }
  if status?.working == true { return (.working, nil, note, nonEmptyTrimmed(status?.activity)) }
  if call.queuedCloud { return (.waking, nil, note, nil) }
  return (.working, nil, note, nil)
}

/// The asker's row for one scout ask, on one line (desktop `ScoutHandoffCard`):
/// the scout's face and name, the question, where it stands, and a way to the
/// scout's thread on a push, so Back returns here ("Answer" when it waits on
/// the person). A tap opens the whole question, the answer and why it stands
/// where it does. Reads only the transcript and the scouts registry.
struct WorkScoutAskCard: View {
  let item: WorkScoutAskItem
  @ObservedObject private var bots = BotsStore.shared
  @State private var isExpanded = false
  @State private var showsAll = false

  var body: some View {
    let bot = item.call.botId.flatMap { bots.bot($0) }
    let name = bot?.name ?? item.call.botName ?? "a \(Brand.botNoun)"
    let gone = item.call.botId != nil && bots.loaded && bot == nil
    let handoff = settledHandoff(gone: gone, status: bot?.status)
    let stale = handoff.state != .needsYou && (workActivityTimestamp(item.startedAt).map { Date().timeIntervalSince($0) > workStaleScoutAskInterval } ?? false)
    let needsYou = handoff.state == .needsYou
    let canOpen = item.call.botId != nil && !gone
    VStack(alignment: .leading, spacing: 0) {
      HStack(spacing: 6) {
        Button {
          withAnimation(.easeOut(duration: 0.15)) { isExpanded.toggle() }
        } label: {
          HStack(spacing: 6) {
            BotAvatarView(look: bot?.look ?? defaultBotLookFor(item.call.botId ?? name), size: 16, state: .still)
            Text(name)
              .fontWeight(.medium)
              .foregroundStyle(ADEColor.textSecondary)
              .lineLimit(1)
              .layoutPriority(2)
            if !isExpanded {
              Text(item.call.question).foregroundStyle(ADEColor.textMuted).lineLimit(1)
            }
            Spacer(minLength: 0)
          }
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        // Waiting on the person: the amber "Answer" says so; a badge would repeat it.
        if !(needsYou && canOpen) { badge(handoff.state, stale: stale) }
        if canOpen, let botId = item.call.botId {
          NavigationLink {
            BotScreen(botId: botId)
          } label: {
            if needsYou {
              Label("Answer", systemImage: "exclamationmark.circle.fill")
                .labelStyle(.titleAndIcon)
                .font(.caption2.weight(.semibold))
                .foregroundStyle(ADEColor.warning)
                .padding(.horizontal, 7)
                .padding(.vertical, 2)
                .background(ADEColor.warning.opacity(0.14), in: Capsule())
                .fixedSize()
            } else {
              Image(systemName: "arrow.up.right.square").foregroundStyle(ADEColor.textMuted)
            }
          }
          .buttonStyle(.plain)
          .accessibilityLabel(needsYou ? "\(name) needs you: answer it in its thread" : "Open \(name)'s thread")
        }
        Image(systemName: "chevron.right")
          .font(.caption2.weight(.semibold))
          .foregroundStyle(ADEColor.textMuted.opacity(0.6))
          .rotationEffect(.degrees(isExpanded ? 90 : 0))
          .accessibilityHidden(true)
      }
      .font(.caption)
      .padding(.horizontal, 12)
      .padding(.vertical, 7)
      if isExpanded {
        Divider().opacity(0.5)
        VStack(alignment: .leading, spacing: 8) {
          if !item.call.question.isEmpty {
            Text(item.call.question)
              .font(.footnote)
              .foregroundStyle(ADEColor.textSecondary)
              .fixedSize(horizontal: false, vertical: true)
          }
          if let answer = handoff.answer {
            VStack(alignment: .leading, spacing: 4) {
              Text(answer)
                .font(.footnote)
                .foregroundStyle(ADEColor.textPrimary)
                .lineLimit(showsAll ? nil : 8)
                .textSelection(.enabled)
              if answer.count > 400 || answer.filter({ $0 == "\n" }).count > 7 {
                Button(showsAll ? "Show less" : "Show all") { showsAll.toggle() }
                  .font(.caption.weight(.medium))
                  .foregroundStyle(ADEColor.accentText)
                  .buttonStyle(.plain)
              }
            }
            .padding(10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(ADEColor.surfaceBackground.opacity(0.6), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
          }
          if let note = gone ? "This \(Brand.botNoun) is no longer on your account." : footnote(handoff, name: name) {
            Text(note).font(.caption2).foregroundStyle(ADEColor.textMuted)
          }
        }
        .padding(12)
      }
    }
    .background(
      (needsYou ? ADEColor.warning.opacity(0.06) : ADEColor.surfaceBackground.opacity(0.55)),
      in: RoundedRectangle(cornerRadius: isExpanded ? 14 : 18, style: .continuous)
    )
    .overlay(
      RoundedRectangle(cornerRadius: isExpanded ? 14 : 18, style: .continuous)
        .stroke(needsYou ? ADEColor.warning.opacity(0.4) : ADEColor.glassBorder, lineWidth: 0.8)
    )
    .frame(maxWidth: .infinity, alignment: .leading)
    .accessibilityElement(children: .contain)
    .adeInspectable("Work.Chat.ScoutAskCard", metadata: ["state": handoff.state.rawValue])
  }

  private func footnote(_ handoff: (state: WorkScoutHandoffState, answer: String?, reason: String?, activity: String?), name: String) -> String? {
    switch handoff.state {
    case .sending: return "Sending…"
    case .waking: return handoff.reason ?? "Its \(Brand.cloudName) computer is waking; the answer comes back here."
    case .working: return handoff.activity.map { "Now: \($0)" } ?? handoff.reason
    case .needsYou: return handoff.reason ?? "\(name) is waiting on you; it answers once you reply in its thread."
    case .noReply: return "It finished its turn without a reply."
    case .failed, .notSent: return handoff.reason
    case .replied: return nil
    }
  }

  /// A deleted scout will not answer an ask still waiting.
  private func settledHandoff(gone: Bool, status: BotStatus?) -> (state: WorkScoutHandoffState, answer: String?, reason: String?, activity: String?) {
    var handoff = workScoutAskHandoff(item, status: status)
    if gone, [.sending, .waking, .working, .needsYou].contains(handoff.state) { handoff.state = .noReply }
    return handoff
  }

  @ViewBuilder private func badge(_ state: WorkScoutHandoffState, stale: Bool) -> some View {
    let (label, tint): (String, Color) = {
      if stale, [.sending, .waking, .working].contains(state) { return ("No answer yet", ADEColor.textMuted) }
      switch state {
      case .sending: return ("Sending", ADEColor.accentText)
      case .waking: return ("Waking", ADEColor.accentText)
      case .working: return ("Working", ADEColor.accentText)
      case .needsYou: return ("Needs you", ADEColor.warning)
      case .replied: return ("Replied", ADEColor.successText)
      case .noReply: return ("No reply", ADEColor.textMuted)
      case .failed: return ("Couldn't answer", ADEColor.dangerText)
      case .notSent: return ("Not sent", ADEColor.dangerText)
      }
    }()
    Text(label)
      .font(.caption2.weight(.semibold))
      .foregroundStyle(tint)
      .padding(.horizontal, 7)
      .padding(.vertical, 2)
      .background(tint.opacity(0.12), in: Capsule())
      .fixedSize()
  }
}
