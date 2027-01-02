import SwiftUI

// The computer page's card (`CloudMachineScreen`): the same hero, meters, cost
// tiles and inspector facts as the lane status sheet, from the shared
// telemetry (`CloudMachineTelemetry.swift`), and what uses its disk with
// Clear caches and Grow disk.

struct CloudMachineFacts: View {
  @ObservedObject var store: CloudPaneStore
  let machine: CloudPhoneMachine
  /// Its live facts from the account server (`GET .../status`): read when the
  /// page opens or its state changes, then every 12 s while the page shows,
  /// the app is in front and the computer is awake. It never wakes it. Nil
  /// (no meters) on a server older than the route or any failed read.
  @State private var live: CloudComputerLiveStatus?
  /// When the status was last read: live durations ("Up 18m") count to it, so
  /// they move with each 12 s read and not only with a list reload.
  @State private var observedAt: Date?
  /// The phone's own read carries what this computer costs now (Pricing v3).
  @ObservedObject private var accountStore = AccountCloudStore.shared

  var body: some View {
    let tier = cloudPhoneTier(of: machine, in: store.allSizes)
    let instance = store.serverInstance(machine.instanceId)
    let now = max(store.now, observedAt ?? store.now).timeIntervalSince1970 * 1000
    let meters = machine.isAwake ? cloudTelemetryMeters(live: live, instance: instance, isMac: machine.isMac) : []
    let price = priceNow
    VStack(alignment: .leading, spacing: 12) {
      CloudMachineHeroCard(hero: hero(tier: tier, now: now, note: price?.why))
      if let mark = cloudMachineMark(machine, idle: store.account?.dueForDeletion.first { $0.instanceId == machine.instanceId }, now: store.now) {
        ADEKitTag(text: mark.text, tone: mark.tone)
      }
      if machine.isMac, let step = CloudMacLifecycleStep(moving: machine.macPhase) {
        CloudMacLifecycleRail(step: step).adeKitCard()
      }
      if !meters.isEmpty { CloudTelemetryStrip(meters: meters) }
      if machine.isAwake {
        let tiles = cloudCostTiles(isMac: machine.isMac, rate: price.map { ($0.text, $0.other) }, live: live, usedMilli: machine.usedMilli, account: store.account, words: store.words, now: now)
        if !tiles.isEmpty { CloudTelemetryStrip(meters: tiles) }
      }
      VStack(alignment: .leading, spacing: 10) {
        CloudInspectorGrid(facts: facts(tier: tier, instance: instance)) { fact in
          CloudLaneActions.shared.toast = ADEToastMessage(text: "\(fact.label) copied", kind: .success)
        }
        notes
      }
      .adeKitCard()
    }
    .cloudLiveStatusPoll(id: machine.instanceId, active: machine.isAwake, immediate: true) {
      guard let client = await SyncService.shared?.cloudServerClient() else { return .again }
      do {
        let instanceId = machine.instanceId
        let read = try await client.computerStatus(instanceId: instanceId)
        guard !Task.isCancelled else { return .again }
        if read != live { live = read }
        observedAt = Date()
        // It went to rest while the page was open: read the lists again so the
        // page follows. Stop asking only once the lists agree; a failed reload
        // tries again on the next read.
        if let status = read.status, ["sleeping", "asleep", "stopped", "stopping", "deleted"].contains(status) {
          await store.reload()
          return store.machine(instanceId)?.isAwake == true ? .again : .stop
        }
      } catch CloudServerClient.Failure.noAccess {
        // An older server has no status route: no meters, and no point asking again.
        return .stop
      } catch {
        if !Task.isCancelled { CloudPollFailures.report(error, area: "cloud.machine") }
      }
      return .again
    }
    .onChange(of: machine.isAwake) { _, awake in
      if !awake { live = nil }
    }
    // Another computer in the same view (the wide layout's right pane): never
    // show the last one's readings.
    .onChange(of: machine.instanceId) { _, _ in
      live = nil
      observedAt = nil
    }
  }

  /// The price it pays now (Pricing v3), while awake: the rate, the other
  /// price beside it, and one sentence why.
  private var priceNow: CloudLaneStatusPrice? {
    guard machine.isAwake, let adWords = CloudAdPriceWords(accountStore.account, for: machine), let listed = adWords.pricing.computer(machine.instanceId) else { return nil }
    let price = CloudShownPrice(computer: listed, mac: machine.isMac)
    return CloudLaneStatusPrice(
      text: adWords.rateNow(price),
      other: adWords.otherPrice(price),
      why: adWords.whyLine(price, timeText: { Date(timeIntervalSince1970: $0 / 1000).formatted(date: .omitted, time: .shortened) })
    )
  }

