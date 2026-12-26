import Foundation

// DAEX Cloud's Linux sizes, from the server's catalog (`CloudCatalog.sizes`):
// two kinds in up to four steps each. A size is named by one key: its tier
// (`small`), else its shape id (`c-4x16`). The key is split into the server's
// `sizeId` and `shapeId` only where a request is built (`cloudSizeFields`).

/// The two kinds of Linux computer; the raw value is the server's `type`.
enum CloudSizeKind: String, CaseIterable {
  case standard = "default"
  case full = "vm"

  var label: String { self == .full ? "Full" : "Standard" }
}

/// A computer's kind and shape, as the server reports it.
struct CloudComputerShape: Equatable {
  let type: String?
  let cpu: Int
  let memoryGb: Double

  var kind: CloudSizeKind? { cloudSizeKind(computerType: type) }
}

/// The kind of a computer's `type` (`cloudTierKindOf`); nil for a Mac, a kind no size has, or no type.
/// Only a computer of a known kind is ever restarted or moved to a size.
func cloudSizeKind(computerType: String?) -> CloudSizeKind? {
  switch computerType {
  case "vm": return .full
  case "default", "box": return .standard
  default: return nil
  }
}

/// Why nothing changed on a computer whose kind the server didn't say.
let cloudUnknownKindSentence = "\(Brand.cloudName) didn't say what kind of computer this is, so nothing changed."

private let cloudTierOrder: [(id: String, label: String, kind: CloudSizeKind, cpu: Int, memoryGb: Double)] = [
  ("small", "Small", .standard, 2, 4),
  ("medium", "Medium", .standard, 4, 8),
  ("large", "Large", .full, 4, 8),
  ("xlarge", "X-Large", .full, 4, 16),
]

/// A tier's name by its id ("X-Large"), fixed for the four tiers; nil for another id.
func cloudPhoneTierLabel(id: String) -> String? {
  cloudTierOrder.first { $0.id == id }?.label
}

/// The kind and shape a shape id spells ("c-4x16", "vm-8x32"); nil for anything else.
func cloudShape(ofId shapeId: String) -> CloudComputerShape? {
  let parts = shapeId.split(separator: "-", omittingEmptySubsequences: false)
  guard parts.count == 2, parts[0] == "c" || parts[0] == "vm" else { return nil }
  let numbers = parts[1].split(separator: "x", omittingEmptySubsequences: false)
  guard numbers.count == 2, let cpu = Int(numbers[0]), let memory = Int(numbers[1]), cpu > 0, memory > 0 else { return nil }
  return CloudComputerShape(type: parts[0] == "vm" ? "vm" : "default", cpu: cpu, memoryGb: Double(memory))
}

/// A size's kind and shape by its key (a tier or a shape id); nil for another word.
func cloudShape(ofKey key: String) -> CloudComputerShape? {
  guard let tier = cloudTierOrder.first(where: { $0.id == key }) else { return cloudShape(ofId: key) }
  return CloudComputerShape(type: tier.kind.rawValue, cpu: tier.cpu, memoryGb: tier.memoryGb)
}

func cloudSizeKind(key: String) -> CloudSizeKind? { cloudShape(ofKey: key)?.kind }

/// The key of a size a server record names (`sizeKeyOf`). `shapeId` wins: beside
/// it, `sizeId` is only the nearest tier. A shape that is one of the tiers reads
/// as that tier; one spelled in a way this app doesn't know stays as it is, for
/// the catalog to name.
func cloudSizeKey(shapeId: String?, sizeId: String?) -> String? {
  for id in [shapeId, sizeId].compactMap({ $0.flatMap { nonEmptyTrimmed($0) } }) {
    guard let shape = cloudShape(ofId: id) else { continue }
    return cloudTierOrder.first { $0.kind == shape.kind && $0.cpu == shape.cpu && $0.memoryGb == shape.memoryGb }?.id ?? id
  }
  return shapeId.flatMap { nonEmptyTrimmed($0) } ?? sizeId.flatMap { nonEmptyTrimmed($0) }
}

