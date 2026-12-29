import SwiftUI

/// Where this repository's `origin` remote is hosted (mirrors desktop `CodeHostKind`).
/// Older hosts omit this field and default to `.github` when presenting remote controls.
enum LaneDeleteRemoteHostKind: String, Decodable, Equatable {
  case github
  case githubEnterprise = "github_enterprise"
  case daex
  case otherGit = "other_git"
  case local

  init(from decoder: Decoder) throws {
    let raw = try decoder.singleValueContainer().decode(String.self)
    self = LaneDeleteRemoteHostKind(rawValue: raw) ?? .otherGit
  }

  var isGithub: Bool { self == .github || self == .githubEnterprise }
  var isLocalOnly: Bool { self == .local }

  var displayName: String? {
    switch self {
    case .github, .githubEnterprise: return "GitHub"
    case .daex: return Brand.name
    case .otherGit: return "remote"
    case .local: return nil
    }
  }

  var remoteRowTitle: String {
    switch self {
    case .daex: return "Delete branch on \(Brand.name)"
    case .otherGit: return "Delete remote branch"
    case .github, .githubEnterprise, .local: return "Delete branch on GitHub"
    }
  }

  var remoteCheckLabel: String {
    switch self {
    case .daex: return "Delete on \(Brand.name)"
    case .otherGit: return "Delete on remote"
    case .github, .githubEnterprise, .local: return "Delete on GitHub"
    }
  }
}

/// One Git branch touched by a worktree lane (mirrors desktop `LaneDeleteBranchInfo`).
struct LaneDeleteBranchInfo: Decodable, Equatable, Identifiable {
  var id: String { name }
  var name: String
  var isLaneBranch: Bool?
  var isCheckedOut: Bool?
  var isProtected: Bool?
  var existsLocal: Bool?
  var existsRemote: Bool?
  var otherLaneNames: [String]
  var otherLanesUnchecked: Bool?
  var githubUrl: String?

  enum CodingKeys: String, CodingKey {
    case name
    case isLaneBranch
    case isCheckedOut
    case isProtected
    case existsLocal
    case existsRemote
    case otherLaneNames
    case otherLanesUnchecked
    case githubUrl
  }

  init(
    name: String,
    isLaneBranch: Bool? = nil,
    isCheckedOut: Bool? = nil,
    isProtected: Bool? = nil,
    existsLocal: Bool? = nil,
    existsRemote: Bool? = nil,
    otherLaneNames: [String] = [],
    otherLanesUnchecked: Bool? = nil,
    githubUrl: String? = nil
  ) {
    self.name = name
    self.isLaneBranch = isLaneBranch
    self.isCheckedOut = isCheckedOut
    self.isProtected = isProtected
    self.existsLocal = existsLocal
    self.existsRemote = existsRemote
    self.otherLaneNames = otherLaneNames
    self.otherLanesUnchecked = otherLanesUnchecked
    self.githubUrl = githubUrl
  }

  init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    name = try container.decode(String.self, forKey: .name)
    isLaneBranch = try container.decodeIfPresent(Bool.self, forKey: .isLaneBranch)
    isCheckedOut = try container.decodeIfPresent(Bool.self, forKey: .isCheckedOut)
    isProtected = try container.decodeIfPresent(Bool.self, forKey: .isProtected)
    existsLocal = try container.decodeIfPresent(Bool.self, forKey: .existsLocal)
    existsRemote = try container.decodeIfPresent(Bool.self, forKey: .existsRemote)
    otherLaneNames = try container.decodeIfPresent([String].self, forKey: .otherLaneNames) ?? []
    otherLanesUnchecked = try container.decodeIfPresent(Bool.self, forKey: .otherLanesUnchecked)
    githubUrl = try container.decodeIfPresent(String.self, forKey: .githubUrl)
  }
}

/// Per-lane selection for additional branches beyond the lane's primary branch.
struct LaneDeleteExtraBranches: Equatable {
  enum Scope { case local, remote }

  var local: Set<String> = []
  var remote: Set<String> = []

  static func initial(for branches: [LaneDeleteBranchInfo], branchMismatch: Bool) -> LaneDeleteExtraBranches {
    var out = LaneDeleteExtraBranches()
    guard branchMismatch else { return out }
    for branch in branches where branch.isLaneBranch != true {
      if branch.isCheckedOut == true,
         branch.isProtected != true,
         branch.existsLocal == true,
         branch.otherLaneNames.isEmpty,
         branch.otherLanesUnchecked != true
      {
        out.local.insert(branch.name)
      }
    }
    return out
  }

  mutating func set(_ branchName: String, scope: Scope, on: Bool) {
    switch scope {
    case .local:
      if on { local.insert(branchName) } else { local.remove(branchName) }
    case .remote:
      if on { remote.insert(branchName) } else { remote.remove(branchName) }
    }
  }
}

/// What the lane's own computer says that a delete takes (`lanes.getDeleteRisk`).
/// An older computer leaves out the optional facts.
struct LaneDeleteRisk: Decodable, Equatable {
  var branchRef: String?
  var dirty: Bool
  var changedFileCount: Int?
  var changedFiles: [String]?
  var checkedOutBranchRef: String?
  var branchMismatch: Bool?
  var nestedRepoWarning: String?
  var unpushedCommitCount: Int?
  var folderOnlyCommitCount: Int?
  var remoteBranchExists: Bool?
  /// Nobody could compare the lane with its remote.
  var unpushedUnchecked: Bool?
  var remoteBranchUnchecked: Bool?
  /// The commit that the remote branch was at. The delete holds to it.
  var remoteBranchCommit: String?
  var activeChatCount: Int?
  var activePtyCount: Int?
  var ignoredFiles: IgnoredFiles?
  var relatedBranches: [LaneDeleteBranchInfo]?
  var repoGithubUrl: String?
  var remoteHostKind: LaneDeleteRemoteHostKind?

  struct IgnoredFiles: Decodable, Equatable {
    var names: [String]
    var more: Bool?
  }

  init(
    branchRef: String? = nil,
    dirty: Bool,
    changedFileCount: Int? = nil,
    changedFiles: [String]? = nil,
    checkedOutBranchRef: String? = nil,
    branchMismatch: Bool? = nil,
    nestedRepoWarning: String? = nil,
    unpushedCommitCount: Int? = nil,
    folderOnlyCommitCount: Int? = nil,
    remoteBranchExists: Bool? = nil,
    unpushedUnchecked: Bool? = nil,
    remoteBranchUnchecked: Bool? = nil,
    remoteBranchCommit: String? = nil,
    activeChatCount: Int? = nil,
    activePtyCount: Int? = nil,
    ignoredFiles: IgnoredFiles? = nil,
    relatedBranches: [LaneDeleteBranchInfo]? = nil,
    repoGithubUrl: String? = nil,
    remoteHostKind: LaneDeleteRemoteHostKind? = nil
  ) {
    self.branchRef = branchRef
    self.dirty = dirty
    self.changedFileCount = changedFileCount
    self.changedFiles = changedFiles
    self.checkedOutBranchRef = checkedOutBranchRef
    self.branchMismatch = branchMismatch
    self.nestedRepoWarning = nestedRepoWarning
    self.unpushedCommitCount = unpushedCommitCount
    self.folderOnlyCommitCount = folderOnlyCommitCount
    self.remoteBranchExists = remoteBranchExists
    self.unpushedUnchecked = unpushedUnchecked
    self.remoteBranchUnchecked = remoteBranchUnchecked
    self.remoteBranchCommit = remoteBranchCommit
    self.activeChatCount = activeChatCount
    self.activePtyCount = activePtyCount
    self.ignoredFiles = ignoredFiles
    self.relatedBranches = relatedBranches
    self.repoGithubUrl = repoGithubUrl
    self.remoteHostKind = remoteHostKind
  }

  var resolvedRemoteHostKind: LaneDeleteRemoteHostKind {
    remoteHostKind ?? .github
  }

