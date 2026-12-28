import Foundation
import os
import Security

struct PendingMoveLandedConfirmation: Equatable, Sendable {
  let grantId: String
  let moveId: String
  let destinationName: String
  let laneName: String?
  let shareBackGrantId: String?
}

extension LaneShareGuestStore {
  // MARK: - Move-Chat Handoff (`laneShare.move` + Paired Machine Relay)

  /// Lists the user's own live paired machines that hold a copy of the open project
  /// (each once, with its main copy, where the lane lands), along with whether each machine exposes phone-driven move receive/pack commands.
  func availableMoveDestinations(sync: SyncService) -> [LaneShareGuestMoveDestination] {
    var listed = Set<String>()
    return ProjectCopyMachine.everyLiveCopy(sync: sync).filter { machine in
      listed.insert(machine.machineKey ?? sync.workspaceMachineKey ?? "").inserted
    }.map { machine in
      let supportsReceive = Self.machineSupports(action: "laneShare.moveReceivePrepare", on: machine, sync: sync)
      let supportsPack = Self.machineSupports(action: "laneShare.movePackStart", on: machine, sync: sync)
      let projectName = sync.activeProject?.displayName ?? activeEntry?.projectLabel ?? "Project"
      return LaneShareGuestMoveDestination(
        machine: machine,
        projectName: projectName,
        supportsMoveReceive: supportsReceive,
        supportsMovePack: supportsPack
      )
    }
  }

  func refreshMoveStatus() async {
    await retryPendingMoveLandedIfNeeded()
    await refreshGuestState()
  }

  /// Retries an unconfirmed `landed` ack when the guest connection comes back online.
  func retryPendingMoveLandedIfNeeded() async {
    guard let conn = activeConnection,
          conn.state.isConnected,
          let grantId = activeGrantId,
          let pending = pendingLandedConfirmationsByGrant[grantId],
          !retryingPendingLandedGrants.contains(grantId) else {
      return
    }
    let epoch = accountEpoch
    retryingPendingLandedGrants.insert(grantId)
    defer {
      if accountEpoch == epoch {
        retryingPendingLandedGrants.remove(grantId)
      }
    }
    let confirmed: Bool
    do {
      _ = try await conn.moveStep(op: "landed", args: [
        "moveId": pending.moveId,
        "laneName": pending.laneName ?? NSNull(),
        "shareBackGrantId": pending.shareBackGrantId ?? NSNull(),
      ])
      confirmed = true
    } catch {
      laneShareGuestStoreLog.warning("retry move landed ack failed: \(error.localizedDescription, privacy: .public)")
      confirmed = await isHostMoveDone(conn: conn, moveId: pending.moveId)
    }
    guard confirmed, accountEpoch == epoch else { return }
    if pendingLandedConfirmationsByGrant[grantId]?.moveId == pending.moveId {
      pendingLandedConfirmationsByGrant.removeValue(forKey: grantId)
    }
    if activeGrantId == grantId, activeConnection === conn {
      moveWarningMessage = nil
      let laneSuffix = pending.laneName.map { " as “\($0)”" } ?? ""
      moveOutcomeMessage = "Moved to \(pending.destinationName)\(laneSuffix)."
    }
  }

  private func isHostMoveDone(conn: LaneShareGuestConnection, moveId: String) async -> Bool {
    do {
      let raw = try await conn.moveStep(op: "status", args: ["moveId": moveId])
      let stageStr = (raw as? [String: Any])?["stage"] as? String
      return stageStr == LaneShareMoveStage.done.rawValue
    } catch {
      laneShareGuestStoreLog.warning("move status check after landed failure failed: \(error.localizedDescription, privacy: .public)")
      return false
    }
  }

  /// Declines an incoming owner move offer (`to_guest`).
  func declineMove() async throws {
    let conn = try requireActiveConnection()
    guard let move = activeMove, move.direction == .toGuest else { return }
    _ = try await conn.moveStep(op: "decline", args: ["moveId": move.moveId])
    moveOutcomeMessage = "You declined the move."
    moveWarningMessage = nil
    moveErrorMessage = nil
    await refreshGuestState()
  }

  /// Cancels any currently running move transfer, keeping `moveProgress` visible
  /// until abort/cleanup completes in the running task.
  func cancelActiveMove() {
    if let task = moveTask {
      moveProgress = LaneShareGuestMoveProgress(label: "Cancelling move…")
      task.cancel()
    } else {
      moveProgress = nil
    }
  }

