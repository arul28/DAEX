// Compile with ADEDesktopDriver's H264Encoder.swift. No screen access or input.
// One request produces one moving checkerboard frame. Waiting for the callback
// keeps a single buffer safe and includes host-side backlog in the round trip.
import CoreMedia
import CoreVideo
import Foundation

enum CaptureError: Error { case failed(String) }

let output = FileHandle.standardOutput
let ready = DispatchSemaphore(value: 0)
let width = 1280, height = 720, fps = 60
var submitted: UInt64 = 0
var index = 0
let encoder = try H264Encoder(width: width, height: height, fps: fps) { data, _, _ in
    let micros = (DispatchTime.now().uptimeNanoseconds - submitted) / 1000
    let record = "\(index) \(micros) \(data.base64EncodedString())\n"
    output.write(Data(record.utf8))
    ready.signal()
}
encoder.setRate(fps: fps, bitrateKbps: 4800)
defer { encoder.stop() }

var buffer: CVPixelBuffer?
let options = [kCVPixelBufferIOSurfacePropertiesKey: [:]] as CFDictionary
guard CVPixelBufferCreate(nil, width, height, kCVPixelFormatType_32BGRA, options, &buffer) == 0,
      let frame = buffer else { throw CaptureError.failed("Pixel buffer unavailable") }

while let request = readLine() {
    if request == "ping" {
        output.write(Data("ok\n".utf8))
        continue
    }
    guard let i = Int(request), (0..<5000).contains(i) else { break }
    index = i
    CVPixelBufferLockBaseAddress(frame, [])
    let base = CVPixelBufferGetBaseAddress(frame)!
    for y in 0..<height {
        let row = base.advanced(by: y * CVPixelBufferGetBytesPerRow(frame)).assumingMemoryBound(to: UInt32.self)
        for x in 0..<width {
            let shade = UInt32((((x / 32) ^ (y / 32)) % 2) * 96 + ((x + i * 9) % width < 120 ? 100 : 24))
            row[x] = 0xff000000 | (shade * 0x10101)
        }
    }
    CVPixelBufferUnlockBaseAddress(frame, [])
    submitted = DispatchTime.now().uptimeNanoseconds
    encoder.encode(pixelBuffer: frame, presentationTime: CMTime(value: Int64(i), timescale: Int32(fps)),
                   forceKeyframe: i % (fps * 2) == 0)
    if ready.wait(timeout: .now() + 3) == .timedOut { throw CaptureError.failed("Encoder timed out") }
}
