import SwiftUI
import UIKit

func workComposerHasDraftableContent(text: String, attachments: [WorkChatInputAttachment]) -> Bool {
  !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    || !workChatInputReadyAttachments(attachments).isEmpty
}

/// The ⋯ item doubles as "save" and "open the list": with content it saves,
/// without content it opens. The title says which one this tap will do.
func workComposerOverflowDraftTitle(hasContent: Bool) -> String {
  hasContent ? "Save draft" : "View drafts"
}

func workDraftEntryLabel(_ entry: DraftEntry) -> String {
  let normalized = WorkMentionConnection.preview(entry.text).trimmingCharacters(in: .whitespacesAndNewlines)
    .replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
  if !normalized.isEmpty { return normalized }
  let count = entry.resolvedAttachmentCount
  if count == 1 { return "1 draft image" }
  if count > 1 { return "\(count) draft images" }
  return "Empty draft"
}

/// The machine-local clock time a scheduled row will fire, in the phone's own
/// time zone. Nil for a plain draft or a row with no parseable fire time.
func workDraftFireTimeLabel(_ entry: DraftEntry) -> String? {
  guard let date = entry.scheduledDate else { return nil }
  return workDraftFireClockFormatter.string(from: date)
}

/// The one line a blocked or missed row carries under its snippet: the reason
/// the machine could not deliver it, for the Needs-you bucket.
func workDraftNeedsYouReason(_ entry: DraftEntry) -> String {
  let stored = entry.lastError?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
  if !stored.isEmpty { return stored }
  return entry.resolvedStatus == .missed
    ? "Its send time passed before this machine could deliver it."
    : "This send needs you before it can go out."
}

private let workDraftFireClockFormatter: DateFormatter = {
  let formatter = DateFormatter()
  formatter.dateFormat = "h:mm a"
  formatter.amSymbol = "AM"
  formatter.pmSymbol = "PM"
  return formatter
}()

/// Whether a composer's access mode will let a scheduled send run without the
/// user present. Surfaced as a warning badge, never as a block: the send is the
/// user's choice, but they should see it before arming it.
func workDraftPermissionIsElevated(provider: String, runtimeMode: String) -> Bool {
  runtimeMode.lowercased() == "full-auto"
    || workCliPermissionMode(provider: provider, runtimeMode: runtimeMode) == "bypassPermissions"
}

struct WorkDraftScope: Equatable {
  var chatSessionId: String? = nil
  var projectId: String? = nil
  var projectRootPath: String? = nil
}

/// The one flat list, filtered three ways. Counts come from the same entries so
/// the tabs can never disagree with the rows under them.
enum WorkDraftFilter: String, CaseIterable, Identifiable {
  case all
  case scheduled
  case needsYou

  var id: String { rawValue }

  var title: String {
    switch self {
    case .all: return "All"
    case .scheduled: return "Scheduled"
    case .needsYou: return "Needs you"
    }
  }

  func includes(_ entry: DraftEntry) -> Bool {
    switch self {
    case .all: return true
    case .scheduled: return entry.isScheduled
    case .needsYou: return entry.needsYou
    }
  }
}

struct WorkComposerOverflowButton: View {
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  private var syncService: SyncService { syncPublishes.service }
  @StateObject private var drafts = WorkDraftController()
  @State private var schedulePresented = false
  @Binding var presentedPicker: WorkComposerPicker?
  @Binding var draft: String
  @Binding var attachments: [WorkChatInputAttachment]
  let canCompose: Bool
  /// Staging can pause independently while the saved attachment tray restores.
  var canAttach: Bool? = nil
  let attachmentsAvailable: Bool
  let onDictate: () -> Void
  /// Hosts an older brain omits `chat.listDrafts`: the drafts surface hides
  /// outright rather than going limited, matching every other optional action.
  let draftsAvailable: Bool
  /// `chat.createDraft` is the arming half of the same surface. An older brain
  /// that lacks it keeps the drafts list but not "Schedule send…".
  let scheduleAvailable: Bool
  let scope: WorkDraftScope
  let provider: String?
  let modelId: String?
  /// The composer's access mode, shown in the schedule summary so the user sees
  /// an elevated mode before they arm a send that runs without them.
  var runtimeMode: String = ""
  /// Rows placed above the attach/dictate/draft items. The chat composer's
  /// folded state puts its model, access, send-mode and stop-mode controls
  /// here, since the row that normally shows them is hidden.
  var extraMenuContent: AnyView? = nil

  private var hasContent: Bool {
    workComposerHasDraftableContent(text: draft, attachments: attachments)
  }

  /// Resolved from the connected host's advertised actions plus the chat's own
  /// scope, so the two file routes are gated here rather than at upload time.
  private var fileAttachmentAvailability: WorkChatFileAttachmentAvailability {
    workChatFileAttachmentAvailability(
      hostSupportsChunkedUpload: syncService.supportsViewerRemoteAction(
        workChatFileAttachmentHostAction
      ),
      isPersonalChat: scope.chatSessionId.map {
        syncService.isPersonalChatScope(sessionId: $0)
      } ?? false
    )
  }