  /// Effective branches for this lane, working identically on modern hosts (`relatedBranches`)
  /// and legacy hosts that only return `branchRef` / `checkedOutBranchRef`.
  func effectiveBranches(fallbackBranch: String?) -> [LaneDeleteBranchInfo] {
    if let relatedBranches, !relatedBranches.isEmpty {
      return relatedBranches
    }
    let name = normalizedPrBranchName(branchRef ?? fallbackBranch ?? "")
    guard !name.isEmpty else { return [] }
    var list: [LaneDeleteBranchInfo] = []
    if branchMismatch == true,
       let rawChecked = checkedOutBranchRef
    {
      let checked = normalizedPrBranchName(rawChecked)
      if !checked.isEmpty, checked != name {
        list.append(LaneDeleteBranchInfo(
          name: checked,
          isLaneBranch: false,
          isCheckedOut: true,
          existsLocal: true,
          existsRemote: nil,
          otherLaneNames: [],
          otherLanesUnchecked: true
        ))
      }
    }
    let githubUrl: String?
    if resolvedRemoteHostKind.isGithub,
       remoteBranchExists == true,
       let repo = nonEmptyTrimmed(repoGithubUrl)
    {
      let encoded = name
        .split(separator: "/")
        .map { $0.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? String($0) }
        .joined(separator: "/")
      githubUrl = "\(repo)/tree/\(encoded)"
    } else {
      githubUrl = nil
    }
    list.append(LaneDeleteBranchInfo(
      name: name,
      isLaneBranch: true,
      isCheckedOut: branchMismatch != true,
      existsLocal: true,
      existsRemote: remoteBranchExists,
      otherLaneNames: [],
      githubUrl: githubUrl
    ))
    return list
  }

  /// What is only in this lane, the most important first. Nil: nothing.
  var workFact: String? {
    var parts: [String] = []
    if dirty {
      let count = changedFileCount ?? changedFiles?.count ?? 0
      parts.append(count > 0 ? "\(count) uncommitted file\(count == 1 ? "" : "s")" : "Uncommitted changes")
    }
    let host = resolvedRemoteHostKind
    if !host.isLocalOnly && unpushedUnchecked == true {
      let name = host.displayName ?? "remote"
      parts.append(parts.isEmpty ? "Couldn’t check \(name)" : "couldn’t check \(name)")
    } else if let count = unpushedCommitCount, count > 0 {
      if host.isLocalOnly {
        parts.append("\(count) commit\(count == 1 ? "" : "s") only on this branch")
      } else if host == .daex {
        parts.append("\(count) commit\(count == 1 ? "" : "s") not synced to \(Brand.name)")
      } else if host == .otherGit {
        parts.append("\(count) commit\(count == 1 ? "" : "s") not pushed to remote")
      } else {
        parts.append("\(count) commit\(count == 1 ? "" : "s") not on GitHub")
      }
    }
    return parts.isEmpty ? nil : parts.joined(separator: ", ")
  }

  /// Why the remote branch can't be picked, or nil when it can.
  var remoteBranchBlocked: String? {
    if isPrimaryBranchProtected { return "Base branch — kept safe" }
    if resolvedRemoteHostKind.isLocalOnly { return "Local repository" }
    if remoteBranchUnchecked == true { return "Couldn’t check the remote" }
    return remoteBranchExists == true ? nil : "Not on remote"
  }

  /// True when the host marked this lane's primary branch as protected (e.g. base/main/master).
  var isPrimaryBranchProtected: Bool {
    relatedBranches?.first(where: { $0.isLaneBranch == true })?.isProtected == true
  }
}

/// Hard blocker for a single lane row — cannot be bypassed by clicking Delete.
/// Branch mismatch is non-blocking (users can pick which branches to delete);
/// only a nested git repository remains a hard blocker because the 30-day copy cannot hold it.
struct LaneDeleteHardBlocker: Identifiable, Equatable {
  enum Kind: String, Equatable {
    case nestedRepo
  }

  let kind: Kind
  let title: String
  let detail: String
  let canCheckAgain: Bool
  var id: String { kind.rawValue }
}

/// One specific warning reason shown inline on a lane or chat row.
struct LaneDeleteRiskReason: Identifiable, Equatable {
  enum Kind: String, Equatable {
    case dirty
    case branchMismatch
    case unpushed
    case folderOnlyCommits
    case githubUnreachable
    case running
    case remoteBranch
    case asleep
    case unchecked
    case permanentChats
  }

  let kind: Kind
  let text: String
  var changedFiles: [String] = []
  var fileCount: Int?
  var canCheckAgain = false
  var id: String { "\(kind.rawValue):\(text)" }
}

/// Truthful recovery status for a row's warnings.
enum LaneDeleteRecovery: Equatable {
  case none
  case kept30Days
  /// Deleted DAEX Cloud lanes are kept 30 days on the account, recoverable from desktop.
  case kept30DaysOnComputer
  case mixedRemotePermanent
  case noCopy
}

/// Complete per-row risk assessment, mirroring approved desktop `assessLaneDeleteRowRisk`.
/// Clicking Delete IS the confirmation — there is no separate "Discard these changes" checkbox.
struct LaneDeleteRowAssessment: Equatable {
  let hardBlockers: [LaneDeleteHardBlocker]
  let reasons: [LaneDeleteRiskReason]
  let recovery: LaneDeleteRecovery
  let remoteHostKind: LaneDeleteRemoteHostKind
  let hasUnsavedOrUnknown: Bool
  let hasBranchMismatch: Bool
  /// Deterministic fingerprint of every warning/blocker shown to the user,
  /// used during preflight so newly discovered work halts instead of being auto-approved.
  let riskSignature: String

  var isHardBlocked: Bool { !hardBlockers.isEmpty }
  /// Always false in the redesigned flow (no Discard toggle). Kept for clear call-site intent.
  var needsConfirmation: Bool { false }

  /// True when a preflight re-check discovered a hard blocker or new/changed warning
  /// that the user has not yet seen and reviewed.
  func hasUnseenRiskCompared(to prior: LaneDeleteRowAssessment) -> Bool {
    if isHardBlocked { return true }
    guard !reasons.isEmpty else { return false }
    return riskSignature != prior.riskSignature
  }

  static let clean = LaneDeleteRowAssessment(
    hardBlockers: [],
    reasons: [],
    recovery: .none,
    remoteHostKind: .github,
    hasUnsavedOrUnknown: false,
    hasBranchMismatch: false,
    riskSignature: ""
  )

