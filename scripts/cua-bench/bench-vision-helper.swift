import CoreGraphics
import CoreText
import Foundation
import ImageIO
import UniformTypeIdentifiers
import Vision

struct MarkBox: Decodable {
    let ref: Int
    let x: Double   // center X normalized 0..1000
    let y: Double   // center Y normalized 0..1000
    let w: Double?  // width normalized 0..1000
    let h: Double?  // height normalized 0..1000
}

struct CropBox: Decodable {
    let x0: Double  // normalized 0..1000
    let y0: Double
    let x1: Double
    let y1: Double
}

struct Req: Decodable {
    let id: String
    let op: String
    let path: String?
    let maxWidth: Int?
    let quality: Double?
    let beforePath: String?
    let afterPath: String?
    let beforeBase64: String?
    let marks: [MarkBox]?
    let crop: CropBox?
}

let ocrRequest: VNRecognizeTextRequest = {
    let r = VNRecognizeTextRequest()
    r.recognitionLevel = .fast
    r.usesLanguageCorrection = false
    return r
}()

let badgeFont: CTFont = CTFontCreateWithName("Helvetica-Bold" as CFString, 11.0, nil)

func loadCGImage(path: String) -> CGImage? {
    guard let data = try? Data(contentsOf: URL(fileURLWithPath: path)),
          let src = CGImageSourceCreateWithData(data as CFData, nil) else { return nil }
    return CGImageSourceCreateImageAtIndex(src, 0, nil)
}

func loadCGImage(base64: String) -> CGImage? {
    guard let data = Data(base64Encoded: base64),
          let src = CGImageSourceCreateWithData(data as CFData, nil) else { return nil }
    return CGImageSourceCreateImageAtIndex(src, 0, nil)
}

func renderRGBA(_ img: CGImage, width: Int, height: Int) -> [UInt8]? {
    var buf = [UInt8](repeating: 0, count: width * height * 4)
    let cs = CGColorSpaceCreateDeviceRGB()
    let info = CGImageAlphaInfo.premultipliedLast.rawValue
    guard let ctx = CGContext(
        data: &buf,
        width: width,
        height: height,
        bitsPerComponent: 8,
        bytesPerRow: width * 4,
        space: cs,
        bitmapInfo: info
    ) else {
        return nil
    }
    ctx.interpolationQuality = .medium
    ctx.draw(img, in: CGRect(x: 0, y: 0, width: width, height: height))
    return buf
}

func cropImage(_ img: CGImage, crop: CropBox) -> CGImage {
    let iw = Double(img.width), ih = Double(img.height)
    let rx0 = max(0.0, min(1.0, min(crop.x0, crop.x1) / 1000.0))
    let ry0 = max(0.0, min(1.0, min(crop.y0, crop.y1) / 1000.0))
    let rx1 = max(0.0, min(1.0, max(crop.x0, crop.x1) / 1000.0))
    let ry1 = max(0.0, min(1.0, max(crop.y0, crop.y1) / 1000.0))
    let cw = max(32, Int(((rx1 - rx0) * iw).rounded()))
    let ch = max(32, Int(((ry1 - ry0) * ih).rounded()))
    let cx = max(0, min(img.width - cw, Int((rx0 * iw).rounded())))
    let cy = max(0, min(img.height - ch, Int((ry0 * ih).rounded())))
    return img.cropping(to: CGRect(x: cx, y: cy, width: cw, height: ch)) ?? img
}