  /// Accepts an incoming owner move (`to_guest`), pulling chunks from the owner's
  /// guest connection and landing them on one of the user's own paired machines.
  @discardableResult
  func acceptMove(
    destination: LaneShareGuestMoveDestination,
    shareBackRights: LaneShareRights? = nil,
    /// Off: the guest chose not to share the new lane back.
    shareBack: Bool = true,
    endsAt: Double? = nil,
    confirmHighRisk: Bool = false,
    sync: SyncService
  ) async throws -> LaneShareMoveOutcomeResult {
    let conn = try requireActiveConnection()
    guard let move = activeMove, move.direction == .toGuest, move.stage == .offered else {
      throw LaneShareGuestDirectoryError(code: "lane_share_move_no_consent", message: "No move offer is waiting.")
    }
    guard destination.supportsMoveReceive else {
      throw LaneShareGuestDirectoryError(
        code: "old_host",
        message: "Open this shared lane in the \(Brand.name) desktop app on \(destination.name) to accept this move."
      )
    }

    let epoch = accountEpoch
    let moveId = move.moveId
    let grantId = move.grantId
    let repoKey = activeEntry?.repoKey ?? ""
    let fromName = activeEntry?.giverLabel

    return try await runTrackedMove(epoch: epoch) { [self] in
      moveOutcomeMessage = nil
      moveWarningMessage = nil
      moveErrorMessage = nil
      moveProgress = LaneShareGuestMoveProgress(label: "Checking \(destination.name)…")

      var acceptedOnHost = false
      var landingStarted = false

      do {
        try ensureMoveActive(epoch: epoch, conn: conn)
        _ = try await Self.sendPairedMoveCommand(
          "laneShare.moveReceivePrepare",
          args: [
            "moveId": moveId,
            "grantId": grantId,
            "repoKey": repoKey,
            "modelHint": move.modelHint ?? NSNull(),
            "expiresAt": move.expiresAt,
          ],
          on: destination.machine,
          sync: sync
        )

        try ensureMoveActive(epoch: epoch, conn: conn)
        _ = try await conn.moveStep(op: "accept", args: ["moveId": moveId])
        acceptedOnHost = true

        moveProgress = LaneShareGuestMoveProgress(label: "The owner's computer is packing the work…")
        _ = try await waitForHostMoveStage(
          conn: conn,
          moveId: moveId,
          epoch: epoch,
          targets: [.ready],
          timeoutSeconds: 600
        )

        try ensureMoveActive(epoch: epoch, conn: conn)
        let payloadResp = try await conn.moveStep(op: "payload", args: ["moveId": moveId])
        guard let payloadDict = payloadResp as? [String: Any], let payload = payloadDict["payload"] else {
          throw LaneShareGuestDirectoryError(code: "lane_share_move_failed", message: "The moved chat payload could not be read.")
        }

        try ensureMoveActive(epoch: epoch, conn: conn)
        _ = try await Self.sendPairedMoveCommand(
          "laneShare.moveReceiveBegin",
          args: ["moveId": moveId, "grantId": grantId, "payload": payload],
          on: destination.machine,
          sync: sync
        )

        let bundle = (payload as? [String: Any])?["bundle"] as? [String: Any]
        let total = (bundle?["chunkCount"] as? NSNumber)?.intValue ?? 0
        for index in 0..<total {
          try ensureMoveActive(epoch: epoch, conn: conn)
          moveProgress = LaneShareGuestMoveProgress(label: "Copying the work…", done: index, total: total)
          let chunkRaw = try await conn.moveStep(op: "chunk", args: ["moveId": moveId, "index": index])
          try ensureMoveActive(epoch: epoch, conn: conn)
          guard let chunkDict = chunkRaw as? [String: Any],
                (chunkDict["index"] as? NSNumber)?.intValue == index,
                let data = chunkDict["data"] as? String else {
            throw LaneShareGuestDirectoryError(code: "lane_share_move_failed", message: "A part of the move arrived out of order. Move again.")
          }
          _ = try await Self.sendPairedMoveCommand(
            "laneShare.moveReceiveChunk",
            args: ["moveId": moveId, "grantId": grantId, "index": index, "data": data],
            on: destination.machine,
            sync: sync
          )
          try await Task.sleep(for: .milliseconds(100))
        }

        try ensureMoveActive(epoch: epoch, conn: conn)
        moveProgress = LaneShareGuestMoveProgress(label: "Making the new lane…")
        var shareBackPayload: Any = NSNull()
        if shareBack, let rights = shareBackRights ?? move.rights, let email = move.shareBackEmail, !email.isEmpty {
          shareBackPayload = [
            "receiverEmail": email,
            "rights": rights.commandArgs,
            "confirmHighRisk": confirmHighRisk,
            "endsAt": endsAt.map { NSNumber(value: Int64($0.rounded())) as Any } ?? NSNull(),
          ] as [String: Any]
        }
        _ = try await Self.sendPairedMoveCommand(
          "laneShare.moveReceiveLand",
          args: [
            "moveId": moveId,
            "grantId": grantId,
            "fromName": fromName ?? NSNull(),
            "shareBack": shareBackPayload,
          ],
          on: destination.machine,
          sync: sync
        )
        landingStarted = true

        let deadline = Date().addingTimeInterval(600)
        var finalResult = LaneShareMoveOutcomeResult(laneName: nil, shareBackGrantId: nil, note: nil)
        while true {
          try ensureMoveActive(epoch: epoch, conn: conn)
          do {
            if let raw = try await Self.sendPairedMoveCommand(
              "laneShare.moveReceiveStatus",
              args: ["moveId": moveId, "grantId": grantId],
              on: destination.machine,
              sync: sync
            ) as? [String: Any],
               let stageStr = raw["stage"] as? String,
               let stage = LaneShareMoveStage(rawValue: stageStr) {
              if stage == .done {
                let res = raw["result"] as? [String: Any]
                finalResult = LaneShareMoveOutcomeResult(
                  laneName: res?["laneName"] as? String,
                  shareBackGrantId: res?["shareBackGrantId"] as? String,
                  note: res?["note"] as? String
                )
                break
              }
              if stage.isFinal {
                landingStarted = false
                let msg = (raw["error"] as? String) ?? "The move failed on \(destination.name)."
                throw LaneShareGuestDirectoryError(code: "lane_share_move_failed", message: msg)
              }
            }
          } catch let moveError as LaneShareGuestDirectoryError {
            throw moveError
          } catch {
            laneShareGuestStoreLog.warning("moveReceiveStatus poll failed: \(error.localizedDescription, privacy: .public)")
          }
          if Date() > deadline {
            throw LaneShareGuestDirectoryError(code: "timeout", message: "Making the new lane took too long.")
          }
          try await Task.sleep(for: .seconds(1))
        }

        // Notify owner's computer with brief retries.
        var ownerConfirmed = false
        for delay in [0.0, 1.0, 2.0, 4.0] {
          if delay > 0 { try? await Task.sleep(for: .seconds(delay)) }
          guard accountEpoch == epoch, activeConnection === conn else { break }
          do {
            _ = try await conn.moveStep(op: "landed", args: [
              "moveId": moveId,
              "laneName": finalResult.laneName ?? NSNull(),
              "shareBackGrantId": finalResult.shareBackGrantId ?? NSNull(),
            ])
            ownerConfirmed = true
            break
          } catch {
            laneShareGuestStoreLog.warning("move landed ack failed: \(error.localizedDescription, privacy: .public)")
            if await isHostMoveDone(conn: conn, moveId: moveId) {
              ownerConfirmed = true
              break
            }
          }
        }

        guard accountEpoch == epoch else { throw CancellationError() }
        moveProgress = nil
        if ownerConfirmed {
          pendingLandedConfirmationsByGrant.removeValue(forKey: grantId)
          moveWarningMessage = nil
          let laneSuffix = finalResult.laneName.map { " as “\($0)”" } ?? ""
          moveOutcomeMessage = "Moved to \(destination.name)\(laneSuffix)."
        } else {
          pendingLandedConfirmationsByGrant[grantId] = PendingMoveLandedConfirmation(
            grantId: grantId,
            moveId: moveId,
            destinationName: destination.name,
            laneName: finalResult.laneName,
            shareBackGrantId: finalResult.shareBackGrantId
          )
          moveOutcomeMessage = nil
          moveWarningMessage = "Saved on \(destination.name), waiting for owner confirmation."
        }
        await refreshGuestState()
        return finalResult
      } catch {
        let cancelled = Task.isCancelled || error is CancellationError || accountEpoch != epoch
        let msg = cancelled ? "Move cancelled." : laneShareGuestProblemFromError(error).message
        if !landingStarted || cancelled {
          do {
            _ = try await Self.sendPairedMoveCommand(
              "laneShare.moveReceiveCancel",
              args: ["moveId": moveId, "grantId": grantId],
              on: destination.machine,
              sync: sync
            )
          } catch {
            laneShareGuestStoreLog.warning("moveReceiveCancel failed: \(error.localizedDescription, privacy: .public)")
          }
        }
        if acceptedOnHost && (!landingStarted || cancelled) && activeConnection === conn {
          do {
            _ = try await conn.moveStep(op: "failed", args: ["moveId": moveId, "message": msg])
          } catch {
            laneShareGuestStoreLog.warning("move failed notification failed: \(error.localizedDescription, privacy: .public)")
          }
        }
        if accountEpoch == epoch {
          moveProgress = nil
          if !cancelled {
            moveErrorMessage = msg
          }
        }
        throw error
      }
    }
  }