  var body: some View {
    WorkChatComposerOverflowMenu(
      presentedPicker: $presentedPicker,
      canCompose: canCompose,
      canAttach: canAttach ?? canCompose,
      attachmentsAvailable: attachmentsAvailable,
      fileAttachmentAvailability: fileAttachmentAvailability,
      attachmentCount: attachments.count,
      dictationAvailable: SpeechDictationService.isAvailable,
      onDictate: onDictate,
      draftsAvailable: draftsAvailable,
      scheduleAvailable: scheduleAvailable,
      hasComposerContent: hasContent,
      draftBusy: drafts.busy,
      draftCount: drafts.entriesFor(scope: scope, syncService: syncService).count,
      extraMenuContent: extraMenuContent,
      onDraftOrView: {
        Task {
          await drafts.handleMenuAction(
            syncService: syncService,
            text: draft,
            attachments: attachments,
            scope: scope,
            provider: provider,
            modelId: modelId,
            onDraftChange: { draft = $0 },
            onAttachmentsChange: { attachments = $0 },
            currentComposer: { (text: draft, attachments: attachments) }
          )
        }
      },
      onScheduleSend: { schedulePresented = true }
    )
    .sheet(isPresented: $drafts.listPresented) {
      WorkDraftListSheet(
        controller: drafts,
        syncService: syncService,
        currentComposer: { (text: draft, attachments: attachments) },
        scope: scope,
        onDraftChange: { draft = $0 },
        onAttachmentsChange: { attachments = $0 }
      )
    }
    .sheet(isPresented: $schedulePresented) {
      WorkDraftScheduleSheet(
        scope: scope,
        text: draft,
        attachments: attachments,
        provider: provider,
        modelId: modelId,
        runtimeMode: runtimeMode,
        onScheduled: { created in
          drafts.didSchedule(created)
          draft = ""
          attachments = []
        }
      )
    }
    // Also when they become available: a chat opened with its computer away
    // reads them on connect.
    .task(id: DraftsRead(target: WorkDraftTarget(scope, syncService), available: draftsAvailable)) {
      guard draftsAvailable else { return }
      await drafts.refresh(syncService: syncService, scope: scope)
    }
    // The chat composer is reused when the chat changes, so an open in flight
    // has to know which composer its text would land in.
    .onAppear {
      drafts.composerScope = scope
      drafts.composerShown = true
    }
    .onChange(of: scope) { _, next in drafts.composerScope = next }
    .onChange(of: syncService.accountDataGeneration) { _, _ in
      drafts.clearForAccountChange()
    }
    .onDisappear { drafts.composerShown = false }
  }
}

private struct DraftsRead: Equatable {
  let target: WorkDraftTarget
  let available: Bool
}

/// The account, open project and computer a draft is read from and claimed on.
private struct WorkDraftTarget: Equatable {
  let scope: WorkDraftScope
  let chatProjectId: String?
  let chatRootPath: String?
  let phone: MissingParentReadScope

  @MainActor
  init(_ scope: WorkDraftScope, _ syncService: SyncService) {
    self.scope = scope
    let chat = scope.chatSessionId.map { syncService.chatCommandScope(for: $0) }
    chatProjectId = chat?.projectId
    chatRootPath = chat?.rootPath
    phone = MissingParentReadScope(syncService)
  }

  // A live project can acquire its computer's ID after the account view
  // opens. The explicit draft destination still owns its recovery text.
  func ownsRecovery(from other: WorkDraftTarget) -> Bool {
    if self == other { return true }
    guard scope == other.scope, chatProjectId == other.chatProjectId, chatRootPath == other.chatRootPath,
          phone.accountGeneration == other.phone.accountGeneration,
          phone.workspaceMachineKey != nil, phone.workspaceMachineKey == other.phone.workspaceMachineKey,
          phone.accountProject == other.phone.accountProject else { return false }
    return scope.projectId != nil || chatProjectId != nil
  }
}

struct WorkChatComposerOverflowMenu: View {
  @Binding var presentedPicker: WorkComposerPicker?
  let canCompose: Bool
  /// Staging can pause independently while the saved attachment tray restores.
  var canAttach: Bool? = nil
  let attachmentsAvailable: Bool
  var fileAttachmentAvailability: WorkChatFileAttachmentAvailability = .available
  let attachmentCount: Int
  let dictationAvailable: Bool
  let onDictate: () -> Void
  let draftsAvailable: Bool
  let scheduleAvailable: Bool
  let hasComposerContent: Bool
  let draftBusy: Bool
  let draftCount: Int
  var extraMenuContent: AnyView? = nil
  let onDraftOrView: () -> Void
  let onScheduleSend: () -> Void

  private func attachPhotoButton(title: String) -> some View {
    Button {
      presentedPicker = .photos
    } label: {
      Label(title, systemImage: "photo")
    }
    .disabled(attachDisabled)
    .accessibilityLabel("Attach image")
  }

  private var attachDisabled: Bool {
    !(canAttach ?? canCompose)
      || !attachmentsAvailable
      || attachmentCount >= workChatInputAttachmentLimit
  }

