import CoreGraphics
import Foundation
import SwiftUI

/// Zero-dependency pure-Swift SVG `d` path parser for `open-bot-avatar` v1 geometry
/// (fixed `0 0 100 100` viewBox) and the app's own logos (0…24).
///
/// Supports `M/m`, `L/l`, `H/h`, `V/v`, `C/c`, `S/s`, `Q/q`, `T/t`, `A/a`, and `Z/z`,
/// including implicit repeated coordinate tuples, compact number tokenization,
/// single-bit SVG arc flags (`0`/`1` without separators), and full elliptical
/// arc-to-cubic Bézier conversion.
///
/// Parsed `CGPath`s are cached in a bounded, thread-safe in-memory cache so
/// scrolling `List` rows never reparse the same avatar path.
enum SvgPathParser {
  private static let cacheLock = NSLock()
  private static var cache: [String: CGPath] = [:]
  private static let cacheLimit = 512
  /// The longest path taken from a Lead's avatar, which a model may have drawn.
  static let untrustedMaxLength = 6000
  /// The app's own logos: a few are longer than an avatar may be.
  static let bundledMaxLength = 20_000

  /// Default fallback pebble circle in the `0...100` viewBox when an SVG path
  /// is empty, malformed, or yields zero geometry.
  static let fallbackPebblePath: CGPath = {
    let mutable = CGMutablePath()
    mutable.addEllipse(in: CGRect(x: 13, y: 14, width: 74, height: 72))
    return mutable.copy() ?? mutable
  }()

  /// Parse an SVG `d` path string into a `SwiftUI.Path` in `0...100` coordinates,
  /// returning a cached result on repeat lookups and safely falling back to a
  /// pebble silhouette on empty or malformed input.
  static func parse(_ d: String) -> Path {
    Path(parseCGPath(d))
  }

  /// Parse an SVG `d` path string into a `CGPath`, using the thread-safe cache
  /// and falling back to `fallbackPebblePath` when invalid.
  static func parseCGPath(_ d: String) -> CGPath {
    let trimmed = d.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty, trimmed.count <= untrustedMaxLength else {
      return fallbackPebblePath
    }
    cacheLock.lock()
    if let cached = cache[trimmed] {
      cacheLock.unlock()
      return cached
    }
    cacheLock.unlock()

    // Merged into one outline, so a finish that strokes the body never traces
    // the seams where its overlapping parts meet.
    let resolved = parseStrictCGPath(trimmed)?.normalized(using: .winding) ?? fallbackPebblePath

    cacheLock.lock()
    if cache.count >= cacheLimit {
      cache.removeAll(keepingCapacity: true)
    }
    cache[trimmed] = resolved
    cacheLock.unlock()
    return resolved
  }

  /// Strict parse returning `nil` if the SVG `d` string is empty, malformed,
  /// contains invalid syntax, or produces an empty bounding box.
  static func parseStrict(_ d: String, maxLength: Int = untrustedMaxLength) -> Path? {
    parseStrictCGPath(d, maxLength: maxLength).map(Path.init)
  }

