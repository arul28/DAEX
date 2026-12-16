import Combine
import Foundation

/// `machineDesktop.capabilities` → `private.sendFile`. Absent when the computer
/// takes no file from this phone.
struct MachineDesktopFileLimits: Decodable, Equatable {
  let maxBytes: Int
  let folder: String
}

/// Where a file goes, and whether it may. It exists only while this phone
/// controls a private desktop that takes files.
@MainActor
struct MachineDesktopFileRoute {
  let limits: MachineDesktopFileLimits
  /// The lease token that input uses too.
  let controllerId: String
  /// One `machineDesktop.*` call for the session. Never queued, never repeated.
  let call: (_ operation: String, _ args: [String: Any]) async throws -> Any
  /// This phone still has the same control as when the route was made.
  let stillAllowed: () -> Bool
}

/// The one file the person picked. Only its name and size are read until they
/// agree to send it.
struct MachineDesktopPickedFile: Equatable {
  let url: URL
  let name: String
  /// Some file providers report no size.
  let size: Int?

  init(url: URL, name: String, size: Int?) {
    self.url = url
    self.name = name
    self.size = size
  }

  init(picked url: URL) throws {
    let scoped = url.startAccessingSecurityScopedResource()
    defer { if scoped { url.stopAccessingSecurityScopedResource() } }
    let values = try url.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey])
    guard values.isRegularFile != false else { throw MachineDesktopFileError("Choose one file, not a folder.") }
    self.init(url: url, name: url.lastPathComponent, size: values.fileSize)
  }

  /// The bytes, in memory only, and never more than one past the limit. The
  /// coordinated read also downloads a file that is still in iCloud.
  func contents(maxBytes: Int) async throws -> Data {
    let coordinator = NSFileCoordinator()
    let url = url
    return try await withTaskCancellationHandler {
      try await Task.detached(priority: .userInitiated) {
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        var refused: NSError?
        var read: Result<Data, Error>?
        coordinator.coordinate(readingItemAt: url, options: [], error: &refused) { readable in
          read = Result {
            let handle = try FileHandle(forReadingFrom: readable)
            defer { try? handle.close() }
            return try handle.read(upToCount: maxBytes + 1) ?? Data()
          }
        }
        guard let read else { throw refused ?? CocoaError(.fileReadUnknown) }
        return try read.get()
      }.value
    } onCancel: {
      coordinator.cancel()
    }
  }

  func check(_ bytes: Int, limits: MachineDesktopFileLimits) throws {
    if bytes < 1 { throw MachineDesktopFileError("“\(name)” is empty.") }
    if bytes > limits.maxBytes {
      let most = ByteCountFormatter.string(fromByteCount: Int64(limits.maxBytes), countStyle: .memory)
      throw MachineDesktopFileError("“\(name)” is too large. A file can be at most \(most).")
    }
  }
}

struct MachineDesktopFileError: LocalizedError {
  let errorDescription: String?
  init(_ message: String) { errorDescription = message }
}

/// One file from this phone to the computer whose private desktop it controls.
///
/// A send starts only from a tap, a pick and a yes. It ends with control, with
/// the viewer and on any error. It never resumes and never tries again by
/// itself, and the file's bytes live only in memory while it runs.
@MainActor
final class MachineDesktopFileSend: ObservableObject {
  enum Status: Equatable {
    case sending(name: String, fraction: Double)
    /// Every byte is out, and the computer has not answered yet.
    case saving(name: String)
    case saved(name: String, path: String)
    case failed(String)
  }

  /// One confirmed file. Work for any other transfer than `current` is stale.
  private final class Transfer {
    let file: MachineDesktopPickedFile
    let route: MachineDesktopFileRoute
    var id: String?
    /// The last chunk went out, so the computer may have the file.
    var mayBeSaved = false
    var task: Task<Void, Never>?

    init(file: MachineDesktopPickedFile, route: MachineDesktopFileRoute) {
      self.file = file
      self.route = route
    }
  }

  @Published var picking = false
  /// The picked file that waits for the person's yes.
  @Published var candidate: MachineDesktopPickedFile?
  @Published private(set) var status: Status?
  @Published private var current: Transfer?

  var isSending: Bool { current != nil }

  #if DEBUG
  /// A fixture's file. It stands in for the picker, and nothing is sent.
  private var sample: MachineDesktopPickedFile?

  convenience init(sample: MachineDesktopPickedFile, status: Status? = nil) {
    self.init()
    self.sample = sample
    self.status = status
  }
  #endif

  // MARK: The person's steps

  func pick() {
    guard current == nil else { return }
    status = nil
    #if DEBUG
    if let sample {
      candidate = sample
      return
    }
    #endif
    picking = true
  }

  /// The picker's answer. It asks; it does not send.
  func choose(_ result: Result<[URL], Error>, route: MachineDesktopFileRoute?) {
    guard current == nil else { return }
    do {
      guard let url = try result.get().first else { return }
      guard let route else { throw Self.needsControl }
      let file = try MachineDesktopPickedFile(picked: url)
      if let size = file.size { try file.check(size, limits: route.limits) }
      candidate = file
    } catch let error as MachineDesktopFileError {
      status = .failed(error.localizedDescription)
    } catch {
      status = .failed("\(Brand.name) could not open that file. Choose it again.")
    }
  }