func resizeAndAnnotate(_ img: CGImage, maxWidth: Int, marks: [MarkBox]?) -> CGImage {
    let targetW = (maxWidth > 0 && img.width > maxWidth) ? maxWidth : img.width
    let targetH = (targetW != img.width)
        ? max(1, Int((Double(img.height) * Double(targetW) / Double(img.width)).rounded()))
        : img.height
    let hasMarks = !(marks?.isEmpty ?? true)
    if targetW == img.width && !hasMarks { return img }

    let cs = CGColorSpaceCreateDeviceRGB()
    let info = CGImageAlphaInfo.premultipliedLast.rawValue
    guard let ctx = CGContext(
        data: nil,
        width: targetW,
        height: targetH,
        bitsPerComponent: 8,
        bytesPerRow: targetW * 4,
        space: cs,
        bitmapInfo: info
    ) else {
        return img
    }
    ctx.interpolationQuality = .high
    ctx.draw(img, in: CGRect(x: 0, y: 0, width: targetW, height: targetH))

    if let marks = marks, !marks.isEmpty {
        let tw = Double(targetW)
        let th = Double(targetH)
        var placedBadges: [CGRect] = []
        let white = CGColor(red: 1, green: 1, blue: 1, alpha: 1)
        let badgeBg = CGColor(red: 0.05, green: 0.08, blue: 0.14, alpha: 0.88)
        let accent = CGColor(red: 0.10, green: 0.82, blue: 0.96, alpha: 0.92)
        let boxStroke = CGColor(red: 0.10, green: 0.82, blue: 0.96, alpha: 0.58)

        for m in marks.prefix(64) {
            let cx = (m.x / 1000.0) * tw
            let cyTop = (m.y / 1000.0) * th
            let bw = max(14.0, ((m.w ?? 20.0) / 1000.0) * tw)
            let bh = max(14.0, ((m.h ?? 20.0) / 1000.0) * th)
            // CoreGraphics origin is bottom-left!
            let cgY = th - cyTop
            let boxRect = CGRect(x: cx - bw / 2.0, y: cgY - bh / 2.0, width: bw, height: bh)
            ctx.setStrokeColor(boxStroke)
            ctx.setLineWidth(1.25)
            ctx.stroke(boxRect)

            let labelStr = "\(m.ref)"
            let pillW = max(16.0, Double(labelStr.count) * 7.2 + 6.0)
            let pillH = 14.0
            // Place badge just at top-left corner of the control, clamping inside canvas & dodging collisions
            let candidates = [
                CGPoint(x: max(1, min(tw - pillW - 1, boxRect.minX)), y: max(1, min(th - pillH - 1, boxRect.maxY - pillH + 3))),
                CGPoint(x: max(1, min(tw - pillW - 1, boxRect.maxX - pillW)), y: max(1, min(th - pillH - 1, boxRect.maxY - pillH + 3))),
                CGPoint(x: max(1, min(tw - pillW - 1, boxRect.minX)), y: max(1, min(th - pillH - 1, boxRect.minY - pillH))),
            ]
            var badgeRect = CGRect(origin: candidates[0], size: CGSize(width: pillW, height: pillH))
            for pt in candidates {
                let r = CGRect(origin: pt, size: CGSize(width: pillW, height: pillH))
                if !placedBadges.contains(where: { $0.intersects(r) }) {
                    badgeRect = r
                    break
                }
            }
            placedBadges.append(badgeRect)

            ctx.setFillColor(badgeBg)
            ctx.fill(badgeRect)
            ctx.setStrokeColor(accent)
            ctx.setLineWidth(1.0)
            ctx.stroke(badgeRect)

            let attrs: [CFString: Any] = [
                kCTFontAttributeName: badgeFont,
                kCTForegroundColorAttributeName: white,
            ]
            let attrStr = CFAttributedStringCreate(nil, labelStr as CFString, attrs as CFDictionary)!
            let line = CTLineCreateWithAttributedString(attrStr)
            let textBounds = CTLineGetBoundsWithOptions(line, [])
            let tx = badgeRect.minX + (badgeRect.width - textBounds.width) / 2.0
            let ty = badgeRect.minY + 2.5
            ctx.textMatrix = .identity
            ctx.textPosition = CGPoint(x: tx, y: ty)
            CTLineDraw(line, ctx)
        }
    }
    return ctx.makeImage() ?? img
}

func encodeJPEG(_ img: CGImage, quality: Double) -> Data? {
    let data = NSMutableData()
    guard let dest = CGImageDestinationCreateWithData(data, UTType.jpeg.identifier as CFString, 1, nil) else { return nil }
    let opts: [CFString: Any] = [kCGImageDestinationLossyCompressionQuality: max(0.2, min(0.95, quality))]
    CGImageDestinationAddImage(dest, img, opts as CFDictionary)
    guard CGImageDestinationFinalize(dest) else { return nil }
    return data as Data
}

