import Foundation

// Proof (computer-use artifacts) of every ordinary chat: fetched authoritatively
// from the owning machine via `computerUse.listArtifacts` and cached per owner
// (machine + project + chat) so project/machine switches and empty local SQLite
// replicas never stall or cross-contaminate proof metadata. Scout chats keep
// their `bots.call` (`chat.listProof`) path with resting-home fallback, and
// resting/deleted cloud chats keep their no-wake saved-proof behavior.

/// Pictures a generated scene left behind are not proof; every proof list
/// leaves them out (desktop `PROOF_LISTING_ARTIFACT_FILTER`).
let workProofExcludedMetadataKind = "scene_still"

/// Whether a proof row is one every proof list leaves out.
func workProofIsExcludedFromLists(_ artifact: ComputerUseArtifactSummary) -> Bool {
  guard let json = artifact.metadataJson, json.contains(workProofExcludedMetadataKind),
        let data = json.data(using: .utf8),
        let metadata = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
  else { return false }
  return metadata["kind"] as? String == workProofExcludedMetadataKind
}

/// Identifies the machine and project (or Scout) that owns a group of chats.
/// Used to share resolved cross-chat proof citations strictly within the same
/// owning container without ever bleeding across machines or checkouts.
struct WorkChatProofContainerKey: Hashable, Sendable {
  let machineKey: String
  /// `"project:<id>"`, `"root:<normalizedRoot>"`, or `"bot:<botId>"`.
  let ownerScope: String
}

/// Identifies the exact owning machine, project (or Scout), and chat session
/// for cached proof metadata and in-flight request coalescing.
struct WorkChatProofOwnerKey: Hashable, Sendable {
  let machineKey: String
  let ownerScope: String
  let sessionId: String

  var containerKey: WorkChatProofContainerKey {
    WorkChatProofContainerKey(machineKey: machineKey, ownerScope: ownerScope)
  }
}

/// Resolved routing descriptor for reading a chat's proof from its owning machine.
struct WorkChatProofRoute: Equatable, Sendable {
  let ownerKey: WorkChatProofOwnerKey
  let isBot: Bool
  /// Target project id passed to `sendCommand` (fleet-marked when the owning
  /// machine is not the workspace owner).
  let targetProjectId: String?
  let targetProjectRootPath: String?
  /// Unmarked project id on the owning machine, when known.
  let plainProjectId: String?
}

/// Result of an owner-scoped chat proof list request.
enum WorkChatProofListFetchOutcome: Equatable {
  /// Authoritative list from the owning machine (or Scout offline fallback).
  case loaded([ComputerUseArtifactSummary])
  /// The owning machine is reachable, but does not advertise `computerUse.listArtifacts`.
  case unsupported
  /// No resolved owner route, resting cloud computer without live link, or link offline.
  case unavailable
}

/// Result of a single cited proof lookup by id on the owning machine.
enum WorkChatProofArtifactFetchOutcome: Equatable {
  case found(ComputerUseArtifactSummary)
  /// The owning machine answered authoritatively and has no proof with this id.
  case notFound
  /// The owning machine is reachable, but does not advertise `computerUse.listArtifacts`.
  case unsupported
  /// No resolved owner route, resting cloud computer without live link, or link offline.
  case unavailable
}

/// Main-actor coalesced waiter for one in-flight proof request. Individual
/// callers can cancel their own wait (e.g. a recycled SwiftUI row) without
/// aborting the shared network call for sibling callers or cache hydration.
@MainActor
private final class WorkProofCoalescedRequest<Value> {
  private var waiters: [UUID: CheckedContinuation<Value, Error>] = [:]
  private var result: Result<Value, Error>?

  func wait() async throws -> Value {
    if let result { return try result.get() }
    let id = UUID()
    return try await withTaskCancellationHandler {
      try await withCheckedThrowingContinuation { continuation in
        if let result {
          continuation.resume(with: result)
          return
        }
        if Task.isCancelled {
          continuation.resume(throwing: CancellationError())
          return
        }
        waiters[id] = continuation
      }
    } onCancel: {
      Task { @MainActor in
        self.cancelWaiter(id)
      }
    }
  }

  private func cancelWaiter(_ id: UUID) {
    guard let continuation = waiters.removeValue(forKey: id) else { return }
    continuation.resume(throwing: CancellationError())
  }

  func finish(_ result: Result<Value, Error>) {
    guard self.result == nil else { return }
    self.result = result
    let pending = waiters
    waiters.removeAll()
    for continuation in pending.values {
      continuation.resume(with: result)
    }
  }
}

