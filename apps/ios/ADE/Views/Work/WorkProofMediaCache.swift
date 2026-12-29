import CryptoKit
import Foundation
import OSLog

private let proofMediaCacheLog = Logger(subsystem: "com.ade.ios", category: "ProofMediaCache")

/// Downloaded proof videos, kept on disk between chat opens so a stored video
/// downloads once: reopening its chat, Share and Save to Photos use the same
/// file. (A video the phone streams from a link is downloaded only when it is
/// saved; from then on it plays and shares from here too.) Keyed by the artifact and its revision (`revision(of:)`), so a
/// re-recorded proof is never shown from a stale copy, and held to
/// `budgetBytes` with the least recently used dropped first. In Caches, so iOS
/// may also clear it when the phone is short on space; signing out clears it
/// (`removeAll`), since these are recordings of the person's computers.
///
/// A cached video is played straight from here, so every file handed out is
/// pinned until the chat showing it lets it go
/// (`workRemoveLoadedArtifactTempFile`): eviction never deletes a video on
/// screen. Looking a file up and pinning it, and checking a pin and deleting
/// the file, each happen under `pinnedPaths`' lock, so a cleanup running in
/// the background never removes a file that was just reopened.
enum WorkProofMediaCache {
  static let budgetBytes: Int64 = 400 * 1024 * 1024
  private static let folderName = "ade-proof-media"
  /// Path → how many loaded views hold it; two open chats can show one video.
  private static let pinnedPaths = OSAllocatedUnfairLock(initialState: [String: Int]())
  /// Whether a cleanup pass is running, and whether another was asked for
  /// meanwhile. Passes run one at a time: two counting the same files at once
  /// would each delete down to the budget and together delete too much.
  private static let trimState = OSAllocatedUnfairLock(initialState: (running: false, again: false))

  /// Moves on each `removeAll`: a download that began before it must not store after it.
  private static let wipeCount = OSAllocatedUnfairLock(initialState: 0)
  static var wipes: Int { wipeCount.withLock { $0 } }

  private static var directory: URL? {
    FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first?
      .appendingPathComponent(folderName, isDirectory: true)
  }

  /// Changes whenever the stored file can have: another owner (machine +
  /// project/bot), a new `uri`, or the same path recorded again (`createdAt`).
  static func revision(
    of artifact: ComputerUseArtifactSummary,
    ownerKey: WorkChatProofOwnerKey? = nil
  ) -> String {
    if let owner = workProofMediaOwnerNamespace(ownerKey) {
      return "\(owner)\n\(artifact.uri)\n\(artifact.createdAt)"
    }
    return "\(artifact.uri)\n\(artifact.createdAt)"
  }

  static func fileURL(artifactId: String, revision: String, fileExtension: String) -> URL? {
    let digest = SHA256.hash(data: Data("\(artifactId)\n\(revision)".utf8))
    let key = digest.prefix(16).map { String(format: "%02x", $0) }.joined()
    return directory?.appendingPathComponent(key).appendingPathExtension(fileExtension)
  }

  /// The cached copy, marked as just used and pinned; nil when this revision is
  /// not here.
  static func cachedFile(artifactId: String, revision: String, fileExtension: String) -> URL? {
    guard let url = fileURL(artifactId: artifactId, revision: revision, fileExtension: fileExtension) else { return nil }
    let path = url.standardizedFileURL.path
    let found = pinnedPaths.withLock { pins -> Bool in
      guard let size = (try? url.resourceValues(forKeys: [.fileSizeKey]))?.fileSize, size > 0 else { return false }
      pins[path, default: 0] += 1
      return true
    }
    guard found else { return nil }
    try? FileManager.default.setAttributes([.modificationDate: Date()], ofItemAtPath: url.path)
    return url
  }

  /// Moves a finished download into the cache and returns where it now is,
  /// pinned. When the move fails the download stays where it was and is
  /// returned, so the video still plays (and its temp file is cleaned up later).
  /// The same when the account left since `wipesAtStart`.
  static func store(
    _ downloaded: URL,
    artifactId: String,
    revision: String,
    fileExtension: String,
    wipesAtStart: Int
  ) -> URL {
    guard let destination = fileURL(artifactId: artifactId, revision: revision, fileExtension: fileExtension) else {
      return downloaded
    }
    let fileManager = FileManager.default
    let path = destination.standardizedFileURL.path
    do {
      try fileManager.createDirectory(at: destination.deletingLastPathComponent(), withIntermediateDirectories: true)
      // Moved in and pinned in one step, so a cleanup in between cannot take it.
      let stored = try pinnedPaths.withLock { pins -> Bool in
        guard wipes == wipesAtStart else { return false }
        try? fileManager.removeItem(at: destination)
        try fileManager.moveItem(at: downloaded, to: destination)
        pins[path, default: 0] += 1
        return true
      }
      guard stored else { return downloaded }
    } catch {
      proofMediaCacheLog.error("proof_media_cache store failed: \(error.localizedDescription, privacy: .public)")
      return downloaded
    }
    requestTrim()
    return destination
  }

