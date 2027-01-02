import SwiftUI
import UIKit
import AVKit

/// A plan approval the host accepted without naming the chat it started.
///
/// Presenting that as success would answer the card and leave the person with
/// no chat to look at, so it is refused like any other failed action.
/// The error card's title for a failed card answer (not "Couldn't load this chat").
let workCardAnswerErrorTitle = "Couldn't send your answer"

/// A failed card answer's error and the card it is about (desktop `approvalErrorRef`).
struct WorkCardAnswerError: Equatable {
  let itemId: String
  let message: String
}

/// Whether the host still holds this card open: the transcript's live cards,
/// reconciled with the card the host names (desktop `cardIsOpen`).
func workCardIsOpen(_ itemId: String, transcript: [WorkChatEnvelope], hostPendingInputItemId: String?) -> Bool {
  deriveWorkPendingInputQueue(from: transcript)
    .resolved(hostPendingInputItemId: hostPendingInputItemId)
    .contains { $0.itemId == itemId }
}

enum WorkPlanHandoffError: LocalizedError {
  case noChatStarted

  var errorDescription: String? {
    "The computer did not confirm the new implementation chat. The plan is still here, so you can implement it in this chat."
  }
}

func workFilteredQuestionAnswersForSubmit(
  _ answers: [String: AgentChatInputAnswerValue]
) -> [String: AgentChatInputAnswerValue] {
  answers.reduce(into: [:]) { acc, pair in
    switch pair.value {
    case .string(let raw):
      if !raw.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        acc[pair.key] = .string(raw)
      }
    case .strings(let values):
      let filtered = values.filter { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
      if !filtered.isEmpty { acc[pair.key] = .strings(filtered) }
    }
  }
}

extension WorkSessionDestinationContent {
  func cardIsOpen(_ itemId: String) -> Bool {
    workCardIsOpen(itemId, transcript: transcript, hostPendingInputItemId: hostPendingInputItemId)
  }

  /// A card answer that failed. A card that closed meanwhile (timed out, or
  /// answered elsewhere) has nothing waiting on the answer, so it shows as
  /// closed and nothing is reported; otherwise the error shows until the card closes.
  @MainActor
  func reportCardAnswerError(_ error: Error, itemId: String) {
    guard cardIsOpen(itemId) else { return }
    ADEHaptics.error()
    let message = error.localizedDescription
    errorMessage = message
    cardAnswerError = WorkCardAnswerError(itemId: itemId, message: message)
  }

  /// One plain line into the chat as a steer, as desktop's plan-card
  /// refresh does: a steer joins a running turn and starts one in an idle
  /// chat. It carries no pending comments and writes no held model pick.
  @MainActor
  func steerPlainText(_ text: String) async -> Bool {
    guard !isRetiredCursorChat else { return false }
    do {
      let delivery = try await syncService.steerChatSession(sessionId: sessionId, text: text)
      if case .dropped = delivery { throw CancellationError() }
      schedulePostSendReconciliation()
      return true
    } catch {
      ADEHaptics.error()
      errorMessage = "Couldn’t ask for new options. Ask this chat to check again."
      return false
    }
  }

  @MainActor
  func sendMessage(
    _ text: String,
    attachments inputAttachments: [WorkChatInputAttachment] = [],
    deliveryMode: WorkActiveSendMode = .queue,
    compactFirst: Bool? = nil
  ) async -> Bool {
    var text = text.trimmingCharacters(in: .whitespacesAndNewlines)
    // `/side` is ADE's, not the provider's: it opens (or writes to) this
    // chat's side chat and never reaches the main chat. Inside the side chat
    // itself the command just means "send this here".
    if let side = workParseSideSlashCommand(text) {
      if isSideChatSurface {
        guard !side.prompt.isEmpty else { return true }
        text = side.prompt
      } else {
        guard inputAttachments.isEmpty else {
          errorMessage = "A side chat takes text only. Remove the attachments, or send them to this chat."
          return false
        }
        return await openSideChatFromComposer(prompt: side.prompt)
      }
    }
    var useSteer = shouldSteerActiveTurn
    guard !sending || useSteer else { return false }
    // Pending thread comments marked for the next send ride this message. A
    // manual `/compact` is a command, not a reply, so it never takes them.
    let sendingThreadComments: [ChatThreadComment] = (
      !workChatIsManualCompactCommand(text)
      && syncService.supportsThreadComments(sessionId: sessionId)
    ) ? syncService.threadCommentsIntendedForSend(sessionId: sessionId) : []
    let includeThreadComments = !sendingThreadComments.isEmpty
    // With comments to carry, an empty field is a real send: the host builds
    // the message from the comments alone.
    guard !text.isEmpty || includeThreadComments else { return false }
    guard canSendChatMessages else { return false }
    // Never send on a DAEX Free Model before its ads are agreed to and this iPhone
    // allows tracking. Waits here for the answer, so a yes completes the send in
    // place and clears the draft; a no keeps the message and shows the ads-off card.
    if let heldModel = freeModelHoldingSend(useSteer: useSteer) {
      guard await askFreeModels(heldModel) else { return false }
      // Refresh steer/send preconditions after the wait, and the model it runs on now.
      useSteer = shouldSteerActiveTurn
      guard !sending || useSteer, canSendChatMessages, freeModelHoldingSend(useSteer: useSteer) == nil else { return false }
    }
    if workChatBlocksManualCompactSend(
      text: text,
      shouldSteer: useSteer,
      turnHintActive: liveTurnActiveHint == true
    ) {
      errorMessage = "Wait for this turn to finish before compacting."
      return false
    }

    // The echo goes up before the upload, not after it. Saving attachments is a
    // per-image round-trip to the host; waiting for it left the tap with no
    // visible result for seconds. Placeholder refs render the composer's own
    // downscaled image with an uploading state, then get swapped for the real
    // host paths before anything is sent.
    let pendingUploadRefs = WorkPendingUploadPreviewStore.shared.register(
      workChatInputReadyAttachments(inputAttachments)
    )
    // Desktop parity: the chosen active-turn mode rides the steer itself, so a
    // host that can honor it dispatches in one round-trip and the message never
    // enters the staged queue. Resolved before the send, not after it, so the
    // "turn is already active" resend below carries the same mode — that is
    // where a Send-now tap used to be silently downgraded to a staged message.
    let atomicDispatchMode = workChatAtomicSteerDispatchMode(
      deliveryMode: deliveryMode,
      dispatchModes: manualSteerDispatchModes
    )
    let willStage = sendWillQueueChatMessage || (useSteer && atomicDispatchMode == nil)
    let initialDeliveryState = willStage ? "queued" : "sending"
    // Imprint the sent comment card into the chat at 0ms (for both comments-only
    // and text+comments sends) and clear the composer chip simultaneously.
    let optimisticReviewBlock = includeThreadComments ? workFormatThreadReviewBlock(sendingThreadComments) : nil
    let echoText = workPrependThreadReview(text, block: optimisticReviewBlock)
    let echo = WorkLocalEchoMessage(
      text: echoText,
      timestamp: workDateFormatter.string(from: Date()),
      deliveryState: initialDeliveryState,
      attachments: pendingUploadRefs.isEmpty ? nil : pendingUploadRefs
    )
    let echoId = echo.id
    let showsEcho = !text.isEmpty || !pendingUploadRefs.isEmpty || optimisticReviewBlock != nil
    if showsEcho {
      localEchoMessages.append(echo)
    }
    let sendingCommentsToken = includeThreadComments
      ? syncService.beginSendingThreadComments(sessionId: sessionId, comments: sendingThreadComments)
      : nil
    var sendingCommentsCommitted = false
    defer {
      if !sendingCommentsCommitted, let token = sendingCommentsToken {
        syncService.restoreSendingThreadComments(token)
      }
    }
    // Before the first await: the echo rides this turn's overlays, so the
    // bubble is in the frame that follows the tap.
    syncThreadOverlays()
    sending = true

    // A model picked during a turn goes to the chat now, before the message
    // that starts the next turn, as the desktop's Send does. While a turn runs
    // by either signal (the live hint can be ahead of the row), the pick stays
    // held: writing it restarts the chat's runtime and stops that turn.
    if !useSteer, liveTurnActiveHint != true, !(await writeHeldModelPickBeforeSend()) {
      sending = false
      WorkPendingUploadPreviewStore.shared.release(pendingUploadRefs)
      localEchoMessages.removeAll { $0.id == echoId }
      return false
    }

    let attachmentRefs: [AgentChatFileRef]
    // A chat on a sleeping ADE Cloud computer: its files go to the account
    // with the held message (the computer has no live link to upload to).
    var cloudFiles: [CloudQueuedFile] = []
    let sendsThroughCloudAccount = !useSteer && syncService.chatSendsThroughCloudAccount(sessionId: sessionId)
    // Pin the model at Send. A wake or a new pick during file upload must
    // never deliver this message on the route that just failed.
    let carriedPick = sendsThroughCloudAccount ? heldModelPick(for: sessionId) : nil
    let cloudPicks = carriedPick.map { cloudPicksForSend($0) }
    let computerWasLive = showsHostLive
    do {
      if sendsThroughCloudAccount {
        attachmentRefs = []
        cloudFiles = try workChatCloudQueuedFiles(inputAttachments)
      } else {
        attachmentRefs = try await workChatSaveInputAttachments(
          inputAttachments,
          syncService: syncService,
          chatSessionId: sessionId
        )
      }
    } catch {
      sending = false
      WorkPendingUploadPreviewStore.shared.release(pendingUploadRefs)
      localEchoMessages.removeAll { $0.id == echoId }
      ADEHaptics.error()
      errorMessage = sendsThroughCloudAccount
        ? error.localizedDescription
        : unsentMessageText(error, computerWasLive: computerWasLive)
      return false
    }
    // Swap placeholders for host paths before the send: the echo's dedupe key
    // (text + attachment refs) has to match the transcript row that comes back,
    // or reconciliation would leave a duplicate bubble behind.
    updateLocalEchoAttachments(echoId: echoId, attachments: attachmentRefs.isEmpty ? nil : attachmentRefs)
    // Promote rather than release: the swap replaces the chip, and dropping the
    // in-memory image here would flash the generic placeholder while the fresh
    // chip fetched the copy we just uploaded.
    WorkPendingUploadPreviewStore.shared.promote(pendingUploadRefs, to: attachmentRefs)

    // The comments this send carries must be on the host first, as shown here.
    // A send without comments carries none, so nothing pending holds it back.
    if let sendingCommentsToken {
      do {
        try await syncService.flushThreadCommentsForSend(sendingCommentsToken)
        try syncService.confirmThreadCommentsForSend(
          sendingCommentsToken,
          hasOtherContent: !text.isEmpty || !inputAttachments.isEmpty
        )
      } catch {
        sending = false
        ADEHaptics.error()
        localEchoMessages.removeAll { $0.id == echoId }
        WorkPendingUploadPreviewStore.shared.release(pendingUploadRefs)
        errorMessage = error.localizedDescription
        return false
      }
    }

    defer { sending = false }
    do {
      let delivery: SyncChatMessageDelivery
      if useSteer {
        do {
          delivery = try await syncService.steerChatSession(
            sessionId: sessionId,
            text: text,
            attachments: attachmentRefs.isEmpty ? nil : attachmentRefs,
            dispatchMode: atomicDispatchMode,
            sendingThreadComments: sendingCommentsToken
          )
        } catch where workChatErrorIndicatesUnsupportedDispatchMode(error) {
          // An older host rejects a mode this client offers. On a normal chat,
          // omit the mode so the message stages instead of failing the send.
          // On the CTO surface queue is not offered: omitting the mode would
          // auto-route to interrupt, cancelling the running agent for a tap
          // that said Send during turn. Fail instead and keep the draft.
          if workChatShouldStageAfterUnsupportedDispatchMode(liveRedirectOnly: liveRedirectOnlySends) {
            updateLocalEchoDeliveryState(echoId: echoId, deliveryState: "queued")
            delivery = try await syncService.steerChatSession(
              sessionId: sessionId,
              text: text,
              attachments: attachmentRefs.isEmpty ? nil : attachmentRefs,
              dispatchMode: nil,
              sendingThreadComments: sendingCommentsToken
            )
          } else {
            ADEHaptics.error()
            localEchoMessages.removeAll { $0.id == echoId }
            WorkPendingUploadPreviewStore.shared.release(pendingUploadRefs)
            errorMessage = "This computer’s \(Brand.name) cannot send during the turn. Update it, or pick Interrupt & continue."
            return false
          }
        }
      } else {
        do {
          delivery = try await syncService.sendChatMessage(
            sessionId: sessionId,
            text: text,
            attachments: attachmentRefs.isEmpty ? nil : attachmentRefs,
            sendingThreadComments: sendingCommentsToken,
            compactFirst: compactFirst,
            cloudFiles: cloudFiles,
            cloudPicks: cloudPicks,
            clientSendId: echoId
          )
        } catch is CloudChatFilesNeedLiveLink {
          // A sleeping ADE Cloud chat with files whose computer runs an older
          // ADE with no queue: it was just woken. Upload the files over its
          // live link and send.
          let liveRefs = try await workChatSaveInputAttachments(
            inputAttachments,
            syncService: syncService,
            chatSessionId: sessionId
          )
          updateLocalEchoAttachments(echoId: echoId, attachments: liveRefs.isEmpty ? nil : liveRefs)
          do {
            delivery = try await syncService.sendChatMessage(
              sessionId: sessionId,
              text: text,
              attachments: liveRefs.isEmpty ? nil : liveRefs,
              sendingThreadComments: sendingCommentsToken,
              compactFirst: compactFirst,
              clientSendId: echoId
            )
          } catch where cloudPicks?.modelId == nil && workChatErrorIndicatesActiveTurn(error) {
            // The woken computer is mid-turn: steer, as below.
            if atomicDispatchMode == nil {
              updateLocalEchoDeliveryState(echoId: echoId, deliveryState: "queued")
            }
            delivery = try await syncService.steerChatSession(
              sessionId: sessionId,
              text: text,
              attachments: liveRefs.isEmpty ? nil : liveRefs,
              dispatchMode: atomicDispatchMode,
              sendingThreadComments: sendingCommentsToken
            )
          }
        } catch where cloudPicks?.modelId == nil && workChatErrorIndicatesActiveTurn(error) {
          if workChatIsManualCompactCommand(text) {
            ADEHaptics.error()
            localEchoMessages.removeAll { $0.id == echoId }
            WorkPendingUploadPreviewStore.shared.release(pendingUploadRefs)
            errorMessage = "Wait for this turn to finish before compacting."
            return false
          }
          // The row said idle but the runtime is busy. Resend as a steer — with
          // the mode attached, so an atomic send stays an atomic send and the
          // echo keeps its "sending" state instead of flashing "queued".
          if atomicDispatchMode == nil {
            updateLocalEchoDeliveryState(echoId: echoId, deliveryState: "queued")
          }
          delivery = try await syncService.steerChatSession(
            sessionId: sessionId,
            text: text,
            attachments: attachmentRefs.isEmpty ? nil : attachmentRefs,
            dispatchMode: atomicDispatchMode,
            sendingThreadComments: sendingCommentsToken
          )
        }
      }
      switch delivery {
      case .queued(let steerId):
        // Two hosts land here. An old one predates `dispatchMode` on
        // `chat.steer` (it shipped later than `chat.dispatchSteer`, which is
        // what the capability gate checks). A current one staged the row on
        // purpose because the live run refused an inline steer. The two-step
        // promotion is right for the first and harmless for the second, but only
        // the host can say whether it landed — so read the result rather than
        // assuming a non-throwing call delivered.
        if let steerId, let atomicDispatchMode {
          do {
            let dispatched = try await syncService.dispatchChatSteer(
              sessionId: sessionId,
              steerId: steerId,
              mode: atomicDispatchMode
            )
            if !dispatched {
              // Still staged on the host. Keep the queued echo and the chip so
              // the message stays visible until the turn boundary sends it.
              updateLocalEchoDeliveryState(echoId: echoId, deliveryState: "queued")
              upsertOptimisticPendingSteer(
                id: steerId,
                text: echoText,
                timestamp: echo.timestamp,
                attachments: attachmentRefs.isEmpty ? nil : attachmentRefs
              )
              schedulePostSendReconciliation(reconcileLocalEchoes: false)
              // The send succeeded — the message is staged, not failed — so the
              // shared tail's cleanup has to run here too. Returning without it
              // leaves a stale error banner over a send that worked.
              openingDeliveryWarning = nil
              errorMessage = nil
              if let token = sendingCommentsToken {
                sendingCommentsCommitted = true
                syncService.commitSendingThreadComments(token)
              }
              noteAdProofSent(echoId)
              return true
            }
          } catch {
            // Staging already succeeded on the host. Keep the single queued
            // message and clear the composer instead of restoring a duplicate
            // draft when the requested immediate dispatch fails.
            ADEHaptics.error()
            updateLocalEchoDeliveryState(echoId: echoId, deliveryState: "queued")
            upsertOptimisticPendingSteer(
              id: steerId,
              text: echoText,
              timestamp: echo.timestamp,
              attachments: attachmentRefs.isEmpty ? nil : attachmentRefs
            )
            schedulePostSendReconciliation(reconcileLocalEchoes: false)
            errorMessage = "Couldn’t send immediately. The message is still queued."
            if let token = sendingCommentsToken {
              sendingCommentsCommitted = true
              syncService.commitSendingThreadComments(token)
            }
            noteAdProofSent(echoId)
            return true
          }
          updateLocalEchoDeliveryState(echoId: echoId, deliveryState: nil)
          schedulePostSendReconciliation()
          break
        }
        updateLocalEchoDeliveryState(echoId: echoId, deliveryState: "queued")
        if let steerId {
          upsertOptimisticPendingSteer(
            id: steerId,
            text: echoText,
            timestamp: echo.timestamp,
            attachments: attachmentRefs.isEmpty ? nil : attachmentRefs
          )
        }
      case .sent:
        updateLocalEchoDeliveryState(echoId: echoId, deliveryState: nil)
        schedulePostSendReconciliation()
      case .dropped:
        // The steer queue is full; the host dropped the message (and emitted its
        // own transcript notice). Pull the optimistic echo so it doesn't linger
        // as if delivered, and return false so the composer restores the text
        // for a resend — matching desktop.
        ADEHaptics.error()
        localEchoMessages.removeAll { $0.id == echoId }
        errorMessage = "Message not sent — the queue is full. Wait for the current turn to finish, then resend."
        return false
      case .heldByServer:
        // ADE Cloud holds it until the chat's computer is up. The thread
        // draws the held message itself (`cloudHeldThread`), as a normal
        // sent message with the working line: one copy, so no echo as well.
        localEchoMessages.removeAll { $0.id == echoId }
      }
      // Only clear a pick taken by the host or queue, and preserve any newer pick.
      if let carriedPick, heldModelPick == carriedPick { heldModelPick = nil }
      if case .heldByServer = delivery {
        // Server queue holds text only; leave any hidden comments to restore.
      } else if let token = sendingCommentsToken {
        sendingCommentsCommitted = true
        syncService.commitSendingThreadComments(token)
      }
      openingDeliveryWarning = nil
      errorMessage = nil
      noteAdProofSent(echoId)
      return true
    } catch {
      ADEHaptics.error()
      localEchoMessages.removeAll { echo in
        echo.id == echoId
      }
      errorMessage = sendsThroughCloudAccount
        ? error.localizedDescription
        : unsentMessageText(error, computerWasLive: computerWasLive)
      return false
    }
  }