  /// Evaluates a local git worktree lane.
  static func local(
    laneName: String,
    branchName: String?,
    risk: LaneDeleteRisk?,
    checkFailed: Bool,
    deleteLocalBranch: Bool,
    deleteRemoteBranch: Bool,
    extraRemoteBranches: [String] = [],
    deleteOriginalLocalBranch: Bool? = nil,
    extraLocalBranches: [String] = []
  ) -> LaneDeleteRowAssessment {
    var hard: [LaneDeleteHardBlocker] = []
    var reasons: [LaneDeleteRiskReason] = []
    let hostKind = risk?.resolvedRemoteHostKind ?? .github
    let hostLabel = hostKind.displayName ?? "remote"
    let hasMismatch = risk?.branchMismatch == true

    if let nested = risk?.nestedRepoWarning?.trimmingCharacters(in: .whitespacesAndNewlines), !nested.isEmpty {
      hard.append(LaneDeleteHardBlocker(
        kind: .nestedRepo,
        title: nested,
        detail: "\(Brand.name)’s 30-day copy can’t hold another git repository. Commit, push, or move that work first, or unselect this lane.",
        canCheckAgain: true
      ))
    }

    var hasUnsaved = false
    var hasUnknown = false
    var hasRemote = false

    if checkFailed {
      hasUnknown = true
      reasons.append(LaneDeleteRiskReason(
        kind: .unchecked,
        text: "\(Brand.name) couldn’t check \(laneName) for unsaved work",
        canCheckAgain: true
      ))
    } else if let risk {
      if risk.dirty {
        hasUnsaved = true
        let files = risk.changedFiles ?? []
        let count = risk.changedFileCount ?? files.count
        let text = count > 0
          ? "\(count) uncommitted \(count == 1 ? "file" : "files")"
          : "Uncommitted changes in this lane"
        reasons.append(LaneDeleteRiskReason(
          kind: .dirty,
          text: text,
          changedFiles: files,
          fileCount: count > 0 ? count : nil
        ))
      }

      if hasMismatch {
        let expected = normalizedPrBranchName(risk.branchRef ?? branchName ?? "")
        let actual = risk.checkedOutBranchRef.map { normalizedPrBranchName($0) }.flatMap { $0.isEmpty ? nil : $0 }
        let deletesActual = actual.map { extraLocalBranches.contains($0) } ?? false
        let deletesOriginal = deleteOriginalLocalBranch ?? (deleteLocalBranch && extraLocalBranches.isEmpty)
        let text: String
        if let actual, !expected.isEmpty {
          if deletesActual && deletesOriginal {
            text = "Switched from \(expected) to \(actual) — deletes \(actual) and \(expected)"
          } else if deletesActual {
            text = "Switched from \(expected) to \(actual) — deletes \(actual); \(expected) stays unless selected"
          } else if deletesOriginal {
            text = "Switched from \(expected) to \(actual) — deletes \(expected); \(actual) stays"
          } else {
            text = "Switched from \(expected) to \(actual) — neither branch is selected unless chosen below"
          }
        } else if let actual {
          text = "Checked out on \(actual)"
        } else {
          text = "Switched to another branch"
        }
        reasons.append(LaneDeleteRiskReason(kind: .branchMismatch, text: text))
      }

      let unpushed = deleteLocalBranch ? (risk.unpushedCommitCount ?? 0) : (risk.folderOnlyCommitCount ?? 0)
      if deleteLocalBranch && !hostKind.isLocalOnly && risk.unpushedUnchecked == true {
        hasUnsaved = true
        let verb = hostKind == .daex ? "synced to \(Brand.name)" : "pushed to \(hostLabel)"
        reasons.append(LaneDeleteRiskReason(
          kind: .githubUnreachable,
          text: unpushed > 0
            ? "\(unpushed) commit\(unpushed == 1 ? "" : "s") couldn’t be verified on \(hostLabel)"
            : "Couldn’t verify whether commits are \(verb)",
          canCheckAgain: true
        ))
      } else if unpushed > 0 {
        hasUnsaved = true
        if !deleteLocalBranch {
          reasons.append(LaneDeleteRiskReason(
            kind: .folderOnlyCommits,
            text: "\(unpushed) commit\(unpushed == 1 ? " exists" : "s exist") only in this folder (detached HEAD)"
          ))
        } else if hostKind.isLocalOnly {
          reasons.append(LaneDeleteRiskReason(
            kind: .unpushed,
            text: "\(unpushed) commit\(unpushed == 1 ? " is" : "s are") only on this branch"
          ))
        } else if hostKind == .daex {
          reasons.append(LaneDeleteRiskReason(
            kind: .unpushed,
            text: "\(unpushed) commit\(unpushed == 1 ? " isn’t" : "s aren’t") synced to \(Brand.name)"
          ))
        } else {
          reasons.append(LaneDeleteRiskReason(
            kind: .unpushed,
            text: "\(unpushed) commit\(unpushed == 1 ? " isn’t" : "s aren’t") pushed to \(hostLabel)"
          ))
        }
      }

      let activeChats = risk.activeChatCount ?? 0
      let activePtys = risk.activePtyCount ?? 0
      if activeChats > 0 || activePtys > 0 {
        let text: String
        if activeChats > 0 && activePtys > 0 {
          text = "\(activeChats) running chat\(activeChats == 1 ? "" : "s") and \(activePtys) terminal\(activePtys == 1 ? "" : "s") will stop"
        } else if activeChats > 0 {
          text = "\(activeChats) running chat\(activeChats == 1 ? "" : "s") will stop"
        } else {
          text = "\(activePtys) running terminal\(activePtys == 1 ? "" : "s") will stop"
        }
        reasons.append(LaneDeleteRiskReason(kind: .running, text: text))
      }
    }

    var remoteList: [String] = []
    if !hostKind.isLocalOnly {
      if deleteRemoteBranch {
        let primary = normalizedPrBranchName(risk?.branchRef ?? branchName ?? "")
        remoteList.append(primary.isEmpty ? "this branch" : primary)
      }
      for extra in extraRemoteBranches where !remoteList.contains(extra) {
        remoteList.append(extra)
      }
      if !remoteList.isEmpty {
        hasRemote = true
        let text = remoteList.count == 1
          ? "Permanently deletes origin/\(remoteList[0]) on \(hostLabel)"
          : "Permanently deletes \(remoteList.count) branches on \(hostLabel)"
        reasons.append(LaneDeleteRiskReason(kind: .remoteBranch, text: text))
      }
    }

    let recovery: LaneDeleteRecovery
    if hasUnsaved || hasUnknown {
      recovery = hasRemote ? .mixedRemotePermanent : .kept30Days
    } else if hasRemote {
      recovery = .noCopy
    } else {
      recovery = .none
    }

    let unpushedForSig = deleteLocalBranch ? (risk?.unpushedCommitCount ?? 0) : (risk?.folderOnlyCommitCount ?? 0)
    let filesForSig = (risk?.changedFiles ?? []).sorted().joined(separator: "\u{1F}")
    let signatureParts: [String] = [
      "hard:\(hard.map(\.kind.rawValue).joined(separator: ","))",
      "failed:\(checkFailed ? 1 : 0)",
      "dirty:\(risk?.dirty == true ? 1 : 0)",
      "fc:\(risk?.changedFileCount ?? risk?.changedFiles?.count ?? 0)",
      "files:\(filesForSig)",
      "mm:\(hasMismatch ? 1 : 0)",
      "co:\(normalizedPrBranchName(risk?.checkedOutBranchRef ?? ""))",
      "br:\(normalizedPrBranchName(risk?.branchRef ?? branchName ?? ""))",
      "up:\(unpushedForSig)",
      "uu:\((deleteLocalBranch && !hostKind.isLocalOnly && risk?.unpushedUnchecked == true) ? 1 : 0)",
      "ac:\(risk?.activeChatCount ?? 0)",
      "ap:\(risk?.activePtyCount ?? 0)",
      "rm:\(remoteList.sorted().joined(separator: ","))",
    ]

    return LaneDeleteRowAssessment(
      hardBlockers: hard,
      reasons: reasons,
      recovery: recovery,
      remoteHostKind: hostKind,
      hasUnsavedOrUnknown: hasUnsaved || hasUnknown,
      hasBranchMismatch: hasMismatch,
      riskSignature: signatureParts.joined(separator: "|")
    )
  }

  /// Evaluates a DAEX Cloud lane row.
  static func cloud(
    laneName: String,
    unpushed: Bool?,
    asleep: Bool,
    copyKept: Bool = false,
    missingChatsNote: String? = nil,
    remoteHostKind: LaneDeleteRemoteHostKind = .github
  ) -> LaneDeleteRowAssessment {
    var reasons: [LaneDeleteRiskReason] = []
    let hostLabel = remoteHostKind.displayName ?? "GitHub"

    if unpushed == true {
      reasons.append(LaneDeleteRiskReason(
        kind: .unpushed,
        text: remoteHostKind == .daex
          ? "This cloud lane has work that isn’t synced to \(Brand.name)"
          : "This cloud lane has work that isn’t on \(hostLabel)"
      ))
    } else if unpushed == nil {
      reasons.append(LaneDeleteRiskReason(
        kind: asleep ? .asleep : .unchecked,
        text: asleep
          ? "\(laneName) is asleep, so \(Brand.name) can’t check whether all work is on \(hostLabel)"
          : "\(Brand.name) couldn’t verify whether all work is on \(hostLabel)"
      ))
    }

    if let missingChatsNote, !missingChatsNote.isEmpty {
      reasons.append(LaneDeleteRiskReason(kind: .asleep, text: missingChatsNote))
    }

    guard !reasons.isEmpty else { return .clean }
    let unpushedTag = unpushed == true ? "1" : (unpushed == false ? "0" : "nil")
    let signature = "cloud|up:\(unpushedTag)|asleep:\(asleep ? 1 : 0)|copy:\(copyKept ? 1 : 0)|miss:\(missingChatsNote ?? "")|host:\(remoteHostKind.rawValue)"
    return LaneDeleteRowAssessment(
      hardBlockers: [],
      reasons: reasons,
      recovery: copyKept ? .kept30DaysOnComputer : .noCopy,
      remoteHostKind: remoteHostKind,
      hasUnsavedOrUnknown: true,
      hasBranchMismatch: false,
      riskSignature: signature
    )
  }

  /// Evaluates a gone-computer saved chats row where deletion is permanent.
  static func goneChats(count: Int) -> LaneDeleteRowAssessment {
    guard count > 0 else { return .clean }
    return LaneDeleteRowAssessment(
      hardBlockers: [],
      reasons: [
        LaneDeleteRiskReason(
          kind: .permanentChats,
          text: "Its computer was deleted. Deleting \(count == 1 ? "this saved chat" : "these \(count) saved chats") is permanent."
        ),
      ],
      recovery: .noCopy,
      remoteHostKind: .github,
      hasUnsavedOrUnknown: false,
      hasBranchMismatch: false,
      riskSignature: "gone|\(count)"
    )
  }
}

/// A delete's tick. `on` nil: what it stands for differs.
struct LaneDeleteTick: View {
  let on: Bool?
  /// Where only the button is red.
  var quiet = false

