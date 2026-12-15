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
        let centerX, centerY: Double?
        let targetW, targetH, maxSide: Int?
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
        let w = min(image.width, header.targetW ?? image.width)
        let h = min(image.height, header.targetH ?? image.height)
        guard w > 0, h > 0 else { return nil }
        let x = Int(min(Double(image.width - w), max(0, (header.centerX ?? 0) - Double(w) / 2)).rounded())
        let y = Int(min(Double(image.height - h), max(0, (header.centerY ?? 0) - Double(h) / 2)).rounded())
        guard let crop = image.cropping(to: CGRect(x: x, y: y, width: w, height: h)) else { return nil }

        // Keep q82 even on high-entropy frames. Only the JPEG dimensions
        // change on retry, never the source rectangle used for mapping.
        let long = max(w, h), short = min(w, h)
        var edge = min(header.maxSide ?? 1568, max(long, Int(ceil(280 * Double(long) / Double(short)))))
        while edge >= 280 {
            let width = max(280, Int((Double(w * edge) / Double(long)).rounded()))
            let height = max(280, Int((Double(h * edge) / Double(long)).rounded()))
            guard let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8,
                                          bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
                                          bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { return nil }
            let rect = CGRect(x: 0, y: 0, width: width, height: height)
            context.setFillColor(gray: 1, alpha: 1)
            context.fill(rect)
            context.draw(crop, in: rect)
            let data = NSMutableData()
            guard let output = context.makeImage(),
                  let dest = CGImageDestinationCreateWithData(data, UTType.jpeg.identifier as CFString, 1, nil)
            else { return nil }
            CGImageDestinationAddImage(dest, output, [kCGImageDestinationLossyCompressionQuality: 0.82] as CFDictionary)
            guard CGImageDestinationFinalize(dest) else { return nil }
            if data.length < 512_000 {
                return ["ok": true, "jpeg": data.base64EncodedString(), "width": width, "height": height,
                        "origW": image.width, "origH": image.height, "clipX": x, "clipY": y, "clipW": w, "clipH": h]
            }
            if edge == 280 { break }
            edge = max(280, edge * 3 / 4)
        }
        return nil
    }
}