  /// A computer out of reach is said by name, as the desktop does. Any other
  /// failure keeps its own words, a link lost in the middle of the send too:
  /// the computer may have the message.
  private func unsentMessageText(_ error: Error, computerWasLive: Bool) -> String {
    let neverSent = (error as NSError).userInfo["ADEErrorCode"] as? String == "not_connected"
    guard neverSent || !computerWasLive else { return error.localizedDescription }
    let name = syncService.isCloudFleetKey(sessionCloudMachineKey)
      ? ADECloudMachine.name
      : syncService.chatMachineName(sessionId: sessionId) ?? "this computer"
    return "Can’t reach \(name), so the message was not sent. It is back in the composer."
  }

  /// The chat's deleted ADE Cloud computer was replaced, and the new one
  /// joined the account holding this chat: route reads and sends to it and
  /// read its copy, in place. Waits for a send in flight to settle (the
  /// `sending` change runs it again).
  @MainActor
  func followMovedCloudChat() async {
    guard !sending, chatDestinationVisible else { return }
    // Its computer was deleted while this screen showed: the saved copy, as
    // after a restart (the deleted line, and a send that continues the chat).
    if let deleted = syncService.cloudDeletedChatContext(sessionId: sessionId, fleetKey: sessionCloudMachineKey, from: chatContext) {
      followedCloudChat = deleted
      registerChatCommandScope()
      rebindThreadModelIfNeeded()
    }
    guard let moved = syncService.cloudMovedChatContext(sessionId: sessionId, from: chatContext) else { return }
    followedCloudChat = moved
    registerChatCommandScope()
    syncService.retainChatEventSubscription(sessionId: sessionId)
    rebindThreadModelIfNeeded()
    _ = try? await syncService.subscribeToChatEvents(sessionId: sessionId, requestSnapshot: true)
  }

  /// Pricing v3: a person sent this message from the chat's composer, so the
  /// chat's DAEX Cloud computer, one active borrowed runner it may share, or
  /// the cloud iPhone it holds is in use. A cloud chat covers its own machine,
  /// never a borrowed runner; a local lane chooses one active runner.
  /// Only the composer calls it: never a CLI session, an automation or an outside agent.
  func noteAdProofSent(_ messageId: String) {
    let ownInstanceId = personalChat ? nil : syncService.cloudServerInstance(fleetKey: sessionCloudMachineKey)?.id
    let instanceId = ownInstanceId ?? borrowedRunnerInstanceId
    cloudNoteMessageSent(instanceId: instanceId, sessionId: sessionId, messageId: messageId)
  }

  /// Runs the post-send refresh cascade (transcript → artifacts → summary →
  /// session) behind the composer instead of in front of it.
  ///
  /// The host has already accepted the message at this point; holding `sending`
  /// through four serial round-trips kept the spinner up and the composer gated
  /// for the whole cascade. Chained onto the previous post-send refresh so two
  /// quick sends can't interleave two transcript loads.
  @MainActor
  func schedulePostSendReconciliation(reconcileLocalEchoes: Bool = true) {
    let previous = postSendRefreshTask
    postSendRefreshTask = Task { @MainActor in
      await previous?.value
      guard !Task.isCancelled else { return }
      await refreshChatStateAfterAction(forceRemote: true)
      guard !Task.isCancelled else { return }
      if reconcileLocalEchoes {
        reconcileLocalEchoMessages()
      }
    }
  }

  @MainActor
  func interruptSession(mode: AgentChatStopMode = .stopAndClear) async {
    do {
      try await syncService.interruptChatSession(sessionId: sessionId, mode: mode)
      await refreshChatStateAfterAction(forceRemote: true)
      errorMessage = nil
    } catch {
      ADEHaptics.error()
      errorMessage = error.localizedDescription
    }
  }

  @MainActor
  func restoreCancelledQueue(recoveryId: String) async {
    do {
      let result = try await syncService.restoreCancelledChatQueue(
        sessionId: sessionId,
        recoveryId: recoveryId
      )
      guard result.restored else {
        errorMessage = "The cancelled queue can no longer be restored."
        return
      }
      ADEHaptics.success()
      await refreshChatStateAfterAction(forceRemote: true)
      errorMessage = nil
    } catch {
      ADEHaptics.error()
      errorMessage = "Couldn’t restore the cancelled queue. \(error.localizedDescription)"
    }
  }

  /// Don't continue (`enabled: false`) and Try again / Turn on (`enabled: true`)
  /// are the same host call — `chat.updateSession { autoContinueAtUsageLimit }`.
  /// Re-enabling clears a `paused` streak host-side and arms once more.
  @MainActor
  func setUsageLimitAutoContinue(_ enabled: Bool) async {
    do {
      // Only an opt-out has a pending row to cancel; re-enabling asks the host
      // to arm a fresh one, so cancelling here would race its own replacement.
      if !enabled,
         let schedule = WorkUsageLimitOptOut.pendingSchedule(composerChatSummary?.scheduledWork),
         syncService.canInvokeChatRemoteAction("chat.cancelScheduledWork", sessionId: sessionId) {
        _ = try? await syncService.cancelScheduledWork(sessionId: sessionId, scheduleId: schedule.id)
      }
      _ = try await syncService.updateChatSession(
        sessionId: sessionId,
        autoContinueAtUsageLimit: enabled
      )
      await refreshChatStateAfterAction(forceRemote: true)
      errorMessage = nil
    } catch {
      ADEHaptics.error()
      errorMessage = error.localizedDescription
    }
  }

  /// Resume now — send the continue prompt immediately instead of waiting for
  /// the scheduled fire.
  ///
  /// Host support is not re-checked here. The sheet's only caller already nils
  /// the button out when the host predates `chat.resumeUsageLimitNow`, so an
  /// unsupported host has nothing to tap. Viewer devices and offline hosts fall
  /// through to `SyncService.resumeUsageLimitNow`, whose
  /// `requireInvokableRemoteAction` gate names the actual cause — telling a
  /// viewer to update the host would be a lie.
  @MainActor
  func resumeUsageLimitNow() async {
    do {
      let result = try await syncService.resumeUsageLimitNow(sessionId: sessionId)
      // A refusal answers normally with `ok: false` — the host declined to send
      // because there is nothing live to resume, or a resume is already in
      // flight. Nothing was sent, so this must not read as a success: show the
      // host's sentence verbatim (the desktop popover shows the same one) and
      // keep the failure haptic. Still refresh, because the refusal itself
      // means this client's view of the limit is stale.
      if let refusal = result.refusalMessage {
        ADEHaptics.error()
        await refreshChatStateAfterAction(forceRemote: true)
        errorMessage = refusal
        return
      }
      ADEHaptics.success()
      await refreshChatStateAfterAction(forceRemote: true)
      errorMessage = nil
    } catch {
      ADEHaptics.error()
      errorMessage = error.localizedDescription
    }
  }

  /// Continue the interrupted task on another signed-in account. The original
  /// thread stays parked; the host starts a new chat.
  @MainActor
  func continueUsageLimitOnAlternate() async {
    do {
      let result = try await syncService.continueUsageLimitOnAlternate(sessionId: sessionId)
      if let refusal = result.refusalMessage {
        ADEHaptics.error()
        await refreshChatStateAfterAction(forceRemote: true)
        errorMessage = refusal
        return
      }
      ADEHaptics.success()
      await refreshChatStateAfterAction(forceRemote: true)
      errorMessage = nil
    } catch {
      ADEHaptics.error()
      errorMessage = error.localizedDescription
    }
  }

  /// The machine this chat lives on: a roster machine for a chat on another
  /// machine, else the workspace owner.
  var chatMachineKey: String {
    syncService.routedRemoteMachineChat(sessionId)?.machineKey ?? syncService.workspaceMachineKey ?? "focused"
  }

  /// The sign-in card may run here.
  var providerSignInAllowed: Bool { !isReadOnlyQuickLook && !isRetiredCursorChat }

  /// The chat machine's connection, where a signed-out agent signs in again;
  /// nil for a chat on a machine the phone has no connection to, which must
  /// never sign in this one instead.
  var providerSignInHost: ProviderAccountsHost? {
    // Resting DAEX Cloud chats read at rest and must never probe live provider
    // auth on a sleeping cloud computer (or on another workspace owner).
    if savedCloudCopyAccountKey != nil { return nil }
    // A chat opened on a machine that is no longer workspace must resolve through
    // the fleet connection for its own machine, never falling back to `syncService`.
    if let contextMachineKey = personalChat ? personalChatMachineKey : chatContext?.machineKey,
       contextMachineKey != syncService.workspaceMachineKey {
      return syncService.machineFleet?.connection(for: contextMachineKey)
    }
    let remote = syncService.remoteChatConnection(for: sessionId)
    if remote == nil && syncService.isRemoteMachineChat(sessionId: sessionId) { return nil }
    return remote ?? syncService
  }

  /// The chat's own machine is an ADE Cloud computer (its key, never the
  /// tab's machine unless the chat lives there).
  var providerSignInIsAdeCloud: Bool {
    syncService.isCloudFleetKey(sessionCloudMachineKey)
  }

  /// That computer's id while the account still lists it, for the card's Wake.
  var providerSignInCloudInstanceId: String? {
    guard providerSignInIsAdeCloud,
          let instance = syncService.cloudServerInstance(fleetKey: sessionCloudMachineKey), !instance.isGone else { return nil }
    return instance.id
  }

  /// The chat's machine, by name, for the sign-in card.
  var providerSignInMachineName: String {
    if let remote = syncService.remoteChatConnection(for: sessionId) { return remote.hostName ?? "its computer" }
    // Another machine's chat with no connection to it: never this one's name.
    if syncService.isRemoteMachineChat(sessionId: sessionId) { return "its computer" }
    return syncService.hostName ?? "this computer"
  }

  /// Reads the chat machine's accounts and provider connection email for the
  /// account row. Uses `providerSignInHost` so resting DAEX Cloud chats or
  /// unreachable remote machines never probe live auth or another machine.
  func chatAccountRegistryLoader(provider: String) -> (@MainActor () async throws -> WorkChatAccountRegistry)? {
    guard let host = providerSignInHost, host.providerAccountsConnected else { return nil }
    let accountProvider = ProviderAccountProvider(rawValue: provider)
    let supportsRegistry = accountProvider != nil && host.supportsProviderAccounts
    let currentSessionId = sessionId
    let sync = syncService
    return {
      var accounts: [ProviderAccount] = []
      var quota: MobileUsageQuotaSnapshot? = nil
      if supportsRegistry, let accountProvider {
        let client = ProviderAccountsClient(host: host)
        accounts = try await client.list(accountProvider)
        // Room left beside each account is a nicety; the list stands without it.
        quota = try? await client.quotaSnapshot(refresh: false)
      }
      var providerEmail = workProviderConnectionAccountEmail(
        from: sync.cachedBundledAiStatus(for: host, sessionId: currentSessionId),
        provider: provider
      )
      if providerEmail == nil, !supportsRegistry, provider != "opencode" {
        let status = try? await host.runProviderAccountsCommand("ai.getStatus", args: [:]) as? [String: Any]
        providerEmail = workProviderConnectionAccountEmail(from: status, provider: provider)
      }
      return WorkChatAccountRegistry(
        accounts: accounts,
        quota: quota,
        providerAccountEmail: providerEmail
      )
    }
  }

  /// The account row's switch, when this device may move the chat.
  var chatAccountSwitchAction: (@MainActor (String) async -> String?)? {
    if isReadOnlyQuickLook || isRetiredCursorChat { return nil }
    guard syncService.canInvokeChatRemoteAction("chat.switchAccount", sessionId: sessionId) else { return nil }
    return { instanceId in await switchChatAccount(to: instanceId) }
  }

  /// Move this chat to another signed-in account on its machine (queuing for
  /// next turn when mid-turn). Returns the sentence shown when refused.
  @MainActor
  func switchChatAccount(to instanceId: String) async -> String? {
    do {
      let result = try await syncService.switchChatAccount(
        sessionId: sessionId,
        instanceId: instanceId,
        queueIfBusy: true
      )
      await refreshChatStateAfterAction(forceRemote: true)
      if let refusal = result.refusalMessage {
        ADEHaptics.error()
        return refusal
      }
      ADEHaptics.success()
      return nil
    } catch {
      ADEHaptics.error()
      return error.localizedDescription
    }
  }

  /// Move this chat to another compatible API key / Google sign-in / OpenCode
  /// connection on its machine (queuing for next turn when mid-turn).
  @MainActor
  func switchChatAccountConnection(
    to target: WorkChatAccountConnectionTarget,
    modelId: String
  ) async -> String? {
    do {
      switch target.kind {
      case .providerAccount(let harness, let instanceId):
        _ = try await syncService.updateChatSession(
          sessionId: sessionId,
          modelId: modelId,
          connection: ChatSessionConnection(id: "account:\(instanceId)", keyVersion: nil),
          connectionTarget: harness,
          queueIfBusy: true
        )
      case .antigravityGoogle:
        _ = try await syncService.updateChatSession(
          sessionId: sessionId,
          modelId: modelId,
          connection: ChatSessionConnection(id: "account:google", keyVersion: nil),
          connectionTarget: .antigravity,
          queueIfBusy: true
        )
      case .nativeKey(let harness, let nativeProvider, let revision, let isCloud):
        if isCloud && (harness == .claude || harness == .codex),
           let version = CloudKeyVersion(revision) {
          _ = try await syncService.updateChatSession(
            sessionId: sessionId,
            modelId: modelId,
            connectionTarget: harness,
            cloudApiKey: harness.rawValue,
            cloudKeyVersion: version,
            queueIfBusy: true
          )
        } else {
          _ = try await syncService.updateChatSession(
            sessionId: sessionId,
            modelId: modelId,
            connection: ChatSessionConnection(
              id: ConnectionSelection.key(nativeProvider, keyVersion: revision).id,
              keyVersion: revision
            ),
            connectionTarget: harness,
            queueIfBusy: true
          )
        }
      case .apiConnection(let harness, let connectionId, let revision, let routedModelId):
        guard let route = ConnectionRoute(
          harness: harness,
          id: connectionId,
          revision: revision,
          model: routedModelId
        ) else {
          return "Couldn’t verify this API connection. Choose again."
        }
        _ = try await syncService.updateChatSession(
          sessionId: sessionId,
          modelId: routedModelId,
          presetId: .some(route.presetId),
          connectionTarget: harness,
          queueIfBusy: true
        )
      case .openCodeConnection(let selection, let routedModelId):
        _ = try await syncService.updateChatSession(
          sessionId: sessionId,
          modelId: routedModelId,
          openCodeSelection: selection,
          connectionKeyVersion: selection.keyVersion,
          queueIfBusy: true
        )
      }
      await refreshChatStateAfterAction(forceRemote: true)
      ADEHaptics.success()
      return nil
    } catch {
      ADEHaptics.error()
      return error.localizedDescription
    }
  }