  /// Initiates moving a chat from one of the user's own paired machines to the owner (`to_owner`).
  @discardableResult
  func startMoveToOwner(
    destination: LaneShareGuestMoveDestination,
    sessionId: String,
    sync: SyncService
  ) async throws -> String? {
    let conn = try requireActiveConnection()
    guard let grantId = activeGrantId else {
      throw LaneShareGuestDirectoryError(code: "lane_share_not_connected", message: "Open a shared lane first.")
    }
    guard destination.supportsMovePack else {
      throw LaneShareGuestDirectoryError(
        code: "old_host",
        message: "Move a chat from the \(Brand.name) desktop app on \(destination.name)."
      )
    }

    let epoch = accountEpoch
    let moveId = try Self.newMoveId()
    let ownerName = activeEntry?.giverLabel
    let ownerDisplayName = activeOwnerName

    return try await runTrackedMove(epoch: epoch) { [self] in
      moveOutcomeMessage = nil
      moveWarningMessage = nil
      moveErrorMessage = nil
      var packStarted = false
      var offered = false
      var finishAttempted = false
      var finished = false
      var landed = false
      var hostConfirmedNotLanded = false

      defer {
        if packStarted {
          let releaseLanded: Bool?
          if landed {
            releaseLanded = true
          } else if !finishAttempted || hostConfirmedNotLanded {
            releaseLanded = false
          } else {
            // Landing status is unknown (e.g., network drop or timeout during/after `finish`):
            // do not falsely report `landed: false`; preserve `moveId` instead.
            releaseLanded = nil
          }
          if let didLand = releaseLanded {
            if accountEpoch == epoch, unresolvedPackMoveIdsByGrant[grantId] == moveId {
              unresolvedPackMoveIdsByGrant.removeValue(forKey: grantId)
            }
            Task {
              do {
                _ = try await Self.sendPairedMoveCommand(
                  "laneShare.movePackRelease",
                  args: ["moveId": moveId, "landed": didLand, "toName": ownerName ?? NSNull()],
                  on: destination.machine,
                  sync: sync
                )
              } catch {
                laneShareGuestStoreLog.warning("movePackRelease failed: \(error.localizedDescription, privacy: .public)")
              }
            }
          } else {
            if accountEpoch == epoch {
              unresolvedPackMoveIdsByGrant[grantId] = moveId
            }
            laneShareGuestStoreLog.warning("skipping movePackRelease with unknown landing status; preserving moveId=\(moveId, privacy: .public)")
          }
        }
      }

      do {
        try ensureMoveActive(epoch: epoch, conn: conn)
        moveProgress = LaneShareGuestMoveProgress(label: "Packing the work on \(destination.name)…")
        packStarted = true
        _ = try await Self.sendPairedMoveCommand(
          "laneShare.movePackStart",
          args: ["moveId": moveId, "grantId": grantId, "sessionId": sessionId],
          on: destination.machine,
          sync: sync
        )

        let packDeadline = Date().addingTimeInterval(600)
        var payload: [String: Any]?
        while true {
          try ensureMoveActive(epoch: epoch, conn: conn)
          let raw = (try await Self.sendPairedMoveCommand(
            "laneShare.movePackStatus",
            args: ["moveId": moveId],
            on: destination.machine,
            sync: sync
          )) as? [String: Any]
          if let stageStr = raw?["stage"] as? String, let stage = LaneShareMoveStage(rawValue: stageStr) {
            if stage == .ready, let packed = raw?["payload"] as? [String: Any] {
              payload = packed
              break
            }
            if stage.isFinal {
              throw LaneShareGuestDirectoryError(code: "lane_share_move_failed", message: (raw?["error"] as? String) ?? "Packing the work failed.")
            }
          }
          if Date() > packDeadline {
            throw LaneShareGuestDirectoryError(code: "timeout", message: "Packing the work took too long.")
          }
          try await Task.sleep(for: .seconds(1))
        }

        guard let packedPayload = payload else {
          throw LaneShareGuestDirectoryError(code: "lane_share_move_failed", message: "Packing produced no payload.")
        }

        try ensureMoveActive(epoch: epoch, conn: conn)
        _ = try await conn.moveStep(op: "offer", args: [
          "moveId": moveId,
          "laneName": packedPayload["laneName"] ?? NSNull(),
          "branchName": packedPayload["branchName"] ?? NSNull(),
          "repoKey": packedPayload["repoKey"] ?? NSNull(),
          "chatTitle": packedPayload["title"] ?? NSNull(),
        ])
        offered = true

        moveProgress = LaneShareGuestMoveProgress(label: "Waiting for \(ownerDisplayName) to accept…")
        _ = try await waitForHostMoveStage(
          conn: conn,
          moveId: moveId,
          epoch: epoch,
          targets: [.accepted],
          timeoutSeconds: 900
        )

        try ensureMoveActive(epoch: epoch, conn: conn)
        _ = try await conn.moveStep(op: "begin", args: ["moveId": moveId, "payload": packedPayload])

        let total = ((packedPayload["bundle"] as? [String: Any])?["chunkCount"] as? NSNumber)?.intValue ?? 0
        for index in 0..<total {
          try ensureMoveActive(epoch: epoch, conn: conn)
          moveProgress = LaneShareGuestMoveProgress(label: "Copying the work…", done: index, total: total)
          let chunkRaw = try await Self.sendPairedMoveCommand(
            "laneShare.movePackChunk",
            args: ["moveId": moveId, "index": index],
            on: destination.machine,
            sync: sync
          )
          try ensureMoveActive(epoch: epoch, conn: conn)
          guard let chunkDict = chunkRaw as? [String: Any],
                (chunkDict["index"] as? NSNumber)?.intValue == index,
                let data = chunkDict["data"] as? String else {
            throw LaneShareGuestDirectoryError(code: "lane_share_move_failed", message: "A part of the move was read out of order.")
          }
          _ = try await conn.moveStep(op: "put", args: ["moveId": moveId, "index": index, "data": data])
          try await Task.sleep(for: .milliseconds(100))
        }

        try ensureMoveActive(epoch: epoch, conn: conn)
        finishAttempted = true
        _ = try await conn.moveStep(op: "finish", args: ["moveId": moveId])
        finished = true

        moveProgress = LaneShareGuestMoveProgress(label: "Making the new lane on \(ownerDisplayName)'s computer…")
        let finalView = try await waitForHostMoveStage(
          conn: conn,
          moveId: moveId,
          epoch: epoch,
          targets: [.done],
          timeoutSeconds: 600,
          retryReadErrors: true
        )
        landed = true
        guard accountEpoch == epoch else { throw CancellationError() }
        moveProgress = nil
        let laneName = finalView.result?.laneName
        moveOutcomeMessage = "Moved to \(ownerDisplayName)'s computer\(laneName.map { " as “\($0)”" } ?? "")."
        await refreshGuestState()
        return laneName
      } catch {
        if let dirError = error as? LaneShareGuestDirectoryError,
           dirError.directoryCode?.hasPrefix("host_stage_") == true {
          hostConfirmedNotLanded = true
        }
        let cancelled = Task.isCancelled || error is CancellationError || accountEpoch != epoch
        let msg = cancelled ? "Move cancelled." : laneShareGuestProblemFromError(error).message
        if offered && !landed && (!finished || cancelled) && activeConnection === conn {
          do {
            _ = try await conn.moveStep(op: "cancel", args: ["moveId": moveId])
          } catch {
            laneShareGuestStoreLog.warning("move cancel notification failed: \(error.localizedDescription, privacy: .public)")
          }
        }
        if accountEpoch == epoch {
          moveProgress = nil
          if !cancelled {
            moveErrorMessage = msg
          }
        }
        throw error
      }
    }
  }

