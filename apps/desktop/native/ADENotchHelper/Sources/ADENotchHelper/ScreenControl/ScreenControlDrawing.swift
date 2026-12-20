import ADENotchHelperCore
import AppKit
import QuartzCore

/// The layers the screen control draws with. No windows here: a canvas is one plain
/// layer, so `--snapshot` can draw a scene to a file without a screen.
/// Coordinates are the canvas's own, with y down.
extension ScreenControlTone {
    var color: CGColor {
        switch self {
        case .cyan: CGColor(srgbRed: 0.22, green: 0.83, blue: 0.96, alpha: 1)
        case .emerald: CGColor(srgbRed: 0.18, green: 0.85, blue: 0.58, alpha: 1)
        case .amber: CGColor(srgbRed: 1.00, green: 0.73, blue: 0.16, alpha: 1)
        case .crimson: CGColor(srgbRed: 0.98, green: 0.22, blue: 0.36, alpha: 1)
        }
    }
}

extension ScreenControlBorderState {
    var tone: ScreenControlTone? {
        switch self {
        case .off: nil
        case .watching: .cyan
        case .acting: .emerald
        case .review: .amber
        case .takeover: .crimson
        }
    }
}

enum ScreenControlInk {
    static let panel = CGColor(srgbRed: 0.05, green: 0.06, blue: 0.08, alpha: 0.92)
    static let white = CGColor(gray: 1, alpha: 1)
    static let dim = CGColor(gray: 1, alpha: 0.62)
    static var still: Bool { NSWorkspace.shared.accessibilityDisplayShouldReduceMotion }

    static func hexColor(_ hex: String?) -> CGColor? {
        guard let hex, hex.count == 7, hex.hasPrefix("#"),
              let value = UInt32(hex.dropFirst(), radix: 16)
        else { return nil }
        let r = CGFloat((value >> 16) & 0xff) / 255.0
        let g = CGFloat((value >> 8) & 0xff) / 255.0
        let b = CGFloat(value & 0xff) / 255.0
        return CGColor(srgbRed: r, green: g, blue: b, alpha: 1)
    }

    static func shape(_ path: CGPath, stroke: CGColor? = nil, width: CGFloat = 0, fill: CGColor? = nil, scale: CGFloat = 2) -> CAShapeLayer {
        let layer = CAShapeLayer()
        layer.path = path
        layer.strokeColor = stroke
        layer.fillColor = fill
        layer.lineWidth = width
        layer.lineCap = .round
        layer.lineJoin = .round
        layer.contentsScale = scale
        return layer
    }

    static func glow(_ layer: CALayer, _ color: CGColor, radius: CGFloat, opacity: Float = 0.9) {
        layer.shadowColor = color
        layer.shadowOffset = .zero
        layer.shadowRadius = radius
        layer.shadowOpacity = opacity
    }

    static func text(_ string: String, size: CGFloat, weight: NSFont.Weight = .semibold, color: CGColor = white, maxWidth: CGFloat = 420, scale: CGFloat) -> CATextLayer {
        let base = NSFont.systemFont(ofSize: size, weight: weight)
        let font = base.fontDescriptor.withDesign(.rounded).flatMap { NSFont(descriptor: $0, size: size) } ?? base
        let attributed = NSAttributedString(string: string, attributes: [.font: font, .foregroundColor: NSColor(cgColor: color) ?? .white])
        let bounds = attributed.boundingRect(with: CGSize(width: 10_000, height: 100), options: [.usesLineFragmentOrigin])
        let layer = CATextLayer()
        layer.string = attributed
        layer.truncationMode = .end
        layer.contentsScale = scale
        layer.frame = CGRect(x: 0, y: 0, width: min(ceil(bounds.width) + 2, maxWidth), height: ceil(bounds.height))
        return layer
    }

    static func animate(_ layer: CALayer, _ key: String, from: Any?, to: Any?, seconds: Double, times: Float = 1, reverse: Bool = false, timing: CAMediaTimingFunctionName = .easeOut, delay: Double = 0) {
        let animation = CABasicAnimation(keyPath: key)
        animation.fromValue = from
        animation.toValue = to
        animation.duration = seconds
        animation.autoreverses = reverse
        animation.repeatCount = times
        animation.timingFunction = CAMediaTimingFunction(name: timing)
        if delay > 0 {
            animation.beginTime = CACurrentMediaTime() + delay
            animation.fillMode = .backwards
        }
        layer.add(animation, forKey: key)
    }
}