  var body: some View {
    ADEMenu {
      if let extraMenuContent {
        extraMenuContent
      }

      // Photo, video and file share one compact row. A hint (a pending
      // question, a computer too old for files) heads the row.
      Section {
        if fileAttachmentAvailability == .imagesOnly {
          attachPhotoButton(title: "Attach image")
        } else {
          ControlGroup {
            attachPhotoButton(title: "Photo")
            Button {
              presentedPicker = .videos
            } label: {
              Label("Video", systemImage: "film")
            }
            .disabled(attachDisabled || !fileAttachmentAvailability.isAvailable)
            .accessibilityLabel("Attach video")

            Button {
              presentedPicker = .files
            } label: {
              Label("File", systemImage: "doc")
            }
            .disabled(attachDisabled || !fileAttachmentAvailability.isAvailable)
            .accessibilityLabel("Attach file")
          }
        }
        // Its own row: a fourth icon would shrink the compact row to icons
        // without names. No camera (the simulator), no row.
        if workComposerCameraAvailable {
          Button {
            presentedPicker = .camera
          } label: {
            Label("Take Photo", systemImage: "camera")
          }
          .disabled(attachDisabled)
          .accessibilityLabel("Take photo")
        }
      } header: {
        if let attachSectionHint = fileAttachmentAvailability.menuHint {
          Text(attachSectionHint)
        }
      }

      if dictationAvailable {
        Button(action: onDictate) {
          Label("Dictate voice", systemImage: "mic.fill")
        }
        .disabled(!canCompose)
      }

      if draftsAvailable {
        Divider()
        Button(action: onDraftOrView) {
          Label(
            workComposerOverflowDraftTitle(hasContent: hasComposerContent),
            systemImage: hasComposerContent ? "bookmark" : "bookmark.fill"
          )
        }
        .disabled(draftBusy)

        // Directly beneath Drafts, so arming a send reads as the same idea as
        // saving one. Disabled without content: there is nothing to schedule.
        if scheduleAvailable {
          Button(action: onScheduleSend) {
            Label("Schedule send…", systemImage: "clock.badge")
          }
          .disabled(draftBusy || !hasComposerContent)
        }
      }
    } label: {
      Image(systemName: "ellipsis")
        .font(.system(size: 14, weight: .bold))
        .foregroundStyle(ADEColor.textPrimary)
        .frame(width: 28, height: 28)
        .background(ADEColor.surfaceBackground.opacity(0.38), in: Circle())
        .overlay(Circle().stroke(ADEColor.border.opacity(0.28), lineWidth: 0.6))
        .frame(width: 44, height: 44)
        .contentShape(Circle())
        .overlay(alignment: .topTrailing) {
          if draftCount > 0 {
            Text("\(min(draftCount, 99))")
              .font(.system(size: 8, weight: .bold, design: .rounded))
              .foregroundStyle(ADEColor.textPrimary)
              .padding(.horizontal, 3)
              .padding(.vertical, 1)
              .background(ADEColor.surfaceBackground, in: Capsule())
              .overlay(Capsule().stroke(ADEColor.border.opacity(0.35), lineWidth: 0.5))
              .offset(x: 2, y: 2)
          }
        }
    }
    .buttonStyle(.plain)
    .accessibilityLabel("Composer actions")
    .accessibilityIdentifier("Work.Chat.Composer.OverflowMenu")
  }
}

@MainActor
final class WorkDraftController: ObservableObject {
  @Published var entries: [DraftEntry] = []
  @Published var busy = false
  @Published var errorMessage: String?
  private var errorDraftId: String?
  private var errorTarget: WorkDraftTarget?
  // A claim can commit before its reply arrives. Keep one interrupted open
  // per composer in memory until copied or confirmed present on the host.
  private struct Recovery {
    let target: WorkDraftTarget
    let id: String
    let text: String
  }
  @Published private var recoveries: [Recovery] = []
  @Published private var listError: String?
  @Published var listPresented = false {
    didSet { if !listPresented { stopReading() } }
  }
  private var refreshToken = UUID()
  private var entriesTarget: WorkDraftTarget?
  /// The composer a claimed draft would fill, and whether it can still be
  /// filled. A full-height list can cover its composer, so either one counts.
  var composerScope: WorkDraftScope?
  var composerShown = false
  var listShown = false
  /// The open that is still reading. Nothing is claimed yet, so closing the
  /// list drops it.
  private var reading: UUID?

  func stopReading(_ message: String? = nil) {
    guard reading != nil else { return }
    reading = nil
    busy = false
    if let message { errorMessage = message }
  }

  private func recovery(for target: WorkDraftTarget) -> Recovery? {
    recoveries.first { target.ownsRecovery(from: $0.target) }
  }

  private func remember(_ row: DraftEntry, for target: WorkDraftTarget) {
    guard !row.text.isEmpty, recovery(for: target) == nil else { return }
    recoveries.append(Recovery(target: target, id: row.id, text: row.text))
  }

  func message(scope: WorkDraftScope, syncService: SyncService) -> String? {
    guard composerScope == scope else { return nil }
    let target = WorkDraftTarget(scope, syncService)
    if recovery(for: target) != nil {
      return "Opening a draft was interrupted. Copy its text before opening another draft here."
    }
    guard entriesTarget == target else { return nil }
    return listError ?? errorMessage
  }

  func copyableText(scope: WorkDraftScope, syncService: SyncService) -> String? {
    let target = WorkDraftTarget(scope, syncService)
    guard composerScope == scope else { return nil }
    if let recovery = recovery(for: target) { return recovery.text }
    guard errorMessage != nil, errorTarget == target, let id = errorDraftId,
          let text = entriesFor(scope: scope, syncService: syncService).first(where: { $0.id == id })?.text,
          !text.isEmpty else { return nil }
    return text
  }

  func entriesFor(scope: WorkDraftScope, syncService: SyncService) -> [DraftEntry] {
    entriesTarget == WorkDraftTarget(scope, syncService) ? entries : []
  }

  func copyText(scope: WorkDraftScope, syncService: SyncService) -> String? {
    guard let text = copyableText(scope: scope, syncService: syncService) else { return nil }

    let target = WorkDraftTarget(scope, syncService)
    if recovery(for: target) != nil {
      recoveries.removeAll { target.ownsRecovery(from: $0.target) }
      clearCopyError()
      listError = nil
      errorMessage = nil
    }
    return text
  }

  private func clearCopyError() {
    errorDraftId = nil
    errorTarget = nil
  }

  func clearForAccountChange() {
    stopReading()
    refreshToken = UUID()
    entries = []
    entriesTarget = nil
    recoveries.removeAll()
    clearCopyError()
    listError = nil
    errorMessage = nil
  }

