import SwiftUI

/// What a permission request reads and changes on the page that shows it.
struct MachinePermissionPage {
  let host: MachineDesktopHost
  let service: SyncService
  let machine: SettingsMachine
  let options: Binding<MachineDisplayOptions?>
  let targets: Binding<MachineDisplayTargets?>
  let failure: Binding<String?>
  /// The page still shows this computer, with no viewer in front of it.
  let isActive: @MainActor () -> Bool
  let isSceneActive: @MainActor () -> Bool
  let isLoading: @MainActor () -> Bool
  let reload: @MainActor () async -> Void
  /// Runs after a recheck stores new capabilities. The page calls `settle` here.
  let didRefresh: @MainActor (MachineDisplayOptions, MachineDisplayTargets?) -> Void
  #if DEBUG
  var isPreview = false
  #endif

  @MainActor
  fileprivate var platform: SettingsMachinePlatform {
    options.wrappedValue.map { MachineScreensCopy.normalizedPlatform($0, machine: machine) } ?? machine.platform
  }
}

/// Asks a Mac for a screen permission, then rechecks until the person grants
/// it there. `Pending` is what the page opens after the grant.
@MainActor @Observable
final class MachinePermissionFlow<Pending> {
  private(set) var requesting: MachinePhysicalPermission?
  private(set) var waiting: MachinePhysicalPermission?
  private var pending: Pending?
  private var deadline: Date?
  @ObservationIgnored private var requestTask: Task<Void, Never>?
  @ObservationIgnored private var recheckTask: Task<Void, Never>?

  private var newDeadline: Date {
    Date().addingTimeInterval(MachineDesktopOperations.permissionRecheckWindow)
  }

  /// Keeps what to open for one recheck window.
  func hold(_ target: Pending) {
    pending = target
    deadline = newDeadline
  }

  func request(
    _ permission: MachinePhysicalPermission,
    thenOpen target: Pending? = nil,
    on page: MachinePermissionPage
  ) {
    guard page.isActive(), requesting == nil else { return }
    requestTask?.cancel()
    pauseRecheck()
    page.failure.wrappedValue = nil
    if let target { hold(target) }

    #if DEBUG
    if page.isPreview {
      waiting = permission
      deadline = newDeadline
      return
    }
    #endif

    requesting = permission
    requestTask = Task {
      defer {
        if requesting == permission { requesting = nil }
      }
      do {
        let updated = try await page.host.requestPhysicalPermission(permission, using: page.service)
        guard !Task.isCancelled, page.isActive() else { return }
        if let current = page.options.wrappedValue {
          page.options.wrappedValue = current.replacingPhysical(updated)
        }
        let platform = page.platform
        if updated.isPermissionSatisfied(permission, platform: platform) {
          if requesting == permission { requesting = nil }
          clearWait(clearPending: false)
          await page.reload()
          return
        }
        if updated.requestablePermission(for: permission, platform: platform) != nil {
          wait(for: permission, until: newDeadline, on: page)
        } else {
          clearWait(clearPending: true)
        }
      } catch {
        guard !Task.isCancelled, page.isActive() else { return }
        let code = (error as NSError).userInfo["ADEErrorCode"] as? String
        if code == "MACHINE_DESKTOP_SETUP_REQUIRED",
           page.options.wrappedValue?.physical.requestablePermission(for: permission, platform: page.platform) != nil {
          wait(for: permission, until: deadline.flatMap { $0 > Date() ? $0 : nil } ?? newDeadline, on: page)
          return
        }
        clearWait(clearPending: true)
        page.failure.wrappedValue = error.localizedDescription
      }
    }
  }

  /// Stops the recheck in the background. The wait and its deadline stay.
  func pauseRecheck() {
    recheckTask?.cancel()
    recheckTask = nil
  }

  /// Rechecks at once on return to the app. False when there is nothing left to wait for.
  func resumeRecheck(on page: MachinePermissionPage) -> Bool {
    guard let waiting else { return false }
    if let deadline, Date() < deadline {
      startRecheck(waiting, deadline: deadline, immediate: true, on: page)
      return true
    }
    clearWait(clearPending: true)
    return false
  }

  /// Ends the wait when new capabilities answer it. Returns what to open now,
  /// once, if Screen Recording is granted.
  func settle(
    _ physical: MachineDisplayOptions.Availability,
    platform: SettingsMachinePlatform,
    isActive: Bool
  ) -> Pending? {
    if let waiting {
      if physical.isPermissionSatisfied(waiting, platform: platform) {
        clearWait(clearPending: false)
      } else if physical.requestablePermission(for: waiting, platform: platform) == nil {
        clearWait(clearPending: true)
      }
    }
    guard let target = pending else { return nil }
    if let deadline, Date() >= deadline {
      clearPending()
      return nil
    }
    guard isActive else { return nil }
    if physical.isPermissionSatisfied(.screenRecording, platform: platform) {
      clearPending()
      return target
    }
    if physical.enabled == false || !physical.supported || physical.isLocked {
      clearPending()
    }
    return nil
  }

  func cancel() {
    requestTask?.cancel()
    requestTask = nil
    requesting = nil
    clearWait(clearPending: true)
  }

  private func wait(for permission: MachinePhysicalPermission, until end: Date, on page: MachinePermissionPage) {
    waiting = permission
    deadline = end
    startRecheck(permission, deadline: end, immediate: false, on: page)
  }

  private func startRecheck(
    _ permission: MachinePhysicalPermission,
    deadline: Date,
    immediate: Bool,
    on page: MachinePermissionPage
  ) {
    recheckTask?.cancel()
    recheckTask = Task {
      var consecutiveErrors = 0
      for attempt in 0..<MachineDesktopOperations.permissionRecheckMaxAttempts {
        if attempt > 0 || !immediate {
          do {
            try await Task.sleep(for: MachineDesktopOperations.permissionRecheckInterval)
          } catch {
            return
          }
        }
        guard !Task.isCancelled, page.isActive(), page.isSceneActive(), waiting == permission else { return }
        guard Date() < deadline else {
          clearWait(clearPending: true)
          return
        }
        if page.isLoading() || requesting != nil { continue }
        // Wait quietly if the Mac is restarting DAEX after a macOS TCC grant.
        if !page.host.connected(page.service) { continue }
        do {
          let fetched = try await MachineDesktopOperations.fetchCapabilities(host: page.host, service: page.service)
          guard !Task.isCancelled, page.isActive(), waiting == permission else { return }
          consecutiveErrors = 0
          page.options.wrappedValue = fetched.options
          page.targets.wrappedValue = fetched.targets
          page.failure.wrappedValue = nil
          page.didRefresh(fetched.options, fetched.targets)
          if waiting != permission { return }
        } catch {
          guard !Task.isCancelled else { return }
          consecutiveErrors += 1
          if consecutiveErrors >= 4 {
            clearWait(clearPending: true)
            return
          }
        }
      }
      if waiting == permission { clearWait(clearPending: true) }
    }
  }

  private func clearWait(clearPending: Bool) {
    pauseRecheck()
    waiting = nil
    if clearPending { pending = nil }
    if pending == nil { deadline = nil }
  }

  private func clearPending() {
    pending = nil
    deadline = nil
  }
}