/// One thing on the canvas, with the area a pointer must touch to show its close button.
struct ScreenControlAnnotation {
    let layer: CALayer
    let hotArea: CGRect
    let closeAt: CGPoint
}

@MainActor
final class ScreenControlCanvas {
    let root = CALayer()
    let size: CGSize
    let scale: CGFloat
    private(set) var annotations: [String: ScreenControlAnnotation] = [:]
    private var order: [String] = []
    private var border: CALayer?
    private var borderState = ScreenControlBorderState.off
    private var ghost: CALayer?
    private var ghostAt: CGPoint?
    private var transients = 0
    private weak var reply: CALayer?
    /// Optional Scout personalization: tints non-safety overlays (`cyan`/`emerald`) and tags captions.
    var accentColor: CGColor?
    var scoutName: String?
    /// The canvas became empty, or stopped being empty.
    var onEmptyChange: (() -> Void)?

    private func color(for tone: ScreenControlTone) -> CGColor {
        if let accentColor, tone == .cyan || tone == .emerald { return accentColor }
        return tone.color
    }

    /// A model that loops must not cover the person's screen.
    static let maxAnnotations = 24
    /// A drawing can stay for minutes: it moves to be seen, and then rests.
    private static let waves: Float = 4

    init(size: CGSize, scale: CGFloat) {
        self.size = size
        self.scale = scale
        root.frame = CGRect(origin: .zero, size: size)
        root.isGeometryFlipped = true
        root.masksToBounds = true
    }

    var isEmpty: Bool { annotations.isEmpty && border == nil && ghost == nil && transients == 0 }

    // MARK: Annotations

    @discardableResult
    func ring(id: String, rect: CGRect, label: String?, tone: ScreenControlTone) -> ScreenControlDrawBounds {
        let clamped = ScreenControlGeometry.clampRingRect(rect, inset: 7, margin: 10, canvasSize: size)
        let target = clamped.rect
        let radius = min(12, min(target.width, target.height) / 2)
        let layer = CALayer()
        let path = CGPath(roundedRect: target, cornerWidth: radius, cornerHeight: radius, transform: nil)
        let stroke = color(for: tone)
        let wash = ScreenControlInk.shape(path, fill: stroke.copy(alpha: 0.07), scale: scale)
        let halo = ScreenControlInk.shape(path, stroke: stroke.copy(alpha: 0.35), width: 7, scale: scale)
        // Dual dark/light outer keyline rim keeps rings crisp on both light and dark UIs.
        let darkRim = ScreenControlInk.shape(path, stroke: CGColor(gray: 0, alpha: 0.65), width: 6.5, scale: scale)
        let lightRim = ScreenControlInk.shape(path, stroke: CGColor(gray: 1, alpha: 0.55), width: 4.5, scale: scale)
        let line = ScreenControlInk.shape(path, stroke: stroke, width: 2.5, scale: scale)
        ScreenControlInk.glow(line, stroke, radius: 9)
        for part in [wash, halo, darkRim, lightRim, line] { layer.addSublayer(part) }
        if !ScreenControlInk.still {
            // Light waves that leave the ring. Then it rests.
            halo.frame = CGRect(origin: .zero, size: size)
            ScreenControlInk.animate(halo, "lineWidth", from: 2, to: 18, seconds: 1.5, times: Self.waves)
            ScreenControlInk.animate(halo, "opacity", from: 0.9, to: 0, seconds: 1.5, times: Self.waves)
            ScreenControlInk.animate(line, "strokeEnd", from: 0, to: 1, seconds: 0.32, timing: .easeInEaseOut)
            ScreenControlInk.animate(wash, "opacity", from: 0, to: 1, seconds: 0.4)
        }
        var hot = target
        var close = CGPoint(x: target.maxX, y: target.minY)
        if let label {
            let pill = pill(label, tone: tone)
            pill.frame = bestCaptionFrame(for: pill.bounds.size, around: target, excludingId: id)
            layer.addSublayer(pill)
            arrive(pill)
            hot = hot.union(pill.frame)
            close = CGPoint(x: pill.frame.maxX, y: pill.frame.minY)
        }
        add(id, ScreenControlAnnotation(layer: layer, hotArea: hot, closeAt: close))
        return clamped
    }

