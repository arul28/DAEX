import SwiftUI

// The size of a scout's own DAEX Cloud computer (desktop `ScoutCloudSize`):
// picked before the computer exists (the new-scout sheet, the Computer page),
// then read from the computer and changed on its own page.

/// The size of a computer that isn't made yet: what it is, what it costs, and
/// the size menu a kept lane's new computer uses.
struct BotCloudSizePick: View {
  let sizeId: String
  let onPick: (String) -> Void
  @ObservedObject private var cloudStore = AccountCloudStore.shared

  var body: some View {
    let account = cloudStore.account
    let tiers = cloudPhoneTiers(account?.catalog)
    if let tier = tiers.first(where: { $0.id == sizeId }) {
      HStack(spacing: 12) {
        BotCloudSizeFacts(tier: tier, title: nil, later: Self.laterLine(tier, tiers: tiers), refusal: cloudStore.startRefusal(cloudStartSize(tierId: sizeId)))
        Spacer(minLength: 8)
        CloudNewComputerSizeMenu(pick: CloudNewComputerSizePick(
          tiers: tiers,
          picked: sizeId,
          pick: { onPick($0 ?? cloudDefaultStartSizeId) },
          words: CloudBalanceWords(account),
          leftMilli: account?.displayHoursLeftMilli
        ))
      }
      .padding(.horizontal, ADEKit.inset)
      .padding(.vertical, 11)
    }
  }

  /// A scout's computer keeps its kind for life (`bot_move_unsupported`), so
  /// the size it can change to later is said up front.
  static func laterLine(_ tier: CloudPhoneTier, tiers: [CloudPhoneTier]) -> String? {
    guard let at = tiers.firstIndex(where: { $0.id == tier.id }),
          let other = tiers.firstIndex(where: { $0.type == tier.type && $0.id != tier.id }) else { return nil }
    return "Can \(other > at ? "grow" : "shrink") to \(tiers[other].label) later"
  }
}

/// The Computer page's size row of a scout on DAEX Cloud: the pick before its
/// computer exists, else what it runs on now, which opens the computer.
struct BotCloudSizeRow: View {
  let bot: BotSummary
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @ObservedObject private var cloudStore = AccountCloudStore.shared
  @State private var managing: String?
  @State private var error: String?

  private var computer: CloudServerInstance? {
    guard case let .cloud(instanceId, _, machineKey, _, _, _) = bot.home else { return nil }
    let boxes = syncPublishes.service.cloudServerInstances
    if let id = nonEmptyTrimmed(instanceId), let box = boxes.first(where: { $0.id == id }) { return box }
    guard let key = nonEmptyTrimmed(machineKey)?.lowercased() else { return nil }
    return boxes.first { $0.machineKey?.lowercased() == key }
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      ADESettingsRows {
        if bot.home?.isUnmadeCloud == true {
          BotCloudSizePick(sizeId: bot.home?.cloudSizeId ?? cloudDefaultStartSizeId) { sizeId in Task { await save(sizeId) } }
        } else if let computer {
          madeRow(computer)
        } else {
          Text("Reading its size…")
            .font(.subheadline)
            .foregroundStyle(ADEColor.textSecondary)
            .padding(.horizontal, ADEKit.inset)
            .padding(.vertical, 13)
        }
      }
      if let error { ADESettingsNotice(message: error, tone: .crit) }
    }
    .sheet(item: Binding(get: { managing.map(ManagedComputer.init) }, set: { managing = $0?.id })) { item in
      CloudLaneManageSheet(syncService: syncPublishes.service, instanceId: item.id, showsOpenWork: false)
    }
  }

  private func madeRow(_ computer: CloudServerInstance) -> some View {
    let tier = computer.resources.flatMap {
      cloudPhoneTier(type: computer.type, cpu: $0.cpu, memoryGb: $0.memory, in: cloudPhoneTiers(cloudStore.account?.catalog))
    }
    return Button { managing = computer.id } label: {
      HStack(spacing: 12) {
        if let tier {
          BotCloudSizeFacts(tier: tier, title: "\(tier.label) computer", later: nil, refusal: nil)
        } else {
          CloudKindLogo(mac: false, size: 20)
          Text("Its computer").foregroundStyle(ADEColor.textPrimary)
        }
        Spacer(minLength: 8)
        Image(systemName: "chevron.right")
          .font(.system(size: 12, weight: .semibold))
          .foregroundStyle(ADEColor.textMuted)
      }
      .padding(.horizontal, ADEKit.inset)
      .padding(.vertical, 11)
      .contentShape(Rectangle())
    }
    .buttonStyle(ADEKitRowButtonStyle())
    .accessibilityHint("Opens the computer, where you can change its size")
  }

  @MainActor
  private func save(_ sizeId: String) async {
    guard case let .cloud(_, _, _, name, _, chosenAt) = bot.home, bot.home?.isUnmadeCloud == true else { return }
    error = nil
    let home = BotHome.cloud(instanceId: nil, deviceId: nil, machineKey: nil, name: name, sizeId: sizeId, chosenAt: chosenAt)
    do {
      try await BotsStore.shared.write(BotRegistryWrite(part: .home, botId: bot.id, value: home.json))
    } catch let failure {
      error = failure.localizedDescription
    }
  }
}

private struct ManagedComputer: Identifiable { let id: String }

private struct BotCloudSizeFacts: View {
  let tier: CloudPhoneTier
  let title: String?
  let later: String?
  let refusal: String?
  @ObservedObject private var cloudStore = AccountCloudStore.shared

  var body: some View {
    let account = cloudStore.account
    let shape = "Linux · \(tier.cpu) CPU · \(cloudGbText(tier.memoryGb)) GB"
    let price = CloudStartWords.linuxPrice(tier, words: CloudBalanceWords(account), ad: CloudAdPriceWords(account))
    HStack(spacing: 12) {
      CloudKindLogo(mac: false, size: 20)
        .foregroundStyle(ADEColor.textPrimary)
      VStack(alignment: .leading, spacing: 2) {
        Text(title ?? shape)
          .font(.system(size: 15, weight: .medium))
          .foregroundStyle(ADEColor.textPrimary)
        Group {
          if let refusal {
            Text(refusal).foregroundStyle(ADEColor.warning).fixedSize(horizontal: false, vertical: true)
          } else if title != nil {
            Text("\(shape) · \(price)")
          } else {
            // The later size only where it fits on the price's line.
            ViewThatFits(in: .horizontal) {
              if let later { Text("\(price). \(later)").lineLimit(1) }
              Text(price)
            }
          }
        }
        .font(.system(size: 12.5))
        .foregroundStyle(ADEColor.textSecondary)
      }
    }
    .accessibilityElement(children: .combine)
  }
}