/// Every size in the catalog, also those it doesn't offer: for a computer, a
/// kept lane, a launch or a move that already has one. Standard first, each
/// kind by memory, then CPU.
func cloudAllSizes(_ catalog: CloudPhoneAccount.Catalog?) -> [CloudPhoneTier] {
  guard let sizes = catalog?.sizes else { return [] }
  // A catalog that names no tiers (an older server) is matched by shape, as the desktop does.
  let named = sizes.contains { $0.tier.flatMap(cloudPhoneTierLabel(id:)) != nil }
  let all = sizes.compactMap { size -> CloudPhoneTier? in
    guard let kind = CloudSizeKind(rawValue: size.type) else { return nil }
    let tier = cloudTierOrder.first {
      named ? $0.id == size.tier : $0.kind == kind && $0.cpu == size.cpu && $0.memoryGb == size.memoryGb
    }
    let shapeId = size.id.flatMap { nonEmptyTrimmed($0) }
    return CloudPhoneTier(
      id: tier?.id ?? shapeId ?? "\(kind == .full ? "vm" : "c")-\(size.cpu)x\(cloudGbText(size.memoryGb))",
      label: size.label.flatMap { nonEmptyTrimmed($0) } ?? tier?.label ?? "\(kind.label) \(size.cpu) CPU, \(cloudGbText(size.memoryGb)) GB",
      type: size.type,
      cpu: size.cpu,
      memoryGb: size.memoryGb,
      multiplierMilli: size.multiplierMilli,
      diskMaxGb: size.diskMaxGb,
      adMultiplierMilli: size.adMultiplierMilli,
      shapeId: shapeId,
      // An older server says nothing about it: it lists the four tiers.
      offered: size.legacy != true && (size.offered ?? (tier != nil))
    )
  }
  return all.sorted {
    ($0.full ? 1 : 0, $0.memoryGb, $0.cpu) < ($1.full ? 1 : 0, $1.memoryGb, $1.cpu)
  }
}

extension CloudPhoneTier {
  /// What a computer of this size's kind runs (`CLOUD_KIND_RUNS`). A Windows VM needs 4 CPU (the
  /// daex-cloud skill's `windows-vm.md`), so a Full size below Large doesn't promise one.
  var runsSentence: String {
    full ? "Adds Docker and Android. Windows VMs from Large." : "For agents, builds and tests. No Docker, Android or Windows VMs."
  }
}

/// The sizes to pick from: those the catalog offers, in the same order.
func cloudPhoneTiers(_ catalog: CloudPhoneAccount.Catalog?) -> [CloudPhoneTier] {
  cloudAllSizes(catalog).filter(\.offered)
}

/// The size a computer runs at, from its CPU and memory; nil without them.
func cloudPhoneTier(of machine: CloudPhoneMachine, in sizes: [CloudPhoneTier]) -> CloudPhoneTier? {
  guard let resources = machine.resources else { return nil }
  return cloudPhoneTier(type: machine.type, cpu: resources.cpu, memoryGb: resources.memoryGb, in: sizes)
}

/// The size of a computer of this kind and shape; nil for a kind (`cloudSizeKind`) or a shape no size has.
func cloudPhoneTier(type: String?, cpu: Int, memoryGb: Double, in sizes: [CloudPhoneTier]) -> CloudPhoneTier? {
  guard let kind = cloudSizeKind(computerType: type)?.rawValue else { return nil }
  return sizes.first { $0.type == kind && $0.cpu == cpu && $0.memoryGb == memoryGb }
}

/// What to call a size the catalog may not have ("Medium", "Full 8 CPU, 32 GB"), by its key.
func cloudSizeLabel(key: String?, in sizes: [CloudPhoneTier]) -> String? {
  guard let key else { return nil }
  if let label = sizes.first(where: { $0.id == key })?.label ?? cloudPhoneTierLabel(id: key) { return label }
  guard let shape = cloudShape(ofId: key), let kind = shape.kind else { return nil }
  return "\(kind.label) \(shape.cpu) CPU, \(cloudGbText(shape.memoryGb)) GB"
}

/// The size last shown in each kind of one picker, so Standard → Full → Standard
/// comes back to the size it left: the nearest one instead can cost credits
/// where that one was free.
struct CloudSizeMemory: Equatable {
  fileprivate private(set) var last: [CloudSizeKind: String] = [:]

  /// The size to show in `kind`, coming from `shown`: the one last shown there, else the nearest (`cloudSizeStep`).
  mutating func size(in kind: CloudSizeKind, from shown: CloudPhoneTier?, of sizes: [CloudPhoneTier]) -> CloudPhoneTier? {
    if let shown { last[shown.kind] = shown.id }
    return sizes.first { $0.kind == kind && $0.id == last[kind] } ?? cloudSizeStep(into: kind, from: shown, in: sizes)
  }
}

/// The sizes a picker lists while `key` is chosen: the offered ones, and
/// `key`'s own when the catalog has it but doesn't offer it (it runs at it now).
/// One like that also stays while the picker shows the other kind (`memory`).
func cloudPickerSizes(_ all: [CloudPhoneTier], keeping key: String?, memory: CloudSizeMemory = CloudSizeMemory()) -> [CloudPhoneTier] {
  all.filter { $0.offered || $0.id == key || $0.id == memory.last[$0.kind] }
}