  /// Records a GitHub issue the composer's Issue context menu picked on this
  /// chat, through the same lane link the desktop composer writes.
  @MainActor
  func attachGitHubIssueToChat(_ issue: GitHubIssueRow, repo: GitHubRepoRefDTO) async {
    guard let payload = WorkLaunchIssue
      .github(issue, owner: repo.owner, repo: repo.name)
      .githubIssuePayload else { return }
    do {
      try await syncService.attachGitHubIssueToChat(chatSessionId: sessionId, issues: [payload])
      await refreshChatStateAfterAction(forceRemote: true)
      ADEHaptics.success()
      errorMessage = nil
    } catch {
      ADEHaptics.error()
      errorMessage = error.localizedDescription
    }
  }

  @MainActor
  func backgroundChatCommand(itemId: String) async {
    do {
      let result = try await syncService.backgroundChatCommand(sessionId: sessionId, itemId: itemId)
      if result.moved {
        ADEHaptics.success()
        errorMessage = nil
      } else {
        errorMessage = result.reason ?? "The command could not be moved to the background."
      }
      await refreshChatStateAfterAction(forceRemote: true)
    } catch {
      ADEHaptics.error()
      errorMessage = error.localizedDescription
    }
  }

  func stopChatTask(taskId: String) async {
    do {
      try await syncService.stopChatTask(sessionId: sessionId, taskId: taskId)
      await refreshChatStateAfterAction(forceRemote: true)
      errorMessage = nil
    } catch {
      ADEHaptics.error()
      errorMessage = error.localizedDescription
    }
  }

  @MainActor
  func recoverCodexTurn(sessionId targetSessionId: String, turnId: String, action: String) async throws -> String {
    let result = try await syncService.recoverCodexTurn(
      sessionId: targetSessionId,
      turnId: turnId,
      action: action
    )
    await refreshChatStateAfterAction(forceRemote: true)
    errorMessage = nil
    return workTurnRecoveryFeedback(status: result.status)
  }

  /// The CTO thread's reaction send, while the chat takes one: the CTO chat,
  /// not archived, on a machine that knows `chat.reactToMessage`. Asked of and
  /// sent to the chat's own machine (`SyncService.reactToMessage`).
  var assistantReactionAction: (@MainActor (_ targetKey: String, _ emoji: String?, _ part: WorkChatReactionPart?) async throws -> Void)? {
    guard let summary = composerChatSummary,
          summary.identityKey == "cto",
          summary.archivedAt == nil,
          syncService.supportsChatRemoteAction("chat.reactToMessage", sessionId: sessionId) else { return nil }
    let sessionId = sessionId
    let syncService = syncService
    return { targetKey, emoji, part in
      _ = try await syncService.reactToMessage(sessionId: sessionId, targetKey: targetKey, emoji: emoji, part: part)
    }
  }

  @MainActor
  func runUnprocessedMessage(_ message: WorkChatMessage) async throws {
    guard liveTurnActiveHint != true && !shouldSteerActiveTurn else {
      throw NSError(
        domain: "ADE",
        code: 28,
        userInfo: [NSLocalizedDescriptionKey: "A turn is already active. Wait for it to finish, then run this message."]
      )
    }
    guard !sending else {
      throw NSError(
        domain: "ADE",
        code: 27,
        userInfo: [NSLocalizedDescriptionKey: "Another message is already being sent."]
      )
    }
    let steerId = message.steerId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    guard !steerId.isEmpty else {
      throw NSError(
        domain: "ADE",
        code: 25,
        userInfo: [NSLocalizedDescriptionKey: "This message is missing its durable delivery identifier."]
      )
    }
    sending = true
    defer { sending = false }
    _ = try await syncService.resolveUnprocessedMessage(
      sessionId: sessionId,
      steerId: steerId,
      action: "run_next"
    )
    await refreshChatStateAfterAction(forceRemote: true)
    errorMessage = nil
  }

  @MainActor
  func editUnprocessedMessage(_ message: WorkChatMessage) async throws {
    let text = message.markdown.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !text.isEmpty else {
      throw NSError(
        domain: "ADE",
        code: 26,
        userInfo: [NSLocalizedDescriptionKey: "This message has no editable text."]
      )
    }
    composerDraftRestore = WorkChatComposerDraftRestore(
      text: text,
      replacesExistingDraft: true
    )
    errorMessage = nil
  }

  @MainActor
  func dismissUnprocessedMessage(_ message: WorkChatMessage) async throws {
    let steerId = message.steerId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    guard !steerId.isEmpty else {
      throw NSError(
        domain: "ADE",
        code: 25,
        userInfo: [NSLocalizedDescriptionKey: "This message is missing its durable delivery identifier."]
      )
    }
    _ = try await syncService.resolveUnprocessedMessage(
      sessionId: sessionId,
      steerId: steerId,
      action: "dismiss"
    )
    await refreshChatStateAfterAction(forceRemote: true)
    errorMessage = nil
  }

  @MainActor
  func approveRequest(itemId: String, decision: AgentChatApprovalDecision, responseText: String? = nil) async {
    do {
      let responseValue = responseText?.trimmingCharacters(in: .whitespacesAndNewlines)
      try await syncService.approveChatSession(
        sessionId: sessionId,
        itemId: itemId,
        decision: decision,
        responseText: responseValue?.isEmpty == true ? nil : responseValue
      )
      await refreshChatStateAfterAction(forceRemote: true)
      errorMessage = nil
    } catch {
      ADEHaptics.error()
      errorMessage = error.localizedDescription
    }
  }

  /// "Implement in a new chat": approve the plan and let the host start a chat
  /// of its own for it, then open that chat. The planning chat keeps the plan
  /// and its whole conversation, so this is a fork of the work, not a move.
  ///
  /// A host that answers without a chat id is not a success — the plan was not
  /// implemented anywhere the person can see — so it is reported rather than
  /// leaving the card optimistically answered.
  @MainActor
  func implementPlanInNewChat(itemId: String) async {
    do {
      let result = try await syncService.respondToChatInput(
        sessionId: sessionId,
        itemId: itemId,
        decision: .accept,
        planAction: "new_chat"
      )
      guard let implementationSessionId = result.implementationSessionId?
        .trimmingCharacters(in: .whitespacesAndNewlines),
        !implementationSessionId.isEmpty
      else {
        throw WorkPlanHandoffError.noChatStarted
      }
      await refreshChatStateAfterAction(forceRemote: true)
      errorMessage = nil
      // The handoff stands — the chat exists and holds the plan — but the open
      // is the person's to see: if they left the planning screen while the call
      // ran, do not push the implementation chat over whatever they moved to.
      guard chatDestinationVisible else { return }
      syncService.requestedWorkSessionNavigation = WorkSessionNavigationRequest(
        sessionId: implementationSessionId,
        laneId: (session ?? initialSession)?.laneId
      )
    } catch WorkPlanHandoffError.noChatStarted {
      ADEHaptics.error()
      errorMessage = WorkPlanHandoffError.noChatStarted.localizedDescription
    } catch {
      reportCardAnswerError(error, itemId: itemId)
    }
  }

  @MainActor
  func cancelSteer(_ steerId: String) async {
    do {
      try await syncService.cancelChatSteer(sessionId: sessionId, steerId: steerId)
      optimisticPendingSteers.removeAll { $0.id == steerId }
      await refreshChatStateAfterAction(forceRemote: true)
      errorMessage = nil
    } catch {
      ADEHaptics.error()
      errorMessage = error.localizedDescription
    }
  }

  @MainActor
  func moveSteer(_ steerId: String, toIndex: Int) async {
    do {
      try await syncService.moveChatSteer(sessionId: sessionId, steerId: steerId, toIndex: toIndex)
      await refreshChatStateAfterAction(forceRemote: true)
      errorMessage = nil
    } catch {
      ADEHaptics.error()
      errorMessage = error.localizedDescription
    }
  }