  func refresh(syncService: SyncService, scope: WorkDraftScope) async {
    let token = UUID()
    refreshToken = token
    let target = WorkDraftTarget(scope, syncService)

    recoveries.removeAll { $0.target.phone.accountGeneration != target.phone.accountGeneration }
    if entriesTarget != target {
      entries = []
      listError = nil
      errorMessage = nil
      clearCopyError()
      entriesTarget = target
    }
    let canListDrafts = scope.chatSessionId.map {
      syncService.canInvokeChatRemoteAction("chat.listDrafts", sessionId: $0)
    } ?? syncService.canInvokeRemoteAction("chat.listDrafts", targetProjectId: scope.projectId)
    guard canListDrafts else {
      guard refreshToken == token, target == WorkDraftTarget(scope, syncService) else { return }
      listError = "Reconnect to this computer to load its drafts."
      return
    }
    do {
      let fetched = try await listEntries(syncService: syncService, scope: scope)
      guard refreshToken == token, target == WorkDraftTarget(scope, syncService) else { return }
      entries = fetched

      listError = nil
      if let held = recovery(for: target), fetched.contains(where: { $0.id == held.id }) {
        recoveries.removeAll { target.ownsRecovery(from: $0.target) }
        clearCopyError()
        errorMessage = nil
      }
    } catch {
      guard refreshToken == token, target == WorkDraftTarget(scope, syncService) else { return }
      listError = error.localizedDescription
    }
  }

  func handleMenuAction(
    syncService: SyncService,
    text: String,
    attachments: [WorkChatInputAttachment],
    scope: WorkDraftScope,
    provider: String?,
    modelId: String?,
    onDraftChange: (String) -> Void,
    onAttachmentsChange: ([WorkChatInputAttachment]) -> Void,
    currentComposer: (() -> (text: String, attachments: [WorkChatInputAttachment]))? = nil
  ) async {
    if workComposerHasDraftableContent(text: text, attachments: attachments) {
      await save(
        syncService: syncService,
        text: text,
        attachments: attachments,
        scope: scope,
        provider: provider,
        modelId: modelId,
        onDraftChange: onDraftChange,
        onAttachmentsChange: onAttachmentsChange,
        currentComposer: currentComposer
      )
    } else {
      await refresh(syncService: syncService, scope: scope)
      listPresented = true
    }
  }

  func save(
    syncService: SyncService,
    text: String,
    attachments: [WorkChatInputAttachment],
    scope: WorkDraftScope,
    provider: String?,
    modelId: String?,
    onDraftChange: (String) -> Void,
    onAttachmentsChange: ([WorkChatInputAttachment]) -> Void,
    /// Reads the composer as it is NOW, so the clear below can tell whether
    /// anything was typed while the save was in flight.
    currentComposer: (() -> (text: String, attachments: [WorkChatInputAttachment]))? = nil
  ) async {
    guard !busy else { return }
    let target = WorkDraftTarget(scope, syncService)
    refreshToken = UUID()
    clearCopyError()
    if attachments.contains(where: { !$0.isReady }) {
      errorMessage = "Wait for attachments to finish loading, or resolve failed attachments before saving this draft."
      listPresented = true
      return
    }
    let ready = workChatInputReadyAttachments(attachments)
    guard workComposerHasDraftableContent(text: text, attachments: attachments) else { return }
    busy = true
    errorMessage = nil
    defer { busy = false }
    do {
      let refs = try await workChatSaveInputAttachments(
        ready,
        syncService: syncService,
        chatSessionId: scope.chatSessionId,
        targetProjectId: scope.projectId,
        targetProjectRootPath: scope.projectRootPath
      )
      guard target == WorkDraftTarget(scope, syncService), composerScope == scope else { return }
      let created = try await createEntry(
        syncService: syncService,
        scope: scope,
        text: text,
        attachments: refs,
        provider: provider,
        modelId: modelId,
        originSessionId: scope.chatSessionId
      )
      guard target == WorkDraftTarget(scope, syncService), composerScope == scope else { return }
      if !refs.isEmpty {
        let confirmed = created.resolvedAttachments
        let allConfirmed = refs.allSatisfy { stored in
          confirmed.contains { $0.path == stored.path && $0.type == stored.type }
        }
        if !allConfirmed {
          entries = [created] + entries.filter { $0.id != created.id }
          errorMessage = "The connected \(Brand.name) runtime did not confirm every image. Your composer is unchanged; check this saved draft before clearing it."
          listPresented = true
          return
        }
      }
      guard target == WorkDraftTarget(scope, syncService), composerScope == scope else { return }
      entries = [created] + entries.filter { $0.id != created.id }
      // Clear only the snapshot that was saved. Text or images added while the
      // round trip was in flight belong to a newer draft; wiping them loses
      // what the user typed. With no reader supplied, behave as before.
      let current = currentComposer?() ?? (text: text, attachments: attachments)
      let sameAttachments = current.attachments.count == attachments.count
        && zip(current.attachments, attachments).allSatisfy { pair in
          pair.0.id == pair.1.id && pair.0.cacheToken == pair.1.cacheToken
            && pair.0.revision == pair.1.revision
        }
      if current.text == text && sameAttachments {
        onDraftChange("")
        onAttachmentsChange([])
      }
    } catch {
      guard target == WorkDraftTarget(scope, syncService), composerScope == scope else { return }
      errorMessage = error.localizedDescription
      listPresented = true
    }
  }

  /// A scheduled send was just armed from the composer: show it at the top of
  /// the list without a round trip.
  func didSchedule(_ entry: DraftEntry) {
    entries = [entry] + entries.filter { $0.id != entry.id }
  }