/// The size to go to in `kind` from `size`: the smallest with no less memory, else that kind's biggest.
func cloudSizeStep(into kind: CloudSizeKind, from size: CloudPhoneTier?, in sizes: [CloudPhoneTier]) -> CloudPhoneTier? {
  let steps = sizes.filter { $0.kind == kind }
  return steps.first { $0.memoryGb >= (size?.memoryGb ?? 0) } ?? steps.last
}

/// What a change of a computer to another size does to it.
enum CloudSizeChange: Equatable {
  /// The same computer restarts at the new size.
  case restart
  /// A size of the other kind: a new computer, and the old one deleted.
  case move
}

/// Which of the two a change to a size of kind `to` is: by the computer's own
/// `type`, else by the size a request says it has now (`fromKey`, which it leaves
/// out for a size with no tier). Nil when neither says, and for a Mac: never call that a restart.
func cloudSizeChange(to: CloudSizeKind?, computerType: String?, fromKey: String?) -> CloudSizeChange? {
  guard let to, let from = cloudSizeKindNow(computerType: computerType, fromKey: fromKey) else { return nil }
  return from == to ? .restart : .move
}

/// The kind a computer is now: what its own `type` says, else (no type) the size a request names it by.
func cloudSizeKindNow(computerType: String?, fromKey: String?) -> CloudSizeKind? {
  if let type = computerType.flatMap({ nonEmptyTrimmed($0) }) { return cloudSizeKind(computerType: type) }
  return fromKey.flatMap(cloudSizeKind(key:))
}

// MARK: - Asking the server for one

/// The nearest tier of a size with none (the server's `nearestTier`): the
/// biggest tier of its kind with no more memory, else that kind's smallest.
private func cloudNearestTierId(_ kind: CloudSizeKind?, memoryGb: Double) -> String? {
  let tiers = cloudTierOrder.filter { $0.kind == kind }
  return (tiers.last { $0.memoryGb <= memoryGb } ?? tiers.first)?.id
}

/// The fields a request names a size with (`CloudShapeAsk`): its `shapeId`,
/// which wins on the server, and its tier as `sizeId` for a server that knows
/// only tiers. A size with no tier sends its nearest one only with `orNearest`:
/// a new computer may start there, a resize or a move must not end there.
/// A shape id spelled in a way this app doesn't know goes as the catalog has it.
func cloudSizeFields(_ key: String?, in sizes: [CloudPhoneTier], orNearest: Bool = false) -> [String: String] {
  guard let key = key.flatMap({ nonEmptyTrimmed($0) }) else { return [:] }
  var fields: [String: String] = [:]
  if cloudPhoneTierLabel(id: key) != nil {
    fields["sizeId"] = key
    fields["shapeId"] = sizes.first { $0.id == key }?.shapeId
  } else if let shape = cloudShape(ofId: key) {
    fields["shapeId"] = key
    if orNearest { fields["sizeId"] = cloudNearestTierId(shape.kind, memoryGb: shape.memoryGb) }
  } else if let row = sizes.first(where: { $0.id == key }), let shapeId = row.shapeId {
    fields["shapeId"] = shapeId
    if orNearest { fields["sizeId"] = cloudNearestTierId(row.kind, memoryGb: row.memoryGb) }
  }
  return fields
}

// MARK: - The disk

/// Whether a size can take a computer whose disk is `diskGb` (`cloudTierHoldsDisk`,
/// the server's `keepsItsDisk`). A disk never shrinks, so a size whose maximum is
/// below it can't, except: a computer from before a maximum came down keeps its
/// disk at a size of its own kind with no less memory, and the old 4 CPU, 32 GB
/// full computer keeps it down to X-Large.
func cloudSizeHoldsDisk(_ size: CloudPhoneTier, diskGb: Double?, from: CloudComputerShape?) -> Bool {
  guard let diskGb, let max = size.diskMaxGb, diskGb > max else { return true }
  guard let from, let kind = from.kind, kind == size.kind else { return false }
  return size.memoryGb >= from.memoryGb || (size.id == "xlarge" && from.cpu == 4 && from.memoryGb == 32)
}

/// Why this computer can't restart at a size because of its disk, or nil when
/// it can. Never for a move: that copies the files to a new disk, and the
/// server checks that they fit before it makes anything (`moveFitRefusal`).
func cloudSizeDiskRefusal(_ size: CloudPhoneTier, change: CloudSizeChange?, diskGb: Double?, from: CloudComputerShape?) -> String? {
  guard change == .restart, let diskGb, let max = size.diskMaxGb else { return nil }
  // A restart stays in its kind, also when the computer's own row didn't say which.
  let same = from.map { CloudComputerShape(type: size.type, cpu: $0.cpu, memoryGb: $0.memoryGb) }
  guard !cloudSizeHoldsDisk(size, diskGb: diskGb, from: same) else { return nil }
  return "\(size.label) holds a disk of up to \(cloudGbText(max)) GB, and this computer's disk is \(cloudGbText(diskGb)) GB. A disk can't shrink, so pick a size that holds it."
}