func handle(_ req: Req) -> [String: Any] {
    switch req.op {
    case "ping":
        return ["id": req.id, "ok": true]
    case "ocr":
        let t0 = CFAbsoluteTimeGetCurrent()
        guard let p = req.path, let img = loadCGImage(path: p) else {
            return ["id": req.id, "ok": false, "available": true, "reason": "invalid_image"]
        }
        do {
            try VNImageRequestHandler(cgImage: img, options: [:]).perform([ocrRequest])
        } catch {
            return ["id": req.id, "ok": false, "available": true, "reason": "ocr_failed"]
        }
        let w = Double(img.width), h = Double(img.height)
        let boxes: [[String: Any]] = (ocrRequest.results ?? []).compactMap { obs in
            guard let top = obs.topCandidates(1).first else { return nil }
            let b = obs.boundingBox
            return [
                "text": top.string,
                "confidence": top.confidence,
                "cx": b.midX * w,
                "cy": (1.0 - b.midY) * h,
                "w": b.width * w,
                "h": b.height * h,
            ]
        }
        return [
            "id": req.id,
            "ok": true,
            "available": true,
            "imgW": img.width,
            "imgH": img.height,
            "ocrMs": (CFAbsoluteTimeGetCurrent() - t0) * 1000.0,
            "boxes": boxes,
        ]
    case "jpeg":
        guard let p = req.path, let raw = loadCGImage(path: p) else {
            return ["id": req.id, "ok": false, "reason": "invalid_image"]
        }
        let base = req.crop.map { cropImage(raw, crop: $0) } ?? raw
        let scaled = resizeAndAnnotate(base, maxWidth: req.maxWidth ?? 1280, marks: req.marks)
        guard let jpg = encodeJPEG(scaled, quality: req.quality ?? 0.72) else {
            return ["id": req.id, "ok": false, "reason": "encode_failed"]
        }
        return [
            "id": req.id,
            "ok": true,
            "mimeType": "image/jpeg",
            "width": scaled.width,
            "height": scaled.height,
            "base64": jpg.base64EncodedString(),
        ]
    case "diff":
        let imgA: CGImage? = {
            if let b64 = req.beforeBase64, !b64.isEmpty { return loadCGImage(base64: b64) }
            if let p = req.beforePath { return loadCGImage(path: p) }
            return nil
        }()
        let imgB: CGImage? = req.afterPath.flatMap { loadCGImage(path: $0) }
        guard let a = imgA, let b = imgB else {
            return ["id": req.id, "ok": true, "differ": true]
        }
        if abs(a.width - b.width) > 4 || abs(a.height - b.height) > 4 {
            return ["id": req.id, "ok": true, "differ": true]
        }
        guard let bufA = renderRGBA(a, width: 320, height: 180),
              let bufB = renderRGBA(b, width: 320, height: 180) else {
            return ["id": req.id, "ok": true, "differ": true]
        }
        var changed = 0
        var i = 0
        while i < bufA.count {
            let d = abs(Int(bufA[i]) - Int(bufB[i]))
                + abs(Int(bufA[i + 1]) - Int(bufB[i + 1]))
                + abs(Int(bufA[i + 2]) - Int(bufB[i + 2]))
            if d > 30 {
                changed += 1
                if changed >= 5 {
                    return ["id": req.id, "ok": true, "differ": true, "changedPixels": changed]
                }
            }
            i += 4
        }
        return ["id": req.id, "ok": true, "differ": false, "changedPixels": changed]
    default:
        return ["id": req.id, "ok": false, "reason": "unknown_op"]
    }
}

while let line = readLine() {
    autoreleasepool {
        guard let data = line.data(using: .utf8),
              let req = try? JSONDecoder().decode(Req.self, from: data) else { return }
        let reply = handle(req)
        if var out = try? JSONSerialization.data(withJSONObject: reply, options: .withoutEscapingSlashes) {
            out.append(10)
            FileHandle.standardOutput.write(out)
        }
    }
}