  /// Fill a composer from a draft. The claim *is* the delete: only the caller
  /// that wins it may fill a composer, so two machines can never hold the same
  /// text. A nil claim means another machine took it first.
  ///
  /// The images are read before the claim. One this phone cannot read leaves
  /// the draft, the composer and the list as they were.
  func claim(
    entry: DraftEntry,
    syncService: SyncService,
    currentComposer: () -> (text: String, attachments: [WorkChatInputAttachment]),
    scope: WorkDraftScope,
    onDraftChange: (String) -> Void,
    onAttachmentsChange: ([WorkChatInputAttachment]) -> Void
  ) async {
    guard !busy else { return }
    refreshToken = UUID()
    let target = WorkDraftTarget(scope, syncService)
    guard entriesTarget == target else { return }

    guard recovery(for: target) == nil, composerScope == scope else { return }
    listError = nil
    errorDraftId = entry.id
    errorTarget = target
    if let refusal = composerRefusal(currentComposer()) ?? claimRefusal(entry) {
      // Closing with no explanation reads as a dead tap. Say why, and leave
      // the list open so the draft is still where the user found it.
      errorMessage = refusal
      return
    }

    func canInvoke(_ action: String) -> Bool {
      scope.chatSessionId.map {
        syncService.canInvokeChatRemoteAction(action, sessionId: $0)
      } ?? syncService.canInvokeRemoteAction(action, targetProjectId: scope.projectId)
    }
    func stillHere() -> Bool {
      composerScope == scope && entriesTarget == target && target == WorkDraftTarget(scope, syncService)
    }
    let token = UUID()
    reading = token
    busy = true
    errorMessage = nil

    do {
      let fetched = try await listEntries(syncService: syncService, scope: scope)
      guard reading == token else { return }
      guard stillHere() else { return stopReading() }
      entries = fetched
    } catch {
      if reading == token { stopReading(stillHere() ? error.localizedDescription : nil) }
      return
    }
    guard let latest = entries.first(where: { $0.id == entry.id }) else {
      return stopReading("This draft was taken on another machine.")
    }
    if let refusal = claimRefusal(latest) { return stopReading(refusal) }

    // Older hosts cannot guarantee that a claim returns the images we read.
    // Plain text needs no image preflight and can use the original action.
    let guarded = canInvoke("chat.claimDraftGuarded")
    let plain = latest.resolvedAttachmentCount == 0 && latest.resolvedAttachments.isEmpty
      && latest.attachmentsAvailable != false
    guard guarded || (plain && canInvoke("chat.claimDraft")) else {
      return stopReading("Reconnect or update DAEX on this computer to open the draft. It is still saved.")
    }

    let loaded = await readImages(of: latest, syncService: syncService, scope: scope)
    guard reading == token else { return }
    guard stillHere() else { return stopReading() }
    guard let read = loaded else {
      return stopReading("This draft's images could not be loaded, so the draft was left in the list and your composer was not changed.")
    }
    if let refusal = composerRefusal(currentComposer()) { return stopReading(refusal) }

    // From here the draft may leave the computer, so closing the list no
    // longer stops it.
    reading = nil
    defer { busy = false }
    let claimed: DraftEntry
    do {
      guard let row = try await claimEntry(
        latest.id, expectedUpdatedAt: guarded ? (latest.updatedAt ?? latest.createdAt) : nil,
        syncService: syncService, scope: scope
      ) else {
        guard stillHere() else { return }
        entries.removeAll { $0.id == latest.id }
        errorMessage = "This draft was taken on another machine."
        return
      }
      claimed = row
    } catch {
      // A version conflict and a lost reply both throw. Only a fresh list
      // from this target can confirm that the original is still saved.
      if stillHere(), canInvoke("chat.listDrafts") {
        let check = UUID()
        refreshToken = check
        if let rows = try? await listEntries(syncService: syncService, scope: scope),
           refreshToken == check, stillHere() {
          entries = rows
          if rows.contains(where: { $0.id == latest.id }) {
            clearCopyError()
            listError = error.localizedDescription
            return
          }
        }
      }
      guard target.phone.accountGeneration == syncService.accountDataGeneration else { return }
      remember(latest, for: target)
      guard stillHere() else { return }
      clearCopyError()
      listError = "\(error.localizedDescription) Your composer was not changed. Reopen Drafts to check the saved copy."
      return
    }
    guard target.phone.accountGeneration == syncService.accountDataGeneration else { return }
    if stillHere() {
      entries.removeAll { $0.id == claimed.id }
      clearCopyError()
    }

    // A misadvertised or older host must never turn a changed attachment set
    // into a text-only composer. Keep the claimed row for recovery instead.
    let images: [WorkChatInputAttachment]? = (!guarded || claimed.updatedAt == latest.updatedAt)
      && claimed.resolvedAttachments == latest.resolvedAttachments
      && claimed.resolvedAttachmentCount == latest.resolvedAttachmentCount ? read : nil

    // The account can switch while the claim reply travels. Keep a recovery
    // copy in the old draft store when that target remains reachable.
    func composerReady() -> Bool {
      stillHere() && (composerShown || listShown)
    }
    // Joined, never replaced: text can be typed while the claim is in flight.
    func fill(_ attachments: [WorkChatInputAttachment]) {
      let current = currentComposer()
      let joined = WorkComposerDraftStore.ComposerContent(text: claimed.text, attachments: attachments)
        .joined(with: .init(text: current.text, attachments: current.attachments))
      onDraftChange(joined.text)
      onAttachmentsChange(joined.attachments)
    }
    if composerReady(), let images {
      fill(images)
      listPresented = false
      return
    }

    // Nowhere to put it whole: save it back once, as a new draft.
    var saved: DraftEntry?
    if target == WorkDraftTarget(scope, syncService) {
      saved = try? await createEntry(
        syncService: syncService,
        scope: scope,
        text: claimed.text,
        attachments: claimed.resolvedAttachments,
        provider: claimed.provider,
        modelId: claimed.modelId,
        model: claimed.model,
        originSessionId: claimed.originSessionId
      )
    }

    guard target.phone.accountGeneration == syncService.accountDataGeneration else { return }
    if saved == nil { remember(claimed, for: target) }
    guard stillHere() else { return }
    if let saved {
      entries = [saved] + entries.filter { $0.id != saved.id }
      errorDraftId = saved.id
      errorTarget = target
      errorMessage = saved.resolvedAttachments.count == claimed.resolvedAttachmentCount
        ? "This draft could not be opened here, so it was saved back to Drafts."
        : "This draft could not be opened here. Its text was saved back to Drafts, but not all of its images."
    } else {
      errorMessage = "This draft could not be saved back. Its images could not be restored to Drafts."
    }
    if composerReady() { listPresented = true }
  }