/// Owner-scoped in-memory cache and request coalescer for chat proof metadata.
///
/// Keyed by `WorkChatProofOwnerKey` (machine + project/bot + chat) rather than
/// `SyncService.screenScope`, so cached lists and cross-chat cited references
/// survive active-project and machine switches without leaking across owners.
@MainActor
final class WorkChatProofMetadataCache {
  static let shared = WorkChatProofMetadataCache()

  struct Entry: Equatable {
    var artifacts: [ComputerUseArtifactSummary]
    var citedById: [String: ComputerUseArtifactSummary]
    /// Timestamp of the last authoritative list response from the owning machine.
    var fetchedAt: Date?
  }

  private struct ArtifactLookupKey: Hashable {
    let containerKey: WorkChatProofContainerKey
    let artifactId: String
  }

  private struct PendingListOperation {
    let request: WorkProofCoalescedRequest<WorkChatProofListFetchOutcome>
    var operation: @MainActor () async throws -> (outcome: WorkChatProofListFetchOutcome, authoritative: Bool)
  }

  private var entries: [WorkChatProofOwnerKey: Entry] = [:]
  /// Oldest use first.
  private var order: [WorkChatProofOwnerKey] = []
  /// Cross-chat artifact index scoped strictly to one `(machineKey, ownerScope)`.
  private var artifactsByContainer: [WorkChatProofContainerKey: [String: ComputerUseArtifactSummary]] = [:]
  private var containerOrder: [WorkChatProofContainerKey] = []

  private var inFlightLists: [WorkChatProofOwnerKey: WorkProofCoalescedRequest<WorkChatProofListFetchOutcome>] = [:]
  /// Single coalesced trailing refresh queued when a `force: true` signal
  /// (e.g. turn completion, reconnect, capability recovery, or user retry)
  /// arrives while an earlier list request is already in flight.
  private var pendingTrailingLists: [WorkChatProofOwnerKey: PendingListOperation] = [:]
  private var inFlightArtifacts: [ArtifactLookupKey: WorkProofCoalescedRequest<WorkChatProofArtifactFetchOutcome>] = [:]

  /// Monotonic epoch bumped on sign-out/account change so in-flight replies
  /// from a previous account can never populate the cache.
  private(set) var epoch: UInt64 = 0

  private let entryLimit: Int
  private let containerLimit: Int
  private let artifactsPerContainerLimit: Int

  init(entryLimit: Int = 160, containerLimit: Int = 64, artifactsPerContainerLimit: Int = 1000) {
    self.entryLimit = entryLimit
    self.containerLimit = containerLimit
    self.artifactsPerContainerLimit = artifactsPerContainerLimit
  }

  func cachedEntry(for key: WorkChatProofOwnerKey) -> Entry? {
    guard let entry = entries[key] else { return nil }
    touchEntry(key)
    return entry
  }

  func hasAuthoritativeList(for key: WorkChatProofOwnerKey) -> Bool {
    entries[key]?.fetchedAt != nil
  }

  func isFresh(for key: WorkChatProofOwnerKey, maxAge: TimeInterval, now: Date = Date()) -> Bool {
    guard maxAge > 0, let fetchedAt = entries[key]?.fetchedAt else { return false }
    return now.timeIntervalSince(fetchedAt) < maxAge
  }

  func hasInFlightList(for key: WorkChatProofOwnerKey) -> Bool {
    inFlightLists[key] != nil || pendingTrailingLists[key] != nil
  }

  func cachedArtifact(in containerKey: WorkChatProofContainerKey, artifactId: String) -> ComputerUseArtifactSummary? {
    guard let artifact = artifactsByContainer[containerKey]?[artifactId] else { return nil }
    touchContainer(containerKey)
    return artifact
  }