  private func hero(tier: CloudPhoneTier?, now: Double, note: String?) -> CloudMachineHero {
    let run = machine.isAwake ? cloudRunLine(live, now: now) : (text: nil, lit: false)
    let subtitle: String?
    if machine.isBorrowed {
      if machine.runnerLaneId != nil {
        subtitle = "Borrowed by \(store.syncService.cloudLaneName(laneId: machine.runnerLaneId) ?? "a lane")"
      } else {
        let chatTitle = machine.runnerChatId.flatMap { store.syncService.cloudChatTitle(chatId: $0) }
        subtitle = chatTitle.map { "Borrowed by \($0)" } ?? "Borrowed by a chat"
      }
    } else {
      subtitle = machine.lane?.laneName
    }
    return CloudMachineHero(
      kind: machine.isMac ? .mac : .linux,
      tierId: tier?.id,
      title: cloudMachineIdentity(isMac: machine.isMac, sizeLabel: tier?.nameBesideShape, cpu: machine.resources?.cpu, memoryGb: machine.resources?.memoryGb),
      subtitle: subtitle,
      stateText: machine.stateLabel,
      stateTone: cloudStateTone(machine),
      run: run.text,
      agentsLit: run.lit,
      note: note
    )
  }

  /// This page's own facts (the repository, time left at its size, the
  /// drive, the last run), then the inspector facts every surface shows.
  private func facts(tier: CloudPhoneTier?, instance: CloudServerInstance?) -> [CloudInspectorFact] {
    var facts: [CloudInspectorFact] = []
    let adWords = CloudAdPriceWords(accountStore.account, for: machine)
    let listed = cloudPricing()?.computer(machine.instanceId)
    if let origin = machine.lane?.projectOrigin ?? machine.runnerProjectOrigin { facts.append(.init(key: "repo", label: "Repository", value: origin)) }
    if machine.isMac {
      // Time left on it, as a Linux size says it; the rate's home is the Sizes card.
      if let offer = store.account?.macOffer, let left = store.hoursLeftMilli {
        facts.append(.init(key: "left", label: store.words.title, value: "Your \(store.words.unit) last \(CloudMacWords.timeAt(offer, leftMilli: left, ad: adWords, paysNow: listed.map { CloudShownPrice(computer: $0, mac: true).nowMilli })) on it"))
      }
      if let drive = CloudMacWords.driveText(machine.mac) { facts.append(.init(key: "drive", label: "Drive", value: drive)) }
    } else if let tier {
      // At the price this computer pays now (the ad price while ads are on).
      // A size that uses credits, free now only for its ad window: free in its
      // chats with ads, while a wake from here (no message) pays the full price.
      // One that a cloud chat borrowed has no price with ads of its own: it counts at the full price, unless it pays less now.
      let paysNow = tier.atComputerPriceNow(cloudPricing(), instanceId: machine.instanceId)
      let priceNow = adWords?.adsCoverAnother == true && (listed == nil || !paysNow.usesHours) ? tier : paysNow
      facts.append(.init(key: "left", label: store.words.title, value: tier.isFreeOnlyWithAds(now: priceNow)
        ? "Free in chats with ads; a wake from here uses \(store.words.unit)"
        : priceNow.hoursLine(leftMilli: store.hoursLeftMilli, words: store.words)))
    }
    // Awake, what it used is a cost tile.
    if !machine.isAwake, let used = machine.usedMilli { facts.append(.init(key: "used", label: "Used this period", value: store.words.amount(used))) }
    let lastRun = cloudLastRun(machine, now: store.now)
    if !lastRun.isEmpty { facts.append(.init(key: "last", label: "Last run", value: lastRun)) }
    if machine.pastDue == true { facts.append(.init(key: "state", label: "State", value: "Suspended", tone: .warn)) }
    // The hero's run line says what runs; this says only when it sleeps with nothing running.
    if machine.isAwake, live?.activity?.busy != true, let agents = cloudLiveAgentsLine(live?.activity, now: store.now) { facts.append(.init(key: "agents", label: "Agents", value: agents)) }
    let shared = cloudLiveInspectorFacts(live: machine.isAwake ? live : nil, instance: instance, now: store.now)
    facts.append(contentsOf: shared)
    if instance == nil { facts.append(.init(key: "instance", label: "Instance ID", value: machine.instanceId, copyable: true)) }
    return facts
  }