  /// Why the composer cannot take a draft. A file still loading, or one that
  /// failed, counts: filling the composer would drop it.
  private func composerRefusal(
    _ composer: (text: String, attachments: [WorkChatInputAttachment])
  ) -> String? {
    let isFree = composer.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      && composer.attachments.allSatisfy(workChatInputAttachmentIsLimitNotice)
    return isFree ? nil : "Finish, clear, or send what is in the composer before attaching a draft."
  }

  private func claimRefusal(_ entry: DraftEntry) -> String? {
    if entry.isScheduled {
      return "This is a scheduled send. Cancel its schedule before editing it here."
    }
    if entry.imagesUnavailable {
      return "These images live on the machine where this draft was saved. Connect to that machine to use it."
    }
    return nil
  }

  /// Every image of a draft, or nil when any of them cannot be read.
  private func readImages(
    of entry: DraftEntry,
    syncService: SyncService,
    scope: WorkDraftScope
  ) async -> [WorkChatInputAttachment]? {
    let refs = entry.resolvedAttachments
    guard !entry.imagesUnavailable, refs.count == entry.resolvedAttachmentCount,
          refs.allSatisfy({ $0.type == "image" || $0.type == "image-url" }) else { return nil }
    return try? await workChatInputAttachments(
      from: refs,
      syncService: syncService,
      chatSessionId: scope.chatSessionId,
      projectId: scope.projectId,
      projectRootPath: scope.projectRootPath
    )
  }

  func remove(
    entry: DraftEntry,
    syncService: SyncService,
    scope: WorkDraftScope
  ) async {
    guard !busy else { return }
    refreshToken = UUID()
    clearCopyError()
    busy = true
    defer { busy = false }
    do {
      _ = try await deleteEntry(entry.id, syncService: syncService, scope: scope)
      entries.removeAll { $0.id == entry.id }
    } catch {
      errorMessage = error.localizedDescription
    }
  }

  /// Unarm a scheduled row, returning it to a plain draft in place.
  func unschedule(
    entry: DraftEntry,
    syncService: SyncService,
    scope: WorkDraftScope
  ) async {
    guard !busy else { return }
    refreshToken = UUID()
    clearCopyError()
    busy = true
    defer { busy = false }
    do {
      if let updated = try await updateEntry(entry.id, unschedule: true, syncService: syncService, scope: scope) {
        replace(updated)
      } else {
        entries.removeAll { $0.id == entry.id }
        errorMessage = "This draft was taken on another machine."
      }
    } catch {
      errorMessage = error.localizedDescription
    }
  }

  /// Resend a blocked or missed send by re-arming it moments from now. It rides
  /// the same scheduler as a fresh schedule, so the machine that owns the target
  /// chat delivers it exactly as it would any other scheduled send.
  func resend(
    entry: DraftEntry,
    syncService: SyncService,
    scope: WorkDraftScope
  ) async {
    guard !busy else { return }
    refreshToken = UUID()
    clearCopyError()
    busy = true
    defer { busy = false }
    // The desktop refuses a fire time that is not in the future; a few seconds
    // out is as close to "now" as the contract allows.
    let fireAt = ISO8601DateFormatter().string(from: Date().addingTimeInterval(5))
    let schedule = DraftScheduleInput(
      scheduledAt: fireAt,
      targetKind: entry.targetKind ?? (entry.targetSessionId != nil ? .existing : .new),
      targetSessionId: entry.targetSessionId,
      targetLaneId: entry.targetLaneId,
      targetMachineKey: entry.targetMachineKey,
      deliveryPolicy: entry.deliveryPolicy ?? .wait,
      graceSeconds: entry.graceSeconds,
      provider: entry.provider,
      modelId: entry.modelId,
      // Carried through as well: a new-chat send the desktop armed names the
      // runtime-facing model and may have no id at all, and dropping it here
      // makes the retime fail with "Choose a model for the new chat."
      model: entry.model,
      permissionMode: entry.permissionMode,
      thinking: entry.thinking
    )
    do {
      if let updated = try await updateEntry(entry.id, schedule: schedule, syncService: syncService, scope: scope) {
        replace(updated)
      } else {
        entries.removeAll { $0.id == entry.id }
        errorMessage = "This draft was taken on another machine."
      }
    } catch {
      errorMessage = error.localizedDescription
    }
  }

  private func replace(_ entry: DraftEntry) {
    if let index = entries.firstIndex(where: { $0.id == entry.id }) {
      entries[index] = entry
    } else {
      entries = [entry] + entries
    }
  }

  private func listEntries(
    syncService: SyncService,
    scope: WorkDraftScope
  ) async throws -> [DraftEntry] {
    if let chatSessionId = scope.chatSessionId, !chatSessionId.isEmpty {
      return try await syncService.listDraftsForChat(sessionId: chatSessionId)
    }
    return try await syncService.listDrafts(
      targetProjectId: scope.projectId,
      targetProjectRootPath: scope.projectRootPath
    )
  }