  func storeList(
    _ artifacts: [ComputerUseArtifactSummary],
    for key: WorkChatProofOwnerKey,
    authoritative: Bool,
    now: Date = Date(),
    expectedEpoch: UInt64? = nil
  ) {
    if let expectedEpoch, expectedEpoch != epoch { return }
    let previous = entries[key]
    let newIds = Set(artifacts.map(\.id))
    // Promote any previously cited proof that now belongs to this chat's own list;
    // keep cross-chat / out-of-page cited refs intact.
    var nextCited = previous?.citedById ?? [:]
    for id in newIds {
      nextCited.removeValue(forKey: id)
    }
    let nextEntry = Entry(
      artifacts: artifacts,
      citedById: nextCited,
      fetchedAt: authoritative ? now : previous?.fetchedAt
    )
    entries[key] = nextEntry
    touchEntry(key)
    trimEntriesIfNeeded()

    let containerKey = key.containerKey
    var container = artifactsByContainer[containerKey] ?? [:]
    // A dropped link invalidates cross-chat shortcuts, unless another list
    // still owns the row. The by-id route can rediscover out-of-page proofs.
    var removed = Set<String>()
    if authoritative, let previousArtifacts = previous?.artifacts {
      for old in previousArtifacts where !newIds.contains(old.id) && old.ownerId == key.sessionId {
        removed.insert(old.id)
      }
      if !removed.isEmpty {
        for (otherKey, entry) in entries where otherKey != key && otherKey.containerKey == containerKey {
          removed.subtract(entry.artifacts.lazy.map(\.id))
          if removed.isEmpty { break }
        }
        for id in removed { container.removeValue(forKey: id) }
      }
    }
    var updatedById: [String: ComputerUseArtifactSummary] = [:]
    for artifact in artifacts {
      container[artifact.id] = artifact
      updatedById[artifact.id] = artifact
    }
    storeContainer(container, for: containerKey)

    // Keep sibling chats' cross-chat cited refs in the same container in sync
    // when the owning chat refreshes an artifact's metadata or URI.
    if authoritative, !updatedById.isEmpty || !removed.isEmpty {
      for otherKey in entries.keys where otherKey != key && otherKey.containerKey == containerKey {
        guard var otherEntry = entries[otherKey], !otherEntry.citedById.isEmpty else { continue }
        var changed = false
        for (id, prior) in otherEntry.citedById {
          if removed.contains(id) {
            otherEntry.citedById.removeValue(forKey: id)
            changed = true
          } else if let fresh = updatedById[id], fresh != prior {
            otherEntry.citedById[id] = fresh
            changed = true
          }
        }
        if changed {
          entries[otherKey] = otherEntry
        }
      }
    }
  }

  func storeCitedArtifact(
    _ artifact: ComputerUseArtifactSummary,
    for key: WorkChatProofOwnerKey,
    expectedEpoch: UInt64? = nil
  ) {
    if let expectedEpoch, expectedEpoch != epoch { return }
    var entry = entries[key] ?? Entry(artifacts: [], citedById: [:], fetchedAt: nil)
    if let existingOwned = entry.artifacts.first(where: { $0.id == artifact.id }), existingOwned.uri == artifact.uri {
      entry.citedById.removeValue(forKey: artifact.id)
    } else {
      entry.citedById[artifact.id] = artifact
    }
    entries[key] = entry
    touchEntry(key)
    trimEntriesIfNeeded()

    let containerKey = key.containerKey
    var container = artifactsByContainer[containerKey] ?? [:]
    container[artifact.id] = artifact
    storeContainer(container, for: containerKey)
  }

  /// Drops cached proof metadata on memory warning without bumping `epoch` or
  /// cancelling in-flight proof requests/waiters. Sign-out must still use
  /// `removeAll()` so pre-signout in-flight responses are rejected.
  func trimOnMemoryWarning() {
    entries.removeAll()
    order.removeAll()
    artifactsByContainer.removeAll()
    containerOrder.removeAll()
  }

  func removeAll() {
    epoch &+= 1
    entries.removeAll()
    order.removeAll()
    artifactsByContainer.removeAll()
    containerOrder.removeAll()

    let lists = inFlightLists
    inFlightLists.removeAll()
    for request in lists.values {
      request.finish(.failure(CancellationError()))
    }
    let trailingLists = pendingTrailingLists
    pendingTrailingLists.removeAll()
    for pending in trailingLists.values {
      pending.request.finish(.failure(CancellationError()))
    }
    let lookups = inFlightArtifacts
    inFlightArtifacts.removeAll()
    for request in lookups.values {
      request.finish(.failure(CancellationError()))
    }
  }

  func coalesceList(
    for key: WorkChatProofOwnerKey,
    force: Bool = false,
    operation: @escaping @MainActor () async throws -> (outcome: WorkChatProofListFetchOutcome, authoritative: Bool)
  ) async throws -> WorkChatProofListFetchOutcome {
    if let existing = inFlightLists[key] {
      if force {
        // Never drop a final/forced signal that arrived after the in-flight
        // request was already dispatched: coalesce into one trailing read that
        // runs immediately once the active request settles.
        if var pending = pendingTrailingLists[key] {
          pending.operation = operation
          pendingTrailingLists[key] = pending
          return try await pending.request.wait()
        }
        let trailing = WorkProofCoalescedRequest<WorkChatProofListFetchOutcome>()
        pendingTrailingLists[key] = PendingListOperation(request: trailing, operation: operation)
        return try await trailing.wait()
      }
      // The leading request predates the change that queued a second read.
      // Readers arriving now need the newer answer, even if it is empty.
      return try await (pendingTrailingLists[key]?.request ?? existing).wait()
    }
    let request = WorkProofCoalescedRequest<WorkChatProofListFetchOutcome>()
    startListTask(for: key, request: request, operation: operation)
    return try await request.wait()
  }