  func confirm(_ file: MachineDesktopPickedFile, route: MachineDesktopFileRoute?) {
    candidate = nil
    #if DEBUG
    guard sample == nil else { return }
    #endif
    guard current == nil else { return }
    guard let route, route.stillAllowed() else {
      status = .failed(Self.needsControl.localizedDescription)
      return
    }
    let transfer = Transfer(file: file, route: route)
    current = transfer
    status = .sending(name: file.name, fraction: 0)
    transfer.task = Task { await run(transfer) }
  }

  func cancel() {
    // After the last chunk the computer saves the file, so there is nothing to stop.
    guard let transfer = current, !transfer.mayBeSaved else { return }
    end(transfer)
    status = nil
  }

  func dismissStatus() {
    if current == nil { status = nil }
  }

  /// Control or the viewer is gone. Ends whatever step is open, and reports
  /// whether one was.
  @discardableResult
  func controlEnded() -> Bool {
    guard picking || candidate != nil || current != nil else { return false }
    picking = false
    candidate = nil
    if let transfer = current {
      end(transfer)
      status = .failed(transfer.mayBeSaved ? Self.unsure(transfer)
        : "Control ended, so “\(transfer.file.name)” was not sent.")
    } else {
      status = .failed("Control ended, so no file was sent.")
    }
    return true
  }

  // MARK: The transfer

  private func run(_ transfer: Transfer) async {
    do {
      let saved = try await send(transfer)
      guard current === transfer else { return }
      current = nil
      status = .saved(name: saved.name, path: saved.path)
    } catch {
      guard current === transfer else { return }
      let answer = Self.ownWords(error)
      if !transfer.route.stillAllowed(), answer == nil || !transfer.mayBeSaved {
        controlEnded()
        return
      }
      end(transfer)
      status = .failed(answer ?? (transfer.mayBeSaved ? Self.unsure(transfer)
        : "The connection was interrupted, so “\(transfer.file.name)” was not sent."))
    }
  }

  private func send(_ transfer: Transfer) async throws -> (name: String, path: String) {
    let file = transfer.file
    let route = transfer.route
    let data: Data
    do {
      data = try await file.contents(maxBytes: route.limits.maxBytes)
    } catch {
      throw MachineDesktopFileError("\(Brand.name) could not read “\(file.name)”. Choose it again.")
    }
    try file.check(data.count, limits: route.limits)
    // The person agreed to the file as it was shown.
    if let size = file.size, size != data.count {
      throw MachineDesktopFileError("“\(file.name)” changed after you chose it. Choose it again.")
    }
    try proceed(transfer)

    let begun = try await route.call("fileBegin", [
      "controllerId": route.controllerId, "name": file.name, "size": data.count,
    ]) as? [String: Any]
    guard let id = begun?["transferId"] as? String, let step = begun?["chunkBytes"] as? Int, step > 0 else {
      throw CocoaError(.coderReadCorrupt)
    }
    transfer.id = id
    // A cancel during `fileBegin` had no id to give the computer.
    if current !== transfer { drop(transfer) }

    var offset = 0
    while true {
      // One chunk at a time, and input that waits on the main actor goes first.
      await Task.yield()
      try proceed(transfer)
      let end = min(offset + step, data.count)
      let last = end == data.count
      if last {
        transfer.mayBeSaved = true
        status = .saving(name: file.name)
      }
      let answer = try await route.call("fileChunk", [
        "controllerId": route.controllerId, "transferId": id, "offset": offset,
        "data": data.subdata(in: offset..<end).base64EncodedString(),
      ]) as? [String: Any]
      guard answer?["received"] as? Int == end else { throw CocoaError(.coderReadCorrupt) }
      if last {
        guard let saved = answer?["saved"] as? [String: Any],
              let name = saved["name"] as? String, let path = saved["path"] as? String else {
          throw CocoaError(.coderReadCorrupt)
        }
        return (name, path)
      }
      offset = end
      try proceed(transfer)
      status = .sending(name: file.name, fraction: Double(offset) / Double(data.count))
    }
  }

  private func proceed(_ transfer: Transfer) throws {
    guard current === transfer, transfer.route.stillAllowed() else { throw CancellationError() }
  }

  private func end(_ transfer: Transfer) {
    if current === transfer { current = nil }
    transfer.task?.cancel()
    drop(transfer)
  }

  /// Frees the computer's copy at once. When control is gone the computer
  /// already dropped it, and it drops a quiet one by itself.
  private func drop(_ transfer: Transfer) {
    guard let id = transfer.id, !transfer.mayBeSaved, transfer.route.stillAllowed() else { return }
    let route = transfer.route
    Task { _ = try? await route.call("fileCancel", ["controllerId": route.controllerId, "transferId": id]) }
  }

  // MARK: Words

  private static let needsControl = MachineDesktopFileError("Take control of the desktop, then send the file.")

  private static func unsure(_ transfer: Transfer) -> String {
    "“\(transfer.file.name)” may be saved. Check \(transfer.route.limits.folder) on the computer before you send it again."
  }

  /// The computer's answer or this file's own message. Nil for a transport
  /// failure, which says nothing about what the computer did.
  private static func ownWords(_ error: Error) -> String? {
    if error is MachineDesktopFileError { return error.localizedDescription }
    let error = error as NSError
    // `unwrapSyncCommandResponse` gives a refused command this code.
    guard error.domain == "ADE", error.code == 17 else { return nil }
    return error.localizedDescription
  }
}