  /// The quiet lines and notices under the facts.
  @ViewBuilder
  private var notes: some View {
    if machine.isMac, let hint = CloudMacWords.driveSlowWakeHint(machine.mac) { note(hint) }
    if let unavailable = machine.unavailable, !machine.isAwake {
      ADESettingsNotice(message: unavailable, tone: .warn)
    } else if machine.signedOut {
      ADESettingsNotice(message: CloudMacWords.signedOutSentence, tone: .warn)
    } else if let phase = machine.macPhase, let sentence = CloudMacWords.sentence(machine.mac, stoppedByYou: store.stoppedByYou.contains(machine.instanceId)) {
      // The server's sentence for where the Mac is, or why its start failed.
      ADESettingsNotice(message: sentence, tone: phase == .startFailed || phase == .driveLost ? .crit : .neutral)
    }
    if machine.isMac, let keeps = store.account?.macOffer?.keeps { note(keeps) }
    if let live, machine.isAwake, let memory = cloudLiveMemoryWarning(live) {
      ADESettingsNotice(message: memory, tone: .warn)
    }
    if machine.isBorrowed {
      let owner = machine.runnerLaneId != nil ? "A lane" : "A chat"
      note("\(owner) borrowed this \(machine.isMac ? "Mac" : "computer") for its tools. It counts toward your plan's cloud computers.")
    } else if machine.noLane {
      note("Made before each lane had its own computer. It still counts toward your cloud computers.")
    }
    if let full = cloudPhoneWords(machine.diskFull) {
      ADESettingsNotice(message: full, tone: .warn)
    }
  }

  /// A quiet line under the facts.
  private func note(_ text: String) -> some View {
    Text(text)
      .font(.footnote)
      .foregroundStyle(ADEColor.textSecondary)
      .fixedSize(horizontal: false, vertical: true)
  }
}

/// "2 running", else "None · sleeps in ~N min" when it will sleep on its own.
func cloudLiveAgentsLine(_ activity: CloudComputerLiveStatus.Activity?, now: Date) -> String? {
  guard let activity else { return nil }
  if let running = activity.runningAgents, running > 0 { return "\(running) running" }
  if let sleepsAt = activity.sleepsAt {
    let minutes = max(1, Int(((sleepsAt / 1000 - now.timeIntervalSince1970) / 60).rounded(.up)))
    return "None · sleeps in ~\(minutes) min"
  }
  // Busy with no agent: someone used it lately, setup, a command or a timer due soon; the report names none.
  return activity.busy == true ? "None · in use" : nil
}

/// The memory warning to show, or nil when memory is fine or unknown.
func cloudLiveMemoryWarning(_ live: CloudComputerLiveStatus) -> String? {
  if live.outOfMemory == true {
    return "It ran out of memory and restarted. A bigger size gives it more."
  }
  switch live.memory {
  case "critical": return "Its memory is nearly full. A bigger size gives it more."
  case "pressure": return "Its memory is running high."
  default: return nil
  }
}

/// What uses the disk, as the computer last measured itself while awake.
/// DAEX doesn't wake it to look. Its caches can be cleared from here, and a
/// Linux computer's disk can grow (Grow disk).
struct CloudDiskParts: View {
  @ObservedObject var store: CloudPaneStore
  let machine: CloudPhoneMachine
  @ObservedObject private var computerActions = CloudComputerActions.shared
  @State private var confirmClear = false
  /// The size a Grow disk waits to confirm.
  @State private var growTo: Int?

  /// The bigger disks this computer can grow to, a step apart up to its size's maximum.
  private var growSizes: [Int] {
    guard store.canManage, !machine.isMac, machine.allows("disk_grow"),
          let current = machine.resources?.diskGb,
          let maxGb = cloudPhoneTier(of: machine, in: store.allSizes)?.diskMaxGb else { return [] }
    return cloudDiskGrowSizes(currentGb: current, maxGb: maxGb, stepGb: store.account?.catalog?.diskStepGb ?? CloudMachineCardLimits.defaultDiskStepGb)
  }

  /// How a bigger disk shortens the days this computer may go unused; nil when it doesn't.
  private func idleNote(growingTo size: Int) -> String? {
    guard let account = store.account, let current = machine.resources?.diskGb else { return nil }
    return cloudIdleDaysAfterGrowSentence(freePlan: account.plan == "free", fromGb: current, toGb: size)
  }