  @MainActor
  func editSteer(_ steerId: String, _ text: String) async {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return }
    do {
      try await syncService.editChatSteer(sessionId: sessionId, steerId: steerId, text: trimmed)
      if let index = optimisticPendingSteers.firstIndex(where: { $0.id == steerId }) {
        optimisticPendingSteers[index] = WorkPendingSteerModel(
          id: steerId,
          text: trimmed,
          attachments: optimisticPendingSteers[index].attachments,
          turnId: optimisticPendingSteers[index].turnId,
          timestamp: workDateFormatter.string(from: Date())
        )
      }
      await refreshChatStateAfterAction(forceRemote: true)
      errorMessage = nil
    } catch {
      ADEHaptics.error()
      errorMessage = error.localizedDescription
    }
  }

  @MainActor
  func dispatchSteerInline(_ steerId: String) async {
    await dispatchSteer(steerId, mode: "inline")
  }

  @MainActor
  func dispatchSteerInterrupt(_ steerId: String) async {
    await dispatchSteer(steerId, mode: "interrupt")
  }

  /// Promote a staged row into the live turn.
  ///
  /// The chip is cleared only when the host reports it actually dispatched. Both
  /// modes can answer `dispatchedAt: null` without throwing — an inline steer the
  /// run refuses, or a promotion whose row already left the queue — and clearing
  /// the chip there makes the message vanish from view before it is sent.
  @MainActor
  private func dispatchSteer(_ steerId: String, mode: String) async {
    do {
      let dispatched = try await syncService.dispatchChatSteer(
        sessionId: sessionId,
        steerId: steerId,
        mode: mode
      )
      if dispatched { optimisticPendingSteers.removeAll { $0.id == steerId } }
      await refreshChatStateAfterAction(forceRemote: true)
      errorMessage = nil
    } catch {
      ADEHaptics.error()
      errorMessage = error.localizedDescription
    }
  }

  /// True when the chat now runs on the model, or holds it for the next send.
  @MainActor
  @discardableResult
  func selectModel(_ modelId: String, provider pickedProvider: String? = nil, payer picked: WorkPayerChange = .model) async -> Bool {
    guard !isRetiredCursorChat else { return false }
    // A chat that reports to its parent never runs an ADE Free Model (the
    // brain refuses the switch too): say why instead of holding a dead pick.
    if workIsAdeFreeModel(modelId),
       let summary = composerChatSummary,
       workChatReportsToParent(spawnKind: summary.spawnKind, parentSessionId: summary.orchestrationParentSessionId) {
      ADEHaptics.error()
      errorMessage = workAdeFreeModelsReportingChatMessage
      return false
    }
    let pickedProvider = pickedProvider.flatMap { nonEmptyTrimmed($0) }
    // A saved API connection runs only its own models: a model from anywhere
    // else (a free one, say) leaves it, and the computer must hear that.
    let current = composerChatSummary
    let payer: WorkPayerChange = picked == .model && ConnectionRoute.isConnectionRoute(current?.presetId)
      && modelId != (current?.modelId ?? current?.model) ? .leavesPreset : picked
    if payer != .model, holdsModelPicks {
      // Who pays is confirmed by the computer before a message goes. It never waits on the phone.
      ADEHaptics.error()
      errorMessage = picksRideCloudSend
        ? "Wake this chat’s computer before you change its account or key."
        : "Wait for this turn to finish before you change the account or key."
      return false
    }
    if holdsModelPicks {
      let current = composerChatSummary.map { $0.modelId ?? $0.model }
      if workModelIdsEquivalent(modelId, current) {
        // Back to the model the chat runs on: no model waits any more. A
        // resting cloud chat keeps a level or Fast picked on its own.
        if picksRideCloudSend, var pick = heldModelPick(for: sessionId), pick.reasoningEffort != nil || pick.fastMode != nil {
          pick.modelId = nil
          pick.provider = nil
          heldModelPick = pick
        } else {
          heldModelPick = nil
        }
      } else {
        heldModelPick = WorkHeldModelPick(sessionId: sessionId, modelId: modelId, provider: pickedProvider)
      }
      errorMessage = nil
      if let summary = chatSummary {
        WorkComposerPreferences.save(
          provider: pickedProvider ?? workComposerRuntimeProvider(forModelId: modelId, currentProvider: summary.provider),
          modelId: modelId,
          runtimeMode: workInitialRuntimeMode(summary),
          reasoningEffort: summary.reasoningEffort ?? "",
          codexFastMode: summary.effectiveFastMode
        )
      }
      ADEHaptics.light()
      return true
    }
    // A pick made while no turn runs replaces any held one.
    heldModelPick = nil
    do {
      switch payer {
      case .model:
        _ = try await syncService.updateChatSession(sessionId: sessionId, modelId: modelId)
      case .preset(let presetId):
        _ = try await syncService.updateChatSession(sessionId: sessionId, modelId: modelId, presetId: .some(presetId))
      case .openCodeKey(let version):
        _ = try await syncService.updateChatSession(sessionId: sessionId, modelId: modelId, connectionKeyVersion: version)
      case .openCodeSelection(let selection):
        guard pickedProvider == "opencode", selection.acceptsOpenCodeModel(modelId) else {
          errorMessage = "Choose the OpenCode model and its account or key together."
          return false
        }
        _ = try await syncService.updateChatSession(
          sessionId: sessionId, modelId: modelId, openCodeSelection: selection, connectionKeyVersion: selection.keyVersion
        )
      case .leavesPreset:
        _ = try await syncService.updateChatSession(sessionId: sessionId, modelId: modelId, presetId: .some(nil))
      case .connection(let connection, let target):
        guard pickedProvider == target.rawValue else {
          errorMessage = "Choose the model and its account or key together."
          return false
        }
        _ = try await syncService.updateChatSession(
          sessionId: sessionId, modelId: modelId, connection: connection, connectionTarget: target
        )
      case .grokConnection(let connection):
        guard pickedProvider == "grok", connection.isValid else {
          errorMessage = "Choose a Grok Build model and billing option together."
          return false
        }
        _ = try await syncService.updateChatSession(
          sessionId: sessionId,
          modelId: modelId,
          presetId: .some(nil),
          connection: connection,
          connectionTarget: nil
        )
      }
      await refreshChatStateAfterAction(forceRemote: true)
      errorMessage = nil
      // Persist as the app-wide "last used" model so the next New Chat opens on
      // it. The inline picker is cross-provider (a Claude chat can pick e.g. a
      // Codex model), so re-derive the provider from the picked model rather
      // than persisting the chat's old provider — otherwise restore would seed a
      // mismatched provider/model pair the New Chat init does not reconcile.
      // Keep the independent composer settings when the model changes provider.
      // A saved API connection's model means nothing to a new chat without its key.
      if !payer.usesSavedAPI, let summary = chatSummary {
        let resolvedProvider = pickedProvider ?? workComposerRuntimeProvider(forModelId: modelId, currentProvider: summary.provider)
        WorkComposerPreferences.save(
          provider: resolvedProvider,
          modelId: modelId,
          runtimeMode: workInitialRuntimeMode(summary),
          reasoningEffort: summary.reasoningEffort ?? "",
          codexFastMode: summary.effectiveFastMode
        )
      }
      ADEHaptics.light()
      return true
    } catch {
      ADEHaptics.error()
      errorMessage = error.localizedDescription
      return false
    }
  }

  @MainActor
  func takeOverSubagent() async {
    do {
      let updated = try await syncService.updateChatSession(sessionId: sessionId, spawnKind: "peer")
      applySpawnKindSessionUpdate(updated, spawnKind: updated.spawnKind ?? .peer)
      errorMessage = nil
      ADEHaptics.light()
    } catch {
      ADEHaptics.error()
      errorMessage = error.localizedDescription
    }
  }

  @MainActor
  func keepReportingSubagent() async {
    do {
      let updated = try await syncService.updateChatSession(
        sessionId: sessionId,
        subagentTakeoverPromptShown: true
      )
      applySpawnKindSessionUpdate(updated)
      errorMessage = nil
    } catch {
      ADEHaptics.error()
      errorMessage = error.localizedDescription
    }
  }

  @MainActor
  func applySpawnKindSessionUpdate(
    _ updated: AgentChatSession,
    spawnKind: AgentChatSpawnKind? = nil
  ) {
    let shownAtFallback = ISO8601DateFormatter().string(from: Date())
    guard let summary = workApplyingSpawnKindUpdate(
      current: chatSummary,
      fallback: lastKnownChatSummary ?? initialChatSummary,
      spawnKind: spawnKind ?? updated.spawnKind,
      subagentTakeoverPromptShownAt: updated.subagentTakeoverPromptShownAt,
      shownAtFallback: shownAtFallback
    ) else { return }
    chatSummary = summary
    lastKnownChatSummary = summary
    syncService.cacheChatSummary(summary)
  }

  @MainActor
  func selectReasoningEffort(_ effort: String) async {
    guard !isRetiredCursorChat else { return }
    let trimmed = effort.trimmingCharacters(in: .whitespacesAndNewlines)
    if holdPick({ $0.reasoningEffort = trimmed }) {
      ADEHaptics.light()
      return
    }
    do {
      _ = try await syncService.updateChatSession(sessionId: sessionId, reasoningEffort: trimmed)
      await refreshChatStateAfterAction(forceRemote: true)
      errorMessage = nil
      // Mirror into the app-wide "last used" selection so the next New Chat
      // restores it. Persisting from here (not only from selectModel) covers a
      // combined model+effort inline change, where selectModel ran first with the
      // prior effort and would otherwise leave the stored effort stale.
      if let summary = chatSummary {
        WorkComposerPreferences.save(
          provider: summary.provider,
          modelId: summary.modelId ?? summary.model,
          runtimeMode: workInitialRuntimeMode(summary),
          reasoningEffort: trimmed,
          codexFastMode: summary.effectiveFastMode
        )
      }
      ADEHaptics.light()
    } catch {
      ADEHaptics.error()
      errorMessage = error.localizedDescription
    }
  }

  @MainActor
  /// Applies a Copilot context tier and Auto profile to this chat. The runtime
  /// answers a profile change as pending until the next message; the chat state
  /// refresh shows that through `copilotAutoTierPending`.
  func selectCopilotTiers(_ contextTier: String, _ autoTier: String?) async -> Bool {
    guard !isRetiredCursorChat else { return false }
    do {
      _ = try await syncService.updateChatSession(
        sessionId: sessionId,
        copilotContextTier: contextTier,
        copilotAutoTier: autoTier
      )
      await refreshChatStateAfterAction(forceRemote: true)
      errorMessage = nil
      ADEHaptics.light()
      return true
    } catch {
      ADEHaptics.error()
      errorMessage = error.localizedDescription
      return false
    }
  }

  func selectCodexFastMode(_ enabled: Bool) async -> Bool {
    guard !isRetiredCursorChat else { return false }
    if holdPick({ $0.fastMode = enabled }) {
      ADEHaptics.light()
      return true
    }
    do {
      _ = try await syncService.updateChatSession(sessionId: sessionId, codexFastMode: enabled)
      await refreshChatStateAfterAction(forceRemote: true)
      errorMessage = nil
      // Mirror the fast-mode change into the app-wide "last used" selection (the
      // model / effort are unchanged by a fast-mode toggle) so a combined inline
      // change persists the final fast-mode value rather than selectModel's stale one.
      if let summary = chatSummary {
        WorkComposerPreferences.save(
          provider: summary.provider,
          modelId: summary.modelId ?? summary.model,
          runtimeMode: workInitialRuntimeMode(summary),
          reasoningEffort: summary.reasoningEffort ?? "",
          codexFastMode: enabled
        )
      }
      ADEHaptics.light()
      return true
    } catch {
      ADEHaptics.error()
      errorMessage = error.localizedDescription
      return false
    }
  }

  @MainActor
  func selectRuntimeMode(_ modeId: String) async -> Bool {
    guard !isRetiredCursorChat, let summary = chatSummary else { return false }
    let wire = workRuntimeWireFields(provider: summary.provider, mode: modeId)
    guard wire.permissionMode != nil
      || wire.interactionMode != nil
      || wire.claudePermissionMode != nil
      || wire.codexApprovalPolicy != nil
      || wire.codexSandbox != nil
      || wire.codexConfigSource != nil
      || wire.opencodePermissionMode != nil
      || wire.droidPermissionMode != nil
      || wire.musePermissionMode != nil
      || wire.copilotPermissionMode != nil
      || wire.devinPermissionMode != nil
      || wire.copilotContextTier != nil
      || wire.copilotAutoTier != nil
    else { return false }

    do {
      _ = try await syncService.updateChatSession(
        sessionId: sessionId,
        permissionMode: wire.permissionMode,
        interactionMode: wire.interactionMode,
        claudePermissionMode: wire.claudePermissionMode,
        codexApprovalPolicy: wire.codexApprovalPolicy,
        codexSandbox: wire.codexSandbox,
        codexConfigSource: wire.codexConfigSource,
        opencodePermissionMode: wire.opencodePermissionMode,
        droidPermissionMode: wire.droidPermissionMode,
        musePermissionMode: wire.musePermissionMode,
        copilotPermissionMode: wire.copilotPermissionMode,
        copilotContextTier: wire.copilotContextTier,
        copilotAutoTier: wire.copilotAutoTier,
        devinPermissionMode: wire.devinPermissionMode,
      )
      await refreshChatStateAfterAction(forceRemote: true)
      errorMessage = nil
      // Persist as the app-wide "last used" access mode so the next New Chat
      // opens on it (the model / sub-settings are unchanged by a mode change).
      WorkComposerPreferences.save(
        provider: summary.provider,
        modelId: summary.modelId ?? summary.model,
        runtimeMode: modeId,
        reasoningEffort: summary.reasoningEffort ?? "",
        codexFastMode: summary.effectiveFastMode
      )
      ADEHaptics.light()
      return true
    } catch {
      ADEHaptics.error()
      errorMessage = error.localizedDescription
      return false
    }
  }

  @MainActor
  func submitQuestionAnswers(
    itemId: String,
    answers: [String: AgentChatInputAnswerValue],
    responseText: String?
  ) async {
    do {
      let responseValue = responseText?.trimmingCharacters(in: .whitespacesAndNewlines)
      let filtered = workFilteredQuestionAnswersForSubmit(answers)
      try await syncService.respondToChatInput(
        sessionId: sessionId,
        itemId: itemId,
        decision: .accept,
        answers: filtered.isEmpty ? nil : filtered,
        responseText: (responseValue?.isEmpty ?? true) ? nil : responseValue
      )
      await refreshChatStateAfterAction(forceRemote: true)
      errorMessage = nil
    } catch {
      reportCardAnswerError(error, itemId: itemId)
    }
  }

  @MainActor
  func respondToQuestion(
    itemId: String,
    questionId: String,
    answer: AgentChatInputAnswerValue?,
    responseText: String?
  ) async {
    do {
      let responseValue = responseText?.trimmingCharacters(in: .whitespacesAndNewlines)
      let answers: [String: AgentChatInputAnswerValue]? = {
        guard let answer else { return nil }
        let filtered = workFilteredQuestionAnswersForSubmit([questionId: answer])
        return filtered.isEmpty ? nil : filtered
      }()
      try await syncService.respondToChatInput(
        sessionId: sessionId,
        itemId: itemId,
        decision: .accept,
        answers: answers,
        responseText: responseValue?.isEmpty == true ? nil : responseValue
      )
      await refreshChatStateAfterAction(forceRemote: true)
      errorMessage = nil
    } catch {
      reportCardAnswerError(error, itemId: itemId)
    }
  }

  @MainActor
  func declineQuestion(itemId: String) async {
    do {
      try await syncService.respondToChatInput(
        sessionId: sessionId,
        itemId: itemId,
        decision: .decline,
        answers: nil,
        responseText: nil
      )
      await refreshChatStateAfterAction(forceRemote: true)
      errorMessage = nil
    } catch {
      reportCardAnswerError(error, itemId: itemId)
    }
  }

  /// Throw a dismissible question away. Distinct from `declineQuestion`
  /// because it is a different host command with a different refusal — a card
  /// the provider is still waiting on comes back as an error the user sees.
  @MainActor
  func dismissPendingQuestion(itemId: String) async {
    do {
      try await syncService.dismissChatPendingInput(sessionId: sessionId, itemId: itemId)
      await refreshChatStateAfterAction(forceRemote: true)
      errorMessage = nil
    } catch {
      reportCardAnswerError(error, itemId: itemId)
    }
  }

  /// An agent card's answer with a picked provider choice (ACP's reject
  /// always, Copilot's whole-site allow) and/or a Deny's typed reason, on the
  /// question wire (`answers` / `responseText`), which every host already reads.
  @MainActor
  func answerAgentCard(
    itemId: String,
    decision: AgentChatApprovalDecision,
    answers: [String: AgentChatInputAnswerValue]?,
    note: String?
  ) async {
    do {
      let trimmed = note?.trimmingCharacters(in: .whitespacesAndNewlines)
      try await syncService.respondToChatInput(
        sessionId: sessionId,
        itemId: itemId,
        decision: decision,
        answers: answers?.isEmpty == false ? answers : nil,
        responseText: (trimmed?.isEmpty ?? true) ? nil : trimmed
      )
      await refreshChatStateAfterAction(forceRemote: true)
      errorMessage = nil
    } catch {
      reportCardAnswerError(error, itemId: itemId)
    }
  }

  @MainActor
  func respondToPermission(itemId: String, decision: AgentChatApprovalDecision) async {
    do {
      try await syncService.respondToChatInput(
        sessionId: sessionId,
        itemId: itemId,
        decision: decision,
        answers: nil,
        responseText: nil
      )
      await refreshChatStateAfterAction(forceRemote: true)
      errorMessage = nil
    } catch {
      reportCardAnswerError(error, itemId: itemId)
    }
  }

  @MainActor
  private func maxConcurrentProofMediaDownloads() -> Int {
    syncService.prefersReducedSyncLoad ? 1 : 2
  }

  /// Loads one artifact's preview. A stored video larger than
  /// `workArtifactEagerVideoMaxBytes` is only sized on `.preview` (rows and
  /// cards show a play placeholder) and downloads on `.play`.
  @MainActor
  func loadArtifactContent(_ artifact: ComputerUseArtifactSummary, _ intent: WorkArtifactLoadIntent) async {
    func needsLoad() -> Bool {
      switch artifactContent[artifact.id] {
      case .none: return true
      case .videoOnDemand where intent == .play: return true
      case .error where intent == .retry: return true
      default: return false
      }
    }
    func invalidateIfStaleURI() {
      if let loadedURI = artifactContentURIs[artifact.id], loadedURI != artifact.uri {
        workRemoveLoadedArtifactTempFile(artifactContent[artifact.id])
        removeArtifactContent(for: artifact.id)
      }
    }
    guard !Task.isCancelled, isCurrentArtifact(artifact, registerLookup: true) else { return }
    invalidateIfStaleURI()
    guard needsLoad() else { return }
    let scope = artifactLoadScope
    let expectedOwnerKey = currentProofOwnerKey
    // Coalesce per (owner, artifactId, uri): individual views cancel only their
    // own wait so scrolling one row off-screen never aborts a sibling's load.
    while let existing = artifactContentLoadTasks[artifact.id] {
      if existing.isCancelled || existing.uri != artifact.uri || existing.ownerKey != expectedOwnerKey {
        existing.cancel()
        artifactContentLoadTasks.removeValue(forKey: artifact.id)
        break
      }
      await existing.wait()
      // Stopped for a copy on another computer: its own card reads that one.
      guard scope.isActive, !Task.isCancelled, !existing.isCancelled,
            currentProofOwnerKey == expectedOwnerKey,
            isCurrentArtifact(artifact, registerLookup: true)
      else { return }
      invalidateIfStaleURI()
      guard needsLoad() else { return }
    }
    guard scope.isActive, !Task.isCancelled else { return }
    let handle = WorkArtifactInFlightLoad(
      uri: artifact.uri,
      ownerKey: expectedOwnerKey,
      intent: intent
    )
    let loadTask = Task { @MainActor in
      defer {
        // Clear bookkeeping before waking waiters so resuming callers re-check
        // fresh state without re-entering this completed handle.
        if scope.isActive, artifactContentLoadTasks[artifact.id]?.token == handle.token {
          artifactContentLoadTasks.removeValue(forKey: artifact.id)
        }
        handle.finish()
      }
      await runArtifactContentLoad(
        artifact,
        intent,
        scope: scope,
        handle: handle,
        expectedOwnerKey: expectedOwnerKey
      )
    }
    handle.attach(loadTask)
    artifactContentLoadTasks[artifact.id] = handle
    await handle.wait()
  }

  @MainActor
  private func isCurrentArtifact(
    _ artifact: ComputerUseArtifactSummary,
    registerLookup: Bool = false
  ) -> Bool {
    if let owned = artifacts.first(where: { $0.id == artifact.id }) {
      let same = owned.uri == artifact.uri && owned.createdAt == artifact.createdAt
      // Without its file here, another computer's copy can be the one on screen.
      if same || owned.fileIsGone != true { return same }
    }
    if let cited = citedProofArtifacts[artifact.id] {
      return cited.uri == artifact.uri && cited.createdAt == artifact.createdAt
    }
    if let ownerCached = syncService.cachedOwnerProofArtifact(sessionId: sessionId, artifactId: artifact.id) {
      guard ownerCached.uri == artifact.uri, ownerCached.createdAt == artifact.createdAt else { return false }
      if registerLookup {
        // Register owner-scoped cross-chat citations so subsequent list
        // refreshes preserve their loaded previews and in-flight downloads.
        citedProofArtifacts[artifact.id] = ownerCached
        if let ownerKey = currentProofOwnerKey {
          WorkChatProofMetadataCache.shared.storeCitedArtifact(ownerCached, for: ownerKey)
        }
      }
      return true
    }
    // Never in the chat's own metadata cache: that one names the chat's copy.
    if let elsewhere = syncService.proofOwnerElsewhere(sessionId: sessionId, artifactId: artifact.id)?.artifact {
      guard elsewhere.uri == artifact.uri, elsewhere.createdAt == artifact.createdAt else { return false }
      if registerLookup { citedProofArtifacts[artifact.id] = elsewhere }
      return true
    }
    return false
  }

  @MainActor
  private func runArtifactContentLoad(
    _ artifact: ComputerUseArtifactSummary,
    _ intent: WorkArtifactLoadIntent,
    scope: WorkArtifactLoadScope,
    handle: WorkArtifactInFlightLoad,
    expectedOwnerKey: WorkChatProofOwnerKey?
  ) async {
    func publish(_ content: WorkLoadedArtifactContent) {
      guard scope.isActive,
            !Task.isCancelled,
            currentProofOwnerKey == expectedOwnerKey,
            artifactContentLoadTasks[artifact.id]?.token == handle.token,
            isCurrentArtifact(artifact)
      else {
        workRemoveLoadedArtifactTempFile(content)
        return
      }
      setArtifactContent(content, for: artifact.id, uri: artifact.uri)
    }

    let cacheKey = workProofImageCacheKey(artifact, ownerKey: expectedOwnerKey)
    let isVideo = workArtifactIsVideo(artifact)
    // From before the download: an account that leaves during it gets nothing saved.
    let imageWipes = ADEImageCache.shared.wipes
    let videoWipes = WorkProofMediaCache.wipes

    // Cache hits bypass the remote download concurrency gate completely.
    if !isVideo, let cachedImage = await workSavedProofImage(cacheKey) {
      publish(.image(cachedImage))
      return
    }

    if let directURL = URL(string: artifact.uri), directURL.scheme?.hasPrefix("http") == true {
      if isVideo {
        // Saved to Photos once: play and share the downloaded copy.
        if let cached = WorkProofMediaCache.cachedRemoteVideo(
          directURL,
          artifactId: artifact.id,
          ownerKey: expectedOwnerKey
        ) {
          publish(.video(cached))
        } else {
          publish(.remoteURL(directURL))
        }
      } else {
        do {
          let image = try await scope.withNetworkDownloadSlot(
            maxConcurrent: { maxConcurrentProofMediaDownloads() }
          ) {
            guard scope.isActive, !Task.isCancelled else { throw CancellationError() }
            let fetched = try await ADEImageCache.shared.loadRemoteImage(from: directURL, cacheKey: cacheKey)
            // Decoded here, off the main thread, not at its first draw.
            return await workSavedProofImage(cacheKey) ?? fetched
          }
          publish(.image(image))
        } catch is CancellationError {
          // Scrolling a LazyVStack tile off screen cancels its preview task;
          // leave content unset so scrolling back starts a fresh load cleanly.
          return
        } catch {
          guard scope.isActive, !Task.isCancelled else { return }
          if let urlError = error as? URLError, urlError.code == .cancelled { return }
          publish(.error("The machine returned an unreadable image preview."))
        }
      }
      return
    }

    let videoExtension = fileExtension(for: artifact.mimeType, fallback: "mp4")
    let videoURL = workArtifactVideoTempURL(artifactId: artifact.id, fileExtension: videoExtension)
    /// A finished download goes into the proof media cache, so the next open
    /// of this chat (and Save and Share) does not fetch it again.
    let videoRevision = WorkProofMediaCache.revision(of: artifact, ownerKey: expectedOwnerKey)
    func cachedVideo(_ downloaded: URL) -> URL {
      WorkProofMediaCache.store(
        downloaded, artifactId: artifact.id, revision: videoRevision, fileExtension: videoExtension, wipesAtStart: videoWipes
      )
    }

    // Already downloaded once: shown at once, even a video over the eager
    // size a row would otherwise wait on Play for (skips network gate).
    if isVideo, let cached = WorkProofMediaCache.cachedFile(
      artifactId: artifact.id,
      revision: videoRevision,
      fileExtension: videoExtension
    ) {
      publish(.video(cached))
      return
    }

    do {
      try await scope.withNetworkDownloadSlot(
        maxConcurrent: { maxConcurrentProofMediaDownloads() }
      ) {
        guard scope.isActive, !Task.isCancelled else { return }

        if isVideo {
          // Pulled in slices: a long recording is larger than the whole-file read
          // allows. A host on an older build does not know the slice read, so that
          // one case falls through to the whole-file read below, which the host
          // caps at 8 MiB.
          do {
            if intent == .preview {
              let size = try await syncService.artifactSize(artifactId: artifact.id, uri: artifact.uri)
              if workArtifactVideoWaitsForPlay(intent: intent, sizeBytes: size) {
                publish(.videoOnDemand(sizeBytes: size))
                return
              }
            }
            try await syncService.downloadArtifact(
              artifactId: artifact.id,
              uri: artifact.uri,
              to: videoURL,
              shouldContinue: { scope.isActive && !Task.isCancelled }
            )
            publish(.video(cachedVideo(videoURL)))
            return
          } catch {
            guard scope.isActive, !Task.isCancelled else { return }
            switch workArtifactVideoLoadFailure(error) {
            case .retryLater:
              return
            case .useWholeFileRead:
              break
            case .show:
              publish(.error(artifactLoadErrorMessage(error)))
              return
            }
          }
        }

        do {
          let blob = try await syncService.readArtifact(artifactId: artifact.id, uri: artifact.uri)
          guard scope.isActive, !Task.isCancelled else { return }
          // Up to 8 MiB of base64: not on the main thread.
          let data = await Task.detached(priority: .userInitiated) { () -> Data? in
            blob.isBinary ? Data(base64Encoded: blob.content) : blob.content.data(using: .utf8)
          }.value
          guard scope.isActive, !Task.isCancelled else { return }

          guard let data else {
            publish(.error("The machine returned an artifact payload that could not be decoded."))
            return
          }

          if isVideo {
            try data.write(to: videoURL, options: .atomic)
            publish(.video(cachedVideo(videoURL)))
          } else if let image = await workStoredProofImage(data, cacheKey: cacheKey, wipesAtStart: imageWipes) {
            publish(.image(image))
          } else if ADEImageCache.shared.wipes == imageWipes {
            publish(.text(blob.content))
          }
        } catch is CancellationError {
          return
        } catch where workArtifactIsImage(artifact) && workArtifactHostRefusedWholeFileRead(error) {
          guard scope.isActive, !Task.isCancelled else { return }
          do {
            publish(.image(try await loadLargeProofImage(artifact, cacheKey: cacheKey, wipesAtStart: imageWipes, scope: scope)))
          } catch is CancellationError {
            return
          } catch {
            guard scope.isActive, !Task.isCancelled else { return }
            publish(.error(artifactLoadErrorMessage(error)))
          }
        } catch {
          guard scope.isActive, !Task.isCancelled else { return }
          publish(.error(artifactLoadErrorMessage(error)))
        }
      }
    } catch is CancellationError {
      return
    } catch {
      guard scope.isActive, !Task.isCancelled else { return }
      publish(.error(artifactLoadErrorMessage(error)))
    }
  }

  /// A picture larger than the host's whole-file read (8 MiB; a Retina
  /// screenshot can be more) is pulled in slices the way a video is. A host
  /// too old for slices answers that it does not know the read, which shows.
  @MainActor
  private func loadLargeProofImage(
    _ artifact: ComputerUseArtifactSummary,
    cacheKey: String,
    wipesAtStart: Int,
    scope: WorkArtifactLoadScope
  ) async throws -> UIImage {
    let file = FileManager.default.temporaryDirectory
      .appendingPathComponent("ade-proof-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: file) }
    try await syncService.downloadArtifact(
      artifactId: artifact.id,
      uri: artifact.uri,
      to: file,
      shouldContinue: { scope.isActive && !Task.isCancelled }
    )
    let data = try await Task.detached(priority: .userInitiated) { try Data(contentsOf: file) }.value
    guard let image = await workStoredProofImage(data, cacheKey: cacheKey, wipesAtStart: wipesAtStart) else {
      throw NSError(domain: "ADE", code: 8, userInfo: [NSLocalizedDescriptionKey: "The machine returned an unreadable image preview."])
    }
    return image
  }

  private func artifactLoadErrorMessage(_ error: Error) -> String {
    let raw = error.localizedDescription
    if raw.contains("must resolve within")
      || raw.contains("Remote artifact URLs are not supported")
      || raw.contains("file URL is invalid") {
      return "Preview isn't available on this device."
    }
    // Older hosts send only the message text for these.
    if workArtifactHostRefusedWholeFileRead(error) {
      return "This recording is too large for the machine's \(Brand.name) version. Update \(Brand.name) there to play it."
    }
    let nsError = error as NSError
    // 14: the route to another computer of the fleet, which is not connected.
    if nsError.domain == "ADE", [14, SyncService.fileRequestOfflineErrorCode].contains(nsError.code) {
      return "The machine that holds this proof is offline."
    }
    return "Preview unavailable."
  }

  @MainActor
  func openFileReference(_ path: String) async {
    guard !personalChat else {
      errorMessage = "Files are not attached to projectless chats."
      return
    }
    guard !isRemoteMachineChat else {
      // The Files tab shows the workspace owner only.
      let machine = syncService.chatMachineName(sessionId: sessionId) ?? "that machine"
      errorMessage = "Open \(machine)'s projects from the Hub to browse its files."
      return
    }
    guard !isReadOnlyQuickLook else {
      errorMessage = "Open this chat's project to browse its files."
      return
    }
    guard let session else { return }

    do {
      // As the header names it: never the open project's lane for a chat of
      // another checkout that carries the same plain id.
      let isOtherCheckout = isOtherCheckoutChatOfOpenProject
      let laneId = isOtherCheckout ? syncService.laneId(headerMenuLaneId, ofChat: session.id) : session.laneId
      let found = isOtherCheckout
        ? try await filesWorkspaceOfOtherCheckout(laneId: laneId, sync: syncService)
        : workFilesWorkspace(for: laneId, in: try await syncService.listWorkspaces())
      guard let workspace = found else {
        errorMessage = isOtherCheckout
          ? "This chat's lane is no longer in its copy of the project."
          : "This lane does not have a matching Files workspace on this phone yet. Refresh Files and try again."
        return
      }

      let relativePath = normalizeWorkFileReference(
        path,
        workspaceRoot: workspace.rootPath,
        requestedCwd: chatSummary?.requestedCwd
      )
      guard !relativePath.isEmpty else {
        errorMessage = "\(Brand.name) could not resolve that file path into the current workspace."
        return
      }

      // Agents write a bare filename far more often than a full path, and the
      // purely textual normalisation above assumes any such name sits at the
      // workspace root. Ask the file index what it really is first.
      //
      // Only for a bare name. A reference that already carries a directory is
      // either found (same path back) or missing (opened anyway, just below),
      // so probing it would buy nothing and cost a sync round trip on the most
      // common tap of all — the full paths on tool-result file chips.
      let probe = workIndexNormalizedPath(relativePath).contains("/")
        ? WorkFileReferenceProbe.file(relativePath)
        : await probeWorkFileReference(workspaceId: workspace.id, path: relativePath)
      switch probe {
      case .file(let resolvedPath):
        syncService.requestedFilesNavigation = FilesNavigationRequest(
          workspaceId: workspace.id,
          laneId: laneId,
          relativePath: resolvedPath
        )
      case .directory(let resolvedPath):
        syncService.requestedFilesNavigation = FilesNavigationRequest(
          workspaceId: workspace.id,
          laneId: laneId,
          relativePath: resolvedPath,
          pathKind: .directory
        )
      case .ambiguous(let name):
        syncService.requestedFilesNavigation = FilesNavigationRequest(
          workspaceId: workspace.id,
          laneId: laneId,
          relativePath: nil,
          searchQuery: name
        )
      case .missing:
        // The index is stale by design — it skips ignored files and is only
        // refreshed by a watcher — so a reference that already carries a
        // directory is still worth opening; a real read error says more than a
        // guess. Only a bare name is a miss the index can speak to.
        if relativePath.contains("/") {
          syncService.requestedFilesNavigation = FilesNavigationRequest(
            workspaceId: workspace.id,
            laneId: laneId,
            relativePath: relativePath
          )
        } else {
          errorMessage = "There's no file named \(relativePath) in \(workspace.name)."
        }
      }
    } catch {
      errorMessage = error.localizedDescription
    }
  }

  /// Asks the workspace file index what a chat-written reference points at.
  /// A failed probe must not swallow the tap, so it falls back to the path the
  /// agent reported and lets the file read report whatever it hits.
  private func probeWorkFileReference(
    workspaceId: String,
    path: String
  ) async -> WorkFileReferenceProbe {
    do {
      let items = try await syncService.quickOpen(
        workspaceId: workspaceId,
        query: path,
        limit: 60,
        includeIgnored: false
      )
      return resolveWorkFileReferenceProbe(path: path, indexedPaths: items.map(\.path))
    } catch {
      return .file(path)
    }
  }

  @MainActor
  func openPullRequestReference(_ number: Int) async {
    guard !personalChat else {
      errorMessage = "Pull requests are not attached to projectless chats."
      return
    }
    do {
      let pullRequests = try await syncService.fetchPullRequestListItems()
      let laneScoped = pullRequests.first { $0.githubPrNumber == number && $0.laneId == session?.laneId }
      let target = laneScoped ?? pullRequests.first { $0.githubPrNumber == number }

      guard let target else {
        // PRs may not be hydrated in local SQLite yet — hand off by number so
        // the PRs tab can live-refresh and open the PR seamlessly.
        syncService.requestedPrNavigation = PrNavigationRequest(prNumber: number)
        return
      }

      syncService.requestedPrNavigation = PrNavigationRequest(prId: target.id)
    } catch {
      errorMessage = error.localizedDescription
    }
  }

  func openSessionLane() {
    guard let current = session ?? initialSession else { return }
    syncService.requestedLaneNavigation = LaneNavigationRequest(
      laneId: syncService.laneId(headerMenuLaneId, ofChat: current.id)
    )
  }

  /// Routes a standalone spawned chat back to its parent through the same
  /// Work navigation request used by deeplinks and cross-surface opens.
  /// Unwraps `remote:<deviceId>:<chatId>` for cross-machine children and routes
  /// to the parent's own machine/lane instead of the child's lane.
  func openParentSession() {
    syncService.openParentChat(
      of: session ?? initialSession,
      sessionId: sessionId,
      reportingTo: composerChatSummary?.orchestrationParentSessionId
    )
  }

  @MainActor
  func presentSessionRename() {
    sessionActionRenameText = (chatSummary?.title ?? session?.title ?? initialSession?.title ?? "")
      .trimmingCharacters(in: .whitespacesAndNewlines)
    sessionActionRenamePresented = true
  }

  @MainActor
  func submitCurrentSessionRename(_ title: String) async {
    let trimmedTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmedTitle.isEmpty else {
      ADEHaptics.error()
      errorMessage = "Session title cannot be empty."
      return
    }
    do {
      if personalChat {
        _ = try await syncService.updateChatSession(
          sessionId: sessionId,
          title: trimmedTitle,
          manuallyNamed: true
        )
      } else {
        try await syncService.updateSessionMeta(
          sessionId: sessionId,
          title: trimmedTitle,
          manuallyNamed: true
        )
        if !isTerminalSession {
          _ = try? await syncService.updateChatSession(
            sessionId: sessionId,
            title: trimmedTitle,
            manuallyNamed: true
          )
        }
      }
      if var currentSession = session {
        currentSession.title = trimmedTitle
        currentSession.manuallyNamed = true
        session = currentSession
      }
      if var summary = chatSummary {
        summary.title = trimmedTitle
        chatSummary = summary
        syncService.cacheChatSummary(summary)
      }
      sessionActionRenameText = ""
      if personalChat {
        _ = try? await syncService.refreshPersonalChats(includeArchived: true, sessionId: sessionId)
      }
      await refreshChatStateAfterAction(forceRemote: false)
      errorMessage = nil
    } catch {
      ADEHaptics.error()
      errorMessage = error.localizedDescription
    }
  }

  // MARK: Lead

  /// The chat's row with its newest Lead config and title, for the Lead sheets and calls.
  private var leadRow: TerminalSessionSummary? {
    // The phone's own rows are the open project's: another copy's chat is not there.
    guard var row = session
      ?? (isRemoteOnlyChat ? nil : syncService.localSession(id: sessionId))
      ?? syncService.remoteMachineRosterChat(sessionId: sessionId)?.asTerminalSessionSummary(laneName: "")
      ?? initialSession
    else { return nil }
    row.lead = rawChatLead
    if let title = composerChatSummary?.title, !title.isEmpty { row.title = title }
    return row
  }

  private var leadTarget: WorkSessionTarget? {
    leadRow.map { WorkSessionTarget(session: $0, place: syncService.place(ofSession: sessionId)) }
  }

  /// The header's Lead avatar opens its editor, where the computer takes changes.
  /// Nil at rest too: only the chat's own computer changes its Lead role, as in the list's menu.
  var customizeLeadAction: (() -> Void)? {
    guard chatLead != nil, syncService.cloudSessionRest(sessionId) == nil else { return nil }
    let toolType = (session ?? initialSession)?.toolType
    guard syncService.supportsLeadActions(sessionId: sessionId, knownToolType: toolType) else { return nil }
    return { customizeLeadTarget = leadTarget }
  }

  var makeScoutAction: (() -> Void)? {
    if personalChat { return { makeScoutPresented = true } }
    guard chatLead != nil, syncService.canSaveLeadAsScout(sessionId: sessionId) else { return nil }
    return { scoutLeadTarget = leadTarget }
  }

  var leadPresentations: WorkLeadPresentations {
    WorkLeadPresentations(
      customizing: $customizeLeadTarget,
      savingAsScout: $scoutLeadTarget,
      deleting: $leadDeletePlan,
      errorMessage: $leadErrorMessage,
      onChanged: { _ in await refreshChatStateAfterAction(forceRemote: false) },
      onDeleted: { _ in leaveDeletedChat() },
      // The Lead's chat is gone: leave it.
      onMadeScout: leaveDeletedChat
    )
  }

  /// What the promotion card offers; nil when there is nothing to offer.
  var leadPromotion: WorkLeadPromotionOffer? {
    let count = effectiveChatChildRoster.managed.count
    guard count >= WorkLeadPromotionCard.threadThreshold, chatLead == nil, !personalChat else { return nil }
    let toolType = (session ?? initialSession)?.toolType
    guard workCanBeLead(toolType: toolType),
          syncService.supportsLeadActions(sessionId: sessionId, knownToolType: toolType) else { return nil }
    return WorkLeadPromotionOffer(title: composerChatSummary?.title ?? session?.title, threadCount: count)
  }

  @MainActor
  func makeLead() async {
    guard workCanBeLead(toolType: leadRow?.toolType) else { return }
    do {
      try await syncService.promoteToLead(sessionId: sessionId, title: leadRow?.title)
      ADEHaptics.success()
    } catch {
      ADEHaptics.error()
      leadErrorMessage = error.localizedDescription
    }
    await refreshChatStateAfterAction(forceRemote: false)
  }

  /// A thread's lane as every list names it: the main checkout never reads "Primary".
  func threadLaneName(_ thread: TerminalSessionSummary) -> String {
    let plainId = workParseRemoteLaneId(thread.laneId)?.laneId ?? thread.laneId
    let lane = lanes.first { $0.id == thread.laneId || $0.id == plainId }
    if syncService.laneShareLaneIsPrimary(laneId: thread.laneId, laneName: thread.laneName, loaded: lane) {
      return "Main checkout"
    }
    return lane?.displayName ?? laneShareDisplayLaneName(thread.laneName)
  }

  /// A column chat has nothing to dismiss: hand the empty column back to the
  /// wide layout, which is what Back does.
  @MainActor
  private func leaveDeletedChat() {
    if let onDuoBack {
      onDuoBack()
    } else {
      dismiss()
    }
  }

  /// `place` is where the chat was as the menu or the question opened.
  @MainActor
  func deleteCurrentChatSession(at place: SyncPlace, confirmed: Bool = false) async {
    let isDeletedCopy = syncService.cloudSessionRest(sessionId) == .deleted
    // A Lead's delete is also about its lanes and chats: its sheet asks which
    // of them go, also for a Lead opened from the Hub or a notification.
    if !confirmed, let lead = leadRow, lead.isLead {
      let listed = (try? await syncService.fetchSessions()) ?? []
      let candidates = syncService.leadDeleteCandidateSessions(
        of: lead,
        additional: Array(effectiveChatChildRoster.childrenById.values) + listed
      )
      let summaries = syncService.chatSummaryCache.merging(effectiveChatChildRoster.summaries) { _, roster in roster }
      if let plan = syncService.leadDeletePlan(
        for: lead,
        at: place,
        sessions: candidates,
        chatSummaries: summaries,
        listedCount: lead.settledSubagentCount ?? 0
      ) {
        leadDeletePlan = plan
        return
      }
    }
    // Ask first when its computer was deleted (no Recently deleted) or when deleting
    // this chat also deletes a borrowed DAEX Cloud computer.
    if !confirmed, isDeletedCopy || !syncService.cloudBorrowedInstances(deletingChats: [sessionId]).isEmpty {
      savedCopyDeletePlace = place
      savedCopyDeleteConfirmPresented = true
      return
    }
    do {
      if isTerminalSession {
        try await syncService.deleteWorkSession(sessionId: sessionId, at: place, permanent: confirmed && isDeletedCopy)
      } else {
        try await syncService.deleteChatSession(sessionId: sessionId, at: place, permanent: confirmed && isDeletedCopy)
      }
      if personalChat {
        syncService.removePersonalChatFromCache(sessionId: sessionId)
      }
      errorMessage = nil
      leaveDeletedChat()
    } catch {
      ADEHaptics.error()
      errorMessage = error.localizedDescription
    }
  }

  @MainActor
  func copyCurrentSessionId() {
    UIPasteboard.general.string = sessionId
    sessionIdCopied = true
    Task { @MainActor in
      try? await Task.sleep(nanoseconds: 1_500_000_000)
      guard !Task.isCancelled else { return }
      sessionIdCopied = false
    }
  }

  @MainActor
  func copyCurrentSessionDeepLink() {
    let laneId = nonEmptyTrimmed(headerMenuLaneId)
    let lane = laneId.flatMap { id in lanes.first(where: { $0.id == id }) }
    // A personal chat belongs to a machine, not a project: no owner pair.
    let ownership = personalChat
      ? nil
      : syncService.deeplinkOwnership(
        fleetMachineKey: chatContext?.machineKey,
        projectId: chatContext?.projectId
      )
    // Another machine's lane is listed under a namespaced id. A link that
    // names its machine names the plain lane, as that machine knows it; one
    // without an owner keeps the namespaced id, which is what tells this phone
    // the chat lives on another machine.
    UIPasteboard.general.string = workSessionDeepLink(
      sessionId: sessionId,
      laneId: ownership == nil ? laneId : laneId.map { workParseRemoteLaneId($0)?.laneId ?? $0 },
      envelope: LaneDeeplinkHelpers.envelope(lane: lane, pullRequest: laneOpenPr),
      ownership: ownership
    )
    sessionDeepLinkCopied = true
    Task { @MainActor in
      try? await Task.sleep(nanoseconds: 1_500_000_000)
      guard !Task.isCancelled else { return }
      sessionDeepLinkCopied = false
    }
  }

  /// A plain chat's account pin id, as its Chats row has it.
  func accountChatPinId(sessionId: String) -> String? {
    #if DEBUG
    if BotsStore.shared.inFixtureMode {
      return BotRegistry.chatPinId(machineKey: "fixture-studio", sessionId: sessionId)
    }
    #endif
    return syncService.chatPinId(fleetKey: personalChatMachineKey, sessionId: sessionId)
  }

  @MainActor
  func toggleCurrentSessionPinned() async {
    guard let current = session ?? initialSession else { return }
    if personalChat {
      // A plain chat has one pin, the account's (`bots.pins`), as on its Chats row.
      let bots = BotsStore.shared
      guard bots.loaded,
            let pinId = accountChatPinId(sessionId: current.id)
      else { return }
      await bots.setPinned(pinId, !bots.isPinned(pinId))
      if let line = bots.pinError {
        ADEHaptics.error()
        errorMessage = line
      } else {
        errorMessage = nil
      }
      return
    }
    let nextPinned = !current.pinned
    do {
      try await syncService.setSessionPinned(sessionId: sessionId, pinned: nextPinned)
      if var currentSession = session {
        currentSession.pinned = nextPinned
        session = currentSession
      }
      if !isRemoteOnlyChat { await refreshSessionRowFromLocalStore() }
      errorMessage = nil
    } catch {
      ADEHaptics.error()
      errorMessage = error.localizedDescription
    }
  }

  /// Resolve the lane's primary cached PR for the header overflow menu. Runs
  /// inside a `.task(id: headerMenuPrLookupKey)`, so SwiftUI cancels and
  /// replaces it whenever the lane or the PR projection changes. Re-resolves
  /// are stale-while-revalidate: the current PR is only cleared up front when
  /// the *lane* changed (so a slow lookup for a previous lane can never surface
  /// its PR on a new lane), never on same-lane projection refreshes — clearing
  /// there collapses the header menu's PR section to the "no PR" branch for a
  /// frame and rebuilds the open liquid-glass menu mid-interaction. Final
  /// assignments are equality-guarded for the same reason. No-ops entirely when
  /// this destination resolves no lane PR (`WorkChatLanePrPolicy`).
  ///
  /// Pass `ownershipToken` when the caller owns a `prDetailsRequestToken`
  /// generation: the lane check below cannot tell two overlapping SAME-lane
  /// resolves apart, so without it a superseded resolve can resume last and
  /// republish its older PR list — and then clear the user's newer pick,
  /// because that older list does not contain it.
  @MainActor
  func resolveLaneOpenPr(
    for laneId: String,
    forceGithubRefresh: Bool = false,
    clearBeforeLoad: Bool = true,
    ownershipToken: Int? = nil
  ) async {
    // Chats that own no lane PR (CTO) must not touch the PR projection at all:
    // their lane id is synthetic, so a lookup would resolve the project's
    // primary-lane PR and badge this chat with it. Bail before any network or
    // IPC work and leave the badge state empty.
    guard resolvesLanePr else {
      if lastResolvedPrLaneId != nil { lastResolvedPrLaneId = nil }
      if laneOpenPr != nil { laneOpenPr = nil }
      if lanePrSummary != nil { lanePrSummary = nil }
      if lanePrTag != nil { lanePrTag = nil }
      if !laneChatPrs.isEmpty { laneChatPrs = [] }
      if !chatPrCatalog.isEmpty { chatPrCatalog = [] }
      if selectedChatPrId != nil { selectedChatPrId = nil }
      return
    }
    let trimmed = laneId.trimmingCharacters(in: .whitespacesAndNewlines)
    let laneChanged = trimmed != lastResolvedPrLaneId
    if clearBeforeLoad, laneChanged {
      laneOpenPr = nil
      lanePrSummary = nil
      lanePrTag = nil
      laneChatPrs = []
    }
    // A pick belongs to one lane. Carrying it across would show lane A's PR on
    // lane B for as long as the id happened to stay resolvable.
    if laneChanged, selectedChatPrId != nil { selectedChatPrId = nil }
    guard !trimmed.isEmpty else {
      lastResolvedPrLaneId = trimmed
      laneOpenPr = nil
      lanePrSummary = nil
      lanePrTag = nil
      laneChatPrs = []
      chatPrCatalog = []
      selectedChatPrId = nil
      return
    }

    let sameRepoAsActive = sharesActiveProjectRepo
    let localItems: [PullRequestListItem]
    let projectItems: [PullRequestListItem]
    if sameRepoAsActive {
      let laneItems = (try? await syncService.fetchPullRequestListItems(laneId: trimmed)) ?? []
      localItems = laneItems
      // Lane surfaces and chat surfaces need two different lists, exactly as on
      // the desktop. The BADGE stays lane-strict (`localItems`), but a chat can
      // be linked to a PR that lives on another lane, and `selectChatPrs` only
      // sees such a row if it is in the list it is handed — a lane-filtered list
      // makes its cross-lane arm dead code.
      projectItems = (try? await syncService.fetchPullRequestListItems()) ?? laneItems
    } else {
      localItems = []
      projectItems = []
    }

    // Resolve lane metadata for branch matching: check `lanes`, then fall back
    // to remote roster lanes or a lightweight branch synthesized from the
    // session's lane name when a remote-machine chat opens before `lanes` loads.
    let resolvedLane: LaneSummary? = {
      if let found = lanes.first(where: { $0.id == trimmed }) { return found }
      if let repo = syncService.remoteLaneRepo(laneId: trimmed),
         let rosterLane = laneRemoteRosterSnapshots(repo).map(\.lane).first(where: { $0.id == trimmed }) {
        return rosterLane
      }
      if let current = session ?? initialSession {
        let name = current.laneName.trimmingCharacters(in: .whitespacesAndNewlines)
        if !name.isEmpty, name.lowercased() != "primary" {
          return LaneSummary(
            id: trimmed,
            name: name,
            description: nil,
            laneType: "worktree",
            baseRef: "",
            branchRef: name,
            worktreePath: "",
            attachedRootPath: nil,
            isEditProtected: false,
            status: LaneStatus(dirty: false, ahead: 0, behind: 0, remoteBehind: 0, rebaseInProgress: false),
            color: nil,
            icon: nil,
            tags: [],
            folder: nil,
            createdAt: "",
            archivedAt: nil,
            devicesOpen: nil
          )
        }
      }
      return nil
    }()

    // Cache-first immediate publish: only when no PR is already displayed, so
    // an already-resolved remote summary is never temporarily shadowed by a
    // stale GitHub cache entry while live revalidation runs.
    let cachedGithubItems = sameRepoAsActive ? syncService.cachedLaneGithubPrItems : []
    let ownsEarlyWrites = ownershipToken == nil || ownershipToken == prDetailsRequestToken
    if !Task.isCancelled,
       headerMenuLaneId.trimmingCharacters(in: .whitespacesAndNewlines) == trimmed,
       ownsEarlyWrites,
       lanePrTag == nil,
       lanePrSummary == nil,
       laneOpenPr == nil {
      let cachedResolution = workChatResolveLanePr(
        lane: resolvedLane,
        pullRequests: localItems,
        remoteSummary: nil,
        githubPrs: cachedGithubItems,
        saved: restingLanePrs
      )
      if let cachedTag = cachedResolution.tag {
        lanePrTag = cachedTag
        laneOpenPr = cachedResolution.mappedPr
      }
    }

    // Asked by hand while the app returns, the question waits for the dial.
    let canQueryLanePr = (forceGithubRefresh ? showsHostLive : hostReachable)
      && syncService.supportsChatRemoteAction("prs.getForLane", sessionId: sessionId)
    let shouldRefreshGithub = sameRepoAsActive
      && (forceGithubRefresh ? syncService.canAskForLiveRequests() : syncService.connectionState == .connected)

    async let remoteAnswerTask: (summary: PrSummary?, failed: Bool) = canQueryLanePr
      ? askMachineForLanePr(laneId: trimmed)
      : (nil, !hostReachable)
    async let githubRefreshTask: Void = shouldRefreshGithub
      ? syncService.refreshLaneGithubPrItems(force: forceGithubRefresh)
      : ()

    let (remoteAnswer, _) = await (remoteAnswerTask, githubRefreshTask)
    let remoteSummary = remoteAnswer.summary

    let latestGithubItems = sameRepoAsActive ? syncService.laneGithubPrItems : []
    let resolution = workChatResolveLanePr(
      lane: resolvedLane,
      pullRequests: localItems,
      remoteSummary: remoteSummary,
      githubPrs: latestGithubItems,
      saved: restingLanePrs
    )

    let stillCurrent = headerMenuLaneId.trimmingCharacters(in: .whitespacesAndNewlines) == trimmed
    // Every write below this line happens after the awaits above, which suspend
    // the main actor and let a newer refresh for the SAME lane run to
    // completion first. Cancellation and the lane check both pass for that
    // older task, so it needs its own claim to be told apart.
    let ownsWrites = ownershipToken == nil || ownershipToken == prDetailsRequestToken
    guard !Task.isCancelled, stillCurrent, ownsWrites else { return }
    lastResolvedPrLaneId = trimmed
    // No answer from the machine is not "no pull request": what this lane
    // already shows stays until there is one, but not one the account knows and
    // this chat does not show.
    let hidesShownPr = lanePrTag.map { restingLanePrs?.hides(address: $0.githubUrl) == true } ?? false
    let keepsShownPr = remoteAnswer.failed && !laneChanged && lanePrTag != nil
      && (lanePrSummary != nil || (resolution.tag == nil && !hidesShownPr))
    if !keepsShownPr {
      if lanePrSummary != resolution.summary { lanePrSummary = resolution.summary }
      let nextTag = savedCloudCopyAccountKey != nil && !laneChanged
        ? workChatRestingPrTag(shown: lanePrTag, next: resolution.tag)
        : resolution.tag
      if lanePrTag != nextTag { lanePrTag = nextTag }
      if laneOpenPr != resolution.mappedPr { laneOpenPr = resolution.mappedPr }
    }

    // Every PR this chat is linked to, not just the one the badge shows.
    let chatPrs = workChatPullRequests(
      lane: resolvedLane,
      pullRequests: projectItems,
      sessionId: sessionId
    )
    if laneChatPrs != chatPrs { laneChatPrs = chatPrs }
    if chatPrCatalog != projectItems { chatPrCatalog = projectItems }
    // A pick that no longer exists (PR merged away, link removed) must fall
    // back to the primary rather than blanking the badge.
    if let picked = selectedChatPrId, !chatPrs.contains(where: { $0.id == picked }) {
      selectedChatPrId = nil
    }
    rememberLanePr()
    await refreshRestingLanePr(laneId: trimmed, force: forceGithubRefresh)
  }

  /// The pull requests the account saved for this chat's lane, while its DAEX
  /// Cloud computer has no live link; nil for every other chat.
  @MainActor
  var restingLanePrs: WorkSavedLanePrs? {
    guard !personalChat, let accountKey = savedCloudCopyAccountKey,
          let laneId = (session ?? initialSession)?.laneId else { return nil }
    let headerLaneId = headerMenuLaneId.trimmingCharacters(in: .whitespacesAndNewlines)
    return WorkSavedLanePrs.read(
      accountKey: accountKey,
      laneId: laneId,
      sessionId: sessionId,
      lane: lanes.first { $0.id == headerLaneId }
    )
  }

  /// GitHub's own state of the pull request on screen while the chat's
  /// computer rests, read from the phone: no request goes to the computer, so
  /// none wakes it. With no answer the saved state stays. A merge is final; a
  /// closed one is read again only when the person asks (`force`), and any
  /// other at most once a minute (`restingPull`).
  @MainActor
  private func refreshRestingLanePr(laneId: String, force: Bool) async {
    guard !personalChat, savedCloudCopyAccountKey != nil,
          let asked = lanePrTag, asked.state != "merged", force || asked.state != "closed",
          let ref = prGitHubCoordinates(fromUrl: asked.githubUrl),
          let repo = GitHubDirectRepoRef(owner: ref.repoOwner, name: ref.repoName)
    else { return }
    // The answer is about one pull request, not about this lookup: it counts for
    // as long as that one shows, also when a newer lookup cancelled this task.
    guard case .success(let detail) = await GitHubDirectClient.shared.restingPull(repo, number: ref.githubPrNumber, force: force),
          headerMenuLaneId.trimmingCharacters(in: .whitespacesAndNewlines) == laneId,
          savedCloudCopyAccountKey != nil,
          let shown = lanePrTag, shown.githubUrl == asked.githubUrl
    else { return }
    let candidate = workChatLanePrTag(shown, updatedFrom: detail.pull)
    // Never let an older in-flight GitHub read overwrite a newer state or undo a merge.
    guard !workChatPrTagIsNewer(shown, than: candidate) else { return }
    let fresh = candidate
    if lanePrTag != fresh { lanePrTag = fresh }
    // The rows the tag came from say the same, or the next list puts it back.
    if var row = laneOpenPr, row.githubPrNumber == fresh.githubPrNumber, row.state != fresh.state {
      row.state = fresh.state
      laneOpenPr = row
    }
    if var summary = lanePrSummary, summary.githubPrNumber == fresh.githubPrNumber, summary.state != fresh.state {
      summary.state = fresh.state
      lanePrSummary = summary
    }
    rememberLanePr()
  }

  private func askMachineForLanePr(laneId: String) async -> (summary: PrSummary?, failed: Bool) {
    do {
      return (try await syncService.fetchPullRequestForLane(laneId: laneId, sessionId: sessionId), false)
    } catch {
      return (nil, true)
    }
  }

  /// The pull request on screen, for the first frame of the next open.
  @MainActor
  func rememberLanePr() {
    guard resolvesLanePr, let laneId = lastResolvedPrLaneId, !laneId.isEmpty else { return }
    ScreenMemory.shared.store(
      WorkChatLanePrMemory(
        laneId: laneId,
        tag: lanePrTag,
        openPr: laneOpenPr,
        summary: lanePrSummary,
        chatPrs: laneChatPrs
      ),
      WorkChatLanePrMemory.screen(sessionId: sessionId),
      scope: syncService.screenScope
    )
  }

  /// The pull request every chat PR surface is currently showing: the user's
  /// pick from the switcher when they made one, otherwise whatever
  /// `resolveLaneOpenPr` chose. One accessor so the badge, the sheet, and the
  /// snapshot fetch can never disagree about which PR they are describing.
  var chatDisplayPr: PullRequestListItem? {
    if let selectedChatPrId,
       let picked = laneChatPrs.first(where: { $0.id == selectedChatPrId }) {
      return picked
    }
    return laneOpenPr
  }

  var chatDisplayPrTag: LanePrTag? {
    if let selectedChatPrId,
       let picked = laneChatPrs.first(where: { $0.id == selectedChatPrId }) {
      return workChatPrTag(from: picked)
    }
    return lanePrTag
  }

  /// The remote summary describes the lane's resolved PR only. Once the user
  /// switches rows it is about a DIFFERENT pull request, so it must not be
  /// allowed to caption the one on screen.
  var chatDisplayPrSummary: PrSummary? {
    selectedChatPrId == nil ? lanePrSummary : nil
  }

  @MainActor
  func selectChatPr(_ prId: String) {
    let trimmed = prId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty, laneChatPrs.contains(where: { $0.id == trimmed }) else { return }
    guard selectedChatPrId != trimmed else { return }
    selectedChatPrId = trimmed
    // The snapshot on screen belongs to the previous row; drop it before the
    // refresh so no check count is ever read against the wrong PR.
    prDetailsSnapshot = nil
    prDetailsError = nil
    Task { await refreshChatPrDetails(force: true) }
  }

  /// The GitHub stack offer for the PR on screen, unless the user chose
  /// "Not now" for this session+stack.
  var visibleChatStackOffer: WorkChatStackOffer? {
    guard let selected = chatDisplayPr else { return nil }
    guard let offer = workChatStackOffer(
      selected: selected,
      catalog: chatPrCatalog,
      sessionId: sessionId
    ) else { return nil }
    if dismissedStackOfferKey == "\(sessionId):\(offer.stackNumber)" { return nil }
    return offer
  }

  /// PRs the "Link another PR" picker may offer for this chat.
  var chatPrLinkableCatalog: [PullRequestListItem] {
    workChatLinkableCatalog(catalog: chatPrCatalog, linked: laneChatPrs, sessionId: sessionId)
  }

  @MainActor
  func withChatPrLinkBusy(_ work: () async throws -> Void) async {
    guard !chatPrLinkBusy else { return }
    chatPrLinkBusy = true
    defer { chatPrLinkBusy = false }
    do {
      try await work()
      await resolveLaneOpenPr(for: headerMenuLaneId, forceGithubRefresh: false, clearBeforeLoad: false)
      await refreshChatPrDetails(force: false)
    } catch {
      prDetailsError = SyncUserFacingError.message(for: error)
    }
  }

  // MARK: - PR Watch / Ship

  /// The open PR on screen, when the host can watch it. Merged and closed PRs
  /// have nothing left to watch, matching desktop `PrWatchPill`.
  var chatPrWatchTarget: PullRequestListItem? {
    guard syncService.supportsPrChatWatch, let pr = chatDisplayPr else { return nil }
    let state = pr.state.lowercased()
    guard state != "merged", state != "closed" else { return nil }
    return pr
  }

  /// Reload key: the chat, the PR on screen, the socket, and the PR revisions,
  /// so a PR update (when Watch / Ship tells the agent something) refreshes it.
  var prChatWatchTaskKey: String {
    "\(sessionId)|\(chatPrWatchTarget?.id ?? "")|\(hostReachable)|\(syncService.prsProjectionRevision)|\(syncService.prsRemoteRevision)"
  }

  var chatPrWatchModel: WorkChatPrWatchModel? {
    guard let pr = chatPrWatchTarget else { return nil }
    let watch = prChatWatch.flatMap { $0.prId == pr.id && $0.isLive ? $0 : nil }
    return WorkChatPrWatchModel(
      prNumber: pr.githubPrNumber,
      mode: watch?.mode,
      holding: watch?.holding ?? false,
      lastToldAt: watch?.lastToldAt,
      lastToldSummary: watch?.lastToldSummary,
      armedByAgent: watch?.armedBy == "agent",
      busy: prChatWatchBusy,
      error: prChatWatchError,
      unknown: prChatWatchUnknown
    )
  }

  /// A failed read cannot claim Off: the control shows it could not read the
  /// watch, and Off still sends.
  @MainActor
  func refreshPrChatWatch() async {
    guard let pr = chatPrWatchTarget else {
      prChatWatch = nil
      prChatWatchUnknown = false
      return
    }
    // The dial after a return to the app: what is shown stays, and this runs
    // again once the link is back.
    guard hostReachable || !showsHostLive else { return }
    let session = sessionId
    let watches: [PrChatWatchSummary]
    do {
      // nil: an older host with no PR Watch, which reads as Off.
      watches = try await syncService.fetchPrChatWatches(sessionId: session) ?? []
    } catch {
      guard session == sessionId, chatPrWatchTarget?.id == pr.id else { return }
      prChatWatchUnknown = true
      return
    }
    guard session == sessionId, chatPrWatchTarget?.id == pr.id else { return }
    prChatWatchUnknown = false
    prChatWatch = watches.first { $0.prId == pr.id && $0.isLive }
  }

  @MainActor
  func setPrChatWatch(mode: String?) async {
    guard let pr = chatPrWatchTarget, !prChatWatchBusy else { return }
    prChatWatchBusy = true
    prChatWatchError = nil
    defer { prChatWatchBusy = false }
    let session = sessionId
    do {
      let next = try await syncService.setPrChatWatch(prId: pr.id, sessionId: session, mode: mode)
      // The chat's PR may have changed while this was in flight; its own
      // refresh owns what the control shows now.
      guard session == sessionId, chatPrWatchTarget?.id == pr.id else { return }
      prChatWatch = next.flatMap { $0.isLive ? $0 : nil }
      prChatWatchUnknown = false
      ADEHaptics.success()
    } catch {
      ADEHaptics.error()
      guard session == sessionId, chatPrWatchTarget?.id == pr.id else { return }
      let message = SyncUserFacingError.message(for: error)
      prChatWatchError = message
      // The menu is closed by now; say it where the chat shows its errors.
      errorMessage = "Couldn't change the PR watch: \(message)"
    }
  }

  // MARK: - Restart agent session

  /// Restart the chat's provider process, keeping the conversation. A running
  /// turn is never stopped silently: the host refuses with "turn is running",
  /// and the user confirms before the retry with `stopFirst`.
  @MainActor
  func restartAgentSession(stopFirst: Bool) async {
    guard !isRetiredCursorChat else { return }
    do {
      _ = try await syncService.restartChatSession(sessionId: sessionId, stopFirst: stopFirst)
      if isTerminalSession {
        terminalHeader.relaunchRevision += 1
        errorMessage = nil
        ADEHaptics.success()
        return
      }
      ADEHaptics.success()
      errorMessage = nil
      await refreshChatStateAfterAction(forceRemote: true)
    } catch {
      if !stopFirst, error.localizedDescription.range(of: "turn is running", options: .caseInsensitive) != nil {
        restartStopTurnConfirmPresented = true
        return
      }
      ADEHaptics.error()
      errorMessage = "Couldn’t restart the agent session. \(error.localizedDescription)"
    }
  }

  // MARK: - Codex goal

  @MainActor
  func setCodexGoal(objective: String) async {
    await runCodexGoalAction { try await syncService.setCodexGoal(sessionId: sessionId, objective: objective) }
  }

  @MainActor
  func setCodexGoalStatus(_ status: String) async {
    await runCodexGoalAction { try await syncService.setCodexGoalStatus(sessionId: sessionId, status: status) }
  }

  @MainActor
  func clearCodexGoal() async {
    await runCodexGoalAction {
      try await syncService.clearCodexGoal(sessionId: sessionId)
      return nil
    }
  }

  /// One shared goal action (`chat.editGoal`, `pauseGoal`, `resumeGoal`,
  /// `clearGoal`) on this chat's machine.
  @MainActor
  func runChatGoalAction(_ action: String, objective: String? = nil) async {
    await runCodexGoalAction {
      try await syncService.sendChatGoalCommand(action, sessionId: sessionId, objective: objective)
      return nil
    }
  }

  @MainActor
  private func runCodexGoalAction(_ body: () async throws -> AgentChatCodexGoal?) async {
    do {
      _ = try await body()
      errorMessage = nil
      // The summary carries the goal; refetch it so the chip follows.
      await refreshChatStateAfterAction(forceRemote: true)
    } catch {
      ADEHaptics.error()
      errorMessage = "Couldn’t update the goal. \(error.localizedDescription)"
    }
  }

  @MainActor
  func linkChatPr(prId: String, allowCrossLane: Bool) async {
    await withChatPrLinkBusy {
      try await syncService.linkPullRequestChatSession(
        prId: prId,
        sessionId: sessionId,
        allowCrossLane: allowCrossLane
      )
    }
  }

  @MainActor
  func unlinkCurrentChatPr() async {
    guard let prId = chatDisplayPr?.id else { return }
    await withChatPrLinkBusy {
      try await syncService.unlinkPullRequestChatSession(prId: prId, sessionId: sessionId)
      selectedChatPrId = nil
    }
  }

  @MainActor
  func linkChatStackOffer() async {
    guard let offer = visibleChatStackOffer, let focus = chatDisplayPr else { return }
    await withChatPrLinkBusy {
      try await syncService.linkPullRequestChatStack(
        sessionId: sessionId,
        stackNumber: offer.stackNumber,
        prId: focus.id,
        siblingPrIds: offer.siblings.map(\.id)
      )
      dismissedStackOfferKey = "\(sessionId):\(offer.stackNumber)"
    }
  }

  /// Navigate to the resolved lane PR. No-op (rather than crash) if the PR was
  /// cleared between menu render and tap.
  func openLaneOpenPr() {
    guard let tag = chatDisplayPrTag else { return }
    prDetailsPresented = false
    syncService.requestedPrNavigation = PrNavigationRequest(
      tag: tag,
      prId: chatDisplayPr?.id,
      laneId: chatDisplayPr?.laneId ?? headerMenuLaneId
    )
  }

  func openLanePrOnGitHub() {
    guard !lanePrGitHubUrlString.isEmpty,
          let url = URL(string: lanePrGitHubUrlString) else { return }
    UIApplication.shared.open(url)
  }

  @MainActor
  func openPrCreationInPrsTab() {
    let laneId = headerMenuLaneId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !laneId.isEmpty else { return }
    prDetailsPresented = false
    createPrPresented = false
    syncService.requestedPrNavigation = PrNavigationRequest(createLaneId: laneId)
  }

  @MainActor
  func presentChatPrDetails() {
    prDetailsPresented = true
    Task { await refreshChatPrDetails(force: true) }
  }

  @MainActor
  func refreshChatPrDetails(force: Bool = false) async {
    guard force || !prDetailsRefreshing else { return }
    // `force` skips the in-flight guard on purpose, so B→C selection overlaps
    // two refreshes. Claim a generation and gate EVERY later state write on
    // still owning it: without this, B's error or B's `prDetailsRefreshing =
    // false` landed on top of C's still-loading state.
    prDetailsRequestToken += 1
    let token = prDetailsRequestToken
    prDetailsRefreshing = true
    prDetailsError = nil
    defer {
      if prDetailsRequestToken == token { prDetailsRefreshing = false }
    }

    await resolveLaneOpenPr(
      for: headerMenuLaneId,
      forceGithubRefresh: force,
      clearBeforeLoad: false,
      ownershipToken: token
    )
    guard prDetailsRequestToken == token else { return }

    guard let prId = chatDisplayPr?.id ?? chatDisplayPrSummary?.id else {
      prDetailsSnapshot = nil
      if sharesActiveProjectRepo {
        await loadPrCreateCapabilitiesIfNeeded()
      }
      return
    }

    // Remote-machine chats carry a PR row UUID from that remote machine, which
    // does not exist in the workspace owner's local SQLite table. Never send it
    // to `refreshPullRequestSnapshots(prId:)` (which targets the open project
    // and would fail and poison `.prs`); `resolveLaneOpenPr` already queried the
    // remote machine and `PrDetailView` loads live detail via GitHub coordinates.
    let isLocalProjectRow = sharesActiveProjectRepo
      && !isRemoteMachineChat
      && !isWorkRemoteLaneId(headerMenuLaneId)
    guard isLocalProjectRow else { return }

    if force ? showsHostLive : hostReachable {
      do {
        try await syncService.refreshPullRequestSnapshots(prId: prId)
        let items = (try? await syncService.fetchPullRequestListItems(laneId: headerMenuLaneId)) ?? []
        // Same split as the initial load: the badge maps against the lane's own
        // rows, the chat list is selected from the project's.
        let projectItems = (try? await syncService.fetchPullRequestListItems()) ?? items
        let refreshedChatPrs = workChatPullRequests(
          lane: lanes.first(where: { $0.id == headerMenuLaneId }),
          pullRequests: projectItems,
          sessionId: sessionId
        )
        guard prDetailsRequestToken == token else { return }
        laneOpenPr = workChatMappedPullRequest(for: lanePrTag, in: items)
        if laneChatPrs != refreshedChatPrs { laneChatPrs = refreshedChatPrs }
      } catch {
        guard prDetailsRequestToken == token else { return }
        prDetailsError = SyncUserFacingError.message(for: error)
      }
    }

    do {
      let snapshot = try await syncService.fetchPullRequestSnapshot(prId: prId)
      // Switching PRs while this await is in flight used to publish the OLD
      // PR's details under the new PR's header: pick B, then C, and B's
      // snapshot lands last and wins. The id we fetched must still be the id
      // on screen. Same shape as the `stillCurrent` guard in
      // `resolveLaneOpenPr` above.
      guard prDetailsRequestToken == token,
            (chatDisplayPr?.id ?? chatDisplayPrSummary?.id) == prId else { return }
      prDetailsSnapshot = snapshot
    } catch {
      guard prDetailsRequestToken == token,
            (chatDisplayPr?.id ?? chatDisplayPrSummary?.id) == prId else { return }
      prDetailsSnapshot = nil
      prDetailsError = SyncUserFacingError.message(for: error)
    }
  }

  @MainActor
  func copyLanePrLink() {
    let urlString = lanePrGitHubUrlString
    guard !urlString.isEmpty else { return }
    UIPasteboard.general.string = urlString
    prLinkCopied = true
    Task {
      try? await Task.sleep(nanoseconds: 1_500_000_000)
      guard !Task.isCancelled else { return }
      prLinkCopied = false
    }
  }

  @MainActor
  func copySubmittedWorkPromptToPasteboard(_ text: String) {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return }
    UIPasteboard.general.string = trimmed
  }

  func presentCreateLanePr() {
    createPrErrorMessage = nil
    // Wide: in the pane, where the PR will show once it exists (desktop).
    if let duoPane {
      duoPane.open(.createPr)
      return
    }
    if prDetailsPresented {
      createPrAfterDetailsDismiss = true
      prDetailsPresented = false
      return
    }
    createPrPresented = true
  }

  @MainActor
  func loadPrCreateCapabilitiesIfNeeded() async {
    guard showsHostLive else {
      prCreateCapabilities = nil
      return
    }
    do {
      let snapshot = try await syncService.fetchPrMobileSnapshot()
      guard !Task.isCancelled else { return }
      ScreenMemory.shared.store(
        snapshot.createCapabilities,
        WorkSessionDestinationOpening.prCreateScreen,
        scope: syncService.screenScope
      )
      if prCreateCapabilities != snapshot.createCapabilities {
        prCreateCapabilities = snapshot.createCapabilities
      }
    } catch {
      // Not an answer when the app left in the middle of it.
      guard !Task.isCancelled, hostReachable || !showsHostLive else { return }
      prCreateCapabilities = nil
    }
  }

  @MainActor
  func handleChatCreateSinglePr(
    laneId: String,
    title: String,
    body: String,
    draft: Bool,
    baseBranch: String,
    labels: [String],
    reviewers: [String],
    strategy: String?
  ) async -> Bool {
    let presentationToken = createPrPresentationToken
    guard showsHostLive else {
      errorMessage = "Connect to your desktop to create a pull request."
      return false
    }
    do {
      try await syncService.createPullRequest(
        laneId: laneId,
        title: title,
        body: body,
        draft: draft,
        baseBranch: baseBranch,
        labels: labels,
        reviewers: reviewers,
        strategy: strategy,
        sessionId: sessionId
      )
      if createPrPresentationToken == presentationToken {
        createPrErrorMessage = nil
        createPrPresented = false
        // In the pane: the new PR replaces the form.
        if duoPane?.tab == .createPr { duoPane?.open(.pr) }
      }
      try? await syncService.refreshPullRequestSnapshots()
      await syncService.refreshLaneGithubPrItems(force: true)
      await resolveLaneOpenPr(for: headerMenuLaneId, forceGithubRefresh: true)
      if prDetailsPresented {
        await refreshChatPrDetails(force: false)
      }
      await loadPrCreateCapabilitiesIfNeeded()
      return true
    } catch {
      if createPrPresentationToken == presentationToken,
         createPrPresented || duoPane?.tab == .createPr {
        createPrErrorMessage = error.localizedDescription
      }
      errorMessage = error.localizedDescription
      return false
    }
  }
}