  var body: some View {
    Image(systemName: on == true ? "checkmark.square.fill" : (on == nil ? "minus.square.fill" : "square"))
      .font(.callout.weight(.semibold))
      .foregroundStyle(on == false ? ADEColor.textMuted : quiet ? ADEColor.textSecondary : ADEColor.danger)
      .accessibilityHidden(true)
  }
}

/// Host-aware icon for remote branch deletion: GitHub mark for GitHub, Cloud SF Symbol for DAEX/other Git.
struct LaneDeleteRemoteHostIcon: View {
  let hostKind: LaneDeleteRemoteHostKind
  var size: CGFloat = 13

  var body: some View {
    if hostKind.isGithub {
      Image("ProviderGitHub")
        .renderingMode(.template)
        .resizable()
        .scaledToFit()
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    } else {
      Image(systemName: "cloud")
        .font(.system(size: size, weight: .medium))
        .accessibilityHidden(true)
    }
  }
}

/// Usage badge showing whether a branch is exclusive to this lane, shared with another lane, or protected.
struct LaneDeleteBranchBadge: View {
  let branch: LaneDeleteBranchInfo

  var body: some View {
    if branch.isProtected == true {
      pill(text: "Protected", icon: "lock.fill", foreground: ADEColor.textMuted, background: ADEKit.track.opacity(0.8))
    } else if !branch.otherLaneNames.isEmpty {
      let first = branch.otherLaneNames[0]
      let label = branch.otherLaneNames.count == 1 ? "Used by \(first)" : "Used by \(first) +\(branch.otherLaneNames.count - 1)"
      pill(text: label, icon: "exclamationmark.triangle.fill", foreground: ADEColor.warningText, background: ADEColor.warning.opacity(0.14))
    } else if branch.otherLanesUnchecked == true {
      pill(text: "Usage unverified", icon: "exclamationmark.triangle.fill", foreground: ADEColor.warningText, background: ADEColor.warning.opacity(0.14))
    } else {
      pill(text: "Only this lane", icon: nil, foreground: ADEColor.successText, background: ADEColor.success.opacity(0.13))
    }
  }

  private func pill(text: String, icon: String?, foreground: Color, background: Color) -> some View {
    HStack(spacing: 3) {
      if let icon {
        Image(systemName: icon)
          .font(.system(size: 9, weight: .semibold))
      }
      Text(text)
        .font(.caption2.weight(.medium))
        .lineLimit(1)
    }
    .foregroundStyle(foreground)
    .padding(.horizontal, 6)
    .padding(.vertical, 2)
    .background(background, in: Capsule())
  }
}

/// Compact external link to open a branch on GitHub.
struct LaneDeleteOpenGithubLink: View {
  let urlString: String
  let branchName: String
  var compact = false

  var body: some View {
    if let url = URL(string: urlString) {
      Link(destination: url) {
        HStack(spacing: 3) {
          Text(compact ? "GitHub" : "Open on GitHub")
            .font(.caption2.weight(.semibold))
          Image(systemName: "arrow.up.right.square")
            .font(.system(size: 10, weight: .semibold))
        }
        .foregroundStyle(ADEColor.accentText)
        .padding(.horizontal, 7)
        .padding(.vertical, 3)
        .background(ADEColor.accent.opacity(0.10), in: Capsule())
      }
      .buttonStyle(.plain)
      .accessibilityLabel("Open \(branchName) on GitHub")
    }
  }
}

/// Per-row warnings, hard blockers, inline errors, and file-list viewer.
/// - `.standalone`: full `1pt` hairline bordered container (Single Lane & Cloud Lane) — NO left yellow stripe.
/// - `.inline`: open indented flow directly inside a multi-lane / Lead row — ZERO nested box or fill.
/// Clicking Delete IS the confirmation — there is NO "Discard these changes" checkbox.
struct LaneDeleteRiskCallout: View {
  enum Style { case standalone, inline }

  let laneName: String
  let assessment: LaneDeleteRowAssessment
  var style: Style = .inline
  var inlineError: String?
  var disabled = false
  var onUnselect: (() -> Void)?
  var onCheckAgain: (() -> Void)?
  var onOpenDeletedSettings: (() -> Void)?

  @State private var showFiles = false

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      if let inlineError, !inlineError.isEmpty {
        errorView(inlineError)
      }