    /// Places a caption pill around `anchor` while avoiding overlap with existing annotations and the anchor itself.
    private func bestCaptionFrame(for pillSize: CGSize, around anchor: CGRect, excludingId id: String?) -> CGRect {
        let obstacles = annotations.filter { $0.key != id }.map { $0.value.hotArea.insetBy(dx: -8, dy: -8) }
        let clamp = { (x: CGFloat, y: CGFloat) -> CGRect in
            CGRect(
                x: min(max(x, 8), max(8, self.size.width - pillSize.width - 8)),
                y: min(max(y, 8), max(8, self.size.height - pillSize.height - 8)),
                width: pillSize.width,
                height: pillSize.height
            )
        }
        let candidates: [CGRect] = [
            clamp(anchor.midX - pillSize.width / 2, anchor.minY - pillSize.height - 10),
            clamp(anchor.midX - pillSize.width / 2, anchor.maxY + 10),
            clamp(anchor.maxX + 10, anchor.midY - pillSize.height / 2),
            clamp(anchor.minX - pillSize.width - 10, anchor.midY - pillSize.height / 2),
            clamp(anchor.minX, anchor.minY - pillSize.height - 10),
            clamp(anchor.maxX - pillSize.width, anchor.minY - pillSize.height - 10),
            clamp(anchor.minX, anchor.maxY + 10),
            clamp(anchor.maxX - pillSize.width, anchor.maxY + 10),
        ]
        var bestFrame = candidates[0]
        var leastScore = CGFloat.infinity
        for frame in candidates {
            let anchorShared = frame.intersection(anchor.insetBy(dx: -2, dy: -2))
            let anchorPenalty: CGFloat = anchorShared.isNull ? 0 : anchorShared.width * anchorShared.height * 4
            let obstacleOverlap = obstacles.reduce(CGFloat.zero) { sum, obstacle in
                let shared = frame.intersection(obstacle)
                return sum + (shared.isNull ? 0 : shared.width * shared.height)
            }
            let score = anchorPenalty + obstacleOverlap
            if score < leastScore {
                leastScore = score
                bestFrame = frame
            }
            if score == 0 { break }
        }
        return bestFrame
    }

    @discardableResult
    func strokes(id: String, strokes: [[CGPoint]], width: CGFloat, label: String?, tone: ScreenControlTone) -> ScreenControlDrawBounds {
        let layer = CALayer()
        let path = CGMutablePath()
        let safe = CGRect(origin: .zero, size: size).insetBy(dx: 4, dy: 4)
        var clipped = false
        var hasPoint = false
        var minX = CGFloat.infinity, minY = CGFloat.infinity, maxX = -CGFloat.infinity, maxY = -CGFloat.infinity
        for stroke in strokes where stroke.count >= 2 {
            for (idx, raw) in stroke.enumerated() {
                let cx = min(max(raw.x, safe.minX), max(safe.minX, safe.maxX))
                let cy = min(max(raw.y, safe.minY), max(safe.minY, safe.maxY))
                if abs(cx - raw.x) > 0.5 || abs(cy - raw.y) > 0.5 { clipped = true }
                let pt = CGPoint(x: cx, y: cy)
                minX = min(minX, pt.x); minY = min(minY, pt.y)
                maxX = max(maxX, pt.x); maxY = max(maxY, pt.y)
                hasPoint = true
                if idx == 0 { path.move(to: pt) } else { path.addLine(to: pt) }
            }
        }
        guard hasPoint else {
            return ScreenControlDrawBounds(rect: .zero, visible: false, clipped: true, state: "off_screen")
        }
        let bounds = CGRect(x: minX, y: minY, width: max(1, maxX - minX), height: max(1, maxY - minY))
        let darkRim = ScreenControlInk.shape(path, stroke: CGColor(gray: 0, alpha: 0.45), width: width + 3.5, scale: scale)
        let line = ScreenControlInk.shape(path, stroke: tone.color, width: width, scale: scale)
        ScreenControlInk.glow(line, tone.color, radius: 6, opacity: 0.65)
        layer.addSublayer(darkRim)
        layer.addSublayer(line)
        if !ScreenControlInk.still {
            ScreenControlInk.animate(darkRim, "strokeEnd", from: 0, to: 1, seconds: 0.35, timing: .easeInEaseOut)
            ScreenControlInk.animate(line, "strokeEnd", from: 0, to: 1, seconds: 0.35, timing: .easeInEaseOut)
        }
        var hot = bounds.insetBy(dx: -8, dy: -8)
        var close = CGPoint(x: bounds.maxX + 6, y: bounds.minY - 6)
        if let label {
            let pill = pill(label, tone: tone)
            pill.frame = bestCaptionFrame(for: pill.bounds.size, around: bounds, excludingId: id)
            layer.addSublayer(pill)
            arrive(pill)
            hot = hot.union(pill.frame)
            close = CGPoint(x: pill.frame.maxX, y: pill.frame.minY)
        }
        add(id, ScreenControlAnnotation(layer: layer, hotArea: hot, closeAt: close))
        return ScreenControlDrawBounds(rect: bounds, visible: true, clipped: clipped, state: clipped ? "clipped" : "visible")
    }