func workTurnRecoveryFeedback(status: String) -> String {
  switch status {
  case "waiting": return "Waiting for runtime output…"
  case "nudged": return "Status nudge sent."
  case "retrying": return "Retry started in this chat."
  case "resumed": return "Runtime restarted and the chat resumed."
  default: return "Recovery action sent."
  }
}

struct WorkChatPrResolution {
  var tag: LanePrTag?
  var mappedPr: PullRequestListItem?
  var summary: PrSummary?
}

/// `saved`: the account's own record of the lane while its computer rests; nil
/// while it is awake, when only live answers count.
func workChatResolveLanePr(
  lane: LaneSummary?,
  pullRequests: [PullRequestListItem],
  remoteSummary: PrSummary?,
  githubPrs: [GitHubPrListItem],
  saved: WorkSavedLanePrs? = nil
) -> WorkChatPrResolution {
  var tag: LanePrTag?
  if let remoteSummary {
    tag = workChatLanePrTag(from: remoteSummary)
  } else if let lane {
    tag = selectLaneTabPrTag(
      lane: lane,
      pullRequests: pullRequests,
      githubPrs: saved?.candidates(githubPrs, laneRows: pullRequests) ?? githubPrs
    )
  } else if let pr = pullRequests.sorted(by: lanePrTagPrecedes).first {
    tag = workChatLanePrTag(from: pr)
  }
  if tag == nil, let savedPr = saved?.shown {
    tag = workChatLanePrTag(from: savedPr)
  }
  return WorkChatPrResolution(
    tag: tag,
    mappedPr: workChatMappedPullRequest(for: tag, in: pullRequests),
    summary: remoteSummary
  )
}