      if assessment.isHardBlocked {
        ForEach(assessment.hardBlockers) { blocker in
          hardBlockerView(blocker)
        }
      } else if !assessment.reasons.isEmpty {
        warningsView
      }
    }
  }

  @ViewBuilder
  private func errorView(_ message: String) -> some View {
    let content = VStack(alignment: .leading, spacing: 6) {
      HStack(alignment: .top, spacing: 8) {
        Image(systemName: "xmark.octagon.fill")
          .font(.footnote)
          .foregroundStyle(ADEColor.danger)
          .padding(.top, 1)
          .accessibilityHidden(true)
        VStack(alignment: .leading, spacing: 2) {
          if style == .standalone {
            Text("Couldn’t delete \(laneName)")
              .font(.footnote.weight(.semibold))
              .foregroundStyle(ADEColor.textPrimary)
          }
          Text(message)
            .font(.caption)
            .foregroundStyle(style == .inline ? ADEColor.dangerText : ADEColor.textSecondary)
            .fixedSize(horizontal: false, vertical: true)
        }
      }
      if onUnselect != nil || onCheckAgain != nil {
        HStack(spacing: 12) {
          if let onUnselect {
            Button("Unselect", action: onUnselect)
              .font(.caption.weight(.semibold))
              .foregroundStyle(ADEColor.accentText)
              .disabled(disabled)
          }
          if let onCheckAgain {
            Button {
              onCheckAgain()
            } label: {
              Label("Check again", systemImage: "arrow.clockwise")
                .font(.caption.weight(.medium))
            }
            .foregroundStyle(ADEColor.textSecondary)
            .disabled(disabled)
          }
        }
        .padding(.leading, 22)
      }
    }

    if style == .standalone {
      standaloneCard(tint: ADEColor.danger) { content }
    } else {
      content
        .frame(maxWidth: .infinity, alignment: .leading)
    }
  }

  @ViewBuilder
  private func hardBlockerView(_ blocker: LaneDeleteHardBlocker) -> some View {
    let content = VStack(alignment: .leading, spacing: 6) {
      HStack(alignment: .top, spacing: 8) {
        Image(systemName: "hand.raised.fill")
          .font(.footnote)
          .foregroundStyle(ADEColor.danger)
          .padding(.top, 1)
          .accessibilityHidden(true)
        VStack(alignment: .leading, spacing: 2) {
          Text(blocker.title)
            .font(.footnote.weight(.semibold))
            .foregroundStyle(ADEColor.textPrimary)
          Text(blocker.detail)
            .font(.caption)
            .foregroundStyle(ADEColor.textSecondary)
        }
        .fixedSize(horizontal: false, vertical: true)
      }
      HStack(spacing: 14) {
        if let onUnselect {
          Button("Unselect lane", action: onUnselect)
            .font(.caption.weight(.semibold))
            .foregroundStyle(ADEColor.accentText)
            .disabled(disabled)
        }
        if blocker.canCheckAgain, let onCheckAgain {
          Button {
            onCheckAgain()
          } label: {
            Label("Check again", systemImage: "arrow.clockwise")
              .font(.caption.weight(.medium))
          }
          .foregroundStyle(ADEColor.textSecondary)
          .disabled(disabled)
        }
      }
      .padding(.leading, 22)
    }

    if style == .standalone {
      standaloneCard(tint: ADEColor.danger) { content }
    } else {
      content
        .frame(maxWidth: .infinity, alignment: .leading)
    }
  }

  @ViewBuilder
  private var warningsView: some View {
    let content = VStack(alignment: .leading, spacing: style == .standalone ? 8 : 5) {
      ForEach(assessment.reasons) { reason in
        VStack(alignment: .leading, spacing: 4) {
          HStack(alignment: .firstTextBaseline, spacing: 7) {
            reasonGlyph(reason.kind)
              .frame(width: 15, alignment: .center)
            Text(reason.text)
              .font(style == .standalone ? .footnote.weight(.medium) : .caption.weight(.medium))
              .foregroundStyle(reasonTextColor(reason.kind))
              .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 4)
            if reason.kind == .dirty, !reason.changedFiles.isEmpty {
              Button(showFiles ? "Hide files" : "View files") {
                withAnimation(.smooth(duration: 0.2)) { showFiles.toggle() }
              }
              .font(.caption.weight(.semibold))
              .foregroundStyle(ADEColor.accentText)
              .buttonStyle(.plain)
            } else if reason.canCheckAgain, let onCheckAgain {
              Button {
                onCheckAgain()
              } label: {
                Label("Check again", systemImage: "arrow.clockwise")
                  .font(.caption.weight(.medium))
              }
              .foregroundStyle(ADEColor.accentText)
              .buttonStyle(.plain)
              .disabled(disabled)
            }
          }

          if reason.kind == .dirty, showFiles, !reason.changedFiles.isEmpty {
            VStack(alignment: .leading, spacing: 2) {
              ForEach(Array(reason.changedFiles.prefix(20)), id: \.self) { file in
                Text(file)
                  .font(.caption2.monospaced())
                  .foregroundStyle(ADEColor.textSecondary)
                  .lineLimit(2)
                  .truncationMode(.middle)
              }
              if reason.changedFiles.count > 20 {
                Text("and \(reason.changedFiles.count - 20) more")
                  .font(.caption2)
                  .foregroundStyle(ADEColor.textMuted)
              } else if let total = reason.fileCount, total > reason.changedFiles.count {
                Text("Showing first \(reason.changedFiles.count) of \(total) files")
                  .font(.caption2)
                  .foregroundStyle(ADEColor.textMuted)
              }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 7)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(ADEKit.track.opacity(0.55), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .padding(.leading, 22)
          }
        }
      }

      if assessment.recovery != .none {
        if style == .standalone {
          Rectangle()
            .fill(ADEKit.rule)
            .frame(height: 0.75)
            .padding(.vertical, 1)
        }
        recoveryLine
      }
    }

    if style == .standalone {
      let hasCritical = assessment.reasons.contains { $0.kind == .remoteBranch || $0.kind == .permanentChats }
      standaloneCard(tint: hasCritical && !assessment.hasUnsavedOrUnknown ? ADEColor.danger : ADEColor.warning) { content }
    } else {
      content
        .frame(maxWidth: .infinity, alignment: .leading)
    }
  }

  @ViewBuilder
  private func reasonGlyph(_ kind: LaneDeleteRiskReason.Kind) -> some View {
    switch kind {
    case .dirty:
      Image(systemName: "doc.text.fill")
        .font(.caption2)
        .foregroundStyle(ADEColor.warningText)
        .accessibilityHidden(true)
    case .branchMismatch:
      Image(systemName: "arrow.triangle.branch")
        .font(.caption2.weight(.semibold))
        .foregroundStyle(ADEColor.warningText)
        .accessibilityHidden(true)
    case .unpushed, .folderOnlyCommits, .githubUnreachable:
      Image(systemName: "arrow.up.circle.fill")
        .font(.caption2)
        .foregroundStyle(ADEColor.warningText)
        .accessibilityHidden(true)
    case .running:
      Image(systemName: "bolt.fill")
        .font(.caption2)
        .foregroundStyle(ADEColor.workingText)
        .accessibilityHidden(true)
    case .remoteBranch:
      LaneDeleteRemoteHostIcon(hostKind: assessment.remoteHostKind, size: 12)
        .foregroundStyle(ADEColor.danger)
    case .permanentChats:
      Image(systemName: "exclamationmark.triangle.fill")
        .font(.caption2)
        .foregroundStyle(ADEColor.danger)
        .accessibilityHidden(true)
    case .asleep, .unchecked:
      Image(systemName: "exclamationmark.triangle.fill")
        .font(.caption2)
        .foregroundStyle(ADEColor.warningText)
        .accessibilityHidden(true)
    }
  }

  private func reasonTextColor(_ kind: LaneDeleteRiskReason.Kind) -> Color {
    switch kind {
    case .remoteBranch, .permanentChats: return ADEColor.dangerText
    case .running: return ADEColor.textPrimary
    default: return style == .standalone ? ADEColor.textPrimary : ADEColor.textSecondary
    }
  }

  @ViewBuilder
  private var recoveryLine: some View {
    let hostLabel = assessment.remoteHostKind.displayName ?? "remote"
    switch assessment.recovery {
    case .none:
      EmptyView()
    case .kept30Days:
      HStack(alignment: .firstTextBaseline, spacing: 7) {
        Image(systemName: "checkmark.shield.fill")
          .font(.caption2)
          .foregroundStyle(ADEColor.successText)
          .frame(width: 15, alignment: .center)
          .accessibilityHidden(true)
        if let onOpenDeletedSettings {
          Button(action: onOpenDeletedSettings) {
            (Text("Saved 30 days in ")
              .foregroundStyle(ADEColor.textSecondary)
              + Text("Settings › Deleted & Archived")
              .foregroundStyle(ADEColor.textPrimary)
              .underline())
              .font(.caption)
              .multilineTextAlignment(.leading)
          }
          .buttonStyle(.plain)
          .disabled(disabled)
        } else {
          Text("Saved 30 days in Settings › Deleted & Archived.")
            .font(.caption)
            .foregroundStyle(ADEColor.textSecondary)
        }
      }
    case .kept30DaysOnComputer:
      HStack(alignment: .firstTextBaseline, spacing: 7) {
        Image(systemName: "checkmark.shield.fill")
          .font(.caption2)
          .foregroundStyle(ADEColor.successText)
          .frame(width: 15, alignment: .center)
          .accessibilityHidden(true)
        Text("Saved 30 days — restore on your computer in Settings › Deleted & Archived.")
          .font(.caption)
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
      }
    case .mixedRemotePermanent:
      HStack(alignment: .firstTextBaseline, spacing: 7) {
        Image(systemName: "checkmark.shield.fill")
          .font(.caption2)
          .foregroundStyle(ADEColor.successText)
          .frame(width: 15, alignment: .center)
          .accessibilityHidden(true)
        Text("Local work saved 30 days in Settings › Deleted & Archived. Deleting on \(hostLabel) is permanent.")
          .font(.caption)
          .foregroundStyle(ADEColor.textSecondary)
          .fixedSize(horizontal: false, vertical: true)
      }
    case .noCopy:
      HStack(alignment: .firstTextBaseline, spacing: 7) {
        Image(systemName: "exclamationmark.triangle.fill")
          .font(.caption2)
          .foregroundStyle(ADEColor.danger)
          .frame(width: 15, alignment: .center)
          .accessibilityHidden(true)
        Text("Permanent — can’t be undone.")
          .font(.caption)
          .foregroundStyle(ADEColor.dangerText)
      }
    }
  }

  private func standaloneCard<Content: View>(tint: Color, @ViewBuilder content: () -> Content) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      content()
    }
    .padding(12)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(tint.opacity(0.07), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    .overlay {
      RoundedRectangle(cornerRadius: 12, style: .continuous)
        .strokeBorder(tint.opacity(0.28), lineWidth: 1)
    }
  }
}

/// Single-lane "What gets deleted" section (mirrors approved Desktop single-lane design):
/// - Header bar with "What gets deleted" + "Select all" / "Unselect all"
/// - Worktree folder row with bare icon (no disabled checkbox) + "Archive instead" action
/// - Single branch: stacked explicit "Local branch" + "Delete branch on GitHub / DAEX" rows
/// - Multi-branch or switched checkout: per-branch "Delete local" + "[GitHub/Cloud icon] Delete on GitHub / DAEX"
struct LaneDeleteSingleTargetsView: View {
  let worktreePath: String
  let risk: LaneDeleteRisk
  let fallbackBranch: String
  let deleteLocalBranch: Bool
  let deleteRemoteBranch: Bool
  let extraBranches: LaneDeleteExtraBranches
  var disabled = false
  var onSetLocalBranch: (Bool) -> Void
  var onSetRemoteBranch: (Bool) -> Void
  var onSetExtraBranch: (String, LaneDeleteExtraBranches.Scope, Bool) -> Void
  var onSwitchToArchive: (() -> Void)?

  private var hostKind: LaneDeleteRemoteHostKind { risk.resolvedRemoteHostKind }
  private var branches: [LaneDeleteBranchInfo] { risk.effectiveBranches(fallbackBranch: fallbackBranch) }
  private var singleBranch: LaneDeleteBranchInfo? {
    branches.count == 1 && risk.branchMismatch != true ? branches[0] : nil
  }

  private func isSelected(_ branch: LaneDeleteBranchInfo, scope: LaneDeleteExtraBranches.Scope) -> Bool {
    if branch.isLaneBranch == true {
      return scope == .local ? deleteLocalBranch : deleteRemoteBranch
    }
    return scope == .local ? extraBranches.local.contains(branch.name) : extraBranches.remote.contains(branch.name)
  }

