import Darwin
import Foundation

/// The brake's shared word, read side. `ADECaptureHelperCore/ScreenControlLatch.swift`
/// writes it inside its event callback.
public final class ScreenControlLatchReader {
    private let word: UnsafeMutablePointer<Int64>

    public init?(path: String) {
        let fd = open(path, O_RDWR | O_NOFOLLOW)
        guard fd >= 0 else { return nil }
        defer { close(fd) }
        var info = stat()
        guard fstat(fd, &info) == 0, info.st_uid == getuid(), info.st_size >= 8,
              let map = mmap(nil, 8, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0), map != MAP_FAILED
        else { return nil }
        word = map.bindMemory(to: Int64.self, capacity: 1)
    }

    deinit { munmap(word, 8) }

    /// The highest epoch a person has stopped.
    public var stoppedEpoch: UInt64 { UInt64(max(0, OSAtomicAdd64Barrier(0, word))) }
}

/// The only way input reaches the screen. Every post runs inside the gate's
/// lock and names the epoch it was planned in, so once the gate closes, or the
/// brake stops that epoch, nothing planned before can land.
public final class ScreenControlGate: @unchecked Sendable {
    private let lock = NSLock()
    private var openEpoch: UInt64?
    /// True when a person stopped this epoch, or when no brake watches it.
    private let stopped: @Sendable (UInt64) -> Bool

    public init(stopped: @escaping @Sendable (UInt64) -> Bool) {
        self.stopped = stopped
    }

    /// False when the epoch was already stopped on its way here.
    @discardableResult
    public func open(epoch: UInt64) -> Bool {
        lock.withLock {
            openEpoch = stopped(epoch) ? nil : epoch
            return openEpoch != nil
        }
    }

    public func close() {
        lock.withLock { openEpoch = nil }
    }

    public var isOpen: Bool { lock.withLock { openEpoch != nil } }

    /// The open epoch if the brake has just stopped it; closes the gate.
    public func takeStop() -> UInt64? {
        lock.withLock {
            guard let epoch = openEpoch, stopped(epoch) else { return nil }
            openEpoch = nil
            return epoch
        }
    }

    /// Admit one synchronous call to another app. Its reply must not hold
    /// the stop lock. Every subsequent call needs a new admission.
    public func begin(epoch: UInt64) -> Bool {
        lock.withLock { openEpoch == epoch && !stopped(epoch) }
    }

    /// Runs `body` only while `epoch` is open and nobody stopped it. `body`
    /// posts one complete gesture (press and release), never half of one.
    public func post(epoch: UInt64, _ body: () -> Void) -> Bool {
        lock.withLock {
            guard openEpoch == epoch, !stopped(epoch) else { return false }
            body()
            return true
        }
    }
}
