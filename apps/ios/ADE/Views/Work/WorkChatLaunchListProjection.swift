import Foundation

// Non-view projection of chat launches into the Work list and the Hub roster.
// Pure functions over snapshots, covered by `ChatLaunchTests`.

// MARK: - List projection

/// A Work row for a launch whose session row has not replicated yet.
func workChatLaunchOptimisticSession(_ entry: ChatLaunchEntry) -> TerminalSessionSummary {
  let snapshot = entry.snapshot
  let failed = snapshot.phase == .failed
  let activity = snapshot.updatedAt.isEmpty ? snapshot.startedAt : snapshot.updatedAt
  var session = TerminalSessionSummary(
    id: snapshot.chatSessionId,
    laneId: snapshot.laneId,
    laneName: snapshot.laneName.isEmpty ? snapshot.laneId : snapshot.laneName,
    ptyId: nil,
    tracked: true,
    pinned: false,
    manuallyNamed: nil,
    goal: nil,
    toolType: snapshot.kind == .cli ? workCliToolType(provider: entry.resolvedProvider) : toolTypeForProvider(entry.resolvedProvider),
    title: workChatLaunchRowTitle(snapshot),
    status: "running",
    startedAt: snapshot.startedAt.isEmpty ? activity : snapshot.startedAt,
    endedAt: nil,
    exitCode: nil,
    transcriptPath: "",
    headShaStart: nil,
    headShaEnd: nil,
    lastOutputPreview: nil,
    summary: nil,
    runtimeState: "running",
    resumeCommand: nil,
    resumeMetadata: nil,
    chatIdleSinceAt: nil
  )
  session.statusNote = chatLaunchStatusLine(snapshot)
  session.launchRail = chatLaunchRailSegments(snapshot)
  session.workGroup = snapshot.workGroup
  session.lead = snapshot.lead
  if let parentId = snapshot.orchestrationParentSessionId {
    session.orchestrationParentSessionId = parentId
    session.spawnKind = snapshot.spawnKind
    // Nobody can have taken over a chat that is not there yet.
    session.reportingTakenOver = snapshot.spawnKind == .peer ? false : nil
  }
  if failed {
    // A failed setup has no live turn: "running" would read as a turn in
    // flight and hold the row under Working while it says "Setup failed".
    session.runtimeState = "idle"
    session.lastTurnFailedAt = activity
  }
  workRaiseWaitingChatLaunch(&session, snapshot)
  return session
}

/// Folded under its Lead, a setup that waits for the person shows only through
/// the Lead, so it asks for them there. One that failed says "failed", as every
/// chat does. Mirrors `buildChatLaunchSessionRow` in `chatLaunchSynthetic.ts`.
private func workRaiseWaitingChatLaunch(_ session: inout TerminalSessionSummary, _ snapshot: ChatLaunchSnapshot) {
  guard snapshot.orchestrationParentSessionId != nil, snapshot.phase != .failed else { return }
  let ask: String
  if snapshot.cloud?.waitsForSignIn == true {
    ask = "Setup waits for a sign-in. Open the chat to finish it."
  } else if snapshot.cloud?.waitsForApproval == true {
    ask = "Setup waits for your approval. Open the chat to approve it."
  } else {
    return
  }
  session.attentionRequestedAt = snapshot.endedAt ?? (snapshot.updatedAt.isEmpty ? snapshot.startedAt : snapshot.updatedAt)
  session.attentionMessage = ask
}

/// Row title before the host names the chat: its title, else the prompt's first line (without attachment tokens).
func workChatLaunchRowTitle(_ snapshot: ChatLaunchSnapshot) -> String {
  let cleanTitle = WorkAttachmentTokenGrammar.stripTokens(in: WorkMentionConnection.preview(snapshot.title))
    .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
    .trimmingCharacters(in: .whitespacesAndNewlines)
  if !cleanTitle.isEmpty { return cleanTitle }
  let firstLine = WorkAttachmentTokenGrammar.stripTokens(in: WorkMentionConnection.preview(snapshot.prompt.bubbleText))
    .split(whereSeparator: \.isNewline)
    .map { $0.replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression).trimmingCharacters(in: .whitespacesAndNewlines) }
    .first(where: { !$0.isEmpty }) ?? ""
  guard !firstLine.isEmpty else { return "New chat" }
  return firstLine.count > 72 ? String(firstLine.prefix(72)) + "…" : firstLine
}

