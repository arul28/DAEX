import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers
import Vision

/// One request at a time. A JSON header followed by exactly byteCount binary
/// bytes keeps a raw frame off disk and avoids PNG and base64 on the input path.
final class PerceptionWorker {
    private struct Header: Decodable {
        let op: String
        let byteCount: Int
        let width, height: Int?
        struct Crop: Decodable { let origW, origH, clipX, clipY, clipW, clipH: Int }
        struct Size: Decodable { let width, height, x, y, drawW, drawH: Int }
        let crop: Crop?
        let sizes: [Size]?
    }

    private let request: VNRecognizeTextRequest = {
        let request = VNRecognizeTextRequest()
        // Keep the fast recognizer across frames. The other model can stall
        // for over a minute on a cold macOS 27 host.
        request.recognitionLevel = .fast
        request.usesLanguageCorrection = false
        return request
    }()

    func run() {
        Thread.current.qualityOfService = .userInitiated
        while let line = readLine() {
            guard let header = try? JSONDecoder().decode(Header.self, from: Data(line.utf8)),
                  (0...100_000_000).contains(header.byteCount) else { return }
            autoreleasepool {
                var bytes = Data(count: header.byteCount)
                if !bytes.isEmpty {
                    let count = bytes.withUnsafeMutableBytes { fread($0.baseAddress, 1, $0.count, stdin) }
                    guard count == header.byteCount else { return }
                }
                let reply = process(header, bytes)
                guard var data = try? JSONSerialization.data(withJSONObject: reply, options: .withoutEscapingSlashes) else { return }
                data.append(10)
                FileHandle.standardOutput.write(data)
            }
        }
    }

    private func image(_ header: Header, _ bytes: Data) -> CGImage? {
        if let w = header.width, let h = header.height {
            guard w > 0, h > 0, w <= 25_000_000 / h, bytes.count == w * h * 4,
                  let provider = CGDataProvider(data: bytes as CFData) else { return nil }
            return CGImage(width: w, height: h, bitsPerComponent: 8, bitsPerPixel: 32,
                           bytesPerRow: w * 4, space: CGColorSpaceCreateDeviceRGB(),
                           bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.last.rawValue),
                           provider: provider, decode: nil, shouldInterpolate: false, intent: .defaultIntent)
        }
        guard let source = CGImageSourceCreateWithData(bytes as CFData, nil),
              let img = CGImageSourceCreateImageAtIndex(source, 0, nil),
              img.height > 0, img.width <= 25_000_000 / img.height else { return nil }
        return img
    }

    private func process(_ header: Header, _ bytes: Data) -> [String: Any] {
        if header.op == "probe" { return ["ok": true] }
        let start = CFAbsoluteTimeGetCurrent()
        guard let img = image(header, bytes) else { return ["ok": false, "reason": "invalid_image"] }
        if header.op == "ocr" {
            do {
                try VNImageRequestHandler(cgImage: img, options: [:]).perform([request])
            } catch {
                return ["ok": false, "reason": "ocr_failed"]
            }
            let w = Double(img.width), h = Double(img.height)
            let boxes = (request.results ?? []).compactMap { observation -> [String: Any]? in
                guard let top = observation.topCandidates(1).first else { return nil }
                let box = observation.boundingBox
                return ["text": top.string, "confidence": top.confidence,
                        "cx": box.midX * w, "cy": (1 - box.midY) * h,
                        "w": box.width * w, "h": box.height * h]
            }
            return ["ok": true, "imgW": img.width, "imgH": img.height, "boxes": boxes,
                    "ocrMs": (CFAbsoluteTimeGetCurrent() - start) * 1000]
        }
        return prepare(img, header) ?? ["ok": false, "reason": "invalid_image"]
    }

    private func prepare(_ image: CGImage, _ header: Header) -> [String: Any]? {
        guard let c = header.crop, let sizes = header.sizes,
              image.width == c.origW, image.height == c.origH,
              let crop = image.cropping(to: CGRect(x: c.clipX, y: c.clipY, width: c.clipW, height: c.clipH))
        else { return nil }
        for size in sizes {
            let width = size.width, height = size.height
            guard (280...1568).contains(width), (280...1568).contains(height) else { return nil }
            guard let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8,
                                          bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
                                          bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { return nil }
            let rect = CGRect(x: 0, y: 0, width: width, height: height)
            context.setFillColor(gray: 1, alpha: 1)
            context.fill(rect)
            // CGContext draws from the bottom left. Plans use top-left pixels.
            context.draw(crop, in: CGRect(x: size.x, y: height - size.y - size.drawH,
                                          width: size.drawW, height: size.drawH))
            let data = NSMutableData()
            guard let output = context.makeImage(),
                  let dest = CGImageDestinationCreateWithData(data, UTType.jpeg.identifier as CFString, 1, nil)
            else { return nil }
            CGImageDestinationAddImage(dest, output, [kCGImageDestinationLossyCompressionQuality: 0.82] as CFDictionary)
            guard CGImageDestinationFinalize(dest) else { return nil }
            if data.length < 512_000 {
                return ["ok": true, "jpeg": data.base64EncodedString()]
            }
        }
        return nil
    }
}
