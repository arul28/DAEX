// Run manually on a Mac with an unlocked graphical session. Adds two temporary
// displays, which may briefly flash or rearrange the desktop. No screen capture,
// input injection or changes to existing display modes. From the checkout root:
//
//   mkdir -p .ade/cache/display-fit
//   swiftc -module-cache-path .ade/cache/display-fit/modules \
//     apps/desktop/native/ADEDesktopDriver/Sources/ADEDesktopDriver/ObjCDynamic.swift \
//     scripts/mac-desktop-fit-probe.swift -o .ade/cache/display-fit/probe
//   .ade/cache/display-fit/probe --disposable-displays
//
// The parent owns both test displays and the window. Only the child applies
// temporary configurations. This lets the parent verify actual recovery after
// the child dies, while the displays and the same window still exist.
// "fully inside" measures AppKit window geometry on the source display. A
// fixed-size window or a change of mirror source may legitimately report false.
// This does not exercise the video encoder, remote input or a real monitor.
import AppKit

private typealias Display = CGDirectDisplayID
private let labVendor: UInt32 = 0xD0F1
private let labProduct: UInt32 = 734
private let fitSize = CGSize(width: 1600, height: 1200)
private let duoSize = CGSize(width: 1688, height: 1200)
private let wideSize = CGSize(width: 5120, height: 1440)

private func check(_ condition: Bool, _ why: String) {
  if !condition {
    FileHandle.standardError.write(Data(("Stopped: " + why + "\n").utf8))
    exit(1)
  }
}

private func pumpEvents(_ seconds: Double) {
  let end = Date(timeIntervalSinceNow: seconds)
  while Date() < end {
    if let e = NSApp.nextEvent(matching: .any, until: end, inMode: .default, dequeue: true) {
      NSApp.sendEvent(e)
    }
  }
}