  private func setSelected(_ branch: LaneDeleteBranchInfo, scope: LaneDeleteExtraBranches.Scope, on: Bool) {
    if branch.isLaneBranch == true {
      if scope == .local { onSetLocalBranch(on) } else { onSetRemoteBranch(on) }
    } else {
      onSetExtraBranch(branch.name, scope, on)
    }
  }

  private func remoteAvailable(for branch: LaneDeleteBranchInfo) -> Bool {
    guard !hostKind.isLocalOnly, branch.isProtected != true, branch.existsRemote == true else { return false }
    if branch.isLaneBranch == true { return risk.remoteBranchBlocked == nil }
    return true
  }

  private var toggleableTargets: [(LaneDeleteBranchInfo, LaneDeleteExtraBranches.Scope)] {
    var out: [(LaneDeleteBranchInfo, LaneDeleteExtraBranches.Scope)] = []
    for branch in branches where branch.isProtected != true && branch.otherLaneNames.isEmpty {
      if branch.existsLocal != false {
        out.append((branch, .local))
      }
      if remoteAvailable(for: branch) {
        out.append((branch, .remote))
      }
    }
    return out
  }

  private var allSelected: Bool {
    !toggleableTargets.isEmpty && toggleableTargets.allSatisfy { isSelected($0.0, scope: $0.1) }
  }