  /// A proof video as a file on the phone, for Save to Photos: the loaded file,
  /// or, for one the phone streams from a link, the cached copy or a download
  /// into the cache. That cached copy comes back pinned; the caller unpins it.
  static func localVideo(
    for url: URL,
    artifactId: String,
    ownerKey: WorkChatProofOwnerKey? = nil
  ) async throws -> URL {
    if url.isFileURL {
      guard FileManager.default.fileExists(atPath: url.path) else { throw CocoaError(.fileNoSuchFile) }
      return url
    }
    if let cached = cachedRemoteVideo(url, artifactId: artifactId, ownerKey: ownerKey) { return cached }
    let (fileExtension, revision) = remoteKey(url, ownerKey: ownerKey)
    let wipesAtStart = wipes
    let (downloaded, response) = try await URLSession.shared.download(from: url)
    if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
      try? FileManager.default.removeItem(at: downloaded)
      throw URLError(.badServerResponse)
    }
    return store(
      downloaded, artifactId: artifactId, revision: revision, fileExtension: fileExtension, wipesAtStart: wipesAtStart
    )
  }

  /// A video the phone streams from a link, if it was saved (downloaded) once.
  static func cachedRemoteVideo(
    _ url: URL,
    artifactId: String,
    ownerKey: WorkChatProofOwnerKey? = nil
  ) -> URL? {
    let (fileExtension, revision) = remoteKey(url, ownerKey: ownerKey)
    return cachedFile(artifactId: artifactId, revision: revision, fileExtension: fileExtension)
  }

  private static func remoteKey(
    _ url: URL,
    ownerKey: WorkChatProofOwnerKey? = nil
  ) -> (fileExtension: String, revision: String) {
    let ext = url.pathExtension.isEmpty ? "mp4" : url.pathExtension
    if let owner = workProofMediaOwnerNamespace(ownerKey) {
      return (ext, "\(owner)\n\(url.absoluteString)")
    }
    return (ext, url.absoluteString)
  }

  static func isCached(_ url: URL) -> Bool {
    guard let directory else { return false }
    return url.standardizedFileURL.deletingLastPathComponent() == directory.standardizedFileURL
  }

  /// Lets a cached file go. When nothing holds it any more, a cleanup runs, so
  /// videos an open chat kept past the budget do not stay once it closes.
  static func unpin(_ url: URL) {
    let path = url.standardizedFileURL.path
    let released = pinnedPaths.withLock { pins -> Bool in
      guard let count = pins[path] else { return false }
      pins[path] = count > 1 ? count - 1 : nil
      return count == 1
    }
    if released { requestTrim() }
  }

  /// Sign-out and a change of account: every cached recording goes.
  static func removeAll() {
    wipeCount.withLock { $0 += 1 }
    pinnedPaths.withLock { $0.removeAll() }
    guard let directory else { return }
    try? FileManager.default.removeItem(at: directory)
  }

  /// Starts a cleanup pass off the main thread, or, when one is running, has
  /// it run once more when it ends (requests meanwhile fold into that one).
  static func requestTrim() {
    let start = trimState.withLock { state -> Bool in
      if state.running { state.again = true; return false }
      state.running = true
      return true
    }
    guard start else { return }
    Task.detached(priority: .utility) {
      repeat { trim() } while trimState.withLock { state -> Bool in
        if state.again { state.again = false; return true }
        state.running = false
        return false
      }
    }
  }

  /// One cleanup pass: drops the least recently used unpinned files until the
  /// folder fits the budget. Call `requestTrim`, which runs passes one at a time.
  private static func trim() {
    guard let directory else { return }
    let keys: [URLResourceKey] = [.fileSizeKey, .contentModificationDateKey]
    guard let files = try? FileManager.default.contentsOfDirectory(
      at: directory,
      includingPropertiesForKeys: keys,
      options: [.skipsHiddenFiles]
    ) else { return }
    let entries = files.compactMap { url -> (url: URL, size: Int64, used: Date)? in
      guard let values = try? url.resourceValues(forKeys: Set(keys)) else { return nil }
      return (url, Int64(values.fileSize ?? 0), values.contentModificationDate ?? .distantPast)
    }
    var total = entries.reduce(Int64(0)) { $0 + $1.size }
    for entry in entries.sorted(by: { $0.used < $1.used }) where total > budgetBytes {
      let path = entry.url.standardizedFileURL.path
      // The pin check and the delete share the lock with `cachedFile`.
      let removed = pinnedPaths.withLock { pins -> Bool in
        guard pins[path] == nil else { return false }
        return (try? FileManager.default.removeItem(at: entry.url)) != nil
      }
      if removed { total -= entry.size }
    }
  }
}