    @discardableResult
    func arrow(id: String, target: CGPoint, from: CGPoint?, label: String?, tone: ScreenControlTone) -> ScreenControlDrawBounds {
        let layer = CALayer()
        // Start toward the middle of the screen, where there is room for the words.
        let dx: CGFloat = target.x < size.width / 2 ? 1 : -1
        let dy: CGFloat = target.y < size.height / 2 ? 1 : -1
        let caption = label.map { pill($0, tone: tone) }
        func bounded(_ point: CGPoint) -> CGPoint {
            CGPoint(x: min(max(point.x, 24), size.width - 24), y: min(max(point.y, 24), size.height - 24))
        }
        func labelFrame(_ point: CGPoint, _ bounds: CGRect) -> CGRect {
            let x = point.x >= target.x ? point.x - 18 : point.x - bounds.width + 18
            let y = point.y >= target.y ? point.y + 6 : point.y - bounds.height - 6
            return CGRect(x: min(max(x, 8), max(8, size.width - bounds.width - 8)),
                          y: min(max(y, 8), max(8, size.height - bounds.height - 8)),
                          width: bounds.width, height: bounds.height)
        }
        var tail = bounded(from ?? CGPoint(x: target.x + dx * 170, y: target.y + dy * 120))
        if let caption {
            // Nearby targets often share a tail. Move the shaft with its label, never the tip.
            // Preserve an explicit origin, and ignore the drawing being replaced.
            if from == nil {
                let obstacles = annotations.filter { $0.key != id }.map { $0.value.hotArea.insetBy(dx: -8, dy: -8) }
                var leastOverlap = CGFloat.infinity
                for (sx, sy) in [(dx, dy), (-dx, dy), (dx, -dy), (-dx, -dy)] {
                    let point = bounded(CGPoint(x: target.x + sx * 170, y: target.y + sy * 120))
                    let frame = labelFrame(point, caption.bounds)
                    guard !frame.insetBy(dx: -12, dy: -12).contains(target) else { continue }
                    let overlap = obstacles.reduce(CGFloat.zero) { sum, obstacle in
                        let shared = frame.intersection(obstacle)
                        return sum + (shared.isNull ? 0 : shared.width * shared.height)
                    }
                    if overlap < leastOverlap {
                        tail = point
                        leastOverlap = overlap
                    }
                    if overlap == 0 { break }
                }
            }
            caption.frame = labelFrame(tail, caption.bounds)
        }
        let gap = hypot(target.x - tail.x, target.y - tail.y)
        guard gap > 12 else { return ring(id: id, rect: CGRect(x: target.x - 14, y: target.y - 14, width: 28, height: 28), label: label, tone: tone) }
        // A hand-drawn bow: both handles lean to the same side of the straight line.
        let lean = CGPoint(x: -(target.y - tail.y) / gap, y: (target.x - tail.x) / gap)
        let bow = min(gap * 0.22, 60) * ((tail.x >= target.x) == (tail.y >= target.y) ? 1 : -1)
        let c1 = CGPoint(x: tail.x + (target.x - tail.x) * 0.35 + lean.x * bow, y: tail.y + (target.y - tail.y) * 0.35 + lean.y * bow)
        let c2 = CGPoint(x: tail.x + (target.x - tail.x) * 0.75 + lean.x * bow, y: tail.y + (target.y - tail.y) * 0.75 + lean.y * bow)
        let angle = atan2(target.y - c2.y, target.x - c2.x)
        let tip = CGPoint(x: target.x - cos(angle) * 6, y: target.y - sin(angle) * 6)
        let path = CGMutablePath()
        path.move(to: tail)
        path.addCurve(to: tip, control1: c1, control2: c2)
        let head = CGMutablePath()
        for side in [CGFloat(2.6), -2.6] {
            head.move(to: tip)
            head.addLine(to: CGPoint(x: tip.x + cos(angle + side) * 19, y: tip.y + sin(angle + side) * 19))
        }
        // A dark edge keeps the arrow readable on a white page.
        for (edge, width) in [(CGColor(gray: 0, alpha: 0.35), CGFloat(8)), (tone.color, 4.5)] {
            let shaft = ScreenControlInk.shape(path, stroke: edge, width: width, scale: scale)
            let point = ScreenControlInk.shape(head, stroke: edge, width: width, scale: scale)
            if width < 8 { for part in [shaft, point] { ScreenControlInk.glow(part, tone.color, radius: 8, opacity: 0.7) } }
            layer.addSublayer(shaft)
            layer.addSublayer(point)
            if !ScreenControlInk.still {
                ScreenControlInk.animate(shaft, "strokeEnd", from: 0, to: 1, seconds: 0.42, timing: .easeInEaseOut)
                ScreenControlInk.animate(point, "strokeEnd", from: 0, to: 1, seconds: 0.14, delay: 0.36)
                ScreenControlInk.animate(point, "opacity", from: 0, to: 1, seconds: 0.01, delay: 0.36)
            }
        }
        var hot = path.boundingBoxOfPath.insetBy(dx: -8, dy: -8)
        var close = CGPoint(x: tail.x + 10, y: tail.y - 10)
        if let pill = caption {
            layer.addSublayer(pill)
            arrive(pill)
            hot = hot.union(pill.frame)
            close = CGPoint(x: pill.frame.maxX, y: pill.frame.minY)
        }
        add(id, ScreenControlAnnotation(layer: layer, hotArea: hot, closeAt: close))
        let canvas = CGRect(origin: .zero, size: size)
        let visible = hot.intersects(canvas)
        let clipped = !canvas.contains(hot)
        return ScreenControlDrawBounds(rect: hot.intersection(canvas), visible: visible, clipped: clipped, state: !visible ? "off_screen" : (clipped ? "clipped" : "visible"))
    }