/// What a move leaves behind on a computer of this kind (`MOVE_LEAVES_SENTENCE`): a move copies the home folder.
func cloudMoveLeavesSentence(from kind: CloudSizeKind?) -> String {
  kind == .standard
    ? "Files outside its home folder aren't copied."
    : "Docker images, containers and volumes, and files outside its home folder, aren't copied."
}

/// What a restart's question says, wherever one can start: what stops, then the lines after it (less memory, the rates).
func cloudRestartQuestion(then lines: [String?]) -> String {
  (["It restarts, so running chats and terminals stop. Chats are saved first."] + lines.compactMap { $0 }).joined(separator: "\n\n")
}

/// What a move's question says, wherever a move can start: what comes along
/// (`carries`, the start of a sentence), what stops and what is lost, what a
/// Standard computer can't run, then the lines after it (less memory, the rates).
func cloudMoveQuestion(carries: String, from kind: CloudSizeKind?, then lines: [String?]) -> String {
  ([
    "\(carries) to a new computer, and this one is deleted. The copy takes a few minutes.",
    "Running chats and terminals stop right away. \(cloudMoveLeavesSentence(from: kind))",
    kind == .full ? "The new one is Standard: it can't run Docker, Android or Windows VMs." : nil,
  ] + lines).compactMap { $0 }.joined(separator: "\n\n")
}

/// What a move brings along, as the start of a sentence.
func cloudMoveCarries(scout: Bool, noLane: Bool) -> String {
  if scout { return "Its chat, memory, notes, skills, workspaces, routines and browser sign-ins move" }
  return noLane ? "Its files and chats move" : "Its files, lane and chats move"
}

/// "Its memory goes down from 16 GB to 8 GB." (`cloudMemoryDownText`); nil when it doesn't, or the memory now is unknown.
func cloudMemoryDownSentence(fromGb: Double?, toGb: Double?) -> String? {
  guard let from = fromGb?.rounded(), let toGb, toGb < from else { return nil }
  return "Its memory goes down from \(cloudGbText(from)) GB to \(cloudGbText(toGb)) GB."
}

/// One line on the disk after a change to `size`: a resize keeps it, a move makes
/// a new one and leaves files behind.
func cloudSizeDiskLine(_ size: CloudPhoneTier, diskGb: Double?, from: CloudComputerShape?) -> String? {
  let max = size.diskMaxGb
  if let kind = from?.kind, kind != size.kind {
    let leaves = cloudMoveLeavesSentence(from: kind)
    guard let max else { return leaves }
    if let diskGb, diskGb > max {
      return "\(size.label) holds up to \(cloudGbText(max)) GB and this computer's disk is \(cloudGbText(diskGb)) GB, so its files must fit. \(Brand.name) checks that first. \(leaves)"
    }
    return "The new computer's disk can grow to \(cloudGbText(max)) GB. \(leaves)"
  }
  guard let diskGb else { return nil }
  if let max, max > diskGb { return "Its disk stays \(cloudGbText(diskGb)) GB and can grow to \(cloudGbText(max)) GB." }
  return "Its disk stays \(cloudGbText(diskGb)) GB."
}

/// Days a computer may go unused before the idle cleanup deletes it
/// (`CLOUD_IDLE_CLEANUP_DAYS`), and sooner with a bigger disk
/// (`CLOUD_IDLE_DISK_DAYS`, biggest first). The account doesn't send these: change them with contract.ts.
private let cloudIdlePlanDays = (free: 3, paid: 10)
private let cloudIdleDiskDays: [(overGb: Double, days: Int)] = [(40, 2), (20, 4)]

func cloudIdleCleanupDays(freePlan: Bool, diskGb: Double) -> Int {
  let plan = freePlan ? cloudIdlePlanDays.free : cloudIdlePlanDays.paid
  return min(plan, cloudIdleDiskDays.first { diskGb > $0.overGb }?.days ?? plan)
}

/// What a disk grow changes about the idle cleanup (`idleDaysAfterGrowSentence`); nil when the days stay the same.
func cloudIdleDaysAfterGrowSentence(freePlan: Bool, fromGb: Double, toGb: Int) -> String? {
  let before = cloudIdleCleanupDays(freePlan: freePlan, diskGb: fromGb)
  let after = cloudIdleCleanupDays(freePlan: freePlan, diskGb: Double(toGb))
  guard after < before else { return nil }
  return "With a \(toGb) GB disk, \(Brand.cloudName) deletes this computer after \(after) days unused, not \(before), unless an automation or a waiting chat can wake it."
}
