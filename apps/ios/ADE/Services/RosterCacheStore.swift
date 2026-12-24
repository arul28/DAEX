import Foundation
import os
import UIKit

private let rosterCacheLog = Logger(subsystem: "com.ade.ios", category: "roster-cache")

/// Each computer's last roster, kept for the next launch: one file per
/// computer, decoded, encoded and written off the main thread.
///
/// `preload` decodes ahead of time; `roster(for:)` waits only for what is left
/// of that, so no screen draws a list without the rows it had. After that a
/// computer's roster comes from memory.
///
/// Writes and deletes run on `queue` in the order they were asked for, so a
/// purge also removes what a save just before it wrote.
final class RosterCacheStore: @unchecked Sendable {
  static let shared = RosterCacheStore()

  private let queue = DispatchQueue(label: "com.ade.roster-cache", qos: .utility)
  private let directory = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first?
    .appendingPathComponent("ADE", isDirectory: true)
    .appendingPathComponent("rosters", isDirectory: true)

  /// Guards `rosters` and `loads`.
  private let lock = NSLock()
  private var rosters: [String: [RemoteRosterProject]] = [:]
  private var loads: [String: DispatchWorkItem] = [:]

  func preload(_ keys: [String], qos: DispatchQoS.QoSClass = .userInitiated) {
    for key in keys { startLoad(key, qos: qos) }
  }

  func roster(for key: String) -> [RemoteRosterProject] {
    startLoad(key, qos: .userInitiated)?.wait()
    return lock.withLock { rosters[key] } ?? []
  }

  func save(_ projects: [RemoteRosterProject], for key: String) {
    lock.withLock {
      loads.removeValue(forKey: key)
      rosters[key] = projects
      queue.async { [self] in
        guard let data = try? JSONEncoder().encode(projects) else { return }
        write(data, for: key)
      }
    }
  }

  /// `save` for an app that may be leaving the screen: iOS keeps it running
  /// until the file is written.
  @MainActor
  func saveBeforeSuspension(_ projects: [RemoteRosterProject], for key: String) {
    var taskId = UIBackgroundTaskIdentifier.invalid
    taskId = UIApplication.shared.beginBackgroundTask(withName: "ade.roster.save") {
      UIApplication.shared.endBackgroundTask(taskId)
      taskId = .invalid
    }
    save(projects, for: key)
    Task { @MainActor in
      await withCheckedContinuation { written in
        queue.async { written.resume() }
      }
      if taskId != .invalid {
        UIApplication.shared.endBackgroundTask(taskId)
        taskId = .invalid
      }
    }
  }

  func remove(_ key: String) {
    remove { $0 == key } files: { $0 == Self.fileName(for: key) }
  }

  /// Deletes every saved roster but those of `keys`. Nothing of the others is
  /// on disk when this returns.
  func removeAll(keeping keys: Set<String>) {
    let keptFiles = Set(keys.map(Self.fileName(for:)))
    remove { !keys.contains($0) } files: { !keptFiles.contains($0) }
  }

  private func remove(_ matchesKey: (String) -> Bool, files matchesFile: (String) -> Bool) {
    lock.withLock {
      // A load in flight finds its entry gone and drops what it read.
      loads = loads.filter { !matchesKey($0.key) }
      rosters = rosters.filter { !matchesKey($0.key) }
    }
    queue.sync {
      let defaults = ADESharedContainer.defaults
      for key in defaults.dictionaryRepresentation().keys
        where key.hasPrefix(syncRosterCacheKey(host: "")) && matchesKey(key)
      {
        defaults.removeObject(forKey: key)
      }
      guard let directory else { return }
      for name in (try? FileManager.default.contentsOfDirectory(atPath: directory.path)) ?? [] where matchesFile(name) {
        try? FileManager.default.removeItem(at: directory.appendingPathComponent(name))
      }
    }
  }

  /// Nil when memory holds this computer's roster.
  @discardableResult
  private func startLoad(_ key: String, qos: DispatchQoS.QoSClass) -> DispatchWorkItem? {
    lock.withLock {
      guard rosters[key] == nil else { return nil }
      if let load = loads[key] { return load }
      let load = DispatchWorkItem { [self] in read(key) }
      loads[key] = load
      DispatchQueue.global(qos: qos).async(execute: load)
      return load
    }
  }

  private func read(_ key: String) {
    var data = url(for: key).flatMap { try? Data(contentsOf: $0) }
    var movesFromDefaults = false
    if data == nil {
      // Earlier builds kept the rosters in the app group's defaults, which
      // every write rewrites whole.
      data = ADESharedContainer.defaults.data(forKey: key)
      movesFromDefaults = data != nil
    }
    let projects = data
      .flatMap { try? JSONDecoder().decode([RemoteRosterProject].self, from: $0) }?
      .map { $0.excludingIdentityChats() } ?? []
    lock.withLock {
      // A save or a purge since then wins.
      guard loads.removeValue(forKey: key) != nil else { return }
      rosters[key] = projects
      guard movesFromDefaults, let data else { return }
      queue.async { [self] in
        if write(data, for: key) { ADESharedContainer.defaults.removeObject(forKey: key) }
      }
    }
  }

  @discardableResult
  private func write(_ data: Data, for key: String) -> Bool {
    guard var directory, let url = url(for: key) else { return false }
    do {
      if !FileManager.default.fileExists(atPath: directory.path) {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? directory.setResourceValues(values)
      }
      try data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
      return true
    } catch {
      rosterCacheLog.error("roster write failed: \(error.localizedDescription, privacy: .public)")
      return false
    }
  }

  private func url(for key: String) -> URL? {
    directory?.appendingPathComponent(Self.fileName(for: key))
  }

  /// `key` names a computer or its address: hashed, as any other file name here.
  private static func fileName(for key: String) -> String {
    "\(DpopKeyService.sha256Hex(key)).json"
  }
}

/// A saved file that a launch needs on the main thread, read and decoded ahead
/// of that moment. `take` waits only for what is left of the read.
///
/// What was read belongs to its key (an account, the owner of a Hub). It is
/// handed over once, and asking for another key throws it away, so nothing of a
/// former account comes out of here. A read that found nothing hands over nil,
/// and the caller reads the file itself.
final class LaunchRead<Value>: @unchecked Sendable {
  /// Written by the read, and looked at only after waiting for it.
  private final class Box: @unchecked Sendable {
    var value: Value?
  }

  private struct Load {
    let key: String
    let work: DispatchWorkItem
    let box: Box
  }

  /// Guards `load`.
  private let lock = NSLock()
  private var load: Load?

  func start(_ key: String, read: @escaping @Sendable () -> Value?) {
    let box = Box()
    let work = DispatchWorkItem { box.value = read() }
    lock.withLock { load = Load(key: key, work: work, box: box) }
    DispatchQueue.global(qos: .userInitiated).async(execute: work)
  }

  func take(_ key: String) -> Value? {
    let taken: Load? = lock.withLock {
      defer { load = nil }
      return load
    }
    guard let taken, taken.key == key else { return nil }
    taken.work.wait()
    return taken.box.value
  }

  /// A read in flight ends in a box nobody holds.
  func drop() {
    lock.withLock { load = nil }
  }
}
