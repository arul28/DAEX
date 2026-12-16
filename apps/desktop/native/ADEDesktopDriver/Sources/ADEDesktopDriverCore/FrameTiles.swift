import Foundation

/// A rectangle in frame pixels, top-left origin.
public struct TileRect: Equatable, Sendable {
    public var x: Int
    public var y: Int
    public var width: Int
    public var height: Int

    public init(x: Int, y: Int, width: Int, height: Int) {
        self.x = x
        self.y = y
        self.width = width
        self.height = height
    }
}

/// 64×64 tile hashes for the always-on frame ring (`frame.sample`).
///
/// The hash is the one every DAEX driver and the TypeScript ring share: 32-bit
/// FNV-1a over each pixel word with the alpha byte masked off, row by row
/// inside the tile (`frameRing.test.ts` and the Windows driver's
/// `tests/frameTiles.cpp` pin the same value). Exact, so a one-pixel caret
/// flips its tile. Given ScreenCaptureKit's dirty rectangles, only the tiles
/// they touch are rehashed.
public struct FrameTileGrid: Equatable, Sendable {
    public static let tileSize = 64

    public private(set) var width = 0
    public private(set) var height = 0
    public private(set) var cols = 0
    public private(set) var rows = 0
    public private(set) var hashes: [UInt32] = []

    public init() {}

    public var isEmpty: Bool { hashes.isEmpty }

    /// One tile of a 32-bit-per-pixel, top-down frame.
    public static func hashTile(
        base: UnsafeRawPointer,
        bytesPerRow: Int,
        width: Int,
        height: Int,
        col: Int,
        row: Int
    ) -> UInt32 {
        var hash: UInt32 = 0x811c_9dc5
        let x0 = col * tileSize
        let x1 = min(width, x0 + tileSize)
        let y0 = row * tileSize
        let y1 = min(height, y0 + tileSize)
        guard x1 > x0, y1 > y0 else { return hash }
        for y in y0..<y1 {
            let line = base.advanced(by: y * bytesPerRow + x0 * 4)
            for x in 0..<(x1 - x0) {
                let pixel = line.loadUnaligned(fromByteOffset: x * 4, as: UInt32.self)
                hash = (hash ^ (UInt32(littleEndian: pixel) & 0x00ff_ffff)) &* 0x0100_0193
            }
        }
        return hash
    }

    /// Rehashes a frame. With `dirty`, only the tiles those rectangles touch;
    /// without it, or when the size changed, every tile. Returns how many
    /// tiles changed (every tile on a resize or the first frame).
    @discardableResult
    public mutating func update(
        base: UnsafeRawPointer,
        bytesPerRow: Int,
        width frameWidth: Int,
        height frameHeight: Int,
        dirty: [TileRect]?
    ) -> Int {
        guard frameWidth > 0, frameHeight > 0, bytesPerRow >= frameWidth * 4 else { return 0 }
        let size = Self.tileSize
        let nextCols = (frameWidth + size - 1) / size
        let nextRows = (frameHeight + size - 1) / size
        if frameWidth != width || frameHeight != height || hashes.isEmpty {
            width = frameWidth
            height = frameHeight
            cols = nextCols
            rows = nextRows
            hashes = [UInt32](repeating: 0, count: cols * rows)
            for row in 0..<rows {
                for col in 0..<cols {
                    hashes[row * cols + col] = Self.hashTile(
                        base: base, bytesPerRow: bytesPerRow, width: width, height: height, col: col, row: row
                    )
                }
            }
            return cols * rows
        }
        var touched: [Bool]?
        if let dirty {
            var marks = [Bool](repeating: false, count: hashes.count)
            for rect in dirty where rect.width > 0 && rect.height > 0 {
                let c0 = max(0, rect.x / size)
                let r0 = max(0, rect.y / size)
                let c1 = min(cols, (rect.x + rect.width + size - 1) / size)
                let r1 = min(rows, (rect.y + rect.height + size - 1) / size)
                guard c1 > c0, r1 > r0 else { continue }
                for row in r0..<r1 {
                    for col in c0..<c1 { marks[row * cols + col] = true }
                }
            }
            touched = marks
        }
        var changed = 0
        for row in 0..<rows {
            for col in 0..<cols {
                let index = row * cols + col
                if let touched, !touched[index] { continue }
                let hash = Self.hashTile(
                    base: base, bytesPerRow: bytesPerRow, width: width, height: height, col: col, row: row
                )
                if hash != hashes[index] {
                    hashes[index] = hash
                    changed += 1
                }
            }
        }
        return changed
    }

    /// Little-endian uint32 hashes, base64: the `tiles` field of `frame.sample`.
    public func base64() -> String {
        var bytes = [UInt8]()
        bytes.reserveCapacity(hashes.count * 4)
        for hash in hashes {
            bytes.append(UInt8(truncatingIfNeeded: hash))
            bytes.append(UInt8(truncatingIfNeeded: hash >> 8))
            bytes.append(UInt8(truncatingIfNeeded: hash >> 16))
            bytes.append(UInt8(truncatingIfNeeded: hash >> 24))
        }
        return Data(bytes).base64EncodedString()
    }
}

/// The dirty rectangles a frame-ring sample rehashes, in buffer pixels.
///
/// ScreenCaptureKit's `dirtyRects` are taken in both readings, as pixels and
/// as points scaled by `scale`, so a Retina display can never hide a change
/// behind a coordinate-space mismatch; the cost is a few more tiles hashed.
/// Too many rectangles collapse to their bounding box.
public enum FrameDirtyRects {
    public static let limit = 64

    public static func hint(_ rects: [TileRect], scale: Double) -> [TileRect] {
        var out = rects
        if scale > 1.01 {
            out += rects.map {
                TileRect(
                    x: Int((Double($0.x) * scale).rounded(.down)),
                    y: Int((Double($0.y) * scale).rounded(.down)),
                    width: Int((Double($0.width) * scale).rounded(.up)) + 1,
                    height: Int((Double($0.height) * scale).rounded(.up)) + 1
                )
            }
        }
        return out
    }

    /// Appends one frame's rectangles to what accumulated since the last
    /// sample, collapsing to one bounding box past `limit`.
    public static func accumulate(_ pending: inout [TileRect], _ next: [TileRect]) {
        pending += next
        guard pending.count > limit else { return }
        let minX = pending.map(\.x).min() ?? 0
        let minY = pending.map(\.y).min() ?? 0
        let maxX = pending.map { $0.x + $0.width }.max() ?? 0
        let maxY = pending.map { $0.y + $0.height }.max() ?? 0
        pending = [TileRect(x: minX, y: minY, width: maxX - minX, height: maxY - minY)]
    }
}