  static func parseStrictCGPath(_ d: String, maxLength: Int = untrustedMaxLength) -> CGPath? {
    let trimmed = d.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty, trimmed.count <= maxLength else { return nil }

    var scanner = Scanner(trimmed)
    let path = CGMutablePath()
    var current = CGPoint.zero
    var subpathStart = CGPoint.zero
    var lastCubicControl: CGPoint? = nil
    var lastQuadControl: CGPoint? = nil
    var previousCommand: UInt8 = 0
    var hasMove = false
    var commandCount = 0

    while true {
      scanner.skipSeparators()
      guard !scanner.isAtEnd else { break }

      guard let cmd = scanner.readCommand() else {
        return nil
      }
      commandCount += 1
      if commandCount > 512 { return nil }

      let isRelative = cmd >= 97 && cmd <= 122 // 'a'...'z'
      let upper = isRelative ? cmd - 32 : cmd

      // Per SVG spec, a path must begin with M/m.
      if !hasMove && upper != 77 /* 'M' */ {
        return nil
      }

      switch upper {
      case 77: // M / m
        guard let x0 = scanner.readNumber(), let y0 = scanner.readNumber() else { return nil }
        let first = isRelative ? CGPoint(x: current.x + x0, y: current.y + y0) : CGPoint(x: x0, y: y0)
        path.move(to: first)
        current = first
        subpathStart = first
        hasMove = true
        lastCubicControl = nil
        lastQuadControl = nil

        // Subsequent coordinate pairs after M/m are treated as implicit L/l.
        while scanner.hasNumberAhead() {
          guard let x = scanner.readNumber(), let y = scanner.readNumber() else { return nil }
          let next = isRelative ? CGPoint(x: current.x + x, y: current.y + y) : CGPoint(x: x, y: y)
          path.addLine(to: next)
          current = next
        }

      case 76: // L / l
        guard scanner.hasNumberAhead() else { return nil }
        while scanner.hasNumberAhead() {
          guard let x = scanner.readNumber(), let y = scanner.readNumber() else { return nil }
          let next = isRelative ? CGPoint(x: current.x + x, y: current.y + y) : CGPoint(x: x, y: y)
          path.addLine(to: next)
          current = next
        }
        lastCubicControl = nil
        lastQuadControl = nil

      case 72: // H / h
        guard scanner.hasNumberAhead() else { return nil }
        while scanner.hasNumberAhead() {
          guard let x = scanner.readNumber() else { return nil }
          let next = CGPoint(x: isRelative ? current.x + x : x, y: current.y)
          path.addLine(to: next)
          current = next
        }
        lastCubicControl = nil
        lastQuadControl = nil

      case 86: // V / v
        guard scanner.hasNumberAhead() else { return nil }
        while scanner.hasNumberAhead() {
          guard let y = scanner.readNumber() else { return nil }
          let next = CGPoint(x: current.x, y: isRelative ? current.y + y : y)
          path.addLine(to: next)
          current = next
        }
        lastCubicControl = nil
        lastQuadControl = nil

      case 67: // C / c
        guard scanner.hasNumberAhead() else { return nil }
        while scanner.hasNumberAhead() {
          guard let x1 = scanner.readNumber(), let y1 = scanner.readNumber(),
                let x2 = scanner.readNumber(), let y2 = scanner.readNumber(),
                let x = scanner.readNumber(), let y = scanner.readNumber()
          else { return nil }
          let c1 = isRelative ? CGPoint(x: current.x + x1, y: current.y + y1) : CGPoint(x: x1, y: y1)
          let c2 = isRelative ? CGPoint(x: current.x + x2, y: current.y + y2) : CGPoint(x: x2, y: y2)
          let end = isRelative ? CGPoint(x: current.x + x, y: current.y + y) : CGPoint(x: x, y: y)
          path.addCurve(to: end, control1: c1, control2: c2)
          lastCubicControl = c2
          lastQuadControl = nil
          current = end
        }

      case 83: // S / s
        guard scanner.hasNumberAhead() else { return nil }
        while scanner.hasNumberAhead() {
          guard let x2 = scanner.readNumber(), let y2 = scanner.readNumber(),
                let x = scanner.readNumber(), let y = scanner.readNumber()
          else { return nil }
          let c1: CGPoint
          if (previousCommand == 67 || previousCommand == 83), let prev = lastCubicControl {
            c1 = CGPoint(x: 2 * current.x - prev.x, y: 2 * current.y - prev.y)
          } else {
            c1 = current
          }
          let c2 = isRelative ? CGPoint(x: current.x + x2, y: current.y + y2) : CGPoint(x: x2, y: y2)
          let end = isRelative ? CGPoint(x: current.x + x, y: current.y + y) : CGPoint(x: x, y: y)
          path.addCurve(to: end, control1: c1, control2: c2)
          lastCubicControl = c2
          lastQuadControl = nil
          current = end
          previousCommand = 83
        }

      case 81: // Q / q
        guard scanner.hasNumberAhead() else { return nil }
        while scanner.hasNumberAhead() {
          guard let x1 = scanner.readNumber(), let y1 = scanner.readNumber(),
                let x = scanner.readNumber(), let y = scanner.readNumber()
          else { return nil }
          let c = isRelative ? CGPoint(x: current.x + x1, y: current.y + y1) : CGPoint(x: x1, y: y1)
          let end = isRelative ? CGPoint(x: current.x + x, y: current.y + y) : CGPoint(x: x, y: y)
          path.addQuadCurve(to: end, control: c)
          lastQuadControl = c
          lastCubicControl = nil
          current = end
        }

      case 84: // T / t
        guard scanner.hasNumberAhead() else { return nil }
        while scanner.hasNumberAhead() {
          guard let x = scanner.readNumber(), let y = scanner.readNumber() else { return nil }
          let c: CGPoint
          if (previousCommand == 81 || previousCommand == 84), let prev = lastQuadControl {
            c = CGPoint(x: 2 * current.x - prev.x, y: 2 * current.y - prev.y)
          } else {
            c = current
          }
          let end = isRelative ? CGPoint(x: current.x + x, y: current.y + y) : CGPoint(x: x, y: y)
          path.addQuadCurve(to: end, control: c)
          lastQuadControl = c
          lastCubicControl = nil
          current = end
          previousCommand = 84
        }

      case 65: // A / a
        guard scanner.hasNumberAhead() else { return nil }
        while scanner.hasNumberAhead() {
          guard let rx = scanner.readNumber(),
                let ry = scanner.readNumber(),
                let xAxisRotation = scanner.readNumber(),
                let largeArc = scanner.readFlag(),
                let sweep = scanner.readFlag(),
                let x = scanner.readNumber(),
                let y = scanner.readNumber()
          else { return nil }
          let end = isRelative ? CGPoint(x: current.x + x, y: current.y + y) : CGPoint(x: x, y: y)
          addEllipticalArc(
            to: path,
            from: current,
            to: end,
            rx: rx,
            ry: ry,
            xAxisRotationDegrees: xAxisRotation,
            largeArc: largeArc,
            sweep: sweep
          )
          current = end
          lastCubicControl = nil
          lastQuadControl = nil
        }

      case 90: // Z / z
        path.closeSubpath()
        current = subpathStart
        lastCubicControl = nil
        lastQuadControl = nil

      default:
        return nil
      }

      previousCommand = upper
    }

    guard !path.isEmpty else { return nil }
    let bounds = path.boundingBoxOfPath
    guard bounds.width.isFinite, bounds.height.isFinite, bounds.width > 0.001 || bounds.height > 0.001 else {
      return nil
    }
    return path.copy() ?? path
  }

