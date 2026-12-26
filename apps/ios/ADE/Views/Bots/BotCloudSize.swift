import SwiftUI

// The size of a scout's own DAEX Cloud computer (desktop `ScoutCloudSize`):
// picked before the computer exists (the new-scout sheet, the Computer page),
// then read from the computer and changed on its own page.

/// The size of a computer that isn't made yet: Standard or Full, then ◀ ▶
/// through its sizes, as a new chat picks one.
struct BotCloudSizePick: View {
  /// The picked size's key (`cloudSizeKey`).
  let sizeId: String
  let onPick: (String) -> Void
  @ObservedObject private var cloudStore = AccountCloudStore.shared
  @State private var memory = CloudSizeMemory()

  var body: some View {
    let account = cloudStore.account
    let sizes = cloudPickerSizes(cloudStore.allSizes, keeping: sizeId, memory: memory)
    // A saved size the catalog has no more shows the size a start gets instead.
    if let size = sizes.first(where: { $0.id == sizeId }) ?? sizes.first(where: { $0.id == cloudDefaultStartSizeId }) ?? sizes.first {
      VStack(alignment: .leading, spacing: 8) {
        CloudSizeStepper(
          sizes: sizes,
          selected: size,
          memory: $memory,
          words: CloudBalanceWords(account),
          leftMilli: account?.displayHoursLeftMilli,
          ad: CloudAdPriceWords(account),
          refusal: cloudStore.startRefusal(cloudStartSize(tierId: size.id)),
          onSelect: { onPick($0.id) }
        )
        if sizes.count > 1 {
          Text("You can change it later.")
            .font(.caption)
            .foregroundStyle(ADEColor.textMuted)
        }
      }
      .padding(.horizontal, ADEKit.inset)
      .padding(.vertical, 13)
    } else if account == nil {
      Text("Reading sizes…")
        .font(.subheadline)
        .foregroundStyle(ADEColor.textSecondary)
        .padding(.horizontal, ADEKit.inset)
        .padding(.vertical, 13)
    }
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
  @State private var saving = false
  /// The size stepped to, until it is saved: a few steps in a row are one save.
  @State private var picked: String?
  @State private var pendingSave: Task<Void, Never>?

  private var computer: CloudServerInstance? { bot.cloudComputer(in: syncPublishes.service.cloudServerInstances) }

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      ADESettingsRows {
        if let computer {
          madeRow(computer)
        } else if !syncPublishes.service.cloudComputersKnown {
          BotCloudComputersUnread()
        } else if bot.home?.isUnmadeCloud == true {
          BotCloudSizePick(sizeId: picked ?? bot.home?.cloudSizeId ?? cloudDefaultStartSizeId, onPick: pick)
            .disabled(saving)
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
    let tier = computer.cloudTier(cloudStore.account?.catalog)
    return Button { managing = computer.id } label: {
      HStack(spacing: 12) {
        if let tier {
          BotCloudSizeFacts(tier: tier, title: "\(tier.nameBesideShape) computer", computer: computer)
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

  /// Saves once the steps stop; leaving the page doesn't cancel it.
  private func pick(_ sizeId: String) {
    picked = sizeId
    pendingSave?.cancel()
    pendingSave = Task {
      try? await Task.sleep(for: .milliseconds(700))
      guard !Task.isCancelled else { return }
      await save(sizeId)
      if picked == sizeId { picked = nil }
    }
  }

  @MainActor
  private func save(_ sizeId: String) async {
    guard !saving else { return }
    saving = true
    error = nil
    defer { saving = false }
    let sync = syncPublishes.service
    guard let client = await sync.cloudServerClient() else {
      error = sync.cloudSignInProblem("change its size")
      return
    }
    do {
      // Asked now: another device may have started it, and a size saved then would name one it doesn't have.
      if try await client.activeBotLaunches(botId: bot.id).contains(where: { !$0.failed }) {
        error = "Its computer is already starting. Change the size once it's ready."
        return
      }
      guard let latest = BotsStore.shared.bot(bot.id)?.home, latest.isUnmadeCloud,
            case let .cloud(_, _, _, name, _, chosenAt) = latest else { return }
      let home = BotHome.cloud(instanceId: nil, deviceId: nil, machineKey: nil, name: name, sizeId: sizeId, chosenAt: chosenAt)
      try await BotsStore.shared.write(BotRegistryWrite(part: .home, botId: bot.id, value: home.json))
    } catch let failure {
      error = failure.localizedDescription
    }
  }
}

/// The scout's kept computer on the Computer page's move: it goes back to that
/// one, so there is no size to pick.
struct BotCloudSizeKept: View {
  let computer: CloudServerInstance
  @ObservedObject private var cloudStore = AccountCloudStore.shared

  var body: some View {
    HStack(spacing: 12) {
      if let tier = computer.cloudTier(cloudStore.account?.catalog) {
        BotCloudSizeFacts(tier: tier, title: "Goes back to its \(tier.nameBesideShape) computer", computer: computer)
      } else {
        CloudKindLogo(mac: false, size: 20)
        Text("Goes back to its computer").foregroundStyle(ADEColor.textPrimary)
      }
      Spacer(minLength: 0)
    }
    .padding(.horizontal, ADEKit.inset)
    .padding(.vertical, 11)
  }
}

/// In place of the size while the phone hasn't read the account's computers:
/// one of them may already be the scout's, and it would keep its own size.
struct BotCloudComputersUnread: View {
  @ObservedObject private var syncPublishes = SyncMenuSafePublisher.shared
  @State private var reading = false

  var body: some View {
    let failed = syncPublishes.service.cloudServerLastReadFailed && !reading
    HStack(spacing: 12) {
      Text(failed ? "Couldn't read your \(Brand.cloudName) computers." : "Reading your \(Brand.cloudName) computers…")
        .font(.subheadline)
        .foregroundStyle(ADEColor.textSecondary)
      Spacer(minLength: 8)
      if failed {
        Button("Retry") { Task { await read() } }
          .buttonStyle(ADEKitButtonStyle())
      }
    }
    .padding(.horizontal, ADEKit.inset)
    .padding(.vertical, 13)
    .task { if !syncPublishes.service.cloudServerLastReadFailed { await read() } }
  }

  @MainActor
  private func read() async {
    guard !reading else { return }
    reading = true
    defer { reading = false }
    await syncPublishes.service.refreshCloudServerInstances()
  }
}

extension BotSummary {
  /// The scout's own DAEX Cloud computer: the one its home names, else the one
  /// made for it (its home doesn't name it yet, or it moved away and the
  /// computer is still there; the server hands that one back instead of
  /// making another).
  func cloudComputer(in boxes: [CloudServerInstance]) -> CloudServerInstance? {
    if case let .cloud(instanceId, _, machineKey, _, _, _) = home, home?.isUnmadeCloud == false {
      if let id = nonEmptyTrimmed(instanceId), let box = boxes.first(where: { $0.id == id }) { return box }
      guard let key = nonEmptyTrimmed(machineKey)?.lowercased() else { return nil }
      return boxes.first { $0.machineKey?.lowercased() == key }
    }
    return boxes.first { $0.botId == id }
  }
}

extension CloudServerInstance {
  func cloudTier(_ catalog: CloudPhoneAccount.Catalog?) -> CloudPhoneTier? {
    resources.flatMap { cloudPhoneTier(type: type, cpu: $0.cpu, memoryGb: $0.memory, in: cloudAllSizes(catalog)) }
  }
}

private struct ManagedComputer: Identifiable { let id: String }

private struct BotCloudSizeFacts: View {
  let tier: CloudPhoneTier
  let title: String
  /// The computer itself: using credits, it shows the server's price for it.
  let computer: CloudServerInstance
  @ObservedObject private var cloudStore = AccountCloudStore.shared

  var body: some View {
    let account = cloudStore.account
    let shape = "Linux · \(tier.cpu) CPU · \(cloudGbText(tier.memoryGb)) GB"
    let ad = CloudAdPriceWords(account)
    // Using credits, it can pay the full price while ads are on, and says why. Else its size's price.
    let listed = computer.isCharged ? ad?.pricing.computer(computer.id).map { CloudShownPrice(computer: $0, mac: false) } : nil
    let reason = listed.flatMap { ad?.reasonLine($0) }
    let price = listed.flatMap { reason == nil ? ad?.priceNow($0) : ad?.rateNow($0) }
      ?? CloudStartWords.linuxPrice(tier, words: CloudBalanceWords(account), ad: ad)
    HStack(spacing: 12) {
      CloudKindLogo(mac: false, size: 20)
        .foregroundStyle(ADEColor.textPrimary)
      VStack(alignment: .leading, spacing: 2) {
        Text(title)
          .font(.system(size: 15, weight: .medium))
          .foregroundStyle(ADEColor.textPrimary)
        Group {
          Text("\(shape) · \(price)")
          if let reason { Text(reason) }
        }
        .font(.system(size: 12.5))
        .foregroundStyle(ADEColor.textSecondary)
      }
    }
    .accessibilityElement(children: .combine)
  }
}