    /// `"2. Toggle Dark Mode"` shows its number in a badge.
    func pill(_ label: String, tone: ScreenControlTone) -> CALayer {
        var words = label
        var step: String?
        if let match = label.firstMatch(of: #/^(\d{1,2})[.)]\s+(\S.*)$/#) {
            step = String(match.1)
            words = String(match.2)
        }
        let stroke = color(for: tone)
        let text = ScreenControlInk.text(words, size: 14, scale: scale)
        let badgeTag: CATextLayer? = (step == nil && (scoutName?.isEmpty == false))
            ? ScreenControlInk.text("\(scoutName!) · ", size: 12.5, weight: .bold, color: stroke, maxWidth: 140, scale: scale)
            : nil
        let height: CGFloat = 34
        let lead: CGFloat = step == nil ? 14 : 34
        let tagWidth = badgeTag?.bounds.width ?? 0
        let layer = CALayer()
        layer.frame = CGRect(x: 0, y: 0, width: lead + tagWidth + text.bounds.width + 14, height: height)
        layer.backgroundColor = ScreenControlInk.panel
        layer.cornerRadius = height / 2
        layer.borderWidth = 1
        layer.borderColor = stroke.copy(alpha: 0.65)
        ScreenControlInk.glow(layer, CGColor(gray: 0, alpha: 1), radius: 10, opacity: 0.45)
        if let badgeTag {
            badgeTag.frame.origin = CGPoint(x: lead, y: (height - badgeTag.bounds.height) / 2)
            layer.addSublayer(badgeTag)
        }
        text.frame.origin = CGPoint(x: lead + tagWidth, y: (height - text.bounds.height) / 2)
        layer.addSublayer(text)
        if let step {
            let badge = CALayer()
            badge.frame = CGRect(x: 6, y: 6, width: 22, height: 22)
            badge.cornerRadius = 11
            badge.backgroundColor = stroke
            let number = ScreenControlInk.text(step, size: 12.5, weight: .bold, color: CGColor(gray: 0.05, alpha: 1), scale: scale)
            number.frame.origin = CGPoint(x: (22 - number.bounds.width) / 2 + 1, y: (22 - number.bounds.height) / 2)
            badge.addSublayer(number)
            layer.addSublayer(badge)
        }
        return layer
    }