func workChatLanePrTag(from pr: PullRequestListItem) -> LanePrTag {
  LanePrTag(
    source: .ade,
    prId: pr.id,
    githubPrNumber: pr.githubPrNumber,
    githubUrl: pr.githubUrl,
    title: pr.title,
    state: pr.state,
    headBranch: pr.headBranch,
    updatedAt: pr.updatedAt,
    stack: pr.stack
  )
}

func workChatLanePrTag(from pr: PrSummary) -> LanePrTag {
  LanePrTag(
    source: .ade,
    prId: pr.id,
    githubPrNumber: pr.githubPrNumber,
    githubUrl: pr.githubUrl,
    title: pr.title,
    state: pr.state,
    headBranch: pr.headBranch,
    updatedAt: pr.updatedAt,
    stack: pr.stack
  )
}

extension CloudLanePr: LanePrComparable {
  /// The lane index knows a number and no state: open until GitHub says more.
  var lanePrState: String { state ?? "open" }
  var lanePrUpdatedAt: String {
    updatedAt.map { Date(timeIntervalSince1970: $0 / 1000).formatted(.iso8601) } ?? ""
  }
  var lanePrNumber: Int { number }
}

/// What the account saved about the pull requests of one chat's lane.
struct WorkSavedLanePrs: Hashable {
  let prs: [CloudLanePr]
  /// The branch the lane is on; nil when nothing says.
  let laneBranch: String?
  let sessionId: String

