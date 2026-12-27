import SwiftUI

/// What the lane's own computer says that a delete takes (`lanes.getDeleteRisk`).
/// An older computer leaves out the optional facts.
struct LaneDeleteRisk: Decodable, Equatable {
  var branchRef: String?
  var dirty: Bool
  var unpushedCommitCount: Int?
  var remoteBranchExists: Bool?
  /// Nobody could compare the lane with GitHub.
  var unpushedUnchecked: Bool?
  var remoteBranchUnchecked: Bool?
  /// The commit that the remote branch was at. The delete holds to it.
  var remoteBranchCommit: String?
  var ignoredFiles: IgnoredFiles?

  struct IgnoredFiles: Decodable, Equatable {
    var names: [String]
    var more: Bool?
  }

  /// What is only in this lane, the most important first. Nil: nothing.
  var workFact: String? {
    var parts: [String] = []
    if dirty { parts.append("Uncommitted changes") }
    if unpushedUnchecked == true {
      parts.append(parts.isEmpty ? "Couldn’t check GitHub" : "couldn’t check GitHub")
    } else if let count = unpushedCommitCount, count > 0 {
      parts.append("\(count) commit\(count == 1 ? "" : "s") not on GitHub")
    }
    return parts.isEmpty ? nil : parts.joined(separator: ", ")
  }

  /// Why the remote branch can't be picked, or nil when it can.
  var remoteBranchBlocked: String? {
    if remoteBranchUnchecked == true { return "Couldn’t check the remote" }
    return remoteBranchExists == true ? nil : "Not on remote"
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

/// What goes with a lane: its worktree, its local branch and its remote
/// branch. The same rows in Manage lane and in Delete Lead.
struct LaneDeleteChecklist: View {
  enum Part: CaseIterable { case worktree, localBranch, remoteBranch }

  /// Nil: the lanes that these rows stand for differ.
  let worktree: Bool?
  let localBranch: Bool?
  let remoteBranch: Bool?
  var branchLabel: String?
  /// The rows stand for more lanes.
  var many = false
  /// The worktree always goes: a lane that keeps it is not deleted.
  var worktreeLocked = false
  /// The first two are on its own DAEX Cloud computer, which always goes.
  var cloud = false
  var quiet = false
  /// Why the remote branch can't be picked.
  var remoteBlocked: String?
  let onToggle: (Part, _ on: Bool) -> Void

  var body: some View {
    VStack(spacing: 0) {
      row(
        .worktree,
        title: "Worktree",
        subtitle: cloud
          ? (many ? "On their cloud computers, which are deleted too." : "On its cloud computer, which is deleted too.")
          : "Removes the working folder and \(Brand.name) registration.",
        symbol: "shippingbox",
        on: cloud ? true : worktree,
        locked: cloud || worktreeLocked
      )
      rule
      row(
        .localBranch,
        title: "Local branch",
        subtitle: cloud
          ? (many ? "On their cloud computers." : "On its cloud computer.")
          : branchLabel ?? "Deletes the git branch on \(many ? "their computers" : "its computer").",
        symbol: "arrow.triangle.branch",
        on: cloud ? true : localBranch,
        locked: cloud,
        mono: !cloud && branchLabel != nil
      )
      rule
      row(
        .remoteBranch,
        title: "Remote branch",
        subtitle: cloud
          ? "Stays. \(Brand.name) can’t delete it for a cloud lane yet."
          : remoteBlocked ?? branchLabel.map { "origin · \($0)" } ?? "Deletes the branch on the remote.",
        symbol: "cloud",
        on: cloud || remoteBlocked != nil ? false : remoteBranch,
        locked: cloud || remoteBlocked != nil,
        mono: !cloud && remoteBlocked == nil && branchLabel != nil
      )
    }
    .background(ADEKit.track.opacity(0.5), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
  }

  private var rule: some View {
    Rectangle().fill(ADEKit.rule).frame(height: 0.75)
  }

  private func row(
    _ part: Part,
    title: String,
    subtitle: String,
    symbol: String,
    on: Bool?,
    locked: Bool,
    mono: Bool = false
  ) -> some View {
    Button {
      onToggle(part, on != true)
    } label: {
      HStack(spacing: 10) {
        LaneDeleteTick(on: on, quiet: quiet)
          .opacity(locked ? 0.5 : 1)
        Image(systemName: symbol)
          .font(.caption.weight(.medium))
          .foregroundStyle(ADEColor.textMuted)
          .frame(minWidth: 22)
          .accessibilityHidden(true)
        VStack(alignment: .leading, spacing: 2) {
          Text(title)
            .font(.footnote.weight(.medium))
            .foregroundStyle(ADEColor.textPrimary)
          Text(subtitle)
            .font(mono ? .caption2.monospaced() : .caption)
            .foregroundStyle(ADEColor.textMuted)
            .lineLimit(mono ? 2 : nil)
            .truncationMode(.middle)
        }
        .multilineTextAlignment(.leading)
        Spacer(minLength: 0)
      }
      .padding(.horizontal, 12)
      .padding(.vertical, 10)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .disabled(locked)
    .accessibilityElement(children: .ignore)
    .accessibilityLabel("\(title), \(subtitle)")
    .accessibilityValue(on == nil ? "Mixed" : (on == true ? "On" : "Off"))
    .accessibilityAddTraits(on == true ? [.isButton, .isSelected] : .isButton)
  }
}