  private func createEntry(
    syncService: SyncService,
    scope: WorkDraftScope,
    text: String,
    attachments: [AgentChatFileRef],
    provider: String?,
    modelId: String?,
    model: String? = nil,
    originSessionId: String?
  ) async throws -> DraftEntry {
    // The current chat routes the request. A restored draft can come from
    // another chat in this project, or have no originating chat at all.
    if let chatSessionId = scope.chatSessionId, !chatSessionId.isEmpty {
      return try await syncService.createDraftForChat(
        sessionId: chatSessionId,
        text: text,
        attachments: attachments,
        provider: provider,
        modelId: modelId,
        model: model,
        originSessionId: originSessionId
      )
    }
    return try await syncService.createDraft(
      text: text,
      attachments: attachments,
      provider: provider,
      modelId: modelId,
      model: model,
      originSessionId: originSessionId,
      targetProjectId: scope.projectId,
      targetProjectRootPath: scope.projectRootPath
    )
  }

  private func deleteEntry(
    _ id: String,
    syncService: SyncService,
    scope: WorkDraftScope
  ) async throws -> Bool {
    if let chatSessionId = scope.chatSessionId, !chatSessionId.isEmpty {
      return try await syncService.deleteDraftForChat(sessionId: chatSessionId, id: id)
    }
    return try await syncService.deleteDraft(
      id: id,
      targetProjectId: scope.projectId,
      targetProjectRootPath: scope.projectRootPath
    )
  }

  private func claimEntry(
    _ id: String,
    expectedUpdatedAt: String?,
    syncService: SyncService,
    scope: WorkDraftScope
  ) async throws -> DraftEntry? {
    if let chatSessionId = scope.chatSessionId, !chatSessionId.isEmpty {
      return try await syncService.claimDraftForChat(sessionId: chatSessionId, id: id, expectedUpdatedAt: expectedUpdatedAt)
    }
    return try await syncService.claimDraft(
      id: id,
      expectedUpdatedAt: expectedUpdatedAt,
      targetProjectId: scope.projectId,
      targetProjectRootPath: scope.projectRootPath
    )
  }

  private func updateEntry(
    _ id: String,
    text: String? = nil,
    schedule: DraftScheduleInput? = nil,
    unschedule: Bool = false,
    syncService: SyncService,
    scope: WorkDraftScope
  ) async throws -> DraftEntry? {
    if let chatSessionId = scope.chatSessionId, !chatSessionId.isEmpty {
      return try await syncService.updateDraftForChat(
        sessionId: chatSessionId,
        id: id,
        text: text,
        schedule: schedule,
        unschedule: unschedule
      )
    }
    return try await syncService.updateDraft(
      id: id,
      text: text,
      schedule: schedule,
      unschedule: unschedule,
      targetProjectId: scope.projectId,
      targetProjectRootPath: scope.projectRootPath
    )
  }
}

struct WorkDraftListSheet: View {
  @ObservedObject var controller: WorkDraftController
  let syncService: SyncService
  /// Reads the composer as it is now, not as it was when the list opened.
  let currentComposer: () -> (text: String, attachments: [WorkChatInputAttachment])
  let scope: WorkDraftScope
  let onDraftChange: (String) -> Void
  let onAttachmentsChange: ([WorkChatInputAttachment]) -> Void

  @State private var filter: WorkDraftFilter = .all

  private var visibleEntries: [DraftEntry] {
    controller.entriesFor(scope: scope, syncService: syncService)
  }

  private var filteredEntries: [DraftEntry] {
    visibleEntries.filter { filter.includes($0) }
  }

  private func count(for filter: WorkDraftFilter) -> Int {
    visibleEntries.filter { filter.includes($0) }.count
  }