  private func startListTask(
    for key: WorkChatProofOwnerKey,
    request: WorkProofCoalescedRequest<WorkChatProofListFetchOutcome>,
    operation: @escaping @MainActor () async throws -> (outcome: WorkChatProofListFetchOutcome, authoritative: Bool)
  ) {
    let startEpoch = epoch
    inFlightLists[key] = request
    Task { @MainActor in
      let result: Result<WorkChatProofListFetchOutcome, Error>
      var authoritativeArtifacts: [ComputerUseArtifactSummary]? = nil
      do {
        let fetched = try await operation()
        result = .success(fetched.outcome)
        if fetched.authoritative, case .loaded(let artifacts) = fetched.outcome {
          authoritativeArtifacts = artifacts
        }
      } catch {
        result = .failure(error)
      }

      guard self.epoch == startEpoch else {
        // `removeAll()` already bumped epoch, cleared caches, and cancelled waiters.
        // Never persist a stale pre-signout response into the fresh cache.
        request.finish(.failure(CancellationError()))
        return
      }

      if let artifacts = authoritativeArtifacts {
        self.storeList(artifacts, for: key, authoritative: true, expectedEpoch: startEpoch)
      }
      if self.inFlightLists[key] === request {
        self.inFlightLists.removeValue(forKey: key)
      }
      request.finish(result)

      if let trailing = self.pendingTrailingLists.removeValue(forKey: key) {
        self.startListTask(for: key, request: trailing.request, operation: trailing.operation)
      }
    }
  }

  func coalesceArtifact(
    in containerKey: WorkChatProofContainerKey,
    artifactId: String,
    ownerKey: WorkChatProofOwnerKey,
    operation: @escaping @MainActor () async throws -> WorkChatProofArtifactFetchOutcome
  ) async throws -> WorkChatProofArtifactFetchOutcome {
    let lookupKey = ArtifactLookupKey(containerKey: containerKey, artifactId: artifactId)
    if let existing = inFlightArtifacts[lookupKey] {
      return try await existing.wait()
    }
    let startEpoch = epoch
    let request = WorkProofCoalescedRequest<WorkChatProofArtifactFetchOutcome>()
    inFlightArtifacts[lookupKey] = request
    Task { @MainActor in
      let outcome: Result<WorkChatProofArtifactFetchOutcome, Error>
      do {
        outcome = .success(try await operation())
      } catch {
        outcome = .failure(error)
      }
      guard self.epoch == startEpoch else {
        request.finish(.failure(CancellationError()))
        return
      }
      if case .success(.found(let found)) = outcome {
        self.storeCitedArtifact(found, for: ownerKey, expectedEpoch: startEpoch)
      }
      if self.inFlightArtifacts[lookupKey] === request {
        self.inFlightArtifacts.removeValue(forKey: lookupKey)
      }
      request.finish(outcome)
    }
    return try await request.wait()
  }

  private func touchEntry(_ key: WorkChatProofOwnerKey) {
    if order.last == key { return }
    order.removeAll { $0 == key }
    order.append(key)
  }

  private func trimEntriesIfNeeded() {
    while order.count > entryLimit {
      let evicted = order.removeFirst()
      entries.removeValue(forKey: evicted)
    }
  }

  private func touchContainer(_ key: WorkChatProofContainerKey) {
    if containerOrder.last == key { return }
    containerOrder.removeAll { $0 == key }
    containerOrder.append(key)
  }

  private func storeContainer(_ container: [String: ComputerUseArtifactSummary], for key: WorkChatProofContainerKey) {
    var bounded = container
    if bounded.count > artifactsPerContainerLimit {
      let sorted = bounded.values.sorted { $0.createdAt > $1.createdAt }
      bounded = Dictionary(uniqueKeysWithValues: sorted.prefix(artifactsPerContainerLimit).map { ($0.id, $0) })
    }
    artifactsByContainer[key] = bounded
    touchContainer(key)
    while containerOrder.count > containerLimit {
      let evicted = containerOrder.removeFirst()
      artifactsByContainer.removeValue(forKey: evicted)
    }
  }
}

extension SyncService {
  /// Rows one proof list asks for; the broker allows up to 2,000.
  static let remoteChatProofPageSize = 500
  /// Bounded timeouts so a slow cellular RTT surfaces a Retry card without
  /// tearing down the sync socket (`disconnectOnTimeout: false`).
  static let proofListTimeoutNanoseconds: UInt64 = 12_000_000_000
  static let proofArtifactLookupTimeoutNanoseconds: UInt64 = 10_000_000_000