  // MARK: - Private Move Helpers

  /// Runs a move operation inside a stored `Task` assigned to `moveTask` so
  /// `cancelActiveMove()`, `closeGuestLane()`, account switches, or caller
  /// cancellation all cancel the active move cleanly.
  private func runTrackedMove<T: Sendable>(
    epoch: UInt64,
    _ operation: @escaping @MainActor () async throws -> T
  ) async throws -> T {
    moveTask?.cancel()
    let inner = Task<T, Error> { @MainActor in
      try await operation()
    }
    let tracker = Task<Void, Never> { @MainActor in
      await withTaskCancellationHandler {
        _ = try? await inner.value
      } onCancel: {
        inner.cancel()
      }
    }
    moveTask = tracker
    defer {
      if accountEpoch == epoch, moveTask == tracker {
        moveTask = nil
      }
    }
    return try await withTaskCancellationHandler {
      try await inner.value
    } onCancel: {
      tracker.cancel()
    }
  }

  private func ensureMoveActive(epoch: UInt64, conn: LaneShareGuestConnection) throws {
    try Task.checkCancellation()
    guard accountEpoch == epoch, activeConnection === conn else {
      throw CancellationError()
    }
  }

  private func waitForHostMoveStage(
    conn: LaneShareGuestConnection,
    moveId: String,
    epoch: UInt64,
    targets: Set<LaneShareMoveStage>,
    timeoutSeconds: TimeInterval,
    retryReadErrors: Bool = false
  ) async throws -> LaneShareMoveView {
    let deadline = Date().addingTimeInterval(timeoutSeconds)
    while true {
      try ensureMoveActive(epoch: epoch, conn: conn)
      let view: LaneShareMoveView?
      do {
        let raw = try await conn.moveStep(op: "status", args: ["moveId": moveId])
        view = try LaneShareGuestConnection.decode(raw, as: LaneShareMoveView.self)
      } catch {
        if !retryReadErrors || Date() > deadline { throw error }
        try await Task.sleep(for: .seconds(1))
        continue
      }
      guard let view, view.moveId == moveId else {
        throw LaneShareGuestDirectoryError(code: "lane_share_move_failed", message: "The owner's computer answered for another move.")
      }
      if targets.contains(view.stage) { return view }
      if view.stage.isFinal {
        let fallback = view.stage == .declined ? "The owner declined the move." : "The move \(view.stage == .expired ? "expired" : "ended")."
        throw LaneShareGuestDirectoryError(
          code: "lane_share_move_failed",
          message: view.error ?? fallback,
          directoryCode: "host_stage_\(view.stage.rawValue)"
        )
      }
      if Date() > deadline {
        throw LaneShareGuestDirectoryError(code: "timeout", message: "The move took too long. Start it again.")
      }
      try await Task.sleep(for: .seconds(1))
    }
  }

  private static func machineSupports(action: String, on machine: ProjectCopyMachine, sync: SyncService) -> Bool {
    sync.commandDescriptor(for: action, on: machine)?.policy.allowsPhone == true
  }

  private static func sendPairedMoveCommand(
    _ action: String,
    args: [String: Any],
    on machine: ProjectCopyMachine,
    sync: SyncService
  ) async throws -> Any {
    try await sync.sendCommand(
      action: action,
      args: args,
      disconnectOnTimeout: false,
      timeoutNanoseconds: 45_000_000_000,
      targetProjectId: machine.projectId,
      targetProjectRootPath: machine.rootPath,
      fallbackToActiveProjectScope: machine.usesProjectLink
    )
  }

  private static func newMoveId() throws -> String {
    var bytes = [UInt8](repeating: 0, count: 16)
    let status = SecRandomCopyBytes(kSecRandomDefault, 16, &bytes)
    guard status == errSecSuccess else {
      laneShareGuestStoreLog.warning("SecRandomCopyBytes failed for moveId status=\(status, privacy: .public)")
      throw LaneShareGuestDirectoryError(code: "random_failed", message: "Could not start the move on this device.")
    }
    return "lsm_" + bytes.map { String(format: "%02x", $0) }.joined()
  }
}
