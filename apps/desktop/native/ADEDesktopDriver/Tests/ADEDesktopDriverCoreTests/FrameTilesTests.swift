import XCTest
@testable import ADEDesktopDriverCore

final class FrameTilesTests: XCTestCase {
    private func hashes(_ pixels: [UInt8], width: Int, height: Int, bytesPerRow: Int? = nil,
                        grid: inout FrameTileGrid, dirty: [TileRect]? = nil) -> Int {
        pixels.withUnsafeBytes { raw in
            grid.update(base: raw.baseAddress!, bytesPerRow: bytesPerRow ?? width * 4,
                        width: width, height: height, dirty: dirty)
        }
    }

    /// The hash the TypeScript ring and the Windows driver pin too.
    func testSharesTheCrossDriverHash() {
        var grid = FrameTileGrid()
        XCTAssertEqual(hashes([1, 2, 3, 255, 4, 5, 6, 0], width: 2, height: 1, grid: &grid), 1)
        XCTAssertEqual(grid.hashes, [0x651a_a218])
    }

    func testACaretFlipsOnlyItsEdgeTileAndPaddingIsIgnored() {
        let width = 130, height = 70, stride = 132 * 4
        var pixels = [UInt8](repeating: 200, count: stride * height)
        var grid = FrameTileGrid()
        XCTAssertEqual(hashes(pixels, width: width, height: height, bytesPerRow: stride, grid: &grid), 6)
        let before = grid.hashes
        pixels[69 * stride + 129 * 4] = 0
        pixels[0 * stride + 131 * 4] = 0 // row padding past the width
        XCTAssertEqual(hashes(pixels, width: width, height: height, bytesPerRow: stride, grid: &grid), 1)
        XCTAssertEqual(zip(before, grid.hashes).map { $0 != $1 }, [false, false, false, false, false, true])
    }

    func testDirtyRectanglesLimitWhatIsRehashed() {
        let width = 130, height = 70
        var pixels = [UInt8](repeating: 9, count: width * height * 4)
        var grid = FrameTileGrid()
        _ = hashes(pixels, width: width, height: height, grid: &grid)
        pixels[(10 * width + 10) * 4] = 1 // tile 0, outside the rectangle
        pixels[(10 * width + 70) * 4] = 1 // tile 1, inside
        XCTAssertEqual(hashes(pixels, width: width, height: height, grid: &grid,
                              dirty: [TileRect(x: 64, y: 0, width: 1, height: 1)]), 1)
        XCTAssertEqual(hashes(pixels, width: width, height: height, grid: &grid), 1)
        XCTAssertEqual(grid.base64().count, ((6 * 4 + 2) / 3) * 4)
    }

    func testDirtyHintsCoverPointsAndPixelsAndCollapsePastTheLimit() {
        let hint = FrameDirtyRects.hint([TileRect(x: 100, y: 50, width: 10, height: 10)], scale: 2)
        XCTAssertEqual(hint.count, 2)
        XCTAssertEqual(hint[1], TileRect(x: 200, y: 100, width: 21, height: 21))
        var pending: [TileRect] = []
        for i in 0..<(FrameDirtyRects.limit + 1) {
            FrameDirtyRects.accumulate(&pending, [TileRect(x: i, y: i, width: 2, height: 2)])
        }
        XCTAssertEqual(pending, [TileRect(x: 0, y: 0, width: FrameDirtyRects.limit + 2, height: FrameDirtyRects.limit + 2)])
    }
}