  /// Resolves the exact owning machine and project (or Scout) for a chat's proof.
  /// Returns nil for personal chats or when the chat's owner is not yet known.
  func chatProofRoute(for sessionId: String) -> WorkChatProofRoute? {
    let trimmed = sessionId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return nil }

    if let botId = botChatId(for: trimmed) {
      let scope = chatCommandScope(for: trimmed)
      let marked = syncFleetParseMarkedProjectId(scope.projectId)
      let machineKey = marked?.machineKey
        ?? chatThreadKey(for: trimmed)?.machineKey
        ?? workspaceMachineKey
        ?? "bot:\(botId)"
      let ownerKey = WorkChatProofOwnerKey(
        machineKey: machineKey,
        ownerScope: "bot:\(botId)",
        sessionId: trimmed
      )
      return WorkChatProofRoute(
        ownerKey: ownerKey,
        isBot: true,
        targetProjectId: scope.projectId,
        targetProjectRootPath: scope.rootPath,
        plainProjectId: nil
      )
    }

    guard !isPersonalChatScope(sessionId: trimmed) else { return nil }

    if let remote = remoteMachineChat(sessionId: trimmed) {
      let plainProjectId = remote.projectId.trimmingCharacters(in: .whitespacesAndNewlines)
      let rootPath = syncNormalizedProjectRootScope(remote.rootPath)
      guard !remote.machineKey.isEmpty, !plainProjectId.isEmpty || rootPath != nil else { return nil }
      let ownerScope = !plainProjectId.isEmpty ? "project:\(plainProjectId)" : "root:\(rootPath!)"
      let targetProjectId: String? = remote.machineKey == workspaceMachineKey
        ? (plainProjectId.isEmpty ? nil : plainProjectId)
        : syncFleetMarkedProjectId(machineKey: remote.machineKey, projectId: plainProjectId)
      return WorkChatProofRoute(
        ownerKey: WorkChatProofOwnerKey(
          machineKey: remote.machineKey,
          ownerScope: ownerScope,
          sessionId: trimmed
        ),
        isBot: false,
        targetProjectId: targetProjectId,
        targetProjectRootPath: rootPath,
        plainProjectId: plainProjectId.isEmpty ? nil : plainProjectId
      )
    }

    let scope = chatCommandScope(for: trimmed)
    if scope.projectId != nil || scope.rootPath != nil {
      let marked = syncFleetParseMarkedProjectId(scope.projectId)
      let machineKey = marked?.machineKey
        ?? workspaceMachineKey
        ?? chatThreadKey(for: trimmed)?.machineKey
        ?? ""
      let plainProjectId = (marked?.projectId ?? scope.projectId)?
        .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      let rootPath = syncNormalizedProjectRootScope(scope.rootPath)
      guard !machineKey.isEmpty, !plainProjectId.isEmpty || rootPath != nil else { return nil }
      let ownerScope = !plainProjectId.isEmpty ? "project:\(plainProjectId)" : "root:\(rootPath!)"
      return WorkChatProofRoute(
        ownerKey: WorkChatProofOwnerKey(
          machineKey: machineKey,
          ownerScope: ownerScope,
          sessionId: trimmed
        ),
        isBot: false,
        targetProjectId: scope.projectId,
        targetProjectRootPath: rootPath,
        plainProjectId: plainProjectId.isEmpty ? nil : plainProjectId
      )
    }