  private var canClear: Bool {
    (machine.diskUsage?.items ?? []).contains { $0.clearable == true } && store.canManage && (machine.isAwake || machine.isAsleep)
  }

  var body: some View {
    // A Mac's drive shows in its facts; this card only once the Mac has measured it.
    if machine.resources != nil, !machine.isMac || machine.diskUsage != nil {
      let busy = store.busy.contains(machine.instanceId) || computerActions.isRunning(machine.instanceId) || machine.isMoving || store.isMoving(machine.instanceId)
      ADEKitCard(
        title: machine.isMac ? "What uses the drive" : "What uses the disk",
        symbol: "internaldrive",
        hint: machine.diskUsage.map { "Measured \(cloudAgo($0.measuredAt, now: store.now))" }
      ) {
        VStack(alignment: .leading, spacing: 10) {
          if let usage = machine.diskUsage, !usage.items.isEmpty {
            // A Mac measures its whole system disk, which is bigger than its drive.
            let limitGb = max(machine.resources?.diskGb ?? 0, usage.totalGb)
            CloudDiskLegendView(
              parts: cloudDiskLegend(usage, limitGb: limitGb),
              clear: canClear && !busy ? { confirmClear = true } : nil,
              clearing: busy
            )
          } else {
            Text("The computer measures its disk while it's awake and idle, at most every few hours. Its first measure shows here then.")
              .font(.footnote)
              .foregroundStyle(ADEColor.textSecondary)
              .fixedSize(horizontal: false, vertical: true)
          }
          growMenu(busy: busy)
        }
      }
      .alert(CloudComputerActionWords.clearTitle(machine.displayName), isPresented: $confirmClear) {
        Button("Clear caches") { Task { await store.clearCaches(machine) } }
        Button("Cancel", role: .cancel) {}
      } message: {
        Text(CloudComputerActionWords.clearBody(awake: machine.isAwake))
      }
      .alert(
        "Grow the disk of \(machine.displayName)",
        isPresented: Binding(get: { growTo != nil }, set: { if !$0 { growTo = nil } }),
        presenting: growTo
      ) { size in
        Button("Grow to \(size) GB") { Task { await store.growDisk(machine, toGb: size) } }
        Button("Cancel", role: .cancel) {}
      } message: { size in
        Text("\(cloudGbText(machine.resources?.diskGb ?? 0)) GB now. \(cloudDiskGrowBody(awake: machine.isAwake, idleNote: idleNote(growingTo: size)))")
      }
    }
  }

  /// "Grow disk": the sizes it can grow to, a step apart.
  @ViewBuilder
  private func growMenu(busy: Bool) -> some View {
    let sizes = growSizes
    if !sizes.isEmpty {
      ADEMenu {
        ForEach(sizes, id: \.self) { size in
          Button("\(size) GB") { growTo = size }
        }
      } label: {
        Label("Grow disk", systemImage: "externaldrive.badge.plus")
      }
      .buttonStyle(ADEKitButtonStyle())
      .disabled(busy)
      .accessibilityHint("Picks a bigger disk. It can't shrink later.")
    }
  }
}

/// What a disk grow does, in desktop's words (`tierChangeDiskOnlyWait`,
/// `cloudTierChangeFacts.ts`), then what the bigger disk changes about the
/// idle cleanup (`cloudIdleDaysAfterGrowSentence`). Change both together.
func cloudDiskGrowBody(awake: Bool, idleNote: String? = nil) -> String {
  let grow = awake
    ? "It restarts and is back in a few minutes. Chats continue after; terminal commands stop. A disk can't shrink later."
    : "It starts and uses credits while it is on. A disk can't shrink later."
  return idleNote.map { "\(grow)\n\n\($0)" } ?? grow
}

/// The disk sizes a computer can grow to: each step above `currentGb` up to
/// `maxGb`. The server takes only whole steps (`DISK_STEP_GB`), so a maximum
/// off the steps is left out.
func cloudDiskGrowSizes(currentGb: Double, maxGb: Double, stepGb: Int) -> [Int] {
  let step = max(1, stepGb)
  let top = Int(maxGb.rounded(.down))
  var next = (Int(currentGb.rounded(.down)) / step + 1) * step
  var sizes: [Int] = []
  while next <= top {
    sizes.append(next)
    next += step
  }
  return sizes
}
