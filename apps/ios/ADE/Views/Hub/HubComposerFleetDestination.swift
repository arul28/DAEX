import SwiftUI

// The hub composer's destinations on machines other than the primary one: which
// machines offer projects, and the one flat project list the picker shows. A
// computer is only ever a choice of where to start, never a group of projects.

extension MachineFleet {
  /// Live machines other than the primary that have projects to offer.
  var composerDestinationMachines: [Machine] {
    machines.filter { $0.state == .live && !$0.projects.isEmpty }
  }
}

// MARK: - A new project from the first message

/// The destination of an account with no projects: the first message makes a
/// private project and starts on DAEX Cloud. Stands in for a project id.
let hubNewProjectId = "hub:new-project"
let hubNewProjectTitle = "New project"

private let hubProjectNameStopWords: Set<String> = [
  "a", "an", "and", "app", "application", "build", "can", "code", "create", "for",
  "from", "help", "i", "in", "into", "is", "it", "let", "lets", "make", "me", "my",
  "new", "of", "on", "or", "please", "project", "simple", "small", "some", "start",
  "that", "the", "this", "to", "want", "we", "with", "would", "you",
]

/// Pure: a short project name from the first message, by the desktop's rule
/// (`fallbackProjectNameFromPrompt`): up to four words that say something.
func hubProjectName(fromPrompt prompt: String) -> String {
  var text = WorkAttachmentTokenGrammar.stripTokens(in: prompt)
  for pattern in [#"```[\s\S]*?```"#, #"(?i)https?://\S+"#, #"[^A-Za-z0-9\s-]"#] {
    text = text.replacingOccurrences(of: pattern, with: " ", options: .regularExpression)
  }
  let words = text.lowercased()
    .split(whereSeparator: \.isWhitespace)
    .map { $0.trimmingCharacters(in: CharacterSet(charactersIn: "-")) }
    .filter { $0.count >= 2 && $0.contains(where: \.isLetter) }
  let meaningful = words.filter { !hubProjectNameStopWords.contains($0) }
  let slug = (meaningful.count >= 2 ? meaningful : words).prefix(4).joined(separator: "-")
    .replacingOccurrences(of: #"-{2,}"#, with: "-", options: .regularExpression)
    .prefix(48)
    .trimmingCharacters(in: CharacterSet(charactersIn: "-"))
  return ["", "untitled", "project", "new-project"].contains(slug) ? hubNewProjectTitle : slug
}

// MARK: - Project first, then the computer

/// One copy of a project the composer can send to: the primary's catalog
/// row, or the roster row of another live computer.
struct HubComposerCopy: Equatable, Identifiable {
  /// Nil for the primary machine.
  let machineKey: String?
  let machineName: String
  /// The account machine key, when the account lists the computer.
  let accountMachineKey: String?
  let project: MobileProjectSummary
  /// On an ADE Cloud lane computer: every one of them is the one ADE Cloud.
  var isCloud = false

  /// One computer can hold two folders of a project, and two computers can
  /// share a name: the folder on its computer is the identity.
  var id: String { "\(machineKey ?? "")|\(project.id)" }
}

/// One row of the composer's project list: an account project once, with
/// each live copy, or a folder that is not on the account (also once, with
/// its copy on each computer).
struct HubComposerProjectEntry: Identifiable, Equatable {
  let id: String
  let accountProjectId: String?
  let name: String
  let iconDataUrl: String?
  var copies: [HubComposerCopy]
}

/// Pure: one entry per account project (named by the account) and one per
/// folder that is not on the account, all by name. Copies of a loose folder
/// on other computers match as on the Hub: by repository, else by folder
/// name. Copies keep their order (the primary first).
func hubComposerProjectEntries(_ copies: [(copy: HubComposerCopy, accountProject: AccountProject?)]) -> [HubComposerProjectEntry] {
  var entries: [HubComposerProjectEntry] = []
  var indexByAccountId: [String: Int] = [:]
  var indexByFolderKey: [String: Int] = [:]
  for (copy, accountProject) in copies {
    if let accountProject {
      if let index = indexByAccountId[accountProject.id] {
        entries[index].copies.append(copy)
      } else {
        indexByAccountId[accountProject.id] = entries.count
        entries.append(HubComposerProjectEntry(
          id: accountProject.id,
          accountProjectId: accountProject.id,
          name: accountProject.shownName,
          iconDataUrl: accountProject.shownIcon(copy.project.iconDataUrl),
          copies: [copy]
        ))
      }
    } else {
      let key = workRepoIdentity(owner: copy.project.repoOwner, name: copy.project.repoName).map { "repo:\($0)" }
        ?? hubProjectFolderKey(copy.project.rootPath, displayName: copy.project.displayName).map { "folder:\($0)" }
      // Two folders on one computer are two projects.
      if let key, let index = indexByFolderKey[key],
         !entries[index].copies.contains(where: { $0.machineKey == copy.machineKey }) {
        entries[index].copies.append(copy)
        continue
      }
      if let key, indexByFolderKey[key] == nil { indexByFolderKey[key] = entries.count }
      entries.append(HubComposerProjectEntry(
        id: "local|\(copy.machineKey ?? "")|\(copy.project.id)",
        accountProjectId: nil,
        name: copy.project.displayName,
        iconDataUrl: copy.project.iconDataUrl,
        copies: [copy]
      ))
    }
  }
  return entries.enumerated().sorted { lhs, rhs in
    let order = lhs.element.name.localizedCaseInsensitiveCompare(rhs.element.name)
    return order == .orderedSame ? lhs.offset < rhs.offset : order == .orderedAscending
  }.map(\.element)
}

/// Pure: the copy a pick of `entry` starts on, in the Start-on order
/// (`resolveStartOn`): the computer this phone used last for the project,
/// else a main copy, the primary's first. On one computer its main copy
/// (`mainCopies`, one per computer) wins over its other folders.
func hubComposerDefaultCopy(
  _ entry: HubComposerProjectEntry,
  lastAccountMachineKey: String?,
  mainCopies: [AccountProjectCopy] = []
) -> HubComposerCopy? {
  func isMain(_ copy: HubComposerCopy) -> Bool {
    mainCopies.contains { $0.machineKey == copy.accountMachineKey && $0.checkoutId == copy.project.id }
  }
  if let lastAccountMachineKey {
    let onLast = entry.copies.filter { $0.accountMachineKey == lastAccountMachineKey }
    if let copy = onLast.first(where: isMain) ?? onLast.first { return copy }
  }
  let mains = entry.copies.filter(isMain)
  return mains.first { $0.machineKey == nil } ?? mains.first
    ?? entry.copies.first { $0.machineKey == nil } ?? entry.copies.first
}

/// Pure: the destinations a project offers, one per computer, with every
/// ADE Cloud lane computer folded into one ADE Cloud (the picked one when one
/// is, else the first). ADE Cloud comes right after this phone's own
/// computer, as in the Machines menu. Its lanes then list together
/// (`cloudLaneChoices`).
func hubComposerDestinationCopies(
  _ copies: [HubComposerCopy],
  isPicked: (HubComposerCopy) -> Bool
) -> [HubComposerCopy] {
  let cloud = copies.filter(\.isCloud)
  guard let representative = cloud.first(where: isPicked) ?? cloud.first else { return copies }
  var others = copies.filter { !$0.isCloud }
  let afterPrimary = others.lastIndex(where: { $0.machineKey == nil }).map { $0 + 1 } ?? 0
  others.insert(representative, at: afterPrimary)
  return others
}

/// The computers of the chosen project, as small chips under its row.
struct HubComposerStartOnChips: View {
  let copies: [HubComposerCopy]
  let isSelected: (HubComposerCopy) -> Bool
  let onPick: (HubComposerCopy) -> Void

  var body: some View {
    VStack(alignment: .leading, spacing: 5) {
      Text("Start on")
        .font(.system(size: 11.5, weight: .medium))
        .foregroundStyle(ADEColor.textMuted)
      ScrollView(.horizontal, showsIndicators: false) {
        HStack(spacing: 6) {
          ForEach(copies) { copy in
            let selected = isSelected(copy)
            Button {
              onPick(copy)
            } label: {
              HStack(spacing: 5) {
                Image(systemName: machineSymbol(machineKey: copy.machineKey, name: copy.machineName))
                  .font(.system(size: 10.5))
                Text(label(copy))
                  .font(.system(size: 12.5, weight: selected ? .semibold : .regular))
                  .lineLimit(1)
              }
              .foregroundStyle(selected ? ADEColor.accent : ADEColor.textSecondary)
              .padding(.horizontal, 9)
              .padding(.vertical, 5)
              .background(
                selected ? ADEColor.accent.opacity(0.12) : ADEKit.pressed,
                in: Capsule()
              )
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Start on \(label(copy))")
            .accessibilityAddTraits(selected ? .isSelected : [])
          }
        }
      }
    }
    .padding(.leading, 39)
    .padding(.trailing, 8)
    .padding(.bottom, 6)
  }

  /// The computer's name; with the folder too when that computer holds two
  /// folders of the project (or two computers share a name).
  private func label(_ copy: HubComposerCopy) -> String {
    let others = copies.filter { $0.id != copy.id && $0.machineName == copy.machineName }
    guard !others.isEmpty, let parts = Self.pathParts(copy) else { return copy.machineName }
    // The shortest path ending none of the others share ("ADE", else "Projects/ADE").
    let otherParts = others.compactMap(Self.pathParts)
    var count = 1
    while count < parts.count,
          otherParts.contains(where: { Array($0.suffix(count)) == Array(parts.suffix(count)) }) {
      count += 1
    }
    return "\(copy.machineName) · \(parts.suffix(count).joined(separator: "/"))"
  }

  private static func pathParts(_ copy: HubComposerCopy) -> [String]? {
    let parts = (copy.project.rootPath ?? "").split(whereSeparator: { $0 == "/" || $0 == "\\" }).map(String.init)
    return parts.isEmpty ? nil : parts
  }
}