    // Active project on the workspace owner: pin explicitly to the active
    // project so `computerUse.listArtifacts` never relies on the local DB
    // replica and never drifts if the user switches projects mid-request.
    guard !isAccountProjectScope else { return nil }
    let machineKey = workspaceMachineKey ?? chatThreadKey(for: trimmed)?.machineKey ?? ""
    let plainProjectId = activeProjectId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let rootPath = syncNormalizedProjectRootScope(activeProjectRootPath)
    guard !machineKey.isEmpty, !plainProjectId.isEmpty || rootPath != nil else { return nil }
    let ownerScope = !plainProjectId.isEmpty ? "project:\(plainProjectId)" : "root:\(rootPath!)"
    return WorkChatProofRoute(
      ownerKey: WorkChatProofOwnerKey(
        machineKey: machineKey,
        ownerScope: ownerScope,
        sessionId: trimmed
      ),
      isBot: false,
      targetProjectId: plainProjectId.isEmpty ? nil : plainProjectId,
      targetProjectRootPath: rootPath,
      plainProjectId: plainProjectId.isEmpty ? nil : plainProjectId
    )
  }

  /// Whether the owning machine advertises the proof list command for this chat.
  func supportsChatProofList(sessionId: String) -> Bool {
    if botChatId(for: sessionId) != nil {
      return supportsChatRemoteAction("chat.listProof", sessionId: sessionId)
    }
    return supportsChatRemoteAction("computerUse.listArtifacts", sessionId: sessionId)
  }

  /// Cached proof list for this chat's current owner, if any.
  func cachedChatProofArtifacts(sessionId: String) -> [ComputerUseArtifactSummary] {
    guard let ownerKey = chatProofRoute(for: sessionId)?.ownerKey else { return [] }
    return WorkChatProofMetadataCache.shared.cachedEntry(for: ownerKey)?.artifacts ?? []
  }

  /// Cached cross-chat cited proof map for this chat's current owner, if any.
  func cachedChatCitedProofArtifacts(sessionId: String) -> [String: ComputerUseArtifactSummary] {
    guard let ownerKey = chatProofRoute(for: sessionId)?.ownerKey else { return [:] }
    return WorkChatProofMetadataCache.shared.cachedEntry(for: ownerKey)?.citedById ?? [:]
  }

  /// Owner-scoped lookup for a cited artifact within the same `(machineKey, ownerScope)`
  /// container (supporting cross-chat proof citations with zero network RTT when
  /// already loaded by another chat of the same owner).
  func cachedOwnerProofArtifact(sessionId: String, artifactId: String) -> ComputerUseArtifactSummary? {
    let trimmedId = artifactId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmedId.isEmpty, let ownerKey = chatProofRoute(for: sessionId)?.ownerKey else { return nil }
    if let entry = WorkChatProofMetadataCache.shared.cachedEntry(for: ownerKey) {
      if let owned = entry.artifacts.first(where: { $0.id == trimmedId }) { return owned }
      if let cited = entry.citedById[trimmedId] { return cited }
    }
    return WorkChatProofMetadataCache.shared.cachedArtifact(in: ownerKey.containerKey, artifactId: trimmedId)
  }

  /// Fetches the authoritative proof list for ANY ordinary chat from its owning
  /// machine (or a Scout's proof from its home), coalesced per `WorkChatProofOwnerKey`
  /// and stored in the owner-scoped metadata cache.
  func fetchChatProofArtifacts(
    sessionId: String,
    force: Bool = false,
    maxCacheAge: TimeInterval = 0
  ) async throws -> WorkChatProofListFetchOutcome {
    guard let route = chatProofRoute(for: sessionId) else { return .unavailable }
    let cache = WorkChatProofMetadataCache.shared
    if !force, maxCacheAge > 0, !cache.hasInFlightList(for: route.ownerKey),
       cache.isFresh(for: route.ownerKey, maxAge: maxCacheAge),
       let entry = cache.cachedEntry(for: route.ownerKey) {
      return .loaded(entry.artifacts)
    }

    return try await cache.coalesceList(for: route.ownerKey, force: force) {
      // Guard stale ownership before checking live link/capabilities or sending.
      guard self.chatProofRoute(for: route.ownerKey.sessionId)?.ownerKey == route.ownerKey else {
        return (.unavailable, false)
      }
      if route.isBot {
        do {
          let proof = try await self.fetchBotChatProof(route: route, args: [:])
          let normalized = self.normalizedChatProofList(proof)
          return (.loaded(normalized), true)
        } catch {
          // A resting or older Scout home: keep cached proof if we have it,
          // else read what this phone's own copy has (allowing empty local cache).
          if let cached = cache.cachedEntry(for: route.ownerKey) {
            return (.loaded(cached.artifacts), false)
          }
          let fallback = (try? await self.fetchComputerUseArtifacts(
            ownerKind: "chat_session",
            ownerId: route.ownerKey.sessionId
          )) ?? []
          return (.loaded(self.normalizedChatProofList(fallback)), false)
        }
      }

      // Never wake a resting or deleted DAEX Cloud computer for a proof read.
      if self.chatSendsThroughCloudAccount(sessionId: route.ownerKey.sessionId) {
        return (.unavailable, false)
      }
      guard self.chatHostHasLink(sessionId: route.ownerKey.sessionId) else {
        return (.unavailable, false)
      }
      let action = "computerUse.listArtifacts"
      guard self.supportsChatRemoteAction(action, sessionId: route.ownerKey.sessionId) else {
        return (.unsupported, false)
      }
      guard route.targetProjectId != nil else {
        return (.unavailable, false)
      }

      let response = try await self.sendCommand(
        action: action,
        args: [
          "ownerKind": "chat_session",
          "ownerId": route.ownerKey.sessionId,
          "excludeMetadataKind": workProofExcludedMetadataKind,
          // The broker's default page is 50; ask for a full chat page.
          "limit": Self.remoteChatProofPageSize,
        ],
        disconnectOnTimeout: false,
        timeoutNanoseconds: Self.proofListTimeoutNanoseconds,
        targetProjectId: route.targetProjectId,
        targetProjectRootPath: route.targetProjectRootPath,
        fallbackToActiveProjectScope: false,
        queueWhenOffline: false
      )
      let parsed = try self.decodeArtifactSummaries(
        from: response,
        ownerId: route.ownerKey.sessionId
      )
      let artifacts = self.normalizedChatProofList(parsed)
      return (.loaded(artifacts), true)
    }
  }

  /// Fetches one cited proof by id from the owning machine (for cross-chat
  /// citations or proof older than the chat's list page), coalesced per
  /// `(containerKey, artifactId)` and stored in the owner-scoped cache.
  func fetchChatProofArtifact(
    sessionId: String,
    artifactId: String
  ) async throws -> WorkChatProofArtifactFetchOutcome {
    let trimmedId = artifactId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmedId.isEmpty, let route = chatProofRoute(for: sessionId) else { return .unavailable }
    let cache = WorkChatProofMetadataCache.shared
    let startEpoch = cache.epoch

    if let cached = cache.cachedArtifact(in: route.ownerKey.containerKey, artifactId: trimmedId) {
      cache.storeCitedArtifact(cached, for: route.ownerKey, expectedEpoch: startEpoch)
      return .found(cached)
    }

    let outcome = try await cache.coalesceArtifact(
      in: route.ownerKey.containerKey,
      artifactId: trimmedId,
      ownerKey: route.ownerKey
    ) {
      guard self.chatProofRoute(for: route.ownerKey.sessionId)?.ownerKey == route.ownerKey else {
        return .unavailable
      }
      if route.isBot {
        let rows = try await self.fetchBotChatProof(route: route, args: ["artifactId": trimmedId])
        if let found = rows.first(where: { $0.id == trimmedId && !workProofIsExcludedFromLists($0) }) {
          return .found(found)
        }
        return .notFound
      }

      if self.chatSendsThroughCloudAccount(sessionId: route.ownerKey.sessionId) {
        return .unavailable
      }
      guard self.chatHostHasLink(sessionId: route.ownerKey.sessionId) else {
        return .unavailable
      }
      let action = "computerUse.listArtifacts"
      guard self.supportsChatRemoteAction(action, sessionId: route.ownerKey.sessionId) else {
        return .unsupported
      }
      guard route.targetProjectId != nil else {
        return .unavailable
      }

      let response = try await self.sendCommand(
        action: action,
        args: [
          "artifactId": trimmedId,
          "limit": 1,
          "excludeMetadataKind": workProofExcludedMetadataKind,
        ],
        disconnectOnTimeout: false,
        timeoutNanoseconds: Self.proofArtifactLookupTimeoutNanoseconds,
        targetProjectId: route.targetProjectId,
        targetProjectRootPath: route.targetProjectRootPath,
        fallbackToActiveProjectScope: false,
        queueWhenOffline: false
      )
      let parsed = try self.decodeArtifactSummaries(
        from: response,
        ownerId: route.ownerKey.sessionId,
        preserveSourceOwner: true
      )
      if let found = parsed.first(where: { $0.id == trimmedId && !workProofIsExcludedFromLists($0) }) {
        return .found(found)
      }
      return .notFound
    }

    if case .found(let found) = outcome,
       chatProofRoute(for: sessionId)?.ownerKey == route.ownerKey {
      cache.storeCitedArtifact(found, for: route.ownerKey, expectedEpoch: startEpoch)
    }
    return outcome
  }

  /// Authoritative chat proof list from the owning machine. Nil when the host
  /// predates `computerUse.listArtifacts` or has no live owner route.
  func fetchRemoteChatComputerUseArtifacts(sessionId: String) async throws -> [ComputerUseArtifactSummary]? {
    switch try await fetchChatProofArtifacts(sessionId: sessionId, force: true) {
    case .loaded(let artifacts): return artifacts
    case .unsupported, .unavailable: return nil
    }
  }

  /// One cited proof by id, from the host that holds the chat's project. An
  /// answer can cite proof another chat there filed, or proof older than the
  /// chat's list page. Nil when the host predates the read, is unreachable, or
  /// has no such id.
  func fetchRemoteChatComputerUseArtifact(sessionId: String, artifactId: String) async throws -> ComputerUseArtifactSummary? {
    switch try await fetchChatProofArtifact(sessionId: sessionId, artifactId: artifactId) {
    case .found(let artifact): return artifact
    case .notFound, .unsupported, .unavailable: return nil
    }
  }

  private static func malformedProofListResponseError() -> NSError {
    NSError(
      domain: "ADE",
      code: 8,
      userInfo: [NSLocalizedDescriptionKey: "The machine returned an unreadable proof list."]
    )
  }

  /// Validates that a host proof-list reply is an array of JSON objects rather
  /// than silently coercing a malformed/queued/error reply into authoritative `[]`.
  private func decodeArtifactRows(_ response: Any) throws -> [[String: Any]] {
    if let rows = response as? [[String: Any]] {
      return rows
    }
    if let array = response as? [Any] {
      if array.isEmpty { return [] }
      var decoded: [[String: Any]] = []
      decoded.reserveCapacity(array.count)
      for item in array {
        guard let dict = item as? [String: Any] else {
          throw Self.malformedProofListResponseError()
        }
        decoded.append(dict)
      }
      return decoded
    }
    throw Self.malformedProofListResponseError()
  }

  private func decodeArtifactSummaries(
    from response: Any,
    ownerId: String,
    ownerKind: String = "chat_session",
    preserveSourceOwner: Bool = false
  ) throws -> [ComputerUseArtifactSummary] {
    let rows = try decodeArtifactRows(response)
    let parsed = rows.compactMap {
      computerUseArtifactSummary(
        fromHostView: $0,
        ownerId: ownerId,
        ownerKind: ownerKind,
        preserveSourceOwner: preserveSourceOwner
      )
    }
    if !rows.isEmpty && parsed.isEmpty {
      throw Self.malformedProofListResponseError()
    }
    return parsed
  }

  private func normalizedChatProofList(_ artifacts: [ComputerUseArtifactSummary]) -> [ComputerUseArtifactSummary] {
    var seen = Set<String>()
    return artifacts
      .filter { !workProofIsExcludedFromLists($0) && seen.insert($0.id).inserted }
      .sorted { $0.createdAt < $1.createdAt }
  }

  /// A scout's proof is on its home, whatever project this phone has open. A
  /// resting home throws: reading never wakes it.
  private func fetchBotChatProof(route: WorkChatProofRoute, args: [String: Any]) async throws -> [ComputerUseArtifactSummary] {
    let response = try await sendCommand(
      action: chatActionName("chat.listProof", sessionId: route.ownerKey.sessionId),
      args: args,
      disconnectOnTimeout: false,
      timeoutNanoseconds: Self.proofListTimeoutNanoseconds,
      targetProjectId: route.targetProjectId,
      targetProjectRootPath: route.targetProjectRootPath,
      queueWhenOffline: false
    )
    return try decodeArtifactSummaries(
      from: response,
      ownerId: route.ownerKey.sessionId,
      preserveSourceOwner: args["artifactId"] != nil
    )
  }

  /// One `ComputerUseArtifactView` as the host's broker returns it, in the
  /// shape the replica's rows take.
  func computerUseArtifactSummary(
    fromHostView row: [String: Any],
    ownerId: String,
    ownerKind: String = "chat_session",
    preserveSourceOwner: Bool = false
  ) -> ComputerUseArtifactSummary? {
    guard let id = row["id"] as? String, !id.isEmpty,
          let uri = row["uri"] as? String
    else { return nil }
    let links = (row["links"] as? [[String: Any]]) ?? []
    let matchingLink = links.first { ($0["ownerKind"] as? String) == ownerKind && ($0["ownerId"] as? String) == ownerId }
    let fallbackLink = preserveSourceOwner ? links.first { ($0["ownerKind"] as? String) == ownerKind } : nil
    let link = matchingLink ?? fallbackLink
    let resolvedOwnerId = (matchingLink == nil && preserveSourceOwner)
      ? ((fallbackLink?["ownerId"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? ownerId)
      : ownerId
    var metadataJson: String?
    if let metadata = row["metadata"], JSONSerialization.isValidJSONObject(metadata),
       let data = try? JSONSerialization.data(withJSONObject: metadata) {
      metadataJson = String(data: data, encoding: .utf8)
    }
    return ComputerUseArtifactSummary(
      id: id,
      artifactKind: row["kind"] as? String ?? "screenshot",
      backendStyle: row["backendStyle"] as? String ?? "external_cli",
      backendName: row["backendName"] as? String ?? "",
      sourceToolName: row["sourceToolName"] as? String,
      originalType: row["originalType"] as? String,
      title: row["title"] as? String ?? "",
      description: row["description"] as? String,
      uri: uri,
      storageKind: row["storageKind"] as? String ?? "file",
      mimeType: row["mimeType"] as? String,
      metadataJson: metadataJson,
      laneId: row["laneId"] as? String,
      createdAt: row["createdAt"] as? String ?? "",
      ownerKind: ownerKind,
      ownerId: resolvedOwnerId,
      relation: link?["relation"] as? String ?? "attached_to",
      reviewState: row["reviewState"] as? String,
      workflowState: row["workflowState"] as? String,
      reviewNote: row["reviewNote"] as? String
    )
  }
}
