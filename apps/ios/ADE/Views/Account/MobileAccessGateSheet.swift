import Foundation

enum MobileAccessGateSheet: String, Identifiable {
  case signIn
  case pairMachine

  var id: String { rawValue }
}

/// Per-process access choice for the mobile launch gate. A phone that holds an
/// account enters on the first frame, before Clerk restored the session
/// (`AccountService.openedAsStoredOwner`), and goes to the gate only when the
/// account settles as signed out. A user who starts signed out stays on the
/// gate until sign-in finishes or another explicit access grant, such as
/// continuing with an already-paired machine, is made.
struct MobileLaunchAccessPolicy: Equatable {
  private(set) var checkedInitialAccountState = false
  private(set) var hasAccess: Bool
  private var grantedByHand = false

  init(storedOwner: Bool = false) {
    hasAccess = storedOwner
  }

  mutating func observeInitialAccountPhase(_ phase: AccountService.Phase) {
    guard !checkedInitialAccountState, phase != .loading else { return }
    checkedInitialAccountState = true
    guard !grantedByHand else { return }
    hasAccess = phase == .signedIn
  }

  mutating func grantAccess() {
    grantedByHand = true
    hasAccess = true
  }
}
