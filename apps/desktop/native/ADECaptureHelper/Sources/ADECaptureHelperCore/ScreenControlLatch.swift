import Darwin
import Foundation

/// The brake's word to the process that posts input, in shared memory.
///
/// One aligned 64-bit integer in a private file that DAEX makes for the
/// session: the highest epoch a person stopped. The brake writes it inside the
/// event callback, and the posting process reads it before every event, so a
/// stop does not wait for a pipe, or for DAEX itself.
///
/// `ADENotchHelperCore/ScreenControlGate.swift` reads the same eight bytes.
public final class ScreenControlLatchWriter {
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

    /// Never lowers the value: a late stop of an old epoch cannot undo a newer one.
    public func trip(epoch: UInt64) {
        let next = Int64(clamping: epoch)
        while true {
            let current = OSAtomicAdd64Barrier(0, word)
            if current >= next || OSAtomicCompareAndSwap64Barrier(current, next, word) { return }
        }
    }
}