  private var someSelected: Bool {
    toggleableTargets.contains { isSelected($0.0, scope: $0.1) }
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack {
        Text("What gets deleted")
          .font(.footnote.weight(.semibold))
          .foregroundStyle(ADEColor.textSecondary)
        Spacer(minLength: 0)
        if toggleableTargets.count > 1 {
          Button {
            let next = !allSelected
            for (branch, scope) in toggleableTargets {
              setSelected(branch, scope: scope, on: next)
            }
          } label: {
            HStack(spacing: 5) {
              LaneDeleteTick(on: allSelected ? true : (someSelected ? nil : false), quiet: true)
              Text(allSelected ? "Unselect all" : "Select all")
                .font(.caption.weight(.semibold))
                .foregroundStyle(ADEColor.textSecondary)
            }
          }
          .buttonStyle(.plain)
          .disabled(disabled)
        }
      }
      .padding(.horizontal, 4)

      VStack(spacing: 0) {
        worktreeRow

        if let branch = singleBranch {
          rule
          singleBranchLocalRow(branch)
          if remoteAvailable(for: branch) {
            rule
            singleBranchRemoteRow(branch)
          }
        } else if !branches.isEmpty {
          if risk.branchMismatch == true, let rawChecked = risk.checkedOutBranchRef {
            let expected = normalizedPrBranchName(risk.branchRef ?? fallbackBranch)
            let actual = normalizedPrBranchName(rawChecked)
            if !expected.isEmpty && !actual.isEmpty {
              let deletesActual = extraBranches.local.contains(actual)
              let deletesOriginal = deleteLocalBranch
              rule
              HStack(alignment: .top, spacing: 6) {
                Image(systemName: "arrow.triangle.branch")
                  .font(.caption.weight(.semibold))
                  .foregroundStyle(ADEColor.warningText)
                (Text("Branch switched: this folder is on ")
                  .foregroundStyle(ADEColor.textSecondary)
                  + Text(actual).font(.caption.monospaced()).foregroundStyle(ADEColor.textPrimary)
                  + Text(", not the lane’s original branch ").foregroundStyle(ADEColor.textSecondary)
                  + Text(expected).font(.caption.monospaced()).foregroundStyle(ADEColor.textPrimary)
                  + (deletesActual && deletesOriginal
                    ? (Text(". Delete removes ").foregroundStyle(ADEColor.textSecondary)
                      + Text(actual).font(.caption.monospaced()).foregroundStyle(ADEColor.textPrimary)
                      + Text(" and ").foregroundStyle(ADEColor.textSecondary)
                      + Text(expected).font(.caption.monospaced()).foregroundStyle(ADEColor.textPrimary)
                      + Text(".").foregroundStyle(ADEColor.textSecondary))
                    : deletesActual
                      ? (Text(". Delete removes ").foregroundStyle(ADEColor.textSecondary)
                        + Text(actual).font(.caption.monospaced()).foregroundStyle(ADEColor.textPrimary)
                        + Text("; ").foregroundStyle(ADEColor.textSecondary)
                        + Text(expected).font(.caption.monospaced()).foregroundStyle(ADEColor.textPrimary)
                        + Text(" stays unless you also select it below.").foregroundStyle(ADEColor.textSecondary))
                      : deletesOriginal
                        ? (Text(". Delete removes ").foregroundStyle(ADEColor.textSecondary)
                          + Text(expected).font(.caption.monospaced()).foregroundStyle(ADEColor.textPrimary)
                          + Text("; ").foregroundStyle(ADEColor.textSecondary)
                          + Text(actual).font(.caption.monospaced()).foregroundStyle(ADEColor.textPrimary)
                          + Text(" stays.").foregroundStyle(ADEColor.textSecondary))
                        : Text(". Neither branch is selected — choose below if you want to delete one.").foregroundStyle(ADEColor.textSecondary)))
                  .font(.caption)
                  .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
              }
              .padding(.horizontal, 12)
              .padding(.vertical, 9)
              .background(ADEColor.warning.opacity(0.06))
            }
          }

          ForEach(branches) { branch in
            rule
            multiBranchRow(branch)
          }
        }
      }
      .adeKitCard(padding: nil)
    }
  }

  private var rule: some View {
    Rectangle().fill(ADEKit.rule).frame(height: 0.75)
  }

  private var worktreeRow: some View {
    HStack(alignment: .center, spacing: 10) {
      Image(systemName: "checkmark")
        .font(.caption.weight(.bold))
        .foregroundStyle(ADEColor.danger)
        .frame(width: 18)
        .accessibilityHidden(true)
      Image(systemName: "folder")
        .font(.subheadline)
        .foregroundStyle(ADEColor.danger)
        .frame(width: 18)
        .accessibilityHidden(true)
      VStack(alignment: .leading, spacing: 2) {
        Text("Worktree folder")
          .font(.footnote.weight(.semibold))
          .foregroundStyle(ADEColor.textPrimary)
        Text(worktreePath.isEmpty ? "Removes the local working folder." : worktreePath)
          .font(worktreePath.isEmpty ? .caption : .caption2.monospaced())
          .foregroundStyle(ADEColor.textMuted)
          .lineLimit(1)
          .truncationMode(.middle)
      }
      Spacer(minLength: 4)
      if let onSwitchToArchive {
        Button("Archive instead", action: onSwitchToArchive)
          .font(.caption.weight(.semibold))
          .foregroundStyle(ADEColor.accentText)
          .buttonStyle(.plain)
          .disabled(disabled)
      }
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 11)
  }

  private func singleBranchLocalRow(_ branch: LaneDeleteBranchInfo) -> some View {
    let localDisabled = disabled || branch.isProtected == true || branch.existsLocal == false
    let localOn = isSelected(branch, scope: .local)
    let hasRemote = remoteAvailable(for: branch)

    return HStack(alignment: .center, spacing: 10) {
      Button {
        setSelected(branch, scope: .local, on: !localOn)
      } label: {
        HStack(alignment: .center, spacing: 10) {
          if branch.isProtected == true {
            Image(systemName: "lock.fill")
              .font(.caption)
              .foregroundStyle(ADEColor.textMuted)
              .frame(width: 18)
          } else {
            LaneDeleteTick(on: localOn)
              .frame(width: 18)
              .opacity(localDisabled ? 0.45 : 1)
          }
          Image(systemName: "arrow.triangle.branch")
            .font(.subheadline)
            .foregroundStyle(localOn ? ADEColor.danger : ADEColor.textMuted)
            .frame(width: 18)
            .accessibilityHidden(true)
          VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 6) {
              Text("Local branch")
                .font(.footnote.weight(.semibold))
                .foregroundStyle(localDisabled ? ADEColor.textMuted : ADEColor.textPrimary)
              LaneDeleteBranchBadge(branch: branch)
            }
            Text(branch.name + (!hostKind.isLocalOnly && branch.existsRemote == false ? " · local only" : ""))
              .font(.caption2.monospaced())
              .foregroundStyle(ADEColor.textMuted)
              .lineLimit(1)
              .truncationMode(.middle)
          }
          Spacer(minLength: 0)
        }
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .disabled(localDisabled)
      .accessibilityLabel("Local branch, \(branch.name)")
      .accessibilityValue(localOn ? "On" : "Off")

      if hostKind.isGithub, let url = branch.githubUrl, !hasRemote {
        LaneDeleteOpenGithubLink(urlString: url, branchName: branch.name, compact: true)
      }
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 11)
  }

  private func singleBranchRemoteRow(_ branch: LaneDeleteBranchInfo) -> some View {
    let remoteOn = isSelected(branch, scope: .remote)

    return HStack(alignment: .center, spacing: 10) {
      Button {
        setSelected(branch, scope: .remote, on: !remoteOn)
      } label: {
        HStack(alignment: .center, spacing: 10) {
          LaneDeleteTick(on: remoteOn)
            .frame(width: 18)
            .opacity(disabled ? 0.45 : 1)
          LaneDeleteRemoteHostIcon(hostKind: hostKind, size: 15)
            .foregroundStyle(remoteOn ? ADEColor.danger : ADEColor.textMuted)
            .frame(width: 18)
          VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 6) {
              Text(hostKind.remoteCheckLabel)
                .font(.footnote.weight(.semibold))
                .foregroundStyle(ADEColor.textPrimary)
                .lineLimit(1)
              Text("Permanent")
                .font(.caption2.weight(.medium))
                .foregroundStyle(remoteOn ? ADEColor.dangerText : ADEColor.textMuted)
                .padding(.horizontal, 6)
                .padding(.vertical, 2)
                .background(
                  (remoteOn ? ADEColor.danger.opacity(0.14) : ADEKit.track.opacity(0.8)),
                  in: Capsule()
                )
            }
            Text("origin/\(branch.name)")
              .font(.caption2.monospaced())
              .foregroundStyle(ADEColor.textMuted)
              .lineLimit(1)
              .truncationMode(.middle)
          }
          Spacer(minLength: 0)
        }
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .disabled(disabled)
      .accessibilityLabel("\(hostKind.remoteRowTitle), origin/\(branch.name)")
      .accessibilityValue(remoteOn ? "On" : "Off")

      if hostKind.isGithub, let url = branch.githubUrl {
        LaneDeleteOpenGithubLink(urlString: url, branchName: branch.name, compact: true)
      }
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 11)
  }

  private func multiBranchRow(_ branch: LaneDeleteBranchInfo) -> some View {
    let localDisabled = disabled || branch.isProtected == true || branch.existsLocal == false
    let localOn = isSelected(branch, scope: .local)
    let hasRemote = remoteAvailable(for: branch)
    let remoteOn = hasRemote && isSelected(branch, scope: .remote)
    let anyOn = localOn || remoteOn

    return VStack(alignment: .leading, spacing: 6) {
      HStack(alignment: .center, spacing: 6) {
        Image(systemName: "arrow.triangle.branch")
          .font(.caption.weight(.semibold))
          .foregroundStyle(anyOn ? ADEColor.danger : ADEColor.textMuted)
          .accessibilityHidden(true)
        Text(branch.name)
          .font(.caption.monospaced().weight(.medium))
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(1)
          .truncationMode(.middle)
        Spacer(minLength: 4)
        if hostKind.isGithub, let url = branch.githubUrl {
          LaneDeleteOpenGithubLink(urlString: url, branchName: branch.name, compact: true)
        }
      }

      HStack(spacing: 6) {
        if branch.isCheckedOut == true && risk.branchMismatch == true {
          Text("Current branch")
            .font(.caption2.weight(.semibold))
            .foregroundStyle(ADEColor.workingText)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(ADEColor.info.opacity(0.14), in: Capsule())
        }
        if branch.isLaneBranch == true && risk.branchMismatch == true && branch.isCheckedOut != true {
          Text("Original branch")
            .font(.caption2.weight(.semibold))
            .foregroundStyle(ADEColor.textSecondary)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(ADEKit.track.opacity(0.8), in: Capsule())
        }
        LaneDeleteBranchBadge(branch: branch)
      }
      .padding(.leading, 20)

      if !branch.otherLaneNames.isEmpty {
        Text("In use by \(branch.otherLaneNames.joined(separator: ", ")) — deleting it affects that lane too.")
          .font(.caption)
          .foregroundStyle(ADEColor.warningText)
          .padding(.leading, 20)
          .fixedSize(horizontal: false, vertical: true)
      } else if branch.otherLanesUnchecked == true {
        Text("Couldn’t check whether another lane uses this branch.")
          .font(.caption)
          .foregroundStyle(ADEColor.warningText)
          .padding(.leading, 20)
          .fixedSize(horizontal: false, vertical: true)
      }

      if branch.isProtected == true {
        Text("Base branch — kept safe")
          .font(.caption)
          .foregroundStyle(ADEColor.textMuted)
          .padding(.leading, 20)
      } else {
        HStack(spacing: 16) {
          Button {
            setSelected(branch, scope: .local, on: !localOn)
          } label: {
            HStack(spacing: 6) {
              LaneDeleteTick(on: localOn)
              Text("Delete local")
                .font(.caption.weight(.medium))
                .foregroundStyle(localDisabled ? ADEColor.textMuted : ADEColor.textPrimary)
            }
            .padding(.vertical, 3)
            .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .disabled(localDisabled)
          .accessibilityLabel("Delete local branch \(branch.name)")
          .accessibilityValue(localOn ? "On" : "Off")

          if hasRemote {
            Button {
              setSelected(branch, scope: .remote, on: !remoteOn)
            } label: {
              HStack(spacing: 5) {
                LaneDeleteTick(on: remoteOn)
                LaneDeleteRemoteHostIcon(hostKind: hostKind, size: 12)
                  .foregroundStyle(remoteOn ? ADEColor.danger : ADEColor.textSecondary)
                Text(hostKind.remoteCheckLabel)
                  .font(.caption.weight(.medium))
                  .foregroundStyle(remoteOn ? ADEColor.dangerText : ADEColor.textPrimary)
              }
              .padding(.vertical, 3)
              .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(disabled)
            .accessibilityLabel("\(hostKind.remoteCheckLabel), origin/\(branch.name)")
            .accessibilityValue(remoteOn ? "On" : "Off")
          } else if !hostKind.isLocalOnly && branch.existsRemote == false {
            Text("Not on \(hostKind.displayName ?? "remote")")
              .font(.caption)
              .foregroundStyle(ADEColor.textMuted)
          } else if !hostKind.isLocalOnly && branch.existsRemote == nil {
            Text("Couldn’t check \(hostKind.displayName ?? "remote")")
              .font(.caption)
              .foregroundStyle(ADEColor.textMuted)
          }
        }
        .padding(.leading, 20)
      }
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 10)
  }
}

/// Open-flow per-lane branch selector rendered inside an expanded lane row in Delete Lead & Batch Manage.
/// ZERO nested card box, border, or tinted fill — clean indented hierarchy aligned under the lane name.
struct LaneDeleteBranchPickerRows: View {
  let risk: LaneDeleteRisk?
  let fallbackBranch: String?
  let deleteLocalBranch: Bool
  let deleteRemoteBranch: Bool
  let extraBranches: LaneDeleteExtraBranches
  var disabled = false
  var onSetLocalBranch: (Bool) -> Void
  var onSetRemoteBranch: (Bool) -> Void
  var onSetExtraBranch: (String, LaneDeleteExtraBranches.Scope, Bool) -> Void

  private var hostKind: LaneDeleteRemoteHostKind { risk?.resolvedRemoteHostKind ?? .github }
  private var branches: [LaneDeleteBranchInfo] {
    if let risk { return risk.effectiveBranches(fallbackBranch: fallbackBranch) }
    guard let fallbackBranch, !fallbackBranch.isEmpty else { return [] }
    return [LaneDeleteBranchInfo(
      name: normalizedPrBranchName(fallbackBranch),
      isLaneBranch: true,
      isCheckedOut: true,
      existsLocal: true,
      existsRemote: nil,
      otherLaneNames: []
    )]
  }

  private func isSelected(_ branch: LaneDeleteBranchInfo, scope: LaneDeleteExtraBranches.Scope) -> Bool {
    if branch.isLaneBranch == true {
      return scope == .local ? deleteLocalBranch : deleteRemoteBranch
    }
    return scope == .local ? extraBranches.local.contains(branch.name) : extraBranches.remote.contains(branch.name)
  }

  private func setSelected(_ branch: LaneDeleteBranchInfo, scope: LaneDeleteExtraBranches.Scope, on: Bool) {
    if branch.isLaneBranch == true {
      if scope == .local { onSetLocalBranch(on) } else { onSetRemoteBranch(on) }
    } else {
      onSetExtraBranch(branch.name, scope, on)
    }
  }

  private func remoteAvailable(for branch: LaneDeleteBranchInfo) -> Bool {
    guard !hostKind.isLocalOnly, branch.isProtected != true, branch.existsRemote == true else { return false }
    if branch.isLaneBranch == true { return risk?.remoteBranchBlocked == nil }
    return true
  }

  var body: some View {
    if !branches.isEmpty {
      VStack(alignment: .leading, spacing: 8) {
        Text(branches.count == 1 ? "Branch" : "Branches (\(branches.count))")
          .font(.caption.weight(.semibold))
          .foregroundStyle(ADEColor.textMuted)
        if risk?.branchMismatch == true, let rawChecked = risk?.checkedOutBranchRef {
          let expected = normalizedPrBranchName(risk?.branchRef ?? fallbackBranch ?? "")
          let actual = normalizedPrBranchName(rawChecked)
          if !expected.isEmpty && !actual.isEmpty {
            let deletesActual = extraBranches.local.contains(actual)
            let deletesOriginal = deleteLocalBranch
            let detail: String = if deletesActual && deletesOriginal {
              "Folder is on \(actual). Delete removes \(actual) and \(expected)."
            } else if deletesActual {
              "Folder is on \(actual). Delete removes \(actual); original \(expected) stays unless selected."
            } else if deletesOriginal {
              "Folder is on \(actual). Delete removes \(expected); \(actual) stays."
            } else {
              "Folder is on \(actual). Neither branch is selected — choose below if you want to delete one."
            }
            Text(detail)
              .font(.caption)
              .foregroundStyle(ADEColor.textSecondary)
              .fixedSize(horizontal: false, vertical: true)
          }
        }

        ForEach(branches) { branch in
          let localDisabled = disabled || branch.isProtected == true || branch.existsLocal == false
          let localOn = isSelected(branch, scope: .local)
          let hasRemote = remoteAvailable(for: branch)
          let remoteOn = hasRemote && isSelected(branch, scope: .remote)

          VStack(alignment: .leading, spacing: 5) {
            HStack(alignment: .center, spacing: 6) {
              Text(branch.name)
                .font(.caption.monospaced().weight(.medium))
                .foregroundStyle(ADEColor.textPrimary)
                .lineLimit(1)
                .truncationMode(.middle)
              Spacer(minLength: 4)
              if hostKind.isGithub, let url = branch.githubUrl {
                LaneDeleteOpenGithubLink(urlString: url, branchName: branch.name, compact: true)
              }
            }

            HStack(spacing: 6) {
              if branch.isCheckedOut == true && risk?.branchMismatch == true {
                Text("Current branch")
                  .font(.caption2.weight(.semibold))
                  .foregroundStyle(ADEColor.workingText)
                  .padding(.horizontal, 5)
                  .padding(.vertical, 1.5)
                  .background(ADEColor.info.opacity(0.14), in: Capsule())
              }
              if branch.isLaneBranch == true && risk?.branchMismatch == true && branch.isCheckedOut != true {
                Text("Original branch")
                  .font(.caption2.weight(.semibold))
                  .foregroundStyle(ADEColor.textSecondary)
                  .padding(.horizontal, 5)
                  .padding(.vertical, 1.5)
                  .background(ADEKit.track.opacity(0.8), in: Capsule())
              }
              LaneDeleteBranchBadge(branch: branch)
            }

            if !branch.otherLaneNames.isEmpty {
              Text("In use by \(branch.otherLaneNames.joined(separator: ", ")) — deleting it affects that lane too.")
                .font(.caption)
                .foregroundStyle(ADEColor.warningText)
                .fixedSize(horizontal: false, vertical: true)
            } else if branch.otherLanesUnchecked == true {
              Text("Couldn’t check whether another lane uses this branch.")
                .font(.caption)
                .foregroundStyle(ADEColor.warningText)
                .fixedSize(horizontal: false, vertical: true)
            }

            if branch.isProtected == true {
              Text("Base branch — kept safe")
                .font(.caption)
                .foregroundStyle(ADEColor.textMuted)
            } else {
              HStack(spacing: 14) {
                Button {
                  setSelected(branch, scope: .local, on: !localOn)
                } label: {
                  HStack(spacing: 6) {
                    LaneDeleteTick(on: localOn, quiet: true)
                    Text("Delete local")
                      .font(.caption.weight(.medium))
                      .foregroundStyle(localDisabled ? ADEColor.textMuted : ADEColor.textPrimary)
                  }
                  .padding(.vertical, 2)
                  .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(localDisabled)
                .accessibilityLabel("Delete local branch \(branch.name)")
                .accessibilityValue(localOn ? "On" : "Off")

                if hasRemote {
                  Button {
                    setSelected(branch, scope: .remote, on: !remoteOn)
                  } label: {
                    HStack(spacing: 5) {
                      LaneDeleteTick(on: remoteOn)
                      LaneDeleteRemoteHostIcon(hostKind: hostKind, size: 12)
                        .foregroundStyle(remoteOn ? ADEColor.danger : ADEColor.textSecondary)
                      Text(hostKind.remoteCheckLabel)
                        .font(.caption.weight(.medium))
                        .foregroundStyle(remoteOn ? ADEColor.dangerText : ADEColor.textPrimary)
                    }
                    .padding(.vertical, 2)
                    .contentShape(Rectangle())
                  }
                  .buttonStyle(.plain)
                  .disabled(disabled)
                  .accessibilityLabel("\(hostKind.remoteCheckLabel) \(branch.name)")
                  .accessibilityValue(remoteOn ? "On" : "Off")
                } else if !hostKind.isLocalOnly && branch.existsRemote == false {
                  Text("Not on \(hostKind.displayName ?? "remote")")
                    .font(.caption)
                    .foregroundStyle(ADEColor.textMuted)
                } else if !hostKind.isLocalOnly && branch.existsRemote == nil {
                  Text("Couldn’t check \(hostKind.displayName ?? "remote")")
                    .font(.caption)
                    .foregroundStyle(ADEColor.textMuted)
                }
              }
            }
          }
        }
      }
      .frame(maxWidth: .infinity, alignment: .leading)
    }
  }
}

/// Bigger, clearer bordered right-side dropdown button on multi-lane / Delete Lead rows.
struct LaneDeleteExpandButton: View {
  let label: String
  let isExpanded: Bool
  let accessibilityTitle: String
  let action: () -> Void

  var body: some View {
    Button(action: action) {
      HStack(spacing: 5) {
        Text(label)
          .font(.caption.weight(.medium))
          .foregroundStyle(ADEColor.textPrimary)
          .lineLimit(1)
        Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
          .font(.system(size: 10, weight: .semibold))
          .foregroundStyle(ADEColor.textSecondary)
      }
      .padding(.horizontal, 10)
      .frame(minHeight: 32)
      .background(
        isExpanded ? ADEKit.track.opacity(0.9) : ADEColor.surfaceBackground.opacity(0.85),
        in: RoundedRectangle(cornerRadius: 8, style: .continuous)
      )
      .overlay {
        RoundedRectangle(cornerRadius: 8, style: .continuous)
          .strokeBorder(ADEKit.rule, lineWidth: 1)
      }
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityLabel("\(isExpanded ? "Collapse" : "Expand") \(accessibilityTitle)")
    .accessibilityValue(isExpanded ? "Expanded" : "Collapsed")
  }
}

/// Legacy checklist enum & view preserved for contract compatibility (`WorkLeadDeleteModel.setSubagentDepth`).
struct LaneDeleteChecklist: View {
  enum Part: CaseIterable { case worktree, localBranch, remoteBranch }

  let localBranch: Bool?
  let remoteBranch: Bool?
  var branchLabel: String?
  var many = false
  var cloud = false
  var quiet = false
  var remoteBlocked: String?
  var showFolderNote = true
  let onToggle: (Part, _ on: Bool) -> Void

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      if showFolderNote {
        Text(
          cloud
            ? (many ? "Deletes the selected \(Brand.cloudName) computers and lanes." : "Deletes this \(Brand.cloudName) computer and lane.")
            : (many ? "Deletes the selected worktree folders. Archive instead to keep them." : "Deletes the worktree folder. Archive instead to keep it.")
        )
        .font(.caption)
        .foregroundStyle(ADEColor.textSecondary)
      }
    }
  }
}