  /// W3C SVG elliptical arc endpoint-to-center conversion and cubic Bézier approximation.
  private static func addEllipticalArc(
    to path: CGMutablePath,
    from p1: CGPoint,
    to p2: CGPoint,
    rx rawRx: CGFloat,
    ry rawRy: CGFloat,
    xAxisRotationDegrees: CGFloat,
    largeArc: Bool,
    sweep: Bool
  ) {
    let dx2 = (p1.x - p2.x) / 2
    let dy2 = (p1.y - p2.y) / 2
    if abs(dx2) < 1e-9 && abs(dy2) < 1e-9 { return }

    var rx = abs(rawRx)
    var ry = abs(rawRy)
    if rx < 1e-6 || ry < 1e-6 {
      path.addLine(to: p2)
      return
    }

    let phi = xAxisRotationDegrees * .pi / 180
    let cosPhi = cos(phi)
    let sinPhi = sin(phi)

    let x1p = cosPhi * dx2 + sinPhi * dy2
    let y1p = -sinPhi * dx2 + cosPhi * dy2

    let rxSqInit = rx * rx
    let rySqInit = ry * ry
    let x1pSq = x1p * x1p
    let y1pSq = y1p * y1p

    let lambda = (x1pSq / rxSqInit) + (y1pSq / rySqInit)
    if lambda > 1 {
      let scale = sqrt(lambda)
      rx *= scale
      ry *= scale
    }

    let rxSq = rx * rx
    let rySq = ry * ry
    let numerator = max(0, rxSq * rySq - rxSq * y1pSq - rySq * x1pSq)
    let denominator = rxSq * y1pSq + rySq * x1pSq
    let coefMag = denominator > 1e-12 ? sqrt(numerator / denominator) : 0
    let coef = (largeArc == sweep ? -1 : 1) * coefMag

    let cxp = coef * (rx * y1p) / ry
    let cyp = -coef * (ry * x1p) / rx

    let cx = cosPhi * cxp - sinPhi * cyp + (p1.x + p2.x) / 2
    let cy = sinPhi * cxp + cosPhi * cyp + (p1.y + p2.y) / 2

    func vectorAngle(_ ux: CGFloat, _ uy: CGFloat, _ vx: CGFloat, _ vy: CGFloat) -> CGFloat {
      let dot = ux * vx + uy * vy
      let len = sqrt(ux * ux + uy * uy) * sqrt(vx * vx + vy * vy)
      guard len > 1e-12 else { return 0 }
      let ratio = min(1, max(-1, dot / len))
      let sign: CGFloat = (ux * vy - uy * vx) < 0 ? -1 : 1
      return sign * acos(ratio)
    }

    let ux = (x1p - cxp) / rx
    let uy = (y1p - cyp) / ry
    let vx = (-x1p - cxp) / rx
    let vy = (-y1p - cyp) / ry

    let theta1 = vectorAngle(1, 0, ux, uy)
    var deltaTheta = vectorAngle(ux, uy, vx, vy)
    if !sweep && deltaTheta > 0 {
      deltaTheta -= 2 * .pi
    } else if sweep && deltaTheta < 0 {
      deltaTheta += 2 * .pi
    }

    let segments = max(1, Int(ceil(abs(deltaTheta) / (.pi / 2))))
    let delta = deltaTheta / CGFloat(segments)
    let alpha = (4.0 / 3.0) * tan(delta / 4.0)

    @inline(__always)
    func mapUnit(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
      let sx = rx * x
      let sy = ry * y
      return CGPoint(
        x: cosPhi * sx - sinPhi * sy + cx,
        y: sinPhi * sx + cosPhi * sy + cy
      )
    }

    var angle = theta1
    for _ in 0..<segments {
      let nextAngle = angle + delta
      let cos1 = cos(angle), sin1 = sin(angle)
      let cos2 = cos(nextAngle), sin2 = sin(nextAngle)

      let c1 = mapUnit(cos1 - alpha * sin1, sin1 + alpha * cos1)
      let c2 = mapUnit(cos2 + alpha * sin2, sin2 - alpha * cos2)
      let end = mapUnit(cos2, sin2)
      path.addCurve(to: end, control1: c1, control2: c2)
      angle = nextAngle
    }
  }