    func say(_ label: String) {
        reply?.removeFromSuperlayer()
        let layer = pill(label, tone: .cyan)
        let pillSize = layer.bounds.size
        let obstacles = annotations.values.map { $0.hotArea.insetBy(dx: -8, dy: -8) }
        let clamp = { (x: CGFloat, y: CGFloat) -> CGRect in
            CGRect(
                x: min(max(x, 8), max(8, self.size.width - pillSize.width - 8)),
                y: min(max(y, 8), max(8, self.size.height - pillSize.height - 8)),
                width: pillSize.width,
                height: pillSize.height
            )
        }
        let candidates: [CGRect] = [
            clamp((size.width - pillSize.width) / 2, size.height - 96 - pillSize.height / 2),
            clamp((size.width - pillSize.width) / 2, size.height - 144 - pillSize.height / 2),
            clamp((size.width - pillSize.width) / 2, 48),
            clamp(24, size.height - 96 - pillSize.height / 2),
            clamp(size.width - pillSize.width - 24, size.height - 96 - pillSize.height / 2),
        ]
        var bestFrame = candidates[0]
        var leastOverlap = CGFloat.infinity
        for frame in candidates {
            let overlap = obstacles.reduce(CGFloat.zero) { sum, obstacle in
                let shared = frame.intersection(obstacle)
                return sum + (shared.isNull ? 0 : shared.width * shared.height)
            }
            if overlap < leastOverlap {
                leastOverlap = overlap
                bestFrame = frame
            }
            if overlap == 0 { break }
        }
        layer.frame = bestFrame
        layer.borderColor = ScreenControlInk.white.copy(alpha: 0.2)
        root.addSublayer(layer)
        reply = layer
        transients += 1
        arrive(layer)
        fade(layer, seconds: 0.2, transient: true, delay: 3.8)
        onEmptyChange?()
    }

    func clear(_ id: String?) {
        for key in id.map({ [$0] }) ?? order {
            guard let gone = annotations.removeValue(forKey: key) else { continue }
            order.removeAll { $0 == key }
            fade(gone.layer, seconds: 0.16)
        }
        if id == nil { hideCursor() }
        onEmptyChange?()
    }

    // MARK: Cursor and ripple

    func ripple(at point: CGPoint, tone: ScreenControlTone) {
        let layer = CALayer()
        root.addSublayer(layer)
        transients += 1
        let stroke = color(for: tone)
        for (index, radius) in [CGFloat(34), 20].enumerated() {
            let circle = ScreenControlInk.shape(
                CGPath(ellipseIn: CGRect(x: -radius, y: -radius, width: radius * 2, height: radius * 2), transform: nil),
                stroke: stroke, width: 3, fill: index == 0 ? nil : stroke.copy(alpha: 0.25), scale: scale
            )
            circle.position = point
            ScreenControlInk.glow(circle, stroke, radius: 6)
            layer.addSublayer(circle)
            if !ScreenControlInk.still { ScreenControlInk.animate(circle, "transform.scale", from: 0.15, to: 1, seconds: 0.45) }
        }
        fade(layer, seconds: 0.5, transient: true)
        onEmptyChange?()
    }

    func cursor(to point: CGPoint, seconds: Double, tone: ScreenControlTone) {
        let start = ghostAt ?? CGPoint(x: size.width / 2, y: size.height / 2)
        ghostAt = point
        let pointer = ghost ?? makeGhost(tone)
        ghost = pointer
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        pointer.position = point
        CATransaction.commit()
        guard seconds > 0, !ScreenControlInk.still, hypot(point.x - start.x, point.y - start.y) > 2 else {
            onEmptyChange?()
            return
        }
        // The path a wrist makes: a shallow arc, quick in the middle.
        let bow = min(hypot(point.x - start.x, point.y - start.y) * 0.12, 46)
        let path = CGMutablePath()
        path.move(to: start)
        path.addQuadCurve(to: point, control: CGPoint(x: (start.x + point.x) / 2, y: (start.y + point.y) / 2 - bow))
        let glide = CAKeyframeAnimation(keyPath: "position")
        glide.path = path
        glide.duration = seconds
        glide.timingFunction = CAMediaTimingFunction(controlPoints: 0.3, 0, 0.15, 1)
        pointer.add(glide, forKey: "position")
        // The trail: the same path, whose end runs with the pointer and whose start follows late.
        let trail = ScreenControlInk.shape(path, stroke: tone.color.copy(alpha: 0.55), width: 4, scale: scale)
        ScreenControlInk.glow(trail, tone.color, radius: 7, opacity: 0.8)
        trail.strokeStart = 1
        root.insertSublayer(trail, below: pointer)
        transients += 1
        ScreenControlInk.animate(trail, "strokeEnd", from: 0, to: 1, seconds: seconds)
        ScreenControlInk.animate(trail, "strokeStart", from: 0, to: 1, seconds: seconds + 0.22, timing: .easeIn)
        fade(trail, seconds: seconds + 0.22, transient: true)
        onEmptyChange?()
    }

