import Foundation
import Observation
import SwiftUI

/// `@AppStorage`, but a view is drawn again only when its own value changed.
///
/// SwiftUI can't watch one key when the key has a dot in its name, and all of
/// ours do. It then listens to `UserDefaults.didChangeNotification`, so every
/// write of any key redraws every view with an `@AppStorage`. The app writes
/// often: the open tab on each switch, the sync position while data comes in.
@MainActor
@propertyWrapper
struct SavedSetting<Value: SavedSettingValue>: DynamicProperty {
  private let box: SavedSettingBox
  private let fallback: Value

  init(wrappedValue: Value, _ key: String) {
    box = SavedSettingBox.shared(for: key)
    fallback = wrappedValue
  }

  var wrappedValue: Value {
    get { box.saved as? Value ?? fallback }
    nonmutating set { box.save(newValue) }
  }

  var projectedValue: Binding<Value> {
    Binding(
      get: { box.saved as? Value ?? fallback },
      set: { box.save($0) }
    )
  }
}

protocol SavedSettingValue: Equatable {}
extension Bool: SavedSettingValue {}
extension String: SavedSettingValue {}

/// One saved value, shared by every view that shows it.
@MainActor
@Observable
final class SavedSettingBox {
  private(set) var saved: NSObject?
  @ObservationIgnored private let key: String

  private init(key: String) {
    self.key = key
    saved = UserDefaults.standard.object(forKey: key) as? NSObject
  }

  fileprivate func save(_ value: some SavedSettingValue) {
    // The write below posts the change, which reads the value back here.
    UserDefaults.standard.set(value, forKey: key)
    readAgain()
  }

  private func readAgain() {
    let now = UserDefaults.standard.object(forKey: key) as? NSObject
    if saved != now { saved = now }
  }

  // MARK: - All values in use

  private struct Weak { weak var box: SavedSettingBox? }
  private static var boxes: [String: Weak] = [:]
  private static var watcher: (any NSObjectProtocol)?

  fileprivate static func shared(for key: String) -> SavedSettingBox {
    if let box = boxes[key]?.box { return box }
    if watcher == nil {
      watcher = NotificationCenter.default.addObserver(
        forName: UserDefaults.didChangeNotification, object: UserDefaults.standard, queue: nil
      ) { _ in
        // Posted on the thread that wrote. A write on the main thread shows at once.
        if Thread.isMainThread {
          MainActor.assumeIsolated { readAllAgain() }
        } else {
          Task { @MainActor in readAllAgain() }
        }
      }
    }
    let box = SavedSettingBox(key: key)
    boxes[key] = Weak(box: box)
    return box
  }

  private static func readAllAgain() {
    for (key, entry) in boxes {
      if let box = entry.box { box.readAgain() } else { boxes[key] = nil }
    }
  }
}