  /// `laneId` can be the id of any machine. `lane`: this phone's own row, for
  /// an account that does not know the branch.
  @MainActor
  static func read(accountKey: String, laneId: String, sessionId: String, lane: LaneSummary? = nil) -> WorkSavedLanePrs {
    let store = CloudAtRestStore.shared
    let laneId = workParseRemoteLaneId(laneId)?.laneId ?? laneId
    return WorkSavedLanePrs(
      prs: store.lanePrs(machineKey: accountKey, laneId: laneId, sessionId: sessionId),
      laneBranch: store.laneBranch(machineKey: accountKey, laneId: laneId) ?? lane?.branchRef,
      sessionId: sessionId
    )
  }

  /// The one the chat shows.
  var shown: CloudLanePr? { workChatSavedLanePr(prs, sessionId: sessionId, laneBranch: laneBranch) }

  /// The GitHub pull requests that can be this chat's. The list ties them to
  /// the lane by the branch name alone, and another one can have used that
  /// name: only the saved one counts, or, with none to show, each one that is
  /// not hidden. A lane's own row (`laneRows`) keeps its newer GitHub state.
  func candidates(_ githubPrs: [GitHubPrListItem], laneRows: [PullRequestListItem]) -> [GitHubPrListItem] {
    let shown = self.shown
    return githubPrs.filter { item in
      func isItem(_ owner: String, _ name: String, _ number: Int) -> Bool {
        number == item.githubPrNumber
          && owner.caseInsensitiveCompare(item.repoOwner) == .orderedSame
          && name.caseInsensitiveCompare(item.repoName) == .orderedSame
      }
      if laneRows.contains(where: { isItem($0.repoOwner, $0.repoName, $0.githubPrNumber) }) { return true }
      if let shown { return isItem(shown.repoOwner, shown.repoName, shown.number) }
      return !hides { isItem($0.repoOwner, $0.repoName, $0.number) }
    }
  }