    func hideCursor() {
        guard let ghost else { return }
        self.ghost = nil
        ghostAt = nil
        fade(ghost, seconds: 0.2)
    }

    private func makeGhost(_ tone: ScreenControlTone) -> CALayer {
        let path = CGMutablePath()
        path.addLines(between: [
            CGPoint(x: 0, y: 0), CGPoint(x: 0, y: 21), CGPoint(x: 5.2, y: 16.4), CGPoint(x: 8.6, y: 24.2),
            CGPoint(x: 12.2, y: 22.6), CGPoint(x: 8.8, y: 15), CGPoint(x: 15.6, y: 14.6),
        ])
        path.closeSubpath()
        let pointer = ScreenControlInk.shape(path, stroke: ScreenControlInk.white, width: 2, fill: tone.color, scale: scale)
        ScreenControlInk.glow(pointer, tone.color, radius: 8)
        root.addSublayer(pointer)
        return pointer
    }

    // MARK: Border

    func setBorder(_ state: ScreenControlBorderState) {
        guard state != borderState || state == .takeover else { return }
        borderState = state
        let old = border
        border = nil
        if let old { fade(old, seconds: 0.18) }
        guard let tone = state.tone else {
            onEmptyChange?()
            return
        }
        let layer = CALayer()
        let rect = CGRect(origin: .zero, size: size).insetBy(dx: 1, dy: 1)
        let path = CGPath(roundedRect: rect, cornerWidth: 10, cornerHeight: 10, transform: nil)
        let stroke = color(for: tone)
        let loud = state == .takeover
        // Wide and faint under narrow and bright: light that comes from the edge.
        for (width, alpha) in [(CGFloat(loud ? 40 : 18), 0.10), (loud ? 18 : 8, 0.22), (2, 1.0)] {
            layer.addSublayer(ScreenControlInk.shape(path, stroke: stroke.copy(alpha: alpha), width: width, scale: scale))
        }
        root.insertSublayer(layer, at: 0)
        border = layer
        if loud {
            // Crimson is a flash, not a state: the screen is the person's now.
            border = nil
            transients += 1
            if !ScreenControlInk.still { ScreenControlInk.animate(layer, "opacity", from: 0.35, to: 1, seconds: 0.09, reverse: true) }
            fade(layer, seconds: 0.9, transient: true, delay: 0.25)
        } else if !ScreenControlInk.still {
            ScreenControlInk.animate(layer, "opacity", from: 1, to: 0.55, seconds: state == .review ? 0.7 : 1.9, times: Self.waves, reverse: true, timing: .easeInEaseOut)
        }
        onEmptyChange?()
    }

    // MARK: Parts

    private func add(_ id: String, _ annotation: ScreenControlAnnotation) {
        if let old = annotations[id] {
            old.layer.removeFromSuperlayer()
            order.removeAll { $0 == id }
        }
        annotations[id] = annotation
        order.append(id)
        root.addSublayer(annotation.layer)
        if order.count > Self.maxAnnotations { clear(order[0]) }
        onEmptyChange?()
    }

    private func arrive(_ layer: CALayer) {
        guard !ScreenControlInk.still else { return }
        let spring = CASpringAnimation(keyPath: "transform.scale")
        spring.fromValue = 0.82
        spring.toValue = 1
        spring.damping = 16
        spring.stiffness = 260
        spring.duration = spring.settlingDuration
        layer.add(spring, forKey: "arrive")
        ScreenControlInk.animate(layer, "opacity", from: 0, to: 1, seconds: 0.18)
    }

    private func fade(_ layer: CALayer, seconds: Double, transient: Bool = false, delay: Double = 0) {
        CATransaction.begin()
        CATransaction.setCompletionBlock { [weak self] in
            MainActor.assumeIsolated {
                layer.removeFromSuperlayer()
                if transient { self?.transients -= 1 }
                self?.onEmptyChange?()
            }
        }
        let out = CABasicAnimation(keyPath: "opacity")
        out.fromValue = layer.presentation()?.opacity ?? 1
        out.toValue = 0
        out.duration = seconds
        if delay > 0 { out.beginTime = CACurrentMediaTime() + delay }
        out.timingFunction = CAMediaTimingFunction(name: .easeIn)
        out.fillMode = .forwards
        out.isRemovedOnCompletion = false
        layer.add(out, forKey: "fade")
        CATransaction.commit()
    }
}