/// Folds pending launches into the Work list's sessions and lanes. A launch
/// with no session row yet gets a synthesized row under its lane (the lane may
/// not have replicated either); once the real row exists it wins, and only its
/// preview line borrows the launch's status line while the launch is pending.
func workOverlayChatLaunches(
  sessions: [TerminalSessionSummary],
  lanes: [LaneSummary],
  launches: [ChatLaunchEntry]
) -> (sessions: [TerminalSessionSummary], lanes: [LaneSummary]) {
  // A CLI start this phone runs lists too: its row opens the start's page.
  let pending = launches.filter { ($0.snapshot.kind == .chat || $0.snapshot.runByPhone) && isChatLaunchPending($0.snapshot) }
  guard !pending.isEmpty else { return (sessions, lanes) }
  var nextSessions = sessions
  var nextLanes = lanes
  var indexById = Dictionary(nextSessions.enumerated().map { ($0.element.id, $0.offset) }, uniquingKeysWith: { first, _ in first })
  var laneIds = Set(nextLanes.map(\.id))
  for entry in pending {
    let snapshot = entry.snapshot
    let sessionId = snapshot.chatSessionId
    if let index = indexById[sessionId] {
      nextSessions[index].statusNote = chatLaunchStatusLine(snapshot)
      nextSessions[index].launchRail = chatLaunchRailSegments(snapshot)
      if snapshot.phase == .failed {
        // The agent never started (the launch is still pending), so no turn is live.
        nextSessions[index].runtimeState = "idle"
        nextSessions[index].lastTurnFailedAt = snapshot.updatedAt.isEmpty ? snapshot.startedAt : snapshot.updatedAt
      }
      workRaiseWaitingChatLaunch(&nextSessions[index], snapshot)
    } else {
      indexById[sessionId] = nextSessions.count
      nextSessions.append(workChatLaunchOptimisticSession(entry))
    }
    if !snapshot.laneId.isEmpty, laneIds.insert(snapshot.laneId).inserted {
      nextLanes.append(workChatLaunchRosterLane(snapshot).asLaneSummary())
    }
  }
  return (nextSessions, nextLanes)
}

func workChatLaunchRosterLane(_ snapshot: ChatLaunchSnapshot) -> RemoteRosterLane {
  RemoteRosterLane(
    id: snapshot.laneId,
    name: snapshot.laneName.isEmpty ? "New lane" : snapshot.laneName,
    color: nil,
    icon: nil,
    laneType: "worktree",
    branchRef: snapshot.branchRef
  )
}

/// Hub counterpart of `workOverlayChatLaunches`, over a project's roster.
func hubRosterOverlayingChatLaunches(
  _ roster: RemoteRosterProject?,
  project: MobileProjectSummary,
  launches: [ChatLaunchEntry]
) -> RemoteRosterProject? {
  let pending = launches.filter { $0.snapshot.kind == .chat && isChatLaunchPending($0.snapshot) }
  guard !pending.isEmpty else { return roster }
  var next = roster ?? RemoteRosterProject(
    projectId: project.id,
    rootPath: project.rootPath,
    displayName: project.displayName,
    iconDataUrl: nil,
    lastOpenedAt: project.lastOpenedAt,
    booted: false,
    runningCount: 0,
    attentionCount: 0,
    lanes: [],
    chats: []
  )
  var laneIds = Set(next.lanes.map(\.id))
  for entry in pending {
    let snapshot = entry.snapshot
    let sessionId = snapshot.chatSessionId
    let failed = snapshot.phase == .failed
    let activity = snapshot.updatedAt.isEmpty ? snapshot.startedAt : snapshot.updatedAt
    if let index = next.chats.firstIndex(where: { $0.id == sessionId }) {
      next.chats[index].preview = chatLaunchStatusLine(snapshot)
      next.chats[index].launchRail = chatLaunchRailSegments(snapshot)
      next.chats[index].status = failed ? .failed : .running
    } else {
      let provider = entry.resolvedProvider
      next.chats.insert(
        RemoteRosterChat(
          id: sessionId,
          laneId: snapshot.laneId,
          chatSessionId: nil,
          spawnKind: snapshot.orchestrationParentSessionId == nil ? nil : snapshot.spawnKind,
          orchestrationParentSessionId: snapshot.orchestrationParentSessionId,
          title: workChatLaunchRowTitle(snapshot),
          provider: provider,
          model: snapshot.modelId,
          toolType: toolTypeForProvider(provider),
          status: failed ? .failed : .running,
          awaitingInput: false,
          pinned: false,
          archived: false,
          lastActivityAt: activity,
          preview: chatLaunchStatusLine(snapshot),
          workGroup: snapshot.workGroup,
          lead: snapshot.lead,
          launchRail: chatLaunchRailSegments(snapshot),
          startedAt: snapshot.startedAt.isEmpty ? nil : snapshot.startedAt
        ),
        at: 0
      )
    }
    if !snapshot.laneId.isEmpty, laneIds.insert(snapshot.laneId).inserted {
      next.lanes.append(workChatLaunchRosterLane(snapshot))
    }
  }
  next.runningCount = next.chats.filter(\.countsTowardRunning).count
  return next
}