  /// Whether the account knows the pull request at a GitHub address and this
  /// chat does not show it: unlinked here, another chat's, or an old branch's.
  func hides(address: String) -> Bool {
    guard let ref = prGitHubCoordinates(fromUrl: address) else { return false }
    return hides {
      $0.number == ref.githubPrNumber
        && $0.repoOwner.caseInsensitiveCompare(ref.repoOwner) == .orderedSame
        && $0.repoName.caseInsensitiveCompare(ref.repoName) == .orderedSame
    }
  }

  private func hides(_ matches: (CloudLanePr) -> Bool) -> Bool {
    prs.contains { matches($0) && !workChatShowsSavedPr($0, sessionId: sessionId, laneBranch: laneBranch) }
  }
}

/// Whether one chat can show a saved pull request, by the rules of
/// `scopeLaneChatPrsByLinks`: its own link always counts, also when the lane
/// moved to another branch, and one it unlinked or another chat on the lane
/// claimed never does. The rest is every chat's of the lane, but only for the
/// current branch, or the header shows old work. No known branch (the lane
/// index has none) is not another branch.
private func workChatShowsSavedPr(_ pr: CloudLanePr, sessionId: String, laneBranch: String?) -> Bool {
  if pr.dismissedChatSessionIds?.contains(sessionId) == true { return false }
  let linked = Set(pr.chatSessionIds ?? [])
  let crossLane = Set(pr.crossLaneChatSessionIds ?? [])
  if linked.contains(sessionId) || crossLane.contains(sessionId) { return true }
  guard linked.isSubset(of: crossLane) else { return false }
  guard let head = nonEmptyTrimmed(pr.headBranch) else { return true }
  return normalizedPrBranchName(head) == normalizedPrBranchName(laneBranch)
}

/// The saved pull request one chat shows. `laneBranch`: the lane's current one.
func workChatSavedLanePr(_ prs: [CloudLanePr], sessionId: String, laneBranch: String?) -> CloudLanePr? {
  prs.filter { workChatShowsSavedPr($0, sessionId: sessionId, laneBranch: laneBranch) }
    .min(by: lanePrTagPrecedes)
}

func workChatLanePrTag(from pr: CloudLanePr) -> LanePrTag {
  LanePrTag(
    source: .github,
    prId: nil,
    githubPrNumber: pr.number,
    githubUrl: prGitHubUrl(repoOwner: pr.repoOwner, repoName: pr.repoName, githubPrNumber: pr.number)?.absoluteString ?? "",
    title: pr.title ?? "",
    state: pr.lanePrState,
    headBranch: pr.headBranch ?? "",
    updatedAt: pr.lanePrUpdatedAt
  )
}

/// `tag` with what GitHub answers about that pull request now.
func workChatLanePrTag(_ tag: LanePrTag, updatedFrom pull: GitHubDirectPull) -> LanePrTag {
  var next = tag
  next.title = nonEmptyTrimmed(pull.title) ?? tag.title
  next.state = pull.merged ? "merged" : pull.state == "open" && pull.draft ? "draft" : pull.state
  next.headBranch = nonEmptyTrimmed(pull.headRef) ?? tag.headBranch
  next.updatedAt = pull.updatedAt ?? tag.updatedAt
  return next
}

/// Whether `shown` is a newer reading of the same pull request than `other`.
/// A merge is final, whatever the times say.
func workChatPrTagIsNewer(_ shown: LanePrTag?, than other: LanePrTag?) -> Bool {
  guard let shown, let other,
        shown.githubUrl.caseInsensitiveCompare(other.githubUrl) == .orderedSame else { return false }
  if shown.state == "merged" || other.state == "merged" { return shown.state == "merged" }
  guard let shownAt = workParsedDate(shown.updatedAt) else { return false }
  return workParsedDate(other.updatedAt).map { shownAt > $0 } ?? true
}

/// The tag a resting chat shows next. Nothing the phone lists is live then, so
/// `shown`, which can be GitHub's own answer, stays until there is another pull
/// request or a newer reading of the same one.
func workChatRestingPrTag(shown: LanePrTag?, next: LanePrTag?) -> LanePrTag? {
  guard let shown, let next, shown.githubUrl.caseInsensitiveCompare(next.githubUrl) == .orderedSame else { return next }
  let staysCurrent = workChatPrTagIsNewer(shown, than: next) || !workChatPrTagIsNewer(next, than: shown)
  return staysCurrent ? shown : next
}

func workChatMappedPullRequest(
  for tag: LanePrTag?,
  in pullRequests: [PullRequestListItem]
) -> PullRequestListItem? {
  guard let tag else { return nil }
  if let prId = tag.prId,
     let match = pullRequests.first(where: { $0.id == prId }) {
    return match
  }
  return pullRequests.first { pr in
    pr.githubPrNumber == tag.githubPrNumber || pr.githubUrl == tag.githubUrl
  }
}

// MARK: - Cross-machine handoff (in-chat card + send gate)

extension WorkSessionDestinationContent {
  /// The card's calls, each the `chat.*CrossMachineHandoff` command desktop's
  /// banner makes. Nil when the host has none of them, which hides the card's
  /// buttons and lifts the send gate.
  var crossMachineHandoffActions: WorkCrossMachineHandoffActions? {
    guard syncService.crossMachineHandoffActionAvailable("chat.cancelCrossMachineHandoff", sessionId: sessionId)
      || syncService.crossMachineHandoffActionAvailable("chat.acknowledgeCrossMachineHandoff", sessionId: sessionId)
    else { return nil }
    let sessionId = sessionId
    return WorkCrossMachineHandoffActions(
      keepHere: {
        await runCrossMachineHandoffAction("Couldn't keep the chat here") {
          try await syncService.cancelCrossMachineHandoff(sourceSessionId: sessionId)
        }
      },
      dismiss: {
        await runCrossMachineHandoffAction("Couldn't dismiss the move") {
          try await syncService.cancelCrossMachineHandoff(sourceSessionId: sessionId)
        }
      },
      resolveApproval: { approve in
        guard let record = composerChatSummary?.crossMachineHandoff else { return }
        await runCrossMachineHandoffAction(approve ? "Couldn't approve the move" : "Couldn't deny the move") {
          try await syncService.resolveCrossMachineHandoffApproval(
            sourceSessionId: sessionId,
            handoffId: record.handoffId,
            approve: approve
          )
        }
      },
      acknowledge: {
        guard let record = composerChatSummary?.crossMachineHandoff else { return true }
        do {
          // Keyed by the move that landed the chat, not a later attempt.
          let next = try await syncService.acknowledgeCrossMachineHandoff(
            sourceSessionId: sessionId,
            handoffId: record.continuation?.handoffId ?? record.handoffId
          )
          applyCrossMachineHandoffResult(next)
          // The send that asked goes ahead now; the summary catches up behind it.
          Task { @MainActor in await refreshChatStateAfterAction(forceRemote: true) }
          return true
        } catch {
          ADEHaptics.error()
          errorMessage = "Couldn't switch to working here: \(error.localizedDescription)"
          return false
        }
      },
      retry: {
        // The same move again (same handoff id): the brain reconciles an
        // `unknown` one through the destination's record, never a second chat.
        await runCrossMachineHandoffAction("Couldn't retry the move") {
          try await syncService.retryCrossMachineHandoff(sourceSessionId: sessionId)
        }
      },
      open: {
        guard let record = composerChatSummary?.crossMachineHandoff else { return }
        syncService.openCrossMachineHandoffDestination(record)
      }
    )
  }

  /// The key choice of a chat on paid OpenCode Zen or Go. The computer refuses a
  /// new key for a quick chat, a side chat, a scout and unattended work.
  var openCodeKeyActions: WorkOpenCodeKeyActions? {
    guard let summary = composerChatSummary, let recovery = summary.openCodeRecovery,
          summary.sideChatParentSessionId?.isEmpty != false, summary.identityKey != "cto",
          summary.surface != "personal", summary.surface != "automation", summary.inheritedUnattended != true,
          summary.automationId?.isEmpty != false, summary.automationRunId?.isEmpty != false,
          !personalChat, !isReadOnlyQuickLook, syncService.botChatId(for: sessionId) == nil else { return nil }
    let modelId = recovery.modelId
    return WorkOpenCodeKeyActions(
      syncService: syncService,
      read: {
        guard let machine = await openCodeKeyMachine() else { return .noMachine }
        guard let choices = await OpenCodeKeyChoices.read(syncService, on: machine, modelId: modelId) else { return .failed }
        return .ready(choices)
      },
      confirm: { fork, choice in await confirmOpenCodeKey(choice, modelId: modelId, fork: fork) },
      open: { chatId in
        guard chatDestinationVisible else { return }
        syncService.requestedWorkSessionNavigation = WorkSessionNavigationRequest(
          sessionId: chatId, laneId: (session ?? initialSession)?.laneId
        )
      }
    )
  }

  /// The chat's computer as the account names it: that is what a key's scope lists.
  @MainActor
  private func openCodeKeyMachine() async -> IntegrationMachineOption? {
    let account = AccountService.shared
    func listed() -> IntegrationMachineOption? {
      let options = integrationMachineOptions(account: account, syncService: syncService)
      if providerSignInIsAdeCloud || savedCloudCopyAccountKey != nil { return options.first(where: \.isCloud) }
      guard let key = account.accountMachineKey(forFleetKey: sessionCloudMachineKey) else { return nil }
      return options.first { $0.key == key }
    }
    if let machine = listed() { return machine }
    await account.loadMachines()
    return listed()
  }

  /// Both ways send only the confirmed key. The computer's answer decides, and
  /// nothing runs again by itself.
  @MainActor
  private func confirmOpenCodeKey(
    _ choice: AgentChatOpenCodeReconnect, modelId: String, fork: Bool
  ) async -> WorkOpenCodeKeyAnswer {
    do {
      let answer = try await syncService.confirmOpenCodeKey(sessionId: sessionId, modelId: modelId, choice: choice, fork: fork)
      if fork {
        guard let chatId = answer.chatId, choice.isConfirmed(by: answer.recovery) else {
          return .failed("The new chat was made without this key. Look for it in your chats, and choose a key there.")
        }
        return .forked(chatId)
      }
      if let recovery = answer.recovery, var summary = composerChatSummary {
        summary.openCodeRecovery = recovery
        chatSummary = summary
        syncService.cacheChatSummary(summary)
      }
      if answer.recovery?.state == "fork" { return .fork }
      guard choice.isConfirmed(by: answer.recovery) else {
        return .failed("The chat's computer didn't confirm this key. Nothing was sent. Try again.")
      }
      return .done
    } catch {
      // A computer that lost its session or its key reports the new state.
      Task { @MainActor in await refreshChatStateAfterAction(forceRemote: true) }
      guard isSyncRequestTimeoutError(error) || isRetryableChatDeleteTransportError(error) else {
        return .failed(error.localizedDescription)
      }
      return .failed(fork
        ? "The answer didn't arrive, so the new chat may still appear. Look in your chats before you fork again."
        : "The answer didn't arrive, so the key may already be in use. Check this chat, then try again.")
    }
  }

  /// The batch approval is sourced from this caller chat's summary and routed
  /// to the same machine that owns the chat.
  var crossMachineBatchMoveApprovalActions: WorkCrossMachineBatchMoveApprovalActions? {
    guard syncService.crossMachineHandoffActionAvailable(
      "chat.resolveCrossMachineBatchMoveApproval",
      sessionId: sessionId
    ) else { return nil }
    let sessionId = sessionId
    return WorkCrossMachineBatchMoveApprovalActions(resolveApproval: { batchId, approve in
      do {
        try await syncService.resolveCrossMachineBatchMoveApproval(
          sourceSessionId: sessionId,
          batchId: batchId,
          approve: approve
        )
        ADEHaptics.success()
        if var summary = composerChatSummary,
           summary.crossMachineBatchApproval?.batchId == batchId {
          summary.crossMachineBatchApproval = nil
          chatSummary = summary
          syncService.cacheChatSummary(summary)
        }
        await refreshChatStateAfterAction(forceRemote: true)
      } catch {
        ADEHaptics.error()
        errorMessage = "Couldn't \(approve ? "approve" : "deny") the batch move: \(error.localizedDescription)"
      }
    })
  }

  @MainActor
  private func runCrossMachineHandoffAction(
    _ failure: String,
    _ operation: () async throws -> AgentChatCrossMachineHandoffRecord?
  ) async {
    do {
      let next = try await operation()
      ADEHaptics.success()
      applyCrossMachineHandoffResult(next)
      await refreshChatStateAfterAction(forceRemote: true)
    } catch {
      ADEHaptics.error()
      errorMessage = "\(failure): \(error.localizedDescription)"
    }
  }

  /// Folds the record an action answered with into the cache and the live
  /// summary at once, so the card and the send gate move before the refresh.
  @MainActor
  func applyCrossMachineHandoffResult(_ record: AgentChatCrossMachineHandoffRecord?) {
    guard let record, !record.handoffId.isEmpty else { return }
    syncService.applyCrossMachineHandoffActionResult(record, sessionId: sessionId)
    if var current = chatSummary {
      current.crossMachineHandoff = AgentChatCrossMachineHandoffRecord.pickNewer(
        current: current.crossMachineHandoff,
        incoming: record
      )
      if current != chatSummary { chatSummary = current }
    }
  }
}