/// The countdown's floating pill: the ring that empties, the words, and the
/// two buttons. Drawn here; `ScreenControlStage` gives it a window.
@MainActor
struct ScreenControlReviewCard {
    let layer = CALayer()
    let cancel: CGRect
    let allow: CGRect
    let size: CGSize
    private let number: CATextLayer
    private let arc: CAShapeLayer

    init(label: String, detail: String?, requireAllow: Bool, seconds: Double, scale: CGFloat) {
        let title = ScreenControlInk.text(label, size: 15, weight: .bold, maxWidth: 380, scale: scale)
        let subtitle = ScreenControlInk.text(detail ?? (requireAllow ? "Waiting for your answer" : "DAEX continues when the ring is empty"), size: 12, weight: .medium, color: ScreenControlInk.dim, maxWidth: 380, scale: scale)
        let words = max(title.bounds.width, subtitle.bounds.width)
        let height: CGFloat = 68
        let buttons: CGFloat = 84 + 8 + 78
        size = CGSize(width: 68 + words + 22 + buttons + 14, height: height)
        layer.frame = CGRect(origin: .zero, size: size)
        layer.isGeometryFlipped = true
        layer.backgroundColor = ScreenControlInk.panel
        layer.cornerRadius = height / 2
        layer.borderWidth = 1.5
        layer.borderColor = ScreenControlTone.amber.color.copy(alpha: 0.8)

        let circle = CGPath(ellipseIn: CGRect(x: 14, y: 14, width: 40, height: 40), transform: nil)
        layer.addSublayer(ScreenControlInk.shape(circle, stroke: CGColor(gray: 1, alpha: 0.14), width: 4, scale: scale))
        let turn = CGMutablePath()
        turn.addArc(center: CGPoint(x: 34, y: 34), radius: 20, startAngle: -.pi / 2, endAngle: .pi * 1.5, clockwise: false)
        arc = ScreenControlInk.shape(turn, stroke: ScreenControlTone.amber.color, width: 4, scale: scale)
        ScreenControlInk.glow(arc, ScreenControlTone.amber.color, radius: 5, opacity: 0.8)
        layer.addSublayer(arc)
        number = ScreenControlInk.text(requireAllow ? "!" : "\(Int(seconds.rounded(.up)))", size: 17, weight: .bold, scale: scale)
        number.alignmentMode = .center
        number.frame = CGRect(x: 14, y: 34 - number.bounds.height / 2, width: 40, height: number.bounds.height)
        layer.addSublayer(number)

        title.frame.origin = CGPoint(x: 68, y: 15)
        subtitle.frame.origin = CGPoint(x: 68, y: 37)
        layer.addSublayer(title)
        layer.addSublayer(subtitle)

        let left = 68 + words + 22
        cancel = CGRect(x: left, y: 16, width: 84, height: 36)
        allow = CGRect(x: cancel.maxX + 8, y: 16, width: 78, height: 36)
        for (rect, name, fill, ink) in [
            (cancel, "Cancel", CGColor(gray: 1, alpha: 0.14), ScreenControlInk.white),
            (allow, "Allow", ScreenControlTone.amber.color, CGColor(gray: 0.06, alpha: 1)),
        ] {
            let button = ScreenControlInk.shape(CGPath(roundedRect: rect, cornerWidth: 18, cornerHeight: 18, transform: nil), fill: fill, scale: scale)
            let text = ScreenControlInk.text(name, size: 13.5, weight: .bold, color: ink, scale: scale)
            text.frame.origin = CGPoint(x: rect.midX - text.bounds.width / 2 + 1, y: rect.midY - text.bounds.height / 2)
            layer.addSublayer(button)
            layer.addSublayer(text)
        }
    }

    /// The numbers are the message, so they run under Reduce Motion too.
    func start(seconds: Double) {
        arc.strokeEnd = 0
        ScreenControlInk.animate(arc, "strokeEnd", from: 1, to: 0, seconds: seconds, timing: .linear)
    }

    func show(secondsLeft: Int) {
        guard let old = number.string as? NSAttributedString, old.length > 0 else { return }
        number.string = NSAttributedString(string: "\(secondsLeft)", attributes: old.attributes(at: 0, effectiveRange: nil))
    }
}
