// A window with one web page, for the sign-in check of `run-cross-os-smoke.mjs`
// on a Mac: the page uses the same WebKit as Safari, and the person's own
// browser stays out of the test. Usage: DaexCuaPage <url>
import AppKit
import WebKit

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let window = NSWindow(
  contentRect: NSRect(x: 100, y: 100, width: 800, height: 600),
  styleMask: [.titled, .closable, .resizable],
  backing: .buffered,
  defer: false
)
let page = WKWebView(frame: window.contentView!.bounds)
page.autoresizingMask = [.width, .height]
window.contentView!.addSubview(page)
window.title = "DAEX CUA page"
// The driver adds its own arguments, so the page is the one that is a URL.
page.load(URLRequest(url: URL(string: CommandLine.arguments.first { $0.hasPrefix("http") }!)!))
window.orderFront(nil)
app.run()