private func screen(_ id: Display) -> NSScreen? {
  NSScreen.screens.first {
    ($0.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value == id
  }
}

private func isLab(_ id: Display, serial: UInt32) -> Bool {
  id != 0 && id != CGMainDisplayID() && CGDisplayVendorNumber(id) == labVendor
    && CGDisplayModelNumber(id) == labProduct && CGDisplaySerialNumber(id) == serial
}

private struct State: Equatable {
  let bounds: CGRect
  let mode: Int32?
  let mirror: Display
  let active: Bool

  init(_ id: Display) {
    bounds = CGDisplayBounds(id)
    mode = CGDisplayCopyDisplayMode(id)?.ioDisplayModeID
    mirror = CGDisplayMirrorsDisplay(id)
    active = CGDisplayIsActive(id) != 0
  }
}

private func makeDisplay(_ sizes: [CGSize], serial: UInt32) -> (NSObject, Display) {
  guard let descriptor = ObjCDynamic.makeInstance("CGVirtualDisplayDescriptor"),
    let settings = ObjCDynamic.makeInstance("CGVirtualDisplaySettings"),
    let size = sizes.first
  else { fatalError("Virtual displays unavailable") }
  for (key, value) in [
    "maxPixelsWide": UInt32(size.width), "maxPixelsHigh": UInt32(size.height),
    "vendorID": labVendor, "productID": labProduct, "serialNum": serial,
  ] {
    check(ObjCDynamic.setProperty(descriptor, key, NSNumber(value: value)), key)
  }
  ObjCDynamic.setProperty(descriptor, "name", "DAEX fit lab \(serial)")
  ObjCDynamic.setProperty(
    descriptor, "sizeInMillimeters",
    NSValue(size: CGSize(width: size.width / 5, height: size.height / 5)))
  ObjCDynamic.setProperty(descriptor, "queue", DispatchQueue.main)
  let modes = sizes.compactMap {
    ObjCDynamic.makeMode(
      "CGVirtualDisplayMode", width: UInt32($0.width), height: UInt32($0.height), refreshRate: 60)
  }
  check(modes.count == sizes.count, "Could not create test modes")
  ObjCDynamic.setProperty(settings, "modes", modes)
  ObjCDynamic.setProperty(settings, "hiDPI", NSNumber(value: 0))
  guard
    let display = ObjCDynamic.makeInstance(
      "CGVirtualDisplay", initSelector: "initWithDescriptor:", argument: descriptor),
    ObjCDynamic.sendBool(display, selector: "applySettings:", argument: settings) == true,
    let id = ObjCDynamic.sendUInt32(display, selector: "displayID")
  else { fatalError("Could not create a disposable display") }
  pumpEvents(0.6)
  check(isLab(id, serial: serial), "Unexpected test display identity")
  return (display, id)
}

private func configure(_ change: (CGDisplayConfigRef) -> CGError) {
  var config: CGDisplayConfigRef?
  check(CGBeginDisplayConfiguration(&config) == .success, "Begin configuration")
  guard let config else { exit(1) }
  let error = change(config)
  if error != .success {
    CGCancelDisplayConfiguration(config)
    check(false, "Configuration error \(error.rawValue)")
  }
  let result = CGCompleteDisplayConfiguration(config, .forAppOnly)
  check(result == .success, "Commit error \(result.rawValue)")
}

private enum Strategy: String {
  case resize, duoSource, wideSource
}

private func worker() {
  alarm(12)
  guard let input = readLine()?.split(separator: " "), input.count == 4,
    let strategy = Strategy(rawValue: String(input[0])),
    let a = Display(input[1]), let b = Display(input[2]), let serial = UInt32(input[3]),
    serial < UInt32.max
  else { exit(1) }
  func verifyIDs() {
    check(isLab(a, serial: serial) && isLab(b, serial: serial + 1), "Target outside lab")
  }
  verifyIDs()
  check(CGDisplayIsInMirrorSet(a) == 0 && CGDisplayIsInMirrorSet(b) == 0, "Already mirrored")
  guard let original = CGDisplayCopyDisplayMode(a) else { exit(1) }
  switch strategy {
  case .resize:
    let options = [kCGDisplayShowDuplicateLowResolutionModes: true] as CFDictionary
    guard let modes = CGDisplayCopyAllDisplayModes(a, options) as? [CGDisplayMode],
      let mode = modes.first(where: { CGSize(width: $0.width, height: $0.height) == fitSize })
    else { exit(1) }
    configure { CGConfigureDisplayWithDisplayMode($0, a, mode, nil) }
  case .duoSource: configure { CGConfigureDisplayMirrorOfDisplay($0, a, b) }
  case .wideSource: configure { CGConfigureDisplayMirrorOfDisplay($0, b, a) }
  }
  print("ready")
  if readLine() == "restore" {
    verifyIDs()
    if strategy == .resize {
      configure { CGConfigureDisplayWithDisplayMode($0, a, original, nil) }
    } else {
      configure {
        CGConfigureDisplayMirrorOfDisplay($0, strategy == .duoSource ? a : b, kCGNullDirectDisplay)
      }
    }
  }
}

private enum Placement: String {
  case edge, wide, fixed
  func window(on id: Display) -> NSWindow {
    guard let f = screen(id)?.visibleFrame else { fatalError("Test display missing") }
    let rect =
      self == .edge
      ? NSRect(x: f.maxX - 550, y: f.midY - 150, width: 480, height: 300)
      : NSRect(x: f.minX + 80, y: f.minY + 65, width: 4500, height: 1240)
    let window = NSWindow(
      contentRect: rect, styleMask: self == .fixed ? [.titled] : [.titled, .resizable],
      backing: .buffered, defer: false)
    window.isReleasedWhenClosed = false
    window.ignoresMouseEvents = true
    // macOS can move windows to the user's main screen when mirroring.
    window.alphaValue = 0
    window.setFrameOrigin(rect.origin)
    check(f.contains(window.frame), "Window outside lab")
    window.orderFrontRegardless()
    pumpEvents(0.15)
    return window
  }
}

@main
private enum Probe {
  static func main() throws {
    setbuf(stdout, nil)
    let args = CommandLine.arguments
    if args.count == 2 && args[1] == "--worker" {
      worker()
      return
    }
    check(
      args.count == 2 && args[1] == "--disposable-displays",
      "Pass --disposable-displays on a test Mac")
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    app.finishLaunching()
    let primary = CGMainDisplayID()
    let original = State(primary)
    func checkPrimary() {
      check(CGMainDisplayID() == primary && State(primary) == original, "Primary display changed")
    }
    let serial = UInt32.random(in: 1000...999999)
    let (first, a) = makeDisplay([wideSize, fitSize], serial: serial)
    let (second, b) = makeDisplay([duoSize], serial: serial + 1)
    defer { withExtendedLifetime((first, second)) {} }
    checkPrimary()
    check(
      State(a).bounds.size == wideSize && State(b).bounds.size == duoSize,
      "Unexpected baseline dimensions")
    let baseline = [State(a), State(b)]
    let runs: [(Strategy, Placement, Bool)] = [
      (.resize, .edge, false), (.resize, .edge, true), (.resize, .wide, false),
      (.resize, .fixed, false), (.duoSource, .edge, false), (.wideSource, .edge, false),
    ]
    var recovered = true
    for (strategy, placement, crash) in runs {
      let window = placement.window(on: a)
      defer {
        window.orderOut(nil)
        window.close()
      }
      let before = window.frame
      let process = Process()
      let control = Pipe()
      let ready = Pipe()
      process.executableURL = URL(fileURLWithPath: args[0])
      process.arguments = ["--worker"]
      process.standardInput = control
      process.standardOutput = ready
      try process.run()
      let input = control.fileHandleForWriting
      input.write(Data("\(strategy.rawValue) \(a) \(b) \(serial)\n".utf8))
      check(
        ready.fileHandleForReading.availableData == Data("ready\n".utf8),
        "Worker could not switch modes")
      pumpEvents(0.85)
      checkPrimary()
      let source: Display
      switch strategy {
      case .resize:
        check(State(a).bounds.size == fitSize && State(a).active, "Resize did not take effect")
        source = a
      case .duoSource:
        check(State(a).mirror == b && State(b).active, "Duo did not become the mirror source")
        source = b
      case .wideSource:
        check(State(b).mirror == a && State(a).active, "Ultrawide did not remain the mirror source")
        source = a
      }
      let size = State(source).bounds.size
      let inside = screen(source)?.visibleFrame.contains(window.frame) ?? false
      let name = "\(strategy.rawValue) \(placement.rawValue) \(crash ? "crash":"disconnect")"
      print(name, "source", size, "window", window.frame.size, "fully inside", inside)
      check(process.isRunning, "Child exited early")
      if crash {
        check(kill(process.processIdentifier, SIGKILL) == 0, "Could not interrupt worker")
      } else {
        input.write(Data("restore\n".utf8))
      }
      process.waitUntilExit()
      check(process.terminationStatus == (crash ? SIGKILL : 0), "Unexpected worker status")
      pumpEvents(1)
      checkPrimary()
      print(
        "restored displays", baseline == [State(a), State(b)], "window", window.frame == before)
      check(baseline == [State(a), State(b)], "Lab display configuration did not recover")
      recovered = recovered && window.frame == before
    }
    check(recovered, "A test window did not return to its original position and size")
  }
}