  var body: some View {
    NavigationStack {
      Group {
        if visibleEntries.isEmpty {
          ContentUnavailableView(
            "No drafts",
            systemImage: "bookmark",
            description: Text("Save a draft from the composer menu, or schedule a send for later.")
          )
        } else {
          VStack(spacing: 0) {
            filterBar
            if filteredEntries.isEmpty {
              ContentUnavailableView(
                "Nothing here",
                systemImage: "tray",
                description: Text("No drafts match “\(filter.title)”.")
              )
            } else {
              List {
                ForEach(filteredEntries) { entry in
                  draftRow(entry)
                }
              }
              .listStyle(.plain)
              .scrollIndicators(.hidden)
            }
          }
        }
      }
      .navigationTitle("Drafts")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button("Close") { controller.listPresented = false }
        }
      }
      .safeAreaInset(edge: .bottom) {
        if let errorMessage = controller.message(scope: scope, syncService: syncService) {
          VStack(alignment: .leading, spacing: 8) {
            Text(errorMessage)
              .font(.caption)
              .foregroundStyle(ADEColor.danger)
              .fixedSize(horizontal: false, vertical: true)
            if controller.copyableText(scope: scope, syncService: syncService) != nil {
              Button {
                if let text = controller.copyText(scope: scope, syncService: syncService) {
                  UIPasteboard.general.string = text
                }
              } label: {
                Label("Copy text", systemImage: "doc.on.doc")
              }
              .font(.caption)
            }
          }
          .padding()
          .frame(maxWidth: .infinity, alignment: .leading)
          .background(.bar)
        }
      }
      .task {
        await controller.refresh(syncService: syncService, scope: scope)
      }
    }
    .presentationDetents([.medium, .large])
    .onAppear { controller.listShown = true }
    .onDisappear {
      controller.listShown = false
      controller.stopReading()
    }
  }

  private var filterBar: some View {
    HStack(spacing: 8) {
      ForEach(WorkDraftFilter.allCases) { option in
        let selected = option == filter
        Button {
          filter = option
        } label: {
          HStack(spacing: 5) {
            Text(option.title)
              .font(.system(size: 13, weight: .semibold))
            Text("\(count(for: option))")
              .font(.system(size: 11, weight: .semibold, design: .rounded))
              .foregroundStyle(selected ? ADEColor.textPrimary : ADEColor.textMuted)
          }
          .foregroundStyle(selected ? ADEColor.textPrimary : ADEColor.textMuted)
          .padding(.horizontal, 12)
          .frame(height: 30)
          .background(
            selected ? ADEColor.surfaceBackground : Color.clear,
            in: Capsule(style: .continuous)
          )
          .overlay(
            Capsule(style: .continuous)
              .strokeBorder(ADEColor.border.opacity(selected ? 0.4 : 0.2), lineWidth: 0.75)
          )
        }
        .buttonStyle(.plain)
      }
      Spacer(minLength: 0)
    }
    .padding(.horizontal, 16)
    .padding(.vertical, 8)
  }

  @ViewBuilder
  private func draftRow(_ entry: DraftEntry) -> some View {
    if entry.isScheduled {
      scheduledRow(entry)
    } else {
      plainRow(entry)
    }
  }

  /// A plain draft: tap claims it into the composer. The claim is the delete.
  private func plainRow(_ entry: DraftEntry) -> some View {
    Button {
      Task {
        await controller.claim(
          entry: entry,
          syncService: syncService,
          currentComposer: currentComposer,
          scope: scope,
          onDraftChange: onDraftChange,
          onAttachmentsChange: onAttachmentsChange
        )
      }
    } label: {
      VStack(alignment: .leading, spacing: 6) {
        Text(workDraftEntryLabel(entry))
          .font(.body)
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(3)
        HStack(spacing: 8) {
          if entry.resolvedAttachmentCount > 0 {
            Label("\(entry.resolvedAttachmentCount)", systemImage: "photo")
              .font(.caption2)
              .foregroundStyle(entry.imagesUnavailable ? ADEColor.warning : ADEColor.textMuted)
          }
          if let provider = entry.provider, !provider.isEmpty {
            Text(provider.capitalized)
              .font(.caption2)
              .foregroundStyle(ADEColor.textMuted)
          }
          if let origin = workDraftOriginLabel(entry, scope: scope, syncService: syncService) {
            Text("· \(origin)")
              .font(.caption2)
              .foregroundStyle(ADEColor.textMuted)
              .lineLimit(1)
          }
          Text("· \(workProofRelativeTime(entry.createdAt))")
            .font(.caption2)
            .foregroundStyle(ADEColor.textMuted)
        }
      }
    }
    .swipeActions {
      deleteAction(entry)
    }
  }

  /// A scheduled send: a clock glyph and its fire time, plus a warning glyph and
  /// the reason when it needs the user. Tapping does not claim it — a scheduled
  /// row is delivered by its machine, not dropped back into a composer.
  private func scheduledRow(_ entry: DraftEntry) -> some View {
    VStack(alignment: .leading, spacing: 6) {
      Text(workDraftEntryLabel(entry))
        .font(.body)
        .foregroundStyle(ADEColor.textPrimary)
        .lineLimit(3)
      HStack(spacing: 8) {
        if let fireTime = workDraftFireTimeLabel(entry) {
          Label(fireTime, systemImage: "clock")
            .font(.caption2)
            .foregroundStyle(ADEColor.textMuted)
        }
        if entry.resolvedAttachmentCount > 0 {
          Label("\(entry.resolvedAttachmentCount)", systemImage: "photo")
            .font(.caption2)
            .foregroundStyle(entry.imagesUnavailable ? ADEColor.warning : ADEColor.textMuted)
        }
      }
      if entry.needsYou {
        HStack(spacing: 6) {
          Image(systemName: "exclamationmark.triangle.fill")
            .font(.caption2)
            .foregroundStyle(ADEColor.warning)
          Text(workDraftNeedsYouReason(entry))
            .font(.caption2)
            .foregroundStyle(ADEColor.warning)
            .lineLimit(2)
        }
        Button {
          Task {
            await controller.resend(entry: entry, syncService: syncService, scope: scope)
          }
        } label: {
          Label("Resend", systemImage: "arrow.clockwise")
            .font(.caption)
        }
        .buttonStyle(.plain)
        .foregroundStyle(ADEColor.textPrimary)
      }
    }
    .swipeActions {
      Button {
        Task {
          await controller.unschedule(entry: entry, syncService: syncService, scope: scope)
        }
      } label: {
        Label("Unschedule", systemImage: "calendar.badge.minus")
      }
      .tint(ADEColor.textSecondary)
      deleteAction(entry)
    }
  }

  private func deleteAction(_ entry: DraftEntry) -> some View {
    Button(role: .destructive) {
      Task {
        await controller.remove(entry: entry, syncService: syncService, scope: scope)
      }
    } label: {
      Label("Delete", systemImage: "trash")
    }
  }
}

/// Where a draft was written, for the row's "· origin" chip: the chat's title
/// when the phone still knows it, else "This chat" for the one on screen.
@MainActor
func workDraftOriginLabel(
  _ entry: DraftEntry,
  scope: WorkDraftScope,
  syncService: SyncService
) -> String? {
  guard let origin = entry.originSessionId?.trimmingCharacters(in: .whitespacesAndNewlines),
        !origin.isEmpty else { return nil }
  if let title = syncService.chatSummaryCache[origin]?.title?.trimmingCharacters(in: .whitespacesAndNewlines),
     !title.isEmpty {
    return title
  }
  return origin == scope.chatSessionId ? "This chat" : nil
}