  /// Fast UTF-8 byte scanner for SVG `d` path strings.
  private struct Scanner {
    private let bytes: [UInt8]
    private var index = 0

    init(_ text: String) {
      self.bytes = Array(text.utf8)
    }

    var isAtEnd: Bool { index >= bytes.count }

    mutating func skipSeparators() {
      while index < bytes.count {
        let b = bytes[index]
        if b == 32 || b == 9 || b == 10 || b == 13 || b == 44 { // space, \t, \n, \r, ','
          index += 1
        } else {
          break
        }
      }
    }

    mutating func readCommand() -> UInt8? {
      skipSeparators()
      guard index < bytes.count else { return nil }
      let b = bytes[index]
      if Self.isCommandByte(b) {
        index += 1
        return b
      }
      return nil
    }

    mutating func hasNumberAhead() -> Bool {
      skipSeparators()
      guard index < bytes.count else { return false }
      let b = bytes[index]
      return (b >= 48 && b <= 57) || b == 43 || b == 45 || b == 46 // 0-9, +, -, .
    }

    mutating func readFlag() -> Bool? {
      skipSeparators()
      guard index < bytes.count else { return nil }
      let b = bytes[index]
      if b == 48 { // '0'
        index += 1
        return false
      }
      if b == 49 { // '1'
        index += 1
        return true
      }
      return nil
    }

    mutating func readNumber() -> CGFloat? {
      skipSeparators()
      guard index < bytes.count else { return nil }
      let start = index

      if bytes[index] == 43 || bytes[index] == 45 { // '+' or '-'
        index += 1
      }

      var hasDigits = false
      while index < bytes.count, bytes[index] >= 48, bytes[index] <= 57 {
        hasDigits = true
        index += 1
      }

      if index < bytes.count, bytes[index] == 46 { // '.'
        index += 1
        while index < bytes.count, bytes[index] >= 48, bytes[index] <= 57 {
          hasDigits = true
          index += 1
        }
      }

      guard hasDigits else {
        index = start
        return nil
      }

      // Optional exponent (`e` / `E`)
      if index < bytes.count, bytes[index] == 101 || bytes[index] == 69 {
        let expStart = index
        index += 1
        if index < bytes.count, bytes[index] == 43 || bytes[index] == 45 {
          index += 1
        }
        var hasExpDigits = false
        while index < bytes.count, bytes[index] >= 48, bytes[index] <= 57 {
          hasExpDigits = true
          index += 1
        }
        if !hasExpDigits {
          index = expStart
        }
      }

      guard let str = String(bytes: bytes[start..<index], encoding: .ascii),
            let val = Double(str),
            val.isFinite
      else {
        return nil
      }
      return CGFloat(val)
    }

    private static func isCommandByte(_ b: UInt8) -> Bool {
      switch b {
      case 77, 109, // M, m
           76, 108, // L, l
           72, 104, // H, h
           86, 118, // V, v
           67, 99,  // C, c
           83, 115, // S, s
           81, 113, // Q, q
           84, 116, // T, t
           65, 97,  // A, a
           90, 122: // Z, z
        return true
      default:
        return false
      }
    }
  }
}
